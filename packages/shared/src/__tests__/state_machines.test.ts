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

const ALL_MACHINES = [
  { name: "ORDER_PACKAGE_STATUS_SPEC", spec: ORDER_PACKAGE_STATUS_SPEC, terminals: ["settled", "cancelled_full", "cancelled_made", "returned", "quality_refunded"] },
  { name: "RECRUIT_FUNNEL_SPEC", spec: RECRUIT_FUNNEL_SPEC, terminals: ["approved"] },
  { name: "PHOTO_REVIEW_STATUS_SPEC", spec: PHOTO_REVIEW_STATUS_SPEC, terminals: ["approved", "rejected", "archived_skip"] },
  { name: "YARN_CLAIM_STATUS_SPEC", spec: YARN_CLAIM_STATUS_SPEC, terminals: ["received", "cancelled"] },
  { name: "REFUND_STATUS_SPEC", spec: REFUND_STATUS_SPEC, terminals: ["succeeded", "rejected"] },
  { name: "DISPATCH_OFFER_STATUS_SPEC", spec: DISPATCH_OFFER_STATUS_SPEC, terminals: ["accepted", "rejected", "timeout", "cancelled"] },
  { name: "BAG_STICKER_STATUS_SPEC", spec: BAG_STICKER_STATUS_SPEC, terminals: ["void"] },
  { name: "SHIPMENT_STATUS_SPEC", spec: SHIPMENT_STATUS_SPEC, terminals: ["signed", "lost_or_damaged", "cancelled"] },
  { name: "TICKET_STATUS_SPEC", spec: TICKET_STATUS_SPEC, terminals: ["resolved"] },
] as const;

test("All 9 state machines satisfy graph invariants, terminal absorption, and full S x S canTransition parity", () => {
  assert.equal(ALL_MACHINES.length, 9);

  for (const machine of ALL_MACHINES) {
    const spec = machine.spec as StateSpec<string>;
    const states = Object.keys(spec);
    assert.ok(states.length > 0, `${machine.name}: empty state set`);

    const terminalSet = new Set<string>(machine.terminals);
    for (const term of terminalSet) {
      assert.ok(states.includes(term), `${machine.name}: declared terminal ${term} missing from spec`);
    }

    for (const from of states) {
      const allowed = spec[from]!;
      assert.equal(new Set(allowed).size, allowed.length, `${machine.name}.${from}: duplicate outgoing edge`);
      for (const to of allowed) assert.ok(states.includes(to), `${machine.name}.${from} -> ${to}: unknown target`);

      if (terminalSet.has(from)) assert.equal(allowed.length, 0, `${machine.name}.${from}: terminal must be []`);
      else assert.ok(allowed.length > 0, `${machine.name}.${from}: non-terminal has no outgoing edges`);

      const allowedSet = new Set(allowed);
      for (const to of states) {
        assert.equal(canTransition(spec, from, to), allowedSet.has(to), `${machine.name}: ${from} -> ${to} mismatch`);
      }
    }
  }
});

test("State machines reject critical illegal shortcuts and allow key lifecycle transitions", () => {
  // Money & fulfillment shortcuts forbidden
  for (const [from, to] of [
    ["confirming", "settled"], ["making", "settled_ready"], ["shipped", "settled"], ["signed", "settled"],
    ["settled", "returned"], ["settled_ready", "returned"], ["returned", "waiting_dispatch"],
  ] as const) assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, from, to), false);

  // Onboarding cannot bypass contract signing or wait_capacity gate
  for (const from of ["apply_entry", "trial_make", "sample_inspect", "wait_capacity"] as const) {
    assert.equal(canTransition(RECRUIT_FUNNEL_SPEC, from, "approved"), false);
  }

  // Refund & shipment terminal locks
  for (const [from, to] of [["succeeded", "refunding"], ["rejected", "refunding"], ["pending_review", "succeeded"]] as const) {
    assert.equal(canTransition(REFUND_STATUS_SPEC, from, to), false);
  }
  for (const [from, to] of [["cancelled", "in_transit"], ["cancelled", "signed"], ["signed", "lost_or_damaged"]] as const) {
    assert.equal(canTransition(SHIPMENT_STATUS_SPEC, from, to), false);
  }

  // Key positive lifecycle edges (ready-stock seal, review skip, lost settlement, cooldown re-apply)
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "offered", "awaiting_seal"), true);
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "making", "ready_to_ship"), true);
  assert.equal(canTransition(ORDER_PACKAGE_STATUS_SPEC, "lost_compensated", "settled"), true);
  assert.equal(canTransition(RECRUIT_FUNNEL_SPEC, "rejected", "apply_entry"), true);
});
