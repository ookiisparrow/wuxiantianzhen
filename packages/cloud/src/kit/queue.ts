import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";

/**
 * Re-sequences a weaver's active making queue (`making`) so the oldest remaining
 * making package always holds `queueSeq === 1` (unlocking its pattern).
 * Packages already submitted to `photo_review` or `awaiting_seal` do not block the next making order.
 */
export async function compactWeaverQueue(db: DbAdapter, weaverId: string, nowUtcMs: number): Promise<void> {
  const remaining = await db.findWhere<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    {
      assignedWeaverId: weaverId,
      status: "making",
    },
    (p) => p.queueSeq !== undefined,
  );
  remaining.sort(
    (a, b) =>
      (a.queueSeq ?? 999) - (b.queueSeq ?? 999) ||
      (a.acceptedAt ?? 0) - (b.acceptedAt ?? 0) ||
      a._id.localeCompare(b._id),
  );

  const updates: Promise<unknown>[] = [];
  for (let i = 0; i < remaining.length; i++) {
    const targetSeq = i + 1;
    const item = remaining[i]!;
    if (item.queueSeq !== targetSeq) {
      updates.push(
        db.atomicUpdate<OrderPackageDoc>(
          COLLECTIONS.ORDER_PACKAGES,
          item._id,
          (cur) => cur.status === "making" && cur.assignedWeaverId === weaverId && cur.queueSeq !== targetSeq,
          (cur) => {
            const next: OrderPackageDoc = {
              ...cur,
              queueSeq: targetSeq,
              // Reset progress clock when newly promoted to head (#1) so prior wait time never triggers a false stall
              lastProgressAt: targetSeq === 1 ? nowUtcMs : cur.lastProgressAt,
              updatedAt: nowUtcMs,
            };
            if (targetSeq === 1) {
              delete next.stallPromptedAt;
            }
            return next;
          },
        ),
      );
    }
  }
  if (updates.length > 0) {
    await Promise.all(updates);
  }
}
