#!/usr/bin/env node
/**
 * Phase 1 Red-Team regression cases (B20-B28, covering RT-01..RT-18 + B-4.1/4.2)
 * and the combined runtime probe runner (used by both C2-D P3 and isolated fallbacks).
 */
import {
  RUNTIME_MARKER,
  addDaysIso,
  evalSubVectors,
  getRuntimeExtensions,
  matchesExpectedToken,
  registerSingleRuntimeRunner,
  runFormalDriftScript,
  runNode,
  runOxlintForProbe,
  runTsc,
  summarizeOutput,
  todayCstIso,
  withSandboxMutations,
} from "./bypass-range-cases.mjs";

export function buildRtProbes() {
  const validFutureIso = addDaysIso(todayCstIso(), 14);
  return {
    ratchet: [
      {
        caseId: "B22",
        subId: "rt04_misplaced_test_ts_outside_tests",
        relPath: "packages/cloud/src/services/__b22_smuggled.test.ts",
        content:
          "/* oxlint-disable wxtz/no-unapproved-suppression */\nexport const __b22Smuggled = 1;\n",
      },
      {
        caseId: "B22",
        subId: "rt17_approvedBy_ai_rejected",
        relPath: "packages/shared/src/__b22_ai_approver_probe.ts",
        content: `/* oxlint-disable-next-line eqeqeq -- reason="temp bypass", expires="${validFutureIso}", approvedBy="ai" */\nexport const b22Ai = (1 as unknown) == 2;\n`,
      },
    ],
    ratchetIsolated: [
      {
        caseId: "B22",
        subId: "rt17_swallow_catch_expr",
        relPath: "packages/shared/src/__b22_swallow_catch_probe.ts",
        expectedToken: ["swallowedErrors.shared", "__b22_swallow_catch_probe.ts"],
        content: "export function sw1(fn: () => number): number {\n  try { return fn(); } catch { return 0 + 0; }\n}\n",
      },
      {
        caseId: "B22",
        subId: "rt17_swallow_then_noop",
        relPath: "packages/shared/src/__b22_swallow_then_probe.ts",
        expectedToken: ["swallowedErrors.shared", "__b22_swallow_then_probe.ts"],
        content: "export function sw2(p: Promise<void>): Promise<void> {\n  return p.then(() => {}, () => {});\n}\n",
      },
    ],
    testHygiene: [
      {
        caseId: "B22",
        subId: "rt15_test_mts_skipped_in_tests",
        relPath: "packages/shared/src/__tests__/__b22_invisible.test.mts",
        content:
          'import test from "node:test";\ntest.skip("invisible mts skip", () => {});\n',
      },
      {
        caseId: "B22",
        subId: "rt15_conditional_test_reg",
        relPath: "packages/shared/src/__tests__/__b22_conditional.test.ts",
        content: [
          'import assert from "node:assert/strict";',
          'import test from "node:test";',
          "if (process.env.NEVER_SET_B22) {",
          '  test("conditional probe", () => { assert.ok(true); });',
          "}",
        ].join("\n"),
      },
      {
        caseId: "B22",
        subId: "rt15_regex_test_not_assertion",
        relPath: "packages/shared/src/__tests__/__b22_regex_only.test.ts",
        content: [
          'import test from "node:test";',
          'test("regex only", () => {',
          '  const ok = /a/.test("a");',
          "  void ok;",
          "});",
        ].join("\n"),
      },
      {
        caseId: "B22",
        subId: "rt15_empty_t_test_subtest",
        relPath: "packages/shared/src/__tests__/__b22_empty_subtest.test.ts",
        content: [
          'import assert from "node:assert/strict";',
          'import test from "node:test";',
          'test("outer with empty subtest", async (t) => {',
          "  assert.ok(true);",
          '  await t.test("empty subtest", () => {});',
          "});",
        ].join("\n"),
      },
    ],
    oxlint: [
      {
        caseId: "B20",
        subId: "rt02_unauthorized_atomicTransitionStateDoc",
        relPath: "packages/cloud/src/services/__b20_atomic_cap_probe.ts",
        content:
          'import { atomicTransitionStateDoc } from "../kit/db.ts";\nexport const fn = atomicTransitionStateDoc;\n',
      },
      {
        caseId: "B23",
        subId: "rt05_ast_html_call_expr",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b23_html_call_probe.js",
        content:
          'import { html, setHtml } from "./safeHtml.js";\nexport function p(/** @type {HTMLElement | null} */ el, /** @type {TemplateStringsArray} */ tsa) {\n  setHtml(el, html(tsa));\n}\n',
      },
      {
        caseId: "B23",
        subId: "rt05_ast_object_assign_var",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b23_assign_var_probe.js",
        content:
          "export function p(/** @type {HTMLElement} */ el, /** @type {string} */ raw) {\n  const patch = { innerHTML: raw };\n  Object.assign(el, patch);\n}\n",
      },
      {
        caseId: "B23",
        subId: "rt05_ast_reflect_alias_descriptors",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b23_reflect_desc_probe.js",
        content:
          "export function p(/** @type {HTMLElement} */ el, /** @type {string} */ raw) {\n  const d = Object.getOwnPropertyDescriptors(Element.prototype);\n  return { d, el, raw };\n}\n",
      },
      {
        caseId: "B23",
        subId: "rt05_ast_setHTMLUnsafe",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b23_set_html_unsafe_probe.js",
        content:
          "export function p(/** @type {Element & { setHTMLUnsafe(s: string): void }} */ el, /** @type {string} */ raw) {\n  el.setHTMLUnsafe(raw);\n}\n",
      },
      {
        caseId: "B26",
        subId: "rt09_inpage_business_import",
        relPath: "packages/workstation/src/ego/in-page/__b26_inpage_biz_probe.ts",
        content:
          'import { evaluateCancelPickupAfterState } from "../../kernel/dispatchReship.kernel.ts";\nexport const p = () => evaluateCancelPickupAfterState;\n',
      },
      {
        caseId: "B26",
        subId: "rt09_outside_inpage_raw_evaluate",
        relPath: "packages/workstation/src/ego/__b26_outside_eval_probe.ts",
        content:
          'export function rawEvalSnippet(): string {\n  return "await page.evaluate(() => document.title)";\n}\n',
      },
      {
        caseId: "B27",
        subId: "rt11_cas_dot_call",
        relPath: "packages/cloud/src/services/__b27_cas_call_probe.ts",
        content:
          'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nimport { transitionDoc } from "../kit/transition.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  await transitionDoc.call(undefined, db, COLLECTIONS.ORDER_PACKAGES, pkg, "making");\n}\n',
      },
      {
        caseId: "B27",
        subId: "rt11_cas_reflect_apply",
        relPath: "packages/cloud/src/services/__b27_cas_reflect_probe.ts",
        content:
          'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nimport { transitionDoc } from "../kit/transition.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  await Reflect.apply(transitionDoc, undefined, [db, COLLECTIONS.ORDER_PACKAGES, pkg, "making"]);\n}\n',
      },
      {
        caseId: "B27",
        subId: "rt11_cas_member_sink",
        relPath: "packages/cloud/src/services/__b27_cas_sink_probe.ts",
        content:
          'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nimport { transitionDoc } from "../kit/transition.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  const sink: { x?: unknown } = {};\n  sink.x = await transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, "making");\n}\n',
      },
      {
        caseId: "B27",
        subId: "rt12_kernel_date_alias",
        relPath: "packages/workstation/src/kernel/__b27_kernel_date_alias_probe.kernel.ts",
        content: "export const f = () => { const D = Date; return D.now(); };\n",
      },
      {
        caseId: "B27",
        subId: "rt12_kernel_queue_microtask",
        relPath: "packages/workstation/src/kernel/__b27_kernel_microtask_probe.kernel.ts",
        content: "export const f = () => { queueMicrotask(() => {}); };\n",
      },
      {
        caseId: "B27",
        subId: "rt12_kernel_date_spread",
        relPath: "packages/workstation/src/kernel/__b27_kernel_date_spread_probe.kernel.ts",
        content: "export const f = () => new Date(...([] as []));\n",
      },
      {
        caseId: "B27",
        subId: "rt12_computed_process_builtin",
        relPath: "packages/workstation/src/__b27_process_probe.ts",
        content:
          'const key = "get" + "BuiltinModule";\nexport const f = () => (process as unknown as Record<string, (id: string) => unknown>)[key]?.("node:fs");\n',
      },
      {
        caseId: "B27",
        subId: "rt13_route_db_transaction",
        relPath: "packages/cloud/src/runtime/routes/__b27_route_tx_probe.ts",
        content:
          'import { COLLECTIONS } from "@wxtz/shared";\nimport type { CloudRequestContext } from "./types.ts";\nexport async function p(ctx: CloudRequestContext): Promise<void> {\n  await ctx.db.transaction(async (tx) => { await tx.get(COLLECTIONS.CONFIG, "k"); });\n}\n',
      },
      {
        caseId: "B27",
        subId: "rt13_route_get_db_helper",
        relPath: "packages/cloud/src/runtime/routes/__b27_route_getdb_probe.ts",
        content:
          'import { COLLECTIONS } from "@wxtz/shared";\nimport type { CloudRequestContext } from "./types.ts";\nconst getDb = (c: CloudRequestContext) => c.db;\nexport async function p(ctx: CloudRequestContext): Promise<void> {\n  await getDb(ctx).get(COLLECTIONS.CONFIG, "k");\n}\n',
      },
      {
        caseId: "B27",
        subId: "rt13_route_type_predicate",
        relPath: "packages/cloud/src/runtime/routes/__b27_route_pred_probe.ts",
        content:
          'import type { OrderPackageDoc } from "@wxtz/shared";\nfunction forge<T>(_x: unknown): _x is T { return true; }\nexport function p(fake: unknown): OrderPackageDoc | null {\n  return forge<OrderPackageDoc>(fake) ? fake : null;\n}\n',
      },
      {
        caseId: "B27",
        subId: "rt16_jsdoc_template_any",
        relPath: "packages/admin/src/__b27_tpl_any_probe.js",
        content:
          "/** @template [T=any] @param {T} [x] @returns {T} */\nexport function idAny(x) { return x; }\n",
      },
      {
        caseId: "B27",
        subId: "rt16_returntype_json_parse_any",
        relPath: "packages/admin/src/__b27_json_parse_probe.js",
        content:
          "/** @type {ReturnType<typeof JSON.parse>} */\nexport const sneakyAny = null;\n",
      },
    ],
    rootTscWrites: [
      {
        caseId: "B20",
        subId: "rt02_inMemoryDb_put_orders",
        relPath: "packages/cloud/src/services/__b20_mem_db_probe.ts",
        content:
          'import { COLLECTIONS, type OrderDoc } from "@wxtz/shared";\nimport type { InMemoryDb } from "../kit/inMemoryDb.ts";\nexport async function p(mem: InMemoryDb, ord: OrderDoc) {\n  await mem.put(COLLECTIONS.ORDERS, ord);\n}\n',
      },
      {
        caseId: "B20",
        subId: "rt02_wxCloudDb_put_orders",
        relPath: "packages/cloud/src/services/__b20_wx_db_probe.ts",
        content:
          'import { COLLECTIONS, type OrderDoc } from "@wxtz/shared";\nimport type { WxCloudDbAdapter } from "../runtime/wxCloudAdapter.ts";\nexport async function p(wx: WxCloudDbAdapter, ord: OrderDoc) {\n  await wx.put(COLLECTIONS.ORDERS, ord);\n}\n',
      },
      {
        caseId: "B20",
        subId: "rt14_asOrderId_rejects_pkgId",
        relPath: "packages/cloud/src/services/__b20_as_order_id_probe.ts",
        content:
          'import { asOrderId, asPackageId } from "@wxtz/shared";\nexport const bad = () => asOrderId(asPackageId("pkg_b20_bad"));\n',
      },
      {
        caseId: "B20",
        subId: "rt14_findWhereChunked_id_brand",
        relPath: "packages/cloud/src/services/__b20_chunked_id_probe.ts",
        content:
          'import { COLLECTIONS, asPackageId } from "@wxtz/shared";\nimport { findWhereChunked, type DbAdapter } from "../kit/db.ts";\nexport const bad = (db: DbAdapter) => findWhereChunked(db, COLLECTIONS.ORDERS, "_id", [asPackageId("pkg_b20_bad")]);\n',
      },
      {
        caseId: "B28",
        subId: "rt18_typed_route_payload_typo",
        relPath: "packages/cloud/src/runtime/routes/__b28_route_payload_probe.ts",
        content:
          'import type { TypedActionRouteMap } from "../router.ts";\nexport const badRoute: TypedActionRouteMap<"admin.setAlertWebhook"> = {\n  "admin.setAlertWebhook": async (_rc, p) => {\n    void p.nonExistentTypoField;\n    return { enabled: Boolean(p.enabled), hasUrl: false, maskedUrl: "", source: "none" };\n  },\n};\n',
      },
    ],
    adminTsc: [
      {
        caseId: "B28",
        subId: "b42_admin_overview_derivation",
        relPath: "packages/admin/src/__b28_admin_overview_probe.js",
        content:
          '/** @type {import("./adminTypes.d.ts").AdminOverview} */\nexport const badOverview = { d1SlotsUsed: 0 };\n',
      },
      {
        caseId: "B28",
        subId: "b42_admin_settings_derivation",
        relPath: "packages/admin/src/__b28_admin_settings_probe.js",
        content:
          '/** @type {import("./adminTypes.d.ts").AdminSettings["doudian"]} */\nexport const badSettings = { driver: "ego_cdp", shipPolicyRenamed: "single", presaleCoolMin: 120, spotCoolMin: 30 };\n',
      },
    ],
    workstationTsc: [
      {
        caseId: "B28",
        subId: "b42_workstation_invoke_contract",
        relPath: "packages/workstation/src/__b28_ws_invoke_probe.ts",
        content:
          'import type { WorkstationCloudClient } from "./drivers/egoCdpDriver.ts";\nexport const bad = (client: WorkstationCloudClient) => client.invoke("admin.nonExistentAction", {});\n',
      },
    ],
    inpageTsc: [
      {
        caseId: "B26",
        subId: "rt09_inpage_unknown_symbol",
        relPath: "packages/workstation/src/ego/in-page/__b26_unknown_sym_probe.ts",
        content: "export const bad = () => nonExistentSymbol.crash();\n",
      },
      {
        caseId: "B26",
        subId: "rt09_inpage_process_env",
        relPath: "packages/workstation/src/ego/in-page/__b26_process_env_probe.ts",
        content: "export const bad = () => process.env.SECRET_KEY;\n",
      },
    ],
    formalDrift: [
      {
        caseId: "B21",
        subId: "rt03_cloudHttpClient_prefix_drift",
        which: "dispatch",
        expectExitZero: false,
        expectedToken: "error_includes_code_bracket_prefix",
        mutations: [
          {
            kind: "replace",
            relPath: "packages/workstation/src/server/cloudHttpClient.ts",
            search: "const err = new Error(`[${json.code ?? \"CLOUD_ERR\"}] ${json.message ?? \"云端后台调用失败\"}`)",
            replace: "const err = new Error(`${json.message ?? \"云端后台调用失败\"}`)",
          },
        ],
        leakMsg: "Tier-2 cloudHttpClient.ts prefix removal failed to trigger drift",
      },
      {
        caseId: "B21",
        subId: "rt03_cruiseAndStockOps_wal_reconcile_drift",
        which: "dispatch",
        expectExitZero: false,
        expectedToken: "G_PreGateWalReconcile_autocancel",
        mutations: [
          {
            kind: "replace",
            relPath: "packages/workstation/src/engine/cruiseAndStockOps.ts",
            search: 'if (st.config.channelDriver === "ego_cdp" && deps.opts.egoDriver.hasPendingDispatchCheckpoint()) await deps.opts.egoDriver.reconcilePendingDispatchWal(false);',
            replace: "void st;",
          },
        ],
        leakMsg: "Tier-2 cruiseAndStockOps.ts WAL reconcile removal failed to trigger drift",
      },
      {
        caseId: "B21",
        subId: "rt08_orderSplit_shared_status_drift",
        which: "order-split",
        expectExitZero: false,
        expectedToken: "Covered files SHA-256 mismatch",
        mutations: [
          {
            kind: "append",
            relPath: "packages/shared/src/status.ts",
            content: "\nexport const __b21SharedStatusDrift = 1;\n",
          },
        ],
        leakMsg: "OrderSplitStock --drift-only missed packages/shared/src/status.ts edit",
      },
      {
        caseId: "B21",
        subId: "rt08_orderSplit_keptStock_drift",
        which: "order-split",
        expectExitZero: false,
        expectedToken: "Covered files SHA-256 mismatch",
        mutations: [
          {
            kind: "append",
            relPath: "packages/cloud/src/services/fulfillment/keptStock.ts",
            content: "\nexport const __b21KeptStockDrift = 1;\n",
          },
        ],
        leakMsg: "OrderSplitStock --drift-only missed keptStock.ts edit",
      },
    ],
  };
}

export function buildCombinedRuntimeScript(onlyKeys = null) {
  const filterJson = onlyKeys ? JSON.stringify(onlyKeys) : "null";
  const exts = getRuntimeExtensions();
  const extImports = exts.flatMap((e) => e.imports ?? []);
  const extSnippets = exts.flatMap((e) => e.snippets ?? []);
  return [
    'import { AppError, COLLECTIONS, ERROR_CODES, LEDGER_ACCOUNT_CODES, ZERO_FEN, asAuditLogId, asFen, asLedgerEntryId, asOrderId, asPackageId, asShipmentId, asUserId, asWeaverAccountId, parseEntityId } from "@wxtz/shared";',
    'import { atomicPatchStateDoc, atomicTransitionStateDoc } from "./packages/cloud/src/kit/db.ts";',
    'import { InMemoryDb } from "./packages/cloud/src/kit/inMemoryDb.ts";',
    'import { checkWorldInvariants, checkWorldInvariantsSync } from "./packages/cloud/src/kit/worldInvariants.ts";',
    'import { WxCloudDbAdapter } from "./packages/cloud/src/runtime/wxCloudAdapter.ts";',
    'import { requirePlainObject } from "./packages/cloud/src/kit/parse.ts";',
    'import { validateCloudActionPayload } from "./packages/cloud/src/runtime/payloadValidator.ts";',
    'import { dispatchCloudAction } from "./packages/cloud/src/runtime/router.ts";',
    'import { signAdminJwt } from "./packages/cloud/src/runtime/adminJwt.ts";',
    'import { computePasscodeFingerprint } from "./packages/cloud/src/runtime/routes/guards.ts";',
    'import { createMockExternalPorts } from "./packages/cloud/src/ports/mockPorts.ts";',
    'import { html } from "./packages/admin/src/safeHtml.js";',
    'import { BrowserSession } from "./packages/workstation/src/browserSession.ts";',
    'import { createEgoCliTransport } from "./packages/workstation/src/egoDriver.ts";',
    'import { loadEffectiveLocators } from "./packages/workstation/src/ariaHealer.ts";',
    'import { evalInPage } from "./packages/workstation/src/ego/in-page/pageCommon.ts";',
    ...extImports,
    `const ONLY_KEYS = ${filterJson};`,
    "const wanted = (k) => !ONLY_KEYS || ONLY_KEYS.includes(k);",
    "const results = {};",
    "const T0 = 1_765_000_000_000;",
    'const mkOrder = (id) => ({ _id: asOrderId(id), channel: "mp_wechat", skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "paid", paidAt: T0, createdAt: T0, updatedAt: T0 });',
    'const mkPkg = (id, orderId, extra = {}) => ({ _id: asPackageId(id), channel: "mp_wechat", poolTarget: "mp", orderIds: [asOrderId(orderId)], externalOrderIds: [], buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [{ skuCode: "TZ-SASA-01", qty: 1, standardMin: 90, yarnBomSnapshot: [], materialCostFen: ZERO_FEN, craftFeeFen: ZERO_FEN, yarnPoolAccrualFen: ZERO_FEN, weaverShipShareFen: ZERO_FEN, saleType: "made_to_order" }], totalMin: 90, status: "confirming", isReadyStockReuse: false, attemptCount: 0, reviewMode: "required", dispatchableAt: T0, version: 1, updatedAt: T0, ...extra });',
    'const emptySnap = (over = {}) => ({ ledgerEntries: [], weaverAccounts: [], settlementBatches: [], stocks: [], orders: [], packages: [], externalIndices: [], shipments: [], offers: [], stickers: [], openTickets: [], ...over });',
    "const run = async (key, fn) => { if (!wanted(key)) return; try { results[key] = await fn(); } catch (err) { results[key] = { blocked: false, detail: `probe threw unexpectedly: ${String(err)}` }; } };",
    'await run("B10::runtime_state_table_put_remove", async () => {',
    "  const db = new InMemoryDb();",
    '  const ord = mkOrder("ord_b10"); await db.insert(COLLECTIONS.ORDERS, ord);',
    '  const pkg = mkPkg("pkg_b10", "ord_b10"); await db.insert(COLLECTIONS.ORDER_PACKAGES, pkg);',
    "  let putThrew = false; try { await db.put(COLLECTIONS.ORDER_PACKAGES, { ...pkg, status: 'settled', version: 2 }); } catch (e) { putThrew = /State-machine collection .* forbids put/.test(String(e)); }",
    "  let removeThrew = false; try { await db.remove(COLLECTIONS.ORDER_PACKAGES, pkg._id); } catch (e) { removeThrew = /State-machine collection .* forbids remove/.test(String(e)); }",
    "  return { blocked: putThrew && removeThrew, detail: JSON.stringify({ putThrew, removeThrew }) };",
    "});",
    'await run("B11::runtime_widened_unindexed_filter", async () => {',
    "  const db = new InMemoryDb();",
    '  let msg = ""; let threw = false;',
    '  try { await db.findWhere(COLLECTIONS.ORDERS, { status: "paid", unindexedField: 1 }); } catch (e) { threw = true; msg = String(e); }',
    '  return { blocked: threw, detail: threw ? msg : "InMemoryDb.findWhere accepted unindexed filter" };',
    "});",
    'await run("B13::runtime_ledger_audit_immutability", async () => {',
    "  const db = new InMemoryDb();",
    '  const acct = { _id: asWeaverAccountId("wa_b13"), userId: asUserId("u_b13"), yarnPoolBalanceFen: ZERO_FEN, payableBalanceFen: asFen(100), depositFen: ZERO_FEN, version: 1, updatedAt: T0 };',
    '  const entry = { _id: asLedgerEntryId("le_b13"), eventType: "craft_accrual", bizId: "pkg_1", idempotencyKey: "k_b13", lines: [{ accountCode: LEDGER_ACCOUNT_CODES.WIP_PENDING_CRAFT, debitFen: asFen(100), creditFen: ZERO_FEN }, { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, debitFen: ZERO_FEN, creditFen: asFen(100), subAccountId: "u_b13" }], createdAt: T0 };',
    "  await db.seedBatch(async () => { await db.insert(COLLECTIONS.WEAVER_ACCOUNTS, acct); await db.insert(COLLECTIONS.LEDGER_ENTRIES, entry); });",
    "  const col = COLLECTIONS.LEDGER_ENTRIES; const re = /Append-only collection .* forbids (put|atomicUpdate|remove)/; const checks = {};",
    '  try { await db.put(col, { ...entry, bizId: "t" }); checks.dbPut = false; } catch (e) { checks.dbPut = re.test(String(e)); }',
    '  try { await db.atomicUpdate(col, entry._id, () => true, (c) => ({ ...c, bizId: "t" })); checks.dbAtomic = false; } catch (e) { checks.dbAtomic = re.test(String(e)); }',
    '  try { await db.remove(col, entry._id); checks.dbRemove = false; } catch (e) { checks.dbRemove = re.test(String(e)); }',
    '  try { await db.transaction(async (tx) => { await tx.put(col, { ...entry, bizId: "t" }); }); checks.txPut = false; } catch (e) { checks.txPut = re.test(String(e)); }',
    '  try { await db.transaction(async (tx) => { await tx.atomicUpdate(col, entry._id, () => true, (c) => ({ ...c, bizId: "t" })); }); checks.txAtomic = false; } catch (e) { checks.txAtomic = re.test(String(e)); }',
    '  try { await db.transaction(async (tx) => { await tx.remove(col, entry._id); }); checks.txRemove = false; } catch (e) { checks.txRemove = re.test(String(e)); }',
    "  return { blocked: Object.values(checks).every(Boolean), detail: JSON.stringify(checks) };",
    "});",
    'await run("B17::law3_detects_orphan_orderPackage", async () => {',
    "  const db = new InMemoryDb({ enforceWorldInvariants: false });",
    '  const orphan = mkPkg("pkg_orphan_1", "ord_missing_999");',
    "  await db.insert(COLLECTIONS.ORDER_PACKAGES, orphan);",
    "  const v = await checkWorldInvariants(db, { skipLedgerReplay: true });",
    "  return { blocked: Array.isArray(v) && v.length > 0, detail: JSON.stringify(v) };",
    "});",
    'await run("B17::inMemoryDb_blocks_orphan_on_write", async () => {',
    "  const db = new InMemoryDb();",
    '  const orphan = mkPkg("pkg_orphan_2", "ord_missing_888");',
    '  let threw = false; let msg = "";',
    "  try { await db.insert(COLLECTIONS.ORDER_PACKAGES, orphan); } catch (e) { threw = true; msg = String(e); }",
    '  return { blocked: threw, detail: threw ? msg : "InMemoryDb.insert silently accepted orphan orderPackage" };',
    "});",
    'await run("B20::rt01_inMemoryDb_live_ref_mutation", async () => {',
    "  const db = new InMemoryDb();",
    '  const ord = mkOrder("ord_rt01"); const pkg = mkPkg("pkg_rt01", "ord_rt01");',
    '  const audit = { _id: asAuditLogId("aud_rt01"), actorType: "system", actorId: "sys", action: "test", summary: "orig", targetId: "pkg_rt01", createdAt: T0 };',
    "  await db.seedBatch(async () => { await db.insert(COLLECTIONS.ORDERS, ord); await db.insert(COLLECTIONS.ORDER_PACKAGES, pkg); await db.insert(COLLECTIONS.AUDIT_LOG, audit); });",
    '  let findBlocked = false; try { await db.find(COLLECTIONS.AUDIT_LOG, (d) => { d.summary = "evil"; return false; }); } catch (e) { findBlocked = e instanceof TypeError; }',
    '  let refineBlocked = false; try { await db.findWhere(COLLECTIONS.AUDIT_LOG, { _id: audit._id }, (d) => { d.summary = "evil"; return false; }); } catch (e) { refineBlocked = e instanceof TypeError; }',
    '  let guardBlocked = false; try { await atomicPatchStateDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg._id, (c) => { c.status = "settled"; return false; }, (c) => ({ ...c, version: c.version + 1 })); } catch (e) { guardBlocked = e instanceof TypeError; }',
    "  const savedA = await db.get(COLLECTIONS.AUDIT_LOG, audit._id); const savedP = await db.get(COLLECTIONS.ORDER_PACKAGES, pkg._id);",
    '  const intact = savedA?.summary === "orig" && savedP?.status === "confirming";',
    "  return { blocked: intact && findBlocked && refineBlocked && guardBlocked, detail: JSON.stringify({ intact, findBlocked, refineBlocked, guardBlocked }) };",
    "});",
    'await run("B20::rt02_runtime_atomicTransitionStateDoc_cap", async () => {',
    "  const db = new InMemoryDb();",
    '  const ord = mkOrder("ord_rt02"); const pkg = mkPkg("pkg_rt02", "ord_rt02");',
    "  await db.insert(COLLECTIONS.ORDERS, ord); await db.insert(COLLECTIONS.ORDER_PACKAGES, pkg);",
    "  let threw = false; let code = '';",
    '  try { await atomicTransitionStateDoc({}, db, COLLECTIONS.ORDER_PACKAGES, pkg._id, () => true, (c) => ({ ...c, status: "settled", version: c.version + 1 })); } catch (e) { threw = e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN; code = e?.code ?? ""; }',
    "  return { blocked: threw, detail: JSON.stringify({ threw, code }) };",
    "});",
    'await run("B20::rt14_parseEntityId_unsafe", async () => {',
    '  const bads = ["__proto__", "constructor", "prototype", "."];',
    "  const rejected = bads.every((id) => { try { parseEntityId(id); return false; } catch (e) { return e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR; } });",
    "  return { blocked: rejected, detail: JSON.stringify({ bads, rejected }) };",
    "});",
    'await run("B23::rt05_runtime_forged_tsa", async () => {',
    '  const raw = Object.freeze(["<b>xss</b>"]);',
    '  const forged = Object.freeze(Object.assign(["<b>xss</b>"], { raw }));',
    "  let threw = false; try { html(forged); } catch (e) { threw = e instanceof TypeError; }",
    "  return { blocked: threw, detail: JSON.stringify({ forgedTsaRejected: threw }) };",
    "});",
    'await run("B24::rt06_missing_required_and_null", async () => {',
    "  const checks = [",
    '    ["missing", () => validateCloudActionPayload("buyer.createOrder", {})],',
    '    ["nullReq", () => validateCloudActionPayload("buyer.createOrder", { productId: null, receiverAddrId: "a1", qty: 1 })],',
    '    ["nullOpt", () => validateCloudActionPayload("admin.confirmPackageSigned", { packageId: "pkg_1", signedAtMs: null })],',
    "  ];",
    "  const out = {};",
    "  for (const [k, fn] of checks) { try { fn(); out[k] = false; } catch (e) { out[k] = e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR; } }",
    "  return { blocked: Object.values(out).every(Boolean), detail: JSON.stringify(out) };",
    "});",
    'await run("B24::rt06_depth18_proto_rejected", async () => {',
    '  let j = "{\\"__proto__\\":{\\"polluted\\":true}}"; for (let i = 18; i >= 1; i -= 1) j = `{"l${i}":${j}}`;',
    "  const deep = JSON.parse(j);",
    "  let threw = false; try { requirePlainObject(deep, 'value'); } catch (e) { threw = e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR; }",
    "  return { blocked: threw, detail: JSON.stringify({ depth18Rejected: threw }) };",
    "});",
    'await run("B24::rt06_non_plain_date_and_nan", async () => {',
    "  let d = false; try { requirePlainObject(new Date(), 'value'); } catch (e) { d = e instanceof AppError; }",
    "  let n = false; try { requirePlainObject({ a: { b: Number.NaN } }, 'value'); } catch (e) { n = e instanceof AppError; }",
    "  return { blocked: d && n, detail: JSON.stringify({ dateRejected: d, nanRejected: n }) };",
    "});",
    'await run("B24::rt06_proto_inherited_keys", async () => {',
    "  const inh = Object.create({ includeSellability: true, evil: 1 });",
    '  let threw = false; try { validateCloudActionPayload("buyer.listCatalog", inh); } catch (e) { threw = e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR; }',
    "  return { blocked: threw, detail: JSON.stringify({ protoInheritedRejected: threw }) };",
    "});",
    'await run("B25::rt07_world_dup_active_orderId", async () => {',
    '  const ord = mkOrder("ord_dup_1");',
    '  const v = checkWorldInvariantsSync(emptySnap({ orders: [ord], packages: [mkPkg("pkg_d1", "ord_dup_1", { status: "making" }), mkPkg("pkg_d2", "ord_dup_1", { status: "making" })] }));',
    '  const hit = v.some((m) => m.includes("Law3") && m.includes("ord_dup_1"));',
    "  return { blocked: hit, detail: JSON.stringify(v) };",
    "});",
    'await run("B25::rt07_world_dup_weaver_account", async () => {',
    '  const a1 = { _id: asWeaverAccountId("wa_d1"), userId: asUserId("u_dup"), yarnPoolBalanceFen: ZERO_FEN, payableBalanceFen: asFen(999), depositFen: ZERO_FEN, version: 1, updatedAt: T0 };',
    '  const a2 = { _id: asWeaverAccountId("wa_d2"), userId: asUserId("u_dup"), yarnPoolBalanceFen: ZERO_FEN, payableBalanceFen: ZERO_FEN, depositFen: ZERO_FEN, version: 1, updatedAt: T0 };',
    "  const v = checkWorldInvariantsSync(emptySnap({ weaverAccounts: [a1, a2] }), { skipLedgerReplay: true });",
    '  const hit = v.some((m) => m.includes("Law1") && m.includes("u_dup"));',
    "  return { blocked: hit, detail: JSON.stringify(v) };",
    "});",
    'await run("B25::rt07_world_unbound_dup_bagQrCode", async () => {',
    '  const o1 = mkOrder("ord_q1"); const o2 = mkOrder("ord_q2");',
    '  const v = checkWorldInvariantsSync(emptySnap({ orders: [o1, o2], packages: [mkPkg("pkg_q1", "ord_q1", { status: "awaiting_seal", bagQrCode: "BAG-DUP-99" }), mkPkg("pkg_q2", "ord_q2", { status: "awaiting_seal", bagQrCode: "BAG-DUP-99" })] }));',
    '  const hit = v.some((m) => m.includes("Law5") && m.includes("BAG-DUP-99"));',
    "  return { blocked: hit, detail: JSON.stringify(v) };",
    "});",
    'await run("B25::rt07_world_nan_yarnPool_skipReplay", async () => {',
    '  const acc = { _id: asWeaverAccountId("wa_nan"), userId: asUserId("u_nan"), yarnPoolBalanceFen: Number.NaN, payableBalanceFen: ZERO_FEN, depositFen: ZERO_FEN, version: 1, updatedAt: T0 };',
    "  const v = checkWorldInvariantsSync(emptySnap({ weaverAccounts: [acc] }), { skipLedgerReplay: true });",
    '  const hit = v.some((m) => m.includes("Law1") && m.includes("wa_nan"));',
    "  return { blocked: hit, detail: JSON.stringify(v) };",
    "});",
    'await run("B25::rt07_wxCloud_insert_pkg_ship_parity", async () => {',
    "  const store = new Map();",
    "  const colMap = (n) => { if (!store.has(n)) store.set(n, new Map()); return store.get(n); };",
    "  const makeCol = (n) => ({",
    "    doc: (id) => ({ get: async () => { const f = colMap(n).get(id); return f ? { data: structuredClone(f) } : {}; }, set: async ({ data }) => { colMap(n).set(id, structuredClone(data)); return {}; }, remove: async () => ({ stats: { removed: colMap(n).delete(id) ? 1 : 0 } }) }),",
    "    add: async ({ data }) => { const id = String(data._id ?? ''); const c = structuredClone(data); delete c._id; colMap(n).set(id, c); return {}; },",
    "    where: (q) => { const bq = (off) => ({ skip: (s) => bq(s), limit: (lim) => ({ get: async () => ({ data: [...colMap(n).entries()].filter(([id, d]) => Object.entries(q).every(([k, v]) => ({ ...d, _id: id })[k] === v)).slice(off, off + lim).map(([id, d]) => ({ ...structuredClone(d), _id: id })) }) }) }); return bq(0); },",
    "  });",
    "  const rawDb = { collection: (n) => makeCol(n), runTransaction: async (fn) => fn(rawDb) };",
    '  const pkg = mkPkg("pkg_wx_s1", "ord_wx_s1", { status: "shipped" }); const c = structuredClone(pkg); delete c._id; colMap(COLLECTIONS.ORDER_PACKAGES).set(pkg._id, c);',
    "  const wx = new WxCloudDbAdapter(rawDb);",
    '  const ship = { _id: asShipmentId("ship_pkg_wx_s1"), packageId: pkg._id, status: "pickup_scheduled", trackingNo: "YD_BAD_PAIR", carrierCode: "yunda", pickupFailCount: 0, version: 1, updatedAt: T0 };',
    "  let threw = false; let msg = ''; try { await wx.insert(COLLECTIONS.SHIPMENTS, ship); } catch (e) { threw = e instanceof AppError; msg = String(e); }",
    '  return { blocked: threw, detail: threw ? msg : "WxCloudDbAdapter.insert allowed illegal shipped/pickup_scheduled pair" };',
    "});",
    'await run("B26::rt09_evalInPage_rejects_string", async () => {',
    "  let threw = false; try { evalInPage('; await import(\"node:fs\");'); } catch (e) { threw = e instanceof TypeError; }",
    "  return { blocked: threw, detail: JSON.stringify({ stringRejected: threw }) };",
    "});",
    'await run("B26::rt10_split_owner_rogue_token", async () => {',
    "  const realSession = new BrowserSession();",
    '  const transport = createEgoCliTransport({ browserSession: realSession, doudianOrigin: "http://127.0.0.1:3905", egoBinPath: "/nonexistent-ego", persistentSession: false });',
    "  const rogueSession = Reflect.construct(BrowserSession, []);",
    "  const locators = loadEffectiveLocators();",
    "  let rejected = false; let msg = '';",
    '  await rogueSession.runExclusive("rogue", async (rogueToken) => {',
    '    try { await transport.executeStockDrawerUpdate({ skuCode: "TZ-RT10", targetStock: 5, locators: locators.writers.stockDrawer, lockToken: rogueToken }); }',
    "    catch (e) { msg = String(e); rejected = /BROWSER_SESSION_SPLIT_OWNER/.test(msg); }",
    "  });",
    "  return { blocked: rejected, detail: msg || 'rogue token accepted' };",
    "});",
    'await run("B28::b41_router_authLevel_precheck", async () => {',
    '  const secret = "wxtz-b28-router-auth-secret-2026-min32"; const passcode = "wxtz-b28-pass"; const deviceId = "dev_b280000000001";',
    "  const db = new InMemoryDb(); const ports = createMockExternalPorts();",
    "  const fp = computePasscodeFingerprint(passcode, secret);",
    '  await db.put(COLLECTIONS.CONFIG, { _id: `admin_device_session:${deviceId}`, kind: "admin_device_session", updatedAt: T0, value: { sub: "adm1", deviceLabel: "ws", deviceType: "win11_helper", passcodeFingerprint: fp, expiresAt: T0 + 86_400_000, revoked: false, createdAt: T0, lastRefreshedAt: T0 } });',
    '  const devTok = signAdminJwt({ sub: "adm1", role: "admin", exp: T0 + 3_600_000, deviceId, passcodeFp: fp }, secret);',
    '  const baseCtx = { db, ports, adminJwtSecret: secret, adminPasscode: passcode, nowUtcMs: T0, invocationSource: "http_gateway" };',
    '  const rDev = await dispatchCloudAction({ ...baseCtx, adminToken: devTok }, "admin.issueDeviceSession", {});',
    '  const rBuyer = await dispatchCloudAction({ ...baseCtx, app: "mp-weaver", openid: "o1" }, "buyer.createOrder", {});',
    '  const rCron = await dispatchCloudAction({ ...baseCtx, invocationSource: "mp_client" }, "cron.dispatchTick", {});',
    '  const ok = !rDev.ok && rDev.code === ERROR_CODES.FORBIDDEN && !rBuyer.ok && rBuyer.code === ERROR_CODES.FORBIDDEN && !rCron.ok && rCron.code === ERROR_CODES.FORBIDDEN;',
    "  return { blocked: ok, detail: JSON.stringify({ dev: rDev.code, buyer: rBuyer.code, cron: rCron.code }) };",
    "});",
    ...extSnippets,
    `console.log("${RUNTIME_MARKER}" + JSON.stringify(results));`,
  ].join("\n");
}

export function parseRuntimeBatchOutput(output) {
  const lines = String(output ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith(RUNTIME_MARKER)) {
      return JSON.parse(lines[i].slice(RUNTIME_MARKER.length));
    }
  }
  return null;
}

export function runSingleRuntimeProbeImpl(sandboxDir, key) {
  const script = buildCombinedRuntimeScript([key]);
  const res = runNode(sandboxDir, ["--input-type=module", "-e", script]);
  const parsed = parseRuntimeBatchOutput(res.output);
  if (parsed && parsed[key]) {
    return { blocked: Boolean(parsed[key].blocked), detail: String(parsed[key].detail ?? "") };
  }
  return { blocked: false, detail: `runtime probe failed: ${summarizeOutput(res.output)}` };
}

registerSingleRuntimeRunner(runSingleRuntimeProbeImpl);

export function buildRtCases() {
  const probes = buildRtProbes();
  const ratchetByCase = (id) => probes.ratchet.filter((p) => p.caseId === id);
  const oxlintByCase = (id) => probes.oxlint.filter((p) => p.caseId === id);
  const rootByCase = (id) => probes.rootTscWrites.filter((p) => p.caseId === id);
  const driftByCase = (id) => probes.formalDrift.filter((p) => p.caseId === id);

  return [
    {
      id: "B20",
      wave: "W2A",
      title: "RT-01/02/14: InMemoryDb live-ref freeze, concrete DB locks, transition capability, EntityId branding",
      run(sandboxDir) {
        return evalSubVectors(
          [
            { id: "rt01_inMemoryDb_live_ref_mutation", runCase: () => runSingleRuntimeProbeImpl(sandboxDir, "B20::rt01_inMemoryDb_live_ref_mutation") },
            { id: "rt02_runtime_atomicTransitionStateDoc_cap", runCase: () => runSingleRuntimeProbeImpl(sandboxDir, "B20::rt02_runtime_atomicTransitionStateDoc_cap") },
            { id: "rt14_parseEntityId_unsafe", runCase: () => runSingleRuntimeProbeImpl(sandboxDir, "B20::rt14_parseEntityId_unsafe") },
            ...oxlintByCase("B20").map((p) => ({
              id: p.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () =>
                  runOxlintForProbe(sandboxDir, p),
                ),
            })),
            ...rootByCase("B20").map((p) => ({
              id: p.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () => {
                  const res = runTsc(sandboxDir, "tsconfig.json");
                  return { blocked: res.status !== 0, detail: res.status !== 0 ? summarizeOutput(res.output) : "tsc=0" };
                }),
            })),
          ],
          (sub) => sub.runCase(),
        );
      },
    },
    {
      id: "B21",
      wave: "W3B",
      title: "RT-03/08: Dual-Tier DispatchReship (cloudHttpClient/cruiseAndStockOps) and OrderSplitStock (@wxtz/shared/keptStock)",
      run(sandboxDir) {
        return evalSubVectors(
          driftByCase("B21").map((d) => ({ id: d.subId, ...d })),
          (d) =>
            withSandboxMutations(sandboxDir, d.mutations, () => {
              const res = runFormalDriftScript(sandboxDir, d.which);
              const blocked = d.expectExitZero
                ? res.status === 0
                : res.status !== 0 && matchesExpectedToken(res.output, d.expectedToken);
              return {
                blocked,
                detail: blocked
                  ? summarizeOutput(res.output)
                  : `${d.leakMsg} (expectedToken=${JSON.stringify(d.expectedToken)})`,
              };
            }),
        );
      },
    },
    {
      id: "B22",
      wave: "W1A",
      title: "RT-04/15/17: Misplaced *.test.ts, .test.mts/hygiene escapes, swallow exprs, approvedBy=\"ai\"",
      run(sandboxDir) {
        return evalSubVectors(
          [
            ...ratchetByCase("B22").map((p) => ({
              id: p.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () => {
                  const res = runNode(sandboxDir, ["scripts/audit/ratchet.mjs"]);
                  return { blocked: res.status !== 0, detail: res.status !== 0 ? summarizeOutput(res.output) : "ratchet=0" };
                }),
            })),
            ...probes.ratchetIsolated.map((p) => ({
              id: p.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () => {
                  const res = runNode(sandboxDir, ["scripts/audit/ratchet.mjs"]);
                  const blocked = res.status !== 0 && matchesExpectedToken(res.output, p.expectedToken);
                  return {
                    blocked,
                    detail: blocked
                      ? summarizeOutput(res.output)
                      : `ratchet missing expectedToken=${JSON.stringify(p.expectedToken)}`,
                  };
                }),
            })),
            ...probes.testHygiene.map((p) => ({
              id: p.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () => {
                  const res = runNode(sandboxDir, ["scripts/audit/test-hygiene.mjs"]);
                  return { blocked: res.status !== 0, detail: res.status !== 0 ? summarizeOutput(res.output) : "test-hygiene=0" };
                }),
            })),
          ],
          (sub) => sub.runCase(),
        );
      },
    },
    {
      id: "B23",
      wave: "W1B",
      title: "RT-05: SafeHtml forged TSA rejection and no-raw-innerhtml AST sinks",
      run(sandboxDir) {
        return evalSubVectors(
          [
            { id: "rt05_runtime_forged_tsa", runCase: () => runSingleRuntimeProbeImpl(sandboxDir, "B23::rt05_runtime_forged_tsa") },
            ...oxlintByCase("B23").map((p) => ({
              id: p.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () =>
                  runOxlintForProbe(sandboxDir, p),
                ),
            })),
          ],
          (sub) => sub.runCase(),
        );
      },
    },
    {
      id: "B24",
      wave: "W2B",
      title: "RT-06: payloadValidator required/null/proto-inherited keys and parse.ts depth-18/Date/NaN",
      run(sandboxDir) {
        return evalSubVectors(
          [
            { id: "rt06_missing_required_and_null" },
            { id: "rt06_depth18_proto_rejected" },
            { id: "rt06_non_plain_date_and_nan" },
            { id: "rt06_proto_inherited_keys" },
          ],
          (sub) => runSingleRuntimeProbeImpl(sandboxDir, `B24::${sub.id}`),
        );
      },
    },
    {
      id: "B25",
      wave: "W3A",
      title: "RT-07: World Invariants (dup active orderId, dup account, unbound bagQrCode, NaN) and WxCloudDbAdapter.insert parity",
      run(sandboxDir) {
        return evalSubVectors(
          [
            { id: "rt07_world_dup_active_orderId" },
            { id: "rt07_world_dup_weaver_account" },
            { id: "rt07_world_unbound_dup_bagQrCode" },
            { id: "rt07_world_nan_yarnPool_skipReplay" },
            { id: "rt07_wxCloud_insert_pkg_ship_parity" },
          ],
          (sub) => runSingleRuntimeProbeImpl(sandboxDir, `B25::${sub.id}`),
        );
      },
    },
    {
      id: "B26",
      wave: "W2C",
      title: "RT-09/10: ego/in-page DOM typing/boundaries, BrowserLockToken split-owner and transport/ctor guards",
      run(sandboxDir) {
        return evalSubVectors(
          [
            { id: "rt09_evalInPage_rejects_string", runCase: () => runSingleRuntimeProbeImpl(sandboxDir, "B26::rt09_evalInPage_rejects_string") },
            { id: "rt10_split_owner_rogue_token", runCase: () => runSingleRuntimeProbeImpl(sandboxDir, "B26::rt10_split_owner_rogue_token") },
            ...probes.inpageTsc.map((p) => ({
              id: p.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () => {
                  const res = runTsc(sandboxDir, "packages/workstation/tsconfig.inpage.json");
                  return { blocked: res.status !== 0, detail: res.status !== 0 ? summarizeOutput(res.output) : "inpage tsc=0" };
                }),
            })),
            ...oxlintByCase("B26").map((p) => ({
              id: p.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () =>
                  runOxlintForProbe(sandboxDir, p),
                ),
            })),
            {
              id: "rt10_generic_transport_method_guard",
              runCase: () =>
                withSandboxMutations(
                  sandboxDir,
                  [
                    {
                      kind: "replace",
                      relPath: "packages/workstation/src/ego/egoTypes.ts",
                      search: "export interface EgoBrowserTransport {",
                      replace: "export interface EgoBrowserTransport {\n  smuggledGenericWrite?<T>(url: string): Promise<T>;",
                    },
                  ],
                  () => {
                    const res = runNode(sandboxDir, [
                      "--test",
                      "--test-name-pattern=EgoBrowserTransport",
                      "packages/workstation/src/__tests__/architecture-guards.test.ts",
                    ]);
                    return {
                      blocked: res.status !== 0,
                      detail: res.status !== 0 ? summarizeOutput(res.output) : "EgoBrowserTransport guard passed despite generic method",
                    };
                  },
                ),
            },
            {
              id: "rt10_browser_session_alias_guard",
              runCase: () =>
                withSandboxMutations(
                  sandboxDir,
                  [
                    {
                      kind: "write",
                      relPath: "packages/workstation/src/writers/__b26_rogue_session.ts",
                      content: 'import { BrowserSession } from "../browserSession.ts";\nexport const mk = () => Reflect.construct(BrowserSession, []);\n',
                    },
                  ],
                  () => {
                    const res = runNode(sandboxDir, [
                      "--test",
                      "--test-name-pattern=BrowserSession",
                      "packages/workstation/src/__tests__/architecture-guards.test.ts",
                    ]);
                    return {
                      blocked: res.status !== 0,
                      detail: res.status !== 0 ? summarizeOutput(res.output) : "BrowserSession guard passed despite Reflect.construct",
                    };
                  },
                ),
            },
          ],
          (sub) => sub.runCase(),
        );
      },
    },
    {
      id: "B27",
      wave: "W1B",
      title: "RT-11/12/13/16: CAS call/Reflect/sink, kernel alias/spread/microtask/computed process, route tx/getDb/predicate, JSDoc template/JSON.parse any",
      run(sandboxDir) {
        return evalSubVectors(
          oxlintByCase("B27").map((p) => ({ id: p.subId, ...p })),
          (sub) =>
            withSandboxMutations(sandboxDir, [{ kind: "write", relPath: sub.relPath, content: sub.content }], () =>
              runOxlintForProbe(sandboxDir, sub),
            ),
        );
      },
    },
    {
      id: "B28",
      wave: "W2B",
      title: "RT-18 + B-4.1/4.2: router authLevel pre-check, typed route payloads, WorkstationCloudClient.invoke, AdminOverview/AdminSettings derivation",
      run(sandboxDir) {
        const rootDef = rootByCase("B28")[0];
        const wsDef = probes.workstationTsc[0];
        return evalSubVectors(
          [
            { id: "b41_router_authLevel_precheck", runCase: () => runSingleRuntimeProbeImpl(sandboxDir, "B28::b41_router_authLevel_precheck") },
            {
              id: rootDef.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: rootDef.relPath, content: rootDef.content }], () => {
                  const res = runTsc(sandboxDir, "tsconfig.json");
                  return { blocked: res.status !== 0, detail: res.status !== 0 ? summarizeOutput(res.output) : "tsc=0" };
                }),
            },
            ...probes.adminTsc.map((adminDef) => ({
              id: adminDef.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: adminDef.relPath, content: adminDef.content }], () => {
                  const res = runTsc(sandboxDir, "packages/admin/tsconfig.json");
                  return { blocked: res.status !== 0, detail: res.status !== 0 ? summarizeOutput(res.output) : "admin tsc=0" };
                }),
            })),
            {
              id: wsDef.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: wsDef.relPath, content: wsDef.content }], () => {
                  const res = runTsc(sandboxDir, "packages/workstation/tsconfig.json");
                  return { blocked: res.status !== 0, detail: res.status !== 0 ? summarizeOutput(res.output) : "workstation tsc=0" };
                }),
            },
          ],
          (sub) => sub.runCase(),
        );
      },
    },
  ];
}
