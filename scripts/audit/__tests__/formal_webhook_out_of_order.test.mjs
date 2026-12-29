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
  TIER1_ALLOWED_SUPPORT_IMPORTS,
  checkSkillSyncParity,
  checkTier1RelativeSidecars,
  collectEffectiveWebhookOutOfOrderCoveredFiles,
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

test("WebhookOutOfOrder configs, mutant registration, SKILL parity, and non-transitive covered bounds pass", () => {
  const validation = validateWebhookOutOfOrderConfigs(ROOT);
  assert.equal(validation.ok, true, validation.errors.join("; "));
  assert.deepEqual(validation.mainInvariants, [...REQUIRED_MAIN_INVARIANTS]);
  assert.equal(Object.keys(MUTANT_EXPECTATIONS).length, 6);
  assert.equal(validation.mutantFiles.length, 6);

  const skillErrors = checkSkillSyncParity(ROOT, { coveredFiles: COVERED_FILES });
  assert.deepEqual(skillErrors, []);

  const drift = evaluateWebhookOutOfOrderDrift({ rootDir: ROOT, skipSany: true });
  assert.equal(
    drift.ok,
    true,
    JSON.stringify({
      sidecarMismatches: drift.sidecarMismatches,
      skillMismatches: drift.skillMismatches,
      cfgErrors: drift.cfgValidation.errors,
    }),
  );
  assert.equal(drift.effectiveCoveredFiles.length, 13);
  assert.equal(TIER1_ALLOWED_SUPPORT_IMPORTS.size, 34);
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
      `Expected ${dropped} to be excluded from covered files`,
    );
  }
});

test("WebhookOutOfOrder structural guards: zero false drift on benign/peripheral edits and fail-closed on missing covered files, sidecar, bare-dir, cross-workspace, and barrel mutations", () => {
  const tmpRoot = createTempWebhookRepoCopy();
  try {
    const baseDrift = evaluateWebhookOutOfOrderDrift({ rootDir: tmpRoot, skipSany: true });
    assert.equal(baseDrift.ok, true, JSON.stringify(baseDrift));

    const benignTargets = [
      "packages/cloud/src/kit/db.ts",
      "packages/cloud/src/kit/ledger.ts",
      "packages/cloud/src/kit/transition.ts",
      "packages/cloud/src/runtime/routes/system.ts",
      "packages/cloud/src/kit/worldInvariants.ts",
      "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts",
      "packages/shared/src/crochetValidator.ts",
    ];
    for (const rel of benignTargets) {
      const abs = path.join(tmpRoot, rel);
      const orig = fs.readFileSync(abs, "utf8");
      try {
        fs.writeFileSync(abs, `${orig}\nexport const __webhookBenignProbe = 1;\n`, "utf8");
        const benignDrift = evaluateWebhookOutOfOrderDrift({ rootDir: tmpRoot, skipSany: true });
        assert.equal(benignDrift.ok, true, `Benign edit in ${rel} must produce 0 false drift`);
      } finally {
        fs.writeFileSync(abs, orig, "utf8");
      }
    }

    const kuaidiAbs = path.join(tmpRoot, "packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts");
    const origKuaidi = fs.readFileSync(kuaidiAbs, "utf8");
    const rogueAbs = path.join(tmpRoot, "packages/cloud/src/kit/__rogueWebhookSidecar.ts");
    try {
      fs.unlinkSync(kuaidiAbs);
      const missingCovered = evaluateWebhookOutOfOrderDrift({ rootDir: tmpRoot, skipSany: true });
      assert.equal(missingCovered.ok, false);
      assert.ok(missingCovered.cfgMismatches.some((e) => e.includes("Missing covered file: packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts")));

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

      fs.writeFileSync(kuaidiAbs, `import ".";\nimport "@wxtz/workstation";\n${origKuaidi}`, "utf8");
      const forbiddenErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(forbiddenErrs.some((e) => e.includes('bare directory relative import "."')));
      assert.ok(forbiddenErrs.some((e) => e.includes('cross-workspace package "@wxtz/workstation"')));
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

      fs.writeFileSync(buyerMallAbs, `import type { PatternValidationWarning } from "@wxtz/shared";\nexport type __WebhookWarn = PatternValidationWarning;\n${origBuyerMall}`, "utf8");
      const bareErrs = checkTier1RelativeSidecars(tmpRoot);
      assert.ok(bareErrs.some((e) => e.includes("crochetValidator.ts") && e.includes('via bare "@wxtz/shared"')));
    } finally {
      fs.writeFileSync(buyerMallAbs, origBuyerMall, "utf8");
    }

    const skillAbs = path.join(tmpRoot, ".agents/skills/verify-webhook-out-of-order-formal/SKILL.md");
    const origSkill = fs.readFileSync(skillAbs, "utf8");
    try {
      fs.writeFileSync(skillAbs, origSkill.replace("`packages/cloud/src/services/buyerMall.ts`", "`packages/cloud/src/services/redacted.ts`"), "utf8");
      const parityErrs = checkSkillSyncParity(tmpRoot);
      assert.ok(parityErrs.some((e) => e.includes("COVERED_FILES entry missing") && e.includes("packages/cloud/src/services/buyerMall.ts")));
    } finally {
      fs.writeFileSync(skillAbs, origSkill, "utf8");
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  assert.equal(collectEffectiveWebhookOutOfOrderCoveredFiles(ROOT).length, 13);
});

test("WebhookOutOfOrder drift/config validators and view.mjs fail closed on tampering", () => {
  const badCovered = checkSkillSyncParity(ROOT, {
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
    assert.ok(cfgRes.errors.some((e) => e.includes("Missing covered file: packages/cloud/src/services/buyerMall.ts")));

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
