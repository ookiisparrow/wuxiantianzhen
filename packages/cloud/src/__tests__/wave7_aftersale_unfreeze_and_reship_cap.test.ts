import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_RESHIP_MAX_COUNT, COLLECTIONS, HOUR_MS, asAddressId, asOrderId, asUserId,
  type AddressDoc, type ExternalOrderIndexDoc, type OrderPackageDoc,
} from "@wxtz/shared";
import { commitDouyinImport, getDoudianCopilotStateSnapshot } from "../services/douyinCsv.ts";
import { sweepOffersAndStalledPackages } from "../services/dispatch.ts";
import { externalOrderIndexId } from "../kit/ids.ts";
import { T0, createHarness, mkPkg, mkShipment, mkWeaver, putMany, seedCatalog } from "./_helpers.ts";

test("Wave 7 [M5-06]: closed aftersale unfreezing making package resets lastProgressAt and clears stallPromptedAt", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const w = mkWeaver("usr_w7_m506", { weaverNo: "ZJ26711", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const pkg = mkPkg("pkg_w7_m506", {
    channel: "douyin_online", doudianShopId: "D1", externalOrderIds: ["DY_W7_506"],
    assignedWeaverId: w._id, status: "making", queueSeq: 1,
    acceptedAt: T0 - 48 * HOUR_MS, lastProgressAt: T0 - 48 * HOUR_MS, stallPromptedAt: T0 - 10 * HOUR_MS,
    aftersaleState: "pending_review", aftersaleOrderIds: ["DY_W7_506"], orderAftersaleMap: { DY_W7_506: "pending_review" },
  });
  const idx: ExternalOrderIndexDoc = { _id: externalOrderIndexId("douyin_online", "DY_W7_506"), orderId: asOrderId("ord_w7_506"), packageId: pkg._id, createdAt: T0 - 48 * HOUR_MS };
  await putMany(h.db, [[COLLECTIONS.USERS, w], [COLLECTIONS.ORDER_PACKAGES, pkg], [COLLECTIONS.EXTERNAL_ORDER_INDEX, idx]]);

  const imp = await commitDouyinImport(h.db, {
    orderRows: [], refundRows: [], closedRefundExternalIds: ["DY_W7_506"],
    dispatchableAtMs: T0, nowUtcMs: T0,
  });
  assert.equal(imp.autoUnfrozenCount, 1);
  const afterUnfreeze = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  assert.equal(afterUnfreeze?.aftersaleState, undefined);
  assert.equal(afterUnfreeze?.lastProgressAt, T0, "unfreezing making package must reset lastProgressAt to now");
  assert.equal(afterUnfreeze?.stallPromptedAt, undefined, "unfreezing making package must clear stallPromptedAt");

  // 5 minutes later, watchdog must NOT reclaim this freshly unfrozen package!
  const sw = await sweepOffersAndStalledPackages(h.db, T0 + 5 * 60_000);
  assert.equal(sw.reclaimedStalls, 0);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.status, "making");
});

test("Wave 7 [M4-06 & M5-07 cloud]: autoReshipTasks includes expectedSenderAddress & respects AUTO_RESHIP_MAX_COUNT=2, and heartbeat returns pendingCancelPickupPackageIds", async () => {
  assert.equal(AUTO_RESHIP_MAX_COUNT, 2);
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const addr: AddressDoc = {
    _id: asAddressId("addr_w7_send"), ownerUserId: asUserId("usr_w7_reship"), type: "weaver_send",
    contactName: "林姨", contactPhone: "13800137701", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路7号",
    isDefault: true, createdAt: T0, updatedAt: T0,
  };
  const w = mkWeaver("usr_w7_reship", {
    weaverNo: "ZJ26721", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
    doudianAddressAlias: "D1-ZJ26721-林姨", defaultSendAddrId: addr._id,
  });
  // autoReshipCount=1 should STILL qualify (< 2), while autoReshipCount=2 must NOT qualify
  const pkgCanReship2 = mkPkg("pkg_w7_r2", {
    channel: "douyin_online", doudianShopId: "D1", externalOrderIds: ["DY_W7_R2"],
    assignedWeaverId: w._id, status: "ready_to_ship",
  });
  const shipCanReship2 = mkShipment(pkgCanReship2._id, {
    fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "ZT_W7_R2",
    carrierCode: "zhongtong", autoReshipCount: 1, reshipRequestedAt: T0 - HOUR_MS,
  });
  const pkgCapped = mkPkg("pkg_w7_cap", {
    channel: "douyin_online", doudianShopId: "D1", externalOrderIds: ["DY_W7_CAP"],
    assignedWeaverId: w._id, status: "ready_to_ship",
  });
  const shipCapped = mkShipment(pkgCapped._id, {
    fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "JT_W7_CAP",
    carrierCode: "jtexpress", autoReshipCount: 2, reshipRequestedAt: T0 - HOUR_MS,
  });
  const pkgCancel = mkPkg("pkg_w7_canc", {
    channel: "douyin_online", doudianShopId: "D1", externalOrderIds: ["DY_W7_CANC"],
    assignedWeaverId: w._id, status: "ready_to_ship", aftersaleState: "cancel_pickup_pending",
  });
  await putMany(h.db, [
    [COLLECTIONS.ADDRESSES, addr], [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, pkgCanReship2], [COLLECTIONS.SHIPMENTS, shipCanReship2],
    [COLLECTIONS.ORDER_PACKAGES, pkgCapped], [COLLECTIONS.SHIPMENTS, shipCapped],
    [COLLECTIONS.ORDER_PACKAGES, pkgCancel],
  ]);

  const snap = await getDoudianCopilotStateSnapshot(h.db, { shopId: "D1", nowUtcMs: T0 });
  const t2 = snap.autoReshipTasks.find((t) => t.packageId === pkgCanReship2._id);
  assert.ok(t2, "autoReshipCount=1 must qualify when AUTO_RESHIP_MAX_COUNT=2");
  assert.deepEqual(t2?.expectedSenderAddress, { province: "浙江省", city: "杭州市", contactPhoneLast4: "7701" });
  assert.equal(snap.autoReshipTasks.find((t) => t.packageId === pkgCapped._id), undefined, "autoReshipCount=2 must NOT qualify");

  const hb = await h.admin("admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: true });
  assert.ok(Array.isArray(hb.pendingCancelPickupPackageIds) && hb.pendingCancelPickupPackageIds.includes(pkgCancel._id));
});
