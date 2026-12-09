import {
  AppError, ERROR_CODES, asFen,
  type AddressDoc, type Fen, type OrderPackageDoc, type TicketDoc, type UserDoc, type YarnCatalogDoc,
} from "@wxtz/shared";
import { saveUserAddressNormalized, type SaveUserAddressResult } from "../../kit/address.ts";
import { getTypedConfig, type KnownSystemConfigMap } from "../../kit/config.ts";
import { sanitizeUserForClient, type ClientSafeUserDoc } from "../../kit/crypto.ts";
import type { DbAdapter } from "../../kit/db.ts";
import { optionalBoolean, optionalBoundedInt, optionalString, optionalStringArray, requireString } from "../../kit/parse.ts";
import { listTickets, submitTicket } from "../../services/governance.ts";
import { requireMiniProgramUser } from "./guards.ts";
import type { CloudRequestContext, RouteContext } from "./types.ts";

export const DEFAULT_SELF_SHIP_REIMB_FEN: Fen = asFen(500);
export const DEFAULT_YARN_SHIP_FEE_FEN: Fen = asFen(250);
export const DEFAULT_SKEIN_REDEEM_UNIT_FEN: Fen = asFen(510);
export const MAX_UGC_IMAGES_PER_REQUEST = 9;

const TRACKING_NO_RE = /^[A-Za-z0-9_-]{6,40}$/;
const MAX_MEDIA_ID_LEN = 512;
const UNSAFE_MEDIA_CHAR_RE = /[\s\x00-\x1f\x7f]/;
const CLOUD_FILE_ID_RE = /^cloud:\/\/[A-Za-z0-9._-]+(?:\/[^\s?#]+)*$/;

export function validateTrackingNo(raw: string, field = "trackingNo"): string {
  const clean = raw.trim();
  if (!TRACKING_NO_RE.test(clean)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 须为 6–40 位字母、数字、短横线或下划线`);
  return clean;
}

export function validateUserMediaId(raw: string, field = "fileId"): string {
  const clean = raw.trim();
  if (!clean || clean.length > MAX_MEDIA_ID_LEN) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 长度须在 1–${MAX_MEDIA_ID_LEN} 字符之间`);
  if (UNSAFE_MEDIA_CHAR_RE.test(clean) || clean.includes("..")) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 包含非法字符或路径片段`);
  if (clean.toLowerCase().startsWith("cloud://")) {
    if (!CLOUD_FILE_ID_RE.test(clean) || clean.includes("@")) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 的云存储文件标识格式非法`);
    return clean;
  }
  if (clean.includes("://") || clean.startsWith("//") || clean.includes(":")) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 仅允许使用云存储文件标识（cloud://）`);
  }
  if (process.env.NODE_ENV === "production") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `生产环境参数 ${field} 必须为云存储文件标识（cloud://）`);
  return clean;
}

export async function resolveMediaUrlBatch(ctx: CloudRequestContext, fileIds: readonly string[]): Promise<Record<string, string>> {
  const uniqueIds = Array.from(new Set(fileIds.filter(Boolean)));
  if (uniqueIds.length === 0) return {};
  if (ctx.resolveMediaUrls) return ctx.resolveMediaUrls(uniqueIds);
  if (ctx.resolveMediaUrl) {
    return Object.fromEntries(await Promise.all(uniqueIds.map(async (fid) => [fid, fid.startsWith("cloud://") ? await ctx.resolveMediaUrl!(fid) : fid] as const)));
  }
  return Object.fromEntries(uniqueIds.map((fid) => [fid, fid]));
}

export async function submitImageChecksBatch(
  ctx: CloudRequestContext, fileIds: readonly string[], scene: 1 | 2 | 3 | 4 = 2, maxCount = MAX_UGC_IMAGES_PER_REQUEST, mediaType: 1 | 2 = 2,
): Promise<void> {
  if (fileIds.length === 0) return;
  if (fileIds.length > maxCount) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `单次最多上传 ${maxCount} 张图片`);
  const validated = fileIds.map((fid, idx) => validateUserMediaId(fid, `media[${idx}]`));
  const urlMap = await resolveMediaUrlBatch(ctx, validated);
  await Promise.all(
    validated.map((fid) => ctx.ports.contentSec.submitImageCheckAsync({ app: ctx.app, openid: ctx.openid ?? "", mediaUrl: urlMap[fid] ?? fid, scene, ...(mediaType === 1 ? { mediaType: 1 as const } : {}) })),
  );
}

type WithReviewPhotos = { photoFileIds: string[]; photoSlots?: { frontOnScaleCard: string; sidePlumpness: string } };

export async function resolveReviewPhotos<T extends WithReviewPhotos>(ctx: CloudRequestContext, items: readonly T[]): Promise<T[]> {
  if (items.length === 0 || (!ctx.resolveMediaUrls && !ctx.resolveMediaUrl)) return [...items];
  const fileIds = items.flatMap((it) => [...it.photoFileIds, ...(it.photoSlots ? [it.photoSlots.frontOnScaleCard, it.photoSlots.sidePlumpness] : [])]);
  const urlMap = await resolveMediaUrlBatch(ctx, fileIds);
  const mapUrl = (fid: string) => urlMap[fid] ?? fid;
  return items.map((it) => ({
    ...it,
    photoFileIds: it.photoFileIds.map(mapUrl),
    ...(it.photoSlots ? { photoSlots: { frontOnScaleCard: mapUrl(it.photoSlots.frontOnScaleCard), sidePlumpness: mapUrl(it.photoSlots.sidePlumpness) } } : {}),
  }));
}

type CfgKey = keyof KnownSystemConfigMap;
type CfgField<K extends CfgKey> = keyof KnownSystemConfigMap[K] & string;

export async function getConfigInt<K extends CfgKey>(db: DbAdapter, section: K, field: CfgField<K>, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): Promise<number> {
  const raw: unknown = (await getTypedConfig(db, section))[field];
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= min && raw <= max ? raw : fallback;
}

export async function getConfigFen<K extends CfgKey>(db: DbAdapter, section: K, field: CfgField<K>, fallback: Fen, min = 0): Promise<Fen> {
  return asFen(await getConfigInt(db, section, field, fallback, min));
}

export async function getConfigString<K extends CfgKey>(db: DbAdapter, section: K, field: CfgField<K>, envFallback?: string): Promise<string | undefined> {
  const raw: unknown = (await getTypedConfig(db, section))[field];
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return typeof envFallback === "string" && envFallback.trim() ? envFallback.trim() : undefined;
}

export function upsertUserAddress(
  db: DbAdapter,
  p: { ownerUserId: string; type: AddressDoc["type"]; payload: Record<string, unknown>; prevDefaultAddrId?: string; nowUtcMs: number },
): Promise<SaveUserAddressResult> {
  const d = p.payload;
  return saveUserAddressNormalized(db, {
    ownerUserId: p.ownerUserId, type: p.type, prevDefaultAddrId: p.prevDefaultAddrId, nowUtcMs: p.nowUtcMs,
    addressId: optionalString(d.addressId, "addressId", 80), contactName: requireString(d.contactName, "contactName", 64),
    contactPhone: requireString(d.contactPhone, "contactPhone", 32), province: requireString(d.province, "province", 64),
    city: requireString(d.city, "city", 64), district: requireString(d.district, "district", 64),
    detail: requireString(d.detail, "detail", 256), isDefault: optionalBoolean(d.isDefault, "isDefault") ?? true,
  });
}

export async function handleTicketSubmit({ ctx, now }: RouteContext, payload: Record<string, unknown>, role: "weaver" | "buyer", defaultType: TicketDoc["type"]): Promise<TicketDoc> {
  const u = await requireMiniProgramUser(ctx, role === "weaver" ? "mp-weaver" : "mp-buyer");
  const photoFileIds = optionalStringArray(payload.photoFileIds, "photoFileIds", MAX_UGC_IMAGES_PER_REQUEST);
  const voiceFileId = optionalString(payload.voiceFileId, "voiceFileId");
  const content = requireString(payload.content, "content", 2000);
  const type = (optionalString(payload.type, "type", 40) ?? defaultType) as TicketDoc["type"];
  await submitImageChecksBatch(ctx, photoFileIds, 2);
  if (voiceFileId) await submitImageChecksBatch(ctx, [voiceFileId], 2, 1, 1);
  if (!(await ctx.ports.contentSec.checkTextSafe({ app: ctx.app, openid: ctx.openid ?? "", content })).pass) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "反馈内容包含违规敏感信息");
  }
  return submitTicket(ctx.db, { userId: u._id, role, type, relatedId: optionalString(payload.relatedId, "relatedId", 80), content, photoFileIds, voiceFileId, nowUtcMs: now });
}

export async function handleTicketList({ ctx }: RouteContext, payload: Record<string, unknown>, role: "weaver" | "buyer"): Promise<TicketDoc[]> {
  const u = await requireMiniProgramUser(ctx, role === "weaver" ? "mp-weaver" : "mp-buyer");
  return listTickets(ctx.db, { userId: u._id, role, limit: optionalBoundedInt(payload.limit, "limit", 1, 100) ?? 50 });
}

export type WeaverDashboardSafeUser = Omit<
  ClientSafeUserDoc,
  "buyerOpenid" | "weaverOpenid" | "unionid" | "legacyBuyerOpenids" | "legacyWeaverOpenids" | "legacyUnionids" | "poolTier"
>;
export function sanitizeWeaverUserForDashboard(user: UserDoc): WeaverDashboardSafeUser {
  const { buyerOpenid: _b, weaverOpenid: _w, unionid: _u, legacyBuyerOpenids: _lb, legacyWeaverOpenids: _lw, legacyUnionids: _lu, poolTier: _p, ...rest } =
    sanitizeUserForClient(user);
  return rest;
}

export type WeaverSafeYarnDoc = Omit<YarnCatalogDoc, "supplierId" | "supplierSkuCode" | "unitCostFen">;
export const sanitizeYarnForWeaverClient = ({ supplierId: _s, supplierSkuCode: _c, unitCostFen: _u, ...rest }: YarnCatalogDoc): WeaverSafeYarnDoc => rest;

export type WeaverSafePackageDoc = Omit<OrderPackageDoc, "buyerUserId" | "mergeKey">;
export const sanitizePackageForWeaverClient = ({ buyerUserId: _b, mergeKey: _m, ...rest }: OrderPackageDoc): WeaverSafePackageDoc => rest;
