import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { attemptAriaSelectorHeal, isAriaHealerConfigured } from "../ariaHealer.ts";
import { scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { buildExportTriggerScriptSnippet } from "../ego/exportCenterDriver.ts";
import { classifyFrontierPayloadEvents } from "../ego/frontierListener.ts";
import { DOUDIAN_DIRECT_REQUEST_JS, DOM_HELPERS_JS, META_PARSER_JS } from "../ego/inPageSnippets.ts";
import { SHARED_DOUDIAN_RULES_JS } from "../ego/sharedRulesSnippet.ts";
import { runDispatchWaveWriter } from "../writers/dispatchWriter.ts";
import {
  makeDispatchGroup, makeGoodSnap, makeMockCloud, makeOkCap, makeSubmitRes, makeTransport, withTempDir, withTestBrowserLock,
} from "./_helpers.ts";

test("Wave 8 [M1-05]: parallel order pagination retries page 0 on small total -1 jitter instead of setting truncated=true", async () => {
  let page0Calls = 0;
  const ctx = vm.createContext({
    globalThis: {},
    URL,
    setTimeout,
    clearTimeout,
    sleepIn: async () => {},
    location: { href: "https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up", origin: "https://fxg.jinritemai.com" },
    safeFetchJson: async (url: string) => {
      const m = /[?&]page=(\d+)/.exec(url);
      const page = m ? Number(m[1]) : 0;
      if (page === 0) {
        page0Calls++;
        if (page0Calls === 1) {
          // Initially reports total=3 across 2 pages (pageSize=2), then 1 order closes mid-pagination so total becomes 2
          return { ok: true, status: 200, body: { code: 0, data: [{ order_id: "O1" }, { order_id: "O2" }], total: 3 } };
        }
        return { ok: true, status: 200, body: { code: 0, data: [{ order_id: "O1" }, { order_id: "O2" }], total: 2 } };
      }
      return { ok: true, status: 200, body: { code: 0, data: [], total: 2 } };
    },
  });
  ctx.globalThis = ctx;
  vm.runInContext(`${SHARED_DOUDIAN_RULES_JS}\n${DOM_HELPERS_JS}\n${META_PARSER_JS}\n${DOUDIAN_DIRECT_REQUEST_JS}\nglobalThis.__run = runDirectPagination;`, ctx);
  const run = ctx.__run as (opts: any) => Promise<any>;
  const out = await run({ kind: "orderList", reqOpts: {}, paginate: true, maxPages: 10, parallelOrders: true, interPageMs: 0 });
  assert.equal(out.truncated, false, "total -1 jitter verified by fresh page 0 must NOT set truncated=true");
  assert.equal(out.totalReported, 2);
  assert.ok(page0Calls >= 2);
});

test("Wave 8 [M1-06 & M1-07]: RESUME_TASK_ID tolerates single-step miss as queued, aftersale export enforces order_id, and Frontier todo ID includes todoNum", async () => {
  // 1) M1-06: maxPollTries=1 with RESUME_TASK_ID missing once returns "queued" (not premature "failed")
  const snippet1 = buildExportTriggerScriptSnippet({
    reportKind: "orders", startSec: 1700000000, endSec: 1700086400, saveDir: "/tmp/x",
    resumeTaskId: "task_lag_1", maxPollTries: 1, pollDelayMs: 0,
  });
  const mkWin = (fetchImpl: (u: string, init?: any) => Promise<any>) => {
    const win: any = {
      location: { href: "https://fxg.jinritemai.com/ffa/morder/order/list", origin: "https://fxg.jinritemai.com", protocol: "https:" },
      fetch: fetchImpl,
      setTimeout, clearTimeout, setInterval, clearInterval,
      document: { cookie: "", readyState: "complete", querySelectorAll: () => [], querySelector: () => null, body: { innerText: "" } },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    };
    const c = vm.createContext({
      window: win, globalThis: win, document: win.document, location: win.location, localStorage: win.localStorage,
      fetch: fetchImpl, Headers, AbortController, TextDecoder, URL, URLSearchParams, btoa, atob, setTimeout, clearTimeout, setInterval, clearInterval,
    });
    return c;
  };
  const resLag = await vm.runInContext(`(async () => await ${snippet1})()`, mkWin(async () => new Response(JSON.stringify({ code: 0, data: { task_list: [] } }), { status: 200, headers: { "content-type": "application/json" } })));
  assert.equal(resLag.status, "queued", "single-step resume miss (maxPollTries=1) must return queued instead of failing immediately");

  // 2) M1-07: aftersales export always preserves order_id even if remembered_fields omitted it
  let capturedExportBody: any = null;
  const snippetAfter = buildExportTriggerScriptSnippet({
    reportKind: "aftersales", startSec: 1700000000, endSec: 1700086400, saveDir: "/tmp/x",
    maxPollTries: 1, pollDelayMs: 0,
  });
  await vm.runInContext(`(async () => await ${snippetAfter})()`, mkWin(async (url: string, init?: any) => {
    if (url.includes("/aftersale/export/config")) {
      return new Response(JSON.stringify({ code: 0, data: { export_version: 2, remembered_fields: ["aftersale_id", "refund_amount"], default_selected_fields: ["order_id", "aftersale_id"] } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/aftersale/export?")) {
      capturedExportBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ code: 0, data: { task_id: "af_t1" } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ code: 0, data: { task_list: [{ task_id: "af_t1", status: 1 }] } }), { status: 200, headers: { "content-type": "application/json" } });
  }));
  assert.ok(Array.isArray(capturedExportBody?.custom_export_fields) && capturedExportBody.custom_export_fields.includes("order_id"), "aftersale export must enforce order_id column");
  assert.equal(capturedExportBody?.remember_choice, false);

  // 3) M1-07: Frontier todo_<rawId> includes todoNum so count increments are not deduped away
  const ev1 = classifyFrontierPayloadEvents({ "230001": [{ id: "notice_99", content_struct: JSON.stringify({ todo_desc: "待处理售后", todo_num: 1 }) }] }, 1000);
  const ev2 = classifyFrontierPayloadEvents({ "230001": [{ id: "notice_99", content_struct: JSON.stringify({ todo_desc: "待处理售后", todo_num: 2 }) }] }, 2000);
  assert.notEqual(ev1[0]?.id, ev2[0]?.id, "todo count change on same rawId must produce distinct event IDs");
});

test("Wave 8 [M8-03]: external notFound does not freeze reconcile watermarks, and orphan negative bill CSV is quarantined", async () => {
  const cursors: any[] = [];
  const transport = makeTransport({
    async capturePassiveJson({ urlPatterns }) {
      const p = urlPatterns.join(",");
      if (p.includes("getPackageList")) {
        return {
          ...makeOkCap("https://fxg.jinritemai.com/shopuser/power/getPackageList", {
            code: 0,
            data: { total: 1, list: [{ order_id: "6957000000000800001", track_no: "YD_MANUAL_EXT_1", company_code: "yunda", package_state: 2, pickup_time: 1795572000 }] },
          }),
          newestItemEpochSec: 1795572000,
        };
      }
      return {
        ...makeOkCap("https://fxg.jinritemai.com/QuerySettlementList", {
          code: 0,
          data: { total: 1, list: [{ track_no: "YD_MANUAL_EXT_1", bill_amount: 500, settle_time: "2026-11-24 10:00:00" }] },
        }),
        newestItemEpochSec: 1795572100,
      };
    },
  });
  const cloud = makeMockCloud({
    "admin.importDouyinLogistics": () => ({ shippedUpdated: 0, signedUpdated: 0, notFoundIds: ["6957000000000800001"], casConflictIds: [] }),
    "admin.reconcileDouyinShippingBills": () => ({ updatedCount: 0, notFoundTrackingNos: ["YD_MANUAL_EXT_1"], casConflictTrackingNos: [] }),
  });
  const driver = new DoudianEgoCdpDriver({ transport, cloud, onSyncCursors: (c) => cursors.push({ ...c }) });
  await driver.reconcileParcelsAndBills();
  const last = driver.getSyncCursors();
  assert.equal(last.parcelWatermarkSec, 1795572000, "external notFound parcel must NOT freeze parcelWatermarkSec");
  assert.equal(last.shippingBillWatermarkSec, 1795572100, "external notFound bill must NOT freeze shippingBillWatermarkSec");
  assert.ok(cursors.length >= 2);

  // Orphan negative-net shipping bill CSV moves to quarantine/ instead of looping in root
  await withTempDir("wxtz-w8-bill-", async (dir) => {
    const csvPath = path.join(dir, "shipping_bill_neg.csv");
    fs.writeFileSync(csvPath, "运单号,计费时间,账单类型,结算金额(元)\nYD_ORPHAN_NEG,2026-11-24 10:00:00,运费退费,-5.00\n", "utf8");
    const scan = await scanAndIngestCsvHotFolder({
      hotFolderDir: dir,
      cloud: makeMockCloud({
        "admin.reconcileDouyinShippingBills": () => ({ updatedCount: 0, negativeNetTrackingNos: ["YD_ORPHAN_NEG"], casConflictTrackingNos: [] }),
      }),
    });
    assert.ok((scan.quarantinedFiles?.length ?? 0) >= 1, "orphan negative-net bill CSV must be quarantined to break retry loop");
    assert.equal(fs.existsSync(csvPath), false, "quarantined negative-net bill CSV must be moved out of root folder");
  });
});

test("Wave 8 [M7-07]: ariaHealer reports disabled boundary explicitly and dispatchWriter retries once on L1 recovery", async () => {
  assert.equal(isAriaHealerConfigured(""), false);
  const healRes = await attemptAriaSelectorHeal({
    healerUrl: "", section: "onlinePost", fieldKey: "searchInput", failedSelector: "#x", ariaSnapshot: "",
    verifyCandidate: async () => false,
  });
  assert.equal(healRes.healed, false);
  assert.equal(healRes.disabled, true);

  let execAttempts = 0;
  const group = makeDispatchGroup({ weaverId: "usr_w8_l1", weaverNo: "ZJ26801", orderIds: ["6957000000000800099"] });
  const transport = makeTransport({
    async executeOnlinePostGroup({ input }) {
      execAttempts++;
      if (execAttempts === 1) {
        // Transient Gate 1 miss (0 orders selected) -> decideDispatchRecovery returns retry_after_l0_action
        const emptySnap = makeGoodSnap([], input.weaverNo, "韵达快递");
        return { ok: false, firstSnapshot: emptySnap, secondSnapshot: emptySnap, submitted: false, capturedTrackingNos: [], error: "列表尚未渲染" };
      }
      return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD_L1_RETRY_OK"], "韵达快递");
    },
  });
  const res = await withTestBrowserLock((lockToken) => runDispatchWaveWriter({
    groups: [group], liveRefundedOrderIds: [], primaryCarrier: "yunda", fallbackCarrier: "zhongtong", maxFreightFen: 600,
    transport, locators: { writers: { onlinePost: {} } } as any, lockToken,
    proposeL1Recovery: () => ({ action: "close_benign_popup", buttonText: "知道了", confidence: 0.99, reason: "关闭遮挡弹窗" }),
  }, { mode: "full_auto" }));
  assert.equal(execAttempts, 2, "dispatchWriter must retry once when decideDispatchRecovery routes to retry_after_l0_action");
  assert.equal(res.dispatchedWeavers, 1);
  assert.equal(res.capturedWaybills, 1);
});
