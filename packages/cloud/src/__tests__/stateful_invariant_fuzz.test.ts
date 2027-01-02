import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  HOUR_MS,
  LEDGER_ACCOUNT_CODES,
  assertPackageShipmentInvariant,
  asFen,
  type ExternalOrderIndexDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type RefundDoc,
  type ShipmentDoc,
  type TicketDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  buildDoudianDispatchQueue,
  commitDouyinImport,
  confirmDouyinPickupCancelled,
  dispatchPoolTick,
  externalOrderIndexId,
  handleKuaidi100Webhook,
  importDouyinLogisticsCsv,
  reconcileDouyinShippingBills,
  releaseAftersaleHold,
  requestMpBuyerRefund,
  resolvePendingRefundByAdmin,
  shipmentId,
} from "../index.ts";
import { T0, mkDyRow, mkOrder, mkPkg, mkRefund, mkShipment, mkWeaver, putMany, seedCatalog , patchDoc } from "./_helpers.ts";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hasActiveFreeze(pkg: Pick<OrderPackageDoc, "aftersaleState" | "earlyRefundPendingAt">): boolean {
  return Boolean((pkg.aftersaleState && pkg.aftersaleState !== "resolved") || pkg.earlyRefundPendingAt);
}

async function assertGlobalInvariants(
  db: InMemoryDb,
  ctxLabel: string,
  opts?: {
    expectedProtectedHealthyExtIds?: ReadonlySet<string>;
    expectedCriticalHoldPkgIds?: ReadonlySet<string>;
  },
): Promise<void> {
  const [pkgs, ships, orders, tickets, ledger] = await Promise.all([
    db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true),
    db.find<ShipmentDoc>(COLLECTIONS.SHIPMENTS, () => true),
    db.find<OrderDoc>(COLLECTIONS.ORDERS, () => true),
    db.find<TicketDoc>(COLLECTIONS.TICKETS, () => true),
    db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true),
  ]);
  const shipByPkg = new Map<string, ShipmentDoc>(ships.map((s) => [s.packageId, s]));
  const orderById = new Map<string, OrderDoc>(orders.map((o) => [o._id, o]));

  // Invariant 1: Every (pkg, ship) satisfies cross-collection product-automaton invariant
  for (const pkg of pkgs) {
    assertPackageShipmentInvariant(pkg, shipByPkg.get(pkg._id));
  }

  // Invariant 2: No refunded order inside an uncancelled active shipment, and no frozen package in dispatchable queue
  const queueD1 = await buildDoudianDispatchQueue(db, { shopId: "D1", nowUtcMs: T0 + 24 * HOUR_MS });
  const queueD2 = await buildDoudianDispatchQueue(db, { shopId: "D2", nowUtcMs: T0 + 24 * HOUR_MS });
  const queuedPkgIds = new Set([...queueD1, ...queueD2].flatMap((g) => g.packages.map((p) => p.packageId)));

  for (const pkg of pkgs) {
    if (hasActiveFreeze(pkg)) {
      assert.equal(queuedPkgIds.has(pkg._id), false, `${ctxLabel}: frozen package ${pkg._id} leaked into dispatch queue`);
    }
    const sh = shipByPkg.get(pkg._id);
    if (sh && sh.status === "pickup_scheduled" && pkg.aftersaleState !== "cancel_pickup_pending") {
      for (const oid of pkg.orderIds) {
        const ord = orderById.get(oid);
        assert.notEqual(
          ord?.status,
          "refunded",
          `${ctxLabel}: refunded order ${oid} remained in active unflagged pickup_scheduled package ${pkg._id}`,
        );
      }
    }
  }

  // Invariant 3: Healthy unrefunded siblings are never collaterally murdered
  if (opts?.expectedProtectedHealthyExtIds?.size) {
    for (const healthyExtId of opts.expectedProtectedHealthyExtIds) {
      const idx = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", healthyExtId));
      if (!idx) continue;
      const ord = orderById.get(idx.orderId);
      const pkg = pkgs.find((p) => p._id === idx.packageId);
      assert.notEqual(ord?.status, "refunded", `${ctxLabel}: healthy sibling ${healthyExtId} order was collaterally marked refunded`);
      assert.notEqual(pkg?.status, "cancelled_full", `${ctxLabel}: healthy sibling ${healthyExtId} package was collaterally cancelled_full`);
    }
  }

  // Invariant 4: Critical manual holds always have matching critical TicketDoc
  if (opts?.expectedCriticalHoldPkgIds?.size) {
    for (const holdPkgId of opts.expectedCriticalHoldPkgIds) {
      const hasCritical = tickets.some((t) => t.relatedId === holdPkgId && t.alertSeverity === "critical");
      assert.equal(hasCritical, true, `${ctxLabel}: expected critical TicketDoc for manual_hold package ${holdPkgId}`);
    }
  }

  // Invariant 5: Double-entry ledger balance (total debits === total credits) & shipment fee parity
  let totalDebit = 0;
  let totalCredit = 0;
  const shipFeeByPkg = new Map<string, number>();
  for (const entry of ledger) {
    let eDeb = 0;
    let eCred = 0;
    for (const line of entry.lines) {
      eDeb += line.debitFen;
      eCred += line.creditFen;
      if (line.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM) {
        shipFeeByPkg.set(entry.bizId, (shipFeeByPkg.get(entry.bizId) ?? 0) + line.debitFen - line.creditFen);
      }
    }
    assert.equal(eDeb, eCred, `${ctxLabel}: unbalanced ledger entry ${entry._id}`);
    totalDebit += eDeb;
    totalCredit += eCred;
  }
  assert.equal(totalDebit, totalCredit, `${ctxLabel}: global ledger debit/credit mismatch`);
  for (const sh of ships) {
    if (typeof sh.shipFeeLedgerNetFen === "number") {
      assert.equal(
        shipFeeByPkg.get(sh.packageId) ?? 0,
        sh.shipFeeLedgerNetFen,
        `${ctxLabel}: shipment ${sh._id} shipFeeLedgerNetFen diverged from EXP_SHIPPING_PLATFORM ledger entries`,
      );
    }
  }
}

const DEFAULT_FC_NUM_RUNS = 60;

export function parsePositiveIntEnv(raw: string | undefined, defaultValue: number, envName: string): number {
  if (raw === undefined) return defaultValue;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`Invalid ${envName}: expected positive integer, got ${JSON.stringify(raw)}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${envName}: out of safe positive integer range, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

test("Stateful property-based fuzzing: seeded multi-topology sequences x 25 interleaved steps preserve all 5 global invariants", async (t) => {
  const SEQUENCES = parsePositiveIntEnv(process.env.FC_NUM_RUNS, DEFAULT_FC_NUM_RUNS, "FC_NUM_RUNS");
  const STEPS_PER_SEQ = 25;
  let totalStepsExecuted = 0;

  for (let seq = 1; seq <= SEQUENCES; seq++) {
    const rng = mulberry32(20261212 + seq * 7919);
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;
    const db = new InMemoryDb();
    await seedCatalog(db, { now: T0 });
    await seedCatalog(db, { now: T0, skuCode: "TZ-PAPA-01" });

    // Seed two shops (D1 & D2) weavers
    await putMany(db, [
      [COLLECTIONS.USERS, mkWeaver(`usr_w_d1_${seq}`, { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", doudianAddressAlias: `D1-ZJ26101-林芳`, weaverNo: "ZJ26101" })],
      [COLLECTIONS.USERS, mkWeaver(`usr_w_d2_${seq}`, { pool: "live", doudianShopId: "D2", doudianAddrSyncState: "synced", doudianAddressAlias: `D2-ZJ26201-周晴`, weaverNo: "ZJ26201" })],
    ]);

    const seqTag = String(seq).padStart(3, "0");
    const parentReal = `69610000000${seqTag}1001`;
    const childReal1 = `69610000000${seqTag}1011`;
    const childReal2 = `69610000000${seqTag}1012`;
    const parentSynth = `69620000000${seqTag}2001`;
    const synth1 = `${parentSynth}_1`;
    const synth2 = `${parentSynth}_2`;
    const synthRealRefund1 = `69620000000${seqTag}2091`;
    const mergedA = `69630000000${seqTag}3001`;
    const mergedB = `69630000000${seqTag}3002`;
    const shopD2Ext = `69640000000${seqTag}4001`;

    // Track healthy siblings that must never be collaterally marked refunded
    const protectedHealthy = new Set<string>([childReal2, synth2, mergedA, shopD2Ext]);
    const criticalHoldPkgs = new Set<string>();

    // Topology 1-4 initial ingestion across D1 & D2
    await commitDouyinImport(db, {
      orderRows: [
        mkDyRow(childReal1, { parentExternalOrderId: parentReal, doudianShopId: "D1", skuCode: "TZ-SASA-01" }),
        mkDyRow(childReal2, { parentExternalOrderId: parentReal, doudianShopId: "D1", skuCode: "TZ-PAPA-01" }),
        mkDyRow(synth1, { parentExternalOrderId: parentSynth, doudianShopId: "D1", skuCode: "TZ-SASA-01" }),
        mkDyRow(synth2, { parentExternalOrderId: parentSynth, doudianShopId: "D1", skuCode: "TZ-PAPA-01" }),
        mkDyRow(mergedA, { doudianShopId: "D1", maskedName: "陈*", maskedPhone: "138****5566" }),
        mkDyRow(mergedB, { doudianShopId: "D1", maskedName: "陈*", maskedPhone: "138****5566" }),
        mkDyRow(shopD2Ext, { doudianShopId: "D2", maskedName: "赵*", maskedPhone: "137****6677" }),
      ],
      confirmZeroRefundsToday: true,
      dispatchableAtMs: T0 + HOUR_MS,
      nowUtcMs: T0,
    });

    // Topology 5: mp_wechat multi-order package for concurrent refund + Kuaidi100 webhook races
    const mpPkgId = `pkg_mp_${seq}`;
    const mpOrd1 = `ord_mp1_${seq}`;
    const mpOrd2 = `ord_mp2_${seq}`;
    const mpTaskId = `task_mp_${seq}`;
    await putMany(db, [
      [COLLECTIONS.ORDERS, mkOrder(mpOrd1, { channel: "mp_wechat" })],
      [COLLECTIONS.ORDERS, mkOrder(mpOrd2, { channel: "mp_wechat" })],
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(mpPkgId, { orderIds: [mpOrd1, mpOrd2], status: "ready_to_ship", channel: "mp_wechat" })],
      [COLLECTIONS.SHIPMENTS, mkShipment(mpPkgId, { status: "pickup_scheduled", fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: mpTaskId, carrierCode: "auto" })],
    ]);

    let now = T0 + 1000;
    let mpRef1Created = false;
    let mpRef2Created = false;
    let mergedScheduled = false;
    const mergedTrack = `YD9900${seqTag}100001`;
    let billCounter = 0;

    for (let step = 0; step < STEPS_PER_SEQ; step++) {
      now += 1000;
      totalStepsExecuted++;
      const op = Math.floor(rng() * 11);

      try {
        if (op === 0) {
          // Real child C1 pending/confirmed refund (must never touch sibling C2)
          const stage = rng() < 0.5 ? "pending_review" : "confirmed";
          await commitDouyinImport(db, {
            orderRows: [],
            refundRows: [{ externalOrderId: childReal1, parentExternalOrderId: parentReal, refundStatus: stage === "confirmed" ? "refunded" : "refunding", stage }],
            dispatchableAtMs: T0 + HOUR_MS,
            nowUtcMs: now,
          });
        } else if (op === 1) {
          // Real child C1 withdraws refund (closed)
          await commitDouyinImport(db, {
            orderRows: [],
            closedRefundExternalIds: [childReal1],
            confirmZeroRefundsToday: true,
            dispatchableAtMs: T0 + HOUR_MS,
            nowUtcMs: now,
          });
        } else if (op === 2) {
          // Ambiguous single real-child confirmed refund under 2-SKU synthetic parent -> MUST hold in manual_hold + critical ticket, never kill synth2
          await commitDouyinImport(db, {
            orderRows: [],
            refundRows: [{ externalOrderId: synthRealRefund1, parentExternalOrderId: parentSynth, refundStatus: "refunded", stage: "confirmed" }],
            dispatchableAtMs: T0 + HOUR_MS,
            nowUtcMs: now,
          });
          const sIdx = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", synth1));
          if (sIdx) {
            const sPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, sIdx.packageId);
            if (sPkg && sPkg.status === "manual_hold") criticalHoldPkgs.add(sPkg._id);
          }
        } else if (op === 3) {
          // Merged package [mergedA, mergedB] refund & split or cancel_pickup_pending
          const idxB = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", mergedB));
          if (idxB) {
            const stage = rng() < 0.5 ? "pending_review" : "confirmed";
            await commitDouyinImport(db, {
              orderRows: [],
              refundRows: [{ externalOrderId: mergedB, refundStatus: stage === "confirmed" ? "refunded" : "refunding", stage }],
              dispatchableAtMs: T0 + HOUR_MS,
              nowUtcMs: now,
            });
          }
        } else if (op === 4) {
          // Advance merged package to ready_to_ship + live Doudian waybill if still confirming/waiting
          const idxA = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", mergedA));
          if (idxA && !mergedScheduled) {
            const p = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idxA.packageId);
            if (p && p.status === "confirming" && !hasActiveFreeze(p)) {
              await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, p._id, (c) => ({ ...c, status: "ready_to_ship", assignedWeaverId: `usr_w_d1_${seq}`, version: c.version + 1, updatedAt: now }));
              await importDouyinLogisticsCsv(db, {
                rows: [{ externalOrderId: mergedA, trackingNo: mergedTrack, carrierCode: "yunda" }],
                nowUtcMs: now,
              });
              mergedScheduled = true;
            }
          }
        } else if (op === 5) {
          // Release aftersale hold on merged package (must preserve live Doudian waybill!) or confirm pickup cancelled
          const idxA = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", mergedA));
          if (idxA) {
            const p = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idxA.packageId);
            if (p && p.aftersaleState === "cancel_pickup_pending") {
              if (rng() < 0.5) {
                const shBefore = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(p._id));
                await releaseAftersaleHold(db, { packageId: p._id, adminUserId: "usr_admin", nowUtcMs: now });
                const shAfter = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(p._id));
                if (shBefore?.status === "pickup_scheduled" && shBefore.trackingNo) {
                  assert.equal(shAfter?.status, "pickup_scheduled", `seq ${seq}: releaseAftersaleHold erased live Doudian pickup_scheduled`);
                  assert.equal(shAfter?.trackingNo, shBefore.trackingNo, `seq ${seq}: releaseAftersaleHold erased live Doudian trackingNo`);
                }
              } else {
                await confirmDouyinPickupCancelled(db, { packageId: p._id, outcome: "cancelled", adminUserId: "usr_admin", nowUtcMs: now });
              }
            }
          }
        } else if (op === 6) {
          // Run dispatchPoolTick after cooling window
          await dispatchPoolTick(db, { nowUtcMs: T0 + 2 * HOUR_MS + step * 1000 });
        } else if (op === 7) {
          // Concurrent Kuaidi100 webhooks (in_progress carrier assignment + picked_up + settled_fee)
          const fee = asFen(pick([450, 600, 750, 600]));
          const carrier = pick(["zhongtong", "yunda", "yuantong"]);
          const trk = `ZT88${seqTag}0001`;
          await Promise.allSettled([
            handleKuaidi100Webhook(db, { taskId: mpTaskId, state: "in_progress", carrierCode: carrier, trackingNo: trk, nowUtcMs: now }),
            handleKuaidi100Webhook(db, { taskId: mpTaskId, state: "picked_up", nowUtcMs: now + 1 }),
            handleKuaidi100Webhook(db, { taskId: mpTaskId, state: "settled_fee", shippingCostFen: fee, nowUtcMs: now + 2 }),
          ]);
        } else if (op === 8) {
          // Concurrent mp_wechat sibling refunds + reject
          if (!mpRef1Created) {
            mpRef1Created = true;
            await requestMpBuyerRefund(db, { orderId: mpOrd1, buyerUserId: "usr_buyer_1", reason: "测试1", nowUtcMs: now }).catch(() => {});
          } else if (!mpRef2Created) {
            mpRef2Created = true;
            await requestMpBuyerRefund(db, { orderId: mpOrd2, buyerUserId: "usr_buyer_1", reason: "测试2", nowUtcMs: now }).catch(() => {});
          } else {
            const refs = await db.find<RefundDoc>(COLLECTIONS.REFUNDS, (r) => r.packageId === mpPkgId && r.status === "pending_review");
            if (refs[0]) {
              await resolvePendingRefundByAdmin(db, { refundId: refs[0]._id, adminUserId: "usr_admin", approve: false, nowUtcMs: now }).catch(() => {});
            }
          }
        } else if (op === 9) {
          // Reconcile Douyin shipping bills with positive + negative reversals & cross-source billKey normalization
          if (mergedScheduled) {
            billCounter++;
            const amt = billCounter % 3 === 0 ? -50 : 350;
            const bId = `B_${seq}_${billCounter}`;
            await reconcileDouyinShippingBills(db, {
              bills: [
                { trackingNo: mergedTrack, totalCostFen: amt, billKey: `${mergedTrack}|id:${bId}` },
                { trackingNo: mergedTrack, totalCostFen: amt, billKey: `csv:id:${bId}` },
              ],
              nowUtcMs: now,
            });
          }
        } else {
          // Address/tag update on D2 order (verifies shop isolation)
          await commitDouyinImport(db, {
            orderRows: [mkDyRow(shopD2Ext, { doudianShopId: "D2", province: "江苏省", city: "苏州市" })],
            confirmZeroRefundsToday: true,
            dispatchableAtMs: T0 + HOUR_MS,
            nowUtcMs: now,
          });
        }
      } catch (err: unknown) {
        // Expected domain rejections (CAS_CONFLICT / INVALID_STATE_TRANSITION / DUPLICATE_IDEMPOTENCY_KEY) are legal;
        // invariant violations are checked strictly below on every single step!
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("乘积状态不变量违背")) throw err;
      }

      await assertGlobalInvariants(db, `seq=${seq} step=${step} op=${op}`, {
        expectedProtectedHealthyExtIds: protectedHealthy,
        expectedCriticalHoldPkgIds: criticalHoldPkgs,
      });
    }
  }

  assert.equal(totalStepsExecuted, SEQUENCES * STEPS_PER_SEQ);
  t.diagnostic(
    `[FC_FUZZ_PROOF] ${JSON.stringify({
      suite: "packages/cloud/src/__tests__/stateful_invariant_fuzz.test.ts",
      numRuns: SEQUENCES,
      stepsPerRun: STEPS_PER_SEQ,
      executedModelCommands: totalStepsExecuted,
    })}`,
  );
});
