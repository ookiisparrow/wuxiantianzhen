import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";

const [csvMod, coreMod, viewsMod, consoleMod] = await Promise.all([
  "../sharedDoudianCsvParse.js", "../f3b3Core.js", "../f3b3Views.js", "../console.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const { mapDouyinOrderRows, parseSpreadsheetBytes } = csvMod;
const { STATE, resetSensitiveAdminState, syncAdminUserFromToken } = coreMod;
const { renderAll, renderWorkstationExceptionActions } = viewsMod;
const { buildProductXlsxSpec, buildStockXlsxTargets } = consoleMod;

const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdGVzdCIsInJvbGUiOiJhZG1pbiJ9.sig_test_r5";

function buildZipBytes(entries: Array<{ name: string; content: Buffer | string; encrypted?: boolean }>): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const raw = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, "utf8");
    const comp = zlib.deflateRawSync(raw);
    const flags = e.encrypted ? 0x0001 : 0x0000;
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, comp);
    centralParts.push(central);
    offset += local.length + comp.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localParts, cdBuf, eocd]));
}

function installMinimalDom() {
  const els = new Map<string, any>();
  const makeEl = (id: string) => {
    const el = { id, innerHTML: "", textContent: "", value: "", open: false, style: {} as Record<string, string>, classList: { add() {}, remove() {}, toggle() {} }, showModal() {}, close() {}, querySelector: () => null };
    els.set(id, el);
    return el;
  };
  for (const id of ["appRoot", "toast", "toastText", "toastUndo", "toastCloseBtn"]) makeEl(id);
  const bodyEl = makeEl("body");
  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = { body: bodyEl, getElementById: (id: string) => els.get(id) ?? null, querySelector: () => null, querySelectorAll: () => [] };
  return { appRoot: els.get("appRoot"), restore: () => { (globalThis as any).document = prevDoc; } };
}

test("R5-M1 & M8: browser parser unpacks .zip shards, rejects encrypted .zip, parses saleMode & fractional deadlines & order-row aftersaleStatus", async () => {
  const shard1 = "子订单编号,主订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号,订单类型,承诺发货时间,售后状态\n6965000000000060001,6965000000000060099,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001,预售订单,2026-12-18 23:59:59.500,\n";
  const shard2 = "子订单编号,主订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号,订单类型,承诺发货时间,售后状态\n6965000000000060002,6965000000000060099,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001,普通现货,2026-12-18 12:00:00.123,退款中\n";
  const zipBytes = buildZipBytes([
    { name: "orders_part1.csv", content: shard1 },
    { name: "orders_part2.csv", content: shard2 },
  ]);
  const table = await parseSpreadsheetBytes(zipBytes);
  const mapped = mapDouyinOrderRows(table);
  assert.equal(mapped.errors.length, 0);
  assert.equal(mapped.rows.length, 2);
  assert.equal(mapped.rows[0].saleMode, "presale");
  assert.equal(typeof mapped.rows[0].promisedShipDeadlineAt, "number");
  assert.equal(mapped.rows[1].saleMode, "spot");
  assert.equal(mapped.rows[1].aftersaleHoldStage, "pending_review");

  const encZip = buildZipBytes([{ name: "orders.csv", content: shard1, encrypted: true }]);
  await assert.rejects(() => parseSpreadsheetBytes(encZip), /加密|密码/);
});

test("R5-M8: buildProductXlsxSpec apportions -CUST stock, buildStockXlsxTargets enriches productId/currentShelfStock, and f3b3Views renders 解除暂挂, offline cloud webhook & context-aware dispatch_blocked", () => {
  // -CUST stock apportionment when plan only has base SKU
  const spec = buildProductXlsxSpec(
    { skuCode: "TZ-SASA-01", title: "测试挂件", priceFen: 5800, enableCustomEmbroiderySku: true, customEmbroideryExtraFen: 1000, shipMode: { kind: "presale", days: 5 }, publishAction: "save_draft" },
    { "TZ-SASA-01": { totalSafeQty: 11 } },
  );
  assert.equal(spec.skus[0].initialSafeStock, 6);
  assert.equal(spec.skus[1].initialSafeStock, 5);
  assert.equal(spec.skus[0].initialSafeStock + spec.skus[1].initialSafeStock, 11);

  const dom = installMinimalDom();
  try {
    resetSensitiveAdminState();
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    syncAdminUserFromToken();
    STATE.wsOnline = false;
    STATE.studioAssets.styles = [
      { _id: "TZ-SASA-01", doudianProductId: "3858465159429357869", autoSyncDoudianStock: true, status: "active" },
    ];
    STATE.wsSnapshot = {
      lastStockSync: { details: [{ skuCode: "TZ-SASA-01", currentShelfStock: 9 }] },
    };
    const targets = buildStockXlsxTargets({ "TZ-SASA-01": { totalSafeQty: 5 } });
    assert.deepEqual(targets, [{ skuCode: "TZ-SASA-01", targetStock: 5, productId: "3858465159429357869", allowAutoIncrease: true, currentShelfStock: 9 }]);

    // dispatch_blocked without weaverId routes by context (reconcile vs hotfolder vs address)
    assert.match(renderWorkstationExceptionActions({ id: "ex1", kind: "dispatch_blocked", sourcePhase: "reconciling", detail: "对账运单未匹配" }), /data-wave="reconcile"/);
    assert.match(renderWorkstationExceptionActions({ id: "ex2", kind: "dispatch_blocked", sourcePhase: "sync_orders", detail: "热文件夹缺少配对售后表" }), /data-ws-action="scan-hotfolder"/);
    assert.match(renderWorkstationExceptionActions({ id: "ex3", kind: "dispatch_blocked", detail: "地址不完整" }), /data-settings-sec="weaver"/);

    // Inbox renders 解除暂挂 (data-release-hold-pkg) on manual_hold packages & dispatchCard strip
    STATE.tab = "inbox";
    STATE.overview = {
      manualHoldPackages: [{ _id: "pkg_hold_r5", orderIds: ["ord_1"], externalOrderIds: ["6965000000000060055"], manualHoldReason: "运营暂挂核查" }],
      doudianDispatchGroups: [],
      coolingOrders: [],
    };
    STATE.tasks = [{ id: "hold:pkg_hold_r5", kind: "manual_hold", title: "包裹暂挂", sub: "核对后可解除", primaryLabel: "改派其他人", raw: { _id: "pkg_hold_r5" } }];
    renderAll();
    assert.match(dom.appRoot.innerHTML, /data-release-hold-pkg="pkg_hold_r5"/);
    assert.match(dom.appRoot.innerHTML, /解除暂挂/);

    // Offline cloud-first alert webhook editing remains enabled when adminToken is present
    STATE.tab = "settings";
    STATE.settingsSection = "auto";
    STATE.settings = { alertWebhook: { source: "db", hasUrl: true, enabled: true, maskedUrl: "https://open.feishu.cn/.../****" } };
    renderAll();
    assert.doesNotMatch(dom.appRoot.innerHTML, /id="inpWsAlertWebhook"[^>]*disabled/);
    assert.doesNotMatch(dom.appRoot.innerHTML, /id="btnSaveAlertWebhook"[^>]*disabled/);
    assert.match(dom.appRoot.innerHTML, /id="btnTestAlertWebhook"[^>]*disabled/);
  } finally {
    dom.restore();
    resetSensitiveAdminState();
  }
});
