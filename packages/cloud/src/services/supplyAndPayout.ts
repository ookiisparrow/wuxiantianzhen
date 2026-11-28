import {
  COLLECTIONS,
  formatCstCompactYmd,
  formatCstWeekKey,
  AppError,
  ERROR_CODES,
  ZERO_FEN,
  addFen,
  asFen,
  asNonNegativeFen,
  asPositiveFen,
  ORDER_PACKAGE_STATUS_SPEC,
  YARN_CLAIM_STATUS_SPEC,
  LEDGER_ACCOUNT_CODES,
  type Fen,
  type AddressDoc,
  type OrderPackageDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type YarnCatalogDoc,
  type YarnClaimDoc,
} from "@wxtz/shared";
import type { DbAdapter } from "../kit/db.ts";
import { ledgerKeyPayout, ledgerKeyYarnRefund, weaverAccountId, yarnClaimId } from "../kit/ids.ts";
import { debitYarnPoolAtomic, postLedgerEntry } from "../kit/ledger.ts";
import { transitionStatus } from "../kit/transition.ts";

/**
 * Default hidden redemption rate per 1 skein (`510 Fen` = ¥5.10, non-integer RMB ratio
 * covering JZH supplier base-12 skein cost + bundled weekly shipping).
 */
export const DEFAULT_SKEIN_REDEEM_UNIT_FEN: Fen = asFen(510);

export function computeRedeemableSkeins(
  yarnPoolBalanceFen: number,
  skeinRedeemUnitFen: number = DEFAULT_SKEIN_REDEEM_UNIT_FEN,
): number {
  if (!Number.isFinite(yarnPoolBalanceFen) || yarnPoolBalanceFen <= 0) return 0;
  if (!Number.isFinite(skeinRedeemUnitFen) || skeinRedeemUnitFen <= 0) return 0;
  return Math.floor(yarnPoolBalanceFen / skeinRedeemUnitFen);
}

function csvEscape(val: string | number): string {
  const s = String(val ?? "");
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Saves a weaver's pre-picked yarn color draft (`1..2` skeins, or updated selections <= `redeemableSkeins`)
 * without exposing RMB/Fen balances to the client.
 */
export async function saveWeaverYarnDraft(
  db: DbAdapter,
  params: {
    weaverId: string;
    items: ReadonlyArray<{ yarnCode: string; qty: number }>;
    skeinRedeemUnitFen?: Fen;
    nowUtcMs?: number;
  },
): Promise<{ redeemableSkeins: number; savedYarnDraft: Record<string, number> }> {
  const now = params.nowUtcMs ?? Date.now();
  const unitFen = params.skeinRedeemUnitFen ?? DEFAULT_SKEIN_REDEEM_UNIT_FEN;
  const acc = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(params.weaverId));
  const redeemableSkeins = computeRedeemableSkeins(acc?.yarnPoolBalanceFen ?? 0, unitFen);

  const nextDraft: Record<string, number> = {};
  let totalDraftQty = 0;

  for (const item of params.items) {
    if (!Number.isInteger(item.qty) || item.qty < 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法预选团数：${item.qty}`);
    }
    if (item.qty === 0) continue;
    const code = String(item.yarnCode ?? "").trim();
    const cat = await db.get<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, code);
    if (!cat || cat.status !== "active") {
      throw new AppError(ERROR_CODES.NOT_FOUND, `毛线色号不可选：${code}`);
    }
    nextDraft[code] = (nextDraft[code] ?? 0) + item.qty;
    totalDraftQty += item.qty;
  }

  if (totalDraftQty > redeemableSkeins) {
    throw new AppError(
      ERROR_CODES.INSUFFICIENT_YARN_POOL,
      `当前最多可领 ${redeemableSkeins} 团免费毛线，无法预选 ${totalDraftQty} 团`,
    );
  }

  const upd = await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    params.weaverId,
    () => true,
    (u) => ({
      ...u,
      savedYarnDraft: nextDraft,
      updatedAt: now,
    }),
  );
  if (!upd.updated) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `Weaver not found: ${params.weaverId}`);
  }

  return { redeemableSkeins, savedYarnDraft: nextDraft };
}

/**
 * Weaver submits weekly yarn & accessory-kit claim (`>= 3` skeins or material pack).
 * Supports partial skein claims (e.g. `redeemableSkeins = 6`, claim `3` and leave `3` in pool),
 * atomically debits `weaverAccounts.yarnPoolBalanceFen`, and clears `savedYarnDraft`.
 */
export async function submitWeeklyYarnClaim(
  db: DbAdapter,
  params: {
    weaverId: string;
    sendAddrId: string;
    items: ReadonlyArray<{ yarnCode: string; qty: number }>;
    shippingFeeFen: Fen;
    skeinRedeemUnitFen?: Fen;
    nowUtcMs?: number;
  },
): Promise<YarnClaimDoc> {
  if (params.items.length === 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "申领明细不能为空");
  }
  const now = params.nowUtcMs ?? Date.now();
  const weekKey = formatCstWeekKey(now);
  const claimId = yarnClaimId(params.weaverId, weekKey);

  const existing = await db.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, claimId);
  if (existing && existing.status !== "cancelled") {
    throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `本周 (${weekKey}) 已提交过线材申领`);
  }

  const addr = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, params.sendAddrId);
  if (!addr || addr.ownerUserId !== params.weaverId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "收货地址无效或不属于当前织女");
  }

  let totalQty = 0;
  let hasMaterialPack = false;
  let materialsCost = ZERO_FEN;
  const resolvedItems: YarnClaimDoc["items"] = [];

  for (const req of params.items) {
    if (!Number.isInteger(req.qty) || req.qty <= 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法申领数量：${req.qty}`);
    }
    const cat = await db.get<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, req.yarnCode);
    if (!cat || cat.status !== "active") {
      throw new AppError(ERROR_CODES.NOT_FOUND, `线材或辅料包不可申领：${req.yarnCode}`);
    }
    if (cat.isMaterialPack || cat.itemType === "material_pack") {
      hasMaterialPack = true;
    }
    totalQty += req.qty;
    for (let i = 0; i < req.qty; i++) {
      materialsCost = addFen(materialsCost, cat.unitCostFen);
    }
    resolvedItems.push({
      yarnCode: cat._id,
      supplierSkuCode: cat.supplierSkuCode,
      qty: req.qty,
      unitWeightG: cat.unitWeightG,
      unitCostFen: cat.unitCostFen,
    });
  }

  let effectiveShippingFen = asNonNegativeFen(params.shippingFeeFen);
  if (params.skeinRedeemUnitFen !== undefined && !hasMaterialPack) {
    const acc = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(params.weaverId));
    const redeemable = computeRedeemableSkeins(acc?.yarnPoolBalanceFen ?? 0, params.skeinRedeemUnitFen);
    if (totalQty > redeemable) {
      throw new AppError(
        ERROR_CODES.INSUFFICIENT_YARN_POOL,
        `当前可领 ${redeemable} 团免费毛线，无法提交 ${totalQty} 团`,
      );
    }
    const targetPoolDebit = totalQty * params.skeinRedeemUnitFen;
    if (targetPoolDebit >= materialsCost) {
      effectiveShippingFen = asNonNegativeFen(targetPoolDebit - materialsCost);
    }
  }

  const nextAttemptVersion = (existing?.version ?? 0) + 1;

  // Atomic yarn pool deduction (enforces >=3 skeins or pack, and zero overdraft!)
  await debitYarnPoolAtomic(db, {
    claimId,
    weaverId: params.weaverId,
    totalQty,
    hasMaterialPack,
    materialsCostFen: materialsCost,
    shippingFeeFen: effectiveShippingFen,
    attemptNo: nextAttemptVersion,
    nowUtcMs: now,
  });

  const doc: YarnClaimDoc = {
    _id: claimId,
    weaverId: params.weaverId,
    weekKey,
    sendAddrId: params.sendAddrId,
    items: resolvedItems,
    totalQty,
    materialsCostFen: materialsCost,
    shippingFeeFen: effectiveShippingFen,
    status: "confirmed",
    version: nextAttemptVersion,
    createdAt: now,
  };
  await db.put(COLLECTIONS.YARN_CLAIMS, doc);

  await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    params.weaverId,
    () => true,
    (u) => ({ ...u, savedYarnDraft: {}, updatedAt: now }),
  );

  return doc;
}

/**
 * Cancels an un-dispatched weekly yarn claim and refunds the deducted yarn pool balance.
 */
export async function cancelWeeklyYarnClaim(
  db: DbAdapter,
  params: { claimId: string; weaverId: string; nowUtcMs?: number },
): Promise<YarnClaimDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const claim = await db.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, params.claimId);
  if (!claim || claim.weaverId !== params.weaverId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "线材申领单不存在或无权操作");
  }
  if (claim.status !== "confirmed" && claim.status !== "reserved") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "已导出直发的申领单不可取消");
  }
  const tr = await transitionStatus(
    db,
    COLLECTIONS.YARN_CLAIMS,
    claim._id,
    YARN_CLAIM_STATUS_SPEC,
    claim.status,
    "cancelled",
    claim.version,
    undefined,
    now,
  );
  if (tr.moved && tr.doc) {
    const totalRefund = addFen(claim.materialsCostFen, claim.shippingFeeFen);
    const refundKey =
      claim.version > 1 ? `${ledgerKeyYarnRefund(claim._id)}:v${claim.version}` : ledgerKeyYarnRefund(claim._id);
    await postLedgerEntry(db, {
      _id: refundKey,
      eventType: "yarn_refund",
      bizId: claim._id,
      payeeId: claim.weaverId,
      lines: [
        { accountCode: LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE, debitFen: totalRefund, creditFen: ZERO_FEN },
        {
          accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL,
          subAccountId: claim.weaverId,
          debitFen: ZERO_FEN,
          creditFen: totalRefund,
        },
      ],
      memo: `取消周度线材申领 ${claim._id} 退回个人线材池`,
      createdAt: now,
    });
    return tr.doc;
  }
  return claim;
}

/**
 * Weekly cutoff batch export for Jiang-Zhe-Hu main supplier ERP (e.g. 聚水潭/快递助手).
 * Uses strictly `supplierSkuCode` (never colloquial color names) and transitions `confirmed -> dispatched`
 * directly (eliminating manual tracking-number re-import!).
 */
export async function exportSupplierCsvAndMarkDispatched(
  db: DbAdapter,
  params: { weekKey: string; nowUtcMs?: number },
): Promise<{ exportBatchId: string; exportedClaimCount: number; csvContent: string }> {
  const now = params.nowUtcMs ?? Date.now();
  const normalizedWeekKey = params.weekKey.replace(/-/g, "").trim();
  const exportBatchId = `YARN_${normalizedWeekKey}_${formatCstCompactYmd(now)}`;

  const claims = await db.find<YarnClaimDoc>(
    COLLECTIONS.YARN_CLAIMS,
    (c) => c.weekKey.replace(/-/g, "") === normalizedWeekKey && c.status === "confirmed",
  );

  const lines: string[] = [
    "批次号,申领单号,收件人,手机号,省份,城市,区县,详细地址,供应商标准编码,数量,备注",
  ];

  let exportedClaimCount = 0;
  for (const claim of claims) {
    const addr = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, claim.sendAddrId);
    const weaver = await db.get<UserDoc>(COLLECTIONS.USERS, claim.weaverId);
    if (!addr) continue;

    const tr = await transitionStatus(
      db,
      COLLECTIONS.YARN_CLAIMS,
      claim._id,
      YARN_CLAIM_STATUS_SPEC,
      "confirmed",
      "dispatched",
      claim.version,
      () => ({ exportBatchId }),
      now,
    );
    if (!tr.moved) continue;
    exportedClaimCount++;

    for (const item of claim.items) {
      lines.push(
        [
          exportBatchId,
          claim._id,
          addr.contactName,
          addr.contactPhone,
          addr.province,
          addr.city,
          addr.district,
          addr.detail,
          item.supplierSkuCode,
          item.qty,
          `无限天真代发·${weaver?.weaverNo ?? claim.weaverId}`,
        ]
          .map(csvEscape)
          .join(","),
      );
    }
  }

  return {
    exportBatchId,
    exportedClaimCount,
    csvContent: lines.join("\n"),
  };
}

/**
 * Weaver confirms receipt of yarn parcel -> transitions `dispatched -> received`
 * (zero home yarn inventory tracking).
 */
export async function confirmYarnClaimReceived(
  db: DbAdapter,
  params: {
    claimId: string;
    weaverId: string;
    confirmPhotoFileId?: string;
    nowUtcMs?: number;
  },
): Promise<YarnClaimDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const claim = await db.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, params.claimId);
  if (!claim || claim.weaverId !== params.weaverId || claim.status !== "dispatched") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "该申领单当前不可确认收货");
  }

  const tr = await transitionStatus(
    db,
    COLLECTIONS.YARN_CLAIMS,
    claim._id,
    YARN_CLAIM_STATUS_SPEC,
    "dispatched",
    "received",
    claim.version,
    () => ({ receivedConfirmedAt: now, confirmPhotoFileId: params.confirmPhotoFileId }),
    now,
  );
  if (!tr.moved || !tr.doc) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "申领单状态已变更");
  }
  return tr.doc;
}

export interface SettlementBatchDoc {
  _id: string; // batch_YYYYMMDD
  batchDate: string;
  payeeCount: number;
  totalAmountFen: Fen;
  items: Array<{ weaverId: string; weaverNo?: string; realName: string; bankCard: string; amountFen: Fen; packageIds: string[] }>;
  status: "exported" | "paid";
  createdAt: number;
  paidAt?: number;
}

/**
 * 14-day batch payout exporter: generates corporate online-banking standard CSV
 * (招商银行 / 网商银行批量转账通用表头) for all weavers with `payableBalanceFen > 0`.
 */
export async function createSettlementBatchAndExportBankCsv(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
): Promise<{ batchId: string; payeeCount: number; totalAmountFen: Fen; csvContent: string }> {
  const ymd = formatCstCompactYmd(nowUtcMs);
  const batchId = `batch_${ymd}`;
  const existing = await db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, batchId);
  if (existing) {
    throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `今日结款批次已生成：${batchId}`);
  }

  const accounts = await db.find<WeaverAccountDoc>(
    COLLECTIONS.WEAVER_ACCOUNTS,
    (a) => a.payableBalanceFen > 0,
  );
  const readyPkgs = await db.find<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    (p) => p.status === "settled_ready" || p.status === "lost_compensated",
  );

  const lines = ["收款户名,收款银行账号,金额(元),备注(附订单台账批次)"];
  const items: SettlementBatchDoc["items"] = [];
  let totalFen = ZERO_FEN;

  for (const acc of accounts) {
    const user = await db.get<UserDoc>(COLLECTIONS.USERS, acc.userId);
    if (!user || !user.realName || !user.bankCardEncrypted) continue;

    const myPkgs = readyPkgs.filter((p) => p.assignedWeaverId === acc.userId).map((p) => p._id);
    totalFen = addFen(totalFen, acc.payableBalanceFen);
    const yuanStr = (acc.payableBalanceFen / 100).toFixed(2);
    const memo = `无限天真委托加工费·${batchId}·共${myPkgs.length}包`;

    lines.push([user.realName, user.bankCardEncrypted, yuanStr, memo].map(csvEscape).join(","));
    items.push({
      weaverId: acc.userId,
      weaverNo: user.weaverNo,
      realName: user.realName,
      bankCard: user.bankCardEncrypted,
      amountFen: acc.payableBalanceFen,
      packageIds: myPkgs,
    });
  }

  const batchDoc: SettlementBatchDoc = {
    _id: batchId,
    batchDate: ymd,
    payeeCount: items.length,
    totalAmountFen: totalFen,
    items,
    status: "exported",
    createdAt: nowUtcMs,
  };
  await db.insert(COLLECTIONS.SETTLEMENT_BATCHES, batchDoc);

  return {
    batchId,
    payeeCount: items.length,
    totalAmountFen: totalFen,
    csvContent: lines.join("\n"),
  };
}

/**
 * Confirms bank batch transfer completion: posts `payout:${batchId}:${payeeId}` ledger entries
 * (atomically zeroing `payableBalanceFen`) and transitions all included packages `settled_ready -> settled`.
 */
export async function confirmSettlementBatchPaid(
  db: DbAdapter,
  batchId: string,
  nowUtcMs: number = Date.now(),
): Promise<{ paidPayees: number; settledPackages: number }> {
  const batch = await db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, batchId);
  if (!batch) throw new AppError(ERROR_CODES.NOT_FOUND, `结款批次不存在：${batchId}`);
  if (batch.status === "paid") return { paidPayees: 0, settledPackages: 0 };

  let paidPayees = 0;
  let settledPackages = 0;

  for (const item of batch.items) {
    const amt = asPositiveFen(item.amountFen);
    const postRes = await postLedgerEntry(db, {
      _id: ledgerKeyPayout(batchId, item.weaverId),
      eventType: "payout",
      bizId: batchId,
      payeeId: item.weaverId,
      settlementBatchId: batchId,
      lines: [
        {
          accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
          subAccountId: item.weaverId,
          debitFen: amt,
          creditFen: ZERO_FEN,
        },
        {
          accountCode: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH,
          debitFen: ZERO_FEN,
          creditFen: amt,
        },
      ],
      memo: `14天批量结款批次 ${batchId} 委托加工费汇出`,
      createdAt: nowUtcMs,
    });
    if (postRes.posted) paidPayees++;

    for (const pkgId of item.packageIds) {
      const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId);
      if (pkg && (pkg.status === "settled_ready" || pkg.status === "lost_compensated")) {
        const tr = await transitionStatus(
          db,
          COLLECTIONS.ORDER_PACKAGES,
          pkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          pkg.status,
          "settled",
          pkg.version,
          () => ({ settledBatchId: batchId }),
          nowUtcMs,
        );
        if (tr.moved) settledPackages++;
      }
    }
  }

  await db.put<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, {
    ...batch,
    status: "paid",
    paidAt: nowUtcMs,
  });

  return { paidPayees, settledPackages };
}
