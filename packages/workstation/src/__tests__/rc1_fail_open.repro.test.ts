import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import { batchLookupFulfillmentCards, DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { runWorkstationSelfCheck } from "../selfCheck.ts";
import { runDispatchWaveWriter } from "../writers/dispatchWriter.ts";
import { runProductCloneWriter } from "../writers/productCloneWriter.ts";
import { makeDispatchGroup, makeDraftSpec, makeMockCloud, makeTransport, withTempDir, withTestBrowserLock } from "./_helpers.ts";

void test("RC1-a: 无云端客户端时热文件夹不得把订单表归档为已处理且必须报错", async () => {
  await withTempDir("wxtz-repro-rc1a-", async (dir) => {
    const orderCsv = [
      "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
      "6948000000000001001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001",
    ].join("\r\n");
    const refundCsv = [
      "\uFEFF子订单编号,售后状态,售后原因",
      "6948000000000001002,待商家同意退款,不想要了",
    ].join("\r\n");
    const orderFile = path.join(dir, "orders_drop_test.csv");
    fs.writeFileSync(orderFile, orderCsv, "utf8");
    fs.writeFileSync(path.join(dir, "aftersales_drop_test.csv"), refundCsv, "utf8");

    const res = await scanAndIngestCsvHotFolder({
      hotFolderDir: dir,
      cloud: undefined,
    });

    assert.ok(res.errors.length > 0, "缺少 cloud 客户端时必须报错，不能静默成功");
    assert.equal(fs.existsSync(orderFile), true, "订单表在未上传云端前不得被移入 processed/ 归档");
    assert.equal(Object.keys(res.nextProcessedHashes).length, 0, "未上传云端时不得记录已处理哈希");
  });
});

void test("RC1-b: 高危制作中退单查询云端失败时不得静默返回空映射", async () => {
  const failingCloud = makeMockCloud({
    "admin.batchLookupOrderFulfillmentCards": () => {
      throw new Error("CLOUD_DOWN: 502 Bad Gateway");
    },
    "admin.lookupOrderFulfillmentCard": () => {
      throw new Error("CLOUD_DOWN: 502 Bad Gateway");
    },
  });

  await assert.rejects(
    () => batchLookupFulfillmentCards(failingCloud, ["6948000000000002001"]),
    /CLOUD_DOWN|履约|查询失败/,
    "批量与单条退单履约查询全失败时必须上抛异常，不能 fail-open 返回空 Map",
  );
});

void test("RC1-c: 自检拉取待发队列与总览均失败时地址与退单核对不得报绿 pass", async () => {
  const cloud = makeMockCloud({
    "admin.systemHealthCheck": () => ({ status: "green", checks: {} }),
    "admin.listDoudianDispatchQueue": () => {
      throw new Error("CLOUD_TIMEOUT: dispatch queue unavailable");
    },
    "admin.overview": () => {
      throw new Error("CLOUD_TIMEOUT: overview unavailable");
    },
  });

  const egoDriver = new DoudianEgoCdpDriver({ transport: makeTransport(), cloud });
  egoDriver.probeSessionAndAddressBook = async () => ({
    pageUrl: "https://fxg.jinritemai.com/ffa/mshop/address-list",
    finalUrl: "https://fxg.jinritemai.com/ffa/mshop/address-list",
    authRedirected: false,
    captchaDetected: false,
    addressBook: { normalAddressCount: 5, addAddressBlockedToday: false, addresses: [] },
  });

  const report = await runWorkstationSelfCheck({
    mode: "light",
    channelDriver: "ego_cdp",
    hasCloudToken: true,
    cloud,
    egoDriver,
    syncCloudSettings: async () => ({ drifted: false, synced: true }),
    activeCriticalExceptionCount: 0,
  });

  const aliasItem = report.items.find((i) => i.id === "dispatch_weaver_aliases");
  const refundItem = report.items.find((i) => i.id === "dispatch_refund_collision");
  assert.ok(aliasItem, "应包含 dispatch_weaver_aliases 自检项");
  assert.ok(refundItem, "应包含 dispatch_refund_collision 自检项");
  assert.notEqual(aliasItem.status, "pass", "待发队列拉取失败时地址匹配不得误报 pass");
  assert.notEqual(refundItem.status, "pass", "待发队列拉取失败时退单碰撞核对不得误报 pass");
});

void test("RC1-d: 发件 Phase 3 抛出 CDP_EVAL_TIMEOUT 时应按不确定态 fail-closed 拦截而非裸抛", async () => {
  const locators = loadEffectiveLocators();
  const transport = makeTransport({
    async executeOnlinePostGroup() {
      throw new Error("CDP_EVAL_TIMEOUT: Phase 3 verify loop exceeded 95000ms after booking POST");
    },
  });

  const result = await withTestBrowserLock((lockToken) => runDispatchWaveWriter(
    {
      transport,
      locators,
      lockToken,
      groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26108", orderIds: ["6948000000000003001"] })],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      liveRefundedOrderIds: [],
    },
    { mode: "full_auto" },
  ));

  assert.equal(result.haltedEarly, true, "Phase 3 超时不确定态应触发 haltedEarly fail-closed");
  assert.ok(result.blockedExceptions >= 1, "Phase 3 超时不确定态应记录阻断异常而非直接裸抛");
});

void test("RC1-e: 建品遇到 CAPTCHA_REQUIRED 错误时应上抛风控信号而非静默吞错转 xlsx 兜底", async () => {
  await withTempDir("wxtz-repro-rc1e-", async (dir) => {
    const locators = loadEffectiveLocators();
    const transport = makeTransport({
      async executeCloneListing() {
        return {
          ok: false,
          mode: "SaveDraft",
          readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
          checkPassed: false,
          checkMessages: [],
          error: "CAPTCHA_REQUIRED: 抖店建品页触发安全验证",
        };
      },
    });

    await assert.rejects(
      () =>
        withTestBrowserLock((lockToken) =>
          runProductCloneWriter(makeDraftSpec("TZ-RC1E-01"), {
            transport,
            locators,
            lockToken,
            fallbackOutputDir: dir,
          }),
        ),
      /CAPTCHA_REQUIRED/,
      "建品触发验证码时必须上抛风控信号触发熔断，不得静默吞错转为 XlsxFallback",
    );
  });
});
