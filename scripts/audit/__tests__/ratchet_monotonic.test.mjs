import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildP0RuntimeExtension } from "../bypass-range-p0.mjs";
import { checkRatchet, compareBaselinesMonotonic, scanSwallowedErrors } from "../ratchet.mjs";

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(AUDIT_DIR, "../..");
const AUDIT_FILES = ["ratchet.mjs", "suppression-guard.mjs", "test-hygiene.mjs", "js-lexer.mjs"];

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeBaseBaseline(overrides = {}) {
  return {
    schemaVersion: 3,
    defaultMaxFileLines: 1200,
    maxProseCommentLines: 84,
    swallowedErrors: {
      shared: 0,
      cloud: 1,
      workstation: 0,
      admin: 0,
      "mp-weaver": 0,
      "mp-buyer": 0,
    },
    watchedFileLines: {
      "packages/cloud/src/watched.ts": 500,
    },
    fileLineAllowlist: {
      "packages/cloud/src/large.ts": 1300,
    },
    r6ClassBans: {
      orderPackageStatusInLiteralOutsideRegistry: 0,
      directPostAlertWebhookOutsideAlertExit: 0,
    },
    ...overrides,
  };
}

function initRatchetTempRepo(initialBaseline, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-ratchet-mono-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Test Bot"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  fs.mkdirSync(path.join(dir, "scripts/audit"), { recursive: true });
  for (const name of AUDIT_FILES) {
    fs.copyFileSync(path.join(AUDIT_DIR, name), path.join(dir, "scripts/audit", name));
  }
  const srcNm = path.join(REPO_ROOT, "node_modules");
  if (fs.existsSync(srcNm)) {
    fs.symlinkSync(srcNm, path.join(dir, "node_modules"), "dir");
  }
  if (opts.includeBaselineInInit !== false) {
    fs.writeFileSync(
      path.join(dir, "scripts/audit/ratchet-baseline.json"),
      `${JSON.stringify(initialBaseline, null, 2)}\n`,
      "utf8",
    );
  }
  fs.writeFileSync(path.join(dir, "README.md"), "init\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "base"]);
  const baseSha = runGit(dir, ["rev-parse", "HEAD"]);
  return { dir, baseSha };
}

function runRatchetCli(cwd, args = [], extraEnv = {}) {
  const env = { ...process.env };
  delete env.WXTZ_DIFF_BASE;
  delete env.WXTZ_ALLOW_BASELINE_INCREASE_REASON;
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [path.join(cwd, "scripts/audit/ratchet.mjs"), ...args], {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function writeBaseline(dir, baseline) {
  fs.writeFileSync(
    path.join(dir, "scripts/audit/ratchet-baseline.json"),
    `${JSON.stringify(baseline, null, 2)}\n`,
    "utf8",
  );
}

test("compareBaselinesMonotonic allows identical or tightened baselines including removing fileLineAllowlist entries", () => {
  const base = makeBaseBaseline();
  assert.deepEqual(compareBaselinesMonotonic(base, makeBaseBaseline()), { ok: true, regressions: [] });

  const tightened = makeBaseBaseline({
    defaultMaxFileLines: 1100,
    maxProseCommentLines: 80,
    swallowedErrors: { ...base.swallowedErrors, cloud: 0 },
    watchedFileLines: { "packages/cloud/src/watched.ts": 450 },
    fileLineAllowlist: {},
    r6ClassBans: { ...base.r6ClassBans },
  });
  assert.deepEqual(compareBaselinesMonotonic(base, tightened), { ok: true, regressions: [] });
});

test("compareBaselinesMonotonic rejects increases, new fileLineAllowlist entries, and removed required metrics", () => {
  const base = makeBaseBaseline();
  const raised = makeBaseBaseline({
    defaultMaxFileLines: 1250,
    maxProseCommentLines: 90,
    swallowedErrors: { ...base.swallowedErrors, shared: 1 },
    watchedFileLines: { "packages/cloud/src/watched.ts": 510 },
    fileLineAllowlist: {
      "packages/cloud/src/large.ts": 1350,
      "packages/admin/src/new-large.ts": 1400,
    },
    r6ClassBans: {
      ...base.r6ClassBans,
      orderPackageStatusInLiteralOutsideRegistry: 2,
    },
  });
  const raisedRes = compareBaselinesMonotonic(base, raised);
  assert.equal(raisedRes.ok, false);
  assert.equal(raisedRes.regressions.length, 7);
  assert.ok(raisedRes.regressions.some((r) => r.includes("defaultMaxFileLines")));
  assert.ok(raisedRes.regressions.some((r) => r.includes("maxProseCommentLines")));
  assert.ok(raisedRes.regressions.some((r) => r.includes('swallowedErrors["shared"]')));
  assert.ok(raisedRes.regressions.some((r) => r.includes('watchedFileLines["packages/cloud/src/watched.ts"]')));
  assert.ok(raisedRes.regressions.some((r) => r.includes('fileLineAllowlist["packages/cloud/src/large.ts"]')));
  assert.ok(raisedRes.regressions.some((r) => r.includes('fileLineAllowlist["packages/admin/src/new-large.ts"]')));
  assert.ok(raisedRes.regressions.some((r) => r.includes('r6ClassBans["orderPackageStatusInLiteralOutsideRegistry"]')));

  const missingKeys = makeBaseBaseline({
    watchedFileLines: {},
    swallowedErrors: {
      shared: 0,
      workstation: 0,
      admin: 0,
      "mp-weaver": 0,
      "mp-buyer": 0,
    },
    r6ClassBans: {
      orderPackageStatusInLiteralOutsideRegistry: 0,
    },
  });
  delete missingKeys.defaultMaxFileLines;
  delete missingKeys.maxProseCommentLines;
  const missingRes = compareBaselinesMonotonic(base, missingKeys);
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.regressions.some((r) => r.includes("defaultMaxFileLines")));
  assert.ok(missingRes.regressions.some((r) => r.includes("maxProseCommentLines")));
  assert.ok(missingRes.regressions.some((r) => r.includes('swallowedErrors["cloud"]')));
  assert.ok(missingRes.regressions.some((r) => r.includes('watchedFileLines["packages/cloud/src/watched.ts"]')));
  assert.ok(missingRes.regressions.some((r) => r.includes('r6ClassBans["directPostAlertWebhookOutsideAlertExit"]')));
});

test("ratchet CLI enforces base monotonicity via --base, --base=, and WXTZ_DIFF_BASE while allowing explicit override warning", () => {
  const base = makeBaseBaseline({ watchedFileLines: {} });
  const { dir, baseSha } = initRatchetTempRepo(base);
  try {
    const raised = makeBaseBaseline({
      watchedFileLines: {},
      maxProseCommentLines: 90,
      swallowedErrors: { ...base.swallowedErrors, shared: 2 },
      fileLineAllowlist: {
        ...base.fileLineAllowlist,
        "packages/shared/src/huge.ts": 1250,
      },
    });
    writeBaseline(dir, raised);

    const noBaseRes = runRatchetCli(dir);
    assert.equal(noBaseRes.status, 0, noBaseRes.stderr);
    assert.match(noBaseRes.stdout, /Ratchet check PASSED\./);

    const zeroBaseRes = runRatchetCli(dir, [], { WXTZ_DIFF_BASE: "0".repeat(40) });
    assert.equal(zeroBaseRes.status, 0, zeroBaseRes.stderr);
    assert.match(zeroBaseRes.stdout, /Ratchet check PASSED\./);

    const flagRes = runRatchetCli(dir, ["--base", baseSha]);
    assert.equal(flagRes.status, 1);
    assert.match(flagRes.stderr, /baselineRegression\[/);
    assert.match(flagRes.stderr, /maxProseCommentLines/);
    assert.match(flagRes.stderr, /swallowedErrors\["shared"\]/);
    assert.match(flagRes.stderr, /fileLineAllowlist\["packages\/shared\/src\/huge\.ts"\]/);

    const eqRes = runRatchetCli(dir, [`--base=${baseSha}`]);
    assert.equal(eqRes.status, 1);
    assert.match(eqRes.stderr, /baselineRegression\[/);

    const envRes = runRatchetCli(dir, [], { WXTZ_DIFF_BASE: baseSha });
    assert.equal(envRes.status, 1);
    assert.match(envRes.stderr, /baselineRegression\[/);

    const overrideRes = runRatchetCli(dir, ["--json"], {
      WXTZ_DIFF_BASE: baseSha,
      WXTZ_ALLOW_BASELINE_INCREASE_REASON: "approved temporary bump",
    });
    assert.equal(overrideRes.status, 0, overrideRes.stderr);
    assert.match(overrideRes.stderr, /\[NEEDS_HUMAN_REVIEW\]/);
    assert.match(overrideRes.stderr, /maxProseCommentLines/);
    const parsedJson = JSON.parse(overrideRes.stdout);
    assert.equal(parsedJson.ok, true);
    assert.equal(parsedJson.warnings.length, 1);
    assert.match(parsedJson.warnings[0], /\[NEEDS_HUMAN_REVIEW\]/);

    const removedAllowlist = makeBaseBaseline({
      watchedFileLines: {},
      fileLineAllowlist: {},
    });
    writeBaseline(dir, removedAllowlist);
    const shrinkRes = runRatchetCli(dir, ["--base", baseSha]);
    assert.equal(shrinkRes.status, 0, shrinkRes.stderr);
    assert.match(shrinkRes.stdout, /Ratchet check PASSED\./);

    const removedMetric = makeBaseBaseline({
      watchedFileLines: {},
      swallowedErrors: {
        cloud: 1,
        workstation: 0,
        admin: 0,
        "mp-weaver": 0,
        "mp-buyer": 0,
      },
    });
    writeBaseline(dir, removedMetric);
    const removedMetricRes = runRatchetCli(dir, ["--base", baseSha]);
    assert.equal(removedMetricRes.status, 1);
    assert.match(removedMetricRes.stderr, /baselineRegression\[/);
    assert.match(removedMetricRes.stderr, /swallowedErrors\["shared"\]/);

    const missingArgRes = runRatchetCli(dir, ["--base"]);
    assert.equal(missingArgRes.status, 1);
    const flagInjectRes = runRatchetCli(dir, ["--base", "--json"]);
    assert.equal(flagInjectRes.status, 1);
    const unknownRefRes = runRatchetCli(dir, ["--base", "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"]);
    assert.equal(unknownRefRes.status, 1);
    assert.match(unknownRefRes.stderr, /baselineRegression\[/);

    const prevBase = process.env.WXTZ_DIFF_BASE;
    process.env.WXTZ_DIFF_BASE = baseSha;
    try {
      const apiRes = checkRatchet({
        rootDir: dir,
        baselinePath: path.join(dir, "scripts/audit/ratchet-baseline.json"),
      });
      assert.equal(apiRes.violations.some((v) => v.startsWith("baselineRegression[")), false);
    } finally {
      if (prevBase === undefined) delete process.env.WXTZ_DIFF_BASE;
      else process.env.WXTZ_DIFF_BASE = prevBase;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ratchet CLI passes when baseline file did not exist in base commit yet", () => {
  const base = makeBaseBaseline({ watchedFileLines: {} });
  const { dir, baseSha } = initRatchetTempRepo(base, { includeBaselineInInit: false });
  try {
    writeBaseline(dir, base);
    const res = runRatchetCli(dir, ["--base", baseSha]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Ratchet check PASSED\./);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ratchet CLI --tighten lowers baseline strictly downward, is idempotent, and refuses increases", () => {
  const base = makeBaseBaseline({
    watchedFileLines: {},
    maxProseCommentLines: 5,
    swallowedErrors: {
      shared: 0,
      cloud: 1,
      workstation: 0,
      admin: 0,
      "mp-weaver": 0,
      "mp-buyer": 0,
    },
    fileLineAllowlist: {
      "packages/cloud/src/large.ts": 1300,
    },
  });
  const { dir } = initRatchetTempRepo(base);
  try {
    fs.mkdirSync(path.join(dir, "packages/shared/src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "packages/shared/src/clean.ts"), "// one line\nexport const x = 1;\n", "utf8");

    const comboRes = runRatchetCli(dir, ["--tighten", "--allow-increase"]);
    assert.equal(comboRes.status, 1);
    assert.match(comboRes.stderr, /Cannot combine --tighten with --allow-increase/);

    const tightenRes = runRatchetCli(dir, ["--tighten"]);
    assert.equal(tightenRes.status, 0, tightenRes.stderr);
    assert.match(tightenRes.stdout, /maxProseCommentLines: 5 -> 1/);
    assert.match(tightenRes.stdout, /swallowedErrors\["cloud"\]: 1 -> 0/);
    assert.match(tightenRes.stdout, /fileLineAllowlist\["packages\/cloud\/src\/large\.ts"\]: 1300 -> removed/);

    const updated = JSON.parse(fs.readFileSync(path.join(dir, "scripts/audit/ratchet-baseline.json"), "utf8"));
    assert.equal(updated.maxProseCommentLines, 1);
    assert.equal(updated.swallowedErrors.cloud, 0);
    assert.deepEqual(updated.fileLineAllowlist, {});

    const againRes = runRatchetCli(dir, ["--tighten", "--json"]);
    assert.equal(againRes.status, 0, againRes.stderr);
    const againJson = JSON.parse(againRes.stdout);
    assert.equal(againJson.tightened, false);
    assert.deepEqual(againJson.tightenedFields, []);

    fs.writeFileSync(
      path.join(dir, "packages/shared/src/clean.ts"),
      "// line 1\n// line 2\n// line 3\nexport const x = 1;\n",
      "utf8",
    );
    const refuseRes = runRatchetCli(dir, ["--tighten"]);
    assert.equal(refuseRes.status, 1);
    assert.match(refuseRes.stderr, /maxProseCommentLines: 1 -> 3/);
    const untouched = JSON.parse(fs.readFileSync(path.join(dir, "scripts/audit/ratchet-baseline.json"), "utf8"));
    assert.equal(untouched.maxProseCommentLines, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check-weaver-ux STATIC_EMOJI_BAN scans <style> content (#151/#150)", async () => {
  const guardUrl = pathToFileURL(path.join(REPO_ROOT, ".agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs")).href;
  const { checkWeaverUxStaticSource } = await import(guardUrl);
  const badStyle = `<!doctype html><html><head><style>.badge::before { content: "🚀"; }</style></head><body>ok</body></html>`;
  const badHits = checkWeaverUxStaticSource(badStyle);
  assert.ok(badHits.some((m) => m.includes("STATIC_EMOJI_BAN")), JSON.stringify(badHits));

  const cleanStyle = `<!doctype html><html><head><style>.badge::before { content: ""; }</style></head><body>ok</body></html>`;
  const cleanHits = checkWeaverUxStaticSource(cleanStyle);
  assert.equal(cleanHits.some((m) => m.includes("STATIC_EMOJI_BAN")), false, JSON.stringify(cleanHits));
});

test("scanSwallowedErrors falls back to lexical scan for unparseable TemplateLiteral quasis (#151/#150)", () => {
  const htmlLine1 = "const page = `<script>try { f(); } catch (e) {}</script>`;";
  const r1 = scanSwallowedErrors(htmlLine1, { todayIso: "2026-12-28" });
  assert.equal(r1.hits.length, 1);
  assert.equal(r1.hits[0].kind, "empty_catch");
  assert.equal(r1.hits[0].line, 1);

  const htmlLine2 = "const a = 1;\nconst page = `<script>try { f(); } catch (e) {}</script>`;";
  const r2 = scanSwallowedErrors(htmlLine2, { todayIso: "2026-12-28" });
  assert.equal(r2.hits.length, 1);
  assert.equal(r2.hits[0].kind, "empty_catch");
  assert.equal(r2.hits[0].line, 2);

  const interpDotCatch = "const a = 1;\nconst s = `${prefix}.catch(() => {})`;";
  const r3 = scanSwallowedErrors(interpDotCatch, { todayIso: "2026-12-28" });
  assert.equal(r3.hits.length, 1);
  assert.equal(r3.hits[0].line, 2);

  const proseTpl = "const a = 1;\nconst msg = `Failed to catch error details`;";
  assert.deepEqual(scanSwallowedErrors(proseTpl, { todayIso: "2026-12-28" }).hits, []);

  const topLevelSyntaxErr = "const broken = ;";
  const rErr = scanSwallowedErrors(topLevelSyntaxErr, { todayIso: "2026-12-28" });
  assert.equal(rErr.hits.length, 1);
  assert.equal(rErr.hits[0].kind, "parse_error");
});

test("bypass-range-p0 resolves node_modules relative to script/repo root rather than process.cwd() (#151)", () => {
  const ext = buildP0RuntimeExtension();
  const srcNmLine = ext.snippets.find((line) => line.includes("const srcNm ="));
  assert.ok(srcNmLine, "Expected const srcNm assignment in B35 runtime extension");
  assert.equal(srcNmLine.includes("process.cwd()"), false, srcNmLine);
  assert.ok(srcNmLine.includes(JSON.stringify(path.join(REPO_ROOT, "node_modules"))), srcNmLine);
});
