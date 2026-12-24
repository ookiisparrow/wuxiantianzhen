import crypto from "node:crypto";
import {
  COLLECTIONS, AppError, ERROR_CODES, WEAVER_DEPOSIT_FEN, ZERO_FEN, addFen, asFen, asLedgerEntryId, asNonNegativeFen, asPositiveFen, asUserId, subFen, LEDGER_ACCOUNT_CODES,
  type AcceptEntityId, type Fen, type LedgerEntryDoc, type LedgerLine, type SystemConfigDoc, type WeaverAccountDoc
} from "@wxtz/shared";
import { TX_QUERY_FORBIDDEN_MSG, type DbAdapter, type DbDocInput, type DbReadWrite } from "./db.ts";
import { ledgerKeyAccrue, ledgerKeyAccrueYarn, ledgerKeyDepositIn, ledgerKeyDepositOut, ledgerKeyPrepaidYarnReturn, ledgerKeyShipFee, ledgerKeyYarnOut, weaverAccountId } from "./ids.ts";

const VALID_LEDGER_ACCOUNT_CODES: ReadonlySet<string> = new Set(Object.values(LEDGER_ACCOUNT_CODES));
type DepositCashAccount = typeof LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH | typeof LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH;
interface LiabilityDelta { yarn: number; payable: number; deposit: number; prepaidYarn: number }
export interface PostLedgerEntryOptions { skipAccountDelta?: boolean; allowNegativeYarnFloorFen?: number }
export interface PostLedgerPairParams {
  _id: AcceptEntityId<"LedgerEntryId">; eventType: LedgerEntryDoc["eventType"]; bizId: string; legalEntityId?: string; payeeId?: string;
  settlementBatchId?: string; debitAccount: LedgerLine["accountCode"]; debitSubAccountId?: string;
  creditAccount: LedgerLine["accountCode"]; creditSubAccountId?: string; amountFen: Fen; memo: string;
  createdAt?: number; options?: boolean | PostLedgerEntryOptions;
}
export interface WeaverAccountBalanceTriple { yarnPoolBalanceFen: Fen; payableBalanceFen: Fen; depositFen: Fen; prepaidYarnBalanceFen: Fen }
export interface WeaverReconciliationResult { ok: boolean; snapshot: WeaverAccountBalanceTriple; computed: WeaverAccountBalanceTriple }
export interface BatchReconciliationSummary {
  ok: boolean; reconciledWeavers: number; mismatches: string[]; details: Record<string, WeaverReconciliationResult>;
  mode?: "incremental_checkpoint" | "full_scan"; entriesScanned?: number;
}
interface LedgerReconcileCheckpointValue {
  upToCreatedAt: number; boundaryEntryIds: string[]; balancesByUser: Record<string, LiabilityDelta>; totalEntriesVerified: number; updatedAt: number;
  snapshotDigest?: string;
}
export function computeLedgerCheckpointDigest(cp: Omit<LedgerReconcileCheckpointValue, "updatedAt" | "snapshotDigest">): string {
  const canonical = {
    upToCreatedAt: cp.upToCreatedAt,
    boundaryEntryIds: [...cp.boundaryEntryIds].sort(),
    balancesByUser: Object.entries(cp.balancesByUser)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([uid, d]) => [uid, d.yarn, d.payable, d.deposit, d.prepaidYarn ?? 0]),
    totalEntriesVerified: cp.totalEntriesVerified,
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}
const LEDGER_CHECKPOINT_DOC_ID = "ledgerReconcileCheckpoint";
const mkLine = (accountCode: LedgerLine["accountCode"], debitFen: Fen, creditFen: Fen, subAccountId?: string): LedgerLine =>
  ({ accountCode, ...(subAccountId ? { subAccountId } : {}), debitFen, creditFen });
export function assertBalancedLines(lines: readonly LedgerLine[]): Fen {
  if (lines.length < 2) throw new AppError(ERROR_CODES.LEDGER_UNBALANCED, "Double-entry ledger requires at least 2 lines");
  let totalDebit: Fen = ZERO_FEN, totalCredit: Fen = ZERO_FEN;
  for (const l of lines) {
    if (!VALID_LEDGER_ACCOUNT_CODES.has(l.accountCode)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid ledger accountCode: ${String(l.accountCode)}`);
    const d = asNonNegativeFen(l.debitFen), c = asNonNegativeFen(l.creditFen);
    if (d > 0 && c > 0) throw new AppError(ERROR_CODES.LEDGER_UNBALANCED, `Ledger line for ${l.accountCode} cannot have both debit and credit > 0`);
    if (d === 0 && c === 0) throw new AppError(ERROR_CODES.LEDGER_UNBALANCED, `Ledger line for ${l.accountCode} has both debit and credit === 0`);
    totalDebit = addFen(totalDebit, d); totalCredit = addFen(totalCredit, c);
  }
  if (totalDebit !== totalCredit || totalDebit <= 0) {
    throw new AppError(ERROR_CODES.LEDGER_UNBALANCED, `Ledger unbalanced: debit=${totalDebit} Fen, credit=${totalCredit} Fen`, { totalDebit, totalCredit });
  }
  return asPositiveFen(totalDebit);
}
export async function ensureWeaverAccount(db: DbReadWrite, userId: string, nowUtcMs: number = Date.now()): Promise<WeaverAccountDoc> {
  const id = weaverAccountId(userId), existing = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, id);
  if (existing) return existing;
  const fresh: WeaverAccountDoc = { _id: id, userId: asUserId(userId), yarnPoolBalanceFen: ZERO_FEN, payableBalanceFen: ZERO_FEN, depositFen: ZERO_FEN, prepaidYarnBalanceFen: ZERO_FEN, version: 1, updatedAt: nowUtcMs };
  if ((await db.insert(COLLECTIONS.WEAVER_ACCOUNTS, fresh)).inserted) return fresh;
  const after = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, id);
  if (!after) throw new AppError(ERROR_CODES.CAS_CONFLICT, `Concurrent creation conflict on weaver account ${userId}`);
  return after;
}
function accumulateLiabilityDeltas(map: Map<string, LiabilityDelta>, lines: readonly LedgerLine[], filterSubId?: string): void {
  for (const l of lines) {
    const subId = l.subAccountId;
    if (!subId || (filterSubId && subId !== filterSubId)) continue;
    const net = (l.creditFen as number) - (l.debitFen as number);
    let rec = map.get(subId);
    if (!rec) map.set(subId, (rec = { yarn: 0, payable: 0, deposit: 0, prepaidYarn: 0 }));
    if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL) rec.yarn += net;
    else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE) rec.payable += net;
    else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT) rec.deposit += net;
    else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN) rec.prepaidYarn -= net;
  }
}
function collectSortedAccountDeltas(lines: readonly LedgerLine[]): Array<[string, LiabilityDelta]> {
  const map = new Map<string, LiabilityDelta>();
  accumulateLiabilityDeltas(map, lines);
  return [...map.entries()].filter(([, d]) => d.yarn !== 0 || d.payable !== 0 || d.deposit !== 0 || d.prepaidYarn !== 0).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}
function compareAccountSnapshot(acc: WeaverAccountDoc | null | undefined, agg: LiabilityDelta | undefined): WeaverReconciliationResult {
  const computed: WeaverAccountBalanceTriple = { yarnPoolBalanceFen: asFen(agg?.yarn ?? 0), payableBalanceFen: asFen(agg?.payable ?? 0), depositFen: asFen(agg?.deposit ?? 0), prepaidYarnBalanceFen: asFen(agg?.prepaidYarn ?? 0) };
  const snapshot: WeaverAccountBalanceTriple = { yarnPoolBalanceFen: acc?.yarnPoolBalanceFen ?? ZERO_FEN, payableBalanceFen: acc?.payableBalanceFen ?? ZERO_FEN, depositFen: acc?.depositFen ?? ZERO_FEN, prepaidYarnBalanceFen: acc?.prepaidYarnBalanceFen ?? ZERO_FEN };
  return { ok: snapshot.yarnPoolBalanceFen === computed.yarnPoolBalanceFen && snapshot.payableBalanceFen === computed.payableBalanceFen && snapshot.depositFen === computed.depositFen && snapshot.prepaidYarnBalanceFen === computed.prepaidYarnBalanceFen, snapshot, computed };
}
async function applyWeaverAccountDeltas(tx: DbReadWrite, sortedDeltas: ReadonlyArray<readonly [string, LiabilityDelta]>, nowUtcMs: number, yarnFloorFen = 0): Promise<void> {
  for (const [userId, d] of sortedDeltas) {
    await ensureWeaverAccount(tx, userId, nowUtcMs);
    const res = await tx.atomicUpdate<WeaverAccountDoc>(
      COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(userId),
      (cur) => {
        const nextYarn = (cur.yarnPoolBalanceFen as number) + d.yarn;
        const nextPrepaid = ((cur.prepaidYarnBalanceFen as number | undefined) ?? 0) + d.prepaidYarn;
        return (d.yarn >= 0 ? Number.isSafeInteger(nextYarn) : nextYarn >= yarnFloorFen) &&
          (d.prepaidYarn >= 0 ? Number.isSafeInteger(nextPrepaid) : nextPrepaid >= 0) &&
          (cur.payableBalanceFen as number) + d.payable >= 0 && (cur.depositFen as number) + d.deposit >= 0;
      },
      (cur) => {
        const nextYarn = (cur.yarnPoolBalanceFen as number) + d.yarn;
        const nextPrepaid = ((cur.prepaidYarnBalanceFen as number | undefined) ?? 0) + d.prepaidYarn;
        return {
          ...cur, yarnPoolBalanceFen: d.yarn < 0 && yarnFloorFen >= 0 ? asNonNegativeFen(nextYarn) : asFen(nextYarn),
          payableBalanceFen: asNonNegativeFen((cur.payableBalanceFen as number) + d.payable),
          depositFen: asNonNegativeFen((cur.depositFen as number) + d.deposit),
          prepaidYarnBalanceFen: asNonNegativeFen(nextPrepaid), version: cur.version + 1, updatedAt: nowUtcMs,
        };
      },
    );
    if (!res.updated) {
      const yarnShort = d.yarn < 0 && (!res.doc || (res.doc.yarnPoolBalanceFen as number) + d.yarn < yarnFloorFen);
      throw new AppError(yarnShort ? ERROR_CODES.INSUFFICIENT_YARN_POOL : ERROR_CODES.INSUFFICIENT_ACCOUNT_BALANCE,
        yarnShort ? `Insufficient yarn pool balance for weaver ${userId} (need ${-d.yarn} Fen)` : `Weaver account ${userId} rejected negative balance delta`, { userId, deltas: d });
    }
  }
}
async function runAtomicLedgerTx(
  db: DbReadWrite,
  fn: (tx: DbReadWrite) => Promise<{ posted: boolean; alreadyExists: boolean }>,
): Promise<{ posted: boolean; alreadyExists: boolean }> {
  if (db.isTransaction) return fn(db);
  try { return await db.transaction(fn); }
  catch (err: unknown) {
    if (err instanceof AppError && err.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY) return { posted: false, alreadyExists: true };
    throw err;
  }
}
export async function postLedgerEntry(db: DbReadWrite, entry: DbDocInput<LedgerEntryDoc>, optionsOrSkip: boolean | PostLedgerEntryOptions = false): Promise<{ posted: boolean; alreadyExists: boolean }> {
  assertBalancedLines(entry.lines);
  const skipAccountDelta = typeof optionsOrSkip === "boolean" ? optionsOrSkip : Boolean(optionsOrSkip.skipAccountDelta);
  const yarnFloorFen = typeof optionsOrSkip === "object" && optionsOrSkip.allowNegativeYarnFloorFen !== undefined ? optionsOrSkip.allowNegativeYarnFloorFen : 0;
  if (!Number.isSafeInteger(yarnFloorFen) || yarnFloorFen > 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `allowNegativeYarnFloorFen must be a non-positive safe integer, got: ${yarnFloorFen}`);
  const subs = [...new Set(entry.lines.map((l) => l.subAccountId).filter((s): s is string => Boolean(s)))];
  const brandedId = asLedgerEntryId(entry._id);
  const entryToInsert: LedgerEntryDoc = {
    ...entry,
    _id: brandedId,
    ...(!entry.payeeId && subs.length === 1 ? { payeeId: subs[0] } : {}),
    ...(subs.length > 0 && !entry.subAccountIds ? { subAccountIds: subs } : {}),
  };
  const sortedDeltas = skipAccountDelta ? [] : collectSortedAccountDeltas(entryToInsert.lines);
  if (!db.isTransaction) for (const [userId] of sortedDeltas) await ensureWeaverAccount(db, userId, entryToInsert.createdAt);
  return runAtomicLedgerTx(db, async (tx) => {
    if (await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryToInsert._id)) return { posted: false, alreadyExists: true };
    if (!skipAccountDelta && sortedDeltas.length > 0) await applyWeaverAccountDeltas(tx, sortedDeltas, entryToInsert.createdAt, yarnFloorFen);
    if (!(await tx.insert<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryToInsert)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `Duplicate ledger entry ${entryToInsert._id}`);
    return { posted: true, alreadyExists: false };
  });
}
export function postLedgerPair(db: DbReadWrite, p: PostLedgerPairParams): Promise<{ posted: boolean; alreadyExists: boolean }> {
  const amt = asPositiveFen(p.amountFen);
  return postLedgerEntry(db, {
    _id: p._id, eventType: p.eventType, bizId: p.bizId,
    ...(p.legalEntityId ? { legalEntityId: p.legalEntityId } : {}), ...(p.payeeId ? { payeeId: p.payeeId } : {}),
    ...(p.settlementBatchId ? { settlementBatchId: p.settlementBatchId } : {}),
    lines: [mkLine(p.debitAccount, amt, ZERO_FEN, p.debitSubAccountId), mkLine(p.creditAccount, ZERO_FEN, amt, p.creditSubAccountId)],
    memo: p.memo, createdAt: p.createdAt ?? Date.now(),
  }, p.options);
}
export async function syncShipFeeLedgerTx(
  tx: DbReadWrite,
  p: {
    packageId: string;
    legalEntityId?: string;
    shipFeeLedgerSeq?: number;
    shipFeeLedgerNetFen?: number;
    targetFen: number;
    creditAccount: LedgerLine["accountCode"];
    memoBase: string;
    nowUtcMs: number;
    legacyEntries?: readonly LedgerEntryDoc[];
  },
): Promise<{ nextSeq: number; nextNetFen: Fen; posted: boolean }> {
  const target = Math.max(0, Math.round(p.targetFen));
  let curSeq = typeof p.shipFeeLedgerSeq === "number" && Number.isSafeInteger(p.shipFeeLedgerSeq) && p.shipFeeLedgerSeq >= 0 ? p.shipFeeLedgerSeq : 0;
  let currentNet: number;
  if (typeof p.shipFeeLedgerNetFen === "number" && Number.isSafeInteger(p.shipFeeLedgerNetFen)) {
    currentNet = p.shipFeeLedgerNetFen;
  } else if (p.legacyEntries && p.legacyEntries.length > 0) {
    const waybillEntries = p.legacyEntries.filter(
      (e) => e._id.startsWith("ship_fee:") || e._id.startsWith("ship_fee_adj:"),
    );
    currentNet = waybillEntries.reduce((sum, e) => {
      for (const l of e.lines) {
        if (l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM) {
          sum += (l.debitFen as number) - (l.creditFen as number);
        }
      }
      return sum;
    }, 0);
    if (curSeq === 0) curSeq = waybillEntries.length;
  } else {
    const baseEntry = await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee(p.packageId));
    if (baseEntry) {
      currentNet = baseEntry.lines.reduce(
        (sum, l) => (l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM ? sum + (l.debitFen as number) - (l.creditFen as number) : sum),
        0,
      );
      if (curSeq === 0) curSeq = 1;
    } else {
      currentNet = 0;
    }
  }
  const delta = target - currentNet;
  if (delta === 0) return { nextSeq: curSeq, nextNetFen: asNonNegativeFen(currentNet), posted: false };

  const baseKey = ledgerKeyShipFee(p.packageId);
  const useBaseKey = curSeq === 0 && currentNet === 0 && delta > 0 && !(await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, baseKey));
  let nextSeq = useBaseKey ? 1 : curSeq + 1;
  let entryId = baseKey;
  if (!useBaseKey) {
    const simpleAdjId = asLedgerEntryId(`ship_fee_adj:${p.packageId}:${target}`);
    if (!(await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, simpleAdjId))) {
      entryId = simpleAdjId;
    } else {
      entryId = asLedgerEntryId(`ship_fee_adj:${p.packageId}:seq${nextSeq}:${target}`);
      while (await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryId)) {
        nextSeq++;
        entryId = asLedgerEntryId(`ship_fee_adj:${p.packageId}:seq${nextSeq}:${target}`);
      }
    }
  }
  const res = await postLedgerPair(tx, {
    _id: entryId,
    eventType: "ship_fee",
    bizId: p.packageId,
    legalEntityId: p.legalEntityId,
    debitAccount: delta > 0 ? LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM : p.creditAccount,
    creditAccount: delta > 0 ? p.creditAccount : LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM,
    amountFen: asPositiveFen(Math.abs(delta)),
    memo: useBaseKey ? `${p.memoBase}（${p.packageId}）` : `${p.memoBase}调账（${p.packageId}，调整至 ${target} 分）`,
    createdAt: p.nowUtcMs,
    options: true,
  });
  return { nextSeq, nextNetFen: asNonNegativeFen(target), posted: res.posted };
}
function buildYarnAccrualLines(weaverId: string, yarnAccrualFen: Fen, prepaidBalanceFen: Fen): LedgerLine[] {
  if (yarnAccrualFen <= 0) return [];
  const usedFen = Math.min(yarnAccrualFen as number, prepaidBalanceFen as number);
  const netYarnFen = (yarnAccrualFen as number) - usedFen;
  return [
    mkLine(LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, yarnAccrualFen, ZERO_FEN),
    ...(usedFen > 0 ? [mkLine(LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, ZERO_FEN, asPositiveFen(usedFen), weaverId)] : []),
    ...(netYarnFen > 0 ? [mkLine(LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, ZERO_FEN, asPositiveFen(netYarnFen), weaverId)] : []),
  ];
}
async function readPrepaidBalanceTx(tx: DbReadWrite, weaverId: string, isReadyStockReuse?: boolean): Promise<Fen> {
  if (!isReadyStockReuse) return ZERO_FEN;
  const acc = await tx.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaverId));
  return asNonNegativeFen(acc?.prepaidYarnBalanceFen ?? ZERO_FEN);
}
export async function recordPrepaidYarnReturnTx(tx: DbReadWrite, params: {
  sourcePackageId: string; targetPackageId: string; weaverId: string; legalEntityId?: string; restockYarnCapFen: Fen; nowUtcMs: number;
}): Promise<{ posted: boolean; alreadyExists: boolean; amountFen: Fen }> {
  const capFen = asNonNegativeFen(params.restockYarnCapFen);
  if (capFen <= 0) return { posted: false, alreadyExists: false, amountFen: ZERO_FEN };
  const entryId = ledgerKeyPrepaidYarnReturn(params.targetPackageId);
  if (await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryId)) return { posted: false, alreadyExists: true, amountFen: ZERO_FEN };
  const priorYarnEntry = await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyAccrueYarn(params.sourcePackageId));
  const priorShipYarnFen = (priorYarnEntry?.lines ?? []).reduce(
    (sum, line) => (line.subAccountId === params.weaverId && (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL || line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN)
      ? sum + (line.creditFen as number) - (line.debitFen as number) : sum),
    0,
  );
  const returnFen = Math.min(Math.max(0, priorShipYarnFen), capFen as number);
  if (returnFen <= 0) return { posted: false, alreadyExists: false, amountFen: ZERO_FEN };
  const amt = asPositiveFen(returnFen);
  const res = await postLedgerPair(tx, {
    _id: entryId, eventType: "yarn_prepaid_return", bizId: params.targetPackageId, legalEntityId: params.legalEntityId, payeeId: params.weaverId,
    debitAccount: LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, debitSubAccountId: params.weaverId, creditAccount: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
    amountFen: amt, memo: `在途拦截退回织女现货 ${params.targetPackageId} 结转预付毛线抵扣权`, createdAt: params.nowUtcMs,
  });
  return { ...res, amountFen: amt };
}
export async function accrueYarnOnShippedTx(tx: DbReadWrite, params: {
  packageId: string; weaverId: string; legalEntityId?: string; yarnPoolAccrualFen: Fen; isReadyStockReuse?: boolean; nowUtcMs?: number;
}): Promise<{ posted: boolean; alreadyExists: boolean }> {
  const now = params.nowUtcMs ?? Date.now(), rawYarnAccrual = asNonNegativeFen(params.yarnPoolAccrualFen);
  if (rawYarnAccrual <= 0) return { posted: false, alreadyExists: false };
  const entryId = ledgerKeyAccrueYarn(params.packageId);
  if (!tx.isTransaction) await ensureWeaverAccount(tx, params.weaverId, now);
  return runAtomicLedgerTx(tx, async (innerTx) => {
    if (await innerTx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryId)) return { posted: false, alreadyExists: true };
    const lines = buildYarnAccrualLines(params.weaverId, rawYarnAccrual, await readPrepaidBalanceTx(innerTx, params.weaverId, params.isReadyStockReuse));
    return postLedgerEntry(innerTx, {
      _id: entryId, eventType: "yarn_accrue_ship", bizId: params.packageId,
      ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}), payeeId: params.weaverId, lines,
      memo: `订单包 ${params.packageId} 发货即刻计提独立线材池额度`, createdAt: now,
    });
  });
}
export async function accrueSettledPackage(db: DbReadWrite, params: {
  packageId: string; weaverId: string; legalEntityId?: string; craftFeeFen: Fen; weaverShipShareFen?: Fen;
  yarnPoolAccrualFen: Fen; selfShipReimbFen?: Fen; isReadyStockReuse?: boolean; nowUtcMs?: number;
}): Promise<{ posted: boolean; alreadyExists: boolean }> {
  const now = params.nowUtcMs ?? Date.now();
  const craftFee = asPositiveFen(params.craftFeeFen), rawYarnAccrual = asNonNegativeFen(params.yarnPoolAccrualFen), selfShipReimb = asNonNegativeFen(params.selfShipReimbFen ?? ZERO_FEN);
  const entryId = ledgerKeyAccrue(params.packageId);
  if (!db.isTransaction) await ensureWeaverAccount(db, params.weaverId, now);
  return runAtomicLedgerTx(db, async (tx) => {
    if (await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryId)) return { posted: false, alreadyExists: true };
    const yarnAlreadyAccrued = rawYarnAccrual > 0 && Boolean(await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyAccrueYarn(params.packageId)));
    const yarnLines = !yarnAlreadyAccrued && rawYarnAccrual > 0 ? buildYarnAccrualLines(params.weaverId, rawYarnAccrual, await readPrepaidBalanceTx(tx, params.weaverId, params.isReadyStockReuse)) : [];
    const lines: LedgerLine[] = [
      mkLine(LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, craftFee, ZERO_FEN),
      ...(selfShipReimb > 0 ? [mkLine(LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM, selfShipReimb, ZERO_FEN)] : []),
      mkLine(LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, ZERO_FEN, addFen(craftFee, selfShipReimb), params.weaverId),
      ...yarnLines,
    ];
    return postLedgerEntry(tx, {
      _id: entryId, eventType: "pkg_accrue", bizId: params.packageId,
      ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}), payeeId: params.weaverId, lines,
      memo: yarnLines.length === 0
        ? `订单包 ${params.packageId} 满7天全额计提净到手纯工价（线材池已于发货时计提或已由回库预付抵扣）`
        : `订单包 ${params.packageId} 满7天全额计提净到手纯工价与独立线材池额度`,
      createdAt: now,
    });
  });
}
export async function debitYarnPoolAtomic(db: DbReadWrite, params: {
  claimId: string; weaverId: string; legalEntityId?: string; totalQty: number; hasMaterialPack: boolean;
  materialsCostFen: Fen; shippingFeeFen: Fen; poolDebitFen?: Fen; attemptNo?: number; minQty?: number; nowUtcMs?: number;
}): Promise<{ posted: boolean; alreadyExists: boolean }> {
  if (!Number.isSafeInteger(params.totalQty) || params.totalQty <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid yarn claim totalQty: ${params.totalQty}`);
  const minQty = params.minQty ?? 3;
  if (!params.hasMaterialPack && params.totalQty < minQty) throw new AppError(ERROR_CODES.YARN_CLAIM_MIN_QTY, `Yarn claim requires at least ${minQty} skeins or a material pack (got ${params.totalQty})`);
  const supplierCost = addFen(asPositiveFen(params.materialsCostFen), asNonNegativeFen(params.shippingFeeFen));
  const poolDebit = params.poolDebitFen !== undefined ? asPositiveFen(params.poolDebitFen) : supplierCost;
  const baseKey = ledgerKeyYarnOut(params.claimId);
  const lines: LedgerLine[] = [
    mkLine(LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, poolDebit, ZERO_FEN, params.weaverId),
    mkLine(LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE, ZERO_FEN, supplierCost),
    ...(poolDebit !== supplierCost ? [mkLine(LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, poolDebit < supplierCost ? subFen(supplierCost, poolDebit) : ZERO_FEN, poolDebit > supplierCost ? subFen(poolDebit, supplierCost) : ZERO_FEN)] : []),
  ];
  return postLedgerEntry(db, {
    _id: params.attemptNo && params.attemptNo > 1 ? asLedgerEntryId(`${baseKey}:v${params.attemptNo}`) : baseKey,
    eventType: "yarn_out", bizId: params.claimId, ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
    payeeId: params.weaverId, lines, memo: `线材申领 ${params.claimId} 扣减个人线材池并按实价记应付供应商`, createdAt: params.nowUtcMs ?? Date.now(),
  });
}
const nextDepositCycle = async (db: DbAdapter, userId: string): Promise<number> =>
  (await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { bizId: userId, eventType: "deposit_out" }, (e) => e.payeeId === userId)).length + 1;
export async function recordWeaverDeposit(db: DbAdapter, userId: string, cashAccount: DepositCashAccount = LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, nowUtcMs: number = Date.now(), legalEntityId?: string) {
  const acc = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(userId));
  if (acc && acc.depositFen >= WEAVER_DEPOSIT_FEN) return { posted: false, alreadyExists: true };
  return postLedgerPair(db, {
    _id: ledgerKeyDepositIn(userId, await nextDepositCycle(db, userId)), eventType: "deposit_in", bizId: userId, legalEntityId, payeeId: userId,
    debitAccount: cashAccount, creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT, creditSubAccountId: userId,
    amountFen: WEAVER_DEPOSIT_FEN, memo: `织女 ${userId} 缴付 200 元合作履约保证金（专账负债）`, createdAt: nowUtcMs,
  });
}
export async function refundWeaverDeposit(db: DbReadWrite, userId: string, cashAccount: DepositCashAccount = LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, nowUtcMs: number = Date.now(), deterministicEntryId?: string, legalEntityId?: string) {
  let entryId = deterministicEntryId;
  if (!entryId) {
    if (!("findWhere" in db)) throw new AppError(ERROR_CODES.FORBIDDEN, TX_QUERY_FORBIDDEN_MSG);
    entryId = ledgerKeyDepositOut(userId, await nextDepositCycle(db as DbAdapter, userId));
  }
  return postLedgerPair(db, {
    _id: asLedgerEntryId(entryId), eventType: "deposit_out", bizId: userId, legalEntityId, payeeId: userId,
    debitAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT, debitSubAccountId: userId, creditAccount: cashAccount,
    amountFen: WEAVER_DEPOSIT_FEN, memo: `织女 ${userId} 无违约退出原路全额退还 200 元合作履约保证金`, createdAt: nowUtcMs,
  });
}
export async function reconcileWeaverAccount(db: DbAdapter, userId: string): Promise<WeaverReconciliationResult> {
  const [acc, byPayee, bySub] = await Promise.all([
    db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(userId)),
    db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { payeeId: userId }),
    db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { subAccountIds: userId }),
  ]);
  const computedMap = new Map<string, LiabilityDelta>();
  for (const e of new Map<string, LedgerEntryDoc>([...byPayee, ...bySub].map((x) => [x._id, x])).values()) accumulateLiabilityDeltas(computedMap, e.lines, userId);
  return compareAccountSnapshot(acc, computedMap.get(userId));
}
function parseLedgerCheckpoint(doc: SystemConfigDoc | null | undefined): LedgerReconcileCheckpointValue | null {
  const v = doc?.value;
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const raw = v as Record<string, unknown>;
  if (typeof raw.upToCreatedAt !== "number" || !Number.isFinite(raw.upToCreatedAt) || !Array.isArray(raw.boundaryEntryIds) || !raw.balancesByUser || typeof raw.balancesByUser !== "object" || Array.isArray(raw.balancesByUser)) return null;
  const parsed: LedgerReconcileCheckpointValue = {
    upToCreatedAt: raw.upToCreatedAt, boundaryEntryIds: raw.boundaryEntryIds.filter((s): s is string => typeof s === "string"),
    balancesByUser: raw.balancesByUser as Record<string, LiabilityDelta>,
    totalEntriesVerified: typeof raw.totalEntriesVerified === "number" ? raw.totalEntriesVerified : 0,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
    ...(typeof raw.snapshotDigest === "string" && raw.snapshotDigest ? { snapshotDigest: raw.snapshotDigest } : {}),
  };
  if (parsed.snapshotDigest !== undefined) {
    const expected = computeLedgerCheckpointDigest(parsed);
    if (parsed.snapshotDigest !== expected) return null;
  }
  return parsed;
}
export async function reconcileAllWeaverAccounts(db: DbAdapter, weaverIds?: readonly string[], opts?: { incremental?: boolean; nowUtcMs?: number; forceFullScan?: boolean }): Promise<BatchReconciliationSummary> {
  const isFullBatch = !weaverIds, useIncremental = isFullBatch && opts?.incremental === true && opts?.forceFullScan !== true, now = opts?.nowUtcMs ?? Date.now();
  const checkpoint = useIncremental ? parseLedgerCheckpoint(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, LEDGER_CHECKPOINT_DOC_ID)) : null;
  const [entriesToScan, allAccounts] = await Promise.all([
    checkpoint ? db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { createdAt: { $gte: checkpoint.upToCreatedAt } }) : db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true),
    db.find<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, () => true),
  ]);
  const computedMap = new Map<string, LiabilityDelta>();
  if (checkpoint) for (const [uid, bal] of Object.entries(checkpoint.balancesByUser)) computedMap.set(uid, { yarn: bal.yarn, payable: bal.payable, deposit: bal.deposit, prepaidYarn: bal.prepaidYarn ?? 0 });
  const seenBoundary = new Set<string>(checkpoint?.boundaryEntryIds ?? []);
  let maxCreatedAt = checkpoint?.upToCreatedAt ?? 0, newEntriesApplied = 0;
  for (const e of entriesToScan) {
    if (checkpoint && e.createdAt === checkpoint.upToCreatedAt && seenBoundary.has(e._id)) continue;
    accumulateLiabilityDeltas(computedMap, e.lines);
    newEntriesApplied++;
    if (e.createdAt > maxCreatedAt) maxCreatedAt = e.createdAt;
  }
  const accountMap = new Map<string, WeaverAccountDoc>(allAccounts.map((a) => [a.userId, a]));
  const targetSet = new Set(weaverIds ?? [...allAccounts.map((a) => a.userId), ...computedMap.keys()]);
  const initialMismatches: string[] = [], details: Record<string, WeaverReconciliationResult> = {};
  for (const uid of targetSet) {
    const res = compareAccountSnapshot(accountMap.get(uid), computedMap.get(uid));
    details[uid] = res;
    if (!res.ok) initialMismatches.push(uid);
  }
  const mismatches: string[] = [];
  let selfHealedCount = 0;
  for (const uid of initialMismatches) {
    const rechecked = await reconcileWeaverAccount(db, uid);
    details[uid] = rechecked;
    if (rechecked.ok) {
      computedMap.set(uid, { yarn: rechecked.computed.yarnPoolBalanceFen as number, payable: rechecked.computed.payableBalanceFen as number, deposit: rechecked.computed.depositFen as number, prepaidYarn: rechecked.computed.prepaidYarnBalanceFen as number });
      selfHealedCount++;
    } else mismatches.push(uid);
  }
  if (isFullBatch && opts?.incremental === true && mismatches.length === 0 && (newEntriesApplied > 0 || selfHealedCount > 0 || !checkpoint)) {
    const boundaryIds = [...new Set([...entriesToScan.filter((e) => e.createdAt === maxCreatedAt).map((e) => e._id), ...(checkpoint && maxCreatedAt === checkpoint.upToCreatedAt ? checkpoint.boundaryEntryIds : [])])];
    const overflow = boundaryIds.length > 500;
    if (!(overflow && checkpoint && maxCreatedAt === checkpoint.upToCreatedAt)) {
      const cpMap = overflow ? new Map([...computedMap.entries()].map(([k, v]) => [k, { ...v }])) : computedMap;
      let excluded = 0;
      if (overflow) {
        const neg = new Map<string, LiabilityDelta>();
        for (const e of entriesToScan) {
          if (e.createdAt !== maxCreatedAt || (checkpoint && e.createdAt === checkpoint.upToCreatedAt && seenBoundary.has(e._id))) continue;
          accumulateLiabilityDeltas(neg, e.lines); excluded++;
        }
        for (const [uid, d] of neg) { const c = cpMap.get(uid); if (c) { c.yarn -= d.yarn; c.payable -= d.payable; c.deposit -= d.deposit; c.prepaidYarn -= d.prepaidYarn; } }
      }
      const nextCpCore = {
        upToCreatedAt: maxCreatedAt, boundaryEntryIds: overflow ? [] : boundaryIds,
        balancesByUser: Object.fromEntries([...cpMap.entries()].filter(([, d]) => d.yarn !== 0 || d.payable !== 0 || d.deposit !== 0 || d.prepaidYarn !== 0)),
        totalEntriesVerified: Math.max(0, (checkpoint?.totalEntriesVerified ?? 0) + newEntriesApplied - excluded),
      };
      const nextCp: LedgerReconcileCheckpointValue = {
        ...nextCpCore,
        updatedAt: now,
        snapshotDigest: computeLedgerCheckpointDigest(nextCpCore),
      };
      await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: LEDGER_CHECKPOINT_DOC_ID, value: { ...nextCp }, updatedBy: "system_reconcile", updatedAt: now });
    }
  }
  return { ok: mismatches.length === 0, reconciledWeavers: targetSet.size, mismatches, details, mode: checkpoint ? "incremental_checkpoint" : "full_scan", entriesScanned: entriesToScan.length };
}