import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { REPO_ROOT } from "../sim/_lib/cloudSim.ts";
import { assertPlanB30DayReportAndDb } from "../sim/_lib/planBP2Benchmarks.ts";
import { percentile } from "../sim/_lib/cloudSim.ts";
import { computeSoakPersistedDbAudit } from "../sim/_lib/unattendedSoakChecks.ts";
import {
  P2_FORMAL_MODELS,
  P2_FUZZ_SUITES,
  computePersistedLedgerAndDomainAudit,
  parseNodeTapSummary,
} from "./p2StabilitySoakValidators.ts";
import { runP2WalCrashAndConcurrencyStage } from "./p2WalCrashStage.ts";
import { recordRunFromDirectory, verifyRunArtifacts } from "./receipt.ts";
import { isKnownRawCard, redactText, sha256Hex, writeRedactedJson } from "./redaction.ts";
import { getFreePort } from "./runtimeAndDrivers.ts";
import { computeWatchedTreeState } from "./treeHash.ts";
import { isRecord, type FailureClass, type StepRecord } from "./types.ts";

export interface P2StabilitySoakRunnerDeps {
  runSubprocess: typeof runSubprocess;
  runWalStage: typeof runP2WalCrashAndConcurrencyStage;
  getFreePort: typeof getFreePort;
}

export interface P2StabilitySoakRunOptions {
  runId: string;
  outDir: string;
  recordReceipt: boolean;
  commitReceipt: boolean;
  repoRoot?: string;
  deps?: Partial<P2StabilitySoakRunnerDeps>;
}

function runSubprocess(cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
  });
  const errSuffix = res.error ? `\n${res.error.message}` : "";
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: `${res.stderr ?? ""}${errSuffix}`,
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

const P2_RUN_ARTIFACT_FILES = [
  "summary.json",
  "00-doctor.json",
  "01-fuzz-500.json",
  "01-fuzz-500.tap.log",
  "02-soak-72h.json",
  "soak-72h-persisted-db.json",
  "03-plan-b-30day.json",
  "plan-b-30day-persisted-db.json",
  "04-wal-crash-recovery.json",
  "db-snapshot-step04-pre-recovery.json",
  "db-snapshot-final.json",
  "05-ledger-stock-invariants.json",
  "06-formal-and-cloud-bundle.json",
  "06-formal-tlc.log",
  "cloud.log",
  "twin.log",
  "workstation.log",
  "webhook-alerts.json",
  "twin-chaos-state-final.json",
] as const;

function redactP2Text(raw: string, preserveOrderIds: readonly string[]): string {
  return redactText(raw, preserveOrderIds)
    .replace(/Bearer\s+[A-Za-z0-9._-]{20,}/g, "Bearer <redacted>")
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "<redacted-jwt>")
    .replace(/wxtz-[A-Za-z0-9._-]+-(?:jwt-secret|bank-key|internal-key)[A-Za-z0-9._-]*/g, "<redacted-secret>");
}

function recoverOrderIdsFromDoctor(outDir: string, runId: string): string[] {
  const doctorPath = path.join(outDir, "00-doctor.json");
  if (!fs.existsSync(doctorPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(doctorPath, "utf8")) as unknown;
    if (!isRecord(parsed) || parsed.runId !== runId || !Array.isArray(parsed.allowedOrderIds)) return [];
    return [...new Set(
      parsed.allowedOrderIds
        .filter((v): v is string => typeof v === "string" && /^\d{16,19}$/.test(v) && !isKnownRawCard(v)),
    )];
  } catch (docErr) {
    console.warn("[P2:fail-doctor] ignored unreadable 00-doctor.json:", docErr instanceof Error ? docErr.message : String(docErr));
    return [];
  }
}

function classifyP2Failure(message: string, stepLabel: string): FailureClass {
  if (message.includes("ENV_BLOCKED_") || stepLabel.startsWith("0")) return "env_blocked";
  if (message.includes("RULE_PENDING_")) return "rule_pending";
  if (message.includes("HARNESS_BUG_") || message.includes("waitForData timeout")) return "harness_bug";
  return "product_bug";
}

function collectEvidenceHashes(outDir: string): { evidenceFiles: string[]; evidenceHashes: Record<string, string> } {
  const evidenceFiles = fs
    .readdirSync(outDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== "summary.json")
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  const evidenceHashes = Object.fromEntries(
    evidenceFiles.map((f) => [f, sha256Hex(fs.readFileSync(path.join(outDir, f)))]),
  );
  return { evidenceFiles, evidenceHashes };
}

export async function runP2StabilitySoakAcceptance(opts: P2StabilitySoakRunOptions): Promise<void> {
  const { runId, outDir, recordReceipt, commitReceipt, repoRoot = REPO_ROOT, deps } = opts;
  const execSubprocess = deps?.runSubprocess ?? runSubprocess;
  const execWalStage = deps?.runWalStage ?? runP2WalCrashAndConcurrencyStage;
  const allocFreePort = deps?.getFreePort ?? getFreePort;
  fs.mkdirSync(outDir, { recursive: true });
  const summaryPath = path.join(outDir, "summary.json");
  for (const staleFile of P2_RUN_ARTIFACT_FILES) {
    fs.rmSync(path.join(outDir, staleFile), { force: true });
  }
  const t0 = performance.now();
  const liveTree = computeWatchedTreeState(repoRoot);
  const stepRecords: StepRecord[] = [];
  let currentStepLabel = "1　模糊测试500轮";
  let lastPassedStep: string | null = null;
  let extPrimary = "";
  let allowedOrderIds: string[] = [];

  const markPassed = (step: string, entryAction: string, expected: string, actual: string, relatedIds: string, evidence: string) => {
    stepRecords.push({ externalOrderId: extPrimary, step, entryAction, expected, actual, relatedIds, evidence, verdict: "通过" });
    lastPassedStep = step;
    console.log(`[P2 ${step}] 通过: ${actual}`);
  };

  try {
    currentStepLabel = "1　模糊测试500轮";
    console.log("[P2 1/6] Running FC_NUM_RUNS=500 across 5 fuzz suites...");
    const fuzzRes = execSubprocess(
      process.execPath,
      ["--test", "--test-reporter=tap", ...P2_FUZZ_SUITES],
      { ...process.env, FC_NUM_RUNS: "500" },
      600_000,
    );
    fs.writeFileSync(path.join(outDir, "01-fuzz-500.tap.log"), redactP2Text(fuzzRes.stdout, []), "utf8");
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
    markPassed("1　模糊测试500轮", "FC_NUM_RUNS=500 运行 5 套属性与状态机模糊测试", "5 套全绿且 0 fail / 0 skip", `pass=${String(tap.pass)} fail=0 skip=0`, "5-fuzz-suites", "01-fuzz-500.json, 01-fuzz-500.tap.log");

    currentStepLabel = "2　72小时浸泡";
    console.log("[P2 2/6] Running 72h unattended soak (864 ticks)...");
    const soakPath = path.join(outDir, "02-soak-72h.json");
    const soakDbPath = path.join(outDir, "soak-72h-persisted-db.json");
    const soakRes = execSubprocess(
      process.execPath,
      [
        "scripts/sim/run-unattended-soak.ts",
        "--out", soakPath,
        "--save-redacted-db", soakDbPath,
        "--run-id", runId,
        "--git-head", liveTree.gitHead,
      ],
      process.env,
      300_000,
    );
    assert.equal(soakRes.status, 0, `sim:soak exited ${soakRes.status}: ${soakRes.stderr.slice(-600)}`);
    const soakJson = JSON.parse(fs.readFileSync(soakPath, "utf8")) as Record<string, unknown>;
    assert.equal(soakJson.ok, true, "sim:soak ok must be true");
    const sim = isRecord(soakJson.simulation) ? soakJson.simulation : {};
    markPassed("2　72小时浸泡", "运行 run-unattended-soak.ts（864 个 5 分钟 tick）", "864/864 tick 零异常零漂移零租约死锁", `ticks=${String(sim.fiveMinuteWatchdogTicks)} uncaught=${String(sim.uncaughtExceptions)} drift=${String(sim.unexpectedLedgerDriftCount)} stuckLease=${String(sim.expiredStuckLeaseCount)}`, "soak-72h", "02-soak-72h.json, soak-72h-persisted-db.json");

    currentStepLabel = "3　30天压测与尖峰";
    console.log("[P2 3/6] Running 30-day Plan B + livestream spike + P95 + 100-backlog drain...");
    const planBPort = await allocFreePort();
    const planBJsonPath = path.join(outDir, "03-plan-b-30day.json");
    const planBDbPath = path.join(outDir, "plan-b-30day-persisted-db.json");
    const planBRes = execSubprocess(
      process.execPath,
      [
        "scripts/sim/run-plan-b-30day.ts",
        "--out", planBJsonPath,
        "--save-redacted-db", planBDbPath,
        "--run-id", runId,
        "--git-head", liveTree.gitHead,
      ],
      { ...process.env, WXTZ_PLAN_B_PORT: String(planBPort) },
      1_200_000,
    );
    assert.equal(planBRes.status, 0, `run-plan-b-30day.ts exited ${planBRes.status}: ${planBRes.stderr.slice(-800)}`);
    const planBJson = JSON.parse(fs.readFileSync(planBJsonPath, "utf8")) as Record<string, unknown>;
    const { totalDouyinOrders: planBTotalDouyinOrders } = assertPlanB30DayReportAndDb({
      planB: planBJson,
      planBDbPath,
      expectedRunId: runId,
      expectedGitHead: liveTree.gitHead,
      calcPercentile: percentile,
    });
    const p2T = isRecord(planBJson.p2Thresholds) ? planBJson.p2Thresholds : {};
    const wave = isRecord(p2T.wave20SyncReconcile) ? p2T.wave20SyncReconcile : {};
    const freshWave = isRecord(p2T.wave20FreshOrderReconcile) ? p2T.wave20FreshOrderReconcile : {};
    const drain = isRecord(p2T.backlog100Drain) ? p2T.backlog100Drain : {};
    const ooo = isRecord(p2T.outOfOrderReplay) ? p2T.outOfOrderReplay : {};
    markPassed("3　30天压测与尖峰", "运行 run-plan-b-30day.ts（150 织女 + 30天每日>=100单 + 直播尖峰 + 同波新单对账 + 100 积压排空 + 乱序重放）", "P95<=5000ms、排空<=60s、错态=0", `p95=${String(wave.p95Ms)}ms freshP95=${String(freshWave.p95Ms)}ms drain=${String(drain.drainWallMs)}ms wrongState=${String(ooo.wrongStateCount)}`, "plan-b-30day", "03-plan-b-30day.json, plan-b-30day-persisted-db.json");

    currentStepLabel = "4　断电重启与并发核销";
    console.log("[P2 4/6] Running real SIGKILL WAL crash recovery & concurrent payout stage...");
    const walStage = await execWalStage({ runId, outDir, gitHead: liveTree.gitHead });
    allowedOrderIds = [...walStage.allowedOrderIds];
    extPrimary = allowedOrderIds[0] ?? "";
    for (const s of stepRecords) s.externalOrderId = extPrimary;
    markPassed("4　断电重启与并发核销", "预约提交未回写时 SIGKILL 工作站并重启巡检，叠加重复回调与 5 并发核销", "<=2 巡检周期收敛、卡死=0、外部运单唯一、并发仅 1 笔成功", `cycles=${String(walStage.walReport.patrolCyclesToConverge)} track=${String(walStage.walReport.recoveredTrackingNo)}`, walStage.settlementBatchId, "04-wal-crash-recovery.json, db-snapshot-step04-pre-recovery.json, db-snapshot-final.json");

    currentStepLabel = "5　账本与库存核验";
    console.log("[P2 5/6] Auditing persisted double-entry ledger & domain invariants...");
    const finalSnapPath = path.join(outDir, "db-snapshot-final.json");
    const soakStackAudit = computePersistedLedgerAndDomainAudit(finalSnapPath, "db-snapshot-final.json");
    const planB30DayAudit = computePersistedLedgerAndDomainAudit(planBDbPath, "plan-b-30day-persisted-db.json", {
      expectedDouyinOrders: planBTotalDouyinOrders,
    });
    const soak72hAudit = computeSoakPersistedDbAudit(soakDbPath, "soak-72h-persisted-db.json", {
      expectedRunId: runId,
      expectedGitHead: liveTree.gitHead,
    });
    writeRedactedJson(path.join(outDir, "05-ledger-stock-invariants.json"), {
      soakStackAudit,
      planB30DayAudit,
      soak72hAudit,
    }, allowedOrderIds);
    markPassed("5　账本与库存核验", "双快照执行 verifyPersistedDoubleEntryLedger 与 9 项域不变量审计", "丢单/重约/重提/重付/负库存/负应付/负毛线/失衡/漂移全为 0", `planBEntries=${planB30DayAudit.ledgerEntryCount} debit=credit=${planB30DayAudit.totalDebitFen}f`, "ledger-invariants", "05-ledger-stock-invariants.json");

    currentStepLabel = "6　形式化与包体红线";
    console.log("[P2 6/6] Running check:formal-drift, 6 TLA+ models, build:cloud & smoke:cloud...");
    const formalLogParts: string[] = [];
    const formalModels: Record<string, { exitCode: number; mainCounterexamples: number; distinctStates: number; mutantsExpected: number; mutantsKilled: number }> = {};
    try {
      const driftRes = execSubprocess("npm", ["run", "check:formal-drift"], process.env, 180_000);
      formalLogParts.push(`=== check:formal-drift (exit=${driftRes.status}) ===\n${driftRes.stdout}\n${driftRes.stderr}\n`);
      assert.equal(driftRes.status, 0, `check:formal-drift failed: ${driftRes.stderr.slice(-600)}`);

      for (const slug of P2_FORMAL_MODELS) {
        console.log(`  [P2 formal] running npm run formal:${slug}...`);
        const mRes = execSubprocess("npm", ["run", `formal:${slug}`], process.env, 600_000);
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
    } finally {
      if (formalLogParts.length > 0) {
        fs.writeFileSync(path.join(outDir, "06-formal-tlc.log"), redactP2Text(formalLogParts.join("\n"), allowedOrderIds), "utf8");
      }
    }

    const buildRes = execSubprocess("npm", ["run", "build:cloud"], process.env, 120_000);
    assert.equal(buildRes.status, 0, `build:cloud failed: ${buildRes.stderr.slice(-600)}`);
    const cloudBuild = extractTrailingJsonObject(buildRes.stdout);

    const smokeRes = execSubprocess("npm", ["run", "smoke:cloud"], process.env, 120_000);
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
    }, allowedOrderIds);

    const step6Record: StepRecord = {
      externalOrderId: extPrimary,
      step: "6　形式化与包体红线",
      entryAction: "check:formal-drift + 6 套 formal:* + build:cloud + smoke:cloud",
      expected: "6/6 TLC 零反例，包体 < 990 KiB 且余量 >= 15 KiB",
      actual: `bytes=${String(cloudBuild.totalBytes)} headroom=${String(cloudBuild.headroomBytes)}B`,
      relatedIds: "formal-and-cloud",
      evidence: "06-formal-and-cloud-bundle.json, 06-formal-tlc.log",
      verdict: "通过",
    };

    const { evidenceHashes } = collectEvidenceHashes(outDir);
    writeRedactedJson(summaryPath, {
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
      allowedOrderIds,
      chain: {
        orderId: walStage.branches.walCrashBranch.orderId,
        packageId: walStage.branches.walCrashBranch.packageId,
        settlementBatchId: walStage.settlementBatchId,
      },
      branches: walStage.branches,
      dailyReconcile: walStage.finalDailyReconcile,
      screenshots: [],
      evidenceHashes,
      steps: [...stepRecords, step6Record],
    }, allowedOrderIds);

    await verifyRunArtifacts({ scenarioId: "P2-stability-soak", runDir: outDir });
    stepRecords.push(step6Record);
    lastPassedStep = step6Record.step;
    console.log(`[P2 ${step6Record.step}] 通过: ${step6Record.actual}`);
  } catch (err) {
    if (allowedOrderIds.length === 0) {
      const recovered = recoverOrderIdsFromDoctor(outDir, runId);
      if (recovered.length > 0) {
        allowedOrderIds = recovered;
        extPrimary = recovered[0] ?? "";
        for (const s of stepRecords) s.externalOrderId = extPrimary;
      }
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const redactedError = redactP2Text(rawMsg, allowedOrderIds);
    const failureClass = classifyP2Failure(rawMsg, currentStepLabel);
    const isEnvBlock = failureClass === "env_blocked";
    console.error(`[P2 FAIL at ${currentStepLabel}] ${redactedError}`);

    const { evidenceFiles, evidenceHashes } = collectEvidenceHashes(outDir);
    stepRecords.push({
      externalOrderId: extPrimary,
      step: currentStepLabel,
      entryAction: "执行 P2 当前阶段并完成产物校验",
      expected: "满足 16 号计划 P2-stability-soak 硬门槛",
      actual: redactedError,
      relatedIds: allowedOrderIds.length > 0 ? allowedOrderIds.join(",") : "pre-order-stage",
      evidence: evidenceFiles.join(", ") || "-",
      verdict: isEnvBlock ? "环境阻断" : "失败",
    });

    const failureSummary = {
      ok: false,
      verdict: isEnvBlock ? "环境阻断" : "失败",
      gitHead: liveTree.gitHead,
      shortCommit: liveTree.shortCommit,
      watchedTreeHash: liveTree.watchedTreeHash,
      watchedWorktreeClean: liveTree.watchedWorktreeClean,
      packageTreeHashes: liveTree.packageTreeHashes,
      runId,
      elapsedMs: Math.round(performance.now() - t0),
      externalOrderId: extPrimary,
      allowedOrderIds,
      failedStep: currentStepLabel,
      failureClass,
      lastPassedStep,
      errorMessage: redactedError,
      failureDetail: {
        failedStep: currentStepLabel,
        failureClass,
        lastPassedStep,
        error: redactedError,
      },
      screenshots: [],
      evidenceHashes,
      steps: stepRecords,
    };
    fs.writeFileSync(summaryPath, `${redactP2Text(JSON.stringify(failureSummary, null, 2), allowedOrderIds)}\n`, "utf8");

    if (recordReceipt) {
      await recordRunFromDirectory({
        repoRoot,
        scenarioId: "P2-stability-soak",
        runDir: outDir,
        commitMilestone: false,
        failureClassOverride: failureClass,
      }).catch((recErr: unknown) => {
        console.warn("[P2:fail-receipt] failed:", recErr instanceof Error ? recErr.message : String(recErr));
      });
    }
    throw err;
  }

  if (recordReceipt) {
    await recordRunFromDirectory({
      repoRoot,
      scenarioId: "P2-stability-soak",
      runDir: outDir,
      commitMilestone: commitReceipt,
    });
  }
}
