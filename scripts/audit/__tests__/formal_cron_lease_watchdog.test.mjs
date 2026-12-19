import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  COVERED_FILES,
  MUTANT_EXPECTATIONS,
  REQUIRED_MAIN_INVARIANTS,
  SYNC_COMMIT,
  SYNC_COVERED_SHA256,
  checkSkillSyncParity,
  evaluateCronLeaseWatchdogDrift,
  runCronLeaseWatchdogCheck,
  validateCronLeaseWatchdogConfigs,
} from "../../formal/check-cron-lease-watchdog.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const ALLOWED_VIEW_EXPORTS = ["colors", "group", "state", "step", "title"];
const ALLOWED_COLORS = new Set(["blue", "orange", "purple", "yellow", "teal", "tan", "pink"]);
const FORBIDDEN_BUZZWORDS = [
  "赋能", "抓手", "闭环", "颗粒度", "对齐", "心智", "打法", "生态位",
  "降维", "沉淀", "底层逻辑", "组合拳", "赛道", "拉通", "矩阵", "天花板",
  "护城河", "痛点", "痒点", "爽点", "复盘", "发力", "串联", "联动",
  "透传", "倒逼", "提效", "降本", "生态", "链路", "口径", "画像",
  "协同", "范式", "维度", "机制化", "中台", "基建", "心流", "收口",
];

function stripTlaComments(src) {
  return src.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\\\*[^\n]*/g, "");
}

function parseInvariants(cfgSrc) {
  const out = [];
  for (const line of stripTlaComments(cfgSrc).split(/\r?\n/)) {
    const m = line.match(/^\s*INVARIANT\s+(.+)$/);
    if (!m) continue;
    for (const tok of m[1].trim().split(/\s+/)) {
      if (tok) out.push(tok);
    }
  }
  return [...new Set(out)];
}

function parseNextActions(tlaSrc) {
  const match = stripTlaComments(tlaSrc).match(/^Next\s*==([\s\S]*?)(?=^\w+\s*==|^={4,}|$(?![\r\n]))/m);
  assert.ok(match, "Next definition must exist in .tla");
  const out = [];
  for (const raw of match[1].split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("\\/")) continue;
    const body = line.slice(2).trim();
    const ex = body.match(/\\E\s+[^:]+:\s*([A-Za-z_][A-Za-z0-9_]*)/);
    if (ex) {
      out.push(ex[1]);
      continue;
    }
    const plain = body.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
    if (plain) out.push(plain[1]);
  }
  return [...new Set(out)];
}

function parseTypeOkEnums(tlaSrc) {
  const match = stripTlaComments(tlaSrc).match(/^TypeOK\s*==([\s\S]*?)(?=^\w+\s*==|^={4,})/m);
  assert.ok(match, "TypeOK definition must exist in .tla");
  const out = {};
  const re = /([A-Za-z_][A-Za-z0-9_]*)\s*\\in\s*(?:\[\s*[A-Za-z_][A-Za-z0-9_]*\s*->\s*)?\{([^}]+)\}/g;
  for (const m of match[1].matchAll(re)) {
    const vals = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    if (vals.length > 0) out[m[1]] = [...new Set(vals)];
  }
  return out;
}

function validateMermaidStructure(mermaidText) {
  assert.match(mermaidText, /^---\ntitle: ".+"\n---\nstateDiagram-v2\n/);
  assert.ok(!/<\/?[A-Za-z][^>]*>/.test(mermaidText), "Mermaid must not contain raw HTML tags");
  assert.ok(!/\[\[/.test(mermaidText), "Mermaid must not contain unescaped double brackets");
  assert.ok(!/::/.test(mermaidText), "Mermaid must not contain double colons");
  assert.ok(!/\bundefined\b|\bNaN\b|\[object Object\]/.test(mermaidText), "Mermaid must not leak JS sentinel values");
  assert.equal((mermaidText.match(/\{/g) ?? []).length, (mermaidText.match(/\}/g) ?? []).length);

  const declaredIds = new Set();
  const edges = [];
  for (const raw of mermaidText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line === "---" || line.startsWith("title:") || line === "stateDiagram-v2") continue;
    if (line === "}" || line === "--" || line.startsWith("direction ")) continue;
    if (line.startsWith("classDef ") || line.startsWith("class ")) continue;
    const stateMatch = line.match(/^state\s+"([^"]*)"\s+as\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\{)?$/);
    if (stateMatch) {
      declaredIds.add(stateMatch[2]);
      continue;
    }
    const edgeMatch = line.match(/^(\[\*\]|[A-Za-z_][A-Za-z0-9_]*)\s+-->\s+([A-Za-z_][A-Za-z0-9_]*)(?::\s+(.+))?$/);
    if (edgeMatch) {
      edges.push({ from: edgeMatch[1], to: edgeMatch[2], label: edgeMatch[3] ?? "" });
      continue;
    }
    assert.fail(`Unexpected Mermaid line: ${line}`);
  }
  assert.ok(declaredIds.size > 0);
  assert.ok(edges.length > 0);
  for (const edge of edges) {
    if (edge.from !== "[*]") assert.ok(declaredIds.has(edge.from), `Undeclared source: ${edge.from}`);
    assert.ok(declaredIds.has(edge.to), `Undeclared target: ${edge.to}`);
  }
}

function makeTempMutatedModel() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-cron-formal-test-"));
  const spec = path.join(dir, "CronLeaseWatchdog.tla");
  const cfg = path.join(dir, "CronLeaseWatchdog.cfg");
  const out = path.join(dir, "statechart.mmd");
  fs.copyFileSync(path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.tla"), spec);
  fs.copyFileSync(path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.cfg"), cfg);
  fs.copyFileSync(path.join(ROOT, "formal/cron-lease-watchdog/statechart.mmd"), out);
  return { dir, spec, cfg, out };
}

test("CronLeaseWatchdog configs, mutant registration, and SKILL parity pass", () => {
  const validation = validateCronLeaseWatchdogConfigs(ROOT);
  assert.equal(validation.ok, true, validation.errors.join("; "));
  assert.deepEqual(validation.mainInvariants, [...REQUIRED_MAIN_INVARIANTS]);
  assert.ok(Object.keys(MUTANT_EXPECTATIONS).length >= 3);
  assert.equal(validation.mutantFiles.length, Object.keys(MUTANT_EXPECTATIONS).length);

  const skillErrors = checkSkillSyncParity(ROOT, SYNC_COMMIT, {
    syncCoveredSha256: SYNC_COVERED_SHA256,
    coveredFiles: COVERED_FILES,
  });
  assert.deepEqual(skillErrors, []);

  const drift = evaluateCronLeaseWatchdogDrift({ rootDir: ROOT, skipSany: true });
  assert.equal(drift.ok, true, JSON.stringify({
    coveredHashMismatch: drift.coveredHashMismatch,
    staleSyncMismatch: drift.staleSyncMismatch,
    skillMismatches: drift.skillMismatches,
    cfgErrors: drift.cfgValidation.errors,
    gitError: drift.gitError,
  }));
});

test("CronLeaseWatchdog drift and config validators fail closed on tampering", () => {
  const badHashDrift = evaluateCronLeaseWatchdogDrift({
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

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-cron-cfg-neg-"));
  try {
    const modelDir = path.join(tmpRoot, "formal/cron-lease-watchdog");
    const mutantsDir = path.join(modelDir, "mutants");
    fs.mkdirSync(mutantsDir, { recursive: true });
    fs.copyFileSync(
      path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.tla"),
      path.join(modelDir, "CronLeaseWatchdog.tla"),
    );
    fs.writeFileSync(path.join(modelDir, "CronLeaseWatchdog.cfg"), "SPECIFICATION Spec\n");
    const cfgRes = validateCronLeaseWatchdogConfigs(tmpRoot);
    assert.equal(cfgRes.ok, false);
    assert.ok(cfgRes.errors.some((e) => e.includes("0 invariants")));
    assert.ok(cfgRes.errors.some((e) => e.includes("no_cas_acquire.cfg")));

    const cfgOnlyFail = runCronLeaseWatchdogCheck({ rootDir: tmpRoot, cfgOnly: true, silent: true });
    assert.equal(cfgOnlyFail.ok, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("CronLeaseWatchdog view.mjs matches statechart.mmd with 100% coverage and zero buzzwords", async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, "formal/cron-lease-watchdog/view.mjs")).href);
  assert.deepEqual(Object.keys(mod).sort(), ALLOWED_VIEW_EXPORTS);
  for (const [grp, color] of Object.entries(mod.colors)) {
    assert.ok(ALLOWED_COLORS.has(color), `Invalid color "${color}" for group "${grp}"`);
  }

  const checkRes = spawnSync(process.execPath, [path.join(ROOT, "formal/cron-lease-watchdog/view.mjs"), "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(checkRes.status, 0, checkRes.stderr || checkRes.stdout);

  const report = JSON.parse(
    execFileSync(process.execPath, [path.join(ROOT, "formal/cron-lease-watchdog/view.mjs"), "--dump-json"], {
      cwd: ROOT,
      encoding: "utf8",
    }),
  );
  const tlaSrc = fs.readFileSync(path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.tla"), "utf8");
  const cfgSrc = fs.readFileSync(path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.cfg"), "utf8");
  const mmdDisk = fs.readFileSync(path.join(ROOT, "formal/cron-lease-watchdog/statechart.mmd"), "utf8");

  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.equal(mmdDisk, report.mermaid);
  assert.deepEqual(report.invariants, parseInvariants(cfgSrc));
  assert.deepEqual(report.actions, parseNextActions(tlaSrc));
  assert.deepEqual(report.enumStates, parseTypeOkEnums(tlaSrc));

  validateMermaidStructure(mmdDisk);
  const allTexts = [
    report.title,
    ...Object.keys(report.colors),
    ...Object.values(report.invariantLabels).flatMap((x) => [x.label, x.summary]),
    ...Object.values(report.actionLabels),
    ...Object.values(report.enumStateLabels).flatMap((m) => Object.values(m)),
    mmdDisk,
  ];
  for (const text of allTexts) {
    for (const word of FORBIDDEN_BUZZWORDS) {
      assert.ok(!text.includes(word), `Forbidden buzzword "${word}" in: ${text}`);
    }
  }
});

test("CronLeaseWatchdog view.mjs anti-omission checks and runtime helpers fail closed", async () => {
  const tmp = makeTempMutatedModel();
  try {
    const viewScript = path.join(ROOT, "formal/cron-lease-watchdog/view.mjs");
    fs.appendFileSync(tmp.cfg, "\nINVARIANT ExtraUnmappedInvariant\n");
    const invRes = spawnSync(process.execPath, [viewScript, "--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.notEqual(invRes.status, 0);
    assert.match(invRes.stderr, /ExtraUnmappedInvariant/);

    fs.copyFileSync(path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.cfg"), tmp.cfg);
    const tlaSrc = fs.readFileSync(tmp.spec, "utf8");
    fs.writeFileSync(tmp.spec, tlaSrc.replace("\\/ Done", "\\/ Done\n  \\/ ExtraUnmappedAction"));
    const actRes = spawnSync(process.execPath, [viewScript, "--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.notEqual(actRes.status, 0);
    assert.match(actRes.stderr, /ExtraUnmappedAction/);

    fs.writeFileSync(
      tmp.spec,
      tlaSrc.replace(
        'leaseStatus \\in {"none", "running", "succeeded", "failed"}',
        'leaseStatus \\in {"none", "running", "succeeded", "failed", "corrupt"}',
      ),
    );
    const enumRes = spawnSync(process.execPath, [viewScript, "--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.notEqual(enumRes.status, 0);
    assert.match(enumRes.stderr, /leaseStatus\.corrupt/);

    fs.copyFileSync(path.join(ROOT, "formal/cron-lease-watchdog/CronLeaseWatchdog.tla"), tmp.spec);
    fs.writeFileSync(tmp.out, `${fs.readFileSync(tmp.out, "utf8")}\n`);
    const driftRes = spawnSync(process.execPath, [viewScript, "--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.notEqual(driftRes.status, 0);
    assert.match(driftRes.stderr, /不一致/);
  } finally {
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  }

  const mod = await import(pathToFileURL(path.join(ROOT, "formal/cron-lease-watchdog/view.mjs")).href);
  const base = {
    clock: 3,
    tokSeq: 1,
    leaseExists: true,
    leaseStatus: "running",
    leaseHolder: "tok1",
    leaseExp: 6,
    consecFails: 0,
    failedAt: -1,
    lastOkAt: -1,
    pc: { w1: "critical", w2: "idle", wd: "idle" },
    myTok: { w1: "tok1", w2: "none", wd: "none" },
    myExp: { w1: 6, w2: 0, wd: 0 },
    wdOutcome: "pending",
    alertExhausted: false,
  };
  assert.equal(mod.group(base), "执行中");
  assert.equal(mod.group({ ...base, pc: { ...base.pc, w2: "critical" }, myTok: { ...base.myTok, w2: "tok2" }, myExp: { ...base.myExp, w2: 6 } }), "风险拦截");
  assert.equal(mod.group({ ...base, leaseHolder: "none", leaseExp: 0 }), "风险拦截");
  assert.equal(mod.group({ ...base, pc: { ...base.pc, wd: "critical" } }), "风险拦截");
  assert.equal(mod.group({ ...base, wdOutcome: "swallowed_expired" }), "风险拦截");
  assert.equal(mod.group({ ...base, wdOutcome: "exhausted_silent", alertExhausted: false }), "风险拦截");
  assert.match(mod.step("WorkerStaleRelease", base, { ...base, leaseHolder: "none", leaseExp: 0 }), /误删新锁/);
  assert.match(mod.step("WatchdogCatchupAcquire", base, { ...base, wdOutcome: "swallowed_expired" }), /吞掉卡滞租约/);
  assert.match(mod.step("WatchdogCatchupAcquire", base, { ...base, pc: { ...base.pc, wd: "critical" } }), /闯入执行区/);
  assert.match(mod.step("WatchdogExhaustedEscalate", base, { ...base, wdOutcome: "exhausted_silent" }), /静默停跑/);
  assert.throws(() => mod.step("NoSuchAction", base, base), /未映射/);
});
