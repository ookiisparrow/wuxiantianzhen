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
  loadWxPayV3LegacyMerchantsFromEnv,
  normalizePemEnv,
  parseKuaidi100FormBody,
  type ExternalPorts,
  type WxPayWebhookVerifierKey,
} from "./ports/index.ts";
import { dispatchCloudAction, type ApiResponse, type WebhookSecretsConfig } from "./runtime/router.ts";
import { WxCloudDbAdapter, type CloudDatabaseLike, type CloudSdkFlavor } from "./runtime/wxCloudAdapter.ts";
import type { MiniProgramApp } from "./kit/auth.ts";

export interface CloudBaseEvent {
  httpMethod?: never;
  action?: string;
  payload?: Record<string, unknown>;
  app?: MiniProgramApp;
  adminToken?: string;
  reviewerToken?: string;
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
  database(opts?: { env?: string | symbol }): CloudDatabaseLike;
  getWXContext(): { OPENID?: string; UNIONID?: string; APPID?: string };
  getTempFileURL?(opts: { fileList: string[] }): Promise<{
    fileList?: Array<{ fileID?: string; tempFileURL?: string }>;
  }>;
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
  deps.wxCloud.init({ env: deps.wxCloud.DYNAMIC_CURRENT_ENV });
  const db = new WxCloudDbAdapter(
    deps.wxCloud.database({ env: deps.wxCloud.DYNAMIC_CURRENT_ENV }),
    false,
    deps.sdkFlavor ?? "wx",
  );

  const resolveMediaUrl = deps.wxCloud.getTempFileURL
    ? async (fileId: string): Promise<string> => {
        if (!fileId.startsWith("cloud://")) return fileId;
        const res = await deps.wxCloud.getTempFileURL!({ fileList: [fileId] });
        const url = res?.fileList?.[0]?.tempFileURL?.trim();
        return url || fileId;
      }
    : undefined;

  const resolveMediaUrls = deps.wxCloud.getTempFileURL
    ? async (fileIds: readonly string[]): Promise<Record<string, string>> => {
        const out: Record<string, string> = {};
        const cloudIds: string[] = [];
        const seen = new Set<string>();
        for (const fid of fileIds) {
          if (!fid || seen.has(fid)) continue;
          seen.add(fid);
          if (fid.startsWith("cloud://")) cloudIds.push(fid);
          else out[fid] = fid;
        }
        // CloudBase `getTempFileURL` supports up to 50 fileIds per batch call
        for (let i = 0; i < cloudIds.length; i += 50) {
          const chunk = cloudIds.slice(i, i + 50);
          const res = await deps.wxCloud.getTempFileURL!({ fileList: chunk });
          for (const item of res?.fileList ?? []) {
            if (item?.fileID) {
              out[item.fileID] = item.tempFileURL?.trim() || item.fileID;
            }
          }
          for (const fid of chunk) {
            if (!out[fid]) out[fid] = fid;
          }
        }
        return out;
      }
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
      defaults.shipping = wxPorts.shipping;
    }
    ports = defaults;
  }

  // Pre-compute static webhook & env secrets once (memoized by raw env signature so zero per-request JSON/PEM reparsing)
  let cachedWebhookEnvSig: string | undefined;
  let cachedWebhookSecrets: WebhookSecretsConfig | undefined = deps.webhookSecrets;

  function resolveWebhookSecrets(): WebhookSecretsConfig | undefined {
    if (deps.webhookSecrets !== undefined) return deps.webhookSecrets;
    const rawPub = env.WXTZ_WXPAY_PLATFORM_PUB_PEM ?? "";
    const rawV3 = env.WXTZ_WXPAY_API_V3_KEY ?? "";
    const rawLegacy = env.WXTZ_WXPAY_LEGACY_MCHS_JSON ?? "";
    const rawKdSalt = kdConfig?.webhookSalt ?? env.WXTZ_KD100_SALT ?? "";
    const sig = `${rawPub}\0${rawV3}\0${rawLegacy}\0${rawKdSalt}`;
    if (sig === cachedWebhookEnvSig) {
      return cachedWebhookSecrets;
    }
    const wxpayPlatformPubPem = normalizePemEnv(rawPub);
    const wxpayApiV3Key = rawV3.trim() || undefined;
    const kdSalt = rawKdSalt.trim() || undefined;
    const legacyMerchantsForWebhook =
      wxpayConfig?.legacyMerchants ?? (deps.ports ? [] : loadWxPayV3LegacyMerchantsFromEnv(env));
    const wxpayLegacyKeys: WxPayWebhookVerifierKey[] = legacyMerchantsForWebhook
      .filter((m) => m.platformPublicKeyPem && m.apiV3Key)
      .map((m) => ({
        mchId: m.mchId,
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

  // Eagerly validate & warm webhook secrets at handler construction (fails fast on malformed legacy JSON)
  resolveWebhookSecrets();

  const main = async function main(
    event: CloudBaseEvent | CloudBaseHttpEvent,
  ): Promise<ApiResponse | CloudBaseHttpResponse> {
    const wxCtx = deps.wxCloud.getWXContext() ?? {};
    const adminJwtSecret = deps.adminJwtSecret ?? env.WXTZ_ADMIN_JWT_SECRET ?? "";
    const adminPasscode = deps.adminPasscode ?? env.WXTZ_ADMIN_PASSCODE;
    const bankCryptoSecret = deps.bankCryptoSecret ?? env.WXTZ_BANK_CRYPTO_KEY;
    const wxpayMchId = deps.wxpayMchId ?? wxpayConfig?.mchId ?? env.WXTZ_WXPAY_MCH_ID;
    const legalEntityId = env.WXTZ_LEGAL_ENTITY_ID?.trim() || undefined;
    const webhookSecrets = resolveWebhookSecrets();

    // Handle CloudBase HTTP Gateway callbacks & Admin JSON RPC (`/wxtz-api`, `/webhook/*`, `/health`)
    const maybeHttp = event as Partial<CloudBaseHttpEvent>;
    const maybeRpc = event as Partial<CloudBaseEvent>;
    if (
      !wxCtx.OPENID &&
      typeof maybeHttp?.httpMethod === "string" &&
      typeof maybeHttp?.path === "string" &&
      !maybeRpc?.action
    ) {
      const method = maybeHttp.httpMethod.toUpperCase();
      const cleanPath = maybeHttp.path.split("?")[0]!.replace(/\/+$/, "");

      if (method === "OPTIONS") {
        // Leave Access-Control-Allow-Origin to CloudBase HTTP Gateway to avoid duplicate '<origin>,*' headers.
        return {
          isBase64Encoded: false,
          statusCode: 204,
          headers: {},
          body: "",
        };
      }

      if (
        method === "GET" &&
        (cleanPath === "" || cleanPath === "/health" || cleanPath === "/wxtz-api" || cleanPath === "/wxtz-api/health")
      ) {
        return {
          isBase64Encoded: false,
          statusCode: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ ok: true, service: "wxtz-api" }),
        };
      }

      if (
        method === "POST" &&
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
            adminPasscode,
            bankCryptoSecret,
            webhookSecrets,
            wxpayMchId,
            legalEntityId,
            resolveMediaUrl,
            resolveMediaUrls,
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
        method === "POST" &&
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
            adminPasscode,
            bankCryptoSecret,
            webhookSecrets,
            wxpayMchId,
            legalEntityId,
            resolveMediaUrl,
            resolveMediaUrls,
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

      if (method === "POST" && (cleanPath === "" || cleanPath === "/wxtz-api" || cleanPath.endsWith("/wxtz-api"))) {
        const rawBody = maybeHttp.isBase64Encoded
          ? Buffer.from(maybeHttp.body ?? "", "base64").toString("utf8")
          : String(maybeHttp.body ?? "");
        let parsedBody: Record<string, unknown>;
        try {
          const v = rawBody.trim() ? JSON.parse(rawBody) : {};
          if (!v || typeof v !== "object" || Array.isArray(v)) {
            throw new Error("Body must be a JSON object");
          }
          parsedBody = v as Record<string, unknown>;
        } catch {
          return {
            isBase64Encoded: false,
            statusCode: 400,
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({
              ok: false,
              code: ERROR_CODES.VALIDATION_ERROR,
              message: "请求体必须是合法 JSON 对象",
            }),
          };
        }

        const action = typeof parsedBody.action === "string" ? parsedBody.action : "";
        const adminToken =
          typeof parsedBody.adminToken === "string" && parsedBody.adminToken.trim()
            ? parsedBody.adminToken.trim()
            : readBearerToken(maybeHttp.headers);
        const reviewerToken =
          typeof parsedBody.reviewerToken === "string" && parsedBody.reviewerToken.trim()
            ? parsedBody.reviewerToken.trim()
            : undefined;
        const payload =
          parsedBody.payload && typeof parsedBody.payload === "object" && !Array.isArray(parsedBody.payload)
            ? (parsedBody.payload as Record<string, unknown>)
            : {};

        const apiRes = await dispatchCloudAction(
          {
            db,
            ports,
            invocationSource: "http_gateway",
            adminJwtSecret,
            adminPasscode,
            bankCryptoSecret,
            adminToken,
            reviewerToken,
            webhookSecrets,
            wxpayMchId,
            legalEntityId,
            resolveMediaUrl,
            resolveMediaUrls,
          },
          action,
          payload,
        );

        return {
          isBase64Encoded: false,
          statusCode: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(apiRes),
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

    // Handle CloudBase function_v2 HTTP Gateway unwrapped form-urlencoded Kuaidi100 webhook
    // (Gateway parses `param=...&sign=...` directly onto top-level `event` without `httpMethod`/`path`).
    const rawRec = event as Record<string, unknown>;
    if (
      !wxCtx.OPENID &&
      !isRealTimer &&
      !maybeRpc?.action &&
      typeof rawRec.param === "string" &&
      typeof rawRec.sign === "string"
    ) {
      const apiRes = await dispatchCloudAction(
        {
          db,
          ports,
          invocationSource: "http_gateway",
          adminJwtSecret,
          adminPasscode,
          bankCryptoSecret,
          webhookSecrets,
          wxpayMchId,
          legalEntityId,
          resolveMediaUrl,
          resolveMediaUrls,
        },
        "webhook.kuaidi100",
        { paramRaw: rawRec.param, sign: rawRec.sign },
      );
      if (apiRes.ok) {
        return formatKuaidi100Ack(true, "成功", "200") as unknown as ApiResponse;
      }
      const code =
        apiRes.code === ERROR_CODES.FORBIDDEN
          ? "403"
          : apiRes.code === ERROR_CODES.VALIDATION_ERROR
            ? "400"
            : apiRes.code === ERROR_CODES.NOT_FOUND
              ? "404"
              : "500";
      return formatKuaidi100Ack(false, apiRes.message, code) as unknown as ApiResponse;
    }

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
        adminPasscode,
        bankCryptoSecret,
        adminToken: maybeRpc?.adminToken,
        reviewerToken: maybeRpc?.reviewerToken,
        webhookSecrets,
        wxpayMchId,
        legalEntityId,
        resolveMediaUrl,
        resolveMediaUrls,
      },
      resolvedAction,
      (maybeRpc?.payload as Record<string, any>) ?? {},
    );
  };

  return main as CloudMainHandler;
}
