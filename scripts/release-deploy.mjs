#!/usr/bin/env node
/**
 * Interlocked production release deployer for CloudBase (`cloud1-d8g0zdtwsc86f0ed8`) and isolated workstation.
 *
 * Pre-flight gates:
 *   (a) clean git worktree (skipped only when `--dry-run` is set)
 *   (b) `scripts/guard-env.mjs --release`
 *   (c) `scripts/check-remote-ci.mjs` (forwarding `--allow-unverified-ci` if given)
 *   (d) `scripts/ensure-indexes.mjs --dry-run`
 *   (e) explicit `--confirm-prod-release` (unless `--dry-run`)
 *
 * Ordered rollout for `target === "all"`:
 *   apply_indexes -> build_cloud / build_admin -> archive_release -> deploy_fn -> (probe hook)
 *   -> deploy_hosting_release -> deploy_hosting_entry -> deploy_workstation
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  RELEASES_ROOT_REL,
  appendReleaseHistory,
  archiveReleaseArtifacts,
  readReleaseHistory,
  sanitizeReleaseId,
} from "./release-rollback.mjs";
import { ROOT, isMainModule } from "./verify-receipt.mjs";

const VALID_TARGETS = new Set(["fn", "hosting", "indexes", "workstation", "all"]);
const PROD_DEPLOY_CONFIG_REL = ".local-dev/cloudbaserc.prod.deploy.json";
const DEFAULT_PROD_ENV_ID = "cloud1-d8g0zdtwsc86f0ed8";

function readDefaultEnvId(rootDir) {
  const rcPath = path.join(rootDir, "cloudbaserc.prod.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(rcPath, "utf8"));
    if (typeof parsed?.envId === "string" && parsed.envId.trim()) return parsed.envId.trim();
  } catch {
    return DEFAULT_PROD_ENV_ID;
  }
  return DEFAULT_PROD_ENV_ID;
}

function resolveReleaseMeta(rootDir, override) {
  if (override && typeof override === "object" && override.releaseId) {
    const gitSha = String(override.gitSha ?? "0000000").toLowerCase();
    const version = String(override.version ?? "0.0.0");
    return { version, gitSha, shortSha: gitSha.slice(0, 7), releaseId: sanitizeReleaseId(override.releaseId) };
  }
  let version = "0.0.0";
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
    if (typeof pkg?.version === "string" && pkg.version.trim()) version = pkg.version.trim();
  } catch {}
  let gitSha = "0000000";
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    if (/^[0-9a-f]{7,40}$/i.test(sha)) gitSha = sha.toLowerCase();
  } catch {}
  const shortSha = gitSha.slice(0, 7);
  return { version, gitSha, shortSha, releaseId: sanitizeReleaseId(`${version}-${shortSha}`) };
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

export function buildDeployPlan({ target = "all", envId, releaseId = "current", gitSha = "HEAD", nodeBin = process.execPath, tcbBin = "tcb" }) {
  const archiveRel = path.posix.join(RELEASES_ROOT_REL, releaseId);
  const plan = [];
  if (target === "indexes" || target === "all") {
    plan.push({
      name: "apply_indexes",
      target: "indexes",
      cmd: nodeBin,
      args: ["scripts/ensure-indexes.mjs", "--apply", "--env-id", envId],
      mutatesCloud: true,
    });
  }
  if (target === "fn" || target === "all") {
    plan.push({
      name: "link_workspaces",
      target: "fn",
      cmd: nodeBin,
      args: ["scripts/link-workspaces.mjs"],
      mutatesCloud: false,
    });
    plan.push({
      name: "build_cloud",
      target: "fn",
      cmd: nodeBin,
      args: ["scripts/build-cloud.mjs"],
      mutatesCloud: false,
    });
  }
  if (target === "hosting" || target === "all") {
    plan.push({
      name: "build_admin",
      target: "hosting",
      cmd: nodeBin,
      args: ["scripts/build-admin-dist.mjs"],
      mutatesCloud: false,
    });
  }
  if (target === "fn" || target === "all") {
    plan.push({
      name: "deploy_fn",
      target: "fn",
      cmd: tcbBin,
      args: ["--config-file", PROD_DEPLOY_CONFIG_REL, "fn", "deploy", "wxtz-api", "--force", "--json"],
      mutatesCloud: true,
    });
  }
  if (target === "hosting" || target === "all") {
    plan.push({
      name: "deploy_hosting_release",
      target: "hosting",
      cmd: tcbBin,
      args: ["hosting", "deploy", `${archiveRel}/admin-release`, `/admin/releases/${releaseId}`, "-e", envId],
      mutatesCloud: true,
    });
    plan.push({
      name: "deploy_hosting_entry",
      target: "hosting",
      cmd: tcbBin,
      args: ["hosting", "deploy", `${archiveRel}/admin-entry`, "/admin", "-e", envId],
      mutatesCloud: true,
    });
  }
  if (target === "workstation" || target === "all") {
    plan.push({
      name: "deploy_workstation",
      target: "workstation",
      cmd: nodeBin,
      args: ["scripts/manage-daemons.mjs", "deploy-release", "--ref", gitSha, "--release-id", releaseId],
      mutatesCloud: false,
    });
  }
  return plan;
}

export function parseCliArgs(argv) {
  let target = "all";
  let dryRun = false;
  let confirmProdRelease = false;
  let envId = "";
  let allowUnverifiedCi = null;
  let allowCiFlagSeen = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--confirm-prod-release") confirmProdRelease = true;
    else if (arg === "--target") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) throw new Error("--target 需要指定 fn|hosting|indexes|workstation|all");
      target = next;
      i += 1;
    } else if (arg.startsWith("--target=")) target = arg.slice("--target=".length);
    else if (arg === "--env-id") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) throw new Error("--env-id 需要指定非空环境 ID");
      envId = next;
      i += 1;
    } else if (arg.startsWith("--env-id=")) envId = arg.slice("--env-id=".length);
    else if (arg === "--allow-unverified-ci") {
      allowCiFlagSeen = true;
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) { allowUnverifiedCi = next; i += 1; } else allowUnverifiedCi = "";
    } else if (arg.startsWith("--allow-unverified-ci=")) {
      allowCiFlagSeen = true;
      allowUnverifiedCi = arg.slice("--allow-unverified-ci=".length);
    } else throw new Error(`未知参数：${arg}`);
  }

  if (!VALID_TARGETS.has(target)) throw new Error(`非法 --target "${target}"，仅支持 fn|hosting|indexes|workstation|all`);
  if (allowCiFlagSeen && (!allowUnverifiedCi || !allowUnverifiedCi.trim())) {
    throw new Error("使用 --allow-unverified-ci 应急放行时必须提供非空原因说明。");
  }
  return {
    target, dryRun, confirmProdRelease,
    envId: envId.trim(),
    allowUnverifiedCi: allowUnverifiedCi && allowUnverifiedCi.trim() ? allowUnverifiedCi.trim() : null,
    help,
  };
}

function formatStepFailure(res) {
  const detail = [res.stderr, res.stdout, res.error].map((x) => String(x ?? "").trim()).filter(Boolean).join(" | ");
  return detail || `exit=${res.status}`;
}

export function runReleaseDeploy(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const target = opts.target ?? "all";
  const dryRun = Boolean(opts.dryRun);
  const confirmProdRelease = Boolean(opts.confirmProdRelease);
  const envId = String(opts.envId || process.env.WXTZ_TCB_ENV_ID || readDefaultEnvId(rootDir)).trim();
  const allowUnverifiedCi = typeof opts.allowUnverifiedCi === "string" && opts.allowUnverifiedCi.trim() ? opts.allowUnverifiedCi.trim() : null;
  const nodeBin = opts.nodeBin ?? process.execPath;
  const tcbBin = opts.tcbBin ?? (process.env.WXTZ_TCB_BIN || "tcb");
  const runCmd = opts.runCmd ?? defaultRunCmd;
  const checkDeployConfigExists = opts.checkDeployConfigExists ?? ((dir) => fs.existsSync(path.join(dir, PROD_DEPLOY_CONFIG_REL)));
  const archiveReleaseFn = opts.archiveReleaseFn ?? (opts.runCmd ? null : archiveReleaseArtifacts);
  const recordHistoryFn = opts.recordHistoryFn ?? (opts.runCmd ? null : appendReleaseHistory);
  const afterFnDeployHook = typeof opts.afterFnDeployHook === "function" ? opts.afterFnDeployHook : null;
  const releaseMeta = resolveReleaseMeta(rootDir, opts.releaseMeta);

  if (!VALID_TARGETS.has(target)) {
    return { ok: false, blockedAt: "args", target, envId, dryRun, confirmed: confirmProdRelease, steps: [], plan: [], executed: [], error: `非法 --target "${target}"，仅支持 fn|hosting|indexes|workstation|all` };
  }
  if (!envId) {
    return { ok: false, blockedAt: "args", target, envId, dryRun, confirmed: confirmProdRelease, steps: [], plan: [], executed: [], error: "缺少目标环境 ID（--env-id 或 cloudbaserc.prod.json）。" };
  }

  const steps = [];
  const plan = buildDeployPlan({ target, envId, releaseId: releaseMeta.releaseId, gitSha: releaseMeta.gitSha, nodeBin, tcbBin });
  const executed = [];

  if (dryRun) {
    steps.push({ name: "clean_worktree", status: "skipped_dry_run" });
  } else {
    const wtRes = runCmd("git", ["status", "--porcelain"], { cwd: rootDir });
    if (wtRes.status !== 0) {
      steps.push({ name: "clean_worktree", status: "failed", exitCode: wtRes.status });
      return { ok: false, blockedAt: "clean_worktree", target, envId, dryRun, confirmed: confirmProdRelease, steps, plan, executed, error: `工作区干净检查执行失败：${formatStepFailure(wtRes)}` };
    }
    if (String(wtRes.stdout ?? "").trim().length > 0) {
      steps.push({ name: "clean_worktree", status: "failed", exitCode: 1 });
      return { ok: false, blockedAt: "clean_worktree", target, envId, dryRun, confirmed: confirmProdRelease, steps, plan, executed, error: "工作区存在未提交改动，正式部署已拦截；请先提交或清理工作区（或使用 --dry-run 预览计划）。" };
    }
    steps.push({ name: "clean_worktree", status: "passed" });
  }

  const ciArgs = ["scripts/check-remote-ci.mjs"];
  if (allowUnverifiedCi) ciArgs.push("--allow-unverified-ci", allowUnverifiedCi);
  const preflightGates = [
    { name: "guard_env", cmd: nodeBin, args: ["scripts/guard-env.mjs", "--release"] },
    { name: "check_remote_ci", cmd: nodeBin, args: ciArgs },
    { name: "ensure_indexes_dry_run", cmd: nodeBin, args: ["scripts/ensure-indexes.mjs", "--dry-run"] },
  ];
  for (const gate of preflightGates) {
    const res = runCmd(gate.cmd, gate.args, { cwd: rootDir });
    if (res.status !== 0) {
      steps.push({ name: gate.name, status: "failed", exitCode: res.status });
      return { ok: false, blockedAt: gate.name, target, envId, dryRun, confirmed: confirmProdRelease, steps, plan, executed, error: `前置门禁 ${gate.name} 未通过：${formatStepFailure(res)}` };
    }
    steps.push({ name: gate.name, status: "passed" });
  }

  if (dryRun) {
    steps.push({ name: "confirm_prod_release", status: "skipped_dry_run" });
    return { ok: true, blockedAt: null, releaseId: releaseMeta.releaseId, gitSha: releaseMeta.gitSha, target, envId, dryRun: true, confirmed: confirmProdRelease, steps, plan, executed };
  }
  if (!confirmProdRelease) {
    steps.push({ name: "confirm_prod_release", status: "failed" });
    return { ok: false, blockedAt: "confirm_prod_release", releaseId: releaseMeta.releaseId, gitSha: releaseMeta.gitSha, target, envId, dryRun: false, confirmed: false, steps, plan, executed, error: "正式部署需要显式传入 --confirm-prod-release；未执行任何 tcb 或索引写操作。" };
  }
  steps.push({ name: "confirm_prod_release", status: "passed" });

  if ((target === "fn" || target === "all") && !checkDeployConfigExists(rootDir)) {
    steps.push({ name: "prod_deploy_config", status: "failed" });
    return { ok: false, blockedAt: "prod_deploy_config", releaseId: releaseMeta.releaseId, gitSha: releaseMeta.gitSha, target, envId, dryRun: false, confirmed: true, steps, plan, executed, error: `缺少 ${PROD_DEPLOY_CONFIG_REL}（0600）；未执行任何 tcb 或索引写操作。` };
  }

  const releasesRoot = path.join(rootDir, RELEASES_ROOT_REL);
  const archiveTargets = target === "all" ? ["fn", "hosting", "workstation"] : [target];
  const resolvePrevWorkstationId = (hist) => {
    const nonRollback = hist.filter((h) => h && h.kind !== "rollback");
    for (let i = nonRollback.length - 1; i >= 0; i -= 1) {
      if (typeof nonRollback[i].workstationReleaseId === "string" && nonRollback[i].workstationReleaseId.trim()) {
        return nonRollback[i].workstationReleaseId.trim();
      }
    }
    return null;
  };
  let archiveDone = false;
  const runArchiveIfReady = () => {
    if (archiveDone || !archiveReleaseFn) return null;
    if (!archiveTargets.includes("fn") && !archiveTargets.includes("hosting") && !archiveTargets.includes("workstation")) return null;
    archiveDone = true;
    try {
      const history = readReleaseHistory(releasesRoot);
      const prevWorkstationId = resolvePrevWorkstationId(history);
      archiveReleaseFn({
        rootDir,
        releaseMeta,
        targets: archiveTargets,
        envId,
        workstationPrevReleaseId: prevWorkstationId,
        workstationReleaseId: archiveTargets.includes("workstation") ? releaseMeta.releaseId : prevWorkstationId,
        releasesRoot,
      });
      steps.push({ name: "archive_release", status: "passed" });
      return null;
    } catch (err) {
      steps.push({ name: "archive_release", status: "failed" });
      return { ok: false, blockedAt: "archive_release", releaseId: releaseMeta.releaseId, gitSha: releaseMeta.gitSha, target, envId, dryRun: false, confirmed: true, steps, plan, executed, error: `归档冻结失败：${err instanceof Error ? err.message : String(err)}` };
    }
  };

  for (const item of plan) {
    if (item.name === "deploy_fn" || item.name === "deploy_hosting_release" || item.name === "deploy_workstation") {
      const archErr = runArchiveIfReady();
      if (archErr) return archErr;
    }
    const res = runCmd(item.cmd, item.args, { cwd: rootDir });
    executed.push({ name: item.name, cmd: item.cmd, args: item.args, status: res.status });
    if (res.status !== 0) {
      steps.push({ name: item.name, status: "failed", exitCode: res.status });
      return { ok: false, blockedAt: item.name, releaseId: releaseMeta.releaseId, gitSha: releaseMeta.gitSha, target, envId, dryRun: false, confirmed: true, steps, plan, executed, error: `部署步骤 ${item.name} 失败：${formatStepFailure(res)}` };
    }
    steps.push({ name: item.name, status: "passed" });
    if (item.name === "deploy_fn" && afterFnDeployHook) {
      const probeRes = afterFnDeployHook({ envId, releaseMeta, target, dryRun });
      if (probeRes && probeRes.ok === false) {
        steps.push({ name: "post_fn_probe", status: "failed" });
        return { ok: false, blockedAt: "post_fn_probe", releaseId: releaseMeta.releaseId, gitSha: releaseMeta.gitSha, target, envId, dryRun: false, confirmed: true, steps, plan, executed, error: probeRes.error || "部署后探针未通过" };
      }
      steps.push({ name: "post_fn_probe", status: "passed" });
    }
  }

  if (recordHistoryFn) {
    const history = readReleaseHistory(releasesRoot);
    const prev = history.filter((h) => h && h.kind !== "rollback" && h.releaseId !== releaseMeta.releaseId).at(-1);
    const prevWorkstationId = resolvePrevWorkstationId(history);
    recordHistoryFn(releasesRoot, {
      kind: "deploy",
      releaseId: releaseMeta.releaseId,
      version: releaseMeta.version,
      gitSha: releaseMeta.gitSha,
      shortSha: releaseMeta.shortSha,
      targets: archiveTargets,
      envId,
      previousReleaseId: prev?.releaseId ?? null,
      workstationPrevReleaseId: prevWorkstationId,
      workstationReleaseId: archiveTargets.includes("workstation") ? releaseMeta.releaseId : prevWorkstationId,
      deployedAt: new Date().toISOString(),
    });
  }

  return { ok: true, blockedAt: null, releaseId: releaseMeta.releaseId, gitSha: releaseMeta.gitSha, target, envId, dryRun: false, confirmed: true, steps, plan, executed };
}

function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[release:deploy] FAILED — ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (parsed.help) {
    console.log("Usage: node scripts/release-deploy.mjs [--target <fn|hosting|indexes|workstation|all>] [--dry-run] [--confirm-prod-release] [--env-id <id>] [--allow-unverified-ci <reason>]");
    process.exit(0);
  }
  const result = runReleaseDeploy(parsed);
  if (result.ok) {
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  }
  console.error(`[release:deploy] BLOCKED at ${result.blockedAt} — ${result.error}`);
  console.error(JSON.stringify(result, null, 2));
  process.exit(1);
}

if (isMainModule(import.meta.url)) {
  main();
}
