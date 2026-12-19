import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { evaluateCancelPickupAfterState } from "../egoDriver.ts";
import { parseDoudianOrderSearchListJson, parseDoudianShippingBillJson } from "../jsonParsers.ts";
import { DEFAULT_PROD_CLOUD_ENDPOINT_URL } from "../server.ts";
import { loadWorkstationState, saveWorkstationState } from "../stateStore.ts";
import { runStockDrawerSyncWriter } from "../writers/stockDrawerWriter.ts";
import { generateStockUpdateXlsx } from "../xlsxFallback.ts";
import { makeMockCloud, makeTransport, withTempDir, withTestBrowserLock, withWorkstationServer } from "./_helpers.ts";

void test("RC5-a: 已取件/已收件/待自提在页面内 PICKED_UP_RE 与 Node 端 evaluateCancelPickupAfterState 判定应一致", () => {
  const dispatchDomPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../ego/in-page/dispatchDom.ts");
  const src = fs.readFileSync(dispatchDomPath, "utf8");
  const m = src.match(/const PICKED_UP_RE\s*=\s*(\/[^/\n]+\/);/);
  assert.ok(m?.[1], "应能在 ego/in-page/dispatchDom.ts 中找到页面内 PICKED_UP_RE");
  const inPagePickedUpRe = new RegExp(m[1].slice(1, -1));

  for (const label of ["已取件", "已收件", "待自提"]) {
    const rowText = `运单 YD1234567890 ${label}`;
    assert.equal(inPagePickedUpRe.test(rowText), true, `页面内正则命中 ${label}`);
    const verdict = evaluateCancelPickupAfterState({
      afterRowText: rowText,
      pageCancelledText: false,
      isLoading: false,
      hasExplicitEmptyState: false,
      renderedRowCount: 1,
    });
    assert.equal(
      verdict.outcome,
      "already_picked_up",
      `Node 端 evaluateCancelPickupAfterState 对「${label}」也必须判为 already_picked_up`,
    );
  }
});

void test("RC5-b: jsonParsers 对运费账单执行显式 Fail-Closed 单位契约，无单位裸整数统一拒收，显式 fen/yuan 同值一致", () => {
  // 订单解析：字符串纯整数 "1200" 按分解析为 1200 分
  const ordRes = parseDoudianOrderSearchListJson({
    data: {
      list: [
        {
          shop_order_id: "6948000000000050001",
          order_status: 2,
          pay_amount: "1200",
          receiver_info: { post_receiver: "林*", post_tel: "138****0001", post_addr: { province: "浙江省", city: "杭州市" } },
          product_item: [{ item_order_id: "6948000000000050001", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: "1200" }],
        },
      ],
    },
  });
  assert.equal(ordRes.rows[0]?.paidFen, 1200);

  // 无显式单位时，数字 1200 与字符串 "1200" 必须一致 Fail-Closed 拒收（禁止猜测单位）
  const bareRes = parseDoudianShippingBillJson({
    data: {
      list: [
        { id: "bill_rc5b_num", logisticsNo: "YD555500000001", settlementAmount: 1200, settlementTime: "2026-12-14 10:00:00" },
        { id: "bill_rc5b_str", logisticsNo: "YD555500000002", settlementAmount: "1200", settlementTime: "2026-12-14 10:00:00" },
      ],
    },
  });
  assert.equal(bareRes.bills.length, 0);
  assert.equal(bareRes.errors.length, 2);

  // 显式单位 / 小数元字符串 / settlementAmountYuan 均按精确契约解析
  const explicitRes = parseDoudianShippingBillJson({
    data: {
      list: [
        { id: "b_fen_num", logisticsNo: "YD_FEN_NUM", settlementAmount: 1200, amountUnit: "fen" },
        { id: "b_fen_str", logisticsNo: "YD_FEN_STR", settlementAmount: "1200", amountUnit: "fen" },
        { id: "b_yuan_num", logisticsNo: "YD_YUAN_NUM", settlementAmount: 1200, amountUnit: "yuan" },
        { id: "b_yuan_str", logisticsNo: "YD_YUAN_STR", settlementAmount: "1200", amountUnit: "yuan" },
        { id: "b_dec", logisticsNo: "YD_DEC", settlementAmount: "3.39" },
        { id: "b_yuan_field", logisticsNo: "YD_YUAN_FIELD", settlementAmount: "300", settlementAmountYuan: "3" },
      ],
    },
  });
  assert.equal(explicitRes.errors.length, 0);
  const byTrack = new Map(explicitRes.bills.map((b) => [b.trackingNo, b.totalCostFen]));
  assert.equal(byTrack.get("YD_FEN_NUM"), 1200);
  assert.equal(byTrack.get("YD_FEN_STR"), 1200);
  assert.equal(byTrack.get("YD_YUAN_NUM"), 120000);
  assert.equal(byTrack.get("YD_YUAN_STR"), 120000);
  assert.equal(byTrack.get("YD_DEC"), 339);
  assert.equal(byTrack.get("YD_YUAN_FIELD"), 300);
});

void test("RC5-c: xlsx 兜底改库存与抽屉改库存对未设置 allowAutoIncrease 的补库决策应一致", async () => {
  const targets = [{ skuCode: "TZ-SASA-01", productId: "prod_1", currentShelfStock: 2, targetStock: 10 }];

  const drawerRes = await withTestBrowserLock((lockToken) => runStockDrawerSyncWriter(targets, {
    transport: makeTransport(),
    locators: loadEffectiveLocators(),
    lockToken,
    currentProducts: [
      {
        productId: "prod_1",
        title: "测试款",
        skuCode: "TZ-SASA-01",
        marketPriceFen: 5800,
        discountPriceFen: 5800,
        stockNum: 2,
        presellType: 0,
        deliveryDelayDay: 0,
        checkStatus: 3,
        status: 0,
      },
    ],
    interSkuDelayMs: 0,
  }));

  const xlsxRes = generateStockUpdateXlsx(targets);
  assert.equal(drawerRes.updated, 1, "抽屉写入在 allowAutoIncrease 未设置时默认允许补库");
  assert.equal(
    xlsxRes.rowCount,
    drawerRes.updated,
    "xlsx 兜底改库存对未设置 allowAutoIncrease 的默认策略应与抽屉写入保持一致",
  );
});

void test("RC5-d: switch-env 轮换正式 refreshToken 后若后续校验返回 502，持久化不得把新 token 回写成旧已吊销 token", async () => {
  await withTempDir("wxtz-repro-rc5d-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "jwt_prod_expired_v1",
        deviceId: "dev_prod_rc5d",
        deviceRefreshToken: "ref_old_revoked_v1",
        prodEndpointLocked: true,
        autopilotEnabled: false,
      },
      prodProfile: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "jwt_prod_expired_v1",
        deviceId: "dev_prod_rc5d",
        deviceRefreshToken: "ref_old_revoked_v1",
        updatedAt: Date.now() - 60_000,
      },
    });

    let settingsCalls = 0;
    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => {
        settingsCalls++;
        if (settingsCalls === 1) {
          throw new Error("[UNAUTHORIZED] 管理员登录已过期");
        }
        throw new Error("fetch failed: 502 Bad Gateway");
      },
      "admin.refreshSession": () => ({
        token: "jwt_prod_fresh_v2",
        refreshToken: "ref_rotated_valid_v2",
        deviceId: "dev_prod_rc5d",
      }),
    });

    await withWorkstationServer(
      { statePath, queuePath: null, transport: makeTransport(), cloudClient: cloud },
      async ({ req }) => {
        const swRes = await req("/api/workstation/switch-env", {
          body: { target: "prod" },
        });
        assert.equal(swRes.status, 502, "校验探针 502 时 switch-env 提前返回 502");

        // 此时任意一次普通配置保存都会触发 syncProdProfileFromLiveConfig(liveAfter)
        const cfgRes = await req("/api/workstation/config", {
          body: { maxFreightFen: 550 },
        });
        assert.equal(cfgRes.status, 200);

        const persisted = loadWorkstationState(statePath);
        assert.equal(
          persisted.prodProfile?.deviceRefreshToken,
          "ref_rotated_valid_v2",
          "已轮换成功的新 refreshToken 不得被 live config 中尚未同步的旧已吊销 token 覆盖",
        );
      },
    );
  });
});
