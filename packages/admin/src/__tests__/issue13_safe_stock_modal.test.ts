import assert from "node:assert/strict";
import test from "node:test";

const [coreMod, consoleMod] = await Promise.all([
  "../f3b3Core.js",
  "../console.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const {
  STATE,
  defaultProdDraft,
  resetSensitiveAdminState,
} = coreMod;
const {
  handleGlobalClick,
  handleGlobalInput,
} = consoleMod;

const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdGVzdCIsInJvbGUiOiJhZG1pbiJ9.sig_test_123";

const THREE_ACTIVE_STYLES = [
  { _id: "TZ-SASA-01", name: "SASA", status: "active" },
  { _id: "TZ-PAPA-01", name: "PAPA", status: "active" },
  { _id: "TZ-TEST-01", name: "TEST", status: "active" },
];

const jsonResp = (data: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => data, text: async () => JSON.stringify(data) }) as Response;

class MockHTMLInputElement {
  id = "";
  value = "";
  checked = false;
  type = "text";
  tagName = "INPUT";
  private attrs = new Map<string, string>();
  constructor(init: Record<string, unknown> = {}) {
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
  const els = new Map<string, Record<string, unknown>>();
  const weightLabelEl = { textContent: "" };
  const makeEl = (id: string, extra: Record<string, unknown> = {}) => {
    const cls = new Set<string>();
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Array<() => void>>();
    const el: Record<string, unknown> = {
      id,
      innerHTML: "",
      textContent: "",
      value: "",
      checked: false,
      hidden: false,
      disabled: false,
      readOnly: false,
      className: "",
      open: false,
      style: {},
      tagName: "DIV",
      type: "",
      title: "",
      focused: false,
      dataset: {},
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
      hasAttribute(k: string) { return attrs.has(k); },
      addEventListener(ev: string, fn: () => void) {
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
    "safeStockModal", "safeStockBody",
  ]) {
    makeEl(id);
  }
  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevInput = (globalThis as Record<string, unknown>).HTMLInputElement;
  const prevTa = (globalThis as Record<string, unknown>).HTMLTextAreaElement;
  const prevSel = (globalThis as Record<string, unknown>).HTMLSelectElement;
  (globalThis as Record<string, unknown>).HTMLInputElement = MockHTMLInputElement;
  (globalThis as Record<string, unknown>).HTMLTextAreaElement = MockHTMLTextAreaElement;
  (globalThis as Record<string, unknown>).HTMLSelectElement = MockHTMLSelectElement;
  (globalThis as Record<string, unknown>).document = {
    body: makeEl("body"),
    activeElement: null,
    hidden: false,
    addEventListener: () => {},
    querySelector: (sel: string) => (sel === '#safeStockBody label[for="inpSsWeight"]' ? weightLabelEl : null),
    querySelectorAll: () => [],
    contains: () => true,
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (t: string) => ({ tagName: t.toUpperCase(), click() {}, remove() {}, style: {} }),
  };
  return {
    els,
    makeEl,
    weightLabelEl,
    safeStockModal: els.get("safeStockModal")!,
    safeStockBody: els.get("safeStockBody")!,
    restore() {
      (globalThis as Record<string, unknown>).document = prevDoc;
      if (prevInput === undefined) delete (globalThis as Record<string, unknown>).HTMLInputElement;
      else (globalThis as Record<string, unknown>).HTMLInputElement = prevInput;
      if (prevTa === undefined) delete (globalThis as Record<string, unknown>).HTMLTextAreaElement;
      else (globalThis as Record<string, unknown>).HTMLTextAreaElement = prevTa;
      if (prevSel === undefined) delete (globalThis as Record<string, unknown>).HTMLSelectElement;
      else (globalThis as Record<string, unknown>).HTMLSelectElement = prevSel;
    },
  };
}

function clickElement({
  id = "",
  attrs = {},
  disabled = false,
}: {
  id?: string;
  attrs?: Record<string, string>;
  disabled?: boolean;
}) {
  const btn = {
    id,
    disabled,
    textContent: "操作",
    dataset: {},
    closest: () => null,
    hasAttribute: (k: string) => (k === "disabled" ? disabled : k in attrs),
    getAttribute: (k: string) => attrs[k] ?? null,
    getAttributeNames: () => Object.keys(attrs),
  };
  return handleGlobalClick({
    target: {
      closest: (sel: string) => (sel.includes("button") ? btn : null),
    },
  });
}

function resetState() {
  resetSensitiveAdminState();
  STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
  STATE.adminToken = FAKE_JWT;
  STATE.adminUser = "usr_admin_test";
  STATE.wsOnline = false;
  STATE.wsSnapshot = null;
  STATE.tab = "inbox";
  STATE.busy = false;
  STATE.manualMenuOpen = false;
  STATE.envPopoverOpen = false;
  STATE.prod = defaultProdDraft();
  STATE.studioAssets = { styles: [], products: [], patterns: [], yarns: [] };
  STATE.safeStock = { horizonDays: 5, sasaWeightPct: 70, plan: null, pushedSummary: "" };
}

test("[Issue #13] opening safeStockModal from fresh inbox loads active styles, renders real weight split, and matches post-product calc", async () => {
  const dom = installDom();
  const prevFetch = globalThis.fetch;
  try {
    resetState();
    dom.makeEl("inpSsHorizon", { value: "5" });
    dom.makeEl("inpSsWeight", { value: "70" });

    const planPayloads: Array<Record<string, unknown>> = [];
    let catalogLoads = 0;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.action === "admin.listCatalogStudioAssets") {
        catalogLoads++;
        return jsonResp({
          ok: true,
          data: { styles: THREE_ACTIVE_STYLES, products: [], patterns: [], yarns: [] },
        });
      }
      if (body.action === "admin.liveSafeStockPlan") {
        planPayloads.push(body.payload);
        return jsonResp({
          ok: true,
          data: {
            "TZ-SASA-01": { readyStock: 2, craftCapacity: 14, totalSafeQty: 16 },
            "TZ-PAPA-01": { readyStock: 1, craftCapacity: 2, totalSafeQty: 3 },
            "TZ-TEST-01": { readyStock: 2, craftCapacity: 5, totalSafeQty: 7 },
          },
        });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    await clickElement({ attrs: { "data-open-safestock": "" } });

    assert.equal(dom.safeStockModal.open, true);
    assert.equal(catalogLoads, 1);
    const bodyHtml = String(dom.safeStockBody.innerHTML);
    assert.match(bodyHtml, /TZ-PAPA-01 15%/);
    assert.match(bodyHtml, /TZ-TEST-01 15%/);
    assert.doesNotMatch(bodyHtml, /papa 自动 30%/);

    await clickElement({ id: "btnSsCalc" });

    resetState();
    STATE.studioAssets.styles = [...THREE_ACTIVE_STYLES];
    dom.makeEl("inpSsHorizon", { value: "5" });
    dom.makeEl("inpSsWeight", { value: "70" });
    await clickElement({ id: "btnSsCalc" });

    assert.equal(planPayloads.length, 2);
    assert.deepEqual(planPayloads[0], {
      horizonDays: 5,
      shareWeights: { "TZ-SASA-01": 70, "TZ-PAPA-01": 15, "TZ-TEST-01": 15 },
    });
    assert.deepEqual(planPayloads[0], planPayloads[1]);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
  }
});

test("[Issue #13] direct #btnSsCalc and #btnSsPush with empty styles load catalog first and send equal split", async () => {
  const dom = installDom();
  const prevFetch = globalThis.fetch;
  try {
    resetState();
    dom.makeEl("inpSsHorizon", { value: "5" });
    dom.makeEl("inpSsWeight", { value: "70" });

    const planPayloads: Array<Record<string, unknown>> = [];
    const wsPayloads: Array<Record<string, unknown>> = [];
    let catalogLoads = 0;

    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const urlStr = String(url);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (urlStr.includes("/api/workstation/sync-stock")) {
        wsPayloads.push(body);
        return jsonResp({ ok: true });
      }
      if (body.action === "admin.listCatalogStudioAssets") {
        catalogLoads++;
        return jsonResp({
          ok: true,
          data: { styles: THREE_ACTIVE_STYLES, products: [], patterns: [], yarns: [] },
        });
      }
      if (body.action === "admin.liveSafeStockPlan") {
        planPayloads.push(body.payload);
        return jsonResp({ ok: true, data: {} });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    await clickElement({ id: "btnSsCalc" });
    assert.equal(catalogLoads, 1);
    assert.deepEqual(planPayloads[0], {
      horizonDays: 5,
      shareWeights: { "TZ-SASA-01": 70, "TZ-PAPA-01": 15, "TZ-TEST-01": 15 },
    });

    STATE.studioAssets = { styles: [], products: [], patterns: [], yarns: [] };
    STATE.wsOnline = true;
    await clickElement({ id: "btnSsPush" });
    assert.equal(catalogLoads, 2);
    assert.deepEqual(wsPayloads[0], {
      horizonDays: 5,
      shareWeights: { "TZ-SASA-01": 70, "TZ-PAPA-01": 15, "TZ-TEST-01": 15 },
    });
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
  }
});

test("[Issue #13] changing #inpSsWeight updates label[for='inpSsWeight'] live with real split", async () => {
  const dom = installDom();
  try {
    resetState();
    STATE.studioAssets.styles = [...THREE_ACTIVE_STYLES];
    const inp = new MockHTMLInputElement({ id: "inpSsWeight", value: "60" });
    handleGlobalInput({ target: inp });

    assert.equal(STATE.safeStock.sasaWeightPct, 60);
    assert.match(dom.weightLabelEl.textContent, /TZ-PAPA-01 20%、TZ-TEST-01 20%/);
  } finally {
    dom.restore();
  }
});

test("[Issue #13] single active style sends only TZ-SASA-01 without fabricating TZ-PAPA-01 and excludes inactive styles", async () => {
  const dom = installDom();
  const prevFetch = globalThis.fetch;
  try {
    resetState();
    dom.makeEl("inpSsHorizon", { value: "5" });
    dom.makeEl("inpSsWeight", { value: "70" });
    const planPayloads: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.action === "admin.listCatalogStudioAssets") {
        return jsonResp({
          ok: true,
          data: {
            styles: [
              { _id: "TZ-SASA-01", name: "SASA", status: "active" },
              { _id: "TZ-OLD-99", name: "OLD", status: "archived" },
            ],
            products: [],
            patterns: [],
            yarns: [],
          },
        });
      }
      if (body.action === "admin.liveSafeStockPlan") {
        planPayloads.push(body.payload);
        return jsonResp({ ok: true, data: {} });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    await clickElement({ attrs: { "data-open-safestock": "" } });
    assert.match(String(dom.safeStockBody.innerHTML), /当前仅此 1 款在售/);

    await clickElement({ id: "btnSsCalc" });
    assert.deepEqual(planPayloads[0], {
      horizonDays: 5,
      shareWeights: { "TZ-SASA-01": 70 },
    });
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
  }
});
