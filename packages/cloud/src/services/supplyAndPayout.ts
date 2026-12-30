import crypto from "node:crypto";
import {
  COLLECTIONS, MINUTE_MS, PACKAGE_STATUS_GROUPS, formatCstCompactYmd, formatCstWeekKey, formatDoudianAddressAlias, formatYuan, AppError, ERROR_CODES, ZERO_FEN, addFen, asAddressId, asFen,
  asLedgerEntryId, asNonNegativeFen, asPackageId, asPositiveFen, asSettlementBatchId, asUserId, asYarnClaimId, asYarnCode, mulFen, subFen, LEDGER_ACCOUNT_CODES, type Fen, type AddressDoc, type LedgerEntryDoc, type LedgerLine,
  type OrderPackageDoc, type PackageId, type RecruitFunnelDoc, type SettlementBatchDoc, type SettlementBatchItem, type SettlementBatchId, type SystemConfigDoc, type UserDoc, type UserId,
  type WeaverAccountDoc, type YarnCatalogDoc, type YarnClaimDoc, type YarnClaimId
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../kit/address.ts";
import { runBounded, runBoundedSettled } from "../kit/concurrency.ts";
import { readConfigValue, readPositiveIntConfig } from "../kit/config.ts";
import { decryptBankCard, encryptBankCard, maskBankCard } from "../kit/crypto.ts";
import { atomicPatchStateDoc, findWhereChunked, getManyByIds, type DbAdapter, type DbReadWrite } from "../kit/db.ts";
import { matchesLegalEntityScope, revertPendingOffersAndAlertDirtyAddress } from "../kit/doudian.ts";
import { ledgerKeyAccrue, ledgerKeyLossComp, ledgerKeyPayout, ledgerKeyYarnRefund, recruitFunnelId, weaverAccountId, yarnClaimId } from "../kit/ids.ts";
import { debitYarnPoolAtomic, postLedgerEntry, postLedgerPair } from "../kit/ledger.ts";
import { escapeCsvCell, pushToMapList } from "../kit/orderLifecycle.ts";
import { mustTransitionDoc, reopenCancelledYarnClaimTx, transitionDoc, transitionSettlementBatchStatus } from "../kit/transition.ts";

export type { SettlementBatchDoc, SettlementBatchItem } from "@wxtz/shared";
const MAX_YARN_ITEMS = 200;
const BATCH_CONCURRENCY = 16;
const UTF8_BOM = "\uFEFF";
const CSV_CRLF = "\r\n";
const FORBIDDEN_REAL_NAME_CHARS_RE = /[=+\-@,\r\n\t]/;
const FAKE_REAL_NAMES = new Set(["默认收款人", "测试用户", "未填写", "未知"]);
const SETTLEMENT_LOCK_ID = "settlementBatchLock";
const CONFIRMING_STALE_VOID_MS = 5 * MINUTE_MS;
const openBatchConflictMsg = (id: string) => `尚有未确认打款的结款批次 (${id})，请先确认汇出完成后再生成新批次，严防重复打款`;
const BATCH_CHANGED_MSG = "结款批次状态已变更，请刷新核对";
const CONFIRMING_BUSY_MSG = "结款批次正在并发核销执行中，请稍候勿重复提交";
const LEASE_CONFLICT_MSG = "结款批次核销租约已变更或已作废，请刷新核对";
const CLEAR_CONFIRM_LEASE = { confirmLeaseOwner: undefined, confirmLeaseExpiresAt: undefined };
type YarnQtyInput = ReadonlyArray<{ yarnCode: string; qty: number }>;
type DecryptFailure = { weaverId: string; reason: string };
interface BankPayoutCsvRow { realName: string; plainBankCard: string; amountFen: Fen; memo: string }
interface SupplierYarnCsvResult { exportBatchId: string; exportedClaimCount: number; csvContent: string }
interface BankPayoutCsvBase {
  batchId: SettlementBatchId; payeeCount: number; totalAmountFen: Fen; csvContent: string; excelSafeCsvContent: string; decryptFailedWeavers: DecryptFailure[];
}
export const DEFAULT_SKEIN_REDEEM_UNIT_FEN: Fen = asFen(510);
export function computeRedeemableSkeins(yarnPoolBalanceFen: number, skeinRedeemUnitFen: number = DEFAULT_SKEIN_REDEEM_UNIT_FEN): number {
  return Number.isFinite(yarnPoolBalanceFen) && yarnPoolBalanceFen > 0 && Number.isFinite(skeinRedeemUnitFen) && skeinRedeemUnitFen > 0
    ? Math.floor(yarnPoolBalanceFen / skeinRedeemUnitFen) : 0;
}
const formatFenPlainYuan = (fen: Fen): string => formatYuan(fen).replace("¥", "");
const YARN_EXPORT_MANIFEST_PREFIX = "yarnExport_";
const YARN_EXPORT_MANIFEST_KIND = "yarn_export_manifest";
const EXPORTED_YARN_CLAIM_STATUSES = ["dispatched", "received"] as const;
const YARN_BATCH_SUFFIX_RE = /_(\d{8})(?:_(\d+))?$/;
const yarnExportManifestId = (exportBatchId: string): string => `${YARN_EXPORT_MANIFEST_PREFIX}${exportBatchId}`;
const normalizeWeekKey = (raw: string): string => raw.trim().toUpperCase().replace(/-/g, "");
function buildWeekKeyVariants(rawTrimmed: string, normalizedWeekKey: string): string[] | null {
  const wkMatch = /^(\d{4})W(\d{2})$/.exec(normalizedWeekKey);
  return wkMatch ? [...new Set([normalizedWeekKey, normalizedWeekKey.toLowerCase(), `${wkMatch[1]}-W${wkMatch[2]}`, `${wkMatch[1]}-w${wkMatch[2]}`, rawTrimmed])] : null;
}
function compareYarnBatchIdDesc(a: string, b: string): number {
  const ma = YARN_BATCH_SUFFIX_RE.exec(a), mb = YARN_BATCH_SUFFIX_RE.exec(b);
  if (ma && mb) {
    const diff = (Number(mb[1]) - Number(ma[1])) || (Number(mb[2] ?? "1") - Number(ma[2] ?? "1"));
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}
const resolveManifestBatchId = (manifest: SystemConfigDoc): string =>
  readConfigValue<string>(manifest, "exportBatchId", manifest._id.slice(YARN_EXPORT_MANIFEST_PREFIX.length));
const isMatchingYarnManifestForWeek = (doc: SystemConfigDoc, normWeek: string): boolean =>
  doc._id.startsWith(YARN_EXPORT_MANIFEST_PREFIX) && normalizeWeekKey(String(readConfigValue<string>(doc, "weekKey", ""))) === normWeek;
const pickLatestManifest = (manifests: readonly SystemConfigDoc[]): SystemConfigDoc | null =>
  manifests.length === 0 ? null : [...manifests].sort((a, b) => ((b.updatedAt ?? 0) - (a.updatedAt ?? 0)) || compareYarnBatchIdDesc(resolveManifestBatchId(a), resolveManifestBatchId(b)))[0] ?? null;
function pickLatestMissingManifestBatchId(batchIds: readonly string[], claims: readonly YarnClaimDoc[]): string {
  const maxTsByBatch = new Map<string, number>();
  for (const c of claims) {
    const bid = c.exportBatchId?.trim();
    if (!bid) continue;
    const rawUpdated: unknown = Reflect.get(c, "updatedAt");
    const ts = typeof rawUpdated === "number" && Number.isFinite(rawUpdated) ? rawUpdated : c.createdAt;
    if (ts > (maxTsByBatch.get(bid) ?? -1)) maxTsByBatch.set(bid, ts);
  }
  return [...batchIds].sort((a, b) => {
    const suffixCmp = compareYarnBatchIdDesc(a, b);
    if (YARN_BATCH_SUFFIX_RE.test(a) && YARN_BATCH_SUFFIX_RE.test(b) && suffixCmp !== 0) return suffixCmp;
    const tsDiff = (maxTsByBatch.get(b) ?? 0) - (maxTsByBatch.get(a) ?? 0);
    return tsDiff !== 0 ? tsDiff : suffixCmp;
  })[0]!;
}
const findWeekManifest = async (db: DbAdapter, normWeek: string, filter: Record<string, unknown>, limit?: number): Promise<SystemConfigDoc | null> =>
  pickLatestManifest(await db.findWhere<SystemConfigDoc>(COLLECTIONS.CONFIG, filter, (d) => isMatchingYarnManifestForWeek(d, normWeek), limit ? { orderBy: { field: "updatedAt", direction: "desc" }, limit } : undefined));
const findWeekManifestFallback = async (db: DbAdapter, normWeek: string): Promise<SystemConfigDoc | null> =>
  (await findWeekManifest(db, normWeek, { kind: YARN_EXPORT_MANIFEST_KIND })) ?? findWeekManifest(db, normWeek, {}, 1);
const formatBankCardCell = (plainBankCard: string, excelSafe: boolean): string => {
  const clean = String(plainBankCard ?? "").trim();
  return excelSafe && /^\d{16,19}$/.test(clean) ? `\t${clean}` : escapeCsvCell(clean);
};
function buildSupplierYarnCsv(exportBatchId: string, claims: readonly YarnClaimDoc[], addrMap: ReadonlyMap<string, AddressDoc>, weaverMap: ReadonlyMap<string, UserDoc>): SupplierYarnCsvResult {
  const lines = ["批次号,申领单号,收件人,手机号,省份,城市,区县,详细地址,供应商标准编码,数量,备注"];
  let exportedClaimCount = 0;
  for (const claim of claims) {
    const addr = addrMap.get(claim.sendAddrId);
    if (!addr) continue;
    const weaver = weaverMap.get(claim.weaverId);
    exportedClaimCount++;
    for (const item of claim.items) {
      lines.push([exportBatchId, claim._id, addr.contactName, addr.contactPhone, addr.province, addr.city, addr.district, addr.detail, item.supplierSkuCode, item.qty, `无限天真代发·${weaver?.weaverNo ?? claim.weaverId}`].map(escapeCsvCell).join(","));
    }
  }
  return { exportBatchId, exportedClaimCount, csvContent: UTF8_BOM + lines.join(CSV_CRLF) };
}
const buildBankPayoutCsvRows = (rows: readonly BankPayoutCsvRow[], excelSafe: boolean): string =>
  UTF8_BOM + ["收款户名,收款银行账号,金额(元),备注(附订单台账批次)", ...rows.map((r) =>
    [escapeCsvCell(r.realName), formatBankCardCell(r.plainBankCard, excelSafe), escapeCsvCell(formatFenPlainYuan(r.amountFen)), escapeCsvCell(r.memo)].join(","),
  )].join(CSV_CRLF);
const buildBankCsvOutputs = (rows: readonly BankPayoutCsvRow[], excelSafe?: boolean) => ({
  csvContent: buildBankPayoutCsvRows(rows, Boolean(excelSafe)),
  excelSafeCsvContent: buildBankPayoutCsvRows(rows, true),
});
const formatPayoutPeriodLabel = (ymd: string, fallbackUtcMs?: number): string => {
  const clean = /^\d{8}$/.test(ymd) ? ymd : formatCstCompactYmd(fallbackUtcMs ?? Date.now());
  return `${clean.slice(0, 6)}${Number(clean.slice(6, 8)) <= 15 ? "上" : "下"}`;
};
const resolveWeaverShortCode = (weaverNo: string | undefined, weaverId: string): string =>
  weaverNo?.trim() ? weaverNo.trim().toUpperCase() : weaverId;
function throwOnBankDecryptFailures(decryptFailedWeavers: readonly DecryptFailure[], skippedUnboundWeavers?: readonly string[]): void {
  if (decryptFailedWeavers.length === 0) return;
  const failedSummary = decryptFailedWeavers.slice(0, 5).map((f) => `${f.weaverId}(${f.reason})`).join("、");
  throw new AppError(
    ERROR_CODES.FORBIDDEN,
    `银行卡解密失败（共 ${decryptFailedWeavers.length} 人：${failedSummary}${decryptFailedWeavers.length > 5 ? " 等" : ""}），已中止生成结款批次，请检查 WXTZ_BANK_CRYPTO_KEY 或通知织女重新绑卡`,
    { decryptFailedWeavers, ...(skippedUnboundWeavers ? { skippedUnboundWeavers } : {}) },
  );
}
function tryBuildBankPayoutRow(
  p: {
    batchId: SettlementBatchId; weaverId: UserId; weaverNo?: string; periodLabel: string; realName: string; bankName?: string; bankCardEncrypted: string;
    packageIds: readonly PackageId[]; includedPkgSumFen: number; amountFen: Fen; bankCryptoSecret?: string; returnStats: PayoutLedgerStats;
  },
  decryptFailedWeavers: DecryptFailure[],
): BankPayoutCsvRow | null {
  const returnStationPkgCount = countReturnStationPackagesForPayout(p.weaverId, Math.max(0, (p.amountFen as number) - p.includedPkgSumFen), p.packageIds, p.returnStats);
  try {
    return {
      realName: p.realName, plainBankCard: decryptBankCard(p.bankCardEncrypted, p.bankCryptoSecret), amountFen: p.amountFen,
      memo: `${resolveWeaverShortCode(p.weaverNo, p.weaverId)}-${p.periodLabel}·无限天真委托加工费·${p.batchId}·共${p.packageIds.length + returnStationPkgCount}包${p.bankName ? `·${p.bankName}` : ""}`,
    };
  } catch (err: unknown) {
    decryptFailedWeavers.push({ weaverId: p.weaverId, reason: err instanceof Error ? err.message : "银行卡密文解密失败" });
    return null;
  }
}
async function allocateSameDayBatchId(baseBatchId: string, tryClaim: (candidate: string) => Promise<boolean>, conflictLabel: string): Promise<string> {
  for (let seq = 1; seq <= 100; seq++) {
    const candidate = seq === 1 ? baseBatchId : `${baseBatchId}_${seq}`;
    if (await tryClaim(candidate)) return candidate;
  }
  throw new AppError(ERROR_CODES.CAS_CONFLICT, `同日${conflictLabel}批次号冲突过多：${baseBatchId}`);
}
const loadClaimAddressAndWeaverMaps = (db: DbAdapter, claims: readonly YarnClaimDoc[]) => Promise.all([
  getManyByIds<AddressDoc>(db, COLLECTIONS.ADDRESSES, claims.map((c) => c.sendAddrId)),
  getManyByIds<UserDoc>(db, COLLECTIONS.USERS, claims.map((c) => c.weaverId)),
]);
function mergeYarnRequestItems(
  items: YarnQtyInput, opts: { allowZero: boolean; requireNonEmpty?: boolean; rejectEmptyCode?: boolean; label: string },
): { order: string[]; qtyByCode: Map<string, number> } {
  if (!Array.isArray(items) || (opts.requireNonEmpty && items.length === 0) || items.length > MAX_YARN_ITEMS) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${opts.label}格式非法或超过上限 (${MAX_YARN_ITEMS})`);
  }
  const order: string[] = [], qtyByCode = new Map<string, number>();
  for (const req of items) {
    if (!req || typeof req !== "object") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${opts.label}项格式非法`);
    if (!Number.isInteger(req.qty) || (opts.allowZero ? req.qty < 0 : req.qty <= 0)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法${opts.label}数量：${req.qty}`);
    if (req.qty === 0) continue;
    const code = typeof req.yarnCode === "string" ? req.yarnCode.trim() : "";
    if (opts.rejectEmptyCode && !code) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "线材编码不能为空");
    const prev = qtyByCode.get(code);
    if (prev === undefined) { order.push(code); qtyByCode.set(code, req.qty); continue; }
    const sum = prev + req.qty;
    if (!Number.isSafeInteger(sum)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${opts.label}总数量溢出`);
    qtyByCode.set(code, sum);
  }
  return { order, qtyByCode };
}
function assertWeaverCanClaimYarn(
  user: UserDoc | null, opts: { preCheck?: boolean; requireApproved?: boolean; exitedFunnel?: boolean; zeroPool?: boolean },
): asserts user is UserDoc {
  if (!user) throw new AppError(opts.preCheck ? ERROR_CODES.NOT_FOUND : ERROR_CODES.FORBIDDEN, opts.preCheck ? "织女账号不存在" : "退出中或已退出合作的织女不可申领线材");
  if (user.exitStatus === "exiting" || user.exitStatus === "exited") throw new AppError(ERROR_CODES.FORBIDDEN, "退出中或已退出合作的织女不可申领线材");
  if (opts.preCheck && !user.roles.includes("weaver")) throw new AppError(ERROR_CODES.FORBIDDEN, "仅织女账号可申领线材");
  if (user.funnelStage !== "approved" && (user.funnelStage !== "none" || opts.requireApproved || opts.exitedFunnel || opts.zeroPool)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "仅通过准入签约的正式织女可申领线材");
  }
}
const isOpenSettlementStatus = (s: SettlementBatchDoc["status"]): boolean => s === "exported" || s === "confirming";
const hasActiveConfirmLease = (b: SettlementBatchDoc, now: number): boolean =>
  Boolean(b.confirmLeaseOwner) && typeof b.confirmLeaseExpiresAt === "number" && b.confirmLeaseExpiresAt > now;
async function loadSettlementBatch(db: DbReadWrite, batchId: string, rejectVoidedMsg?: string): Promise<SettlementBatchDoc> {
  const batch = await db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(batchId));
  if (!batch) throw new AppError(ERROR_CODES.NOT_FOUND, `结款批次不存在：${batchId}`);
  if (rejectVoidedMsg && batch.status === "voided") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `${rejectVoidedMsg}：${batchId}`);
  return batch;
}
async function releaseSettlementLockTx(tx: DbReadWrite, batchId: string, nowUtcMs: number): Promise<void> {
  const lock = await tx.get<{ _id: string; activeBatchId?: string }>(COLLECTIONS.CONFIG, SETTLEMENT_LOCK_ID);
  if (lock?.activeBatchId === batchId) await tx.put(COLLECTIONS.CONFIG, { _id: SETTLEMENT_LOCK_ID, activeBatchId: undefined, value: { activeBatchId: null }, updatedAt: nowUtcMs });
}
export async function saveWeaverYarnDraft(
  db: DbAdapter, params: { weaverId: string; items: YarnQtyInput; skeinRedeemUnitFen?: Fen; nowUtcMs?: number },
): Promise<{ redeemableSkeins: number; savedYarnDraft: Record<string, number> }> {
  const now = params.nowUtcMs ?? Date.now(), unitFen = params.skeinRedeemUnitFen ?? DEFAULT_SKEIN_REDEEM_UNIT_FEN;
  const { order, qtyByCode } = mergeYarnRequestItems(params.items, { allowZero: true, label: "预选明细" });
  const [acc, catMap] = await Promise.all([
    db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(params.weaverId)),
    getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, order.filter(Boolean).map((c) => asYarnCode(c))),
  ]);
  const redeemableSkeins = computeRedeemableSkeins(acc?.yarnPoolBalanceFen ?? 0, unitFen);
  const nextDraft: Record<string, number> = {};
  let totalDraftQty = 0;
  for (const code of order) {
    const cat = code ? catMap.get(code) : undefined;
    if (!cat || cat.status !== "active") throw new AppError(ERROR_CODES.NOT_FOUND, `毛线色号不可选：${code}`);
    const qty = qtyByCode.get(code)!;
    nextDraft[code] = qty; totalDraftQty += qty;
  }
  if (totalDraftQty > redeemableSkeins) throw new AppError(ERROR_CODES.INSUFFICIENT_YARN_POOL, `当前最多可领 ${redeemableSkeins} 团免费毛线，无法预选 ${totalDraftQty} 团`);
  const upd = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, asUserId(params.weaverId), () => true, (u) => ({ ...u, savedYarnDraft: nextDraft, updatedAt: now }));
  if (!upd.updated) throw new AppError(ERROR_CODES.NOT_FOUND, `Weaver not found: ${params.weaverId}`);
  return { redeemableSkeins, savedYarnDraft: nextDraft };
}
export async function submitWeeklyYarnClaim(
  db: DbAdapter,
  params: { weaverId: string; sendAddrId?: string; items: YarnQtyInput; shippingFeeFen: Fen; skeinRedeemUnitFen?: Fen; requireApprovedFunnel?: boolean; nowUtcMs?: number },
): Promise<YarnClaimDoc> {
  const { order: mergedOrder, qtyByCode } = mergeYarnRequestItems(params.items, { allowZero: false, requireNonEmpty: true, rejectEmptyCode: true, label: "申领明细" });
  const now = params.nowUtcMs ?? Date.now(), weaverId = asUserId(params.weaverId), weekKey = formatCstWeekKey(now), claimId = yarnClaimId(weaverId, weekKey);
  const [userDoc, explicitAddr, catMap, yarnCfg] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, weaverId),
    params.sendAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, asAddressId(params.sendAddrId)) : Promise.resolve(null),
    getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, mergedOrder.map((c) => asYarnCode(c))),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "yarn"),
  ]);
  assertWeaverCanClaimYarn(userDoc, { preCheck: true, requireApproved: params.requireApprovedFunnel === true });
  const addr = params.sendAddrId !== undefined ? explicitAddr : await resolveDefaultWeaverSendAddress(db, userDoc);
  if (!addr || addr.ownerUserId !== params.weaverId || addr.type !== "weaver_send") throw new AppError(ERROR_CODES.FORBIDDEN, "收货地址无效、非发件地址或不属于当前织女");
  const minShipSkeins = readPositiveIntConfig(yarnCfg, "minShipSkeins", 3);
  let totalQty = 0, yarnSkeinQty = 0, hasMaterialPack = false, hasNonYarn = false, materialsCost = ZERO_FEN, nonYarnCostFen = ZERO_FEN;
  const resolvedItems: YarnClaimDoc["items"] = [];
  for (const code of mergedOrder) {
    const qty = qtyByCode.get(code)!, cat = catMap.get(code);
    if (!cat || cat.status !== "active") throw new AppError(ERROR_CODES.NOT_FOUND, `线材或辅料包不可申领：${code}`);
    if (typeof cat.unitCostFen !== "number" || !Number.isSafeInteger(cat.unitCostFen) || cat.unitCostFen <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `线材单价配置异常，暂不可申领：${code}`);
    const isPackOrAccessory = cat.isMaterialPack || cat.itemType === "material_pack" || cat.itemType === "accessory_kit";
    if (cat.isMaterialPack || cat.itemType === "material_pack") hasMaterialPack = true;
    const lineCost = mulFen(cat.unitCostFen, qty);
    if (isPackOrAccessory) { hasNonYarn = true; nonYarnCostFen = addFen(nonYarnCostFen, lineCost); }
    else { yarnSkeinQty += qty; if (!Number.isSafeInteger(yarnSkeinQty)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "申领毛线总团数溢出"); }
    totalQty += qty;
    if (!Number.isSafeInteger(totalQty)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "申领总数量溢出");
    materialsCost = addFen(materialsCost, lineCost);
    resolvedItems.push({ yarnCode: cat._id, supplierSkuCode: cat.supplierSkuCode, qty, unitWeightG: cat.unitWeightG, unitCostFen: cat.unitCostFen });
  }
  return db.transaction(async (tx) => {
    const [liveUser, liveFunnel, existing, acc] = await Promise.all([
      tx.get<UserDoc>(COLLECTIONS.USERS, weaverId),
      tx.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(weaverId)),
      tx.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, claimId),
      tx.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaverId)),
    ]);
    assertWeaverCanClaimYarn(liveUser, { requireApproved: params.requireApprovedFunnel === true, exitedFunnel: Boolean(liveFunnel?.exitedAt), zeroPool: (acc?.yarnPoolBalanceFen ?? 0) <= 0 });
    if (existing && existing.status !== "cancelled") throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `本周 (${weekKey}) 已提交过线材申领`);
    const actualShippingFen = asNonNegativeFen(params.shippingFeeFen);
    let poolDebitFen: Fen;
    if (params.skeinRedeemUnitFen !== undefined) {
      const redeemUnit = asPositiveFen(params.skeinRedeemUnitFen);
      if (!hasNonYarn) {
        const redeemable = computeRedeemableSkeins(acc?.yarnPoolBalanceFen ?? 0, redeemUnit);
        if (yarnSkeinQty > redeemable) throw new AppError(ERROR_CODES.INSUFFICIENT_YARN_POOL, `当前可领 ${redeemable} 团免费毛线，无法提交 ${yarnSkeinQty} 团`);
      }
      const yarnChargeFen = yarnSkeinQty > 0 ? mulFen(redeemUnit, yarnSkeinQty) : ZERO_FEN;
      const needsExplicitShip = !hasMaterialPack ? yarnSkeinQty < minShipSkeins : yarnSkeinQty === 0;
      poolDebitFen = asPositiveFen(addFen(addFen(yarnChargeFen, nonYarnCostFen), needsExplicitShip ? actualShippingFen : ZERO_FEN));
    } else poolDebitFen = asPositiveFen(addFen(materialsCost, actualShippingFen));
    const nextAttemptVersion = (existing?.version ?? 0) + 1;
    const debitRes = await debitYarnPoolAtomic(tx, {
      claimId, weaverId, totalQty, hasMaterialPack: hasMaterialPack || hasNonYarn,
      materialsCostFen: materialsCost, shippingFeeFen: actualShippingFen, poolDebitFen, attemptNo: nextAttemptVersion, minQty: minShipSkeins, nowUtcMs: now,
    });
    if (!debitRes.posted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `本周 (${weekKey}) 线材申领重复提交`);
    const doc: YarnClaimDoc = {
      _id: claimId, weaverId, weekKey, sendAddrId: addr._id, items: resolvedItems,
      totalQty, materialsCostFen: materialsCost, shippingFeeFen: actualShippingFen, poolDebitFen, status: "confirmed", version: nextAttemptVersion, createdAt: now,
    };
    if (!existing) {
      const claimIns = await tx.insert(COLLECTIONS.YARN_CLAIMS, doc);
      if (!claimIns.inserted) throw new AppError(ERROR_CODES.CAS_CONFLICT, `本周 (${weekKey}) 线材申领创建并发冲突`);
    } else {
      const claimUpd = await reopenCancelledYarnClaimTx(tx, claimId, existing.version, doc);
      if (!claimUpd.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, `本周 (${weekKey}) 线材申领状态并发冲突`);
    }
    const draftUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, weaverId, () => true, (u) => ({ ...u, savedYarnDraft: {}, updatedAt: now }));
    if (!draftUpd.updated) throw new AppError(ERROR_CODES.NOT_FOUND, `Weaver not found: ${weaverId}`);
    return doc;
  });
}
export async function cancelWeeklyYarnClaim(db: DbAdapter, params: { claimId: YarnClaimId; weaverId: UserId; nowUtcMs?: number }): Promise<YarnClaimDoc> {
  const now = params.nowUtcMs ?? Date.now();
  return db.transaction(async (tx) => {
    const claim = await tx.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, params.claimId);
    if (!claim || claim.weaverId !== params.weaverId) throw new AppError(ERROR_CODES.FORBIDDEN, "线材申领单不存在或无权操作");
    if (claim.status !== "confirmed" && claim.status !== "reserved") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "已导出直发的申领单不可取消");
    const nextClaim = await mustTransitionDoc(tx, COLLECTIONS.YARN_CLAIMS, claim, "cancelled", undefined, now, "线材申领单状态已变更，请刷新后重试");
    const supplierCost = addFen(claim.materialsCostFen, claim.shippingFeeFen);
    const poolRefund = claim.poolDebitFen ?? supplierCost;
    const refundKey = claim.version > 1 ? asLedgerEntryId(`${ledgerKeyYarnRefund(claim._id)}:v${claim.version}`) : ledgerKeyYarnRefund(claim._id);
    const lines: LedgerLine[] = [
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE, debitFen: supplierCost, creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: claim.weaverId, debitFen: ZERO_FEN, creditFen: poolRefund },
      ...(poolRefund !== supplierCost ? [{
        accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
        debitFen: poolRefund > supplierCost ? subFen(poolRefund, supplierCost) : ZERO_FEN,
        creditFen: poolRefund < supplierCost ? subFen(supplierCost, poolRefund) : ZERO_FEN,
      }] : []),
    ];
    await postLedgerEntry(tx, { _id: refundKey, eventType: "yarn_refund", bizId: claim._id, payeeId: claim.weaverId, lines, memo: `取消周度线材申领 ${claim._id} 退回个人线材池`, createdAt: now });
    return nextClaim;
  });
}
export async function exportSupplierCsvAndMarkDispatched(
  db: DbAdapter, params: { weekKey: string; nowUtcMs?: number },
): Promise<SupplierYarnCsvResult & { skippedMissingAddressClaimIds: string[] }> {
  const now = params.nowUtcMs ?? Date.now(), rawTrimmed = params.weekKey.trim(), normalizedWeekKey = normalizeWeekKey(rawTrimmed);
  if (!normalizedWeekKey) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "weekKey 不能为空");
  const baseBatchId = `YARN_${normalizedWeekKey}_${formatCstCompactYmd(now)}`;
  const weekVariants = buildWeekKeyVariants(rawTrimmed, normalizedWeekKey);
  const claims = weekVariants
    ? await db.findWhere<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, { status: "confirmed", weekKey: { $in: weekVariants } })
    : await db.findWhere<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, { status: "confirmed" }, (c) => normalizeWeekKey(c.weekKey) === normalizedWeekKey);
  const [addrMap, weaverMap] = claims.length === 0 ? [new Map<string, AddressDoc>(), new Map<string, UserDoc>()] : await loadClaimAddressAndWeaverMaps(db, claims);
  const eligibleClaims: YarnClaimDoc[] = [], skippedMissingAddressClaimIds: string[] = [];
  for (const c of claims) (addrMap.has(c.sendAddrId) ? eligibleClaims.push(c) : skippedMissingAddressClaimIds.push(c._id));
  if (eligibleClaims.length === 0) {
    const emptyBatchId = await allocateSameDayBatchId(
      baseBatchId,
      async (candidate) => !(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, yarnExportManifestId(candidate))),
      "线材导出",
    );
    return { ...buildSupplierYarnCsv(emptyBatchId, [], addrMap, weaverMap), skippedMissingAddressClaimIds };
  }
  const toManifestDoc = (bid: string, claimIds: string[]): SystemConfigDoc => {
    const payload = { exportBatchId: bid, weekKey: normalizedWeekKey, claimIds, skippedMissingAddressClaimIds, createdAt: now };
    return { _id: yarnExportManifestId(bid), kind: YARN_EXPORT_MANIFEST_KIND, ...payload, value: payload, updatedAt: now };
  };
  const exportBatchId = await allocateSameDayBatchId(baseBatchId, async (candidate) => (await db.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, toManifestDoc(candidate, []))).inserted, "线材导出");
  const movedFlags = new Array<boolean>(eligibleClaims.length).fill(false);
  let aborted = false, hasDispatchErr = false, outcomeUnknown = false;
  let rejectedIds: YarnClaimId[] = [];
  try {
    const settled = await runBoundedSettled(eligibleClaims, BATCH_CONCURRENCY, async (claim, idx) => {
      if (aborted) return;
      try {
        const tr = await transitionDoc(db, COLLECTIONS.YARN_CLAIMS, claim, "dispatched", { exportBatchId }, now);
        if (tr.moved) movedFlags[idx] = true;
      } catch (err: unknown) {
        aborted = true;
        throw err;
      }
    });
    if (settled.rejected.length > 0) {
      rejectedIds = settled.rejected.map((r) => r.item._id);
      throw settled.rejected[0]!.reason;
    }
  } catch (err: unknown) {
    hasDispatchErr = true;
    if (rejectedIds.length === 0) outcomeUnknown = true;
    throw err;
  } finally {
    const finalIdSet = new Set<string>(eligibleClaims.filter((_, idx) => movedFlags[idx]).map((c) => c._id));
    if (hasDispatchErr && !outcomeUnknown) {
      try {
        const curMap = await getManyByIds<YarnClaimDoc>(db, COLLECTIONS.YARN_CLAIMS, rejectedIds);
        for (const doc of curMap.values()) if (doc.exportBatchId === exportBatchId) finalIdSet.add(doc._id);
      } catch (err: unknown) {
        outcomeUnknown = true;
        console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "exportSupplierCsv.reconcileClaimsFailed", exportBatchId, error: err instanceof Error ? err.message : String(err) }));
      }
    }
    if (!outcomeUnknown) {
      const movedIds = eligibleClaims.map((c) => c._id).filter((id) => finalIdSet.has(id));
      const persist = () => (movedIds.length > 0
        ? db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, toManifestDoc(exportBatchId, movedIds))
        : db.remove(COLLECTIONS.CONFIG, yarnExportManifestId(exportBatchId)));
      if (hasDispatchErr) {
        await persist().catch((err: unknown) => {
          console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "exportSupplierCsv.finalizeManifestFailed", exportBatchId, movedCount: movedIds.length, error: err instanceof Error ? err.message : String(err) }));
        });
      } else await persist();
    }
  }
  const movedClaims = eligibleClaims.filter((_, idx) => movedFlags[idx]);
  return { ...buildSupplierYarnCsv(exportBatchId, movedClaims, addrMap, weaverMap), skippedMissingAddressClaimIds };
}
const loadYarnClaimsByBatchId = async (db: DbAdapter, bid: string): Promise<YarnClaimDoc[]> =>
  (await db.findWhere<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, { exportBatchId: bid })).sort((a, b) => a._id.localeCompare(b._id));
export async function redownloadSupplierYarnCsv(db: DbAdapter, exportBatchId: string): Promise<SupplierYarnCsvResult> {
  const cleanInput = exportBatchId.trim();
  if (!cleanInput) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "exportBatchId 不能为空");
  let resolvedBatchId = cleanInput, manifest = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, yarnExportManifestId(cleanInput));
  let preloadedClaims: YarnClaimDoc[] | null = null;
  if (!manifest) {
    const normWeek = normalizeWeekKey(cleanInput), weekVariants = buildWeekKeyVariants(cleanInput, normWeek);
    if (weekVariants) {
      const weekClaims = await db.findWhere<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, {
        status: { $in: [...EXPORTED_YARN_CLAIM_STATUSES] },
        weekKey: { $in: weekVariants },
      });
      const candidateBatchIds = [...new Set(weekClaims.map((c) => c.exportBatchId?.trim() ?? "").filter(Boolean))];
      if (candidateBatchIds.length > 0) {
        const manifestMap = await getManyByIds<SystemConfigDoc>(db, COLLECTIONS.CONFIG, candidateBatchIds.map(yarnExportManifestId));
        manifest = pickLatestManifest([...manifestMap.values()]) ?? await findWeekManifest(db, normWeek, { kind: YARN_EXPORT_MANIFEST_KIND });
        if (!manifest) resolvedBatchId = pickLatestMissingManifestBatchId(candidateBatchIds, weekClaims);
      } else {
        manifest = await findWeekManifestFallback(db, normWeek);
      }
    } else {
      const directClaims = await loadYarnClaimsByBatchId(db, cleanInput);
      if (directClaims.length > 0) preloadedClaims = directClaims;
      else {
        manifest = await findWeekManifestFallback(db, normWeek);
        if (!manifest) preloadedClaims = [];
      }
    }
    if (manifest) resolvedBatchId = resolveManifestBatchId(manifest);
  }
  const manifestClaimIds = readConfigValue<unknown>(manifest, "claimIds", undefined);
  let orderedClaims: YarnClaimDoc[];
  if (Array.isArray(manifestClaimIds) && manifestClaimIds.length > 0) {
    const idList = manifestClaimIds.filter((id): id is string => typeof id === "string" && id.length > 0);
    const claimMap = await getManyByIds<YarnClaimDoc>(db, COLLECTIONS.YARN_CLAIMS, idList.map((id) => asYarnClaimId(id)));
    orderedClaims = idList.map((id) => claimMap.get(id)).filter((c): c is YarnClaimDoc => Boolean(c));
  } else {
    orderedClaims = preloadedClaims ?? await loadYarnClaimsByBatchId(db, resolvedBatchId);
  }
  if (!manifest && orderedClaims.length === 0) throw new AppError(ERROR_CODES.NOT_FOUND, `未找到线材导出批次：${cleanInput}`);
  const [addrMap, weaverMap] = await loadClaimAddressAndWeaverMaps(db, orderedClaims);
  return buildSupplierYarnCsv(resolvedBatchId, orderedClaims, addrMap, weaverMap);
}
export async function confirmYarnClaimReceived(
  db: DbAdapter, params: { claimId: YarnClaimId; weaverId: UserId; confirmPhotoFileId?: string; nowUtcMs?: number },
): Promise<YarnClaimDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const claim = await db.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, params.claimId);
  if (!claim || claim.weaverId !== params.weaverId || claim.status !== "dispatched") throw new AppError(ERROR_CODES.FORBIDDEN, "该申领单当前不可确认收货");
  return mustTransitionDoc(db, COLLECTIONS.YARN_CLAIMS, claim, "received", { receivedConfirmedAt: now, confirmPhotoFileId: params.confirmPhotoFileId }, now, "申领单状态已变更");
}
export interface BindWeaverBankCardResult {
  weaverId: string; realName: string; bankName: string; bankCardLast4: string; bankCardMasked: string; verifyLevel: UserDoc["verifyLevel"];
}
export async function bindWeaverBankCard(
  db: DbAdapter, params: { weaverId: string; realName: string; bankName: string; bankCardNo: string; bankCryptoSecret: string; nowUtcMs?: number },
): Promise<BindWeaverBankCardResult> {
  const now = params.nowUtcMs ?? Date.now();
  const realName = typeof params.realName === "string" ? params.realName.trim() : "", bankName = typeof params.bankName === "string" ? params.bankName.trim() : "";
  if (realName.length < 2 || realName.length > 30 || /\d/.test(realName) || FORBIDDEN_REAL_NAME_CHARS_RE.test(realName)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "收款人真实姓名格式不正确（须为 2-30 位不含数字及特殊符号的姓名）");
  }
  if (FAKE_REAL_NAMES.has(realName)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请填写真实银行开户姓名");
  if (bankName.length < 2 || bankName.length > 40 || /[\r\n\t]/.test(bankName)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "开户行名称须为 2-40 个有效字符");
  const { encrypted, last4 } = encryptBankCard(params.bankCardNo, params.bankCryptoSecret);
  let trippedDirty = false;
  const upd = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, asUserId(params.weaverId), () => true, (u) => {
    const isApprovedLive = u.funnelStage === "approved" && u.pool === "live";
    const nextAlias = isApprovedLive && u.weaverNo ? formatDoudianAddressAlias({ shopId: u.doudianShopId ?? "D1", weaverNo: u.weaverNo, realName, fallbackCarrierTag: u.fallbackCarrierTag }) : u.doudianAddressAlias;
    const shouldTripDirty = isApprovedLive && u.doudianAddrSyncState === "synced" && (Boolean(u.realName && u.realName !== realName) || Boolean(u.doudianAddressAlias && nextAlias && u.doudianAddressAlias !== nextAlias));
    trippedDirty = shouldTripDirty;
    return {
      ...u, realName, bankName, bankCardLast4: last4, bankCardEncrypted: encrypted, verifyLevel: u.verifyLevel === "full" ? "full" : "payee",
      ...(nextAlias !== undefined ? { doudianAddressAlias: nextAlias } : {}), ...(shouldTripDirty ? { doudianAddrSyncState: "dirty_addr_changed" as const } : {}), updatedAt: now,
    };
  });
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到织女账号");
  if (trippedDirty) {
    await revertPendingOffersAndAlertDirtyAddress(db, upd.doc._id, "实名或收款姓名变更导致抖店发件别名变动", now);
  }
  return { weaverId: upd.doc._id, realName, bankName, bankCardLast4: last4, bankCardMasked: maskBankCard(last4), verifyLevel: upd.doc.verifyLevel };
}
interface PayoutLedgerStats {
  lastPayoutAtByWeaver: Map<string, number>;
  returnEntriesByWeaver: Map<string, Array<{ pkgId: PackageId; amountFen: number; createdAt: number }>>;
  entityLedgerNetByWeaver: Map<string, number>;
  hasPayableLedgerByWeaver: Set<string>;
  entityNetsByWeaver: Map<string, Map<string, number>>;
}
function collectPayoutLedgerStats(
  dedupLedgers: ReadonlyMap<string, LedgerEntryDoc>, scopeEntity: string | undefined, opts?: { asOfUtcMs?: number; excludeBatchId?: string; includeEntities?: boolean },
): PayoutLedgerStats {
  const lastPayoutAtByWeaver = new Map<string, number>(), entityLedgerNetByWeaver = new Map<string, number>();
  const hasPayableLedgerByWeaver = new Set<string>(), entityNetsByWeaver = new Map<string, Map<string, number>>();
  const returnEntriesByWeaver = new Map<string, Array<{ pkgId: PackageId; amountFen: number; createdAt: number }>>();
  for (const entry of dedupLedgers.values()) {
    if (opts?.asOfUtcMs !== undefined && entry.createdAt > opts.asOfUtcMs) continue;
    if (opts?.excludeBatchId && entry.settlementBatchId === opts.excludeBatchId) continue;
    const inScope = !scopeEntity || matchesLegalEntityScope(entry.legalEntityId, scopeEntity);
    const entKey = entry.legalEntityId?.trim() || "sole_prop";
    for (const line of entry.lines) {
      if (line.accountCode !== LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE || !line.subAccountId) continue;
      const delta = (line.creditFen as number) - (line.debitFen as number);
      if (opts?.includeEntities) {
        hasPayableLedgerByWeaver.add(line.subAccountId);
        let entMap = entityNetsByWeaver.get(line.subAccountId);
        if (!entMap) entityNetsByWeaver.set(line.subAccountId, (entMap = new Map<string, number>()));
        entMap.set(entKey, (entMap.get(entKey) ?? 0) + delta);
        if (scopeEntity && inScope) entityLedgerNetByWeaver.set(line.subAccountId, (entityLedgerNetByWeaver.get(line.subAccountId) ?? 0) + delta);
      }
      if (!inScope) continue;
      if (entry.eventType === "payout" && delta < 0) {
        if (entry.createdAt > (lastPayoutAtByWeaver.get(line.subAccountId) ?? -1)) lastPayoutAtByWeaver.set(line.subAccountId, entry.createdAt);
      } else if ((entry.eventType === "return_advance" || entry.eventType === "return_resale_balance") && delta > 0 && entry.bizId) {
        pushToMapList(returnEntriesByWeaver, line.subAccountId, { pkgId: asPackageId(entry.bizId), amountFen: delta, createdAt: entry.createdAt });
      }
    }
  }
  return { lastPayoutAtByWeaver, returnEntriesByWeaver, entityLedgerNetByWeaver, hasPayableLedgerByWeaver, entityNetsByWeaver };
}
function countReturnStationPackagesForPayout(
  weaverId: string, remainingReturnFen: number, alreadyIncludedPkgIds: readonly PackageId[], stats: PayoutLedgerStats,
): number {
  if (remainingReturnFen <= 0) return 0;
  const countedSet = new Set<string>(alreadyIncludedPkgIds), lastPayoutAt = stats.lastPayoutAtByWeaver.get(weaverId) ?? -1;
  const myRetEntries = stats.returnEntriesByWeaver.get(weaverId) ?? [];
  let remaining = remainingReturnFen, count = 0;
  const takeEntries = (entries: ReadonlyArray<{ pkgId: PackageId; amountFen: number; createdAt: number }>, newestFirst: boolean) => {
    const byPkg = new Map<PackageId, { amountFen: number; sortAt: number }>();
    for (const e of entries) {
      if (countedSet.has(e.pkgId)) continue;
      const prev = byPkg.get(e.pkgId);
      byPkg.set(e.pkgId, { amountFen: (prev?.amountFen ?? 0) + e.amountFen, sortAt: prev ? (newestFirst ? Math.max(prev.sortAt, e.createdAt) : Math.min(prev.sortAt, e.createdAt)) : e.createdAt });
    }
    for (const [pkgId, info] of [...byPkg.entries()].sort((a, b) => (newestFirst ? b[1].sortAt - a[1].sortAt : a[1].sortAt - b[1].sortAt) || a[0].localeCompare(b[0]))) {
      if (info.amountFen <= remaining) { countedSet.add(pkgId); remaining -= info.amountFen; count++; }
    }
  };
  takeEntries(myRetEntries.filter((e) => e.createdAt > lastPayoutAt), false);
  if (remaining > 0 && lastPayoutAt >= 0) takeEntries(myRetEntries.filter((e) => e.createdAt <= lastPayoutAt), true);
  return count;
}
function getPackageAccruedPayableFen(pkgId: PackageId, weaverId: string, ledgerMap: ReadonlyMap<string, LedgerEntryDoc>): Fen | null {
  const entry = ledgerMap.get(ledgerKeyAccrue(pkgId)) ?? ledgerMap.get(ledgerKeyLossComp(pkgId));
  if (!entry) return null;
  let credited = 0;
  for (const l of entry.lines) if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE && l.subAccountId === weaverId) credited += (l.creditFen as number) - (l.debitFen as number);
  return credited > 0 && Number.isSafeInteger(credited) ? asFen(credited) : null;
}
async function loadPayoutUsersAndLedgers(db: DbAdapter, weaverIds: readonly UserId[], pkgIds: readonly PackageId[]) {
  const [userMap, ledgerMap, payeeLedgers, subLedgers] = await Promise.all([
    getManyByIds<UserDoc>(db, COLLECTIONS.USERS, weaverIds),
    pkgIds.length > 0 ? getManyByIds<LedgerEntryDoc>(db, COLLECTIONS.LEDGER_ENTRIES, pkgIds.flatMap((pid) => [ledgerKeyAccrue(pid), ledgerKeyLossComp(pid)])) : Promise.resolve(new Map<string, LedgerEntryDoc>()),
    weaverIds.length > 0 ? findWhereChunked<LedgerEntryDoc>(db, COLLECTIONS.LEDGER_ENTRIES, "payeeId", weaverIds) : Promise.resolve([] as LedgerEntryDoc[]),
    weaverIds.length > 0 ? findWhereChunked<LedgerEntryDoc>(db, COLLECTIONS.LEDGER_ENTRIES, "subAccountIds", weaverIds) : Promise.resolve([] as LedgerEntryDoc[]),
  ]);
  return { userMap, ledgerMap, dedupLedgers: new Map<string, LedgerEntryDoc>([...payeeLedgers, ...subLedgers].map((e) => [e._id, e])) };
}
export async function createSettlementBatchAndExportBankCsv(
  db: DbAdapter, nowUtcMs: number = Date.now(), bankCryptoSecret?: string, legalEntityId?: string, opts?: { excelSafeBankCard?: boolean },
): Promise<BankPayoutCsvBase & { skippedUnboundWeavers: string[] }> {
  const ymd = formatCstCompactYmd(nowUtcMs), scopeEntity = legalEntityId?.trim() || undefined;
  const [openBatches, accounts, allReadyPkgs, returnedPkgs] = await Promise.all([
    db.findWhere<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, { status: { $in: ["exported", "confirming"] } }, undefined, { limit: 1 }),
    db.findWhere<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, { payableBalanceFen: { $gt: 0 } }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.PAYOUT_ELIGIBLE } }),
    scopeEntity ? db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "returned" }) : Promise.resolve([] as OrderPackageDoc[]),
  ]);
  if (openBatches.length > 0) throw new AppError(ERROR_CODES.CAS_CONFLICT, openBatchConflictMsg(openBatches[0]!._id));
  const batchId = asSettlementBatchId(await allocateSameDayBatchId(`batch_${ymd}`, async (candidate) => {
    const existing = await db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(candidate));
    if (!existing) return true;
    if (isOpenSettlementStatus(existing.status)) throw new AppError(ERROR_CODES.CAS_CONFLICT, openBatchConflictMsg(existing._id));
    return false;
  }, "结款"));
  const { userMap, ledgerMap, dedupLedgers } = await loadPayoutUsersAndLedgers(db, accounts.map((a) => a.userId), allReadyPkgs.map((p) => p._id));
  const returnStats = collectPayoutLedgerStats(dedupLedgers, scopeEntity, { includeEntities: true });
  const { entityLedgerNetByWeaver, hasPayableLedgerByWeaver, entityNetsByWeaver } = returnStats;
  const scopedPkgsByWeaver = new Map<string, OrderPackageDoc[]>(), otherEntityWeavers = new Set<string>();
  for (const p of allReadyPkgs) {
    if (!p.assignedWeaverId) continue;
    if (matchesLegalEntityScope(p.legalEntityId, scopeEntity)) pushToMapList(scopedPkgsByWeaver, p.assignedWeaverId, p);
    else otherEntityWeavers.add(p.assignedWeaverId);
  }
  for (const p of returnedPkgs) {
    if (p.assignedWeaverId && !matchesLegalEntityScope(p.legalEntityId, scopeEntity)) otherEntityWeavers.add(p.assignedWeaverId);
  }
  const periodLabel = formatPayoutPeriodLabel(ymd);
  const csvRows: BankPayoutCsvRow[] = [], items: SettlementBatchItem[] = [], skippedUnboundWeavers: string[] = [], decryptFailedWeavers: DecryptFailure[] = [];
  let totalFen = ZERO_FEN;
  for (const acc of accounts) {
    const user = userMap.get(acc.userId);
    if (!user?.realName || !user.bankCardEncrypted) { skippedUnboundWeavers.push(acc.userId); continue; }
    const ledgerScopedCapFen: Fen = scopeEntity && hasPayableLedgerByWeaver.has(acc.userId)
      ? asNonNegativeFen(Math.max(0, Math.min(acc.payableBalanceFen as number, entityLedgerNetByWeaver.get(acc.userId) ?? 0))) : acc.payableBalanceFen;
    const myScopedPkgs = [...(scopedPkgsByWeaver.get(acc.userId) ?? [])].sort((a, b) => a.updatedAt - b.updatedAt || a._id.localeCompare(b._id));
    const includedPkgIds: PackageId[] = [];
    let includedPkgSum = ZERO_FEN;
    for (const p of myScopedPkgs) {
      const pkgPayable = getPackageAccruedPayableFen(p._id, acc.userId, ledgerMap);
      if (pkgPayable === null) continue;
      if ((includedPkgSum as number) + (pkgPayable as number) <= (ledgerScopedCapFen as number)) { includedPkgIds.push(p._id); includedPkgSum = addFen(includedPkgSum, pkgPayable); }
    }
    const payoutAmountFen: Fen = scopeEntity
      ? (hasPayableLedgerByWeaver.has(acc.userId) ? ledgerScopedCapFen : otherEntityWeavers.has(acc.userId) ? includedPkgSum : acc.payableBalanceFen)
      : acc.payableBalanceFen;
    if (payoutAmountFen <= 0) continue;
    const row = tryBuildBankPayoutRow({
      batchId, weaverId: acc.userId, weaverNo: user.weaverNo, periodLabel, realName: user.realName, bankName: user.bankName, bankCardEncrypted: user.bankCardEncrypted,
      packageIds: includedPkgIds, includedPkgSumFen: includedPkgSum as number, amountFen: payoutAmountFen, bankCryptoSecret, returnStats,
    }, decryptFailedWeavers);
    if (!row) continue;
    totalFen = addFen(totalFen, payoutAmountFen);
    csvRows.push(row);
    let entityAmounts: Record<string, Fen> | undefined;
    let soleEntity: string | undefined;
    if (!scopeEntity) {
      const posEnts = [...(entityNetsByWeaver.get(acc.userId)?.entries() ?? [])].filter(([, net]) => net > 0).sort(([a], [b]) => a.localeCompare(b));
      if (posEnts.length === 1) soleEntity = posEnts[0]![0];
      else if (posEnts.length > 1) {
        let remaining = payoutAmountFen as number;
        const alloc: Record<string, Fen> = {};
        for (const [ent, net] of posEnts) {
          if (remaining <= 0) break;
          const take = Math.min(net, remaining);
          if (take > 0) { alloc[ent] = asPositiveFen(take); remaining -= take; }
        }
        if (remaining > 0) alloc.sole_prop = asPositiveFen(((alloc.sole_prop ?? 0) as number) + remaining);
        const allocKeys = Object.keys(alloc);
        if (allocKeys.length > 1) entityAmounts = alloc;
        else if (allocKeys.length === 1) soleEntity = allocKeys[0];
      }
    }
    items.push({
      weaverId: acc.userId, weaverNo: user.weaverNo, realName: user.realName, bankCard: maskBankCard(user.bankCardLast4 ?? row.plainBankCard),
      amountFen: payoutAmountFen, packageIds: includedPkgIds, status: "pending",
      ...(entityAmounts ? { entityAmounts } : {}),
      ...(soleEntity ? { soleEntity } : {}),
    });
  }
  throwOnBankDecryptFailures(decryptFailedWeavers, skippedUnboundWeavers);
  await db.transaction(async (tx) => {
    if (await tx.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, batchId)) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `结款批次并发冲突：${batchId}`);
    const lock = await tx.get<{ _id: string; activeBatchId?: string }>(COLLECTIONS.CONFIG, SETTLEMENT_LOCK_ID);
    if (lock?.activeBatchId) {
      const activeBatch = await tx.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(lock.activeBatchId));
      if (activeBatch && isOpenSettlementStatus(activeBatch.status)) throw new AppError(ERROR_CODES.CAS_CONFLICT, openBatchConflictMsg(activeBatch._id));
    }
    const isEmpty = items.length === 0;
    const batchDoc: SettlementBatchDoc = {
      _id: batchId, batchDate: ymd, ...(scopeEntity ? { legalEntityId: scopeEntity } : {}), payeeCount: items.length, totalAmountFen: totalFen, items,
      status: isEmpty ? "paid" : "exported", createdAt: nowUtcMs, ...(isEmpty ? { paidAt: nowUtcMs } : {}),
    };
    if (!(await tx.insert(COLLECTIONS.SETTLEMENT_BATCHES, batchDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `结款批次并发冲突：${batchId}`);
    if (!isEmpty) await tx.put(COLLECTIONS.CONFIG, { _id: SETTLEMENT_LOCK_ID, activeBatchId: batchId, value: { activeBatchId: batchId }, updatedAt: nowUtcMs });
  });
  return { batchId, payeeCount: items.length, totalAmountFen: totalFen, ...buildBankCsvOutputs(csvRows, opts?.excelSafeBankCard), skippedUnboundWeavers, decryptFailedWeavers };
}
export async function redownloadBankPayoutCsv(
  db: DbAdapter, params: { batchId: SettlementBatchId; bankCryptoSecret?: string; excelSafeBankCard?: boolean },
): Promise<BankPayoutCsvBase & { status: SettlementBatchDoc["status"] }> {
  const batch = await loadSettlementBatch(db, params.batchId, "结款批次已作废，不可重新下载");
  const periodLabel = formatPayoutPeriodLabel(batch.batchDate, batch.createdAt);
  const { userMap, ledgerMap: pkgLedgerMap, dedupLedgers } = await loadPayoutUsersAndLedgers(db, batch.items.map((i) => i.weaverId), batch.items.flatMap((i) => i.packageIds));
  const returnStats = collectPayoutLedgerStats(dedupLedgers, batch.legalEntityId, { asOfUtcMs: batch.createdAt, excludeBatchId: batch._id });
  const csvRows: BankPayoutCsvRow[] = [], decryptFailedWeavers: DecryptFailure[] = [];
  let includedTotalFen = ZERO_FEN;
  for (const item of batch.items) {
    const user = userMap.get(item.weaverId);
    if (!user?.bankCardEncrypted) { decryptFailedWeavers.push({ weaverId: item.weaverId, reason: "收款人未找到或未绑定银行卡" }); continue; }
    let includedPkgSum = 0;
    for (const pid of item.packageIds) includedPkgSum += (getPackageAccruedPayableFen(pid, item.weaverId, pkgLedgerMap) as number | null) ?? 0;
    const row = tryBuildBankPayoutRow({
      batchId: batch._id, weaverId: item.weaverId, weaverNo: item.weaverNo ?? user.weaverNo, periodLabel, realName: item.realName, bankName: user.bankName, bankCardEncrypted: user.bankCardEncrypted,
      packageIds: item.packageIds, includedPkgSumFen: includedPkgSum, amountFen: item.amountFen, bankCryptoSecret: params.bankCryptoSecret, returnStats,
    }, decryptFailedWeavers);
    if (!row) continue;
    csvRows.push(row); includedTotalFen = addFen(includedTotalFen, item.amountFen);
  }
  throwOnBankDecryptFailures(decryptFailedWeavers);
  return { batchId: batch._id, status: batch.status, payeeCount: csvRows.length, totalAmountFen: includedTotalFen, ...buildBankCsvOutputs(csvRows, params.excelSafeBankCard), decryptFailedWeavers };
}
async function hasPayoutLedgerEntryTx(tx: DbReadWrite, batchId: string, item: SettlementBatchItem): Promise<boolean> {
  const baseKey = ledgerKeyPayout(batchId, item.weaverId);
  if (await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, baseKey)) return true;
  for (const [ent, amt] of Object.entries(item.entityAmounts ?? {})) {
    if ((amt as number) > 0 && (await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId(`${baseKey}:${ent}`)))) return true;
  }
  return false;
}
export async function voidSettlementBatch(db: DbAdapter, params: { batchId: SettlementBatchId; reason: string; now?: number }): Promise<SettlementBatchDoc> {
  const cleanBatchId = params.batchId, reason = params.reason.trim(), now = params.now ?? Date.now();
  if (!reason) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "作废原因不能为空");
  return db.transaction(async (tx) => {
    const batch = await loadSettlementBatch(tx, cleanBatchId);
    if (batch.status === "voided") return batch;
    const isStaleConfirming = batch.status === "confirming" && !hasActiveConfirmLease(batch, now) && typeof batch.confirmingAt === "number" && now - batch.confirmingAt >= CONFIRMING_STALE_VOID_MS;
    if (batch.status !== "exported" && !isStaleConfirming) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `仅 exported 或超时滞留的 confirming 状态且未发生打款的批次可作废（当前：${batch.status}）`);
    if (batch.items.some((it) => it.status === "paid")) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该批次已存在已打款收款人，禁止整批作废");
    for (const it of batch.items) {
      if (await hasPayoutLedgerEntryTx(tx, batch._id, it)) {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `收款人 ${it.weaverId} 已登记本批打款凭证，禁止整批作废`);
      }
    }
    const tr = await transitionSettlementBatchStatus(
      tx, batch._id, "voided",
      (cur) => cur.status === batch.status && cur.confirmLeaseOwner === batch.confirmLeaseOwner && cur.confirmLeaseExpiresAt === batch.confirmLeaseExpiresAt,
      () => ({ ...CLEAR_CONFIRM_LEASE, voidedAt: now, voidReason: reason }),
    );
    if (!tr.updated || !tr.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, BATCH_CHANGED_MSG);
    await releaseSettlementLockTx(tx, batch._id, now);
    return tr.doc;
  });
}
export async function confirmSettlementBatchPaid(
  db: DbAdapter, batchId: SettlementBatchId, nowUtcMs: number = Date.now(),
  opts?: { failedWeaverIds?: readonly UserId[]; failReasons?: Readonly<Record<string, string>> },
): Promise<{ paidPayees: number; failedPayees: number; settledPackages: number }> {
  const cleanBatchId = batchId;
  const failedSet = new Set(Array.isArray(opts?.failedWeaverIds) ? opts.failedWeaverIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0) : []);
  const leaseOwner = `lease_${crypto.randomBytes(8).toString("hex")}`, leaseExpiresAt = nowUtcMs + CONFIRMING_STALE_VOID_MS;
  const markFailedItem = (item: SettlementBatchItem): SettlementBatchItem => ({ ...item, status: "failed", failReason: opts?.failReasons?.[item.weaverId]?.trim() || "银行转账失败，保留余额待下批重试" });
  const claimed = await db.transaction(async (tx) => {
    const cur = await loadSettlementBatch(tx, cleanBatchId, "结款批次已作废，不可确认打款");
    if (cur.status === "paid") return { alreadyPaid: true as const, batch: cur };
    if (cur.status === "exported") {
      const tr = await transitionSettlementBatchStatus(
        tx, cleanBatchId, "confirming", (b) => b.status === "exported",
        (b) => ({ items: b.items.map((item) => (failedSet.has(item.weaverId) ? markFailedItem(item) : item)), confirmingAt: nowUtcMs, confirmLeaseOwner: leaseOwner, confirmLeaseExpiresAt: leaseExpiresAt }),
      );
      if (!tr.updated || !tr.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, BATCH_CHANGED_MSG);
      return { alreadyPaid: false as const, batch: tr.doc };
    }
    if (cur.status === "confirming") {
      if (hasActiveConfirmLease(cur, nowUtcMs)) throw new AppError(ERROR_CODES.CAS_CONFLICT, CONFIRMING_BUSY_MSG);
      let nextItems: SettlementBatchItem[] = cur.items;
      if (opts?.failedWeaverIds !== undefined) {
        if (cur.items.some((i) => i.status === "failed" && !failedSet.has(i.weaverId))) throw new AppError(ERROR_CODES.CAS_CONFLICT, "结款批次正在核销中，禁止移除已登记的失败收款人名单");
        nextItems = [];
        for (const item of cur.items) {
          if (failedSet.has(item.weaverId) && item.status !== "failed") {
            if (item.status === "paid" || (await hasPayoutLedgerEntryTx(tx, cleanBatchId, item))) {
              throw new AppError(ERROR_CODES.CAS_CONFLICT, `收款人 ${item.weaverId} 已完成打款入账，不可标记为失败`);
            }
            if (item.status === "pending") { nextItems.push(markFailedItem(item)); continue; }
          }
          nextItems.push(item);
        }
      }
      const patched = await atomicPatchStateDoc(
        tx, COLLECTIONS.SETTLEMENT_BATCHES, cleanBatchId,
        (b) => b.status === "confirming" && !hasActiveConfirmLease(b, nowUtcMs),
        () => ({ items: nextItems, confirmLeaseOwner: leaseOwner, confirmLeaseExpiresAt: leaseExpiresAt }),
      );
      if (!patched.updated || !patched.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, CONFIRMING_BUSY_MSG);
      return { alreadyPaid: false as const, batch: patched.doc };
    }
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `结款批次当前状态 (${cur.status}) 不可确认打款`);
  });
  if (claimed.alreadyPaid) return { paidPayees: 0, failedPayees: 0, settledPackages: 0 };
  const batch = claimed.batch;
  let paidPayees = 0, failedPayees = 0, settledPackages = 0;
  const updatedItems: SettlementBatchItem[] = new Array(batch.items.length);
  const leaseGuard = (b: SettlementBatchDoc) => b.status === "confirming" && b.confirmLeaseOwner === leaseOwner;
  try {
    await runBounded(batch.items, BATCH_CONCURRENCY, async (item, idx) => {
      if (item.status === "failed") { failedPayees++; updatedItems[idx] = item; return; }
      const itemRes = await db.transaction(async (tx) => {
        const curBatch = await tx.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, cleanBatchId);
        if (!curBatch || curBatch.status !== "confirming" || curBatch.confirmLeaseOwner !== leaseOwner) {
          throw new AppError(ERROR_CODES.CAS_CONFLICT, LEASE_CONFLICT_MSG);
        }
        const curItem = curBatch.items[idx]?.weaverId === item.weaverId
          ? curBatch.items[idx]!
          : curBatch.items.find((it) => it.weaverId === item.weaverId);
        if (!curItem || curItem.status === "failed") {
          return { failed: true as const, paidDelta: 0, settledDelta: 0, nextItem: curItem ?? item };
        }
        let paidDelta = 0;
        if (curItem.status !== "paid") {
          const splitEntries = !batch.legalEntityId && curItem.entityAmounts
            ? Object.entries(curItem.entityAmounts).filter(([, v]) => (v as number) > 0).sort(([a], [b]) => a.localeCompare(b))
            : [];
          const baseKey = ledgerKeyPayout(cleanBatchId, curItem.weaverId);
          const payouts = splitEntries.length > 1
            ? splitEntries.map(([ent, amtFen]) => ({ id: asLedgerEntryId(`${baseKey}:${ent}`), legalEntityId: ent, amountFen: asPositiveFen(amtFen), memo: `14天批量结款批次 ${cleanBatchId} 委托加工费汇出（主体 ${ent}）` }))
            : [{ id: baseKey, legalEntityId: batch.legalEntityId ?? curItem.soleEntity, amountFen: curItem.amountFen, memo: `14天批量结款批次 ${cleanBatchId} 委托加工费汇出` }];
          for (const p of payouts) {
            const postRes = await postLedgerPair(tx, {
              _id: p.id, eventType: "payout", bizId: cleanBatchId, ...(p.legalEntityId ? { legalEntityId: p.legalEntityId } : {}),
              payeeId: curItem.weaverId, settlementBatchId: cleanBatchId, debitAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
              debitSubAccountId: curItem.weaverId, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, amountFen: p.amountFen, memo: p.memo, createdAt: nowUtcMs,
            });
            if (postRes.posted) paidDelta = 1;
          }
        }
        let settledDelta = 0;
        for (const pkgId of curItem.packageIds) {
          const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(pkgId));
          if (freshPkg && (freshPkg.status === "settled_ready" || freshPkg.status === "lost_compensated")) {
            if ((await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "settled", { settledBatchId: cleanBatchId }, nowUtcMs)).moved) settledDelta++;
          }
        }
        return {
          failed: false as const,
          paidDelta,
          settledDelta,
          nextItem: curItem.status === "paid" ? curItem : { ...curItem, status: "paid" as const, paidAt: nowUtcMs },
        };
      });
      if (itemRes.failed) failedPayees++;
      paidPayees += itemRes.paidDelta;
      settledPackages += itemRes.settledDelta;
      updatedItems[idx] = itemRes.nextItem;
    });
    await db.transaction(async (tx) => {
      const allTerminal = updatedItems.every((it) => it.status === "paid" || it.status === "failed");
      const basePatch = { items: updatedItems, ...CLEAR_CONFIRM_LEASE };
      const res = allTerminal
        ? await transitionSettlementBatchStatus(tx, cleanBatchId, "paid", leaseGuard, () => ({ ...basePatch, paidAt: nowUtcMs }))
        : await atomicPatchStateDoc(tx, COLLECTIONS.SETTLEMENT_BATCHES, cleanBatchId, leaseGuard, () => basePatch);
      if (!res.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, LEASE_CONFLICT_MSG);
      if (allTerminal) await releaseSettlementLockTx(tx, cleanBatchId, nowUtcMs);
    });
    return { paidPayees, failedPayees, settledPackages };
  } catch (err) {
    let released = false, releaseErr: string | undefined;
    try {
      released = (await atomicPatchStateDoc(db, COLLECTIONS.SETTLEMENT_BATCHES, cleanBatchId, leaseGuard, () => CLEAR_CONFIRM_LEASE)).updated;
    } catch (relErr: unknown) {
      releaseErr = relErr instanceof Error ? relErr.message : String(relErr);
    }
    if (!released) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "confirmSettlementBatch.releaseLeaseMissed", batchId: cleanBatchId, leaseOwner, ...(releaseErr ? { error: releaseErr } : {}) }));
    throw err;
  }
}