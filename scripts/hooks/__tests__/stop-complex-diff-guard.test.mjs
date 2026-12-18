import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isSubagentTranscript } from "../stop-complex-diff-guard.mjs";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-stop-guard-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("isSubagentTranscript parses >4KB line-1 SYSTEM_MESSAGE (including multi-byte UTF-8 across 4096 boundary)", () => {
  withTempDir((dir) => {
    const file = path.join(dir, "subagent-large.jsonl");
    const line1 = JSON.stringify({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: `织${"甲".repeat(2500)}-${"x".repeat(2000)}`,
    });
    assert.ok(Buffer.byteLength(line1, "utf8") > 8192);
    fs.writeFileSync(file, `${line1}\n{"source":"USER","type":"USER_MESSAGE"}\n`, "utf8");
    assert.equal(isSubagentTranscript(file), true);
  });
});

test("isSubagentTranscript returns false for >4KB non-SYSTEM line-1, empty files, and >512KB unterminated lines", () => {
  withTempDir((dir) => {
    const nonSystem = path.join(dir, "user-large.jsonl");
    const userLine = JSON.stringify({
      step_index: 0,
      source: "USER",
      type: "USER_MESSAGE",
      content: "y".repeat(6000),
    });
    assert.ok(Buffer.byteLength(userLine, "utf8") > 4096);
    fs.writeFileSync(nonSystem, `${userLine}\n`, "utf8");
    assert.equal(isSubagentTranscript(nonSystem), false);

    const empty = path.join(dir, "empty.jsonl");
    fs.writeFileSync(empty, "", "utf8");
    assert.equal(isSubagentTranscript(empty), false);

    const oversized = path.join(dir, "oversized.jsonl");
    const hugeLine = JSON.stringify({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: "z".repeat(520 * 1024),
    });
    fs.writeFileSync(oversized, `${hugeLine}\n`, "utf8");
    assert.equal(isSubagentTranscript(oversized), false);
  });
});

test("isSubagentTranscript parses single-line SYSTEM_MESSAGE without trailing newline", () => {
  withTempDir((dir) => {
    const noNewline = path.join(dir, "single.jsonl");
    const line = JSON.stringify({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: "a".repeat(5000),
    });
    fs.writeFileSync(noNewline, line, "utf8");
    assert.equal(isSubagentTranscript(noNewline), true);
  });
});
