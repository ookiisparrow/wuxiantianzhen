import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type { WorkstationExceptionCard } from "../autopilotEngine.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { loadDispatchCheckpoints, upsertDispatchCheckpoint } from "../stateStore.ts";
import { makeMockCloud, makeTransport, withEngine, withTempDir } from "./_helpers.ts";

void test("RC3-a: 同织女两次换发写入 WAL 检查点时不应互相覆盖丢失新运单号", async () => {
  await withTempDir("wxtz-repro-rc3a-", (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");

    upsertDispatchCheckpoint(walPath, {
      weaverId: "usr_w1",
      weaverNo: "ZJ26108",
      status: "pending_waybill_upload",
      targetOrderIds: ["6948000000000010001"],
      trackingNos: ["YD900000000001"],
      updatedAt: 1_764_200_001_000,
    });

    upsertDispatchCheckpoint(walPath, {
      weaverId: "usr_w1",
      weaverNo: "ZJ26108",
      status: "submitting",
      targetOrderIds: ["6948000000000010002"],
      trackingNos: [],
      updatedAt: 1_764_200_002_000,
    });

    const entries = loadDispatchCheckpoints(walPath);
    assert.equal(entries.length, 2, "同织女不同订单/包裹批次的 WAL 检查点不得互相覆盖");
    assert.ok(
      entries.some((e) => e.trackingNos?.includes("YD900000000001")),
      "第一笔换发已拿到的新运单号 YD900000000001 不得被第二笔提交覆盖丢失",
    );
  });
});

void test("RC3-b: 超过 30 条普通告警后 dispatch_wal_stuck 高危停机锁不得被挤出失效", async () => {
  await withTempDir("wxtz-repro-rc3b-", async (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");
    upsertDispatchCheckpoint(walPath, {
      weaverId: "usr_w1",
      weaverNo: "ZJ26108",
      status: "submitting",
      targetOrderIds: ["6948000000000010099"],
      updatedAt: 1_764_200_000_000,
    });

    const cloud = makeMockCloud({
      "admin.workstationHeartbeat": () => ({ ok: true }),
    });

    await withEngine(
      {
        cloud,
        egoDriver: new DoudianEgoCdpDriver({
          transport: makeTransport(),
          cloud,
          dispatchCheckpointPath: walPath,
        }),
        initialConfig: {
          cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api",
          cloudAdminToken: "tok_test",
          autopilotEnabled: false,
        },
      },
      async ({ engine }) => {
        const internals = engine as unknown as {
          pushException: (item: Omit<WorkstationExceptionCard, "id" | "createdAt">) => void;
        };

        // 写入关键的 WAL 停机锁卡片
        internals.pushException({
          kind: "dispatch_wal_stuck",
          severity: "critical",
          title: "发件 WAL 检查点待核销（ZJ26108）",
          detail: "存在未闭环 submitting WAL 检查点，需先核销防重发",
          weaverId: "usr_w1",
          weaverNo: "ZJ26108",
        });

        // 随后涌入 30 条普通告警卡片
        for (let i = 1; i <= 30; i++) {
          internals.pushException({
            kind: "system_error",
            severity: "warn",
            title: `普通告警 #${i}`,
            detail: `测试普通告警详情 #${i}`,
          });
        }

        const snap = engine.getSnapshot();
        assert.equal(
          snap.exceptions.some((e) => e.kind === "dispatch_wal_stuck"),
          true,
          "超过 30 条告警后 critical 级 dispatch_wal_stuck 停机锁不得被静默挤出",
        );
      },
    );
  });
});
