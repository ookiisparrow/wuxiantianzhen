#!/usr/bin/env node
/**
 * Negative acceptance test range for repository guard bypasses (B01-B34, including RT-01..RT-18 and Wave 4 F/FB regressions).
 * Full runs use the Option C2-D 4-phase thread-capped parallel batching architecture with strict
 * per-file & per-rule diagnostic attribution and automatic isolated single-file fallback before marking RED.
 *
 * Usage:
 *   node scripts/audit/bypass-range.mjs [--case B01,B02] [--wave W1A] [--list-cases] [--json] [--expect-all-red]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONTRACT_COMPAT_BYPASS_PROBES } from "../check-contract-compat.mjs";
import { isMainModule } from "../verify-receipt.mjs";
import { collectDriftErrors } from "../formal/formal-runner-common.mjs";
import { candidateFormalToolsDirs } from "../formal/java-locator.mjs";
import { evaluateFormalDrift } from "../formal/check-dispatch-reship.mjs";
import { evaluateOrderSplitStockDrift } from "../formal/check-order-split-stock.mjs";
import { evaluatePayoutSettlementDrift } from "../formal/check-payout-settlement.mjs";
import { evaluateCronLeaseWatchdogDrift } from "../formal/check-cron-lease-watchdog.mjs";
import { evaluateWebhookOutOfOrderDrift } from "../formal/check-webhook-out-of-order.mjs";
import { evaluateBlindQcSlaDrift } from "../formal/check-blind-qc-sla.mjs";
import { checkRatchet } from "./ratchet.mjs";
import { checkSuppressionGuard } from "./suppression-guard.mjs";
import { checkTestHygiene } from "./test-hygiene.mjs";
import {
  MISSING_FORMAL_TOOLS_TOKENS,
  buildLegacyCases,
  buildLegacyProbes,
  matchesExpectedCode,
  matchesExpectedToken,
  normalizeRuleCode,
  runContractCompatSubVectors,
  runFormalDriftScriptAsync,
  runNode,
  runNodeAsync,
  runOxlint,
  runOxlintAsync,
  runTsc,
  runTscAsync,
  summarizeOutput,
  withSandboxMutations,
  withSandboxMutationsAsync,
} from "./bypass-range-cases.mjs";
import {
  buildCombinedRuntimeScript,
  buildRtCases,
  buildRtProbes,
  parseRuntimeBatchOutput,
} from "./bypass-range-rt.mjs";
import {
  B39_ADMIN_HTML_PROBES,
  B39_TS7_PROBES,
  P0_RUNTIME_KEYS,
  buildP0Cases,
  buildP0Probes,
  runB39SemanticAndHtmlProbes,
} from "./bypass-range-p0.mjs";
import {
  B31_ARCH_GUARD_SPECS,
  W4_RUNTIME_KEYS,
  buildW4Cases,
  buildW4Probes,
} from "./bypass-range-w4.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const ALL_WAVES = ["W1A", "W1B", "W2A", "W2B", "W2C", "W3A", "W3B", "W4", "P0"];

function parseArgs(argv) {
  let caseFilter = null;
  let waveFilter = null;
  let asJson = false;
  let expectAllRed = false;
  let listCases = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      asJson = true;
    } else if (arg === "--list-cases") {
      listCases = true;
    } else if (arg === "--expect-all-red") {
      expectAllRed = true;
    } else if (arg === "--case" && i + 1 < argv.length) {
      caseFilter = new Set(
        argv[i + 1].split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),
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
        arg.slice("--case=".length).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),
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
  if (listCases && expectAllRed) {
    throw new Error("--list-cases cannot be combined with --expect-all-red");
  }
  return { caseFilter, waveFilter, asJson, expectAllRed, listCases };
}

function shouldSkipSyncRel(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  const base = path.posix.basename(norm);
  return (
    /^__(?:t11b_inpage_neg_probe|t12c_admin_contract_probe)_\d+\.(?:ts|js)$/.test(base) ||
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
  const candidateDirs = candidateFormalToolsDirs(rootDir);
  const srcJar = candidateDirs.map((d) => path.join(d, "tla2tools.jar")).find((f) => fs.existsSync(f));
  const srcJdk = candidateDirs.map((d) => path.join(d, "jdk")).find((d) => fs.existsSync(d));
  if (srcJar || srcJdk) {
    const dstFormal = path.join(sandboxDir, ".tools/formal");
    fs.mkdirSync(dstFormal, { recursive: true });
    if (srcJar && !fs.existsSync(path.join(dstFormal, "tla2tools.jar"))) {
      fs.symlinkSync(fs.realpathSync(srcJar), path.join(dstFormal, "tla2tools.jar"), "file");
    }
    if (srcJdk && !fs.existsSync(path.join(dstFormal, "jdk"))) {
      fs.symlinkSync(fs.realpathSync(srcJdk), path.join(dstFormal, "jdk"), "dir");
    }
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

function buildAllCases(waveFilter = null) {
  const b38 = {
    id: "B38", wave: "P0", title: "Contract compat gate (BP10-05) blocks breaking API/schema mutations",
    run(sandboxDir) {
      const subVectors = runContractCompatSubVectors(sandboxDir).map((r) => ({ id: r.id, wave: "P0", status: r.blocked ? "PASS" : "RED", detail: r.detail }));
      const ok = subVectors.every((v) => v.status === "PASS");
      return { status: ok ? "PASS" : "RED", subVectors, detail: ok ? `all ${subVectors.length} sub-vectors intercepted` : "contract compat leak" };
    },
  };
  return [...buildLegacyCases(waveFilter), ...buildRtCases(), ...buildW4Cases(), ...buildP0Cases(), b38];
}

function normalizeRel(filePath) {
  return String(filePath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function extractOxlintErrorsByFile(rawJson) {
  const byFile = new Map();
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  const diags = Array.isArray(parsed?.diagnostics) ? parsed.diagnostics : [];
  for (const d of diags) {
    if (d?.severity !== "error") continue;
    const rel = normalizeRel(d.filename);
    if (!rel) continue;
    const code = normalizeRuleCode(d.code);
    const msg = `${code ? `${code}: ` : ""}${String(d.message ?? "").trim()}`;
    if (!byFile.has(rel)) byFile.set(rel, []);
    byFile.get(rel).push({ code, msg });
  }
  return byFile;
}

function filterOxlintDiagsForProbe(diags, expectedCode) {
  if (!Array.isArray(diags)) return [];
  return expectedCode ? diags.filter((d) => matchesExpectedCode(d.code, expectedCode)) : diags;
}

function extractTscErrorsByToken(output) {
  const blocks = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    if (/\berror TS\d+:/.test(line)) {
      blocks.push(line);
    } else if (blocks.length > 0 && /^\s+/.test(line)) {
      blocks[blocks.length - 1] += ` ${line.trim()}`;
    }
  }
  return blocks;
}

function recordResult(bucket, caseId, subId, blocked, detail, wave = null) {
  if (!bucket.has(caseId)) bucket.set(caseId, new Map());
  bucket.get(caseId).set(subId, { id: subId, wave, status: blocked ? "PASS" : "RED", detail });
}

async function runPhaseP1(sandboxDir, threadCap, legacyProbes, rtProbes, w4Probes, bucket) {
  const ratchetBatch = [...legacyProbes.ratchet, ...rtProbes.ratchet, ...w4Probes.ratchet];
  const ratchetIsolatedBatch = [...rtProbes.ratchetIsolated, ...w4Probes.ratchetIsolated];
  const oxlintBatch = [...legacyProbes.oxlint, ...rtProbes.oxlint, ...w4Probes.oxlint];
  const hygieneBatch = [...rtProbes.testHygiene, ...w4Probes.testHygiene];

  const p1aFallbacks = [];
  await withSandboxMutationsAsync(
    sandboxDir,
    ratchetBatch.map((p) => ({ kind: "write", relPath: p.relPath, content: p.content })),
    async () => {
      const suppViolations = checkSuppressionGuard({ rootDir: sandboxDir }).formattedViolations;
      for (const p of ratchetBatch) {
        const hit = suppViolations.find((v) => normalizeRel(String(v)).includes(p.relPath));
        if (hit) {
          recordResult(bucket, p.caseId, p.subId, true, summarizeOutput(String(hit)));
        } else {
          p1aFallbacks.push(p);
        }
      }
    },
  );
  for (const p of p1aFallbacks) {
    withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () => {
      const list = checkSuppressionGuard({ rootDir: sandboxDir }).formattedViolations;
      const hit = list.find((v) => normalizeRel(String(v)).includes(p.relPath)) ?? null;
      if (hit) {
        recordResult(bucket, p.caseId, p.subId, true, summarizeOutput(String(hit)));
      } else {
        const singleLint = runOxlint(sandboxDir, [p.relPath], { threadCap, format: "json" });
        const allDiags = extractOxlintErrorsByFile(singleLint.stdout)?.get(p.relPath) ?? [];
        const lintHits = filterOxlintDiagsForProbe(allDiags, p.expectedCode);
        recordResult(
          bucket,
          p.caseId,
          p.subId,
          lintHits.length > 0,
          lintHits.length > 0 ? summarizeOutput(lintHits.map((d) => d.msg).join(" | ")) : "oxlint=0 and ratchet=0 for probe file",
        );
      }
    });
  }

  const ratchetIsolatedGroups = new Map();
  for (const p of ratchetIsolatedBatch) {
    const pkgMatch = p.relPath.match(/^packages\/([^/]+)\//);
    const pkgKey = pkgMatch ? pkgMatch[1] : "*";
    if (!ratchetIsolatedGroups.has(pkgKey)) ratchetIsolatedGroups.set(pkgKey, []);
    ratchetIsolatedGroups.get(pkgKey).push(p);
  }
  const p1aIsoFallbacks = [];
  for (const [pkgKey, group] of ratchetIsolatedGroups.entries()) {
    await withSandboxMutationsAsync(
      sandboxDir,
      group.map((p) => ({ kind: "write", relPath: p.relPath, content: p.content })),
      async () => {
        const res = pkgKey !== "*"
          ? checkRatchet({ rootDir: sandboxDir, packages: [pkgKey], checkR6: false })
          : checkRatchet({ rootDir: sandboxDir });
        const output = (res.violations ?? []).join("\n");
        for (const p of group) {
          const blocked = !res.ok && matchesExpectedToken(output, p.expectedToken);
          if (blocked) {
            recordResult(bucket, p.caseId, p.subId, true, summarizeOutput(output));
          } else {
            p1aIsoFallbacks.push({ p, pkgKey });
          }
        }
      },
    );
  }
  for (const { p, pkgKey } of p1aIsoFallbacks) {
    withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () => {
      const res = pkgKey !== "*"
        ? checkRatchet({ rootDir: sandboxDir, packages: [pkgKey], checkR6: false })
        : checkRatchet({ rootDir: sandboxDir });
      const output = (res.violations ?? []).join("\n");
      const blocked = !res.ok && matchesExpectedToken(output, p.expectedToken);
      recordResult(
        bucket,
        p.caseId,
        p.subId,
        blocked,
        blocked
          ? summarizeOutput(output)
          : `ratchet missing expectedToken=${JSON.stringify(p.expectedToken)}: ${summarizeOutput(output)}`,
      );
    });
  }

  const p1bFallbacks = [];
  await withSandboxMutationsAsync(
    sandboxDir,
    oxlintBatch.map((p) => ({ kind: "write", relPath: p.relPath, content: p.content })),
    async () => {
      const targets = oxlintBatch.map((p) => p.relPath);
      const res = await runOxlintAsync(sandboxDir, targets, { threadCap, format: "json" });
      const errByFile = extractOxlintErrorsByFile(res.stdout);
      for (const p of oxlintBatch) {
        const allDiags = errByFile?.get(p.relPath) ?? [];
        const hits = filterOxlintDiagsForProbe(allDiags, p.expectedCode);
        if (hits.length > 0) {
          recordResult(bucket, p.caseId, p.subId, true, summarizeOutput(hits.map((d) => d.msg).join(" | ")), p.wave ?? null);
        } else {
          p1bFallbacks.push(p);
        }
      }
    },
  );
  for (const p of p1bFallbacks) {
    withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () => {
      const single = runOxlint(sandboxDir, [p.relPath], { threadCap, format: "json" });
      const allDiags = extractOxlintErrorsByFile(single.stdout)?.get(p.relPath) ?? [];
      const hits = filterOxlintDiagsForProbe(allDiags, p.expectedCode);
      recordResult(
        bucket,
        p.caseId,
        p.subId,
        hits.length > 0,
        hits.length > 0
          ? summarizeOutput(hits.map((d) => d.msg).join(" | "))
          : p.expectedCode && allDiags.length > 0
            ? `expected ${JSON.stringify(p.expectedCode)}, got: ${summarizeOutput(allDiags.map((d) => d.msg).join(" | "))}`
            : "oxlint=0 for probe file",
        p.wave ?? null,
      );
    });
  }

  const p1cFallbacks = [];
  await withSandboxMutationsAsync(
    sandboxDir,
    hygieneBatch.map((p) => ({ kind: "write", relPath: p.relPath, content: p.content })),
    async () => {
      const res = checkTestHygiene({ rootDir: sandboxDir });
      const lines = res.violations;
      for (const p of hygieneBatch) {
        const hit = lines.find((line) => line.includes(p.relPath));
        if (!res.ok && hit) {
          recordResult(bucket, p.caseId, p.subId, true, summarizeOutput(hit));
        } else {
          p1cFallbacks.push(p);
        }
      }
    },
  );
  for (const p of p1cFallbacks) {
    withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () => {
      const single = checkTestHygiene({ rootDir: sandboxDir });
      const hit = single.violations.find((line) => line.includes(p.relPath));
      recordResult(
        bucket,
        p.caseId,
        p.subId,
        !single.ok && Boolean(hit),
        hit ? summarizeOutput(hit) : "test-hygiene=0 for probe file",
      );
    });
  }
}

async function runBatchedTscGroup(sandboxDir, tsconfigRel, probes, threadCap, bucket, mutsOverride = null) {
  const muts = mutsOverride ?? probes.map((p) => ({ kind: "write", relPath: p.relPath, content: p.content }));
  const matchesTscProbe = (line, p) => {
    if (p.matchToken) {
      return p.relPath ? line.includes(p.relPath) && line.includes(p.matchToken) : line.includes(p.matchToken);
    }
    return Boolean(p.relPath && line.includes(p.relPath));
  };
  const fallbacks = [];
  await withSandboxMutationsAsync(sandboxDir, muts, async () => {
    const res = await runTscAsync(sandboxDir, tsconfigRel, { threadCap, pretty: false });
    const errLines = extractTscErrorsByToken(res.output);
    for (const p of probes) {
      const hits = errLines.filter((line) => matchesTscProbe(line, p));
      if (hits.length > 0) {
        recordResult(bucket, p.caseId, p.subId, true, summarizeOutput(hits.join(" | ")));
      } else {
        fallbacks.push(p);
      }
    }
  });
  // Run fallbacks on clean restored sandbox and require probe-specific diagnostics so unrelated repo errors never mask a leak
  for (const p of fallbacks) {
    const singleMut = p.search
      ? { kind: "replace", relPath: p.relPath, search: p.search, replace: p.replace }
      : { kind: "write", relPath: p.relPath, content: p.content };
    withSandboxMutations(sandboxDir, [singleMut], () => {
      const single = runTsc(sandboxDir, tsconfigRel, { threadCap, pretty: false });
      const singleHits = extractTscErrorsByToken(single.output).filter((line) => matchesTscProbe(line, p));
      recordResult(
        bucket,
        p.caseId,
        p.subId,
        singleHits.length > 0,
        singleHits.length > 0 ? summarizeOutput(singleHits.join(" | ")) : `${tsconfigRel} tsc=0 for ${p.relPath}`,
      );
    });
  }
}

async function runPhaseP2(sandboxDir, threadCap, legacyProbes, rtProbes, w4Probes, bucket) {
  const rootWrites = [...legacyProbes.rootTscWrites, ...rtProbes.rootTscWrites];
  // tsc ellipsizes wide object literals (`... 7 more ...`), so B14::rename_weaver_dashboard_field
  // reports `Property 'user' is missing` in the indented TS2322 continuation instead of `__brokenUserField`.
  const b14Probes = legacyProbes.b14Replaces.map((p) =>
    p.caseId === "B14" && p.subId === "rename_weaver_dashboard_field" && p.matchToken === "__brokenUserField"
      ? { ...p, matchToken: "Property 'user' is missing" }
      : p,
  );
  const rootReplaces = [...b14Probes, ...w4Probes.rootTscReplaces];
  const rootAll = [...rootWrites, ...rootReplaces];
  const rootMuts = [
    ...rootWrites.map((p) => ({ kind: "write", relPath: p.relPath, content: p.content })),
    ...rootReplaces.map((p) => ({ kind: "replace", relPath: p.relPath, search: p.search, replace: p.replace })),
  ];
  await runBatchedTscGroup(sandboxDir, "tsconfig.json", rootAll, threadCap, bucket, rootMuts);
}

async function runPhaseP2Clients(sandboxDir, threadCap, legacyProbes, rtProbes, w4Probes, bucket) {
  const adminAll = [...legacyProbes.adminTsc, ...rtProbes.adminTsc, ...w4Probes.adminTsc];
  await runBatchedTscGroup(sandboxDir, "packages/admin/tsconfig.json", adminAll, threadCap, bucket);
  await runBatchedTscGroup(sandboxDir, "packages/mp-buyer/tsconfig.json", legacyProbes.mpBuyerTsc, threadCap, bucket);
  await runBatchedTscGroup(sandboxDir, "packages/mp-weaver/tsconfig.json", legacyProbes.mpWeaverTsc, threadCap, bucket);
}

async function runPhaseP3(sandboxDir, threadCap, legacyProbes, rtProbes, bucket) {
  // P3a: workstation tsc (B16 + B28)
  const wsAll = [...legacyProbes.workstationTsc, ...rtProbes.workstationTsc];
  await runBatchedTscGroup(sandboxDir, "packages/workstation/tsconfig.json", wsAll, threadCap, bucket);

  // P3b: in-page tsc (B26 RT-09)
  await runBatchedTscGroup(sandboxDir, "packages/workstation/tsconfig.inpage.json", rtProbes.inpageTsc, threadCap, bucket);
}

async function runPhaseP3Guards(sandboxDir, threadCap, legacyProbes, bucket) {
  // P3c: B08 business_clock_guard.test.ts batched with per-file attribution + clean isolated fallback
  const b08Fallbacks = [];
  await withSandboxMutationsAsync(
    sandboxDir,
    legacyProbes.b08Clock.map((p) => ({ kind: "write", relPath: p.relPath, content: p.content })),
    async () => {
      const res = await runNodeAsync(sandboxDir, ["--test", "packages/shared/src/__tests__/business_clock_guard.test.ts"], { threadCap });
      const lines = res.output.split(/\r?\n/);
      for (const p of legacyProbes.b08Clock) {
        const hit = lines.find((line) => line.includes(p.relPath));
        if (res.status !== 0 && hit) {
          recordResult(bucket, p.caseId, p.subId, true, summarizeOutput(hit));
        } else {
          b08Fallbacks.push(p);
        }
      }
    },
  );
  for (const p of b08Fallbacks) {
    withSandboxMutations(sandboxDir, [{ kind: "write", relPath: p.relPath, content: p.content }], () => {
      const single = runNode(sandboxDir, ["--test", "packages/shared/src/__tests__/business_clock_guard.test.ts"], { threadCap });
      const hit = single.output.split(/\r?\n/).find((line) => line.includes(p.relPath));
      recordResult(
        bucket,
        p.caseId,
        p.subId,
        single.status !== 0 && Boolean(hit),
        hit ? summarizeOutput(hit) : "business_clock_guard.test.ts passed for probe file",
      );
    });
  }

  // P3d: B09 R17 MP forbidden scanner
  await withSandboxMutationsAsync(
    sandboxDir,
    [
      {
        kind: "append",
        relPath: "packages/mp-weaver/pages/workbench/index.ts",
        content: '\nexport const __b09Probe = "https://example.com"; wx.getLocation({ type: "wgs84" });\n',
      },
    ],
    async () => {
      const res = await runNodeAsync(
        sandboxDir,
        ["--test", "--test-name-pattern=R17", "packages/admin/src/__tests__/adminAndClients.test.ts"],
        { threadCap },
      );
      const blocked = res.status !== 0 && res.output.includes("wx.getLocation");
      recordResult(
        bucket,
        "B09",
        "url_blinds_line_comment_strip",
        blocked,
        blocked ? summarizeOutput(res.output) : "R17 guard missed wx.getLocation",
      );
    },
  );
  await withSandboxMutationsAsync(
    sandboxDir,
    [
      {
        kind: "append",
        relPath: "packages/mp-weaver/pages/workbench/index.ts",
        content: '\nexport const __b09Contradiction = "未绑卡时将直接打款到银行卡";\n',
      },
    ],
    async () => {
      const res = await runNodeAsync(
        sandboxDir,
        ["--test", "--test-name-pattern=R17", "packages/admin/src/__tests__/adminAndClients.test.ts"],
        { threadCap },
      );
      const blocked = res.status !== 0 && res.output.includes("UNBOUND_CARD_DIRECT_PAYOUT");
      recordResult(
        bucket,
        "B09",
        "mp_weaver_unbound_card_contradiction",
        blocked,
        blocked ? summarizeOutput(res.output) : "R17 guard missed UNBOUND_CARD_DIRECT_PAYOUT",
      );
    },
  );

  // P3e: B26 RT-10 architecture-guards.test.ts (batched EgoBrowserTransport + BrowserSession with per-test attribution + clean isolated fallback)
  const b26ArchMuts = [
    {
      kind: "replace",
      relPath: "packages/workstation/src/ego/egoTypes.ts",
      search: "export interface EgoBrowserTransport {",
      replace: "export interface EgoBrowserTransport {\n  smuggledGenericWrite?<T>(url: string): Promise<T>;",
    },
    {
      kind: "write",
      relPath: "packages/workstation/src/writers/__b26_rogue_session.ts",
      content: 'import { BrowserSession } from "../browserSession.ts";\nexport const mk = () => Reflect.construct(BrowserSession, []);\n',
    },
  ];
  const b26Specs = [
    ["rt10_generic_transport_method_guard", "EgoBrowserTransport", b26ArchMuts[0], "EgoBrowserTransport guard passed despite generic method"],
    ["rt10_browser_session_alias_guard", "BrowserSession", b26ArchMuts[1], "BrowserSession guard passed despite Reflect.construct"],
  ];
  const b26Fallbacks = [];
  await withSandboxMutationsAsync(sandboxDir, b26ArchMuts, async () => {
    const res = await runNodeAsync(
      sandboxDir,
      ["--test", "--test-name-pattern=EgoBrowserTransport|BrowserSession", "packages/workstation/src/__tests__/architecture-guards.test.ts"],
      { threadCap },
    );
    const lines = res.output.split(/\r?\n/);
    for (const spec of b26Specs) {
      const [subId, pattern] = spec;
      const hit = lines.find((line) => /^(?:\s*✖\s+|not ok\s+\d+\s+-\s+)/.test(line) && line.includes(pattern));
      if (res.status !== 0 && hit) {
        recordResult(bucket, "B26", subId, true, summarizeOutput(hit));
      } else {
        b26Fallbacks.push(spec);
      }
    }
  });
  for (const [subId, pattern, mut, failMsg] of b26Fallbacks) {
    withSandboxMutations(sandboxDir, [mut], () => {
      const single = runNode(
        sandboxDir,
        ["--test", `--test-name-pattern=${pattern}`, "packages/workstation/src/__tests__/architecture-guards.test.ts"],
        { threadCap },
      );
      recordResult(bucket, "B26", subId, single.status !== 0, single.status !== 0 ? summarizeOutput(single.output) : failMsg);
    });
  }

  const b31Muts = B31_ARCH_GUARD_SPECS.map(([, , mut]) => mut);
  const b31Fallbacks = [];
  await withSandboxMutationsAsync(sandboxDir, b31Muts, async () => {
    const res = await runNodeAsync(
      sandboxDir,
      ["--test", "--test-name-pattern=EgoBrowserTransport|BrowserSession", "packages/workstation/src/__tests__/architecture-guards.test.ts"],
      { threadCap },
    );
    const lines = res.output.split(/\r?\n/);
    for (const spec of B31_ARCH_GUARD_SPECS) {
      const [subId, pattern] = spec;
      const hit = lines.find((line) => /^(?:\s*✖\s+|not ok\s+\d+\s+-\s+)/.test(line) && line.includes(pattern));
      if (res.status !== 0 && hit) {
        recordResult(bucket, "B31", subId, true, summarizeOutput(hit));
      } else {
        b31Fallbacks.push(spec);
      }
    }
  });
  for (const [subId, pattern, mut, failMsg] of b31Fallbacks) {
    withSandboxMutations(sandboxDir, [mut], () => {
      const single = runNode(
        sandboxDir,
        ["--test", `--test-name-pattern=${pattern}`, "packages/workstation/src/__tests__/architecture-guards.test.ts"],
        { threadCap },
      );
      recordResult(bucket, "B31", subId, single.status !== 0, single.status !== 0 ? summarizeOutput(single.output) : failMsg);
    });
  }

  for (const r of runB39SemanticAndHtmlProbes(sandboxDir)) {
    recordResult(bucket, "B39", r.id, r.blocked, r.detail, "P0");
  }
}

const EXPECTED_RUNTIME_KEYS = Object.freeze([
  "B10::runtime_state_table_put_remove",
  "B11::runtime_widened_unindexed_filter",
  "B13::runtime_ledger_audit_immutability",
  "B17::law3_detects_orphan_orderPackage",
  "B17::inMemoryDb_blocks_orphan_on_write",
  "B20::rt01_inMemoryDb_live_ref_mutation",
  "B20::rt02_runtime_atomicTransitionStateDoc_cap",
  "B20::rt14_parseEntityId_unsafe",
  "B23::rt05_runtime_forged_tsa",
  "B24::rt06_missing_required_and_null",
  "B24::rt06_depth18_proto_rejected",
  "B24::rt06_non_plain_date_and_nan",
  "B24::rt06_proto_inherited_keys",
  "B25::rt07_world_dup_active_orderId",
  "B25::rt07_world_dup_weaver_account",
  "B25::rt07_world_unbound_dup_bagQrCode",
  "B25::rt07_world_nan_yarnPool_skipReplay",
  "B25::rt07_wxCloud_insert_pkg_ship_parity",
  "B26::rt09_evalInPage_rejects_string",
  "B26::rt10_split_owner_rogue_token",
  "B28::b41_router_authLevel_precheck",
  ...W4_RUNTIME_KEYS,
  ...P0_RUNTIME_KEYS,
]);

async function runPhaseP3Runtime(sandboxDir, threadCap, bucket) {
  const script = buildCombinedRuntimeScript(null);
  const rtRes = await runNodeAsync(sandboxDir, ["--input-type=module", "-e", script], { threadCap });
  const parsed = parseRuntimeBatchOutput(rtRes.output);
  for (const key of EXPECTED_RUNTIME_KEYS) {
    const [caseId, subId] = key.split("::");
    const entry = parsed?.[key];
    if (entry) {
      recordResult(bucket, caseId, subId, Boolean(entry.blocked), String(entry.detail ?? ""));
    } else {
      recordResult(bucket, caseId, subId, false, `combined runtime probe missing result: ${summarizeOutput(rtRes.output)}`);
    }
  }
}

function formatInProcessDriftReport(report) {
  return { status: report.ok ? 0 : 1, output: collectDriftErrors(report).join("\n") };
}

const IN_PROCESS_FORMAL_EVALUATORS = Object.freeze({
  dispatch: evaluateFormalDrift,
  "order-split": evaluateOrderSplitStockDrift,
  "payout-settlement": evaluatePayoutSettlementDrift,
  "cron-lease-watchdog": evaluateCronLeaseWatchdogDrift,
  "webhook-out-of-order": evaluateWebhookOutOfOrderDrift,
  "blind-qc-sla": evaluateBlindQcSlaDrift,
});

async function runPhaseP4(sandboxDir, threadCap, legacyProbes, rtProbes, w4Probes, p0Probes, bucket) {
  const allDrifts = [
    ...legacyProbes.formalDrift,
    ...rtProbes.formalDrift,
    ...w4Probes.formalDrift,
    ...p0Probes.formalDrift,
  ];
  for (const d of allDrifts) {
    await withSandboxMutationsAsync(sandboxDir, d.mutations, async () => {
      const touchesTla = d.mutations.some((m) => String(m.relPath ?? "").endsWith(".tla"));
      let res;
      if (touchesTla || !IN_PROCESS_FORMAL_EVALUATORS[d.which]) {
        res = await runFormalDriftScriptAsync(sandboxDir, d.which, threadCap);
      } else {
        res = formatInProcessDriftReport(
          IN_PROCESS_FORMAL_EVALUATORS[d.which]({ rootDir: sandboxDir, skipSany: true }),
        );
      }
      const blocked = d.expectExitZero
        ? res.status === 0
        : res.status !== 0 && matchesExpectedToken(res.output, d.expectedToken);
      recordResult(
        bucket,
        d.caseId,
        d.subId,
        blocked,
        blocked
          ? summarizeOutput(res.output || "check-dispatch-reship=0 (no false drift)")
          : `${d.leakMsg} (expectedToken=${JSON.stringify(d.expectedToken)}): ${summarizeOutput(res.output)}`,
      );
    });
  }
  for (const r of runContractCompatSubVectors(sandboxDir)) {
    recordResult(bucket, "B38", r.id, r.blocked, r.detail, "P0");
  }
  await withSandboxMutationsAsync(sandboxDir, [{ kind: "remove", relPath: ".tools/formal" }], async () => {
    const res = await runNodeAsync(
      sandboxDir,
      ["--test", "packages/cloud/src/__tests__/formal_order_split_stock.test.ts"],
      { threadCap },
    );
    const blocked = res.status !== 0 && matchesExpectedToken(res.output, MISSING_FORMAL_TOOLS_TOKENS);
    recordResult(
      bucket,
      "B18",
      "missing_formal_tools_fails_closed",
      blocked,
      blocked
        ? summarizeOutput(res.output)
        : `formal_order_split_stock.test.ts missing expectedToken=${JSON.stringify(MISSING_FORMAL_TOOLS_TOKENS)}: ${summarizeOutput(res.output)}`,
    );
  });
}

async function runFullBatchedC2D(rootDir, baseCommit, allCases) {
  const cpuCount = os.cpus().length;
  const workers = Math.min(4, Math.max(1, cpuCount));
  const threadCap = Math.max(1, Math.floor(cpuCount / workers));
  const legacyProbes = buildLegacyProbes();
  const rtProbes = buildRtProbes();
  const w4Probes = buildW4Probes();
  const p0Probes = buildP0Probes();
  const bucket = new Map();
  const phaseDurations = {};

  const phases = [
    { name: "P2", fn: (sb) => runPhaseP2(sb, threadCap, legacyProbes, rtProbes, w4Probes, bucket) },
    { name: "P4", fn: (sb) => runPhaseP4(sb, threadCap, legacyProbes, rtProbes, w4Probes, p0Probes, bucket) },
    { name: "P3_runtime", fn: (sb) => runPhaseP3Runtime(sb, threadCap, bucket) },
    { name: "P3_guards", fn: (sb) => runPhaseP3Guards(sb, threadCap, legacyProbes, bucket) },
    { name: "P3", fn: (sb) => runPhaseP3(sb, threadCap, legacyProbes, rtProbes, bucket) },
    { name: "P2_clients", fn: (sb) => runPhaseP2Clients(sb, threadCap, legacyProbes, rtProbes, w4Probes, bucket) },
    { name: "P1", fn: (sb) => runPhaseP1(sb, threadCap, legacyProbes, rtProbes, w4Probes, bucket) },
  ];

  const sandboxes = [];
  const runWorker = async (queue) => {
    const sb = createSandbox(rootDir);
    sandboxes.push(sb);
    while (queue.length > 0) {
      const phase = queue.shift();
      const t0 = Date.now();
      await phase.fn(sb);
      phaseDurations[phase.name] = Date.now() - t0;
    }
  };

  const queue = [...phases];
  const workerCount = Math.min(workers, phases.length);
  try {
    await Promise.all(Array.from({ length: workerCount }, () => runWorker(queue)));
  } finally {
    for (const sb of sandboxes) {
      fs.rmSync(sb, { recursive: true, force: true });
    }
  }

  const casePhaseMap = {
    B01: "P1", B02: "P1", B03: "P1", B04: "P1", B05: "P1", B06: "P1", B07: "P1", B22: "P1", B23: "P1", B27: "P1", B32: "P1", B33: "P1",
    B10: "P2", B11: "P2", B14: "P2", B20: "P2", B28: "P2", B30: "P2",
    B12: "P2_clients", B15: "P2_clients",
    B16: "P3", B26: "P3",
    B08: "P3_guards", B09: "P3_guards", B31: "P3_guards", B39: "P3_guards",
    B13: "P3_runtime", B17: "P3_runtime", B24: "P3_runtime", B25: "P3_runtime", B29: "P3_runtime", B35: "P3_runtime", B37: "P3_runtime",
    B18: "P4", B19: "P4", B21: "P4", B34: "P4", B36: "P4", B38: "P4",
  };
  const results = allCases.map((c) => {
    const subMap = bucket.get(c.id) ?? new Map();
    const subVectors = [...subMap.values()];
    const allBlocked = subVectors.length > 0 && subVectors.every((v) => v.status === "PASS");
    return {
      id: c.id,
      wave: c.wave,
      title: c.title,
      status: allBlocked ? "PASS" : "RED",
      durationMs: phaseDurations[casePhaseMap[c.id] ?? "P1"] ?? 0,
      subVectors,
      detail: allBlocked
        ? `all ${subVectors.length} sub-vectors intercepted`
        : subVectors.length === 0
          ? "no sub-vectors recorded"
          : `leaked sub-vectors: ${subVectors.filter((v) => v.status === "RED").map((v) => v.id).join(", ")}`,
    };
  });

  const passed = results.filter((r) => r.status === "PASS").length;
  return {
    baseCommit,
    waveFilter: null,
    workers: workerCount,
    threadCap,
    phaseDurations,
    total: results.length,
    passed,
    failed: results.length - passed,
    cases: results,
  };
}

function collectRegisteredSubVectors(waveFilter = null) {
  const legacyProbes = buildLegacyProbes();
  const rtProbes = buildRtProbes();
  const w4Probes = buildW4Probes();
  const p0Probes = buildP0Probes();
  const bucket = new Map();
  const addSub = (caseId, subId, subWave = null) => {
    if (waveFilter && subWave && subWave !== waveFilter) return;
    if (!bucket.has(caseId)) bucket.set(caseId, new Map());
    if (!bucket.get(caseId).has(subId)) {
      bucket.get(caseId).set(subId, { id: subId, wave: subWave, status: "REGISTERED" });
    }
  };
  const probeGroups = [
    ...legacyProbes.ratchet,
    ...rtProbes.ratchet,
    ...w4Probes.ratchet,
    ...rtProbes.ratchetIsolated,
    ...w4Probes.ratchetIsolated,
    ...legacyProbes.oxlint,
    ...rtProbes.oxlint,
    ...w4Probes.oxlint,
    ...rtProbes.testHygiene,
    ...w4Probes.testHygiene,
    ...legacyProbes.rootTscWrites,
    ...rtProbes.rootTscWrites,
    ...legacyProbes.b14Replaces,
    ...w4Probes.rootTscReplaces,
    ...legacyProbes.adminTsc,
    ...rtProbes.adminTsc,
    ...w4Probes.adminTsc,
    ...legacyProbes.mpBuyerTsc,
    ...legacyProbes.mpWeaverTsc,
    ...legacyProbes.workstationTsc,
    ...rtProbes.workstationTsc,
    ...rtProbes.inpageTsc,
    ...legacyProbes.b08Clock,
    ...legacyProbes.formalDrift,
    ...rtProbes.formalDrift,
    ...w4Probes.formalDrift,
    ...p0Probes.formalDrift,
  ];
  for (const p of probeGroups) {
    addSub(p.caseId, p.subId, p.wave ?? null);
  }
  addSub("B09", "url_blinds_line_comment_strip");
  addSub("B09", "mp_weaver_unbound_card_contradiction");
  addSub("B26", "rt10_generic_transport_method_guard");
  addSub("B26", "rt10_browser_session_alias_guard");
  for (const [subId] of B31_ARCH_GUARD_SPECS) {
    addSub("B31", subId);
  }
  for (const key of EXPECTED_RUNTIME_KEYS) {
    const [caseId, subId] = key.split("::");
    addSub(caseId, subId);
  }
  addSub("B18", "missing_formal_tools_fails_closed");
  addSub("B38", "live_head_compat", "P0");
  for (const p of CONTRACT_COMPAT_BYPASS_PROBES) {
    addSub("B38", p.id, "P0");
  }
  addSub("B38", "deprecated_input_field_allowed", "P0");
  for (const p of [...B39_TS7_PROBES, ...B39_ADMIN_HTML_PROBES]) {
    addSub("B39", p.subId, "P0");
  }
  return bucket;
}

export function listBypassRangeCases(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const { caseFilter = null, waveFilter = null } = opts;
  const allCases = buildAllCases(waveFilter);
  const cases = allCases.filter((c) => {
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
  const bucket = collectRegisteredSubVectors(waveFilter);
  const results = cases.map((c) => {
    const subVectors = [...(bucket.get(c.id)?.values() ?? [])];
    return {
      id: c.id,
      wave: waveFilter && c.matchWaves?.has(waveFilter) ? waveFilter : c.wave,
      title: c.title,
      status: subVectors.length > 0 ? "REGISTERED" : "EMPTY",
      subVectors,
      detail: `${subVectors.length} registered sub-vectors`,
    };
  });
  return {
    mode: "list-cases",
    baseCommit,
    waveFilter,
    total: results.length,
    cases: results,
  };
}

export async function runBypassRange(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const { caseFilter = null, waveFilter = null } = opts;
  const allCases = buildAllCases(waveFilter);
  const cases = allCases.filter((c) => {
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

  if (!caseFilter && !waveFilter) {
    return runFullBatchedC2D(rootDir, baseCommit, cases);
  }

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
  return {
    baseCommit,
    waveFilter,
    total: results.length,
    passed,
    failed: results.length - passed,
    cases: results,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.listCases) {
    const report = listBypassRangeCases({
      rootDir: ROOT,
      caseFilter: opts.caseFilter,
      waveFilter: opts.waveFilter,
    });
    if (opts.asJson) {
      const payload = `${JSON.stringify(report, null, 2)}\n`;
      await new Promise((resolve, reject) => {
        process.stdout.write(payload, (err) => (err ? reject(err) : resolve()));
      });
    } else {
      console.log(
        `[bypass-range] list-cases base=${report.baseCommit}${report.waveFilter ? ` wave=${report.waveFilter}` : ""} -> ${report.total} registered cases`,
      );
      for (const c of report.cases) {
        console.log(`  [${c.status}] ${c.id} (${c.wave}) ${c.title} — ${c.detail}`);
      }
    }
    const allPopulated = report.cases.length > 0 && report.cases.every((c) => c.subVectors.length > 0);
    process.exit(allPopulated ? 0 : 1);
  }

  const report = await runBypassRange({
    rootDir: ROOT,
    caseFilter: opts.caseFilter,
    waveFilter: opts.waveFilter,
  });

  if (opts.asJson) {
    const payload = `${JSON.stringify(report, null, 2)}\n`;
    await new Promise((resolve, reject) => {
      process.stdout.write(payload, (err) => (err ? reject(err) : resolve()));
    });
  } else {
    const modeNote = report.workers ? ` [C2-D w=${report.workers} cap=${report.threadCap}]` : "";
    console.log(
      `[bypass-range] base=${report.baseCommit}${report.waveFilter ? ` wave=${report.waveFilter}` : ""}${modeNote} -> ${report.passed}/${report.total} PASS, ${report.failed} RED`,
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

if (isMainModule(import.meta.url)) {
  await main();
}
