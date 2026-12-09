import crypto from "node:crypto";
import {
  COLLECTIONS, MINUTE_MS, formatCstCompactYmd, formatCstWeekKey, formatDoudianAddressAlias, formatYuan,
  AppError, ERROR_CODES, ZERO_FEN, addFen, asFen, asNonNegativeFen, asPositiveFen, mulFen, subFen,
  LEDGER_ACCOUNT_CODES,
  type Fen, type AddressDoc, type LedgerEntryDoc, type LedgerLine, type OrderPackageDoc,
  type RecruitFunnelDoc, type SettlementBatchDoc, type SettlementBatchItem, type SystemConfigDoc,
  type UserDoc, type WeaverAccountDoc, type YarnCatalogDoc, type YarnClaimDoc,
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../kit/address.ts";
import { runBounded } from "../kit/concurrency.ts";
import { readConfigValue } from "../kit/config.ts";
import { decryptBankCard, encryptBankCard, maskBankCard } from "../kit/crypto.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import { matchesLegalEntityScope } from "../kit/doudian.ts";
import {
  ledgerKeyAccrue, ledgerKeyLossComp, ledgerKeyPayout, ledgerKeyYarnRefund,
  recruitFunnelId, weaverAccountId, yarnClaimId,
} from "../kit/ids.ts";
import { debitYarnPoolAtomic, postLedgerEntry, postLedgerPair } from "../kit/ledger.ts";
import { sumPackageCraftFen } from "../kit/orderLifecycle.ts";
import { requireString } from "../kit/parse.ts";
import { mustTransitionDoc, transitionDoc } from "../kit/transition.ts";

export type { SettlementBatchDoc, SettlementBatchItem } from "@wxtz/shared";

const MAX_YARN_ITEMS = 200;
const BATCH_CONCURRENCY = 16;
const UTF8_BOM = "\uFEFF";
const CSV_CRLF = "\r\n";
const FORBIDDEN_REAL_NAME_CHARS_RE = /[=+\-@,\r\n\t]/;
const FAKE_REAL_NAMES = new Set(["默认收款人", "测试用户", "未填写", "未知"]);
const SETTLEMENT_LOCK_ID = "settlementBatchLock";
const CONFIRMING_STALE_VOID_MS = 5 * MINUTE_MS;
const openBatchConflictMsg = (id: string) =>
  `尚有未确认打款的结款批次 (${id})，请先确认汇出完成后再生成新批次，严防重复打款`;

type YarnQtyInput = ReadonlyArray<{ yarnCode: string; qty: number }>;
type DecryptFailure = { weaverId: string; reason: string };
interface BankPayoutCsvRow { realName: string; plainBankCard: string; amountFen: Fen; memo: string }
interface SupplierYarnCsvResult { exportBatchId: string; exportedClaimCount: number; csvContent: string }
interface BankPayoutCsvBase {
  batchId: string;
  payeeCount: number;
  totalAmountFen: Fen;
  csvContent: string;
  excelSafeCsvContent: string;
  decryptFailedWeavers: DecryptFailure[];
}

/** Default hidden redemption rate per 1 skein (`510 Fen` = ¥5.10, JZH base-12 skein + bundled shipping). */
export const DEFAULT_SKEIN_REDEEM_UNIT_FEN: Fen = asFen(510);

export function computeRedeemableSkeins(
  yarnPoolBalanceFen: number,
  skeinRedeemUnitFen: number = DEFAULT_SKEIN_REDEEM_UNIT_FEN,
): number {
  if (!Number.isFinite(yarnPoolBalanceFen) || yarnPoolBalanceFen <= 0) return 0;
  if (!Number.isFinite(skeinRedeemUnitFen) || skeinRedeemUnitFen <= 0) return 0;
  return Math.floor(yarnPoolBalanceFen / skeinRedeemUnitFen);
}

const formatFenPlainYuan = (fen: Fen): string => formatYuan(fen).replace("¥", "");
const yarnExportManifestId = (exportBatchId: string): string => `yarnExport_${exportBatchId}`;

function csvEscape(val: string | number): string {
  if (typeof val === "number") return String(val);
  const raw = String(val ?? "");
  // Neutralize Excel/WPS/LibreOffice formula injection at cell start and after embedded newlines.
  let safe = /^\s*[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  safe = safe.replace(/(\r?\n)(\s*[=+\-@])/g, "$1'$2");
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function formatBankCardCell(plainBankCard: string, excelSafe: boolean): string {
  const clean = String(plainBankCard ?? "").trim();
  return excelSafe && /^\d{16,19}$/.test(clean) ? `\t${clean}` : csvEscape(clean);
}

function buildSupplierYarnCsv(
  exportBatchId: string,
  claims: readonly YarnClaimDoc[],
  addrMap: ReadonlyMap<string, AddressDoc>,
  weaverMap: ReadonlyMap<string, UserDoc>,
): SupplierYarnCsvResult {
  const lines = ["批次号,申领单号,收件人,手机号,省份,城市,区县,详细地址,供应商标准编码,数量,备注"];
  let exportedClaimCount = 0;
  for (const claim of claims) {
    const addr = addrMap.get(claim.sendAddrId);
    if (!addr) continue;
    const weaver = weaverMap.get(claim.weaverId);
    exportedClaimCount++;
    for (const item of claim.items) {
      lines.push(
        [
          exportBatchId, claim._id, addr.contactName, addr.contactPhone,
          addr.province, addr.city, addr.district, addr.detail,
          item.supplierSkuCode, item.qty, `无限天真代发·${weaver?.weaverNo ?? claim.weaverId}`,
        ].map(csvEscape).join(","),
      );
    }
  }
  return { exportBatchId, exportedClaimCount, csvContent: UTF8_BOM + lines.join(CSV_CRLF) };
}

function buildBankPayoutCsvRows(rows: readonly BankPayoutCsvRow[], excelSafe: boolean): string {
  const lines = ["收款户名,收款银行账号,金额(元),备注(附订单台账批次)"];
  for (const r of rows) {
    lines.push([csvEscape(r.realName), formatBankCardCell(r.plainBankCard, excelSafe), csvEscape(formatFenPlainYuan(r.amountFen)), csvEscape(r.memo)].join(","));
  }
  return UTF8_BOM + lines.join(CSV_CRLF);
}

const buildBankCsvOutputs = (rows: readonly BankPayoutCsvRow[], excelSafe?: boolean) => ({
  csvContent: buildBankPayoutCsvRows(rows, Boolean(excelSafe)),
  excelSafeCsvContent: buildBankPayoutCsvRows(rows, true),
});

function tryBuildBankPayoutRow(
  p: {
    batchId: string; weaverId: string; realName: string; bankName?: string;
    bankCardEncrypted: string; pkgCount: number; amountFen: Fen; bankCryptoSecret?: string;
  },
  decryptFailedWeavers: DecryptFailure[],
): BankPayoutCsvRow | null {
  try {
    const plainBankCard = decryptBankCard(p.bankCardEncrypted, p.bankCryptoSecret);
    return {
      realName: p.realName,
      plainBankCard,
      amountFen: p.amountFen,
      memo: `无限天真委托加工费·${p.batchId}·共${p.pkgCount}包${p.bankName ? `·${p.bankName}` : ""}`,
    };
  } catch (err: unknown) {
    decryptFailedWeavers.push({ weaverId: p.weaverId, reason: err instanceof Error ? err.message : "银行卡密文解密失败" });
    return null;
  }
}

async function allocateSameDayBatchId(baseBatchId: string, isAvailable: (candidate: string) => Promise<boolean>): Promise<string> {
  for (let seq = 1; seq <= 100; seq++) {
    const candidate = seq === 1 ? baseBatchId : `${baseBatchId}_${seq}`;
    if (await isAvailable(candidate)) return candidate;
  }
  return baseBatchId;
}

function loadClaimAddressAndWeaverMaps(db: DbAdapter, claims: readonly YarnClaimDoc[]) {
  return Promise.all([
    getManyByIds<AddressDoc>(db, COLLECTIONS.ADDRESSES, claims.map((c) => c.sendAddrId)),
    getManyByIds<UserDoc>(db, COLLECTIONS.USERS, claims.map((c) => c.weaverId)),
  ]);
}

function mergeYarnRequestItems(
  items: YarnQtyInput,
  opts: { allowZero: boolean; requireNonEmpty?: boolean; rejectEmptyCode?: boolean; label: string },
): { order: string[]; qtyByCode: Map<string, number> } {
  if (!Array.isArray(items) || (opts.requireNonEmpty && items.length === 0) || items.length > MAX_YARN_ITEMS) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${opts.label}格式非法或超过上限 (${MAX_YARN_ITEMS})`);
  }
  const order: string[] = [];
  const qtyByCode = new Map<string, number>();
  for (const req of items) {
    if (!req || typeof req !== "object") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${opts.label}项格式非法`);
    if (!Number.isInteger(req.qty) || (opts.allowZero ? req.qty < 0 : req.qty <= 0)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法${opts.label}数量：${req.qty}`);
    }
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
  user: UserDoc | null,
  opts: { preCheck?: boolean; requireApproved?: boolean; exitedFunnel?: boolean; zeroPool?: boolean },
): asserts user is UserDoc {
  if (!user) {
    throw new AppError(opts.preCheck ? ERROR_CODES.NOT_FOUND : ERROR_CODES.FORBIDDEN, opts.preCheck ? "织女账号不存在" : "退出中或已退出合作的织女不可申领线材");
  }
  if (user.exitStatus === "exiting" || user.exitStatus === "exited") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "退出中或已退出合作的织女不可申领线材");
  }
  if (opts.preCheck && !user.roles.includes("weaver")) throw new AppError(ERROR_CODES.FORBIDDEN, "仅织女账号可申领线材");
  if (user.funnelStage !== "approved" && (user.funnelStage !== "none" || opts.requireApproved || opts.exitedFunnel || opts.zeroPool)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "仅通过准入签约的正式织女可申领线材");
  }
}

const isOpenSettlementStatus = (s: SettlementBatchDoc["status"]): boolean => s === "exported" || s === "confirming";

async function loadSettlementBatch(db: DbAdapter, batchId: string, rejectVoidedMsg?: string): Promise<SettlementBatchDoc> {
  const batch = await db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, batchId);
  if (!batch) throw new AppError(ERROR_CODES.NOT_FOUND, `结款批次不存在：${batchId}`);
  if (rejectVoidedMsg && batch.status === "voided") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `${rejectVoidedMsg}：${batchId}`);
  }
  return batch;
}

async function releaseSettlementLockTx(tx: DbAdapter, batchId: string, nowUtcMs: number): Promise<void> {
  const lock = await tx.get<{ _id: string; activeBatchId?: string }>(COLLECTIONS.CONFIG, SETTLEMENT_LOCK_ID);
  if (lock?.activeBatchId === batchId) {
    await tx.put(COLLECTIONS.CONFIG, { _id: SETTLEMENT_LOCK_ID, activeBatchId: undefined, value: { activeBatchId: null }, updatedAt: nowUtcMs });
  }
}

/** Saves a weaver's pre-picked yarn color draft (`<= redeemableSkeins`) without exposing Fen balances. */
export async function saveWeaverYarnDraft(
  db: DbAdapter,
  params: { weaverId: string; items: YarnQtyInput; skeinRedeemUnitFen?: Fen; nowUtcMs?: number },
): Promise<{ redeemableSkeins: number; savedYarnDraft: Record<string, number> }> {
  const now = params.nowUtcMs ?? Date.now();
  const unitFen = params.skeinRedeemUnitFen ?? DEFAULT_SKEIN_REDEEM_UNIT_FEN;
  const { order, qtyByCode } = mergeYarnRequestItems(params.items, { allowZero: true, label: "预选明细" });

  const [acc, catMap] = await Promise.all([
    db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(params.weaverId)),
    getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, order.filter(Boolean)),
  ]);
  const redeemableSkeins = computeRedeemableSkeins(acc?.yarnPoolBalanceFen ?? 0, unitFen);

  const nextDraft: Record<string, number> = {};
  let totalDraftQty = 0;
  for (const code of order) {
    const cat = code ? catMap.get(code) : undefined;
    if (!cat || cat.status !== "active") throw new AppError(ERROR_CODES.NOT_FOUND, `毛线色号不可选：${code}`);
    const qty = qtyByCode.get(code)!;
    nextDraft[code] = qty;
    totalDraftQty += qty;
  }
  if (totalDraftQty > redeemableSkeins) {
    throw new AppError(ERROR_CODES.INSUFFICIENT_YARN_POOL, `当前最多可领 ${redeemableSkeins} 团免费毛线，无法预选 ${totalDraftQty} 团`);
  }

  const upd = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, params.weaverId, () => true, (u) => ({ ...u, savedYarnDraft: nextDraft, updatedAt: now }));
  if (!upd.updated) throw new AppError(ERROR_CODES.NOT_FOUND, `Weaver not found: ${params.weaverId}`);
  return { redeemableSkeins, savedYarnDraft: nextDraft };
}

/** Submits weekly yarn/accessory claim, debits `yarnPoolBalanceFen` atomically, and clears `savedYarnDraft`. */
export async function submitWeeklyYarnClaim(
  db: DbAdapter,
  params: {
    weaverId: string; sendAddrId?: string; items: YarnQtyInput; shippingFeeFen: Fen;
    skeinRedeemUnitFen?: Fen; requireApprovedFunnel?: boolean; nowUtcMs?: number;
  },
): Promise<YarnClaimDoc> {
  const { order: mergedOrder, qtyByCode } = mergeYarnRequestItems(params.items, {
    allowZero: false, requireNonEmpty: true, rejectEmptyCode: true, label: "申领明细",
  });
  const now = params.nowUtcMs ?? Date.now();
  const weekKey = formatCstWeekKey(now);
  const claimId = yarnClaimId(params.weaverId, weekKey);

  const [userDoc, explicitAddr, catMap, yarnCfg] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, params.weaverId),
    params.sendAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, params.sendAddrId) : Promise.resolve(null),
    getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, mergedOrder),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "yarn"),
  ]);
  assertWeaverCanClaimYarn(userDoc, { preCheck: true, requireApproved: params.requireApprovedFunnel === true });

  const addr = params.sendAddrId !== undefined ? explicitAddr : await resolveDefaultWeaverSendAddress(db, userDoc);
  if (!addr || addr.ownerUserId !== params.weaverId || addr.type !== "weaver_send") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "收货地址无效、非发件地址或不属于当前织女");
  }

  const minRaw = readConfigValue<number>(yarnCfg, "minShipSkeins", 3);
  const minShipSkeins = typeof minRaw === "number" && Number.isSafeInteger(minRaw) && minRaw > 0 ? minRaw : 3;

  let totalQty = 0, yarnSkeinQty = 0, hasMaterialPack = false, hasNonYarn = false;
  let materialsCost = ZERO_FEN, nonYarnCostFen = ZERO_FEN;
  const resolvedItems: YarnClaimDoc["items"] = [];

  for (const code of mergedOrder) {
    const qty = qtyByCode.get(code)!;
    const cat = catMap.get(code);
    if (!cat || cat.status !== "active") throw new AppError(ERROR_CODES.NOT_FOUND, `线材或辅料包不可申领：${code}`);
    if (typeof cat.unitCostFen !== "number" || !Number.isSafeInteger(cat.unitCostFen) || cat.unitCostFen <= 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `线材单价配置异常，暂不可申领：${code}`);
    }
    const isPackOrAccessory = cat.isMaterialPack || cat.itemType === "material_pack" || cat.itemType === "accessory_kit";
    if (cat.isMaterialPack || cat.itemType === "material_pack") hasMaterialPack = true;
    const lineCost = mulFen(cat.unitCostFen, qty);
    if (isPackOrAccessory) {
      hasNonYarn = true;
      nonYarnCostFen = addFen(nonYarnCostFen, lineCost);
    } else {
      yarnSkeinQty += qty;
      if (!Number.isSafeInteger(yarnSkeinQty)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "申领毛线总团数溢出");
    }
    totalQty += qty;
    if (!Number.isSafeInteger(totalQty)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "申领总数量溢出");
    materialsCost = addFen(materialsCost, lineCost);
    resolvedItems.push({ yarnCode: cat._id, supplierSkuCode: cat.supplierSkuCode, qty, unitWeightG: cat.unitWeightG, unitCostFen: cat.unitCostFen });
  }

  return db.transaction(async (tx) => {
    const [liveUser, liveFunnel, existing, acc] = await Promise.all([
      tx.get<UserDoc>(COLLECTIONS.USERS, params.weaverId),
      tx.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(params.weaverId)),
      tx.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, claimId),
      tx.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(params.weaverId)),
    ]);
    assertWeaverCanClaimYarn(liveUser, {
      requireApproved: params.requireApprovedFunnel === true,
      exitedFunnel: Boolean(liveFunnel?.exitedAt),
      zeroPool: (acc?.yarnPoolBalanceFen ?? 0) <= 0,
    });
    if (existing && existing.status !== "cancelled") {
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `本周 (${weekKey}) 已提交过线材申领`);
    }

    const actualShippingFen = asNonNegativeFen(params.shippingFeeFen);
    let poolDebitFen: Fen;
    if (params.skeinRedeemUnitFen !== undefined) {
      if (!hasNonYarn) {
        const redeemable = computeRedeemableSkeins(acc?.yarnPoolBalanceFen ?? 0, params.skeinRedeemUnitFen);
        if (yarnSkeinQty > redeemable) {
          throw new AppError(ERROR_CODES.INSUFFICIENT_YARN_POOL, `当前可领 ${redeemable} 团免费毛线，无法提交 ${yarnSkeinQty} 团`);
        }
      }
      const yarnChargeFen = yarnSkeinQty > 0 ? mulFen(params.skeinRedeemUnitFen, yarnSkeinQty) : ZERO_FEN;
      const needsExplicitShippingFen = !hasMaterialPack ? yarnSkeinQty < minShipSkeins : yarnSkeinQty === 0;
      poolDebitFen = asPositiveFen(addFen(addFen(yarnChargeFen, nonYarnCostFen), needsExplicitShippingFen ? actualShippingFen : ZERO_FEN));
    } else {
      poolDebitFen = asPositiveFen(addFen(materialsCost, actualShippingFen));
    }

    const nextAttemptVersion = (existing?.version ?? 0) + 1;
    const debitRes = await debitYarnPoolAtomic(tx, {
      claimId, weaverId: params.weaverId, totalQty, hasMaterialPack: hasMaterialPack || hasNonYarn,
      materialsCostFen: materialsCost, shippingFeeFen: actualShippingFen, poolDebitFen,
      attemptNo: nextAttemptVersion, minQty: minShipSkeins, nowUtcMs: now,
    });
    if (!debitRes.posted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `本周 (${weekKey}) 线材申领重复提交`);

    const doc: YarnClaimDoc = {
      _id: claimId, weaverId: params.weaverId, weekKey, sendAddrId: addr._id, items: resolvedItems,
      totalQty, materialsCostFen: materialsCost, shippingFeeFen: actualShippingFen, poolDebitFen,
      status: "confirmed", version: nextAttemptVersion, createdAt: now,
    };
    await tx.put(COLLECTIONS.YARN_CLAIMS, doc);
    await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, params.weaverId, () => true, (u) => ({ ...u, savedYarnDraft: {}, updatedAt: now }));
    return doc;
  });
}

/** Cancels an un-dispatched weekly yarn claim and nets supplier bill, pool refund, and material variance to 0. */
export async function cancelWeeklyYarnClaim(
  db: DbAdapter,
  params: { claimId: string; weaverId: string; nowUtcMs?: number },
): Promise<YarnClaimDoc> {
  const now = params.nowUtcMs ?? Date.now();
  return db.transaction(async (tx) => {
    const claim = await tx.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, params.claimId);
    if (!claim || claim.weaverId !== params.weaverId) throw new AppError(ERROR_CODES.FORBIDDEN, "线材申领单不存在或无权操作");
    if (claim.status !== "confirmed" && claim.status !== "reserved") {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "已导出直发的申领单不可取消");
    }
    const nextClaim = await mustTransitionDoc(tx, COLLECTIONS.YARN_CLAIMS, claim, "cancelled", undefined, now, "线材申领单状态已变更，请刷新后重试");

    const supplierCost = addFen(claim.materialsCostFen, claim.shippingFeeFen);
    const poolRefund = claim.poolDebitFen ?? supplierCost;
    const refundKey = claim.version > 1 ? `${ledgerKeyYarnRefund(claim._id)}:v${claim.version}` : ledgerKeyYarnRefund(claim._id);
    const lines: LedgerLine[] = [
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE, debitFen: supplierCost, creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: claim.weaverId, debitFen: ZERO_FEN, creditFen: poolRefund },
      ...(poolRefund !== supplierCost
        ? [{
            accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
            debitFen: poolRefund > supplierCost ? subFen(poolRefund, supplierCost) : ZERO_FEN,
            creditFen: poolRefund < supplierCost ? subFen(supplierCost, poolRefund) : ZERO_FEN,
          }]
        : []),
    ];
    await postLedgerEntry(tx, {
      _id: refundKey, eventType: "yarn_refund", bizId: claim._id, payeeId: claim.weaverId,
      lines, memo: `取消周度线材申领 ${claim._id} 退回个人线材池`, createdAt: now,
    });
    return nextClaim;
  });
}

/** Weekly cutoff batch export for supplier ERP; transitions `confirmed -> dispatched` using `supplierSkuCode`. */
export async function exportSupplierCsvAndMarkDispatched(
  db: DbAdapter,
  params: { weekKey: string; nowUtcMs?: number },
): Promise<SupplierYarnCsvResult & { skippedMissingAddressClaimIds: string[] }> {
  const now = params.nowUtcMs ?? Date.now();
  const rawTrimmed = requireString(params.weekKey, "weekKey");
  const normalizedWeekKey = rawTrimmed.toUpperCase().replace(/-/g, "");
  if (!normalizedWeekKey) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "weekKey 不能为空");
  const baseBatchId = `YARN_${normalizedWeekKey}_${formatCstCompactYmd(now)}`;

  const wkMatch = /^(\d{4})W(\d{2})$/.exec(normalizedWeekKey);
  const claims = wkMatch
    ? await db.findWhere<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, {
        status: "confirmed",
        weekKey: { $in: [...new Set([normalizedWeekKey, normalizedWeekKey.toLowerCase(), `${wkMatch[1]}-W${wkMatch[2]}`, `${wkMatch[1]}-w${wkMatch[2]}`, rawTrimmed])] },
      })
    : await db.findWhere<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, { status: "confirmed" }, (c) => c.weekKey.toUpperCase().replace(/-/g, "") === normalizedWeekKey);

  if (claims.length === 0) {
    return { ...buildSupplierYarnCsv(baseBatchId, [], new Map(), new Map()), skippedMissingAddressClaimIds: [] };
  }

  const exportBatchId = await allocateSameDayBatchId(
    baseBatchId,
    async (c) => !(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, yarnExportManifestId(c))),
  );
  const [addrMap, weaverMap] = await loadClaimAddressAndWeaverMaps(db, claims);

  const eligibleClaims: YarnClaimDoc[] = [];
  const skippedMissingAddressClaimIds: string[] = [];
  for (const c of claims) (addrMap.has(c.sendAddrId) ? eligibleClaims.push(c) : skippedMissingAddressClaimIds.push(c._id));

  const movedFlags = await runBounded(eligibleClaims, BATCH_CONCURRENCY, async (claim) =>
    (await transitionDoc(db, COLLECTIONS.YARN_CLAIMS, claim, "dispatched", { exportBatchId }, now)).moved,
  );
  const movedClaims = eligibleClaims.filter((_, idx) => movedFlags[idx]);

  if (movedClaims.length > 0) {
    const manifestPayload = { exportBatchId, weekKey: normalizedWeekKey, claimIds: movedClaims.map((c) => c._id), skippedMissingAddressClaimIds, createdAt: now };
    await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: yarnExportManifestId(exportBatchId), ...manifestPayload, value: manifestPayload, updatedAt: now });
  }
  return { ...buildSupplierYarnCsv(exportBatchId, movedClaims, addrMap, weaverMap), skippedMissingAddressClaimIds };
}

/** Deterministically rebuilds a previously exported supplier yarn CSV from its persisted manifest (supports batchId or weekKey). */
export async function redownloadSupplierYarnCsv(db: DbAdapter, exportBatchId: string): Promise<SupplierYarnCsvResult> {
  const cleanInput = requireString(exportBatchId, "exportBatchId");
  let resolvedBatchId = cleanInput;
  let manifest = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, yarnExportManifestId(cleanInput));

  if (!manifest) {
    const normWeek = cleanInput.toUpperCase().replace(/-/g, "");
    const manifests = await db.findWhere<SystemConfigDoc>(
      COLLECTIONS.CONFIG,
      {},
      (d) => d._id.startsWith("yarnExport_") && String(readConfigValue<string>(d, "weekKey", "")).toUpperCase().replace(/-/g, "") === normWeek,
    );
    if (manifests.length > 0) {
      manifests.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      manifest = manifests[0]!;
      resolvedBatchId = readConfigValue<string>(manifest, "exportBatchId", manifest._id.slice("yarnExport_".length));
    }
  }
  const manifestClaimIds = readConfigValue<unknown>(manifest, "claimIds", undefined);

  let orderedClaims: YarnClaimDoc[];
  if (Array.isArray(manifestClaimIds) && manifestClaimIds.length > 0) {
    const idList = manifestClaimIds.filter((id): id is string => typeof id === "string" && id.length > 0);
    const claimMap = await getManyByIds<YarnClaimDoc>(db, COLLECTIONS.YARN_CLAIMS, idList);
    orderedClaims = idList.map((id) => claimMap.get(id)).filter((c): c is YarnClaimDoc => Boolean(c));
  } else {
    orderedClaims = (await db.findWhere<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, { exportBatchId: resolvedBatchId }))
      .sort((a, b) => a._id.localeCompare(b._id));
  }
  if (!manifest && orderedClaims.length === 0) throw new AppError(ERROR_CODES.NOT_FOUND, `未找到线材导出批次：${cleanInput}`);

  const [addrMap, weaverMap] = await loadClaimAddressAndWeaverMaps(db, orderedClaims);
  return buildSupplierYarnCsv(resolvedBatchId, orderedClaims, addrMap, weaverMap);
}

export async function confirmYarnClaimReceived(
  db: DbAdapter,
  params: { claimId: string; weaverId: string; confirmPhotoFileId?: string; nowUtcMs?: number },
): Promise<YarnClaimDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const claim = await db.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, params.claimId);
  if (!claim || claim.weaverId !== params.weaverId || claim.status !== "dispatched") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "该申领单当前不可确认收货");
  }
  return mustTransitionDoc(db, COLLECTIONS.YARN_CLAIMS, claim, "received", { receivedConfirmedAt: now, confirmPhotoFileId: params.confirmPhotoFileId }, now, "申领单状态已变更");
}

export interface BindWeaverBankCardResult {
  weaverId: string;
  realName: string;
  bankName: string;
  bankCardLast4: string;
  bankCardMasked: string;
  verifyLevel: UserDoc["verifyLevel"];
}

/** Binds/updates a weaver's AES-256-GCM encrypted bank card (`verifyLevel -> 'payee'`) and returns masked digits. */
export async function bindWeaverBankCard(
  db: DbAdapter,
  params: { weaverId: string; realName: string; bankName: string; bankCardNo: string; bankCryptoSecret: string; nowUtcMs?: number },
): Promise<BindWeaverBankCardResult> {
  const now = params.nowUtcMs ?? Date.now();
  const realName = typeof params.realName === "string" ? params.realName.trim() : "";
  const bankName = typeof params.bankName === "string" ? params.bankName.trim() : "";

  if (realName.length < 2 || realName.length > 30 || /\d/.test(realName) || FORBIDDEN_REAL_NAME_CHARS_RE.test(realName)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "收款人真实姓名格式不正确（须为 2-30 位不含数字及特殊符号的姓名）");
  }
  if (FAKE_REAL_NAMES.has(realName)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请填写真实银行开户姓名");
  if (bankName.length < 2 || bankName.length > 40 || /[\r\n\t]/.test(bankName)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "开户行名称须为 2-40 个有效字符");
  }

  const { encrypted, last4 } = encryptBankCard(params.bankCardNo, params.bankCryptoSecret);
  const upd = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, params.weaverId, () => true, (u) => {
    const isApprovedLive = u.funnelStage === "approved" && u.pool === "live";
    const nextAlias = isApprovedLive && u.weaverNo
      ? formatDoudianAddressAlias({ shopId: u.doudianShopId ?? "D1", weaverNo: u.weaverNo, realName, fallbackCarrierTag: u.fallbackCarrierTag })
      : u.doudianAddressAlias;
    const shouldTripDirty = isApprovedLive && u.doudianAddrSyncState === "synced" &&
      (Boolean(u.realName && u.realName !== realName) || Boolean(u.doudianAddressAlias && nextAlias && u.doudianAddressAlias !== nextAlias));
    return {
      ...u, realName, bankName, bankCardLast4: last4, bankCardEncrypted: encrypted,
      verifyLevel: u.verifyLevel === "full" ? "full" : "payee",
      ...(nextAlias !== undefined ? { doudianAddressAlias: nextAlias } : {}),
      ...(shouldTripDirty ? { doudianAddrSyncState: "dirty_addr_changed" as const } : {}),
      updatedAt: now,
    };
  });
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到织女账号");
  return { weaverId: upd.doc._id, realName, bankName, bankCardLast4: last4, bankCardMasked: maskBankCard(last4), verifyLevel: upd.doc.verifyLevel };
}

function getPackageAccruedPayableFen(pkg: OrderPackageDoc, weaverId: string, ledgerMap: ReadonlyMap<string, LedgerEntryDoc>): Fen {
  const entry = ledgerMap.get(ledgerKeyAccrue(pkg._id)) ?? ledgerMap.get(ledgerKeyLossComp(pkg._id));
  if (entry) {
    let credited = 0;
    for (const l of entry.lines) {
      if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE && l.subAccountId === weaverId) {
        credited += (l.creditFen as number) - (l.debitFen as number);
      }
    }
    if (credited > 0 && Number.isSafeInteger(credited)) return asFen(credited);
  }
  return sumPackageCraftFen(pkg);
}

/** 14-day batch payout exporter: generates corporate banking CSV and locks batch until paid/voided. */
export async function createSettlementBatchAndExportBankCsv(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
  bankCryptoSecret?: string,
  legalEntityId?: string,
  opts?: { excelSafeBankCard?: boolean },
): Promise<BankPayoutCsvBase & { skippedUnboundWeavers: string[] }> {
  const ymd = formatCstCompactYmd(nowUtcMs);
  const scopeEntity = legalEntityId?.trim() || undefined;

  const [openBatches, accounts, allReadyPkgs, returnedPkgs] = await Promise.all([
    db.findWhere<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, { status: { $in: ["exported", "confirming"] } }, undefined, { limit: 1 }),
    db.findWhere<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, { payableBalanceFen: { $gt: 0 } }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: ["settled_ready", "lost_compensated"] } }),
    scopeEntity ? db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "returned" }) : Promise.resolve([] as OrderPackageDoc[]),
  ]);
  if (openBatches.length > 0) throw new AppError(ERROR_CODES.CAS_CONFLICT, openBatchConflictMsg(openBatches[0]!._id));

  const batchId = await allocateSameDayBatchId(`batch_${ymd}`, async (candidate) => {
    const existing = await db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, candidate);
    if (!existing) return true;
    if (isOpenSettlementStatus(existing.status)) throw new AppError(ERROR_CODES.CAS_CONFLICT, openBatchConflictMsg(existing._id));
    return false;
  });

  const weaverIds = accounts.map((a) => a.userId);
  const [userMap, ledgerMap, payeeLedgers, subLedgers] = await Promise.all([
    getManyByIds<UserDoc>(db, COLLECTIONS.USERS, weaverIds),
    getManyByIds<LedgerEntryDoc>(db, COLLECTIONS.LEDGER_ENTRIES, allReadyPkgs.flatMap((p) => [ledgerKeyAccrue(p._id), ledgerKeyLossComp(p._id)])),
    scopeEntity && weaverIds.length > 0
      ? findWhereChunked<LedgerEntryDoc>(db, COLLECTIONS.LEDGER_ENTRIES, "payeeId", weaverIds)
      : Promise.resolve([] as LedgerEntryDoc[]),
    scopeEntity && weaverIds.length > 0
      ? findWhereChunked<LedgerEntryDoc>(db, COLLECTIONS.LEDGER_ENTRIES, "subAccountIds", weaverIds)
      : Promise.resolve([] as LedgerEntryDoc[]),
  ]);

  const entityLedgerNetByWeaver = new Map<string, number>();
  const hasPayableLedgerByWeaver = new Set<string>();
  if (scopeEntity) {
    const dedupLedgers = new Map<string, LedgerEntryDoc>();
    for (const e of [...payeeLedgers, ...subLedgers]) dedupLedgers.set(e._id, e);
    for (const entry of dedupLedgers.values()) {
      for (const line of entry.lines) {
        if (line.accountCode !== LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE || !line.subAccountId) continue;
        hasPayableLedgerByWeaver.add(line.subAccountId);
        if (matchesLegalEntityScope(entry.legalEntityId, scopeEntity)) {
          const delta = (line.creditFen as number) - (line.debitFen as number);
          entityLedgerNetByWeaver.set(line.subAccountId, (entityLedgerNetByWeaver.get(line.subAccountId) ?? 0) + delta);
        }
      }
    }
  }

  const scopedPkgsByWeaver = new Map<string, OrderPackageDoc[]>();
  const otherEntityCountByWeaver = new Map<string, number>();
  for (const p of allReadyPkgs) {
    if (!p.assignedWeaverId) continue;
    if (matchesLegalEntityScope(p.legalEntityId, scopeEntity)) {
      (scopedPkgsByWeaver.get(p.assignedWeaverId) ?? scopedPkgsByWeaver.set(p.assignedWeaverId, []).get(p.assignedWeaverId)!).push(p);
    } else {
      otherEntityCountByWeaver.set(p.assignedWeaverId, (otherEntityCountByWeaver.get(p.assignedWeaverId) ?? 0) + 1);
    }
  }
  for (const p of returnedPkgs) {
    if (!p.assignedWeaverId) continue;
    if (!matchesLegalEntityScope(p.legalEntityId, scopeEntity)) {
      otherEntityCountByWeaver.set(p.assignedWeaverId, (otherEntityCountByWeaver.get(p.assignedWeaverId) ?? 0) + 1);
    }
  }

  const csvRows: BankPayoutCsvRow[] = [];
  const items: SettlementBatchItem[] = [];
  const skippedUnboundWeavers: string[] = [];
  const decryptFailedWeavers: DecryptFailure[] = [];
  let totalFen = ZERO_FEN;

  for (const acc of accounts) {
    const user = userMap.get(acc.userId);
    if (!user?.realName || !user.bankCardEncrypted) { skippedUnboundWeavers.push(acc.userId); continue; }

    const ledgerScopedCapFen: Fen =
      scopeEntity && hasPayableLedgerByWeaver.has(acc.userId)
        ? asNonNegativeFen(Math.max(0, Math.min(acc.payableBalanceFen as number, entityLedgerNetByWeaver.get(acc.userId) ?? 0)))
        : acc.payableBalanceFen;

    const myScopedPkgs = [...(scopedPkgsByWeaver.get(acc.userId) ?? [])].sort((a, b) => a.updatedAt - b.updatedAt || a._id.localeCompare(b._id));
    const includedPkgIds: string[] = [];
    let includedPkgSum = ZERO_FEN;
    for (const p of myScopedPkgs) {
      const pkgPayable = getPackageAccruedPayableFen(p, acc.userId, ledgerMap);
      if ((includedPkgSum as number) + (pkgPayable as number) <= (ledgerScopedCapFen as number)) {
        includedPkgIds.push(p._id);
        includedPkgSum = addFen(includedPkgSum, pkgPayable);
      }
    }

    const payoutAmountFen: Fen = scopeEntity
      ? hasPayableLedgerByWeaver.has(acc.userId)
        ? ledgerScopedCapFen
        : (otherEntityCountByWeaver.get(acc.userId) ?? 0) > 0
          ? includedPkgSum
          : acc.payableBalanceFen
      : acc.payableBalanceFen;
    if (payoutAmountFen <= 0) continue;

    const row = tryBuildBankPayoutRow({
      batchId, weaverId: acc.userId, realName: user.realName, bankName: user.bankName,
      bankCardEncrypted: user.bankCardEncrypted, pkgCount: includedPkgIds.length, amountFen: payoutAmountFen, bankCryptoSecret,
    }, decryptFailedWeavers);
    if (!row) continue;

    totalFen = addFen(totalFen, payoutAmountFen);
    csvRows.push(row);
    items.push({
      weaverId: acc.userId, weaverNo: user.weaverNo, realName: user.realName,
      bankCard: maskBankCard(user.bankCardLast4 ?? row.plainBankCard),
      amountFen: payoutAmountFen, packageIds: includedPkgIds, status: "pending",
    });
  }

  await db.transaction(async (tx) => {
    if (await tx.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, batchId)) {
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `结款批次并发冲突：${batchId}`);
    }
    const lock = await tx.get<{ _id: string; activeBatchId?: string }>(COLLECTIONS.CONFIG, SETTLEMENT_LOCK_ID);
    if (lock?.activeBatchId) {
      const activeBatch = await tx.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, lock.activeBatchId);
      if (activeBatch && isOpenSettlementStatus(activeBatch.status)) throw new AppError(ERROR_CODES.CAS_CONFLICT, openBatchConflictMsg(activeBatch._id));
    }

    const isEmpty = items.length === 0;
    const batchDoc: SettlementBatchDoc = {
      _id: batchId, batchDate: ymd, ...(scopeEntity ? { legalEntityId: scopeEntity } : {}),
      payeeCount: items.length, totalAmountFen: totalFen, items,
      status: isEmpty ? "paid" : "exported", createdAt: nowUtcMs, ...(isEmpty ? { paidAt: nowUtcMs } : {}),
    };
    if (!(await tx.insert(COLLECTIONS.SETTLEMENT_BATCHES, batchDoc)).inserted) {
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `结款批次并发冲突：${batchId}`);
    }
    if (!isEmpty) {
      await tx.put(COLLECTIONS.CONFIG, { _id: SETTLEMENT_LOCK_ID, activeBatchId: batchId, value: { activeBatchId: batchId }, updatedAt: nowUtcMs });
    }
  });

  return { batchId, payeeCount: items.length, totalAmountFen: totalFen, ...buildBankCsvOutputs(csvRows, opts?.excelSafeBankCard), skippedUnboundWeavers, decryptFailedWeavers };
}

export async function redownloadBankPayoutCsv(
  db: DbAdapter,
  params: { batchId: string; bankCryptoSecret?: string; excelSafeBankCard?: boolean },
): Promise<BankPayoutCsvBase & { status: SettlementBatchDoc["status"] }> {
  const batch = await loadSettlementBatch(db, requireString(params.batchId, "batchId"), "结款批次已作废，不可重新下载");
  const userMap = await getManyByIds<UserDoc>(db, COLLECTIONS.USERS, batch.items.map((i) => i.weaverId));
  const csvRows: BankPayoutCsvRow[] = [];
  const decryptFailedWeavers: DecryptFailure[] = [];
  let includedTotalFen = ZERO_FEN;

  for (const item of batch.items) {
    const user = userMap.get(item.weaverId);
    if (!user?.bankCardEncrypted) {
      decryptFailedWeavers.push({ weaverId: item.weaverId, reason: "收款人未找到或未绑定银行卡" });
      continue;
    }
    const row = tryBuildBankPayoutRow({
      batchId: batch._id, weaverId: item.weaverId, realName: item.realName, bankName: user.bankName,
      bankCardEncrypted: user.bankCardEncrypted, pkgCount: item.packageIds.length,
      amountFen: item.amountFen, bankCryptoSecret: params.bankCryptoSecret,
    }, decryptFailedWeavers);
    if (!row) continue;
    csvRows.push(row);
    includedTotalFen = addFen(includedTotalFen, item.amountFen);
  }

  return {
    batchId: batch._id, status: batch.status, payeeCount: csvRows.length, totalAmountFen: includedTotalFen,
    ...buildBankCsvOutputs(csvRows, params.excelSafeBankCard), decryptFailedWeavers,
  };
}

/** Voids an `exported` or stale (`>= 5 min`) `confirming` settlement batch with zero paid items and releases `SETTLEMENT_LOCK_ID`. */
export async function voidSettlementBatch(
  db: DbAdapter,
  params: { batchId: string; reason: string; now?: number },
): Promise<SettlementBatchDoc> {
  const cleanBatchId = requireString(params.batchId, "batchId");
  const reason = requireString(params.reason, "reason");
  const now = params.now ?? Date.now();

  return db.transaction(async (tx) => {
    const batch = await loadSettlementBatch(tx, cleanBatchId);
    if (batch.status === "voided") return batch;
    const hasActiveConfirmLease =
      Boolean(batch.confirmLeaseOwner) &&
      typeof batch.confirmLeaseExpiresAt === "number" &&
      batch.confirmLeaseExpiresAt > now;
    const isStaleConfirming =
      batch.status === "confirming" &&
      !hasActiveConfirmLease &&
      typeof batch.confirmingAt === "number" &&
      now - batch.confirmingAt >= CONFIRMING_STALE_VOID_MS;
    if (batch.status !== "exported" && !isStaleConfirming) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `仅 exported 或超时滞留的 confirming 状态且未发生打款的批次可作废（当前：${batch.status}）`);
    }
    if (batch.items.some((it) => it.status === "paid")) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该批次已存在已打款收款人，禁止整批作废");
    }
    for (const it of batch.items) {
      if (await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyPayout(batch._id, it.weaverId))) {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `收款人 ${it.weaverId} 已登记本批打款凭证，禁止整批作废`);
      }
    }
    const nextBatch: SettlementBatchDoc = {
      ...batch,
      status: "voided",
      confirmLeaseOwner: undefined,
      confirmLeaseExpiresAt: undefined,
      voidedAt: now,
      voidReason: reason,
    };
    await tx.put<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, nextBatch);
    await releaseSettlementLockTx(tx, batch._id, now);
    return nextBatch;
  });
}

/** Confirms bank batch transfer completion, supporting partial wire failures and idempotent `confirming` re-entry. */
export async function confirmSettlementBatchPaid(
  db: DbAdapter,
  batchId: string,
  nowUtcMs: number = Date.now(),
  opts?: { failedWeaverIds?: readonly string[]; failReasons?: Readonly<Record<string, string>> },
): Promise<{ paidPayees: number; failedPayees: number; settledPackages: number }> {
  const cleanBatchId = requireString(batchId, "batchId");
  const failedSet = new Set(
    Array.isArray(opts?.failedWeaverIds) ? opts.failedWeaverIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0) : [],
  );
  const leaseOwner = `lease_${crypto.randomBytes(8).toString("hex")}`;
  const leaseExpiresAt = nowUtcMs + CONFIRMING_STALE_VOID_MS;

  const claimed = await db.transaction(async (tx) => {
    const cur = await loadSettlementBatch(tx, cleanBatchId, "结款批次已作废，不可确认打款");
    if (cur.status === "paid") return { alreadyPaid: true as const, batch: cur };
    if (cur.status === "exported") {
      const frozenItems: SettlementBatchItem[] = cur.items.map((item) =>
        failedSet.has(item.weaverId)
          ? {
              ...item,
              status: "failed",
              failReason: opts?.failReasons?.[item.weaverId]?.trim() || "银行转账失败，保留余额待下批重试",
            }
          : item,
      );
      const nextBatch: SettlementBatchDoc = {
        ...cur,
        items: frozenItems,
        status: "confirming",
        confirmingAt: nowUtcMs,
        confirmLeaseOwner: leaseOwner,
        confirmLeaseExpiresAt: leaseExpiresAt,
      };
      await tx.put<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, nextBatch);
      return { alreadyPaid: false as const, batch: nextBatch };
    }
    if (cur.status === "confirming") {
      if (cur.confirmLeaseOwner && typeof cur.confirmLeaseExpiresAt === "number" && cur.confirmLeaseExpiresAt > nowUtcMs) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "结款批次正在并发核销执行中，请稍候勿重复提交");
      }
      let nextItems: SettlementBatchItem[] = cur.items;
      if (opts?.failedWeaverIds !== undefined) {
        const existingFailed = new Set(cur.items.filter((i) => i.status === "failed").map((i) => i.weaverId));
        if ([...existingFailed].some((id) => !failedSet.has(id))) {
          throw new AppError(ERROR_CODES.CAS_CONFLICT, "结款批次正在核销中，禁止移除已登记的失败收款人名单");
        }
        nextItems = [];
        for (const item of cur.items) {
          if (failedSet.has(item.weaverId) && item.status !== "failed") {
            if (item.status === "paid" || (await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyPayout(cleanBatchId, item.weaverId)))) {
              throw new AppError(ERROR_CODES.CAS_CONFLICT, `收款人 ${item.weaverId} 已完成打款入账，不可标记为失败`);
            }
            if (item.status === "pending") {
              nextItems.push({
                ...item,
                status: "failed",
                failReason: opts?.failReasons?.[item.weaverId]?.trim() || "银行转账失败，保留余额待下批重试",
              });
              continue;
            }
          }
          nextItems.push(item);
        }
      }
      const nextBatch: SettlementBatchDoc = {
        ...cur,
        items: nextItems,
        confirmLeaseOwner: leaseOwner,
        confirmLeaseExpiresAt: leaseExpiresAt,
      };
      await tx.put<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, nextBatch);
      return { alreadyPaid: false as const, batch: nextBatch };
    }
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `结款批次当前状态 (${cur.status}) 不可确认打款`);
  });

  if (claimed.alreadyPaid) return { paidPayees: 0, failedPayees: 0, settledPackages: 0 };

  const batch = claimed.batch;
  let paidPayees = 0, failedPayees = 0, settledPackages = 0;
  const updatedItems: SettlementBatchItem[] = new Array(batch.items.length);

  try {
    const pkgMap = await getManyByIds<OrderPackageDoc>(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      batch.items.filter((i) => i.status !== "failed").flatMap((i) => i.packageIds),
    );

    await runBounded(batch.items, BATCH_CONCURRENCY, async (item, idx) => {
      if (item.status === "failed") {
        failedPayees++;
        updatedItems[idx] = item;
        return;
      }

      if (item.status !== "paid") {
        const postRes = await postLedgerPair(db, {
          _id: ledgerKeyPayout(cleanBatchId, item.weaverId), eventType: "payout", bizId: cleanBatchId,
          legalEntityId: batch.legalEntityId, payeeId: item.weaverId, settlementBatchId: cleanBatchId,
          debitAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, debitSubAccountId: item.weaverId,
          creditAccount: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, amountFen: item.amountFen,
          memo: `14天批量结款批次 ${cleanBatchId} 委托加工费汇出`, createdAt: nowUtcMs,
        });
        if (postRes.posted) paidPayees++;
      }

      const eligiblePkgs = item.packageIds
        .map((id) => pkgMap.get(id))
        .filter((pkg): pkg is OrderPackageDoc => Boolean(pkg && (pkg.status === "settled_ready" || pkg.status === "lost_compensated")));
      if (eligiblePkgs.length > 0) {
        await runBounded(eligiblePkgs, 8, async (pkg) => {
          if ((await transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, "settled", { settledBatchId: cleanBatchId }, nowUtcMs)).moved) settledPackages++;
        });
      }
      updatedItems[idx] = item.status === "paid" ? item : { ...item, status: "paid", paidAt: nowUtcMs };
    });

    await db.transaction(async (tx) => {
      const curBatch = await tx.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, cleanBatchId);
      if (!curBatch || curBatch.status !== "confirming" || curBatch.confirmLeaseOwner !== leaseOwner) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "结款批次核销租约已变更或已作废，请刷新核对");
      }
      const allTerminal = updatedItems.every((it) => it.status === "paid" || it.status === "failed");
      await tx.put<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, {
        ...curBatch,
        items: updatedItems,
        confirmLeaseOwner: undefined,
        confirmLeaseExpiresAt: undefined,
        ...(allTerminal ? { status: "paid" as const, paidAt: nowUtcMs } : {}),
      });
      if (allTerminal) await releaseSettlementLockTx(tx, cleanBatchId, nowUtcMs);
    });
    return { paidPayees, failedPayees, settledPackages };
  } catch (err) {
    await db.atomicUpdate<SettlementBatchDoc>(
      COLLECTIONS.SETTLEMENT_BATCHES,
      cleanBatchId,
      (cur) => cur.status === "confirming" && cur.confirmLeaseOwner === leaseOwner,
      (cur) => ({ ...cur, confirmLeaseOwner: undefined, confirmLeaseExpiresAt: undefined }),
    ).catch(() => {});
    throw err;
  }
}
