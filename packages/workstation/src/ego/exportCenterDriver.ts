import type { DoudianExportReportKind } from "@wxtz/shared";
import { buildInPageRiskFetchSnippet, classifyDoudianApiRisk, type InPageRiskFetchOptions } from "./riskGuard.ts";

export interface ExportVerifyGateClassification {
  blocked: boolean;
  verifyType?: string;
  reason?: string;
}

const COOLDOWN_MSG_RE = /冷却|频繁|分钟内只能|间隔请保持|3\s*分钟|5\s*分钟|请勿重复|稍后再试|操作过于频繁/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Pure Fail-Closed classifier for Doudian Export Center pre-check, creation, and download responses.
 * Detects SMS/email/slide/block/apply_quota verification gates, encrypted-zip password popups,
 * `is_allow === false` rejections, and 3-min/5-min export cooldowns.
 */
export function classifyExportVerifyGate(body: unknown): ExportVerifyGateClassification {
  const apiRisk = classifyDoudianApiRisk({ body });
  if (apiRisk.kind !== "ok") {
    return {
      blocked: true,
      verifyType: apiRisk.verifyType ?? apiRisk.kind,
      reason: apiRisk.reason ?? "触发抖店风控或登录校验",
    };
  }

  if (!isRecord(body)) {
    return { blocked: false };
  }

  const data = isRecord(body.data) ? body.data : undefined;
  const rawVerifyType = String(data?.verify_type ?? body.verify_type ?? "").trim();
  if (rawVerifyType && rawVerifyType !== "0") {
    return {
      blocked: true,
      verifyType: rawVerifyType,
      reason: `抖店导出需人工完成 ${rawVerifyType} 验证`,
    };
  }

  if (data?.need_popup === true || body.need_popup === true) {
    const popupParams = isRecord(data?.popup_params) ? data.popup_params : isRecord(body.popup_params) ? body.popup_params : undefined;
    const sendText = String(popupParams?.send_text ?? "").trim();
    return {
      blocked: true,
      verifyType: "password_zip",
      reason: sendText || "抖店导出文件为加密压缩包，需人工在导出中心获取解压密码",
    };
  }

  const rejectReason = String(data?.reject_reason ?? body.reject_reason ?? "").trim();
  const alertMessage = String(data?.alert_message ?? body.alert_message ?? "").trim();
  const topMsg = String(body.msg ?? body.message ?? data?.error_message ?? "").trim();
  const combinedMsg = [rejectReason, alertMessage, topMsg].filter(Boolean).join("；");

  if (COOLDOWN_MSG_RE.test(combinedMsg)) {
    return {
      blocked: true,
      verifyType: "cooldown",
      reason: combinedMsg || "抖店导出处于冷却间隔，请稍后再试",
    };
  }

  if (data?.is_allow === false || body.is_allow === false) {
    return {
      blocked: true,
      verifyType: "not_allowed",
      reason: rejectReason || alertMessage || "抖店暂不允许创建导出任务",
    };
  }

  return { blocked: false };
}

export const EXPORT_PAGE_URLS: Readonly<Record<DoudianExportReportKind, string>> = Object.freeze({
  orders: "https://fxg.jinritemai.com/ffa/morder/order/export",
  aftersales: "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list",
  parcels: "https://fxg.jinritemai.com/ffa/morder/logistics/parcelcenter",
  shipping_bills: "https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping",
});

/**
 * Builds a self-contained in-page async IIFE executing one of the 4 verified zero-DOM-click Doudian
 * Export Center protocols via string-URL `window.fetch` (preserving `bdms`/`TTGCaptcha`/`secsdk.csrf`).
 *
 * Returns `{ ok, reportKind, status, verifyType?, exportPageUrl, taskId?, fileName?, fileBase64?, saveDir, reason? }`.
 * Node writes `fileBase64` into `saveDir` when `status === "downloaded"`.
 * NEVER bypasses CAPTCHA/SMS/email/quota — always Fail-Closed returns `needs_human_verify` or `cooldown`.
 */
export function buildExportTriggerScriptSnippet(params: {
  reportKind: DoudianExportReportKind;
  startSec: number;
  endSec: number;
  saveDir: string;
  inPageRateOpts?: InPageRiskFetchOptions;
}): string {
  const reportKind = params.reportKind;
  const startSec = Math.max(0, Math.floor(params.startSec));
  const endSec = Math.max(startSec, Math.floor(params.endSec));
  const saveDir = params.saveDir;
  const exportPageUrl = EXPORT_PAGE_URLS[reportKind];

  return `(async () => {
  ${buildInPageRiskFetchSnippet(params.inPageRateOpts)}
  const REPORT_KIND = ${JSON.stringify(reportKind)};
  const START_SEC = ${startSec};
  const END_SEC = ${endSec};
  const SAVE_DIR = ${JSON.stringify(saveDir)};
  const EXPORT_PAGE_URL = ${JSON.stringify(exportPageUrl)};
  const COOLDOWN_RE = /冷却|频繁|分钟内只能|间隔请保持|3\\s*分钟|5\\s*分钟|请勿重复|稍后再试|操作过于频繁/i;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function getTtwid() {
    try {
      const raw = localStorage.getItem("__tea_cache_tokens_1215");
      if (!raw) return "";
      const obj = JSON.parse(raw);
      return String(obj?.web_id || "").trim();
    } catch {
      return "";
    }
  }

  function checkExportGate(res) {
    if (!res) {
      return { blocked: true, status: "failed", reason: "导出请求无响应" };
    }
    if (res.captchaDetected || res.authRedirected) {
      return {
        blocked: true,
        status: "needs_human_verify",
        verifyType: res.verifyType || (res.authRedirected ? "auth_expired" : "captcha"),
        reason: res.reason || (res.authRedirected ? "抖店登录已失效，需人工重新登录" : "触发抖店安全验证，需人工在页面完成"),
      };
    }
    const body = res.body;
    const data = body && typeof body === "object" && body.data && typeof body.data === "object" && !Array.isArray(body.data)
      ? body.data
      : null;
    const rawVt = String(data?.verify_type ?? body?.verify_type ?? "").trim();
    if (rawVt && rawVt !== "0") {
      return {
        blocked: true,
        status: "needs_human_verify",
        verifyType: rawVt,
        reason: "抖店导出需人工完成 " + rawVt + " 验证",
      };
    }
    if (data?.need_popup === true || body?.need_popup === true) {
      const sendText = String(data?.popup_params?.send_text ?? body?.popup_params?.send_text ?? "").trim();
      return {
        blocked: true,
        status: "needs_human_verify",
        verifyType: "password_zip",
        reason: sendText || "导出文件为加密压缩包，需人工在导出中心获取解压密码",
      };
    }
    const msg = [
      String(data?.reject_reason ?? body?.reject_reason ?? "").trim(),
      String(data?.alert_message ?? body?.alert_message ?? "").trim(),
      String(body?.msg ?? body?.message ?? data?.error_message ?? "").trim(),
    ].filter(Boolean).join("；");
    if (COOLDOWN_RE.test(msg)) {
      return {
        blocked: true,
        status: "cooldown",
        verifyType: "cooldown",
        reason: msg || "抖店导出处于冷却期，请稍后再试",
      };
    }
    if (data?.is_allow === false || body?.is_allow === false) {
      return {
        blocked: true,
        status: "needs_human_verify",
        verifyType: "not_allowed",
        reason: msg || "抖店暂不允许创建导出任务",
      };
    }
    if (!res.ok) {
      return { blocked: true, status: "failed", reason: res.reason || msg || "导出接口请求失败" };
    }
    const rawCode = body && typeof body === "object" ? (body.code ?? body.st ?? body.err_no ?? body.errno) : undefined;
    const codeStr = rawCode === undefined || rawCode === null ? "" : String(rawCode).trim();
    if (codeStr && codeStr !== "0") {
      if (COOLDOWN_RE.test(msg)) {
        return { blocked: true, status: "cooldown", verifyType: "cooldown", reason: msg };
      }
      return { blocked: true, status: "failed", reason: msg || ("导出接口返回错误码 " + codeStr) };
    }
    return { blocked: false };
  }

  function bytesToBase64(bytes) {
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      binary += String.fromCharCode.apply(null, Array.from(sub));
    }
    return btoa(binary);
  }

  async function safeFetchBinary(urlString, init = {}, timeoutMs = 25000) {
    const reqUrl = String(urlString || "");
    const safeReqPath = sanitizeFlightUrl(reqUrl);
    if (isVerifyCenterActive()) {
      return { ok: false, status: "needs_human_verify", verifyType: "captcha", reason: "触发抖店安全验证" };
    }
    const rateSlot = await acquireInPageRateSlot(reqUrl);
    if (rateSlot.abortedByCaptcha) {
      return { ok: false, status: "needs_human_verify", verifyType: "captcha", reason: "下载等待限流期间触发抖店安全验证" };
    }
    const reqStartedAt = Date.now();
    const recordBinaryFlight = (httpStatus, riskKind, verifyType) => {
      pushWxtzFlightRecord({
        ts: Date.now(),
        method: String((init && typeof init === "object" && init.method) || "GET").toUpperCase(),
        path: safeReqPath,
        status: Number(httpStatus || 0),
        durationMs: Math.max(0, Date.now() - reqStartedAt),
        riskKind,
        ...(verifyType ? { verifyType } : {}),
      });
    };
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    let settled = false;
    let timer = null;
    const stopTimer = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const sentinel = new Promise((resolve) => {
      const started = Date.now();
      timer = window.setInterval(() => {
        if (settled) { stopTimer(); return; }
        if (isVerifyCenterActive()) {
          settled = true;
          stopTimer();
          resolve({ ok: false, status: "needs_human_verify", verifyType: "captcha", reason: "下载阶段触发抖店安全验证" });
        } else if (Date.now() - started >= timeoutMs) {
          settled = true;
          stopTimer();
          try { ctrl?.abort(); } catch {}
          resolve({ ok: false, status: "failed", reason: "导出文件下载超时" });
        }
      }, 100);
    });
    const run = (async () => {
      try {
        const resp = await window.fetch(reqUrl, {
          credentials: "include",
          ...(init && typeof init === "object" ? init : {}),
          ...(ctrl ? { signal: ctrl.signal } : {}),
        });
        if (settled) return null;
        settled = true;
        stopTimer();
        const vh = resp.headers.get("bdturing-verify") || resp.headers.get("x-vc-bdturing-parameters");
        if (vh) {
          recordBinaryFlight(resp.status, "captcha", "bdturing_header");
          return { ok: false, status: "needs_human_verify", verifyType: "bdturing_header", reason: "下载响应触发风控验证" };
        }
        if (resp.status === 401 || (resp.redirected && /\\/login|passport/i.test(String(resp.url || "")))) {
          recordBinaryFlight(resp.status, "auth_expired", "auth_expired");
          return { ok: false, status: "needs_human_verify", verifyType: "auth_expired", reason: "抖店登录已失效" };
        }
        if (resp.status === 403 || resp.status === 429) {
          recordBinaryFlight(resp.status, "captcha", resp.status === 429 ? "rate_limit" : "block");
          return { ok: false, status: "needs_human_verify", verifyType: resp.status === 429 ? "rate_limit" : "block", reason: "下载返回 HTTP " + resp.status };
        }
        if (resp.status !== 200) {
          recordBinaryFlight(resp.status, "ok");
          return { ok: false, status: "failed", reason: "下载文件返回 HTTP " + resp.status };
        }
        const ct = String(resp.headers.get("content-type") || "").toLowerCase();
        const buf = await resp.arrayBuffer();
        const bytes = new Uint8Array(buf);
        if (ct.includes("application/json")) {
          const text = new TextDecoder("utf-8").decode(bytes);
          try {
            const parsed = JSON.parse(text);
            const g = checkExportGate({ ok: true, status: 200, body: parsed, captchaDetected: false, authRedirected: false });
            if (g.blocked) {
              recordBinaryFlight(resp.status, g.verifyType === "auth_expired" ? "auth_expired" : "captcha", g.verifyType);
              return { ok: false, status: g.status, verifyType: g.verifyType, reason: g.reason };
            }
          } catch {}
          recordBinaryFlight(resp.status, "ok");
          return { ok: false, status: "failed", reason: "下载接口返回 JSON 而非文件内容" };
        }
        recordBinaryFlight(resp.status, "ok");
        // Detect password-protected ZIP (PK\\x03\\x04 with general-purpose bit 0 encryption flag set)
        if (bytes.length >= 8 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04 && (bytes[6] & 1) === 1) {
          return { ok: false, status: "needs_human_verify", verifyType: "password_zip", reason: "导出压缩包已加密，需人工获取解压密码" };
        }
        return { ok: true, bytes, contentDisposition: String(resp.headers.get("content-disposition") || "") };
      } catch (err) {
        if (settled) return null;
        settled = true;
        stopTimer();
        if (isVerifyCenterActive()) {
          return { ok: false, status: "needs_human_verify", verifyType: "captcha", reason: "下载阶段触发抖店安全验证" };
        }
        return { ok: false, status: "failed", reason: "下载异常：" + (err && err.message ? String(err.message).slice(0, 80) : "unknown") };
      }
    })();
    const out = await Promise.race([run, sentinel]);
    stopTimer();
    return out || { ok: false, status: "failed", reason: "下载中断" };
  }

  function failOut(status, reason, extra = {}) {
    return {
      ok: status === "queued",
      reportKind: REPORT_KIND,
      status,
      exportPageUrl: EXPORT_PAGE_URL,
      saveDir: SAVE_DIR,
      ...(extra.verifyType ? { verifyType: extra.verifyType } : {}),
      ...(extra.taskId ? { taskId: extra.taskId } : {}),
      ...(extra.fileName ? { fileName: extra.fileName } : {}),
      ...(reason ? { reason } : {}),
    };
  }

  const token = getDoudianInitialToken();
  const ttwid = getTtwid();
  const tokenQs = token ? "&__token=" + encodeURIComponent(token) : "";
  const ttwidQs = ttwid ? "&ttwid=" + encodeURIComponent(ttwid) : "";

  if (REPORT_KIND === "orders") {
    // Step 1: checkIsAllowExport pre-flight
    const preUrl = "/order/torder/checkIsAllowExport?come_from=pc&aid=4272&appid=1&_bid=ffa_order&order_status=stock_up&create_time_start=" +
      START_SEC + "&create_time_end=" + END_SEC + ttwidQs + tokenQs;
    const preRes = await safeFetchJson(preUrl, { credentials: "include" });
    const preGate = checkExportGate(preRes);
    if (preGate.blocked) return failOut(preGate.status, preGate.reason, { verifyType: preGate.verifyType });

    // Step 2: submit STANDARD csv export task
    const createUrl = "/order/torder/export?come_from=pc&aid=4272&appid=1&_bid=ffa_order" + tokenQs;
    const createRes = await safeFetchJson(createUrl, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        come_from: "pc",
        aid: 4272,
        ...(ttwid ? { ttwid } : {}),
        order_status: "stock_up",
        create_time_start: START_SEC,
        create_time_end: END_SEC,
        report_type: "STANDARD",
        file_type: "csv",
      }),
    });
    const createGate = checkExportGate(createRes);
    if (createGate.blocked) return failOut(createGate.status, createGate.reason, { verifyType: createGate.verifyType });

    // Step 3: discover task_id from exportHistory
    let taskId = String(createRes.body?.data?.task_id ?? createRes.body?.task_id ?? "").trim();
    if (!taskId) {
      const histUrl = "/order/torder/exportHistory?page=1&size=10&come_from=pc&aid=4272&appid=1&_bid=ffa_order" + tokenQs;
      const histRes = await safeFetchJson(histUrl, { credentials: "include" });
      const histGate = checkExportGate(histRes);
      if (histGate.blocked) return failOut(histGate.status, histGate.reason, { verifyType: histGate.verifyType });
      const list = Array.isArray(histRes.body?.data?.task_list) ? histRes.body.data.task_list : [];
      taskId = String(list[0]?.task_id ?? "").trim();
    }
    if (!taskId) return failOut("failed", "订单导出已提交但未在 exportHistory 中找到 task_id");

    // Step 4: poll queryDownloadStatus until status === 2
    let ready = false;
    for (let i = 0; i < 12; i++) {
      const pollUrl = "/order/torder/queryDownloadStatus?task_id_list=" + encodeURIComponent(taskId) + "&come_from=pc&aid=4272&appid=1&_bid=ffa_order" + tokenQs;
      const pollRes = await safeFetchJson(pollUrl, { credentials: "include" });
      const pollGate = checkExportGate(pollRes);
      if (pollGate.blocked) return failOut(pollGate.status, pollGate.reason, { verifyType: pollGate.verifyType, taskId });
      const rawData = pollRes.body?.data;
      const tasks = Array.isArray(rawData)
        ? rawData
        : Array.isArray(rawData?.task_list)
          ? rawData.task_list
          : rawData && typeof rawData === "object"
            ? [rawData]
            : [];
      const cur = tasks.find((t) => String(t?.task_id ?? "") === taskId) || tasks[0];
      const st = Number(cur?.status ?? 1);
      if (st === 2) { ready = true; break; }
      if (st === 3) return failOut("failed", "抖店订单导出任务处理失败", { taskId });
      await sleep(2500);
    }
    if (!ready) {
      return failOut("queued", "订单导出任务仍在排队生成，请等待 Frontier export_ready 通知或在导出中心下载", { taskId });
    }

    // Step 5a: JSON download pre-check (file_name omitted)
    const dlCheckUrl = "/order/torder/exportHistory/downloadfile?task_id=" + encodeURIComponent(taskId) + "&come_from=pc&aid=4272&appid=1&_bid=ffa_order" + tokenQs;
    const dlCheckRes = await safeFetchJson(dlCheckUrl, { credentials: "include" });
    const dlCheckGate = checkExportGate(dlCheckRes);
    if (dlCheckGate.blocked) {
      return failOut(dlCheckGate.status, dlCheckGate.reason, { verifyType: dlCheckGate.verifyType, taskId });
    }
    const fileName = String(dlCheckRes.body?.data?.file_name || ("orders_export_" + taskId + ".csv")).trim();

    // Step 5b: binary download (file_name appended)
    const dlBinUrl = dlCheckUrl + "&file_name=" + encodeURIComponent(fileName);
    const binRes = await safeFetchBinary(dlBinUrl, { credentials: "include" });
    if (!binRes.ok) {
      return failOut(binRes.status || "failed", binRes.reason || "订单导出文件下载失败", { verifyType: binRes.verifyType, taskId, fileName });
    }
    return {
      ok: true,
      reportKind: REPORT_KIND,
      status: "downloaded",
      exportPageUrl: EXPORT_PAGE_URL,
      saveDir: SAVE_DIR,
      taskId,
      fileName,
      fileBase64: bytesToBase64(binRes.bytes),
    };
  }

  if (REPORT_KIND === "aftersales") {
    // Step 1: fetch export config
    const cfgUrl = "/shopuser/aftersale/export/config?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg";
    const cfgRes = await safeFetchJson(cfgUrl, { credentials: "include" });
    const cfgGate = checkExportGate(cfgRes);
    if (cfgGate.blocked) return failOut(cfgGate.status, cfgGate.reason, { verifyType: cfgGate.verifyType });
    const cfgData = cfgRes.body?.data || {};
    const exportVersion = Number(cfgData.export_version ?? 2);
    const fields = Array.isArray(cfgData.remembered_fields) && cfgData.remembered_fields.length > 0
      ? cfgData.remembered_fields
      : Array.isArray(cfgData.default_selected_fields)
        ? cfgData.default_selected_fields
        : [];

    // Step 2: submit export task
    const createUrl = "/shopuser/aftersale/export?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg";
    const createBody = {
      apply_time_start: START_SEC,
      apply_time_end: END_SEC,
      order_by: ["apply_time desc"],
      conf_version: "v13",
      after_sale_status: "",
      after_sale_type: "",
      ...(exportVersion === 2 && fields.length > 0 ? { custom_export_fields: fields, remember_choice: true } : {}),
    };
    const createRes = await safeFetchJson(createUrl, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(createBody),
    });
    const createGate = checkExportGate(createRes);
    if (createGate.blocked) return failOut(createGate.status, createGate.reason, { verifyType: createGate.verifyType });
    let taskId = String(createRes.body?.data?.task_id ?? createRes.body?.task_id ?? "").trim();

    // Step 3: poll export/history until resource_url ready
    let resourceUrl = "";
    for (let i = 0; i < 12; i++) {
      const histUrl = "/shopuser/aftersale/export/history?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg";
      const histRes = await safeFetchJson(histUrl, { credentials: "include" });
      const histGate = checkExportGate(histRes);
      if (histGate.blocked) return failOut(histGate.status, histGate.reason, { verifyType: histGate.verifyType, taskId });
      const list = Array.isArray(histRes.body?.data?.task_list) ? histRes.body.data.task_list : [];
      const cur = (taskId ? list.find((t) => String(t?.task_id ?? "") === taskId) : null) || list[0];
      if (cur && !taskId) taskId = String(cur.task_id ?? "").trim();
      const st = Number(cur?.status ?? 1);
      if ((st === 2 || st === 20) && cur?.resource_url) {
        resourceUrl = String(cur.resource_url).trim();
        break;
      }
      if (st === 3) {
        return failOut("failed", String(cur?.error_message || "售后导出任务失败"), { taskId });
      }
      await sleep(2500);
    }
    if (!resourceUrl) {
      return failOut("queued", "售后导出任务仍在生成中，请稍后在售后导出历史查看", { taskId });
    }
    const fileName = "aftersales_export_" + (taskId || Date.now()) + ".xlsx";
    const binRes = await safeFetchBinary(resourceUrl, { credentials: "same-origin" });
    if (!binRes.ok) {
      return failOut(binRes.status || "failed", binRes.reason || "售后导出文件下载失败", { verifyType: binRes.verifyType, taskId, fileName });
    }
    return {
      ok: true,
      reportKind: REPORT_KIND,
      status: "downloaded",
      exportPageUrl: EXPORT_PAGE_URL,
      saveDir: SAVE_DIR,
      taskId,
      fileName,
      fileBase64: bytesToBase64(binRes.bytes),
    };
  }

  if (REPORT_KIND === "parcels") {
    const createUrl = "/shopuser/power/exportPackageList?deliveryTimeStart=" + START_SEC +
      "&deliveryTimeEnd=" + END_SEC +
      "&orderColumn=delivery_time&orderType=2&queryType=0&hasCompensationAmount=0&exceptionSubType=&appid=1";
    const createRes = await safeFetchJson(createUrl, {
      credentials: "include",
      headers: { "Package-Version": "v4" },
    });
    const createGate = checkExportGate(createRes);
    if (createGate.blocked) return failOut(createGate.status, createGate.reason, { verifyType: createGate.verifyType });
    const taskId = String(createRes.body?.data?.taskId ?? createRes.body?.data?.task_id ?? createRes.body?.taskId ?? "").trim();
    if (!taskId) return failOut("failed", "包裹中心导出未返回 taskId");

    let ready = false;
    for (let i = 0; i < 15; i++) {
      const pollUrl = "/shopuser/power/queryExceptionExportStatus?task_id_list=" + encodeURIComponent(taskId) + "&appid=1";
      const pollRes = await safeFetchJson(pollUrl, {
        credentials: "include",
        headers: { "Package-Version": "v4" },
      });
      const pollGate = checkExportGate(pollRes);
      if (pollGate.blocked) return failOut(pollGate.status, pollGate.reason, { verifyType: pollGate.verifyType, taskId });
      const arr = Array.isArray(pollRes.body?.data) ? pollRes.body.data : [];
      const cur = arr.find((t) => String(t?.task_id ?? t?.taskId ?? "") === taskId) || arr[0];
      const st = String(cur?.status ?? "").toUpperCase();
      if (st === "SUCCESS" || st === "2") { ready = true; break; }
      if (st === "FAILED" || st === "3") return failOut("failed", "包裹中心导出任务失败", { taskId });
      await sleep(1500);
    }
    if (!ready) {
      return failOut("queued", "包裹中心导出任务仍在生成中", { taskId });
    }
    const dlUrl = "/shopuser/power/downloadPackageException?task_id=" + encodeURIComponent(taskId) + "&appid=1";
    const fileName = "parcels_export_" + taskId + ".xlsx";
    const binRes = await safeFetchBinary(dlUrl, {
      credentials: "include",
      headers: { "Package-Version": "v4" },
    });
    if (!binRes.ok) {
      return failOut(binRes.status || "failed", binRes.reason || "包裹导出文件下载失败", { verifyType: binRes.verifyType, taskId, fileName });
    }
    return {
      ok: true,
      reportKind: REPORT_KIND,
      status: "downloaded",
      exportPageUrl: EXPORT_PAGE_URL,
      saveDir: SAVE_DIR,
      taskId,
      fileName,
      fileBase64: bytesToBase64(binRes.bytes),
    };
  }

  if (REPORT_KIND === "shipping_bills") {
    const createUrl = "/api/sc/onlinedeliver/settlement/ExportSettlementList?exportType=113&bizCodes=ONLINE-DELIVER&settleTimeStart=" +
      START_SEC + "&settleTimeEnd=" + END_SEC + "&_bid=settlement_fxg";
    const createRes = await safeFetchJson(createUrl, { credentials: "include" });
    const createGate = checkExportGate(createRes);
    if (createGate.blocked) return failOut(createGate.status, createGate.reason, { verifyType: createGate.verifyType });
    let taskId = String(createRes.body?.data?.taskId ?? createRes.body?.data?.id ?? "").trim();

    let downloadUrl = "";
    let fileName = "";
    for (let i = 0; i < 12; i++) {
      const listUrl = "/api/sc/onlinedeliver/settlement/ListExportSettlementTask?page=1&pageSize=10&exportType=113&_bid=settlement_fxg";
      const listRes = await safeFetchJson(listUrl, { credentials: "include" });
      const listGate = checkExportGate(listRes);
      if (listGate.blocked) return failOut(listGate.status, listGate.reason, { verifyType: listGate.verifyType, taskId });
      const list = Array.isArray(listRes.body?.data?.list)
        ? listRes.body.data.list
        : Array.isArray(listRes.body?.data)
          ? listRes.body.data
          : [];
      const cur = (taskId ? list.find((t) => String(t?.taskId ?? t?.id ?? "") === taskId) : null) || list[0];
      if (cur && !taskId) taskId = String(cur.taskId ?? cur.id ?? "").trim();
      if (cur && Number(cur.status) === 60 && cur.downloadUrl) {
        downloadUrl = String(cur.downloadUrl).trim();
        fileName = String(cur.fileName || ("shipping_bills_" + (taskId || Date.now()) + ".xlsx")).trim();
        break;
      }
      if (cur && (Number(cur.status) === 70 || Number(cur.status) === 50 || /fail/i.test(String(cur.statusDesc || "")))) {
        return failOut("failed", String(cur.failReason || cur.statusDesc || "运费账单导出失败"), { taskId });
      }
      await sleep(2500);
    }
    if (!downloadUrl) {
      return failOut("queued", "运费账单导出任务仍在生成中", { taskId });
    }
    const binRes = await safeFetchBinary(downloadUrl, { credentials: "same-origin" });
    if (!binRes.ok) {
      return failOut(binRes.status || "failed", binRes.reason || "运费账单导出文件下载失败", { verifyType: binRes.verifyType, taskId, fileName });
    }
    return {
      ok: true,
      reportKind: REPORT_KIND,
      status: "downloaded",
      exportPageUrl: EXPORT_PAGE_URL,
      saveDir: SAVE_DIR,
      taskId,
      fileName: fileName || ("shipping_bills_" + (taskId || Date.now()) + ".xlsx"),
      fileBase64: bytesToBase64(binRes.bytes),
    };
  }

  return failOut("failed", "不支持的导出报表类型：" + REPORT_KIND);
})()`;
}
