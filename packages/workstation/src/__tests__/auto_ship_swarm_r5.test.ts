import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadEffectiveLocators, persistLocatorOverride } from "../ariaHealer.ts";
import { scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import { processRpcBookingResult } from "../egoDriver.ts";
import { loadDispatchCheckpoints, saveDispatchCheckpoints, upsertDispatchCheckpoint } from "../stateStore.ts";
import { WorkstationTaskQueue } from "../taskQueue.ts";
import { makeMockCloud, withTempDir } from "./_helpers.ts";

test("R5-M4: processRpcBookingResult extracts multi-order capturedWaybills and isolates failed orders cleanly", () => {
  const targets = ["6965000000000080001", "6965000000000080002", "6965000000000080003"];
  const res = processRpcBookingResult(
    targets,
    undefined,
    {
      ok: true,
      body: {
        code: 0,
        data: {
          success_fetch_tracking_no_list: [
            { shop_order_id: "6965000000000080001", track_no: "YD880000001001", company_code: "yunda" },
            { shop_order_id: "6965000000000080002", track_no: "YT880000001002", company_code: "yuantong" },
          ],
          success_deliver_list: [
            { shop_order_id: "6965000000000080001", track_no: "YD880000001001", company_code: "yunda" },
            { shop_order_id: "6965000000000080002", track_no: "YT880000001002", company_code: "yuantong" },
          ],
          fail_fetch_tracking_no_list: [
            { shop_order_id: "6965000000000080003", msg: "该订单已申请售后" },
          ],
        },
      },
    },
    undefined,
    "yunda",
  );
  assert.equal(res.capturedWaybills.length, 2);
  assert.deepEqual(res.failedOrderIds, ["6965000000000080003"]);
  assert.deepEqual(res.capturedWaybills[0], { externalOrderId: "6965000000000080001", trackingNo: "YD880000001001", carrierCode: "yunda" });
  assert.deepEqual(res.capturedWaybills[1], { externalOrderId: "6965000000000080002", trackingNo: "YT880000001002", carrierCode: "yuantong" });
});

test("R5-M1: csvHotFolder enforces staleness barrier on processed/ aftersales and preserves earlier active rows across multi-file merges", async () => {
  await withTempDir("wxtz-r5-hot-", async (hotDir) => {
    const processedDir = path.join(hotDir, "processed");
    fs.mkdirSync(processedDir, { recursive: true });
    const stalePath = path.join(processedDir, "aftersales_stale.csv");
    fs.writeFileSync(stalePath, "\uFEFF子订单编号,售后状态,售后原因\r\n6965000000000090001,待商家审核,拍错\r\n", "utf8");
    const staleDate = new Date(Date.now() - 45 * 60_000);
    fs.utimesSync(stalePath, staleDate, staleDate);

    fs.writeFileSync(
      path.join(hotDir, "orders_fresh.csv"),
      "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n6965000000000090002,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001\r\n",
      "utf8",
    );

    const cloud = makeMockCloud({ "admin.commitDouyinCsv": () => ({ createdPackages: 1 }) });
    const res = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud, processedHashes: {} });
    assert.equal(res.committedOrders, 0);
    assert.equal(res.deferredUnpairedOrders.length, 1);
  });

  // Multi-file chronological aftersales merge: older active row + newer non-overlapping active row both retained
  await withTempDir("wxtz-r5-hot-multi-", async (hotDir) => {
    const f1 = path.join(hotDir, "aftersales_1.csv");
    const f2 = path.join(hotDir, "aftersales_2.csv");
    fs.writeFileSync(f1, "\uFEFF子订单编号,售后状态,售后原因\r\n6965000000000090011,待商家审核,拍错\r\n", "utf8");
    fs.writeFileSync(f2, "\uFEFF子订单编号,售后状态,售后原因\r\n6965000000000090012,待商家审核,尺寸不合\r\n", "utf8");
    const tOlder = new Date(Date.now() - 60_000);
    const tNewer = new Date(Date.now() - 10_000);
    fs.utimesSync(f1, tOlder, tOlder);
    fs.utimesSync(f2, tNewer, tNewer);

    fs.writeFileSync(
      path.join(hotDir, "orders_pair.csv"),
      "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n6965000000000090011,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001\r\n6965000000000090012,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001\r\n",
      "utf8",
    );
    const commits: Array<Record<string, unknown>> = [];
    const cloud = makeMockCloud({ "admin.commitDouyinCsv": () => ({ createdPackages: 0, cancelledPreMake: 2 }) }, (_a, p) => commits.push(p));
    const res = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud, processedHashes: {} });
    assert.equal(res.committedOrders, 2);
    const committedIds = new Set(commits.flatMap((c) => (Array.isArray(c.refundRows) ? (c.refundRows as any[]).map((r) => r.externalOrderId) : [])));
    assert.ok(committedIds.has("6965000000000090011"));
    assert.ok(committedIds.has("6965000000000090012"));
  });
});

test("R5-M6 & M7: stateStore atomic WAL write, taskQueue non-FIFO probe bypass while paused, and ariaHealer persist/reload roundtrip", async () => {
  await withTempDir("wxtz-r5-wal-", async (dir) => {
    const walPath = path.join(dir, "dispatch.wal.json");
    upsertDispatchCheckpoint(walPath, {
      weaverId: "usr_w_1",
      weaverNo: "ZJ26001",
      targetOrderIds: ["6965000000000070001"],
      status: "submitting",
      updatedAt: Date.now(),
    });
    const loaded = loadDispatchCheckpoints(walPath);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]?.weaverId, "usr_w_1");
    saveDispatchCheckpoints(walPath, []);
    assert.equal(loadDispatchCheckpoints(walPath).length, 0);

    // ariaHealer persistLocatorOverride -> loadEffectiveLocators reflects new selector for known locator key immediately
    const overridePath = path.join(dir, "locators.override.json");
    const baseStockDrawer = loadEffectiveLocators().writers.stockDrawer;
    const realKey = Object.keys(baseStockDrawer).find((k) => !/url$|regex$/i.test(k) && typeof (baseStockDrawer as Record<string, unknown>)[k] === "string")!;
    assert.ok(realKey);
    persistLocatorOverride(overridePath, "stockDrawer", realKey, "button[data-test='healed-stock-btn']");
    const reloaded = loadEffectiveLocators(overridePath);
    assert.equal((reloaded.writers.stockDrawer as Record<string, unknown>)[realKey], "button[data-test='healed-stock-btn']");

    // taskQueue: non-FIFO skips retrying head-of-line task whose nextRetryAt is in the future so ready tasks proceed
    const ran: string[] = [];
    let failFirst = true;
    const nowRef = { ms: 1_765_500_000_000 };
    const q = new WorkstationTaskQueue({
      queuePath: path.join(dir, "queue.json"),
      nowFn: () => nowRef.ms,
      executor: async (task) => {
        ran.push(task.idempotencyKey);
        if (task.idempotencyKey === "sync_flaky" && failFirst) {
          failFirst = false;
          throw new Error("temporary network timeout");
        }
        return { summary: "ok" };
      },
    });
    q.enqueue({ kind: "sync_orders", idempotencyKey: "sync_flaky", payload: {} });
    await q.drain();
    q.enqueue({ kind: "sync_stock", idempotencyKey: "stock_ready", payload: {} });
    await q.drain();
    await q.waitForIdle(2_000);
    assert.deepEqual(ran, ["sync_flaky", "stock_ready"]);
    q.dispose();
  });
});
