import path from "node:path";
import { DOUDIAN_API_ENDPOINTS, DOUDIAN_PAGE_URLS, type DoudianExportReportKind, type DoudianExportTriggerResult } from "@wxtz/shared";
import { isRecord, writeFileAtomic0600 } from "../fsUtils.ts";
import { buildInPageRiskFetchSnippet, classifyDoudianApiRisk, type InPageRiskFetchOptions } from "./riskGuard.ts";

export function finalizeExportTriggerResult(
  raw: DoudianExportTriggerResult & { fileBase64?: string },
  reportKind: DoudianExportReportKind,
  saveDir: string,
): DoudianExportTriggerResult {
  const { fileBase64, ...clean } = raw;
  if (clean.status === "downloaded") {
    if (!fileBase64 || !fileBase64.trim()) {
      return {
        ...clean,
        ok: false,
        status: "failed",
        reason: clean.reason || "导出文件下载成功但内容为空（缺少 fileBase64）",
      };
    }
    const safeName = path
      .basename(clean.fileName || `${reportKind}_${Date.now()}${reportKind === "orders" ? ".csv" : ".xlsx"}`)
      .replace(/[\\/:*?"<>|]+/g, "_");
    const savedPath = path.join(saveDir, safeName);
    writeFileAtomic0600(savedPath, Buffer.from(fileBase64, "base64"), { throwOnError: true });
    return { ...clean, ok: true, fileName: safeName, savedPath };
  }
  return clean;
}

export interface ExportVerifyGateClassification { blocked: boolean; verifyType?: string; reason?: string; }

const COOLDOWN_MSG_RE = /冷却|频繁|分钟内只能|间隔请保持|3\s*分钟|5\s*分钟|请勿重复|稍后再试|操作过于频繁/i;

export function classifyExportVerifyGate(body: unknown): ExportVerifyGateClassification {
  const apiRisk = classifyDoudianApiRisk({ body });
  if (apiRisk.kind !== "ok") return { blocked: true, verifyType: apiRisk.verifyType ?? apiRisk.kind, reason: apiRisk.reason ?? "触发抖店风控或登录校验" };
  if (!isRecord(body)) return { blocked: false };
  const data = isRecord(body.data) ? body.data : undefined;
  const rawVt = String(data?.verify_type ?? body.verify_type ?? "").trim();
  if (rawVt && rawVt !== "0") return { blocked: true, verifyType: rawVt, reason: `抖店导出需人工完成 ${rawVt} 验证` };
  if (data?.need_popup === true || body.need_popup === true) {
    const pp = isRecord(data?.popup_params) ? data.popup_params : isRecord(body.popup_params) ? body.popup_params : undefined;
    return { blocked: true, verifyType: "password_zip", reason: String(pp?.send_text ?? "").trim() || "抖店导出文件为加密压缩包，需人工在导出中心获取解压密码" };
  }
  const rejectReason = String(data?.reject_reason ?? body.reject_reason ?? "").trim();
  const alertMessage = String(data?.alert_message ?? body.alert_message ?? "").trim();
  const combinedMsg = [rejectReason, alertMessage, String(body.msg ?? body.message ?? data?.error_message ?? "").trim()].filter(Boolean).join("；");
  if (COOLDOWN_MSG_RE.test(combinedMsg)) return { blocked: true, verifyType: "cooldown", reason: combinedMsg || "抖店导出处于冷却间隔，请稍后再试" };
  if (data?.is_allow === false || body.is_allow === false) return { blocked: true, verifyType: "not_allowed", reason: rejectReason || alertMessage || "抖店暂不允许创建导出任务" };
  return { blocked: false };
}

export const EXPORT_PAGE_URLS: Readonly<Record<DoudianExportReportKind, string>> = Object.freeze({
  orders: DOUDIAN_PAGE_URLS.orderExport,
  aftersales: DOUDIAN_PAGE_URLS.aftersaleList,
  parcels: DOUDIAN_PAGE_URLS.parcelCenter,
  shipping_bills: DOUDIAN_PAGE_URLS.shippingBill,
});

export const SMS_GATED_EXPORT_KINDS: ReadonlySet<DoudianExportReportKind> = new Set<DoudianExportReportKind>(["orders"]);
export const BACKGROUND_AUTO_EXPORT_KINDS: ReadonlySet<DoudianExportReportKind> = new Set<DoudianExportReportKind>(["aftersales", "parcels"]);

export function isBackgroundAutoExportAllowed(reportKind: DoudianExportReportKind): boolean {
  return BACKGROUND_AUTO_EXPORT_KINDS.has(reportKind) && !SMS_GATED_EXPORT_KINDS.has(reportKind);
}

export function buildExportTriggerScriptSnippet(params: {
  reportKind: DoudianExportReportKind; startSec: number; endSec: number; saveDir: string; resumeTaskId?: string; inPageRateOpts?: InPageRiskFetchOptions; maxPollTries?: number; pollDelayMs?: number;
}): string {
  const startSec = Math.max(0, Math.floor(params.startSec));
  const endSec = Math.max(startSec, Math.floor(params.endSec));
  const exportPageUrl = EXPORT_PAGE_URLS[params.reportKind];
  const resumeTaskId = String(params.resumeTaskId ?? "").trim();
  const maxPollTries = typeof params.maxPollTries === "number" && Number.isFinite(params.maxPollTries) && params.maxPollTries >= 1 ? Math.floor(params.maxPollTries) : 0;
  const pollDelayMs = typeof params.pollDelayMs === "number" && Number.isFinite(params.pollDelayMs) && params.pollDelayMs >= 0 ? Math.floor(params.pollDelayMs) : -1;

  return `(async () => {
  ${buildInPageRiskFetchSnippet(params.inPageRateOpts)}
  const REPORT_KIND = ${JSON.stringify(params.reportKind)}, START_SEC = ${startSec}, END_SEC = ${endSec};
  const SAVE_DIR = ${JSON.stringify(params.saveDir)}, EXPORT_PAGE_URL = ${JSON.stringify(exportPageUrl)}, RESUME_TASK_ID = ${JSON.stringify(resumeTaskId)};
  const MAX_POLL_TRIES_OVERRIDE = ${maxPollTries}, POLL_DELAY_MS_OVERRIDE = ${pollDelayMs};
  const COOLDOWN_RE = /冷却|频繁|分钟内只能|间隔请保持|3\\s*分钟|5\\s*分钟|请勿重复|稍后再试|操作过于频繁/i;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const getTtwid = () => { try { return String(JSON.parse(localStorage.getItem("__tea_cache_tokens_1215") || "null")?.web_id || "").trim(); } catch (err) { console.warn("[exportCenter] read ttwid failed:", err?.message || err); return ""; } };

  function checkExportGate(res) {
    if (!res) return { blocked: true, status: "failed", reason: "导出请求无响应" };
    if (res.captchaDetected || res.authRedirected) {
      return { blocked: true, status: "needs_human_verify", verifyType: res.verifyType || (res.authRedirected ? "auth_expired" : "captcha"),
        reason: res.reason || (res.authRedirected ? "抖店登录已失效，需人工重新登录" : "触发抖店安全验证，需人工在页面完成") };
    }
    const body = res.body, data = body && typeof body === "object" && body.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : null;
    const rawVt = String(data?.verify_type ?? body?.verify_type ?? "").trim();
    if (rawVt && rawVt !== "0") return { blocked: true, status: "needs_human_verify", verifyType: rawVt, reason: "抖店导出需人工完成 " + rawVt + " 验证" };
    if (data?.need_popup === true || body?.need_popup === true) {
      return { blocked: true, status: "needs_human_verify", verifyType: "password_zip", reason: String(data?.popup_params?.send_text ?? body?.popup_params?.send_text ?? "").trim() || "导出文件为加密压缩包，需人工在导出中心获取解压密码" };
    }
    const msg = [data?.reject_reason ?? body?.reject_reason, data?.alert_message ?? body?.alert_message, body?.msg ?? body?.message ?? data?.error_message]
      .map((s) => String(s ?? "").trim()).filter(Boolean).join("；");
    if (COOLDOWN_RE.test(msg)) return { blocked: true, status: "cooldown", verifyType: "cooldown", reason: msg || "抖店导出处于冷却期，请稍后再试" };
    if (data?.is_allow === false || body?.is_allow === false) return { blocked: true, status: "needs_human_verify", verifyType: "not_allowed", reason: msg || "抖店暂不允许创建导出任务" };
    if (!res.ok) return { blocked: true, status: "failed", reason: res.reason || msg || "导出接口请求失败" };
    const badCode = firstNonZeroDoudianBizCode(body);
    if (badCode) return { blocked: true, status: "failed", reason: msg || ("导出接口返回错误码 " + badCode) };
    return { blocked: false };
  }
  const bytesToBase64 = (bytes) => {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, Math.min(i + 0x8000, bytes.length))));
    return btoa(bin);
  };
  async function safeFetchBinary(urlString, init = {}, timeoutMs = 25000) {
    const reqUrl = String(urlString || ""), safeReqPath = sanitizeFlightUrl(reqUrl);
    if (isVerifyCenterActive()) return { ok: false, status: "needs_human_verify", verifyType: "captcha", reason: "触发抖店安全验证" };
    if ((await acquireInPageRateSlot(reqUrl)).abortedByCaptcha) return { ok: false, status: "needs_human_verify", verifyType: "captcha", reason: "下载等待限流期间触发抖店安全验证" };
    const started = Date.now();
    const recFlight = (st, riskKind, verifyType) => _pushNetFlightRecord({
      ts: Date.now(), method: String((init && typeof init === "object" && init.method) || "GET").toUpperCase(),
      path: safeReqPath, status: Number(st || 0), durationMs: Math.max(0, Date.now() - started), riskKind, ...(verifyType ? { verifyType } : {}),
    });
    const out = await runWithVerifySentinel(timeoutMs, async (ctrl, isSettled, settle) => {
      const resp = await window.fetch(reqUrl, { credentials: "include", ...(init && typeof init === "object" ? init : {}), ...(ctrl ? { signal: ctrl.signal } : {}) });
      if (isSettled()) return null;
      const vh = resp.headers.get("bdturing-verify") || resp.headers.get("x-vc-bdturing-parameters") || null;
      const hr = classifyInPageRisk(resp.status, vh, null, isVerifyCenterActive());
      if (hr.kind === "captcha" || (resp.redirected && _NET_VERIFY_REDIRECT_URL_RE.test(String(resp.url || "")))) {
        settle();
        const vt = hr.kind === "captcha" ? hr.verifyType : "verify_center";
        const rs = hr.kind === "captcha" ? hr.reason : "verify_center_redirected";
        recFlight(resp.status, "captcha", vt);
        return { ok: false, status: "needs_human_verify", verifyType: vt, reason: "下载返回触发验证 (" + rs + ")" };
      }
      if (hr.kind === "auth_expired" || (resp.redirected && _NET_AUTH_REDIRECT_URL_RE.test(String(resp.url || "")))) {
        settle();
        recFlight(resp.status, "auth_expired", "auth_expired");
        return { ok: false, status: "needs_human_verify", verifyType: "auth_expired", reason: "抖店登录已失效" };
      }
      if (resp.status !== 200) { settle(); recFlight(resp.status, "ok"); return { ok: false, status: "failed", reason: "下载文件返回 HTTP " + resp.status }; }
      const ct = String(resp.headers.get("content-type") || "").toLowerCase();
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (isSettled()) return null;
      settle();
      if (isVerifyCenterActive()) {
        recFlight(resp.status, "captcha", "captcha");
        return { ok: false, status: "needs_human_verify", verifyType: "captcha", reason: "下载正文期间触发抖店安全验证" };
      }
      if (bytes.length === 0) {
        recFlight(resp.status, "ok");
        return { ok: false, status: "failed", reason: "下载文件为空（0 字节）" };
      }
      const headText = new TextDecoder("utf-8").decode(bytes.subarray(0, 4096));
      const trimmedHead = headText.replace(/^\\uFEFF/, "").trimStart();
      const looksLikeJson = ct.includes("application/json") || trimmedHead.startsWith("{");
      if (looksLikeJson && bytes.length <= 262144) {
        let parsed = null;
        try { parsed = JSON.parse(new TextDecoder("utf-8").decode(bytes)); } catch (parseErr) { parsed = null; console.warn("[exportCenter] JSON-like export body parse failed:", parseErr?.message || parseErr); }
        if (parsed && typeof parsed === "object") {
          const br = classifyInPageRisk(resp.status, vh, parsed, false);
          if (br.kind !== "ok") {
            recFlight(resp.status, br.kind === "auth_expired" ? "auth_expired" : "captcha", br.verifyType || br.kind);
            return {
              ok: false, status: "needs_human_verify",
              verifyType: br.verifyType || (br.kind === "auth_expired" ? "auth_expired" : "captcha"),
              reason: br.reason || (br.kind === "auth_expired" ? "抖店登录已失效" : "触发抖店安全验证"),
            };
          }
          const g = checkExportGate({ ok: true, status: 200, body: parsed, captchaDetected: false, authRedirected: false });
          if (g.blocked) {
            const flKind = g.status === "needs_human_verify" ? (g.verifyType === "auth_expired" ? "auth_expired" : "captcha") : "ok";
            recFlight(resp.status, flKind, g.verifyType);
            return { ok: false, status: g.status, verifyType: g.verifyType, reason: g.reason };
          }
          recFlight(resp.status, "ok");
          return { ok: false, status: "failed", reason: "下载接口返回 JSON 而非文件内容" };
        }
        if (ct.includes("application/json")) {
          recFlight(resp.status, "ok");
          return { ok: false, status: "failed", reason: "下载接口返回 JSON 而非文件内容" };
        }
      }
      const looksLikeHtml = ct.includes("text/html") || trimmedHead.startsWith("<");
      if (looksLikeHtml) {
        const isLoginHtml = (ct.includes("text/html") || /<html|<!doctype/i.test(trimmedHead.slice(0, 300))) && _NET_LOGIN_URL_RE.test(headText.slice(0, 2000));
        if (isLoginHtml) {
          recFlight(resp.status, "auth_expired", "auth_expired");
          return { ok: false, status: "needs_human_verify", verifyType: "auth_expired", reason: "抖店登录已失效（下载返回登录页 HTML）" };
        }
        const isCaptchaHtml = _NET_CAPTCHA_HTML_RE.test(headText);
        if (isCaptchaHtml) {
          recFlight(resp.status, "captcha", "captcha_html_response");
          return { ok: false, status: "needs_human_verify", verifyType: "captcha_html_response", reason: "触发抖店安全验证（下载返回验证页 HTML）" };
        }
        if (ct.includes("text/html") || /^<(?:!doctype\\s+html|html\\b|head\\b|body\\b|script\\b)/i.test(trimmedHead)) {
          recFlight(resp.status, "ok");
          return { ok: false, status: "failed", reason: "下载接口返回 HTML 页面而非导出文件" };
        }
      }
      recFlight(resp.status, "ok");
      if (bytes.length >= 8 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04 && (bytes[6] & 1) === 1) {
        return { ok: false, status: "needs_human_verify", verifyType: "password_zip", reason: "导出压缩包已加密，需人工获取解压密码" };
      }
      return { ok: true, bytes };
    });
    if (out?._sentinel === "captcha" || (out?._error && isVerifyCenterActive())) return { ok: false, status: "needs_human_verify", verifyType: "captcha", reason: "下载阶段触发抖店安全验证" };
    if (out?._sentinel === "timeout") return { ok: false, status: "failed", reason: "导出文件下载超时" };
    if (out?._error) return { ok: false, status: "failed", reason: "下载异常：" + (out._error?.message ? String(out._error.message).slice(0, 80) : "unknown") };
    return out || { ok: false, status: "failed", reason: "下载中断" };
  }
  const failOut = (status, reason, extra = {}) => ({
    ok: status === "queued", reportKind: REPORT_KIND, status, exportPageUrl: EXPORT_PAGE_URL, saveDir: SAVE_DIR,
    ...(extra.verifyType ? { verifyType: extra.verifyType } : {}), ...(extra.taskId ? { taskId: extra.taskId } : {}),
    ...(extra.fileName ? { fileName: extra.fileName } : {}), ...(reason ? { reason } : {}),
  });
  const downloadOut = async (url, init, taskId, fileName, failLabel) => {
    const bin = await safeFetchBinary(url, init);
    if (!bin.ok) return failOut(bin.status || "failed", bin.reason || failLabel, { verifyType: bin.verifyType, taskId, fileName });
    const fileBase64 = bytesToBase64(bin.bytes);
    if (!fileBase64) return failOut("failed", "导出文件编码为空", { taskId, fileName });
    return { ok: true, reportKind: REPORT_KIND, status: "downloaded", exportPageUrl: EXPORT_PAGE_URL, saveDir: SAVE_DIR, taskId, fileName, fileBase64 };
  };
  const fetchChecked = async (url, init, extra = {}) => {
    const res = await safeFetchJson(url, init), gate = checkExportGate(res);
    return gate.blocked ? { blocked: failOut(gate.status, gate.reason, { verifyType: gate.verifyType, ...extra }) } : { res };
  };
  const pollLoop = async (tries, delayMs, step) => {
    const effTries = MAX_POLL_TRIES_OVERRIDE > 0 ? MAX_POLL_TRIES_OVERRIDE : tries;
    const effDelay = POLL_DELAY_MS_OVERRIDE >= 0 ? POLL_DELAY_MS_OVERRIDE : delayMs;
    for (let i = 0; i < effTries; i++) {
      const r = await step();
      if (r) return r;
      if (i + 1 < effTries && effDelay > 0) await sleep(effDelay);
    }
    return null;
  };
  const token = getDoudianInitialToken(), ttwid = getTtwid();
  const tokenQs = token ? "&__token=" + encodeURIComponent(token) : "", ttwidQs = ttwid ? "&ttwid=" + encodeURIComponent(ttwid) : "";

  if (REPORT_KIND === "orders") {
    let taskId = RESUME_TASK_ID;
    if (!taskId) {
      const pre = await fetchChecked("${DOUDIAN_API_ENDPOINTS.orderExportCheckAllow}?come_from=pc&aid=4272&appid=1&_bid=ffa_order&order_status=stock_up&create_time_start=" + START_SEC + "&create_time_end=" + END_SEC + ttwidQs + tokenQs, { credentials: "include" });
      if (pre.blocked) return pre.blocked;
      const cr = await fetchChecked("${DOUDIAN_API_ENDPOINTS.orderExportCreate}?come_from=pc&aid=4272&appid=1&_bid=ffa_order" + tokenQs, {
        method: "POST", credentials: "include", headers: { "content-type": "application/json" },
        body: JSON.stringify({ come_from: "pc", aid: 4272, ...(ttwid ? { ttwid } : {}), order_status: "stock_up", create_time_start: START_SEC, create_time_end: END_SEC, report_type: "STANDARD", file_type: "csv" }),
      });
      if (cr.blocked) return cr.blocked;
      taskId = String(cr.res.body?.data?.task_id ?? cr.res.body?.task_id ?? "").trim();
      if (!taskId) return failOut("failed", "订单导出未返回 task_id");
    }
    let foundOrderTask = false, missingOrderTries = 0;
    const polled = await pollLoop(12, 2500, async () => {
      const p = await fetchChecked("${DOUDIAN_API_ENDPOINTS.orderExportQueryStatus}?task_id_list=" + encodeURIComponent(taskId) + "&come_from=pc&aid=4272&appid=1&_bid=ffa_order" + tokenQs, { credentials: "include" }, { taskId });
      if (p.blocked) return { out: p.blocked };
      const rd = p.res.body?.data, tasks = Array.isArray(rd) ? rd : Array.isArray(rd?.task_list) ? rd.task_list : rd && typeof rd === "object" ? [rd] : [];
      const matched = tasks.find((t) => String(t?.task_id ?? "") === taskId) || null;
      if (!matched) {
        if (RESUME_TASK_ID && ++missingOrderTries >= 2) return { out: failOut("failed", "未在订单导出状态查询中找到任务 " + taskId, { taskId }) };
        return null;
      }
      foundOrderTask = true;
      missingOrderTries = 0;
      const st = Number(matched?.status ?? 1);
      if (st === 2) return { ready: true };
      if (st === 3) return { out: failOut("failed", "抖店订单导出任务处理失败", { taskId }) };
      return null;
    });
    if (polled?.out) return polled.out;
    if (!polled?.ready) {
      if (RESUME_TASK_ID && !foundOrderTask && missingOrderTries >= 2) return failOut("failed", "未在订单导出状态查询中找到任务 " + taskId, { taskId });
      return failOut("queued", "订单导出任务仍在排队生成，请等待 Frontier export_ready 通知或在导出中心下载", { taskId });
    }
    const dlUrl = "${DOUDIAN_API_ENDPOINTS.orderExportDownloadFile}?task_id=" + encodeURIComponent(taskId) + "&come_from=pc&aid=4272&appid=1&_bid=ffa_order" + tokenQs;
    const dl = await fetchChecked(dlUrl, { credentials: "include" }, { taskId });
    if (dl.blocked) return dl.blocked;
    const fileName = String(dl.res.body?.data?.file_name || ("orders_export_" + taskId + ".csv")).trim();
    return downloadOut(dlUrl + "&file_name=" + encodeURIComponent(fileName), { credentials: "include" }, taskId, fileName, "订单导出文件下载失败");
  }
  if (REPORT_KIND === "aftersales") {
    const qs = "?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg";
    let taskId = RESUME_TASK_ID;
    if (!taskId) {
      const cfg = await fetchChecked("/shopuser/aftersale/export/config" + qs, { credentials: "include" });
      if (cfg.blocked) return cfg.blocked;
      const cd = cfg.res.body?.data || {};
      const defaults = Array.isArray(cd.default_selected_fields) ? cd.default_selected_fields : [];
      const remembered = Array.isArray(cd.remembered_fields) ? cd.remembered_fields : [];
      const fields = [...new Set([...(remembered.length > 0 ? remembered : defaults), "order_id"])];
      const cr = await fetchChecked("/shopuser/aftersale/export" + qs, {
        method: "POST", credentials: "include", headers: { "content-type": "application/json" },
        body: JSON.stringify({ apply_time_start: START_SEC, apply_time_end: END_SEC, order_by: ["apply_time desc"], conf_version: "v13", after_sale_status: "", after_sale_type: "", ...(Number(cd.export_version ?? 2) === 2 && fields.length > 0 ? { custom_export_fields: fields, remember_choice: false } : {}) }),
      });
      if (cr.blocked) return cr.blocked;
      taskId = String(cr.res.body?.data?.task_id ?? cr.res.body?.task_id ?? "").trim();
      if (!taskId) return failOut("failed", "售后导出未返回 task_id");
    }
    let foundAftersaleTask = false, missingAftersaleTries = 0, lastAftersaleStatus = 0;
    const polled = await pollLoop(12, 2500, async () => {
      const h = await fetchChecked("/shopuser/aftersale/export/history" + qs, { credentials: "include" }, { taskId });
      if (h.blocked) return { out: h.blocked };
      const list = Array.isArray(h.res.body?.data?.task_list) ? h.res.body.data.task_list : [];
      const cur = list.find((t) => String(t?.task_id ?? "") === taskId) || null;
      if (!cur) {
        if (RESUME_TASK_ID && ++missingAftersaleTries >= 2) return { out: failOut("failed", "未在售后导出历史中找到任务 " + taskId, { taskId }) };
        return null;
      }
      foundAftersaleTask = true;
      missingAftersaleTries = 0;
      if (!taskId) taskId = String(cur.task_id ?? "").trim();
      const st = Number(cur?.status ?? 1);
      lastAftersaleStatus = st;
      if ((st === 2 || st === 20) && cur?.resource_url) return { url: String(cur.resource_url).trim() };
      if (st === 3) return { out: failOut("failed", String(cur?.error_message || "售后导出任务失败"), { taskId }) };
      return null;
    });
    if (polled?.out) return polled.out;
    if (!polled?.url) {
      if (RESUME_TASK_ID && !foundAftersaleTask && missingAftersaleTries >= 2) return failOut("failed", "未在售后导出历史中找到任务 " + taskId, { taskId });
      if (lastAftersaleStatus === 2 || lastAftersaleStatus === 20) return failOut("failed", "售后导出任务已完成但缺少下载链接", { taskId });
      if (!taskId) return failOut("failed", "售后导出任务未返回 task_id 且未在历史中命中任务");
      return failOut("queued", "售后导出任务仍在生成中，请稍后在售后导出历史查看", { taskId });
    }
    return downloadOut(polled.url, { credentials: "same-origin" }, taskId, "aftersales_export_" + (taskId || Date.now()) + ".xlsx", "售后导出文件下载失败");
  }
  if (REPORT_KIND === "parcels") {
    const hdrs = { credentials: "include", headers: { "Package-Version": "v4" } };
    let taskId = RESUME_TASK_ID;
    if (!taskId) {
      const cr = await fetchChecked("/shopuser/power/exportPackageList?deliveryTimeStart=" + START_SEC + "&deliveryTimeEnd=" + END_SEC + "&orderColumn=delivery_time&orderType=2&queryType=0&hasCompensationAmount=0&exceptionSubType=&appid=1", hdrs);
      if (cr.blocked) return cr.blocked;
      taskId = String(cr.res.body?.data?.taskId ?? cr.res.body?.data?.task_id ?? cr.res.body?.taskId ?? "").trim();
      if (!taskId) return failOut("failed", "包裹中心导出未返回 taskId");
    }
    let foundParcelTask = false, missingParcelTries = 0;
    const polled = await pollLoop(15, 1500, async () => {
      const p = await fetchChecked("/shopuser/power/queryExceptionExportStatus?task_id_list=" + encodeURIComponent(taskId) + "&appid=1", hdrs, { taskId });
      if (p.blocked) return { out: p.blocked };
      const arr = Array.isArray(p.res.body?.data) ? p.res.body.data : [];
      const matched = arr.find((t) => String(t?.task_id ?? t?.taskId ?? "") === taskId) || null;
      if (!matched) {
        if (RESUME_TASK_ID && ++missingParcelTries >= 2) return { out: failOut("failed", "未在包裹中心导出状态查询中找到任务 " + taskId, { taskId }) };
        return null;
      }
      foundParcelTask = true;
      missingParcelTries = 0;
      const st = String(matched?.status ?? "").toUpperCase();
      if (st === "SUCCESS" || st === "2") return { ready: true };
      if (st === "FAILED" || st === "3") return { out: failOut("failed", "包裹中心导出任务失败", { taskId }) };
      return null;
    });
    if (polled?.out) return polled.out;
    if (!polled?.ready) {
      if (RESUME_TASK_ID && !foundParcelTask && missingParcelTries >= 2) return failOut("failed", "未在包裹中心导出状态查询中找到任务 " + taskId, { taskId });
      return failOut("queued", "包裹中心导出任务仍在生成中", { taskId });
    }
    return downloadOut("/shopuser/power/downloadPackageException?task_id=" + encodeURIComponent(taskId) + "&appid=1", hdrs, taskId, "parcels_export_" + taskId + ".xlsx", "包裹导出文件下载失败");
  }
  if (REPORT_KIND === "shipping_bills") {
    let taskId = RESUME_TASK_ID;
    if (!taskId) {
      const cr = await fetchChecked("${DOUDIAN_API_ENDPOINTS.settlementExportList}?exportType=113&bizCodes=ONLINE-DELIVER&settleTimeStart=" + START_SEC + "&settleTimeEnd=" + END_SEC + "&_bid=settlement_fxg", { credentials: "include" });
      if (cr.blocked) return cr.blocked;
      taskId = String(cr.res.body?.data?.taskId ?? cr.res.body?.data?.id ?? "").trim();
      if (!taskId) return failOut("failed", "运费账单导出未返回 taskId");
    }
    let foundBillTask = false, missingBillTries = 0, lastBillStatus = 0;
    const polled = await pollLoop(12, 2500, async () => {
      const l = await fetchChecked("${DOUDIAN_API_ENDPOINTS.settlementListExportTask}?page=1&pageSize=10&exportType=113&_bid=settlement_fxg", { credentials: "include" }, { taskId });
      if (l.blocked) return { out: l.blocked };
      const list = Array.isArray(l.res.body?.data?.list) ? l.res.body.data.list : (Array.isArray(l.res.body?.data) ? l.res.body.data : []);
      const cur = list.find((t) => String(t?.taskId ?? t?.id ?? "") === taskId) || null;
      if (!cur) {
        if (RESUME_TASK_ID && ++missingBillTries >= 2) return { out: failOut("failed", "未在运费账单导出历史中找到任务 " + taskId, { taskId }) };
        return null;
      }
      foundBillTask = true;
      missingBillTries = 0;
      if (!taskId) taskId = String(cur.taskId ?? cur.id ?? "").trim();
      lastBillStatus = Number(cur.status ?? 0);
      if (lastBillStatus === 60 && cur.downloadUrl) {
        return { url: String(cur.downloadUrl).trim(), fileName: String(cur.fileName || ("shipping_bills_" + (taskId || Date.now()) + ".xlsx")).trim() };
      }
      if (lastBillStatus === 70 || lastBillStatus === 50 || /fail/i.test(String(cur.statusDesc || ""))) {
        return { out: failOut("failed", String(cur.failReason || cur.statusDesc || "运费账单导出失败"), { taskId }) };
      }
      return null;
    });
    if (polled?.out) return polled.out;
    if (!polled?.url) {
      if (RESUME_TASK_ID && !foundBillTask && missingBillTries >= 2) return failOut("failed", "未在运费账单导出历史中找到任务 " + taskId, { taskId });
      if (lastBillStatus === 60) return failOut("failed", "运费账单导出任务已完成但缺少下载链接", { taskId });
      if (!taskId) return failOut("failed", "运费账单导出任务未返回 taskId 且未在历史中命中任务");
      return failOut("queued", "运费账单导出任务仍在生成中", { taskId });
    }
    return downloadOut(polled.url, { credentials: "same-origin" }, taskId, polled.fileName, "运费账单导出文件下载失败");
  }
  return failOut("failed", "不支持的导出报表类型：" + REPORT_KIND);
})()`;
}
