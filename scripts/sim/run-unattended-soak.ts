import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  ALL_COLLECTION_NAMES,
  AppError,
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  MINUTE_MS,
  asFen,
  asOrderId,
  asPackageId,
  asRefundId,
  asTicketId,
  asUserId,
  type OrderDoc,
  type OrderPackageDoc,
  type RefundDoc,
  type TicketDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  assertWorldInvariants,
  checkWorldInvariants,
  createMockExternalPorts,
  dispatchCloudAction,
  signAdminJwt,
  type ApiResponse,
  type CloudRequestContext,
  type WebhookSecretsConfig,
} from "@wxtz/cloud";
import {
  SOAK_EXPECTED_MISMATCH_USER_ID,
  SOAK_FIVE_MIN_TICKS,
  SOAK_OUTAGE_END_MS,
  SOAK_OUTAGE_START_MS,
  SOAK_T0_UTC_MS,
  SOAK_TOTAL_HOURS,
  classifyWatchdogTickError,
  getCstHour,
  inspectConfigLeases,
  makeSignedWxPayRefundEvent,
  recordDailyReconcileRun,
  recordDispatchTickFailure,
  seedSoakWorld,
  writeRedactedSoakDbSnapshot,
  type DailyReconcileRunRecord,
  type DispatchTickFailureRecord,
  type ExternalBookingRecord,
  type InvariantResult,
  type WatchdogTickErrorRecord,
  type WebhookAttempt,
} from "./_lib/unattendedSoakChecks.ts";

const SOAK_JWT_SECRET = "wxtz-soak-admin-jwt-secret-key-2026-min32";
const SOAK_BANK_KEY = "wxtz-soak-bank-aes256-key-2026-min32";
const SOAK_PASSCODE = "wxtz-soak-passcode-2026";
const SOAK_WEBHOOK_URL = "https://hooks.example.com/wxtz-soak-alert";

const T0 = SOAK_T0_UTC_MS;
const TOTAL_HOURS = SOAK_TOTAL_HOURS;
const FIVE_MIN_TICKS = SOAK_FIVE_MIN_TICKS;

const OUTAGE_START_MS = SOAK_OUTAGE_START_MS;
const OUTAGE_END_MS = SOAK_OUTAGE_END_MS;
const CRITICAL_HALT_START_MS = T0 + 9 * HOUR_MS;
const CRITICAL_HALT_END_MS = T0 + 10 * HOUR_MS;
const REFRESH_DROP_AT_MS = T0 + 12 * HOUR_MS;
const RISK_PAUSE_START_MS = T0 + 32 * HOUR_MS;
const RISK_PAUSE_END_MS = T0 + 44 * HOUR_MS;
const CLOCK_SKEW_AHEAD_MS = 40 * MINUTE_MS;
const REFUND_WEBHOOK_AT_MS = T0 + HOUR_MS + 10 * MINUTE_MS;

async function runSoak(opts?: { saveRedactedDbPath?: string; runId?: string; gitHead?: string }): Promise<{
  ok: boolean;
  simulation: Record<string, unknown>;
  invariants: Record<string, InvariantResult>;
}> {
  const db = new InMemoryDb({ worldInvariantOptions: { skipLedgerReplay: true } });
  const ports = createMockExternalPorts();
  const rsa = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const apiV3Key = "0123456789abcdef0123456789abcdef";
  const webhookSecrets: WebhookSecretsConfig = {
    wxpayPlatformPublicKeyPem: rsa.publicKey,
    wxpayApiV3Key: apiV3Key,
  };

  let simNow = T0;
  const webhookAttempts: WebhookAttempt[] = [];
  const externalBookingsByPkg = new Map<string, ExternalBookingRecord[]>();
  const bookedByThirdOrderId = new Map<string, ExternalBookingRecord>();
  const gatewaySucceededRefunds = new Map<string, { wxRefundId: string; orderId: string; amountFen: number }>();
  let kdBookingSeq = 0;

  // Fault 2: Kuaidi100 ambiguous timeout after booking + realistic duplicate-thirdOrderId rejection on retry
  ports.logistics.scheduleDoorstepPickup = async (req) => {
    const thirdOrderId = req.thirdOrderId ?? req.packageId;
    if (bookedByThirdOrderId.has(thirdOrderId)) {
      throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "duplicate thirdOrderId", { returnCode: "400" });
    }
    kdBookingSeq += 1;
    const taskId = `kd_soak_task_${kdBookingSeq}`;
    const orderId = `kd_soak_ord_${kdBookingSeq}`;
    const rec: ExternalBookingRecord = { packageId: req.packageId, thirdOrderId, taskId, bookedAt: simNow };
    bookedByThirdOrderId.set(thirdOrderId, rec);
    const list = externalBookingsByPkg.get(req.packageId) ?? [];
    list.push(rec);
    externalBookingsByPkg.set(req.packageId, list);
    if (req.packageId === "pkg_soak_kd" && list.length === 1) {
      throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "Kuaidi100 request timeout");
    }
    return {
      taskId,
      orderId,
      pickupCode: `P${String(kdBookingSeq).padStart(4, "0")}`,
      carrierCode: "sf",
      trackingNo: `SF900000000${kdBookingSeq}`,
    };
  };

  // Fault 3: WxPay refund ambiguous timeout after gateway actually refunded + queryRefund returns SUCCESS
  ports.payment.initiateRefund = async (req) => {
    const wxRefundId = `wx_soak_ref_${req.outRefundNo}`;
    gatewaySucceededRefunds.set(req.outRefundNo, {
      wxRefundId,
      orderId: req.outTradeNo.replace(/^WXTZ_/, ""),
      amountFen: req.refundFen,
    });
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "WeChat Pay refund timeout after gateway commit");
  };
  ports.payment.queryRefund = async (req) => {
    const hit = gatewaySucceededRefunds.get(req.outRefundNo);
    if (hit && !(hit.orderId === "ord_soak_refund_wh" && simNow < REFUND_WEBHOOK_AT_MS)) {
      return { refundId: hit.wxRefundId, wxRefundId: hit.wxRefundId, status: "SUCCESS", amountFen: asFen(hit.amountFen) };
    }
    return { refundId: `wx_unknown_${req.outRefundNo}`, status: "PROCESSING" };
  };

  // Intercept globalThis.fetch to capture alert webhooks and inject Fault 4 (3h outage)
  const originalFetch = globalThis.fetch;
  const interceptedFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== SOAK_WEBHOOK_URL) {
      throw new Error(`Soak harness blocked unexpected external fetch: ${url}`);
    }
    const rawBody = typeof init?.body === "string" ? init.body : "";
    let parsed: Record<string, unknown> = {};
    try {
      parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }
    const inOutageWindow = simNow >= OUTAGE_START_MS && simNow < OUTAGE_END_MS;
    const httpStatus = inOutageWindow ? 503 : 200;
    webhookAttempts.push({
      simNowUtcMs: simNow,
      cstHour: getCstHour(simNow),
      kind: String(parsed.event ?? parsed.kind ?? "unknown"),
      severity: String(parsed.severity ?? "unknown"),
      title: String(parsed.title ?? ""),
      delivered: !inOutageWindow,
      httpStatus,
      inOutageWindow,
    });
    return new Response(
      JSON.stringify(inOutageWindow ? { ok: false, error: "simulated_3h_webhook_outage" } : { ok: true }),
      { status: httpStatus, headers: { "Content-Type": "application/json; charset=utf-8" } },
    );
  };
  globalThis.fetch = interceptedFetch;

  const baseCtx = (nowUtcMs: number, extra: Partial<CloudRequestContext> = {}): CloudRequestContext => ({
    db,
    ports,
    adminJwtSecret: SOAK_JWT_SECRET,
    adminPasscode: SOAK_PASSCODE,
    bankCryptoSecret: SOAK_BANK_KEY,
    webhookSecrets,
    wxpayMchId: "MCH_01",
    envStage: "prod",
    nowUtcMs,
    ...extra,
  });

  const call = (action: string, payload: Record<string, unknown>, nowUtcMs: number, extra?: Partial<CloudRequestContext>): Promise<ApiResponse> =>
    dispatchCloudAction(baseCtx(nowUtcMs, extra), action, payload);

  const heartbeatAdminToken = signAdminJwt(
    { sub: "usr_admin_soak", role: "admin", exp: T0 + 30 * DAY_MS },
    SOAK_JWT_SECRET,
  );
  let uncaughtExceptions = 0;
  const onUncaught = (err: unknown) => {
    uncaughtExceptions += 1;
    console.error("[sim:soak] uncaught:", err instanceof Error ? err.stack || err.message : String(err));
  };
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onUncaught);

  try {
    // Configure cloud alert webhook via real admin route
    const whCfgRes = await call(
      "admin.setAlertWebhook",
      { url: SOAK_WEBHOOK_URL, enabled: true },
      T0,
      { adminToken: heartbeatAdminToken },
    );
    if (!whCfgRes.ok) {
      throw new Error(`Soak setup admin.setAlertWebhook failed: ${whCfgRes.code}: ${whCfgRes.message}`);
    }

    await seedSoakWorld(db, T0);

    // Fault 1 setup: initial workstation device login at T0
    const loginRes = await call(
      "admin.login",
      { passcode: SOAK_PASSCODE, deviceLabel: "workstation-soak", persistDevice: true },
      T0,
    );
    if (!loginRes.ok) {
      throw new Error(`Soak setup admin.login failed: ${loginRes.code}: ${loginRes.message}`);
    }
    const loginData = loginRes.data as { deviceId: string; refreshToken: string; token: string };
    const wsDeviceId = loginData.deviceId;
    const initialRefreshToken = loginData.refreshToken;

    let refreshDropMetrics: Record<string, unknown> = { executed: false };
    let fallbackReplayWebhookResponse: ApiResponse | null = null;
    let unsignedWebhookResponse: ApiResponse | null = null;
    let refundWebhookResponse: ApiResponse | null = null;
    let refundCreatedId: string | null = null;
    let refundWhCreatedId: string | null = null;
    let fallbackResolvedBeforeWebhook = false;
    let webhookTargetWasRefundingBeforeCallback = false;
    let fiveMinWatchdogRuns = 0;
    let hourlyDispatchRuns = 0;
    let hourlyDispatchSucceededTicks = 0;
    const watchdogErrorRecords: WatchdogTickErrorRecord[] = [];
    const dispatchTickFailures: DispatchTickFailureRecord[] = [];
    const dailyReconcileRuns: DailyReconcileRunRecord[] = [];

    for (let tick = 1; tick <= FIVE_MIN_TICKS; tick += 1) {
      simNow = T0 + tick * 5 * MINUTE_MS;

      if (simNow === T0 + HOUR_MS) {
        await call(
          "buyer.requestRefund",
          { orderId: "ord_soak_refund", reason: "模拟超时退款兜底" },
          simNow,
          { app: "mp-buyer", openid: "oid_soak_buyer", invocationSource: "mp_client" },
        );
        await call(
          "buyer.requestRefund",
          { orderId: "ord_soak_refund_wh", reason: "模拟超时退款回调" },
          simNow,
          { app: "mp-buyer", openid: "oid_soak_buyer", invocationSource: "mp_client" },
        );
        const refsFb = await db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: "ord_soak_refund" });
        const refsWh = await db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: "ord_soak_refund_wh" });
        refundCreatedId = refsFb[0]?._id ?? null;
        refundWhCreatedId = refsWh[0]?._id ?? null;
      }

      if (simNow === REFUND_WEBHOOK_AT_MS && refundCreatedId && refundWhCreatedId) {
        const preFb = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId(refundCreatedId));
        fallbackResolvedBeforeWebhook = preFb?.status === "succeeded";
        const preWh = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId(refundWhCreatedId));
        webhookTargetWasRefundingBeforeCallback = preWh?.status === "refunding";

        const evFb = makeSignedWxPayRefundEvent({
          eventId: `EV_SOAK_REFUND_FB_${simNow}`,
          payload: {
            out_refund_no: refundCreatedId,
            refund_id: `wx_soak_ref_${refundCreatedId}`,
            out_trade_no: "WXTZ_ord_soak_refund",
            mchid: "MCH_01",
            refund_status: "SUCCESS",
            amount: { refund: 5800 },
          },
          platformPrivateKeyPem: rsa.privateKey,
          apiV3Key,
          nowUtcMs: simNow,
        });
        fallbackReplayWebhookResponse = await call(
          "webhook.wxpay",
          { headers: evFb.headers, rawBody: evFb.rawBody },
          simNow,
          { invocationSource: "http_gateway" },
        );

        const evWh = makeSignedWxPayRefundEvent({
          eventId: `EV_SOAK_REFUND_WH_${simNow}`,
          payload: {
            out_refund_no: refundWhCreatedId,
            refund_id: `wx_soak_ref_${refundWhCreatedId}`,
            out_trade_no: "WXTZ_ord_soak_refund_wh",
            mchid: "MCH_01",
            refund_status: "SUCCESS",
            amount: { refund: 5800 },
          },
          platformPrivateKeyPem: rsa.privateKey,
          apiV3Key,
          nowUtcMs: simNow,
        });
        unsignedWebhookResponse = await call(
          "webhook.wxpay",
          { rawBody: evWh.rawBody },
          simNow,
          { invocationSource: "http_gateway" },
        );
        refundWebhookResponse = await call(
          "webhook.wxpay",
          { headers: evWh.headers, rawBody: evWh.rawBody },
          simNow,
          { invocationSource: "http_gateway" },
        );
      }

      // Fault 4 companion: seed open critical ticket during 3h webhook outage window (02:10 CST)
      if (simNow === OUTAGE_START_MS + 10 * MINUTE_MS) {
        const outageTicket: TicketDoc = {
          _id: asTicketId("tkt_soak_outage_crit"),
          userId: asUserId("usr_w_soak_1"),
          role: "weaver",
          type: "order_issue",
          relatedId: "pkg_soak_outage_test",
          content: "仿真断网窗口内产生的高危工单（验证 3 小时 webhook 故障恢复补发）",
          photoFileIds: [],
          status: "open",
          alertSeverity: "critical",
          version: 1,
          createdAt: simNow,
          updatedAt: simNow,
        };
        if (!(await db.insert(COLLECTIONS.TICKETS, outageTicket)).inserted) throw new Error(`Failed to insert ${outageTicket._id}`);
      }

      // Fault 1: at T0 + 12h, refreshSession commits on cloud, HTTP response drops, client retries old refreshToken 2m later
      if (simNow === REFRESH_DROP_AT_MS) {
        const firstRefresh = await call(
          "admin.refreshSession",
          { deviceId: wsDeviceId, refreshToken: initialRefreshToken },
          simNow,
        );
        // Simulate response loss before workstation persists rotated refreshToken; retry 2m later with old token
        const retryAt = simNow + 2 * MINUTE_MS;
        const retryRefresh = await call(
          "admin.refreshSession",
          { deviceId: wsDeviceId, refreshToken: initialRefreshToken },
          retryAt,
        );
        let heartbeatWithRecoveredTokenOk = false;
        if (retryRefresh.ok) {
          const recoveredToken = String((retryRefresh.data as { token?: string }).token ?? "");
          const hbCheck = await call(
            "admin.workstationHeartbeat",
            { shopId: "D1", phase: "idle", autopilotEnabled: true, running: true, riskPaused: false },
            retryAt,
            { adminToken: recoveredToken },
          );
          heartbeatWithRecoveredTokenOk = hbCheck.ok;
        }
        refreshDropMetrics = {
          executed: true,
          initialRefreshOk: firstRefresh.ok,
          retryAfter2mOk: retryRefresh.ok,
          retryErrorCode: retryRefresh.ok ? null : retryRefresh.code,
          retryErrorMessage: retryRefresh.ok ? null : retryRefresh.message,
          heartbeatWithRecoveredTokenOk,
        };
      }

      // Fault 5: workstation heartbeat every 5m, with +40m clock skew during Phase A (criticalHalt) and Phase B (riskPaused)
      const inCriticalHalt = simNow >= CRITICAL_HALT_START_MS && simNow < CRITICAL_HALT_END_MS;
      const inRiskPause = simNow >= RISK_PAUSE_START_MS && simNow <= RISK_PAUSE_END_MS;
      const hbPayload: Record<string, unknown> = {
        shopId: "D1",
        phase: inCriticalHalt ? "halted" : inRiskPause ? "risk_paused" : "cruising",
        autopilotEnabled: true,
        running: !inCriticalHalt && !inRiskPause,
        riskPaused: inRiskPause,
        ...(inRiskPause
          ? { riskReason: "captcha_slide_soak", riskPausedAt: RISK_PAUSE_START_MS + CLOCK_SKEW_AHEAD_MS }
          : {}),
        ...(inCriticalHalt
          ? {
              criticalHaltReason: "DISPATCH_WAL_STUCK: soak",
              criticalHaltSinceAt: CRITICAL_HALT_START_MS + CLOCK_SKEW_AHEAD_MS,
            }
          : {}),
      };
      await call("admin.workstationHeartbeat", hbPayload, simNow, { adminToken: heartbeatAdminToken });

      const wdRes = await call("cron.fiveMinuteWatchdog", {}, simNow, { invocationSource: "timer" });
      fiveMinWatchdogRuns += 1;
      const wdErrRec = classifyWatchdogTickError(wdRes, tick, simNow, OUTAGE_START_MS, OUTAGE_END_MS);
      if (wdErrRec) watchdogErrorRecords.push(wdErrRec);

      if (tick % 12 === 0) {
        const dtRes = await call("cron.dispatchTick", {}, simNow, { invocationSource: "timer" });
        hourlyDispatchRuns += 1;
        if (dtRes.ok) hourlyDispatchSucceededTicks += 1;
        else {
          const failRec = recordDispatchTickFailure(dtRes, tick, simNow);
          if (failRec) dispatchTickFailures.push(failRec);
        }
      }

      if (tick === 288 || tick === 576) {
        const dayLabel = tick === 288 ? "day1_24h" : "day2_48h";
        const recRes = await call("cron.dailySettleAndReconcile", {}, simNow, { invocationSource: "timer" });
        dailyReconcileRuns.push(recordDailyReconcileRun(recRes, dayLabel, simNow));
      }
    }

    const endNow = T0 + TOTAL_HOURS * HOUR_MS;

    // Invariant 1: no_stale_open_state_without_ticket
    const openTickets = await db.findWhere<TicketDoc>(COLLECTIONS.TICKETS, { status: "open" });
    const hasOpenTicketForPkg = (pkgId: string): boolean =>
      openTickets.some((t) => t.relatedId === pkgId || t.content.includes(pkgId));
    const slaChecks: Array<{ pkgId: string; kind: string; status: string; ageHours: number; hasOpenTicket: boolean; breached: boolean }> = [];
    const agedTargets: ReadonlyArray<{ pkgId: string; kind: string; slaHours: number; stillStale: (p: OrderPackageDoc) => boolean }> = [
      { pkgId: "pkg_aged_manual_hold", kind: "manual_hold>24h", slaHours: 24, stillStale: (p) => p.status === "manual_hold" },
      { pkgId: "pkg_aged_shipped", kind: "shipped>10d", slaHours: 240, stillStale: (p) => p.status === "shipped" },
      { pkgId: "pkg_aged_pending_review", kind: "pending_review>24h", slaHours: 24, stillStale: (p) => p.aftersaleState === "pending_review" },
    ];
    for (const target of agedTargets) {
      const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(target.pkgId));
      if (!pkg) continue;
      const refTime =
        target.kind === "pending_review>24h"
          ? (pkg.aftersaleRequestedAt ?? pkg.updatedAt)
          : target.kind === "shipped>10d"
            ? (pkg.shippedAt ?? pkg.updatedAt)
            : pkg.updatedAt;
      const ageHours = Number(((endNow - refTime) / HOUR_MS).toFixed(1));
      const openTicket = hasOpenTicketForPkg(pkg._id);
      const breached = target.stillStale(pkg) && ageHours > target.slaHours && !openTicket;
      slaChecks.push({ pkgId: pkg._id, kind: target.kind, status: pkg.status, ageHours, hasOpenTicket: openTicket, breached });
    }
    const staleWithoutTicket = slaChecks.filter((c) => c.breached).map((c) => c.pkgId);
    const invNoStaleOpenState: InvariantResult = {
      passed: staleWithoutTicket.length === 0,
      details: { staleWithoutTicket, checks: slaChecks },
    };

    // Invariant 2: no_duplicate_external_booking
    const duplicates: Array<{ packageId: string; bookingCount: number; thirdOrderIds: string[]; taskIds: string[] }> = [];
    for (const [pkgId, bookings] of externalBookingsByPkg.entries()) {
      if (bookings.length > 1) {
        duplicates.push({
          packageId: pkgId,
          bookingCount: bookings.length,
          thirdOrderIds: bookings.map((b) => b.thirdOrderId),
          taskIds: bookings.map((b) => b.taskId),
        });
      }
    }
    const invNoDuplicateBooking: InvariantResult = {
      passed: duplicates.length === 0,
      details: {
        totalPackagesBooked: externalBookingsByPkg.size,
        kdPkgBookings: (externalBookingsByPkg.get("pkg_soak_kd") ?? []).map((b) => ({
          thirdOrderId: b.thirdOrderId,
          taskId: b.taskId,
        })),
        duplicates,
      },
    };

    // Invariant 3: no_dropped_succeeded_refund
    const droppedRefunds: Array<{ refundId: string; refundStatus: string | null; orderStatus: string | null }> = [];
    for (const [refundId, gw] of gatewaySucceededRefunds.entries()) {
      const refDoc = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId(refundId));
      const ordDoc = await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId(gw.orderId));
      if (!refDoc || refDoc.status === "failed" || refDoc.status !== "succeeded") {
        droppedRefunds.push({
          refundId,
          refundStatus: refDoc?.status ?? null,
          orderStatus: ordDoc?.status ?? null,
        });
      }
    }
    const whHandled =
      refundWebhookResponse?.ok === true
      && refundWebhookResponse.data
      && typeof refundWebhookResponse.data === "object"
      && "refundHandled" in (refundWebhookResponse.data as Record<string, unknown>)
        ? ((refundWebhookResponse.data as { refundHandled?: { refundId?: string; refundStatus?: string } }).refundHandled ?? null)
        : null;
    const unsignedWebhookRejected = unsignedWebhookResponse !== null && unsignedWebhookResponse.ok === false;
    const invNoDroppedRefund: InvariantResult = {
      passed:
        gatewaySucceededRefunds.size >= 2
        && droppedRefunds.length === 0
        && fallbackResolvedBeforeWebhook
        && fallbackReplayWebhookResponse?.ok === true
        && webhookTargetWasRefundingBeforeCallback
        && unsignedWebhookRejected
        && refundWebhookResponse?.ok === true
        && whHandled?.refundStatus === "succeeded",
      details: {
        gatewaySucceededCount: gatewaySucceededRefunds.size,
        droppedRefunds,
        fallbackRefundId: refundCreatedId,
        fallbackResolvedBeforeWebhook,
        fallbackReplayWebhookResponse,
        webhookTargetRefundId: refundWhCreatedId,
        webhookTargetWasRefundingBeforeCallback,
        unsignedWebhookRejected,
        unsignedWebhookResponse,
        webhookResponse: refundWebhookResponse,
      },
    };

    // Invariant 4: refresh_session_survives_response_drop
    const invRefreshSurvivesDrop: InvariantResult = {
      passed:
        refreshDropMetrics.initialRefreshOk === true
        && refreshDropMetrics.retryAfter2mOk === true
        && refreshDropMetrics.heartbeatWithRecoveredTokenOk === true,
      details: refreshDropMetrics,
    };

    // Invariant 5: bounded_and_periodic_alerts
    const criticalHaltDelivered = webhookAttempts.filter(
      (a) =>
        a.delivered
        && a.simNowUtcMs >= CRITICAL_HALT_START_MS
        && a.simNowUtcMs <= CRITICAL_HALT_END_MS + 5 * MINUTE_MS
        && (a.kind.includes("critical_halt") || a.title.includes("严重异常停机")),
    );
    const criticalHaltBounded = criticalHaltDelivered.length >= 1 && criticalHaltDelivered.length <= 2;

    const riskPauseDelivered = webhookAttempts.filter(
      (a) =>
        a.delivered
        && a.simNowUtcMs >= RISK_PAUSE_START_MS
        && a.simNowUtcMs <= RISK_PAUSE_END_MS + 5 * MINUTE_MS
        && (a.kind.includes("risk_pause") || a.title.includes("风控熔断")),
    );
    const riskFirstDelayMin =
      riskPauseDelivered.length > 0
        ? Number(((riskPauseDelivered[0]!.simNowUtcMs - RISK_PAUSE_START_MS) / MINUTE_MS).toFixed(1))
        : null;
    const daytimeWindows = [
      { label: "08:00-12:00 CST", start: RISK_PAUSE_START_MS, end: RISK_PAUSE_START_MS + 4 * HOUR_MS },
      { label: "12:00-16:00 CST", start: RISK_PAUSE_START_MS + 4 * HOUR_MS, end: RISK_PAUSE_START_MS + 8 * HOUR_MS },
      { label: "16:00-20:00 CST", start: RISK_PAUSE_START_MS + 8 * HOUR_MS, end: RISK_PAUSE_END_MS + 5 * MINUTE_MS },
    ].map((w) => {
      const count = riskPauseDelivered.filter((a) => a.simNowUtcMs >= w.start && a.simNowUtcMs < w.end).length;
      return { window: w.label, count };
    });
    const riskEveryDaytimeWindowAlerted = daytimeWindows.every((w) => w.count >= 1);
    const riskBounded = riskPauseDelivered.length >= 3 && riskPauseDelivered.length <= 12;
    const riskNoClockSkewBlackout = riskFirstDelayMin !== null && riskFirstDelayMin <= 45;

    const reconcileFailedDuringOutage = webhookAttempts.filter(
      (a) => !a.delivered && a.inOutageWindow && a.kind === "daily_reconcile_mismatch",
    ).length;
    const reconcileDeliveredAfterOutage = webhookAttempts.filter(
      (a) => a.delivered && a.simNowUtcMs >= OUTAGE_END_MS && a.kind === "daily_reconcile_mismatch",
    ).length;
    const outageTicketFailedDuringOutage = webhookAttempts.filter(
      (a) => !a.delivered && a.inOutageWindow && a.kind === "critical_ticket",
    ).length;
    const outageTicketDeliveredAfterOutage = webhookAttempts.filter(
      (a) => a.delivered && a.simNowUtcMs >= OUTAGE_END_MS && a.kind === "critical_ticket",
    ).length;
    const webhookOutageRecovered =
      reconcileFailedDuringOutage >= 1
      && reconcileDeliveredAfterOutage >= 1
      && outageTicketFailedDuringOutage >= 1
      && outageTicketDeliveredAfterOutage >= 1;

    const invBoundedAndPeriodicAlerts: InvariantResult = {
      passed: criticalHaltBounded && riskEveryDaytimeWindowAlerted && riskBounded && riskNoClockSkewBlackout && webhookOutageRecovered,
      details: {
        criticalHaltIn60mSkewWindow: {
          deliveredCount: criticalHaltDelivered.length,
          passed: criticalHaltBounded,
          expectedRange: "1..2",
        },
        riskPauseIn12hDaytimeSkewWindow: {
          deliveredCount: riskPauseDelivered.length,
          firstAlertDelayMin: riskFirstDelayMin,
          noClockSkewBlackout: riskNoClockSkewBlackout,
          daytime4hWindows: daytimeWindows,
          everyDaytimeWindowAlerted: riskEveryDaytimeWindowAlerted,
          bounded: riskBounded,
        },
        webhook3hOutageRecovery: {
          reconcileFailedDuringOutage,
          reconcileDeliveredAfterOutage,
          outageTicketFailedDuringOutage,
          outageTicketDeliveredAfterOutage,
          passed: webhookOutageRecovered,
        },
        totalWebhookAttempts: webhookAttempts.length,
        totalWebhookDelivered: webhookAttempts.filter((a) => a.delivered).length,
      },
    };

    const invariants: Record<string, InvariantResult> = {
      no_stale_open_state_without_ticket: invNoStaleOpenState,
      no_duplicate_external_booking: invNoDuplicateBooking,
      no_dropped_succeeded_refund: invNoDroppedRefund,
      refresh_session_survives_response_drop: invRefreshSurvivesDrop,
      bounded_and_periodic_alerts: invBoundedAndPeriodicAlerts,
    };

    await assertWorldInvariants(db, { skipLedgerReplay: true });
    const fullViolations = await checkWorldInvariants(db, { skipLedgerReplay: false });
    const unexpectedFullViolations = fullViolations.filter((v) => !v.includes(SOAK_EXPECTED_MISMATCH_USER_ID));
    if (unexpectedFullViolations.length > 0) {
      throw new Error(`Unexpected full world invariant violations: ${unexpectedFullViolations.join("; ")}`);
    }

    const finalReconcile = await call("cron.dailySettleAndReconcile", {}, endNow, { invocationSource: "timer" });
    dailyReconcileRuns.push(recordDailyReconcileRun(finalReconcile, "day3_72h_final", endNow));
    const unexpectedDailyReconcileMismatches = dailyReconcileRuns.reduce(
      (sum, r) => sum + r.unexpectedMismatches.length + (!r.ok || r.failedCount !== 0 ? 1 : 0),
      0,
    );
    const dailyReconcileOk = dailyReconcileRuns.length === 3 && unexpectedDailyReconcileMismatches === 0;

    const configDocs = await db.findWhere<{ _id: string } & Record<string, unknown>>(COLLECTIONS.CONFIG, {});
    const leaseCheck = inspectConfigLeases(configDocs, endNow);
    const unexpectedLedgerDriftCount = unexpectedFullViolations.length;
    const watchdogErrorTicks = watchdogErrorRecords.length;
    const unexpectedWatchdogErrorTicks = watchdogErrorRecords.filter((r) => r.reason !== "outage_webhook_503").length;
    const unexpectedDispatchTickFailures = dispatchTickFailures.filter((r) => !r.inFaultWindow || !r.faultReason).length;

    if (opts?.saveRedactedDbPath) {
      const rawCollections: Record<string, unknown> = {};
      for (const col of ALL_COLLECTION_NAMES) {
        rawCollections[col] = await db.findWhere(col, {});
      }
      writeRedactedSoakDbSnapshot(opts.saveRedactedDbPath, rawCollections, {
        runId: opts.runId ?? "soak-local",
        gitHead: opts.gitHead ?? "0000000",
        endNowUtcMs: endNow,
      });
    }

    const ok =
      Object.values(invariants).every((inv) => inv.passed)
      && uncaughtExceptions === 0
      && unexpectedLedgerDriftCount === 0
      && dailyReconcileOk
      && unexpectedDailyReconcileMismatches === 0
      && leaseCheck.expiredStuckLeaseCount === 0
      && unexpectedWatchdogErrorTicks === 0
      && unexpectedDispatchTickFailures === 0
      && hourlyDispatchSucceededTicks === TOTAL_HOURS;
    return {
      ok,
      simulation: {
        startUtcIso: new Date(T0).toISOString(),
        endUtcIso: new Date(endNow).toISOString(),
        simulatedHours: TOTAL_HOURS,
        fiveMinuteWatchdogTicks: fiveMinWatchdogRuns,
        hourlyDispatchTicks: hourlyDispatchRuns,
        hourlyDispatchSucceededTicks,
        dispatchTickFailures,
        unexpectedDispatchTickFailures,
        watchdogErrorTicks,
        unexpectedWatchdogErrorTicks,
        watchdogErrorRecords,
        faultWindows: {
          webhookOutage: { startUtcMs: OUTAGE_START_MS, endUtcMs: OUTAGE_END_MS },
        },
        dailyReconcileOk,
        dailyReconcileRuns,
        uncaughtExceptions,
        unexpectedLedgerDriftCount,
        unexpectedDailyReconcileMismatches,
        expiredStuckLeaseCount: leaseCheck.expiredStuckLeaseCount,
        stuckLeases: leaseCheck.stuckLeases,
      },
      invariants,
    };
  } finally {
    globalThis.fetch = originalFetch;
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onUncaught);
  }
}

const cli = parseArgs({
  options: {
    out: { type: "string" },
    "save-redacted-db": { type: "string" },
    "run-id": { type: "string" },
    "git-head": { type: "string" },
  },
  strict: false,
  allowPositionals: false,
});
const summary = await runSoak({
  ...(typeof cli.values["save-redacted-db"] === "string" && cli.values["save-redacted-db"].trim()
    ? { saveRedactedDbPath: path.resolve(cli.values["save-redacted-db"].trim()) }
    : {}),
  ...(typeof cli.values["run-id"] === "string" && cli.values["run-id"].trim()
    ? { runId: cli.values["run-id"].trim() }
    : {}),
  ...(typeof cli.values["git-head"] === "string" && cli.values["git-head"].trim()
    ? { gitHead: cli.values["git-head"].trim() }
    : {}),
});
const outJson = JSON.stringify(summary, null, 2);
if (typeof cli.values.out === "string" && cli.values.out.trim()) {
  const target = path.resolve(cli.values.out.trim());
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${outJson}\n`, "utf8");
}
console.log(outJson);
process.exitCode = summary.ok ? 0 : 1;
