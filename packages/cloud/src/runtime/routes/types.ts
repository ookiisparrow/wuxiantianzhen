import type { CloudActionInput, CloudActionOutput, EnvStage, SharedCloudActionName } from "@wxtz/shared";
import type { DbAdapter } from "../../kit/db.ts";
import type { MiniProgramApp } from "../../kit/auth.ts";
import type { ExternalPorts, WxPayWebhookVerifierKey } from "../../ports/index.ts";

export interface WebhookSecretsConfig {
  wxpayPlatformPublicKeyPem?: string; wxpayApiV3Key?: string; wxpayLegacyKeys?: readonly WxPayWebhookVerifierKey[]; kuaidi100Salt?: string;
}
export interface CloudRequestContext {
  db: DbAdapter; ports: ExternalPorts; app?: MiniProgramApp; openid?: string; unionid?: string;
  invocationSource?: "mp_client" | "timer" | "http_gateway" | "internal"; allowPlaintextPhoneLogin?: boolean;
  envStage?: EnvStage; envId?: string;
  adminJwtSecret: string; adminPasscode?: string; bankCryptoSecret?: string; adminToken?: string; reviewerToken?: string;
  webhookSecrets?: WebhookSecretsConfig; wxpayMchId?: string; legalEntityId?: string;
  resolveMediaUrl?: (fileId: string) => Promise<string>; resolveMediaUrls?: (fileIds: readonly string[]) => Promise<Record<string, string>>;
  nowUtcMs?: number;
}
export type ApiResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; code: string; message: string; details?: Record<string, unknown>; requestId?: string };
export interface RouteContext { ctx: CloudRequestContext; now: number; bankCryptoSecret?: string; requestId: string; legalEntityId?: string }
export type RouteHandler = { invoke(rc: RouteContext, payload: Record<string, unknown>): Promise<unknown> }["invoke"];
export type RouteMap = Readonly<Record<string, RouteHandler>>;
export function defineRoutes<
  const T extends {
    readonly [K in keyof T]: K extends SharedCloudActionName
      ? (rc: RouteContext, payload: Readonly<CloudActionInput<K>>) => Promise<CloudActionOutput<K>>
      : never;
  },
>(routes: T): T {
  return routes;
}