import assert from "node:assert/strict";
import test from "node:test";
import { FAKE_ADMIN_JWT, createMockDom, makeClickEvent } from "./_domHarness.ts";

const [coreMod, viewsMod, helpersMod, safeHtmlMod, consoleMod] = await Promise.all([
  "../f3b3Core.js",
  "../f3b3Views.js",
  "../views/viewHelpers.js",
  "../safeHtml.js",
  "../console.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const { STATE, resetSensitiveAdminState } = coreMod;
const { renderAll } = viewsMod;
const { labeledInput } = helpersMod;
const { html, renderSafeHtml } = safeHtmlMod;
const { handleGlobalClick } = consoleMod;

test("Product Studio removes hidden .sr-only switch checkboxes and toggles via role=switch with aria-labelledby", async () => {
  const dom = createMockDom(["appRoot", "toast", "toastText", "marginBarMount", "yarnPoolGuardMount", "titleByteBadge", "yarnCostBadge"]);
  const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
  const mem = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, String(v)); },
    removeItem: (k: string) => { mem.delete(k); },
  };
  try {
    resetSensitiveAdminState();
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_ADMIN_JWT;
    STATE.tab = "product";
    STATE.prod.enableCustom = false;
    STATE.prod.isZeroProfitSku = false;
    STATE.prod.autoSyncDoudianStock = true;
    renderAll();

    const html0 = String(dom.els.get("appRoot")?.innerHTML || "");
    assert.doesNotMatch(html0, /<input[^>]*type="checkbox"[^>]*class="sr-only"/);
    assert.doesNotMatch(html0, /<input[^>]*id="chkProd(?:Custom|ZeroProfit|AutoSyncStock)"/);

    for (const [lblId, switchKey, expectedChecked] of [
      ["lblProdCustom", "chkProdCustom", "false"],
      ["lblProdZero", "chkProdZeroProfit", "false"],
      ["lblProdAutoSyncStock", "chkProdAutoSyncStock", "true"],
    ] as const) {
      assert.match(html0, new RegExp(`<span id="${lblId}" class="grouped-row-label">`));
      assert.match(
        html0,
        new RegExp(`<button type="button" role="switch" aria-checked="${expectedChecked}" aria-labelledby="${lblId}" data-prod-switch="${switchKey}"`),
      );
    }

    await handleGlobalClick(makeClickEvent({ attrs: { "data-prod-switch": "chkProdCustom" } }));
    assert.equal(STATE.prod.enableCustom, true);
    const htmlAfterCustom = String(dom.els.get("appRoot")?.innerHTML || "");
    assert.match(htmlAfterCustom, /aria-checked="true" aria-labelledby="lblProdCustom" data-prod-switch="chkProdCustom"/);
    assert.match(htmlAfterCustom, /id="inpProdCustomExtra"/);

    await handleGlobalClick(makeClickEvent({ attrs: { "data-prod-switch": "chkProdZeroProfit" } }));
    assert.equal(STATE.prod.isZeroProfitSku, true);
    const htmlAfterZero = String(dom.els.get("appRoot")?.innerHTML || "");
    assert.match(htmlAfterZero, /aria-checked="true" aria-labelledby="lblProdZero" data-prod-switch="chkProdZeroProfit"/);
    assert.match(htmlAfterZero, /零利润款结余/);

    await handleGlobalClick(makeClickEvent({ attrs: { "data-prod-switch": "chkProdAutoSyncStock" } }));
    assert.equal(STATE.prod.autoSyncDoudianStock, false);
    const htmlAfterStock = String(dom.els.get("appRoot")?.innerHTML || "");
    assert.match(htmlAfterStock, /aria-checked="false" aria-labelledby="lblProdAutoSyncStock" data-prod-switch="chkProdAutoSyncStock"/);
  } finally {
    if (prevStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
    else (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    dom.restore();
  }
});

test("shared labeledInput helper emits visible labels by default and supports explicit srOnlyLabel mode", () => {
  const visible = renderSafeHtml(labeledInput(
    "inpSampleVisible",
    "示例字段",
    html`<input id="inpSampleVisible" class="grouped-input" value="abc" placeholder="请输入" />`,
  ));
  assert.match(visible, /<div class="inline-fld"><label for="inpSampleVisible" class="inline-fld-lbl">示例字段<\/label><input id="inpSampleVisible" class="grouped-input" value="abc" placeholder="请输入" \/><\/div>/);

  const srOnly = renderSafeHtml(labeledInput(
    "inpSampleSr",
    "仅读屏标签",
    html`<input id="inpSampleSr" class="f1" value="" />`,
    { srOnlyLabel: true },
  ));
  assert.match(srOnly, /^<label for="inpSampleSr" class="sr-only">仅读屏标签<\/label><input id="inpSampleSr" class="f1" value="" \/>$/);
});

test("all 7 migrated inline inputs render explicit <label for> paired with preserved DOM IDs", () => {
  const dom = createMockDom(["appRoot", "toast", "toastText"]);
  try {
    resetSensitiveAdminState();
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_ADMIN_JWT;

    // 1. Aftersale kanban: #asTrack_${pid}
    STATE.tab = "cs";
    STATE.csViewMode = "aftersales";
    STATE.overview = {
      aftersaleCases: [{ packageId: "pkg_as_1", aftersaleState: "signed_return_pending", status: "signed", aftersaleReturnTrackingNo: "YT123" }],
      returnStationItems: [],
      pendingRefunds: [],
    };
    renderAll();
    const aftersaleHtml = String(dom.els.get("appRoot")?.innerHTML || "");
    assert.match(aftersaleHtml, /<label for="asTrack_pkg_as_1"[^>]*>[^<]+<\/label><input id="asTrack_pkg_as_1"/);

    // 2. CS X-ray lookup: #inpCsLookupOrder
    STATE.csViewMode = "tickets";
    STATE.csLookupQuery = "DY999";
    renderAll();
    const csHtml = String(dom.els.get("appRoot")?.innerHTML || "");
    assert.match(csHtml, /<label for="inpCsLookupOrder"[^>]*>[^<]+<\/label><input id="inpCsLookupOrder"[^>]*value="DY999"/);

    // 3. Settings > weaver: #inpPeopleSearch (visible label)
    STATE.tab = "settings";
    STATE.settingsSection = "weaver";
    STATE.peopleSearch = "阿芳";
    renderAll();
    const weaverHtml = String(dom.els.get("appRoot")?.innerHTML || "");
    assert.match(weaverHtml, /<label for="inpPeopleSearch" class="inline-fld-lbl">[^<]+<\/label><input id="inpPeopleSearch"[^>]*value="阿芳"/);

    // 4-6. Settings > money (finance): #inpResale_${rid}, #inpClaim_${cid}, #inpClaimRef_${cid} (visible labels)
    STATE.settingsSection = "money";
    STATE.overview = {
      returnStationItems: [{ _id: "ret_01", packageId: "pkg_r1", returnBalanceFen: 1500 }],
      pendingCourierClaims: [{ _id: "clm_01", packageId: "pkg_c1" }],
      pendingRefunds: [],
    };
    renderAll();
    const moneyHtml = String(dom.els.get("appRoot")?.innerHTML || "");
    assert.match(moneyHtml, /<label for="inpResale_ret_01" class="inline-fld-lbl">[^<]+<\/label><input id="inpResale_ret_01"/);
    assert.match(moneyHtml, /<label for="inpClaim_clm_01" class="inline-fld-lbl">[^<]+<\/label><input id="inpClaim_clm_01"/);
    assert.match(moneyHtml, /<label for="inpClaimRef_clm_01" class="inline-fld-lbl">[^<]+<\/label><input id="inpClaimRef_clm_01"/);

    // 7. Settings > device: #inpDevName (visible label)
    STATE.settingsSection = "device";
    STATE.newDeviceName = "工作室主电脑";
    renderAll();
    const devHtml = String(dom.els.get("appRoot")?.innerHTML || "");
    assert.match(devHtml, /<label for="inpDevName" class="inline-fld-lbl">[^<]+<\/label><input id="inpDevName"[^>]*value="工作室主电脑"/);
  } finally {
    dom.restore();
  }
});
