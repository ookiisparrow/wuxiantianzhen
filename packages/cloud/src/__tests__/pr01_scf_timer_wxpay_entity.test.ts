import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, ERROR_CODES, HOUR_MS } from "@wxtz/shared";
import {
  InMemoryDb,
  createCloudEntryMain,
  createCloudMainHandler,
  createMockExternalPorts,
  createTcbCloudAdapter,
  getTypedConfig,
  loadWxPayV3LegacyMerchantsFromEnv,
  requestContextStorage,
  type CloudBaseSdkLike,
  type TcbSdkLike,
} from "../index.ts";
import { REFRESH_TOKEN_GRACE_MS } from "../services/adminSessionService.ts";
import { TEST_SECRET, createHarness, generateRsaKeyPair, makeMockWxCloud, makeTcbDatabaseFromMemory } from "./_helpers.ts";

function makeTcbSdk(db: InMemoryDb): TcbSdkLike {
  return {
    SYMBOL_CURRENT_ENV: Symbol("CURRENT_ENV"),
    init: () => ({ database: () => makeTcbDatabaseFromMemory(db) }),
    getCloudbaseContext: (ctx) => {
      const rec = (ctx && typeof ctx === "object" ? ctx : {}) as Record<string, unknown>;
      const envStr = typeof rec.environ === "string" ? rec.environ : "";
      const out: Record<string, unknown> = {};
      for (const part of envStr.split(";")) {
        const idx = part.indexOf("=");
        if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
      }
      return { ...out, ...rec };
    },
  };
}

test("#42: Native SCF Timer triggers work in prod for both tcb and wx flavors, ignore generic TCB_SOURCE=scf, reject forged/HTTP/MP timers, and throw VerifiedTimerFailureError on failure", async () => {
  const dbTcb = new InMemoryDb();
  const prodTcbEntry = createCloudEntryMain({
    env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "prod", WXTZ_CLOUD_SDK: "tcb", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
    loadTcbSdk: async () => makeTcbSdk(dbTcb),
  });

  const nativeScfCtx = {
    request_id: "scf-req-001",
    function_name: "wxtz-api",
    namespace: "cloud1-prod",
    tencentcloud_appid: "1250000001",
    environ: "TCB_SOURCE=scf;TCB_ENV=cloud1-prod;SCF_NAMESPACE=cloud1-prod",
  };

  for (const triggerName of [
    "dispatchHourly",
    "fiveMinWatchdog",
    "dailySettle0200",
    "dueAndStockAlertDaily9am",
    "weeklyGovernanceMonday9am",
  ] as const) {
    const res = await prodTcbEntry(
      { Type: "Timer", TriggerName: triggerName, Time: "2026-12-20T09:00:00Z", Message: "" },
      nativeScfCtx,
    );
    assert.equal("ok" in res && res.ok, true, `TCB native SCF timer ${triggerName} must succeed, got: ${JSON.stringify(res)}`);
  }

  // Generic TCB_SOURCE=scf must NOT populate SOURCE when no explicit WX_SOURCE/SOURCE exists
  const tcbAdapter = createTcbCloudAdapter(makeTcbSdk(dbTcb));
  const ctxPlainScf = requestContextStorage.run(nativeScfCtx, () => tcbAdapter.getWXContext());
  assert.equal(ctxPlainScf.SOURCE, undefined, "generic TCB_SOURCE=scf must be ignored as SOURCE");

  // WX flavor native SCF Timer with environ TCB_SOURCE=scf and camelCase SCF metadata
  const dbWx = new InMemoryDb();
  const prodWxEntry = createCloudEntryMain({
    env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "prod", WXTZ_CLOUD_SDK: "wx", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
    loadWxSdk: async () => makeMockWxCloud(dbWx, () => ({})),
  });
  const wxRes = await prodWxEntry(
    { Type: "timer", TriggerName: "dispatchHourly", Time: "2026-12-20T10:00:00Z" },
    { requestId: "scf-req-wx-01", functionName: "wxtz-api", environ: "TCB_SOURCE=scf" },
  );
  assert.equal("ok" in wxRes && wxRes.ok, true, `WX native SCF timer must succeed, got: ${JSON.stringify(wxRes)}`);

  // WX flavor with MP identity in base wxCtx must NOT be promoted to verified native SCF timer
  const prodWxWithBaseMp = createCloudEntryMain({
    env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "prod", WXTZ_CLOUD_SDK: "wx", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
    loadWxSdk: async () => makeMockWxCloud(new InMemoryDb(), () => ({ OPENID: "oid_base_mp_caller" })),
  });
  const wxMpForged = await prodWxWithBaseMp(
    { Type: "Timer", TriggerName: "dispatchHourly" },
    { requestId: "scf-req-wx-02", functionName: "wxtz-api" },
  );
  assert.equal("ok" in wxMpForged && wxMpForged.ok, false, "WX timer with OPENID in base wxCtx must be rejected");

  // Forged timers MUST be rejected in production
  const forgedCases: Array<{ label: string; event: Record<string, unknown>; ctx: Record<string, unknown> }> = [
    { label: "empty context", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: {} },
    { label: "missing request_id", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: { function_name: "wxtz-api", environ: "TCB_SOURCE=scf" } },
    { label: "missing function metadata", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: { request_id: "req_only", environ: "TCB_SOURCE=scf" } },
    { label: "event has headers", event: { Type: "Timer", TriggerName: "dispatchHourly", headers: { host: "evil.test" } }, ctx: nativeScfCtx },
    { label: "event has requestContext", event: { Type: "Timer", TriggerName: "dispatchHourly", requestContext: { httpMethod: "POST" } }, ctx: nativeScfCtx },
    { label: "event has httpMethod", event: { Type: "Timer", TriggerName: "dispatchHourly", httpMethod: "POST" }, ctx: nativeScfCtx },
    { label: "event has isBase64Encoded", event: { Type: "Timer", TriggerName: "dispatchHourly", isBase64Encoded: false }, ctx: nativeScfCtx },
    { label: "MP identity in environ", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: { ...nativeScfCtx, environ: "TCB_SOURCE=scf;WX_OPENID=oid_attacker" } },
    { label: "MP APPID in reqCtx", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: { ...nativeScfCtx, APPID: "wx_mp_attacker" } },
    { label: "untrusted WX_SOURCE=wx_http", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: { ...nativeScfCtx, environ: "TCB_SOURCE=scf;WX_SOURCE=wx_http" } },
    { label: "untrusted TRIGGER_SRC=http", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: { ...nativeScfCtx, TRIGGER_SRC: "http" } },
  ];
  for (const fc of forgedCases) {
    const r = await prodTcbEntry(fc.event, fc.ctx);
    assert.equal("ok" in r && r.ok, false, `Forged timer (${fc.label}) must NOT succeed`);
  }

  // main.ts directly rejects timer shape when headers/requestContext/httpMethod exist even with TRIGGER_SRC=timer
  const directHandler = createCloudMainHandler({
    wxCloud: makeMockWxCloud(new InMemoryDb(), () => ({ TRIGGER_SRC: "timer" })),
    ports: createMockExternalPorts(),
    env: { NODE_ENV: "production", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
  });
  for (const extra of [{ headers: {} }, { requestContext: {} }, { httpMethod: "POST" }] as const) {
    const r = await directHandler({ Type: "Timer", TriggerName: "dispatchHourly", ...extra } as never);
    assert.equal("ok" in r && r.ok, false, `Timer shape with ${Object.keys(extra)[0]} must not execute cron`);
  }

  // Verified native SCF Timer throws VerifiedTimerFailureError on DB failure / subtask error
  const failingDb = new InMemoryDb();
  const origFindWhere = failingDb.findWhere.bind(failingDb);
  failingDb.findWhere = (async (...args: Parameters<typeof origFindWhere>) => {
    if (args[0] === COLLECTIONS.DISPATCH_OFFERS) throw new Error("SIMULATED_SCF_TIMER_SUBTASK_ERR");
    return origFindWhere(...args);
  }) as typeof failingDb.findWhere;
  const failingEntry = createCloudEntryMain({
    env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "prod", WXTZ_CLOUD_SDK: "tcb", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
    loadTcbSdk: async () => makeTcbSdk(failingDb),
  });
  await assert.rejects(
    () => failingEntry({ Type: "Timer", TriggerName: "fiveMinWatchdog", Time: "2026-12-20T09:05:00Z" }, nativeScfCtx),
    (err: unknown) =>
      err instanceof Error &&
      err.name === "VerifiedTimerFailureError" &&
      err.message.includes("[CRON_FAILED] cron.fiveMinuteWatchdog") &&
      err.message.includes("SIMULATED_SCF_TIMER_SUBTASK_ERR"),
  );
});

test("#37: Upgrading legalEntityId to ltd with empty newMchId clears config/payment.mchId and never exposes sole-prop oldMchId as activeMchId", async () => {
  const h = createHarness({ extra: { wxpayMchId: "1678012345" } });

  // 1. Seed sole_prop with oldMchId
  await h.admin("admin.updateSettings", {
    finance: { legalEntityId: "sole_prop" },
    payment: { oldMchId: "1678012345", newMchId: "", selfShipReimbFen: 650 },
  });
  const solePayCfg = await getTypedConfig(h.db, "payment");
  assert.equal(solePayCfg.mchId, "1678012345");
  const soleSnap = await h.admin("admin.getSettingsSnapshot");
  assert.equal(soleSnap.entity.activeMchId, "1678012345");

  // 2. Upgrade to ltd with empty newMchId: must CLEAR config/payment.mchId and NOT fall back to oldMchId
  const upgraded = await h.admin("admin.updateSettings", {
    finance: { legalEntityId: "ltd" },
    payment: { oldMchId: "1678012345", newMchId: "" },
  });
  const ltdPayCfg = await getTypedConfig(h.db, "payment");
  assert.equal(ltdPayCfg.mchId, undefined, "config/payment.mchId must be cleared on ltd upgrade with empty newMchId");
  assert.equal(ltdPayCfg.oldMchId, "1678012345", "sole-prop mchId must be preserved in oldMchId");
  assert.equal(ltdPayCfg.newMchId, "");
  assert.equal(upgraded.snapshot.entity.legalEntityId, "ltd");
  assert.notEqual(upgraded.snapshot.entity.activeMchId, "1678012345", "buildSettingsSnapshot must not report sole-prop oldMchId as activeMchId");
  assert.equal(upgraded.snapshot.entity.activeMchId, "");

  // 3. Re-reading snapshot with sole-prop ctx.wxpayMchId still must NOT report oldMchId as activeMchId
  const ltdSnap = await h.admin("admin.getSettingsSnapshot");
  assert.equal(ltdSnap.entity.legalEntityId, "ltd");
  assert.equal(ltdSnap.entity.oldMchId, "1678012345");
  assert.equal(ltdSnap.entity.newMchId, "");
  assert.equal(ltdSnap.entity.activeMchId, "");

  // 4. Filling in newMchId sets active mchId to newMchId
  const withNewMch = await h.admin("admin.updateSettings", {
    payment: { newMchId: "1900009999" },
  });
  assert.equal((await getTypedConfig(h.db, "payment")).mchId, "1900009999");
  assert.equal(withNewMch.snapshot.entity.activeMchId, "1900009999");

  // 5. Clearing newMchId while ltd clears mchId again
  const clearedAgain = await h.admin("admin.updateSettings", {
    payment: { newMchId: "" },
  });
  assert.equal((await getTypedConfig(h.db, "payment")).mchId, undefined);
  assert.equal(clearedAgain.snapshot.entity.activeMchId, "");

  // 6. Upgrading via finance-only patch when payment only had sole-prop mchId (no oldMchId) preserves oldMchId and clears mchId
  const h2 = createHarness();
  await h2.db.put(COLLECTIONS.CONFIG, {
    _id: "payment",
    mchId: "1678099999",
    selfShipReimbFen: 500,
    value: { mchId: "1678099999", selfShipReimbFen: 500 },
    updatedAt: h2.now,
  });
  const finOnlyRes = await h2.admin("admin.updateSettings", { finance: { legalEntityId: "ltd" } });
  const pay2 = await getTypedConfig(h2.db, "payment");
  assert.equal(pay2.mchId, undefined);
  assert.equal(pay2.oldMchId, "1678099999");
  assert.equal(finOnlyRes.snapshot.entity.activeMchId, "");
});

test("#37: Production legacy WxPay V3 credentials fail-closed at startup when apiV3Key or platformPublicKeyPem is missing", () => {
  const soleKp = generateRsaKeyPair();
  const baseEntry = { mchId: "1900000111", serialNo: "SOLE_SER_1", privateKeyPem: soleKp.privateKey.replace(/\n/g, "\\n") };

  const missingBoth = JSON.stringify([baseEntry]);
  const missingV3Key = JSON.stringify([{ ...baseEntry, platformPublicKeyPem: soleKp.publicKey.replace(/\n/g, "\\n") }]);
  const missingPubPem = JSON.stringify([{ ...baseEntry, apiV3Key: "abcdefghijklmnopqrstuvwxyz123456" }]);
  const complete = JSON.stringify([{ ...baseEntry, platformPublicKeyPem: soleKp.publicKey.replace(/\n/g, "\\n"), apiV3Key: "abcdefghijklmnopqrstuvwxyz123456" }]);

  for (const prodEnv of [{ NODE_ENV: "production" }, { WXTZ_ENV_STAGE: "prod" }] as const) {
    for (const raw of [missingBoth, missingV3Key, missingPubPem]) {
      assert.throws(
        () => loadWxPayV3LegacyMerchantsFromEnv({ ...prodEnv, WXTZ_WXPAY_LEGACY_MCHS_JSON: raw }),
        (err: unknown) => typeof err === "object" && err !== null && (err as { code?: string }).code === ERROR_CODES.VALIDATION_ERROR,
      );
      assert.throws(
        () =>
          createCloudMainHandler({
            wxCloud: makeMockWxCloud(new InMemoryDb()) as CloudBaseSdkLike,
            ports: createMockExternalPorts(),
            env: { ...prodEnv, WXTZ_ADMIN_JWT_SECRET: TEST_SECRET, WXTZ_WXPAY_LEGACY_MCHS_JSON: raw },
          }),
        (err: unknown) => typeof err === "object" && err !== null && (err as { code?: string }).code === ERROR_CODES.VALIDATION_ERROR,
      );
    }
    const okList = loadWxPayV3LegacyMerchantsFromEnv({ ...prodEnv, WXTZ_WXPAY_LEGACY_MCHS_JSON: complete });
    assert.equal(okList.length, 1);
    assert.equal(okList[0]?.mchId, "1900000111");
    assert.doesNotThrow(() =>
      createCloudMainHandler({
        wxCloud: makeMockWxCloud(new InMemoryDb()) as CloudBaseSdkLike,
        ports: createMockExternalPorts(),
        env: { ...prodEnv, WXTZ_ADMIN_JWT_SECRET: TEST_SECRET, WXTZ_WXPAY_LEGACY_MCHS_JSON: complete },
      }),
    );
  }
});

test("#21: Cloud adminSessionService widens prevTokenHash replay grace window so dropped refresh responses recover hours later", async () => {
  assert.ok(REFRESH_TOKEN_GRACE_MS >= 12 * HOUR_MS, `Expected REFRESH_TOKEN_GRACE_MS >= 12h, got ${REFRESH_TOKEN_GRACE_MS}`);
  const h = createHarness({ extra: { adminPasscode: "WxtzAdmin2026!" } });
  const dev = await h.admin("admin.issueDeviceSession", { deviceLabel: "win11-primary", deviceType: "win11_helper" }, h.now);
  const rt0 = dev.refreshToken as string;

  // First refresh rotates rt0 -> rt1, simulating dropped HTTP response
  const r1 = await h.callOk("admin.refreshSession", { deviceId: dev.deviceId, refreshToken: rt0 }, { nowUtcMs: h.now + HOUR_MS });
  assert.notEqual(r1.refreshToken, rt0);

  // Client replays rt0 2 hours later (well beyond old 5m window, within widened 24h grace window)
  const r2 = await h.callOk("admin.refreshSession", { deviceId: dev.deviceId, refreshToken: rt0 }, { nowUtcMs: h.now + 3 * HOUR_MS });
  assert.notEqual(r2.refreshToken, r1.refreshToken);

  // Once client uses the new r2.refreshToken, rt0 is immediately invalidated
  const r3 = await h.callOk("admin.refreshSession", { deviceId: dev.deviceId, refreshToken: r2.refreshToken }, { nowUtcMs: h.now + 4 * HOUR_MS });
  assert.notEqual(r3.refreshToken, r2.refreshToken);
  const oldReplay = await h.callErr("admin.refreshSession", { deviceId: dev.deviceId, refreshToken: rt0 }, { nowUtcMs: h.now + 4 * HOUR_MS + 1000 });
  assert.equal(oldReplay.code, ERROR_CODES.FORBIDDEN);
});
