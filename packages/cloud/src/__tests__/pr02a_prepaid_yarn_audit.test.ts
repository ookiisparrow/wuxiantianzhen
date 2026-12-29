import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { COLLECTIONS } from "@wxtz/shared";
import {
  assertReadOnlyTcbCommands,
  evaluatePrepaidYarnZeroInventory,
  extractDocsFromTcbOutput,
  loadPrepaidYarnPrecheckFromDbJson,
  loadPrepaidYarnPrecheckFromTcb,
  parsePrecheckCliArgs,
} from "../../../../scripts/audit-prepaid-yarn.ts";

test("PR-02a slim pre-release verifier reports eligible when legacy keys and in-flight packages are zero", () => {
  const report = evaluatePrepaidYarnZeroInventory(
    {
      configDocs: [{ _id: "system_settings" }],
      orderPackages: [
        { isReadyStockReuse: false, status: "shipped" },
        { isReadyStockReuse: true, status: "signed" },
      ],
    },
    "unit:clean",
  );
  assert.equal(report.writesPerformed, 0);
  assert.equal(report.allLegacyKeysZero, true);
  assert.equal(report.legacyKeyCount, 0);
  assert.equal(report.inFlightReusePackageCount, 0);
  assert.equal(report.inFlightInterceptPackageCount, 0);
  assert.equal(report.eligibleForReleaseCutover, true);
});

test("PR-02a slim pre-release verifier flags legacy yarn_prepaid_* keys and in-flight reuse/intercept packages", () => {
  const report = evaluatePrepaidYarnZeroInventory(
    {
      configDocs: [{ _id: "yarn_prepaid_bal:w1" }, { _id: "yarn_prepaid_used:pkg1" }],
      orderPackages: [
        { isReadyStockReuse: true, status: "waiting_dispatch" },
        { isReadyStockReuse: false, status: "shipped", aftersaleState: "in_transit_intercept" },
      ],
    },
    "unit:dirty",
  );
  assert.equal(report.allLegacyKeysZero, false);
  assert.equal(report.legacyKeyCount, 2);
  assert.equal(report.inFlightReusePackageCount, 1);
  assert.equal(report.inFlightInterceptPackageCount, 1);
  assert.equal(report.eligibleForReleaseCutover, false);
});

test("assertReadOnlyTcbCommands enforces strict find-key allowlist and QUERY-only fail-closed", () => {
  assert.doesNotThrow(() => {
    assertReadOnlyTcbCommands([
      {
        TableName: COLLECTIONS.CONFIG,
        CommandType: "QUERY",
        Command: JSON.stringify({ find: COLLECTIONS.CONFIG, filter: {}, sort: { _id: 1 }, skip: 0, limit: 100 }),
      },
    ]);
  });
  assert.throws(
    () =>
      assertReadOnlyTcbCommands([
        { TableName: COLLECTIONS.CONFIG, CommandType: "UPDATE", Command: JSON.stringify({ find: COLLECTIONS.CONFIG }) },
      ]),
    /non-QUERY/i,
  );
  assert.throws(
    () =>
      assertReadOnlyTcbCommands([
        {
          TableName: COLLECTIONS.CONFIG,
          CommandType: "QUERY",
          Command: JSON.stringify({ find: COLLECTIONS.CONFIG, aggregate: [] }),
        },
      ]),
    /disallowed key/i,
  );
});

test("extractDocsFromTcbOutput decodes stringified docs, rejects error envelopes and malformed docs, and omits raw secrets", () => {
  const stringifiedDocs = extractDocsFromTcbOutput(
    JSON.stringify({ Result: "ok", Data: [JSON.stringify({ _id: "yarn_prepaid_bal:w1", value: { balanceFen: 500 } })] }),
  );
  assert.equal(stringifiedDocs.length, 1);
  assert.equal(stringifiedDocs[0]?._id, "yarn_prepaid_bal:w1");

  assert.throws(
    () => extractDocsFromTcbOutput(JSON.stringify({ Response: { Error: { Code: "AuthFailure" } } })),
    /error envelope/i,
  );
  assert.throws(
    () => extractDocsFromTcbOutput(JSON.stringify({ Data: [{ missingId: true }] })),
    /missing required string _id/i,
  );
  assert.throws(
    () => extractDocsFromTcbOutput(JSON.stringify({ secretWeaverId: "SUPER_SECRET_ID_123" })),
    (err: unknown) => {
      const msg = String(err);
      assert.match(msg, /topKeys=\[secretWeaverId\]/);
      assert.doesNotMatch(msg, /SUPER_SECRET_ID_123/);
      return true;
    },
  );
  assert.throws(() => extractDocsFromTcbOutput(""), /Empty TCB output \(bytes=0\)/);
  assert.throws(() => extractDocsFromTcbOutput("   \n\t  "), /Empty TCB output \(bytes=0\)/);
});

test("loadPrepaidYarnPrecheckFromDbJson supports collections wrapper and rejects missing config collection", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pr02a-wrap-"));
  try {
    const wrappedPath = path.join(tmpDir, "wrapped.json");
    fs.writeFileSync(
      wrappedPath,
      JSON.stringify({
        collections: {
          [COLLECTIONS.CONFIG]: [{ _id: "yarn_prepaid_bal:w1" }],
          [COLLECTIONS.ORDER_PACKAGES]: [{ _id: "pkg_1", isReadyStockReuse: true, status: "making" }],
        },
      }),
      "utf8",
    );
    const loaded = loadPrepaidYarnPrecheckFromDbJson(wrappedPath);
    assert.equal(loaded.configDocs.length, 1);
    assert.equal(loaded.orderPackages.length, 1);
    assert.equal(evaluatePrepaidYarnZeroInventory(loaded).eligibleForReleaseCutover, false);

    const missingCfgPath = path.join(tmpDir, "missing.json");
    fs.writeFileSync(missingCfgPath, JSON.stringify({ collections: {} }), "utf8");
    assert.throws(() => loadPrepaidYarnPrecheckFromDbJson(missingCfgPath), /missing required/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parsePrecheckCliArgs rejects unknown flags fail-closed and CLI respects --fail-on-anomaly without mutating db file", () => {
  assert.throws(() => parsePrecheckCliArgs(["--export-dir", "./snap"]), /Unknown argument/i);
  assert.throws(() => parsePrecheckCliArgs(["--db-file", "a.json", "--tcb-env-id", "env1"]), /at most one/i);
  assert.deepEqual(parsePrecheckCliArgs(["--tcb-env-id", "cloud1-test", "--fail-on-anomaly"]), {
    tcbEnvId: "cloud1-test",
    failOnAnomaly: true,
    help: false,
  });

  const seenFilters: Record<string, unknown>[] = [];
  const input = loadPrepaidYarnPrecheckFromTcb({
    envId: "cloud1-test",
    execQuery: (args) => {
      const cmdIdx = args.indexOf("--command");
      const parsed = JSON.parse(args[cmdIdx + 1]!) as { Command: string }[];
      seenFilters.push(JSON.parse(parsed[0]!.Command) as Record<string, unknown>);
      return JSON.stringify({ Data: [] });
    },
  });
  assert.equal(input.configDocs.length, 0);
  assert.equal(seenFilters.length, 2);
  assert.equal(seenFilters[0]?.find, COLLECTIONS.CONFIG);
  const pkgOr = ((seenFilters[1]?.filter as { $or?: unknown[] } | undefined)?.$or ?? []) as Record<string, unknown>[];
  assert.equal(pkgOr.length, 2);
  assert.equal(pkgOr[0]?.isReadyStockReuse, true);
  assert.ok(Array.isArray((pkgOr[0]?.status as { $in?: unknown[] } | undefined)?.$in));
  assert.deepEqual(pkgOr[1], { aftersaleState: "in_transit_intercept" });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pr02a-slim-"));
  try {
    const dbPath = path.join(tmpDir, "db.json");
    const raw = JSON.stringify({ [COLLECTIONS.CONFIG]: [{ _id: "yarn_prepaid_bal:w1" }], [COLLECTIONS.ORDER_PACKAGES]: [] });
    fs.writeFileSync(dbPath, raw, "utf8");
    const scriptPath = path.resolve(process.cwd(), "scripts/audit-prepaid-yarn.ts");
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [scriptPath, "--db-file", dbPath, "--fail-on-anomaly"], { encoding: "utf8" });
    } catch (err) {
      exitCode = (err as { status?: number }).status ?? 1;
    }
    assert.equal(exitCode, 2);
    assert.equal(fs.readFileSync(dbPath, "utf8"), raw, "read-only CLI must never mutate db file");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
