import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildAdminAuthHeaders,
  buildDevServerArgs,
  buildPhoneCodeLoginBody,
} from "../../verify-mp-devtools.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DEV_SERVER_SCRIPT = path.join(REPO_ROOT, "scripts/dev-server.ts");
const VERIFY_SCRIPT_PATH = path.join(REPO_ROOT, "scripts/verify-mp-devtools.mjs");
const PKG_JSON_PATH = path.join(REPO_ROOT, "package.json");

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

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  try {
    await waitForExit(child, 5_000);
  } catch {
    child.kill("SIGKILL");
    await waitForExit(child, 3_000);
  }
}

async function waitForInstanceDoctor(instanceFile, runId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(instanceFile)) {
      try {
        const meta = JSON.parse(fs.readFileSync(instanceFile, "utf8"));
        const doc = await (await fetch(`${meta.baseUrl}/__doctor`)).json();
        if (doc?.ok && doc?.runId === runId) return { meta, doc };
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for dev-server instance ${runId}`);
}

test("buildDevServerArgs always enforces --strict-auth and validates required options", () => {
  const args = buildDevServerArgs({ runId: "strict-check-1", dataDir: "/tmp/wxtz-strict-1" });
  assert.ok(args.includes("--strict-auth"));
  assert.ok(args.includes("--mock-ports"));
  assert.ok(args.includes("--reset"));
  assert.equal(args[args.indexOf("--run-id") + 1], "strict-check-1");
  assert.equal(args[args.indexOf("--data-dir") + 1], "/tmp/wxtz-strict-1");
  assert.equal(args[args.indexOf("--port") + 1], "0");
  assert.equal(args[args.indexOf("--host") + 1], "127.0.0.1");

  const forced = buildDevServerArgs({
    runId: "strict-forced",
    dataDir: "/tmp/wxtz-strict-2",
    reset: false,
    mockPorts: false,
    strictAuth: false,
  });
  assert.ok(forced.includes("--strict-auth"));
  assert.equal(forced.includes("--reset"), false);
  assert.equal(forced.includes("--mock-ports"), false);

  assert.throws(() => buildDevServerArgs({ runId: "../bad", dataDir: "/tmp/x" }), /Invalid --run-id/);
  assert.throws(() => buildDevServerArgs({ runId: "good", dataDir: "" }), /Invalid --data-dir/);
});

test("buildAdminAuthHeaders and buildPhoneCodeLoginBody reject missing tokens and plaintext phones", () => {
  assert.deepEqual(buildAdminAuthHeaders("jwt_signed_token"), {
    "Content-Type": "application/json",
    Authorization: "Bearer jwt_signed_token",
  });
  assert.throws(() => buildAdminAuthHeaders(""), /Missing signed adminToken/);

  const buyerBody = buildPhoneCodeLoginBody("mp-buyer", "oid_b_demo_01", "wx_phone_13955556666");
  assert.deepEqual(buyerBody, {
    action: "auth.login",
    app: "mp-buyer",
    openid: "oid_b_demo_01",
    payload: { phoneCode: "wx_phone_13955556666" },
  });
  assert.equal("phone" in buyerBody.payload, false);

  const weaverBody = buildPhoneCodeLoginBody("mp-weaver", "oid_w_new_1213", "wx_phone_13900001213", "本地测试报名");
  assert.deepEqual(weaverBody, {
    action: "auth.login",
    app: "mp-weaver",
    openid: "oid_w_new_1213",
    payload: { phoneCode: "wx_phone_13900001213", nickname: "本地测试报名" },
  });

  assert.throws(() => buildPhoneCodeLoginBody("mp-buyer", "oid_1", "13955556666"), /Invalid phoneCode/);
  assert.throws(() => buildPhoneCodeLoginBody("admin", "oid_1", "wx_phone_13955556666"), /Invalid app/);
  assert.throws(() => buildPhoneCodeLoginBody("mp-weaver", "", "wx_phone_13955556666"), /Missing openid/);
});

test("package.json exposes verify:mp and verify:e2e scripts with expected commands", () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_JSON_PATH, "utf8"));
  assert.equal(pkg.scripts["verify:mp"], "node scripts/verify-mp-devtools.mjs");
  assert.equal(pkg.scripts["verify:e2e"], "node scripts/link-workspaces.mjs && node scripts/verify-four-end-e2e.ts");
});

test("verify-mp-devtools source uses strict-auth helpers and avoids plaintext phone login fallbacks", () => {
  const src = fs.readFileSync(VERIFY_SCRIPT_PATH, "utf8");
  assert.match(src, /buildDevServerArgs\(/);
  assert.match(src, /buildAdminAuthHeaders\(/);
  assert.match(src, /buildPhoneCodeLoginBody\(/);
  assert.match(src, /ready\.doc\.strictAuth !== true/);
  assert.equal(src.includes(".demo-addr-btn"), false);
  assert.equal(src.includes("adminToken: ADMIN_TOKEN"), false);
  assert.equal(/\bpayload\s*:\s*\{\s*phone\s*:/.test(src), false);
});

test("dev-server started with buildDevServerArgs enforces strict-auth on plaintext phone login and accepts phoneCode + Bearer JWT", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-verify-strict-"));
  const runId = "strict-smoke";
  const instanceFile = path.join(dataDir, "instance.json");
  let child = null;
  try {
    child = spawn(
      process.execPath,
      buildDevServerArgs({ serverScript: DEV_SERVER_SCRIPT, runId, dataDir, port: 0, host: "127.0.0.1", reset: true, mockPorts: true }),
      { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    const { meta, doc } = await waitForInstanceDoctor(instanceFile, runId);
    assert.equal(doc.strictAuth, true);

    const plaintextRes = await (await fetch(meta.apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "auth.login",
        app: "mp-buyer",
        openid: "oid_plaintext_blocked",
        payload: { phone: "13900009999" },
      }),
    })).json();
    assert.equal(plaintextRes.ok, false);
    assert.equal(plaintextRes.code, "FORBIDDEN");

    const buyerLogin = await (await fetch(meta.apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildPhoneCodeLoginBody("mp-buyer", "oid_b_demo_01", "wx_phone_13955556666")),
    })).json();
    assert.equal(buyerLogin.ok, true);

    const addrRes = await (await fetch(meta.apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "buyer.saveAddress",
        app: "mp-buyer",
        openid: "oid_b_demo_01",
        payload: {
          contactName: "陈买家",
          contactPhone: "13955556666",
          province: "浙江省",
          city: "杭州市",
          district: "西湖区",
          detail: "文三路 99 号",
          isDefault: true,
        },
      }),
    })).json();
    assert.equal(addrRes.ok, true);
    assert.ok(addrRes.data?._id);

    const weaverLogin = await (await fetch(meta.apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildPhoneCodeLoginBody("mp-weaver", "oid_w_new_1213", "wx_phone_13900001213", "本地测试报名")),
    })).json();
    assert.equal(weaverLogin.ok, true);

    const unauthAdmin = await (await fetch(meta.apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "admin.setConfig", payload: { key: "dispatch", value: { dispatchStart: "00:00", dispatchEnd: "23:59" } } }),
    })).json();
    assert.equal(unauthAdmin.ok, false);
    assert.equal(unauthAdmin.code, "FORBIDDEN");

    const adminRes = await (await fetch(meta.apiUrl, {
      method: "POST",
      headers: buildAdminAuthHeaders(meta.adminToken),
      body: JSON.stringify({ action: "admin.setConfig", payload: { key: "dispatch", value: { dispatchStart: "00:00", dispatchEnd: "23:59" } } }),
    })).json();
    assert.equal(adminRes.ok, true);
  } finally {
    await stopChild(child);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
