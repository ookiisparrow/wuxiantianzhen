import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import fc from "fast-check";
import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  ORDER_PACKAGE_STATUS_SPEC,
  ZERO_FEN,
  asAddressId,
  asFen,
  asPackageId,
  asPatternId,
  asSkuCode,
  asUserId,
  asYarnCode,
  canTransition,
  classifyGatewayError,
  toOutboundDoudianOrderId,
  type AddressDoc,
  type CloudActionOutput,
  type CloudCallArgs,
  type OrderPackageDoc,
  type PatternDoc,
  type SharedCloudActionName,
  type ShipmentDoc,
  type StateSpec,
  type StyleDoc,
  type UserDoc,
  type YarnCatalogDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  assertWorldInvariants,
  atomicSpecValidatedTransition,
  createMockExternalPorts,
  dispatchCloudAction,
  shipmentId,
  signAdminJwt,
  type DoudianTrackState,
} from "@wxtz/cloud";
import {
  DoudianEgoCdpDriver,
  type WorkstationCloudClient,
} from "../drivers/egoCdpDriver.ts";
import { reconcilePendingDispatchWalCore } from "../drivers/dispatchWalReconciler.ts";
import {
  finalizeTrackBDomBooking,
  processRpcBookingResult,
  toAutoReshipOutcome,
  toCancelPickupOutcome,
  toDispatchExecutionOutcome,
} from "../ego/bookingOutcome.ts";
import type { EgoBrowserTransport, PassiveCaptureResult } from "../egoDriver.ts";
import {
  buildWalReconciliationPlan,
  decideAutoReshipPostBookOutcome,
  decidePostReconcileWalState,
  isPendingWalCheckpoint,
  isReshipWalCheckpoint,
} from "../kernel/dispatchReship.kernel.ts";
import {
  DispatchWalStuckError,
  loadDispatchCheckpoints,
  saveDispatchCheckpoints,
  upsertDispatchCheckpoint,
  type DispatchWeaverCheckpoint,
} from "../stateStore.ts";
import {
  TEST_BANK_KEY,
  TEST_SECRET,
  makeCapture,
  makeGoodSnap,
  makeTransport,
  withTempDir,
} from "./_helpers.ts";

const T0 = Date.UTC(2026, 10, 25, 2, 0, 0);
const FC_SEED = Number(process.env.FC_SEED ?? 20261219);
const FC_NUM_RUNS = Math.max(1, Number(process.env.FC_NUM_RUNS ?? 20));

const WEAVER_ID = asUserId("usr_w_dy1");
const WEAVER_OPENID = "oid_w_dy1";
const WEAVER_NO = "W001";
const SHOP_ID = "D1";
const ADDR_ALIAS = "D1-W001-林芳";
const DY_EXT_ORDER_ID = "6948100000000000001";
const DY_TRACKS = ["YD100000000001", "ZT100000000002", "SF100000000003"] as const;
const CARRIER_BY_TRACK: Readonly<Record<string, { code: string; label: string }>> = {
  YD100000000001: { code: "yunda", label: "韵达快递" },
  ZT100000000002: { code: "zto", label: "中通快递" },
  SF100000000003: { code: "sf", label: "顺丰速运" },
};

const VALID_TLA_PKG_STATUSES = new Set(["ready_to_ship", "manual_hold", "cancelled_made", "shipped"]);
const VALID_TLA_AFT_STATES = new Set([
  "none",
  "pending_review",
  "cancel_pickup_pending",
  "in_transit_intercept",
  "resolved",
]);
const VALID_TLA_SHIP_STATUSES = new Set(["ready_to_ship", "pickup_scheduled", "in_transit", "cancelled"]);
const VALID_DD_STATES = new Set<DoudianTrackState>(["none", "live", "cancelled", "picked"]);
const VALID_WAL_STATES = new Set(["none", "submitting", "pending_waybill_upload"]);
const FROZEN_AFT_STATES = new Set(["pending_review", "cancel_pickup_pending", "in_transit_intercept"]);

interface WorldState {
  db: InMemoryDb;
  ports: ReturnType<typeof createMockExternalPorts>;
  adminToken: string;
  pkgId: string;
  walPath: string;
  dd: Map<string, DoudianTrackState>;
  nextTrackIdx: number;
  refund: "none" | "pending_review" | "confirmed";
  csvBuffer: { track: string; picked: boolean } | null;
  csvCaptures: number;
  alerted: Set<string>;
  riskPaused: boolean;
  circuitOpen: boolean;
  now: number;
  nextDispatchMode: "ok" | "crash_submitting" | "crash_pending_upload" | "ambiguous_book";
  nextReshipMode:
    | "rebook"
    | "crash_submitting"
    | "crash_pending_upload"
    | "rebook_race_refund"
    | "cancel_failed"
    | "risk_captcha";
  nextParcelFault: "none" | "truncated" | "auth_expired" | "captcha";
  dropNextCloudWrite: boolean;
}

interface DispatchReshipSnap {
  dd: Record<string, DoudianTrackState>;
  pkgStatus: string;
  aft: string;
  shipStatus: string;
  shipTrack: string;
  voided: Set<string>;
  reshipCount: number;
  walDispStatus: "none" | "submitting" | "pending_waybill_upload";
  walDispTracks: string[];
  walReshipStatus: "none" | "submitting" | "pending_waybill_upload";
  walReshipTracks: string[];
  pendingWalCount: number;
  alerted: Set<string>;
  riskPaused: boolean;
  circuitOpen: boolean;
}

function tickNow(world: WorldState, deltaMs = 2_000): number {
  world.now += deltaMs;
  return world.now;
}

function findPackageStatusPath(from: string, to: string): string[] {
  if (from === to) return [];
  const spec = ORDER_PACKAGE_STATUS_SPEC as StateSpec<string>;
  const visited = new Set<string>([from]);
  const queue: string[][] = [[from]];
  while (queue.length > 0) {
    const curPath = queue.shift()!;
    const last = curPath[curPath.length - 1]!;
    for (const nxt of spec[last] ?? []) {
      if (visited.has(nxt)) continue;
      const candidate = [...curPath, nxt];
      if (nxt === to) return candidate.slice(1);
      visited.add(nxt);
      queue.push(candidate);
    }
  }
  throw new Error(`No ORDER_PACKAGE_STATUS_SPEC path from ${from} to ${to}`);
}

function makeDynamicCloudClient(
  world: WorldState,
  opts?: { interceptFirstWrite?: (action: SharedCloudActionName) => void },
): WorkstationCloudClient {
  return {
    async invoke<A extends SharedCloudActionName>(
      action: A,
      ...args: CloudCallArgs<A>
    ): Promise<CloudActionOutput<A>> {
      opts?.interceptFirstWrite?.(action);
      if (
        world.dropNextCloudWrite &&
        (action === "admin.importDouyinLogistics" || action === "admin.recordAutoReship")
      ) {
        world.dropNextCloudWrite = false;
        throw new Error("SIMULATED_CRASH: process terminated before cloud commit");
      }
      const payload: Record<string, unknown> = Object.fromEntries(Object.entries(args[0] ?? {}));
      const res = await dispatchCloudAction(
        {
          db: world.db,
          ports: world.ports,
          adminJwtSecret: TEST_SECRET,
          adminToken: world.adminToken,
          bankCryptoSecret: TEST_BANK_KEY,
          nowUtcMs: world.now,
        },
        action,
        payload,
      );
      if (!res.ok) throw new Error(`[${res.code}] ${res.message}`);
      return res.data as CloudActionOutput<A>;
    },
  };
}

async function callAdmin(
  world: WorldState,
  action: SharedCloudActionName,
  payload: Record<string, unknown>,
  nowMs?: number,
) {
  const effectiveNow = nowMs ?? tickNow(world);
  const res = await dispatchCloudAction(
    {
      db: world.db,
      ports: world.ports,
      adminJwtSecret: TEST_SECRET,
      adminToken: world.adminToken,
      bankCryptoSecret: TEST_BANK_KEY,
      nowUtcMs: effectiveNow,
    },
    action,
    payload,
  );
  if (!res.ok) throw new Error(`[${res.code}] ${res.message}`);
  return res.data;
}

async function seedWorld(walPath: string, now = T0): Promise<WorldState> {
  // Default InMemoryDb enforces world invariants on every mutation (enforceWorldInvariants: true).
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const adminToken = signAdminJwt({ sub: "usr_admin_ws", role: "admin", exp: now + 86_400_000 }, TEST_SECRET);

  const yarn: YarnCatalogDoc = {
    _id: asYarnCode("YARN-WHITE-01"),
    name: "奶白4股棉",
    brand: "江南线厂",
    itemType: "yarn",
    isBase12: true,
    isMaterialPack: false,
    unitWeightG: 50,
    unitCostFen: asFen(400),
    supplierId: "SUP_JZH_01",
    supplierSkuCode: "JZH-4P-001",
    status: "active",
  };
  const pattern: PatternDoc = {
    _id: asPatternId("pat_sasa_01"),
    skuCode: asSkuCode("TZ-SASA-01"),
    version: 1,
    parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "环起 6X", stitchCount: 6 }] }],
    authorUserId: "usr_admin",
    status: "approved",
    updatedAt: now,
  };
  const style: StyleDoc = {
    _id: asSkuCode("TZ-SASA-01"),
    name: "天真宝宝·小萨萨",
    riskClass: "core",
    standardMin: 90,
    patternId: asPatternId("pat_sasa_01"),
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    wasteRateBp: 1000,
    extraAccessoryCostFen: ZERO_FEN,
    materialCostFen: asFen(176),
    yarnPoolAccrualFen: asFen(510),
    craftFeeFen: asFen(2800),
    weaverShipShareFen: asFen(300),
    ownerType: "platform",
    qcOwner: "reviewer_or_admin",
    royaltyFen: ZERO_FEN,
    creatorQcFeeFen: ZERO_FEN,
    trafficCommissionBp: 0,
    requiresEnrollment: false,
    status: "active",
  };
  const weaver: UserDoc = {
    _id: WEAVER_ID,
    roles: ["weaver"],
    weaverOpenid: WEAVER_OPENID,
    weaverNo: WEAVER_NO,
    phone: "13800001001",
    nickname: "织女_W001",
    realName: "林芳",
    regionCode: "jzh",
    cityQuotaKey: "浙江省-杭州市",
    pool: "live",
    doudianShopId: SHOP_ID,
    doudianAddrSyncState: "synced",
    doudianAddressAlias: ADDR_ALIAS,
    defaultSendAddrId: asAddressId("addr_w_dy1"),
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
    exitStatus: "active",
    createdAt: now,
    updatedAt: now,
  };
  const sendAddr: AddressDoc = {
    _id: asAddressId("addr_w_dy1"),
    ownerUserId: WEAVER_ID,
    type: "weaver_send",
    contactName: "林芳",
    contactPhone: "13600001111",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "文三路 88 号",
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  };

  await db.put(COLLECTIONS.YARN_CATALOG, yarn);
  await db.put(COLLECTIONS.PATTERNS, pattern);
  await db.put(COLLECTIONS.STYLES, style);
  await db.put(COLLECTIONS.USERS, weaver);
  await db.put(COLLECTIONS.ADDRESSES, sendAddr);

  const importRes = await dispatchCloudAction(
    {
      db,
      ports,
      adminJwtSecret: TEST_SECRET,
      adminToken,
      bankCryptoSecret: TEST_BANK_KEY,
      nowUtcMs: now,
    },
    "admin.commitDouyinCsv",
    {
      orderRows: [
        {
          externalOrderId: DY_EXT_ORDER_ID,
          skuCode: "TZ-SASA-01",
          qty: 1,
          paidFen: 5800,
          province: "浙江省",
          city: "杭州市",
          maskedName: "王*丽",
          maskedPhone: "138****8888",
        },
      ],
      confirmZeroRefundsToday: true,
      doudianShopId: SHOP_ID,
    },
  );
  assert.equal(importRes.ok, true, `Seed commitDouyinCsv failed: ${importRes.ok ? "" : importRes.message}`);

  const pkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
  assert.equal(pkgs.length, 1);
  let curPkg = pkgs[0]!;
  for (const nextStatus of findPackageStatusPath(curPkg.status, "ready_to_ship")) {
    const typedStatus = nextStatus as OrderPackageDoc["status"];
    assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, curPkg.status, typedStatus), true);
    const moved = await atomicSpecValidatedTransition(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      curPkg._id,
      () => true,
      (cur) => ({
        ...cur,
        status: typedStatus,
        ...(typedStatus === "ready_to_ship" ? { assignedWeaverId: WEAVER_ID } : {}),
        version: cur.version + 1,
        updatedAt: now,
      }),
    );
    assert.equal(moved.updated && moved.doc !== null, true);
    curPkg = moved.doc!;
  }

  const ship: ShipmentDoc = {
    _id: shipmentId(curPkg._id),
    packageId: curPkg._id,
    fulfillMode: "douyin_online",
    status: "ready_to_ship",
    doudianAddressAlias: ADDR_ALIAS,
    pickupRetryCount: 0,
    version: 1,
    updatedAt: now,
  };
  await db.insert(COLLECTIONS.SHIPMENTS, ship);

  return {
    db,
    ports,
    adminToken,
    pkgId: curPkg._id,
    walPath,
    dd: new Map<string, DoudianTrackState>(DY_TRACKS.map((t) => [t, "none"])),
    nextTrackIdx: 0,
    refund: "none",
    csvBuffer: null,
    csvCaptures: 0,
    alerted: new Set<string>(),
    riskPaused: false,
    circuitOpen: false,
    now: now + 1_000,
    nextDispatchMode: "ok",
    nextReshipMode: "rebook",
    nextParcelFault: "none",
    dropNextCloudWrite: false,
  };
}

function buildRefundPayload(stage: "pending_review" | "confirmed") {
  return {
    externalOrderId: DY_EXT_ORDER_ID,
    refundStatus: stage === "confirmed" ? "refunded" : "refunding",
    stage,
  };
}

function buildAftersaleCapture(world: WorldState, pageUrl: string): PassiveCaptureResult {
  if (world.refund === "none") {
    return makeCapture(pageUrl, [{ url: "/after_sale/pc/list", status: 200, body: { code: 0, data: { list: [], total: 0 } } }]);
  }
  const statusInfo =
    world.refund === "confirmed"
      ? { after_sale_status: 12, refund_status: "refunded", after_sale_status_desc: "退款成功" }
      : { after_sale_status: 6, refund_status: "refunding", after_sale_status_desc: "退款中" };
  return makeCapture(pageUrl, [
    {
      url: "/after_sale/pc/list",
      status: 200,
      body: {
        code: 0,
        data: {
          list: [{ after_sale_info: statusInfo, order_info: { shop_order_id: DY_EXT_ORDER_ID } }],
          total: 1,
        },
      },
    },
  ]);
}

function buildParcelCapture(world: WorldState, pageUrl: string): PassiveCaptureResult {
  const fault = world.nextParcelFault;
  world.nextParcelFault = "none";
  if (fault === "auth_expired") {
    return makeCapture(pageUrl, [], { authRedirected: true, finalUrl: "https://fxg.jinritemai.com/login" });
  }
  if (fault === "captcha") {
    return makeCapture(pageUrl, [], { captchaDetected: true, finalUrl: pageUrl });
  }
  const rows: Array<Record<string, unknown>> = [];
  for (const [trackNo, st] of world.dd.entries()) {
    if (st !== "live" && st !== "picked") continue;
    const carrier = CARRIER_BY_TRACK[trackNo]?.code ?? "yunda";
    rows.push({
      trackNo,
      express: carrier,
      packageState: st === "picked" ? 2 : 1,
      ...(st === "picked" ? { collectTime: Math.floor(world.now / 1000) } : {}),
      orderList: [{ shop_order_id: DY_EXT_ORDER_ID }],
    });
  }
  return makeCapture(
    pageUrl,
    [{ url: "https://fxg.jinritemai.com/shopuser/power/getPackageList", status: 200, body: { code: 0, data: { list: rows } } }],
    fault === "truncated" ? { truncated: true, stopReason: "max_pages_reached" } : { truncated: false, stopReason: "completed" },
  );
}

function makeWorldTransport(world: WorldState): EgoBrowserTransport {
  return makeTransport({
    async queryAftersalesByOrderIds() {
      return buildAftersaleCapture(world, "https://fxg.jinritemai.com/ffa/morder/aftersale/list");
    },
    async capturePassiveJson(p) {
      if (p.directFetchKind === "parcelCenter" || p.pageUrl.includes("parcelCenter")) {
        return buildParcelCapture(world, p.pageUrl);
      }
      if (p.directFetchKind === "shippingBill" || p.pageUrl.includes("merchant-shipping")) {
        return makeCapture(p.pageUrl, [
          {
            url: "https://fxg.jinritemai.com/api/sc/onlinedeliver/settlement/QuerySettlementList",
            status: 200,
            body: { code: 0, data: { list: [] } },
          },
        ]);
      }
      return buildAftersaleCapture(world, p.pageUrl);
    },
    async cancelOnlinePostPickup({ trackingNo }) {
      const target = trackingNo?.trim() ?? "";
      const st = target ? (world.dd.get(target) ?? "none") : "none";
      if (!target || st === "none") {
        return { outcome: "cancel_failed", detail: "未找到待取消运单" };
      }
      if (st === "picked") {
        return { outcome: "already_picked_up", trackingNo: target, detail: "快递已被揽收" };
      }
      if (st === "cancelled") {
        return { outcome: "cancelled", trackingNo: target, detail: "运单此前已取消" };
      }
      if (world.nextReshipMode === "cancel_failed") {
        return { outcome: "cancel_failed", trackingNo: target, detail: "模拟取消原运单失败" };
      }
      world.dd.set(target, "cancelled");
      return { outcome: "cancelled", trackingNo: target, detail: "已取消原运单" };
    },
    async executeOnlinePostGroup({ input, beforeSubmitClick }) {
      const isReship = Boolean(input.excludedCarriers?.length);
      const excluded = new Set(input.excludedCarriers ?? []);
      const carrierLabel = isReship
        ? !excluded.has("zto") && !excluded.has("中通快递")
          ? "中通快递"
          : "韵达快递"
        : "韵达快递";
      const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, carrierLabel);
      if (input.dryRunReset) {
        return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, resetDone: true, capturedTrackingNos: [] };
      }
      if (isReship) {
        if (world.nextReshipMode === "risk_captcha") {
          throw new Error("CAPTCHA_REQUIRED: 自动换发重约触发安全验证");
        }
        await beforeSubmitClick?.();
        if (world.nextTrackIdx >= DY_TRACKS.length) {
          return { ok: false, firstSnapshot: snap, secondSnapshot: snap, submitted: false, ambiguous: false, capturedTrackingNos: [], error: "测试运单号已耗尽" };
        }
        const track = DY_TRACKS[world.nextTrackIdx++]!;
        world.dd.set(track, "live");
        const carrierCode = carrierLabel === "中通快递" ? "zto" : "yunda";
        if (world.nextReshipMode === "crash_submitting") {
          throw new Error("CDP_BROWSER_DISCONNECTED: simulated crash after reship booking");
        }
        if (world.nextReshipMode === "crash_pending_upload") {
          world.dropNextCloudWrite = true;
        }
        if (world.nextReshipMode === "rebook_race_refund") {
          world.refund = "pending_review";
          await callAdmin(world, "admin.commitDouyinCsv", {
            orderRows: [],
            refundRows: [buildRefundPayload("pending_review")],
            doudianShopId: SHOP_ID,
          });
        }
        return {
          ok: true,
          firstSnapshot: snap,
          secondSnapshot: snap,
          submitted: true,
          capturedTrackingNos: [track],
          capturedWaybills: [{ externalOrderId: DY_EXT_ORDER_ID, trackingNo: track, carrierCode }],
        };
      }

      // Normal dispatch wave path
      if (world.nextDispatchMode === "ambiguous_book") {
        // Real bookingOutcome ambiguous result: submitted=false, ambiguous=true keeps 'submitting' WAL on disk.
        const track = DY_TRACKS[world.nextTrackIdx];
        if (track) {
          world.nextTrackIdx++;
          world.dd.set(track, "live");
        }
        return {
          ok: false,
          firstSnapshot: snap,
          secondSnapshot: snap,
          submitted: false,
          ambiguous: true,
          capturedTrackingNos: [],
          error: "CDP_EVAL_TIMEOUT: 下单请求响应超时（结果未确认）",
        };
      }
      if (world.nextTrackIdx >= DY_TRACKS.length) {
        return { ok: false, firstSnapshot: snap, secondSnapshot: snap, submitted: false, capturedTrackingNos: [], error: "测试运单号已耗尽" };
      }
      const track = DY_TRACKS[world.nextTrackIdx++]!;
      world.dd.set(track, "live");
      const carrierCode = CARRIER_BY_TRACK[track]?.code ?? "yunda";
      if (world.nextDispatchMode === "crash_submitting") {
        throw new Error("CDP_BROWSER_DISCONNECTED: simulated crash after dispatch booking");
      }
      if (world.nextDispatchMode === "crash_pending_upload") {
        world.dropNextCloudWrite = true;
      }
      return {
        ok: true,
        firstSnapshot: snap,
        secondSnapshot: snap,
        submitted: true,
        capturedTrackingNos: [track],
        capturedWaybills: [{ externalOrderId: DY_EXT_ORDER_ID, trackingNo: track, carrierCode }],
      };
    },
  });
}

function makeFreshDriver(world: WorldState, cloud?: WorkstationCloudClient): DoudianEgoCdpDriver {
  return new DoudianEgoCdpDriver({
    transport: makeWorldTransport(world),
    cloud: cloud ?? makeDynamicCloudClient(world),
    dispatchCheckpointPath: world.walPath,
    doudianShopId: SHOP_ID,
    waybillRetryDelaysMs: [0],
    nowFn: () => world.now,
  });
}

function collectPendingWal(walPath: string): DispatchWeaverCheckpoint[] {
  return loadDispatchCheckpoints(walPath).filter(isPendingWalCheckpoint);
}

function extractCheckpointTracks(cp: DispatchWeaverCheckpoint): string[] {
  return [
    ...(cp.trackingNos ?? []),
    ...(cp.waybills ?? []).map((w) => w.trackingNo),
  ].map((s) => s.trim()).filter(Boolean);
}

async function captureDispatchReshipSnap(world: WorldState): Promise<DispatchReshipSnap> {
  const [pkg, ship] = await Promise.all([
    world.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(world.pkgId)),
    world.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(world.pkgId)),
  ]);
  assert.ok(pkg, "Package must exist in InMemoryDb");
  assert.ok(ship, "Shipment must exist in InMemoryDb");

  const pendingCps = collectPendingWal(world.walPath);
  const dispCps = pendingCps.filter((cp) => !isReshipWalCheckpoint(cp));
  const reshipCps = pendingCps.filter(isReshipWalCheckpoint);

  const walDispStatus = dispCps.some((c) => c.status === "submitting")
    ? "submitting"
    : dispCps.some((c) => c.status === "pending_waybill_upload")
      ? "pending_waybill_upload"
      : "none";
  const walReshipStatus = reshipCps.some((c) => c.status === "submitting")
    ? "submitting"
    : reshipCps.some((c) => c.status === "pending_waybill_upload")
      ? "pending_waybill_upload"
      : "none";

  const ddObj: Record<string, DoudianTrackState> = {};
  for (const [k, v] of world.dd.entries()) ddObj[k] = v;

  return {
    dd: ddObj,
    pkgStatus: pkg.status,
    aft: pkg.aftersaleState ?? "none",
    shipStatus: ship.status,
    shipTrack: ship.trackingNo ?? "NONE",
    voided: new Set(ship.voidedTrackingNos ?? []),
    reshipCount: ship.autoReshipCount ?? 0,
    walDispStatus,
    walDispTracks: [...new Set(dispCps.flatMap(extractCheckpointTracks))],
    walReshipStatus,
    walReshipTracks: [...new Set(reshipCps.flatMap(extractCheckpointTracks))],
    pendingWalCount: pendingCps.length,
    alerted: new Set(world.alerted),
    riskPaused: world.riskPaused,
    circuitOpen: world.circuitOpen,
  };
}

function assertDispatchReshipTypeOK(snap: DispatchReshipSnap): void {
  // TypeOK parity with formal/dispatch-reship/DispatchReship.tla
  for (const [track, st] of Object.entries(snap.dd)) {
    assert.ok(VALID_DD_STATES.has(st), `TypeOK: invalid dd[${track}]=${st}`);
  }
  assert.ok(VALID_TLA_PKG_STATUSES.has(snap.pkgStatus), `TypeOK: invalid pkgStatus=${snap.pkgStatus}`);
  assert.ok(VALID_TLA_AFT_STATES.has(snap.aft), `TypeOK: invalid aft=${snap.aft}`);
  assert.ok(VALID_TLA_SHIP_STATUSES.has(snap.shipStatus), `TypeOK: invalid shipStatus=${snap.shipStatus}`);
  assert.ok(snap.shipTrack === "NONE" || snap.shipTrack in snap.dd, `TypeOK: unknown shipTrack=${snap.shipTrack}`);
  assert.ok(Number.isInteger(snap.reshipCount) && snap.reshipCount >= 0 && snap.reshipCount <= 2, `TypeOK: reshipCount=${snap.reshipCount}`);
  assert.ok(VALID_WAL_STATES.has(snap.walDispStatus), `TypeOK: invalid walDispStatus=${snap.walDispStatus}`);
  assert.ok(VALID_WAL_STATES.has(snap.walReshipStatus), `TypeOK: invalid walReshipStatus=${snap.walReshipStatus}`);
}

async function assertDispatchReshipInvariants(world: WorldState, snap: DispatchReshipSnap): Promise<void> {
  assertDispatchReshipTypeOK(snap);

  const pendingWalTracks = new Set<string>([...snap.walDispTracks, ...snap.walReshipTracks]);
  const pendingWalSubmittingPkgIds = new Set<string>();
  if (snap.walDispStatus === "submitting" || snap.walReshipStatus === "submitting") {
    pendingWalSubmittingPkgIds.add(world.pkgId);
  }

  await assertWorldInvariants(world.db, {
    doudianTracks: world.dd,
    pendingWalTracks,
    pendingWalSubmittingPkgIds,
    alertedTracks: snap.alerted,
  });

  // Explicit DispatchReship.tla AtMostOneLiveBooking & NoSilentLiveBooking assertions
  const liveTracks = Object.entries(snap.dd).filter(([, st]) => st === "live").map(([t]) => t);
  assert.ok(liveTracks.length <= 1, `AtMostOneLiveBooking violated: ${JSON.stringify(liveTracks)}`);
  for (const t of liveTracks) {
    const watched =
      (snap.shipStatus === "pickup_scheduled" && snap.shipTrack === t) ||
      pendingWalTracks.has(t) ||
      pendingWalSubmittingPkgIds.size > 0 ||
      snap.alerted.has(t);
    assert.equal(watched, true, `NoSilentLiveBooking violated: live track ${t} unwatched (snap=${JSON.stringify(snap, (_k, v: unknown) => (v instanceof Set ? [...v] : v))})`);
  }
}

function assertValidDispatchReshipTransition(
  prevSnap: DispatchReshipSnap,
  nextSnap: DispatchReshipSnap,
  actionLabel: string,
): void {
  assertDispatchReshipTypeOK(prevSnap);
  assertDispatchReshipTypeOK(nextSnap);

  // Monotonic external Doudian track lifecycle
  let newBookings = 0;
  for (const track of DY_TRACKS) {
    const p = prevSnap.dd[track] ?? "none";
    const n = nextSnap.dd[track] ?? "none";
    if (p === "none" && n === "live") newBookings++;
    const legal =
      (p === "none" && (n === "none" || n === "live")) ||
      (p === "live" && (n === "live" || n === "cancelled" || n === "picked")) ||
      (p === "cancelled" && n === "cancelled") ||
      (p === "picked" && n === "picked");
    assert.equal(legal, true, `Illegal dd[${track}] transition on ${actionLabel}: ${p} -> ${n}`);
  }

  // Terminal pkgStatus monotonicity
  if (prevSnap.pkgStatus === "shipped" || prevSnap.pkgStatus === "cancelled_made") {
    assert.equal(nextSnap.pkgStatus, prevSnap.pkgStatus, `Illegal pkgStatus exit from terminal on ${actionLabel}: ${prevSnap.pkgStatus} -> ${nextSnap.pkgStatus}`);
  }

  // reshipCount monotonicity
  assert.ok(nextSnap.reshipCount >= prevSnap.reshipCount, `Illegal reshipCount decrease on ${actionLabel}: ${prevSnap.reshipCount} -> ${nextSnap.reshipCount}`);

  // voided and alerted sets are monotonic
  for (const v of prevSnap.voided) {
    assert.ok(nextSnap.voided.has(v), `voidedTrackingNos lost ${v} on ${actionLabel}`);
  }
  for (const a of prevSnap.alerted) {
    assert.ok(nextSnap.alerted.has(a), `alertedTracks lost ${a} on ${actionLabel}`);
  }

  // Frozen aftersale prevents new Doudian bookings
  if (FROZEN_AFT_STATES.has(prevSnap.aft)) {
    assert.equal(newBookings, 0, `New Doudian booking created while aftersale frozen (${prevSnap.aft}) on ${actionLabel}`);
  }

  // Fail-Closed WAL preservation on fault actions
  if (/^(?:risk_pause|wal_stuck|circuit_open|ambiguous)/.test(actionLabel) && prevSnap.pendingWalCount > 0) {
    assert.ok(
      nextSnap.pendingWalCount >= prevSnap.pendingWalCount,
      `Fail-Closed violated on ${actionLabel}: pendingWalCount dropped ${prevSnap.pendingWalCount} -> ${nextSnap.pendingWalCount}`,
    );
  }

  // WAL clearance may never leave a live Doudian booking unwatched (NoSilentLiveBooking edge guard)
  if (prevSnap.pendingWalCount > nextSnap.pendingWalCount) {
    for (const [track, st] of Object.entries(nextSnap.dd)) {
      if (st !== "live") continue;
      const watchedAfterClear =
        (nextSnap.shipStatus === "pickup_scheduled" && nextSnap.shipTrack === track) ||
        nextSnap.walDispStatus === "submitting" ||
        nextSnap.walReshipStatus === "submitting" ||
        nextSnap.walDispTracks.includes(track) ||
        nextSnap.walReshipTracks.includes(track) ||
        nextSnap.alerted.has(track);
      assert.equal(watchedAfterClear, true, `WAL cleared on ${actionLabel} leaving silent live booking ${track}`);
    }
  }

  // Cancelled-package live-track import must escalate aftersaleState
  if (prevSnap.pkgStatus === "cancelled_made" && nextSnap.shipTrack !== "NONE" && nextSnap.shipTrack !== prevSnap.shipTrack) {
    assert.ok(
      nextSnap.aft === "cancel_pickup_pending" || nextSnap.aft === "in_transit_intercept",
      `Cancelled package accepted new track ${nextSnap.shipTrack} without escalating aftersaleState (got ${nextSnap.aft}) on ${actionLabel}`,
    );
  }
}

async function runCheckedStep(
  world: WorldState,
  actionLabel: string,
  fn: () => Promise<string | void>,
): Promise<void> {
  const prevSnap = await captureDispatchReshipSnap(world);
  const overrideLabel = await fn();
  const nextSnap = await captureDispatchReshipSnap(world);
  assertValidDispatchReshipTransition(prevSnap, nextSnap, overrideLabel ?? actionLabel);
  await assertDispatchReshipInvariants(world, nextSnap);
}

// =============================================================================
// Deterministic Fault Integration Tests (real DispatchWalStuckError, ambiguous, circuit_open, risk pause)
// =============================================================================

test("WAL Crash & Fail-Closed: DispatchWalStuckError preserves unmatched 'submitting' dispatch & reship WAL across restart", async () => {
  await withTempDir("wxtz-t14-stuck-", async (tmpDir) => {
    const dispatchWalPath = path.join(tmpDir, "dispatch-wal.json");
    const reshipWalPath = path.join(tmpDir, "reship-wal.json");
    const [wDisp, wReship] = await Promise.all([
      seedWorld(dispatchWalPath),
      seedWorld(reshipWalPath),
    ]);

    const dispCp: DispatchWeaverCheckpoint = {
      checkpointKey: `dispatch:${WEAVER_ID}:${DY_EXT_ORDER_ID}`,
      weaverId: WEAVER_ID,
      weaverNo: WEAVER_NO,
      targetOrderIds: [DY_EXT_ORDER_ID],
      status: "submitting",
      updatedAt: wDisp.now - 5_000,
    };
    saveDispatchCheckpoints(dispatchWalPath, [dispCp]);

    const reshipCp: DispatchWeaverCheckpoint = {
      checkpointKey: `reship:${wReship.pkgId}`,
      weaverId: WEAVER_ID,
      weaverNo: WEAVER_NO,
      targetOrderIds: [DY_EXT_ORDER_ID],
      packageId: wReship.pkgId,
      failedCarrierCode: "yunda",
      status: "submitting",
      updatedAt: wReship.now - 5_000,
    };
    saveDispatchCheckpoints(reshipWalPath, [reshipCp]);

    // Exercise kernel planner + post-reconcile decision directly before real reconciler runs
    const plan = buildWalReconciliationPlan({
      allCheckpoints: loadDispatchCheckpoints(dispatchWalPath),
      forceReconcile: false,
      nowUtcMs: wDisp.now,
    });
    assert.equal(plan.kind, "reconcile");
    const postDecision = decidePostReconcileWalState({
      allCheckpoints: [dispCp],
      pendingCheckpoints: [dispCp],
      unresolvedOrderIds: new Set([DY_EXT_ORDER_ID]),
    });
    assert.equal(postDecision.kind, "stuck");

    const runStuckCheck = async (world: WorldState, expectedKey: string) => {
      const prevSnap = await captureDispatchReshipSnap(world);
      const driver = makeFreshDriver(world);
      await assert.rejects(() => driver.reconcilePendingDispatchWal(false), DispatchWalStuckError);
      const afterCps = loadDispatchCheckpoints(world.walPath);
      assert.equal(afterCps.length, 1);
      assert.equal(afterCps[0]!.checkpointKey, expectedKey);
      assert.equal(afterCps[0]!.status, "submitting");
      const nextSnap = await captureDispatchReshipSnap(world);
      assertValidDispatchReshipTransition(prevSnap, nextSnap, "wal_stuck_unmatched");
      await assertDispatchReshipInvariants(world, nextSnap);
    };

    // Run both real retry loops in parallel (~1.8s total instead of 3.6s)
    await Promise.all([
      runStuckCheck(wDisp, dispCp.checkpointKey!),
      runStuckCheck(wReship, reshipCp.checkpointKey!),
    ]);
  });
});

test("Ambiguous booking outcome, circuit_open, and risk-pause preserve disk WAL fail-closed", async () => {
  await withTempDir("wxtz-t14-faults-", async (tmpDir) => {
    // 1. bookingOutcome.ts & dispatchReship.kernel.ts ambiguous outcome contracts
    const rpcAmb = processRpcBookingResult([DY_EXT_ORDER_ID], undefined, { ok: false, reason: "timeout" });
    assert.equal(rpcAmb.ambiguous, true);
    assert.equal(rpcAmb.submitted, false);
    assert.equal(rpcAmb.outcome.status, "unknown");

    const domAmb = finalizeTrackBDomBooking({
      ok: false,
      submitted: false,
      ambiguous: true,
      domWaybills: { capturedTrackingNos: [], capturedWaybills: [] },
      error: "timeout after click",
    });
    assert.equal(domAmb.outcome.status, "unknown");
    assert.equal(
      toDispatchExecutionOutcome({ ok: false, submitted: false, ambiguous: true, capturedTrackingNos: [] }).status,
      "unknown",
    );
    assert.equal(
      toCancelPickupOutcome({ outcome: "cancel_failed", detail: "超时未确认" }).status,
      "unknown",
    );
    assert.equal(
      toAutoReshipOutcome({ attempted: 1, reshipped: 0, alreadyPickedUp: 0, failed: 0, hasPendingWal: true }).status,
      "unknown",
    );
    const reshipPostAmb = decideAutoReshipPostBookOutcome({
      submitted: false,
      ok: false,
      ambiguous: true,
      error: "timeout",
    });
    assert.equal(reshipPostAmb.kind, "fail_rebook");
    assert.equal(reshipPostAmb.shouldClearWalAndRecordCancelOnly, false);
    assert.equal(reshipPostAmb.isUncertain, true);

    // 2. circuit_open classification check via real @wxtz/shared classifyGatewayError
    const breakerErr = new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "breaker open", { state: "open" });
    assert.equal(classifyGatewayError(breakerErr), "circuit_open");

    // 3. Real dispatch wave ambiguous booking keeps 'submitting' WAL on disk and recovers after restart
    const walPath = path.join(tmpDir, "amb-wal.json");
    const world = await seedWorld(walPath);
    world.nextDispatchMode = "ambiguous_book";
    await runCheckedStep(world, "ambiguous_dispatch_wave", async () => {
      const driver = makeFreshDriver(world);
      const res = await driver.executeDispatchWave({ mode: "full_auto" });
      assert.equal(res.haltedEarly, true);
      const pending = collectPendingWal(world.walPath);
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.status, "submitting");
    });

    // 4. Risk-pause fault injection (CAPTCHA_REQUIRED / AUTH_EXPIRED) preserves WAL on disk
    for (const fault of ["captcha", "auth_expired"] as const) {
      world.nextParcelFault = fault;
      await runCheckedStep(world, `risk_pause_${fault}`, async () => {
        const driver = makeFreshDriver(world);
        await assert.rejects(
          () => driver.reconcilePendingDispatchWal(false),
          fault === "captcha" ? /CAPTCHA_REQUIRED/ : /AUTH_EXPIRED/,
        );
        world.riskPaused = true;
        assert.equal(collectPendingWal(world.walPath).length, 1);
      });
    }

    // 5. Direct reconcilePendingDispatchWalCore recovery after restart resolves 'submitting' WAL cleanly
    world.riskPaused = false;
    await runCheckedStep(world, "restart_reconcile_core", async () => {
      await reconcilePendingDispatchWalCore({
        walPath: world.walPath,
        forceReconcile: false,
        nowFn: () => world.now,
        cloud: makeDynamicCloudClient(world),
        captureParcelCenter: async () => buildParcelCapture(world, "https://fxg.jinritemai.com/parcelCenter"),
        assertMatchedParcelJson: (cap) => cap.responses,
      });
      assert.equal(collectPendingWal(world.walPath).length, 0);
    });
  });
});

// =============================================================================
// Stateful fast-check Model Run Across All 5 Command Families
// =============================================================================

interface FuzzModel {
  expectTracksUsed: number;
  refund: "none" | "pending_review" | "confirmed";
  csvBuffered: boolean;
  csvCaptures: number;
  hasPendingWal: boolean;
  riskPaused: boolean;
  circuitOpen: boolean;
}

class CmdDispatchWave implements fc.AsyncCommand<FuzzModel, WorldState> {
  private readonly mode: "ok" | "crash_submitting" | "crash_pending_upload" | "ambiguous_book" | "circuit_open";
  constructor(mode: "ok" | "crash_submitting" | "crash_pending_upload" | "ambiguous_book" | "circuit_open") {
    this.mode = mode;
  }
  check(m: Readonly<FuzzModel>): boolean {
    return m.expectTracksUsed < DY_TRACKS.length;
  }
  async run(m: FuzzModel, world: WorldState): Promise<void> {
    tickNow(world);
    await runCheckedStep(world, this.toString(), async () => {
      if (this.mode === "circuit_open") {
        world.circuitOpen = true;
        m.circuitOpen = true;
        const err = new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "doudian breaker open", { state: "open" });
        assert.equal(classifyGatewayError(err), "circuit_open");
        return "circuit_open_dispatch_blocked";
      }
      if (world.riskPaused || world.circuitOpen) {
        return world.riskPaused ? "risk_pause_blocks_dispatch" : "circuit_open_blocks_dispatch";
      }
      if (collectPendingWal(world.walPath).length > 0) {
        return "wal_stuck_blocks_dispatch";
      }
      const ship = await world.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(world.pkgId));
      const pkg = await world.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(world.pkgId));
      if (
        !pkg ||
        pkg.status !== "ready_to_ship" ||
        (pkg.aftersaleState && pkg.aftersaleState !== "resolved") ||
        !ship ||
        ship.status !== "ready_to_ship" ||
        Boolean(ship.trackingNo)
      ) {
        return "dispatch_skipped_ineligible";
      }
      if ([...world.dd.values()].includes("live")) {
        return "dispatch_skipped_live_exists";
      }
      world.nextDispatchMode = this.mode;
      const driver = makeFreshDriver(world);
      if (this.mode === "crash_submitting") {
        const res = await driver.executeDispatchWave({ mode: "full_auto" });
        if (world.refund !== "none") {
          m.hasPendingWal = collectPendingWal(world.walPath).length > 0;
          return "dispatch_blocked_by_live_refund";
        }
        assert.equal(res.haltedEarly, true, "Uncertain post-submit crash must halt wave fail-closed");
        const pending = collectPendingWal(world.walPath);
        assert.equal(pending.length, 1, "Crash after booking must leave 'submitting' WAL on disk");
        assert.equal(pending[0]!.status, "submitting");
        m.hasPendingWal = true;
        m.expectTracksUsed = world.nextTrackIdx;
        return "dispatch_crash_submitting";
      }
      if (this.mode === "crash_pending_upload") {
        if (world.refund !== "none") {
          await driver.executeDispatchWave({ mode: "full_auto" });
          m.hasPendingWal = collectPendingWal(world.walPath).length > 0;
          return "dispatch_blocked_by_live_refund";
        }
        await assert.rejects(() => driver.executeDispatchWave({ mode: "full_auto" }), /SIMULATED_CRASH/);
        const pending = collectPendingWal(world.walPath);
        assert.equal(pending.length, 1);
        assert.equal(pending[0]!.status, "pending_waybill_upload");
        m.hasPendingWal = true;
        m.expectTracksUsed = world.nextTrackIdx;
        return "dispatch_crash_pending_waybill_upload";
      }
      const res = await driver.executeDispatchWave({ mode: "full_auto" });
      if (this.mode === "ambiguous_book" && world.refund === "none") {
        assert.equal(res.haltedEarly, true);
        assert.equal(collectPendingWal(world.walPath).length, 1);
        assert.equal(collectPendingWal(world.walPath)[0]!.status, "submitting");
        m.hasPendingWal = true;
        m.expectTracksUsed = world.nextTrackIdx;
        return "ambiguous_dispatch_submitting_kept";
      }
      m.hasPendingWal = collectPendingWal(world.walPath).length > 0;
      m.expectTracksUsed = world.nextTrackIdx;
      return "dispatch_wave_ok";
    });
  }
  toString(): string {
    return `DispatchWave(${this.mode})`;
  }
}

class CmdRestartAndReconcileWal implements fc.AsyncCommand<FuzzModel, WorldState> {
  private readonly fault: "none" | "truncated" | "auth_expired" | "captcha";
  constructor(fault: "none" | "truncated" | "auth_expired" | "captcha") {
    this.fault = fault;
  }
  check(m: Readonly<FuzzModel>): boolean {
    return m.hasPendingWal;
  }
  async run(m: FuzzModel, world: WorldState): Promise<void> {
    tickNow(world);
    await runCheckedStep(world, this.toString(), async () => {
      const pending = collectPendingWal(world.walPath);
      if (pending.length === 0) {
        m.hasPendingWal = false;
        return "wal_reconcile_noop";
      }
      const pkg = await world.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(world.pkgId));
      const hasFreeze = Boolean(pkg?.aftersaleState && pkg.aftersaleState !== "resolved");
      const hasReshipWal = pending.some(isReshipWalCheckpoint);
      const hasLiveOrPicked = [...world.dd.values()].some((s) => s === "live" || s === "picked");

      // Avoid 1.8s real retry sleep inside 500-run fuzz loop when stuck; non-truncated DispatchWalStuckError is proven in Test 1.
      const effectiveFault: "none" | "truncated" | "auth_expired" | "captcha" =
        this.fault !== "none"
          ? this.fault
          : !hasLiveOrPicked || (hasReshipWal && (hasFreeze || pkg?.status !== "ready_to_ship"))
            ? "truncated"
            : "none";

      world.nextParcelFault = effectiveFault;
      try {
        const restarted = makeFreshDriver(world);
        if (effectiveFault !== "none") {
          // When a pending_waybill_upload dispatch WAL exists and fault is auth/captcha/truncated, Phase A2 may resolve before Phase B.
          try {
            await restarted.reconcilePendingDispatchWal(false);
            m.hasPendingWal = collectPendingWal(world.walPath).length > 0;
            return "wal_reconcile_phase_a_resolved";
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (effectiveFault === "auth_expired" || effectiveFault === "captcha") {
              world.riskPaused = true;
              m.riskPaused = true;
              assert.match(msg, effectiveFault === "auth_expired" ? /AUTH_EXPIRED/ : /CAPTCHA_REQUIRED/);
              m.hasPendingWal = collectPendingWal(world.walPath).length > 0;
              return `risk_pause_reconcile_${effectiveFault}`;
            }
            assert.match(msg, /Fail-Closed|DISPATCH_WAL_STUCK/);
            m.hasPendingWal = collectPendingWal(world.walPath).length > 0;
            return "wal_stuck_truncated_preserved";
          }
        }

        await restarted.reconcilePendingDispatchWal(false);
        m.hasPendingWal = collectPendingWal(world.walPath).length > 0;
        return "wal_reconcile_recovered";
      } finally {
        world.nextParcelFault = "none";
      }
    });
  }
  toString(): string {
    return `RestartAndReconcileWal(${this.fault})`;
  }
}

class CmdAutoReship implements fc.AsyncCommand<FuzzModel, WorldState> {
  private readonly mode:
    | "rebook"
    | "crash_submitting"
    | "crash_pending_upload"
    | "rebook_race_refund"
    | "cancel_failed"
    | "risk_captcha";
  constructor(
    mode:
      | "rebook"
      | "crash_submitting"
      | "crash_pending_upload"
      | "rebook_race_refund"
      | "cancel_failed"
      | "risk_captcha",
  ) {
    this.mode = mode;
  }
  check(): boolean {
    return true;
  }
  async run(m: FuzzModel, world: WorldState): Promise<void> {
    tickNow(world);
    await runCheckedStep(world, this.toString(), async () => {
      if (world.riskPaused || world.circuitOpen) {
        return world.riskPaused ? "risk_pause_blocks_reship" : "circuit_open_blocks_reship";
      }
      if (collectPendingWal(world.walPath).length > 0) {
        return "wal_stuck_blocks_reship";
      }
      const [pkg, ship] = await Promise.all([
        world.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(world.pkgId)),
        world.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(world.pkgId)),
      ]);
      const eligible =
        pkg?.status === "ready_to_ship" &&
        !(pkg.aftersaleState && pkg.aftersaleState !== "resolved") &&
        ship?.status === "pickup_scheduled" &&
        Boolean(ship.trackingNo) &&
        (ship.autoReshipCount ?? 0) < 2 &&
        Boolean(ship.reshipRequestedAt);
      if (!eligible) return "reship_skipped_ineligible";

      world.nextReshipMode = this.mode;
      const driver = makeFreshDriver(world);
      if (this.mode === "risk_captcha") {
        if (world.refund === "none") {
          await assert.rejects(() => driver.executeAutoReshipTasks(), /CAPTCHA_REQUIRED/);
          world.riskPaused = true;
          m.riskPaused = true;
          return "risk_pause_reship_captcha";
        }
        await driver.executeAutoReshipTasks();
        return "reship_blocked_by_live_refund";
      }
      if (this.mode === "crash_submitting") {
        const oldTrack = ship.trackingNo!;
        const oldSt = world.dd.get(oldTrack);
        if (world.refund === "none" && oldSt !== "picked" && world.nextTrackIdx < DY_TRACKS.length) {
          await assert.rejects(() => driver.executeAutoReshipTasks(), /CDP_BROWSER_DISCONNECTED/);
          const pending = collectPendingWal(world.walPath);
          assert.equal(pending.length, 1);
          assert.equal(pending[0]!.status, "submitting");
          assert.equal(isReshipWalCheckpoint(pending[0]!), true);
          m.hasPendingWal = true;
          m.expectTracksUsed = world.nextTrackIdx;
          return "reship_crash_submitting";
        }
      }
      if (this.mode === "crash_pending_upload") {
        const oldTrack = ship.trackingNo!;
        const oldSt = world.dd.get(oldTrack);
        if (world.refund === "none" && oldSt !== "picked" && world.nextTrackIdx < DY_TRACKS.length) {
          const res = await driver.executeAutoReshipTasks();
          assert.equal(res.failed, 1);
          const pending = collectPendingWal(world.walPath);
          assert.equal(pending.length, 1);
          assert.equal(pending[0]!.status, "pending_waybill_upload");
          assert.equal(isReshipWalCheckpoint(pending[0]!), true);
          m.hasPendingWal = true;
          m.expectTracksUsed = world.nextTrackIdx;
          return "reship_crash_pending_waybill_upload";
        }
      }
      const res = await driver.executeAutoReshipTasks();
      if (this.mode === "rebook_race_refund") {
        for (const d of res.details) {
          if (d.newTrackingNo && d.outcome === "rebook_failed") {
            world.alerted.add(d.newTrackingNo);
          }
        }
        m.refund = world.refund;
      }
      m.hasPendingWal = collectPendingWal(world.walPath).length > 0;
      m.expectTracksUsed = world.nextTrackIdx;
      return `auto_reship_${this.mode}`;
    });
  }
  toString(): string {
    return `AutoReship(${this.mode})`;
  }
}

class CmdAutoCancel implements fc.AsyncCommand<FuzzModel, WorldState> {
  check(): boolean {
    return true;
  }
  async run(m: FuzzModel, world: WorldState): Promise<void> {
    tickNow(world);
    await runCheckedStep(world, this.toString(), async () => {
      const [pkg, ship] = await Promise.all([
        world.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(world.pkgId)),
        world.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(world.pkgId)),
      ]);
      const inAutoCancel = Boolean(
        pkg && (pkg.aftersaleState === "cancel_pickup_pending" || (pkg.status === "cancelled_made" && ship?.status === "pickup_scheduled")),
      );
      if (!inAutoCancel) return "cancel_skipped_ineligible";

      const driver = makeFreshDriver(world);
      const track = ship?.trackingNo;
      world.nextReshipMode = "rebook";
      const cancelRes = await driver.getBrowserSession().runExclusive("cancel_pickup", (lockToken) =>
        driver.cancelScheduledPickup({
          externalOrderId: toOutboundDoudianOrderId(DY_EXT_ORDER_ID),
          trackingNo: track,
          weaverNo: WEAVER_NO,
          lockToken,
        }),
      );
      await callAdmin(world, "admin.confirmDouyinPickupCancelled", {
        packageId: world.pkgId,
        outcome: cancelRes.outcome,
        reason: `t14_${cancelRes.outcome}`,
      });
      if (cancelRes.outcome === "cancel_failed" || cancelRes.outcome === "already_picked_up") {
        if (track) world.alerted.add(track);
      }
      m.hasPendingWal = collectPendingWal(world.walPath).length > 0;
      return `auto_cancel_${cancelRes.outcome}`;
    });
  }
  toString(): string {
    return "AutoCancelPickup";
  }
}

class CmdRefundCsv implements fc.AsyncCommand<FuzzModel, WorldState> {
  private readonly stage: "pending_review" | "confirmed";
  constructor(stage: "pending_review" | "confirmed") {
    this.stage = stage;
  }
  check(m: Readonly<FuzzModel>): boolean {
    if (this.stage === "pending_review") return m.refund === "none";
    return m.refund !== "confirmed";
  }
  async run(m: FuzzModel, world: WorldState): Promise<void> {
    tickNow(world);
    await runCheckedStep(world, this.toString(), async () => {
      world.refund = this.stage;
      m.refund = this.stage;
      await callAdmin(world, "admin.commitDouyinCsv", {
        orderRows: [],
        refundRows: [buildRefundPayload(this.stage)],
        doudianShopId: SHOP_ID,
      });
    });
  }
  toString(): string {
    return `RefundCsv(${this.stage})`;
  }
}

class CmdCourierPicksUp implements fc.AsyncCommand<FuzzModel, WorldState> {
  check(): boolean {
    return true;
  }
  async run(_m: FuzzModel, world: WorldState): Promise<void> {
    tickNow(world);
    await runCheckedStep(world, this.toString(), async () => {
      for (const [track, st] of world.dd.entries()) {
        if (st === "live") {
          world.dd.set(track, "picked");
          break;
        }
      }
    });
  }
  toString(): string {
    return "CourierPicksUp";
  }
}

class CmdReportOverdue implements fc.AsyncCommand<FuzzModel, WorldState> {
  check(): boolean {
    return true;
  }
  async run(_m: FuzzModel, world: WorldState): Promise<void> {
    const now = tickNow(world);
    await runCheckedStep(world, this.toString(), async () => {
      const [pkg, ship] = await Promise.all([
        world.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(world.pkgId)),
        world.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(world.pkgId)),
      ]);
      const hasFreeze = Boolean(pkg?.aftersaleState && pkg.aftersaleState !== "resolved");
      if (
        pkg?.status === "ready_to_ship" &&
        !hasFreeze &&
        ship?.status === "pickup_scheduled" &&
        (ship.autoReshipCount ?? 0) < 2 &&
        !ship.reshipRequestedAt
      ) {
        const res = await dispatchCloudAction(
          {
            db: world.db,
            ports: world.ports,
            adminJwtSecret: TEST_SECRET,
            bankCryptoSecret: TEST_BANK_KEY,
            app: "mp-weaver",
            openid: WEAVER_OPENID,
            nowUtcMs: now,
          },
          "weaver.reportCourierNoShow",
          { packageId: world.pkgId, reason: "overdue_pickup" },
        );
        assert.equal(res.ok, true, res.ok ? "" : res.message);
      }
    });
  }
  toString(): string {
    return "ReportOverdue";
  }
}

class CmdCsvCapture implements fc.AsyncCommand<FuzzModel, WorldState> {
  check(m: Readonly<FuzzModel>): boolean {
    return !m.csvBuffered && m.csvCaptures < 2;
  }
  async run(m: FuzzModel, world: WorldState): Promise<void> {
    tickNow(world);
    await runCheckedStep(world, this.toString(), async () => {
      for (const [track, st] of world.dd.entries()) {
        if (st === "live" || st === "picked") {
          world.csvBuffer = { track, picked: st === "picked" };
          world.csvCaptures++;
          m.csvBuffered = true;
          m.csvCaptures++;
          break;
        }
      }
    });
  }
  toString(): string {
    return "CsvCapture";
  }
}

class CmdLogisticsReplay implements fc.AsyncCommand<FuzzModel, WorldState> {
  private readonly viaWorkstation: boolean;
  constructor(viaWorkstation: boolean) {
    this.viaWorkstation = viaWorkstation;
  }
  check(): boolean {
    return true;
  }
  async run(m: FuzzModel, world: WorldState): Promise<void> {
    const now = tickNow(world);
    await runCheckedStep(world, this.toString(), async () => {
      if (this.viaWorkstation) {
        if (world.riskPaused) return "risk_pause_blocks_reconcile_parcels";
        const driver = makeFreshDriver(world);
        await driver.reconcileParcelsAndBills();
        m.hasPendingWal = collectPendingWal(world.walPath).length > 0;
        return "reconcile_parcels_and_bills";
      }
      if (!world.csvBuffer) return "csv_import_empty";
      const buf = world.csvBuffer;
      world.csvBuffer = null;
      m.csvBuffered = false;
      const carrierCode = CARRIER_BY_TRACK[buf.track]?.code ?? "yunda";
      await callAdmin(
        world,
        "admin.importDouyinLogistics",
        {
          rows: [
            {
              externalOrderId: DY_EXT_ORDER_ID,
              trackingNo: buf.track,
              carrierCode,
              ...(buf.picked ? { pickedUpAtMs: now } : {}),
            },
          ],
        },
        now,
      );
      const postPkg = await world.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(world.pkgId));
      const postShip = await world.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(world.pkgId));
      if (postPkg?.status === "cancelled_made" && postShip?.trackingNo === buf.track) {
        world.alerted.add(buf.track);
      }
      return "admin_import_buffered_csv";
    });
  }
  toString(): string {
    return this.viaWorkstation ? "ReconcileParcelsAndBills" : "ImportBufferedLogisticsCsv";
  }
}

class CmdClearPauseAndBreaker implements fc.AsyncCommand<FuzzModel, WorldState> {
  check(m: Readonly<FuzzModel>): boolean {
    return m.riskPaused || m.circuitOpen;
  }
  async run(m: FuzzModel, world: WorldState): Promise<void> {
    tickNow(world);
    await runCheckedStep(world, this.toString(), async () => {
      world.riskPaused = false;
      world.circuitOpen = false;
      m.riskPaused = false;
      m.circuitOpen = false;
    });
  }
  toString(): string {
    return "ClearRiskPauseAndCircuitBreaker";
  }
}

test("Stateful WAL crash & reship conformance (fast-check fc.commands + fc.asyncModelRun)", async () => {
  const commandArbs = [
    fc
      .constantFrom<
        "ok" | "crash_submitting" | "crash_pending_upload" | "ambiguous_book" | "circuit_open"
      >("ok", "crash_submitting", "crash_pending_upload", "ambiguous_book", "circuit_open")
      .map((mode) => new CmdDispatchWave(mode)),
    fc
      .constantFrom<"none" | "truncated" | "auth_expired" | "captcha">("none", "truncated", "auth_expired", "captcha")
      .map((fault) => new CmdRestartAndReconcileWal(fault)),
    fc
      .constantFrom<
        "rebook" | "crash_submitting" | "crash_pending_upload" | "rebook_race_refund" | "cancel_failed" | "risk_captcha"
      >("rebook", "crash_submitting", "crash_pending_upload", "rebook_race_refund", "cancel_failed", "risk_captcha")
      .map((mode) => new CmdAutoReship(mode)),
    fc.constant(new CmdAutoCancel()),
    fc.constantFrom<"pending_review" | "confirmed">("pending_review", "confirmed").map((s) => new CmdRefundCsv(s)),
    fc.constant(new CmdCourierPicksUp()),
    fc.constant(new CmdReportOverdue()),
    fc.constant(new CmdCsvCapture()),
    fc.boolean().map((viaWs) => new CmdLogisticsReplay(viaWs)),
    fc.constant(new CmdClearPauseAndBreaker()),
  ];

  await fc.assert(
    fc.asyncProperty(fc.commands(commandArbs, { maxCommands: 16 }), async (cmds) => {
      await withTempDir("wxtz-t14-fc-", async (tmpDir) => {
        const walPath = path.join(tmpDir, "wal.json");
        upsertDispatchCheckpoint(walPath, {
          checkpointKey: `audit:${WEAVER_ID}:init`,
          weaverId: WEAVER_ID,
          weaverNo: WEAVER_NO,
          targetOrderIds: [],
          status: "submitted",
          updatedAt: T0 - 1_000,
        });
        const world = await seedWorld(walPath);
        const initSnap = await captureDispatchReshipSnap(world);
        await assertDispatchReshipInvariants(world, initSnap);

        const model: FuzzModel = {
          expectTracksUsed: 0,
          refund: "none",
          csvBuffered: false,
          csvCaptures: 0,
          hasPendingWal: false,
          riskPaused: false,
          circuitOpen: false,
        };
        await fc.asyncModelRun(() => ({ model, real: world }), cmds);
      });
    }),
    { seed: FC_SEED, numRuns: FC_NUM_RUNS },
  );
});
