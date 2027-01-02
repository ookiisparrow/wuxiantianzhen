import { AppError, COLLECTIONS, DAY_MS, ERROR_CODES, LEDGER_ACCOUNT_CODES, PACKAGE_STATUS_GROUPS, ZERO_FEN, addFen, asFen, asPackageId, asPhotoReviewId, cstMonthBounds, formatDoudianAddressAlias, normalizeProvinceBase, tryInferRegionFromProvince } from "@wxtz/shared";
import type { AddressDoc, AddressId, Fen, LedgerEntryDoc, OrderPackageDoc, PackageId, PhotoReviewDoc, RefundDoc, RegionCode, ShipmentDoc, ShippingMode, UserDoc, UserId, WeaverCompletedStockQcView, WeaverDashboardFunnelView, WeaverIncomeEntryView, WeaverReturnPayoutStage, WeaverStarterKitView, WeaverStockDoc, WeaverStockQcReviewStatus, YarnCatalogDoc, YarnClaimDoc, YarnClaimId } from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress, saveUserAddressNormalized } from "../kit/address.ts";
import { getDefaultSampleWarehouseAddress, getTypedConfig, type KnownSystemConfigMap, type WarehouseAddressValue } from "../kit/config.ts";
import { findWhereChunked, getManyByIds } from "../kit/db.ts";
import type { DbAdapter } from "../kit/db.ts";
import { revertPendingOffersAndAlertDirtyAddress } from "../kit/doudian.ts";
import { dispatchOfferId, recruitFunnelId, shipmentId, weaverAccountId, weaverStockId } from "../kit/ids.ts";
import { hasActiveAftersaleFreeze, sumPackageCraftFen } from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";

type Db = DbAdapter;
type Rev = PhotoReviewDoc;
export interface WeaverSaveAddressInput {
  addressId?: AddressId; contactName: string; contactPhone: string;
  province: string; city: string; district: string; detail: string; isDefault: boolean;
}
export interface WeaverDashboardRawPackage {
  pkg: OrderPackageDoc; shipment?: ShipmentDoc; offerExpireAt?: number;
  photoManualCheck?: boolean;
  latestRejectPartTags?: string[]; latestRejectReason?: string;
  stockQcReviewStatus?: WeaverStockQcReviewStatus;
  stockQcRejectPartTags?: string[]; stockQcRejectReason?: string;
}
export interface WeaverDashboardRawData {
  defaultAddress: AddressDoc | null; funnel: WeaverDashboardFunnelView | null;
  account: { payableBalanceFen: Fen; pendingConfirmFen: Fen; monthEarnedFen: Fen };
  incomeEntries: WeaverIncomeEntryView[]; starterKit: WeaverStarterKitView | null;
  yarnSummary: { redeemableSkeins: number; minShipSkeins: number; savedYarnDraft: Record<string, number> };
  baseYarns: YarnCatalogDoc[]; packages: WeaverDashboardRawPackage[]; yarnClaims: YarnClaimDoc[];
  recentCompletedStockQc: WeaverCompletedStockQcView[];
}
const DEFAULT_SELF_SHIP_REIMB_FEN: Fen = asFen(500), DEFAULT_YARN_SHIP_FEE_FEN: Fen = asFen(250), FALLBACK_SKEIN_UNIT_FEN = 500;
const WEAVER_ACTIVE_AND_SIGNED_STATUSES = [...PACKAGE_STATUS_GROUPS.WEAVER_PRE_SHIP_ACTIVE, "cancelled_made", "signed"] as const;
const WEAVER_PRE_SHIP_ACTIVE_SET: ReadonlySet<OrderPackageDoc["status"]> = new Set(PACKAGE_STATUS_GROUPS.WEAVER_PRE_SHIP_ACTIVE);
const WEAVER_POST_SIGNED_INCOME_STATUSES = ["settled_ready", "settled", "lost_compensated"] as const;
const WEAVER_MONTH_POST_SIGNED_AND_RETURNED_STATUSES = ["settled_ready", "settled", "lost_compensated", "returned"] as const;
const WEAVER_INCOME_DISPLAY_LIMIT = 12;
const RECENT_COMPLETED_STOCK_QC_WINDOW_MS = 7 * DAY_MS;
const RECENT_COMPLETED_STOCK_QC_LIMIT = 10;
const SYSTEM_CANCEL_REVIEW_DECIDERS = new Set(["system_pkg_cancelled", "system_douyin_refund"]);
const PRE_CANCEL_CLOSE_REVIEW_REASONS = new Set(["关联订单包已取消", "抖店退单取消", "买家退款取消订单"]);
const isKeptStockQcRejection = (rev: Rev, pendingStockQcAt: number): boolean => {
  if (rev.status !== "rejected") return false;
  if (rev.finalDecisionBy && SYSTEM_CANCEL_REVIEW_DECIDERS.has(rev.finalDecisionBy)) return false;
  if (!rev.rejectPartTags?.length && rev.rejectReason && PRE_CANCEL_CLOSE_REVIEW_REASONS.has(rev.rejectReason)) return false;
  if (rev.decidedAt !== undefined && rev.decidedAt > pendingStockQcAt) return true;
  return rev.createdAt >= pendingStockQcAt && (rev.decidedAt ?? rev.createdAt) >= pendingStockQcAt;
};
const hasNetRestockedUnitsForPkg = (stockDoc: WeaverStockDoc | undefined, pkgId: PackageId): boolean => {
  if (!stockDoc) return false;
  const credited = stockDoc.creditedByPkg?.[pkgId] ?? stockDoc.items.filter((i) => i.sourcePkgId === pkgId).length;
  const clawed = stockDoc.clawedBackByPkg?.[pkgId] ?? 0;
  const debt = stockDoc.clawbackDebtByPkg?.[pkgId] ?? 0;
  return credited > clawed + debt;
};
const formatPkgTitle = (p: OrderPackageDoc): string =>
  p.itemsSnapshot.length > 1
    ? p.itemsSnapshot.map((it) => `${it.skuName || it.skuCode || "手工挂件"}${it.qty > 1 ? `×${it.qty}` : ""}`).join(" + ")
    : p.itemsSnapshot[0]?.skuName || p.itemsSnapshot[0]?.skuCode || "手工挂件";
const compareAsciiId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const UNSAFE_PKG_ID_RE = /[\s/?#%\\\x00-\x1f\x7f]|\.\./;
const FORBIDDEN_PKG_IDS = new Set([".", "..", "__proto__", "constructor", "prototype"]);
function tryAsPackageId(raw: string | undefined): PackageId | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || FORBIDDEN_PKG_IDS.has(trimmed) || UNSAFE_PKG_ID_RE.test(trimmed)) return null;
  return asPackageId(trimmed);
}
const sumCraft = (list: readonly OrderPackageDoc[]): Fen => list.reduce((s, p) => addFen(s, sumPackageCraftFen(p)), ZERO_FEN);
function sumLedgerPayableCredit(entry: LedgerEntryDoc | undefined, weaverId: string): number {
  if (!entry) return 0;
  let total = 0;
  for (const line of entry.lines) {
    if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE && line.subAccountId === weaverId) {
      total += (line.creditFen as number) - (line.debitFen as number);
    }
  }
  return total > 0 && Number.isSafeInteger(total) ? total : 0;
}
function allocateReturnedPayablePaidFen(
  entries: Iterable<LedgerEntryDoc>,
  weaverId: string,
  pkgStatusById: ReadonlyMap<string, OrderPackageDoc["status"]>,
): Map<string, number> {
  type CreditTranche = {
    entryId: string; createdAt: number; eventType: LedgerEntryDoc["eventType"];
    bizId?: string; totalFen: number; remainingFen: number; entityKey: string;
  };
  type DebitEvent = {
    entryId: string; createdAt: number; rawEntity?: string; entityKey: string; remainingFen: number;
  };
  const credits: CreditTranche[] = [];
  const debits: DebitEvent[] = [];
  for (const entry of entries) {
    const rawEntity = entry.legalEntityId?.trim() || undefined;
    const entityKey = rawEntity ?? "sole_prop";
    for (const line of entry.lines) {
      if (line.accountCode !== LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE || line.subAccountId !== weaverId) continue;
      const delta = (line.creditFen as number) - (line.debitFen as number);
      if (delta < 0) {
        debits.push({ entryId: entry._id, createdAt: entry.createdAt, rawEntity, entityKey, remainingFen: -delta });
      } else if (delta > 0) {
        credits.push({
          entryId: entry._id, createdAt: entry.createdAt, eventType: entry.eventType,
          bizId: entry.bizId, totalFen: delta, remainingFen: delta, entityKey,
        });
      }
    }
  }
  const byTimeAndId = (a: { createdAt: number; entryId: string }, b: { createdAt: number; entryId: string }) =>
    a.createdAt - b.createdAt || a.entryId.localeCompare(b.entryId);
  credits.sort(byTimeAndId);
  debits.sort(byTimeAndId);
  const isNormalPkgCredit = (c: CreditTranche): boolean => c.eventType === "pkg_accrue" || c.eventType === "loss_comp";
  const isPayoutEligibleStatus = (st: OrderPackageDoc["status"] | undefined): boolean =>
    st !== undefined && (PACKAGE_STATUS_GROUPS.PAYOUT_ELIGIBLE as readonly OrderPackageDoc["status"][]).includes(st);
  const applyTier = (d: DebitEvent, predicate: (c: CreditTranche) => boolean): void => {
    if (d.remainingFen <= 0) return;
    const candidates = credits.filter((c) =>
      c.remainingFen > 0 && c.createdAt <= d.createdAt && (!d.rawEntity || c.entityKey === d.entityKey) && predicate(c),
    );
    if (!d.rawEntity) {
      candidates.sort((a, b) => (a.entityKey === "sole_prop" ? 0 : 1) - (b.entityKey === "sole_prop" ? 0 : 1) || byTimeAndId(a, b));
    }
    for (const c of candidates) {
      if (d.remainingFen <= 0) break;
      const take = Math.min(d.remainingFen, c.remainingFen);
      c.remainingFen -= take;
      d.remainingFen -= take;
    }
  };
  for (const d of debits) {
    applyTier(d, (c) => isNormalPkgCredit(c) && (c.bizId ? pkgStatusById.get(c.bizId) : undefined) === "settled");
    applyTier(d, (c) => !(isNormalPkgCredit(c) && isPayoutEligibleStatus(c.bizId ? pkgStatusById.get(c.bizId) : undefined)));
    applyTier(d, () => true);
  }
  const paidByReturnPkg = new Map<string, number>();
  for (const c of credits) {
    const paid = c.totalFen - c.remainingFen;
    if (paid > 0 && c.bizId && (c.eventType === "return_advance" || c.eventType === "return_resale_balance")) {
      paidByReturnPkg.set(c.bizId, (paidByReturnPkg.get(c.bizId) ?? 0) + paid);
    }
  }
  return paidByReturnPkg;
}
async function readInt<K extends keyof KnownSystemConfigMap>(db: Db, section: K, field: keyof KnownSystemConfigMap[K] & string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw: unknown = (await getTypedConfig(db, section))[field];
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= min && raw <= max ? raw : fallback;
}
const getSkeinUnitFen = async (db: Db, defaultUnitFen = FALLBACK_SKEIN_UNIT_FEN) => asFen(await readInt(db, "yarn", "skeinRedeemUnitFen", defaultUnitFen, 1));
const saveWeaverAddr = (db: Db, u: UserDoc, addr: WeaverSaveAddressInput, nowUtcMs: number) => saveUserAddressNormalized(db, {
  ownerUserId: u._id, type: "weaver_send", prevDefaultAddrId: u.defaultSendAddrId, nowUtcMs, ...addr,
});
export async function assertWeaverPackageReadyForSubmit(db: Db, u: UserDoc, packageId: PackageId, expectedStatus: "making" | "awaiting_seal", errMsg: string, hasTrackingNo: boolean, sealingNow: boolean) {
  const pkg = await db.get(COLLECTIONS.ORDER_PACKAGES, packageId);
  const isKeptStockQc = expectedStatus === "making" && Boolean(pkg && pkg.status === "cancelled_made" && pkg.pendingStockQcAt);
  if (!pkg || pkg.assignedWeaverId !== u._id || (!isKeptStockQc && pkg.status !== expectedStatus)) throw new AppError(ERROR_CODES.FORBIDDEN, errMsg);
  if (!isKeptStockQc && hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可封袋发货");
  if (sealingNow && pkg.channel === "mp_wechat" && u.shippingMode === "self_dropoff" && !hasTrackingNo) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "自寄模式封袋发货必须填写快递单号");
  return { standardSelfShipReimbFen: u.shippingMode === "self_dropoff" && hasTrackingNo ? asFen(await readInt(db, "payment", "selfShipReimbFen", DEFAULT_SELF_SHIP_REIMB_FEN, 0)) : undefined };
}
export async function resolveRecruitActiveRegions(db: Db): Promise<readonly RegionCode[]> {
  const { activeRecruitRegions: cfgRegions } = await getTypedConfig(db, "recruit");
  return Array.isArray(cfgRegions) && cfgRegions.length > 0 ? cfgRegions : ["jzh"] as const;
}
export async function assertWeaverInTrialMakeStage(db: Db, userId: UserId) {
  const curFunnel = await db.get(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(userId));
  if (!curFunnel || curFunnel.stage !== "trial_make") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前不在考级试钩拍照阶段");
}
export async function scheduleWeaverSampleShipment<TRes extends object>(
  db: Db, u: UserDoc, parsed: { mode: ShippingMode; pickupWindow?: string; trackingNo?: string; senderAddressInput?: WeaverSaveAddressInput }, nowUtcMs: number,
  submitSample: (args: { userId: UserId; mode: ShippingMode; senderAddress?: AddressDoc; receiverAddress: WarehouseAddressValue; pickupWindow?: string; trackingNo?: string; nowUtcMs: number }) => Promise<TRes>,
) {
  const curFunnel = await db.get(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(u._id));
  if (!curFunnel || curFunnel.stage !== "sample_inspect") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前不在实物小样寄送阶段");
  let receiverAddress = await getDefaultSampleWarehouseAddress(db);
  if (process.env.NODE_ENV !== "production") {
    const whCfg = await getTypedConfig(db, "warehouse");
    const customDetail = typeof whCfg.detail === "string" && whCfg.detail.trim() ? whCfg.detail.trim() : undefined, customFull = typeof whCfg.fullAddress === "string" && whCfg.fullAddress.trim() ? whCfg.fullAddress.trim() : undefined;
    if (customDetail || customFull) receiverAddress = { ...receiverAddress, ...(customDetail ? { detail: customDetail } : {}), ...(customFull ? { fullAddress: customFull } : {}) };
  }
  let senderAddress: AddressDoc | undefined;
  if (parsed.mode === "auto_pickup") {
    senderAddress = parsed.senderAddressInput ? (await saveWeaverAddr(db, u, parsed.senderAddressInput, nowUtcMs)).address : (await resolveDefaultWeaverSendAddress(db, u)) ?? undefined;
    if (!senderAddress) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "预约上门取件须先填写取件家庭住址");
  }
  const res = await submitSample({ userId: u._id, mode: parsed.mode, senderAddress, receiverAddress, pickupWindow: parsed.pickupWindow, trackingNo: parsed.trackingNo, nowUtcMs });
  return { ...res, ...(senderAddress ? { addressId: senderAddress._id } : {}) };
}
export async function resolveLegalContractVersion(db: Db) {
  const raw: unknown = (await getTypedConfig(db, "legal")).contractVersion;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}
export async function loadWeaverDashboardData(
  db: Db, u: UserDoc, now: number,
  computeSkeins: (yarnPoolBalanceFen: number, skeinUnitFen: Fen) => number,
  defaultSkeinUnitFen = FALLBACK_SKEIN_UNIT_FEN,
): Promise<WeaverDashboardRawData> {
  const { startUtcMs: monthStart, endUtcMs: nextMonthStart } = cstMonthBounds(now);
  const [
    account, funnel, activeAndSignedPkgs, yarnClaims, baseYarns, skeinUnitFen, minShipSkeins, defaultAddress,
    monthPostSignedAndReturnedPkgs, payeeLedgers, subLedgers,
  ] = await Promise.all([
    db.get(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(u._id)), db.get(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(u._id)),
    db.findWhere(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: u._id, status: { $in: WEAVER_ACTIVE_AND_SIGNED_STATUSES } }),
    db.findWhere(COLLECTIONS.YARN_CLAIMS, { weaverId: u._id }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: 50 }),
    db.findWhere(COLLECTIONS.YARN_CATALOG, { status: "active" }),
    getSkeinUnitFen(db, defaultSkeinUnitFen), readInt(db, "yarn", "minShipSkeins", 3, 1, 100), resolveDefaultWeaverSendAddress(db, u),
    db.findWhere(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: u._id, status: { $in: WEAVER_MONTH_POST_SIGNED_AND_RETURNED_STATUSES }, updatedAt: { $gte: monthStart } }, undefined, { orderBy: { field: "updatedAt", direction: "desc" } }),
    db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { payeeId: u._id }),
    db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { subAccountIds: u._id }),
  ]);
  const completedStockCutoff = now - RECENT_COMPLETED_STOCK_QC_WINDOW_MS;
  const rawPackages: OrderPackageDoc[] = [], keptStockPkgs: OrderPackageDoc[] = [], completedStockCandidatePkgs: OrderPackageDoc[] = [], allSignedPkgs: OrderPackageDoc[] = [];
  for (const p of activeAndSignedPkgs) {
    if (p.status === "signed") allSignedPkgs.push(p);
    else if (p.status === "cancelled_made") {
      if (p.pendingStockQcAt) keptStockPkgs.push(p);
      else if (p.updatedAt >= completedStockCutoff && (!p.aftersaleState || p.aftersaleState === "resolved")) completedStockCandidatePkgs.push(p);
    } else if (WEAVER_PRE_SHIP_ACTIVE_SET.has(p.status)) rawPackages.push(p);
  }
  const monthPostSignedPkgs: OrderPackageDoc[] = [], monthUpdatedReturnedPkgs: OrderPackageDoc[] = [];
  for (const p of monthPostSignedAndReturnedPkgs) {
    if (p.status === "returned") monthUpdatedReturnedPkgs.push(p);
    else monthPostSignedPkgs.push(p);
  }
  const recentPostSignedPkgs = monthPostSignedPkgs.length >= WEAVER_INCOME_DISPLAY_LIMIT
    ? monthPostSignedPkgs
    : await db.findWhere(
        COLLECTIONS.ORDER_PACKAGES,
        { assignedWeaverId: u._id, status: { $in: WEAVER_POST_SIGNED_INCOME_STATUSES } },
        undefined,
        { orderBy: { field: "updatedAt", direction: "desc" }, limit: WEAVER_INCOME_DISPLAY_LIMIT },
      );
  let packages = [...rawPackages, ...keptStockPkgs];
  const makingPkgs = packages.filter((p) => p.status === "making"), activeMakingPkgs = makingPkgs.filter((p) => !hasActiveAftersaleFreeze(p)), headMaking = makingPkgs.find((p) => p.queueSeq === 1);
  const hasUnsealedHead = packages.some((p) => (p.status === "photo_review" || p.status === "awaiting_seal") && !hasActiveAftersaleFreeze(p));
  if ((headMaking && hasActiveAftersaleFreeze(headMaking)) || (!hasUnsealedHead && activeMakingPkgs.length > 0 && !activeMakingPkgs.some((p) => p.queueSeq === 1))) {
    await compactWeaverQueue(db, u._id, now);
    packages = [...(await db.findWhere(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: u._id, status: { $in: PACKAGE_STATUS_GROUPS.WEAVER_PRE_SHIP_ACTIVE } })), ...keptStockPkgs];
  }
  packages.sort((a, b) => (a.queueSeq ?? 999) - (b.queueSeq ?? 999));
  const readyShipIds = packages.filter((p) => p.status === "ready_to_ship").map((p) => shipmentId(p._id)), offerIds = packages.filter((p) => p.status === "offered" && p.attemptCount > 0).map((p) => dispatchOfferId(p._id, p.attemptCount)), makingPkgIds = packages.filter((p) => p.status === "making").map((p) => p._id), photoReviewPkgIds = packages.filter((p) => p.status === "photo_review").map((p) => p._id);
  const keptStockPkgIds = keptStockPkgs.map((p) => p._id);
  const completedStockCandidateIds = completedStockCandidatePkgs.map((p) => p._id);
  const [shipMap, offerMap, rejectedReviews, needsAdminReviews, keptStockReviews, completedStockReviews, portfolioRev, trialRev, sampleWarehouse] = await Promise.all([
    getManyByIds(db, COLLECTIONS.SHIPMENTS, readyShipIds),
    getManyByIds(db, COLLECTIONS.DISPATCH_OFFERS, offerIds),
    findWhereChunked(db, COLLECTIONS.PHOTO_REVIEWS, "targetId", makingPkgIds, { scene: "shipment_qc", status: "rejected" }),
    findWhereChunked(db, COLLECTIONS.PHOTO_REVIEWS, "targetId", photoReviewPkgIds, { scene: "shipment_qc", status: "needs_admin" }),
    findWhereChunked(db, COLLECTIONS.PHOTO_REVIEWS, "targetId", keptStockPkgIds, { scene: "shipment_qc" }),
    findWhereChunked(db, COLLECTIONS.PHOTO_REVIEWS, "targetId", completedStockCandidateIds, { scene: "shipment_qc", status: { $in: ["approved", "archived_skip"] } }),
    funnel && (funnel.portfolioReviewId || (funnel.stage === "apply_entry" && funnel.portfolioAttempts > 0)) ? db.get(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(funnel.portfolioReviewId ?? `rev_portfolio_${u._id}_${funnel.portfolioAttempts}`)) : undefined,
    funnel?.trialReviewId ? db.get(COLLECTIONS.PHOTO_REVIEWS, funnel.trialReviewId) : undefined,
    funnel ? getDefaultSampleWarehouseAddress(db).catch((err: unknown) => {
      console.warn("[cloud:weaverPortalService] sampleWarehouse unavailable:", err instanceof Error ? err.message : String(err));
      return null;
    }) : null,
  ]);
  const latestRejectByPkgId = new Map<string, Rev>();
  for (const rev of rejectedReviews) { const prev = latestRejectByPkgId.get(rev.targetId); if (!prev || (rev.decidedAt ?? rev.createdAt) > (prev.decidedAt ?? prev.createdAt)) latestRejectByPkgId.set(rev.targetId, rev); }
  const manualCheckPkgIds = new Set<string>(needsAdminReviews.map((r) => r.targetId));
  const keptStockRevsByPkgId = new Map<string, Rev[]>();
  for (const rev of keptStockReviews) {
    if (rev.weaverId !== u._id) continue;
    const list = keptStockRevsByPkgId.get(rev.targetId);
    if (list) list.push(rev);
    else keptStockRevsByPkgId.set(rev.targetId, [rev]);
  }
  const latestApprovedAtByCompletedPkgId = new Map<string, number>();
  for (const rev of completedStockReviews) {
    if (rev.weaverId !== u._id) continue;
    const approvedAt = rev.decidedAt ?? rev.createdAt;
    if (approvedAt < completedStockCutoff) continue;
    const prev = latestApprovedAtByCompletedPkgId.get(rev.targetId);
    if (prev === undefined || approvedAt > prev) latestApprovedAtByCompletedPkgId.set(rev.targetId, approvedAt);
  }
  const completedStockApprovedPkgs = completedStockCandidatePkgs.filter((p) => latestApprovedAtByCompletedPkgId.has(p._id));
  const completedStockDocIds = [...new Set(
    completedStockApprovedPkgs.flatMap((p) => p.itemsSnapshot.map((it) => weaverStockId(u._id, it.skuCode))),
  )];
  const completedStockMap = completedStockDocIds.length > 0
    ? await getManyByIds<WeaverStockDoc>(db, COLLECTIONS.WEAVER_STOCK, completedStockDocIds)
    : new Map<string, WeaverStockDoc>();
  const recentCompletedStockQc: WeaverCompletedStockQcView[] = completedStockApprovedPkgs
    .flatMap((p) => {
      const approvedAt = latestApprovedAtByCompletedPkgId.get(p._id);
      if (approvedAt === undefined) return [];
      const hasNetStock = p.itemsSnapshot.some((it) => hasNetRestockedUnitsForPkg(completedStockMap.get(weaverStockId(u._id, it.skuCode)), p._id));
      if (!hasNetStock) return [];
      return [{
        packageId: p._id,
        title: formatPkgTitle(p),
        qty: p.itemsSnapshot.reduce((s, it) => s + it.qty, 0),
        approvedAt,
      }];
    })
    .sort((a, b) => b.approvedAt - a.approvedAt || compareAsciiId(a.packageId, b.packageId))
    .slice(0, RECENT_COMPLETED_STOCK_QC_LIMIT);
  const packagesForClient: WeaverDashboardRawPackage[] = packages.map((p) => {
    const shipment = p.status === "ready_to_ship" ? shipMap.get(shipmentId(p._id)) : undefined;
    const off = p.status === "offered" && p.attemptCount > 0 ? offerMap.get(dispatchOfferId(p._id, p.attemptCount)) : undefined;
    const rej = p.status === "making" ? latestRejectByPkgId.get(p._id) : undefined;
    let stockQcReviewStatus: WeaverStockQcReviewStatus | undefined;
    let stockQcRejectPartTags: string[] | undefined;
    let stockQcRejectReason: string | undefined;
    if (p.status === "cancelled_made" && p.pendingStockQcAt) {
      const pkgRevs = keptStockRevsByPkgId.get(p._id) ?? [];
      const boundOpen = p.pendingStockQcReviewId
        ? pkgRevs.find((r) => r._id === p.pendingStockQcReviewId && (r.status === "pending" || r.status === "needs_admin"))
        : undefined;
      const openRev = boundOpen ?? pkgRevs
        .filter((r) => r.status === "pending" || r.status === "needs_admin")
        .sort((a, b) => b.createdAt - a.createdAt || compareAsciiId(b._id, a._id))[0];
      if (openRev) {
        stockQcReviewStatus = openRev.status === "needs_admin" ? "needs_admin" : "pending";
      } else {
        const latestStockRej = pkgRevs
          .filter((r) => isKeptStockQcRejection(r, p.pendingStockQcAt!))
          .sort((a, b) => (b.decidedAt ?? b.createdAt) - (a.decidedAt ?? a.createdAt) || b.createdAt - a.createdAt || compareAsciiId(b._id, a._id))[0];
        if (latestStockRej) {
          stockQcReviewStatus = "rejected";
          if (latestStockRej.rejectPartTags?.length) stockQcRejectPartTags = latestStockRej.rejectPartTags;
          if (latestStockRej.rejectReason) stockQcRejectReason = latestStockRej.rejectReason;
        }
      }
    }
    const isManualCheck = (p.status === "photo_review" && manualCheckPkgIds.has(p._id)) || stockQcReviewStatus === "needs_admin";
    return {
      pkg: p,
      ...(shipment ? { shipment } : {}),
      ...(off ? { offerExpireAt: off.expireAt } : {}),
      ...(isManualCheck ? { photoManualCheck: true } : {}),
      ...(rej?.rejectPartTags?.length ? { latestRejectPartTags: rej.rejectPartTags } : {}),
      ...(rej?.rejectReason ? { latestRejectReason: rej.rejectReason } : {}),
      ...(stockQcReviewStatus ? { stockQcReviewStatus } : {}),
      ...(stockQcRejectPartTags?.length ? { stockQcRejectPartTags } : {}),
      ...(stockQcRejectReason ? { stockQcRejectReason } : {}),
    };
  });
  const dedupWeaverLedgers = new Map<string, LedgerEntryDoc>();
  for (const e of [...payeeLedgers, ...subLedgers]) dedupWeaverLedgers.set(e._id, e);
  const returnLedgerAggByPkgId = new Map<PackageId, { totalFen: number; monthFen: number; hasResaleBalance: boolean; latestAt: number }>();
  for (const entry of dedupWeaverLedgers.values()) {
    if (entry.eventType !== "return_advance" && entry.eventType !== "return_resale_balance") continue;
    const pid = tryAsPackageId(entry.bizId);
    if (!pid) continue;
    const credit = sumLedgerPayableCredit(entry, u._id);
    if (credit <= 0) continue;
    const cur = returnLedgerAggByPkgId.get(pid) ?? { totalFen: 0, monthFen: 0, hasResaleBalance: false, latestAt: 0 };
    cur.totalFen += credit;
    if (entry.createdAt >= monthStart && entry.createdAt < nextMonthStart) cur.monthFen += credit;
    if (entry.eventType === "return_resale_balance") cur.hasResaleBalance = true;
    if (entry.createdAt > cur.latestAt) cur.latestAt = entry.createdAt;
    returnLedgerAggByPkgId.set(pid, cur);
  }
  const sortedReturnEntries = [...returnLedgerAggByPkgId.entries()]
    .sort((a, b) => b[1].latestAt - a[1].latestAt || compareAsciiId(a[0], b[0]));
  const validReturnById = new Map<PackageId, OrderPackageDoc>();
  const checkedReturnIds = new Set<PackageId>();
  for (const p of monthUpdatedReturnedPkgs) {
    if (returnLedgerAggByPkgId.has(p._id)) {
      validReturnById.set(p._id, p);
      checkedReturnIds.add(p._id);
    }
  }
  const initialFetchIds = [...new Set<PackageId>([
    ...sortedReturnEntries.slice(0, WEAVER_INCOME_DISPLAY_LIMIT).map(([pid]) => pid),
    ...sortedReturnEntries.filter(([, agg]) => agg.monthFen > 0).map(([pid]) => pid),
  ])].filter((pid) => !checkedReturnIds.has(pid));
  const recordReturnBatch = (ids: readonly PackageId[], fetched: ReadonlyMap<string, OrderPackageDoc>) => {
    for (const pid of ids) {
      checkedReturnIds.add(pid);
      const pkg = fetched.get(pid);
      if (pkg && pkg.status === "returned" && pkg.assignedWeaverId === u._id) validReturnById.set(pkg._id, pkg);
    }
  };
  if (initialFetchIds.length > 0) recordReturnBatch(initialFetchIds, await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, initialFetchIds));
  let validRecentCount = 0;
  for (let idx = 0; idx < sortedReturnEntries.length && validRecentCount < WEAVER_INCOME_DISPLAY_LIMIT; ) {
    const pid = sortedReturnEntries[idx]![0];
    if (checkedReturnIds.has(pid)) {
      if (validReturnById.has(pid)) validRecentCount++;
      idx++;
      continue;
    }
    const batch: PackageId[] = [];
    for (let j = idx; j < sortedReturnEntries.length && batch.length < WEAVER_INCOME_DISPLAY_LIMIT; j++) {
      const cand = sortedReturnEntries[j]![0];
      if (!checkedReturnIds.has(cand)) batch.push(cand);
    }
    recordReturnBatch(batch, await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, batch));
  }
  const validReturnPkgs = [...validReturnById.values()];
  const nonReturnMonthById = new Map<string, OrderPackageDoc>();
  for (const p of [...monthPostSignedPkgs, ...allSignedPkgs, ...recentPostSignedPkgs]) nonReturnMonthById.set(p._id, p);
  let monthEarnedFen: Fen = ZERO_FEN;
  for (const p of nonReturnMonthById.values()) {
    const ts = p.signedAt ?? p.updatedAt;
    if (ts >= monthStart && ts < nextMonthStart) monthEarnedFen = addFen(monthEarnedFen, sumPackageCraftFen(p));
  }
  for (const p of validReturnPkgs) {
    const agg = returnLedgerAggByPkgId.get(p._id);
    if (agg && agg.monthFen > 0) monthEarnedFen = addFen(monthEarnedFen, asFen(agg.monthFen));
  }
  const incomeCandidateById = new Map<string, OrderPackageDoc>();
  for (const p of [...recentPostSignedPkgs, ...allSignedPkgs, ...validReturnPkgs]) incomeCandidateById.set(p._id, p);
  const effectiveIncomeTs = (p: OrderPackageDoc): number =>
    p.status === "returned" ? Math.max(p.updatedAt, returnLedgerAggByPkgId.get(p._id)?.latestAt ?? 0) : p.updatedAt;
  const topIncomePkgs = [...incomeCandidateById.values()]
    .sort((a, b) => effectiveIncomeTs(b) - effectiveIncomeTs(a) || compareAsciiId(a._id, b._id))
    .slice(0, WEAVER_INCOME_DISPLAY_LIMIT);
  const topReturnedIds = topIncomePkgs.filter((p) => p.status === "returned").map((p) => p._id);
  const refundByPkgId = new Map<string, RefundDoc>();
  let paidByReturnPkg = new Map<string, number>();
  if (topReturnedIds.length > 0) {
    const pkgStatusById = new Map<string, OrderPackageDoc["status"]>();
    for (const p of nonReturnMonthById.values()) pkgStatusById.set(p._id, p.status);
    for (const p of validReturnPkgs) pkgStatusById.set(p._id, p.status);
    const missingNormalIds: PackageId[] = [];
    for (const e of dedupWeaverLedgers.values()) {
      if (e.eventType !== "pkg_accrue" && e.eventType !== "loss_comp") continue;
      const pid = tryAsPackageId(e.bizId);
      if (pid && !pkgStatusById.has(pid)) missingNormalIds.push(pid);
    }
    const [extraPkgMap, returnRefunds] = await Promise.all([
      missingNormalIds.length > 0 ? getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, missingNormalIds) : Promise.resolve(new Map<string, OrderPackageDoc>()),
      findWhereChunked<RefundDoc>(db, COLLECTIONS.REFUNDS, "packageId", topReturnedIds),
    ]);
    for (const p of extraPkgMap.values()) pkgStatusById.set(p._id, p.status);
    for (const rf of returnRefunds) {
      if (rf.trigger === "buyer_return_7d" && !refundByPkgId.has(rf.packageId)) refundByPkgId.set(rf.packageId, rf);
    }
    paidByReturnPkg = allocateReturnedPayablePaidFen(dedupWeaverLedgers.values(), u._id, pkgStatusById);
  }
  const incomeEntries = topIncomePkgs.map((p) => {
    const agg = p.status === "returned" ? returnLedgerAggByPkgId.get(p._id) : undefined;
    let retFields: { paidCraftFeeFen: Fen; returnPayoutStage: WeaverReturnPayoutStage } | undefined;
    if (agg) {
      const paid = Math.min(agg.totalFen, paidByReturnPkg.get(p._id) ?? 0);
      const rf = refundByPkgId.get(p._id);
      const stage: WeaverReturnPayoutStage = agg.totalFen > 0 && paid >= agg.totalFen
        ? "settled"
        : paid > 0
          ? "partial_paid"
          : agg.hasResaleBalance || rf?.returnStationStatus === "resold"
            ? "resale_unpaid"
            : "advance_unpaid";
      retFields = { paidCraftFeeFen: asFen(paid), returnPayoutStage: stage };
    }
    return {
      packageId: p._id,
      title: p.itemsSnapshot[0]?.skuName || p.itemsSnapshot[0]?.skuCode || "手工挂件",
      qty: p.itemsSnapshot.reduce((s, it) => s + it.qty, 0),
      craftFeeFen: agg ? asFen(agg.totalFen) : sumPackageCraftFen(p),
      ...(retFields ?? {}),
      status: p.status,
      signedAt: p.signedAt,
      settleEligibleAt: p.settleEligibleAt,
      updatedAt: p.updatedAt,
    };
  });
  const portfolioRejected = Boolean(portfolioRev?.status === "rejected" || funnel?.portfolioRejected), portfolioRejectReason = portfolioRev?.rejectReason ?? funnel?.portfolioRejectReason, trialReviewStatus = trialRev?.status ?? null, trialRejected = trialReviewStatus === "rejected";
  return {
    defaultAddress: defaultAddress ?? null,
    funnel: funnel ? {
      stage: funnel.stage, portfolioSubmitted: Boolean(funnel.portfolioReviewId || funnel.portfolioAttempts > 0), portfolioApproved: portfolioRev?.status === "approved",
      portfolioRejected, ...(portfolioRejected && portfolioRejectReason ? { portfolioRejectReason } : {}), examSampleCode: funnel.examSampleCode,
      trialSubmitted: Boolean(funnel.trialReviewId), trialAttempts: funnel.trialAttempts, trialReviewStatus, trialRejected,
      ...(trialRejected && trialRev?.rejectReason ? { trialRejectReason: trialRev.rejectReason } : {}), sampleShippingMode: funnel.sampleShippingMode, sampleTrackingNo: funnel.sampleTrackingNo,
      samplePickupWindow: funnel.samplePickupWindow, samplePickupCode: funnel.samplePickupCode, sampleShippedAt: funnel.sampleShippedAt, sampleWarehouse,
      ...(funnel.cooldownUntil !== undefined ? { cooldownUntil: funnel.cooldownUntil } : {}), canReapply: funnel.stage === "rejected" && (!funnel.cooldownUntil || now >= funnel.cooldownUntil),
    } : null,
    account: { payableBalanceFen: account?.payableBalanceFen ?? ZERO_FEN, pendingConfirmFen: sumCraft(allSignedPkgs), monthEarnedFen }, incomeEntries,
    starterKit: funnel?.starterKitStatus ? { status: funnel.starterKitStatus, trackingNo: funnel.starterKitTrackingNo, carrier: funnel.starterKitCarrier, shippedAt: funnel.starterKitShippedAt, receivedAt: funnel.starterKitReceivedAt } : null,
    yarnSummary: { redeemableSkeins: computeSkeins(account?.yarnPoolBalanceFen ?? 0, skeinUnitFen), minShipSkeins, savedYarnDraft: u.savedYarnDraft ?? {} },
    baseYarns, packages: packagesForClient, yarnClaims, recentCompletedStockQc,
  };
}
export async function saveWeaverSendAddress(db: Db, u: UserDoc, addrInput: WeaverSaveAddressInput, nowUtcMs: number) {
  const saved = await saveWeaverAddr(db, u, addrInput, nowUtcMs), addr = saved.address;
  let trippedDirty = false;
  if (addr.isDefault || addr._id === u.defaultSendAddrId || saved.wasDefault) {
    const nextCityQuotaKey = addr.province && addr.city ? `${addr.province}-${addr.city}` : undefined, nextRegionCode = addr.province ? tryInferRegionFromProvince(addr.province) ?? undefined : undefined;
    const userUpd = await db.atomicUpdate(COLLECTIONS.USERS, u._id, () => true, (cur) => {
      const isEffectiveDefault = addr.isDefault || addr._id === cur.defaultSendAddrId, shouldTripDirty = isEffectiveDefault && saved.addrChanged && cur.pool === "live" && cur.doudianAddrSyncState === "synced";
      if (shouldTripDirty) trippedDirty = true;
      const refreshedAlias = cur.pool === "live" && cur.weaverNo ? formatDoudianAddressAlias({ shopId: cur.doudianShopId ?? "D1", weaverNo: cur.weaverNo, realName: cur.realName || addr.contactName, fallbackCarrierTag: cur.fallbackCarrierTag }) : cur.doudianAddressAlias;
      return { ...cur, ...(addr.isDefault ? { defaultSendAddrId: addr._id } : {}), ...(isEffectiveDefault && nextCityQuotaKey ? { cityQuotaKey: nextCityQuotaKey } : {}), ...(isEffectiveDefault && nextRegionCode ? { regionCode: nextRegionCode } : {}), ...(shouldTripDirty ? { doudianAddrSyncState: "dirty_addr_changed" as const } : {}), ...(refreshedAlias ? { doudianAddressAlias: refreshedAlias } : {}), updatedAt: nowUtcMs };
    });
    if (!userUpd.updated) throw new AppError(ERROR_CODES.NOT_FOUND, `织女账号不存在：${u._id}`);
  }
  if (trippedDirty) await revertPendingOffersAndAlertDirtyAddress(db, u._id, "修改了默认发件地址", nowUtcMs);
  return addr;
}
export async function saveWeaverYarnDraftPortal<TRes>(
  db: Db, defaultSkeinUnitFen: number,
  runSave: (skeinRedeemUnitFen: Fen) => Promise<TRes>,
): Promise<TRes> {
  return runSave(await getSkeinUnitFen(db, defaultSkeinUnitFen));
}
export async function submitWeaverYarnClaimPortal<TRes extends object>(
  db: Db, weaverId: UserId, sendAddrId: AddressId, defaultSkeinUnitFen: number,
  computeSkeins: (yarnPoolBalanceFen: number, skeinUnitFen: Fen) => number,
  runSubmit: (args: { shippingFeeFen: Fen; skeinRedeemUnitFen: Fen }) => Promise<TRes>,
) {
  const [skeinRedeemUnitFen, yarnCfg] = await Promise.all([getSkeinUnitFen(db, defaultSkeinUnitFen), getTypedConfig(db, "yarn")]);
  const baseShipFen = typeof yarnCfg.shippingFeeFen === "number" && Number.isSafeInteger(yarnCfg.shippingFeeFen) && yarnCfg.shippingFeeFen >= 0 ? yarnCfg.shippingFeeFen : DEFAULT_YARN_SHIP_FEE_FEN;
  let shippingFeeFen: Fen = asFen(baseShipFen);
  if (yarnCfg.shippingFeeInProvFen !== undefined || yarnCfg.shippingFeeCrossProvFen !== undefined) {
    const [sendAddr, whCfg] = await Promise.all([db.get(COLLECTIONS.ADDRESSES, sendAddrId), getTypedConfig(db, "warehouse")]);
    const whProv = normalizeProvinceBase(typeof whCfg.province === "string" && whCfg.province.trim() ? whCfg.province : "浙江"), addrProv = normalizeProvinceBase(sendAddr?.province ?? "");
    shippingFeeFen = asFen(Boolean(addrProv && whProv && addrProv === whProv) ? (yarnCfg.shippingFeeInProvFen ?? baseShipFen) : (yarnCfg.shippingFeeCrossProvFen ?? baseShipFen));
  }
  const res = await runSubmit({ shippingFeeFen, skeinRedeemUnitFen });
  const accAfter = await db.get(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaverId));
  return { ...res, redeemableSkeins: computeSkeins(accAfter?.yarnPoolBalanceFen ?? 0, skeinRedeemUnitFen) };
}
export async function assertYarnClaimReadyForConfirm(db: Db, weaverId: UserId, claimId: YarnClaimId) {
  const claim = await db.get(COLLECTIONS.YARN_CLAIMS, claimId);
  if (!claim || claim.weaverId !== weaverId || claim.status !== "dispatched") throw new AppError(ERROR_CODES.FORBIDDEN, "该申领单当前不可确认收货");
}
