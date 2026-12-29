#!/usr/bin/env node
/**
 * Zero-rebuild, zero-git-checkout rollback deployer using SHA-256 verified frozen release archives.
 * Restores archived cloud bundle (`dist/cloud/wxtz-api`), 2 KiB `/admin` entry pointer, and workstation symlink.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { ROOT, isMainModule } from "./verify-receipt.mjs";

export const RELEASES_ROOT_REL = ".local-dev/releases";
export const RELEASE_HISTORY_FILE = "history.jsonl";
const PROD_DEPLOY_CONFIG_REL = ".local-dev/cloudbaserc.prod.deploy.json";
const DEFAULT_PROD_ENV_ID = "cloud1-d8g0zdtwsc86f0ed8";
const MAX_TOP_ENTRY_BYTES = 2048;
const SAFE_RELEASE_ID_RE = /^[A-Za-z0-9._-]+$/;
const VALID_ROLLBACK_TARGETS = new Set(["fn", "hosting", "workstation", "all"]);

export function sanitizeReleaseId(raw) {
  const id = String(raw ?? "").trim();
  if (!id || !SAFE_RELEASE_ID_RE.test(id) || id === "." || id === ".." || id.includes("..")) {
    throw new Error(`非法 releaseId: "${raw}"`);
  }
  return id;
}

export function sha256File(absPath) {
  return crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
}

export function collectFilesManifest(baseDir) {
  const files = {};
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`归档目录禁止包含软链：${path.relative(baseDir, full)}`);
      }
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (!st.isFile()) continue;
      const rel = path.relative(baseDir, full).replace(/\\/g, "/");
      if (rel === "manifest.json") continue;
      files[rel] = sha256File(full);
    }
  };
  walk(baseDir);
  return files;
}

function copyDirDereference(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const from = path.join(srcDir, ent.name);
    const to = path.join(dstDir, ent.name);
    if (ent.isDirectory()) copyDirDereference(from, to);
    else if (ent.isFile()) fs.copyFileSync(from, to);
  }
}

export function archiveReleaseArtifacts({
  rootDir = ROOT,
  releaseMeta,
  targets,
  envId,
  workstationPrevReleaseId = null,
  workstationReleaseId = null,
  adminDistDir = path.join(rootDir, ".local-dev/admin-dist"),
  cloudDistDir = path.join(rootDir, "dist/cloud/wxtz-api"),
  releasesRoot = path.join(rootDir, RELEASES_ROOT_REL),
}) {
  const releaseId = sanitizeReleaseId(releaseMeta.releaseId);
  const archiveDir = path.join(releasesRoot, releaseId);
  const tmpDir = `${archiveDir}.tmp-${process.pid}-${Date.now()}`;
  fs.mkdirSync(releasesRoot, { recursive: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const targetSet = new Set(targets);
  try {
    if (targetSet.has("fn")) {
      if (!fs.existsSync(cloudDistDir)) {
        throw new Error(`云函数构建产物不存在：${cloudDistDir}`);
      }
      copyDirDereference(cloudDistDir, path.join(tmpDir, "cloud"));
    }
    if (targetSet.has("hosting")) {
      const releaseSrc = path.join(adminDistDir, "releases", releaseId);
      const entryIndexSrc = path.join(adminDistDir, "index.html");
      const entryJsonSrc = path.join(adminDistDir, "release.json");
      if (!fs.existsSync(releaseSrc) || !fs.existsSync(entryIndexSrc) || !fs.existsSync(entryJsonSrc)) {
        throw new Error(`总控台版本化构建产物不完整（期望 ${releaseSrc} 及顶层 index.html/release.json）`);
      }
      const entryBytes = fs.statSync(entryIndexSrc).size;
      if (entryBytes > MAX_TOP_ENTRY_BYTES) {
        throw new Error(`总控台顶层入口超过 2 KiB 上限（实际 ${entryBytes} B）`);
      }
      copyDirDereference(releaseSrc, path.join(tmpDir, "admin-release"));
      const entryDstDir = path.join(tmpDir, "admin-entry");
      fs.mkdirSync(entryDstDir, { recursive: true });
      fs.copyFileSync(entryIndexSrc, path.join(entryDstDir, "index.html"));
      fs.copyFileSync(entryJsonSrc, path.join(entryDstDir, "release.json"));
    }

    const files = collectFilesManifest(tmpDir);
    const manifest = {
      schemaVersion: 1,
      releaseId,
      version: String(releaseMeta.version),
      gitSha: String(releaseMeta.gitSha),
      shortSha: String(releaseMeta.shortSha ?? String(releaseMeta.gitSha).slice(0, 7)),
      envId: String(envId),
      targets: [...targetSet],
      workstationReleaseId: workstationReleaseId ?? (targetSet.has("workstation") ? releaseId : null),
      workstationPrevReleaseId,
      createdAt: new Date().toISOString(),
      fileCount: Object.keys(files).length,
      files,
    };
    fs.writeFileSync(path.join(tmpDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const prevBackup = fs.existsSync(archiveDir) ? `${archiveDir}.prev-${process.pid}-${Date.now()}` : null;
    if (prevBackup) fs.renameSync(archiveDir, prevBackup);
    try {
      fs.renameSync(tmpDir, archiveDir);
    } catch (err) {
      if (prevBackup && fs.existsSync(prevBackup) && !fs.existsSync(archiveDir)) fs.renameSync(prevBackup, archiveDir);
      throw err;
    }
    if (prevBackup) fs.rmSync(prevBackup, { recursive: true, force: true });
    return { archiveDir, manifest };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

export function verifyReleaseArchive(archiveDir) {
  const manifestPath = path.join(archiveDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, error: `归档缺少 manifest.json：${archiveDir}`, manifest: null };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    return { ok: false, error: `manifest.json 解析失败：${err instanceof Error ? err.message : String(err)}`, manifest: null };
  }
  if (!manifest || typeof manifest !== "object" || !manifest.files || typeof manifest.files !== "object") {
    return { ok: false, error: "manifest.json 缺少 files 清单", manifest: null };
  }

  let actualFiles;
  try {
    actualFiles = collectFilesManifest(archiveDir);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), manifest };
  }

  const expectedEntries = Object.entries(manifest.files);
  for (const [rel, expectedHash] of expectedEntries) {
    if (rel.includes("..") || rel.startsWith("/") || rel.includes("\\")) {
      return { ok: false, error: `manifest.json 含非法相对路径：${rel}`, manifest };
    }
    if (!Object.prototype.hasOwnProperty.call(actualFiles, rel)) {
      return { ok: false, error: `归档文件缺失：${rel}`, manifest };
    }
    if (actualFiles[rel] !== expectedHash) {
      return { ok: false, error: `归档文件 SHA-256 校验失败：${rel}（预期 ${String(expectedHash).slice(0, 12)}，实际 ${String(actualFiles[rel]).slice(0, 12)}）`, manifest };
    }
  }
  for (const rel of Object.keys(actualFiles)) {
    if (!Object.prototype.hasOwnProperty.call(manifest.files, rel)) {
      return { ok: false, error: `归档含未登记多余文件：${rel}`, manifest };
    }
  }
  const entryHtml = path.join(archiveDir, "admin-entry/index.html");
  if (fs.existsSync(entryHtml)) {
    const bytes = fs.statSync(entryHtml).size;
    if (bytes > MAX_TOP_ENTRY_BYTES) {
      return { ok: false, error: `归档顶层入口超过 2 KiB 上限（实际 ${bytes} B）`, manifest };
    }
  }
  return { ok: true, error: null, manifest };
}

export function appendReleaseHistory(releasesRoot, entry) {
  fs.mkdirSync(releasesRoot, { recursive: true });
  const histPath = path.join(releasesRoot, RELEASE_HISTORY_FILE);
  fs.appendFileSync(histPath, `${JSON.stringify(entry)}\n`, "utf8");
  return histPath;
}

export function readReleaseHistory(releasesRoot) {
  const histPath = path.join(releasesRoot, RELEASE_HISTORY_FILE);
  if (!fs.existsSync(histPath)) return [];
  return fs.readFileSync(histPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
}

function readDefaultEnvId(rootDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(rootDir, "cloudbaserc.prod.json"), "utf8"));
    if (typeof parsed?.envId === "string" && parsed.envId.trim()) return parsed.envId.trim();
  } catch {}
  return DEFAULT_PROD_ENV_ID;
}

export function selectRollbackReleaseId({ releasesRoot, requestedTo, history }) {
  if (requestedTo) return sanitizeReleaseId(requestedTo);
  const resolvedHistory = history ?? readReleaseHistory(releasesRoot);
  const deployEntries = resolvedHistory.filter((h) => h && h.kind !== "rollback" && h.kind !== "rollback-partial" && typeof h.releaseId === "string");
  if (deployEntries.length > 0) {
    const latest = deployEntries[deployEntries.length - 1];
    if (latest.previousReleaseId && fs.existsSync(path.join(releasesRoot, latest.previousReleaseId, "manifest.json"))) {
      return sanitizeReleaseId(latest.previousReleaseId);
    }
    for (let i = deployEntries.length - 2; i >= 0; i -= 1) {
      const candidate = deployEntries[i].releaseId;
      if (candidate !== latest.releaseId && fs.existsSync(path.join(releasesRoot, candidate, "manifest.json"))) {
        return sanitizeReleaseId(candidate);
      }
    }
  }
  if (!fs.existsSync(releasesRoot)) return null;
  const archived = fs.readdirSync(releasesRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(releasesRoot, d.name, "manifest.json")))
    .map((d) => ({ name: d.name, mtimeMs: fs.statSync(path.join(releasesRoot, d.name)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  return archived.length >= 2 ? archived[1].name : archived[0]?.name ?? null;
}

function defaultRunCmd(cmd, args, { cwd }) {
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error ? String(res.error) : null,
  };
}

function formatFailure(res) {
  return [res.stderr, res.stdout, res.error].map((x) => String(x ?? "").trim()).filter(Boolean).join(" | ") || `exit=${res.status}`;
}

export function buildRollbackPlan({ target = "all", releaseId, archiveDir, envId, workstationReleaseId, reuploadRelease = false, nodeBin = process.execPath, tcbBin = "tcb" }) {
  const plan = [];
  if (target === "hosting" || target === "all") {
    if (reuploadRelease) {
      plan.push({
        name: "rollback_hosting_release",
        target: "hosting",
        cmd: tcbBin,
        args: ["hosting", "deploy", path.join(archiveDir, "admin-release"), `/admin/releases/${releaseId}`, "-e", envId],
        mutatesCloud: true,
      });
    }
    plan.push({
      name: "rollback_hosting_entry",
      target: "hosting",
      cmd: tcbBin,
      args: ["hosting", "deploy", path.join(archiveDir, "admin-entry"), "/admin", "-e", envId],
      mutatesCloud: true,
    });
  }
  if (target === "fn" || target === "all") {
    plan.push({
      name: "rollback_fn",
      target: "fn",
      cmd: tcbBin,
      args: ["--config-file", PROD_DEPLOY_CONFIG_REL, "fn", "deploy", "wxtz-api", "--force", "--json"],
      mutatesCloud: true,
    });
  }
  if (target === "workstation" || target === "all") {
    plan.push({
      name: "rollback_workstation",
      target: "workstation",
      cmd: nodeBin,
      args: ["scripts/manage-daemons.mjs", "rollback-release", "--to", workstationReleaseId || releaseId],
      mutatesCloud: false,
    });
  }
  return plan;
}

export function parseRollbackCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      to: { type: "string" },
      target: { type: "string", default: "all" },
      "env-id": { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "confirm-rollback": { type: "boolean", default: false },
      "confirm-prod-release": { type: "boolean", default: false },
      "reupload-release": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const target = String(values.target ?? "all");
  if (!VALID_ROLLBACK_TARGETS.has(target)) {
    throw new Error(`非法 --target "${target}"，仅支持 fn|hosting|workstation|all`);
  }
  return {
    to: values.to?.trim() || null,
    target,
    envId: values["env-id"]?.trim() || "",
    dryRun: Boolean(values["dry-run"]),
    confirmRollback: Boolean(values["confirm-rollback"] || values["confirm-prod-release"]),
    reuploadRelease: Boolean(values["reupload-release"]),
    help: Boolean(values.help),
  };
}

export function runReleaseRollback(opts = {}) {
  const startedAtMs = Date.now();
  const rootDir = opts.rootDir ?? ROOT;
  const releasesRoot = opts.releasesRoot ?? path.join(rootDir, RELEASES_ROOT_REL);
  const target = opts.target ?? "all";
  const dryRun = Boolean(opts.dryRun);
  const confirmed = Boolean(opts.confirmRollback ?? opts.confirmProdRelease);
  const reuploadRelease = Boolean(opts.reuploadRelease);
  const envId = String(opts.envId || process.env.WXTZ_TCB_ENV_ID || readDefaultEnvId(rootDir)).trim();
  const nodeBin = opts.nodeBin ?? process.execPath;
  const tcbBin = opts.tcbBin ?? (process.env.WXTZ_TCB_BIN || "tcb");
  const runCmd = opts.runCmd ?? defaultRunCmd;
  const checkDeployConfigExists = opts.checkDeployConfigExists ?? ((dir) => fs.existsSync(path.join(dir, PROD_DEPLOY_CONFIG_REL)));
  const cloudDistDir = opts.cloudDistDir ?? path.join(rootDir, "dist/cloud/wxtz-api");
  const adminDistDir = opts.adminDistDir ?? path.join(rootDir, ".local-dev/admin-dist");

  if (!VALID_ROLLBACK_TARGETS.has(target)) {
    return { ok: false, blockedAt: "args", target, envId, dryRun, confirmed, steps: [], plan: [], executed: [], error: `非法 --target "${target}"` };
  }

  let releaseId;
  try {
    releaseId = selectRollbackReleaseId({ releasesRoot, requestedTo: opts.to });
  } catch (err) {
    return { ok: false, blockedAt: "select_release", target, envId, dryRun, confirmed, steps: [], plan: [], executed: [], error: err instanceof Error ? err.message : String(err) };
  }
  if (!releaseId) {
    return { ok: false, blockedAt: "select_release", target, envId, dryRun, confirmed, steps: [], plan: [], executed: [], error: `未找到可回滚的冻结归档（${releasesRoot}）` };
  }

  const archiveDir = path.join(releasesRoot, releaseId);
  const verify = verifyReleaseArchive(archiveDir);
  if (!verify.ok) {
    return {
      ok: false, blockedAt: "verify_archive", releaseId, archiveDir, target, envId, dryRun, confirmed,
      steps: [{ name: "verify_archive", status: "failed" }], plan: [], executed: [],
      error: `归档完整性校验失败（Fail-Closed）：${verify.error}`,
    };
  }
  const steps = [{ name: "verify_archive", status: "passed" }];
  const manifest = verify.manifest;
  const needed = target === "all" ? ["fn", "hosting", "workstation"] : [target];
  for (const part of needed) {
    if (part === "fn" && !fs.existsSync(path.join(archiveDir, "cloud"))) {
      return { ok: false, blockedAt: "archive_missing_target", releaseId, target, envId, dryRun, confirmed, steps, plan: [], executed: [], error: `归档 ${releaseId} 不包含 cloud 云包` };
    }
    if (part === "hosting" && (!fs.existsSync(path.join(archiveDir, "admin-entry/index.html")) || !fs.existsSync(path.join(archiveDir, "admin-entry/release.json")))) {
      return { ok: false, blockedAt: "archive_missing_target", releaseId, target, envId, dryRun, confirmed, steps, plan: [], executed: [], error: `归档 ${releaseId} 不包含完整的 admin-entry 静态入口（index.html / release.json）` };
    }
    if (part === "hosting" && reuploadRelease && !fs.existsSync(path.join(archiveDir, "admin-release"))) {
      return { ok: false, blockedAt: "archive_missing_target", releaseId, target, envId, dryRun, confirmed, steps, plan: [], executed: [], error: `归档 ${releaseId} 不包含 admin-release 子目录` };
    }
    if (part === "workstation" && !manifest.workstationReleaseId) {
      return { ok: false, blockedAt: "archive_missing_target", releaseId, target, envId, dryRun, confirmed, steps, plan: [], executed: [], error: `归档 ${releaseId} 不包含 workstationReleaseId 目标快照` };
    }
  }

  const wsReleaseId = manifest.workstationReleaseId || releaseId;
  const plan = buildRollbackPlan({ target, releaseId, archiveDir, envId, workstationReleaseId: wsReleaseId, reuploadRelease, nodeBin, tcbBin });
  if (dryRun) {
    steps.push({ name: "confirm_rollback", status: "skipped_dry_run" });
    return { ok: true, blockedAt: null, releaseId, archiveDir, target, envId, dryRun: true, confirmed, steps, plan, executed: [], durationMs: Date.now() - startedAtMs };
  }
  if (!confirmed) {
    steps.push({ name: "confirm_rollback", status: "failed" });
    return { ok: false, blockedAt: "confirm_rollback", releaseId, archiveDir, target, envId, dryRun: false, confirmed: false, steps, plan, executed: [], error: "正式回滚需要显式传入 --confirm-rollback 或 --confirm-prod-release；未执行任何写操作。" };
  }
  steps.push({ name: "confirm_rollback", status: "passed" });

  if ((target === "fn" || target === "all") && !checkDeployConfigExists(rootDir)) {
    steps.push({ name: "prod_deploy_config", status: "failed" });
    return { ok: false, blockedAt: "prod_deploy_config", releaseId, archiveDir, target, envId, dryRun: false, confirmed: true, steps, plan, executed: [], error: `缺少 ${PROD_DEPLOY_CONFIG_REL}（0600）` };
  }

  const executed = [];
  const recordPartialRollback = (failedStep, reason) => {
    const succeededSteps = executed.filter((e) => e.status === 0).map((e) => e.name);
    if (succeededSteps.length === 0) return null;
    try {
      appendReleaseHistory(releasesRoot, {
        kind: "rollback-partial",
        releaseId,
        target,
        envId,
        workstationReleaseId: wsReleaseId,
        failedStep,
        executedSteps: succeededSteps,
        error: reason,
        durationMs: Date.now() - startedAtMs,
        recordedAt: new Date().toISOString(),
      });
      return null;
    } catch (histErr) {
      return histErr instanceof Error ? histErr.message : String(histErr);
    }
  };
  const failStep = (stepName, errorMsg, extraStep = {}) => {
    steps.push({ name: stepName, status: "failed", ...extraStep });
    const historyError = recordPartialRollback(stepName, errorMsg);
    return {
      ok: false,
      blockedAt: stepName,
      releaseId,
      archiveDir,
      target,
      envId,
      dryRun: false,
      confirmed: true,
      steps,
      plan,
      executed,
      error: errorMsg,
      ...(historyError ? { historyError } : {}),
    };
  };

  for (const item of plan) {
    let res;
    if (item.name === "rollback_fn") {
      const parent = path.dirname(cloudDistDir);
      let cloudBackupDir = null;
      try {
        fs.mkdirSync(parent, { recursive: true });
        if (fs.existsSync(cloudDistDir)) {
          cloudBackupDir = path.join(parent, `.wxtz-api.pre-rollback-${process.pid}-${Date.now()}`);
          fs.renameSync(cloudDistDir, cloudBackupDir);
        }
        copyDirDereference(path.join(archiveDir, "cloud"), cloudDistDir);
        res = runCmd(item.cmd, item.args, { cwd: rootDir });
      } catch (err) {
        try {
          fs.rmSync(cloudDistDir, { recursive: true, force: true });
          if (cloudBackupDir && fs.existsSync(cloudBackupDir)) fs.renameSync(cloudBackupDir, cloudDistDir);
        } catch {}
        return failStep(item.name, `回滚云包切换异常：${err instanceof Error ? err.message : String(err)}`);
      }
      if (res.status !== 0) {
        try {
          fs.rmSync(cloudDistDir, { recursive: true, force: true });
          if (cloudBackupDir && fs.existsSync(cloudBackupDir)) fs.renameSync(cloudBackupDir, cloudDistDir);
        } catch {}
      } else if (cloudBackupDir) {
        try { fs.rmSync(cloudBackupDir, { recursive: true, force: true }); } catch {}
      }
    } else {
      try {
        res = runCmd(item.cmd, item.args, { cwd: rootDir });
      } catch (err) {
        return failStep(item.name, `回滚步骤 ${item.name} 异常：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    executed.push({ name: item.name, cmd: item.cmd, args: item.args, status: res.status });
    if (item.name === "rollback_hosting_entry" && res.status === 0 && fs.existsSync(adminDistDir)) {
      try {
        fs.copyFileSync(path.join(archiveDir, "admin-entry/index.html"), path.join(adminDistDir, "index.html"));
        fs.copyFileSync(path.join(archiveDir, "admin-entry/release.json"), path.join(adminDistDir, "release.json"));
      } catch (err) {
        return failStep(item.name, `回滚同步本地 admin-entry 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (res.status !== 0) {
      return failStep(item.name, `回滚步骤 ${item.name} 失败：${formatFailure(res)}`, { exitCode: res.status });
    }
    steps.push({ name: item.name, status: "passed" });
  }

  const rolledBackAt = new Date().toISOString();
  try {
    appendReleaseHistory(releasesRoot, {
      kind: "rollback",
      releaseId,
      target,
      envId,
      workstationReleaseId: wsReleaseId,
      durationMs: Date.now() - startedAtMs,
      rolledBackAt,
    });
  } catch (err) {
    steps.push({ name: "append_release_history", status: "failed" });
    return {
      ok: false,
      blockedAt: "append_release_history",
      releaseId,
      archiveDir,
      target,
      envId,
      dryRun: false,
      confirmed: true,
      steps,
      plan,
      executed,
      error: `写入回滚历史失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (opts.recordLedger !== false) {
    const ledgerEntry = {
      kind: "rollback",
      releaseId,
      target,
      envId,
      source: opts.rollbackSource ?? "release-rollback",
      timestamp: rolledBackAt,
    };
    try {
      if (typeof opts.recordLedgerFn === "function") {
        opts.recordLedgerFn(releasesRoot, ledgerEntry);
      } else {
        fs.mkdirSync(releasesRoot, { recursive: true });
        fs.appendFileSync(path.join(releasesRoot, "release-ledger.jsonl"), `${JSON.stringify(ledgerEntry)}\n`, "utf8");
      }
    } catch (err) {
      steps.push({ name: "append_release_ledger", status: "failed" });
      return {
        ok: false,
        blockedAt: "append_release_ledger",
        releaseId,
        archiveDir,
        target,
        envId,
        dryRun: false,
        confirmed: true,
        steps,
        plan,
        executed,
        error: `写入发布账本失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return { ok: true, blockedAt: null, releaseId, archiveDir, target, envId, dryRun: false, confirmed: true, steps, plan, executed, durationMs: Date.now() - startedAtMs };
}

function main() {
  let parsed;
  try {
    parsed = parseRollbackCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[release:rollback] FAILED — ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (parsed.help) {
    console.log("Usage: node scripts/release-rollback.mjs [--to <ver-sha>] [--target <fn|hosting|workstation|all>] [--dry-run] [--confirm-rollback] [--reupload-release] [--env-id <id>]");
    process.exit(0);
  }
  const result = runReleaseRollback(parsed);
  if (result.ok) {
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  }
  console.error(`[release:rollback] BLOCKED at ${result.blockedAt} — ${result.error}`);
  console.error(JSON.stringify(result, null, 2));
  process.exit(1);
}

if (isMainModule(import.meta.url)) {
  main();
}
