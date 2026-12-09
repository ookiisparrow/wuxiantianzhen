import { ERROR_CODES } from "@wxtz/shared";
import {
  buildAppByAppIdFromEnv,
  createFailClosedExternalPorts,
  createKuaidi100LogisticsPort,
  createMockExternalPorts,
  createWeChatOpenApiPorts,
  createWxPayV3PaymentPort,
  formatKuaidi100Ack,
  formatWxPayV3Ack,
  loadKuaidi100ConfigFromEnv,
  loadWeChatMiniAppConfigFromEnv,
  loadWxPayV3ConfigFromEnv,
  loadWxPayV3LegacyMerchantsFromEnv,
  normalizePemEnv,
  parseKuaidi100FormBody,
  type ExternalPorts,
  type WxPayWebhookVerifierKey,
} from "./ports/index.ts";
import { isPlainRecord, pickNonEmptyString } from "./ports/http.ts";
import {
  dispatchCloudAction,
  type ApiResponse,
  type CloudRequestContext,
  type WebhookSecretsConfig,
} from "./runtime/router.ts";
import { WxCloudDbAdapter, type CloudDatabaseLike, type CloudSdkFlavor } from "./runtime/wxCloudAdapter.ts";
import { CircuitBreaker, defaultShouldCountCircuitFailure } from "./kit/resilience.ts";
import type { MiniProgramApp } from "./kit/auth.ts";

export interface CloudBaseEvent {
  httpMethod?: never;
  action?: string;
  payload?: Record<string, unknown>;
  app?: MiniProgramApp;
  adminToken?: string;
  reviewerToken?: string;
  Type?: string;
  TriggerName?: string;
  Time?: string;
}

export interface CloudBaseHttpEvent {
  httpMethod: string;
  path: string;
  headers?: Record<string, string | undefined>;
  queryStringParameters?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
}

export interface CloudBaseHttpResponse {
  isBase64Encoded: false;
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

export interface CloudMainHandler {
  (event: CloudBaseEvent): Promise<ApiResponse>;
  (event: CloudBaseHttpEvent): Promise<CloudBaseHttpResponse>;
}

export interface CloudBaseSdkLike {
  DYNAMIC_CURRENT_ENV: string | symbol;
  init(opts: { env: string | symbol }): void;
  database(opts?: { env?: string | symbol }): CloudDatabaseLike;
  getWXContext(): {
    OPENID?: string;
    UNIONID?: string;
    APPID?: string;
    WX_OPENID?: string;
    WX_UNIONID?: string;
    WX_APPID?: string;
    FROM_OPENID?: string;
    FROM_UNIONID?: string;
    FROM_APPID?: string;
    WX_FROM_OPENID?: string;
    WX_FROM_UNIONID?: string;
    WX_FROM_APPID?: string;
    SOURCE?: string;
    TRIGGER_SRC?: string;
  };
  getTempFileURL?(opts: { fileList: string[] }): Promise<{
    fileList?: Array<{ fileID?: string; tempFileURL?: string }>;
  }>;
}

const JSON_HEADERS: Record<string, string> = { "Content-Type": "application/json; charset=utf-8" };

const TIMER_TRIGGER_TO_ACTION: Record<string, string> = {
  dispatchTickEveryMinute: "cron.dispatchTick",
  dispatchHourly: "cron.dispatchTick",
  fiveMinWatchdog: "cron.fiveMinuteWatchdog",
  dailySettle0200: "cron.dailySettleAndReconcile",
  dueAndStockAlertDaily9am: "cron.dailyDueAndStockAlert",
  weeklyGovernanceMonday9am: "cron.weeklyGovernance",
};

function jsonHttp(statusCode: number, bodyObj: unknown): CloudBaseHttpResponse {
  return { isBase64Encoded: false, statusCode, headers: JSON_HEADERS, body: JSON.stringify(bodyObj) };
}

function decodeEventBody(e: Partial<CloudBaseHttpEvent>): string {
  return e.isBase64Encoded ? Buffer.from(e.body ?? "", "base64").toString("utf8") : String(e.body ?? "");
}

function errorCodeToHttpStatus(code?: string): number {
  return code === ERROR_CODES.FORBIDDEN
    ? 403
    : code === ERROR_CODES.VALIDATION_ERROR
      ? 400
      : code === ERROR_CODES.NOT_FOUND
        ? 404
        : 500;
}

function readBearerToken(headers?: Record<string, string | undefined>): string | undefined {
  if (!headers) return undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && typeof v === "string") {
      const m = /^Bearer\s+(.+)$/i.exec(v.trim());
      if (m?.[1]) return m[1].trim();
    }
  }
  return undefined;
}

export function createCloudMainHandler(deps: {
  wxCloud: CloudBaseSdkLike;
  sdkFlavor?: CloudSdkFlavor;
  ports?: ExternalPorts;
  adminJwtSecret?: string;
  adminPasscode?: string;
  bankCryptoSecret?: string;
  webhookSecrets?: WebhookSecretsConfig;
  wxpayMchId?: string;
  appByAppId?: Record<string, MiniProgramApp>;
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
}): CloudMainHandler {
  const env = deps.env ?? process.env;
  const sdkFlavor: CloudSdkFlavor = deps.sdkFlavor ?? "wx";
  const isProd = env.NODE_ENV === "production";
  const allowMockPortsInProd = env.WXTZ_ALLOW_MOCK_PORTS === "true";

  deps.wxCloud.init({ env: deps.wxCloud.DYNAMIC_CURRENT_ENV });
  const db = new WxCloudDbAdapter(deps.wxCloud.database({ env: deps.wxCloud.DYNAMIC_CURRENT_ENV }), false, sdkFlavor);

  const resolveMediaUrls = deps.wxCloud.getTempFileURL
    ? async (fileIds: readonly string[]): Promise<Record<string, string>> => {
        const out: Record<string, string> = {};
        const cloudIds: string[] = [];
        for (const fid of new Set(fileIds.filter(Boolean))) {
          if (fid.startsWith("cloud://")) cloudIds.push(fid);
          else out[fid] = fid;
        }
        for (let i = 0; i < cloudIds.length; i += 50) {
          const chunk = cloudIds.slice(i, i + 50);
          const res = await deps.wxCloud.getTempFileURL!({ fileList: chunk });
          for (const item of res?.fileList ?? []) {
            if (item?.fileID) out[item.fileID] = item.tempFileURL?.trim() || item.fileID;
          }
          for (const fid of chunk) if (!out[fid]) out[fid] = fid;
        }
        return out;
      }
    : undefined;

  const resolveMediaUrl = resolveMediaUrls
    ? async (fileId: string): Promise<string> =>
        !fileId.startsWith("cloud://") ? fileId : ((await resolveMediaUrls([fileId]))[fileId] ?? fileId)
    : undefined;

  const kdConfig = deps.ports ? null : loadKuaidi100ConfigFromEnv(env);
  const wxpayConfig = deps.ports ? null : loadWxPayV3ConfigFromEnv(env);
  const wxOpenConfig = deps.ports ? null : loadWeChatMiniAppConfigFromEnv(env);
  const resolvedAppByAppId: Record<string, MiniProgramApp> = {
    ...buildAppByAppIdFromEnv(env),
    ...(deps.appByAppId ?? {}),
  };

  let ports: ExternalPorts;
  if (deps.ports) {
    ports = deps.ports;
  } else {
    ports =
      isProd && !allowMockPortsInProd
        ? createFailClosedExternalPorts("生产环境未配置对应外部网关凭证")
        : createMockExternalPorts();
    if (kdConfig) {
      const rawKd = createKuaidi100LogisticsPort(kdConfig, { fetchImpl: deps.fetchImpl });
      const kdBreaker = new CircuitBreaker({
        name: "kuaidi100",
        failureThreshold: 5,
        cooldownMs: 45_000,
        shouldCountFailure: defaultShouldCountCircuitFailure,
      });
      ports.logistics = {
        ...rawKd,
        scheduleDoorstepPickup: (req) => kdBreaker.execute(() => rawKd.scheduleDoorstepPickup(req)),
        cancelPickup: (...args) => kdBreaker.execute(() => rawKd.cancelPickup(...args)),
      };
    }
    if (wxpayConfig) {
      const rawPay = createWxPayV3PaymentPort(wxpayConfig, { fetchImpl: deps.fetchImpl });
      const payBreaker = new CircuitBreaker({
        name: "wxpay_v3",
        failureThreshold: 5,
        cooldownMs: 45_000,
        shouldCountFailure: defaultShouldCountCircuitFailure,
      });
      ports.payment = {
        ...rawPay,
        createJsapiPrepay: (req) => payBreaker.execute(() => rawPay.createJsapiPrepay(req)),
        initiateRefund: (req) => payBreaker.execute(() => rawPay.initiateRefund(req)),
      };
    }
    if (wxOpenConfig) {
      const smsFallback = isProd && !allowMockPortsInProd
        ? async () => ({ messageId: "", delivered: false })
        : ports.notify.sendUrgentSms;
      Object.assign(
        ports,
        createWeChatOpenApiPorts(wxOpenConfig, { fetchImpl: deps.fetchImpl, smsFallback }),
      );
    }
  }

  let cachedWebhookEnvSig: string | undefined;
  let cachedWebhookSecrets: WebhookSecretsConfig | undefined = deps.webhookSecrets;
  function resolveWebhookSecrets(): WebhookSecretsConfig | undefined {
    if (deps.webhookSecrets !== undefined) return deps.webhookSecrets;
    const rawPub = env.WXTZ_WXPAY_PLATFORM_PUB_PEM ?? "";
    const rawV3 = env.WXTZ_WXPAY_API_V3_KEY ?? "";
    const rawLegacy = env.WXTZ_WXPAY_LEGACY_MCHS_JSON ?? "";
    const rawKdSalt = kdConfig?.webhookSalt ?? env.WXTZ_KD100_SALT ?? "";
    const sig = `${rawPub}\0${rawV3}\0${rawLegacy}\0${rawKdSalt}`;
    if (sig === cachedWebhookEnvSig) return cachedWebhookSecrets;

    const wxpayPlatformPubPem = normalizePemEnv(rawPub);
    const wxpayApiV3Key = rawV3.trim() || undefined;
    const kdSalt = rawKdSalt.trim() || undefined;
    const legacyMerchants = wxpayConfig?.legacyMerchants ?? (deps.ports ? [] : loadWxPayV3LegacyMerchantsFromEnv(env));
    const wxpayLegacyKeys: WxPayWebhookVerifierKey[] = legacyMerchants
      .filter((m) => m.platformPublicKeyPem && m.apiV3Key)
      .map((m) => ({
        mchId: m.mchId,
        ...(m.serial ? { serial: m.serial } : {}),
        platformPublicKeyPem: m.platformPublicKeyPem!,
        apiV3Key: m.apiV3Key!,
      }));

    cachedWebhookSecrets =
      wxpayPlatformPubPem || wxpayApiV3Key || wxpayLegacyKeys.length > 0 || kdSalt
        ? {
            wxpayPlatformPublicKeyPem: wxpayPlatformPubPem || undefined,
            wxpayApiV3Key,
            ...(wxpayLegacyKeys.length > 0 ? { wxpayLegacyKeys } : {}),
            kuaidi100Salt: kdSalt,
          }
        : undefined;
    cachedWebhookEnvSig = sig;
    return cachedWebhookSecrets;
  }
  resolveWebhookSecrets();

  const main = async function main(
    event: CloudBaseEvent | CloudBaseHttpEvent,
  ): Promise<ApiResponse | CloudBaseHttpResponse> {
    const safeEvent = event && typeof event === "object" ? event : ({} as CloudBaseEvent);
    const maybeHttp = safeEvent as Partial<CloudBaseHttpEvent>;
    const maybeRpc = safeEvent as Partial<CloudBaseEvent>;
    const isHttpShape =
      typeof maybeHttp?.httpMethod === "string" && typeof maybeHttp?.path === "string" && !maybeRpc?.action;

    try {
      const wxCtx = deps.wxCloud.getWXContext() ?? {};
      const resolvedOpenid = pickNonEmptyString(
        wxCtx.WX_FROM_OPENID,
        wxCtx.FROM_OPENID,
        wxCtx.WX_OPENID,
        wxCtx.OPENID,
      );
      const resolvedAppid = pickNonEmptyString(
        wxCtx.WX_FROM_APPID,
        wxCtx.FROM_APPID,
        wxCtx.WX_APPID,
        wxCtx.APPID,
      );
      const resolvedUnionid = pickNonEmptyString(
        wxCtx.WX_FROM_UNIONID,
        wxCtx.FROM_UNIONID,
        wxCtx.WX_UNIONID,
        wxCtx.UNIONID,
      );
      const hasMpContext = Boolean(
        pickNonEmptyString(
          wxCtx.WX_FROM_OPENID,
          wxCtx.FROM_OPENID,
          wxCtx.WX_FROM_APPID,
          wxCtx.FROM_APPID,
          wxCtx.WX_OPENID,
          wxCtx.OPENID,
        ),
      );
      const baseCtx: CloudRequestContext = {
        db,
        ports,
        invocationSource: "http_gateway",
        adminJwtSecret: deps.adminJwtSecret ?? env.WXTZ_ADMIN_JWT_SECRET ?? "",
        adminPasscode: deps.adminPasscode ?? env.WXTZ_ADMIN_PASSCODE,
        bankCryptoSecret: deps.bankCryptoSecret ?? env.WXTZ_BANK_CRYPTO_KEY,
        webhookSecrets: resolveWebhookSecrets(),
        wxpayMchId: deps.wxpayMchId ?? wxpayConfig?.mchId ?? env.WXTZ_WXPAY_MCH_ID,
        legalEntityId: env.WXTZ_LEGAL_ENTITY_ID?.trim() || undefined,
        resolveMediaUrl,
        resolveMediaUrls,
      };
      const buildDispatchCtx = (overrides?: Partial<CloudRequestContext>): CloudRequestContext =>
        overrides ? { ...baseCtx, ...overrides } : baseCtx;

      if (!hasMpContext && isHttpShape) {
        const method = maybeHttp.httpMethod!.toUpperCase();
        const cleanPath = maybeHttp.path!.split("?")[0]!.replace(/\/+$/, "");

        if (method === "OPTIONS") {
          // Leave CORS headers to CloudBase HTTP Gateway to avoid duplicate Access-Control-Allow-Origin headers
          return { isBase64Encoded: false, statusCode: 204, headers: {}, body: "" };
        }
        if (method === "GET" && ["", "/health", "/wxtz-api", "/wxtz-api/health"].includes(cleanPath)) {
          return jsonHttp(200, { ok: true, service: "wxtz-api" });
        }
        if (method === "POST" && (cleanPath === "/webhook/kuaidi100" || cleanPath.endsWith("/webhook/kuaidi100"))) {
          const form = parseKuaidi100FormBody(decodeEventBody(maybeHttp));
          const apiRes = await dispatchCloudAction(buildDispatchCtx(), "webhook.kuaidi100", {
            paramRaw: form.paramRaw || maybeHttp.queryStringParameters?.param || "",
            sign: form.sign || maybeHttp.queryStringParameters?.sign || "",
          });
          if (apiRes.ok) return jsonHttp(200, formatKuaidi100Ack(true, "成功", "200"));
          const status = errorCodeToHttpStatus(apiRes.code);
          return jsonHttp(status, formatKuaidi100Ack(false, apiRes.message, String(status)));
        }
        if (method === "POST" && (cleanPath === "/webhook/wxpay" || cleanPath.endsWith("/webhook/wxpay"))) {
          const apiRes = await dispatchCloudAction(buildDispatchCtx(), "webhook.wxpay", {
            headers: maybeHttp.headers ?? {},
            rawBody: decodeEventBody(maybeHttp),
          });
          return apiRes.ok
            ? jsonHttp(200, formatWxPayV3Ack(true))
            : jsonHttp(errorCodeToHttpStatus(apiRes.code), formatWxPayV3Ack(false, apiRes.message));
        }
        if (method === "POST" && (cleanPath === "" || cleanPath === "/wxtz-api" || cleanPath.endsWith("/wxtz-api"))) {
          const rawBody = decodeEventBody(maybeHttp);
          let parsedBody: Record<string, unknown>;
          try {
            const v = rawBody.trim() ? JSON.parse(rawBody) : {};
            if (!isPlainRecord(v)) throw new Error("Body must be a JSON object");
            parsedBody = v;
          } catch {
            return jsonHttp(400, { ok: false, code: ERROR_CODES.VALIDATION_ERROR, message: "请求体必须是合法 JSON 对象" });
          }
          const apiRes = await dispatchCloudAction(
            buildDispatchCtx({
              adminToken: pickNonEmptyString(parsedBody.adminToken) ?? readBearerToken(maybeHttp.headers),
              reviewerToken: pickNonEmptyString(parsedBody.reviewerToken),
            }),
            typeof parsedBody.action === "string" ? parsedBody.action : "",
            isPlainRecord(parsedBody.payload) ? parsedBody.payload : {},
          );
          return jsonHttp(200, apiRes);
        }
        return jsonHttp(404, {
          ok: false,
          code: ERROR_CODES.NOT_FOUND,
          message: `Unsupported HTTP route ${maybeHttp.httpMethod} ${maybeHttp.path}`,
        });
      }

      const triggerName = typeof maybeRpc?.TriggerName === "string" ? maybeRpc.TriggerName.trim() : "";
      const isTimerEventShape = !hasMpContext && maybeRpc?.Type === "Timer" && triggerName.length > 0;
      const isKnownTimerTrigger = isTimerEventShape && Object.hasOwn(TIMER_TRIGGER_TO_ACTION, triggerName);
      if (isTimerEventShape && !isKnownTimerTrigger) {
        return { ok: false, code: ERROR_CODES.NOT_FOUND, message: `Unknown timer trigger: ${triggerName}` };
      }

      const triggerSrc = typeof wxCtx.TRIGGER_SRC === "string" ? wxCtx.TRIGGER_SRC.trim().toLowerCase() : "";
      const wxSource = typeof wxCtx.SOURCE === "string" ? wxCtx.SOURCE.trim().toLowerCase() : "";
      const hasVerifiedTimerContext =
        triggerSrc === "timer" ||
        (!triggerSrc && sdkFlavor === "wx" && (wxSource === "wx_trigger" || wxSource === "timer"));
      const requireScfTimerCtx =
        Boolean(triggerSrc) ||
        Boolean(wxSource) ||
        env.WXTZ_REQUIRE_SCF_TIMER_CONTEXT === "true" ||
        isProd;
      const isVerifiedTimer = isKnownTimerTrigger && (!requireScfTimerCtx || hasVerifiedTimerContext);

      // CloudBase function_v2 HTTP Gateway unwrapped form-urlencoded Kuaidi100 webhook
      const rawRec = safeEvent as Record<string, unknown>;
      if (
        !hasMpContext &&
        !isTimerEventShape &&
        !maybeRpc?.action &&
        typeof rawRec.param === "string" &&
        typeof rawRec.sign === "string"
      ) {
        const apiRes = await dispatchCloudAction(buildDispatchCtx(), "webhook.kuaidi100", {
          paramRaw: rawRec.param,
          sign: rawRec.sign,
        });
        return (
          apiRes.ok
            ? formatKuaidi100Ack(true, "成功", "200")
            : formatKuaidi100Ack(false, apiRes.message, String(errorCodeToHttpStatus(apiRes.code)))
        ) as unknown as ApiResponse;
      }

      const resolvedAction = isKnownTimerTrigger ? TIMER_TRIGGER_TO_ACTION[triggerName]! : String(maybeRpc?.action ?? "");
      const resolvedApp: MiniProgramApp | undefined = resolvedAppid
        ? resolvedAppByAppId[resolvedAppid]
        : isProd
          ? undefined
          : maybeRpc?.app;

      return await dispatchCloudAction(
        buildDispatchCtx({
          app: resolvedApp,
          openid: resolvedOpenid,
          unionid: resolvedUnionid,
          invocationSource: hasMpContext ? "mp_client" : isVerifiedTimer ? "timer" : "http_gateway",
          adminToken: maybeRpc?.adminToken,
          reviewerToken: maybeRpc?.reviewerToken,
        }),
        resolvedAction,
        (maybeRpc?.payload as Record<string, unknown>) ?? {},
      );
    } catch (err: unknown) {
      console.error(
        JSON.stringify({
          level: "error",
          service: "wxtz-api",
          event: "unhandled_main_error",
          isHttp: isHttpShape,
          ...(isHttpShape
            ? { httpMethod: maybeHttp?.httpMethod, path: maybeHttp?.path }
            : { action: maybeRpc?.action, triggerName: maybeRpc?.TriggerName }),
          errorName: err instanceof Error ? err.name : typeof err,
          errorMessage: err instanceof Error ? err.message : String(err),
          ...(err instanceof Error && err.stack ? { stack: err.stack } : {}),
        }),
      );
      const errPayload = { ok: false as const, code: "INTERNAL_ERROR", message: "系统繁忙，请稍后重试" };
      return isHttpShape ? jsonHttp(500, errPayload) : errPayload;
    }
  };

  return main as CloudMainHandler;
}
