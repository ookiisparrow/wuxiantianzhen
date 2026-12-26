import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CLOUD_ACTION_META,
  READ_ONLY_WEAVER_ACTIONS,
  fenToYuanText,
  isWeChatCancelError,
  normalizePhoneDigits,
  type CloudActionOutput,
  type SharedCloudActionName,
} from "@wxtz/shared";
import { AppError, ERROR_CODES, type ErrorCode } from "@wxtz/shared/errors";
import { requireRecordArray } from "../kit/parse.ts";
import { pick, pickList, pickNumRecord, pickObjRecord, pickOrNull, pickScalars, pickStrProps, pickStrRecord, sanitizeAdminBag, sanitizeErrorDetails, sanitizeMaskedCard } from "../runtime/projection.ts";
import {
  REGISTERED_CLOUD_ACTIONS,
  dispatchCloudAction,
  dispatchTypedCloudAction,
  type CloudActionName,
  type CloudRequestContext,
} from "../runtime/router.ts";
import { createHarness } from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

// Compile-time bidirectional exhaustiveness check between router.ts and @wxtz/shared.
type _EnsureBidirectionalParity =
  | Exclude<CloudActionName, SharedCloudActionName>
  | Exclude<SharedCloudActionName, CloudActionName>;
const _parityCheck: _EnsureBidirectionalParity extends never ? true : false = true;
void _parityCheck;

test("CLOUD_ACTION_META maintains 100% bidirectional parity with REGISTERED_CLOUD_ACTIONS", () => {
  const routerSet = new Set<string>(REGISTERED_CLOUD_ACTIONS);
  const sharedKeys = Object.keys(CLOUD_ACTION_META);
  const sharedSet = new Set<string>(sharedKeys);

  const missingInShared = REGISTERED_CLOUD_ACTIONS.filter((a) => !sharedSet.has(a));
  const extraInShared = sharedKeys.filter((a) => !routerSet.has(a));

  assert.deepEqual(missingInShared, [], `Missing actions in CLOUD_ACTION_META: ${missingInShared.join(", ")}`);
  assert.deepEqual(extraInShared, [], `Extra actions in CLOUD_ACTION_META not in router.ts: ${extraInShared.join(", ")}`);
  assert.equal(sharedKeys.length, REGISTERED_CLOUD_ACTIONS.length);

  for (const [action, meta] of Object.entries(CLOUD_ACTION_META)) {
    const prefix = action.split(".")[0];
    assert.equal(meta.domain, prefix, `Action ${action} domain mismatch: expected ${prefix}, got ${meta.domain}`);
    assert.equal(typeof meta.readOnly, "boolean");
  }
});

test("requireRecordArray rejects non-plain-object elements and accepts plain objects", () => {
  const ok = requireRecordArray([{ a: 1 }, { b: "ok" }], "rows");
  assert.equal(ok.length, 2);
  assert.deepEqual(ok[0], { a: 1 });

  const invalidCases: unknown[] = [[null], ["str"], [[]], [123], [undefined], "not-array", null, {}];
  for (const bad of invalidCases) {
    assert.throws(
      () => requireRecordArray(bad, "rows"),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
      `Expected VALIDATION_ERROR for ${JSON.stringify(bad)}`,
    );
  }

  assert.throws(
    () => requireRecordArray([{}, {}, {}], "rows", 2),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );

  const polluted = JSON.parse('[{"__proto__":{"polluted":true}}]') as unknown;
  assert.throws(
    () => requireRecordArray(polluted, "rows"),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );
});

test("admin.previewDouyinCsv and admin.commitDouyinCsv enforce requireRecordArray at boundary", async () => {
  const h = createHarness();
  const ctx: CloudRequestContext = {
    db: h.db,
    ports: h.ports,
    adminJwtSecret: h.secret,
    adminToken: h.adminToken,
    bankCryptoSecret: h.bankKey,
    nowUtcMs: h.now,
  };

  for (const action of ["admin.previewDouyinCsv", "admin.commitDouyinCsv"] as const) {
    for (const badRows of [[null], ["str"], [[]]]) {
      const res = await dispatchCloudAction(ctx, action, { orderRows: badRows, confirmZeroRefundsToday: true });
      assert.equal(res.ok, false, `${action} must reject malformed orderRows ${JSON.stringify(badRows)}`);
      if (!res.ok) assert.equal(res.code, ERROR_CODES.VALIDATION_ERROR);
    }
    for (const badRefunds of [[null], ["str"], [[]]]) {
      const res = await dispatchCloudAction(ctx, action, { orderRows: [], refundRows: badRefunds });
      assert.equal(res.ok, false, `${action} must reject malformed refundRows ${JSON.stringify(badRefunds)}`);
      if (!res.ok) assert.equal(res.code, ERROR_CODES.VALIDATION_ERROR);
    }
  }
});

test("dispatchTypedCloudAction executes system.health and admin.overview and rejects unknown actions at compile time", async () => {
  const h = createHarness();
  const ctx: CloudRequestContext = {
    db: h.db,
    ports: h.ports,
    adminJwtSecret: h.secret,
    adminToken: h.adminToken,
    bankCryptoSecret: h.bankKey,
    nowUtcMs: h.now,
  };

  const health = await dispatchTypedCloudAction(ctx, "system.health", {});
  assert.equal(health.ok, true);
  if (health.ok) {
    assert.equal(health.data.ok, true);
    assert.equal(health.data.service, "wxtz-api");
    assert.ok(health.data.collections >= 20);
  }

  const overview = await dispatchTypedCloudAction(ctx, "admin.overview", {});
  assert.equal(overview.ok, true);
  if (overview.ok) {
    assert.equal(typeof overview.data, "object");
    assert.ok(overview.data !== null);
  }

  // Compile-time guard: unknown action name must fail TypeScript type checking.
  const callInvalid = () =>
    // @ts-expect-error unknown action must be rejected by dispatchTypedCloudAction
    dispatchTypedCloudAction(ctx, "admin.nonExistentAction", {});
  const unknownRes = await callInvalid();
  assert.equal(unknownRes.ok, false);
  if (!unknownRes.ok) assert.equal(unknownRes.code, ERROR_CODES.NOT_FOUND);
});

test("mp-weaver READ_ONLY_ACTIONS stays in exact sync with READ_ONLY_WEAVER_ACTIONS and shared helpers behave identically", async () => {
  const mpWeaverCloudSrc = fs.readFileSync(path.join(ROOT, "packages/mp-weaver/utils/cloud.ts"), "utf8");
  assert.match(
    mpWeaverCloudSrc,
    /\bimport\s*\{[^}]*\bREAD_ONLY_WEAVER_ACTIONS\b[^}]*\}\s*from\s*["']\.\/sharedPrimitives["'];/,
    "packages/mp-weaver/utils/cloud.ts must import READ_ONLY_WEAVER_ACTIONS from ./sharedPrimitives",
  );
  assert.match(
    mpWeaverCloudSrc,
    /const READ_ONLY_ACTIONS\s*=\s*new Set<WeaverCloudAction>\(READ_ONLY_WEAVER_ACTIONS\);/,
    "packages/mp-weaver/utils/cloud.ts must derive READ_ONLY_ACTIONS from READ_ONLY_WEAVER_ACTIONS",
  );
  const mpPrimUrl = pathToFileURL(path.join(ROOT, "packages/mp-weaver/utils/sharedPrimitives.ts")).href;
  const mpPrimMod = (await import(mpPrimUrl)) as { READ_ONLY_WEAVER_ACTIONS: readonly string[] };
  assert.deepEqual(
    [...mpPrimMod.READ_ONLY_WEAVER_ACTIONS].sort(),
    [...READ_ONLY_WEAVER_ACTIONS].sort(),
    "packages/mp-weaver/utils/sharedPrimitives.ts READ_ONLY_WEAVER_ACTIONS drifted from READ_ONLY_WEAVER_ACTIONS",
  );
  assert.deepEqual([...READ_ONLY_WEAVER_ACTIONS], [
    "weaver.dashboard",
    "weaver.getHeadPattern",
    "weaver.getPatternSignedUrl",
    "weaver.myTickets",
  ]);

  // Verify mini-program cloud wrappers never emit runtime imports from packages/shared.
  const mpBuyerCloudSrc = fs.readFileSync(path.join(ROOT, "packages/mp-buyer/utils/cloud.ts"), "utf8");
  for (const [label, src] of [
    ["mp-weaver/utils/cloud.ts", mpWeaverCloudSrc],
    ["mp-buyer/utils/cloud.ts", mpBuyerCloudSrc],
  ] as const) {
    const runtimeImport = src.match(/^\s*import\s+(?!type\b)[^;\n]*from\s+["'](?:@wxtz\/shared|\.\.\/\.\.\/shared\/[^"']+)["']/m);
    assert.equal(runtimeImport, null, `${label} must only use 'import type' from packages/shared`);
    assert.match(
      src,
      /^\s*import\s+type\s+\{[^}]+\}\s+from\s+["'](?:@wxtz\/shared|\.\.\/\.\.\/shared\/src\/contracts\/cloudContracts\.ts)["'];/m,
      `${label} must import cloud action types from shared cloudContracts`,
    );
  }

  // Verify canonical shared primitive helper functions.
  assert.equal(fenToYuanText(12345), "123.45");
  assert.equal(fenToYuanText(undefined), "0.00");
  assert.equal(fenToYuanText(Number.NaN), "0.00");
  assert.equal(normalizePhoneDigits("+86 138-0013-8000"), "13800138000");
  assert.equal(normalizePhoneDigits("13800138000999"), "13800138000");
  assert.equal(isWeChatCancelError({ errMsg: "requestPayment:fail cancel" }), true);
  assert.equal(isWeChatCancelError({ message: "network timeout" }), false);
  assert.equal(isWeChatCancelError(null), false);
});

test("PR-20a: projection primitives construct explicit allowlist DTOs and weaver contract outputs exclude sensitive/internal fields", () => {
  type AssertExcluded<T, K extends PropertyKey> = Extract<keyof T, K> extends never ? true : false;
  const _signContractNoOpenid: AssertExcluded<CloudActionOutput<"weaver.signContract">, "bankCardEncrypted" | "idCardHash" | "buyerOpenid" | "weaverOpenid" | "unionid" | "poolTier" | "savedYarnDraft"> = true;
  const _acceptNoOpenid: AssertExcluded<CloudActionOutput<"weaver.setAcceptingOrders">, "bankCardEncrypted" | "idCardHash" | "buyerOpenid" | "weaverOpenid" | "unionid" | "poolTier"> = true;
  const _shipmentNoCost: AssertExcluded<CloudActionOutput<"weaver.reportTrackingNo">["shipment"], "receiverAddrId" | "shippingCostFen" | "kuaidi100TaskId" | "wxShippingSyncStatus"> = true;
  const _patternNoAuthor: AssertExcluded<CloudActionOutput<"weaver.getHeadPattern">["pattern"], "authorUserId" | "copyrightDocId"> = true;
  const _stepNoFileId: AssertExcluded<CloudActionOutput<"weaver.getHeadPattern">["pattern"]["parts"][number]["steps"][number], "imageFileId"> = true;
  const _claimNoCost: AssertExcluded<CloudActionOutput<"weaver.submitYarnClaim">, "materialsCostFen" | "poolDebitFen" | "exportBatchId"> = true;
  const _claimItemNoSupplier: AssertExcluded<CloudActionOutput<"weaver.submitYarnClaim">["items"][number], "supplierSkuCode" | "unitCostFen"> = true;
  const _ticketNoHandler: AssertExcluded<CloudActionOutput<"weaver.submitTicket">, "userId" | "role" | "handlerId" | "alertSeverity"> = true;
  void [_signContractNoOpenid, _acceptNoOpenid, _shipmentNoCost, _patternNoAuthor, _stepNoFileId, _claimNoCost, _claimItemNoSupplier, _ticketNoHandler];

  const raw = Object.assign({ a: 1, b: "ok", "": "empty_leak" }, { bankCardEncrypted: "enc:v1:x", buyerOpenid: "oid_x", extra: 9 });
  assert.deepEqual(pick(raw, "a b"), { a: 1, b: "ok" });
  assert.deepEqual(pick(raw as Record<string, unknown>, "a "), { a: 1 });
  assert.deepEqual(pickOrNull(null, "a"), null);
  assert.deepEqual(pickList([null as unknown as typeof raw, raw], "a"), [{ a: 1 }]);
  assert.deepEqual(pickNumRecord({ "YARN-WHITE-01": 2, "YARN-PASTEL": 3, "TZ-PHONE-01": 1, buyerPhone: 13900001111, bad: "x", inf: Number.POSITIVE_INFINITY }), { "YARN-WHITE-01": 2, "YARN-PASTEL": 3, "TZ-PHONE-01": 1 });
  let getterReads = 0;
  const toctouRec: Record<string, unknown> = { "cloud://env/phone_strap_r1.png": "https://cdn.test/a.png", "cloud://raw.png": "CLOUD://raw.png", buyerOpenid: "oid_x", leak: "enc:v1:iv:tag:ct" };
  Object.defineProperty(toctouRec, "safeKey", { enumerable: true, get: () => (++getterReads === 1 ? "https://cdn.test/ok.png" : "enc:v1:swap:tag:ct") });
  assert.deepEqual(pickStrRecord(toctouRec), { "cloud://env/phone_strap_r1.png": "https://cdn.test/a.png", safeKey: "https://cdn.test/ok.png" });
  assert.equal(getterReads, 1);
  assert.deepEqual(sanitizeErrorDetails({ packageId: "pkg_1", bankCardEncrypted: "enc:v1:a", antiSelfTokens: ["t1"], buyerAddress: { detail: "x" }, scrubbedArr: [{ idCardHash: "h" }] }), { packageId: "pkg_1" });
  assert.equal(sanitizeErrorDetails({ idCardHash: "h1", unionid: "u1" }), undefined);
});

test("PR-20b: buyer contract outputs exclude weaver/stock/internal fields and projection pickObjRecord/pickStrProps enforce allowlists", () => {
  type AssertExcluded<T, K extends PropertyKey> = Extract<keyof T, K> extends never ? true : false;
  const _createTopNoStock: AssertExcluded<CloudActionOutput<"buyer.createOrder">, "reservedStockWeaverId" | "reservedStockDocId"> = true;
  const _createOrderNoLinks: AssertExcluded<CloudActionOutput<"buyer.createOrder">["order"], "preferredWeaverId" | "reservedStockDocId" | "legalEntityId" | "doudianShopId" | "externalOrderId"> = true;
  const _createPayNoInternal: AssertExcluded<CloudActionOutput<"buyer.createOrder">["payment"], "legalEntityId" | "wxFeeFen" | "rawNotifyAt"> = true;
  const _listOrderNoLinks: AssertExcluded<CloudActionOutput<"buyer.listOrders">["orders"][number]["order"], "preferredWeaverId" | "reservedStockDocId" | "legalEntityId" | "doudianShopId" | "externalOrderId"> = true;
  const _refundNoInternal: AssertExcluded<CloudActionOutput<"buyer.requestRefund">, "weaverCraftPolicy" | "restockQcPassed" | "operatorId" | "returnStationStatus" | "returnAdvanceFen" | "resaleOrderId" | "courierClaimStatus" | "version"> = true;
  const _restockNoUser: AssertExcluded<CloudActionOutput<"buyer.subscribeRestock">, "userId"> = true;
  const _ticketNoHandler: AssertExcluded<CloudActionOutput<"buyer.submitTicket">, "userId" | "role" | "handlerId" | "alertSeverity" | "version"> = true;
  void [_createTopNoStock, _createOrderNoLinks, _createPayNoInternal, _listOrderNoLinks, _refundNoInternal, _restockNoUser, _ticketNoHandler];

  assert.deepEqual(
    pickObjRecord(
      { prod_tz_token_01: { sellable: true, availableReadyUnits: 2, weaverId: "usr_w_1" }, weaverId: { sellable: true, availableReadyUnits: 1 }, injectedExtra: { sellable: true, availableReadyUnits: 9 }, bad: "x" },
      (s: { sellable: boolean; availableReadyUnits: number; reason?: string }) => pick(s, "sellable availableReadyUnits reason"),
      ["prod_tz_token_01"],
    ),
    { prod_tz_token_01: { sellable: true, availableReadyUnits: 2 } },
  );
  assert.deepEqual(
    pickNumRecord({ "COOKIE-BEAR-01": 3, weaverId: 9, injectedExtra: 1 }, ["COOKIE-BEAR-01"]),
    { "COOKIE-BEAR-01": 3 },
  );

  let reads = 0;
  const paySrc: Record<string, unknown> = { appId: "wx1", nonceStr: "n1", buyerOpenid: "oid_x", extra: "drop", timeStamp: "enc:v1:iv:tag:ct", signType: "cloud://raw" };
  Object.defineProperty(paySrc, "package", { enumerable: true, get: () => (++reads === 1 ? "prepay_id=p1" : "enc:v1:swap:tag:ct") });
  assert.deepEqual(pickStrProps(paySrc, "appId timeStamp nonceStr package signType paySign"), { appId: "wx1", nonceStr: "n1", package: "prepay_id=p1" });
  assert.equal(reads, 1);
  assert.deepEqual(pickStrProps({ contactName: "买家甲", detail: "安福路20号", extra: "drop" }, "contactName detail"), { contactName: "买家甲", detail: "安福路20号" });
  assert.deepEqual(pickStrProps(null, "productId title"), {});
  assert.deepEqual(
    sanitizeErrorDetails({ orderId: "ord_1", weaverId: "usr_w_1", stockDocId: "stk_1", contact: 13800009021, uri: "cloud://env/a.png", legalEntityId: "sole_prop" }, true),
    { orderId: "ord_1" },
  );
  assert.deepEqual(
    sanitizeErrorDetails({ decryptFailedWeavers: [{ weaverId: "usr_pay_corrupt" }] }, false),
    { decryptFailedWeavers: [{ weaverId: "usr_pay_corrupt" }] },
  );
});

test("PR-20c: reviewer contract outputs exclude credentials/boundUserId/internal blind-QC metadata and error redaction strips reviewer secrets", () => {
  type AssertExcluded<T, K extends PropertyKey> = Extract<keyof T, K> extends never ? true : false;
  const _loginNoCred: AssertExcluded<CloudActionOutput<"reviewer.login">["reviewer"], "passwordHash" | "boundUserId" | "tokenVersion"> = true;
  const _pendingRevNoCred: AssertExcluded<CloudActionOutput<"reviewer.listPending">["reviewer"], "passwordHash" | "boundUserId" | "tokenVersion"> = true;
  const _pendingItemNoBlind: AssertExcluded<CloudActionOutput<"reviewer.listPending">["pendingReviews"][number], "weaverId" | "finalDecisionBy" | "exifMeta" | "imageHashes" | "duplicateFlag" | "isCalibrationSample" | "isPublicStandard" | "slaAlertedAt" | "claimedBy" | "avgScore" | "scoreSpread" | "version"> = true;
  const _cardNoBlind: AssertExcluded<CloudActionOutput<"reviewer.getCard">, "weaverId" | "finalDecisionBy" | "exifMeta" | "imageHashes" | "duplicateFlag" | "isCalibrationSample" | "isPublicStandard" | "requiredVotes" | "voteCount" | "avgScore" | "scoreSpread" | "slaAlertedAt" | "claimedBy" | "claimedAt" | "claimExpireAt" | "verdict" | "rejectPartTags" | "rejectReason" | "decidedAt" | "version"> = true;
  const _decideNoBlind: AssertExcluded<CloudActionOutput<"reviewer.decide">, "weaverId" | "finalDecisionBy" | "exifMeta" | "imageHashes" | "claimedBy" | "version" | "boundUserId" | "passwordHash" | "tokenVersion"> = true;
  const _historyRevNoCred: AssertExcluded<CloudActionOutput<"reviewer.listHistory">["reviewer"], "passwordHash" | "boundUserId" | "tokenVersion"> = true;
  const _historyDecNoBlind: AssertExcluded<CloudActionOutput<"reviewer.listHistory">["decisions"][number], "weaverId" | "boundUserId" | "passwordHash"> = true;
  void [_loginNoCred, _pendingRevNoCred, _pendingItemNoBlind, _cardNoBlind, _decideNoBlind, _historyRevNoCred, _historyDecNoBlind];

  const protoAttack = JSON.parse('{"__proto__":{"isAdmin":true},"constructor":{"sellable":true},"prototype":{"sellable":true},"ok":{"sellable":true,"availableReadyUnits":1}}') as Record<string, unknown>;
  const safeObjRec = pickObjRecord(protoAttack, (v: { sellable: boolean }) => pick(v, "sellable"));
  assert.deepEqual(safeObjRec, { ok: { sellable: true } });
  assert.equal((Object.getPrototypeOf(safeObjRec) as Record<string, unknown>).isAdmin, undefined);
  assert.deepEqual(
    pickStrRecord(JSON.parse('{"__proto__":"https://evil","constructor":"x","prototype":"y","https://ok/a.png":"https://signed/a.png"}')),
    { "https://ok/a.png": "https://signed/a.png" },
  );
  assert.deepEqual(
    pickNumRecord(JSON.parse('{"__proto__":1,"constructor":2,"prototype":3,"SKU-1":4}')),
    { "SKU-1": 4 },
  );

  assert.deepEqual(
    sanitizeErrorDetails({
      reviewId: "rev_diag_20c",
      weaverId: "usr_w_20c",
      targetWeaverId: "usr_w_t_20c",
      callerWeaverUserId: "usr_w_c_20c",
      weaverNo: "ZJ26999",
      boundUserId: "usr_bound_20c",
      exifMeta: { gps: "120E" },
      exif: { make: "Apple" },
      finalDecisionBy: "usr_admin_1",
      imageHashes: ["h1"],
      claimedBy: "revacc_other",
      claimedAt: 1798287246590,
      claimExpireAt: 1798287246790,
      duplicateFlag: true,
      isCalibrationSample: true,
      isPublicStandard: true,
      slaAlertedAt: 1798287246190,
      avgScore: 92.5,
      scoreSpread: 4.1,
      targetId: "funnel_usr_w_20c",
      stockRef: "stock_w99_TZ-SASA-01",
      passwordHash: "scrypt$aa$bb",
      tokenVersion: 3,
      rawPhoto: "cloud://env/qc.jpg",
      __PROTO__: "drop_case_proto",
    }, true),
    { reviewId: "rev_diag_20c" },
  );
  assert.deepEqual(
    sanitizeErrorDetails({ reviewId: "rev_diag_20c", claimedBy: "revacc_other" }, false),
    { reviewId: "rev_diag_20c", claimedBy: "revacc_other" },
  );
});

test("PR-20d: admin contract outputs exclude raw secrets and admin projection primitives scrub bags/cards while preserving operational config", () => {
  type AssertExcluded<T, K extends PropertyKey> = Extract<keyof T, K> extends never ? true : false;
  const _approveNoSecret: AssertExcluded<CloudActionOutput<"admin.funnelApproveContract">, "bankCardEncrypted" | "idCardHash" | "savedYarnDraft"> = true;
  const _profileUserNoSecret: AssertExcluded<CloudActionOutput<"admin.upsertWeaverProfile">["user"], "bankCardEncrypted" | "idCardHash" | "savedYarnDraft"> = true;
  const _statusNoSecret: AssertExcluded<CloudActionOutput<"admin.manageWeaverStatus">, "bankCardEncrypted" | "idCardHash" | "savedYarnDraft"> = true;
  const _poolNoSecret: AssertExcluded<CloudActionOutput<"admin.promoteWeaverPool">, "bankCardEncrypted" | "idCardHash" | "savedYarnDraft"> = true;
  const _addrNoSecret: AssertExcluded<CloudActionOutput<"admin.syncWeaverDoudianAddress">, "bankCardEncrypted" | "idCardHash" | "savedYarnDraft"> = true;
  const _revUpsertNoPwd: AssertExcluded<CloudActionOutput<"admin.upsertReviewer">, "passwordHash"> = true;
  const _revListNoPwd: AssertExcluded<CloudActionOutput<"admin.listReviewers">[number], "passwordHash"> = true;
  void [_approveNoSecret, _profileUserNoSecret, _statusNoSecret, _poolNoSecret, _addrNoSecret, _revUpsertNoPwd, _revListNoPwd];

  assert.equal(sanitizeMaskedCard("**** **** **** 1234"), "**** **** **** 1234");
  assert.equal(sanitizeMaskedCard("****1234"), "****1234");
  assert.equal(sanitizeMaskedCard("enc:v1:iv:tag:ct"), "****");
  assert.equal(sanitizeMaskedCard("6222021234567890123"), "****");
  assert.equal(sanitizeMaskedCard("6222 0212 3456 7890 123"), "****");
  assert.equal(sanitizeMaskedCard(null), "****");

  assert.deepEqual(
    pickScalars({ a: "cloud://env/pic.jpg", b: "enc:v1:iv:tag:ct", c: "scrypt$aa$bb", d: 42 }, "a b c d", true),
    { a: "cloud://env/pic.jpg", d: 42 },
  );

  const cyclicBag: Record<string, unknown> = {
    allowOpenidRebind: true,
    allowUnionidRebind: false,
    contactName: "天真仓",
    contactPhone: "13805718899",
    mchId: "1600000001",
    extId: "6900123456789012345",
    emptyArr: [],
    emptyObj: {},
    bankCardEncrypted: "enc:v1:iv:tag:ct",
    idCardHash: "sha256_secret",
    passwordHash: "scrypt$aa$bb",
    tokenHash: "abc123",
    accessToken: "acc_tok_secret",
    sessionToken: "sess_tok_secret",
    refreshToken: "wxtzrt_secret",
    webhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=secret",
    resolveClaimToken: "tok_claim",
    buyerOpenid: "oid_secret_b",
    weaverOpenid: "oid_secret_w",
    wxOpenId: "oid_camel_wx",
    userOpenId: "oid_camel_usr",
    unionid: "uid_secret",
    legacyBuyerOpenids: ["oid_old"],
    antiSelfTokens: ["as1_secret_tok"],
    buyerAntiSelfTokens: ["as1_secret_b"],
    mergeKey: "mk_secret",
    savedYarnDraft: { "YARN-1": 2 },
    exifMeta: { gps: "120E" },
    receiverPhone: "13900001111",
    buyerAddress: "隐私地址",
    rawCardVal: "6222021234567890123",
    rawIdCardVal: "33010619900101123X",
    rawJwtVal: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature12345",
    rawCipherVal: "enc:v2:k1:iv:tag:ct",
  };
  cyclicBag.self = cyclicBag;
  Object.defineProperty(cyclicBag, "boom", { enumerable: true, get() { throw new Error("boom"); } });
  const cleaned = sanitizeAdminBag(cyclicBag);
  assert.deepEqual(cleaned, {
    allowOpenidRebind: true,
    allowUnionidRebind: false,
    contactName: "天真仓",
    contactPhone: "13805718899",
    mchId: "1600000001",
    extId: "6900123456789012345",
    emptyArr: [],
    emptyObj: {},
  });
  assert.deepEqual(sanitizeAdminBag(null), {});
  assert.deepEqual(sanitizeAdminBag(JSON.parse('{"__proto__":{"polluted":true},"ok":1}')), { ok: 1 });
});

test("PR-14: admin.ts and adminDispatch.ts are disjoint route chunks covering all registered admin.* actions and preserve exports", async () => {
  const adminMod = await import("../runtime/routes/admin.ts");
  const dispatchMod = await import("../runtime/routes/adminDispatch.ts");

  assert.equal(dispatchMod.routes, dispatchMod.adminDispatchRoutes, "adminDispatch.ts must export routes aliasing adminDispatchRoutes");
  for (const exportName of [
    "reqS", "optS", "optB", "optI", "optPI", "optE", "adminRead", "auditedCall",
    "projectAdminPackage", "projectAdminRefund", "projectDoudianDispatchGroup", "projectDoudianAddressTodo",
  ] as const) {
    assert.equal(typeof dispatchMod[exportName], "function", `adminDispatch.ts must preserve export ${exportName}`);
  }

  const adminKeys = Object.keys(adminMod.routes);
  const dispatchKeys = Object.keys(dispatchMod.routes);
  const adminSet = new Set(adminKeys);
  const dispatchSet = new Set(dispatchKeys);

  const overlap = dispatchKeys.filter((k) => adminSet.has(k));
  assert.deepEqual(overlap, [], `Duplicate admin route definitions across admin.ts and adminDispatch.ts: ${overlap.join(", ")}`);
  assert.equal(dispatchSet.has("admin.releaseCoolingPackage"), true, "admin.releaseCoolingPackage must live in adminDispatch chunk");
  assert.equal(adminSet.has("admin.releaseCoolingPackage"), false, "admin.releaseCoolingPackage must not remain duplicated in admin.ts");
  assert.equal(dispatchKeys.length, 19);
  assert.equal(adminKeys.length, 62);

  const registeredAdmin = REGISTERED_CLOUD_ACTIONS.filter((a) => a.startsWith("admin."));
  assert.equal(new Set(REGISTERED_CLOUD_ACTIONS).size, REGISTERED_CLOUD_ACTIONS.length, "REGISTERED_CLOUD_ACTIONS must not contain duplicates");
  assert.deepEqual(
    [...adminKeys, ...dispatchKeys].sort(),
    [...registeredAdmin].sort(),
    "Disjoint union of admin.ts and adminDispatch.ts routes must match all registered admin.* actions 1:1",
  );
});

test("PR-03: @wxtz/cloud resolves @wxtz/shared/errors statically and dynamically with root export identity preserved", async () => {
  const validCode: ErrorCode = ERROR_CODES.FORBIDDEN;
  const err = new AppError(validCode, "denied");
  assert.equal(err.code, "FORBIDDEN");

  const rejectInvalidCode = (c: ErrorCode) => c;
  // @ts-expect-error undeclared error code must fail ErrorCode typecheck from @wxtz/shared/errors
  assert.equal(rejectInvalidCode("NOT_A_REAL_CODE"), "NOT_A_REAL_CODE");

  const [rootMod, subMod, portsMod] = await Promise.all([
    import("@wxtz/shared"),
    import("@wxtz/shared/errors"),
    import("@wxtz/shared/worktreePorts"),
  ]);
  assert.strictEqual(subMod.AppError, AppError);
  assert.strictEqual(subMod.AppError, rootMod.AppError);
  assert.strictEqual(subMod.ERROR_CODES, ERROR_CODES);
  assert.strictEqual(subMod.ERROR_CODES, rootMod.ERROR_CODES);
  assert.equal(portsMod.MAIN_WORKTREE_PORTS.devPort, 3880);
});
