import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  getRunPaths,
  isPidAlive,
  killPidOrGroup,
  launchDevServer,
  parseArgs,
  probeWorkstationHealth,
  terminateProcessGroup,
} from "../../../.agents/skills/verify-wxtz/scripts/control-wxtz.mjs";

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntilDead(pid, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 30));
  }
  return !isPidAlive(pid);
}

function startMockHttpServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object") {
        server.close();
        return reject(new Error("Missing bound port"));
      }
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test("parseArgs and getRunPaths isolate dev-server and workstation directories", () => {
  const parsed = parseArgs(["workstation", "status", "--run-id", "alpha_1", "--ws-url", "http://127.0.0.1:4999", "--allow-offline"]);
  assert.deepEqual(parsed._, ["workstation", "status"]);
  assert.equal(parsed["run-id"], "alpha_1");
  assert.equal(parsed["ws-url"], "http://127.0.0.1:4999");
  assert.equal(parsed["allow-offline"], "true");

  const paths = getRunPaths("alpha_1");
  assert.equal(paths.dataDir, "/tmp/wxtz-verify-alpha_1");
  assert.equal(paths.wsDir, "/tmp/wxtz-verify-alpha_1-ws");
  assert.equal(paths.wsInstanceFile, "/tmp/wxtz-verify-alpha_1-ws/ws.json");
  assert.throws(() => getRunPaths("../escape"), /valid --run-id/);
});

test("killPidOrGroup targets process group first and falls back to single PID", () => {
  const calls = [];
  const okGroup = killPidOrGroup(4321, "SIGTERM", (pid, sig) => {
    calls.push([pid, sig]);
  });
  assert.equal(okGroup, true);
  assert.deepEqual(calls, [[-4321, "SIGTERM"]]);

  const fallbackCalls = [];
  const okFallback = killPidOrGroup(5432, "SIGKILL", (pid, sig) => {
    fallbackCalls.push([pid, sig]);
    if (pid < 0) {
      const err = new Error("no group");
      err.code = "ESRCH";
      throw err;
    }
  });
  assert.equal(okFallback, true);
  assert.deepEqual(fallbackCalls, [[-5432, "SIGKILL"], [5432, "SIGKILL"]]);

  const missing = killPidOrGroup(6543, "SIGTERM", () => {
    const err = new Error("gone");
    err.code = "ESRCH";
    throw err;
  });
  assert.equal(missing, false);
});

test("terminateProcessGroup escalates from SIGTERM to SIGKILL when process stays alive", async () => {
  const signals = [];
  let forceKilled = false;
  const res = await terminateProcessGroup(7777, {
    graceMs: 60,
    pollMs: 20,
    isPidAliveFn: () => !forceKilled,
    killFn: (pid, sig) => {
      signals.push([pid, sig]);
      if (sig === "SIGKILL") forceKilled = true;
    },
  });
  assert.deepEqual(res, { killed: true, forced: true });
  assert.equal(signals[0][0], -7777);
  assert.equal(signals[0][1], "SIGTERM");
  assert.ok(signals.some(([pid, sig]) => pid === -7777 && sig === "SIGKILL"));
});

test("launchDevServer cleans up detached child and process group on readiness timeout", async () => {
  const dir = makeTmpDir("wxtz-ctrl-timeout-");
  const pidFile = path.join(dir, "pids.json");
  const dummyServer = path.join(dir, "hang.mjs");
  fs.writeFileSync(
    dummyServer,
    [
      'import { spawn } from "node:child_process";',
      'import fs from "node:fs";',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parentPid: process.pid, childPid: child.pid }));`,
      "setInterval(() => {}, 1000);",
    ].join("\n"),
    "utf8",
  );
  const paths = {
    dataDir: path.join(dir, "data"),
    instanceFile: path.join(dir, "data", "instance.json"),
    dbFile: path.join(dir, "data", "db.json"),
    logFile: path.join(dir, "data", "server.log"),
    artifactsDir: path.join(dir, "artifacts"),
  };

  let recorded = null;
  try {
    await assert.rejects(
      () =>
        launchDevServer({
          runId: "timeout_test",
          paths,
          serverScript: dummyServer,
          serverArgs: [],
          skipLinkWorkspaces: true,
          timeoutMs: 400,
          pollMs: 40,
          terminateGraceMs: 400,
        }),
      /Timed out waiting for dev-server \(timeout_test\)/,
    );
    assert.equal(fs.existsSync(pidFile), true);
    recorded = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    assert.equal(await waitUntilDead(recorded.parentPid, 2_000), true);
    assert.equal(await waitUntilDead(recorded.childPid, 2_000), true);
  } finally {
    if (recorded) {
      await terminateProcessGroup(recorded.parentPid, { graceMs: 300 }).catch(() => {});
      await terminateProcessGroup(recorded.childPid, { graceMs: 300 }).catch(() => {});
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("launchDevServer fails fast on early child exit without waiting full timeout", async () => {
  const dir = makeTmpDir("wxtz-ctrl-early-");
  const crashScript = path.join(dir, "crash.mjs");
  fs.writeFileSync(crashScript, 'console.error("boom-early"); process.exit(7);\n', "utf8");
  const paths = {
    dataDir: path.join(dir, "data"),
    instanceFile: path.join(dir, "data", "instance.json"),
    dbFile: path.join(dir, "data", "db.json"),
    logFile: path.join(dir, "data", "server.log"),
    artifactsDir: path.join(dir, "artifacts"),
  };

  try {
    const startedAt = Date.now();
    await assert.rejects(
      () =>
        launchDevServer({
          runId: "early_exit_test",
          paths,
          serverScript: crashScript,
          serverArgs: [],
          skipLinkWorkspaces: true,
          timeoutMs: 8_000,
          pollMs: 30,
          terminateGraceMs: 300,
        }),
      /exited early \(code=7[\s\S]*boom-early/,
    );
    const maxEarlyExitMs = process.env.CI ? 7_500 : 2_500;
    assert.ok(Date.now() - startedAt < maxEarlyExitMs, "early exit should not wait for full launch timeout");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("probeWorkstationHealth checks /health, custom healthPath, and token-authenticated status", async () => {
  const expectedToken = "ws-secret-token";
  const mock = await startMockHttpServer((req, res) => {
    const reqUrl = req.url || "/";
    if (reqUrl === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: "ok", authRequired: true }));
      return;
    }
    if (reqUrl === "/api/workstation/health") {
      if (req.headers["x-workstation-token"] !== expectedToken) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, message: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: "healthy" }));
      return;
    }
    if (reqUrl === "/api/workstation/status") {
      if (req.headers["x-workstation-token"] !== expectedToken) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, message: "bad token" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          data: { running: false, phase: "idle", cloudEnvStage: "local", exceptions: [{ id: "e1" }], riskPaused: null },
        }),
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, message: "not found" }));
  });

  try {
    const bare = await probeWorkstationHealth({ baseUrl: mock.url });
    assert.equal(bare.ok, true);
    assert.equal(bare.health.http, 200);
    assert.equal(bare.health.body.status, "ok");

    const full = await probeWorkstationHealth({ baseUrl: mock.url, token: expectedToken });
    assert.equal(full.ok, true);
    assert.equal(full.status.ok, true);
    assert.equal(full.status.phase, "idle");
    assert.equal(full.status.cloudEnvStage, "local");
    assert.equal(full.status.exceptionsCount, 1);

    const customOk = await probeWorkstationHealth({
      baseUrl: mock.url,
      healthPath: "/api/workstation/health",
      token: expectedToken,
    });
    assert.equal(customOk.ok, true);
    assert.equal(customOk.healthUrl, `${mock.url}/api/workstation/health`);

    const badToken = await probeWorkstationHealth({ baseUrl: mock.url, token: "wrong-token" });
    assert.equal(badToken.ok, false);
    assert.equal(badToken.health.ok, true);
    assert.equal(badToken.status.ok, false);
    assert.equal(badToken.status.http, 401);

    const missingRoute = await probeWorkstationHealth({ baseUrl: mock.url, healthPath: "/no-such-route" });
    assert.equal(missingRoute.ok, false);
    assert.equal(missingRoute.health.http, 404);
  } finally {
    await mock.close();
  }
});
