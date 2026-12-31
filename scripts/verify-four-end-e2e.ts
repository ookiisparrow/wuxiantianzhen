#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { REPO_ROOT } from "./sim/_lib/cloudSim.ts";
import { runSingleOrderAcceptance } from "./acceptance/singleOrderRunner.ts";

async function main(): Promise<void> {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    options: {
      "run-id": { type: "string" },
      "out-dir": { type: "string" },
      "skip-counterexamples": { type: "boolean", default: false },
      "no-record": { type: "boolean", default: false },
      "commit-receipt": { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  const runId = parsed.values["run-id"]?.trim() || `single-order-${Date.now()}`;
  const outDirRaw = parsed.values["out-dir"]?.trim();
  const outDir = outDirRaw
    ? path.isAbsolute(outDirRaw)
      ? outDirRaw
      : path.resolve(REPO_ROOT, outDirRaw)
    : path.join(REPO_ROOT, ".verify-artifacts", runId);

  await runSingleOrderAcceptance({
    runId,
    outDir,
    skipCounterexamples: Boolean(parsed.values["skip-counterexamples"]),
    recordReceipt: !parsed.values["no-record"],
    commitReceipt: Boolean(parsed.values["commit-receipt"]),
  });
}

main().catch((err) => {
  console.error("[verify-four-end-e2e] FAILED:", err);
  process.exit(1);
});
