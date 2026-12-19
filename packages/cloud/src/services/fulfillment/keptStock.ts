import { COLLECTIONS, addAwakeHoursCst, asSkuCode, type OrderPackageDoc, type PhotoReviewDoc, type StyleDoc } from "@wxtz/shared";
import { getManyByIds, type DbAdapter, type DbReadWrite } from "../../kit/db.ts";
import { newReviewId } from "../../kit/ids.ts";
import { mustCasPatchDoc } from "../../kit/orderLifecycle.ts";
import { isRestockablePackageItem, restockFilteredItemsTx } from "../../kit/stockLock.ts";

export async function submitKeptStockQcWork(
  db: DbAdapter,
  opts: {
    pkg: OrderPackageDoc;
    baseReview: Omit<PhotoReviewDoc, "_id" | "duplicateFlag" | "requiredVotes" | "slaDeadlineAt" | "status">;
    canSkipReview: boolean;
    duplicateFlag: boolean;
    reviewSlaHours?: number;
    now: number;
  },
): Promise<{ nextStatus: "cancelled_made"; reviewId: string; duplicateFlagged: boolean }> {
  const { pkg, baseReview, canSkipReview, duplicateFlag, now } = opts;
  const revId = newReviewId();
  const slaH = typeof opts.reviewSlaHours === "number" && Number.isSafeInteger(opts.reviewSlaHours) && opts.reviewSlaHours >= 1 && opts.reviewSlaHours <= 12 ? opts.reviewSlaHours : 2;
  const styleMap = canSkipReview && !duplicateFlag
    ? await getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, [...new Set(pkg.itemsSnapshot.map((i) => i.skuCode).filter(Boolean))].map((s) => asSkuCode(s)))
    : new Map<string, StyleDoc>();
  await db.transaction(async (tx) => {
    if (canSkipReview && !duplicateFlag) {
      await tx.insert(COLLECTIONS.PHOTO_REVIEWS, {
        ...baseReview, _id: revId, duplicateFlag: false, requiredVotes: 0, slaDeadlineAt: now,
        status: "archived_skip", finalDecisionBy: "system_skip_archive", decidedAt: now,
      });
      await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)), now);
      await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, { pendingStockQcAt: undefined }, now, "入库审核状态冲突");
    } else {
      await tx.insert(COLLECTIONS.PHOTO_REVIEWS, {
        ...baseReview, _id: revId, duplicateFlag, requiredVotes: 1, slaDeadlineAt: addAwakeHoursCst(now, slaH),
        status: duplicateFlag ? "needs_admin" : "pending",
      });
    }
  });
  return { nextStatus: "cancelled_made", reviewId: revId, duplicateFlagged: duplicateFlag };
}

export async function finalizeKeptStockQcApprovalTx(tx: DbReadWrite, pkg: OrderPackageDoc, now: number): Promise<void> {
  const styleMap = await getManyByIds<StyleDoc>(tx, COLLECTIONS.STYLES, [...new Set(pkg.itemsSnapshot.map((i) => i.skuCode).filter(Boolean))].map((s) => asSkuCode(s)));
  await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)), now);
  await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, { pendingStockQcAt: undefined }, now, "入库审核状态并发变更，请重试");
}
