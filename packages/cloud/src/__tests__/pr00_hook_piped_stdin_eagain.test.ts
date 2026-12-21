import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function runHookWithChunkedStdin(
  scriptRelPath: string,
  payloadText: string,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(ROOT, scriptRelPath);
    const child = spawn(process.execPath, [scriptPath], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (exitCode) => {
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });

    const splitIdx = Math.max(1, Math.floor(payloadText.length / 2));
    child.stdin.write(payloadText.slice(0, splitIdx));
    setTimeout(() => {
      child.stdin.end(payloadText.slice(splitIdx));
    }, 30);
  });
}

test("pre-commit-verify-guard handles delayed chunked piped stdin without EAGAIN", async () => {
  const allowPayload = JSON.stringify({
    cwd: ROOT,
    toolCall: { name: "run_command", args: { CommandLine: "git status --short" } },
  });
  const allowRes = await runHookWithChunkedStdin("scripts/hooks/pre-commit-verify-guard.mjs", allowPayload);
  assert.equal(allowRes.exitCode, 0, allowRes.stderr);
  assert.deepEqual(JSON.parse(allowRes.stdout.trim()), { decision: "allow" });

  const denyPayload = JSON.stringify({
    cwd: ROOT,
    toolCall: { name: "run_command", args: { CommandLine: "git commit --no-verify -m test" } },
  });
  const denyRes = await runHookWithChunkedStdin("scripts/hooks/pre-commit-verify-guard.mjs", denyPayload);
  assert.equal(denyRes.exitCode, 0, denyRes.stderr);
  const denyJson = JSON.parse(denyRes.stdout.trim()) as { decision: string; reason?: string };
  assert.equal(denyJson.decision, "deny");
  assert.match(denyJson.reason ?? "", /--no-verify/);
  assert.doesNotMatch(denyJson.reason ?? "", /EAGAIN/);
});

test("turn-snapshot-guard and stop-complex-diff-guard handle delayed chunked piped stdin", async () => {
  const tmpArtifactDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-hook-stdin-"));
  try {
    const preInvPayload = JSON.stringify({
      cwd: ROOT,
      invocationNum: 0,
      conversationId: "conv-pr00-test",
      artifactDirectoryPath: tmpArtifactDir,
    });
    const preInvRes = await runHookWithChunkedStdin("scripts/hooks/turn-snapshot-guard.mjs", preInvPayload);
    assert.equal(preInvRes.exitCode, 0, preInvRes.stderr);
    assert.deepEqual(JSON.parse(preInvRes.stdout.trim()), {});
    const snapPath = path.join(tmpArtifactDir, "scratch", ".stop-guard-turn.json");
    assert.equal(fs.existsSync(snapPath), true);

    const stopPayload = JSON.stringify({
      cwd: ROOT,
      conversationId: "conv-pr00-test",
      artifactDirectoryPath: tmpArtifactDir,
      terminationReason: "NO_TOOL_CALL",
    });
    const stopRes = await runHookWithChunkedStdin("scripts/hooks/stop-complex-diff-guard.mjs", stopPayload);
    assert.equal(stopRes.exitCode, 0, stopRes.stderr);
    const stopJson = JSON.parse(stopRes.stdout.trim()) as { decision: string; reason?: string };
    assert.equal(stopJson.decision, "allow");
  } finally {
    fs.rmSync(tmpArtifactDir, { recursive: true, force: true });
  }
});

test("pre-push-guard reads delayed chunked piped stdin and rejects protected branch push", async () => {
  const pushLine = "refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000\n";
  const res = await runHookWithChunkedStdin("scripts/pre-push-guard.mjs", pushLine);
  assert.equal(res.exitCode, 1);
  assert.match(res.stderr, /禁止直推或删除受保护分支/);
  assert.doesNotMatch(res.stderr, /EAGAIN/);
});
