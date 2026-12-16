import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import { assertValidOrderCapture, DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { DOUDIAN_DIRECT_REQUEST_JS, DOM_HELPERS_JS, META_PARSER_JS } from "../ego/inPageSnippets.ts";
import { SHARED_DOUDIAN_RULES_JS } from "../ego/sharedRulesSnippet.ts";
import { autoSyncPendingWeaverAddresses, createAddressAutoSyncState, maybeAutoSyncPendingWeaverAddresses } from "../engine/addressAutoSync.ts";
import { loadPendingDispatchCheckpoints } from "../stateStore.ts";
import { makeGoodSnap, makeMockCloud, makeOkCap, makeSubmitRes, makeTransport } from "./_helpers.ts";

test("Wave 10 [F01]: collision_high_risk partial isolation never injects unsubmitted colliding orders into backfill or WAL", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w10-f01-"));
  try {
    const COL1 = "6957000000000800001";
    const COL2 = "6957000000000800002";
    const CLEAN1 = "6957000000000800003";
    const group: any = {
      weaverId: "usr_w1", weaverNo: "ZJ26101", doudianAddressAlias: "D1-ZJ26101-测试",
      doudianAddrSyncState: "synced", packageCount: 3, unscheduledPackageCount: 3,
      riskLevel: "collision_high_risk",
      commaOrderIds: `${COL1},${COL2},${CLEAN1}`,
      unscheduledCommaOrderIds: `${COL1},${COL2},${CLEAN1}`,
      packages: [
        { packageId: "pkg_c1", externalOrderIds: [COL1], buyerCity: "上海市", skuSummary: "SKU-A" },
        { packageId: "pkg_c2", externalOrderIds: [COL2], buyerCity: "上海市", skuSummary: "SKU-B" },
        { packageId: "pkg_ok", externalOrderIds: [CLEAN1], buyerCity: "北京市", skuSummary: "SKU-C" },
      ],
    };
    const cloud = makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({ groups: [group] }),
      "admin.importDouyinLogistics": () => ({ pickupScheduledUpdated: 1, shippedUpdated: 0, signedUpdated: 0, notFoundIds: [], casConflictIds: [] }),
    });

    let parcelCalls = 0;
    const driverA = new DoudianEgoCdpDriver({
      transport: makeTransport({
        async queryAftersalesByOrderIds() { return makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", { code: 0, data: { list: [] } }); },
        async executeOnlinePostGroup({ input, beforeSubmitClick }) {
          await beforeSubmitClick?.();
          return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD_CLEAN_1"], "韵达快递");
        },
        async capturePassiveJson() { parcelCalls++; return makeOkCap("https://fxg.jinritemai.com/shopuser/power/getPackageList", { code: 0, data: { list: [] } }); },
      }),
      cloud, dispatchCheckpointPath: path.join(tmpDir, "a.wal.json"), waybillRetryDelaysMs: [0],
    });
    const resA = await driverA.executeDispatchWave({ mode: "full_auto", interWeaverDelayMs: 0 });
    assert.equal(resA.dispatchedWeavers, 1);
    assert.equal(resA.unresolvedWaybillOrderIds, undefined);
    assert.equal(parcelCalls, 0);

    const walPathB = path.join(tmpDir, "b.wal.json");
    const driverB = new DoudianEgoCdpDriver({
      transport: makeTransport({
        async queryAftersalesByOrderIds() { return makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", { code: 0, data: { list: [] } }); },
        async executeOnlinePostGroup({ input, beforeSubmitClick }) {
          await beforeSubmitClick?.();
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递");
          return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: true, capturedTrackingNos: [] };
        },
        async capturePassiveJson() {
          return makeOkCap("https://fxg.jinritemai.com/shopuser/power/getPackageList", {
            code: 0,
            data: { total: 1, list: [{ trackNo: "YD8020003", expressName: "韵达快递", packageState: 1, orderList: [{ skuOrderId: CLEAN1, shopOrderId: CLEAN1 }] }] },
          });
        },
      }),
      cloud, dispatchCheckpointPath: walPathB, waybillRetryDelaysMs: [0],
    });
    const resB = await driverB.executeDispatchWave({ mode: "full_auto", interWeaverDelayMs: 0 });
    assert.equal(resB.unresolvedWaybillOrderIds, undefined);
    assert.deepEqual(loadPendingDispatchCheckpoints(walPathB), []);
    await driverB.reconcilePendingDispatchWal(false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Wave 10 [F03]: addressAutoSync avoids head-of-line starvation, evicts waitingForSms on sync/change, and rethrows AUTH_EXPIRED", async () => {
  const makeTodo = (userId: string, weaverNo: string, state = "pending_sync") => ({
    userId, weaverNo, doudianAddrSyncState: state,
    address: { contactName: weaverNo, contactPhone: "13800138000", province: "浙江省", city: "杭州市", district: "西湖区", detail: "测试路100号" },
  });

  const state = createAddressAutoSyncState();
  const prepared: string[] = [];
  const cloud = {
    async invoke<T = unknown>(action: string): Promise<T> {
      if (action === "admin.getCopilotStateSnapshot") {
        return {
          addressTodos: [makeTodo("usr_w1", "ZJ001"), makeTodo("usr_w2", "ZJ002")],
          addressDeletionTodos: [
            { userId: "usr_del_blocked", weaverNo: "ZJ098", doudianAddrSyncState: "cold_evicted" },
            { userId: "usr_del_ready", weaverNo: "ZJ099", doudianAddrSyncState: "cold_evicted" },
          ],
        } as T;
      }
      return { ok: true } as T;
    },
  };
  const prepare = async (a: any) => {
    prepared.push(`${a.kind}:${a.weaverId}`);
    if (a.kind === "verify_delete_3locks") {
      return a.weaverId === "usr_del_blocked"
        ? { driver: "ego_cdp" as const, readyForSmsInput: false, safeToDelete: false, blockReason: "仍有在途包裹" }
        : { driver: "ego_cdp" as const, readyForSmsInput: false, safeToDelete: true, deleted: true };
    }
    return { driver: "ego_cdp" as const, readyForSmsInput: true };
  };
  const r1 = await autoSyncPendingWeaverAddresses({ cloud, now: 1000, channelDriver: "ego_cdp", state, prepare, onAlert: () => {} });
  const r2 = await autoSyncPendingWeaverAddresses({ cloud, now: 400_000, channelDriver: "ego_cdp", state, prepare, onAlert: () => {} });
  assert.equal(r1.deleted, 1);
  assert.ok(prepared.includes("verify_delete_3locks:usr_del_ready"));
  assert.ok(prepared.includes("prefill_new:usr_w2"));
  assert.equal(r2.deleted, 1);

  const state2 = createAddressAutoSyncState();
  let phase: "initial" | "synced" | "dirty" = "initial";
  const dirtyPrepared: string[] = [];
  const cloud2 = {
    async invoke<T = unknown>(action: string): Promise<T> {
      if (action === "admin.getCopilotStateSnapshot") {
        if (phase === "initial") return { addressTodos: [makeTodo("usr_w1", "ZJ001", "pending_sync")], addressDeletionTodos: [] } as T;
        if (phase === "synced") return { addressTodos: [], addressDeletionTodos: [] } as T;
        return { addressTodos: [makeTodo("usr_w1", "ZJ001", "dirty_addr_changed")], addressDeletionTodos: [] } as T;
      }
      return { canDelete: true } as T;
    },
  };
  await autoSyncPendingWeaverAddresses({ cloud: cloud2, now: 1000, channelDriver: "ego_cdp", state: state2, prepare: async (a: any) => { dirtyPrepared.push(`${phase}:${a.weaverId}`); return { driver: "ego_cdp" as const, readyForSmsInput: true }; }, onAlert: () => {} });
  phase = "synced";
  await autoSyncPendingWeaverAddresses({ cloud: cloud2, now: 400_000, channelDriver: "ego_cdp", state: state2, prepare: async () => ({ driver: "ego_cdp" as const, readyForSmsInput: true }), onAlert: () => {} });
  phase = "dirty";
  const rDirty = await autoSyncPendingWeaverAddresses({ cloud: cloud2, now: 800_000, channelDriver: "ego_cdp", state: state2, prepare: async (a: any) => { dirtyPrepared.push(`${phase}:${a.weaverId}`); return { driver: "ego_cdp" as const, readyForSmsInput: true }; }, onAlert: () => {} });
  assert.equal(rDirty.attempted, 1);
  assert.deepEqual(dirtyPrepared, ["initial:usr_w1", "dirty:usr_w1"]);

  const state3 = createAddressAutoSyncState();
  await assert.rejects(
    () => maybeAutoSyncPendingWeaverAddresses({
      cloud: { async invoke<T = unknown>(): Promise<T> { return { addressTodos: [makeTodo("usr_w1", "ZJ001")], addressDeletionTodos: [] } as T; } },
      now: 1_000_000, channelDriver: "ego_cdp", state: state3,
      prepare: async () => { throw new Error("AUTH_EXPIRED: 抖店登录已失效"); },
      onAlert: () => {},
    }),
    /AUTH_EXPIRED/,
  );
});

test("Wave 10 [F04]: runDirectPagination merges r0Fresh so shifted orders are never dropped and assertValidOrderCapture accepts jitter-verified total", async () => {
  let liveOrders = ["O5", "O4", "O3", "O2", "O1"];
  let page0Calls = 0;
  const ctx: any = vm.createContext({
    globalThis: {}, URL, setTimeout, clearTimeout, sleepIn: async () => {},
    location: { href: "https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up", origin: "https://fxg.jinritemai.com" },
    safeFetchJson: async (url: string) => {
      const m = /[?&]page=(\d+)/.exec(url);
      const page = m ? Number(m[1]) : 0;
      const slice = liveOrders.slice(page * 2, (page + 1) * 2).map((id) => ({ order_id: id }));
      const total = liveOrders.length;
      if (page === 0) { page0Calls++; if (page0Calls === 1) liveOrders = ["O4", "O3", "O2", "O1"]; }
      return { ok: true, status: 200, body: { code: 0, data: slice, total } };
    },
  });
  ctx.globalThis = ctx;
  vm.runInContext(`${SHARED_DOUDIAN_RULES_JS}\n${DOM_HELPERS_JS}\n${META_PARSER_JS}\n${DOUDIAN_DIRECT_REQUEST_JS}\nglobalThis.__run = runDirectPagination;`, ctx);
  const out = await ctx.__run({ kind: "orderList", reqOpts: {}, paginate: true, maxPages: 10, parallelOrders: true, interPageMs: 0 });
  const capturedIds = [...new Set(out.responses.flatMap((r: any) => (r.body?.data ?? []).map((x: any) => x.order_id)))];
  assert.equal(out.truncated, false);
  assert.ok(capturedIds.includes("O3"), "shifted order O3 must be merged from r0Fresh");
  assert.doesNotThrow(() => assertValidOrderCapture({ pageUrl: out.finalUrl, ...out }, "抓单拦退"));
});

test("Wave 10 [F05]: shippingBillWatermarkSec freezes on skippedReversalCount > 0 and hot-folder refuses to quarantine mixed retryable bill CSVs", async () => {
  const reversalTs = 1795572100;
  const driver = new DoudianEgoCdpDriver({
    transport: makeTransport({
      async capturePassiveJson({ urlPatterns }) {
        if (urlPatterns.join(",").includes("getPackageList")) {
          return { ...makeOkCap("https://fxg.jinritemai.com/shopuser/power/getPackageList", { code: 0, data: { total: 0, list: [] } }), newestItemEpochSec: reversalTs };
        }
        return {
          ...makeOkCap("https://fxg.jinritemai.com/QuerySettlementList", {
            code: 0,
            data: { total: 1, list: [{ id: "B_REV_1", logisticsNo: "TRK_REV_WAIT", settlementAmount: -500, amountUnit: "fen", settleTime: reversalTs, extendMap: { charge_node: "Order_Canceled" } }] },
          }),
          newestItemEpochSec: reversalTs,
        };
      },
    }),
    cloud: makeMockCloud({
      "admin.importDouyinLogistics": () => ({ shippedUpdated: 0, signedUpdated: 0, notFoundIds: [], casConflictIds: [] }),
      "admin.reconcileDouyinShippingBills": () => ({ updatedCount: 0, notFoundTrackingNos: [], casConflictTrackingNos: [], skippedReversalCount: 1, negativeNetTrackingNos: [] }),
    }),
  });
  await driver.reconcileParcelsAndBills();
  assert.equal(driver.getSyncCursors().shippingBillWatermarkSec, undefined);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w10-f05-"));
  try {
    const csvPath = path.join(tmpDir, "bills_mixed.csv");
    fs.writeFileSync(csvPath, "运单号,计费时间,账单类型,结算金额(元)\nTRK_CAS_1,2026-11-24 10:00:00,基础运费,6.00\nTRK_NEG_2,2026-11-24 10:05:00,运费退费,-5.00\n", "utf8");
    const scan = await scanAndIngestCsvHotFolder({
      hotFolderDir: tmpDir, chunkSize: 1,
      cloud: makeMockCloud({
        "admin.reconcileDouyinShippingBills": (payload: any) =>
          payload.bills[0]?.trackingNo === "TRK_CAS_1"
            ? { updatedCount: 0, casConflictTrackingNos: ["TRK_CAS_1"], negativeNetTrackingNos: [], skippedReversalCount: 0 }
            : { updatedCount: 0, casConflictTrackingNos: [], negativeNetTrackingNos: ["TRK_NEG_2"], skippedReversalCount: 0 },
      }),
    });
    assert.equal(fs.existsSync(csvPath), true);
    assert.equal(scan.quarantinedFiles?.length ?? 0, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
