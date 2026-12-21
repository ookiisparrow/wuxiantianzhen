import {
  COLLECTIONS, LEDGER_ACCOUNT_CODES, AppError, ERROR_CODES, asNonNegativeFen,
  normalizeCstBillTimeText, type DouyinShippingBillInputRow, type LedgerEntryDoc,
  type OrderPackageDoc, type ShipmentDoc,
} from "@wxtz/shared";
import { runBounded } from "../../kit/concurrency.ts";
import { findWhereChunked, type DbAdapter } from "../../kit/db.ts";
import { syncShipFeeLedgerTx } from "../../kit/ledger.ts";
import { mustCasPatchDoc, pushToMapList } from "../../kit/orderLifecycle.ts";
import {
  BILL_RECONCILE_CONCURRENCY, assertBatchArray, ensureCriticalAlertTicket, isPlainRowObject, safeTrimStr,
} from "./shared.ts";

const VALID_CANONICAL_BILL_TIME_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
function isValidCanonicalBillTime(norm: string): boolean {
  const m = VALID_CANONICAL_BILL_TIME_RE.exec(norm);
  if (!m) return false;
  const [y, mo, d, hh, mm, ss] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d, hh, mm, ss));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
    && dt.getUTCHours() === hh && dt.getUTCMinutes() === mm && dt.getUTCSeconds() === ss;
}

function assertValidIncomingBillKey(billKey: string, lineNo: number): void {
  if (!billKey) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${lineNo} 行缺少账单流水号或有效动账时间（billKey 不能为空，Fail-Closed 拦截防跨日碰撞）`);
  }
  const parts = billKey.split(";").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${lineNo} 行缺少账单流水号或有效动账时间（billKey 为空）`);
  }
  const isInt = (s: string) => /^-?\d+$/.test(s);
  for (const part of parts) {
    const stripped = part.replace(/^csv:/i, "").trim();
    const directId = /^id:(.*)$/i.exec(stripped);
    if (directId) {
      if (!directId[1]?.trim()) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${lineNo} 行账单流水号为空`);
      continue;
    }
    const trackId = /^[^|;]+\|id:(.*)$/i.exec(stripped);
    if (trackId) {
      if (!trackId[1]?.trim()) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${lineNo} 行账单流水号为空`);
      continue;
    }
    const segs = stripped.split("|").map((x) => x.trim());
    if (segs.length === 4) {
      const lastClean = segs[3]!.replace(/#\d+$/, "").trim();
      const third = segs[2]!;
      let rawTime = "";
      if (isInt(third) && !isInt(lastClean)) rawTime = lastClean;
      else if (!isInt(third) && isInt(lastClean)) rawTime = third;
      else {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${lineNo} 行缺少账单流水号且无有效动账/计费时间，拒绝使用空时间幂等键`);
      }
      if (!rawTime || !isValidCanonicalBillTime(normalizeCstBillTimeText(rawTime))) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${lineNo} 行缺少账单流水号且无有效动账/计费时间，拒绝使用空时间幂等键`);
      }
    }
  }
}

export async function reconcileDouyinShippingBills(
  db: DbAdapter, params: { bills: readonly DouyinShippingBillInputRow[]; tolerateNegativeNet?: boolean; nowUtcMs?: number },
): Promise<{
  updatedCount: number; notFoundTrackingNos: string[]; casConflictTrackingNos: string[];
  skippedReversalCount: number; skippedOrphanReversalTrackingNos: string[]; negativeNetTrackingNos: string[];
}> {
  assertBatchArray(params.bills, "运费账单 bills", "运费账单");
  const now = params.nowUtcMs ?? Date.now(), billItemsByTrack = new Map<string, Array<{ key: string; costFen: number }>>();
  for (let i = 0; i < params.bills.length; i++) {
    const row = params.bills[i];
    if (!isPlainRowObject(row)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行格式非法`);
    const trackingNo = safeTrimStr(row.trackingNo);
    if (!trackingNo) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行运单号不能为空`);
    if (typeof row.totalCostFen !== "number" || !Number.isSafeInteger(row.totalCostFen)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行金额非法：${String(row.totalCostFen)}`);
    const billKey = safeTrimStr(row.billKey);
    assertValidIncomingBillKey(billKey, i + 1);
    pushToMapList(billItemsByTrack, trackingNo, { key: billKey, costFen: row.totalCostFen });
  }
  if (billItemsByTrack.size === 0) return { updatedCount: 0, notFoundTrackingNos: [], casConflictTrackingNos: [], skippedReversalCount: 0, skippedOrphanReversalTrackingNos: [], negativeNetTrackingNos: [] };
  const allTracks = [...billItemsByTrack.keys()];
  const [byCurrentTrack, byVoidedTrack] = await Promise.all([
    findWhereChunked<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, "trackingNo", allTracks, { fulfillMode: "douyin_online" }),
    findWhereChunked<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, "voidedTrackingNos", allTracks, { fulfillMode: "douyin_online" }),
  ]);
  const shipByTrack = new Map<string, ShipmentDoc[]>();
  const seenShipIdsByTrack = new Map<string, Set<string>>();
  const addShipForTrack = (track: string, s: ShipmentDoc) => {
    if (!billItemsByTrack.has(track)) return;
    const seen = seenShipIdsByTrack.get(track) ?? seenShipIdsByTrack.set(track, new Set()).get(track)!;
    if (seen.has(s._id)) return;
    seen.add(s._id);
    pushToMapList(shipByTrack, track, s);
  };
  for (const s of byCurrentTrack) {
    if (s.trackingNo) addShipForTrack(s.trackingNo, s);
  }
  for (const s of byVoidedTrack) {
    for (const vt of s.voidedTrackingNos ?? []) addShipForTrack(vt, s);
  }
  let updatedCount = 0, skippedReversalCount = 0;
  const notFoundTrackingNos: string[] = [], casConflictTrackingNos: string[] = [], skippedOrphanReversalTrackingNos: string[] = [], negativeNetErrors: string[] = [], negativeNetTrackingNos: string[] = [];
  const WB_NET_PREFIX = "wb:";
  const WB_PART_PREFIX = "wbp:";
  const WB_COVERED_PREFIX = "wbc:";
  const WB_SECONDARY_PREFIX = "wbs:";
  const canonicalizeBillPart = (rawPart: string): string => {
    const p = rawPart.trim();
    if (!p) return "";
    const stripped = p.replace(/^csv:/i, "").trim();
    const directId = /^id:(.+)$/i.exec(stripped);
    if (directId?.[1]) return `id:${directId[1].trim()}`;
    const trackId = /^[^|;]+\|id:(.+)$/i.exec(stripped);
    if (trackId?.[1]) return `id:${trackId[1].trim()}`;
    const segs = stripped.split("|").map((x) => x.trim());
    if (segs.length === 4) {
      const occMatch = /#(\d+)$/.exec(segs[3]!);
      const occ = occMatch ? Number(occMatch[1]) : 1;
      const lastClean = segs[3]!.replace(/#\d+$/, "").trim();
      const third = segs[2]!;
      const isInt = (s: string) => /^-?\d+$/.test(s);
      const occSuffix = occ > 1 ? `#${occ}` : "";
      if (isInt(third) && !isInt(lastClean)) {
        return `${segs[0]}|${segs[1]}|${third}|${normalizeCstBillTimeText(lastClean)}${occSuffix}`;
      }
      if (!isInt(third) && isInt(lastClean)) {
        return `${segs[0]}|${segs[1]}|${lastClean}|${normalizeCstBillTimeText(third)}${occSuffix}`;
      }
    }
    return stripped;
  };
  const splitRawParts = (k: string): string[] => {
    const raw = !k.includes(";") ? [k] : k.split(";");
    const cleaned = [...new Set(raw.map((p) => p.trim()).filter(Boolean))];
    return cleaned.length > 0 ? cleaned : [k.trim()];
  };
  const splitParts = (k: string): string[] => {
    const normalized = [...new Set(splitRawParts(k).map(canonicalizeBillPart).filter(Boolean))];
    return normalized.length > 0 ? normalized : [k.trim()];
  };

  interface ShipTrackTask {
    trackingNo: string;
    isPrimaryForTrack: boolean;
    sharedAcrossMultipleShips: boolean;
    billItems: Array<{ key: string; costFen: number }>;
  }
  const tasksByShipId = new Map<string, { ship: ShipmentDoc; trackTasks: ShipTrackTask[] }>();
  for (const [trackingNo, billItems] of billItemsByTrack.entries()) {
    const rawShips = shipByTrack.get(trackingNo);
    if (!rawShips?.length) {
      notFoundTrackingNos.push(trackingNo);
      continue;
    }
    const ships = [...rawShips].sort((a, b) => {
      const aCanc = a.status === "cancelled" ? 1 : 0;
      const bCanc = b.status === "cancelled" ? 1 : 0;
      if (aCanc !== bCanc) return aCanc - bCanc;
      const aVoid = a.trackingNo === trackingNo ? 0 : 1;
      const bVoid = b.trackingNo === trackingNo ? 0 : 1;
      if (aVoid !== bVoid) return aVoid - bVoid;
      return a.packageId.localeCompare(b.packageId);
    });
    for (let shipIdx = 0; shipIdx < ships.length; shipIdx++) {
      const s = ships[shipIdx]!;
      const task = tasksByShipId.get(s._id) ?? tasksByShipId.set(s._id, { ship: s, trackTasks: [] }).get(s._id)!;
      task.trackTasks.push({
        trackingNo,
        isPrimaryForTrack: shipIdx === 0,
        sharedAcrossMultipleShips: ships.length > 1,
        billItems,
      });
    }
  }

  const resolveLegacyOwnerTrack = (curShip: ShipmentDoc, trackTasks: readonly ShipTrackTask[]): string => {
    const candidates = [
      ...(curShip.trackingNo ? [curShip.trackingNo] : []),
      ...(curShip.voidedTrackingNos ?? []),
    ];
    for (const rawKey of curShip.reconciledBillKeys ?? []) {
      for (const rawPart of splitRawParts(rawKey)) {
        const stripped = rawPart.replace(/^csv:/i, "").trim();
        const canonical = canonicalizeBillPart(rawPart);
        for (const cand of candidates) {
          if (rawPart.startsWith(`${cand}|`) || stripped.startsWith(`${cand}|`) || canonical.startsWith(`${cand}|`)) {
            return cand;
          }
        }
      }
    }
    const voidedSet = new Set(curShip.voidedTrackingNos ?? []);
    if (voidedSet.size > 0) {
      const reversingVoided = trackTasks.find(
        (tt) => voidedSet.has(tt.trackingNo) && tt.billItems.reduce((sum, it) => sum + it.costFen, 0) < 0,
      );
      if (reversingVoided) return reversingVoided.trackingNo;
    }
    return curShip.trackingNo ?? curShip.voidedTrackingNos?.[0] ?? trackTasks[0]!.trackingNo;
  };

  const computeBatchForShip = (curShip: ShipmentDoc, trackTasks: readonly ShipTrackTask[]) => {
    const amountByPart: Record<string, number> = { ...(curShip.reconciledBillAmountsByKey ?? {}) };
    const hasStructuredWaybills = Object.keys(amountByPart).some((k) => k.startsWith(WB_NET_PREFIX));
    if (!hasStructuredWaybills && (curShip.reconciledBillKeys?.length ?? 0) > 0) {
      const legacyOwner = resolveLegacyOwnerTrack(curShip, trackTasks);
      const legacyTotal = typeof curShip.reconciledWaybillNetFen === "number"
        ? curShip.reconciledWaybillNetFen
        : (curShip.shippingCostFen ?? 0);
      amountByPart[`${WB_NET_PREFIX}${legacyOwner}`] = legacyTotal;
      const curLedgerNet = typeof curShip.shipFeeLedgerNetFen === "number"
        ? curShip.shipFeeLedgerNetFen
        : (curShip.shippingCostFen ?? 0);
      if (curLedgerNet === 0 && legacyTotal > 0) {
        amountByPart[`${WB_SECONDARY_PREFIX}${legacyOwner}`] = 1;
      }
      for (const rawKey of curShip.reconciledBillKeys ?? []) {
        for (const rawPart of splitRawParts(rawKey)) {
          const p = canonicalizeBillPart(rawPart);
          const knownAmt = typeof amountByPart[p] === "number"
            ? amountByPart[p]
            : (typeof amountByPart[rawPart] === "number" ? amountByPart[rawPart] : undefined);
          if (typeof knownAmt === "number") {
            amountByPart[`${WB_PART_PREFIX}${legacyOwner}|${p}`] = knownAmt;
          } else {
            amountByPart[`${WB_COVERED_PREFIX}${legacyOwner}|${p}`] = 1;
          }
        }
      }
    }

    const newKeys: string[] = [];
    const updatedTracks: string[] = [];
    const overlapTracks: string[] = [];
    const skipReversalTracks: string[] = [];
    const negErrors: Array<{ trackingNo: string; message: string }> = [];
    let anyChanged = false;

    for (const tt of trackTasks) {
      const track = tt.trackingNo;
      const partPrefix = `${WB_PART_PREFIX}${track}|`;
      const covPrefix = `${WB_COVERED_PREFIX}${track}|`;
      const trackInitialCovered = new Set<string>();
      const trackAmountByPart: Record<string, number> = {};
      for (const [k, v] of Object.entries(amountByPart)) {
        if (k.startsWith(partPrefix)) {
          const p = k.slice(partPrefix.length);
          trackInitialCovered.add(p);
          trackAmountByPart[p] = v;
        } else if (k.startsWith(covPrefix)) {
          trackInitialCovered.add(k.slice(covPrefix.length));
        }
      }
      const coveredParts = new Set(trackInitialCovered);
      const trackNewKeys: string[] = [];
      const trackNewAmounts: Record<string, number> = {};
      const trackNewCovered = new Set<string>();
      const existingTotal = typeof amountByPart[`${WB_NET_PREFIX}${track}`] === "number"
        ? amountByPart[`${WB_NET_PREFIX}${track}`]!
        : 0;
      const orderedItems = [...tt.billItems].sort((a, b) => {
        const pa = splitParts(a.key), pb = splitParts(b.key);
        const aSup = trackInitialCovered.size > 0 && pa.length > 1 && [...trackInitialCovered].every((p) => pa.includes(p)) ? 1 : 0;
        const bSup = trackInitialCovered.size > 0 && pb.length > 1 && [...trackInitialCovered].every((p) => pb.includes(p)) ? 1 : 0;
        if (aSup !== bSup) return bSup - aSup;
        return pb.length - pa.length;
      });
      let baseTotal = existingTotal, batchDelta = 0, usedSuperset = false, changed = false, partialOverlapConflict = false;
      for (const item of orderedItems) {
        const rawParts = splitRawParts(item.key);
        const parts = rawParts.map(canonicalizeBillPart);
        if (parts.every((p) => coveredParts.has(p))) continue;
        if (parts.every((p) => !coveredParts.has(p))) {
          batchDelta += item.costFen;
          if (!Number.isSafeInteger(batchDelta) || !Number.isSafeInteger(baseTotal + batchDelta)) {
            throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${track} 累计总运费溢出`);
          }
          if (parts.length === 1) {
            trackAmountByPart[parts[0]!] = item.costFen;
            trackNewAmounts[parts[0]!] = item.costFen;
          }
          for (let i = 0; i < parts.length; i++) {
            coveredParts.add(parts[i]!);
            trackNewCovered.add(parts[i]!);
            trackNewKeys.push(rawParts[i]!);
          }
          changed = true;
        } else if (coveredParts.size > 0 && [...coveredParts].every((p) => parts.includes(p))) {
          baseTotal = item.costFen; batchDelta = 0; usedSuperset = true;
          for (let i = 0; i < parts.length; i++) {
            if (!coveredParts.has(parts[i]!)) {
              coveredParts.add(parts[i]!);
              trackNewCovered.add(parts[i]!);
              trackNewKeys.push(rawParts[i]!);
            }
          }
          changed = true;
        } else {
          const alreadyInParts = parts.filter((p) => coveredParts.has(p));
          const uncoveredIdx = parts.map((p, idx) => (!coveredParts.has(p) ? idx : -1)).filter((idx) => idx >= 0);
          if (alreadyInParts.length > 0 && uncoveredIdx.length > 0 && alreadyInParts.every((p) => typeof trackAmountByPart[p] === "number")) {
            const coveredSum = alreadyInParts.reduce((sum, p) => sum + trackAmountByPart[p]!, 0);
            const uncoveredDelta = item.costFen - coveredSum;
            batchDelta += uncoveredDelta;
            if (!Number.isSafeInteger(batchDelta) || !Number.isSafeInteger(baseTotal + batchDelta)) {
              throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${track} 累计总运费溢出`);
            }
            if (uncoveredIdx.length === 1) {
              const up = parts[uncoveredIdx[0]!]!;
              trackAmountByPart[up] = uncoveredDelta;
              trackNewAmounts[up] = uncoveredDelta;
            }
            for (const idx of uncoveredIdx) {
              coveredParts.add(parts[idx]!);
              trackNewCovered.add(parts[idx]!);
              trackNewKeys.push(rawParts[idx]!);
            }
            changed = true;
          } else {
            partialOverlapConflict = true;
          }
        }
      }
      if (partialOverlapConflict) {
        overlapTracks.push(track);
        continue;
      }
      const trackFinalNet = baseTotal + batchDelta;
      if (!Number.isSafeInteger(trackFinalNet)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${track} 累计总运费溢出`);
      }
      if (trackFinalNet < 0) {
        if (existingTotal === 0 && !usedSuperset && batchDelta < 0 && !tt.billItems.some((it) => it.costFen > 0)) {
          skipReversalTracks.push(track);
        } else {
          negErrors.push({ trackingNo: track, message: `运费账单运单 ${track} 对账后净运费为负：${trackFinalNet}` });
        }
        continue;
      }
      const prevSecondary = amountByPart[`${WB_SECONDARY_PREFIX}${track}`] === 1;
      const nextSecondary = !tt.isPrimaryForTrack;
      if (changed || (tt.sharedAcrossMultipleShips && prevSecondary !== nextSecondary)) {
        amountByPart[`${WB_NET_PREFIX}${track}`] = trackFinalNet;
        if (nextSecondary) amountByPart[`${WB_SECONDARY_PREFIX}${track}`] = 1;
        else delete amountByPart[`${WB_SECONDARY_PREFIX}${track}`];
        for (const [p, amt] of Object.entries(trackNewAmounts)) {
          amountByPart[`${partPrefix}${p}`] = amt;
          if (track === curShip.trackingNo && !(curShip.voidedTrackingNos?.length)) {
            amountByPart[p] = amt;
          }
        }
        for (const p of trackNewCovered) {
          if (typeof amountByPart[`${partPrefix}${p}`] !== "number") {
            amountByPart[`${covPrefix}${p}`] = 1;
          }
        }
        newKeys.push(...trackNewKeys);
        updatedTracks.push(track);
        if (changed) anyChanged = true;
      }
    }

    let totalWaybillNet = 0;
    let ledgerTargetFen = 0;
    for (const [k, v] of Object.entries(amountByPart)) {
      if (!k.startsWith(WB_NET_PREFIX)) continue;
      const t = k.slice(WB_NET_PREFIX.length);
      totalWaybillNet += v;
      if (amountByPart[`${WB_SECONDARY_PREFIX}${t}`] !== 1) {
        ledgerTargetFen += v;
      }
    }
    return {
      anyChanged,
      newKeys,
      updatedTracks,
      totalWaybillNet,
      ledgerTargetFen,
      amountByPart,
      overlapTracks,
      skipReversalTracks,
      negErrors,
    };
  };

  await runBounded([...tasksByShipId.values()], BILL_RECONCILE_CONCURRENCY, async (shipTask) => {
    const s = shipTask.ship;
    const hasSharedTrack = shipTask.trackTasks.some((t) => t.sharedAcrossMultipleShips);
    let committed = false;
    let terminalMeta: {
      overlapTracks: string[];
      skipReversalTracks: string[];
      negErrors: Array<{ trackingNo: string; message: string }>;
    } | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const legacyEntries = await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: s.packageId });
      const step = await db.transaction(async (tx) => {
        const freshShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s._id);
        if (!freshShip) return { kind: "noop" as const, overlapTracks: [] as string[], skipReversalTracks: [] as string[], negErrors: [] as Array<{ trackingNo: string; message: string }> };
        const calc = computeBatchForShip(freshShip, shipTask.trackTasks);
        const currentLedgerNet = typeof freshShip.shipFeeLedgerNetFen === "number"
          ? freshShip.shipFeeLedgerNetFen
          : (freshShip.reconciledBillKeys?.length ? (freshShip.shippingCostFen ?? 0) : 0);
        const needsPrimaryShiftSync = hasSharedTrack && calc.totalWaybillNet >= 0 && (currentLedgerNet !== calc.ledgerTargetFen || freshShip.reconciledWaybillNetFen !== calc.totalWaybillNet);
        if ((!calc.anyChanged || calc.newKeys.length === 0) && !needsPrimaryShiftSync) {
          return { kind: "noop" as const, overlapTracks: calc.overlapTracks, skipReversalTracks: calc.skipReversalTracks, negErrors: calc.negErrors };
        }
        if (!Number.isSafeInteger(calc.totalWaybillNet) || !Number.isSafeInteger(calc.ledgerTargetFen)) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${shipTask.trackTasks.map((t) => t.trackingNo).join("、")} 累计总运费溢出`);
        }
        const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, freshShip.packageId);
        const memoTracks = calc.updatedTracks.length > 0 ? calc.updatedTracks.join("、") : shipTask.trackTasks.map((t) => t.trackingNo).join("、");
        const led = await syncShipFeeLedgerTx(tx, {
          packageId: freshShip.packageId,
          legalEntityId: pkg?.legalEntityId,
          shipFeeLedgerSeq: freshShip.shipFeeLedgerSeq,
          shipFeeLedgerNetFen: freshShip.shipFeeLedgerNetFen,
          targetFen: calc.ledgerTargetFen,
          creditAccount: LEDGER_ACCOUNT_CODES.ASSET_DOUYIN_AR,
          memoBase: `抖店在线寄件运费对账（运单 ${memoTracks}）`,
          nowUtcMs: now,
          legacyEntries,
        });
        const nextReconciledKeys = [...(freshShip.reconciledBillKeys ?? []), ...calc.newKeys];
        await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, freshShip, {
          shippingCostFen: asNonNegativeFen(calc.ledgerTargetFen),
          reconciledBillKeys: nextReconciledKeys,
          reconciledWaybillNetFen: asNonNegativeFen(calc.totalWaybillNet),
          ...(Object.keys(calc.amountByPart).length > 0 ? { reconciledBillAmountsByKey: calc.amountByPart } : {}),
          shipFeeLedgerSeq: led.nextSeq,
          shipFeeLedgerNetFen: led.nextNetFen,
        }, now, "运费对账运单并发冲突");
        return { kind: "updated" as const, overlapTracks: calc.overlapTracks, skipReversalTracks: calc.skipReversalTracks, negErrors: calc.negErrors };
      }).catch((err: unknown) => {
        if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 2) return { kind: "retry" as const };
        throw err;
      });
      if (step.kind === "retry") continue;
      terminalMeta = {
        overlapTracks: step.overlapTracks,
        skipReversalTracks: step.skipReversalTracks,
        negErrors: step.negErrors,
      };
      if (step.kind === "updated") committed = true;
      break;
    }
    if (terminalMeta) {
      for (const t of terminalMeta.overlapTracks) {
        if (!casConflictTrackingNos.includes(t)) casConflictTrackingNos.push(t);
      }
      for (const ne of terminalMeta.negErrors) {
        negativeNetErrors.push(ne.message);
        if (!negativeNetTrackingNos.includes(ne.trackingNo)) negativeNetTrackingNos.push(ne.trackingNo);
      }
      for (const t of terminalMeta.skipReversalTracks) {
        skippedReversalCount++;
        if (!skippedOrphanReversalTrackingNos.includes(t)) skippedOrphanReversalTrackingNos.push(t);
      }
    } else if (!committed) {
      for (const tt of shipTask.trackTasks) {
        if (!casConflictTrackingNos.includes(tt.trackingNo)) casConflictTrackingNos.push(tt.trackingNo);
      }
    }
    if (committed) updatedCount++;
  });
  for (const negTrack of negativeNetTrackingNos) {
    await ensureCriticalAlertTicket(db, {
      _id: `tkt_dy_bill_neg_${negTrack}`,
      userId: "admin",
      role: "weaver",
      type: "other",
      relatedId: negTrack,
      nowUtcMs: now,
      content: `抖店运费账单运单 ${negTrack} 对账后净运费为负，已拦截记账，请核对账单明细后人工处理`,
    });
  }
  if (negativeNetErrors.length > 0 && !params.tolerateNegativeNet) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, negativeNetErrors.join("；"));
  }
  return { updatedCount, notFoundTrackingNos, casConflictTrackingNos, skippedReversalCount, skippedOrphanReversalTrackingNos, negativeNetTrackingNos };
}
