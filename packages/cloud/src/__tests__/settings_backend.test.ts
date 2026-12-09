import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  MINUTE_MS,
  asFen,
  type BagStickerDoc,
  type OrderPackageDoc,
  type PhotoReviewDoc,
  type UserDoc,
  type WeaverAccountDoc,
} from "@wxtz/shared";
import {
  isWithinDispatchWindowCst,
  weaverAccountId,
} from "../index.ts";
import {
  T0,
  createHarness,
  mkAddr,
  mkFunnel,
  mkOrder,
  mkPkg,
  mkStock,
  mkWeaver,
  onboardWeaver,
  seedBuyerWithAddr,
  seedCatalog,
} from "./_helpers.ts";

test("Settings snapshot defaults, atomic updateSettings validation, protected config keys, and RBAC isolation", async () => {
  const h = createHarness();

  assert.equal((await h.weaverErr("oid_w_forbid", "admin.getSettingsSnapshot", {}, { invocationSource: "mp_client" })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.buyerErr("oid_b_forbid", "admin.updateSettings", { doudian: { driver: "ego_cdp" } }, { invocationSource: "mp_client" })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.weaverErr("oid_w_forbid", "admin.listDeviceSessions", {}, { invocationSource: "mp_client" })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.weaverErr("oid_w_forbid", "admin.recordBagStickerReplenish", { weaverId: "u1", mode: "solo" }, { invocationSource: "mp_client" })).code, ERROR_CODES.FORBIDDEN);

  const initial = await h.admin("admin.getSettingsSnapshot");
  assert.equal(initial.doudian.driver, "ego_cdp");
  assert.equal(initial.doudian.shipPolicy, "dual");
  assert.equal(initial.doudian.presaleCoolMin, 120);
  assert.equal(initial.doudian.spotCoolMin, 30);
  assert.equal(initial.dispatch.dispatchStart, "08:00");
  assert.equal(initial.dispatch.dispatchEnd, "21:00");
  assert.equal(initial.dispatch.reviewSlaHours, 2);
  assert.equal(initial.dispatch.miniappHorizonDays, 3);
  assert.equal(initial.dispatch.douyinHorizonDays, 5);
  assert.equal(initial.dispatch.cancelFreeHours, 12);
  assert.equal(initial.dispatch.stallPingHours, 24);
  assert.equal(initial.dispatch.stallReclaimHours, 6);
  assert.equal(initial.dispatch.stockClearDays, 7);
  assert.equal(initial.yarn.skeinRedeemUnitFen, 510);
  assert.equal(initial.yarn.minShipSkeins, 3);
  assert.equal(initial.settlementPolicy.douyinReturnAdvanceBp, 5000);
  assert.equal(initial.entity.legalEntityId, "sole_prop");
  assert.equal(initial.entity.monthlyRevenueTaxAlertFen, 8_000_000);
  assert.equal(initial.entity.taxBrakeFen, 9_500_000);
  assert.equal(initial.entity.solePropMonthlyCeilingFen, 10_000_000);
  assert.equal(initial.entity.doudianSlotLimit, 500);
  assert.equal(initial.legal.contractVersion, "v2026.12");
  assert.equal(initial.bagStickers.lowStockThreshold, 10);
  assert.deepEqual(initial.devices, []);

  const badMix = await h.adminErr("admin.updateSettings", {
    doudian: { driver: "doudian_openapi" },
    dispatch: { dispatchStart: "21:00", dispatchEnd: "08:00" },
  });
  assert.equal(badMix.code, ERROR_CODES.VALIDATION_ERROR);
  const afterBadMix = await h.admin("admin.getSettingsSnapshot");
  assert.equal(afterBadMix.doudian.driver, "ego_cdp");

  const invalidCases: Array<Record<string, unknown>> = [
    { dispatch: { dispatchStart: "25:00" } },
    { dispatch: { dispatchStart: "22:00" } },
    { dispatch: { dispatchStart: "10:00", dispatchEnd: "10:00" } },
    { dispatch: { reviewSlaHours: 0 } },
    { dispatch: { stockClearDays: 31 } },
    { doudian: { driver: "invalid_driver" } },
    { doudian: { shipPolicy: "auto_wild" } },
    { doudian: { presaleCoolMin: -1 } },
    { yarn: { shippingFeeInProvFen: -100 } },
    { settlementPolicy: { douyinReturnAdvanceBp: 0 } },
    { finance: { taxBrakeFen: 7_000_000 } },
    { finance: { monthlyRevenueTaxAlertFen: 9_600_000, taxBrakeFen: 9_500_000 } },
    { finance: { taxBrakeFen: 11_000_000, solePropMonthlyCeilingFen: 10_000_000 } },
    { finance: { monthlyRevenueTaxAlertFen: 10_500_000, solePropMonthlyCeilingFen: 10_000_000 } },
    { payment: { selfShipReimbFen: -50 } },
    { legal: { contractVersion: "   " } },
  ];
  for (const payload of invalidCases) {
    assert.equal(
      (await h.adminErr("admin.updateSettings", payload)).code,
      ERROR_CODES.VALIDATION_ERROR,
      `Expected VALIDATION_ERROR for ${JSON.stringify(payload)}`,
    );
  }

  assert.equal((await h.adminErr("admin.setConfig", { key: "admin_device_session:dev_spoof", value: { revoked: false } })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.adminErr("admin.setConfig", { key: "bag_sticker_replenish:usr_spoof", value: { mode: "solo" } })).code, ERROR_CODES.FORBIDDEN);

  const updated = await h.admin("admin.updateSettings", {
    doudian: { driver: "doudian_openapi", shipPolicy: "single", presaleCoolMin: 60, spotCoolMin: 15 },
    dispatch: {
      dispatchStart: "09:00", dispatchEnd: "20:00", reviewSlaHours: 4, miniappHorizonDays: 2,
      douyinHorizonDays: 6, cancelFreeHours: 6, stallPingHours: 12, stallReclaimHours: 3, stockClearDays: 5,
    },
    yarn: { skeinRedeemUnitFen: 400, minShipSkeins: 4, shippingFeeInProvFen: 300, shippingFeeCrossProvFen: 600 },
    settlementPolicy: { douyinReturnAdvanceBp: 6000 },
    finance: { legalEntityId: "sole_prop", monthlyRevenueTaxAlertFen: 7_500_000, taxBrakeFen: 9_000_000, solePropMonthlyCeilingFen: 10_000_000 },
    payment: { oldMchId: "1678012345", newMchId: "", selfShipReimbFen: 650 },
    authMigration: { allowOpenidRebind: true, allowUnionidRebind: false },
    warehouse: { returnAddr: "浙江省杭州市余杭区良渚街道收样退货中心 3 栋 201" },
    legal: { contractVersion: "v2026.12-r2", contractTitle: "《织女承揽协议》", contractBody: "主体承继正文" },
  });

  assert.ok(updated.updatedSections.includes("doudian"));
  assert.ok(updated.updatedSections.includes("warehouse"));
  assert.equal(updated.snapshot.doudian.driver, "doudian_openapi");
  assert.equal(updated.snapshot.doudian.shipPolicy, "single");
  assert.equal(updated.snapshot.dispatch.dispatchStart, "09:00");
  assert.equal(updated.snapshot.yarn.shippingFeeInProvFen, 300);
  assert.equal(updated.snapshot.yarn.shippingFeeCrossProvFen, 600);
  assert.equal(updated.snapshot.settlementPolicy.douyinReturnAdvanceBp, 6000);
  assert.equal(updated.snapshot.entity.activeMchId, "1678012345");
  assert.equal(updated.snapshot.entity.selfShipReimbFen, 650);
  assert.equal(updated.snapshot.entity.allowOpenidRebind, true);
  assert.equal(updated.snapshot.warehouse.returnAddr, "浙江省杭州市余杭区良渚街道收样退货中心 3 栋 201");
  assert.equal(updated.snapshot.legal.contractVersion, "v2026.12-r2");
  assert.equal(updated.snapshot.legal.contractBody, "主体承继正文");
});

test("Device session lifecycle: issue with deviceType, sanitized list (zero secret leak), refresh rotation, and revoke", async () => {
  const h = createHarness({ extra: { adminPasscode: "WxtzAdmin2026!" } });

  const issued1 = await h.admin("admin.issueDeviceSession", { deviceLabel: "杭州主控机 Win11", deviceType: "win11_helper" }, h.now);
  assert.equal(issued1.deviceLabel, "杭州主控机 Win11");
  assert.equal(issued1.deviceType, "win11_helper");
  assert.match(issued1.tokenPreview, /^wxtzrt_\*{4}.{4}$/);
  assert.equal(issued1.createdAt, h.now);
  assert.ok(issued1.refreshToken.startsWith("wxtzrt_"));

  const issued2 = await h.admin("admin.issueDeviceSession", { deviceLabel: "备用 Chrome 伴侣", deviceType: "chrome_ext" }, h.now + 1000);
  assert.equal(issued2.deviceType, "chrome_ext");

  const list1 = await h.admin("admin.listDeviceSessions", {}, h.now + 2000);
  assert.equal(list1.length, 2);
  assert.equal(list1[0].deviceId, issued2.deviceId);
  assert.equal(list1[0].name, "备用 Chrome 伴侣");
  assert.equal(list1[0].deviceType, "chrome_ext");
  assert.equal(list1[0].active, true);
  assert.equal(list1[0].revoked, false);
  for (const item of list1) {
    assert.equal("tokenHash" in item, false);
    assert.equal("passcodeFingerprint" in item, false);
    assert.equal("refreshToken" in item, false);
  }
  const snap = await h.admin("admin.getSettingsSnapshot", {}, h.now + 2000);
  assert.equal(snap.devices.length, 2);
  assert.equal("tokenHash" in snap.devices[0], false);
  assert.equal("refreshToken" in snap.devices[0], false);

  const refreshed = await h.callOk("admin.refreshSession", {
    deviceId: issued2.deviceId,
    refreshToken: issued2.refreshToken,
  }, { nowUtcMs: h.now + 60_000 });
  assert.notEqual(refreshed.refreshToken, issued2.refreshToken);
  const listAfterRefresh = await h.admin("admin.listDeviceSessions", {}, h.now + 61_000);
  const dev2 = listAfterRefresh.find((d: any) => d.deviceId === issued2.deviceId);
  assert.equal(dev2.deviceType, "chrome_ext");
  assert.equal(dev2.lastSeenAt, h.now + 60_000);
  assert.equal(dev2.tokenPreview, `wxtzrt_****${String(refreshed.refreshToken).slice(-4)}`);

  await h.admin("admin.revokeDeviceSession", { deviceId: issued1.deviceId }, h.now + 70_000);
  const listAfterRevoke = await h.admin("admin.listDeviceSessions", {}, h.now + 71_000);
  const dev1 = listAfterRevoke.find((d: any) => d.deviceId === issued1.deviceId);
  assert.equal(dev1.active, false);
  assert.equal(dev1.revoked, true);
  assert.equal(
    (await h.callErr("admin.refreshSession", { deviceId: issued1.deviceId, refreshToken: issued1.refreshToken }, { nowUtcMs: h.now + 72_000 })).code,
    ERROR_CODES.FORBIDDEN,
  );
});

test("Bag stickers: auto-generation with prefix & CSV, same-day collision safety, low-stock <10 queue, solo/yarn replenish, and re-trigger on consumption", async () => {
  const h = createHarness();
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_low1", { weaverNo: "ZJ26101", realName: "林梅", regionCode: "jzh" }));
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_low2", { weaverNo: "GD26102", realName: "陈芳", regionCode: "south_central" }));
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_high", { weaverNo: "JS26103", realName: "王兰", regionCode: "jzh" }));

  const b1 = await h.admin("admin.generateBagStickers", { weaverId: "usr_w_high", qty: 12 });
  assert.equal(b1.createdCount, 12);
  assert.equal(b1.skippedCount, 0);
  assert.equal(b1.weaverNo, "JS26103");
  assert.equal(b1.codes.length, 12);
  assert.ok(b1.codes[0].startsWith("JS26103-B261125-001"));
  assert.ok(b1.csvContent.startsWith("code,weaverNo,weaverId,batchId\nJS26103-B261125-001,JS26103,usr_w_high,"));

  const b2 = await h.admin("admin.generateBagStickers", { weaverId: "usr_w_high", qty: 5 });
  assert.equal(b2.createdCount, 5);
  assert.equal(b2.codes[0], "JS26103-B261125-013");
  assert.equal(new Set([...b1.codes, ...b2.codes]).size, 17);

  await h.admin("admin.generateBagStickers", { weaverId: "usr_w_low1", qty: 3 });
  const snap1 = await h.admin("admin.getSettingsSnapshot");
  assert.equal(snap1.bagStickers.bagStockTotal, 20);
  assert.equal(snap1.bagStickers.lowStockQueue.length, 2);
  assert.equal(snap1.bagStickers.lowStockQueue[0].weaverId, "usr_w_low2");
  assert.equal(snap1.bagStickers.lowStockQueue[0].status, "pending");
  assert.equal(snap1.bagStickers.lowStockQueue[1].weaverId, "usr_w_low1");
  assert.equal(snap1.bagStickers.lowStockQueue[1].remainingCount, 3);
  assert.equal(snap1.bagStickers.lowStockQueue[1].status, "pending");

  const repSolo = await h.admin("admin.recordBagStickerReplenish", { weaverId: "usr_w_low1", mode: "solo" });
  assert.equal(repSolo.status, "sent");
  assert.equal(repSolo.createdCount, 30);
  assert.equal(repSolo.remainingCountAfter, 33);
  assert.equal(repSolo.codes.length, 30);
  assert.match(repSolo.csvContent, /^code,weaverNo,weaverId,batchId\nZJ26101-/);

  const repYarn = await h.admin("admin.recordBagStickerReplenish", { weaverId: "usr_w_low2", mode: "yarn", qty: 25 });
  assert.equal(repYarn.status, "sent");
  assert.equal(repYarn.createdCount, 25);
  assert.equal(repYarn.remainingCountAfter, 25);

  const snap2 = await h.admin("admin.getSettingsSnapshot", {}, h.now + HOUR_MS);
  assert.equal(snap2.bagStickers.bagStockTotal, 20 + 30 + 25);
  const qLow1 = snap2.bagStickers.lowStockQueue.find((q: any) => q.weaverId === "usr_w_low1");
  const qLow2 = snap2.bagStickers.lowStockQueue.find((q: any) => q.weaverId === "usr_w_low2");
  assert.equal(qLow1.status, "sent");
  assert.equal(qLow1.replenishMode, "solo");
  assert.equal(qLow2.status, "sent");
  assert.equal(qLow2.replenishMode, "yarn");

  const low1Stickers = await h.db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: "usr_w_low1", status: "unused" });
  for (let i = 0; i < 28; i++) {
    const s = low1Stickers[i]!;
    await h.db.put(COLLECTIONS.BAG_STICKERS, { ...s, status: "bound", boundPackageId: `pkg_sim_${i}`, boundAt: h.now + 2 * HOUR_MS });
  }
  const snap3 = await h.admin("admin.getSettingsSnapshot", {}, h.now + 3 * HOUR_MS);
  const qLow1After = snap3.bagStickers.lowStockQueue.find((q: any) => q.weaverId === "usr_w_low1");
  assert.equal(qLow1After.remainingCount, 5);
  assert.equal(qLow1After.status, "pending");
});

test("Live runtime enforcement: dispatchWindow, reviewSlaHours, horizons, cancelFreeHours, stall guards, stockClearDays, cooling, regional yarn ship, return advance, entity/mchId/taxBrake/rebind/warehouse/legal", async () => {
  const t0730Cst = Date.parse("2026-11-25T07:30:00+08:00");
  const t1000Cst = Date.parse("2026-11-25T10:00:00+08:00");
  const t2130Cst = Date.parse("2026-11-25T21:30:00+08:00");
  assert.equal(isWithinDispatchWindowCst(t0730Cst, "08:00", "21:00"), false);
  assert.equal(isWithinDispatchWindowCst(t1000Cst, "08:00", "21:00"), true);
  assert.equal(isWithinDispatchWindowCst(t2130Cst, "08:00", "21:00"), false);

  const h = createHarness({ now: t1000Cst });
  await seedCatalog(h.db, { now: h.now, products: true, styleOverrides: { standardMin: 120, yarnPoolAccrualFen: asFen(300) } });

  await h.admin("admin.updateSettings", {
    doudian: { driver: "doudian_openapi", shipPolicy: "manual", presaleCoolMin: 120, spotCoolMin: 15 },
    dispatch: {
      dispatchStart: "08:00", dispatchEnd: "21:00", reviewSlaHours: 5,
      miniappHorizonDays: 1, douyinHorizonDays: 2,
      cancelFreeHours: 2, stallPingHours: 8, stallReclaimHours: 2, stockClearDays: 3,
    },
    yarn: { skeinRedeemUnitFen: 500, minShipSkeins: 2, shippingFeeInProvFen: 300, shippingFeeCrossProvFen: 700 },
    settlementPolicy: { douyinReturnAdvanceBp: 7000 },
    finance: { legalEntityId: "ltd", monthlyRevenueTaxAlertFen: 100_000, taxBrakeFen: 200_000, solePropMonthlyCeilingFen: 500_000 },
    payment: { oldMchId: "MCH_OLD_01", newMchId: "MCH_LTD_99", selfShipReimbFen: 600 },
    authMigration: { allowOpenidRebind: true },
    warehouse: { returnAddr: "浙江省杭州市余杭区良渚中心 9 号仓" },
    legal: { contractVersion: "v2026.99" },
  });

  const snapCfg = await h.admin("admin.getSettingsSnapshot");
  assert.equal(snapCfg.entity.activeMchId, "MCH_LTD_99");
  assert.equal(snapCfg.entity.legalEntityId, "ltd");

  const overviewCfg = await h.admin("admin.overview");
  assert.deepEqual(overviewCfg.taxPolicy, {
    monthlyRevenueTaxAlertFen: 100_000,
    taxBrakeFen: 200_000,
    solePropMonthlyCeilingFen: 500_000,
  });

  const wLogin = await h.weaver("oid_w_leg", "auth.login", { phone: "13800110001", nickname: "协议测试织女" });
  const wLegId = wLogin.user._id as string;
  await h.db.put(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(wLegId, { stage: "pending_contract", sampleShippingMode: "self_dropoff" }));
  const signedWeaver = await h.weaver("oid_w_leg", "weaver.signContract", {});
  assert.equal(signedWeaver.contractVersion, "v2026.99");
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wLegId, () => true, (u) => ({ ...u, acceptingOrders: false }));

  const rebindLogin = await h.weaver("oid_w_leg_new_company_mp", "auth.login", { phone: "13800110001" });
  assert.equal(rebindLogin.user._id, wLegId);

  const wSampleLogin = await h.weaver("oid_w_sample", "auth.login", { phone: "13800110002", nickname: "寄样测试" });
  const wSampleId = wSampleLogin.user._id as string;
  await h.db.put(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(wSampleId, { stage: "sample_inspect" }));
  await h.weaver("oid_w_sample", "weaver.scheduleSampleShipment", {
    mode: "auto_pickup", contactName: "张织女", contactPhone: "13800110002",
    province: "浙江省", city: "杭州市", district: "西湖区", detail: "学院路 1 号",
  });
  const lastPickup = h.ports.logs.pickups.at(-1);
  assert.ok(lastPickup && "receiver" in lastPickup);
  assert.equal(lastPickup.receiver.detail, "浙江省杭州市余杭区良渚中心 9 号仓");

  await h.admin("admin.setConfig", { key: "recruit", value: { activeRecruitRegions: ["jzh", "south_central"] } });
  const { userId: w1Id } = await onboardWeaver(h, { openid: "oid_w_rt1", phone: "13800110003", weaverNo: "ZJ26111", pool: "live", markSynced: true });
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w1Id, () => true, (u) => ({ ...u, dailyCapacityMin: 200, doudianShopId: "D1" }));
  const { userId: w2Id } = await onboardWeaver(h, { openid: "oid_w_rt2", phone: "13800110004", weaverNo: "GD26112", province: "广东省", city: "深圳市", pool: "live", markSynced: true });
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w2Id, () => true, (u) => ({ ...u, dailyCapacityMin: 200, doudianShopId: "D2" }));

  const slotSnap = await h.admin("admin.getSettingsSnapshot");
  assert.equal(slotSnap.entity.d1SlotsUsed, 1);
  assert.equal(slotSnap.entity.d2SlotsUsed, 1);

  const sell1 = await h.buyer("oid_b_hor", "buyer.checkSellability", { productId: "prod_mto_01", qty: 1 });
  const sell2At1d = await h.buyer("oid_b_hor", "buyer.checkSellability", { productId: "prod_mto_01", qty: 2 });
  assert.equal(sell1.sellable, true);
  assert.equal(sell2At1d.sellable, false);
  await h.admin("admin.updateSettings", { dispatch: { miniappHorizonDays: 2 } });
  const sell2At2d = await h.buyer("oid_b_hor", "buyer.checkSellability", { productId: "prod_mto_01", qty: 2 });
  assert.equal(sell2At2d.sellable, true);
  await h.admin("admin.updateSettings", { dispatch: { miniappHorizonDays: 1 } });

  const plan2d = await h.admin("admin.liveSafeStockPlan", {});
  await h.admin("admin.updateSettings", { dispatch: { douyinHorizonDays: 4 } });
  const plan4d = await h.admin("admin.liveSafeStockPlan", {});
  assert.ok(plan4d["TZ-SASA-01"].craftCapacity > plan2d["TZ-SASA-01"].craftCapacity);
  await h.admin("admin.updateSettings", { dispatch: { douyinHorizonDays: 2 } });

  const copilotSnap = await h.admin("admin.getCopilotStateSnapshot");
  assert.equal(copilotSnap.doudianSettings.driver, "doudian_openapi");
  assert.equal(copilotSnap.doudianSettings.shipPolicy, "manual");
  assert.equal(copilotSnap.doudianSettings.presaleCoolMin, 120);
  assert.equal(copilotSnap.doudianSettings.spotCoolMin, 15);

  await h.admin("admin.commitDouyinCsv", {
    confirmZeroRefundsToday: true,
    orderRows: [{ externalOrderId: "DY_COOL_PRE_1", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "甲*", maskedPhone: "138****0001" }],
  });
  await h.admin("admin.commitDouyinCsv", {
    confirmZeroRefundsToday: true,
    saleMode: "spot",
    orderRows: [{ externalOrderId: "DY_COOL_SPOT_1", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "乙*", maskedPhone: "138****0002" }],
  });
  await h.admin("admin.updateSettings", { doudian: { presaleCoolMin: 0 } });
  await h.admin("admin.commitDouyinCsv", {
    confirmZeroRefundsToday: true,
    orderRows: [{ externalOrderId: "DY_COOL_ZERO_1", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "广东省", city: "深圳市", maskedName: "丙*", maskedPhone: "138****0003" }],
  });
  const allPkgs = await h.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online" });
  const prePkg = allPkgs.find((p) => p.externalOrderIds.includes("DY_COOL_PRE_1"))!;
  const spotPkg = allPkgs.find((p) => p.externalOrderIds.includes("DY_COOL_SPOT_1"))!;
  const zeroPkg = allPkgs.find((p) => p.externalOrderIds.includes("DY_COOL_ZERO_1"))!;
  assert.equal(prePkg.dispatchableAt, h.now + 120 * MINUTE_MS);
  assert.equal(spotPkg.dispatchableAt, h.now + 15 * MINUTE_MS);
  assert.equal(zeroPkg.dispatchableAt, h.now);

  const nightTick = await h.cron("cron.dispatchTick", {}, t2130Cst);
  assert.equal(nightTick.outsideDispatchWindow, true);
  assert.equal(nightTick.promotedConfirming, 3);
  assert.equal(nightTick.dispatchedCount, 0);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, spotPkg._id))?.status, "waiting_dispatch");

  const tNextMorning = t1000Cst + DAY_MS;
  const dayTick = await h.cron("cron.dispatchTick", {}, tNextMorning);
  assert.equal(dayTick.outsideDispatchWindow, undefined);
  assert.ok(dayTick.dispatchedCount >= 2);

  const offeredPkgs = await h.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "offered" });
  assert.equal(offeredPkgs.length, 2);
  const pkgOffer1 = offeredPkgs[0]!;
  const pkgOffer2 = offeredPkgs[1]!;
  const openidFor = (wid: string) => (wid === w1Id ? "oid_w_rt1" : "oid_w_rt2");
  const assigned1Id = pkgOffer1.assignedWeaverId!;
  await h.weaver(openidFor(assigned1Id), "weaver.respondOffer", { packageId: pkgOffer1._id, decision: "accept" }, tNextMorning + 1000);
  const relPenalty = await h.weaver(openidFor(assigned1Id), "weaver.releaseOrder", { packageId: pkgOffer1._id }, tNextMorning + 1000 + 3 * HOUR_MS);
  assert.equal(relPenalty.penaltyApplied, 5);
  assert.equal((await h.db.get<UserDoc>(COLLECTIONS.USERS, assigned1Id))?.creditScore, 95);

  const assigned2Id = pkgOffer2.assignedWeaverId!;
  await h.weaver(openidFor(assigned2Id), "weaver.respondOffer", { packageId: pkgOffer2._id, decision: "accept" }, tNextMorning + 2000);
  const submitAt = tNextMorning + 5000;
  const subRes = await h.weaver(openidFor(assigned2Id), "weaver.submitFinishedWork", {
    packageId: pkgOffer2._id,
    photoSlots: { frontOnScaleCard: "cloud://front_sla.jpg", sidePlumpness: "cloud://side_sla.jpg" },
    imageHashes: ["sla_h1", "sla_h2"],
  }, submitAt);
  const revDoc = await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, subRes.reviewId);
  assert.equal(revDoc?.slaDeadlineAt, submitAt + 5 * HOUR_MS);

  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_stall_cfg", {
    status: "making", assignedWeaverId: w1Id, queueSeq: 1, acceptedAt: tNextMorning, lastProgressAt: tNextMorning,
  }));
  const wdPing = await h.cron("cron.fiveMinuteWatchdog", {}, tNextMorning + 8 * HOUR_MS + 1000);
  assert.equal(wdPing.offers.promptedStalls, 1);
  const wdReclaim = await h.cron("cron.fiveMinuteWatchdog", {}, tNextMorning + 10 * HOUR_MS + 2000);
  assert.equal(wdReclaim.offers.reclaimedStalls, 1);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_stall_cfg"))?.status, "waiting_dispatch");

  await h.db.put(COLLECTIONS.WEAVER_STOCK, mkStock(w1Id, "TZ-SASA-01", { availableQty: 2, oldestCreatedAt: tNextMorning - 4 * DAY_MS }));
  const dailyAlert = await h.cron("cron.dailyDueAndStockAlert", {}, tNextMorning);
  assert.equal(dailyAlert.staleStockDocIds.length, 1);

  const addrZj = mkAddr("addr_zj_1", w1Id, "weaver_send", { province: "浙江省", city: "杭州市" });
  const addrGd = mkAddr("addr_gd_1", w2Id, "weaver_send", { province: "广东省", city: "深圳市" });
  await h.db.put(COLLECTIONS.ADDRESSES, addrZj);
  await h.db.put(COLLECTIONS.ADDRESSES, addrGd);
  await h.db.put<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, {
    _id: weaverAccountId(w1Id), userId: w1Id, depositFen: asFen(0), payableBalanceFen: asFen(0),
    yarnPoolBalanceFen: asFen(5000), version: 1, updatedAt: h.now,
  });
  await h.db.put<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, {
    _id: weaverAccountId(w2Id), userId: w2Id, depositFen: asFen(0), payableBalanceFen: asFen(0),
    yarnPoolBalanceFen: asFen(5000), version: 1, updatedAt: h.now,
  });
  const claimZj = await h.weaver("oid_w_rt1", "weaver.submitYarnClaim", { sendAddrId: addrZj._id, items: [{ yarnCode: "YARN-WHITE-01", qty: 2 }] });
  const claimGd = await h.weaver("oid_w_rt2", "weaver.submitYarnClaim", { sendAddrId: addrGd._id, items: [{ yarnCode: "YARN-WHITE-01", qty: 2 }] });
  assert.equal(claimZj.shippingFeeFen, 300);
  assert.equal(claimGd.shippingFeeFen, 700);

  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_dy_ret_cfg", {
    channel: "douyin_online", status: "signed", assignedWeaverId: w1Id, legalEntityId: "ltd",
    itemsSnapshot: [{
      skuCode: "TZ-SASA-01", skuName: "sasa", qty: 1, saleType: "made_to_order", standardMin: 120,
      yarnBomSnapshot: [{ yarnCode: "YARN-WHITE-01", consumedG: 20 }], materialCostFen: asFen(176),
      craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(300), weaverShipShareFen: asFen(300),
    }],
  }));
  const retRes = await h.admin("admin.recordDouyinReturnAtStation", { packageId: "pkg_dy_ret_cfg" });
  assert.equal(retRes.advanceFen, 1400);
  assert.equal(retRes.remainingBalanceFen, 600);

  await h.db.put(COLLECTIONS.ORDERS, mkOrder("ord_tax_ltd_1", {
    legalEntityId: "ltd", status: "paid", totalPaidFen: asFen(210_000), paidAt: h.now, createdAt: h.now,
  }));
  const pubRes = await h.admin("admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-SASA-01",
    title: "手工钩织原创小兔挂件礼盒装",
    patternId: "pat_sasa_01",
    standardMin: 120,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2000,
    yarnPoolAccrualFen: 300,
    priceFen: 5800,
  });
  assert.equal(pubRes.taxBrake.brakeLevel, "hard_stop");
  assert.equal(pubRes.taxBrake.craftCapQty, 0);

  const { addrId: bAddrId } = await seedBuyerWithAddr(h, "oid_b_mch", "13900110099");
  await h.admin("admin.updateSettings", { dispatch: { miniappHorizonDays: 5 } });
  const ordRes = await h.buyer("oid_b_mch", "buyer.createOrder", { productId: "prod_mto_01", receiverAddrId: bAddrId, qty: 1 });
  assert.equal(ordRes.payment.mchId, "MCH_LTD_99");
});

test("F3B3 admin endpoints: listWeavers, toggleStyleEnrollment, getRecruitAdminState, getAnalyticsSummary & overview extensions", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const { userId: wId } = await onboardWeaver(h, {
    openid: "oid_f3b3_w1", phone: "13800990001", weaverNo: "ZJ26888", pool: "live", markSynced: true,
  });

  // 1. listWeavers & toggleStyleEnrollment
  const wList1 = await h.admin("admin.listWeavers", {});
  assert.equal(wList1.d1SlotsUsed, 1);
  assert.equal(wList1.weavers.length, 1);
  assert.deepEqual(wList1.weavers[0].certifiedStyles, []);

  await h.admin("admin.toggleStyleEnrollment", { weaverId: wId, skuCode: "TZ-PAPA-01", certified: true });
  const wList2 = await h.admin("admin.listWeavers", {});
  assert.deepEqual(wList2.weavers[0].certifiedStyles, ["TZ-PAPA-01"]);

  await h.admin("admin.toggleStyleEnrollment", { weaverId: wId, skuCode: "TZ-PAPA-01", certified: false });
  const wList3 = await h.admin("admin.listWeavers", {});
  assert.deepEqual(wList3.weavers[0].certifiedStyles, []);

  // 2. getRecruitAdminState with wait_capacity user
  const waitLogin = await h.weaver("oid_f3b3_wait", "auth.login", { phone: "13800990002", nickname: "候补织女" });
  const waitUid = waitLogin.user._id as string;
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, waitUid, () => true, (u) => ({ ...u, regionCode: "jzh" }));
  await h.db.put(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(waitUid, { stage: "wait_capacity" }));
  const recruitState = await h.admin("admin.getRecruitAdminState", {});
  assert.equal(recruitState.passPercentile, 30);
  assert.deepEqual(recruitState.waitingByRegion.jzh, [waitUid]);

  // 3. getAnalyticsSummary & enhanced admin.overview
  await h.admin("admin.commitDouyinCsv", {
    confirmZeroRefundsToday: true,
    dispatchableAtMs: h.now + 3_600_000,
    orderRows: [{ externalOrderId: "DY_F3B3_COOL_1", skuCode: "TZ-SASA-01", qty: 2, paidFen: 11600, province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: "138****8888" }],
  });
  const ov = await h.admin("admin.overview", {});
  assert.equal(ov.d1SlotsUsed, 1);
  assert.equal(ov.coolingOrders.length, 1);
  assert.equal(ov.coolingOrders[0].externalOrderIds[0], "DY_F3B3_COOL_1");
  assert.ok(Array.isArray(ov.inTransitPackages));
  assert.ok(Array.isArray(ov.settledBatches));

  const analytics = await h.admin("admin.getAnalyticsSummary", {});
  assert.ok(analytics.styleMetrics.some((m: { skuCode: string; soldQty: number }) => m.skuCode === "TZ-SASA-01" && m.soldQty === 2));
  assert.ok(analytics.auditLogs.length >= 2);

  // 4. Regression tests for CUA walkthrough findings:
  // (a) out_of_stock yarn stays visible in listCatalogStudioAssets so operator can re-enable it
  await h.admin("admin.upsertYarn", {
    _id: "YARN-WHITE-01", name: "奶白", brand: "江南线厂", itemType: "yarn", isBase12: true,
    isMaterialPack: false, unitWeightG: 50, unitCostFen: 400, supplierId: "SUP_JZH_01",
    supplierSkuCode: "JZH-4P-001", status: "out_of_stock",
  });
  const studioAssets = await h.admin("admin.listCatalogStudioAssets", {});
  assert.ok(studioAssets.yarns.some((y: { _id: string; status: string }) => y._id === "YARN-WHITE-01" && y.status === "out_of_stock"));

  // (b) upsertPattern persists step videoId
  const patWithVid = await h.admin("admin.upsertPattern", {
    _id: "pat_vid_test", skuCode: "TZ-SASA-01", version: 1, status: "approved",
    parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "环起6X", stitchCount: 6, videoId: "vid_magic_ring" }] }],
  });
  assert.equal(patWithVid.parts[0].steps[0].videoId, "vid_magic_ring");

  // (c) paid settlement batches appear in admin.overview.settledBatches
  await h.db.put(COLLECTIONS.SETTLEMENT_BATCHES, {
    _id: "batch_paid_reg_01", batchDate: "2026-12-08", payeeCount: 1, totalAmountFen: asFen(2800),
    items: [], status: "paid", createdAt: h.now, paidAt: h.now,
  });
  const ovPaid = await h.admin("admin.overview", {});
  assert.ok(ovPaid.settledBatches.some((b: { _id: string; status: string }) => b._id === "batch_paid_reg_01" && b.status === "paid"));

  // (d) upsertWeaverProfile creates weaver + address + stock, encrypts bank card, and enforces unique weaverNo
  const upserted = await h.admin("admin.upsertWeaverProfile", {
    userId: "usr_e2e_unit_01",
    phone: "13900099001",
    realName: "单测织女甲",
    weaverNo: "ZJ26991",
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "pending_sync",
    bankName: "招商银行杭州分行",
    bankCardNo: "6214830011229901",
    sendAddress: {
      contactName: "单测织女甲",
      contactPhone: "13800138000",
      province: "浙江省",
      city: "杭州市",
      district: "富阳区",
      detail: "测试路88号1幢",
    },
    stockBySku: { "TZ-SASA-01": 2 },
  });
  assert.equal(upserted.user.weaverNo, "ZJ26991");
  assert.equal(upserted.user.doudianAddressAlias, "D1-ZJ26991-单测织女甲");
  assert.equal(upserted.user.bankCardLast4, "9901");
  assert.equal("bankCardEncrypted" in upserted.user, false);
  assert.equal(upserted.stockCount, 2);
  await h.adminErr("admin.upsertWeaverProfile", {
    userId: "usr_e2e_unit_02",
    phone: "13900099002",
    realName: "冲突织女",
    weaverNo: "ZJ26991",
    sendAddress: { province: "浙江省", city: "杭州市", district: "富阳区", detail: "测试路2号" },
  });
});
