import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { DEFAULT_PROD_CLOUD_ENDPOINT_URL } from "../server.ts";
import {
  DispatchWalStuckError,
  MAX_SUBMITTED_AUDIT_CHECKPOINTS,
  clearSubmittedAuditCheckpoints,
  deriveDispatchCheckpointKey,
  findPendingDispatchCheckpoint,
  isAuditDispatchCheckpoint,
  isPendingDispatchCheckpoint,
  loadDispatchCheckpoints,
  loadPendingDispatchCheckpoints,
  removeDispatchCheckpoint,
  sanitizeCloudSettings,
  saveDispatchCheckpoints,
  saveWorkstationState,
  upsertDispatchCheckpoint,
} from "../stateStore.ts";
import {
  makeCaptureByRoute,
  makeDeltaProbe,
  makeDispatchGroup,
  makeGoodSnap,
  makeMockCloud,
  makeParcelJson,
  makeSubmitRes,
  makeTransport,
  withTempDir,
  withWorkstationServer,
} from "./_helpers.ts";

function makeHealthyTransport() {
  return makeTransport({
    async runDeltaProbe() {
      return makeDeltaProbe({ ok: true, stockUpOrders: 0, aftersaleWaitAuditCount: 0 });
    },
  });
}

test("1. Completed status='submitted' WAL audit entry does NOT block switch-env and is cleared after cross-env switch", async () => {
  await withTempDir("wxtz-p0-wal-switch-ok-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const walPath = path.join(dir, "dispatch-wal.json");
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
        cloudAdminToken: "local_tok",
        autopilotEnabled: false,
      },
      prodProfile: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "prod_tok_valid",
        updatedAt: Date.now(),
      },
    });
    saveDispatchCheckpoints(walPath, [
      {
        checkpointKey: "dispatch:usr_w1:DY-AUDIT-01",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: ["DY-AUDIT-01"],
        status: "submitted",
        trackingNos: ["YT100001"],
        updatedAt: Date.now() - 10_000,
      },
    ]);

    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({
        doudian: { driver: "ego_cdp" },
        alertWebhook: { enabled: true, hasUrl: true, maskedUrl: "https://hook.example.com/***", source: "db" },
      }),
      "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
    });

    await withWorkstationServer(
      { statePath, queuePath: null, dispatchCheckpointPath: walPath, transport: makeHealthyTransport(), cloudClient: cloud },
      async ({ req }) => {
        const toProd = await req("/api/workstation/switch-env", {
          body: { target: "prod", runSelfCheck: false },
        });
        assert.equal(toProd.status, 200);
        const body = (await toProd.json()) as { ok: boolean; data: { target: string } };
        assert.equal(body.ok, true);
        assert.equal(body.data.target, "prod");
        assert.deepEqual(loadDispatchCheckpoints(walPath), [], "old-env submitted audit entries should be cleared after cross-env switch");

        // Now add a prod submitted audit entry and switch back to local -> also succeeds and clears
        upsertDispatchCheckpoint(walPath, {
          weaverId: "usr_w2",
          weaverNo: "ZJ26102",
          targetOrderIds: ["DY-PROD-AUDIT-01"],
          status: "submitted",
          updatedAt: Date.now(),
        });
        const toLocal = await req("/api/workstation/switch-env", {
          body: { target: "local", cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "local_tok" },
        });
        assert.equal(toLocal.status, 200);
        assert.deepEqual(loadDispatchCheckpoints(walPath), [], "prod submitted audit entries should be cleared after switching to local");
      },
    );
  });
});

test("2. Pending status='submitting', status='pending_waybill_upload', and corrupt WAL ALL block switch-env with 409 DISPATCH_WAL_STUCK", async () => {
  await withTempDir("wxtz-p0-wal-switch-block-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const walPath = path.join(dir, "dispatch-wal.json");
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
        cloudAdminToken: "local_tok",
        autopilotEnabled: false,
      },
      prodProfile: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "prod_tok_valid",
        updatedAt: Date.now(),
      },
    });

    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" } }),
      "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
    });

    await withWorkstationServer(
      { statePath, queuePath: null, dispatchCheckpointPath: walPath, transport: makeHealthyTransport(), cloudClient: cloud },
      async ({ req }) => {
        // 2a. status: "submitting"
        saveDispatchCheckpoints(walPath, [
          { weaverId: "usr_w1", weaverNo: "ZJ26101", targetOrderIds: ["DY-SUB-01"], status: "submitting", updatedAt: Date.now() },
        ]);
        const r1 = await req("/api/workstation/switch-env", { body: { target: "prod", runSelfCheck: false } });
        assert.equal(r1.status, 409);
        assert.equal(((await r1.json()) as { code: string }).code, "DISPATCH_WAL_STUCK");

        // 2b. status: "pending_waybill_upload"
        saveDispatchCheckpoints(walPath, [
          {
            weaverId: "usr_w1",
            weaverNo: "ZJ26101",
            targetOrderIds: ["DY-PEND-01"],
            status: "pending_waybill_upload",
            trackingNos: ["YT200001"],
            updatedAt: Date.now(),
          },
        ]);
        const r2 = await req("/api/workstation/switch-env", { body: { target: "prod", runSelfCheck: false } });
        assert.equal(r2.status, 409);
        assert.equal(((await r2.json()) as { code: string }).code, "DISPATCH_WAL_STUCK");

        // 2c. corrupt WAL JSON
        fs.writeFileSync(walPath, "{corrupt-wal-json", "utf8");
        const r3 = await req("/api/workstation/switch-env", { body: { target: "prod", runSelfCheck: false } });
        assert.equal(r3.status, 409);
        assert.equal(((await r3.json()) as { code: string }).code, "DISPATCH_WAL_STUCK");
      },
    );
  });
});

test("3. Targeted dispatch-wal/resolve rejects untargeted weaverId with 400 and removes ONLY matching checkpointKey while preserving sibling pending checkpoint", async () => {
  await withTempDir("wxtz-p0-wal-targeted-", async (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");
    saveDispatchCheckpoints(walPath, [
      {
        checkpointKey: "reship:pkg_1",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: ["DY-001"],
        status: "submitting",
        updatedAt: Date.now() - 2_000,
      },
      {
        checkpointKey: "reship:pkg_2",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: ["DY-002"],
        status: "pending_waybill_upload",
        updatedAt: Date.now() - 1_000,
      },
    ]);

    await withWorkstationServer(
      { dispatchCheckpointPath: walPath, queuePath: null, transport: makeHealthyTransport(), cloudClient: makeMockCloud({}) },
      async ({ req }) => {
        // Untargeted weaverId alone -> 400
        const badRes = await req("/api/workstation/dispatch-wal/resolve", {
          body: { weaverId: "usr_w1" },
        });
        assert.equal(badRes.status, 400);
        assert.equal(loadPendingDispatchCheckpoints(walPath).length, 2, "400 must not remove any WAL checkpoint");

        // Targeted checkpointKey -> removes ONLY reship:pkg_1, keeps reship:pkg_2 intact on disk
        const okRes = await req("/api/workstation/dispatch-wal/resolve", {
          body: { weaverId: "usr_w1", checkpointKey: "reship:pkg_1" },
        });
        assert.equal(okRes.status, 200);
        const remaining = loadDispatchCheckpoints(walPath);
        assert.equal(remaining.length, 1);
        assert.equal(remaining[0]?.checkpointKey, "reship:pkg_2");
        assert.deepEqual(remaining[0]?.targetOrderIds, ["DY-002"]);

        // Derived key fallback works on legacy checkpoint without explicit checkpointKey
        saveDispatchCheckpoints(walPath, [
          { weaverId: "usr_w3", weaverNo: "ZJ26103", targetOrderIds: ["DY-B", "DY-A"], status: "submitting", updatedAt: Date.now() },
        ]);
        const derivedKey = deriveDispatchCheckpointKey({ weaverId: "usr_w3", targetOrderIds: ["DY-B", "DY-A"] });
        assert.equal(derivedKey, "dispatch:usr_w3:DY-A,DY-B");
        const derivedRes = await req("/api/workstation/dispatch-wal/resolve", {
          body: { weaverId: "usr_w3", checkpointKey: derivedKey },
        });
        assert.equal(derivedRes.status, 200);
        assert.equal(loadPendingDispatchCheckpoints(walPath).length, 0);

        // wal_corrupt still allowed without checkpointKey/orderIds
        fs.writeFileSync(walPath, "{broken", "utf8");
        const corruptRes = await req("/api/workstation/dispatch-wal/resolve", {
          body: { weaverId: "wal_corrupt" },
        });
        assert.equal(corruptRes.status, 200);
        assert.deepEqual(loadDispatchCheckpoints(walPath), []);
      },
    );
  });
});

test("4. Resolving by orderIds succeeds when unique (preserving audit entries) and returns 409 AMBIGUOUS_WAL_CHECKPOINT on duplicate pending targetOrderIds", async () => {
  await withTempDir("wxtz-p0-wal-orderids-", async (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");
    saveDispatchCheckpoints(walPath, [
      {
        checkpointKey: "audit:done_1",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: ["DY-100"],
        status: "submitted",
        updatedAt: Date.now() - 5_000,
      },
      {
        checkpointKey: "reship:pkg_1",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: ["DY-100"],
        status: "submitting",
        updatedAt: Date.now() - 2_000,
      },
      {
        checkpointKey: "reship:pkg_2",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: ["DY-200", "DY-201"],
        status: "submitting",
        updatedAt: Date.now() - 1_000,
      },
    ]);

    await withWorkstationServer(
      { dispatchCheckpointPath: walPath, queuePath: null, transport: makeHealthyTransport(), cloudClient: makeMockCloud({}) },
      async ({ req }) => {
        // Unique pending match by orderIds (order-insensitive) removes ONLY reship:pkg_1, keeps audit:done_1 & reship:pkg_2
        const res1 = await req("/api/workstation/dispatch-wal/resolve", {
          body: { weaverId: "usr_w1", orderIds: ["DY-100"] },
        });
        assert.equal(res1.status, 200);
        const after1 = loadDispatchCheckpoints(walPath);
        assert.equal(after1.length, 2);
        assert.ok(after1.some((c) => c.checkpointKey === "audit:done_1" && c.status === "submitted"));
        assert.ok(after1.some((c) => c.checkpointKey === "reship:pkg_2" && c.status === "submitting"));

        // Add a second pending checkpoint with identical targetOrderIds -> 409 AMBIGUOUS_WAL_CHECKPOINT
        saveDispatchCheckpoints(walPath, [
          {
            checkpointKey: "reship:pkg_a",
            weaverId: "usr_w1",
            weaverNo: "ZJ26101",
            targetOrderIds: ["DY-DUP-1", "DY-DUP-2"],
            status: "submitting",
            updatedAt: Date.now() - 2_000,
          },
          {
            checkpointKey: "reship:pkg_b",
            weaverId: "usr_w1",
            weaverNo: "ZJ26101",
            targetOrderIds: ["DY-DUP-2", "DY-DUP-1"],
            status: "pending_waybill_upload",
            updatedAt: Date.now() - 1_000,
          },
        ]);

        const ambigRes = await req("/api/workstation/dispatch-wal/resolve", {
          body: { weaverId: "usr_w1", orderIds: ["DY-DUP-1", "DY-DUP-2"] },
        });
        assert.equal(ambigRes.status, 409);
        const ambigBody = (await ambigRes.json()) as { ok: boolean; code: string; message: string };
        assert.equal(ambigBody.ok, false);
        assert.equal(ambigBody.code, "AMBIGUOUS_WAL_CHECKPOINT");
        assert.equal(loadPendingDispatchCheckpoints(walPath).length, 2, "ambiguous error must not delete any entry");

        // Specifying exact checkpointKey resolves only the intended one
        const exactRes = await req("/api/workstation/dispatch-wal/resolve", {
          body: { weaverId: "usr_w1", checkpointKey: "reship:pkg_a" },
        });
        assert.equal(exactRes.status, 200);
        const left = loadPendingDispatchCheckpoints(walPath);
        assert.equal(left.length, 1);
        assert.equal(left[0]?.checkpointKey, "reship:pkg_b");
      },
    );
  });
});

test("5. stateStore WAL helpers: audit cap=100 preserves all pending entries, DispatchWalStuckError copies checkpointKey, sanitizeCloudSettings preserves alertWebhook", async () => {
  await withTempDir("wxtz-p0-wal-helpers-", async (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");
    const pendingEntry = {
      checkpointKey: "pending:keep_me",
      weaverId: "usr_pending",
      weaverNo: "ZJ26999",
      targetOrderIds: ["DY-KEEP"],
      status: "submitting" as const,
      updatedAt: 1,
    };
    assert.equal(isPendingDispatchCheckpoint(pendingEntry), true);
    assert.equal(isAuditDispatchCheckpoint(pendingEntry), false);

    // Seed 1 pending + 105 submitted entries via upsertDispatchCheckpoint
    upsertDispatchCheckpoint(walPath, pendingEntry);
    for (let i = 1; i <= MAX_SUBMITTED_AUDIT_CHECKPOINTS + 5; i++) {
      upsertDispatchCheckpoint(walPath, {
        checkpointKey: `audit:${i}`,
        weaverId: `usr_a_${i}`,
        weaverNo: `ZJ${i}`,
        targetOrderIds: [`DY-A-${i}`],
        status: "submitted",
        updatedAt: 1_000 + i,
      });
    }

    const all = loadDispatchCheckpoints(walPath);
    const pending = all.filter(isPendingDispatchCheckpoint);
    const audit = all.filter(isAuditDispatchCheckpoint);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.checkpointKey, "pending:keep_me");
    assert.equal(audit.length, MAX_SUBMITTED_AUDIT_CHECKPOINTS);
    assert.equal(audit.some((c) => c.checkpointKey === "audit:1"), false, "oldest submitted audit entries should be evicted");
    assert.equal(audit.some((c) => c.checkpointKey === `audit:${MAX_SUBMITTED_AUDIT_CHECKPOINTS + 5}`), true, "newest submitted audit entry should be retained");

    // clearSubmittedAuditCheckpoints removes only submitted entries and preserves pending
    const clearedCount = clearSubmittedAuditCheckpoints(walPath);
    assert.equal(clearedCount, MAX_SUBMITTED_AUDIT_CHECKPOINTS);
    assert.equal(loadDispatchCheckpoints(walPath).length, 1);
    assert.equal(loadDispatchCheckpoints(walPath)[0]?.checkpointKey, "pending:keep_me");

    // removeDispatchCheckpoint with blank checkpointKey or empty orderIds returns false
    assert.equal(removeDispatchCheckpoint(walPath, "usr_pending", { checkpointKey: "   " }), false);
    assert.equal(removeDispatchCheckpoint(walPath, "usr_pending", { orderIds: [] }), false);
    assert.equal(loadPendingDispatchCheckpoints(walPath).length, 1);

    // DispatchWalStuckError copies optional checkpointKey
    const err = new DispatchWalStuckError([
      { checkpointKey: "reship:pkg_9", weaverId: "usr_w9", weaverNo: "ZJ26109", orderIds: ["DY-9"] },
      { weaverId: "usr_w10", weaverNo: "ZJ26110", orderIds: ["DY-10"] },
    ]);
    assert.equal(err.entries[0]?.checkpointKey, "reship:pkg_9");
    assert.equal("checkpointKey" in err.entries[1]!, false);

    // sanitizeCloudSettings preserves masked alertWebhook
    const sanitized = sanitizeCloudSettings({
      doudian: { driver: "ego_cdp" },
      alertWebhook: { enabled: true, hasUrl: true, maskedUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/abc***xyz", source: "db" },
    }) as { alertWebhook?: { enabled: boolean; hasUrl: boolean; maskedUrl: string; source: string } } | undefined;
    assert.deepEqual(sanitized?.alertWebhook, {
      enabled: true,
      hasUrl: true,
      maskedUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/abc***xyz",
      source: "db",
    });
  });
});

test("6. [Blocker #1a] onWeaverNotSubmitted deletes only current pending submitting checkpoint when weaver has historical submitted audit entry", async () => {
  await withTempDir("wxtz-p0-blocker1a-", async (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");
    saveDispatchCheckpoints(walPath, [
      {
        checkpointKey: "dispatch:usr_w1:OLD_AUDIT",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: ["OLD_AUDIT"],
        status: "submitted",
        trackingNos: ["SF_AUDIT_01"],
        updatedAt: Date.now() - 60_000,
      },
    ]);

    const driver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walPath,
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({
          groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["NEW_PENDING"] })],
        }),
      }),
      transport: makeTransport({
        supportsPipelinedSubmitHook: true,
        capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }),
        async executeOnlinePostGroup({ input, beforeSubmitClick }) {
          await beforeSubmitClick?.();
          const pendingDuringSubmit = findPendingDispatchCheckpoint(walPath, "usr_w1", { orderIds: ["NEW_PENDING"] });
          assert.equal(pendingDuringSubmit?.status, "submitting");
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
          return {
            ok: false,
            firstSnapshot: snap,
            secondSnapshot: snap,
            submitted: false,
            ambiguous: false,
            capturedTrackingNos: [],
            error: "直连下单失败，错误码 100",
          };
        },
      }),
    });

    const res = await driver.executeDispatchWave({ mode: "full_auto" });
    assert.equal(res.blockedExceptions, 1);
    assert.deepEqual(loadPendingDispatchCheckpoints(walPath), [], "submitting:NEW_PENDING must be removed on explicit non-submit");
    const all = loadDispatchCheckpoints(walPath);
    assert.equal(all.length, 1);
    assert.equal(all[0]?.status, "submitted");
    assert.deepEqual(all[0]?.targetOrderIds, ["OLD_AUDIT"]);
    assert.equal(all[0]?.checkpointKey, "dispatch:usr_w1:OLD_AUDIT");
  });
});

test("7. [Blocker #1b] parcelCenter backfill matches only current pending checkpoint and never merges historical submitted audit waybills/parents", async () => {
  await withTempDir("wxtz-p0-blocker1b-", async (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");
    saveDispatchCheckpoints(walPath, [
      {
        checkpointKey: "dispatch:usr_w1:OLD_ORD",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: ["OLD_ORD"],
        parentOrderIdByTarget: { OLD_ORD: "OLD_PARENT" },
        status: "submitted",
        trackingNos: ["SF_OLD"],
        waybills: [{ externalOrderId: "OLD_ORD", trackingNo: "SF_OLD", carrierCode: "sf" }],
        updatedAt: Date.now() - 120_000,
      },
    ]);

    const importedRows: Array<Record<string, unknown>> = [];
    const driver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walPath,
      waybillRetryDelaysMs: [0],
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({
          groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["NEW_ORD"] })],
        }),
        "admin.importDouyinLogistics": (payload) => {
          importedRows.push(...((payload.rows as Array<Record<string, unknown>>) ?? []));
          return { ok: true };
        },
      }),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          aftersales: { data: { items: [] } },
          parcels: {
            data: {
              list: [makeParcelJson("SF_NEW", [{ orderId: "NEW_ORD" }], { express: "sf" })],
            },
          },
        }),
        async executeOnlinePostGroup({ input }) {
          return makeSubmitRes(input.targetOrderIds, input.weaverNo, []);
        },
      }),
    });

    const res = await driver.executeDispatchWave({ mode: "full_auto" });
    assert.equal(res.dispatchedWeavers, 1);
    assert.equal(importedRows.length, 1);
    assert.equal(importedRows[0]?.externalOrderId, "NEW_ORD");
    assert.equal(importedRows[0]?.trackingNo, "SF_NEW");

    assert.deepEqual(loadPendingDispatchCheckpoints(walPath), []);
    const all = loadDispatchCheckpoints(walPath);
    const oldCp = all.find((c) => c.targetOrderIds.includes("OLD_ORD"));
    const newCp = all.find((c) => c.targetOrderIds.includes("NEW_ORD"));
    assert.ok(oldCp, "historical submitted audit checkpoint should be preserved");
    assert.ok(newCp, "new wave submitted checkpoint should exist");
    assert.equal(newCp.status, "submitted");
    assert.deepEqual(newCp.targetOrderIds, ["NEW_ORD"]);
    assert.deepEqual(newCp.waybills, [{ externalOrderId: "NEW_ORD", trackingNo: "SF_NEW", carrierCode: "shunfeng" }]);
    assert.equal(newCp.waybills?.some((w) => w.externalOrderId === "OLD_ORD" || w.trackingNo === "SF_OLD"), false);
    assert.equal(newCp.parentOrderIdByTarget?.OLD_ORD, undefined);
    assert.equal(Object.values(newCp.parentOrderIdByTarget ?? {}).includes("OLD_PARENT"), false);
  });
});

test("8. [Gap A] switch-env re-checks WAL right before swapping endpoint and aborts with 409 DISPATCH_WAL_STUCK if pending WAL appears during probe", async () => {
  await withTempDir("wxtz-p0-gapa-race-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const walPath = path.join(dir, "dispatch-wal.json");
    const localUrl = "http://127.0.0.1:3880/wxtz-api";
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: localUrl,
        cloudAdminToken: "local_tok",
        autopilotEnabled: false,
      },
      prodProfile: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "prod_tok_valid",
        updatedAt: Date.now(),
      },
    });

    let signalProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      signalProbeStarted = resolve;
    });
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });

    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": async () => {
        signalProbeStarted();
        await probeGate;
        return { doudian: { driver: "ego_cdp" } };
      },
      "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
    });

    await withWorkstationServer(
      { statePath, queuePath: null, dispatchCheckpointPath: walPath, transport: makeHealthyTransport(), cloudClient: cloud },
      async ({ req }) => {
        const switchPromise = req("/api/workstation/switch-env", {
          body: { target: "prod", runSelfCheck: false },
        });
        await probeStarted;
        upsertDispatchCheckpoint(walPath, {
          checkpointKey: "dispatch:usr_w1:DY-RACE-01",
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          targetOrderIds: ["DY-RACE-01"],
          status: "submitting",
          updatedAt: Date.now(),
        });
        releaseProbe();

        const switchRes = await switchPromise;
        assert.equal(switchRes.status, 409);
        const switchBody = (await switchRes.json()) as { ok: boolean; code: string };
        assert.equal(switchBody.ok, false);
        assert.equal(switchBody.code, "DISPATCH_WAL_STUCK");

        const statusRes = await req("/api/workstation/status", { method: "GET" });
        assert.equal(statusRes.status, 200);
        const statusBody = (await statusRes.json()) as { ok: boolean; data: { config: { cloudEndpointUrl: string }; cloudEnvStage: string } };
        assert.equal(statusBody.data.config.cloudEndpointUrl, localUrl, "cloudEndpointUrl must NOT swap after post-probe WAL rejection");
        assert.equal(statusBody.data.cloudEnvStage, "local");
        assert.equal(loadPendingDispatchCheckpoints(walPath).length, 1);
      },
    );
  });
});

test("9. [Gap B] empty list responses with pagesCaptured=1 and newestItemEpochSec=undefined never advance watermarks to nowSec", async () => {
  const initialWm = 1_700_000_000;
  let cursorUpdates = 0;
  let lastCursors = {
    aftersaleWatermarkSec: initialWm,
    parcelWatermarkSec: initialWm,
    shippingBillWatermarkSec: initialWm,
  };

  const driver = new DoudianEgoCdpDriver({
    initialSyncCursors: { ...lastCursors },
    onSyncCursors: (next) => {
      cursorUpdates++;
      lastCursors = {
        aftersaleWatermarkSec: next.aftersaleWatermarkSec ?? initialWm,
        parcelWatermarkSec: next.parcelWatermarkSec ?? initialWm,
        shippingBillWatermarkSec: next.shippingBillWatermarkSec ?? initialWm,
      };
    },
    cloud: makeMockCloud({}),
    transport: makeTransport({
      capturePassiveJson: makeCaptureByRoute({
        orders: { code: 0, data: [] },
        aftersales: { data: { items: [] } },
        parcels: { data: { list: [] } },
        bills: { data: { list: [] } },
        extra: { pagesCaptured: 1, newestItemEpochSec: undefined },
      }),
    }),
  });

  await driver.pullOrdersAndAftersales();
  await driver.reconcileParcelsAndBills();

  assert.equal(cursorUpdates, 0, "empty responses without newestItemEpochSec must not update sync cursors");
  assert.equal(driver.getSyncCursors().aftersaleWatermarkSec, initialWm);
  assert.equal(driver.getSyncCursors().parcelWatermarkSec, initialWm);
  assert.equal(driver.getSyncCursors().shippingBillWatermarkSec, initialWm);
});
