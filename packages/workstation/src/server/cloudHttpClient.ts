import {
  CLOUD_ACTION_META,
  CONTRACT_EPOCH,
  ERROR_CODES,
  isCloudAuthRejection,
  isTrustedWorkstationOrigin,
  type ClientProtocolMeta,
  type CloudActionOutput,
  type CloudCallArgs,
  type CloudCallPayload,
  type SharedCloudActionName,
} from "@wxtz/shared";
import type { WorkstationCloudClient } from "../drivers/egoCdpDriver.ts";
import { redactSensitiveText } from "../ego/riskForensics.ts";
import { errMsg, isRecord } from "../fsUtils.ts";

export interface CloudEndpointCallResult<T = unknown> {
  ok: boolean;
  data?: T;
  code?: string;
  message?: string;
}

const parseCsvEnv = (raw?: string): string[] =>
  String(raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function isAllowedWorkstationOrigin(originHeader?: string, configuredEndpointUrl?: string): boolean {
  if (!originHeader) return true;
  const origin = originHeader.trim();
  if (!origin || origin === "null") return false;
  return isTrustedWorkstationOrigin(origin, {
    extraAllowedOrigins: parseCsvEnv(process.env.WXTZ_WORKSTATION_ALLOWED_ORIGINS),
    allowedExtensionIds: parseCsvEnv(process.env.WXTZ_ALLOWED_EXTENSION_IDS),
    ...(configuredEndpointUrl ? { configuredEndpointUrl } : {}),
  });
}

export function isAllowedCloudEndpointUrl(rawUrl: string): boolean {
  const clean = String(rawUrl ?? "").trim();
  if (!clean || !URL.canParse(clean)) return false;
  const u = new URL(clean);
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname.toLowerCase())) return true;
  for (const allowed of parseCsvEnv(process.env.WXTZ_ALLOWED_CLOUD_ENDPOINTS)) {
    if (clean === allowed || clean.startsWith(`${allowed.replace(/\/+$/, "")}/`)) return true;
    if (URL.canParse(allowed)) {
      if (new URL(allowed).origin.toLowerCase() === u.origin.toLowerCase()) return true;
    } else if (u.hostname.toLowerCase() === allowed.toLowerCase()) {
      return true;
    }
  }
  return isTrustedWorkstationOrigin(u.origin, {
    extraAllowedOrigins: parseCsvEnv(process.env.WXTZ_WORKSTATION_ALLOWED_ORIGINS),
  });
}

export async function callCloudEndpointOnce<T = unknown>(
  endpoint: string,
  token: string,
  action: string,
  payload: unknown,
): Promise<CloudEndpointCallResult<T>> {
  const clientMeta: ClientProtocolMeta = { epoch: CONTRACT_EPOCH, clientApp: "workstation" };
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ action, adminToken: token, clientMeta, payload }),
    signal: AbortSignal.timeout(25_000),
  });
  const rawText = await res.text();
  let parsed: unknown;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    throw new Error(`Cloud HTTP ${res.status}: ${rawText.trim().slice(0, 200) || "non-JSON response"}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Cloud HTTP ${res.status}: ${rawText.trim().slice(0, 200) || "invalid JSON payload"}`);
  }
  if (!res.ok && parsed.ok === undefined) {
    const fallbackCode = res.status === 401 ? "UNAUTHORIZED" : res.status === 403 ? "FORBIDDEN" : `HTTP_${res.status}`;
    return {
      ok: false,
      code: typeof parsed.code === "string" && parsed.code.trim() ? parsed.code.trim() : fallbackCode,
      message: typeof parsed.message === "string" ? parsed.message : `Cloud HTTP ${res.status}`,
    };
  }
  if (typeof parsed.ok !== "boolean") {
    throw new Error(`Cloud HTTP ${res.status}: invalid envelope missing boolean ok`);
  }
  if (!res.ok && parsed.ok) {
    throw new Error(`Cloud HTTP ${res.status}: contradictory ok=true on HTTP error`);
  }
  return {
    ok: parsed.ok,
    ...(Object.hasOwn(parsed, "data") ? { data: parsed.data as T } : {}),
    ...(typeof parsed.code === "string" ? { code: parsed.code } : {}),
    ...(typeof parsed.message === "string" ? { message: parsed.message } : {}),
  };
}

export function extractCloudErrorInfo(err: unknown): { code?: string; message: string } {
  const message = errMsg(err);
  if (err !== null && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string") {
    return { code: (err as { code: string }).code.trim(), message };
  }
  const m = /^\s*\[([A-Z0-9_]+)\]\s*(.*)$/i.exec(message);
  return m ? { code: m[1]!.trim(), message: m[2]!.trim() || message } : { message };
}

export type SharedRefreshResult =
  | { ok: true; token: string; refreshToken: string; deviceId: string }
  | { ok: false; isAuthRejection: boolean; message: string };

export type RunSharedRefreshSessionFn = (params: {
  endpoint: string;
  deviceId: string;
  refreshToken: string;
  invokeRefresh: () => Promise<SharedRefreshResult>;
}) => Promise<SharedRefreshResult>;

export function createSharedRefreshRunner(): RunSharedRefreshSessionFn {
  let inflightRefreshSession: { endpoint: string; promise: Promise<SharedRefreshResult> } | null = null;
  return async (params) => {
    const endpoint = params.endpoint.trim();
    if (inflightRefreshSession && inflightRefreshSession.endpoint === endpoint) {
      return inflightRefreshSession.promise;
    }
    const promise = params.invokeRefresh().finally(() => {
      if (inflightRefreshSession?.promise === promise) inflightRefreshSession = null;
    });
    inflightRefreshSession = { endpoint, promise };
    return promise;
  };
}

function invokeWithPayload<A extends SharedCloudActionName>(
  client: WorkstationCloudClient,
  action: A,
  payload: CloudCallPayload<A>,
): Promise<CloudActionOutput<A>> {
  const fn: (a: A, p: CloudCallPayload<A>) => Promise<CloudActionOutput<A>> = client.invoke;
  return fn.call(client, action, payload);
}

export async function probeSwitchCloud<A extends SharedCloudActionName>(params: {
  endpoint: string;
  token: string;
  action: A;
  payload: CloudCallPayload<A>;
  cloudClientOverride?: WorkstationCloudClient;
}): Promise<{ ok: true; data: CloudActionOutput<A> } | { ok: false; isAuthRejection: boolean; message: string }> {
  if (params.cloudClientOverride) {
    try {
      const data = await invokeWithPayload(params.cloudClientOverride, params.action, params.payload);
      return { ok: true, data };
    } catch (err) {
      const info = extractCloudErrorInfo(err);
      return {
        ok: false,
        isAuthRejection: isCloudAuthRejection(info.code, info.message),
        message: redactSensitiveText(info.message),
      };
    }
  }
  try {
    const json = await callCloudEndpointOnce<CloudActionOutput<A>>(params.endpoint, params.token, params.action, params.payload);
    if (json.ok) return { ok: true, data: json.data as CloudActionOutput<A> };
    const msg = typeof json.message === "string" && json.message.trim() ? json.message.trim() : "云端后台调用失败";
    return {
      ok: false,
      isAuthRejection: isCloudAuthRejection(json.code, msg),
      message: redactSensitiveText(msg),
    };
  } catch (err) {
    return {
      ok: false,
      isAuthRejection: false,
      message: redactSensitiveText(errMsg(err)),
    };
  }
}

type RefreshSingleFlightResult =
  | { kind: "refreshed"; token: string }
  | { kind: "transient_error"; message: string }
  | { kind: "auth_rejected"; message: string }
  | { kind: "skipped" };

export function createHttpCloudClient(opts: {
  getEndpoint: () => string;
  getToken: () => string;
  getDeviceId: () => string;
  getRefreshToken: () => string;
  runSharedRefreshSession: RunSharedRefreshSessionFn;
  onTokenRefreshed: (next: { token: string; refreshToken?: string; deviceId?: string }) => void;
}): WorkstationCloudClient & { waitForIdle(timeoutMs?: number): Promise<void>; isUpgradeRequiredPaused(): boolean } {
  const inflightCalls = new Set<Promise<unknown>>();
  let upgradeRequiredPaused = false;
  let upgradeRequiredWarned = false;
  const markUpgradeRequired = (msg?: string): Error & { code: string; faultCode: string } => {
    upgradeRequiredPaused = true;
    const detail = msg || "云端协议版本已升级，请升级本机工作站守护进程后再恢复写入";
    if (!upgradeRequiredWarned) {
      upgradeRequiredWarned = true;
      console.warn(`[workstation] UPGRADE_REQUIRED — ${detail}；已暂停非紧急写重试。`);
    }
    return Object.assign(new Error(`[${ERROR_CODES.UPGRADE_REQUIRED}] ${detail}`), {
      code: ERROR_CODES.UPGRADE_REQUIRED,
      faultCode: ERROR_CODES.UPGRADE_REQUIRED,
    });
  };
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflightCalls.add(p);
    return p.finally(() => { inflightCalls.delete(p); });
  };

  const refreshSingleFlight = async (endpoint: string, failedToken: string): Promise<RefreshSingleFlightResult> => {
    if (opts.getEndpoint().trim() !== endpoint) return { kind: "skipped" };
    const currentToken = opts.getToken().trim();
    if (currentToken && currentToken !== failedToken) return { kind: "refreshed", token: currentToken };
    const sentDeviceId = opts.getDeviceId().trim();
    const sentRefreshToken = opts.getRefreshToken().trim();
    if (!sentDeviceId || !sentRefreshToken) return { kind: "skipped" };

    const refreshed = await track(
      opts.runSharedRefreshSession({
        endpoint,
        deviceId: sentDeviceId,
        refreshToken: sentRefreshToken,
        invokeRefresh: async () => {
          try {
            const json = await callCloudEndpointOnce<{ token?: string; refreshToken?: string; deviceId?: string }>(
              endpoint, "", "admin.refreshSession", { deviceId: sentDeviceId, refreshToken: sentRefreshToken },
            );
            if (!json.ok) {
              const msg = typeof json.message === "string" && json.message.trim() ? json.message.trim() : "云端免密续期失败";
              return { ok: false, isAuthRejection: isCloudAuthRejection(json.code, msg), message: redactSensitiveText(msg) };
            }
            const nextToken = typeof json.data?.token === "string" ? json.data.token.trim() : "";
            if (!nextToken) {
              return { ok: false, isAuthRejection: true, message: "云端免密续期未返回有效令牌" };
            }
            const nextRefresh =
              typeof json.data?.refreshToken === "string" && json.data.refreshToken.trim()
                ? json.data.refreshToken.trim()
                : sentRefreshToken;
            const nextDevId =
              typeof json.data?.deviceId === "string" && json.data.deviceId.trim()
                ? json.data.deviceId.trim()
                : sentDeviceId;
            return { ok: true, token: nextToken, refreshToken: nextRefresh, deviceId: nextDevId };
          } catch (err) {
            return { ok: false, isAuthRejection: false, message: redactSensitiveText(errMsg(err)) };
          }
        },
      }),
    );

    if (opts.getEndpoint().trim() !== endpoint) return { kind: "skipped" };
    if (!refreshed.ok) {
      return refreshed.isAuthRejection
        ? { kind: "auth_rejected", message: refreshed.message }
        : { kind: "transient_error", message: refreshed.message };
    }
    const curDevId = opts.getDeviceId().trim();
    const curRefresh = opts.getRefreshToken().trim();
    if (curDevId === sentDeviceId && curRefresh === sentRefreshToken) {
      opts.onTokenRefreshed({
        token: refreshed.token,
        ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
        deviceId: refreshed.deviceId,
      });
      return { kind: "refreshed", token: refreshed.token };
    }
    if (curDevId === refreshed.deviceId && curRefresh === refreshed.refreshToken && opts.getToken().trim() === refreshed.token) {
      return { kind: "refreshed", token: refreshed.token };
    }
    const updatedToken = opts.getToken().trim();
    if (updatedToken && updatedToken !== failedToken) return { kind: "refreshed", token: updatedToken };
    return { kind: "skipped" };
  };

  return {
    async invoke<A extends SharedCloudActionName>(
      action: A,
      ...args: CloudCallArgs<A>
    ): Promise<CloudActionOutput<A>> {
      const payload = args[0] ?? {};
      const isReadOnly = Boolean(CLOUD_ACTION_META[action]?.readOnly);
      if (upgradeRequiredPaused && !isReadOnly) {
        throw markUpgradeRequired("云端协议版本已升级，请先升级守护进程再恢复写操作");
      }
      return track((async () => {
        const endpoint = opts.getEndpoint().trim();
        if (!endpoint) throw new Error("工作站尚未绑定云端后台地址");
        const sentToken = opts.getToken().trim();
        let json = await callCloudEndpointOnce<CloudActionOutput<A>>(endpoint, sentToken, action, payload);
        if (!json.ok && json.code === ERROR_CODES.UPGRADE_REQUIRED) {
          throw markUpgradeRequired(json.message);
        }
        if (!json.ok && action !== "admin.refreshSession" && isCloudAuthRejection(json.code, json.message ?? "")) {
          const refreshRes = await refreshSingleFlight(endpoint, sentToken);
          if (refreshRes.kind === "refreshed") {
            json = await callCloudEndpointOnce<CloudActionOutput<A>>(endpoint, refreshRes.token, action, payload);
          } else if (refreshRes.kind === "transient_error") {
            const transientErr = new Error(
              `[CLOUD_REFRESH_TRANSIENT] 云端自动续期临时网络或服务异常，将稍后重试：${refreshRes.message}`,
            ) as Error & { code?: string; faultCode?: "TRANSIENT_OR_UNKNOWN" };
            transientErr.code = "CLOUD_REFRESH_TRANSIENT";
            transientErr.faultCode = "TRANSIENT_OR_UNKNOWN";
            throw transientErr;
          } else if (refreshRes.kind === "auth_rejected") {
            const authErr = new Error(
              `[FORBIDDEN] ${refreshRes.message || "云端免密续期凭证已失效，请重新登录"}`,
            ) as Error & { authScope?: "cloud" };
            authErr.authScope = "cloud";
            throw authErr;
          }
        }
        if (!json.ok) {
          const err = new Error(`[${json.code ?? "CLOUD_ERR"}] ${json.message ?? "云端后台调用失败"}`) as Error & { authScope?: "cloud" };
          if (isCloudAuthRejection(json.code, json.message ?? "")) err.authScope = "cloud";
          throw err;
        }
        return json.data as CloudActionOutput<A>;
      })());
    },
    isUpgradeRequiredPaused(): boolean {
      return upgradeRequiredPaused;
    },
    async waitForIdle(timeoutMs = 5_000): Promise<void> {
      if (inflightCalls.size === 0) return;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...inflightCalls]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(50, timeoutMs));
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}
