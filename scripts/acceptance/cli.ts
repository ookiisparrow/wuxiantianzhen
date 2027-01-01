#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import {
  evaluateAllScenarios,
  recordRunFromDirectory,
  verifyCommittedReceipts,
} from "./receipt.ts";
import { isScenarioId } from "./registry.ts";
import type { FailureClass, ScenarioEvaluation, WatchedTreeState } from "./types.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const VALID_FAILURE_CLASSES = new Set<FailureClass>(["env_blocked", "harness_bug", "product_bug", "rule_pending"]);

function pad(text: string, width: number): string {
  return text.length >= width ? text : `${text}${" ".repeat(width - text.length)}`;
}

function formatStatusReport(params: {
  liveState: WatchedTreeState;
  scenarios: ScenarioEvaluation[];
  nextAction: { scenarioId: string; reason: string; command: string };
}): string {
  const { liveState, scenarios, nextAction } = params;
  const lines: string[] = [
    `[acceptance] HEAD=${liveState.shortCommit}  watchedTree=${liveState.watchedTreeHash.slice(0, 8)}  validators=${liveState.validatorDigest.slice(0, 8)}  watchedWorktree=${liveState.watchedWorktreeClean ? "clean" : `dirty(${liveState.dirtyRuntimeFiles.length})`}`,
    "",
    `${pad("SCENARIO", 22)} ${pad("STATUS", 11)} ${pad("SOURCE", 10)} ${pad("HEAD", 8)} DETAIL`,
  ];
  for (const s of scenarios) {
    lines.push(
      `${pad(s.scenarioId, 22)} ${pad(s.status, 11)} ${pad(s.source, 10)} ${pad(s.receiptCommit ?? "-", 8)} ${s.detail}`,
    );
  }
  lines.push(
    "",
    "NEXT ACTION:",
    `  [${nextAction.scenarioId}] ${nextAction.reason}`,
    `  ${nextAction.command}`,
  );
  return lines.join("\n");
}

async function runStatus(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      json: { type: "boolean", default: false },
      scenario: { type: "string" },
      "fail-if-stale": { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  const result = evaluateAllScenarios(REPO_ROOT);
  let filtered = result.scenarios;
  let nextAction = result.nextAction;
  if (parsed.values.scenario) {
    const sc = parsed.values.scenario;
    if (!isScenarioId(sc)) throw new Error(`Unknown --scenario "${sc}"`);
    filtered = result.scenarios.filter((s) => s.scenarioId === sc);
    const only = filtered[0];
    if (only) {
      nextAction = { scenarioId: only.scenarioId, reason: only.detail, command: only.nextCommand };
    }
  }

  if (parsed.values.json) {
    console.log(JSON.stringify({ liveState: result.liveState, scenarios: filtered, nextAction }, null, 2));
  } else {
    console.log(formatStatusReport({ liveState: result.liveState, scenarios: filtered, nextAction }));
  }

  if (parsed.values["fail-if-stale"]) {
    const bad = filtered.filter((s) => s.status === "stale" || s.status === "blocked");
    if (bad.length > 0) {
      console.error(`[acceptance] fail-if-stale triggered by: ${bad.map((s) => `${s.scenarioId}(${s.status})`).join(", ")}`);
      process.exitCode = 1;
    }
  }
}

async function runRecord(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      scenario: { type: "string" },
      "run-dir": { type: "string" },
      commit: { type: "boolean", default: false },
      "failure-class": { type: "string" },
      issue: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });

  const scenarioRaw = parsed.values.scenario ?? "";
  if (!isScenarioId(scenarioRaw)) throw new Error(`Invalid or missing --scenario "${scenarioRaw}"`);
  const runDirRaw = parsed.values["run-dir"] ?? "";
  if (!runDirRaw) throw new Error("Missing required --run-dir <path>");
  const runDir = path.isAbsolute(runDirRaw) ? runDirRaw : path.resolve(REPO_ROOT, runDirRaw);

  let failureClassOverride: FailureClass | undefined;
  if (parsed.values["failure-class"]) {
    const fc = parsed.values["failure-class"] as FailureClass;
    if (!VALID_FAILURE_CLASSES.has(fc)) throw new Error(`Invalid --failure-class "${String(fc)}"`);
    failureClassOverride = fc;
  }

  const out = await recordRunFromDirectory({
    repoRoot: REPO_ROOT,
    scenarioId: scenarioRaw,
    runDir,
    commitMilestone: Boolean(parsed.values.commit),
    failureClassOverride,
    issueRef: parsed.values.issue ?? null,
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        scenarioId: out.receipt.scenarioId,
        outcome: out.receipt.outcome,
        receiptKind: out.receipt.receiptKind,
        shortCommit: out.receipt.shortCommit,
        watchedTreeHash: out.receipt.watchedTreeHash,
        validatorDigest: out.receipt.validatorDigest,
        receiptDigest: out.receipt.receiptDigest,
        checksPassed: out.receipt.validatorProof.checksPassed,
        localPath: path.relative(REPO_ROOT, out.localPath),
        milestonePath: out.milestonePath ? path.relative(REPO_ROOT, out.milestonePath) : null,
      },
      null,
      2,
    ),
  );
}

function runVerifyReceipts(args: string[]): void {
  parseArgs({ args, options: {}, strict: true, allowPositionals: false });
  const res = verifyCommittedReceipts(REPO_ROOT);
  console.log(
    JSON.stringify(
      {
        ok: true,
        checked: res.checked,
        receipts: res.receipts.map((r) => ({
          scenarioId: r.scenarioId,
          shortCommit: r.shortCommit,
          runId: r.runId,
          receiptDigest: r.receiptDigest,
        })),
      },
      null,
      2,
    ),
  );
}

async function runReplayCounterexamples(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      "run-dir": { type: "string" },
      out: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  const ce = await import("./counterexamples.ts");
  const runDirArg = parsed.values["run-dir"];
  const fixture = runDirArg
    ? ce.loadRunDirAcceptanceFixture(path.isAbsolute(runDirArg) ? runDirArg : path.resolve(REPO_ROOT, runDirArg))
    : ce.buildSyntheticAcceptanceFixture();
  const report = ce.runAllCounterexampleProbes(fixture);
  if (parsed.values.out) {
    const outPath = path.isAbsolute(parsed.values.out) ? parsed.values.out : path.resolve(REPO_ROOT, parsed.values.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

async function runScenario(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      scenario: { type: "string" },
      "run-id": { type: "string" },
      "out-dir": { type: "string" },
      "skip-counterexamples": { type: "boolean", default: false },
      "no-record": { type: "boolean", default: false },
      "commit-receipt": { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  const scenarioRaw = parsed.values.scenario ?? "";
  if (!isScenarioId(scenarioRaw)) throw new Error(`Invalid or missing --scenario "${scenarioRaw}"`);
  const runId = parsed.values["run-id"]?.trim() || `${scenarioRaw.toLowerCase()}-${Date.now()}`;
  const outDirRaw = parsed.values["out-dir"]?.trim();
  const outDir = outDirRaw
    ? path.isAbsolute(outDirRaw)
      ? outDirRaw
      : path.resolve(REPO_ROOT, outDirRaw)
    : path.join(REPO_ROOT, ".verify-artifacts", runId);

  if (scenarioRaw === "P0-single-order") {
    const mod = await import("./singleOrderRunner.ts");
    await mod.runSingleOrderAcceptance({
      runId,
      outDir,
      skipCounterexamples: Boolean(parsed.values["skip-counterexamples"]),
      recordReceipt: !parsed.values["no-record"],
      commitReceipt: Boolean(parsed.values["commit-receipt"]),
    });
    return;
  }
  if (scenarioRaw === "P1-01-reassign") {
    const mod = await import("./p1ReassignRunner.ts");
    await mod.runP1ReassignAcceptance({
      runId,
      outDir,
      recordReceipt: !parsed.values["no-record"],
      commitReceipt: Boolean(parsed.values["commit-receipt"]),
    });
    return;
  }
  if (scenarioRaw === "P1-02-rework") {
    const mod = await import("./p1ReworkRunner.ts");
    await mod.runP1ReworkAcceptance({
      runId,
      outDir,
      recordReceipt: !parsed.values["no-record"],
      commitReceipt: Boolean(parsed.values["commit-receipt"]),
    });
    return;
  }
  if (scenarioRaw === "P1-03-cancel-restock") {
    const mod = await import("./p1CancelRestockRunner.ts");
    await mod.runP1CancelRestockAcceptance({
      runId,
      outDir,
      recordReceipt: !parsed.values["no-record"],
      commitReceipt: Boolean(parsed.values["commit-receipt"]),
    });
    return;
  }
  if (scenarioRaw === "P1-04-return-resale") {
    const mod = await import("./p1ReturnResaleRunner.ts");
    await mod.runP1ReturnResaleAcceptance({
      runId,
      outDir,
      recordReceipt: !parsed.values["no-record"],
      commitReceipt: Boolean(parsed.values["commit-receipt"]),
    });
    return;
  }
  if (scenarioRaw === "P1-05-yarn-claim") {
    const mod = await import("./p1YarnClaimRunner.ts");
    await mod.runP1YarnClaimAcceptance({
      runId,
      outDir,
      recordReceipt: !parsed.values["no-record"],
      commitReceipt: Boolean(parsed.values["commit-receipt"]),
    });
    return;
  }
  if (scenarioRaw === "P2-stability-soak") {
    const mod = await import("./p2StabilitySoakRunner.ts");
    await mod.runP2StabilitySoakAcceptance({
      runId,
      outDir,
      recordReceipt: !parsed.values["no-record"],
      commitReceipt: Boolean(parsed.values["commit-receipt"]),
    });
    return;
  }
  throw new Error(`No dedicated runner implemented yet for scenario "${scenarioRaw}"`);
}

async function main(): Promise<void> {
  const [subcommand, ...rest] = process.argv.slice(2);
  switch (subcommand) {
    case "status":
      await runStatus(rest);
      return;
    case "run":
      await runScenario(rest);
      return;
    case "record-run":
      await runRecord(rest);
      return;
    case "verify-receipts":
      runVerifyReceipts(rest);
      return;
    case "replay-counterexamples":
      await runReplayCounterexamples(rest);
      return;
    default:
      console.error("Usage: cli.ts <status|run|record-run|verify-receipts|replay-counterexamples> [options]");
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[acceptance:cli] FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
