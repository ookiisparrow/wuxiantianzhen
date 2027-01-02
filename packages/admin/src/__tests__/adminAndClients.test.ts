import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_SKEIN_REDEEM_UNIT_FEN, InMemoryDb, REGISTERED_CLOUD_ACTIONS, accrueSettledPackage, atomicSpecValidatedTransition, bagStickerId,
  createMockExternalPorts, dispatchCloudAction, shipmentId, signAdminJwt, weaverStockId,
} from "@wxtz/cloud";
import { COLLECTIONS, ZERO_FEN, asBagStickerId, asFen, asOrderId, asPackageId, asPaymentId, asProductId, asRecruitFunnelId, asSkuCode, asUserId, asYarnCode, type OrderPackageDoc, type PackageItemSnapshot, type ShipmentDoc, asBagStickerBatchId, asPatternId, asTrackingNo,
} from "@wxtz/shared";

const { STATE, callAdmin, resetSensitiveAdminState } = await import(new URL("../f3b3Core.js", import.meta.url).href);
const { lexJsTs } = (await import(new URL("../../../../scripts/audit/js-lexer.mjs", import.meta.url).href)) as {
  lexJsTs: (src: string) => { codeNoComments: string };
};

function decodeJsEscapesAndFoldConcats(src: string): string {
  let out = src
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const pairRe = /(["'`])([^"'`\\\r\n$]*)\1\s*\+\s*(["'`])([^"'`\\\r\n$]*)\3/g;
  for (let i = 0; i < 8; i += 1) {
    const next = out.replace(pairRe, (_m, q1: string, a: string, _q2: string, b: string) => `${q1}${a}${b}${q1}`);
    if (next === out) break;
    out = next;
  }
  return out;
}

function stripMpComments(absPath: string, raw: string): string {
  const ext = path.extname(absPath).toLowerCase();
  if (ext === ".ts" || ext === ".js" || ext === ".mjs" || ext === ".wxs") {
    return decodeJsEscapesAndFoldConcats(lexJsTs(raw).codeNoComments);
  }
  if (ext === ".json") return decodeJsEscapesAndFoldConcats(raw);
  if (ext === ".wxml") return raw.replace(/<!--[\s\S]*?-->/g, "");
  if (ext === ".wxss") return raw.replace(/\/\*[\s\S]*?\*\//g, "");
  return raw;
}

const ROOT = process.cwd(), SECRET = "wxtz-admin-client-integration-secret-2026", noop = () => {};
const MP_W = "../../../mp-weaver/pages", MP_B = "../../../mp-buyer/pages";
const wxEvt = (dataset: Record<string, unknown>, value?: string) => ({ currentTarget: { dataset }, ...(value !== undefined ? { detail: { value } } : {}) });
const tick = () => new Promise((r) => setTimeout(r, 15));
let mpHooksRegistered = false, mpImportSeq = 0;

async function loginUser(
  db: InMemoryDb, ports: ReturnType<typeof createMockExternalPorts>,
  app: "mp-weaver" | "mp-buyer", openid: string, phone: string, nowUtcMs: number, patch?: Record<string, any>,
) {
  const uid = asUserId(((await dispatchCloudAction({ db, ports, app, openid, adminJwtSecret: SECRET, nowUtcMs }, "auth.login", { phone })) as any).data.user._id as string);
  if (patch) await db.atomicUpdate(COLLECTIONS.USERS, uid, () => true, (u: any) => ({ ...u, ...patch }));
  return uid;
}
const mkPkg = (id: string, now: number, extra: Partial<OrderPackageDoc> = {}): OrderPackageDoc => ({
  _id: asPackageId(id), channel: "douyin_online", poolTarget: extra.channel === "mp_wechat" ? "mp" : "live", status: "awaiting_seal", reviewMode: "required", isReadyStockReuse: false,
  orderIds: [], externalOrderIds: [], buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [], totalMin: 90,
  attemptCount: 1, dispatchableAt: now, dueAt: now + 72 * 3600_000, version: 1, updatedAt: now, ...extra,
});
const mkItem = (skuCode: string, skuName: string, fen = 2800): PackageItemSnapshot[] => [{
  skuCode: asSkuCode(skuCode), skuName, qty: 1, standardMin: 90, yarnBomSnapshot: [], materialCostFen: ZERO_FEN,
  craftFeeFen: asFen(fen), yarnPoolAccrualFen: ZERO_FEN, weaverShipShareFen: ZERO_FEN, saleType: "made_to_order",
}];

function ensureMpTsHooks() {
  if (mpHooksRegistered) return;
  mpHooksRegistered = true;
  registerHooks({
    resolve(spec, ctx, next) {
      const ts = spec.startsWith(".") && !path.extname(spec) && ctx.parentURL ? path.resolve(path.dirname(fileURLToPath(ctx.parentURL)), `${spec}.ts`) : "";
      return ts && fs.existsSync(ts) ? next(pathToFileURL(ts).href, ctx) : next(spec, ctx);
    },
  });
}
function importMpModule<T = any>(relFromTest: string): Promise<T> {
  ensureMpTsHooks();
  const abs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), relFromTest);
  return import(pathToFileURL(abs).href) as Promise<T>;
}
function createRouterFetch(db: InMemoryDb, ports: ReturnType<typeof createMockExternalPorts>, secret: string, getNow: () => number, onReq?: (init?: RequestInit) => void): typeof fetch {
  return (async (_u: any, init?: RequestInit) => {
    onReq?.(init);
    const b = JSON.parse(String(init?.body ?? "{}")), result = await dispatchCloudAction({ db, ports, adminJwtSecret: secret, adminToken: b.adminToken, nowUtcMs: getNow() }, b.action, b.payload ?? {});
    const raw = JSON.stringify(result);
    return { ok: true, status: 200, text: async () => raw, json: async () => result } as Response;
  }) as typeof fetch;
}

interface MockMpOptions {
  db?: InMemoryDb; ports?: ReturnType<typeof createMockExternalPorts>; now?: number; openid?: string; secret?: string;
  bankCryptoSecret?: string; envVersion?: string; globalData?: Record<string, any>; address?: Record<string, string>; callFunction?: (data: any) => Promise<any> | any; wx?: Record<string, any>;
}
function createMockMpRuntime(opts: MockMpOptions = {}) {
  ensureMpTsHooks();
  const importDef = async (fn: "Page" | "App", rel: string) => { let def: any; (globalThis as any)[fn] = (o: any) => { def = o; }; await import(`${rel}?t=${++mpImportSeq}`); return def; };
  const rt = {
    globalData: opts.globalData ?? ({} as Record<string, any>), storage: {} as Record<string, any>,
    navLog: [] as Array<{ fn: string; url: string }>, toastLog: [] as string[], httpLog: [] as Array<{ url: string; data: any }>,
    cloudCalls: [] as Array<{ action: string; app: string; reviewerToken?: string; payload: any }>,
    subSetting: { mainSwitch: true, itemSettings: {} } as { mainSwitch?: boolean; itemSettings?: Record<string, string> },
    lastSubscribedIds: [] as string[], counts: { subscribe: 0, openSetting: 0, cloudInit: 0 },
    openid: opts.openid ?? "", envVersion: opts.envVersion ?? "release", failSwitchTab: false,
    async loadPage(rel: string, patch?: Record<string, any>): Promise<any> {
      const def = await importDef("Page", rel);
      return { ...def, data: { ...structuredClone(def.data), ...patch }, setData(p: Record<string, any>) { Object.assign(this.data, p); } };
    },
    loadW(n: string, p?: Record<string, any>) { return this.loadPage(`${MP_W}/${n}/index.ts`, p); },
    loadB(n: string, p?: Record<string, any>) { return this.loadPage(`${MP_B}/${n}/index.ts`, p); },
    loadApp: (rel: string): Promise<any> => importDef("App", rel),
  };
  const nav = (fn: string) => (o?: any) => rt.navLog.push({ fn, url: String(o?.url || "") });
  const noopWx = Object.fromEntries("navigateBack setTabBarBadge removeTabBarBadge setNavigationBarColor previewImage".split(" ").map((k) => [k, noop]));
  (globalThis as any).getApp = () => ({ globalData: rt.globalData });
  (globalThis as any).wx = {
    ...noopWx, showToast: (o?: any) => { if (o?.title) rt.toastLog.push(String(o.title)); },
    navigateTo: nav("navigateTo"), redirectTo: nav("redirectTo"), reLaunch: nav("reLaunch"),
    switchTab: (o?: any) => (rt.failSwitchTab ? o?.fail?.({ errMsg: "switchTab:fail" }) : rt.navLog.push({ fn: "switchTab", url: String(o?.url || "") })),
    getAccountInfoSync: () => ({ miniProgram: { envVersion: rt.envVersion } }),
    getStorageSync: (k: string) => rt.storage[k], setStorageSync: (k: string, v: any) => { rt.storage[k] = v; }, removeStorageSync: (k: string) => { delete rt.storage[k]; },
    getSetting: (o?: any) => o?.success?.({ subscriptionsSetting: rt.subSetting }), openSetting: (o?: any) => { rt.counts.openSetting++; o?.complete?.(); },
    requestSubscribeMessage: (o?: any) => { rt.counts.subscribe++; rt.lastSubscribedIds = [...(o?.tmplIds || [])]; o?.complete?.(); },
    showModal: (o?: any) => o?.success?.({ confirm: true, cancel: false }), requestPayment: (o?: any) => o?.success?.(),
    request: (o: any) => {
      rt.httpLog.push({ url: o.url, data: o.data });
      if (typeof o?.data?.action === "string" && !(REGISTERED_CLOUD_ACTIONS as readonly string[]).includes(o.data.action)) {
        o?.success?.({ statusCode: 404, data: { ok: false, code: "NOT_FOUND", message: `Unknown cloud action: ${o.data.action}` } });
        return;
      }
      o?.success?.({ data: { ok: true, data: { echoedAction: o.data?.action ?? "wxpay", echoed: o.data } } });
    },
    ...(opts.address ? { chooseAddress: (o?: any) => o?.success?.(opts.address) } : {}),
    cloud: {
      init: () => { rt.counts.cloudInit++; },
      uploadFile: async ({ cloudPath }: any) => ({ fileID: `cloud://mock-voice/${cloudPath}` }),
      callFunction: async ({ data }: any) => {
        rt.cloudCalls.push({ action: data.action, app: data.app, reviewerToken: data.reviewerToken, payload: data.payload });
        const ctx = { db: opts.db!, ports: opts.ports!, app: data.app, openid: rt.openid, adminJwtSecret: opts.secret ?? SECRET, bankCryptoSecret: opts.bankCryptoSecret, nowUtcMs: opts.now ?? 0 };
        return { result: opts.callFunction ? await opts.callFunction(data) : await dispatchCloudAction(ctx, data.action, data.payload) };
      },
    },
    ...opts.wx,
  };
  return rt;
}

test("Admin callAdmin integrates end-to-end with router JWT, Bearer auth, dual-CSV guard, config/tickets, reviewer CRUD, and non-JSON 502 errors", async () => {
  const db = new InMemoryDb(), ports = createMockExternalPorts(), now = 1_764_000_000_000;
  const origFetch = globalThis.fetch;
  let lastAuth = "";
  try {
    STATE.endpointUrl = "https://wxtz-cloudbase.example.com/wxtz-api";
    STATE.adminToken = "";
    globalThis.fetch = createRouterFetch(db, ports, SECRET, () => now, (i) => {
      lastAuth = String((i?.headers as Record<string, string> | undefined)?.Authorization ?? "");
    });
    await assert.rejects(() => callAdmin("admin.overview"), /FORBIDDEN/);
    const tok = signAdminJwt({ sub: "usr_admin_01", role: "admin", exp: now + 600_000 }, SECRET);
    STATE.adminToken = tok;
    assert.deepEqual(
      [(await callAdmin("admin.overview")).readyToShipCount, lastAuth, (await callAdmin("admin.previewDouyinCsv", { orderRows: [] })).valid],
      [0, `Bearer ${tok}`, false],
    );
    await assert.rejects(() => callAdmin("admin.commitDouyinCsv", { orderRows: [] }), /VALIDATION_ERROR/);
    const okPrev = await callAdmin("admin.previewDouyinCsv", { orderRows: [], confirmZeroRefundsToday: true });
    await callAdmin("admin.setConfig", { key: "finance", value: { monthlyRevenueTaxAlertFen: 8_000_000 } });
    assert.deepEqual(
      [okPrev.valid, okPrev.newOrderCount, (await callAdmin("admin.getConfig", { key: "finance" })).value.monthlyRevenueTaxAlertFen, await callAdmin("admin.listTickets", { status: "open" })],
      [true, 0, 8_000_000, []],
    );
    await db.insert(COLLECTIONS.USERS, {
      _id: asUserId("usr_w_api_set"), phone: "13600000188", roles: ["weaver"], tags: [], funnelStage: "approved", acceptingOrders: true, acceptsTrial: true, restDays: [], stockQuota: {}, weaverNo: "ZJ26188", realName: "林巧手",
      regionCode: "jzh", creditScore: 100, dailyCapacityMin: 240, speedFactor: 1, consecutiveTimeouts: 0, verifyLevel: "none", pool: "mp", createdAt: now, updatedAt: now,
    });
    const snap0 = await callAdmin("admin.getSettingsSnapshot");
    const upd = await callAdmin("admin.updateSettings", { finance: { legalEntityId: "ltd" }, doudian: { driver: "doudian_openapi", presaleCoolMin: 0 }, dispatch: { reviewSlaHours: 3 } });
    assert.deepEqual([snap0.doudian.driver, snap0.bagStickers.lowStockQueue.length, upd.snapshot.doudian.driver, upd.snapshot.dispatch.reviewSlaHours], ["ego_cdp", 1, "doudian_openapi", 3]);
    const dev = await callAdmin("admin.issueDeviceSession", { deviceLabel: "客服伴侣", deviceType: "chrome_ext" });
    const devList = await callAdmin("admin.listDeviceSessions");
    await callAdmin("admin.revokeDeviceSession", { deviceId: dev.deviceId });
    assert.deepEqual([dev.deviceType, devList.length, devList[0].active, "tokenHash" in devList[0], (await callAdmin("admin.listDeviceSessions"))[0].active], ["chrome_ext", 1, true, false, false]);
    const genBag = await callAdmin("admin.generateBagStickers", { weaverId: "usr_w_api_set", qty: 5 });
    const repBag = await callAdmin("admin.recordBagStickerReplenish", { weaverId: "usr_w_api_set", mode: "solo", qty: 30 });
    assert.deepEqual([genBag.createdCount, repBag.status, repBag.remainingCountAfter], [5, "sent", 35]);
    assert.match(genBag.csvContent, /^code,weaverNo,weaverId,batchId\nZJ26188-/);
    const createdRev = await callAdmin("admin.upsertReviewer", { username: "rev_admin_test", displayName: "测试审照员", password: "password123", status: "active" });
    const revList = await callAdmin("admin.listReviewers");
    assert.deepEqual([createdRev.username, "passwordHash" in createdRev, revList.length, revList[0].username], ["rev_admin_test", false, 1, "rev_admin_test"]);
    globalThis.fetch = (async () => ({ ok: false, status: 502, text: async () => "<html><body>502 Bad Gateway</body></html>" }) as Response) as typeof fetch;
    await assert.rejects(() => callAdmin("admin.overview"), /\[HTTP_502\].*非 JSON/);
  } finally {
    globalThis.fetch = origFetch;
    STATE.endpointUrl = "";
    STATE.adminToken = "";
    resetSensitiveAdminState();
  }
});

test("R17: mp-weaver & mp-buyer pages exist and enforce Lyric Pattern Companion, no-8s Reviewer lock, copy & emoji rules", async () => {
  const uxGuardUrl = pathToFileURL(path.join(ROOT, ".agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs")).href;
  const { FORBIDDEN_WEAVER_COPY, findWeaverCopyLeaks, findWeaverLogicContradictions, findWeaverMetricUnitLeaks } = (await import(uxGuardUrl)) as {
    FORBIDDEN_WEAVER_COPY: ReadonlyArray<{ term: string; replace: string }>;
    findWeaverCopyLeaks: (text: string) => ReadonlyArray<{ term: string; replace: string }>;
    findWeaverLogicContradictions: (text: string) => ReadonlyArray<{ id: string; match: string; message: string }>;
    findWeaverMetricUnitLeaks: (text: string) => string[];
  };
  const p = (...parts: string[]) => path.join(ROOT, ...parts), read = (rel: string) => fs.readFileSync(p(rel), "utf8");
  const assertPages = (dir: string, pages: string[]) => { for (const pg of pages) for (const ext of [".ts", ".wxml", ".wxss", ".json"]) assert.ok(fs.existsSync(p(dir, `${pg}${ext}`)), `Missing ${dir}/${pg}${ext}`); };
  const wApp = JSON.parse(read("packages/mp-weaver/app.json")), bApp = JSON.parse(read("packages/mp-buyer/app.json"));
  assert.deepEqual([wApp.pages.length, wApp.window?.backgroundColor, wApp.tabBar?.selectedColor, wApp.tabBar?.list?.length, wApp.tabBar?.list?.[3]?.text], [14, "#F5F6F8", "#293B63", 4, "我的"]);
  for (const rp of ["pages/about/index", "pages/reviewer-login/index", "pages/reviewer/index"]) assert.ok(wApp.pages.includes(rp));
  for (const t of wApp.tabBar?.list ?? []) assert.ok(t.iconPath && fs.existsSync(p("packages/mp-weaver", t.iconPath)) && t.selectedIconPath && fs.existsSync(p("packages/mp-weaver", t.selectedIconPath)));
  for (const g of ["front-ok.png", "front-bad.png", "side-ok.png", "side-bad.png"]) assert.ok(fs.existsSync(p("packages/mp-weaver/assets/guides", g)));
  assertPages("packages/mp-weaver", wApp.pages); assertPages("packages/mp-buyer", bApp.pages);
  for (const cfgRel of ["packages/mp-weaver/project.config.json", "packages/mp-buyer/project.config.json"]) {
    const cfg = JSON.parse(read(cfgRel)) as { packOptions?: { ignore?: Array<{ type?: string; value?: string }> } };
    const ignore = cfg.packOptions?.ignore ?? [];
    for (const [type, value] of [["folder", "__tests__"], ["folder", "typings"], ["file", "tsconfig.json"], ["file", "tsconfig.test.json"], ["file", "package.json"]] as const) {
      assert.ok(ignore.some((r) => r.type === type && r.value === value), `${cfgRel} packOptions.ignore must exclude ${type}:${value}`);
    }
  }
  assert.ok(FORBIDDEN_WEAVER_COPY.length >= 50, `Expected >=50 unified FORBIDDEN_WEAVER_COPY entries, found ${FORBIDDEN_WEAVER_COPY.length}`);
  assert.equal(findWeaverCopyLeaks("<button>点这里听一遍</button>").some(({ term }) => term === "听一遍"), true, "findWeaverCopyLeaks must catch voice-button copy 「听一遍」");
  const MP_SOURCE_EXTS = new Set([".ts", ".js", ".wxml", ".wxss", ".json"]);
  const MP_SKIP_DIRS = new Set(["node_modules", "dist", "typings", "__tests__", "__repro__"]);
  const MP_SKIP_FILES = new Set(["project.config.json", "project.private.config.json", "package.json", "tsconfig.json", "sitemap.json"]);
  const walkMpSourceFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!MP_SKIP_DIRS.has(ent.name)) out.push(...walkMpSourceFiles(full));
      } else if (ent.isFile() && MP_SOURCE_EXTS.has(path.extname(ent.name)) && !MP_SKIP_FILES.has(ent.name)) {
        out.push(full);
      }
    }
    return out;
  };
  const stripHoverMediaBlocks = (css: string): string => {
    let out = "", i = 0;
    while (i < css.length) {
      const m = css.slice(i).match(/^@media[^{]*hover:\s*hover[^{]*\{/i);
      if (m) {
        let depth = 1;
        i += m[0].length;
        while (i < css.length && depth > 0) {
          if (css[i] === "{") depth++;
          else if (css[i] === "}") depth--;
          i++;
        }
      } else {
        out += css[i++];
      }
    }
    return out;
  };
  const wFiles = walkMpSourceFiles(p("packages/mp-weaver"));
  const bFiles = walkMpSourceFiles(p("packages/mp-buyer"));
  assert.ok(wFiles.some((abs) => path.relative(ROOT, abs) === "packages/mp-weaver/utils/pageKit.ts"), "walkMpSourceFiles must cover packages/mp-weaver/utils/pageKit.ts");
  assert.ok(bFiles.some((abs) => path.relative(ROOT, abs) === "packages/mp-buyer/utils/version.ts"), "walkMpSourceFiles must cover packages/mp-buyer/utils/version.ts");
  const FORBIDDEN_GET_LOCATION_RE = /\bwx\s*\.\s*getLocation\b|\bwx\s*\[\s*["'`]getLocation["'`]\s*\]|["'`]getLocation["'`]/;
  const FORBIDDEN_EASE_IN_RE = /\bease-in\b(?!-out)/i;
  const FORBIDDEN_SCALE_ZERO_RE = /scale\(\s*0(?:\.0+)?\s*\)/i;
  const hasUnguardedHover = (css: string) => /:hover\b/.test(stripHoverMediaBlocks(css));
  assert.equal(FORBIDDEN_GET_LOCATION_RE.test('wx.getLocation({ type: "wgs84" })'), true);
  assert.equal(FORBIDDEN_GET_LOCATION_RE.test(stripMpComments("probe.ts", 'wx["get" + "Location"]({})')), true);
  assert.equal(FORBIDDEN_GET_LOCATION_RE.test(stripMpComments("probe.ts", 'const fn = "getLocation"; wx[fn]({})')), true);
  assert.equal(FORBIDDEN_GET_LOCATION_RE.test("wx.getFuzzyLocation({})"), false);
  assert.equal(findWeaverCopyLeaks(stripMpComments("probe.ts", 'const s = "\\u542c\\u4e00\\u904d";')).some(({ term }) => term === "听一遍"), true);
  assert.equal(findWeaverCopyLeaks(stripMpComments("probe.ts", 'const s = "听" + "一遍";')).some(({ term }) => term === "听一遍"), true);
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(stripMpComments("probe.ts", 'const e = "\\u{1F600}";')), true);
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(stripMpComments("probe.ts", 'const e = "\\uD83D\\uDE00";')), true);
  assert.equal(FORBIDDEN_EASE_IN_RE.test("transition: all 0.2s ease-in;"), true);
  assert.equal(FORBIDDEN_EASE_IN_RE.test("transition: all 0.2s ease-in-out;"), false);
  assert.equal(FORBIDDEN_EASE_IN_RE.test("transition: opacity 0.2s ease-out;"), false);
  assert.equal(FORBIDDEN_SCALE_ZERO_RE.test("transform: scale(0);"), true);
  assert.equal(FORBIDDEN_SCALE_ZERO_RE.test("transform: scale(0.0);"), true);
  assert.equal(FORBIDDEN_SCALE_ZERO_RE.test("transform: scale(0.96);"), false);
  assert.equal(hasUnguardedHover(".btn:hover { opacity: 0.8; }"), true);
  assert.equal(hasUnguardedHover("@media (hover: hover) { .btn:hover { opacity: 0.8; } }"), false);
  assert.equal(
    FORBIDDEN_GET_LOCATION_RE.test(stripMpComments("probe.ts", 'const u = "https://example.com"; wx.getLocation({ type: "wgs84" });')),
    true,
    "stripMpComments must preserve code after https:// URL literal on the same line",
  );
  assert.equal(
    FORBIDDEN_GET_LOCATION_RE.test(stripMpComments("probe.ts", '// wx.getLocation({ type: "wgs84" });\n/* wx.getLocation({ type: "wgs84" }); */')),
    false,
    "stripMpComments must still strip real line and block comments",
  );
  const cloudProbe = stripMpComments("probe.ts", 'const img = "cloud://bucket/a"; const label = "听一遍 😀";');
  assert.equal(findWeaverCopyLeaks(cloudProbe).some(({ term }) => term === "听一遍"), true);
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(cloudProbe), true);
  const concatContradiction = stripMpComments("probe.ts", 'const tip = "未绑卡" + "将直接打款到银行卡";');
  assert.equal(findWeaverLogicContradictions(concatContradiction).some((c) => c.id === "UNBOUND_CARD_DIRECT_PAYOUT"), true);
  const escapedContradiction = stripMpComments("probe.ts", 'const tip = "\\u672a\\u7ed1\\u5361\\u4f1a\\u81ea\\u52a8\\u6253\\u5230\\u5361";');
  assert.equal(findWeaverLogicContradictions(escapedContradiction).some((c) => c.id === "UNBOUND_CARD_DIRECT_PAYOUT"), true);
  for (const abs of wFiles) {
    const raw = stripMpComments(abs, fs.readFileSync(abs, "utf8")), rel = path.relative(ROOT, abs);
    assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(raw), false, `${rel} emoji`);
    assert.equal(FORBIDDEN_GET_LOCATION_RE.test(raw), false, `${rel} must not call wx.getLocation (use wx.chooseAddress or wx.getFuzzyLocation)`);
    for (const { term, replace } of FORBIDDEN_WEAVER_COPY) {
      assert.equal(raw.includes(term), false, `${rel} leaked forbidden copy 「${term}」 (replace with: ${replace}; single source: check-weaver-ux.mjs)`);
    }
    const contradictions = findWeaverLogicContradictions(raw);
    assert.deepEqual(
      contradictions,
      [],
      `${rel} leaked contradictory weaver copy: ${contradictions.map((c) => `${c.id}「${c.match}」(${c.message})`).join("; ")} (single source: check-weaver-ux.mjs)`,
    );
    if (rel.endsWith(".wxml")) {
      const metricLeaks = findWeaverMetricUnitLeaks(raw);
      assert.deepEqual(metricLeaks, [], `${rel} leaked English length unit(s): ${metricLeaks.join(", ")} (use 厘米/毫米)`);
    }
    if (rel.endsWith(".wxss")) {
      const cssNoComments = raw;
      assert.equal(FORBIDDEN_EASE_IN_RE.test(cssNoComments), false, `${rel} must not use ease-in timing`);
      assert.equal(FORBIDDEN_SCALE_ZERO_RE.test(cssNoComments), false, `${rel} must not use scale(0)`);
      assert.equal(hasUnguardedHover(cssNoComments), false, `${rel} must not use unguarded :hover outside @media (hover: hover)`);
    }
  }
  assert.match(read("packages/mp-weaver/app.wxss"), /prefers-reduced-motion/, "packages/mp-weaver/app.wxss must declare prefers-reduced-motion");
  const patTs = stripMpComments("packages/mp-weaver/pages/pattern/index.ts", read("packages/mp-weaver/pages/pattern/index.ts"));
  for (const re of [/setKeepScreenOn\(\{\s*keepScreenOn:\s*true\s*\}\)/, /vibrateShort\(\{\s*type:\s*"light"\s*\}\)/, /setVisualEffectOnCapture/]) assert.match(patTs, re);
  assert.doesNotMatch(patTs, /createInnerAudioContext|getBackgroundAudioManager/);
  assert.deepEqual([bApp.pages.length, bApp.tabBar?.list?.length, fs.existsSync(p("packages/mp-buyer/pages/deposit-cashier")), fs.existsSync(p("packages/mp-buyer/pages/volunteer"))], [3, 2, false, false]);
  assert.doesNotMatch(read("packages/mp-weaver/pages/reviewer/index.ts"), /countdownSec:\s*8|Math\.max\(8000,/);
  const FORBIDDEN_BUYER_COPY_RE = /公益|慈善|零抽佣/;
  assert.equal(FORBIDDEN_BUYER_COPY_RE.test("公益手工挂件"), true);
  assert.equal(FORBIDDEN_BUYER_COPY_RE.test("慈善义卖"), true);
  assert.equal(FORBIDDEN_BUYER_COPY_RE.test("零抽佣直购"), true);
  assert.equal(FORBIDDEN_BUYER_COPY_RE.test(stripMpComments("probe.ts", 'const img = "cloud://bucket/a"; const label = "公益手工";')), true);
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(stripMpComments("probe.ts", 'const img = "cloud://bucket/a"; const badge = "🎉";')), true);
  for (const abs of bFiles) {
    const raw = stripMpComments(abs, fs.readFileSync(abs, "utf8"));
    assert.equal(FORBIDDEN_BUYER_COPY_RE.test(raw), false, `${path.relative(ROOT, abs)} must not contain forbidden buyer copy (公益/慈善/零抽佣)`);
  }
  const adminViewSources = [
    "packages/admin/src/f3b3Views.js",
    ...fs.readdirSync(p("packages/admin/src/views")).filter((f) => f.endsWith(".js")).sort().map((f) => `packages/admin/src/views/${f}`),
  ];
  for (const rel of ["packages/admin/index.html", ...adminViewSources]) assert.doesNotMatch(read(rel), /零抽佣/);
  assert.doesNotMatch(read("packages/mp-weaver/pages/funnel/index.wxml"), /零抽佣|首期面向【江浙沪/);
  assert.match(read("packages/admin/src/f3b3Core.js"), /yarnWeekKey:\s*"2026W48"/);
  assert.match(adminViewSources.map((rel) => read(rel)).join("\n"), /id="yarnWeekKey"/);
  for (const f of ["console.js", "f3b3Core.js", "f3b3Views.js"]) assert.ok(fs.existsSync(p("packages/admin/src", f)));
});

test("R18: Mini-Program pages execute end-to-end against router (catalog sellability, order auto-address, zero-deposit contract signing, integer skein pre-save & partial claim)", async () => {
  const db = new InMemoryDb(), ports = createMockExternalPorts(), now = Date.UTC(2026, 10, 24, 5, 0, 0);
  await db.insert(COLLECTIONS.YARN_CATALOG, {
    _id: asYarnCode("YARN-WHITE-01"), name: "奶白4股棉", brand: "江南线厂", itemType: "yarn", isBase12: true,
    isMaterialPack: false, unitWeightG: 50, unitCostFen: asFen(400), supplierId: "SUP_JZH_01", supplierSkuCode: "JZH-4P-001", status: "active",
  });
  await db.insert(COLLECTIONS.STYLES, {
    _id: asSkuCode("TZ-SASA-01"), name: "天真宝宝·sasa", riskClass: "core", standardMin: 90, patternId: asPatternId("pat_1"),
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }], wasteRateBp: 1000, extraAccessoryCostFen: ZERO_FEN, materialCostFen: asFen(176),
    yarnPoolAccrualFen: asFen(300), craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300), ownerType: "platform", qcOwner: "reviewer_or_admin",
    royaltyFen: ZERO_FEN, creatorQcFeeFen: ZERO_FEN, trafficCommissionBp: 0, requiresEnrollment: false, status: "active",
  });
  await db.insert(COLLECTIONS.PRODUCTS, {
    _id: asProductId("prod_ready_1"), skuCode: asSkuCode("TZ-SASA-01"), saleType: "ready_stock", title: "现货·天真宝宝", coverFileIds: ["c1"],
    detailFileIds: ["d1"], priceFen: asFen(5800), buyerShipFeeFen: ZERO_FEN, etaText: "48h发", sortOrder: 1, isOnSale: true, updatedAt: now,
  });
  const wId = await loginUser(db, ports, "mp-weaver", "oid_w_r18", "13618181818", now, { weaverNo: "WV-R18", pool: "mp", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300 });
  await db.insert(COLLECTIONS.WEAVER_STOCK, {
    _id: weaverStockId(wId, "TZ-SASA-01"), weaverId: wId, skuCode: asSkuCode("TZ-SASA-01"), availableQty: 2, reservedQty: 0,
    reservations: [], items: [{ sourceType: "cancelled_order", createdAt: now }, { sourceType: "cancelled_order", createdAt: now }], oldestCreatedAt: now, version: 1, updatedAt: now,
  });
  const accrue = (i: number) => accrueSettledPackage(db, {
    packageId: `pkg_r18_skein_${i}`, weaverId: wId, craftFeeFen: asFen(2800),
    weaverShipShareFen: asFen(300), yarnPoolAccrualFen: DEFAULT_SKEIN_REDEEM_UNIT_FEN, nowUtcMs: now + i - 1,
  });
  await accrue(1);
  await loginUser(db, ports, "mp-buyer", "oid_b_r18", "13918181818", now);
  const rt = createMockMpRuntime({
    db, ports, now, openid: "oid_b_r18", bankCryptoSecret: "wxtz-r18-bank-card-encryption-key-32b",
    address: { userName: "陈真实", telNumber: "13918181818", provinceName: "浙江省", cityName: "杭州市", countyName: "西湖区", detailInfo: "文三路 88 号 2 栋" },
  });
  const mall = await rt.loadB("mall");
  await mall.loadCatalog();
  assert.deepEqual([mall.data.products.length, mall.data.products[0].availableUnits], [1, 2]);
  mall.onBuyProduct(wxEvt({ id: "prod_ready_1", sellable: true }));
  assert.deepEqual([rt.navLog.at(-1), rt.globalData.pendingCheckoutProductId], [{ fn: "switchTab", url: "/pages/order/index" }, "prod_ready_1"]);
  const ord = await rt.loadB("order"); ord.onShow(); await ord.onPayOrder();
  assert.ok(ord.data.productId === "prod_ready_1" && ord.data.currentOrderId.startsWith("ord_") && ord.data.orderStatus === "paid_waiting_dispatch");
  const candId = await loginUser(db, ports, "mp-weaver", "oid_w_cand_r18", "13619191919", now);
  await db.insert(COLLECTIONS.RECRUIT_FUNNEL, {
    _id: asRecruitFunnelId(`funnel_${candId}`), userId: candId, stage: "pending_contract", regionCheckPassed: true, ageConfirmed: true,
    quizAttempts: 1, portfolioAttempts: 1, trialAttempts: 1, sampleAttempts: 1, sampleInspectResult: "pass", depositStatus: "abolished", version: 3, updatedAt: now,
  });
  rt.openid = "oid_w_cand_r18";
  const fp = await rt.loadW("funnel", { funnelStage: "pending_contract" }); await fp.onSignContract();
  assert.equal(fp.data.funnelStage, "approved");
  rt.openid = "oid_w_r18";
  const wb = await rt.loadW("workbench"), yp = await rt.loadW("yarn");
  await wb.refreshDashboard(); await yp.loadYarnState();
  assert.deepEqual([wb.data.redeemableSkeins, yp.data.redeemableSkeins], [1, 1]);
  yp.onAdjustClaimQty(wxEvt({ idx: 0, delta: 1 })); await yp.onSubmitWeeklyClaim(); assert.equal(yp.data.colorList[0]?.claimQty, 1);
  for (let k = 2; k <= 6; k++) await accrue(k);
  await yp.loadYarnState(); assert.equal(yp.data.redeemableSkeins, 6);
  yp.onAdjustClaimQty(wxEvt({ idx: 0, delta: 2 })); assert.deepEqual([yp.data.progressPct, yp.data.readyToShip], [100, true]);
  await yp.onSubmitWeeklyClaim(); assert.equal(yp.data.redeemableSkeins, 3);
  await wb.onPickPauseDays(wxEvt({ days: 3 })); assert.equal(wb.data.acceptingOrders, false);
  await wb.onResumeAccepting(); assert.equal(wb.data.acceptingOrders, true);
  const addr = await rt.loadW("address"); await addr.onSaveAddress(); assert.ok(addr.data.inlineError.length > 0);
  for (const [f, v] of [["contactName", "林阿姨"], ["contactPhone", "13618181818"], ["detail", "南湖大道 188 号"]]) addr.onFieldInput(wxEvt({ field: f }, v));
  await addr.onSaveAddress(); await wb.refreshDashboard();
  assert.ok(addr.data.inlineError === "" && addr.data.addressId.length > 0 && /林阿姨/.test(wb.data.defaultAddrSummary));
  const tkt = await rt.loadW("tickets"); await tkt.onSubmitTicket(); assert.ok(tkt.data.inlineError.length > 0);
  tkt.onPickType(wxEvt({ val: "pattern_help" })); tkt.onContentInput({ detail: { value: "第 3 圈针数需要确认" } }); await tkt.onSubmitTicket();
  assert.deepEqual([tkt.data.inlineError, tkt.data.tickets.length, tkt.data.tickets[0].content], ["", 1, "第 3 圈针数需要确认"]);
  const bank = await rt.loadW("bank-card"); await bank.onSaveBankCard(); assert.ok(bank.data.inlineError.length > 0);
  bank.onFieldInput(wxEvt({ field: "realName" }, "林阿姨")); bank.onFieldInput(wxEvt({ field: "bankCardNo" }, "6214830012345678"));
  await bank.onSaveBankCard();
  const inc = await rt.loadW("income"), wk = await rt.loadW("work"), od = await rt.loadW("offer-detail");
  await inc.loadIncome(); await wk.loadWork(); od.onToggleGuarantee();
  assert.deepEqual([bank.data.bankName, bank.data.inlineError, inc.data.hasBankCard, inc.data.bankName, inc.data.payableYuan, wk.data.acceptingOrders, od.data.showGuarantee],
    ["招商银行", "", true, "招商银行", "168.00", true, true]);
});

test("Local-dev HTTP transport in mp-weaver and mp-buyer routes via wx.request and simulates wxpay cleanly", async () => {
  const { callWeaverCloud } = await importMpModule("../../../mp-weaver/utils/cloud.ts");
  const { callBuyerCloud, requestBuyerPayment } = await importMpModule("../../../mp-buyer/utils/cloud.ts");
  const rt = createMockMpRuntime({ globalData: { localDev: { enabled: true, apiUrl: "http://127.0.0.1:3880/wxtz-api", devOrigin: "http://127.0.0.1:3880", openid: "oid_local_test" } } });
  const r1 = await callWeaverCloud("weaver.dashboard", {}) as unknown as { echoedAction?: string }, r2 = await callBuyerCloud("buyer.listCatalog", {}) as unknown as { echoedAction?: string };
  let paid = false;
  await requestBuyerPayment({ orderId: "ord_local_test_1", onPaid: () => { paid = true; } });
  assert.deepEqual([r1.echoedAction, rt.httpLog[0]?.url, rt.httpLog[0]?.data.app, rt.httpLog[0]?.data.openid, r2.echoedAction, rt.httpLog[1]?.data.app, paid, rt.httpLog[2]?.url, rt.httpLog[2]?.data.orderId],
    ["weaver.dashboard", "http://127.0.0.1:3880/wxtz-api", "mp-weaver", "oid_local_test", "buyer.listCatalog", "mp-buyer", true, "http://127.0.0.1:3880/__dev/simulate-wxpay", "ord_local_test_1"]);
});

test("#15, #16 & #17: MiniProgram apps gate localDev by envVersion, reject empty address checkout, and prevent double-tap duplicate orders", async () => {
  const rt = createMockMpRuntime({ envVersion: "release" }), bApp = await rt.loadApp("../../../mp-buyer/app.ts"), wApp = await rt.loadApp("../../../mp-weaver/app.ts");
  assert.deepEqual([bApp.globalData.localDev.enabled, wApp.globalData.localDev.enabled], [false, false]);
  bApp.onLaunch({}); wApp.onLaunch(); assert.deepEqual([bApp.globalData.localDev.enabled, wApp.globalData.localDev.enabled, rt.counts.cloudInit], [false, false, 2]);
  rt.envVersion = "develop"; bApp.onLaunch({}); wApp.onLaunch(); assert.deepEqual([bApp.globalData.localDev.enabled, wApp.globalData.localDev.enabled], [true, true]);
  let calls = 0, release!: () => void;
  const rt2 = createMockMpRuntime({
    wx: { requestPayment: noop },
    callFunction: async (d) => d.action === "auth.login" ? { ok: true, data: { user: { _id: "usr_b_dt" } } }
      : d.action === "buyer.createOrder" ? (calls++, await new Promise<void>((r) => { release = r; }), { ok: true, data: { order: { _id: "ord_dt_1" }, prepay: {} } }) : { ok: true, data: {} },
  });
  await (await rt2.loadB("order", { productId: "prod_1" })).onPayOrder(); assert.equal(calls, 0);
  const dt = await rt2.loadB("order", { productId: "prod_1", receiverAddrId: "addr_real_1" }), p1 = dt.onPayOrder(), p2 = dt.onPayOrder();
  await tick(); assert.equal(calls, 1); release(); await Promise.all([p1, p2]); assert.equal(dt.data.submitting, false);
});

test("mp-weaver deduplicates subscribe prompts, reuses address/phone/name across pages, and runs v3 onboarding cleanly", async () => {
  const { accumulateWeaverSubscribeQuota, refreshWeaverSubscribeState } = await importMpModule("../../../mp-weaver/utils/cloud.ts");
  const rt = createMockMpRuntime({
    globalData: { subscribeTemplates: { dispatchOffer: "TPL_OFFER", reviewResult: "TPL_REVIEW", yarnDispatched: "TPL_YARN" } },
    callFunction: async ({ action }) => action === "weaver.dashboard" ? { ok: true, data: {
      user: { _id: "usr_w_perm", phone: "13805738821", funnelStage: "pending_contract", acceptingOrders: true },
      funnel: { stage: "pending_contract" }, account: { payableBalanceFen: 8600 }, packages: [],
      defaultAddress: { _id: "addr_reused_1", contactName: "张桂芬", contactPhone: "13805738821", province: "浙江省", city: "嘉兴市", district: "桐乡市", detail: "乌镇镇植材路 12 幢" },
    } } : action === "weaver.signContract" ? { ok: true, data: { funnelStage: "approved" } } : { ok: true, data: {} },
  });
  const resetSub = async (s: { mainSwitch?: boolean; itemSettings?: Record<string, string> }) => {
    rt.subSetting = s; rt.counts.subscribe = 0; rt.counts.openSetting = 0; await refreshWeaverSubscribeState();
  };
  await resetSub({ mainSwitch: true, itemSettings: {} });
  assert.equal(await accumulateWeaverSubscribeQuota(), true);
  delete rt.globalData._lastSubscribePromptAt;
  assert.deepEqual([await accumulateWeaverSubscribeQuota(), await accumulateWeaverSubscribeQuota({ force: true }), rt.counts.subscribe], [false, true, 2]);
  await resetSub({ mainSwitch: true, itemSettings: { TPL_OFFER: "accept", TPL_REVIEW: "accept", TPL_YARN: "accept" } });
  assert.deepEqual([await accumulateWeaverSubscribeQuota(), await accumulateWeaverSubscribeQuota(), rt.counts.subscribe], [true, true, 2]);
  await resetSub({ mainSwitch: true, itemSettings: { TPL_OFFER: "accept", TPL_REVIEW: "accept", TPL_YARN: "reject" } });
  assert.deepEqual([await accumulateWeaverSubscribeQuota(), rt.lastSubscribedIds, await accumulateWeaverSubscribeQuota(), rt.counts.subscribe], [true, ["TPL_OFFER", "TPL_REVIEW"], true, 2]);
  await resetSub({ mainSwitch: false, itemSettings: {} });
  assert.deepEqual([await accumulateWeaverSubscribeQuota(), rt.counts.subscribe, rt.counts.openSetting, await accumulateWeaverSubscribeQuota({ force: true }), rt.counts.openSetting], [false, 0, 0, false, 1]);
  delete rt.storage["wxtz_weaver_last_sub_prompt_at"]; rt.globalData._lastSubscribePromptAt = 0;
  await resetSub({ mainSwitch: true, itemSettings: {} });
  await (await rt.loadW("workbench")).onRespondOffer(wxEvt({ id: "pkg_1", decision: "decline" }));
  assert.equal(rt.counts.subscribe, 0);
  const fn = await rt.loadW("funnel"); await fn.syncStage();
  assert.deepEqual([fn.data.funnelStage, fn.data.onboardStep, fn.data.hasSavedAddress], ["pending_contract", "contract", true]);
  await fn.onTapSignContract(); assert.match(fn.data.inlineError, /勾选同意/); assert.equal(fn.data.funnelStage, "pending_contract");
  fn.onToggleContractAgree(); await fn.onTapSignContract();
  assert.deepEqual([fn.data.funnelStage, rt.counts.subscribe], ["approved", 1]);
  const bc = await rt.loadW("bank-card"); await bc.loadBankContext();
  assert.deepEqual([bc.data.realName, bc.data.payableFen, bc.data.payableYuan], ["张桂芬", 8600, "86.00"]);
});

test("Full mp-weaver funnel closure: signup -> trial 2 photos -> Kuaidi100 cOrder sample pickup (saves address) -> 1-screen contract -> approved", async () => {
  const db = new InMemoryDb(), ports = createMockExternalPorts(), now = Date.UTC(2026, 10, 30, 13, 0, 0);
  const adminToken = signAdminJwt({ sub: "usr_admin_closure", role: "admin", exp: now + 600_000 }, SECRET);
  const act = (ctx: Record<string, any>, action: string, payload: Record<string, unknown> = {}) =>
    dispatchCloudAction({ db, ports, adminJwtSecret: SECRET, nowUtcMs: now, ...ctx }, action, payload);
  const wId = await loginUser(db, ports, "mp-weaver", "oid_w_loop_1", "13805738821", now);
  const rt = createMockMpRuntime({
    db, ports, now, openid: "oid_w_loop_1", globalData: { subscribeTemplates: { dispatchOffer: "T1" } },
    address: { userName: "张桂芬", telNumber: "13805738821", provinceName: "浙江省", cityName: "嘉兴市", countyName: "桐乡市", detailInfo: "乌镇镇植材路 12 幢" },
  });
  const adm = (action: string, payload: Record<string, unknown>) => act({ adminToken }, action, payload);
  const fp = await rt.loadW("funnel");
  fp.setData({ province: "浙江省", city: "嘉兴市", portfolioPhotoFileIds: ["f1", "f2", "f3"] });
  await fp.onSubmitStep1(); assert.deepEqual([fp.data.funnelStage, fp.data.portfolioSubmitted], ["apply_entry", true]);
  await adm("admin.funnelPassPortfolio", { userId: wId, examSampleCode: "EXAM-MUSHROOM-01" });
  await fp.syncStage(); assert.deepEqual([fp.data.funnelStage, fp.data.portfolioApproved], ["apply_entry", true]);
  await fp.onUnlockExamSample(); assert.deepEqual([fp.data.funnelStage, fp.data.trialSubmitted], ["trial_make", false]);
  fp.setData({ trialFrontPhoto: "trial_front_1", trialSidePhoto: "trial_side_1" });
  await fp.onSubmitTrialPhotos(); assert.equal(fp.data.trialSubmitted, true);
  await adm("admin.funnelPassTrialPhotos", { userId: wId });
  await fp.syncStage(); assert.deepEqual([fp.data.funnelStage, fp.data.sampleShippedAt], ["sample_inspect", 0]);
  await fp.onChooseWeChatAddressForSample(); await fp.onSubmitSamplePickup();
  const lastP = ports.logs.pickups.at(-1) as any;
  assert.ok(fp.data.sampleShippedAt > 0);
  assert.deepEqual([fp.data.sampleShippingMode, fp.data.samplePickupCode, lastP?.billingMode, lastP?.sender?.detail], ["auto_pickup", "2241", "sender_cod", "乌镇镇植材路 12 幢"]);
  await adm("admin.funnelSampleInspect", { userId: wId, trackingNo: "ZT100001", passed: true, shippingModeConfirmed: "auto_pickup" });
  await fp.syncStage(); assert.equal(fp.data.funnelStage, "wait_capacity");
  await adm("admin.funnelReleaseWaitCapacity", { userId: wId });
  await fp.syncStage(); assert.deepEqual([fp.data.funnelStage, fp.data.startedWithoutAddress, fp.data.onboardStep, fp.data.hasSavedAddress], ["pending_contract", false, "contract", true]);
  fp.onToggleContractAgree(); await fp.onTapSignContract(); assert.equal(fp.data.funnelStage, "approved");
  const self = (a: string, p: Record<string, unknown> = {}) => act({ app: "mp-weaver", openid: "oid_w_self_1" }, a, p);
  const selfId = await loginUser(db, ports, "mp-weaver", "oid_w_self_1", "13805739999", now);
  await self("weaver.funnelStep1", { province: "浙江省", city: "嘉兴市", ageConfirmed: true, quizCorrectCount: 8, portfolioPhotoFileIds: ["a", "b", "c"] });
  await adm("admin.funnelPassPortfolio", { userId: selfId }); await self("weaver.unlockExamSample"); await adm("admin.funnelPassTrialPhotos", { userId: selfId });
  const ship = (await self("weaver.scheduleSampleShipment", { mode: "self_dropoff", trackingNo: "ZT8899001122" })) as any;
  await adm("admin.funnelSampleInspect", { userId: selfId, trackingNo: "ZT8899001122", passed: true, shippingModeConfirmed: "self_dropoff" });
  await adm("admin.funnelReleaseWaitCapacity", { userId: selfId });
  const dash = (await self("weaver.dashboard")) as any;
  assert.deepEqual([ship.ok, ship.data.funnel.sampleShippingMode, dash.data.funnel.stage, dash.data.defaultAddress], [true, "self_dropoff", "pending_contract", null]);
});

test("W-03 Reviewer flow in mp-weaver: 5-tap entry, login session save, ~2s dwell & reject-tag guard, and exit modal cleanup", async () => {
  const { getReviewerSession, callReviewerCloud } = await importMpModule("../../../mp-weaver/utils/cloud.ts");
  const meta = { _id: "rev_acc_01", username: "rev_01", displayName: "林审核" }, hist: any[] = [];
  let queue = [{
    _id: "rev_w03_1", scene: "shipment_qc", targetId: "pkg_w03_1", skuCode: "TZ-SASA-01", skuName: "天真宝宝·奶油小熊",
    customEmbroideryText: "SY", photoSlots: { frontOnScaleCard: "cloud://front_1.jpg", sidePlumpness: "cloud://side_1.jpg" },
    photoFileIds: ["cloud://front_1.jpg", "cloud://side_1.jpg"], status: "pending", createdAt: 1_764_000_000_000, slaDeadlineAt: 1_764_007_200_000,
  }];
  const TOK = "rev_tok_w03_secret", stats = () => ({ pendingCount: queue.length, todayDone: 2 + hist.length, totalDone: 15 + hist.length, exquisiteCount: 5, passCount: 8, rejectCount: 2 + hist.length });
  const rt = createMockMpRuntime({
    callFunction: async ({ action, payload }) => {
      if (action === "reviewer.login") {
        const reviewer = { ...meta, username: payload.username, todayCount: 2, totalCount: 15, exquisiteCount: 5, passCount: 8, rejectCount: 2 };
        return { ok: true, data: { token: TOK, expiresAt: Date.now() + 3600_000, reviewer } };
      }
      if (action === "reviewer.listPending") return { ok: true, data: { reviewer: meta, stats: stats(), pendingReviews: queue } };
      if (action === "reviewer.getCard") return { ok: true, data: queue.find((r) => r._id === payload.reviewId) || null };
      if (action === "reviewer.decide") {
        queue = queue.filter((r) => r._id !== payload.reviewId);
        hist.unshift({
          _id: "dec_w03_1", reviewId: payload.reviewId, reviewerId: "rev_acc_01", reviewerName: "林审核",
          skuCode: "TZ-SASA-01", verdict: payload.verdict, partTags: payload.partTags || [], dwellMs: payload.dwellMs, createdAt: 1_764_000_500_000,
        });
        return { ok: true, data: { reviewStatus: "rejected", verdict: payload.verdict, decisionId: "dec_w03_1" } };
      }
      return action === "reviewer.listHistory" ? { ok: true, data: { reviewer: meta, stats: stats(), decisions: hist } } : { ok: true, data: {} };
    },
  });
  const about = await rt.loadW("about"), fp = await rt.loadW("funnel"), lp = await rt.loadW("reviewer-login");
  const hints: string[] = [];
  about.onShow(); for (let i = 0; i < 5; i++) { about.onTapVersionFooter(); hints.push(about.data.tapHint); }
  assert.ok(hints[0] === "" && hints[1] === "" && /再点 2 次/.test(hints[2]!) && /再点 1 次/.test(hints[3]!) && hints[4] === "");
  assert.deepEqual(rt.navLog.at(-1), { fn: "navigateTo", url: "/pages/reviewer-login/index" });
  for (let i = 0; i < 5; i++) fp.onTapVersionFooter();
  assert.deepEqual(rt.navLog.at(-1), { fn: "navigateTo", url: "/pages/reviewer-login/index" });
  await lp.onSubmitLogin(); assert.ok(lp.data.inlineError.length > 0 && rt.cloudCalls.length === 0);
  lp.onFieldInput(wxEvt({ field: "username" }, "rev_01")); lp.onFieldInput(wxEvt({ field: "password" }, "pass1234")); await lp.onSubmitLogin();
  assert.deepEqual([lp.data.inlineError, getReviewerSession()?.token, rt.storage["wxtz_reviewer_session"]?.reviewer?.displayName, rt.navLog.at(-1)],
    ["", "rev_tok_w03_secret", "林审核", { fn: "redirectTo", url: "/pages/reviewer/index" }]);
  rt.globalData.localDev = { enabled: true, apiUrl: "http://127.0.0.1:3880/wxtz-api", openid: "oid_rev_test" };
  await callReviewerCloud("reviewer.listPending", {}); delete rt.globalData.localDev;
  assert.deepEqual([rt.httpLog[0]?.data.reviewerToken, rt.httpLog[0]?.data.payload?.reviewerToken], ["rev_tok_w03_secret", "rev_tok_w03_secret"]);
  const rp = await rt.loadW("reviewer"); rp.onShow(); await tick();
  const listCall = rt.cloudCalls.find((c) => c.action === "reviewer.listPending");
  assert.deepEqual([rp.data.pendingReviews.length, listCall?.app, listCall?.reviewerToken, listCall?.payload?.reviewerToken], [1, "mp-weaver", "rev_tok_w03_secret", "rev_tok_w03_secret"]);
  await rp.onOpenCard(wxEvt({ id: "rev_w03_1" })); assert.deepEqual([rp.data.activeCard?._id, rp.data.minDwellReady], ["rev_w03_1", false]);
  await rp.onSubmitVerdict(wxEvt({ verdict: "pass" }));
  assert.ok(rt.cloudCalls.filter((c) => c.action === "reviewer.decide").length === 0 && rt.toastLog.includes("请先看清正侧两张成品图"));
  rp.onOpenRejectPanel(); await rp.onConfirmReject(); assert.match(rp.data.inlineError, /至少选择 1 个/);
  rp.setData({ cardOpenedAt: Date.now() - 2500, minDwellReady: true }); rp.onTogglePartTag(wxEvt({ tag: "瘪塌露棉" })); await rp.onConfirmReject();
  const dc = rt.cloudCalls.find((c) => c.action === "reviewer.decide");
  assert.ok(dc && dc.payload.dwellMs >= 2000);
  assert.deepEqual([dc.reviewerToken, dc.payload.reviewerToken, dc.payload.verdict, dc.payload.partTags, rp.data.pendingReviews.length, rp.data.activeCard],
    ["rev_tok_w03_secret", "rev_tok_w03_secret", "reject", ["瘪塌露棉"], 0, null]);
  rp.onSwitchTab(wxEvt({ tab: "history" })); await tick(); assert.deepEqual([rp.data.decisions.length, rp.data.decisions[0].verdictText], [1, "需返工"]);
  rp.onExitReviewer(); assert.deepEqual([getReviewerSession(), rt.storage["wxtz_reviewer_session"], rt.navLog.at(-1)], [null, undefined, { fn: "switchTab", url: "/pages/income/index" }]);
  rt.failSwitchTab = true; rp.onExitReviewer(); assert.deepEqual(rt.navLog.at(-1), { fn: "reLaunch", url: "/pages/funnel/index" });
  rp.onUnload();
});

test("Admin scripts syntax-check cleanly and preview-html.mjs enforces traversal, HEAD/ETag/304, and 413 limits", async () => {
  const viewFiles = fs.readdirSync(path.join(ROOT, "packages/admin/src/views")).filter((f) => f.endsWith(".js")).sort().map((f) => `packages/admin/src/views/${f}`);
  const ctrlFiles = fs.readdirSync(path.join(ROOT, "packages/admin/src/controllers")).filter((f) => f.endsWith(".js")).sort().map((f) => `packages/admin/src/controllers/${f}`);
  for (const rel of ["packages/admin/src/console.js", "packages/admin/src/f3b3Core.js", "packages/admin/src/f3b3Views.js", "packages/admin/src/sharedDoudianCsvParse.js", ...viewFiles, ...ctrlFiles]) {
    execFileSync(process.execPath, ["--check", path.join(ROOT, rel)], { stdio: "pipe" });
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, rel), "utf8"), /document\.querySelector\(`input\[data-/);
  }
  const html = fs.readFileSync(path.join(ROOT, "packages/admin/index.html"), "utf8");
  const views = ["packages/admin/src/f3b3Views.js", ...viewFiles].map((rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")).join("\n");
  const htmlIds = (
    "appRoot btnReconnectHelper lightbox coolingModal confirmModal spotlightModal authModal safeStockModal "
    + "offlineShipModal settlementModal reviewerModal videoPickerModal weaverDrawerModal yarnModal phonePreviewModal toast"
  ).split(" ");
  const viewIds = (
    "btnIssueDevice btnSaveAllCfg btnGenBagStickers btnSaveEntityCfg btnSaveLegalCfg authorizedDevicesList "
    + "bagLowStockList btnHelperStatus btnOpenAuth dispatchCard btnProdPubMini btnProdPubAll btnCsSend yarnWeekKey btnExportBankPayout"
  ).split(" ");
  for (const id of htmlIds) assert.match(html, new RegExp(`id="${id}"`), `index.html missing #${id}`);
  for (const id of viewIds) assert.match(views, new RegExp(`id="${id}"`), `f3b3Views.js missing #${id}`);
  const { handleHtmlPreviewRequest, collectLanIps, readRequestBody } = await import("../../../../scripts/preview-html.mjs");
  const lan = collectLanIps(); assert.ok(Array.isArray(lan.wifi) && Array.isArray(lan.vpn));
  const reqPrev = (method: string, url: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: Record<string, string>; body: string }>((resolve) => {
    const req = Object.assign(new EventEmitter(), { method, url, headers, resume: noop }) as any, outH: Record<string, string> = {}, parts: Buffer[] = [];
    let status = 200; const push = (c: any) => parts.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
    const res = Object.assign(new EventEmitter(), {
      headersSent: false, write: (c: any) => (push(c), true),
      writeHead(code: number, h: Record<string, string> = {}) { status = code; res.headersSent = true; for (const [k, v] of Object.entries(h)) outH[k.toLowerCase()] = String(v); },
      end: (c?: any) => { if (c !== undefined) push(c); resolve({ status, headers: outH, body: Buffer.concat(parts).toString("utf8") }); },
    }) as any;
    if (!handleHtmlPreviewRequest(req, res, { repoRoot: ROOT, port: 3890, indexPaths: ["/", "/preview"] })) return resolve({ status: 404, headers: {}, body: "" });
  });
  const ok1 = await reqPrev("HEAD", "/design/weaver-workbench-v10.html");
  assert.ok(ok1.status === 200 && ok1.headers.etag?.startsWith('W/"') && Number(ok1.headers["content-length"]) > 0);
  const statuses = await Promise.all([
    reqPrev("GET", "/design/../../package.json"), reqPrev("GET", "/design"),
    reqPrev("GET", "/design/weaver-workbench-v10.html", { "if-none-match": ok1.headers.etag! }),
    reqPrev("GET", "/issues"),
    reqPrev("POST", "/api/issues-notes"),
  ]);
  assert.deepEqual(statuses.map((r) => r.status), [404, 404, 304, 404, 404]);
  const bigReq = Object.assign(new EventEmitter(), { resume: noop }) as any;
  const bigPromise = readRequestBody(bigReq, 65_536);
  bigReq.emit("data", Buffer.alloc(70_000, 0x41));
  await assert.rejects(() => bigPromise, (err: any) => err?.status === 413);
});

test("mp-weaver submit & work pages show Douyin pickup ETA, courier dial, auto-reship, and early-refund choice E2E", async () => {
  const db = new InMemoryDb(), ports = createMockExternalPorts(), now = Date.UTC(2026, 10, 24, 9, 30, 0), dialed: string[] = [];
  const wId = await loginUser(db, ports, "mp-weaver", "oid_w_eta", "13800001122", now, {
    funnelStage: "approved", weaverNo: "ZJ26999", acceptingOrders: true, activeOrderLimit: 3, shippingMode: "auto_pickup", creditLevel: "normal",
  });
  await db.insert(COLLECTIONS.BAG_STICKERS, { _id: bagStickerId("BAG-ETA-001"), code: "BAG-ETA-001", weaverId: wId, batchId: asBagStickerBatchId("batch_eta"), status: "unused", version: 1 });
  const item = mkItem("SKU-ETA", "小橘猫挂件", 2500);
  await db.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_eta_1"), channel: "douyin_online", skuCode: asSkuCode("SKU-ETA"), qty: 1, totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "paid", createdAt: now, updatedAt: now });
  await db.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_refund_early"), channel: "douyin_online", skuCode: asSkuCode("SKU-ETA"), qty: 1, totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "paid", createdAt: now, updatedAt: now });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_eta_1", now, { orderIds: [asOrderId("ord_eta_1")], assignedWeaverId: wId, itemsSnapshot: item, buyerProvince: "浙江省", buyerCity: "杭州市" }));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_refund_early", now, {
    orderIds: [asOrderId("ord_refund_early")], status: "making", queueSeq: 1, assignedWeaverId: wId, earlyRefundPendingAt: now - 60_000, itemsSnapshot: item, acceptedAt: now - 600_000, updatedAt: now - 600_000,
  }));
  const rt = createMockMpRuntime({ db, ports, now, openid: "oid_w_eta", wx: { makePhoneCall: (o?: { phoneNumber?: string }) => { if (o?.phoneNumber) dialed.push(o.phoneNumber); } } });
  const sub = await rt.loadW("submit");
  sub.onLoad({ packageId: "pkg_eta_1", status: "awaiting_seal", channel: "douyin_online" }); await tick();
  assert.ok(sub.data.douyinSealEtaText.length > 0 && sub.data.step === "seal");
  sub.setData({ bagStickerCode: "BAG-ETA-001", sealedPhotoFileId: "cloud://seal-eta-1.jpg" }); await sub.onNextToShip();
  assert.ok(sub.data.inlineError === "" && sub.data.step === "douyin_wait" && /明天上午/.test(sub.data.expectedPickupText));
  const shipUpd = await atomicSpecValidatedTransition(
    db,
    COLLECTIONS.SHIPMENTS,
    shipmentId("pkg_eta_1"),
    () => true,
    (cur) => ({
      ...cur,
      carrierCode: "YUNDA",
      trackingNo: asTrackingNo("YD778899112233"),
      courierName: "周师傅",
      courierPhone: "13800138000",
      expectedPickupText: "预计明天上午 9 点后快递员上门取件",
      status: "pickup_scheduled",
      version: cur.version + 1,
      updatedAt: now + 1000,
    }),
  );
  assert.equal(shipUpd.updated, true);
  await sub.hydrateContext({ useCache: false }); sub.onCallCourier(); sub.onReportCourierNoShow(); await tick();
  assert.deepEqual([sub.data.trackingLast4, sub.data.courierName, sub.data.courierPhone, dialed, sub.data.reshipRequested], ["2233", "周师傅", "13800138000", ["13800138000"], true]);
  assert.match(sub.data.expectedPickupText, /已通知客服为您加急处理/); sub.onUnload();
  const wk = await rt.loadW("work"); await wk.loadWork({ useCache: false });
  assert.deepEqual([wk.data.showEarlyRefundSheet, wk.data.earlyRefundPkg?._id], [true, "pkg_refund_early"]);
  await wk.onResolveEarlyRefund(wxEvt({ choice: "release_new" }));
  assert.deepEqual([wk.data.showEarlyRefundSheet, (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_refund_early")))?.status], [false, "cancelled_full"]);
  wk.onUnload();
});

test("Wave2 P0-8 & P1-26: self_dropoff submit routing, aftersale freeze banner, separate voiceFileId & buyer post-ship guard", async () => {
  const db = new InMemoryDb(), ports = createMockExternalPorts(), now = Date.UTC(2026, 11, 8, 6, 0, 0);
  const wId = await loginUser(db, ports, "mp-weaver", "oid_w_sd", "13688881111", now, { funnelStage: "approved", acceptingOrders: true, shippingMode: "self_dropoff", weaverNo: "ZJ26881" });
  await db.insert(COLLECTIONS.BAG_STICKERS, { _id: asBagStickerId("stk_BAG-SD-001"), code: "BAG-SD-001", weaverId: wId, batchId: asBagStickerBatchId("batch_sd"), status: "unused", version: 1 });
  await db.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_sd_1"), channel: "mp_wechat", skuCode: asSkuCode("SKU-A"), qty: 1, totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "paid", createdAt: now, updatedAt: now });
  await db.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_sd_2"), channel: "mp_wechat", skuCode: asSkuCode("SKU-B"), qty: 1, totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "paid", createdAt: now, updatedAt: now });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sd_clean", now, { channel: "mp_wechat", orderIds: [asOrderId("ord_sd_1")], assignedWeaverId: wId, itemsSnapshot: mkItem("SKU-A", "小丸子") }));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sd_frozen", now, {
    channel: "mp_wechat", orderIds: [asOrderId("ord_sd_2")], assignedWeaverId: wId, aftersaleState: "pending_review", itemsSnapshot: mkItem("SKU-B", "小棉花"),
  }));
  const rtW = createMockMpRuntime({ db, ports, now, openid: "oid_w_sd" });
  const runSub = async (packageId: string, sealedPhotoFileId: string) => {
    const p = await rtW.loadW("submit"); p.onLoad({ packageId, status: "awaiting_seal", channel: "mp_wechat" }); await tick();
    p.setData({ bagStickerCode: "BAG-SD-001", sealedPhotoFileId }); await p.onNextToShip(); return p;
  };
  const subClean = await runSub("pkg_sd_clean", "cloud://seal-sd.jpg");
  assert.deepEqual([subClean.data.step, subClean.data.shipWay], ["self_ship", "self"]);
  await subClean._submitPackage("seal", "pickup"); assert.match(subClean.data.inlineError, /驿站/); subClean.onUnload();
  const subFrz = await runSub("pkg_sd_frozen", "cloud://seal-frz.jpg");
  assert.ok(subFrz.data.aftersaleFrozen === true && subFrz.data.step === "seal" && subFrz.data.inlineError.length > 0); subFrz.onUnload();
  const tp = await rtW.loadW("tickets"); tp._voiceTempPath = "/tmp/mock-voice.mp3"; tp.setData({ voiceSec: 6, content: "需要补两团白色毛线" }); await tp.onSubmitTicket();
  const savedTkt = (await db.find(COLLECTIONS.TICKETS, (t: any) => t.userId === wId))[0] as any;
  assert.deepEqual([tp.data.tickets.length, tp.data.tickets[0].hasVoice, tp.data.tickets[0].statusLabel, Boolean(savedTkt?.voiceFileId), (savedTkt?.photoFileIds ?? []).length], [1, true, "已收到", true, 0]);
  tp.onUnload();
  const rev = await rtW.loadW("reviewer"); assert.ok(rev); rev.onUnload();
  const bId = await loginUser(db, ports, "mp-buyer", "oid_b_w2", "13966667777", now);
  const baseOrd = { channel: "mp_wechat" as const, buyerUserId: bId, productId: asProductId("prod_1"), skuCode: asSkuCode("SKU-A"), qty: 1, totalPaidFen: asFen(4900), buyerShipFeeFen: ZERO_FEN, createdAt: now, updatedAt: now };
  await db.insert(COLLECTIONS.ORDERS, { ...baseOrd, _id: asOrderId("ord_b_shipped"), status: "paid", paidAt: now });
  await db.insert(COLLECTIONS.ORDERS, { ...baseOrd, _id: asOrderId("ord_b_closed"), status: "closed" });
  await db.seedBatch(async () => {
    await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_b_shipped", now, { channel: "mp_wechat", buyerUserId: bId, orderIds: [asOrderId("ord_b_shipped")], status: "shipped", totalMin: 60 }));
    await db.insert(COLLECTIONS.SHIPMENTS, {
      _id: shipmentId("pkg_b_shipped"), packageId: asPackageId("pkg_b_shipped"), fulfillMode: "kuaidi100_pickup",
      carrierCode: "zhongtong", trackingNo: asTrackingNo("ZT_B_SHIPPED_01"), pickupRetryCount: 0, pickedUpAt: now,
      status: "in_transit", version: 1, updatedAt: now,
    });
  });
  const bOrd = await createMockMpRuntime({ db, ports, now, openid: "oid_b_w2" }).loadB("order"); await bOrd.loadOrderHistory();
  const vShip = bOrd.data.orders.find((o: any) => o.orderId === "ord_b_shipped"), vClosed = bOrd.data.orders.find((o: any) => o.orderId === "ord_b_closed");
  assert.deepEqual([vShip.canPostShipAfterSale, vShip.canInTransitAfterSale, vClosed.orderStatusLabel, vClosed.canPreDispatchCancel], [false, true, "已关闭", false]); bOrd.onUnload();
});

test("Wave 9 [M3-07 & M3-08 clients]: mp-weaver format distinguishes unscheduled pickup & pendingStockQc, and mp-buyer hydrates unpaid prepayPayParams", async () => {
  const db = new InMemoryDb(), ports = createMockExternalPorts(), now = Date.now();
  const wId = await loginUser(db, ports, "mp-weaver", "oid_w_w9_cli", "13688889991", now, { funnelStage: "approved", acceptingOrders: true, weaverNo: "ZJ26991" });
  const item = mkItem("SKU-W9", "小萨萨");
  await db.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_w9_1"), channel: "mp_wechat", skuCode: asSkuCode("SKU-W9"), qty: 1, totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "paid", createdAt: now, updatedAt: now });
  await db.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_w9_2"), channel: "mp_wechat", skuCode: asSkuCode("SKU-W9"), qty: 1, totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "refunded", createdAt: now, updatedAt: now });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_w9_unsched", now, { channel: "mp_wechat", orderIds: [asOrderId("ord_w9_1")], assignedWeaverId: wId, status: "ready_to_ship", itemsSnapshot: item }));
  await db.insert(COLLECTIONS.SHIPMENTS, { _id: shipmentId("pkg_w9_unsched"), packageId: asPackageId("pkg_w9_unsched"), fulfillMode: "kuaidi100_pickup", pickupRetryCount: 1, status: "ready_to_ship", version: 1, updatedAt: now });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_w9_kept", now, { channel: "mp_wechat", orderIds: [asOrderId("ord_w9_2")], assignedWeaverId: wId, status: "cancelled_made", pendingStockQcAt: now, itemsSnapshot: item }));
  const wk = await createMockMpRuntime({ db, ports, now, openid: "oid_w_w9_cli" }).loadW("work");
  await wk.loadWork({ useCache: false });
  const allWk = [wk.data.headWork, ...(wk.data.otherWork || [])].filter(Boolean);
  const fmtUnsched = allWk.find((p: any) => p._id === "pkg_w9_unsched");
  const fmtKept = allWk.find((p: any) => p._id === "pkg_w9_kept");
  assert.equal(fmtUnsched?.statusText, "待预约上门取件");
  assert.equal(fmtKept?.statusText, "待交图入成品库");
  wk.onUnload();

  const bId = await loginUser(db, ports, "mp-buyer", "oid_b_w9_cli", "13966669991", now);
  await db.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_w9_unpaid"), channel: "mp_wechat", buyerUserId: bId, productId: asProductId("prod_1"), skuCode: asSkuCode("SKU-W9"), qty: 1, totalPaidFen: asFen(4900), buyerShipFeeFen: ZERO_FEN, paymentId: asPaymentId("pay_ord_w9_unpaid"), status: "unpaid", createdAt: now - 60_000, updatedAt: now - 60_000 });
  await db.insert(COLLECTIONS.PAYMENTS, { _id: asPaymentId("pay_ord_w9_unpaid"), orderId: asOrderId("ord_w9_unpaid"), buyerUserId: bId, mchId: "MCH_DEFAULT", outTradeNo: "WXTZ_ord_w9_unpaid", amountFen: asFen(4900), prepayId: "prepay_w9_1", prepayPayParams: { package: "prepay_id=prepay_w9_1" }, prepayCreatedAt: now - 60_000, status: "init" });
  const bOrd = await createMockMpRuntime({ db, ports, now, openid: "oid_b_w9_cli" }).loadB("order");
  await bOrd.loadOrderHistory();
  const vUnpaid = bOrd.data.orders.find((o: any) => o.orderId === "ord_w9_unpaid");
  assert.equal(vUnpaid?.canRetryPay, true, "unpaid order with valid server prepayPayParams must allow resuming payment after reload");
  bOrd.onUnload();
});

test("Admin Console 2-tier DB switcher (local / prod) & runtimeMode display: syntax, UI controls, disabled unconfigured prod & getActiveDbMode", async () => {
  for (const rel of ["packages/admin/src/f3b3Core.js", "packages/admin/src/f3b3Views.js", "packages/admin/src/console.js"]) {
    execFileSync(process.execPath, ["--check", path.join(ROOT, rel)], { stdio: "pipe" });
  }
  const viewsSrc = fs.readFileSync(path.join(ROOT, "packages/admin/src/f3b3Views.js"), "utf8");
  for (const attr of ['data-switch-db="local"', 'data-switch-db="prod"']) {
    assert.ok(viewsSrc.includes(attr), `f3b3Views.js missing ${attr}`);
  }
  assert.equal(viewsSrc.includes('data-switch-db="staging"'), false, "staging switch button must be retired");
  assert.match(viewsSrc, /本机测试/);
  assert.match(viewsSrc, /线上正式/);
  assert.match(viewsSrc, /本地仿真/);
  assert.match(viewsSrc, /备店实测/);
  assert.match(viewsSrc, /正式云环境尚未配置/);

  const prevLocation = (globalThis as any).location;
  try {
    const coreHref = pathToFileURL(path.join(ROOT, "packages/admin/src/f3b3Core.js")).href;
    const core = (await import(coreHref)) as {
      STATE: Record<string, any>;
      DEFAULT_PROD_API_URL: string;
      getActiveDbMode: () => string;
    };
    assert.equal("DEFAULT_STAGING_API_URL" in core, false, "DEFAULT_STAGING_API_URL must be retired");
    assert.equal("STAGING_JWT_SESSION_KEY" in core, false, "STAGING_JWT_SESSION_KEY must be retired");
    assert.equal("hasDistinctStagingEndpoint" in core, false, "hasDistinctStagingEndpoint must be retired");

    (globalThis as any).location = { protocol: "http:", hostname: "127.0.0.1", origin: "http://127.0.0.1:3880" };
    core.STATE.localDevApiUrl = "http://127.0.0.1:3880/wxtz-api";
    core.STATE.prodApiUrl = "";
    core.STATE.serverEnvStage = "";

    core.STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    assert.equal(core.getActiveDbMode(), "local");

    core.STATE.prodApiUrl = "https://wxtz-prod-001.ap-shanghai.app.tcloudbase.com/wxtz-api";
    core.STATE.endpointUrl = core.STATE.prodApiUrl;
    assert.equal(core.getActiveDbMode(), "prod");

    (globalThis as any).location = {
      protocol: "https:",
      hostname: "wxtz-prod-001-1440904924.tcloudbaseapp.com",
      origin: "https://wxtz-prod-001-1440904924.tcloudbaseapp.com",
    };
    core.STATE.endpointUrl = "https://wxtz-prod-001.ap-shanghai.app.tcloudbase.com/wxtz-api";
    assert.equal(core.getActiveDbMode(), "prod");

    core.STATE.serverEnvStage = "local";
    assert.equal(core.getActiveDbMode(), "local");
  } finally {
    if (prevLocation === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = prevLocation;
  }
});

test("Architecture guard: mp-weaver and mp-buyer never redefine clientPrimitives locally outside utils/sharedPrimitives.ts", () => {
  const SHARED_MP_PRIMITIVES = [
    "isRecord",
    "readErrorMessage",
    "readErrorCode",
    "isWeChatCancelError",
    "normalizePhoneDigits",
    "fenToYuanText",
  ] as const;
  const LOCAL_DEF_RE = new RegExp(
    `\\b(?:function\\s+(${SHARED_MP_PRIMITIVES.join("|")})\\b|(?:const|let|var)\\s+(${SHARED_MP_PRIMITIVES.join("|")})\\s*=)`,
    "g",
  );
  const scanMpPrimitiveDup = (rel: string, rawSrc: string): string[] => {
    const { codeNoComments } = lexJsTs(rawSrc);
    const hits: string[] = [];
    for (const m of codeNoComments.matchAll(LOCAL_DEF_RE)) {
      const name = m[1] || m[2];
      hits.push(`${rel}: local ${name} definition — import/re-export from utils/sharedPrimitives.ts (synced from @wxtz/shared clientPrimitives.ts) instead`);
    }
    return hits;
  };

  // Negative mutation self-tests
  assert.ok(
    scanMpPrimitiveDup("packages/mp-weaver/utils/cloud.ts", `export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;`).length === 1,
  );
  assert.ok(
    scanMpPrimitiveDup("packages/mp-buyer/utils/cloud.ts", `export function readErrorMessage(err: unknown) { return String(err || ""); }`).length === 1,
  );
  assert.ok(
    scanMpPrimitiveDup("packages/mp-weaver/pages/submit/index.ts", `const fenToYuanText = (n: number) => String(n);`).length === 1,
  );
  assert.deepEqual(
    scanMpPrimitiveDup("packages/mp-weaver/utils/cloud.ts", `import { isRecord, readErrorMessage } from "./sharedPrimitives";\nexport { isRecord, readErrorMessage };`),
    [],
  );

  const SKIP_DIRS = new Set(["node_modules", "dist", "typings", "__tests__", "__repro__", "miniprogram_npm"]);
  const walkMpCodeFiles = (dir: string): string[] => {
    if (!fs.existsSync(dir)) return [];
    const out: string[] = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walkMpCodeFiles(full));
      else if (ent.isFile() && (ent.name.endsWith(".ts") || ent.name.endsWith(".js")) && !ent.name.endsWith(".d.ts")) out.push(full);
    }
    return out;
  };

  const violations: string[] = [];
  for (const pkgDir of ["packages/mp-weaver", "packages/mp-buyer"]) {
    for (const abs of walkMpCodeFiles(path.join(ROOT, pkgDir))) {
      const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
      if (rel === `${pkgDir}/utils/sharedPrimitives.ts`) continue;
      violations.push(...scanMpPrimitiveDup(rel, fs.readFileSync(abs, "utf8")));
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("BP10-02: decodeJwtSubject decodes UTF-8 subjects via TextDecoder and rejects malformed UTF-8", async () => {
  const { decodeJwtSubject } = (await import(new URL("../f3b3Core.js", import.meta.url).href)) as {
    decodeJwtSubject: (token: string | null | undefined) => string;
  };
  const makeJwt = (payloadBytes: Buffer) =>
    `hdr.${payloadBytes.toString("base64url")}.sig`;
  assert.equal(
    decodeJwtSubject(makeJwt(Buffer.from(JSON.stringify({ sub: "林阿姨-管理员" }), "utf8"))),
    "林阿姨-管理员",
  );
  assert.equal(
    decodeJwtSubject(makeJwt(Buffer.concat([Buffer.from('{"sub":"', "utf8"), Buffer.from([0xff, 0xfe]), Buffer.from('"}', "utf8")]))),
    "",
  );
});

test("BP16-04 (#379): mp-weaver submit reject screen unifies two-photo retake copy and deduplicates tag-only reject reasons", async () => {
  const submitTs = fs.readFileSync(path.join(ROOT, "packages/mp-weaver/pages/submit/index.ts"), "utf8");
  const submitWxml = fs.readFileSync(path.join(ROOT, "packages/mp-weaver/pages/submit/index.wxml"), "utf8");
  for (const [rel, src] of [["packages/mp-weaver/pages/submit/index.ts", submitTs], ["packages/mp-weaver/pages/submit/index.wxml", submitWxml]] as const) {
    assert.equal(src.includes("其他照片不用重拍"), false, `${rel} must not contain contradictory copy "其他照片不用重拍"`);
    assert.equal(src.includes("重拍侧面这一张"), false, `${rel} must not contain contradictory copy "重拍侧面这一张"`);
  }
  const rejectedBlockMatch = submitWxml.match(/wx:elif="\{\{photoState === 'rejected'\}\}">([\s\S]*?)<\/block>/);
  assert.ok(rejectedBlockMatch, "submit/index.wxml must render photoState === 'rejected' block");
  assert.equal(rejectedBlockMatch[1]!.includes("frontOnScaleCard"), false, "rejected retake block must not vary by cached frontOnScaleCard");
  assert.match(rejectedBlockMatch[1]!, /bindtap="onRetakeSide">重新拍摄正侧照片<\/button>/);

  const EXPECTED_NEUTRAL_HINT = "请按上方提示调整后，重新拍正面和侧面两张新照片";
  assert.equal(submitTs.includes(EXPECTED_NEUTRAL_HINT), true, "submit/index.ts must provide unified two-photo retake guidance");

  const makeRejectRuntime = (rejectPartTags: string[] | undefined, rejectReason: string | undefined) => createMockMpRuntime({
    callFunction: async ({ action }) => action === "weaver.dashboard"
      ? {
          ok: true,
          data: {
            user: { _id: "usr_w_379", weaverNo: "ZJ26379", funnelStage: "approved", acceptingOrders: true, shippingMode: "auto_pickup" },
            packages: [{
              _id: "pkg_379_1",
              channel: "douyin_online",
              status: "making",
              queueSeq: 1,
              reviewMode: "required",
              itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "天真宝宝·sasa", qty: 1, craftFeeFen: 2800 }],
              ...(rejectPartTags ? { latestRejectPartTags: rejectPartTags } : {}),
              ...(rejectReason !== undefined ? { latestRejectReason: rejectReason } : {}),
            }],
          },
        }
      : { ok: true, data: {} },
  });

  const rtCached = makeRejectRuntime(["五官歪斜", "瘪塌露棉"], "五官歪斜、瘪塌露棉");
  const subCached = await rtCached.loadW("submit", {
    packageId: "pkg_379_1",
    step: "photo_wait",
    photoState: "waiting",
    frontOnScaleCard: "cloud://old-front.jpg",
    sidePlumpness: "cloud://old-side.jpg",
    frontImageHash: "hash_old_f",
    sideImageHash: "hash_old_s",
  });
  await subCached.hydrateContext({ useCache: false });
  assert.deepEqual(
    [subCached.data.photoState, subCached.data.rejectHeadline, subCached.data.rejectPartTagsText, subCached.data.rejectReasonText],
    ["rejected", "照片需要调整重拍", "五官歪斜、瘪塌露棉", EXPECTED_NEUTRAL_HINT],
  );
  assert.equal(subCached.data.rejectReasonText.includes("五官歪斜"), false);
  assert.equal(subCached.data.rejectReasonText.includes("瘪塌露棉"), false);
  subCached.onRetakeSide();
  assert.deepEqual(
    [subCached.data.step, subCached.data.frontOnScaleCard, subCached.data.sidePlumpness, subCached.data.frontImageHash, subCached.data.sideImageHash],
    ["front", "", "", "", ""],
  );
  subCached.onNextFromFront();
  assert.match(subCached.data.inlineError, /正面/);
  await subCached._submitPackage("work");
  assert.match(subCached.data.inlineError, /正面与侧面/);
  subCached.onUnload();

  for (const tagOnlyReason of ["需调整部位：五官歪斜，瘪塌露棉。", "瘪塌露棉 / 五官歪斜", ""]) {
    const rtPrefixed = makeRejectRuntime(["五官歪斜", "瘪塌露棉"], tagOnlyReason);
    const subPrefixed = await rtPrefixed.loadW("submit", { packageId: "pkg_379_1", step: "photo_wait", photoState: "waiting" });
    await subPrefixed.hydrateContext({ useCache: false });
    assert.deepEqual(
      [subPrefixed.data.photoState, subPrefixed.data.rejectPartTagsText, subPrefixed.data.rejectReasonText],
      ["rejected", "五官歪斜、瘪塌露棉", EXPECTED_NEUTRAL_HINT],
    );
    subPrefixed.onRetakeSide();
    assert.deepEqual([subPrefixed.data.step, subPrefixed.data.frontOnScaleCard, subPrefixed.data.sidePlumpness], ["front", "", ""]);
    subPrefixed.onUnload();
  }

  for (const customNote of ["左耳比右耳高一圈，请重新缝齐", "需调整部位：五官歪斜；左耳比右耳高一圈"]) {
    const rtCustom = makeRejectRuntime(["五官歪斜"], customNote);
    const subCustom = await rtCustom.loadW("submit", { packageId: "pkg_379_1", step: "photo_wait", photoState: "waiting" });
    await subCustom.hydrateContext({ useCache: false });
    assert.deepEqual(
      [subCustom.data.photoState, subCustom.data.rejectHeadline, subCustom.data.rejectPartTagsText, subCustom.data.rejectReasonText],
      ["rejected", "照片需要调整重拍", "五官歪斜", customNote],
    );
    subCustom.onUnload();
  }

  const rtFreeOnly = makeRejectRuntime([], "光线偏暗看不清针脚，请到窗边重拍");
  const subFreeOnly = await rtFreeOnly.loadW("submit", { packageId: "pkg_379_1", step: "photo_wait", photoState: "waiting" });
  await subFreeOnly.hydrateContext({ useCache: false });
  assert.deepEqual(
    [subFreeOnly.data.photoState, subFreeOnly.data.rejectPartTagsText, subFreeOnly.data.rejectReasonText],
    ["rejected", "", "光线偏暗看不清针脚，请到窗边重拍"],
  );
  subFreeOnly.onUnload();
});

test("BP16-06 (#377): mp-weaver format and submit page handle kept-stock needs_admin, rejected retake, and recentCompletedStockQc approval without seal/ship prompts", async () => {
  const { formatPackageForV10 } = await importMpModule("../../../mp-weaver/utils/format.ts");
  const submitWxml = fs.readFileSync(path.join(ROOT, "packages/mp-weaver/pages/submit/index.wxml"), "utf8");
  assert.equal(submitWxml.includes("照片正在由工作人员核对，请稍等通知"), true, "submit/index.wxml must display kept-stock/manual-check waiting copy");
  assert.equal(submitWxml.includes("照片已通过，成品已入库"), true, "submit/index.wxml must display kept-stock approved copy");
  const approvedBlockMatch = submitWxml.match(/wx:if="\{\{photoState === 'approved'\}\}">([\s\S]*?)<\/block>/);
  assert.ok(approvedBlockMatch, "submit/index.wxml must render photoState === 'approved' block");
  assert.match(approvedBlockMatch[1]!, /isKeptStockQc/);
  assert.match(approvedBlockMatch[1]!, /回到「干活」页/);
  assert.match(submitWxml, /sidePlumpness && reviewMode === 'skip' && !isKeptStockQc/);

  const fmtNeedsAdmin = formatPackageForV10({
    _id: "pkg_fmt_377_na",
    channel: "douyin_online",
    status: "cancelled_made",
    pendingStockQcAt: 1000,
    stockQcReviewStatus: "needs_admin",
    itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1, craftFeeFen: 2800 }],
  });
  assert.deepEqual(
    [fmtNeedsAdmin.photoManualCheck, fmtNeedsAdmin.stockQcReviewStatus, fmtNeedsAdmin.statusText, fmtNeedsAdmin.stepIndex],
    [true, "needs_admin", "人工核对中", 2],
  );
  const fmtRejected = formatPackageForV10({
    _id: "pkg_fmt_377_rej",
    channel: "douyin_online",
    status: "cancelled_made",
    pendingStockQcAt: 1000,
    stockQcReviewStatus: "rejected",
    stockQcRejectPartTags: ["五官歪斜"],
    stockQcRejectReason: "眼睛偏斜请重拍",
    itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1, craftFeeFen: 2800 }],
  });
  assert.deepEqual(
    [fmtRejected.photoManualCheck, fmtRejected.stockQcReviewStatus, fmtRejected.hasRejectionHint, fmtRejected.rejectTagsText, fmtRejected.rejectReasonText],
    [false, "rejected", true, "五官歪斜", "眼睛偏斜请重拍"],
  );

  const db = new InMemoryDb(), ports = createMockExternalPorts(), now = Date.UTC(2026, 11, 20, 4, 0, 0);
  await db.insert(COLLECTIONS.STYLES, {
    _id: asSkuCode("SKU-377"), name: "奶油小熊377", riskClass: "core", standardMin: 90, patternId: asPatternId("pat_377"),
    yarnBom: [], wasteRateBp: 0, extraAccessoryCostFen: ZERO_FEN, materialCostFen: ZERO_FEN,
    yarnPoolAccrualFen: ZERO_FEN, craftFeeFen: asFen(2800), weaverShipShareFen: ZERO_FEN, ownerType: "platform", qcOwner: "reviewer_or_admin",
    royaltyFen: ZERO_FEN, creatorQcFeeFen: ZERO_FEN, trafficCommissionBp: 0, requiresEnrollment: false, status: "active",
  });
  const wId = await loginUser(db, ports, "mp-weaver", "oid_w_377_mp", "13637700001", now, {
    funnelStage: "approved", acceptingOrders: true, weaverNo: "ZJ26377", pool: "live",
  });
  const otherWId = await loginUser(db, ports, "mp-weaver", "oid_w_377_other", "13637700002", now, {
    funnelStage: "approved", acceptingOrders: true, weaverNo: "ZJ26378", pool: "live",
  });
  const item = mkItem("SKU-377", "奶油小熊377");
  await db.insert(COLLECTIONS.ORDERS, {
    _id: asOrderId("ord_377_mp_1"), channel: "douyin_online", skuCode: asSkuCode("SKU-377"), qty: 1,
    totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "refunded", createdAt: now, updatedAt: now,
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_377_mp_1", now, {
    channel: "douyin_online", orderIds: [asOrderId("ord_377_mp_1")], assignedWeaverId: wId, status: "cancelled_made", pendingStockQcAt: now, reviewMode: "required", itemsSnapshot: item,
  }));
  await db.insert(COLLECTIONS.PHOTO_REVIEWS, {
    _id: "rev_377_seed_dup" as any,
    scene: "shipment_qc",
    targetId: asPackageId("pkg_377_other_seed"),
    weaverId: otherWId,
    photoFileIds: ["cloud://seed-f.jpg", "cloud://seed-s.jpg"],
    imageHashes: ["hash_377_mp_dup"],
    duplicateFlag: false,
    isCalibrationSample: false,
    requiredVotes: 1,
    slaDeadlineAt: now + 7200_000,
    voteCount: 1,
    status: "approved",
    version: 1,
    createdAt: now - 3600_000,
    decidedAt: now - 1800_000,
  });

  const adminToken = signAdminJwt({ sub: "usr_admin_377", role: "admin", exp: now + 600_000 }, SECRET);
  const rt = createMockMpRuntime({ db, ports, now, openid: "oid_w_377_mp" });

  // 1) Duplicate submit -> first display shows manual check; refresh & re-entry retain photoManualCheck === true
  const sub = await rt.loadW("submit");
  sub.onLoad({ packageId: "pkg_377_mp_1", status: "cancelled_made", channel: "douyin_online", step: "front" });
  await sub.hydrateContext({ useCache: false });
  sub.setData({
    frontOnScaleCard: "cloud://377/f1.jpg",
    sidePlumpness: "cloud://377/s1.jpg",
    frontImageHash: "hash_377_mp_dup",
    sideImageHash: "hash_377_mp_s1",
  });
  await sub.onSubmitBareWorkOrMerged();
  assert.deepEqual(
    [sub.data.step, sub.data.photoState, sub.data.photoManualCheck, sub.data.isKeptStockQc, sub.data.stockQcReviewStatus],
    ["photo_wait", "waiting", true, true, "needs_admin"],
  );
  await sub.hydrateContext({ useCache: false });
  assert.deepEqual(
    [sub.data.step, sub.data.photoState, sub.data.photoManualCheck, sub.data.stockQcReviewStatus, sub.data.inlineError],
    ["photo_wait", "waiting", true, "needs_admin", ""],
  );

  const subReenter = await rt.loadW("submit");
  subReenter.onLoad({ packageId: "pkg_377_mp_1", status: "cancelled_made", channel: "douyin_online", step: "front" });
  await subReenter.hydrateContext({ useCache: false });
  assert.deepEqual(
    [subReenter.data.step, subReenter.data.photoState, subReenter.data.photoManualCheck, subReenter.data.isKeptStockQc],
    ["photo_wait", "waiting", true, true],
  );
  subReenter.onUnload();

  // 2) Admin arbitrates reject -> refresh transitions photoState to rejected & unlocks 2-photo retake
  const openRevs = await db.find(COLLECTIONS.PHOTO_REVIEWS, (r: any) => r.targetId === "pkg_377_mp_1" && r.status === "needs_admin");
  assert.equal(openRevs.length, 1);
  const rejRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: now + 5000 },
    "admin.arbitratePhotoReview",
    { reviewId: openRevs[0]!._id, approve: false, rejectPartTags: ["五官歪斜"], rejectReason: "眼睛偏斜请重拍" },
  );
  assert.equal(rejRes.ok, true);

  await sub.hydrateContext({ useCache: false });
  assert.deepEqual(
    [sub.data.step, sub.data.photoState, sub.data.photoManualCheck, sub.data.stockQcReviewStatus, sub.data.rejectPartTagsText, sub.data.rejectReasonText, sub.data.inlineError],
    ["photo_wait", "rejected", false, "rejected", "五官歪斜", "眼睛偏斜请重拍", ""],
  );
  sub.onRetakeSide();
  assert.deepEqual([sub.data.step, sub.data.frontOnScaleCard, sub.data.sidePlumpness, sub.data.hasRejectHint], ["front", "", "", true]);

  // 3) Retake fresh 2 photos -> admin approves -> package leaves packages & appears in recentCompletedStockQc -> approved kept-stock screen jumps to /pages/work/index
  sub.setData({
    frontOnScaleCard: "cloud://377/f2.jpg",
    sidePlumpness: "cloud://377/s2.jpg",
    frontImageHash: "hash_377_mp_f2_fresh",
    sideImageHash: "hash_377_mp_s2_fresh",
  });
  await sub.onSubmitBareWorkOrMerged();
  assert.deepEqual([sub.data.step, sub.data.photoState, sub.data.photoManualCheck, sub.data.stockQcReviewStatus], ["photo_wait", "waiting", false, "pending"]);

  const pendingRevs = await db.find(COLLECTIONS.PHOTO_REVIEWS, (r: any) => r.targetId === "pkg_377_mp_1" && r.status === "pending");
  assert.equal(pendingRevs.length, 1);
  const appRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: now + 10_000 },
    "admin.arbitratePhotoReview",
    { reviewId: pendingRevs[0]!._id, approve: true },
  );
  assert.equal(appRes.ok, true);

  await sub.hydrateContext({ useCache: false });
  assert.deepEqual(
    [sub.data.step, sub.data.photoState, sub.data.isKeptStockQc, sub.data.stockQcReviewStatus, sub.data.inlineError],
    ["photo_wait", "approved", true, "approved", ""],
  );
  sub.onFinishToWork();
  assert.deepEqual(rt.navLog.at(-1), { fn: "switchTab", url: "/pages/work/index" });
  sub.onUnload();

  // 4) Interrogate MP F1 & F2: stale-making -> kept-stock submit routes to photo_wait (never douyin_wait/done); hydrateContext exits pickup/self_ship when converted to kept-stock
  await db.insert(COLLECTIONS.ORDERS, {
    _id: asOrderId("ord_377_mp_stale"), channel: "douyin_online", skuCode: asSkuCode("SKU-377"), qty: 1,
    totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "refunded", createdAt: now, updatedAt: now,
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_377_mp_stale", now, {
    channel: "douyin_online", orderIds: [asOrderId("ord_377_mp_stale")], assignedWeaverId: wId, status: "cancelled_made", pendingStockQcAt: now, reviewMode: "skip", itemsSnapshot: item,
  }));
  const subStale = await rt.loadW("submit", {
    packageId: "pkg_377_mp_stale",
    channel: "douyin_online",
    status: "making",
    reviewMode: "skip",
    step: "side",
    frontOnScaleCard: "cloud://377/stale-f.jpg",
    sidePlumpness: "cloud://377/stale-s.jpg",
    frontImageHash: "hash_377_stale_f",
    sideImageHash: "hash_377_stale_s",
  });
  await subStale.onSubmitBareWorkOrMerged();
  assert.deepEqual(
    [subStale.data.step, subStale.data.photoState, subStale.data.isKeptStockQc, subStale.data.stockQcReviewStatus],
    ["photo_wait", "approved", true, "approved"],
  );
  subStale.onUnload();

  await db.insert(COLLECTIONS.ORDERS, {
    _id: asOrderId("ord_377_mp_pickup"), channel: "mp_wechat", skuCode: asSkuCode("SKU-377"), qty: 1,
    totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "refunded", createdAt: now, updatedAt: now,
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_377_mp_pickup", now, {
    channel: "mp_wechat", orderIds: [asOrderId("ord_377_mp_pickup")], assignedWeaverId: wId, status: "cancelled_made", pendingStockQcAt: now, reviewMode: "skip", itemsSnapshot: item,
  }));
  const subPickup = await rt.loadW("submit", {
    packageId: "pkg_377_mp_pickup",
    channel: "mp_wechat",
    status: "making",
    reviewMode: "skip",
    step: "pickup",
  });
  await subPickup.hydrateContext({ useCache: false });
  assert.deepEqual([subPickup.data.step, subPickup.data.isKeptStockQc, subPickup.data.inlineError], ["front", true, ""]);
  subPickup.onUnload();
});
