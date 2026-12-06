import crypto from "node:crypto";
import {
  AppError,
  ERROR_CODES,
  asNonNegativeFen,
  type AddressDoc,
  type Fen,
} from "@wxtz/shared";
import type { LogisticsPort } from "./index.ts";

export const KUAIDI100_DEFAULT_BORDER_URL = "https://poll.kuaidi100.com/order/borderapi.do";
export const KUAIDI100_DEFAULT_CORDER_URL = "https://order.kuaidi100.com/order/corderapi.do";
export const KUAIDI100_DEFAULT_CARGO = "手工钩织毛绒挂件";
export const KUAIDI100_DEFAULT_WEIGHT_KG = "0.3";
export const KUAIDI100_DEFAULT_TIMEOUT_MS = 8000;

export interface Kuaidi100Config {
  /** Kuaidi100 API authorization key (`WXTZ_KD100_KEY`) */
  key: string;
  /** Kuaidi100 API signing secret (`WXTZ_KD100_SECRET`) */
  secret: string;
  /** Public HTTPS callback URL registered for push updates (`WXTZ_KD100_CALLBACK_URL`) */
  callbackUrl: string;
  /** Webhook MD5 salt matching Kuaidi100 `param.salt` (`WXTZ_KD100_SALT`) */
  webhookSalt: string;
  /** Optional default carrier code (e.g. `zhongtong`, `yuantong`); omit for smart carrier dispatch */
  defaultCarrierCode?: string;
  /** Default cargo description (default: `手工钩织毛绒挂件`) */
  defaultCargo?: string;
  /** Default package weight in kg string (default: `"0.3"`) */
  defaultWeightKg?: string;
  /** Merchant prepaid `bOrder` endpoint URL */
  borderUrl?: string;
  /** Sender-paid `cOrder` endpoint URL */
  corderUrl?: string;
  /** Outbound HTTP timeout in milliseconds (default: 8000, max: 30000) */
  timeoutMs?: number;
}

export interface Kuaidi100AckResponse {
  result: boolean;
  returnCode: string;
  message: string;
}

export interface NormalizedKuaidi100Webhook {
  packageId?: string;
  taskId?: string;
  orderId?: string;
  state: string;
  trackingNo?: string;
  carrierCode?: string;
  shippingCostFen?: Fen;
  rawStatusCode?: string;
}

const KUAIDI100_STATUS_TO_STATE: Readonly<Record<string, string>> = {
  "0": "in_progress", // 下单成功
  "1": "in_progress", // 已接单
  "2": "in_progress", // 收件中
  "9": "cancelled", // 用户主动取消
  "10": "picked_up", // 已取件
  "11": "pickup_failed", // 揽货失败
  "12": "transit_alert", // 已退回
  "13": "signed", // 已签收
  "14": "transit_alert", // 异常签收
  "15": "settled_fee", // 已结算（推送实际计费重量与运费）
  "99": "cancelled", // 订单已取消
  "101": "in_progress", // 运输中
  "610": "pickup_failed", // 异步下单失败
};

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function pickNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function formatFullAddress(
  addr: Pick<AddressDoc, "province" | "city" | "district" | "detail">,
): string {
  const province = addr.province.trim();
  const city = addr.city.trim();
  const district = addr.district.trim();
  const detail = addr.detail.trim();
  if (!detail) return "";
  const prefix = `${province}${city === province ? "" : city}${district}`;
  if (prefix && detail.startsWith(prefix)) {
    return detail;
  }
  return `${prefix}${detail}`;
}

/**
 * Loads Kuaidi100 outbound adapter config from environment variables.
 * Returns `null` when no outbound credentials are present (allowing mock fallback in local dev).
 * Fails closed (`VALIDATION_ERROR`) if outbound credentials are partially configured.
 */
export function loadKuaidi100ConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Kuaidi100Config | null {
  const key = env.WXTZ_KD100_KEY?.trim() ?? "";
  const secret = env.WXTZ_KD100_SECRET?.trim() ?? "";
  const callbackUrl = env.WXTZ_KD100_CALLBACK_URL?.trim() ?? "";
  const webhookSalt = env.WXTZ_KD100_SALT?.trim() ?? "";

  // Outbound adapter is considered requested if any outbound credential is configured
  const hasAnyOutbound = Boolean(key || secret || callbackUrl);
  if (!hasAnyOutbound) {
    return null;
  }

  const missing: string[] = [];
  if (!key) missing.push("WXTZ_KD100_KEY");
  if (!secret) missing.push("WXTZ_KD100_SECRET");
  if (!callbackUrl) missing.push("WXTZ_KD100_CALLBACK_URL");
  if (!webhookSalt) missing.push("WXTZ_KD100_SALT");
  if (missing.length > 0) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      `快递100配置不完整，缺少环境变量: ${missing.join(", ")}`,
      { missing },
    );
  }

  let parsedCb: URL;
  try {
    parsedCb = new URL(callbackUrl);
  } catch {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_KD100_CALLBACK_URL 必须是合法的 HTTP(S) URL");
  }
  if (parsedCb.protocol !== "https:" && parsedCb.protocol !== "http:") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_KD100_CALLBACK_URL 仅支持 http/https 协议");
  }

  let timeoutMs = KUAIDI100_DEFAULT_TIMEOUT_MS;
  const rawTimeout = env.WXTZ_KD100_TIMEOUT_MS?.trim();
  if (rawTimeout) {
    const n = Number(rawTimeout);
    if (!Number.isInteger(n) || n < 500 || n > 30000) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_KD100_TIMEOUT_MS 必须是 500-30000 的整数");
    }
    timeoutMs = n;
  }

  return {
    key,
    secret,
    callbackUrl,
    webhookSalt,
    defaultCarrierCode: env.WXTZ_KD100_DEFAULT_COM?.trim() || undefined,
    defaultCargo: env.WXTZ_KD100_CARGO?.trim() || KUAIDI100_DEFAULT_CARGO,
    defaultWeightKg: env.WXTZ_KD100_DEFAULT_WEIGHT_KG?.trim() || KUAIDI100_DEFAULT_WEIGHT_KG,
    borderUrl: env.WXTZ_KD100_BORDER_URL?.trim() || KUAIDI100_DEFAULT_BORDER_URL,
    corderUrl: env.WXTZ_KD100_CORDER_URL?.trim() || KUAIDI100_DEFAULT_CORDER_URL,
    timeoutMs,
  };
}

/**
 * Computes official Kuaidi100 outbound API signature: `MD5(paramJson + t + key + secret).toUpperCase()`.
 */
export function computeKuaidi100ApiSign(
  paramJson: string,
  t: string,
  key: string,
  secret: string,
): string {
  return crypto
    .createHash("md5")
    .update(`${paramJson}${t}${key}${secret}`, "utf8")
    .digest("hex")
    .toUpperCase();
}

/**
 * Parses a Yuan string or number (e.g. `"6.50"`, `"12"`, `6.5`) into exact integer `Fen` without floating-point drift.
 */
export function parseYuanStringToFen(raw: unknown): Fen | undefined {
  if (raw === undefined || raw === null) return undefined;
  let text: string;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `快递100运费金额非法: ${String(raw)}`);
    }
    text = raw.toFixed(2);
  } else if (typeof raw === "string") {
    text = raw.trim();
    if (text.length === 0) return undefined;
  } else {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "快递100运费金额类型非法");
  }

  const m = /^(\d+)(?:\.(\d{1,2})0*)?$/.exec(text);
  if (!m) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `快递100运费金额格式非法: ${text}`);
  }
  const yuan = Number.parseInt(m[1]!, 10);
  const frac = (m[2] ?? "").padEnd(2, "0");
  const fen = yuan * 100 + Number.parseInt(frac, 10);
  return asNonNegativeFen(fen);
}

/**
 * Formats integer `Fen` to exact two-decimal Yuan string (e.g. `5800 -> "58.00"`).
 */
export function formatFenToYuanString(fen: Fen): string {
  const safeFen = asNonNegativeFen(fen);
  const yuan = Math.floor(safeFen / 100);
  const rem = safeFen % 100;
  return `${yuan}.${String(rem).padStart(2, "0")}`;
}

/**
 * Extracts optional Kuaidi100 `dayType`, `pickupStartTime`, and `pickupEndTime` from human-readable window strings
 * such as `"今天 14:00-16:00"` or `"明天 09:00-11:00"`.
 */
export function parsePickupWindow(windowText?: string): {
  dayType?: "今天" | "明天" | "后天";
  pickupStartTime?: string;
  pickupEndTime?: string;
} {
  if (!windowText) return {};
  const text = windowText.trim();
  if (!text) return {};

  const out: {
    dayType?: "今天" | "明天" | "后天";
    pickupStartTime?: string;
    pickupEndTime?: string;
  } = {};

  const dayMatch = /(今天|明天|后天)/.exec(text);
  if (dayMatch) {
    out.dayType = dayMatch[1] as "今天" | "明天" | "后天";
  }

  const timeMatch = /(\d{1,2}:\d{2})\s*[-~至]\s*(\d{1,2}:\d{2})/.exec(text);
  if (timeMatch) {
    const padHm = (hm: string) => {
      const [h, m] = hm.split(":");
      return `${String(Number(h)).padStart(2, "0")}:${m}`;
    };
    out.pickupStartTime = padHm(timeMatch[1]!);
    out.pickupEndTime = padHm(timeMatch[2]!);
  }
  return out;
}

/**
 * Parses Kuaidi100 `application/x-www-form-urlencoded` HTTP callback body (`param=...&sign=...`).
 */
export function parseKuaidi100FormBody(rawBody: string): {
  paramRaw: string;
  sign: string;
} {
  const clean = rawBody.startsWith("?") ? rawBody.slice(1) : rawBody;
  const params = new URLSearchParams(clean);
  return {
    paramRaw: params.get("param") ?? "",
    sign: params.get("sign") ?? "",
  };
}

/**
 * Formats the exact JSON acknowledgement envelope required by Kuaidi100 push callbacks.
 */
export function formatKuaidi100Ack(
  ok: boolean,
  message?: string,
  returnCode?: string,
): Kuaidi100AckResponse {
  return {
    result: ok,
    returnCode: returnCode ?? (ok ? "200" : "500"),
    message: message ?? (ok ? "成功" : "失败"),
  };
}

/**
 * Normalizes both official Kuaidi100 push webhook JSON (`data.status` numeric code, `kuaidinum`, `kuaidicom`,
 * `freight` Yuan string, `taskId`, `orderId`) and internal/legacy webhook payloads into a single canonical shape.
 */
export function normalizeKuaidi100WebhookPayload(
  raw: Record<string, unknown>,
): NormalizedKuaidi100Webhook {
  const dataObj = isPlainRecord(raw.data) ? raw.data : undefined;

  const packageId = pickNonEmptyString(raw.packageId, dataObj?.packageId);
  const taskId = pickNonEmptyString(dataObj?.taskId, raw.taskId);
  const orderId = pickNonEmptyString(dataObj?.orderId, raw.orderId);
  const trackingNo = pickNonEmptyString(
    raw.trackingNo,
    dataObj?.kuaidinum,
    raw.kuaidinum,
    dataObj?.nu,
    raw.nu,
  );
  const carrierCode = pickNonEmptyString(
    raw.carrierCode,
    dataObj?.kuaidicom,
    raw.kuaidicom,
    dataObj?.com,
    raw.com,
  );

  let shippingCostFen: Fen | undefined;
  if (raw.shippingCostFen !== undefined) {
    if (typeof raw.shippingCostFen !== "number" || !Number.isFinite(raw.shippingCostFen)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "参数 shippingCostFen 必须是有效数字");
    }
    shippingCostFen = asNonNegativeFen(raw.shippingCostFen);
  } else {
    const rawFreight =
      dataObj?.freight ??
      raw.freight ??
      dataObj?.totalFreight ??
      raw.totalFreight ??
      dataObj?.fee ??
      raw.fee;
    shippingCostFen = parseYuanStringToFen(rawFreight);
  }

  let state = pickNonEmptyString(raw.state);
  let rawStatusCode: string | undefined;

  if (!state) {
    const statusVal = dataObj?.status ?? raw.status;
    if (typeof statusVal === "number" && Number.isInteger(statusVal)) {
      rawStatusCode = String(statusVal);
    } else if (typeof statusVal === "string" && statusVal.trim().length > 0) {
      rawStatusCode = statusVal.trim();
    }

    if (rawStatusCode !== undefined) {
      const mapped = KUAIDI100_STATUS_TO_STATE[rawStatusCode];
      if (!mapped) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          `不支持的快递100回调状态码: ${rawStatusCode}`,
          { rawStatusCode },
        );
      }
      state = mapped;
    }
  }

  if (!state) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "快递100回调缺少状态字段 state 或 status");
  }

  return {
    packageId,
    taskId,
    orderId,
    state,
    trackingNo,
    carrierCode,
    shippingCostFen,
    rawStatusCode,
  };
}

interface Kuaidi100ApiEnvelope {
  result?: boolean;
  returnCode?: string | number;
  message?: string;
  data?: {
    taskId?: string;
    orderId?: string;
    kuaidinum?: string | null;
    nu?: string | null;
    kuaidicom?: string | null;
    com?: string | null;
    pickupCode?: string | null;
  };
}

/**
 * Real zero-dependency Kuaidi100 HTTP LogisticsPort adapter.
 * Supports merchant-prepaid `bOrder` (`platform_prepaid`, default) and sender-paid `cOrder` (`sender_cod`),
 * plus signed `method=cancel`.
 */
export function createKuaidi100LogisticsPort(
  config: Kuaidi100Config,
  deps?: {
    fetchImpl?: typeof fetch;
    nowUtcMs?: () => number;
  },
): LogisticsPort {
  if (!config.key?.trim() || !config.secret?.trim() || !config.callbackUrl?.trim() || !config.webhookSalt?.trim()) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "快递100适配器缺少 key/secret/callbackUrl/webhookSalt");
  }

  const fetchImpl = deps?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "当前运行环境不支持全局 fetch");
  }
  const nowUtcMs = deps?.nowUtcMs ?? (() => Date.now());
  const borderUrl = config.borderUrl || KUAIDI100_DEFAULT_BORDER_URL;
  const corderUrl = config.corderUrl || KUAIDI100_DEFAULT_CORDER_URL;
  const defaultCargo = config.defaultCargo || KUAIDI100_DEFAULT_CARGO;
  const defaultWeightKg = config.defaultWeightKg || KUAIDI100_DEFAULT_WEIGHT_KG;
  const timeoutMs = config.timeoutMs ?? KUAIDI100_DEFAULT_TIMEOUT_MS;

  async function postSignedForm(
    endpointUrl: string,
    method: "bOrder" | "cOrder" | "cancel",
    paramObj: Record<string, unknown>,
  ): Promise<Kuaidi100ApiEnvelope> {
    const t = String(nowUtcMs());
    const paramJson = JSON.stringify(paramObj);
    const sign = computeKuaidi100ApiSign(paramJson, t, config.key, config.secret);

    const form = new URLSearchParams();
    form.set("method", method);
    form.set("key", config.key);
    form.set("sign", sign);
    form.set("t", t);
    form.set("param", paramJson);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    let rawText: string;
    try {
      response = await fetchImpl(endpointUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
        },
        body: form.toString(),
        signal: controller.signal,
      });
      rawText = await response.text();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new AppError(
        ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
        `快递100接口请求失败 (${method}): ${msg}`,
        { provider: "kuaidi100", method },
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new AppError(
        ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
        `快递100接口返回 HTTP ${response.status} (${method})`,
        { provider: "kuaidi100", method, httpStatus: response.status },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new AppError(
        ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
        `快递100接口响应非合法 JSON (${method})`,
        { provider: "kuaidi100", method },
      );
    }

    if (!isPlainRecord(parsed)) {
      throw new AppError(
        ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
        `快递100接口响应结构非法 (${method})`,
        { provider: "kuaidi100", method },
      );
    }

    const envelope = parsed as Kuaidi100ApiEnvelope;
    const returnCode = envelope.returnCode !== undefined ? String(envelope.returnCode) : "200";
    if (envelope.result !== true || returnCode !== "200") {
      throw new AppError(
        ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
        `快递100业务受理失败 (${method}, code=${returnCode}): ${envelope.message ?? "未知错误"}`,
        { provider: "kuaidi100", method, returnCode },
      );
    }

    return envelope;
  }

  return {
    async scheduleDoorstepPickup(params) {
      const sendAddr = formatFullAddress(params.sender);
      const recAddr = formatFullAddress(params.receiver);
      if (
        !params.sender.contactName.trim() ||
        !params.sender.contactPhone.trim() ||
        !sendAddr ||
        !params.receiver.contactName.trim() ||
        !params.receiver.contactPhone.trim() ||
        !recAddr
      ) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, "预约上门取件缺少完整的寄件或收件地址信息");
      }

      const billingMode = params.billingMode ?? "platform_prepaid";
      const isPlatformPrepaid = billingMode === "platform_prepaid";
      const method = isPlatformPrepaid ? "bOrder" : "cOrder";
      const endpointUrl = isPlatformPrepaid ? borderUrl : corderUrl;

      const carrier = params.carrierCode?.trim() || config.defaultCarrierCode;
      const windowFields = parsePickupWindow(params.pickupWindow);

      const paramObj: Record<string, unknown> = {
        recManName: params.receiver.contactName.trim(),
        recManMobile: params.receiver.contactPhone.trim(),
        recManPrintAddr: recAddr,
        sendManName: params.sender.contactName.trim(),
        sendManMobile: params.sender.contactPhone.trim(),
        sendManPrintAddr: sendAddr,
        cargo: params.cargoName?.trim() || defaultCargo,
        weight: params.weightKg?.trim() || defaultWeightKg,
        callBackUrl: config.callbackUrl,
        salt: config.webhookSalt,
        remark: `订单包 ${params.packageId}`,
      };

      if (carrier) {
        paramObj.kuaidicom = carrier;
      }
      if (isPlatformPrepaid) {
        paramObj.payment = "SHIPPER";
      }
      if (windowFields.dayType) {
        paramObj.dayType = windowFields.dayType;
      }
      if (windowFields.pickupStartTime && windowFields.pickupEndTime) {
        paramObj.pickupStartTime = windowFields.pickupStartTime;
        paramObj.pickupEndTime = windowFields.pickupEndTime;
      }
      if (params.insuredValueFen && params.insuredValueFen > 0) {
        paramObj.valinsPay = formatFenToYuanString(params.insuredValueFen);
      }

      const envelope = await postSignedForm(endpointUrl, method, paramObj);
      const taskId = pickNonEmptyString(envelope.data?.taskId);
      if (!taskId) {
        throw new AppError(
          ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
          `快递100下单成功但响应缺少 taskId (${method})`,
          { provider: "kuaidi100", method },
        );
      }

      const orderId = pickNonEmptyString(envelope.data?.orderId);
      const trackingNo = pickNonEmptyString(envelope.data?.kuaidinum, envelope.data?.nu);
      const pickupCode = pickNonEmptyString(envelope.data?.pickupCode);
      const resolvedCarrier =
        pickNonEmptyString(envelope.data?.kuaidicom, envelope.data?.com, carrier) ?? "auto";

      return {
        taskId,
        orderId,
        carrierCode: resolvedCarrier,
        trackingNo,
        pickupCode,
      };
    },

    async cancelPickup(taskId, reason, orderId, billingMode = "platform_prepaid") {
      const cleanTaskId = taskId.trim();
      if (!cleanTaskId) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, "取消快递100预约缺少 taskId");
      }
      const paramObj: Record<string, unknown> = {
        taskId: cleanTaskId,
        cancelMsg: reason.trim() || "平台取消寄件",
      };
      if (orderId?.trim()) {
        paramObj.orderId = orderId.trim();
      }
      const cancelUrl = billingMode === "sender_cod" ? corderUrl : borderUrl;
      await postSignedForm(cancelUrl, "cancel", paramObj);
    },
  };
}
