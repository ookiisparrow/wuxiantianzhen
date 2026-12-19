import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";
import { atomicPatchStateDoc, type DbAdapter } from "./db.ts";
import { hasActiveAftersaleFreeze } from "./orderLifecycle.ts";

export async function compactWeaverQueue(db: DbAdapter, weaverId: string, nowUtcMs: number): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const [remaining, inReview, inSeal] = await Promise.all([
      db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: weaverId, status: "making" }),
      db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: weaverId, status: "photo_review" }),
      db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: weaverId, status: "awaiting_seal" }),
    ]);
    const hasUnsealedHead =
      inReview.some((p) => !hasActiveAftersaleFreeze(p)) ||
      inSeal.some((p) => !hasActiveAftersaleFreeze(p));
    const baseOffset = hasUnsealedHead ? 1 : 0;
    remaining.sort((a, b) =>
      (hasActiveAftersaleFreeze(a) ? 1 : 0) - (hasActiveAftersaleFreeze(b) ? 1 : 0) ||
      (a.queueSeq ?? Number.MAX_SAFE_INTEGER) - (b.queueSeq ?? Number.MAX_SAFE_INTEGER) ||
      (a.acceptedAt ?? 0) - (b.acceptedAt ?? 0) ||
      a._id.localeCompare(b._id),
    );
    const updates = remaining
      .map((item, i) => ({ item, targetSeq: baseOffset + i + 1 }))
      .filter(({ item, targetSeq }) => item.queueSeq !== targetSeq)
      .map(({ item, targetSeq }) =>
        atomicPatchStateDoc(
          db,
          COLLECTIONS.ORDER_PACKAGES, item._id,
          (cur) => cur.status === "making" && cur.assignedWeaverId === weaverId && cur.version === item.version && cur.queueSeq === item.queueSeq,
          (cur) => ({
            queueSeq: targetSeq,
            lastProgressAt: targetSeq === 1 ? nowUtcMs : cur.lastProgressAt,
            ...(targetSeq === 1 ? { stallPromptedAt: undefined } : {}),
            version: cur.version + 1,
            updatedAt: nowUtcMs,
          }),
        ),
      );
    if (updates.length === 0 || (await Promise.all(updates)).every((r) => r.updated)) return;
  }
}