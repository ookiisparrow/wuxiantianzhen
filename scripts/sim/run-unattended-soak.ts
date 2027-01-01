import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  AppError,
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  MINUTE_MS,
  asAddressId,
  asFen,
  asOrderId,
  asPackageId,
  asPatternId,
  asProductId,
  asRefundId,
  asSkuCode,
  asTicketId,
  asTrackingNo,
  asUserId,
  asYarnCode,
  toCstDate,
  type AddressDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PackageItemSnapshot,
  type PatternDoc,
  type PaymentDoc,
  type ProductDoc,
  type RefundDoc,
  type ShipmentDoc,
  type StyleDoc,
  type TicketDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type YarnCatalogDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  assertWorldInvariants,
  checkWorldInvariants,
  createMockExternalPorts,
  dispatchCloudAction,
  paymentId,
  shipmentId,
  signAdminJwt,
  weaverAccountId,
  type ApiResponse,
  type CloudRequestContext,
  type WebhookSecretsConfig,
} from "@wxtz/cloud";

const SOAK_JWT_SECRET = "wxtz-soak-admin-jwt-secret-key-2026-min32";
const SOAK_BANK_KEY = "wxtz-soak-bank-aes256-key-2026-min32";
const SOAK_PASSCODE = "wxtz-soak-passcode-2026";
const SOAK_WEBHOOK_URL = "https://hooks.example.com/wxtz-soak-alert";

// 2026-12-14 00:00:00 CST (Monday) -> 72h spans 3 full CST days including overnight + daytime windows
const T0 = Date.UTC(2026, 11, 13, 16, 0, 0);
const TOTAL_HOURS = 72;
const FIVE_MIN_TICKS = (TOTAL_HOURS * 60) / 5; // 864

const OUTAGE_START_MS = T0 + 2 * HOUR_MS; // Day 1 02:00 CST
const OUTAGE_END_MS = T0 + 5 * HOUR_MS; // Day 1 05:00 CST (3h webhook outage)
const CRITICAL_HALT_START_MS = T0 + 9 * HOUR_MS; // Day 1 09:00 CST
const CRITICAL_HALT_END_MS = T0 + 10 * HOUR_MS; // Day 1 10:00 CST
const REFRESH_DROP_AT_MS = T0 + 12 * HOUR_MS; // Day 1 12:00 CST
const RISK_PAUSE_START_MS = T0 + 32 * HOUR_MS; // Day 2 08:00 CST
const RISK_PAUSE_END_MS = T0 + 44 * HOUR_MS; // Day 2 20:00 CST (12h daytime = three 4h windows)
const CLOCK_SKEW_AHEAD_MS = 40 * MINUTE_MS;

interface WebhookAttempt {
  simNowUtcMs: number;
  cstHour: number;
  kind: string;
  severity: string;
  title: string;
  delivered: boolean;
  httpStatus: number;
  inOutageWindow: boolean;
}

interface ExternalBookingRecord {
  packageId: string;
  thirdOrderId: string;
  taskId: string;
  bookedAt: number;
}

interface InvariantResult {
  passed: boolean;
  details: Record<string, unknown>;
}

function makeSignedWxPayRefundEvent(params: {
  payload: Record<string, unknown>;
  platformPrivateKeyPem: string;
  apiV3Key: string;
  nowUtcMs: number;
}): { headers: Record<string, string>; rawBody: string } {
  const nonce = "1234567890ab";
  const aad = "refund";
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(params.apiV3Key, "utf8"), Buffer.from(nonce, "utf8"));
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(params.payload), "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
  const rawBody = JSON.stringify({
    id: `EV_SOAK_REFUND_${params.nowUtcMs}`,
    event_type: "REFUND.SUCCESS",
    resource_type: "encrypt-resource",
    resource: {
      algorithm: "AEAD_AES_256_GCM",
      ciphertext,
      nonce,
      associated_data: aad,
    },
  });
  const ts = String(Math.floor(params.nowUtcMs / 1000));
  const hdrNonce = "hdr_nonce_soak_wxpay";
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${ts}\n${hdrNonce}\n${rawBody}\n`, "utf8");
  signer.end();
  return {
    headers: {
      "Wechatpay-Timestamp": ts,
      "Wechatpay-Nonce": hdrNonce,
      "Wechatpay-Signature": signer.sign(params.platformPrivateKeyPem, "base64"),
    },
    rawBody,
  };
}

function makeItemSnapshot(): PackageItemSnapshot {
  return {
    skuCode: asSkuCode("TZ-SOAK-01"),
    skuName: "天真宝宝·仿真款",
    qty: 1,
    standardMin: 90,
    yarnBomSnapshot: [],
    materialCostFen: asFen(176),
    craftFeeFen: asFen(2800),
    yarnPoolAccrualFen: asFen(510),
    weaverShipShareFen: asFen(300),
    saleType: "made_to_order",
  };
}

async function runSoak(): Promise<{
  ok: boolean;
  simulation: Record<string, unknown>;
  invariants: Record<string, InvariantResult>;
}> {
  const db = new InMemoryDb({ worldInvariantOptions: { skipLedgerReplay: true } });
  const ports = createMockExternalPorts();
  const rsa = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const apiV3Key = "0123456789abcdef0123456789abcdef";
  const webhookSecrets: WebhookSecretsConfig = {
    wxpayPlatformPublicKeyPem: rsa.publicKey,
    wxpayApiV3Key: apiV3Key,
  };

  let simNow = T0;
  const webhookAttempts: WebhookAttempt[] = [];
  const externalBookingsByPkg = new Map<string, ExternalBookingRecord[]>();
  const bookedByThirdOrderId = new Map<string, ExternalBookingRecord>();
  const gatewaySucceededRefunds = new Map<string, { wxRefundId: string; orderId: string; amountFen: number }>();
  let kdBookingSeq = 0;

  // Fault 2: Kuaidi100 ambiguous timeout after booking + realistic duplicate-thirdOrderId rejection on retry
  ports.logistics.scheduleDoorstepPickup = async (req) => {
    const thirdOrderId = req.thirdOrderId ?? req.packageId;
    if (bookedByThirdOrderId.has(thirdOrderId)) {
      throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "duplicate thirdOrderId", { returnCode: "400" });
    }
    kdBookingSeq += 1;
    const taskId = `kd_soak_task_${kdBookingSeq}`;
    const orderId = `kd_soak_ord_${kdBookingSeq}`;
    const rec: ExternalBookingRecord = { packageId: req.packageId, thirdOrderId, taskId, bookedAt: simNow };
    bookedByThirdOrderId.set(thirdOrderId, rec);
    const list = externalBookingsByPkg.get(req.packageId) ?? [];
    list.push(rec);
    externalBookingsByPkg.set(req.packageId, list);
    if (req.packageId === "pkg_soak_kd" && list.length === 1) {
      throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "Kuaidi100 request timeout");
    }
    return {
      taskId,
      orderId,
      pickupCode: `P${String(kdBookingSeq).padStart(4, "0")}`,
      carrierCode: "sf",
      trackingNo: `SF900000000${kdBookingSeq}`,
    };
  };

  // Fault 3: WxPay refund ambiguous timeout after gateway actually refunded + queryRefund returns SUCCESS
  ports.payment.initiateRefund = async (req) => {
    const wxRefundId = `wx_soak_ref_${req.outRefundNo}`;
    gatewaySucceededRefunds.set(req.outRefundNo, {
      wxRefundId,
      orderId: req.outTradeNo.replace(/^WXTZ_/, ""),
      amountFen: req.refundFen,
    });
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "WeChat Pay refund timeout after gateway commit");
  };
  ports.payment.queryRefund = async (req) => {
    const hit = gatewaySucceededRefunds.get(req.outRefundNo);
    if (hit) {
      return { refundId: hit.wxRefundId, wxRefundId: hit.wxRefundId, status: "SUCCESS", amountFen: asFen(hit.amountFen) };
    }
    return { refundId: `wx_unknown_${req.outRefundNo}`, status: "PROCESSING" };
  };

  // Intercept globalThis.fetch to capture alert webhooks and inject Fault 4 (3h outage)
  const originalFetch = globalThis.fetch;
  const interceptedFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== SOAK_WEBHOOK_URL) {
      throw new Error(`Soak harness blocked unexpected external fetch: ${url}`);
    }
    const rawBody = typeof init?.body === "string" ? init.body : "";
    let parsed: Record<string, unknown> = {};
    try {
      parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }
    const inOutageWindow = simNow >= OUTAGE_START_MS && simNow < OUTAGE_END_MS;
    const httpStatus = inOutageWindow ? 503 : 200;
    const cstHour = toCstDate(simNow).getUTCHours();
    webhookAttempts.push({
      simNowUtcMs: simNow,
      cstHour,
      kind: String(parsed.event ?? parsed.kind ?? "unknown"),
      severity: String(parsed.severity ?? "unknown"),
      title: String(parsed.title ?? ""),
      delivered: !inOutageWindow,
      httpStatus,
      inOutageWindow,
    });
    return new Response(
      JSON.stringify(inOutageWindow ? { ok: false, error: "simulated_3h_webhook_outage" } : { ok: true }),
      { status: httpStatus, headers: { "Content-Type": "application/json; charset=utf-8" } },
    );
  };
  globalThis.fetch = interceptedFetch;

  const baseCtx = (nowUtcMs: number, extra: Partial<CloudRequestContext> = {}): CloudRequestContext => ({
    db,
    ports,
    adminJwtSecret: SOAK_JWT_SECRET,
    adminPasscode: SOAK_PASSCODE,
    bankCryptoSecret: SOAK_BANK_KEY,
    webhookSecrets,
    wxpayMchId: "MCH_01",
    envStage: "prod",
    nowUtcMs,
    ...extra,
  });

  const call = (action: string, payload: Record<string, unknown>, nowUtcMs: number, extra?: Partial<CloudRequestContext>): Promise<ApiResponse> =>
    dispatchCloudAction(baseCtx(nowUtcMs, extra), action, payload);

  const heartbeatAdminToken = signAdminJwt(
    { sub: "usr_admin_soak", role: "admin", exp: T0 + 30 * DAY_MS },
    SOAK_JWT_SECRET,
  );
  let uncaughtExceptions = 0;
  const onUncaught = (err: unknown) => {
    uncaughtExceptions += 1;
    console.error("[sim:soak] uncaught:", err instanceof Error ? err.stack || err.message : String(err));
  };
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onUncaught);

  try {
    // Configure cloud alert webhook via real admin route
    const whCfgRes = await call(
      "admin.setAlertWebhook",
      { url: SOAK_WEBHOOK_URL, enabled: true },
      T0,
      { adminToken: heartbeatAdminToken },
    );
    if (!whCfgRes.ok) {
      throw new Error(`Soak setup admin.setAlertWebhook failed: ${whCfgRes.code}: ${whCfgRes.message}`);
    }

    // Seed catalog, users, addresses
    const yarn: YarnCatalogDoc = {
      _id: asYarnCode("YARN-SOAK-01"),
      name: "奶白4股棉",
      brand: "江南线厂",
      itemType: "yarn",
      isBase12: true,
      isMaterialPack: false,
      unitWeightG: 50,
      unitCostFen: asFen(400),
      supplierId: "SUP_SOAK_01",
      supplierSkuCode: "SOAK-4P-001",
      status: "active",
    };
    const pattern: PatternDoc = {
      _id: asPatternId("pat_soak_01"),
      skuCode: asSkuCode("TZ-SOAK-01"),
      version: 1,
      parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "环起 6X", stitchCount: 6 }] }],
      authorUserId: "usr_admin_soak",
      status: "approved",
      updatedAt: T0,
    };
    const style: StyleDoc = {
      _id: asSkuCode("TZ-SOAK-01"),
      name: "天真宝宝·仿真款",
      riskClass: "core",
      standardMin: 90,
      patternId: asPatternId("pat_soak_01"),
      yarnBom: [{ yarnCode: "YARN-SOAK-01", netWeightG: 20 }],
      wasteRateBp: 1000,
      extraAccessoryCostFen: asFen(0),
      materialCostFen: asFen(176),
      yarnPoolAccrualFen: asFen(510),
      craftFeeFen: asFen(2800),
      weaverShipShareFen: asFen(300),
      ownerType: "platform",
      qcOwner: "reviewer_or_admin",
      royaltyFen: asFen(0),
      creatorQcFeeFen: asFen(0),
      trafficCommissionBp: 0,
      requiresEnrollment: false,
      status: "active",
    };
    const product: ProductDoc = {
      _id: asProductId("prod_soak_01"),
      skuCode: asSkuCode("TZ-SOAK-01"),
      saleType: "made_to_order",
      title: "天真宝宝·仿真款",
      coverFileIds: ["c1"],
      detailFileIds: ["d1"],
      priceFen: asFen(5800),
      buyerShipFeeFen: asFen(0),
      etaText: "3-5天",
      sortOrder: 1,
      isOnSale: true,
      updatedAt: T0,
    };
    const weaver1: UserDoc = {
      _id: asUserId("usr_w_soak_1"),
      roles: ["weaver"],
      weaverOpenid: "oid_w_soak_1",
      phone: "13800001001",
      nickname: "织女仿真1",
      realName: "林芳",
      weaverNo: "ZJ26101",
      regionCode: "jzh",
      cityQuotaKey: "浙江省-杭州市",
      pool: "mp",
      funnelStage: "approved",
      verifyLevel: "payee",
      tags: [],
      acceptingOrders: true,
      acceptsTrial: false,
      restDays: [],
      dailyCapacityMin: 240,
      speedFactor: 1.0,
      creditScore: 100,
      stockQuota: {},
      consecutiveTimeouts: 0,
      shippingMode: "auto_pickup",
      defaultSendAddrId: asAddressId("addr_w_soak_1"),
      exitStatus: "active",
      createdAt: T0,
      updatedAt: T0,
    };
    const weaverMismatch: UserDoc = {
      ...weaver1,
      _id: asUserId("usr_w_mismatch"),
      weaverOpenid: "oid_w_mismatch",
      phone: "13800001002",
      nickname: "织女对账异常",
      weaverNo: "ZJ26102",
      acceptingOrders: false,
    };
    const buyer1: UserDoc = {
      _id: asUserId("usr_soak_buyer"),
      roles: ["buyer"],
      buyerOpenid: "oid_soak_buyer",
      phone: "13900001001",
      nickname: "买家仿真1",
      funnelStage: "none",
      verifyLevel: "phone",
      tags: [],
      acceptingOrders: false,
      acceptsTrial: false,
      restDays: [],
      dailyCapacityMin: 0,
      speedFactor: 1.0,
      creditScore: 100,
      stockQuota: {},
      consecutiveTimeouts: 0,
      shippingMode: "auto_pickup",
      createdAt: T0,
      updatedAt: T0,
    };
    const weaverAddr: AddressDoc = {
      _id: asAddressId("addr_w_soak_1"),
      ownerUserId: asUserId("usr_w_soak_1"),
      type: "weaver_send",
      contactName: "林芳",
      contactPhone: "13800001001",
      province: "浙江省",
      city: "杭州市",
      district: "西湖区",
      detail: "文三路88号",
      isDefault: true,
      createdAt: T0,
      updatedAt: T0,
    };
    const buyerAddr: AddressDoc = {
      _id: asAddressId("addr_b_soak_1"),
      ownerUserId: asUserId("usr_soak_buyer"),
      type: "buyer_recv",
      contactName: "陈买家",
      contactPhone: "13900001001",
      province: "浙江省",
      city: "杭州市",
      district: "拱墅区",
      detail: "湖墅南路10号",
      isDefault: true,
      createdAt: T0,
      updatedAt: T0,
    };
    const mismatchAccount: WeaverAccountDoc = {
      _id: weaverAccountId("usr_w_mismatch"),
      userId: asUserId("usr_w_mismatch"),
      yarnPoolBalanceFen: asFen(0),
      payableBalanceFen: asFen(500),
      depositFen: asFen(0),
      version: 1,
      updatedAt: T0,
    };

    // Fault 2 seed: mp_wechat ready_to_ship package scheduled for kuaidi100 pickup
    const kdOrder: OrderDoc = {
      _id: asOrderId("ord_soak_kd"),
      channel: "mp_wechat",
      buyerUserId: asUserId("usr_soak_buyer"),
      receiverAddrId: asAddressId("addr_b_soak_1"),
      skuCode: asSkuCode("TZ-SOAK-01"),
      qty: 1,
      totalPaidFen: asFen(5800),
      buyerShipFeeFen: asFen(0),
      status: "paid",
      paidAt: T0,
      createdAt: T0,
      updatedAt: T0,
    };
    const kdPkg: OrderPackageDoc = {
      _id: asPackageId("pkg_soak_kd"),
      channel: "mp_wechat",
      poolTarget: "mp",
      orderIds: [asOrderId("ord_soak_kd")],
      externalOrderIds: ["ord_soak_kd"],
      buyerUserId: asUserId("usr_soak_buyer"),
      buyerProvince: "浙江省",
      buyerCity: "杭州市",
      itemsSnapshot: [makeItemSnapshot()],
      totalMin: 90,
      status: "ready_to_ship",
      assignedWeaverId: asUserId("usr_w_soak_1"),
      isReadyStockReuse: false,
      attemptCount: 1,
      reviewMode: "required",
      dispatchableAt: T0,
      version: 1,
      updatedAt: T0,
    };
    const kdShip: ShipmentDoc = {
      _id: shipmentId("pkg_soak_kd"),
      packageId: asPackageId("pkg_soak_kd"),
      fulfillMode: "kuaidi100_pickup",
      senderAddrId: asAddressId("addr_w_soak_1"),
      receiverAddrId: asAddressId("addr_b_soak_1"),
      pickupRetryCount: 0,
      status: "ready_to_ship",
      version: 1,
      updatedAt: T0,
    };

    // Fault 3 seed: mp_wechat paid order for refund timeout + later REFUND.SUCCESS webhook
    const refOrder: OrderDoc = {
      _id: asOrderId("ord_soak_refund"),
      channel: "mp_wechat",
      buyerUserId: asUserId("usr_soak_buyer"),
      receiverAddrId: asAddressId("addr_b_soak_1"),
      skuCode: asSkuCode("TZ-SOAK-01"),
      qty: 1,
      totalPaidFen: asFen(5800),
      buyerShipFeeFen: asFen(0),
      status: "paid",
      paidAt: T0,
      createdAt: T0,
      updatedAt: T0,
    };
    const refPayment: PaymentDoc = {
      _id: paymentId("ord_soak_refund"),
      orderId: asOrderId("ord_soak_refund"),
      buyerUserId: asUserId("usr_soak_buyer"),
      mchId: "MCH_01",
      outTradeNo: "WXTZ_ord_soak_refund",
      wxTransactionId: "wx_tx_soak_refund_1",
      amountFen: asFen(5800),
      status: "paid",
      paidAt: T0,
    };
    const refPkg: OrderPackageDoc = {
      _id: asPackageId("pkg_soak_refund"),
      channel: "mp_wechat",
      poolTarget: "mp",
      orderIds: [asOrderId("ord_soak_refund")],
      externalOrderIds: ["ord_soak_refund"],
      buyerUserId: asUserId("usr_soak_buyer"),
      buyerProvince: "浙江省",
      buyerCity: "杭州市",
      itemsSnapshot: [makeItemSnapshot()],
      totalMin: 90,
      status: "waiting_dispatch",
      isReadyStockReuse: false,
      attemptCount: 0,
      reviewMode: "required",
      dispatchableAt: T0 + 10 * DAY_MS, // keep in waiting_dispatch until buyer triggers refund at T0+1h
      version: 1,
      updatedAt: T0,
    };

    // Fault 6 seeds: aged open states (manual_hold > 24h, shipped > 10d, pending_review > 24h)
    const agedManualHoldOrder: OrderDoc = {
      _id: asOrderId("ord_aged_mh"),
      channel: "douyin_online",
      externalOrderId: "6948000000000001001",
      buyerUserId: asUserId("usr_soak_buyer"),
      skuCode: asSkuCode("TZ-SOAK-01"),
      qty: 1,
      totalPaidFen: asFen(5800),
      buyerShipFeeFen: asFen(0),
      status: "paid",
      paidAt: T0,
      createdAt: T0,
      updatedAt: T0,
    };
    const agedManualHoldPkg: OrderPackageDoc = {
      _id: asPackageId("pkg_aged_manual_hold"),
      channel: "douyin_online",
      poolTarget: "live",
      doudianShopId: "D1",
      orderIds: [asOrderId("ord_aged_mh")],
      externalOrderIds: ["6948000000000001001"],
      buyerProvince: "浙江省",
      buyerCity: "杭州市",
      itemsSnapshot: [makeItemSnapshot()],
      totalMin: 90,
      status: "manual_hold",
      preHoldStatus: "waiting_dispatch",
      isReadyStockReuse: false,
      attemptCount: 0,
      reviewMode: "required",
      dispatchableAt: T0,
      version: 1,
      updatedAt: T0,
    };
    const agedShippedOrder: OrderDoc = {
      _id: asOrderId("ord_aged_shipped"),
      channel: "mp_wechat",
      buyerUserId: asUserId("usr_soak_buyer"),
      receiverAddrId: asAddressId("addr_b_soak_1"),
      skuCode: asSkuCode("TZ-SOAK-01"),
      qty: 1,
      totalPaidFen: asFen(5800),
      buyerShipFeeFen: asFen(0),
      status: "paid",
      paidAt: T0 - 11 * DAY_MS,
      createdAt: T0 - 11 * DAY_MS,
      updatedAt: T0 - 10 * DAY_MS,
    };
    const agedShippedPkg: OrderPackageDoc = {
      _id: asPackageId("pkg_aged_shipped"),
      channel: "mp_wechat",
      poolTarget: "mp",
      orderIds: [asOrderId("ord_aged_shipped")],
      externalOrderIds: ["ord_aged_shipped"],
      buyerUserId: asUserId("usr_soak_buyer"),
      buyerProvince: "浙江省",
      buyerCity: "杭州市",
      itemsSnapshot: [makeItemSnapshot()],
      totalMin: 90,
      status: "shipped",
      assignedWeaverId: asUserId("usr_w_soak_1"),
      isReadyStockReuse: false,
      attemptCount: 1,
      reviewMode: "required",
      dispatchableAt: T0 - 11 * DAY_MS,
      shippedAt: T0 - 10 * DAY_MS,
      version: 1,
      updatedAt: T0 - 10 * DAY_MS,
    };
    const agedShippedShip: ShipmentDoc = {
      _id: shipmentId("pkg_aged_shipped"),
      packageId: asPackageId("pkg_aged_shipped"),
      fulfillMode: "weaver_self_ship",
      carrierCode: "yunda",
      trackingNo: asTrackingNo("YD777000111222"),
      pickupRetryCount: 0,
      status: "in_transit",
      pickedUpAt: T0 - 10 * DAY_MS,
      version: 1,
      updatedAt: T0 - 10 * DAY_MS,
    };
    const agedPendingReviewOrder: OrderDoc = {
      _id: asOrderId("ord_aged_pr"),
      channel: "douyin_online",
      externalOrderId: "6948000000000001002",
      buyerUserId: asUserId("usr_soak_buyer"),
      skuCode: asSkuCode("TZ-SOAK-01"),
      qty: 1,
      totalPaidFen: asFen(5800),
      buyerShipFeeFen: asFen(0),
      status: "paid",
      paidAt: T0,
      createdAt: T0,
      updatedAt: T0,
    };
    const agedPendingReviewPkg: OrderPackageDoc = {
      _id: asPackageId("pkg_aged_pending_review"),
      channel: "douyin_online",
      poolTarget: "live",
      doudianShopId: "D1",
      orderIds: [asOrderId("ord_aged_pr")],
      externalOrderIds: ["6948000000000001002"],
      buyerProvince: "浙江省",
      buyerCity: "杭州市",
      itemsSnapshot: [makeItemSnapshot()],
      totalMin: 90,
      status: "waiting_dispatch",
      aftersaleState: "pending_review",
      aftersaleRequestedAt: T0,
      isReadyStockReuse: false,
      attemptCount: 0,
      reviewMode: "required",
      dispatchableAt: T0,
      version: 1,
      updatedAt: T0,
    };

    await db.put(COLLECTIONS.YARN_CATALOG, yarn);
    await db.put(COLLECTIONS.PATTERNS, pattern);
    await db.put(COLLECTIONS.STYLES, style);
    await db.put(COLLECTIONS.PRODUCTS, product);
    await db.put(COLLECTIONS.USERS, weaver1);
    await db.put(COLLECTIONS.USERS, weaverMismatch);
    await db.put(COLLECTIONS.USERS, buyer1);
    await db.put(COLLECTIONS.ADDRESSES, weaverAddr);
    await db.put(COLLECTIONS.ADDRESSES, buyerAddr);
    await db.put(COLLECTIONS.WEAVER_ACCOUNTS, mismatchAccount);
    await db.transaction(async (tx) => {
      if (!(await tx.insert(COLLECTIONS.ORDERS, kdOrder)).inserted) throw new Error(`Failed to insert ${kdOrder._id}`);
      if (!(await tx.insert(COLLECTIONS.ORDER_PACKAGES, kdPkg)).inserted) throw new Error(`Failed to insert ${kdPkg._id}`);
      if (!(await tx.insert(COLLECTIONS.SHIPMENTS, kdShip)).inserted) throw new Error(`Failed to insert ${kdShip._id}`);
      if (!(await tx.insert(COLLECTIONS.ORDERS, refOrder)).inserted) throw new Error(`Failed to insert ${refOrder._id}`);
      if (!(await tx.insert(COLLECTIONS.PAYMENTS, refPayment)).inserted) throw new Error(`Failed to insert ${refPayment._id}`);
      if (!(await tx.insert(COLLECTIONS.ORDER_PACKAGES, refPkg)).inserted) throw new Error(`Failed to insert ${refPkg._id}`);
      if (!(await tx.insert(COLLECTIONS.ORDERS, agedManualHoldOrder)).inserted) throw new Error(`Failed to insert ${agedManualHoldOrder._id}`);
      if (!(await tx.insert(COLLECTIONS.ORDER_PACKAGES, agedManualHoldPkg)).inserted) throw new Error(`Failed to insert ${agedManualHoldPkg._id}`);
      if (!(await tx.insert(COLLECTIONS.ORDERS, agedShippedOrder)).inserted) throw new Error(`Failed to insert ${agedShippedOrder._id}`);
      if (!(await tx.insert(COLLECTIONS.ORDER_PACKAGES, agedShippedPkg)).inserted) throw new Error(`Failed to insert ${agedShippedPkg._id}`);
      if (!(await tx.insert(COLLECTIONS.SHIPMENTS, agedShippedShip)).inserted) throw new Error(`Failed to insert ${agedShippedShip._id}`);
      if (!(await tx.insert(COLLECTIONS.ORDERS, agedPendingReviewOrder)).inserted) throw new Error(`Failed to insert ${agedPendingReviewOrder._id}`);
      if (!(await tx.insert(COLLECTIONS.ORDER_PACKAGES, agedPendingReviewPkg)).inserted) throw new Error(`Failed to insert ${agedPendingReviewPkg._id}`);
    });

    // Fault 1 setup: initial workstation device login at T0
    const loginRes = await call(
      "admin.login",
      { passcode: SOAK_PASSCODE, deviceLabel: "workstation-soak", persistDevice: true },
      T0,
    );
    if (!loginRes.ok) {
      throw new Error(`Soak setup admin.login failed: ${loginRes.code}: ${loginRes.message}`);
    }
    const loginData = loginRes.data as { deviceId: string; refreshToken: string; token: string };
    const wsDeviceId = loginData.deviceId;
    const initialRefreshToken = loginData.refreshToken;

    let refreshDropMetrics: Record<string, unknown> = { executed: false };
    let refundWebhookResponse: ApiResponse | null = null;
    let refundCreatedId: string | null = null;
    let fiveMinWatchdogRuns = 0;
    let hourlyDispatchRuns = 0;
    let watchdogErrorTicks = 0;

    // Main 72h simulated-clock loop (864 five-minute ticks + 72 hourly dispatch ticks)
    for (let tick = 1; tick <= FIVE_MIN_TICKS; tick += 1) {
      simNow = T0 + tick * 5 * MINUTE_MS;

      // Fault 3a: at T0 + 1h, buyer requests refund -> gateway succeeds then times out
      if (simNow === T0 + HOUR_MS) {
        await call(
          "buyer.requestRefund",
          { orderId: "ord_soak_refund", reason: "模拟超时退款" },
          simNow,
          { app: "mp-buyer", openid: "oid_soak_buyer", invocationSource: "mp_client" },
        );
        const refs = await db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: "ord_soak_refund" });
        refundCreatedId = refs[0]?._id ?? null;
      }

      // Fault 3b: at T0 + 1h10m, WeChat Pay delivers signed REFUND.SUCCESS webhook
      if (simNow === T0 + HOUR_MS + 10 * MINUTE_MS && refundCreatedId) {
        const ev = makeSignedWxPayRefundEvent({
          payload: {
            out_refund_no: refundCreatedId,
            refund_id: `wx_soak_ref_${refundCreatedId}`,
            out_trade_no: "WXTZ_ord_soak_refund",
            mchid: "MCH_01",
            refund_status: "SUCCESS",
            amount: { refund: 5800 },
          },
          platformPrivateKeyPem: rsa.privateKey,
          apiV3Key,
          nowUtcMs: simNow,
        });
        refundWebhookResponse = await call(
          "webhook.wxpay",
          { headers: ev.headers, rawBody: ev.rawBody },
          simNow,
        );
      }

      // Fault 4 companion: seed open critical ticket during 3h webhook outage window (02:10 CST)
      if (simNow === OUTAGE_START_MS + 10 * MINUTE_MS) {
        const outageTicket: TicketDoc = {
          _id: asTicketId("tkt_soak_outage_crit"),
          userId: asUserId("usr_w_soak_1"),
          role: "weaver",
          type: "order_issue",
          relatedId: "pkg_soak_outage_test",
          content: "仿真断网窗口内产生的高危工单（验证 3 小时 webhook 故障恢复补发）",
          photoFileIds: [],
          status: "open",
          alertSeverity: "critical",
          version: 1,
          createdAt: simNow,
          updatedAt: simNow,
        };
        if (!(await db.insert(COLLECTIONS.TICKETS, outageTicket)).inserted) throw new Error(`Failed to insert ${outageTicket._id}`);
      }

      // Fault 1: at T0 + 12h, refreshSession commits on cloud, HTTP response drops, client retries old refreshToken 2m later
      if (simNow === REFRESH_DROP_AT_MS) {
        const firstRefresh = await call(
          "admin.refreshSession",
          { deviceId: wsDeviceId, refreshToken: initialRefreshToken },
          simNow,
        );
        // Simulate response loss before workstation persists rotated refreshToken; retry 2m later with old token
        const retryAt = simNow + 2 * MINUTE_MS;
        const retryRefresh = await call(
          "admin.refreshSession",
          { deviceId: wsDeviceId, refreshToken: initialRefreshToken },
          retryAt,
        );
        let heartbeatWithRecoveredTokenOk = false;
        if (retryRefresh.ok) {
          const recoveredToken = String((retryRefresh.data as { token?: string }).token ?? "");
          const hbCheck = await call(
            "admin.workstationHeartbeat",
            { shopId: "D1", phase: "idle", autopilotEnabled: true, running: true, riskPaused: false },
            retryAt,
            { adminToken: recoveredToken },
          );
          heartbeatWithRecoveredTokenOk = hbCheck.ok;
        }
        refreshDropMetrics = {
          executed: true,
          initialRefreshOk: firstRefresh.ok,
          retryAfter2mOk: retryRefresh.ok,
          retryErrorCode: retryRefresh.ok ? null : retryRefresh.code,
          retryErrorMessage: retryRefresh.ok ? null : retryRefresh.message,
          heartbeatWithRecoveredTokenOk,
        };
      }

      // Fault 5: workstation heartbeat every 5m, with +40m clock skew during Phase A (criticalHalt) and Phase B (riskPaused)
      const inCriticalHalt = simNow >= CRITICAL_HALT_START_MS && simNow < CRITICAL_HALT_END_MS;
      const inRiskPause = simNow >= RISK_PAUSE_START_MS && simNow <= RISK_PAUSE_END_MS;
      const hbPayload: Record<string, unknown> = {
        shopId: "D1",
        phase: inCriticalHalt ? "halted" : inRiskPause ? "risk_paused" : "cruising",
        autopilotEnabled: true,
        running: !inCriticalHalt && !inRiskPause,
        riskPaused: inRiskPause,
        ...(inRiskPause
          ? { riskReason: "captcha_slide_soak", riskPausedAt: RISK_PAUSE_START_MS + CLOCK_SKEW_AHEAD_MS }
          : {}),
        ...(inCriticalHalt
          ? {
              criticalHaltReason: "DISPATCH_WAL_STUCK: soak",
              criticalHaltSinceAt: CRITICAL_HALT_START_MS + CLOCK_SKEW_AHEAD_MS,
            }
          : {}),
      };
      await call("admin.workstationHeartbeat", hbPayload, simNow, { adminToken: heartbeatAdminToken });

      // Drive cron.fiveMinuteWatchdog every 5 simulated minutes
      const wdRes = await call("cron.fiveMinuteWatchdog", {}, simNow, { invocationSource: "timer" });
      fiveMinWatchdogRuns += 1;
      if (!wdRes.ok || (wdRes.ok && wdRes.data && typeof wdRes.data === "object" && "errors" in (wdRes.data as Record<string, unknown>))) {
        watchdogErrorTicks += 1;
      }

      // Drive cron.dispatchTick every simulated hour
      if (tick % 12 === 0) {
        await call("cron.dispatchTick", {}, simNow, { invocationSource: "timer" });
        hourlyDispatchRuns += 1;
      }
    }

    const endNow = T0 + TOTAL_HOURS * HOUR_MS;

    // Invariant 1: no_stale_open_state_without_ticket
    const openTickets = await db.findWhere<TicketDoc>(COLLECTIONS.TICKETS, { status: "open" });
    const hasOpenTicketForPkg = (pkgId: string): boolean =>
      openTickets.some((t) => t.relatedId === pkgId || t.content.includes(pkgId));
    const slaChecks: Array<{ pkgId: string; kind: string; status: string; ageHours: number; hasOpenTicket: boolean; breached: boolean }> = [];
    const agedTargets: ReadonlyArray<{ pkgId: string; kind: string; slaHours: number; stillStale: (p: OrderPackageDoc) => boolean }> = [
      { pkgId: "pkg_aged_manual_hold", kind: "manual_hold>24h", slaHours: 24, stillStale: (p) => p.status === "manual_hold" },
      { pkgId: "pkg_aged_shipped", kind: "shipped>10d", slaHours: 240, stillStale: (p) => p.status === "shipped" },
      { pkgId: "pkg_aged_pending_review", kind: "pending_review>24h", slaHours: 24, stillStale: (p) => p.aftersaleState === "pending_review" },
    ];
    for (const target of agedTargets) {
      const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(target.pkgId));
      if (!pkg) continue;
      const refTime =
        target.kind === "pending_review>24h"
          ? (pkg.aftersaleRequestedAt ?? pkg.updatedAt)
          : target.kind === "shipped>10d"
            ? (pkg.shippedAt ?? pkg.updatedAt)
            : pkg.updatedAt;
      const ageHours = Number(((endNow - refTime) / HOUR_MS).toFixed(1));
      const openTicket = hasOpenTicketForPkg(pkg._id);
      const breached = target.stillStale(pkg) && ageHours > target.slaHours && !openTicket;
      slaChecks.push({ pkgId: pkg._id, kind: target.kind, status: pkg.status, ageHours, hasOpenTicket: openTicket, breached });
    }
    const staleWithoutTicket = slaChecks.filter((c) => c.breached).map((c) => c.pkgId);
    const invNoStaleOpenState: InvariantResult = {
      passed: staleWithoutTicket.length === 0,
      details: { staleWithoutTicket, checks: slaChecks },
    };

    // Invariant 2: no_duplicate_external_booking
    const duplicates: Array<{ packageId: string; bookingCount: number; thirdOrderIds: string[]; taskIds: string[] }> = [];
    for (const [pkgId, bookings] of externalBookingsByPkg.entries()) {
      if (bookings.length > 1) {
        duplicates.push({
          packageId: pkgId,
          bookingCount: bookings.length,
          thirdOrderIds: bookings.map((b) => b.thirdOrderId),
          taskIds: bookings.map((b) => b.taskId),
        });
      }
    }
    const invNoDuplicateBooking: InvariantResult = {
      passed: duplicates.length === 0,
      details: {
        totalPackagesBooked: externalBookingsByPkg.size,
        kdPkgBookings: (externalBookingsByPkg.get("pkg_soak_kd") ?? []).map((b) => ({
          thirdOrderId: b.thirdOrderId,
          taskId: b.taskId,
        })),
        duplicates,
      },
    };

    // Invariant 3: no_dropped_succeeded_refund
    const droppedRefunds: Array<{ refundId: string; refundStatus: string | null; orderStatus: string | null }> = [];
    for (const [refundId, gw] of gatewaySucceededRefunds.entries()) {
      const refDoc = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId(refundId));
      const ordDoc = await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId(gw.orderId));
      if (!refDoc || refDoc.status === "failed" || refDoc.status !== "succeeded") {
        droppedRefunds.push({
          refundId,
          refundStatus: refDoc?.status ?? null,
          orderStatus: ordDoc?.status ?? null,
        });
      }
    }
    const invNoDroppedRefund: InvariantResult = {
      passed: gatewaySucceededRefunds.size > 0 && droppedRefunds.length === 0,
      details: {
        gatewaySucceededCount: gatewaySucceededRefunds.size,
        droppedRefunds,
        webhookResponse: refundWebhookResponse,
      },
    };

    // Invariant 4: refresh_session_survives_response_drop
    const invRefreshSurvivesDrop: InvariantResult = {
      passed:
        refreshDropMetrics.initialRefreshOk === true
        && refreshDropMetrics.retryAfter2mOk === true
        && refreshDropMetrics.heartbeatWithRecoveredTokenOk === true,
      details: refreshDropMetrics,
    };

    // Invariant 5: bounded_and_periodic_alerts
    const criticalHaltDelivered = webhookAttempts.filter(
      (a) =>
        a.delivered
        && a.simNowUtcMs >= CRITICAL_HALT_START_MS
        && a.simNowUtcMs <= CRITICAL_HALT_END_MS + 5 * MINUTE_MS
        && (a.kind.includes("critical_halt") || a.title.includes("严重异常停机")),
    );
    const criticalHaltBounded = criticalHaltDelivered.length >= 1 && criticalHaltDelivered.length <= 2;

    const riskPauseDelivered = webhookAttempts.filter(
      (a) =>
        a.delivered
        && a.simNowUtcMs >= RISK_PAUSE_START_MS
        && a.simNowUtcMs <= RISK_PAUSE_END_MS + 5 * MINUTE_MS
        && (a.kind.includes("risk_pause") || a.title.includes("风控熔断")),
    );
    const riskFirstDelayMin =
      riskPauseDelivered.length > 0
        ? Number(((riskPauseDelivered[0]!.simNowUtcMs - RISK_PAUSE_START_MS) / MINUTE_MS).toFixed(1))
        : null;
    const daytimeWindows = [
      { label: "08:00-12:00 CST", start: RISK_PAUSE_START_MS, end: RISK_PAUSE_START_MS + 4 * HOUR_MS },
      { label: "12:00-16:00 CST", start: RISK_PAUSE_START_MS + 4 * HOUR_MS, end: RISK_PAUSE_START_MS + 8 * HOUR_MS },
      { label: "16:00-20:00 CST", start: RISK_PAUSE_START_MS + 8 * HOUR_MS, end: RISK_PAUSE_END_MS + 5 * MINUTE_MS },
    ].map((w) => {
      const count = riskPauseDelivered.filter((a) => a.simNowUtcMs >= w.start && a.simNowUtcMs < w.end).length;
      return { window: w.label, count };
    });
    const riskEveryDaytimeWindowAlerted = daytimeWindows.every((w) => w.count >= 1);
    const riskBounded = riskPauseDelivered.length >= 3 && riskPauseDelivered.length <= 12;
    const riskNoClockSkewBlackout = riskFirstDelayMin !== null && riskFirstDelayMin <= 45;

    const reconcileFailedDuringOutage = webhookAttempts.filter(
      (a) => !a.delivered && a.inOutageWindow && a.kind === "daily_reconcile_mismatch",
    ).length;
    const reconcileDeliveredAfterOutage = webhookAttempts.filter(
      (a) => a.delivered && a.simNowUtcMs >= OUTAGE_END_MS && a.kind === "daily_reconcile_mismatch",
    ).length;
    const outageTicketFailedDuringOutage = webhookAttempts.filter(
      (a) => !a.delivered && a.inOutageWindow && a.kind === "critical_ticket",
    ).length;
    const outageTicketDeliveredAfterOutage = webhookAttempts.filter(
      (a) => a.delivered && a.simNowUtcMs >= OUTAGE_END_MS && a.kind === "critical_ticket",
    ).length;
    const webhookOutageRecovered =
      reconcileFailedDuringOutage >= 1
      && reconcileDeliveredAfterOutage >= 1
      && outageTicketFailedDuringOutage >= 1
      && outageTicketDeliveredAfterOutage >= 1;

    const invBoundedAndPeriodicAlerts: InvariantResult = {
      passed: criticalHaltBounded && riskEveryDaytimeWindowAlerted && riskBounded && riskNoClockSkewBlackout && webhookOutageRecovered,
      details: {
        criticalHaltIn60mSkewWindow: {
          deliveredCount: criticalHaltDelivered.length,
          passed: criticalHaltBounded,
          expectedRange: "1..2",
        },
        riskPauseIn12hDaytimeSkewWindow: {
          deliveredCount: riskPauseDelivered.length,
          firstAlertDelayMin: riskFirstDelayMin,
          noClockSkewBlackout: riskNoClockSkewBlackout,
          daytime4hWindows: daytimeWindows,
          everyDaytimeWindowAlerted: riskEveryDaytimeWindowAlerted,
          bounded: riskBounded,
        },
        webhook3hOutageRecovery: {
          reconcileFailedDuringOutage,
          reconcileDeliveredAfterOutage,
          outageTicketFailedDuringOutage,
          outageTicketDeliveredAfterOutage,
          passed: webhookOutageRecovered,
        },
        totalWebhookAttempts: webhookAttempts.length,
        totalWebhookDelivered: webhookAttempts.filter((a) => a.delivered).length,
      },
    };

    const invariants: Record<string, InvariantResult> = {
      no_stale_open_state_without_ticket: invNoStaleOpenState,
      no_duplicate_external_booking: invNoDuplicateBooking,
      no_dropped_succeeded_refund: invNoDroppedRefund,
      refresh_session_survives_response_drop: invRefreshSurvivesDrop,
      bounded_and_periodic_alerts: invBoundedAndPeriodicAlerts,
    };

    await assertWorldInvariants(db, { skipLedgerReplay: true });
    const fullViolations = await checkWorldInvariants(db, { skipLedgerReplay: false });
    const unexpectedFullViolations = fullViolations.filter((v) => !v.includes("usr_w_mismatch"));
    if (unexpectedFullViolations.length > 0) {
      throw new Error(`Unexpected full world invariant violations: ${unexpectedFullViolations.join("; ")}`);
    }

    const configDocs = await db.findWhere<{ _id: string } & Record<string, unknown>>(COLLECTIONS.CONFIG, {});
    let expiredStuckLeaseCount = 0;
    for (const doc of configDocs) {
      const id = String(doc._id ?? "");
      const isLease = id === "settlementBatchLock" || id === "dispatchTickLock" || id.startsWith("cronJob_");
      if (!isLease) continue;
      const status = typeof doc.status === "string" ? doc.status : "";
      const expiresAt = typeof doc.expiresAt === "number" ? doc.expiresAt : 0;
      const holderId = typeof doc.holderId === "string" ? doc.holderId : "";
      if ((status === "running" || holderId.length > 0) && expiresAt > 0 && expiresAt < endNow) {
        expiredStuckLeaseCount += 1;
      }
    }
    const finalReconcile = await call("cron.dailySettleAndReconcile", {}, endNow, { invocationSource: "timer" });
    const finalMismatches = finalReconcile.ok && finalReconcile.data && typeof finalReconcile.data === "object"
      ? ((finalReconcile.data as { mismatches?: unknown[] }).mismatches ?? [])
      : [];
    const unexpectedDailyReconcileMismatches = finalMismatches.filter((m) => !String(m).includes("usr_w_mismatch")).length;
    const unexpectedLedgerDriftCount = unexpectedFullViolations.length;

    const ok =
      Object.values(invariants).every((inv) => inv.passed)
      && uncaughtExceptions === 0
      && unexpectedLedgerDriftCount === 0
      && unexpectedDailyReconcileMismatches === 0
      && expiredStuckLeaseCount === 0;
    return {
      ok,
      simulation: {
        startUtcIso: new Date(T0).toISOString(),
        endUtcIso: new Date(endNow).toISOString(),
        simulatedHours: TOTAL_HOURS,
        fiveMinuteWatchdogTicks: fiveMinWatchdogRuns,
        hourlyDispatchTicks: hourlyDispatchRuns,
        watchdogErrorTicks,
        uncaughtExceptions,
        unexpectedLedgerDriftCount,
        unexpectedDailyReconcileMismatches,
        expiredStuckLeaseCount,
      },
      invariants,
    };
  } finally {
    globalThis.fetch = originalFetch;
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onUncaught);
  }
}

const cli = parseArgs({ options: { out: { type: "string" } }, strict: false, allowPositionals: false });
const summary = await runSoak();
const outJson = JSON.stringify(summary, null, 2);
if (typeof cli.values.out === "string" && cli.values.out.trim()) {
  const target = path.resolve(cli.values.out.trim());
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${outJson}\n`, "utf8");
}
console.log(outJson);
process.exitCode = summary.ok ? 0 : 1;
