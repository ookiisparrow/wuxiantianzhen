#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inspectCloudDevReadiness } from "./bootstrap-cloud-dev.mjs";
import { isCloudDevboxEnv } from "./pr-merge.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadFallbackEnvMap() {
  const map = new Map();
  const loadDotEnv = (relPath) => {
    const fp = path.join(ROOT, relPath);
    if (!fs.existsSync(fp)) return;
    try {
      for (const rawLine of fs.readFileSync(fp, "utf8").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq <= 0) continue;
        const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
        let val = line.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (key && val && !map.has(key)) map.set(key, val);
      }
    } catch {}
  };
  loadDotEnv(".env.local");
  loadDotEnv(".env.cloud.local");
  const deployRcPath = path.join(ROOT, ".local-dev/cloudbaserc.prod.deploy.json");
  if (fs.existsSync(deployRcPath)) {
    try {
      const deployRc = JSON.parse(fs.readFileSync(deployRcPath, "utf8"));
      const fn = Array.isArray(deployRc?.functions)
        ? (deployRc.functions.find((f) => f?.name === "wxtz-api") ?? deployRc.functions[0])
        : null;
      const ev = fn?.envVariables && typeof fn.envVariables === "object" ? fn.envVariables : {};
      for (const [k, v] of Object.entries(ev)) {
        const str = String(v ?? "").trim();
        if (k && str && !map.has(k)) map.set(k, str);
      }
    } catch {}
  }
  return map;
}

function isPrivateOrTunnelHostname(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h === "::1" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^0\./.test(h)) return true;
  const m172 = /^172\.(\d+)\./.exec(h);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^(?:fc|fd|fe80:)/i.test(h)) return true;
  if (/(?:^|\.)(?:ngrok(?:-free)?\.(?:app|io|dev)|trycloudflare\.com|localtunnel\.me|serveo\.net|localhost\.run|cpolar\.(?:cn|top)|natapp(?:free)?\.cc|frp\.)/i.test(h)) {
    return true;
  }
  return false;
}

function readEnvInput(envInput, key) {
  if (typeof envInput === "function") return String(envInput(key) ?? "").trim();
  if (envInput && typeof envInput === "object") return String(envInput[key] ?? "").trim();
  return "";
}

export function evaluateProdAlertWebhookReadiness({ env = {}, wsConfigs = [], cloudAlertWebhook = null } = {}) {
  const alertUrl = readEnvInput(env, "WXTZ_ALERT_WEBHOOK_URL");
  const alertEnabledEnv = readEnvInput(env, "WXTZ_ALERT_WEBHOOK_ENABLED").toLowerCase();
  const cfgList = Array.isArray(wsConfigs) ? wsConfigs : [];
  let wsAlertDisabled = false;
  let wsAlertUrl = "";
  let cachedCloudWh = null;
  for (const wsCfg of cfgList) {
    if (!wsCfg || typeof wsCfg !== "object") continue;
    if (wsCfg?.config?.alertWebhookEnabled === false || wsCfg?.alertWebhookEnabled === false) {
      wsAlertDisabled = true;
    }
    if (!wsAlertUrl) {
      const candidate = wsCfg?.config?.alertWebhookUrl ?? wsCfg?.alertWebhookUrl;
      if (typeof candidate === "string" && candidate.trim()) wsAlertUrl = candidate.trim();
    }
    if (!cachedCloudWh) {
      const candidate = wsCfg?.cloudSettings?.alertWebhook ?? wsCfg?.config?.cloudSettings?.alertWebhook;
      if (candidate && typeof candidate === "object") cachedCloudWh = candidate;
    }
  }
  if (alertEnabledEnv === "false" || alertEnabledEnv === "0" || wsAlertDisabled) {
    return {
      ok: false,
      detail: wsAlertDisabled ? "本机工作站 alertWebhookEnabled=false（告警开关被关闭）" : "WXTZ_ALERT_WEBHOOK_ENABLED 已禁用",
    };
  }
  const effectiveCloudWh = cloudAlertWebhook && typeof cloudAlertWebhook === "object" ? cloudAlertWebhook : cachedCloudWh;
  const effectiveLocalUrl = alertUrl || wsAlertUrl;
  const localUrlCheck = (() => {
    if (!effectiveLocalUrl) {
      return { ok: false, detail: "本机工作站未配置 alertWebhookUrl（或 WXTZ_ALERT_WEBHOOK_URL），工作站独有高危告警会被丢弃" };
    }
    if (!/^https:\/\//i.test(effectiveLocalUrl)) {
      return { ok: false, detail: "WXTZ_ALERT_WEBHOOK_URL 必须为合法 https:// 地址" };
    }
    try {
      const u = new URL(effectiveLocalUrl);
      if (u.protocol !== "https:") return { ok: false, detail: "WXTZ_ALERT_WEBHOOK_URL 必须为合法 https:// 地址" };
      if (isPrivateOrTunnelHostname(u.hostname)) {
        return { ok: false, detail: `WXTZ_ALERT_WEBHOOK_URL 不能指向本机/内网/临时隧道地址（${u.hostname}）` };
      }
      return { ok: true, detail: "本机工作站告警通道地址有效" };
    } catch {
      return { ok: false, detail: "WXTZ_ALERT_WEBHOOK_URL 必须为合法 https:// 地址" };
    }
  })();
  if (effectiveCloudWh) {
    const source = String(effectiveCloudWh.source ?? "unknown").trim() || "unknown";
    if (effectiveCloudWh.enabled === false) {
      return {
        ok: false,
        detail: `云端 alertWebhook 已被关闭（source=${source}），即使配置了环境变量也不会推送`,
      };
    }
    if (effectiveCloudWh.hasUrl === false) {
      return {
        ok: false,
        detail: `云端 alertWebhook 未配置有效地址（source=${source}）`,
      };
    }
    if (effectiveCloudWh.enabled === true && effectiveCloudWh.hasUrl === true) {
      if (!localUrlCheck.ok) {
        return { ok: false, detail: `云端告警通道已生效（source=${source}），但${localUrlCheck.detail}` };
      }
      return {
        ok: true,
        detail: `云端告警通道已生效（source=${source}），本机工作站告警通道地址有效`,
      };
    }
  }
  if (!localUrlCheck.ok) return { ok: false, detail: localUrlCheck.detail };
  return { ok: true, detail: "已配置公网 https:// 手机提醒机器人地址且告警已启用" };
}

const sh = (cmd) => { try { return execSync(cmd, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };

export function evaluateDevPlatformChecks({
  rootDir = ROOT,
  platform = process.platform,
  env = process.env,
  fsExists = fs.existsSync,
  readiness = inspectCloudDevReadiness(rootDir, { env, fsExists }),
} = {}) {
  const out = [];
  const inCloud = isCloudDevboxEnv(env, { platform, fsExists });
  if (platform === "darwin") {
    const hasMpCli = fsExists("/Applications/wechatwebdevtools.app/Contents/MacOS/cli");
    out.push({
      ok: hasMpCli,
      label: "微信开发者工具",
      detail: hasMpCli ? "已安装" : "未找到",
      hint: "安装微信开发者工具，并在 设置 > 安全 中开启服务端口",
    });
  } else {
    out.push({
      ok: true,
      label: "微信开发者工具",
      detail: inCloud ? "云端环境跳过（真机预览与提审请在本地 macOS 执行）" : `${platform} 环境跳过（仅 macOS 支持）`,
    });
  }

  for (const [id, label] of [
    ["git-history", "Git 历史"],
    ["git-hooks", "Git Hooks"],
    ["formal-toolchain", "TLA+ 工具链"],
  ]) {
    const item = readiness.byId?.[id];
    if (item) {
      out.push({ ok: item.ok, label, detail: item.detail, hint: item.hint });
    }
  }

  out.push({
    ok: true,
    label: "PR 合入策略",
    detail: "统一入口 npm run pr:merge：远端 Verify (3/3) + 远端 DeepSeek 0 blocker；本机 macOS 远端全绿后按 agy Claude 额度三档自动加跑 claude-sonnet-5-5（充裕全代码/省流仅高危分片/<15% 保底跳过，--require-claude 强检全分片），云端 Devbox 单 DeepSeek",
  });

  return out;
}

function inspectPortOwner(port) {
  const lsofOut = sh(`lsof -nP -iTCP:${port} -sTCP:LISTEN`).split("\n")[1];
  if (lsofOut) return lsofOut;
  if (process.platform === "linux") {
    const ssOut = sh(`ss -ltnp "sport = :${port}"`).split("\n")[1];
    if (ssOut) return ssOut;
  }
  return "未知进程";
}

async function runDoctorCli() {
  const PROD_MODE = parseArgs({ args: process.argv.slice(2), options: { prod: { type: "boolean", default: false } }, strict: true, allowPositionals: false }).values.prod;
  const PORT = Number(process.env.WXTZ_DEV_PORT ?? 3880);
  const results = [];
  const record = (ok, label, detail, hint) => results.push({ ok, label, detail, hint });
  const FALLBACK_ENV = loadFallbackEnvMap();
  const env = (k) => (process.env[k] ?? FALLBACK_ENV.get(k) ?? "").trim();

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
    record(false, `联调服务 :${PORT}`, `端口被其他程序占用：${inspectPortOwner(PORT)}`, "结束该进程，或用 WXTZ_DEV_PORT 换端口");
  }
} catch { record(true, `联调服务 :${PORT}`, "未运行", "启动：npm run dev"); }

for (const item of evaluateDevPlatformChecks({ rootDir: ROOT })) {
  record(item.ok, item.label, item.detail, item.hint);
}
const dirty = sh("git status --porcelain").split("\n").filter(Boolean).length;
record(true, "Git", dirty ? `${dirty} 个文件未提交` : "工作区干净");

if (PROD_MODE) {
  const prodRcPath = path.join(ROOT, "cloudbaserc.prod.json");
  const { REQUIRED_SCF_TIMER_TRIGGERS: requiredTriggers } = await import("../packages/cloud/src/main.ts");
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
      const runtimeStr = String(fn?.runtime ?? "").trim();
      const tcbEnvId = String(fn?.envVariables?.WXTZ_TCB_ENV_ID ?? "").trim();
      const runtimeOk = runtimeStr === "Nodejs20.19" && tcbEnvId === envId;
      record(
        runtimeOk,
        "[prod] 云函数运行时与环境绑定",
        runtimeOk ? `runtime=${runtimeStr}, WXTZ_TCB_ENV_ID=${tcbEnvId}` : `runtime=${runtimeStr || "空"}, WXTZ_TCB_ENV_ID=${tcbEnvId || "空"}（经典小程序云须 Nodejs20.19 且匹配 envId）`,
        "将 cloudbaserc.prod.json 的 runtime 设为 Nodejs20.19 并配置 WXTZ_TCB_ENV_ID 等于 envId",
      );
      const envStage = String(fn?.envVariables?.WXTZ_ENV_STAGE ?? "").trim();
      const deployRcPath = path.join(ROOT, ".local-dev/cloudbaserc.prod.deploy.json");
      let deployStageOk = true;
      let deployStageDetail = "";
      if (fs.existsSync(deployRcPath)) {
        try {
          const drc = JSON.parse(fs.readFileSync(deployRcPath, "utf8"));
          const dfn = Array.isArray(drc?.functions) ? (drc.functions.find((f) => f?.name === "wxtz-api") ?? drc.functions[0]) : null;
          const dStage = String(dfn?.envVariables?.WXTZ_ENV_STAGE ?? "").trim();
          deployStageOk = dStage === "prod";
          deployStageDetail = `, deploy.json WXTZ_ENV_STAGE=${dStage || "空"}`;
        } catch {
          deployStageOk = false;
          deployStageDetail = ", deploy.json 解析失败";
        }
      }
      const stageOk = envStage === "prod" && deployStageOk;
      record(
        stageOk,
        "[prod] 环境标识阶段",
        stageOk ? `WXTZ_ENV_STAGE=prod${deployStageDetail}` : `WXTZ_ENV_STAGE=${envStage || "空"}${deployStageDetail}（必须显式为 prod）`,
        "在 cloudbaserc.prod.json（及 .local-dev/cloudbaserc.prod.deploy.json）的 wxtz-api.envVariables 中配置 WXTZ_ENV_STAGE=prod",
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

  const wsConfigs = [];
  for (const wsCfgPath of [
    path.join(os.homedir(), ".wxtz-workstation", "workstation-state.json"),
    path.join(os.homedir(), ".wxtz-workstation", "config.json"),
  ]) {
    try {
      if (!fs.existsSync(wsCfgPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(wsCfgPath, "utf8"));
      if (parsed && typeof parsed === "object") wsConfigs.push(parsed);
    } catch {}
  }
  const cloudEndpointUrl =
    env("WXTZ_CLOUD_ENDPOINT_URL") ||
    wsConfigs
      .map((c) => c?.prodProfile?.cloudEndpointUrl ?? c?.config?.prodProfile?.cloudEndpointUrl)
      .find((v) => typeof v === "string" && v.trim())
      ?.trim() ||
    "";
  const cloudAdminToken =
    env("WXTZ_ADMIN_TOKEN") ||
    wsConfigs
      .map((c) => c?.prodProfile?.cloudAdminToken ?? c?.config?.prodProfile?.cloudAdminToken)
      .find((v) => typeof v === "string" && v.trim())
      ?.trim() ||
    "";
  let liveCloudAlertWebhook = null;
  if (cloudEndpointUrl && cloudAdminToken) {
    try {
      const resp = await fetch(cloudEndpointUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Authorization: `Bearer ${cloudAdminToken}`,
        },
        body: JSON.stringify({ action: "admin.getSettingsSnapshot", payload: {} }),
        signal: AbortSignal.timeout(5000),
      });
      if (resp.ok) {
        const snap = await resp.json().catch(() => null);
        if (snap?.ok && snap?.data?.alertWebhook && typeof snap.data.alertWebhook === "object") {
          liveCloudAlertWebhook = snap.data.alertWebhook;
        }
      }
    } catch {}
  }
  const alertEval = evaluateProdAlertWebhookReadiness({
    env,
    wsConfigs,
    cloudAlertWebhook: liveCloudAlertWebhook,
  });
  record(
    alertEval.ok,
    "[prod] 手机告警推送",
    alertEval.detail,
    "为无人值守生产告警配置公网飞书 / 企微 / 钉钉 / Bark 的 https:// Webhook 地址，并确保本机与云端告警开关处于开启状态",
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
    const tplVals = ["dispatchOffer", "reviewResult", "yarnDispatched"].map((k) => {
      const m = new RegExp(`\\b${k}\\s*:\\s*["'\`]([^"'\`]*)["'\`]`).exec(appSrc);
      return (m?.[1] ?? "").trim();
    });
    const configuredTplCount = tplVals.filter((v) => v.length > 0 && !v.endsWith("_PLACEHOLDER")).length;
    const issues = [];
    if (!cloudEnvId) issues.push("cloudEnvId 为空");
    if (placeholders.length) issues.push(`残留订阅模板占位符：${placeholders.join("、")}`);
    const tplDetail = configuredTplCount === 3
      ? "订阅消息模板已配置（3/3）"
      : `订阅消息模板已配置 ${configuredTplCount}/3（未配置项走短信兜底）`;
    record(
      issues.length === 0,
      "[prod] 织女端入口配置",
      issues.length === 0 ? `cloudEnvId=${cloudEnvId}，${tplDetail}` : issues.join("；"),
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
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectCliRun()) {
  await runDoctorCli();
}
