import { AsyncLocalStorage } from "node:async_hooks";
import { ALL_COLLECTION_NAMES, resolveEnvStageFromEnv, type EnvStage } from "@wxtz/shared";
import { InMemoryDb } from "./kit/db.ts";
import { createMockExternalPorts } from "./ports/index.ts";
import { pickNonEmptyString } from "./ports/http.ts";
import { dispatchCloudAction, type ApiResponse } from "./runtime/router.ts";
import type { CloudDatabaseLike } from "./runtime/wxCloudAdapter.ts";
import { createCloudMainHandler, type CloudBaseEvent, type CloudBaseHttpEvent, type CloudBaseHttpResponse, type CloudBaseSdkLike, type CloudMainHandler } from "./main.ts";

export interface TcbAppLike {
  database(): CloudDatabaseLike;
  getTempFileURL?(opts: { fileList: string[] }): Promise<{ fileList?: Array<{ fileID?: string; tempFileURL?: string }> }>;
}
export interface TcbSdkLike {
  SYMBOL_CURRENT_ENV?: string | symbol;
  init(opts: { env: string | symbol; accessKey?: string }): TcbAppLike;
  getCloudbaseContext?(context?: unknown): Record<string, unknown> | undefined;
}
export const requestContextStorage = new AsyncLocalStorage<Record<string, unknown> | undefined>();
async function dynamicImportDefault<T>(specifier: string): Promise<T> {
  const mod = (await import(specifier)) as Record<string, unknown>;
  return (mod.default ?? mod) as T;
}
export function createTcbCloudAdapter(
  tcb: TcbSdkLike, getRequestContext: () => Record<string, unknown> | undefined = () => requestContextStorage.getStore(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): CloudBaseSdkLike {
  let app: TcbAppLike | null = null;
  const resolvedEnv: string | symbol = pickNonEmptyString(env.WXTZ_TCB_ENV_ID, env.TCB_ENV, env.SCF_NAMESPACE) ?? tcb.SYMBOL_CURRENT_ENV ?? "";
  return {
    DYNAMIC_CURRENT_ENV: resolvedEnv,
    init(opts) {
      const accessKey = pickNonEmptyString(env.WXTZ_CLOUDBASE_APIKEY, env.CLOUDBASE_APIKEY);
      app = tcb.init({ env: opts?.env || resolvedEnv, ...(accessKey ? { accessKey } : {}) });
    },
    database() { if (!app) throw new Error("CloudBase TCB app not initialized before database()"); return app.database(); },
    getWXContext() {
      let wxCtx: Record<string, unknown> = {};
      if (typeof tcb.getCloudbaseContext === "function") {
        try { const r = tcb.getCloudbaseContext(getRequestContext()); if (r && typeof r === "object") wxCtx = r; } catch {}
      }
      const fromOpenid = pickNonEmptyString(wxCtx.WX_FROM_OPENID, wxCtx.FROM_OPENID);
      const fromAppid = pickNonEmptyString(wxCtx.WX_FROM_APPID, wxCtx.FROM_APPID);
      const fromUnionid = pickNonEmptyString(wxCtx.WX_FROM_UNIONID, wxCtx.FROM_UNIONID);
      return {
        OPENID: pickNonEmptyString(fromOpenid, wxCtx.WX_OPENID, wxCtx.OPENID),
        APPID: pickNonEmptyString(fromAppid, wxCtx.WX_APPID, wxCtx.APPID),
        UNIONID: pickNonEmptyString(fromUnionid, wxCtx.WX_UNIONID, wxCtx.UNIONID),
        ...(fromOpenid ? { FROM_OPENID: fromOpenid } : {}), ...(fromAppid ? { FROM_APPID: fromAppid } : {}),
        ...(fromUnionid ? { FROM_UNIONID: fromUnionid } : {}),
        SOURCE: pickNonEmptyString(wxCtx.WX_SOURCE, wxCtx.SOURCE), TRIGGER_SRC: pickNonEmptyString(wxCtx.TRIGGER_SRC),
      };
    },
    async getTempFileURL(opts) { return app && typeof app.getTempFileURL === "function" ? app.getTempFileURL(opts) : { fileList: [] }; },
  };
}
export async function doctor(env: Readonly<Record<string, string | undefined>> = process.env): Promise<{ ok: boolean; envStage: EnvStage; collections: number; catalogOk: boolean }> {
  const envStage = resolveEnvStageFromEnv(env);
  const probe = await dispatchCloudAction({ db: new InMemoryDb(), ports: createMockExternalPorts(), app: "mp-buyer", openid: "oid_doctor", adminJwtSecret: "wxtz-doctor-ephemeral-secret-2026", envStage }, "buyer.listCatalog", {});
  return { ok: probe.ok === true, envStage, collections: ALL_COLLECTION_NAMES.length, catalogOk: probe.ok };
}
export interface CloudEntryDeps {
  env?: Readonly<Record<string, string | undefined>>; loadTcbSdk?: () => Promise<TcbSdkLike>;
  loadWxSdk?: () => Promise<CloudBaseSdkLike>; doctorImpl?: typeof doctor;
}
function parseScfEnvObj(reqCtx: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!reqCtx || typeof reqCtx !== "object") return undefined;
  if (typeof reqCtx.environment === "string" && reqCtx.environment.trim().startsWith("{")) {
    try { const parsed = JSON.parse(reqCtx.environment); if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>; } catch {}
  }
  return undefined;
}
function extractScfTimerContext(reqCtx: Record<string, unknown> | undefined): { source?: string; triggerSrc?: string } {
  if (!reqCtx || typeof reqCtx !== "object") return {};
  const envObj = parseScfEnvObj(reqCtx);
  const source = pickNonEmptyString(
    reqCtx.WX_SOURCE as string | undefined, reqCtx.SOURCE as string | undefined, reqCtx.TCB_SOURCE as string | undefined,
    envObj?.WX_SOURCE as string | undefined, envObj?.SOURCE as string | undefined, envObj?.TCB_SOURCE as string | undefined,
  );
  const triggerSrc = pickNonEmptyString(
    reqCtx.TRIGGER_SRC as string | undefined, reqCtx.SCF_TRIGGER_TYPE as string | undefined,
    envObj?.TRIGGER_SRC as string | undefined, envObj?.SCF_TRIGGER_TYPE as string | undefined,
  );
  return { ...(source ? { source } : {}), ...(triggerSrc ? { triggerSrc } : {}) };
}
function wrapWxSdkWithScfContext(wxSdk: CloudBaseSdkLike, getRequestContext: () => Record<string, unknown> | undefined): CloudBaseSdkLike {
  return {
    DYNAMIC_CURRENT_ENV: wxSdk.DYNAMIC_CURRENT_ENV,
    init: (opts) => wxSdk.init(opts),
    database: (opts) => wxSdk.database(opts),
    ...(wxSdk.getTempFileURL ? { getTempFileURL: (opts) => wxSdk.getTempFileURL!(opts) } : {}),
    getWXContext() {
      const reqCtx = getRequestContext(), envObj = parseScfEnvObj(reqCtx);
      const base = wxSdk.getWXContext() ?? {};
      const scf = extractScfTimerContext(reqCtx);
      const triggerSrc = pickNonEmptyString(scf.triggerSrc, base.TRIGGER_SRC);
      const source = pickNonEmptyString(scf.source, base.SOURCE);
      if (envObj) {
        const curOpenid = pickNonEmptyString(envObj.WX_OPENID as string | undefined, envObj.OPENID as string | undefined);
        const curFromOpenid = pickNonEmptyString(envObj.WX_FROM_OPENID as string | undefined, envObj.FROM_OPENID as string | undefined);
        const curAppid = pickNonEmptyString(envObj.WX_APPID as string | undefined, envObj.APPID as string | undefined);
        const curFromAppid = pickNonEmptyString(envObj.WX_FROM_APPID as string | undefined, envObj.FROM_APPID as string | undefined);
        const curUnionid = pickNonEmptyString(envObj.WX_UNIONID as string | undefined, envObj.UNIONID as string | undefined);
        const curFromUnionid = pickNonEmptyString(envObj.WX_FROM_UNIONID as string | undefined, envObj.FROM_UNIONID as string | undefined);
        if (!curOpenid && !curFromOpenid && !curAppid && !curFromAppid) {
          return { ...(source ? { SOURCE: source } : {}), ...(triggerSrc ? { TRIGGER_SRC: triggerSrc } : {}) };
        }
        return {
          ...base,
          OPENID: curOpenid, FROM_OPENID: curFromOpenid, WX_OPENID: curOpenid, WX_FROM_OPENID: curFromOpenid,
          APPID: curAppid, FROM_APPID: curFromAppid, WX_APPID: curAppid, WX_FROM_APPID: curFromAppid,
          UNIONID: curUnionid, FROM_UNIONID: curFromUnionid, WX_UNIONID: curUnionid, WX_FROM_UNIONID: curFromUnionid,
          ...(source ? { SOURCE: source } : {}), ...(triggerSrc ? { TRIGGER_SRC: triggerSrc } : {}),
        };
      }
      return { ...base, ...(source ? { SOURCE: source } : {}), ...(triggerSrc ? { TRIGGER_SRC: triggerSrc } : {}) };
    },
  };
}
export function createCloudEntryMain(deps?: CloudEntryDeps): (event?: CloudBaseEvent | CloudBaseHttpEvent | Record<string, unknown>, context?: Record<string, unknown>) => Promise<ApiResponse | CloudBaseHttpResponse> {
  const env = deps?.env ?? process.env, runDoctor = deps?.doctorImpl ?? doctor;
  const envStage = resolveEnvStageFromEnv(env);
  const loadTcbSdk = deps?.loadTcbSdk ?? (() => dynamicImportDefault<TcbSdkLike>("@cloudbase/node-sdk"));
  const loadWxSdk = deps?.loadWxSdk ?? (() => dynamicImportDefault<CloudBaseSdkLike>("wx-server-sdk"));
  let cachedHandlerPromise: Promise<CloudMainHandler> | null = null;
  const getOrInitHandler = () => (cachedHandlerPromise ??= (async () =>
    String(env.WXTZ_CLOUD_SDK || "").trim().toLowerCase() === "tcb"
      ? createCloudMainHandler({ wxCloud: createTcbCloudAdapter(await loadTcbSdk(), () => requestContextStorage.getStore(), env), sdkFlavor: "tcb", env })
      : createCloudMainHandler({ wxCloud: wrapWxSdkWithScfContext(await loadWxSdk(), () => requestContextStorage.getStore()), sdkFlavor: "wx", env })
  )().catch((err: unknown) => { cachedHandlerPromise = null; throw err; }));
  return async function main(event: CloudBaseEvent | CloudBaseHttpEvent | Record<string, unknown> = {}, context: Record<string, unknown> = {}) {
    if (envStage !== "prod" && event && typeof event === "object" && (event as Record<string, unknown>).action === "__doctor") return { ok: true, data: await runDoctor(env) };
    return requestContextStorage.run(context, async () => (await getOrInitHandler())(event as CloudBaseEvent));
  };
}
export const main = createCloudEntryMain();