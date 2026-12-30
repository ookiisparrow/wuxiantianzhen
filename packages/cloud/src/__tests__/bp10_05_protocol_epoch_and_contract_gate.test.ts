import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AppError,
  COLLECTIONS,
  CONTRACT_EPOCH,
  ERROR_CODES,
  MIN_SUPPORTED_CONTRACT_EPOCH,
  asOrderId,
  asPackageId,
  asSkuCode,
  asUserId,
  buildServerProtocolMeta,
  parseClientProtocolMeta,
  type DoudianAddressTodoItem,
  type DoudianDispatchGroupItem,
  type OrderFulfillmentCard,
} from "@wxtz/shared";
import { InMemoryDb, createMockExternalPorts } from "../index.ts";
import { createCloudMainHandler } from "../main.ts";
import { CANONICAL_WEBHOOK_STATES, normalizeKuaidi100WebhookPayload, type NormalizedKuaidi100Webhook } from "../ports/kuaidi100.ts";
import { applyPayloadUpcast, validateCloudActionPayload } from "../runtime/payloadValidator.ts";
import { dispatchCloudAction } from "../runtime/router.ts";
import { WxCloudDbAdapter, normalizeLegacyCloudDoc } from "../runtime/wxCloudAdapter.ts";
import { TEST_SECRET, createHarness, makeMockWxCloud, makeMockWxDb } from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
let mpHooksReady = false;
let mpSeq = 0;

function ensureMpHooks() {
  if (mpHooksReady) return;
  mpHooksReady = true;
  registerHooks({
    resolve(spec, ctx, next) {
      if (spec.startsWith(".") && !path.extname(spec) && ctx.parentURL) {
        const tsPath = path.resolve(path.dirname(fileURLToPath(ctx.parentURL)), `${spec}.ts`);
        if (fs.existsSync(tsPath)) return next(pathToFileURL(tsPath).href, ctx);
      }
      return next(spec, ctx);
    },
  });
}

test("BP10-05: CONTRACT_EPOCH parity and protocol handshake across router and HTTP/RPC gateways", async () => {
  assert.equal(CONTRACT_EPOCH, 3);
  assert.equal(MIN_SUPPORTED_CONTRACT_EPOCH, 1);

  assert.equal(parseClientProtocolMeta(undefined), undefined);
  assert.equal(parseClientProtocolMeta(null), undefined);
  assert.deepEqual(parseClientProtocolMeta({ epoch: 1, clientApp: "mp-weaver", appVersion: "1.1.0" }), {
    epoch: 1,
    clientApp: "mp-weaver",
    appVersion: "1.1.0",
  });
  for (const bad of ["bad", 123, [], { epoch: -1 }, { epoch: 1.5 }, { epoch: "1" }, JSON.parse('{"epoch":3,"__proto__":{"x":1}}')]) {
    assert.throws(
      () => parseClientProtocolMeta(bad),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
  }
  assert.deepEqual(buildServerProtocolMeta(3), { epoch: 3, minSupportedEpoch: 1 });
  assert.deepEqual(buildServerProtocolMeta(1), { epoch: 3, minSupportedEpoch: 1, upgradeRecommended: true });

  const h = createHarness();
  const baseCtx = { db: h.db, ports: h.ports, adminJwtSecret: h.secret, adminToken: h.adminToken, nowUtcMs: h.now };

  const legacyNoMeta = await dispatchCloudAction(baseCtx, "system.health", {});
  assert.equal(legacyNoMeta.ok, true);
  assert.equal("serverMeta" in legacyNoMeta, false);

  const cur = await dispatchCloudAction(baseCtx, "system.health", {}, { clientMeta: { epoch: CONTRACT_EPOCH, clientApp: "admin" } });
  assert.equal(cur.ok, true);
  assert.deepEqual(cur.serverMeta, { epoch: 3, minSupportedEpoch: 1 });

  const nMinus2 = await dispatchCloudAction(baseCtx, "system.health", {}, { clientMeta: { epoch: MIN_SUPPORTED_CONTRACT_EPOCH, clientApp: "mp-weaver" } });
  assert.equal(nMinus2.ok, true);
  assert.deepEqual(nMinus2.serverMeta, { epoch: 3, minSupportedEpoch: 1, upgradeRecommended: true });

  const tooOld = await dispatchCloudAction(baseCtx, "system.health", {}, { clientMeta: { epoch: 0, clientApp: "mp-weaver" } });
  assert.equal(tooOld.ok, false);
  if (!tooOld.ok) assert.equal(tooOld.code, ERROR_CODES.UPGRADE_REQUIRED);
  assert.deepEqual(tooOld.serverMeta, { epoch: 3, minSupportedEpoch: 1, upgradeRecommended: true });

  const db = new InMemoryDb();
  const handler = createCloudMainHandler({ wxCloud: makeMockWxCloud(db), ports: createMockExternalPorts(), adminJwtSecret: TEST_SECRET });
  const httpOld = await handler({
    httpMethod: "POST",
    path: "/wxtz-api",
    body: JSON.stringify({ action: "system.health", clientMeta: { epoch: 0, clientApp: "workstation" }, payload: {} }),
  });
  assert.equal(JSON.parse(httpOld.body).code, ERROR_CODES.UPGRADE_REQUIRED);
  const rpcOld = await handler({ action: "system.health", clientMeta: { epoch: 0, clientApp: "mp-buyer" }, payload: {} });
  assert.equal(!rpcOld.ok && rpcOld.code, ERROR_CODES.UPGRADE_REQUIRED);

  const adminMod = (await import(pathToFileURL(path.join(ROOT, "packages/admin/src/f3b3Core.js")).href)) as { CONTRACT_EPOCH: number };
  assert.equal(adminMod.CONTRACT_EPOCH, CONTRACT_EPOCH);
  const weaverSrc = fs.readFileSync(path.join(ROOT, "packages/mp-weaver/utils/cloud.ts"), "utf8");
  const buyerSrc = fs.readFileSync(path.join(ROOT, "packages/mp-buyer/utils/cloud.ts"), "utf8");
  assert.match(weaverSrc, new RegExp(`CLIENT_CONTRACT_EPOCH\\s*=\\s*${CONTRACT_EPOCH}\\b`));
  assert.match(buyerSrc, new RegExp(`CLIENT_CONTRACT_EPOCH\\s*=\\s*${CONTRACT_EPOCH}\\b`));
});

test("BP10-05: payload upcast migrates N-2 payloads, strips declared deprecatedFields, and rejects wild keys & __proto__", () => {
  const spec = {
    deprecatedFields: ["legacyHint"],
    upcast: (raw: Record<string, unknown>, epoch: number) => {
      if (epoch <= 1 && typeof raw.oldBagCode === "string" && raw.bagQrCode === undefined) {
        const { oldBagCode, ...rest } = raw;
        return { ...rest, bagQrCode: oldBagCode };
      }
      return raw;
    },
  };
  const up = applyPayloadUpcast({ oldBagCode: "BAG-N2-01", legacyHint: "old" }, 1, spec, "buyer.claimPassport");
  assert.deepEqual(up, { bagQrCode: "BAG-N2-01" });

  assert.throws(
    () => validateCloudActionPayload("buyer.claimPassport", { bagQrCode: "BAG-1", wildUnknown: "nope" }, 1),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );
  const protoRaw = JSON.parse('{"bagQrCode":"BAG-1","__proto__":{"isAdmin":true}}') as Record<string, unknown>;
  assert.throws(
    () => applyPayloadUpcast(protoRaw, 1, spec, "buyer.claimPassport"),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );
  assert.throws(
    () => validateCloudActionPayload("buyer.claimPassport", protoRaw, 1),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );
});

test("BP10-05: wxCloudAdapter fills synthetic missing defaults for legacy docs on single and batch reads", async () => {
  const normPkg = normalizeLegacyCloudDoc(COLLECTIONS.ORDER_PACKAGES, { _id: "pkg_old", status: "waiting_dispatch" });
  assert.deepEqual(normPkg.orderIds, []);
  assert.deepEqual(normPkg.externalOrderIds, []);
  assert.deepEqual(normPkg.itemsSnapshot, []);
  assert.equal(normPkg.version, 1);

  const db = new InMemoryDb();
  const rawDb = db as unknown as { store: Map<string, Map<string, Record<string, unknown>>> };
  const ordBucket = new Map<string, Record<string, unknown>>();
  ordBucket.set("ord_legacy_1", { _id: asOrderId("ord_legacy_1"), channel: "douyin_online", buyerUserId: asUserId("usr_b"), skuCode: asSkuCode("TZ-1"), status: "paid", updatedAt: 100 });
  rawDb.store.set(COLLECTIONS.ORDERS, ordBucket);
  const pkgBucket = new Map<string, Record<string, unknown>>();
  pkgBucket.set("pkg_legacy_1", { _id: asPackageId("pkg_legacy_1"), channel: "douyin_online", status: "waiting_dispatch", updatedAt: 100 });
  rawDb.store.set(COLLECTIONS.ORDER_PACKAGES, pkgBucket);

  const adapter = new WxCloudDbAdapter(makeMockWxDb(db));
  const gotPkg = await adapter.get(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_legacy_1"));
  assert.deepEqual([gotPkg?.orderIds, gotPkg?.externalOrderIds, gotPkg?.itemsSnapshot, gotPkg?.version], [[], [], [], 1]);
  const foundOrders = await adapter.findWhere(COLLECTIONS.ORDERS, { status: "paid" });
  assert.equal(foundOrders[0]?.qty, 1);
});

test("BP10-05: mp-weaver & mp-buyer send clientMeta, gate applyUpdate on onUpdateReady, reset modal latch, and separate CTA/fallback copy", async () => {
  ensureMpHooks();
  const uxGuardMod = (await import(pathToFileURL(path.join(ROOT, ".agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs")).href)) as {
    findWeaverCopyLeaks: (t: string) => unknown[];
    findWeaverLogicContradictions: (t: string) => unknown[];
    findWeaverMetricUnitLeaks: (t: string) => unknown[];
  };
  const origGetApp = (globalThis as unknown as { getApp?: unknown }).getApp;
  const origWx = (globalThis as unknown as { wx?: unknown }).wx;

  try {
    type ModalOpts = { title?: string; content?: string; showCancel?: boolean; confirmText?: string; success?: (r: { confirm: boolean }) => void; fail?: () => void };
    type ToastOpts = { title?: string; icon?: string; duration?: number };
    type UpdateMock = {
      readyHandlers: Array<() => void>;
      failedHandlers: Array<() => void>;
      readyRegCount: number;
      applied: number;
      um: { onCheckForUpdate: () => void; onUpdateReady: (cb: () => void) => void; onUpdateFailed: (cb: () => void) => void; applyUpdate: () => void };
    };
    const makeUm = (): UpdateMock => {
      const state: UpdateMock = {
        readyHandlers: [],
        failedHandlers: [],
        readyRegCount: 0,
        applied: 0,
        um: {
          onCheckForUpdate: () => {},
          onUpdateReady: (cb) => {
            state.readyRegCount += 1;
            state.readyHandlers.push(cb);
          },
          onUpdateFailed: (cb) => {
            state.failedHandlers.push(cb);
          },
          applyUpdate: () => {
            state.applied += 1;
          },
        },
      };
      return state;
    };

    const runClientSuite = async (opts: {
      clientApp: "mp-weaver" | "mp-buyer";
      fileRel: string;
      callFnName: "callWeaverCloud" | "callBuyerCloud";
      registerFnName: "registerWeaverUpdateManager" | "registerBuyerUpdateManager";
      action: string;
    }) => {
      const modals: ModalOpts[] = [];
      const toasts: ToastOpts[] = [];
      const sentData: Array<Record<string, unknown>> = [];
      const mockUm = makeUm();
      let nextModalConfirm: boolean | "hold" = false;

      (globalThis as unknown as { getApp: () => unknown }).getApp = () => ({ globalData: { localDev: { enabled: false } } });
      (globalThis as unknown as { wx: Record<string, unknown> }).wx = {
        showModal: (o: ModalOpts) => {
          modals.push(o);
          if (nextModalConfirm !== "hold") o.success?.({ confirm: nextModalConfirm });
        },
        showToast: (t: ToastOpts) => { toasts.push(t); },
        getUpdateManager: () => mockUm.um,
        cloud: {
          callFunction: async ({ data }: { data: Record<string, unknown> }) => {
            sentData.push(data);
            return { result: { ok: false, code: "UPGRADE_REQUIRED", message: "client too old" } };
          },
        },
      };

      const mod = (await import(`${pathToFileURL(path.join(ROOT, opts.fileRel)).href}?t=${++mpSeq}`)) as Record<string, unknown> & {
        UPGRADE_PROMPT_COPY: string;
        UPGRADE_FALLBACK_COPY: string;
      };
      const register = mod[opts.registerFnName] as () => void;
      const callFn = mod[opts.callFnName] as (a: string, p?: Record<string, unknown>) => Promise<unknown>;

      assert.equal(mod.UPGRADE_PROMPT_COPY, "小程序有新功能啦，点一下马上更新");
      assert.notEqual(mod.UPGRADE_FALLBACK_COPY, mod.UPGRADE_PROMPT_COPY);
      assert.equal(mod.UPGRADE_FALLBACK_COPY.includes("点一下"), false);
      for (const copy of [mod.UPGRADE_PROMPT_COPY, mod.UPGRADE_FALLBACK_COPY]) {
        assert.deepEqual(uxGuardMod.findWeaverCopyLeaks(copy), []);
        assert.deepEqual(uxGuardMod.findWeaverLogicContradictions(copy), []);
        assert.deepEqual(uxGuardMod.findWeaverMetricUnitLeaks(copy), []);
      }

      register();
      assert.equal(mockUm.readyRegCount, 1);

      // Before onUpdateReady: never call applyUpdate, never show misleading CTA modal, emit non-CTA fallback copy.
      await assert.rejects(
        () => callFn(opts.action, {}),
        (err: unknown) => (err as { code?: string; message?: string })?.code === "UPGRADE_REQUIRED" && (err as { message?: string })?.message === mod.UPGRADE_FALLBACK_COPY,
      );
      assert.deepEqual(sentData[0]?.clientMeta, { epoch: CONTRACT_EPOCH, clientApp: opts.clientApp });
      assert.equal(mockUm.applied, 0);
      assert.equal(modals.length, 0);
      assert.equal(toasts.at(-1)?.title, mod.UPGRADE_FALLBACK_COPY);
      assert.equal(mockUm.readyRegCount, 1);

      // Once onUpdateReady fires: modal opens without re-registering onUpdateReady.
      nextModalConfirm = false;
      mockUm.readyHandlers[0]!();
      assert.equal(mockUm.readyRegCount, 1);
      assert.equal(modals.length, 1);
      assert.equal(modals[0]?.showCancel, false);
      assert.equal(modals[0]?.content, mod.UPGRADE_PROMPT_COPY);
      assert.equal(mockUm.applied, 0);

      // Non-confirm in showModal.success must reset upgradeModalShowing so next prompt can open.
      nextModalConfirm = true;
      await assert.rejects(() => callFn(opts.action, {}), (err: unknown) => (err as { code?: string })?.code === "UPGRADE_REQUIRED");
      assert.equal(modals.length, 2);
      assert.equal(mockUm.applied, 1);

      // No-op applyUpdate() returning from showModal.success must also reset upgradeModalShowing.
      nextModalConfirm = "hold";
      await assert.rejects(() => callFn(opts.action, {}), (err: unknown) => (err as { code?: string })?.code === "UPGRADE_REQUIRED");
      assert.equal(modals.length, 3);
      assert.equal(mockUm.applied, 1);

      // While modal is open, another UPGRADE_REQUIRED is deduplicated.
      await assert.rejects(() => callFn(opts.action, {}), (err: unknown) => (err as { code?: string })?.code === "UPGRADE_REQUIRED");
      assert.equal(modals.length, 3);
      modals[2]!.success?.({ confirm: false });

      // onUpdateFailed clears updateReady so stale applyUpdate/modal does not re-trigger.
      mockUm.failedHandlers[0]!();
      await assert.rejects(() => callFn(opts.action, {}), (err: unknown) => (err as { code?: string })?.code === "UPGRADE_REQUIRED");
      assert.equal(modals.length, 3);
      assert.equal(mockUm.applied, 1);
      assert.equal(toasts.at(-1)?.title, mod.UPGRADE_FALLBACK_COPY);
      assert.equal(mockUm.readyRegCount, 1);

      // no-showModal fallback before and after onUpdateReady must never re-register onUpdateReady.
      const noModalUm = makeUm();
      const noModalToasts: ToastOpts[] = [];
      (globalThis as unknown as { wx: Record<string, unknown> }).wx = {
        showToast: (t: ToastOpts) => { noModalToasts.push(t); },
        getUpdateManager: () => noModalUm.um,
        cloud: {
          callFunction: async () => ({ result: { ok: false, code: "UPGRADE_REQUIRED", message: "client too old" } }),
        },
      };
      const noModalMod = (await import(`${pathToFileURL(path.join(ROOT, opts.fileRel)).href}?t=${++mpSeq}`)) as Record<string, unknown> & {
        UPGRADE_FALLBACK_COPY: string;
      };
      const noModalCall = noModalMod[opts.callFnName] as (a: string, p?: Record<string, unknown>) => Promise<unknown>;
      await assert.rejects(() => noModalCall(opts.action, {}), (err: unknown) => (err as { code?: string })?.code === "UPGRADE_REQUIRED");
      assert.equal(noModalUm.applied, 0);
      assert.equal(noModalUm.readyRegCount, 1);
      assert.equal(noModalToasts.at(-1)?.title, noModalMod.UPGRADE_FALLBACK_COPY);
      noModalUm.readyHandlers[0]!();
      assert.equal(noModalUm.applied, 1);
      assert.equal(noModalUm.readyRegCount, 1);
      await assert.rejects(() => noModalCall(opts.action, {}), (err: unknown) => (err as { code?: string })?.code === "UPGRADE_REQUIRED");
      assert.equal(noModalUm.applied, 2);
      assert.equal(noModalUm.readyRegCount, 1);

      // Missing wx.getUpdateManager surfaces non-CTA fallback copy.
      const noUmToasts: ToastOpts[] = [];
      (globalThis as unknown as { wx: Record<string, unknown> }).wx = {
        showToast: (t: ToastOpts) => { noUmToasts.push(t); },
        cloud: {
          callFunction: async () => ({ result: { ok: false, code: "UPGRADE_REQUIRED", message: "client too old" } }),
        },
      };
      const noUmMod = (await import(`${pathToFileURL(path.join(ROOT, opts.fileRel)).href}?t=${++mpSeq}`)) as Record<string, unknown> & {
        UPGRADE_FALLBACK_COPY: string;
      };
      const noUmCall = noUmMod[opts.callFnName] as (a: string, p?: Record<string, unknown>) => Promise<unknown>;
      await assert.rejects(() => noUmCall(opts.action, {}), (err: unknown) => (err as { message?: string })?.message === noUmMod.UPGRADE_FALLBACK_COPY);
      assert.equal(noUmToasts.at(-1)?.title, noUmMod.UPGRADE_FALLBACK_COPY);
    };

    await runClientSuite({
      clientApp: "mp-weaver",
      fileRel: "packages/mp-weaver/utils/cloud.ts",
      callFnName: "callWeaverCloud",
      registerFnName: "registerWeaverUpdateManager",
      action: "weaver.dashboard",
    });
    await runClientSuite({
      clientApp: "mp-buyer",
      fileRel: "packages/mp-buyer/utils/cloud.ts",
      callFnName: "callBuyerCloud",
      registerFnName: "registerBuyerUpdateManager",
      action: "buyer.listCatalog",
    });
  } finally {
    if (origGetApp === undefined) delete (globalThis as unknown as { getApp?: unknown }).getApp;
    else (globalThis as unknown as { getApp?: unknown }).getApp = origGetApp;
    if (origWx === undefined) delete (globalThis as unknown as { wx?: unknown }).wx;
    else (globalThis as unknown as { wx?: unknown }).wx = origWx;
  }
});

test("BP10-05: workstation pauses non-read-only writes on UPGRADE_REQUIRED and check-contract-compat enforces strict flags", async () => {
  const { createHttpCloudClient, createSharedRefreshRunner } = await import("../../../workstation/src/server/cloudHttpClient.ts");
  const origFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  try {
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: false, code: "UPGRADE_REQUIRED", message: "please upgrade daemon" }),
      } as Response;
    }) as typeof fetch;

    const client = createHttpCloudClient({
      getEndpoint: () => "https://example.invalid/wxtz-api",
      getToken: () => "tok",
      getDeviceId: () => "dev_1",
      getRefreshToken: () => "rt_1",
      runSharedRefreshSession: createSharedRefreshRunner(),
      onTokenRefreshed: () => {},
    });

    assert.equal(client.isUpgradeRequiredPaused(), false);
    await assert.rejects(() => client.invoke("admin.commitDouyinCsv", { orderRows: [] }), /UPGRADE_REQUIRED/);
    assert.equal(client.isUpgradeRequiredPaused(), true);
    assert.deepEqual(bodies[0]?.clientMeta, { epoch: CONTRACT_EPOCH, clientApp: "workstation" });

    // Second write fails fast without hitting network.
    await assert.rejects(() => client.invoke("admin.commitDouyinCsv", { orderRows: [] }), /UPGRADE_REQUIRED/);
    assert.equal(bodies.length, 1);

    // Read-only health check is still allowed through.
    await assert.rejects(() => client.invoke("admin.systemHealthCheck"), /UPGRADE_REQUIRED/);
    assert.equal(bodies.length, 2);
  } finally {
    globalThis.fetch = origFetch;
  }

  const badFlag = spawnSync(process.execPath, [path.join(ROOT, "scripts/check-contract-compat.mjs"), "--unknown-flag"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.notEqual(badFlag.status, 0);

  const liveRun = spawnSync(process.execPath, [path.join(ROOT, "scripts/check-contract-compat.mjs"), "--json"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(liveRun.status, 0, liveRun.stderr || liveRun.stdout);
  const parsed = JSON.parse(liveRun.stdout) as { ok: boolean; durationMs: number; baseTag: string };
  assert.equal(parsed.ok, true);
  const maxDurationMs = process.env.CI ? 15_000 : 3000;
  assert.ok(parsed.durationMs < maxDurationMs, `Expected <${maxDurationMs}ms, got ${parsed.durationMs}ms`);
});

test("BP12-B2: check-contract-compat expands SpreadElement, resolves named *ContractMap aliases, and fails closed in CI on tagless shallow clones", async () => {
  const compatMod = (await import(pathToFileURL(path.join(ROOT, "scripts/check-contract-compat.mjs")).href)) as {
    checkContractCompat: (opts?: Record<string, unknown>) => {
      ok: boolean;
      skipped: boolean;
      shallow?: boolean;
      warning?: string;
      violations: Array<{ kind: string; action: string; field?: string; message: string }>;
    };
  };
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp12-b2-compat-"));
  const writeSnapshot = (dir: string, files: Record<string, string>) => {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
  };

  try {
    // 1. SpreadElement in CLOUD_ACTION_META and CLIENT_ACTION_PAYLOAD_SPECS + named *ContractMap aliases & Readonly<T>.
    const baseDir = path.join(tmpRoot, "base");
    const headDir = path.join(tmpRoot, "head");
    writeSnapshot(baseDir, {
      "packages/shared/src/contracts/metaContracts.ts": [
        'const BASE_META = { "demo.fromSpread": { domain: "buyer", readOnly: true, authLevel: "public" } } as const;',
        'export const CLOUD_ACTION_META = { ...BASE_META, "demo.aliased": { domain: "buyer", readOnly: true, authLevel: "public" } } as const;',
      ].join("\n"),
      "packages/shared/src/contracts/demoContracts.ts": [
        "export interface DemoContractMap {",
        '  "demo.aliased": { req: { opt?: string }; res: { kept: string; dropped: number } };',
        '  "demo.fromSpread": { req: {}; res: { ok: boolean } };',
        "}",
      ].join("\n"),
      "packages/cloud/src/runtime/payloadValidatorSpecsClient.ts": [
        'const SPREAD_SPECS = { "demo.fromSpread": { fields: {}, required: [] } } as const;',
        'export const CLIENT_ACTION_PAYLOAD_SPECS = { ...SPREAD_SPECS, "demo.aliased": { fields: { opt: "string" }, required: [] } } as const;',
      ].join("\n"),
    });
    writeSnapshot(headDir, {
      "packages/shared/src/contracts/metaContracts.ts": [
        "const BASE_META = {} as const;",
        'export const CLOUD_ACTION_META = { ...BASE_META, "demo.aliased": { domain: "buyer", readOnly: true, authLevel: "public" } } as const;',
      ].join("\n"),
      "packages/shared/src/contracts/demoContracts.ts": [
        "type AliasedReq = { opt: string };",
        "type AliasedResBody = { kept: string };",
        "type AliasedEntry = { req: AliasedReq; res: Readonly<AliasedResBody> };",
        'export type DemoContractMap = { "demo.aliased": AliasedEntry };',
      ].join("\n"),
      "packages/cloud/src/runtime/payloadValidatorSpecsClient.ts": [
        'export const CLIENT_ACTION_PAYLOAD_SPECS = { "demo.aliased": { fields: { opt: "string" }, required: [] } } as const;',
      ].join("\n"),
    });

    const diffReport = compatMod.checkContractCompat({ baselineDir: baseDir, headDir });
    assert.equal(diffReport.ok, false);
    assert.ok(diffReport.violations.some((v) => v.kind === "action_removed" && v.action === "demo.fromSpread"), JSON.stringify(diffReport.violations));
    assert.ok(diffReport.violations.some((v) => v.kind === "required_field_added" && v.action === "demo.aliased" && v.field === "opt"), JSON.stringify(diffReport.violations));
    assert.ok(diffReport.violations.some((v) => v.kind === "response_field_removed" && v.action === "demo.aliased" && v.field === "dropped"), JSON.stringify(diffReport.violations));

    // 2. Shallow git clone with no SemVer tag: CI fails closed, non-CI warns explicitly, --strict-no-tag fails closed outside CI.
    const originDir = path.join(tmpRoot, "origin");
    const shallowDir = path.join(tmpRoot, "shallow");
    fs.mkdirSync(originDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: originDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: originDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: originDir, stdio: "ignore" });
    fs.writeFileSync(path.join(originDir, "README.md"), "seed\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: originDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: seed"], { cwd: originDir, stdio: "ignore" });
    execFileSync("git", ["clone", "--depth", "1", `file://${originDir}`, shallowDir], { stdio: "ignore" });

    const shallowScript = path.join(shallowDir, "scripts/check-contract-compat.mjs");
    fs.mkdirSync(path.dirname(shallowScript), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "scripts/check-contract-compat.mjs"), shallowScript);
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(shallowDir, "node_modules"), "dir");

    const baseEnv = { ...process.env };
    delete baseEnv.CI;

    const ciRes = spawnSync(process.execPath, [shallowScript], { cwd: shallowDir, env: { ...baseEnv, CI: "true" }, encoding: "utf8" });
    assert.equal(ciRes.status, 1, ciRes.stdout || ciRes.stderr);
    assert.match(ciRes.stderr, /missing_tag/);
    assert.match(ciRes.stderr, /shallow/i);

    const localRes = spawnSync(process.execPath, [shallowScript], { cwd: shallowDir, env: baseEnv, encoding: "utf8" });
    assert.equal(localRes.status, 0, localRes.stdout || localRes.stderr);
    assert.match(localRes.stderr, /WARN\/SKIP/);
    assert.match(localRes.stderr, /git fetch --tags/);

    const localJson = spawnSync(process.execPath, [shallowScript, "--json"], { cwd: shallowDir, env: baseEnv, encoding: "utf8" });
    assert.equal(localJson.status, 0, localJson.stderr);
    const localParsed = JSON.parse(localJson.stdout) as { ok: boolean; skipped: boolean; shallow: boolean; warning: string };
    assert.equal(localParsed.skipped, true);
    assert.equal(localParsed.shallow, true);
    assert.match(localParsed.warning, /Shallow git clone/i);

    const strictRes = spawnSync(process.execPath, [shallowScript, "--strict-no-tag"], { cwd: shallowDir, env: baseEnv, encoding: "utf8" });
    assert.equal(strictRes.status, 1, strictRes.stdout || strictRes.stderr);
    assert.match(strictRes.stderr, /missing_tag/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("BP13-04: check-contract-compat enforces 133/133 TS7 response coverage, input_field_removed (with deprecatedFields migration), response_open_record_escape, and response_field_made_optional", async () => {
  const compatMod = (await import(pathToFileURL(path.join(ROOT, "scripts/check-contract-compat.mjs")).href)) as {
    checkContractCompat: (opts?: Record<string, unknown>) => {
      ok: boolean;
      headActionCount: number;
      ts7AuditedResponseActions?: number;
      violations: Array<{ kind: string; action: string; field?: string; message: string }>;
    };
  };

  const liveReport = compatMod.checkContractCompat({ rootDir: ROOT, strictNoTag: true });
  assert.equal(liveReport.ok, true, JSON.stringify(liveReport.violations));
  assert.equal(liveReport.headActionCount, 133);
  assert.equal(liveReport.ts7AuditedResponseActions, 133);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp13-04-compat-"));
  const writeSnapshot = (dir: string, files: Record<string, string>) => {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
  };

  try {
    const baseDir = path.join(tmpRoot, "base");
    const headBrokenDir = path.join(tmpRoot, "head-broken");
    const headMigratedDir = path.join(tmpRoot, "head-migrated");

    const baseSharedDto = [
      "export interface BaseImportedDto {",
      "  id: string;",
      "  totalFen: number;",
      "  secretInternal: string;",
      "}",
      'export type ComplexResDto = Omit<BaseImportedDto, "secretInternal"> & { readonly status: "ok" };',
    ].join("\n");

    const baseMeta = [
      "export const CLOUD_ACTION_META = {",
      '  "demo.complex": { domain: "buyer", readOnly: true, authLevel: "public" },',
      '  "demo.openEscape": { domain: "buyer", readOnly: true, authLevel: "public" },',
      '  "demo.unionEscape": { domain: "buyer", readOnly: true, authLevel: "public" },',
      "} as const;",
    ].join("\n");

    writeSnapshot(baseDir, {
      "packages/shared/src/dto.ts": baseSharedDto,
      "packages/shared/src/contracts/metaContracts.ts": baseMeta,
      "packages/shared/src/contracts/cloudContracts.ts": [
        'import type { ComplexResDto } from "../dto.ts";',
        "export interface CloudContractMap {",
        '  "demo.complex": { req: { a?: string; legacyOpt?: string }; res: ComplexResDto };',
        '  "demo.openEscape": { req: {}; res: { safe: boolean } };',
        '  "demo.unionEscape": { req: {}; res: { count: number } };',
        "}",
      ].join("\n"),
      "packages/cloud/src/runtime/payloadValidatorSpecsClient.ts": [
        'const F_SHARED = "a legacyOpt";',
        'export const CLIENT_ACTION_PAYLOAD_SPECS = {',
        '  "demo.complex": { ...f(`${F_SHARED} #extra`), required: [] },',
        '  "demo.openEscape": { fields: {}, required: [] },',
        '  "demo.unionEscape": { fields: {}, required: [] },',
        "} as const;",
      ].join("\n"),
    });

    writeSnapshot(headBrokenDir, {
      "packages/shared/src/dto.ts": [
        "export interface BaseImportedDto {",
        "  id: string;",
        "  totalFen?: number;",
        "  secretInternal: string;",
        "}",
        'export type ComplexResDto = Omit<BaseImportedDto, "secretInternal" | "id"> & { readonly status: "ok" | undefined };',
      ].join("\n"),
      "packages/shared/src/contracts/metaContracts.ts": baseMeta,
      "packages/shared/src/contracts/cloudContracts.ts": [
        'import type { ComplexResDto } from "../dto.ts";',
        "export interface CloudContractMap {",
        '  "demo.complex": { req: { a?: string }; res: ComplexResDto };',
        '  "demo.openEscape": { req: {}; res: Record<string, unknown> };',
        '  "demo.unionEscape": { req: {}; res: { count: number } | Record<string, unknown> };',
        "}",
      ].join("\n"),
      "packages/cloud/src/runtime/payloadValidatorSpecsClient.ts": [
        'export const CLIENT_ACTION_PAYLOAD_SPECS = {',
        '  "demo.complex": f("a"),',
        '  "demo.openEscape": { fields: {}, required: [] },',
        '  "demo.unionEscape": { fields: {}, required: [] },',
        "} as const;",
      ].join("\n"),
    });

    const broken = compatMod.checkContractCompat({ baselineDir: baseDir, headDir: headBrokenDir });
    assert.equal(broken.ok, false);
    assert.ok(
      broken.violations.some((v) => v.kind === "input_field_removed" && v.action === "demo.complex" && v.field === "legacyOpt"),
      JSON.stringify(broken.violations),
    );
    assert.ok(
      broken.violations.some((v) => v.kind === "input_field_removed" && v.action === "demo.complex" && v.field === "extra"),
      JSON.stringify(broken.violations),
    );
    assert.ok(
      broken.violations.some((v) => v.kind === "response_field_removed" && v.action === "demo.complex" && v.field === "id"),
      JSON.stringify(broken.violations),
    );
    assert.ok(
      broken.violations.some((v) => v.kind === "response_field_made_optional" && v.action === "demo.complex" && v.field === "totalFen"),
      JSON.stringify(broken.violations),
    );
    assert.ok(
      broken.violations.some((v) => v.kind === "response_field_made_optional" && v.action === "demo.complex" && v.field === "status"),
      JSON.stringify(broken.violations),
    );
    assert.ok(
      broken.violations.some((v) => v.kind === "response_open_record_escape" && v.action === "demo.openEscape"),
      JSON.stringify(broken.violations),
    );
    assert.ok(
      broken.violations.some((v) => v.kind === "response_open_record_escape" && v.action === "demo.unionEscape"),
      JSON.stringify(broken.violations),
    );

    writeSnapshot(headMigratedDir, {
      "packages/shared/src/dto.ts": baseSharedDto,
      "packages/shared/src/contracts/metaContracts.ts": baseMeta,
      "packages/shared/src/contracts/cloudContracts.ts": [
        'import type { ComplexResDto } from "../dto.ts";',
        "export interface CloudContractMap {",
        '  "demo.complex": { req: { a?: string }; res: ComplexResDto & { newAdditiveField?: string } };',
        '  "demo.openEscape": { req: {}; res: { safe: boolean } };',
        '  "demo.unionEscape": { req: {}; res: { count: number } };',
        "}",
      ].join("\n"),
      "packages/cloud/src/runtime/payloadValidatorSpecsClient.ts": [
        'export const CLIENT_ACTION_PAYLOAD_SPECS = {',
        '  "demo.complex": { ...f("a #extra"), deprecatedFields: ["legacyOpt"], required: [] },',
        '  "demo.openEscape": { fields: {}, required: [] },',
        '  "demo.unionEscape": { fields: {}, required: [] },',
        "} as const;",
      ].join("\n"),
    });

    const migrated = compatMod.checkContractCompat({ baselineDir: baseDir, headDir: headMigratedDir });
    assert.equal(migrated.ok, true, JSON.stringify(migrated.violations));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("BP10-05: check-contract-compat preserves multi-byte UTF-8 git cat-file --batch blobs and meets cold/warm latency budget", async () => {
  const compatMod = (await import(pathToFileURL(path.join(ROOT, "scripts/check-contract-compat.mjs")).href)) as {
    parseGitCatFileBatch: (buf: Buffer, requestedKeys: string[]) => Map<string, Buffer>;
    readGitRefBundle: (rootDir: string, treeIsh: string) => {
      contractFiles: Map<string, string>;
      sharedBlobs: Map<string, Buffer>;
    };
    checkContractCompat: (opts?: Record<string, unknown>) => {
      ok: boolean;
      violations: Array<{ kind: string; action: string; field?: string; value?: string; message: string }>;
    };
  };

  const blobA = Buffer.from("织女端适老提示：请勿包含英文缩写 🚀\r\n第二行\n第三行 «αβγ»", "utf8");
  const blobB = Buffer.from('export const EMOJI_TAG = "🧶🧵🪡";\n', "utf8");
  assert.notEqual(blobA.length, blobA.toString("utf8").length);

  const wire = Buffer.concat([
    Buffer.from(`1111111111111111111111111111111111111111 blob ${blobA.length}\n`, "utf8"),
    blobA,
    Buffer.from("\ndeadbeef missing\n", "utf8"),
    Buffer.from(`2222222222222222222222222222222222222222 blob ${blobB.length}\n`, "utf8"),
    blobB,
    Buffer.from("\n", "utf8"),
  ]);
  const parsedBatch = compatMod.parseGitCatFileBatch(wire, [
    "1111111111111111111111111111111111111111",
    "deadbeef",
    "2222222222222222222222222222222222222222",
  ]);
  assert.equal(parsedBatch.has("deadbeef"), false);
  assert.deepEqual(parsedBatch.get("1111111111111111111111111111111111111111"), blobA);
  assert.deepEqual(parsedBatch.get("2222222222222222222222222222222222222222"), blobB);
  assert.throws(() =>
    compatMod.parseGitCatFileBatch(wire.subarray(0, wire.length - 3), [
      "1111111111111111111111111111111111111111",
      "deadbeef",
      "2222222222222222222222222222222222222222",
    ]),
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp10-05-utf8-batch-"));
  try {
    const repoDir = path.join(tmpRoot, "utf8-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });

    const metaSrc = [
      'export const UTF8_REASONS = ["尺码偏小📏", "毛线色差🧶"] as const;',
      'export const CLOUD_ACTION_META = { "demo.utf8": { domain: "buyer", readOnly: false, authLevel: "buyer" } } as const;',
      "",
    ].join("\n");
    const contractSrc = [
      "export interface CloudContractMap {",
      '  "demo.utf8": { req: { reason: "尺码偏小📏" | "毛线色差🧶" }; res: { label: "织女手工成品🪡"; ok: boolean } };',
      "}",
      "",
    ].join("\n");
    const specBaseSrc = [
      "export const CLIENT_ACTION_PAYLOAD_SPECS = {",
      '  "demo.utf8": { fields: { reason: "string" }, required: ["reason"], enums: { reason: UTF8_REASONS } },',
      "} as const;",
      "",
    ].join("\n");

    const writeRepoFile = (rel: string, content: string) => {
      const abs = path.join(repoDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    };
    writeRepoFile("packages/shared/src/contracts/metaContracts.ts", metaSrc);
    writeRepoFile("packages/shared/src/contracts/cloudContracts.ts", contractSrc);
    writeRepoFile("packages/cloud/src/runtime/payloadValidatorSpecsClient.ts", specBaseSrc);
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(repoDir, "node_modules"), "dir");

    execFileSync("git", ["add", "packages"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: seed utf8 contracts"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["tag", "v1.0.0"], { cwd: repoDir, stdio: "ignore" });

    const bundle = compatMod.readGitRefBundle(repoDir, "v1.0.0");
    assert.equal(bundle.contractFiles.get("packages/shared/src/contracts/metaContracts.ts"), metaSrc);
    assert.equal(bundle.contractFiles.get("packages/shared/src/contracts/cloudContracts.ts"), contractSrc);
    assert.equal(bundle.sharedBlobs.get("packages/shared/src/contracts/cloudContracts.ts")?.toString("utf8"), contractSrc);

    writeRepoFile(
      "packages/cloud/src/runtime/payloadValidatorSpecsClient.ts",
      [
        "export const CLIENT_ACTION_PAYLOAD_SPECS = {",
        '  "demo.utf8": { fields: { reason: "string" }, required: ["reason"], enums: { reason: ["尺码偏小📏"] } },',
        "} as const;",
        "",
      ].join("\n"),
    );
    const narrowed = compatMod.checkContractCompat({ rootDir: repoDir, cacheDir: null });
    assert.equal(narrowed.ok, false);
    assert.ok(
      narrowed.violations.some((v) => v.kind === "enum_narrowed" && v.action === "demo.utf8" && v.value === "毛线色差🧶"),
      JSON.stringify(narrowed.violations),
    );

    const freshCacheDir = path.join(tmpRoot, "cold-cache");
    const scriptAbs = path.join(ROOT, "scripts/check-contract-compat.mjs");
    const coldRun = spawnSync(process.execPath, [scriptAbs, "--json"], {
      cwd: ROOT,
      env: { ...process.env, WXTZ_CONTRACT_COMPAT_CACHE_DIR: freshCacheDir },
      encoding: "utf8",
    });
    assert.equal(coldRun.status, 0, coldRun.stderr || coldRun.stdout);
    const coldParsed = JSON.parse(coldRun.stdout) as {
      ok: boolean;
      skipped: boolean;
      baseTag: string;
      baselineActionCount: number;
      headActionCount: number;
      ts7AuditedResponseActions: number;
      durationMs: number;
      violations: unknown[];
    };
    assert.equal(coldParsed.ok, true);
    assert.equal(coldParsed.headActionCount, 133);
    assert.equal(coldParsed.ts7AuditedResponseActions, 133);
    const maxColdDurationMs = process.env.CI ? 15_000 : 3000;
    assert.ok(coldParsed.durationMs < maxColdDurationMs, `Expected cold <${maxColdDurationMs}ms, got ${coldParsed.durationMs}ms`);

    const cacheEntries = fs.readdirSync(freshCacheDir);
    assert.equal(cacheEntries.filter((f) => f.endsWith(".json")).length, 1);
    assert.equal(cacheEntries.filter((f) => f.endsWith(".tmp")).length, 0);

    const warmRun = spawnSync(process.execPath, [scriptAbs, "--json"], {
      cwd: ROOT,
      env: { ...process.env, WXTZ_CONTRACT_COMPAT_CACHE_DIR: freshCacheDir },
      encoding: "utf8",
    });
    assert.equal(warmRun.status, 0, warmRun.stderr || warmRun.stdout);
    const warmParsed = JSON.parse(warmRun.stdout) as typeof coldParsed;
    assert.deepEqual(
      { ...warmParsed, durationMs: 0 },
      { ...coldParsed, durationMs: 0 },
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("BP14-F5: CANONICAL_WEBHOOK_STATES and Doudian status fields stay narrowed to closed unions", () => {
  type AssertClosed<T> = string extends NonNullable<T> ? never : NonNullable<T>;
  const accepted = CANONICAL_WEBHOOK_STATES.map((st) => {
    const stateCheck: AssertClosed<NormalizedKuaidi100Webhook["state"]> = st;
    return normalizeKuaidi100WebhookPayload({ state: stateCheck }).state;
  });
  assert.deepEqual(accepted, [...CANONICAL_WEBHOOK_STATES]);
  for (const invalidState of ["unknown_state", "__proto__", "constructor"]) {
    assert.throws(
      () => normalizeKuaidi100WebhookPayload({ state: invalidState }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
  }
  const closedUnionSample = {
    addrSyncGroup: "pending_sync",
    addrSyncTodo: "retired",
    groupShip: "pickup_scheduled",
    cardPkg: "making",
    cardShip: "signed",
  } satisfies {
    addrSyncGroup: AssertClosed<DoudianDispatchGroupItem["doudianAddrSyncState"]>;
    addrSyncTodo: AssertClosed<DoudianAddressTodoItem["doudianAddrSyncState"]>;
    groupShip: AssertClosed<DoudianDispatchGroupItem["packages"][number]["shipmentStatus"]>;
    cardPkg: AssertClosed<OrderFulfillmentCard["packageStatus"]>;
    cardShip: AssertClosed<OrderFulfillmentCard["shipmentStatus"]>;
  };
  void closedUnionSample;
});
