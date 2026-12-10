import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { COLLECTIONS, asFen, classifyDoudianPreDispatchAction, type OrderDoc, type OrderPackageDoc, type ShipmentDoc } from "@wxtz/shared";
import { dispatchCloudAction } from "@wxtz/cloud";
import { encodePairingCode, isAllowedAdminBridgeTabUrl } from "../core/autonomy.ts";
import { DEFAULT_COPILOT_SETTINGS, DOUDIAN_PAGE_URLS } from "../core/types.ts";
import {
  ALARM_DAILY_CLOCK, AUTOPILOT_STATE_KEY, PENDING_BRIDGE_PAIR_KEY,
  getLiveState, handleAlarmEvent, loadDailyProgress, loadPendingBridgePair, loadSettings,
  pauseAutopilot, resetStateStoreMemoryForTest,
} from "../background/runtime.ts";
import { handleBackgroundMessage, handleDoudianTabUpdated } from "../background/serviceWorker.ts";
import { captureShippedWaybillsBestEffort, runDispatchWave } from "../background/workflows/dispatchWave.ts";
import { queryAftersalesForOrdersAndFlagMakingAlerts, runAutoOrderSync, runAutoReconcile } from "../background/workflows/syncAndReconcile.ts";
import { parseOnlinePostRowItems } from "../content/onlinePost.ts";
import { classifyAftersaleStage, handleCapGoodsStockDownward, handleQueryAftersalesByOrders } from "../content/scrapers.ts";
import { renderExceptionCard } from "../sidepanel/renderCockpit.ts";
import {
  FakeElement, PKG_DIR, installMockChromeEnv, jsonResp, mkAuthedStorage, mkCloudFixture, mkComplete,
  mkDispatchGroup, mkEmptySnapshot, mkOrderPkg, mkPrepareRes, mkShipmentDoc, mkTable, mkWeaverDoc,
  withCloudMap, withFakeDom,
} from "./_helpers.ts";

test("S-01: Multi-SKU order row parses unambiguous sub-orders cleanly and flags ambiguous multi-SKU rows without fabricating totalQty on SKU #1", () => {
  const base = { totalCell: "共 3 件", amountCell: "¥147.00", recvCell: "周*，138****0001 浙江省杭州市西湖区", noteCell: "", timeCell: "2026/12/09 10:00:00", nowMs: Date.parse("2026-12-09T12:00:00+08:00") };
  const amb = parseOnlinePostRowItems({ ...base, extId: "6941000000000001001", noteCell: "暂无备注", goodsCell: "【钩织花】商家编码：TZ-A01 默认×1 | 【钩织花】商家编码：TZ-B02 默认×2", fullText: "6941000000000001001 | 商家编码：TZ-A01 ×1 | 商家编码：TZ-B02 ×2 | 共 3 件 | ¥147.00" });
  assert.deepEqual([amb.items.length, amb.items[0]!.skuCode, amb.items[0]!.qty, amb.items[0]!.doudianRiskTags?.includes("多SKU合单需核对")], [1, "TZ-A01", 1, true]);
  assert.match(amb.items[0]!.buyerNote ?? "", /多SKU合单需核对/);
  assert.equal(classifyDoudianPreDispatchAction({ buyerNote: amb.items[0]!.buyerNote, doudianRiskTags: amb.items[0]!.doudianRiskTags }), "hold_for_review");
  assert.ok(amb.warnings.some((w) => w.includes("TZ-A01") && w.includes("TZ-B02")));

  const noQty = parseOnlinePostRowItems({ ...base, extId: "6941000000000001002", totalCell: "共 4 件", amountCell: "¥196.00", recvCell: "林*，139****0002 江苏省苏州市", goodsCell: "商家编码：TZ-A01 商家编码：TZ-B02", fullText: "6941000000000001002 | 商家编码：TZ-A01 商家编码：TZ-B02 | 共 4 件" });
  assert.deepEqual([noQty.items[0]!.qty, noQty.items[0]!.doudianRiskTags?.includes("多SKU合单需核对")], [1, true]);

  const un = parseOnlinePostRowItems({ ...base, extId: "6941000000000001003", recvCell: "王*，137****0003 浙江省宁波市", goodsCell: "商家编码：TZ-A01 ×1 商品单ID:6941000000000001011 | 商家编码：TZ-B02 ×2 商品单ID:6941000000000001012", subItemTexts: ["商家编码：TZ-A01 ×1 ¥49.00 商品单ID:6941000000000001011", "商家编码：TZ-B02 ×2 ¥98.00 商品单ID:6941000000000001012"], fullText: "6941000000000001003 | 共 3 件" });
  assert.deepEqual(un.items.map((i) => [i.externalOrderId, i.parentExternalOrderId, i.skuCode, i.qty]), [["6941000000000001011", "6941000000000001003", "TZ-A01", 1], ["6941000000000001012", "6941000000000001003", "TZ-B02", 2]]);
  assert.equal(un.warnings.length, 0);

  const single = parseOnlinePostRowItems({ ...base, extId: "6941000000000001004", recvCell: "陈*，136****0004 浙江省杭州市", goodsCell: "【钩织花】商家编码：TZ-A01 默认", fullText: "6941000000000001004 | 商家编码：TZ-A01 | 共 3 件" });
  assert.deepEqual([single.items.length, single.items[0]!.skuCode, single.items[0]!.qty, single.items[0]!.doudianRiskTags], [1, "TZ-A01", 3, undefined]);
});

test("S-03: P0_CANCEL_UNPICKED_WAYBILL confirms pickup cancellation to cloud and transitions cancel_pickup_pending out in real cloud", async () => {
  const { db, now, ctx } = mkCloudFixture();
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkOrderPkg(now, { _id: "pkg_cancel_1", orderIds: ["ord_cancel_1"], externalOrderIds: ["6941000000000003001"], aftersaleState: "cancel_pickup_pending", assignedWeaverId: "usr_w_cancel_1" }));
  await db.insert(COLLECTIONS.ORDERS, { _id: "ord_cancel_1", channel: "douyin_online", externalOrderId: "6941000000000003001", skuCode: "TZ-01", qty: 1, totalPaidFen: asFen(4900), buyerShipFeeFen: asFen(0), status: "paid", paidAt: now, createdAt: now, updatedAt: now } satisfies OrderDoc);
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipmentDoc(now, { _id: "ship_pkg_cancel_1", packageId: "pkg_cancel_1", trackingNo: "YD_CANCEL_1" }));

  const confirmCalls: any[] = [];
  await withCloudMap({
    "admin.getCopilotStateSnapshot": mkEmptySnapshot({ urgentCancelShipments: [
      { packageId: "pkg_cancel_1", externalOrderIds: ["6941000000000003001"], trackingNo: "YD_CANCEL_1", reason: "买家确认退单" },
      { packageId: "pkg_cancel_2", externalOrderIds: ["6941000000000003002"], trackingNo: "YD_PICKED_2", reason: "买家确认退单" },
    ] }),
    "admin.confirmDouyinPickupCancelled": async (p) => (confirmCalls.push(p), p.packageId === "pkg_cancel_1" ? dispatchCloudAction(ctx, "admin.confirmDouyinPickupCancelled", p) : { outcome: p.outcome }),
  }, async () => {
    installMockChromeEnv({
      storage: mkAuthedStorage(), reset: true,
      tabCmds: {
        P0_SCRAPE_ONLINE_POST_PENDING: () => ({ rows: [], warnings: [], completeness: mkComplete() }),
        P0_CANCEL_UNPICKED_WAYBILL: (cmd) => cmd.payload.externalOrderId === "6941000000000003001"
          ? { cancelled: true, reason: "已自动取消未揽收寄件（预扣 ¥3.50 自动退回）" }
          : { cancelled: false, reason: "快递员已扫描揽收，禁止自动取消寄件" },
      },
    });
    assert.equal((await runAutoOrderSync()).ok, true);
    assert.equal(confirmCalls.length, 2);
    assert.deepEqual([confirmCalls[0].packageId, confirmCalls[0].trackingNo, confirmCalls[0].outcome, confirmCalls[1].packageId, confirmCalls[1].outcome], ["pkg_cancel_1", "YD_CANCEL_1", "cancelled", "pkg_cancel_2", "already_picked_up"]);
    const updated = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_cancel_1");
    assert.deepEqual([updated?.status, updated?.aftersaleState], ["cancelled_made", "resolved"]);
  });
});

test("S-05: Aftersale stage classification (pending_review vs confirmed), closedOrderIds exclusion & <=500 chunked commit", async () => {
  for (const [st, raw, exp] of [
    ["refunded", "退款成功", "confirmed"], ["refunding", "待平台介入", "confirmed"], ["refunding", "仲裁中", "confirmed"],
    ["refunding", "待买家退货", "confirmed"], ["refunding", "退货中", "confirmed"], ["refunding", "待商家收货", "confirmed"],
    ["refunding", "退款中", "confirmed"], ["refunding", "待商家处理", "pending_review"], ["refunding", "待商家审核", "pending_review"], ["refunding", "退款申请中", "pending_review"],
  ] as const) assert.equal(classifyAftersaleStage(st, raw), exp);

  const root = new FakeElement("div"), { table, tbody } = mkTable(["订单信息", "售后状态"]);
  const mkRow = (oid: string, st: string) => new FakeElement("tr", { children: [new FakeElement("td", { textContent: `订单编号：${oid}` }), new FakeElement("td", { textContent: st })] });
  tbody.append(mkRow("6941000000000005001", "待商家处理"), mkRow("6941000000000005002", "待平台介入"), mkRow("6941000000000005003", "买家已撤销"), mkRow("6941000000000005004", "买家已撤销"), mkRow("6941000000000005004", "退款成功"));
  root.append(table);
  await withFakeDom(root, async () => {
    const q = await handleQueryAftersalesByOrders({ orderIds: ["6941000000000005001", "6941000000000005002", "6941000000000005003", "6941000000000005004"] });
    const byId = new Map(q.rows.map((r) => [r.externalOrderId, r]));
    assert.deepEqual([byId.get("6941000000000005001")?.stage, byId.get("6941000000000005002")?.stage, byId.get("6941000000000005004")?.stage, byId.get("6941000000000005004")?.refundStatus, q.closedOrderIds], ["pending_review", "confirmed", "confirmed", "refunded", ["6941000000000005003"]]);
  });

  const commitCalls: any[] = [];
  await withCloudMap({ "admin.commitDouyinCsv": (p) => (commitCalls.push(p), { autoUnfrozenCount: 1 }) }, async () => {
    const many = Array.from({ length: 520 }, (_, i) => `694100000000005${String(i).padStart(4, "0")}`), activeId = many[0]!;
    installMockChromeEnv({
      storage: mkAuthedStorage(), reset: true,
      tabCmds: {
        P0_QUERY_AFTERSALES_BY_ORDERS: (cmd) => ({
          queried: true,
          rows: cmd.payload.orderIds.includes(activeId) ? [{ externalOrderId: activeId, refundStatus: "refunding", stage: "pending_review", rawStatusText: "待商家处理" }] : [],
          closedOrderIds: cmd.payload.orderIds.filter((id: string) => id !== activeId),
          completeness: mkComplete({ explicitEmptyStateVisible: false }),
        }),
      },
    });
    await queryAftersalesForOrdersAndFlagMakingAlerts({ ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.tok" }, many, { syncToBackend: true });
    assert.deepEqual([commitCalls.length, commitCalls[0].refundRows.length, commitCalls[0].refundRows[0].stage, commitCalls[0].closedRefundExternalIds.length, commitCalls[1].closedRefundExternalIds.length, commitCalls[0].closedRefundExternalIds.includes(activeId)], [2, 1, "pending_review", 500, 19, false]);
  }, { ok: true, data: { found: false } });
});

test("S-08: Immediate per-weaver waybill upload happens before next weaver, and submittedOrderIds are NOT cleared when cloud import fails", async () => {
  const [O1, O2] = ["6941000000000008001", "6941000000000008002"];
  const groups = [mkDispatchGroup("usr_w81", "ZJ26801", O1), mkDispatchGroup("usr_w82", "ZJ26802", O2)], timeline: string[] = [];
  let failUpload = false;
  await withCloudMap({
    "admin.listDoudianDispatchQueue": { groups, addressTodos: [] },
    "admin.importDouyinLogistics": (p) => failUpload ? jsonResp({ ok: false, code: "INTERNAL", message: "transient cloud outage" }, 500) : (timeline.push(`upload:${(p.rows ?? []).map((r: any) => r.externalOrderId).join(",")}`), { pickupScheduledUpdated: p.rows.length }),
  }, async () => {
    installMockChromeEnv({
      storage: mkAuthedStorage({ autopilotMode: "full_auto", minPaceDelayMs: 1500, maxPaceDelayMs: 1500 }), reset: true,
      tabCmds: {
        P0_PREPARE_DISPATCH_GROUP: (cmd) => (timeline.push(`prepare:${cmd.payload.weaverNo}`), mkPrepareRes(cmd)),
        P0_VERIFY_AND_SUBMIT_DISPATCH: (cmd) => (timeline.push(`submit:${cmd.payload.weaverNo}`), { submitted: true, reason: "ok", report: { selectedCarrierText: "韵达快递", estimatedFreightFen: 320 } }),
        P0_QUERY_AFTERSALES_BY_ORDERS: () => ({ rows: [], queried: true, completeness: mkComplete() }),
        P0_SCRAPE_SHIPPED_WAYBILLS: (cmd) => ({ rows: (cmd.payload?.orderIds ?? [O1, O2]).map((id: string) => ({ trackingNo: `YD_${id.slice(-4)}`, externalOrderIds: [id], carrierLabel: "韵达快递" })) }),
      },
    });
    assert.equal((await runDispatchWave()).ok, true);
    const [u1, p2, u2] = [timeline.indexOf(`upload:${O1}`), timeline.indexOf("prepare:ZJ26802"), timeline.indexOf(`upload:${O2}`)];
    assert.ok(u1 >= 0 && p2 >= 0 && u2 >= 0 && u1 < p2);
    assert.equal(getLiveState().submittedOrderIds?.length ?? 0, 0);

    Object.assign(getLiveState(), { submittedAny: true, submittedOrderIds: [O1] });
    failUpload = true;
    await captureShippedWaybillsBestEffort({ ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.tok" }, 1, { maxAttempts: 1 });
    assert.deepEqual([getLiveState().submittedOrderIds, getLiveState().submittedAny], [[O1], true]);
    failUpload = false;
    await captureShippedWaybillsBestEffort({ ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.tok" }, 1, { maxAttempts: 1 });
    assert.deepEqual([getLiveState().submittedOrderIds, getLiveState().submittedAny], [[], false]);
  });
});

test("S-11: autoReship records reship in cloud even when newTrackingNo is delayed, preventing next-cycle re-cancel loop", async () => {
  const { db, now, ctx } = mkCloudFixture(), EXT_ID = "6941000000000011001";
  const weaver = mkWeaverDoc(now, { _id: "usr_w_reship_11" }), pkg = mkOrderPkg(now, { _id: "pkg_reship_11", doudianShopId: "D1", orderIds: ["ord_reship_11"], externalOrderIds: [EXT_ID], assignedWeaverId: weaver._id });
  await db.insert(COLLECTIONS.USERS, weaver);
  await db.insert(COLLECTIONS.ORDER_PACKAGES, pkg);
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipmentDoc(now, { _id: "ship_pkg_reship_11", packageId: pkg._id, trackingNo: "YD_OLD_11", reshipRequestedAt: now - 60_000, reshipReason: "快递员爽约", updatedAt: now - 60_000 }));
  await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: `douyin_online:${EXT_ID}`, orderId: "ord_reship_11", packageId: pkg._id, createdAt: now });

  const recorded: any[] = [];
  await withCloudMap({
    "admin.getCopilotStateSnapshot": (p) => dispatchCloudAction(ctx, "admin.getCopilotStateSnapshot", p),
    "admin.recordAutoReship": (p) => (recorded.push(p), dispatchCloudAction(ctx, "admin.recordAutoReship", p)),
    "admin.importDouyinLogistics": (p) => dispatchCloudAction(ctx, "admin.importDouyinLogistics", p),
  }, async () => {
    installMockChromeEnv({
      storage: mkAuthedStorage({ autopilotMode: "full_auto", enableZeroHumanAutoReship: true }), reset: true,
      tabCmds: {
        P0_SCRAPE_ONLINE_POST_PENDING: () => ({ rows: [], warnings: [], completeness: mkComplete() }),
        P0_SCRAPE_SHIPPED_WAYBILLS: () => ({ rows: [] }),
        P0_QUERY_AFTERSALES_BY_ORDERS: () => ({ rows: [], queried: true, completeness: mkComplete() }),
        P0_CANCEL_AND_RESHIP_ORDER: () => ({ reshipped: true, waybillPending: true, newCarrierCode: "jtexpress", reason: "重约已提交，新运单号将在下周期自动补回传" }),
      },
    });
    assert.equal((await runAutoOrderSync()).ok, true);
    assert.deepEqual([recorded.length, recorded[0].newTrackingNo.startsWith("PENDING_RESHIP_"), recorded[0].newCarrierCode], [1, true, "jtexpress"]);
    const nextSnap = await dispatchCloudAction(ctx, "admin.getCopilotStateSnapshot", { doudianShopId: "D1" });
    assert.deepEqual([nextSnap.ok, (nextSnap as any).data.autoReshipTasks.length, (nextSnap as any).data.pickupTrackingOrderIds.includes(EXT_ID)], [true, 0, true]);
    assert.equal((await dispatchCloudAction(ctx, "admin.importDouyinLogistics", { rows: [{ externalOrderId: EXT_ID, trackingNo: "JT_REAL_998877", carrierCode: "jtexpress" }] })).ok, true);
    const updatedShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, "ship_pkg_reship_11");
    assert.deepEqual([updatedShip?.trackingNo, updatedShip?.carrierCode], ["JT_REAL_998877", "jtexpress"]);
  });
});

test("A-01: Strict adminBridge allowlist rejects arbitrary *.tcloudbaseapp.com and requires operator confirmation on cross-origin pairing", async () => {
  assert.ok(!JSON.stringify(JSON.parse(fs.readFileSync(path.join(PKG_DIR, "manifest.json"), "utf8"))).includes("https://*.tcloudbaseapp.com/*"));
  assert.deepEqual([isAllowedAdminBridgeTabUrl("https://evil-tenant-999.tcloudbaseapp.com/admin"), isAllowedAdminBridgeTabUrl("https://gengduomi-d2gx44r3jda1fb1c4-1440904924.tcloudbaseapp.com/admin/index.html")], [false, true]);
  const prod = "https://gengduomi-d2gx44r3jda1fb1c4-1440904924.ap-shanghai.app.tcloudbase.com/wxtz-api", local = "http://127.0.0.1:3880/wxtz-api";
  const code = encodePairingCode({ endpointUrl: local, deviceId: "dev_0123456789abcdef", refreshToken: "wxtzrt_cross_origin_secret_token_99" });
  let [refreshCalls, syncCalls] = [0, 0];

  await withCloudMap({
    "admin.refreshSession": () => (refreshCalls++, { token: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiIsImV4cCI6MTk5OTk5OTk5OTAwMH0.sig_new", expiresAt: Date.now() + 12 * 3_600_000, sub: "usr_admin", deviceId: "dev_0123456789abcdef", refreshToken: "wxtzrt_rotated_9999999999999999", refreshExpiresAt: Date.now() + 30 * 86_400_000 }),
    "admin.getCopilotStateSnapshot": () => (syncCalls++, mkEmptySnapshot()),
  }, async () => {
    const storage = mkAuthedStorage({ endpointUrl: prod, adminToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiIsImV4cCI6MTk5OTk5OTk5OTAwMH0.sig_prod", deviceId: "dev_aaaa1111bbbb2222", refreshToken: "wxtzrt_prod_refresh_token_123456" });
    installMockChromeEnv({ storage, extId: "wave6-ext-id", reset: true });
    assert.equal((await handleBackgroundMessage({ type: "BG_ADMIN_BRIDGE_PAIR", payload: { pairingCode: code } }, { id: "wave6-ext-id", tab: { url: "https://attacker-12345.tcloudbaseapp.com/index.html" } })).ok, false);
    assert.equal(refreshCalls, 0);

    const pending = await handleBackgroundMessage({ type: "BG_ADMIN_BRIDGE_PAIR", payload: { pairingCode: code } }, { id: "wave6-ext-id", tab: { url: "https://gengduomi-d2gx44r3jda1fb1c4-1440904924.tcloudbaseapp.com/admin/index.html" } });
    assert.deepEqual([pending.ok, (pending.data as any)?.pendingConfirmation, refreshCalls, syncCalls, (await loadSettings()).endpointUrl, (await loadPendingBridgePair())?.targetEndpointUrl, Boolean(storage[PENDING_BRIDGE_PAIR_KEY])], [true, true, 0, 0, prod, local, true]);
    const exc = getLiveState().exceptions.find((e) => e.id === "system:pending_bridge_pair");
    assert.ok(exc);
    const html = renderExceptionCard(exc!);
    assert.match(html, /data-exc-act="approve-bridge-pair"/);
    assert.match(html, /data-exc-act="reject-bridge-pair"/);

    assert.equal((await handleBackgroundMessage({ type: "BG_RESOLVE_PENDING_BRIDGE_PAIR", payload: { approve: false } }, { id: "wave6-ext-id" })).ok, true);
    assert.deepEqual([(await loadSettings()).endpointUrl, await loadPendingBridgePair()], [prod, null]);

    await handleBackgroundMessage({ type: "BG_ADMIN_BRIDGE_PAIR", payload: { pairingCode: code } }, { id: "wave6-ext-id", tab: { url: "http://127.0.0.1:3880/admin/" } });
    assert.equal((await handleBackgroundMessage({ type: "BG_RESOLVE_PENDING_BRIDGE_PAIR", payload: { approve: true } }, { id: "wave6-ext-id" })).ok, true);
    assert.deepEqual([refreshCalls, (await loadSettings()).endpointUrl, await loadPendingBridgePair()], [1, local, null]);
  });
});

test("F-04: runAutoReconcile sends per-line un-aggregated shipping bills with stable billKeys (zero Day-1 double-counting)", async () => {
  const { db, now, ctx } = mkCloudFixture();
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipmentDoc(now, { _id: "ship_f04_1", packageId: "pkg_f04_1", trackingNo: "JT_F04_001", carrierCode: "jtexpress", status: "in_transit" }));
  let billRows: any[] = [];
  const batches: any[][] = [];
  await withCloudMap({ "admin.reconcileDouyinShippingBills": (p) => (batches.push(p.bills), dispatchCloudAction(ctx, "admin.reconcileDouyinShippingBills", p)) }, async () => {
    installMockChromeEnv({
      storage: mkAuthedStorage(), reset: true,
      tabCmds: { P0_SCRAPE_PARCEL_CENTER_DOM: () => ({ rows: [], completeness: mkComplete() }), P0_SCRAPE_SHIPPING_BILLS_DOM: () => ({ rows: billRows, completeness: mkComplete({ explicitEmptyStateVisible: false }) }) },
    });
    billRows = [{ trackingNo: "JT_F04_001", amountFen: 180, feeType: "配送费（预扣）", settlementTimestamp: "2026-12-08 10:00", billId: "B1" }];
    await runAutoReconcile(true);
    assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, "ship_f04_1"))?.shippingCostFen, 180);
    billRows = [...billRows, { trackingNo: "JT_F04_001", amountFen: 100, feeType: "配送费（续重补差）", settlementTimestamp: "2026-12-09 08:00", billId: "B2" }];
    await runAutoReconcile(true);
    assert.deepEqual([batches[1]!.length, batches[1]![0].billKey, batches[1]![1].billKey, (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, "ship_f04_1"))?.shippingCostFen], [2, "JT_F04_001|id:B1", "JT_F04_001|id:B2", 280]);
  });
});

test("Q-03: ALARM_DAILY_CLOCK stamps dateKey only after clean completion, and cold-start tabs.onUpdated hydrates before recovery", async () => {
  const [cst0935, cst1540] = [Date.parse("2026-12-09T09:35:00+08:00"), Date.parse("2026-12-09T15:40:00+08:00")];
  const storage = mkAuthedStorage({ autopilotEnabled: true, reconcileTimeCst: "09:30", dispatchTimeCst: "15:30" });
  installMockChromeEnv({ storage, tabUrl: DOUDIAN_PAGE_URLS.online_post, reset: true });
  const okFn = async () => ({ ok: true });

  await handleAlarmEvent({ name: ALARM_DAILY_CLOCK, scheduledTime: cst0935 }, { runAutoOrderSync: okFn, runDispatchWave: okFn, runAutoReconcile: async () => { await pauseAutopilot("paused_captcha", { id: "captcha:reconcile", kind: "captcha", severity: "critical", title: "滑块", detail: "滑块" }); return { ok: false, summary: "paused" }; } }, cst0935);
  assert.equal((await loadDailyProgress(cst0935)).reconcileDateKey, undefined);

  Object.assign(getLiveState(), { phase: "idle", exceptions: [] });
  await handleAlarmEvent({ name: ALARM_DAILY_CLOCK, scheduledTime: cst0935 }, { runAutoOrderSync: okFn, runAutoReconcile: async () => ({ ok: true, summary: "done" }), runDispatchWave: okFn }, cst0935);
  assert.equal((await loadDailyProgress(cst0935)).reconcileDateKey, "2026-12-09");

  await handleAlarmEvent({ name: ALARM_DAILY_CLOCK, scheduledTime: cst1540 }, { runAutoOrderSync: okFn, runAutoReconcile: okFn, runDispatchWave: async () => { await pauseAutopilot("paused_auth_expired", { id: "auth:expired", kind: "auth_expired", severity: "critical", title: "过期", detail: "过期" }); return { ok: false }; } }, cst1540);
  assert.deepEqual([(await loadDailyProgress(cst1540)).dispatchAttemptedDateKey, storage[AUTOPILOT_STATE_KEY].phase], [undefined, "paused_auth_expired"]);

  resetStateStoreMemoryForTest();
  assert.equal(getLiveState().phase, "idle");
  assert.equal(await handleDoudianTabUpdated(101, { status: "complete" }, { url: DOUDIAN_PAGE_URLS.online_post }), true);
  assert.deepEqual([getLiveState().phase, getLiveState().exceptions.some((e) => e.id === "auth:expired")], ["idle", false]);
});

test("Q-05: Aftersale virtual scroll + accurate truncatedByMaxPages, truncated pending skips vanished inference, 20-order batch chunking, and accurate flag sync", async () => {
  const root = new FakeElement("div"), scroller = new FakeElement("div", { className: "aurora-table-body", scrollHeight: 600, clientHeight: 200, overflowY: "auto" });
  const { table, tbody } = mkTable(["订单信息", "售后状态"]);
  const mkRow = (oid: string, st: string) => new FakeElement("tr", { children: [new FakeElement("td", { textContent: `订单编号：${oid}` }), new FakeElement("td", { textContent: st })] });
  const renderSlice = () => { tbody.children = []; tbody.append(scroller.scrollTop < 120 ? mkRow("6941000000000009001", "退款成功") : mkRow("6941000000000009002", "待商家处理")); };
  scroller.onScroll = renderSlice; renderSlice(); scroller.append(table);
  root.append(scroller, new FakeElement("li", { className: "aurora-pagination-next", attrs: { "aria-label": "下一页" } }));
  await withFakeDom(root, async () => {
    const res = await handleQueryAftersalesByOrders({ orderIds: ["6941000000000009001", "6941000000000009002"], maxPages: 1 });
    assert.deepEqual([res.rows.map((r) => r.externalOrderId).sort(), res.completeness.truncatedByMaxPages], [["6941000000000009001", "6941000000000009002"], true]);
  });

  const batchSizes: number[] = [];
  installMockChromeEnv({ storage: mkAuthedStorage(), reset: true, tabCmds: { P0_QUERY_AFTERSALES_BY_ORDERS: (cmd) => (batchSizes.push(cmd.payload.orderIds.length), { queried: true, rows: [], closedOrderIds: [], completeness: mkComplete() }) } });
  await queryAftersalesForOrdersAndFlagMakingAlerts({ ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.tok" }, Array.from({ length: 45 }, (_, i) => `694100000000009${String(i).padStart(4, "0")}`), { syncToBackend: false });
  assert.deepEqual(batchSizes, [20, 20, 5]);

  let aftersaleQueries = 0;
  const syncedFlags: any[] = [];
  await withCloudMap({
    "admin.getCopilotStateSnapshot": mkEmptySnapshot({
      knownActiveExternalOrderIds: ["6941000000000009101", "6941000000000009102"],
      flagSyncTasks: [1, 2, 3].map((n) => ({ packageId: `pkg_f${n}`, externalOrderIds: [`694100000000000920${n}`], flagColor: "yellow" })),
    }),
    "admin.recordSyncedDoudianFlags": (p) => (syncedFlags.push(...(p.items ?? [])), { updatedCount: p.items.length }),
  }, async () => {
    installMockChromeEnv({
      storage: mkAuthedStorage({ enableInternalFlagSync: true }), reset: true,
      tabCmds: {
        P0_SCRAPE_ONLINE_POST_PENDING: () => ({ rows: [{ externalOrderId: "6941000000000009101", skuCode: "TZ-01", qty: 1, paidFen: 4900, province: "浙江省", city: "杭州市", maskedName: "周*", maskedPhone: "138****0001" }], warnings: [], completeness: mkComplete({ explicitEmptyStateVisible: false, hasNextPageButton: true, pagesScraped: 3, truncatedByMaxPages: true }) }),
        P0_QUERY_AFTERSALES_BY_ORDERS: () => (aftersaleQueries++, { queried: true, rows: [], completeness: mkComplete() }),
        P1_APPLY_INTERNAL_FLAGS: () => ({ applied: true, count: 1, matchedOrderIds: ["6941000000000009201"], reason: "ok" }),
      },
    });
    assert.deepEqual([(await runAutoOrderSync()).ok, aftersaleQueries, syncedFlags], [true, 0, [{ packageId: "pkg_f1", flagColor: "yellow" }]]);
  });
});

test("Q-07: handleCapGoodsStockDownward searches by SKU and resets to page 1 so SKUs on pages 1..N-1 are never missed", async () => {
  const mkStockDom = () => {
    let saved = "";
    const root = new FakeElement("div"), { table, tbody } = mkTable(["商品信息", "总库存"]);
    const dlg = new FakeElement("div", { attrs: { role: "dialog" }, textContent: "编辑库存" }); dlg.visible = false;
    const inp = new FakeElement("input", { attrs: { placeholder: "库存改为" } });
    dlg.append(inp, new FakeElement("button", { textContent: "保存", onClick: () => { saved = inp.value; dlg.visible = false; } }));
    const render = (rows: Array<{ sku: string; stock: number }>) => {
      tbody.children = [];
      for (const r of rows) tbody.append(new FakeElement("tr", { children: [new FakeElement("td", { textContent: `商家编码：${r.sku}` }), new FakeElement("td", { textContent: String(r.stock), children: [new FakeElement("button", { textContent: "编辑", onClick: () => { dlg.visible = true; } })] })] }));
    };
    return { root, table, dlg, render, getSaved: () => saved };
  };
  {
    const s = mkStockDom(), qInp = new FakeElement("input", { attrs: { placeholder: "请输入商家编码" } });
    s.render([{ sku: "TZ-P3", stock: 12 }]);
    s.root.append(qInp, new FakeElement("button", { textContent: "查询", onClick: () => { if (qInp.value.trim().toUpperCase() === "TZ-P1") s.render([{ sku: "TZ-P1", stock: 20 }]); } }), s.table, s.dlg);
    await withFakeDom(s.root, async () => { const c = await handleCapGoodsStockDownward({ skuCode: "TZ-P1", targetSafeStock: 8 }); assert.deepEqual([c.capped, c.previousStock, c.targetSafeStock, s.getSaved()], [true, 20, 8, "8"]); }, { href: DOUDIAN_PAGE_URLS.goods_list });
  }
  {
    const s = mkStockDom(); let page = 2;
    const p1 = new FakeElement("li", { className: "aurora-pagination-item aurora-pagination-item-1", attrs: { title: "1" }, textContent: "1" });
    const p2 = new FakeElement("li", { className: "aurora-pagination-item aurora-pagination-item-active", attrs: { title: "2" }, textContent: "2" });
    const renderPage = () => { p1.className = `aurora-pagination-item aurora-pagination-item-1${page === 1 ? " aurora-pagination-item-active" : ""}`; p2.className = `aurora-pagination-item${page === 2 ? " aurora-pagination-item-active" : ""}`; s.render([page === 1 ? { sku: "TZ-P1", stock: 15 } : { sku: "TZ-P2", stock: 9 }]); };
    p1.onClick = () => { page = 1; renderPage(); }; renderPage(); s.root.append(s.table, p1, p2, s.dlg);
    await withFakeDom(s.root, async () => { const c = await handleCapGoodsStockDownward({ skuCode: "TZ-P1", targetSafeStock: 5 }); assert.deepEqual([c.capped, c.previousStock, s.getSaved()], [true, 15, "5"]); }, { href: DOUDIAN_PAGE_URLS.goods_list });
  }
});

test("Wave2 P0-7: full_auto dispatch and autoReship fail closed on incomplete or active-refund aftersale checks", async () => {
  const [O_DISP, O_RESHIP] = ["6941000000000090001", "6941000000000090002"];
  let [submitCalls, reshipCalls] = [0, 0];
  await withCloudMap({
    "admin.listDoudianDispatchQueue": { groups: [mkDispatchGroup("usr_w99", "ZJ26999", O_DISP)], addressTodos: [] },
    "admin.getCopilotStateSnapshot": mkEmptySnapshot({ autoReshipTasks: [{ packageId: "pkg_reship_failclosed", externalOrderIds: [O_RESHIP], weaverId: "usr_w99", weaverNo: "ZJ26999", doudianAddressAlias: "D1-ZJ26999-周试", trackingNo: "YD_OLD_99", failedCarrierCode: "yunda", excludedCarriers: ["yunda"], blockedCarriers: [], preferJdUrgentRelay: false, reason: "未上门" }] }),
  }, async () => {
    installMockChromeEnv({
      storage: mkAuthedStorage({ autopilotMode: "full_auto", enableZeroHumanAutoReship: true }), reset: true,
      tabCmds: {
        P0_PREPARE_DISPATCH_GROUP: (cmd) => mkPrepareRes(cmd),
        P0_QUERY_AFTERSALES_BY_ORDERS: (cmd) => (cmd.payload?.orderIds ?? []).includes(O_RESHIP)
          ? { queried: true, rows: [{ externalOrderId: O_RESHIP, refundStatus: "refunding", rawStatusText: "仅退款待处理" }], completeness: mkComplete({ explicitEmptyStateVisible: false }) }
          : { queried: true, rows: [], completeness: mkComplete({ tableHeaderPresent: false, explicitEmptyStateVisible: false, pagesScraped: 0 }) },
        P0_VERIFY_AND_SUBMIT_DISPATCH: () => (submitCalls++, { submitted: true, reason: "ok", report: {} }),
        P0_CANCEL_AND_RESHIP_ORDER: () => (reshipCalls++, { reshipped: true, reason: "ok", newTrackingNo: "JT_999" }),
        P0_SCRAPE_ONLINE_POST_PENDING: () => ({ rows: [], warnings: [], completeness: mkComplete() }),
      },
    });
    assert.deepEqual([(await runDispatchWave()).ok, submitCalls], [false, 0]);
    resetStateStoreMemoryForTest();
    assert.deepEqual([(await runAutoOrderSync()).ok, reshipCalls], [true, 0]);
  });
});
