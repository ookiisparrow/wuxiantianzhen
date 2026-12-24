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
  loadPrepaidYarnPrecheckFromTcb,
} from "../../../../scripts/audit-prepaid-yarn.ts";

test("PR-02a slim pre-release verifier reports eligible when legacy keys and in-flight packages are zero", () => {
  const report = evaluatePrepaidYarnZeroInventory(
    {
      configDocs: [{ _id: "system_settings" }],
      orderPackages: [
        { sourceType: "made_to_order", status: "shipped" },
        { sourceType: "ready_stock", status: "signed" },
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
        { sourceType: "ready_stock", status: "dispatched" },
        { sourceType: "made_to_order", status: "shipped", aftersaleState: "in_transit_intercept" },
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

test("assertReadOnlyTcbCommands rejects non-QUERY and write operators fail-closed", () => {
  assert.doesNotThrow(() => {
    assertReadOnlyTcbCommands([
      { TableName: COLLECTIONS.CONFIG, CommandType: "QUERY", Command: JSON.stringify({ find: COLLECTIONS.CONFIG }) },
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
          Command: JSON.stringify({ find: COLLECTIONS.CONFIG, delete: true }),
        },
      ]),
    /write operator/i,
  );
});

test("extractDocsFromTcbOutput ignores plain-text Result fields and omits raw payload snippets on errors", () => {
  const docs = extractDocsFromTcbOutput(JSON.stringify({ Result: "ok", Data: [{ _id: "yarn_prepaid_bal:w1" }] }));
  assert.deepEqual(docs, [{ _id: "yarn_prepaid_bal:w1" }]);

  assert.throws(
    () => extractDocsFromTcbOutput(JSON.stringify({ secretWeaverId: "SUPER_SECRET_ID_123" })),
    (err: unknown) => {
      const msg = String(err);
      assert.match(msg, /topKeys=\[secretWeaverId\]/);
      assert.doesNotMatch(msg, /SUPER_SECRET_ID_123/);
      return true;
    },
  );
});

test("loadPrepaidYarnPrecheckFromTcb issues scoped read-only queries and CLI respects --fail-on-anomaly without mutating db file", () => {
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
  assert.equal(input.orderPackages.length, 0);
  assert.equal(seenFilters.length, 2);
  assert.equal(seenFilters[0]?.find, COLLECTIONS.CONFIG);
  assert.equal(seenFilters[1]?.find, COLLECTIONS.ORDER_PACKAGES);
  assert.ok("$or" in ((seenFilters[1]?.filter as Record<string, unknown>) ?? {}));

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
