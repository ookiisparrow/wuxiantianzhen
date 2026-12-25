import test from "node:test";
import assert from "node:assert/strict";
import { AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, MINUTE_MS, asFen, asPackageId, asSettlementBatchId, asUserId, type BagStickerDoc, type OrderPackageDoc, type PhotoReviewDoc, type SystemConfigDoc, type UserDoc, type WeaverAccountDoc, asSkuCode, asYarnCode } from "@wxtz/shared";
import { classifyReservedConfigKey, getTypedConfig, isHardProtectedConfigKey, isWithinDispatchWindowCst, mergeSystemConfig, readMaskedCloudAlertWebhook, resolveCloudAlertWebhookUrl, saveCloudAlertWebhookConfig, signAdminJwt, upsertConfigDocAtomic, weaverAccountId, type DbAdapter } from "../index.ts";
import { updateAdminSettings } from "../services/adminSessionService.ts";
import { createHarness, mkAddr, mkDyRow, mkFunnel, mkOrder, mkPkg, mkShipment, mkStock, mkWeaver, onboardWeaver, patchDoc, putMany, seedBuyerWithAddr, seedCatalog, seedDoc } from "./_helpers.ts";

test("Settings snapshot defaults, atomic updateSettings validation, protected config keys, and RBAC isolation", async () => {
  const h = createHarness();
  assert.equal((await h.weaverErr("oid_w_forbid", "admin.getSettingsSnapshot", {}, { invocationSource: "mp_client" })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.buyerErr("oid_b_forbid", "admin.updateSettings", { doudian: { driver: "ego_cdp" } }, { invocationSource: "mp_client" })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.weaverErr("oid_w_forbid", "admin.listDeviceSessions", {}, { invocationSource: "mp_client" })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.weaverErr("oid_w_forbid", "admin.recordBagStickerReplenish", { weaverId: "u1", mode: "solo" }, { invocationSource: "mp_client" })).code, ERROR_CODES.FORBIDDEN);
  const initial = await h.admin("admin.getSettingsSnapshot");
  assert.deepEqual(
    [initial.doudian.driver, initial.doudian.shipPolicy, initial.doudian.presaleCoolMin, initial.doudian.spotCoolMin],
    ["ego_cdp", "dual", 120, 30],
  );
  assert.deepEqual(
    [initial.dispatch.dispatchStart, initial.dispatch.dispatchEnd, initial.dispatch.reviewSlaHours, initial.dispatch.miniappHorizonDays, initial.dispatch.douyinHorizonDays, initial.dispatch.cancelFreeHours, initial.dispatch.stallPingHours, initial.dispatch.stallReclaimHours, initial.dispatch.stockClearDays],
    ["08:00", "21:00", 2, 3, 5, 12, 24, 6, 7],
  );
  assert.deepEqual(
    [initial.yarn.skeinRedeemUnitFen, initial.yarn.minShipSkeins, initial.settlementPolicy.douyinReturnAdvanceBp, initial.entity.legalEntityId, initial.entity.monthlyRevenueTaxAlertFen, initial.entity.taxBrakeFen, initial.entity.solePropMonthlyCeilingFen, initial.entity.doudianSlotLimit, initial.legal.contractVersion, initial.bagStickers.lowStockThreshold, initial.devices],
    [510, 3, 5000, "sole_prop", 8_000_000, 9_500_000, 10_000_000, 500, "v2026.12", 10, []],
  );
  assert.equal((await h.adminErr("admin.updateSettings", { doudian: { driver: "doudian_openapi" }, dispatch: { dispatchStart: "21:00", dispatchEnd: "08:00" } })).code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await h.admin("admin.getSettingsSnapshot")).doudian.driver, "ego_cdp");
  const invalidCases: Array<Record<string, unknown>> = [
    { dispatch: { dispatchStart: "25:00" } }, { dispatch: { dispatchStart: "22:00" } }, { dispatch: { dispatchStart: "10:00", dispatchEnd: "10:00" } },
    { dispatch: { reviewSlaHours: 0 } }, { dispatch: { stockClearDays: 31 } }, { doudian: { driver: "invalid_driver" } }, { doudian: { shipPolicy: "auto_wild" } },
    { doudian: { presaleCoolMin: -1 } }, { yarn: { shippingFeeInProvFen: -100 } }, { settlementPolicy: { douyinReturnAdvanceBp: 0 } },
    { finance: { taxBrakeFen: 7_000_000 } }, { finance: { monthlyRevenueTaxAlertFen: 9_600_000, taxBrakeFen: 9_500_000 } },
    { finance: { taxBrakeFen: 11_000_000, solePropMonthlyCeilingFen: 10_000_000 } }, { finance: { monthlyRevenueTaxAlertFen: 10_500_000, solePropMonthlyCeilingFen: 10_000_000 } },
    { doudian: { driver: "doudian_openapi" }, finance: { legalEntityId: "sole_prop" } },
    { payment: { selfShipReimbFen: -50 } }, { legal: { contractVersion: "   " } },
  ];
  for (const payload of invalidCases) assert.equal((await h.adminErr("admin.updateSettings", payload)).code, ERROR_CODES.VALIDATION_ERROR, `Expected VALIDATION_ERROR for ${JSON.stringify(payload)}`);
  assert.equal((await h.adminErr("admin.setConfig", { key: "admin_device_session:dev_spoof", value: { revoked: false } })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.adminErr("admin.setConfig", { key: "bag_sticker_replenish:usr_spoof", value: { mode: "solo" } })).code, ERROR_CODES.FORBIDDEN);
  const updated = await h.admin("admin.updateSettings", {
    doudian: { driver: "doudian_openapi", shipPolicy: "single", presaleCoolMin: 60, spotCoolMin: 15 },
    dispatch: { dispatchStart: "09:00", dispatchEnd: "20:00", reviewSlaHours: 4, miniappHorizonDays: 2, douyinHorizonDays: 6, cancelFreeHours: 6, stallPingHours: 12, stallReclaimHours: 3, stockClearDays: 5 },
    yarn: { skeinRedeemUnitFen: 400, minShipSkeins: 4, shippingFeeInProvFen: 300, shippingFeeCrossProvFen: 600 },
    settlementPolicy: { douyinReturnAdvanceBp: 6000 },
    finance: { legalEntityId: "ltd", monthlyRevenueTaxAlertFen: 7_500_000, taxBrakeFen: 9_000_000, solePropMonthlyCeilingFen: 10_000_000 },
    payment: { oldMchId: "1678012345", newMchId: "1678012345", selfShipReimbFen: 650 },
    authMigration: { allowOpenidRebind: true, allowUnionidRebind: false },
    warehouse: { returnAddr: "浙江省杭州市余杭区良渚街道收样退货中心 3 栋 201" },
    legal: { contractVersion: "v2026.12-r2", contractTitle: "《织女承揽协议》", contractBody: "主体承继正文" },
  });
  const s = updated.snapshot;
  assert.ok(updated.updatedSections.includes("doudian") && updated.updatedSections.includes("warehouse"));
  assert.deepEqual(
    [s.doudian.driver, s.doudian.shipPolicy, s.dispatch.dispatchStart, s.yarn.shippingFeeInProvFen, s.yarn.shippingFeeCrossProvFen, s.settlementPolicy.douyinReturnAdvanceBp, s.entity.activeMchId, s.entity.selfShipReimbFen, s.entity.allowOpenidRebind, s.warehouse.returnAddr, s.legal.contractVersion, s.legal.contractBody],
    ["doudian_openapi", "single", "09:00", 300, 600, 6000, "1678012345", 650, true, "浙江省杭州市余杭区良渚街道收样退货中心 3 栋 201", "v2026.12-r2", "主体承继正文"],
  );
});

test("Device session lifecycle: issue with deviceType, sanitized list (zero secret leak), refresh rotation, and revoke", async () => {
  const h = createHarness({ extra: { adminPasscode: "WxtzAdmin2026!" } });
  const issued1 = await h.admin("admin.issueDeviceSession", { deviceLabel: "杭州主控机 Win11", deviceType: "win11_helper" }, h.now);
  assert.deepEqual([issued1.deviceLabel, issued1.deviceType, issued1.createdAt], ["杭州主控机 Win11", "win11_helper", h.now]);
  assert.match(issued1.tokenPreview, /^wxtzrt_\*{4}.{4}$/);
  assert.ok(issued1.refreshToken.startsWith("wxtzrt_"));
  const issued2 = await h.admin("admin.issueDeviceSession", { deviceLabel: "备用 Chrome 伴侣", deviceType: "chrome_ext" }, h.now + 1000);
  assert.equal(issued2.deviceType, "chrome_ext");
  const list1 = await h.admin("admin.listDeviceSessions", {}, h.now + 2000);
  assert.deepEqual([list1.length, list1[0].deviceId, list1[0].name, list1[0].deviceType, list1[0].active, list1[0].revoked], [2, issued2.deviceId, "备用 Chrome 伴侣", "chrome_ext", true, false]);
  for (const item of list1) assert.deepEqual(["tokenHash" in item, "passcodeFingerprint" in item, "refreshToken" in item], [false, false, false]);
  const snap = await h.admin("admin.getSettingsSnapshot", {}, h.now + 2000);
  assert.deepEqual([snap.devices.length, "tokenHash" in snap.devices[0], "refreshToken" in snap.devices[0]], [2, false, false]);
  const refreshed = await h.callOk("admin.refreshSession", { deviceId: issued2.deviceId, refreshToken: issued2.refreshToken }, { nowUtcMs: h.now + 60_000 });
  assert.notEqual(refreshed.refreshToken, issued2.refreshToken);
  const dev2 = (await h.admin("admin.listDeviceSessions", {}, h.now + 61_000)).find((d: any) => d.deviceId === issued2.deviceId);
  assert.deepEqual([dev2.deviceType, dev2.lastSeenAt, dev2.tokenPreview], ["chrome_ext", h.now + 60_000, `wxtzrt_****${String(refreshed.refreshToken).slice(-4)}`]);
  await h.admin("admin.revokeDeviceSession", { deviceId: issued1.deviceId }, h.now + 70_000);
  const dev1 = (await h.admin("admin.listDeviceSessions", {}, h.now + 71_000)).find((d: any) => d.deviceId === issued1.deviceId);
  assert.deepEqual([dev1.active, dev1.revoked], [false, true]);
  assert.equal((await h.callErr("admin.refreshSession", { deviceId: issued1.deviceId, refreshToken: issued1.refreshToken }, { nowUtcMs: h.now + 72_000 })).code, ERROR_CODES.FORBIDDEN);
});

test("Device session deduplication, replaceExisting opt-out, bulk revokeAll, and stateless persistDevice=false login", async () => {
  const passcode = "WxtzAdmin2026!";
  const h = createHarness({ extra: { adminPasscode: passcode } });

  const stateless = await h.callOk("admin.login", { passcode, operatorId: "usr_admin_smoke", persistDevice: false }, { nowUtcMs: h.now });
  assert.equal(typeof stateless.token, "string");
  assert.equal(stateless.deviceId, undefined);
  assert.equal((await h.admin("admin.listDeviceSessions", {}, h.now + 100)).length, 0);

  const first = await h.admin("admin.issueDeviceSession", { deviceLabel: "杭州主控机 Win11", deviceType: "win11_helper" }, h.now + 1000);
  assert.equal(first.replacedDeviceIds, undefined);
  const second = await h.admin("admin.issueDeviceSession", { deviceLabel: "杭州主控机 Win11", deviceType: "win11_helper" }, h.now + 2000);
  assert.deepEqual(second.replacedDeviceIds, [first.deviceId]);
  const listAfterDedup = await h.admin("admin.listDeviceSessions", {}, h.now + 2500);
  assert.equal(listAfterDedup.filter((d: any) => d.active).length, 1);
  assert.equal(listAfterDedup.find((d: any) => d.deviceId === first.deviceId)?.revoked, true);
  assert.equal((await h.callErr("admin.overview", {}, { adminToken: first.token, nowUtcMs: h.now + 2600 })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.callErr("admin.refreshSession", { deviceId: first.deviceId, refreshToken: first.refreshToken }, { nowUtcMs: h.now + 2600 })).code, ERROR_CODES.FORBIDDEN);

  const otherLabel = await h.admin("admin.issueDeviceSession", { deviceLabel: "备用 Chrome 伴侣", deviceType: "chrome_ext" }, h.now + 3000);
  assert.equal(otherLabel.replacedDeviceIds, undefined);
  assert.equal((await h.admin("admin.listDeviceSessions", {}, h.now + 3100)).filter((d: any) => d.active).length, 2);

  const loginDev1 = await h.callOk("admin.login", { passcode, operatorId: "usr_admin_test", persistDevice: true, deviceLabel: "杭州主控机 Win11", deviceType: "win11_helper" }, { nowUtcMs: h.now + 3500 });
  assert.deepEqual(loginDev1.replacedDeviceIds, [second.deviceId]);
  assert.equal((await h.callErr("admin.overview", {}, { adminToken: second.token, nowUtcMs: h.now + 3600 })).code, ERROR_CODES.FORBIDDEN);

  const dupKept = await h.admin("admin.issueDeviceSession", { deviceLabel: "杭州主控机 Win11", deviceType: "win11_helper", replaceExisting: false }, h.now + 4000);
  assert.equal(dupKept.replacedDeviceIds, undefined);
  const activeBeforeBulk = (await h.admin("admin.listDeviceSessions", {}, h.now + 4100)).filter((d: any) => d.active);
  assert.equal(activeBeforeBulk.length, 3);
  assert.equal(activeBeforeBulk.filter((d: any) => d.name === "杭州主控机 Win11").length, 2);

  const bulk = await h.admin("admin.revokeDeviceSession", { revokeAll: true, keepDeviceId: dupKept.deviceId }, h.now + 5000);
  assert.equal(bulk.revoked, true);
  assert.equal(bulk.revokedCount, 2);
  assert.equal(bulk.keptDeviceId, dupKept.deviceId);
  assert.deepEqual(new Set(bulk.revokedDeviceIds), new Set([otherLabel.deviceId, loginDev1.deviceId]));
  const activeAfterBulk = (await h.admin("admin.listDeviceSessions", {}, h.now + 5100)).filter((d: any) => d.active);
  assert.deepEqual(activeAfterBulk.map((d: any) => d.deviceId), [dupKept.deviceId]);
  assert.equal((await h.callErr("admin.overview", {}, { adminToken: otherLabel.token, nowUtcMs: h.now + 5200 })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.callErr("admin.overview", {}, { adminToken: loginDev1.token, nowUtcMs: h.now + 5200 })).code, ERROR_CODES.FORBIDDEN);
  assert.ok(await h.callOk("admin.overview", {}, { adminToken: dupKept.token, nowUtcMs: h.now + 5200 }));
});

test("Bag stickers: auto-generation with prefix & CSV, same-day collision safety, low-stock <10 queue, solo/yarn replenish, and re-trigger on consumption", async () => {
  const h = createHarness();
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_low1", { weaverNo: "ZJ26101", realName: "林梅", regionCode: "jzh" }));
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_low2", { weaverNo: "GD26102", realName: "陈芳", regionCode: "south_central" }));
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_high", { weaverNo: "JS26103", realName: "王兰", regionCode: "jzh" }));
  const b1 = await h.admin("admin.generateBagStickers", { weaverId: "usr_w_high", qty: 12 });
  assert.deepEqual([b1.createdCount, b1.skippedCount, b1.weaverNo, b1.codes.length], [12, 0, "JS26103", 12]);
  assert.ok(b1.codes[0].startsWith("JS26103-B261125-001") && b1.csvContent.startsWith("code,weaverNo,weaverId,batchId\nJS26103-B261125-001,JS26103,usr_w_high,"));
  const b2 = await h.admin("admin.generateBagStickers", { weaverId: "usr_w_high", qty: 5 });
  assert.deepEqual([b2.createdCount, b2.codes[0], new Set([...b1.codes, ...b2.codes]).size], [5, "JS26103-B261125-013", 17]);
  await h.admin("admin.generateBagStickers", { weaverId: "usr_w_low1", qty: 3 });
  const snap1 = await h.admin("admin.getSettingsSnapshot");
  assert.deepEqual([snap1.bagStickers.bagStockTotal, snap1.bagStickers.lowStockQueue.length, snap1.bagStickers.lowStockQueue[0].weaverId, snap1.bagStickers.lowStockQueue[0].status, snap1.bagStickers.lowStockQueue[1].weaverId, snap1.bagStickers.lowStockQueue[1].remainingCount, snap1.bagStickers.lowStockQueue[1].status], [20, 2, "usr_w_low2", "pending", "usr_w_low1", 3, "pending"]);
  const repSolo = await h.admin("admin.recordBagStickerReplenish", { weaverId: "usr_w_low1", mode: "solo" });
  assert.deepEqual([repSolo.status, repSolo.createdCount, repSolo.remainingCountAfter, repSolo.codes.length], ["sent", 30, 33, 30]);
  assert.match(repSolo.csvContent, /^code,weaverNo,weaverId,batchId\nZJ26101-/);
  const repYarn = await h.admin("admin.recordBagStickerReplenish", { weaverId: "usr_w_low2", mode: "yarn", qty: 25 });
  assert.deepEqual([repYarn.status, repYarn.createdCount, repYarn.remainingCountAfter], ["sent", 25, 25]);
  const snap2 = await h.admin("admin.getSettingsSnapshot", {}, h.now + HOUR_MS);
  assert.equal(snap2.bagStickers.bagStockTotal, 75);
  const qLow1 = snap2.bagStickers.lowStockQueue.find((q: any) => q.weaverId === "usr_w_low1");
  const qLow2 = snap2.bagStickers.lowStockQueue.find((q: any) => q.weaverId === "usr_w_low2");
  assert.deepEqual([qLow1.status, qLow1.replenishMode, qLow2.status, qLow2.replenishMode], ["sent", "solo", "sent", "yarn"]);
  const low1Stickers = await h.db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: "usr_w_low1", status: "unused" });
  for (let i = 0; i < 28; i++) {
    await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_sim_${i}`, { assignedWeaverId: "usr_w_low1", status: "ready_to_ship" }));
    await patchDoc(h.db, COLLECTIONS.BAG_STICKERS, low1Stickers[i]!._id, { status: "bound", boundPackageId: `pkg_sim_${i}`, boundAt: h.now + 2 * HOUR_MS });
  }
  const qLow1After = (await h.admin("admin.getSettingsSnapshot", {}, h.now + 3 * HOUR_MS)).bagStickers.lowStockQueue.find((q: any) => q.weaverId === "usr_w_low1");
  assert.deepEqual([qLow1After.remainingCount, qLow1After.status], [5, "pending"]);
});

test("Live runtime enforcement: dispatchWindow, reviewSlaHours, horizons, cancelFreeHours, stall guards, stockClearDays, cooling, regional yarn ship, return advance, entity/mchId/taxBrake/rebind/warehouse/legal", async () => {
  const [t0730Cst, t1000Cst, t2130Cst] = ["2026-11-25T07:30:00+08:00", "2026-11-25T10:00:00+08:00", "2026-11-25T21:30:00+08:00"].map((s) => Date.parse(s)) as [number, number, number];
  assert.deepEqual([isWithinDispatchWindowCst(t0730Cst, "08:00", "21:00"), isWithinDispatchWindowCst(t1000Cst, "08:00", "21:00"), isWithinDispatchWindowCst(t2130Cst, "08:00", "21:00")], [false, true, false]);
  const h = createHarness({ now: t1000Cst });
  await seedCatalog(h.db, { now: h.now, products: true, styleOverrides: { standardMin: 120, yarnPoolAccrualFen: asFen(300) } });
  await h.admin("admin.updateSettings", {
    doudian: { driver: "doudian_openapi", shipPolicy: "manual", presaleCoolMin: 120, spotCoolMin: 15 },
    dispatch: { dispatchStart: "08:00", dispatchEnd: "21:00", reviewSlaHours: 5, miniappHorizonDays: 1, douyinHorizonDays: 2, cancelFreeHours: 2, stallPingHours: 8, stallReclaimHours: 2, stockClearDays: 3 },
    yarn: { skeinRedeemUnitFen: 500, minShipSkeins: 2, shippingFeeInProvFen: 300, shippingFeeCrossProvFen: 700 },
    settlementPolicy: { douyinReturnAdvanceBp: 7000 },
    finance: { legalEntityId: "ltd", monthlyRevenueTaxAlertFen: 100_000, taxBrakeFen: 200_000, solePropMonthlyCeilingFen: 500_000 },
    payment: { oldMchId: "MCH_OLD_01", newMchId: "MCH_LTD_99", selfShipReimbFen: 600 },
    authMigration: { allowOpenidRebind: true }, warehouse: { returnAddr: "浙江省杭州市余杭区良渚中心 9 号仓" }, legal: { contractVersion: "v2026.99" },
  });
  const snapCfg = await h.admin("admin.getSettingsSnapshot");
  assert.deepEqual([snapCfg.entity.activeMchId, snapCfg.entity.legalEntityId], ["MCH_LTD_99", "ltd"]);
  assert.deepEqual((await h.admin("admin.overview")).taxPolicy, { monthlyRevenueTaxAlertFen: 100_000, taxBrakeFen: 200_000, solePropMonthlyCeilingFen: 500_000 });
  const wLegId = (await h.weaver("oid_w_leg", "auth.login", { phone: "13800110001", nickname: "协议测试织女" })).user._id as string;
  await h.db.insert(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(wLegId, { stage: "pending_contract", sampleShippingMode: "self_dropoff" }));
  assert.equal((await h.weaver("oid_w_leg", "weaver.signContract", {})).contractVersion, "v2026.99");
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, asUserId(wLegId), () => true, (u) => ({ ...u, acceptingOrders: false }));
  assert.equal((await h.weaver("oid_w_leg_new_company_mp", "auth.login", { phone: "13800110001" })).user._id, wLegId);
  const wSampleId = (await h.weaver("oid_w_sample", "auth.login", { phone: "13800110002", nickname: "寄样测试" })).user._id as string;
  await h.db.insert(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(wSampleId, { stage: "sample_inspect" }));
  await h.weaver("oid_w_sample", "weaver.scheduleSampleShipment", { mode: "auto_pickup", contactName: "张织女", contactPhone: "13800110002", province: "浙江省", city: "杭州市", district: "西湖区", detail: "学院路 1 号" });
  const lastPickup = h.ports.logs.pickups.at(-1);
  assert.ok(lastPickup && "receiver" in lastPickup && lastPickup.receiver.detail === "浙江省杭州市余杭区良渚中心 9 号仓");
  await h.admin("admin.setConfig", { key: "recruit", value: { activeRecruitRegions: ["jzh", "south_central"] } });
  const { userId: w1Id } = await onboardWeaver(h, { openid: "oid_w_rt1", phone: "13800110003", weaverNo: "ZJ26111", pool: "live", markSynced: true });
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w1Id, () => true, (u) => ({ ...u, dailyCapacityMin: 200, doudianShopId: "D1" }));
  const { userId: w2Id } = await onboardWeaver(h, { openid: "oid_w_rt2", phone: "13800110004", weaverNo: "GD26112", province: "广东省", city: "深圳市", pool: "live", markSynced: true });
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w2Id, () => true, (u) => ({ ...u, dailyCapacityMin: 200, doudianShopId: "D2" }));
  const slotSnap = await h.admin("admin.getSettingsSnapshot");
  assert.deepEqual([slotSnap.entity.d1SlotsUsed, slotSnap.entity.d2SlotsUsed], [1, 1]);
  assert.equal((await h.buyer("oid_b_hor", "buyer.checkSellability", { productId: "prod_mto_01", qty: 1 })).sellable, true);
  assert.equal((await h.buyer("oid_b_hor", "buyer.checkSellability", { productId: "prod_mto_01", qty: 2 })).sellable, false);
  await h.admin("admin.updateSettings", { dispatch: { miniappHorizonDays: 2 } });
  assert.equal((await h.buyer("oid_b_hor", "buyer.checkSellability", { productId: "prod_mto_01", qty: 2 })).sellable, true);
  await h.admin("admin.updateSettings", { dispatch: { miniappHorizonDays: 1 } });
  const plan2d = await h.admin("admin.liveSafeStockPlan", {});
  await h.admin("admin.updateSettings", { dispatch: { douyinHorizonDays: 4 } });
  assert.ok((await h.admin("admin.liveSafeStockPlan", {}))["TZ-SASA-01"].craftCapacity > plan2d["TZ-SASA-01"].craftCapacity);
  await h.admin("admin.updateSettings", { dispatch: { douyinHorizonDays: 2 } });
  const copilotSnap = await h.admin("admin.getCopilotStateSnapshot");
  assert.deepEqual([copilotSnap.doudianSettings.driver, copilotSnap.doudianSettings.shipPolicy, copilotSnap.doudianSettings.presaleCoolMin, copilotSnap.doudianSettings.spotCoolMin], ["doudian_openapi", "manual", 120, 15]);
  await h.admin("admin.commitDouyinCsv", { confirmZeroRefundsToday: true, orderRows: [mkDyRow("DY_COOL_PRE_1", { maskedName: "甲*", maskedPhone: "138****0001" })] });
  await h.admin("admin.commitDouyinCsv", { confirmZeroRefundsToday: true, saleMode: "spot", orderRows: [mkDyRow("DY_COOL_SPOT_1", { maskedName: "乙*", maskedPhone: "138****0002" })] });
  await h.admin("admin.updateSettings", { doudian: { presaleCoolMin: 0 } });
  await h.admin("admin.commitDouyinCsv", { confirmZeroRefundsToday: true, orderRows: [mkDyRow("DY_COOL_ZERO_1", { province: "广东省", city: "深圳市", maskedName: "丙*", maskedPhone: "138****0003" })] });
  const allPkgs = await h.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online" });
  const byExt = (ext: string) => allPkgs.find((p) => p.externalOrderIds.includes(ext))!;
  assert.deepEqual([byExt("DY_COOL_PRE_1").dispatchableAt, byExt("DY_COOL_SPOT_1").dispatchableAt, byExt("DY_COOL_ZERO_1").dispatchableAt], [h.now + 120 * MINUTE_MS, h.now + 15 * MINUTE_MS, h.now]);
  const nightTick = await h.cron("cron.dispatchTick", {}, t2130Cst);
  assert.deepEqual([nightTick.outsideDispatchWindow, nightTick.promotedConfirming, nightTick.dispatchedCount, (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, byExt("DY_COOL_SPOT_1")._id))?.status], [true, 3, 0, "waiting_dispatch"]);
  const tNextMorning = t1000Cst + DAY_MS;
  const dayTick = await h.cron("cron.dispatchTick", {}, tNextMorning);
  assert.ok(dayTick.outsideDispatchWindow === undefined && dayTick.dispatchedCount >= 2);
  const offeredPkgs = await h.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "offered" });
  assert.equal(offeredPkgs.length, 2);
  const openidFor = (wid: string) => (wid === w1Id ? "oid_w_rt1" : "oid_w_rt2");
  const [pkgOffer1, pkgOffer2] = [offeredPkgs[0]!, offeredPkgs[1]!];
  await h.weaver(openidFor(pkgOffer1.assignedWeaverId!), "weaver.respondOffer", { packageId: pkgOffer1._id, decision: "accept" }, tNextMorning + 1000);
  const relPenalty = await h.weaver(openidFor(pkgOffer1.assignedWeaverId!), "weaver.releaseOrder", { packageId: pkgOffer1._id }, tNextMorning + 1000 + 3 * HOUR_MS);
  assert.deepEqual([relPenalty.penaltyApplied, (await h.db.get<UserDoc>(COLLECTIONS.USERS, pkgOffer1.assignedWeaverId!))?.creditScore], [0, 100]);
  await h.weaver(openidFor(pkgOffer2.assignedWeaverId!), "weaver.respondOffer", { packageId: pkgOffer2._id, decision: "accept" }, tNextMorning + 2000);
  const submitAt = tNextMorning + 5000;
  const subRes = await h.weaver(openidFor(pkgOffer2.assignedWeaverId!), "weaver.submitFinishedWork", { packageId: pkgOffer2._id, photoSlots: { frontOnScaleCard: "cloud://front_sla.jpg", sidePlumpness: "cloud://side_sla.jpg" }, imageHashes: ["sla_h1", "sla_h2"] }, submitAt);
  assert.equal((await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, subRes.reviewId))?.slaDeadlineAt, submitAt + 5 * HOUR_MS);
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_stall_cfg", { status: "making", assignedWeaverId: w1Id, queueSeq: 1, acceptedAt: tNextMorning, lastProgressAt: tNextMorning }));
  assert.equal((await h.cron("cron.fiveMinuteWatchdog", {}, tNextMorning + 8 * HOUR_MS + 1000)).offers.promptedStalls, 1);
  assert.equal((await h.cron("cron.fiveMinuteWatchdog", {}, tNextMorning + 10 * HOUR_MS + 2000)).offers.reclaimedStalls, 1);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_stall_cfg")))?.status, "waiting_dispatch");
  await h.db.insert(COLLECTIONS.WEAVER_STOCK, mkStock(w1Id, "TZ-SASA-01", { availableQty: 2, oldestCreatedAt: tNextMorning - 4 * DAY_MS }));
  assert.equal((await h.cron("cron.dailyDueAndStockAlert", {}, tNextMorning)).staleStockDocIds.length, 1);
  await h.db.put(COLLECTIONS.ADDRESSES, mkAddr("addr_zj_1", w1Id, "weaver_send", { province: "浙江省", city: "杭州市" }));
  await h.db.put(COLLECTIONS.ADDRESSES, mkAddr("addr_gd_1", w2Id, "weaver_send", { province: "广东省", city: "深圳市" }));
  for (const wid of [w1Id, w2Id]) await seedDoc(h.db, COLLECTIONS.WEAVER_ACCOUNTS, { _id: weaverAccountId(wid), userId: wid, depositFen: asFen(0), payableBalanceFen: asFen(0), yarnPoolBalanceFen: asFen(5000), version: 1, updatedAt: h.now });
  assert.equal((await h.weaver("oid_w_rt1", "weaver.submitYarnClaim", { sendAddrId: "addr_zj_1", items: [{ yarnCode: "YARN-WHITE-01", qty: 2 }] })).shippingFeeFen, 300);
  assert.equal((await h.weaver("oid_w_rt2", "weaver.submitYarnClaim", { sendAddrId: "addr_gd_1", items: [{ yarnCode: "YARN-WHITE-01", qty: 2 }] })).shippingFeeFen, 700);
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_dy_ret_cfg", { channel: "douyin_online", status: "signed", assignedWeaverId: w1Id, legalEntityId: "ltd", itemsSnapshot: [{ skuCode: asSkuCode("TZ-SASA-01"), skuName: "sasa", qty: 1, saleType: "made_to_order", standardMin: 120, yarnBomSnapshot: [{ yarnCode: asYarnCode("YARN-WHITE-01"), consumedG: 20 }], materialCostFen: asFen(176), craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(300), weaverShipShareFen: asFen(300) }] })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_dy_ret_cfg", { fulfillMode: "douyin_online", status: "signed", trackingNo: "ZT_DY_RET_CFG", pickedUpAt: h.now - 2 * DAY_MS, updatedAt: h.now - DAY_MS })],
  ]);
  const retRes = await h.admin("admin.recordDouyinReturnAtStation", { packageId: "pkg_dy_ret_cfg" });
  assert.deepEqual([retRes.advanceFen, retRes.remainingBalanceFen], [1400, 600]);
  await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_tax_ltd_1", { legalEntityId: "ltd", status: "paid", totalPaidFen: asFen(210_000), paidAt: h.now, createdAt: h.now }));
  const pubRes = await h.admin("admin.publishUnifiedCatalogItem", { skuCode: "TZ-SASA-01", title: "手工钩织原创小兔挂件礼盒装", patternId: "pat_sasa_01", standardMin: 120, yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }], craftFeeFen: 2000, yarnPoolAccrualFen: 300, priceFen: 5800 });
  assert.deepEqual([pubRes.taxBrake.brakeLevel, pubRes.taxBrake.craftCapQty], ["hard_stop", 0]);
  const { addrId: bAddrId } = await seedBuyerWithAddr(h, "oid_b_mch", "13900110099");
  await h.admin("admin.updateSettings", { dispatch: { miniappHorizonDays: 5 } });
  assert.equal((await h.buyer("oid_b_mch", "buyer.createOrder", { productId: "prod_mto_01", receiverAddrId: bAddrId, qty: 1 })).payment.mchId, "MCH_LTD_99");
});

test("F3B3 admin endpoints: listWeavers, toggleStyleEnrollment, getRecruitAdminState, getAnalyticsSummary & overview extensions", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const { userId: wId } = await onboardWeaver(h, { openid: "oid_f3b3_w1", phone: "13800990001", weaverNo: "ZJ26888", pool: "live", markSynced: true });
  const wList1 = await h.admin("admin.listWeavers", {});
  assert.deepEqual([wList1.d1SlotsUsed, wList1.weavers.length, wList1.weavers[0].certifiedStyles], [1, 1, []]);
  await h.admin("admin.toggleStyleEnrollment", { weaverId: wId, skuCode: "TZ-PAPA-01", certified: true });
  assert.deepEqual((await h.admin("admin.listWeavers", {})).weavers[0].certifiedStyles, ["TZ-PAPA-01"]);
  await h.admin("admin.toggleStyleEnrollment", { weaverId: wId, skuCode: "TZ-PAPA-01", certified: false });
  assert.deepEqual((await h.admin("admin.listWeavers", {})).weavers[0].certifiedStyles, []);
  const waitUid = (await h.weaver("oid_f3b3_wait", "auth.login", { phone: "13800990002", nickname: "候补织女" })).user._id as string;
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, asUserId(waitUid), () => true, (u) => ({ ...u, regionCode: "jzh" }));
  await h.db.insert(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(waitUid, { stage: "wait_capacity" }));
  const recruitState = await h.admin("admin.getRecruitAdminState", {});
  assert.deepEqual([recruitState.passPercentile, recruitState.waitingByRegion.jzh], [30, [waitUid]]);
  await h.admin("admin.commitDouyinCsv", { confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 3_600_000, orderRows: [mkDyRow("DY_F3B3_COOL_1", { qty: 2, paidFen: 11600, maskedName: "王*", maskedPhone: "138****8888" })] });
  const ov = await h.admin("admin.overview", {});
  assert.deepEqual([ov.d1SlotsUsed, ov.coolingOrders.length, ov.coolingOrders[0].externalOrderIds[0], Array.isArray(ov.inTransitPackages), Array.isArray(ov.settledBatches)], [1, 1, "DY_F3B3_COOL_1", true, true]);
  const analytics = await h.admin("admin.getAnalyticsSummary", {});
  assert.ok(analytics.styleMetrics.some((m: { skuCode: string; soldQty: number }) => m.skuCode === "TZ-SASA-01" && m.soldQty === 2) && analytics.auditLogs.length >= 2);
  await h.admin("admin.upsertYarn", { _id: "YARN-WHITE-01", name: "奶白", brand: "江南线厂", itemType: "yarn", isBase12: true, isMaterialPack: false, unitWeightG: 50, unitCostFen: 400, supplierId: "SUP_JZH_01", supplierSkuCode: "JZH-4P-001", status: "out_of_stock" });
  assert.ok((await h.admin("admin.listCatalogStudioAssets", {})).yarns.some((y: { _id: string; status: string }) => y._id === "YARN-WHITE-01" && y.status === "out_of_stock"));
  assert.equal((await h.admin("admin.upsertPattern", { _id: "pat_vid_test", skuCode: "TZ-SASA-01", version: 1, status: "approved", parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "环起6X", stitchCount: 6, videoId: "vid_magic_ring" }] }] })).parts[0].steps[0].videoId, "vid_magic_ring");
  await h.db.insert(COLLECTIONS.SETTLEMENT_BATCHES, { _id: asSettlementBatchId("batch_paid_reg_01"), batchDate: "2026-12-08", payeeCount: 1, totalAmountFen: asFen(2800), items: [], status: "paid", createdAt: h.now, paidAt: h.now });
  assert.ok((await h.admin("admin.overview", {})).settledBatches.some((b: { _id: string; status: string }) => b._id === "batch_paid_reg_01" && b.status === "paid"));
  const upserted = await h.admin("admin.upsertWeaverProfile", {
    userId: "usr_e2e_unit_01", phone: "13900099001", realName: "单测织女甲", weaverNo: "ZJ26991", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "pending_sync",
    bankName: "招商银行杭州分行", bankCardNo: "6214830011229901",
    sendAddress: { contactName: "单测织女甲", contactPhone: "13800138000", province: "浙江省", city: "杭州市", district: "富阳区", detail: "测试路88号1幢" },
    stockBySku: { "TZ-SASA-01": 2 },
  });
  assert.deepEqual([upserted.user.weaverNo, upserted.user.doudianAddressAlias, upserted.user.bankCardLast4, "bankCardEncrypted" in upserted.user, upserted.stockCount], ["ZJ26991", "D1-ZJ26991-单测织女甲", "9901", false, 2]);
  await h.adminErr("admin.upsertWeaverProfile", { userId: "usr_e2e_unit_02", phone: "13900099002", realName: "冲突织女", weaverNo: "ZJ26991", sendAddress: { province: "浙江省", city: "杭州市", district: "富阳区", detail: "测试路2号" } });
});

function wrapInterleavingDb(db: DbAdapter, onAtomic: () => void): DbAdapter {
  return new Proxy(db, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (prop === "atomicUpdate" || prop === "insert" || prop === "get" || prop === "put") {
        return async (...args: unknown[]) => {
          if (prop === "atomicUpdate") onAtomic();
          await Promise.resolve();
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
}

test("PR-07a: single-source reserved CONFIG key protection, empty defaults, and concurrent alertWebhook + ordinary config updates", async () => {
  const h = createHarness();
  const hardExpected: ReadonlyArray<readonly [string, string]> = [
    ["dispatchTickLock", "lease"],
    ["settlementBatchLock", "lease"],
    ["weaverNo_ZJ26001", "sequence"],
    ["weaverSeq_ZJ26", "sequence"],
    ["yarn_prepaid_bal:usr_w1", "legacy_capital"],
    ["yarn_prepaid_used:pkg_1", "legacy_capital"],
    ["yarn_prepaid_ret:pkg_2", "legacy_capital"],
    ["admin_device_session:dev_01020304", "device_session"],
    ["ledgerReconcileCheckpoint", "system_internal"],
    ["analyticsSnapshot", "system_internal"],
    ["alertWebhook", "system_internal"],
    ["bag_sticker_replenish:usr_w1", "system_internal"],
    ["yarnExport_20261201", "system_internal"],
    ["samplePickupResched_usr_w1", "system_internal"],
  ];
  const scopedExpected: ReadonlyArray<readonly [string, string, string]> = [
    ["dailyReconcile", "system_internal", "system_cron"],
    ["recruitGate", "system_internal", "system_cron"],
    ["workstationHeartbeat", "system_internal", "workstation"],
    ["dailyReconcileWebhook_20261201", "system_internal", "system_cron"],
    ["dailyDueWebhook_20261201", "system_internal", "system_cron"],
    ["cronFailWebhook_dispatchTick", "system_internal", "system_cron"],
    ["cronExhaustedWebhook_dispatchTick", "system_internal", "system_cron"],
  ];

  for (const [key, cat] of hardExpected) {
    assert.deepEqual(classifyReservedConfigKey(key), { category: cat, hardProtected: true }, `hard key ${key}`);
    assert.equal(isHardProtectedConfigKey(key), true, `isHardProtectedConfigKey(${key})`);
    assert.equal((await h.adminErr("admin.setConfig", { key, value: { spoof: true } })).code, ERROR_CODES.FORBIDDEN);
    assert.equal((await h.adminErr("admin.getConfig", { key })).code, ERROR_CODES.FORBIDDEN);
    await assert.rejects(
      () => mergeSystemConfig(h.db, key, { spoof: true }, h.now, undefined, "system_cron"),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
  }
  const spoofedCronToken = signAdminJwt({ sub: "system_cron", role: "admin", exp: h.now + HOUR_MS }, h.secret);
  const spoofedWsToken = signAdminJwt({ sub: "workstation", role: "admin", exp: h.now + HOUR_MS }, h.secret);
  assert.deepEqual(classifyReservedConfigKey("cronJob_dispatchTick"), { category: "lease", hardProtected: false, allowedWriters: ["system_cron"] });
  assert.equal((await h.adminErr("admin.setConfig", { key: "cronJob_dispatchTick", value: { spoof: true } })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.callErr("admin.setConfig", { key: "cronJob_dispatchTick", value: { spoof: true } }, { adminToken: spoofedCronToken })).code, ERROR_CODES.FORBIDDEN);
  await assert.rejects(
    () => mergeSystemConfig(h.db, "cronJob_dispatchTick", { spoof: true }, h.now, undefined, "usr_admin_01"),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );
  await assert.rejects(
    () => mergeSystemConfig(h.db, "cronJob_dispatchTick", { spoof: true }, h.now, undefined, "system_cron"),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );
  for (const [key, cat, authorizedActor] of scopedExpected) {
    const policy = classifyReservedConfigKey(key);
    assert.equal(policy?.category, cat);
    assert.equal(policy?.hardProtected, false);
    assert.equal((await h.adminErr("admin.setConfig", { key, value: { spoof: true } })).code, ERROR_CODES.FORBIDDEN);
    assert.equal((await h.callErr("admin.setConfig", { key, value: { spoof: true } }, { adminToken: spoofedCronToken })).code, ERROR_CODES.FORBIDDEN);
    assert.equal((await h.callErr("admin.setConfig", { key, value: { spoof: true } }, { adminToken: spoofedWsToken })).code, ERROR_CODES.FORBIDDEN);
    await assert.rejects(
      () => mergeSystemConfig(h.db, key, { spoof: true }, h.now, undefined, "usr_admin_01"),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    const allowedDoc = await mergeSystemConfig(h.db, key, { ok: true }, h.now, undefined, authorizedActor);
    assert.equal(allowedDoc._id, key);
  }
  for (const ordinaryKey of ["doudian", "dispatch", "finance", "custom_flag"]) {
    assert.equal(classifyReservedConfigKey(ordinaryKey), null);
    assert.equal(isHardProtectedConfigKey(ordinaryKey), false);
  }

  const [emptyDoudian, emptyDispatch, emptyYarn, emptyPayment, emptyFinance] = await Promise.all([
    getTypedConfig(h.db, "doudian"),
    getTypedConfig(h.db, "dispatch"),
    getTypedConfig(h.db, "yarn"),
    getTypedConfig(h.db, "payment"),
    getTypedConfig(h.db, "finance"),
  ]);
  assert.deepEqual([emptyDoudian.driver, emptyDoudian.shipPolicy, emptyDoudian.presaleCoolMin, emptyDoudian.spotCoolMin], ["ego_cdp", "dual", 120, 30]);
  assert.deepEqual([emptyDispatch.dispatchStart, emptyDispatch.dispatchEnd, emptyDispatch.reviewSlaHours], ["08:00", "21:00", 2]);
  assert.deepEqual([emptyYarn.skeinRedeemUnitFen, emptyYarn.shippingFeeInProvFen], [510, undefined]);
  assert.deepEqual([emptyPayment.mchId, emptyPayment.selfShipReimbFen, emptyFinance.legalEntityId], [undefined, 500, undefined]);
  const prevEnvHook = process.env.WXTZ_ALERT_WEBHOOK_URL;
  delete process.env.WXTZ_ALERT_WEBHOOK_URL;
  try {
    assert.deepEqual(await readMaskedCloudAlertWebhook(h.db), { enabled: true, hasUrl: false, maskedUrl: "", source: "none" });
    assert.equal(await resolveCloudAlertWebhookUrl(h.db), "");
    process.env.WXTZ_ALERT_WEBHOOK_URL = "https://open.feishu.cn/open-apis/bot/v2/hook/env-default-hook";
    assert.equal((await readMaskedCloudAlertWebhook(h.db)).source, "env");
    assert.equal(await resolveCloudAlertWebhookUrl(h.db), "https://open.feishu.cn/open-apis/bot/v2/hook/env-default-hook");
  } finally {
    if (prevEnvHook === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL;
    else process.env.WXTZ_ALERT_WEBHOOK_URL = prevEnvHook;
  }

  let atomicCalls = 0;
  const interleavingDb = wrapInterleavingDb(h.db, () => { atomicCalls += 1; });
  const hookUrl1 = "https://open.feishu.cn/open-apis/bot/v2/hook/pr07a-concurrent-init";
  await Promise.all([
    saveCloudAlertWebhookConfig(interleavingDb, { url: hookUrl1 }, h.now + 10, "adm_a"),
    saveCloudAlertWebhookConfig(interleavingDb, { enabled: false }, h.now + 20, "adm_b"),
  ]);
  const afterInitRace = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "alertWebhook");
  assert.deepEqual(afterInitRace?.value, { url: hookUrl1, enabled: false });
  assert.ok(atomicCalls >= 2, "saveCloudAlertWebhookConfig must use atomicUpdate rather than blind get+put");

  const hookUrl2 = "https://open.feishu.cn/open-apis/bot/v2/hook/pr07a-concurrent-update";
  await Promise.all([
    saveCloudAlertWebhookConfig(interleavingDb, { url: hookUrl2 }, h.now + 30, "adm_a"),
    saveCloudAlertWebhookConfig(interleavingDb, { enabled: true }, h.now + 40, "adm_b"),
  ]);
  const afterUpdateRace = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "alertWebhook");
  assert.deepEqual(afterUpdateRace?.value, { url: hookUrl2, enabled: true });

  await Promise.all([
    mergeSystemConfig(interleavingDb, "dispatch", { reviewSlaHours: 4 }, h.now + 50, undefined, "adm_a", { ordinaryOnly: true }),
    mergeSystemConfig(interleavingDb, "dispatch", { stockClearDays: 9 }, h.now + 60, undefined, "adm_b", { ordinaryOnly: true }),
  ]);
  const mergedDisp = await getTypedConfig(h.db, "dispatch");
  assert.deepEqual([mergedDisp.reviewSlaHours, mergedDisp.stockClearDays, mergedDisp.dispatchStart], [4, 9, "08:00"]);

  for (const blockedKey of ["admin_device_session:dev_1", "alertWebhook", "settlementBatchLock", "weaverNo_ZJ26001", "yarn_prepaid_bal:u1", "dailyReconcile"]) {
    await assert.rejects(
      () => upsertConfigDocAtomic(h.db, blockedKey, () => ({ _id: blockedKey, value: { hacked: true }, updatedAt: h.now })),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
  }

  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "warehouse",
    value: { fullAddress: "浙江省杭州市滨江区旧完整地址", detail: "旧详情" },
    updatedAt: h.now,
  });
  await Promise.all([
    updateAdminSettings(interleavingDb, { body: { warehouse: { fullAddress: "浙江省杭州市滨江区新完整地址" } }, adminSub: "adm_a", now: h.now + 70 }),
    updateAdminSettings(interleavingDb, { body: { warehouse: { detail: "江南大道99号新详情" } }, adminSub: "adm_b", now: h.now + 80 }),
  ]);
  const whPartial = await getTypedConfig(h.db, "warehouse");
  assert.deepEqual([whPartial.fullAddress, whPartial.detail], ["浙江省杭州市滨江区新完整地址", "江南大道99号新详情"]);

  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "warehouse",
    value: { contactName: "张三", contactPhone: "13800138000", province: "浙江省", city: "杭州市", district: "滨江区", detail: "江南大道1号" },
    updatedAt: h.now + 90,
  });
  await Promise.all([
    updateAdminSettings(interleavingDb, { body: { warehouse: { contactName: "李四" } }, adminSub: "adm_a", now: h.now + 100 }),
    updateAdminSettings(interleavingDb, { body: { warehouse: { contactPhone: "13900139000" } }, adminSub: "adm_b", now: h.now + 110 }),
  ]);
  const whFull = await getTypedConfig(h.db, "warehouse");
  assert.deepEqual([whFull.contactName, whFull.contactPhone], ["李四", "13900139000"]);

  await mergeSystemConfig(h.db, "finance", { legalEntityId: "ltd" }, h.now + 120, undefined, "adm_a", { ordinaryOnly: true });
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "payment",
    value: { selfShipReimbFen: 500, oldMchId: "MCH_OLD_01", newMchId: "" },
    updatedAt: h.now + 120,
  });
  await Promise.all([
    updateAdminSettings(interleavingDb, { body: { payment: { oldMchId: "MCH_OLD_02" } }, adminSub: "adm_a", now: h.now + 130 }),
    updateAdminSettings(interleavingDb, { body: { payment: { newMchId: "MCH_LTD_99" } }, adminSub: "adm_b", now: h.now + 140 }),
  ]);
  const payAfterRace = await getTypedConfig(h.db, "payment");
  assert.deepEqual([payAfterRace.oldMchId, payAfterRace.newMchId, payAfterRace.mchId], ["MCH_OLD_02", "MCH_LTD_99", "MCH_LTD_99"]);
});