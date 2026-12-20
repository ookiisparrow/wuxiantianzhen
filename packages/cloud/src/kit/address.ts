import { AppError, COLLECTIONS, ERROR_CODES, asAddressId, asUserId, type AcceptEntityId, type AddressDoc } from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";
import { newAddressId } from "./ids.ts";
import { requireString } from "./parse.ts";

const FAKE_ADDRESS_LABELS = new Set(["默认收件人", "默认收货人", "默认详细地址", "默认收货地址"]);
const PHONE_RE = /^1\d{10}$/;
const CONTENT_KEYS = ["contactName", "contactPhone", "province", "city", "district", "detail"] as const;
const sortAddressesForDefault = (addrs: readonly AddressDoc[]): AddressDoc[] =>
  [...addrs].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || b.updatedAt - a.updatedAt || b._id.localeCompare(a._id));
export const pickDefaultAddress = (addrs: readonly AddressDoc[]): AddressDoc | null => sortAddressesForDefault(addrs)[0] ?? null;
const isAddressContentEqual = (a: AddressDoc, b: AddressDoc): boolean => CONTENT_KEYS.every((k) => a[k] === b[k]);
export function indexDefaultAddressesByOwner(addrs: readonly AddressDoc[]): Map<string, AddressDoc> {
  const byUser = new Map<string, AddressDoc>();
  for (const a of addrs) {
    const prev = byUser.get(a.ownerUserId);
    if (
      !prev ||
      (a.isDefault && !prev.isDefault) ||
      (a.isDefault === prev.isDefault && (a.updatedAt > prev.updatedAt || (a.updatedAt === prev.updatedAt && a._id.localeCompare(prev._id) > 0)))
    ) byUser.set(a.ownerUserId, a);
  }
  return byUser;
}
export const formatSmartAddress = (a?: Pick<AddressDoc, "contactName" | "contactPhone" | "province" | "city" | "district" | "detail"> | null): string =>
  a ? `${a.contactName} ${a.contactPhone} ${a.province}${a.city}${a.district}${a.detail}`.trim() : "";
export async function resolveDefaultWeaverSendAddress(
  db: DbAdapter, user: { _id: AcceptEntityId<"UserId">; defaultSendAddrId?: AcceptEntityId<"AddressId"> }, preloadedAddrs?: readonly AddressDoc[],
): Promise<AddressDoc | null> {
  if (preloadedAddrs) {
    const owned = preloadedAddrs.filter((a) => a.ownerUserId === user._id && a.type === "weaver_send");
    return (user.defaultSendAddrId ? owned.find((a) => a._id === user.defaultSendAddrId) : undefined) ?? pickDefaultAddress(owned);
  }
  if (user.defaultSendAddrId) {
    const direct = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, user.defaultSendAddrId);
    if (direct && direct.ownerUserId === user._id && direct.type === "weaver_send") return direct;
  }
  return pickDefaultAddress(await db.findWhere<AddressDoc>(COLLECTIONS.ADDRESSES, { ownerUserId: user._id, type: "weaver_send" }));
}
export interface SaveUserAddressParams {
  ownerUserId: string; type: AddressDoc["type"]; addressId?: string;
  contactName: string; contactPhone: string; province: string; city: string; district: string; detail: string;
  isDefault?: boolean; prevDefaultAddrId?: string; nowUtcMs?: number;
}
export interface SaveUserAddressResult { address: AddressDoc; addrChanged: boolean; wasDefault: boolean }
export async function saveUserAddressNormalized(db: DbAdapter, params: SaveUserAddressParams): Promise<SaveUserAddressResult> {
  const now = params.nowUtcMs ?? Date.now();
  const contactName = requireString(params.contactName, "contactName", 64);
  const contactPhone = requireString(params.contactPhone, "contactPhone", 32);
  const province = requireString(params.province, "province", 64);
  const city = requireString(params.city, "city", 64);
  const rawDistrict = typeof params.district === "string" ? params.district.trim() : "";
  if (rawDistrict.length > 64) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "区县长度不能超过 64 字");
  const district = rawDistrict;
  const detail = requireString(params.detail, "detail", 256);
  if (FAKE_ADDRESS_LABELS.has(contactName) || FAKE_ADDRESS_LABELS.has(detail)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请填写真实收货人姓名与详细地址");
  if (!PHONE_RE.test(contactPhone)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请填写有效的 11 位收件手机号");
  if (params.type === "weaver_send" && (detail.length < 5 || /[*<>]/.test(detail))) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "发件详细地址至少 5 个字且不能包含 *、<、> 等脱敏或非法符号");
  }
  const requestedId = typeof params.addressId === "string" && params.addressId.trim() ? params.addressId.trim() : undefined;
  let existing: AddressDoc | null = null;
  if (requestedId) {
    existing = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, asAddressId(requestedId));
    if (!existing) throw new AppError(ERROR_CODES.NOT_FOUND, "地址不存在，无法更新");
    if (existing.ownerUserId !== params.ownerUserId) throw new AppError(ERROR_CODES.FORBIDDEN, "无权修改他人地址");
    if (existing.type !== params.type) throw new AppError(ERROR_CODES.FORBIDDEN, "无权跨类型覆盖地址");
  }
  const addrId = existing ? existing._id : newAddressId();
  const isDefault = params.isDefault ?? true;
  const siblings = await db.findWhere<AddressDoc>(COLLECTIONS.ADDRESSES, { ownerUserId: params.ownerUserId, type: params.type });
  const prevDefault = (params.prevDefaultAddrId ? siblings.find((s) => s._id === params.prevDefaultAddrId) : undefined) ?? sortAddressesForDefault(siblings).find((s) => s.isDefault);
  const nextDoc: AddressDoc = {
    _id: addrId, ownerUserId: asUserId(params.ownerUserId), type: params.type,
    contactName, contactPhone, province, city, district, detail, isDefault,
    createdAt: existing?.createdAt ?? now, updatedAt: now,
  };
  const wasDefault = Boolean(existing?.isDefault || (existing && prevDefault?._id === existing._id));
  const addrChanged = isDefault ? !prevDefault || !isAddressContentEqual(prevDefault, nextDoc) : existing ? !isAddressContentEqual(existing, nextDoc) : true;
  const siblingsToDemote = isDefault ? siblings.filter((s) => s._id !== addrId && s.isDefault).map((s) => s._id) : [];
  await db.transaction(async (tx) => {
    if (existing) {
      const upd = await tx.atomicUpdate<AddressDoc>(COLLECTIONS.ADDRESSES, addrId, (c) => c.ownerUserId === params.ownerUserId && c.type === params.type, () => nextDoc);
      if (!upd.updated) throw new AppError(ERROR_CODES.FORBIDDEN, "地址权限校验失败或已被删除");
    } else if (!(await tx.insert<AddressDoc>(COLLECTIONS.ADDRESSES, nextDoc)).inserted) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "地址创建冲突，请重试");
    }
    for (const sibId of siblingsToDemote) {
      const demoted = await tx.atomicUpdate<AddressDoc>(COLLECTIONS.ADDRESSES, sibId, (c) => c.ownerUserId === params.ownerUserId && c.type === params.type && c.isDefault, (c) => ({ ...c, isDefault: false, updatedAt: now }));
      if (!demoted.updated && demoted.doc?.isDefault) throw new AppError(ERROR_CODES.CAS_CONFLICT, "默认地址切换并发冲突，请重试");
    }
  });
  return { address: nextDoc, addrChanged, wasDefault };
}