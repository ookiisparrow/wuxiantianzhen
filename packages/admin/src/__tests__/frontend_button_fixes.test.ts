import assert from "node:assert/strict";
import test from "node:test";

const [coreMod, viewsMod, consoleMod] = await Promise.all([
  "../f3b3Core.js",
  "../f3b3Views.js",
  "../console.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const {
  STATE,
  buildInboxTasksFromOverview,
  defaultProdDraft,
  loadTabData,
  resetSensitiveAdminState,
} = coreMod;
const {
  renderAll,
  renderPhonePreviewModalBody,
  renderSafeStockModalBody,
  renderSelfCheckModalBody,
  renderSpotlightBody,
} = viewsMod;
const {
  handleGlobalChange,
  handleGlobalClick,
  handleGlobalKeydown,
} = consoleMod;

const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdGVzdCIsInJvbGUiOiJhZG1pbiJ9.sig_test_123";

const jsonResp = (data: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => data, text: async () => JSON.stringify(data) }) as Response;

class MockHTMLInputElement {
  id = "";
  value = "";
  checked = false;
  type = "text";
  files: any[] = [];
  tagName = "INPUT";
  private attrs = new Map<string, string>();
  constructor(init: Record<string, any> = {}) {
    Object.assign(this, init);
  }
  hasAttribute(k: string) { return this.attrs.has(k); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
}
class MockHTMLTextAreaElement extends MockHTMLInputElement {
  override tagName = "TEXTAREA";
}
class MockHTMLSelectElement extends MockHTMLInputElement {
  override tagName = "SELECT";
}

function installDom() {
  const els = new Map<string, any>();
  const makeEl = (id: string, extra: Record<string, any> = {}) => {
    const cls = new Set<string>();
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Array<(...args: any[]) => void>>();
    const el: any = {
      id, innerHTML: "", textContent: "", value: "", checked: false, hidden: false,
      disabled: false, readOnly: false, className: "", open: false, style: {},
      tagName: "DIV", type: "", title: "", outerHTML: "", focused: false, dataset: {},
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
      hasAttribute(k: string) { return attrs.has(k); },
      addEventListener(ev: string, fn: (...args: any[]) => void) {
        const list = listeners.get(ev) || [];
        list.push(fn);
        listeners.set(ev, list);
      },
      classList: {
        add: (c: string) => cls.add(c),
        remove: (c: string) => cls.delete(c),
        contains: (c: string) => cls.has(c),
        toggle: (c: string, f?: boolean) => (f === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : f ? cls.add(c) : cls.delete(c)),
      },
      contains: () => false,
      focus() { this.focused = true; },
      close() {
        this.open = false;
        for (const fn of listeners.get("close") || []) fn();
      },
      showModal() { this.open = true; },
      remove: () => els.delete(id),
      querySelector: () => null,
      ...extra,
    };
    els.set(id, el);
    return el;
  };
  for (const id of [
    "appRoot", "toast", "toastText", "toastUndo", "toastCloseBtn",
    "authModal", "authModalBody",
    "spotlightModal", "spotlightInput", "spotlightBody",
    "phonePreviewModal", "phonePreviewBody", "btnPrevRoleToggle",
    "selfCheckModal", "selfCheckModalBody", "btnSelfCheckRerunFull",
    "safeStockModal", "safeStockBody",
    "confirmModal", "cfmTitle", "cfmDesc", "cfmDetails", "btnCfmOk",
  ]) {
    makeEl(id);
  }
  const prevDoc = (globalThis as any).document;
  const prevInput = (globalThis as any).HTMLInputElement;
  const prevTa = (globalThis as any).HTMLTextAreaElement;
  const prevSel = (globalThis as any).HTMLSelectElement;
  (globalThis as any).HTMLInputElement = MockHTMLInputElement;
  (globalThis as any).HTMLTextAreaElement = MockHTMLTextAreaElement;
  (globalThis as any).HTMLSelectElement = MockHTMLSelectElement;
  (globalThis as any).document = {
    body: makeEl("body"),
    activeElement: null,
    hidden: false,
    addEventListener: () => {},
    querySelectorAll: () => [],
    contains: () => true,
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (t: string) => ({ tagName: t.toUpperCase(), click() {}, remove() {}, style: {} }),
  };
  return {
    els,
    makeEl,
    appRoot: els.get("appRoot"),
    toastText: els.get("toastText"),
    authModal: els.get("authModal"),
    spotlightBody: els.get("spotlightBody"),
    phonePreviewModal: els.get("phonePreviewModal"),
    phonePreviewBody: els.get("phonePreviewBody"),
    selfCheckModalBody: els.get("selfCheckModalBody"),
    safeStockBody: els.get("safeStockBody"),
    restore() {
      (globalThis as any).document = prevDoc;
      if (prevInput === undefined) delete (globalThis as any).HTMLInputElement; else (globalThis as any).HTMLInputElement = prevInput;
      if (prevTa === undefined) delete (globalThis as any).HTMLTextAreaElement; else (globalThis as any).HTMLTextAreaElement = prevTa;
      if (prevSel === undefined) delete (globalThis as any).HTMLSelectElement; else (globalThis as any).HTMLSelectElement = prevSel;
    },
  };
}

function clickElement({
  id = "",
  attrs = {},
  disabled = false,
  textContent = "操作",
}: {
  id?: string;
  attrs?: Record<string, string>;
  disabled?: boolean;
  textContent?: string;
}) {
  const btn: any = {
    id,
    disabled,
    textContent,
    dataset: {},
    closest: () => null,
    hasAttribute: (k: string) => (k === "disabled" ? disabled : k in attrs),
    getAttribute: (k: string) => attrs[k] ?? null,
    getAttributeNames: () => Object.keys(attrs),
  };
  const promise = handleGlobalClick({
    target: {
      closest: (sel: string) => (sel.includes("button") ? btn : null),
    },
  });
  return Object.assign(promise, { btn });
}

function resetState() {
  resetSensitiveAdminState();
  STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
  STATE.adminToken = FAKE_JWT;
  STATE.adminUser = "usr_admin_test";
  STATE.wsOnline = false;
  STATE.wsSnapshot = null;
  STATE.tab = "inbox";
  STATE.settingsSection = "auto";
  STATE.busy = false;
  STATE.manualMenuOpen = false;
  STATE.envPopoverOpen = false;
  STATE.pendingProdSwitchAfterLogin = false;
  STATE.authInlineError = "";
  STATE.prod = defaultProdDraft();
  STATE.safeStock = { horizonDays: 5, sasaWeightPct: 70, plan: null, pushedSummary: "" };
}

test("[Bug #1a/1b/1c] hold/release/reassign refresh both Spotlight and CS X-Ray cards immediately", async () => {
  const dom = installDom();
  const prevFetch = globalThis.fetch;
  try {
    resetState();
    let pkgStatus = "manual_hold";
    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.action === "admin.releaseManualHold") {
        pkgStatus = "ready_to_ship";
        return jsonResp({ ok: true, data: { packageId: "pkg_h1", status: pkgStatus } });
      }
      if (body.action === "admin.holdPackage") {
        pkgStatus = "manual_hold";
        return jsonResp({ ok: true, data: { packageId: "pkg_h1", status: pkgStatus } });
      }
      if (body.action === "admin.reassignManualHold") {
        pkgStatus = "waiting_dispatch";
        return jsonResp({ ok: true, data: { packageId: "pkg_h1", status: pkgStatus } });
      }
      if (body.action === "admin.lookupOrderFulfillmentCard") {
        return jsonResp({
          ok: true,
          data: {
            found: true,
            externalOrderId: "DY9001",
            packageId: "pkg_h1",
            packageStatus: pkgStatus,
            weaverRegion: "浙江",
            weaverNo: "ZJ1001",
          },
        });
      }
      return jsonResp({ ok: true, data: { manualHoldPackages: [] } });
    }) as typeof fetch;

    const initialCard = {
      found: true,
      externalOrderId: "DY9001",
      packageId: "pkg_h1",
      packageStatus: "manual_hold",
      weaverRegion: "浙江",
      weaverNo: "ZJ1001",
    };
    STATE.tab = "cs";
    STATE.spotlightLookupCard = { ...initialCard };
    STATE.csLookupCard = { ...initialCard };
    renderSpotlightBody();
    renderAll();

    await clickElement({ attrs: { "data-release-hold-pkg": "pkg_h1" } });
    assert.match(dom.spotlightBody.innerHTML, /ready_to_ship/);
    assert.match(dom.appRoot.innerHTML, /ready_to_ship/);

    await clickElement({ attrs: { "data-hold-pkg": "pkg_h1" } });
    await clickElement({ id: "btnCfmOk" });
    assert.match(dom.spotlightBody.innerHTML, /manual_hold/);
    assert.match(dom.appRoot.innerHTML, /manual_hold/);

    await clickElement({ attrs: { "data-reassign-hold-pkg": "pkg_h1" } });
    assert.match(dom.spotlightBody.innerHTML, /waiting_dispatch/);
    assert.match(dom.appRoot.innerHTML, /waiting_dispatch/);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetState();
  }
});

test("[Bug #2a/2b] phonePreviewModal updates on weaver part switch and buyer pay button gives feedback", async () => {
  const dom = installDom();
  try {
    resetState();
    STATE.prod.parts = [
      { name: "头部", rounds: [{ r: "R1", text: "6X", sts: 6, note: "", videoId: "" }] },
      { name: "身体", rounds: [{ r: "R1", text: "12X", sts: 12, note: "", videoId: "" }] },
    ];
    STATE.prod.activePartIdx = 0;
    STATE.previewRole = "weaver";
    dom.phonePreviewModal.open = true;
    renderPhonePreviewModalBody();
    assert.match(dom.phonePreviewBody.innerHTML, /歌词式图解 · 头部/);

    await clickElement({ attrs: { "data-prod-part": "1" } });
    assert.match(dom.phonePreviewBody.innerHTML, /歌词式图解 · 身体/);

    STATE.previewRole = "buyer";
    renderPhonePreviewModalBody();
    const sayMatch = dom.phonePreviewBody.innerHTML.match(/data-say="([^"]+)"[^>]*>微信立即支付/);
    assert.ok(sayMatch, "buyer pay button must declare data-say feedback");
    await clickElement({ attrs: { "data-say": sayMatch[1]! } });
    assert.equal(dom.toastText.textContent, sayMatch[1]);
  } finally {
    dom.restore();
    resetState();
  }
});

test("[Bug #3] selfCheckModal over Settings->device renders zero duplicate DOM IDs and device reconnect works", async () => {
  const dom = installDom();
  const prevLoc = (globalThis as any).location;
  try {
    resetState();
    (globalThis as any).location = {
      href: "http://127.0.0.1:3880/?t=settings",
      origin: "http://127.0.0.1:3880",
      protocol: "http:",
      hostname: "127.0.0.1",
      search: "?t=settings",
    };
    STATE.tab = "settings";
    STATE.settingsSection = "device";
    STATE.wsOnline = false;
    renderAll();
    renderSelfCheckModalBody();

    const combined = `${dom.appRoot.innerHTML}\n${dom.selfCheckModalBody.innerHTML}`;
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const m of combined.matchAll(/\bid="([^"]+)"/g)) {
      const id = m[1]!;
      if (seen.has(id)) dupes.push(id);
      seen.add(id);
    }
    assert.deepEqual(dupes, []);
    assert.match(dom.appRoot.innerHTML, /id="btnDevReconnectWs"/);
    assert.match(dom.appRoot.innerHTML, /id="btnDevRestartLocalDaemon"/);

    await clickElement({ id: "btnDevReconnectWs" });
    assert.match(dom.toastText.textContent, /本机电脑助手/);
  } finally {
    if (prevLoc === undefined) delete (globalThis as any).location; else (globalThis as any).location = prevLoc;
    dom.restore();
    resetState();
  }
});

test("[Bug #4] loadTabData loads analytics on settings(more) and sets section=more + health on analytics tab", async () => {
  const dom = installDom();
  const prevFetch = globalThis.fetch;
  try {
    resetState();
    const actions: string[] = [];
    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      actions.push(body.action);
      if (body.action === "admin.getAnalyticsSummary") {
        return jsonResp({
          ok: true,
          data: { styleMetrics: [{ skuCode: "TZ-SASA-01", name: "萨萨", soldQty: 12, reworkRatePct: 2, craftFeeFen: 2800 }] },
        });
      }
      if (body.action === "admin.systemHealthCheck") {
        return jsonResp({ ok: true, data: { status: "green", checkedAt: Date.now(), checks: {} } });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    STATE.settingsSection = "more";
    await loadTabData("settings");
    assert.ok(actions.includes("admin.getAnalyticsSummary"));
    assert.equal(STATE.analytics.styleMetrics.length, 1);

    actions.length = 0;
    STATE.health = null;
    STATE.settingsSection = "auto";
    await loadTabData("analytics");
    assert.equal(STATE.settingsSection, "more");
    assert.ok(actions.includes("admin.getAnalyticsSummary"));
    assert.ok(actions.includes("admin.systemHealthCheck"));
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetState();
  }
});

test("[Bug #5] empty cfgRetAddr on auto section rejects instead of snapping back, and entity save decouples from cfgRetAddr", async () => {
  const dom = installDom();
  const prevFetch = globalThis.fetch;
  try {
    resetState();
    let updateCalls = 0;
    let lastPatch: any = null;
    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.action === "admin.updateSettings") {
        updateCalls++;
        lastPatch = body.payload;
        return jsonResp({ ok: true, data: { snapshot: { entity: { solePropMonthlyCeilingFen: 10_000_000 }, warehouse: { returnAddr: "" } } } });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    const autoVals: Record<string, string> = {
      cfgDispStart: "09:00", cfgDispEnd: "20:00", cfgRevSla: "4", cfgHorMini: "5", cfgHorDy: "5",
      cfgCancelFree: "6", cfgStallPing: "24", cfgStallReclaim: "12", cfgClearDays: "14",
      cfgSkeinVal: "5", cfgMinSkein: "6", cfgYarnIn: "6", cfgYarnOut: "10", cfgRetAdv: "50",
      cfgRetAddr: "",
    };
    for (const [k, v] of Object.entries(autoVals)) dom.makeEl(k).value = v;

    await clickElement({ id: "btnSaveAllCfg" });
    assert.equal(updateCalls, 0);
    assert.match(dom.toastText.textContent, /退货收件地址不能为空/);

    dom.els.delete("cfgRetAddr");
    STATE.settings = { warehouse: { returnAddr: "" }, entity: { solePropMonthlyCeilingFen: 10_000_000 } };
    const entityVals: Record<string, string> = {
      cfgLegalEntity: "sole_prop", cfgSelfShip: "6", cfgTaxWarn: "80000", cfgTaxBrake: "95000", cfgOldMch: "", cfgNewMch: "",
    };
    for (const [k, v] of Object.entries(entityVals)) dom.makeEl(k).value = v;
    dom.makeEl("cfgOpenidRebind").checked = false;

    await clickElement({ id: "btnSaveEntityCfg" });
    assert.equal(updateCalls, 1);
    assert.equal("warehouse" in lastPatch, false);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetState();
  }
});

test("[Bug #6 & #7] revoking issued device clears banner immediately and closing authModal resets transient flags", async () => {
  const dom = installDom();
  const prevFetch = globalThis.fetch;
  try {
    resetState();
    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.action === "admin.getSettingsSnapshot") {
        return jsonResp({ ok: true, data: { devices: [{ deviceId: "dev_99", name: "主电脑", active: false, revoked: true }] } });
      }
      return jsonResp({ ok: true, data: { revoked: true } });
    }) as typeof fetch;

    STATE.tab = "settings";
    STATE.settingsSection = "device";
    STATE.settings = { devices: [{ deviceId: "dev_99", name: "主电脑", active: true, revoked: false }] };
    STATE.issuedDeviceBanner = { deviceId: "dev_99", pairingCode: "wxtz-pair:abc", label: "主电脑" };
    renderAll();
    assert.match(dom.appRoot.innerHTML, /id="issuedDeviceBanner"/);

    await clickElement({ attrs: { "data-revoke-dev": "dev_99" } });
    await clickElement({ id: "btnCfmOk" });
    assert.doesNotMatch(dom.appRoot.innerHTML, /id="issuedDeviceBanner"/);

    await clickElement({ id: "btnOpenAuth" });
    STATE.pendingProdSwitchAfterLogin = true;
    STATE.authInlineError = "口令错误";
    dom.authModal.close();
    assert.equal(STATE.pendingProdSwitchAfterLogin, false);
    assert.equal(STATE.authInlineError, "");
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetState();
  }
});

test("[Bug #8] offline keeps xlsx enabled while disabling push, caps horizon<=14, and btnSsXlsx reads live horizon/weight + generates client xlsx", async () => {
  const dom = installDom();
  const prevFetch = globalThis.fetch;
  const prevCreateUrl = URL.createObjectURL;
  const prevRevokeUrl = URL.revokeObjectURL;
  try {
    resetState();
    STATE.wsOnline = false;
    STATE.studioAssets.yarns = [{ _id: "YARN-WHITE-01", name: "奶白", unitWeightG: 50, unitCostFen: 400, status: "active" }];
    STATE.prod.yarnPoolYuan = 6;
    renderSafeStockModalBody();
    assert.doesNotMatch(dom.safeStockBody.innerHTML, /id="btnSsXlsx"[^>]*disabled/);
    assert.match(dom.safeStockBody.innerHTML, /id="btnSsPush"[^>]*disabled/);
    assert.match(dom.safeStockBody.innerHTML, /id="inpSsHorizon"[^>]*max="14"/);
    assert.match(dom.safeStockBody.innerHTML, /点击「重新实时演算可售库存」/);

    STATE.tab = "product";
    renderAll();
    assert.doesNotMatch(dom.appRoot.innerHTML, /id="btnProdDownloadXlsx"[^>]*disabled/);

    const capturedBlobs: Blob[] = [];
    URL.createObjectURL = ((b: Blob) => { capturedBlobs.push(b); return "blob:mock"; }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = () => {};
    STATE.wsOnline = false;
    STATE.studioAssets = { patterns: [], styles: [], products: [], yarns: [] };
    STATE.safeStock = { horizonDays: 5, sasaWeightPct: 70, plan: { "TZ-SASA-01": { totalSafeQty: 3 } }, pushedSummary: "" };
    dom.makeEl("inpSsHorizon").value = "12";
    dom.makeEl("inpSsWeight").value = "60";

    let catalogLoaded = false;
    let planPayload: any = null;
    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.action === "admin.listCatalogStudioAssets") {
        catalogLoaded = true;
        return jsonResp({
          ok: true,
          data: {
            patterns: [],
            products: [],
            yarns: [],
            styles: [{ _id: "TZ-SASA-01", doudianProductId: "dy_prod_sasa", autoSyncDoudianStock: true, status: "active" }],
          },
        });
      }
      if (body.action === "admin.liveSafeStockPlan") {
        planPayload = body.payload;
        return jsonResp({ ok: true, data: { "TZ-SASA-01": { readyStock: 2, craftCapacity: 18, totalSafeQty: 20 } } });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    await clickElement({ id: "btnSsXlsx" });
    assert.equal(catalogLoaded, true);
    assert.equal(planPayload?.horizonDays, 12);
    assert.equal(planPayload?.shareWeights?.["TZ-SASA-01"], 60);
    assert.equal(capturedBlobs.length, 1);
    const bytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
    assert.equal(bytes[0], 0x50); assert.equal(bytes[1], 0x4b);
    const text = Buffer.from(bytes).toString("utf8");
    assert.ok(text.includes("TZ-SASA-01") && text.includes("dy_prod_sasa") && text.includes("20"));
  } finally {
    globalThis.fetch = prevFetch;
    URL.createObjectURL = prevCreateUrl;
    URL.revokeObjectURL = prevRevokeUrl;
    dom.restore();
    resetState();
  }
});

test("[Bug #9-#14] 5th chip, CSV reset/fold, settings URL sync, CS lookup query+Enter, click guards, unauthed copy", async () => {
  const dom = installDom();
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  const prevHistory = (globalThis as any).history;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    resetState();
    let replacedUrl = "";
    (globalThis as any).location = {
      href: "http://127.0.0.1:3880/?t=people",
      origin: "http://127.0.0.1:3880",
      protocol: "http:",
      hostname: "127.0.0.1",
      search: "?t=people",
    };
    (globalThis as any).history = { replaceState(_s: any, _t: any, u: string) { replacedUrl = u; } };
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText: async () => {} } },
      configurable: true,
    });

    STATE.tasks = buildInboxTasksFromOverview({
      escalatedReviews: [{ _id: "rev_5chip", skuCode: "TZ-SASA-01", photoUrls: ["https://example.com/a.jpg"] }],
    });
    STATE.tab = "inbox";
    renderAll();
    assert.match(dom.appRoot.innerHTML, /data-chip="脏了"/);

    STATE.csvRefundRows = [{ externalOrderId: "OLD_REF" }];
    STATE.csvRefundFileName = "old_refund.csv";
    STATE.csvClosedRefundExternalIds = ["OLD_CLOSED"];
    STATE.csvClosedRefundEntries = [{ externalOrderId: "OLD_CLOSED" }];
    await clickElement({ attrs: { "data-csv-op": "demo_seed" } });
    assert.equal(STATE.csvRefundRows, undefined);
    assert.equal(STATE.csvRefundFileName, "");
    assert.deepEqual(STATE.csvClosedRefundExternalIds, []);
    assert.deepEqual(STATE.csvClosedRefundEntries, []);

    const badFileInput = new MockHTMLInputElement({
      id: "csvOrderFile",
      value: "C:\\fakepath\\bad.csv",
      files: [{ name: "bad.csv", arrayBuffer: async () => new TextEncoder().encode("not_a_douyin_col\n1").buffer }],
    });
    await handleGlobalChange({ target: badFileInput });
    assert.equal(badFileInput.value, "");

    STATE.tab = "settings";
    STATE.settingsSection = "weaver";
    dom.makeEl("foldWeaverRecruit", { open: true });
    renderAll();
    assert.match(dom.appRoot.innerHTML, /id="foldWeaverRecruit"[^>]*open/);

    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.action === "admin.lookupOrderFulfillmentCard") {
        return jsonResp({ ok: true, data: { found: true, externalOrderId: body.payload.externalOrderId, packageStatus: "making" } });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    await clickElement({ attrs: { "data-settings-sec": "more" } });
    assert.match(replacedUrl, /[?&]t=settings/);

    assert.equal(typeof consoleMod.handleGlobalInput, "function");
    const csInput = new MockHTMLInputElement({ id: "inpCsLookupOrder", value: "DY20261213001" });
    dom.els.set("inpCsLookupOrder", csInput);
    consoleMod.handleGlobalInput({ target: csInput });
    STATE.tab = "cs";
    renderAll();
    assert.match(dom.appRoot.innerHTML, /id="inpCsLookupOrder"[^>]*value="DY20261213001"/);

    handleGlobalKeydown({ key: "Enter", preventDefault() {}, target: csInput });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(STATE.csLookupCard?.externalOrderId, "DY20261213001");

    dom.toastText.textContent = "before";
    await clickElement({ attrs: { "data-say": "blocked-toast" }, disabled: true });
    assert.equal(dom.toastText.textContent, "before");

    STATE.tab = "inbox";
    STATE.manualMenuOpen = true;
    const pop = dom.makeEl("manualMenuPopover", { hidden: false });
    const dispatchCard = dom.makeEl("dispatchCard", { outerHTML: "ORIGINAL" });
    const copyRes = clickElement({ attrs: { "data-copy-inline": "COPY_ME" }, textContent: "复制" });
    await copyRes;
    assert.equal(pop.hidden, true);
    assert.equal(dispatchCard.outerHTML, "ORIGINAL");
    assert.equal(copyRes.btn.textContent, "✓ 已复制");

    STATE.adminToken = "";
    renderAll();
    assert.match(dom.appRoot.innerHTML, /请点击右上角「登录」输入运营口令鉴权/);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevLoc === undefined) delete (globalThis as any).location; else (globalThis as any).location = prevLoc;
    if (prevHistory === undefined) delete (globalThis as any).history; else (globalThis as any).history = prevHistory;
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
    else delete (globalThis as any).navigator;
    dom.restore();
    resetState();
  }
});
