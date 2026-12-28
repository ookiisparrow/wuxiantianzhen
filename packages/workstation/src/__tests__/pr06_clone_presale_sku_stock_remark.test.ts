import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { parseSpreadsheetBytes, type DoudianListingDraftSpec } from "@wxtz/shared";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { DoudianOpenApiDriver, type DoudianOpenApiTransport } from "../drivers/openApiDriver.ts";
import { DOM_HELPERS_JS } from "../ego/inPageSnippets.ts";
import {
  evalEditAndSaveStockDrawer,
  evalFillAndReadbackCloneSkus,
  evalPrefillAddressModal,
  evalSelectShipMode,
} from "../ego/in-page/listingAndAddressDom.ts";
import { createProductFromTemplateOp, syncCloudSettingsOp } from "../engine/scheduleAndDispatchOps.ts";
import { runProductCloneWriter } from "../writers/productCloneWriter.ts";
import { makeAftersaleJson, makeMockCloud, makeTransport, withTestBrowserLock } from "./_helpers.ts";

function makePresaleSpec(days = 14): DoudianListingDraftSpec {
  return {
    skuCode: "TZ-PR06-CLONE",
    templateProductId: "3858030749064233873",
    leafCategoryId: "1000005698",
    title: "原创手工钩织毛线挂件成人收藏摆件",
    mainImagePaths: [],
    detailImagePaths: [],
    shipMode: { kind: "presale", days },
    skus: [{ skuCode: "TZ-PR06-CLONE", priceFen: 5800, initialSafeStock: 4 }],
    publishAction: "submit_publish",
    applicableAge: "14岁及以上",
  };
}

test("[PR06 #4] OpenApiDriver expands shop_order_list[].sku_order_list[] + post_addr and isolates whole poisoned parent", async () => {
  const committedOrders: Array<Record<string, unknown>> = [];
  const cloud = makeMockCloud({
    "admin.commitDouyinCsv": (p) => {
      committedOrders.push(...((p.orderRows as Array<Record<string, unknown>>) ?? []));
      return {
        createdPackages: committedOrders.length,
        mergedOrders: 0,
        cancelledPreMake: 0,
      };
    },
  });

  const transport: DoudianOpenApiTransport = {
    async call<T>(method: string): Promise<T> {
      if (method === "order.searchList") {
        return {
          shop_order_list: [
            {
              order_id: "P_HEALTHY_001",
              post_addr: { province: { name: "浙江省" }, city: { name: "杭州市" } },
              mask_post_receiver: "林*",
              mask_post_tel: "138****1234",
              buyer_words: "请包装仔细",
              sku_order_list: [
                { order_id: "C_H1", code: "TZ-SASA-01", item_num: 1, pay_amount: 5800, presell_type: 1 },
                { order_id: "C_H2", out_sku_id: "TZ-PAPA-01", item_num: 2, pay_amount: 11600, presell_type: 1 },
              ],
            },
            {
              order_id: "P_POISON_002",
              post_addr: { province: { name: "江苏省" }, city: { name: "苏州市" } },
              sku_order_list: [
                { order_id: "C_P1_GOOD", code: "TZ-SASA-01", item_num: 1, pay_amount: 5800 },
                { order_id: "C_P2_BAD", code: "", item_num: 1, pay_amount: 5800 },
              ],
            },
          ],
          total: 2,
        } as T;
      }
      return { items: [], total: 0 } as T;
    },
  };

  const driver = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    transport,
    cloud,
  });
  const res = await driver.pullOrdersAndAftersales();
  assert.equal(res.ordersCount, 2);
  assert.deepEqual(
    committedOrders.map((r) => [r.externalOrderId, r.parentExternalOrderId, r.skuCode, r.qty, r.province, r.city]),
    [
      ["C_H1", "P_HEALTHY_001", "TZ-SASA-01", 1, "浙江省", "杭州市"],
      ["C_H2", "P_HEALTHY_001", "TZ-PAPA-01", 2, "浙江省", "杭州市"],
    ],
  );
  // Good child C_P1_GOOD of poisoned parent P_POISON_002 must NEVER be committed!
  assert.equal(committedOrders.some((r) => r.externalOrderId === "C_P1_GOOD"), false);
  assert.deepEqual(res.missingSkuOrderIds, ["P_POISON_002"]);
});

test("[PR06 #4] syncCloudSettingsOp refuses switching to doudian_openapi when legalEntityId is sole_prop", async () => {
  const switched: string[] = [];
  const logs: string[] = [];
  const makeCtx = (legalEntityId: "sole_prop" | "ltd", initialDriver: "ego_cdp" | "doudian_openapi" = "ego_cdp") => ({
    st: {
      cloud: makeMockCloud({
        "admin.getSettingsSnapshot": () => ({
          doudian: { driver: "doudian_openapi", shipPolicy: "dual", presaleCoolMin: 120, spotCoolMin: 30 },
          entity: { legalEntityId },
        }),
      }),
      config: { channelDriver: initialDriver } as { channelDriver: "ego_cdp" | "doudian_openapi" },
      cloudSettings: undefined as unknown,
      lastCloudSettingsSyncedAt: 0,
    },
    deps: {
      nowFn: () => 1_764_200_000_000,
      opts: {
        adapter: { setActiveDriver: (d: string) => { switched.push(d); } },
        onConfigPersist: () => undefined,
        onCloudSettingsPersist: () => undefined,
      },
    },
    getConfig: () => ({}),
    log: (_lvl: string, txt: string) => { logs.push(txt); },
    emit: () => undefined,
  });

  // Under sole_prop: must refuse doudian_openapi and force ego_cdp
  const soleCtx = makeCtx("sole_prop", "doudian_openapi");
  await syncCloudSettingsOp(soleCtx as never);
  assert.equal(soleCtx.st.config.channelDriver, "ego_cdp");
  assert.deepEqual(switched, ["ego_cdp"]);
  assert.ok(logs.some((l) => /sole_prop|个体|禁止|ego_cdp/.test(l)));

  // Under ltd: switching to doudian_openapi succeeds
  switched.length = 0;
  const ltdCtx = makeCtx("ltd", "ego_cdp");
  await syncCloudSettingsOp(ltdCtx as never);
  assert.equal(ltdCtx.st.config.channelDriver, "doudian_openapi");
  assert.deepEqual(switched, ["doudian_openapi"]);
});

test("[PR06 #5 & #8] productCloneWriter enforces presale shipMode + days readback and auto-binds productId", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pr06-clone-"));
  try {
    const locators = loadEffectiveLocators();
    const spec = makePresaleSpec(14);

    // 1. If page readback shows spot instead of presale -> abort fail-closed to XlsxFallback
    const spotMismatch = await withTestBrowserLock((lockToken) =>
      runProductCloneWriter(spec, {
        locators,
        lockToken,
        fallbackOutputDir: tmpDir,
        transport: makeTransport({
          async executeCloneListing() {
            return {
              ok: true,
              mode: "SubmittedForReview",
              productId: "3858999900001",
              checkPassed: true,
              checkMessages: [],
              readback: {
                title: spec.title,
                skuCodes: ["TZ-PR06-CLONE"],
                pricesFen: [5800],
                stocks: [4],
                shipModeKind: "spot",
                presaleDays: null,
              },
            };
          },
        }),
      }),
    );
    assert.equal(spotMismatch.ok, false);
    assert.equal(spotMismatch.mode, "XlsxFallback");
    assert.ok((spotMismatch.warnings ?? []).some((w) => /预售|发货模式/.test(w)));

    // 2. If page readback shows wrong presale days (5 != 14) -> abort fail-closed
    const daysMismatch = await withTestBrowserLock((lockToken) =>
      runProductCloneWriter(spec, {
        locators,
        lockToken,
        fallbackOutputDir: tmpDir,
        transport: makeTransport({
          async executeCloneListing() {
            return {
              ok: true,
              mode: "SubmittedForReview",
              productId: "3858999900002",
              checkPassed: true,
              checkMessages: [],
              readback: {
                title: spec.title,
                skuCodes: ["TZ-PR06-CLONE"],
                pricesFen: [5800],
                stocks: [4],
                shipModeKind: "presale",
                presaleDays: 5,
              },
            };
          },
        }),
      }),
    );
    assert.equal(daysMismatch.ok, false);
    assert.equal(daysMismatch.mode, "XlsxFallback");

    // 3. When readback matches presale 14d AND productId returned -> auto-binds via admin.bindStyleDoudianProduct
    const boundCalls: Array<Record<string, unknown>> = [];
    const cloud = makeMockCloud({
      "admin.bindStyleDoudianProduct": (p) => {
        boundCalls.push(p);
        return { _id: p.skuCode, doudianProductId: p.doudianProductId };
      },
    });
    const okRes = await withTestBrowserLock((lockToken) =>
      runProductCloneWriter(spec, {
        locators,
        lockToken,
        fallbackOutputDir: tmpDir,
        cloud,
        transport: makeTransport({
          async executeCloneListing() {
            return {
              ok: true,
              mode: "SubmittedForReview",
              productId: "3858999914001",
              checkPassed: true,
              checkMessages: [],
              readback: {
                title: spec.title,
                skuCodes: ["TZ-PR06-CLONE"],
                pricesFen: [5800],
                stocks: [4],
                shipModeKind: "presale",
                presaleDays: 14,
              },
            };
          },
        }),
      }),
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.productId, "3858999914001");
    assert.equal(boundCalls.length, 1);
    assert.equal(boundCalls[0]!.skuCode, "TZ-PR06-CLONE");
    assert.equal(boundCalls[0]!.doudianProductId, "3858999914001");

    // 4. Also verify createProductFromTemplateOp binds productId automatically on engine level
    boundCalls.length = 0;
    const engineCtx = {
      st: { cloud },
      deps: {
        opts: {
          adapter: {
            async createProductFromTemplate() {
              return {
                ok: true,
                driver: "doudian_openapi" as const,
                mode: "SubmittedForReview" as const,
                productId: "3858999914002",
                readbackVerified: {
                  title: spec.title,
                  skuCodes: ["TZ-PR06-CLONE"],
                  pricesFen: [5800],
                  stocks: [4],
                  shipModeKind: "presale" as const,
                  presaleDays: 14,
                },
              };
            },
          },
        },
      },
      assertNotRiskPaused: () => undefined,
      runExclusive: async (_p: string, _t: string, fn: (tok: unknown) => Promise<unknown>) => fn({ __brand: "BrowserLockToken" }),
      ensureCloudEnvStageResolved: async () => undefined,
      ensureLiveShopIdentity: async () => undefined,
      resolveListingDraftTemplate: (draft: DoudianListingDraftSpec) => draft,
      assertEngineWriteAllowed: () => undefined,
      pushException: () => undefined,
      log: () => undefined,
    };
    await createProductFromTemplateOp(engineCtx as never, spec);
    assert.equal(boundCalls.length, 1);
    assert.equal(boundCalls[0]!.doudianProductId, "3858999914002");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("[PR06 #8] stock drawer requires exact SKU match (no single-row blind fallback) and address modal fails closed on missing remark or unknown non-empty input", async () => {
  // Minimal DOM harness for evaluating listingAndAddressDom in-page snippets
  class FakeEl {
    tagName: string;
    className = "";
    innerText = "";
    textContent = "";
    value = "";
    type = "text";
    attrs = new Map<string, string>();
    children: FakeEl[] = [];
    parentElement: FakeEl | null = null;
    clicked = false;
    constructor(tag: string, init?: { className?: string; text?: string; value?: string; type?: string; attrs?: Record<string, string> }) {
      this.tagName = tag.toUpperCase();
      if (init?.className) this.className = init.className;
      if (init?.text !== undefined) { this.innerText = init.text; this.textContent = init.text; }
      if (init?.value !== undefined) this.value = init.value;
      if (init?.type) this.type = init.type;
      if (init?.attrs) for (const [k, v] of Object.entries(init.attrs)) this.attrs.set(k, v);
    }
    append(...kids: FakeEl[]) {
      for (const k of kids) { k.parentElement = this; this.children.push(k); }
      return this;
    }
    getAttribute(k: string) { return this.attrs.get(k) ?? null; }
    getBoundingClientRect() { return { width: 120, height: 32, left: 0, top: 0 }; }
    click() { this.clicked = true; }
    focus() {}
    dispatchEvent() { return true; }
    matches(sel: string): boolean {
      for (const part of sel.split(",").map((s) => s.trim()).filter(Boolean)) {
        if (this.matchSingle(part)) return true;
      }
      return false;
    }
    private matchSingle(part: string): boolean {
      const tokens = part.trim().split(/\s+/);
      const leaf = tokens[tokens.length - 1]!;
      if (!this.matchAtomic(leaf)) return false;
      if (tokens.length === 1) return true;
      let cur = this.parentElement;
      for (let i = tokens.length - 2; i >= 0; i--) {
        while (cur && !cur.matchAtomic(tokens[i]!)) cur = cur.parentElement;
        if (!cur) return false;
        cur = cur.parentElement;
      }
      return true;
    }
    private matchAtomic(atom: string): boolean {
      let rest = atom;
      const attrChecks: Array<{ k: string; op?: string; v?: string }> = [];
      rest = rest.replace(/\[([^=\]]+)(?:([*^$]?=)["']?([^"'\]]*)["']?)?\]/g, (_m, k, op, v) => {
        attrChecks.push({ k, op, v });
        return "";
      });
      const classes: string[] = [];
      rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_m, c) => { classes.push(c); return ""; });
      if (rest && rest !== "*" && this.tagName !== rest.toUpperCase()) return false;
      for (const c of classes) if (!this.className.split(/\s+/).includes(c)) return false;
      for (const a of attrChecks) {
        const actual = a.k === "type" ? this.type : a.k === "class" ? this.className : (this.attrs.get(a.k) ?? "");
        if (!a.op) { if (!actual && !this.attrs.has(a.k)) return false; }
        else if (a.op === "=") { if (actual !== a.v) return false; }
        else if (a.op === "*=") { if (!actual.includes(a.v ?? "")) return false; }
      }
      return true;
    }
    querySelectorAll(sel: string): FakeEl[] {
      const out: FakeEl[] = [];
      const walk = (node: FakeEl) => {
        for (const ch of node.children) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel: string): FakeEl | null { return this.querySelectorAll(sel)[0] ?? null; }
    closest(sel: string): FakeEl | null {
      let cur: FakeEl | null = this;
      while (cur) { if (cur.matches(sel)) return cur; cur = cur.parentElement; }
      return null;
    }
  }
  class FakeInput extends FakeEl {
    constructor(init?: ConstructorParameters<typeof FakeEl>[1]) { super("input", init); }
  }
  class FakeTextarea extends FakeEl {
    constructor(init?: ConstructorParameters<typeof FakeEl>[1]) { super("textarea", init); }
  }

  const runSnippet = async (root: FakeEl, code: string) => {
    const page = {
      async evaluate(fn: (...a: unknown[]) => unknown, arg: unknown) {
        return fn(arg);
      },
    };
    const sandbox = {
      page,
      document: root,
      window: {
        HTMLInputElement: FakeInput,
        HTMLTextAreaElement: FakeTextarea,
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      },
      HTMLElement: FakeEl,
      HTMLInputElement: FakeInput,
      HTMLTextAreaElement: FakeTextarea,
      Element: FakeEl,
      Event: class {
        type: string;
        constructor(type: string) { this.type = type; }
      },
      setTimeout,
      console,
    };
    const wrapped = `(async () => { return await (${code}); })()`;
    return vm.runInNewContext(wrapped, sandbox);
  };

  // Case 1: Single-row stock drawer with WRONG SKU must fail closed (never blind-write row 0!)
  const docWrongSku = new FakeEl("div");
  const drawer = new FakeEl("div", { className: "auxo-drawer-content" });
  const tbody = new FakeEl("tbody");
  const rowOther = new FakeEl("tr", { text: "TZ-OTHER-99 可售库存" });
  const stockInp = new FakeInput({ className: "optimus_fems-input-number-input", value: "10" });
  const saveBtn = new FakeEl("button", { text: "保 存" });
  rowOther.append(stockInp);
  tbody.append(rowOther);
  drawer.append(tbody, saveBtn);
  docWrongSku.append(drawer);

  const editExpr = evalEditAndSaveStockDrawer(
    DOM_HELPERS_JS,
    JSON.stringify({
      drawerSel: ".auxo-drawer-content",
      inputSel: "input.optimus_fems-input-number-input",
      saveRegexStr: "^保\\s*存$",
      target: 3,
      sku: "TZ-SASA-01",
    }),
  );
  const wrongRes = (await runSnippet(docWrongSku, editExpr)) as { ok: boolean; error?: string };
  assert.equal(wrongRes.ok, false);
  assert.equal(stockInp.value, "10");
  assert.equal(saveBtn.clicked, false);

  // Case 2: Address modal missing aftersale remark input -> must fail closed!
  const loc = loadEffectiveLocators().writers.addressModal;
  const buildModalDoc = (opts: { includeRemark: boolean; unknownNonEmpty?: boolean }) => {
    const root = new FakeEl("div");
    const modal = new FakeEl("div", { className: "auxo-modal-content", text: "新建地址 联系人 详细地址" });
    const nameEl = new FakeInput({ attrs: { placeholder: "请输入联系人" } });
    const phoneEl = new FakeInput({ attrs: { placeholder: "请输入手机号" } });
    const detailEl = new FakeTextarea({ attrs: { placeholder: "请输入详细地址" } });
    modal.append(nameEl, phoneEl, detailEl);
    if (opts.includeRemark) {
      const formItem = new FakeEl("div", { className: "auxo-form-item", text: "售后备注" });
      const remarkEl = new FakeTextarea({ value: "残留旧备注", attrs: { "aria-label": "售后备注", placeholder: "请输入售后备注" } });
      formItem.append(remarkEl);
      modal.append(formItem);
    }
    if (opts.unknownNonEmpty) {
      const mystery = new FakeInput({ value: "泄露织女电话", attrs: { placeholder: "自定义附言" } });
      modal.append(mystery);
    }
    root.append(modal);
    return root;
  };

  const addrArg = JSON.stringify({
    inp: { alias: "D1-ZJ26001-林姨", contactPhone: "13800001111", detail: "测试路88号" },
    loc,
  });
  const missingRemarkRes = (await runSnippet(
    buildModalDoc({ includeRemark: false }),
    evalPrefillAddressModal(DOM_HELPERS_JS, addrArg),
  )) as { ok: boolean; error?: string };
  assert.equal(missingRemarkRes.ok, false);
  assert.match(missingRemarkRes.error ?? "", /售后备注/);

  const unknownNonEmptyRes = (await runSnippet(
    buildModalDoc({ includeRemark: true, unknownNonEmpty: true }),
    evalPrefillAddressModal(DOM_HELPERS_JS, addrArg),
  )) as { ok: boolean; error?: string };
  assert.equal(unknownNonEmptyRes.ok, false);
  assert.match(unknownNonEmptyRes.error ?? "", /未识别|未知|非空/);

  const cleanAddrRes = (await runSnippet(
    buildModalDoc({ includeRemark: true, unknownNonEmpty: false }),
    evalPrefillAddressModal(DOM_HELPERS_JS, addrArg),
  )) as { ok: boolean; readback: { aftersaleRemark: string } };
  assert.equal(cleanAddrRes.ok, true);
  assert.equal(cleanAddrRes.readback.aftersaleRemark, "");
});

test("[PR06 #25 & #26] Admin offline .xlsx generator round-trips via parseSpreadsheetBytes and csvImportController merges chunk summaries + sends D2 shopId", async () => {
  const uiFeedback = await import(new URL("../../../admin/src/controllers/uiFeedback.js", import.meta.url).href) as {
    generateProductImportXlsxBytes: (specs: unknown[]) => Uint8Array;
    generateStockUpdateXlsxBytes: (targets: unknown[]) => Uint8Array;
  };
  assert.equal(typeof uiFeedback.generateProductImportXlsxBytes, "function");
  assert.equal(typeof uiFeedback.generateStockUpdateXlsxBytes, "function");

  const prodBytes = uiFeedback.generateProductImportXlsxBytes([makePresaleSpec(14)]);
  const prodRows = await parseSpreadsheetBytes(prodBytes);
  assert.equal(prodRows[0]![0], "商品标题");
  assert.equal(prodRows[1]![4], "TZ-PR06-CLONE");
  assert.match(prodRows[1]![7]!, /14/);

  const stockBytes = uiFeedback.generateStockUpdateXlsxBytes([
    { productId: "38580001", skuCode: "TZ-SASA-01", targetStock: 7, allowAutoIncrease: true },
  ]);
  const stockRows = await parseSpreadsheetBytes(stockBytes);
  assert.equal(stockRows[0]![1], "商家编码");
  assert.equal(stockRows[1]![1], "TZ-SASA-01");
  assert.equal(stockRows[1]![3], "7");

  // Also test commitCsvStep12 >450-row chunked summary merge + D2 shop selector
  const core = await import(new URL("../../../admin/src/f3b3Core.js", import.meta.url).href) as {
    STATE: Record<string, unknown>;
  };
  const csvCtrl = await import(new URL("../../../admin/src/controllers/csvImportController.js", import.meta.url).href) as {
    commitCsvStep12: () => Promise<{ committed: Record<string, unknown> }>;
  };
  const settingsViews = await import(new URL("../../../admin/src/views/settingsViews.js", import.meta.url).href) as {
    setSelectedCsvShopId: (v: string) => void;
  };
  const prevFetch = globalThis.fetch;
  const prevEndpoint = core.STATE.endpointUrl;
  const prevToken = core.STATE.adminToken;
  const commitCalls: Array<Record<string, unknown>> = [];
  let chunkIdx = 0;
  try {
    core.STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    core.STATE.adminToken = "hdr.eyJzdWIiOiJ1c3JfYWRtaW5fMDEifQ.sig";
    core.STATE.csvOrderRows = Array.from({ length: 460 }, (_, i) => ({
      externalOrderId: `DY_PR06_${String(i + 1).padStart(4, "0")}`,
      skuCode: "TZ-SASA-01",
      qty: 1,
      paidFen: 5800,
      province: "浙江省",
      city: "杭州市",
      maskedName: `买家${i}*`,
      maskedPhone: `138****${String(i).padStart(4, "0")}`,
    }));
    core.STATE.csvRefundRows = [];
    core.STATE.csvClosedRefundExternalIds = [];
    core.STATE.csvClosedRefundEntries = [];
    core.STATE.csvZeroRefund = true;
    settingsViews.setSelectedCsvShopId("D2");
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      const req = JSON.parse(String(init?.body || "{}")) as { action?: string; payload?: Record<string, unknown> };
      if (req.action === "admin.previewDouyinCsv") {
        const rows = Array.isArray(req.payload?.orderRows) ? req.payload.orderRows : [];
        return new Response(JSON.stringify({ ok: true, data: { valid: true, validOrderCount: rows.length } }), { status: 200 });
      }
      if (req.action === "admin.commitDouyinCsv") {
        chunkIdx++;
        commitCalls.push(req.payload ?? {});
        return new Response(JSON.stringify({
          ok: true,
          data: {
            createdPackages: chunkIdx === 1 ? 450 : 10,
            mergedOrders: chunkIdx === 1 ? 2 : 3,
            cancelledPreMake: chunkIdx === 1 ? 1 : 2,
            cancelledInMake: 0,
            earlyRefundChoiceQueued: chunkIdx,
            heldForRiskReview: chunkIdx * 2,
            pendingReviewHeld: chunkIdx,
            autoUnfrozenCount: 0,
            autoDispatchedCount: chunkIdx === 2 ? 460 : 0,
            cancelPickupPendingPackageIds: [`pkg_c_${chunkIdx}`],
            inTransitInterceptPackageIds: [`pkg_i_${chunkIdx}`],
            signedReturnPendingPackageIds: [`pkg_s_${chunkIdx}`],
            pickupScheduledUpdated: chunkIdx,
            shippedUpdated: chunkIdx,
            signedUpdated: chunkIdx,
            needsAdminRefundExternalIds: [`ext_ref_${chunkIdx}`],
          },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
    }) as typeof fetch;

    const res = await csvCtrl.commitCsvStep12();
    assert.equal(commitCalls.length, 2, "460 rows should split into 2 commit chunks");
    assert.ok(commitCalls.every((p) => p.doudianShopId === "D2"), "Every chunk must carry doudianShopId === D2");
    assert.equal(res.committed.createdPackages, 460);
    assert.equal(res.committed.mergedOrders, 5);
    assert.equal(res.committed.cancelledPreMake, 3);
    assert.equal(res.committed.heldForRiskReview, 6);
    assert.equal(res.committed.earlyRefundChoiceQueued, 3);
    assert.deepEqual(res.committed.cancelPickupPendingPackageIds, ["pkg_c_1", "pkg_c_2"]);
    assert.deepEqual(res.committed.inTransitInterceptPackageIds, ["pkg_i_1", "pkg_i_2"]);
    assert.deepEqual(res.committed.signedReturnPendingPackageIds, ["pkg_s_1", "pkg_s_2"]);
    assert.deepEqual(res.committed.needsAdminRefundExternalIds, ["ext_ref_1", "ext_ref_2"]);
    assert.match(String(core.STATE.csvStep12Summary), /D2/);
  } finally {
    globalThis.fetch = prevFetch;
    core.STATE.endpointUrl = prevEndpoint;
    core.STATE.adminToken = prevToken;
    settingsViews.setSelectedCsvShopId("D1");
  }
});

test("[PR06 review regression] OpenAPI skips empty-string fallback fields, clone readback ignores radio inputs, Auxo nested remark works, and OpenAPI fails closed before cloud sync", async () => {
  // 1. OpenAPI empty-string code:"" must fall back to out_sku_id:"TZ-PAPA-01" instead of isolating
  const committed: Array<Record<string, unknown>> = [];
  const transport: DoudianOpenApiTransport = {
    async call<T>(method: string): Promise<T> {
      if (method === "order.searchList") {
        return {
          total: 1,
          shop_order_list: [
            {
              shop_order_id: "",
              order_id: "P_EMPTY_FALLBACK_01",
              post_addr: { province: { name: "浙江省" }, city: { name: "杭州市" } },
              mask_post_receiver: "",
              post_receiver: "林*",
              mask_post_tel: "",
              post_tel: "139****0001",
              sku_order_list: [
                { sku_order_id: "", order_id: "C_EMPTY_01", code: "", out_sku_id: "TZ-PAPA-01", item_num: 1, pay_amount: 5800 },
              ],
            },
          ],
        } as T;
      }
      if (method === "afterSale.List") return { total: 0, items: [] } as T;
      return {} as T;
    },
  };
  const driver = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    transport,
    cloud: makeMockCloud({
      "admin.commitDouyinCsv": (p) => {
        committed.push(...((p.orderRows as Array<Record<string, unknown>>) ?? []));
        return { createdPackages: 1, mergedOrders: 0, cancelledPreMake: 0 };
      },
    }),
  });
  const pulled = await driver.pullOrdersAndAftersales();
  assert.equal(pulled.ordersCount, 1);
  assert.equal(committed.length, 1);
  assert.equal(committed[0]!.externalOrderId, "C_EMPTY_01");
  assert.equal(committed[0]!.skuCode, "TZ-PAPA-01");
  assert.equal(committed[0]!.maskedName, "林*");
  assert.equal(committed[0]!.maskedPhone, "139****0001");

  // 2. evalFillAndReadbackCloneSkus DOM harness: radio button with value="2" before text input value="14"
  class MiniDomEl {
    tagName: string;
    className = "";
    value = "";
    type = "text";
    checked = false;
    innerText = "";
    textContent = "";
    attrs = new Map<string, string>();
    children: MiniDomEl[] = [];
    parentElement: MiniDomEl | null = null;
    constructor(tag: string, init?: { className?: string; value?: string; type?: string; checked?: boolean; text?: string; attrs?: Record<string, string> }) {
      this.tagName = tag.toUpperCase();
      if (init?.className) this.className = init.className;
      if (init?.value !== undefined) this.value = init.value;
      if (init?.type) this.type = init.type;
      if (init?.checked) this.checked = true;
      if (init?.text !== undefined) { this.innerText = init.text; this.textContent = init.text; }
      if (init?.attrs) for (const [k, v] of Object.entries(init.attrs)) this.attrs.set(k, v);
    }
    append(...nodes: MiniDomEl[]) { for (const n of nodes) { n.parentElement = this; this.children.push(n); } return this; }
    getAttribute(k: string) { return this.attrs.get(k) ?? null; }
    getBoundingClientRect() { return { width: 120, height: 32 }; }
    dispatchEvent() { return true; }
    focus() {}
    matches(sel: string): boolean {
      return sel.split(",").map((s) => s.trim()).some((part) => {
        if (part === "input") return this.tagName === "INPUT";
        if (part === "textarea") return this.tagName === "TEXTAREA";
        if (part === "label") return this.tagName === "LABEL";
        if (part === "div") return this.tagName === "DIV";
        if (part === "tr") return this.tagName === "TR";
        if (part === "input[type='radio']:checked") return this.tagName === "INPUT" && this.type === "radio" && this.checked;
        if (part === "[class*='radio'][class*='checked']") return this.className.includes("radio") && this.className.includes("checked");
        if (part === ".auxo-form-item") return this.className.split(/\s+/).includes("auxo-form-item");
        if (part === "[class$='-form-item']") return this.className.split(/\s+/).some((c) => c.endsWith("-form-item"));
        const attrEq = /^\[([a-z-]+)='([^']+)'\]$/i.exec(part);
        if (attrEq) return this.getAttribute(attrEq[1]!) === attrEq[2];
        const attrSub = /^\[([a-z-]+)\*='([^']+)'\]$/i.exec(part);
        if (attrSub) {
          const val = attrSub[1] === "class" ? this.className : (this.getAttribute(attrSub[1]!) ?? "");
          return val.includes(attrSub[2]!);
        }
        return false;
      });
    }
    closest(sel: string): MiniDomEl | null {
      let cur: MiniDomEl | null = this;
      while (cur) { if (cur.matches(sel)) return cur; cur = cur.parentElement; }
      return null;
    }
    querySelectorAll(sel: string): MiniDomEl[] {
      const out: MiniDomEl[] = [];
      const walk = (n: MiniDomEl) => { for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); } };
      walk(this);
      return out;
    }
    querySelector(sel: string): MiniDomEl | null { return this.querySelectorAll(sel)[0] ?? null; }
  }

  const pageRoot = new MiniDomEl("div");
  const titleInp = new MiniDomEl("input", { value: "原创手工钩织毛线挂件成人收藏摆件", attrs: { "data-k": "title" } });
  const erpInp = new MiniDomEl("input", { value: "TZ-PR06-CLONE", attrs: { "data-k": "erp" } });
  const priceInp = new MiniDomEl("input", { value: "58.00", attrs: { "data-k": "price" } });
  const stockInp = new MiniDomEl("input", { value: "4", attrs: { "data-k": "stock" } });
  const formItem = new MiniDomEl("div", { className: "auxo-form-item", text: "发货模式 全款预售（3-15天发货） 14 天内发货" });
  const radioLbl = new MiniDomEl("label", { className: "auxo-radio-wrapper", text: "全款预售（3-15天发货）" });
  const radioSpan = new MiniDomEl("span", { className: "auxo-radio auxo-radio-checked", text: "" });
  const presaleRadio = new MiniDomEl("input", { type: "radio", value: "2", checked: true });
  const daysWrap = new MiniDomEl("div", { className: "auxo-input-number-input-wrap", text: "" });
  const daysInput = new MiniDomEl("input", { type: "text", value: "14", attrs: { placeholder: "请输入" } });
  radioSpan.append(presaleRadio);
  radioLbl.append(radioSpan);
  daysWrap.append(daysInput);
  formItem.append(radioLbl, daysWrap);
  pageRoot.append(titleInp, erpInp, priceInp, stockInp, formItem);

  const cloneCode = evalFillAndReadbackCloneSkus(DOM_HELPERS_JS, "ARG");
  const cloneRes = await vm.runInNewContext(
    `(async () => { const page = { evaluate: (fn, arg) => fn(arg) }; return await ${cloneCode}; })()`,
    {
      ARG: {
        titleSel: "[data-k='title']", erpSel: "[data-k='erp']", priceSel: "[data-k='price']", stockSel: "[data-k='stock']",
        skus: [{ skuCode: "TZ-PR06-CLONE", priceFen: 5800, initialSafeStock: 4 }],
        presaleText: "全款预售", spotText: "现货",
      },
      document: pageRoot,
      window: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }), HTMLInputElement: MiniDomEl, HTMLTextAreaElement: MiniDomEl },
      HTMLElement: MiniDomEl,
      HTMLInputElement: MiniDomEl,
      HTMLTextAreaElement: MiniDomEl,
      Event: class { constructor(_t: string, _o?: unknown) {} },
      setTimeout,
    },
  ) as { shipModeKind?: string; presaleDays?: number | null };
  assert.equal(cloneRes.shipModeKind, "presale");
  assert.equal(cloneRes.presaleDays, 14, "Must read visible text input (14), never radio button value (2)");

  // 3. evalPrefillAddressModal DOM harness: nested Auxo form item (.auxo-form-item > .auxo-form-item-control > .auxo-form-item-control-input > textarea)
  const modalRoot = new MiniDomEl("div");
  const modal = new MiniDomEl("div", { className: "auxo-modal", text: "新建地址 联系人 详细地址 售后备注" });
  const nEl = new MiniDomEl("input", { attrs: { "data-f": "name" } });
  const pEl = new MiniDomEl("input", { attrs: { "data-f": "phone" } });
  const dEl = new MiniDomEl("input", { attrs: { "data-f": "detail" } });
  const remarkRow = new MiniDomEl("div", { className: "auxo-form-item", text: "售后备注" });
  const remarkCtrl = new MiniDomEl("div", { className: "auxo-form-item-control", text: "" });
  const remarkWrap = new MiniDomEl("div", { className: "auxo-form-item-control-input", text: "" });
  const remarkTa = new MiniDomEl("textarea", { value: "旧备注", attrs: { placeholder: "选填" } });
  remarkWrap.append(remarkTa);
  remarkCtrl.append(remarkWrap);
  remarkRow.append(remarkCtrl);
  modal.append(nEl, pEl, dEl, remarkRow);
  modalRoot.append(modal);

  const addrCode = evalPrefillAddressModal(DOM_HELPERS_JS, "ARG");
  const addrRes = await vm.runInNewContext(
    `(async () => { const page = { evaluate: (fn, arg) => fn(arg) }; return await ${addrCode}; })()`,
    {
      ARG: {
        inp: { alias: "D1-ZJ26101-林梅", contactPhone: "13800138000", detail: "测试路88号" },
        loc: { drawerContainer: "[class*='auxo-modal']", contactNameInput: "[data-f='name']", contactPhoneInput: "[data-f='phone']", detailAddressInput: "[data-f='detail']" },
      },
      document: modalRoot,
      window: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }), HTMLInputElement: MiniDomEl, HTMLTextAreaElement: MiniDomEl },
      HTMLElement: MiniDomEl,
      HTMLInputElement: MiniDomEl,
      HTMLTextAreaElement: MiniDomEl,
      Event: class { constructor(_t: string, _o?: unknown) {} },
      setTimeout,
    },
  ) as { ok: boolean; readback?: { aftersaleRemark?: string } };
  assert.equal(addrRes.ok, true, "Nested Auxo .auxo-form-item remark textarea must be located and cleared");
  assert.equal(addrRes.readback?.aftersaleRemark, "");

  // 4. ensureOpenApiAllowedForEntity fails closed when channelDriver=doudian_openapi and cloudSettings is unsynced/offline
  await assert.rejects(
    () =>
      createProductFromTemplateOp(
        {
          st: { config: { channelDriver: "doudian_openapi" }, cloudSettings: undefined, cloud: null },
          deps: { opts: {} },
          assertNotRiskPaused: () => undefined,
          runExclusive: async () => { throw new Error("should not reach runExclusive"); },
          log: () => undefined,
          emit: () => undefined,
        } as never,
        makePresaleSpec(14),
      ),
    /个体工商户主体|sole_prop|ltd/,
  );

  // 5. OpenAPI isolatedOrderIds cases (empty sku_order_list, duplicate childId, qty<=0, negative pay_amount)
  //    AND all-poisoned batch with pending refundRows commits refundRows before throwing fail-closed
  const refundOnlyCommits: Array<Record<string, unknown>> = [];
  const poisonedTransport: DoudianOpenApiTransport = {
    async call<T>(method: string): Promise<T> {
      if (method === "order.searchList") {
        return {
          total: 4,
          shop_order_list: [
            { shop_order_id: "P_EMPTY_SKUS", sku_order_list: [] },
            {
              shop_order_id: "P_DUP_CHILD",
              sku_order_list: [
                { sku_order_id: "C_DUP", sku_code: "TZ-SASA-01", qty: 1, pay_amount: 5800 },
                { sku_order_id: "C_DUP", sku_code: "TZ-PAPA-01", qty: 1, pay_amount: 5800 },
              ],
            },
            {
              shop_order_id: "P_BAD_QTY",
              sku_order_list: [{ sku_order_id: "C_QTY0", sku_code: "TZ-SASA-01", qty: 0, pay_amount: 5800 }],
            },
            {
              shop_order_id: "P_NEG_PAY",
              sku_order_list: [{ sku_order_id: "C_NEG", sku_code: "TZ-SASA-01", qty: 1, pay_amount: -100 }],
            },
          ],
        } as T;
      }
      if (method === "afterSale.List") {
        return {
          total: 1,
          items: [makeAftersaleJson("C_REF_99", 6)],
        } as T;
      }
      return {} as T;
    },
  };
  const poisonedDriver = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    transport: poisonedTransport,
    cloud: makeMockCloud({
      "admin.commitDouyinCsv": (p) => {
        refundOnlyCommits.push(p);
        return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 1 };
      },
    }),
  });
  await assert.rejects(
    () => poisonedDriver.pullOrdersAndAftersales(),
    /Fail-Closed|隔离|缺失/,
  );
  assert.equal(refundOnlyCommits.length, 1, "Pending refundRows MUST commit before throwing on all-isolated orders");
  assert.equal((refundOnlyCommits[0]!.orderRows as unknown[]).length, 0);
  assert.equal((refundOnlyCommits[0]!.refundRows as unknown[]).length, 1);
});

test("evalSelectShipMode & evalFillAndReadbackCloneSkus support Doudian 2026 「预售」 label, detect disabled radio, and exclude 「现货预售混合」", async () => {
  class ShipEl {
    tagName: string;
    type: string;
    value: string;
    checked: boolean;
    disabled: boolean;
    className: string;
    textContent: string;
    attrs: Record<string, string>;
    parentElement: ShipEl | null = null;
    children: ShipEl[] = [];
    clicked = 0;
    onClick?: () => void;
    constructor(tag: string, o: { type?: string; value?: string; checked?: boolean; disabled?: boolean; className?: string; text?: string; attrs?: Record<string, string> } = {}) {
      this.tagName = tag.toUpperCase();
      this.type = o.type ?? "";
      this.value = o.value ?? "";
      this.checked = o.checked ?? false;
      this.disabled = o.disabled ?? false;
      this.className = o.className ?? "";
      this.textContent = o.text ?? "";
      this.attrs = o.attrs ?? {};
    }
    append(...kids: ShipEl[]) { for (const k of kids) { k.parentElement = this; this.children.push(k); } }
    getAttribute(k: string) { return this.attrs[k] ?? null; }
    getBoundingClientRect() { return { width: 100, height: 24 }; }
    scrollIntoView() {}
    click() { this.clicked++; this.onClick?.(); }
    dispatchEvent() { return true; }
    matches(sel: string): boolean {
      return sel.split(",").map((s) => s.trim()).some((part) => {
        if (part === this.tagName.toLowerCase()) return true;
        if (part === "input[type='radio']") return this.tagName === "INPUT" && this.type === "radio";
        if (part === "input[type='radio']:checked") return this.tagName === "INPUT" && this.type === "radio" && this.checked;
        if (part === "[class*='radio'][class*='checked']") return this.className.includes("radio") && this.className.includes("checked");
        const attrEq = /^\[([a-z-]+)='([^']+)'\]$/i.exec(part);
        if (attrEq) return this.getAttribute(attrEq[1]!) === attrEq[2];
        const attrSub = /^\[([a-z-]+)\*='([^']+)'\]$/i.exec(part);
        if (attrSub) return (attrSub[1] === "class" ? this.className : (this.getAttribute(attrSub[1]!) ?? "")).includes(attrSub[2]!);
        return false;
      });
    }
    closest(sel: string): ShipEl | null {
      let cur: ShipEl | null = this;
      while (cur) { if (cur.matches(sel)) return cur; cur = cur.parentElement; }
      return null;
    }
    querySelectorAll(sel: string): ShipEl[] {
      const out: ShipEl[] = [];
      const walk = (n: ShipEl) => { for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); } };
      walk(this);
      return out;
    }
    querySelector(sel: string): ShipEl | null { return this.querySelectorAll(sel)[0] ?? null; }
  }

  const runVm = async (code: string, root: ShipEl, arg: unknown) =>
    vm.runInNewContext(
      `(async () => { const page = { evaluate: (fn, a) => fn(a) }; return await ${code}; })()`,
      {
        ARG: arg,
        document: root,
        window: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }), HTMLInputElement: ShipEl, HTMLTextAreaElement: ShipEl },
        HTMLElement: ShipEl,
        HTMLInputElement: ShipEl,
        HTMLTextAreaElement: ShipEl,
        Event: class { constructor(_t: string, _o?: unknown) {} },
        setTimeout,
      },
    );

  // Case 1: Doudian 2026 disabled 「预售」 radio on restricted shop/category -> reports disabled=true immediately
  const rootDisabled = new ShipEl("div");
  const spotLbl = new ShipEl("label", { className: "ecom-g-radio-wrapper ecom-g-radio-wrapper-checked", text: "现货" });
  spotLbl.append(new ShipEl("input", { type: "radio", checked: true }));
  const preDisabledLbl = new ShipEl("label", { className: "ecom-g-radio-wrapper ecom-g-radio-wrapper-disabled", text: "预售" });
  preDisabledLbl.append(new ShipEl("input", { type: "radio", checked: false, disabled: true }));
  const mixedLbl = new ShipEl("label", { className: "ecom-g-radio-wrapper ecom-g-radio-wrapper-disabled", text: "现货预售混合" });
  mixedLbl.append(new ShipEl("input", { type: "radio", checked: false, disabled: true }));
  rootDisabled.append(spotLbl, preDisabledLbl, mixedLbl);

  const disRes = (await runVm(evalSelectShipMode(DOM_HELPERS_JS, "ARG"), rootDisabled, { kind: "presale", presaleText: "全款预售", spotText: "现货" })) as { ok: boolean; disabled?: boolean; matchedLabel?: string };
  assert.equal(disRes.ok, false);
  assert.equal(disRes.disabled, true);
  assert.equal(disRes.matchedLabel, "预售");
  assert.equal(preDisabledLbl.clicked, 0, "Must not click a disabled presale radio");

  // Case 2: Doudian 2026 enabled 「预售」 -> clicks 「预售」 and reveals/clicks sub-radio 「全款预售」, readback recognizes presale
  const rootEnabled = new ShipEl("div");
  const preLbl = new ShipEl("label", { className: "ecom-g-radio-wrapper", text: "预售" });
  const preInp = new ShipEl("input", { type: "radio", checked: false });
  preLbl.append(preInp);
  const subFullLbl = new ShipEl("label", { className: "ecom-g-radio-wrapper", text: "全款预售" });
  const subFullInp = new ShipEl("input", { type: "radio", checked: false });
  subFullLbl.append(subFullInp);
  preLbl.onClick = () => { preInp.checked = true; preLbl.className = "ecom-g-radio-wrapper ecom-g-radio-wrapper-checked"; rootEnabled.append(subFullLbl); };
  subFullLbl.onClick = () => { subFullInp.checked = true; subFullLbl.className = "ecom-g-radio-wrapper ecom-g-radio-wrapper-checked"; };
  rootEnabled.append(preLbl);

  const enRes = (await runVm(evalSelectShipMode(DOM_HELPERS_JS, "ARG"), rootEnabled, { kind: "presale", presaleText: "全款预售", spotText: "现货" })) as { ok: boolean; matchedLabel?: string };
  assert.equal(enRes.ok, true);
  assert.equal(enRes.matchedLabel, "预售");
  assert.equal(preLbl.clicked, 1);
  assert.equal(subFullLbl.clicked, 1);

  // Case 3: 「现货预售混合」 checked must NOT be misread as spot or presale
  const rootMixed = new ShipEl("div");
  const mixedChecked = new ShipEl("label", { className: "ecom-g-radio-wrapper ecom-g-radio-wrapper-checked", text: "现货预售混合" });
  mixedChecked.append(new ShipEl("input", { type: "radio", checked: true }));
  rootMixed.append(mixedChecked);
  const mixedRb = (await runVm(evalFillAndReadbackCloneSkus(DOM_HELPERS_JS, "ARG"), rootMixed, {
    titleSel: "[data-k='t']", erpSel: "[data-k='e']", priceSel: "[data-k='p']", stockSel: "[data-k='s']",
    presaleText: "全款预售", spotText: "现货",
  })) as { shipModeKind?: string };
  assert.equal(mixedRb.shipModeKind, undefined, "Mixed spot+presale radio must never match spot or presale");

  // Case 4: #143 enabled 「预售」 reveals disabled 「全款预售」 sub-radio (sync & async ~120ms render)
  for (const delayMs of [0, 120]) {
    const rootSubDis = new ShipEl("div");
    const preEl = new ShipEl("label", { className: "ecom-g-radio-wrapper", text: "预售" });
    const preInput = new ShipEl("input", { type: "radio", checked: false });
    preEl.append(preInput);
    const subDisabledEl = new ShipEl("label", { className: "ecom-g-radio-wrapper ecom-g-radio-wrapper-disabled", text: "全款预售" });
    subDisabledEl.append(new ShipEl("input", { type: "radio", checked: false, disabled: true }));
    preEl.onClick = () => {
      preInput.checked = true;
      preEl.className = "ecom-g-radio-wrapper ecom-g-radio-wrapper-checked";
      if (delayMs === 0) rootSubDis.append(subDisabledEl);
      else setTimeout(() => { rootSubDis.append(subDisabledEl); }, delayMs);
    };
    rootSubDis.append(preEl);

    const subDisRes = (await runVm(evalSelectShipMode(DOM_HELPERS_JS, "ARG"), rootSubDis, {
      kind: "presale",
      presaleText: "全款预售",
      spotText: "现货",
    })) as { ok: boolean; disabled?: boolean; matchedLabel?: string };
    assert.equal(subDisRes.ok, false, `delay=${delayMs}ms: disabled sub-radio must return ok=false`);
    assert.equal(subDisRes.disabled, true, `delay=${delayMs}ms: disabled sub-radio must propagate disabled=true`);
    assert.equal(subDisRes.matchedLabel, "全款预售", `delay=${delayMs}ms: matchedLabel must be 全款预售`);
    assert.equal(subDisabledEl.clicked, 0, `delay=${delayMs}ms: must never click disabled sub-radio`);
  }
});
