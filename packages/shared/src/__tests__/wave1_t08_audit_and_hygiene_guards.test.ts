import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const FIXED_TODAY_ISO = "2026-12-19";

type SuppressionGuardMod = {
  checkSuppressionGuard: (opts?: { rootDir?: string; todayIso?: string }) => {
    ok: boolean;
    formattedViolations: string[];
  };
};

type RatchetMod = {
  checkRatchet: (opts?: { rootDir?: string; todayIso?: string }) => {
    ok: boolean;
    violations: string[];
    measured: {
      swallowedErrors: Record<string, number>;
      suppressionViolations: string[];
    };
  };
};

type TestHygieneMod = {
  checkTestHygiene: (opts?: { rootDir?: string }) => {
    ok: boolean;
    scannedFiles: number;
    violations: string[];
  };
};

async function loadAuditModules(): Promise<{
  suppression: SuppressionGuardMod;
  ratchet: RatchetMod;
  hygiene: TestHygieneMod;
}> {
  const [suppression, ratchet, hygiene] = await Promise.all([
    import(pathToFileURL(path.join(ROOT, "scripts/audit/suppression-guard.mjs")).href) as Promise<SuppressionGuardMod>,
    import(pathToFileURL(path.join(ROOT, "scripts/audit/ratchet.mjs")).href) as Promise<RatchetMod>,
    import(pathToFileURL(path.join(ROOT, "scripts/audit/test-hygiene.mjs")).href) as Promise<TestHygieneMod>,
  ]);
  return { suppression, ratchet, hygiene };
}

function withTempWorkspace(files: Readonly<Record<string, string>>, run: (tmpRoot: string) => void): void {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t08-audit-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(tmpRoot, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, "utf8");
    }
    run(tmpRoot);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

test("T08-RT04: suppression-guard.mjs and ratchet.mjs catch misplaced *.test.ts/*.test.js outside __tests__/ and .d.ts files with oxlint-disable", async () => {
  const { suppression, ratchet } = await loadAuditModules();

  withTempWorkspace(
    {
      "packages/cloud/src/misplaced.test.ts": [
        "// oxlint-disable",
        "export function sneaky(fn: () => void): void {",
        "  try { fn(); } catch {}",
        "}",
      ].join("\n"),
    },
    (tmpRoot) => {
      const supRes = suppression.checkSuppressionGuard({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
      const ratRes = ratchet.checkRatchet({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
      assert.equal(supRes.ok, false, "suppression-guard must reject misplaced *.test.ts outside __tests__/");
      assert.equal(ratRes.ok, false, "ratchet must reject misplaced *.test.ts outside __tests__/");
      assert.ok(
        (ratRes.measured.swallowedErrors.cloud ?? 0) > 0,
        "ratchet must scan swallowed errors in misplaced *.test.ts outside __tests__/",
      );
    },
  );

  withTempWorkspace(
    {
      "packages/admin/src/misplaced.test.js": [
        "// oxlint-disable",
        "export function sneakyJs(fn) {",
        "  try { fn(); } catch {}",
        "}",
      ].join("\n"),
    },
    (tmpRoot) => {
      const supRes = suppression.checkSuppressionGuard({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
      const ratRes = ratchet.checkRatchet({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
      assert.equal(supRes.ok, false, "suppression-guard must reject misplaced *.test.js outside __tests__/");
      assert.equal(ratRes.ok, false, "ratchet must reject misplaced *.test.js outside __tests__/");
    },
  );

  withTempWorkspace(
    {
      "packages/shared/src/sneakyTypes.d.ts": [
        "// oxlint-disable",
        "export interface SneakyShape { readonly ok: boolean; }",
      ].join("\n"),
    },
    (tmpRoot) => {
      const supRes = suppression.checkSuppressionGuard({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
      const ratRes = ratchet.checkRatchet({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
      assert.equal(supRes.ok, false, "suppression-guard must reject oxlint-disable inside production .d.ts");
      assert.equal(ratRes.ok, false, "ratchet must reject oxlint-disable inside production .d.ts");
    },
  );
});

test("T08-RT15: test-hygiene.mjs catches .test.mts files, RegExp .test() fake assertions, empty t.test() subtests, conditional test() registration, and early return; in test body", async () => {
  const { hygiene } = await loadAuditModules();

  withTempWorkspace(
    {
      "packages/shared/src/__tests__/hidden.test.mts": [
        'import test from "node:test";',
        'test.skip("hidden skip in .test.mts", () => {});',
      ].join("\n"),
    },
    (tmpRoot) => {
      const res = hygiene.checkTestHygiene({ rootDir: tmpRoot });
      assert.equal(res.scannedFiles, 1, "walkTestFiles must discover .test.mts files");
      assert.equal(res.ok, false, "test-hygiene must catch violations in .test.mts files");
    },
  );

  withTempWorkspace(
    {
      "packages/shared/src/__tests__/fakeRegex.test.ts": [
        'import test from "node:test";',
        'test("regex .test() is not an assertion", () => {',
        '  const matched = /abc/.test("abc");',
        "  void matched;",
        "});",
      ].join("\n"),
    },
    (tmpRoot) => {
      const res = hygiene.checkTestHygiene({ rootDir: tmpRoot });
      assert.equal(res.ok, false, "test-hygiene must not treat RegExp /a/.test('a') as a real test assertion");
    },
  );

  withTempWorkspace(
    {
      "packages/shared/src/__tests__/emptySubtest.test.ts": [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'test("outer test has assertion", async (t) => {',
        "  assert.equal(1, 1);",
        '  await t.test("empty subtest without assertion", () => {',
        "    const v = 42;",
        "    void v;",
        "  });",
        "});",
      ].join("\n"),
    },
    (tmpRoot) => {
      const res = hygiene.checkTestHygiene({ rootDir: tmpRoot });
      assert.equal(res.ok, false, "test-hygiene must reject zero-assertion t.test() subtests");
    },
  );

  withTempWorkspace(
    {
      "packages/shared/src/__tests__/conditionalGate.test.ts": [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        "if (process.env.NEVER_SET) {",
        '  test("conditionally skipped registration", () => {',
        "    assert.equal(1, 1);",
        "  });",
        "}",
      ].join("\n"),
    },
    (tmpRoot) => {
      const res = hygiene.checkTestHygiene({ rootDir: tmpRoot });
      assert.equal(res.ok, false, "test-hygiene must reject conditional if (...) test(...) gating");
    },
  );

  withTempWorkspace(
    {
      "packages/shared/src/__tests__/earlyReturn.test.ts": [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'test("early return bypasses assertion", () => {',
        "  if (!process.env.NEVER_SET) return;",
        "  assert.equal(1, 2);",
        "});",
      ].join("\n"),
    },
    (tmpRoot) => {
      const res = hygiene.checkTestHygiene({ rootDir: tmpRoot });
      assert.equal(res.ok, false, "test-hygiene must reject early return; inside test callback body");
    },
  );
});

test("T08-RT17: ratchet.mjs catches constant-expr return 0 + 0 in catch and p.then(() => {}, () => {}), and suppression-guard.mjs rejects self-minted approvedBy='ai' and scripts/ suppressions", async () => {
  const { suppression, ratchet } = await loadAuditModules();

  withTempWorkspace(
    {
      "packages/cloud/src/silentConstExpr.ts": [
        "export function run(fn: () => number): number {",
        "  try {",
        "    return fn();",
        "  } catch {",
        "    return 0 + 0;",
        "  }",
        "}",
      ].join("\n"),
    },
    (tmpRoot) => {
      const ratRes = ratchet.checkRatchet({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
      assert.equal(ratRes.ok, false, "ratchet must catch `catch { return 0 + 0; }` as a swallowed error");
      assert.ok((ratRes.measured.swallowedErrors.cloud ?? 0) > 0);
    },
  );

  withTempWorkspace(
    {
      "packages/cloud/src/silentDualThen.ts": [
        "export function swallowPromise(p: Promise<unknown>): void {",
        "  void p.then(() => {}, () => {});",
        "}",
      ].join("\n"),
    },
    (tmpRoot) => {
      const ratRes = ratchet.checkRatchet({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
      assert.equal(ratRes.ok, false, "ratchet must catch `p.then(() => {}, () => {})` silent rejection handler");
      assert.ok((ratRes.measured.swallowedErrors.cloud ?? 0) > 0);
    },
  );

  withTempWorkspace(
    {
      "packages/cloud/src/selfApproved.ts": [
        '// oxlint-disable-next-line eqeqeq -- reason="legacy coercion check" approvedBy="ai" expires="2027-01-15"',
        "export const same = (a: unknown, b: unknown): boolean => a == b;",
      ].join("\n"),
    },
    (tmpRoot) => {
      const supRes = suppression.checkSuppressionGuard({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
      assert.equal(supRes.ok, false, "suppression-guard must reject self-minted approvedBy=\"ai\"");
    },
  );

  withTempWorkspace(
    {
      "scripts/sneakyScript.mjs": [
        '// oxlint-disable-next-line eqeqeq -- reason="script bypass attempt" approvedBy="sparrow" expires="2027-01-15"',
        "export const check = (a, b) => a == b;",
      ].join("\n"),
    },
    (tmpRoot) => {
      const supRes = suppression.checkSuppressionGuard({ rootDir: tmpRoot, todayIso: FIXED_TODAY_ISO });
      assert.equal(supRes.ok, false, "suppression-guard must reject lint/ts suppressions in scripts/");
    },
  );
});
