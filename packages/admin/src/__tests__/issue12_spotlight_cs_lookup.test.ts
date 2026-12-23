import assert from "node:assert/strict";
import test from "node:test";

const [coreMod, viewsMod] = await Promise.all([
  "../f3b3Core.js",
  "../f3b3Views.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const { STATE, resetSensitiveAdminState } = coreMod;
const { renderAll, renderSpotlightBody } = viewsMod;

const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdGVzdCIsInJvbGUiOiJhZG1pbiJ9.sig_test_123";

function installMinimalDom() {
  const els = new Map<string, Record<string, unknown>>();
  const makeEl = (id: string) => {
    const cls = new Set<string>();
    const el: Record<string, unknown> = {
      id,
      innerHTML: "",
      textContent: "",
      value: "",
      hidden: false,
      style: {},
      classList: {
        add: (c: string) => cls.add(c),
        remove: (c: string) => cls.delete(c),
        contains: (c: string) => cls.has(c),
        toggle: (c: string, force?: boolean) =>
          force === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : force ? cls.add(c) : cls.delete(c),
      },
      querySelector: () => null,
    };
    els.set(id, el);
    return el;
  };
  for (const id of ["appRoot", "spotlightBody", "spotlightInput", "toast", "toastText"]) {
    makeEl(id);
  }
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    body: makeEl("body"),
    activeElement: null,
    hidden: false,
    querySelectorAll: () => [],
    contains: () => true,
    getElementById: (id: string) => els.get(id) ?? null,
    querySelector: (sel: string) => (sel.startsWith("#") ? els.get(sel.slice(1)) ?? null : null),
  };
  return {
    appRoot: els.get("appRoot") as { innerHTML: string },
    spotlightBody: els.get("spotlightBody") as { innerHTML: string },
    restore() {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    },
  };
}

test("issue #12: spotlight and CS X-ray render safeProofText copy buttons, Guangdong weaver region, and unassigned 待派单 without hardcoded 江浙沪", () => {
  const dom = installMinimalDom();
  try {
    resetSensitiveAdminState();
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.tab = "cs";
    STATE.csViewMode = "tickets";
    STATE.tickets = [];

    const gdProof = "您好，您的手工定制订单 DY_GD_01（天真宝宝·sasa 挂件 ×1）已由专属手艺人投入手工钩织制作，承接手艺人 广东 · GD26101，完成后将进入质检与封袋发货环节。";
    const gdCard = {
      found: true,
      externalOrderId: "DY_GD_01",
      packageId: "pkg_gd_01",
      packageStatus: "making",
      weaverRegion: "广东",
      weaverNo: "GD26101",
      safeProofText: gdProof,
    };
    STATE.spotlightQuery = "DY_GD_01";
    STATE.spotlightLookupCard = gdCard;
    STATE.csLookupQuery = "DY_GD_01";
    STATE.csLookupCard = gdCard;

    renderSpotlightBody();
    renderAll();

    assert.ok(dom.spotlightBody.innerHTML.includes(`data-copy-inline="${gdProof}"`), "spotlight must render data-copy-inline with safeProofText");
    assert.ok(dom.spotlightBody.innerHTML.includes("复制给买家的进度回复"));
    assert.ok(dom.spotlightBody.innerHTML.includes("手艺人：广东 · GD26101"));
    assert.equal(dom.spotlightBody.innerHTML.includes("江浙沪"), false, "spotlight must never show hardcoded 江浙沪");

    assert.ok(dom.appRoot.innerHTML.includes(`data-copy-txt="${gdProof}"`), "CS X-ray must use safeProofText for data-copy-txt");
    assert.ok(dom.appRoot.innerHTML.includes("<strong>广东 · GD26101</strong>"));
    assert.equal(dom.appRoot.innerHTML.includes("江浙沪"), false, "CS X-ray must never show hardcoded 江浙沪");

    const unassignedProof = "您好，您的手工定制订单 DY_SEED_HOLD_01（天真宝宝·sasa 挂件 ×1）当前处于人工核查与排期协调中，我们正在优先跟进，确认后立即推进履约。";
    const unassignedCard = {
      found: true,
      externalOrderId: "DY_SEED_HOLD_01",
      packageId: "pkg_hold_seed_01",
      packageStatus: "manual_hold",
      safeProofText: unassignedProof,
    };
    STATE.spotlightQuery = "DY_SEED_HOLD_01";
    STATE.spotlightLookupCard = unassignedCard;
    STATE.csLookupQuery = "DY_SEED_HOLD_01";
    STATE.csLookupCard = unassignedCard;

    renderSpotlightBody();
    renderAll();

    assert.ok(dom.spotlightBody.innerHTML.includes(`data-copy-inline="${unassignedProof}"`));
    assert.ok(dom.spotlightBody.innerHTML.includes("手艺人：待派单"), "unassigned spotlight card must render 手艺人：待派单");
    assert.equal(dom.spotlightBody.innerHTML.includes("江浙沪"), false, "unassigned spotlight card must not show 江浙沪");

    assert.ok(dom.appRoot.innerHTML.includes(`data-copy-txt="${unassignedProof}"`));
    assert.ok(dom.appRoot.innerHTML.includes("<strong>待派单</strong>"), "unassigned CS X-ray card must render 待派单");
    assert.equal(dom.appRoot.innerHTML.includes("江浙沪"), false, "unassigned CS X-ray card must not show 江浙沪");
  } finally {
    dom.restore();
    resetSensitiveAdminState();
  }
});
