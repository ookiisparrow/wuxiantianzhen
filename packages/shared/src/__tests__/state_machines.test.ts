import test from "node:test";
import assert from "node:assert/strict";
import {
  BAG_STICKER_STATUS_SPEC,
  DISPATCH_OFFER_STATUS_SPEC,
  ORDER_PACKAGE_STATUS_SPEC,
  PHOTO_REVIEW_STATUS_SPEC,
  RECRUIT_FUNNEL_SPEC,
  REFUND_STATUS_SPEC,
  SHIPMENT_STATUS_SPEC,
  TICKET_STATUS_SPEC,
  YARN_CLAIM_STATUS_SPEC,
  canTransition,
  type StateSpec,
} from "../index.ts";

interface MachineAuditCase<S extends string> {
  name: string;
  spec: StateSpec<S>;
  terminals: readonly S[];
  expectedEdges: Readonly<Record<S, readonly S[]>>;
}

const ALL_MACHINES = [
  {
    name: "ORDER_PACKAGE_STATUS_SPEC",
    spec: ORDER_PACKAGE_STATUS_SPEC,
    terminals: ["settled", "cancelled_full", "cancelled_made", "returned", "quality_refunded"],
    expectedEdges: {
      confirming: ["waiting_dispatch", "cancelled_full"],
      waiting_dispatch: ["offered", "cancelled_full", "manual_hold"],
      offered: ["making", "awaiting_seal", "waiting_dispatch", "cancelled_full"],
      making: ["photo_review", "ready_to_ship", "waiting_dispatch", "cancelled_made", "manual_hold"],
      photo_review: ["awaiting_seal", "making", "cancelled_made"],
      awaiting_seal: ["ready_to_ship", "manual_hold", "cancelled_made"],
      ready_to_ship: ["shipped", "manual_hold", "cancelled_made"],
      shipped: ["signed", "lost_compensated"],
      signed: ["settled_ready", "returned", "quality_refunded"],
      settled_ready: ["settled"],
      lost_compensated: ["settled"],
      manual_hold: ["waiting_dispatch", "making", "awaiting_seal", "ready_to_ship", "cancelled_full", "cancelled_made"],
      settled: [],
      cancelled_full: [],
      cancelled_made: [],
      returned: [],
      quality_refunded: [],
    },
  },
  {
    name: "RECRUIT_FUNNEL_SPEC",
    spec: RECRUIT_FUNNEL_SPEC,
    terminals: ["approved"],
    expectedEdges: {
      apply_entry: ["apply_entry", "trial_make", "rejected"],
      trial_make: ["trial_make", "sample_inspect", "rejected"],
      sample_inspect: ["sample_inspect", "wait_capacity", "pending_contract", "rejected"],
      wait_capacity: ["pending_contract", "rejected"],
      pending_contract: ["approved", "rejected"],
      approved: [],
      rejected: ["apply_entry"],
    },
  },
  {
    name: "PHOTO_REVIEW_STATUS_SPEC",
    spec: PHOTO_REVIEW_STATUS_SPEC,
    terminals: ["approved", "rejected", "archived_skip"],
    expectedEdges: {
      pending: ["needs_admin", "approved", "rejected"],
      needs_admin: ["approved", "rejected"],
      approved: [],
      rejected: [],
      archived_skip: [],
    },
  },
  {
    name: "YARN_CLAIM_STATUS_SPEC",
    spec: YARN_CLAIM_STATUS_SPEC,
    terminals: ["received", "cancelled"],
    expectedEdges: {
      reserved: ["confirmed", "cancelled"],
      confirmed: ["dispatched", "cancelled"],
      dispatched: ["received"],
      received: [],
      cancelled: [],
    },
  },
  {
    name: "REFUND_STATUS_SPEC",
    spec: REFUND_STATUS_SPEC,
    terminals: ["succeeded", "rejected"],
    expectedEdges: {
      pending_review: ["refunding", "rejected"],
      refunding: ["succeeded", "failed"],
      failed: ["refunding"],
      succeeded: [],
      rejected: [],
    },
  },
  {
    name: "DISPATCH_OFFER_STATUS_SPEC",
    spec: DISPATCH_OFFER_STATUS_SPEC,
    terminals: ["accepted", "rejected", "timeout", "cancelled"],
    expectedEdges: {
      pending: ["accepted", "rejected", "timeout", "cancelled"],
      accepted: [],
      rejected: [],
      timeout: [],
      cancelled: [],
    },
  },
  {
    name: "BAG_STICKER_STATUS_SPEC",
    spec: BAG_STICKER_STATUS_SPEC,
    terminals: ["void"],
    expectedEdges: {
      unused: ["bound", "void"],
      bound: ["void"],
      void: [],
    },
  },
  {
    name: "SHIPMENT_STATUS_SPEC",
    spec: SHIPMENT_STATUS_SPEC,
    terminals: ["signed", "lost_or_damaged", "cancelled"],
    expectedEdges: {
      awaiting_seal: ["ready_to_ship", "in_transit", "cancelled"],
      ready_to_ship: ["pickup_scheduled", "in_transit", "cancelled"],
      pickup_scheduled: ["in_transit", "ready_to_ship", "cancelled"],
      in_transit: ["signed", "lost_or_damaged"],
      signed: [],
      lost_or_damaged: [],
      cancelled: [],
    },
  },
  {
    name: "TICKET_STATUS_SPEC",
    spec: TICKET_STATUS_SPEC,
    terminals: ["resolved"],
    expectedEdges: {
      open: ["processing", "resolved"],
      processing: ["resolved"],
      resolved: [],
    },
  },
] as const satisfies readonly MachineAuditCase<any>[];

test("All 9 state machines exhaustively allow declared edges, reject every undeclared edge, and keep terminal states absorbing", () => {
  assert.equal(ALL_MACHINES.length, 9);

  for (const machine of ALL_MACHINES) {
    const spec = machine.spec as StateSpec<string>;
    const expected = machine.expectedEdges as Record<string, readonly string[]>;
    const states = Object.keys(spec);
    const expectedStates = Object.keys(expected);

    assert.deepEqual(
      [...states].sort(),
      [...expectedStates].sort(),
      `${machine.name}: state set drifted from authoritative contract`,
    );

    const terminalSet = new Set<string>(machine.terminals);

    for (const from of states) {
      const allowed = spec[from]!;
      const expectedAllowed = expected[from]!;

      // No duplicate targets and every target must exist in the machine's state set
      assert.equal(
        new Set(allowed).size,
        allowed.length,
        `${machine.name}.${from}: duplicate outgoing edge`,
      );
      for (const to of allowed) {
        assert.ok(
          states.includes(to),
          `${machine.name}.${from} -> ${to}: target state is not defined in spec`,
        );
      }

      // Exact outgoing edge set match
      assert.deepEqual(
        [...allowed].sort(),
        [...expectedAllowed].sort(),
        `${machine.name}.${from}: outgoing edge list changed unexpectedly`,
      );

      // Terminal vs non-terminal check
      if (terminalSet.has(from)) {
        assert.equal(allowed.length, 0, `${machine.name}.${from}: terminal state must have 0 outgoing edges`);
      } else {
        assert.ok(allowed.length > 0, `${machine.name}.${from}: non-terminal state has no outgoing edges`);
      }

      // Exhaustive N x N transition matrix check
      const allowedSet = new Set(allowed);
      for (const to of states) {
        assert.equal(
          canTransition(spec, from, to),
          allowedSet.has(to),
          `${machine.name}: canTransition(${from} -> ${to}) mismatch`,
        );
      }
    }
  }
});

test("State machines reject critical illegal shortcuts across money, fulfillment, and onboarding", () => {
  // Money & fulfillment shortcuts forbidden
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "confirming", "settled"), false);
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "making", "settled_ready"), false);
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "shipped", "settled"), false);
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "signed", "settled"), false);
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "settled", "returned"), false);
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "settled_ready", "returned"), false);
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "returned", "waiting_dispatch"), false);

  // Onboarding cannot bypass contract signing or wait_capacity gate
  assert.equal(canTransition(RECRUIT_FUNNEL_SPEC, "apply_entry", "approved"), false);
  assert.equal(canTransition(RECRUIT_FUNNEL_SPEC, "trial_make", "approved"), false);
  assert.equal(canTransition(RECRUIT_FUNNEL_SPEC, "sample_inspect", "approved"), false);
  assert.equal(canTransition(RECRUIT_FUNNEL_SPEC, "wait_capacity", "approved"), false);

  // Refund & shipment terminal locks
  assert.equal(canTransition(REFUND_STATUS_SPEC, "succeeded", "refunding"), false);
  assert.equal(canTransition(REFUND_STATUS_SPEC, "rejected", "refunding"), false);
  assert.equal(canTransition(REFUND_STATUS_SPEC, "pending_review", "succeeded"), false);
  assert.equal(canTransition(SHIPMENT_STATUS_SPEC, "cancelled", "in_transit"), false);
  assert.equal(canTransition(SHIPMENT_STATUS_SPEC, "cancelled", "signed"), false);
  assert.equal(canTransition(SHIPMENT_STATUS_SPEC, "signed", "lost_or_damaged"), false);
});
