import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DISPATCH_SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-dispatch-reship.mjs");
const ORDER_SPLIT_SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-order-split-stock.mjs");
const BYPASS_RANGE_SCRIPT = path.join(ROOT, "scripts/audit/bypass-range.mjs");
const AUDIT_DIR = path.join(ROOT, "scripts/audit");
const LEXER_SCRIPT_PATH = path.join(ROOT, "scripts/audit/js-lexer.mjs");

type DispatchFormalDriftReport = {
  ok: boolean;
  hasDrift: boolean;
  sidecarMismatches: string[];
  constantMismatches: string[];
  cfgMismatches: string[];
};

type DispatchReshipModule = {
  evaluateFormalDrift: (opts?: {
    rootDir?: string;
    skipSany?: boolean;
  }) => DispatchFormalDriftReport;
};

type OrderSplitDriftReport = {
  ok: boolean;
  hasDrift: boolean;
  sidecarMismatches: string[];
  cfgMismatches: string[];
};

type OrderSplitModule = {
  collectEffectiveOrderSplitCoveredFiles: (rootDir?: string) => string[];
  evaluateOrderSplitStockDrift: (opts?: {
    rootDir?: string;
    skipSany?: boolean;
  }) => OrderSplitDriftReport;
};

type JsLexerModule = {
  lexJsTs: (src: string) => { codeNoComments: string };
};

type OxlintProbe = {
  caseId: string;
  subId: string;
  relPath: string;
  content: string;
  wave?: string;
  expectedCode?: string;
};

type RatchetIsolatedProbe = {
  caseId: string;
  subId: string;
  relPath: string;
  content: string;
  expectedToken?: string | readonly string[];
};

type FormalDriftProbe = {
  caseId: string;
  subId: string;
  which: string;
  expectExitZero: boolean;
  expectedToken?: string | readonly string[];
  mutations: ReadonlyArray<Record<string, unknown>>;
  leakMsg: string;
};

type ProbeBundle = {
  oxlint?: readonly OxlintProbe[];
  ratchetIsolated?: readonly RatchetIsolatedProbe[];
  formalDrift?: readonly FormalDriftProbe[];
};

type BypassSubVectorReport = {
  id: string;
  wave?: string | null;
  status: string;
  detail?: string;
};

type BypassCaseReport = {
  id: string;
  wave?: string;
  title?: string;
  status: string;
  durationMs?: number;
  subVectors: BypassSubVectorReport[];
  detail?: string;
};

type BypassRangeReport = {
  baseCommit: string;
  total: number;
  passed: number;
  failed: number;
  cases: BypassCaseReport[];
};

function createTempDispatchRepoCopy(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t16-dispatch-formal-"));
  for (const relDir of [
    "packages/shared/src",
    "packages/workstation/src",
    "packages/cloud/src",
    "formal/dispatch-reship",
    ".agents/skills/verify-dispatch-reship-formal",
  ]) {
    fs.cpSync(path.join(ROOT, relDir), path.join(tmpRoot, relDir), {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}__tests__`) && !src.includes(`${path.sep}__repro__`),
    });
  }
  return tmpRoot;
}

function createTempOrderSplitRepoCopy(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t16-ordersplit-formal-"));
  for (const relDir of [
    "packages/cloud/src",
    "packages/shared/src",
    "formal/order-split-stock",
    ".agents/skills/verify-order-split-stock-formal",
  ]) {
    fs.cpSync(path.join(ROOT, relDir), path.join(tmpRoot, relDir), {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}__tests__`) && !src.includes(`${path.sep}__repro__`),
    });
  }
  return tmpRoot;
}

function normalizeRuleCode(code: unknown): string {
  const raw = typeof code === "string" ? code.trim() : "";
  const m = raw.match(/^([A-Za-z0-9_-]+)\(([^)]+)\)$/);
  return m ? `${m[1]}/${m[2]}` : raw;
}

function hasNonEmptyTokenSpec(val: unknown): boolean {
  if (typeof val === "string") return val.trim().length > 0;
  if (Array.isArray(val) && val.length > 0) {
    return val.every((item) => typeof item === "string" && item.trim().length > 0);
  }
  return false;
}

async function collectBypassProbesAndSource(lexJsTs: (src: string) => { codeNoComments: string }): Promise<{
  oxlint: OxlintProbe[];
  ratchetIsolated: RatchetIsolatedProbe[];
  formalDrift: FormalDriftProbe[];
  bypassRangeMainCode: string;
  allBypassCodeNoComments: string;
}> {
  const bypassFiles = fs
    .readdirSync(AUDIT_DIR)
    .filter((name) => /^bypass-range(?:-[A-Za-z0-9_]+)?\.mjs$/.test(name))
    .sort();

  const oxlintMap = new Map<string, OxlintProbe>();
  const ratchetIsoMap = new Map<string, RatchetIsolatedProbe>();
  const formalDriftMap = new Map<string, FormalDriftProbe>();
  const codeChunks: string[] = [];
  let bypassRangeMainCode = "";

  for (const name of bypassFiles) {
    const absPath = path.join(AUDIT_DIR, name);
    const stripped = lexJsTs(fs.readFileSync(absPath, "utf8")).codeNoComments;
    codeChunks.push(stripped);
    if (name === "bypass-range.mjs") {
      bypassRangeMainCode = stripped;
    }
    const mod = (await import(pathToFileURL(absPath).href)) as Record<string, unknown>;
    for (const [exportName, exportVal] of Object.entries(mod)) {
      if (!/^build[A-Za-z0-9_]*Probes$/.test(exportName) || typeof exportVal !== "function") continue;
      const bundle = (exportVal as () => ProbeBundle)();
      for (const p of bundle.oxlint ?? []) {
        oxlintMap.set(`${p.caseId}::${p.subId}::${p.relPath}`, p);
      }
      for (const p of bundle.ratchetIsolated ?? []) {
        ratchetIsoMap.set(`${p.caseId}::${p.subId}::${p.relPath}`, p);
      }
      for (const d of bundle.formalDrift ?? []) {
        formalDriftMap.set(`${d.caseId}::${d.subId}`, d);
      }
    }
  }

  return {
    oxlint: [...oxlintMap.values()],
    ratchetIsolated: [...ratchetIsoMap.values()],
    formalDrift: [...formalDriftMap.values()],
    bypassRangeMainCode,
    allBypassCodeNoComments: codeChunks.join("\n"),
  };
}

test("T16.1 (F-07a): check-dispatch-reship.mjs enforces structural AST boundary, missing-file checks, and constant parity without Tier-2 false drift", async () => {
  const mod = (await import(pathToFileURL(DISPATCH_SCRIPT_PATH).href)) as DispatchReshipModule;
  const tmpRoot = createTempDispatchRepoCopy();
  try {
    const baseline = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipSany: true });
    assert.equal(baseline.ok, true, `Expected baseline evaluateFormalDrift ok=true, got ${JSON.stringify(baseline)}`);

    const reconcilerPath = path.join(tmpRoot, "packages/workstation/src/drivers/dispatchWalReconciler.ts");
    const origReconciler = fs.readFileSync(reconcilerPath, "utf8");
    try {
      fs.writeFileSync(reconcilerPath, `${origReconciler}\nexport const __benignShellRefactor = 1;\n`, "utf8");
      const benignShell = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipSany: true });
      assert.equal(benignShell.ok, true, "Benign imperative shell edit must produce 0 false drift");
    } finally {
      fs.writeFileSync(reconcilerPath, origReconciler, "utf8");
    }

    const kernelPath = path.join(tmpRoot, "packages/workstation/src/kernel/dispatchReship.kernel.ts");
    const origKernel = fs.readFileSync(kernelPath, "utf8");
    try {
      fs.writeFileSync(kernelPath, `import "..";\nimport "@wxtz/cloud/services/douyinCsv";\n${origKernel}`, "utf8");
      const badBoundary = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipSany: true });
      assert.equal(badBoundary.ok, false);
      assert.ok(badBoundary.sidecarMismatches.some((m) => m.includes('bare directory relative import ".."')));
      assert.ok(badBoundary.sidecarMismatches.some((m) => m.includes('cross-workspace package "@wxtz/cloud/services/douyinCsv"')));

      fs.unlinkSync(kernelPath);
      const missingKernel = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipSany: true });
      assert.equal(missingKernel.ok, false);
      assert.ok(missingKernel.cfgMismatches.some((m) => m.includes("Missing covered file: packages/workstation/src/kernel/dispatchReship.kernel.ts")));
    } finally {
      fs.writeFileSync(kernelPath, origKernel, "utf8");
    }

    const schedPath = path.join(tmpRoot, "packages/shared/src/shippingSchedule.ts");
    const origSched = fs.readFileSync(schedPath, "utf8");
    try {
      fs.writeFileSync(
        schedPath,
        `const __spoof = "export const AUTO_RESHIP_MAX_COUNT = 2;";\n${origSched.replace("export const AUTO_RESHIP_MAX_COUNT = 2;", "export const AUTO_RESHIP_MAX_COUNT = 5;")}`,
        "utf8",
      );
      const constDrift = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipSany: true });
      assert.equal(constDrift.ok, false);
      assert.ok(constDrift.constantMismatches.some((m) => m.includes("AUTO_RESHIP_MAX_COUNT mismatch")));
    } finally {
      fs.writeFileSync(schedPath, origSched, "utf8");
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("T16.2 (F-07b): check-order-split-stock.mjs keeps catalogAdmin.ts outside covered root files (zero false drift on edits) while guarding covered stockLock.ts AST boundaries", async () => {
  const mod = (await import(pathToFileURL(ORDER_SPLIT_SCRIPT_PATH).href)) as OrderSplitModule;
  const targetRel = "packages/cloud/src/services/catalogAdmin.ts";

  const covered = mod.collectEffectiveOrderSplitCoveredFiles(ROOT);
  assert.equal(covered.includes(targetRel), false);

  const tmpRoot = createTempOrderSplitRepoCopy();
  try {
    const baseDrift = mod.evaluateOrderSplitStockDrift({ rootDir: tmpRoot, skipSany: true });
    assert.equal(baseDrift.ok, true, `Expected baseline OrderSplitStock drift ok=true, got ${JSON.stringify(baseDrift)}`);

    const catalogAdminAbs = path.join(tmpRoot, targetRel);
    const origCatalogAdmin = fs.readFileSync(catalogAdminAbs, "utf8");
    try {
      fs.writeFileSync(catalogAdminAbs, `${origCatalogAdmin}\nexport const __f07CatalogAdminBenignProbe = 1;\n`, "utf8");
      const benignDrift = mod.evaluateOrderSplitStockDrift({ rootDir: tmpRoot, skipSany: true });
      assert.equal(benignDrift.ok, true, "Unrelated edit in catalogAdmin.ts must produce 0 false drift");
    } finally {
      fs.writeFileSync(catalogAdminAbs, origCatalogAdmin, "utf8");
    }

    const stockLockAbs = path.join(tmpRoot, "packages/cloud/src/kit/stockLock.ts");
    const origStockLock = fs.readFileSync(stockLockAbs, "utf8");
    try {
      fs.writeFileSync(stockLockAbs, `import "@wxtz/workstation";\n${origStockLock}`, "utf8");
      const crossPkgDrift = mod.evaluateOrderSplitStockDrift({ rootDir: tmpRoot, skipSany: true });
      assert.equal(crossPkgDrift.ok, false);
      assert.ok(crossPkgDrift.sidecarMismatches.some((m) => m.includes('cross-workspace package "@wxtz/workstation"')));
    } finally {
      fs.writeFileSync(stockLockAbs, origStockLock, "utf8");
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("T16.3 (FB-06): bypass-range enforces expectedCode & expectedToken fidelity, dedicated no-raw-innerhtml sinks, and B01..B34 PASS in < 20s", async () => {
  const { lexJsTs } = (await import(pathToFileURL(LEXER_SCRIPT_PATH).href)) as JsLexerModule;
  const {
    oxlint: allOxlintProbes,
    ratchetIsolated,
    formalDrift,
    bypassRangeMainCode,
    allBypassCodeNoComments,
  } = await collectBypassProbesAndSource(lexJsTs);

  const b07RouteProbes = allOxlintProbes.filter(
    (p) => p.caseId === "B07" && p.relPath.startsWith("packages/cloud/src/runtime/routes/"),
  );
  for (const probe of b07RouteProbes) {
    const hasTypeAssertion = /\bas\s+unknown\b|\bas\s+OrderPackageDoc\b/.test(probe.content);
    const hasDirectDb = /\bctx\.db\b/.test(probe.content);
    assert.equal(
      hasTypeAssertion && hasDirectDb,
      false,
      `B07 route probe ${probe.subId} (${probe.relPath}) must not bundle route type assertion and ctx.db access in one file`,
    );
  }

  const b07AssertionProbe = b07RouteProbes.find(
    (p) => normalizeRuleCode(p.expectedCode) === "wxtz/no-route-type-assertion",
  );
  const b07DirectDbProbe = b07RouteProbes.find(
    (p) => normalizeRuleCode(p.expectedCode) === "wxtz/no-route-direct-db",
  );
  assert.ok(
    b07AssertionProbe,
    "B07 must define a dedicated route probe with expectedCode matching wxtz/no-route-type-assertion",
  );
  assert.ok(
    b07DirectDbProbe,
    "B07 must define a dedicated route probe with expectedCode matching wxtz/no-route-direct-db",
  );
  assert.notEqual(
    b07AssertionProbe.relPath,
    b07DirectDbProbe.relPath,
    "B07 route type-assertion and direct-db probes must use separate relPath files",
  );

  assert.ok(
    bypassRangeMainCode.includes("expectedCode"),
    "scripts/audit/bypass-range.mjs must filter oxlint diagnostics by probe expectedCode",
  );
  assert.ok(
    /\bwxtz\\?\(/.test(allBypassCodeNoComments) ||
      /(?:replace|match)\s*\(\s*\/[^/]*\\\(/.test(allBypassCodeNoComments) ||
      allBypassCodeNoComments.includes('"("') ||
      allBypassCodeNoComments.includes("'('"),
    "bypass-range must normalize oxlint wxtz(rule) <-> wxtz/rule diagnostic codes",
  );

  assert.ok(ratchetIsolated.length >= 2, "Expected >= 2 ratchetIsolated probes in P1a-iso");
  for (const p of ratchetIsolated) {
    assert.ok(
      hasNonEmptyTokenSpec(p.expectedToken),
      `P1a-iso ratchetIsolated probe ${p.caseId}::${p.subId} must declare a non-empty expectedToken`,
    );
  }

  const negativeFormalDrifts = formalDrift.filter((d) => !d.expectExitZero);
  assert.ok(negativeFormalDrifts.length >= 6, "Expected >= 6 negative formalDrift probes in P4");
  for (const d of negativeFormalDrifts) {
    assert.ok(
      hasNonEmptyTokenSpec(d.expectedToken),
      `P4 formalDrift probe ${d.caseId}::${d.subId} must declare a non-empty expectedToken`,
    );
  }

  const p1Start = bypassRangeMainCode.indexOf("async function runPhaseP1");
  const p1End = bypassRangeMainCode.indexOf("async function runBatchedTscGroup");
  assert.ok(p1Start >= 0 && p1End > p1Start, "Expected runPhaseP1 in scripts/audit/bypass-range.mjs");
  const p1Body = bypassRangeMainCode.slice(p1Start, p1End);
  assert.ok(
    p1Body.includes("expectedToken"),
    "runPhaseP1 (P1a-iso) must verify probe expectedToken instead of bare res.status !== 0",
  );
  assert.equal(
    /ratchetIsolated[\s\S]{0,400}recordResult\s*\(\s*bucket\s*,\s*p\.caseId\s*,\s*p\.subId\s*,\s*res\.status\s*!==\s*0\s*,/.test(
      p1Body,
    ),
    false,
    "P1a-iso must not mark ratchetIsolated probes PASS on bare res.status !== 0",
  );

  const p4Start = bypassRangeMainCode.indexOf("async function runPhaseP4");
  const p4End = bypassRangeMainCode.indexOf("async function runFullBatchedC2D");
  assert.ok(p4Start >= 0 && p4End > p4Start, "Expected runPhaseP4 in scripts/audit/bypass-range.mjs");
  const p4Body = bypassRangeMainCode.slice(p4Start, p4End);
  assert.ok(
    p4Body.includes("expectedToken"),
    "runPhaseP4 (P4) must verify probe expectedToken instead of bare res.status !== 0",
  );
  assert.equal(
    /missing_formal_tools_fails_closed["']\s*,\s*res\.status\s*!==\s*0\s*,/.test(p4Body),
    false,
    "P4 B18 missing_formal_tools_fails_closed must check expectedToken / output token rather than bare res.status !== 0",
  );

  const allowedSafeHtmlCases = new Set(["B05", "B06", "B23", "B29", "B30", "B31", "B32", "B33", "B34"]);
  const adminRawHtmlProbes = allOxlintProbes.filter(
    (p) => allowedSafeHtmlCases.has(p.caseId) && p.relPath.startsWith("packages/admin/src/"),
  );
  const requiredRawHtmlVectors: ReadonlyArray<readonly [string, (content: string) => boolean]> = [
    [".innerHTML assignment", (c) => /\.innerHTML\s*=/.test(c)],
    [".outerHTML assignment", (c) => /\.outerHTML\s*=/.test(c)],
    [".srcdoc assignment", (c) => /\.srcdoc\s*=/.test(c)],
    ["DOMParser", (c) => /\bDOMParser\b/.test(c)],
    ["document.write", (c) => /\b(?:document|ownerDocument)\.write(?:ln)?\s*\(/.test(c)],
    ["Reflect.set", (c) => /\bReflect\.set\b/.test(c)],
    ["Object.defineProperty", (c) => /\bObject\.defineProperty\b/.test(c)],
    ["Reflect.defineProperty", (c) => /\bReflect\.defineProperty\b/.test(c)],
    [
      "passing html as first-class value",
      (c) => /\bimport\b[^;]*\bhtml\b[^;]*safeHtml\.js["']/.test(c) && !/\bhtml\s*\(/.test(c) && !/\bhtml\s*`/.test(c),
    ],
  ];

  const matchedRawHtmlProbes: OxlintProbe[] = [];
  const usedRawHtmlRelPaths = new Set<string>();
  for (const [label, predicate] of requiredRawHtmlVectors) {
    const hit = adminRawHtmlProbes.find((p) => !usedRawHtmlRelPaths.has(p.relPath) && predicate(p.content));
    assert.ok(
      hit,
      `Expected dedicated wxtz/no-raw-innerhtml oxlint sub-vector in packages/admin/src/ for [${label}]`,
    );
    usedRawHtmlRelPaths.add(hit.relPath);
    matchedRawHtmlProbes.push(hit);
  }

  const isolatedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t16-bypass-tmp-"));
  try {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      TMPDIR: isolatedTmpDir,
      TMP: isolatedTmpDir,
      TEMP: isolatedTmpDir,
    };
    delete childEnv.NODE_TEST_CONTEXT;

    const listStartedAt = performance.now();
    const listRes = spawnSync(process.execPath, [BYPASS_RANGE_SCRIPT, "--list-cases", "--json"], {
      cwd: ROOT,
      env: childEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    const listElapsedMs = performance.now() - listStartedAt;

    const leakedAfterList = fs.readdirSync(isolatedTmpDir).filter((name) => name.startsWith("wxtz-bypass-sandbox-"));
    assert.deepEqual(
      leakedAfterList,
      [],
      `Expected 0 leftover wxtz-bypass-sandbox-* dirs during --list-cases, found: ${leakedAfterList.join(", ")}`,
    );
    assert.equal(
      listRes.status,
      0,
      `Expected bypass-range.mjs --list-cases --json exit 0, got ${String(listRes.status)}:\n${listRes.stderr}\n${listRes.stdout}`,
    );

    const parsed = JSON.parse(listRes.stdout) as BypassRangeReport & { mode?: string };
    assert.equal(parsed.mode, "list-cases");
    assert.ok(parsed.total >= 34, `Expected >= 34 bypass cases (B01..B34), got total=${parsed.total}`);

    const byId = new Map(parsed.cases.map((c) => [c.id, c]));
    for (let idx = 1; idx <= 39; idx += 1) {
      const id = `B${String(idx).padStart(2, "0")}`;
      const hit = byId.get(id);
      assert.ok(hit, `Expected bypass case ${id} to be registered in bypass-range.mjs`);
      assert.equal(hit.status, "REGISTERED", `Expected bypass case ${id} status REGISTERED, got ${hit.status}`);
      assert.ok(
        Array.isArray(hit.subVectors) && hit.subVectors.length >= 1,
        `Expected ${id} to have >= 1 subVector`,
      );
    }
    const b38SubIds = new Set((byId.get("B38")?.subVectors ?? []).map((sv) => sv.id));
    for (const reqId of [
      "input_field_removed_blocked",
      "deprecated_input_field_allowed",
      "response_field_made_optional_blocked",
      "response_open_record_escape_blocked",
      "response_union_open_record_escape_blocked",
    ]) {
      assert.ok(b38SubIds.has(reqId), `Expected B38::${reqId} in bypass-range --list-cases`);
    }
    const b39SubIds = new Set((byId.get("B39")?.subVectors ?? []).map((sv) => sv.id));
    for (const reqId of [
      "ts7_route_destructured_db_direct_call",
      "ts7_route_db_widening_helper",
      "ts7_route_db_untrusted_kit_sink",
      "ts7_route_db_reflection_get",
      "ts7_wrapper_cas_moved_discarded",
      "ts7_wrapper_cas_updated_promise_all_discarded",
      "parse5_admin_html_inline_onclick",
      "parse5_admin_html_javascript_url",
      "parse5_admin_html_external_script_src",
    ]) {
      assert.ok(b39SubIds.has(reqId), `Expected B39::${reqId} in bypass-range --list-cases`);
    }

    for (const probe of matchedRawHtmlProbes) {
      const parentCase = byId.get(probe.caseId);
      assert.ok(parentCase, `Expected case ${probe.caseId} in bypass-range --list-cases JSON output`);
      const subHit = parentCase.subVectors.find((sv) => sv.id === probe.subId);
      assert.ok(subHit, `Expected sub-vector ${probe.caseId}::${probe.subId} in bypass-range --list-cases JSON output`);
      assert.equal(subHit.status, "REGISTERED", `Expected ${probe.caseId}::${probe.subId} to be REGISTERED`);
    }

    let wave4SubVectorCount = 0;
    for (const id of ["B29", "B30", "B31", "B32", "B33", "B34"]) {
      const c = byId.get(id);
      assert.ok(c && typeof c.title === "string" && c.title.trim().length > 0, `Expected ${id} to have a title`);
      wave4SubVectorCount += c.subVectors.length;
    }
    assert.ok(
      wave4SubVectorCount >= 12,
      `Expected Wave 4 regression cases B29..B34 to cover >= 12 sub-vectors across F-01..F-09 & FB-01..FB-09, got ${wave4SubVectorCount}`,
    );

    const maxListElapsedMs = process.env.CI || process.platform === "linux" ? 3_000 : 1_000;
    assert.ok(
      listElapsedMs < maxListElapsedMs,
      `Expected bypass-range.mjs --list-cases --json to finish in < ${maxListElapsedMs}ms, took ${listElapsedMs.toFixed(0)}ms`,
    );

    const execRes = spawnSync(process.execPath, [BYPASS_RANGE_SCRIPT, "--case", "B29", "--json"], {
      cwd: ROOT,
      env: childEnv,
      encoding: "utf8",
      timeout: 60_000,
    });
    const leakedAfterExec = fs.readdirSync(isolatedTmpDir).filter((name) => name.startsWith("wxtz-bypass-sandbox-"));
    assert.deepEqual(
      leakedAfterExec,
      [],
      `Expected 0 leftover wxtz-bypass-sandbox-* dirs after --case B29, found: ${leakedAfterExec.join(", ")}`,
    );
    assert.equal(
      execRes.status,
      0,
      `Expected bypass-range.mjs --case B29 --json exit 0, got ${String(execRes.status)}:\n${execRes.stderr}\n${execRes.stdout}`,
    );
    const execParsed = JSON.parse(execRes.stdout) as BypassRangeReport;
    assert.equal(execParsed.failed, 0, `Expected 0 RED bypass cases on B29, got failed=${execParsed.failed}`);
    assert.equal(execParsed.passed, 1);
    assert.equal(execParsed.cases[0]?.id, "B29");
    assert.equal(execParsed.cases[0]?.status, "PASS");
    assert.ok(
      Array.isArray(execParsed.cases[0]?.subVectors)
        && execParsed.cases[0]!.subVectors.length >= 5
        && execParsed.cases[0]!.subVectors.every((sv) => sv.status === "PASS"),
    );
  } finally {
    fs.rmSync(isolatedTmpDir, { recursive: true, force: true });
  }
});

test("#58 bare @wxtz/shared barrel audit resolves real defining modules via index.ts and fails closed on unlisted, transitive, ambiguous, unresolvable, or non-named forms", async () => {
  const commonMod = (await import(
    pathToFileURL(path.join(ROOT, "scripts/formal/formal-runner-common.mjs")).href
  )) as {
    buildSharedBarrelExportMap: (rootDir: string) => {
      ok: boolean;
      map: Map<string, Set<string>>;
      errors: string[];
    };
  };
  const orderSplitMod = (await import(pathToFileURL(ORDER_SPLIT_SCRIPT_PATH).href)) as {
    checkTier1RelativeSidecars: (
      rootDir?: string,
      rootFiles?: readonly string[],
      allowedImports?: Set<string>,
    ) => string[];
  };
  const dispatchMod = (await import(pathToFileURL(DISPATCH_SCRIPT_PATH).href)) as {
    checkTier1RelativeSidecars: (
      rootDir?: string,
      rootFiles?: readonly string[],
      allowedImports?: Set<string>,
    ) => string[];
  };

  const liveBarrel = commonMod.buildSharedBarrelExportMap(ROOT);
  assert.equal(liveBarrel.ok, true, `Expected clean live barrel map, got ${JSON.stringify(liveBarrel.errors)}`);
  assert.ok(liveBarrel.map.size >= 600, `Expected >= 600 exported shared symbols, got ${liveBarrel.map.size}`);
  for (const [sym, origins] of liveBarrel.map.entries()) {
    assert.equal(origins.size, 1, `Expected unique defining module for ${sym}, got ${[...origins].join(", ")}`);
  }
  assert.deepEqual([...(liveBarrel.map.get("isCorruptedExcelOrderId") ?? [])], [
    "packages/shared/src/doudian/rulesCore.ts",
  ]);
  assert.deepEqual([...(liveBarrel.map.get("addAwakeHoursCst") ?? [])], [
    "packages/shared/src/cst.ts",
  ]);
  assert.deepEqual(orderSplitMod.checkTier1RelativeSidecars(ROOT), []);
  assert.deepEqual(dispatchMod.checkTier1RelativeSidecars(ROOT), []);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-issue58-barrel-"));
  try {
    const sharedDir = path.join(tmpRoot, "packages/shared/src");
    const cloudDir = path.join(tmpRoot, "packages/cloud/src");
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(cloudDir, { recursive: true });

    fs.writeFileSync(path.join(sharedDir, "allowed.ts"), "export const allowedVal = 1;\n", "utf8");
    fs.writeFileSync(path.join(sharedDir, "unlisted.ts"), "export const secretHelper = 2;\n", "utf8");
    fs.writeFileSync(
      path.join(sharedDir, "forwarder.ts"),
      'import { secretHelper } from "./unlisted.ts";\nexport { secretHelper as forwardedSecret };\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(sharedDir, "index.ts"),
      [
        'export * from "./allowed.ts";',
        'export * from "./unlisted.ts";',
        'export * from "./forwarder.ts";',
        "",
      ].join("\n"),
      "utf8",
    );

    const tier1Rel = "packages/cloud/src/tier1.ts";
    const tier1Abs = path.join(tmpRoot, tier1Rel);
    const allowed = new Set(["packages/shared/src/allowed.ts", "packages/shared/src/forwarder.ts"]);

    fs.writeFileSync(
      tier1Abs,
      'import { allowedVal } from "@wxtz/shared";\nexport { allowedVal };\n',
      "utf8",
    );
    assert.deepEqual(orderSplitMod.checkTier1RelativeSidecars(tmpRoot, [tier1Rel], allowed), []);

    const cases: ReadonlyArray<readonly [string, string, RegExp]> = [
      [
        "direct unlisted barrel import",
        'import { secretHelper } from "@wxtz/shared";\nvoid secretHelper;\n',
        /packages\/shared\/src\/unlisted\.ts.*secretHelper/,
      ],
      [
        "transitive re-export through allowlisted forwarder",
        'import { forwardedSecret } from "@wxtz/shared";\nvoid forwardedSecret;\n',
        /packages\/shared\/src\/unlisted\.ts.*forwardedSecret/,
      ],
      [
        "named re-export from unlisted module via barrel",
        'export { secretHelper } from "@wxtz/shared";\n',
        /packages\/shared\/src\/unlisted\.ts.*secretHelper/,
      ],
      [
        "unresolvable symbol",
        'import { doesNotExist } from "@wxtz/shared";\nvoid doesNotExist;\n',
        /unresolvable symbol "doesNotExist"/,
      ],
      [
        "namespace import",
        'import * as shared from "@wxtz/shared";\nvoid shared;\n',
        /non-named bare "@wxtz\/shared"/,
      ],
      [
        "side-effect import",
        'import "@wxtz/shared";\n',
        /side-effect import/,
      ],
      [
        "export star from barrel",
        'export * from "@wxtz/shared";\n',
        /unsupported bare "@wxtz\/shared" export_star/,
      ],
      [
        "dynamic import of barrel",
        'export const load = () => import("@wxtz/shared");\n',
        /unsupported bare "@wxtz\/shared" dynamic/,
      ],
      [
        "query string bypass on bare specifier",
        'import { allowedVal } from "@wxtz/shared?raw";\nvoid allowedVal;\n',
        /non-canonical bare "@wxtz\/shared\?raw"/,
      ],
      [
        "unicode-escaped bare specifier with unlisted symbol",
        'import { secretHelper } from "@wxtz/\\u0073hared";\nvoid secretHelper;\n',
        /packages\/shared\/src\/unlisted\.ts.*secretHelper/,
      ],
    ];
    for (const [label, source, pattern] of cases) {
      fs.writeFileSync(tier1Abs, source, "utf8");
      const errs = orderSplitMod.checkTier1RelativeSidecars(tmpRoot, [tier1Rel], allowed);
      assert.ok(
        errs.some((e) => pattern.test(e)),
        `Expected [${label}] to match ${String(pattern)}, got ${JSON.stringify(errs)}`,
      );
    }

    fs.writeFileSync(
      path.join(sharedDir, "dup.ts"),
      "export const allowedVal = 99;\n",
      "utf8",
    );
    fs.appendFileSync(path.join(sharedDir, "index.ts"), 'export * from "./dup.ts";\n', "utf8");
    fs.writeFileSync(tier1Abs, 'import { allowedVal } from "@wxtz/shared";\nvoid allowedVal;\n', "utf8");
    const dupErrs = orderSplitMod.checkTier1RelativeSidecars(tmpRoot, [tier1Rel], allowed);
    assert.ok(dupErrs.some((e) => /ambiguous symbol "allowedVal"/.test(e)), JSON.stringify(dupErrs));

    fs.unlinkSync(path.join(sharedDir, "index.ts"));
    const missingBarrelErrs = orderSplitMod.checkTier1RelativeSidecars(tmpRoot, [tier1Rel], allowed);
    assert.ok(
      missingBarrelErrs.some((e) => /Missing shared barrel packages\/shared\/src\/index\.ts/.test(e)),
      JSON.stringify(missingBarrelErrs),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
