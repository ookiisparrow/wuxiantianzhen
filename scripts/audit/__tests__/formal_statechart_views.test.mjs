import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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

  const opens = (mermaidText.match(/\{/g) ?? []).length;
  const closes = (mermaidText.match(/\}/g) ?? []).length;
  assert.equal(opens, closes, "Mermaid braces must be balanced");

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
  assert.ok(declaredIds.size > 0, "Mermaid must declare state nodes");
  assert.ok(edges.length > 0, "Mermaid must declare transitions");
  for (const edge of edges) {
    if (edge.from !== "[*]") {
      assert.ok(declaredIds.has(edge.from), `Undeclared edge source: ${edge.from}`);
    }
    assert.ok(declaredIds.has(edge.to), `Undeclared edge target: ${edge.to}`);
  }
}

function assertNoBuzzwords(texts, context) {
  for (const text of texts) {
    for (const word of FORBIDDEN_BUZZWORDS) {
      assert.ok(!text.includes(word), `Forbidden buzzword "${word}" found in ${context}: ${text}`);
    }
  }
}

function runViewCli(viewRelPath, args) {
  return spawnSync(process.execPath, [path.join(ROOT, viewRelPath), ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

function dumpViewJson(viewRelPath) {
  const stdout = execFileSync(process.execPath, [path.join(ROOT, viewRelPath), "--dump-json"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}

function makeTempMutatedModel(modelDir, tlaFile, cfgFile, mmdFile) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-statechart-test-"));
  const spec = path.join(dir, tlaFile);
  const cfg = path.join(dir, cfgFile);
  const out = path.join(dir, mmdFile);
  fs.copyFileSync(path.join(ROOT, modelDir, tlaFile), spec);
  fs.copyFileSync(path.join(ROOT, modelDir, cfgFile), cfg);
  fs.copyFileSync(path.join(ROOT, modelDir, mmdFile), out);
  return { dir, spec, cfg, out };
}

test("DispatchReship view.mjs strictly follows statechart --view export contract", async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, "formal/dispatch-reship/view.mjs")).href);
  assert.deepEqual(Object.keys(mod).sort(), ALLOWED_VIEW_EXPORTS);
  assert.equal(typeof mod.title, "string");
  assert.ok(mod.title.length > 0);
  assert.equal(typeof mod.state, "function");
  assert.equal(typeof mod.step, "function");
  assert.equal(typeof mod.group, "function");
  assert.equal(typeof mod.colors, "object");
  for (const [grp, color] of Object.entries(mod.colors)) {
    assert.ok(ALLOWED_COLORS.has(color), `Invalid color "${color}" for group "${grp}"`);
  }
});

test("OrderSplitStock view.mjs strictly follows statechart --view export contract", async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, "formal/order-split-stock/view.mjs")).href);
  assert.deepEqual(Object.keys(mod).sort(), ALLOWED_VIEW_EXPORTS);
  assert.equal(typeof mod.title, "string");
  assert.ok(mod.title.length > 0);
  assert.equal(typeof mod.state, "function");
  assert.equal(typeof mod.step, "function");
  assert.equal(typeof mod.group, "function");
  assert.equal(typeof mod.colors, "object");
  for (const [grp, color] of Object.entries(mod.colors)) {
    assert.ok(ALLOWED_COLORS.has(color), `Invalid color "${color}" for group "${grp}"`);
  }
});

test("DispatchReship covers 100% of invariants, actions, enums and matches statechart.mmd byte-for-byte", () => {
  const tlaSrc = fs.readFileSync(path.join(ROOT, "formal/dispatch-reship/DispatchReship.tla"), "utf8");
  const cfgSrc = fs.readFileSync(path.join(ROOT, "formal/dispatch-reship/DispatchReship.cfg"), "utf8");
  const mmdDisk = fs.readFileSync(path.join(ROOT, "formal/dispatch-reship/statechart.mmd"), "utf8");

  const checkRes = runViewCli("formal/dispatch-reship/view.mjs", ["--check"]);
  assert.equal(checkRes.status, 0, checkRes.stderr || checkRes.stdout);

  const report = dumpViewJson("formal/dispatch-reship/view.mjs");
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
  assert.equal(mmdDisk, report.mermaid, "checked-in DispatchReship statechart.mmd must match generator byte-for-byte");

  const expectedInvs = parseInvariants(cfgSrc);
  const expectedActions = parseNextActions(tlaSrc);
  const expectedEnums = parseTypeOkEnums(tlaSrc);

  assert.equal(expectedInvs.length, 3);
  assert.equal(expectedActions.length, 41);
  assert.deepEqual(report.invariants, expectedInvs);
  assert.deepEqual(report.actions, expectedActions);
  assert.deepEqual(report.enumStates, expectedEnums);

  for (const inv of expectedInvs) {
    assert.ok(report.invariantLabels[inv]?.label, `Missing label for invariant ${inv}`);
    assert.ok(mmdDisk.includes(report.invariantLabels[inv].label), `Diagram missing invariant ${inv}`);
  }
  for (const act of expectedActions) {
    assert.ok(report.actionLabels[act], `Missing label for action ${act}`);
    assert.ok(mmdDisk.includes(report.actionLabels[act]), `Diagram missing action ${act}`);
  }
  for (const [field, vals] of Object.entries(expectedEnums)) {
    for (const val of vals) {
      assert.ok(report.enumStateLabels[field]?.[val], `Missing enum label for ${field}.${val}`);
    }
  }

  validateMermaidStructure(mmdDisk);
  assertNoBuzzwords(
    [
      report.title,
      ...Object.keys(report.colors),
      ...Object.values(report.invariantLabels).flatMap((x) => [x.label, x.summary]),
      ...Object.values(report.actionLabels),
      ...Object.values(report.enumStateLabels).flatMap((m) => Object.values(m)),
      mmdDisk,
    ],
    "DispatchReship",
  );
});

test("OrderSplitStock covers 100% of invariants, actions, enums and matches statechart.mmd byte-for-byte", () => {
  const tlaSrc = fs.readFileSync(path.join(ROOT, "formal/order-split-stock/OrderSplitStock.tla"), "utf8");
  const cfgSrc = fs.readFileSync(path.join(ROOT, "formal/order-split-stock/OrderSplitStock.cfg"), "utf8");
  const mmdDisk = fs.readFileSync(path.join(ROOT, "formal/order-split-stock/statechart.mmd"), "utf8");

  const checkRes = runViewCli("formal/order-split-stock/view.mjs", ["--check"]);
  assert.equal(checkRes.status, 0, checkRes.stderr || checkRes.stdout);

  const report = dumpViewJson("formal/order-split-stock/view.mjs");
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
  assert.equal(mmdDisk, report.mermaid, "checked-in OrderSplitStock statechart.mmd must match generator byte-for-byte");

  const expectedInvs = parseInvariants(cfgSrc);
  const expectedActions = parseNextActions(tlaSrc);
  const expectedEnums = parseTypeOkEnums(tlaSrc);

  assert.equal(expectedInvs.length, 5);
  assert.equal(expectedActions.length, 12);
  assert.deepEqual(report.invariants, expectedInvs);
  assert.deepEqual(report.actions, expectedActions);
  assert.deepEqual(report.enumStates, expectedEnums);

  for (const inv of expectedInvs) {
    assert.ok(report.invariantLabels[inv]?.label, `Missing label for invariant ${inv}`);
    assert.ok(mmdDisk.includes(report.invariantLabels[inv].label), `Diagram missing invariant ${inv}`);
  }
  for (const act of expectedActions) {
    assert.ok(report.actionLabels[act], `Missing label for action ${act}`);
    assert.ok(mmdDisk.includes(report.actionLabels[act]), `Diagram missing action ${act}`);
  }
  for (const [field, vals] of Object.entries(expectedEnums)) {
    for (const val of vals) {
      assert.ok(report.enumStateLabels[field]?.[val], `Missing enum label for ${field}.${val}`);
    }
  }

  validateMermaidStructure(mmdDisk);
  assertNoBuzzwords(
    [
      report.title,
      ...Object.keys(report.colors),
      ...Object.values(report.invariantLabels).flatMap((x) => [x.label, x.summary]),
      ...Object.values(report.actionLabels),
      ...Object.values(report.enumStateLabels).flatMap((m) => Object.values(m)),
      mmdDisk,
    ],
    "OrderSplitStock",
  );
});

test("DispatchReship anti-omission checks fail closed for unmapped invariant, action, enum, and drifted .mmd", () => {
  const tmp = makeTempMutatedModel(
    "formal/dispatch-reship",
    "DispatchReship.tla",
    "DispatchReship.cfg",
    "statechart.mmd",
  );
  try {
    fs.appendFileSync(tmp.cfg, "\nINVARIANT ExtraUnmappedInvariant\n");
    const invRes = runViewCli("formal/dispatch-reship/view.mjs", ["--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out]);
    assert.notEqual(invRes.status, 0);
    assert.match(invRes.stderr, /ExtraUnmappedInvariant/);

    fs.copyFileSync(path.join(ROOT, "formal/dispatch-reship/DispatchReship.cfg"), tmp.cfg);
    const tlaSrc = fs.readFileSync(tmp.spec, "utf8");
    fs.writeFileSync(tmp.spec, tlaSrc.replace("\\/ IdleDone", "\\/ IdleDone\n  \\/ ExtraUnmappedAction"));
    const actRes = runViewCli("formal/dispatch-reship/view.mjs", ["--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out]);
    assert.notEqual(actRes.status, 0);
    assert.match(actRes.stderr, /ExtraUnmappedAction/);

    fs.writeFileSync(tmp.spec, tlaSrc.replace('"reship_rollback"', '"reship_rollback", "extra_pc_state"'));
    const enumRes = runViewCli("formal/dispatch-reship/view.mjs", ["--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out]);
    assert.notEqual(enumRes.status, 0);
    assert.match(enumRes.stderr, /wsPc\.extra_pc_state/);

    fs.copyFileSync(path.join(ROOT, "formal/dispatch-reship/DispatchReship.tla"), tmp.spec);
    fs.writeFileSync(tmp.out, `${fs.readFileSync(tmp.out, "utf8")}\n`);
    const driftRes = runViewCli("formal/dispatch-reship/view.mjs", ["--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out]);
    assert.notEqual(driftRes.status, 0);
    assert.match(driftRes.stderr, /不一致/);
  } finally {
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  }
});

test("OrderSplitStock anti-omission checks fail closed for unmapped invariant, action, enum, and drifted .mmd", () => {
  const tmp = makeTempMutatedModel(
    "formal/order-split-stock",
    "OrderSplitStock.tla",
    "OrderSplitStock.cfg",
    "statechart.mmd",
  );
  try {
    fs.appendFileSync(tmp.cfg, "\nINVARIANT ExtraUnmappedInvariant\n");
    const invRes = runViewCli("formal/order-split-stock/view.mjs", ["--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out]);
    assert.notEqual(invRes.status, 0);
    assert.match(invRes.stderr, /ExtraUnmappedInvariant/);

    fs.copyFileSync(path.join(ROOT, "formal/order-split-stock/OrderSplitStock.cfg"), tmp.cfg);
    const tlaSrc = fs.readFileSync(tmp.spec, "utf8");
    fs.writeFileSync(tmp.spec, tlaSrc.replace("\\/ Done", "\\/ Done\n  \\/ ExtraUnmappedAction"));
    const actRes = runViewCli("formal/order-split-stock/view.mjs", ["--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out]);
    assert.notEqual(actRes.status, 0);
    assert.match(actRes.stderr, /ExtraUnmappedAction/);

    fs.writeFileSync(
      tmp.spec,
      tlaSrc.replace(
        'orderState \\in {"none", "unpaid", "paid", "closed"}',
        'orderState \\in {"none", "unpaid", "paid", "closed", "extra_order_state"}',
      ),
    );
    const enumRes = runViewCli("formal/order-split-stock/view.mjs", ["--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out]);
    assert.notEqual(enumRes.status, 0);
    assert.match(enumRes.stderr, /orderState\.extra_order_state/);

    fs.copyFileSync(path.join(ROOT, "formal/order-split-stock/OrderSplitStock.tla"), tmp.spec);
    fs.writeFileSync(tmp.out, `${fs.readFileSync(tmp.out, "utf8")}\n`);
    const driftRes = runViewCli("formal/order-split-stock/view.mjs", ["--check", "--spec", tmp.spec, "--cfg", tmp.cfg, "--out", tmp.out]);
    assert.notEqual(driftRes.status, 0);
    assert.match(driftRes.stderr, /不一致/);
  } finally {
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  }
});

test("runtime state(), group(), and step() separate bug states from safe states and fail on unknown actions", async () => {
  const dr = await import(pathToFileURL(path.join(ROOT, "formal/dispatch-reship/view.mjs")).href);
  const oss = await import(pathToFileURL(path.join(ROOT, "formal/order-split-stock/view.mjs")).href);

  const drBase = {
    dd: { T1: "none", T2: "none", T3: "none" },
    pkgStatus: "ready_to_ship",
    aft: "none",
    shipStatus: "ready_to_ship",
    shipTrack: "NONE",
    overdue: false,
    walDispStatus: "none",
    walDispTrack: "NONE",
    walReshipStatus: "none",
    walReshipTrack: "NONE",
    wsPc: "idle",
    wsOutcome: "none",
    alerted: [],
    walStuckAlert: false,
  };
  assert.deepEqual(dr.state(drBase), ["待命", "待预约发件"]);
  assert.deepEqual(dr.state({ ...drBase, dd: { T1: "live", T2: "none", T3: "none" } }), ["人工处理", "异常：空闲时存在无人跟踪的预约单"]);
  assert.deepEqual(dr.state({ ...drBase, dd: { T1: "live", T2: "live", T3: "none" } }), ["人工处理", "异常：空闲时出现多张待揽收预约单"]);
  assert.match(dr.step("WsReconcileDispPhaseBStuck", drBase, { ...drBase, walDispStatus: "none", walStuckAlert: false }), /误删日志且未提醒/);
  assert.match(dr.step("WsReshipCancelOldFailed", drBase, { ...drBase, wsPc: "reship_after_cancel" }), /继续预约新快递/);
  assert.throws(() => dr.step("NoSuchAction", drBase, drBase), /未映射/);

  const ossBase = {
    parentImported: false,
    c2Poisoned: false,
    c1PkgState: "pending",
    c2PkgState: "pending",
    survivingStatus: "ready_to_ship",
    survivingQty: 2,
    splitStatus: "none",
    splitQty: 0,
    shipStatus: "pickup_scheduled",
    shipTrack: "T1",
    voidedTracks: [],
    partialRefundSplit: false,
    csvCaptured: false,
    csvRowTrack: "NONE",
    available: 2,
    reserved: 0,
    sold: 0,
    orderState: "none",
  };
  assert.deepEqual(Object.keys(oss.state(ossBase)), ["父单导入", "合包拆单", "现货库存"]);
  const poisonBug = { ...ossBase, parentImported: true, c2Poisoned: true, c1PkgState: "dispatchable", c2PkgState: "quarantined" };
  assert.equal(oss.state(poisonBug)["父单导入"], "异常：坏货号父单放行了子单");
  assert.equal(oss.group(poisonBug), "风险拦截");
  const staleBug = { ...ossBase, partialRefundSplit: true, survivingQty: 1, splitQty: 1, splitStatus: "cancelled_made", survivingStatus: "shipped", shipStatus: "in_transit", shipTrack: "T1" };
  assert.equal(oss.state(staleBug)["合包拆单"], "异常：拆单后按旧运单T1标已发");
  assert.equal(oss.group(staleBug), "风险拦截");
  const stockBug = { ...ossBase, orderState: "closed", available: 1, reserved: 1 };
  assert.equal(oss.state(stockBug)["现货库存"], "异常：关单漏退预占库存");
  assert.equal(oss.group(stockBug), "风险拦截");
  assert.throws(() => oss.step("NoSuchAction", ossBase, ossBase), /未映射/);
});
