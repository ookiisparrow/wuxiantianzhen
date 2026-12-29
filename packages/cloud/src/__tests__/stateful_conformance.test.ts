import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  MINUTE_MS,
  ZERO_FEN,
  asFen,
  asLedgerEntryId,
  asPackageId,
  asSettlementBatchId,
  asUserId,
  type DispatchOfferDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type SettlementBatchDoc,
  type ShipmentDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc, asOrderId,
} from "@wxtz/shared";
import {
  InMemoryDb,
  assertWorldInvariants,
  checkWorldInvariants,
  dispatchCloudAction,
  externalOrderIndexId,
  shipmentId,
  weaverAccountId,
  weaverStockId,
  type AutoReshipTaskItem,
  type DbAdapter,
  type DoudianDispatchGroup,
  type DoudianTrackState,
  type UrgentCancelShipmentTaskItem,
} from "../index.ts";
import {
  T0,
  createHarness,
  mkAddr,
  mkDyRow,
  mkOffer,
  mkOrder,
  mkPkg,
  mkRefundRow,
  mkShipment,
  mkStock,
  mkWeaver,
  patchDoc,
  putMany,
  seedBuyerWithAddr,
  seedCatalog,
  type TestHarness,
} from "./_helpers.ts";

const FC_SEED = Number(process.env.FC_SEED ?? 20261218);
const NUM_RUNS = Math.max(10, Number(process.env.FC_NUM_RUNS ?? 35));

// =============================================================================
// Suite 1: DispatchReship.tla Stateful Conformance (real cloud actions)
// =============================================================================

const DY_EXT_ORDER_ID = "6948100000000000001";
const DY_TRACKS = ["DYTRACK01", "DYTRACK02", "DYTRACK03"] as const;
const VALID_TLA_PKG_STATUSES = new Set(["ready_to_ship", "manual_hold", "cancelled_made", "shipped"]);
const VALID_TLA_AFT_STATES = new Set(["none", "pending_review", "cancel_pickup_pending", "in_transit_intercept", "resolved"]);
const VALID_TLA_SHIP_STATUSES = new Set(["ready_to_ship", "pickup_scheduled", "in_transit", "cancelled"]);

interface DispatchReshipModel {
  dd: Map<string, DoudianTrackState>;
  nextTrackIdx: number;
  refund: "none" | "pending_review" | "confirmed";
  csvBuffer: { track: string; picked: boolean } | null;
  csvCaptures: number;
  alertedTracks: Set<string>;
  now: number;
  reachedTerminal: boolean;
}

interface DispatchReshipReal {
  h: TestHarness;
  pkgId: string;
  weaverId: string;
  weaverOpenid: string;
}

interface DispatchQueueResponse {
  groups: DoudianDispatchGroup[];
}

interface CopilotSnapshotResponse {
  autoReshipTasks: AutoReshipTaskItem[];
  urgentCancelShipments: UrgentCancelShipmentTaskItem[];
}

function tickNow(m: DispatchReshipModel, deltaMs = 2_000): number {
  m.now += deltaMs;
  return m.now;
}

function countLiveTracks(dd: ReadonlyMap<string, DoudianTrackState>): number {
  let n = 0;
  for (const st of dd.values()) if (st === "live") n++;
  return n;
}

function findTrackInState(dd: ReadonlyMap<string, DoudianTrackState>, states: readonly DoudianTrackState[]): string | undefined {
  for (const [track, st] of dd.entries()) {
    if (states.includes(st)) return track;
  }
  return undefined;
}

async function verifyDispatchReshipConformance(m: DispatchReshipModel, r: DispatchReshipReal): Promise<void> {
  await assertWorldInvariants(r.h.db, {
    doudianTracks: m.dd,
    alertedTracks: m.alertedTracks,
  });

  const [pkg, ship] = await Promise.all([
    r.h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(r.pkgId)),
    r.h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(r.pkgId)),
  ]);
  assert.ok(pkg, "Package must exist");
  assert.ok(ship, "Shipment must exist");

  // TypeOK parity against DispatchReship.tla
  assert.ok(VALID_TLA_PKG_STATUSES.has(pkg.status), `Unexpected pkgStatus outside TLA TypeOK: ${pkg.status}`);
  const aft = pkg.aftersaleState ?? "none";
  assert.ok(VALID_TLA_AFT_STATES.has(aft), `Unexpected aftersaleState outside TLA TypeOK: ${aft}`);
  assert.ok(VALID_TLA_SHIP_STATUSES.has(ship.status), `Unexpected shipStatus outside TLA TypeOK: ${ship.status}`);
  const reshipCount = ship.autoReshipCount ?? 0;
  assert.ok(Number.isInteger(reshipCount) && reshipCount >= 0 && reshipCount <= 2, `reshipCount out of 0..2: ${reshipCount}`);
  if (ship.trackingNo !== undefined) {
    assert.ok(m.dd.has(ship.trackingNo), `Unknown ship.trackingNo: ${ship.trackingNo}`);
  }

  // AtMostOneLiveBooking & NoSilentLiveBooking direct TLA projection assertions
  assert.ok(countLiveTracks(m.dd) <= 1, `AtMostOneLiveBooking failed: ${JSON.stringify([...m.dd.entries()])}`);

  // Query real cloud dispatch queue & copilot snapshot and check exact parity with TLA predicates
  const hasFreeze = aft !== "none" && aft !== "resolved";
  const expectedInDispatchQueue =
    pkg.status === "ready_to_ship" && !hasFreeze && ship.status === "ready_to_ship" && !ship.trackingNo;
  const expectedInAutoReshipQueue =
    pkg.status === "ready_to_ship" &&
    !hasFreeze &&
    ship.status === "pickup_scheduled" &&
    Boolean(ship.trackingNo) &&
    reshipCount < 2 &&
    Boolean(ship.reshipRequestedAt);

  assert.equal(expectedInDispatchQueue && expectedInAutoReshipQueue, false, "InDispatchQueue and InAutoReshipQueue must be mutually exclusive");

  if (pkg.status === "shipped" || pkg.status === "cancelled_made") {
    m.reachedTerminal = true;
  }
  if (m.reachedTerminal) {
    assert.equal(expectedInDispatchQueue, false, "Terminal package must never re-enter InDispatchQueue");
    assert.equal(expectedInAutoReshipQueue, false, "Terminal package must never re-enter InAutoReshipQueue");
  }

  const queueRes = await r.h.admin<DispatchQueueResponse>("admin.listDoudianDispatchQueue", { doudianShopId: "D1" }, m.now);
  const pkgRow = queueRes.groups.flatMap((g) => g.packages).find((p) => p.packageId === r.pkgId);
  const actualInDispatchQueue = Boolean(pkgRow && !pkgRow.trackingNo && pkgRow.shipmentStatus !== "pickup_scheduled");
  assert.equal(
    actualInDispatchQueue,
    expectedInDispatchQueue,
    `InDispatchQueue mismatch: cloud=${actualInDispatchQueue}, tla=${expectedInDispatchQueue} (pkg=${pkg.status}, aft=${aft}, ship=${ship.status}, track=${ship.trackingNo ?? "NONE"})`,
  );

  const snap = await r.h.admin<CopilotSnapshotResponse>("admin.getCopilotStateSnapshot", { doudianShopId: "D1" }, m.now);
  const actualInAutoReship = snap.autoReshipTasks.some((t) => t.packageId === r.pkgId);
  assert.equal(
    actualInAutoReship,
    expectedInAutoReshipQueue,
    `InAutoReshipQueue mismatch: cloud=${actualInAutoReship}, tla=${expectedInAutoReshipQueue} (pkg=${pkg.status}, aft=${aft}, ship=${ship.status}, reshipCount=${reshipCount}, reshipReq=${Boolean(ship.reshipRequestedAt)})`,
  );

  if (ship.status === "pickup_scheduled" && Boolean(ship.trackingNo) && (aft === "cancel_pickup_pending" || pkg.status === "cancelled_made")) {
    const inUrgentCancel = snap.urgentCancelShipments.some((u) => u.packageId === r.pkgId && u.trackingNo === ship.trackingNo);
    assert.equal(inUrgentCancel, true, "Scheduled shipment on cancel_pickup_pending/cancelled_made must appear in urgentCancelShipments");
  }
}

class CmdBuyerRefundPending implements fc.AsyncCommand<DispatchReshipModel, DispatchReshipReal> {
  check(m: Readonly<DispatchReshipModel>): boolean {
    return m.refund === "none";
  }
  async run(m: DispatchReshipModel, r: DispatchReshipReal): Promise<void> {
    m.refund = "pending_review";
    const now = tickNow(m);
    await r.h.admin("admin.commitDouyinCsv", {
      orderRows: [],
      refundRows: [mkRefundRow(DY_EXT_ORDER_ID, { refundStatus: "refunding", stage: "pending_review" })],
      doudianShopId: "D1",
    }, now);
    await verifyDispatchReshipConformance(m, r);
  }
  toString(): string {
    return "BuyerRefundPending";
  }
}

class CmdMerchantConfirmRefund implements fc.AsyncCommand<DispatchReshipModel, DispatchReshipReal> {
  check(m: Readonly<DispatchReshipModel>): boolean {
    return m.refund !== "confirmed";
  }
  async run(m: DispatchReshipModel, r: DispatchReshipReal): Promise<void> {
    m.refund = "confirmed";
    const now = tickNow(m);
    await r.h.admin("admin.commitDouyinCsv", {
      orderRows: [],
      refundRows: [mkRefundRow(DY_EXT_ORDER_ID, { refundStatus: "refunded", stage: "confirmed" })],
      doudianShopId: "D1",
    }, now);
    await verifyDispatchReshipConformance(m, r);
  }
  toString(): string {
    return "MerchantConfirmRefund";
  }
}

class CmdWorkstationDispatch implements fc.AsyncCommand<DispatchReshipModel, DispatchReshipReal> {
  check(m: Readonly<DispatchReshipModel>): boolean {
    return m.nextTrackIdx < DY_TRACKS.length && countLiveTracks(m.dd) === 0;
  }
  async run(m: DispatchReshipModel, r: DispatchReshipReal): Promise<void> {
    const now = tickNow(m);
    const q = await r.h.admin<DispatchQueueResponse>("admin.listDoudianDispatchQueue", { doudianShopId: "D1" }, now);
    const row = q.groups.flatMap((g) => g.packages).find((p) => p.packageId === r.pkgId);
    const eligible = Boolean(row && !row.trackingNo && row.shipmentStatus !== "pickup_scheduled");
    if (!eligible) {
      await verifyDispatchReshipConformance(m, r);
      return;
    }
    if (m.refund !== "none") {
      // Pre-dispatch live aftersale gate (WsDispPreRefundHit)
      await r.h.admin("admin.commitDouyinCsv", {
        orderRows: [],
        refundRows: [mkRefundRow(DY_EXT_ORDER_ID, {
          refundStatus: m.refund === "confirmed" ? "refunded" : "refunding",
          stage: m.refund,
        })],
        doudianShopId: "D1",
      }, now);
      await verifyDispatchReshipConformance(m, r);
      return;
    }
    const track = DY_TRACKS[m.nextTrackIdx++]!;
    m.dd.set(track, "live");
    await r.h.admin("admin.importDouyinLogistics", {
      rows: [{ externalOrderId: DY_EXT_ORDER_ID, trackingNo: track, carrierCode: "yunda" }],
    }, tickNow(m));
    await verifyDispatchReshipConformance(m, r);
  }
  toString(): string {
    return "WorkstationDispatch";
  }
}

class CmdCourierPicksUp implements fc.AsyncCommand<DispatchReshipModel, DispatchReshipReal> {
  check(m: Readonly<DispatchReshipModel>): boolean {
    return findTrackInState(m.dd, ["live"]) !== undefined;
  }
  async run(m: DispatchReshipModel, r: DispatchReshipReal): Promise<void> {
    const liveTrack = findTrackInState(m.dd, ["live"]);
    if (liveTrack) m.dd.set(liveTrack, "picked");
    tickNow(m);
    await verifyDispatchReshipConformance(m, r);
  }
  toString(): string {
    return "CourierPicksUp";
  }
}

class CmdCsvCapture implements fc.AsyncCommand<DispatchReshipModel, DispatchReshipReal> {
  check(m: Readonly<DispatchReshipModel>): boolean {
    return m.csvBuffer === null && m.csvCaptures < 2 && findTrackInState(m.dd, ["live", "picked"]) !== undefined;
  }
  async run(m: DispatchReshipModel, r: DispatchReshipReal): Promise<void> {
    const t = findTrackInState(m.dd, ["live", "picked"]);
    if (t) {
      m.csvBuffer = { track: t, picked: m.dd.get(t) === "picked" };
      m.csvCaptures++;
    }
    tickNow(m);
    await verifyDispatchReshipConformance(m, r);
  }
  toString(): string {
    return "AdminCsvCapture";
  }
}

class CmdCsvImportBuffered implements fc.AsyncCommand<DispatchReshipModel, DispatchReshipReal> {
  check(m: Readonly<DispatchReshipModel>): boolean {
    return m.csvBuffer !== null;
  }
  async run(m: DispatchReshipModel, r: DispatchReshipReal): Promise<void> {
    const buf = m.csvBuffer;
    m.csvBuffer = null;
    if (buf) {
      const now = tickNow(m);
      await r.h.admin("admin.importDouyinLogistics", {
        rows: [{
          externalOrderId: DY_EXT_ORDER_ID,
          trackingNo: buf.track,
          carrierCode: "yunda",
          ...(buf.picked ? { pickedUpAtMs: now } : {}),
        }],
      }, now);
    }
    await verifyDispatchReshipConformance(m, r);
  }
  toString(): string {
    return "AdminCsvImportBuffered";
  }
}

class CmdReportOverdue implements fc.AsyncCommand<DispatchReshipModel, DispatchReshipReal> {
  check(): boolean {
    return true;
  }
  async run(m: DispatchReshipModel, r: DispatchReshipReal): Promise<void> {
    const now = tickNow(m);
    const [pkg, ship] = await Promise.all([
      r.h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(r.pkgId)),
      r.h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(r.pkgId)),
    ]);
    const hasFreeze = Boolean(pkg?.aftersaleState && pkg.aftersaleState !== "resolved");
    if (
      pkg?.status === "ready_to_ship" &&
      !hasFreeze &&
      ship?.status === "pickup_scheduled" &&
      (ship.autoReshipCount ?? 0) < 2 &&
      !ship.reshipRequestedAt
    ) {
      await r.h.weaver(r.weaverOpenid, "weaver.reportCourierNoShow", { packageId: r.pkgId, reason: "overdue_pickup" }, now);
    }
    await verifyDispatchReshipConformance(m, r);
  }
  toString(): string {
    return "ReportPickupOverdue";
  }
}

class CmdWorkstationAutoReship implements fc.AsyncCommand<DispatchReshipModel, DispatchReshipReal> {
  private readonly mode: "rebook" | "cancel_only" | "cancel_failed" | "rebook_race_refund";
  constructor(mode: "rebook" | "cancel_only" | "cancel_failed" | "rebook_race_refund") {
    this.mode = mode;
  }
  check(): boolean {
    return true;
  }
  async run(m: DispatchReshipModel, r: DispatchReshipReal): Promise<void> {
    const now = tickNow(m);
    const snap = await r.h.admin<CopilotSnapshotResponse>("admin.getCopilotStateSnapshot", { doudianShopId: "D1" }, now);
    const task = snap.autoReshipTasks.find((t) => t.packageId === r.pkgId);
    if (!task) {
      await verifyDispatchReshipConformance(m, r);
      return;
    }
    if (m.refund !== "none") {
      // Live refund check before cancelling old waybill (WsReshipLiveRefundHit)
      await r.h.admin("admin.commitDouyinCsv", {
        orderRows: [],
        refundRows: [mkRefundRow(DY_EXT_ORDER_ID, {
          refundStatus: m.refund === "confirmed" ? "refunded" : "refunding",
          stage: m.refund,
        })],
        doudianShopId: "D1",
      }, tickNow(m));
      await verifyDispatchReshipConformance(m, r);
      return;
    }
    const oldTrack = task.trackingNo;
    const oldState = m.dd.get(oldTrack) ?? "none";
    if (oldState === "picked") {
      // WsReshipCancelOldPickedUp
      const tNow = tickNow(m);
      await r.h.admin("admin.importDouyinLogistics", {
        rows: [{ externalOrderId: DY_EXT_ORDER_ID, trackingNo: oldTrack, carrierCode: task.failedCarrierCode ?? "yunda", pickedUpAtMs: tNow }],
      }, tNow);
      await verifyDispatchReshipConformance(m, r);
      return;
    }
    if (this.mode === "cancel_failed") {
      // G_ReshipCancelBeforeBook: abort without booking new courier
      await verifyDispatchReshipConformance(m, r);
      return;
    }
    if (oldState === "live") {
      m.dd.set(oldTrack, "cancelled");
    }
    if (this.mode === "cancel_only" || m.nextTrackIdx >= DY_TRACKS.length) {
      await r.h.admin("admin.recordAutoReshipCancelOnly", {
        packageId: r.pkgId,
        failedCarrierCode: task.failedCarrierCode ?? "yunda",
        expectedTrackingNo: oldTrack,
        reason: "cancel_only_before_rebook",
      }, tickNow(m));
      await verifyDispatchReshipConformance(m, r);
      return;
    }
    const newTrack = DY_TRACKS[m.nextTrackIdx++]!;
    m.dd.set(newTrack, "live");
    if (this.mode === "rebook_race_refund") {
      // Simulate buyer refund racing in between booking newTrack on Doudian and calling admin.recordAutoReship
      m.refund = "pending_review";
      await r.h.admin("admin.commitDouyinCsv", {
        orderRows: [],
        refundRows: [mkRefundRow(DY_EXT_ORDER_ID, { refundStatus: "refunding", stage: "pending_review" })],
        doudianShopId: "D1",
      }, tickNow(m));
    }
    const recRes = await r.h.call("admin.recordAutoReship", {
      packageId: r.pkgId,
      failedCarrierCode: task.failedCarrierCode ?? "yunda",
      newTrackingNo: newTrack,
      newCarrierCode: "sf",
    }, { adminToken: r.h.adminToken, nowUtcMs: tickNow(m) });
    if (this.mode === "rebook_race_refund") {
      assert.equal(recRes.ok, false, "admin.recordAutoReship must fail closed when aftersale freeze raced in");
    }
    if (!recRes.ok) {
      // WsReshipRollbackCancelOk
      m.dd.set(newTrack, "cancelled");
      m.alertedTracks.add(newTrack);
    }
    await verifyDispatchReshipConformance(m, r);
  }
  toString(): string {
    return `WorkstationAutoReship(${this.mode})`;
  }
}

class CmdWorkstationAutoCancel implements fc.AsyncCommand<DispatchReshipModel, DispatchReshipReal> {
  private readonly failOnLive: boolean;
  constructor(failOnLive: boolean) {
    this.failOnLive = failOnLive;
  }
  check(): boolean {
    return true;
  }
  async run(m: DispatchReshipModel, r: DispatchReshipReal): Promise<void> {
    const now = tickNow(m);
    const [pkg, ship] = await Promise.all([
      r.h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(r.pkgId)),
      r.h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(r.pkgId)),
    ]);
    const inAutoCancel = Boolean(
      pkg && (pkg.aftersaleState === "cancel_pickup_pending" || (pkg.status === "cancelled_made" && ship?.status === "pickup_scheduled")),
    );
    if (!inAutoCancel) {
      await verifyDispatchReshipConformance(m, r);
      return;
    }
    const oldTrack = ship?.trackingNo;
    let outcome: "cancelled" | "already_picked_up" | "cancel_failed";
    if (!oldTrack) {
      outcome = "cancel_failed";
    } else {
      const st = m.dd.get(oldTrack) ?? "none";
      if (st === "live") {
        if (this.failOnLive) {
          outcome = "cancel_failed";
        } else {
          m.dd.set(oldTrack, "cancelled");
          outcome = "cancelled";
        }
      } else if (st === "cancelled") {
        outcome = "cancelled";
      } else if (st === "picked") {
        outcome = "already_picked_up";
      } else {
        outcome = "cancel_failed";
      }
    }
    await r.h.admin("admin.confirmDouyinPickupCancelled", {
      packageId: r.pkgId,
      outcome,
      reason: `conformance_${outcome}`,
    }, now);
    if (outcome === "cancel_failed" || outcome === "already_picked_up") {
      if (oldTrack) m.alertedTracks.add(oldTrack);
      const postShip = await r.h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(r.pkgId));
      if (postShip?.trackingNo) m.alertedTracks.add(postShip.trackingNo);
    }
    await verifyDispatchReshipConformance(m, r);
  }
  toString(): string {
    return `WorkstationAutoCancel(failOnLive=${this.failOnLive})`;
  }
}

test("Suite 1: DispatchReship.tla stateful trace conformance across real cloud actions", async () => {
  const commandArbs = [
    fc.constant(new CmdBuyerRefundPending()),
    fc.constant(new CmdMerchantConfirmRefund()),
    fc.constant(new CmdWorkstationDispatch()),
    fc.constant(new CmdCourierPicksUp()),
    fc.constant(new CmdCsvCapture()),
    fc.constant(new CmdCsvImportBuffered()),
    fc.constant(new CmdReportOverdue()),
    fc.constantFrom("rebook" as const, "cancel_only" as const, "cancel_failed" as const, "rebook_race_refund" as const).map((m) => new CmdWorkstationAutoReship(m)),
    fc.boolean().map((failOnLive) => new CmdWorkstationAutoCancel(failOnLive)),
  ];

  await fc.assert(
    fc.asyncProperty(fc.commands(commandArbs, { maxCommands: 20 }), async (cmds) => {
      const h = createHarness({ now: T0 });
      await seedCatalog(h.db, { now: T0 });
      const weaverId = "usr_w_dy1";
      const weaverOpenid = "oid_w_dy1";
      await putMany(h.db, [
        [COLLECTIONS.USERS, mkWeaver(weaverId, {
          weaverOpenid,
          weaverNo: "W001",
          pool: "live",
          doudianShopId: "D1",
          doudianAddrSyncState: "synced",
          doudianAddressAlias: "D1-W001-林芳",
          defaultSendAddrId: "addr_w_dy1",
        })],
        [COLLECTIONS.ADDRESSES, mkAddr("addr_w_dy1", weaverId, "weaver_send")],
      ]);

      await h.admin("admin.commitDouyinCsv", {
        orderRows: [mkDyRow(DY_EXT_ORDER_ID)],
        confirmZeroRefundsToday: true,
        doudianShopId: "D1",
      }, T0);
      const pkgs = await h.db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
      assert.equal(pkgs.length, 1);
      const pkg = pkgs[0]!;
      await patchDoc<OrderPackageDoc>(h.db, COLLECTIONS.ORDER_PACKAGES, pkg._id, {
        status: "ready_to_ship",
        assignedWeaverId: weaverId,
      });
      await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment(pkg._id, {
        fulfillMode: "douyin_online",
        status: "ready_to_ship",
        doudianAddressAlias: "D1-W001-林芳",
      }));

      const model: DispatchReshipModel = {
        dd: new Map<string, DoudianTrackState>(DY_TRACKS.map((t) => [t, "none"])),
        nextTrackIdx: 0,
        refund: "none",
        csvBuffer: null,
        csvCaptures: 0,
        alertedTracks: new Set<string>(),
        now: T0 + 1_000,
        reachedTerminal: false,
      };
      const real: DispatchReshipReal = { h, pkgId: pkg._id, weaverId, weaverOpenid };

      await verifyDispatchReshipConformance(model, real);
      await fc.asyncModelRun(() => ({ model, real }), cmds);
    }),
    { seed: FC_SEED, numRuns: NUM_RUNS },
  );
});

// =============================================================================
// Suite 2: Ready-Stock Buyer Order x Gateway (ok / failed / circuit_open) x Watchdog
// =============================================================================

type GatewayMode = "ok" | "failed" | "circuit_open";

interface ReadyStockModel {
  now: number;
  gatewayMode: GatewayMode;
  seq: number;
  lastIdemByBuyer: [string | undefined, string | undefined];
  orders: Array<{ orderId: string; buyerIdx: 0 | 1 }>;
  totalInitialUnits: number;
}

interface ReadyStockReal {
  h: TestHarness;
  buyers: ReadonlyArray<{ openid: string; buyerId: string; addrId: string }>;
  productId: string;
  getMode: () => GatewayMode;
  setMode: (mode: GatewayMode) => void;
}

async function verifyReadyStockConformance(m: ReadyStockModel, r: ReadyStockReal): Promise<void> {
  await assertWorldInvariants(r.h.db);

  const stocks = await r.h.db.find<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, () => true);
  let totalAvailable = 0;
  let totalReserved = 0;
  for (const s of stocks) {
    totalAvailable += s.availableQty;
    totalReserved += s.reservedQty;
  }
  assert.equal(
    totalAvailable + totalReserved,
    m.totalInitialUnits,
    `Ready-stock conservation broken: available(${totalAvailable}) + reserved(${totalReserved}) != ${m.totalInitialUnits}`,
  );
}

class CmdSetGatewayMode implements fc.AsyncCommand<ReadyStockModel, ReadyStockReal> {
  private readonly mode: GatewayMode;
  constructor(mode: GatewayMode) {
    this.mode = mode;
  }
  check(): boolean {
    return true;
  }
  async run(m: ReadyStockModel, r: ReadyStockReal): Promise<void> {
    m.gatewayMode = this.mode;
    r.setMode(this.mode);
    await verifyReadyStockConformance(m, r);
  }
  toString(): string {
    return `SetGatewayMode(${this.mode})`;
  }
}

class CmdBuyerCreateOrder implements fc.AsyncCommand<ReadyStockModel, ReadyStockReal> {
  private readonly buyerIdx: 0 | 1;
  private readonly qty: 1 | 2;
  private readonly reuseLastIdem: boolean;
  constructor(buyerIdx: 0 | 1, qty: 1 | 2, reuseLastIdem: boolean) {
    this.buyerIdx = buyerIdx;
    this.qty = qty;
    this.reuseLastIdem = reuseLastIdem;
  }
  check(): boolean {
    return true;
  }
  async run(m: ReadyStockModel, r: ReadyStockReal): Promise<void> {
    m.now += 5_000;
    const buyer = r.buyers[this.buyerIdx]!;
    const prevIdem = m.lastIdemByBuyer[this.buyerIdx];
    const idem = this.reuseLastIdem && prevIdem ? prevIdem : `idem_rs_${++m.seq}`;
    const isFreshIdem = idem !== prevIdem;
    m.lastIdemByBuyer[this.buyerIdx] = idem;

    const res = await dispatchCloudAction(
      {
        db: r.h.db,
        ports: r.h.ports,
        adminJwtSecret: r.h.secret,
        bankCryptoSecret: r.h.bankKey,
        app: "mp-buyer",
        openid: buyer.openid,
        nowUtcMs: m.now,
      },
      "buyer.createOrder",
      {
        productId: r.productId,
        receiverAddrId: buyer.addrId,
        qty: this.qty,
        idempotencyKey: idem,
      },
    );

    if (res.ok) {
      const data = res.data as { order: OrderDoc; reused: boolean };
      if (!m.orders.some((o) => o.orderId === data.order._id)) {
        m.orders.push({ orderId: data.order._id, buyerIdx: this.buyerIdx });
      }
      if (isFreshIdem) {
        assert.equal(m.gatewayMode, "ok", "Fresh order must not succeed when gatewayMode !== ok");
      }
    } else if (m.gatewayMode === "failed" || m.gatewayMode === "circuit_open") {
      // Every closed order resulting from gateway failed/circuit_open must have zero leaked reservations
      const closedOrders = await r.h.db.find<OrderDoc>(COLLECTIONS.ORDERS, (o) => o.status === "closed");
      const stocks = await r.h.db.find<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, () => true);
      for (const co of closedOrders) {
        for (const st of stocks) {
          assert.equal(
            st.reservations.some((resv) => resv.orderId === co._id),
            false,
            `Leaked reservation for closed order ${co._id} after gateway ${m.gatewayMode}`,
          );
        }
      }
    }

    await verifyReadyStockConformance(m, r);
  }
  toString(): string {
    return `BuyerCreateOrder(b=${this.buyerIdx}, qty=${this.qty}, reuse=${this.reuseLastIdem})`;
  }
}

class CmdWatchdogSweep implements fc.AsyncCommand<ReadyStockModel, ReadyStockReal> {
  private readonly minutesDelta: number;
  constructor(minutesDelta: number) {
    this.minutesDelta = minutesDelta;
  }
  check(): boolean {
    return true;
  }
  async run(m: ReadyStockModel, r: ReadyStockReal): Promise<void> {
    m.now += this.minutesDelta * MINUTE_MS;
    const res = await dispatchCloudAction(
      {
        db: r.h.db,
        ports: r.h.ports,
        adminJwtSecret: r.h.secret,
        bankCryptoSecret: r.h.bankKey,
        invocationSource: "timer",
        nowUtcMs: m.now,
      },
      "cron.fiveMinuteWatchdog",
      {},
    );
    assert.ok(res.ok, `cron.fiveMinuteWatchdog failed: ${res.ok ? "" : res.message}`);
    const watchdogErrors =
      res.data !== null && typeof res.data === "object" && "errors" in res.data
        ? res.data.errors
        : undefined;
    assert.equal(
      watchdogErrors,
      undefined,
      `cron.fiveMinuteWatchdog reported sub-step errors: ${JSON.stringify(watchdogErrors)}`,
    );
    await verifyReadyStockConformance(m, r);
  }
  toString(): string {
    return `WatchdogSweep(+${this.minutesDelta}m)`;
  }
}

class CmdWxPayWebhook implements fc.AsyncCommand<ReadyStockModel, ReadyStockReal> {
  private readonly orderSlot: number;
  constructor(orderSlot: number) {
    this.orderSlot = orderSlot;
  }
  check(m: Readonly<ReadyStockModel>): boolean {
    return m.orders.length > 0;
  }
  async run(m: ReadyStockModel, r: ReadyStockReal): Promise<void> {
    m.now += 5_000;
    const target = m.orders[this.orderSlot % m.orders.length]!;
    await dispatchCloudAction(
      {
        db: r.h.db,
        ports: r.h.ports,
        adminJwtSecret: r.h.secret,
        bankCryptoSecret: r.h.bankKey,
        invocationSource: "internal",
        nowUtcMs: m.now,
      },
      "webhook.wxpay",
      {
        orderId: target.orderId,
        wxTransactionId: `wxtx_${target.orderId}`,
      },
    );
    await verifyReadyStockConformance(m, r);
  }
  toString(): string {
    return `WxPayWebhook(slot=${this.orderSlot})`;
  }
}

class CmdBuyerRequestRefund implements fc.AsyncCommand<ReadyStockModel, ReadyStockReal> {
  private readonly orderSlot: number;
  constructor(orderSlot: number) {
    this.orderSlot = orderSlot;
  }
  check(m: Readonly<ReadyStockModel>): boolean {
    return m.orders.length > 0;
  }
  async run(m: ReadyStockModel, r: ReadyStockReal): Promise<void> {
    m.now += 5_000;
    const target = m.orders[this.orderSlot % m.orders.length]!;
    const buyer = r.buyers[target.buyerIdx]!;
    await dispatchCloudAction(
      {
        db: r.h.db,
        ports: r.h.ports,
        adminJwtSecret: r.h.secret,
        bankCryptoSecret: r.h.bankKey,
        app: "mp-buyer",
        openid: buyer.openid,
        nowUtcMs: m.now,
      },
      "buyer.requestRefund",
      {
        orderId: target.orderId,
        reason: "conformance_cancel",
      },
    );
    await verifyReadyStockConformance(m, r);
  }
  toString(): string {
    return `BuyerRequestRefund(slot=${this.orderSlot})`;
  }
}

test("Suite 2: Ready-stock buyer.createOrder x gateway ok/failed/circuit_open x expiration watchdog preserves zero leaked reservations and ledger balance", async () => {
  const commandArbs = [
    fc.constantFrom<GatewayMode>("ok", "failed", "circuit_open").map((mode) => new CmdSetGatewayMode(mode)),
    fc.record({
      buyerIdx: fc.constantFrom<0 | 1>(0, 1),
      qty: fc.constantFrom<1 | 2>(1, 2),
      reuse: fc.boolean(),
    }).map(({ buyerIdx, qty, reuse }) => new CmdBuyerCreateOrder(buyerIdx, qty, reuse)),
    fc.constantFrom(6, 16, 25).map((mins) => new CmdWatchdogSweep(mins)),
    fc.integer({ min: 0, max: 10 }).map((slot) => new CmdWxPayWebhook(slot)),
    fc.integer({ min: 0, max: 10 }).map((slot) => new CmdBuyerRequestRefund(slot)),
  ];

  await fc.assert(
    fc.asyncProperty(fc.commands(commandArbs, { maxCommands: 20 }), async (cmds) => {
      const h = createHarness({ now: T0 });
      const { readyStockProductId } = await seedCatalog(h.db, { now: T0, products: true });
      const b1 = await seedBuyerWithAddr(h, "oid_rs_b1", "13900010001", T0);
      const b2 = await seedBuyerWithAddr(h, "oid_rs_b2", "13900010002", T0);

      await putMany(h.db, [
        [COLLECTIONS.USERS, mkWeaver("usr_rs_w1", { pool: "mp" })],
        [COLLECTIONS.USERS, mkWeaver("usr_rs_w2", { pool: "mp" })],
        [COLLECTIONS.WEAVER_STOCK, mkStock("usr_rs_w1", "TZ-SASA-01", {
          availableQty: 3,
          reservedQty: 0,
          reservations: [],
          items: [
            { sourceType: "cancelled_order", createdAt: T0 },
            { sourceType: "cancelled_order", createdAt: T0 + 1 },
            { sourceType: "cancelled_order", createdAt: T0 + 2 },
          ],
          oldestCreatedAt: T0,
        })],
        [COLLECTIONS.WEAVER_STOCK, mkStock("usr_rs_w2", "TZ-SASA-01", {
          availableQty: 2,
          reservedQty: 0,
          reservations: [],
          items: [
            { sourceType: "cancelled_order", createdAt: T0 + 10 },
            { sourceType: "cancelled_order", createdAt: T0 + 11 },
          ],
          oldestCreatedAt: T0 + 10,
        })],
      ]);

      let gatewayMode: GatewayMode = "ok";
      const origPrepay = h.ports.payment.createJsapiPrepay.bind(h.ports.payment);
      h.ports.payment.createJsapiPrepay = async (req) => {
        if (gatewayMode === "failed") {
          throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "NOT_ENOUGH", { httpStatus: 403, wxCode: "NOT_ENOUGH" });
        }
        if (gatewayMode === "circuit_open") {
          throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "WxPay circuit breaker open", { state: "open" });
        }
        return origPrepay(req);
      };

      const model: ReadyStockModel = {
        now: T0,
        gatewayMode: "ok",
        seq: 0,
        lastIdemByBuyer: [undefined, undefined],
        orders: [],
        totalInitialUnits: 5,
      };
      const real: ReadyStockReal = {
        h,
        buyers: [
          { openid: "oid_rs_b1", buyerId: b1.buyerId, addrId: b1.addrId },
          { openid: "oid_rs_b2", buyerId: b2.buyerId, addrId: b2.addrId },
        ],
        productId: readyStockProductId,
        getMode: () => gatewayMode,
        setMode: (mode) => { gatewayMode = mode; },
      };

      await verifyReadyStockConformance(model, real);
      await fc.asyncModelRun(() => ({ model, real }), cmds);
    }),
    { seed: FC_SEED + 1, numRuns: NUM_RUNS },
  );
});

// =============================================================================
// Suite 3: 5 Negative Mutant Self-Proofs for assertWorldInvariants
// =============================================================================

test("Suite 3 Mutant 1 (Law 1): rejects ledger vs WeaverAccountDoc drift and duplicate package across active settlement batches", async () => {
  const db = new InMemoryDb({ enforceWorldInvariants: false });
  const entry: LedgerEntryDoc = {
    _id: asLedgerEntryId("led_m1_accrue"),
    eventType: "pkg_accrue",
    bizId: "pkg_m1",
    payeeId: "usr_w_m1",
    subAccountIds: ["usr_w_m1"],
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(2800), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: "usr_w_m1", debitFen: ZERO_FEN, creditFen: asFen(2800) },
    ],
    memo: "mutant 1 accrue",
    createdAt: T0,
  };
  const driftedAccount: WeaverAccountDoc = {
    _id: weaverAccountId("usr_w_m1"),
    userId: asUserId("usr_w_m1"),
    yarnPoolBalanceFen: ZERO_FEN,
    payableBalanceFen: asFen(1500),
    depositFen: ZERO_FEN,
    version: 1,
    updatedAt: T0,
  };
  const batchA: SettlementBatchDoc = {
    _id: asSettlementBatchId("batch_m1_a"),
    batchDate: "2026-11-25",
    payeeCount: 1,
    totalAmountFen: asFen(2800),
    items: [{ weaverId: asUserId("usr_w_m1"), realName: "林芳", bankCard: "****1234", amountFen: asFen(2800), packageIds: [asPackageId("pkg_m1")], status: "paid" }],
    status: "paid",
    createdAt: T0,
  };
  const batchB: SettlementBatchDoc = {
    _id: asSettlementBatchId("batch_m1_b"),
    batchDate: "2026-11-26",
    payeeCount: 1,
    totalAmountFen: asFen(2800),
    items: [{ weaverId: asUserId("usr_w_m1"), realName: "林芳", bankCard: "****1234", amountFen: asFen(2800), packageIds: [asPackageId("pkg_m1")], status: "pending" }],
    status: "exported",
    createdAt: T0 + 1000,
  };
  await putMany(db, [
    [COLLECTIONS.LEDGER_ENTRIES, entry],
    [COLLECTIONS.WEAVER_ACCOUNTS, driftedAccount],
    [COLLECTIONS.SETTLEMENT_BATCHES, batchA],
    [COLLECTIONS.SETTLEMENT_BATCHES, batchB],
  ]);

  const violations = await checkWorldInvariants(db);
  assert.ok(violations.some((v) => v.includes("Law1") && v.includes("usr_w_m1") && v.includes("ledger replay")));
  assert.ok(violations.some((v) => v.includes("Law1") && v.includes("pkg_m1") && v.includes("multiple active settlement batches")));
  await assert.rejects(() => assertWorldInvariants(db), /World invariants violated/);
});

test("Suite 3 Mutant 2 (Law 2): rejects leaked WeaverStockDoc reservation pointing to a closed OrderDoc", async () => {
  const db = new InMemoryDb({ enforceWorldInvariants: false });
  const closedOrder = mkOrder("ord_m2_closed", { status: "closed" });
  const leakedStock = mkStock("usr_w_m2", "TZ-SASA-01", {
    availableQty: 0,
    reservedQty: 1,
    reservations: [{ orderId: asOrderId("ord_m2_closed"), qty: 1, expireAt: T0 + 15 * MINUTE_MS }],
    items: [{ sourceType: "cancelled_order", createdAt: T0 }],
  });
  await putMany(db, [
    [COLLECTIONS.ORDERS, closedOrder],
    [COLLECTIONS.WEAVER_STOCK, leakedStock],
  ]);

  const violations = await checkWorldInvariants(db);
  assert.ok(violations.some((v) => v.includes("Law2") && v.includes("leaked reservation") && v.includes("ord_m2_closed")));
  await assert.rejects(() => assertWorldInvariants(db), /Law2/);
});

test("Suite 3 Mutant 3 (Law 3 / Law 6): blocks overlapping confirmedRefundOrderIds & pendingAftersaleOrderIds on write and in world oracle", async () => {
  const db = new InMemoryDb();
  const badPkg = mkPkg("pkg_m3_overlap", {
    channel: "douyin_online",
    status: "ready_to_ship",
    orderIds: ["ord_m3_1"],
    externalOrderIds: ["6948999000000000003"],
    confirmedRefundOrderIds: ["6948999000000000003"],
    pendingAftersaleOrderIds: ["6948999000000000003"],
  });

  // InMemoryDb write hook blocks this illegal state immediately
  await assert.rejects(() => db.insert(COLLECTIONS.ORDER_PACKAGES, badPkg), /Law6|overlap/);

  // World oracle also catches pre-existing corrupted state read from any external DbAdapter
  const corruptedDb: DbAdapter = {
    get: (col, id) => db.get(col as never, id) as never,
    find: (async (col: string, pred: (doc: never) => boolean) => {
      if (col === COLLECTIONS.ORDER_PACKAGES) return [badPkg].filter((d) => pred(d as never));
      return db.find(col as never, pred as never);
    }) as DbAdapter["find"],
    findWhere: db.findWhere.bind(db),
    insert: db.insert.bind(db),
    put: db.put.bind(db),
    atomicUpdate: db.atomicUpdate.bind(db),
    remove: db.remove.bind(db),
    transaction: db.transaction.bind(db),
  };

  const violations = await checkWorldInvariants(corruptedDb);
  assert.ok(violations.some((v) => v.includes("Law3") && v.includes("Law6") && v.includes("overlap")));
  await assert.rejects(() => assertWorldInvariants(corruptedDb), /Law6/);
});

test("Suite 3 Mutant 4 (Law 4): rejects duplicate live Doudian tracks (AtMostOneLiveBooking) and untracked live tracks (NoSilentLiveBooking)", async () => {
  const db = new InMemoryDb();
  const extId = "6948999000000000004";
  const pkg = mkPkg("pkg_m4", {
    channel: "douyin_online",
    status: "ready_to_ship",
    orderIds: ["ord_m4"],
    externalOrderIds: [extId],
  });
  await putMany(db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_m4", { channel: "douyin_online", externalOrderId: extId })],
    [COLLECTIONS.ORDER_PACKAGES, pkg],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", extId), orderId: "ord_m4", packageId: pkg._id, createdAt: T0 }],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkg._id, { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "DYTRACK01" })],
  ]);

  // 4a: Duplicate live tracks (AtMostOneLiveBooking)
  const dupLive = new Map<string, DoudianTrackState>([
    ["DYTRACK01", "live"],
    ["DYTRACK02", "live"],
  ]);
  const dupViolations = await checkWorldInvariants(db, {
    doudianTracks: dupLive,
    alertedTracks: new Set(["DYTRACK02"]),
  });
  assert.ok(dupViolations.some((v) => v.includes("Law4") && v.includes("AtMostOneLiveBooking")));
  await assert.rejects(() => assertWorldInvariants(db, { doudianTracks: dupLive, alertedTracks: new Set(["DYTRACK02"]) }), /AtMostOneLiveBooking/);

  // 4b: Untracked live track (NoSilentLiveBooking)
  const silentLive = new Map<string, DoudianTrackState>([
    ["DYTRACK01", "cancelled"],
    ["DYTRACK02", "live"],
  ]);
  const silentViolations = await checkWorldInvariants(db, { doudianTracks: silentLive });
  assert.ok(silentViolations.some((v) => v.includes("Law4") && v.includes("NoSilentLiveBooking") && v.includes("DYTRACK02")));
  await assert.rejects(() => assertWorldInvariants(db, { doudianTracks: silentLive }), /NoSilentLiveBooking/);
});

test("Suite 3 Mutant 5 (Law 5): rejects duplicate pending DispatchOfferDocs on the same package", async () => {
  const db = new InMemoryDb({ enforceWorldInvariants: false });
  const pkg = mkPkg("pkg_m5", { status: "offered" });
  const offer1: DispatchOfferDoc = mkOffer("off_m5_1", pkg._id, "usr_w1", { attemptNo: 1, status: "pending" });
  const offer2: DispatchOfferDoc = mkOffer("off_m5_2", pkg._id, "usr_w2", { attemptNo: 2, status: "pending" });
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, pkg],
    [COLLECTIONS.DISPATCH_OFFERS, offer1],
    [COLLECTIONS.DISPATCH_OFFERS, offer2],
  ]);

  const violations = await checkWorldInvariants(db);
  assert.ok(violations.some((v) => v.includes("Law5") && v.includes("pkg_m5") && v.includes("pending dispatch offers")));
  await assert.rejects(() => assertWorldInvariants(db), /Law5/);
});

test("Suite 3 Mutant 6 (Law 3): detects orphan orderPackage references and InMemoryDb rejects orphan writes atomically", async () => {
  const oracleDb = new InMemoryDb({ enforceWorldInvariants: false });
  const orphanPkg = mkPkg("pkg_m6_orphan", { orderIds: ["ord_m6_missing"], status: "confirming" });
  await oracleDb.insert(COLLECTIONS.ORDER_PACKAGES, orphanPkg);
  const violations = await checkWorldInvariants(oracleDb);
  assert.ok(violations.some((v) => v.includes("Law3") && v.includes("pkg_m6_orphan") && v.includes("ord_m6_missing")));
  await assert.rejects(() => assertWorldInvariants(oracleDb), /Law3/);

  const strictDb = new InMemoryDb();
  await assert.rejects(() => strictDb.insert(COLLECTIONS.ORDER_PACKAGES, orphanPkg), /Law3.*ord_m6_missing/);
  assert.equal(await strictDb.get(COLLECTIONS.ORDER_PACKAGES, orphanPkg._id), null);
});
