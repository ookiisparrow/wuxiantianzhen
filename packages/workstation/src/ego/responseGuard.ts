import { WorkstationFaultError } from "@wxtz/shared";
import { isRecord } from "../fsUtils.ts";
import { DOUDIAN_STOCK_WRITE_URL_RE } from "../rules/doudianRiskRules.ts";
import { RISK_CLASSIFIER_JS, classifyDoudianApiRisk } from "./riskGuard.ts";

export interface CapturableResponseLike {
  url: string;
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

export interface StockDrawerSaveVerdict {
  matched: boolean;
  confirmed: boolean;
  error?: string;
}

export function extractVerifyHeader(headers?: Record<string, string> | null): string | null {
  if (!headers || typeof headers !== "object") return null;
  for (const [k, v] of Object.entries(headers)) {
    const lk = String(k || "").trim().toLowerCase();
    if (lk === "bdturing-verify" || lk === "x-vc-bdturing-parameters") {
      const val = String(v ?? "").trim();
      if (val) return val;
    }
  }
  return null;
}

export const CDP_RESPONSE_GUARD_JS = `
${RISK_CLASSIFIER_JS}
const STOCK_WRITE_URL_RE = ${DOUDIAN_STOCK_WRITE_URL_RE.toString()};
function pickVerifyHeader(headers) {
  if (!headers || typeof headers !== "object") return null;
  for (const [k, v] of Object.entries(headers)) {
    const lk = String(k || "").trim().toLowerCase();
    if (lk === "bdturing-verify" || lk === "x-vc-bdturing-parameters") {
      const val = String(v ?? "").trim();
      if (val) return val;
    }
  }
  return null;
}
function classifyCapturedResponseRisk(resp) {
  if (!resp || typeof resp !== "object") return { kind: "ok" };
  return classifyInPageRisk(resp.status, pickVerifyHeader(resp.headers), resp.body, false);
}
function evaluateStockDrawerSaveResponse(resp) {
  const url = String(resp?.url || "");
  if (!STOCK_WRITE_URL_RE.test(url)) return { matched: false, confirmed: false };
  const risk = classifyCapturedResponseRisk(resp);
  if (risk.kind === "auth_expired") {
    return { matched: true, confirmed: false, error: "AUTH_EXPIRED: 抖店库存保存触发登录失效 (" + (risk.reason || "auth_expired") + ")" };
  }
  if (risk.kind === "captcha") {
    return {
      matched: true,
      confirmed: false,
      error: "CAPTCHA_REQUIRED: 抖店库存保存触发风控校验 (" + (risk.reason || "captcha") + (risk.verifyType ? " / " + risk.verifyType : "") + ")",
    };
  }
  if (typeof resp?.status === "number" && Number.isFinite(resp.status) && resp.status > 0 && resp.status !== 200) {
    return { matched: true, confirmed: false, error: "抖店库存保存接口返回 HTTP " + resp.status };
  }
  const body = resp?.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { matched: true, confirmed: false, error: "抖店库存保存接口返回非 JSON 对象" };
  }
  if (typeof body._parseError === "string" && body._parseError) {
    return { matched: true, confirmed: false, error: "抖店库存保存响应解析失败：" + body._parseError };
  }
  const fields = [body.code, body.st, body.err_no, body.errno, body.status_code, body.sub_code];
  let presentCount = 0;
  for (const raw of fields) {
    if (raw === undefined || raw === null) continue;
    const cs = String(raw).trim();
    if (!cs) continue;
    presentCount++;
    if (cs !== "0") {
      const msg = String(body.msg ?? body.message ?? body.sub_msg ?? "").trim();
      return {
        matched: true,
        confirmed: false,
        error: msg ? (msg + " (biz_code_" + cs + ")") : ("抖店库存保存返回错误码 biz_code_" + cs),
      };
    }
  }
  if (presentCount === 0) {
    return { matched: true, confirmed: false, error: "抖店库存保存接口响应缺少状态码字段" };
  }
  return { matched: true, confirmed: true };
}
`;

export const CDP_PASSIVE_DRAIN_SNIPPET_JS = `
${CDP_RESPONSE_GUARD_JS}
const seenReqIds = new Set();
let responses = [], passiveApiAuthRedirected = false, passiveApiCaptchaDetected = false;
const drainResponses = async (waitWindowMs, minNewReqs = 1) => {
  const batchReqs = new Map(), finishedReqIds = new Set(), deadline = Date.now() + waitWindowMs;
  let lastMatchedAt = 0;
  while (Date.now() < deadline) {
    await sleep(200);
    for (const ev of await page.events()) {
      if (ev?.method === "Network.loadingFinished" && ev.params?.requestId) finishedReqIds.add(String(ev.params.requestId));
      else if (ev?.method === "Network.responseReceived" && ev.params?.response) {
        const reqId = String(ev.params.requestId), u = String(ev.params.response.url || "");
        if (!seenReqIds.has(reqId) && matchesEndpoint(u)) {
          seenReqIds.add(reqId);
          batchReqs.set(reqId, { url: u, status: Number(ev.params.response.status || 0), headers: ev.params.response.headers || {} });
          lastMatchedAt = Date.now();
        }
      }
    }
    if (batchReqs.size >= minNewReqs && [...batchReqs.keys()].every((id) => finishedReqIds.has(id)) && lastMatchedAt > 0 && Date.now() - lastMatchedAt >= 350) break;
  }
  const added = [];
  for (const [requestId, meta] of batchReqs.entries()) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await page.cdp("Network.getResponseBody", { requestId }, { timeout: 6000 });
        const rawText = res?.base64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : String(res?.body ?? "");
        let parsed = null; try { parsed = JSON.parse(rawText); } catch { parsed = { raw: rawText.slice(0, 500) }; }
        const entry = { url: meta.url, status: meta.status, headers: meta.headers, body: parsed };
        const rk = classifyCapturedResponseRisk(entry);
        if (rk.kind === "auth_expired") passiveApiAuthRedirected = true;
        else if (rk.kind === "captcha") passiveApiCaptchaDetected = true;
        responses.push(entry); added.push(entry); break;
      } catch { if (attempt === 0) await sleep(200); }
    }
  }
  return added;
};
`;

const compiledGuards = new Function(
  `${CDP_RESPONSE_GUARD_JS}\nreturn { classifyCapturedResponseRisk, evaluateStockDrawerSaveResponse };`,
)() as {
  classifyCapturedResponseRisk: (resp: CapturableResponseLike) => ReturnType<typeof classifyDoudianApiRisk>;
  evaluateStockDrawerSaveResponse: (resp: { url: string; status?: number; headers?: Record<string, string>; body: unknown }) => StockDrawerSaveVerdict;
};

export const classifyCapturedResponseRisk = compiledGuards.classifyCapturedResponseRisk;
export const evaluateStockDrawerSaveResponse = compiledGuards.evaluateStockDrawerSaveResponse;

export function assertBizOk(obj: Record<string, unknown>, label: string, noun: string, failMsg: string): void {
  for (const errCode of [obj.err_no, obj.errno, obj.st, obj.code, obj.status_code, obj.sub_code]) {
    if (errCode === undefined || errCode === null) continue;
    const codeStr = String(errCode).trim();
    if (codeStr && codeStr !== "0") {
      const msg = String(obj.msg ?? obj.message ?? obj.sub_msg ?? "").trim();
      const codeTag = `biz_code_${codeStr}`;
      throw new Error(`${label}${noun}接口返回错误（${msg ? `${msg} · ${codeTag}` : codeTag}），${failMsg}`);
    }
  }
}

export function assertCapturedResponseHealthy(
  resp: CapturableResponseLike,
  label: string,
  noun: string,
  failMsg: string,
): void {
  const risk = classifyDoudianApiRisk({
    status: resp.status,
    verifyHeader: extractVerifyHeader(resp.headers),
    body: resp.body,
  });
  if (risk.kind === "auth_expired") {
    throw new WorkstationFaultError(
      "DOUDIAN_AUTH_EXPIRED",
      `AUTH_EXPIRED: ${label}${noun}接口触发登录失效（${risk.reason ?? "auth_expired"}），${failMsg}`,
      { authScope: "doudian" },
    );
  }
  if (risk.kind === "captcha") {
    throw new WorkstationFaultError(
      risk.verifyType === "rate_limit" ? "DOUDIAN_RATE_LIMITED" : "DOUDIAN_RISK_CHALLENGE",
      `CAPTCHA_REQUIRED: ${label}${noun}接口触发抖店安全验证（${risk.reason ?? "captcha"}${risk.verifyType ? ` / ${risk.verifyType}` : ""}），${failMsg}`,
    );
  }
  if (resp.status !== 200) throw new Error(`${label}${noun}接口返回 HTTP ${resp.status}，${failMsg}`);
  if (!isRecord(resp.body)) throw new Error(`${label}${noun}接口返回非 JSON 对象，${failMsg}`);
  assertBizOk(resp.body, label, noun, failMsg);
}
