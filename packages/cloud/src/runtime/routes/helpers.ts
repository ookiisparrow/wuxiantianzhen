import { AppError, ERROR_CODES, asAddressId, asFen } from "@wxtz/shared";
import type { AddressDoc, AddressId, CloudTicketSubmitInput, Fen, TicketDoc, UserDoc, UserId, YarnCatalogDoc } from "@wxtz/shared";
import { saveUserAddressNormalized } from "../../kit/address.ts";
import type { SaveUserAddressResult } from "../../kit/address.ts";
import { getTypedConfig } from "../../kit/config.ts";
import type { KnownSystemConfigMap } from "../../kit/config.ts";
import { sanitizeUserForClient } from "../../kit/crypto.ts";
import type { ClientSafeUserDoc } from "../../kit/crypto.ts";
import type { DbAdapter } from "../../kit/db.ts";
import { optionalBoolean, optionalBoundedInt, optionalString, optionalStringArray, requireString } from "../../kit/parse.ts";
import { listTickets, submitTicket } from "../../services/governance.ts";
import type { MediaTempUrlOptions } from "../../ports/index.ts";
import { requireMiniProgramUser } from "./guards.ts";
import type { CloudRequestContext, RouteContext } from "./types.ts";

export const DEFAULT_SELF_SHIP_REIMB_FEN: Fen = asFen(500);
export const DEFAULT_YARN_SHIP_FEE_FEN: Fen = asFen(250);
export const DEFAULT_SKEIN_REDEEM_UNIT_FEN: Fen = asFen(510);
export const MAX_UGC_IMAGES_PER_REQUEST = 9;
const TRACKING_NO_RE = /^[A-Za-z0-9_-]{6,40}$/;
const UNSAFE_MEDIA_CHAR_RE = /[\s\x00-\x1f\x7f]/;
const CLOUD_FILE_ID_RE = /^cloud:\/\/[A-Za-z0-9._-]+(?:\/[^\s?#]+)*$/;
type Ctx = CloudRequestContext;
type RC = RouteContext;
type Db = DbAdapter;
type P = Record<string, unknown>;
type TK = TicketDoc["type"];
export function validateTrackingNo(raw: string, field = "trackingNo") {
  const clean = raw.trim();
  if (!TRACKING_NO_RE.test(clean)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 须为 6–40 位字母、数字、短横线或下划线`);
  return clean;
}
export function validateUserMediaId(raw: string, field = "fileId") {
  const clean = raw.trim();
  if (!clean || clean.length > 512) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 长度须在 1–512 字符之间`);
  if (UNSAFE_MEDIA_CHAR_RE.test(clean) || clean.includes("..")) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 包含非法字符或路径片段`);
  if (clean.toLowerCase().startsWith("cloud://")) {
    if (!CLOUD_FILE_ID_RE.test(clean) || clean.includes("@")) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 的云存储文件标识格式非法`);
    return clean;
  }
  if (clean.includes("://") || clean.startsWith("//") || clean.includes(":")) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 仅允许使用云存储文件标识（cloud://）`);
  if (process.env.NODE_ENV === "production") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `生产环境参数 ${field} 必须为云存储文件标识（cloud://）`);
  return clean;
}
export async function resolveMediaUrlBatch(ctx: Ctx, fileIds: readonly string[], opts?: MediaTempUrlOptions): Promise<Record<string, string>> {
  const uniqueIds = [...new Set(fileIds.filter(Boolean))];
  if (uniqueIds.length === 0) return {};
  if (ctx.resolveMediaUrls) return ctx.resolveMediaUrls(uniqueIds, opts);
  if (ctx.resolveMediaUrl) return Object.fromEntries(await Promise.all(uniqueIds.map(async (fid) => [fid, fid.startsWith("cloud://") ? await ctx.resolveMediaUrl!(fid, opts) : fid] as const)));
  return Object.fromEntries(uniqueIds.map((fid) => [fid, fid]));
}
export async function submitImageChecksBatch(ctx: Ctx, fileIds: readonly string[], scene: 1 | 2 | 3 | 4 = 2, maxCount = MAX_UGC_IMAGES_PER_REQUEST, mediaType: 1 | 2 = 2) {
  if (fileIds.length === 0) return;
  if (fileIds.length > maxCount) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `单次最多上传 ${maxCount} 张图片`);
  const validated = fileIds.map((fid, idx) => validateUserMediaId(fid, `media[${idx}]`)), urlMap = await resolveMediaUrlBatch(ctx, validated);
  await Promise.all(validated.map((fid) => ctx.ports.contentSec.submitImageCheckAsync({ app: ctx.app, openid: ctx.openid ?? "", mediaUrl: urlMap[fid] ?? fid, scene, ...(mediaType === 1 ? { mediaType: 1 as const } : {}) })));
}
type WithReviewPhotos = { photoFileIds: string[]; photoSlots?: { frontOnScaleCard: string; sidePlumpness: string } };
export async function resolveReviewPhotos<T extends WithReviewPhotos>(ctx: Ctx, items: readonly T[]): Promise<T[]> {
  if (items.length === 0 || (!ctx.resolveMediaUrls && !ctx.resolveMediaUrl)) return [...items];
  const urlMap = await resolveMediaUrlBatch(ctx, items.flatMap((it) => [...it.photoFileIds, ...(it.photoSlots ? [it.photoSlots.frontOnScaleCard, it.photoSlots.sidePlumpness] : [])]));
  const mapUrl = (fid: string) => urlMap[fid] ?? fid;
  return items.map((it) => ({ ...it, photoFileIds: it.photoFileIds.map(mapUrl), ...(it.photoSlots ? { photoSlots: { frontOnScaleCard: mapUrl(it.photoSlots.frontOnScaleCard), sidePlumpness: mapUrl(it.photoSlots.sidePlumpness) } } : {}) }));
}
type CfgKey = keyof KnownSystemConfigMap;
type CfgField<K extends CfgKey> = keyof KnownSystemConfigMap[K] & string;
export async function getConfigInt<K extends CfgKey>(db: Db, section: K, field: CfgField<K>, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw: unknown = (await getTypedConfig(db, section))[field];
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= min && raw <= max ? raw : fallback;
}
export const getConfigFen = async <K extends CfgKey>(db: Db, section: K, field: CfgField<K>, fallback: Fen, min = 0) => asFen(await getConfigInt(db, section, field, fallback, min));
export async function getConfigString<K extends CfgKey>(db: Db, section: K, field: CfgField<K>, envFallback?: string) {
  const raw: unknown = (await getTypedConfig(db, section))[field];
  return typeof raw === "string" && raw.trim() ? raw.trim() : typeof envFallback === "string" && envFallback.trim() ? envFallback.trim() : undefined;
}
export interface ParsedSaveAddressInput {
  addressId?: AddressId; contactName: string; contactPhone: string;
  province: string; city: string; district: string; detail: string; isDefault: boolean;
}
export function parseSaveAddressPayload(d: P, phoneFallback?: string): ParsedSaveAddressInput {
  const rawAddrId = optionalString(d.addressId, "addressId", 80);
  return {
    ...(rawAddrId ? { addressId: asAddressId(rawAddrId) } : {}),
    contactName: requireString(d.contactName, "contactName", 64),
    contactPhone: phoneFallback ? (optionalString(d.contactPhone, "contactPhone", 32) ?? phoneFallback) : requireString(d.contactPhone, "contactPhone", 32),
    province: requireString(d.province, "province", 64), city: requireString(d.city, "city", 64),
    district: requireString(d.district, "district", 64), detail: requireString(d.detail, "detail", 256),
    isDefault: phoneFallback ? true : (optionalBoolean(d.isDefault, "isDefault") ?? true),
  };
}
export function upsertUserAddress(db: Db, p: { ownerUserId: UserId; type: AddressDoc["type"]; payload: P; prevDefaultAddrId?: AddressId; nowUtcMs: number }): Promise<SaveUserAddressResult> {
  return saveUserAddressNormalized(db, {
    ownerUserId: p.ownerUserId, type: p.type, prevDefaultAddrId: p.prevDefaultAddrId, nowUtcMs: p.nowUtcMs,
    ...parseSaveAddressPayload(p.payload),
  });
}
function resolveTicketType(raw: string | undefined, fallback: TK): TK {
  if (raw === undefined) return fallback;
  if (raw === "order_issue" || raw === "after_sale" || raw === "yarn_issue" || raw === "pattern_bug" || raw === "other") return raw;
  return "other";
}
export async function handleTicketSubmit({ ctx, now }: RC, payload: Readonly<CloudTicketSubmitInput>, role: "weaver" | "buyer", defaultType: TK) {
  const u = await requireMiniProgramUser(ctx, role === "weaver" ? "mp-weaver" : "mp-buyer");
  const photoFileIds = optionalStringArray(payload.photoFileIds, "photoFileIds", MAX_UGC_IMAGES_PER_REQUEST), voiceFileId = optionalString(payload.voiceFileId, "voiceFileId");
  const content = requireString(payload.content, "content", 2000), type = resolveTicketType(optionalString(payload.type, "type", 40), defaultType);
  await submitImageChecksBatch(ctx, photoFileIds, 2);
  if (voiceFileId) await submitImageChecksBatch(ctx, [voiceFileId], 2, 1, 1);
  if (!(await ctx.ports.contentSec.checkTextSafe({ app: ctx.app, openid: ctx.openid ?? "", content })).pass) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "反馈内容包含违规敏感信息");
  return submitTicket(ctx.db, { userId: u._id, role, type, relatedId: optionalString(payload.relatedId, "relatedId", 80), content, photoFileIds, voiceFileId, nowUtcMs: now });
}
export async function handleTicketList({ ctx }: RC, payload: Readonly<{ limit?: number }>, role: "weaver" | "buyer") {
  const u = await requireMiniProgramUser(ctx, role === "weaver" ? "mp-weaver" : "mp-buyer");
  return listTickets(ctx.db, { userId: u._id, role, limit: optionalBoundedInt(payload.limit, "limit", 1, 100) ?? 50 });
}
export type WeaverDashboardSafeUser = Omit<ClientSafeUserDoc, "buyerOpenid" | "weaverOpenid" | "unionid" | "legacyBuyerOpenids" | "legacyWeaverOpenids" | "legacyUnionids" | "poolTier">;
export function sanitizeWeaverUserForDashboard(user: UserDoc): WeaverDashboardSafeUser {
  const { buyerOpenid: _b, weaverOpenid: _w, unionid: _u, legacyBuyerOpenids: _lb, legacyWeaverOpenids: _lw, legacyUnionids: _lu, poolTier: _p, ...rest } = sanitizeUserForClient(user);
  return rest;
}
export type WeaverSafeYarnDoc = Omit<YarnCatalogDoc, "supplierId" | "supplierSkuCode" | "unitCostFen">;
export const sanitizeYarnForWeaverClient = ({ supplierId: _s, supplierSkuCode: _c, unitCostFen: _u, ...rest }: YarnCatalogDoc): WeaverSafeYarnDoc => rest;
