import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AppError,
  CLOUD_ACTION_META,
  ERROR_CODES,
  READ_ONLY_WEAVER_ACTIONS,
  formatFenToYuanText,
  isWeChatUserCancelError,
  normalizeCnPhoneDigits,
  type SharedCloudActionName,
} from "@wxtz/shared";
import { requireRecordArray } from "../kit/parse.ts";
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

test("mp-weaver READ_ONLY_ACTIONS stays in exact sync with READ_ONLY_WEAVER_ACTIONS and shared helpers behave identically", () => {
  const mpWeaverCloudSrc = fs.readFileSync(path.join(ROOT, "packages/mp-weaver/utils/cloud.ts"), "utf8");
  const match = mpWeaverCloudSrc.match(/const READ_ONLY_ACTIONS\s*=\s*new Set(?:<[^>]+>)?\(\[([\s\S]*?)\]\)/);
  assert.ok(match?.[1], "Could not find READ_ONLY_ACTIONS in packages/mp-weaver/utils/cloud.ts");

  const mpWeaverReadOnly = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "").filter(Boolean);
  assert.deepEqual(
    [...mpWeaverReadOnly].sort(),
    [...READ_ONLY_WEAVER_ACTIONS].sort(),
    "packages/mp-weaver/utils/cloud.ts READ_ONLY_ACTIONS drifted from READ_ONLY_WEAVER_ACTIONS",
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

  // Verify pure shared helper functions.
  assert.equal(formatFenToYuanText(12345), "123.45");
  assert.equal(formatFenToYuanText(undefined), "0.00");
  assert.equal(formatFenToYuanText(Number.NaN), "0.00");
  assert.equal(normalizeCnPhoneDigits("+86 138-0013-8000"), "13800138000");
  assert.equal(normalizeCnPhoneDigits("13800138000999"), "13800138000");
  assert.equal(isWeChatUserCancelError({ errMsg: "requestPayment:fail cancel" }), true);
  assert.equal(isWeChatUserCancelError({ message: "network timeout" }), false);
  assert.equal(isWeChatUserCancelError(null), false);
});
