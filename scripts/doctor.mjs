#!/usr/bin/env node
/**
 * npm run doctor — one readable answer to "is my dev environment healthy?".
 * Read-only: never starts, stops, or changes anything.
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.WXTZ_DEV_PORT ?? 3880);
const results = [];

function record(ok, label, detail, hint) {
  results.push({ ok, label, detail, hint });
}

function sh(cmd) {
  try {
    return execSync(cmd, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

// 1. Node
const [major, minor] = process.versions.node.split(".").map(Number);
const nvmrcPath = path.join(ROOT, ".nvmrc");
const wanted = fs.existsSync(nvmrcPath) ? fs.readFileSync(nvmrcPath, "utf8").trim() : "22.9+";
record(
  major > 22 || (major === 22 && minor >= 9),
  "Node",
  `v${process.versions.node}（.nvmrc 要求 ${wanted}）`,
  "安装 Node 22.9+，并确认终端里 `node -v` 输出正确",
);

// 2. Dependencies
const hasTs = fs.existsSync(path.join(ROOT, "node_modules/typescript"));
const hasLinks = fs.existsSync(path.join(ROOT, "node_modules/@wxtz/cloud"));
record(hasTs && hasLinks, "依赖", hasTs ? (hasLinks ? "typescript 与 @wxtz/* 软链就绪" : "缺 @wxtz/* 软链") : "缺 typescript", "运行 `pnpm install` 后再 `npm run link:workspaces`");

// 3. .env.local
const envFile = path.join(ROOT, ".env.local");
if (!fs.existsSync(envFile)) {
  record(true, ".env.local", "不存在，所有外部接口走本地模拟", "需要真实接口时：cp .env.example .env.local");
} else {
  const kd = ["WXTZ_KD100_KEY", "WXTZ_KD100_SECRET", "WXTZ_KD100_CALLBACK_URL", "WXTZ_KD100_SALT"];
  const filled = kd.filter((k) => (process.env[k] ?? "").trim());
  const partial = filled.length > 0 && filled.length < kd.length;
  record(!partial, ".env.local", partial ? `快递100 只填了 ${filled.length}/4 项` : filled.length ? "快递100 4 项齐全" : "快递100 未配置（模拟）", "快递100 四项要么全填，要么全空");
  const cb = process.env.WXTZ_KD100_CALLBACK_URL ?? "";
  if (filled.length === kd.length) {
    const publicCb = /^https:\/\//.test(cb) && !cb.includes(".invalid");
    record(publicCb, "快递100 回调地址", cb, "沙箱推送需要公网 https 地址：`npm run tunnel` 后把地址填进 WXTZ_KD100_CALLBACK_URL");
  }

  // WeChat MiniProgram Open API pairs
  for (const [label, idKey, secretKey] of [
    ["买家小程序接口", "WXTZ_WX_BUYER_APP_ID", "WXTZ_WX_BUYER_APP_SECRET"],
    ["织女小程序接口", "WXTZ_WX_WEAVER_APP_ID", "WXTZ_WX_WEAVER_APP_SECRET"],
  ]) {
    const hasId = Boolean((process.env[idKey] ?? "").trim());
    const hasSec = Boolean((process.env[secretKey] ?? "").trim());
    if (hasId || hasSec) {
      record(
        hasId && hasSec,
        label,
        hasId && hasSec ? "AppID 与 AppSecret 已配置" : `${idKey} 与 ${secretKey} 只填了 1/2 项`,
        `${idKey} 与 ${secretKey} 要么同时填齐，要么同时留空`,
      );
    }
  }

  // WeChat Pay v3 outbound keys
  const wxpayOut = ["WXTZ_WXPAY_MCH_ID", "WXTZ_WXPAY_CERT_SERIAL_NO", "WXTZ_WXPAY_PRIVATE_KEY_PEM", "WXTZ_WXPAY_NOTIFY_URL"];
  const wxpayAppId = (process.env.WXTZ_WXPAY_APP_ID ?? process.env.WXTZ_WX_BUYER_APP_ID ?? "").trim();
  const wxpayTrigger = ["WXTZ_WXPAY_APP_ID", "WXTZ_WXPAY_CERT_SERIAL_NO", "WXTZ_WXPAY_PRIVATE_KEY_PEM", "WXTZ_WXPAY_NOTIFY_URL"]
    .some((k) => Boolean((process.env[k] ?? "").trim()));
  if (wxpayTrigger) {
    const missing = wxpayOut.filter((k) => !(process.env[k] ?? "").trim());
    if (!wxpayAppId) missing.push("WXTZ_WXPAY_APP_ID");
    record(
      missing.length === 0,
      "微信支付 v3 出站",
      missing.length === 0 ? "商户证书与回调地址齐全" : `缺少 ${missing.join(", ")}`,
      "补齐 .env.local 中的微信支付 v3 必填项，或清空改走本地模拟",
    );
  }
}

// 4. Kuaidi100 endpoint reachability
const border = process.env.WXTZ_KD100_BORDER_URL;
if (border && process.env.WXTZ_KD100_KEY) {
  try {
    const res = await fetch(border, { method: "POST", signal: AbortSignal.timeout(5000) });
    record(true, "快递100 接口连通", `${new URL(border).host} HTTP ${res.status}`);
  } catch (err) {
    record(false, "快递100 接口连通", String(err?.message ?? err), "检查网络或代理");
  }
}

// 5. Dev server on the port
try {
  const res = await fetch(`http://127.0.0.1:${PORT}/__doctor`, { signal: AbortSignal.timeout(2000) });
  const j = await res.json().catch(() => null);
  if (j?.service === "wxtz-dev-server") {
    const head = sh("git rev-parse --short HEAD");
    const stale = head && j.gitHead !== head;
    record(!stale, `联调服务 :${PORT}`, `运行中（run ${j.runId}，代码版本 ${j.gitHead}${stale ? `，仓库已是 ${head}` : ""}）`, "代码有更新，重启 `npm run dev`");
    for (const [k, v] of Object.entries(j.ports ?? {})) record(true, `  接口 ${k}`, String(v));
  } else {
    const owner = sh(`lsof -nP -iTCP:${PORT} -sTCP:LISTEN`).split("\n")[1] ?? "未知进程";
    record(false, `联调服务 :${PORT}`, `端口被其他程序占用：${owner}`, `结束该进程，或用 WXTZ_DEV_PORT 换端口`);
  }
} catch {
  record(true, `联调服务 :${PORT}`, "未运行", "启动：npm run dev");
}

// 6. WeChat DevTools CLI
const wxCli = "/Applications/wechatwebdevtools.app/Contents/MacOS/cli";
record(fs.existsSync(wxCli), "微信开发者工具", fs.existsSync(wxCli) ? "已安装" : "未找到", "安装微信开发者工具，并在 设置 > 安全 中开启服务端口");

// 7. Git
const dirty = sh("git status --porcelain").split("\n").filter(Boolean).length;
record(true, "Git", dirty ? `${dirty} 个文件未提交` : "工作区干净");

// Report
let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? "✔" : "✖"} ${r.label.padEnd(14)} ${r.detail}`);
  if (!r.ok && r.hint) console.log(`  → ${r.hint}`);
}
console.log(failed ? `\n${failed} 项需要处理` : "\n环境正常");
process.exitCode = failed ? 1 : 0;
