import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

interface SuppressionViolation {
  relPath: string;
  line: number;
  ruleId: string;
  message: string;
}

interface SuppressionGuardModule {
  addDaysIso: (iso: string, days: number) => string;
  isValidCalendarIsoDate: (iso: string) => boolean;
  isPureJsDocTypeBlock: (relPath: string, commentText: string) => boolean;
  countProseCommentLines: (relPath: string, commentText: string) => number;
  scanSourceSuppressions: (
    rawSrc: string,
    relPath?: string,
    opts?: { todayIso?: string; scope?: "prod" | "scripts" },
  ) => { violations: SuppressionViolation[]; proseCommentLines: number };
  checkSuppressionGuard: (opts?: { rootDir?: string; todayIso?: string }) => {
    ok: boolean;
    todayIso: string;
    scannedProdFiles: number;
    scannedScriptFiles: number;
    proseCommentLines: number;
    proseCommentLinesByFile: Record<string, number>;
    violations: SuppressionViolation[];
    formattedViolations: string[];
  };
}

interface RatchetModule {
  checkRatchet: (opts?: {
    rootDir?: string;
    baseline?: Record<string, unknown>;
    packages?: string[];
    checkR6?: boolean;
    todayIso?: string;
  }) => {
    ok: boolean;
    violations: string[];
    improvements: string[];
    measured: {
      proseCommentLines: number;
      suppressionViolations: string[];
    };
  };
  buildUpdatedBaseline: (opts?: {
    rootDir?: string;
    baselinePath?: string;
    allowIncrease?: boolean;
  }) => {
    ok: boolean;
    increases: string[];
    nextBaseline: Record<string, unknown> | null;
  };
  loadBaseline: (baselinePath?: string) => Record<string, unknown>;
}

async function loadSuppressionGuard(): Promise<SuppressionGuardModule> {
  const url = pathToFileURL(path.join(ROOT, "scripts/audit/suppression-guard.mjs")).href;
  return (await import(url)) as SuppressionGuardModule;
}

async function loadRatchet(): Promise<RatchetModule> {
  const url = pathToFileURL(path.join(ROOT, "scripts/audit/ratchet.mjs")).href;
  return (await import(url)) as RatchetModule;
}

const FIXED_TODAY = "2026-12-18";

void test("B01: rejects self-disable of wxtz/* rules even when full metadata is present", async () => {
  const { scanSourceSuppressions } = await loadSuppressionGuard();

  const cases = [
    `/* oxlint-disable wxtz/no-unapproved-suppression, typescript/no-explicit-any */\nexport const a = 1;\n`,
    `// oxlint-disable-next-line wxtz/pure-kernel -- reason="temp bypass", expires="2026-12-31", approvedBy="op"\nexport const b = 1;\n`,
    `// eslint-disable-next-line eqeqeq -- wxtz/no-unapproved-suppression reason="temp bypass", expires="2026-12-31", approvedBy="op"\nexport const c = 1;\n`,
    `// oxlint-disable-line wxtz/no-discarded-cas reason="valid reason", expires="2026-12-31", approvedBy="op"\nexport const d = 1;\n`,
  ];

  for (const src of cases) {
    const res = scanSourceSuppressions(src, "packages/shared/src/probe.ts", { todayIso: FIXED_TODAY });
    assert.ok(
      res.violations.some((v) => v.ruleId === "B01_self_disable"),
      `Expected B01_self_disable for:\n${src}\nGot: ${JSON.stringify(res.violations)}`,
    );
  }
});

void test("B01: rejects bare disable comments without explicit rule names", async () => {
  const { scanSourceSuppressions } = await loadSuppressionGuard();

  const bareCases = [
    `/* oxlint-disable */\nexport const a = 1;\n`,
    `// oxlint-disable-next-line\nexport const b = 1;\n`,
    `// eslint-disable-line\nexport const c = 1;\n`,
    `// oxlint-disable-next-line -- reason="temp bypass", expires="2026-12-31", approvedBy="op"\nexport const d = 1;\n`,
    `// oxlint-disable-next-line reason="temp bypass" expires="2026-12-31" approvedBy="op"\nexport const e = 1;\n`,
    `// eslint-disable-next-line -- eqeqeq\nexport const f = 1;\n`,
  ];

  for (const src of bareCases) {
    const res = scanSourceSuppressions(src, "packages/shared/src/probe.ts", { todayIso: FIXED_TODAY });
    assert.ok(
      res.violations.some((v) => v.ruleId === "B01_bare_disable"),
      `Expected B01_bare_disable for:\n${src}\nGot: ${JSON.stringify(res.violations)}`,
    );
  }
});

void test("B02: rejects expired, non-calendar, >90d, and blank/short metadata on suppressions", async () => {
  const { scanSourceSuppressions, addDaysIso } = await loadSuppressionGuard();
  const validFuture = addDaysIso(FIXED_TODAY, 14);
  const over90 = addDaysIso(FIXED_TODAY, 91);

  const invalidCases: Array<{ name: string; src: string; expectedSubstr: string }> = [
    {
      name: "expired 2020-01-01",
      src: `/* oxlint-disable-next-line eqeqeq -- reason="temp bypass", expires="2020-01-01", approvedBy="op" */\nexport const x = 1;\n`,
      expectedSubstr: "expired",
    },
    {
      name: "invalid date 9999-99-99",
      src: `/* oxlint-disable-next-line eqeqeq -- reason="temp bypass", expires="9999-99-99", approvedBy="op" */\nexport const x = 1;\n`,
      expectedSubstr: "invalid calendar date",
    },
    {
      name: "non-leap Feb 29",
      src: `// @ts-expect-error reason="temp bypass", expires="2026-02-29", approvedBy="op"\nexport const x = 1;\n`,
      expectedSubstr: "invalid calendar date",
    },
    {
      name: "exceeds 90 days",
      src: `// @ts-ignore reason="temp bypass", expires="${over90}", approvedBy="op"\nexport const x = 1;\n`,
      expectedSubstr: "exceeds 90 days",
    },
    {
      name: "blank reason and approvedBy",
      src: `/* oxlint-disable-next-line eqeqeq -- reason="   ", expires="${validFuture}", approvedBy="   " */\nexport const x = 1;\n`,
      expectedSubstr: "at least 4",
    },
    {
      name: "short reason and short approvedBy",
      src: `// @ts-nocheck reason="abc", expires="${validFuture}", approvedBy="x"\nexport const x = 1;\n`,
      expectedSubstr: "at least 2",
    },
    {
      name: "missing metadata on @ts-ignore",
      src: `// @ts-ignore\nexport const x = 1;\n`,
      expectedSubstr: "missing reason",
    },
  ];

  for (const tc of invalidCases) {
    const res = scanSourceSuppressions(tc.src, "packages/shared/src/probe.ts", { todayIso: FIXED_TODAY });
    const metaHit = res.violations.find((v) => v.ruleId === "B02_metadata");
    assert.ok(metaHit, `${tc.name}: expected B02_metadata violation, got ${JSON.stringify(res.violations)}`);
    assert.ok(
      metaHit.message.includes(tc.expectedSubstr),
      `${tc.name}: expected message containing "${tc.expectedSubstr}", got "${metaHit.message}"`,
    );
  }
});

void test("B02: rejects workaround/todo/fixme/hack/xxx markers in production packages (including JSDoc blocks)", async () => {
  const { scanSourceSuppressions } = await loadSuppressionGuard();

  const badComments = [
    `// workaround: bypass validation\nexport const a = 1;\n`,
    `// todo: clean up later\nexport const b = 1;\n`,
    `/* FIXME handle corner case */\nexport const c = 1;\n`,
    `/** @type {string} HACK temporary cast */\nexport const d = "x";\n`,
    `/**\n * @param {string} x\n * XXX remove after migration\n */\nexport function e(x) { return x; }\n`,
  ];

  for (const src of badComments) {
    const res = scanSourceSuppressions(src, "packages/admin/src/probe.js", { todayIso: FIXED_TODAY });
    assert.ok(
      res.violations.some((v) => v.ruleId === "B02_workaround_marker"),
      `Expected B02_workaround_marker for:\n${src}\nGot: ${JSON.stringify(res.violations)}`,
    );
  }

  // Words that merely contain substrings without word boundaries should not false-positive
  const cleanRes = scanSourceSuppressions(
    `// Unorthodox payload handling\nexport const ok = 1;\n`,
    "packages/shared/src/probe.ts",
    { todayIso: FIXED_TODAY },
  );
  assert.deepEqual(cleanRes.violations, []);
});

void test("B01 & B02: accepts valid metadata within 90 days, ignores string/regex literals, and checks scripts/", async () => {
  const { scanSourceSuppressions, addDaysIso } = await loadSuppressionGuard();
  const boundary0 = FIXED_TODAY;
  const boundary90 = addDaysIso(FIXED_TODAY, 90);

  const validSrc = [
    `// oxlint-disable-next-line eqeqeq -- reason="legacy webhook contract", expires="${boundary0}", approvedBy="sparrow"`,
    `export const a = 1;`,
    `// eslint-disable-next-line no-unused-vars, typescript/no-explicit-any reason="bridge type", expires="${boundary90}", approvedBy="op"`,
    `export const b = 2;`,
    `// @ts-expect-error reason="SDK missing overload", expires="${boundary90}", approvedBy="sparrow"`,
    `export const c = 3;`,
    `export const str = "/* oxlint-disable wxtz/no-unapproved-suppression */ // todo: ignore in string";`,
    `export const re = /oxlint-disable|workaround|@ts-ignore/;`,
  ].join("\n");

  const validRes = scanSourceSuppressions(validSrc, "packages/cloud/src/probe.ts", { todayIso: FIXED_TODAY });
  assert.deepEqual(validRes.violations, []);

  // scripts/ enforces B01 & suppression metadata, while permitting node:test todo() documentation in prose
  const scriptClean = scanSourceSuppressions(
    `// 2. Forbidden direct skip/todo/only call\nexport const s = 1;\n`,
    "scripts/audit/probe.mjs",
    { todayIso: FIXED_TODAY },
  );
  assert.deepEqual(scriptClean.violations, []);

  const scriptBadB01 = scanSourceSuppressions(
    `/* oxlint-disable wxtz/pure-kernel */\nexport const s = 1;\n`,
    "scripts/audit/probe.mjs",
    { todayIso: FIXED_TODAY },
  );
  assert.ok(scriptBadB01.violations.some((v) => v.ruleId === "B01_self_disable"));

  const scriptBadMeta = scanSourceSuppressions(
    `// @ts-ignore\nexport const s = 1;\n`,
    "scripts/audit/probe.mjs",
    { todayIso: FIXED_TODAY },
  );
  assert.ok(scriptBadMeta.violations.some((v) => v.ruleId === "B02_metadata"));
});

void test("proseCommentLines: excludes #! shebangs and pure .js JSDoc type tags, but counts .ts JSDoc and .js prose lines", async () => {
  const { scanSourceSuppressions, isPureJsDocTypeBlock, countProseCommentLines } = await loadSuppressionGuard();

  assert.equal(isPureJsDocTypeBlock("packages/admin/src/a.js", "/** @type {string | null} */"), true);
  assert.equal(isPureJsDocTypeBlock("packages/admin/src/a.js", "/** @param {number} a @param {number} b */"), true);
  assert.equal(
    isPureJsDocTypeBlock(
      "packages/admin/src/a.js",
      "/**\n * @template T\n * @param {() => Promise<T>} fn\n * @returns {Promise<T>}\n */",
    ),
    true,
  );
  assert.equal(
    isPureJsDocTypeBlock("packages/admin/src/a.js", "/**\n * Helper prose\n * @param {string} s\n */"),
    false,
  );
  assert.equal(isPureJsDocTypeBlock("packages/admin/src/a.js", "/** @param {string} s extra prose */"), false);
  assert.equal(isPureJsDocTypeBlock("packages/shared/src/a.ts", "/** @type {string} */"), false);

  assert.equal(
    countProseCommentLines(
      "packages/admin/src/a.js",
      "/**\n * Helper prose\n * @param {string} s\n * @returns {string}\n */",
    ),
    1,
  );
  assert.equal(
    countProseCommentLines("packages/admin/src/a.js", "/** @param {string} s extra prose */"),
    1,
  );
  assert.equal(
    countProseCommentLines("packages/admin/src/a.js", "/**\n * Pure prose block\n * No tags here\n */"),
    4,
  );
  assert.equal(
    countProseCommentLines(
      "packages/admin/src/a.js",
      "/**\n * Summary line\n * @typedef {{\n *   id: string\n * }} Item\n */",
    ),
    1,
  );

  const jsSrc = [
    "#!/usr/bin/env node",
    "/** @type {Record<string, string>} */",
    "export const map = {};",
    "/**",
    " * @template T",
    " * @param {T} x",
    " * @returns {T}",
    " */",
    "export function id(x) { return x; }",
    "/**",
    " * Sanitize markup before assigning innerHTML.",
    " * @param {string} raw",
    " * @returns {string}",
    " */",
    "export function clean(raw) { return raw; }",
    "// single prose line",
  ].join("\n");
  const jsRes = scanSourceSuppressions(jsSrc, "packages/admin/src/view.js", { todayIso: FIXED_TODAY });
  assert.deepEqual(jsRes.violations, []);
  assert.equal(jsRes.proseCommentLines, 2);

  const tsSrc = [
    "/** @type {string} */",
    "export const x = 'a';",
    "// explanation",
  ].join("\n");
  const tsRes = scanSourceSuppressions(tsSrc, "packages/shared/src/mod.ts", { todayIso: FIXED_TODAY });
  assert.deepEqual(tsRes.violations, []);
  assert.equal(tsRes.proseCommentLines, 2);
});

void test("Repository integration: suppression-guard and ratchet baseline stay green", async () => {
  const { checkSuppressionGuard } = await loadSuppressionGuard();
  const { checkRatchet, buildUpdatedBaseline, loadBaseline } = await loadRatchet();

  const guardRes = checkSuppressionGuard();
  assert.equal(guardRes.ok, true, guardRes.formattedViolations.join("\n"));
  assert.ok(guardRes.proseCommentLines < 138, `Expected proseCommentLines < 138, got ${guardRes.proseCommentLines}`);

  const baseline = loadBaseline();
  assert.equal(typeof baseline.maxProseCommentLines, "number");
  assert.equal(baseline.maxProseCommentLines, guardRes.proseCommentLines);

  const ratchetRes = checkRatchet();
  assert.equal(ratchetRes.ok, true, ratchetRes.violations.join("\n"));

  // Verify temp sandbox enforcement for maxProseCommentLines and B01/B02 in ratchet.mjs
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-suppression-ratchet-"));
  const tmpBaseFile = path.join(tmpRoot, "baseline.json");
  try {
    const sharedFile = path.join(tmpRoot, "packages/shared/src/sample.ts");
    fs.mkdirSync(path.dirname(sharedFile), { recursive: true });
    fs.writeFileSync(sharedFile, "// first prose line\n// second prose line\nexport const v = 1;\n", "utf8");

    const tightBaseline = {
      schemaVersion: 3,
      defaultMaxFileLines: 1200,
      maxProseCommentLines: 1,
      swallowedErrors: { shared: 0, cloud: 0, workstation: 0, admin: 0, "mp-weaver": 0, "mp-buyer": 0 },
      watchedFileLines: {
        "packages/workstation/src/egoDriver.ts": 9999,
        "packages/workstation/src/autopilotEngine.ts": 9999,
        "packages/workstation/src/drivers/egoCdpDriver.ts": 9999,
        "packages/workstation/src/server.ts": 9999,
        "packages/cloud/src/services/fulfillment.ts": 9999,
        "packages/cloud/src/services/buyerMall.ts": 9999,
        "packages/admin/src/console.js": 9999,
      },
      fileLineAllowlist: {},
      r6ClassBans: {
        orderPackageStatusInLiteralOutsideRegistry: 0,
        directPostAlertWebhookOutsideAlertExit: 0,
      },
    };
    const overProse = checkRatchet({ rootDir: tmpRoot, baseline: tightBaseline, todayIso: FIXED_TODAY });
    assert.equal(overProse.ok, false);
    assert.ok(overProse.violations.some((v) => v.startsWith("maxProseCommentLines:")));

    fs.writeFileSync(tmpBaseFile, JSON.stringify(tightBaseline, null, 2), "utf8");
    const blockedUpdate = buildUpdatedBaseline({ rootDir: tmpRoot, baselinePath: tmpBaseFile, allowIncrease: false });
    assert.equal(blockedUpdate.ok, false);
    assert.ok(blockedUpdate.increases.some((v) => v.startsWith("maxProseCommentLines:")));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

void test("SSOT exports: WORKSPACE_PACKAGES, regex/validators, ratchet aliases, and AGENTS.md thresholds match baseline", async () => {
  const guard = (await loadSuppressionGuard()) as SuppressionGuardModule & {
    PROD_PACKAGE_DIRS: readonly { name: string; relDir: string }[];
    WORKSPACE_PACKAGES: readonly string[];
    LINT_DISABLE_TEST_RE: RegExp;
    TS_SUPPRESSION_RE: RegExp;
    WORKAROUND_MARKER_RE: RegExp;
    inspectLintDisableComment: (text: string) => { ok: boolean; ruleId?: string; message?: string };
    inspectSuppressionMetadata: (text: string, todayIso: string, maxExpiresIso: string) => string[];
    inspectSuppressionComment: (text: string, todayIso: string, maxExpiresIso: string, isProd?: boolean) => Array<{ ruleId: string; message: string }>;
  };
  const ratchet = (await loadRatchet()) as RatchetModule & {
    RATCHET_PACKAGES: readonly string[];
    ALL_LINE_GUARD_PACKAGES: readonly { name: string; relDir: string }[];
  };

  assert.equal(ratchet.RATCHET_PACKAGES, guard.WORKSPACE_PACKAGES);
  assert.equal(ratchet.ALL_LINE_GUARD_PACKAGES, guard.PROD_PACKAGE_DIRS);
  assert.deepEqual(guard.WORKSPACE_PACKAGES, ["shared", "cloud", "workstation", "admin", "mp-weaver", "mp-buyer"]);
  assert.equal(guard.WORKAROUND_MARKER_RE.test('reason="workaround: temp"'), true);
  assert.equal(guard.LINT_DISABLE_TEST_RE.test("// oxlint-disable-next-line eqeqeq"), true);
  assert.equal(guard.TS_SUPPRESSION_RE.test("// @ts-expect-error"), true);
  assert.equal(guard.inspectLintDisableComment("/* oxlint-disable wxtz/pure-kernel */").ok, false);
  const maxIso = guard.addDaysIso(FIXED_TODAY, 90);
  assert.ok(guard.inspectSuppressionMetadata("// @ts-ignore", FIXED_TODAY, maxIso).length > 0);
  assert.ok(guard.inspectSuppressionComment('// reason="workaround: temp"', FIXED_TODAY, maxIso, true).some((h) => h.ruleId === "B02_workaround_marker"));

  const baseline = ratchet.loadBaseline();
  const agentsMd = fs.readFileSync(path.join(ROOT, "AGENTS.md"), "utf8");
  assert.match(agentsMd, new RegExp(`单文件 \`<= ${String(baseline.defaultMaxFileLines)}\` 行`));
  assert.match(agentsMd, new RegExp(`叙事注释 \`<= ${String(baseline.maxProseCommentLines)}\` 行`));
});
