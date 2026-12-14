import assert from "node:assert/strict";
import test from "node:test";
import { createMockDom, FAKE_ADMIN_JWT, makeClickEvent } from "./_domHarness.ts";

const [coreMod, viewsMod, consoleMod] = await Promise.all([
  "../f3b3Core.js",
  "../f3b3Views.js",
  "../console.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const { STATE, renderQrSvg, resetSensitiveAdminState } = coreMod;
const { renderAll, renderBagStickerQrModalBody } = viewsMod;
const { handleGlobalClick } = consoleMod;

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
  const dom = createMockDom([
    "appRoot", "toast", "toastText", "toastUndo", "toastCloseBtn",
    "bagStickerQrModal", "bagQrTitle", "bagStickerQrBody", "selBagWeaver",
  ]);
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
    STATE.adminToken = FAKE_ADMIN_JWT;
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

    await handleGlobalClick(makeClickEvent({
      attrs: { "data-reset-cancelled-pickup": "pkg_0mxmvzemv1ba175cac0", "data-tracking-no": "321524506485241" },
    }));
    const resetCall = calledActions.find((c) => c.action === "admin.resetCancelledDouyinPickup");
    assert.ok(resetCall, "expected admin.resetCancelledDouyinPickup call");
    assert.equal(resetCall.payload.packageId, "pkg_0mxmvzemv1ba175cac0");
    assert.equal(resetCall.payload.trackingNo, "321524506485241");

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

    await handleGlobalClick(makeClickEvent({ id: "btnViewUnusedBagStickers" }));
    assert.equal(dom.els.get("bagStickerQrModal").open, true);
    assert.match(dom.els.get("bagStickerQrBody").innerHTML, /ZJ26101-B261211-003/);
    assert.match(dom.els.get("bagStickerQrBody").innerHTML, /<svg /);

    await handleGlobalClick(makeClickEvent({ attrs: { "data-pick-bag-qr": "ZJ26101-B261211-004" } }));
    renderBagStickerQrModalBody();
    assert.equal(STATE.bagStickerModal.selectedCode, "ZJ26101-B261211-004");
    assert.match(dom.els.get("bagStickerQrBody").innerHTML, /aria-label="袋码二维码 ZJ26101-B261211-004"/);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
  }
});
