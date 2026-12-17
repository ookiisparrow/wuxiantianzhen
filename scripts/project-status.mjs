#!/usr/bin/env node
/**
 * One-command truth dashboard (`npm run project:status`).
 * Verifies live repo truth across 6 dimensions:
 *   1. Latest production release tag vs local changed scope
 *   2. GitHub backup status (origin/main ahead/behind)
 *   3. Real local verify receipt validity for current commit/worktree
 *   4. ROADMAP.md 4-state schema & verified commit/tag bindings
 *   5. Lingering temporary branches (`subagent-*` / `swarm/*`) & git hook status
 *   6. Current mainline station & blocking tasks
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, evaluateVerifyReceipt, resolveCommitSha } from "./verify-receipt.mjs";

export const VALID_ROADMAP_STATUSES = Object.freeze(["待做", "待验收", "已验收待上线", "已上线"]);
const VALID_STATUS_SET = new Set(VALID_ROADMAP_STATUSES);
const TEMP_BRANCH_RE = /^(?:subagent-|swarm\/)/;
const COMMIT_SHA_RE = /\b[0-9a-f]{7,40}\b/gi;
const RELEASE_TAG_RE = /\bv\d+\.\d+\.\d+\b/g;

function tryGit(rootDir, args) {
  try {
    const out = execFileSync("git", ["-c", "core.quotepath=false", ...args], {
      cwd: rootDir,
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

export function parseRoadmap(markdownText) {
  const items = [];
  const schemaErrors = [];
  const lines = markdownText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw.startsWith("|")) continue;
    const cells = raw
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());
    if (cells.length < 6) continue;
    const id = cells[0];
    if (!/^R\d+(?:-\d+)?$/.test(id)) continue;

    const stage = cells[1];
    const title = cells[2];
    const status = cells[3];
    const bindingRaw = cells[4];
    const note = cells[5];

    if (!VALID_STATUS_SET.has(status)) {
      schemaErrors.push(`第 ${i + 1} 行 ${id}: 非法状态「${status}」（仅允许：${VALID_ROADMAP_STATUSES.join(" / ")}）`);
    }

    const strippedBinding = bindingRaw.replace(/`/g, "");
    const tags = [...new Set(strippedBinding.match(RELEASE_TAG_RE) ?? [])];
    const commits = [...new Set((strippedBinding.match(COMMIT_SHA_RE) ?? []).map((s) => s.toLowerCase()))];

    items.push({
      line: i + 1,
      id,
      stage,
      title,
      status,
      bindingRaw,
      tags,
      commits,
      note,
    });
  }

  return { items, schemaErrors };
}

function classifyChangedFiles(files) {
  const buckets = {
    cloud: 0,
    workstation: 0,
    admin: 0,
    shared: 0,
    mpWeaver: 0,
    mpBuyer: 0,
    scriptsCiDocs: 0,
  };
  for (const f of files) {
    if (f.startsWith("packages/cloud/") || /^cloudbaserc(?:\.prod)?\.json$/.test(f)) buckets.cloud += 1;
    else if (f.startsWith("packages/workstation/") || f === "scripts/dev-server.ts") buckets.workstation += 1;
    else if (f.startsWith("packages/admin/")) buckets.admin += 1;
    else if (f.startsWith("packages/shared/")) buckets.shared += 1;
    else if (f.startsWith("packages/mp-weaver/")) buckets.mpWeaver += 1;
    else if (f.startsWith("packages/mp-buyer/")) buckets.mpBuyer += 1;
    else buckets.scriptsCiDocs += 1;
  }
  return buckets;
}

function inspectReleaseScope(rootDir) {
  const pkgPath = path.join(rootDir, "package.json");
  const pkgVersion = fs.existsSync(pkgPath) ? String(JSON.parse(fs.readFileSync(pkgPath, "utf8")).version ?? "") : "";
  const tagsRes = tryGit(rootDir, ["tag", "--list", "v[0-9]*.[0-9]*.[0-9]*", "--sort=-v:refname"]);
  const tags = tagsRes.ok && tagsRes.out ? tagsRes.out.split(/\r?\n/).filter(Boolean) : [];
  const latestTag = tags[0] ?? null;

  let latestTagCommit = null;
  let latestTagDate = null;
  let commitsSinceTag = 0;
  let changedFiles = [];

  if (latestTag) {
    const tagCommitRes = tryGit(rootDir, ["rev-list", "-n", "1", latestTag]);
    latestTagCommit = tagCommitRes.ok ? tagCommitRes.out.slice(0, 7) : null;
    const tagDateRes = tryGit(rootDir, ["log", "-1", "--format=%cs", latestTag]);
    latestTagDate = tagDateRes.ok ? tagDateRes.out : null;

    const countRes = tryGit(rootDir, ["rev-list", "--count", `${latestTag}..HEAD`]);
    commitsSinceTag = countRes.ok ? Number(countRes.out) || 0 : 0;

    const diffRes = tryGit(rootDir, ["diff", "--name-only", `${latestTag}..HEAD`]);
    changedFiles = diffRes.ok && diffRes.out ? diffRes.out.split(/\r?\n/).filter(Boolean) : [];
  }

  const statusRes = tryGit(rootDir, ["status", "--porcelain=v1", "-uall"]);
  const dirtyLines = statusRes.ok && statusRes.out ? statusRes.out.split(/\r?\n/).filter(Boolean) : [];

  return {
    pkgVersion,
    latestTag,
    latestTagCommit,
    latestTagDate,
    commitsSinceTag,
    changedFileCount: changedFiles.length,
    buckets: classifyChangedFiles(changedFiles),
    uncommittedCount: dirtyLines.length,
    uncommittedSample: dirtyLines.slice(0, 8).map((line) => line.trim()),
  };
}

function inspectGithubBackup(rootDir) {
  const remoteRes = tryGit(rootDir, ["remote", "get-url", "origin"]);
  if (!remoteRes.ok) {
    return { configured: false, remoteUrl: null, status: "no_origin", ahead: 0, behind: 0, originRef: null, originCommit: null, originDate: null };
  }

  const originMainExists = tryGit(rootDir, ["rev-parse", "--verify", "refs/remotes/origin/main"]);
  if (!originMainExists.ok) {
    return {
      configured: true,
      remoteUrl: remoteRes.out,
      status: "no_origin_main",
      ahead: 0,
      behind: 0,
      originRef: "origin/main",
      originCommit: null,
      originDate: null,
    };
  }

  const originCommit = originMainExists.out.slice(0, 7);
  const originDateRes = tryGit(rootDir, ["log", "-1", "--format=%ci", "refs/remotes/origin/main"]);
  const lrRes = tryGit(rootDir, ["rev-list", "--left-right", "--count", "refs/remotes/origin/main...HEAD"]);
  let behind = 0;
  let ahead = 0;
  if (lrRes.ok) {
    const parts = lrRes.out.split(/\s+/).map((n) => Number(n));
    behind = parts[0] || 0;
    ahead = parts[1] || 0;
  }

  let status = "synced";
  if (ahead > 0 && behind > 0) status = "diverged";
  else if (ahead > 0) status = "ahead_unpushed";
  else if (behind > 0) status = "behind_remote";

  return {
    configured: true,
    remoteUrl: remoteRes.out,
    status,
    ahead,
    behind,
    originRef: "origin/main",
    originCommit,
    originDate: originDateRes.ok ? originDateRes.out : null,
  };
}

function isAncestorOfHead(rootDir, ref) {
  const res = tryGit(rootDir, ["merge-base", "--is-ancestor", ref, "HEAD"]);
  return res.ok;
}

function tagExists(rootDir, tag) {
  return tryGit(rootDir, ["rev-parse", "--verify", `refs/tags/${tag}`]).ok;
}

export function auditRoadmapBindings(rootDir, parsed) {
  const issues = [...parsed.schemaErrors];
  const counts = { 待做: 0, 待验收: 0, 已验收待上线: 0, 已上线: 0 };
  const verifiedChecked = [];

  for (const item of parsed.items) {
    if (Object.prototype.hasOwnProperty.call(counts, item.status)) {
      counts[item.status] += 1;
    }

    if (item.status === "已验收待上线") {
      if (item.commits.length === 0) {
        issues.push(`${item.id}（已验收待上线）缺少绑定的提交号 SHA`);
      } else {
        for (const sha of item.commits) {
          const full = resolveCommitSha(rootDir, sha);
          if (!full) {
            issues.push(`${item.id}（已验收待上线）绑定提交 ${sha} 在 Git 历史中不存在`);
          } else if (!isAncestorOfHead(rootDir, full)) {
            issues.push(`${item.id}（已验收待上线）绑定提交 ${sha} 不在当前 HEAD 祖先链中`);
          } else {
            verifiedChecked.push({ id: item.id, status: item.status, ref: sha, ok: true });
          }
        }
      }
    } else if (item.status === "已上线") {
      if (item.tags.length === 0 && item.commits.length === 0) {
        issues.push(`${item.id}（已上线）缺少绑定的正式版 Tag 或提交号 SHA`);
      } else {
        for (const tag of item.tags) {
          if (!tagExists(rootDir, tag)) {
            issues.push(`${item.id}（已上线）绑定 Tag ${tag} 不存在`);
          } else {
            verifiedChecked.push({ id: item.id, status: item.status, ref: tag, ok: true });
          }
        }
        for (const sha of item.commits) {
          const full = resolveCommitSha(rootDir, sha);
          if (!full) {
            issues.push(`${item.id}（已上线）绑定提交 ${sha} 不存在`);
          } else if (!isAncestorOfHead(rootDir, full)) {
            issues.push(`${item.id}（已上线）绑定提交 ${sha} 不在当前 HEAD 祖先链中`);
          } else {
            verifiedChecked.push({ id: item.id, status: item.status, ref: sha, ok: true });
          }
        }
      }
    } else if (item.status === "待验收") {
      for (const sha of item.commits) {
        const full = resolveCommitSha(rootDir, sha);
        if (!full) {
          issues.push(`${item.id}（待验收）候选提交 ${sha} 在 Git 历史中不存在`);
        }
      }
    }
  }

  return {
    ok: issues.length === 0 && parsed.items.length > 0,
    total: parsed.items.length,
    counts,
    verifiedChecked,
    issues,
  };
}

function inspectBranchesAndHooks(rootDir) {
  const branchesRes = tryGit(rootDir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
  const allBranches = branchesRes.ok && branchesRes.out ? branchesRes.out.split(/\r?\n/).filter(Boolean) : [];
  const tempBranches = allBranches.filter((b) => TEMP_BRANCH_RE.test(b));

  const mainRef = allBranches.includes("main") ? "main" : "HEAD";
  const merged = [];
  const unmerged = [];
  for (const b of tempBranches) {
    if (tryGit(rootDir, ["merge-base", "--is-ancestor", b, mainRef]).ok) merged.push(b);
    else unmerged.push(b);
  }

  const wtRes = tryGit(rootDir, ["worktree", "list", "--porcelain"]);
  const attachedBranches = new Set();
  if (wtRes.ok && wtRes.out) {
    for (const line of wtRes.out.split(/\r?\n/)) {
      if (line.startsWith("branch refs/heads/")) {
        attachedBranches.add(line.slice("branch refs/heads/".length).trim());
      }
    }
  }

  const mergedWithWorktree = merged.filter((b) => attachedBranches.has(b));
  const mergedStandalone = merged.filter((b) => !attachedBranches.has(b));

  const hooksPathRes = tryGit(rootDir, ["config", "--local", "--get", "core.hooksPath"]);
  const hooksPath = hooksPathRes.ok ? hooksPathRes.out : null;
  const prePushExists = fs.existsSync(path.join(rootDir, ".githooks/pre-push"));
  const prePushActive = hooksPath === ".githooks" && prePushExists;

  return {
    totalTempBranches: tempBranches.length,
    mergedCount: merged.length,
    mergedStandaloneCount: mergedStandalone.length,
    mergedWithWorktreeCount: mergedWithWorktree.length,
    unmergedCount: unmerged.length,
    unmerged,
    hooksPath,
    prePushActive,
  };
}

function detectCurrentStation(items) {
  const pendingVerification = items.filter((i) => i.status === "待验收");
  const readyToRelease = items.filter((i) => i.status === "已验收待上线");
  const todoItems = items.filter((i) => i.status === "待做");
  const firstUnfinished = items.find((i) => i.status !== "已上线") ?? null;

  return {
    activeStage: firstUnfinished ? firstUnfinished.stage : "全部已上线",
    firstBlocker: firstUnfinished,
    pendingVerification,
    readyToRelease,
    nextTodo: todoItems[0] ?? null,
  };
}

export function collectProjectStatus(rootDir = ROOT) {
  const headRes = tryGit(rootDir, ["rev-parse", "--short=7", "HEAD"]);
  const branchRes = tryGit(rootDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const release = inspectReleaseScope(rootDir);
  const github = inspectGithubBackup(rootDir);
  const verify = evaluateVerifyReceipt(rootDir);

  const roadmapPath = path.join(rootDir, "ROADMAP.md");
  let roadmap;
  let station;
  if (!fs.existsSync(roadmapPath)) {
    roadmap = {
      exists: false,
      ok: false,
      total: 0,
      counts: { 待做: 0, 待验收: 0, 已验收待上线: 0, 已上线: 0 },
      verifiedChecked: [],
      issues: ["根目录缺少 ROADMAP.md"],
    };
    station = {
      activeStage: "缺少 ROADMAP.md",
      firstBlocker: null,
      pendingVerification: [],
      readyToRelease: [],
      nextTodo: null,
    };
  } else {
    const parsed = parseRoadmap(fs.readFileSync(roadmapPath, "utf8"));
    const audit = auditRoadmapBindings(rootDir, parsed);
    roadmap = { exists: true, ...audit };
    station = detectCurrentStation(parsed.items);
  }

  const branches = inspectBranchesAndHooks(rootDir);

  return {
    checkedAt: new Date().toISOString(),
    branch: branchRes.ok ? branchRes.out : "HEAD",
    headShort: headRes.ok ? headRes.out : "unknown",
    release,
    github,
    verify,
    roadmap,
    branches,
    station,
  };
}

function formatBuckets(b) {
  const parts = [];
  if (b.cloud > 0) parts.push(`云端 ${b.cloud}`);
  if (b.workstation > 0) parts.push(`工作站 ${b.workstation}`);
  if (b.admin > 0) parts.push(`总控台 ${b.admin}`);
  if (b.shared > 0) parts.push(`共享层 ${b.shared}`);
  if (b.mpWeaver > 0) parts.push(`织女端 ${b.mpWeaver}`);
  if (b.mpBuyer > 0) parts.push(`买家端 ${b.mpBuyer}`);
  if (b.scriptsCiDocs > 0) parts.push(`脚本/CI/文档 ${b.scriptsCiDocs}`);
  return parts.length > 0 ? parts.join("、") : "无改动";
}

export function formatProjectStatus(report) {
  const lines = [];
  lines.push("========================================================");
  lines.push(`无限天真 · 项目真账快照（分支 ${report.branch} @ ${report.headShort}）`);
  lines.push("========================================================");

  // 1. 线上最新正式版 Tag vs 本地改动范围
  const r = report.release;
  lines.push("\n1) 线上最新正式版 Tag vs 本地改动范围");
  if (r.latestTag) {
    lines.push(`   - 最新正式版 Tag：${r.latestTag}（提交 ${r.latestTagCommit ?? "?"}，日期 ${r.latestTagDate ?? "?"}）· 当前 package.json 版本 v${r.pkgVersion}`);
    lines.push(`   - 未上线累积改动：${r.commitsSinceTag} 笔提交，共 ${r.changedFileCount} 个文件（${formatBuckets(r.buckets)}）`);
  } else {
    lines.push(`   - 尚未找到 vX.Y.Z 正式版 Tag · 当前 package.json 版本 v${r.pkgVersion}`);
  }
  lines.push(
    r.uncommittedCount === 0
      ? "   - 当前工作区：干净（0 未提交改动）"
      : `   - 当前工作区：有 ${r.uncommittedCount} 处未提交改动（示例：${r.uncommittedSample.slice(0, 3).join("; ")}）`,
  );

  // 2. GitHub 备份状态
  const g = report.github;
  lines.push("\n2) GitHub 备份状态");
  if (!g.configured) {
    lines.push("   - 警告：未配置 origin 远端仓库");
  } else if (g.status === "synced") {
    lines.push(`   - 已同步：HEAD 与 origin/main 一致（${g.originCommit}，最近推送 ${g.originDate ?? "?"}）`);
  } else if (g.status === "ahead_unpushed") {
    lines.push(`   - 未推送：本地领先 origin/main 共 ${g.ahead} 笔提交（远端停在 ${g.originCommit}）`);
  } else if (g.status === "behind_remote") {
    lines.push(`   - 落后远端：origin/main 领先本地 ${g.behind} 笔提交（远端 ${g.originCommit}）`);
  } else if (g.status === "diverged") {
    lines.push(`   - 已分叉：本地领先 ${g.ahead} 笔且落后 ${g.behind} 笔（origin/main @ ${g.originCommit}）`);
  } else {
    lines.push(`   - 远端存在（${g.remoteUrl}），但本地尚未跟踪 origin/main`);
  }

  // 3. 当前提交 verify 回执
  const v = report.verify;
  lines.push("\n3) 当前提交 verify 防造假回执");
  const icon = v.okForStatus ? "[通过]" : "[未通过]";
  lines.push(`   - 状态：${icon} ${v.reason}`);
  if (v.receipt) {
    const stepOkCount = Array.isArray(v.receipt.steps) ? v.receipt.steps.filter((s) => s.ok).length : 0;
    lines.push(
      `   - 回执详情：提交 ${v.receipt.shortCommit} · 时间 ${v.receipt.finishedAtCst ?? v.receipt.finishedAt} · 门禁 ${stepOkCount}/11 · 耗时 ${(Number(v.receipt.durationMs || 0) / 1000).toFixed(1)}s`,
    );
  }

  // 4. ROADMAP 已验收项绑定提交号核对
  const m = report.roadmap;
  lines.push("\n4) ROADMAP.md 四态统计与绑定提交号核对");
  lines.push(
    `   - 任务统计（共 ${m.total} 项）：待做 ${m.counts.待做} ｜ 待验收 ${m.counts.待验收} ｜ 已验收待上线 ${m.counts.已验收待上线} ｜ 已上线 ${m.counts.已上线}`,
  );
  if (m.ok) {
    const refs = m.verifiedChecked.map((x) => `${x.id}=${x.ref}`).join(", ") || "无";
    lines.push(`   - 绑定核对：[通过] 全部已验收/已上线提交号与 Tag 均真实有效（${refs}）`);
  } else {
    lines.push(`   - 绑定核对：[异常] 发现 ${m.issues.length} 处问题：`);
    for (const issue of m.issues) {
      lines.push(`     * ${issue}`);
    }
  }

  // 5. 残留临时分支 & pre-push 锁
  const b = report.branches;
  lines.push("\n5) 残留临时分支与本地推送锁");
  lines.push(
    `   - subagent-*/swarm/* 残留分支：共 ${b.totalTempBranches} 条（已合并进 main：${b.mergedCount} 条，其中独立分支 ${b.mergedStandaloneCount} 条、挂旧 worktree ${b.mergedWithWorktreeCount} 条；未合并：${b.unmergedCount} 条）`,
  );
  if (b.mergedCount > 0) {
    lines.push("   - 清理方式：先运行 npm run branches:clean 查看清单确认，再决定是否 --apply");
  }
  lines.push(
    b.prePushActive
      ? "   - pre-push 防推坏代码锁：[已激活] core.hooksPath=.githooks"
      : `   - pre-push 防推坏代码锁：[未激活] core.hooksPath=${b.hooksPath ?? "未配置"}（运行 npm run hooks:install 一键启用）`,
  );

  // 6. 当前卡在主线哪一站
  const s = report.station;
  lines.push("\n6) 当前卡在主线哪一站");
  lines.push(`   - 当前所处阶段：${s.activeStage}`);
  if (s.pendingVerification.length > 0) {
    lines.push("   - 优先阻塞（待新窗口独立验收）：");
    for (const item of s.pendingVerification) {
      lines.push(`     * ${item.id}：${item.title}`);
    }
  }
  if (s.readyToRelease.length > 0) {
    lines.push("   - 已验收待上线（可走 release-wxtz 发正式版）：");
    for (const item of s.readyToRelease) {
      lines.push(`     * ${item.id}（${item.bindingRaw.replace(/`/g, "")}）：${item.title}`);
    }
  }
  if (s.nextTodo) {
    lines.push(`   - 下一项待做：${s.nextTodo.id}（${s.nextTodo.stage}）— ${s.nextTodo.title}`);
  }
  lines.push("========================================================");
  return lines.join("\n");
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const asJson = process.argv.includes("--json");
  const strict = process.argv.includes("--strict");
  const report = collectProjectStatus(ROOT);
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatProjectStatus(report));
  }
  if (strict && (!report.roadmap.ok || !report.verify.okForStatus)) {
    process.exit(1);
  }
}
