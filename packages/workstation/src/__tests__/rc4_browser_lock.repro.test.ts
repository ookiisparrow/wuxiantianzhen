import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeMockCloud, withEngine, withTempDir } from "./_helpers.ts";

void test("RC4-a: 热文件夹扫描进行中时 engine.isRunning() 应为 true 以防与发件波次并发操作浏览器", async () => {
  await withTempDir("wxtz-repro-rc4a-", async (hotDir) => {
    const orderCsv = [
      "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
      "6948000000000020001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001",
    ].join("\r\n");
    const refundCsv = [
      "\uFEFF子订单编号,售后状态,售后原因",
      "6948000000000020002,待商家同意退款,不想要了",
    ].join("\r\n");
    fs.writeFileSync(path.join(hotDir, "orders_lock_test.csv"), orderCsv, "utf8");
    fs.writeFileSync(path.join(hotDir, "aftersales_lock_test.csv"), refundCsv, "utf8");

    let releaseCloud!: () => void;
    let enteredCloud!: () => void;
    const cloudEntered = new Promise<void>((resolve) => {
      enteredCloud = resolve;
    });
    const cloudGate = new Promise<void>((resolve) => {
      releaseCloud = resolve;
    });

    const cloud = makeMockCloud({
      "admin.commitDouyinCsv": async () => {
        enteredCloud();
        await cloudGate;
        return { createdPackages: 1, mergedOrders: 0, cancelledPreMake: 0, cancelPickupPendingPackageIds: [] };
      },
      "admin.overview": () => ({ aftersaleCases: [] }),
    });

    await withEngine(
      {
        cloud,
        initialConfig: {
          cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api",
          cloudAdminToken: "tok_test",
          csvHotFolderDir: hotDir,
          autopilotEnabled: false,
        },
      },
      async ({ engine }) => {
        const scanPromise = engine.scanCsvHotFolder();
        try {
          await cloudEntered;
          assert.equal(
            engine.isRunning(),
            true,
            "热文件夹扫描及其后续撤件链路执行期间 engine.isRunning() 必须为 true，防止定时波次并发抢占浏览器",
          );
        } finally {
          releaseCloud();
          await scanPromise;
        }
      },
    );
  });
});
