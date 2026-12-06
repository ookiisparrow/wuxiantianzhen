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
  mulFen,
  subFen,
  ORDER_PACKAGE_STATUS_SPEC,
  YARN_CLAIM_STATUS_SPEC,
  LEDGER_ACCOUNT_CODES,
  type Fen,
  type AddressDoc,
  type LedgerLine,
  type OrderPackageDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type YarnCatalogDoc,
  type YarnClaimDoc,
} from "@wxtz/shared";
import { getManyByIds, type DbAdapter } from "../kit/db.ts";
import { decryptBankCard, encryptBankCard, maskBankCard } from "../kit/crypto.ts";
import { ledgerKeyPayout, ledgerKeyYarnRefund, weaverAccountId, yarnClaimId } from "../kit/ids.ts";
import { debitYarnPoolAtomic, postLedgerEntry } from "../kit/ledger.ts";
import { transitionStatus } from "../kit/transition.ts";

const MAX_YARN_ITEMS = 200;
const BATCH_CONCURRENCY = 16;

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers: Promise<void>[] = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push(
      (async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          await fn(items[idx]!, idx);
        }
      })(),
    );
  }
  await Promise.all(workers);
}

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

function formatFenAsYuan(fen: Fen): string {
  const safe = asFen(fen);
  const sign = safe < 0 ? "-" : "";
  const abs = Math.abs(safe);
  const yuan = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, "0");
  return `${sign}${yuan}.${cents}`;
}

function csvEscape(val: string | number): string {
  if (typeof val === "number") return String(val);
  const raw = String(val ?? "");
  // Neutralize Excel/WPS/LibreOffice formula injection on untrusted text fields
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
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
  if (!Array.isArray(params.items) || params.items.length > MAX_YARN_ITEMS) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `预选明细格式非法或超过上限 (${MAX_YARN_ITEMS})`);
  }

  const now = params.nowUtcMs ?? Date.now();
  const unitFen = params.skeinRedeemUnitFen ?? DEFAULT_SKEIN_REDEEM_UNIT_FEN;

  const positiveItems: Array<{ code: string; qty: number }> = [];
  for (const item of params.items) {
    if (!item || typeof item !== "object") {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "预选明细项格式非法");
    }
    if (!Number.isInteger(item.qty) || item.qty < 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法预选团数：${item.qty}`);
    }
    if (item.qty === 0) continue;
    positiveItems.push({ code: String(item.yarnCode ?? "").trim(), qty: item.qty });
  }

  const [acc, catMap] = await Promise.all([
    db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(params.weaverId)),
    getManyByIds<YarnCatalogDoc>(
      db,
      COLLECTIONS.YARN_CATALOG,
      positiveItems.map((i) => i.code).filter(Boolean),
    ),
  ]);
  const redeemableSkeins = computeRedeemableSkeins(acc?.yarnPoolBalanceFen ?? 0, unitFen);

  const nextDraft: Record<string, number> = {};
  let totalDraftQty = 0;

  for (const item of positiveItems) {
    const cat = item.code ? catMap.get(item.code) : undefined;
    if (!cat || cat.status !== "active") {
      throw new AppError(ERROR_CODES.NOT_FOUND, `毛线色号不可选：${item.code}`);
    }
    nextDraft[item.code] = (nextDraft[item.code] ?? 0) + item.qty;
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
  if (!Array.isArray(params.items) || params.items.length === 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "申领明细不能为空");
  }
  if (params.items.length > MAX_YARN_ITEMS) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `单次申领明细不能超过 ${MAX_YARN_ITEMS} 项`);
  }
  const now = params.nowUtcMs ?? Date.now();
  const weekKey = formatCstWeekKey(now);
  const claimId = yarnClaimId(params.weaverId, weekKey);

  const requestedCodes: string[] = [];
  for (const req of params.items) {
    if (req && typeof req === "object" && typeof req.yarnCode === "string" && req.yarnCode) {
      requestedCodes.push(req.yarnCode);
    }
  }

  const [addr, catMap] = await Promise.all([
    db.get<AddressDoc>(COLLECTIONS.ADDRESSES, params.sendAddrId),
    getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, requestedCodes),
  ]);
  if (!addr || addr.ownerUserId !== params.weaverId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "收货地址无效或不属于当前织女");
  }

  let totalQty = 0;
  let hasMaterialPack = false;
  let materialsCost = ZERO_FEN;
  const resolvedItems: YarnClaimDoc["items"] = [];

  for (const req of params.items) {
    if (!req || typeof req !== "object") {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "申领明细项格式非法");
    }
    if (!Number.isInteger(req.qty) || req.qty <= 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法申领数量：${req.qty}`);
    }
    if (typeof req.yarnCode !== "string" || req.yarnCode.trim().length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "线材编码不能为空");
    }
    const cat = catMap.get(req.yarnCode);
    if (!cat || cat.status !== "active") {
      throw new AppError(ERROR_CODES.NOT_FOUND, `线材或辅料包不可申领：${req.yarnCode}`);
    }
    if (cat.isMaterialPack || cat.itemType === "material_pack") {
      hasMaterialPack = true;
    }
    totalQty += req.qty;
    if (!Number.isSafeInteger(totalQty)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "申领总数量溢出");
    }
    materialsCost = addFen(materialsCost, mulFen(cat.unitCostFen, req.qty));
    resolvedItems.push({
      yarnCode: cat._id,
      supplierSkuCode: cat.supplierSkuCode,
      qty: req.qty,
      unitWeightG: cat.unitWeightG,
      unitCostFen: cat.unitCostFen,
    });
  }

  // Atomic transaction: check existing claim + verify skein balance + debit yarn pool + persist claim + clear draft
  return db.transaction(async (tx) => {
    const existing = await tx.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, claimId);
    if (existing && existing.status !== "cancelled") {
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `本周 (${weekKey}) 已提交过线材申领`);
    }

    const actualShippingFen = asNonNegativeFen(params.shippingFeeFen);
    let poolDebitFen: Fen = addFen(materialsCost, actualShippingFen);
    if (params.skeinRedeemUnitFen !== undefined && !hasMaterialPack) {
      const acc = await tx.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(params.weaverId));
      const redeemable = computeRedeemableSkeins(acc?.yarnPoolBalanceFen ?? 0, params.skeinRedeemUnitFen);
      if (totalQty > redeemable) {
        throw new AppError(
          ERROR_CODES.INSUFFICIENT_YARN_POOL,
          `当前可领 ${redeemable} 团免费毛线，无法提交 ${totalQty} 团`,
        );
      }
      poolDebitFen = asPositiveFen(mulFen(params.skeinRedeemUnitFen, totalQty));
    }

    const nextAttemptVersion = (existing?.version ?? 0) + 1;

    // Atomic yarn pool deduction inside same transaction (LIAB_SUPPLIER_PAYABLE strictly reflects actual cost!)
    const debitRes = await debitYarnPoolAtomic(tx, {
      claimId,
      weaverId: params.weaverId,
      totalQty,
      hasMaterialPack,
      materialsCostFen: materialsCost,
      shippingFeeFen: actualShippingFen,
      poolDebitFen,
      attemptNo: nextAttemptVersion,
      nowUtcMs: now,
    });
    if (!debitRes.posted) {
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `本周 (${weekKey}) 线材申领重复提交`);
    }

    const doc: YarnClaimDoc = {
      _id: claimId,
      weaverId: params.weaverId,
      weekKey,
      sendAddrId: params.sendAddrId,
      items: resolvedItems,
      totalQty,
      materialsCostFen: materialsCost,
      shippingFeeFen: actualShippingFen,
      poolDebitFen,
      status: "confirmed",
      version: nextAttemptVersion,
      createdAt: now,
    };
    await tx.put(COLLECTIONS.YARN_CLAIMS, doc);

    await tx.atomicUpdate<UserDoc>(
      COLLECTIONS.USERS,
      params.weaverId,
      () => true,
      (u) => ({ ...u, savedYarnDraft: {}, updatedAt: now }),
    );

    return doc;
  });
}

/**
 * Cancels an un-dispatched weekly yarn claim and refunds the deducted yarn pool balance.
 */
export async function cancelWeeklyYarnClaim(
  db: DbAdapter,
  params: { claimId: string; weaverId: string; nowUtcMs?: number },
): Promise<YarnClaimDoc> {
  const now = params.nowUtcMs ?? Date.now();
  return db.transaction(async (tx) => {
    const claim = await tx.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, params.claimId);
    if (!claim || claim.weaverId !== params.weaverId) {
      throw new AppError(ERROR_CODES.FORBIDDEN, "线材申领单不存在或无权操作");
    }
    if (claim.status !== "confirmed" && claim.status !== "reserved") {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "已导出直发的申领单不可取消");
    }
    const tr = await transitionStatus(
      tx,
      COLLECTIONS.YARN_CLAIMS,
      claim._id,
      YARN_CLAIM_STATUS_SPEC,
      claim.status,
      "cancelled",
      claim.version,
      undefined,
      now,
    );
    if (!tr.moved || !tr.doc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "线材申领单状态已变更，请刷新后重试");
    }

    const supplierCost = addFen(claim.materialsCostFen, claim.shippingFeeFen);
    const poolRefund = claim.poolDebitFen ?? supplierCost;
    const refundKey =
      claim.version > 1 ? `${ledgerKeyYarnRefund(claim._id)}:v${claim.version}` : ledgerKeyYarnRefund(claim._id);
    const lines: LedgerLine[] = [
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE, debitFen: supplierCost, creditFen: ZERO_FEN },
      {
        accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL,
        subAccountId: claim.weaverId,
        debitFen: ZERO_FEN,
        creditFen: poolRefund,
      },
    ];
    if (poolRefund > supplierCost) {
      lines.push({
        accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
        debitFen: subFen(poolRefund, supplierCost),
        creditFen: ZERO_FEN,
      });
    } else if (poolRefund < supplierCost) {
      lines.push({
        accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
        debitFen: ZERO_FEN,
        creditFen: subFen(supplierCost, poolRefund),
      });
    }
    await postLedgerEntry(tx, {
      _id: refundKey,
      eventType: "yarn_refund",
      bizId: claim._id,
      payeeId: claim.weaverId,
      lines,
      memo: `取消周度线材申领 ${claim._id} 退回个人线材池`,
      createdAt: now,
    });
    return tr.doc;
  });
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
  const rawTrimmed = String(params.weekKey ?? "").trim();
  const normalizedWeekKey = rawTrimmed.replace(/-/g, "");
  if (!normalizedWeekKey) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "weekKey 不能为空");
  }
  const exportBatchId = `YARN_${normalizedWeekKey}_${formatCstCompactYmd(now)}`;

  const wkMatch = /^(\d{4})W(\d{2})$/.exec(normalizedWeekKey);
  const claims = wkMatch
    ? await db.findWhere<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, {
        status: "confirmed",
        weekKey: {
          $in: Array.from(new Set([normalizedWeekKey, `${wkMatch[1]}-W${wkMatch[2]}`, rawTrimmed])),
        },
      })
    : await db.findWhere<YarnClaimDoc>(
        COLLECTIONS.YARN_CLAIMS,
        { status: "confirmed" },
        (c) => c.weekKey.replace(/-/g, "") === normalizedWeekKey,
      );

  const lines: string[] = [
    "批次号,申领单号,收件人,手机号,省份,城市,区县,详细地址,供应商标准编码,数量,备注",
  ];

  if (claims.length === 0) {
    return {
      exportBatchId,
      exportedClaimCount: 0,
      csvContent: lines.join("\n"),
    };
  }

  const [addrMap, weaverMap] = await Promise.all([
    getManyByIds<AddressDoc>(
      db,
      COLLECTIONS.ADDRESSES,
      claims.map((c) => c.sendAddrId),
    ),
    getManyByIds<UserDoc>(
      db,
      COLLECTIONS.USERS,
      claims.map((c) => c.weaverId),
    ),
  ]);

  const eligibleClaims = claims.filter((c) => addrMap.has(c.sendAddrId));
  const movedFlags = new Array<boolean>(eligibleClaims.length).fill(false);

  await runWithConcurrency(eligibleClaims, BATCH_CONCURRENCY, async (claim, idx) => {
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
    movedFlags[idx] = tr.moved;
  });

  let exportedClaimCount = 0;
  for (let idx = 0; idx < eligibleClaims.length; idx++) {
    if (!movedFlags[idx]) continue;
    const claim = eligibleClaims[idx]!;
    const addr = addrMap.get(claim.sendAddrId)!;
    const weaver = weaverMap.get(claim.weaverId);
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

export interface BindWeaverBankCardResult {
  weaverId: string;
  realName: string;
  bankName: string;
  bankCardLast4: string;
  bankCardMasked: string;
  verifyLevel: UserDoc["verifyLevel"];
}

/**
 * Binds or updates a weaver's bank payout card (`verifyLevel -> 'payee'`).
 * Stores AES-256-GCM ciphertext (`enc:v1:...`) in `users.bankCardEncrypted` and returns only masked digits.
 */
export async function bindWeaverBankCard(
  db: DbAdapter,
  params: {
    weaverId: string;
    realName: string;
    bankName: string;
    bankCardNo: string;
    bankCryptoSecret: string;
    nowUtcMs?: number;
  },
): Promise<BindWeaverBankCardResult> {
  const now = params.nowUtcMs ?? Date.now();
  const realName = typeof params.realName === "string" ? params.realName.trim() : "";
  const bankName = typeof params.bankName === "string" ? params.bankName.trim() : "";

  if (realName.length < 2 || realName.length > 20 || /\d/.test(realName)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "收款人真实姓名格式不正确（须为 2-20 位不含数字的姓名）");
  }
  if (["默认收款人", "测试用户", "未填写", "未知"].includes(realName)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请填写真实银行开户姓名");
  }
  if (bankName.length < 2 || bankName.length > 40) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "开户行名称须为 2-40 个字符");
  }

  const { encrypted, last4 } = encryptBankCard(params.bankCardNo, params.bankCryptoSecret);
  const upd = await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    params.weaverId,
    () => true,
    (u) => ({
      ...u,
      realName,
      bankName,
      bankCardLast4: last4,
      bankCardEncrypted: encrypted,
      verifyLevel: u.verifyLevel === "full" ? "full" : "payee",
      updatedAt: now,
    }),
  );
  if (!upd.updated || !upd.doc) {
    throw new AppError(ERROR_CODES.NOT_FOUND, "未找到织女账号");
  }

  return {
    weaverId: upd.doc._id,
    realName,
    bankName,
    bankCardLast4: last4,
    bankCardMasked: maskBankCard(last4),
    verifyLevel: upd.doc.verifyLevel,
  };
}

export interface SettlementBatchDoc {
  _id: string; // batch_YYYYMMDD
  batchDate: string;
  legalEntityId?: string;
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
 * Decrypts AES-256-GCM bank cards only into the transient CSV output and persists only masked tails in `settlementBatches`.
 */
const SETTLEMENT_LOCK_ID = "settlementBatchLock";

export async function createSettlementBatchAndExportBankCsv(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
  bankCryptoSecret?: string,
  legalEntityId?: string,
): Promise<{ batchId: string; payeeCount: number; totalAmountFen: Fen; csvContent: string }> {
  const ymd = formatCstCompactYmd(nowUtcMs);
  const batchId = `batch_${ymd}`;

  // Query collections OUTSIDE transaction (CloudBase runTransaction forbids collection.where() queries!)
  const [openBatches, accounts, readyPkgs] = await Promise.all([
    db.findWhere<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, { status: "exported" }, undefined, { limit: 1 }),
    db.findWhere<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, { payableBalanceFen: { $gt: 0 } }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      status: { $in: ["settled_ready", "lost_compensated"] },
    }),
  ]);
  if (openBatches.length > 0) {
    throw new AppError(
      ERROR_CODES.CAS_CONFLICT,
      `尚有未确认打款的结款批次 (${openBatches[0]!._id})，请先确认汇出完成后再生成新批次，严防重复打款`,
    );
  }

  const userMap = await getManyByIds<UserDoc>(
    db,
    COLLECTIONS.USERS,
    accounts.map((a) => a.userId),
  );
  const pkgIdsByWeaver = new Map<string, string[]>();
  for (const p of readyPkgs) {
    if (!p.assignedWeaverId) continue;
    let list = pkgIdsByWeaver.get(p.assignedWeaverId);
    if (!list) {
      list = [];
      pkgIdsByWeaver.set(p.assignedWeaverId, list);
    }
    list.push(p._id);
  }

  const lines = ["收款户名,收款银行账号,金额(元),备注(附订单台账批次)"];
  const items: SettlementBatchDoc["items"] = [];
  let totalFen = ZERO_FEN;

  for (const acc of accounts) {
    const user = userMap.get(acc.userId);
    if (!user || !user.realName || !user.bankCardEncrypted) continue;

    const plainBankCard = decryptBankCard(user.bankCardEncrypted, bankCryptoSecret);
    const maskedCard = maskBankCard(user.bankCardLast4 ?? plainBankCard);
    const myPkgs = pkgIdsByWeaver.get(acc.userId) ?? [];
    totalFen = addFen(totalFen, acc.payableBalanceFen);
    const yuanStr = formatFenAsYuan(acc.payableBalanceFen);
    const bankSuffix = user.bankName ? `·${user.bankName}` : "";
    const memo = `无限天真委托加工费·${batchId}·共${myPkgs.length}包${bankSuffix}`;

    lines.push([user.realName, plainBankCard, yuanStr, memo].map(csvEscape).join(","));
    items.push({
      weaverId: acc.userId,
      weaverNo: user.weaverNo,
      realName: user.realName,
      bankCard: maskedCard,
      amountFen: acc.payableBalanceFen,
      packageIds: myPkgs,
    });
  }

  // Single-doc atomic lock + batch insert inside CloudBase-compatible transaction (zero findWhere inside tx!)
  await db.transaction(async (tx) => {
    const existing = await tx.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, batchId);
    if (existing) {
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `今日结款批次已生成：${batchId}`);
    }
    const lock = await tx.get<{ _id: string; activeBatchId?: string; updatedAt: number }>(
      COLLECTIONS.CONFIG,
      SETTLEMENT_LOCK_ID,
    );
    if (lock?.activeBatchId) {
      const activeBatch = await tx.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, lock.activeBatchId);
      if (activeBatch && activeBatch.status === "exported") {
        throw new AppError(
          ERROR_CODES.CAS_CONFLICT,
          `尚有未确认打款的结款批次 (${activeBatch._id})，请先确认汇出完成后再生成新批次，严防重复打款`,
        );
      }
    }

    // Empty 0-payee batch is immediately marked `paid` so it NEVER deadlocks subsequent days' exports!
    const isEmpty = items.length === 0;
    const batchDoc: SettlementBatchDoc = {
      _id: batchId,
      batchDate: ymd,
      ...(legalEntityId ? { legalEntityId } : {}),
      payeeCount: items.length,
      totalAmountFen: totalFen,
      items,
      status: isEmpty ? "paid" : "exported",
      createdAt: nowUtcMs,
      ...(isEmpty ? { paidAt: nowUtcMs } : {}),
    };
    const ins = await tx.insert(COLLECTIONS.SETTLEMENT_BATCHES, batchDoc);
    if (!ins.inserted) {
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `今日结款批次已生成：${batchId}`);
    }
    if (!isEmpty) {
      await tx.put(COLLECTIONS.CONFIG, {
        _id: SETTLEMENT_LOCK_ID,
        activeBatchId: batchId,
        value: { activeBatchId: batchId },
        updatedAt: nowUtcMs,
      });
    }
  });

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

  const allPkgIds: string[] = [];
  for (const item of batch.items) {
    for (const pkgId of item.packageIds) allPkgIds.push(pkgId);
  }
  const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, allPkgIds);

  let paidPayees = 0;
  let settledPackages = 0;

  await runWithConcurrency(batch.items, BATCH_CONCURRENCY, async (item) => {
    const amt = asPositiveFen(item.amountFen);
    const postRes = await postLedgerEntry(db, {
      _id: ledgerKeyPayout(batchId, item.weaverId),
      eventType: "payout",
      bizId: batchId,
      ...(batch.legalEntityId ? { legalEntityId: batch.legalEntityId } : {}),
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

    const eligiblePkgs: OrderPackageDoc[] = [];
    for (const pkgId of item.packageIds) {
      const pkg = pkgMap.get(pkgId);
      if (pkg && (pkg.status === "settled_ready" || pkg.status === "lost_compensated")) {
        eligiblePkgs.push(pkg);
      }
    }
    if (eligiblePkgs.length > 0) {
      await runWithConcurrency(eligiblePkgs, 8, async (pkg) => {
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
      });
    }
  });

  await db.transaction(async (tx) => {
    const curBatch = await tx.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, batchId);
    if (curBatch && curBatch.status !== "paid") {
      await tx.put<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, {
        ...curBatch,
        status: "paid",
        paidAt: nowUtcMs,
      });
    }
    const lock = await tx.get<{ _id: string; activeBatchId?: string }>(COLLECTIONS.CONFIG, SETTLEMENT_LOCK_ID);
    if (lock && lock.activeBatchId === batchId) {
      await tx.put(COLLECTIONS.CONFIG, {
        _id: SETTLEMENT_LOCK_ID,
        activeBatchId: undefined,
        value: { activeBatchId: null },
        updatedAt: nowUtcMs,
      });
    }
  });

  return { paidPayees, settledPackages };
}
