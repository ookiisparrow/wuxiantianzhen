import { ALL_COLLECTION_NAMES, AppError, ERROR_CODES, resolveEnvStageFromEnv } from "@wxtz/shared";
import {
  buildAppByAppIdFromEnv, createFailClosedExternalPorts, createKuaidi100LogisticsPort, createWeChatOpenApiPorts,
  createWxPayV3PaymentPort, formatKuaidi100Ack, formatWxPayV3Ack, loadKuaidi100ConfigFromEnv, loadWeChatMiniAppConfigFromEnv, loadWxPayV3ConfigFromEnv,
  loadWxPayV3LegacyMerchantsFromEnv, normalizePemEnv, parseKuaidi100FormBody, type CloudTempFileRequestItem, type ExternalPorts, type Kuaidi100AckResponse, type MediaTempUrlOptions, type WxPayWebhookVerifierKey
} from "./ports/index.ts";
import { isPlainRecord, pickNonEmptyString } from "./ports/http.ts";
import { dispatchCloudAction, type ApiResponse, type CloudActionName, type CloudRequestContext, type WebhookSecretsConfig } from "./runtime/router.ts";
import { WxCloudDbAdapter, type CloudDatabaseLike, type CloudSdkFlavor } from "./runtime/wxCloudAdapter.ts";
import { CircuitBreaker, consumeOutboundBlastBudget, defaultShouldCountCircuitFailure } from "./kit/resilience.ts";
import type { MiniProgramApp } from "./kit/auth.ts";

export interface CloudBaseEvent {
  httpMethod?: never; param?: never; sign?: never; action?: string; payload?: Record<string, unknown>; clientMeta?: unknown; app?: MiniProgramApp;
  adminToken?: string; reviewerToken?: string; Type?: string; TriggerName?: string; Time?: string;
}
export interface CloudBaseHttpEvent {
  httpMethod: string; path: string; headers?: Record<string, string | undefined>;
  queryStringParameters?: Record<string, string | undefined>; body?: string; isBase64Encoded?: boolean;
}
export interface CloudBaseKuaidi100WebhookEvent {
  httpMethod?: never; action?: never; Type?: never; param: string; sign: string;
}
export interface CloudBaseHttpResponse { isBase64Encoded: false; statusCode: number; headers: Record<string, string>; body: string }
export interface CloudMainHandler {
  (event: CloudBaseEvent): Promise<ApiResponse>;
  (event: CloudBaseHttpEvent): Promise<CloudBaseHttpResponse>;
  (event: CloudBaseKuaidi100WebhookEvent): Promise<Kuaidi100AckResponse>;
}
export interface CloudBaseSdkLike {
  DYNAMIC_CURRENT_ENV: string | symbol;
  init(opts: { env: string | symbol }): void;
  database(opts?: { env?: string | symbol }): CloudDatabaseLike;
  getWXContext(): {
    OPENID?: string; UNIONID?: string; APPID?: string; WX_OPENID?: string; WX_UNIONID?: string; WX_APPID?: string;
    FROM_OPENID?: string; FROM_UNIONID?: string; FROM_APPID?: string;
    WX_FROM_OPENID?: string; WX_FROM_UNIONID?: string; WX_FROM_APPID?: string; SOURCE?: string; TRIGGER_SRC?: string;
  };
  getTempFileURL?(opts: { fileList: CloudTempFileRequestItem[] }): Promise<{ fileList?: Array<{ fileID?: string; tempFileURL?: string }> }>;
}
const JSON_HEADERS: Record<string, string> = { "Content-Type": "application/json; charset=utf-8" };
export const REQUIRED_SCF_TIMER_TRIGGERS = [
  "dispatchHourly",
  "fiveMinWatchdog",
  "dailySettle0200",
  "dueAndStockAlertDaily9am",
  "weeklyGovernanceMonday9am",
] as const;
export const TIMER_TRIGGER_TO_ACTION: Readonly<Record<string, CloudActionName>> = Object.freeze({
  dispatchTickEveryMinute: "cron.dispatchTick", dispatchHourly: "cron.dispatchTick",
  fiveMinWatchdog: "cron.fiveMinuteWatchdog", dailySettle0200: "cron.dailySettleAndReconcile",
  dueAndStockAlertDaily9am: "cron.dailyDueAndStockAlert", weeklyGovernanceMonday9am: "cron.weeklyGovernance",
});
class VerifiedTimerFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerifiedTimerFailureError";
  }
}
const jsonHttp = (statusCode: number, bodyObj: unknown): CloudBaseHttpResponse => ({ isBase64Encoded: false, statusCode, headers: JSON_HEADERS, body: JSON.stringify(bodyObj) });
const decodeEventBody = (e: Partial<CloudBaseHttpEvent>): string => (e.isBase64Encoded ? Buffer.from(e.body ?? "", "base64").toString("utf8") : String(e.body ?? ""));
const errorCodeToHttpStatus = (code?: string): number => (code === ERROR_CODES.FORBIDDEN ? 403 : code === ERROR_CODES.VALIDATION_ERROR ? 400 : code === ERROR_CODES.NOT_FOUND ? 404 : 500);
function readBearerToken(headers?: Record<string, string | undefined>): string | undefined {
  if (!headers) return undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && typeof v === "string") { const m = /^Bearer\s+(.+)$/i.exec(v.trim()); if (m?.[1]) return m[1].trim(); }
  }
  return undefined;
}
export function createCloudMainHandler(deps: {
  wxCloud: CloudBaseSdkLike; sdkFlavor?: CloudSdkFlavor; ports?: ExternalPorts;
  adminJwtSecret?: string; adminPasscode?: string; bankCryptoSecret?: string; webhookSecrets?: WebhookSecretsConfig;
  wxpayMchId?: string; appByAppId?: Record<string, MiniProgramApp>; env?: Readonly<Record<string, string | undefined>>; fetchImpl?: typeof fetch;
}): CloudMainHandler {
  const env = deps.env ?? process.env, sdkFlavor: CloudSdkFlavor = deps.sdkFlavor ?? "wx";
  const isProd = env.NODE_ENV === "production";
  const envStage = resolveEnvStageFromEnv(env, isProd ? "prod" : "local");
  const envId = pickNonEmptyString(env.WXTZ_TCB_ENV_ID, env.TCB_ENV, env.SCF_NAMESPACE) ?? (envStage === "local" ? "local-dev" : undefined);
  deps.wxCloud.init({ env: deps.wxCloud.DYNAMIC_CURRENT_ENV });
  const db = new WxCloudDbAdapter(deps.wxCloud.database({ env: deps.wxCloud.DYNAMIC_CURRENT_ENV }), false, sdkFlavor);
  const resolveMediaUrls = deps.wxCloud.getTempFileURL
    ? async (fileIds: readonly string[], opts?: MediaTempUrlOptions): Promise<Record<string, string>> => {
        const out: Record<string, string> = {}, cloudIds: string[] = [];
        for (const fid of new Set(fileIds.filter(Boolean))) { if (fid.startsWith("cloud://")) cloudIds.push(fid); else out[fid] = fid; }
        const safeMaxAge = typeof opts?.maxAge === "number" && Number.isFinite(opts.maxAge) && opts.maxAge > 0 ? Math.trunc(opts.maxAge) : undefined;
        for (let i = 0; i < cloudIds.length; i += 50) {
          const chunk = cloudIds.slice(i, i + 50);
          const reqList: CloudTempFileRequestItem[] = safeMaxAge !== undefined ? chunk.map((fileID) => ({ fileID, maxAge: safeMaxAge })) : chunk;
          const res = await deps.wxCloud.getTempFileURL!({ fileList: reqList });
          for (const item of res?.fileList ?? []) if (item?.fileID) out[item.fileID] = item.tempFileURL?.trim() || item.fileID;
          for (const fid of chunk) if (!out[fid]) out[fid] = fid;
        }
        return out;
      }
    : undefined;
  const resolveMediaUrl = resolveMediaUrls
    ? async (fid: string, opts?: MediaTempUrlOptions) => (!fid.startsWith("cloud://") ? fid : ((await resolveMediaUrls([fid], opts))[fid] ?? fid))
    : undefined;
  const kdConfig = deps.ports ? null : loadKuaidi100ConfigFromEnv(env);
  const wxpayConfig = deps.ports ? null : loadWxPayV3ConfigFromEnv(env);
  const wxOpenConfig = deps.ports ? null : loadWeChatMiniAppConfigFromEnv(env);
  const resolvedAppByAppId: Record<string, MiniProgramApp> = { ...buildAppByAppIdFromEnv(env), ...(deps.appByAppId ?? {}) };
  let ports: ExternalPorts;
  if (deps.ports) ports = deps.ports;
  else {
    ports = createFailClosedExternalPorts(isProd ? "生产环境未配置对应外部网关凭证" : "未注入外部网关或 Mock 端口");
    if (kdConfig) {
      const rawKd = createKuaidi100LogisticsPort(kdConfig, { fetchImpl: deps.fetchImpl });
      const kdB = new CircuitBreaker({ name: "kuaidi100", failureThreshold: 5, cooldownMs: 45_000, shouldCountFailure: defaultShouldCountCircuitFailure });
      ports.logistics = {
        ...rawKd,
        scheduleDoorstepPickup: async (r) => {
          await consumeOutboundBlastBudget(db, { channel: "kuaidi100_pickup_auto", dedupKey: r.thirdOrderId });
          return kdB.execute(() => rawKd.scheduleDoorstepPickup(r));
        },
        cancelPickup: (...a) => kdB.execute(() => rawKd.cancelPickup(...a)),
      };
    }
    if (wxpayConfig) {
      const rawPay = createWxPayV3PaymentPort(wxpayConfig, { fetchImpl: deps.fetchImpl });
      const payB = new CircuitBreaker({ name: "wxpay_v3", failureThreshold: 5, cooldownMs: 45_000, shouldCountFailure: defaultShouldCountCircuitFailure });
      ports.payment = { ...rawPay, createJsapiPrepay: (r) => payB.execute(() => rawPay.createJsapiPrepay(r)), initiateRefund: (r) => payB.execute(() => rawPay.initiateRefund(r)) };
    }
    if (wxOpenConfig) {
      const smsFallback = async () => ({ messageId: "", delivered: false });
      const wxOpen = createWeChatOpenApiPorts(wxOpenConfig, { fetchImpl: deps.fetchImpl, smsFallback });
      Object.assign(ports, wxOpen);
      const rawSms = ports.notify.sendUrgentSms;
      ports.notify = {
        ...ports.notify,
        sendUrgentSms: async (p) => {
          await consumeOutboundBlastBudget(db, { channel: "urgent_sms" });
          return rawSms(p);
        },
      };
    }
  }
  let cachedWebhookEnvSig: string | undefined, cachedWebhookSecrets: WebhookSecretsConfig | undefined = deps.webhookSecrets;
  function resolveWebhookSecrets(): WebhookSecretsConfig | undefined {
    if (deps.webhookSecrets !== undefined) return deps.webhookSecrets;
    const rawPub = env.WXTZ_WXPAY_PLATFORM_PUB_PEM ?? "", rawV3 = env.WXTZ_WXPAY_API_V3_KEY ?? "";
    const rawLegacy = env.WXTZ_WXPAY_LEGACY_MCHS_JSON ?? "", rawKdSalt = kdConfig?.webhookSalt ?? env.WXTZ_KD100_SALT ?? "";
    const sig = `${rawPub}\0${rawV3}\0${rawLegacy}\0${rawKdSalt}`;
    if (sig === cachedWebhookEnvSig) return cachedWebhookSecrets;
    const wxpayPlatformPubPem = normalizePemEnv(rawPub), wxpayApiV3Key = rawV3.trim() || undefined, kdSalt = rawKdSalt.trim() || undefined;
    const legacyMerchants = wxpayConfig?.legacyMerchants ?? (rawLegacy.trim() ? loadWxPayV3LegacyMerchantsFromEnv(env) : []);
    if (isProd || envStage === "prod") {
      for (const m of legacyMerchants) {
        if (!m.platformPublicKeyPem || !m.apiV3Key) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, `生产环境历史商户号 ${m.mchId} 缺少回调验签必填凭证 apiV3Key/platformPublicKeyPem`);
        }
      }
    }
    const wxpayLegacyKeys: WxPayWebhookVerifierKey[] = legacyMerchants.filter((m) => m.platformPublicKeyPem && m.apiV3Key).map((m) => ({
      mchId: m.mchId, ...(m.serial ? { serial: m.serial } : {}), platformPublicKeyPem: m.platformPublicKeyPem!, apiV3Key: m.apiV3Key!,
    }));
    cachedWebhookSecrets = wxpayPlatformPubPem || wxpayApiV3Key || wxpayLegacyKeys.length > 0 || kdSalt
      ? { wxpayPlatformPublicKeyPem: wxpayPlatformPubPem || undefined, wxpayApiV3Key, ...(wxpayLegacyKeys.length > 0 ? { wxpayLegacyKeys } : {}), kuaidi100Salt: kdSalt }
      : undefined;
    cachedWebhookEnvSig = sig;
    return cachedWebhookSecrets;
  }
  resolveWebhookSecrets();
  const main = async function main(event: CloudBaseEvent | CloudBaseHttpEvent | CloudBaseKuaidi100WebhookEvent): Promise<ApiResponse | CloudBaseHttpResponse | Kuaidi100AckResponse> {
    const rawRec: Record<string, unknown> = isPlainRecord(event) ? event : {};
    const maybeHttp = rawRec as Partial<CloudBaseHttpEvent>, maybeRpc = rawRec as Partial<CloudBaseEvent>;
    const isHttpShape = typeof maybeHttp?.httpMethod === "string" && typeof maybeHttp?.path === "string" && !maybeRpc?.action;
    try {
      const wxCtx = deps.wxCloud.getWXContext() ?? {};
      const resolvedOpenid = pickNonEmptyString(wxCtx.WX_FROM_OPENID, wxCtx.FROM_OPENID, wxCtx.WX_OPENID, wxCtx.OPENID);
      const resolvedAppid = pickNonEmptyString(wxCtx.WX_FROM_APPID, wxCtx.FROM_APPID, wxCtx.WX_APPID, wxCtx.APPID);
      const resolvedUnionid = pickNonEmptyString(wxCtx.WX_FROM_UNIONID, wxCtx.FROM_UNIONID, wxCtx.WX_UNIONID, wxCtx.UNIONID);
      const hasMpContext = Boolean(pickNonEmptyString(wxCtx.WX_FROM_OPENID, wxCtx.FROM_OPENID, wxCtx.WX_FROM_APPID, wxCtx.FROM_APPID, wxCtx.WX_OPENID, wxCtx.OPENID));
      const baseCtx: CloudRequestContext = {
        db, ports, invocationSource: "http_gateway", envStage, ...(envId ? { envId } : {}),
        adminJwtSecret: deps.adminJwtSecret ?? env.WXTZ_ADMIN_JWT_SECRET ?? "",
        adminPasscode: deps.adminPasscode ?? env.WXTZ_ADMIN_PASSCODE, bankCryptoSecret: deps.bankCryptoSecret ?? env.WXTZ_BANK_CRYPTO_KEY,
        webhookSecrets: resolveWebhookSecrets(), wxpayMchId: deps.wxpayMchId ?? wxpayConfig?.mchId ?? env.WXTZ_WXPAY_MCH_ID,
        legalEntityId: env.WXTZ_LEGAL_ENTITY_ID?.trim() || undefined, resolveMediaUrl, resolveMediaUrls,
      };
      const buildCtx = (o?: Partial<CloudRequestContext>): CloudRequestContext => (o ? { ...baseCtx, ...o } : baseCtx);
      if (!hasMpContext && isHttpShape) {
        const method = maybeHttp.httpMethod!.toUpperCase(), cleanPath = maybeHttp.path!.split("?")[0]!.replace(/\/+$/, "");
        if (method === "OPTIONS") return { isBase64Encoded: false, statusCode: 204, headers: {}, body: "" };
        if (method === "GET" && ["", "/health", "/wxtz-api", "/wxtz-api/health"].includes(cleanPath)) return jsonHttp(200, { ok: true, service: "wxtz-api", envStage, ...(envId ? { envId } : {}), collections: ALL_COLLECTION_NAMES.length });
        if (method === "POST" && (cleanPath === "/webhook/kuaidi100" || cleanPath.endsWith("/webhook/kuaidi100"))) {
          const form = parseKuaidi100FormBody(decodeEventBody(maybeHttp));
          const apiRes = await dispatchCloudAction(buildCtx(), "webhook.kuaidi100", { paramRaw: form.paramRaw || maybeHttp.queryStringParameters?.param || "", sign: form.sign || maybeHttp.queryStringParameters?.sign || "" });
          if (apiRes.ok) return jsonHttp(200, formatKuaidi100Ack(true, "成功", "200"));
          const st = errorCodeToHttpStatus(apiRes.code);
          return jsonHttp(st, formatKuaidi100Ack(false, apiRes.message, String(st)));
        }
        if (method === "POST" && (cleanPath === "/webhook/wxpay" || cleanPath.endsWith("/webhook/wxpay"))) {
          const apiRes = await dispatchCloudAction(buildCtx(), "webhook.wxpay", { headers: maybeHttp.headers ?? {}, rawBody: decodeEventBody(maybeHttp) });
          return apiRes.ok ? jsonHttp(200, formatWxPayV3Ack(true)) : jsonHttp(errorCodeToHttpStatus(apiRes.code), formatWxPayV3Ack(false, apiRes.message));
        }
        if (method === "POST" && (cleanPath === "" || cleanPath === "/wxtz-api" || cleanPath.endsWith("/wxtz-api"))) {
          let parsedBody: Record<string, unknown>;
          try { const v = decodeEventBody(maybeHttp).trim() ? JSON.parse(decodeEventBody(maybeHttp)) : {}; if (!isPlainRecord(v)) throw 0; parsedBody = v; }
          catch { return jsonHttp(400, { ok: false, code: ERROR_CODES.VALIDATION_ERROR, message: "请求体必须是合法 JSON 对象" }); }
          const apiRes = await dispatchCloudAction(
            buildCtx({ adminToken: pickNonEmptyString(parsedBody.adminToken) ?? readBearerToken(maybeHttp.headers), reviewerToken: pickNonEmptyString(parsedBody.reviewerToken) }),
            typeof parsedBody.action === "string" ? parsedBody.action : "", isPlainRecord(parsedBody.payload) ? parsedBody.payload : {},
            parsedBody.clientMeta !== undefined ? { clientMeta: parsedBody.clientMeta } : undefined,
          );
          return jsonHttp(200, apiRes);
        }
        return jsonHttp(404, { ok: false, code: ERROR_CODES.NOT_FOUND, message: `Unsupported HTTP route ${maybeHttp.httpMethod} ${maybeHttp.path}` });
      }
      const hasHttpTriggerFields =
        rawRec.httpMethod !== undefined ||
        rawRec.headers !== undefined ||
        rawRec.requestContext !== undefined ||
        rawRec.isBase64Encoded !== undefined;
      const triggerName = typeof maybeRpc?.TriggerName === "string" ? maybeRpc.TriggerName.trim() : "";
      const isTimerEventShape = !hasMpContext && !hasHttpTriggerFields && typeof maybeRpc?.Type === "string" && maybeRpc.Type.trim().toLowerCase() === "timer" && triggerName.length > 0;
      const isKnownTimerTrigger = isTimerEventShape && Object.hasOwn(TIMER_TRIGGER_TO_ACTION, triggerName);
      if (isTimerEventShape && !isKnownTimerTrigger) return { ok: false, code: ERROR_CODES.NOT_FOUND, message: `Unknown timer trigger: ${triggerName}` };
      const triggerSrc = typeof wxCtx.TRIGGER_SRC === "string" ? wxCtx.TRIGGER_SRC.trim().toLowerCase() : "";
      const wxSource = typeof wxCtx.SOURCE === "string" ? wxCtx.SOURCE.trim().toLowerCase() : "";
      const hasVerifiedTimerCtx =
        triggerSrc === "timer" || triggerSrc === "scf_timer" || triggerSrc === "scf_trigger" || triggerSrc === "tcb_trigger" ||
        (!triggerSrc && (
          (sdkFlavor === "wx" && (wxSource === "wx_trigger" || wxSource === "wx_timer")) ||
          wxSource === "timer" || wxSource === "scf_timer" || wxSource === "tcb_timer" || wxSource === "scf_trigger" || wxSource === "tcb_trigger"
        ));
      const isVerifiedTimer = isKnownTimerTrigger && (!(Boolean(triggerSrc) || Boolean(wxSource) || env.WXTZ_REQUIRE_SCF_TIMER_CONTEXT === "true" || isProd) || hasVerifiedTimerCtx);
      if (isKnownTimerTrigger && !isVerifiedTimer) {
        console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", event: "timer_context_unverified", triggerName, sdkFlavor, triggerSrc, wxSource }));
      }
      if (!hasMpContext && !isTimerEventShape && !maybeRpc?.action && typeof rawRec.param === "string" && typeof rawRec.sign === "string") {
        const apiRes = await dispatchCloudAction(buildCtx(), "webhook.kuaidi100", { paramRaw: rawRec.param, sign: rawRec.sign });
        return apiRes.ok ? formatKuaidi100Ack(true, "成功", "200") : formatKuaidi100Ack(false, apiRes.message, String(errorCodeToHttpStatus(apiRes.code)));
      }
      const resolvedAction = isKnownTimerTrigger ? TIMER_TRIGGER_TO_ACTION[triggerName]! : String(maybeRpc?.action ?? "");
      const resolvedApp: MiniProgramApp | undefined = resolvedAppid ? resolvedAppByAppId[resolvedAppid] : isProd ? undefined : maybeRpc?.app;
      const apiRes = await dispatchCloudAction(
        buildCtx({ app: resolvedApp, openid: resolvedOpenid, unionid: resolvedUnionid, invocationSource: hasMpContext ? "mp_client" : isVerifiedTimer ? "timer" : "http_gateway", adminToken: pickNonEmptyString(maybeRpc?.adminToken), reviewerToken: pickNonEmptyString(maybeRpc?.reviewerToken) }),
        resolvedAction, isPlainRecord(maybeRpc?.payload) ? maybeRpc.payload : {},
        maybeRpc?.clientMeta !== undefined ? { clientMeta: maybeRpc.clientMeta } : undefined,
      );
      if (isVerifiedTimer) {
        const hasSubtaskErrors = apiRes.ok && isPlainRecord(apiRes.data) && isPlainRecord(apiRes.data.errors) && Object.keys(apiRes.data.errors).length > 0;
        if (!apiRes.ok || hasSubtaskErrors) {
          const detail = !apiRes.ok
            ? `${apiRes.code}: ${apiRes.message}`
            : `subtask errors: ${JSON.stringify((apiRes.data as Record<string, unknown>).errors)}`;
          throw new VerifiedTimerFailureError(`[CRON_FAILED] ${resolvedAction}: ${detail}`);
        }
      }
      return apiRes;
    } catch (err: unknown) {
      if (err instanceof VerifiedTimerFailureError) {
        console.error(JSON.stringify({
          level: "error", service: "wxtz-api", event: "cron_timer_failed",
          triggerName: maybeRpc?.TriggerName, message: err.message,
        }));
        throw err;
      }
      console.error(JSON.stringify({
        level: "error", service: "wxtz-api", event: "unhandled_main_error", isHttp: isHttpShape,
        ...(isHttpShape ? { httpMethod: maybeHttp?.httpMethod, path: maybeHttp?.path } : { action: maybeRpc?.action, triggerName: maybeRpc?.TriggerName }),
        errorName: err instanceof Error ? err.name : typeof err, errorMessage: err instanceof Error ? err.message : String(err),
        ...(err instanceof Error && err.stack ? { stack: err.stack } : {}),
      }));
      const errPayload = { ok: false as const, code: "INTERNAL_ERROR", message: "系统繁忙，请稍后重试" };
      return isHttpShape ? jsonHttp(500, errPayload) : errPayload;
    }
  };
  return main as CloudMainHandler;
}