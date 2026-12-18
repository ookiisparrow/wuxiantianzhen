import type { OrderFulfillmentCard } from "./types.ts";

export type DoudianShopOrderId = string & { readonly __brand: "DoudianShopOrderId" };
export type DoudianRealSkuOrderId = string & { readonly __brand: "DoudianRealSkuOrderId" };
export type DoudianSyntheticSlotId = string & { readonly __brand: "DoudianSyntheticSlotId" };
export type DoudianOutboundOrderId = DoudianShopOrderId | DoudianRealSkuOrderId;

export type ParsedDoudianExternalId =
  | { readonly kind: "parent_or_single"; readonly rawId: DoudianShopOrderId; readonly parentId: DoudianShopOrderId }
  | { readonly kind: "real_child"; readonly rawId: DoudianRealSkuOrderId; readonly parentId: DoudianShopOrderId }
  | { readonly kind: "real_standalone"; readonly rawId: DoudianRealSkuOrderId; readonly parentId?: undefined }
  | { readonly kind: "synthetic_slot"; readonly rawId: DoudianSyntheticSlotId; readonly parentId: DoudianShopOrderId; readonly slotNo: number };

const SYNTH_SUFFIX_RE = /^(\d+)$/;
const SYNTH_CHILD_SUFFIX_RE = /_\d+$/;

export function hasSyntheticChildSuffix(orderId: string): boolean {
  return SYNTH_CHILD_SUFFIX_RE.test(String(orderId ?? "").trim());
}

export function stripSyntheticChildSuffix(orderId: string): string {
  return String(orderId ?? "").trim().replace(SYNTH_CHILD_SUFFIX_RE, "");
}

export function isSyntheticChildOfParent(extId: string, parentId: string): boolean {
  const cleanExt = String(extId ?? "").trim();
  const cleanParent = String(parentId ?? "").trim();
  if (!cleanParent || !cleanExt.startsWith(`${cleanParent}_`)) return false;
  return SYNTH_SUFFIX_RE.test(cleanExt.slice(cleanParent.length + 1));
}

export function asDoudianShopOrderId(raw: string): DoudianShopOrderId {
  return String(raw ?? "").trim() as DoudianShopOrderId;
}

export function parseDoudianExternalOrderId(extId: string, parentExtId?: string): ParsedDoudianExternalId {
  const cleanId = String(extId ?? "").trim();
  const cleanParent = String(parentExtId ?? "").trim();
  if (!cleanParent) {
    const idx = cleanId.lastIndexOf("_");
    if (idx > 0 && SYNTH_SUFFIX_RE.test(cleanId.slice(idx + 1))) {
      const parentPart = cleanId.slice(0, idx);
      return {
        kind: "synthetic_slot",
        rawId: cleanId as DoudianSyntheticSlotId,
        parentId: parentPart as DoudianShopOrderId,
        slotNo: Number.parseInt(cleanId.slice(idx + 1), 10),
      };
    }
    return { kind: "real_standalone", rawId: cleanId as DoudianRealSkuOrderId };
  }
  if (cleanId === cleanParent) {
    return { kind: "parent_or_single", rawId: cleanId as DoudianShopOrderId, parentId: cleanParent as DoudianShopOrderId };
  }
  if (isSyntheticChildOfParent(cleanId, cleanParent)) {
    const slotNo = Number.parseInt(cleanId.slice(cleanParent.length + 1), 10);
    return {
      kind: "synthetic_slot",
      rawId: cleanId as DoudianSyntheticSlotId,
      parentId: cleanParent as DoudianShopOrderId,
      slotNo,
    };
  }
  return { kind: "real_child", rawId: cleanId as DoudianRealSkuOrderId, parentId: cleanParent as DoudianShopOrderId };
}

export function toOutboundDoudianOrderId(extId: string, parentExtId?: string): DoudianOutboundOrderId {
  const cleanId = String(extId ?? "").trim();
  if (!cleanId) {
    throw new Error("INVALID_DOUDIAN_OUTBOUND_ORDER_ID: 抖店出站订单号不能为空");
  }
  const parsed = parseDoudianExternalOrderId(cleanId, parentExtId);
  switch (parsed.kind) {
    case "synthetic_slot":
      return parsed.parentId;
    case "parent_or_single":
    case "real_child":
    case "real_standalone":
      return parsed.rawId;
    default: {
      const _exhaustive: never = parsed;
      return _exhaustive;
    }
  }
}

export function formatOutboundDoudianOrderIds(
  ids: readonly string[],
  parentExtId?: string,
): DoudianOutboundOrderId[] {
  const seen = new Set<DoudianOutboundOrderId>();
  const out: DoudianOutboundOrderId[] = [];
  for (const raw of ids) {
    const clean = String(raw ?? "").trim();
    if (!clean) continue;
    const outbound = toOutboundDoudianOrderId(clean, parentExtId);
    if (!seen.has(outbound)) {
      seen.add(outbound);
      out.push(outbound);
    }
  }
  return out;
}

export function assertOutboundDoudianOrderId(raw: string): DoudianOutboundOrderId {
  const clean = String(raw ?? "").trim();
  if (!clean || hasSyntheticChildSuffix(clean)) {
    throw new Error(`INVALID_DOUDIAN_OUTBOUND_ORDER_ID: ${clean || "<empty>"}`);
  }
  return clean as DoudianShopOrderId;
}

export function assertOutboundDoudianOrderIds(ids: readonly string[]): DoudianOutboundOrderId[] {
  return ids.map((raw) => assertOutboundDoudianOrderId(raw));
}

export type DoudianRefundResolution<T> =
  | { readonly kind: "matched"; readonly docs: T[] }
  | { readonly kind: "ambiguous_synthetic_partial"; readonly docs: T[]; readonly parentId: DoudianShopOrderId }
  | { readonly kind: "unmatched"; readonly docs: [] };

export function resolveDoudianRefundTargets<T extends { _id: string; parentExternalOrderId?: string }>(params: {
  refundExternalOrderId: string;
  refundParentOrderId?: string;
  lookupById: (id: string) => readonly T[];
  extractExtId: (doc: T) => string;
}): DoudianRefundResolution<T> {
  const rid = String(params.refundExternalOrderId ?? "").trim();
  if (rid) {
    const direct = [...params.lookupById(rid)];
    if (direct.length > 0) return { kind: "matched", docs: direct };
  }
  const rpid = String(params.refundParentOrderId ?? "").trim();
  if (!rpid) return { kind: "unmatched", docs: [] };
  const byParent = [...params.lookupById(rpid)];
  if (byParent.length === 0) return { kind: "unmatched", docs: [] };
  if (!rid || rid === rpid) return { kind: "matched", docs: byParent };

  const parentOrSynth = byParent.filter((doc) => {
    const docExtId = params.extractExtId(doc);
    return docExtId === rpid || isSyntheticChildOfParent(docExtId, rpid);
  });
  if (parentOrSynth.length === 0) return { kind: "unmatched", docs: [] };

  const synthOnly = parentOrSynth.filter((doc) => isSyntheticChildOfParent(params.extractExtId(doc), rpid));
  if (synthOnly.length >= 1) {
    return { kind: "ambiguous_synthetic_partial", docs: synthOnly, parentId: rpid as DoudianShopOrderId };
  }
  return { kind: "matched", docs: parentOrSynth };
}

export function resolveRefundFulfillmentCard(
  cardMap: ReadonlyMap<string, OrderFulfillmentCard>,
  refundExternalOrderId: string,
  refundParentOrderId?: string,
): OrderFulfillmentCard | undefined {
  const rid = String(refundExternalOrderId ?? "").trim();
  const direct = rid ? cardMap.get(rid) : undefined;
  if (direct?.found) return direct;
  const parsedRid = rid ? parseDoudianExternalOrderId(rid, refundParentOrderId) : undefined;
  const rpid = String(refundParentOrderId ?? "").trim()
    || (parsedRid?.kind === "synthetic_slot" ? parsedRid.parentId : "");
  if (!rpid || rpid === rid) return direct;
  const parentCard = cardMap.get(rpid);
  if (!parentCard?.found) return direct;
  const matchedExt = String(parentCard.matchedExternalOrderId ?? "").trim();
  const matchedViaParentIndex = parentCard.matchedBy === "parent" || (Boolean(matchedExt) && matchedExt !== rpid);
  if (!matchedViaParentIndex) return parentCard;
  if ((rid && isSyntheticChildOfParent(rid, rpid)) || (matchedExt && isSyntheticChildOfParent(matchedExt, rpid))) {
    return parentCard;
  }
  return direct;
}

export function doesAftersaleRowMatchTargetOrder(
  target: { externalOrderId: string; parentExternalOrderId?: string },
  refund: { externalOrderId: string; parentExternalOrderId?: string },
): boolean {
  const tExt = String(target.externalOrderId ?? "").trim();
  const rExt = String(refund.externalOrderId ?? "").trim();
  if (!tExt) return false;
  if (rExt && rExt === tExt) return true;
  const tParsed = parseDoudianExternalOrderId(tExt, target.parentExternalOrderId);
  const rParsed = parseDoudianExternalOrderId(rExt, refund.parentExternalOrderId);
  const tParent = tParsed.parentId;
  const rParent = rParsed.parentId;
  if (rParent && rParent === tExt) return true;
  if (tParsed.kind === "synthetic_slot" && tParent && (rExt === tParent || rParent === tParent)) return true;
  if (tParent && rExt && rExt === tParent) return true;
  const rIsParentLevel = !rExt || rParsed.kind === "parent_or_single" || rParsed.kind === "synthetic_slot";
  if (rIsParentLevel && tParent && rParent && rParent === tParent) return true;
  return false;
}
