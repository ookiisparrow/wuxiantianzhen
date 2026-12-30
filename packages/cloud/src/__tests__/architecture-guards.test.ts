import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CLOUD_INDEX_SPEC, COLLECTIONS, isValidWeaverShortCode, type IndexedFieldFor } from "@wxtz/shared";
import { CLOUD_INDEX_SPEC as ENSURE_INDEX_SPEC, validateIndexSpec } from "../../../../scripts/ensure-indexes.mjs";
import { REQUIRED_SCF_TIMER_TRIGGERS, TIMER_TRIGGER_TO_ACTION } from "../main.ts";
import { REGISTERED_CLOUD_ACTIONS } from "../runtime/router.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

async function loadJsLexer(): Promise<{
  lexJsTs: (src: string) => { codeNoComments: string };
  scanJsTsModuleSpecifiers: (
    src: string,
    opts?: { includeRequire?: boolean; includeTypeOnly?: boolean },
  ) => { specifiers: Array<{ cleanSpec: string; cookedSpec: string; kind: string }> };
}> {
  const url = pathToFileURL(path.join(ROOT, "scripts/audit/js-lexer.mjs")).href;
  return (await import(url)) as {
    lexJsTs: (src: string) => { codeNoComments: string };
    scanJsTsModuleSpecifiers: (
      src: string,
      opts?: { includeRequire?: boolean; includeTypeOnly?: boolean },
    ) => { specifiers: Array<{ cleanSpec: string; cookedSpec: string; kind: string }> };
  };
}

function walkFiles(dir: string, exts: ReadonlySet<string>, excludeDirs = new Set(["node_modules", "dist", ".git"])): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (excludeDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, exts, excludeDirs));
    else if (exts.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

test("Architecture guard: WeChat openid/unionid never appears as PK or FK outside UserDoc", () => {
  const schemaFiles = [
    path.join(ROOT, "packages/shared/src/schemas.ts"),
    ...walkFiles(path.join(ROOT, "packages/shared/src/schemas"), new Set([".ts"]), new Set(["__tests__"])),
  ].filter((p) => fs.existsSync(p));
  const src = schemaFiles.map((p) => fs.readFileSync(p, "utf8")).join("\n");
  const ifaceMatches = [...src.matchAll(/export interface (\w+Doc)\s*\{([\s\S]*?)^\}/gm)];
  assert.ok(ifaceMatches.length >= 20, `Expected >=20 *Doc interfaces in schemas*.ts, found ${ifaceMatches.length}`);

  const violations: string[] = [];
  for (const m of ifaceMatches) {
    const name = m[1] ?? "";
    const body = m[2] ?? "";
    if (name === "UserDoc") {
      if (/_id\s*:\s*[^;\n]*openid/i.test(body)) {
        violations.push("UserDoc._id must use internal usr_<id>, never openid");
      }
      continue;
    }
    const hits = body.match(/\b\w*(?:openid|unionid)\w*\b/gi);
    if (hits) {
      violations.push(`${name} contains forbidden WeChat identity field(s): ${[...new Set(hits)].join(", ")} (reference internal userId/weaverId instead)`);
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("Architecture guard: production code uses bagQrCode/袋码, never legacy itemQrCode/件码", () => {
  const files = walkFiles(path.join(ROOT, "packages"), new Set([".ts", ".js", ".mjs"]), new Set(["node_modules", "dist", "__tests__"]));
  const violations: string[] = [];
  for (const f of files) {
    const content = fs.readFileSync(f, "utf8");
    const rel = path.relative(ROOT, f);
    if (/\bitemQrCode\b/.test(content)) violations.push(`${rel}: replace legacy 'itemQrCode' with 'bagQrCode'`);
    if (content.includes("件码")) violations.push(`${rel}: replace legacy '件码' with '袋码'`);
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("Doc guard: every DOM #id, data-tab, and cloud action in verify-wxtz exists in live packages/admin and router.ts", () => {
  const adminFiles = [
    path.join(ROOT, "packages/admin/index.html"),
    ...walkFiles(path.join(ROOT, "packages/admin/src"), new Set([".js"]), new Set(["node_modules", "dist", "__tests__"])),
  ].filter((p) => fs.existsSync(p));
  const adminSources = adminFiles.map((p) => fs.readFileSync(p, "utf8")).join("\n");

  const realIds = new Set([...adminSources.matchAll(/\bid=["']([A-Za-z_][A-Za-z0-9_-]*)["']/g)].map((m) => m[1] ?? "").filter(Boolean));
  const navMatch = fs.readFileSync(path.join(ROOT, "packages/admin/src/f3b3Core.js"), "utf8")
    .match(/export const NAV_TABS\s*=\s*\[([\s\S]*?)\]\.map/);
  const navBody = navMatch?.[1];
  assert.ok(navBody, "Could not locate NAV_TABS in packages/admin/src/f3b3Core.js");
  const realTabs = new Set([...navBody.matchAll(/\[\s*"([a-z0-9_]+)"\s*,/g)].map((m) => m[1] ?? "").filter(Boolean));
  const realActions = new Set<string>(REGISTERED_CLOUD_ACTIONS);

  const verifyDocs = walkFiles(path.join(ROOT, ".agents/skills/verify-wxtz"), new Set([".md"]));
  assert.ok(verifyDocs.length >= 2, "Expected verify-wxtz markdown docs");

  const violations: string[] = [];
  for (const f of verifyDocs) {
    const rel = path.relative(ROOT, f);
    const txt = fs.readFileSync(f, "utf8");

    const stalePanels = [...txt.matchAll(/data-panel=["']([^"']+)["']/g)].map((m) => m[1] ?? "").filter(Boolean);
    if (stalePanels.length > 0) {
      violations.push(`${rel}: stale data-panel selector(s) (${[...new Set(stalePanels)].join(", ")}) — packages/admin uses data-tab="<key>"`);
    }

    const docTabs = [...txt.matchAll(/data-tab=["']([a-z0-9_]+)["']/g)].map((m) => m[1] ?? "").filter(Boolean);
    const missingTabs = [...new Set(docTabs.filter((t) => !realTabs.has(t)))];
    if (missingTabs.length > 0) {
      violations.push(`${rel}: unknown data-tab key(s) (${missingTabs.join(", ")}); valid NAV_TABS: ${[...realTabs].join(", ")}`);
    }

    const docIds = [...txt.matchAll(/`#([A-Za-z_][A-Za-z0-9_-]*)`/g)].map((m) => m[1] ?? "").filter(Boolean);
    const missingIds = [...new Set(docIds.filter((id) => !realIds.has(id)))];
    if (missingIds.length > 0) {
      violations.push(`${rel}: missing DOM #id(s) not found in packages/admin: ${missingIds.join(", ")}`);
    }

    const docActions = [...txt.matchAll(/`((?:auth|weaver|reviewer|buyer|admin|webhook|cron)\.[a-zA-Z0-9_]+)`/g)].map((m) => m[1] ?? "").filter(Boolean);
    const missingActions = [...new Set(docActions.filter((a) => !realActions.has(a)))];
    if (missingActions.length > 0) {
      violations.push(`${rel}: unknown cloud action(s) not in REGISTERED_CLOUD_ACTIONS: ${missingActions.join(", ")}`);
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("Doc guard: all local markdown links in agent-facing docs and docs/ resolve to existing files without machine-local file:// URLs", () => {
  const docs = [
    path.join(ROOT, "AGENTS.md"),
    path.join(ROOT, "CLAUDE.md"),
    path.join(ROOT, "README.md"),
    path.join(ROOT, "design/DESIGN.md"),
    path.join(ROOT, ".github/REVIEW_POLICY.md"),
    path.join(ROOT, ".github/PULL_REQUEST_TEMPLATE.md"),
    ...walkFiles(path.join(ROOT, ".agents"), new Set([".md"])),
    ...walkFiles(path.join(ROOT, "docs"), new Set([".md"])),
    ...walkFiles(path.join(ROOT, "packages"), new Set([".md"]), new Set(["node_modules", "dist"])),
  ].filter((p) => fs.existsSync(p));

  const scanDocLinks = (docPath: string, txt: string): string[] => {
    const out: string[] = [];
    const relDoc = path.relative(ROOT, docPath);
    const links = [...txt.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)].map((m) => m[1] ?? "").filter(Boolean);
    for (const rawHref of links) {
      if (/^(?:https?:|mailto:|#)/i.test(rawHref)) continue;
      if (/^file:\/\//i.test(rawHref)) {
        out.push(`${relDoc}: machine-local file:// link forbidden in repo docs -> ${rawHref} (use relative path)`);
        continue;
      }
      let targetStr: string = rawHref;
      let lineRange: [number, number] | null = null;
      const hashIdx = targetStr.indexOf("#");
      if (hashIdx >= 0) {
        const frag = targetStr.slice(hashIdx + 1);
        targetStr = targetStr.slice(0, hashIdx);
        const lm = frag.match(/^L(\d+)(?:-L(\d+))?$/);
        if (lm) lineRange = [Number(lm[1]), Number(lm[2] ?? lm[1])];
      }
      if (!targetStr) continue;

      const absTarget = path.resolve(path.dirname(docPath), targetStr);
      if (!fs.existsSync(absTarget)) {
        out.push(`${relDoc}: broken link target -> ${rawHref}`);
        continue;
      }
      if (lineRange && fs.statSync(absTarget).isFile()) {
        const lineCount = fs.readFileSync(absTarget, "utf8").split(/\r?\n/).length;
        if (lineRange[0] < 1 || lineRange[1] > lineCount) {
          out.push(`${relDoc}: out-of-range line anchor ${rawHref} (target has ${lineCount} lines)`);
        }
      }
    }
    return out;
  };

  // RED self-tests: machine-local file:// URL and broken relative link must fail
  assert.equal(scanDocLinks(path.join(ROOT, "docs/fake.md"), "[x](file:///Users/sparrow/wuxiantianzhen/AGENTS.md)").length, 1);
  assert.equal(scanDocLinks(path.join(ROOT, "docs/fake.md"), "[x](./does-not-exist-999.md)").length, 1);

  const violations: string[] = [];
  for (const docPath of docs) {
    violations.push(...scanDocLinks(docPath, fs.readFileSync(docPath, "utf8")));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("Doc guard: CLAUDE.md and AGENTS.md point to .github/REVIEW_POLICY.md and gate count matches REQUIRED_VERIFY_STEPS", async () => {
  const receiptMod = (await import(pathToFileURL(path.join(ROOT, "scripts/verify-receipt.mjs")).href)) as {
    REQUIRED_VERIFY_STEPS: readonly string[];
  };
  const claudeMd = fs.readFileSync(path.join(ROOT, "CLAUDE.md"), "utf8");
  const agentsMd = fs.readFileSync(path.join(ROOT, "AGENTS.md"), "utf8");
  const policyMd = fs.readFileSync(path.join(ROOT, ".github/REVIEW_POLICY.md"), "utf8");

  assert.match(claudeMd, /\.github\/REVIEW_POLICY\.md/);
  assert.match(agentsMd, /\.github\/REVIEW_POLICY\.md/);
  const countMatch = policyMd.match(/enforces (\d+) automated gates/);
  assert.ok(countMatch, ".github/REVIEW_POLICY.md must state exact automated gate count");
  assert.equal(Number(countMatch[1]), receiptMod.REQUIRED_VERIFY_STEPS.length);
  for (const step of receiptMod.REQUIRED_VERIFY_STEPS) {
    assert.ok(policyMd.includes(`\`${step}\``), `.github/REVIEW_POLICY.md missing REQUIRED_VERIFY_STEPS entry: ${step}`);
  }
});

test("Architecture guard: single-source Doudian rules stay in sync across shared, admin browser JS, and workstation in-page JS", async () => {
  const syncUrl = pathToFileURL(path.join(ROOT, "scripts/sync-shared-browser.mjs")).href;
  const { syncSharedBrowser } = (await import(syncUrl)) as { syncSharedBrowser: (opts?: { checkOnly?: boolean }) => { ok: boolean } };
  const syncRes = syncSharedBrowser({ checkOnly: true });
  assert.equal(syncRes.ok, true);

  const adminCsvSrc = fs.readFileSync(path.join(ROOT, "packages/admin/src/sharedDoudianCsvParse.js"), "utf8");
  assert.ok(adminCsvSrc.includes("./sharedDoudianRules.js"), "sharedDoudianCsvParse.js must import single-source rules from ./sharedDoudianRules.js");
  assert.equal(/\bconst\s+ORDER_RISK_TAG_RULES\b/.test(adminCsvSrc), false, "sharedDoudianCsvParse.js must not duplicate ORDER_RISK_TAG_RULES");
  assert.equal(/\bconst\s+CARRIERS\s*=/.test(adminCsvSrc), false, "sharedDoudianCsvParse.js must not duplicate CARRIERS map");

  const inPageSrc = fs.readFileSync(path.join(ROOT, "packages/workstation/src/ego/inPageSnippets.ts"), "utf8");
  assert.ok(inPageSrc.includes("./sharedRulesSnippet.ts"), "inPageSnippets.ts must inject generated SHARED_DOUDIAN_RULES_JS");
  assert.equal(/t\.includes\("中通"\)/.test(inPageSrc), false, "inPageSnippets.ts must delegate carrier normalization to matchKnownCarrierCode");
});

test("Architecture guard: cloud production code never discards transitionDoc or casPatchDoc results", () => {
  const cloudFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const violations: string[] = [];
  for (const f of cloudFiles) {
    if (f.endsWith("transition.ts") || f.endsWith("orderLifecycle.ts")) continue;
    const rel = path.relative(ROOT, f);
    const lines = fs.readFileSync(f, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (/^await\s+(?:[\w.]+\.)?(?:transitionDoc|casPatchDoc)\b/.test(trimmed)) {
        violations.push(`${rel}:${i + 1}: discarded return value of non-throwing CAS helper (${trimmed.slice(0, 90)}); use mustTransitionDoc/mustCasPatchDoc or check .moved/.updated`);
      }
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("Architecture guard: E2E seed weavers satisfy isValidWeaverShortCode", async () => {
  const seedUrl = pathToFileURL(path.join(ROOT, "scripts/seed-e2e-experiment.mjs")).href;
  const { E2E_WEAVERS } = (await import(seedUrl)) as { E2E_WEAVERS: ReadonlyArray<{ userId: string; weaverNo: string }> };
  assert.ok(E2E_WEAVERS.length >= 4, `Expected >=4 E2E_WEAVERS, found ${E2E_WEAVERS.length}`);
  const invalid = E2E_WEAVERS.filter((w) => !isValidWeaverShortCode(w.weaverNo)).map((w) => `${w.userId}:${w.weaverNo}`);
  assert.deepEqual(invalid, [], `Invalid E2E_WEAVERS short codes: ${invalid.join(", ")}`);
});

test("Architecture guard: workstation production code never imports @wxtz/cloud or sibling client packages", () => {
  const wsFiles = walkFiles(path.join(ROOT, "packages/workstation/src"), new Set([".ts", ".js", ".mjs"]), new Set(["node_modules", "dist", "__tests__"]));
  const violations: string[] = [];
  for (const f of wsFiles) {
    const rel = path.relative(ROOT, f);
    const src = fs.readFileSync(f, "utf8");
    for (const m of src.matchAll(/(?:from|import)\s*\(?["']([^"']+)["']\)?/g)) {
      const spec = m[1] ?? "";
      if (
        spec === "@wxtz/cloud"
        || spec.startsWith("@wxtz/cloud/")
        || /(?:^|\/)packages\/(?:cloud|admin|mp-weaver|mp-buyer)(?:\/|$)/.test(spec)
      ) {
        violations.push(`${rel}: forbidden cross-package import '${spec}' (move shared DTOs to @wxtz/shared)`);
      }
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("Architecture guard: no forbidden high-CVE or copyleft dependencies in package manifests", () => {
  const FORBIDDEN_DEPS: Readonly<Record<string, string>> = {
    xlsx: "Unpatched npm 0.18.5 CVE-2023-30533 / ReDoS; use @wxtz/shared zero-dep parser or workstation xlsxFallback.ts",
    exceljs: "Stagnant 4.4.0 with 2026 CVEs; do not install",
    pm2: "AGPL-3.0 copyleft; use macOS launchd via scripts/manage-daemons.mjs",
    vendure: "GPL-3.0 / commercial VCL license",
    "@vendure/core": "GPL-3.0 / commercial VCL license",
  };
  const manifests = [
    path.join(ROOT, "package.json"),
    ...fs.readdirSync(path.join(ROOT, "packages"), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(ROOT, "packages", d.name, "package.json"))
      .filter((p) => fs.existsSync(p)),
  ];
  const violations: string[] = [];
  for (const manifest of manifests) {
    const pkg = JSON.parse(fs.readFileSync(manifest, "utf8")) as Record<string, unknown>;
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
      const bag = pkg[field];
      if (!bag || typeof bag !== "object") continue;
      for (const name of Object.keys(bag as Record<string, unknown>)) {
        if (Object.prototype.hasOwnProperty.call(FORBIDDEN_DEPS, name)) {
          violations.push(`${path.relative(ROOT, manifest)} (${field}.${name}): ${FORBIDDEN_DEPS[name]}`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

type RatchetCheckResult = {
  ok: boolean;
  violations: string[];
  measured: {
    swallowedErrors: Record<string, number>;
    watchedFileLines: Record<string, number>;
    allFileLines: Record<string, number>;
    r6ClassBans: Record<string, number>;
    suppressionViolations: string[];
  };
  baseline: {
    defaultMaxFileLines: number;
    swallowedErrors: Record<string, number>;
    watchedFileLines: Record<string, number>;
    fileLineAllowlist: Record<string, number>;
    r6ClassBans: Record<string, number>;
  };
};

type RatchetModule = {
  WATCHED_FILES: readonly string[];
  checkRatchet: (opts?: { rootDir?: string; baseline?: RatchetCheckResult["baseline"]; packages?: readonly string[]; checkR6?: boolean; todayIso?: string }) => RatchetCheckResult;
  buildUpdatedBaseline: (opts?: { rootDir?: string; baselinePath?: string; allowIncrease?: boolean }) => { ok: boolean; increases: string[] };
  loadBaseline: () => RatchetCheckResult["baseline"];
  scanSwallowedErrors: (src: string, opts?: { todayIso?: string }) => {
    hits: Array<{ line: number; kind: string; snippet: string }>;
    invalidExemptions: Array<{ line: number; reason: string }>;
  };
};

async function loadRatchetModule(): Promise<RatchetModule> {
  const url = pathToFileURL(path.join(ROOT, "scripts/audit/ratchet.mjs")).href;
  return (await import(url)) as RatchetModule;
}

let cachedRatchetPromise: Promise<RatchetCheckResult> | null = null;
function getLiveRatchetResult(): Promise<RatchetCheckResult> {
  if (!cachedRatchetPromise) {
    cachedRatchetPromise = loadRatchetModule().then(({ checkRatchet }) => checkRatchet({ checkR6: true }));
  }
  return cachedRatchetPromise;
}

test("Ratchet guard (shared+cloud): swallowed-error counts stay <= scripts/audit/ratchet-baseline.json", async () => {
  const res = await getLiveRatchetResult();
  const swallowedViolations = res.violations.filter((v) => v.startsWith("swallowedErrors."));
  assert.deepEqual(swallowedViolations, [], swallowedViolations.join("\n"));
});

test("Ratchet guard (shared+cloud): watched file line counts and 1200-line ceiling stay <= scripts/audit/ratchet-baseline.json", async () => {
  const { WATCHED_FILES } = await loadRatchetModule();
  assert.equal(WATCHED_FILES.length, 0, "WATCHED_FILES must stay empty — all 6 packages enforce defaultMaxFileLines=1200 globally");
  const res = await getLiveRatchetResult();
  assert.deepEqual(Object.keys(res.baseline.watchedFileLines), [], "ratchet-baseline.json watchedFileLines must stay empty");
  const lineViolations = res.violations.filter(
    (v) => v.startsWith("watchedFileLines[") || v.startsWith("maxFileLines[") || v.startsWith("fileLineAllowlist["),
  );
  assert.deepEqual(lineViolations, [], lineViolations.join("\n"));
});

test("Ratchet guard (R6 class bans): ORDER_PACKAGES status $in literals outside stateWatch.ts and direct postAlertWebhook calls stay <= baseline", async () => {
  const res = await getLiveRatchetResult();
  const r6Violations = res.violations.filter((v) => v.startsWith("r6ClassBans."));
  assert.deepEqual(r6Violations, [], r6Violations.join("\n"));
});

test("Architecture guard: every cloud action string called across admin, workstation, mp-weaver, and mp-buyer is registered in router.ts", () => {
  const registered = new Set<string>(REGISTERED_CLOUD_ACTIONS);
  const scanRoots = [
    path.join(ROOT, "packages/admin/src"),
    path.join(ROOT, "packages/workstation/src"),
    path.join(ROOT, "packages/mp-weaver"),
    path.join(ROOT, "packages/mp-buyer"),
  ];
  const violations: string[] = [];
  for (const dir of scanRoots) {
    for (const file of walkFiles(dir, new Set([".ts", ".js"]), new Set(["node_modules", "dist", "__tests__", "__repro__"]))) {
      const rel = path.relative(ROOT, file).replace(/\\/g, "/");
      const src = fs.readFileSync(file, "utf8");
      for (const m of src.matchAll(/["']((?:auth|weaver|reviewer|buyer|admin|system|webhook|cron)\.[A-Za-z0-9_]+)["']/g)) {
        const action = m[1] ?? "";
        if (action && !registered.has(action)) {
          violations.push(`${rel}: unknown cloud action "${action}" — register it in packages/cloud/src/runtime/routes/*.ts and packages/cloud/src/runtime/router.ts CHUNK_ACTION_GROUPS`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("Architecture guard: cloudbaserc manifests stay identical and all SCF timer triggers map to REGISTERED_CLOUD_ACTIONS", () => {
  const registered = new Set<string>(REGISTERED_CLOUD_ACTIONS);
  for (const [triggerName, action] of Object.entries(TIMER_TRIGGER_TO_ACTION)) {
    assert.ok(registered.has(action), `TIMER_TRIGGER_TO_ACTION["${triggerName}"] targets unregistered action "${action}"`);
  }
  const readManifest = (rel: string) => {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8")) as Record<string, unknown>;
    const { $comment: _ignored, ...rest } = raw;
    return rest;
  };
  const rc = readManifest("cloudbaserc.json");
  const prodRc = readManifest("cloudbaserc.prod.json");
  assert.deepEqual(rc, prodRc, "cloudbaserc.json drifted from cloudbaserc.prod.json — keep both manifests synchronized");
  const fn = (prodRc.functions as Array<{ name?: string; triggers?: Array<{ name?: string; type?: string; config?: string }> }>)[0];
  const triggerNames = (fn?.triggers ?? []).filter((t) => t.type === "timer" && t.config?.trim()).map((t) => t.name ?? "");
  assert.deepEqual([...triggerNames].sort(), [...REQUIRED_SCF_TIMER_TRIGGERS].sort(), "cloudbaserc.prod.json timer triggers drifted from REQUIRED_SCF_TIMER_TRIGGERS in packages/cloud/src/main.ts");
  for (const name of triggerNames) {
    assert.ok(Object.hasOwn(TIMER_TRIGGER_TO_ACTION, name), `cloudbaserc trigger "${name}" missing from TIMER_TRIGGER_TO_ACTION in packages/cloud/src/main.ts`);
  }
});

test("Ratchet guard (audit script): --update refuses to raise baseline numbers without --allow-increase", async () => {
  const os = await import("node:os");
  const { buildUpdatedBaseline, loadBaseline } = await loadRatchetModule();
  const realBase = loadBaseline();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ratchet-update-"));
  const tmpFile = path.join(tmpRoot, "baseline.json");
  try {
    const sampleFile = path.join(tmpRoot, "packages/cloud/src/syntheticSwallow.ts");
    fs.mkdirSync(path.dirname(sampleFile), { recursive: true });
    fs.writeFileSync(sampleFile, "export function f(fn: () => number): number { try { return fn(); } catch { return 0; } }\n", "utf8");
    const stricter = {
      ...realBase,
      swallowedErrors: {
        ...realBase.swallowedErrors,
        cloud: 0,
      },
    };
    fs.writeFileSync(tmpFile, JSON.stringify(stricter, null, 2), "utf8");
    const blocked = buildUpdatedBaseline({ rootDir: tmpRoot, baselinePath: tmpFile, allowIncrease: false });
    assert.equal(blocked.ok, false, "Expected upward baseline update to be refused without allowIncrease");
    assert.ok(blocked.increases.some((s) => s.includes("swallowedErrors.cloud")));
    const allowed = buildUpdatedBaseline({ rootDir: tmpRoot, baselinePath: tmpFile, allowIncrease: true });
    assert.equal(allowed.ok, true, "Expected allowIncrease=true to permit baseline update");
    assert.ok(allowed.increases.some((s) => s.includes("swallowedErrors.cloud")));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Ratchet guard (sidecar evasion): exact-path allowlists reject spoofed stateWatch.ts/alertExit.ts sidecars and enforce 1200-line cap across all 6 packages", async () => {
  const os = await import("node:os");
  const { checkRatchet } = await loadRatchetModule();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ratchet-sidecar-"));
  try {
    // 1) Spoofed services/stateWatch.ts attempting to bypass basename === "stateWatch.ts" allowlist
    const spoofStateWatch = path.join(tmpRoot, "packages/cloud/src/services/stateWatch.ts");
    fs.mkdirSync(path.dirname(spoofStateWatch), { recursive: true });
    fs.writeFileSync(spoofStateWatch, `const rows = await db.findWhere(COLLECTIONS.ORDER_PACKAGES, { status: { $in: ["making"] } });\n`, "utf8");

    // 2) Spoofed workstation/kit/alertExit.ts attempting to bypass endsWith("/kit/alertExit.ts") allowlist
    const spoofAlertExit = path.join(tmpRoot, "packages/workstation/src/kit/alertExit.ts");
    fs.mkdirSync(path.dirname(spoofAlertExit), { recursive: true });
    fs.writeFileSync(spoofAlertExit, `await postAlertWebhook("https://example.invalid", { text: "hi" });\n`, "utf8");

    // 3) Oversized sidecar file in packages/admin/src/ (previously unscanned by ratchet)
    const oversizedAdmin = path.join(tmpRoot, "packages/admin/src/sidecar.js");
    fs.mkdirSync(path.dirname(oversizedAdmin), { recursive: true });
    fs.writeFileSync(oversizedAdmin, `${"export const x = 1;\n".repeat(1250)}`, "utf8");

    const zeroBaseline = {
      schemaVersion: 1,
      defaultMaxFileLines: 1200,
      swallowedErrors: { shared: 0, cloud: 0, workstation: 0, admin: 0, "mp-weaver": 0, "mp-buyer": 0 },
      watchedFileLines: {},
      fileLineAllowlist: {},
      r6ClassBans: {
        orderPackageStatusInLiteralOutsideRegistry: 0,
        directPostAlertWebhookOutsideAlertExit: 0,
      },
    };

    const res = checkRatchet({ rootDir: tmpRoot, baseline: zeroBaseline, checkR6: true });
    assert.equal(res.ok, false, "Expected spoofed sidecars and oversized admin file to fail ratchet");
    assert.ok(
      res.violations.some((v) =>
        v.includes("orderPackageStatusInLiteralOutsideRegistry")
        && v.includes("packages/cloud/src/services/stateWatch.ts")
        && v.includes("packages/shared/src/stateWatch.ts"),
      ),
      `Expected spoofed services/stateWatch.ts to trip orderPackageStatusInLiteralOutsideRegistry with file path & replacement; got: ${JSON.stringify(res.violations)}`,
    );
    assert.ok(
      res.violations.some((v) =>
        v.includes("directPostAlertWebhookOutsideAlertExit")
        && v.includes("packages/workstation/src/kit/alertExit.ts")
        && v.includes("packages/cloud/src/kit/alertExit.ts"),
      ),
      `Expected spoofed workstation/kit/alertExit.ts to trip directPostAlertWebhookOutsideAlertExit with file path & replacement; got: ${JSON.stringify(res.violations)}`,
    );
    assert.ok(
      res.violations.some((v) => v.includes('maxFileLines["packages/admin/src/sidecar.js"]')),
      `Expected oversized admin sidecar.js to trip maxFileLines across all 6 packages; got: ${JSON.stringify(res.violations)}`,
    );

    // 4) Interrogate Finding 10: .mts/.cjs sidecars, real formatAlertWebhookRequest bypass, and local filter-var ORDER_PACKAGES $in bypass
    const mtsBypass = path.join(tmpRoot, "packages/cloud/src/services/oversizedBypass.mts");
    fs.writeFileSync(mtsBypass, `try { x(); } catch {}\n${"export const a = 1;\n".repeat(1250)}`, "utf8");
    const realWebhookBypass = path.join(tmpRoot, "packages/cloud/src/services/webhookBypass.ts");
    fs.writeFileSync(
      realWebhookBypass,
      `import { COLLECTIONS, formatAlertWebhookRequest } from "@wxtz/shared";\nexport async function b(db: any) {\n  const req = formatAlertWebhookRequest("https://example.invalid", { kind: "x", severity: "critical", title: "t", message: "m" });\n  void req;\n  const filter = { status: { $in: ["making"] } };\n  return db.findWhere(COLLECTIONS.ORDER_PACKAGES, filter);\n}\n`,
      "utf8",
    );
    const res2 = checkRatchet({ rootDir: tmpRoot, baseline: zeroBaseline, checkR6: true });
    assert.ok(res2.violations.some((v) => v.includes('maxFileLines["packages/cloud/src/services/oversizedBypass.mts"]')), `Expected .mts oversized file to fail ratchet; got ${JSON.stringify(res2.violations)}`);
    assert.ok(res2.violations.some((v) => v.includes("swallowedErrors.cloud")), `Expected .mts catch{} to trip swallowedErrors.cloud; got ${JSON.stringify(res2.violations)}`);
    assert.equal(res2.measured.r6ClassBans.directPostAlertWebhookOutsideAlertExit, 2, "Expected both spoofed postAlertWebhook and real formatAlertWebhookRequest to be caught");
    assert.equal(res2.measured.r6ClassBans.orderPackageStatusInLiteralOutsideRegistry, 2, "Expected both inline and local-var ORDER_PACKAGES status $in to be caught");

    fs.mkdirSync(path.join(tmpRoot, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "packages/cloud/src/services/supBypass.ts"), "// @ts-ignore\nexport const c = 1;\n", "utf8");
    fs.writeFileSync(path.join(tmpRoot, "scripts/supBypass.mjs"), "// @ts-ignore\nexport const s = 1;\n", "utf8");
    fs.writeFileSync(path.join(tmpRoot, "packages/workstation/src/kit/supBypass.ts"), "// @ts-ignore\nexport const w = 1;\n", "utf8");
    const scoped = checkRatchet({ rootDir: tmpRoot, baseline: zeroBaseline, packages: ["workstation"], checkR6: false });
    assert.ok(scoped.measured.suppressionViolations.some((v) => v.startsWith("packages/workstation/src/kit/supBypass.ts:")));
    assert.equal(scoped.measured.suppressionViolations.some((v) => v.startsWith("packages/cloud/") || v.startsWith("scripts/")), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Architecture guard: zero static, dynamic import(), or import type dependency cycles across all 6 packages", async () => {
  const { scanJsTsModuleSpecifiers } = await loadJsLexer();
  const scanDirs = [
    path.join(ROOT, "packages/shared/src"),
    path.join(ROOT, "packages/cloud/src"),
    path.join(ROOT, "packages/workstation/src"),
    path.join(ROOT, "packages/admin/src"),
    path.join(ROOT, "packages/mp-weaver"),
    path.join(ROOT, "packages/mp-buyer"),
  ];
  const exts = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

  function findCycles(rootDir: string, dirs: string[]): string[][] {
    const files: string[] = [];
    for (const d of dirs) {
      files.push(...walkFiles(d, exts, new Set(["node_modules", "dist", ".git", "__tests__", "__repro__"])));
    }
    const edges = new Map<string, string[]>();
    for (const abs of files) {
      const rel = path.relative(rootDir, abs).replace(/\\/g, "/");
      const { specifiers } = scanJsTsModuleSpecifiers(fs.readFileSync(abs, "utf8"), {
        includeRequire: true,
        includeTypeOnly: true,
      });
      const deps: string[] = [];
      const specs = specifiers
        .map((s) => s.cleanSpec)
        .filter((spec) => spec.startsWith("./") || spec.startsWith("../"));
      for (const spec of specs) {
        const base = path.resolve(path.dirname(abs), spec);
        const strippedJs = base.endsWith(".js") ? base.slice(0, -3) : base.endsWith(".mjs") ? base.slice(0, -4) : null;
        const candidates = [
          base,
          ...(strippedJs ? [`${strippedJs}.ts`, `${strippedJs}.mts`, `${strippedJs}.tsx`] : []),
          `${base}.ts`,
          `${base}.mts`,
          `${base}.js`,
          `${base}.mjs`,
          path.join(base, "index.ts"),
          path.join(base, "index.js"),
        ];
        const hit = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
        if (hit) deps.push(path.relative(rootDir, hit).replace(/\\/g, "/"));
      }
      edges.set(rel, deps);
    }
    const color = new Map<string, number>();
    const cycles: string[][] = [];
    const dfs = (u: string, stack: string[]) => {
      color.set(u, 1);
      stack.push(u);
      for (const v of edges.get(u) ?? []) {
        const c = color.get(v) ?? 0;
        if (c === 1) cycles.push([...stack.slice(stack.indexOf(v)), v]);
        else if (c === 0) dfs(v, stack);
      }
      stack.pop();
      color.set(u, 2);
    };
    for (const rel of edges.keys()) {
      if ((color.get(rel) ?? 0) === 0) dfs(rel, []);
    }
    return cycles;
  }

  // 1) Live repo has zero static, dynamic import(), or import type cycles
  const liveCycles = findCycles(ROOT, scanDirs);
  assert.deepEqual(liveCycles, [], `Detected dependency cycle(s) (including dynamic import() and import type): ${JSON.stringify(liveCycles)}`);

  // 2) Interrogate Finding 10 proof: dynamic import() circular sidecar (buyerMall <-> buyerMall/sweeps) is caught
  const os = await import("node:os");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-dyn-cycle-"));
  try {
    fs.mkdirSync(path.join(tmpRoot, "packages/cloud/src/services/buyerMall"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "packages/cloud/src/services/buyerMall.ts"), 'import { s } from "./buyerMall/sweeps.ts"; export const f = () => s();\n', "utf8");
    fs.writeFileSync(path.join(tmpRoot, "packages/cloud/src/services/buyerMall/sweeps.ts"), 'export async function s() { const m = await import("../buyerMall.ts"); return m.f; }\n', "utf8");
    const caught = findCycles(tmpRoot, [path.join(tmpRoot, "packages/cloud/src")]);
    assert.ok(caught.length >= 1, "Expected dynamic import() cycle buyerMall.ts <-> buyerMall/sweeps.ts to be caught");

    // 3) Type-only cycle proof: import type circular dependency is caught when includeTypeOnly: true
    fs.mkdirSync(path.join(tmpRoot, "packages/workstation/src/engine"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "packages/workstation/src/state.ts"), 'import type { Cfg } from "./engine/types.ts"; export interface Snap { cfg: Cfg; }\n', "utf8");
    fs.writeFileSync(path.join(tmpRoot, "packages/workstation/src/engine/types.ts"), 'import type { Snap } from "../state.ts"; export interface Cfg { snap?: Snap; }\n', "utf8");
    const caughtType = findCycles(tmpRoot, [path.join(tmpRoot, "packages/workstation/src")]);
    assert.ok(caughtType.length >= 1, "Expected import type cycle state.ts <-> engine/types.ts to be caught");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Ratchet guard (all 6 packages): swallowed-error scanner catches silent return/void/object-fallback catches, template-literal .catch, and expired exemptions", async () => {
  const { scanSwallowedErrors } = await loadRatchetModule();

  // 1) Live repo stays <= baseline across ALL 6 packages (including admin, mp-weaver, mp-buyer)
  const live = await getLiveRatchetResult();
  const liveSwallow = live.violations.filter((v) => v.startsWith("swallowedErrors.") || v.startsWith("swallowExemption:"));
  assert.deepEqual(liveSwallow, [], liveSwallow.join("\n"));

  // 2) Real historical bypass #1: buyerMall/sweeps.ts `catch { return; }`
  const sweepHit = scanSwallowedErrors(`try { await queryOrder(); } catch {\n  return;\n}\n`, { todayIso: "2026-12-16" });
  assert.equal(sweepHit.hits.length, 1);
  assert.equal(sweepHit.hits[0]?.kind, "silent_return_void");

  // 3) Real historical bypass #2: addressDeleteSnippet.ts template-literal `.catch(() => ({ authRedirected: false, captchaDetected: false }))`
  const snippetHit = scanSwallowedErrors(
    "export const body = `const preRisk = await page.evaluate(() => check()).catch(() => ({ authRedirected: false, captchaDetected: false }));`;\n",
    { todayIso: "2026-12-16" },
  );
  assert.equal(snippetHit.hits.length, 1);
  assert.equal(snippetHit.hits[0]?.kind, "dot_catch_literal");

  // 4) Other bypass shapes: catch (e) { void e; }, catch { continue; }, .catch(function() {})
  const otherHits = scanSwallowedErrors(
    `try { a(); } catch (e) { void e; }\nfor (const x of xs) { try { b(x); } catch { continue; } }\np.catch(function () { return ""; });\n`,
    { todayIso: "2026-12-16" },
  );
  assert.equal(otherHits.hits.length, 3);

  // 5) Real error handling (logging/rethrowing/returning error message) passes GREEN
  const cleanHandling = scanSwallowedErrors(
    `try { a(); } catch (err) { console.warn("failed", err); return { ok: false, error: String(err) }; }\np.catch((err) => { throw err; });\n`,
    { todayIso: "2026-12-16" },
  );
  assert.equal(cleanHandling.hits.length, 0);
  assert.equal(cleanHandling.invalidExemptions.length, 0);

  // 6) Structured exemptions: valid unexpired passes; expired or malformed fails RED
  const validEx = scanSwallowedErrors(
    `// @wxtz-allow-swallow(reason="URL syntax probe", expires="2027-06-01", approvedBy="sparrow")\ntry { new URL(s); return true; } catch { return false; }\n`,
    { todayIso: "2026-12-16" },
  );
  assert.equal(validEx.hits.length, 0);
  assert.equal(validEx.invalidExemptions.length, 0);

  const expiredEx = scanSwallowedErrors(
    `// @wxtz-allow-swallow(reason="URL syntax probe", expires="2026-01-01", approvedBy="sparrow")\ntry { new URL(s); return true; } catch { return false; }\n`,
    { todayIso: "2026-12-16" },
  );
  assert.equal(expiredEx.hits.length, 1);
  assert.equal(expiredEx.invalidExemptions.length, 1);

  const malformedEx = scanSwallowedErrors(
    `// @wxtz-allow-swallow(reason="missing expiry")\ntry { x(); } catch {}\n`,
    { todayIso: "2026-12-16" },
  );
  assert.equal(malformedEx.invalidExemptions.length, 1);

  // 7) Interrogate hardening: regex literals never blind scanner; template comments stripped; TS generics/return types/nested objects/assignments caught; invalid dates & multi-catch exemptions blocked; string/method/multiline-try FPs eliminated
  const regexBlind = scanSwallowedErrors(
    `const clean = s.replace(/\\/*$/, "");\ntry { a(); } catch {}\np.catch(() => null);\n`,
    { todayIso: "2026-12-16" },
  );
  assert.equal(regexBlind.hits.length, 2, "regex literal containing /* must not blind scanner");
  assert.equal(scanSwallowedErrors("export const body = `try { f(); } catch { /* ignore */ }`;", { todayIso: "2026-12-16" }).hits.length, 1);
  assert.equal(scanSwallowedErrors(`try { a(); } catch { stillStockUp = undefined; }`, { todayIso: "2026-12-16" }).hits.length, 1);
  assert.equal(scanSwallowedErrors(`try { a(); } catch (e) { const _ = e; return; }`, { todayIso: "2026-12-16" }).hits.length, 1);
  assert.equal(scanSwallowedErrors(`try { a(); } catch { return { result: { ok: false, msg: "a, b" } }; }`, { todayIso: "2026-12-16" }).hits.length, 1);
  assert.equal(scanSwallowedErrors(`p.catch<void>(() => {});\np.catch((): null => null);\np.catch(() => void 0);\np.catch(() => ({ ok: false } as const));\np.then(undefined, () => {});\n`, { todayIso: "2026-12-16" }).hits.length, 5);

  const badDateEx = scanSwallowedErrors(`// @wxtz-allow-swallow(reason="x", expires="9999-99-99", approvedBy="me")\ntry { a(); } catch {}\n`, { todayIso: "2026-12-16" });
  assert.equal(badDateEx.invalidExemptions.length, 1);
  assert.equal(badDateEx.hits.length, 1);

  const wsEx = scanSwallowedErrors(`// @wxtz-allow-swallow(reason="   ", expires="2027-01-01", approvedBy="   ")\ntry { a(); } catch {}\n`, { todayIso: "2026-12-16" });
  assert.equal(wsEx.invalidExemptions.length, 1);

  const multiEx = scanSwallowedErrors(`try { a(); } catch {} try { b(); } catch {} // @wxtz-allow-swallow(reason="one", expires="2027-01-01", approvedBy="me")\ntry { c(); } catch {} p.catch(() => null);\n`, { todayIso: "2026-12-16" });
  assert.equal(multiEx.hits.length, 3, "1 exemption comment may exempt at most 1 catch");

  // False-positive elimination
  assert.equal(scanSwallowedErrors(`export const HELP = "Never write catch {} or .catch(() => null)";`, { todayIso: "2026-12-16" }).hits.length, 0);
  assert.equal(scanSwallowedErrors(`export const api = { catch() { return null; } };`, { todayIso: "2026-12-16" }).hits.length, 0);
  assert.equal(
    scanSwallowedErrors(`// @wxtz-allow-swallow(reason="URL probe", expires="2027-06-01", approvedBy="sparrow")\ntry {\n  const u = new URL(s);\n  return u.origin;\n} catch {\n  return null;\n}\n`, { todayIso: "2026-12-16" }).hits.length,
    0,
  );
});

test("Test-hygiene guard: bans test.skip/t.skip/todo/only and bad-state-as-green tests both statically and at runtime", async () => {
  const os = await import("node:os");
  const hygieneUrl = pathToFileURL(path.join(ROOT, "scripts/audit/test-hygiene.mjs")).href;
  const runnerUrl = pathToFileURL(path.join(ROOT, "scripts/run-tests.mjs")).href;
  const { scanTestFileHygiene } = (await import(hygieneUrl)) as {
    scanTestFileHygiene: (src: string, rel?: string) => string[];
  };
  const { runStrictTests } = (await import(runnerUrl)) as {
    runStrictTests: (files: string[], opts?: { quiet?: boolean }) => { ok: boolean; summary: { skipped: number | null; pass: number | null }; reasons: string[] };
  };

  // 1) Synthetic RED proofs (live repo scan runs in verify gate 6: check:test-hygiene)
  assert.ok(scanTestFileHygiene(`test.skip("bug", () => { assert.equal(1, 2); });`, "a.test.ts").length >= 1);
  assert.ok(scanTestFileHygiene(`const re = /\\/*$/;\ntest.skip("after regex", () => { assert.equal(1, 1); });`, "a2.test.ts").length >= 1);
  assert.ok(scanTestFileHygiene(`import { suite } from "node:test"; suite.skip("s", () => {});`, "a3.test.ts").length >= 1);
  assert.ok(scanTestFileHygiene(`import { skip } from "node:test"; skip("s", () => { assert.equal(1, 1); });`, "a4.test.ts").length >= 1);
  assert.ok(scanTestFileHygiene(`import { only } from "node:test"; only("s", () => { assert.equal(1, 1); });`, "a5.test.ts").length >= 1);
  assert.ok(scanTestFileHygiene(`test("x", (tc) => { tc.skip("darwin only"); assert.equal(1, 1); });`, "b.test.ts").length >= 1);
  assert.ok(scanTestFileHygiene(`test("x", ({ skip }) => { skip(); assert.equal(1, 1); });`, "b2.test.ts").length >= 1);
  assert.ok(scanTestFileHygiene(`test("x", { skip: true }, () => { assert.equal(1, 1); });`, "c.test.ts").length >= 1);
  assert.ok(scanTestFileHygiene(`const skip = true; test("x", { skip }, () => { assert.equal(1, 1); });`, "c2.test.ts").length >= 1);
  assert.ok(scanTestFileHygiene(`const opts = { skip: true }; test("x", opts, () => { assert.equal(1, 1); });`, "c3.test.ts").length >= 1);
  assert.deepEqual(scanTestFileHygiene(`test("active", { skip: false }, () => { const n = 1 + 1; assert.equal(n, 2); });`, "c4.test.ts"), []);
  assert.ok(
    scanTestFileHygiene(
      `// M4-01 是产品拍板项，这里只做当前行为刻画，不断言“应当降级”。\ntest("m4", () => { assert.equal(1, 1, "当前实现把 collision_high_risk 按 full_auto 下发"); });`,
      "d.test.ts",
    ).length >= 2,
  );
  assert.ok(
    scanTestFileHygiene(
      `test("M3-06 观察：签约预置袋码（产品选择，未断言拒绝）", () => { assert.equal(1, 1); });`,
      "e.test.ts",
    ).length >= 2,
  );
  assert.ok(
    scanTestFileHygiene(`test("M2 [BLOCKED_EXTERNAL]", () => { assert.equal(1, 1); });`, "e2.test.ts").length >= 1,
  );
  assert.ok(
    scanTestFileHygiene(`test("M3-03 无轨迹订阅/主动查单", () => { assert.equal(1, 1); });`, "e3.test.ts").length >= 1,
  );
  assert.ok(
    scanTestFileHygiene(
      `test("ok", () => { assert.equal(1, 1); });\ntest("empty", () => { const x = 1; void x; });`,
      "f.test.ts",
    ).length >= 1,
  );
  assert.ok(
    scanTestFileHygiene(
      `// SKIPPED: broken\ntest("ok", () => { assert.equal(1, 1); });`,
      "packages/workstation/src/__tests__/architecture-guards.test.ts",
    ).length >= 1,
    "Only exact cloud architecture-guards.test.ts may be exempted for bad-status-quo self-tests",
  );

  // 3) Runtime RED -> GREEN proof via strict runner (including suite.skip, suite.todo, describe.skip, only())
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-strict-test-"));
  try {
    const skippedFile = path.join(tmpDir, "skipped.test.mjs");
    fs.writeFileSync(
      skippedFile,
      `import test from "node:test"; import assert from "node:assert/strict";\ntest("ok", () => assert.equal(1, 1));\ntest.skip("hidden bug", () => assert.equal(1, 2));\n`,
      "utf8",
    );
    const badRun = runStrictTests([skippedFile], { quiet: true });
    assert.equal(badRun.ok, false, "Strict test runner must fail when any test is skipped");
    assert.equal(badRun.summary.skipped, 1);

    const suiteSkipFile = path.join(tmpDir, "suite_skip.test.mjs");
    fs.writeFileSync(
      suiteSkipFile,
      `import { suite, test } from "node:test"; import assert from "node:assert/strict";\ntest("ok", () => assert.equal(1, 1));\nsuite.skip("skipped suite", () => { test("inner", () => assert.equal(1, 2)); });\n`,
      "utf8",
    );
    const suiteSkipRun = runStrictTests([suiteSkipFile], { quiet: true });
    assert.equal(suiteSkipRun.ok, false, "Strict test runner must fail when suite.skip() is used");

    const onlyFile = path.join(tmpDir, "only.test.mjs");
    fs.writeFileSync(
      onlyFile,
      `import { only } from "node:test"; import assert from "node:assert/strict";\nonly("focused", () => assert.equal(1, 1));\n`,
      "utf8",
    );
    const onlyRun = runStrictTests([onlyFile], { quiet: true });
    assert.equal(onlyRun.ok, false, "Strict test runner must fail when only() is used");

    const cleanFile = path.join(tmpDir, "clean.test.mjs");
    fs.writeFileSync(
      cleanFile,
      `import test from "node:test"; import assert from "node:assert/strict";\ntest("ok", () => assert.equal(1, 1));\n`,
      "utf8",
    );
    const goodRun = runStrictTests([cleanFile], { quiet: true });
    assert.equal(goodRun.ok, true, goodRun.reasons.join("\n"));
    assert.equal(goodRun.summary.pass, 1);
    assert.equal(goodRun.summary.skipped, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Formal drift guard: check-dispatch-reship fails closed on missing covered files, sidecar/cross-workspace/bare-dir imports, AUTO_RESHIP_MAX_COUNT mismatch, cfg/mutant tamper, and SKILL.md mismatch", async () => {
  const os = await import("node:os");
  const formalUrl = pathToFileURL(path.join(ROOT, "scripts/formal/check-dispatch-reship.mjs")).href;
  const {
    MUTANT_EXPECTATIONS,
    collectEffectiveCoveredFiles,
    checkTier1RelativeSidecars,
    checkModelConstantParity,
    checkSkillSyncParity,
    readInvariantsFromCfg,
    validateMainInvariants,
    validateMutantConfigs,
    evaluateFormalDrift,
  } = (await import(formalUrl)) as {
    MUTANT_EXPECTATIONS: Record<string, string[]>;
    collectEffectiveCoveredFiles: (rootDir?: string, rootFiles?: readonly string[]) => string[];
    checkTier1RelativeSidecars: (rootDir?: string, rootFiles?: readonly string[]) => string[];
    checkModelConstantParity: (rootDir?: string) => string[];
    checkSkillSyncParity: (rootDir?: string, opts?: { coveredFiles?: readonly string[] }) => string[];
    readInvariantsFromCfg: (cfgPath: string) => string[];
    validateMainInvariants: (invs: string[]) => string[];
    validateMutantConfigs: (mutantsDir: string, targetMutant?: string | null) => { ok: boolean; files: string[]; errors: string[] };
    evaluateFormalDrift: (opts?: { rootDir?: string; skipSany?: boolean }) => {
      ok: boolean;
      hasDrift: boolean;
      effectiveCoveredFiles: string[];
      sidecarMismatches: string[];
      constantMismatches: string[];
      skillMismatches: string[];
      cfgMismatches: string[];
    };
  };

  // SANY is enforced unconditionally by check:formal-drift (Gate 7); skip here so check-fix-feedback runs before TLA+ bootstrap (#297).
  const live = evaluateFormalDrift({ skipSany: true });
  assert.equal(live.ok, true, `Unexpected formal drift on clean repo: ${JSON.stringify(live)}`);
  assert.equal(live.effectiveCoveredFiles.length, 16, `Expected 16 covered files (11 root + 5 mutants), got ${live.effectiveCoveredFiles.length}`);
  for (const mustCoverTier1 of [
    "packages/shared/src/shippingSchedule.ts",
    "packages/workstation/src/ego/bookingOutcome.ts",
    "packages/workstation/src/kernel/dispatchReship.kernel.ts",
    "packages/workstation/src/drivers/dispatchWalReconciler.ts",
    "packages/cloud/src/services/douyinCsv/reshipAndReset.ts",
    "packages/cloud/src/services/douyinCsv/logisticsSync.ts",
    "packages/cloud/src/services/douyinCsv/dispatchQueue.ts",
    "packages/cloud/src/services/douyinCsv.ts",
    "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts",
    "formal/dispatch-reship/DispatchReship.tla",
    "formal/dispatch-reship/DispatchReship.cfg",
  ]) {
    assert.ok(live.effectiveCoveredFiles.includes(mustCoverTier1), `Missing required Tier-1 formal covered file: ${mustCoverTier1}`);
  }
  assert.deepEqual(live.sidecarMismatches, [], `Unexpected Tier-1 sidecar mismatches: ${JSON.stringify(live.sidecarMismatches)}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-formal-drift-"));
  try {
    fs.mkdirSync(path.join(tmpRoot, "packages/shared/src"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, "formal/dispatch-reship/mutants"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, ".agents/skills/verify-dispatch-reship-formal"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, "packages/workstation/src/drivers"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, "packages/workstation/src/ego"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, "packages/workstation/src/helpers"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpRoot, "packages/shared/src/shippingSchedule.ts"),
      "// export const AUTO_RESHIP_MAX_COUNT = 1;\nexport const AUTO_RESHIP_MAX_COUNT: number = 2 as const;\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmpRoot, "formal/dispatch-reship/DispatchReship.tla"),
      "\\* reshipCount \\in 0..2\nTypeOK == reshipCount \\in 0..1\nInAutoReshipQueue == reshipCount < 1\n====\n",
      "utf8",
    );
    fs.writeFileSync(path.join(tmpRoot, "formal/dispatch-reship/DispatchReship.cfg"), "SPECIFICATION Spec\n", "utf8");
    fs.writeFileSync(
      path.join(tmpRoot, ".agents/skills/verify-dispatch-reship-formal/SKILL.md"),
      "Intro mentioning retired pin\n- **SYNC_COMMIT**：`deadbeef`\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmpRoot, "packages/workstation/src/drivers/egoCdpDriver.ts"),
      'import ".";\nimport "@wxtz/cloud/services/douyinCsv";\nimport { x } from "./autoReshipCancelOnly.js";\nimport { y } from "../ego/newSidecar.ts";\nexport const z = () => import(\n  "../helpers/dynSidecar.ts"\n);\nexport { x, y };\n',
      "utf8",
    );
    fs.writeFileSync(path.join(tmpRoot, "packages/workstation/src/drivers/autoReshipCancelOnly.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(tmpRoot, "packages/workstation/src/ego/newSidecar.ts"), "export const y = 2;\n", "utf8");
    fs.writeFileSync(path.join(tmpRoot, "packages/workstation/src/helpers/dynSidecar.ts"), "export const w = 3;\n", "utf8");

    const sidecarErrs = checkTier1RelativeSidecars(tmpRoot, ["packages/workstation/src/drivers/egoCdpDriver.ts"]);
    assert.ok(sidecarErrs.some((e) => e.includes('bare directory relative import "."')), `Must reject bare '.' directory import; got ${JSON.stringify(sidecarErrs)}`);
    assert.ok(sidecarErrs.some((e) => e.includes('cross-workspace package "@wxtz/cloud/services/douyinCsv"')), `Must reject cross-workspace non-shared import; got ${JSON.stringify(sidecarErrs)}`);
    assert.ok(sidecarErrs.some((e) => e.includes("packages/workstation/src/drivers/autoReshipCancelOnly.ts")), `Must resolve NodeNext .js -> .ts and fail closed; got ${JSON.stringify(sidecarErrs)}`);
    assert.ok(sidecarErrs.some((e) => e.includes("packages/workstation/src/ego/newSidecar.ts")), `Must catch cross-dir unlisted sidecar; got ${JSON.stringify(sidecarErrs)}`);
    assert.ok(sidecarErrs.some((e) => e.includes("packages/workstation/src/helpers/dynSidecar.ts")), `Must catch multiline dynamic import sidecar; got ${JSON.stringify(sidecarErrs)}`);
    assert.ok(collectEffectiveCoveredFiles(tmpRoot, ["packages/workstation/src/ego/newSidecar.ts"]).includes("packages/workstation/src/ego/newSidecar.ts"));

    const constErrs = checkModelConstantParity(tmpRoot);
    assert.ok(constErrs.some((e) => e.includes("AUTO_RESHIP_MAX_COUNT mismatch")), `Expected AUTO_RESHIP_MAX_COUNT mismatch; got ${JSON.stringify(constErrs)}`);

    fs.writeFileSync(
      path.join(tmpRoot, "formal/dispatch-reship/DispatchReship.tla"),
      "TypeOK == reshipCount \\in 0..2\nInAutoReshipQueue == reshipCount < 2\nStep == reshipCount' = 1\n====\n",
      "utf8",
    );
    const hardcodeErrs = checkModelConstantParity(tmpRoot);
    assert.ok(hardcodeErrs.some((e) => e.includes("reshipCount' = 1")), `Expected hardcoded reshipCount' = 1 failure; got ${JSON.stringify(hardcodeErrs)}`);

    const skillErrs = checkSkillSyncParity(tmpRoot);
    assert.ok(skillErrs.some((e) => e.includes("retired SYNC_COMMIT / SYNC_COVERED_SHA256")), `Expected retired SYNC_COMMIT error; got ${JSON.stringify(skillErrs)}`);
    assert.ok(skillErrs.some((e) => e.includes("COVERED_FILES entry missing")), `Expected missing COVERED_FILES error; got ${JSON.stringify(skillErrs)}`);

    assert.ok(validateMainInvariants(readInvariantsFromCfg(path.join(tmpRoot, "formal/dispatch-reship/DispatchReship.cfg"))).length >= 3);
    assert.equal(validateMutantConfigs(path.join(tmpRoot, "formal/dispatch-reship/mutants")).ok, false);
    assert.equal(validateMutantConfigs(path.join(ROOT, "formal/dispatch-reship/mutants"), "nonexistent_mutant").ok, false);
    assert.ok(Object.keys(MUTANT_EXPECTATIONS).length >= 5);

    const drifted = evaluateFormalDrift({ rootDir: tmpRoot, skipSany: true });
    assert.equal(drifted.ok, false, "evaluateFormalDrift must fail closed on missing covered files, constant, cfg, mutant, and SKILL mismatch");
    assert.ok(drifted.cfgMismatches.some((e) => e.includes("Missing covered file:")));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Architecture guard: LEDGER_ENTRIES is append-only and WEAVER_ACCOUNTS/LEDGER_ACCOUNTS writes are confined to kit/ledger.ts (PR-09a)", async () => {
  const { lexJsTs } = await loadJsLexer();
  const LEDGER_OWNER = "packages/cloud/src/kit/ledger.ts";
  const LEDGER_ENTRIES_TOK = `(?:(?:COLLECTIONS|C)\\.LEDGER_ENTRIES|["'\`]ledgerEntries["'\`])`;
  const WEAVER_ACCOUNTS_TOK = `(?:(?:COLLECTIONS|C)\\.WEAVER_ACCOUNTS|["'\`]weaverAccounts["'\`])`;
  const LEDGER_ACCOUNTS_TOK = `(?:(?:COLLECTIONS|C)\\.LEDGER_ACCOUNTS|["'\`]ledgerAccounts["'\`])`;
  const ALL_MUTATE_OPS = `(?:put|update|remove|delete|atomicUpdate|casPatchDoc|mustCasPatchDoc|transitionDoc|mustTransitionDoc|atomicPatchStateDoc|atomicTransitionStateDoc)`;
  const ANY_WRITE_OPS = `(?:insert|${ALL_MUTATE_OPS})`;
  const WEAVER_FORBIDDEN_IN_OWNER_OPS = `(?:put|update|remove|delete|casPatchDoc|mustCasPatchDoc|transitionDoc|mustTransitionDoc|atomicPatchStateDoc|atomicTransitionStateDoc)`;

  const LEDGER_MUTATE_RE = new RegExp(`\\b${ALL_MUTATE_OPS}\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:[^,\\n)]+,\\s*)?${LEDGER_ENTRIES_TOK}`);
  const LEDGER_INSERT_RE = new RegExp(`\\binsert\\s*(?:<[^>]*>)?\\s*\\(\\s*${LEDGER_ENTRIES_TOK}`);
  const WEAVER_WRITE_OUTSIDE_RE = new RegExp(`\\b${ANY_WRITE_OPS}\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:[^,\\n)]+,\\s*)?${WEAVER_ACCOUNTS_TOK}`);
  const WEAVER_MUTATE_IN_OWNER_RE = new RegExp(`\\b${WEAVER_FORBIDDEN_IN_OWNER_OPS}\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:[^,\\n)]+,\\s*)?${WEAVER_ACCOUNTS_TOK}`);
  const LEDGER_ACC_WRITE_OUTSIDE_RE = new RegExp(`\\b${ANY_WRITE_OPS}\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:[^,\\n)]+,\\s*)?${LEDGER_ACCOUNTS_TOK}`);
  const LEDGER_ACC_DELETE_RE = new RegExp(`\\b(?:remove|delete)\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:[^,\\n)]+,\\s*)?${LEDGER_ACCOUNTS_TOK}`);
  const RAW_SDK_LEDGER_WRITE_RE = new RegExp(`\\.collection\\s*\\(\\s*(?:${LEDGER_ENTRIES_TOK}|${WEAVER_ACCOUNTS_TOK}|${LEDGER_ACCOUNTS_TOK})\\s*\\)[\\s\\S]{0,120}\\.(?:add|set|update|remove)\\s*\\(`);
  const SKIP_DELTA_RE = /\bskipAccountDelta\b/;

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      const isOwner = rel === LEDGER_OWNER;
      if (LEDGER_MUTATE_RE.test(clean)) out.push(`${rel}: forbidden mutation/delete on COLLECTIONS.LEDGER_ENTRIES (ledger is strictly append-only)`);
      if (!isOwner && LEDGER_INSERT_RE.test(clean)) out.push(`${rel}: direct insert into COLLECTIONS.LEDGER_ENTRIES outside ${LEDGER_OWNER}`);
      if (!isOwner && WEAVER_WRITE_OUTSIDE_RE.test(clean)) out.push(`${rel}: direct write/delete on COLLECTIONS.WEAVER_ACCOUNTS outside ${LEDGER_OWNER}`);
      if (isOwner && WEAVER_MUTATE_IN_OWNER_RE.test(clean)) out.push(`${rel}: forbidden put/remove/non-CAS mutation on COLLECTIONS.WEAVER_ACCOUNTS inside ${LEDGER_OWNER}`);
      if (!isOwner && LEDGER_ACC_WRITE_OUTSIDE_RE.test(clean)) out.push(`${rel}: direct write/delete on COLLECTIONS.LEDGER_ACCOUNTS outside ${LEDGER_OWNER}`);
      if (LEDGER_ACC_DELETE_RE.test(clean)) out.push(`${rel}: forbidden delete on COLLECTIONS.LEDGER_ACCOUNTS`);
      if (RAW_SDK_LEDGER_WRITE_RE.test(clean)) out.push(`${rel}: forbidden raw collection write on ledger/weaver account collections`);
      if (!isOwner && SKIP_DELTA_RE.test(clean)) out.push(`${rel}: forbidden skipAccountDelta bypass reference outside ${LEDGER_OWNER}`);
    }
    return out;
  };

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const realViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(realViolations, [], realViolations.join("\n"));

  // GREEN self-tests: legal owner writes and read-only lookups outside owner
  assert.equal(scan([{ rel: LEDGER_OWNER, content: "await tx.insert<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, e); await tx.insert(COLLECTIONS.WEAVER_ACCOUNTS, acc); await tx.atomicUpdate<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, id, () => true, (d) => d);" }]).length, 0);
  assert.equal(scan([{ rel: "packages/cloud/src/services/governance.ts", content: "await db.get(COLLECTIONS.WEAVER_ACCOUNTS, id); await db.findWhere(COLLECTIONS.LEDGER_ENTRIES, { payeeId: u }); await db.get(COLLECTIONS.LEDGER_ACCOUNTS, code);" }]).length, 0);

  // RED self-tests: LEDGER_ENTRIES mutate/delete/outside-insert, WEAVER_ACCOUNTS & LEDGER_ACCOUNTS outside write/delete, owner WEAVER_ACCOUNTS put/remove, raw SDK, skipAccountDelta
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await db.put(COLLECTIONS.LEDGER_ENTRIES, e);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await tx.remove(COLLECTIONS.LEDGER_ENTRIES, id);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await db.atomicUpdate<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, id, () => true, (d) => d);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await casPatchDoc(db, COLLECTIONS.LEDGER_ENTRIES, id, 1, {});" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await tx.insert(COLLECTIONS.LEDGER_ENTRIES, e);" }]).length, 1);
  assert.equal(scan([{ rel: LEDGER_OWNER, content: "await tx.put(COLLECTIONS.LEDGER_ENTRIES, e);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await db.put(COLLECTIONS.WEAVER_ACCOUNTS, acc);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await tx.insert(COLLECTIONS.WEAVER_ACCOUNTS, acc);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await tx.atomicUpdate(COLLECTIONS.WEAVER_ACCOUNTS, id, () => true, (c) => c);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: 'await db.remove("weaverAccounts", id);' }]).length, 1);
  assert.equal(scan([{ rel: LEDGER_OWNER, content: "await tx.put(COLLECTIONS.WEAVER_ACCOUNTS, acc);" }]).length, 1);
  assert.equal(scan([{ rel: LEDGER_OWNER, content: "await tx.remove(COLLECTIONS.WEAVER_ACCOUNTS, id);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await db.put(COLLECTIONS.LEDGER_ACCOUNTS, doc);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await db.insert(C.LEDGER_ACCOUNTS, doc);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await db.remove(COLLECTIONS.LEDGER_ACCOUNTS, id);" }]).length >= 1, true);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: 'await rawDb.collection("weaverAccounts").doc(id).set({ data: {} });' }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await postLedgerEntry(tx, e, { skipAccountDelta: true });" }]).length, 1);
});

test("Architecture guard: WEAVER_STOCK writes/deletes and stock capability are confined to kit/stockLock.ts (PR-10a)", async () => {
  const { lexJsTs } = await loadJsLexer();
  const STOCK_OWNER = "packages/cloud/src/kit/stockLock.ts";
  const DB_OWNER = "packages/cloud/src/kit/db.ts";
  const STOCK_TOK = `(?:(?:COLLECTIONS|C)\\.WEAVER_STOCK|["'\`]weaverStock["'\`])`;
  const ALL_MUTATE_OPS = `(?:put|update|remove|delete|atomicUpdate|casPatchDoc|mustCasPatchDoc|transitionDoc|mustTransitionDoc|atomicPatchStateDoc|atomicTransitionStateDoc)`;
  const ANY_WRITE_OPS = `(?:insert|${ALL_MUTATE_OPS})`;

  const STOCK_WRITE_OUTSIDE_RE = new RegExp(`\\b${ANY_WRITE_OPS}\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:[^,\\n)]+,\\s*)?${STOCK_TOK}`);
  const STOCK_MUTATE_IN_OWNER_RE = new RegExp(`\\b${ALL_MUTATE_OPS}\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:[^,\\n)]+,\\s*)?${STOCK_TOK}`);
  const RAW_SDK_STOCK_WRITE_RE = new RegExp(`\\.collection\\s*\\(\\s*${STOCK_TOK}\\s*\\)[\\s\\S]{0,120}\\.(?:add|set|update|remove)\\s*\\(`);
  const STOCK_CAP_CALL_RE = /\b(?:claimStockLockCapability|atomicMutateWeaverStockDoc)\s*\(/;

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      const isOwner = rel === STOCK_OWNER;
      const isDbOwner = rel === DB_OWNER;
      if (!isOwner && !isDbOwner && STOCK_WRITE_OUTSIDE_RE.test(clean)) {
        out.push(`${rel}: direct write/delete on COLLECTIONS.WEAVER_STOCK outside ${STOCK_OWNER}`);
      }
      if (isOwner && STOCK_MUTATE_IN_OWNER_RE.test(clean)) {
        out.push(`${rel}: forbidden put/remove/raw atomicUpdate on COLLECTIONS.WEAVER_STOCK inside ${STOCK_OWNER} (use atomicMutateWeaverStockDoc)`);
      }
      if (rel !== "packages/cloud/src/runtime/wxCloudAdapter.ts" && RAW_SDK_STOCK_WRITE_RE.test(clean)) {
        out.push(`${rel}: forbidden raw collection write on COLLECTIONS.WEAVER_STOCK`);
      }
      if (!isOwner && !isDbOwner && STOCK_CAP_CALL_RE.test(clean)) {
        out.push(`${rel}: forbidden stock capability call outside ${STOCK_OWNER}`);
      }
    }
    return out;
  };

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const realViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(realViolations, [], realViolations.join("\n"));

  // GREEN self-tests: legal owner insert/capability mutation and read-only lookups outside owner
  assert.equal(scan([{ rel: STOCK_OWNER, content: "const cap = claimStockLockCapability(); await tx.insert<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, s); await atomicMutateWeaverStockDoc(cap, tx, id, () => true, (d) => d);" }]).length, 0);
  assert.equal(scan([{ rel: "packages/cloud/src/services/governance.ts", content: "await db.get(COLLECTIONS.WEAVER_STOCK, id); await db.findWhere(COLLECTIONS.WEAVER_STOCK, { availableQty: { $gt: 0 } });" }]).length, 0);

  // RED self-tests: outside insert/put/atomicUpdate/remove, owner put/remove/raw atomicUpdate, raw SDK write, outside capability call
  assert.equal(scan([{ rel: "packages/cloud/src/services/catalogAdmin.ts", content: "await tx.put(COLLECTIONS.WEAVER_STOCK, s);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/governance.ts", content: "await tx.atomicUpdate<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, id, () => true, (c) => c);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await db.insert(COLLECTIONS.WEAVER_STOCK, s);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: 'await db.remove("weaverStock", id);' }]).length, 1);
  assert.equal(scan([{ rel: STOCK_OWNER, content: "await tx.put(COLLECTIONS.WEAVER_STOCK, s);" }]).length, 1);
  assert.equal(scan([{ rel: STOCK_OWNER, content: "await tx.remove(COLLECTIONS.WEAVER_STOCK, id);" }]).length, 1);
  assert.equal(scan([{ rel: STOCK_OWNER, content: "await tx.atomicUpdate(COLLECTIONS.WEAVER_STOCK, id, () => true, (c) => c);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: 'await rawDb.collection("weaverStock").doc(id).set({ data: {} });' }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "const cap = claimStockLockCapability(); await atomicMutateWeaverStockDoc(cap, tx, id, () => true, (c) => c);" }]).length, 1);
});

test("Architecture guard: DISPATCH_OFFERS state transitions and inserts are confined to sanctioned transactional entries (PR-10b)", async () => {
  const { lexJsTs } = await loadJsLexer();
  const TRANSITION_OWNER = "packages/cloud/src/kit/transition.ts";
  const DB_OWNER = "packages/cloud/src/kit/db.ts";
  const INSERT_OWNERS = new Set(["packages/cloud/src/services/dispatch.ts", "packages/cloud/src/services/catalogAdmin.ts"]);
  const PATCH_OWNER = "packages/cloud/src/services/governance.ts";
  const OFFER_TOK = `(?:(?:COLLECTIONS|C)\\.DISPATCH_OFFERS|["'\`]dispatchOffers["'\`])`;
  const MUTATE_OPS = `(?:put|update|remove|delete|atomicUpdate|casPatchDoc|mustCasPatchDoc|transitionStatus|transitionDoc|mustTransitionDoc|atomicSpecValidatedTransition|atomicTransitionStateDoc)`;

  const OFFER_MUTATE_OUTSIDE_RE = new RegExp(`\\b${MUTATE_OPS}\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:[^,\\n)]+,\\s*)?${OFFER_TOK}`);
  const OFFER_PATCH_RE = new RegExp(`\\batomicPatchStateDoc\\s*(?:<[^>]*>)?\\s*\\(\\s*[^,\\n)]+,\\s*${OFFER_TOK}`);
  const OFFER_INSERT_RE = new RegExp(`\\b([A-Za-z_$][\\w$]*)\\s*\\.\\s*insert\\s*(?:<[^>]*>)?\\s*\\(\\s*${OFFER_TOK}`, "g");
  const RAW_SDK_OFFER_WRITE_RE = new RegExp(`\\.collection\\s*\\(\\s*${OFFER_TOK}\\s*\\)[\\s\\S]{0,120}\\.(?:add|set|update|remove)\\s*\\(`);
  const LEGACY_OFFER_HELPER_RE = /\b(?:cancelPendingDispatchOfferTx|revokeActiveDispatchOfferTx)\b/;

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      const isTransitionOwner = rel === TRANSITION_OWNER;
      const isDbOwner = rel === DB_OWNER;
      if (!isTransitionOwner && !isDbOwner && OFFER_MUTATE_OUTSIDE_RE.test(clean)) {
        out.push(`${rel}: direct status/write mutation on COLLECTIONS.DISPATCH_OFFERS outside ${TRANSITION_OWNER}`);
      }
      if (rel !== PATCH_OWNER && OFFER_PATCH_RE.test(clean)) {
        out.push(`${rel}: atomicPatchStateDoc on COLLECTIONS.DISPATCH_OFFERS outside ${PATCH_OWNER}`);
      }
      for (const m of clean.matchAll(OFFER_INSERT_RE)) {
        const receiver = m[1];
        if (!INSERT_OWNERS.has(rel) || receiver !== "tx") {
          out.push(`${rel}: forbidden ${receiver}.insert on COLLECTIONS.DISPATCH_OFFERS (tx.insert allowed only in dispatch.ts/catalogAdmin.ts)`);
        }
      }
      if (rel !== "packages/cloud/src/runtime/wxCloudAdapter.ts" && RAW_SDK_OFFER_WRITE_RE.test(clean)) {
        out.push(`${rel}: forbidden raw collection write on COLLECTIONS.DISPATCH_OFFERS`);
      }
      if (LEGACY_OFFER_HELPER_RE.test(clean)) {
        out.push(`${rel}: legacy cancelPendingDispatchOfferTx/revokeActiveDispatchOfferTx reference forbidden`);
      }
    }
    return out;
  };

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const realViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(realViolations, [], realViolations.join("\n"));

  // GREEN self-tests
  assert.equal(scan([{ rel: TRANSITION_OWNER, content: "await atomicTransitionStateDoc(TRANSITION_CAP, tx, COLLECTIONS.DISPATCH_OFFERS, id, () => true, (d) => d);" }]).length, 0);
  assert.equal(scan([{ rel: "packages/cloud/src/services/dispatch.ts", content: "await tx.insert(COLLECTIONS.DISPATCH_OFFERS, offerDoc); await revokePackageActiveOfferTx(tx, pkg._id, 'cancelled', now);" }]).length, 0);
  assert.equal(scan([{ rel: PATCH_OWNER, content: "await atomicPatchStateDoc(db, COLLECTIONS.DISPATCH_OFFERS, id, () => true, (c) => ({ smsReminderSentAt: now, version: c.version + 1 }));" }]).length, 0);
  assert.equal(scan([{ rel: "packages/cloud/src/services/weaverPortalService.ts", content: "await getManyByIds(db, COLLECTIONS.DISPATCH_OFFERS, ids);" }]).length, 0);

  // RED self-tests
  assert.equal(scan([{ rel: "packages/cloud/src/services/dispatch.ts", content: "await transitionDoc(tx, COLLECTIONS.DISPATCH_OFFERS, off, 'cancelled', {}, now);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/dispatch.ts", content: "await mustTransitionDoc(tx, COLLECTIONS.DISPATCH_OFFERS, off, 'accepted', {}, now);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/dispatch.ts", content: "await db.insert(COLLECTIONS.DISPATCH_OFFERS, offerDoc);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await tx.insert(COLLECTIONS.DISPATCH_OFFERS, offerDoc);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await atomicPatchStateDoc(db, COLLECTIONS.DISPATCH_OFFERS, id, () => true, () => ({}));" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: 'await db.remove("dispatchOffers", id);' }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: 'await rawDb.collection("dispatchOffers").doc(id).update({ data: {} });' }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await cancelPendingDispatchOfferTx(tx, pkg._id, now, 1);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await revokeActiveDispatchOfferTx(tx, id, 'cancelled', now);" }]).length, 1);
});

test("Architecture guard: ORDER_PACKAGES cancellation transitions and partial-split insertion are confined to kit/orderLifecycle.ts (PR-13)", async () => {
  const { lexJsTs } = await loadJsLexer();
  const LIFECYCLE_OWNER = "packages/cloud/src/kit/orderLifecycle.ts";
  const TRANSITION_OWNER = "packages/cloud/src/kit/transition.ts";
  const PKG_TOK = `(?:(?:COLLECTIONS|C)\\.ORDER_PACKAGES|["'\`]orderPackages["'\`])`;
  const DIRECT_CANCEL_RE = new RegExp(
    `\\b(?:transitionDoc|mustTransitionDoc|transitionStatus)\\s*(?:<[^>]*>)?\\s*\\([^;]{0,220}${PKG_TOK}[^;]{0,180}["'\`](?:cancelled_full|cancelled_made)["'\`]`,
  );
  const REVERSAL_CAP_RE = /\b(?:claimPackageReversalCapability|transitionPackageCancellationTx)\b/;
  const LEGACY_SPLIT_INSERT_RE = /\binsertSplitCancelledPackageTx\b/;

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      const isAllowedOwner = rel === LIFECYCLE_OWNER || rel === TRANSITION_OWNER;
      if (!isAllowedOwner && DIRECT_CANCEL_RE.test(clean)) {
        out.push(`${rel}: direct ORDER_PACKAGES cancellation transition outside ${LIFECYCLE_OWNER}`);
      }
      if (!isAllowedOwner && REVERSAL_CAP_RE.test(clean)) {
        out.push(`${rel}: package reversal capability/transition primitive referenced outside ${LIFECYCLE_OWNER}/${TRANSITION_OWNER}`);
      }
      if (LEGACY_SPLIT_INSERT_RE.test(clean)) {
        out.push(`${rel}: legacy insertSplitCancelledPackageTx reference forbidden (use splitPackageForPartialReturnTx)`);
      }
    }
    return out;
  };

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const realViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(realViolations, [], realViolations.join("\n"));

  // GREEN self-tests
  assert.equal(scan([{ rel: LIFECYCLE_OWNER, content: "const cap = claimPackageReversalCapability(); await transitionPackageCancellationTx(cap, tx, pkg, 'cancelled_full', {}, now);" }]).length, 0);
  assert.equal(scan([{ rel: "packages/cloud/src/services/douyinCsv.ts", content: "await reversePackageInTx(tx, pkg, { toStatus: 'cancelled_full', nowUtcMs: now }); await splitPackageForPartialReturnTx(tx, pkg, slice, { splitStatus: 'cancelled_made', nowUtcMs: now });" }]).length, 0);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fulfillment.ts", content: "await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, 'shipped', {}, now);" }]).length, 0);

  // RED self-tests
  assert.equal(scan([{ rel: "packages/cloud/src/services/douyinCsv.ts", content: "await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, 'cancelled_full', {}, now);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/buyerMall.ts", content: "await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, 'cancelled_made', {}, now);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "const cap = claimPackageReversalCapability();" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: "await insertSplitCancelledPackageTx(tx, pkg, p);" }]).length, 1);
});

test("Architecture guard: clients (mp-weaver, mp-buyer, admin) never access CloudBase DB directly, mp-buyer never calls reviewer.*, and mp-buyer supports shared wx.cloud.Cloud init", async () => {
  const { lexJsTs } = await loadJsLexer();
  const DIRECT_DB_RE = /\b(?:wx\s*\.\s*cloud|cloud|tcb|cloudbase)\s*\.\s*database\s*\(/i;
  const REVIEWER_ACTION_RE = /["']reviewer\.[A-Za-z0-9_]+["']/;

  const scanClients = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      if (DIRECT_DB_RE.test(clean)) {
        out.push(`${rel}: forbidden direct CloudBase database() access from client (all DB I/O must go through wxtz-api cloud function)`);
      }
      if (rel.startsWith("packages/mp-buyer/") && REVIEWER_ACTION_RE.test(clean)) {
        out.push(`${rel}: forbidden reviewer.* action reference inside packages/mp-buyer (reviewer desk belongs strictly to packages/mp-weaver)`);
      }
    }
    return out;
  };

  // RED self-tests against real violation shapes
  assert.equal(scanClients([{ rel: "packages/mp-weaver/pages/home/index.ts", content: "const db = wx.cloud.database();" }]).length, 1);
  assert.equal(scanClients([{ rel: "packages/admin/src/console.js", content: "const db = cloudbase.database();" }]).length, 1);
  assert.equal(scanClients([{ rel: "packages/mp-buyer/pages/me/index.ts", content: 'callBuyerCloud("reviewer.next", {});' }]).length, 1);
  assert.equal(scanClients([{ rel: "packages/mp-weaver/pages/reviewer/index.ts", content: 'callReviewerCloud("reviewer.next", {});' }]).length, 0);

  const clientDirs = [
    path.join(ROOT, "packages/mp-weaver"),
    path.join(ROOT, "packages/mp-buyer"),
    path.join(ROOT, "packages/admin/src"),
  ];
  const clientFiles = clientDirs.flatMap((d) => walkFiles(d, new Set([".ts", ".js", ".wxml"]), new Set(["node_modules", "dist", "__tests__", "__repro__"])));
  const liveViolations = scanClients(
    clientFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })),
  );
  assert.deepEqual(liveViolations, [], liveViolations.join("\n"));

  // Shared CloudBase host invariant (AST): mp-buyer sharedPrimitives must call new wx.cloud.Cloud({ resourceAppid, resourceEnv }),
  // and mp-buyer/utils/cloud.ts must import exact initCloudRuntime and export initBuyerCloudRuntime forwarding gd unmodified.
  const { parseJsTsAst, walkAst } = (await import(pathToFileURL(path.join(ROOT, "scripts/audit/js-lexer.mjs")).href)) as {
    parseJsTsAst: (src: string, file: string, opts?: { sourceType?: string }) => {
      errors: unknown[];
      program: { body: Array<Record<string, unknown>> };
    };
    walkAst: (node: unknown, cb: (n: Record<string, unknown>) => void | false) => void;
  };
  const isMemberChain = (node: unknown, parts: readonly string[]): boolean => {
    let cur = node as Record<string, unknown> | undefined;
    for (let i = parts.length - 1; i >= 1; i--) {
      if (!cur || cur.type !== "MemberExpression" || cur.computed) return false;
      const prop = cur.property as Record<string, unknown> | undefined;
      if (!prop || prop.type !== "Identifier" || prop.name !== parts[i]) return false;
      cur = cur.object as Record<string, unknown> | undefined;
    }
    return Boolean(cur && cur.type === "Identifier" && cur.name === parts[0]);
  };
  const propKeyName = (prop: Record<string, unknown>): string | null => {
    if (prop.type !== "Property" || prop.computed) return null;
    const key = prop.key as Record<string, unknown> | undefined;
    return key?.type === "Identifier" ? String(key.name) : key?.type === "Literal" && typeof key.value === "string" ? key.value : null;
  };
  const hasSharedCloudInitAst = (src: string, label: string): boolean => {
    const parsed = parseJsTsAst(src, label, { sourceType: "module" });
    assert.equal(parsed.errors.length, 0, `${label} parse error`);
    let found = false;
    walkAst(parsed.program, (node) => {
      if (node.type !== "NewExpression" || !isMemberChain(node.callee, ["wx", "cloud", "Cloud"])) return;
      const args = Array.isArray(node.arguments) ? (node.arguments as Array<Record<string, unknown>>) : [];
      const first = args[0];
      if (!first || first.type !== "ObjectExpression") return;
      const keys = new Set((first.properties as Array<Record<string, unknown>>).map(propKeyName).filter(Boolean));
      if (keys.has("resourceAppid") && keys.has("resourceEnv")) found = true;
    });
    return found;
  };
  const delegatesInitBuyerCloudRuntimeAst = (src: string, label: string): boolean => {
    const parsed = parseJsTsAst(src, label, { sourceType: "module" });
    assert.equal(parsed.errors.length, 0, `${label} parse error`);
    const hasExactImport = parsed.program.body.some((stmt) => {
      if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") return false;
      if ((stmt.source as Record<string, unknown>)?.value !== "./sharedPrimitives") return false;
      return (stmt.specifiers as Array<Record<string, unknown>>).some((spec) => {
        if (spec.type !== "ImportSpecifier" || spec.importKind === "type") return false;
        const imported = spec.imported as Record<string, unknown> | undefined;
        const local = spec.local as Record<string, unknown> | undefined;
        return imported?.type === "Identifier" && imported.name === "initCloudRuntime" && local?.type === "Identifier" && local.name === "initCloudRuntime";
      });
    });
    if (!hasExactImport) return false;
    return parsed.program.body.some((stmt) => {
      if (stmt.type !== "ExportNamedDeclaration" || stmt.exportKind === "type") return false;
      const decl = stmt.declaration as Record<string, unknown> | undefined;
      if (!decl || decl.type !== "VariableDeclaration") return false;
      return (decl.declarations as Array<Record<string, unknown>>).some((d) => {
        const id = d.id as Record<string, unknown> | undefined;
        const init = d.init as Record<string, unknown> | undefined;
        if (id?.type !== "Identifier" || id.name !== "initBuyerCloudRuntime" || init?.type !== "ArrowFunctionExpression") return false;
        const params = init.params as Array<Record<string, unknown>>;
        if (params.length !== 1 || params[0]?.type !== "Identifier") return false;
        const body = init.body as Record<string, unknown> | undefined;
        if (!body || body.type !== "CallExpression") return false;
        const callee = body.callee as Record<string, unknown> | undefined;
        const args = body.arguments as Array<Record<string, unknown>>;
        return callee?.type === "Identifier" && callee.name === "initCloudRuntime" && args.length === 1 && args[0]?.type === "Identifier" && args[0].name === params[0].name;
      });
    });
  };

  assert.equal(hasSharedCloudInitAst("wx.cloud.init({ env: resourceEnv });", "neg-init.ts"), false);
  assert.equal(hasSharedCloudInitAst('const s = "new wx.cloud.Cloud({ resourceAppid, resourceEnv })";', "neg-str.ts"), false);
  assert.equal(delegatesInitBuyerCloudRuntimeAst('import { isRecord as initCloudRuntime } from "./sharedPrimitives";\nexport const initBuyerCloudRuntime = (gd: BuyerCloudRuntimeHost): void => initCloudRuntime(gd);', "neg-alias.ts"), false);
  assert.equal(delegatesInitBuyerCloudRuntimeAst('import { initCloudRuntime } from "./sharedPrimitives";\nexport const initBuyerCloudRuntime = (gd: BuyerCloudRuntimeHost): void => initCloudRuntime({ ...gd, cloudResourceAppid: "" });', "neg-strip.ts"), false);
  assert.equal(delegatesInitBuyerCloudRuntimeAst('import { initCloudRuntime } from "./sharedPrimitives";\nconst initBuyerCloudRuntime = (gd: BuyerCloudRuntimeHost): void => initCloudRuntime(gd);', "neg-unexported.ts"), false);

  const buyerPrimPath = path.join(ROOT, "packages/mp-buyer/utils/sharedPrimitives.ts");
  const buyerCloudPath = path.join(ROOT, "packages/mp-buyer/utils/cloud.ts");
  assert.equal(
    hasSharedCloudInitAst(fs.readFileSync(buyerPrimPath, "utf8"), buyerPrimPath),
    true,
    "packages/mp-buyer/utils/sharedPrimitives.ts must initialize shared CloudBase env via new wx.cloud.Cloud({ resourceAppid, resourceEnv })",
  );
  assert.equal(
    delegatesInitBuyerCloudRuntimeAst(fs.readFileSync(buyerCloudPath, "utf8"), buyerCloudPath),
    true,
    "packages/mp-buyer/utils/cloud.ts must import exact initCloudRuntime from ./sharedPrimitives and export initBuyerCloudRuntime forwarding its host arg unmodified",
  );
});

test("Architecture guard: shared CLOUD_INDEX_SPEC validates all 30 collections (incl. BAG_STICKERS.idx_batchId) and rejects duplicate key-tuples (IndexOptionsConflict)", () => {
  assert.strictEqual(ENSURE_INDEX_SPEC, CLOUD_INDEX_SPEC, "scripts/ensure-indexes.mjs must re-export @wxtz/shared CLOUD_INDEX_SPEC");

  const summary = validateIndexSpec();
  assert.equal(summary.ok, true);
  assert.equal(summary.collectionCount, 30);
  assert.ok(summary.totalIndexes >= 99, `Expected >=99 indexes across 30 collections, got ${summary.totalIndexes}`);

  const bagBatchIdx = CLOUD_INDEX_SPEC[COLLECTIONS.BAG_STICKERS].find((idx) => idx.name === "idx_batchId");
  assert.ok(bagBatchIdx, "BAG_STICKERS must declare idx_batchId to cover batchId queries");
  assert.deepEqual(bagBatchIdx.keys, [{ field: "batchId", direction: 1 }]);
  assert.equal(bagBatchIdx.sparse, true);

  // Compile-time literal preservation check for IndexedFieldFor<C>
  const indexedBagField: IndexedFieldFor<typeof COLLECTIONS.BAG_STICKERS> = "batchId";
  assert.equal(indexedBagField, "batchId");

  // Duplicate key-tuple fixture must throw IndexOptionsConflict naming collection + both index names
  const dupFixture = {
    ...CLOUD_INDEX_SPEC,
    [COLLECTIONS.BAG_STICKERS]: [
      ...CLOUD_INDEX_SPEC[COLLECTIONS.BAG_STICKERS],
      { name: "idx_batchId_conflict", keys: [{ field: "batchId", direction: 1 }] as const },
    ],
  };
  assert.throws(
    () => validateIndexSpec(dupFixture),
    /Duplicate index key tuple \(batchId:1\) in bagStickers: idx_batchId vs idx_batchId_conflict \(IndexOptionsConflict\)/,
  );
});

test("Architecture guard: packages/admin/src/douyinCsvParse.js never hand-rolls /_\\d+$/ synthetic-child suffix checks", async () => {
  const { lexJsTs } = await loadJsLexer();
  const INLINE_SUFFIX_RE = /\/_\\d\+\$\//;
  const REGEXP_CTOR_SUFFIX_RE = /\bnew\s+RegExp\s*\([^)]*_\\\\d\+\$/ ;
  const LOCAL_SUFFIX_DEF_RE = /\b(?:function\s+(?:strip|has)SyntheticChildSuffix|const\s+(?:strip|has)SyntheticChildSuffix\s*=)/;
  const USES_SUFFIX_HELPER_RE = /\b(?:strip|has)SyntheticChildSuffix\s*\(/;
  const SHARED_SUFFIX_IMPORT_RE = /import\s*\{[^}]*\b(?:strip|has)SyntheticChildSuffix\b[^}]*\}\s*from\s*["'](?:\.\/sharedDoudianRules\.js|@wxtz\/shared)["']/;

  const scanAdminCsv = (rel: string, rawSrc: string): string[] => {
    const out: string[] = [];
    const { codeNoComments } = lexJsTs(rawSrc);
    if (INLINE_SUFFIX_RE.test(codeNoComments) || REGEXP_CTOR_SUFFIX_RE.test(codeNoComments)) {
      out.push(`${rel}: inline /_\\d+$/ synthetic-child suffix regex — import from ./sharedDoudianRules.js or @wxtz/shared instead`);
    }
    if (LOCAL_SUFFIX_DEF_RE.test(codeNoComments)) {
      out.push(`${rel}: local synthetic-child suffix helper definition — import from ./sharedDoudianRules.js or @wxtz/shared instead`);
    }
    if (USES_SUFFIX_HELPER_RE.test(codeNoComments) && !SHARED_SUFFIX_IMPORT_RE.test(codeNoComments)) {
      out.push(`${rel}: uses synthetic-child suffix helper without importing from ./sharedDoudianRules.js or @wxtz/shared`);
    }
    return out;
  };

  // RED proofs
  assert.ok(scanAdminCsv("packages/admin/src/douyinCsvParse.js", `const id = raw.replace(/_\\d+$/, "");`).length === 1);
  assert.ok(scanAdminCsv("packages/admin/src/douyinCsvParse.js", `const isSyn = /_\\d+$/.test(raw);`).length === 1);
  assert.ok(scanAdminCsv("packages/admin/src/douyinCsvParse.js", `const stripSyntheticChildSuffix = (s) => s; stripSyntheticChildSuffix(raw);`).length >= 1);
  assert.ok(scanAdminCsv("packages/admin/src/douyinCsvParse.js", `const cleanId = stripSyntheticChildSuffix(raw);`).length === 1);

  // GREEN proof when imported from ./sharedDoudianRules.js
  assert.deepEqual(
    scanAdminCsv(
      "packages/admin/src/douyinCsvParse.js",
      `import { stripSyntheticChildSuffix } from "./sharedDoudianRules.js";\nconst cleanId = stripSyntheticChildSuffix(raw);`,
    ),
    [],
  );

  // Live check on packages/admin/src/douyinCsvParse.js
  const rel = "packages/admin/src/sharedDoudianCsvParse.js";
  const liveSrc = fs.readFileSync(path.join(ROOT, rel), "utf8");
  assert.deepEqual(scanAdminCsv(rel, liveSrc), []);
});

test("Architecture guard: .github/workflows/verify.yml keeps stable Ruleset job names without hardcoded gate counts", () => {
  const workflowPath = path.join(ROOT, ".github/workflows/verify.yml");
  const raw = fs.readFileSync(workflowPath, "utf8");
  const jobNames = [...raw.matchAll(/^ {4}name:\s*(.+?)\s*$/gm)].map((m) => m[1] ?? "");
  const expectedStableNames = [
    "全仓门禁、严格单测与压测仿真",
    "云函数构建与 Node 20.19 产物冒烟",
    "抖店发件/撤件/换快递 TLA+ 形式化校验",
  ];
  assert.deepEqual(
    jobNames,
    expectedStableNames,
    "CI job names in .github/workflows/verify.yml are bound to GitHub Ruleset main-pr-ci-guard; keep them stable and free of mutable gate counts",
  );
  for (const name of jobNames) {
    assert.equal(/\d+\s*道门禁/.test(name), false, `Job name "${name}" must not hardcode a mutable gate count`);
  }
});

test("Architecture guard: admin_device_session prefix stays single-sourced in kit/config.ts and parser in kit/resilience.ts", () => {
  const ownerRel = "packages/cloud/src/kit/config.ts";
  const scanFile = (rel: string, src: string): string[] => {
    if (rel === ownerRel) return [];
    if (/["'`]admin_device_session:/.test(src)) {
      return [
        `${rel}: duplicate "admin_device_session:" prefix literal — import ADMIN_DEVICE_SESSION_PREFIX from kit/config.ts (or kit/resilience.ts) and parseAdminDeviceSessionDoc / isActiveAdminDeviceSession from kit/resilience.ts instead`,
      ];
    }
    return [];
  };

  // RED proof on real past duplicate from routeAuth.ts before unification
  assert.equal(
    scanFile("packages/cloud/src/kit/routeAuth.ts", 'const ADMIN_DEVICE_SESSION_PREFIX = "admin_device_session:";').length,
    1,
  );
  assert.deepEqual(scanFile(ownerRel, 'export const ADMIN_DEVICE_SESSION_PREFIX = "admin_device_session:";'), []);

  const cloudFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const violations: string[] = [];
  for (const abs of cloudFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    violations.push(...scanFile(rel, fs.readFileSync(abs, "utf8")));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("Architecture guard: cronJob_* and dispatchTickLock writes are confined to kit/db.ts lease helpers (PR-05)", async () => {
  const { lexJsTs } = await loadJsLexer();
  const DIRECT_LEASE_WRITE_RE =
    /\b(?:put|insert|atomicUpdate|remove)\s*(?:<[^>]*>)?\s*\(\s*(?:COLLECTIONS|C)\.CONFIG\s*,\s*(?:\{[\s\S]{0,160}_id\s*:\s*)?(?:["'`]cronJob_|["'`]dispatchTickLock["'`]|DISPATCH_TICK_LOCK_ID\b)/;
  const MERGE_LEASE_RE = /\bmergeSystemConfig\s*\(\s*[^,]+,\s*(?:["'`]cronJob_|["'`]dispatchTickLock["'`]|DISPATCH_TICK_LOCK_ID\b)/;
  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      if (rel === "packages/cloud/src/kit/db.ts") continue;
      const clean = lexJsTs(content).codeNoComments;
      if (DIRECT_LEASE_WRITE_RE.test(clean) || MERGE_LEASE_RE.test(clean)) {
        out.push(`${rel}: forbidden direct write to cronJob_* / dispatchTickLock outside packages/cloud/src/kit/db.ts`);
      }
    }
    return out;
  };

  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: 'await db.put(COLLECTIONS.CONFIG, { _id: "cronJob_dispatchTick", value: {}, updatedAt: 1 });' }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: 'await db.atomicUpdate(COLLECTIONS.CONFIG, DISPATCH_TICK_LOCK_ID, () => true, (d) => d);' }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: 'await mergeSystemConfig(db, "cronJob_fiveMinuteWatchdog", {}, 1, undefined, "system_cron");' }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/kit/db.ts", content: 'await raw.atomicUpdate(COLLECTIONS.CONFIG, "dispatchTickLock", () => true, (d) => d);' }]).length, 0);

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const liveViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(liveViolations, [], liveViolations.join("\n"));
});

test("Architecture guard: PHOTO_REVIEWS and REVIEW_DECISIONS writes stay confined to PR-11a QC boundary", async () => {
  const { lexJsTs } = await loadJsLexer();
  const PHOTO_TOK = `(?:COLLECTIONS|C)\\.PHOTO_REVIEWS|["'\`]photoReviews["'\`]`;
  const DEC_TOK = `(?:COLLECTIONS|C)\\.REVIEW_DECISIONS|["'\`]reviewDecisions["'\`]`;
  const DIRECT_PHOTO_INSERT_RE = new RegExp(`\\binsert\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:${PHOTO_TOK})`);
  const DIRECT_PHOTO_TRANS_RE = new RegExp(`\\b(?:transitionDoc|mustTransitionDoc|transitionStatus)\\s*(?:<[^>]*>)?\\s*\\([^;]{0,120}(?:${PHOTO_TOK})`);
  const PHOTO_HELPER_TRANS_RE = /\btransitionPhotoReviewTx\s*\(/;
  const DEC_INSERT_RE = new RegExp(`\\binsert\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:${DEC_TOK})`);
  const DEC_MUTATE_RE = new RegExp(`\\b(?:put|update|remove|delete|atomicUpdate)\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:${DEC_TOK})`);
  const PHOTO_TRANS_OWNERS = new Set([
    "packages/cloud/src/kit/transition.ts",
    "packages/cloud/src/kit/orderLifecycle.ts",
    "packages/cloud/src/kit/funnelTransition.ts",
    "packages/cloud/src/services/fulfillment/photoReviewOps.ts",
  ]);
  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      if (rel !== "packages/cloud/src/kit/transition.ts" && DIRECT_PHOTO_INSERT_RE.test(clean)) {
        out.push(`${rel}: direct PHOTO_REVIEWS insert outside insertPhotoReviewTx in kit/transition.ts`);
      }
      if (rel !== "packages/cloud/src/kit/transition.ts" && DIRECT_PHOTO_TRANS_RE.test(clean)) {
        out.push(`${rel}: direct generic PHOTO_REVIEWS transition outside kit/transition.ts`);
      }
      if (!PHOTO_TRANS_OWNERS.has(rel) && PHOTO_HELPER_TRANS_RE.test(clean)) {
        out.push(`${rel}: transitionPhotoReviewTx called outside authorized QC owners`);
      }
      if (rel !== "packages/cloud/src/services/fulfillment/photoReviewOps.ts" && DEC_INSERT_RE.test(clean)) {
        out.push(`${rel}: REVIEW_DECISIONS insert outside photoReviewOps.ts`);
      }
      if (DEC_MUTATE_RE.test(clean)) {
        out.push(`${rel}: forbidden REVIEW_DECISIONS put/atomicUpdate/remove`);
      }
    }
    return out;
  };

  // GREEN self-tests
  assert.equal(scan([{ rel: "packages/cloud/src/kit/transition.ts", content: "await tx.insert(COLLECTIONS.PHOTO_REVIEWS, doc);" }]).length, 0);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fulfillment/photoReviewOps.ts", content: "await tx.insert(COLLECTIONS.REVIEW_DECISIONS, dec); await transitionPhotoReviewTx(tx, rev, 'approved', {}, now);" }]).length, 0);
  // RED self-tests
  assert.equal(scan([{ rel: "packages/cloud/src/services/funnel.ts", content: "await tx.insert(COLLECTIONS.PHOTO_REVIEWS, doc);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/adminConsoleService.ts", content: "await transitionDoc(db, C.PHOTO_REVIEWS, rev, 'approved', {}, now);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/dispatch.ts", content: "await transitionPhotoReviewTx(tx, rev, 'approved', {}, now);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fulfillment.ts", content: "await tx.insert(COLLECTIONS.REVIEW_DECISIONS, dec);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fulfillment/photoReviewOps.ts", content: "await tx.put(COLLECTIONS.REVIEW_DECISIONS, dec);" }]).length, 1);

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const liveViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(liveViolations, [], liveViolations.join("\n"));
});

test("Architecture guard: shipment lineage merging/generation parsing and completedOrderCount writes stay confined to PR-11b boundaries", async () => {
  const { lexJsTs } = await loadJsLexer();
  const INLINE_VOIDED_SET_RE = /\bvoidedTrackingNos\s*:\s*\[\s*\.\.\.\s*new\s+Set\s*\(/;
  const INLINE_GEN_RE = /\/_r\(\\d\+\)\$\//;
  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      if (rel !== "packages/cloud/src/kit/orderLifecycle.ts") {
        if (INLINE_VOIDED_SET_RE.test(clean)) out.push(`${rel}: hand-rolled voidedTrackingNos Set merge — use voidedTrackingPatch / mergeVoidedTrackingNos in kit/orderLifecycle.ts`);
        if (INLINE_GEN_RE.test(clean)) out.push(`${rel}: inline /_r(\\d+)$/ generation regex — use parsePickupGeneration / isStaleCourierCallback in kit/orderLifecycle.ts`);
      }
      if (rel !== "packages/cloud/src/kit/speed.ts") {
        for (const m of clean.matchAll(/\bcompletedOrderCount\s*:\s*([^,}\n]+)/g)) {
          const expr = (m[1] ?? "").trim();
          const isProfilePreserve = rel === "packages/cloud/src/services/catalogAdmin.ts" && /^cur\.completedOrderCount\s*\?\?\s*userDoc\.completedOrderCount\s*\?\?\s*0$/.test(expr);
          if (!isProfilePreserve) out.push(`${rel}: direct completedOrderCount write (${expr}) outside kit/speed.ts`);
        }
      }
    }
    return out;
  };

  assert.equal(scan([{ rel: "packages/cloud/src/kit/orderLifecycle.ts", content: "const m = /_r(\\d+)$/.exec(s); const p = { voidedTrackingNos: [...new Set([])] };" }]).length, 0);
  assert.equal(scan([{ rel: "packages/cloud/src/kit/speed.ts", content: "return { ...u, completedOrderCount: nextCount };" }]).length, 0);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fulfillment.ts", content: "const p = { voidedTrackingNos: [...new Set([...(s.voidedTrackingNos ?? []), s.trackingNo])] };" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts", content: "const m = /_r(\\d+)$/.exec(id);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fulfillment.ts", content: "return { ...u, completedOrderCount: (u.completedOrderCount ?? 0) + 1 };" }]).length, 1);

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const liveViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(liveViolations, [], liveViolations.join("\n"));
});

test("Architecture guard: PAYMENTS status transitions and direct put/remove/atomicUpdate stay confined to kit/transition.ts (PR-12a)", async () => {
  const { lexJsTs } = await loadJsLexer();
  const PAY_TOK = `(?:COLLECTIONS|C)\\.PAYMENTS|["'\`]payments["'\`]`;
  const DIRECT_PAY_WRITE_RE = new RegExp(`\\b(?:put|remove|delete|atomicUpdate)\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:${PAY_TOK})`);
  const RAW_SDK_PAY_WRITE_RE = new RegExp(`\\.collection\\s*\\(\\s*(?:${PAY_TOK})\\s*\\)[\\s\\S]{0,120}\\.(?:set|update|remove)\\s*\\(`);
  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      if (rel !== "packages/cloud/src/kit/db.ts" && DIRECT_PAY_WRITE_RE.test(clean)) {
        out.push(`${rel}: direct put/remove/atomicUpdate on COLLECTIONS.PAYMENTS forbidden (use transitionPaymentStatus or atomicPatchStateDoc)`);
      }
      if (rel !== "packages/cloud/src/runtime/wxCloudAdapter.ts" && RAW_SDK_PAY_WRITE_RE.test(clean)) {
        out.push(`${rel}: raw SDK write on COLLECTIONS.PAYMENTS forbidden`);
      }
    }
    return out;
  };

  assert.equal(scan([{ rel: "packages/cloud/src/services/buyerMall.ts", content: "await transitionPaymentStatus(tx, payId, 'paid', (c) => c.status === 'init'); await tx.insert(COLLECTIONS.PAYMENTS, doc);" }]).length, 0);
  assert.equal(scan([{ rel: "packages/cloud/src/services/buyerPortalService.ts", content: "await atomicPatchStateDoc(db, COLLECTIONS.PAYMENTS, id, (c) => c.status === 'init', () => ({ prepayId: 'p1' }));" }]).length, 0);
  assert.equal(scan([{ rel: "packages/cloud/src/services/buyerMall.ts", content: "await tx.put(COLLECTIONS.PAYMENTS, paymentDoc);" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/buyerMall/sweeps.ts", content: "await tx.atomicUpdate(COLLECTIONS.PAYMENTS, id, (c) => c.status === 'init', (c) => ({ ...c, status: 'closed' }));" }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: 'await db.remove("payments", id);' }]).length, 1);
  assert.equal(scan([{ rel: "packages/cloud/src/services/fake.ts", content: 'await rawDb.collection("payments").doc(id).set({ data: {} });' }]).length, 1);

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const liveViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(liveViolations, [], liveViolations.join("\n"));
});

test("Architecture guard: EXTERNAL_ORDER_INDEX reads/writes and purpose checks stay confined to PR-12b unified boundary", async () => {
  const { lexJsTs } = await loadJsLexer();
  const EXT_ANY_RE = /\bEXTERNAL_ORDER_INDEX\b|["'`]externalOrderIndex["'`]/;
  const EXT_WRITE_RE = /\b(?:insert|put|atomicUpdate|remove|delete)\s*(?:<[\s\S]*?>)?\s*\([\s\S]{0,200}(?:EXTERNAL_ORDER_INDEX|["'`]externalOrderIndex["'`])/;
  const RAW_SDK_EXT_MUT_RE = /\.collection\s*\([\s\S]{0,80}(?:EXTERNAL_ORDER_INDEX|["'`]externalOrderIndex["'`])[\s\S]{0,160}\.(?:add|set|update|remove|get)\s*\(/;
  const PURPOSE_FIELD_RE = /\b(?:returnStationResale|indexPurpose)\b/;
  const EXT_TOKEN_OWNERS = new Set([
    "packages/cloud/src/kit/orderLifecycle.ts",
    "packages/cloud/src/services/douyinCsv/shared.ts",
    "packages/cloud/src/kit/inMemoryDb.ts",
    "packages/cloud/src/kit/worldInvariants.ts",
    "packages/cloud/src/kit/txInvariantCage.ts",
    "packages/cloud/src/runtime/wxCloudAdapter.ts",
  ]);
  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      if (!EXT_TOKEN_OWNERS.has(rel) && EXT_ANY_RE.test(clean)) {
        out.push(`${rel}: direct EXTERNAL_ORDER_INDEX reference forbidden outside PR-12b boundary`);
      }
      if (rel === "packages/cloud/src/services/douyinCsv/shared.ts" && (EXT_WRITE_RE.test(clean) || RAW_SDK_EXT_MUT_RE.test(clean))) {
        out.push(`${rel}: EXTERNAL_ORDER_INDEX write/raw-SDK access forbidden in douyinCsv/shared.ts`);
      }
      if (rel !== "packages/cloud/src/runtime/wxCloudAdapter.ts" && RAW_SDK_EXT_MUT_RE.test(clean)) {
        out.push(`${rel}: raw SDK access on EXTERNAL_ORDER_INDEX forbidden`);
      }
      if (rel !== "packages/cloud/src/kit/orderLifecycle.ts" && rel !== "packages/cloud/src/kit/txInvariantCage.ts" && PURPOSE_FIELD_RE.test(clean)) {
        out.push(`${rel}: scattered returnStationResale / indexPurpose access forbidden outside kit/orderLifecycle.ts and kit/txInvariantCage.ts`);
      }
    }
    return out;
  };

  const allowedEntries = [
    { rel: "packages/cloud/src/kit/orderLifecycle.ts", content: "await tx.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, doc); const ok = doc.indexPurpose === 'fulfillment' && !doc.returnStationResale;" },
    { rel: "packages/cloud/src/services/douyinCsv/shared.ts", content: 'await findWhereChunked<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, "parentExternalOrderId", missedIds);' },
    { rel: "packages/cloud/src/services/douyinCsv/logisticsSync.ts", content: "const r = await resolveDouyinExternalOrderIndices(db, ids);" },
  ];
  for (const entry of allowedEntries) assert.equal(scan([entry]).length, 0);

  const forbiddenEntries = [
    { rel: "packages/cloud/src/services/douyinCsv.ts", content: "await tx.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxDoc);" },
    { rel: "packages/cloud/src/services/adminConsoleService.ts", content: "await db.put<Readonly<ExternalOrderIndexDoc>>(C.EXTERNAL_ORDER_INDEX, idxDoc);" },
    { rel: "packages/cloud/src/services/douyinCsv/dispatchQueue.ts", content: "await findFirst(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, { packageId });" },
    { rel: "packages/cloud/src/services/buyerMall/helpers.ts", content: "const { EXTERNAL_ORDER_INDEX } = COLLECTIONS; await getManyByIds(db, EXTERNAL_ORDER_INDEX, keys);" },
    { rel: "packages/cloud/src/services/douyinCsv/logisticsSync.ts", content: "const { returnStationResale } = idx;" },
    { rel: "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts", content: 'if ("indexPurpose" in idx || Reflect.get(idx, "returnStationResale")) return;' },
    { rel: "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts", content: 'const p = idx["indexPurpose"];' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await rawDb.collection("externalOrderIndex").add({ data: {} });' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await rawDb.collection("externalOrderIndex").doc(id).get();' },
    { rel: "packages/cloud/src/services/douyinCsv/shared.ts", content: "await tx.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxDoc);" },
  ];
  for (const entry of forbiddenEntries) assert.ok(scan([entry]).length >= 1, `expected violation for ${entry.rel}: ${entry.content}`);

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const liveViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(liveViolations, [], liveViolations.join("\n"));
});

test("Architecture guard: SETTLEMENT_BATCHES writes, transitions, and settlementBatchLock stay confined to PR-09b boundary", async () => {
  const { lexJsTs } = await loadJsLexer();
  const SUPPLY_OWNER = "packages/cloud/src/services/supplyAndPayout.ts";
  const TRANSITION_OWNER = "packages/cloud/src/kit/transition.ts";
  const DB_OWNER = "packages/cloud/src/kit/db.ts";
  const BATCH_READ_OWNERS = new Set([
    SUPPLY_OWNER,
    TRANSITION_OWNER,
    DB_OWNER,
    "packages/cloud/src/kit/inMemoryDb.ts",
    "packages/cloud/src/kit/resilience.ts",
    "packages/cloud/src/kit/stateWatch.ts",
    "packages/cloud/src/kit/worldInvariants.ts",
    "packages/cloud/src/kit/txInvariantCage.ts",
    "packages/cloud/src/runtime/wxCloudAdapter.ts",
    "packages/cloud/src/services/adminConsoleService.ts",
  ]);
  const LOCK_OWNERS = new Set([SUPPLY_OWNER, "packages/cloud/src/kit/config.ts"]);
  const BATCH_TOK = `(?:(?:COLLECTIONS|C)\\.SETTLEMENT_BATCHES|\\bSETTLEMENT_BATCHES\\b|["'\`]settlementBatches["'\`])`;
  const DIRECT_BATCH_MUTATE_RE = new RegExp(`\\b(?:put|remove|delete|atomicUpdate|transitionStatus|transitionDoc|mustTransitionDoc|atomicSpecValidatedTransition)\\s*(?:<[^;()]*?>)?\\s*\\([^;]{0,160}${BATCH_TOK}`);
  const BATCH_WRITE_OUTSIDE_RE = new RegExp(`\\b(?:insert|atomicPatchStateDoc)\\s*(?:<[^;()]*?>)?\\s*\\([^;]{0,160}${BATCH_TOK}`);
  const BATCH_ANY_TOKEN_RE = new RegExp(BATCH_TOK);
  const BATCH_TRANS_CALL_RE = /\btransitionSettlementBatchStatus\s*\(/;
  const RAW_SDK_BATCH_WRITE_RE = new RegExp(`\\.collection\\s*\\([^;]{0,80}${BATCH_TOK}[^;]{0,140}\\.(?:add|set|update|remove)\\s*\\(`);
  const LOCK_TOKEN_RE = /["'`]settlementBatchLock["'`]|\bSETTLEMENT_LOCK_ID\b/;

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      if (rel !== DB_OWNER && DIRECT_BATCH_MUTATE_RE.test(clean)) {
        out.push(`${rel}: direct put/remove/atomicUpdate or generic transition on COLLECTIONS.SETTLEMENT_BATCHES forbidden (use transitionSettlementBatchStatus or atomicPatchStateDoc)`);
      }
      if (rel !== SUPPLY_OWNER && rel !== DB_OWNER && BATCH_WRITE_OUTSIDE_RE.test(clean)) {
        out.push(`${rel}: SETTLEMENT_BATCHES insert/atomicPatchStateDoc forbidden outside ${SUPPLY_OWNER}`);
      }
      if (!BATCH_READ_OWNERS.has(rel) && BATCH_ANY_TOKEN_RE.test(clean)) {
        out.push(`${rel}: unauthorized SETTLEMENT_BATCHES collection reference outside PR-09b boundary`);
      }
      if (rel !== SUPPLY_OWNER && rel !== TRANSITION_OWNER && BATCH_TRANS_CALL_RE.test(clean)) {
        out.push(`${rel}: transitionSettlementBatchStatus call forbidden outside ${SUPPLY_OWNER}`);
      }
      if (rel !== "packages/cloud/src/runtime/wxCloudAdapter.ts" && RAW_SDK_BATCH_WRITE_RE.test(clean)) {
        out.push(`${rel}: raw SDK write on COLLECTIONS.SETTLEMENT_BATCHES forbidden`);
      }
      if (!LOCK_OWNERS.has(rel) && LOCK_TOKEN_RE.test(clean)) {
        out.push(`${rel}: settlementBatchLock reference forbidden outside ${SUPPLY_OWNER} / kit/config.ts`);
      }
    }
    return out;
  };

  assert.equal(scan([{ rel: SUPPLY_OWNER, content: "await tx.insert(COLLECTIONS.SETTLEMENT_BATCHES, doc); await transitionSettlementBatchStatus(tx, id, 'paid', () => true); await atomicPatchStateDoc(db, COLLECTIONS.SETTLEMENT_BATCHES, id, () => true, () => ({ confirmLeaseOwner: undefined })); await tx.put(COLLECTIONS.CONFIG, { _id: SETTLEMENT_LOCK_ID, activeBatchId: id, value: {}, updatedAt: 1 });" }]).length, 0);
  assert.equal(scan([{ rel: "packages/cloud/src/services/adminConsoleService.ts", content: "await db.findWhere(C.SETTLEMENT_BATCHES, { status: { $in: ['exported', 'confirming'] } });" }]).length, 0);

  const forbiddenCases = [
    { rel: SUPPLY_OWNER, content: "await tx.put(COLLECTIONS.SETTLEMENT_BATCHES, nextBatch);" },
    { rel: SUPPLY_OWNER, content: "await tx.put<Readonly<SettlementBatchDoc>>(COLLECTIONS.SETTLEMENT_BATCHES, nextBatch);" },
    { rel: SUPPLY_OWNER, content: "await db.atomicUpdate(COLLECTIONS.SETTLEMENT_BATCHES, id, () => true, (b) => b);" },
    { rel: SUPPLY_OWNER, content: "await transitionStatus(db, COLLECTIONS.SETTLEMENT_BATCHES, id, spec, 'exported', 'paid', 1);" },
    { rel: SUPPLY_OWNER, content: "await atomicSpecValidatedTransition(db, COLLECTIONS.SETTLEMENT_BATCHES, id, () => true, (b) => b);" },
    { rel: "packages/cloud/src/services/fake.ts", content: "await tx.insert<Readonly<SettlementBatchDoc>>(COLLECTIONS.SETTLEMENT_BATCHES, doc);" },
    { rel: "packages/cloud/src/services/fake.ts", content: "await atomicPatchStateDoc(getTx(), COLLECTIONS.SETTLEMENT_BATCHES, id, () => true, () => ({}));" },
    { rel: "packages/cloud/src/services/fake.ts", content: "const { SETTLEMENT_BATCHES } = COLLECTIONS; await db.get(SETTLEMENT_BATCHES, id);" },
    { rel: "packages/cloud/src/services/fake.ts", content: "await transitionSettlementBatchStatus(tx, id, 'voided', () => true);" },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await db.remove("settlementBatches", id);' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await rawDb.collection("settlementBatches").doc(id).set({ data: {} });' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await tx.put<Record<string, unknown>>(COLLECTIONS.CONFIG, { _id: "settlementBatchLock", value: {}, updatedAt: 1 });' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await db.remove("config", "settlementBatchLock");' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await rawDb.collection(COLLECTIONS.CONFIG).doc("settlementBatchLock").set({ data: {} });' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'const lockDoc = { _id: "settlementBatchLock", value: {} }; await tx.put(COLLECTIONS.CONFIG, lockDoc);' },
  ];
  for (const c of forbiddenCases) assert.ok(scan([c]).length >= 1, `expected violation for ${c.rel}: ${c.content}`);

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const liveViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(liveViolations, [], liveViolations.join("\n"));
});

test("Architecture guard: ORDER_PACKAGES orderIds/externalOrderIds detachment stays in kit/orderLifecycle.ts, CAS helpers never discard upd.doc for stale spread, and aftersale refund/resale boundaries enforce channel isolation (#68/#76/#87)", async () => {
  const { lexJsTs } = await loadJsLexer();
  const LIFECYCLE_OWNER = "packages/cloud/src/kit/orderLifecycle.ts";
  const HELPERS_FILE = "packages/cloud/src/services/buyerMall/helpers.ts";
  const RESALE_FILE = "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts";
  const PKG_TOK = `(?:(?:COLLECTIONS|C)\\.ORDER_PACKAGES|["'\`]orderPackages["'\`])`;
  const ORDER_KEY_PROP = `[{,]\\s*(?:orderIds|externalOrderIds)\\s*(?::|[,}\\n])`;
  const ADHOC_PKG_ORDER_PATCH_RE = new RegExp(
    `\\b(?:casPatchDoc|mustCasPatchDoc|atomicPatchStateDoc|transitionDoc|mustTransitionDoc|transitionOrPatchPkgTx|atomicSpecValidatedTransition)\\s*(?:<[^;()]*?>)?\\s*\\([^;]{0,240}${PKG_TOK}[^;]{0,420}${ORDER_KEY_PROP}`,
  );
  const ADHOC_WRAPPER_ORDER_PATCH_RE = new RegExp(`\\btransitionOrPatchPkgTx\\s*\\([^;]{0,420}${ORDER_KEY_PROP}`);
  const STALE_CAS_SPREAD_RE = /\b(\w+)\.(?:updated|moved)\s*&&\s*\1\.doc\s*\?\s*\1\.doc\s*:\s*\{\s*\.\.\.|\b(\w+)\.doc\s*&&\s*\2\.(?:updated|moved)\s*\?\s*\2\.doc\s*:\s*\{\s*\.\.\.|if\s*\(\s*(?:(\w+)\.(?:updated|moved)\s*&&\s*\3\.doc|(\w+)\.doc\s*&&\s*\4\.(?:updated|moved))\s*\)\s*return\s+(?:\3|\4)\.doc\s*;\s*return\s*\{\s*\.\.\./;

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      const isDouyinMergeAppend = rel === "packages/cloud/src/services/douyinCsv.ts" && /orderIds\s*:\s*\[\s*\.\.\.cur\.orderIds\s*,\s*ordId\s*\]/.test(clean) && !/\b(?:casPatchDoc|mustCasPatchDoc|atomicPatchStateDoc|transitionDoc|mustTransitionDoc)\s*\([^;]{0,240}ORDER_PACKAGES[^;]{0,420}[{,]\s*(?:orderIds|externalOrderIds)\s*(?::|[,}\n])/.test(clean);
      if (rel !== LIFECYCLE_OWNER && !isDouyinMergeAppend && (ADHOC_PKG_ORDER_PATCH_RE.test(clean) || ADHOC_WRAPPER_ORDER_PATCH_RE.test(clean))) {
        out.push(`${rel}: ad-hoc ORDER_PACKAGES orderIds/externalOrderIds patch outside ${LIFECYCLE_OWNER} (use splitPackageForPartialReturnTx / detachOrCancelPreDispatchResaleOrderTx)`);
      }
      if (STALE_CAS_SPREAD_RE.test(clean)) {
        out.push(`${rel}: CAS fallback discards upd.doc and returns stale pre-CAS spread on !updated (return upd.doc ?? ...)`);
      }
      if (rel === HELPERS_FILE) {
        const fnStart = clean.indexOf("export async function resolvePendingRefundByAdmin(");
        const fnEnd = clean.indexOf("export function partitionPackageForPartialReturn(", fnStart);
        const body = fnStart >= 0 ? clean.slice(fnStart, fnEnd > fnStart ? fnEnd : undefined) : "";
        const refGuardRe = /if\s*\([^)]*ref\.channel\s*!==\s*["']mp_wechat["'][^)]*\)\s*throw\s+new\s+AppError\(/;
        const rejectIdx = body.indexOf("if (!params.approve)");
        const rejectGuardRe = /if\s*\([^)]*rejPkg\.channel\s*!==\s*["']mp_wechat["'][^)]*\)\s*throw\s+new\s+AppError\(/;
        const approveGuardRe = /if\s*\([^)]*pkg\.channel\s*!==\s*["']mp_wechat["'][^)]*\)\s*throw\s+new\s+AppError\(/;
        if (!refGuardRe.test(body) || !approveGuardRe.test(body) || (rejectIdx >= 0 && !rejectGuardRe.test(body.slice(rejectIdx)))) {
          out.push(`${rel}: resolvePendingRefundByAdmin must throw AppError on non-mp_wechat ref and pkg (on both approve and reject paths)`);
        }
      }
      if (rel === RESALE_FILE) {
        const fnStart = clean.indexOf("export async function completeReturnStationResale(");
        const fnEnd = clean.indexOf("export async function releaseAftersaleHold(", fnStart);
        const body = fnStart >= 0 ? clean.slice(fnStart, fnEnd > fnStart ? fnEnd : undefined) : "";
        const refGuardRe = /if\s*\([^)]*ref\.channel\s*!==\s*["']douyin_online["'][^)]*\)\s*throw\s+new\s+AppError\(/;
        const pkgGuardRe = /if\s*\([^)]*pkg\.channel\s*!==\s*["']douyin_online["'][^)]*\)\s*throw\s+new\s+AppError\(/;
        if (!refGuardRe.test(body) || !pkgGuardRe.test(body)) {
          out.push(`${rel}: completeReturnStationResale must throw AppError on non-douyin_online ref and pkg`);
        }
      }
    }
    return out;
  };

  assert.equal(scan([{ rel: LIFECYCLE_OWNER, content: "await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, { orderIds: nextOrderIds, externalOrderIds: nextExtIds }, now, msg); return upd.doc ?? refDoc;" }]).length, 0);
  assert.equal(scan([{ rel: RESALE_FILE, content: 'export async function completeReturnStationResale() { if (ref.channel !== "douyin_online") throw new AppError(e); if (pkg.channel !== "douyin_online") throw new AppError(e); } export async function releaseAftersaleHold() {}' }]).length, 0);
  assert.equal(scan([{ rel: HELPERS_FILE, content: 'export async function resolvePendingRefundByAdmin() { if (ref.channel !== "mp_wechat") throw new AppError(e); if (!params.approve) { if (rejPkg && rejPkg.channel !== "mp_wechat") throw new AppError(e); } if (pkg.channel !== "mp_wechat") throw new AppError(e); } export function partitionPackageForPartialReturn() {}' }]).length, 0);

  const redCases = [
    { rel: RESALE_FILE, content: 'export async function completeReturnStationResale() { if (ref.channel !== "douyin_online") throw new AppError(e); if (pkg.channel !== "douyin_online") throw new AppError(e); await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, dupPkg, { orderIds: dupPkg.orderIds.filter((id) => id !== x), externalOrderIds: [] }, now, msg); } export async function releaseAftersaleHold() {}' },
    { rel: RESALE_FILE, content: 'export async function completeReturnStationResale() { if (ref.channel !== "douyin_online") throw new AppError(e); if (pkg.channel !== "douyin_online") throw new AppError(e); await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, dupPkg, { orderIds }, now, msg); } export async function releaseAftersaleHold() {}' },
    { rel: RESALE_FILE, content: 'export async function completeReturnStationResale() { if (ref.channel !== "douyin_online") throw new AppError(e); if (pkg.channel !== "douyin_online") throw new AppError(e); await transitionOrPatchPkgTx(tx, dupPkg, undefined, { orderIds: nextIds }, now, msg); } export async function releaseAftersaleHold() {}' },
    { rel: LIFECYCLE_OWNER, content: "return upd.updated && upd.doc ? upd.doc : { ...refDoc, wxRefundId };" },
    { rel: LIFECYCLE_OWNER, content: "return upd.doc && upd.updated ? upd.doc : { ...refDoc, wxRefundId };" },
    { rel: LIFECYCLE_OWNER, content: "return tr.moved && tr.doc ? tr.doc : { ...pkg };" },
    { rel: LIFECYCLE_OWNER, content: "if (upd.updated && upd.doc) return upd.doc; return { ...refDoc, wxRefundId };" },
    { rel: HELPERS_FILE, content: 'export async function resolvePendingRefundByAdmin() { if (ref.channel !== "mp_wechat") console.warn("x"); if (pkg.channel !== "mp_wechat") console.warn("y"); } export function partitionPackageForPartialReturn() {}' },
    { rel: HELPERS_FILE, content: 'export async function resolvePendingRefundByAdmin() { if (ref.channel !== "mp_wechat") throw new AppError(e); if (!params.approve) { return rejected; } if (pkg.channel !== "mp_wechat") throw new AppError(e); } export function partitionPackageForPartialReturn() {}' },
    { rel: RESALE_FILE, content: "export async function completeReturnStationResale() { return ref; } export async function releaseAftersaleHold() {}" },
  ];
  for (const c of redCases) assert.ok(scan([c]).length >= 1, `expected violation for ${c.rel}: ${c.content}`);

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const liveViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(liveViolations, [], liveViolations.join("\n"));
});

test("Architecture guard: PR-07a confines admin_device_session:* writes, alertWebhook atomic writes, and reserved CONFIG policy", async () => {
  const { lexJsTs } = await loadJsLexer();
  const SESSION_WRITE_OWNERS = new Set([
    "packages/cloud/src/services/adminSessionService.ts",
    "packages/cloud/src/kit/resilience.ts",
  ]);
  const CONFIG_OWNER = "packages/cloud/src/kit/config.ts";
  const CATALOG_OWNER = "packages/cloud/src/services/catalogAdmin.ts";
  const CONFIG_TOK = `(?:(?:COLLECTIONS|C)\\.(?:CONFIG|SYSTEM_CONFIG)|["'\`]config["'\`])`;
  const SESSION_KEY_TOK = `(?:ADMIN_DEVICE_SESSION_PREFIX|DEVICE_SESSION_PREFIX|deviceSessionKey|["'\`]admin_device_session:)`;
  const CONFIG_WRITE_CALL_RE = new RegExp(
    `\\b(?:put|insert|atomicUpdate|remove)\\s*(?:<[^>]*>)?\\s*\\(\\s*${CONFIG_TOK}|\\bupsertConfigDocAtomic\\s*\\(|\\.collection\\s*\\([^;]{0,80}${CONFIG_TOK}[^;]{0,140}\\.(?:add|set|update|remove)\\s*\\(`,
  );
  const SESSION_TOKEN_RE = new RegExp(SESSION_KEY_TOK);
  const ALERT_WEBHOOK_TOKEN_RE = /["'`]alertWebhook["'`]/;

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      const hasConfigWrite = CONFIG_WRITE_CALL_RE.test(clean);
      if (!SESSION_WRITE_OWNERS.has(rel) && rel !== CONFIG_OWNER && hasConfigWrite && SESSION_TOKEN_RE.test(clean)) {
        out.push(`${rel}: direct write to admin_device_session:* forbidden outside services/adminSessionService.ts`);
      }
      if (rel !== CONFIG_OWNER && hasConfigWrite && ALERT_WEBHOOK_TOKEN_RE.test(clean)) {
        out.push(`${rel}: direct write to alertWebhook forbidden outside kit/config.ts`);
      }
      if (rel === CONFIG_OWNER) {
        const fnStart = clean.indexOf("export async function saveCloudAlertWebhookConfig(");
        const fnEnd = clean.indexOf("export async function resolveCloudAlertWebhookUrl(", fnStart);
        const body = fnStart >= 0 ? clean.slice(fnStart, fnEnd > fnStart ? fnEnd : undefined) : "";
        if (!body.includes('upsertConfigDocAtomicRaw(db, "alertWebhook"') || /\bdb\.put\s*(?:<[^>]*>)?\s*\(/.test(body)) {
          out.push(`${rel}: saveCloudAlertWebhookConfig must use upsertConfigDocAtomicRaw without bare db.put`);
        }
        const upsertStart = clean.indexOf("export async function upsertConfigDocAtomic(");
        const upsertBody = upsertStart >= 0 ? clean.slice(upsertStart, upsertStart + 420) : "";
        if (!upsertBody.includes("assertConfigWriteAllowed(cleanKey, undefined, true)")) {
          out.push(`${rel}: exported upsertConfigDocAtomic must enforce ordinary-only reserved-key protection`);
        }
      }
      if (rel === CATALOG_OWNER) {
        const idx = clean.indexOf("export const upsertSystemConfig");
        const slice = idx >= 0 ? clean.slice(idx, idx + 280) : "";
        if (!slice.includes("ordinaryOnly: true")) {
          out.push(`${rel}: upsertSystemConfig must pass ordinaryOnly: true to mergeSystemConfig`);
        }
      }
    }
    return out;
  };

  assert.equal(scan([
    { rel: "packages/cloud/src/services/adminSessionService.ts", content: 'await db.insert(C.CONFIG, buildDeviceSessionDoc(deviceSessionKey(id), {}, now));' },
    { rel: CONFIG_OWNER, content: 'export async function upsertConfigDocAtomic() { assertConfigWriteAllowed(cleanKey, undefined, true); } export async function saveCloudAlertWebhookConfig() { return upsertConfigDocAtomicRaw(db, "alertWebhook", () => ({})); } export async function resolveCloudAlertWebhookUrl() {}' },
    { rel: CATALOG_OWNER, content: 'export const upsertSystemConfig = (db, k, v, u, n) => mergeSystemConfig(db, k, v, n, undefined, u, { ordinaryOnly: true });' },
  ]).length, 0);

  const redCases = [
    { rel: "packages/cloud/src/services/fake.ts", content: 'await db.put(COLLECTIONS.CONFIG, { _id: `${ADMIN_DEVICE_SESSION_PREFIX}${id}`, value: { revoked: false } });' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'const k = `admin_device_session:${id}`; await db.atomicUpdate(COLLECTIONS.CONFIG, k, () => true, (d) => d);' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await upsertConfigDocAtomic(db, `${ADMIN_DEVICE_SESSION_PREFIX}${id}`, () => ({ _id: "x", value: {}, updatedAt: 1 }));' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await rawDb.collection(COLLECTIONS.CONFIG).doc(`${ADMIN_DEVICE_SESSION_PREFIX}${id}`).set({ data: {} });' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'const hookDoc = { _id: "alertWebhook", value: { url: "https://x", enabled: true } }; await db.put(COLLECTIONS.CONFIG, hookDoc);' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await upsertConfigDocAtomic(db, "alertWebhook", () => ({ _id: "alertWebhook", value: {}, updatedAt: 1 }));' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await rawDb.collection(COLLECTIONS.CONFIG).doc("alertWebhook").update({ data: { enabled: false } });' },
    { rel: CONFIG_OWNER, content: 'export function upsertConfigDocAtomic() {} export async function saveCloudAlertWebhookConfig() { await db.put(COLLECTIONS.CONFIG, { _id: "alertWebhook", value: {} }); } export async function resolveCloudAlertWebhookUrl() {}' },
    { rel: CATALOG_OWNER, content: 'export const upsertSystemConfig = (db, k, v, u, n) => mergeSystemConfig(db, k, v, n, undefined, u);' },
  ];
  for (const c of redCases) assert.ok(scan([c]).length >= 1, `expected PR-07a violation for ${c.rel}: ${c.content}`);

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const liveViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(liveViolations, [], liveViolations.join("\n"));
});

test("Architecture guard: PR-07b confines STYLES/PRODUCTS writes to catalogAdmin transactional write boundary", async () => {
  const { lexJsTs } = await loadJsLexer();
  const CATALOG_OWNER = "packages/cloud/src/services/catalogAdmin.ts";
  const TARGET_COL = `(?:(?:COLLECTIONS|C)\\.(?:STYLES|PRODUCTS)|["'\`](?:styles|products)["'\`])`;
  const GENERIC_SKIP = `(?:<[^()]{0,160}>)?`;
  const DIRECT_WRITE_RE = new RegExp(`\\b(?:put|insert|atomicUpdate|remove)\\s*${GENERIC_SKIP}\\s*\\(\\s*${TARGET_COL}`);
  const RAW_COL_RE = new RegExp(`\\.collection\\s*\\(\\s*${TARGET_COL}\\s*\\)`);
  const RAW_MUTATE_RE = /\.(?:add|set|update|remove)\s*\(/;
  const NON_TX_WRITE_RE = new RegExp(`\\b(?!tx\\.)[A-Za-z_$][\\w$]*\\.(?:put|insert|atomicUpdate|remove)\\s*${GENERIC_SKIP}\\s*\\(\\s*${TARGET_COL}`);

  const extractFnBlock = (src: string, name: string): { start: number; end: number; body: string } | null => {
    const m = new RegExp(`\\basync\\s+function\\s+${name}\\s*\\(`).exec(src);
    if (!m) return null;
    let i = m.index + m[0].length - 1, pDepth = 0;
    for (; i < src.length; i++) {
      if (src[i] === "(") pDepth++;
      else if (src[i] === ")") { pDepth--; if (pDepth === 0) { i++; break; } }
    }
    let aDepth = 0, braceStart = -1;
    for (; i < src.length; i++) {
      if (src[i] === "<") aDepth++;
      else if (src[i] === ">" && aDepth > 0) aDepth--;
      else if (src[i] === "{" && aDepth === 0) { braceStart = i; break; }
    }
    if (braceStart < 0) return null;
    let depth = 0;
    for (let j = braceStart; j < src.length; j++) {
      if (src[j] === "{") depth++;
      else if (src[j] === "}") {
        depth--;
        if (depth === 0) return { start: m.index, end: j + 1, body: src.slice(m.index, j + 1) };
      }
    }
    return null;
  };

  const collectTargetAliases = (src: string): string[] => {
    const aliases = new Set<string>();
    for (const m of src.matchAll(new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${TARGET_COL}`, "g"))) {
      if (m[1]) aliases.add(m[1]);
    }
    for (const m of src.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:COLLECTIONS|C)\b/g)) {
      for (const part of (m[1] ?? "").split(",")) {
        const pair = /^\s*(STYLES|PRODUCTS)(?:\s*:\s*([A-Za-z_$][\w$]*))?\s*$/.exec(part);
        if (pair) aliases.add(pair[2] ?? pair[1]!);
      }
    }
    return [...aliases];
  };
  const hasAliasedWrite = (src: string, aliases: readonly string[], nonTxOnly: boolean): boolean => {
    const writePrefix = nonTxOnly ? `\\b(?!tx\\.)[A-Za-z_$][\\w$]*\\.` : `\\b`;
    return aliases.some((alias) =>
      new RegExp(`${writePrefix}(?:put|insert|atomicUpdate|remove)\\s*${GENERIC_SKIP}\\s*\\(\\s*${alias}\\b`).test(src)
      || (new RegExp(`\\.collection\\s*\\(\\s*${alias}\\s*\\)`).test(src) && RAW_MUTATE_RE.test(src)),
    );
  };

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      const aliases = collectTargetAliases(clean);
      if (rel !== CATALOG_OWNER) {
        if (DIRECT_WRITE_RE.test(clean) || (RAW_COL_RE.test(clean) && RAW_MUTATE_RE.test(clean))) {
          out.push(`${rel}: direct STYLES/PRODUCTS write forbidden outside ${CATALOG_OWNER}`);
        } else if (aliases.length > 0 && hasAliasedWrite(clean, aliases, false)) {
          out.push(`${rel}: aliased STYLES/PRODUCTS write forbidden outside ${CATALOG_OWNER}`);
        }
        continue;
      }
      if (/\bexport\s+async\s+function\s+(?:writeStyleWithLinkedTx|writeProductWithParityTx)\b/.test(clean)) {
        out.push(`${rel}: internal catalog write boundary helpers must not be exported`);
      }
      const hasRawAliasMut = aliases.some((a) => new RegExp(`\\.collection\\s*\\(\\s*${a}\\s*\\)`).test(clean)) && RAW_MUTATE_RE.test(clean);
      if ((RAW_COL_RE.test(clean) && RAW_MUTATE_RE.test(clean)) || hasRawAliasMut) {
        out.push(`${rel}: raw collection mutation on STYLES/PRODUCTS forbidden`);
      }
      const blocks = [extractFnBlock(clean, "writeStyleWithLinkedTx"), extractFnBlock(clean, "writeProductWithParityTx")].filter((b): b is NonNullable<typeof b> => b !== null);
      if (blocks.length !== 2) {
        out.push(`${rel}: missing writeStyleWithLinkedTx or writeProductWithParityTx boundary`);
        continue;
      }
      for (const b of blocks) {
        if (NON_TX_WRITE_RE.test(b.body) || (aliases.length > 0 && hasAliasedWrite(b.body, aliases, true))) {
          out.push(`${rel}: non-tx write on STYLES/PRODUCTS inside write boundary forbidden`);
        }
      }
      let stripped = clean;
      for (const b of [...blocks].sort((a, b2) => b2.start - a.start)) {
        stripped = stripped.slice(0, b.start) + stripped.slice(b.end);
      }
      if (DIRECT_WRITE_RE.test(stripped) || NON_TX_WRITE_RE.test(stripped) || (aliases.length > 0 && hasAliasedWrite(stripped, aliases, false))) {
        out.push(`${rel}: STYLES/PRODUCTS writes outside writeStyleWithLinkedTx/writeProductWithParityTx forbidden`);
      }
    }
    return out;
  };

  assert.equal(scan([
    {
      rel: CATALOG_OWNER,
      content: 'async function writeStyleWithLinkedTx(tx) { await tx.put(COLLECTIONS.STYLES, s); } async function writeProductWithParityTx(tx) { await tx.put(COLLECTIONS.PRODUCTS, p); } export async function upsertStyleWithBom(db) { return db.transaction((tx) => writeStyleWithLinkedTx(tx)); }',
    },
    { rel: "packages/cloud/src/services/buyerMall.ts", content: 'const s = await db.get(COLLECTIONS.STYLES, sku); const p = await db.get(COLLECTIONS.PRODUCTS, id);' },
  ]).length, 0);

  const redCases = [
    { rel: "packages/cloud/src/services/fake.ts", content: 'await db.put(COLLECTIONS.STYLES, style);' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await tx.put(COLLECTIONS.PRODUCTS, prod);' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await rawDb.collection("products").doc(id).update({ data: { priceFen: 100 } });' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'const col = rawDb.collection("products"); await col.doc(id).update({ data: {} });' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'const col = COLLECTIONS.PRODUCTS; await db.put(col, doc);' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'const S = COLLECTIONS.STYLES; const P = COLLECTIONS.PRODUCTS; await db.get(S, id); await db.put(P, doc);' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await db.put<StyleDoc & { tags?: Array<string> }>(COLLECTIONS.STYLES, doc);' },
    { rel: CATALOG_OWNER, content: 'export async function writeStyleWithLinkedTx(tx) { await tx.put(COLLECTIONS.STYLES, s); } async function writeProductWithParityTx(tx) { await tx.put(COLLECTIONS.PRODUCTS, p); }' },
    { rel: CATALOG_OWNER, content: 'async function writeStyleWithLinkedTx(adapter) { await adapter.put(COLLECTIONS.STYLES, s); } async function writeProductWithParityTx(tx) { await tx.put(COLLECTIONS.PRODUCTS, p); }' },
    { rel: CATALOG_OWNER, content: 'async function writeStyleWithLinkedTx(adapter) { const S = COLLECTIONS.STYLES; await adapter.put(S, s); } async function writeProductWithParityTx(tx) { await tx.put(COLLECTIONS.PRODUCTS, p); }' },
    { rel: CATALOG_OWNER, content: 'const S = COLLECTIONS.STYLES; async function writeStyleWithLinkedTx(tx) { await tx.put(COLLECTIONS.STYLES, s); } async function writeProductWithParityTx(tx) { await tx.put(COLLECTIONS.PRODUCTS, p); } export async function upsertYarnCatalogItem(db) { await db.transaction((tx) => tx.put(S, s)); }' },
    { rel: CATALOG_OWNER, content: 'async function writeStyleWithLinkedTx(tx) { await tx.put(COLLECTIONS.STYLES, s); } async function writeProductWithParityTx(tx) { await tx.put(COLLECTIONS.PRODUCTS, p); } export async function upsertStyleWithBom(db) { const { PRODUCTS: P } = COLLECTIONS; await db.transaction((tx) => tx.put(P, p)); }' },
    { rel: CATALOG_OWNER, content: 'export async function upsertYarnCatalogItem(db) { await db.transaction((tx) => tx.put(COLLECTIONS.STYLES, s)); } async function writeStyleWithLinkedTx(tx) { await tx.put(COLLECTIONS.STYLES, s); } async function writeProductWithParityTx(tx) { await tx.put(COLLECTIONS.PRODUCTS, p); }' },
    { rel: CATALOG_OWNER, content: 'export async function upsertYarnCatalogItem(rawDb) { await rawDb.collection("styles").doc(id).update({ data: {} }); } async function writeStyleWithLinkedTx(tx) { await tx.put(COLLECTIONS.STYLES, s); } async function writeProductWithParityTx(tx) { await tx.put(COLLECTIONS.PRODUCTS, p); }' },
    { rel: CATALOG_OWNER, content: 'const P = COLLECTIONS.PRODUCTS; export async function upsertYarnCatalogItem(rawDb) { await rawDb.collection(P).doc(id).update({ data: {} }); } async function writeStyleWithLinkedTx(tx) { await tx.put(COLLECTIONS.STYLES, s); } async function writeProductWithParityTx(tx) { await tx.put(COLLECTIONS.PRODUCTS, p); }' },
    { rel: CATALOG_OWNER, content: 'async function writeStyleWithLinkedTx(tx) { await tx.put(COLLECTIONS.STYLES, s); } async function writeProductWithParityTx(tx) { await tx.put(COLLECTIONS.PRODUCTS, p); } export async function upsertStyleWithBom(db) { await db.transaction((tx) => tx.put(COLLECTIONS.PRODUCTS, p)); }' },
  ];
  for (const c of redCases) assert.ok(scan([c]).length >= 1, `expected PR-07b violation for ${c.rel}: ${c.content}`);

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const liveViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(liveViolations, [], liveViolations.join("\n"));
});

test("Architecture guard: PR-07c confines resolveDeadLetter and settleVerifiedDeadLetter to CAS single-entry boundaries without route-inlined replay or naked put", async () => {
  const { lexJsTs } = await loadJsLexer();
  const RESILIENCE = "packages/cloud/src/kit/resilience.ts";
  const ALERT_EXIT = "packages/cloud/src/kit/alertExit.ts";
  const BUYER_MALL_HELPERS = "packages/cloud/src/services/buyerMall/helpers.ts";
  const HEALTH_SVC = "packages/cloud/src/services/adminHealthService.ts";
  const HEALTH_ROUTE = "packages/cloud/src/runtime/routes/adminHealth.ts";
  const RESOLVE_CALLERS = new Set([RESILIENCE, HEALTH_SVC]);
  const SETTLE_CALLERS = new Set([RESILIENCE, ALERT_EXIT, BUYER_MALL_HELPERS]);

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      if (!RESOLVE_CALLERS.has(rel) && /\bresolveDeadLetter\s*\(/.test(clean)) {
        out.push(`${rel}: direct resolveDeadLetter call forbidden outside ${HEALTH_SVC}`);
      }
      if (!SETTLE_CALLERS.has(rel) && /\bsettleVerifiedDeadLetter\s*\(/.test(clean)) {
        out.push(`${rel}: direct settleVerifiedDeadLetter call forbidden outside ${ALERT_EXIT} and ${BUYER_MALL_HELPERS}`);
      }
      if (rel === HEALTH_ROUTE) {
        if (/\b(?:replayOrClearAlertOutboxDeadLetter|verifyGenericDeadLetterTerminalState)\s*\(/.test(clean)) {
          out.push(`${rel}: inline 3-way DLQ dispatch forbidden in route (use resolveAdminDeadLetter)`);
        }
        if (!/\bresolveAdminDeadLetter\s*\(/.test(clean) || !clean.includes("replayWeChatShipping:")) {
          out.push(`${rel}: admin.resolveDeadLetter must delegate to resolveAdminDeadLetter with replayWeChatShipping`);
        }
      }
      if (rel === HEALTH_SVC) {
        const fnStart = clean.indexOf("export function resolveAdminDeadLetter(");
        const body = fnStart >= 0 ? clean.slice(fnStart) : "";
        if (!body.includes("onResolve:") || !body.includes("replayWeChatShipping(") || !body.includes("replayOrClearAlertOutboxDeadLetter(") || !body.includes("verifyGenericDeadLetterTerminalState(")) {
          out.push(`${rel}: resolveAdminDeadLetter must wire all 3 replay/verification branches via onResolve`);
        }
      }
      if (rel === RESILIENCE) {
        const fnStart = clean.indexOf("export async function resolveDeadLetter(");
        const fnEnd = clean.indexOf("export const WORKSTATION_HEARTBEAT_STALE_MS", fnStart);
        const body = fnStart >= 0 ? clean.slice(fnStart, fnEnd > fnStart ? fnEnd : undefined) : "";
        if (!body || /\bdb\.put\s*(?:<[^>]*>)?\s*\(/.test(body) || !body.includes("db.atomicUpdate") || !body.includes("resolveClaimToken") || /\bonResolve\?\s*:/.test(body)) {
          out.push(`${rel}: resolveDeadLetter must require onResolve and use CAS atomicUpdate with resolveClaimToken (never naked db.put)`);
        }
      }
    }
    return out;
  };

  assert.equal(scan([
    { rel: HEALTH_ROUTE, content: 'export const r = { "admin.resolveDeadLetter": () => resolveAdminDeadLetter(db, { ...p, replayWeChatShipping: (rec) => replayWeChatShippingDeadLetter(db, rec) }) };' },
    { rel: HEALTH_SVC, content: "export function resolveAdminDeadLetter(db, p) { return resolveDeadLetter(db, { ...p, onResolve: (r) => p.replayWeChatShipping(r) || replayOrClearAlertOutboxDeadLetter(db, r) || verifyGenericDeadLetterTerminalState(db, r) }); }" },
    { rel: ALERT_EXIT, content: "await settleVerifiedDeadLetter(db, { id, resolvedBy, detail, nowUtcMs });" },
    { rel: RESILIENCE, content: "export async function resolveDeadLetter(db, p: { onResolve: () => Promise<void> }) { await db.atomicUpdate(N, id, (c) => c.payload?.resolveClaimToken === tok, (c) => c); } export const WORKSTATION_HEARTBEAT_STALE_MS = 1;" },
  ]).length, 0);

  const redCases = [
    { rel: HEALTH_ROUTE, content: "export const r = { a: () => resolveDeadLetter(db, p) };" },
    { rel: HEALTH_ROUTE, content: "export const r = { a: () => { resolveAdminDeadLetter(db, { replayWeChatShipping }); replayOrClearAlertOutboxDeadLetter(db, p); } };" },
    { rel: HEALTH_SVC, content: "export function resolveAdminDeadLetter(db, p) { return resolveDeadLetter(db, p); }" },
    { rel: HEALTH_SVC, content: "export function resolveAdminDeadLetter(db, p) { return settleVerifiedDeadLetter(db, p); }" },
    { rel: RESILIENCE, content: "export async function resolveDeadLetter(db, p: { onResolve?: () => Promise<void> }) { await db.put(N, doc); } export const WORKSTATION_HEARTBEAT_STALE_MS = 1;" },
    { rel: "packages/cloud/src/services/other.ts", content: "await resolveDeadLetter(db, { id, resolvedBy, onResolve });" },
    { rel: "packages/cloud/src/services/other.ts", content: "await settleVerifiedDeadLetter(db, { id, resolvedBy, detail });" },
  ];
  for (const c of redCases) assert.ok(scan([c]).length >= 1, `expected PR-07c violation for ${c.rel}: ${c.content}`);

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const liveViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(liveViolations, [], liveViolations.join("\n"));
});

test("Architecture guard: PR-08a forbids naked USERS put, confines weaverNo_*/weaverSeq_* writes to kit/auth.ts, and enforces allowlist sanitizeUserForClient", async () => {
  const { lexJsTs } = await loadJsLexer();
  const AUTH_OWNER = "packages/cloud/src/kit/auth.ts";
  const CONFIG_OWNER = "packages/cloud/src/kit/config.ts";
  const CRYPTO_OWNER = "packages/cloud/src/kit/crypto.ts";
  const CATALOG_SVC = "packages/cloud/src/services/catalogAdmin.ts";
  const FUNNEL_SVC = "packages/cloud/src/services/funnel.ts";
  const USERS_TOK = `(?:[A-Za-z_$][\\w$]*\\.USERS|["'\`]users["'\`])`;
  const CONFIG_TOK = `(?:[A-Za-z_$][\\w$]*\\.(?:CONFIG|SYSTEM_CONFIG)|["'\`]config["'\`])`;
  const GENERIC_SKIP = `(?:<[^>]{0,200}>)?`;
  const NAKED_USERS_PUT_RE = new RegExp(`\\bput\\s*${GENERIC_SKIP}\\s*\\(\\s*${USERS_TOK}|\\.collection\\s*\\(\\s*${USERS_TOK}\\s*\\)[^;]{0,160}\\.set\\s*\\(`);
  const CONFIG_WRITE_RE = new RegExp(`\\b(?:put|insert|atomicUpdate|remove)\\s*${GENERIC_SKIP}\\s*\\(\\s*${CONFIG_TOK}|\\bupsertConfigDocAtomic\\s*\\(|\\.collection\\s*\\([^;]{0,80}${CONFIG_TOK}[^;]{0,160}\\.(?:add|set|update|remove)\\s*\\(`);
  const SEQ_KEY_RE = /["'`]weaver(?:No|Seq)_|["'`]weaver["'`]\s*\+\s*["'`](?:No|Seq)_/;
  const collectColAliases = (clean: string, tok: string, propName: string): string[] => {
    const names = new Set<string>();
    for (const m of clean.matchAll(new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${tok}`, "g"))) names.add(m[1]!);
    for (const m of clean.matchAll(new RegExp(`\\b(?:const|let|var)\\s*\\{[^}]*\\b${propName}(?:\\s*:\\s*([A-Za-z_$][\\w$]*))?[^}]*\\}\\s*=\\s*[A-Za-z_$][\\w$]*`, "g"))) names.add(m[1] ?? propName);
    return [...names];
  };

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      const userAliases = collectColAliases(clean, USERS_TOK, "USERS");
      const aliasedUsersPut = userAliases.some((a) => new RegExp(`\\bput\\s*${GENERIC_SKIP}\\s*\\(\\s*${a}\\b|\\.collection\\s*\\(\\s*${a}\\s*\\)`).test(clean));
      const rawUsersColHandle = new RegExp(`\\.collection\\s*\\(\\s*${USERS_TOK}\\s*\\)`).test(clean) && /\.set\s*\(/.test(clean);
      if (NAKED_USERS_PUT_RE.test(clean) || aliasedUsersPut || rawUsersColHandle) {
        out.push(`${rel}: naked put/set on USERS forbidden (use patchUserFieldsAtomic or insert)`);
      }
      const cfgAliases = collectColAliases(clean, CONFIG_TOK, "CONFIG");
      const aliasedCfgWrite = cfgAliases.some((a) => new RegExp(`\\b(?:put|insert|atomicUpdate|remove)\\s*${GENERIC_SKIP}\\s*\\(\\s*${a}\\b|\\.collection\\s*\\(\\s*${a}\\s*\\)`).test(clean));
      if (rel !== AUTH_OWNER && rel !== CONFIG_OWNER && (CONFIG_WRITE_RE.test(clean) || aliasedCfgWrite) && SEQ_KEY_RE.test(clean)) {
        out.push(`${rel}: direct weaverNo_*/weaverSeq_* CONFIG write forbidden outside ${AUTH_OWNER}`);
      }
      if (rel === CRYPTO_OWNER) {
        const keysStart = clean.indexOf("CLIENT_SAFE_USER_KEYS");
        const start = clean.indexOf("export function sanitizeUserForClient(");
        const end = clean.indexOf("export function hashReviewerPassword(", start);
        const keySlice = keysStart >= 0 && start > keysStart ? clean.slice(keysStart, start) : "";
        const body = start >= 0 ? clean.slice(start, end > start ? end : undefined) : "";
        const leaksForbiddenKey = /["'`](?:bankCardEncrypted|idCardHash|savedYarnDraft|payoutDraft|bankCardNo)["'`]/.test(keySlice);
        if (!body || !body.includes("CLIENT_SAFE_USER_KEYS") || leaksForbiddenKey || /\.\.\.(?!out\b)[A-Za-z_$]|\bObject\.assign\s*\(/.test(body)) {
          out.push(`${rel}: sanitizeUserForClient must use explicit CLIENT_SAFE_USER_KEYS allowlist without spreading raw user`);
        }
      }
      if (rel === CATALOG_SVC) {
        const start = clean.indexOf("export async function upsertWeaverProfileService(");
        const end = clean.indexOf("export async function holdPackageByAdmin(", start);
        const body = start >= 0 ? clean.slice(start, end > start ? end : undefined) : "";
        if (!body || !body.includes("withAllocatedWeaverShortCodeTx(") || !body.includes("patchUserFieldsAtomic(") || !body.includes("tx.insert(COLLECTIONS.USERS") || /\.\.\.cur\s*,\s*\.\.\.[A-Za-z_$]/.test(body)) {
          out.push(`${rel}: upsertWeaverProfileService must use withAllocatedWeaverShortCodeTx + patchUserFieldsAtomic + tx.insert without stale whole-row overwrite`);
        }
      }
      if (rel === FUNNEL_SVC) {
        const start = clean.indexOf("export async function signContractAndApproveWeaver(");
        const end = clean.indexOf("export async function shipStarterKitToWeaver(", start);
        const body = start >= 0 ? clean.slice(start, end > start ? end : undefined) : "";
        if (!body || !body.includes("withAllocatedWeaverShortCodeTx(") || !body.includes("patchUserFieldsAtomic(")) {
          out.push(`${rel}: signContractAndApproveWeaver must use withAllocatedWeaverShortCodeTx + patchUserFieldsAtomic`);
        }
      }
    }
    return out;
  };

  assert.equal(scan([
    { rel: AUTH_OWNER, content: 'await tx.insert(COLLECTIONS.CONFIG, { _id: `weaverNo_${code}` }); await db.insert(COLLECTIONS.USERS, doc);' },
    { rel: CRYPTO_OWNER, content: 'const CLIENT_SAFE_USER_KEYS = ["_id", "phone"]; export function sanitizeUserForClient(user) { const out = {}; for (const k of CLIENT_SAFE_USER_KEYS) out[k] = user[k]; return { ...out, hasBankCard: false }; } export function hashReviewerPassword() {}' },
    { rel: CATALOG_SVC, content: 'export async function upsertWeaverProfileService() { return withAllocatedWeaverShortCodeTx(db, p, async (tx) => { await patchUserFieldsAtomic(tx, id, fn); await tx.insert(COLLECTIONS.USERS, doc); }); } export async function holdPackageByAdmin() {}' },
    { rel: FUNNEL_SVC, content: 'export async function signContractAndApproveWeaver() { return withAllocatedWeaverShortCodeTx(db, p, async (tx) => { await patchUserFieldsAtomic(tx, id, fn); }); } export async function shipStarterKitToWeaver() {}' },
  ]).length, 0);

  const redCases = [
    { rel: "packages/cloud/src/services/fake.ts", content: 'await tx.put(COLLECTIONS.USERS, userDoc);' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'const U = COLLECTIONS.USERS; await db.put(U, userDoc);' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'const { USERS } = COLLECTIONS; await db.put(USERS, userDoc);' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await db.put<(UserDoc)>(COLS.USERS, userDoc);' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'const col = rawDb.collection("users"); await col.doc(id).set({ data: userDoc });' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await tx.insert(COLLECTIONS.CONFIG, { _id: `weaverNo_${code}`, ownerUserId: uid });' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'const CFG = COLLECTIONS.CONFIG; await tx.insert(CFG, { _id: "weaver" + "No_" + code });' },
    { rel: "packages/cloud/src/services/fake.ts", content: 'await upsertConfigDocAtomic(db, `weaverSeq_${prov}26`, () => ({ _id: "x", value: {}, updatedAt: 1 }));' },
    { rel: CRYPTO_OWNER, content: 'const CLIENT_SAFE_USER_KEYS = ["_id"]; export function sanitizeUserForClient(user) { return { ...user, hasBankCard: false }; } export function hashReviewerPassword() {}' },
    { rel: CRYPTO_OWNER, content: 'const CLIENT_SAFE_USER_KEYS = ["_id", "payoutDraft"]; export function sanitizeUserForClient(user) { const out = {}; for (const k of CLIENT_SAFE_USER_KEYS) out[k] = user[k]; return { ...out }; } export function hashReviewerPassword() {}' },
    { rel: CATALOG_SVC, content: 'export async function upsertWeaverProfileService() { withAllocatedWeaverShortCodeTx(); patchUserFieldsAtomic(); tx.insert(COLLECTIONS.USERS, d); return { ...cur, ...staleSnap }; } export async function holdPackageByAdmin() {}' },
    { rel: FUNNEL_SVC, content: 'export async function signContractAndApproveWeaver() { await tx.atomicUpdate(COLLECTIONS.USERS, id, () => true, (u) => ({ ...u, weaverNo })); } export async function shipStarterKitToWeaver() {}' },
  ];
  for (const c of redCases) assert.ok(scan([c]).length >= 1, `expected PR-08a violation for ${c.rel}: ${c.content}`);

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const liveViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(liveViolations, [], liveViolations.join("\n"));
});

test("Architecture guard: PR-08b confines RECRUIT_FUNNEL writes and sample webhook handling to kit/funnelTransition.ts and blocks fulfillment webhook bypass", async () => {
  const { lexJsTs } = await loadJsLexer();
  const TRANSITION_OWNER = "packages/cloud/src/kit/funnelTransition.ts";
  const FUNNEL_SVC = "packages/cloud/src/services/funnel.ts";
  const LIFECYCLE_KIT = "packages/cloud/src/kit/orderLifecycle.ts";
  const GOVERNANCE_SVC = "packages/cloud/src/services/governance.ts";
  const WEBHOOK_SVC = "packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts";
  const FUNNEL_TOK = `(?:[A-Za-z_$][\\w$]*\\.RECRUIT_FUNNEL|[A-Za-z_$][\\w$]*\\s*\\[\\s*["'\`]RECRUIT_FUNNEL["'\`]\\s*\\]|["'\`]recruitFunnel["'\`])`;
  const GENERIC_SKIP = `(?:<(?:[^<>]|<[^<>]*>){0,240}>)?`;
  const FUNNEL_REF_RE = new RegExp(FUNNEL_TOK);
  const FUNNEL_WRITE_RE = new RegExp(
    `\\b(?:put|insert|atomicUpdate|remove|atomicPatchStateDoc|atomicTransitionStateDoc|casPatchDoc|mustCasPatchDoc|transitionDoc|mustTransitionDoc|transitionStatus)\\s*${GENERIC_SKIP}\\s*\\([^;]{0,600}${FUNNEL_TOK}|\\.collection\\s*\\(\\s*${FUNNEL_TOK}\\s*\\)[^;]{0,200}\\.(?:add|set|update|remove)\\s*\\(`,
  );
  const FUNNEL_MUTATE_NON_INSERT_RE = new RegExp(
    `\\b(?:put|atomicUpdate|remove|atomicPatchStateDoc|atomicTransitionStateDoc|casPatchDoc|mustCasPatchDoc|transitionDoc|mustTransitionDoc|transitionStatus)\\s*${GENERIC_SKIP}\\s*\\([^;]{0,600}${FUNNEL_TOK}|\\.collection\\s*\\(\\s*${FUNNEL_TOK}\\s*\\)[^;]{0,200}\\.(?:add|set|update|remove)\\s*\\(`,
  );
  const collectAliases = (clean: string): string[] => {
    const names = new Set<string>();
    for (const m of clean.matchAll(new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)(?:\\s*:\\s*[^=;]+)?\\s*=\\s*${FUNNEL_TOK}`, "g"))) names.add(m[1]!);
    for (const m of clean.matchAll(/\b(?:const|let|var)\s*\{[^}]*\bRECRUIT_FUNNEL(?:\s*:\s*([A-Za-z_$][\w$]*))?[^}]*\}(?:\s*:\s*[^=;]+)?\s*=\s*[A-Za-z_$][\w$]*/g)) names.add(m[1] ?? "RECRUIT_FUNNEL");
    return [...names];
  };

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      const aliases = collectAliases(clean);
      const aliasedWrite = aliases.some((a) =>
        new RegExp(`\\b(?:put|insert|atomicUpdate|remove|atomicPatchStateDoc|atomicTransitionStateDoc|casPatchDoc|mustCasPatchDoc|transitionDoc|mustTransitionDoc|transitionStatus)\\s*${GENERIC_SKIP}\\s*\\([^;]{0,600}\\b${a}\\b|\\.collection\\s*\\(\\s*${a}\\s*\\)`).test(clean),
      );
      const rawHandleWrite = new RegExp(`\\.collection\\s*\\(\\s*${FUNNEL_TOK}\\s*\\)`).test(clean) && /\.(?:add|set|update|remove)\s*\(/.test(clean);
      if (rel === "packages/cloud/src/services/fulfillment.ts" || rel.startsWith("packages/cloud/src/services/fulfillment/")) {
        if (FUNNEL_REF_RE.test(clean) || /\bhandleFunnelSampleWebhookFallback\b/.test(clean)) {
          out.push(`${rel}: fulfillment modules must not touch RECRUIT_FUNNEL or define handleFunnelSampleWebhookFallback (delegate to kit/funnelTransition.ts)`);
        }
      }
      if (rel === WEBHOOK_SVC) {
        if (!clean.includes("handleFunnelSampleLogisticsWebhook(") || !clean.includes("parseFunnelSampleThirdOrderId(")) {
          out.push(`${rel}: kuaidi100Webhook must delegate funnel sample callbacks via handleFunnelSampleLogisticsWebhook and parseFunnelSampleThirdOrderId`);
        }
      }
      if (rel === TRANSITION_OWNER) {
        const start = clean.indexOf("export async function handleFunnelSampleLogisticsWebhook(");
        const end = clean.indexOf("export const resolvePortfolioReviewId", start);
        const body = start >= 0 && end > start ? clean.slice(start, end) : "";
        if (
          !body ||
          !body.includes('stage === "sample_inspect"') ||
          !body.includes('sampleShippingMode !== "self_dropoff"') ||
          !body.includes("!d.sampleReceivedAt") ||
          !body.includes("!d.samplePickedUpAt") ||
          !body.includes("thirdFunnelId === d._id") ||
          !body.includes("samplePickupTaskId") ||
          !body.includes("samplePickupOrderId") ||
          !body.includes("CLEAR_SAMPLE_SHIPMENT_PATCH") ||
          !body.includes("atomicPatchStateDoc(") ||
          /\b(?:db|tx)\.put\s*(?:<[^>]*>)?\s*\(/.test(body)
        ) {
          out.push(`${rel}: handleFunnelSampleLogisticsWebhook must enforce stage/mode/received/pickedUp/thirdId/task/order CAS guards and CLEAR_SAMPLE_SHIPMENT_PATCH without naked put`);
        }
        continue;
      }
      if (rel === FUNNEL_SVC) {
        if (FUNNEL_MUTATE_NON_INSERT_RE.test(clean) || aliasedWrite || rawHandleWrite) {
          out.push(`${rel}: services/funnel.ts may only tx.insert RECRUIT_FUNNEL; route updates/transitions through kit/funnelTransition.ts`);
        }
        continue;
      }
      if (rel === LIFECYCLE_KIT) {
        const start = clean.indexOf("export async function settlePilotDepositRefundTx(");
        const end = clean.indexOf("export function detachOrderFromItems(", start);
        if (start < 0 || end < 0) {
          out.push(`${rel}: missing settlePilotDepositRefundTx / detachOrderFromItems anchor`);
          continue;
        }
        const outside = clean.slice(0, start) + clean.slice(end);
        if (FUNNEL_WRITE_RE.test(outside) || aliasedWrite || rawHandleWrite) {
          out.push(`${rel}: RECRUIT_FUNNEL writes in kit/orderLifecycle.ts are restricted to settlePilotDepositRefundTx`);
        }
        continue;
      }
      if (rel === GOVERNANCE_SVC) {
        const start = clean.indexOf("async function refundLegacyPilotDeposit(");
        const end = clean.indexOf("export async function subscribeProductRestockReminder(", start);
        if (start < 0 || end < 0) {
          out.push(`${rel}: missing refundLegacyPilotDeposit / subscribeProductRestockReminder anchor`);
          continue;
        }
        const outside = clean.slice(0, start) + clean.slice(end);
        if (FUNNEL_WRITE_RE.test(outside) || aliasedWrite || rawHandleWrite) {
          out.push(`${rel}: RECRUIT_FUNNEL writes in services/governance.ts are restricted to refundLegacyPilotDeposit/requestWeaverExit`);
        }
        continue;
      }
      if (FUNNEL_WRITE_RE.test(clean) || aliasedWrite || rawHandleWrite) {
        out.push(`${rel}: direct RECRUIT_FUNNEL write forbidden outside ${TRANSITION_OWNER}`);
      }
    }
    return out;
  };

  assert.equal(scan([
    { rel: WEBHOOK_SVC, content: 'import { handleFunnelSampleLogisticsWebhook, parseFunnelSampleThirdOrderId } from "../../kit/funnelTransition.ts"; const id = parseFunnelSampleThirdOrderId(x); if (!ship && !lookupPkgId) await handleFunnelSampleLogisticsWebhook(db, p, now);' },
    { rel: TRANSITION_OWNER, content: 'export async function handleFunnelSampleLogisticsWebhook() { const ok = d.stage === "sample_inspect" && d.sampleShippingMode !== "self_dropoff" && !d.sampleReceivedAt && !d.samplePickedUpAt && thirdFunnelId === d._id && d.samplePickupTaskId === taskId && d.samplePickupOrderId === orderId; await atomicPatchStateDoc(db, C, id, () => ok, () => CLEAR_SAMPLE_SHIPMENT_PATCH); } export const resolvePortfolioReviewId = () => undefined;' },
    { rel: FUNNEL_SVC, content: "await tx.insert(COLLECTIONS.RECRUIT_FUNNEL, doc); await patchFunnelCas(db, cur, () => true, {}, msg, now);" },
    { rel: LIFECYCLE_KIT, content: "export async function settlePilotDepositRefundTx() { await atomicPatchStateDoc(tx, COLLECTIONS.RECRUIT_FUNNEL, id, () => true, () => ({ depositStatus: 'refunded' })); } export function detachOrderFromItems() {}" },
    { rel: GOVERNANCE_SVC, content: "async function refundLegacyPilotDeposit() { await atomicPatchStateDoc(db, C.RECRUIT_FUNNEL, id, () => true, () => ({})); } export async function subscribeProductRestockReminder() {}" },
    { rel: "packages/cloud/src/services/weaverPortalService.ts", content: "const f = await db.get(COLLECTIONS.RECRUIT_FUNNEL, id);" },
  ]).length, 0);

  const redCases = [
    { rel: WEBHOOK_SVC, content: "export async function handleFunnelSampleWebhookFallback() { await casPatchDoc(db, COLLECTIONS.RECRUIT_FUNNEL, cur, {}, now); }" },
    { rel: WEBHOOK_SVC, content: 'const r = await db.get("recruitFunnel", id); handleFunnelSampleLogisticsWebhook(); parseFunnelSampleThirdOrderId();' },
    { rel: WEBHOOK_SVC, content: 'const r = await db.get(COLLECTIONS["RECRUIT_FUNNEL"], id); handleFunnelSampleLogisticsWebhook(); parseFunnelSampleThirdOrderId();' },
    { rel: WEBHOOK_SVC, content: "export async function handleKuaidi100Webhook() { return null; }" },
    { rel: "packages/cloud/src/services/fulfillment.ts", content: "await db.get(COLLECTIONS.RECRUIT_FUNNEL, id);" },
    { rel: "packages/cloud/src/services/fulfillment/pickupOps.ts", content: "await db.get(COLLECTIONS.RECRUIT_FUNNEL, id);" },
    { rel: FUNNEL_SVC, content: "await atomicPatchStateDoc(db, COLLECTIONS.RECRUIT_FUNNEL, id, () => true, () => ({}));" },
    { rel: FUNNEL_SVC, content: "const F: CollectionName = COLLECTIONS.RECRUIT_FUNNEL; await casPatchDoc(db, F, cur, {}, now);" },
    { rel: FUNNEL_SVC, content: "await atomicPatchStateDoc<Partial<RecruitFunnelDoc>>(db, COLLECTIONS.RECRUIT_FUNNEL, id, () => true, () => ({}));" },
    { rel: TRANSITION_OWNER, content: 'export async function handleFunnelSampleLogisticsWebhook() { const ok = d.stage === "sample_inspect" && d.sampleShippingMode !== "self_dropoff" && !d.sampleReceivedAt && d.samplePickupTaskId === taskId && d.samplePickupOrderId === orderId; await db.put(C, CLEAR_SAMPLE_SHIPMENT_PATCH); } export const resolvePortfolioReviewId = () => undefined;' },
    { rel: LIFECYCLE_KIT, content: "export async function settlePilotDepositRefundTx() {} export async function other() { await atomicPatchStateDoc(tx, COLLECTIONS.RECRUIT_FUNNEL, id, () => true, () => ({})); }" },
    { rel: "packages/cloud/src/services/fake.ts", content: "await casPatchDoc(db, COLLECTIONS.RECRUIT_FUNNEL, cur, {}, now);" },
    { rel: "packages/cloud/src/services/fake.ts", content: "const { RECRUIT_FUNNEL }: typeof COLLECTIONS = COLLECTIONS; await db.put(RECRUIT_FUNNEL, doc);" },
    { rel: "packages/cloud/src/services/fake.ts", content: `await atomicPatchStateDoc(${"x".repeat(220)}, COLLECTIONS.RECRUIT_FUNNEL, id, () => true, () => ({}));` },
    { rel: "packages/cloud/src/services/fake.ts", content: 'const col = rawDb.collection("recruitFunnel"); await col.doc(id).update({ data: {} });' },
  ];
  for (const c of redCases) assert.ok(scan([c]).length >= 1, `expected PR-08b violation for ${c.rel}: ${c.content}`);

  const prodFiles = walkFiles(path.join(ROOT, "packages/cloud/src"), new Set([".ts"]), new Set(["node_modules", "dist", "__tests__"]));
  const liveViolations = scan(prodFiles.map((f) => ({ rel: path.relative(ROOT, f).replace(/\\/g, "/"), content: fs.readFileSync(f, "utf8") })));
  assert.deepEqual(liveViolations, [], liveViolations.join("\n"));
});

test("Architecture guard: PR-20a enforces router error-details redaction and explicit allowlist projections on weaver routes", async () => {
  const { lexJsTs } = await loadJsLexer();
  const ROUTER_FILE = "packages/cloud/src/runtime/router.ts";
  const WEAVER_ROUTE = "packages/cloud/src/runtime/routes/weaver.ts";
  const PORTAL_SVC = "packages/cloud/src/services/weaverPortalService.ts";
  const BLACKLIST_REST_RE = /\{[^}]*:\s*_[A-Za-z0-9_]+[^}]*\.\.\.[A-Za-z_$][\w$]*\s*\}/;

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      if (rel === ROUTER_FILE) {
        if (!clean.includes("sanitizeErrorDetails(") || /\bdetails\s*:\s*err\.details\b/.test(clean)) {
          out.push(`${rel}: AppError.details exit must sanitize via sanitizeErrorDetails()`);
        }
      }
      if (rel === WEAVER_ROUTE) {
        if (!clean.includes('from "../projection.ts"') || !clean.includes("pick(") || BLACKLIST_REST_RE.test(clean)) {
          out.push(`${rel}: weaver routes must project DTOs via ../projection.ts allowlist without blacklist destructuring`);
        }
        if (/return\s+sanitizeUserForClient\s*\(/.test(clean) || /=>\s*sanitizeUserForClient\s*\(/.test(clean)) {
          out.push(`${rel}: weaver routes must not return raw sanitizeUserForClient() (leaks openid/unionid/poolTier)`);
        }
      }
      if (rel === PORTAL_SVC && BLACKLIST_REST_RE.test(clean)) {
        out.push(`${rel}: blacklist rest-destructuring sanitization is forbidden in weaverPortalService`);
      }
    }
    return out;
  };

  assert.equal(scan([
    { rel: ROUTER_FILE, content: 'const safeDetails = err.details !== undefined ? sanitizeErrorDetails(err.details) : undefined; return { ok: false, ...(safeDetails !== undefined ? { details: safeDetails } : {}) };' },
    { rel: WEAVER_ROUTE, content: 'import { pick } from "../projection.ts"; export const r = () => pick(doc, "_id");' },
    { rel: PORTAL_SVC, content: 'export async function loadWeaverDashboardData() { return {}; }' },
  ]).length, 0);

  for (const bad of [
    { rel: ROUTER_FILE, content: 'return { ok: false, details: err.details };' },
    { rel: WEAVER_ROUTE, content: 'import { pick } from "../projection.ts"; const fn = (u) => { const { bankCardEncrypted: _b, ...rest } = u; return rest; };' },
    { rel: WEAVER_ROUTE, content: 'import { pick } from "../projection.ts"; export const r = () => sanitizeUserForClient(u);' },
    { rel: PORTAL_SVC, content: 'const strip = ({ supplierId: _s, ...rest }) => rest;' },
  ]) {
    assert.ok(scan([bad]).length >= 1, `expected PR-20a guard violation for ${bad.rel}: ${bad.content}`);
  }

  const liveFiles = [ROUTER_FILE, WEAVER_ROUTE, PORTAL_SVC].map((rel) => ({ rel, content: fs.readFileSync(path.join(ROOT, rel), "utf8") }));
  assert.deepEqual(scan(liveFiles), []);
});

test("Architecture guard: PR-20b enforces explicit allowlist projections on buyer routes and shared ticket helper", async () => {
  const { lexJsTs } = await loadJsLexer();
  const BUYER_ROUTE = "packages/cloud/src/runtime/routes/buyer.ts";
  const ROUTE_HELPERS = "packages/cloud/src/runtime/routes/helpers.ts";
  const ANY_REST_DESTRUCTURE_RE = /(?:const|let|var)\s*\{[^}]*,\s*\.\.\.[A-Za-z_$][\w$]*\s*\}\s*=/;
  const BUYER_ROUTE_KEY_RE = /"(buyer\.[A-Za-z0-9_]+)"\s*:/g;

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      if (rel === BUYER_ROUTE) {
        if (!clean.includes('from "../projection.ts"') || !clean.includes("pick(") || ANY_REST_DESTRUCTURE_RE.test(clean) || /\bstripOrderWeaverLinks\b|\.\.\.res\b|\.\.\.safeRes\b|\bObject\.assign\b/.test(clean)) {
          out.push(`${rel}: buyer routes must project DTOs via ../projection.ts allowlist without blacklist destructuring or raw ...res spread`);
        }
        const routeIdx = [...clean.matchAll(BUYER_ROUTE_KEY_RE)].map((m) => ({ a: m[1]!, i: m.index! }));
        if (routeIdx.length === 0) {
          out.push(`${rel}: no buyer.* route keys found in buyer route table`);
        } else {
          for (let k = 0; k < routeIdx.length; k++) {
            const slice = clean.slice(routeIdx[k]!.i, routeIdx[k + 1]?.i ?? clean.length);
            const ok = /\b(?:pick|pickOrNull|projectOrder|handleTicketSubmit|handleTicketList)\s*\(/.test(slice);
            if (!ok) out.push(`${rel}: route ${routeIdx[k]!.a} must explicitly project its return DTO`);
          }
        }
      }
      if (rel === ROUTE_HELPERS) {
        if (!clean.includes('from "../projection.ts"')) out.push(`${rel}: must import ../projection.ts`);
        if (!/const\s+projectSafeTicket\s*=\s*\([^)]*\)\s*(?::[^=]+)?=>\s*\(\s*\{\s*\.\.\.pick\s*\(/.test(clean)) {
          out.push(`${rel}: projectSafeTicket must project via pick() allowlist`);
        }
        if (!/return\s+projectSafeTicket\s*\(\s*await\s+submitTicket\s*\(/.test(clean) || !/return\s+mapObjects\s*\(\s*await\s+listTickets\s*\([\s\S]*?,\s*projectSafeTicket\s*\)/.test(clean)) {
          out.push(`${rel}: both handleTicketSubmit and handleTicketList must project tickets via projectSafeTicket`);
        }
      }
    }
    return out;
  };

  assert.equal(scan([
    { rel: BUYER_ROUTE, content: 'import { pick } from "../projection.ts"; export const routes = { "buyer.listCatalog": () => pick(doc, "_id") };' },
    { rel: ROUTE_HELPERS, content: 'import { mapObjects, pick } from "../projection.ts"; const projectSafeTicket = (t) => ({ ...pick(t, "_id") }); export async function a() { return projectSafeTicket(await submitTicket()); } export async function b() { return mapObjects(await listTickets(), projectSafeTicket); }' },
  ]).length, 0);

  const liveBuyer = fs.readFileSync(path.join(ROOT, BUYER_ROUTE), "utf8");
  const liveHelpers = fs.readFileSync(path.join(ROOT, ROUTE_HELPERS), "utf8");

  for (const bad of [
    { rel: BUYER_ROUTE, content: 'import { pick } from "../projection.ts"; export const r = () => pick(doc, "_id");' },
    { rel: BUYER_ROUTE, content: 'import { pick } from "../projection.ts"; const fn = (res) => { const { reservedStockWeaverId, ...publicRes } = res; return publicRes; };' },
    { rel: BUYER_ROUTE, content: 'import { pick } from "../projection.ts"; export const r = (res) => ({ ...res, order: pick(res.order, "_id") });' },
    { rel: BUYER_ROUTE, content: liveBuyer.replace(/"buyer\.requestRefund":[^\n]+/, '"buyer.requestRefund": withBuyer(async ({ ctx, now }, p, u) => mall.requestMpBuyerRefund(ctx.db, { orderId: asOrderId("o"), buyerUserId: u._id, reason: "", nowUtcMs: now })),') },
    { rel: BUYER_ROUTE, content: liveBuyer.replace("export const routes = defineRoutes({", 'export const routes = defineRoutes({\n  "buyer.newRawRoute": withBuyer(async ({ ctx }) => ctx.db.get("orders", "o1")),') },
    { rel: BUYER_ROUTE, content: liveBuyer.replace('"buyer.claimPassport":', '"buyer.claimPassportV2":').replace(/return\s*\{\s*\.\.\.pick\(res,\s*"bagQrCode[^;]+;/, "return res;") },
    { rel: ROUTE_HELPERS, content: liveHelpers.replace(/const projectSafeTicket =[\s\S]*?;/, "const projectSafeTicket = (t) => t;") },
    { rel: ROUTE_HELPERS, content: liveHelpers.replace(/return mapObjects\(await listTickets[\s\S]*?\);/, "return listTickets(ctx.db, {});") },
  ]) {
    assert.ok(scan([bad]).length >= 1, `expected PR-20b guard violation for ${bad.rel}`);
  }

  assert.deepEqual(scan([{ rel: BUYER_ROUTE, content: liveBuyer }, { rel: ROUTE_HELPERS, content: liveHelpers }]), []);
});

test("Architecture guard: PR-20c enforces explicit allowlist projections on all reviewer routes without blacklist destructuring or raw spreads", async () => {
  const { lexJsTs } = await loadJsLexer();
  const REVIEWER_ROUTE = "packages/cloud/src/runtime/routes/reviewer.ts";
  const ANY_REST_DESTRUCTURE_RE = /\{[^}]*,\s*\.\.\.[A-Za-z_$][\w$]*\s*\}/;
  const UNSAFE_OBJECT_SPREAD_RE = /\.\.\.(?!pick(?:Scalars)?\s*\(|projectReviewItem\s*\(|revAuth\s*\(|\(photoSlots\b)/;
  const REVIEWER_ACTIONS = [
    "reviewer.login", "reviewer.listPending", "reviewer.getCard", "reviewer.decide", "reviewer.listHistory",
  ];

  const scan = (content: string): string[] => {
    const out: string[] = [];
    const clean = lexJsTs(content).codeNoComments;
    if (
      !clean.includes('from "../projection.ts"') ||
      !/\bpick(?:Scalars)?\s*\(/.test(clean) ||
      ANY_REST_DESTRUCTURE_RE.test(clean) ||
      UNSAFE_OBJECT_SPREAD_RE.test(clean) ||
      /\bsanitizeReviewerForClient\b|\bObject\.assign\b/.test(clean)
    ) {
      out.push(`${REVIEWER_ROUTE}: reviewer routes must project DTOs via ../projection.ts allowlist without sanitizeReviewerForClient, rest destructuring, or raw spreads`);
    }
    if (clean.includes("defineRoutes(")) {
      const routeIdx = REVIEWER_ACTIONS.map((a) => {
        const m = clean.match(new RegExp(`["']${a.replace(".", "\\.")}["']\\s*:`));
        return { a, i: m?.index ?? -1 };
      }).filter((x) => x.i >= 0).sort((x, y) => x.i - y.i);
      if (routeIdx.length !== REVIEWER_ACTIONS.length) {
        out.push(`${REVIEWER_ROUTE}: expected all ${REVIEWER_ACTIONS.length} reviewer.* routes in defineRoutes`);
      } else {
        const header = clean.slice(0, routeIdx[0]!.i);
        if (!/projectReviewer\s*=\s*[^;]*pickScalars\s*\(/.test(header) || !/projectReviewItem\s*=\s*[\s\S]*?pickScalars\s*\(/.test(header) || !/projectBlindCard\s*=\s*[\s\S]*?projectReviewItem\s*\(/.test(header)) {
          out.push(`${REVIEWER_ROUTE}: reviewer projection helpers must delegate to pickScalars/projectReviewItem`);
        }
        const byAction = new Map(routeIdx.map((r, k) => [r.a, clean.slice(r.i, routeIdx[k + 1]?.i ?? clean.length)]));
        if (!/projectReviewer\s*\(/.test(byAction.get("reviewer.login")!)) out.push(`${REVIEWER_ROUTE}: reviewer.login must project reviewer`);
        const lp = byAction.get("reviewer.listPending")!;
        if (!/projectReviewer\s*\(/.test(lp) || !/pickScalars\s*\(\s*res\.stats\b/.test(lp) || !/projectReviewItem\b/.test(lp)) out.push(`${REVIEWER_ROUTE}: reviewer.listPending must project reviewer, stats, and pendingReviews`);
        if (!/projectBlindCard\s*\(/.test(byAction.get("reviewer.getCard")!)) out.push(`${REVIEWER_ROUTE}: reviewer.getCard must project via projectBlindCard`);
        if (!/pickScalars\s*\([\s\S]*["']reviewStatus verdict decisionId["']\s*\)/.test(byAction.get("reviewer.decide")!)) out.push(`${REVIEWER_ROUTE}: reviewer.decide must project via pickScalars allowlist`);
        const lh = byAction.get("reviewer.listHistory")!;
        if (!/projectReviewer\s*\(/.test(lh) || !/pickScalars\s*\(\s*res\.stats\b/.test(lh) || !/mapObjects\s*\(\s*res\.decisions\b[\s\S]*?pickScalars\s*\(/.test(lh)) {
          out.push(`${REVIEWER_ROUTE}: reviewer.listHistory must project reviewer, stats, and decisions`);
        }
      }
    }
    return out;
  };

  assert.equal(scan('import { pickScalars } from "../projection.ts"; export const r = () => pickScalars(doc, "_id");').length, 0);
  const liveReviewer = fs.readFileSync(path.join(ROOT, REVIEWER_ROUTE), "utf8");
  for (const bad of [
    'import { pickScalars } from "../projection.ts"; const fn = (r) => { const { passwordHash, ...safe } = r; return safe; };',
    liveReviewer.replace("const projectReviewer = (r: Omit<ReviewerAccountDoc, \"passwordHash\">): ReviewerSelfView => pickScalars(r, REVIEWER_SPEC);", "const projectReviewer = ({ passwordHash, ...safe }: ReviewerAccountDoc) => safe;"),
    liveReviewer.replace("return { reviewer: projectReviewer(res.reviewer), stats: pickScalars(res.stats, `pendingCount ${STATS_SPEC}`), pendingReviews: await resolveReviewPhotos(ctx, mapObjects(res.pendingReviews, projectReviewItem).slice(0, limit)) };", "return { ...res, reviewer: projectReviewer(res.reviewer) };"),
    liveReviewer.replace("return { reviewer: projectReviewer(res.reviewer), stats: pickScalars(res.stats, STATS_SPEC), decisions: mapObjects(res.decisions, (d: ReviewDecisionDoc) => ({ ...pickScalars(d, \"_id reviewId reviewerId reviewerName skuCode verdict dwellMs createdAt\"), partTags: pickStrArr(d.partTags) })) };", "return { reviewer: projectReviewer(res.reviewer), stats: res.stats, decisions: res.decisions };"),
    liveReviewer.replace('"reviewer.decide":', "'reviewer.decide':").replace(/'reviewer\.decide':[\s\S]*?"reviewer\.listHistory":/, "'reviewer.decide': withReviewer(({ ctx }) => fulfillment.submitReviewerDecision(ctx.db, {} as never)),\n  \"reviewer.listHistory\":"),
    liveReviewer.replace('"reviewStatus verdict decisionId"', '"reviewStatus verdict decisionId finalDecisionBy"'),
    liveReviewer.replace(/const projectBlindCard = [\s\S]*?\}\);/, "const projectBlindCard = (card: ReviewerBlindCardView) => card;"),
    liveReviewer.replace("projectReviewer(acc)", "sanitizeReviewerForClient(acc)"),
  ]) {
    assert.ok(scan(bad).length >= 1, `expected PR-20c guard violation for: ${bad.slice(0, 120)}`);
  }
  assert.deepEqual(scan(liveReviewer), []);
});

test("Architecture guard: PR-20d enforces explicit allowlist projections across all admin routes without blacklist destructuring or raw spreads", async () => {
  const { lexJsTs } = await loadJsLexer();
  const ADMIN_FILES = [
    "packages/cloud/src/runtime/routes/admin.ts",
    "packages/cloud/src/runtime/routes/adminDispatch.ts",
    "packages/cloud/src/runtime/routes/adminHealth.ts",
  ] as const;
  const ANY_REST_DESTRUCTURE_RE = /\{[^}]*,\s*\.\.\.[A-Za-z_$][\w$]*\s*\}/;
  const PROJECTION_CALL_RE = /\b(?:pick|pickScalars|pickKeys|pickList|pickObjRecord|pickNumRecord|pickStrRecord|pickStrArr|pickOrNull|mapObjects|sanitizeAdminBag|sanitizeAdminBagOrNull|project[A-Z]\w*|loadSettings|catalogUpsert|pubUpsert)\s*\(/;

  const scan = (entries: ReadonlyArray<{ rel: string; content: string }>): string[] => {
    const out: string[] = [];
    for (const { rel, content } of entries) {
      const clean = lexJsTs(content).codeNoComments;
      if (
        !clean.includes('from "../projection.ts"') ||
        !/\bpick(?:Scalars|Keys)?\s*\(/.test(clean) ||
        ANY_REST_DESTRUCTURE_RE.test(clean) ||
        /\bsanitizeReviewerForClient\b|\bObject\.assign\b/.test(clean)
      ) {
        out.push(`${rel}: admin routes must project DTOs via ../projection.ts allowlist without sanitizeReviewerForClient, rest destructuring, or Object.assign`);
      }
      if (/data\s*:\s*sanitizeUserForClient\s*\(/.test(clean) || /user\s*:\s*sanitizeUserForClient\s*\(/.test(clean)) {
        out.push(`${rel}: admin routes must wrap sanitizeUserForClient through explicit projectAdminUser allowlist`);
      }
      if (/return\s*\{\s*data\s*:\s*\{\s*\.\.\.res\b/.test(clean)) {
        out.push(`${rel}: admin routes must not return raw { ...res } spread`);
      }
      const defIdx = clean.indexOf("defineRoutes(");
      if (defIdx >= 0) {
        const body = clean.slice(defIdx);
        const matches = [...body.matchAll(/["'](admin\.[A-Za-z0-9_]+)["']\s*:/g)];
        for (let i = 0; i < matches.length; i++) {
          const action = matches[i]![1]!;
          const start = matches[i]!.index!;
          const end = matches[i + 1]?.index ?? body.length;
          const slice = body.slice(start, end);
          if (!PROJECTION_CALL_RE.test(slice)) {
            out.push(`${rel}: route ${action} must explicitly project its return DTO`);
          }
        }
      }
    }
    return out;
  };

  const liveEntries = ADMIN_FILES.map((rel) => ({ rel, content: fs.readFileSync(path.join(ROOT, rel), "utf8") }));
  assert.deepEqual(scan(liveEntries), []);

  // Verify all registered admin.* actions in router.ts are covered by the 3 admin route files
  const routerSrc = lexJsTs(fs.readFileSync(path.join(ROOT, "packages/cloud/src/runtime/router.ts"), "utf8")).codeNoComments;
  const registeredAdmin = [...routerSrc.matchAll(/["'](admin\.[A-Za-z0-9_]+)["']/g)].map((m) => m[1]!);
  const definedAdmin = new Set(liveEntries.flatMap(({ content }) => [...lexJsTs(content).codeNoComments.matchAll(/["'](admin\.[A-Za-z0-9_]+)["']\s*:/g)].map((m) => m[1]!)));
  for (const act of registeredAdmin) {
    assert.ok(definedAdmin.has(act), `PR-20d guard: registered action ${act} missing from admin route modules`);
  }

  const [liveAdmin, liveDispatch, liveHealth] = liveEntries;
  for (const bad of [
    { rel: liveAdmin!.rel, content: 'import { pickScalars } from "../projection.ts"; const f = (r) => { const { passwordHash, ...safe } = r; return safe; };' },
    { rel: liveAdmin!.rel, content: liveAdmin!.content.replace("data: projectAdminUser(res)", "data: sanitizeUserForClient(res)") },
    { rel: liveDispatch!.rel, content: liveDispatch!.content.replace("return { ...projectDouyinCommit(res),", "return { ...res,") },
    { rel: liveHealth!.rel, content: liveHealth!.content.replace("return projectHealthCheck(await runAdminSystemHealthCheck(", "return (await runAdminSystemHealthCheck(").replace("computeCurrentMonthSalesFen(ctx.db, now, id) }));", "computeCurrentMonthSalesFen(ctx.db, now, id) });") },
  ]) {
    assert.ok(scan([bad]).length >= 1, `expected PR-20d guard violation for ${bad.rel}`);
  }
});

test("Architecture guard: BP13-03 isolates ai-review.yml to trusted parallel workflow_run + OWNER /wxtz-arbitrate and locks Stitch Territory S shell exclusions", () => {
  const aiReviewYaml = fs.readFileSync(path.join(ROOT, ".github/workflows/ai-review.yml"), "utf8");
  assert.doesNotMatch(aiReviewYaml, /^\s*pull_request\s*:/m, "ai-review.yml must not expose secrets on pull_request");
  assert.doesNotMatch(aiReviewYaml, /^\s*pull_request_target\s*:/m, "ai-review.yml must not rely on pull_request_target blocked on public repos");
  assert.doesNotMatch(aiReviewYaml, /\btypes:[\s\S]{0,40}?\bcompleted\b/, "ai-review.yml must not serialize behind completed");
  assert.doesNotMatch(aiReviewYaml, /continue-on-error:\s*true/, "ai-review.yml must propagate real Check Run conclusions");
  assert.doesNotMatch(aiReviewYaml, /\bpnpm\s+install\b|\bnpm\s+(?:ci|install)\b/, "ai-review.yml must never run package install hooks");
  assert.match(aiReviewYaml, /^\s*workflow_run:\s*$[\s\S]*?types:\s*\r?\n\s*-\s*requested\b/m);
  assert.match(
    aiReviewYaml,
    /github\.event_name\s*==\s*'workflow_run'\s*&&\s*github\.event\.workflow_run\.event\s*==\s*'pull_request'\s*&&\s*github\.event\.workflow_run\.head_repository\.full_name\s*==\s*github\.repository/,
  );
  assert.equal((aiReviewYaml.match(/uses:\s*actions\/checkout@/g) ?? []).length, 1);
  assert.doesNotMatch(aiReviewYaml, /ref:\s*\$\{\{[^}]*(?:head_sha|head_ref|pull_request\.head)/);
  assert.match(aiReviewYaml, /ref:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/);
  assert.match(aiReviewYaml, /persist-credentials:\s*false/);
  assert.match(aiReviewYaml, /github\.event\.comment\.author_association\s*==\s*'OWNER'/);

  const stitchTerritory = JSON.parse(
    fs.readFileSync(path.join(ROOT, "scripts/stitch-territory.json"), "utf8"),
  ) as { allowedExactPaths: string[]; deniedExactPaths: string[] };
  assert.equal(stitchTerritory.allowedExactPaths.includes("packages/admin/index.html"), false);
  assert.equal(stitchTerritory.deniedExactPaths.includes("packages/admin/index.html"), true);
  assert.equal(stitchTerritory.deniedExactPaths.includes("packages/admin/src/f3b3Core.js"), true);
});

test("Architecture guard: BP13-04 TS7 semantic route DbAdapter flow, wrapper CAS return values, and parse5 Admin index.html security", async () => {
  const mod = (await import(pathToFileURL(path.join(ROOT, "scripts/lint/ts7-semantic-guards.mjs")).href)) as {
    runTs7SemanticGuards: (opts?: { rootDir?: string }) => {
      ok: boolean;
      durationMs: number;
      violations: Array<{ kind: string; file: string; line: number; message: string }>;
    };
    checkAdminIndexHtmlSecurity: (
      rootDir?: string,
      opts?: { htmlSource?: string; relPath?: string },
    ) => Array<{ kind: string; file: string; line: number; message: string }>;
  };

  const live = mod.runTs7SemanticGuards({ rootDir: ROOT });
  assert.equal(live.ok, true, JSON.stringify(live.violations));
  const maxDurationMs = process.env.CI || process.platform === "linux" ? 15_000 : 8_000;
  assert.ok(live.durationMs < maxDurationMs, `Expected TS7 semantic guards < ${maxDurationMs}ms, took ${live.durationMs}ms`);

  const badHtmlCases: ReadonlyArray<readonly [string, string]> = [
    ['<!doctype html><html><body><button onclick="evil()">x</button><script type="module" src="./src/console.js"></script></body></html>', "admin_html_inline_event_handler"],
    ['<!doctype html><html><body><a href="java&#10;script:alert(1)">x</a><script type="module" src="./src/console.js"></script></body></html>', "admin_html_dangerous_url"],
    ['<!doctype html><html><body><iframe src="data:text/html,<script>alert(1)</script>"></iframe><script type="module" src="./src/console.js"></script></body></html>', "admin_html_dangerous_url"],
    ['<!doctype html><html><body><iframe srcdoc="<p>x</p>"></iframe><script type="module" src="./src/console.js"></script></body></html>', "admin_html_srcdoc_forbidden"],
    ['<!doctype html><html><head><base href="https://evil.example/" /></head><body><script type="module" src="./src/console.js"></script></body></html>', "admin_html_dangerous_tag"],
    ['<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://evil.example" /></head><body><script type="module" src="./src/console.js"></script></body></html>', "admin_html_meta_refresh_forbidden"],
    ['<!doctype html><html><body><script>window.x = 1;</script></body></html>', "admin_html_inline_script_forbidden"],
    ['<!doctype html><html><body><script src="https://evil.example/x.js"></script></body></html>', "admin_html_disallowed_script_src"],
    ['<!doctype html><html><body><template><img src="x" onerror="alert(1)" /></template><script type="module" src="./src/console.js"></script></body></html>', "admin_html_inline_event_handler"],
  ];

  for (const [htmlSource, expectedKind] of badHtmlCases) {
    const violations = mod.checkAdminIndexHtmlSecurity(ROOT, { htmlSource });
    assert.ok(
      violations.some((v) => v.kind === expectedKind),
      `Expected ${expectedKind} for HTML fixture ${htmlSource}, got ${JSON.stringify(violations)}`,
    );
  }
});
