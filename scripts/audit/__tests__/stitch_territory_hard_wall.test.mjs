import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const territoryMod = await import(pathToFileURL(path.join(ROOT, "scripts/check-stitch-territory.mjs")).href);
const autoMergeMod = await import(pathToFileURL(path.join(ROOT, "scripts/stitch-auto-merge.mjs")).href);
const hygieneMod = await import(pathToFileURL(path.join(ROOT, "scripts/audit/test-hygiene.mjs")).href);
const insightsMod = await import(pathToFileURL(path.join(ROOT, "scripts/stitch-intake-insights.mjs")).href);

const {
  classifyPrActorAndBranch,
  evaluateStitchTerritoryDiff,
  isTerritorySAllowedPath,
  loadStitchTerritoryConfig,
} = territoryMod;
const { compileCodeownersPattern, parseCodeownersPatterns } = autoMergeMod;
const { EXACT_SYNCED_GENERATED_FILES } = hygieneMod;
const {
  buildBlueprintCardsFromInsights,
  buildBlueprintManifestFromInsights,
  inferFormalModelsForFiles,
  loadFormalModelFileMap,
} = insightsMod;

function resolveLocalImport(fromFile, spec) {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(path.join(ROOT, fromFile)), spec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.js"),
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.mjs$/, ".ts"),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return path.relative(ROOT, cand).replace(/\\/g, "/");
    }
  }
  return null;
}

function collectFormalWatchedFiles() {
  const formalDir = path.join(ROOT, "scripts/formal");
  const watched = new Set();
  const seed = new Set();
  for (const name of fs.readdirSync(formalDir).sort()) {
    if (!/^check-[a-z0-9-]+\.mjs$/.test(name)) continue;
    const src = fs.readFileSync(path.join(formalDir, name), "utf8");
    for (const blockMatch of src.matchAll(/(?:COVERED_FILES|TIER1_ALLOWED_SUPPORT_IMPORTS)\s*=[\s\S]*?\[([\s\S]*?)\]/g)) {
      for (const strMatch of blockMatch[1].matchAll(/"([^"]+)"/g)) {
        watched.add(strMatch[1]);
        seed.add(strMatch[1]);
      }
    }
    for (const tier2Match of src.matchAll(/file\s*:\s*"([^"]+)"/g)) {
      watched.add(tier2Match[1]);
      seed.add(tier2Match[1]);
    }
  }

  const queue = [...seed];
  const visited = new Set();
  const importRe = /(?:from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\))/g;
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || visited.has(cur)) continue;
    visited.add(cur);
    if (!cur.startsWith("packages/cloud/src/") && !cur.startsWith("packages/shared/src/")) continue;
    const abs = path.join(ROOT, cur);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const text = fs.readFileSync(abs, "utf8");
    for (const m of text.matchAll(importRe)) {
      const target = resolveLocalImport(cur, m[1] || m[2]);
      if (target && (target.startsWith("packages/cloud/src/") || target.startsWith("packages/shared/src/"))) {
        watched.add(target);
        if (!visited.has(target)) queue.push(target);
      }
    }
  }
  return watched;
}

test("Territory S is strictly disjoint from all 6 formal models (incl. transitive closures), synced generated files, and CODEOWNERS", () => {
  const config = loadStitchTerritoryConfig(ROOT);
  const codeownersText = fs.readFileSync(path.join(ROOT, ".github/CODEOWNERS"), "utf8");
  const codeownersMatchers = parseCodeownersPatterns(codeownersText).map((pattern) => ({
    pattern,
    re: compileCodeownersPattern(pattern),
  }));
  const matchesCodeowners = (relPath) => codeownersMatchers.some((m) => m.re.test(relPath));

  const formalWatched = collectFormalWatchedFiles();
  assert.ok(formalWatched.size >= 30, `Expected >= 30 formal watched files, got ${formalWatched.size}`);
  for (const rel of formalWatched) {
    assert.equal(isTerritorySAllowedPath(rel, config), false, `Formal watched file must NOT be in Territory S: ${rel}`);
    assert.equal(matchesCodeowners(rel), true, `Formal watched file must be covered by CODEOWNERS: ${rel}`);
  }

  for (const rel of EXACT_SYNCED_GENERATED_FILES) {
    assert.equal(isTerritorySAllowedPath(rel, config), false, `Synced generated file must NOT be in Territory S: ${rel}`);
    assert.equal(matchesCodeowners(rel), true, `Synced generated file must be covered by CODEOWNERS: ${rel}`);
  }

  const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);
  let allowedCount = 0;
  for (const rel of tracked) {
    if (!isTerritorySAllowedPath(rel, config)) continue;
    allowedCount += 1;
    assert.equal(
      matchesCodeowners(rel),
      false,
      `Territory S file must NOT be blocked by CODEOWNERS so auto-merge works: ${rel}`,
    );
  }
  assert.ok(allowedCount > 20, `Expected >20 tracked Territory S files, got ${allowedCount}`);
});

test("Gate-0 stitch territory evaluator enforces identity binding, allowlist, immutable baseline tests, budgets, and forbidden tokens", () => {
  const config = loadStitchTerritoryConfig(ROOT);

  // Non-Stitch PR passes through untouched
  const nonStitch = evaluateStitchTerritoryDiff({
    rootDir: ROOT,
    title: "feat(cloud): add route",
    authorLogin: "ookiisparrow",
    headRef: "feat/my-change",
    files: [{ filename: "packages/cloud/src/kit/ledger.ts", status: "modified", additions: 100, deletions: 0 }],
    config,
  });
  assert.equal(nonStitch.ok, true);
  assert.equal(nonStitch.isStitch, false);

  // Identity spoofing / preserved branch rejections
  assert.equal(
    classifyPrActorAndBranch({ authorLogin: "evil-user", headRef: "stitch/fake", config }).ok,
    false,
  );
  assert.equal(
    classifyPrActorAndBranch({ authorLogin: "google-labs-stitch[bot]", headRef: "feat/sneaky", config }).ok,
    false,
  );
  assert.equal(
    classifyPrActorAndBranch({ authorLogin: "google-labs-stitch[bot]", headRef: "stitch/pr-assets", config }).ok,
    false,
  );

  // Valid Territory S PR with newly added test file passes
  const valid = evaluateStitchTerritoryDiff({
    rootDir: ROOT,
    title: "fix(admin): add accessible label",
    authorLogin: "google-labs-stitch[bot]",
    headRef: "stitch/fix-admin-a11y",
    files: [
      { filename: "packages/admin/src/views/settingsViews.js", status: "modified", additions: 6, deletions: 2, patch: "+// label" },
      { filename: "packages/admin/src/__tests__/new_a11y.test.ts", status: "added", additions: 80, deletions: 0, patch: "+test('a', () => {});" },
    ],
    changedFilesCount: 2,
    config,
  });
  assert.equal(valid.ok, true, JSON.stringify(valid));
  assert.equal(valid.netProdLines, 4);

  // Modifying baseline existing test file is rejected
  const modTest = evaluateStitchTerritoryDiff({
    rootDir: ROOT,
    title: "fix(admin): adjust test",
    authorLogin: "google-labs-stitch[bot]",
    headRef: "stitch/mod-test",
    files: [
      { filename: "packages/admin/src/__tests__/adminAndClients.test.ts", status: "modified", additions: 1, deletions: 1, patch: "+// edit" },
    ],
    config,
  });
  assert.equal(modTest.ok, false);
  assert.ok(modTest.violations.some((v) => v.rule === "existing-test-immutable"));

  for (const denied of [
    "packages/admin/index.html",
    "packages/admin/src/f3b3Core.js",
    "packages/admin/src/safeHtml.js",
    "packages/admin/src/workstationClient.js",
    "packages/admin/src/controllers/workstationBridgeController.js",
    "packages/admin/src/sharedDoudianRules.js",
    "package.json",
    "packages/cloud/src/services/buyerMall.ts",
    "scripts/formal/check-order-split-stock.mjs",
  ]) {
    const res = evaluateStitchTerritoryDiff({
      rootDir: ROOT,
      title: "fix(ui): touch denied",
      authorLogin: "google-labs-stitch[bot]",
      headRef: "stitch/touch-denied",
      files: [{ filename: denied, status: "modified", additions: 1, deletions: 1, patch: "+x" }],
      config,
    });
    assert.equal(res.ok, false, `Expected ${denied} to be blocked`);
    assert.ok(res.violations.some((v) => v.rule === "outside-territory-s"));
  }

  // Entropy refactor PR enforces netProdLines <= 0
  const badRefactor = evaluateStitchTerritoryDiff({
    rootDir: ROOT,
    title: "refactor(admin): tidy css",
    authorLogin: "google-labs-stitch[bot]",
    headRef: "stitch/refactor-css",
    files: [{ filename: "packages/admin/src/styles.css", status: "modified", additions: 5, deletions: 2, patch: "+.a {}" }],
    config,
  });
  assert.equal(badRefactor.ok, false);
  assert.ok(badRefactor.violations.some((v) => v.rule === "entropy-net-growth"));

  const goodRefactor = evaluateStitchTerritoryDiff({
    rootDir: ROOT,
    title: "refactor(admin): remove dead css",
    authorLogin: "google-labs-stitch[bot]",
    headRef: "stitch/refactor-dead-css",
    files: [{ filename: "packages/admin/src/styles.css", status: "modified", additions: 0, deletions: 10, patch: "-.dead {}" }],
    config,
  });
  assert.equal(goodRefactor.ok, true, JSON.stringify(goodRefactor));

  // Forbidden suppression and formal pin tokens
  const badPatch = evaluateStitchTerritoryDiff({
    rootDir: ROOT,
    title: "fix(admin): suppress",
    authorLogin: "google-labs-stitch[bot]",
    headRef: "stitch/bad-patch",
    files: [
      {
        filename: "packages/admin/src/styles.css",
        status: "modified",
        additions: 6,
        deletions: 0,
        patch: [
          "+// oxlint-disable-next-line",
          "+// @ts-ignore",
          "+// @wxtz-allow-swallow",
          "+const x = y as any;",
          "+test.skip('x', () => {});",
          "+export const SYNC_COMMIT = 'abc1234';",
        ].join("\n"),
      },
    ],
    config,
  });
  assert.equal(badPatch.ok, false);
  const rules = new Set(badPatch.violations.map((v) => v.rule));
  assert.ok(rules.has("forbidden-lint-suppression"));
  assert.ok(rules.has("forbidden-ts-suppression"));
  assert.ok(rules.has("forbidden-swallow-suppression"));
  assert.ok(rules.has("forbidden-as-any"));
  assert.ok(rules.has("forbidden-test-skip"));
  assert.ok(rules.has("forbidden-formal-sync-pin"));
});

test("stitch-intake-insights infers formalModels and sets allowNetGrowth=false for entropy cards", () => {
  const modelMap = loadFormalModelFileMap(ROOT);
  const cards = buildBlueprintCardsFromInsights(
    ROOT,
    [
      {
        id: "ent-1",
        title: "Remove dead helpers in buyerMall",
        summary: "Shrink wxtz-api bundle",
        files: ["packages/cloud/src/services/buyerMall.ts"],
        category: "entropy",
      },
    ],
    { modelFilesMap: modelMap },
  );
  assert.equal(cards.length, 1);
  assert.equal(cards[0].allowNetGrowth, false);
  assert.equal(cards[0].requiresHumanGate, true);
  assert.ok(cards[0].formalModels.includes("order-split-stock"));
  assert.ok(cards[0].formalModels.includes("webhook-out-of-order"));
  assert.equal(
    cards[0].formalModels.includes("blind-qc-sla"),
    false,
    "buyerMall.ts must not receive spurious blind-qc-sla tag from broad directory prefix",
  );
  assert.ok(
    inferFormalModelsForFiles(["packages/cloud/src/services/fulfillment/keptStock.ts"], modelMap).includes("blind-qc-sla"),
    "Transitively imported keptStock.ts must infer blind-qc-sla",
  );
  assert.ok(
    inferFormalModelsForFiles(["packages/cloud/src/services/fulfillment"], modelMap).includes("blind-qc-sla"),
    "Directory prefix touchPath packages/cloud/src/services/fulfillment must infer blind-qc-sla",
  );
  assert.deepEqual(
    inferFormalModelsForFiles(["packages/cloud/src/kit/address.ts"], modelMap),
    [],
    "Support-only TIER1_ALLOWED_SUPPORT_IMPORTS files must not inflate Stitch card formalModels",
  );
});

test("stitch-intake-insights manifest export and CLI output conform to blueprint-manifest.schema.json and planner.validate_manifest()", () => {
  const sampleInsights = [
    {
      id: "ent-buyer-1",
      title: "Remove dead helpers in buyerMall",
      summary: "Shrink wxtz-api bundle",
      files: ["packages/cloud/src/services/buyerMall.ts"],
      category: "entropy",
    },
    {
      id: "ui-admin-2",
      title: "Polish settings view focus ring",
      summary: "Keep keyboard focus visible on settings cards",
      files: ["packages/admin/src/views/settingsViews.js"],
      category: "a11y",
    },
  ];
  const manifest = buildBlueprintManifestFromInsights(ROOT, sampleInsights, {
    blueprintId: "stitch-intake-check",
  });
  const cliStdout = execFileSync(
    process.execPath,
    [path.join(ROOT, "scripts/stitch-intake-insights.mjs"), "--stdin", "--blueprint-id", "stitch-intake-check"],
    {
      cwd: ROOT,
      input: JSON.stringify({ insights: sampleInsights }),
      encoding: "utf8",
    },
  );
  const cliManifest = JSON.parse(cliStdout);
  assert.deepEqual(cliManifest, manifest);

  const schema = JSON.parse(
    fs.readFileSync(path.join(ROOT, "docs/blueprints/blueprint-manifest.schema.json"), "utf8"),
  );
  const allowedRootKeys = new Set(Object.keys(schema.properties));
  for (const k of Object.keys(manifest)) {
    assert.ok(allowedRootKeys.has(k), `Unexpected root property not in blueprint-manifest.schema.json: ${k}`);
  }
  for (const reqKey of schema.required) {
    assert.ok(reqKey in manifest, `Missing required root property: ${reqKey}`);
  }
  const allowedBrakeKeys = new Set(Object.keys(schema.properties.brakes.properties));
  for (const k of Object.keys(manifest.brakes)) {
    assert.ok(allowedBrakeKeys.has(k), `Unexpected brakes property: ${k}`);
  }
  const allowedCardKeys = new Set(Object.keys(schema.properties.cards.items.properties));
  for (const card of manifest.cards) {
    for (const k of Object.keys(card)) {
      assert.ok(allowedCardKeys.has(k), `Unexpected card property violating additionalProperties:false: ${k}`);
    }
    for (const reqCardKey of schema.properties.cards.items.required) {
      assert.ok(reqCardKey in card, `Card ${card.id} missing required property: ${reqCardKey}`);
    }
    assert.ok(Array.isArray(card.localTests) && card.localTests.length >= 1);
    assert.match(String(card.note ?? ""), /category=/);
  }

  const pyValidatorOut = execFileSync(
    "python3",
    [
      "-c",
      [
        "import json, sys",
        "from pathlib import Path",
        "sys.path.insert(0, 'scripts/blueprint')",
        "import planner",
        "manifest = json.loads(sys.stdin.read())",
        "errs = planner.validate_manifest(manifest, Path('.').resolve())",
        "print(json.dumps(errs))",
      ].join("\n"),
    ],
    {
      cwd: ROOT,
      input: JSON.stringify(manifest),
      encoding: "utf8",
    },
  ).trim();
  assert.deepEqual(JSON.parse(pyValidatorOut), [], `planner.validate_manifest rejected manifest: ${pyValidatorOut}`);

  // Issue #245: default brakes.maxCardsPerRun stays capped at 5 even with >5 cards
  const manyInsights = Array.from({ length: 7 }, (_, i) => ({
    id: `batch-${i + 1}`,
    title: `Polish view ${i + 1}`,
    files: ["packages/admin/src/views/settingsViews.js"],
    category: "a11y",
  }));
  const defaultCapped = buildBlueprintManifestFromInsights(ROOT, manyInsights);
  assert.equal(defaultCapped.cards.length, 7);
  assert.equal(defaultCapped.brakes.maxCardsPerRun, 5);
  const explicitOverride = buildBlueprintManifestFromInsights(ROOT, manyInsights, {
    brakes: { maxCardsPerRun: 9 },
  });
  assert.equal(explicitOverride.brakes.maxCardsPerRun, 9);
});

test("stitch-intake-insights and planner.py formal coverage match across all 6 models via --dump-formal-coverage --json", () => {
  const cliOut = execFileSync(
    "python3",
    [path.join(ROOT, "scripts/blueprint/planner.py"), "--dump-formal-coverage", "--json"],
    { cwd: ROOT, encoding: "utf8" },
  );
  const cliCoverage = JSON.parse(cliOut);

  const pyLibOut = execFileSync(
    "python3",
    [
      "-c",
      [
        "import json, sys",
        "from pathlib import Path",
        "sys.path.insert(0, 'scripts/blueprint')",
        "import planner",
        "cov = planner.discover_formal_model_coverage(Path('.').resolve())",
        "print(json.dumps({k: sorted(v) for k, v in sorted(cov.items())}))",
      ].join("\n"),
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  const pyLibCoverage = JSON.parse(pyLibOut);

  const jsMap = loadFormalModelFileMap(ROOT);
  const jsCoverage = Object.fromEntries(
    [...jsMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()]),
  );

  const expectedSlugs = [
    "blind-qc-sla",
    "cron-lease-watchdog",
    "dispatch-reship",
    "order-split-stock",
    "payout-settlement",
    "webhook-out-of-order",
  ];
  assert.deepEqual(Object.keys(cliCoverage).sort(), expectedSlugs);
  assert.deepEqual(cliCoverage, pyLibCoverage);
  assert.deepEqual(jsCoverage, cliCoverage);
});

test("stitch-intake-insights deduplicates ids/branches, fails closed on zero-path formal scripts, and preserves normalized category", () => {
  const modelMap = loadFormalModelFileMap(ROOT);
  const cards = buildBlueprintCardsFromInsights(
    ROOT,
    [
      { id: "dup", title: "First dup", files: ["packages/admin/src/styles.css"], category: "  Performance  " },
      { id: "dup", title: "Second dup", files: ["packages/admin/src/styles.css"], category: "Cleanup" },
      {
        id: "shared-prefix-1234567890-abcdefgh-one",
        title: "Long one",
        files: ["packages/admin/src/styles.css"],
        category: "Security",
      },
      {
        id: "shared-prefix-1234567890-abcdefgh-two",
        title: "Long two",
        files: ["packages/admin/src/styles.css"],
        category: "   ",
      },
      { id: "insight-5", title: "Explicit fallback name", files: ["packages/admin/src/styles.css"], category: "a11y" },
      { id: "", title: "中文标题一", files: ["packages/admin/src/styles.css"], category: "ux" },
      { title: "中文标题二", files: ["packages/admin/src/styles.css"], category: "ux" },
    ],
    { modelFilesMap: modelMap },
  );
  assert.equal(cards.length, 7);
  assert.equal(new Set(cards.map((c) => c.id)).size, 7, `IDs must be unique: ${cards.map((c) => c.id).join(", ")}`);
  assert.equal(new Set(cards.map((c) => c.branch)).size, 7, `Branches must be unique: ${cards.map((c) => c.branch).join(", ")}`);
  for (const card of cards) {
    assert.ok(!card.id.endsWith("-"), `ID must not end with trailing hyphen: ${card.id}`);
  }

  assert.equal(cards[0].category, "performance");
  assert.equal(cards[0].allowNetGrowth, true);
  assert.ok(cards[0].branch.startsWith("fix/"));
  assert.equal(cards[1].category, "cleanup");
  assert.equal(cards[1].allowNetGrowth, false);
  assert.ok(cards[1].branch.startsWith("refactor/"));
  assert.equal(cards[2].category, "security");
  assert.equal(cards[3].category, "entropy");
  assert.equal(cards[4].id, "stitch-insight-5");
  assert.equal(cards[5].id, "stitch-insight-6");
  assert.equal(cards[6].id, "stitch-insight-7");

  // Colliding explicit id matching a later non-ASCII fallback slot
  const cjkCollision = buildBlueprintCardsFromInsights(
    ROOT,
    [
      { id: "insight-2", title: "Preoccupied", files: ["packages/admin/src/styles.css"], category: "a11y" },
      { title: "无编号中文标题", files: ["packages/admin/src/styles.css"], category: "a11y" },
    ],
    { modelFilesMap: modelMap },
  );
  assert.equal(new Set(cjkCollision.map((c) => c.id)).size, 2);
  assert.equal(new Set(cjkCollision.map((c) => c.branch)).size, 2);

  // Zero-path scripts/formal/check-*.mjs must fail closed with requiresHumanGate=true
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-stitch-empty-formal-"));
  try {
    const formalDir = path.join(tmpDir, "scripts/formal");
    fs.mkdirSync(formalDir, { recursive: true });
    fs.writeFileSync(path.join(formalDir, "check-empty-model.mjs"), "export const NOTE = 'no paths';\n");
    const emptyMap = loadFormalModelFileMap(tmpDir);
    assert.equal(emptyMap.get("empty-model")?.size, 0);
    const gated = buildBlueprintCardsFromInsights(
      tmpDir,
      [{ id: "ui-1", title: "Adjust button", files: ["packages/admin/src/styles.css"], category: "a11y" }],
    );
    assert.equal(gated.length, 1);
    assert.equal(gated[0].requiresHumanGate, true);
    assert.equal(gated[0].category, "a11y");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("verify.yml and ai-review.yml wire Gate 0 before install/review while keeping Ruleset job names stable", () => {
  const verifyYaml = fs.readFileSync(path.join(ROOT, ".github/workflows/verify.yml"), "utf8");
  assert.equal((verifyYaml.match(/node scripts\/check-stitch-territory\.mjs/g) ?? []).length, 3);
  assert.doesNotMatch(verifyYaml, /fetch-depth:\s*\$\{\{[^}]*&&\s*0\s*\|\|/);
  const aiYaml = fs.readFileSync(path.join(ROOT, ".github/workflows/ai-review.yml"), "utf8");
  assert.equal((aiYaml.match(/node scripts\/check-stitch-territory\.mjs/g) ?? []).length, 1);
});

test("directory-boundary prefix matching, counterpart denials, and rename numstat accounting hold", () => {
  const config = loadStitchTerritoryConfig(ROOT);
  assert.equal(isTerritorySAllowedPath("packages/admin/src/douyinCsvParse.js", config), false);
  assert.equal(isTerritorySAllowedPath("packages/admin/src/workstationClient.d.ts", config), false);
  assert.equal(
    isTerritorySAllowedPath("packages/admin/src-evil/x.js", {
      ...config,
      allowedPrefixes: ["packages/admin/src"],
      deniedPrefixes: [],
    }),
    false,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-stitch-rename-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: tmpDir, encoding: "utf8" });
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    fs.mkdirSync(path.join(tmpDir, "packages/admin/src/views"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "packages/admin/src/views/a.js"),
      Array.from({ length: 12 }, (_, i) => `export const line${i} = ${i};`).join("\n") + "\n",
    );
    git("add", ".");
    git("commit", "-m", "base");
    const baseSha = git("rev-parse", "HEAD").trim();

    git("checkout", "-b", "stitch/rename-test");
    git("mv", "packages/admin/src/views/a.js", "packages/admin/src/views/b.js");
    fs.appendFileSync(
      path.join(tmpDir, "packages/admin/src/views/b.js"),
      Array.from({ length: 10 }, (_, i) => `export const added${i} = ${i};`).join("\n") + "\n",
    );
    git("add", ".");
    git("commit", "-m", "rename with additions");
    const headSha = git("rev-parse", "HEAD").trim();

    const files = territoryMod.buildFilesFromGitRange(tmpDir, baseSha, headSha);
    assert.equal(files.length, 1);
    assert.equal(files[0].status, "renamed");
    assert.equal(files[0].previous_filename, "packages/admin/src/views/a.js");
    assert.equal(files[0].filename, "packages/admin/src/views/b.js");
    assert.equal(files[0].additions, 10);
    assert.equal(files[0].deletions, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Gate 0 rejects 120000 Git symlinks and handles missing entry.patch via local Git blob fallback or missing-patch-fail-closed", () => {
  const config = loadStitchTerritoryConfig(ROOT);

  const directSymlink = evaluateStitchTerritoryDiff({
    rootDir: ROOT,
    title: "fix(admin): sneak symlink",
    authorLogin: "google-labs-stitch[bot]",
    headRef: "stitch/sneak-symlink",
    files: [
      {
        filename: "packages/admin/src/views/link.js",
        status: "added",
        mode: "120000",
        additions: 1,
        deletions: 0,
        patch: "+../../safeHtml.js",
      },
    ],
    config,
  });
  assert.equal(directSymlink.ok, false);
  assert.ok(directSymlink.violations.some((v) => v.rule === "symlink-disallowed"));

  const missingPatchNoBlob = evaluateStitchTerritoryDiff({
    rootDir: ROOT,
    title: "fix(admin): large patchless edit",
    authorLogin: "google-labs-stitch[bot]",
    headRef: "stitch/missing-patch",
    files: [
      {
        filename: "packages/admin/src/views/settingsViews.js",
        status: "modified",
        additions: 15,
        deletions: 0,
      },
    ],
    config,
  });
  assert.equal(missingPatchNoBlob.ok, false);
  assert.ok(missingPatchNoBlob.violations.some((v) => v.rule === "missing-patch-fail-closed"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-stitch-symlink-blob-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: tmpDir, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    fs.mkdirSync(path.join(tmpDir, "packages/admin/src/views"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "packages/admin/src/views/clean.js"), "export const v = 1;\n", "utf8");
    git("add", ".");
    git("commit", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    git("checkout", "-b", "stitch/typechange-symlink");
    fs.unlinkSync(path.join(tmpDir, "packages/admin/src/views/clean.js"));
    fs.symlinkSync("../../../../package.json", path.join(tmpDir, "packages/admin/src/views/clean.js"));
    git("add", ".");
    git("commit", "-m", "replace with symlink");
    const symHead = git("rev-parse", "HEAD");
    const symFiles = territoryMod.buildFilesFromGitRange(tmpDir, baseSha, symHead);
    assert.equal(symFiles.length, 1);
    assert.equal(symFiles[0].mode, "120000");
    const symEval = evaluateStitchTerritoryDiff({
      rootDir: tmpDir,
      headSha: symHead,
      title: "fix(admin): symlink",
      authorLogin: "google-labs-stitch[bot]",
      headRef: "stitch/typechange-symlink",
      files: symFiles,
      config,
    });
    assert.equal(symEval.ok, false);
    assert.ok(symEval.violations.some((v) => v.rule === "symlink-disallowed"));

    git("checkout", "-b", "stitch/clean-blob", baseSha);
    fs.writeFileSync(path.join(tmpDir, "packages/admin/src/views/clean.js"), "export const v = 2;\n", "utf8");
    git("add", ".");
    git("commit", "-m", "clean edit");
    const cleanHead = git("rev-parse", "HEAD");
    const cleanFallback = evaluateStitchTerritoryDiff({
      rootDir: tmpDir,
      headSha: cleanHead,
      title: "fix(admin): clean blob fallback",
      authorLogin: "google-labs-stitch[bot]",
      headRef: "stitch/clean-blob",
      files: [
        {
          filename: "packages/admin/src/views/clean.js",
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: "",
        },
      ],
      config,
    });
    assert.equal(cleanFallback.ok, true, JSON.stringify(cleanFallback));

    git("checkout", "-b", "stitch/dirty-blob", baseSha);
    fs.writeFileSync(
      path.join(tmpDir, "packages/admin/src/views/clean.js"),
      "// oxlint-disable-next-line\nexport const v = /** @type {any} */ (2);\n// @ts-ignore\n",
      "utf8",
    );
    git("add", ".");
    git("commit", "-m", "hidden suppressions");
    const dirtyHead = git("rev-parse", "HEAD");
    const dirtyFallback = evaluateStitchTerritoryDiff({
      rootDir: tmpDir,
      headSha: dirtyHead,
      title: "fix(admin): hidden suppressions",
      authorLogin: "google-labs-stitch[bot]",
      headRef: "stitch/dirty-blob",
      files: [
        {
          filename: "packages/admin/src/views/clean.js",
          status: "modified",
          additions: 3,
          deletions: 1,
        },
      ],
      config,
    });
    assert.equal(dirtyFallback.ok, false);
    const hitRules = new Set(dirtyFallback.violations.map((v) => v.rule));
    assert.ok(hitRules.has("forbidden-lint-suppression"));
    assert.ok(hitRules.has("forbidden-ts-suppression"));

    const pureRenameZeroLines = evaluateStitchTerritoryDiff({
      rootDir: tmpDir,
      headSha: dirtyHead,
      title: "refactor(admin): pure zero-line rename",
      authorLogin: "google-labs-stitch[bot]",
      headRef: "stitch/pure-rename",
      files: [
        {
          filename: "packages/admin/src/views/clean.js",
          previous_filename: "packages/admin/src/views/oldClean.js",
          status: "renamed",
          additions: 0,
          deletions: 0,
          patch: "",
        },
      ],
      config,
    });
    assert.equal(pureRenameZeroLines.ok, true, JSON.stringify(pureRenameZeroLines));

    git("checkout", "-b", "stitch/bracket-path", baseSha);
    fs.writeFileSync(path.join(tmpDir, "packages/admin/src/views/[id].js"), "export const routeId = 1;\n", "utf8");
    git("add", ".");
    git("commit", "-m", "add bracket filename");
    const bracketHead = git("rev-parse", "HEAD");
    const bracketFallback = evaluateStitchTerritoryDiff({
      rootDir: tmpDir,
      headSha: bracketHead,
      title: "feat(admin): bracket route view",
      authorLogin: "google-labs-stitch[bot]",
      headRef: "stitch/bracket-path",
      files: [
        {
          filename: "packages/admin/src/views/[id].js",
          status: "added",
          additions: 1,
          deletions: 0,
          patch: "",
        },
      ],
      config,
    });
    assert.equal(bracketFallback.ok, true, JSON.stringify(bracketFallback));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
