import { COLLECTIONS, type ExternalOrderIndexDoc, type OrderDoc, type OrderPackageDoc } from "@wxtz/shared";
import { getManyByIds, type DbAdapter } from "../../kit/db.ts";
import { externalOrderIndexId } from "../../kit/ids.ts";

export async function selectReturnedPackageOrderIds(
  db: DbAdapter,
  pkg: OrderPackageDoc,
  orderMap: ReadonlyMap<string, OrderDoc>,
): Promise<string[]> {
  const existingOrderIds = pkg.orderIds.filter((oid) => orderMap.has(oid));
  if (existingOrderIds.length <= 1) return existingOrderIds;
  const targetKeys = new Set<string>([
    ...(pkg.confirmedRefundOrderIds ?? []),
    ...(pkg.aftersaleOrderIds ?? []),
  ].map((s) => s.trim()).filter(Boolean));
  if (targetKeys.size === 0) return existingOrderIds;

  const matched = new Set<string>();
  for (const oid of existingOrderIds) {
    if (targetKeys.has(oid)) matched.add(oid);
    const ext = orderMap.get(oid)?.externalOrderId?.trim();
    if (ext && targetKeys.has(ext)) matched.add(oid);
  }
  if (matched.size === 0 && pkg.channel === "douyin_online") {
    const idxKeys = [...targetKeys].map((extId) => externalOrderIndexId("douyin_online", extId));
    const idxMap = await getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, idxKeys);
    for (const idx of idxMap.values()) {
      if (idx.orderId && orderMap.has(idx.orderId)) matched.add(idx.orderId);
    }
  }
  return matched.size > 0 ? existingOrderIds.filter((oid) => matched.has(oid)) : existingOrderIds;
}
