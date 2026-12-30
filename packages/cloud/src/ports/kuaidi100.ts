import crypto from "node:crypto";
import { AppError, ERROR_CODES, asNonNegativeFen, toCstDate, type AddressDoc, type Fen } from "@wxtz/shared";
import type { LogisticsPort } from "./types.ts";
import { assertRequiredEnvs, fetchJsonChecked, isPlainRecord, parseHttpUrl, parseTimeoutEnv, pickNonEmptyString, resolveFetchImpl } from "./http.ts";

export const KUAIDI100_DEFAULT_BORDER_URL = "https://poll.kuaidi100.com/order/borderapi.do";
export const KUAIDI100_DEFAULT_CORDER_URL = "https://order.kuaidi100.com/order/corderapi.do";
export const KUAIDI100_DEFAULT_CARGO = "手工钩织毛绒挂件";
export const KUAIDI100_DEFAULT_WEIGHT_KG = "0.3";
export const KUAIDI100_DEFAULT_TIMEOUT_MS = 8000;
export const KUAIDI100_MAX_CALLBACK_URL_BYTES = 200;
export const KUAIDI100_SENDER_COD_ZERO_FEE_CARRIERS = ["yuantong", "jd", "debangkuaidi"] as const;
const SENDER_COD_CARRIER_SET: ReadonlySet<string> = new Set(KUAIDI100_SENDER_COD_ZERO_FEE_CARRIERS);
function assertKuaidi100CallbackUrlByteLimit(callbackUrl: string): void {
  const byteLen = Buffer.byteLength(callbackUrl, "utf8");
  if (byteLen > KUAIDI100_MAX_CALLBACK_URL_BYTES) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      `快递100回调地址 WXTZ_KD100_CALLBACK_URL UTF-8 字节长度 (${byteLen}) 超过 ${KUAIDI100_MAX_CALLBACK_URL_BYTES} 字节上限`,
      { byteLen, maxBytes: KUAIDI100_MAX_CALLBACK_URL_BYTES },
    );
  }
}
export interface Kuaidi100Config {
  key: string; secret: string; callbackUrl: string; webhookSalt: string;
  defaultCarrierCode?: string; defaultCargo?: string; defaultWeightKg?: string; borderUrl?: string; corderUrl?: string; timeoutMs?: number;
}
export interface Kuaidi100AckResponse { result: boolean; returnCode: string; message: string }
export interface NormalizedKuaidi100Webhook {
  packageId?: string; thirdOrderId?: string; taskId?: string; orderId?: string; state: Kuaidi100WebhookState;
  trackingNo?: string; carrierCode?: string; courierName?: string; courierPhone?: string; pickupCode?: string;
  shippingCostFen?: Fen; rawStatusCode?: string;
}
export const CANONICAL_WEBHOOK_STATES = ["in_progress", "in_transit", "picked_up", "pickup_failed", "transit_alert", "signed", "settled_fee", "cancelled", "lost"] as const;
export type Kuaidi100WebhookState = (typeof CANONICAL_WEBHOOK_STATES)[number];
const IN_PROGRESS_STATUS_CODES = new Set(["0", "1", "2", "3", "4", "5", "6", "7", "8", "16", "100", "101", "102", "103", "200", "201", "202", "203", "400", "600", "601"]);
const SPECIAL_STATUS_TO_STATE: Readonly<Record<string, Kuaidi100WebhookState>> = { "9": "cancelled", "10": "picked_up", "11": "pickup_failed", "12": "transit_alert", "13": "signed", "14": "transit_alert", "15": "settled_fee", "99": "cancelled", "610": "pickup_failed" };
const FREIGHT_BEARING_STATES: ReadonlySet<Kuaidi100WebhookState> = new Set(["picked_up", "signed", "settled_fee"]);
function formatFullAddress(addr: Pick<AddressDoc, "province" | "city" | "district" | "detail">): string {
  const detail = addr.detail.trim();
  if (!detail) return "";
  const p = addr.province.trim(), c = addr.city.trim(), prefix = `${p}${c === p ? "" : c}${addr.district.trim()}`;
  return prefix && detail.startsWith(prefix) ? detail : `${prefix}${detail}`;
}
export function loadKuaidi100ConfigFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): Kuaidi100Config | null {
  const k = (s: string) => `WXTZ_KD100_${s}`, g = (s: string) => env[k(s)]?.trim() ?? "";
  const [key, secret, callbackUrl, webhookSalt, defaultCarrierCode, rawCargo, rawWeightKg, rawBorderUrl, rawCorderUrl, rawTimeout] = [
    g("KEY"), g("SECRET"), g("CALLBACK_URL"), g("SALT"), g("DEFAULT_COM") || undefined,
    g("CARGO"), g("DEFAULT_WEIGHT_KG"), g("BORDER_URL"), g("CORDER_URL"), g("TIMEOUT_MS"),
  ];
  if (!(key || secret || callbackUrl || defaultCarrierCode || rawCargo || rawWeightKg || rawBorderUrl || rawCorderUrl || rawTimeout)) return null;
  assertRequiredEnvs([[k("KEY"), key], [k("SECRET"), secret], [k("CALLBACK_URL"), callbackUrl], [k("SALT"), webhookSalt]], "快递100配置不完整，缺少环境变量");
  parseHttpUrl(callbackUrl, k("CALLBACK_URL"));
  assertKuaidi100CallbackUrlByteLimit(callbackUrl);
  return {
    key, secret, callbackUrl, webhookSalt, defaultCarrierCode,
    defaultCargo: rawCargo || KUAIDI100_DEFAULT_CARGO, defaultWeightKg: rawWeightKg || KUAIDI100_DEFAULT_WEIGHT_KG,
    borderUrl: parseHttpUrl(rawBorderUrl || KUAIDI100_DEFAULT_BORDER_URL, k("BORDER_URL")),
    corderUrl: parseHttpUrl(rawCorderUrl || KUAIDI100_DEFAULT_CORDER_URL, k("CORDER_URL")),
    timeoutMs: parseTimeoutEnv(rawTimeout, k("TIMEOUT_MS"), KUAIDI100_DEFAULT_TIMEOUT_MS),
  };
}
export const computeKuaidi100ApiSign = (paramJson: string, t: string, key: string, secret: string): string =>
  crypto.createHash("md5").update(`${paramJson}${t}${key}${secret}`, "utf8").digest("hex").toUpperCase();
export function parseYuanStringToFen(raw: unknown, opts?: { allowSubFenRounding?: boolean }): Fen | undefined {
  if (raw === undefined || raw === null) return undefined;
  const badFee = (detail: string) => new AppError(ERROR_CODES.VALIDATION_ERROR, `快递100运费金额${detail}`);
  let text: string;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) throw badFee(`非法: ${String(raw)}`);
    text = raw.toFixed(2);
  } else if (typeof raw === "string") { text = raw.trim(); if (!text) return undefined; }
  else throw badFee("类型非法");
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) throw badFee(`格式非法: ${text}`);
  const fracRaw = m[2] ?? "", rem = fracRaw.slice(2);
  let carry = 0;
  if (rem.length > 0 && /[1-9]/.test(rem)) {
    if (!opts?.allowSubFenRounding) throw badFee(`格式非法: ${text}`);
    if (Number(rem[0]!) >= 5) carry = 1;
  }
  return asNonNegativeFen(Number.parseInt(m[1]!, 10) * 100 + Number.parseInt(fracRaw.slice(0, 2).padEnd(2, "0"), 10) + carry);
}
export const formatFenToYuanString = (fen: Fen): string => { const s = asNonNegativeFen(fen); return `${Math.floor(s / 100)}.${String(s % 100).padStart(2, "0")}`; };
export function parsePickupWindow(windowText?: string, nowUtcMs?: number): { dayType?: "今天" | "明天" | "后天"; pickupStartTime?: string; pickupEndTime?: string } {
  const text = windowText?.trim() ?? "";
  if (!text) return {};
  const out: { dayType?: "今天" | "明天" | "后天"; pickupStartTime?: string; pickupEndTime?: string } = {};
  const dm = /(今天|明天|后天)/.exec(text);
  if (dm) out.dayType = dm[1] as "今天" | "明天" | "后天";
  let startMin: number | undefined, endMin: number | undefined;
  const tm = /(\d{1,2}):(\d{2})\s*[-~至]\s*(\d{1,2}):(\d{2})/.exec(text);
  if (tm) {
    const [sh, sm, eh, em] = [Number(tm[1]!), Number(tm[2]!), Number(tm[3]!), Number(tm[4]!)];
    if (sh >= 0 && sh <= 23 && sm >= 0 && sm <= 59 && eh >= 0 && eh <= 23 && em >= 0 && em <= 59 && sh * 60 + sm < eh * 60 + em) {
      startMin = sh * 60 + sm;
      endMin = eh * 60 + em;
      out.pickupStartTime = `${String(sh).padStart(2, "0")}:${String(sm).padStart(2, "0")}`;
      out.pickupEndTime = `${String(eh).padStart(2, "0")}:${String(em).padStart(2, "0")}`;
    }
  }
  if (typeof nowUtcMs === "number" && Number.isFinite(nowUtcMs) && endMin !== undefined && startMin !== undefined) {
    if (!out.dayType) out.dayType = "今天";
    if (out.dayType === "今天") {
      const cst = toCstDate(nowUtcMs);
      const nowMin = cst.getUTCHours() * 60 + cst.getUTCMinutes();
      let rollTomorrow = endMin <= nowMin + 30 || nowMin >= 17 * 60;
      if (!rollTomorrow && startMin <= nowMin + 15) {
        const nextStartH = Math.min(16, cst.getUTCHours() + 1);
        const nextEndH = Math.min(18, nextStartH + 2);
        if (nextEndH > nextStartH && nextStartH * 60 >= nowMin + 15) {
          out.pickupStartTime = `${String(nextStartH).padStart(2, "0")}:00`;
          out.pickupEndTime = `${String(nextEndH).padStart(2, "0")}:00`;
        } else rollTomorrow = true;
      }
      if (rollTomorrow) Object.assign(out, { dayType: "明天", pickupStartTime: "09:00", pickupEndTime: "11:00" });
    }
  }
  return out;
}
export function parseKuaidi100FormBody(rawBody: string): { paramRaw: string; sign: string } {
  const params = new URLSearchParams(rawBody);
  return { paramRaw: params.get("param") ?? "", sign: params.get("sign") ?? "" };
}
export const formatKuaidi100Ack = (ok: boolean, message?: string, returnCode?: string): Kuaidi100AckResponse =>
  ({ result: ok, returnCode: returnCode ?? (ok ? "200" : "500"), message: message ?? (ok ? "成功" : "失败") });
const POLL_WEBHOOK_STATUSES = new Set(["polling", "shutdown", "abort", "updateall"]);
const POLL_LAST_RESULT_STATE_MAP: Readonly<Record<string, Kuaidi100WebhookState>> = {
  "0": "in_transit", "1": "picked_up", "2": "transit_alert", "3": "signed",
  "4": "transit_alert", "5": "in_transit", "6": "transit_alert", "7": "in_transit",
  "8": "in_transit", "14": "transit_alert",
};
export function normalizeKuaidi100WebhookPayload(raw: Record<string, unknown>): NormalizedKuaidi100Webhook {
  const dataObj = isPlainRecord(raw.data) ? raw.data : undefined;
  const lastResultObj = isPlainRecord(raw.lastResult) ? raw.lastResult : undefined;
  const rawState = pickNonEmptyString(raw.state);
  let state: Kuaidi100WebhookState | undefined, rawStatusCode: string | undefined;
  if (rawState) {
    state = CANONICAL_WEBHOOK_STATES.find((s) => s === rawState);
    if (!state) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `不支持的快递100回调状态 state: ${rawState}`, { state: rawState });
  } else {
    const sv = dataObj?.status ?? raw.status;
    if (typeof sv === "number" && Number.isInteger(sv)) rawStatusCode = String(sv);
    else if (typeof sv === "string" && sv.trim()) rawStatusCode = sv.trim();
    const pollStatusLower = rawStatusCode?.toLowerCase() ?? "";
    if (lastResultObj && (!rawStatusCode || POLL_WEBHOOK_STATUSES.has(pollStatusLower))) {
      const lrState = pickNonEmptyString(lastResultObj.state);
      const isChecked = pickNonEmptyString(lastResultObj.ischeck) === "1";
      state = isChecked || lrState === "3"
        ? "signed"
        : (lrState ? POLL_LAST_RESULT_STATE_MAP[lrState] : undefined)
          ?? (pollStatusLower === "abort" ? "transit_alert" : "in_progress");
      rawStatusCode = lrState ? `poll:${pollStatusLower || "push"}:${lrState}` : `poll:${pollStatusLower || "push"}`;
    } else if (rawStatusCode !== undefined) {
      state = SPECIAL_STATUS_TO_STATE[rawStatusCode] ?? (IN_PROGRESS_STATUS_CODES.has(rawStatusCode) ? "in_progress" : undefined);
      if (!state) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `不支持的快递100回调状态码: ${rawStatusCode}`, { rawStatusCode });
    }
  }
  if (!state) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "快递100回调缺少状态字段 state 或 status");
  let shippingCostFen: Fen | undefined;
  if (raw.shippingCostFen !== undefined) {
    if (typeof raw.shippingCostFen !== "number" || !Number.isFinite(raw.shippingCostFen)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "参数 shippingCostFen 必须是有效数字");
    shippingCostFen = asNonNegativeFen(raw.shippingCostFen);
  } else {
    const rawFreight = dataObj?.freight ?? raw.freight ?? dataObj?.totalFreight ?? raw.totalFreight ?? dataObj?.fee ?? raw.fee;
    try { shippingCostFen = parseYuanStringToFen(rawFreight, { allowSubFenRounding: true }); }
    catch (err: unknown) {
      if (FREIGHT_BEARING_STATES.has(state)) throw err;
      console.warn("[cloud:kuaidi100] ignoring non-freight-bearing fee parse error:", err instanceof Error ? err.message : String(err));
    }
  }
  const thirdOrderId = pickNonEmptyString(dataObj?.thirdOrderId, raw.thirdOrderId, dataObj?.orderNum, raw.orderNum);
  const derivedPkgId = thirdOrderId ? thirdOrderId.replace(/_r\d+$/, "") : undefined;
  const packageId = pickNonEmptyString(raw.packageId, dataObj?.packageId) ?? (derivedPkgId && derivedPkgId.startsWith("pkg_") ? derivedPkgId : undefined);
  const courierName = pickNonEmptyString(raw.courierName, dataObj?.courierName, dataObj?.courierManName, raw.courierManName);
  const courierPhone = pickNonEmptyString(raw.courierPhone, raw.courierMobile, dataObj?.courierMobile, dataObj?.courierPhone, dataObj?.courierManMobile);
  const pickupCode = pickNonEmptyString(raw.pickupCode, dataObj?.pickupCode, dataObj?.checkCode, raw.checkCode);
  return {
    packageId, ...(thirdOrderId ? { thirdOrderId } : {}), taskId: pickNonEmptyString(dataObj?.taskId, raw.taskId),
    orderId: pickNonEmptyString(dataObj?.orderId, raw.orderId), state,
    trackingNo: pickNonEmptyString(raw.trackingNo, lastResultObj?.nu, dataObj?.kuaidinum, raw.kuaidinum, dataObj?.nu, raw.nu),
    carrierCode: pickNonEmptyString(raw.carrierCode, lastResultObj?.com, dataObj?.kuaidicom, raw.kuaidicom, dataObj?.com, raw.com),
    ...(courierName ? { courierName } : {}),
    ...(courierPhone ? { courierPhone } : {}),
    ...(pickupCode ? { pickupCode } : {}),
    shippingCostFen, rawStatusCode,
  };
}
interface Kuaidi100ApiEnvelope {
  result?: boolean; returnCode?: string | number; message?: string;
  data?: { taskId?: string; orderId?: string; kuaidinum?: string | null; nu?: string | null; kuaidicom?: string | null; com?: string | null; pickupCode?: string | null };
}
function parseKuaidi100ApiEnvelope(raw: Record<string, unknown> | null, method: string): Kuaidi100ApiEnvelope {
  const bad = (detail: string) =>
    new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `快递100接口响应${detail} (${method})`, { provider: "kuaidi100", method, parseError: true });
  if (!isPlainRecord(raw)) throw bad("结构非法");
  if (raw.result !== undefined && typeof raw.result !== "boolean") throw bad(" result 字段非法");
  const rcRaw = raw.returnCode;
  if (rcRaw !== undefined && typeof rcRaw !== "string" && (typeof rcRaw !== "number" || !Number.isFinite(rcRaw))) {
    throw bad(" returnCode 字段非法");
  }
  let data: Kuaidi100ApiEnvelope["data"];
  if (raw.data !== undefined && raw.data !== null) {
    if (!isPlainRecord(raw.data)) throw bad(" data 结构非法");
    const optStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
    const optNullableStr = (v: unknown): string | null | undefined => (typeof v === "string" || v === null ? v : undefined);
    data = {
      ...(optStr(raw.data.taskId) !== undefined ? { taskId: optStr(raw.data.taskId) } : {}),
      ...(optStr(raw.data.orderId) !== undefined ? { orderId: optStr(raw.data.orderId) } : {}),
      ...(optNullableStr(raw.data.kuaidinum) !== undefined ? { kuaidinum: optNullableStr(raw.data.kuaidinum) } : {}),
      ...(optNullableStr(raw.data.nu) !== undefined ? { nu: optNullableStr(raw.data.nu) } : {}),
      ...(optNullableStr(raw.data.kuaidicom) !== undefined ? { kuaidicom: optNullableStr(raw.data.kuaidicom) } : {}),
      ...(optNullableStr(raw.data.com) !== undefined ? { com: optNullableStr(raw.data.com) } : {}),
      ...(optNullableStr(raw.data.pickupCode) !== undefined ? { pickupCode: optNullableStr(raw.data.pickupCode) } : {}),
    };
  }
  return {
    ...(typeof raw.result === "boolean" ? { result: raw.result } : {}),
    ...(typeof rcRaw === "string" || typeof rcRaw === "number" ? { returnCode: rcRaw } : {}),
    ...(typeof raw.message === "string" ? { message: raw.message } : {}),
    ...(data ? { data } : {}),
  };
}
export function createKuaidi100LogisticsPort(config: Kuaidi100Config, deps?: { fetchImpl?: typeof fetch; nowUtcMs?: () => number }): LogisticsPort {
  if ([config.key, config.secret, config.callbackUrl, config.webhookSalt].some((v) => !v?.trim())) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "快递100适配器缺少 key/secret/callbackUrl/webhookSalt");
  }
  assertKuaidi100CallbackUrlByteLimit(config.callbackUrl.trim());
  const fetchImpl = resolveFetchImpl(deps?.fetchImpl), nowUtcMs = deps?.nowUtcMs ?? Date.now;
  const borderUrl = config.borderUrl || KUAIDI100_DEFAULT_BORDER_URL, corderUrl = config.corderUrl || KUAIDI100_DEFAULT_CORDER_URL;
  const defaultCargo = config.defaultCargo || KUAIDI100_DEFAULT_CARGO, defaultWeightKg = config.defaultWeightKg || KUAIDI100_DEFAULT_WEIGHT_KG;
  const timeoutMs = config.timeoutMs ?? KUAIDI100_DEFAULT_TIMEOUT_MS;
  const ALREADY_CANCELLED_RE = /已取消|已经取消|重复取消|无需重复取消|already\s*cancel|order\s*cancel(?:led|ed)/i;
  async function postSignedForm(endpointUrl: string, method: "bOrder" | "cOrder" | "cancel", paramObj: Record<string, unknown>, idempotent: boolean, opts?: { allowAlreadyCancelled?: boolean }): Promise<Kuaidi100ApiEnvelope> {
    const t = String(nowUtcMs()), paramJson = JSON.stringify(paramObj);
    const form = new URLSearchParams({ method, key: config.key, sign: computeKuaidi100ApiSign(paramJson, t, config.key, config.secret), t, param: paramJson });
    const env = parseKuaidi100ApiEnvelope(await fetchJsonChecked(fetchImpl, endpointUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" }, body: form.toString() }, { provider: "kuaidi100", label: method, errorPrefix: "快递100接口", detailKey: "method", timeoutMs, idempotent }), method);
    const rawCode = typeof env.returnCode === "string" || typeof env.returnCode === "number" ? String(env.returnCode).trim() : "";
    const returnCode = rawCode || (env.result === true && env.returnCode === undefined ? "200" : "");
    if (env.result !== true || returnCode !== "200") {
      if (opts?.allowAlreadyCancelled && typeof env.message === "string" && ALREADY_CANCELLED_RE.test(env.message)) return env;
      throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `快递100业务受理失败 (${method}, code=${returnCode || "unknown"}): ${env.message ?? "未知错误"}`, { provider: "kuaidi100", method, ...(env.result === false && returnCode ? { returnCode } : { parseError: true }) });
    }
    return env;
  }
  return {
    async scheduleDoorstepPickup(params) {
      const sendAddr = formatFullAddress(params.sender), recAddr = formatFullAddress(params.receiver);
      const [sName, sPhone, rName, rPhone] = [params.sender.contactName, params.sender.contactPhone, params.receiver.contactName, params.receiver.contactPhone].map((v) => v.trim());
      if (!sName || !sPhone || !sendAddr || !rName || !rPhone || !recAddr) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, "预约上门取件缺少完整的寄件或收件地址信息");
      }
      const isPrepaid = (params.billingMode ?? "platform_prepaid") === "platform_prepaid", method = isPrepaid ? "bOrder" : "cOrder";
      const explicitCarrier = params.carrierCode?.trim();
      let carrier: string | undefined;
      if (isPrepaid) {
        carrier = explicitCarrier || config.defaultCarrierCode;
      } else if (explicitCarrier) {
        const lower = explicitCarrier.toLowerCase();
        if (!SENDER_COD_CARRIER_SET.has(lower)) {
          throw new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            `到付寄件 (sender_cod/cOrder) 仅允许零手续费快递白名单 (${KUAIDI100_SENDER_COD_ZERO_FEE_CARRIERS.join("/")})，已拒绝：${explicitCarrier}`,
            { carrierCode: explicitCarrier, allowedCarriers: [...KUAIDI100_SENDER_COD_ZERO_FEE_CARRIERS] },
          );
        }
        carrier = lower;
      } else {
        const defLower = config.defaultCarrierCode?.trim().toLowerCase();
        carrier = defLower && SENDER_COD_CARRIER_SET.has(defLower) ? defLower : KUAIDI100_SENDER_COD_ZERO_FEE_CARRIERS[0];
      }
      const win = parsePickupWindow(params.pickupWindow, nowUtcMs());
      const thirdOrderId = params.thirdOrderId?.trim() || params.packageId.trim();
      const env = await postSignedForm(isPrepaid ? borderUrl : corderUrl, method, {
        recManName: rName, recManMobile: rPhone, recManPrintAddr: recAddr,
        sendManName: sName, sendManMobile: sPhone, sendManPrintAddr: sendAddr,
        cargo: params.cargoName?.trim() || defaultCargo, weight: params.weightKg?.trim() || defaultWeightKg,
        callBackUrl: config.callbackUrl, salt: config.webhookSalt, remark: `订单包 ${params.packageId}`,
        ...(thirdOrderId ? { thirdOrderId } : {}), ...(params.privacyWaybill === true ? { privacyNumber: "1", needDesensitization: true } : {}),
        ...(carrier ? { kuaidicom: carrier } : {}), ...(isPrepaid ? { payment: "SHIPPER" } : {}),
        ...(win.dayType ? { dayType: win.dayType } : {}),
        ...(win.pickupStartTime && win.pickupEndTime ? { pickupStartTime: win.pickupStartTime, pickupEndTime: win.pickupEndTime } : {}),
        ...(params.insuredValueFen && params.insuredValueFen > 0 ? { valinsPay: formatFenToYuanString(params.insuredValueFen) } : {}),
      }, false);
      const taskId = pickNonEmptyString(env.data?.taskId);
      if (!taskId) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `快递100下单成功但响应缺少 taskId (${method})`, { provider: "kuaidi100", method, parseError: true });
      return {
        taskId, orderId: pickNonEmptyString(env.data?.orderId),
        carrierCode: pickNonEmptyString(env.data?.kuaidicom, env.data?.com, carrier) ?? "auto",
        trackingNo: pickNonEmptyString(env.data?.kuaidinum, env.data?.nu), pickupCode: pickNonEmptyString(env.data?.pickupCode),
      };
    },
    async cancelPickup(taskId, reason, orderId, billingMode = "platform_prepaid") {
      const cleanTaskId = taskId.trim();
      if (!cleanTaskId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "取消快递100预约缺少 taskId");
      await postSignedForm(billingMode === "sender_cod" ? corderUrl : borderUrl, "cancel", { taskId: cleanTaskId, cancelMsg: reason.trim() || "平台取消寄件", ...(orderId?.trim() ? { orderId: orderId.trim() } : {}) }, true, { allowAlreadyCancelled: true });
    },
    async subscribeTracking(params) {
      const num = params.trackingNo.trim();
      const com = params.carrierCode?.trim();
      if (!num || !com) return { subscribed: false };
      const body = new URLSearchParams({
        schema: "json",
        param: JSON.stringify({
          company: com,
          number: num,
          key: config.key,
          parameters: { callbackurl: config.callbackUrl, salt: config.webhookSalt, ...(params.phone?.trim() ? { phone: params.phone.trim() } : {}), resultv2: "4" },
        }),
      });
      const env = parseKuaidi100ApiEnvelope(await fetchJsonChecked(fetchImpl, "https://poll.kuaidi100.com/poll", {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" }, body: body.toString(),
      }, { provider: "kuaidi100", label: "poll_subscribe", errorPrefix: "快递100轨迹订阅", detailKey: "method", timeoutMs, idempotent: true }), "poll_subscribe");
      const rc = env.returnCode !== undefined ? String(env.returnCode).trim() : "";
      return { subscribed: env.result === true || rc === "501" };
    },
  };
}