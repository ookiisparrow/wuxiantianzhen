import assert from "node:assert/strict";
import test from "node:test";

const [coreMod, viewsMod, consoleMod] = await Promise.all([
  "../f3b3Core.js",
  "../f3b3Views.js",
  "../console.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const { STATE, renderQrSvg, resetSensitiveAdminState } = coreMod;
const { renderAll, renderBagStickerQrModalBody } = viewsMod;
const { handleGlobalClick } = consoleMod;

const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdGVzdCIsInJvbGUiOiJhZG1pbiJ9.sig_test_123";

function installMiniDom() {
  const els = new Map<string, any>();
  const makeEl = (id: string) => {
    const attrs = new Map<string, string>();
    const cls = new Set<string>();
    const el: any = {
      id,
      innerHTML: "",
      textContent: "",
      value: "",
      disabled: false,
      open: false,
      hidden: false,
      style: {},
      dataset: {},
      className: "",
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
      hasAttribute(k: string) { return attrs.has(k); },
      getAttributeNames() { return [...attrs.keys()]; },
      addEventListener() {},
      classList: { add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c), contains: (c: string) => cls.has(c) },
      contains: () => false,
      focus() {},
      showModal() { this.open = true; },
      close() { this.open = false; },
      closest() { return null; },
    };
    els.set(id, el);
    return el;
  };
  for (const id of [
    "appRoot", "toast", "toastText", "toastUndo", "toastCloseBtn",
    "bagStickerQrModal", "bagQrTitle", "bagStickerQrBody", "selBagWeaver",
  ]) {
    makeEl(id);
  }
  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = {
    body: { classList: { toggle() {}, add() {}, remove() {} } },
    getElementById: (id: string) => els.get(id) ?? null,
    contains: () => false,
    activeElement: null,
  };
  return {
    els,
    restore() { (globalThis as any).document = prevDoc; },
  };
}

function makeClickButton(opts: { id?: string; attrs?: Record<string, string> }) {
  const attrs = new Map<string, string>(Object.entries(opts.attrs || {}));
  const btn: any = {
    id: opts.id || "",
    disabled: false,
    dataset: {},
    textContent: "",
    hasAttribute: (k: string) => attrs.has(k),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    getAttributeNames: () => [...attrs.keys()],
    closest: (sel: string) => (sel.includes("button") ? btn : null),
  };
  return { target: btn };
}

test("P1-3: renderQrSvg generates crisp SVG and handles empty / overlong payloads", () => {
  const svg = renderQrSvg("ZJ26101-B261211-002", 220);
  assert.match(svg, /^<svg /);
  assert.match(svg, /viewBox="0 0 33 33"/);
  assert.match(svg, /<path fill="#111" d="M/);
  assert.match(svg, /aria-label="袋码二维码 ZJ26101-B261211-002"/);

  assert.match(renderQrSvg(""), /暂无二维码内容/);
  assert.match(renderQrSvg("X".repeat(120)), /二维码内容过长/);
});

test("P0-1 & P1-3 UI: renders scheduledPickupStrip reset action and unused bag sticker QR modal", async () => {
  const dom = installMiniDom();
  const prevFetch = globalThis.fetch;
  const calledActions: Array<{ action: string; payload: any }> = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    const body = JSON.parse(String(init?.body || "{}"));
    calledActions.push({ action: body.action, payload: body.payload });
    if (body.action === "admin.resetCancelledDouyinPickup") {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          data: { reset: true, alreadyReset: false, packageId: body.payload.packageId, voidedTrackingNo: body.payload.trackingNo },
        }),
      } as Response;
    }
    if (body.action === "admin.listWeaverUnusedBagStickers") {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          data: {
            weaverId: "usr_w1",
            weaverNo: "ZJ26101",
            realName: "林巧手",
            unusedCount: 2,
            items: [
              { code: "ZJ26101-B261211-003", batchId: "B261211", createdAt: 100 },
              { code: "ZJ26101-B261211-004", batchId: "B261211", createdAt: 200 },
            ],
          },
        }),
      } as Response;
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, data: { readyPackages: [], doudianDispatchGroups: [] } }),
    } as Response;
  }) as typeof fetch;

  try {
    resetSensitiveAdminState();
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.tab = "inbox";
    STATE.overview = {
      doudianDispatchGroups: [{
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        unscheduledPackageCount: 0,
        packages: [{
          packageId: "pkg_0mxmvzemv1ba175cac0",
          externalOrderIds: ["6932425771616600012"],
          bagQrCode: "ZJ26101-B261211-002",
          trackingNo: "321524506485241",
          shipmentStatus: "pickup_scheduled",
        }],
      }],
      manualHoldPackages: [],
      coolingOrders: [],
    };

    renderAll();
    const inboxHtml = dom.els.get("appRoot").innerHTML;
    assert.match(inboxHtml, /id="scheduledPickupStrip"/);
    assert.match(inboxHtml, /data-reset-cancelled-pickup="pkg_0mxmvzemv1ba175cac0"/);
    assert.match(inboxHtml, /data-tracking-no="321524506485241"/);

    // Clicking reset button (without confirmModal in mini DOM -> direct exec)
    await handleGlobalClick(makeClickButton({
      attrs: { "data-reset-cancelled-pickup": "pkg_0mxmvzemv1ba175cac0", "data-tracking-no": "321524506485241" },
    }));
    const resetCall = calledActions.find((c) => c.action === "admin.resetCancelledDouyinPickup");
    assert.ok(resetCall, "expected admin.resetCancelledDouyinPickup call");
    assert.equal(resetCall.payload.packageId, "pkg_0mxmvzemv1ba175cac0");
    assert.equal(resetCall.payload.trackingNo, "321524506485241");

    // Settings weaver tab shows unused bag sticker QR button
    STATE.tab = "settings";
    STATE.settingsSection = "weaver";
    STATE.bagBindWeaver = "usr_w1";
    STATE.settings = {
      bagStickers: {
        bagStockTotal: 2,
        lowStockThreshold: 10,
        weavers: [{ weaverId: "usr_w1", weaverNo: "ZJ26101", realName: "林巧手", unusedCount: 2 }],
        lowStockQueue: [],
      },
    };
    dom.els.get("selBagWeaver").value = "usr_w1";
    renderAll();
    assert.match(dom.els.get("appRoot").innerHTML, /id="btnViewUnusedBagStickers"/);

    // Click view unused bag stickers -> opens modal with QR SVG
    await handleGlobalClick(makeClickButton({ id: "btnViewUnusedBagStickers" }));
    assert.equal(dom.els.get("bagStickerQrModal").open, true);
    assert.match(dom.els.get("bagStickerQrBody").innerHTML, /ZJ26101-B261211-003/);
    assert.match(dom.els.get("bagStickerQrBody").innerHTML, /<svg /);

    // Click second bag sticker code -> switches displayed QR
    await handleGlobalClick(makeClickButton({ attrs: { "data-pick-bag-qr": "ZJ26101-B261211-004" } }));
    renderBagStickerQrModalBody();
    assert.equal(STATE.bagStickerModal.selectedCode, "ZJ26101-B261211-004");
    assert.match(dom.els.get("bagStickerQrBody").innerHTML, /aria-label="袋码二维码 ZJ26101-B261211-004"/);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
  }
});
