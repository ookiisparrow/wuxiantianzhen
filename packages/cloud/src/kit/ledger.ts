import {
  COLLECTIONS,
  AppError,
  ERROR_CODES,
  WEAVER_DEPOSIT_FEN,
  ZERO_FEN,
  addFen,
  asFen,
  asNonNegativeFen,
  asPositiveFen,
  subFen,
  LEDGER_ACCOUNT_CODES,
  type Fen,
  type LedgerEntryDoc,
  type LedgerLine,
  type WeaverAccountDoc,
} from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";
import {
  ledgerKeyAccrue,
  ledgerKeyDepositIn,
  ledgerKeyDepositOut,
  ledgerKeyYarnOut,
  weaverAccountId,
} from "./ids.ts";

/**
 * Validates double-entry balance invariant:
 * lines.length >= 2, every amount non-negative integer Fen, sum(debit) === sum(credit) > 0.
 */
export function assertBalancedLines(lines: readonly LedgerLine[]): Fen {
  if (lines.length < 2) {
    throw new AppError(ERROR_CODES.LEDGER_UNBALANCED, "Double-entry ledger requires at least 2 lines");
  }
  let totalDebit = 0;
  let totalCredit = 0;
  for (const line of lines) {
    const d = asNonNegativeFen(line.debitFen);
    const c = asNonNegativeFen(line.creditFen);
    if (d > 0 && c > 0) {
      throw new AppError(
        ERROR_CODES.LEDGER_UNBALANCED,
        `Ledger line for ${line.accountCode} cannot have both debit and credit > 0`,
      );
    }
    if (d === 0 && c === 0) {
      throw new AppError(
        ERROR_CODES.LEDGER_UNBALANCED,
        `Ledger line for ${line.accountCode} has both debit and credit === 0`,
      );
    }
    totalDebit += d;
    totalCredit += c;
  }
  if (totalDebit !== totalCredit || totalDebit <= 0) {
    throw new AppError(
      ERROR_CODES.LEDGER_UNBALANCED,
      `Ledger unbalanced: debit=${totalDebit} Fen, credit=${totalCredit} Fen`,
      { totalDebit, totalCredit },
    );
  }
  return asPositiveFen(totalDebit);
}

export async function ensureWeaverAccount(
  db: DbAdapter,
  userId: string,
  nowUtcMs: number = Date.now(),
): Promise<WeaverAccountDoc> {
  const id = weaverAccountId(userId);
  const existing = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, id);
  if (existing) return existing;

  const fresh: WeaverAccountDoc = {
    _id: id,
    userId,
    yarnPoolBalanceFen: ZERO_FEN,
    payableBalanceFen: ZERO_FEN,
    depositFen: ZERO_FEN,
    version: 1,
    updatedAt: nowUtcMs,
  };
  const ins = await db.insert(COLLECTIONS.WEAVER_ACCOUNTS, fresh);
  if (ins.inserted) return fresh;
  const existingAfter = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, id);
  if (!existingAfter) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, `Concurrent creation conflict on weaver account ${userId}`);
  }
  return existingAfter;
}

async function applyWeaverAccountDeltas(
  tx: DbAdapter,
  lines: readonly LedgerLine[],
  nowUtcMs: number,
): Promise<void> {
  // Liability accounts increase on credit and decrease on debit.
  const deltas = new Map<string, { yarn: number; payable: number; deposit: number }>();

  for (const line of lines) {
    if (!line.subAccountId) continue;
    const netCredit = (line.creditFen as number) - (line.debitFen as number);
    let rec = deltas.get(line.subAccountId);
    if (!rec) {
      rec = { yarn: 0, payable: 0, deposit: 0 };
      deltas.set(line.subAccountId, rec);
    }
    if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL) rec.yarn += netCredit;
    else if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE) rec.payable += netCredit;
    else if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT) rec.deposit += netCredit;
  }

  for (const [userId, d] of deltas.entries()) {
    if (d.yarn === 0 && d.payable === 0 && d.deposit === 0) continue;
    await ensureWeaverAccount(tx, userId, nowUtcMs);
    const id = weaverAccountId(userId);
    const res = await tx.atomicUpdate<WeaverAccountDoc>(
      COLLECTIONS.WEAVER_ACCOUNTS,
      id,
      (cur) =>
        (cur.yarnPoolBalanceFen as number) + d.yarn >= 0 &&
        (cur.payableBalanceFen as number) + d.payable >= 0 &&
        (cur.depositFen as number) + d.deposit >= 0,
      (cur) => ({
        ...cur,
        yarnPoolBalanceFen: asNonNegativeFen((cur.yarnPoolBalanceFen as number) + d.yarn),
        payableBalanceFen: asNonNegativeFen((cur.payableBalanceFen as number) + d.payable),
        depositFen: asNonNegativeFen((cur.depositFen as number) + d.deposit),
        version: cur.version + 1,
        updatedAt: nowUtcMs,
      }),
    );
    if (!res.updated) {
      const yarnShort = res.doc ? (res.doc.yarnPoolBalanceFen as number) + d.yarn < 0 : d.yarn < 0;
      throw new AppError(
        ERROR_CODES.INSUFFICIENT_YARN_POOL,
        yarnShort
          ? `Insufficient yarn pool balance for weaver ${userId} (need ${-d.yarn} Fen)`
          : `Weaver account ${userId} rejected negative balance delta`,
        { userId, deltas: d },
      );
    }
  }
}

/**
 * Posts an immutable double-entry ledger record atomically with weaver account balance updates
 * inside a single `db.transaction()`. Idempotent via deterministic `_id`; any overdraft or insert
 * failure rolls back the entire transaction with zero orphaned balance drift.
 */
export async function postLedgerEntry(
  db: DbAdapter,
  entry: LedgerEntryDoc,
  skipAccountDelta: boolean = false,
): Promise<{ posted: boolean; alreadyExists: boolean }> {
  assertBalancedLines(entry.lines);

  // Ensure payeeId is populated whenever all subAccountId lines refer to one payee (keeps idx_payeeId_createdAt complete)
  let entryToInsert = entry;
  if (!entry.payeeId) {
    let singleSub: string | undefined;
    let multiple = false;
    for (const l of entry.lines) {
      if (!l.subAccountId) continue;
      if (singleSub === undefined) singleSub = l.subAccountId;
      else if (singleSub !== l.subAccountId) {
        multiple = true;
        break;
      }
    }
    if (singleSub && !multiple) {
      entryToInsert = { ...entry, payeeId: singleSub };
    }
  }

  return db.transaction(async (tx) => {
    const existing = await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryToInsert._id);
    if (existing) {
      return { posted: false, alreadyExists: true };
    }

    if (!skipAccountDelta) {
      await applyWeaverAccountDeltas(tx, entryToInsert.lines, entryToInsert.createdAt);
    }

    const ins = await tx.insert<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryToInsert);
    if (!ins.inserted) {
      // Throw inside transaction to roll back any account delta in case of external key collision
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `Duplicate ledger entry ${entryToInsert._id}`);
    }
    return { posted: true, alreadyExists: false };
  });
}

/**
 * Accrues weaver earnings upon 7-day post-signoff settlement eligibility (docs/07 §6 #3).
 * `craftFeeFen` is already the weaver's 100% net take-home pure labor fee (pricing breakdown already
 * absorbed shipping share), so settlement NEVER deducts `weaverShipShareFen` a second time.
 * Pure craft labor (`EXP_CRAFT_COST`), shipping subsidy (`EXP_SHIPPING_PLATFORM`), and BOM material cost
 * (`EXP_MATERIAL_COST`) remain strictly separated on distinct expense accounts.
 */
export async function accrueSettledPackage(
  db: DbAdapter,
  params: {
    packageId: string;
    weaverId: string;
    legalEntityId?: string;
    craftFeeFen: Fen;
    weaverShipShareFen?: Fen;
    yarnPoolAccrualFen: Fen;
    selfShipReimbFen?: Fen;
    nowUtcMs?: number;
  },
): Promise<{ posted: boolean; alreadyExists: boolean }> {
  const now = params.nowUtcMs ?? Date.now();
  const craftFee = asPositiveFen(params.craftFeeFen);
  const yarnAccrual = asNonNegativeFen(params.yarnPoolAccrualFen);
  const selfShipReimb = asNonNegativeFen(params.selfShipReimbFen ?? ZERO_FEN);
  const netPayable = addFen(craftFee, selfShipReimb);

  const lines: LedgerLine[] = [
    { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: craftFee, creditFen: ZERO_FEN },
  ];
  if (selfShipReimb > 0) {
    lines.push({
      accountCode: LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM,
      debitFen: selfShipReimb,
      creditFen: ZERO_FEN,
    });
  }
  lines.push({
    accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
    subAccountId: params.weaverId,
    debitFen: ZERO_FEN,
    creditFen: netPayable,
  });
  if (yarnAccrual > 0) {
    lines.push(
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: yarnAccrual, creditFen: ZERO_FEN },
      {
        accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL,
        subAccountId: params.weaverId,
        debitFen: ZERO_FEN,
        creditFen: yarnAccrual,
      },
    );
  }

  return postLedgerEntry(db, {
    _id: ledgerKeyAccrue(params.packageId),
    eventType: "pkg_accrue",
    bizId: params.packageId,
    ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
    payeeId: params.weaverId,
    lines,
    memo: `订单包 ${params.packageId} 满7天全额计提净到手纯工价与独立线材池额度`,
    createdAt: now,
  });
}

/**
 * Atomic overdraft-proof yarn pool deduction gated by `weaverAccounts` CAS lock (docs/07 §6 #4).
 * `LIAB_SUPPLIER_PAYABLE` is ALWAYS credited with the true supplier bill (`materialsCostFen + shippingFeeFen`);
 * any variance between `poolDebitFen` (skein redemption face value) and true supplier bill posts to `EXP_MATERIAL_COST`.
 */
export async function debitYarnPoolAtomic(
  db: DbAdapter,
  params: {
    claimId: string;
    weaverId: string;
    totalQty: number;
    hasMaterialPack: boolean;
    materialsCostFen: Fen;
    shippingFeeFen: Fen;
    poolDebitFen?: Fen;
    attemptNo?: number;
    minQty?: number;
    nowUtcMs?: number;
  },
): Promise<{ posted: boolean; alreadyExists: boolean }> {
  const minQty = params.minQty ?? 3;
  if (!params.hasMaterialPack && params.totalQty < minQty) {
    throw new AppError(
      ERROR_CODES.YARN_CLAIM_MIN_QTY,
      `Yarn claim requires at least ${minQty} skeins or a material pack (got ${params.totalQty})`,
    );
  }

  const now = params.nowUtcMs ?? Date.now();
  const supplierCost = addFen(asPositiveFen(params.materialsCostFen), asNonNegativeFen(params.shippingFeeFen));
  const poolDebit = params.poolDebitFen !== undefined ? asPositiveFen(params.poolDebitFen) : supplierCost;
  const baseKey = ledgerKeyYarnOut(params.claimId);
  const entryId = params.attemptNo && params.attemptNo > 1 ? `${baseKey}:v${params.attemptNo}` : baseKey;

  const lines: LedgerLine[] = [
    {
      accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL,
      subAccountId: params.weaverId,
      debitFen: poolDebit,
      creditFen: ZERO_FEN,
    },
    {
      accountCode: LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE,
      debitFen: ZERO_FEN,
      creditFen: supplierCost,
    },
  ];
  if (poolDebit > supplierCost) {
    lines.push({
      accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
      debitFen: ZERO_FEN,
      creditFen: subFen(poolDebit, supplierCost),
    });
  } else if (poolDebit < supplierCost) {
    lines.push({
      accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
      debitFen: subFen(supplierCost, poolDebit),
      creditFen: ZERO_FEN,
    });
  }

  // Single atomic transaction: idempotency check + overdraft-proof balance debit + ledger entry insert
  return postLedgerEntry(db, {
    _id: entryId,
    eventType: "yarn_out",
    bizId: params.claimId,
    payeeId: params.weaverId,
    lines,
    memo: `线材申领 ${params.claimId} 扣减个人线材池并按实价记应付供应商`,
    createdAt: now,
  });
}

/**
 * Records 200-Yuan cooperative performance deposit as strict liability (never revenue).
 */
export async function recordWeaverDeposit(
  db: DbAdapter,
  userId: string,
  cashAccount: typeof LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH | typeof LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH = LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH,
  nowUtcMs: number = Date.now(),
): Promise<{ posted: boolean; alreadyExists: boolean }> {
  const acc = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(userId));
  if (acc && acc.depositFen >= WEAVER_DEPOSIT_FEN) {
    return { posted: false, alreadyExists: true };
  }
  const priorExits = await db.findWhere<LedgerEntryDoc>(
    COLLECTIONS.LEDGER_ENTRIES,
    { bizId: userId, eventType: "deposit_out" },
    (e) => e.payeeId === userId,
  );
  const cycle = priorExits.length + 1;
  return postLedgerEntry(db, {
    _id: ledgerKeyDepositIn(userId, cycle),
    eventType: "deposit_in",
    bizId: userId,
    payeeId: userId,
    lines: [
      { accountCode: cashAccount, debitFen: WEAVER_DEPOSIT_FEN, creditFen: ZERO_FEN },
      {
        accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT,
        subAccountId: userId,
        debitFen: ZERO_FEN,
        creditFen: WEAVER_DEPOSIT_FEN,
      },
    ],
    memo: `织女 ${userId} 缴付 200 元合作履约保证金（专账负债）`,
    createdAt: nowUtcMs,
  });
}

export async function refundWeaverDeposit(
  db: DbAdapter,
  userId: string,
  cashAccount: typeof LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH | typeof LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH = LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH,
  nowUtcMs: number = Date.now(),
  deterministicEntryId?: string,
): Promise<{ posted: boolean; alreadyExists: boolean }> {
  let entryId = deterministicEntryId;
  if (!entryId) {
    const priorOuts = await db.findWhere<LedgerEntryDoc>(
      COLLECTIONS.LEDGER_ENTRIES,
      { bizId: userId, eventType: "deposit_out" },
      (e) => e.payeeId === userId,
    );
    const cycle = priorOuts.length + 1;
    entryId = ledgerKeyDepositOut(userId, cycle);
  }

  return db.transaction(async (tx) => {
    const existing = await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryId);
    if (existing) {
      return { posted: false, alreadyExists: true };
    }
    return postLedgerEntry(tx, {
      _id: entryId,
      eventType: "deposit_out",
      bizId: userId,
      payeeId: userId,
      lines: [
        {
          accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT,
          subAccountId: userId,
          debitFen: WEAVER_DEPOSIT_FEN,
          creditFen: ZERO_FEN,
        },
        { accountCode: cashAccount, debitFen: ZERO_FEN, creditFen: WEAVER_DEPOSIT_FEN },
      ],
      memo: `织女 ${userId} 无违约退出原路全额退还 200 元合作履约保证金`,
      createdAt: nowUtcMs,
    });
  });
}

export interface WeaverAccountBalanceTriple {
  yarnPoolBalanceFen: Fen;
  payableBalanceFen: Fen;
  depositFen: Fen;
}

export interface WeaverReconciliationResult {
  ok: boolean;
  snapshot: WeaverAccountBalanceTriple;
  computed: WeaverAccountBalanceTriple;
}

export interface BatchReconciliationSummary {
  ok: boolean;
  reconciledWeavers: number;
  mismatches: string[];
  details: Record<string, WeaverReconciliationResult>;
}

/**
 * Single-weaver reconciliation check using indexed `payeeId` lookup (`idx_payeeId_createdAt`):
 * verifies `weaverAccounts` matches exact sum of `ledgerEntries`.
 */
export async function reconcileWeaverAccount(
  db: DbAdapter,
  userId: string,
): Promise<WeaverReconciliationResult> {
  const [acc, entries] = await Promise.all([
    db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(userId)),
    db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { payeeId: userId }),
  ]);

  let yarn = 0;
  let payable = 0;
  let deposit = 0;
  for (const e of entries) {
    for (const l of e.lines) {
      if (l.subAccountId !== userId) continue;
      const netCredit = (l.creditFen as number) - (l.debitFen as number);
      if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL) yarn += netCredit;
      else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE) payable += netCredit;
      else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT) deposit += netCredit;
    }
  }

  const computed: WeaverAccountBalanceTriple = {
    yarnPoolBalanceFen: asFen(yarn),
    payableBalanceFen: asFen(payable),
    depositFen: asFen(deposit),
  };
  const snapshot: WeaverAccountBalanceTriple = {
    yarnPoolBalanceFen: acc?.yarnPoolBalanceFen ?? ZERO_FEN,
    payableBalanceFen: acc?.payableBalanceFen ?? ZERO_FEN,
    depositFen: acc?.depositFen ?? ZERO_FEN,
  };

  const ok =
    snapshot.yarnPoolBalanceFen === computed.yarnPoolBalanceFen &&
    snapshot.payableBalanceFen === computed.payableBalanceFen &&
    snapshot.depositFen === computed.depositFen;

  return { ok, snapshot, computed };
}

/**
 * Single-pass O(L + W) full reconciliation across all weavers (replaces O(W * L) full-table scans):
 * scans `ledgerEntries` once and `weaverAccounts` once, aggregating every `subAccountId` in memory.
 */
export async function reconcileAllWeaverAccounts(
  db: DbAdapter,
  weaverIds?: readonly string[],
): Promise<BatchReconciliationSummary> {
  const [allEntries, allAccounts] = await Promise.all([
    db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true),
    db.find<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, () => true),
  ]);

  const computedMap = new Map<string, { yarn: number; payable: number; deposit: number }>();
  for (const e of allEntries) {
    for (const l of e.lines) {
      const subId = l.subAccountId;
      if (!subId) continue;
      const netCredit = (l.creditFen as number) - (l.debitFen as number);
      let rec = computedMap.get(subId);
      if (!rec) {
        rec = { yarn: 0, payable: 0, deposit: 0 };
        computedMap.set(subId, rec);
      }
      if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL) rec.yarn += netCredit;
      else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE) rec.payable += netCredit;
      else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT) rec.deposit += netCredit;
    }
  }

  const accountMap = new Map<string, WeaverAccountDoc>();
  for (const acc of allAccounts) {
    accountMap.set(acc.userId, acc);
  }

  const targetSet = new Set<string>();
  if (weaverIds) {
    for (const id of weaverIds) targetSet.add(id);
  } else {
    for (const acc of allAccounts) targetSet.add(acc.userId);
    for (const subId of computedMap.keys()) targetSet.add(subId);
  }

  const mismatches: string[] = [];
  const details: Record<string, WeaverReconciliationResult> = {};

  for (const userId of targetSet) {
    const acc = accountMap.get(userId);
    const agg = computedMap.get(userId);
    const computed: WeaverAccountBalanceTriple = {
      yarnPoolBalanceFen: asFen(agg?.yarn ?? 0),
      payableBalanceFen: asFen(agg?.payable ?? 0),
      depositFen: asFen(agg?.deposit ?? 0),
    };
    const snapshot: WeaverAccountBalanceTriple = {
      yarnPoolBalanceFen: acc?.yarnPoolBalanceFen ?? ZERO_FEN,
      payableBalanceFen: acc?.payableBalanceFen ?? ZERO_FEN,
      depositFen: acc?.depositFen ?? ZERO_FEN,
    };
    const ok =
      snapshot.yarnPoolBalanceFen === computed.yarnPoolBalanceFen &&
      snapshot.payableBalanceFen === computed.payableBalanceFen &&
      snapshot.depositFen === computed.depositFen;
    details[userId] = { ok, snapshot, computed };
    if (!ok) mismatches.push(userId);
  }

  return {
    ok: mismatches.length === 0,
    reconciledWeavers: targetSet.size,
    mismatches,
    details,
  };
}
