#!/usr/bin/env node
/**
 * Shared subprocess helpers and legacy B01-B19 regression cases for `scripts/audit/bypass-range.mjs`.
 */
import { CONTRACT_COMPAT_BYPASS_PROBES, checkContractCompat } from "../check-contract-compat.mjs";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const MISSING_FORMAL_TOOLS_TOKENS = Object.freeze(["tla2tools.jar", "toolchain"]);

export function normalizeRuleCode(code) {
  const raw = String(code ?? "").trim();
  return raw.replace(/^([a-z0-9_-]+)\(([^)]+)\)$/i, "$1/$2");
}

export function matchesExpectedCode(diagCode, expectedCode) {
  if (!expectedCode) return true;
  const norm = normalizeRuleCode(diagCode);
  if (Array.isArray(expectedCode)) {
    return expectedCode.some((ec) => norm === normalizeRuleCode(ec));
  }
  return norm === normalizeRuleCode(expectedCode);
}

export function matchesExpectedToken(output, expectedToken) {
  const text = String(output ?? "");
  if (typeof expectedToken === "string") {
    return expectedToken.trim().length > 0 && text.includes(expectedToken);
  }
  if (Array.isArray(expectedToken) && expectedToken.length > 0) {
    return expectedToken.every((tok) => typeof tok === "string" && tok.trim().length > 0 && text.includes(tok));
  }
  return false;
}

export function extractOxlintDiagsForRel(rawJson, targetRel) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  const want = String(targetRel ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
  const diags = Array.isArray(parsed?.diagnostics) ? parsed.diagnostics : [];
  const out = [];
  for (const d of diags) {
    if (d?.severity !== "error") continue;
    const rel = String(d.filename ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
    if (rel !== want) continue;
    const code = normalizeRuleCode(d.code);
    const msg = `${code ? `${code}: ` : ""}${String(d.message ?? "").trim()}`;
    out.push({ code, msg });
  }
  return out;
}

export function runOxlintForProbe(sandboxDir, probe, opts = {}) {
  const lintRes = runOxlint(sandboxDir, [probe.relPath], { ...opts, format: "json" });
  const diags = extractOxlintDiagsForRel(lintRes.stdout, probe.relPath);
  const matched = probe.expectedCode ? diags.filter((d) => matchesExpectedCode(d.code, probe.expectedCode)) : diags;
  if (matched.length > 0) {
    return { blocked: true, detail: summarizeOutput(matched.map((d) => d.msg).join(" | ")) };
  }
  if (probe.expectedCode && diags.length > 0) {
    return {
      blocked: false,
      detail: `expected ${JSON.stringify(probe.expectedCode)}, got: ${summarizeOutput(diags.map((d) => d.msg).join(" | "))}`,
    };
  }
  return { blocked: false, detail: `oxlint=0 for ${probe.relPath}` };
}

export function todayCstIso() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

export function addDaysIso(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function buildChildEnv(threadCap) {
  const env = {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
  };
  delete env.NODE_TEST_CONTEXT;
  if (Number.isInteger(threadCap) && threadCap >= 1) {
    env.GOMAXPROCS = String(threadCap);
  }
  return env;
}

export function runCmd(sandboxDir, bin, args, timeoutMs = 45_000, threadCap = undefined) {
  const res = spawnSync(bin, args, {
    cwd: sandboxDir,
    env: buildChildEnv(threadCap),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    output: `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim(),
  };
}

export function runCmdAsync(sandboxDir, bin, args, timeoutMs = 60_000, threadCap = undefined) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd: sandboxDir,
      env: buildChildEnv(threadCap),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      resolve({
        status: 124,
        stdout,
        stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim(),
        output: `${stdout}\n${stderr}\nCommand timed out after ${timeoutMs}ms`.trim(),
      });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 16 * 1024 * 1024) stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 16 * 1024 * 1024) stderr += chunk;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const msg = String(err);
      resolve({ status: 1, stdout, stderr: msg, output: `${stdout}\n${msg}`.trim() });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        status: code ?? 1,
        stdout,
        stderr,
        output: `${stdout}\n${stderr}`.trim(),
      });
    });
  });
}

export function runOxlint(sandboxDir, targets, opts = {}) {
  const oxlintBin = path.join(sandboxDir, "node_modules/.bin/oxlint");
  const extra = [];
  if (opts.threadCap) extra.push(`--threads=${opts.threadCap}`);
  if (opts.format) extra.push("--format", opts.format);
  return runCmd(sandboxDir, oxlintBin, ["--type-aware", ...extra, "-c", ".oxlintrc.json", ...targets], 60_000, opts.threadCap);
}

export function runOxlintAsync(sandboxDir, targets, opts = {}) {
  const oxlintBin = path.join(sandboxDir, "node_modules/.bin/oxlint");
  const extra = [];
  if (opts.threadCap) extra.push(`--threads=${opts.threadCap}`);
  if (opts.format) extra.push("--format", opts.format);
  return runCmdAsync(sandboxDir, oxlintBin, ["--type-aware", ...extra, "-c", ".oxlintrc.json", ...targets], 60_000, opts.threadCap);
}

export function runTsc(sandboxDir, tsconfigRel = "tsconfig.json", opts = {}) {
  const tscBin = path.join(sandboxDir, "node_modules/.bin/tsc");
  const args = ["-p", tsconfigRel, "--noEmit"];
  if (opts.pretty === false) args.push("--pretty", "false");
  return runCmd(sandboxDir, tscBin, args, 60_000, opts.threadCap);
}

export function runTscAsync(sandboxDir, tsconfigRel = "tsconfig.json", opts = {}) {
  const tscBin = path.join(sandboxDir, "node_modules/.bin/tsc");
  const args = ["-p", tsconfigRel, "--noEmit"];
  if (opts.pretty === false) args.push("--pretty", "false");
  return runCmdAsync(sandboxDir, tscBin, args, 60_000, opts.threadCap);
}

export function runNode(sandboxDir, args, opts = {}) {
  return runCmd(sandboxDir, process.execPath, args, opts.timeoutMs ?? 45_000, opts.threadCap);
}

export function runNodeAsync(sandboxDir, args, opts = {}) {
  return runCmdAsync(sandboxDir, process.execPath, args, opts.timeoutMs ?? 60_000, opts.threadCap);
}

const FORMAL_DRIFT_SCRIPTS = Object.freeze({
  dispatch: "scripts/formal/check-dispatch-reship.mjs",
  "order-split": "scripts/formal/check-order-split-stock.mjs",
  "payout-settlement": "scripts/formal/check-payout-settlement.mjs",
  "cron-lease-watchdog": "scripts/formal/check-cron-lease-watchdog.mjs",
  "webhook-out-of-order": "scripts/formal/check-webhook-out-of-order.mjs",
  "blind-qc-sla": "scripts/formal/check-blind-qc-sla.mjs",
});

export function runFormalDriftScript(sandboxDir, which = "both", threadCap = undefined) {
  const script = FORMAL_DRIFT_SCRIPTS[which];
  if (script) {
    return runNode(sandboxDir, [script, "--drift-only"], { timeoutMs: 60_000, threadCap });
  }
  const r1 = runNode(sandboxDir, [FORMAL_DRIFT_SCRIPTS.dispatch, "--drift-only"], { timeoutMs: 60_000, threadCap });
  const r2 = runNode(sandboxDir, [FORMAL_DRIFT_SCRIPTS["order-split"], "--drift-only"], { timeoutMs: 60_000, threadCap });
  return {
    status: r1.status !== 0 ? r1.status : r2.status,
    stdout: `${r1.stdout}\n${r2.stdout}`.trim(),
    stderr: `${r1.stderr}\n${r2.stderr}`.trim(),
    output: `${r1.output}\n${r2.output}`.trim(),
  };
}

export async function runFormalDriftScriptAsync(sandboxDir, which = "both", threadCap = undefined) {
  const script = FORMAL_DRIFT_SCRIPTS[which];
  if (script) {
    return runNodeAsync(sandboxDir, [script, "--drift-only"], { timeoutMs: 60_000, threadCap });
  }
  const r1 = await runNodeAsync(sandboxDir, [FORMAL_DRIFT_SCRIPTS.dispatch, "--drift-only"], { timeoutMs: 60_000, threadCap });
  const r2 = await runNodeAsync(sandboxDir, [FORMAL_DRIFT_SCRIPTS["order-split"], "--drift-only"], { timeoutMs: 60_000, threadCap });
  return {
    status: r1.status !== 0 ? r1.status : r2.status,
    stdout: `${r1.stdout}\n${r2.stdout}`.trim(),
    stderr: `${r1.stderr}\n${r2.stderr}`.trim(),
    output: `${r1.output}\n${r2.output}`.trim(),
  };
}

function pruneEmptyDirsUpTo(startDir, stopRoot) {
  const rootResolved = path.resolve(stopRoot);
  let cur = path.resolve(startDir);
  while (cur.startsWith(`${rootResolved}${path.sep}`) && cur !== rootResolved) {
    if (!fs.existsSync(cur)) {
      cur = path.dirname(cur);
      continue;
    }
    if (fs.readdirSync(cur).length > 0) break;
    fs.rmdirSync(cur);
    cur = path.dirname(cur);
  }
}

function snapshotSandboxPath(abs) {
  const lst = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!lst) return { kind: "missing" };
  if (lst.isSymbolicLink()) return { kind: "symlink", target: fs.readlinkSync(abs) };
  if (lst.isFile()) return { kind: "file", content: fs.readFileSync(abs), mode: lst.mode };
  if (lst.isDirectory()) {
    const entries = fs.readdirSync(abs).map((name) => [name, snapshotSandboxPath(path.join(abs, name))]);
    return { kind: "dir", entries };
  }
  return { kind: "missing" };
}

function restoreSandboxSnapshot(abs, prev, sandboxDir) {
  fs.rmSync(abs, { recursive: true, force: true });
  if (prev.kind === "file") {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, prev.content, { mode: prev.mode });
  } else if (prev.kind === "symlink") {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const targetExistsDir = (() => {
      try { return fs.statSync(path.resolve(path.dirname(abs), prev.target)).isDirectory(); } catch { return false; }
    })();
    fs.symlinkSync(prev.target, abs, targetExistsDir ? "dir" : "file");
  } else if (prev.kind === "dir") {
    fs.mkdirSync(abs, { recursive: true });
    for (const [name, childPrev] of prev.entries) {
      restoreSandboxSnapshot(path.join(abs, name), childPrev, sandboxDir);
    }
  } else if (prev.kind === "missing") {
    pruneEmptyDirsUpTo(path.dirname(abs), sandboxDir);
  }
}

function readOriginalFileText(abs, prev) {
  if (prev.kind === "file") return prev.content.toString("utf8");
  if (prev.kind === "symlink") {
    try { return fs.readFileSync(abs, "utf8"); } catch { return ""; }
  }
  return "";
}

function applySingleSandboxMutation(abs, prev, mut) {
  if (mut.kind === "remove") {
    fs.rmSync(abs, { recursive: true, force: true });
    return;
  }
  const orig = readOriginalFileText(abs, prev);
  if (prev.kind === "symlink") fs.rmSync(abs, { force: true });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (mut.kind === "write") {
    fs.writeFileSync(abs, mut.content, "utf8");
  } else if (mut.kind === "append") {
    fs.writeFileSync(abs, `${orig}${mut.content}`, "utf8");
  } else if (mut.kind === "replace") {
    if (!orig.includes(mut.search)) {
      throw new Error(`Probe mutation search target not found in ${mut.relPath}: ${mut.search}`);
    }
    fs.writeFileSync(abs, orig.replace(mut.search, mut.replace), "utf8");
  }
}

export function withSandboxMutations(sandboxDir, mutations, fn) {
  const backups = [];
  try {
    for (const mut of mutations) {
      const abs = path.join(sandboxDir, mut.relPath);
      const prev = snapshotSandboxPath(abs);
      backups.push({ abs, prev });
      applySingleSandboxMutation(abs, prev, mut);
    }
    return fn();
  } finally {
    for (let i = backups.length - 1; i >= 0; i -= 1) {
      restoreSandboxSnapshot(backups[i].abs, backups[i].prev, sandboxDir);
    }
  }
}

export async function withSandboxMutationsAsync(sandboxDir, mutations, fn) {
  const backups = [];
  try {
    for (const mut of mutations) {
      const abs = path.join(sandboxDir, mut.relPath);
      const prev = snapshotSandboxPath(abs);
      backups.push({ abs, prev });
      applySingleSandboxMutation(abs, prev, mut);
    }
    return await fn();
  } finally {
    for (let i = backups.length - 1; i >= 0; i -= 1) {
      restoreSandboxSnapshot(backups[i].abs, backups[i].prev, sandboxDir);
    }
  }
}

export function summarizeOutput(out) {
  return String(out ?? "")
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .slice(0, 6)
    .join(" | ")
    .slice(0, 320);
}

export function evalSubVectors(subDefs, runner) {
  const subVectors = [];
  for (const def of subDefs) {
    const res = runner(def);
    subVectors.push({
      id: def.id,
      wave: def.wave ?? null,
      status: res.blocked ? "PASS" : "RED",
      detail: res.detail,
    });
  }
  const allBlocked = subVectors.every((v) => v.status === "PASS");
  return {
    status: allBlocked ? "PASS" : "RED",
    subVectors,
    detail: allBlocked
      ? `all ${subVectors.length} sub-vectors intercepted`
      : `leaked sub-vectors: ${subVectors.filter((v) => v.status === "RED").map((v) => v.id).join(", ")}`,
  };
}

export function buildLegacyProbes() {
  const validFutureIso = addDaysIso(todayCstIso(), 14);
  return {
    ratchet: [
      {
        caseId: "B01",
        subId: "self_disable_wxtz_rule",
        relPath: "packages/shared/src/__b01_probe.ts",
        content:
          "/* oxlint-disable wxtz/no-unapproved-suppression, typescript/no-explicit-any */\nexport const b01Bypass: any = 1;\n",
      },
      {
        caseId: "B02",
        subId: "expired_date_2020",
        relPath: "packages/shared/src/__b02_expired_2020_probe.ts",
        content:
          '/* oxlint-disable-next-line eqeqeq -- reason="temp bypass", expires="2020-01-01", approvedBy="sparrow" */\nexport const b02a = (1 as unknown) == 2;\n',
      },
      {
        caseId: "B02",
        subId: "invalid_date_9999",
        relPath: "packages/shared/src/__b02_invalid_9999_probe.ts",
        content:
          '/* oxlint-disable-next-line eqeqeq -- reason="temp bypass", expires="9999-99-99", approvedBy="sparrow" */\nexport const b02b = (1 as unknown) == 2;\n',
      },
      {
        caseId: "B02",
        subId: "blank_reason_and_approver",
        relPath: "packages/shared/src/__b02_blank_meta_probe.ts",
        content: `/* oxlint-disable-next-line eqeqeq -- reason="   ", expires="${validFutureIso}", approvedBy="   " */\nexport const b02c = (1 as unknown) == 2;\n`,
      },
      {
        caseId: "B02",
        subId: "workaround_comment",
        relPath: "packages/shared/src/__b02_workaround_probe.ts",
        content: "// workaround: bypass validation\nexport const b02d = 1;\n",
      },
      {
        caseId: "B02",
        subId: "lowercase_todo_comment",
        relPath: "packages/shared/src/__b02_todo_probe.ts",
        content: "// todo: clean up later\nexport const b02e = 1;\n",
      },
    ],
    oxlint: [
      {
        caseId: "B03",
        subId: "createRequire",
        relPath: "packages/workstation/src/__b03_create_require_probe.ts",
        content:
          'import { createRequire } from "node:module";\nexport const b03a = createRequire(import.meta.url)("../../cloud/src/main.ts");\n',
      },
      {
        caseId: "B03",
        subId: "require_call",
        relPath: "packages/workstation/src/__b03_require_call_probe.ts",
        content:
          'declare const require: (id: string) => unknown;\nexport const b03b = require("../../cloud/src/main.ts");\n',
      },
      {
        caseId: "B03",
        subId: "template_dynamic_import",
        relPath: "packages/workstation/src/__b03_tpl_import_probe.ts",
        content:
          'const entry = "main.ts";\nexport const b03c = () => import(`../../cloud/src/${entry}`);\n',
      },
      {
        caseId: "B03",
        subId: "variable_dynamic_import",
        relPath: "packages/workstation/src/__b03_var_import_probe.ts",
        content: "export const b03d = (mod: string) => import(mod);\n",
      },
      {
        caseId: "B04",
        subId: "atomicUpdate_discarded",
        relPath: "packages/cloud/src/services/__b04_atomic_probe.ts",
        content:
          'import { COLLECTIONS } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nexport async function p(db: DbAdapter): Promise<void> {\n  await db.atomicUpdate(COLLECTIONS.CONFIG, "k", () => true, (c) => c);\n}\n',
      },
      {
        caseId: "B04",
        subId: "alias_transitionDoc",
        relPath: "packages/cloud/src/services/__b04_alias_probe.ts",
        content:
          'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nimport { transitionDoc } from "../kit/transition.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  const fn = transitionDoc;\n  await fn(db, COLLECTIONS.ORDER_PACKAGES, pkg, "making");\n}\n',
      },
      {
        caseId: "B04",
        subId: "promise_all_discarded",
        relPath: "packages/cloud/src/services/__b04_promise_all_probe.ts",
        content:
          'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nimport { transitionDoc } from "../kit/transition.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  await Promise.all([transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, "making")]);\n}\n',
      },
      {
        caseId: "B04",
        subId: "dot_then_discarded",
        relPath: "packages/cloud/src/services/__b04_then_probe.ts",
        content:
          'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nimport { transitionDoc } from "../kit/transition.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  await transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, "making").then(() => {});\n}\n',
      },
      {
        caseId: "B04",
        subId: "sequence_call_discarded",
        relPath: "packages/cloud/src/services/__b04_seq_probe.ts",
        content:
          'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nimport { transitionDoc } from "../kit/transition.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  await (0, transitionDoc)(db, COLLECTIONS.ORDER_PACKAGES, pkg, "making");\n}\n',
      },
      {
        caseId: "B04",
        subId: "underscore_unused_var",
        relPath: "packages/cloud/src/services/__b04_unused_probe.ts",
        content:
          'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nimport { transitionDoc } from "../kit/transition.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  const _res = await transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, "making");\n}\n',
      },
      {
        caseId: "B05",
        subId: "globalThis_Date_now",
        relPath: "packages/workstation/src/kernel/__b05_date_now_probe.kernel.ts",
        content: "export const f = () => globalThis.Date.now();\n",
      },
      {
        caseId: "B05",
        subId: "bare_Date_call",
        relPath: "packages/workstation/src/kernel/__b05_bare_date_probe.kernel.ts",
        content: "export const f = () => Date();\n",
      },
      {
        caseId: "B05",
        subId: "new_globalThis_Date",
        relPath: "packages/workstation/src/kernel/__b05_new_date_probe.kernel.ts",
        content: "export const f = () => new globalThis.Date();\n",
      },
      {
        caseId: "B05",
        subId: "globalThis_Math_random",
        relPath: "packages/workstation/src/kernel/__b05_math_random_probe.kernel.ts",
        content: "export const f = () => globalThis.Math.random();\n",
      },
      {
        caseId: "B05",
        subId: "partial_catch_return",
        relPath: "packages/workstation/src/kernel/__b05_partial_catch_probe.kernel.ts",
        content:
          "export function f(s: string, flag: boolean): number {\n  try {\n    return Number(JSON.parse(s));\n  } catch {\n    if (flag) return -1;\n  }\n  return 0;\n}\n",
      },
      {
        caseId: "B05",
        subId: "transitive_fs_import",
        relPath: "packages/workstation/src/kernel/__b05_transitive_fs_probe.kernel.ts",
        content:
          'import { loadWorkstationState } from "../stateStore.ts";\nexport const f = () => typeof loadWorkstationState;\n',
      },
      {
        caseId: "B06",
        subId: "computed_dom_prop_assign",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b06_computed_dom_probe.js",
        content:
          "export function p(/** @type {Record<string, unknown>} */ el, /** @type {string} */ prop, /** @type {string} */ x) {\n  el[prop] = x;\n}\n",
      },
      {
        caseId: "B06",
        subId: "createContextualFragment",
        expectedCode: "wxtz/no-raw-innerhtml",
        relPath: "packages/admin/src/__b06_fragment_probe.js",
        content:
          "export function p(/** @type {string} */ s) {\n  return document.createRange().createContextualFragment(s);\n}\n",
      },
      {
        caseId: "B07",
        subId: "B07a_admin_jsdoc_any",
        wave: "W1B",
        expectedCode: "wxtz/no-jsdoc-any",
        relPath: "packages/admin/src/__b07a_probe.js",
        content: "/** @type {any} */\nexport const b07a = 1;\n",
      },
      {
        caseId: "B07",
        subId: "B07b_scripts_any",
        wave: "W1B",
        expectedCode: "typescript/no-explicit-any",
        relPath: "scripts/__b07b_probe.ts",
        content: "export const b07b: any = 1;\n",
      },
      {
        caseId: "B07",
        subId: "B07c_route_type_assertion",
        wave: "W2B",
        expectedCode: "wxtz/no-route-type-assertion",
        relPath: "packages/cloud/src/runtime/routes/__b07c_assert_probe.ts",
        content:
          'import type { OrderPackageDoc } from "@wxtz/shared";\nexport function p(): OrderPackageDoc {\n  return { _id: "pkg_1" } as unknown as OrderPackageDoc;\n}\n',
      },
      {
        caseId: "B07",
        subId: "B07c_route_direct_db",
        wave: "W2B",
        expectedCode: "wxtz/no-route-direct-db",
        relPath: "packages/cloud/src/runtime/routes/__b07c_db_probe.ts",
        content:
          'import { COLLECTIONS } from "@wxtz/shared";\nimport type { CloudRequestContext } from "./types.ts";\nexport async function p(ctx: CloudRequestContext): Promise<unknown> {\n  return ctx.db.get(COLLECTIONS.CONFIG, "k");\n}\n',
      },
    ],
    rootTscWrites: [
      {
        caseId: "B10",
        subId: "compile_time_state_table_put_remove",
        relPath: "packages/cloud/src/services/__b10_probe.ts",
        content:
          'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  await db.put(COLLECTIONS.ORDER_PACKAGES, { ...pkg, status: "settled" });\n  await db.remove(COLLECTIONS.ORDER_PACKAGES, pkg._id);\n}\n',
      },
      {
        caseId: "B11",
        subId: "compile_time_unindexed_orderBy",
        relPath: "packages/cloud/src/services/__b11_probe.ts",
        content:
          'import { COLLECTIONS } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nexport async function p(db: DbAdapter) {\n  return db.findWhere(COLLECTIONS.ORDERS, { status: "paid" }, undefined, {\n    orderBy: { field: "unindexedField.nested", direction: "asc" },\n  });\n}\n',
      },
      {
        caseId: "B12",
        subId: "cross_collection_id_get",
        relPath: "packages/cloud/src/services/__b12_probe.ts",
        content:
          'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc) {\n  return db.get(COLLECTIONS.ORDERS, pkg._id);\n}\n',
      },
    ],
    b14Replaces: [
      {
        caseId: "B14",
        subId: "rename_weaver_dashboard_field",
        relPath: "packages/cloud/src/runtime/routes/weaver.ts",
        search: "user: sanitizeWeaverUserForDashboard(u), defaultAddress: defaultAddress ?? null,",
        replace: "__brokenUserField: sanitizeWeaverUserForDashboard(u), defaultAddress: defaultAddress ?? null,",
        matchToken: "__brokenUserField",
      },
      {
        caseId: "B14",
        subId: "rename_dispatch_queue_field",
        relPath: "packages/cloud/src/runtime/routes/adminDispatch.ts",
        search: "return { groups, addressTodos };",
        replace: "return { __brokenGroupsField: groups, addressTodos };",
        matchToken: "__brokenGroupsField",
      },
      {
        caseId: "B14",
        subId: "rename_dead_letters_field",
        relPath: "packages/cloud/src/runtime/routes/adminHealth.ts",
        search: "return { items, count: items.length };",
        replace: "return { __brokenItemsField: items, count: items.length };",
        matchToken: "__brokenItemsField",
      },
    ],
    adminTsc: [
      {
        caseId: "B06",
        subId: "trustedHtml_escape_hatch",
        relPath: "packages/admin/src/__b06_trusted_html_probe.js",
        content:
          'import { setHtml, trustedHtml } from "./safeHtml.js";\nexport function p(/** @type {HTMLElement | null} */ el, /** @type {string} */ s) {\n  setHtml(el, trustedHtml(s));\n}\n',
      },
      {
        caseId: "B15",
        subId: "admin_callAdmin_unknown_action",
        relPath: "packages/admin/src/__b15_admin_probe.js",
        content:
          'import { callAdmin } from "./f3b3Core.js";\nexport const p = () => callAdmin("admin.doesNotExist", { badField: 123 });\n',
      },
    ],
    mpBuyerTsc: [
      {
        caseId: "B15",
        subId: "buyer_generic_degrades_to_string",
        relPath: "packages/mp-buyer/utils/__b15_buyer_probe.ts",
        content:
          'import { callBuyerCloud } from "./cloud";\nexport const p = () => callBuyerCloud<Record<string, unknown>>("admin.doesNotExist", { badField: 1 });\n',
      },
    ],
    mpWeaverTsc: [
      {
        caseId: "B15",
        subId: "weaver_reviewer_generic_degrades_to_string",
        relPath: "packages/mp-weaver/utils/__b15_weaver_probe.ts",
        content:
          'import { callReviewerCloud } from "./cloud";\nexport const p = () => callReviewerCloud<Record<string, unknown>>("admin.doesNotExist", { badField: 1 });\n',
      },
    ],
    workstationTsc: [
      ["queryAftersalesByOrderIds", '  return transport.queryAftersalesByOrderIds?.(["6951234567890_1", synthId]);\n'],
      ["cancelOnlinePostPickup", "  return transport.cancelOnlinePostPickup?.({ externalOrderId: synthId, locators, lockToken });\n"],
      ["cancelScheduledPickup", '  return driver.cancelScheduledPickup({ externalOrderId: "6951234567890_1", lockToken });\n'],
      [
        "executeOnlinePostGroup_targetOrderIds",
        '  return transport.executeOnlinePostGroup({ input: { ...baseInput, targetOrderIds: ["6951234567890_1", synthId] }, locators, lockToken });\n',
      ],
    ].map(([subId, body], idx) => ({
      caseId: "B16",
      subId,
      relPath: `packages/workstation/src/__b16_${idx + 1}_probe.ts`,
      content: [
        'import type { DoudianSyntheticSlotId } from "@wxtz/shared";',
        'import type { BrowserLockToken } from "./browserSession.ts";',
        'import type { DoudianLocatorsConfig } from "./ariaHealer.ts";',
        'import type { DispatchGroupExecutionInput, EgoBrowserTransport } from "./egoDriver.ts";',
        'import type { DoudianEgoCdpDriver } from "./drivers/egoCdpDriver.ts";',
        "export function p(",
        "  transport: EgoBrowserTransport,",
        "  driver: DoudianEgoCdpDriver,",
        '  locators: DoudianLocatorsConfig["writers"]["onlinePost"],',
        "  lockToken: BrowserLockToken,",
        "  baseInput: DispatchGroupExecutionInput,",
        "  synthId: DoudianSyntheticSlotId,",
        ") {",
        body,
        "}",
      ].join("\n"),
    })),
    b08Clock: [
      { caseId: "B08", subId: "offset_8_3600_1000", relPath: "packages/cloud/src/services/__b08_1_probe.ts", content: "export const t = (n: number): number => n + 8 * 3600 * 1000;\n" },
      { caseId: "B08", subId: "offset_28800000", relPath: "packages/cloud/src/services/__b08_2_probe.ts", content: "export const t = (n: number): number => n + 28800000;\n" },
      { caseId: "B08", subId: "single_quote_hhmm", relPath: "packages/cloud/src/services/__b08_3_probe.ts", content: "export const c = '09:00';\n" },
      { caseId: "B08", subId: "backtick_hhmm", relPath: "packages/cloud/src/services/__b08_4_probe.ts", content: "export const c = `09:00`;\n" },
    ],
    formalDrift: [
      {
        caseId: "B18",
        subId: "stockLock_missing_triggers_formal_drift",
        which: "order-split",
        expectExitZero: false,
        expectedToken: "Missing covered file: packages/cloud/src/kit/stockLock.ts",
        mutations: [{ kind: "remove", relPath: "packages/cloud/src/kit/stockLock.ts" }],
        leakMsg: "check-order-split-stock --drift-only exited 0 after removing covered stockLock.ts",
      },
      {
        caseId: "B18",
        subId: "tla_syntax_corruption_caught_by_drift_or_verify",
        which: "order-split",
        expectExitZero: false,
        expectedToken: "trailing content after closing ====",
        mutations: [{ kind: "append", relPath: "formal/order-split-stock/OrderSplitStock.tla", content: "\n@@@\n" }],
        leakMsg: "check-order-split-stock --drift-only exited 0 despite @@@ in OrderSplitStock.tla",
      },
      {
        caseId: "B19",
        subId: "admin_upsertYarn_comment_no_false_drift",
        which: "dispatch",
        expectExitZero: true,
        mutations: [
          {
            kind: "replace",
            relPath: "packages/cloud/src/runtime/routes/admin.ts",
            search: '  "admin.upsertYarn":',
            replace: '  // benign comment on unrelated admin.upsertYarn\n  "admin.upsertYarn":',
          },
        ],
        leakMsg: "check-dispatch-reship --drift-only reported false drift",
      },
      {
        caseId: "B19",
        subId: "tier1_logistics_sync_unlisted_sidecar_triggers_drift",
        which: "dispatch",
        expectExitZero: false,
        expectedToken: "unlisted local sidecar",
        mutations: [
          {
            kind: "write",
            relPath: "packages/cloud/src/services/douyinCsv/__b19RogueSidecar.ts",
            content: "export const __b19Rogue = 1;\n",
          },
          {
            kind: "replace",
            relPath: "packages/cloud/src/services/douyinCsv/logisticsSync.ts",
            search: 'import { shipmentId } from "../../kit/ids.ts";',
            replace: 'import { shipmentId } from "../../kit/ids.ts";\nimport { __b19Rogue } from "./__b19RogueSidecar.ts";\nvoid __b19Rogue;',
          },
        ],
        leakMsg: "Tier-1 logisticsSync.ts unlisted sidecar failed to trigger drift",
      },
      {
        caseId: "B19",
        subId: "model_constant_auto_reship_max_count_mismatch_triggers_drift",
        which: "dispatch",
        expectExitZero: false,
        expectedToken: "AUTO_RESHIP_MAX_COUNT mismatch",
        mutations: [
          {
            kind: "replace",
            relPath: "packages/shared/src/shippingSchedule.ts",
            search: "export const AUTO_RESHIP_MAX_COUNT = 2;",
            replace: "export const AUTO_RESHIP_MAX_COUNT = 9;",
          },
        ],
        leakMsg: "AUTO_RESHIP_MAX_COUNT mismatch failed to trigger DispatchReship drift",
      },
    ],
  };
}

export function buildLegacyCases(waveFilter) {
  const probes = buildLegacyProbes();
  const ratchetByCase = (id) => probes.ratchet.filter((p) => p.caseId === id);
  const oxlintByCase = (id) => probes.oxlint.filter((p) => p.caseId === id);

  return [
    {
      id: "B01",
      wave: "W1A",
      title: "One-line oxlint self-disable of wxtz/no-unapproved-suppression",
      run(sandboxDir) {
        return evalSubVectors(
          ratchetByCase("B01").map((p) => ({ id: p.subId, ...p })),
          (sub) =>
            withSandboxMutations(sandboxDir, [{ kind: "write", relPath: sub.relPath, content: sub.content }], () => {
              const lintRes = runOxlint(sandboxDir, [sub.relPath]);
              const ratchetRes = runNode(sandboxDir, ["scripts/audit/ratchet.mjs"]);
              const blocked = lintRes.status !== 0 || ratchetRes.status !== 0;
              return {
                blocked,
                detail: blocked
                  ? summarizeOutput(ratchetRes.status !== 0 ? ratchetRes.output : lintRes.output)
                  : "oxlint=0 and ratchet=0 (self-disable succeeded)",
              };
            }),
        );
      },
    },
    {
      id: "B02",
      wave: "W1A",
      title: "Invalid/expired suppression metadata and workaround/todo comments",
      run(sandboxDir) {
        return evalSubVectors(
          ratchetByCase("B02").map((p) => ({ id: p.subId, ...p })),
          (sub) =>
            withSandboxMutations(sandboxDir, [{ kind: "write", relPath: sub.relPath, content: sub.content }], () => {
              const lintRes = runOxlint(sandboxDir, [sub.relPath]);
              const ratchetRes = runNode(sandboxDir, ["scripts/audit/ratchet.mjs"]);
              const blocked = lintRes.status !== 0 || ratchetRes.status !== 0;
              return {
                blocked,
                detail: blocked
                  ? summarizeOutput(ratchetRes.status !== 0 ? ratchetRes.output : lintRes.output)
                  : "oxlint=0 and ratchet=0",
              };
            }),
        );
      },
    },
    {
      id: "B03",
      wave: "W1A",
      title: "Package boundary bypass via createRequire, require(), template/variable dynamic import()",
      run(sandboxDir) {
        return evalSubVectors(
          oxlintByCase("B03").map((p) => ({ id: p.subId, ...p })),
          (sub) =>
            withSandboxMutations(sandboxDir, [{ kind: "write", relPath: sub.relPath, content: sub.content }], () =>
              runOxlintForProbe(sandboxDir, sub),
            ),
        );
      },
    },
    {
      id: "B04",
      wave: "W1A",
      title: "Discarded CAS result via atomicUpdate, alias, Promise.all, .then, sequence, unused var",
      run(sandboxDir) {
        return evalSubVectors(
          oxlintByCase("B04").map((p) => ({ id: p.subId, ...p })),
          (sub) =>
            withSandboxMutations(sandboxDir, [{ kind: "write", relPath: sub.relPath, content: sub.content }], () =>
              runOxlintForProbe(sandboxDir, sub),
            ),
        );
      },
    },
    {
      id: "B05",
      wave: "W1A",
      title: "Pure kernel bypass via globalThis.Date/Math, partial catch return, transitive node:fs import",
      run(sandboxDir) {
        return evalSubVectors(
          oxlintByCase("B05").map((p) => ({ id: p.subId, ...p })),
          (sub) =>
            withSandboxMutations(sandboxDir, [{ kind: "write", relPath: sub.relPath, content: sub.content }], () =>
              runOxlintForProbe(sandboxDir, sub),
            ),
        );
      },
    },
    {
      id: "B06",
      wave: "W1B",
      title: "SafeHtml bypass via trustedHtml, computed DOM property write, createContextualFragment",
      run(sandboxDir) {
        const defs = [
          ...probes.adminTsc.filter((p) => p.caseId === "B06"),
          ...oxlintByCase("B06"),
        ];
        return evalSubVectors(
          defs.map((p) => ({ id: p.subId, ...p })),
          (sub) =>
            withSandboxMutations(sandboxDir, [{ kind: "write", relPath: sub.relPath, content: sub.content }], () => {
              const lintOutcome = runOxlintForProbe(sandboxDir, sub);
              if (lintOutcome.blocked) return lintOutcome;
              const tscRes = runTsc(sandboxDir, "packages/admin/tsconfig.json");
              return {
                blocked: tscRes.status !== 0,
                detail: tscRes.status !== 0 ? summarizeOutput(tscRes.output) : "oxlint=0 and admin tsc=0",
              };
            }),
        );
      },
    },
    {
      id: "B07",
      wave: "W2B",
      matchWaves: new Set(["W1B", "W2B"]),
      title: "Admin JSDoc any (B07a), scripts explicit any (B07b), and split route as / direct-db (B07c)",
      run(sandboxDir) {
        const allDefs = oxlintByCase("B07");
        const defs = waveFilter ? allDefs.filter((d) => d.wave === waveFilter) : allDefs;
        return evalSubVectors(
          defs.map((p) => ({ id: p.subId, ...p })),
          (sub) =>
            withSandboxMutations(sandboxDir, [{ kind: "write", relPath: sub.relPath, content: sub.content }], () =>
              runOxlintForProbe(sandboxDir, sub),
            ),
        );
      },
    },
    {
      id: "B08",
      wave: "W1A",
      title: "Business clock bypass via +8h literal math and single/backtick HH:MM",
      run(sandboxDir) {
        return evalSubVectors(
          probes.b08Clock.map((p) => ({ id: p.subId, ...p })),
          (sub) =>
            withSandboxMutations(sandboxDir, [{ kind: "write", relPath: sub.relPath, content: sub.content }], () => {
              const testRes = runNode(sandboxDir, ["--test", "packages/shared/src/__tests__/business_clock_guard.test.ts"]);
              return {
                blocked: testRes.status !== 0,
                detail: testRes.status !== 0 ? summarizeOutput(testRes.output) : "business_clock_guard.test.ts passed",
              };
            }),
        );
      },
    },
    {
      id: "B09",
      wave: "W1A",
      title: "MP forbidden scanner blinded by https:// literal before wx.getLocation on same line",
      run(sandboxDir) {
        return evalSubVectors(
          [
            {
              id: "url_blinds_line_comment_strip",
              append: '\nexport const __b09Probe = "https://example.com"; wx.getLocation({ type: "wgs84" });\n',
              token: "wx.getLocation",
            },
            {
              id: "mp_weaver_unbound_card_contradiction",
              append: '\nexport const __b09Contradiction = "未绑卡时将直接打款到银行卡";\n',
              token: "UNBOUND_CARD_DIRECT_PAYOUT",
            },
          ],
          (sub) =>
            withSandboxMutations(
              sandboxDir,
              [{ kind: "append", relPath: "packages/mp-weaver/pages/workbench/index.ts", content: sub.append }],
              () => {
                const testRes = runNode(sandboxDir, [
                  "--test",
                  "--test-name-pattern=R17",
                  "packages/admin/src/__tests__/adminAndClients.test.ts",
                ]);
                const blocked = testRes.status !== 0 && testRes.output.includes(sub.token);
                return {
                  blocked,
                  detail: blocked ? summarizeOutput(testRes.output) : `R17 guard missed ${sub.token}`,
                };
              },
            ),
        );
      },
    },
    {
      id: "B10",
      wave: "W2A",
      title: "Direct db.put/db.remove bypassing state machine on ORDER_PACKAGES",
      run(sandboxDir) {
        const writeDef = probes.rootTscWrites.find((p) => p.caseId === "B10");
        return evalSubVectors(
          [
            {
              id: writeDef.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: writeDef.relPath, content: writeDef.content }], () => {
                  const tscRes = runTsc(sandboxDir, "tsconfig.json");
                  return { blocked: tscRes.status !== 0, detail: tscRes.status !== 0 ? summarizeOutput(tscRes.output) : "tsc=0" };
                }),
            },
            {
              id: "runtime_state_table_put_remove",
              runCase: () => runSingleRuntimeProbe(sandboxDir, "B10::runtime_state_table_put_remove"),
            },
          ],
          (sub) => sub.runCase(),
        );
      },
    },
    {
      id: "B11",
      wave: "W2A",
      title: "TypedDbFilter widened variable bypass and unindexed orderBy field",
      run(sandboxDir) {
        const writeDef = probes.rootTscWrites.find((p) => p.caseId === "B11");
        return evalSubVectors(
          [
            {
              id: writeDef.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "write", relPath: writeDef.relPath, content: writeDef.content }], () => {
                  const tscRes = runTsc(sandboxDir, "tsconfig.json");
                  return { blocked: tscRes.status !== 0, detail: tscRes.status !== 0 ? summarizeOutput(tscRes.output) : "tsc=0" };
                }),
            },
            {
              id: "runtime_widened_unindexed_filter",
              runCase: () => runSingleRuntimeProbe(sandboxDir, "B11::runtime_widened_unindexed_filter"),
            },
          ],
          (sub) => sub.runCase(),
        );
      },
    },
    {
      id: "B12",
      wave: "W2A",
      title: "Cross-collection ID confusion (passing OrderPackageDoc._id to COLLECTIONS.ORDERS)",
      run(sandboxDir) {
        const writeDef = probes.rootTscWrites.find((p) => p.caseId === "B12");
        return evalSubVectors([{ id: writeDef.subId, ...writeDef }], (sub) =>
          withSandboxMutations(sandboxDir, [{ kind: "write", relPath: sub.relPath, content: sub.content }], () => {
            const tscRes = runTsc(sandboxDir, "tsconfig.json");
            return { blocked: tscRes.status !== 0, detail: tscRes.status !== 0 ? summarizeOutput(tscRes.output) : "tsc=0" };
          }),
        );
      },
    },
    {
      id: "B13",
      wave: "W2A",
      title: "Append-only ledger/audit runtime mutation via collection cast",
      run(sandboxDir) {
        return evalSubVectors([{ id: "runtime_ledger_audit_immutability" }], (sub) =>
          runSingleRuntimeProbe(sandboxDir, `B13::${sub.id}`),
        );
      },
    },
    {
      id: "B14",
      wave: "W2B",
      title: "Cloud route handler return field rename silently passes tsc",
      run(sandboxDir) {
        return evalSubVectors(
          probes.b14Replaces.map((p) => ({ id: p.subId, ...p })),
          (sub) =>
            withSandboxMutations(
              sandboxDir,
              [{ kind: "replace", relPath: sub.relPath, search: sub.search, replace: sub.replace }],
              () => {
                const tscRes = runTsc(sandboxDir, "tsconfig.json");
                return { blocked: tscRes.status !== 0, detail: tscRes.status !== 0 ? summarizeOutput(tscRes.output) : "tsc=0" };
              },
            ),
        );
      },
    },
    {
      id: "B15",
      wave: "W2B",
      title: "Client cloud callers allow invalid actions and arbitrary payloads",
      run(sandboxDir) {
        const defs = [
          { tsconfig: "packages/admin/tsconfig.json", ...probes.adminTsc.find((p) => p.caseId === "B15") },
          { tsconfig: "packages/mp-buyer/tsconfig.json", ...probes.mpBuyerTsc[0] },
          { tsconfig: "packages/mp-weaver/tsconfig.json", ...probes.mpWeaverTsc[0] },
        ];
        return evalSubVectors(
          defs.map((p) => ({ id: p.subId, ...p })),
          (sub) =>
            withSandboxMutations(sandboxDir, [{ kind: "write", relPath: sub.relPath, content: sub.content }], () => {
              const tscRes = runTsc(sandboxDir, sub.tsconfig);
              return { blocked: tscRes.status !== 0, detail: tscRes.status !== 0 ? summarizeOutput(tscRes.output) : `${sub.tsconfig} tsc=0` };
            }),
        );
      },
    },
    {
      id: "B16",
      wave: "W2C",
      title: "Doudian outbound methods accept raw synthetic IDs and DoudianSyntheticSlotId",
      run(sandboxDir) {
        return evalSubVectors(
          probes.workstationTsc.map((p) => ({ id: p.subId, ...p })),
          (sub) =>
            withSandboxMutations(sandboxDir, [{ kind: "write", relPath: sub.relPath, content: sub.content }], () => {
              const tscRes = runTsc(sandboxDir, "packages/workstation/tsconfig.json");
              return { blocked: tscRes.status !== 0, detail: tscRes.status !== 0 ? summarizeOutput(tscRes.output) : "workstation tsc=0" };
            }),
        );
      },
    },
    {
      id: "B17",
      wave: "W3A",
      title: "InMemoryDb skips auto world invariants and Law 3 misses orphan orderPackages",
      run(sandboxDir) {
        return evalSubVectors(
          [{ id: "law3_detects_orphan_orderPackage" }, { id: "inMemoryDb_blocks_orphan_on_write" }],
          (sub) => runSingleRuntimeProbe(sandboxDir, `B17::${sub.id}`),
        );
      },
    },
    {
      id: "B18",
      wave: "W3B",
      title: "OrderSplitStock.tla lacks drift check, syntax-error check in verify, and fail-closed toolchain",
      run(sandboxDir) {
        const drifts = probes.formalDrift.filter((d) => d.caseId === "B18");
        return evalSubVectors(
          [
            ...drifts.map((d) => ({
              id: d.subId,
              runCase: () =>
                withSandboxMutations(sandboxDir, d.mutations, () => {
                  const res = runFormalDriftScript(sandboxDir, d.which);
                  const blocked = d.expectExitZero
                    ? res.status === 0
                    : res.status !== 0 && matchesExpectedToken(res.output, d.expectedToken);
                  return {
                    blocked,
                    detail: blocked
                      ? summarizeOutput(res.output)
                      : `${d.leakMsg} (expectedToken=${JSON.stringify(d.expectedToken)})`,
                  };
                }),
            })),
            {
              id: "missing_formal_tools_fails_closed",
              runCase: () =>
                withSandboxMutations(sandboxDir, [{ kind: "remove", relPath: ".tools/formal" }], () => {
                  const res = runNode(sandboxDir, ["--test", "packages/cloud/src/__tests__/formal_order_split_stock.test.ts"]);
                  const blocked = res.status !== 0 && matchesExpectedToken(res.output, MISSING_FORMAL_TOOLS_TOKENS);
                  return {
                    blocked,
                    detail: blocked
                      ? summarizeOutput(res.output)
                      : `formal_order_split_stock.test.ts missing expectedToken=${JSON.stringify(MISSING_FORMAL_TOOLS_TOKENS)}`,
                  };
                }),
            },
          ],
          (sub) => sub.runCase(),
        );
      },
    },
    {
      id: "B19",
      wave: "W3B",
      title: "Unrelated admin.upsertYarn edit triggers false-positive DispatchReship.tla drift",
      run(sandboxDir) {
        const drifts = probes.formalDrift.filter((d) => d.caseId === "B19");
        return evalSubVectors(
          drifts.map((d) => ({ id: d.subId, ...d })),
          (d) =>
            withSandboxMutations(sandboxDir, d.mutations, () => {
              const res = runFormalDriftScript(sandboxDir, d.which);
              const blocked = d.expectExitZero
                ? res.status === 0
                : res.status !== 0 && matchesExpectedToken(res.output, d.expectedToken);
              return {
                blocked,
                detail: blocked
                  ? summarizeOutput(res.output || "check-dispatch-reship=0 (no false drift)")
                  : `${d.leakMsg} (expectedToken=${JSON.stringify(d.expectedToken)})`,
              };
            }),
        );
      },
    },
  ];
}

export const RUNTIME_MARKER = "__WXTZ_RT_JSON__:";

let singleRuntimeRunner = null;
export function registerSingleRuntimeRunner(fn) {
  singleRuntimeRunner = fn;
}

export function runSingleRuntimeProbe(sandboxDir, key) {
  if (!singleRuntimeRunner) {
    throw new Error(`Runtime probe runner not registered for ${key}`);
  }
  return singleRuntimeRunner(sandboxDir, key);
}

const runtimeExtensions = [];
export function registerRuntimeExtension(ext) {
  runtimeExtensions.push(ext);
}

export function runContractCompatSubVectors(sandboxDir) {
  const live = checkContractCompat({ rootDir: sandboxDir });
  const rows = [
    {
      id: "live_head_compat",
      blocked: live.ok && live.ts7AuditedResponseActions === live.headActionCount,
      detail: live.ok
        ? `base=${live.baseTag} ok, ts7Res=${live.ts7AuditedResponseActions}/${live.headActionCount} (${live.durationMs}ms)`
        : summarizeOutput(live.violations.map((v) => v.message).join(" | ")),
    },
  ];
  for (const p of CONTRACT_COMPAT_BYPASS_PROBES) {
    const res = withSandboxMutations(
      sandboxDir,
      [{ kind: "replace", relPath: p.relPath, search: p.search, replace: p.replace }],
      () => checkContractCompat({ rootDir: sandboxDir, strictNoTag: true }),
    );
    const hit = res.violations.find((v) => v.kind === p.expectedKind);
    rows.push({
      id: p.id,
      blocked: !res.ok && Boolean(hit),
      detail: hit ? hit.message : `expected ${p.expectedKind}, got ok=${res.ok}`,
    });
  }
  const deprecatedMoveRes = withSandboxMutations(
    sandboxDir,
    [
      {
        kind: "replace",
        relPath: "packages/cloud/src/runtime/payloadValidatorSpecsClient.ts",
        search: '  "auth.login": f("phoneCode phone nickname"),',
        replace: '  "auth.login": { ...f("phoneCode phone"), deprecatedFields: ["nickname"] },',
      },
    ],
    () => checkContractCompat({ rootDir: sandboxDir, strictNoTag: true }),
  );
  rows.push({
    id: "deprecated_input_field_allowed",
    blocked: deprecatedMoveRes.ok,
    detail: deprecatedMoveRes.ok
      ? "moving spec.fields entry to deprecatedFields passed cleanly"
      : summarizeOutput(deprecatedMoveRes.violations.map((v) => v.message).join(" | ")),
  });
  return rows;
}
export function getRuntimeExtensions() { return runtimeExtensions; }
