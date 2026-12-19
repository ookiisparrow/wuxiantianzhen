import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const [coreMod, viewsMod, consoleMod, daemonMod] = await Promise.all([
  "../f3b3Core.js", "../f3b3Views.js", "../console.js", "../../../../scripts/manage-daemons.mjs",
].map((u) => import(new URL(u, import.meta.url).href)));

const { STATE, resetSensitiveAdminState } = coreMod;
const { renderAll } = viewsMod;
const { handleGlobalClick } = consoleMod;
const { evaluateHostPowerPolicy } = daemonMod;

const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdGVzdCIsInJvbGUiOiJhZG1pbiJ9.sig_test_123";
const jsonResp = (data: unknown, ok = true, status = 200) => ({ ok, status, text: async () => JSON.stringify(data) }) as Response;

function installMinimalDom() {
  const els = new Map<string, any>();
  const makeEl = (id: string) => {
    const cls = new Set<string>();
    const el: any = {
      id, innerHTML: "", textContent: "", value: "", disabled: false, className: "", open: false, style: {},
      classList: {
        add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c), contains: (c: string) => cls.has(c),
        toggle: (c: string, f?: boolean) => (f === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : f ? cls.add(c) : cls.delete(c)),
      },
      contains: () => false, focus: () => {}, close() { this.open = false; }, showModal() { this.open = true; },
      remove: () => els.delete(id), querySelector: () => null,
    };
    return els.set(id, el), el;
  };
  const appRoot = makeEl("appRoot");
  const toast = makeEl("toast");
  const toastText = makeEl("toastText");
  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = {
    body: makeEl("body"), activeElement: null, getElementById: (id: string) => els.get(id) ?? null,
    createElement: (t: string) => ({ tagName: t.toUpperCase(), click() {}, remove() {}, style: {} }),
  };
  return { appRoot, toast, toastText, makeEl, restore() { (globalThis as any).document = prevDoc; } };
}

test("evaluateHostPowerPolicy classifies macOS pmset -g sleep fixtures accurately", () => {
  const neverSleep = [
    "System-wide power settings:",
    "Currently in use:",
    " standby              0",
    " disksleep            0",
    " sleep                0 (sleep prevented by powerd)",
    " displaysleep         10",
  ].join("\n");
  assert.deepEqual(evaluateHostPowerPolicy(neverSleep), {
    ok: true,
    sleepMin: 0,
    diskSleepMin: 0,
    warning: "",
    fixCommand: "",
  });

  const willSleep = [
    "System-wide power settings:",
    "Currently in use:",
    " networkoversleep     0",
    " disksleep            10",
    " sleep                10",
    " displaysleep         5",
  ].join("\n");
  const risky = evaluateHostPowerPolicy(willSleep);
  assert.equal(risky.ok, false);
  assert.equal(risky.sleepMin, 10);
  assert.equal(risky.diskSleepMin, 10);
  assert.match(risky.warning, /10/);
  assert.equal(risky.fixCommand, "sudo pmset -c sleep 0 disksleep 0");

  const emptyPower = evaluateHostPowerPolicy("");
  assert.equal(emptyPower.ok, false);
  assert.equal(emptyPower.sleepMin, null);
  assert.equal(emptyPower.diskSleepMin, null);
  assert.match(emptyPower.warning, /pmset|无法解析/);
  assert.equal(emptyPower.fixCommand, "sudo pmset -c sleep 0 disksleep 0");
});

test("node scripts/doctor.mjs --prod validates prod cloudbaserc/AppID and detects remaining missing prod secrets/templates", () => {
  const res = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts/doctor.mjs"), "--prod"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      WXTZ_DEV_PORT: "39999",
    },
  });
  assert.notEqual(res.status, 0, "doctor --prod should exit non-zero when production secrets or templates remain unset");
  const out = `${res.stdout}\n${res.stderr}`;
  assert.match(out, /\[prod\] 云环境 ID.*cloud1-d8g0zdtwsc86f0ed8/);
  assert.match(out, /\[prod\] SCF 定时触发器.*5\/5/);
  assert.match(out, /\[prod\] 生产密钥/);
  assert.match(out, /\[prod\] 手机告警推送/);
  assert.match(out, /\[prod\] 织女端 AppID.*wx54503a5b14130683/);
  assert.match(out, /\[prod\] 织女端入口配置.*TPL_WEAVER_OFFER_PLACEHOLDER/);
});

test("f3b3Views.js, console.js and controllers pass node --check and expose mobile alert webhook controls & handlers", () => {
  const viewsPaths = [
    path.join(REPO_ROOT, "packages/admin/src/f3b3Views.js"),
    ...fs.readdirSync(path.join(REPO_ROOT, "packages/admin/src/views")).filter((f) => f.endsWith(".js")).sort().map((f) => path.join(REPO_ROOT, "packages/admin/src/views", f)),
  ];
  const consolePaths = [
    path.join(REPO_ROOT, "packages/admin/src/console.js"),
    ...fs.readdirSync(path.join(REPO_ROOT, "packages/admin/src/controllers")).filter((f) => f.endsWith(".js")).sort().map((f) => path.join(REPO_ROOT, "packages/admin/src/controllers", f)),
  ];
  for (const vp of viewsPaths) execFileSync(process.execPath, ["--check", vp], { stdio: "pipe" });
  for (const cp of consolePaths) execFileSync(process.execPath, ["--check", cp], { stdio: "pipe" });

  const viewsSrc = viewsPaths.map((vp) => fs.readFileSync(vp, "utf8")).join("\n");
  const consoleSrc = consolePaths.map((cp) => fs.readFileSync(cp, "utf8")).join("\n");
  for (const token of ["inpWsAlertWebhook", "btnSaveAlertWebhook", "btnTestAlertWebhook", "btnClearAlertWebhook", "alertWebhookEnabled"]) {
    assert.ok(viewsSrc.includes(token), `admin views should include ${token}`);
  }
  for (const token of ["inpWsAlertWebhook", "btnSaveAlertWebhook", "btnTestAlertWebhook", "btnClearAlertWebhook", "/api/workstation/alert/test"]) {
    assert.ok(consoleSrc.includes(token), `console.js + controllers should include ${token}`);
  }
});

test("settings auto & more views render alert webhook UI, heartbeat summary, and dispatch click actions", async () => {
  const prevFetch = globalThis.fetch;
  const dom = installMinimalDom();
  const calls: Array<{ url: string; body: any }> = [];
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.tab = "settings";
    STATE.settingsSection = "auto";
    STATE.wsOnline = true;
    STATE.wsSnapshot = {
      running: true,
      config: { alertWebhookEnabled: true, hasAlertWebhook: true, alertWebhookMasked: "https://open.feishu.cn/open-apis/...***" },
    };
    renderAll();
    assert.match(dom.appRoot.innerHTML, /id="inpWsAlertWebhook"/);
    assert.match(dom.appRoot.innerHTML, /已配置（https:\/\/open\.feishu\.cn\/open-apis\/\.\.\.\*\*\*），留空不改/);
    assert.match(dom.appRoot.innerHTML, /id="btnSaveAlertWebhook"/);
    assert.match(dom.appRoot.innerHTML, /id="btnTestAlertWebhook"/);
    assert.match(dom.appRoot.innerHTML, /id="btnClearAlertWebhook"/);
    assert.match(dom.appRoot.innerHTML, /data-ws-bool="alertWebhookEnabled"/);

    STATE.settingsSection = "more";
    STATE.health = {
      status: "green",
      checkedAt: "2026-12-11T03:00:00Z",
      checks: {
        ledgerReconcile: { summary: "账本平衡" },
        workstationHeartbeat: { summary: "本机助手 12 秒前在线" },
      },
    };
    renderAll();
    assert.match(dom.appRoot.innerHTML, /本机助手 12 秒前在线/);

    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, body });
      if (url.endsWith("/api/workstation/config")) {
        return jsonResp({
          ok: true,
          data: {
            snapshot: {
              running: true,
              config: {
                alertWebhookEnabled: body?.alertWebhookEnabled ?? true,
                hasAlertWebhook: Boolean(body?.alertWebhookUrl),
                alertWebhookMasked: body?.alertWebhookUrl ? "https://open.feishu.cn/open-apis/...***" : "",
              },
            },
          },
        });
      }
      if (url.endsWith("/api/workstation/alert/test")) {
        if (body?.webhookUrl === "https://bad.example/hook") {
          return jsonResp({ ok: true, data: { sent: false, provider: "custom", skippedReason: "invalid_url", error: "Webhook 地址错误" } });
        }
        return jsonResp({ ok: true, data: { sent: true, provider: "feishu" } });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    const clickBtn = (id: string) => handleGlobalClick({ target: { closest: (sel: string) => (sel.includes("button") ? { id, closest: () => null, getAttributeNames: () => [] } : null) } });

    const inp = dom.makeEl("inpWsAlertWebhook");
    inp.value = "";
    await clickBtn("btnSaveAlertWebhook");
    assert.equal(dom.toastText.textContent, "请输入 https:// 机器人地址");
    assert.equal(calls.length, 0);

    inp.value = "https://open.feishu.cn/open-apis/bot/v2/hook/test-123";
    await clickBtn("btnSaveAlertWebhook");
    assert.equal(calls[0]?.url.endsWith("/api/workstation/config"), true);
    assert.deepEqual(calls[0]?.body, {
      alertWebhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-123",
      alertWebhookEnabled: true,
    });
    assert.equal(calls[1]?.body?.action, "admin.setAlertWebhook");
    assert.equal(inp.value, "");
    assert.match(dom.toastText.textContent ?? "", /已保存手机推送地址/);

    const beforeTest = calls.length;
    await clickBtn("btnTestAlertWebhook");
    assert.equal(calls[beforeTest]?.url.endsWith("/api/workstation/alert/test"), true);
    assert.deepEqual(calls[beforeTest]?.body, {});
    assert.equal(dom.toastText.textContent, "已发送测试提醒（feishu）");

    inp.value = "https://bad.example/hook";
    const beforeBadTest = calls.length;
    await clickBtn("btnTestAlertWebhook");
    assert.deepEqual(calls[beforeBadTest]?.body, { webhookUrl: "https://bad.example/hook" });
    assert.match(dom.toastText.textContent, /测试提醒失败（custom）：Webhook 地址错误/);

    const beforeClear = calls.length;
    await clickBtn("btnClearAlertWebhook");
    assert.equal(calls[beforeClear]?.url.endsWith("/api/workstation/config"), true);
    assert.deepEqual(calls[beforeClear]?.body, { alertWebhookUrl: "" });
    assert.equal(calls[beforeClear + 1]?.body?.action, "admin.setAlertWebhook");
    assert.match(dom.toastText.textContent ?? "", /已清空手机推送地址/);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
  }
});

test("settings device section splits active vs historical devices, badges current workstation, and prunes extra devices", async () => {
  const prevFetch = globalThis.fetch;
  const dom = installMinimalDom();
  const adminCalls: Array<{ action: string; payload: any }> = [];
  let settingsDevices = [
    { deviceId: "dev_ws_cur", name: "本机自动值守工作站", deviceType: "win11_helper", active: true, revoked: false, expiresAt: "2027-01-10T00:00:00Z" },
    { deviceId: "dev_old_1", name: "旧电脑助手", deviceType: "win11_helper", active: true, revoked: false, expiresAt: "2027-01-05T00:00:00Z" },
    { deviceId: "dev_rev_1", name: "已吊销设备", deviceType: "chrome_ext", active: false, revoked: true, expiresAt: "2027-01-01T00:00:00Z" },
    { deviceId: "dev_exp_1", name: "已过期设备", deviceType: "win11_helper", active: false, revoked: false, expiresAt: "2026-01-01T00:00:00Z" },
  ];
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.tab = "settings";
    STATE.settingsSection = "device";
    STATE.wsOnline = true;
    STATE.wsSnapshot = {
      running: true,
      config: { deviceId: "dev_ws_cur", hasDeviceRefreshToken: true },
    };
    STATE.settings = { devices: settingsDevices };

    renderAll();
    assert.match(dom.appRoot.innerHTML, /30 天免登录设备授权（生效中 2 台）/);
    assert.match(dom.appRoot.innerHTML, /id="btnPruneOtherDevices"[^>]*>一键清理其他设备<\/button>/);
    assert.match(dom.appRoot.innerHTML, /本机自动值守工作站<\/strong>\s*<span class="badge b-ok">生效中<\/span>\s*<span class="badge b-brand">本机当前<\/span>/);
    assert.match(dom.appRoot.innerHTML, /<details class="q-sub" style="margin-top:4px"><summary style="cursor:pointer">查看已停用\/已过期历史记录（2 条）<\/summary>/);
    const detailsIdx = dom.appRoot.innerHTML.indexOf("<details");
    assert.ok(detailsIdx > 0, "inactive devices should be inside collapsed details");
    assert.ok(dom.appRoot.innerHTML.indexOf("旧电脑助手") < detailsIdx, "active devices should appear before details");
    assert.ok(dom.appRoot.innerHTML.indexOf("已吊销设备") > detailsIdx, "revoked device should be inside details");
    assert.ok(dom.appRoot.innerHTML.indexOf("已过期设备") > detailsIdx, "expired device should be inside details");

    // When no connected workstation deviceId is known, button label switches to "一键清理全部旧设备"
    STATE.wsSnapshot = { running: true, config: { hasDeviceRefreshToken: false } };
    renderAll();
    assert.match(dom.appRoot.innerHTML, /id="btnPruneOtherDevices"[^>]*>一键清理全部旧设备<\/button>/);
    assert.doesNotMatch(dom.appRoot.innerHTML, /本机当前/);

    // When STATE.wsOnline is false even with a stale STATE.wsSnapshot.config.deviceId,
    // UI must NOT render "本机当前" and must label the button "一键清理全部旧设备"
    STATE.wsOnline = false;
    STATE.wsSnapshot = { running: false, config: { deviceId: "dev_ws_cur", hasDeviceRefreshToken: true } };
    renderAll();
    assert.match(dom.appRoot.innerHTML, /id="btnPruneOtherDevices"[^>]*>一键清理全部旧设备<\/button>/);
    assert.doesNotMatch(dom.appRoot.innerHTML, /本机当前/);

    // Restore connected workstation and click btnPruneOtherDevices
    STATE.wsOnline = true;
    STATE.wsSnapshot = { running: true, config: { deviceId: "dev_ws_cur", hasDeviceRefreshToken: true } };
    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      adminCalls.push({ action: parsed.action, payload: parsed.payload });
      if (parsed.action === "admin.revokeDeviceSession") {
        const keepId = parsed.payload?.keepDeviceId || "";
        const beforeActive = settingsDevices.filter((d) => d.active && !d.revoked && d.deviceId !== keepId).length;
        settingsDevices = settingsDevices.map((d) => (d.active && !d.revoked && d.deviceId !== keepId ? { ...d, active: false, revoked: true } : d));
        return jsonResp({ ok: true, data: { revokedCount: beforeActive } });
      }
      if (parsed.action === "admin.getSettingsSnapshot") {
        return jsonResp({ ok: true, data: { devices: settingsDevices } });
      }
      if (parsed.action === "admin.issueDeviceSession") {
        return jsonResp({ ok: true, data: { deviceId: "dev_new_99", token: "tok", refreshToken: "ref", expiresAt: "2027-02-01T00:00:00Z" } });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    const clickBtn = (id: string) => handleGlobalClick({ target: { closest: (sel: string) => (sel.includes("button") ? { id, closest: () => null, getAttributeNames: () => [] } : null) } });

    await clickBtn("btnPruneOtherDevices");
    assert.deepEqual(adminCalls[0], {
      action: "admin.revokeDeviceSession",
      payload: { revokeAll: true, keepDeviceId: "dev_ws_cur" },
    });
    assert.equal(adminCalls[1]?.action, "admin.getSettingsSnapshot");
    assert.equal(dom.toastText.textContent, "已清理 1 台多余授权设备（已保留当前本机工作站）");
    assert.match(dom.appRoot.innerHTML, /30 天免登录设备授权（生效中 1 台）/);
    assert.doesNotMatch(dom.appRoot.innerHTML, /id="btnPruneOtherDevices"/);
    assert.match(dom.appRoot.innerHTML, /查看已停用\/已过期历史记录（3 条）/);

    // Second click when nothing extra remains
    await clickBtn("btnPruneOtherDevices");
    assert.equal(dom.toastText.textContent, "当前没有多余的授权设备");

    // Offline with stale snapshot deviceId: button switches to "一键清理全部旧设备" and sends { revokeAll: true }
    STATE.wsOnline = false;
    STATE.wsSnapshot = { running: false, config: { deviceId: "dev_ws_cur", hasDeviceRefreshToken: true } };
    renderAll();
    assert.match(dom.appRoot.innerHTML, /id="btnPruneOtherDevices"[^>]*>一键清理全部旧设备<\/button>/);
    assert.doesNotMatch(dom.appRoot.innerHTML, /本机当前/);
    const offlinePruneIdx = adminCalls.length;
    await clickBtn("btnPruneOtherDevices");
    assert.deepEqual(adminCalls[offlinePruneIdx], {
      action: "admin.revokeDeviceSession",
      payload: { revokeAll: true },
    });
    assert.equal(dom.toastText.textContent, "已清理 1 台多余授权设备");
    assert.match(dom.appRoot.innerHTML, /30 天免登录设备授权（生效中 0 台）/);

    // Verify btnIssueDevice sends replaceExisting: true
    const inpDevName = dom.makeEl("inpDevName");
    inpDevName.value = "工作室主电脑";
    await clickBtn("btnIssueDevice");
    const issueCall = adminCalls.find((c) => c.action === "admin.issueDeviceSession");
    assert.deepEqual(issueCall, {
      action: "admin.issueDeviceSession",
      payload: { deviceLabel: "工作室主电脑", deviceType: "win11_helper", replaceExisting: true },
    });
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
  }
});

test("inbox risk banner uses single probe-and-resume button without RISK_PAUSED, and dispatch_ready renders 确认发出", () => {
  const dom = installMinimalDom();
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.tab = "inbox";
    STATE.wsOnline = true;
    STATE.wsSnapshot = {
      running: false,
      config: { autopilotEnabled: true, autopilotMode: "confirm_once" },
      riskPaused: { kind: "captcha", source: "doudian", reason: "抖店需要安全验证", pausedAt: Date.now() },
      exceptions: [
        { id: "exc_ready_1", kind: "dispatch_ready", severity: "warn", title: "2026-12-11 15:30 发件已就绪，等你确认", detail: "点确认发出", createdAt: Date.now() },
      ],
    };
    renderAll();
    const html = dom.appRoot.innerHTML;
    assert.doesNotMatch(html, /RISK_PAUSED|CLOUD_AUTH|data-ws-action="probe-risk"/);
    assert.match(html, /我已完成验证，检测并恢复/);
    assert.match(html, /data-ws-action="resume-risk-pause"/);
    assert.match(html, /data-wave="dispatch_all"[^>]*>确认发出<\/button>/);
  } finally {
    dom.restore();
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
  }
});

