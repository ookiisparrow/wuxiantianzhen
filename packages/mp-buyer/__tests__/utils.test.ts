import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(spec, ctx, next) {
    const ts = spec.startsWith(".") && !path.extname(spec) && ctx.parentURL
      ? path.resolve(path.dirname(fileURLToPath(ctx.parentURL)), `${spec}.ts`)
      : "";
    return ts && fs.existsSync(ts) ? next(pathToFileURL(ts).href, ctx) : next(spec, ctx);
  },
});

const loadUtil = async <T>(rel: string): Promise<T> =>
  (await import(pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), rel)).href)) as T;

const versionMod = await loadUtil<{
  APP_VERSION: string;
  APP_BUILD_DATE: string;
  BUYER_APP_VERSION_TEXT: string;
}>("../utils/version.ts");

const primMod = await loadUtil<{
  CST_OFFSET_MS: number;
  DAY_MS: number;
  excelSerialToCstUtcMs: (serial: number) => number;
  fenToYuanText: (fen: number | undefined | null) => string;
  isRecord: (v: unknown) => boolean;
  isWeChatCancelError: (err: unknown) => boolean;
  normalizePhoneDigits: (raw: string) => string;
  readErrorCode: (err: unknown) => string;
  readErrorMessage: (err: unknown, fallback?: string) => string;
  toCstDate: (utcMs: number) => Date;
}>("../utils/sharedPrimitives.ts");

const cloudMod = await loadUtil<{
  callBuyerCloud: (action: string, payload?: Record<string, unknown>, opts?: { silent?: boolean }) => Promise<unknown>;
  ensureBuyerLoggedIn: (phoneOrOpts?: string | { phone?: string; phoneCode?: string; nickname?: string; silent?: boolean }, nickname?: string) => Promise<unknown>;
  initBuyerCloudRuntime: (gd: Record<string, unknown>) => void;
  isBuyerLocalDev: () => boolean;
  requestBuyerPayment: (params: { orderId: string; payParams?: Record<string, unknown>; onPaid: () => void; onFail?: (reason: string) => void }) => Promise<boolean>;
}>("../utils/cloud.ts");

function withMockWx(opts: {
  globalData?: Record<string, unknown>;
  wx?: Record<string, unknown>;
}, fn: () => Promise<void> | void) {
  const g = globalThis as Record<string, unknown>;
  const prevWx = g.wx;
  const prevGetApp = g.getApp;
  const globalData: Record<string, unknown> = { ...(opts.globalData ?? {}) };
  g.getApp = () => ({ globalData });
  g.wx = { showToast() {}, ...(opts.wx ?? {}) };
  const restore = () => {
    if (prevWx === undefined) delete g.wx; else g.wx = prevWx;
    if (prevGetApp === undefined) delete g.getApp; else g.getApp = prevGetApp;
  };
  try {
    const out = fn();
    if (out instanceof Promise) return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

test("mp-buyer version & sharedPrimitives: semver label, CST conversions, phone/yuan/error helpers", () => {
  assert.match(versionMod.APP_VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(versionMod.BUYER_APP_VERSION_TEXT, `无限天真 · v${versionMod.APP_VERSION}`);
  assert.match(versionMod.APP_BUILD_DATE, /^\d{4}-\d{2}-\d{2}$/);

  const utcMs = Date.parse("2026-12-12T16:30:00Z");
  assert.equal(primMod.toCstDate(utcMs).getUTCHours(), 0);
  assert.equal(primMod.toCstDate(utcMs).getUTCDate(), 13);
  assert.equal(primMod.excelSerialToCstUtcMs(25569), -primMod.CST_OFFSET_MS);
  assert.equal(primMod.excelSerialToCstUtcMs(25570), primMod.DAY_MS - primMod.CST_OFFSET_MS);

  assert.equal(primMod.isRecord({ a: 1 }), true);
  assert.equal(primMod.isRecord([]), false);
  assert.equal(primMod.isRecord(null), false);

  assert.equal(primMod.readErrorMessage("boom", "fb"), "boom");
  assert.equal(primMod.readErrorMessage({ message: "bad" }, "fb"), "bad");
  assert.equal(primMod.readErrorMessage({ errMsg: "wx fail" }, "fb"), "wx fail");
  assert.equal(primMod.readErrorMessage({}, "fb"), "fb");
  assert.equal(primMod.readErrorCode({ code: "INSUFFICIENT_STOCK" }), "INSUFFICIENT_STOCK");
  assert.equal(primMod.readErrorCode(new Error("plain")), "");
  assert.equal(primMod.isWeChatCancelError({ errMsg: "requestPayment:fail cancel" }), true);
  assert.equal(primMod.isWeChatCancelError({ message: "network timeout" }), false);

  assert.equal(primMod.normalizePhoneDigits("+86 138-0013-8000"), "13800138000");
  assert.equal(primMod.normalizePhoneDigits("13800138000999"), "13800138000");
  assert.equal(primMod.fenToYuanText(5800), "58.00");
  assert.equal(primMod.fenToYuanText(599), "5.99");
  assert.equal(primMod.fenToYuanText(undefined), "0.00");
  assert.equal(primMod.fenToYuanText(Number.NaN), "0.00");
});

test("mp-buyer cloud: initBuyerCloudRuntime supports shared resource cloud and resets on init failure", async () => {
  const initArgs: unknown[] = [];
  let failOnce = true;
  class FakeSharedCloud {
    opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) { this.opts = opts; }
    async init() {
      if (failOnce) { failOnce = false; throw new Error("init failed"); }
    }
  }
  await withMockWx({
    wx: {
      cloud: {
        init: (o: unknown) => { initArgs.push(o); },
        Cloud: FakeSharedCloud,
      },
    },
  }, async () => {
    const simpleGd: Record<string, unknown> = { cloudEnvId: "env-simple" };
    cloudMod.initBuyerCloudRuntime(simpleGd);
    assert.deepEqual(initArgs, [{ env: "env-simple", traceUser: true }]);

    const sharedGd: Record<string, unknown> = { cloudEnvId: "env-shared", cloudResourceAppid: "wx_host_01" };
    cloudMod.initBuyerCloudRuntime(sharedGd);
    await assert.rejects(() => sharedGd._cloudInitPromise as Promise<unknown>, /init failed/);
    assert.equal(sharedGd._cloudInstance, null);
    assert.equal(sharedGd._cloudInitPromise, null);

    cloudMod.initBuyerCloudRuntime(sharedGd);
    const reinitPromise: unknown = Reflect.get(sharedGd, "_cloudInitPromise");
    assert.ok(reinitPromise instanceof Promise);
    assert.equal(await reinitPromise, sharedGd._cloudInstance);
  });
});

test("mp-buyer cloud: callBuyerCloud preserves error codes, respects silent, and routes localDev HTTP errors cleanly", async () => {
  const toasts: string[] = [];
  await withMockWx({
    wx: {
      showToast: ({ title }: { title: string }) => toasts.push(title),
      cloud: {
        callFunction: async () => ({ result: { ok: false, code: "INSUFFICIENT_STOCK", message: "暂时售罄" } }),
      },
    },
  }, async () => {
    await assert.rejects(
      () => cloudMod.callBuyerCloud("buyer.createOrder", { productId: "p1" }),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "INSUFFICIENT_STOCK",
    );
    assert.deepEqual(toasts, ["暂时售罄"]);

    await assert.rejects(
      () => cloudMod.callBuyerCloud("buyer.createOrder", { productId: "p1" }, { silent: true }),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "INSUFFICIENT_STOCK",
    );
    assert.equal(toasts.length, 1);
  });

  let reqStatus = 400;
  let reqBody: unknown = { code: "VALIDATION_ERROR", message: "bad input" };
  await withMockWx({
    globalData: { localDev: { enabled: true, apiUrl: "http://127.0.0.1:3880/wxtz-api", openid: "oid_b_test" } },
    wx: {
      request: (opts: { success: (r: { statusCode: number; data: unknown }) => void }) => {
        opts.success({ statusCode: reqStatus, data: reqBody });
      },
    },
  }, async () => {
    assert.equal(cloudMod.isBuyerLocalDev(), true);
    await assert.rejects(
      () => cloudMod.callBuyerCloud("buyer.listCatalog", {}, { silent: true }),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "VALIDATION_ERROR",
    );

    reqStatus = 200;
    reqBody = "not-an-object";
    await assert.rejects(
      () => cloudMod.callBuyerCloud("buyer.listCatalog", {}, { silent: true }),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === "INVALID_RESPONSE",
    );
  });
});

test("mp-buyer cloud: requestBuyerPayment handles release payParams, cancel vs error toasts, and localDev confirm/cancel", async () => {
  const toasts: string[] = [];
  const reasons: string[] = [];
  let paidCount = 0;

  await withMockWx({
    wx: { showToast: ({ title }: { title: string }) => toasts.push(title) },
  }, async () => {
    const ok = await cloudMod.requestBuyerPayment({
      orderId: "ord_1",
      onPaid: () => { paidCount++; },
      onFail: (r) => reasons.push(r),
    });
    assert.equal(ok, false);
    assert.equal(paidCount, 0);
    assert.equal(reasons[0], "支付参数异常，请重试");
  });

  toasts.length = 0;
  reasons.length = 0;
  await withMockWx({
    wx: {
      showToast: ({ title }: { title: string }) => toasts.push(title),
      requestPayment: (p: { success: () => void; fail: (e: { errMsg: string }) => void }) => {
        p.fail({ errMsg: "requestPayment:fail cancel" });
      },
    },
  }, async () => {
    const ok = await cloudMod.requestBuyerPayment({
      orderId: "ord_2",
      payParams: { nonceStr: "n1" },
      onPaid: () => { paidCount++; },
      onFail: (r) => reasons.push(r),
    });
    assert.equal(ok, false);
    assert.equal(toasts.length, 0);
    assert.equal(reasons[0], "requestPayment:fail cancel");
  });

  toasts.length = 0;
  await withMockWx({
    wx: {
      showToast: ({ title }: { title: string }) => toasts.push(title),
      requestPayment: (p: { success: () => void }) => { p.success(); },
    },
  }, async () => {
    const ok = await cloudMod.requestBuyerPayment({
      orderId: "ord_3",
      payParams: { nonceStr: "n2" },
      onPaid: () => { paidCount++; },
    });
    assert.equal(ok, true);
    assert.equal(paidCount, 1);
  });

  const simUrls: string[] = [];
  let modalConfirm = false;
  await withMockWx({
    globalData: { localDev: { enabled: true, devOrigin: "http://127.0.0.1:3880" } },
    wx: {
      showModal: (o: { success: (r: { confirm: boolean }) => void }) => o.success({ confirm: modalConfirm }),
      request: (o: { url: string; success: (r: { statusCode: number; data: unknown }) => void }) => {
        simUrls.push(o.url);
        o.success({ statusCode: 200, data: { ok: true } });
      },
    },
  }, async () => {
    assert.equal(await cloudMod.requestBuyerPayment({ orderId: "ord_dev_1", onPaid: () => { paidCount++; } }), false);
    assert.equal(simUrls.length, 0);

    modalConfirm = true;
    assert.equal(await cloudMod.requestBuyerPayment({ orderId: "ord_dev_2", onPaid: () => { paidCount++; } }), true);
    assert.deepEqual(simUrls, ["http://127.0.0.1:3880/__dev/simulate-wxpay"]);
    assert.equal(paidCount, 2);
  });
});

test("mp-buyer cloud: ensureBuyerLoggedIn gates plaintext phone behind localDev and prefers phoneCode", async () => {
  const sent: Array<Record<string, unknown>> = [];
  await withMockWx({
    globalData: { localDev: { enabled: false } },
    wx: {
      cloud: {
        callFunction: async ({ data }: { data: { payload: Record<string, unknown> } }) => {
          sent.push(data.payload);
          return { result: { ok: true, data: { user: { _id: "usr_b1" } } } };
        },
      },
    },
  }, async () => {
    await cloudMod.ensureBuyerLoggedIn({ phone: "13800138000", nickname: "林买家" });
    assert.deepEqual(sent[0], { nickname: "林买家" });

    await cloudMod.ensureBuyerLoggedIn({ phoneCode: "wx_code_1", phone: "13800138000" });
    assert.deepEqual(sent[1], { phoneCode: "wx_code_1" });
  });

  sent.length = 0;
  await withMockWx({
    globalData: { localDev: { enabled: true, apiUrl: "http://127.0.0.1:3880/wxtz-api" } },
    wx: {
      request: (o: { data: { payload: Record<string, unknown> }; success: (r: { statusCode: number; data: unknown }) => void }) => {
        sent.push(o.data.payload);
        o.success({ statusCode: 200, data: { ok: true, data: { user: { _id: "usr_b2" } } } });
      },
    },
  }, async () => {
    await cloudMod.ensureBuyerLoggedIn("13800138000", "联调买家");
    assert.deepEqual(sent[0], { phone: "13800138000", nickname: "联调买家" });
  });
});
