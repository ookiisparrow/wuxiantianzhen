#!/usr/bin/env node
/**
 * Remote GitHub Actions CI interlock for local merge / release workflows.
 *
 * Verifies that the target commit (default: HEAD) is pushed to `origin` and
 * that every required check defined in `.github/workflows/verify.yml` has
 * completed with `conclusion: "success"` on GitHub.
 *
 * Usage:
 *   npm run check:remote-ci
 *   npm run check:remote-ci -- --commit <ref>
 *   npm run check:remote-ci -- --allow-unverified-ci "紧急止血原因"
 *   npm run check:remote-ci -- --json
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW_REL_PATH = ".github/workflows/verify.yml";
const BYPASS_AUDIT_REL_PATH = ".local-dev/ci-bypass-audit.jsonl";

export function appendCiBypassAudit(rootDir, result, cwd = process.cwd()) {
  const auditPath = path.join(rootDir, BYPASS_AUDIT_REL_PATH);
  fs.mkdirSync(path.dirname(auditPath), { recursive: true });
  const entry = {
    timestamp: new Date().toISOString(),
    commitSha: result.commitSha,
    reason: result.allowReason,
    missingCount: Array.isArray(result.missing) ? result.missing.length : 0,
    pendingCount: Array.isArray(result.pending) ? result.pending.length : 0,
    failedCount: Array.isArray(result.failed) ? result.failed.length : 0,
    pushedToOrigin: Boolean(result.pushedToOrigin),
    cwd,
  };
  fs.appendFileSync(auditPath, `${JSON.stringify(entry)}\n`, "utf8");
  return auditPath;
}

export function parseWorkflowJobNames(yamlText) {
  const lines = String(yamlText ?? "").split(/\r?\n/);
  const names = [];
  let inJobs = false;
  let currentJobId = null;
  let currentJobName = null;

  const flushJob = () => {
    if (currentJobId) {
      names.push(currentJobName ?? currentJobId);
    }
    currentJobId = null;
    currentJobName = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (!inJobs) {
      if (/^jobs\s*:\s*$/.test(rawLine)) inJobs = true;
      continue;
    }

    if (!rawLine.startsWith(" ")) {
      flushJob();
      inJobs = false;
      continue;
    }

    const jobMatch = /^  ([A-Za-z0-9_-]+)\s*:\s*$/.exec(rawLine);
    if (jobMatch) {
      flushJob();
      currentJobId = jobMatch[1];
      continue;
    }

    if (currentJobId && currentJobName === null) {
      const nameMatch = /^    name\s*:\s*(.+?)\s*$/.exec(rawLine);
      if (nameMatch) {
        let val = nameMatch[1].trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        currentJobName = val;
      }
    }
  }
  flushJob();
  return names;
}

export function loadRequiredCiChecks(rootDir = ROOT) {
  const wfPath = path.join(rootDir, WORKFLOW_REL_PATH);
  if (!fs.existsSync(wfPath)) {
    throw new Error(`Missing workflow file ${WORKFLOW_REL_PATH}`);
  }
  const names = parseWorkflowJobNames(fs.readFileSync(wfPath, "utf8"));
  if (names.length === 0) {
    throw new Error(`No jobs parsed from ${WORKFLOW_REL_PATH}`);
  }
  return names;
}

export function parseGithubOwnerRepo(remoteUrl) {
  const url = String(remoteUrl ?? "").trim();
  const httpsMatch = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url);
  if (httpsMatch) return `${httpsMatch[1]}/${httpsMatch[2]}`;
  const sshMatch = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url);
  if (sshMatch) return `${sshMatch[1]}/${sshMatch[2]}`;
  return null;
}

export function resolveGhBinary(env = process.env) {
  const fromEnv = typeof env?.WXTZ_GH_BIN === "string" ? env.WXTZ_GH_BIN.trim() : "";
  if (fromEnv) return fromEnv;
  const homeDir = typeof env?.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : os.homedir();
  const fallbackGhPath = homeDir ? path.join(homeDir, ".local/node/bin/gh") : "";
  if (fallbackGhPath && fs.existsSync(fallbackGhPath)) return fallbackGhPath;
  return "gh";
}

function pickLatestCheckRunByName(checkRuns) {
  const latest = new Map();
  for (const run of Array.isArray(checkRuns) ? checkRuns : []) {
    if (!run || typeof run.name !== "string") continue;
    const prev = latest.get(run.name);
    const curId = Number(run.id ?? 0);
    const prevId = Number(prev?.id ?? -1);
    if (!prev || curId >= prevId) {
      latest.set(run.name, run);
    }
  }
  return latest;
}

export function findConflictingOpenPrs(prs, commitSha) {
  if (!Array.isArray(prs)) return [];
  const target = String(commitSha ?? "").trim();
  return prs.filter((pr) => {
    if (!pr || typeof pr !== "object") return false;
    const headOid = typeof pr.headRefOid === "string" ? pr.headRefOid.trim() : "";
    if (target && headOid && headOid !== target) return false;
    return pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY";
  });
}

export function evaluateRemoteCheckRuns({
  requiredChecks,
  checkRuns,
  commitSha,
  pushedToOrigin = true,
  allowReason = null,
  conflictingPrs = [],
}) {
  const normalizedAllow = typeof allowReason === "string" ? allowReason.trim() : "";
  const latestByName = pickLatestCheckRunByName(checkRuns);
  const missing = [];
  const pending = [];
  const failed = [];
  const passed = [];

  for (const name of requiredChecks) {
    const run = latestByName.get(name);
    if (!run) {
      missing.push({ name, status: "missing", conclusion: null, url: null });
      continue;
    }
    const item = {
      name,
      status: String(run.status ?? "unknown"),
      conclusion: run.conclusion ?? null,
      url: run.html_url ?? null,
    };
    if (item.status !== "completed") {
      pending.push(item);
    } else if (item.conclusion === "success") {
      passed.push(item);
    } else {
      failed.push(item);
    }
  }

  const normalizedConflictingPrs = Array.isArray(conflictingPrs) ? conflictingPrs : [];
  const allGreen =
    pushedToOrigin &&
    normalizedConflictingPrs.length === 0 &&
    missing.length === 0 &&
    pending.length === 0 &&
    failed.length === 0;
  if (allGreen) {
    return {
      ok: true,
      bypassed: false,
      allowReason: null,
      commitSha,
      pushedToOrigin,
      passed,
      pending,
      failed,
      missing,
      conflictingPrs: normalizedConflictingPrs,
      summary: `提交 ${String(commitSha).slice(0, 7)} 的远端 GitHub CI 已全部通过（${passed.length}/${requiredChecks.length}）`,
    };
  }

  const reasons = [];
  if (!pushedToOrigin) reasons.push("提交尚未推送到 origin");
  if (normalizedConflictingPrs.length > 0) {
    reasons.push(
      normalizedConflictingPrs
        .map(
          (p) =>
            `PR #${p.number ?? "?"} 与目标分支 ${p.baseRefName ?? "main"} 存在合并冲突 (CONFLICTING)，GitHub 不会触发 pull_request CI；请先执行 git fetch origin && git merge origin/${p.baseRefName ?? "main"} 并重跑 npm run verify`,
        )
        .join("；"),
    );
  }
  if (missing.length > 0) reasons.push(`缺少必填检查: ${missing.map((x) => x.name).join(", ")}`);
  if (pending.length > 0) reasons.push(`仍在运行中: ${pending.map((x) => `${x.name}(${x.status})`).join(", ")}`);
  if (failed.length > 0) reasons.push(`检查未通过: ${failed.map((x) => `${x.name}(${x.conclusion})`).join(", ")}`);
  const failureDetail = reasons.join("；");

  if (normalizedAllow) {
    return {
      ok: true,
      bypassed: true,
      allowReason: normalizedAllow,
      commitSha,
      pushedToOrigin,
      passed,
      pending,
      failed,
      missing,
      conflictingPrs: normalizedConflictingPrs,
      summary: `已通过显式应急参数放行（原因：${normalizedAllow}）；未满足项：${failureDetail}`,
    };
  }

  return {
    ok: false,
    bypassed: false,
    allowReason: null,
    commitSha,
    pushedToOrigin,
    passed,
    pending,
    failed,
    missing,
    conflictingPrs: normalizedConflictingPrs,
    summary: `提交 ${String(commitSha).slice(0, 7)} 远端 GitHub CI 未通过：${failureDetail}`,
  };
}

function tryExec(cmd, args, cwd) {
  try {
    const out = execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, out: out.trim() };
  } catch (err) {
    const stderr = err && typeof err === "object" && "stderr" in err ? String(err.stderr ?? "") : String(err);
    return { ok: false, out: "", error: stderr.trim() || String(err) };
  }
}

export function checkRemoteCi(rootDir = ROOT, opts = {}) {
  const targetRef = opts.commitRef || "HEAD";
  const allowReason = opts.allowReason ?? null;
  const requiredChecks = opts.requiredChecks ?? loadRequiredCiChecks(rootDir);
  const finalize = (res) => {
    if (res.bypassed === true) {
      const auditPath = appendCiBypassAudit(rootDir, res, opts.cwd ?? process.cwd());
      return {
        ...res,
        auditPath,
        summary: `${res.summary}（审计日志：${auditPath}）`,
      };
    }
    return res;
  };

  const shaRes = tryExec("git", ["rev-parse", "--verify", `${targetRef}^{commit}`], rootDir);
  if (!shaRes.ok) {
    return {
      ok: false,
      bypassed: false,
      commitSha: targetRef,
      summary: `无法解析目标提交 "${targetRef}"：${shaRes.error}`,
      passed: [],
      pending: [],
      failed: [],
      missing: [],
    };
  }
  const commitSha = shaRes.out;

  const remoteUrlRes = tryExec("git", ["remote", "get-url", "origin"], rootDir);
  const ownerRepo = remoteUrlRes.ok ? parseGithubOwnerRepo(remoteUrlRes.out) : null;
  if (!ownerRepo) {
    return {
      ok: false,
      bypassed: false,
      commitSha,
      summary: `无法从 git remote origin 解析 GitHub 仓库地址（实得：${remoteUrlRes.out || remoteUrlRes.error}）`,
      passed: [],
      pending: [],
      failed: [],
      missing: [],
    };
  }

  const ghBin = resolveGhBinary(opts.env ?? process.env);
  const apiRes = tryExec(ghBin, ["api", `repos/${ownerRepo}/commits/${commitSha}/check-runs`], rootDir);
  if (!apiRes.ok) {
    const isNotFound = /404|No commit found|Not Found/i.test(apiRes.error);
    if (isNotFound) {
      return finalize(
        evaluateRemoteCheckRuns({
          requiredChecks,
          checkRuns: [],
          commitSha,
          pushedToOrigin: false,
          allowReason,
        }),
      );
    }
    const normalizedAllow = typeof allowReason === "string" ? allowReason.trim() : "";
    if (normalizedAllow) {
      return finalize({
        ok: true,
        bypassed: true,
        allowReason: normalizedAllow,
        commitSha,
        ownerRepo,
        pushedToOrigin: false,
        passed: [],
        pending: [],
        failed: [],
        missing: [],
        summary: `已通过显式应急参数放行（原因：${normalizedAllow}）；远端查询异常：${apiRes.error}`,
      });
    }
    return {
      ok: false,
      bypassed: false,
      commitSha,
      ownerRepo,
      pushedToOrigin: false,
      passed: [],
      pending: [],
      failed: [],
      missing: [],
      summary: `查询 GitHub CI 状态失败（${ghBin}）：${apiRes.error}`,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(apiRes.out);
  } catch (err) {
    return {
      ok: false,
      bypassed: false,
      commitSha,
      ownerRepo,
      passed: [],
      pending: [],
      failed: [],
      missing: [],
      summary: `GitHub API 返回非合法 JSON：${String(err)}`,
    };
  }

  let conflictingPrs = [];
  const prListRes = tryExec(
    ghBin,
    ["pr", "list", "--repo", ownerRepo, "--state", "open", "--json", "number,baseRefName,headRefOid,mergeable,mergeStateStatus"],
    rootDir,
  );
  if (prListRes.ok && prListRes.out) {
    try {
      const parsedPrs = JSON.parse(prListRes.out);
      conflictingPrs = findConflictingOpenPrs(parsedPrs, commitSha);
    } catch {
      conflictingPrs = [];
    }
  }

  const evalRes = evaluateRemoteCheckRuns({
    requiredChecks,
    checkRuns: parsed?.check_runs ?? [],
    commitSha,
    pushedToOrigin: true,
    allowReason,
    conflictingPrs,
  });
  return finalize({ ...evalRes, ownerRepo });
}

export function parseCliArgs(argv) {
  let commitRef = "HEAD";
  let allowReason = null;
  let allowFlagSeen = false;
  let asJson = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      asJson = true;
    } else if (arg === "--commit" && argv[i + 1]) {
      commitRef = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--commit=")) {
      commitRef = arg.slice("--commit=".length);
    } else if (arg === "--allow-unverified-ci") {
      allowFlagSeen = true;
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        allowReason = next;
        i += 1;
      } else {
        allowReason = "";
      }
    } else if (arg.startsWith("--allow-unverified-ci=")) {
      allowFlagSeen = true;
      allowReason = arg.slice("--allow-unverified-ci=".length);
    }
  }
  return { commitRef, allowReason, allowFlagSeen, asJson };
}

const isCli = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const { commitRef, allowReason, allowFlagSeen, asJson } = parseCliArgs(process.argv.slice(2));
  if (allowFlagSeen && (!allowReason || !allowReason.trim())) {
    console.error("[check:remote-ci] FAILED — 使用 --allow-unverified-ci 应急放行时必须提供非空原因说明。");
    process.exit(2);
  }

  const result = checkRemoteCi(ROOT, { commitRef, allowReason });
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok && result.bypassed) {
    console.warn(`[check:remote-ci] WARNING (BYPASSED) — ${result.summary}`);
  } else if (result.ok) {
    console.log(`[check:remote-ci] OK — ${result.summary}`);
    for (const p of result.passed) {
      console.log(`  - [PASS] ${p.name}${p.url ? ` (${p.url})` : ""}`);
    }
  } else {
    console.error(`[check:remote-ci] FAILED — ${result.summary}`);
    for (const f of [...result.failed, ...result.pending, ...result.missing]) {
      console.error(`  - [${f.conclusion ?? f.status}] ${f.name}${f.url ? ` (${f.url})` : ""}`);
    }
    console.error("  如需紧急止血跳过，请显式传入：npm run check:remote-ci -- --allow-unverified-ci \"<原因>\"");
  }
  process.exit(result.ok ? 0 : 1);
}
