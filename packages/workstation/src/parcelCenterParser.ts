import {
  CANCELLED_DOUDIAN_TRACK_STATUSES,
  extractActiveParcelAnomalies,
  normalizeCarrierCode,
  type DouyinLogisticsCsvRow,
} from "@wxtz/shared";
import { asInt, asStr, isRecord } from "./fsUtils.ts";

export function normalizeDoudianEpochMs(raw: unknown): number | undefined {
  const n = asInt(raw);
  if (n === undefined || n <= 0) return undefined;
  const ms = n < 1e12 ? n * 1000 : n;
  return ms >= Date.UTC(2020, 0, 1) ? ms : undefined;
}

function extractParcelList(payload: unknown): unknown[] {
  if (!isRecord(payload)) return [];
  const data = isRecord(payload.data) ? payload.data : payload;
  if (Array.isArray(data.list)) return data.list as unknown[];
  return Array.isArray(payload.data) ? payload.data : [];
}

export interface ParsedParcelLogisticsRow extends DouyinLogisticsCsvRow { parentExternalOrderId?: string; }
export interface ParsedParcelCenterResult {
  logisticsRows: ParsedParcelLogisticsRow[];
  anomalyItems: Array<{ externalOrderId: string; parentExternalOrderId?: string; trackingNo: string; carrierCode?: string; anomalyTypes: string[]; anomalyDesc?: string }>;
  pickupScheduledOnlyCount: number; pickedUpCount: number; signedCount: number; cancelledSkipped?: number;
  cancelledTrackingNos?: string[];
}

const PARCEL_EXCEPTION_LABELS: Readonly<Record<string, string>> = {
  GOT_PRE_TIMEOUT: "即将揽收超时", COLLECT_PRE_TIMEOUT: "即将揽收超时", GOT_TIMEOUT: "揽收超时", COLLECT_TIMEOUT: "揽收超时",
  DELIVERY_PRE_TIMEOUT: "即将发运超时", SHIP_PRE_TIMEOUT: "即将发运超时", DELIVERY_TIMEOUT: "发运超时",
  TRANSIT_TIMEOUT: "滞留", STAY_TIMEOUT: "滞留", COLLECT_FAIL: "揽收失败", GOT_FAIL: "揽收失败",
  SIGN_EXCEPTION: "派送异常", DISPATCH_EXCEPTION: "派送异常", DELIVER_EXCEPTION: "派送异常",
  REJECT: "拒收", BUYER_REJECT: "拒收", LOST: "丢件", DAMAGE: "破损", DAMAGED: "破损", FAKE_DELIVERY: "虚假发货",
};
const RESOLVED_EX_RE = /已完结|已处理|已忽略|已解决|已关闭|resolved|handled|processed|closed|ignored/i;

function isCancelledParcel(pkg: Record<string, unknown>, pkgState: number | undefined): boolean {
  if (pkgState === 8) return true;
  const ots = asStr(pkg.online_send_track_status ?? pkg.onlineSendTrackStatus).toLowerCase();
  if (ots && CANCELLED_DOUDIAN_TRACK_STATUSES.has(ots)) return true;
  return /取消|作废/.test(asStr(pkg.packageStateDesc ?? pkg.stateDesc));
}

function isResolvedEx(ex: Record<string, unknown>): boolean {
  return asInt(ex.dealState) === 2 || asInt(ex.exceptionStatus) === 2 ||
    [ex.statusDesc, ex.handleStatusDesc, ex.stateDesc, ex.dealState, ex.exceptionStatus, ex.exceptionDesc, ex.detail, ex.reason, ex.desc].some((v) => RESOLVED_EX_RE.test(asStr(v)));
}

export function parseDoudianParcelCenterJson(payload: unknown): ParsedParcelCenterResult {
  const logisticsRows: ParsedParcelLogisticsRow[] = [];
  const anomalyItems: ParsedParcelCenterResult["anomalyItems"] = [];
  const cancelledTrackingSet = new Set<string>();
  let pickupScheduledOnlyCount = 0, pickedUpCount = 0, signedCount = 0, cancelledSkipped = 0;

  for (const pkg of extractParcelList(payload)) {
    if (!isRecord(pkg)) continue;
    const pkgState = asInt(pkg.packageState);
    const trackNo = asStr(pkg.trackNo ?? pkg.trackingNo ?? pkg.logistics_no);
    if (isCancelledParcel(pkg, pkgState)) {
      cancelledSkipped++;
      if (trackNo) cancelledTrackingSet.add(trackNo);
      continue;
    }
    if (!trackNo) continue;

    const carrierCode = normalizeCarrierCode(asStr(pkg.express) || asStr(pkg.expressName));
    const pickedUpAtMs = normalizeDoudianEpochMs(pkg.collectTime);
    const signedAtMs = normalizeDoudianEpochMs(pkg.signTime ?? pkg.signedTime);

    const activeAnomalies = new Set<string>();
    const descParts: string[] = [];
    for (const ex of Array.isArray(pkg.exceptionList) ? pkg.exceptionList : []) {
      if (typeof ex === "string") {
        for (const a of extractActiveParcelAnomalies(ex)) activeAnomalies.add(a);
      } else if (isRecord(ex) && !isResolvedEx(ex)) {
        const subRaw = asStr(ex.exceptionSubType ?? ex.exceptionType);
        const name = asStr(ex.exceptionName ?? ex.name ?? ex.typeName ?? ex.desc) || (subRaw ? (PARCEL_EXCEPTION_LABELS[subRaw.toUpperCase()] ?? "") : "");
        const detail = asStr(ex.exceptionDesc ?? ex.detail), reason = asStr(ex.reason);
        for (const a of extractActiveParcelAnomalies(name || detail || subRaw, [detail, reason].filter(Boolean).join(" "))) activeAnomalies.add(a);
        const descText = [detail, reason && reason !== detail ? reason : ""].filter(Boolean).join("：");
        if (descText) descParts.push(descText);
      }
    }
    const anomalyTypes = [...activeAnomalies];

    const rawOrders = Array.isArray(pkg.orderList) ? pkg.orderList
      : (pkg.skuOrderId || pkg.sku_order_id || pkg.subOrderId || pkg.sub_order_id || pkg.orderId ? [pkg] : []);
    const orderTargets = new Map<string, string | undefined>();
    const recordTarget = (extId: string, parentId?: string) => {
      if (!extId) return;
      const cp = parentId && parentId !== extId ? parentId : undefined;
      if (!orderTargets.has(extId) || (!orderTargets.get(extId) && cp)) orderTargets.set(extId, cp);
    };
    for (const o of rawOrders) {
      if (typeof o === "string" || typeof o === "number") { recordTarget(asStr(o)); continue; }
      if (!isRecord(o)) continue;
      const parentId = asStr(o.shop_order_id ?? o.shopOrderId ?? o.parentOrderId ?? o.parent_order_id);
      const nested = [o.skuOrderInfoList, o.sku_order_info_list, o.skuOrderList, o.sku_order_list, o.subOrderList, o.sub_order_list].find(Array.isArray) as unknown[] | undefined;
      if (nested && nested.length > 0) {
        for (const ch of nested) {
          const chId = typeof ch === "string" || typeof ch === "number" ? asStr(ch)
            : isRecord(ch) ? asStr(ch.sku_order_id ?? ch.skuOrderId ?? ch.sub_order_id ?? ch.subOrderId ?? ch.order_id ?? ch.orderId) : "";
          if (chId) recordTarget(chId, parentId || asStr(o.orderId ?? o.order_id));
        }
      } else {
        const oid = asStr(o.sku_order_id ?? o.skuOrderId ?? o.sub_order_id ?? o.subOrderId ?? o.order_id ?? o.orderId) || parentId;
        if (oid) recordTarget(oid, parentId);
      }
    }

    const effectiveSignedMs = signedAtMs !== undefined && pickedUpAtMs !== undefined && signedAtMs < pickedUpAtMs ? pickedUpAtMs : signedAtMs;
    if (effectiveSignedMs !== undefined) signedCount++;
    else if (pickedUpAtMs !== undefined) pickedUpCount++;
    else pickupScheduledOnlyCount++;

    for (const [externalOrderId, parentExternalOrderId] of orderTargets.entries()) {
      logisticsRows.push({
        externalOrderId,
        ...(parentExternalOrderId ? { parentExternalOrderId } : {}),
        trackingNo: trackNo,
        ...(carrierCode ? { carrierCode } : {}),
        ...(pickedUpAtMs !== undefined ? { pickedUpAtMs } : {}),
        ...(effectiveSignedMs !== undefined ? { signedAtMs: effectiveSignedMs } : {}),
        ...(anomalyTypes.length > 0 ? { anomalyTypes } : {}),
      });
      if (anomalyTypes.length > 0) {
        anomalyItems.push({
          externalOrderId,
          ...(parentExternalOrderId ? { parentExternalOrderId } : {}),
          trackingNo: trackNo, ...(carrierCode ? { carrierCode } : {}), anomalyTypes,
          ...(descParts.length > 0 ? { anomalyDesc: descParts.join("；").slice(0, 280) } : {}),
        });
      }
    }
  }
  return {
    logisticsRows, anomalyItems, pickupScheduledOnlyCount, pickedUpCount, signedCount, cancelledSkipped,
    ...(cancelledTrackingSet.size > 0 ? { cancelledTrackingNos: [...cancelledTrackingSet] } : {}),
  };
}

export function mergeDoudianParcelResponses(responses: ReadonlyArray<{ url?: string; body: unknown }>): ParsedParcelCenterResult {
  const byKey = new Map<string, ParsedParcelLogisticsRow>();
  const anomalyByKey = new Map<string, ParsedParcelCenterResult["anomalyItems"][number]>();
  const cancelledTrackSet = new Set<string>();
  let cancelledSkipped = 0;
  for (const r of responses) {
    const p = parseDoudianParcelCenterJson(r.body);
    cancelledSkipped += p.cancelledSkipped ?? 0;
    for (const ct of p.cancelledTrackingNos ?? []) cancelledTrackSet.add(ct);
    for (const row of p.logisticsRows) {
      const key = `${row.externalOrderId}|${row.trackingNo}`;
      const prev = byKey.get(key);
      if (!prev) { byKey.set(key, row); continue; }
      const mergedAnoms = [...new Set([...(prev.anomalyTypes ?? []), ...(row.anomalyTypes ?? [])])];
      const mergedPickedUp = prev.pickedUpAtMs !== undefined && row.pickedUpAtMs !== undefined
        ? Math.min(prev.pickedUpAtMs, row.pickedUpAtMs)
        : (row.pickedUpAtMs ?? prev.pickedUpAtMs);
      const rawSigned = prev.signedAtMs !== undefined && row.signedAtMs !== undefined
        ? Math.max(prev.signedAtMs, row.signedAtMs)
        : (row.signedAtMs ?? prev.signedAtMs);
      const mergedSigned = rawSigned !== undefined && mergedPickedUp !== undefined && rawSigned < mergedPickedUp
        ? mergedPickedUp
        : rawSigned;
      byKey.set(key, {
        ...prev, ...row, pickedUpAtMs: mergedPickedUp, signedAtMs: mergedSigned,
        ...(mergedAnoms.length > 0 ? { anomalyTypes: mergedAnoms } : {}),
      });
    }
    for (const anom of p.anomalyItems) {
      const key = `${anom.externalOrderId}|${anom.trackingNo}`;
      const prev = anomalyByKey.get(key);
      anomalyByKey.set(key, prev ? {
        ...prev, ...anom,
        ...(anom.parentExternalOrderId || prev.parentExternalOrderId ? { parentExternalOrderId: anom.parentExternalOrderId ?? prev.parentExternalOrderId } : {}),
        anomalyTypes: [...new Set([...prev.anomalyTypes, ...anom.anomalyTypes])],
      } : anom);
    }
  }
  const logisticsRows = [...byKey.values()];
  const rank = { pickup_scheduled: 0, picked_up: 1, signed: 2 } as const;
  const stateByTrack = new Map<string, keyof typeof rank>();
  for (const row of logisticsRows) {
    const key = row.trackingNo ?? row.externalOrderId;
    const st: keyof typeof rank = row.signedAtMs !== undefined ? "signed" : row.pickedUpAtMs !== undefined ? "picked_up" : "pickup_scheduled";
    const prev = stateByTrack.get(key);
    if (!prev || rank[st] > rank[prev]) stateByTrack.set(key, st);
  }
  let pickupScheduledOnlyCount = 0, pickedUpCount = 0, signedCount = 0;
  for (const st of stateByTrack.values()) {
    if (st === "signed") signedCount++;
    else if (st === "picked_up") pickedUpCount++;
    else pickupScheduledOnlyCount++;
  }
  for (const row of logisticsRows) {
    if (row.trackingNo) cancelledTrackSet.delete(row.trackingNo);
  }
  return {
    logisticsRows, anomalyItems: [...anomalyByKey.values()], pickupScheduledOnlyCount, pickedUpCount, signedCount, cancelledSkipped,
    ...(cancelledTrackSet.size > 0 ? { cancelledTrackingNos: [...cancelledTrackSet] } : {}),
  };
}
