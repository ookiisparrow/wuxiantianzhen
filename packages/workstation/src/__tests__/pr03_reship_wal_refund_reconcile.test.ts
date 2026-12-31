import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { COLLECTIONS, asPackageId, asTrackingNo, type OrderPackageDoc, type ShipmentDoc } from "@wxtz/shared";
import {
  InMemoryDb,
  buildDoudianDispatchQueue,
  commitDouyinImport,
  createMockExternalPorts,
  dispatchCloudAction,
  externalOrderIndexId,
  shipmentId,
  signAdminJwt,
} from "@wxtz/cloud";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import {
  reconcilePendingDispatchWalCore,
  reconcileWalAfterParcelsImport,
} from "../drivers/dispatchWalReconciler.ts";
import {
  DispatchWalStuckError,
  loadDispatchCheckpoints,
  upsertDispatchCheckpoint,
} from "../stateStore.ts";
import {
  makeGoodSnap,
  makeMockCloud,
  makeTransport,
  withEngine,
  withTempDir,
} from "./_helpers.ts";

const T0 = Date.UTC(2026, 11, 14, 3, 0, 0);

function makeParcelCapture(rows: Array<{ orderId: string; trackingNo: string; carrierName?: string; pickupTimeSec?: number }>) {
  return {
    pageUrl: "https://fxg.jinritemai.com/ffa/mexpress/parcel/list",
    finalUrl: "https://fxg.jinritemai.com/ffa/mexpress/parcel/list",
    responses: [
      {
        url: "/parcel/package/list",
        status: 200,
        body: {
          code: 0,
          data: {
            list: rows.map((r) => ({
              orderList: [{ skuOrderId: r.orderId }],
              trackNo: r.trackingNo,
              packageState: r.pickupTimeSec ? 2 : 1,
              packageStateDesc: r.pickupTimeSec ? "已揽收" : "待揽收",
              expressName: r.carrierName ?? "中通快递",
              ...(r.pickupTimeSec ? { collectTime: r.pickupTimeSec } : {}),
            })),
            total: rows.length,
          },
        },
      },
    ],
    pagesCaptured: 1,
    truncated: false,
    authRedirected: false,
    captchaDetected: false,
    captureMethod: "passive_cdp" as const,
    stopReason: "completed" as const,
  };
}

test("PR-03 #13(a): Phase A1 reship WAL hitting INVALID_STATE_TRANSITION cancels T2 via optional cancelScheduledPickup, calls recordAutoReshipCancelOnly, and clears WAL", async () => {
  await withTempDir("wxtz-pr03-wal-13a-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "wal.json");
    upsertDispatchCheckpoint(walPath, {
      checkpointKey: "reship:pkg_13a",
      packageId: "pkg_13a",
      weaverId: "usr_w_1",
      weaverNo: "ZJ001",
      targetOrderIds: ["695300000001"],
      status: "pending_waybill_upload",
      trackingNos: ["T2_CANCEL_ME"],
      waybills: [{ externalOrderId: "695300000001", trackingNo: "T2_CANCEL_ME", carrierCode: "zto" }],
      failedCarrierCode: "yunda",
      updatedAt: T0,
    });

    const calls: string[] = [];
    const cloud = makeMockCloud({
      "admin.recordAutoReship": () => {
        calls.push("recordAutoReship");
        throw new Error("[INVALID_STATE_TRANSITION] 该包裹存在进行中的售后或退单，禁止自动换发新快递");
      },
      "admin.recordAutoReshipCancelOnly": (p) => {
        calls.push(`recordAutoReshipCancelOnly:${String(p.packageId)}`);
        // Simulate already cancelled_made returning INVALID_STATE_TRANSITION (must be ignored!)
        throw new Error("[INVALID_STATE_TRANSITION] 当前包裹状态 cancelled_made 不允许释放已撤件运单");
      },
      "admin.importDouyinLogistics": () => {
        calls.push("importDouyinLogistics");
        return { pickupScheduledUpdated: 1 };
      },
    });

    const cancelledArgs: Array<{ externalOrderId: string; trackingNo: string; weaverNo?: string }> = [];
    await reconcilePendingDispatchWalCore({
      walPath,
      forceReconcile: false,
      nowFn: () => T0 + 5_000,
      cloud,
      captureParcelCenter: async () => {
        calls.push("captureParcelCenter");
        return makeParcelCapture([]);
      },
      assertMatchedParcelJson: (cap) => cap.responses,
      cancelScheduledPickup: async (p) => {
        cancelledArgs.push(p);
        calls.push(`cancelScheduledPickup:${p.trackingNo}`);
        return { outcome: "cancelled", detail: "已取消新单 T2" };
      },
    });

    assert.equal(loadDispatchCheckpoints(walPath).length, 0, "WAL must clear after T2 cancelled");
    assert.equal(cancelledArgs.length, 1);
    assert.equal(cancelledArgs[0]!.trackingNo, "T2_CANCEL_ME");
    assert.deepEqual(calls, [
      "recordAutoReship",
      "cancelScheduledPickup:T2_CANCEL_ME",
      "recordAutoReshipCancelOnly:pkg_13a",
    ]);
  });
});

test("PR-03 #13(b): Phase A1 reship WAL hitting INVALID_STATE_TRANSITION without cancelScheduledPickup routes T2 into Phase A2 importDouyinLogistics before captureParcelCenter and clears WAL", async () => {
  await withTempDir("wxtz-pr03-wal-13b-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "wal.json");
    upsertDispatchCheckpoint(walPath, {
      checkpointKey: "reship:pkg_13b",
      packageId: "pkg_13b",
      weaverId: "usr_w_1",
      weaverNo: "ZJ001",
      targetOrderIds: ["695300000002"],
      parentOrderIdByTarget: { "695300000002": "695300000000" },
      status: "pending_waybill_upload",
      trackingNos: ["T2_CUSTODY"],
      waybills: [{ externalOrderId: "695300000002", trackingNo: "T2_CUSTODY", carrierCode: "zto" }],
      failedCarrierCode: "yunda",
      updatedAt: T0,
    });

    const calls: string[] = [];
    const importedRows: Array<Record<string, unknown>> = [];
    const cloud = makeMockCloud({
      "admin.recordAutoReship": () => {
        calls.push("recordAutoReship");
        throw new Error("[INVALID_STATE_TRANSITION] 当前包裹状态 cancelled_made 不允许自动换发新快递");
      },
      "admin.importDouyinLogistics": (p) => {
        calls.push("importDouyinLogistics");
        const rows = Array.isArray(p.rows) ? (p.rows as Array<Record<string, unknown>>) : [];
        importedRows.push(...rows);
        return { pickupScheduledUpdated: rows.length, notFoundIds: [], casConflictIds: [] };
      },
    });

    await reconcilePendingDispatchWalCore({
      walPath,
      forceReconcile: false,
      nowFn: () => T0 + 5_000,
      cloud,
      captureParcelCenter: async () => {
        calls.push("captureParcelCenter");
        return makeParcelCapture([]);
      },
      assertMatchedParcelJson: (cap) => cap.responses,
    });

    assert.equal(loadDispatchCheckpoints(walPath).length, 0, "WAL must clear after cloud takes custody of T2");
    assert.deepEqual(calls, ["recordAutoReship", "importDouyinLogistics"]);
    assert.equal(importedRows.length, 1);
    assert.equal(importedRows[0]!.externalOrderId, "695300000002");
    assert.equal(importedRows[0]!.parentExternalOrderId, "695300000000");
    assert.equal(importedRows[0]!.trackingNo, "T2_CUSTODY");
    assert.equal(importedRows[0]!.carrierCode, "zto");
  });
});

test("PR-03 #13(b): Phase A1 cancelScheduledPickup returning already_picked_up routes T2 to importDouyinLogistics with pickedUpAtMs, and failed import keeps WAL Fail-Closed", async () => {
  await withTempDir("wxtz-pr03-wal-13b-pick-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "wal.json");
    const nowMs = T0 + 9_000;
    upsertDispatchCheckpoint(walPath, {
      checkpointKey: "reship:pkg_13b_pick",
      packageId: "pkg_13b_pick",
      weaverId: "usr_w_1",
      weaverNo: "ZJ001",
      targetOrderIds: ["695300000003"],
      status: "pending_waybill_upload",
      trackingNos: ["T2_PICKED"],
      waybills: [{ externalOrderId: "695300000003", trackingNo: "T2_PICKED", carrierCode: "zto" }],
      updatedAt: T0,
    });

    const importedRows: Array<Record<string, unknown>> = [];
    const cloudOk = makeMockCloud({
      "admin.recordAutoReship": () => {
        throw new Error("[INVALID_STATE_TRANSITION] 包裹状态已变更或存在进行中售后");
      },
      "admin.importDouyinLogistics": (p) => {
        const rows = Array.isArray(p.rows) ? (p.rows as Array<Record<string, unknown>>) : [];
        importedRows.push(...rows);
        return { shippedUpdated: 1, notFoundIds: [], casConflictIds: [] };
      },
    });

    await reconcilePendingDispatchWalCore({
      walPath,
      forceReconcile: false,
      nowFn: () => nowMs,
      cloud: cloudOk,
      captureParcelCenter: async () => makeParcelCapture([]),
      assertMatchedParcelJson: (cap) => cap.responses,
      cancelScheduledPickup: async () => ({ outcome: "already_picked_up", detail: "快递员已揽收" }),
    });

    assert.equal(loadDispatchCheckpoints(walPath).length, 0);
    assert.equal(importedRows.length, 1);
    assert.equal(importedRows[0]!.trackingNo, "T2_PICKED");
    assert.equal(importedRows[0]!.pickedUpAtMs, nowMs);

    // Now verify Fail-Closed if importDouyinLogistics reports notFoundIds / CAS conflict!
    const walFailPath = path.join(tmpDir, "wal-fail.json");
    upsertDispatchCheckpoint(walFailPath, {
      checkpointKey: "reship:pkg_13b_fail",
      packageId: "pkg_13b_fail",
      weaverId: "usr_w_1",
      weaverNo: "ZJ001",
      targetOrderIds: ["695300000004"],
      status: "pending_waybill_upload",
      trackingNos: ["T2_UNTRACKED"],
      waybills: [{ externalOrderId: "695300000004", trackingNo: "T2_UNTRACKED", carrierCode: "zto" }],
      updatedAt: T0,
    });
    const cloudFail = makeMockCloud({
      "admin.recordAutoReship": () => {
        throw new Error("[INVALID_STATE_TRANSITION] 当前包裹状态 cancelled_made 不允许自动换发新快递");
      },
      "admin.importDouyinLogistics": () => ({
        pickupScheduledUpdated: 0,
        notFoundIds: ["695300000004"],
        casConflictIds: [],
      }),
    });
    await assert.rejects(
      () =>
        reconcilePendingDispatchWalCore({
          walPath: walFailPath,
          forceReconcile: false,
          nowFn: () => nowMs,
          cloud: cloudFail,
          captureParcelCenter: async () => makeParcelCapture([]),
          assertMatchedParcelJson: (cap) => cap.responses,
        }),
      (err: unknown) => err instanceof DispatchWalStuckError,
    );
    assert.equal(loadDispatchCheckpoints(walFailPath).length, 1, "Fail-Closed: WAL must remain persisted when cloud did not take custody");
  });
});

test("PR-03 #13 Phase B & reconcileWalAfterParcelsImport: submitting reship WAL hitting INVALID_STATE_TRANSITION self-heals via importDouyinLogistics", async () => {
  await withTempDir("wxtz-pr03-wal-phaseb-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "wal-b.json");
    upsertDispatchCheckpoint(walPath, {
      checkpointKey: "reship:pkg_13_phaseb",
      packageId: "pkg_13_phaseb",
      weaverId: "usr_w_1",
      weaverNo: "ZJ001",
      targetOrderIds: ["695300000005"],
      status: "submitting",
      failedCarrierCode: "yunda",
      updatedAt: T0,
    });

    const importedRows: Array<Record<string, unknown>> = [];
    const cloud = makeMockCloud({
      "admin.recordAutoReship": () => {
        throw new Error("[INVALID_STATE_TRANSITION] 该包裹存在进行中的售后或退单，禁止自动换发新快递");
      },
      "admin.importDouyinLogistics": (p) => {
        const rows = Array.isArray(p.rows) ? (p.rows as Array<Record<string, unknown>>) : [];
        importedRows.push(...rows);
        return { pickupScheduledUpdated: rows.length, notFoundIds: [], casConflictIds: [] };
      },
    });

    await reconcilePendingDispatchWalCore({
      walPath,
      forceReconcile: false,
      nowFn: () => T0 + 10_000,
      cloud,
      captureParcelCenter: async () =>
        makeParcelCapture([{ orderId: "695300000005", trackingNo: "T2_PHASEB_05" }]),
      assertMatchedParcelJson: (cap) => cap.responses,
    });

    assert.equal(loadDispatchCheckpoints(walPath).length, 0, "Phase B reship WAL must clear after fallback importDouyinLogistics");
    assert.equal(importedRows.length, 1);
    assert.equal(importedRows[0]!.trackingNo, "T2_PHASEB_05");

    // Also test reconcileWalAfterParcelsImport
    const walAfterPath = path.join(tmpDir, "wal-after.json");
    upsertDispatchCheckpoint(walAfterPath, {
      checkpointKey: "reship:pkg_13_after",
      packageId: "pkg_13_after",
      weaverId: "usr_w_1",
      weaverNo: "ZJ001",
      targetOrderIds: ["695300000006"],
      status: "submitting",
      failedCarrierCode: "yunda",
      updatedAt: T0,
    });
    const afterImported: Array<Record<string, unknown>> = [];
    const cloudAfter = makeMockCloud({
      "admin.recordAutoReship": () => {
        throw new Error("[INVALID_STATE_TRANSITION] 当前包裹状态 cancelled_made 不允许自动换发新快递");
      },
      "admin.importDouyinLogistics": (p) => {
        const rows = Array.isArray(p.rows) ? (p.rows as Array<Record<string, unknown>>) : [];
        afterImported.push(...rows);
        return { pickupScheduledUpdated: rows.length, notFoundIds: [], casConflictIds: [] };
      },
    });
    await reconcileWalAfterParcelsImport({
      walPath: walAfterPath,
      logisticsRows: [{ externalOrderId: "695300000006", trackingNo: "T2_AFTER_06", carrierCode: "zto" }],
      failedLogisticsOrderIds: new Set(),
      cloud: cloudAfter,
    });
    assert.equal(loadDispatchCheckpoints(walAfterPath).length, 0, "reconcileWalAfterParcelsImport must clear WAL after INVALID_STATE_TRANSITION fallback");
    assert.equal(afterImported.length, 1);
    assert.equal(afterImported[0]!.trackingNo, "T2_AFTER_06");
  });
});

test("PR-03 #14: cdpAutoReshipOps rollback calls recordAutoReshipCancelOnly after cancelling T2 on INVALID_STATE_TRANSITION", async () => {
  await withTempDir("wxtz-pr03-14-rollback-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "wal.json");
    const cancelCalls: Array<{ trackingNo?: string }> = [];
    const cancelOnlyPayloads: Array<Record<string, unknown>> = [];
    let submittingPrevTracking: string | undefined;
    let pendingUploadPrevTracking: string | undefined;
    const cloud = makeMockCloud({
      "admin.getCopilotStateSnapshot": () => ({
        autoReshipTasks: [{
          packageId: "pkg_14_rb",
          externalOrderIds: ["695400000001"],
          weaverId: "usr_w_14",
          weaverNo: "ZJ014",
          doudianAddressAlias: "D1-ZJ014",
          trackingNo: "T1_OLD_14",
          failedCarrierCode: "yunda",
        }],
      }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      "admin.recordAutoReship": () => {
        pendingUploadPrevTracking = loadDispatchCheckpoints(walPath)[0]?.previousTrackingNo;
        throw new Error("[INVALID_STATE_TRANSITION] 该包裹存在进行中的售后或退单，禁止自动换发新快递");
      },
      "admin.recordAutoReshipCancelOnly": (p) => {
        cancelOnlyPayloads.push(p);
        return { ok: true };
      },
    });

    await withEngine(
      {
        cloud,
        egoDriver: new DoudianEgoCdpDriver({
          transport: makeTransport({
            async queryAftersalesByOrderIds() {
              return {
                pageUrl: "https://fxg.jinritemai.com/ffa/morder/aftersale/list",
                finalUrl: "https://fxg.jinritemai.com/ffa/morder/aftersale/list",
                responses: [{ url: "/after_sale/pc/list", status: 200, body: { code: 0, data: { list: [], total: 0 } } }],
                pagesCaptured: 1,
                truncated: false,
                authRedirected: false,
                captchaDetected: false,
                captureMethod: "passive_cdp",
                stopReason: "completed" as const,
              };
            },
            async cancelOnlinePostPickup(p) {
              cancelCalls.push({ trackingNo: p.trackingNo });
              return { ok: true, outcome: "cancelled", detail: `已取消 ${p.trackingNo}` };
            },
            async executeOnlinePostGroup({ input, beforeSubmitClick }) {
              const goodSnap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递");
              if (input.dryRunReset) {
                return { ok: true, firstSnapshot: goodSnap, secondSnapshot: goodSnap, submitted: false, resetDone: true, capturedTrackingNos: [] };
              }
              await beforeSubmitClick?.();
              submittingPrevTracking = loadDispatchCheckpoints(walPath)[0]?.previousTrackingNo;
              return {
                ok: true,
                firstSnapshot: goodSnap,
                secondSnapshot: goodSnap,
                submitted: true,
                capturedTrackingNos: ["T2_NEW_14"],
                capturedWaybills: [{ externalOrderId: "695400000001", trackingNo: "T2_NEW_14", carrierCode: "zto" }],
              };
            },
          }),
          cloud,
          dispatchCheckpointPath: walPath,
        }),
        initialConfig: { cloudAdminToken: "tok_ok", autopilotEnabled: false },
      },
      async ({ egoDriver }) => {
        const res = await egoDriver.executeAutoReshipTasks();
        assert.equal(res.failed, 1);
        assert.equal(loadDispatchCheckpoints(walPath).length, 0, "WAL must be cleared after cancelling T2");
        assert.deepEqual(cancelCalls.map((c) => c.trackingNo), ["T1_OLD_14", "T2_NEW_14"]);
        assert.equal(cancelOnlyPayloads.length, 1, "must invoke admin.recordAutoReshipCancelOnly after rolling back T2");
        assert.equal(cancelOnlyPayloads[0]!.packageId, "pkg_14_rb");
        assert.equal(cancelOnlyPayloads[0]!.expectedTrackingNo, "T1_OLD_14");
        assert.equal(submittingPrevTracking, "T1_OLD_14", "submitting WAL checkpoint must persist previousTrackingNo");
        assert.equal(pendingUploadPrevTracking, "T1_OLD_14", "pending_waybill_upload WAL checkpoint must persist previousTrackingNo");
      },
    );
  });
});

test("PR-03 #13 end-to-end with real cloud InMemoryDb: WAL crash + cancelled_made takes custody of T2 with cancel_pickup_pending & critical alert", async () => {
  await withTempDir("wxtz-pr03-e2e-cloud-", async (tmpDir) => {
    const db = new InMemoryDb();
    const ports = createMockExternalPorts();
    const secret = "wxtz-pr03-test-secret-01";
    const token = signAdminJwt({ sub: "admin_1", role: "admin", exp: T0 + 24 * 3600_000 }, secret);
    const extId = "695399000001";
    const pkgId = asPackageId("pkg_e2e_13");
    await db.insert(COLLECTIONS.USERS, {
      _id: "usr_w_e2e" as never,
      roles: ["weaver"],
      tags: [],
      verifyLevel: "full",
      funnelStage: "approved",
      weaverOpenid: "oid_e2e",
      phone: "13800000013",
      realName: "测试织女",
      weaverNo: "ZJ013",
      pool: "live",
      acceptingOrders: true,
      acceptsTrial: false,
      restDays: [],
      dailyCapacityMin: 240,
      speedFactor: 1,
      stockQuota: {},
      creditScore: 100,
      consecutiveTimeouts: 0,
      doudianShopId: "D1",
      doudianAddrSyncState: "synced",
      doudianAddressAlias: "D1-ZJ013-测试织女",
      createdAt: T0,
      updatedAt: T0,
    });
    await db.seedBatch(async () => {
      await db.insert(COLLECTIONS.ORDERS, {
        _id: "ord_e2e_13" as never,
        channel: "douyin_online",
        externalOrderId: extId,
        buyerUserId: "usr_buyer_e2e" as never,
        receiverAddrId: "addr_e2e" as never,
        skuCode: "SKU-E2E-1" as never,
        qty: 1,
        totalPaidFen: 4900 as never,
        buyerShipFeeFen: 0 as never,
        status: "refunded",
        createdAt: T0,
        updatedAt: T0,
      });
      await db.insert(COLLECTIONS.ORDER_PACKAGES, {
        _id: pkgId,
        channel: "douyin_online",
        doudianShopId: "D1",
        poolTarget: "live",
        orderIds: ["ord_e2e_13" as never],
        externalOrderIds: [extId],
        assignedWeaverId: "usr_w_e2e" as never,
        isReadyStockReuse: false,
        buyerProvince: "浙江省",
        buyerCity: "杭州市",
        itemsSnapshot: [],
        totalMin: 30,
        attemptCount: 1,
        reviewMode: "skip",
        dispatchableAt: T0,
        status: "cancelled_made",
        aftersaleState: "resolved",
        version: 2,
        updatedAt: T0,
      });
      await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
        _id: externalOrderIndexId("douyin_online", extId),
        orderId: "ord_e2e_13" as never,
        packageId: pkgId,
        createdAt: T0,
      });
      await db.insert(COLLECTIONS.SHIPMENTS, {
        _id: shipmentId(pkgId),
        packageId: pkgId,
        fulfillMode: "douyin_online",
        trackingNo: asTrackingNo("T1_OLD_VOID"),
        voidedTrackingNos: ["T1_OLD_VOID"],
        pickupRetryCount: 0,
        status: "cancelled",
        version: 2,
        updatedAt: T0,
      });
    });

    const walPath = path.join(tmpDir, "wal.json");
    upsertDispatchCheckpoint(walPath, {
      checkpointKey: `reship:${pkgId}`,
      packageId: pkgId,
      weaverId: "usr_w_e2e",
      weaverNo: "ZJ013",
      targetOrderIds: [extId],
      status: "pending_waybill_upload",
      trackingNos: ["T2_WILD_CRASH"],
      waybills: [{ externalOrderId: extId, trackingNo: "T2_WILD_CRASH", carrierCode: "zto" }],
      failedCarrierCode: "yunda",
      updatedAt: T0 + 1000,
    });

    const realCloud = {
      async invoke(action: string, payload: Record<string, unknown>) {
        const res = await dispatchCloudAction(
          { db, ports, adminToken: token, adminJwtSecret: secret, nowUtcMs: T0 + 5_000 },
          action,
          payload,
        );
        if (!res.ok) throw new Error(`[${res.code ?? "CLOUD_ERR"}] ${res.message ?? "failed"}`);
        return res.data as never;
      },
    };

    await reconcilePendingDispatchWalCore({
      walPath,
      forceReconcile: false,
      nowFn: () => T0 + 5_000,
      cloud: realCloud as never,
      captureParcelCenter: async () => makeParcelCapture([]),
      assertMatchedParcelJson: (cap) => cap.responses,
    });

    assert.equal(loadDispatchCheckpoints(walPath).length, 0, "WAL cleared after cloud took custody");
    const ship = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId));
    const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId);
    assert.equal(ship?.trackingNo, "T2_WILD_CRASH");
    assert.equal(ship?.status, "pickup_scheduled");
    assert.equal(pkg?.aftersaleState, "cancel_pickup_pending");
    const tickets = await db.find(COLLECTIONS.TICKETS, () => true);
    assert.ok(tickets.some((t) => String((t as { _id?: string })._id).includes("T2_WILD_CRASH")), "critical alert ticket for T2 must exist");
  });
});

test("PR-03 #13 end-to-end with real cloud InMemoryDb: WAL crash + concurrent pending_review heals via cancelScheduledPickup + recordAutoReshipCancelOnly and re-enters dispatch queue after close-refund", async () => {
  await withTempDir("wxtz-pr03-e2e-pending-", async (tmpDir) => {
    const db = new InMemoryDb();
    const ports = createMockExternalPorts();
    const secret = "wxtz-pr03-test-secret-key-2026-32";
    const token = signAdminJwt({ sub: "admin_1", role: "admin", exp: T0 + 24 * 3600_000 }, secret);
    const extId = "695399000002";
    const pkgId = asPackageId("pkg_e2e_13_pend");
    await db.insert(COLLECTIONS.USERS, {
      _id: "usr_w_e2e_p" as never,
      roles: ["weaver"],
      tags: [],
      verifyLevel: "full",
      funnelStage: "approved",
      weaverOpenid: "oid_e2e_p",
      phone: "13800000014",
      realName: "测试织女二",
      weaverNo: "ZJ014",
      pool: "live",
      acceptingOrders: true,
      acceptsTrial: false,
      restDays: [],
      dailyCapacityMin: 240,
      speedFactor: 1,
      stockQuota: {},
      creditScore: 100,
      consecutiveTimeouts: 0,
      doudianShopId: "D1",
      doudianAddrSyncState: "synced",
      doudianAddressAlias: "D1-ZJ014-测试织女二",
      createdAt: T0,
      updatedAt: T0,
    });
    await db.seedBatch(async () => {
      await db.insert(COLLECTIONS.ORDERS, {
        _id: "ord_e2e_13_p" as never,
        channel: "douyin_online",
        externalOrderId: extId,
        buyerUserId: "usr_buyer_e2e_p" as never,
        receiverAddrId: "addr_e2e_p" as never,
        skuCode: "SKU-E2E-2" as never,
        qty: 1,
        totalPaidFen: 4900 as never,
        buyerShipFeeFen: 0 as never,
        status: "paid",
        createdAt: T0,
        updatedAt: T0,
      });
      await db.insert(COLLECTIONS.ORDER_PACKAGES, {
        _id: pkgId,
        channel: "douyin_online",
        doudianShopId: "D1",
        poolTarget: "live",
        orderIds: ["ord_e2e_13_p" as never],
        externalOrderIds: [extId],
        assignedWeaverId: "usr_w_e2e_p" as never,
        isReadyStockReuse: false,
        buyerProvince: "浙江省",
        buyerCity: "杭州市",
        itemsSnapshot: [],
        totalMin: 30,
        attemptCount: 1,
        reviewMode: "skip",
        dispatchableAt: T0,
        status: "ready_to_ship",
        aftersaleState: "pending_review",
        aftersaleOrderIds: [extId],
        pendingAftersaleOrderIds: [extId],
        orderAftersaleMap: { [extId]: "pending_review" },
        version: 2,
        updatedAt: T0,
      });
      await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
        _id: externalOrderIndexId("douyin_online", extId),
        orderId: "ord_e2e_13_p" as never,
        packageId: pkgId,
        createdAt: T0,
      });
      await db.insert(COLLECTIONS.SHIPMENTS, {
        _id: shipmentId(pkgId),
        packageId: pkgId,
        fulfillMode: "douyin_online",
        trackingNo: asTrackingNo("T1_OLD_PEND"),
        carrierCode: "yunda",
        pickupRetryCount: 0,
        status: "pickup_scheduled",
        version: 2,
        updatedAt: T0,
      });
    });

    const walPath = path.join(tmpDir, "wal.json");
    upsertDispatchCheckpoint(walPath, {
      checkpointKey: `reship:${pkgId}`,
      packageId: pkgId,
      weaverId: "usr_w_e2e_p",
      weaverNo: "ZJ014",
      targetOrderIds: [extId],
      status: "pending_waybill_upload",
      trackingNos: ["T2_PEND_CRASH"],
      waybills: [{ externalOrderId: extId, trackingNo: "T2_PEND_CRASH", carrierCode: "zto" }],
      failedCarrierCode: "yunda",
      updatedAt: T0 + 1000,
    });

    const realCloud = {
      async invoke(action: string, payload: Record<string, unknown>) {
        const res = await dispatchCloudAction(
          { db, ports, adminToken: token, adminJwtSecret: secret, nowUtcMs: T0 + 5_000 },
          action,
          payload,
        );
        if (!res.ok) throw new Error(`[${res.code ?? "CLOUD_ERR"}] ${res.message ?? "failed"}`);
        return res.data as never;
      },
    };

    await reconcilePendingDispatchWalCore({
      walPath,
      forceReconcile: false,
      nowFn: () => T0 + 5_000,
      cloud: realCloud as never,
      captureParcelCenter: async () => makeParcelCapture([]),
      assertMatchedParcelJson: (cap) => cap.responses,
      cancelScheduledPickup: async ({ trackingNo }) => {
        assert.equal(trackingNo, "T2_PEND_CRASH");
        return { outcome: "cancelled", detail: "已取消新单 T2" };
      },
    });

    assert.equal(loadDispatchCheckpoints(walPath).length, 0, "WAL cleared after T2 cancelled and T1 released");
    const shipAfterHeal = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId));
    assert.equal(shipAfterHeal?.status, "ready_to_ship");
    assert.equal(shipAfterHeal?.trackingNo, undefined);
    assert.deepEqual(shipAfterHeal?.voidedTrackingNos, ["T1_OLD_PEND"]);

    // Close the pending_review refund -> package must re-enter buildDoudianDispatchQueue!
    const unfrozen = await commitDouyinImport(db, {
      orderRows: [],
      refundRows: [],
      closedRefundExternalIds: [extId],
      dispatchableAtMs: T0 + 10_000,
      nowUtcMs: T0 + 10_000,
    });
    assert.equal(unfrozen.autoUnfrozenCount, 1);
    const queue = await buildDoudianDispatchQueue(db, { shopId: "D1", nowUtcMs: T0 + 12_000, onlyEligibleNow: true });
    assert.equal(queue.length, 1);
    assert.equal(queue[0]!.unscheduledPackageCount, 1);
    assert.equal(queue[0]!.packages[0]!.packageId, pkgId);
  });
});

test("BP14-D1 (D3B-03): recordAutoReshipCancelOnly keeps WAL on 500/version-CAS without importing cancelled T2, forwards previousTrackingNo, and clears on mismatch/NOT_FOUND", async () => {
  await withTempDir("wxtz-bp14-d1-cancelonly-", async (tmpDir) => {
    // (1) 500 & DB-version CAS_CONFLICT keep WAL and throw DispatchWalStuckError without calling importDouyinLogistics
    for (const [label, errMsg] of [
      ["http_500", "[INTERNAL_SERVER_ERROR] 500 数据库暂不可用"],
      ["db_version_cas", "[CAS_CONFLICT] 释放换发运单发生并发冲突"],
    ] as const) {
      const walPath = path.join(tmpDir, `${label}.json`);
      upsertDispatchCheckpoint(walPath, {
        checkpointKey: `reship:pkg_${label}`,
        packageId: `pkg_${label}`,
        weaverId: "usr_w_1",
        weaverNo: "ZJ001",
        targetOrderIds: ["695300000101"],
        status: "pending_waybill_upload",
        previousTrackingNo: "T1_OLD_LIVE",
        trackingNos: ["T2_CANCELLED"],
        waybills: [{ externalOrderId: "695300000101", trackingNo: "T2_CANCELLED", carrierCode: "zto" }],
        failedCarrierCode: "yunda",
        updatedAt: T0,
      });
      const cancelOnlyPayloads: Array<Record<string, unknown>> = [];
      let importCalls = 0;
      const cloud = makeMockCloud({
        "admin.recordAutoReship": () => {
          throw new Error("[INVALID_STATE_TRANSITION] 该包裹存在进行中的售后或退单");
        },
        "admin.recordAutoReshipCancelOnly": (p) => {
          cancelOnlyPayloads.push(p);
          throw new Error(errMsg);
        },
        "admin.importDouyinLogistics": () => {
          importCalls++;
          return { pickupScheduledUpdated: 1 };
        },
      });
      await assert.rejects(
        () =>
          reconcilePendingDispatchWalCore({
            walPath,
            forceReconcile: false,
            nowFn: () => T0 + 5_000,
            cloud,
            captureParcelCenter: async () => makeParcelCapture([]),
            assertMatchedParcelJson: (cap) => cap.responses,
            cancelScheduledPickup: async () => ({ outcome: "cancelled", detail: "已取消 T2" }),
          }),
        DispatchWalStuckError,
        `${label}: must throw DispatchWalStuckError and keep WAL`,
      );
      assert.equal(importCalls, 0, `${label}: must NEVER import cancelled T2 into cloud`);
      assert.equal(loadDispatchCheckpoints(walPath).length, 1, `${label}: WAL must stay persisted`);
      assert.equal(cancelOnlyPayloads[0]?.expectedTrackingNo, "T1_OLD_LIVE", `${label}: must forward previousTrackingNo, never T2`);
    }

    // (2) TrackingNo mismatch CAS_CONFLICT & NOT_FOUND clear WAL cleanly without wiping newer track T3
    for (const [label, errMsg] of [
      ["track_mismatch", "[CAS_CONFLICT] 当前绑定运单 T3_NEWER 与待释放原运单 T1_OLD_LIVE 不一致，禁止释放新运单"],
      ["not_found", "[NOT_FOUND] 未找到对应包裹或运单"],
    ] as const) {
      const walPath = path.join(tmpDir, `${label}.json`);
      upsertDispatchCheckpoint(walPath, {
        checkpointKey: `reship:pkg_${label}`,
        packageId: `pkg_${label}`,
        weaverId: "usr_w_1",
        weaverNo: "ZJ001",
        targetOrderIds: ["695300000102"],
        status: "pending_waybill_upload",
        previousTrackingNo: "T1_OLD_LIVE",
        trackingNos: ["T2_CANCELLED"],
        waybills: [{ externalOrderId: "695300000102", trackingNo: "T2_CANCELLED", carrierCode: "zto" }],
        updatedAt: T0,
      });
      let seenExpected: unknown;
      let importCalls = 0;
      const cloud = makeMockCloud({
        "admin.recordAutoReship": () => {
          throw new Error("[INVALID_STATE_TRANSITION] 该包裹存在进行中的售后或退单");
        },
        "admin.recordAutoReshipCancelOnly": (p) => {
          seenExpected = p.expectedTrackingNo;
          throw new Error(errMsg);
        },
        "admin.importDouyinLogistics": () => {
          importCalls++;
          return { pickupScheduledUpdated: 1 };
        },
      });
      await reconcilePendingDispatchWalCore({
        walPath,
        forceReconcile: false,
        nowFn: () => T0 + 5_000,
        cloud,
        captureParcelCenter: async () => makeParcelCapture([]),
        assertMatchedParcelJson: (cap) => cap.responses,
        cancelScheduledPickup: async () => ({ outcome: "cancelled", detail: "已取消 T2" }),
      });
      assert.equal(seenExpected, "T1_OLD_LIVE");
      assert.equal(importCalls, 0);
      assert.equal(loadDispatchCheckpoints(walPath).length, 0, `${label}: WAL must clear after T2 cancelled`);
    }

    // (3) Concurrently appended pending WAL checkpoints survive in both reconcilePendingDispatchWalCore and reconcileWalAfterParcelsImport
    const concurrentCoreWal = path.join(tmpDir, "concurrent-core.json");
    upsertDispatchCheckpoint(concurrentCoreWal, {
      checkpointKey: "reship:pkg_core_a",
      packageId: "pkg_core_a",
      weaverId: "usr_w_a",
      weaverNo: "ZJ001",
      targetOrderIds: ["ORD_CORE_A"],
      status: "pending_waybill_upload",
      trackingNos: ["T2_CORE_A"],
      waybills: [{ externalOrderId: "ORD_CORE_A", trackingNo: "T2_CORE_A", carrierCode: "zto" }],
      updatedAt: T0,
    });
    const coreCloud = makeMockCloud({
      "admin.recordAutoReship": () => {
        upsertDispatchCheckpoint(concurrentCoreWal, {
          checkpointKey: "dispatch:usr_w_b:ORD_CORE_B",
          weaverId: "usr_w_b",
          weaverNo: "ZJ002",
          targetOrderIds: ["ORD_CORE_B"],
          status: "submitting",
          updatedAt: T0 + 1_000,
        });
        return { ok: true };
      },
    });
    await reconcilePendingDispatchWalCore({
      walPath: concurrentCoreWal,
      forceReconcile: false,
      nowFn: () => T0 + 5_000,
      cloud: coreCloud,
      captureParcelCenter: async () => makeParcelCapture([]),
      assertMatchedParcelJson: (cap) => cap.responses,
    });
    assert.deepEqual(
      loadDispatchCheckpoints(concurrentCoreWal).map((c) => c.targetOrderIds[0]),
      ["ORD_CORE_B"],
    );

    const concurrentImportWal = path.join(tmpDir, "concurrent-import.json");
    upsertDispatchCheckpoint(concurrentImportWal, {
      checkpointKey: "reship:pkg_imp_a",
      packageId: "pkg_imp_a",
      weaverId: "usr_w_a",
      weaverNo: "ZJ001",
      targetOrderIds: ["ORD_IMP_A"],
      status: "submitting",
      updatedAt: T0,
    });
    const impCloud = makeMockCloud({
      "admin.recordAutoReship": () => {
        upsertDispatchCheckpoint(concurrentImportWal, {
          checkpointKey: "dispatch:usr_w_b:ORD_IMP_B",
          weaverId: "usr_w_b",
          weaverNo: "ZJ002",
          targetOrderIds: ["ORD_IMP_B"],
          status: "submitting",
          updatedAt: T0 + 1_000,
        });
        return { ok: true };
      },
    });
    await reconcileWalAfterParcelsImport({
      walPath: concurrentImportWal,
      logisticsRows: [
        { externalOrderId: "ORD_IMP_A", trackingNo: "T2_IMP_A", carrierCode: "zto" },
        { externalOrderId: "ORD_IMP_B", trackingNo: "T2_IMP_B", carrierCode: "zto" },
      ],
      failedLogisticsOrderIds: new Set(),
      cloud: impCloud,
    });
    assert.deepEqual(
      loadDispatchCheckpoints(concurrentImportWal).map((c) => c.targetOrderIds[0]),
      ["ORD_IMP_B"],
    );
  });
});

test("BP14-D1 (/interrogate regressions): cancelOnlyPendingSync blocks Phase B/cross-run re-import, cancel throw fails closed, same-key replace & dup orderId stay protected, embedded 500/missing-action NOT_FOUND stay fail-closed", async () => {
  await withTempDir("wxtz-bp14-d1-interrogate-", async (tmpDir) => {
    // 1. Phase A1 cancel_only_failed persists cancelOnlyPendingSync, skips Phase B stale T2/T1, and Run 2 retries cancelOnly directly
    const retryWal = path.join(tmpDir, "cancel-sync-retry.json");
    upsertDispatchCheckpoint(retryWal, {
      checkpointKey: "reship:pkg_retry",
      packageId: "pkg_retry",
      weaverId: "usr_w_1",
      weaverNo: "ZJ001",
      targetOrderIds: ["695300001001"],
      status: "pending_waybill_upload",
      previousTrackingNo: "T1_OLD_LIVE",
      trackingNos: ["T2_CANCELLED"],
      waybills: [{ externalOrderId: "695300001001", trackingNo: "T2_CANCELLED", carrierCode: "zto" }],
      updatedAt: T0,
    });
    let cancelCalls = 0;
    let reshipCalls = 0;
    let importCalls = 0;
    let cancelOnlyCalls = 0;
    let failCancelOnly = true;
    const retryCloud = makeMockCloud({
      "admin.recordAutoReship": () => {
        reshipCalls++;
        throw new Error("[INVALID_STATE_TRANSITION] 存在进行中售后");
      },
      "admin.recordAutoReshipCancelOnly": (p) => {
        cancelOnlyCalls++;
        assert.equal(p.expectedTrackingNo, "T1_OLD_LIVE");
        if (failCancelOnly) throw new Error("[INTERNAL_SERVER_ERROR] 500 暂不可用");
        return { ok: true };
      },
      "admin.importDouyinLogistics": () => {
        importCalls++;
        return { pickupScheduledUpdated: 1 };
      },
    });
    await assert.rejects(
      () =>
        reconcilePendingDispatchWalCore({
          walPath: retryWal,
          forceReconcile: false,
          nowFn: () => T0 + 5_000,
          cloud: retryCloud,
          captureParcelCenter: async () =>
            makeParcelCapture([{ orderId: "695300001001", trackingNo: "T2_CANCELLED" }]),
          assertMatchedParcelJson: (cap) => cap.responses,
          cancelScheduledPickup: async () => {
            cancelCalls++;
            return cancelCalls === 1
              ? { outcome: "cancelled", detail: "已取消" }
              : { outcome: "cancel_failed", detail: "运单已取消" };
          },
        }),
      DispatchWalStuckError,
    );
    assert.equal(cancelCalls, 1, "Phase B must not re-cancel after cancel_only_failed");
    assert.equal(importCalls, 0, "Phase B must not import cancelled T2");
    assert.equal(loadDispatchCheckpoints(retryWal)[0]?.cancelOnlyPendingSync, true);

    failCancelOnly = false;
    await reconcilePendingDispatchWalCore({
      walPath: retryWal,
      forceReconcile: false,
      nowFn: () => T0 + 10_000,
      cloud: retryCloud,
      captureParcelCenter: async () =>
        makeParcelCapture([{ orderId: "695300001001", trackingNo: "T2_CANCELLED" }]),
      assertMatchedParcelJson: (cap) => cap.responses,
      cancelScheduledPickup: async () => {
        cancelCalls++;
        return { outcome: "cancel_failed", detail: "should never run" };
      },
    });
    assert.equal(reshipCalls, 1, "Run 2 must skip recordAutoReship when cancelOnlyPendingSync is true");
    assert.equal(cancelCalls, 1, "Run 2 must skip cancelScheduledPickup when cancelOnlyPendingSync is true");
    assert.equal(cancelOnlyCalls, 2);
    assert.equal(importCalls, 0);
    assert.equal(loadDispatchCheckpoints(retryWal).length, 0);

    // 2. Non-fatal cancelScheduledPickup exception fails closed without importing T2
    const throwWal = path.join(tmpDir, "cancel-throw.json");
    upsertDispatchCheckpoint(throwWal, {
      checkpointKey: "reship:pkg_throw",
      packageId: "pkg_throw",
      weaverId: "usr_w_1",
      weaverNo: "ZJ001",
      targetOrderIds: ["695300002001"],
      status: "pending_waybill_upload",
      trackingNos: ["T2_MAYBE"],
      waybills: [{ externalOrderId: "695300002001", trackingNo: "T2_MAYBE", carrierCode: "zto" }],
      updatedAt: T0,
    });
    let throwImports = 0;
    await assert.rejects(
      () =>
        reconcilePendingDispatchWalCore({
          walPath: throwWal,
          forceReconcile: false,
          nowFn: () => T0 + 5_000,
          cloud: makeMockCloud({
            "admin.recordAutoReship": () => {
              throw new Error("[INVALID_STATE_TRANSITION] 存在进行中售后");
            },
            "admin.importDouyinLogistics": () => {
              throwImports++;
              return { pickupScheduledUpdated: 1 };
            },
          }),
          captureParcelCenter: async () => makeParcelCapture([]),
          assertMatchedParcelJson: (cap) => cap.responses,
          cancelScheduledPickup: async () => {
            throw new Error("PageEvaluationTimeoutError: 脚本执行超时");
          },
        }),
      DispatchWalStuckError,
    );
    assert.equal(throwImports, 0);
    assert.equal(loadDispatchCheckpoints(throwWal).length, 1);
    assert.equal(loadDispatchCheckpoints(throwWal)[0]?.cancelOnlyPendingSync, undefined);

    // 3. Mid-await replacement sharing the same checkpointKey is preserved by fingerprint
    const replaceWal = path.join(tmpDir, "same-key-replace.json");
    upsertDispatchCheckpoint(replaceWal, {
      checkpointKey: "reship:pkg_replace",
      packageId: "pkg_replace",
      weaverId: "usr_w_1",
      weaverNo: "ZJ001",
      targetOrderIds: ["ORD_REP_1"],
      status: "pending_waybill_upload",
      trackingNos: ["T2_OLD"],
      waybills: [{ externalOrderId: "ORD_REP_1", trackingNo: "T2_OLD", carrierCode: "zto" }],
      updatedAt: T0,
    });
    await reconcilePendingDispatchWalCore({
      walPath: replaceWal,
      forceReconcile: false,
      nowFn: () => T0 + 5_000,
      cloud: makeMockCloud({
        "admin.recordAutoReship": () => {
          upsertDispatchCheckpoint(replaceWal, {
            checkpointKey: "reship:pkg_replace",
            packageId: "pkg_replace",
            weaverId: "usr_w_1",
            weaverNo: "ZJ001",
            targetOrderIds: ["ORD_REP_1", "ORD_REP_2"],
            status: "submitting",
            trackingNos: ["T3_NEW"],
            updatedAt: T0 + 2_000,
          });
          return { ok: true };
        },
      }),
      captureParcelCenter: async () => makeParcelCapture([]),
      assertMatchedParcelJson: (cap) => cap.responses,
    });
    assert.deepEqual(loadDispatchCheckpoints(replaceWal).map((c) => c.trackingNos), [["T3_NEW"]]);

    // 4. Duplicate orderId where one reship fails 500 keeps the failed checkpoint and throws DispatchWalStuckError
    const dupWal = path.join(tmpDir, "dup-oid.json");
    upsertDispatchCheckpoint(dupWal, {
      checkpointKey: "reship:pkg_dup_a",
      packageId: "pkg_dup_a",
      weaverId: "usr_w_1",
      weaverNo: "ZJ001",
      targetOrderIds: ["ORD_DUP"],
      status: "pending_waybill_upload",
      trackingNos: ["T2_DUP_A"],
      waybills: [{ externalOrderId: "ORD_DUP", trackingNo: "T2_DUP_A", carrierCode: "zto" }],
      updatedAt: T0,
    });
    upsertDispatchCheckpoint(dupWal, {
      checkpointKey: "reship:pkg_dup_b",
      packageId: "pkg_dup_b",
      weaverId: "usr_w_1",
      weaverNo: "ZJ001",
      targetOrderIds: ["ORD_DUP"],
      status: "pending_waybill_upload",
      trackingNos: ["T2_DUP_B"],
      waybills: [{ externalOrderId: "ORD_DUP", trackingNo: "T2_DUP_B", carrierCode: "zto" }],
      updatedAt: T0 + 1,
    });
    await assert.rejects(
      () =>
        reconcilePendingDispatchWalCore({
          walPath: dupWal,
          forceReconcile: false,
          nowFn: () => T0 + 5_000,
          cloud: makeMockCloud({
            "admin.recordAutoReship": (p) => {
              if (p.packageId === "pkg_dup_b") throw new Error("[INTERNAL_SERVER_ERROR] 500 DB down");
              return { ok: true };
            },
          }),
          captureParcelCenter: async () => makeParcelCapture([]),
          assertMatchedParcelJson: (cap) => cap.responses,
        }),
      DispatchWalStuckError,
    );
    assert.deepEqual(loadDispatchCheckpoints(dupWal).map((c) => c.packageId), ["pkg_dup_b"]);

    // 5. Embedded tokens inside INTERNAL_SERVER_ERROR and missing-route NOT_FOUND stay fail-closed
    for (const [label, errMsg] of [
      ["embedded_not_found", "[INTERNAL_SERVER_ERROR] 500 [NOT_FOUND] upstream"],
      ["embedded_ist", "[INTERNAL_SERVER_ERROR] 500 [INVALID_STATE_TRANSITION] 状态已变更"],
      ["missing_action", "[NOT_FOUND] Unknown cloud action: admin.recordAutoReshipCancelOnly"],
    ] as const) {
      const walPath = path.join(tmpDir, `${label}.json`);
      upsertDispatchCheckpoint(walPath, {
        checkpointKey: `reship:pkg_${label}`,
        packageId: `pkg_${label}`,
        weaverId: "usr_w_1",
        weaverNo: "ZJ001",
        targetOrderIds: ["695300005001"],
        status: "pending_waybill_upload",
        trackingNos: ["T2_ERR"],
        waybills: [{ externalOrderId: "695300005001", trackingNo: "T2_ERR", carrierCode: "zto" }],
        updatedAt: T0,
      });
      await assert.rejects(
        () =>
          reconcilePendingDispatchWalCore({
            walPath,
            forceReconcile: false,
            nowFn: () => T0 + 5_000,
            cloud: makeMockCloud({
              "admin.recordAutoReship": () => {
                throw new Error("[INVALID_STATE_TRANSITION] 存在进行中售后");
              },
              "admin.recordAutoReshipCancelOnly": () => {
                throw new Error(errMsg);
              },
            }),
            captureParcelCenter: async () => makeParcelCapture([]),
            assertMatchedParcelJson: (cap) => cap.responses,
            cancelScheduledPickup: async () => ({ outcome: "cancelled", detail: "已取消" }),
          }),
        DispatchWalStuckError,
        `${label} must stay fail-closed`,
      );
      assert.equal(loadDispatchCheckpoints(walPath).length, 1);
    }
  });
});
