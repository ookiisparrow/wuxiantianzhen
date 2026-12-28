import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { upsertDispatchCheckpoint } from "../stateStore.ts";
import {
  makeGoodSnap,
  makeMockCloud,
  makeTransport,
  withEngine,
  withTempDir,
} from "./_helpers.ts";

test("Wave 2 [M4-03]: executeAutoReshipTasks reconciles pending WAL BEFORE fetching autoReshipTasks and passes expectedTrackingNo to recordAutoReshipCancelOnly", async () => {
  await withTempDir("wxtz-wave2-reship-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "wal.json");
    upsertDispatchCheckpoint(walPath, {
      checkpointKey: "reship:pkg_reship_1",
      weaverId: "usr_w_1",
      weaverNo: "ZJ001",
      targetOrderIds: ["695100000001"],
      status: "pending_waybill_upload",
      waybills: [{ externalOrderId: "695100000001", trackingNo: "T2_NEW_LIVE", carrierCode: "zto" }],
      failedCarrierCode: "yunda",
      updatedAt: Date.now() - 5_000,
    });

    const callOrder: string[] = [];
    let cloudTrack = "T1_OLD";
    const cloud = makeMockCloud({
      "admin.recordAutoReship": (p) => {
        callOrder.push(`recordAutoReship:${String(p.newTrackingNo)}`);
        cloudTrack = String(p.newTrackingNo);
        return { ok: true };
      },
      "admin.getCopilotStateSnapshot": () => {
        callOrder.push(`getCopilotStateSnapshot:${cloudTrack}`);
        // Once WAL replays T2_NEW_LIVE first, cloud already moved to T2 and has NO stale T1 task!
        return {
          autoReshipTasks: cloudTrack === "T1_OLD"
            ? [{
                packageId: "pkg_reship_1",
                externalOrderIds: ["695100000001"],
                weaverId: "usr_w_1",
                weaverNo: "ZJ001",
                doudianAddressAlias: "D1-ZJ001",
                trackingNo: "T1_OLD",
                failedCarrierCode: "yunda",
              }]
            : [],
        };
      },
    });

    await withEngine(
      {
        cloud,
        egoDriver: new DoudianEgoCdpDriver({ transport: makeTransport(), cloud, dispatchCheckpointPath: walPath }),
        initialConfig: { cloudAdminToken: "tok_ok", autopilotEnabled: false },
      },
      async ({ egoDriver }) => {
        const res = await egoDriver.executeAutoReshipTasks();
        assert.equal(res.attempted, 0, "Stale T1 task must NOT execute after WAL replay upgrades cloud to T2");
        assert.equal(callOrder[0], "recordAutoReship:T2_NEW_LIVE", "WAL reconcile must run BEFORE getCopilotStateSnapshot");
        assert.equal(callOrder[1], "getCopilotStateSnapshot:T2_NEW_LIVE");
      },
    );
  });
});

test("Wave 2 [M4-03b]: executeAutoReshipTasks passes expectedTrackingNo when falling back to recordAutoReshipCancelOnly", async () => {
  const cancelOnlyPayloads: Array<Record<string, unknown>> = [];
  const cloud = makeMockCloud({
    "admin.getCopilotStateSnapshot": () => ({
      autoReshipTasks: [{
        packageId: "pkg_reship_2",
        externalOrderIds: ["695100000002"],
        weaverId: "usr_w_2",
        weaverNo: "ZJ002",
        doudianAddressAlias: "D1-ZJ002",
        trackingNo: "T1_EXACT",
        failedCarrierCode: "yunda",
      }],
    }),
    "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
    "admin.recordAutoReshipCancelOnly": (p) => {
      cancelOnlyPayloads.push(p);
      return { ok: true };
    },
  });

  await withTempDir("wxtz-wave2-m403b-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "wal.json");
    const transport = makeTransport({
      async capturePassiveJson() {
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
      async cancelOnlinePostPickup() {
        return { ok: true, outcome: "cancelled", detail: "已取消原单" };
      },
      async executeOnlinePostGroup({ input }) {
        const goodSnap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递");
        return { ok: true, firstSnapshot: goodSnap, secondSnapshot: goodSnap, submitted: false, resetDone: true, capturedTrackingNos: [] };
      },
    });
    await withEngine(
      {
        cloud,
        egoDriver: new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: walPath }),
        initialConfig: { cloudAdminToken: "tok_ok", autopilotEnabled: false },
      },
      async ({ egoDriver }) => {
        await assert.rejects(
          () =>
            egoDriver.executeAutoReshipTasks({
              assertWriteAllowed: (op) => {
                if (op === "dispatch_submit") throw new Error("WRITE_FIREWALL_BLOCKED: test halt before rebook");
              },
            }),
          /WRITE_FIREWALL_BLOCKED/,
        );
        assert.equal(cancelOnlyPayloads.length, 1);
        assert.equal(
          cancelOnlyPayloads[0]!.expectedTrackingNo,
          "T1_EXACT",
          "recordAutoReshipCancelOnly must carry expectedTrackingNo CAS guard",
        );
      },
    );
  });
});

test("Wave 2 [M5-05 & M4-02]: pullOrdersAndAftersales and processPendingAutoCancels reconcile WAL first, and clearing disk WAL auto-clears in-memory dispatch_wal_stuck card", async () => {
  await withTempDir("wxtz-wave2-wal-pregate-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "wal.json");
    upsertDispatchCheckpoint(walPath, {
      checkpointKey: "usr_w_1",
      weaverId: "usr_w_1",
      weaverNo: "ZJ001",
      targetOrderIds: ["695100000009"],
      status: "pending_waybill_upload",
      waybills: [{ externalOrderId: "695100000009", trackingNo: "T_LIVE_009", carrierCode: "zto" }],
      updatedAt: Date.now() - 5_000,
    });

    const events: string[] = [];
    const cloud = makeMockCloud({
      "admin.importDouyinLogistics": (p) => {
        const rows = (p.rows ?? []) as Array<{ externalOrderId?: string; trackingNo?: string }>;
        events.push(`importLogistics:${rows.map((r) => r.trackingNo).join(",")}`);
        return {
          pickupScheduledUpdated: rows.length,
          shippedUpdated: 0,
          signedUpdated: 0,
          skippedCount: 0,
          failedCount: 0,
          failedExternalOrderIds: [],
          results: rows.map((r) => ({ externalOrderId: r.externalOrderId, status: "updated" })),
        };
      },
      "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
      "admin.overview": () => {
        events.push("overview");
        return { aftersaleCases: [] };
      },
    });

    await withEngine(
      {
        cloud,
        egoDriver: new DoudianEgoCdpDriver({
          cloud,
          dispatchCheckpointPath: walPath,
          transport: makeTransport({
            async runDeltaProbe() {
              events.push("deltaProbe");
              return {
                ok: true,
                checkedAt: Date.now(),
                durationMs: 10,
                stockUpOrders: 0,
                aftersaleWaitAuditCount: 0,
                aftersalePlatformAutoCount: 0,
                aftersaleAggregateTotal: 0,
                aftersaleListTotal: 0,
                latestAftersaleId: "",
                authRedirected: false,
                captchaDetected: false,
              };
            },
          }),
        }),
        initialConfig: { cloudAdminToken: "tok_ok", autopilotEnabled: false, enableAutoStockCruise: false },
      },
      async ({ engine }) => {
        // Seed an in-memory dispatch_wal_stuck card as if an earlier attempt had failed before Parcel Center indexed it.
        const intern = engine as unknown as {
          st: { exceptions: Array<{ id: string; kind: string; severity: string; title: string; detail: string; createdAt: number; checkpointKey?: string }> };
        };
        intern.st.exceptions.push({
          id: "exc_wal_old",
          kind: "dispatch_wal_stuck",
          severity: "critical",
          title: "发件 WAL 卡单阻断",
          detail: "旧卡单",
          createdAt: Date.now() - 60_000,
          checkpointKey: "usr_w_1",
        });

        await engine.runOrdersAndStockCruise({ pullOnly: true });
        assert.equal(events[0], "importLogistics:T_LIVE_009", "pullOrdersAndAftersales must reconcile pending WAL BEFORE deltaProbe / pull");
        assert.equal(fs.existsSync(walPath) ? JSON.parse(fs.readFileSync(walPath, "utf8")).length : 0, 0);
        assert.equal(
          engine.getSnapshot().exceptions.some((e) => e.kind === "dispatch_wal_stuck"),
          false,
          "Once disk WAL reconciles cleanly, stale in-memory dispatch_wal_stuck card must auto-clear",
        );
      },
    );
  });
});
