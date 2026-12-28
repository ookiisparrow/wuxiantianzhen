import { COLLECTIONS, MINUTE_MS, type Fen, type OrderDoc, type PaymentDoc } from "@wxtz/shared";
import { ensureIdempotentAlertTicket } from "../../kit/alerts.ts";
import { runBounded } from "../../kit/concurrency.ts";
import type { DbAdapter } from "../../kit/db.ts";
import { paymentId } from "../../kit/ids.ts";
import { closeUnpaidOrderWithStockRelease } from "../../kit/orderLifecycle.ts";
import { BatchSystemicFaultTracker, recordDeadLetter, runQuarantinedEntityStep } from "../../kit/resilience.ts";
import { STOCK_RESERVE_TTL_MS } from "../../kit/stockLock.ts";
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
): Promise<{ closedOrders: number; releasedStockUnits: number; healedPaidOrders: number; healFailedOrders?: number; queryFailedOrders?: number; healErrors?: string[] }> {
  const cutoff = nowUtcMs - (opts.ttlMs ?? (STOCK_RESERVE_TTL_MS + UNPAID_ORDER_CLOSE_GRACE_MS));
  const targetLimit = Math.max(1, Math.trunc(opts.limit ?? 100));
  const maxScan = Math.min(Math.max(targetLimit * 5, 200), 1000);
  let closedOrders = 0, releasedStockUnits = 0, healedPaidOrders = 0, healFailedOrders = 0, queryFailedOrders = 0;
  const faultTracker = new BatchSystemicFaultTracker();
  const healErrors: string[] = [];
  const seenOrderIds = new Set<string>();
  let cursorCreatedAt: number | undefined;
  let totalScanned = 0;

  while (totalScanned < maxScan && closedOrders + healedPaidOrders < targetLimit) {
    const createdAtFilter: Record<string, number> = cursorCreatedAt !== undefined
      ? { $gte: cursorCreatedAt, $lte: cutoff }
      : { $lte: cutoff };
    const page = await db.findWhere<OrderDoc>(
      COLLECTIONS.ORDERS,
      { channel: "mp_wechat", status: "unpaid", createdAt: createdAtFilter },
      undefined,
      { orderBy: { field: "createdAt", direction: "asc" }, limit: targetLimit },
    );
    const freshBatch = page.filter((o) => !seenOrderIds.has(o._id));
    if (freshBatch.length === 0) break;
    for (const o of freshBatch) seenOrderIds.add(o._id);
    totalScanned += freshBatch.length;
    const lastCreatedAt = page[page.length - 1]!.createdAt;
    cursorCreatedAt = page.length >= targetLimit && lastCreatedAt === cursorCreatedAt ? lastCreatedAt + 1 : lastCreatedAt;

    await runBounded(freshBatch, BATCH_CONCURRENCY, async (ord) => {
      if (opts.paymentPort?.queryOrder) {
        const pay = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, ord.paymentId ?? paymentId(ord._id));
        const outTradeNo = pay?.outTradeNo?.trim() || ord._id;
        let q: Awaited<ReturnType<NonNullable<PaymentPort["queryOrder"]>>>;
        try {
          q = await opts.paymentPort.queryOrder({ ...(pay?.mchId ? { mchId: pay.mchId } : {}), outTradeNo });
        } catch (err: unknown) {
          queryFailedOrders++;
          console.warn("[sweepExpiredUnpaidOrders] queryOrder failed, deferring close:", ord._id, err instanceof Error ? err.message : String(err));
          return;
        }
        if (q.tradeState === "SUCCESS") {
          if (opts.healPaidOrder) {
            const wxTransactionId = q.wxTransactionId || `wx_heal_${ord._id}`, paidFen = q.paidFen ?? ord.totalPaidFen;
            try {
              await opts.healPaidOrder({ orderId: ord._id, wxTransactionId, paidFen, nowUtcMs });
              healedPaidOrders++;
            } catch (healErr: unknown) {
              healFailedOrders++;
              const msg = healErr instanceof Error ? healErr.message : String(healErr);
              healErrors.push(`${ord._id}: ${msg}`);
              await recordDeadLetter(db, {
                service: "wxpay",
                operation: "sweep_expired_unpaid_heal",
                targetId: ord._id,
                payload: { orderId: ord._id, outTradeNo, wxTransactionId, paidFen },
                errorMessage: msg,
                nowUtcMs,
              });
              await ensureIdempotentAlertTicket(db, {
                _id: `tkt_paid_order_heal_fail_${ord._id}`,
                userId: ord.buyerUserId || "admin",
                role: "buyer",
                type: "order_issue",
                relatedId: ord._id,
                alertSeverity: "critical",
                content: `微信支付已确认付款成功（${outTradeNo}），但自动补单失败（${msg}），请立即人工核查防丢单`,
                nowUtcMs,
              });
            }
          }
          return;
        }
        if (q.tradeState === "USERPAYING") return;
      }
      const closeStep = await runQuarantinedEntityStep(
        { db, service: "buyer_sweep", operation: "close_expired_unpaid", entityId: ord._id, nowUtcMs, tracker: faultTracker },
        () => closeUnpaidOrderWithStockRelease(db, {
          orderId: ord._id,
          paymentId: ord.paymentId,
          reservedStockDocId: ord.reservedStockDocId,
          cutoffMs: cutoff,
          nowUtcMs,
        }),
      );
      if (closeStep.status !== "ok" || !closeStep.value.closed) return;
      closedOrders++;
      releasedStockUnits += closeStep.value.releasedUnits;
    });
    if (page.length < targetLimit) break;
  }

  return {
    closedOrders,
    releasedStockUnits,
    healedPaidOrders,
    ...(healFailedOrders > 0 ? { healFailedOrders, healErrors } : {}),
    ...(queryFailedOrders > 0 ? { queryFailedOrders } : {}),
  };
}
