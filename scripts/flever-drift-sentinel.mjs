#!/usr/bin/env node
/**
 * Residential-network read-only flever drift sentinel (07:30 & 19:30 CST before peak dispatch waves).
 * - Auth expired / captcha: passive stop immediately (zero clicks, zero retries), single alert via alertNotifier.
 * - Drift detected: write ~/.wxtz-workstation/doudian-drift-breaker.json FIRST so prod D1 degrades to .xlsx/confirm_once.
 */
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { WorkstationAlertNotifier } from "../packages/workstation/src/alertNotifier.ts";
import { clearDriftBreakerState } from "../packages/workstation/src/edgePackLoader.ts";
import { resolveFleverSandboxPlan, runCanaryPackCheck } from "./dev-flever.mjs";

export async function runFleverDriftSentinel(opts = {}) {
  const env = opts.env ?? process.env;
  const plan = opts.plan ?? resolveFleverSandboxPlan({ env, argv: opts.dryRun ? ["--canary-pack", "--dry-run"] : ["--canary-pack"] });
  const notifier = opts.alertNotifier ?? new WorkstationAlertNotifier({ fetchImpl: opts.fetchImpl });
  const webhookUrl = opts.webhookUrl ?? env.WXTZ_ALERT_WEBHOOK_URL ?? "";
  const clearOnPass = opts.clearOnPass ?? true;

  let res;
  try {
    res = await runCanaryPackCheck({
      plan,
      env,
      dryRun: opts.dryRun ?? false,
      writeBreaker: true,
      breakerSource: "flever_sentinel",
      ...(opts.breakerPath ? { breakerPath: opts.breakerPath } : {}),
      ...(opts.snapshotDir ? { snapshotDir: opts.snapshotDir } : {}),
      ...(opts.probeRunner ? { probeRunner: opts.probeRunner } : {}),
      ...(opts.origin ? { origin: opts.origin } : {}),
      ...(opts.basePath ? { basePath: opts.basePath } : {}),
    });
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err);
    const delivery = await notifier.send({
      webhookUrl,
      kind: "flever_sentinel_error",
      severity: "critical",
      title: "无限天真 · flever 哨兵运行异常",
      message: `flever 只读哨兵执行失败（${errText.slice(0, 180)}），请尽快检查住宅网 ego-browser 与备店配置。`,
      shopId: plan?.testShopSlot ?? "FLEVER",
    });
    return { ok: false, status: "probe_error", reason: errText, alertSent: Boolean(delivery?.sent), exitCode: 1 };
  }

  if (res.status === "paused_human_verify") {
    const verifyLabel = res.verifyType === "auth_expired" ? "登录态过期" : "滑块/人机验证";
    const delivery = await notifier.send({
      webhookUrl,
      kind: `flever_sentinel_${res.verifyType || "verify"}`,
      severity: "warn",
      title: `无限天真 · flever 哨兵需人工${verifyLabel}`,
      message: `${res.reason || "检测到验证拦截，已被动停机零点击"}，请在住宅网 ego-browser 中处理后等待下一班哨兵复检。`,
      shopId: plan.testShopSlot,
    });
    return { ...res, alertSent: Boolean(delivery?.sent), exitCode: 2 };
  }

  if (res.status === "drift_detected") {
    const modSummary = (res.driftedModules ?? []).map((m) => `${m.module}（${m.reason}）`).join("；");
    const delivery = await notifier.send({
      webhookUrl,
      kind: "flever_sentinel_drift",
      severity: "critical",
      title: "无限天真 · 抖店页面漂移，已触发主店 D1 断路保护",
      message: `flever 哨兵检出 ${res.driftedModules?.length ?? 0} 处漂移：${modSummary}。已先写入断路器将 D1 对应写模块自动降级为 .xlsx 或确认后发。`,
      shopId: plan.testShopSlot,
    });
    return { ...res, alertSent: Boolean(delivery?.sent), exitCode: 3 };
  }

  if (!res.ok) {
    const detail = res.reason || (Array.isArray(res.errors) ? res.errors.join("；") : res.status);
    const delivery = await notifier.send({
      webhookUrl,
      kind: "flever_sentinel_error",
      severity: "critical",
      title: `无限天真 · flever 哨兵异常（${res.status}）`,
      message: `flever 只读哨兵未能完成校验：${String(detail).slice(0, 180)}。`,
      shopId: plan?.testShopSlot ?? "FLEVER",
    });
    return { ...res, alertSent: Boolean(delivery?.sent), exitCode: 1 };
  }

  let clearedBreaker = false;
  if (clearOnPass && !(opts.dryRun ?? false)) {
    clearedBreaker = clearDriftBreakerState(opts.breakerPath, {
      onlySource: opts.forceClear ? undefined : "flever_sentinel",
    });
  }
  return { ...res, clearedBreaker, exitCode: 0 };
}

async function runCli() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    options: {
      "dry-run": { type: "boolean", default: false },
      "breaker-path": { type: "string" },
      "snapshot-dir": { type: "string" },
      "no-clear-on-pass": { type: "boolean", default: false },
      "force-clear": { type: "boolean", default: false },
    },
  });
  const res = await runFleverDriftSentinel({
    dryRun: values["dry-run"],
    ...(values["breaker-path"] ? { breakerPath: values["breaker-path"] } : {}),
    ...(values["snapshot-dir"] ? { snapshotDir: values["snapshot-dir"] } : {}),
    clearOnPass: !values["no-clear-on-pass"],
    forceClear: values["force-clear"],
  });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.exitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runCli().catch((err) => {
    console.error(`[flever-drift-sentinel] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
