import { ERROR_CODES } from "@wxtz/shared";
import {
  buildAppByAppIdFromEnv,
  createKuaidi100LogisticsPort,
  createMockExternalPorts,
  createWeChatOpenApiPorts,
  createWxPayV3PaymentPort,
  formatKuaidi100Ack,
  formatWxPayV3Ack,
  loadKuaidi100ConfigFromEnv,
  loadWeChatMiniAppConfigFromEnv,
  loadWxPayV3ConfigFromEnv,
  normalizePemEnv,
  parseKuaidi100FormBody,
  type ExternalPorts,
} from "./ports/index.ts";
import { dispatchCloudAction, type ApiResponse, type WebhookSecretsConfig } from "./runtime/router.ts";
import { WxCloudDbAdapter, type WxCloudDatabase } from "./runtime/wxCloudAdapter.ts";
import type { MiniProgramApp } from "./kit/auth.ts";

export interface CloudBaseEvent {
  httpMethod?: never;
  action?: string;
  payload?: Record<string, unknown>;
  app?: MiniProgramApp;
  adminToken?: string;
  // Standard Tencent CloudBase Timer trigger fields (`cloudbaserc.json`)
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
  database(opts?: { env?: string | symbol }): WxCloudDatabase;
  getWXContext(): { OPENID?: string; UNIONID?: string; APPID?: string };
}

const TIMER_TRIGGER_TO_ACTION: Record<string, string> = {
  // Legacy trigger name kept so old deployments keep working; cloudbaserc.json now uses dispatchHourly.
  dispatchTickEveryMinute: "cron.dispatchTick",
  dispatchHourly: "cron.dispatchTick",
  fiveMinWatchdog: "cron.fiveMinuteWatchdog",
  dailySettle0200: "cron.dailySettleAndReconcile",
  dueAndStockAlertDaily9am: "cron.dailyDueAndStockAlert",
  weeklyGovernanceMonday9am: "cron.weeklyGovernance",
};

/**
 * Factory creating the CloudBase `exports.main` handler without hardcoding any `envId` or `appid`.
 * Server-verified `wxCtx.APPID` and `wxCtx.UNIONID` always override untrusted client fields.
 * Auto-wires the real Kuaidi100 HTTP LogisticsPort when `WXTZ_KD100_*` env vars are configured.
 */
export function createCloudMainHandler(deps: {
  wxCloud: CloudBaseSdkLike;
  ports?: ExternalPorts;
  adminJwtSecret?: string;
  bankCryptoSecret?: string;
  webhookSecrets?: WebhookSecretsConfig;
  wxpayMchId?: string;
  appByAppId?: Record<string, MiniProgramApp>;
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
}): CloudMainHandler {
  const env = deps.env ?? process.env;
  deps.wxCloud.init({ env: deps.wxCloud.DYNAMIC_CURRENT_ENV });
  const db = new WxCloudDbAdapter(deps.wxCloud.database({ env: deps.wxCloud.DYNAMIC_CURRENT_ENV }));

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
    const defaults = createMockExternalPorts();
    if (kdConfig) {
      defaults.logistics = createKuaidi100LogisticsPort(kdConfig, { fetchImpl: deps.fetchImpl });
    }
    if (wxpayConfig) {
      defaults.payment = createWxPayV3PaymentPort(wxpayConfig, { fetchImpl: deps.fetchImpl });
    }
    if (wxOpenConfig) {
      const wxPorts = createWeChatOpenApiPorts(wxOpenConfig, {
        fetchImpl: deps.fetchImpl,
        smsFallback: defaults.notify.sendUrgentSms,
      });
      defaults.identity = wxPorts.identity;
      defaults.contentSec = wxPorts.contentSec;
      defaults.notify = wxPorts.notify;
    }
    ports = defaults;
  }

  const main = async function main(
    event: CloudBaseEvent | CloudBaseHttpEvent,
  ): Promise<ApiResponse | CloudBaseHttpResponse> {
    const wxCtx = deps.wxCloud.getWXContext() ?? {};
    const adminJwtSecret = deps.adminJwtSecret ?? env.WXTZ_ADMIN_JWT_SECRET ?? "";
    const bankCryptoSecret = deps.bankCryptoSecret ?? env.WXTZ_BANK_CRYPTO_KEY;
    const wxpayMchId = deps.wxpayMchId ?? wxpayConfig?.mchId ?? env.WXTZ_WXPAY_MCH_ID;
    const kdSalt = kdConfig?.webhookSalt ?? env.WXTZ_KD100_SALT;
    const wxpayPlatformPubPem = normalizePemEnv(env.WXTZ_WXPAY_PLATFORM_PUB_PEM);
    const wxpayApiV3Key = env.WXTZ_WXPAY_API_V3_KEY?.trim() || undefined;
    const webhookSecrets: WebhookSecretsConfig | undefined =
      deps.webhookSecrets ??
      (wxpayPlatformPubPem || wxpayApiV3Key || kdSalt
        ? {
            wxpayPlatformPublicKeyPem: wxpayPlatformPubPem || undefined,
            wxpayApiV3Key,
            kuaidi100Salt: kdSalt,
          }
        : undefined);

    // Handle raw CloudBase HTTP trigger callbacks (e.g., Kuaidi100 form-urlencoded POST /webhook/kuaidi100)
    const maybeHttp = event as Partial<CloudBaseHttpEvent>;
    const maybeRpc = event as Partial<CloudBaseEvent>;
    if (
      !wxCtx.OPENID &&
      typeof maybeHttp?.httpMethod === "string" &&
      typeof maybeHttp?.path === "string" &&
      !maybeRpc?.action
    ) {
      const cleanPath = maybeHttp.path.split("?")[0]!.replace(/\/+$/, "");
      if (
        maybeHttp.httpMethod.toUpperCase() === "POST" &&
        (cleanPath === "/webhook/kuaidi100" || cleanPath.endsWith("/webhook/kuaidi100"))
      ) {
        const rawBody = maybeHttp.isBase64Encoded
          ? Buffer.from(maybeHttp.body ?? "", "base64").toString("utf8")
          : String(maybeHttp.body ?? "");
        const form = parseKuaidi100FormBody(rawBody);
        const paramRaw = form.paramRaw || maybeHttp.queryStringParameters?.param || "";
        const sign = form.sign || maybeHttp.queryStringParameters?.sign || "";

        const apiRes = await dispatchCloudAction(
          {
            db,
            ports,
            invocationSource: "http_gateway",
            adminJwtSecret,
            webhookSecrets,
            wxpayMchId,
          },
          "webhook.kuaidi100",
          { paramRaw, sign },
        );

        if (apiRes.ok) {
          return {
            isBase64Encoded: false,
            statusCode: 200,
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify(formatKuaidi100Ack(true, "成功", "200")),
          };
        }

        const statusCode =
          apiRes.code === ERROR_CODES.FORBIDDEN
            ? 403
            : apiRes.code === ERROR_CODES.VALIDATION_ERROR
              ? 400
              : apiRes.code === ERROR_CODES.NOT_FOUND
                ? 404
                : 500;
        return {
          isBase64Encoded: false,
          statusCode,
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(formatKuaidi100Ack(false, apiRes.message, String(statusCode))),
        };
      }

      if (
        maybeHttp.httpMethod.toUpperCase() === "POST" &&
        (cleanPath === "/webhook/wxpay" || cleanPath.endsWith("/webhook/wxpay"))
      ) {
        const rawBody = maybeHttp.isBase64Encoded
          ? Buffer.from(maybeHttp.body ?? "", "base64").toString("utf8")
          : String(maybeHttp.body ?? "");

        const apiRes = await dispatchCloudAction(
          {
            db,
            ports,
            invocationSource: "http_gateway",
            adminJwtSecret,
            webhookSecrets,
            wxpayMchId,
          },
          "webhook.wxpay",
          { headers: maybeHttp.headers ?? {}, rawBody },
        );

        if (apiRes.ok) {
          return {
            isBase64Encoded: false,
            statusCode: 200,
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify(formatWxPayV3Ack(true)),
          };
        }

        const statusCode =
          apiRes.code === ERROR_CODES.FORBIDDEN
            ? 403
            : apiRes.code === ERROR_CODES.VALIDATION_ERROR
              ? 400
              : apiRes.code === ERROR_CODES.NOT_FOUND
                ? 404
                : 500;
        return {
          isBase64Encoded: false,
          statusCode,
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(formatWxPayV3Ack(false, apiRes.message)),
        };
      }

      return {
        isBase64Encoded: false,
        statusCode: 404,
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          ok: false,
          code: ERROR_CODES.NOT_FOUND,
          message: `Unsupported HTTP route ${maybeHttp.httpMethod} ${maybeHttp.path}`,
        }),
      };
    }

    const isRealTimer = !wxCtx.OPENID && maybeRpc?.Type === "Timer" && Boolean(maybeRpc.TriggerName);

    const resolvedAction = isRealTimer
      ? (TIMER_TRIGGER_TO_ACTION[maybeRpc.TriggerName!] ?? `cron.${maybeRpc.TriggerName}`)
      : String(maybeRpc?.action ?? "");

    // Server-verified APPID strictly takes precedence over client-supplied `event.app`
    const resolvedApp: MiniProgramApp | undefined = wxCtx.APPID
      ? resolvedAppByAppId[wxCtx.APPID]
      : maybeRpc?.app;

    const invocationSource = isRealTimer
      ? "timer"
      : wxCtx.OPENID
        ? "mp_client"
        : "http_gateway";

    return dispatchCloudAction(
      {
        db,
        ports,
        app: resolvedApp,
        openid: wxCtx.OPENID,
        unionid: wxCtx.UNIONID,
        invocationSource,
        adminJwtSecret,
        bankCryptoSecret,
        adminToken: maybeRpc?.adminToken,
        webhookSecrets,
        wxpayMchId,
      },
      resolvedAction,
      (maybeRpc?.payload as Record<string, any>) ?? {},
    );
  };

  return main as CloudMainHandler;
}
