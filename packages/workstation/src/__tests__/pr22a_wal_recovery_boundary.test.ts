import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { DEFAULT_PROD_CLOUD_ENDPOINT_URL, migrateLegacyWorkstationStateIfNeeded } from "../server.ts";
import {
  DispatchWalStuckError,
  deriveDispatchCheckpointKey,
  loadDispatchCheckpoints,
  loadPendingDispatchCheckpoints,
  saveDispatchCheckpoints,
  saveWorkstationState,
  upsertDispatchCheckpoint,
} from "../stateStore.ts";
import {
  makeCaptureByRoute,
  makeDispatchGroup,
  makeGoodSnap,
  makeMockCloud,
  makeParcelJson,
  makeSubmitRes,
  makeTransport,
  withTempDir,
  withWorkstationServer,
} from "./_helpers.ts";

const LOCAL_DB = "http://127.0.0.1:3880/wxtz-api";
const PROD_DB = DEFAULT_PROD_CLOUD_ENDPOINT_URL;

function makeIdleCloud(extra: Record<string, (p: Record<string, unknown>) => unknown> = {}) {
  return makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
    "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
    "admin.overview": () => ({ envStage: "local", aftersaleCases: [] }),
    "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
    "admin.getCopilotStateSnapshot": () => ({ autoReshipTasks: [] }),
    ...extra,
  });
}

test("PR-22a.1 (3 path configs): explicit path, default derived path, and no persistent path blocking real dispatch & auto-reship", async () => {
  await withTempDir("wxtz-pr22a-paths-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const explicitWalPath = path.join(dir, "custom-explicit-wal.json");
    const defaultDerivedWalPath = `${statePath}.dispatch-wal.json`;

    // 1a. Explicit dispatchCheckpointPath writes ONLY to explicit path, not derived default path
    {
      const imported: Array<{ externalOrderId: string; trackingNo: string }> = [];
      const cloud = makeIdleCloud({
        "admin.listDoudianDispatchQueue": () => ({
          groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948220000000000001"] })],
        }),
        "admin.importDouyinLogistics": (p) => {
          for (const row of (p.rows as Array<{ externalOrderId: string; trackingNo: string }>) ?? []) {
            imported.push(row);
          }
          return { pickupScheduledUpdated: imported.length };
        },
      });
      await withWorkstationServer(
        {
          statePath,
          queuePath: null,
          dispatchCheckpointPath: explicitWalPath,
          transport: makeTransport({
            capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }),
            async executeOnlinePostGroup({ input }) {
              return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD22A_EXP_001"]);
            },
          }),
          cloudClient: cloud,
          waybillRetryDelaysMs: [0],
          initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto", doudianShopId: "D1" },
        },
        async ({ ws }) => {
          const res = await ws.engine.executeDispatchWave({ mode: "full_auto" });
          assert.equal(res.dispatchedWeavers, 1);
          assert.equal(fs.existsSync(explicitWalPath), true, "explicit WAL path must be created");
          assert.equal(fs.existsSync(defaultDerivedWalPath), false, "default derived WAL must not be created when explicit path is set");
          const cps = loadDispatchCheckpoints(explicitWalPath);
          assert.equal(cps.length, 1);
          assert.equal(cps[0]?.status, "submitted");
        },
      );
    }

    // 1b. Default derived path (${statePath}.dispatch-wal.json) when dispatchCheckpointPath is omitted
    {
      const cloud = makeIdleCloud({
        "admin.listDoudianDispatchQueue": () => ({
          groups: [makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: ["6948220000000000002"] })],
        }),
        "admin.importDouyinLogistics": () => ({ pickupScheduledUpdated: 1 }),
      });
      await withWorkstationServer(
        {
          statePath,
          queuePath: null,
          transport: makeTransport({
            capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }),
            async executeOnlinePostGroup({ input }) {
              return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD22A_DEF_002"]);
            },
          }),
          cloudClient: cloud,
          waybillRetryDelaysMs: [0],
          initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto", doudianShopId: "D1" },
        },
        async ({ ws }) => {
          const res = await ws.engine.executeDispatchWave({ mode: "full_auto" });
          assert.equal(res.dispatchedWeavers, 1);
          assert.equal(fs.existsSync(defaultDerivedWalPath), true, "default derived WAL path must be created");
          const cps = loadDispatchCheckpoints(defaultDerivedWalPath);
          assert.equal(cps.length, 1);
          assert.equal(cps[0]?.targetOrderIds[0], "6948220000000000002");
        },
      );
    }

    // 1c. No persistent path (statePath: null / dispatchCheckpointPath: null / whitespace) blocks real submit & real reship,
    //     while still allowing non-submitting assist_fill, unconfirmed confirm_once, dryRunReset, and cancelOnly reship.
    for (const [label, serverPathOpts] of [
      ["null_state_and_omitted_wal", { statePath: null, queuePath: null }],
      ["explicit_null_wal", { statePath, queuePath: null, dispatchCheckpointPath: null }],
      ["whitespace_wal", { statePath, queuePath: null, dispatchCheckpointPath: "   " }],
    ] as const) {
      let submitCalls = 0;
      let cancelCalls = 0;
      let reshipCancelOnly = false;
      const cloud = makeIdleCloud({
        "admin.listDoudianDispatchQueue": () => ({
          groups: [makeDispatchGroup({ weaverId: "usr_w3", weaverNo: "ZJ26103", orderIds: ["6948220000000000003"] })],
        }),
        "admin.getCopilotStateSnapshot": () => ({
          autoReshipTasks: [
            {
              packageId: "pkg_reship_nowal",
              externalOrderIds: ["6948220000000000003"],
              weaverId: "usr_w3",
              weaverNo: "ZJ26103",
              doudianAddressAlias: "D1-ZJ26103-林姨",
              trackingNo: "YD_OLD_NOWAL",
              failedCarrierCode: "yunda",
              ...(reshipCancelOnly ? { cancelOnly: true } : {}),
            },
          ],
        }),
        "admin.resetCancelledDouyinPickup": () => ({ ok: true }),
      });
      const transport = makeTransport({
        capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }),
        async executeOnlinePostGroup({ input }) {
          if (input.mode === "full_auto" && !input.dryRunReset) {
            submitCalls++;
            return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD22A_SHOULD_NEVER"]);
          }
          const carrier = input.excludedCarriers?.includes("yunda") ? "中通快递" : "韵达快递";
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, carrier);
          return {
            ok: true,
            firstSnapshot: snap,
            secondSnapshot: snap,
            submitted: false,
            resetDone: Boolean(input.dryRunReset),
            awaitingHumanConfirm: input.mode === "confirm_once",
            capturedTrackingNos: [],
          };
        },
        async cancelOnlinePostPickup({ trackingNo }) {
          cancelCalls++;
          return { outcome: "cancelled", trackingNo, detail: "cancelled" };
        },
      });

      await withWorkstationServer(
        {
          ...serverPathOpts,
          transport,
          cloudClient: cloud,
          waybillRetryDelaysMs: [0],
          initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto", doudianShopId: "D1" },
        },
        async ({ ws }) => {
          await assert.rejects(
            () => ws.engine.executeDispatchWave({ mode: "full_auto" }),
            /DISPATCH_WAL_PATH_REQUIRED/,
            `${label}: full_auto real dispatch must be blocked without persistent WAL`,
          );
          await assert.rejects(
            () => ws.engine.executeDispatchWave({ mode: "confirm_once", humanConfirmed: true }),
            /DISPATCH_WAL_PATH_REQUIRED/,
            `${label}: confirm_once + humanConfirmed real dispatch must be blocked without persistent WAL`,
          );
          await assert.rejects(
            () => ws.egoDriver.executeAutoReshipTasks(),
            /DISPATCH_WAL_PATH_REQUIRED/,
            `${label}: non-cancelOnly auto-reship must be blocked without persistent WAL`,
          );
          assert.equal(submitCalls, 0, `${label}: 0 real external submit calls allowed without persistent WAL`);
          assert.equal(cancelCalls, 0, `${label}: 0 cancel calls allowed before blocked reship`);

          const assistRes = await ws.engine.executeDispatchWave({ mode: "assist_fill" });
          assert.equal(assistRes.dispatchedWeavers, 0);
          const dryRes = await ws.engine.executeDispatchWave({ mode: "full_auto", dryRunReset: true });
          assert.equal(dryRes.dispatchedWeavers, 0);
          const confirmOnlyRes = await ws.engine.executeDispatchWave({ mode: "confirm_once" });
          assert.equal(confirmOnlyRes.dispatchedWeavers, 0);
          assert.ok(confirmOnlyRes.awaitingConfirmWeaverId);

          reshipCancelOnly = true;
          const cancelOnlyRes = await ws.egoDriver.executeAutoReshipTasks();
          assert.equal(cancelOnlyRes.reshipped, 1);
          assert.equal(cancelCalls, 1);
          assert.equal(submitCalls, 0);
        },
      );
    }
  });
});

test("PR-22a.2 (Matrix #1 write failure): WAL write failure blocks real dispatch (direct & pipelined) and rolls back reship accounting cleanly", async () => {
  await withTempDir("wxtz-pr22a-write-fail-", async (dir) => {
    // 2a. Unconditional write-failure path (parent path becomes a regular file -> ENOTDIR on any OS / user, incl. root)
    //     Covers direct dispatch, pipelined dispatch, AND auto-reship cancel-only rollback even under uid=0.
    const blockerFile = path.join(dir, "not-a-dir");
    fs.writeFileSync(blockerFile, "blocker", "utf8");
    const invalidWalPath = path.join(blockerFile, "dispatch-wal.json");
    const assertWriteFailureBlocksDispatchAndReship = async (
      failingWalPath: string,
      label: string,
      opts?: { corruptWalParentOnCancel?: string },
    ) => {
      for (const pipelined of [false, true]) {
        let submitClicked = 0;
        const driver = new DoudianEgoCdpDriver({
          dispatchCheckpointPath: failingWalPath,
          doudianShopId: "D1",
          getCloudEnvStage: () => "local",
          cloud: makeIdleCloud({
            "admin.listDoudianDispatchQueue": () => ({
              groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948220000000000010"] })],
            }),
          }),
          transport: makeTransport({
            supportsPipelinedSubmitHook: pipelined,
            capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }),
            async executeOnlinePostGroup({ input, beforeSubmitClick }) {
              if (pipelined) await beforeSubmitClick?.();
              submitClicked++;
              return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD22A_NEVER"]);
            },
          }),
        });

        await assert.rejects(
          () => driver.executeDispatchWave({ mode: "full_auto" }),
          /ENOTDIR|EACCES|EPERM|EROFS|DISPATCH_WAL/,
          `${label} (pipelined=${pipelined}): WAL write failure must block real dispatch`,
        );
        assert.equal(submitClicked, 0, `${label} (pipelined=${pipelined}): external submit must NOT fire when WAL write fails`);
      }

      // Auto-reship: if WAL write fails inside beforeSubmitClick right after cancel, recordAutoReshipCancelOnly is reported and booking never fires
      const reshipWalDir = opts?.corruptWalParentOnCancel ?? null;
      const reshipWalPath = reshipWalDir ? path.join(reshipWalDir, "dispatch-wal.json") : failingWalPath;
      if (reshipWalDir) {
        fs.mkdirSync(reshipWalDir, { recursive: true, mode: 0o700 });
        saveDispatchCheckpoints(reshipWalPath, []);
      }
      let reshipSubmitClicked = 0;
      const cancelOnlyCalls: Array<Record<string, unknown>> = [];
      const reshipDriver = new DoudianEgoCdpDriver({
        dispatchCheckpointPath: reshipWalPath,
        doudianShopId: "D1",
        getCloudEnvStage: () => "local",
        cloud: makeIdleCloud({
          "admin.getCopilotStateSnapshot": () => ({
            autoReshipTasks: [
              {
                packageId: "pkg_reship_wfail",
                externalOrderIds: ["6948220000000000011"],
                weaverId: "usr_w1",
                weaverNo: "ZJ26101",
                doudianAddressAlias: "D1-ZJ26101-林姨",
                trackingNo: "YD_OLD_WFAIL",
                failedCarrierCode: "yunda",
              },
            ],
          }),
          "admin.recordAutoReshipCancelOnly": (p) => {
            cancelOnlyCalls.push(p);
            return { ok: true };
          },
        }),
        transport: makeTransport({
          capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }),
          async cancelOnlinePostPickup({ trackingNo }) {
            if (reshipWalDir) {
              fs.rmSync(reshipWalDir, { recursive: true, force: true });
              fs.writeFileSync(reshipWalDir, "enotdir-blocker", "utf8");
            }
            return { outcome: "cancelled", trackingNo, detail: "cancelled" };
          },
          async executeOnlinePostGroup({ input, beforeSubmitClick }) {
            if (input.dryRunReset) {
              const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递");
              return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, resetDone: true, capturedTrackingNos: [] };
            }
            await beforeSubmitClick?.();
            reshipSubmitClicked++;
            return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["ZT_NEVER"], "中通快递");
          },
        }),
      });

      await assert.rejects(
        () => reshipDriver.executeAutoReshipTasks(),
        /ENOTDIR|EACCES|EPERM|EROFS|DISPATCH_WAL/,
        `${label}: auto-reship must fail closed when WAL write fails`,
      );
      assert.equal(reshipSubmitClicked, 0, `${label}: auto-reship must NOT click submit when WAL write fails`);
      assert.equal(
        cancelOnlyCalls.length,
        1,
        `${label}: cloud must be notified via recordAutoReshipCancelOnly when rebook aborts after cancel due to WAL write failure`,
      );
      assert.equal(cancelOnlyCalls[0]?.expectedTrackingNo, "YD_OLD_WFAIL");
    };

    await assertWriteFailureBlocksDispatchAndReship(invalidWalPath, "ENOTDIR parent", {
      corruptWalParentOnCancel: path.join(dir, "reship-enotdir-parent"),
    });

    // 2b. Read-only directory write failure (additional check when non-root so chmod 0500 enforces EACCES)
    const roDir = path.join(dir, "readonly-wal-dir");
    fs.mkdirSync(roDir, { recursive: true, mode: 0o700 });
    const walPath = path.join(roDir, "dispatch-wal.json");
    saveDispatchCheckpoints(walPath, []);
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

    if (!isRoot) {
      fs.chmodSync(roDir, 0o500);
      try {
        await assertWriteFailureBlocksDispatchAndReship(walPath, "chmod 0500 dir");
      } finally {
        fs.chmodSync(roDir, 0o700);
      }
    }
  });
});

test("PR-22a.3 (Matrix #2 & #3): intent-recorded unknown outcome reconciles by business key on restart, and external-succeeded before local confirm only confirms without re-calling external booking", async () => {
  await withTempDir("wxtz-pr22a-m2-m3-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const walPath = `${statePath}.dispatch-wal.json`;

    // Matrix #2: intent recorded ('submitting'), external result unknown (ambiguous timeout) -> restart checks Parcel Center by business key (parentOrderIdByTarget)
    const childOrderId = "6948220000000000020_1";
    const parentOrderId = "6948220000000000020";
    let onlinePostCalls = 0;
    const importedRows: Array<{ externalOrderId: string; parentExternalOrderId?: string; trackingNo: string }> = [];
    let parcelHasWaybill = false;

    const makeM2Cloud = () =>
      makeIdleCloud({
        "admin.listDoudianDispatchQueue": () => ({
          groups: importedRows.some((r) => r.externalOrderId === childOrderId)
            ? []
            : [
                makeDispatchGroup({
                  weaverId: "usr_w1",
                  weaverNo: "ZJ26101",
                  orderIds: [childOrderId],
                  packages: [
                    {
                      packageId: "pkg_m2",
                      externalOrderIds: [childOrderId],
                      parentExternalOrderIds: [parentOrderId],
                      skuSummary: "TZ-SASA-01 × 1",
                      buyerCity: "杭州市",
                    },
                  ],
                }),
              ],
        }),
        "admin.importDouyinLogistics": (p) => {
          for (const row of (p.rows as Array<{ externalOrderId: string; parentExternalOrderId?: string; trackingNo: string }>) ?? []) {
            importedRows.push(row);
          }
          return { pickupScheduledUpdated: ((p.rows as unknown[]) ?? []).length };
        },
      });

    // Boot 1: ambiguous timeout after writing submitting intent
    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        transport: makeTransport({
          capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }),
          async executeOnlinePostGroup({ input }) {
            onlinePostCalls++;
            const carrier = input.excludedCarriers?.includes("yunda") ? "中通快递" : "韵达快递";
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, carrier);
            return {
              ok: false,
              firstSnapshot: snap,
              secondSnapshot: snap,
              submitted: false,
              ambiguous: true,
              capturedTrackingNos: [],
              error: "CDP_EVAL_TIMEOUT: 下单响应超时",
            };
          },
        }),
        cloudClient: makeM2Cloud(),
        waybillRetryDelaysMs: [0],
        initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto", doudianShopId: "D1" },
      },
      async ({ ws }) => {
        const res = await ws.engine.executeDispatchWave({ mode: "full_auto" });
        assert.equal(res.haltedEarly, true);
        assert.equal(loadPendingDispatchCheckpoints(walPath).length, 1);
        assert.equal(loadPendingDispatchCheckpoints(walPath)[0]?.status, "submitting");
      },
    );
    assert.equal(onlinePostCalls, 1);

    // Boot 2: restart — first parcel check sees no waybill -> stays stuck & blocks; then parcel appears under parentOrderId -> reconciles & confirms without re-calling booking
    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        transport: makeTransport({
          capturePassiveJson: makeCaptureByRoute({
            aftersales: { data: { items: [] } },
            parcels: () => ({
              data: {
                list: parcelHasWaybill
                  ? [makeParcelJson("YD22A_PARENT_MATCH", [{ orderId: parentOrderId }], { express: "yunda" })]
                  : [],
              },
            }),
          }),
          async executeOnlinePostGroup({ input }) {
            onlinePostCalls++;
            return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD22A_DUP_FORBIDDEN"]);
          },
        }),
        cloudClient: makeM2Cloud(),
        waybillRetryDelaysMs: [0],
      },
      async ({ ws }) => {
        await assert.rejects(() => ws.engine.executeDispatchWave({ mode: "full_auto" }), DispatchWalStuckError);
        assert.equal(onlinePostCalls, 1, "unresolved WAL must never re-call external booking");
        assert.equal(loadPendingDispatchCheckpoints(walPath).length, 1);

        parcelHasWaybill = true;
        const okRes = await ws.engine.executeDispatchWave({ mode: "full_auto" });
        assert.equal(okRes.dispatchedWeavers, 0);
        assert.equal(onlinePostCalls, 1, "confirmed order must NEVER be booked a second time");
        assert.equal(loadPendingDispatchCheckpoints(walPath).length, 0);
        assert.equal(importedRows.some((r) => r.externalOrderId === childOrderId && r.trackingNo === "YD22A_PARENT_MATCH"), true);
      },
    );

    // Matrix #3: external booking succeeded, WAL recorded pending_waybill_upload with trackingNo, crashed before cloud confirmation ->
    // restart ONLY confirms to cloud with 0 external booking calls AND 0 Parcel Center calls, and next restart is a no-op.
    const m3OrderId = "6948220000000000030";
    let m3CloudImportCalls = 0;
    let m3ReshipCloudCalls = 0;
    let m3ParcelCaptureCalls = 0;
    let m3BookingCalls = 0;
    let m3CancelCalls = 0;

    const m3DispatchKey = deriveDispatchCheckpointKey({ weaverId: "usr_w1", targetOrderIds: [m3OrderId] });
    const m3ReshipKey = deriveDispatchCheckpointKey({
      checkpointKey: "reship:pkg_m3_reship",
      weaverId: "usr_w2",
      targetOrderIds: ["6948220000000000031"],
    });
    saveDispatchCheckpoints(walPath, [
      {
        checkpointKey: m3DispatchKey,
        doudianShopId: "D1",
        cloudEnvStage: "local",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: [m3OrderId],
        status: "pending_waybill_upload",
        trackingNos: ["YD22A_SAVED_30"],
        waybills: [{ externalOrderId: m3OrderId, trackingNo: "YD22A_SAVED_30", carrierCode: "yunda" }],
        updatedAt: Date.now() - 3_000,
      },
      {
        checkpointKey: m3ReshipKey,
        packageId: "pkg_m3_reship",
        doudianShopId: "D1",
        cloudEnvStage: "local",
        weaverId: "usr_w2",
        weaverNo: "ZJ26102",
        targetOrderIds: ["6948220000000000031"],
        status: "pending_waybill_upload",
        trackingNos: ["ZT22A_SAVED_31"],
        waybills: [{ externalOrderId: "6948220000000000031", trackingNo: "ZT22A_SAVED_31", carrierCode: "zto" }],
        failedCarrierCode: "yunda",
        updatedAt: Date.now() - 2_000,
      },
    ]);

    const makeM3Server = () =>
      withWorkstationServer(
        {
          statePath,
          queuePath: null,
          transport: makeTransport({
            async capturePassiveJson(p) {
              if (p.directFetchKind === "parcelCenter" || p.pageUrl.includes("parcel")) m3ParcelCaptureCalls++;
              return makeCaptureByRoute({ aftersales: { data: { items: [] } } })(p);
            },
            async executeOnlinePostGroup({ input }) {
              m3BookingCalls++;
              return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD_NEVER"]);
            },
            async cancelOnlinePostPickup() {
              m3CancelCalls++;
              return { outcome: "cancelled", detail: "never" };
            },
          }),
          cloudClient: makeIdleCloud({
            "admin.importDouyinLogistics": () => {
              m3CloudImportCalls++;
              return { pickupScheduledUpdated: 1 };
            },
            "admin.recordAutoReship": () => {
              m3ReshipCloudCalls++;
              return { ok: true };
            },
          }),
          waybillRetryDelaysMs: [0],
        },
        async ({ ws }) => {
          await ws.engine.executeDispatchWave({ mode: "full_auto" });
        },
      );

    await makeM3Server();
    assert.equal(m3CloudImportCalls, 1, "dispatch pending_waybill_upload must confirm once to cloud");
    assert.equal(m3ReshipCloudCalls, 1, "reship pending_waybill_upload must confirm once to cloud");
    assert.equal(m3ParcelCaptureCalls, 0, "saved waybills in WAL must confirm without extra Parcel Center capture");
    assert.equal(m3BookingCalls, 0, "must NEVER re-call external booking");
    assert.equal(m3CancelCalls, 0, "must NEVER re-call external cancel");
    assert.deepEqual(loadPendingDispatchCheckpoints(walPath), []);

    // Restart again: complete no-op
    await makeM3Server();
    assert.equal(m3CloudImportCalls, 1, "second restart must not duplicate cloud import");
    assert.equal(m3ReshipCloudCalls, 1, "second restart must not duplicate recordAutoReship");
    assert.equal(m3BookingCalls, 0);
  });
});

test("PR-22a.4 (Matrix #4): half-way migration, disk full / write error, and corrupt WAL preserve last intact checkpoint, halt writes, and never initialize empty", async () => {
  await withTempDir("wxtz-pr22a-m4-", async (dir) => {
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

    // 4a. Atomic write failure (read-only dir) preserves last intact checkpoint byte-for-byte and leaves no .tmp files
    if (!isRoot) {
      const atomicDir = path.join(dir, "atomic-preserve");
      fs.mkdirSync(atomicDir, { recursive: true, mode: 0o700 });
      const walPath = path.join(atomicDir, "dispatch-wal.json");
      saveDispatchCheckpoints(walPath, [
        {
          checkpointKey: "dispatch:usr_w1:6948220000000000040",
          doudianShopId: "D1",
          cloudEnvStage: "local",
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          targetOrderIds: ["6948220000000000040"],
          status: "submitting",
          updatedAt: 1_764_200_000_000,
        },
      ]);
      const beforeBytes = fs.readFileSync(walPath, "utf8");
      fs.chmodSync(atomicDir, 0o500);
      try {
        assert.throws(() => {
          upsertDispatchCheckpoint(walPath, {
            checkpointKey: "dispatch:usr_w2:6948220000000000041",
            weaverId: "usr_w2",
            weaverNo: "ZJ26102",
            targetOrderIds: ["6948220000000000041"],
            status: "submitting",
            updatedAt: 1_764_200_001_000,
          });
        });
      } finally {
        fs.chmodSync(atomicDir, 0o700);
      }
      assert.equal(fs.readFileSync(walPath, "utf8"), beforeBytes, "last intact checkpoint must remain byte-for-byte intact after write failure");
      const leftoverTmp = fs.readdirSync(atomicDir).filter((f) => f.includes(".tmp"));
      assert.deepEqual(leftoverTmp, [], "no leftover .tmp files after failed atomic write");
    }

    // 4b. Corrupt / truncated / empty / future-version WAL preserves raw bytes, surfaces dispatch_wal_stuck on boot,
    //     and blocks dispatch AND empty-parcel reconcileParcelsAndBills
    const corruptCases: Array<[string, string]> = [
      ["truncated_json", '[{"weaverId":"usr_w1","weaverNo":"ZJ26101","targetOrderIds":["6948'],
      ["empty_zero_byte", ""],
      ["future_wrapper_v2", JSON.stringify({ schemaVersion: 2, checkpoints: [{ weaverId: "usr_w1", targetOrderIds: ["6948220000000000042"], status: "submitting" }] })],
      ["future_status_enum", JSON.stringify([{ weaverId: "usr_w1", weaverNo: "ZJ26101", targetOrderIds: ["6948220000000000042"], status: "committed_v2", updatedAt: 1 }])],
    ];
    for (const [caseName, rawContent] of corruptCases) {
      const subDir = path.join(dir, `corrupt-${caseName}`);
      fs.mkdirSync(subDir, { recursive: true });
      const walPath = path.join(subDir, "dispatch-wal.json");
      fs.writeFileSync(walPath, rawContent, "utf8");

      let externalWrites = 0;
      await withWorkstationServer(
        {
          statePath: null,
          queuePath: null,
          dispatchCheckpointPath: walPath,
          transport: makeTransport({
            capturePassiveJson: makeCaptureByRoute({
              aftersales: { data: { items: [] } },
              parcels: { data: { list: [] } },
              bills: { data: { list: [] } },
            }),
            async executeOnlinePostGroup({ input }) {
              externalWrites++;
              return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD_NEVER"]);
            },
          }),
          cloudClient: makeIdleCloud({
            "admin.listDoudianDispatchQueue": () => ({
              groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948220000000000043"] })],
            }),
          }),
          initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto" },
        },
        async ({ ws }) => {
          assert.equal(
            ws.engine.getSnapshot().exceptions.some((e) => e.kind === "dispatch_wal_stuck" && e.weaverId === "wal_corrupt"),
            true,
            `${caseName}: boot must immediately surface dispatch_wal_stuck card for corrupt/incompatible WAL`,
          );
          await assert.rejects(() => ws.engine.executeDispatchWave({ mode: "full_auto" }), DispatchWalStuckError, `${caseName}: dispatch must reject`);
          await assert.rejects(() => ws.engine.reconcileParcelsAndBills(), DispatchWalStuckError, `${caseName}: reconcileParcelsAndBills must fail closed even with 0 parcels`);
          assert.equal(externalWrites, 0, `${caseName}: 0 external writes allowed`);
          assert.equal(fs.readFileSync(walPath, "utf8"), rawContent, `${caseName}: corrupt/future WAL file must NEVER be overwritten or initialized to []`);
        },
      );
    }

    // 4c. Half-way legacy migration recovery: targetStatePath was copied before crash (legacyStatePath still exists), legacy .dispatch-wal.json was left behind
    {
      const legacyDir = path.join(dir, "mig-half-legacy");
      const targetDir = path.join(dir, "mig-half-target");
      const legacyState = path.join(legacyDir, "workstation-state.json");
      const targetState = path.join(targetDir, "workstation-state.json");
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.mkdirSync(targetDir, { recursive: true });

      saveWorkstationState(legacyState, { workstationToken: "tok_legacy_halfway" });
      saveWorkstationState(targetState, { workstationToken: "tok_target_already_migrated" });
      const pendingWalPayload = [
        {
          checkpointKey: "dispatch:usr_w1:6948220000000000044",
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          targetOrderIds: ["6948220000000000044"],
          status: "submitting" as const,
          updatedAt: 1_764_200_000_000,
        },
      ];
      saveDispatchCheckpoints(`${legacyState}.dispatch-wal.json`, pendingWalPayload);

      const res = migrateLegacyWorkstationStateIfNeeded({
        targetStatePath: targetState,
        legacyStatePath: legacyState,
        targetOverridePath: path.join(targetDir, "locators.override.json"),
        legacyOverridePath: path.join(legacyDir, "locators.override.json"),
        targetHotFolderDir: path.join(targetDir, "csv-hotfolder"),
        legacyHotFolderDir: path.join(legacyDir, "csv-hotfolder"),
      });
      assert.equal(res.migrated, true, "half-way migration must recover orphaned legacy WAL");
      assert.equal(fs.existsSync(`${legacyState}.dispatch-wal.json`), false, "legacy WAL should be removed after atomic move");
      assert.deepEqual(loadDispatchCheckpoints(`${targetState}.dispatch-wal.json`), pendingWalPayload);
    }

    // 4d. Migration failure (read-only target dir simulating disk full / permission error) preserves legacy state & WAL untouched
    if (!isRoot) {
      const legacyDir = path.join(dir, "mig-fail-legacy");
      const targetDir = path.join(dir, "mig-fail-target");
      const legacyState = path.join(legacyDir, "workstation-state.json");
      const targetState = path.join(targetDir, "workstation-state.json");
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });

      saveWorkstationState(legacyState, { workstationToken: "tok_legacy_intact" });
      saveDispatchCheckpoints(`${legacyState}.dispatch-wal.json`, [
        {
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          targetOrderIds: ["6948220000000000045"],
          status: "submitting",
          updatedAt: 1_764_200_000_000,
        },
      ]);
      fs.chmodSync(targetDir, 0o500);
      try {
        assert.throws(() =>
          migrateLegacyWorkstationStateIfNeeded({
            targetStatePath: targetState,
            legacyStatePath: legacyState,
            targetOverridePath: path.join(targetDir, "locators.override.json"),
            legacyOverridePath: path.join(legacyDir, "locators.override.json"),
            targetHotFolderDir: path.join(targetDir, "csv-hotfolder"),
            legacyHotFolderDir: path.join(legacyDir, "csv-hotfolder"),
          }),
        );
      } finally {
        fs.chmodSync(targetDir, 0o700);
      }
      assert.equal(fs.existsSync(legacyState), true, "legacy state must remain intact when WAL migration fails");
      assert.equal(fs.existsSync(`${legacyState}.dispatch-wal.json`), true, "legacy WAL must remain intact when migration fails");
      assert.equal(fs.existsSync(targetState), false, "target state must not be committed before WAL migrates");
      assert.equal(fs.existsSync(`${targetState}.dispatch-wal.json`), false, "target WAL must not be initialized empty");
    }

    // 4e. Active-migration split-brain (!targetState && legacyState, yet BOTH legacy WAL and target WAL exist with DIFFERENT bytes)
    //     fails closed, preserves both WAL files, and does NOT migrate state
    {
      const legacyDir = path.join(dir, "mig-split-legacy");
      const targetDir = path.join(dir, "mig-split-target");
      const legacyState = path.join(legacyDir, "workstation-state.json");
      const targetState = path.join(targetDir, "workstation-state.json");
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.mkdirSync(targetDir, { recursive: true });

      saveWorkstationState(legacyState, { workstationToken: "tok_legacy_pending_mig" });
      saveDispatchCheckpoints(`${legacyState}.dispatch-wal.json`, [
        { weaverId: "usr_w1", weaverNo: "ZJ26101", targetOrderIds: ["6948220000000000046"], status: "submitting", updatedAt: 1 },
      ]);
      saveDispatchCheckpoints(`${targetState}.dispatch-wal.json`, [
        { weaverId: "usr_w2", weaverNo: "ZJ26102", targetOrderIds: ["6948220000000000047"], status: "submitting", updatedAt: 2 },
      ]);

      assert.throws(
        () =>
          migrateLegacyWorkstationStateIfNeeded({
            targetStatePath: targetState,
            legacyStatePath: legacyState,
            targetOverridePath: path.join(targetDir, "locators.override.json"),
            legacyOverridePath: path.join(legacyDir, "locators.override.json"),
            targetHotFolderDir: path.join(targetDir, "csv-hotfolder"),
            legacyHotFolderDir: path.join(legacyDir, "csv-hotfolder"),
          }),
        DispatchWalStuckError,
        "divergent legacy & target WAL files during active migration must fail closed with DispatchWalStuckError",
      );
      assert.equal(fs.existsSync(targetState), false, "target state must not be written when WAL split-brain aborts migration");
      assert.equal(loadDispatchCheckpoints(`${legacyState}.dispatch-wal.json`)[0]?.weaverId, "usr_w1");
      assert.equal(loadDispatchCheckpoints(`${targetState}.dispatch-wal.json`)[0]?.weaverId, "usr_w2");
    }

    // 4f. Identical legacy & target WAL (crash between rename and unlink while legacyState still exists) cleans up legacy WAL idempotently
    {
      const legacyDir = path.join(dir, "mig-dup-legacy");
      const targetDir = path.join(dir, "mig-dup-target");
      const legacyState = path.join(legacyDir, "workstation-state.json");
      const targetState = path.join(targetDir, "workstation-state.json");
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.mkdirSync(targetDir, { recursive: true });

      const samePayload = [
        { weaverId: "usr_w1", weaverNo: "ZJ26101", targetOrderIds: ["6948220000000000048"], status: "submitting" as const, updatedAt: 10 },
      ];
      saveWorkstationState(legacyState, { workstationToken: "tok_legacy_dup" });
      saveWorkstationState(targetState, { workstationToken: "tok_target" });
      saveDispatchCheckpoints(`${legacyState}.dispatch-wal.json`, samePayload);
      saveDispatchCheckpoints(`${targetState}.dispatch-wal.json`, samePayload);

      const res = migrateLegacyWorkstationStateIfNeeded({
        targetStatePath: targetState,
        legacyStatePath: legacyState,
        targetOverridePath: path.join(targetDir, "locators.override.json"),
        legacyOverridePath: path.join(legacyDir, "locators.override.json"),
        targetHotFolderDir: path.join(targetDir, "csv-hotfolder"),
        legacyHotFolderDir: path.join(legacyDir, "csv-hotfolder"),
      });
      assert.equal(res.migrated, true);
      assert.equal(fs.existsSync(`${legacyState}.dispatch-wal.json`), false);
      assert.deepEqual(loadDispatchCheckpoints(`${targetState}.dispatch-wal.json`), samePayload);
    }

    // 4g. Already-migrated live install (targetState + active targetWal exist; stale legacy WAL differs, with or without legacyState)
    //     must NOT throw false-positive DispatchWalStuckError, keeps target WAL authoritative, and quarantines stale legacy WAL
    //     so even if targetWal is later deleted, stale legacy checkpoints are NEVER resurrected
    for (const withLegacyState of [true, false]) {
      const legacyDir = path.join(dir, `mig-live-${withLegacyState ? "with-ls" : "no-ls"}-legacy`);
      const targetDir = path.join(dir, `mig-live-${withLegacyState ? "with-ls" : "no-ls"}-target`);
      const legacyState = path.join(legacyDir, "workstation-state.json");
      const targetState = path.join(targetDir, "workstation-state.json");
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.mkdirSync(targetDir, { recursive: true });

      if (withLegacyState) saveWorkstationState(legacyState, { workstationToken: "tok_old_leftover" });
      saveWorkstationState(targetState, { workstationToken: "tok_live_authoritative" });
      const staleLegacyWal = [
        { weaverId: "usr_stale", weaverNo: "ZJ26100", targetOrderIds: ["6948220000000000098"], status: "submitting" as const, updatedAt: 5 },
      ];
      saveDispatchCheckpoints(`${legacyState}.dispatch-wal.json`, staleLegacyWal);
      const liveTargetWal = [
        { weaverId: "usr_live", weaverNo: "ZJ26199", targetOrderIds: ["6948220000000000099"], status: "submitting" as const, updatedAt: 20 },
      ];
      saveDispatchCheckpoints(`${targetState}.dispatch-wal.json`, liveTargetWal);

      const migParams = {
        targetStatePath: targetState,
        legacyStatePath: legacyState,
        targetOverridePath: path.join(targetDir, "locators.override.json"),
        legacyOverridePath: path.join(legacyDir, "locators.override.json"),
        targetHotFolderDir: path.join(targetDir, "csv-hotfolder"),
        legacyHotFolderDir: path.join(legacyDir, "csv-hotfolder"),
      };
      const res = migrateLegacyWorkstationStateIfNeeded(migParams);
      assert.equal(res.migrated, false, `withLegacyState=${withLegacyState}: already-migrated install must not re-migrate or throw`);
      assert.deepEqual(loadDispatchCheckpoints(`${targetState}.dispatch-wal.json`), liveTargetWal, "live target WAL must remain authoritative");
      if (withLegacyState) {
        assert.equal(fs.existsSync(`${legacyState}.dispatch-wal.json`), false, "stale legacy WAL must be quarantined off adoption path");
        const backups = fs.readdirSync(legacyDir).filter((f) => f.includes(".dispatch-wal.json.stale-") && f.endsWith(".bak"));
        assert.equal(backups.length, 1, "quarantined backup of stale legacy WAL must be preserved on disk");
        assert.deepEqual(loadDispatchCheckpoints(path.join(legacyDir, backups[0]!)), staleLegacyWal);
      }

      // Even if operator later deletes target WAL to recover, next boot must NEVER resurrect the stale legacy WAL
      fs.unlinkSync(`${targetState}.dispatch-wal.json`);
      const resAfterClear = migrateLegacyWorkstationStateIfNeeded(migParams);
      assert.equal(resAfterClear.migrated, false, `withLegacyState=${withLegacyState}: cleared target WAL must never resurrect stale legacy WAL`);
      assert.equal(fs.existsSync(`${targetState}.dispatch-wal.json`), false);
    }

    // 4h. Completed migration (targetState exists, legacyState already removed, targetWal absent) ignores any leftover orphan legacy WAL
    {
      const legacyDir = path.join(dir, "mig-orphan-legacy");
      const targetDir = path.join(dir, "mig-orphan-target");
      const legacyState = path.join(legacyDir, "workstation-state.json");
      const targetState = path.join(targetDir, "workstation-state.json");
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.mkdirSync(targetDir, { recursive: true });
      saveWorkstationState(targetState, { workstationToken: "tok_target_only" });
      saveDispatchCheckpoints(`${legacyState}.dispatch-wal.json`, [
        { weaverId: "usr_orphan", weaverNo: "ZJ26100", targetOrderIds: ["6948220000000000097"], status: "submitting", updatedAt: 1 },
      ]);

      const res = migrateLegacyWorkstationStateIfNeeded({
        targetStatePath: targetState,
        legacyStatePath: legacyState,
        targetOverridePath: path.join(targetDir, "locators.override.json"),
        legacyOverridePath: path.join(legacyDir, "locators.override.json"),
        targetHotFolderDir: path.join(targetDir, "csv-hotfolder"),
        legacyHotFolderDir: path.join(legacyDir, "csv-hotfolder"),
      });
      assert.equal(res.migrated, false);
      assert.equal(fs.existsSync(`${targetState}.dispatch-wal.json`), false);
    }
  });
});

test("PR-22a.5 (Matrix #5): legacy WAL format restarts twice identically, and scoped WAL isolates shop and env across restarts", async () => {
  await withTempDir("wxtz-pr22a-m5-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const walPath = `${statePath}.dispatch-wal.json`;

    // Legacy flat state (no envSlots) + legacy WAL (no checkpointKey, no doudianShopId, no cloudEnvStage)
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: LOCAL_DB,
        cloudAdminToken: "tok_legacy",
        doudianShopId: "D1",
        autopilotMode: "full_auto",
        autopilotEnabled: false,
      },
      dailySchedule: { lastReconcileDateKey: "2026-12-20" },
    });
    const legacyWalRaw = JSON.stringify(
      [
        {
          weaverId: "usr_legacy_1",
          weaverNo: "ZJ26101",
          targetOrderIds: ["6948220000000000051", "6948220000000000050"],
          status: "submitting",
          updatedAt: 1_764_200_000_000,
        },
        {
          weaverId: "usr_legacy_audit",
          weaverNo: "ZJ26102",
          targetOrderIds: ["6948220000000000049"],
          status: "submitted",
          trackingNos: ["YD_LEGACY_AUDIT"],
          updatedAt: 1_764_199_000_000,
        },
      ],
      null,
      2,
    );
    fs.writeFileSync(walPath, legacyWalRaw, "utf8");

    // 5a. Restart #1 & Restart #2 with unresolved legacy WAL produce identical stuck results and preserve audit entry
    const stuckSnapshots: Array<{ keys: string[]; orders: string[][]; walJson: string }> = [];
    for (let boot = 1; boot <= 2; boot++) {
      let bookingCalls = 0;
      await withWorkstationServer(
        {
          statePath,
          queuePath: null,
          transport: makeTransport({
            capturePassiveJson: makeCaptureByRoute({ parcels: { data: { list: [] } }, aftersales: { data: { items: [] } } }),
            async executeOnlinePostGroup({ input }) {
              bookingCalls++;
              return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD_NEVER"]);
            },
          }),
          cloudClient: makeIdleCloud(),
          waybillRetryDelaysMs: [0],
        },
        async ({ ws }) => {
          let caught: unknown;
          try {
            await ws.engine.executeDispatchWave({ mode: "full_auto" });
          } catch (err) {
            caught = err;
          }
          assert.ok(caught instanceof DispatchWalStuckError, `boot ${boot}: must throw DispatchWalStuckError`);
          assert.equal(bookingCalls, 0);
          stuckSnapshots.push({
            keys: caught.entries.map((e) => e.checkpointKey ?? deriveDispatchCheckpointKey({ weaverId: e.weaverId, targetOrderIds: e.orderIds })),
            orders: caught.entries.map((e) => e.orderIds),
            walJson: fs.readFileSync(walPath, "utf8"),
          });
        },
      );
    }
    assert.deepEqual(stuckSnapshots[0], stuckSnapshots[1], "two consecutive restarts on legacy WAL must yield identical state");
    assert.equal(stuckSnapshots[0]!.keys[0], "dispatch:usr_legacy_1:6948220000000000050,6948220000000000051");

    // 5b. Resolve legacy WAL on boot #3 via Parcel Center, then restart #4 -> idempotent no-op, audit preserved
    let importCalls = 0;
    for (let boot = 3; boot <= 4; boot++) {
      await withWorkstationServer(
        {
          statePath,
          queuePath: null,
          transport: makeTransport({
            capturePassiveJson: makeCaptureByRoute({
              aftersales: { data: { items: [] } },
              parcels: {
                data: {
                  list: [
                    makeParcelJson("YD_LEG_50", [{ orderId: "6948220000000000050" }, { orderId: "6948220000000000051" }]),
                  ],
                },
              },
            }),
          }),
          cloudClient: makeIdleCloud({
            "admin.importDouyinLogistics": () => {
              importCalls++;
              return { pickupScheduledUpdated: 2 };
            },
          }),
          waybillRetryDelaysMs: [0],
        },
        async ({ ws }) => {
          await ws.engine.executeDispatchWave({ mode: "full_auto" });
        },
      );
    }
    assert.equal(importCalls, 1, "legacy WAL resolves once on boot #3 and is a complete no-op on boot #4");
    const afterResolve = loadDispatchCheckpoints(walPath);
    assert.equal(afterResolve.length, 1, "submitted audit entry from legacy WAL must remain");
    assert.equal(afterResolve[0]?.status, "submitted");

    // 5c. Shop & env isolation across restarts: D1/prod WAL blocks D2/prod and D1/local, then recovers cleanly in D1/prod
    const scopedWalPath = path.join(dir, "scoped-wal.json");
    saveDispatchCheckpoints(scopedWalPath, [
      {
        checkpointKey: "dispatch:usr_w1:6948220000000000055",
        doudianShopId: "D1",
        cloudEnvStage: "prod",
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: ["6948220000000000055"],
        status: "pending_waybill_upload",
        trackingNos: ["YD22A_D1_PROD_55"],
        waybills: [{ externalOrderId: "6948220000000000055", trackingNo: "YD22A_D1_PROD_55", carrierCode: "yunda" }],
        updatedAt: 1_764_200_000_000,
      },
    ]);

    let scopedImports = 0;
    const runScoped = (shopId: string, endpointUrl: string) =>
      withWorkstationServer(
        {
          statePath: null,
          queuePath: null,
          dispatchCheckpointPath: scopedWalPath,
          transport: makeTransport({ capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }) }),
          cloudClient: makeIdleCloud({
            "admin.overview": () => ({ envStage: endpointUrl === PROD_DB ? "prod" : "local", aftersaleCases: [] }),
            "admin.importDouyinLogistics": () => {
              scopedImports++;
              return { pickupScheduledUpdated: 1 };
            },
          }),
          waybillRetryDelaysMs: [0],
          initialConfig: { cloudEndpointUrl: endpointUrl, cloudAdminToken: "tok", doudianShopId: shopId, autopilotMode: "full_auto" },
        },
        async ({ ws }) => {
          await ws.engine.executeDispatchWave({ mode: "full_auto" });
        },
      );

    await assert.rejects(() => runScoped("D2", PROD_DB), /WAL_SCOPE_MISMATCH/);
    await assert.rejects(() => runScoped("D1", LOCAL_DB), /WAL_SCOPE_MISMATCH/);
    assert.equal(scopedImports, 0, "mismatched shop/env restarts must never touch cloud or clear WAL");
    assert.equal(loadPendingDispatchCheckpoints(scopedWalPath).length, 1);

    await runScoped("D1", PROD_DB);
    assert.equal(scopedImports, 1, "matching D1/prod restart confirms once");
    assert.deepEqual(loadPendingDispatchCheckpoints(scopedWalPath), []);

    await runScoped("D1", PROD_DB);
    assert.equal(scopedImports, 1, "second D1/prod restart is idempotent no-op");
  });
});

test("BP14-D1 (D3A-02): loadDispatchCheckpoints rejects corrupt fields strictly via parseDispatchCheckpoint", async () => {
  await withTempDir("wxtz-bp14-d1-parse-", async (dir) => {
    const base = {
      weaverId: "usr_w1",
      weaverNo: "ZJ26101",
      targetOrderIds: ["6948220000000000060"],
      status: "submitted",
      updatedAt: 1_764_200_000_000,
    };
    const badRecords: Array<[string, Record<string, unknown>]> = [
      ["missing_weaverNo", { ...base, weaverNo: undefined }],
      ["empty_weaverNo", { ...base, weaverNo: "   " }],
      ["missing_updatedAt", { ...base, updatedAt: undefined }],
      ["zero_updatedAt", { ...base, updatedAt: 0 }],
      ["negative_updatedAt", { ...base, updatedAt: -1 }],
      ["string_updatedAt", { ...base, updatedAt: "123" }],
      ["bad_waybills_type", { ...base, waybills: "NOT_AN_ARRAY" }],
      ["bad_waybill_item", { ...base, waybills: [{ externalOrderId: "6948", trackingNo: "" }] }],
      ["bad_waybill_carrier", { ...base, waybills: [{ externalOrderId: "6948", trackingNo: "YD1", carrierCode: "" }] }],
      ["bad_trackingNos_type", { ...base, trackingNos: "YD1" }],
      ["bad_trackingNos_item", { ...base, trackingNos: [""] }],
      ["bad_parent_map", { ...base, parentOrderIdByTarget: { "6948": "" } }],
      ["bad_parent_map_proto", JSON.parse('{"weaverId":"usr_w1","weaverNo":"ZJ26101","targetOrderIds":["6948"],"status":"submitted","updatedAt":1,"parentOrderIdByTarget":{"__proto__":"6948"}}') as Record<string, unknown>],
      ["bad_packageId", { ...base, packageId: "" }],
      ["bad_failedCarrierCode", { ...base, failedCarrierCode: 123 }],
      ["empty_previousTrackingNo", { ...base, previousTrackingNo: "  " }],
      ["nonstring_previousTrackingNo", { ...base, previousTrackingNo: 42 }],
      ["empty_checkpointKey", { ...base, checkpointKey: "" }],
      ["bare_reship_checkpointKey", { ...base, checkpointKey: "reship:" }],
      ["oversized_checkpointKey", { ...base, checkpointKey: "x".repeat(257) }],
      ["float_updatedAt", { ...base, updatedAt: 1.5 }],
      ["unsafe_updatedAt", { ...base, updatedAt: Number.MAX_SAFE_INTEGER + 100 }],
      ["bad_cancelOnlyPendingSync", { ...base, cancelOnlyPendingSync: false }],
    ];
    for (const [label, record] of badRecords) {
      const walPath = path.join(dir, `${label}.json`);
      fs.writeFileSync(walPath, JSON.stringify([record]), "utf8");
      assert.throws(() => loadDispatchCheckpoints(walPath), DispatchWalStuckError, `${label} must fail closed`);
    }

    // Sparse arrays bypass .every(); verify parseDispatchCheckpoint rejects them directly.
    const sparseOrderIds: string[] = [];
    sparseOrderIds.length = 1;
    const sparsePath = path.join(dir, "sparse-direct.json");
    assert.equal(loadDispatchCheckpoints(sparsePath).length, 0);
    assert.throws(
      () =>
        upsertDispatchCheckpoint(sparsePath, {
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          targetOrderIds: sparseOrderIds,
          status: "submitting",
          updatedAt: 1_764_200_000_000,
        }),
      DispatchWalStuckError,
    );
    assert.throws(
      () =>
        upsertDispatchCheckpoint(sparsePath, {
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          targetOrderIds: ["6948220000000000060"],
          status: "submitting",
          failedCarrierCode: "   ",
          updatedAt: 1_764_200_000_000,
        }),
      DispatchWalStuckError,
    );
    assert.equal(fs.existsSync(sparsePath), false, "rejected upsert must not create/poison WAL file");

    const trimmedPath = path.join(dir, "trimmed.json");
    fs.writeFileSync(
      trimmedPath,
      JSON.stringify([
        {
          ...base,
          weaverId: " usr_w1 ",
          weaverNo: " ZJ26101 ",
          targetOrderIds: [" 6948220000000000060 "],
          checkpointKey: " reship:pkg_good ",
          packageId: " pkg_good ",
          failedCarrierCode: " yunda ",
          previousTrackingNo: " T1_OLD_GOOD ",
          trackingNos: [" T2_NEW_GOOD "],
          waybills: [{ externalOrderId: " 6948220000000000060 ", trackingNo: " T2_NEW_GOOD ", carrierCode: " zto " }],
          parentOrderIdByTarget: { " 6948220000000000060_1 ": " 6948220000000000060 " },
          cancelOnlyPendingSync: true,
        },
      ]),
      "utf8",
    );
    const goodRecord = {
      ...base,
      checkpointKey: "reship:pkg_good",
      packageId: "pkg_good",
      failedCarrierCode: "yunda",
      previousTrackingNo: "T1_OLD_GOOD",
      trackingNos: ["T2_NEW_GOOD"],
      waybills: [{ externalOrderId: "6948220000000000060", trackingNo: "T2_NEW_GOOD", carrierCode: "zto" }],
      parentOrderIdByTarget: { "6948220000000000060_1": "6948220000000000060" },
      cancelOnlyPendingSync: true,
    };
    assert.deepEqual(loadDispatchCheckpoints(trimmedPath), [goodRecord]);
  });
});
