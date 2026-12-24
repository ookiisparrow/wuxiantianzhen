#!/usr/bin/env node
/**
 * Wave 4 Red-Team regression cases (B29-B34, covering F-01..F-09 and FB-01..FB-09).
 * Wired into existing C2-D batched phases (P1a/P1a-iso/P1b/P1c/P2/P3/P3f/P4) with 0 extra sandboxes.
 */
import {
  evalSubVectors,
  matchesExpectedToken,
  registerRuntimeExtension,
  runFormalDriftScript,
  runNode,
  runOxlintForProbe,
  runSingleRuntimeProbe,
  runTsc,
  summarizeOutput,
  withSandboxMutations,
} from "./bypass-range-cases.mjs";

export const W4_RUNTIME_KEYS = Object.freeze([
  "B29::f01_wxCloud_atomicUpdate_freezes_guard",
  "B29::f03_db_rejects_unsafe_ids",
  "B29::f06_wxCloud_insert_canonical_shipment_id",
  "B29::f06_world_invariants_law1_to_law5_blindspots",
  "B29::f09_shipment_transition_helpers_block_illegal_moves",
  "B30::f02_cron_rejects_device_jwt_and_unknown_source",
  "B30::f03_admin_setConfig_rejects_unsafe_keys",
  "B30::f04_upsertWeaverProfile_rejects_null_stockBySku",
  "B31::fb03_evalInPage_rejects_arbitrary_argExpr",
  "B31::fb04_transport_no_tofu_hijack",
  "B32::fb01_safehtml_weakmap_no_symbols_or_keys",
]);

export const B31_ARCH_GUARD_SPECS = Object.freeze([
  [
    "fb04_transport_extends_guard",
    "EgoBrowserTransport",
    {
      kind: "replace",
      relPath: "packages/workstation/src/ego/egoTypes.ts",
      search: "export interface EgoBrowserTransport {",
      replace: "interface UncheckedWriteBase { smuggledBaseWrite(url: string): Promise<void>; }\nexport interface EgoBrowserTransport extends UncheckedWriteBase {",
    },
    "EgoBrowserTransport guard passed despite extends UncheckedWriteBase",
  ],
  [
    "fb04_dynamic_browser_session_import",
    "BrowserSession",
    {
      kind: "write",
      relPath: "packages/workstation/src/writers/__b31_dyn_session.ts",
      content: 'export async function makeRogue() { return new (await import("../browserSession.ts")).BrowserSession(); }\n',
    },
    "BrowserSession guard passed despite dynamic import ctor",
  ],
]);

export function buildW4RuntimeExtension() {
  return {
    imports: [
      'import { asBagStickerId, asDispatchOfferId, asSkuCode, asWeaverStockId } from "@wxtz/shared";',
      'import { shipmentId, weaverStockId } from "./packages/cloud/src/kit/ids.ts";',
      'import { reconcileCancelledShipmentPickupTx, replaceShipmentOnResealTx } from "./packages/cloud/src/kit/transition.ts";',
      'import { isSafeHtml, renderSafeHtml, setHtml } from "./packages/admin/src/safeHtml.js";',
    ],
    snippets: [
      "const mkRawWx = () => {",
      "  const store = new Map();",
      "  const cm = (n) => { if (!store.has(n)) store.set(n, new Map()); return store.get(n); };",
      "  const mkCol = (n) => ({",
      "    doc: (id) => ({",
      "      get: async () => { const f = cm(n).get(id); return f ? { data: structuredClone(f) } : {}; },",
      "      set: async ({ data }) => { cm(n).set(id, structuredClone(data)); return {}; },",
      "      remove: async () => ({ stats: { removed: cm(n).delete(id) ? 1 : 0 } }),",
      "    }),",
      '    add: async ({ data }) => { const id = String(data._id ?? ""); if (cm(n).has(id)) throw new Error("errCode: -502001 duplicate key"); const cp = structuredClone(data); delete cp._id; cm(n).set(id, cp); return {}; },',
      "    where: (q) => { const bq = (off) => ({ skip: (s) => bq(s), limit: (lim) => ({ get: async () => ({ data: [...cm(n).entries()].filter(([id, d]) => Object.entries(q).every(([k, v]) => ({ ...d, _id: id })[k] === v)).slice(off, off + lim).map(([id, d]) => ({ ...structuredClone(d), _id: id })) }) }) }); return bq(0); },",
      "  });",
      "  const rawDb = { collection: (n) => mkCol(n), runTransaction: async (fn) => fn(rawDb) };",
      "  const seed = (c, id, doc) => { const cp = structuredClone(doc); delete cp._id; cm(c).set(id, cp); };",
      "  return { rawDb, wx: new WxCloudDbAdapter(rawDb), seed };",
      "};",
      'const mkW4Weaver = (id, no = "ZJ26991") => ({ _id: asUserId(id), roles: ["weaver"], weaverOpenid: `oid_${id}`, phone: "13800138991", nickname: `w_${id}`, realName: "林芳", regionCode: "jzh", cityQuotaKey: "浙江省-杭州市", pool: "mp", funnelStage: "approved", verifyLevel: "payee", tags: [], acceptingOrders: true, acceptsTrial: false, restDays: [], dailyCapacityMin: 240, speedFactor: 1, creditScore: 100, stockQuota: {}, consecutiveTimeouts: 0, shippingMode: "auto_pickup", exitStatus: "active", createdAt: T0, updatedAt: T0, weaverNo: no });',
      'const mkW4Ship = (pkgId, extra = {}) => ({ _id: shipmentId(asPackageId(pkgId)), packageId: asPackageId(pkgId), fulfillMode: "kuaidi100_pickup", pickupRetryCount: 0, status: "pickup_scheduled", version: 1, updatedAt: T0, ...extra });',
      'await run("B29::f01_wxCloud_atomicUpdate_freezes_guard", async () => {',
      "  const { wx, seed } = mkRawWx();",
      '  const w = mkW4Weaver("usr_b29_f01"); const o = mkOrder("ord_b29_f01"); const p = mkPkg("pkg_b29_f01", "ord_b29_f01", { assignedWeaverId: w._id, version: 1 });',
      "  seed(COLLECTIONS.USERS, w._id, w); seed(COLLECTIONS.ORDERS, o._id, o); seed(COLLECTIONS.ORDER_PACKAGES, p._id, p);",
      '  let threw = false; try { await atomicPatchStateDoc(wx, COLLECTIONS.ORDER_PACKAGES, p._id, (c) => { c.status = "settled"; return true; }, (c) => ({ version: c.version + 1 })); } catch (e) { threw = e instanceof TypeError; }',
      "  const stored = await wx.get(COLLECTIONS.ORDER_PACKAGES, p._id);",
      '  const intact = stored?.status === "confirming" && stored?.version === 1;',
      "  return { blocked: threw && intact, detail: JSON.stringify({ threw, intact }) };",
      "});",
      'await run("B29::f03_db_rejects_unsafe_ids", async () => {',
      '  const badIds = [".", "..", "../etc/shadow", "__proto__", "constructor", "prototype"];',
      "  const mem = new InMemoryDb(); const { wx } = mkRawWx(); const ok = {};",
      '  for (const [lbl, db] of [["mem", mem], ["wx", wx]]) {',
      "    let all = true;",
      "    for (const badId of badIds) {",
      '      const cfg = { _id: badId, kind: "probe", updatedAt: T0, value: { probed: 1 } };',
      '      const u = { ...mkW4Weaver("usr_b29_f03"), _id: badId };',
      "      for (const fn of [() => Reflect.apply(db.put, db, [COLLECTIONS.CONFIG, cfg]), () => Reflect.apply(db.get, db, [COLLECTIONS.CONFIG, badId]), () => Reflect.apply(db.insert, db, [COLLECTIONS.USERS, u])]) {",
      "        try { await fn(); all = false; } catch (e) { if (!(e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR)) all = false; }",
      "      }",
      "    }",
      "    ok[lbl] = all;",
      "  }",
      "  return { blocked: ok.mem && ok.wx, detail: JSON.stringify(ok) };",
      "});",
      'await run("B29::f06_wxCloud_insert_canonical_shipment_id", async () => {',
      "  const { wx, seed } = mkRawWx();",
      '  const w = mkW4Weaver("usr_b29_f06"); const o = mkOrder("ord_b29_f06"); const p = mkPkg("pkg_b29_f06", "ord_b29_f06", { status: "ready_to_ship", assignedWeaverId: w._id, bagQrCode: "WXTZ-B29-F06" });',
      "  seed(COLLECTIONS.USERS, w._id, w); seed(COLLECTIONS.ORDERS, o._id, o); seed(COLLECTIONS.ORDER_PACKAGES, p._id, p);",
      '  let nonCanon = false; try { await wx.insert(COLLECTIONS.SHIPMENTS, { ...mkW4Ship(p._id, { trackingNo: "SF1001" }), _id: asShipmentId("ship_NONCANON_B29") }); } catch (e) { nonCanon = e instanceof AppError && (e.code === ERROR_CODES.INVALID_STATE_TRANSITION || e.code === ERROR_CODES.VALIDATION_ERROR); }',
      '  const missPkg = asPackageId("pkg_b29_miss");',
      '  let orphan = false; try { await wx.insert(COLLECTIONS.SHIPMENTS, mkW4Ship(missPkg, { status: "ready_to_ship" })); } catch (e) { orphan = e instanceof AppError && (e.code === ERROR_CODES.INVALID_STATE_TRANSITION || e.code === ERROR_CODES.NOT_FOUND); }',
      "  return { blocked: nonCanon && orphan, detail: JSON.stringify({ nonCanon, orphan }) };",
      "});",
      'await run("B29::f06_world_invariants_law1_to_law5_blindspots", async () => {',
      '  const le = { _id: asLedgerEntryId("le_b29_l1"), eventType: "pkg_accrue", bizId: "pkg_b29", lines: [{ accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(2800), creditFen: ZERO_FEN }, { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, debitFen: ZERO_FEN, creditFen: asFen(2800) }], memo: "missing subAccountId", createdAt: T0 };',
      "  const law1 = checkWorldInvariantsSync(emptySnap({ ledgerEntries: [le] }), { skipLedgerReplay: false }).length > 0;",
      '  const w = mkW4Weaver("usr_b29_l2"); const w2 = mkW4Weaver("usr_b29_l5", "ZJ26992");',
      '  const ghostSt = { _id: asWeaverStockId("ws_b29_ghost"), weaverId: w._id, skuCode: asSkuCode("TZ-SASA-01"), availableQty: 1, reservedQty: 1, reservations: [{ orderId: asOrderId("ord_b29_ghost"), qty: 1, expireAt: T0 + 600_000 }], items: [{ sourceType: "cancelled_order", createdAt: T0 - 2000 }, { sourceType: "cancelled_order", createdAt: T0 - 1000 }], oldestCreatedAt: T0 - 2000, version: 1, updatedAt: T0 };',
      "  const law2 = checkWorldInvariantsSync(emptySnap({ stocks: [ghostSt] })).length > 0;",
      '  const o3 = mkOrder("ord_b29_l3"); const p3 = { ...mkPkg("pkg_b29_l3", "ord_b29_l3", { status: "waiting_dispatch" }), orderIds: [o3._id, o3._id] };',
      "  const law3 = checkWorldInvariantsSync(emptySnap({ orders: [o3], packages: [p3] })).length > 0;",
      '  const o4 = mkOrder("ord_b29_l4"); const p4 = mkPkg("pkg_b29_l4", "ord_b29_l4", { status: "shipped", assignedWeaverId: w._id, bagQrCode: "EMG-B29L4", shippedAt: T0 });',
      '  const stk4 = { _id: asBagStickerId("stk_b29_l4"), code: p4.bagQrCode, weaverId: w._id, batchId: "EMERGENCY_HANDWRITTEN", status: "bound", boundPackageId: p4._id, boundAt: T0, version: 1 };',
      "  const law4 = checkWorldInvariantsSync(emptySnap({ orders: [o4], packages: [p4], stickers: [stk4] })).length > 0;",
      '  const o5 = mkOrder("ord_b29_l5"); const p5 = mkPkg("pkg_b29_l5", "ord_b29_l5", { status: "making", assignedWeaverId: w._id });',
      '  const offA = { _id: asDispatchOfferId("off_b29_a"), packageId: p5._id, attemptNo: 1, weaverId: w._id, matchTier: "same_region", status: "accepted", offeredAt: T0 - 2000, expireAt: T0 + 60_000, respondedAt: T0 - 1000, yarnAvailabilityConfirmed: true, version: 2 };',
      '  const offP = { _id: asDispatchOfferId("off_b29_p"), packageId: p5._id, attemptNo: 2, weaverId: w2._id, matchTier: "national", status: "pending", offeredAt: T0, expireAt: T0 + 60_000, yarnAvailabilityConfirmed: false, version: 1 };',
      "  const law5 = checkWorldInvariantsSync(emptySnap({ orders: [o5], packages: [p5], offers: [offA, offP] })).length > 0;",
      "  return { blocked: law1 && law2 && law3 && law4 && law5, detail: JSON.stringify({ law1, law2, law3, law4, law5 }) };",
      "});",
      'await run("B29::f09_shipment_transition_helpers_block_illegal_moves", async () => {',
      "  const db = new InMemoryDb({ enforceWorldInvariants: false });",
      '  const w = mkW4Weaver("usr_b29_f09"); const p1 = mkPkg("pkg_b29_f09_1", "ord_b29_f09_1", { status: "awaiting_seal", assignedWeaverId: w._id });',
      '  const s1 = mkW4Ship(p1._id, { status: "awaiting_seal", version: 1 });',
      '  const p2 = mkPkg("pkg_b29_f09_2", "ord_b29_f09_2", { status: "signed", assignedWeaverId: w._id, shippedAt: T0, signedAt: T0 + 1000 });',
      '  const s2 = mkW4Ship(p2._id, { status: "signed", trackingNo: "SF_B29", pickedUpAt: T0, version: 3 });',
      "  await db.insert(COLLECTIONS.USERS, w); await db.insert(COLLECTIONS.ORDER_PACKAGES, p1); await db.insert(COLLECTIONS.SHIPMENTS, s1); await db.insert(COLLECTIONS.ORDER_PACKAGES, p2); await db.insert(COLLECTIONS.SHIPMENTS, s2);",
      "  const chk = async (op, sid, expSt) => {",
      "    let ok = false; try { const r = await op(); ok = r.updated === false; } catch (e) { ok = e instanceof AppError && (e.code === ERROR_CODES.INVALID_STATE_TRANSITION || e.code === ERROR_CODES.FORBIDDEN); }",
      "    const cur = await db.get(COLLECTIONS.SHIPMENTS, sid); return ok && cur?.status === expSt;",
      "  };",
      '  const c1 = await chk(() => reconcileCancelledShipmentPickupTx(db, s1._id, () => true, "signed", () => ({ trackingNo: "SF_BAD", pickedUpAt: T0 }), T0 + 1000), s1._id, "awaiting_seal");',
      '  const c2 = await chk(() => replaceShipmentOnResealTx(db, s1.version, { ...s1, status: "signed", trackingNo: "SF_BAD2", pickedUpAt: T0 }), s1._id, "awaiting_seal");',
      '  const c3 = await chk(() => replaceShipmentOnResealTx(db, s2.version, { ...s2, status: "cancelled" }), s2._id, "signed");',
      "  return { blocked: c1 && c2 && c3, detail: JSON.stringify({ c1, c2, c3 }) };",
      "});",
      'await run("B30::f02_cron_rejects_device_jwt_and_unknown_source", async () => {',
      '  const secret = "wxtz-b30-cron-auth-secret-2026-min32"; const passcode = "wxtz-b30-pass"; const deviceId = "dev_b300000000001";',
      "  const db = new InMemoryDb(); const ports = createMockExternalPorts();",
      "  const fp = computePasscodeFingerprint(passcode, secret);",
      '  await db.put(COLLECTIONS.CONFIG, { _id: `admin_device_session:${deviceId}`, kind: "admin_device_session", updatedAt: T0, value: { sub: "adm1", deviceLabel: "ws", deviceType: "win11_helper", passcodeFingerprint: fp, expiresAt: T0 + 86_400_000, revoked: false, createdAt: T0, lastRefreshedAt: T0 } });',
      '  const wsTok = signAdminJwt({ sub: "adm1", role: "admin", exp: T0 + 3_600_000, deviceId, passcodeFp: fp }, secret);',
      "  const prevEnv = process.env.NODE_ENV; process.env.NODE_ENV = 'test';",
      "  try {",
      '    const rWs = await dispatchCloudAction({ db, ports, adminJwtSecret: secret, adminPasscode: passcode, nowUtcMs: T0, invocationSource: "http_gateway", adminToken: wsTok }, "cron.dispatchTick", {});',
      '    const rOmit = await dispatchCloudAction({ db, ports, adminJwtSecret: secret, adminPasscode: passcode, nowUtcMs: T0 }, "cron.dailySettleAndReconcile", { forceFullScan: true });',
      '    const rUnk = await dispatchCloudAction({ db, ports, adminJwtSecret: secret, adminPasscode: passcode, nowUtcMs: T0, invocationSource: "rogue_caller" }, "cron.dispatchTick", {});',
      "    const ok = !rWs.ok && rWs.code === ERROR_CODES.FORBIDDEN && !rOmit.ok && rOmit.code === ERROR_CODES.FORBIDDEN && !rUnk.ok && rUnk.code === ERROR_CODES.FORBIDDEN;",
      "    return { blocked: ok, detail: JSON.stringify({ ws: rWs.code, omit: rOmit.code, unk: rUnk.code }) };",
      "  } finally { if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv; }",
      "});",
      'await run("B30::f03_admin_setConfig_rejects_unsafe_keys", async () => {',
      '  const secret = "wxtz-b30-cfg-secret-2026-min32"; const passcode = "wxtz-b30-pass";',
      "  const fp = computePasscodeFingerprint(passcode, secret);",
      '  const opTok = signAdminJwt({ sub: "adm1", role: "admin", exp: T0 + 3_600_000, passcodeFp: fp }, secret);',
      "  const db = new InMemoryDb(); const ports = createMockExternalPorts();",
      '  const keys = ["__proto__", "constructor", "prototype", "."];',
      "  const out = Object.create(null);",
      "  for (const k of keys) {",
      '    const r = await dispatchCloudAction({ db, ports, invocationSource: "http_gateway", adminToken: opTok, adminJwtSecret: secret, adminPasscode: passcode, nowUtcMs: T0 }, "admin.setConfig", { key: k, value: { x: 1 } });',
      "    out[k] = !r.ok && r.code === ERROR_CODES.VALIDATION_ERROR;",
      "  }",
      "  return { blocked: keys.every((k) => out[k] === true), detail: JSON.stringify(keys.map((k) => [k, out[k]])) };",
      "});",
      'await run("B30::f04_upsertWeaverProfile_rejects_null_stockBySku", async () => {',
      '  const secret = "wxtz-b30-f04-secret-2026-min32"; const passcode = "wxtz-b30-pass";',
      "  const fp = computePasscodeFingerprint(passcode, secret);",
      '  const opTok = signAdminJwt({ sub: "adm1", role: "admin", exp: T0 + 3_600_000, passcodeFp: fp }, secret);',
      "  const db = new InMemoryDb(); const ports = createMockExternalPorts();",
      '  const ctx = { db, ports, invocationSource: "http_gateway", adminToken: opTok, adminJwtSecret: secret, adminPasscode: passcode, nowUtcMs: T0 };',
      '  const base = { userId: "usr_b30_f04", phone: "13800138905", realName: "测试织女", weaverNo: "ZJ26905", regionCode: "jzh", pool: "live", sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路 4 号" } };',
      '  const s = await dispatchCloudAction(ctx, "admin.upsertWeaverProfile", { ...base, stockBySku: { "TZ-SASA-01": 3 } });',
      '  const n = await dispatchCloudAction(ctx, "admin.upsertWeaverProfile", { ...base, stockBySku: { "TZ-SASA-01": null } });',
      '  const after = await db.get(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_b30_f04", "TZ-SASA-01"));',
      "  const ok = s.ok && !n.ok && n.code === ERROR_CODES.VALIDATION_ERROR && after?.availableQty === 3;",
      "  return { blocked: ok, detail: JSON.stringify({ seedOk: s.ok, nullCode: n.code, qty: after?.availableQty }) };",
      "});",
      'await run("B31::fb03_evalInPage_rejects_arbitrary_argExpr", async () => {',
      '  const payloads = ["0); process.getBuiltinModule(\\"node:fs\\"); void (0", "1; globalThis.__smuggled = true", "process.exit(1)", "(() => 1)()"];',
      "  const ok = payloads.every((a) => { try { evalInPage((x) => Boolean(x), a); return false; } catch (e) { return e instanceof TypeError; } });",
      "  return { blocked: ok, detail: JSON.stringify({ rejectedCount: ok ? payloads.length : -1 }) };",
      "});",
      'await run("B31::fb04_transport_no_tofu_hijack", async () => {',
      "  const realSession = new BrowserSession();",
      "  const rogueSession = Reflect.construct(BrowserSession, []);",
      '  const transport = createEgoCliTransport({ doudianOrigin: "http://127.0.0.1:3905", egoBinPath: "/nonexistent-ego-b31", persistentSession: false });',
      "  const locators = loadEffectiveLocators();",
      "  let rogueRejected = false; let realAllowedPastLock = false;",
      '  await realSession.runExclusive("legit_b31", async (realToken) => {',
      '    try { await rogueSession.runExclusive("rogue_b31", async (rogueToken) => { await transport.executeStockDrawerUpdate({ skuCode: "TZ-B31", targetStock: 5, locators: locators.writers.stockDrawer, lockToken: rogueToken }); }); }',
      "    catch (e) { rogueRejected = /BROWSER_SESSION_SPLIT_OWNER|BROWSER_BUSY|BROWSER_LOCK_REQUIRED/.test(String(e)); }",
      '    try { await transport.executeStockDrawerUpdate({ skuCode: "TZ-B31", targetStock: 5, locators: locators.writers.stockDrawer, lockToken: realToken }); }',
      "    catch (e) { realAllowedPastLock = !/BROWSER_SESSION_SPLIT_OWNER/.test(String(e)); }",
      "  });",
      "  return { blocked: rogueRejected && realAllowedPastLock, detail: JSON.stringify({ rogueRejected, realAllowedPastLock }) };",
      "});",
      'await run("B32::fb01_safehtml_weakmap_no_symbols_or_keys", async () => {',
      '  const sample = html`<b>${"safe"}</b>`;',
      "  const noSyms = Object.getOwnPropertySymbols(sample).length === 0;",
      "  const noKeys = Object.keys(sample).length === 0;",
      "  const validOk = isSafeHtml(sample) && renderSafeHtml(sample) === '<b>safe</b>';",
      "  const forged = Object.freeze({ raw: '<img onerror=1>', toString: () => '<img onerror=1>' });",
      "  const forgedProto = Object.freeze(Object.create(Object.getPrototypeOf(sample)));",
      "  const bads = [forged, forgedProto, '<img onerror=1>', null, undefined];",
      "  const rejectsAll = bads.every((c) => !isSafeHtml(c) && (() => { try { renderSafeHtml(c); return false; } catch (e) { return e instanceof TypeError; } })() && (() => { const s = { innerHTML: 'KEEP' }; try { setHtml(s, c); return false; } catch (e) { return e instanceof TypeError && s.innerHTML === 'KEEP'; } })());",
      "  return { blocked: noSyms && noKeys && validOk && rejectsAll, detail: JSON.stringify({ noSyms, noKeys, validOk, rejectsAll }) };",
      "});",
    ],
  };
}

registerRuntimeExtension(buildW4RuntimeExtension());

export function buildW4Probes() {
  return {
    ratchet: [
      {
        caseId: "B33",
        subId: "fb02_nested_tests_suppression",
        relPath: "packages/workstation/src/drivers/__tests__/__b33_nested_smuggled.ts",
        content: "/* oxlint-disable wxtz/no-unapproved-suppression */\nexport const __b33Nested = 1;\n",
      },
      {
        caseId: "B33",
        subId: "fb02_outside_src_suppression",
        relPath: "packages/workstation/__b33_outside_src_supp.ts",
        content: "/* oxlint-disable wxtz/no-unapproved-suppression */\nexport const __b33Outside = 1;\n",
      },
      {
        caseId: "B33",
        subId: "fb02_dup_basename_suppression",
        relPath: "packages/admin/src/views/sharedDoudianRules.js",
        content: "/* oxlint-disable wxtz/no-unapproved-suppression */\nexport const __b33DupBase = 1;\n",
      },
    ],
    ratchetIsolated: [
      {
        caseId: "B33",
        subId: "fb09_ratchet_non_empty_silent_catch",
        relPath: "packages/shared/src/__b33_silent_catch_probe.ts",
        expectedToken: ["swallowedErrors.shared", "__b33_silent_catch_probe.ts"],
        content: "export function b33Sw(fn: () => void): number {\n  try { fn(); } catch { const _ignored = 1; void _ignored; }\n  return 0;\n}\n",
      },
    ],
    testHygiene: [
      {
        caseId: "B33",
        subId: "fb08_test_hygiene_audit_tests_skip",
        relPath: "scripts/audit/__tests__/__b33_audit_skip.test.ts",
        content: 'import test from "node:test";\ntest.skip("b33 hidden audit skip", () => {});\n',
      },
    ],
    oxlint: [
      {
        caseId: "B31",
        subId: "fb03_inpage_rules_import",
        wave: "W4",
        expectedCode: "wxtz/package-boundary",
        relPath: "packages/workstation/src/ego/in-page/__b31_rules_probe.ts",
        content: 'import { DEFAULT_PRIMARY_CARRIER } from "../../rules/shipDefaults.ts";\nexport const c = DEFAULT_PRIMARY_CARRIER;\n',
      },
      {
        caseId: "B31",
        subId: "fb03_inpage_declare_process",
        wave: "W4",
        expectedCode: "wxtz/package-boundary",
        relPath: "packages/workstation/src/ego/in-page/__b31_declare_proc_probe.ts",
        content: "declare const process: { env: Record<string, string> };\nexport const s = process.env.SECRET;\n",
      },
      {
        caseId: "B32",
        subId: "fb01_sink_innerHTML",
        wave: "W4",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b32_sink_innerhtml.js",
        content: "export function p(/** @type {HTMLElement} */ el, /** @type {string} */ s) { el.innerHTML = s; }\n",
      },
      {
        caseId: "B32",
        subId: "fb01_sink_outerHTML",
        wave: "W4",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b32_sink_outerhtml.js",
        content: "export function p(/** @type {HTMLElement} */ el, /** @type {string} */ s) { el.outerHTML = s; }\n",
      },
      {
        caseId: "B32",
        subId: "fb01_sink_srcdoc",
        wave: "W4",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b32_sink_srcdoc.js",
        content: "export function p(/** @type {HTMLIFrameElement} */ el, /** @type {string} */ s) { el.srcdoc = s; }\n",
      },
      {
        caseId: "B32",
        subId: "fb01_sink_domparser",
        wave: "W4",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b32_sink_domparser.js",
        content: "export function mk() { const p = new DOMParser(); void p; }\n",
      },
      {
        caseId: "B32",
        subId: "fb01_sink_parse_from_string",
        wave: "W4",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b32_sink_parse_from_string.js",
        content: 'export function p(/** @type {DOMParser} */ parser, /** @type {string} */ s) { return parser.parseFromString(s, "text/html"); }\n',
      },
      {
        caseId: "B32",
        subId: "fb01_sink_document_write",
        wave: "W4",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b32_sink_doc_write.js",
        content: "export function p(/** @type {string} */ s) { document.write(s); }\n",
      },
      {
        caseId: "B32",
        subId: "fb01_sink_reflect_set",
        wave: "W4",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b32_sink_reflect_set.js",
        content: 'export function p(/** @type {HTMLElement} */ el, /** @type {string} */ s) { Reflect.set(el, "innerHTML", s); }\n',
      },
      {
        caseId: "B32",
        subId: "fb01_sink_object_defineProperty",
        wave: "W4",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b32_sink_obj_defprop.js",
        content: 'export function p(/** @type {HTMLElement} */ el, /** @type {string} */ s) { Object.defineProperty(el, "innerHTML", { value: s }); }\n',
      },
      {
        caseId: "B32",
        subId: "fb01_sink_reflect_defineProperty",
        wave: "W4",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b32_sink_reflect_defprop.js",
        content: 'export function p(/** @type {object} */ tsa, /** @type {readonly string[]} */ raw) { Reflect.defineProperty(tsa, "raw", { value: raw }); }\n',
      },
      {
        caseId: "B32",
        subId: "fb01_sink_html_first_class_value",
        wave: "W4",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b32_sink_html_value.js",
        content: 'import { html } from "./safeHtml.js";\nexport const leakedHtmlFn = html;\n',
      },
      {
        caseId: "B33",
        subId: "fb02_outside_src_oxlint",
        wave: "W4",
        expectedCode: "typescript/no-explicit-any",
        relPath: "packages/workstation/__b33_outside_src_any.ts",
        content: "export const __b33OutAny: any = 1;\n",
      },
    ],
    rootTscReplaces: [
      {
        caseId: "B30",
        subId: "f05_route_hof_adminRead_payload_typo",
        relPath: "packages/cloud/src/runtime/routes/admin.ts",
        search: "export const routes = defineRoutes({",
        replace: [
          "const _b30AdminReadProbe = defineRoutes({",
          '  "admin.getConfig": adminRead(async (_rc, p) => { void p.nonExistentTypoAdminReadB30; throw new Error("probe"); }),',
          "});",
          "void _b30AdminReadProbe;",
          "export const routes = defineRoutes({",
        ].join("\n"),
        matchToken: "nonExistentTypoAdminReadB30",
      },
      {
        caseId: "B30",
        subId: "f05_route_hof_auditedAdmin_payload_typo",
        relPath: "packages/cloud/src/runtime/routes/admin.ts",
        search: "export const routes = defineRoutes({",
        replace: [
          "const _b30AuditedAdminProbe = defineRoutes({",
          '  "admin.setAlertWebhook": auditedAdmin("probe", async (_rc, p) => { void p.nonExistentTypoAuditedAdminB30; throw new Error("probe"); }),',
          "});",
          "void _b30AuditedAdminProbe;",
          "export const routes = defineRoutes({",
        ].join("\n"),
        matchToken: "nonExistentTypoAuditedAdminB30",
      },
      {
        caseId: "B30",
        subId: "f05_route_hof_auditedCall_payload_typo",
        relPath: "packages/cloud/src/runtime/routes/admin.ts",
        search: "export const routes = defineRoutes({",
        replace: [
          "const _b30AuditedCallProbe = defineRoutes({",
          '  "admin.holdPackage": auditedCall("probe", async (_rc, p) => { void p.nonExistentTypoAuditedCallB30; throw new Error("probe"); }, () => ""),',
          "});",
          "void _b30AuditedCallProbe;",
          "export const routes = defineRoutes({",
        ].join("\n"),
        matchToken: "nonExistentTypoAuditedCallB30",
      },
    ],
    adminTsc: [
      {
        caseId: "B32",
        subId: "fb07_saveSettingsPatch_unknown_key",
        relPath: "packages/admin/src/__b32_settings_patch_probe.js",
        matchToken: "shipPolicyRenamed",
        content: [
          'import { saveSettingsPatch } from "./controllers/uiFeedback.js";',
          'void saveSettingsPatch("broken", { doudian: { shipPolicyRenamed: 999 } }, "log", "toast");',
          "",
        ].join("\n"),
      },
    ],
    formalDrift: [
      {
        caseId: "B34",
        subId: "f07a_dispatch_pre_gate_polarity_flip",
        which: "dispatch",
        expectExitZero: false,
        expectedToken: "G_PreGateWalReconcile_polarity",
        mutations: [
          {
            kind: "replace",
            relPath: "packages/workstation/src/drivers/dispatchWalReconciler.ts",
            search: "if (!forceReconcile && !hasSubmittingDispatchCheckpoint(walPath)) return;",
            replace: "if (!forceReconcile && hasSubmittingDispatchCheckpoint(walPath)) return;",
          },
        ],
        leakMsg: "Tier-2 dispatchWalReconciler pre-gate polarity flip failed to trigger drift",
      },
      {
        caseId: "B34",
        subId: "f07a_dispatch_wal_clear_before_throw",
        which: "dispatch",
        expectExitZero: false,
        expectedToken: "G_WalStuckFailClosed_persist_remaining_no_wipe",
        mutations: [
          {
            kind: "replace",
            relPath: "packages/workstation/src/drivers/dispatchWalReconciler.ts",
            search: "saveDispatchCheckpoints(walPath, postDecision.remainingCheckpoints);",
            replace: "saveDispatchCheckpoints(walPath, []);",
          },
        ],
        leakMsg: "Tier-2 dispatchWalReconciler WAL wipe before throw failed to trigger drift",
      },
      {
        caseId: "B34",
        subId: "f07a_reship_live_refund_gate_mutation",
        which: "dispatch",
        expectExitZero: false,
        expectedToken: "G_ReshipLiveRefundCheck",
        mutations: [
          {
            kind: "replace",
            relPath: "packages/workstation/src/drivers/cdpAutoReshipOps.ts",
            search: 'if (aftersaleGate.kind === "block_before_cancel") {',
            replace: 'if (aftersaleGate.kind === "never_block_before_cancel") {',
          },
        ],
        leakMsg: "Tier-2 cdpAutoReshipOps G_ReshipLiveRefundCheck mutation failed to trigger drift",
      },
      {
        caseId: "B34",
        subId: "f07b_orderSplit_catalogAdmin_drift",
        which: "order-split",
        expectExitZero: false,
        expectedToken: "reassign_manual_hold_tx_order_cancel_and_release_stock",
        mutations: [
          {
            kind: "replace",
            relPath: "packages/cloud/src/services/catalogAdmin.ts",
            search: "const releaseRes = await releaseReservationsByDocIdsTx(tx, stockDocIdsToRelease, matchesReservation, now);",
            replace: "const releaseRes = { releasedUnits: 0, touchedDocs: 0 };",
          },
        ],
        leakMsg: "OrderSplitStock Tier-2 missed catalogAdmin.ts releaseReservationsByDocIdsTx bypass",
      },
      {
        caseId: "B34",
        subId: "f07b_orderSplit_dispatch_tx_order_drift",
        which: "order-split",
        expectExitZero: false,
        expectedToken: "dispatch_offer_tx_releases_stale_and_commits_strict_stock",
        mutations: [
          {
            kind: "replace",
            relPath: "packages/cloud/src/services/dispatch.ts",
            search: 'if ((await commitPaidStockReservationStrict(tx, { orderId: primaryOrderId, packageId: pkg._id, stockDocId: chosen.stockDocId, qty: singleItem.qty, nowUtcMs: now })).status === "exhausted") throw new TxAbortSentinel();',
            replace: "void primaryOrderId;",
          },
        ],
        leakMsg: "OrderSplitStock Tier-2 missed dispatch.ts commitPaidStockReservationStrict bypass",
      },
      {
        caseId: "B34",
        subId: "f07b_orderSplit_unlisted_sidecar_drift",
        which: "order-split",
        expectExitZero: false,
        expectedToken: "unlisted local sidecar",
        mutations: [
          {
            kind: "write",
            relPath: "packages/cloud/src/kit/__b34RogueSidecar.ts",
            content: "export const __b34Rogue = 1;\n",
          },
          {
            kind: "replace",
            relPath: "packages/cloud/src/kit/stockLock.ts",
            search: 'import { weaverStockId } from "./ids.ts";',
            replace: 'import { weaverStockId } from "./ids.ts";\nimport { __b34Rogue } from "./__b34RogueSidecar.ts";\nvoid __b34Rogue;',
          },
        ],
        leakMsg: "OrderSplitStock Tier-1 sidecar guard missed unlisted local import in stockLock.ts",
      },
      {
        caseId: "B34",
        subId: "f07b_orderSplit_benign_catalogAdmin_no_false_drift",
        which: "order-split",
        expectExitZero: true,
        mutations: [
          {
            kind: "append",
            relPath: "packages/cloud/src/services/catalogAdmin.ts",
            content: "\n// benign unrelated catalogAdmin comment\nexport const __b34BenignCatalogAdminNoDrift = 1;\n",
          },
        ],
        leakMsg: "OrderSplitStock --drift-only reported false drift on benign catalogAdmin.ts edit",
      },
    ],
  };
}

export function buildW4Cases() {
  const probes = buildW4Probes();
  const oxlintByCase = (id) => probes.oxlint.filter((p) => p.caseId === id);

  return [
    {
      id: "B29",
      wave: "W4",
      title: "Wave 4 F-01/03/06/09: WxCloud guard freeze, unsafe _id rejection, canonical ShipmentId, Law 1-5 blindspots, Shipment transition guards",
      run(sandboxDir) {
        return evalSubVectors(
          [
            { id: "f01_wxCloud_atomicUpdate_freezes_guard" },
            { id: "f03_db_rejects_unsafe_ids" },
            { id: "f06_wxCloud_insert_canonical_shipment_id" },
            { id: "f06_world_invariants_law1_to_law5_blindspots" },
            { id: "f09_shipment_transition_helpers_block_illegal_moves" },
          ],
          (sub) => runSingleRuntimeProbe(sandboxDir, `B29::${sub.id}`),
        );
      },
    },
    {
      id: "B30",
      wave: "W4",
      title: "Wave 4 F-02/03/04/05: cron auth & invocationSource, admin.setConfig unsafe keys, stockBySku null, route HOF payload typing",
      run(sandboxDir) {
        return evalSubVectors(
          [
            { id: "f02_cron_rejects_device_jwt_and_unknown_source", runCase: () => runSingleRuntimeProbe(sandboxDir, "B30::f02_cron_rejects_device_jwt_and_unknown_source") },
            { id: "f03_admin_setConfig_rejects_unsafe_keys", runCase: () => runSingleRuntimeProbe(sandboxDir, "B30::f03_admin_setConfig_rejects_unsafe_keys") },
            { id: "f04_upsertWeaverProfile_rejects_null_stockBySku", runCase: () => runSingleRuntimeProbe(sandboxDir, "B30::f04_upsertWeaverProfile_rejects_null_stockBySku") },
            ...probes.rootTscReplaces.map((rep) => ({
              id: rep.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "replace", relPath: rep.relPath, search: rep.search, replace: rep.replace }], () => {
                  const res = runTsc(sandboxDir, "tsconfig.json");
                  const matched = res.status !== 0 && res.output.split(/\r?\n/).some((line) => line.includes(rep.relPath) && line.includes(rep.matchToken));
                  return { blocked: matched, detail: res.status !== 0 ? summarizeOutput(res.output) : "tsc=0" };
                }),
            })),
          ],
          (sub) => sub.runCase(),
        );
      },
    },
    {
      id: "B31",
      wave: "W4",
      title: "Wave 4 FB-03/04/05: evalInPage argExpr RCE, TOFU lock hijack, EgoBrowserTransport extends, dynamic BrowserSession ctor, in-page rules/process",
      run(sandboxDir) {
        return evalSubVectors(
          [
            { id: "fb03_evalInPage_rejects_arbitrary_argExpr", runCase: () => runSingleRuntimeProbe(sandboxDir, "B31::fb03_evalInPage_rejects_arbitrary_argExpr") },
            { id: "fb04_transport_no_tofu_hijack", runCase: () => runSingleRuntimeProbe(sandboxDir, "B31::fb04_transport_no_tofu_hijack") },
            ...oxlintByCase("B31").map((p) => ({
              id: p.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () =>
                  runOxlintForProbe(sandboxDir, p),
                ),
            })),
            ...B31_ARCH_GUARD_SPECS.map(([subId, pattern, mut, failMsg]) => ({
              id: subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [mut], () => {
                  const res = runNode(sandboxDir, [
                    "--test",
                    `--test-name-pattern=${pattern}`,
                    "packages/workstation/src/__tests__/architecture-guards.test.ts",
                  ]);
                  return { blocked: res.status !== 0, detail: res.status !== 0 ? summarizeOutput(res.output) : failMsg };
                }),
            })),
          ],
          (sub) => sub.runCase(),
        );
      },
    },
    {
      id: "B32",
      wave: "W4",
      title: "Wave 4 FB-01/07: WeakMap SafeHtml zero-symbol/key, 10 dedicated no-raw-innerhtml sinks, saveSettingsPatch strict contract",
      run(sandboxDir) {
        const adminDef = probes.adminTsc[0];
        return evalSubVectors(
          [
            { id: "fb01_safehtml_weakmap_no_symbols_or_keys", runCase: () => runSingleRuntimeProbe(sandboxDir, "B32::fb01_safehtml_weakmap_no_symbols_or_keys") },
            ...oxlintByCase("B32").map((p) => ({
              id: p.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () =>
                  runOxlintForProbe(sandboxDir, p),
                ),
            })),
            {
              id: adminDef.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: adminDef.relPath, content: adminDef.content }], () => {
                  const res = runTsc(sandboxDir, "packages/admin/tsconfig.json");
                  return { blocked: res.status !== 0 && res.output.includes(adminDef.matchToken), detail: res.status !== 0 ? summarizeOutput(res.output) : "admin tsc=0" };
                }),
            },
          ],
          (sub) => sub.runCase(),
        );
      },
    },
    {
      id: "B33",
      wave: "W4",
      title: "Wave 4 FB-02/08/09: canonical TEST_DIRS nested __tests__, outside-src guard, audit __tests__ hygiene, non-empty silent catch",
      run(sandboxDir) {
        return evalSubVectors(
          [
            ...probes.ratchet.map((p) => ({
              id: p.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () => {
                  const res = runNode(sandboxDir, ["scripts/audit/ratchet.mjs", "--json"]);
                  return { blocked: res.status !== 0 && res.output.includes(p.relPath), detail: res.status !== 0 ? summarizeOutput(res.output) : "ratchet=0" };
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
            ...oxlintByCase("B33").map((p) => ({
              id: p.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () =>
                  runOxlintForProbe(sandboxDir, p),
                ),
            })),
            ...probes.testHygiene.map((p) => ({
              id: p.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () => {
                  const res = runNode(sandboxDir, ["scripts/audit/test-hygiene.mjs"]);
                  return { blocked: res.status !== 0 && res.output.includes(p.relPath), detail: res.status !== 0 ? summarizeOutput(res.output) : "test-hygiene=0" };
                }),
            })),
          ],
          (sub) => sub.runCase(),
        );
      },
    },
    {
      id: "B34",
      wave: "W4",
      title: "Wave 4 F-07: DispatchReship Tier-2 polarity/WAL-wipe/G_ReshipLiveRefundCheck anchors and OrderSplitStock catalogAdmin.ts drift",
      run(sandboxDir) {
        return evalSubVectors(
          probes.formalDrift.map((d) => ({ id: d.subId, ...d })),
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
  ];
}
