import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AppError, BUYER_REFUND_TRIGGERS, ERROR_CODES } from "@wxtz/shared";
import { requirePlainObject } from "../kit/parse.ts";
import { validateCloudActionPayload } from "../runtime/payloadValidator.ts";
import { createHarness } from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const RUNTIME_DIR = path.join(ROOT, "packages/cloud/src/runtime");

type JsLexerMod = {
  lexJsTs: (src: string) => { codeNoComments: string };
};

async function loadJsLexer(): Promise<JsLexerMod> {
  const lexerUrl = pathToFileURL(path.join(ROOT, "scripts/audit/js-lexer.mjs")).href;
  return (await import(lexerUrl)) as JsLexerMod;
}

function countFileLines(raw: string): number {
  if (raw.length === 0) return 0;
  return raw.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

function buildNestedJsonProtoPayload(depth: number): Record<string, unknown> {
  let json = '{"__proto__":{"polluted":true}}';
  for (let i = depth; i >= 1; i -= 1) {
    json = `{"l${i}":${json}}`;
  }
  return JSON.parse(json) as Record<string, unknown>;
}

function assertPayloadRejected(action: Parameters<typeof validateCloudActionPayload>[0], payload: Record<string, unknown>, label: string): void {
  assert.throws(
    () => validateCloudActionPayload(action, payload),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    `Expected validateCloudActionPayload(${action}) to reject ${label}`,
  );
}

test("T06-1 (RT-06): rejects missing required fields and null on non-nullable required/optional fields", async () => {
  const h = createHarness();

  assertPayloadRejected("buyer.createOrder", {}, "missing required fields on buyer.createOrder");
  assert.equal((await h.buyerErr("oid_t06_b1", "buyer.createOrder", {})).code, ERROR_CODES.VALIDATION_ERROR);

  assertPayloadRejected(
    "buyer.createOrder",
    { productId: null, receiverAddrId: "addr_1", qty: 1 },
    "null required field productId on buyer.createOrder",
  );
  assertPayloadRejected(
    "buyer.createOrder",
    { productId: "prod_1", receiverAddrId: "addr_1", qty: 1, buyerNote: null },
    "null non-nullable optional field buyerNote on buyer.createOrder",
  );

  assertPayloadRejected("admin.confirmPackageSigned", {}, "missing required packageId on admin.confirmPackageSigned");
  assertPayloadRejected(
    "admin.confirmPackageSigned",
    { packageId: null },
    "null required packageId on admin.confirmPackageSigned",
  );
  assertPayloadRejected(
    "admin.confirmPackageSigned",
    { packageId: "pkg_1", signedAtMs: null },
    "null non-nullable optional signedAtMs on admin.confirmPackageSigned",
  );
  assert.equal(
    (await h.adminErr("admin.confirmPackageSigned", { packageId: "pkg_1", signedAtMs: null })).code,
    ERROR_CODES.VALIDATION_ERROR,
  );
});

test("T06-2 (RT-06): rejects depth-18 nested __proto__ in parse.ts and admin.setConfig, plus Date/NaN/Infinity and prototype-inherited keys", async () => {
  const h = createHarness();
  const deepProto18 = buildNestedJsonProtoPayload(18);

  assert.throws(
    () => requirePlainObject(deepProto18, "value"),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    "requirePlainObject in parse.ts must reject depth-18 nested __proto__",
  );
  assert.equal(
    (await h.adminErr("admin.setConfig", { key: "dispatch", value: deepProto18 })).code,
    ERROR_CODES.VALIDATION_ERROR,
  );

  for (const badVal of [
    { badDate: new Date() },
    { nested: { badNan: Number.NaN } },
    { nested: { badInf: Number.POSITIVE_INFINITY } },
    { arr: [Number.NEGATIVE_INFINITY] },
  ]) {
    assert.equal(
      (await h.adminErr("admin.setConfig", { key: "dispatch", value: badVal })).code,
      ERROR_CODES.VALIDATION_ERROR,
      `admin.setConfig must reject non-JSON-safe value: ${String(Object.keys(badVal)[0])}`,
    );
  }

  for (const badSettings of [
    { doudian: { presaleCoolMin: Number.NaN } },
    { doudian: { presaleCoolMin: Number.POSITIVE_INFINITY } },
    { warehouse: { contactName: new Date() } },
  ]) {
    assert.equal(
      (await h.adminErr("admin.updateSettings", badSettings as Record<string, unknown>)).code,
      ERROR_CODES.VALIDATION_ERROR,
    );
  }

  const protoInherited = Object.create({ includeSellability: true, evil: 1 }) as Record<string, unknown>;
  assertPayloadRejected("buyer.listCatalog", protoInherited, "Object.create prototype-inherited keys");
  assert.equal(
    (await h.buyerErr("oid_t06_proto", "buyer.listCatalog", protoInherited)).code,
    ERROR_CODES.VALIDATION_ERROR,
  );
});

test("T06-3 (RT-06): rejects invalid enum values and invalid nested object / array item payloads at boundary", async () => {
  const h = createHarness();

  assertPayloadRejected(
    "weaver.respondOffer",
    { packageId: "pkg_1", decision: "bogus" },
    "invalid enum decision='bogus' on weaver.respondOffer",
  );
  assert.equal(
    (await h.weaverErr("oid_t06_unregistered", "weaver.respondOffer", { packageId: "pkg_1", decision: "bogus" })).code,
    ERROR_CODES.VALIDATION_ERROR,
  );

  assertPayloadRejected(
    "weaver.funnelStep1",
    {
      province: "浙江省",
      city: "杭州市",
      quizCorrectCount: 8,
      portfolioPhotoFileIds: [123],
    },
    "invalid primitive array item type number in portfolioPhotoFileIds",
  );

  assertPayloadRejected(
    "weaver.submitYarnClaim",
    { sendAddrId: "addr_1", items: [{}] },
    "missing required nested array item fields yarnCode/qty in weaver.submitYarnClaim",
  );
  assertPayloadRejected(
    "weaver.submitYarnClaim",
    { sendAddrId: "addr_1", items: [{ yarnCode: "Y1", qty: 2, spoofedPriceFen: 1 }] },
    "unknown nested array item key spoofedPriceFen in weaver.submitYarnClaim",
  );

  assertPayloadRejected(
    "weaver.submitFinishedWork",
    { packageId: "pkg_1", photoSlots: { frontOnScaleCard: "f1" } },
    "missing required nested object key sidePlumpness in photoSlots",
  );
  assertPayloadRejected(
    "weaver.submitFinishedWork",
    { packageId: "pkg_1", photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "f2", extraKey: "x" } },
    "unknown nested object key extraKey in photoSlots",
  );

  assert.equal(Object.isFrozen(BUYER_REFUND_TRIGGERS), true);
  assert.deepEqual(
    [...BUYER_REFUND_TRIGGERS],
    ["buyer_pre_dispatch", "buyer_in_making", "in_transit_intercept", "buyer_return_7d", "quality_defect"],
  );
  for (const okTrigger of BUYER_REFUND_TRIGGERS) {
    assert.doesNotThrow(() => validateCloudActionPayload("buyer.requestRefund", { orderId: "ord_ok", trigger: okTrigger }));
  }
  assert.doesNotThrow(() => validateCloudActionPayload("buyer.requestRefund", { orderId: "ord_ok" }));
  for (const badTrigger of ["logistics_loss", "pilot_deposit", "bogus", "", null, 123]) {
    assertPayloadRejected(
      "buyer.requestRefund",
      { orderId: "ord_bad", trigger: badTrigger },
      `forbidden trigger=${String(badTrigger)} on buyer.requestRefund`,
    );
    assert.equal(
      (await h.buyerErr("oid_t06_buyer_ref", "buyer.requestRefund", { orderId: "ord_bad", trigger: badTrigger })).code,
      ERROR_CODES.VALIDATION_ERROR,
    );
  }
});

test("T06-4 (RT-06): every payloadValidator*.ts file is <= 600 lines with 0 'any' field kind and 0 allowUnknownKeysReason", async () => {
  const { lexJsTs } = await loadJsLexer();
  const files = fs
    .readdirSync(RUNTIME_DIR)
    .filter((f) => /^payloadValidator.*\.ts$/.test(f) && !f.endsWith(".test.ts"))
    .sort();
  assert.ok(files.length >= 2, "Expected payloadValidator*.ts modules in packages/cloud/src/runtime/");

  const violations: string[] = [];
  for (const file of files) {
    const abs = path.join(RUNTIME_DIR, file);
    const raw = fs.readFileSync(abs, "utf8");
    const lines = countFileLines(raw);
    if (lines > 600) {
      violations.push(`${file}: ${lines} lines > 600`);
    }
    const code = lexJsTs(raw).codeNoComments;
    if (/["'`]any["'`]/.test(code)) {
      violations.push(`${file}: contains forbidden "any" PayloadFieldKind`);
    }
    if (/\ballowUnknownKeysReason\b/.test(code)) {
      violations.push(`${file}: contains forbidden allowUnknownKeysReason escape hatch`);
    }
  }
  assert.deepEqual(violations, [], `payloadValidator*.ts budget/redline violations: ${violations.join("; ")}`);
});
