import {
  COLLECTIONS,
  DAY_MS,
  AppError,
  ERROR_CODES,
  ZERO_FEN,
  addFen,
  asNonNegativeFen,
  asPositiveFen,
  mulFen,
  subFen,
  DISPATCH_OFFER_STATUS_SPEC,
  ORDER_PACKAGE_STATUS_SPEC,
  REFUND_STATUS_SPEC,
  LEDGER_ACCOUNT_CODES,
  buildHorizonDateSet,
  computeWeaverFreeMin,
  computeWeaverStyleUnits,
  type DispatchOfferDoc,
  type Fen,
  type AddressDoc,
  type LedgerLine,
  type OrderDoc,
  type OrderPackageDoc,
  type PaymentDoc,
  type ProductDoc,
  type RefundDoc,
  type ShipmentDoc,
  type StyleDoc,
  type StyleEnrollmentDoc,
  type SystemConfigDoc,
  type UserDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import { getManyByIds, type DbAdapter } from "../kit/db.ts";
import {
  dispatchOfferId,
  ledgerKeyCourierClaim,
  ledgerKeyLossComp,
  ledgerKeyPay,
  ledgerKeyQualityRefund,
  ledgerKeyReturnAdvance,
  ledgerKeyReturnResaleBalance,
  newOrderId,
  paymentId,
  refundId,
  shipmentId,
} from "../kit/ids.ts";
import { accrueSettledPackage, postLedgerEntry } from "../kit/ledger.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import {
  commitPaidStockReservation,
  findStockDocIdForOrderReservation,
  registerCancelledPackageToWeaverStock,
  releaseStockReservationForOrderOrPackage,
  reserveReadyStock,
} from "../kit/stockLock.ts";
import { transitionStatus } from "../kit/transition.ts";
import type { PaymentPort } from "../ports/index.ts";

function sumPackageCraftAndYarn(pkg: OrderPackageDoc): { craftTotal: Fen; yarnAccrualTotal: Fen } {
  let craftTotal = ZERO_FEN;
  let yarnAccrualTotal = ZERO_FEN;
  for (const item of pkg.itemsSnapshot) {
    craftTotal = addFen(craftTotal, mulFen(item.craftFeeFen, item.qty));
    yarnAccrualTotal = addFen(yarnAccrualTotal, mulFen(item.yarnPoolAccrualFen, item.qty));
  }
  return { craftTotal, yarnAccrualTotal };
}

async function evaluateProductSellability(
  db: DbAdapter,
  prod: ProductDoc,
  params: {
    buyerUserId?: string;
    qty: number;
    mpHorizonDays?: number;
    nowUtcMs: number;
  },
): Promise<{
  sellable: boolean;
  availableReadyUnits: number;
  reason?: "temporarily_sold_out" | "off_sale";
  stocks: WeaverStockDoc[];
}> {
  const { qty, nowUtcMs: now } = params;
  const stocks = await db.findWhere<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    { skuCode: prod.skuCode, availableQty: { $gt: 0 } },
    (s) => s.weaverId !== params.buyerUserId,
  );
  let availableReadyUnits = 0;
  let maxSingleWeaverReady = 0;
  for (const s of stocks) {
    availableReadyUnits += s.availableQty;
    if (s.availableQty > maxSingleWeaverReady) maxSingleWeaverReady = s.availableQty;
  }

  if (prod.saleType === "ready_stock") {
    return maxSingleWeaverReady >= qty
      ? { sellable: true, availableReadyUnits, stocks }
      : { sellable: false, availableReadyUnits, reason: "temporarily_sold_out", stocks };
  }

  // Made-to-order: if a single weaver's ready stock already covers `qty`, immediately sellable!
  if (maxSingleWeaverReady >= qty) {
    return { sellable: true, availableReadyUnits, stocks };
  }

  const style = await db.get<StyleDoc>(COLLECTIONS.STYLES, prod.skuCode);
  if (!style || style.status !== "active") {
    return { sellable: false, availableReadyUnits, reason: "off_sale", stocks };
  }
  const requiredMin = style.standardMin * qty;
  if (!Number.isSafeInteger(requiredMin) || requiredMin <= 0) {
    return { sellable: false, availableReadyUnits, reason: "temporarily_sold_out", stocks };
  }

  // Skip STYLE_ENROLLMENTS entirely when style does not require enrollment; otherwise hit idx_skuCode_status!
  const [weavers, inFlightPkgs, enrollments] = await Promise.all([
    db.findWhere<UserDoc>(
      COLLECTIONS.USERS,
      { roles: "weaver", funnelStage: "approved", acceptingOrders: true },
      (u) => u._id !== params.buyerUserId,
    ),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      status: { $in: ["confirming", "waiting_dispatch", "offered", "making", "photo_review"] },
    }),
    style.requiresEnrollment
      ? db.findWhere<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, {
          skuCode: style._id,
          status: "certified",
        })
      : Promise.resolve([] as StyleEnrollmentDoc[]),
  ]);

  const certifiedWeaverIds = style.requiresEnrollment ? new Set(enrollments.map((e) => e.weaverId)) : null;

  const backlogMap = new Map<string, number>();
  const stalledWeavers = new Set<string>();
  let unassignedWaitingMin = 0;

  for (const p of inFlightPkgs) {
    if (p.assignedWeaverId) {
      if (!p.isReadyStockReuse) {
        backlogMap.set(p.assignedWeaverId, (backlogMap.get(p.assignedWeaverId) ?? 0) + p.totalMin);
      }
      if (p.status === "making" && p.queueSeq === 1 && p.stallPromptedAt) {
        stalledWeavers.add(p.assignedWeaverId);
      }
    } else if ((p.status === "waiting_dispatch" || p.status === "confirming") && !p.isReadyStockReuse) {
      unassignedWaitingMin += p.totalMin;
    }
  }

  const horizonDays = params.mpHorizonDays ?? 3;
  const horizonDates = buildHorizonDateSet(now, horizonDays);
  const sharedOpts = { nowUtcMs: now, horizonDays, precomputedHorizonDates: horizonDates };
  const styleCapInput = {
    skuCode: style._id,
    standardMin: style.standardMin,
    requiresEnrollment: style.requiresEnrollment,
  };
  const certifiedSingleton = style.requiresEnrollment ? new Set([style._id]) : undefined;

  let maxSingleUnits = 0;
  let totalPoolFreeMin = 0;

  for (const w of weavers) {
    if (certifiedWeaverIds && !certifiedWeaverIds.has(w._id)) continue;

    const weaverInput = {
      userId: w._id,
      acceptingOrders: w.acceptingOrders,
      pauseUntil: w.pauseUntil,
      restDays: w.restDays,
      dailyCapacityMin: w.dailyCapacityMin,
      speedFactor: w.speedFactor,
      backlogMin: backlogMap.get(w._id) ?? 0,
      isStalledHead: stalledWeavers.has(w._id),
      certifiedStyleCodes: certifiedSingleton,
    };
    const freeMin = computeWeaverFreeMin(weaverInput, sharedOpts);
    if (freeMin <= 0) continue;
    const cap = computeWeaverStyleUnits(weaverInput, styleCapInput, freeMin);
    if (cap.units > maxSingleUnits) maxSingleUnits = cap.units;
    if (cap.units > 0) {
      totalPoolFreeMin += freeMin;
    }
  }

  const netPoolMin = totalPoolFreeMin - unassignedWaitingMin;
  if (maxSingleUnits >= qty && netPoolMin >= requiredMin) {
    return { sellable: true, availableReadyUnits, stocks };
  }

  return { sellable: false, availableReadyUnits, reason: "temporarily_sold_out", stocks };
}

/**
 * Checks real-time sellability of a product on `mp-buyer` (docs/07 §4.3):
 *  - `ready_stock`: checks that a single non-buyer weaver holds `availableQty >= qty`;
 *  - `made_to_order`: checks `styleEnrollments`, excludes stalled weavers, subtracts unassigned
 *    `waiting_dispatch`/`confirming` backlog, and verifies at least 1 eligible weaver can make `qty`.
 */
export async function checkProductSellability(
  db: DbAdapter,
  params: {
    productId: string;
    buyerUserId?: string;
    qty?: number;
    mpHorizonDays?: number;
    nowUtcMs?: number;
  },
): Promise<{ sellable: boolean; availableReadyUnits: number; reason?: "temporarily_sold_out" | "off_sale" }> {
  const now = params.nowUtcMs ?? Date.now();
  const qty = params.qty ?? 1;
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "购买数量须为正整数");
  }

  const prod = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, params.productId);
  if (!prod || !prod.isOnSale) {
    return { sellable: false, availableReadyUnits: 0, reason: "off_sale" };
  }

  const res = await evaluateProductSellability(db, prod, {
    buyerUserId: params.buyerUserId,
    qty,
    mpHorizonDays: params.mpHorizonDays,
    nowUtcMs: now,
  });
  return res.reason
    ? { sellable: res.sellable, availableReadyUnits: res.availableReadyUnits, reason: res.reason }
    : { sellable: res.sellable, availableReadyUnits: res.availableReadyUnits };
}

/**
 * Creates a Mini-Program buyer order (1 order = 1 style in Stage 1).
 * If `saleType === 'ready_stock'`, acquires an atomic 15-min lock on `weaverStock` in the same transaction as order/payment insert!
 */
export async function createMpBuyerOrder(
  db: DbAdapter,
  params: {
    buyerUserId: string;
    productId: string;
    receiverAddrId: string;
    qty?: number;
    referrerCreatorId?: string;
    legalEntityId?: string;
    mchId: string;
    nowUtcMs?: number;
  },
): Promise<{ order: OrderDoc; payment: PaymentDoc; reservedStockWeaverId?: string }> {
  const now = params.nowUtcMs ?? Date.now();
  const qty = params.qty ?? 1;
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "购买数量须为正整数");
  }

  const [prod, addr] = await Promise.all([
    db.get<ProductDoc>(COLLECTIONS.PRODUCTS, params.productId),
    db.get<AddressDoc>(COLLECTIONS.ADDRESSES, params.receiverAddrId),
  ]);
  if (!prod || !prod.isOnSale) {
    throw new AppError(ERROR_CODES.NOT_FOUND, "商品不存在或已下架");
  }
  if (!addr || addr.ownerUserId !== params.buyerUserId || addr.type !== "buyer_recv") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "收货地址无效");
  }

  // Reuse already-fetched `prod` and capture `stocks` in a single pass (zero redundant DB reads!)
  const check = await evaluateProductSellability(db, prod, {
    buyerUserId: params.buyerUserId,
    qty,
    nowUtcMs: now,
  });
  if (!check.sellable) {
    throw new AppError(ERROR_CODES.INSUFFICIENT_STOCK, "当前产能已满，暂时售罄，可预约到货提醒");
  }

  const ordId = newOrderId();
  const totalPaid = addFen(prod.buyerShipFeeFen, mulFen(prod.priceFen, qty));
  const payId = paymentId(ordId);
  const orderDoc: OrderDoc = {
    _id: ordId,
    channel: "mp_wechat",
    ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
    buyerUserId: params.buyerUserId,
    referrerCreatorId: params.referrerCreatorId,
    receiverAddrId: addr._id,
    productId: prod._id,
    skuCode: prod.skuCode,
    qty,
    totalPaidFen: totalPaid,
    buyerShipFeeFen: prod.buyerShipFeeFen,
    paymentId: payId,
    status: "unpaid",
    createdAt: now,
    updatedAt: now,
  };
  const paymentDoc: PaymentDoc = {
    _id: payId,
    orderId: ordId,
    buyerUserId: params.buyerUserId,
    ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
    mchId: params.mchId,
    outTradeNo: `WXTZ_${ordId}`,
    amountFen: totalPaid,
    status: "init",
  };

  const stockCandidates =
    prod.saleType === "ready_stock"
      ? check.stocks.filter((s) => s.availableQty >= qty).sort((a, b) => a.oldestCreatedAt - b.oldestCreatedAt)
      : [];

  // Atomic transaction: reserve ready stock (if applicable) + insert OrderDoc + insert PaymentDoc
  const reservedStockWeaverId = await db.transaction(async (tx): Promise<string | undefined> => {
    let chosenWeaverId: string | undefined;
    if (prod.saleType === "ready_stock") {
      for (const candidate of stockCandidates) {
        const r = await reserveReadyStock(tx, {
          weaverId: candidate.weaverId,
          skuCode: prod.skuCode,
          orderId: ordId,
          qty,
          nowUtcMs: now,
        });
        if (r.reserved) {
          chosenWeaverId = candidate.weaverId;
          break;
        }
      }
      if (!chosenWeaverId) {
        throw new AppError(ERROR_CODES.INSUFFICIENT_STOCK, "现货刚刚被抢光啦，请稍后再试");
      }
    }

    await tx.insert(COLLECTIONS.ORDERS, orderDoc);
    await tx.insert(COLLECTIONS.PAYMENTS, paymentDoc);
    return chosenWeaverId;
  });

  return { order: orderDoc, payment: paymentDoc, reservedStockWeaverId };
}

/**
 * Idempotent WeChat Pay callback handler (`webhook-wxpay`):
 * marks `payments` & `orders` paid, posts `pay:${orderId}` double-entry ledger,
 * and creates `orderPackages(waiting_dispatch)`.
 */
export async function handleWxPaySuccessWebhook(
  db: DbAdapter,
  params: {
    orderId: string;
    wxTransactionId: string;
    nowUtcMs?: number;
  },
): Promise<{ packageId: string; alreadyProcessed: boolean }> {
  const now = params.nowUtcMs ?? Date.now();
  const deterministicPkgId = `pkg_mp_${params.orderId}`;

  // Pre-check order & product so MTO orders and duplicate webhook retries skip scanning WEAVER_STOCK!
  const preOrd = await db.get<OrderDoc>(COLLECTIONS.ORDERS, params.orderId);
  if (!preOrd) {
    throw new AppError(ERROR_CODES.NOT_FOUND, "Order not found");
  }
  if (preOrd.status !== "unpaid") {
    const existingByDet = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, deterministicPkgId);
    if (existingByDet) {
      return { packageId: existingByDet._id, alreadyProcessed: true };
    }
    const existingPkgs = await db.findWhere<OrderPackageDoc>(
      COLLECTIONS.ORDER_PACKAGES,
      { orderIds: params.orderId },
      undefined,
      { limit: 1 },
    );
    if (existingPkgs[0]) {
      return { packageId: existingPkgs[0]._id, alreadyProcessed: true };
    }
    throw new AppError(ERROR_CODES.CAS_CONFLICT, `订单 ${params.orderId} 已非待支付状态，无法重复入账建包`);
  }

  const preProd = preOrd.productId ? await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, preOrd.productId) : null;
  // Resolve ready-stock holder doc ID OUTSIDE transaction ONLY for ready_stock orders
  const preStockDocId =
    preProd?.saleType === "ready_stock" ? await findStockDocIdForOrderReservation(db, params.orderId) : undefined;

  const txResult = await db.transaction(async (tx): Promise<{ packageId: string; alreadyProcessed: boolean } | null> => {
    const ord = await tx.get<OrderDoc>(COLLECTIONS.ORDERS, params.orderId);
    if (!ord) throw new AppError(ERROR_CODES.NOT_FOUND, "Order not found");

    // Claim unpaid -> paid atomically so concurrent duplicate WeChat notifications NEVER build 2 packages
    const claim = await tx.atomicUpdate<OrderDoc>(
      COLLECTIONS.ORDERS,
      ord._id,
      (cur) => cur.status === "unpaid",
      (cur) => ({
        ...cur,
        status: "paid",
        paidAt: now,
        updatedAt: now,
      }),
    );
    if (!claim.updated) {
      const existingByDet = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, deterministicPkgId);
      if (existingByDet) {
        return { packageId: existingByDet._id, alreadyProcessed: true };
      }
      return null; // Fall back to non-transactional lookup outside tx
    }

    const payDoc = await tx.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ord._id));
    if (payDoc && payDoc.status === "init") {
      await tx.put<PaymentDoc>(COLLECTIONS.PAYMENTS, {
        ...payDoc,
        wxTransactionId: params.wxTransactionId,
        status: "paid",
        paidAt: now,
        rawNotifyAt: now,
      });
    }

    await postLedgerEntry(tx, {
      _id: ledgerKeyPay(ord._id),
      eventType: "mp_pay",
      bizId: ord._id,
      ...(ord.legalEntityId ? { legalEntityId: ord.legalEntityId } : {}),
      lines: [
        { accountCode: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, debitFen: ord.totalPaidFen, creditFen: ZERO_FEN },
        { accountCode: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, debitFen: ZERO_FEN, creditFen: ord.totalPaidFen },
      ],
      memo: `小程序订单 ${ord._id} 微信支付收款`,
      createdAt: now,
    });

    const [style, prod, addr] = await Promise.all([
      tx.get<StyleDoc>(COLLECTIONS.STYLES, ord.skuCode),
      ord.productId ? tx.get<ProductDoc>(COLLECTIONS.PRODUCTS, ord.productId) : Promise.resolve(null),
      ord.receiverAddrId ? tx.get<AddressDoc>(COLLECTIONS.ADDRESSES, ord.receiverAddrId) : Promise.resolve(null),
    ]);
    if (!style) {
      throw new AppError(ERROR_CODES.NOT_FOUND, `款式主数据不存在：${ord.skuCode}`);
    }

    const isReadyStock = prod?.saleType === "ready_stock";
    if (isReadyStock && preStockDocId) {
      await commitPaidStockReservation(tx, {
        orderId: ord._id,
        packageId: deterministicPkgId,
        stockDocId: preStockDocId,
        nowUtcMs: now,
      });
    }

    const pkgDoc: OrderPackageDoc = {
      _id: deterministicPkgId,
      channel: "mp_wechat",
      ...(ord.legalEntityId ? { legalEntityId: ord.legalEntityId } : {}),
      poolTarget: "mp",
      orderIds: [ord._id],
      externalOrderIds: [],
      buyerUserId: ord.buyerUserId,
      buyerProvince: addr?.province ?? "",
      buyerCity: addr?.city ?? "",
      itemsSnapshot: [
        {
          skuCode: style._id,
          skuName: style.name,
          qty: ord.qty,
          standardMin: style.standardMin,
          yarnBomSnapshot: style.yarnBom.map((b) => ({
            yarnCode: b.yarnCode,
            consumedG: Math.ceil((b.netWeightG * (10000 + style.wasteRateBp)) / 10000),
          })),
          materialCostFen: style.materialCostFen,
          craftFeeFen: style.craftFeeFen,
          yarnPoolAccrualFen: style.yarnPoolAccrualFen,
          weaverShipShareFen: style.weaverShipShareFen,
          saleType: prod?.saleType ?? "made_to_order",
        },
      ],
      totalMin: style.standardMin * ord.qty,
      status: "waiting_dispatch",
      isReadyStockReuse: isReadyStock,
      attemptCount: 0,
      reviewMode: "required",
      dispatchableAt: now,
      dueAt: now + 5 * DAY_MS,
      version: 1,
      updatedAt: now,
    };
    await tx.insert(COLLECTIONS.ORDER_PACKAGES, pkgDoc);

    return { packageId: deterministicPkgId, alreadyProcessed: false };
  });

  if (txResult) return txResult;

  // Legacy/non-deterministic fallback outside transaction
  const existingPkgs = await db.findWhere<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    { orderIds: params.orderId },
    undefined,
    { limit: 1 },
  );
  if (existingPkgs[0]) {
    return { packageId: existingPkgs[0]._id, alreadyProcessed: true };
  }
  throw new AppError(ERROR_CODES.CAS_CONFLICT, `订单 ${params.orderId} 已非待支付状态，无法重复入账建包`);
}

/**
 * Buyer initiates refund on Mini-Program (Round 7 Q1/Q2/Q3):
 *  - Pre-making (`waiting_dispatch` / `offered`): instant auto-refund (`cancelled_full`)!
 *  - In-making (`making`) or post-signoff: enters `pending_review` for admin confirmation.
 */
export async function requestMpBuyerRefund(
  db: DbAdapter,
  params: {
    orderId: string;
    buyerUserId: string;
    reason: string;
    trigger?: RefundDoc["trigger"];
    paymentPort?: Pick<PaymentPort, "initiateRefund">;
    nowUtcMs?: number;
  },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const ord = await db.get<OrderDoc>(COLLECTIONS.ORDERS, params.orderId);
  if (!ord || ord.buyerUserId !== params.buyerUserId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "订单不存在或无权操作");
  }
  if (ord.status === "refunded") {
    throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已完成退款，请勿重复申请");
  }
  if (ord.status !== "paid" && ord.status !== "fulfilled") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "当前订单未支付，不可发起退款");
  }

  const [pkgs, existingRefunds] = await Promise.all([
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { orderIds: ord._id }, undefined, { limit: 1 }),
    db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: ord._id }),
  ]);
  const pkg = pkgs[0];
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到关联履约包裹");

  if (
    pkg.status === "settled_ready" ||
    pkg.status === "settled" ||
    (pkg.status === "signed" && pkg.settleEligibleAt !== undefined && now >= pkg.settleEligibleAt)
  ) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "该包裹已超签收后7天售后期并进入工价结算，请提交售后工单联系人工处理",
    );
  }
  if (params.trigger === "buyer_return_7d" && pkg.settleEligibleAt !== undefined && now >= pkg.settleEligibleAt) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "已超过签收后 7 天无理由退货窗口");
  }

  if (existingRefunds.some((r) => r.status === "pending_review" || r.status === "refunding" || r.status === "succeeded")) {
    throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已有处理中或已完成的退款单");
  }

  const seq = existingRefunds.length + 1;
  const rId = refundId(ord._id, seq);

  const isPreMaking = pkg.status === "waiting_dispatch" || pkg.status === "offered";
  if (isPreMaking) {
    // Atomically claim package -> cancelled_full + cancel offer + persist RefundDoc(`refunding`) BEFORE calling WeChat Pay!
    // Never mark ORDERS.status = "refunded" before gateway confirmation so gateway failures remain retryable!
    const claimedRef = await db.transaction(async (tx) => {
      const pkgTr = await transitionStatus(
        tx,
        COLLECTIONS.ORDER_PACKAGES,
        pkg._id,
        ORDER_PACKAGE_STATUS_SPEC,
        pkg.status,
        "cancelled_full",
        pkg.version,
        () => ({ assignedWeaverId: undefined }),
        now,
      );
      if (!pkgTr.moved) {
        throw new AppError(
          ERROR_CODES.CAS_CONFLICT,
          "包裹状态已变化（可能已被手艺人接单），请刷新后走开工后售后流程",
        );
      }

      if (pkg.status === "offered" && pkg.attemptCount > 0) {
        const offId = dispatchOfferId(pkg._id, pkg.attemptCount);
        const off = await tx.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offId);
        if (off && off.status === "pending") {
          await transitionStatus(
            tx,
            COLLECTIONS.DISPATCH_OFFERS,
            off._id,
            DISPATCH_OFFER_STATUS_SPEC,
            "pending",
            "cancelled",
            off.version,
            () => ({ respondedAt: now }),
            now,
          );
        }
      }

      const initRefDoc: RefundDoc = {
        _id: rId,
        orderId: ord._id,
        packageId: pkg._id,
        channel: "mp_wechat",
        trigger: "buyer_pre_dispatch",
        autoApproved: true,
        amountFen: ord.totalPaidFen,
        weaverCraftPolicy: "none",
        status: "refunding",
        reason: params.reason,
        version: 1,
        createdAt: now,
      };
      const ins = await tx.insert(COLLECTIONS.REFUNDS, initRefDoc);
      if (!ins.inserted) {
        throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "退款单已存在");
      }
      return initRefDoc;
    });

    // Release ready-stock reservation (best-effort fail-safe so a transient error never strands refunding)
    let wxRefundId: string | undefined;
    try {
      await releaseStockReservationForOrderOrPackage(db, {
        orderIds: [ord._id],
        packageId: pkg._id,
        nowUtcMs: now,
      });

      if (params.paymentPort) {
        const payDoc = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ord._id));
        const gw = await params.paymentPort.initiateRefund({
          mchId: payDoc?.mchId ?? "MCH_DEFAULT",
          outTradeNo: payDoc?.outTradeNo ?? `WXTZ_${ord._id}`,
          outRefundNo: rId,
          refundFen: ord.totalPaidFen,
          totalFen: ord.totalPaidFen,
          reason: params.reason || "派单前买家秒退",
        });
        wxRefundId = gw.wxRefundId;
      }
    } catch (gwErr) {
      // Transition refunding -> failed so admin/ops can cleanly retry with the exact same outRefundNo = rId!
      await transitionStatus(
        db,
        COLLECTIONS.REFUNDS,
        claimedRef._id,
        REFUND_STATUS_SPEC,
        "refunding",
        "failed",
        claimedRef.version,
        undefined,
        now,
      );
      throw gwErr;
    }

    // Atomic post-gateway completion: ORDERS -> refunded + ledger entry + REFUNDS -> succeeded in ONE transaction!
    return db.transaction(async (tx) => {
      await tx.atomicUpdate<OrderDoc>(
        COLLECTIONS.ORDERS,
        ord._id,
        () => true,
        (cur) => ({ ...cur, status: "refunded", updatedAt: now }),
      );
      await postLedgerEntry(tx, {
        _id: `pre_ref:${rId}`,
        eventType: "quality_refund",
        bizId: rId,
        ...(ord.legalEntityId ? { legalEntityId: ord.legalEntityId } : {}),
        lines: [
          { accountCode: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, debitFen: ord.totalPaidFen, creditFen: ZERO_FEN },
          { accountCode: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, debitFen: ZERO_FEN, creditFen: ord.totalPaidFen },
        ],
        memo: `派单前顾客自动秒退 ${ord._id}`,
        createdAt: now,
      });
      const doneTr = await transitionStatus(
        tx,
        COLLECTIONS.REFUNDS,
        claimedRef._id,
        REFUND_STATUS_SPEC,
        "refunding",
        "succeeded",
        claimedRef.version,
        () => ({ wxRefundId, completedAt: now }),
        now,
      );
      if (!doneTr.moved || !doneTr.doc) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "退款单状态竞争冲突");
      }
      return doneTr.doc;
    });
  }

  const inferredTrigger: RefundDoc["trigger"] =
    params.trigger ??
    (["making", "photo_review", "awaiting_seal", "ready_to_ship"].includes(pkg.status)
      ? "buyer_in_making"
      : pkg.status === "shipped"
        ? "logistics_loss"
        : "quality_defect");

  // Validate requested refund trigger matches package lifecycle so buyers cannot forge logistics_loss on making/settled orders
  const triggerAllowed =
    (inferredTrigger === "buyer_in_making" &&
      ["making", "photo_review", "awaiting_seal", "ready_to_ship"].includes(pkg.status)) ||
    (inferredTrigger === "logistics_loss" && pkg.status === "shipped") ||
    ((inferredTrigger === "buyer_return_7d" || inferredTrigger === "quality_defect") && pkg.status === "signed");
  if (!triggerAllowed) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `当前包裹状态 (${pkg.status}) 不支持申请退款类型 (${inferredTrigger})`,
    );
  }

  const refDoc: RefundDoc = {
    _id: rId,
    orderId: ord._id,
    packageId: pkg._id,
    channel: "mp_wechat",
    trigger: inferredTrigger,
    autoApproved: false,
    amountFen: ord.totalPaidFen,
    weaverCraftPolicy:
      inferredTrigger === "buyer_in_making"
        ? "keep_as_stock"
        : inferredTrigger === "logistics_loss"
          ? "keep_paid"
          : "forfeit_craft_only",
    status: "pending_review",
    reason: params.reason,
    version: 1,
    createdAt: now,
  };
  const ins = await db.insert(COLLECTIONS.REFUNDS, refDoc);
  if (!ins.inserted) {
    throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已有处理中的退款单，请勿重复提交");
  }
  return refDoc;
}

/**
 * Admin resolves post-acceptance refund / 7d return / quality defect / courier loss:
 *  - `quality_defect`: refunds buyer in full, does NOT accrue craft fee, NEVER claws back weaver's other money, deducts credit score;
 *  - `logistics_loss`: refunds buyer in full (`EXP_LOSS_COMP`) AND still pays weaver her full multi-qty craft fee + yarn pool accrual!
 *  - `buyer_in_making`: refunds buyer, transitions package to `cancelled_made`, compacts weaver queue, and registers `weaverStock`!
 *  - `buyer_return_7d`: refunds buyer, transitions `signed -> returned`, and registers returned core item to `weaverStock`!
 */
export async function resolvePendingRefundByAdmin(
  db: DbAdapter,
  params: {
    refundId: string;
    adminUserId: string;
    approve: boolean;
    paymentPort?: Pick<PaymentPort, "initiateRefund">;
    nowUtcMs?: number;
  },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, params.refundId);
  const isRetryFromFailed = ref?.status === "failed";
  if (!ref || (ref.status !== "pending_review" && !isRetryFromFailed)) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "退款单不在待审核或待重试状态");
  }

  if (!params.approve) {
    if (isRetryFromFailed) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "已触发打款的失败退款单不可驳回，请重试退款");
    }
    const tr = await transitionStatus(
      db,
      COLLECTIONS.REFUNDS,
      ref._id,
      REFUND_STATUS_SPEC,
      "pending_review",
      "rejected",
      ref.version,
      () => ({ operatorId: params.adminUserId, completedAt: now }),
      now,
    );
    if (!tr.moved || !tr.doc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "退款单状态竞争冲突");
    }
    return tr.doc;
  }

  const [ord, pkg] = await Promise.all([
    db.get<OrderDoc>(COLLECTIONS.ORDERS, ref.orderId),
    db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId),
  ]);
  if (ord?.status === "refunded") {
    throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "关联订单已退款");
  }
  if (!pkg) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `关联包裹不存在：${ref.packageId}`);
  }
  const amt = asPositiveFen(ref.amountFen);

  // Strict trigger <-> package-status validation (skipped only when retrying a `failed` refund whose package already transitioned)
  if (!isRetryFromFailed) {
    const branchValid =
      (ref.trigger === "quality_defect" && pkg.status === "signed") ||
      (ref.trigger === "logistics_loss" && pkg.status === "shipped") ||
      (ref.trigger === "buyer_in_making" &&
        ["making", "photo_review", "awaiting_seal", "ready_to_ship"].includes(pkg.status)) ||
      (ref.trigger === "buyer_return_7d" && pkg.status === "signed");
    if (!branchValid) {
      throw new AppError(
        ERROR_CODES.INVALID_STATE_TRANSITION,
        `当前包裹状态 (${pkg.status}) 不支持退款类型 (${ref.trigger})`,
      );
    }
  }

  // Atomically claim refund `pending_review|failed -> refunding` AND (on first attempt) transition package state BEFORE WeChat Pay!
  const tr1Doc = await db.transaction(async (tx) => {
    if (!isRetryFromFailed) {
      const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
      if (!freshPkg) {
        throw new AppError(ERROR_CODES.NOT_FOUND, `关联包裹不存在：${ref.packageId}`);
      }
      if (ref.trigger === "quality_defect") {
        if (freshPkg.status !== "signed") {
          throw new AppError(
            ERROR_CODES.INVALID_STATE_TRANSITION,
            `当前包裹状态 (${freshPkg.status}) 不支持退款类型 (${ref.trigger})`,
          );
        }
        const pTr = await transitionStatus(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          freshPkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          "signed",
          "quality_refunded",
          freshPkg.version,
          undefined,
          now,
        );
        if (!pTr.moved) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突");
      } else if (ref.trigger === "logistics_loss") {
        if (freshPkg.status !== "shipped") {
          throw new AppError(
            ERROR_CODES.INVALID_STATE_TRANSITION,
            `当前包裹状态 (${freshPkg.status}) 不支持退款类型 (${ref.trigger})`,
          );
        }
        const pTr = await transitionStatus(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          freshPkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          "shipped",
          "lost_compensated",
          freshPkg.version,
          undefined,
          now,
        );
        if (!pTr.moved) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突");
      } else if (ref.trigger === "buyer_in_making") {
        if (!["making", "photo_review", "awaiting_seal", "ready_to_ship"].includes(freshPkg.status)) {
          throw new AppError(
            ERROR_CODES.INVALID_STATE_TRANSITION,
            `当前包裹状态 (${freshPkg.status}) 不支持退款类型 (${ref.trigger})`,
          );
        }
        const pTr = await transitionStatus(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          freshPkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          freshPkg.status,
          "cancelled_made",
          freshPkg.version,
          () => ({ queueSeq: undefined, stallPromptedAt: undefined }),
          now,
        );
        if (!pTr.moved) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突");
      } else if (ref.trigger === "buyer_return_7d") {
        if (freshPkg.status !== "signed") {
          throw new AppError(
            ERROR_CODES.INVALID_STATE_TRANSITION,
            `当前包裹状态 (${freshPkg.status}) 不支持退款类型 (${ref.trigger})`,
          );
        }
        const pTr = await transitionStatus(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          freshPkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          "signed",
          "returned",
          freshPkg.version,
          undefined,
          now,
        );
        if (!pTr.moved) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突");
      }
    }

    const tr1 = await transitionStatus(
      tx,
      COLLECTIONS.REFUNDS,
      ref._id,
      REFUND_STATUS_SPEC,
      ref.status,
      "refunding",
      ref.version,
      () => ({ operatorId: params.adminUserId }),
      now,
    );
    if (!tr1.moved || !tr1.doc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "退款单状态竞争冲突");
    }
    return tr1.doc;
  });

  let wxRefundId: string | undefined;
  if (params.paymentPort && ord) {
    const payDoc = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ord._id));
    try {
      const gw = await params.paymentPort.initiateRefund({
        mchId: payDoc?.mchId ?? "MCH_DEFAULT",
        outTradeNo: payDoc?.outTradeNo ?? `WXTZ_${ord._id}`,
        outRefundNo: ref._id,
        refundFen: amt,
        totalFen: ord.totalPaidFen,
        reason: ref.reason || ref.trigger,
      });
      wxRefundId = gw.wxRefundId;
    } catch (gwErr) {
      // Transition refunding -> failed so admin can cleanly retry with the exact same outRefundNo = ref._id!
      await transitionStatus(
        db,
        COLLECTIONS.REFUNDS,
        ref._id,
        REFUND_STATUS_SPEC,
        "refunding",
        "failed",
        tr1Doc.version,
        undefined,
        now,
      );
      throw gwErr;
    }
  }

  // Atomic post-gateway accounting, stock/credit side effects, order status update, and refund completion!
  const completedRef = await db.transaction(async (tx) => {
    if (ref.trigger === "buyer_pre_dispatch") {
      await postLedgerEntry(tx, {
        _id: `pre_ref:${ref._id}`,
        eventType: "quality_refund",
        bizId: ref._id,
        ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
        lines: [
          { accountCode: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, debitFen: amt, creditFen: ZERO_FEN },
          { accountCode: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, debitFen: ZERO_FEN, creditFen: amt },
        ],
        memo: `派单前顾客自动秒退重试完成 ${ref.orderId}`,
        createdAt: now,
      });
    } else if (ref.trigger === "quality_defect") {
      await postLedgerEntry(tx, {
        _id: ledgerKeyQualityRefund(ref._id),
        eventType: "quality_refund",
        bizId: ref._id,
        ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
        lines: [
          { accountCode: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, debitFen: amt, creditFen: ZERO_FEN },
          { accountCode: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, debitFen: ZERO_FEN, creditFen: amt },
        ],
        memo: `质量瑕疵全额退买家（不结该单工价，不倒扣织女其他应得）`,
        createdAt: now,
      });
      if (pkg.assignedWeaverId) {
        await tx.atomicUpdate<UserDoc>(
          COLLECTIONS.USERS,
          pkg.assignedWeaverId,
          () => true,
          (u) => ({ ...u, creditScore: Math.max(0, u.creditScore - 15), updatedAt: now }),
        );
      }
    } else if (ref.trigger === "logistics_loss") {
      await postLedgerEntry(tx, {
        _id: ledgerKeyLossComp(pkg._id),
        eventType: "loss_comp",
        bizId: pkg._id,
        ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
        lines: [
          { accountCode: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, debitFen: amt, creditFen: ZERO_FEN },
          { accountCode: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, debitFen: ZERO_FEN, creditFen: amt },
        ],
        memo: `快递丢损平台兜底赔买家（照常给织女结全量工价）`,
        createdAt: now,
      });
      if (pkg.assignedWeaverId) {
        const { craftTotal, yarnAccrualTotal } = sumPackageCraftAndYarn(pkg);
        const shipDoc = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
        let selfShipReimb = ZERO_FEN;
        if (shipDoc?.fulfillMode === "weaver_self_ship" && shipDoc.selfShipReimbFen) {
          selfShipReimb = shipDoc.selfShipReimbFen;
        }
        await accrueSettledPackage(tx, {
          packageId: pkg._id,
          weaverId: pkg.assignedWeaverId,
          ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
          craftFeeFen: craftTotal,
          weaverShipShareFen: ZERO_FEN,
          yarnPoolAccrualFen: yarnAccrualTotal,
          selfShipReimbFen: selfShipReimb,
          nowUtcMs: now,
        });
      }
    } else if (ref.trigger === "buyer_in_making") {
      await registerCancelledPackageToWeaverStock(tx, pkg, now);
      await postLedgerEntry(tx, {
        _id: `cancel_made_ref:${ref._id}`,
        eventType: "quality_refund",
        bizId: ref._id,
        ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
        lines: [
          { accountCode: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, debitFen: amt, creditFen: ZERO_FEN },
          { accountCode: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, debitFen: ZERO_FEN, creditFen: amt },
        ],
        memo: `开工后买家取消退款，成品转入余货专区`,
        createdAt: now,
      });
    } else if (ref.trigger === "buyer_return_7d") {
      await postLedgerEntry(tx, {
        _id: `ret7d_ref:${ref._id}`,
        eventType: "quality_refund",
        bizId: ref._id,
        ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
        lines: [
          { accountCode: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, debitFen: amt, creditFen: ZERO_FEN },
          { accountCode: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, debitFen: ZERO_FEN, creditFen: amt },
        ],
        memo: `签收7天无理由退货退款（寄回运营收件点验收，不计入织女居家现货）`,
        createdAt: now,
      });
    }

    if (ord) {
      await tx.atomicUpdate<OrderDoc>(
        COLLECTIONS.ORDERS,
        ord._id,
        () => true,
        (cur) => ({ ...cur, status: "refunded", updatedAt: now }),
      );
    }

    const tr2 = await transitionStatus(
      tx,
      COLLECTIONS.REFUNDS,
      ref._id,
      REFUND_STATUS_SPEC,
      "refunding",
      "succeeded",
      tr1Doc.version,
      () => ({
        wxRefundId,
        completedAt: now,
        ...(ref.trigger === "logistics_loss" ? { courierClaimStatus: "pending" as const } : {}),
        ...(ref.trigger === "buyer_return_7d" ? { returnStationStatus: "received_at_station" as const } : {}),
      }),
      now,
    );
    if (!tr2.moved || !tr2.doc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "退款单状态竞争冲突");
    }
    return tr2.doc;
  });

  if (ref.trigger === "buyer_in_making" && pkg.assignedWeaverId) {
    await compactWeaverQueue(db, pkg.assignedWeaverId, now);
  }

  return completedRef;
}

const DEFAULT_DOUYIN_RETURN_ADVANCE_BP = 5000; // 50% default until F-3 locks final ratio

/**
 * Records a Douyin 7-day no-reason return received at the platform return station (2026-11-30 Issue 1).
 * Transitions `signed -> returned`, pays Stage 1 partial craft advance + yarn pool accrual to the weaver,
 * and records the remaining balance pending resale (NEVER registers returned goods into weaver home stock).
 */
export async function recordDouyinReturnAtStation(
  db: DbAdapter,
  params: {
    packageId: string;
    adminUserId: string;
    advanceRatioBp?: number;
    advanceFen?: number;
    reason?: string;
    nowUtcMs?: number;
  },
): Promise<{
  refund: RefundDoc;
  advanceFen: Fen;
  remainingBalanceFen: Fen;
  yarnAccrualFen: Fen;
}> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
  }
  if (pkg.channel !== "douyin_online") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仅抖店渠道包裹适用退货站点二段结款登记");
  }
  if (pkg.status !== "signed") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 (${pkg.status}) 不可登记 7 天无理由退回站点`);
  }
  if (!pkg.assignedWeaverId) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "包裹缺少承接织女记录");
  }

  const { craftTotal, yarnAccrualTotal } = sumPackageCraftAndYarn(pkg);
  const safeCraftTotal = asPositiveFen(craftTotal);

  let advanceFen: Fen;
  if (params.advanceFen !== undefined) {
    advanceFen = asPositiveFen(params.advanceFen);
    if (advanceFen > safeCraftTotal) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退货首期先付金额不得超过该包纯工价总额");
    }
  } else {
    let ratioBp = params.advanceRatioBp;
    if (ratioBp === undefined) {
      const cfg = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "settlementPolicy");
      const rawCfgBp =
        cfg?.douyinReturnAdvanceBp ??
        (cfg?.value as Record<string, unknown> | undefined)?.douyinReturnAdvanceBp;
      ratioBp =
        typeof rawCfgBp === "number" && Number.isInteger(rawCfgBp) && rawCfgBp >= 1 && rawCfgBp <= 10000
          ? rawCfgBp
          : DEFAULT_DOUYIN_RETURN_ADVANCE_BP;
    }
    if (!Number.isInteger(ratioBp) || ratioBp < 1 || ratioBp > 10000) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "advanceRatioBp 须为 1-10000 之间的整数万分比");
    }
    const rawAdv = Math.floor((safeCraftTotal * ratioBp) / 10000);
    advanceFen = asPositiveFen(Math.max(1, Math.min(safeCraftTotal, rawAdv)));
  }

  const remainingBalanceFen = subFen(safeCraftTotal, advanceFen);
  const weaverId = pkg.assignedWeaverId;
  const primaryOrderId = pkg.orderIds[0] ?? pkg._id;
  const priorRefs = await db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: primaryOrderId });
  const rId = refundId(primaryOrderId, priorRefs.length + 1);

  const refDoc: RefundDoc = {
    _id: rId,
    orderId: primaryOrderId,
    packageId: pkg._id,
    channel: "douyin_online",
    trigger: "buyer_return_7d",
    autoApproved: false,
    amountFen: safeCraftTotal,
    weaverCraftPolicy: "keep_paid",
    status: "succeeded",
    operatorId: params.adminUserId,
    reason: params.reason?.trim() || "抖店 7 天无理由退回平台退货站点",
    returnStationStatus: "received_at_station",
    returnAdvanceFen: advanceFen,
    returnBalanceFen: remainingBalanceFen,
    version: 1,
    createdAt: now,
    completedAt: now,
  };

  await db.transaction(async (tx) => {
    const pTr = await transitionStatus(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      pkg._id,
      ORDER_PACKAGE_STATUS_SPEC,
      "signed",
      "returned",
      pkg.version,
      undefined,
      now,
    );
    if (!pTr.moved) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已变更，退货登记冲突");
    }

    const ins = await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, refDoc);
    if (!ins.inserted) {
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该订单包已存在退货单：${rId}`);
    }

    const lines: LedgerLine[] = [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: advanceFen, creditFen: ZERO_FEN },
      {
        accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
        subAccountId: weaverId,
        debitFen: ZERO_FEN,
        creditFen: advanceFen,
      },
    ];
    if (yarnAccrualTotal > 0) {
      lines.push(
        { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: yarnAccrualTotal, creditFen: ZERO_FEN },
        {
          accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL,
          subAccountId: weaverId,
          debitFen: ZERO_FEN,
          creditFen: yarnAccrualTotal,
        },
      );
    }

    await postLedgerEntry(tx, {
      _id: ledgerKeyReturnAdvance(pkg._id),
      eventType: "return_advance",
      bizId: pkg._id,
      ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
      payeeId: weaverId,
      lines,
      memo: `抖店7天退回平台站点 ${pkg._id} 先付织女部分工价与毛线额度`,
      createdAt: now,
    });
  });

  return {
    refund: refDoc,
    advanceFen,
    remainingBalanceFen,
    yarnAccrualFen: yarnAccrualTotal,
  };
}

/**
 * Completes Stage 2 payout when a returned item at the platform return station is resold:
 * pays the remaining craft fee balance (`returnBalanceFen`) to the original weaver atomically and idempotently.
 */
export async function completeReturnStationResale(
  db: DbAdapter,
  params: {
    refundId: string;
    adminUserId: string;
    resaleOrderId: string;
    resalePriceFen?: number;
    nowUtcMs?: number;
  },
): Promise<{ refund: RefundDoc; paidBalanceFen: Fen }> {
  const now = params.nowUtcMs ?? Date.now();
  const resaleOrderId = params.resaleOrderId.trim();
  if (!resaleOrderId) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "重售补付尾款须提供新订单号 resaleOrderId");
  }
  const ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, params.refundId);
  if (!ref) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `退货记录不存在：${params.refundId}`);
  }
  if (ref.trigger !== "buyer_return_7d" || ref.returnStationStatus !== "received_at_station") {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `退货单当前状态 (${ref.returnStationStatus ?? "none"}) 不可执行重售补尾款`,
    );
  }
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
  if (!pkg || !pkg.assignedWeaverId) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `关联订单包或织女不存在：${ref.packageId}`);
  }

  const resalePriceFen =
    params.resalePriceFen !== undefined ? asNonNegativeFen(params.resalePriceFen) : undefined;
  const balanceFen = ref.returnBalanceFen ? asNonNegativeFen(ref.returnBalanceFen) : ZERO_FEN;

  const updatedRef = await db.transaction(async (tx) => {
    const upd = await tx.atomicUpdate<RefundDoc>(
      COLLECTIONS.REFUNDS,
      ref._id,
      (cur) => cur.version === ref.version && cur.returnStationStatus === "received_at_station",
      (cur) => ({
        ...cur,
        returnStationStatus: "resold",
        resaleOrderId,
        resalePriceFen,
        resoldAt: now,
        operatorId: params.adminUserId,
        version: cur.version + 1,
      }),
    );
    if (!upd.updated || !upd.doc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "退货站点状态竞争冲突，请刷新重试");
    }

    if (balanceFen > 0) {
      await postLedgerEntry(tx, {
        _id: ledgerKeyReturnResaleBalance(pkg._id),
        eventType: "return_resale_balance",
        bizId: pkg._id,
        ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
        payeeId: pkg.assignedWeaverId!,
        lines: [
          { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: balanceFen, creditFen: ZERO_FEN },
          {
            accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
            subAccountId: pkg.assignedWeaverId!,
            debitFen: ZERO_FEN,
            creditFen: balanceFen,
          },
        ],
        memo: `退货站点二次售出 (${resaleOrderId}) 补付织女剩余工价尾款`,
        createdAt: now,
      });
    }
    return upd.doc;
  });

  return { refund: updatedRef, paidBalanceFen: balanceFen };
}

/**
 * Records courier loss on any shipped package (including Douyin channel):
 * pays the weaver 100% craft fee + yarn pool immediately, and opens a `pending` courier compensation claim.
 */
export async function recordPackageLogisticsLoss(
  db: DbAdapter,
  params: {
    packageId: string;
    adminUserId: string;
    buyerRefundFen?: number;
    reason?: string;
    nowUtcMs?: number;
  },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
  }
  if (pkg.status !== "shipped") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `仅在途包裹 (shipped) 可登记快递丢件，当前为 ${pkg.status}`);
  }
  if (!pkg.assignedWeaverId) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "包裹缺少承接织女记录");
  }

  const { craftTotal, yarnAccrualTotal } = sumPackageCraftAndYarn(pkg);
  const primaryOrderId = pkg.orderIds[0] ?? pkg._id;

  const [shipDoc, orderMap, priorRefs] = await Promise.all([
    db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)),
    params.buyerRefundFen === undefined && pkg.orderIds.length > 0
      ? getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds)
      : Promise.resolve(new Map<string, OrderDoc>()),
    db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: primaryOrderId }),
  ]);
  const selfShipReimb =
    shipDoc?.fulfillMode === "weaver_self_ship" && shipDoc.selfShipReimbFen
      ? shipDoc.selfShipReimbFen
      : ZERO_FEN;

  let buyerRefundFen: Fen;
  if (params.buyerRefundFen !== undefined) {
    buyerRefundFen = asNonNegativeFen(params.buyerRefundFen);
  } else {
    let summed = ZERO_FEN;
    for (const ordId of pkg.orderIds) {
      const ord = orderMap.get(ordId);
      if (ord) summed = addFen(summed, ord.totalPaidFen);
    }
    buyerRefundFen = summed;
  }

  const rId = refundId(primaryOrderId, priorRefs.length + 1);
  const refDoc: RefundDoc = {
    _id: rId,
    orderId: primaryOrderId,
    packageId: pkg._id,
    channel: pkg.channel,
    trigger: "logistics_loss",
    autoApproved: false,
    amountFen: buyerRefundFen > 0 ? buyerRefundFen : craftTotal,
    weaverCraftPolicy: "keep_paid",
    status: "succeeded",
    operatorId: params.adminUserId,
    reason: params.reason?.trim() || "快递在途丢件：先结织女全额工价，平台向快递公司理赔",
    courierClaimStatus: "pending",
    version: 1,
    createdAt: now,
    completedAt: now,
  };

  await db.transaction(async (tx) => {
    const pTr = await transitionStatus(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      pkg._id,
      ORDER_PACKAGE_STATUS_SPEC,
      "shipped",
      "lost_compensated",
      pkg.version,
      undefined,
      now,
    );
    if (!pTr.moved) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突");
    }

    const ins = await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, refDoc);
    if (!ins.inserted) {
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `丢件理赔单已存在：${rId}`);
    }

    if (buyerRefundFen > 0) {
      const creditAcc =
        pkg.channel === "mp_wechat"
          ? LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH
          : LEDGER_ACCOUNT_CODES.ASSET_DOUYIN_AR;
      await postLedgerEntry(tx, {
        _id: ledgerKeyLossComp(pkg._id),
        eventType: "loss_comp",
        bizId: pkg._id,
        ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
        lines: [
          { accountCode: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, debitFen: buyerRefundFen, creditFen: ZERO_FEN },
          { accountCode: creditAcc, debitFen: ZERO_FEN, creditFen: buyerRefundFen },
        ],
        memo: `快递丢件赔付买家（照常给织女结全额工价，待快递理赔）`,
        createdAt: now,
      });
    }

    await accrueSettledPackage(tx, {
      packageId: pkg._id,
      weaverId: pkg.assignedWeaverId!,
      ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
      craftFeeFen: craftTotal,
      weaverShipShareFen: ZERO_FEN,
      yarnPoolAccrualFen: yarnAccrualTotal,
      selfShipReimbFen: selfShipReimb,
      nowUtcMs: now,
    });
  });

  return refDoc;
}

/**
 * Records courier compensation received by the platform after a `logistics_loss` event
 * (or writes off an unrecoverable claim), offsetting `EXP_LOSS_COMP` into `ASSET_BANK_CASH`.
 */
export async function recordCourierClaimRecovery(
  db: DbAdapter,
  params: {
    refundId: string;
    adminUserId: string;
    claimedFen?: number;
    claimRefNo?: string;
    writeOff?: boolean;
    nowUtcMs?: number;
  },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, params.refundId);
  if (!ref) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `理赔关联退款单不存在：${params.refundId}`);
  }
  if (ref.trigger !== "logistics_loss" || ref.status !== "succeeded") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "仅已生效的快递丢件单支持登记快递理赔");
  }
  if (ref.courierClaimStatus === "claimed" || ref.courierClaimStatus === "written_off") {
    throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该丢件单已完成快递理赔结案 (${ref.courierClaimStatus})`);
  }

  if (params.writeOff) {
    const upd = await db.atomicUpdate<RefundDoc>(
      COLLECTIONS.REFUNDS,
      ref._id,
      (cur) => cur.version === ref.version && cur.courierClaimStatus !== "claimed" && cur.courierClaimStatus !== "written_off",
      (cur) => ({
        ...cur,
        courierClaimStatus: "written_off",
        courierClaimedFen: ZERO_FEN,
        courierClaimRefNo: params.claimRefNo?.trim() || "WRITTEN_OFF",
        courierClaimUpdatedAt: now,
        operatorId: params.adminUserId,
        version: cur.version + 1,
      }),
    );
    if (!upd.updated || !upd.doc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "快递理赔状态冲突");
    }
    return upd.doc;
  }

  const claimedFen = asPositiveFen(params.claimedFen ?? 0);
  const claimRefNo = params.claimRefNo?.trim() ?? "";
  if (!claimRefNo) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "登记快递理赔到账须填写理赔单号 claimRefNo");
  }

  return db.transaction(async (tx) => {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
    const upd = await tx.atomicUpdate<RefundDoc>(
      COLLECTIONS.REFUNDS,
      ref._id,
      (cur) => cur.version === ref.version && cur.courierClaimStatus !== "claimed" && cur.courierClaimStatus !== "written_off",
      (cur) => ({
        ...cur,
        courierClaimStatus: "claimed",
        courierClaimedFen: claimedFen,
        courierClaimRefNo: claimRefNo,
        courierClaimUpdatedAt: now,
        operatorId: params.adminUserId,
        version: cur.version + 1,
      }),
    );
    if (!upd.updated || !upd.doc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "快递理赔状态冲突");
    }

    await postLedgerEntry(tx, {
      _id: ledgerKeyCourierClaim(ref._id),
      eventType: "courier_claim",
      bizId: ref._id,
      ...(pkg?.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
      lines: [
        { accountCode: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, debitFen: claimedFen, creditFen: ZERO_FEN },
        { accountCode: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, debitFen: ZERO_FEN, creditFen: claimedFen },
      ],
      memo: `快递公司丢件理赔到账 (${claimRefNo}) 冲减平台丢件垫付`,
      createdAt: now,
    });

    return upd.doc;
  });
}
