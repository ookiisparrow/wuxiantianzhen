import test from "node:test";
import assert from "node:assert/strict";
import {
  AppError,
  BUYER_REFUND_TRIGGERS,
  COLLECTIONS,
  DISPATCH_OFFER_STATUS_SPEC,
  ERROR_CODES,
  HOUR_MS,
  LEDGER_ACCOUNT_CODES,
  ORDER_PACKAGE_STATUS_SPEC,
  PACKAGE_STATUS_GROUPS,
  PHOTO_REVIEW_STATUS_SPEC,
  ZERO_FEN,
  asExternalOrderIndexId,
  asFen,
  asLedgerEntryId,
  asPhotoReviewId,
  asRefundId,
  asReviewerAccountId,
  asSettlementBatchId,
  asTicketId,
  asUserId,
  type AuditLogId,
  type BuyerContractMap,
  type BuyerRefundTrigger,
  type CloudActionInput,
  type CollectionName,
  type DispatchOfferDoc,
  type ExternalOrderIndexDoc,
  type ExternalOrderIndexWriteDoc,
  type FulfillmentExternalOrderIndex,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PaymentDoc,
  type PhotoReviewDoc,
  type RecruitFunnelDoc,
  type ResaleDedupExternalOrderIndex,
  type ReviewDecisionDoc,
  type SettlementBatchDoc,
  type ShipmentDoc,
  type SystemConfigDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  WxCloudDbAdapter,
  acceptPackageDispatchOfferTx,
  acquireConfigLease,
  atomicMutateWeaverStockDoc,
  atomicPatchStateDoc,
  atomicSpecValidatedTransition,
  cancelPackageShipmentAndStickerTx,
  cancelStalePendingOfferTx,
  casPatchDoc,
  claimResaleDedupExternalOrderIndexTx,
  claimStockLockCapability,
  classifyExternalOrderIndex,
  dispatchOfferId,
  findFirst,
  findWhereChunked,
  insertFulfillmentExternalOrderIndex,
  insertPhotoReviewTx,
  mergeSystemConfig,
  mustTransitionDoc,
  postLedgerEntry,
  postLedgerPair,
  rebindFulfillmentExternalOrderIndexTx,
  requestMpBuyerRefund,
  reversePackageInTx,
  reviewDecisionId,
  revokePackageActiveOfferTx,
  splitPackageForPartialReturnTx,
  transitionDoc,
  transitionPaymentStatus,
  transitionPhotoReviewTx,
  transitionSettlementBatchStatus,
  transitionStatus,
  weaverAccountId,
  type AlertTicketDoc,
  type AuditLogDoc,
  type CollectionDocMap,
  type CronJobLeaseKey,
  type DbAdapter,
  type TxDbAdapter,
} from "../index.ts";
import { T0, makeMockWxDb, mkOffer, mkOrder, mkPayment, mkPkg, mkReview, mkStock, mkWeaver } from "./_helpers.ts";

// Exhaustive 30-collection compile-time proof for CollectionDocMap
type _AssertAllCollectionsMapped = CollectionName extends keyof CollectionDocMap
  ? keyof CollectionDocMap extends CollectionName
    ? true
    : never
  : never;
const _allCollectionsMapped: _AssertAllCollectionsMapped = true;
void _allCollectionsMapped;

/**
 * Compile-time negative and positive type proofs verified by `npm run typecheck`.
 * Not executed at runtime; every `@ts-expect-error` MUST fail tsc if a guard regresses.
 */
async function _compileTimeNegativeProofs(
  db: DbAdapter,
  tx: TxDbAdapter,
  user: UserDoc,
  entry: LedgerEntryDoc,
  audit: AuditLogDoc,
  pkg: OrderPackageDoc,
  ord: OrderDoc,
  pay: PaymentDoc,
  ship: ShipmentDoc,
  funnel: RecruitFunnelDoc,
  stock: WeaverStockDoc,
  offer: DispatchOfferDoc,
  review: PhotoReviewDoc,
  decision: ReviewDecisionDoc,
  batch: SettlementBatchDoc,
): Promise<void> {
  // 1. Wrong doc/collection pair must fail
  // @ts-expect-error UserDoc does not belong to COLLECTIONS.ORDERS
  await db.get<UserDoc>(COLLECTIONS.ORDERS, "ord_1");
  // @ts-expect-error UserDoc (domain interface) must be rejected on COLLECTIONS.CONFIG
  await db.get<UserDoc>(COLLECTIONS.CONFIG, "cfg_1");
  // @ts-expect-error Omitted <T> put rejects domain UserDoc on COLLECTIONS.CONFIG
  await db.put(COLLECTIONS.CONFIG, user);
  // @ts-expect-error Omitted <T> insert rejects UserDoc on COLLECTIONS.ORDERS
  await db.insert(COLLECTIONS.ORDERS, user);

  // 2. Transaction range queries must fail on TxDbAdapter
  // @ts-expect-error TxDbAdapter omits findWhere
  await tx.findWhere(COLLECTIONS.USERS, { phone: "13800000000" });
  // @ts-expect-error TxDbAdapter omits find
  await tx.find(COLLECTIONS.USERS, () => true);

  // 3. Append-only collections (LEDGER_ENTRIES, AUDIT_LOG) reject put / atomicUpdate / remove
  // @ts-expect-error LEDGER_ENTRIES is append-only (put forbidden)
  await db.put(COLLECTIONS.LEDGER_ENTRIES, entry);
  // @ts-expect-error LEDGER_ENTRIES is append-only (atomicUpdate forbidden)
  await db.atomicUpdate(COLLECTIONS.LEDGER_ENTRIES, "id", () => true, (d) => d);
  // @ts-expect-error LEDGER_ENTRIES is append-only (remove forbidden)
  await db.remove(COLLECTIONS.LEDGER_ENTRIES, "id");
  // @ts-expect-error AUDIT_LOG is append-only (put forbidden)
  await db.put(COLLECTIONS.AUDIT_LOG, audit);
  // @ts-expect-error AUDIT_LOG is append-only (remove forbidden)
  await db.remove(COLLECTIONS.AUDIT_LOG, "id");

  // 4. Unindexed findWhere / findFirst / findWhereChunked / orderBy fields must fail (B11)
  // @ts-expect-error bogusUnindexedField is not in IndexedFieldFor<"users">
  await db.findWhere(COLLECTIONS.USERS, { bogusUnindexedField: "x" });
  // @ts-expect-error bogusUnindexedField is not in IndexedFieldFor<"users"> even with explicit <UserDoc>
  await db.findWhere<UserDoc>(COLLECTIONS.USERS, { bogusUnindexedField: "x" });
  // @ts-expect-error bogusField is not indexed on orders
  await findFirst(db, COLLECTIONS.ORDERS, { bogusField: "x" });
  // @ts-expect-error bogusField is not indexed on orders
  await findWhereChunked(db, COLLECTIONS.ORDERS, "bogusField", ["x"]);
  // @ts-expect-error unindexedField.nested is not indexed for orderBy on orders
  await db.findWhere(COLLECTIONS.ORDERS, { status: "paid" }, undefined, { orderBy: { field: "unindexedField.nested", direction: "asc" } });
  // @ts-expect-error unindexedField is not indexed for orderBy even with explicit <OrderDoc>
  await db.findWhere<OrderDoc>(COLLECTIONS.ORDERS, { status: "paid" }, undefined, { orderBy: { field: "unindexedField", direction: "desc" } });
  // Local variable with extra unindexed key must not bypass ExactTypedDbFilter (#5)
  const widenedFilter = { status: "paid" as const, unindexedField: 1 };
  // @ts-expect-error widened local filter with unindexedField must be rejected
  await db.findWhere(COLLECTIONS.ORDERS, widenedFilter);

  // 5. State-machine collections reject put / remove / atomicUpdate & status/stage casPatchDoc (B10 / #1 / #2)
  // @ts-expect-error ORDER_PACKAGES is state-machine controlled (put forbidden)
  await db.put(COLLECTIONS.ORDER_PACKAGES, pkg);
  // @ts-expect-error ORDER_PACKAGES is state-machine controlled even with explicit <OrderPackageDoc>
  await db.put<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg);
  // @ts-expect-error ORDER_PACKAGES is state-machine controlled (remove forbidden)
  await db.remove(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  // @ts-expect-error ORDER_PACKAGES is state-machine controlled (atomicUpdate forbidden)
  await db.atomicUpdate(COLLECTIONS.ORDER_PACKAGES, pkg._id, () => true, (cur) => ({ ...cur, status: "settled", version: cur.version + 1 }));
  // @ts-expect-error RECRUIT_FUNNEL is state-machine controlled (tx.atomicUpdate forbidden)
  await tx.atomicUpdate(COLLECTIONS.RECRUIT_FUNNEL, funnel._id, () => true, (cur) => ({ ...cur, stage: "approved", version: cur.version + 1 }));
  // @ts-expect-error ORDERS is state-machine controlled (put forbidden)
  await db.put(COLLECTIONS.ORDERS, { ...ord, status: "fulfilled" });
  // @ts-expect-error ORDERS is state-machine controlled (remove forbidden)
  await db.remove(COLLECTIONS.ORDERS, ord._id);
  // @ts-expect-error casPatchDoc forbids status/stage mutation on state-machine collections
  await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, { status: "making" }, T0);

  // 6. Branded entity IDs prevent cross-collection & raw-string confusion (B12 / #6)
  // @ts-expect-error PackageId must not be passed to COLLECTIONS.ORDERS db.get
  await db.get(COLLECTIONS.ORDERS, pkg._id);
  // @ts-expect-error UserId | "" must not be passed to COLLECTIONS.ORDERS db.get
  await db.get(COLLECTIONS.ORDERS, pkg.assignedWeaverId ?? "");
  // @ts-expect-error ShipmentDoc.packageId (PackageId) must not be passed to COLLECTIONS.ORDERS db.get
  await db.get(COLLECTIONS.ORDERS, ship.packageId);
  const rawFromPkg: string = pkg._id;
  // @ts-expect-error raw string widened from pkg._id must not be passed to COLLECTIONS.ORDERS db.get
  await db.get(COLLECTIONS.ORDERS, rawFromPkg);
  // @ts-expect-error string literal must not be passed to COLLECTIONS.ORDERS db.get
  await db.get(COLLECTIONS.ORDERS, "pkg_definitely_not_an_order");
  // @ts-expect-error PackageId must not be used as OrderDoc._id on COLLECTIONS.ORDERS insert
  await db.insert(COLLECTIONS.ORDERS, { ...ord, _id: pkg._id });
  // @ts-expect-error PackageId must not be passed in COLLECTIONS.ORDERS _id filter
  await db.findWhere(COLLECTIONS.ORDERS, { _id: pkg._id });

  // 7. Config lease keys (cronJob_* & dispatchTickLock) reject direct writes at compile time while staying readable (PR-05)
  const cronKey: CronJobLeaseKey = "cronJob_dispatchTick";
  // @ts-expect-error direct put to cronJob_* is forbidden outside kit/db lease helpers
  await db.put(COLLECTIONS.CONFIG, { _id: "cronJob_dispatchTick", value: { status: "succeeded" }, updatedAt: T0 });
  // @ts-expect-error direct insert to cronJob_* is forbidden outside kit/db lease helpers
  await db.insert(COLLECTIONS.CONFIG, { _id: "cronJob_dailySettleAndReconcile", value: { status: "running" }, updatedAt: T0 });
  // @ts-expect-error direct atomicUpdate to cronJob_* is forbidden outside kit/db lease helpers
  await db.atomicUpdate(COLLECTIONS.CONFIG, "cronJob_dispatchTick", () => true, (cur) => cur);
  // @ts-expect-error direct remove of cronJob_* is forbidden outside kit/db lease helpers
  await db.remove(COLLECTIONS.CONFIG, "cronJob_dispatchTick");
  // @ts-expect-error template-typed CronJobLeaseKey is rejected by atomicUpdate
  await db.atomicUpdate(COLLECTIONS.CONFIG, cronKey, () => true, (cur) => cur);
  // @ts-expect-error template-typed CronJobLeaseKey is rejected by remove
  await db.remove(COLLECTIONS.CONFIG, cronKey);
  // @ts-expect-error direct tx.put to cronJob_* is forbidden
  await tx.put(COLLECTIONS.CONFIG, { _id: "cronJob_dispatchTick", value: {}, updatedAt: T0 });
  // @ts-expect-error direct tx.insert to cronJob_* is forbidden
  await tx.insert(COLLECTIONS.CONFIG, { _id: "cronJob_dispatchTick", value: {}, updatedAt: T0 });
  // @ts-expect-error direct tx.atomicUpdate to cronJob_* is forbidden
  await tx.atomicUpdate(COLLECTIONS.CONFIG, "cronJob_dispatchTick", () => true, (cur) => cur);
  // @ts-expect-error direct tx.remove of cronJob_* is forbidden
  await tx.remove(COLLECTIONS.CONFIG, "cronJob_dispatchTick");
  // @ts-expect-error direct put to dispatchTickLock is forbidden outside kit/db lease helpers
  await db.put(COLLECTIONS.CONFIG, { _id: "dispatchTickLock", value: { holderId: "x" }, updatedAt: T0 });
  // @ts-expect-error direct remove of dispatchTickLock is forbidden outside kit/db lease helpers
  await db.remove(COLLECTIONS.CONFIG, "dispatchTickLock");
  // @ts-expect-error cronJob_fiveMinuteWatchdog status doc cannot be acquired via mutex lease helper
  await acquireConfigLease(db, { key: "cronJob_fiveMinuteWatchdog", holderId: "h", ttlMs: 1000, nowUtcMs: T0, buildDoc: () => ({ _id: "cronJob_fiveMinuteWatchdog", value: {}, updatedAt: T0 }) });

  // 8. Ledger entry posting forbids skipAccountDelta / boolean bypass at compile time (PR-09a)
  // @ts-expect-error boolean skipAccountDelta bypass removed from postLedgerEntry
  await postLedgerEntry(db, entry, true);
  // @ts-expect-error skipAccountDelta option removed from PostLedgerEntryOptions
  await postLedgerEntry(db, entry, { skipAccountDelta: true });
  // @ts-expect-error boolean skipAccountDelta bypass removed from postLedgerPair
  await postLedgerPair(db, { _id: entry._id, eventType: "adjustment", bizId: "b", debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, creditSubAccountId: "usr_1", amountFen: asFen(100), memo: "m", options: true });
  // @ts-expect-error skipAccountDelta option removed from postLedgerPair
  await postLedgerPair(db, { _id: entry._id, eventType: "adjustment", bizId: "b", debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, creditSubAccountId: "usr_1", amountFen: asFen(100), memo: "m", options: { skipAccountDelta: true } });

  // 9. WEAVER_STOCK rejects direct put / atomicUpdate / remove at compile time while staying readable (PR-10a)
  // @ts-expect-error WEAVER_STOCK forbids direct put outside kit/stockLock.ts
  await db.put(COLLECTIONS.WEAVER_STOCK, stock);
  // @ts-expect-error WEAVER_STOCK forbids direct put even with explicit <WeaverStockDoc>
  await db.put<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stock);
  // @ts-expect-error WEAVER_STOCK forbids direct atomicUpdate outside kit/stockLock.ts
  await db.atomicUpdate(COLLECTIONS.WEAVER_STOCK, stock._id, () => true, (c) => c);
  // @ts-expect-error WEAVER_STOCK forbids direct remove outside kit/stockLock.ts
  await db.remove(COLLECTIONS.WEAVER_STOCK, stock._id);
  // @ts-expect-error WEAVER_STOCK forbids direct tx.put
  await tx.put(COLLECTIONS.WEAVER_STOCK, stock);
  // @ts-expect-error WEAVER_STOCK forbids direct tx.atomicUpdate
  await tx.atomicUpdate(COLLECTIONS.WEAVER_STOCK, stock._id, () => true, (c) => c);
  // @ts-expect-error WEAVER_STOCK forbids direct tx.remove
  await tx.remove(COLLECTIONS.WEAVER_STOCK, stock._id);

  // 10. DISPATCH_OFFERS rejects generic transition helpers and non-tx offer lifecycle calls (PR-10b)
  // @ts-expect-error DISPATCH_OFFERS forbids generic transitionDoc
  await transitionDoc(tx, COLLECTIONS.DISPATCH_OFFERS, offer, "cancelled");
  // @ts-expect-error DISPATCH_OFFERS forbids generic mustTransitionDoc
  await mustTransitionDoc(tx, COLLECTIONS.DISPATCH_OFFERS, offer, "accepted");
  // @ts-expect-error DISPATCH_OFFERS forbids generic transitionStatus
  await transitionStatus(tx, COLLECTIONS.DISPATCH_OFFERS, offer._id, DISPATCH_OFFER_STATUS_SPEC, "pending", "cancelled", 1);
  // @ts-expect-error revokePackageActiveOfferTx requires TxDbAdapter (rejects non-tx DbAdapter)
  await revokePackageActiveOfferTx(db, pkg._id, "cancelled", T0);
  // @ts-expect-error revokePackageActiveOfferTx forbids transitioning to accepted
  await revokePackageActiveOfferTx(tx, pkg._id, "accepted", T0);
  // @ts-expect-error acceptPackageDispatchOfferTx requires TxDbAdapter (rejects non-tx DbAdapter)
  await acceptPackageDispatchOfferTx(db, pkg, user._id, T0);
  // @ts-expect-error cancelStalePendingOfferTx requires TxDbAdapter (rejects non-tx DbAdapter)
  await cancelStalePendingOfferTx(db, offer._id, T0);

  // 11. ORDER_PACKAGES cancellation requires kit/orderLifecycle.ts transactional entry (PR-13)
  // @ts-expect-error ORDER_PACKAGES forbids direct transitionDoc to cancelled_full
  await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "cancelled_full");
  // @ts-expect-error ORDER_PACKAGES forbids direct mustTransitionDoc to cancelled_made
  await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "cancelled_made");
  // @ts-expect-error ORDER_PACKAGES forbids direct transitionStatus to cancelled_full
  await transitionStatus(tx, COLLECTIONS.ORDER_PACKAGES, pkg._id, ORDER_PACKAGE_STATUS_SPEC, "making", "cancelled_made", 1);
  // @ts-expect-error reversePackageInTx requires TxDbAdapter (rejects non-tx DbAdapter)
  await reversePackageInTx(db, pkg, { toStatus: "cancelled_full", nowUtcMs: T0 });
  // @ts-expect-error splitPackageForPartialReturnTx requires TxDbAdapter (rejects non-tx DbAdapter)
  await splitPackageForPartialReturnTx(db, pkg, { returnedOrderIds: [], survivingOrderIds: [], returnedExternalIds: [], survivingExternalIds: [], returnedItems: [], survivingItems: [] }, { splitStatus: "cancelled_full", nowUtcMs: T0 });
  // @ts-expect-error cancelPackageShipmentAndStickerTx requires TxDbAdapter (rejects non-tx DbAdapter)
  await cancelPackageShipmentAndStickerTx(db, pkg, T0);

  // 12. PHOTO_REVIEWS & REVIEW_DECISIONS write boundaries (PR-11a)
  // @ts-expect-error REVIEW_DECISIONS is append-only (forbids put)
  await db.put(COLLECTIONS.REVIEW_DECISIONS, decision);
  // @ts-expect-error REVIEW_DECISIONS is append-only (forbids atomicUpdate)
  await db.atomicUpdate(COLLECTIONS.REVIEW_DECISIONS, decision._id, () => true, (d) => d);
  // @ts-expect-error REVIEW_DECISIONS is append-only (forbids remove)
  await db.remove(COLLECTIONS.REVIEW_DECISIONS, decision._id);
  // @ts-expect-error REVIEW_DECISIONS is append-only in tx (forbids tx.put)
  await tx.put(COLLECTIONS.REVIEW_DECISIONS, decision);
  // @ts-expect-error PHOTO_REVIEWS forbids generic transitionDoc
  await transitionDoc(tx, COLLECTIONS.PHOTO_REVIEWS, review, "approved");
  // @ts-expect-error PHOTO_REVIEWS forbids generic mustTransitionDoc
  await mustTransitionDoc(tx, COLLECTIONS.PHOTO_REVIEWS, review, "rejected");
  // @ts-expect-error PHOTO_REVIEWS forbids generic transitionStatus
  await transitionStatus(tx, COLLECTIONS.PHOTO_REVIEWS, review._id, PHOTO_REVIEW_STATUS_SPEC, "pending", "approved", 1);
  // @ts-expect-error insertPhotoReviewTx requires TxDbAdapter
  await insertPhotoReviewTx(db, review);
  // @ts-expect-error transitionPhotoReviewTx requires TxDbAdapter
  await transitionPhotoReviewTx(db, review, "approved", undefined, T0);

  // 13. PAYMENTS is state-machine controlled (PR-12a)
  // @ts-expect-error PAYMENTS forbids direct put
  await db.put(COLLECTIONS.PAYMENTS, pay);
  // @ts-expect-error PAYMENTS forbids direct tx.put
  await tx.put(COLLECTIONS.PAYMENTS, pay);
  // @ts-expect-error PAYMENTS forbids direct atomicUpdate
  await db.atomicUpdate(COLLECTIONS.PAYMENTS, pay._id, () => true, (p) => ({ ...p, status: "paid" }));
  // @ts-expect-error PAYMENTS forbids direct tx.atomicUpdate
  await tx.atomicUpdate(COLLECTIONS.PAYMENTS, pay._id, () => true, (p) => ({ ...p, status: "closed" }));
  // @ts-expect-error PAYMENTS forbids direct remove
  await db.remove(COLLECTIONS.PAYMENTS, pay._id);
  // @ts-expect-error atomicPatchStateDoc forbids mutating PAYMENTS.status
  await atomicPatchStateDoc(db, COLLECTIONS.PAYMENTS, pay._id, () => true, () => ({ status: "paid" }));

  // 14. SETTLEMENT_BATCHES is state-machine controlled & tx-only status transition (PR-09b)
  // @ts-expect-error SETTLEMENT_BATCHES forbids direct put
  await db.put(COLLECTIONS.SETTLEMENT_BATCHES, batch);
  // @ts-expect-error SETTLEMENT_BATCHES forbids direct tx.put
  await tx.put(COLLECTIONS.SETTLEMENT_BATCHES, batch);
  // @ts-expect-error SETTLEMENT_BATCHES forbids direct atomicUpdate
  await db.atomicUpdate(COLLECTIONS.SETTLEMENT_BATCHES, batch._id, () => true, (b) => ({ ...b, status: "paid" }));
  // @ts-expect-error SETTLEMENT_BATCHES forbids direct tx.atomicUpdate
  await tx.atomicUpdate(COLLECTIONS.SETTLEMENT_BATCHES, batch._id, () => true, (b) => ({ ...b, status: "voided" }));
  // @ts-expect-error SETTLEMENT_BATCHES forbids direct remove
  await db.remove(COLLECTIONS.SETTLEMENT_BATCHES, batch._id);
  // @ts-expect-error atomicPatchStateDoc forbids mutating SETTLEMENT_BATCHES.status
  await atomicPatchStateDoc(db, COLLECTIONS.SETTLEMENT_BATCHES, batch._id, () => true, () => ({ status: "paid" }));
  // @ts-expect-error transitionSettlementBatchStatus requires TxDbAdapter (rejects non-tx DbAdapter)
  await transitionSettlementBatchStatus(db, batch._id, "confirming", () => true);

  // @ts-expect-error PR-16a: requestMpBuyerRefund forbids logistics_loss
  await requestMpBuyerRefund(db, { orderId: ord._id, buyerUserId: user._id, reason: "x", trigger: "logistics_loss" });
  // @ts-expect-error PR-16a: requestMpBuyerRefund forbids pilot_deposit
  await requestMpBuyerRefund(db, { orderId: ord._id, buyerUserId: user._id, reason: "x", trigger: "pilot_deposit" });
  // @ts-expect-error PR-16a: requestMpBuyerRefund forbids unknown trigger
  await requestMpBuyerRefund(db, { orderId: ord._id, buyerUserId: user._id, reason: "x", trigger: "arbitrary_trigger" });
  // @ts-expect-error PR-16a: buyer.requestRefund contract forbids logistics_loss
  const _badReqLoss: CloudActionInput<"buyer.requestRefund"> = { orderId: ord._id, trigger: "logistics_loss" };
  // @ts-expect-error PR-16a: buyer.requestRefund contract forbids pilot_deposit
  const _badReqDeposit: BuyerContractMap["buyer.requestRefund"]["req"] = { orderId: ord._id, trigger: "pilot_deposit" };
  const _okBuyerTrigger: BuyerRefundTrigger = BUYER_REFUND_TRIGGERS[0];
  const _okReq: CloudActionInput<"buyer.requestRefund"> = { orderId: ord._id, trigger: _okBuyerTrigger };
  await requestMpBuyerRefund(db, { orderId: ord._id, buyerUserId: user._id, reason: "ok", trigger: _okBuyerTrigger });
  void [_badReqLoss, _badReqDeposit, _okReq];

  // 15. ExternalOrderIndexWriteDoc rejects legacy/conflicting shapes while ExternalOrderIndexDoc preserves legacy reads (BP14-D8)
  const extIdxId = asExternalOrderIndexId("douyin_online:DY_D8_1");
  const resaleRefId = asRefundId("ref_d8_1");
  const legacyExtIdx: ExternalOrderIndexDoc = { _id: extIdxId, orderId: ord._id, packageId: pkg._id, createdAt: T0 };
  const okFulfillIdx: FulfillmentExternalOrderIndex = { _id: extIdxId, orderId: ord._id, packageId: pkg._id, parentExternalOrderId: "DY_D8_P", indexPurpose: "fulfillment", createdAt: T0 };
  const okResaleIdx: ResaleDedupExternalOrderIndex = { _id: extIdxId, orderId: ord._id, packageId: pkg._id, indexPurpose: "resale_dedup", returnStationResale: true, resaleRefundId: resaleRefId, createdAt: T0 };
  const okWriteUnion: ExternalOrderIndexWriteDoc[] = [okFulfillIdx, okResaleIdx];
  const legacyAsRead: ExternalOrderIndexDoc[] = [legacyExtIdx, okFulfillIdx, okResaleIdx];
  void [classifyExternalOrderIndex(legacyExtIdx), classifyExternalOrderIndex(okFulfillIdx), classifyExternalOrderIndex(okResaleIdx), okWriteUnion, legacyAsRead];
  // @ts-expect-error BP14-D8: ExternalOrderIndexWriteDoc rejects legacy record omitting indexPurpose
  await tx.insert<ExternalOrderIndexWriteDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, legacyExtIdx);
  // @ts-expect-error BP14-D8: FulfillmentExternalOrderIndex forbids returnStationResale: true
  const _badExt1: ExternalOrderIndexWriteDoc = { _id: extIdxId, orderId: ord._id, packageId: pkg._id, indexPurpose: "fulfillment", returnStationResale: true, createdAt: T0 };
  // @ts-expect-error BP14-D8: FulfillmentExternalOrderIndex forbids returnStationResale: false
  const _badExt2: ExternalOrderIndexWriteDoc = { _id: extIdxId, orderId: ord._id, packageId: pkg._id, indexPurpose: "fulfillment", returnStationResale: false, createdAt: T0 };
  // @ts-expect-error BP14-D8: FulfillmentExternalOrderIndex forbids resaleRefundId
  const _badExt3: ExternalOrderIndexWriteDoc = { _id: extIdxId, orderId: ord._id, packageId: pkg._id, indexPurpose: "fulfillment", resaleRefundId: resaleRefId, createdAt: T0 };
  // @ts-expect-error BP14-D8: ResaleDedupExternalOrderIndex requires resaleRefundId
  const _badExt4: ExternalOrderIndexWriteDoc = { _id: extIdxId, orderId: ord._id, packageId: pkg._id, indexPurpose: "resale_dedup", returnStationResale: true, createdAt: T0 };
  // @ts-expect-error BP14-D8: ResaleDedupExternalOrderIndex requires returnStationResale: true
  const _badExt5: ExternalOrderIndexWriteDoc = { _id: extIdxId, orderId: ord._id, packageId: pkg._id, indexPurpose: "resale_dedup", returnStationResale: false, resaleRefundId: resaleRefId, createdAt: T0 };
  // @ts-expect-error BP14-D8: ResaleDedupExternalOrderIndex forbids parentExternalOrderId
  const _badExt6: ExternalOrderIndexWriteDoc = { _id: extIdxId, orderId: ord._id, packageId: pkg._id, parentExternalOrderId: "DY_D8_P", indexPurpose: "resale_dedup", returnStationResale: true, resaleRefundId: resaleRefId, createdAt: T0 };
  // @ts-expect-error BP14-D8: tx.put<ExternalOrderIndexWriteDoc> rejects widened ExternalOrderIndexDoc
  await tx.put<ExternalOrderIndexWriteDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, legacyExtIdx);
  // @ts-expect-error BP14-D8: resale_dedup cannot omit returnStationResale
  const _badExt7: ExternalOrderIndexWriteDoc = { _id: extIdxId, orderId: ord._id, packageId: pkg._id, indexPurpose: "resale_dedup", resaleRefundId: resaleRefId, createdAt: T0 };
  // @ts-expect-error BP14-D8: single-member fulfillment insert rejects returnStationResale: true
  await tx.insert<FulfillmentExternalOrderIndex>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: extIdxId, orderId: ord._id, packageId: pkg._id, indexPurpose: "fulfillment", returnStationResale: true, createdAt: T0 });
  // @ts-expect-error BP14-D8: single-member fulfillment put rejects resaleRefundId
  await tx.put<FulfillmentExternalOrderIndex>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: extIdxId, orderId: ord._id, packageId: pkg._id, indexPurpose: "fulfillment", resaleRefundId: resaleRefId, createdAt: T0 });
  // @ts-expect-error BP14-D8: single-member resale_dedup insert rejects parentExternalOrderId
  await tx.insert<ResaleDedupExternalOrderIndex>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: extIdxId, orderId: ord._id, packageId: pkg._id, parentExternalOrderId: "DY_D8_P", indexPurpose: "resale_dedup", returnStationResale: true, resaleRefundId: resaleRefId, createdAt: T0 });
  // @ts-expect-error BP14-D8: single-member resale_dedup put requires resaleRefundId
  await tx.put<ResaleDedupExternalOrderIndex>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: extIdxId, orderId: ord._id, packageId: pkg._id, indexPurpose: "resale_dedup", returnStationResale: true, createdAt: T0 });
  const _insFulfillRet: Promise<{ inserted: boolean; doc?: FulfillmentExternalOrderIndex }> = insertFulfillmentExternalOrderIndex(tx, { externalOrderId: "DY_D8_1", orderId: ord._id, packageId: pkg._id, createdAt: T0 });
  const _rebindRet: Promise<FulfillmentExternalOrderIndex | null> = rebindFulfillmentExternalOrderIndexTx(tx, { externalOrderId: "DY_D8_1", packageId: pkg._id });
  const _claimResaleRet: Promise<ResaleDedupExternalOrderIndex> = claimResaleDedupExternalOrderIndexTx(tx, { externalOrderId: "DY_D8_1", orderId: ord._id, packageId: pkg._id, resaleRefundId: resaleRefId, createdAt: T0, onExistingFulfillment: async () => undefined });
  void [_badExt1, _badExt2, _badExt3, _badExt4, _badExt5, _badExt6, _badExt7, _insFulfillRet, _rebindRet, _claimResaleRet];

  // Positive proofs: other legal ORDER_PACKAGES transitions remain allowed at compile time
  await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "waiting_dispatch");
  await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "returned");
  await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold");

  // Positive proofs: valid subtypes, config lock docs, readable cronJob_*, append-only insert, indexed orderBy, branded get, and TxDbAdapter literal
  const _stockRead: WeaverStockDoc | null = await db.get(COLLECTIONS.WEAVER_STOCK, stock._id);
  const _txStockRead: WeaverStockDoc | null = await tx.get(COLLECTIONS.WEAVER_STOCK, stock._id);
  const _isTx: true = tx.isTransaction;
  const _alert: AlertTicketDoc | null = await db.get<AlertTicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_1"));
  const _cfg: SystemConfigDoc | null = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "dispatch");
  const _cronRead: SystemConfigDoc | null = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dispatchTick");
  const _txCronRead: SystemConfigDoc | null = await tx.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dispatchTick");
  await db.put(COLLECTIONS.CONFIG, { _id: "dispatch", value: { offerWindowMin: 60 }, updatedAt: T0 });
  const _lock: { _id: string; activeBatchId?: string } | null = await db.get<{ _id: string; activeBatchId?: string }>(COLLECTIONS.CONFIG, "settlementLock");
  const _typedOrder: OrderDoc | null = await db.get(COLLECTIONS.ORDERS, ord._id);
  const _ordered = await db.findWhere(COLLECTIONS.ORDERS, { status: "paid" }, undefined, { orderBy: { field: "createdAt", direction: "desc" } });
  await db.insert(COLLECTIONS.LEDGER_ENTRIES, entry);
  await db.insert(COLLECTIONS.AUDIT_LOG, audit);
  void [_isTx, _alert, _cfg, _cronRead, _txCronRead, _lock, _typedOrder, _ordered, _stockRead, _txStockRead];
}
void _compileTimeNegativeProofs;

test("PACKAGE_STATUS_GROUPS has frozen non-empty valid status arrays covering all workflow queries", () => {
  const validStates = new Set<string>(Object.keys(ORDER_PACKAGE_STATUS_SPEC));
  const entries = Object.entries(PACKAGE_STATUS_GROUPS);
  assert.ok(entries.length >= 13, `Expected at least 13 status groups, got ${entries.length}`);
  assert.equal(Object.isFrozen(PACKAGE_STATUS_GROUPS), true);
  for (const [name, statuses] of entries) {
    assert.ok(Array.isArray(statuses) && statuses.length > 0, `PACKAGE_STATUS_GROUPS.${name} must be non-empty`);
    assert.equal(Object.isFrozen(statuses), true, `PACKAGE_STATUS_GROUPS.${name} must be frozen`);
    const seen = new Set<string>();
    for (const st of statuses) {
      assert.ok(validStates.has(st), `Invalid OrderPackageStatus "${st}" in PACKAGE_STATUS_GROUPS.${name}`);
      assert.equal(seen.has(st), false, `Duplicate status "${st}" in PACKAGE_STATUS_GROUPS.${name}`);
      seen.add(st);
    }
  }
});

test("Typed DbAdapter infers doc types when <T> is omitted and executes transactions safely", async () => {
  const db: DbAdapter = new InMemoryDb();
  const weaver = mkWeaver("usr_typed_1", { phone: "13955550001" });
  await db.insert(COLLECTIONS.USERS, weaver);

  const fetchedUser = await db.get(COLLECTIONS.USERS, asUserId("usr_typed_1"));
  assert.equal(fetchedUser?.phone, "13955550001");

  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_pkg_typed_1"));
  const pkg: OrderPackageDoc = mkPkg("pkg_typed_1", { assignedWeaverId: "usr_typed_1", status: "making" });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, pkg);

  const activePkgs = await db.findWhere(COLLECTIONS.ORDER_PACKAGES, {
    assignedWeaverId: asUserId("usr_typed_1"),
    status: { $in: PACKAGE_STATUS_GROUPS.WEAVER_PRE_SHIP_ACTIVE },
  });
  assert.equal(activePkgs.length, 1);
  assert.equal(activePkgs[0]?.assignedWeaverId, "usr_typed_1");

  const entry: LedgerEntryDoc = {
    _id: asLedgerEntryId("adj:typed_guard_1"),
    eventType: "adjustment",
    bizId: "pkg_typed_1",
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(100), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: "usr_typed_1", debitFen: ZERO_FEN, creditFen: asFen(100) },
    ],
    memo: "typed guard test",
    createdAt: T0,
  };
  const account: WeaverAccountDoc = {
    _id: weaverAccountId(asUserId("usr_typed_1")),
    userId: asUserId("usr_typed_1"),
    yarnPoolBalanceFen: ZERO_FEN,
    payableBalanceFen: asFen(100),
    depositFen: ZERO_FEN,
    version: 1,
    updatedAt: T0,
  };
  const txInserted = await db.transaction(async (tx) => {
    const insideUser = await tx.get(COLLECTIONS.USERS, asUserId("usr_typed_1"));
    assert.equal(tx.isTransaction, true);
    assert.equal(insideUser?.phone, "13955550001");
    await tx.put(COLLECTIONS.WEAVER_ACCOUNTS, account);
    return tx.insert(COLLECTIONS.LEDGER_ENTRIES, entry);
  });
  assert.equal(txInserted.inserted, true);
  const storedEntry = await db.get(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId("adj:typed_guard_1"));
  assert.equal(storedEntry?.bizId, "pkg_typed_1");
});

test("Runtime B10/B11/B13 guards enforce state-table put/remove ban, index-only queries, and append-only immutability on InMemoryDb, tx, and WxCloudDbAdapter", async () => {
  const mem = new InMemoryDb();
  const wx = new WxCloudDbAdapter(makeMockWxDb(mem));
  const pkg = mkPkg("pkg_rt_guard_1", { status: "making" });
  const ord = mkOrder("ord_pkg_rt_guard_1");
  await mem.insert(COLLECTIONS.ORDERS, ord);
  await mem.insert(COLLECTIONS.ORDER_PACKAGES, pkg);
  const entry: LedgerEntryDoc = {
    _id: asLedgerEntryId("adj:rt_guard_1"),
    eventType: "adjustment",
    bizId: "pkg_rt_guard_1",
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(100), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: "usr_rt_1", debitFen: ZERO_FEN, creditFen: asFen(100) },
    ],
    memo: "runtime guard test",
    createdAt: T0,
  };
  const audit: AuditLogDoc = { _id: "aud_rt_1" as AuditLogId, action: "test", actorUserId: "usr_admin", summary: "runtime guard test", createdAt: T0 };

  for (const adapter of [mem, wx] as const) {
    await assert.rejects(
      () => (adapter as any).put(COLLECTIONS.ORDER_PACKAGES, pkg),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (adapter as any).remove(COLLECTIONS.ORDER_PACKAGES, pkg._id),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (adapter as any).findWhere(COLLECTIONS.ORDERS, { status: "paid", unindexedField: 1 }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
    await assert.rejects(
      () => (adapter as any).findWhere(COLLECTIONS.ORDERS, { status: "paid" }, undefined, { orderBy: { field: "unindexedField.nested", direction: "asc" } }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
    await assert.rejects(
      () => (adapter as any).put(COLLECTIONS.LEDGER_ENTRIES, entry),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (adapter as any).remove(COLLECTIONS.LEDGER_ENTRIES, entry._id),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (adapter as any).atomicUpdate(COLLECTIONS.LEDGER_ENTRIES, entry._id, () => true, (d: any) => d),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (adapter as any).put(COLLECTIONS.AUDIT_LOG, audit),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (adapter as any).remove(COLLECTIONS.AUDIT_LOG, audit._id),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (adapter as any).atomicUpdate(COLLECTIONS.AUDIT_LOG, audit._id, () => true, (d: any) => d),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
  }

  await mem.transaction(async (tx) => {
    await assert.rejects(
      () => (tx as any).put(COLLECTIONS.ORDER_PACKAGES, pkg),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (tx as any).remove(COLLECTIONS.ORDER_PACKAGES, pkg._id),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (tx as any).put(COLLECTIONS.LEDGER_ENTRIES, entry),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (tx as any).atomicUpdate(COLLECTIONS.LEDGER_ENTRIES, entry._id, () => true, (d: any) => d),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (casPatchDoc as any)(tx, COLLECTIONS.ORDER_PACKAGES, pkg, { status: "making" }, T0),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
  });

  const emptyMem = new InMemoryDb();
  await assert.rejects(
    () => (emptyMem as any).findWhere(COLLECTIONS.ORDERS, { status: "paid", unindexedField: 1 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );
});

test("Runtime PR-05 lease guard rejects direct insert/put/atomicUpdate/remove on cronJob_* and dispatchTickLock across InMemoryDb, tx, WxCloudDbAdapter, and mergeSystemConfig", async () => {
  const mem = new InMemoryDb();
  const wx = new WxCloudDbAdapter(makeMockWxDb(mem));
  const guardedKeys = ["cronJob_dispatchTick", "cronJob_fiveMinuteWatchdog", "dispatchTickLock"] as const;

  for (const key of guardedKeys) {
    const fakeDoc: SystemConfigDoc = { _id: key, value: { status: "succeeded" }, updatedBy: "system_cron", updatedAt: T0 };
    for (const adapter of [mem, wx] as const) {
      await assert.rejects(
        () => (adapter as any).insert(COLLECTIONS.CONFIG, fakeDoc),
        (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
      );
      await assert.rejects(
        () => (adapter as any).put(COLLECTIONS.CONFIG, fakeDoc),
        (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
      );
      await assert.rejects(
        () => (adapter as any).atomicUpdate(COLLECTIONS.CONFIG, key, () => true, (d: any) => d),
        (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
      );
      await assert.rejects(
        () => (adapter as any).remove(COLLECTIONS.CONFIG, key),
        (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
      );
    }
    await mem.transaction(async (tx) => {
      await assert.rejects(
        () => (tx as any).insert(COLLECTIONS.CONFIG, fakeDoc),
        (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
      );
      await assert.rejects(
        () => (tx as any).put(COLLECTIONS.CONFIG, fakeDoc),
        (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
      );
      await assert.rejects(
        () => (tx as any).atomicUpdate(COLLECTIONS.CONFIG, key, () => true, (d: any) => d),
        (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
      );
      await assert.rejects(
        () => (tx as any).remove(COLLECTIONS.CONFIG, key),
        (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
      );
    });
    await assert.rejects(
      () => mergeSystemConfig(mem, key, { status: "succeeded" }, T0, undefined, "system_cron"),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
  }
});

test("Runtime PR-10a WEAVER_STOCK guard rejects direct put/atomicUpdate/remove and forged/duplicate stock capability across InMemoryDb, tx, and WxCloudDbAdapter", async () => {
  const mem = new InMemoryDb();
  const wx = new WxCloudDbAdapter(makeMockWxDb(mem));
  const stock = mkStock("usr_rt_stock_1", "TZ-SASA-01", { availableQty: 1 });
  await mem.insert(COLLECTIONS.WEAVER_STOCK, stock);

  for (const adapter of [mem, wx] as const) {
    await assert.rejects(
      () => (adapter as any).put(COLLECTIONS.WEAVER_STOCK, stock),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (adapter as any).atomicUpdate(COLLECTIONS.WEAVER_STOCK, stock._id, () => true, (d: any) => d),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (adapter as any).remove(COLLECTIONS.WEAVER_STOCK, stock._id),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
  }

  await mem.transaction(async (tx) => {
    await assert.rejects(
      () => (tx as any).put(COLLECTIONS.WEAVER_STOCK, stock),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (tx as any).atomicUpdate(COLLECTIONS.WEAVER_STOCK, stock._id, () => true, (d: any) => d),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => (tx as any).remove(COLLECTIONS.WEAVER_STOCK, stock._id),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
  });

  assert.throws(
    () => claimStockLockCapability(),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );
  await assert.rejects(
    () => atomicMutateWeaverStockDoc({} as any, mem, stock._id, () => true, (c) => c),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );
});

test("Runtime PR-10b DISPATCH_OFFERS guard rejects generic transitionStatus bypass, non-tx calls, stale-round revocation, and live-offer stale cancel", async () => {
  const mem = new InMemoryDb();
  const w1 = mkWeaver("usr_rt_off_1", { phone: "13955551001" });
  const w2 = mkWeaver("usr_rt_off_2", { phone: "13955551002" });
  const ord = mkOrder("ord_rt_off_1");
  const pkg = mkPkg("pkg_rt_off_1", { orderIds: [ord._id], status: "offered", assignedWeaverId: w2._id, attemptCount: 2 });
  const off1 = mkOffer(dispatchOfferId(pkg._id, 1), pkg._id, w1._id, { attemptNo: 1, status: "rejected", respondedAt: T0 - 1000 });
  const off2 = mkOffer(dispatchOfferId(pkg._id, 2), pkg._id, w2._id, { attemptNo: 2, status: "pending", expireAt: T0 + HOUR_MS });
  await mem.insert(COLLECTIONS.USERS, w1);
  await mem.insert(COLLECTIONS.USERS, w2);
  await mem.insert(COLLECTIONS.ORDERS, ord);
  await mem.insert(COLLECTIONS.ORDER_PACKAGES, pkg);
  await mem.insert(COLLECTIONS.DISPATCH_OFFERS, off1);
  await mem.insert(COLLECTIONS.DISPATCH_OFFERS, off2);

  await assert.rejects(
    () => (transitionStatus as any)(mem, COLLECTIONS.DISPATCH_OFFERS, off2._id, DISPATCH_OFFER_STATUS_SPEC, "pending", "cancelled", 1, undefined, T0),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );
  await assert.rejects(
    () => revokePackageActiveOfferTx(mem as unknown as TxDbAdapter, pkg._id, "cancelled", T0),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );
  await assert.rejects(
    () => acceptPackageDispatchOfferTx(mem as unknown as TxDbAdapter, pkg, w2._id, T0),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );
  await assert.rejects(
    () => cancelStalePendingOfferTx(mem as unknown as TxDbAdapter, off2._id, T0),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );

  await mem.transaction(async (tx) => {
    const staleRevoke = await revokePackageActiveOfferTx(tx, pkg._id, "cancelled", T0, { expectedAttemptNo: 1 });
    assert.equal(staleRevoke.revoked, false);
    const liveStaleCancel = await cancelStalePendingOfferTx(tx, off2._id, T0);
    assert.equal(liveStaleCancel.cancelled, false);
  });
  assert.equal((await mem.get(COLLECTIONS.DISPATCH_OFFERS, off2._id))?.status, "pending");
  assert.equal((await mem.get(COLLECTIONS.DISPATCH_OFFERS, off1._id))?.status, "rejected");
});

test("Runtime PR-11a guards enforce REVIEW_DECISIONS append-only immutability and PHOTO_REVIEWS transactional entry across InMemoryDb, tx, and WxCloudDbAdapter", async () => {
  const mem = new InMemoryDb();
  const wx = new WxCloudDbAdapter(makeMockWxDb(mem));
  const rev = mkReview("rev_rt_11a", { targetId: "pkg_rt_11a", weaverId: "usr_w_rt_11a" });
  const dec: ReviewDecisionDoc = {
    _id: reviewDecisionId(rev._id, asReviewerAccountId("revacc_rt_1")),
    reviewId: asPhotoReviewId(rev._id),
    reviewerId: asReviewerAccountId("revacc_rt_1"),
    reviewerName: "审员",
    verdict: "pass",
    partTags: [],
    dwellMs: 2500,
    createdAt: T0,
  };
  await mem.insert(COLLECTIONS.PHOTO_REVIEWS, rev);
  await mem.insert(COLLECTIONS.REVIEW_DECISIONS, dec);

  for (const adapter of [mem, wx] as const) {
    await assert.rejects(() => (adapter as any).put(COLLECTIONS.REVIEW_DECISIONS, dec), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (adapter as any).atomicUpdate(COLLECTIONS.REVIEW_DECISIONS, dec._id, () => true, (d: any) => d), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (adapter as any).remove(COLLECTIONS.REVIEW_DECISIONS, dec._id), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  }
  await assert.rejects(
    () => (transitionStatus as any)(mem, COLLECTIONS.PHOTO_REVIEWS, rev._id, PHOTO_REVIEW_STATUS_SPEC, "pending", "approved", 1, undefined, T0),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN,
  );
  await assert.rejects(
    () => insertPhotoReviewTx(mem as unknown as TxDbAdapter, rev),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN,
  );
  await assert.rejects(
    () => transitionPhotoReviewTx(mem as unknown as TxDbAdapter, rev, "approved", undefined, T0),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN,
  );
});

test("Runtime PR-12a PAYMENTS guard rejects direct put/remove/status atomicUpdate across InMemoryDb, tx, and WxCloudDbAdapter and enforces PAYMENT_STATUS_SPEC", async () => {
  const mem = new InMemoryDb();
  const wx = new WxCloudDbAdapter(makeMockWxDb(mem));
  const pay = mkPayment("ord_rt_12a", { status: "init" });
  await mem.insert(COLLECTIONS.PAYMENTS, pay);

  for (const adapter of [mem, wx] as const) {
    await assert.rejects(() => (adapter as any).put(COLLECTIONS.PAYMENTS, pay), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (adapter as any).remove(COLLECTIONS.PAYMENTS, pay._id), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (adapter as any).atomicUpdate(COLLECTIONS.PAYMENTS, pay._id, () => true, (p: PaymentDoc) => ({ ...p, status: "paid" })), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (atomicPatchStateDoc as any)(adapter, COLLECTIONS.PAYMENTS, pay._id, () => true, () => ({ status: "paid" })), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  }
  await mem.transaction(async (tx) => {
    await assert.rejects(() => (tx as any).put(COLLECTIONS.PAYMENTS, pay), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (tx as any).atomicUpdate(COLLECTIONS.PAYMENTS, pay._id, () => true, (p: PaymentDoc) => ({ ...p, status: "paid" })), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  });

  // Legal transitions init -> paid -> closed work, while illegal paid -> init throws INVALID_STATE_TRANSITION
  assert.equal((await transitionPaymentStatus(mem, pay._id, "paid", (c) => c.status === "init", () => ({ wxTransactionId: "WX_RT_12A", paidAt: T0 }))).updated, true);
  await assert.rejects(
    () => transitionPaymentStatus(mem, pay._id, "init", () => true),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  assert.equal((await transitionPaymentStatus(mem, pay._id, "closed", (c) => c.status === "paid")).updated, true);
  assert.equal((await transitionPaymentStatus(mem, pay._id, "init", (c) => c.status === "closed")).updated, true);
});

test("Runtime PR-09b SETTLEMENT_BATCHES guard rejects direct put/remove/status atomicUpdate/non-tx transition across InMemoryDb, tx, and WxCloudDbAdapter and enforces SETTLEMENT_BATCH_STATUS_SPEC", async () => {
  const mem = new InMemoryDb();
  const wx = new WxCloudDbAdapter(makeMockWxDb(mem));
  const batch1: SettlementBatchDoc = {
    _id: asSettlementBatchId("batch_rt_09b_1"),
    batchDate: "20261220",
    payeeCount: 1,
    totalAmountFen: asFen(2800),
    items: [],
    status: "exported",
    createdAt: T0,
  };
  const batch2: SettlementBatchDoc = { ...batch1, _id: asSettlementBatchId("batch_rt_09b_2") };
  await mem.insert(COLLECTIONS.SETTLEMENT_BATCHES, batch1);
  await mem.insert(COLLECTIONS.SETTLEMENT_BATCHES, batch2);

  for (const adapter of [mem, wx] as const) {
    await assert.rejects(() => (adapter as any).put(COLLECTIONS.SETTLEMENT_BATCHES, batch1), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (adapter as any).remove(COLLECTIONS.SETTLEMENT_BATCHES, batch1._id), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (adapter as any).atomicUpdate(COLLECTIONS.SETTLEMENT_BATCHES, batch1._id, () => true, (b: SettlementBatchDoc) => ({ ...b, status: "paid" })), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (atomicPatchStateDoc as any)(adapter, COLLECTIONS.SETTLEMENT_BATCHES, batch1._id, () => true, () => ({ status: "paid" })), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => transitionSettlementBatchStatus(adapter as unknown as TxDbAdapter, batch1._id, "confirming", () => true), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (transitionStatus as any)(adapter, COLLECTIONS.SETTLEMENT_BATCHES, batch1._id, { exported: ["paid"] }, "exported", "paid", undefined), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (atomicSpecValidatedTransition as any)(adapter, COLLECTIONS.SETTLEMENT_BATCHES, batch1._id, () => true, (b: SettlementBatchDoc) => ({ ...b, confirmLeaseOwner: undefined })), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  }
  await mem.transaction(async (tx) => {
    await assert.rejects(() => (tx as any).put(COLLECTIONS.SETTLEMENT_BATCHES, batch1), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (tx as any).remove(COLLECTIONS.SETTLEMENT_BATCHES, batch1._id), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (tx as any).atomicUpdate(COLLECTIONS.SETTLEMENT_BATCHES, batch1._id, () => true, (b: SettlementBatchDoc) => ({ ...b, status: "voided" })), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    // Illegal exported -> paid direct skip must throw INVALID_STATE_TRANSITION
    await assert.rejects(() => transitionSettlementBatchStatus(tx, batch1._id, "paid", () => true), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
    // Legal exported -> confirming
    assert.equal((await transitionSettlementBatchStatus(tx, batch1._id, "confirming", (b) => b.status === "exported", () => ({ confirmingAt: T0, confirmLeaseOwner: "l1", confirmLeaseExpiresAt: T0 + 1000 }))).updated, true);
  });
  // Clearing lease via WxCloudDbAdapter must actually remove optional lease fields (not retain stale values)
  const wxCleared = await atomicPatchStateDoc(wx, COLLECTIONS.SETTLEMENT_BATCHES, batch1._id, (b) => b.confirmLeaseOwner === "l1", () => ({ confirmLeaseOwner: undefined, confirmLeaseExpiresAt: undefined }));
  assert.equal(wxCleared.updated, true);
  assert.equal((await wx.get(COLLECTIONS.SETTLEMENT_BATCHES, batch1._id))?.confirmLeaseOwner, undefined);
  assert.equal((await wx.get(COLLECTIONS.SETTLEMENT_BATCHES, batch1._id))?.confirmLeaseExpiresAt, undefined);
  await mem.transaction(async (tx) => {
    assert.equal((await transitionSettlementBatchStatus(tx, batch1._id, "paid", (b) => b.status === "confirming", () => ({ paidAt: T0 + 100, confirmLeaseOwner: undefined, confirmLeaseExpiresAt: undefined }))).updated, true);
    // Paid is strictly terminal
    await assert.rejects(() => transitionSettlementBatchStatus(tx, batch1._id, "voided", () => true), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
    await assert.rejects(() => transitionSettlementBatchStatus(tx, batch1._id, "confirming", () => true), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
    // Legal exported -> voided, and voided is strictly terminal
    assert.equal((await transitionSettlementBatchStatus(tx, batch2._id, "voided", (b) => b.status === "exported", () => ({ voidedAt: T0, voidReason: "test" }))).updated, true);
    await assert.rejects(() => transitionSettlementBatchStatus(tx, batch2._id, "confirming", () => true), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  });
  // Clearing non-empty lease fields via wx.transaction transitionSettlementBatchStatus must remove them (not retain stale values)
  const batch3: SettlementBatchDoc = {
    ...batch1,
    _id: asSettlementBatchId("batch_rt_09b_3"),
    payeeCount: 0,
    totalAmountFen: ZERO_FEN,
    items: [],
    status: "confirming",
    confirmingAt: T0,
    confirmLeaseOwner: "l_wx_tx",
    confirmLeaseExpiresAt: T0 + 5000,
  };
  await mem.insert(COLLECTIONS.SETTLEMENT_BATCHES, batch3);
  const wxTxPaid = await wx.transaction((tx) =>
    transitionSettlementBatchStatus(
      tx,
      batch3._id,
      "paid",
      (b) => b.status === "confirming" && b.confirmLeaseOwner === "l_wx_tx",
      () => ({ paidAt: T0 + 100, confirmLeaseOwner: undefined, confirmLeaseExpiresAt: undefined }),
    ),
  );
  assert.equal(wxTxPaid.updated, true);
  const batch3After = await wx.get(COLLECTIONS.SETTLEMENT_BATCHES, batch3._id);
  assert.equal(batch3After?.status, "paid");
  assert.equal(batch3After?.confirmLeaseOwner, undefined);
  assert.equal(batch3After?.confirmLeaseExpiresAt, undefined);
  assert.equal(batch3After !== null && Object.hasOwn(batch3After, "confirmLeaseOwner"), false);
  assert.equal(batch3After !== null && Object.hasOwn(batch3After, "confirmLeaseExpiresAt"), false);
});

test("Runtime BP14-D8 ExternalOrderIndex writers emit canonical discriminated shapes while classifyExternalOrderIndex keeps legacy reads", async () => {
  const mem = new InMemoryDb();
  const ord = mkOrder("ord_rt_d8");
  const pkg = mkPkg("pkg_rt_d8", { orderIds: [ord._id] });
  const pkg2 = mkPkg("pkg_rt_d8_2", { orderIds: [ord._id], status: "cancelled_full" });
  await mem.insert(COLLECTIONS.ORDERS, ord);
  await mem.insert(COLLECTIONS.ORDER_PACKAGES, pkg);
  await mem.insert(COLLECTIONS.ORDER_PACKAGES, pkg2);
  const legacy: ExternalOrderIndexDoc = {
    _id: asExternalOrderIndexId("douyin_online:DY_RT_D8_LEG"),
    orderId: ord._id,
    packageId: pkg._id,
    parentExternalOrderId: "DY_RT_D8_P",
    returnStationResale: false,
    createdAt: T0,
  };
  await mem.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, legacy);
  assert.equal(classifyExternalOrderIndex(legacy).kind, "fulfillment");

  const ins = await insertFulfillmentExternalOrderIndex(mem, {
    externalOrderId: "DY_RT_D8_NEW",
    orderId: ord._id,
    packageId: pkg._id,
    parentExternalOrderId: "DY_RT_D8_P2",
    createdAt: T0,
  });
  assert.equal(ins.inserted, true);
  assert.equal(ins.doc?.indexPurpose, "fulfillment");
  assert.equal(ins.doc !== undefined && Object.hasOwn(ins.doc, "returnStationResale"), false);
  assert.equal(ins.doc !== undefined && Object.hasOwn(ins.doc, "resaleRefundId"), false);

  const rebound = await mem.transaction((tx) =>
    rebindFulfillmentExternalOrderIndexTx(tx, { externalOrderId: "DY_RT_D8_LEG", packageId: pkg2._id, expectedPackageId: pkg._id }),
  );
  assert.equal(rebound?.indexPurpose, "fulfillment");
  assert.equal(rebound?.packageId, pkg2._id);
  assert.equal(rebound !== null && Object.hasOwn(rebound, "returnStationResale"), false);
  assert.equal(rebound !== null && Object.hasOwn(rebound, "resaleRefundId"), false);

  const resold = await mem.transaction((tx) =>
    claimResaleDedupExternalOrderIndexTx(tx, {
      externalOrderId: "DY_RT_D8_LEG",
      orderId: ord._id,
      packageId: pkg2._id,
      resaleRefundId: asRefundId("ref_rt_d8"),
      createdAt: T0 + 100,
      onExistingFulfillment: async () => undefined,
    }),
  );
  assert.equal(resold.indexPurpose, "resale_dedup");
  assert.equal(resold.returnStationResale, true);
  assert.equal(resold.resaleRefundId, asRefundId("ref_rt_d8"));
  assert.equal(Object.hasOwn(resold, "parentExternalOrderId"), false);
  assert.equal(classifyExternalOrderIndex(resold).kind, "resale_dedup");
});
