#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { parseArgs } from "node:util";
import { DEFAULT_CLAUDE_REVIEW_MODEL, DEFAULT_EFFORT } from "./ai-review-receipt.mjs";
import { isMainModule } from "./verify-receipt.mjs";

export const DEFAULT_QUOTA_THRESHOLDS = Object.freeze({
  abundantWeeklyMin: 0.4,
  abundantFiveHourMin: 0.3,
  reserveWeeklyMin: 0.15,
  reserveFiveHourMin: 0.15,
});

export const DEFAULT_QUOTA_TIMEOUT_MS = 15_000;

const PURE_DOC_OR_DESIGN_RE = /^(?:docs|design)\/|^(?:README|CHANGELOG)\.md$/i;
const CLAUDE_GROUP_RE = /\bclaude\b/i;

export function isCloudDevboxEnv(env = process.env, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const fsExists = opts.fsExists ?? fs.existsSync;
  return (
    platform === "linux" &&
    String(env?.ANTIGRAVITY_APP_DATA_DIR ?? "").trim() === "/opt/antigravity" &&
    fsExists("/opt/antigravity/bin/run-repo-env.sh")
  );
}

function readFractionEnv(env, key, fallback) {
  const raw = env?.[key];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number(String(raw).trim());
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return fallback;
  return parsed;
}

export function resolveQuotaThresholds(env = process.env) {
  return {
    abundantWeeklyMin: readFractionEnv(
      env,
      "AI_REVIEW_CLAUDE_ABUNDANT_WEEKLY_MIN",
      DEFAULT_QUOTA_THRESHOLDS.abundantWeeklyMin,
    ),
    abundantFiveHourMin: readFractionEnv(
      env,
      "AI_REVIEW_CLAUDE_ABUNDANT_5H_MIN",
      DEFAULT_QUOTA_THRESHOLDS.abundantFiveHourMin,
    ),
    reserveWeeklyMin: readFractionEnv(
      env,
      "AI_REVIEW_CLAUDE_RESERVE_WEEKLY_MIN",
      DEFAULT_QUOTA_THRESHOLDS.reserveWeeklyMin,
    ),
    reserveFiveHourMin: readFractionEnv(
      env,
      "AI_REVIEW_CLAUDE_RESERVE_5H_MIN",
      DEFAULT_QUOTA_THRESHOLDS.reserveFiveHourMin,
    ),
  };
}

function isValidFraction(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function classifyClaudeQuotaTier(
  { weeklyRemaining, fiveHourRemaining } = {},
  thresholds = DEFAULT_QUOTA_THRESHOLDS,
) {
  if (!isValidFraction(weeklyRemaining) || !isValidFraction(fiveHourRemaining)) {
    return "unavailable";
  }
  if (
    weeklyRemaining < thresholds.reserveWeeklyMin ||
    fiveHourRemaining < thresholds.reserveFiveHourMin
  ) {
    return "reserve";
  }
  if (
    weeklyRemaining >= thresholds.abundantWeeklyMin &&
    fiveHourRemaining >= thresholds.abundantFiveHourMin
  ) {
    return "abundant";
  }
  return "conserve";
}

function makeUnavailableQuota(reason, thresholds) {
  return {
    ok: false,
    tier: "unavailable",
    reason,
    weeklyRemaining: null,
    fiveHourRemaining: null,
    weeklyResetTime: null,
    fiveHourResetTime: null,
    geminiWeeklyRemaining: null,
    geminiFiveHourRemaining: null,
    thresholds,
  };
}

export function parseAgyUsageOutput(raw, thresholds = DEFAULT_QUOTA_THRESHOLDS) {
  const exitCode = Number(raw?.exitCode ?? 1);
  const stdout = String(raw?.stdout ?? "");
  const stderr = String(raw?.stderr ?? "").trim();

  if (exitCode !== 0) {
    const detail = stderr || stdout.trim().slice(0, 200);
    return makeUnavailableQuota(
      `agy usage exited with status ${exitCode}${detail ? `: ${detail}` : ""}`,
      thresholds,
    );
  }

  const trimmed = stdout.trim();
  if (!trimmed) {
    return makeUnavailableQuota("agy usage produced empty stdout", thresholds);
  }

  let envelope;
  try {
    envelope = JSON.parse(trimmed);
  } catch (err) {
    return makeUnavailableQuota(`Failed to parse agy usage JSON: ${String(err)}`, thresholds);
  }

  if (envelope?.status !== "SUCCESS" || !Array.isArray(envelope?.command?.data?.groups)) {
    return makeUnavailableQuota("agy usage JSON missing command.data.groups", thresholds);
  }

  let weeklyBucket = null;
  let fiveHourBucket = null;
  let fallbackWeeklyBucket = null;
  let fallbackFiveHourBucket = null;
  let geminiWeeklyRemaining = null;
  let geminiFiveHourRemaining = null;

  for (const group of envelope.command.data.groups) {
    const groupText = `${String(group?.name ?? "")} ${String(group?.description ?? "")}`;
    const isClaudeGroup = CLAUDE_GROUP_RE.test(groupText);
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== "object") continue;
      const id = String(bucket.id ?? "").trim();
      const win = String(bucket.window ?? "").trim();
      if (id === "3p-weekly") {
        weeklyBucket = bucket;
      } else if (id === "3p-5h") {
        fiveHourBucket = bucket;
      } else if (id === "gemini-weekly" && isValidFraction(bucket.remaining_fraction)) {
        geminiWeeklyRemaining = bucket.remaining_fraction;
      } else if (id === "gemini-5h" && isValidFraction(bucket.remaining_fraction)) {
        geminiFiveHourRemaining = bucket.remaining_fraction;
      } else if (isClaudeGroup && win === "weekly" && !fallbackWeeklyBucket) {
        fallbackWeeklyBucket = bucket;
      } else if (isClaudeGroup && win === "5h" && !fallbackFiveHourBucket) {
        fallbackFiveHourBucket = bucket;
      }
    }
  }

  const chosenWeekly = weeklyBucket ?? fallbackWeeklyBucket;
  const chosenFiveHour = fiveHourBucket ?? fallbackFiveHourBucket;
  const weeklyRemaining = chosenWeekly?.remaining_fraction;
  const fiveHourRemaining = chosenFiveHour?.remaining_fraction;

  if (!isValidFraction(weeklyRemaining) || !isValidFraction(fiveHourRemaining)) {
    return makeUnavailableQuota(
      "agy usage returned no finite 3p-weekly/3p-5h quota buckets",
      thresholds,
    );
  }

  const tier = classifyClaudeQuotaTier({ weeklyRemaining, fiveHourRemaining }, thresholds);
  return {
    ok: true,
    tier,
    weeklyRemaining,
    fiveHourRemaining,
    weeklyResetTime: chosenWeekly?.reset_time ?? null,
    fiveHourResetTime: chosenFiveHour?.reset_time ?? null,
    geminiWeeklyRemaining,
    geminiFiveHourRemaining,
    thresholds,
  };
}

export function probeAgyClaudeQuota({
  agyBin = process.env.AI_REVIEW_AGY_BIN || "agy",
  timeoutMs = DEFAULT_QUOTA_TIMEOUT_MS,
  spawnFn = spawnSync,
  env = process.env,
} = {}) {
  const thresholds = resolveQuotaThresholds(env);
  const proc = spawnFn(agyBin, ["usage", "--json"], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });

  if (proc?.error) {
    return makeUnavailableQuota(`Failed to query agy usage: ${proc.error.message}`, thresholds);
  }

  return parseAgyUsageOutput(
    {
      exitCode: proc?.status ?? 1,
      stdout: proc?.stdout ?? "",
      stderr: proc?.stderr ?? "",
    },
    thresholds,
  );
}

export function isPureDocOrDesignPath(relPath) {
  const normalized = String(relPath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
  return PURE_DOC_OR_DESIGN_RE.test(normalized);
}

export function hasReviewableCodeChanges(changedFiles) {
  for (const raw of changedFiles ?? []) {
    const cleaned = String(raw ?? "").trim();
    if (!cleaned) continue;
    if (!isPureDocOrDesignPath(cleaned)) return true;
  }
  return false;
}

export function decideLocalClaudeReview({
  quota,
  isCloudDevbox = false,
  isStitch = false,
  hasChanges = true,
  hasCodeChanges = true,
  isHighRisk = false,
  env = process.env,
  disableAutoClaude = false,
} = {}) {
  const model = DEFAULT_CLAUDE_REVIEW_MODEL;
  const effort = DEFAULT_EFFORT;
  if (disableAutoClaude || String(env?.WXTZ_LOCAL_CLAUDE_AUTO ?? "").trim() === "0") {
    return {
      shouldRun: false,
      mode: "skip",
      tier: quota?.tier ?? "disabled",
      model,
      effort,
      reason: "disabled_by_flag_or_env",
    };
  }
  if (isCloudDevbox) {
    return {
      shouldRun: false,
      mode: "skip",
      tier: "cloud",
      model,
      effort,
      reason: "cloud_devbox_deepseek_only",
    };
  }
  if (isStitch) {
    return {
      shouldRun: false,
      mode: "skip",
      tier: "stitch",
      model,
      effort,
      reason: "stitch_territory_deepseek_only",
    };
  }
  if (!hasChanges || !hasCodeChanges) {
    return {
      shouldRun: false,
      mode: "skip",
      tier: quota?.tier ?? "none",
      model,
      effort,
      reason: "non_code_diff_skipped",
    };
  }
  if (!quota?.ok || quota.tier === "unavailable") {
    return {
      shouldRun: false,
      mode: "skip",
      tier: "unavailable",
      model,
      effort,
      reason: "claude_quota_unavailable",
      detail: quota?.reason ?? "",
    };
  }
  if (quota.tier === "reserve") {
    return {
      shouldRun: false,
      mode: "skip",
      tier: "reserve",
      model,
      effort,
      reason: "quota_reserve_floor_reached",
    };
  }
  if (quota.tier === "conserve") {
    if (!isHighRisk) {
      return {
        shouldRun: false,
        mode: "skip",
        tier: "conserve",
        model,
        effort,
        reason: "quota_conserve_low_risk_skipped",
      };
    }
    return {
      shouldRun: true,
      mode: "high-risk-only",
      tier: "conserve",
      model,
      effort,
      reason: "quota_conserve_high_risk_chunks",
    };
  }
  if (quota.tier === "abundant") {
    return {
      shouldRun: true,
      mode: "full",
      tier: "abundant",
      model,
      effort,
      reason: "quota_abundant_full_code_pr",
    };
  }
  return {
    shouldRun: false,
    mode: "skip",
    tier: "unavailable",
    model,
    effort,
    reason: "claude_quota_unavailable",
  };
}

function fmtPct(fraction) {
  return isValidFraction(fraction) ? `${Math.round(fraction * 100)}%` : "n/a";
}

function printHelp() {
  console.log(`Usage: node scripts/ai-review-quota.mjs [options]

Options:
  --agy-bin <path>  Override agy binary (or AI_REVIEW_AGY_BIN env var)
  --json            Print structured quota JSON to stdout
  -h, --help        Show this help message
`);
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        json: { type: "boolean" },
        "agy-bin": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
    }));
  } catch (err) {
    console.error(`[review:quota] ${String(err)}`);
    process.exit(2);
  }

  if (values.help) {
    printHelp();
    process.exit(0);
  }

  const quota = probeAgyClaudeQuota({
    agyBin: values["agy-bin"] || process.env.AI_REVIEW_AGY_BIN || "agy",
  });
  if (values.json) {
    console.log(JSON.stringify(quota, null, 2));
    process.exit(0);
  }
  const detail = !quota.ok && quota.reason ? ` (${quota.reason})` : "";
  console.log(
    `[review:quota] TIER=${quota.tier} | Claude 5h=${fmtPct(quota.fiveHourRemaining)} weekly=${fmtPct(quota.weeklyRemaining)} | Gemini 5h=${fmtPct(quota.geminiFiveHourRemaining)} weekly=${fmtPct(quota.geminiWeeklyRemaining)}${detail}`,
  );
  process.exit(0);
}

if (isMainModule(import.meta.url)) {
  main();
}
