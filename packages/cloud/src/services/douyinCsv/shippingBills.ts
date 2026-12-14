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

export async function reconcileDouyinShippingBills(
  db: DbAdapter, params: { bills: readonly DouyinShippingBillInputRow[]; tolerateNegativeNet?: boolean; nowUtcMs?: number },
): Promise<{
  updatedCount: number; notFoundTrackingNos: string[]; casConflictTrackingNos: string[];
  skippedReversalCount: number; skippedOrphanReversalTrackingNos: string[]; negativeNetTrackingNos: string[];
}> {
  assertBatchArray(params.bills, "运费账单 bills", "运费账单");
  const now = params.nowUtcMs ?? Date.now(), billItemsByTrack = new Map<string, Array<{ key: string; costFen: number }>>(), amtOccByTrack = new Map<string, Map<number, number>>();
  for (let i = 0; i < params.bills.length; i++) {
    const row = params.bills[i];
    if (!isPlainRowObject(row)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行格式非法`);
    const trackingNo = safeTrimStr(row.trackingNo);
    if (!trackingNo) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行运单号不能为空`);
    if (typeof row.totalCostFen !== "number" || !Number.isSafeInteger(row.totalCostFen)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行金额非法：${String(row.totalCostFen)}`);
    let billKey = safeTrimStr(row.billKey);
    if (!billKey) {
      const occMap = amtOccByTrack.get(trackingNo) ?? amtOccByTrack.set(trackingNo, new Map()).get(trackingNo)!;
      const occ = (occMap.get(row.totalCostFen) ?? 0) + 1; occMap.set(row.totalCostFen, occ);
      billKey = `amt:${row.totalCostFen}#${occ}`;
    }
    pushToMapList(billItemsByTrack, trackingNo, { key: billKey, costFen: row.totalCostFen });
  }
  if (billItemsByTrack.size === 0) return { updatedCount: 0, notFoundTrackingNos: [], casConflictTrackingNos: [], skippedReversalCount: 0, skippedOrphanReversalTrackingNos: [], negativeNetTrackingNos: [] };
  const shipByTrack = new Map<string, ShipmentDoc[]>();
  for (const s of await findWhereChunked<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, "trackingNo", [...billItemsByTrack.keys()], { fulfillMode: "douyin_online" })) {
    if (s.trackingNo) pushToMapList(shipByTrack, s.trackingNo, s);
  }
  let updatedCount = 0, skippedReversalCount = 0;
  const notFoundTrackingNos: string[] = [], casConflictTrackingNos: string[] = [], skippedOrphanReversalTrackingNos: string[] = [], negativeNetErrors: string[] = [], negativeNetTrackingNos: string[] = [];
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
  await runBounded([...billItemsByTrack.entries()], BILL_RECONCILE_CONCURRENCY, async ([trackingNo, billItems]) => {
    const rawShips = shipByTrack.get(trackingNo);
    if (!rawShips?.length) { notFoundTrackingNos.push(trackingNo); return; }
    const ships = [...rawShips].sort((a, b) => {
      const aCanc = a.status === "cancelled" ? 1 : 0;
      const bCanc = b.status === "cancelled" ? 1 : 0;
      if (aCanc !== bCanc) return aCanc - bCanc;
      return a.packageId.localeCompare(b.packageId);
    });
    for (let shipIdx = 0; shipIdx < ships.length; shipIdx++) {
      const s = ships[shipIdx]!;
      const isPrimaryShipForTrack = shipIdx === 0;
      const computeDeltaForShip = (curShip: ShipmentDoc) => {
        const initialCovered = new Set((curShip.reconciledBillKeys ?? []).flatMap(splitParts));
        const coveredParts = new Set(initialCovered), newKeys: string[] = [];
        const amountByPart: Record<string, number> = { ...(curShip.reconciledBillAmountsByKey ?? {}) };
        const existingTotal = typeof curShip.reconciledWaybillNetFen === "number"
          ? curShip.reconciledWaybillNetFen
          : (curShip.reconciledBillKeys?.length ? (curShip.shippingCostFen ?? 0) : 0);
        const orderedItems = [...billItems].sort((a, b) => {
          const pa = splitParts(a.key), pb = splitParts(b.key);
          const aSup = initialCovered.size > 0 && pa.length > 1 && [...initialCovered].every((p) => pa.includes(p)) ? 1 : 0;
          const bSup = initialCovered.size > 0 && pb.length > 1 && [...initialCovered].every((p) => pb.includes(p)) ? 1 : 0;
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
            if (!Number.isSafeInteger(batchDelta) || !Number.isSafeInteger(baseTotal + batchDelta)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${trackingNo} 累计总运费溢出`);
            if (parts.length === 1) amountByPart[parts[0]!] = item.costFen;
            for (let i = 0; i < parts.length; i++) { coveredParts.add(parts[i]!); newKeys.push(rawParts[i]!); }
            changed = true;
          } else if (coveredParts.size > 0 && [...coveredParts].every((p) => parts.includes(p))) {
            baseTotal = item.costFen; batchDelta = 0; usedSuperset = true;
            for (let i = 0; i < parts.length; i++) if (!coveredParts.has(parts[i]!)) { coveredParts.add(parts[i]!); newKeys.push(rawParts[i]!); }
            changed = true;
          } else {
            const alreadyInParts = parts.filter((p) => coveredParts.has(p));
            const uncoveredIdx = parts.map((p, idx) => (!coveredParts.has(p) ? idx : -1)).filter((idx) => idx >= 0);
            if (alreadyInParts.length > 0 && uncoveredIdx.length > 0 && alreadyInParts.every((p) => typeof amountByPart[p] === "number")) {
              const coveredSum = alreadyInParts.reduce((sum, p) => sum + amountByPart[p]!, 0);
              const uncoveredDelta = item.costFen - coveredSum;
              batchDelta += uncoveredDelta;
              if (!Number.isSafeInteger(batchDelta) || !Number.isSafeInteger(baseTotal + batchDelta)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${trackingNo} 累计总运费溢出`);
              if (uncoveredIdx.length === 1) amountByPart[parts[uncoveredIdx[0]!]!] = uncoveredDelta;
              for (const idx of uncoveredIdx) { coveredParts.add(parts[idx]!); newKeys.push(rawParts[idx]!); }
              changed = true;
            } else {
              partialOverlapConflict = true;
            }
          }
        }
        return { changed, newKeys, finalNet: baseTotal + batchDelta, batchDelta, usedSuperset, amountByPart, partialOverlapConflict };
      };
      let committed = false, skippedOrNoOp = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const legacyEntries = await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: s.packageId });
        const step = await db.transaction(async (tx) => {
          const freshShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s._id);
          if (!freshShip) return { kind: "noop" as const };
          const calc = computeDeltaForShip(freshShip);
          if (calc.partialOverlapConflict) {
            return { kind: "overlap_conflict" as const };
          }
          const ledgerTargetFen = isPrimaryShipForTrack ? calc.finalNet : 0;
          const currentLedgerNet = typeof freshShip.shipFeeLedgerNetFen === "number" ? freshShip.shipFeeLedgerNetFen : (freshShip.reconciledBillKeys?.length ? (freshShip.shippingCostFen ?? 0) : 0);
          const needsPrimaryShiftSync = ships.length > 1 && calc.finalNet >= 0 && (currentLedgerNet !== ledgerTargetFen || freshShip.reconciledWaybillNetFen !== calc.finalNet);
          if ((!calc.changed || calc.newKeys.length === 0) && !needsPrimaryShiftSync) {
            return { kind: "noop" as const };
          }
          if (!Number.isSafeInteger(calc.finalNet)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${trackingNo} 累计总运费溢出`);
          if (calc.finalNet < 0) {
            const curExistingTotal = typeof freshShip.reconciledWaybillNetFen === "number" ? freshShip.reconciledWaybillNetFen : (freshShip.reconciledBillKeys?.length ? (freshShip.shippingCostFen ?? 0) : 0);
            if (curExistingTotal === 0 && !calc.usedSuperset && calc.batchDelta < 0 && !billItems.some((it) => it.costFen > 0)) return { kind: "skip_reversal" as const };
            return { kind: "neg_error" as const, message: `运费账单运单 ${trackingNo} 对账后净运费为负：${calc.finalNet}` };
          }
          const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, freshShip.packageId);
          const led = await syncShipFeeLedgerTx(tx, {
            packageId: freshShip.packageId,
            legalEntityId: pkg?.legalEntityId,
            shipFeeLedgerSeq: freshShip.shipFeeLedgerSeq,
            shipFeeLedgerNetFen: freshShip.shipFeeLedgerNetFen,
            targetFen: ledgerTargetFen,
            creditAccount: LEDGER_ACCOUNT_CODES.ASSET_DOUYIN_AR,
            memoBase: `抖店在线寄件运费对账（运单 ${trackingNo}）`,
            nowUtcMs: now,
            legacyEntries,
          });
          const nextReconciledKeys = [...(freshShip.reconciledBillKeys ?? []), ...calc.newKeys];
          await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, freshShip, {
            shippingCostFen: asNonNegativeFen(ledgerTargetFen),
            reconciledBillKeys: nextReconciledKeys,
            reconciledWaybillNetFen: asNonNegativeFen(calc.finalNet),
            ...(Object.keys(calc.amountByPart).length > 0 ? { reconciledBillAmountsByKey: calc.amountByPart } : {}),
            shipFeeLedgerSeq: led.nextSeq,
            shipFeeLedgerNetFen: led.nextNetFen,
          }, now, "运费对账运单并发冲突");
          return { kind: "updated" as const };
        }).catch((err: unknown) => {
          if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 2) return { kind: "retry" as const };
          throw err;
        });
        if (step.kind === "updated") { committed = true; break; }
        if (step.kind === "overlap_conflict") {
          if (!casConflictTrackingNos.includes(trackingNo)) casConflictTrackingNos.push(trackingNo);
          skippedOrNoOp = true;
          break;
        }
        if (step.kind === "neg_error") {
          negativeNetErrors.push(step.message);
          if (!negativeNetTrackingNos.includes(trackingNo)) negativeNetTrackingNos.push(trackingNo);
          skippedOrNoOp = true;
          break;
        }
        if (step.kind === "skip_reversal") {
          skippedReversalCount++;
          if (!skippedOrphanReversalTrackingNos.includes(trackingNo)) skippedOrphanReversalTrackingNos.push(trackingNo);
          skippedOrNoOp = true;
          break;
        }
        if (step.kind === "noop") { skippedOrNoOp = true; break; }
      }
      if (committed) updatedCount++;
      else if (!skippedOrNoOp && !casConflictTrackingNos.includes(trackingNo)) casConflictTrackingNos.push(trackingNo);
    }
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
