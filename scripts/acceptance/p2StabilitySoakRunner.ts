import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { REPO_ROOT } from "../sim/_lib/cloudSim.ts";
import {
  P2_FORMAL_MODELS,
  P2_FUZZ_SUITES,
  computePersistedLedgerAndDomainAudit,
  parseNodeTapSummary,
} from "./p2StabilitySoakValidators.ts";
import { runP2WalCrashAndConcurrencyStage } from "./p2WalCrashStage.ts";
import { recordRunFromDirectory } from "./receipt.ts";
import { sha256Hex, writeRedactedJson } from "./redaction.ts";
import { getFreePort } from "./runtimeAndDrivers.ts";
import { computeWatchedTreeState } from "./treeHash.ts";
import { isRecord, type StepRecord } from "./types.ts";

export interface P2StabilitySoakRunOptions {
  runId: string;
  outDir: string;
  recordReceipt: boolean;
  commitReceipt: boolean;
}

function runSubprocess(cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function extractTrailingJsonObject(text: string): Record<string, unknown> {
  const idx = text.lastIndexOf("\n{\n  \"ok\":");
  const start = idx >= 0 ? idx + 1 : text.lastIndexOf("{\"ok\":");
  assert(start >= 0, `Could not locate trailing JSON object in stdout (len=${text.length})`);
  const parsed = JSON.parse(text.slice(start)) as unknown;
  assert(isRecord(parsed), "Expected JSON object in subprocess stdout");
  return parsed;
}

export async function runP2StabilitySoakAcceptance(opts: P2StabilitySoakRunOptions): Promise<void> {
  const { runId, outDir, recordReceipt, commitReceipt } = opts;
  fs.mkdirSync(outDir, { recursive: true });
  const t0 = performance.now();
  const liveTree = computeWatchedTreeState(REPO_ROOT);
  const stepRecords: StepRecord[] = [];
  const markPassed = (step: string, entryAction: string, expected: string, actual: string, relatedIds: string, evidence: string, externalOrderId: string) => {
    stepRecords.push({ externalOrderId, step, entryAction, expected, actual, relatedIds, evidence, verdict: "通过" });
    console.log(`[P2 ${step}] 通过: ${actual}`);
  };

  console.log("[P2 1/6] Running FC_NUM_RUNS=500 across 5 fuzz suites...");
  const fuzzRes = runSubprocess(
    process.execPath,
    ["--test", "--test-reporter=tap", ...P2_FUZZ_SUITES],
    { ...process.env, FC_NUM_RUNS: "500" },
    600_000,
  );
  fs.writeFileSync(path.join(outDir, "01-fuzz-500.tap.log"), fuzzRes.stdout, "utf8");
  assert.equal(fuzzRes.status, 0, `fuzz suite exited ${fuzzRes.status}: ${fuzzRes.stderr.slice(-600)}`);
  const tap = parseNodeTapSummary(fuzzRes.stdout);
  assert.equal(tap.fail ?? 0, 0, `fuzz fail=${String(tap.fail)}`);
  assert.equal(tap.skipped ?? 0, 0, `fuzz skipped=${String(tap.skipped)}`);
  assert.equal(tap.skippedLines.length, 0, `fuzz skippedLines=${tap.skippedLines.length}`);
  fs.writeFileSync(path.join(outDir, "01-fuzz-500.json"), `${JSON.stringify({
    ok: true,
    fcNumRuns: 500,
    suites: [...P2_FUZZ_SUITES],
    tests: tap.tests,
    pass: tap.pass,
    fail: tap.fail ?? 0,
    skipped: tap.skipped ?? 0,
    todo: tap.todo ?? 0,
  }, null, 2)}\n`, "utf8");
  markPassed("1　模糊测试500轮", "FC_NUM_RUNS=500 运行 5 套属性与状态机模糊测试", "5 套全绿且 0 fail / 0 skip", `pass=${String(tap.pass)} fail=0 skip=0`, "5-fuzz-suites", "01-fuzz-500.json, 01-fuzz-500.tap.log", "6926200000000000001");

  console.log("[P2 2/6] Running 72h unattended soak (864 ticks)...");
  const soakPath = path.join(outDir, "02-soak-72h.json");
  const soakRes = runSubprocess(
    process.execPath,
    ["scripts/sim/run-unattended-soak.ts", "--out", soakPath],
    process.env,
    300_000,
  );
  assert.equal(soakRes.status, 0, `sim:soak exited ${soakRes.status}: ${soakRes.stderr.slice(-600)}`);
  const soakJson = JSON.parse(fs.readFileSync(soakPath, "utf8")) as Record<string, unknown>;
  assert.equal(soakJson.ok, true, "sim:soak ok must be true");
  const sim = isRecord(soakJson.simulation) ? soakJson.simulation : {};
  markPassed("2　72小时浸泡", "运行 run-unattended-soak.ts（864 个 5 分钟 tick）", "864/864 tick 零异常零漂移零租约死锁", `ticks=${String(sim.fiveMinuteWatchdogTicks)} uncaught=${String(sim.uncaughtExceptions)} drift=${String(sim.unexpectedLedgerDriftCount)} stuckLease=${String(sim.expiredStuckLeaseCount)}`, "soak-72h", "02-soak-72h.json", "6926200000000000001");

  console.log("[P2 3/6] Running 30-day Plan B + livestream spike + P95 + 100-backlog drain...");
  const planBPort = await getFreePort();
  const planBJsonPath = path.join(outDir, "03-plan-b-30day.json");
  const planBDbPath = path.join(outDir, "plan-b-30day-persisted-db.json");
  const planBRes = runSubprocess(
    process.execPath,
    ["scripts/sim/run-plan-b-30day.ts", "--out", planBJsonPath, "--save-redacted-db", planBDbPath],
    { ...process.env, WXTZ_PLAN_B_PORT: String(planBPort) },
    600_000,
  );
  assert.equal(planBRes.status, 0, `run-plan-b-30day.ts exited ${planBRes.status}: ${planBRes.stderr.slice(-800)}`);
  const planBJson = JSON.parse(fs.readFileSync(planBJsonPath, "utf8")) as Record<string, unknown>;
  assert.equal(planBJson.ok, true, "plan-b ok must be true");
  const p2T = isRecord(planBJson.p2Thresholds) ? planBJson.p2Thresholds : {};
  const wave = isRecord(p2T.wave20SyncReconcile) ? p2T.wave20SyncReconcile : {};
  const drain = isRecord(p2T.backlog100Drain) ? p2T.backlog100Drain : {};
  const ooo = isRecord(p2T.outOfOrderReplay) ? p2T.outOfOrderReplay : {};
  markPassed("3　30天压测与尖峰", "运行 run-plan-b-30day.ts（150 织女 + 直播尖峰 + 100 积压排空 + 乱序重放）", "P95<=5000ms、排空<=60s、错态=0", `p95=${String(wave.p95Ms)}ms drain=${String(drain.drainWallMs)}ms wrongState=${String(ooo.wrongStateCount)}`, "plan-b-30day", "03-plan-b-30day.json, plan-b-30day-persisted-db.json", "6926200000000000001");

  console.log("[P2 4/6] Running real SIGKILL WAL crash recovery & concurrent payout stage...");
  const walStage = await runP2WalCrashAndConcurrencyStage({ runId, outDir, gitHead: liveTree.gitHead });
  const extPrimary = walStage.allowedOrderIds[0]!;
  for (const s of stepRecords) s.externalOrderId = extPrimary;
  markPassed("4　断电重启与并发核销", "预约提交未回写时 SIGKILL 工作站并重启巡检，叠加重复回调与 5 并发核销", "<=2 巡检周期收敛、卡死=0、外部运单唯一、并发仅 1 笔成功", `cycles=${String(walStage.walReport.patrolCyclesToConverge)} track=${String(walStage.walReport.recoveredTrackingNo)}`, walStage.settlementBatchId, "04-wal-crash-recovery.json, db-snapshot-step04-pre-recovery.json, db-snapshot-final.json", extPrimary);

  console.log("[P2 5/6] Auditing persisted double-entry ledger & domain invariants...");
  const finalSnapPath = path.join(outDir, "db-snapshot-final.json");
  const scaleObj = isRecord(planBJson.scale) ? planBJson.scale : {};
  const soakStackAudit = computePersistedLedgerAndDomainAudit(finalSnapPath, "db-snapshot-final.json");
  const planB30DayAudit = computePersistedLedgerAndDomainAudit(planBDbPath, "plan-b-30day-persisted-db.json", {
    expectedDouyinOrders: Number(scaleObj.totalDouyinOrders),
  });
  writeRedactedJson(path.join(outDir, "05-ledger-stock-invariants.json"), {
    soakStackAudit,
    planB30DayAudit,
  }, walStage.allowedOrderIds);
  markPassed("5　账本与库存核验", "双快照执行 verifyPersistedDoubleEntryLedger 与 9 项域不变量审计", "丢单/重约/重提/重付/负库存/负应付/负毛线/失衡/漂移全为 0", `planBEntries=${planB30DayAudit.ledgerEntryCount} debit=credit=${planB30DayAudit.totalDebitFen}f`, "ledger-invariants", "05-ledger-stock-invariants.json", extPrimary);

  console.log("[P2 6/6] Running check:formal-drift, 6 TLA+ models, build:cloud & smoke:cloud...");
  const formalLogParts: string[] = [];
  const driftRes = runSubprocess("npm", ["run", "check:formal-drift"], process.env, 180_000);
  formalLogParts.push(`=== check:formal-drift (exit=${driftRes.status}) ===\n${driftRes.stdout}\n${driftRes.stderr}\n`);
  assert.equal(driftRes.status, 0, `check:formal-drift failed: ${driftRes.stderr.slice(-600)}`);

  const formalModels: Record<string, { exitCode: number; mainCounterexamples: number; distinctStates: number; mutantsExpected: number; mutantsKilled: number }> = {};
  for (const slug of P2_FORMAL_MODELS) {
    console.log(`  [P2 formal] running npm run formal:${slug}...`);
    const mRes = runSubprocess("npm", ["run", `formal:${slug}`], process.env, 600_000);
    const combined = `${mRes.stdout}\n${mRes.stderr}`;
    formalLogParts.push(`=== formal:${slug} (exit=${mRes.status}) ===\n${combined}\n`);
    assert.equal(mRes.status, 0, `formal:${slug} failed: ${combined.slice(-800)}`);
    const mainMatch = /\[PASS\]\s+All\s+\d+\s+invariants hold,\s+0 deadlocks\s+\[([^\]]+)\]/.exec(combined);
    assert(mainMatch, `formal:${slug} missing main-model PASS line`);
    const statesMatch = /([\d,]+)\s+distinct/.exec(mainMatch[1] ?? "");
    const distinctStates = statesMatch ? Number(statesMatch[1]!.replace(/,/g, "")) : 0;
    assert(distinctStates > 0, `formal:${slug} distinctStates parsed 0`);
    const mutHeader = /===\s+Mutants\s+\((\d+)\)\s+===/.exec(combined);
    const mutantsExpected = mutHeader ? Number(mutHeader[1]) : 0;
    const mutantsKilled = [...combined.matchAll(/\[PASS\]\s+[^:\n]+:\s+caught\b/g)].length;
    assert(mutantsExpected > 0 && mutantsKilled === mutantsExpected, `formal:${slug} mutants ${mutantsKilled}/${mutantsExpected}`);
    formalModels[slug] = { exitCode: mRes.status, mainCounterexamples: 0, distinctStates, mutantsExpected, mutantsKilled };
  }
  fs.writeFileSync(path.join(outDir, "06-formal-tlc.log"), formalLogParts.join("\n"), "utf8");

  const buildRes = runSubprocess("npm", ["run", "build:cloud"], process.env, 120_000);
  assert.equal(buildRes.status, 0, `build:cloud failed: ${buildRes.stderr.slice(-600)}`);
  const cloudBuild = extractTrailingJsonObject(buildRes.stdout);

  const smokeRes = runSubprocess("npm", ["run", "smoke:cloud"], process.env, 120_000);
  assert.equal(smokeRes.status, 0, `smoke:cloud failed: ${smokeRes.stderr.slice(-600)}`);
  const cloudSmoke = extractTrailingJsonObject(smokeRes.stdout);

  writeRedactedJson(path.join(outDir, "06-formal-and-cloud-bundle.json"), {
    formalDriftOk: true,
    formalModels,
    cloudBuild: {
      totalBytes: cloudBuild.totalBytes,
      totalKb: cloudBuild.totalKb,
      maxBytes: cloudBuild.maxBytes,
      headroomBytes: cloudBuild.headroomBytes,
      headroomKb: cloudBuild.headroomKb,
      coldStartMs: cloudBuild.coldStartMs,
      routeChunks: cloudBuild.routeChunks,
    },
    cloudSmoke: {
      ok: cloudSmoke.ok,
      nodeVersion: cloudSmoke.nodeVersion,
      mjsCount: cloudSmoke.mjsCount,
      coldStartMs: cloudSmoke.coldStartMs,
    },
  }, walStage.allowedOrderIds);
  markPassed("6　形式化与包体红线", "check:formal-drift + 6 套 formal:* + build:cloud + smoke:cloud", "6/6 TLC 零反例，包体 < 990 KiB 且余量 >= 15 KiB", `bytes=${String(cloudBuild.totalBytes)} headroom=${String(cloudBuild.headroomBytes)}B`, "formal-and-cloud", "06-formal-and-cloud-bundle.json, 06-formal-tlc.log", extPrimary);

  const evidenceFiles = fs.readdirSync(outDir).filter((f) => f !== "summary.json").sort();
  const evidenceHashes = Object.fromEntries(evidenceFiles.map((f) => [f, sha256Hex(fs.readFileSync(path.join(outDir, f)))]));

  writeRedactedJson(path.join(outDir, "summary.json"), {
    ok: true,
    verdict: "P2-stability-soak 六项定量硬门槛全部通过",
    gitHead: liveTree.gitHead,
    shortCommit: liveTree.shortCommit,
    watchedTreeHash: liveTree.watchedTreeHash,
    watchedWorktreeClean: liveTree.watchedWorktreeClean,
    packageTreeHashes: liveTree.packageTreeHashes,
    runId,
    elapsedMs: Math.round(performance.now() - t0),
    externalOrderId: extPrimary,
    allowedOrderIds: walStage.allowedOrderIds,
    chain: {
      orderId: walStage.branches.walCrashBranch.orderId,
      packageId: walStage.branches.walCrashBranch.packageId,
      settlementBatchId: walStage.settlementBatchId,
    },
    branches: walStage.branches,
    dailyReconcile: walStage.finalDailyReconcile,
    screenshots: [],
    evidenceHashes,
    steps: stepRecords,
  }, walStage.allowedOrderIds);

  if (recordReceipt) {
    await recordRunFromDirectory({
      repoRoot: REPO_ROOT,
      scenarioId: "P2-stability-soak",
      runDir: outDir,
      commitMilestone: commitReceipt,
    });
  }
}
