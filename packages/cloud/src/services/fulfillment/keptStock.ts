import { AppError, COLLECTIONS, ERROR_CODES, type OrderPackageDoc, type PhotoReviewDoc, type PhotoReviewId, type StyleDoc, type UserDoc } from "@wxtz/shared";
import { getManyByIds, type DbAdapter, type DbReadWrite } from "../../kit/db.ts";
import { isKeptStockQcPkg, mustCasPatchDoc } from "../../kit/orderLifecycle.ts";
import { isRestockablePackageItem, restockFilteredItemsTx } from "../../kit/stockLock.ts";
import { insertPhotoReviewTx } from "../../kit/transition.ts";

const isMatchingKeptStockReview = (rev: PhotoReviewDoc | null | undefined, pkgId: OrderPackageDoc["_id"]): rev is PhotoReviewDoc =>
  Boolean(rev && rev.scene === "shipment_qc" && rev.targetId === pkgId);

const isOpenKeptStockReview = (rev: PhotoReviewDoc | null | undefined, pkgId: OrderPackageDoc["_id"]): boolean =>
  isMatchingKeptStockReview(rev, pkgId) && (rev.status === "pending" || rev.status === "needs_admin");

const isApprovedKeptStockReview = (rev: PhotoReviewDoc | null | undefined, pkgId: OrderPackageDoc["_id"]): boolean =>
  isMatchingKeptStockReview(rev, pkgId) && (rev.status === "approved" || rev.status === "archived_skip");

export async function submitKeptStockQcWork(
  db: DbAdapter,
  opts: { pkg: OrderPackageDoc; reviewDoc: PhotoReviewDoc; now: number },
): Promise<{ nextStatus: "cancelled_made"; reviewId: string; duplicateFlagged: boolean }> {
  const { pkg, reviewDoc, now } = opts, isSkip = reviewDoc.status === "archived_skip";
  const [legacyOpenReviews, styleMap] = await Promise.all([
    db.findWhere<PhotoReviewDoc>(
      COLLECTIONS.PHOTO_REVIEWS,
      { targetId: pkg._id, scene: "shipment_qc", status: { $in: ["pending", "needs_admin"] } },
      undefined,
      { limit: 1 },
    ),
    isSkip
      ? getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, [...new Set(pkg.itemsSnapshot.map((i) => i.skuCode).filter(Boolean))])
      : Promise.resolve(undefined),
  ]);
  if (legacyOpenReviews.length > 0) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "该包裹已有进行中的入库审照单，请等待审核完成后再提交");
  }
  await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (
      !freshPkg
      || !isKeptStockQcPkg(freshPkg)
      || freshPkg.assignedWeaverId !== reviewDoc.weaverId
      || freshPkg.version !== pkg.version
    ) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "入库审核状态冲突");
    }
    if (isSkip) {
      const freshWeaver = await tx.get<UserDoc>(COLLECTIONS.USERS, reviewDoc.weaverId);
      if ((freshWeaver?.qcRejectCooldownOrders ?? 0) > 0) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "入库审核状态冲突");
      }
    }
    if (freshPkg.pendingStockQcReviewId) {
      const boundRev = await tx.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, freshPkg.pendingStockQcReviewId);
      if (isOpenKeptStockReview(boundRev, freshPkg._id)) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "该包裹已有进行中的入库审照单，请等待审核完成后再提交");
      }
      if (isApprovedKeptStockReview(boundRev, freshPkg._id)) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "该包裹入库审照已通过，请勿重复提交");
      }
    }
    await insertPhotoReviewTx(tx, reviewDoc, "入库审照单并发冲突");
    if (isSkip) {
      await finalizeKeptStockQcApprovalTx(tx, freshPkg, now, styleMap);
    } else {
      await mustCasPatchDoc(
        tx,
        COLLECTIONS.ORDER_PACKAGES,
        freshPkg,
        { pendingStockQcReviewId: reviewDoc._id },
        now,
        "入库审照单并发冲突",
        (cur) => isKeptStockQcPkg(cur) && cur.assignedWeaverId === reviewDoc.weaverId && cur.pendingStockQcReviewId === freshPkg.pendingStockQcReviewId,
      );
    }
  });
  return { nextStatus: "cancelled_made", reviewId: reviewDoc._id, duplicateFlagged: reviewDoc.duplicateFlag };
}

export async function finalizeKeptStockQcApprovalTx(
  tx: DbReadWrite,
  pkg: OrderPackageDoc,
  now: number,
  preloadedStyleMap?: Map<string, StyleDoc>,
  expectedReviewId?: PhotoReviewId,
): Promise<void> {
  if (expectedReviewId && pkg.pendingStockQcReviewId && pkg.pendingStockQcReviewId !== expectedReviewId) {
    const boundRev = await tx.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, pkg.pendingStockQcReviewId);
    if (isOpenKeptStockReview(boundRev, pkg._id) || isApprovedKeptStockReview(boundRev, pkg._id)) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹当前绑定的入库审照单已变更，请刷新后重试");
    }
  }
  const styleMap = preloadedStyleMap ?? (await getManyByIds<StyleDoc>(tx, COLLECTIONS.STYLES, [...new Set(pkg.itemsSnapshot.map((i) => i.skuCode).filter(Boolean))]));
  await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)), now);
  await mustCasPatchDoc(
    tx,
    COLLECTIONS.ORDER_PACKAGES,
    pkg,
    { pendingStockQcAt: undefined, pendingStockQcReviewId: undefined },
    now,
    "入库审核状态并发变更，请重试",
    (cur) => isKeptStockQcPkg(cur) && cur.pendingStockQcReviewId === pkg.pendingStockQcReviewId,
  );
}
