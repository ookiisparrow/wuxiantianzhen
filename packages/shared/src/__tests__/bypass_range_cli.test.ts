import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

test("bypass-range CLI runs B01 in an isolated temp sandbox, emits valid JSON, and leaves no leftover temp dirs", () => {
  const beforeEntries = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("wxtz-bypass-sandbox-")));
  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts/audit/bypass-range.mjs"), "--case", "B01", "--json"],
    { cwd: ROOT, encoding: "utf8", timeout: 60_000 },
  );
  const afterEntries = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("wxtz-bypass-sandbox-"));
  const leaked = afterEntries.filter((n) => !beforeEntries.has(n));
  assert.deepEqual(leaked, [], `Expected sandbox cleanup, found leftover dirs: ${leaked.join(", ")}`);
  assert.ok(res.status === 0 || res.status === 1, `Expected exit 0 or 1, got ${String(res.status)}: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout) as {
    baseCommit: string;
    total: number;
    passed: number;
    failed: number;
    cases: Array<{ id: string; status: string; subVectors: unknown[] }>;
  };
  assert.equal(parsed.total, 1);
  assert.equal(parsed.cases.length, 1);
  assert.equal(parsed.cases[0]?.id, "B01");
  assert.ok(parsed.cases[0]?.status === "PASS" || parsed.cases[0]?.status === "RED");
  assert.ok(Array.isArray(parsed.cases[0]?.subVectors) && parsed.cases[0]!.subVectors.length >= 1);
});
