import assert from "node:assert/strict";
import test from "node:test";
import {
  COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, MINUTE_MS,
  asAddressId, asPackageId, asUserId,
  type AddressDoc, type DispatchOfferDoc, type OrderPackageDoc, type RecruitFunnelDoc, type ShipmentDoc, type SystemConfigDoc, type UserDoc,
} from "@wxtz/shared";
import {
  InMemoryDb, countOccupiedDoudianShopSlots, createKuaidi100LogisticsPort, createMockExternalPorts,
  dispatchOfferId, dispatchPoolTick, evaluateWeaverPackageEligibility, handleKuaidi100Webhook, loadKuaidi100ConfigFromEnv,
  loginOrMergeUser, passPortfolioAndUnlockExamSample, passTrialPhotosToSampleInspect,
  recordPhysicalSampleInspection, recruitFunnelId, releaseMakingOrderVoluntarily, requestWeaverExit,
  runWeeklyGovernance, saveUserAddressNormalized, scheduleFunnelSampleShipment, setWeaverOrderAcceptance,
  shipmentId, signContractAndApproveWeaver, submitFunnelEntryStep1, syncWeaverDoudianAddressService,
  upsertSystemConfig,
} from "../index.ts";
import {
  autoSyncPendingWeaverAddresses,
  createAddressAutoSyncState,
} from "../../../workstation/src/engine/addressAutoSync.ts";
import { evaluateJsonAddressDeleteLocks } from "../../../workstation/src/jsonParsers.ts";
import { T0, createHarness, mkAddr, mkPkg, mkShipment, mkWeaver, patchDoc, putMany, seedCatalog, seedDoc } from "./_helpers.ts";

test("PR-09 #30: zero-attendance autonomy — resume clears pauseUntil even at consecutiveTimeouts=4, offerWindowMs steps down (60/30/15m), 10 voluntary releases never deduct creditScore", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });

  const w4 = mkWeaver("usr_pr09_to4", {
    weaverNo: "ZJ26901",
    pool: "mp",
    acceptingOrders: false,
    pauseUntil: T0 + 3 * DAY_MS,
    consecutiveTimeouts: 4,
    creditScore: 65,
    dailyCapacityMin: 480,
  });
  const w2 = mkWeaver("usr_pr09_to2", {
    weaverNo: "ZJ26902",
    pool: "mp",
    acceptingOrders: true,
    consecutiveTimeouts: 2,
    creditScore: 100,
    dailyCapacityMin: 480,
  });
  const w1 = mkWeaver("usr_pr09_to1", {
    weaverNo: "ZJ26903",
    pool: "mp",
    acceptingOrders: true,
    consecutiveTimeouts: 1,
    creditScore: 100,
    dailyCapacityMin: 480,
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w4],
    [COLLECTIONS.USERS, w2],
    [COLLECTIONS.USERS, w1],
  ]);

  // 1) Weaver with consecutiveTimeouts=4 & self-set pauseUntil resumes immediately
  const resumed = await setWeaverOrderAcceptance(h.db, {
    weaverId: w4._id,
    acceptingOrders: true,
    nowUtcMs: T0 + 1000,
  });
  assert.equal(resumed.acceptingOrders, true);
  assert.equal(resumed.pauseUntil, undefined, "Resuming orders must immediately clear self-set pauseUntil even when consecutiveTimeouts >= 3");

  // 2) offerWindowMs steps down: 4 timeouts -> 15m, 2 timeouts -> 30m, 1 timeout -> 60m
  const runSingleOfferCheck = async (weaverId: string, expectedMin: number, suffix: string) => {
    const db = new InMemoryDb();
    await seedCatalog(db, { now: T0 });
    const w = await h.db.get<UserDoc>(COLLECTIONS.USERS, asUserId(weaverId));
    assert.ok(w);
    await db.insert(COLLECTIONS.USERS, w);
    const pkgId = `pkg_pr09_win_${suffix}`;
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgId, {
      channel: "mp_wechat",
      status: "waiting_dispatch",
      attemptCount: 0,
      dispatchableAt: T0,
      totalMin: 60,
    }));
    const tick = await dispatchPoolTick(db, { nowUtcMs: T0 + 2000 });
    assert.equal(tick.dispatchedCount, 1);
    const off = await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(pkgId, 1));
    assert.ok(off, `Offer must exist for ${suffix}`);
    assert.equal(off.expireAt - off.offeredAt, expectedMin * MINUTE_MS, `Expected ${expectedMin}m offerWindowMs for consecutiveTimeouts=${w.consecutiveTimeouts}`);
  };
  await runSingleOfferCheck(w4._id, 15, "to4");
  await runSingleOfferCheck(w2._id, 30, "to2");
  await runSingleOfferCheck(w1._id, 60, "to1");

  // 3) 10 consecutive voluntary releases after >12h never deduct creditScore or drop weaver out of pool
  const dbRel = new InMemoryDb();
  await seedCatalog(dbRel, { now: T0 });
  await dbRel.insert(COLLECTIONS.USERS, { ...resumed, creditScore: 65 });
  for (let i = 1; i <= 10; i++) {
    const pid = `pkg_pr09_rel_${i}`;
    await seedDoc(dbRel, COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, {
      channel: "mp_wechat",
      status: "making",
      assignedWeaverId: resumed._id,
      queueSeq: 1,
      acceptedAt: T0 - 20 * HOUR_MS,
      dispatchableAt: T0 - 20 * HOUR_MS,
    }));
    const rel = await releaseMakingOrderVoluntarily(dbRel, {
      packageId: pid,
      weaverId: resumed._id,
      cancelFreeHours: 12,
      nowUtcMs: T0 + i * 1000,
    });
    assert.equal(rel.penaltyApplied, 0, `Release #${i} after >12h must apply 0 penalty`);
  }
  const after10 = await dbRel.get<UserDoc>(COLLECTIONS.USERS, resumed._id);
  assert.equal(after10?.creditScore, 65, "10 voluntary releases after >12h must not deduct creditScore");
  const elig = evaluateWeaverPackageEligibility(after10!, { channel: "mp_wechat" }, { nowUtcMs: T0 + 20_000 });
  assert.equal(elig.eligible, true, "Weaver must remain dispatch-eligible after 10 voluntary releases");
});

test("PR-09 #31 & #46: live capacity recruit gate routes 0-order / short-rest-saturated applicants to wait_capacity and protects recruitGate with system_cron", async () => {
  // 1) Fresh 0-order DB (uninitialized recruitGate): trial/sample approval -> wait_capacity
  const dbFresh = new InMemoryDb();
  const { user: uFresh } = await loginOrMergeUser(dbFresh, { app: "mp-weaver", openid: "oid_pr09_fresh", phone: "13900009001", nowUtcMs: T0 });
  await submitFunnelEntryStep1(dbFresh, {
    userId: uFresh._id, province: "浙江省", city: "杭州市", activeRecruitRegions: ["jzh"],
    quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"], nowUtcMs: T0,
  });
  await passPortfolioAndUnlockExamSample(dbFresh, { userId: uFresh._id, nowUtcMs: T0 + 100 });
  await passTrialPhotosToSampleInspect(dbFresh, uFresh._id, T0 + 200);
  const freshRes = await recordPhysicalSampleInspection(dbFresh, {
    userId: uFresh._id, trackingNo: "YT900001", passed: true, nowUtcMs: T0 + 300,
  });
  assert.equal(freshRes.stage, "wait_capacity", "0-order fresh DB must route priority applicant to wait_capacity instead of pending_contract");

  // 2) runWeeklyGovernance on 0-order DB closes gate & writes recruitGate as system_cron; admin direct write is FORBIDDEN
  const coldGov = await runWeeklyGovernance(dbFresh, T0 + 500);
  assert.equal(coldGov.recommendOpenRecruitment, false, "0-order fresh DB must set recommendOpenRecruitment=false");
  const gateDoc = await dbFresh.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "recruitGate");
  assert.equal(gateDoc?.updatedBy, "system_cron", "runWeeklyGovernance must write recruitGate with updatedBy='system_cron'");
  await assert.rejects(
    () => upsertSystemConfig(dbFresh, "recruitGate", { recommendOpenRecruitment: true }, "usr_admin_1", T0 + 600),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.FORBIDDEN,
    "Non-system_cron write to recruitGate must be rejected with FORBIDDEN",
  );

  // 3) Live ratio includes short-rest weavers: 1 active + 1 short-rest (paused 5d ago) + 20 recent 4-week pkgs => avg 2.5 < 4 => wait_capacity even if cached recruitGate was stale true
  const dbRatio = new InMemoryDb();
  const wActive = mkWeaver("usr_pr09_act", { weaverNo: "ZJ26911", acceptingOrders: true, updatedAt: T0 });
  const wShortRest = mkWeaver("usr_pr09_rest", { weaverNo: "ZJ26912", acceptingOrders: false, updatedAt: T0 - 5 * DAY_MS });
  await putMany(dbRatio, [
    [COLLECTIONS.USERS, wActive],
    [COLLECTIONS.USERS, wShortRest],
    [COLLECTIONS.CONFIG, { _id: "recruitGate", recommendOpenRecruitment: true, value: { recommendOpenRecruitment: true, minWeeklyOrdersPerWeaver: 4 }, updatedBy: "system_cron", updatedAt: T0 - DAY_MS }],
  ]);
  const settledEntries = [];
  for (let i = 0; i < 20; i++) {
    const pid = `pkg_pr09_4w_${i}`;
    settledEntries.push(
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, {
        assignedWeaverId: wActive._id, status: "settled", shippedAt: T0 - 3 * DAY_MS, updatedAt: T0 - 3 * DAY_MS,
      })] as const,
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { status: "signed", pickedUpAt: T0 - 4 * DAY_MS, updatedAt: T0 - 3 * DAY_MS })] as const,
    );
  }
  await putMany(dbRatio, settledEntries);
  const { user: uRatio } = await loginOrMergeUser(dbRatio, { app: "mp-weaver", openid: "oid_pr09_ratio", phone: "13900009002", nowUtcMs: T0 });
  await submitFunnelEntryStep1(dbRatio, {
    userId: uRatio._id, province: "浙江省", city: "杭州市", activeRecruitRegions: ["jzh"],
    quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"], nowUtcMs: T0,
  });
  await passPortfolioAndUnlockExamSample(dbRatio, { userId: uRatio._id, nowUtcMs: T0 + 100 });
  await passTrialPhotosToSampleInspect(dbRatio, uRatio._id, T0 + 200);
  const ratioRes = await recordPhysicalSampleInspection(dbRatio, {
    userId: uRatio._id, trackingNo: "YT900002", passed: true, nowUtcMs: T0 + 300,
  });
  assert.equal(ratioRes.stage, "wait_capacity", "Short-rest weaver must count in live ratio denominator (20/2/4=2.5 < 4 => wait_capacity)");

  // 4) Once resting weaver is long-dormant (>=30d), live ratio is 20/1/4=5 >= 4 => pending_contract
  await dbRatio.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wShortRest._id, () => true, (u) => ({ ...u, updatedAt: T0 - 45 * DAY_MS }));
  const { user: uOpen } = await loginOrMergeUser(dbRatio, { app: "mp-weaver", openid: "oid_pr09_open", phone: "13900009003", nowUtcMs: T0 });
  await submitFunnelEntryStep1(dbRatio, {
    userId: uOpen._id, province: "浙江省", city: "杭州市", activeRecruitRegions: ["jzh"],
    quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"], nowUtcMs: T0,
  });
  await passPortfolioAndUnlockExamSample(dbRatio, { userId: uOpen._id, nowUtcMs: T0 + 100 });
  await passTrialPhotosToSampleInspect(dbRatio, uOpen._id, T0 + 200);
  const openRes = await recordPhysicalSampleInspection(dbRatio, {
    userId: uOpen._id, trackingNo: "YT900003", passed: true, nowUtcMs: T0 + 300,
  });
  assert.equal(openRes.stage, "pending_contract", "Sufficient live demand (5 >= 4 orders/week/weaver) must admit priority applicant to pending_contract");
});

test("PR-09 #17: 495 D1 slot cap, sole_prop <30d rest protection, un-deleted cold_evicted/retired slot counting, pool->mp on cold_evicted, and workstation 0-match auto-delete + alert dedup", async () => {
  // 1) 495 cap + sole_prop <30d rest protection
  const dbSlots = new InMemoryDb();
  for (let i = 1; i <= 494; i++) {
    await dbSlots.insert(COLLECTIONS.USERS, mkWeaver(`usr_slot_${i}`, {
      phone: `137${String(i).padStart(8, "0")}`,
      weaverNo: `ZJ26${String(100 + i)}`,
      pool: "live",
      doudianShopId: "D1",
      doudianAddrSyncState: "synced",
      acceptingOrders: true,
      updatedAt: T0,
    }));
  }
  // 495th weaver is resting for 10 days (<30d) during sole_prop
  const wShortPause = mkWeaver("usr_slot_pause10", {
    phone: "13799990495",
    weaverNo: "ZJ26995",
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    acceptingOrders: false,
    updatedAt: T0 - 10 * DAY_MS,
  });
  await dbSlots.insert(COLLECTIONS.USERS, wShortPause);
  await dbSlots.insert(COLLECTIONS.USERS, mkWeaver("usr_slot_new1", {
    phone: "13799990496",
    funnelStage: "pending_contract",
    pool: undefined,
    doudianShopId: undefined,
    doudianAddrSyncState: undefined,
    weaverNo: undefined,
    defaultSendAddrId: asAddressId("addr_slot_new1"),
  }));
  await dbSlots.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_slot_new1", asUserId("usr_slot_new1"), "weaver_send"));
  await dbSlots.insert(COLLECTIONS.RECRUIT_FUNNEL, {
    _id: recruitFunnelId("usr_slot_new1"), userId: asUserId("usr_slot_new1"), stage: "pending_contract",
    regionCheckPassed: true, quizAttempts: 1, portfolioAttempts: 1, trialAttempts: 1, sampleAttempts: 1,
    sampleShippingMode: "auto_pickup", version: 1, updatedAt: T0,
  });

  const signed1 = await signContractAndApproveWeaver(dbSlots, { userId: "usr_slot_new1", nowUtcMs: T0 + 1000 });
  assert.equal(signed1.pool, "mp", "At 495 slots in sole_prop with only a <30d resting weaver, new weaver must enter mp pool");
  const pauseCheck = await dbSlots.get<UserDoc>(COLLECTIONS.USERS, wShortPause._id);
  assert.equal(pauseCheck?.pool, "live", "sole_prop must NEVER auto-evict a weaver resting <30 days");
  assert.equal(pauseCheck?.doudianAddrSyncState, "synced");

  // 2) syncWeaverDoudianAddressService -> cold_evicted switches pool to "mp", still counts in occupied slots until markAddressDeleted: true
  const dbCount = new InMemoryDb();
  const wLive = mkWeaver("usr_cnt_live", { weaverNo: "ZJ26801", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", defaultSendAddrId: asAddressId("addr_cnt_live") });
  const wExit = mkWeaver("usr_cnt_exit", { weaverNo: "ZJ26802", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", defaultSendAddrId: asAddressId("addr_cnt_exit") });
  await putMany(dbCount, [
    [COLLECTIONS.USERS, wLive],
    [COLLECTIONS.USERS, wExit],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_cnt_live", wLive._id, "weaver_send")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_cnt_exit", wExit._id, "weaver_send")],
  ]);
  assert.equal(await countOccupiedDoudianShopSlots(dbCount, "D1"), 2);

  const evicted = await syncWeaverDoudianAddressService(dbCount, { userId: wLive._id, state: "cold_evicted", now: T0 + 100 });
  assert.equal(evicted.pool, "mp", "Transitioning to cold_evicted must switch pool back to 'mp'");
  assert.equal(evicted.doudianAddressDeletedAt, undefined);
  assert.equal(await countOccupiedDoudianShopSlots(dbCount, "D1"), 2, "Un-deleted cold_evicted weaver must still count toward occupied D1 slots");

  await requestWeaverExit(dbCount, { weaverId: wExit._id, nowUtcMs: T0 + 200 });
  assert.equal(await countOccupiedDoudianShopSlots(dbCount, "D1"), 2, "Un-deleted retired weaver must still count toward occupied D1 slots");

  await syncWeaverDoudianAddressService(dbCount, { userId: wLive._id, state: "cold_evicted", markAddressDeleted: true, now: T0 + 300 });
  assert.equal(await countOccupiedDoudianShopSlots(dbCount, "D1"), 1, "Marking cold_evicted address deleted must decrement occupied D1 slots");

  await syncWeaverDoudianAddressService(dbCount, { userId: wExit._id, state: "retired", markAddressDeleted: true, now: T0 + 400 });
  assert.equal(await countOccupiedDoudianShopSlots(dbCount, "D1"), 0, "Marking retired address deleted must decrement occupied D1 slots to 0");

  // 3) Workstation jsonParsers + addressAutoSync: complete book 0 matches -> alreadyDeleted -> markAddressDeleted:true; incomplete book fail-closed; blocked-delete alert dedup & anti-starvation
  const completeBook0 = {
    addAddressBlockedToday: false,
    normalAddressCount: 1,
    normalAddressCountKnown: true,
    addresses: [{
      id: "addr_other", userName: "D1-ZJ26999-他人", weaverNo: "ZJ26999", mobile: "13800138999",
      province: "浙江省", city: "杭州市", district: "西湖区", detail: "1号",
      isDefaultReturn: false, isSendDefault: false, afterSaleNote: "", canDeleteByPlatform: true,
    }],
  };
  const lockComplete0 = evaluateJsonAddressDeleteLocks({ targetWeaverNo: "ZJ26801", inFlightPackageCount: 0, book: completeBook0 });
  assert.equal(lockComplete0.safeToDelete, false);
  assert.equal(lockComplete0.alreadyDeleted, true, "Complete address book with 0 matches must confirm alreadyDeleted=true");

  const incompleteBook0 = { ...completeBook0, normalAddressCount: 5, normalAddressCountKnown: true };
  const lockIncomplete0 = evaluateJsonAddressDeleteLocks({ targetWeaverNo: "ZJ26801", inFlightPackageCount: 0, book: incompleteBook0 });
  assert.equal(lockIncomplete0.alreadyDeleted, false, "Incomplete address book must stay fail-closed (alreadyDeleted=false)");

  const syncCalls: Array<Record<string, unknown>> = [];
  const alerts: Array<{ title: string; detail: string; weaverId: string }> = [];
  const state = createAddressAutoSyncState();
  const blockedTodos = Array.from({ length: 12 }, (_, idx) => ({
    userId: `usr_blk_${idx + 1}`,
    weaverNo: `ZJ265${String(idx + 1).padStart(2, "0")}`,
    doudianAddrSyncState: "cold_evicted",
  }));
  const deletionTodos = [
    ...blockedTodos,
    { userId: "usr_gone_0", weaverNo: "ZJ26801", doudianAddrSyncState: "cold_evicted" },
  ];
  const cloud = {
    async invoke(action: string, payload: Record<string, unknown>) {
      if (action === "admin.getCopilotStateSnapshot") {
        return { addressTodos: [], addressDeletionTodos: deletionTodos };
      }
      if (action === "admin.syncWeaverDoudianAddress") {
        syncCalls.push(payload);
        return { ok: true };
      }
      return {};
    },
  };
  const prepare = async (action: { kind: string; weaverId?: string; weaverNo?: string }) => {
    if (action.kind === "verify_delete_3locks" && action.weaverId === "usr_gone_0") {
      return {
        driver: "ego_cdp" as const,
        safeToDelete: lockComplete0.safeToDelete,
        locks: lockComplete0.locks,
        blockReason: lockComplete0.locks.find((l) => !l.passed)?.detail,
      };
    }
    return {
      driver: "ego_cdp" as const,
      safeToDelete: false,
      blockReason: "⛔ 仍有 1 笔在途抖店包裹，严禁删址",
    };
  };

  // Run 1: hits blocked items at head (alerts once per blocked item)
  const r1 = await autoSyncPendingWeaverAddresses({
    cloud: cloud as never, now: T0, channelDriver: "ego_cdp", state,
    prepare: prepare as never,
    onAlert: (title, detail, weaverId) => alerts.push({ title, detail, weaverId }),
  });
  const alertsAfterR1 = alerts.length;
  // Run 2 (5 minutes later): already-blocked items must NOT spam duplicate alerts AND usr_gone_0 must NOT be starved!
  const r2 = await autoSyncPendingWeaverAddresses({
    cloud: cloud as never, now: T0 + 5 * MINUTE_MS, channelDriver: "ego_cdp", state,
    prepare: prepare as never,
    onAlert: (title, detail, weaverId) => alerts.push({ title, detail, weaverId }),
  });
  assert.equal(r1.deleted + r2.deleted, 1, "Complete-book 0-match cold_evicted weaver must auto-submit markAddressDeleted without starvation");
  assert.deepEqual(syncCalls, [{ userId: "usr_gone_0", state: "cold_evicted", markAddressDeleted: true }]);
  const duplicateBlockedAlerts = alerts.filter((a) => a.weaverId === "usr_blk_1");
  assert.equal(duplicateBlockedAlerts.length, 1, `Blocked-delete alert for usr_blk_1 must be deduplicated across ticks (r1 alerts=${alertsAfterR1}, total=${alerts.length})`);

  // 4) Regression: missing/empty weaverNo must NEVER fall back to userId and falsely markAddressDeleted
  const emptySyncCalls: Array<Record<string, unknown>> = [];
  const emptyAlerts: Array<{ title: string; detail: string; weaverId: string }> = [];
  const emptyState = createAddressAutoSyncState();
  const emptyCloud = {
    async invoke(action: string, payload: Record<string, unknown>) {
      if (action === "admin.getCopilotStateSnapshot") {
        return {
          addressTodos: [],
          addressDeletionTodos: [
            { userId: "usr_empty_wno", weaverNo: "", doudianAddrSyncState: "cold_evicted" },
            { userId: "usr_ws_wno", weaverNo: "   ", doudianAddrSyncState: "retired" },
          ],
        };
      }
      if (action === "admin.syncWeaverDoudianAddress") {
        emptySyncCalls.push(payload);
        return { ok: true };
      }
      return {};
    },
  };
  let emptyPrepareCalls = 0;
  const emptyPrepare = async (action: { kind: string; weaverNo?: string }) => {
    emptyPrepareCalls++;
    const check = evaluateJsonAddressDeleteLocks({
      targetWeaverNo: action.weaverNo ?? "",
      inFlightPackageCount: 0,
      book: completeBook0,
    });
    return { driver: "ego_cdp" as const, safeToDelete: check.safeToDelete, locks: check.locks };
  };
  const rEmpty1 = await autoSyncPendingWeaverAddresses({
    cloud: emptyCloud as never, now: T0, channelDriver: "ego_cdp", state: emptyState,
    prepare: emptyPrepare as never,
    onAlert: (title, detail, weaverId) => emptyAlerts.push({ title, detail, weaverId }),
  });
  const rEmpty2 = await autoSyncPendingWeaverAddresses({
    cloud: emptyCloud as never, now: T0 + 5 * MINUTE_MS, channelDriver: "ego_cdp", state: emptyState,
    prepare: emptyPrepare as never,
    onAlert: (title, detail, weaverId) => emptyAlerts.push({ title, detail, weaverId }),
  });
  assert.equal(emptyPrepareCalls, 0, "Empty weaverNo deletion todo must fail closed before calling prepare");
  assert.equal(emptySyncCalls.length, 0, "Empty weaverNo deletion todo must NEVER invoke markAddressDeleted");
  assert.equal(rEmpty1.deleted + rEmpty2.deleted, 0);
  assert.equal(rEmpty1.failed, 2);
  assert.equal(emptyAlerts.length, 2, "Empty weaverNo blocked-delete alerts must be deduplicated across ticks");
});

test("PR-09 #40: trial sample sender_cod restricts to 3 zero-fee carriers (rejects shunfeng) & callbackUrl > 200 UTF-8 bytes fails closed", async () => {
  // 1) Callback URL UTF-8 byte length validation (>200 bytes throws, ==200 bytes succeeds)
  const baseUrl = "https://api.wxtz.example/hook/";
  const exact200 = `${baseUrl}${"a".repeat(200 - Buffer.byteLength(baseUrl, "utf8"))}`;
  const over200Ascii = `${exact200}x`;
  // Multi-byte UTF-8: 60 CJK chars = 180 bytes + 30 ASCII bytes = 210 bytes (>200 bytes even though .length === 90)
  const over200Utf8 = `${baseUrl}${"中".repeat(60)}`;
  assert.equal(Buffer.byteLength(exact200, "utf8"), 200);
  assert.ok(over200Utf8.length < 200 && Buffer.byteLength(over200Utf8, "utf8") > 200);

  const okCfg = loadKuaidi100ConfigFromEnv({
    WXTZ_KD100_KEY: "k1", WXTZ_KD100_SECRET: "s1", WXTZ_KD100_CALLBACK_URL: exact200, WXTZ_KD100_SALT: "salt1",
  });
  assert.equal(okCfg?.callbackUrl, exact200);

  for (const badUrl of [over200Ascii, over200Utf8]) {
    assert.throws(
      () => loadKuaidi100ConfigFromEnv({
        WXTZ_KD100_KEY: "k1", WXTZ_KD100_SECRET: "s1", WXTZ_KD100_CALLBACK_URL: badUrl, WXTZ_KD100_SALT: "salt1",
      }),
      (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.VALIDATION_ERROR,
      "loadKuaidi100ConfigFromEnv must reject callbackUrl > 200 UTF-8 bytes",
    );
    assert.throws(
      () => createKuaidi100LogisticsPort({ key: "k1", secret: "s1", callbackUrl: badUrl, webhookSalt: "salt1" }),
      (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.VALIDATION_ERROR,
      "createKuaidi100LogisticsPort must reject callbackUrl > 200 UTF-8 bytes",
    );
  }

  // 2) Kuaidi100 cOrder (sender_cod) rejects shunfeng & allows yuantong/jd/debangkuaidi
  let fetchCount = 0;
  let lastCarrierSent = "";
  const kdPort = createKuaidi100LogisticsPort(
    { key: "k1", secret: "s1", callbackUrl: "https://api.wxtz.example/hook", webhookSalt: "salt1", defaultCarrierCode: "zhongtong" },
    {
      fetchImpl: async (_url, init) => {
        fetchCount++;
        const param = JSON.parse(new URLSearchParams(String(init?.body ?? "")).get("param") ?? "{}") as { kuaidicom?: string };
        lastCarrierSent = param.kuaidicom ?? "";
        return new Response(JSON.stringify({ result: true, returnCode: "200", data: { taskId: `T_${fetchCount}`, kuaidicom: lastCarrierSent } }), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      },
    },
  );
  const sender = mkAddr("addr_pr09_s", asUserId("usr_pr09_s"), "weaver_send");
  const receiver = mkAddr("addr_pr09_r", asUserId("usr_pr09_r"), "buyer_recv");

  await assert.rejects(
    () => kdPort.scheduleDoorstepPickup({ packageId: "smp_1", sender, receiver, privacyWaybill: false, billingMode: "sender_cod", carrierCode: "shunfeng" }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.VALIDATION_ERROR,
    "sender_cod must reject unsupported carrier shunfeng",
  );
  assert.equal(fetchCount, 0, "Rejected carrier must fail closed before calling Kuaidi100 HTTP endpoint");

  // Defaulting safely to zero-fee allowlist when defaultCarrierCode is not in allowlist
  await kdPort.scheduleDoorstepPickup({ packageId: "smp_2", sender, receiver, privacyWaybill: false, billingMode: "sender_cod" });
  assert.equal(lastCarrierSent, "yuantong", "sender_cod without explicit carrier must default safely to zero-fee allowlist (yuantong)");
  for (const okCarrier of ["yuantong", "jd", "debangkuaidi"] as const) {
    await kdPort.scheduleDoorstepPickup({ packageId: `smp_${okCarrier}`, sender, receiver, privacyWaybill: false, billingMode: "sender_cod", carrierCode: okCarrier });
    assert.equal(lastCarrierSent, okCarrier);
  }

  // 3) funnel.scheduleFunnelSampleShipment rejects shunfeng and defaults to allowlist
  const dbFunnel = new InMemoryDb();
  const ports = createMockExternalPorts();
  const { user: uSmp } = await loginOrMergeUser(dbFunnel, { app: "mp-weaver", openid: "oid_pr09_smp", phone: "13900009040", nowUtcMs: T0 });
  await submitFunnelEntryStep1(dbFunnel, {
    userId: uSmp._id, province: "浙江省", city: "杭州市", activeRecruitRegions: ["jzh"],
    quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"], nowUtcMs: T0,
  });
  await passPortfolioAndUnlockExamSample(dbFunnel, { userId: uSmp._id, nowUtcMs: T0 + 100 });
  await passTrialPhotosToSampleInspect(dbFunnel, uSmp._id, T0 + 200);
  await assert.rejects(
    () => scheduleFunnelSampleShipment(dbFunnel, ports.logistics, {
      userId: uSmp._id, mode: "auto_pickup", senderAddress: sender, receiverAddress: receiver,
      carrierCode: "shunfeng" as never, nowUtcMs: T0 + 300,
    }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.VALIDATION_ERROR,
    "scheduleFunnelSampleShipment must reject shunfeng",
  );
  await scheduleFunnelSampleShipment(dbFunnel, ports.logistics, {
    userId: uSmp._id, mode: "auto_pickup", senderAddress: sender, receiverAddress: receiver, nowUtcMs: T0 + 400,
  });
  const booked = ports.logs.pickups.at(-1) as { billingMode?: string; carrierCode?: string } | undefined;
  assert.equal(booked?.billingMode, "sender_cod");
  assert.equal(booked?.carrierCode, "yuantong", "scheduleFunnelSampleShipment must pass zero-fee allowlist carrier");
});

test("PR-08b: funnel sample logistics webhooks enforce stage/idempotency/stale-task/pickedUp/received guards, isolate formal shipments, and allow legal re-ship/re-book", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const { user: u1 } = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_pr08b_1", phone: "13900008801", nowUtcMs: T0 });
  const { user: u2 } = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_pr08b_2", phone: "13900008802", nowUtcMs: T0 });
  const f1Id = recruitFunnelId(u1._id);
  const f2Id = recruitFunnelId(u2._id);
  const sender1 = (await saveUserAddressNormalized(db, {
    ownerUserId: u1._id, type: "weaver_send", contactName: "林一", contactPhone: "13900008801",
    province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路101号2幢", nowUtcMs: T0,
  })).address;
  const buyerAddr1 = (await saveUserAddressNormalized(db, {
    ownerUserId: u1._id, type: "buyer_recv", contactName: "林一收", contactPhone: "13900008801",
    province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路102号", nowUtcMs: T0,
  })).address;
  const receiver = mkAddr("addr_pr08b_wh", asUserId("usr_admin"), "buyer_recv");

  await assert.rejects(
    () => saveUserAddressNormalized(db, {
      ownerUserId: u2._id, type: "weaver_send", addressId: sender1._id, contactName: "越权改", contactPhone: "13900008802",
      province: "浙江省", city: "杭州市", district: "西湖区", detail: "恶意覆盖地址123号", nowUtcMs: T0 + 10,
    }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.FORBIDDEN,
  );
  await assert.rejects(
    () => saveUserAddressNormalized(db, {
      ownerUserId: u1._id, type: "weaver_send", addressId: buyerAddr1._id, contactName: "跨类型", contactPhone: "13900008801",
      province: "浙江省", city: "杭州市", district: "西湖区", detail: "跨类型覆盖地址123号", nowUtcMs: T0 + 20,
    }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.FORBIDDEN,
  );
  assert.equal((await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, sender1._id))?.detail, "文三路101号2幢");

  for (const uid of [u1._id, u2._id]) {
    await submitFunnelEntryStep1(db, {
      userId: uid, province: "浙江省", city: "杭州市", activeRecruitRegions: ["jzh"],
      quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"], nowUtcMs: T0 + 100,
    });
    await passPortfolioAndUnlockExamSample(db, { userId: uid, nowUtcMs: T0 + 200 });
    await passTrialPhotosToSampleInspect(db, uid, T0 + 300);
  }

  let seq = 0;
  let omitNextTrack = false;
  ports.logistics.scheduleDoorstepPickup = async () => {
    seq++;
    const trackingNo = omitNextTrack ? undefined : `YT_SMP_00${seq}`;
    omitNextTrack = false;
    return { taskId: `KD_SMP_T${seq}`, orderId: `KD_SMP_O${seq}`, carrierCode: "yuantong", trackingNo, pickupCode: `800${seq}` };
  };
  const b1 = await scheduleFunnelSampleShipment(db, ports.logistics, {
    userId: u1._id, mode: "auto_pickup", senderAddress: sender1, receiverAddress: receiver, pickupWindow: "今天 14:00-16:00", nowUtcMs: T0 + 400,
  });
  assert.equal(b1.taskId, "KD_SMP_T1");

  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr08b_iso", { channel: "mp_wechat", status: "ready_to_ship", assignedWeaverId: u2._id })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr08b_iso", { status: "pickup_scheduled", kuaidi100TaskId: "KD_FORMAL_T1", kuaidi100OrderId: "KD_FORMAL_O1", trackingNo: "YT_SMP_001" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr08b_void", { channel: "mp_wechat", status: "manual_hold", assignedWeaverId: u2._id })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr08b_void", { status: "cancelled", kuaidi100TaskId: "KD_FORMAL_OTHER", voidedTrackingNos: ["YT_SMP_001"] })],
  ]);
  await assert.rejects(
    () => handleKuaidi100Webhook(db, { packageId: "pkg_missing_999", taskId: "KD_SMP_T1", orderId: "KD_SMP_O1", state: "cancelled", nowUtcMs: T0 + 450 }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.NOT_FOUND,
  );
  await assert.rejects(
    () => handleKuaidi100Webhook(db, { thirdOrderId: "pkg_missing_888_r0", taskId: "KD_SMP_T1", orderId: "KD_SMP_O1", state: "cancelled", nowUtcMs: T0 + 460 }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.NOT_FOUND,
  );

  const smpMetaNoThird = await handleKuaidi100Webhook(db, {
    taskId: "KD_SMP_T1", orderId: "KD_SMP_O1", state: "in_progress", trackingNo: "YT_SMP_001", nowUtcMs: T0 + 470,
  });
  assert.equal(smpMetaNoThird.scene, "funnel_sample", "sample webhook without thirdOrderId must match funnel taskId before formal trackingNo/voidedTrackingNos");
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr08b_iso")))?.status, "pickup_scheduled");
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr08b_void")))?.status, "cancelled");

  const lostIgnored = await handleKuaidi100Webhook(db, {
    thirdOrderId: `${f1Id}_sample`, taskId: "KD_SMP_T1", orderId: "KD_SMP_O1", state: "lost", trackingNo: "YT_LOST_BOGUS", nowUtcMs: T0 + 480,
  });
  assert.equal(lostIgnored.handled, false);
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))?.sampleTrackingNo, "YT_SMP_001");

  omitNextTrack = true;
  const b2 = await scheduleFunnelSampleShipment(db, ports.logistics, {
    userId: u1._id, mode: "auto_pickup", senderAddress: sender1, receiverAddress: receiver, pickupWindow: "明天 10:00-12:00", nowUtcMs: T0 + 500,
  });
  assert.equal(b2.taskId, "KD_SMP_T2");
  const f1AtT2 = (await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))!;
  assert.equal(f1AtT2.sampleTrackingNo, undefined, "rescheduling to a new task without immediate trackingNo must not carry over old voided trackingNo");

  for (const stalePayload of [
    { thirdOrderId: `${f1Id}_sample`, taskId: "KD_SMP_T1", orderId: "KD_SMP_O1", state: "cancelled" },
    { thirdOrderId: `${f1Id}_sample_r1`, taskId: "KD_SMP_T2", orderId: "KD_SMP_O_STALE", state: "cancelled" },
    { thirdOrderId: `${f2Id}_sample`, taskId: "KD_SMP_T2", orderId: "KD_SMP_O2", state: "cancelled" },
    { thirdOrderId: `${f1Id}_sample_r1`, state: "cancelled" },
  ]) {
    const res = await handleKuaidi100Webhook(db, { ...stalePayload, nowUtcMs: T0 + 550 });
    assert.equal(res.handled, false, `expected stale ignored for ${JSON.stringify(stalePayload)}`);
  }
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))?.samplePickupTaskId, "KD_SMP_T2");
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))?.version, f1AtT2.version);

  const validCancel = await handleKuaidi100Webhook(db, {
    thirdOrderId: `${f1Id}_sample_r1`, taskId: "KD_SMP_T2", orderId: "KD_SMP_O2", state: "cancelled", nowUtcMs: T0 + 600,
  });
  assert.equal(validCancel.handled, true);
  assert.equal(validCancel.shipmentStatus, "cancelled");
  const f1Cleared = (await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))!;
  assert.equal(f1Cleared.stage, "sample_inspect");
  assert.equal(f1Cleared.samplePickupTaskId, undefined);
  assert.equal(f1Cleared.samplePickupOrderId, undefined);
  assert.equal(f1Cleared.sampleShippedAt, undefined);
  const dupCancel = await handleKuaidi100Webhook(db, {
    thirdOrderId: `${f1Id}_sample_r1`, taskId: "KD_SMP_T2", orderId: "KD_SMP_O2", state: "cancelled", nowUtcMs: T0 + 620,
  });
  assert.equal(dupCancel.handled, false);
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))?.version, f1Cleared.version);

  const b3 = await scheduleFunnelSampleShipment(db, ports.logistics, {
    userId: u1._id, mode: "auto_pickup", senderAddress: sender1, receiverAddress: receiver, pickupWindow: "明天 10:00-12:00", nowUtcMs: T0 + 700,
  });
  assert.equal(b3.taskId, "KD_SMP_T3");
  const firstPick = await handleKuaidi100Webhook(db, {
    thirdOrderId: `${f1Id}_sample`, taskId: "KD_SMP_T3", orderId: "KD_SMP_O3", state: "picked_up", trackingNo: "YT_SMP_003", nowUtcMs: T0 + 750,
  });
  assert.equal(firstPick.handled, true, "first picked_up must record samplePickedUpAt even when booking returned trackingNo");
  assert.equal(firstPick.shipmentStatus, "in_transit");
  const f1Picked = (await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))!;
  assert.equal(f1Picked.samplePickedUpAt, T0 + 750);

  const dupPick = await handleKuaidi100Webhook(db, {
    thirdOrderId: `${f1Id}_sample`, taskId: "KD_SMP_T3", orderId: "KD_SMP_O3", state: "picked_up", trackingNo: "YT_SMP_003", nowUtcMs: T0 + 760,
  });
  assert.equal(dupPick.handled, false);
  assert.equal(dupPick.shipmentStatus, "in_transit");
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))?.version, f1Picked.version);

  const lateCancelAfterPick = await handleKuaidi100Webhook(db, {
    thirdOrderId: `${f1Id}_sample`, taskId: "KD_SMP_T3", orderId: "KD_SMP_O3", state: "pickup_failed", nowUtcMs: T0 + 780,
  });
  assert.equal(lateCancelAfterPick.handled, false, "late pickup_failed after picked_up must not wipe active in-transit booking");
  assert.equal(lateCancelAfterPick.shipmentStatus, "in_transit");
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))?.samplePickupTaskId, "KD_SMP_T3");

  const formalRes = await handleKuaidi100Webhook(db, {
    packageId: "pkg_pr08b_iso", taskId: "KD_FORMAL_T1", orderId: "KD_FORMAL_O1", state: "picked_up", trackingNo: "YT_FORMAL_REAL", nowUtcMs: T0 + 790,
  });
  assert.equal(formalRes.packageStatus, "shipped");
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))?.version, f1Picked.version);

  const signedRes = await handleKuaidi100Webhook(db, {
    thirdOrderId: `${f1Id}_sample`, taskId: "KD_SMP_T3", orderId: "KD_SMP_O3", state: "signed", trackingNo: "YT_SMP_003", nowUtcMs: T0 + 800,
  });
  assert.equal(signedRes.handled, true);
  assert.equal(signedRes.shipmentStatus, "signed");
  const f1Signed = (await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))!;
  assert.equal(f1Signed.stage, "sample_inspect", "signed webhook must never jump stage out of sample_inspect");
  assert.equal(f1Signed.sampleReceivedAt, T0 + 800);
  for (const afterSignedState of ["signed", "picked_up", "cancelled", "pickup_failed"] as const) {
    const lateRes = await handleKuaidi100Webhook(db, {
      thirdOrderId: `${f1Id}_sample`, taskId: "KD_SMP_T3", orderId: "KD_SMP_O3", state: afterSignedState, nowUtcMs: T0 + 850,
    });
    assert.equal(lateRes.handled, false, `callback state=${afterSignedState} after sampleReceivedAt must be ignored`);
    assert.equal(lateRes.shipmentStatus, "signed");
  }
  await assert.rejects(
    () => scheduleFunnelSampleShipment(db, ports.logistics, { userId: u1._id, mode: "self_dropoff", trackingNo: "SF_WIPE_999", nowUtcMs: T0 + 860 }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "self_dropoff must not wipe terminal sampleReceivedAt",
  );
  await assert.rejects(
    () => scheduleFunnelSampleShipment(db, ports.logistics, { userId: u1._id, mode: "auto_pickup", senderAddress: sender1, receiverAddress: receiver, pickupWindow: "后天 14:00-16:00", nowUtcMs: T0 + 870 }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "reschedule must not overwrite terminal sampleReceivedAt",
  );
  const f1PostLate = (await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))!;
  assert.equal(f1PostLate.version, f1Signed.version);
  assert.equal(f1PostLate.sampleReceivedAt, T0 + 800);
  assert.equal(f1PostLate.samplePickupTaskId, "KD_SMP_T3");

  const fail1 = await recordPhysicalSampleInspection(db, { userId: u1._id, trackingNo: "YT_SMP_003", passed: false, nowUtcMs: T0 + 900 });
  assert.equal(fail1.stage, "sample_inspect");
  assert.equal(fail1.sampleAttempts, 1);
  assert.equal(fail1.samplePickedUpAt, undefined);
  assert.equal(fail1.sampleReceivedAt, undefined);
  const b4 = await scheduleFunnelSampleShipment(db, ports.logistics, {
    userId: u1._id, mode: "auto_pickup", senderAddress: sender1, receiverAddress: receiver, pickupWindow: "后天 10:00-12:00", nowUtcMs: T0 + 1000,
  });
  assert.equal(b4.taskId, "KD_SMP_T4");
  const failPick = await handleKuaidi100Webhook(db, {
    thirdOrderId: `${f1Id}_sample`, taskId: "KD_SMP_T4", orderId: "KD_SMP_O4", state: "pickup_failed", nowUtcMs: T0 + 1100,
  });
  assert.equal(failPick.handled, true);
  assert.equal(failPick.shipmentStatus, "ready_to_ship");
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))?.samplePickupTaskId, undefined);
  await scheduleFunnelSampleShipment(db, ports.logistics, { userId: u1._id, mode: "self_dropoff", trackingNo: "SF_RESHIP_888", nowUtcMs: T0 + 1200 });
  const verSelf = (await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))!.version;
  const selfStale = await handleKuaidi100Webhook(db, { thirdOrderId: `${f1Id}_sample`, taskId: "KD_SMP_T4", state: "picked_up", trackingNo: "YT_STALE", nowUtcMs: T0 + 1250 });
  assert.equal(selfStale.handled, false);
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))?.sampleTrackingNo, "SF_RESHIP_888");
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1Id))?.version, verSelf);
  const passed2 = await recordPhysicalSampleInspection(db, { userId: u1._id, trackingNo: "SF_RESHIP_888", passed: true, nowUtcMs: T0 + 1300 });
  assert.equal(passed2.stage, "wait_capacity");

  const bU2 = await scheduleFunnelSampleShipment(db, ports.logistics, {
    userId: u2._id, mode: "auto_pickup", senderAddress: mkAddr("addr_u2_s", u2._id, "weaver_send"), receiverAddress: receiver, nowUtcMs: T0 + 1400,
  });
  assert.equal(bU2.taskId, "KD_SMP_T5");
  await recordPhysicalSampleInspection(db, { userId: u2._id, trackingNo: "YT_SMP_005", passed: true, nowUtcMs: T0 + 1500 });
  const f2Wait = (await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f2Id))!;
  assert.equal(f2Wait.stage, "wait_capacity");
  const nonInspectRes = await handleKuaidi100Webhook(db, {
    thirdOrderId: `${f2Id}_sample`, taskId: "KD_SMP_T5", orderId: "KD_SMP_O5", state: "cancelled", nowUtcMs: T0 + 1600,
  });
  assert.equal(nonInspectRes.handled, false);
  const f2After = (await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f2Id))!;
  assert.equal(f2After.stage, "wait_capacity");
  assert.equal(f2After.version, f2Wait.version);

  const dotUid = asUserId("usr.dot_pr08b");
  const dotFid = recruitFunnelId(dotUid);
  await db.insert(COLLECTIONS.RECRUIT_FUNNEL, {
    _id: dotFid, userId: dotUid, stage: "sample_inspect", regionCheckPassed: true,
    quizAttempts: 1, portfolioAttempts: 1, trialAttempts: 1, sampleAttempts: 0,
    sampleShippingMode: "auto_pickup", samplePickupTaskId: "KD_DOT_T1", samplePickupOrderId: "KD_DOT_O1",
    sampleShippedAt: T0, version: 1, updatedAt: T0,
  });
  const dotRes = await handleKuaidi100Webhook(db, {
    thirdOrderId: `${dotFid}_sample`, taskId: "KD_DOT_T1", orderId: "KD_DOT_O1", state: "signed", trackingNo: "YT_DOT_1", nowUtcMs: T0 + 1700,
  });
  assert.equal(dotRes.handled, true);
  assert.equal(dotRes.shipmentStatus, "signed");
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, dotFid))?.sampleReceivedAt, T0 + 1700);

  const raceUid = asUserId("usr_pr08b_cas5");
  const raceFid = recruitFunnelId(raceUid);
  await db.insert(COLLECTIONS.RECRUIT_FUNNEL, {
    _id: raceFid, userId: raceUid, stage: "sample_inspect", regionCheckPassed: true,
    quizAttempts: 1, portfolioAttempts: 1, trialAttempts: 1, sampleAttempts: 0,
    sampleShippingMode: "auto_pickup", samplePickupTaskId: "KD_CAS5_T1", samplePickupOrderId: "KD_CAS5_O1",
    sampleShippedAt: T0, version: 1, updatedAt: T0,
  });
  let casAttempt = 0;
  const racingDb = Object.create(db) as typeof db;
  const origAtomic = db.atomicUpdate.bind(db) as (col: string, id: string, guard: unknown, mutate: unknown) => Promise<{ updated: boolean; doc: unknown }>;
  (racingDb as unknown as { atomicUpdate: typeof origAtomic }).atomicUpdate = async (col, id, guard, mutate) => {
    if (col === COLLECTIONS.RECRUIT_FUNNEL && id === raceFid) {
      casAttempt++;
      await patchDoc<RecruitFunnelDoc>(db, COLLECTIONS.RECRUIT_FUNNEL, raceFid, (cur) => ({
        ...cur, ...(casAttempt === 5 ? { sampleReceivedAt: T0 + 1800 } : {}), version: cur.version + 1, updatedAt: T0 + 1800,
      }));
      return { updated: false, doc: await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, raceFid) };
    }
    return origAtomic(col, id, guard, mutate);
  };
  const cas5Res = await handleKuaidi100Webhook(racingDb, {
    thirdOrderId: `${raceFid}_sample`, taskId: "KD_CAS5_T1", orderId: "KD_CAS5_O1", state: "cancelled", nowUtcMs: T0 + 1850,
  });
  assert.equal(casAttempt, 5);
  assert.equal(cas5Res.handled, false, "5th CAS conflict turning stale must return handled=false instead of throwing CAS_CONFLICT");
  assert.equal(cas5Res.shipmentStatus, "signed");
});
