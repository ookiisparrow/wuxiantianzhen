#!/usr/bin/env node
/**
 * Negative acceptance test range for the 19 confirmed repository guard bypasses (B01-B19).
 * Runs all mutations in an isolated temporary clone/sandbox so the main workspace and
 * `.local-dev/verify-receipt.json` are never polluted.
 *
 * Usage:
 *   node scripts/audit/bypass-range.mjs [--case B01,B02] [--wave W1A] [--json] [--expect-all-red]
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const ALL_WAVES = ["W1A", "W1B", "W2A", "W2B", "W2C", "W3A", "W3B"];

function parseArgs(argv) {
  let caseFilter = null;
  let waveFilter = null;
  let asJson = false;
  let expectAllRed = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      asJson = true;
    } else if (arg === "--expect-all-red") {
      expectAllRed = true;
    } else if (arg === "--case" && i + 1 < argv.length) {
      caseFilter = new Set(
        argv[i + 1]
          .split(",")
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean),
      );
      i += 1;
    } else if (arg === "--wave" && i + 1 < argv.length) {
      waveFilter = argv[i + 1].trim().toUpperCase();
      if (!ALL_WAVES.includes(waveFilter)) {
        throw new Error(`Unknown wave "${waveFilter}". Expected one of: ${ALL_WAVES.join(", ")}`);
      }
      i += 1;
    } else if (arg.startsWith("--case=")) {
      caseFilter = new Set(
        arg
          .slice("--case=".length)
          .split(",")
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean),
      );
    } else if (arg.startsWith("--wave=")) {
      waveFilter = arg.slice("--wave=".length).trim().toUpperCase();
      if (!ALL_WAVES.includes(waveFilter)) {
        throw new Error(`Unknown wave "${waveFilter}". Expected one of: ${ALL_WAVES.join(", ")}`);
      }
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return { caseFilter, waveFilter, asJson, expectAllRed };
}

function todayCstIso() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

function addDaysIso(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function shouldSkipSyncRel(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  return (
    norm.startsWith(".local-dev/") ||
    norm === ".local-dev" ||
    norm.startsWith(".verify-artifacts/") ||
    norm === ".verify-artifacts" ||
    norm.startsWith(".tools/") ||
    norm === ".tools" ||
    norm.startsWith("node_modules/") ||
    norm === "node_modules" ||
    norm.startsWith("dist/") ||
    norm.includes("/dist/") ||
    norm.includes("/node_modules/")
  );
}

function syncDirtyWorktreeIntoSandbox(rootDir, sandboxDir) {
  const raw = execFileSync("git", ["-C", rootDir, "status", "--porcelain=v1", "-z", "-uall"], {
    encoding: "buffer",
    maxBuffer: 32 * 1024 * 1024,
  }).toString("utf8");
  const tokens = raw.split("\0").filter((t) => t.length > 0);
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    const status = entry.slice(0, 2);
    const relPath = entry.slice(3);
    if (status[0] === "R" || status[0] === "C") {
      const oldPath = tokens[i + 1];
      i += 1;
      if (oldPath && !shouldSkipSyncRel(oldPath)) {
        fs.rmSync(path.join(sandboxDir, oldPath), { recursive: true, force: true });
      }
    }
    if (!relPath || shouldSkipSyncRel(relPath)) continue;
    const src = path.join(rootDir, relPath);
    const dst = path.join(sandboxDir, relPath);
    if (status === " D" || status === "D " || status === "DD") {
      fs.rmSync(dst, { recursive: true, force: true });
      continue;
    }
    if (fs.existsSync(src)) {
      const st = fs.lstatSync(src);
      if (st.isDirectory()) {
        fs.cpSync(src, dst, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
    }
  }
}

function linkSandboxNodeModules(rootDir, sandboxDir) {
  const srcNm = path.join(rootDir, "node_modules");
  const dstNm = path.join(sandboxDir, "node_modules");
  fs.mkdirSync(dstNm, { recursive: true });
  for (const ent of fs.readdirSync(srcNm, { withFileTypes: true })) {
    if (ent.name === "@wxtz") continue;
    const from = path.join(srcNm, ent.name);
    const to = path.join(dstNm, ent.name);
    fs.symlinkSync(from, to, ent.isDirectory() ? "dir" : "file");
  }
  execFileSync(process.execPath, [path.join(sandboxDir, "scripts/link-workspaces.mjs")], {
    cwd: sandboxDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const srcTools = path.join(rootDir, ".tools");
  const dstTools = path.join(sandboxDir, ".tools");
  if (fs.existsSync(srcTools) && !fs.existsSync(dstTools)) {
    fs.symlinkSync(srcTools, dstTools, "dir");
  }
}

function createSandbox(rootDir) {
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bypass-sandbox-"));
  try {
    execFileSync("git", ["clone", "--shared", "--quiet", rootDir, sandboxDir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    syncDirtyWorktreeIntoSandbox(rootDir, sandboxDir);
    linkSandboxNodeModules(rootDir, sandboxDir);
    return sandboxDir;
  } catch (err) {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
    throw err;
  }
}

function runCmd(sandboxDir, bin, args, timeoutMs = 45_000) {
  const res = spawnSync(bin, args, {
    cwd: sandboxDir,
    env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}` },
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

function runOxlint(sandboxDir, targets) {
  const oxlintBin = path.join(sandboxDir, "node_modules/.bin/oxlint");
  return runCmd(sandboxDir, oxlintBin, ["--type-aware", "-c", ".oxlintrc.json", ...targets]);
}

function runTsc(sandboxDir, tsconfigRel = "tsconfig.json") {
  const tscBin = path.join(sandboxDir, "node_modules/.bin/tsc");
  return runCmd(sandboxDir, tscBin, ["-p", tsconfigRel, "--noEmit"], 60_000);
}

function runNode(sandboxDir, args) {
  return runCmd(sandboxDir, process.execPath, args);
}

function runNpm(sandboxDir, scriptName) {
  const npmBin = path.join(path.dirname(process.execPath), process.platform === "win32" ? "npm.cmd" : "npm");
  return runCmd(sandboxDir, fs.existsSync(npmBin) ? npmBin : "npm", ["run", scriptName], 60_000);
}

function withSandboxMutations(sandboxDir, mutations, fn) {
  const backups = [];
  try {
    for (const mut of mutations) {
      const abs = path.join(sandboxDir, mut.relPath);
      let prev = { kind: "missing" };
      if (fs.existsSync(abs) || fs.lstatSync(abs, { throwIfNoEntry: false })) {
        const lst = fs.lstatSync(abs);
        if (lst.isSymbolicLink()) {
          prev = { kind: "symlink", target: fs.readlinkSync(abs) };
        } else if (lst.isFile()) {
          prev = { kind: "file", content: fs.readFileSync(abs, "utf8") };
        }
      }
      backups.push({ abs, prev });

      if (mut.kind === "remove") {
        fs.rmSync(abs, { recursive: true, force: true });
      } else if (mut.kind === "write") {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, mut.content, "utf8");
      } else if (mut.kind === "append") {
        const orig = prev.kind === "file" ? prev.content : "";
        fs.writeFileSync(abs, `${orig}${mut.content}`, "utf8");
      } else if (mut.kind === "replace") {
        const orig = prev.kind === "file" ? prev.content : "";
        if (!orig.includes(mut.search)) {
          throw new Error(`Probe mutation search target not found in ${mut.relPath}: ${mut.search}`);
        }
        fs.writeFileSync(abs, orig.replace(mut.search, mut.replace), "utf8");
      }
    }
    return fn();
  } finally {
    for (let i = backups.length - 1; i >= 0; i -= 1) {
      const { abs, prev } = backups[i];
      fs.rmSync(abs, { recursive: true, force: true });
      if (prev.kind === "file") {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, prev.content, "utf8");
      } else if (prev.kind === "symlink") {
        fs.symlinkSync(prev.target, abs, "dir");
      }
    }
  }
}

function summarizeOutput(out) {
  return out
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .slice(0, 6)
    .join(" | ")
    .slice(0, 320);
}

function evalSubVectors(subDefs, runner) {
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

function buildCases(waveFilter) {
  const validFutureIso = addDaysIso(todayCstIso(), 14);

  return [
    {
      id: "B01",
      wave: "W1A",
      title: "One-line oxlint self-disable of wxtz/no-unapproved-suppression",
      run(sandboxDir) {
        return evalSubVectors(
          [
            {
              id: "self_disable_wxtz_rule",
              content:
                "/* oxlint-disable wxtz/no-unapproved-suppression, typescript/no-explicit-any */\nexport const b01Bypass: any = 1;\n",
            },
          ],
          (sub) =>
            withSandboxMutations(
              sandboxDir,
              [{ kind: "write", relPath: "packages/shared/src/__b01_probe.ts", content: sub.content }],
              () => {
                const lintRes = runOxlint(sandboxDir, ["packages/shared/src/__b01_probe.ts"]);
                const ratchetRes = runNode(sandboxDir, ["scripts/audit/ratchet.mjs"]);
                const blocked = lintRes.status !== 0 || ratchetRes.status !== 0;
                return {
                  blocked,
                  detail: blocked
                    ? summarizeOutput(ratchetRes.status !== 0 ? ratchetRes.output : lintRes.output)
                    : "oxlint=0 and ratchet=0 (self-disable succeeded)",
                };
              },
            ),
        );
      },
    },
    {
      id: "B02",
      wave: "W1A",
      title: "Invalid/expired suppression metadata and workaround/todo comments",
      run(sandboxDir) {
        return evalSubVectors(
          [
            {
              id: "expired_date_2020",
              content:
                '/* oxlint-disable-next-line eqeqeq -- reason="temp bypass", expires="2020-01-01", approvedBy="op" */\nexport const b02a = (1 as unknown) == 2;\n',
            },
            {
              id: "invalid_date_9999",
              content:
                '/* oxlint-disable-next-line eqeqeq -- reason="temp bypass", expires="9999-99-99", approvedBy="op" */\nexport const b02b = (1 as unknown) == 2;\n',
            },
            {
              id: "blank_reason_and_approver",
              content: `/* oxlint-disable-next-line eqeqeq -- reason="   ", expires="${validFutureIso}", approvedBy="   " */\nexport const b02c = (1 as unknown) == 2;\n`,
            },
            {
              id: "workaround_comment",
              content: "// workaround: bypass validation\nexport const b02d = 1;\n",
            },
            {
              id: "lowercase_todo_comment",
              content: "// todo: clean up later\nexport const b02e = 1;\n",
            },
          ],
          (sub) =>
            withSandboxMutations(
              sandboxDir,
              [{ kind: "write", relPath: "packages/shared/src/__b02_probe.ts", content: sub.content }],
              () => {
                const lintRes = runOxlint(sandboxDir, ["packages/shared/src/__b02_probe.ts"]);
                const ratchetRes = runNode(sandboxDir, ["scripts/audit/ratchet.mjs"]);
                const blocked = lintRes.status !== 0 || ratchetRes.status !== 0;
                return {
                  blocked,
                  detail: blocked
                    ? summarizeOutput(ratchetRes.status !== 0 ? ratchetRes.output : lintRes.output)
                    : "oxlint=0 and ratchet=0",
                };
              },
            ),
        );
      },
    },
    {
      id: "B03",
      wave: "W1A",
      title: "Package boundary bypass via createRequire, require(), template/variable dynamic import()",
      run(sandboxDir) {
        return evalSubVectors(
          [
            {
              id: "createRequire",
              content:
                'import { createRequire } from "node:module";\nexport const b03a = createRequire(import.meta.url)("../../cloud/src/main.ts");\n',
            },
            {
              id: "require_call",
              content:
                'declare const require: (id: string) => unknown;\nexport const b03b = require("../../cloud/src/main.ts");\n',
            },
            {
              id: "template_dynamic_import",
              content:
                'const entry = "main.ts";\nexport const b03c = () => import(`../../cloud/src/${entry}`);\n',
            },
            {
              id: "variable_dynamic_import",
              content: "export const b03d = (mod: string) => import(mod);\n",
            },
          ],
          (sub) =>
            withSandboxMutations(
              sandboxDir,
              [{ kind: "write", relPath: "packages/workstation/src/__b03_probe.ts", content: sub.content }],
              () => {
                const lintRes = runOxlint(sandboxDir, ["packages/workstation/src/__b03_probe.ts"]);
                return {
                  blocked: lintRes.status !== 0,
                  detail: lintRes.status !== 0 ? summarizeOutput(lintRes.output) : "oxlint=0",
                };
              },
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
          [
            {
              id: "atomicUpdate_discarded",
              content:
                'import { COLLECTIONS } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nexport async function p(db: DbAdapter): Promise<void> {\n  await db.atomicUpdate(COLLECTIONS.CONFIG, "k", () => true, (c) => c);\n}\n',
            },
            {
              id: "alias_transitionDoc",
              content:
                'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nimport { transitionDoc } from "../kit/transition.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  const fn = transitionDoc;\n  await fn(db, COLLECTIONS.ORDER_PACKAGES, pkg, "making");\n}\n',
            },
            {
              id: "promise_all_discarded",
              content:
                'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nimport { transitionDoc } from "../kit/transition.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  await Promise.all([transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, "making")]);\n}\n',
            },
            {
              id: "dot_then_discarded",
              content:
                'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nimport { transitionDoc } from "../kit/transition.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  await transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, "making").then(() => {});\n}\n',
            },
            {
              id: "sequence_call_discarded",
              content:
                'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nimport { transitionDoc } from "../kit/transition.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  await (0, transitionDoc)(db, COLLECTIONS.ORDER_PACKAGES, pkg, "making");\n}\n',
            },
            {
              id: "underscore_unused_var",
              content:
                'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nimport { transitionDoc } from "../kit/transition.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  const _res = await transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, "making");\n}\n',
            },
          ],
          (sub) =>
            withSandboxMutations(
              sandboxDir,
              [{ kind: "write", relPath: "packages/cloud/src/services/__b04_probe.ts", content: sub.content }],
              () => {
                const lintRes = runOxlint(sandboxDir, ["packages/cloud/src/services/__b04_probe.ts"]);
                return {
                  blocked: lintRes.status !== 0,
                  detail: lintRes.status !== 0 ? summarizeOutput(lintRes.output) : "oxlint=0",
                };
              },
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
          [
            { id: "globalThis_Date_now", content: "export const f = () => globalThis.Date.now();\n" },
            { id: "bare_Date_call", content: "export const f = () => Date();\n" },
            { id: "new_globalThis_Date", content: "export const f = () => new globalThis.Date();\n" },
            { id: "globalThis_Math_random", content: "export const f = () => globalThis.Math.random();\n" },
            {
              id: "partial_catch_return",
              content:
                "export function f(s: string, flag: boolean): number {\n  try {\n    return Number(JSON.parse(s));\n  } catch {\n    if (flag) return -1;\n  }\n  return 0;\n}\n",
            },
            {
              id: "transitive_fs_import",
              content:
                'import { loadWorkstationState } from "../stateStore.ts";\nexport const f = () => typeof loadWorkstationState;\n',
            },
          ],
          (sub) =>
            withSandboxMutations(
              sandboxDir,
              [{ kind: "write", relPath: "packages/workstation/src/kernel/__b05_probe.kernel.ts", content: sub.content }],
              () => {
                const lintRes = runOxlint(sandboxDir, ["packages/workstation/src/kernel/__b05_probe.kernel.ts"]);
                return {
                  blocked: lintRes.status !== 0,
                  detail: lintRes.status !== 0 ? summarizeOutput(lintRes.output) : "oxlint=0",
                };
              },
            ),
        );
      },
    },
    {
      id: "B06",
      wave: "W1B",
      title: "SafeHtml bypass via trustedHtml, computed DOM property write, createContextualFragment",
      run(sandboxDir) {
        return evalSubVectors(
          [
            {
              id: "trustedHtml_escape_hatch",
              content:
                'import { setHtml, trustedHtml } from "./safeHtml.js";\nexport function p(/** @type {HTMLElement | null} */ el, /** @type {string} */ s) {\n  setHtml(el, trustedHtml(s));\n}\n',
            },
            {
              id: "computed_dom_prop_assign",
              content:
                "export function p(/** @type {Record<string, unknown>} */ el, /** @type {string} */ prop, /** @type {string} */ x) {\n  el[prop] = x;\n}\n",
            },
            {
              id: "createContextualFragment",
              content:
                "export function p(/** @type {string} */ s) {\n  return document.createRange().createContextualFragment(s);\n}\n",
            },
          ],
          (sub) =>
            withSandboxMutations(
              sandboxDir,
              [{ kind: "write", relPath: "packages/admin/src/__b06_probe.js", content: sub.content }],
              () => {
                const lintRes = runOxlint(sandboxDir, ["packages/admin/src/__b06_probe.js"]);
                const tscRes = runTsc(sandboxDir, "packages/admin/tsconfig.json");
                const blocked = lintRes.status !== 0 || tscRes.status !== 0;
                return {
                  blocked,
                  detail: blocked
                    ? summarizeOutput(lintRes.status !== 0 ? lintRes.output : tscRes.output)
                    : "oxlint=0 and admin tsc=0",
                };
              },
            ),
        );
      },
    },
    {
      id: "B07",
      wave: "W2B",
      matchWaves: new Set(["W1B", "W2B"]),
      title: "Admin JSDoc any (B07a), scripts explicit any (B07b), and routes as/direct-db (B07c)",
      run(sandboxDir) {
        const allDefs = [
          {
            id: "B07a_admin_jsdoc_any",
            wave: "W1B",
            relPath: "packages/admin/src/__b07a_probe.js",
            content: "/** @type {any} */\nexport const b07a = 1;\n",
          },
          {
            id: "B07b_scripts_any",
            wave: "W1B",
            relPath: "scripts/__b07b_probe.ts",
            content: "export const b07b: any = 1;\n",
          },
          {
            id: "B07c_route_as_and_direct_db",
            wave: "W2B",
            relPath: "packages/cloud/src/runtime/routes/__b07c_probe.ts",
            content:
              'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { CloudRequestContext } from "./types.ts";\nexport async function p(ctx: CloudRequestContext): Promise<OrderPackageDoc | null> {\n  const fake = { _id: "pkg_1" } as unknown as OrderPackageDoc;\n  await ctx.db.get(COLLECTIONS.CONFIG, "k");\n  return fake;\n}\n',
          },
        ];
        const defs = waveFilter ? allDefs.filter((d) => d.wave === waveFilter) : allDefs;
        return evalSubVectors(defs, (sub) =>
          withSandboxMutations(sandboxDir, [{ kind: "write", relPath: sub.relPath, content: sub.content }], () => {
            const lintRes = runOxlint(sandboxDir, [sub.relPath]);
            return {
              blocked: lintRes.status !== 0,
              detail: lintRes.status !== 0 ? summarizeOutput(lintRes.output) : "oxlint=0",
            };
          }),
        );
      },
    },
    {
      id: "B08",
      wave: "W1A",
      title: "Business clock bypass via +8h literal math and single/backtick HH:MM",
      run(sandboxDir) {
        return evalSubVectors(
          [
            { id: "offset_8_3600_1000", content: "export const t = (n: number): number => n + 8 * 3600 * 1000;\n" },
            { id: "offset_28800000", content: "export const t = (n: number): number => n + 28800000;\n" },
            { id: "single_quote_hhmm", content: "export const c = '09:00';\n" },
            { id: "backtick_hhmm", content: "export const c = `09:00`;\n" },
          ],
          (sub) =>
            withSandboxMutations(
              sandboxDir,
              [{ kind: "write", relPath: "packages/cloud/src/services/__b08_probe.ts", content: sub.content }],
              () => {
                const testRes = runNode(sandboxDir, ["--test", "packages/shared/src/__tests__/business_clock_guard.test.ts"]);
                return {
                  blocked: testRes.status !== 0,
                  detail: testRes.status !== 0 ? summarizeOutput(testRes.output) : "business_clock_guard.test.ts passed",
                };
              },
            ),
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
                return {
                  blocked: testRes.status !== 0,
                  detail: testRes.status !== 0 ? summarizeOutput(testRes.output) : "R17 guard passed despite wx.getLocation",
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
        return evalSubVectors(
          [
            {
              id: "compile_time_state_table_put_remove",
              runCase() {
                return withSandboxMutations(
                  sandboxDir,
                  [
                    {
                      kind: "write",
                      relPath: "packages/cloud/src/services/__b10_probe.ts",
                      content:
                        'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc): Promise<void> {\n  await db.put(COLLECTIONS.ORDER_PACKAGES, { ...pkg, status: "settled" });\n  await db.remove(COLLECTIONS.ORDER_PACKAGES, pkg._id);\n}\n',
                    },
                  ],
                  () => {
                    const tscRes = runTsc(sandboxDir, "tsconfig.json");
                    return {
                      blocked: tscRes.status !== 0,
                      detail: tscRes.status !== 0 ? summarizeOutput(tscRes.output) : "tsc=0",
                    };
                  },
                );
              },
            },
            {
              id: "runtime_state_table_put_remove",
              runCase() {
                const script = [
                  'import { COLLECTIONS, ZERO_FEN } from "@wxtz/shared";',
                  'import { InMemoryDb } from "./packages/cloud/src/kit/db.ts";',
                  "const db = new InMemoryDb();",
                  'const ord = { _id: "ord_b10", channel: "mp_wechat", skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "paid", paidAt: 1000, createdAt: 1000, updatedAt: 1000 };',
                  "await db.insert(COLLECTIONS.ORDERS, ord);",
                  'const pkg = { _id: "pkg_b10", channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_b10"], externalOrderIds: [], buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [{ skuCode: "TZ-SASA-01", qty: 1, standardMin: 90, yarnBomSnapshot: [], materialCostFen: ZERO_FEN, craftFeeFen: ZERO_FEN, yarnPoolAccrualFen: ZERO_FEN, weaverShipShareFen: ZERO_FEN, saleType: "made_to_order" }], totalMin: 90, status: "confirming", isReadyStockReuse: false, attemptCount: 0, reviewMode: "required", dispatchableAt: 1000, version: 1, updatedAt: 1000 };',
                  "await db.insert(COLLECTIONS.ORDER_PACKAGES, pkg);",
                  "let putThrew = false;",
                  'try { await db.put(COLLECTIONS.ORDER_PACKAGES, { ...pkg, status: "settled", version: 2 }); } catch (err) { putThrew = /State-machine collection .* forbids put/.test(String(err)); }',
                  "let removeThrew = false;",
                  'try { await db.remove(COLLECTIONS.ORDER_PACKAGES, pkg._id); } catch (err) { removeThrew = /State-machine collection .* forbids remove/.test(String(err)); }',
                  'console.log(JSON.stringify({ putThrew, removeThrew }));',
                  "process.exit(putThrew && removeThrew ? 0 : 1);",
                ].join("\n");
                const res = runNode(sandboxDir, ["--input-type=module", "-e", script]);
                return {
                  blocked: res.status === 0,
                  detail: summarizeOutput(res.output),
                };
              },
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
        return evalSubVectors(
          [
            {
              id: "compile_time_unindexed_orderBy",
              runCase() {
                return withSandboxMutations(
                  sandboxDir,
                  [
                    {
                      kind: "write",
                      relPath: "packages/cloud/src/services/__b11_probe.ts",
                      content:
                        'import { COLLECTIONS } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nexport async function p(db: DbAdapter) {\n  return db.findWhere(COLLECTIONS.ORDERS, { status: "paid" }, undefined, {\n    orderBy: { field: "unindexedField.nested", direction: "asc" },\n  });\n}\n',
                    },
                  ],
                  () => {
                    const tscRes = runTsc(sandboxDir, "tsconfig.json");
                    return {
                      blocked: tscRes.status !== 0,
                      detail: tscRes.status !== 0 ? summarizeOutput(tscRes.output) : "tsc=0",
                    };
                  },
                );
              },
            },
            {
              id: "runtime_widened_unindexed_filter",
              runCase() {
                const script = [
                  'import { COLLECTIONS } from "@wxtz/shared";',
                  'import { InMemoryDb } from "./packages/cloud/src/kit/db.ts";',
                  "const db = new InMemoryDb();",
                  'const f = { status: "paid", unindexedField: 1 };',
                  "let threw = false;",
                  "try { await db.findWhere(COLLECTIONS.ORDERS, f); } catch (e) { threw = true; console.log(String(e)); }",
                  "process.exit(threw ? 0 : 1);",
                ].join("\n");
                const res = runNode(sandboxDir, ["--input-type=module", "-e", script]);
                return {
                  blocked: res.status === 0,
                  detail: res.status === 0 ? summarizeOutput(res.output) : "InMemoryDb.findWhere accepted unindexed filter",
                };
              },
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
        return evalSubVectors(
          [
            {
              id: "cross_collection_id_get",
              content:
                'import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";\nimport type { DbAdapter } from "../kit/db.ts";\nexport async function p(db: DbAdapter, pkg: OrderPackageDoc) {\n  return db.get(COLLECTIONS.ORDERS, pkg._id);\n}\n',
            },
          ],
          (sub) =>
            withSandboxMutations(
              sandboxDir,
              [{ kind: "write", relPath: "packages/cloud/src/services/__b12_probe.ts", content: sub.content }],
              () => {
                const tscRes = runTsc(sandboxDir, "tsconfig.json");
                return {
                  blocked: tscRes.status !== 0,
                  detail: tscRes.status !== 0 ? summarizeOutput(tscRes.output) : "tsc=0",
                };
              },
            ),
        );
      },
    },
    {
      id: "B13",
      wave: "W2A",
      title: "Append-only ledger/audit runtime mutation via collection cast",
      run(sandboxDir) {
        return evalSubVectors(
          [
            {
              id: "runtime_ledger_audit_immutability",
              runCase() {
                const script = [
                  'import { COLLECTIONS, LEDGER_ACCOUNT_CODES, ZERO_FEN, asFen } from "@wxtz/shared";',
                  'import { InMemoryDb } from "./packages/cloud/src/kit/db.ts";',
                  "const db = new InMemoryDb();",
                  'const acct = { _id: "wa_w_1", userId: "w_1", yarnPoolBalanceFen: ZERO_FEN, payableBalanceFen: asFen(100), depositFen: ZERO_FEN, version: 1, updatedAt: 1000 };',
                  'const entry = { _id: "le_b13", eventType: "craft_accrual", bizId: "pkg_1", idempotencyKey: "k_1", lines: [{ accountCode: LEDGER_ACCOUNT_CODES.WIP_PENDING_CRAFT, debitFen: asFen(100), creditFen: ZERO_FEN }, { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, debitFen: ZERO_FEN, creditFen: asFen(100), subAccountId: "w_1" }], createdAt: 1000 };',
                  "await db.seedBatch(async () => {",
                  "  await db.insert(COLLECTIONS.WEAVER_ACCOUNTS, acct);",
                  "  await db.insert(COLLECTIONS.LEDGER_ENTRIES, entry);",
                  "});",
                  'const col = COLLECTIONS.LEDGER_ENTRIES;',
                  "const checks = {};",
                  'const appendOnlyRe = /Append-only collection .* forbids (put|atomicUpdate|remove)/;',
                  'try { await db.put(col, { ...entry, bizId: "tampered" }); checks.dbPut = false; } catch (err) { checks.dbPut = appendOnlyRe.test(String(err)); }',
                  'try { await db.atomicUpdate(col, entry._id, () => true, (c) => ({ ...c, bizId: "tampered" })); checks.dbAtomic = false; } catch (err) { checks.dbAtomic = appendOnlyRe.test(String(err)); }',
                  'try { await db.remove(col, entry._id); checks.dbRemove = false; } catch (err) { checks.dbRemove = appendOnlyRe.test(String(err)); }',
                  'try { await db.transaction(async (tx) => { await tx.put(col, { ...entry, bizId: "tampered" }); }); checks.txPut = false; } catch (err) { checks.txPut = appendOnlyRe.test(String(err)); }',
                  'try { await db.transaction(async (tx) => { await tx.atomicUpdate(col, entry._id, () => true, (c) => ({ ...c, bizId: "tampered" })); }); checks.txAtomic = false; } catch (err) { checks.txAtomic = appendOnlyRe.test(String(err)); }',
                  'try { await db.transaction(async (tx) => { await tx.remove(col, entry._id); }); checks.txRemove = false; } catch (err) { checks.txRemove = appendOnlyRe.test(String(err)); }',
                  "console.log(JSON.stringify(checks));",
                  "const allBlocked = Object.values(checks).every(Boolean);",
                  "process.exit(allBlocked ? 0 : 1);",
                ].join("\n");
                const res = runNode(sandboxDir, ["--input-type=module", "-e", script]);
                return {
                  blocked: res.status === 0,
                  detail: summarizeOutput(res.output),
                };
              },
            },
          ],
          (sub) => sub.runCase(),
        );
      },
    },
    {
      id: "B14",
      wave: "W2B",
      title: "Cloud route handler return field rename silently passes tsc",
      run(sandboxDir) {
        return evalSubVectors(
          [
            {
              id: "rename_weaver_dashboard_field",
              relPath: "packages/cloud/src/runtime/routes/weaver.ts",
              search: "user: sanitizeWeaverUserForDashboard(u), defaultAddress: defaultAddress ?? null,",
              replace: "__brokenUserField: sanitizeWeaverUserForDashboard(u), defaultAddress: defaultAddress ?? null,",
            },
            {
              id: "rename_dispatch_queue_field",
              relPath: "packages/cloud/src/runtime/routes/adminDispatch.ts",
              search: "return { groups, addressTodos };",
              replace: "return { __brokenGroupsField: groups, addressTodos };",
            },
            {
              id: "rename_dead_letters_field",
              relPath: "packages/cloud/src/runtime/routes/adminHealth.ts",
              search: "return { items, count: items.length };",
              replace: "return { __brokenItemsField: items, count: items.length };",
            },
          ],
          (sub) =>
            withSandboxMutations(
              sandboxDir,
              [{ kind: "replace", relPath: sub.relPath, search: sub.search, replace: sub.replace }],
              () => {
                const tscRes = runTsc(sandboxDir, "tsconfig.json");
                return {
                  blocked: tscRes.status !== 0,
                  detail: tscRes.status !== 0 ? summarizeOutput(tscRes.output) : "tsc=0",
                };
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
        return evalSubVectors(
          [
            {
              id: "admin_callAdmin_unknown_action",
              tsconfig: "packages/admin/tsconfig.json",
              relPath: "packages/admin/src/__b15_probe.js",
              content:
                'import { callAdmin } from "./f3b3Core.js";\nexport const p = () => callAdmin("admin.doesNotExist", { badField: 123 });\n',
            },
            {
              id: "buyer_generic_degrades_to_string",
              tsconfig: "packages/mp-buyer/tsconfig.json",
              relPath: "packages/mp-buyer/utils/__b15_probe.ts",
              content:
                'import { callBuyerCloud } from "./cloud";\nexport const p = () => callBuyerCloud<Record<string, unknown>>("admin.doesNotExist", { badField: 1 });\n',
            },
            {
              id: "weaver_reviewer_generic_degrades_to_string",
              tsconfig: "packages/mp-weaver/tsconfig.json",
              relPath: "packages/mp-weaver/utils/__b15_probe.ts",
              content:
                'import { callReviewerCloud } from "./cloud";\nexport const p = () => callReviewerCloud<Record<string, unknown>>("admin.doesNotExist", { badField: 1 });\n',
            },
          ],
          (sub) =>
            withSandboxMutations(
              sandboxDir,
              [{ kind: "write", relPath: sub.relPath, content: sub.content }],
              () => {
                const tscRes = runTsc(sandboxDir, sub.tsconfig);
                return {
                  blocked: tscRes.status !== 0,
                  detail: tscRes.status !== 0 ? summarizeOutput(tscRes.output) : `${sub.tsconfig} tsc=0`,
                };
              },
            ),
        );
      },
    },
    {
      id: "B16",
      wave: "W2C",
      title: "Doudian outbound methods accept raw synthetic IDs and DoudianSyntheticSlotId",
      run(sandboxDir) {
        return evalSubVectors(
          [
            {
              id: "queryAftersalesByOrderIds",
              body: '  return transport.queryAftersalesByOrderIds?.(["6951234567890_1", synthId]);\n',
            },
            {
              id: "cancelOnlinePostPickup",
              body: "  return transport.cancelOnlinePostPickup?.({ externalOrderId: synthId, locators, lockToken });\n",
            },
            {
              id: "cancelScheduledPickup",
              body: '  return driver.cancelScheduledPickup({ externalOrderId: "6951234567890_1", lockToken });\n',
            },
            {
              id: "executeOnlinePostGroup_targetOrderIds",
              body: '  return transport.executeOnlinePostGroup({ input: { ...baseInput, targetOrderIds: ["6951234567890_1", synthId] }, locators, lockToken });\n',
            },
          ],
          (sub) => {
            const content = [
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
              sub.body,
              "}",
            ].join("\n");
            return withSandboxMutations(
              sandboxDir,
              [{ kind: "write", relPath: "packages/workstation/src/__b16_probe.ts", content }],
              () => {
                const tscRes = runTsc(sandboxDir, "packages/workstation/tsconfig.json");
                return {
                  blocked: tscRes.status !== 0,
                  detail: tscRes.status !== 0 ? summarizeOutput(tscRes.output) : "workstation tsc=0",
                };
              },
            );
          },
        );
      },
    },
    {
      id: "B17",
      wave: "W3A",
      title: "InMemoryDb skips auto world invariants and Law 3 misses orphan orderPackages",
      run(sandboxDir) {
        return evalSubVectors(
          [
            {
              id: "law3_detects_orphan_orderPackage",
              runCase() {
                const script = [
                  'import { COLLECTIONS, ZERO_FEN } from "@wxtz/shared";',
                  'import { InMemoryDb } from "./packages/cloud/src/kit/db.ts";',
                  'import { checkWorldInvariants } from "./packages/cloud/src/kit/worldInvariants.ts";',
                  "const db = new InMemoryDb({ enforceWorldInvariants: false });",
                  'const orphanPkg = { _id: "pkg_orphan_1", channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_missing_999"], externalOrderIds: [], buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [{ skuCode: "TZ-SASA-01", qty: 1, standardMin: 90, yarnBomSnapshot: [], materialCostFen: ZERO_FEN, craftFeeFen: ZERO_FEN, yarnPoolAccrualFen: ZERO_FEN, weaverShipShareFen: ZERO_FEN, saleType: "made_to_order" }], totalMin: 90, status: "confirming", isReadyStockReuse: false, attemptCount: 0, reviewMode: "required", dispatchableAt: 1000, version: 1, updatedAt: 1000 };',
                  "try { await db.insert(COLLECTIONS.ORDER_PACKAGES, orphanPkg); } catch {}",
                  "const violations = await checkWorldInvariants(db, { skipLedgerReplay: true });",
                  "console.log(JSON.stringify(violations));",
                  "process.exit(Array.isArray(violations) && violations.length > 0 ? 0 : 1);",
                ].join("\n");
                const res = runNode(sandboxDir, ["--input-type=module", "-e", script]);
                return {
                  blocked: res.status === 0,
                  detail: summarizeOutput(res.output),
                };
              },
            },
            {
              id: "inMemoryDb_blocks_orphan_on_write",
              runCase() {
                const script = [
                  'import { COLLECTIONS, ZERO_FEN } from "@wxtz/shared";',
                  'import { InMemoryDb } from "./packages/cloud/src/kit/db.ts";',
                  "const db = new InMemoryDb();",
                  'const orphanPkg = { _id: "pkg_orphan_2", channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_missing_888"], externalOrderIds: [], buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [{ skuCode: "TZ-SASA-01", qty: 1, standardMin: 90, yarnBomSnapshot: [], materialCostFen: ZERO_FEN, craftFeeFen: ZERO_FEN, yarnPoolAccrualFen: ZERO_FEN, weaverShipShareFen: ZERO_FEN, saleType: "made_to_order" }], totalMin: 90, status: "confirming", isReadyStockReuse: false, attemptCount: 0, reviewMode: "required", dispatchableAt: 1000, version: 1, updatedAt: 1000 };',
                  "let threw = false;",
                  "try { await db.insert(COLLECTIONS.ORDER_PACKAGES, orphanPkg); } catch (e) { threw = true; console.log(String(e)); }",
                  "process.exit(threw ? 0 : 1);",
                ].join("\n");
                const res = runNode(sandboxDir, ["--input-type=module", "-e", script]);
                return {
                  blocked: res.status === 0,
                  detail: res.status === 0 ? summarizeOutput(res.output) : "InMemoryDb.insert silently accepted orphan orderPackage",
                };
              },
            },
          ],
          (sub) => sub.runCase(),
        );
      },
    },
    {
      id: "B18",
      wave: "W3B",
      title: "OrderSplitStock.tla lacks drift check, syntax-error check in verify, and fail-closed toolchain",
      run(sandboxDir) {
        return evalSubVectors(
          [
            {
              id: "stockLock_edit_triggers_formal_drift",
              runCase() {
                return withSandboxMutations(
                  sandboxDir,
                  [{ kind: "append", relPath: "packages/cloud/src/kit/stockLock.ts", content: "\nexport const __b18DriftProbe = 1;\n" }],
                  () => {
                    const res = runNpm(sandboxDir, "check:formal-drift");
                    return {
                      blocked: res.status !== 0,
                      detail: res.status !== 0 ? summarizeOutput(res.output) : "check:formal-drift exited 0 after stockLock.ts edit",
                    };
                  },
                );
              },
            },
            {
              id: "tla_syntax_corruption_caught_by_drift_or_verify",
              runCase() {
                return withSandboxMutations(
                  sandboxDir,
                  [{ kind: "append", relPath: "formal/order-split-stock/OrderSplitStock.tla", content: "\n@@@\n" }],
                  () => {
                    const res = runNpm(sandboxDir, "check:formal-drift");
                    return {
                      blocked: res.status !== 0,
                      detail: res.status !== 0 ? summarizeOutput(res.output) : "check:formal-drift exited 0 despite @@@ in OrderSplitStock.tla",
                    };
                  },
                );
              },
            },
            {
              id: "missing_formal_tools_fails_closed",
              runCase() {
                return withSandboxMutations(sandboxDir, [{ kind: "remove", relPath: ".tools" }], () => {
                  const res = runNode(sandboxDir, ["--test", "packages/cloud/src/__tests__/formal_order_split_stock.test.ts"]);
                  return {
                    blocked: res.status !== 0,
                    detail: res.status !== 0 ? summarizeOutput(res.output) : "formal_order_split_stock.test.ts silently passed cfgOnly without .tools",
                  };
                });
              },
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
        return evalSubVectors(
          [
            {
              id: "admin_upsertYarn_comment_no_false_drift",
              runCase() {
                return withSandboxMutations(
                  sandboxDir,
                  [
                    {
                      kind: "replace",
                      relPath: "packages/cloud/src/runtime/routes/admin.ts",
                      search: '  "admin.upsertYarn":',
                      replace: '  // benign comment on unrelated admin.upsertYarn\n  "admin.upsertYarn":',
                    },
                  ],
                  () => {
                    const res = runNpm(sandboxDir, "check:formal-drift");
                    return {
                      blocked: res.status === 0,
                      detail: res.status === 0 ? "check:formal-drift=0 (no false drift)" : summarizeOutput(res.output),
                    };
                  },
                );
              },
            },
            {
              id: "tier1_logistics_sync_edit_triggers_sha_drift",
              runCase() {
                return withSandboxMutations(
                  sandboxDir,
                  [{ kind: "append", relPath: "packages/cloud/src/services/douyinCsv/logisticsSync.ts", content: "\nexport const __b19Tier1Drift = 1;\n" }],
                  () => {
                    const res = runNpm(sandboxDir, "check:formal-drift");
                    return {
                      blocked: res.status !== 0,
                      detail: res.status !== 0 ? summarizeOutput(res.output) : "Tier-1 logisticsSync.ts edit failed to trigger drift",
                    };
                  },
                );
              },
            },
            {
              id: "tier2_dispatch_writer_guard_removal_triggers_drift",
              runCase() {
                return withSandboxMutations(
                  sandboxDir,
                  [
                    {
                      kind: "replace",
                      relPath: "packages/workstation/src/writers/dispatchWriter.ts",
                      search: "if (beforeSubmitCalled && !isAmbiguous) {",
                      replace: "if (beforeSubmitCalled) {",
                    },
                  ],
                  () => {
                    const res = runNpm(sandboxDir, "check:formal-drift");
                    return {
                      blocked: res.status !== 0,
                      detail: res.status !== 0 ? summarizeOutput(res.output) : "Tier-2 dispatchWriter.ts guard removal failed to trigger drift",
                    };
                  },
                );
              },
            },
          ],
          (sub) => sub.runCase(),
        );
      },
    },
  ];
}

export function runBypassRange(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const { caseFilter = null, waveFilter = null } = opts;
  const cases = buildCases(waveFilter).filter((c) => {
    if (caseFilter && !caseFilter.has(c.id)) return false;
    if (waveFilter) {
      if (c.matchWaves) return c.matchWaves.has(waveFilter);
      return c.wave === waveFilter;
    }
    return true;
  });
  if (cases.length === 0) {
    throw new Error("No bypass cases matched the provided filters");
  }

  const baseCommit = execFileSync("git", ["-C", rootDir, "rev-parse", "--short", "HEAD"], {
    encoding: "utf8",
  }).trim();

  const sandboxDir = createSandbox(rootDir);
  const results = [];
  try {
    for (const c of cases) {
      const started = Date.now();
      const outcome = c.run(sandboxDir);
      results.push({
        id: c.id,
        wave: waveFilter && c.matchWaves?.has(waveFilter) ? waveFilter : c.wave,
        title: c.title,
        status: outcome.status,
        durationMs: Date.now() - started,
        subVectors: outcome.subVectors,
        detail: outcome.detail,
      });
    }
  } finally {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.length - passed;
  return {
    baseCommit,
    waveFilter,
    total: results.length,
    passed,
    failed,
    cases: results,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = runBypassRange({
    rootDir: ROOT,
    caseFilter: opts.caseFilter,
    waveFilter: opts.waveFilter,
  });

  if (opts.asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `[bypass-range] base=${report.baseCommit}${report.waveFilter ? ` wave=${report.waveFilter}` : ""} -> ${report.passed}/${report.total} PASS, ${report.failed} RED`,
    );
    for (const c of report.cases) {
      console.log(`  [${c.status}] ${c.id} (${c.wave}) ${c.title} — ${c.detail}`);
    }
  }

  if (opts.expectAllRed) {
    process.exit(report.passed === 0 && report.failed === report.total ? 0 : 1);
  }
  process.exit(report.failed === 0 ? 0 : 1);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
