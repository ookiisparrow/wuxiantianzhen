import { AppError, COLLECTIONS, ERROR_CODES, type OrderPackageDoc, type PhotoReviewDoc, type StyleDoc } from "@wxtz/shared";
import { getManyByIds, type DbAdapter, type DbReadWrite } from "../../kit/db.ts";
import { isKeptStockQcPkg, mustCasPatchDoc } from "../../kit/orderLifecycle.ts";
import { isRestockablePackageItem, restockFilteredItemsTx } from "../../kit/stockLock.ts";
import { insertPhotoReviewTx } from "../../kit/transition.ts";

export async function submitKeptStockQcWork(
  db: DbAdapter,
  opts: { pkg: OrderPackageDoc; reviewDoc: PhotoReviewDoc; now: number },
): Promise<{ nextStatus: "cancelled_made"; reviewId: string; duplicateFlagged: boolean }> {
  const { pkg, reviewDoc, now } = opts, isSkip = reviewDoc.status === "archived_skip";
  const styleMap = isSkip
    ? await getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, [...new Set(pkg.itemsSnapshot.map((i) => i.skuCode).filter(Boolean))])
    : undefined;
  await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg || !isKeptStockQcPkg(freshPkg)) throw new AppError(ERROR_CODES.CAS_CONFLICT, "入库审核状态冲突");
    await insertPhotoReviewTx(tx, reviewDoc, "入库审照单并发冲突");
    if (isSkip) await finalizeKeptStockQcApprovalTx(tx, freshPkg, now, styleMap);
  });
  return { nextStatus: "cancelled_made", reviewId: reviewDoc._id, duplicateFlagged: reviewDoc.duplicateFlag };
}

export async function finalizeKeptStockQcApprovalTx(tx: DbReadWrite, pkg: OrderPackageDoc, now: number, preloadedStyleMap?: Map<string, StyleDoc>): Promise<void> {
  const styleMap = preloadedStyleMap ?? (await getManyByIds<StyleDoc>(tx, COLLECTIONS.STYLES, [...new Set(pkg.itemsSnapshot.map((i) => i.skuCode).filter(Boolean))]));
  await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)), now);
  await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, { pendingStockQcAt: undefined }, now, "入库审核状态并发变更，请重试", isKeptStockQcPkg);
}
