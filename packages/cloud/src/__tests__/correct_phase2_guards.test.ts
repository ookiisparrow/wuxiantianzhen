import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import fc from "fast-check";
import { RuleTester } from "oxlint/plugins-dev";
import { assertNoUndeclaredBareImports } from "../../../../scripts/build-cloud.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

type WeaverUxGuardModule = {
  FORBIDDEN_WEAVER_COPY: ReadonlyArray<{ term: string; replace: string }>;
  findWeaverCopyLeaks: (text: string) => ReadonlyArray<{ term: string; replace: string }>;
  findWeaverLogicContradictions: (text: string) => ReadonlyArray<{ id: string; match: string; message: string }>;
  checkWeaverUxStaticSource: (src: string) => string[];
};

type FormalParityInputs = {
  formalDirSlugs: ReadonlyArray<string>;
  checkScriptSlugs: ReadonlyArray<string>;
  packageFormalScriptSlugs: ReadonlyArray<string>;
  packageDriftCheckSlugs: ReadonlyArray<string>;
  verifyWorkflowFormalSlugs: ReadonlyArray<string>;
  nightlyWorkflowFormalSlugs: ReadonlyArray<string>;
  agentsTableFormalSlugs: ReadonlyArray<string>;
  bypassRangeFormalSlugs: ReadonlyArray<string>;
};

async function loadWeaverUxGuard(): Promise<WeaverUxGuardModule> {
  const url = pathToFileURL(path.join(ROOT, ".agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs")).href;
  return (await import(url)) as WeaverUxGuardModule;
}

function walkMarkdownFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMarkdownFiles(full));
    else if (entry.name.toLowerCase().endsWith(".md")) out.push(full);
  }
  return out;
}

function extractRegexSlugs(text: string, pattern: RegExp): string[] {
  const slugs = new Set<string>();
  for (const match of text.matchAll(pattern)) {
    const slug = match[1];
    if (slug) slugs.add(slug);
  }
  return [...slugs].sort();
}

function extractVerifyFormalJobSection(workflowYaml: string): string {
  const start = workflowYaml.search(/^ {2}formal:\s*$/m);
  if (start < 0) return "";
  const rest = workflowYaml.slice(start + 1);
  const nextJobOffset = rest.search(/\n {2}[a-zA-Z0-9_-]+:\s*\n/);
  return nextJobOffset < 0 ? workflowYaml.slice(start) : workflowYaml.slice(start, start + 1 + nextJobOffset);
}

function extractAgentsSection5(agentsMd: string): string {
  const start = agentsMd.search(/^## 5\./m);
  if (start < 0) return "";
  const rest = agentsMd.slice(start + 1);
  const nextHeadingOffset = rest.search(/\n## /);
  return nextHeadingOffset < 0 ? agentsMd.slice(start) : agentsMd.slice(start, start + 1 + nextHeadingOffset);
}

const BYPASS_WHICH_TO_FORMAL_SLUG: Record<string, string> = {
  dispatch: "dispatch-reship",
  "dispatch-reship": "dispatch-reship",
  "order-split": "order-split-stock",
  "order-split-stock": "order-split-stock",
  "payout-settlement": "payout-settlement",
  "cron-lease-watchdog": "cron-lease-watchdog",
  "webhook-out-of-order": "webhook-out-of-order",
  "blind-qc-sla": "blind-qc-sla",
};

async function collectBypassRangeFormalSlugs(rootDir: string): Promise<string[]> {
  const auditDir = path.join(rootDir, "scripts/audit");
  if (!fs.existsSync(auditDir)) return [];
  const files = fs
    .readdirSync(auditDir)
    .filter((name) => /^bypass-range(?:-[A-Za-z0-9_]+)?\.mjs$/.test(name))
    .sort();
  const slugs = new Set<string>();
  for (const name of files) {
    const mod = (await import(pathToFileURL(path.join(auditDir, name)).href)) as Record<string, unknown>;
    for (const [exportName, exportVal] of Object.entries(mod)) {
      if (!/^build[A-Za-z0-9_]*Probes$/.test(exportName) || typeof exportVal !== "function") continue;
      const bundle = (exportVal as () => { formalDrift?: Array<{ which?: string; expectExitZero?: boolean }> })();
      for (const probe of bundle.formalDrift ?? []) {
        if (probe.expectExitZero) continue;
        const raw = String(probe.which ?? "").trim();
        if (!raw) continue;
        slugs.add(BYPASS_WHICH_TO_FORMAL_SLUG[raw] ?? raw);
      }
    }
  }
  return [...slugs].sort();
}

async function collectFormalParityInputs(rootDir: string): Promise<FormalParityInputs> {
  const formalRoot = path.join(rootDir, "formal");
  const formalDirSlugs = fs.existsSync(formalRoot)
    ? fs
        .readdirSync(formalRoot, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() &&
            fs.readdirSync(path.join(formalRoot, entry.name)).some((name) => name.endsWith(".tla")),
        )
        .map((entry) => entry.name)
        .sort()
    : [];

  const scriptsFormalRoot = path.join(rootDir, "scripts/formal");
  const checkScriptSlugs = fs.existsSync(scriptsFormalRoot)
    ? fs
        .readdirSync(scriptsFormalRoot)
        .map((name) => /^check-([a-z0-9-]+)\.mjs$/.exec(name)?.[1] ?? "")
        .filter(Boolean)
        .sort()
    : [];

  const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const pkgScripts = pkgJson.scripts ?? {};
  const packageFormalScriptSlugs = Object.keys(pkgScripts)
    .map((key) => /^formal:([a-z0-9-]+)$/.exec(key)?.[1] ?? "")
    .filter(Boolean)
    .sort();
  const packageDriftCheckSlugs = extractRegexSlugs(
    pkgScripts["check:formal-drift"] ?? "",
    /scripts\/formal\/check-([a-z0-9-]+)\.mjs\s+--drift-only/g,
  );

  const verifyYaml = fs.readFileSync(path.join(rootDir, ".github/workflows/verify.yml"), "utf8");
  const verifyWorkflowFormalSlugs = extractRegexSlugs(
    extractVerifyFormalJobSection(verifyYaml),
    /\bnpm run formal:([a-z0-9-]+)/g,
  );
  const nightlyYamlPath = path.join(rootDir, ".github/workflows/nightly-deep.yml");
  const nightlyWorkflowFormalSlugs = fs.existsSync(nightlyYamlPath)
    ? extractRegexSlugs(fs.readFileSync(nightlyYamlPath, "utf8"), /\bnpm run formal:([a-z0-9-]+)/g)
    : [];

  const agentsMd = fs.readFileSync(path.join(rootDir, "AGENTS.md"), "utf8");
  const agentsTableFormalSlugs = extractRegexSlugs(
    extractAgentsSection5(agentsMd),
    /\bnpm run formal:([a-z0-9-]+)/g,
  );
  const bypassRangeFormalSlugs = await collectBypassRangeFormalSlugs(rootDir);

  return {
    formalDirSlugs,
    checkScriptSlugs,
    packageFormalScriptSlugs,
    packageDriftCheckSlugs,
    verifyWorkflowFormalSlugs,
    nightlyWorkflowFormalSlugs,
    agentsTableFormalSlugs,
    bypassRangeFormalSlugs,
  };
}

function checkFormalRegistrationParity(inputs: FormalParityInputs): string[] {
  const sources: ReadonlyArray<{ label: string; slugs: ReadonlyArray<string> }> = [
    { label: "formal/<slug>/*.tla", slugs: inputs.formalDirSlugs },
    { label: "scripts/formal/check-<slug>.mjs", slugs: inputs.checkScriptSlugs },
    { label: "package.json (scripts.formal:<slug>)", slugs: inputs.packageFormalScriptSlugs },
    { label: "package.json (scripts[\"check:formal-drift\"])", slugs: inputs.packageDriftCheckSlugs },
    { label: ".github/workflows/verify.yml (jobs.formal)", slugs: inputs.verifyWorkflowFormalSlugs },
    { label: ".github/workflows/nightly-deep.yml", slugs: inputs.nightlyWorkflowFormalSlugs },
    { label: "AGENTS.md (§5 table)", slugs: inputs.agentsTableFormalSlugs },
    { label: "scripts/audit/bypass-range-*.mjs (formalDrift)", slugs: inputs.bypassRangeFormalSlugs },
  ];
  const universe = new Set<string>();
  for (const source of sources) {
    for (const slug of source.slugs) universe.add(slug);
  }
  const expected = [...universe].sort();
  if (expected.length === 0) {
    return ["formal/<slug>/*.tla: expected at least one TLA+ model directory"];
  }
  const violations: string[] = [];
  for (const source of sources) {
    const actual = new Set(source.slugs);
    const missing = expected.filter((slug) => !actual.has(slug));
    if (missing.length > 0) {
      violations.push(`${source.label}: missing formal model registration(s): ${missing.join(", ")}`);
    }
  }
  return violations;
}

function findBareTcbDeployCommands(relPath: string, markdown: string): string[] {
  const violations: string[] = [];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!/\btcb\s+(?:hosting|fn|framework)\s+deploy\b/i.test(line)) continue;
    if (/(?:禁止|禁裸|严禁|拦截|\bdeny\b)/i.test(line)) continue;
    violations.push(`${relPath}:${i + 1}: bare tcb deploy command is forbidden in agent docs: ${line.trim()}`);
  }
  return violations;
}

test("Weaver UX guard blocks cancelled ID/paper-note synonyms and unbound-card direct-payout contradictions", async () => {
  const guard = await loadWeaverUxGuard();
  const bannedSynonyms = [
    "不用拍身份证",
    "无需拍身份证",
    "无须拍身份证",
    "不需要拍身份证",
    "不用写纸条",
    "不需要写纸条",
  ];
  for (const phrase of bannedSynonyms) {
    const leaks = guard.findWeaverCopyLeaks(`<p>${phrase}</p>`);
    assert.equal(
      leaks.some((item) => item.term === phrase),
      true,
      `Expected findWeaverCopyLeaks to reject ${phrase}`,
    );
    const staticFailures = guard.checkWeaverUxStaticSource(`<div>${phrase}</div>`);
    assert.equal(
      staticFailures.some((msg) => msg.includes("STATIC_WEAVER_COPY_LEAK") && msg.includes(phrase)),
      true,
      `Expected checkWeaverUxStaticSource to reject ${phrase}`,
    );
  }

  const contradictions = [
    "未绑卡时将打款到卡",
    "未绑卡时将直接打款到银行卡",
    "没绑卡也能打到银行卡",
    "没绑卡也能转到银行卡",
    "尚未绑卡会直接汇入银行卡",
    "未绑卡会自动打到卡",
  ];
  for (const phrase of contradictions) {
    const hits = guard.findWeaverLogicContradictions(phrase);
    assert.ok(hits.length > 0, `Expected findWeaverLogicContradictions to catch: ${phrase}`);
    const staticFailures = guard.checkWeaverUxStaticSource(`<p>${phrase}</p>`);
    assert.equal(
      staticFailures.some((msg) => msg.includes("STATIC_WEAVER_LOGIC_CONTRADICTION")),
      true,
      `Expected checkWeaverUxStaticSource to catch contradiction: ${phrase}`,
    );
  }

  const validPhrases = [
    "未绑卡时先记在待领工钱，绑卡后再打款",
    "未绑卡时先记在待领工钱，绑卡后再打款到卡",
    "没绑卡不会打到银行卡",
    "没绑卡没法打款到银行卡",
    "未绑卡没办法转到银行卡",
    "未绑卡无法自动打到卡",
    "绑卡后再打款到卡",
    "先报名接单，收到毛线再钩",
  ];
  for (const phrase of validPhrases) {
    assert.deepEqual(guard.findWeaverLogicContradictions(phrase), [], `Unexpected contradiction for: ${phrase}`);
    assert.deepEqual(guard.findWeaverCopyLeaks(phrase), [], `Unexpected copy leak for: ${phrase}`);
  }
});

test("Formal TLA+ 6-way registration parity guard passes on live repo and fails loudly on synthetic mismatch", async () => {
  const inputs = await collectFormalParityInputs(ROOT);
  assert.ok(inputs.formalDirSlugs.length >= 6, `Expected >=6 formal models, got ${inputs.formalDirSlugs.length}`);
  assert.deepEqual(checkFormalRegistrationParity(inputs), []);

  const mismatch = checkFormalRegistrationParity({
    formalDirSlugs: ["alpha-model", "beta-model"],
    checkScriptSlugs: ["alpha-model"],
    packageFormalScriptSlugs: ["alpha-model"],
    packageDriftCheckSlugs: ["alpha-model"],
    verifyWorkflowFormalSlugs: ["alpha-model"],
    nightlyWorkflowFormalSlugs: ["alpha-model"],
    agentsTableFormalSlugs: ["alpha-model"],
    bypassRangeFormalSlugs: ["alpha-model"],
  });
  assert.equal(mismatch.length, 7);
  assert.ok(mismatch.some((msg) => msg.includes("scripts/formal/check-<slug>.mjs") && msg.includes("beta-model")));
  assert.ok(mismatch.some((msg) => msg.includes("package.json (scripts.formal:<slug>)") && msg.includes("beta-model")));
  assert.ok(
    mismatch.some((msg) => msg.includes('package.json (scripts["check:formal-drift"])') && msg.includes("beta-model")),
  );
  assert.ok(mismatch.some((msg) => msg.includes(".github/workflows/verify.yml (jobs.formal)") && msg.includes("beta-model")));
  assert.ok(mismatch.some((msg) => msg.includes(".github/workflows/nightly-deep.yml") && msg.includes("beta-model")));
  assert.ok(mismatch.some((msg) => msg.includes("AGENTS.md (§5 table)") && msg.includes("beta-model")));
  assert.ok(mismatch.some((msg) => msg.includes("scripts/audit/bypass-range-*.mjs (formalDrift)") && msg.includes("beta-model")));
});

test("Agent docs forbid recommended bare tcb deploy commands while allowing explicit prohibitions", () => {
  const docPaths = [
    path.join(ROOT, "AGENTS.md"),
    path.join(ROOT, "CLAUDE.md"),
    path.join(ROOT, ".github/REVIEW_POLICY.md"),
    ...walkMarkdownFiles(path.join(ROOT, ".agents")),
  ].filter((p) => fs.existsSync(p));
  assert.ok(docPaths.length >= 5, "Expected AGENTS.md and .agents markdown docs");

  const violations: string[] = [];
  for (const absPath of docPaths) {
    const relPath = path.relative(ROOT, absPath);
    const content = fs.readFileSync(absPath, "utf8");
    violations.push(...findBareTcbDeployCommands(relPath, content));
  }
  assert.deepEqual(violations, [], violations.join("\n"));

  const phase1SkillSample = [
    "禁止直接执行 tcb fn deploy wxtz-api",
    "pre-commit-verify-guard 拦截 tcb hosting deploy packages/admin/dist",
    "deny tcb framework deploy",
    "tcb hosting deploy packages/admin/dist admin -e cloud1-d8g0zdtwsc86f0ed8",
    "tcb fn deploy wxtz-api -e cloud1-d8g0zdtwsc86f0ed8",
  ].join("\n");
  const sampleHits = findBareTcbDeployCommands(".agents/skills/release-wxtz/SKILL.md", phase1SkillSample);
  assert.equal(sampleHits.length, 2, `Expected 2 violations, got: ${sampleHits.join("\n")}`);
  assert.match(sampleHits[0] ?? "", /:4:.*tcb hosting deploy/);
  assert.match(sampleHits[1] ?? "", /:5:.*tcb fn deploy/);
});

function checkVerifyWorkflowStackedPrTrigger(workflowYaml: string): string[] {
  const lines = workflowYaml.split(/\r?\n/);
  const onIdx = lines.findIndex((line) => /^on:\s*$/.test(line));
  if (onIdx < 0) return [".github/workflows/verify.yml missing top-level on: block"];
  const onLines: string[] = [];
  for (let i = onIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("#")) break;
    onLines.push(line);
  }
  const prIdx = onLines.findIndex((line) => /^ {2}pull_request:\s*(?:#.*)?$/.test(line));
  if (prIdx < 0) {
    return [".github/workflows/verify.yml on: block must declare pull_request: so stacked PRs trigger CI"];
  }
  const errors: string[] = [];
  for (let i = prIdx + 1; i < onLines.length; i += 1) {
    const line = onLines[i] ?? "";
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (/^ {2}[a-zA-Z0-9_-]+:/.test(line)) break;
    if (/^ {4}branches(?:-ignore)?:\s*/.test(line)) {
      errors.push(
        `.github/workflows/verify.yml pull_request must not declare "${line.trim()}" (excludes stacked PRs whose base is not main)`,
      );
    }
  }
  const pushIdx = onLines.findIndex((line) => /^ {2}push:\s*(?:#.*)?$/.test(line));
  if (pushIdx < 0) {
    errors.push(".github/workflows/verify.yml on: block must retain push: branches: [main]");
  }
  return errors;
}

test("Verify workflow triggers CI on stacked PRs without pull_request branch filters", () => {
  const liveYaml = fs.readFileSync(path.join(ROOT, ".github/workflows/verify.yml"), "utf8");
  assert.deepEqual(checkVerifyWorkflowStackedPrTrigger(liveYaml), []);

  const historicalBrokenYaml = [
    "name: Verify",
    "on:",
    "  push:",
    "    branches:",
    "      - main",
    "  pull_request:",
    "    branches:",
    "      - main",
    "  workflow_dispatch:",
  ].join("\n");
  const hits = checkVerifyWorkflowStackedPrTrigger(historicalBrokenYaml);
  assert.equal(hits.length, 1);
  assert.match(hits[0] ?? "", /\.github\/workflows\/verify\.yml.*branches:/);
});

function checkBuildCloudOracleArchitecture(src: string): string[] {
  const violations: string[] = [];
  if (!/\besbuild\.buildSync\s*\(/.test(src)) {
    violations.push("scripts/build-cloud.mjs must bundle via esbuild.buildSync");
  }
  for (const req of [
    "bundle: true",
    "minify: true",
    "splitting: true",
    'format: "esm"',
    'target: "node20.19"',
    "metafile: true",
    "assertNoBlacklistedBundleInputs(",
    "assertNoUndeclaredBareImports(",
  ]) {
    if (!src.includes(req)) {
      violations.push(`scripts/build-cloud.mjs missing required esbuild/guard setting: ${req}`);
    }
  }
  return violations;
}

test("build-cloud uses esbuild bundler with splitting, minification, metafile blacklist, and undeclared bare import checks", () => {
  const liveSrc = fs.readFileSync(path.join(ROOT, "scripts/build-cloud.mjs"), "utf8");
  assert.deepEqual(checkBuildCloudOracleArchitecture(liveSrc), []);
  assert.equal(checkBuildCloudOracleArchitecture("function noop() {}").length, 9);
});

function checkModuleSpecifierScannerSsot(files: ReadonlyArray<{ relPath: string; content: string }>): string[] {
  const violations: string[] = [];
  for (const { relPath, content } of files) {
    if (!/\bscanJsTsModuleSpecifiers\b/.test(content)) {
      violations.push(
        `${relPath}: must use scanJsTsModuleSpecifiers from scripts/audit/js-lexer.mjs as the single module specifier scanner`,
      );
    }
    if (/out\s*\+=\s*codeNoComments\s*\[\s*i\s*\+\s*1\s*\]/.test(content)) {
      violations.push(
        `${relPath}: hand-rolled escape concatenation (out += codeNoComments[i + 1]) corrupts \\uXXXX escapes; use scanJsTsModuleSpecifiers from scripts/audit/js-lexer.mjs`,
      );
    }
    if (content.includes("[^.\\w$]")) {
      violations.push(
        `${relPath}: regex negative class [^.\\w$] before import/require misses spread ...import(...); use scanJsTsModuleSpecifiers from scripts/audit/js-lexer.mjs`,
      );
    }
    for (const banned of [
      "RELATIVE_IMPORT_RE",
      "staticImportRe",
      "dynamicImportRe",
      "(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*",
      '.replace(/(from\\s+["\'])',
      '.replace(/(import\\s*\\(',
    ]) {
      if (content.includes(banned)) {
        violations.push(
          `${relPath}: ad-hoc import regex "${banned}" is forbidden; use scanJsTsModuleSpecifiers from scripts/audit/js-lexer.mjs instead`,
        );
      }
    }
  }
  return violations;
}

test("All build, smoke, lint, formal-drift, and cycle-guard scanners share scanJsTsModuleSpecifiers SSOT and ban ad-hoc import regexes", async () => {
  const targetRelPaths = [
    "scripts/build-cloud.mjs",
    "scripts/smoke-cloud-artifact.mjs",
    "scripts/lint/wxtz-oxlint-plugin.mjs",
    "scripts/formal/check-dispatch-reship.mjs",
    "scripts/formal/check-order-split-stock.mjs",
    "scripts/formal/check-payout-settlement.mjs",
    "scripts/formal/check-cron-lease-watchdog.mjs",
    "scripts/formal/check-webhook-out-of-order.mjs",
    "scripts/formal/check-blind-qc-sla.mjs",
    "packages/cloud/src/__tests__/architecture-guards.test.ts",
  ] as const;
  const liveFiles = targetRelPaths.map((relPath) => ({
    relPath,
    content: fs.readFileSync(path.join(ROOT, relPath), "utf8"),
  }));
  assert.deepEqual(checkModuleSpecifierScannerSsot(liveFiles), []);

  const pastSmokeF5d54cb = [
    'import { decodeJsStringLiteral, lexJsTs } from "./audit/js-lexer.mjs";',
    "for (const m of codeOnly.matchAll(/(?:^|[^.\\w$])import\\s*\\(\\s*([\"'`])/g)) {}",
  ].join("\n");
  const smokeHits = checkModuleSpecifierScannerSsot([
    { relPath: "scripts/smoke-cloud-artifact.mjs", content: pastSmokeF5d54cb },
  ]);
  assert.equal(smokeHits.length, 2);
  assert.ok(smokeHits.some((m) => m.includes("scanJsTsModuleSpecifiers")));
  assert.ok(smokeHits.some((m) => m.includes("[^.\\w$]")));

  const pastFormal18d1f17 = [
    'import { lexJsTs } from "../audit/js-lexer.mjs";',
    'const RELATIVE_IMPORT_RE = /(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\bimport\\s+)(?:["\'](\\.\\.?\\/[^"\']+)["\'])/g;',
  ].join("\n");
  const formalHits = checkModuleSpecifierScannerSsot([
    { relPath: "scripts/formal/check-dispatch-reship.mjs", content: pastFormal18d1f17 },
  ]);
  assert.equal(formalHits.length, 3);
  assert.ok(formalHits.some((m) => m.includes("RELATIVE_IMPORT_RE")));

  const pastRewrite73ff088 = [
    'import { tokenizeJsTs } from "./audit/js-lexer.mjs";',
    'return jsCode.replace(/(from\\s+["\'])@wxtz\\/shared(["\'])/g, "$1./shared/index.mjs$2").replace(/(import\\s*\\(\\s*["\'])/g, "$1");',
  ].join("\n");
  const rewriteHits = checkModuleSpecifierScannerSsot([
    { relPath: "scripts/build-cloud.mjs", content: pastRewrite73ff088 },
  ]);
  assert.equal(rewriteHits.length, 3);
  assert.ok(rewriteHits.some((m) => m.includes("scanJsTsModuleSpecifiers")));

  const { checkTier1RelativeSidecars } = (await import(
    pathToFileURL(path.join(ROOT, "scripts/formal/check-dispatch-reship.mjs")).href
  )) as {
    checkTier1RelativeSidecars: (rootDir: string, rootFiles: string[], allowed: Set<string>) => string[];
  };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bare-ssot-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "cloudEntry.mjs"),
      'export function load() { return import("missing\\u002dpkg"); }\n',
      "utf8",
    );
    assert.throws(
      () => assertNoUndeclaredBareImports(tmpDir, {}),
      /Cloud bundle imports undeclared bare package\(s\).*missing-pkg/s,
    );

    const formalRoot = path.join(tmpDir, "formal-sidecar");
    fs.mkdirSync(path.join(formalRoot, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(formalRoot, "pkg/unlistedSidecar.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(formalRoot, "pkg/tier1.ts"),
      'export const a = () => import(("./unlistedSidecar\\u002ets"));\nexport const b = (p: string) => import("./" + p);\n',
      "utf8",
    );
    const sidecarErrors = checkTier1RelativeSidecars(formalRoot, ["pkg/tier1.ts"], new Set());
    assert.ok(sidecarErrors.some((e) => e.includes("unlistedSidecar.ts")), JSON.stringify(sidecarErrors));
    assert.ok(sidecarErrors.some((e) => e.includes("unresolvable dynamic import")), JSON.stringify(sidecarErrors));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function checkBypassRangeWorkStealingArchitecture(bypassRangeSrc: string): string[] {
  const violations: string[] = [];
  const p1Start = bypassRangeSrc.indexOf("async function runPhaseP1");
  const p1End = bypassRangeSrc.indexOf("async function runBatchedTscGroup");
  const p1Body = p1Start >= 0 && p1End > p1Start ? bypassRangeSrc.slice(p1Start, p1End) : bypassRangeSrc;

  if (!/\bcheckSuppressionGuard\s*\(/.test(p1Body)) {
    violations.push(
      "scripts/audit/bypass-range.mjs: runPhaseP1 must call checkSuppressionGuard({ rootDir }) in-process instead of spawning scripts/audit/ratchet.mjs",
    );
  }
  if (/["']scripts\/audit\/ratchet\.mjs["']/.test(p1Body)) {
    violations.push(
      "scripts/audit/bypass-range.mjs: runPhaseP1 must not spawn scripts/audit/ratchet.mjs child processes; call checkSuppressionGuard / checkRatchet in-process instead",
    );
  }
  if (!/\bcheckTestHygiene\s*\(/.test(p1Body)) {
    violations.push(
      "scripts/audit/bypass-range.mjs: runPhaseP1 must call checkTestHygiene({ rootDir }) in-process instead of spawning scripts/audit/test-hygiene.mjs",
    );
  }
  if (/["']scripts\/audit\/test-hygiene\.mjs["']/.test(p1Body)) {
    violations.push(
      "scripts/audit/bypass-range.mjs: runPhaseP1 must not spawn scripts/audit/test-hygiene.mjs child processes; call checkTestHygiene in-process instead",
    );
  }

  const c2dStart = bypassRangeSrc.indexOf("async function runFullBatchedC2D");
  const c2dBody = c2dStart >= 0 ? bypassRangeSrc.slice(c2dStart) : bypassRangeSrc;
  const phasesMatch = c2dBody.match(/const\s+phases\s*=\s*\[([\s\S]*?)\];/);
  const phaseNames = phasesMatch ? [...phasesMatch[1]!.matchAll(/name\s*:\s*["']([^"']+)["']/g)].map((m) => m[1]!) : [];
  if (phaseNames.length < 6) {
    violations.push(
      `scripts/audit/bypass-range.mjs: runFullBatchedC2D defines only ${phaseNames.length} phase(s) [${phaseNames.join(", ")}]; split long-pole phases into >= 6 work-stealing tasks so 4-vCPU CI runners do not stall behind one monolithic worker`,
    );
  }
  for (const requiredHelper of ["runPhaseP2Clients", "runPhaseP3Guards", "runPhaseP3Runtime"]) {
    if (!new RegExp(`\\b${requiredHelper}\\s*\\(`).test(c2dBody)) {
      violations.push(
        `scripts/audit/bypass-range.mjs: runFullBatchedC2D must schedule ${requiredHelper} as a separate work-stealing phase instead of serializing it inside a coarse P2/P3 worker`,
      );
    }
  }
  return violations;
}

test("bypass-range decomposes long-pole phases for 4-vCPU work-stealing and runs P1 suppression/hygiene checks in-process", () => {
  const liveSrc = fs.readFileSync(path.join(ROOT, "scripts/audit/bypass-range.mjs"), "utf8");
  assert.deepEqual(checkBypassRangeWorkStealingArchitecture(liveSrc), []);

  const historicalD5cb11eSnippet = [
    "async function runPhaseP1(sandboxDir, threadCap) {",
    '  await runNodeAsync(sandboxDir, ["scripts/audit/ratchet.mjs", "--json"], { threadCap });',
    '  await runNodeAsync(sandboxDir, ["scripts/audit/test-hygiene.mjs"], { threadCap });',
    "}",
    "async function runBatchedTscGroup() {}",
    "async function runFullBatchedC2D() {",
    "  const phases = [",
    '    { name: "P3", fn: (sb) => runPhaseP3(sb) },',
    '    { name: "P1", fn: (sb) => runPhaseP1(sb) },',
    '    { name: "P2", fn: (sb) => runPhaseP2(sb) },',
    '    { name: "P4", fn: (sb) => runPhaseP4(sb) },',
    "  ];",
    "  return phases;",
    "}",
  ].join("\n");
  const hits = checkBypassRangeWorkStealingArchitecture(historicalD5cb11eSnippet);
  assert.equal(hits.length, 8, `Expected all 8 Class-4 work-stealing violations on historical d5cb11e snippet, got: ${hits.join(" | ")}`);
  assert.ok(hits.some((m) => m.includes("checkSuppressionGuard")));
  assert.ok(hits.some((m) => m.includes("checkTestHygiene")));
  assert.ok(hits.some((m) => m.includes(">= 6 work-stealing tasks")));
  assert.ok(hits.some((m) => m.includes("runPhaseP3Runtime")));
});
