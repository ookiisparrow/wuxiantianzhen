import { AppError, COLLECTIONS, ERROR_CODES, LEDGER_ACCOUNT_CODES, PACKAGE_STATUS_GROUPS, ZERO_FEN, addFen, asFen, asPhotoReviewId, cstMonthBounds, formatDoudianAddressAlias, normalizeProvinceBase, tryInferRegionFromProvince } from "@wxtz/shared";
import type { AddressDoc, AddressId, Fen, LedgerEntryDoc, OrderPackageDoc, PackageId, PhotoReviewDoc, RegionCode, ShippingMode, UserDoc, UserId, WeaverDashboardPackageView, WeaverDashboardResponse, WeaverSafePackageBaseView, WeaverSafeYarnView, YarnCatalogDoc, YarnClaimId } from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress, saveUserAddressNormalized } from "../kit/address.ts";
import { getDefaultSampleWarehouseAddress, getTypedConfig, type KnownSystemConfigMap, type WarehouseAddressValue } from "../kit/config.ts";
import { findWhereChunked, getManyByIds } from "../kit/db.ts";
import type { DbAdapter } from "../kit/db.ts";
import { revertPendingOffersAndAlertDirtyAddress } from "../kit/doudian.ts";
import { dispatchOfferId, ledgerKeyReturnAdvance, ledgerKeyReturnResaleBalance, recruitFunnelId, shipmentId, weaverAccountId } from "../kit/ids.ts";
import { hasActiveAftersaleFreeze, sumPackageCraftFen } from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";

type Db = DbAdapter;
type Rev = PhotoReviewDoc;
export interface WeaverSaveAddressInput {
  addressId?: AddressId; contactName: string; contactPhone: string;
  province: string; city: string; district: string; detail: string; isDefault: boolean;
}
const DEFAULT_SELF_SHIP_REIMB_FEN: Fen = asFen(500), DEFAULT_YARN_SHIP_FEE_FEN: Fen = asFen(250), FALLBACK_SKEIN_UNIT_FEN = 500;
const sanitizeYarnForWeaverClient = ({ supplierId: _s, supplierSkuCode: _c, unitCostFen: _u, ...rest }: YarnCatalogDoc): WeaverSafeYarnView => rest;
function sanitizePackageForWeaverClient(p: OrderPackageDoc): WeaverSafePackageBaseView {
  return {
    _id: p._id,
    channel: p.channel,
    buyerProvince: p.buyerProvince,
    buyerCity: p.buyerCity,
    itemsSnapshot: p.itemsSnapshot,
    totalMin: p.totalMin,
    status: p.status,
    ...(p.queueSeq !== undefined ? { queueSeq: p.queueSeq } : {}),
    isReadyStockReuse: p.isReadyStockReuse,
    reviewMode: p.reviewMode,
    ...(p.bagQrCode !== undefined ? { bagQrCode: p.bagQrCode } : {}),
    ...(p.earlyRefundPendingAt !== undefined ? { earlyRefundPendingAt: p.earlyRefundPendingAt } : {}),
    ...(p.pendingStockQcAt !== undefined ? { pendingStockQcAt: p.pendingStockQcAt } : {}),
    ...(p.aftersaleState !== undefined ? { aftersaleState: p.aftersaleState } : {}),
    ...(p.stallPromptedAt !== undefined ? { stallPromptedAt: p.stallPromptedAt } : {}),
    ...(p.acceptedAt !== undefined ? { acceptedAt: p.acceptedAt } : {}),
    ...(p.dueAt !== undefined ? { dueAt: p.dueAt } : {}),
    ...(p.shippedAt !== undefined ? { shippedAt: p.shippedAt } : {}),
    ...(p.signedAt !== undefined ? { signedAt: p.signedAt } : {}),
    ...(p.settleEligibleAt !== undefined ? { settleEligibleAt: p.settleEligibleAt } : {}),
    updatedAt: p.updatedAt,
  };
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
): Promise<Omit<WeaverDashboardResponse, "user">> {
  const { startUtcMs: monthStart, endUtcMs: nextMonthStart } = cstMonthBounds(now);
  const [account, funnel, rawPackages, keptStockPkgs, yarnClaims, baseYarns, skeinUnitFen, minShipSkeins, defaultAddress, allIncomePkgs] = await Promise.all([
    db.get(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(u._id)), db.get(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(u._id)),
    db.findWhere(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: u._id, status: { $in: PACKAGE_STATUS_GROUPS.WEAVER_PRE_SHIP_ACTIVE } }),
    db.findWhere(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: u._id, status: "cancelled_made" }, (p) => Boolean(p.pendingStockQcAt)),
    db.findWhere(COLLECTIONS.YARN_CLAIMS, { weaverId: u._id }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: 50 }),
    db.findWhere(COLLECTIONS.YARN_CATALOG, { status: "active" }),
    getSkeinUnitFen(db, defaultSkeinUnitFen), readInt(db, "yarn", "minShipSkeins", 3, 1, 100), resolveDefaultWeaverSendAddress(db, u),
    db.findWhere(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: u._id, status: { $in: PACKAGE_STATUS_GROUPS.WEAVER_INCOME_HISTORY } }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: 200 }),
  ]);
  let packages = [...rawPackages, ...keptStockPkgs];
  const makingPkgs = packages.filter((p) => p.status === "making"), activeMakingPkgs = makingPkgs.filter((p) => !hasActiveAftersaleFreeze(p)), headMaking = makingPkgs.find((p) => p.queueSeq === 1);
  const hasUnsealedHead = packages.some((p) => (p.status === "photo_review" || p.status === "awaiting_seal") && !hasActiveAftersaleFreeze(p));
  if ((headMaking && hasActiveAftersaleFreeze(headMaking)) || (!hasUnsealedHead && activeMakingPkgs.length > 0 && !activeMakingPkgs.some((p) => p.queueSeq === 1))) {
    await compactWeaverQueue(db, u._id, now);
    packages = [...(await db.findWhere(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: u._id, status: { $in: PACKAGE_STATUS_GROUPS.WEAVER_PRE_SHIP_ACTIVE } })), ...keptStockPkgs];
  }
  packages.sort((a, b) => (a.queueSeq ?? 999) - (b.queueSeq ?? 999));
  const readyShipIds = packages.filter((p) => p.status === "ready_to_ship").map((p) => shipmentId(p._id)), offerIds = packages.filter((p) => p.status === "offered" && p.attemptCount > 0).map((p) => dispatchOfferId(p._id, p.attemptCount)), makingPkgIds = packages.filter((p) => p.status === "making").map((p) => p._id);
  const [shipMap, offerMap, rejectedReviews, portfolioRev, trialRev, sampleWarehouse] = await Promise.all([
    getManyByIds(db, COLLECTIONS.SHIPMENTS, readyShipIds),
    getManyByIds(db, COLLECTIONS.DISPATCH_OFFERS, offerIds),
    findWhereChunked(db, COLLECTIONS.PHOTO_REVIEWS, "targetId", makingPkgIds, { scene: "shipment_qc", status: "rejected" }),
    funnel && (funnel.portfolioReviewId || (funnel.stage === "apply_entry" && funnel.portfolioAttempts > 0)) ? db.get(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(funnel.portfolioReviewId ?? `rev_portfolio_${u._id}_${funnel.portfolioAttempts}`)) : undefined,
    funnel?.trialReviewId ? db.get(COLLECTIONS.PHOTO_REVIEWS, funnel.trialReviewId) : undefined,
    funnel ? getDefaultSampleWarehouseAddress(db).catch((err: unknown) => {
      console.warn("[cloud:weaverPortalService] sampleWarehouse unavailable:", err instanceof Error ? err.message : String(err));
      return null;
    }) : null,
  ]);
  const latestRejectByPkgId = new Map<string, Rev>();
  for (const rev of rejectedReviews) { const prev = latestRejectByPkgId.get(rev.targetId); if (!prev || (rev.decidedAt ?? rev.createdAt) > (prev.decidedAt ?? prev.createdAt)) latestRejectByPkgId.set(rev.targetId, rev); }
  const packagesForClient: WeaverDashboardPackageView[] = packages.map((p) => {
    const s = p.status === "ready_to_ship" ? shipMap.get(shipmentId(p._id)) : undefined, off = p.status === "offered" && p.attemptCount > 0 ? offerMap.get(dispatchOfferId(p._id, p.attemptCount)) : undefined, rej = p.status === "making" ? latestRejectByPkgId.get(p._id) : undefined;
    return {
      ...sanitizePackageForWeaverClient(p),
      ...(s ? { shipmentPreview: { status: s.status, ...(s.trackingNo ? { trackingNo: s.trackingNo } : {}), ...(s.carrierCode ? { carrierCode: s.carrierCode } : {}), ...(s.pickupCode ? { pickupCode: s.pickupCode } : {}), ...(s.courierName ? { courierName: s.courierName } : {}), ...(s.courierPhone ? { courierPhone: s.courierPhone } : {}), ...(s.stationPhone ? { stationPhone: s.stationPhone } : {}), ...(s.expectedPickupText ? { expectedPickupText: s.expectedPickupText } : {}), ...(s.dispatchEligibleAt !== undefined ? { dispatchEligibleAt: s.dispatchEligibleAt } : {}), ...(s.reshipRequestedAt !== undefined ? { reshipRequestedAt: s.reshipRequestedAt } : {}), ...(s.autoReshipCount !== undefined ? { autoReshipCount: s.autoReshipCount } : {}), ...(s.labelVerifiedAt ? { labelVerifiedAt: s.labelVerifiedAt } : {}) } } : {}),
      ...(off ? { offerExpireAt: off.expireAt } : {}), ...(rej?.rejectPartTags?.length ? { latestRejectPartTags: rej.rejectPartTags } : {}), ...(rej?.rejectReason ? { latestRejectReason: rej.rejectReason } : {}),
    };
  });
  const returnedPkgIds = allIncomePkgs.filter((p) => p.status === "returned").map((p) => p._id);
  const returnLedgerMap = returnedPkgIds.length > 0
    ? await getManyByIds<LedgerEntryDoc>(db, COLLECTIONS.LEDGER_ENTRIES, returnedPkgIds.flatMap((pid) => [ledgerKeyReturnAdvance(pid), ledgerKeyReturnResaleBalance(pid)]))
    : new Map<string, LedgerEntryDoc>();
  const returnedCraftByPkgId = new Map<string, { totalFen: Fen; monthFen: Fen; latestAt: number }>();
  for (const pid of returnedPkgIds) {
    const advEntry = returnLedgerMap.get(ledgerKeyReturnAdvance(pid));
    const balEntry = returnLedgerMap.get(ledgerKeyReturnResaleBalance(pid));
    const advFen = sumLedgerPayableCredit(advEntry, u._id);
    const balFen = sumLedgerPayableCredit(balEntry, u._id);
    const total = advFen + balFen;
    if (total <= 0) continue;
    let monthTotal = 0;
    if (advEntry && advFen > 0 && advEntry.createdAt >= monthStart && advEntry.createdAt < nextMonthStart) monthTotal += advFen;
    if (balEntry && balFen > 0 && balEntry.createdAt >= monthStart && balEntry.createdAt < nextMonthStart) monthTotal += balFen;
    const latestAt = Math.max(advEntry?.createdAt ?? 0, balEntry?.createdAt ?? 0);
    returnedCraftByPkgId.set(pid, { totalFen: asFen(total), monthFen: asFen(monthTotal), latestAt });
  }
  const signedPkgs = allIncomePkgs.filter((p) => p.status === "signed");
  let monthEarnedFen: Fen = ZERO_FEN;
  for (const p of allIncomePkgs) {
    if (p.status === "returned") {
      const retInfo = returnedCraftByPkgId.get(p._id);
      if (retInfo && retInfo.monthFen > 0) monthEarnedFen = addFen(monthEarnedFen, retInfo.monthFen);
      continue;
    }
    const ts = p.signedAt ?? p.updatedAt;
    if (ts >= monthStart && ts < nextMonthStart) monthEarnedFen = addFen(monthEarnedFen, sumPackageCraftFen(p));
  }
  const incomeEntries = [...allIncomePkgs]
    .filter((p) => p.status === "signed" || p.status === "settled_ready" || p.status === "settled" || p.status === "lost_compensated" || (p.status === "returned" && returnedCraftByPkgId.has(p._id)))
    .sort((a, b) => {
      const aTs = a.status === "returned" ? Math.max(a.updatedAt, returnedCraftByPkgId.get(a._id)?.latestAt ?? 0) : a.updatedAt;
      const bTs = b.status === "returned" ? Math.max(b.updatedAt, returnedCraftByPkgId.get(b._id)?.latestAt ?? 0) : b.updatedAt;
      return bTs - aTs;
    })
    .slice(0, 12)
    .map((p) => ({
      packageId: p._id,
      title: p.itemsSnapshot[0]?.skuName || p.itemsSnapshot[0]?.skuCode || "手工挂件",
      qty: p.itemsSnapshot.reduce((s, it) => s + it.qty, 0),
      craftFeeFen: p.status === "returned" ? (returnedCraftByPkgId.get(p._id)?.totalFen ?? ZERO_FEN) : sumPackageCraftFen(p),
      status: p.status,
      signedAt: p.signedAt,
      settleEligibleAt: p.settleEligibleAt,
      updatedAt: p.updatedAt,
    }));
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
    account: { payableBalanceFen: account?.payableBalanceFen ?? ZERO_FEN, pendingConfirmFen: sumCraft(signedPkgs), monthEarnedFen }, incomeEntries,
    starterKit: funnel?.starterKitStatus ? { status: funnel.starterKitStatus, trackingNo: funnel.starterKitTrackingNo, carrier: funnel.starterKitCarrier, shippedAt: funnel.starterKitShippedAt, receivedAt: funnel.starterKitReceivedAt } : null,
    yarnSummary: { redeemableSkeins: computeSkeins(account?.yarnPoolBalanceFen ?? 0, skeinUnitFen), minShipSkeins, savedYarnDraft: u.savedYarnDraft ?? {} },
    baseYarns: baseYarns.map(sanitizeYarnForWeaverClient), packages: packagesForClient, yarnClaims,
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
