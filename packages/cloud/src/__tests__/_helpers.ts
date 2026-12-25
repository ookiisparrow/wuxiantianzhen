import assert from "node:assert/strict";
import crypto from "node:crypto";
import { COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, ORDER_STATUS_SPEC, PAYMENT_STATUS_SPEC, RECRUIT_FUNNEL_SPEC, SETTLEMENT_BATCH_STATUS_SPEC, ZERO_FEN, AppError, asAddressId, asBagStickerBatchId, asBagStickerId, asDispatchOfferId, asFen, asLedgerEntryId, asOrderId, asPackageId, asPatternId, asPaymentId, asPhotoReviewId, asProductId, asRecruitFunnelId, asRefundId, asSettlementBatchId, asShipmentId, asSkuCode, asTicketId, asUserId, asWeaverStockId, asYarnClaimId, asYarnCode, canTransition, type AddressDoc, type AddressId, type BagStickerDoc, type CollectionName, type DispatchOfferDoc, type EntityId, type LedgerEntryDoc, type LedgerLine, type OrderDoc, type OrderPackageDoc, type PackageItemSnapshot, type PatternDoc, type PaymentDoc, type PhotoReviewDoc, type ProductDoc, type RecruitFunnelDoc, type RefundDoc, type SettlementBatchDoc, type ShipmentDoc, type StateSpec, type StyleDoc, type TicketDoc, type UserDoc, type UserId, type WeaverAccountDoc, type WeaverStockDoc, type YarnCatalogDoc, type YarnClaimDoc } from "@wxtz/shared";
import { APPEND_ONLY_COLLECTIONS, InMemoryDb, SPEC_BY_COLLECTION, STATE_MACHINE_COLLECTIONS, advanceFunnelStageTx, atomicPatchStateDoc, atomicSpecValidatedTransition, bagStickerId, createMockExternalPorts, dispatchCloudAction, matchesDbFilter, paymentId, recruitFunnelId, reversePackageInTx, shipmentId, signAdminJwt, transitionOrderStatus, transitionPaymentStatus, transitionSettlementBatchStatus, weaverStockId, type ApiResponse, type BaseDoc, type CloudBaseSdkLike, type CloudRequestContext, type CollectionDocMap, type DbAdapter, type DbDocInput, type DbFilter, type DouyinOrderCsvRow, type DouyinRefundCsvRow, type PuttableCollectionName, type StateMachineCollectionName, type StatusCollectionDocMap, type StatusCollectionName, type TcbCloudDatabase, type WritableCollectionName, type WxCloudDatabase } from "../index.ts";

export const TEST_SECRET = "wxtz-test-admin-jwt-secret-key-2026", TEST_BANK_KEY = "wxtz-test-bank-aes256-key-2026-min32", T0 = Date.UTC(2026, 10, 25, 2, 0, 0);
export type ExtraCtx = number | Partial<CloudRequestContext>;
const toExtra = (x?: ExtraCtx): Partial<CloudRequestContext> => (typeof x === "number" ? { nowUtcMs: x } : (x ?? {}));
export type LooseIds<T> = {
  [K in keyof T]: [Exclude<T[K], undefined>] extends [EntityId<string>]
    ? string | (undefined extends T[K] ? undefined : never)
    : [Exclude<T[K], undefined>] extends [readonly EntityId<string>[]]
      ? readonly string[] | (undefined extends T[K] ? undefined : never)
      : T[K];
};
function findStatusPath(spec: StateSpec<string>, from: string, to: string): string[] | null {
  if (from === to) return [];
  const visited = new Set<string>([from]);
  const queue: string[][] = [[from]];
  while (queue.length > 0) {
    const curPath = queue.shift()!;
    const last = curPath[curPath.length - 1]!;
    const nexts = spec[last];
    if (!Array.isArray(nexts)) continue;
    for (const nxt of nexts) {
      if (visited.has(nxt)) continue;
      const candidate = [...curPath, nxt];
      if (nxt === to) return candidate.slice(1);
      visited.add(nxt);
      queue.push(candidate);
    }
  }
  return null;
}
function stripStatusFields(doc: object, prev?: object): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...doc };
  if (prev) {
    for (const key of Object.keys(prev)) {
      if (!(key in copy)) copy[key] = undefined;
    }
  }
  delete copy._id;
  delete copy.status;
  delete copy.stage;
  return copy;
}
type StateUpdateResult<D> = Promise<{ updated: boolean; doc: D | null }>;
async function runStatusTransition<D extends StatusCollectionDocMap[StatusCollectionName]>(
  spec: StateSpec<string>,
  current: D,
  target: D,
  patchSame: (fields: Record<string, unknown>) => StateUpdateResult<D>,
  moveTo: (mutate: (cur: D) => D) => StateUpdateResult<D>,
): StateUpdateResult<D> {
  if (target.status === current.status) return patchSame(stripStatusFields(target));
  if (canTransition(spec, current.status, target.status)) return moveTo(() => target);
  const path = findStatusPath(spec, current.status, target.status);
  if (!path) throw new Error(`No test transition path for ${current._id}: ${current.status} -> ${target.status}`);
  let last: { updated: boolean; doc: D | null } = { updated: false, doc: current };
  for (let i = 0; i < path.length; i++) {
    const nextSt = path[i]!;
    const isLast = i === path.length - 1;
    last = await moveTo((cur) => (isLast ? target : { ...cur, status: nextSt, version: cur.version + 1 }));
  }
  return last;
}
async function applyStateDocUpdateForTest(
  db: DbAdapter,
  col: StateMachineCollectionName,
  id: string,
  computeNext: (cur: CollectionDocMap[StateMachineCollectionName]) => object,
): StateUpdateResult<CollectionDocMap[StateMachineCollectionName]> {
  switch (col) {
    case COLLECTIONS.ORDERS: {
      const oid = asOrderId(id);
      const current = await db.get<OrderDoc>(COLLECTIONS.ORDERS, oid);
      if (!current) return { updated: false, doc: null };
      const target = computeNext(structuredClone(current)) as OrderDoc;
      if (target.status === current.status) {
        return atomicPatchStateDoc(db, COLLECTIONS.ORDERS, oid, () => true, () => stripStatusFields(target) as Partial<Omit<OrderDoc, "_id" | "status" | "stage">>);
      }
      const path = findStatusPath(ORDER_STATUS_SPEC as StateSpec<string>, current.status, target.status);
      if (!path) throw new Error(`No test transition path for orders ${id}: ${current.status} -> ${target.status}`);
      let last: { updated: boolean; doc: OrderDoc | null } = { updated: false, doc: current };
      for (let i = 0; i < path.length; i++) {
        const nextSt = path[i]! as OrderDoc["status"];
        const isLast = i === path.length - 1;
        last = await transitionOrderStatus(db, oid, nextSt, () => true, isLast ? () => stripStatusFields(target) as Partial<Omit<OrderDoc, "_id" | "status">> : undefined, target.updatedAt ?? T0);
      }
      return last;
    }
    case COLLECTIONS.PAYMENTS: {
      const pid = asPaymentId(id);
      const current = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, pid);
      if (!current) return { updated: false, doc: null };
      const target = computeNext(structuredClone(current)) as PaymentDoc;
      if (target.status === current.status) {
        return atomicPatchStateDoc(db, COLLECTIONS.PAYMENTS, pid, () => true, () => stripStatusFields(target) as Partial<Omit<PaymentDoc, "_id" | "status" | "stage">>);
      }
      const path = findStatusPath(PAYMENT_STATUS_SPEC as StateSpec<string>, current.status, target.status);
      if (!path) throw new Error(`No test transition path for payments ${id}: ${current.status} -> ${target.status}`);
      let last: { updated: boolean; doc: PaymentDoc | null } = { updated: false, doc: current };
      for (let i = 0; i < path.length; i++) {
        const nextSt = path[i]! as PaymentDoc["status"];
        const isLast = i === path.length - 1;
        last = await transitionPaymentStatus(db, pid, nextSt, () => true, isLast ? () => stripStatusFields(target) as Partial<Omit<PaymentDoc, "_id" | "status">> : undefined);
      }
      return last;
    }
    case COLLECTIONS.RECRUIT_FUNNEL: {
      const fid = asRecruitFunnelId(id);
      const fCur = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fid);
      if (!fCur) return { updated: false, doc: null };
      const fTarget = computeNext(structuredClone(fCur)) as RecruitFunnelDoc;
      const path = fCur.stage === fTarget.stage ? [fTarget.stage] : findStatusPath(RECRUIT_FUNNEL_SPEC as StateSpec<string>, fCur.stage, fTarget.stage);
      if (!path) throw new Error(`No test transition path for recruitFunnel ${id}: ${fCur.stage} -> ${fTarget.stage}`);
      let cur = fCur;
      for (let i = 0; i < path.length; i++) {
        const nextSt = path[i]! as RecruitFunnelDoc["stage"];
        const isLast = i === path.length - 1;
        const res = await advanceFunnelStageTx(db, cur, nextSt, fTarget.updatedAt ?? T0, isLast ? () => stripStatusFields(fTarget) as Partial<Omit<RecruitFunnelDoc, "_id" | "stage" | "version">> : undefined);
        if (res.funnel) cur = res.funnel;
      }
      return { updated: true, doc: cur };
    }
    case COLLECTIONS.ORDER_PACKAGES: {
      const bid = asPackageId(id);
      const current = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, bid);
      if (!current) return { updated: false, doc: null };
      const target = computeNext(structuredClone(current)) as OrderPackageDoc;
      if (target.status !== current.status && (target.status === "cancelled_full" || target.status === "cancelled_made")) {
        const res = await db.transaction((tx) => reversePackageInTx(tx, current, {
          toStatus: target.status as "cancelled_full" | "cancelled_made",
          patch: stripStatusFields(target) as Partial<Omit<OrderPackageDoc, "_id" | "status" | "version">>,
          nowUtcMs: target.updatedAt ?? T0,
        }));
        return { updated: res.moved, doc: res.doc };
      }
      return runStatusTransition(SPEC_BY_COLLECTION.orderPackages as StateSpec<string>, current, target,
        (f) => atomicPatchStateDoc(db, COLLECTIONS.ORDER_PACKAGES, bid, () => true, () => f as Partial<Omit<OrderPackageDoc, "_id" | "status" | "stage">>),
        (m) => atomicSpecValidatedTransition(db, COLLECTIONS.ORDER_PACKAGES, bid, () => true, m));
    }
    case COLLECTIONS.DISPATCH_OFFERS: {
      const bid = asDispatchOfferId(id);
      const current = await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, bid);
      if (!current) return { updated: false, doc: null };
      const target = computeNext(structuredClone(current)) as DispatchOfferDoc;
      return runStatusTransition(SPEC_BY_COLLECTION.dispatchOffers as StateSpec<string>, current, target,
        (f) => atomicPatchStateDoc(db, COLLECTIONS.DISPATCH_OFFERS, bid, () => true, () => f as Partial<Omit<DispatchOfferDoc, "_id" | "status" | "stage">>),
        (m) => atomicSpecValidatedTransition(db, COLLECTIONS.DISPATCH_OFFERS, bid, () => true, m));
    }
    case COLLECTIONS.PHOTO_REVIEWS: {
      const bid = asPhotoReviewId(id);
      const current = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, bid);
      if (!current) return { updated: false, doc: null };
      const target = computeNext(structuredClone(current)) as PhotoReviewDoc;
      return runStatusTransition(SPEC_BY_COLLECTION.photoReviews as StateSpec<string>, current, target,
        (f) => atomicPatchStateDoc(db, COLLECTIONS.PHOTO_REVIEWS, bid, () => true, () => f as Partial<Omit<PhotoReviewDoc, "_id" | "status" | "stage">>),
        (m) => atomicSpecValidatedTransition(db, COLLECTIONS.PHOTO_REVIEWS, bid, () => true, m));
    }
    case COLLECTIONS.SHIPMENTS: {
      const bid = asShipmentId(id);
      const current = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, bid);
      if (!current) return { updated: false, doc: null };
      const target = computeNext(structuredClone(current)) as ShipmentDoc;
      return runStatusTransition(SPEC_BY_COLLECTION.shipments as StateSpec<string>, current, target,
        (f) => atomicPatchStateDoc(db, COLLECTIONS.SHIPMENTS, bid, () => true, () => f as Partial<Omit<ShipmentDoc, "_id" | "status" | "stage">>),
        (m) => atomicSpecValidatedTransition(db, COLLECTIONS.SHIPMENTS, bid, () => true, m));
    }
    case COLLECTIONS.REFUNDS: {
      const bid = asRefundId(id);
      const current = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, bid);
      if (!current) return { updated: false, doc: null };
      const target = computeNext(structuredClone(current)) as RefundDoc;
      return runStatusTransition(SPEC_BY_COLLECTION.refunds as StateSpec<string>, current, target,
        (f) => atomicPatchStateDoc(db, COLLECTIONS.REFUNDS, bid, () => true, () => f as Partial<Omit<RefundDoc, "_id" | "status" | "stage">>),
        (m) => atomicSpecValidatedTransition(db, COLLECTIONS.REFUNDS, bid, () => true, m));
    }
    case COLLECTIONS.TICKETS: {
      const bid = asTicketId(id);
      const current = await db.get<TicketDoc>(COLLECTIONS.TICKETS, bid);
      if (!current) return { updated: false, doc: null };
      const target = computeNext(structuredClone(current)) as TicketDoc;
      return runStatusTransition(SPEC_BY_COLLECTION.tickets as StateSpec<string>, current, target,
        (f) => atomicPatchStateDoc(db, COLLECTIONS.TICKETS, bid, () => true, () => f as Partial<Omit<TicketDoc, "_id" | "status" | "stage">>),
        (m) => atomicSpecValidatedTransition(db, COLLECTIONS.TICKETS, bid, () => true, m));
    }
    case COLLECTIONS.YARN_CLAIMS: {
      const bid = asYarnClaimId(id);
      const current = await db.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, bid);
      if (!current) return { updated: false, doc: null };
      const target = computeNext(structuredClone(current)) as YarnClaimDoc;
      return runStatusTransition(SPEC_BY_COLLECTION.yarnClaims as StateSpec<string>, current, target,
        (f) => atomicPatchStateDoc(db, COLLECTIONS.YARN_CLAIMS, bid, () => true, () => f as Partial<Omit<YarnClaimDoc, "_id" | "status" | "stage">>),
        (m) => atomicSpecValidatedTransition(db, COLLECTIONS.YARN_CLAIMS, bid, () => true, m));
    }
    case COLLECTIONS.BAG_STICKERS: {
      const bid = asBagStickerId(id);
      const current = await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bid);
      if (!current) return { updated: false, doc: null };
      const target = computeNext(structuredClone(current)) as BagStickerDoc;
      return runStatusTransition(SPEC_BY_COLLECTION.bagStickers as StateSpec<string>, current, target,
        (f) => atomicPatchStateDoc(db, COLLECTIONS.BAG_STICKERS, bid, () => true, () => f as Partial<Omit<BagStickerDoc, "_id" | "status" | "stage">>),
        (m) => atomicSpecValidatedTransition(db, COLLECTIONS.BAG_STICKERS, bid, () => true, m));
    }
    case COLLECTIONS.SETTLEMENT_BATCHES: {
      const bid = asSettlementBatchId(id);
      const current = await db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, bid);
      if (!current) return { updated: false, doc: null };
      const target = computeNext(structuredClone(current)) as SettlementBatchDoc;
      if (target.status === current.status) {
        return atomicPatchStateDoc(db, COLLECTIONS.SETTLEMENT_BATCHES, bid, () => true, () => stripStatusFields(target, current) as Partial<Omit<SettlementBatchDoc, "_id" | "status" | "stage">>);
      }
      const path = findStatusPath(SETTLEMENT_BATCH_STATUS_SPEC as StateSpec<string>, current.status, target.status);
      if (!path) throw new Error(`No test transition path for settlementBatches ${id}: ${current.status} -> ${target.status}`);
      let last: { updated: boolean; doc: SettlementBatchDoc | null } = { updated: false, doc: current };
      for (let i = 0; i < path.length; i++) {
        const nextSt = path[i]! as SettlementBatchDoc["status"];
        const isLast = i === path.length - 1;
        last = await db.transaction((tx) =>
          transitionSettlementBatchStatus(tx, bid, nextSt, () => true, isLast ? () => stripStatusFields(target, current) as Partial<Omit<SettlementBatchDoc, "_id" | "status">> : undefined),
        );
      }
      return last;
    }
  }
}
export const patchDoc = <T extends BaseDoc = never, C extends WritableCollectionName = WritableCollectionName>(
  db: DbAdapter,
  col: C,
  id: string,
  patch: Partial<LooseIds<[T] extends [never] ? CollectionDocMap[C] : T>> | ((cur: [T] extends [never] ? CollectionDocMap[C] : T) => [T] extends [never] ? CollectionDocMap[C] | LooseIds<CollectionDocMap[C]> : T | LooseIds<T>),
) =>
  STATE_MACHINE_COLLECTIONS.has(col)
    ? applyStateDocUpdateForTest(db, col as StateMachineCollectionName, id, (cur) => (typeof patch === "function" ? patch(cur as any) : ({ ...cur, ...patch })) as any)
    : db.atomicUpdate<never, PuttableCollectionName>(col as PuttableCollectionName, id as never, () => true, (cur) => (typeof patch === "function" ? patch(cur as any) : ({ ...cur, ...patch })) as any);
export const seedDoc = async <C extends WritableCollectionName>(
  db: DbAdapter,
  col: C,
  doc: LooseIds<CollectionDocMap[C]>,
): Promise<void> => {
  const runSeed = async () => {
    const enforceParents = !(db instanceof InMemoryDb && !db.isEnforcingWorldInvariants());
    if (enforceParents && col === COLLECTIONS.ORDER_PACKAGES) {
      const pkg = doc as unknown as OrderPackageDoc;
      const ordStatus = pkg.status === "cancelled_full" || pkg.status === "cancelled_made" || pkg.status === "returned" || pkg.status === "quality_refunded" ? "refunded" : "paid";
      const ids = pkg.orderIds ?? [];
      for (let i = 0; i < ids.length; i++) {
        const oid = ids[i]!;
        if (!(await db.get(COLLECTIONS.ORDERS, oid))) {
          const extId = pkg.externalOrderIds?.[i];
          await db.insert(COLLECTIONS.ORDERS, mkOrder(oid, {
            channel: pkg.channel,
            totalPaidFen: asFen(5800),
            status: ordStatus,
            createdAt: T0 - 400 * DAY_MS,
            updatedAt: T0 - 400 * DAY_MS,
            ...(pkg.buyerUserId ? { buyerUserId: pkg.buyerUserId } : {}),
            ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
            ...(extId ? { externalOrderId: extId } : {}),
          }));
        }
      }
    } else if (enforceParents && col === COLLECTIONS.EXTERNAL_ORDER_INDEX) {
      const idx = doc as unknown as { orderId: string; packageId: string; externalOrderId?: string };
      if (!(await db.get(COLLECTIONS.ORDERS, asOrderId(idx.orderId)))) {
        await db.insert(COLLECTIONS.ORDERS, mkOrder(idx.orderId, {
          channel: "douyin_online",
          totalPaidFen: ZERO_FEN,
          ...(idx.externalOrderId ? { externalOrderId: idx.externalOrderId } : {}),
        }));
      }
      if (!(await db.get(COLLECTIONS.ORDER_PACKAGES, asPackageId(idx.packageId)))) {
        await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg(idx.packageId, {
          channel: "douyin_online",
          poolTarget: "live",
          orderIds: [idx.orderId],
          ...(idx.externalOrderId ? { externalOrderIds: [idx.externalOrderId] } : {}),
          status: "confirming",
        }));
      }
    } else if (enforceParents && col === COLLECTIONS.WEAVER_ACCOUNTS) {
      const acc = doc as unknown as WeaverAccountDoc;
      if (acc.userId) {
        const existingEntries = await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true);
        let y = 0, p = 0, d = 0, pr = 0;
        for (const e of existingEntries) {
          for (const l of e.lines) {
            if (l.subAccountId !== acc.userId) continue;
            const net = (l.creditFen as number) - (l.debitFen as number);
            if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL) y += net;
            else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE) p += net;
            else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT) d += net;
            else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN) pr -= net;
          }
        }
        const adjLines: LedgerLine[] = [];
        let cashDebit = 0;
        const pushLiab = (accountCode: LedgerLine["accountCode"], diff: number) => {
          if (diff === 0) return;
          cashDebit += diff;
          adjLines.push({ accountCode, subAccountId: acc.userId, debitFen: diff < 0 ? asFen(-diff) : ZERO_FEN, creditFen: diff > 0 ? asFen(diff) : ZERO_FEN });
        };
        pushLiab(LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, (acc.yarnPoolBalanceFen as number) - y);
        pushLiab(LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, (acc.payableBalanceFen as number) - p);
        pushLiab(LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT, (acc.depositFen as number) - d);
        pushLiab(LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, pr - ((acc.prepaidYarnBalanceFen as number | undefined) ?? 0));
        if (adjLines.length > 0 && cashDebit !== 0) {
          adjLines.unshift({ accountCode: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, debitFen: cashDebit > 0 ? asFen(cashDebit) : ZERO_FEN, creditFen: cashDebit < 0 ? asFen(-cashDebit) : ZERO_FEN });
          await db.insert(COLLECTIONS.LEDGER_ENTRIES, {
            _id: asLedgerEntryId(`seed_open_${acc.userId}_${existingEntries.length + 1}`),
            eventType: "pkg_accrue",
            bizId: `seed_${acc.userId}`,
            payeeId: acc.userId,
            subAccountIds: [acc.userId],
            lines: adjLines,
            memo: "fixture opening balance",
            createdAt: acc.updatedAt ?? T0,
          });
        }
      }
    }
    if (APPEND_ONLY_COLLECTIONS.has(col) || col === COLLECTIONS.WEAVER_STOCK) {
      await db.insert<any>(col, doc);
      return;
    }
    if (STATE_MACHINE_COLLECTIONS.has(col)) {
      const res = await db.insert<any>(col, doc);
      if (!res.inserted) await applyStateDocUpdateForTest(db, col as StateMachineCollectionName, String(doc._id), () => doc);
      return;
    }
    await db.put<any>(col as PuttableCollectionName, doc);
  };
  if (db instanceof InMemoryDb) {
    await db.seedBatch(runSeed);
    return;
  }
  await runSeed();
};
export const putMany = async (db: DbAdapter, items: ReadonlyArray<readonly [CollectionName, BaseDoc & Record<string, any>]>) => {
  const run = async () => {
    for (const [col, doc] of items) await seedDoc(db, col as WritableCollectionName, doc as any);
  };
  if (db instanceof InMemoryDb) {
    await db.seedBatch(run);
    return;
  }
  await run();
};
export function createHarness<D extends DbAdapter = InMemoryDb>(opts?: { now?: number; secret?: string; bankKey?: string; db?: D; ports?: ReturnType<typeof createMockExternalPorts>; extra?: Partial<CloudRequestContext> }) {
  const db = (opts?.db ?? new InMemoryDb()) as D, ports = opts?.ports ?? createMockExternalPorts();
  const secret = opts?.secret ?? TEST_SECRET, bankKey = opts?.bankKey ?? TEST_BANK_KEY, now = opts?.now ?? T0;
  const adminToken = signAdminJwt({ sub: "usr_admin_test", role: "admin", exp: now + 30 * DAY_MS }, secret);
  const call = (action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx): Promise<ApiResponse> =>
    dispatchCloudAction({ db, ports, adminJwtSecret: secret, bankCryptoSecret: bankKey, nowUtcMs: now, ...opts?.extra, ...toExtra(extra) }, action, payload);
  const callOk = async <T = any>(action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx): Promise<T> => {
    const res = await call(action, payload, extra);
    assert.equal(res.ok, true, `${action} failed: ${res.ok ? "" : `${res.code}: ${res.message}`}`);
    return (res as { ok: true; data: T }).data;
  };
  const callErr = async (action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx) => {
    const res = await call(action, payload, extra);
    assert.equal(res.ok, false, `Expected ${action} to fail`);
    return res as Extract<ApiResponse, { ok: false }>;
  };
  const m = (base: Partial<CloudRequestContext>, extra?: ExtraCtx): Partial<CloudRequestContext> => ({ ...base, ...toExtra(extra) });
  return {
    db, ports, secret, bankKey, now, adminToken, call, callOk, callErr,
    admin: <T = any>(a: string, p: Record<string, unknown> = {}, e?: ExtraCtx) => callOk<T>(a, p, m({ adminToken }, e)),
    adminErr: (a: string, p: Record<string, unknown> = {}, e?: ExtraCtx) => callErr(a, p, m({ adminToken }, e)),
    weaver: <T = any>(openid: string, a: string, p: Record<string, unknown> = {}, e?: ExtraCtx) => callOk<T>(a, p, m({ app: "mp-weaver", openid }, e)),
    weaverErr: (openid: string, a: string, p: Record<string, unknown> = {}, e?: ExtraCtx) => callErr(a, p, m({ app: "mp-weaver", openid }, e)),
    buyer: <T = any>(openid: string, a: string, p: Record<string, unknown> = {}, e?: ExtraCtx) => callOk<T>(a, p, m({ app: "mp-buyer", openid }, e)),
    buyerErr: (openid: string, a: string, p: Record<string, unknown> = {}, e?: ExtraCtx) => callErr(a, p, m({ app: "mp-buyer", openid }, e)),
    reviewer: <T = any>(openid: string, reviewerToken: string, a: string, p: Record<string, unknown> = {}, e?: ExtraCtx) => callOk<T>(a, p, m({ app: "mp-weaver", openid, reviewerToken }, e)),
    reviewerErr: (openid: string, reviewerToken: string, a: string, p: Record<string, unknown> = {}, e?: ExtraCtx) => callErr(a, p, m({ app: "mp-weaver", openid, reviewerToken }, e)),
    internal: <T = any>(a: string, p: Record<string, unknown> = {}, e?: ExtraCtx) => callOk<T>(a, p, m({ invocationSource: "internal" }, e)),
    cron: <T = any>(a: string, p: Record<string, unknown> = {}, e?: ExtraCtx) => callOk<T>(a, p, m({ invocationSource: "timer" }, e)),
  };
}
export type TestHarness = ReturnType<typeof createHarness>;
export const makeJsonResponse = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
export const generateRsaKeyPair = () => crypto.generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
export const createWxPayTestCrypto = () => ({ ...generateRsaKeyPair(), apiV3Key: "0123456789abcdef0123456789abcdef" });
export function makeSignedWxPayEvent(params: { eventType?: string; payload: Record<string, unknown>; platformPrivateKeyPem: string; apiV3Key: string; nowUtcMs: number; associatedData?: string }): { headers: Record<string, string>; rawBody: string } {
  const eventType = params.eventType ?? "TRANSACTION.SUCCESS", nonce = "1234567890ab", aad = params.associatedData ?? (eventType.startsWith("REFUND.") ? "refund" : "transaction");
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(params.apiV3Key, "utf8"), Buffer.from(nonce, "utf8")); cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(params.payload), "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
  const rawBody = JSON.stringify({ id: `EV_${params.nowUtcMs}`, event_type: eventType, resource_type: "encrypt-resource", resource: { algorithm: "AEAD_AES_256_GCM", ciphertext, nonce, associated_data: aad } });
  const ts = String(Math.floor(params.nowUtcMs / 1000)), hdrNonce = "hdr_nonce_wxpay_v3", signer = crypto.createSign("RSA-SHA256");
  signer.update(`${ts}\n${hdrNonce}\n${rawBody}\n`, "utf8"); signer.end();
  return { headers: { "Wechatpay-Timestamp": ts, "Wechatpay-Nonce": hdrNonce, "Wechatpay-Signature": signer.sign(params.platformPrivateKeyPem, "base64") }, rawBody };
}
type TcbHooks = { onWhereGet?: (colName: string, query: Record<string, unknown>) => Promise<void>; simulateCodeBug?: boolean; throwNotFound?: boolean };
function makeCloudMemoryDb(db: DbAdapter, flavor: "wx" | "tcb", hooks?: TcbHooks): any {
  const isTcb = flavor === "tcb";
  const cloudDb: any = {
    collection(name: string) {
      const col = name as CollectionName;
      return {
        doc: (id: string) => ({
          async get() {
            const doc = await db.get<any>(col, id as never);
            if (!doc) {
              if (isTcb && hooks?.throwNotFound) throw Object.assign(new Error("Document not found"), { code: "DOCUMENT_NOT_FOUND" });
              return isTcb ? { data: [] } : {};
            }
            if (isTcb && hooks?.simulateCodeBug && Object.prototype.hasOwnProperty.call(doc, "code") && doc.code) throw Object.assign(new Error(""), { code: String(doc.code) });
            return { data: isTcb ? [structuredClone(doc)] : structuredClone(doc) };
          },
          async set(arg: Record<string, unknown>) {
            const doc = isTcb ? arg : (arg as { data: Record<string, unknown> }).data;
            if (isTcb) assert.equal("data" in doc && Object.keys(doc).length === 1, false, "tcb flavor must pass plain doc, not { data }");
            if (APPEND_ONLY_COLLECTIONS.has(col)) throw new AppError(ERROR_CODES.FORBIDDEN, `禁止对仅追加集合 ${col} 执行 put/set`);
            const fullDoc = { ...structuredClone(doc), _id: id };
            if (STATE_MACHINE_COLLECTIONS.has(col)) {
              const res = await db.insert<any>(col, fullDoc);
              if (!res.inserted) await applyStateDocUpdateForTest(db, col as StateMachineCollectionName, id, () => fullDoc);
            } else {
              await db.put<any>(col as PuttableCollectionName, fullDoc);
            }
            return isTcb ? { updated: 1 } : { stats: { updated: 1 } };
          },
          async remove() {
            if (APPEND_ONLY_COLLECTIONS.has(col) || STATE_MACHINE_COLLECTIONS.has(col)) throw new AppError(ERROR_CODES.FORBIDDEN, `禁止删除集合 ${col} 中的文档`);
            const removed = (await db.remove(col as PuttableCollectionName, id as never)) ? 1 : 0;
            return isTcb ? { deleted: removed } : { stats: { removed } };
          },
        }),
        async add(arg: Record<string, unknown>) {
          const doc = isTcb ? arg : (arg as { data: Record<string, unknown> }).data, id = String(doc._id ?? `auto_${Date.now()}_${Math.random()}`);
          if (!(await db.insert<any>(col, { ...structuredClone(doc), _id: id })).inserted) throw new Error(isTcb ? `ERROR: duplicate key value violates unique constraint (23505) id=${id}` : `errCode: -502001 duplicate key _id=${id}`);
          return isTcb ? { id } : { _id: id };
        },
        where(query: Record<string, unknown>) {
          const run = async (offset: number, n: number) => {
            if (isTcb && hooks?.onWhereGet) await hooks.onWhereGet(name, query);
            const matched = isTcb && Object.prototype.hasOwnProperty.call(query, "__wxtz_code")
              ? await db.find<any, CollectionName>(col, (r) => matchesDbFilter(r as unknown as Record<string, unknown>, query as DbFilter))
              : await db.findWhere(col, query as never);
            return { data: matched.slice(offset, offset + n).map((r) => structuredClone(r)) };
          };
          return { skip: (offset: number) => ({ limit: (n: number) => ({ get: () => run(offset, n) }) }), limit: (n: number) => ({ get: () => run(0, n) }) };
        },
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      return db instanceof InMemoryDb ? db.seedBatch(() => fn(cloudDb)) : fn(cloudDb);
    },
  };
  return cloudDb;
}
export const makeMockWxDb = (db: DbAdapter): WxCloudDatabase => makeCloudMemoryDb(db, "wx");
export const makeTcbDatabaseFromMemory = (db: DbAdapter, hooks?: TcbHooks): TcbCloudDatabase => makeCloudMemoryDb(db, "tcb", hooks);
export type WxContextLike = { OPENID?: string; UNIONID?: string; APPID?: string; SOURCE?: string; TRIGGER_SRC?: string };
export const makeMockWxCloud = (db: DbAdapter, wxContext: WxContextLike | (() => WxContextLike) = {}, extra: Partial<CloudBaseSdkLike> = {}): CloudBaseSdkLike => {
  const wxDb = makeMockWxDb(db);
  return { DYNAMIC_CURRENT_ENV: "DYNAMIC", init() {}, database: () => wxDb, getWXContext: typeof wxContext === "function" ? wxContext : () => wxContext, ...extra };
};
export const mkYarn = (id = "YARN-WHITE-01", o: Partial<YarnCatalogDoc> = {}): YarnCatalogDoc => ({ _id: asYarnCode(id), name: "奶白4股棉", brand: "江南线厂", itemType: "yarn", isBase12: true, isMaterialPack: false, unitWeightG: 50, unitCostFen: asFen(400), supplierId: "SUP_JZH_01", supplierSkuCode: "JZH-4P-001", status: "active", ...o });
export const mkPattern = (id = "pat_sasa_01", skuCode = "TZ-SASA-01", o: Partial<LooseIds<PatternDoc>> = {}): PatternDoc => ({ _id: asPatternId(id), skuCode: asSkuCode(skuCode), version: 1, parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "环起 6X", stitchCount: 6 }] }], authorUserId: "usr_admin", status: "approved", updatedAt: T0, ...(o as Partial<PatternDoc>) });
export const mkStyle = (id = "TZ-SASA-01", o: Partial<LooseIds<StyleDoc>> = {}): StyleDoc => ({
  _id: asSkuCode(id), name: "天真宝宝·小萨萨", riskClass: "core", standardMin: 90, patternId: asPatternId("pat_sasa_01"), yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }], wasteRateBp: 1000, extraAccessoryCostFen: ZERO_FEN,
  materialCostFen: asFen(176), yarnPoolAccrualFen: asFen(510), craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300), ownerType: "platform", qcOwner: "reviewer_or_admin", royaltyFen: ZERO_FEN, creatorQcFeeFen: ZERO_FEN, trafficCommissionBp: 0, requiresEnrollment: false, status: "active", ...(o as Partial<StyleDoc>),
});
export const mkProduct = (id = "prod_mto_01", o: Partial<LooseIds<ProductDoc>> = {}): ProductDoc => ({ _id: asProductId(id), skuCode: asSkuCode("TZ-SASA-01"), saleType: "made_to_order", title: "天真宝宝·小萨萨", coverFileIds: ["c1"], detailFileIds: ["d1"], priceFen: asFen(5800), buyerShipFeeFen: ZERO_FEN, etaText: "3-5天", sortOrder: 1, isOnSale: true, updatedAt: T0, ...(o as Partial<ProductDoc>) });
export const mkWeaver = (id: string, o: Partial<LooseIds<UserDoc>> = {}): UserDoc => ({
  _id: asUserId(id), roles: ["weaver"], weaverOpenid: `oid_${id}`, phone: `1380000${id.slice(-4).padStart(4, "0").replace(/\D/g, "1")}`, nickname: `织女_${id}`, realName: "林芳", regionCode: "jzh", cityQuotaKey: "浙江省-杭州市", pool: "mp",
  funnelStage: "approved", verifyLevel: "payee", tags: [], acceptingOrders: true, acceptsTrial: false, restDays: [], dailyCapacityMin: 240, speedFactor: 1.0, creditScore: 100, stockQuota: {}, consecutiveTimeouts: 0, shippingMode: "auto_pickup", exitStatus: "active", createdAt: T0, updatedAt: T0, ...(o as Partial<UserDoc>),
});
export const mkAddr = (id: string, ownerUserId: string, type: AddressDoc["type"] = "buyer_recv", o: Partial<LooseIds<AddressDoc>> = {}): AddressDoc => ({ _id: asAddressId(id), ownerUserId: asUserId(ownerUserId), type, contactName: type === "weaver_send" ? "林织女" : "陈买家", contactPhone: type === "weaver_send" ? "13600001111" : "13900002222", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路 88 号", isDefault: true, createdAt: T0, updatedAt: T0, ...(o as Partial<AddressDoc>) });
export const mkSnap = (o: Partial<LooseIds<PackageItemSnapshot>> = {}): PackageItemSnapshot => ({ skuCode: asSkuCode("TZ-SASA-01"), skuName: "天真宝宝·小萨萨", qty: 1, standardMin: 90, yarnBomSnapshot: [], materialCostFen: asFen(176), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510), weaverShipShareFen: asFen(300), saleType: "made_to_order", ...(o as Partial<PackageItemSnapshot>) });
export const mkOrder = (id: string, o: Partial<LooseIds<OrderDoc>> = {}): OrderDoc => ({ _id: asOrderId(id), channel: "mp_wechat", buyerUserId: asUserId("usr_buyer_1"), skuCode: asSkuCode("TZ-SASA-01"), qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: ZERO_FEN, status: "paid", createdAt: T0, updatedAt: T0, ...(o as Partial<OrderDoc>) });
export const mkPkg = (id: string, o: Partial<LooseIds<OrderPackageDoc>> = {}): OrderPackageDoc => ({ _id: asPackageId(id), channel: "mp_wechat", poolTarget: "mp", orderIds: [asOrderId(`ord_${id}`)], externalOrderIds: [], buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [mkSnap()], totalMin: 90, status: "making", isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", dispatchableAt: T0, version: 1, updatedAt: T0, ...(o as Partial<OrderPackageDoc>) });
export const mkOffer = (id: string, packageId: string, weaverId: string, o: Partial<LooseIds<DispatchOfferDoc>> = {}): DispatchOfferDoc => ({ _id: asDispatchOfferId(id), packageId: asPackageId(packageId), attemptNo: 1, weaverId: asUserId(weaverId), matchTier: "same_province", status: "pending", offeredAt: T0, expireAt: T0 + HOUR_MS, yarnAvailabilityConfirmed: true, version: 1, ...(o as Partial<DispatchOfferDoc>) });
export const mkReview = (id: string, o: Partial<LooseIds<PhotoReviewDoc>> = {}): PhotoReviewDoc => ({ _id: asPhotoReviewId(id), scene: "shipment_qc", targetId: asPackageId(`pkg_${id}`), weaverId: asUserId("usr_w_1"), photoFileIds: ["f1", "f2"], imageHashes: [], duplicateFlag: false, isCalibrationSample: false, requiredVotes: 1, slaDeadlineAt: T0 + 2 * HOUR_MS, voteCount: 0, status: "pending", version: 1, createdAt: T0, ...(o as Partial<PhotoReviewDoc>) });
export const mkShipment = (pkgId: string, o: Partial<LooseIds<ShipmentDoc>> = {}): ShipmentDoc => {
  const status = o.status ?? "pickup_scheduled";
  return {
    _id: shipmentId(asPackageId(pkgId)), packageId: asPackageId(pkgId), fulfillMode: "kuaidi100_pickup", pickupRetryCount: 0, status,
    ...((status === "in_transit" || status === "signed") && !("pickedUpAt" in o) ? { pickedUpAt: T0 } : {}),
    version: 1, updatedAt: T0, ...(o as Partial<ShipmentDoc>),
  };
};
export const mkPayment = (orderId: string, o: Partial<LooseIds<PaymentDoc>> = {}): PaymentDoc => ({ _id: paymentId(asOrderId(orderId)), orderId: asOrderId(orderId), buyerUserId: asUserId("usr_buyer_1"), mchId: "MCH_01", outTradeNo: `WXTZ_${orderId}`, amountFen: asFen(5800), status: "init", ...(o as Partial<PaymentDoc>) });
export const mkRefund = (id: string, orderId: string, packageId: string, o: Partial<LooseIds<RefundDoc>> = {}): RefundDoc => ({ _id: asRefundId(id), orderId: asOrderId(orderId), packageId: asPackageId(packageId), channel: "mp_wechat", trigger: "buyer_in_making", autoApproved: false, amountFen: asFen(5800), weaverCraftPolicy: "keep_as_stock", status: "pending_review", reason: "买家取消", version: 1, createdAt: T0, ...(o as Partial<RefundDoc>) });
export const mkSticker = (code: string, weaverId: string, o: Partial<LooseIds<BagStickerDoc>> = {}): BagStickerDoc => ({ _id: bagStickerId(code), code, weaverId: asUserId(weaverId), batchId: asBagStickerBatchId("B1"), status: "unused", version: 1, ...(o as Partial<BagStickerDoc>) });
export const mkStock = (weaverId: string, skuCode = "TZ-SASA-01", o: Partial<LooseIds<WeaverStockDoc>> = {}): WeaverStockDoc => {
  const totalActive = (o.availableQty ?? 1) + (o.reservedQty ?? 0);
  const defaultItems = o.items ?? Array.from({ length: totalActive }, () => ({ sourceType: "cancelled_order" as const, createdAt: T0 }));
  return { _id: weaverStockId(weaverId, skuCode), weaverId: asUserId(weaverId), skuCode: asSkuCode(skuCode), availableQty: 1, reservedQty: 0, reservations: [], items: defaultItems, oldestCreatedAt: T0, version: 1, updatedAt: T0, ...(o as Partial<WeaverStockDoc>) };
};
export const mkFunnel = (userId: string, o: Partial<LooseIds<RecruitFunnelDoc>> = {}): RecruitFunnelDoc => ({ _id: recruitFunnelId(userId), userId: asUserId(userId), stage: "pending_contract", silentPool: "priority", regionCheckPassed: true, ageConfirmed: true, quizAttempts: 1, portfolioAttempts: 1, trialAttempts: 1, sampleAttempts: 1, version: 3, updatedAt: T0, ...(o as Partial<RecruitFunnelDoc>) });
export const mkDyRow = (externalOrderId: string, o: Partial<DouyinOrderCsvRow> = {}): DouyinOrderCsvRow => ({ externalOrderId, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "王*丽", maskedPhone: "138****8888", ...o });
export const mkRefundRow = (externalOrderId: string, o: Partial<DouyinRefundCsvRow> = {}): DouyinRefundCsvRow => ({ externalOrderId, refundStatus: "refunding", stage: "confirmed", ...o });
export async function seedCatalog(db: DbAdapter, opts?: { now?: number; products?: boolean; withAccKit?: boolean; skuCode?: string; styleOverrides?: Partial<LooseIds<StyleDoc>>; yarnCostFen?: number }): Promise<{ mtoProductId: string; readyStockProductId: string }> {
  const now = opts?.now ?? T0, skuCode = opts?.skuCode ?? "TZ-SASA-01";
  await putMany(db, [
    [COLLECTIONS.YARN_CATALOG, mkYarn("YARN-WHITE-01", opts?.yarnCostFen !== undefined ? { unitCostFen: asFen(opts.yarnCostFen) } : {})],
    ...(opts?.withAccKit ? [[COLLECTIONS.YARN_CATALOG, mkYarn("ACC-KIT-01", { name: "标准PP棉+安全眼辅料包", itemType: "accessory_kit", isBase12: false, unitWeightG: 0, unitCostFen: asFen(300), supplierSkuCode: "JZH-ACC-STD" })] as const] : []),
    [COLLECTIONS.PATTERNS, mkPattern("pat_sasa_01", skuCode, { updatedAt: now })],
    [COLLECTIONS.STYLES, mkStyle(skuCode, opts?.styleOverrides)],
    ...(opts?.products ? [[COLLECTIONS.PRODUCTS, mkProduct("prod_mto_01", { skuCode, saleType: "made_to_order", title: "定制sasa", updatedAt: now })] as const, [COLLECTIONS.PRODUCTS, mkProduct("prod_rs_01", { skuCode, saleType: "ready_stock", title: "现货sasa", sortOrder: 2, updatedAt: now })] as const] : []),
  ]);
  return { mtoProductId: "prod_mto_01", readyStockProductId: "prod_rs_01" };
}
export async function onboardWeaver(h: TestHarness, opts: {
  openid: string; phone: string; weaverNo?: string; province?: string; city?: string; realName?: string;
  shippingMode?: "auto_pickup" | "self_dropoff"; pool?: "mp" | "live"; markSynced?: boolean; creditScore?: number; setBankCard?: boolean; now?: number;
}): Promise<{ userId: UserId; user: UserDoc }> {
  const t = opts.now ?? h.now, province = opts.province ?? "浙江省", city = opts.city ?? "杭州市";
  const userId = asUserId((await h.weaver(opts.openid, "auth.login", { phone: opts.phone, nickname: opts.weaverNo ?? opts.realName ?? "织女" }, t)).user._id as string);
  await h.weaver(opts.openid, "weaver.saveAddress", { contactName: opts.realName ?? `织女${opts.weaverNo ?? ""}`, contactPhone: opts.phone, province, city, district: "余杭区", detail: "良渚10号", isDefault: true }, t);
  await h.weaver(opts.openid, "weaver.funnelStep1", { province, city, ageConfirmed: true, quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"] }, t);
  await h.admin("admin.funnelPassPortfolio", { userId }, t);
  await h.weaver(opts.openid, "weaver.unlockExamSample", {}, t);
  await h.admin("admin.funnelPassTrialPhotos", { userId }, t);
  const insp = await h.admin<{ stage?: string }>("admin.funnelSampleInspect", { userId, trackingNo: `SF_${opts.weaverNo ?? opts.phone}`, passed: true, shippingModeConfirmed: opts.shippingMode ?? "auto_pickup" }, t);
  if (insp.stage === "wait_capacity") await h.admin("admin.funnelReleaseWaitCapacity", { userId }, t);
  const approved = await h.admin<UserDoc>("admin.funnelApproveContract", { userId, ...(opts.weaverNo ? { weaverNo: opts.weaverNo } : {}), contractVersion: "v2026.11", dailyCapacityMin: 300 }, t);
  if (opts.creditScore !== undefined || opts.setBankCard) {
    await patchDoc<UserDoc>(h.db, COLLECTIONS.USERS, userId, (u) => ({ ...u, ...(opts.creditScore !== undefined ? { creditScore: opts.creditScore } : {}), ...(opts.setBankCard ? { verifyLevel: "payee", realName: opts.realName ?? `实名${opts.weaverNo ?? userId}`, bankCardEncrypted: `CARD_${opts.weaverNo ?? userId}` } : {}) }));
  }
  if (opts.pool === "live") await h.admin("admin.promoteWeaverPool", { userId, pool: "live", ...(opts.markSynced ? { markSynced: true } : {}) }, t);
  return { userId, user: (await h.db.get<UserDoc>(COLLECTIONS.USERS, userId)) ?? approved };
}
export async function seedBuyerWithAddr(h: TestHarness, openid: string, phone: string, now?: number): Promise<{ buyerId: UserId; addrId: AddressId }> {
  const t = now ?? h.now;
  const buyerId = asUserId((await h.buyer(openid, "auth.login", { phone, nickname: "买家" }, t)).user._id as string);
  const addr = await h.buyer(openid, "buyer.saveAddress", { contactName: "陈买家", contactPhone: phone, province: "上海市", city: "上海市", district: "徐汇区", detail: "安福路1号" }, t);
  return { buyerId, addrId: asAddressId(addr._id as string) };
}