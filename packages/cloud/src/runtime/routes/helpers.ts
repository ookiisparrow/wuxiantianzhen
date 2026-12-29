import { AppError, ERROR_CODES, asAddressId } from "@wxtz/shared";
import type { CloudTicketSubmitInput, TicketDoc, WeaverSafeTicketView } from "@wxtz/shared";
import { getTypedConfig } from "../../kit/config.ts";
import type { KnownSystemConfigMap } from "../../kit/config.ts";
import type { DbAdapter } from "../../kit/db.ts";
import { optionalBoolean, optionalBoundedInt, optionalString, optionalStringArray, requireString } from "../../kit/parse.ts";
import { listTickets, submitTicket } from "../../services/governance.ts";
import type { MediaTempUrlOptions } from "../../ports/index.ts";
import { isRawCloudMediaUri, mapObjects, pick, pickStrArr, sanitizeMediaUrl } from "../projection.ts";
import { requireMiniProgramUser } from "./guards.ts";
import type { CloudRequestContext, RouteContext } from "./types.ts";

export const MAX_UGC_IMAGES_PER_REQUEST = 9;
export const SAFE_ADDRESS_SPEC = "_id ownerUserId type contactName contactPhone province city district detail isDefault createdAt updatedAt";
export const projectSafeTicket = (t: TicketDoc): WeaverSafeTicketView => ({ ...pick(t, "_id type relatedId content voiceFileId status reply createdAt updatedAt"), photoFileIds: pickStrArr(t.photoFileIds) });
const TRACKING_NO_RE = /^[A-Za-z0-9_-]{6,40}$/;
const UNSAFE_MEDIA_CHAR_RE = /[\s\x00-\x1f\x7f]/;
const CLOUD_FILE_ID_RE = /^cloud:\/\/[A-Za-z0-9._-]+(?:\/[^\s?#]+)*$/;
type Ctx = CloudRequestContext;
type RC = RouteContext;
type Db = DbAdapter;
type P = Record<string, unknown>;
type TK = TicketDoc["type"];
const vErr = (msg: string) => new AppError(ERROR_CODES.VALIDATION_ERROR, msg);
const reqS = (d: P, k: string, max = 64) => requireString(d[k], k, max);
export function validateTrackingNo(raw: string, field = "trackingNo") {
  const clean = raw.trim();
  if (!TRACKING_NO_RE.test(clean)) throw vErr(`参数 ${field} 须为 6–40 位字母、数字、短横线或下划线`);
  return clean;
}
export function validateUserMediaId(raw: string, field = "fileId") {
  const clean = raw.trim();
  if (!clean || clean.length > 512) throw vErr(`参数 ${field} 长度须在 1–512 字符之间`);
  if (UNSAFE_MEDIA_CHAR_RE.test(clean) || clean.includes("..")) throw vErr(`参数 ${field} 包含非法字符或路径片段`);
  if (isRawCloudMediaUri(clean)) {
    if (!CLOUD_FILE_ID_RE.test(clean) || clean.includes("@")) throw vErr(`参数 ${field} 的云存储文件标识格式非法`);
    return clean;
  }
  if (clean.includes("://") || clean.startsWith("//") || clean.includes(":")) throw vErr(`参数 ${field} 仅允许使用云存储文件标识（cloud://）`);
  if (process.env.NODE_ENV === "production") throw vErr(`生产环境参数 ${field} 必须为云存储文件标识（cloud://）`);
  return clean;
}
const cleanMediaIds = (ids: readonly string[] | undefined) => pickStrArr(ids).flatMap((v) => { const c = sanitizeMediaUrl(v); return c ? [c] : []; });
export async function resolveMediaUrlBatch(ctx: Ctx, fileIds: readonly string[], opts?: MediaTempUrlOptions): Promise<Record<string, string>> {
  const uniqueIds = [...new Set(cleanMediaIds(fileIds))];
  if (uniqueIds.length === 0) return {};
  if (ctx.resolveMediaUrls) return ctx.resolveMediaUrls(uniqueIds, opts);
  if (ctx.resolveMediaUrl) return Object.fromEntries(await Promise.all(uniqueIds.map(async (fid) => [fid, isRawCloudMediaUri(fid) ? await ctx.resolveMediaUrl!(fid, opts) : fid] as const)));
  return Object.fromEntries(uniqueIds.map((fid) => [fid, fid]));
}
export async function submitImageChecksBatch(ctx: Ctx, fileIds: readonly string[], scene: 1 | 2 | 3 | 4 = 2, maxCount = MAX_UGC_IMAGES_PER_REQUEST, mediaType: 1 | 2 = 2) {
  if (fileIds.length === 0) return;
  if (fileIds.length > maxCount) throw vErr(`单次最多上传 ${maxCount} 张图片`);
  const validated = fileIds.map((fid, idx) => validateUserMediaId(fid, `media[${idx}]`)), urlMap = await resolveMediaUrlBatch(ctx, validated);
  await Promise.all(validated.map((fid) => ctx.ports.contentSec.submitImageCheckAsync({ app: ctx.app, openid: ctx.openid ?? "", mediaUrl: urlMap[fid] ?? fid, scene, ...(mediaType === 1 ? { mediaType: 1 as const } : {}) })));
}
type WithReviewPhotos = { photoFileIds: string[]; photoSlots?: { frontOnScaleCard: string; sidePlumpness: string } };
export async function resolveReviewPhotos<T extends WithReviewPhotos>(ctx: Ctx, items: readonly T[]): Promise<T[]> {
  if (items.length === 0) return [];
  const snaps = items.map((it) => {
    const raw = it.photoSlots && typeof it.photoSlots === "object" ? it.photoSlots : undefined;
    const f = raw ? sanitizeMediaUrl(raw.frontOnScaleCard) : undefined, s = raw ? sanitizeMediaUrl(raw.sidePlumpness) : undefined;
    return { it, ids: cleanMediaIds(it.photoFileIds), slots: f && s ? { frontOnScaleCard: f, sidePlumpness: s } : undefined };
  });
  const allIds = [...new Set(snaps.flatMap((x) => [...x.ids, ...(x.slots ? [x.slots.frontOnScaleCard, x.slots.sidePlumpness] : [])]))];
  const hasRes = Boolean(ctx.resolveMediaUrls || ctx.resolveMediaUrl);
  const rawMap = hasRes ? await resolveMediaUrlBatch(ctx, allIds) : {};
  const safeMap: Record<string, unknown> = rawMap && typeof rawMap === "object" ? rawMap : {};
  const urlByFid = new Map<string, string>();
  for (const fid of allIds) {
    const v = hasRes && Object.hasOwn(safeMap, fid) ? safeMap[fid] : undefined;
    const clean = sanitizeMediaUrl(v !== undefined ? v : fid, hasRes);
    if (clean) urlByFid.set(fid, clean);
  }
  return snaps.map(({ it, ids, slots }) => {
    const f = slots ? urlByFid.get(slots.frontOnScaleCard) : undefined, s = slots ? urlByFid.get(slots.sidePlumpness) : undefined;
    const out = { ...it, photoFileIds: ids.flatMap((id) => { const u = urlByFid.get(id); return u ? [u] : []; }) };
    if (f && s) out.photoSlots = { frontOnScaleCard: f, sidePlumpness: s }; else delete out.photoSlots;
    return out;
  });
}
type CfgKey = keyof KnownSystemConfigMap;
type CfgField<K extends CfgKey> = keyof KnownSystemConfigMap[K] & string;
export async function getConfigInt<K extends CfgKey>(db: Db, section: K, field: CfgField<K>, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw: unknown = (await getTypedConfig(db, section))[field];
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= min && raw <= max ? raw : fallback;
}
export async function getConfigString<K extends CfgKey>(db: Db, section: K, field: CfgField<K>, envFallback?: string) {
  const raw: unknown = (await getTypedConfig(db, section))[field];
  return typeof raw === "string" && raw.trim() ? raw.trim() : typeof envFallback === "string" && envFallback.trim() ? envFallback.trim() : undefined;
}
export function parseSaveAddressPayload(d: P, phoneFallback?: string) {
  const rawAddrId = optionalString(d.addressId, "addressId", 80);
  return {
    ...(rawAddrId ? { addressId: asAddressId(rawAddrId) } : {}),
    contactName: reqS(d, "contactName"), contactPhone: phoneFallback ? (optionalString(d.contactPhone, "contactPhone", 32) ?? phoneFallback) : reqS(d, "contactPhone", 32),
    province: reqS(d, "province"), city: reqS(d, "city"), district: reqS(d, "district"), detail: reqS(d, "detail", 256),
    isDefault: phoneFallback ? true : (optionalBoolean(d.isDefault, "isDefault") ?? true),
  };
}
function resolveTicketType(raw: string | undefined, fallback: TK): TK {
  if (raw === undefined) return fallback;
  return raw === "order_issue" || raw === "after_sale" || raw === "yarn_issue" || raw === "pattern_bug" || raw === "other" ? raw : "other";
}
export async function handleTicketSubmit({ ctx, now }: RC, payload: Readonly<CloudTicketSubmitInput>, role: "weaver" | "buyer", defaultType: TK) {
  const u = await requireMiniProgramUser(ctx, role === "weaver" ? "mp-weaver" : "mp-buyer");
  const photoFileIds = optionalStringArray(payload.photoFileIds, "photoFileIds", MAX_UGC_IMAGES_PER_REQUEST), voiceFileId = optionalString(payload.voiceFileId, "voiceFileId");
  const content = requireString(payload.content, "content", 2000), type = resolveTicketType(optionalString(payload.type, "type", 40), defaultType);
  await submitImageChecksBatch(ctx, photoFileIds, 2);
  if (voiceFileId) await submitImageChecksBatch(ctx, [voiceFileId], 2, 1, 1);
  if (!(await ctx.ports.contentSec.checkTextSafe({ app: ctx.app, openid: ctx.openid ?? "", content })).pass) throw vErr("反馈内容包含违规敏感信息");
  return projectSafeTicket(await submitTicket(ctx.db, { userId: u._id, role, type, relatedId: optionalString(payload.relatedId, "relatedId", 80), content, photoFileIds, voiceFileId, nowUtcMs: now }));
}
export async function handleTicketList({ ctx }: RC, payload: Readonly<{ limit?: number }>, role: "weaver" | "buyer") {
  const u = await requireMiniProgramUser(ctx, role === "weaver" ? "mp-weaver" : "mp-buyer");
  return mapObjects(await listTickets(ctx.db, { userId: u._id, role, includeInternalAlerts: false, limit: optionalBoundedInt(payload.limit, "limit", 1, 100) ?? 50 }), projectSafeTicket);
}
