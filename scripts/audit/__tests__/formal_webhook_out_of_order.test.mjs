import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  COVERED_FILES,
  MUTANT_EXPECTATIONS,
  REQUIRED_MAIN_INVARIANTS,
  SYNC_COMMIT,
  SYNC_COVERED_SHA256,
  TIER1_ALLOWED_SUPPORT_IMPORTS,
  TIER2_SHELL_GUARDS,
  checkSkillSyncParity,
  checkTier1RelativeSidecars,
  checkTier2ShellGuards,
  collectEffectiveWebhookOutOfOrderCoveredFiles,
  computeCoveredFilesHash,
  evaluateWebhookOutOfOrderDrift,
  runWebhookOutOfOrderCheck,
  validateWebhookOutOfOrderConfigs,
} from "../../formal/check-webhook-out-of-order.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function createTempWebhookRepoCopy() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-webhook-dual-tier-"));
  for (const relDir of [
    "packages/cloud/src",
    "packages/shared/src",
    "formal/webhook-out-of-order",
    ".agents/skills/verify-webhook-out-of-order-formal",
  ]) {
    fs.cpSync(path.join(ROOT, relDir), path.join(tmpRoot, relDir), {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}__tests__`) && !src.includes(`${path.sep}__repro__`),
    });
  }
  return tmpRoot;
}

test("WebhookOutOfOrder configs, mutant registration, SKILL parity, and non-transitive Tier-1 bounds pass", () => {
  const validation = validateWebhookOutOfOrderConfigs(ROOT);
  assert.equal(validation.ok, true, validation.errors.join("; "));
  assert.deepEqual(validation.mainInvariants, [...REQUIRED_MAIN_INVARIANTS]);
  assert.equal(Object.keys(MUTANT_EXPECTATIONS).length, 6);
  assert.equal(validation.mutantFiles.length, 6);

  const skillErrors = checkSkillSyncParity(ROOT, SYNC_COMMIT, {
    syncCoveredSha256: SYNC_COVERED_SHA256,
    coveredFiles: COVERED_FILES,
  });
  assert.deepEqual(skillErrors, []);

  const drift = evaluateWebhookOutOfOrderDrift({ rootDir: ROOT, skipSany: true });
  assert.equal(
    drift.ok,
    true,
    JSON.stringify({
      coveredHashMismatch: drift.coveredHashMismatch,
      staleSyncMismatch: drift.staleSyncMismatch,
      sidecarMismatches: drift.sidecarMismatches,
      tier2Failures: drift.tier2Failures,
      skillMismatches: drift.skillMismatches,
      cfgErrors: drift.cfgValidation.errors,
      gitError: drift.gitError,
    }),
  );
  assert.equal(drift.effectiveCoveredFiles.length, 13);
  assert.equal(drift.tier2CheckedFiles.length, TIER2_SHELL_GUARDS.length);
  assert.equal(TIER1_ALLOWED_SUPPORT_IMPORTS.size, 20);
  assert.equal(TIER1_ALLOWED_SUPPORT_IMPORTS.has("packages/cloud/src/kit/funnelTransition.ts"), true);

  for (const dropped of [
    "packages/cloud/src/kit/db.ts",
    "packages/cloud/src/kit/ledger.ts",
    "packages/cloud/src/kit/stockLock.ts",
    "packages/cloud/src/kit/transition.ts",
    "packages/cloud/src/kit/worldInvariants.ts",
    "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts",
    "packages/cloud/src/services/buyerMall/helpers.ts",
    "packages/cloud/src/services/fulfillment/sharedHelpers.ts",
    "packages/shared/src/status.ts",
    "packages/shared/src/crochetValidator.ts",
  ]) {
    assert.equal(
      drift.effectiveCoveredFiles.includes(dropped),
      false,
      `Expected ${dropped} to be excluded from non-transitive Tier-1 hash`,
    );
  }
});

test("WebhookOutOfOrder dual-tier guards: zero false drift on benign/peripheral edits and fail-closed on Tier-1, sidecar, and Tier-2 mutations", () => {
  const tmpRoot = createTempWebhookRepoCopy();
  try {
    const baseHash = computeCoveredFilesHash(tmpRoot);
    const baseDrift = evaluateWebhookOutOfOrderDrift({ rootDir: tmpRoot, skipGit: true, skipSany: true });
    assert.equal(baseDrift.ok, true, JSON.stringify(baseDrift));

    const benignTargets = [
      ...TIER2_SHELL_GUARDS.map((g) => g.file),
      "packages/cloud/src/kit/worldInvariants.ts",
      "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts",
      "packages/shared/src/crochetValidator.ts",
    ];
    for (const rel of benignTargets) {
      const abs = path.join(tmpRoot, rel);
      const orig = fs.readFileSync(abs, "utf8");
      try {
        fs.writeFileSync(abs, `${orig}\n// benign unrelated edit\nexport const __webhookBenignProbe = 1;\n`, "utf8");
        assert.equal(computeCoveredFilesHash(tmpRoot), baseHash);
        const benignDrift = evaluateWebhookOutOfOrderDrift({ rootDir: tmpRoot, skipGit: true, skipSany: true });
        assert.equal(benignDrift.ok, true, `Benign edit in ${rel} must produce 0 false drift`);
      } finally {
        fs.writeFileSync(abs, orig, "utf8");
      }
    }

    const tier1Mutations = [
      [
        "orderLifecycle.ts drop _rN stale generation check",
        "packages/cloud/src/kit/orderLifecycle.ts",
        "if (cbGen !== undefined && cbGen !== ship.pickupRetryCount) {",
        "if (false && cbGen !== undefined && cbGen !== ship.pickupRetryCount) {",
      ],
      [
        "orderLifecycle.ts drop taskId mismatch guard",
        "packages/cloud/src/kit/orderLifecycle.ts",
        "if (params.taskId && ship.kuaidi100TaskId && params.taskId !== ship.kuaidi100TaskId) return true;",
        "void params.taskId;",
      ],
      [
        "kuaidi100Webhook.ts allow signed shipment regression",
        "packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts",
        'if (ship.status === "lost_or_damaged" || (!isSigned && ship.status === "signed") || (ship.status === "cancelled" && !allowCancelledReconcile))',
        'if (ship.status === "lost_or_damaged" || (ship.status === "cancelled" && !allowCancelledReconcile))',
      ],
      [
        "buyerMall.ts skip manual_hold on late pay after close",
        "packages/cloud/src/services/buyerMall.ts",
        'if (isLateClosedRecovery) { pkgStatus = "manual_hold"; boundStockDocId = preStockDocId ? asWeaverStockId(preStockDocId) : undefined; manualHoldReason = "late_pay_after_close"; }',
        "if (false && isLateClosedRecovery) { void preStockDocId; }",
      ],
      [
        "buyerMall.ts weaken mp_pay ledger idempotency key",
        "packages/cloud/src/services/buyerMall.ts",
        "await postLedgerPair(tx, { _id: ledgerKeyPay(ord._id),",
        'await postLedgerPair(tx, { _id: asLedgerEntryId(`pay:${ord._id}:${now}`),',
      ],
      [
        "pickupOps.ts drop _rN generation suffix on scheduleDoorstepPickup",
        "packages/cloud/src/services/fulfillment/pickupOps.ts",
        "const thirdOrderId = formatPickupThirdOrderId(pkg._id, lockedShip.pickupRetryCount);",
        "const thirdOrderId = `${pkg._id}`;",
      ],
      [
        "buyerMall/sweeps.ts skip releasing stock reservations on close",
        "packages/cloud/src/services/buyerMall/sweeps.ts",
        "reservedStockDocId: ord.reservedStockDocId,",
        "reservedStockDocId: undefined,",
      ],
      [
        "orderLifecycle.ts skip aftersale escalation on signed advance",
        "packages/cloud/src/kit/orderLifecycle.ts",
        '? ("signed_return_pending" as const)',
        '? ("resolved" as const)',
      ],
    ];
    for (const [label, rel, search, replace] of tier1Mutations) {
      const abs = path.join(tmpRoot, rel);
      const orig = fs.readFileSync(abs, "utf8");
      const mutated = orig.replace(search, replace);
      assert.notEqual(mutated, orig, `Expected target for [${label}]`);
      try {
        fs.writeFileSync(abs, mutated, "utf8");
        const drift = evaluateWebhookOutOfOrderDrift({ rootDir: tmpRoot, skipGit: true, skipSany: true });
        assert.equal(drift.ok, false, `Tier-1 must reject [${label}]`);
        assert.match(drift.coveredHashMismatch ?? "", /SHA-256 mismatch/);
      } finally {
        fs.writeFileSync(abs, orig, "utf8");
      }
    }

    const tier2Mutations = [
      [
        "ids.ts non-deterministic ledgerKeyPay",
        "packages/cloud/src/kit/ids.ts",
        "export const ledgerKeyPay = (orderId: EntityIdBuilderInput<\"OrderId\">): LedgerEntryId => asLedgerEntryId(`pay:${orderId}`);",
        "export const ledgerKeyPay = (orderId: EntityIdBuilderInput<\"OrderId\">): LedgerEntryId => asLedgerEntryId(`pay:${orderId}:${Date.now()}`);",
        "ledger_key_pay_deterministic",
      ],
      [
        "ledger.ts drop postLedgerEntry tx.get dedup",
        "packages/cloud/src/kit/ledger.ts",
        "if (await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryToInsert._id)) return { posted: false, alreadyExists: true };",
        "void entryToInsert._id;",
        "post_ledger_entry_idempotent_dedup",
      ],
      [
        "ledger.ts drop _id forwarding in postLedgerPair",
        "packages/cloud/src/kit/ledger.ts",
        "_id: p._id, eventType: p.eventType, bizId: p.bizId,",
        "_id: asLedgerEntryId(`rand:${Date.now()}`), eventType: p.eventType, bizId: p.bizId,",
        "post_ledger_pair_preserves_idempotency_key",
      ],
      [
        "status.ts allow signed -> in_transit regression",
        "packages/shared/src/status.ts",
        "signed: [], lost_or_damaged: [], cancelled: [],",
        'signed: ["in_transit"], lost_or_damaged: [], cancelled: [],',
        "shipment_status_terminal_monotonic",
      ],
      [
        "status.ts allow refunded -> paid regression",
        "packages/shared/src/status.ts",
        '  refunding: ["refunded", "paid", "fulfilled"],\n  refunded: [],',
        '  refunding: ["refunded", "paid", "fulfilled"],\n  refunded: ["paid"],',
        "order_status_late_pay_and_refunded_terminal",
      ],
      [
        "status.ts allow succeeded refund -> failed regression",
        "packages/shared/src/status.ts",
        "failed: [\"refunding\"], succeeded: [], rejected: [],",
        'failed: ["refunding"], succeeded: ["failed"], rejected: [],',
        "refund_status_retry_and_succeeded_terminal",
      ],
      [
        "transition.ts bypass canTransition in transitionStatus",
        "packages/cloud/src/kit/transition.ts",
        "if (!canTransition(spec, from, to)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION,",
        "if (false && !canTransition(spec, from, to)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION,",
        "transition_status_enforces_spec_and_cas",
      ],
      [
        "transition.ts bypass ORDER_STATUS_SPEC in transitionOrderStatus",
        "packages/cloud/src/kit/transition.ts",
        "if (!canTransition(ORDER_STATUS_SPEC, cur.status, to)) {",
        "if (false) {",
        "transition_order_status_enforces_spec_and_guard",
      ],
      [
        "transition.ts allow non-cancelled source in reconcileCancelledShipmentPickupTx",
        "packages/cloud/src/kit/transition.ts",
        'if (cur.status !== "cancelled") {',
        "if (false) {",
        "reconcile_cancelled_shipment_strict_source_and_target",
      ],
      [
        "stockLock.ts skip exhausted on missing stockDocId",
        "packages/cloud/src/kit/stockLock.ts",
        'if ("stockDocId" in params && params.stockDocId === undefined) return { status: "exhausted" };',
        'if ("stockDocId" in params && params.stockDocId === undefined) return { status: "committed" };',
        "commit_paid_stock_strict_returns_exhausted_when_reclaimed",
      ],
      [
        "stockLock.ts skip clearing order stock refs in releaseReservationsByDocIdsTx",
        "packages/cloud/src/kit/stockLock.ts",
        "if (removedOrderIds.length > 0) await clearOrderReservedStockRefsTx(tx, stockId, removedOrderIds);",
        "void removedOrderIds;",
        "release_reservations_clears_order_stock_refs",
      ],
      [
        "sharedHelpers.ts omit kuaidi100TaskId in CLEAR_PICKUP_TASK_PATCH",
        "packages/cloud/src/services/fulfillment/sharedHelpers.ts",
        "kuaidi100TaskId: undefined, kuaidi100OrderId: undefined,",
        "kuaidi100OrderId: undefined,",
        "clear_pickup_task_patch_clears_generation_fields",
      ],
      [
        "helpers.ts skip failed transition in executeWxRefundWithRevert",
        "packages/cloud/src/services/buyerMall/helpers.ts",
        'const tr = await transitionDoc(db, COLLECTIONS.REFUNDS, latest, "failed", { completedAt: now }, now);',
        "const tr = { moved: false, doc: latest };",
        "execute_wx_refund_with_revert_transitions_failed",
      ],
      [
        "helpers.ts skip queryRefund during stuck refunding recovery",
        "packages/cloud/src/services/buyerMall/helpers.ts",
        "if (isRecoverFromRefunding && params.paymentPort!.queryRefund) {",
        "if (false && isRecoverFromRefunding && params.paymentPort!.queryRefund) {",
        "resolve_pending_refund_reconciles_refunding_and_failed",
      ],
      [
        "routes/system.ts drop assertNotMiniProgramClient on webhook.wxpay",
        "packages/cloud/src/runtime/routes/system.ts",
        '"webhook.wxpay": async ({ ctx, now }, payload) => {\n    assertNotMiniProgramClient(ctx);',
        '"webhook.wxpay": async ({ ctx, now }, payload) => {\n    void ctx;',
        "wxpay_webhook_route_wires_success_and_refund",
      ],
      [
        "routes/system.ts bypass verifyAndNormalizeKuaidi100Webhook on webhook.kuaidi100",
        "packages/cloud/src/runtime/routes/system.ts",
        "const n = systemOps.verifyAndNormalizeKuaidi100Webhook({ invocationSource: ctx.invocationSource, kuaidi100Salt: ctx.webhookSecrets?.kuaidi100Salt, payload });",
        "const n = payload as Parameters<typeof fulfillment.handleKuaidi100Webhook>[1];",
        "kuaidi100_webhook_route_verifies_and_wires_handler",
      ],
      [
        "routes/system.ts drop paymentPort in cron.fiveMinuteWatchdog runUnpaidOrders",
        "packages/cloud/src/runtime/routes/system.ts",
        "runUnpaidOrders: () => mall.sweepExpiredUnpaidOrders(ctx.db, now, { paymentPort: ctx.ports.payment }),",
        "runUnpaidOrders: () => mall.sweepExpiredUnpaidOrders(ctx.db, now, {}),",
        "watchdog_route_wires_unpaid_and_stuck_refunds",
      ],
      [
        "systemOpsService.ts skip amount check in handleWxPayWebhookRoute",
        "packages/cloud/src/services/systemOpsService.ts",
        "if (paidTotal !== expectedFen) throw fErr(",
        "if (false && paidTotal !== expectedFen) throw fErr(",
        "wxpay_webhook_verifies_amount_and_forwards_success_and_refund",
      ],
      [
        "systemOpsService.ts skip verifyKuaidi100Signature",
        "packages/cloud/src/services/systemOpsService.ts",
        "verifyKuaidi100Signature({ paramRaw, sign: typeof payload.sign === \"string\" ? payload.sign : \"\", salt });",
        "void salt;",
        "kuaidi100_webhook_verifies_signature_and_normalizes",
      ],
      [
        "inMemoryDb.ts bypass guard in MemoryDocBase.atomicUpdateDoc",
        "packages/cloud/src/kit/inMemoryDb.ts",
        "if (!guard(deepFreeze(structuredClone(existing)))) return { updated: false, doc: structuredClone(existing) };",
        "void guard;",
        "in_memory_db_insert_and_atomic_update_cas",
      ],
    ];
    for (const [label, rel, search, replace, expectedRule] of tier2Mutations) {
      const abs = path.join(tmpRoot, rel);
      const orig = fs.readFileSync(abs, "utf8");
      const mutated = orig.replace(search, replace);
      assert.notEqual(mutated, orig, `Expected target for [${label}]`);
      try {
        fs.writeFileSync(abs, mutated, "utf8");
        const tier2 = checkTier2ShellGuards(tmpRoot);
        assert.equal(tier2.ok, false, `Tier-2 must reject [${label}]`);
        assert.ok(
          tier2.failures.some((f) => f.includes(expectedRule)),
          `Expected failure [${expectedRule}] for [${label}], got ${JSON.stringify(tier2.failures)}`,
        );
      } finally {
        fs.writeFileSync(abs, orig, "utf8");
      }
    }

    const kuaidiAbs = path.join(tmpRoot, "packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts");
    const origKuaidi = fs.readFileSync(kuaidiAbs, "utf8");
    const rogueAbs = path.join(tmpRoot, "packages/cloud/src/kit/__rogueWebhookSidecar.ts");
    try {
      fs.writeFileSync(rogueAbs, "export const rogue = 1;\n", "utf8");
      fs.writeFileSync(kuaidiAbs, `import { rogue } from "../../kit/__rogueWebhookSidecar.ts";\nvoid rogue;\n${origKuaidi}`, "utf8");
      const sidecarErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(sidecarErrs.some((e) => e.includes("__rogueWebhookSidecar.ts") && e.includes("unlisted local sidecar")));

      fs.writeFileSync(kuaidiAbs, `export async function __dyn(p: string) { return import(p); }\n${origKuaidi}`, "utf8");
      const dynErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(dynErrs.some((e) => e.includes("unresolvable dynamic import")));

      fs.writeFileSync(kuaidiAbs, `import { x } from "../../kit/__nonexistent_webhook_dep.ts";\nvoid x;\n${origKuaidi}`, "utf8");
      const missingErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(missingErrs.some((e) => e.includes("unresolved relative import")));
    } finally {
      fs.writeFileSync(kuaidiAbs, origKuaidi, "utf8");
      fs.rmSync(rogueAbs, { force: true });
    }

    const buyerMallAbs = path.join(tmpRoot, "packages/cloud/src/services/buyerMall.ts");
    const origBuyerMall = fs.readFileSync(buyerMallAbs, "utf8");
    try {
      fs.writeFileSync(buyerMallAbs, `import { validatePatternJson } from "@wxtz/shared/crochetValidator.ts";\nvoid validatePatternJson;\n${origBuyerMall}`, "utf8");
      const subpathErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(subpathErrs.some((e) => e.includes("crochetValidator.ts") && e.includes("unlisted local sidecar")));
    } finally {
      fs.writeFileSync(buyerMallAbs, origBuyerMall, "utf8");
    }

    const skillAbs = path.join(tmpRoot, ".agents/skills/verify-webhook-out-of-order-formal/SKILL.md");
    const origSkill = fs.readFileSync(skillAbs, "utf8");
    try {
      fs.writeFileSync(skillAbs, origSkill.replace("`packages/cloud/src/kit/ledger.ts`", "`packages/cloud/src/kit/redacted.ts`"), "utf8");
      const parityErrs = checkSkillSyncParity(tmpRoot, SYNC_COMMIT, { skipGit: true });
      assert.ok(parityErrs.some((e) => e.includes("TIER2_SHELL_GUARDS") && e.includes("packages/cloud/src/kit/ledger.ts")));
    } finally {
      fs.writeFileSync(skillAbs, origSkill, "utf8");
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  assert.equal(collectEffectiveWebhookOutOfOrderCoveredFiles(ROOT).length, 13);
  const stale = evaluateWebhookOutOfOrderDrift({ rootDir: ROOT, syncCommit: "ef4e1fa", skipSany: true });
  assert.equal(stale.ok, false);
  assert.equal(stale.coveredHashMatched, true);
  assert.ok(stale.staleSyncCommits.length > 0);
});

test("WebhookOutOfOrder drift/config validators and view.mjs fail closed on tampering", () => {
  const badHashDrift = evaluateWebhookOutOfOrderDrift({
    rootDir: ROOT,
    skipSany: true,
    syncCoveredSha256: "f".repeat(64),
  });
  assert.equal(badHashDrift.ok, false);
  assert.match(badHashDrift.coveredHashMismatch ?? "", /SHA-256 mismatch/);
  assert.ok(badHashDrift.skillMismatches.some((e) => e.includes("SYNC_COVERED_SHA256 mismatch")));

  const badSkillCommit = checkSkillSyncParity(ROOT, "0000000", {
    skipGit: true,
    syncCoveredSha256: SYNC_COVERED_SHA256,
    coveredFiles: COVERED_FILES,
  });
  assert.ok(badSkillCommit.some((e) => e.includes("SYNC_COMMIT mismatch")));

  const badCovered = checkSkillSyncParity(ROOT, SYNC_COMMIT, {
    skipGit: true,
    syncCoveredSha256: SYNC_COVERED_SHA256,
    coveredFiles: [...COVERED_FILES, "packages/cloud/src/missing_uncovered_sentinel.ts"],
  });
  assert.ok(badCovered.some((e) => e.includes("missing_uncovered_sentinel.ts")));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-webhook-cfg-neg-"));
  try {
    const modelDir = path.join(tmpRoot, "formal/webhook-out-of-order");
    const mutantsDir = path.join(modelDir, "mutants");
    fs.mkdirSync(mutantsDir, { recursive: true });
    fs.copyFileSync(
      path.join(ROOT, "formal/webhook-out-of-order/WebhookOutOfOrder.tla"),
      path.join(modelDir, "WebhookOutOfOrder.tla"),
    );
    fs.writeFileSync(path.join(modelDir, "WebhookOutOfOrder.cfg"), "SPECIFICATION Spec\n");
    const cfgRes = validateWebhookOutOfOrderConfigs(tmpRoot);
    assert.equal(cfgRes.ok, false);
    assert.ok(cfgRes.errors.some((e) => e.includes("0 invariants")));
    assert.ok(cfgRes.errors.some((e) => e.includes("allow_signed_regress.cfg")));

    const cfgOnlyFail = runWebhookOutOfOrderCheck({ rootDir: tmpRoot, cfgOnly: true, silent: true });
    assert.equal(cfgOnlyFail.ok, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const viewCheck = spawnSync(process.execPath, [path.join(ROOT, "formal/webhook-out-of-order/view.mjs"), "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(viewCheck.status, 0, viewCheck.stderr || viewCheck.stdout);
});
