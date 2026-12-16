import { COLLECTIONS, MINUTE_MS, type Fen, type OrderDoc, type PaymentDoc } from "@wxtz/shared";
import { runBounded } from "../../kit/concurrency.ts";
import type { DbAdapter } from "../../kit/db.ts";
import { paymentId } from "../../kit/ids.ts";
import { STOCK_RESERVE_TTL_MS, releaseStockReservationForOrderOrPackage } from "../../kit/stockLock.ts";
import type { PaymentPort } from "../../ports/index.ts";

const BATCH_CONCURRENCY = 16;
const UNPAID_ORDER_CLOSE_GRACE_MS = 10 * MINUTE_MS;

export interface SweepExpiredUnpaidOrdersOptions {
  ttlMs?: number;
  limit?: number;
  paymentPort?: Pick<PaymentPort, "queryOrder">;
  healPaidOrder?: (p: { orderId: string; wxTransactionId: string; paidFen?: Fen; nowUtcMs: number }) => Promise<unknown>;
}

export async function sweepExpiredUnpaidOrdersCore(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
  opts: SweepExpiredUnpaidOrdersOptions = {},
): Promise<{ closedOrders: number; releasedStockUnits: number; healedPaidOrders: number }> {
  const cutoff = nowUtcMs - (opts.ttlMs ?? (STOCK_RESERVE_TTL_MS + UNPAID_ORDER_CLOSE_GRACE_MS));
  const expiredOrders = await db.findWhere<OrderDoc>(
    COLLECTIONS.ORDERS,
    { status: "unpaid", createdAt: { $lte: cutoff } },
    undefined,
    { orderBy: { field: "createdAt", direction: "asc" }, limit: Math.max(1, Math.trunc(opts.limit ?? 100)) },
  );
  if (expiredOrders.length === 0) return { closedOrders: 0, releasedStockUnits: 0, healedPaidOrders: 0 };
  let closedOrders = 0, releasedStockUnits = 0, healedPaidOrders = 0;
  await runBounded(expiredOrders, BATCH_CONCURRENCY, async (ord) => {
    if (opts.paymentPort?.queryOrder) {
      const pay = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, ord.paymentId ?? paymentId(ord._id));
      const outTradeNo = pay?.outTradeNo?.trim() || ord._id;
      try {
        const q = await opts.paymentPort.queryOrder({ ...(pay?.mchId ? { mchId: pay.mchId } : {}), outTradeNo });
        if (q.tradeState === "SUCCESS") {
          if (opts.healPaidOrder) {
            await opts.healPaidOrder({ orderId: ord._id, wxTransactionId: q.wxTransactionId || `wx_heal_${ord._id}`, paidFen: q.paidFen ?? ord.totalPaidFen, nowUtcMs });
            healedPaidOrders++;
          }
          return;
        }
        if (q.tradeState === "USERPAYING") return;
      } catch (err: unknown) {
        console.warn("[sweepExpiredUnpaidOrders] queryOrder failed, deferring close:", ord._id, err instanceof Error ? err.message : String(err));
        return;
      }
    }
    const closed = await db.atomicUpdate<OrderDoc>(
      COLLECTIONS.ORDERS,
      ord._id,
      (cur) => cur.status === "unpaid" && cur.createdAt <= cutoff,
      (cur) => ({ ...cur, status: "closed", updatedAt: nowUtcMs }),
    );
    if (!closed.updated) return;
    closedOrders++;
    const payClosed = await db.atomicUpdate<PaymentDoc>(
      COLLECTIONS.PAYMENTS,
      paymentId(ord._id),
      (c) => c.status === "init",
      (c) => ({ ...c, status: "closed" }),
    );
    if (!payClosed.updated) {
      // Payment may already be closed/paid; order closure already committed above.
    }
    if (ord.reservedStockDocId) releasedStockUnits += await releaseStockReservationForOrderOrPackage(db, { orderIds: [ord._id], nowUtcMs });
  });
  return { closedOrders, releasedStockUnits, healedPaidOrders };
}
