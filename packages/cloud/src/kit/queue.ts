import { COLLECTIONS, type OrderPackageDoc } from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";

const MAX_COMPACT_CAS_RETRIES = 8;

/** Re-sequences a weaver's `making` queue so the oldest making package holds `queueSeq === 1`. */
export async function compactWeaverQueue(db: DbAdapter, weaverId: string, nowUtcMs: number): Promise<void> {
  for (let attempt = 0; attempt < MAX_COMPACT_CAS_RETRIES; attempt++) {
    const remaining = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      assignedWeaverId: weaverId,
      status: "making",
    });
    remaining.sort(
      (a, b) =>
        (a.queueSeq ?? Number.MAX_SAFE_INTEGER) - (b.queueSeq ?? Number.MAX_SAFE_INTEGER) ||
        (a.acceptedAt ?? 0) - (b.acceptedAt ?? 0) ||
        a._id.localeCompare(b._id),
    );

    const updates = remaining
      .map((item, i) => ({ item, targetSeq: i + 1 }))
      .filter(({ item, targetSeq }) => item.queueSeq !== targetSeq)
      .map(({ item, targetSeq }) =>
        db.atomicUpdate<OrderPackageDoc>(
          COLLECTIONS.ORDER_PACKAGES,
          item._id,
          (cur) =>
            cur.status === "making" &&
            cur.assignedWeaverId === weaverId &&
            cur.version === item.version &&
            cur.queueSeq === item.queueSeq,
          (cur) => {
            const next: OrderPackageDoc = {
              ...cur,
              queueSeq: targetSeq,
              lastProgressAt: targetSeq === 1 ? nowUtcMs : cur.lastProgressAt,
              version: cur.version + 1,
              updatedAt: nowUtcMs,
            };
            if (targetSeq === 1) delete next.stallPromptedAt;
            return next;
          },
        ),
      );
    if (updates.length === 0 || (await Promise.all(updates)).every((r) => r.updated)) return;
  }
}
