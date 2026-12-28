#!/usr/bin/env node
/**
 * Earned-autonomy release governor enforcing the anti-inflation <= 0.5% incident/rollback budget:
 *   IncidentOrRollbackRate = (ProdRollbacks + EscapedProdIncidents) / ProdArtifactPromotions <= 0.005
 *
 * Denominator counts ONLY real production artifact promotions (fn/hosting/workstation/mp-*).
 * Pure docs/test changes and flever pre-flight blocks are excluded.
 * Any single rollback or 72h escaped incident resets the valve to Stage 0 until a verified fix PR lands.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { RELEASES_ROOT_REL } from "./release-rollback.mjs";
import { ROOT, isMainModule } from "./verify-receipt.mjs";

export const RELEASE_LEDGER_FILE = "release-ledger.jsonl";
export const MAX_INCIDENT_RATE = 0.005;
export const STAGE_1_CLEAN_STREAK = 20;
export const STAGE_2_CLEAN_STREAK = 50;
export const ESCAPE_WINDOW_MS = 72 * 3600_000;
export const PROD_ARTIFACT_TARGETS = new Set(["fn", "hosting", "workstation", "mp-weaver", "mp-buyer"]);
export const ESCAPED_INCIDENT_CATEGORIES = new Set([
  "ledger_mismatch",
  "blind_privacy_alert",
  "cron_missed_twice",
  "batch_exhausted",
  "workstation_downtime_30m",
]);

const RELEASE_WINDOW_START_HOUR_CST = 10;
const RELEASE_WINDOW_END_HOUR_CST = 16;

const HUMAN_RED_LINE_PATH_RE = [
  /^packages\/mp-(?:weaver|buyer)\//,
  /(?:^|\/)(?:supplyAndPayout|payout|bank[-_]?csv|netbank)/i,
  /(?:^|\/)\.env(?:\.|$)/,
  /(?:^|\/)cloudbaserc(?:\.[^/]+)?\.json$/,
  /^\.local-dev\/cloudbaserc\.prod\.deploy\.json$/,
  /(?:^|\/)(?:secret|credential|adminJwt|private[-_]?key)/i,
];

const LEDGER_TOUCH_PATH_RE = [
  /^packages\/cloud\/src\/kit\/(?:ledger|txInvariantCage)\.ts$/,
  /^packages\/cloud\/src\/services\/supplyAndPayout\.ts$/,
  /ledger/i,
];

const DOCS_OR_TEST_PATH_RE = [
  /\.md$/i,
  /^docs\//,
  /(?:^|\/)__tests__\//,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /(?:^|\/)test_[^/]+\.py$/,
];

const LOW_STATIC_ADMIN_RE = /^packages\/admin\/(?:index\.html|src\/views\/.+\.(?:js|css|html)|src\/.*\.(?:css|html|svg|png|jpg|jpeg|webp|ico|woff2?)|assets\/.+)$/;

function toMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function isWithinDaytimeWindowCst(nowUtcMs) {
  const cstHour = new Date(nowUtcMs + 8 * 3600_000).getUTCHours();
  return cstHour >= RELEASE_WINDOW_START_HOUR_CST && cstHour < RELEASE_WINDOW_END_HOUR_CST;
}

export function getReleaseLedgerPath(releasesRoot) {
  return path.join(releasesRoot, RELEASE_LEDGER_FILE);
}

export function readReleaseLedger(releasesRoot) {
  const ledgerPath = getReleaseLedgerPath(releasesRoot);
  if (!fs.existsSync(ledgerPath)) return [];
  return fs.readFileSync(ledgerPath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const parsed = JSON.parse(line);
        return parsed && typeof parsed === "object" ? [parsed] : [];
      } catch {
        return [];
      }
    });
}

export function appendReleaseLedger(releasesRoot, entry) {
  fs.mkdirSync(releasesRoot, { recursive: true });
  const ledgerPath = getReleaseLedgerPath(releasesRoot);
  const record = {
    ...entry,
    timestamp: typeof entry.timestamp === "string" && entry.timestamp.trim()
      ? entry.timestamp
      : new Date().toISOString(),
  };
  fs.appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`, "utf8");
  return ledgerPath;
}

function normalizePath(p) {
  return String(p ?? "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

export function classifyReleaseRisk(changedFiles = null, targets = []) {
  const targetList = Array.isArray(targets) ? targets.map((t) => String(t ?? "").trim()).filter(Boolean) : [];
  if (!Array.isArray(changedFiles)) {
    return {
      riskClass: "human_red_line",
      touchesLedger: true,
      pureDocsOrTest: false,
      unknownDiff: true,
      reasons: ["无法确定改动文件列表（Fail-Closed 视为人工红线）"],
      files: [],
    };
  }
  const files = [...new Set(changedFiles.map(normalizePath).filter(Boolean))];
  if (files.length === 0) {
    return {
      riskClass: "human_red_line",
      touchesLedger: true,
      pureDocsOrTest: false,
      unknownDiff: true,
      reasons: ["改动文件列表为空，无法排除红线/账本风险（Fail-Closed 视为人工红线）"],
      files: [],
    };
  }
  const reasons = [];

  if (targetList.some((t) => t === "mp-weaver" || t === "mp-buyer")) {
    reasons.push("小程序正式发版属永久人工红线");
  }
  const redLineFiles = files.filter((f) => HUMAN_RED_LINE_PATH_RE.some((re) => re.test(f)));
  if (redLineFiles.length > 0) {
    reasons.push(`触及永久人工红线文件：${redLineFiles.slice(0, 3).join(", ")}`);
  }
  const touchesLedger = files.some((f) => LEDGER_TOUCH_PATH_RE.some((re) => re.test(f)));
  const pureDocsOrTest = files.length > 0 && files.every((f) => DOCS_OR_TEST_PATH_RE.some((re) => re.test(f)));

  if (reasons.length > 0) {
    return { riskClass: "human_red_line", touchesLedger, pureDocsOrTest: false, reasons, files };
  }
  if (pureDocsOrTest) {
    return { riskClass: "low_static", touchesLedger: false, pureDocsOrTest: true, reasons: ["纯文档/纯测试改动（不计入分母）"], files };
  }
  const allLowStatic = files.length > 0
    && !targetList.some((t) => t === "fn" || t === "workstation" || t === "indexes")
    && files.every((f) => LOW_STATIC_ADMIN_RE.test(f));
  if (allLowStatic) {
    return { riskClass: "low_static", touchesLedger: false, pureDocsOrTest: false, reasons: ["仅总控台静态视图/样式"], files };
  }
  return {
    riskClass: "routine_service",
    touchesLedger,
    pureDocsOrTest: false,
    reasons: [touchesLedger ? "常规服务改动（涉账本/守恒铁笼）" : "常规云端/工作站服务改动"],
    files,
  };
}

export function isCountedProdPromotion(entry) {
  if (!entry || entry.kind !== "promotion") return false;
  if (entry.pureDocsOrTest === true || entry.fleverBlocked === true || entry.artifactChanged === false) return false;
  const targets = Array.isArray(entry.targets) ? entry.targets : [];
  if (targets.length === 0) return entry.artifactChanged === true;
  return targets.some((t) => PROD_ARTIFACT_TARGETS.has(String(t)));
}

export function evaluateReleaseGovernor(entries = []) {
  const ordered = entries
    .map((entry, idx) => ({ entry, idx, tsMs: toMs(entry?.detectedAt ?? entry?.timestamp) ?? idx }))
    .filter((item) => item.entry && typeof item.entry === "object")
    .sort((a, b) => a.tsMs - b.tsMs || a.idx - b.idx);

  const promotions = [];
  const rollbacks = [];
  const countedEscapedIncidents = [];
  const ignoredOutOfWindowIncidents = [];
  let excludedDocsOrTestCount = 0;
  let excludedFleverBlockedCount = 0;
  let excludedNonArtifactCount = 0;

  let latestNumeratorIdx = -1;
  let latestNumeratorKind = null;
  let latestNumeratorAt = null;
  let recoveryFixRecordedAfterBreaker = false;
  let consecutiveCleanPromotions = 0;

  for (let i = 0; i < ordered.length; i += 1) {
    const { entry, tsMs } = ordered[i];
    if (entry.kind === "flever_blocked") {
      excludedFleverBlockedCount += 1;
      continue;
    }
    if (entry.kind === "promotion") {
      if (entry.fleverBlocked === true) {
        excludedFleverBlockedCount += 1;
        continue;
      }
      if (entry.pureDocsOrTest === true) {
        excludedDocsOrTestCount += 1;
        continue;
      }
      if (!isCountedProdPromotion(entry)) {
        excludedNonArtifactCount += 1;
        continue;
      }
      promotions.push({ entry, tsMs });
      consecutiveCleanPromotions += 1;
      continue;
    }
    if (entry.kind === "rollback") {
      rollbacks.push({ entry, tsMs });
      latestNumeratorIdx = i;
      latestNumeratorKind = "rollback";
      latestNumeratorAt = entry.timestamp ?? new Date(tsMs).toISOString();
      recoveryFixRecordedAfterBreaker = false;
      consecutiveCleanPromotions = 0;
      continue;
    }
    if (entry.kind === "escaped_incident") {
      const explicitWithin = entry.within72h === true;
      const targetPromo = typeof entry.releaseId === "string" && entry.releaseId.trim()
        ? promotions.find((p) => p.entry.releaseId === entry.releaseId)
        : null;
      const refPromo = targetPromo ?? promotions.at(-1) ?? null;
      const deltaMs = refPromo ? tsMs - refPromo.tsMs : Number.POSITIVE_INFINITY;
      const inEscapeWindow = explicitWithin || (refPromo !== null && deltaMs >= 0 && deltaMs <= ESCAPE_WINDOW_MS);
      if (inEscapeWindow) {
        countedEscapedIncidents.push({ entry, tsMs });
        latestNumeratorIdx = i;
        latestNumeratorKind = "escaped_incident";
        latestNumeratorAt = entry.detectedAt ?? entry.timestamp ?? new Date(tsMs).toISOString();
        recoveryFixRecordedAfterBreaker = false;
        consecutiveCleanPromotions = 0;
      } else {
        ignoredOutOfWindowIncidents.push({ entry, tsMs });
      }
      continue;
    }
    if (entry.kind === "recovery_fix" && latestNumeratorIdx >= 0 && entry.fixFeedbackVerified !== false) {
      recoveryFixRecordedAfterBreaker = true;
    }
  }

  const denominator = promotions.length;
  const numerator = rollbacks.length + countedEscapedIncidents.length;
  const incidentOrRollbackRate = denominator > 0 ? numerator / denominator : (numerator > 0 ? 1 : 0);
  const breakerActive = latestNumeratorIdx >= 0 && (!recoveryFixRecordedAfterBreaker || consecutiveCleanPromotions < STAGE_1_CLEAN_STREAK);
  const recoveryFixRequired = latestNumeratorIdx >= 0 && !recoveryFixRecordedAfterBreaker;

  let stage = 0;
  if (!recoveryFixRequired) {
    if (consecutiveCleanPromotions >= STAGE_2_CLEAN_STREAK && incidentOrRollbackRate <= MAX_INCIDENT_RATE) {
      stage = 2;
    } else if (consecutiveCleanPromotions >= STAGE_1_CLEAN_STREAK) {
      stage = 1;
    }
  }

  return {
    stage,
    stageLabel: stage === 2 ? "Stage 2 (白天全量常规自动放行)" : stage === 1 ? "Stage 1 (白天低风险/非账本自动放行)" : "Stage 0 (全量人工确认)",
    prodArtifactPromotions: denominator,
    prodRollbacks: rollbacks.length,
    escapedProdIncidents: countedEscapedIncidents.length,
    numeratorEvents: numerator,
    incidentOrRollbackRate,
    incidentOrRollbackRatePct: `${(incidentOrRollbackRate * 100).toFixed(3)}%`,
    withinBudget: incidentOrRollbackRate <= MAX_INCIDENT_RATE,
    budgetLimit: MAX_INCIDENT_RATE,
    consecutiveCleanPromotions,
    excludedDocsOrTestCount,
    excludedFleverBlockedCount,
    excludedNonArtifactCount,
    ignoredOutOfWindowIncidentsCount: ignoredOutOfWindowIncidents.length,
    breakerActive,
    recoveryFixRequired,
    latestNumeratorKind,
    latestNumeratorAt,
    nextStageNeedClean: stage === 0
      ? Math.max(0, STAGE_1_CLEAN_STREAK - consecutiveCleanPromotions)
      : stage === 1
        ? Math.max(0, STAGE_2_CLEAN_STREAK - consecutiveCleanPromotions)
        : 0,
  };
}

export function authorizeRelease({
  evaluation,
  riskClass = "routine_service",
  touchesLedger = false,
  insideWindow = false,
  confirmProdRelease = false,
}) {
  if (riskClass === "human_red_line") {
    return confirmProdRelease
      ? { allowed: true, autoApproved: false, mode: "human_confirmed_red_line", reason: "human_red_line 已由人工显式确认放行" }
      : { allowed: false, autoApproved: false, mode: "blocked_human_red_line", reason: "human_red_line 永久锁定人工确认，必须显式传入 --confirm-prod-release。" };
  }
  if (confirmProdRelease) {
    return { allowed: true, autoApproved: false, mode: "human_confirmed", reason: "已由人工显式确认放行" };
  }
  if (!insideWindow) {
    return { allowed: false, autoApproved: false, mode: "blocked_outside_window", reason: "自动晋升放行仅限 10:00–16:00 CST 白天安全发布窗内执行。" };
  }
  if (evaluation.stage === 2) {
    return { allowed: true, autoApproved: true, mode: "auto_stage_2", reason: "Stage 2 自动放行（<= 0.5% 变更可靠性预算达标）" };
  }
  if (evaluation.stage === 1 && (riskClass === "low_static" || (riskClass === "routine_service" && !touchesLedger))) {
    return { allowed: true, autoApproved: true, mode: "auto_stage_1", reason: "Stage 1 自动放行（low_static / 非账本 routine_service）" };
  }
  if (evaluation.stage === 1 && touchesLedger) {
    return { allowed: false, autoApproved: false, mode: "blocked_stage_1_ledger", reason: "Stage 1 下涉账本/守恒铁笼改动仍须 --confirm-prod-release。" };
  }
  const extra = evaluation.recoveryFixRequired
    ? "（单事故熔断已触发，须合入 BP10-09 先红后绿修复 PR 并重新累计 20 次干净发版）"
    : `（当前连续干净发版 ${evaluation.consecutiveCleanPromotions}/${STAGE_1_CLEAN_STREAK}）`;
  return {
    allowed: false,
    autoApproved: false,
    mode: "blocked_stage_0",
    reason: `Stage 0 强制人工确认${extra}；请显式传入 --confirm-prod-release。`,
  };
}

export function detectIncidentsFromHealthCheck(healthJson, nowUtcMs = Date.now()) {
  const checks = healthJson?.data?.checks ?? healthJson?.checks;
  if (!checks || typeof checks !== "object") return [];
  const found = [];
  const ts = new Date(nowUtcMs).toISOString();
  if (checks.ledgerReconcile?.status === "red") {
    found.push({ category: "ledger_mismatch", summary: String(checks.ledgerReconcile.summary ?? "复式账本对账差额 > 0"), detectedAt: ts });
  }
  if (checks.privacyGuard?.status === "red" || checks.blindPrivacy?.status === "red") {
    const src = checks.privacyGuard?.status === "red" ? checks.privacyGuard : checks.blindPrivacy;
    found.push({ category: "blind_privacy_alert", summary: String(src.summary ?? "双盲隐私脱敏告警"), detectedAt: ts });
  }
  if (checks.cloudCrons?.status === "red") {
    found.push({ category: "cron_missed_twice", summary: String(checks.cloudCrons.summary ?? "定时任务连续漏跑或耗尽"), detectedAt: ts });
  }
  if (checks.workstationHeartbeat?.status === "red") {
    found.push({ category: "workstation_downtime_30m", summary: String(checks.workstationHeartbeat.summary ?? "工作站主店异常停摆"), detectedAt: ts });
  }
  return found;
}

export function getGitChangedFiles(rootDir, baseRef, headRef = "HEAD") {
  try {
    let resolvedBase = baseRef;
    if (!resolvedBase) {
      resolvedBase = execFileSync("git", ["describe", "--tags", "--abbrev=0"], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    }
    if (!resolvedBase) return null;
    const baseSha = execFileSync("git", ["rev-parse", "--verify", `${resolvedBase}^{commit}`], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const headSha = execFileSync("git", ["rev-parse", "--verify", `${headRef}^{commit}`], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (!baseSha || !headSha || baseSha === headSha) return null;
    const out = execFileSync("git", ["diff", "--name-only", `${baseSha}..${headSha}`], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const files = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return files.length > 0 ? files : null;
  } catch {
    return null;
  }
}

export function parseGovernorCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      status: { type: "boolean", default: false },
      "check-deploy": { type: "boolean", default: false },
      "record-incident": { type: "boolean", default: false },
      "record-recovery-fix": { type: "boolean", default: false },
      "record-flever-block": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "confirm-prod-release": { type: "boolean", default: false },
      "ledger-dir": { type: "string" },
      target: { type: "string", default: "all" },
      base: { type: "string" },
      head: { type: "string", default: "HEAD" },
      category: { type: "string" },
      summary: { type: "string" },
      "release-id": { type: "string" },
      pr: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  return values;
}

function main() {
  let values;
  try {
    values = parseGovernorCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[release:governor] FAILED — ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (values.help) {
    console.log("Usage: node scripts/release-governor.mjs [--status] [--check-deploy --target <t> --base <ref> --head <ref> --confirm-prod-release] [--record-incident --category <cat> --summary <msg>] [--record-recovery-fix --pr <num>] [--record-flever-block --summary <msg>] [--dry-run]");
    process.exit(0);
  }

  const releasesRoot = values["ledger-dir"]?.trim()
    ? path.resolve(values["ledger-dir"].trim())
    : path.join(ROOT, RELEASES_ROOT_REL);

  if (values["record-incident"]) {
    const category = String(values.category ?? "").trim();
    if (!ESCAPED_INCIDENT_CATEGORIES.has(category)) {
      console.error(`[release:governor] 非法 --category "${category}"，仅支持 ${[...ESCAPED_INCIDENT_CATEGORIES].join("|")}`);
      process.exit(2);
    }
    const entry = {
      kind: "escaped_incident",
      category,
      summary: String(values.summary ?? category).trim(),
      ...(values["release-id"] ? { releaseId: values["release-id"].trim() } : {}),
      source: "cli",
    };
    if (!values["dry-run"]) appendReleaseLedger(releasesRoot, entry);
    console.log(JSON.stringify({ ok: true, recorded: !values["dry-run"], entry }, null, 2));
    process.exit(0);
  }

  if (values["record-recovery-fix"]) {
    const pr = String(values.pr ?? "").trim();
    if (!/^\d+$/.test(pr)) {
      console.error("[release:governor] --record-recovery-fix 需要数字 --pr <number>");
      process.exit(2);
    }
    const entry = {
      kind: "recovery_fix",
      prNumber: Number(pr),
      fixFeedbackVerified: true,
      summary: String(values.summary ?? `BP10-09 verified fix PR #${pr}`).trim(),
      source: "cli",
    };
    if (!values["dry-run"]) appendReleaseLedger(releasesRoot, entry);
    console.log(JSON.stringify({ ok: true, recorded: !values["dry-run"], entry }, null, 2));
    process.exit(0);
  }

  if (values["record-flever-block"]) {
    const entry = {
      kind: "flever_blocked",
      summary: String(values.summary ?? "flever pre-flight blocked").trim(),
      ...(values["release-id"] ? { releaseId: values["release-id"].trim() } : {}),
      source: "cli",
    };
    if (!values["dry-run"]) appendReleaseLedger(releasesRoot, entry);
    console.log(JSON.stringify({ ok: true, recorded: !values["dry-run"], entry }, null, 2));
    process.exit(0);
  }

  const entries = readReleaseLedger(releasesRoot);
  const evaluation = evaluateReleaseGovernor(entries);
  if (values["check-deploy"]) {
    const target = String(values.target ?? "all");
    const targets = target === "all" ? ["fn", "hosting", "workstation"] : [target];
    const changedFiles = getGitChangedFiles(ROOT, values.base, values.head);
    const classification = classifyReleaseRisk(changedFiles, targets);
    const auth = authorizeRelease({
      evaluation,
      riskClass: classification.riskClass,
      touchesLedger: classification.touchesLedger,
      insideWindow: isWithinDaytimeWindowCst(Date.now()),
      confirmProdRelease: Boolean(values["confirm-prod-release"]),
    });
    console.log(JSON.stringify({ ok: auth.allowed, evaluation, classification, auth }, null, 2));
    process.exit(auth.allowed ? 0 : 1);
  }

  console.log(JSON.stringify({ ok: true, dryRun: Boolean(values["dry-run"]), ledgerPath: getReleaseLedgerPath(releasesRoot), evaluation }, null, 2));
}

if (isMainModule(import.meta.url)) {
  main();
}
