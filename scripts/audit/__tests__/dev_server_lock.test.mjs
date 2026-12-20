import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { acquireDevDataDirLock, isPidAlive } from "../../dev-server.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DEV_SERVER_SCRIPT = path.join(REPO_ROOT, "scripts/dev-server.ts");

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getDeadPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    const pid = child.pid;
    child.on("error", reject);
    child.on("exit", () => {
      if (!pid) return reject(new Error("Missing child pid"));
      resolve(pid);
    });
  });
}

function waitForExit(child, timeoutMs = 5_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Child ${child.pid} did not exit within ${timeoutMs}ms`)), timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function spawnDevServer(dataDir) {
  return spawn(
    process.execPath,
    [DEV_SERVER_SCRIPT, "--port", "0", "--host", "127.0.0.1", "--data-dir", dataDir, "--mock-ports"],
    { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
}

function waitForReady(child, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`dev-server did not become READY:\nstdout=${stdout}\nstderr=${stderr}`)), timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.includes("[wxtz-dev] READY ")) {
        clearTimeout(timer);
        resolve({ stdout, stderr });
      }
    });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`dev-server exited early (code=${code}, signal=${signal}):\nstdout=${stdout}\nstderr=${stderr}`));
    });
  });
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  try {
    await waitForExit(child, 5_000);
  } catch {
    child.kill("SIGKILL");
    await waitForExit(child, 3_000);
  }
}

test("acquireDevDataDirLock denies live-PID contention without altering lockfile", () => {
  const dir = makeTmpDir("wxtz-dev-lock-live-");
  try {
    const first = acquireDevDataDirLock(dir, process.pid);
    assert.equal(first.acquired, true);
    assert.equal(first.lockPath, path.join(dir, "db.json.lock"));
    assert.equal(fs.readFileSync(first.lockPath, "utf8").trim(), String(process.pid));

    const second = acquireDevDataDirLock(dir, process.pid + 100_000);
    assert.equal(second.acquired, false);
    assert.equal(second.lockPath, first.lockPath);
    assert.equal(second.holderPid, process.pid);
    assert.equal(fs.readFileSync(first.lockPath, "utf8").trim(), String(process.pid));

    first.release();
    assert.equal(fs.existsSync(first.lockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("acquireDevDataDirLock reclaims stale lock held by a dead PID", async () => {
  const dir = makeTmpDir("wxtz-dev-lock-stale-");
  try {
    const deadPid = await getDeadPid();
    assert.equal(isPidAlive(deadPid), false);
    const lockPath = path.join(dir, "db.json.lock");
    fs.writeFileSync(lockPath, `${deadPid}\n`, { encoding: "utf8", mode: 0o600 });

    const acquired = acquireDevDataDirLock(dir, process.pid);
    assert.equal(acquired.acquired, true);
    assert.equal(acquired.lockPath, lockPath);
    assert.equal(fs.readFileSync(lockPath, "utf8").trim(), String(process.pid));

    acquired.release();
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("release removes lockfile cleanly, is idempotent, and leaves replacement lock intact", () => {
  const dir = makeTmpDir("wxtz-dev-lock-release-");
  try {
    const first = acquireDevDataDirLock(dir, process.pid);
    assert.equal(first.acquired, true);
    first.release();
    assert.equal(fs.existsSync(first.lockPath), false);
    assert.doesNotThrow(() => first.release());

    const second = acquireDevDataDirLock(dir, process.pid);
    assert.equal(second.acquired, true);
    first.release();
    assert.equal(fs.existsSync(second.lockPath), true);
    assert.equal(fs.readFileSync(second.lockPath, "utf8").trim(), String(process.pid));

    second.release();
    assert.equal(fs.existsSync(second.lockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("second dev-server process exits non-zero on locked data-dir without corrupting db.json", async () => {
  const dir = makeTmpDir("wxtz-dev-lock-spawn-");
  const dbPath = path.join(dir, "db.json");
  const lockPath = path.join(dir, "db.json.lock");
  let first = null;
  let second = null;
  try {
    first = spawnDevServer(dir);
    const firstPid = first.pid;
    assert.ok(firstPid && firstPid > 0);
    await waitForReady(first);

    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(fs.readFileSync(lockPath, "utf8").trim(), String(firstPid));
    const dbBefore = fs.readFileSync(dbPath, "utf8");
    const parsedBefore = JSON.parse(dbBefore);
    assert.ok(parsedBefore && typeof parsedBefore.collections === "object");

    second = spawnDevServer(dir);
    const secondPid = second.pid;
    assert.ok(secondPid && secondPid > 0);
    let secondStderr = "";
    second.stderr.on("data", (chunk) => { secondStderr += String(chunk); });
    const exitInfo = await waitForExit(second, 10_000);

    assert.notEqual(exitInfo.code, 0);
    assert.match(secondStderr, new RegExp(String(firstPid)));
    assert.ok(secondStderr.includes(dir), `Expected stderr to include data-dir ${dir}, got: ${secondStderr}`);
    assert.equal(fs.readFileSync(dbPath, "utf8"), dbBefore);
    assert.equal(fs.readFileSync(lockPath, "utf8").trim(), String(firstPid));
    assert.equal(isPidAlive(secondPid), false);

    await stopChild(first);
    assert.equal(isPidAlive(firstPid), false);
    assert.equal(fs.existsSync(lockPath), false);

    const afterStop = acquireDevDataDirLock(dir, process.pid);
    assert.equal(afterStop.acquired, true);
    afterStop.release();
  } finally {
    if (second) await stopChild(second);
    if (first) await stopChild(first);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
