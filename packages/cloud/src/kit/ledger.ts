import {
  COLLECTIONS, AppError, ERROR_CODES, WEAVER_DEPOSIT_FEN, ZERO_FEN,
  addFen, asFen, asNonNegativeFen, asPositiveFen, subFen, LEDGER_ACCOUNT_CODES,
  type Fen, type LedgerEntryDoc, type LedgerLine, type WeaverAccountDoc,
} from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";
import {
  ledgerKeyAccrue, ledgerKeyDepositIn, ledgerKeyDepositOut, ledgerKeyYarnOut, weaverAccountId,
} from "./ids.ts";

const VALID_LEDGER_ACCOUNT_CODES: ReadonlySet<string> = new Set(Object.values(LEDGER_ACCOUNT_CODES));

type DepositCashAccount =
  | typeof LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH
  | typeof LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH;

interface LiabilityDelta { yarn: number; payable: number; deposit: number }

export interface PostLedgerEntryOptions {
  skipAccountDelta?: boolean;
  /** Optional lower bound (`<= 0`) for `yarnPoolBalanceFen` on quality-defect clawbacks (default `0`). */
  allowNegativeYarnFloorFen?: number;
}

export interface PostLedgerPairParams {
  _id: string;
  eventType: LedgerEntryDoc["eventType"];
  bizId: string;
  legalEntityId?: string;
  payeeId?: string;
  settlementBatchId?: string;
  debitAccount: LedgerLine["accountCode"];
  debitSubAccountId?: string;
  creditAccount: LedgerLine["accountCode"];
  creditSubAccountId?: string;
  amountFen: Fen;
  memo: string;
  createdAt?: number;
  options?: boolean | PostLedgerEntryOptions;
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

const mkLine = (
  accountCode: LedgerLine["accountCode"],
  debitFen: Fen,
  creditFen: Fen,
  subAccountId?: string,
): LedgerLine => ({ accountCode, ...(subAccountId ? { subAccountId } : {}), debitFen, creditFen });

/** Validates double-entry balance: >= 2 lines, valid accountCode, non-negative Fen, sum(debit) === sum(credit) > 0. */
export function assertBalancedLines(lines: readonly LedgerLine[]): Fen {
  if (lines.length < 2) {
    throw new AppError(ERROR_CODES.LEDGER_UNBALANCED, "Double-entry ledger requires at least 2 lines");
  }
  let totalDebit: Fen = ZERO_FEN;
  let totalCredit: Fen = ZERO_FEN;
  for (const l of lines) {
    if (!VALID_LEDGER_ACCOUNT_CODES.has(l.accountCode)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid ledger accountCode: ${String(l.accountCode)}`);
    }
    const d = asNonNegativeFen(l.debitFen);
    const c = asNonNegativeFen(l.creditFen);
    if (d > 0 && c > 0) {
      throw new AppError(ERROR_CODES.LEDGER_UNBALANCED, `Ledger line for ${l.accountCode} cannot have both debit and credit > 0`);
    }
    if (d === 0 && c === 0) {
      throw new AppError(ERROR_CODES.LEDGER_UNBALANCED, `Ledger line for ${l.accountCode} has both debit and credit === 0`);
    }
    totalDebit = addFen(totalDebit, d);
    totalCredit = addFen(totalCredit, c);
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

/** Ensures `weaverAccounts/acc_${userId}` exists (`get` before `insert` avoids PG 23505 inside tx). */
export async function ensureWeaverAccount(
  db: DbAdapter,
  userId: string,
  nowUtcMs: number = Date.now(),
): Promise<WeaverAccountDoc> {
  const id = weaverAccountId(userId);
  const existing = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, id);
  if (existing) return existing;

  const fresh: WeaverAccountDoc = {
    _id: id, userId, yarnPoolBalanceFen: ZERO_FEN, payableBalanceFen: ZERO_FEN, depositFen: ZERO_FEN, version: 1, updatedAt: nowUtcMs,
  };
  if ((await db.insert(COLLECTIONS.WEAVER_ACCOUNTS, fresh)).inserted) return fresh;
  const after = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, id);
  if (!after) throw new AppError(ERROR_CODES.CAS_CONFLICT, `Concurrent creation conflict on weaver account ${userId}`);
  return after;
}

function accumulateLiabilityDeltas(
  map: Map<string, LiabilityDelta>,
  lines: readonly LedgerLine[],
  filterSubId?: string,
): void {
  for (const l of lines) {
    const subId = l.subAccountId;
    if (!subId || (filterSubId && subId !== filterSubId)) continue;
    const net = (l.creditFen as number) - (l.debitFen as number);
    let rec = map.get(subId);
    if (!rec) map.set(subId, (rec = { yarn: 0, payable: 0, deposit: 0 }));
    if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL) rec.yarn += net;
    else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE) rec.payable += net;
    else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT) rec.deposit += net;
  }
}

function collectSortedAccountDeltas(lines: readonly LedgerLine[]): Array<[string, LiabilityDelta]> {
  const map = new Map<string, LiabilityDelta>();
  accumulateLiabilityDeltas(map, lines);
  // Deterministic ascending userId lock order prevents multi-account deadlocks
  return [...map.entries()]
    .filter(([, d]) => d.yarn !== 0 || d.payable !== 0 || d.deposit !== 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function compareAccountSnapshot(
  acc: WeaverAccountDoc | null | undefined,
  agg: LiabilityDelta | undefined,
): WeaverReconciliationResult {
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
  return {
    ok:
      snapshot.yarnPoolBalanceFen === computed.yarnPoolBalanceFen &&
      snapshot.payableBalanceFen === computed.payableBalanceFen &&
      snapshot.depositFen === computed.depositFen,
    snapshot,
    computed,
  };
}

async function applyWeaverAccountDeltas(
  tx: DbAdapter,
  sortedDeltas: ReadonlyArray<readonly [string, LiabilityDelta]>,
  nowUtcMs: number,
  yarnFloorFen: number = 0,
): Promise<void> {
  for (const [userId, d] of sortedDeltas) {
    await ensureWeaverAccount(tx, userId, nowUtcMs);
    const res = await tx.atomicUpdate<WeaverAccountDoc>(
      COLLECTIONS.WEAVER_ACCOUNTS,
      weaverAccountId(userId),
      (cur) => {
        const nextYarn = (cur.yarnPoolBalanceFen as number) + d.yarn;
        const yarnOk = d.yarn >= 0 ? Number.isSafeInteger(nextYarn) : nextYarn >= yarnFloorFen;
        return yarnOk && (cur.payableBalanceFen as number) + d.payable >= 0 && (cur.depositFen as number) + d.deposit >= 0;
      },
      (cur) => {
        const nextYarn = (cur.yarnPoolBalanceFen as number) + d.yarn;
        return {
          ...cur,
          yarnPoolBalanceFen: d.yarn < 0 && yarnFloorFen >= 0 ? asNonNegativeFen(nextYarn) : asFen(nextYarn),
          payableBalanceFen: asNonNegativeFen((cur.payableBalanceFen as number) + d.payable),
          depositFen: asNonNegativeFen((cur.depositFen as number) + d.deposit),
          version: cur.version + 1,
          updatedAt: nowUtcMs,
        };
      },
    );
    if (!res.updated) {
      const yarnShort = d.yarn < 0 && (!res.doc || (res.doc.yarnPoolBalanceFen as number) + d.yarn < yarnFloorFen);
      throw new AppError(
        yarnShort ? ERROR_CODES.INSUFFICIENT_YARN_POOL : ERROR_CODES.INSUFFICIENT_ACCOUNT_BALANCE,
        yarnShort
          ? `Insufficient yarn pool balance for weaver ${userId} (need ${-d.yarn} Fen)`
          : `Weaver account ${userId} rejected negative balance delta`,
        { userId, deltas: d },
      );
    }
  }
}

/**
 * Posts an immutable double-entry ledger record atomically with weaver account updates inside `db.transaction()`.
 * Validates non-overdraft BEFORE writing `ledgerEntries`; idempotent via deterministic `_id`.
 */
export async function postLedgerEntry(
  db: DbAdapter,
  entry: LedgerEntryDoc,
  optionsOrSkip: boolean | PostLedgerEntryOptions = false,
): Promise<{ posted: boolean; alreadyExists: boolean }> {
  assertBalancedLines(entry.lines);

  const skipAccountDelta = typeof optionsOrSkip === "boolean" ? optionsOrSkip : Boolean(optionsOrSkip.skipAccountDelta);
  const yarnFloorFen =
    typeof optionsOrSkip === "object" && optionsOrSkip.allowNegativeYarnFloorFen !== undefined
      ? optionsOrSkip.allowNegativeYarnFloorFen
      : 0;
  if (!Number.isSafeInteger(yarnFloorFen) || yarnFloorFen > 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `allowNegativeYarnFloorFen must be a non-positive safe integer, got: ${yarnFloorFen}`);
  }

  const subs = [...new Set(entry.lines.map((l) => l.subAccountId).filter((s): s is string => Boolean(s)))];
  const entryToInsert: LedgerEntryDoc =
    (!entry.payeeId && subs.length === 1) || (subs.length > 0 && !entry.subAccountIds)
      ? {
          ...entry,
          ...(!entry.payeeId && subs.length === 1 ? { payeeId: subs[0] } : {}),
          ...(subs.length > 0 && !entry.subAccountIds ? { subAccountIds: subs } : {}),
        }
      : entry;

  const sortedDeltas = skipAccountDelta ? [] : collectSortedAccountDeltas(entryToInsert.lines);
  if (!db.isTransaction) {
    for (const [userId] of sortedDeltas) await ensureWeaverAccount(db, userId, entryToInsert.createdAt);
  }

  const execTx = () =>
    db.transaction(async (tx) => {
      if (await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryToInsert._id)) {
        return { posted: false, alreadyExists: true };
      }
      if (!skipAccountDelta && sortedDeltas.length > 0) {
        await applyWeaverAccountDeltas(tx, sortedDeltas, entryToInsert.createdAt, yarnFloorFen);
      }
      if (!(await tx.insert<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryToInsert)).inserted) {
        throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `Duplicate ledger entry ${entryToInsert._id}`);
      }
      return { posted: true, alreadyExists: false };
    });

  if (db.isTransaction) return execTx();
  try {
    return await execTx();
  } catch (err: unknown) {
    if (err instanceof AppError && err.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY) {
      return { posted: false, alreadyExists: true };
    }
    throw err;
  }
}

export function postLedgerPair(db: DbAdapter, p: PostLedgerPairParams): Promise<{ posted: boolean; alreadyExists: boolean }> {
  const amt = asPositiveFen(p.amountFen);
  return postLedgerEntry(
    db,
    {
      _id: p._id,
      eventType: p.eventType,
      bizId: p.bizId,
      ...(p.legalEntityId ? { legalEntityId: p.legalEntityId } : {}),
      ...(p.payeeId ? { payeeId: p.payeeId } : {}),
      ...(p.settlementBatchId ? { settlementBatchId: p.settlementBatchId } : {}),
      lines: [
        mkLine(p.debitAccount, amt, ZERO_FEN, p.debitSubAccountId),
        mkLine(p.creditAccount, ZERO_FEN, amt, p.creditSubAccountId),
      ],
      memo: p.memo,
      createdAt: p.createdAt ?? Date.now(),
    },
    p.options,
  );
}

/** Accrues net pure labor, shipping subsidy, and BOM yarn pool on distinct expense accounts (docs/07 §6 #3). */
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
  const craftFee = asPositiveFen(params.craftFeeFen);
  const yarnAccrual = asNonNegativeFen(params.yarnPoolAccrualFen);
  const selfShipReimb = asNonNegativeFen(params.selfShipReimbFen ?? ZERO_FEN);
  const lines: LedgerLine[] = [
    mkLine(LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, craftFee, ZERO_FEN),
    ...(selfShipReimb > 0 ? [mkLine(LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM, selfShipReimb, ZERO_FEN)] : []),
    mkLine(LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, ZERO_FEN, addFen(craftFee, selfShipReimb), params.weaverId),
    ...(yarnAccrual > 0
      ? [
          mkLine(LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, yarnAccrual, ZERO_FEN),
          mkLine(LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, ZERO_FEN, yarnAccrual, params.weaverId),
        ]
      : []),
  ];
  return postLedgerEntry(db, {
    _id: ledgerKeyAccrue(params.packageId),
    eventType: "pkg_accrue",
    bizId: params.packageId,
    ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
    payeeId: params.weaverId,
    lines,
    memo: `订单包 ${params.packageId} 满7天全额计提净到手纯工价与独立线材池额度`,
    createdAt: params.nowUtcMs ?? Date.now(),
  });
}

/** Atomic overdraft-proof yarn pool deduction (`LIAB_SUPPLIER_PAYABLE` credited at true supplier bill, docs/07 §6 #4). */
export async function debitYarnPoolAtomic(
  db: DbAdapter,
  params: {
    claimId: string;
    weaverId: string;
    legalEntityId?: string;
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
  if (!Number.isSafeInteger(params.totalQty) || params.totalQty <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid yarn claim totalQty: ${params.totalQty}`);
  }
  const minQty = params.minQty ?? 3;
  if (!params.hasMaterialPack && params.totalQty < minQty) {
    throw new AppError(
      ERROR_CODES.YARN_CLAIM_MIN_QTY,
      `Yarn claim requires at least ${minQty} skeins or a material pack (got ${params.totalQty})`,
    );
  }

  const supplierCost = addFen(asPositiveFen(params.materialsCostFen), asNonNegativeFen(params.shippingFeeFen));
  const poolDebit = params.poolDebitFen !== undefined ? asPositiveFen(params.poolDebitFen) : supplierCost;
  const baseKey = ledgerKeyYarnOut(params.claimId);
  const lines: LedgerLine[] = [
    mkLine(LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, poolDebit, ZERO_FEN, params.weaverId),
    mkLine(LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE, ZERO_FEN, supplierCost),
    ...(poolDebit !== supplierCost
      ? [
          mkLine(
            LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
            poolDebit < supplierCost ? subFen(supplierCost, poolDebit) : ZERO_FEN,
            poolDebit > supplierCost ? subFen(poolDebit, supplierCost) : ZERO_FEN,
          ),
        ]
      : []),
  ];

  return postLedgerEntry(db, {
    _id: params.attemptNo && params.attemptNo > 1 ? `${baseKey}:v${params.attemptNo}` : baseKey,
    eventType: "yarn_out",
    bizId: params.claimId,
    ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
    payeeId: params.weaverId,
    lines,
    memo: `线材申领 ${params.claimId} 扣减个人线材池并按实价记应付供应商`,
    createdAt: params.nowUtcMs ?? Date.now(),
  });
}

async function nextDepositCycle(db: DbAdapter, userId: string): Promise<number> {
  const prior = await db.findWhere<LedgerEntryDoc>(
    COLLECTIONS.LEDGER_ENTRIES,
    { bizId: userId, eventType: "deposit_out" },
    (e) => e.payeeId === userId,
  );
  return prior.length + 1;
}

/** Records 200-Yuan cooperative performance deposit as strict liability (never revenue). */
export async function recordWeaverDeposit(
  db: DbAdapter,
  userId: string,
  cashAccount: DepositCashAccount = LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH,
  nowUtcMs: number = Date.now(),
  legalEntityId?: string,
): Promise<{ posted: boolean; alreadyExists: boolean }> {
  const acc = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(userId));
  if (acc && acc.depositFen >= WEAVER_DEPOSIT_FEN) return { posted: false, alreadyExists: true };
  return postLedgerPair(db, {
    _id: ledgerKeyDepositIn(userId, await nextDepositCycle(db, userId)),
    eventType: "deposit_in",
    bizId: userId,
    legalEntityId,
    payeeId: userId,
    debitAccount: cashAccount,
    creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT,
    creditSubAccountId: userId,
    amountFen: WEAVER_DEPOSIT_FEN,
    memo: `织女 ${userId} 缴付 200 元合作履约保证金（专账负债）`,
    createdAt: nowUtcMs,
  });
}

export async function refundWeaverDeposit(
  db: DbAdapter,
  userId: string,
  cashAccount: DepositCashAccount = LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH,
  nowUtcMs: number = Date.now(),
  deterministicEntryId?: string,
  legalEntityId?: string,
): Promise<{ posted: boolean; alreadyExists: boolean }> {
  return postLedgerPair(db, {
    _id: deterministicEntryId ?? ledgerKeyDepositOut(userId, await nextDepositCycle(db, userId)),
    eventType: "deposit_out",
    bizId: userId,
    legalEntityId,
    payeeId: userId,
    debitAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT,
    debitSubAccountId: userId,
    creditAccount: cashAccount,
    amountFen: WEAVER_DEPOSIT_FEN,
    memo: `织女 ${userId} 无违约退出原路全额退还 200 元合作履约保证金`,
    createdAt: nowUtcMs,
  });
}

export async function reconcileWeaverAccount(db: DbAdapter, userId: string): Promise<WeaverReconciliationResult> {
  const [acc, byPayee, bySub] = await Promise.all([
    db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(userId)),
    db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { payeeId: userId }),
    db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { subAccountIds: userId }),
  ]);
  const deduped = new Map<string, LedgerEntryDoc>([...byPayee, ...bySub].map((e) => [e._id, e]));
  const computedMap = new Map<string, LiabilityDelta>();
  for (const e of deduped.values()) accumulateLiabilityDeltas(computedMap, e.lines, userId);
  return compareAccountSnapshot(acc, computedMap.get(userId));
}

/** Single-pass O(L + W) reconciliation across weavers, with per-weaver recheck to rule out non-tx scan read-skew. */
export async function reconcileAllWeaverAccounts(
  db: DbAdapter,
  weaverIds?: readonly string[],
): Promise<BatchReconciliationSummary> {
  const [allEntries, allAccounts] = await Promise.all([
    db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true),
    db.find<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, () => true),
  ]);
  const computedMap = new Map<string, LiabilityDelta>();
  for (const e of allEntries) accumulateLiabilityDeltas(computedMap, e.lines);

  const accountMap = new Map(allAccounts.map((acc) => [acc.userId, acc]));
  const targetSet = new Set(weaverIds ?? [...allAccounts.map((a) => a.userId), ...computedMap.keys()]);

  const initialMismatches: string[] = [];
  const details: Record<string, WeaverReconciliationResult> = {};
  for (const userId of targetSet) {
    const res = compareAccountSnapshot(accountMap.get(userId), computedMap.get(userId));
    details[userId] = res;
    if (!res.ok) initialMismatches.push(userId);
  }

  const mismatches: string[] = [];
  for (const userId of initialMismatches) {
    const rechecked = await reconcileWeaverAccount(db, userId);
    details[userId] = rechecked;
    if (!rechecked.ok) mismatches.push(userId);
  }
  return { ok: mismatches.length === 0, reconciledWeavers: targetSet.size, mismatches, details };
}
