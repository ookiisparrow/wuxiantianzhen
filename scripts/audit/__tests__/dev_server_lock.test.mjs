import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { acquireDevDataDirLock, isPidAlive } from "../../dev-server.ts";
import { CrossWorktreeLockTimeoutError, withCrossWorktreeLock } from "../../run-verify.mjs";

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

test("BP14-C1: withCrossWorktreeLock serializes stale reaping behind .reap.lock and recovers dead .reap.lock", async () => {
  const dir = makeTmpDir("wxtz-verify-reap-mutex-");
  const lockPath = path.join(dir, "verify.lock");
  const reapLockPath = `${lockPath}.reap.lock`;
  try {
    const deadPid = await getDeadPid();
    const deadPayload = JSON.stringify({ pid: deadPid, nonce: "dead-holder", startedAtMs: Date.now() - 10_000 });
    fs.writeFileSync(lockPath, deadPayload, "utf8");
    fs.writeFileSync(reapLockPath, JSON.stringify({ pid: process.pid, nonce: "live-reaper", startedAtMs: Date.now() }), "utf8");

    assert.throws(
      () => withCrossWorktreeLock(lockPath, () => {}, { maxWaitMs: 60, pollMs: 10 }),
      (err) => err instanceof CrossWorktreeLockTimeoutError && err.code === "LOCK_TIMEOUT",
    );
    assert.equal(fs.readFileSync(lockPath, "utf8"), deadPayload, "live .reap.lock must block stale-lock reaping");

    fs.writeFileSync(reapLockPath, JSON.stringify({ pid: deadPid, nonce: "dead-reaper", startedAtMs: Date.now() - 10_000 }), "utf8");
    let ran = false;
    withCrossWorktreeLock(lockPath, () => {
      ran = true;
      assert.equal(fs.existsSync(reapLockPath), false, ".reap.lock must be released before entering critical section");
    }, { maxWaitMs: 250, pollMs: 10 });
    assert.equal(ran, true);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(reapLockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BP14-C1: withCrossWorktreeLock restores live lock when vacant and preserves reapPath on restore EEXIST (#224)", () => {
  const dir = makeTmpDir("wxtz-verify-reap-restore-");
  const lockPath = path.join(dir, "verify.lock");
  try {
    const originalLivePayload = JSON.stringify({ pid: 424242, nonce: "live-orig", startedAtMs: Date.now() });
    fs.writeFileSync(lockPath, originalLivePayload, "utf8");

    // Case 1: lock flips dead->live while lockPath is vacant => original lock is restored and reapPath cleaned up
    let calls1 = 0;
    assert.throws(
      () => withCrossWorktreeLock(lockPath, () => {}, {
        maxWaitMs: 40,
        pollMs: 10,
        isPidAlive: (pid) => pid === 424242 && ++calls1 > 1,
      }),
      (err) => err instanceof CrossWorktreeLockTimeoutError && err.code === "LOCK_TIMEOUT",
    );
    assert.equal(fs.readFileSync(lockPath, "utf8"), originalLivePayload);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes(".reap-")), []);

    // Case 2: lock flips dead->live after an external contender occupies lockPath => reapPath MUST be preserved
    const contenderPayload = JSON.stringify({ pid: process.pid, nonce: "external-contender", startedAtMs: Date.now() });
    let calls2 = 0;
    assert.throws(
      () => withCrossWorktreeLock(lockPath, () => {}, {
        maxWaitMs: 40,
        pollMs: 10,
        warn: () => {},
        isPidAlive: (pid) => {
          if (pid === 424242) {
            calls2 += 1;
            if (calls2 === 2) {
              fs.writeFileSync(lockPath, contenderPayload, "utf8");
              return true;
            }
            return calls2 > 2;
          }
          return true;
        },
      }),
      (err) => err instanceof CrossWorktreeLockTimeoutError && err.code === "LOCK_TIMEOUT",
    );
    assert.equal(fs.readFileSync(lockPath, "utf8"), contenderPayload);
    const preserved = fs.readdirSync(dir).filter((n) => n.startsWith("verify.lock.reap-"));
    assert.equal(preserved.length, 1, `expected preserved reapPath diagnostic file, got: ${JSON.stringify(preserved)}`);
    assert.equal(fs.readFileSync(path.join(dir, preserved[0]), "utf8"), originalLivePayload);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BP14-C1: acquireDevDataDirLock respects .reap.lock, recovers dead .reap.lock, and reaps symlinks safely", async () => {
  const dir = makeTmpDir("wxtz-dev-reap-mutex-");
  const lockPath = path.join(dir, "db.json.lock");
  const reapLockPath = `${lockPath}.reap.lock`;
  try {
    const deadPid = await getDeadPid();
    fs.writeFileSync(lockPath, `${deadPid}\n`, { encoding: "utf8", mode: 0o600 });
    fs.writeFileSync(reapLockPath, JSON.stringify({ pid: process.pid, nonce: "live-reaper", startedAtMs: Date.now() }), "utf8");

    const blocked = acquireDevDataDirLock(dir, process.pid, Date.now, { maxReapWaitMs: 50 });
    assert.equal(blocked.acquired, false);
    assert.equal(fs.readFileSync(lockPath, "utf8").trim(), String(deadPid), "live .reap.lock must block stale reap");

    fs.writeFileSync(reapLockPath, JSON.stringify({ pid: deadPid, nonce: "dead-reaper", startedAtMs: Date.now() - 10_000 }), "utf8");
    const acquired = acquireDevDataDirLock(dir, process.pid, Date.now, { maxReapWaitMs: 250 });
    assert.equal(acquired.acquired, true);
    assert.equal(fs.existsSync(reapLockPath), false);
    acquired.release();

    const target = path.join(dir, "do-not-delete.txt");
    fs.writeFileSync(target, "keep", "utf8");
    fs.symlinkSync(target, lockPath);
    const afterSymlink = acquireDevDataDirLock(dir, process.pid);
    assert.equal(afterSymlink.acquired, true);
    assert.equal(fs.readFileSync(target, "utf8"), "keep");
    afterSymlink.release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BP14-C1: acquireDevDataDirLock preserves reapPath when restore fails with EEXIST", () => {
  const dir = makeTmpDir("wxtz-dev-reap-preserve-");
  const lockPath = path.join(dir, "db.json.lock");
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    fs.writeFileSync(lockPath, "424242\n", "utf8");
    let calls = 0;
    const res = acquireDevDataDirLock(dir, process.pid, Date.now, {
      maxReapWaitMs: 200,
      isPidAlive: (pid) => {
        if (pid === 424242) {
          calls += 1;
          if (calls === 2) {
            fs.writeFileSync(lockPath, `${process.pid}\n`, "utf8");
            return true;
          }
          return calls > 2;
        }
        return true;
      },
    });
    assert.equal(res.acquired, false);
    assert.equal(fs.readFileSync(lockPath, "utf8").trim(), String(process.pid));
    const preserved = fs.readdirSync(dir).filter((n) => n.startsWith("db.json.lock.reap-"));
    assert.equal(preserved.length, 1, `expected preserved reapPath, got: ${JSON.stringify(preserved)}`);
    assert.equal(fs.readFileSync(path.join(dir, preserved[0]), "utf8"), "424242\n");
  } finally {
    console.warn = origWarn;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BP14-C1 interrogate regressions: non-numeric JSON pid, release/reap race, NaN opts, and reap_busy log", () => {
  const dir = makeTmpDir("wxtz-bp14-c1-interrogate-");
  const lockPath = path.join(dir, "verify.lock");
  const reapLockPath = `${lockPath}.reap.lock`;
  const devLockPath = path.join(dir, "db.json.lock");
  const devReapLockPath = `${devLockPath}.reap.lock`;
  const oldTime = new Date(Date.now() - 60_000);
  const origWarn = console.warn;
  const origLog = console.log;
  const logs = [];
  console.warn = () => {};
  console.log = (...args) => { logs.push(args.join(" ")); };
  try {
    // 1. Non-numeric JSON pid (true / [1] / " 1 ") must NOT coerce to PID 1
    for (const raw of ['{"pid":true}', '{"pid":[1]}', '{"pid":" 1 "}']) {
      fs.writeFileSync(reapLockPath, raw, "utf8");
      fs.utimesSync(reapLockPath, oldTime, oldTime);
      let ran = false;
      withCrossWorktreeLock(lockPath, () => { ran = true; }, { maxWaitMs: 120, pollMs: 10 });
      assert.equal(ran, true, `expected aged corrupt reap.lock ${raw} to be reaped`);

      fs.writeFileSync(devReapLockPath, raw, "utf8");
      fs.utimesSync(devReapLockPath, oldTime, oldTime);
      const devLock = acquireDevDataDirLock(dir, process.pid, Date.now, { maxReapWaitMs: 120 });
      assert.equal(devLock.acquired, true, `expected aged corrupt dev reap.lock ${raw} to be reaped`);
      devLock.release();
    }
    fs.writeFileSync(lockPath, '{"pid":true}', "utf8");
    fs.utimesSync(lockPath, oldTime, oldTime);
    let ranOuter = false;
    withCrossWorktreeLock(lockPath, () => { ranOuter = true; }, { maxWaitMs: 120, pollMs: 10, corruptGraceMs: 1_000 });
    assert.equal(ranOuter, true, "expected aged corrupt verify.lock {pid:true} to be reaped");

    // 2. release() during reap-restore race must not latch released=true while .reap.lock is busy
    const first = acquireDevDataDirLock(dir, process.pid);
    assert.equal(first.acquired, true);
    let checks = 0;
    const reaper = acquireDevDataDirLock(dir, process.pid + 1, Date.now, {
      maxReapWaitMs: 120,
      isPidAlive: () => {
        checks += 1;
        if (checks === 2) {
          first.release();
          return true;
        }
        return checks > 2;
      },
    });
    assert.equal(reaper.acquired, false);
    assert.equal(fs.existsSync(devLockPath), true, "restored lock stays alive until holder releases after reap");
    first.release();
    assert.equal(fs.existsSync(devLockPath), false, "post-reap release() must unlink restored live lock");

    // 3. NaN options fall back to defaults instead of spinning or failing on an empty dir
    fs.writeFileSync(reapLockPath, '{"pid":"bad"}', "utf8");
    fs.utimesSync(reapLockPath, oldTime, oldTime);
    let nanRan = false;
    withCrossWorktreeLock(lockPath, () => { nanRan = true; }, {
      maxWaitMs: Number.NaN,
      pollMs: Number.NaN,
      reapCorruptGraceMs: Number.NaN,
    });
    assert.equal(nanRan, true);

    // 4. withCrossWorktreeLock emits "reap mutex busy" log instead of silently blocking full maxWaitMs
    fs.writeFileSync(reapLockPath, JSON.stringify({ pid: process.pid, nonce: "live", startedAtMs: Date.now() }), "utf8");
    logs.length = 0;
    assert.throws(
      () => withCrossWorktreeLock(lockPath, () => {}, { maxWaitMs: 100, pollMs: 10 }),
      (err) => err instanceof CrossWorktreeLockTimeoutError && err.code === "LOCK_TIMEOUT",
    );
    assert.ok(logs.some((l) => l.includes("reap mutex busy")), `expected reap mutex busy log, got: ${JSON.stringify(logs)}`);
  } finally {
    console.warn = origWarn;
    console.log = origLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
