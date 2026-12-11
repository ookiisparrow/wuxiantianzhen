#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PROD_MODE = process.argv.includes("--prod");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.WXTZ_DEV_PORT ?? 3880);
const results = [];
const record = (ok, label, detail, hint) => results.push({ ok, label, detail, hint });
const env = (k) => (process.env[k] ?? "").trim();
const sh = (cmd) => { try { return execSync(cmd, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };

const [major, minor] = process.versions.node.split(".").map(Number);
const nvmrcPath = path.join(ROOT, ".nvmrc");
const wanted = fs.existsSync(nvmrcPath) ? fs.readFileSync(nvmrcPath, "utf8").trim() : "22.9+";
record(major > 22 || (major === 22 && minor >= 9), "Node", `v${process.versions.node}（.nvmrc 要求 ${wanted}）`, "安装 Node 22.9+，并确认终端里 `node -v` 输出正确");

const hasTs = fs.existsSync(path.join(ROOT, "node_modules/typescript"));
const hasLinks = fs.existsSync(path.join(ROOT, "node_modules/@wxtz/cloud"));
record(hasTs && hasLinks, "依赖", hasTs ? (hasLinks ? "typescript 与 @wxtz/* 软链就绪" : "缺 @wxtz/* 软链") : "缺 typescript", "运行 `pnpm install` 后再 `npm run link:workspaces`");

if (!fs.existsSync(path.join(ROOT, ".env.local"))) {
  record(true, ".env.local", "不存在，所有外部接口走本地模拟", "需要真实接口时：cp .env.example .env.local");
} else {
  const kd = ["WXTZ_KD100_KEY", "WXTZ_KD100_SECRET", "WXTZ_KD100_CALLBACK_URL", "WXTZ_KD100_SALT"], kdFilled = kd.filter(env).length;
  record(kdFilled === 0 || kdFilled === kd.length, ".env.local", kdFilled === 0 ? "快递100 未配置（模拟）" : kdFilled === kd.length ? "快递100 4 项齐全" : `快递100 只填了 ${kdFilled}/4 项`, "快递100 四项要么全填，要么全空");
  if (kdFilled === kd.length) {
    const cb = env("WXTZ_KD100_CALLBACK_URL");
    record(/^https:\/\//.test(cb) && !cb.includes(".invalid"), "快递100 回调地址", cb, "沙箱推送需要公网 https 地址：`npm run tunnel` 后把地址填进 WXTZ_KD100_CALLBACK_URL");
  }
  for (const [label, idKey, secKey] of [["买家小程序接口", "WXTZ_WX_BUYER_APP_ID", "WXTZ_WX_BUYER_APP_SECRET"], ["织女小程序接口", "WXTZ_WX_WEAVER_APP_ID", "WXTZ_WX_WEAVER_APP_SECRET"]]) {
    if (env(idKey) || env(secKey)) record(Boolean(env(idKey)) && Boolean(env(secKey)), label, Boolean(env(idKey)) && Boolean(env(secKey)) ? "AppID 与 AppSecret 已配置" : `${idKey} 与 ${secKey} 只填了 1/2 项`, `${idKey} 与 ${secKey} 要么同时填齐，要么同时留空`);
  }
  const wxpayOut = ["WXTZ_WXPAY_MCH_ID", "WXTZ_WXPAY_CERT_SERIAL_NO", "WXTZ_WXPAY_PRIVATE_KEY_PEM", "WXTZ_WXPAY_NOTIFY_URL"];
  if (["WXTZ_WXPAY_APP_ID", "WXTZ_WXPAY_CERT_SERIAL_NO", "WXTZ_WXPAY_PRIVATE_KEY_PEM", "WXTZ_WXPAY_NOTIFY_URL"].some(env)) {
    const missing = wxpayOut.filter((k) => !env(k));
    if (!(env("WXTZ_WXPAY_APP_ID") || env("WXTZ_WX_BUYER_APP_ID"))) missing.push("WXTZ_WXPAY_APP_ID");
    record(missing.length === 0, "微信支付 v3 出站", missing.length === 0 ? "商户证书与回调地址齐全" : `缺少 ${missing.join(", ")}`, "补齐 .env.local 中的微信支付 v3 必填项，或清空改走本地模拟");
  }
}

const border = env("WXTZ_KD100_BORDER_URL");
if (border && env("WXTZ_KD100_KEY")) {
  try { record(true, "快递100 接口连通", `${new URL(border).host} HTTP ${(await fetch(border, { method: "POST", signal: AbortSignal.timeout(5000) })).status}`); }
  catch (err) { record(false, "快递100 接口连通", String(err?.message ?? err), "检查网络或代理"); }
}

try {
  const j = await (await fetch(`http://127.0.0.1:${PORT}/__doctor`, { signal: AbortSignal.timeout(2000) })).json().catch(() => null);
  if (j?.service === "wxtz-dev-server") {
    const head = sh("git rev-parse --short HEAD"), stale = Boolean(head && j.gitHead !== head);
    record(!stale, `联调服务 :${PORT}`, `运行中（run ${j.runId}，代码版本 ${j.gitHead}${stale ? `，仓库已是 ${head}` : ""}）`, "代码有更新，重启 `npm run dev`");
    for (const [k, v] of Object.entries(j.ports ?? {})) record(true, `  接口 ${k}`, String(v));
  } else {
    record(false, `联调服务 :${PORT}`, `端口被其他程序占用：${sh(`lsof -nP -iTCP:${PORT} -sTCP:LISTEN`).split("\n")[1] ?? "未知进程"}`, "结束该进程，或用 WXTZ_DEV_PORT 换端口");
  }
} catch { record(true, `联调服务 :${PORT}`, "未运行", "启动：npm run dev"); }

record(fs.existsSync("/Applications/wechatwebdevtools.app/Contents/MacOS/cli"), "微信开发者工具", fs.existsSync("/Applications/wechatwebdevtools.app/Contents/MacOS/cli") ? "已安装" : "未找到", "安装微信开发者工具，并在 设置 > 安全 中开启服务端口");
const dirty = sh("git status --porcelain").split("\n").filter(Boolean).length;
record(true, "Git", dirty ? `${dirty} 个文件未提交` : "工作区干净");

if (PROD_MODE) {
  const prodRcPath = path.join(ROOT, "cloudbaserc.prod.json");
  const requiredTriggers = ["dispatchHourly", "fiveMinWatchdog", "dailySettle0200", "dueAndStockAlertDaily9am", "weeklyGovernanceMonday9am"];
  if (!fs.existsSync(prodRcPath)) {
    record(false, "[prod] 云部署清单", "缺少 cloudbaserc.prod.json", "补齐生产环境 cloudbaserc.prod.json 配置");
  } else {
    try {
      const rc = JSON.parse(fs.readFileSync(prodRcPath, "utf8"));
      const envId = String(rc?.envId ?? "").trim();
      const envOk = Boolean(envId) && envId !== "wxtz-prod-env-replace-before-deploy";
      record(envOk, "[prod] 云环境 ID", envOk ? `envId=${envId}` : `envId 未替换（当前：${envId || "空"}）`, "将 cloudbaserc.prod.json 中的 envId 替换为正式生产 CloudBase 环境 ID");
      const fn = Array.isArray(rc?.functions) ? (rc.functions.find((f) => f?.name === "wxtz-api") ?? rc.functions[0]) : null;
      const triggerNames = new Set(
        (Array.isArray(fn?.triggers) ? fn.triggers : [])
          .filter((t) => t?.type === "timer" && typeof t?.name === "string" && String(t?.config ?? "").trim())
          .map((t) => t.name),
      );
      const missingTriggers = requiredTriggers.filter((t) => !triggerNames.has(t));
      record(
        missingTriggers.length === 0,
        "[prod] SCF 定时触发器",
        missingTriggers.length === 0 ? `5 项定时触发器齐全（${requiredTriggers.length}/5）` : `缺少触发器：${missingTriggers.join("、")}`,
        "在 cloudbaserc.prod.json 的 wxtz-api.triggers 中补齐 5 个定时触发器",
      );
    } catch (err) {
      record(false, "[prod] 云部署清单", `cloudbaserc.prod.json 解析失败：${err instanceof Error ? err.message : String(err)}`, "修正 cloudbaserc.prod.json JSON 格式");
    }
  }

  const secretChecks = [
    ["WXTZ_ADMIN_JWT_SECRET", 16],
    ["WXTZ_ADMIN_PASSCODE", 8],
    ["WXTZ_BANK_CRYPTO_KEY", 16],
  ];
  const badSecrets = secretChecks.filter(([k, min]) => env(k).length < min).map(([k, min]) => `${k}(需>=${min}位)`);
  record(
    badSecrets.length === 0,
    "[prod] 生产密钥",
    badSecrets.length === 0 ? "JWT / 口令 / 银行卡加密密钥长度均达标" : `未达标：${badSecrets.join("、")}`,
    "在生产环境 / CloudBase 环境变量中配置 WXTZ_ADMIN_JWT_SECRET(>=16)、WXTZ_ADMIN_PASSCODE(>=8)、WXTZ_BANK_CRYPTO_KEY(>=16)",
  );

  const alertUrl = env("WXTZ_ALERT_WEBHOOK_URL");
  let alertUrlOk = false;
  if (/^https:\/\//i.test(alertUrl)) {
    try { alertUrlOk = new URL(alertUrl).protocol === "https:"; } catch { alertUrlOk = false; }
  }
  record(
    alertUrlOk,
    "[prod] 手机告警推送",
    alertUrlOk ? "已配置 https:// 手机提醒机器人地址" : (alertUrl ? "WXTZ_ALERT_WEBHOOK_URL 必须为合法 https:// 地址" : "未配置 WXTZ_ALERT_WEBHOOK_URL"),
    "为无人值守生产告警配置飞书 / 企微 / 钉钉 / Bark 的 https:// Webhook 地址",
  );

  const weaverCfgPath = path.join(ROOT, "packages/mp-weaver/project.config.json");
  if (!fs.existsSync(weaverCfgPath)) {
    record(false, "[prod] 织女端 AppID", "缺少 packages/mp-weaver/project.config.json", "检查织女端小程序配置文件是否存在");
  } else {
    try {
      const weaverCfg = JSON.parse(fs.readFileSync(weaverCfgPath, "utf8"));
      const appid = String(weaverCfg?.appid ?? "").trim();
      const appidOk = Boolean(appid) && appid !== "wx41dd81830eafbaaa";
      record(
        appidOk,
        "[prod] 织女端 AppID",
        appidOk ? `已替换为正式 AppID（${appid}）` : `仍为测试占位 AppID（${appid || "空"}）`,
        "发版前将 packages/mp-weaver/project.config.json 中的 appid 替换为正式织女端小程序 AppID",
      );
    } catch (err) {
      record(false, "[prod] 织女端 AppID", `JSON 解析失败：${err instanceof Error ? err.message : String(err)}`, "修正 packages/mp-weaver/project.config.json 语法");
    }
  }

  const weaverAppPath = path.join(ROOT, "packages/mp-weaver/app.ts");
  if (!fs.existsSync(weaverAppPath)) {
    record(false, "[prod] 织女端入口配置", "缺少 packages/mp-weaver/app.ts", "检查织女端小程序 app.ts 是否存在");
  } else {
    const appSrc = fs.readFileSync(weaverAppPath, "utf8");
    const envMatch = /\bcloudEnvId\s*:\s*["'`]([^"'`]*)["'`]/.exec(appSrc);
    const cloudEnvId = (envMatch?.[1] ?? "").trim();
    const placeholders = ["TPL_WEAVER_OFFER_PLACEHOLDER", "TPL_WEAVER_REVIEW_PLACEHOLDER", "TPL_WEAVER_YARN_PLACEHOLDER"].filter((t) => appSrc.includes(t));
    const issues = [];
    if (!cloudEnvId) issues.push("cloudEnvId 为空");
    if (placeholders.length) issues.push(`残留订阅模板占位符：${placeholders.join("、")}`);
    record(
      issues.length === 0,
      "[prod] 织女端入口配置",
      issues.length === 0 ? `cloudEnvId=${cloudEnvId}，订阅消息模板已替换` : issues.join("；"),
      "在 packages/mp-weaver/app.ts 填写真实 cloudEnvId 并替换 3 个订阅消息模板 ID",
    );
  }
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? "✔" : "✖"} ${r.label.padEnd(14)} ${r.detail}`);
  if (!r.ok && r.hint) console.log(`  → ${r.hint}`);
}
console.log(failed ? `\n${failed} 项需要处理` : "\n环境正常");
process.exitCode = failed ? 1 : 0;
