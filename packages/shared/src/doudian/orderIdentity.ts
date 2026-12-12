export type DoudianShopOrderId = string & { readonly __brand: "DoudianShopOrderId" };
export type DoudianRealSkuOrderId = string & { readonly __brand: "DoudianRealSkuOrderId" };
export type DoudianSyntheticSlotId = string & { readonly __brand: "DoudianSyntheticSlotId" };

export type ParsedDoudianExternalId =
  | { readonly kind: "parent_or_single"; readonly rawId: DoudianShopOrderId; readonly parentId: DoudianShopOrderId }
  | { readonly kind: "real_child"; readonly rawId: DoudianRealSkuOrderId; readonly parentId: DoudianShopOrderId }
  | { readonly kind: "real_standalone"; readonly rawId: DoudianRealSkuOrderId; readonly parentId?: undefined }
  | { readonly kind: "synthetic_slot"; readonly rawId: DoudianSyntheticSlotId; readonly parentId: DoudianShopOrderId; readonly slotNo: number };

const SYNTH_SUFFIX_RE = /^(\d+)$/;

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
