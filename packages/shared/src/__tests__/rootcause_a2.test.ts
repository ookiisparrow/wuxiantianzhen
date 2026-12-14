import test from "node:test";
import assert from "node:assert/strict";
import * as shared from "../index.ts";
import { COLLECTIONS, ORDER_PACKAGE_STATUS_SPEC, type PackageAftersaleState } from "../index.ts";

const ALL_PACKAGE_AFTERSALE_STATES: readonly PackageAftersaleState[] = [
  "pending_review",
  "cancel_pickup_pending",
  "in_transit_intercept",
  "signed_return_pending",
  "resolved",
];

test("A2-registry: every non-terminal ORDER_PACKAGE_STATUS_SPEC status and open aftersaleState has a STATE_WATCH_RULES entry", () => {
  const rules = (shared as Record<string, unknown>).STATE_WATCH_RULES as Record<string, Record<string, unknown>> | undefined;
  const keyFn = (shared as Record<string, unknown>).stateWatchKey as
    | ((col: string, state: string, field?: "status" | "aftersaleState") => string)
    | undefined;
  assert.ok(rules && typeof rules === "object", "STATE_WATCH_RULES must be exported from @wxtz/shared");
  if (typeof keyFn !== "function") assert.fail("stateWatchKey must be exported from @wxtz/shared");

  const validOwners = new Set(["system", "weaver", "reviewer", "admin"]);
  const validSeverities = new Set(["warn", "critical"]);

  const assertValidRule = (key: string) => {
    const rule = rules[key];
    assert.ok(rule, `Missing STATE_WATCH_RULES entry for ${key}`);
    assert.ok(validOwners.has(String(rule.ownerRole)), `${key}: invalid ownerRole ${String(rule.ownerRole)}`);
    assert.ok(validSeverities.has(String(rule.alertSeverity)), `${key}: invalid alertSeverity ${String(rule.alertSeverity)}`);
    assert.ok(typeof rule.ticketKind === "string" && rule.ticketKind.length > 0, `${key}: missing ticketKind`);
    const hasSlaMs = typeof rule.slaMs === "number" && Number.isFinite(rule.slaMs) && rule.slaMs > 0;
    const hasAwakeHours = typeof rule.awakeSlaHours === "number" && Number.isFinite(rule.awakeSlaHours) && rule.awakeSlaHours > 0;
    assert.ok(hasSlaMs !== hasAwakeHours, `${key}: must specify exactly one positive slaMs or awakeSlaHours`);
  };

  for (const [status, nexts] of Object.entries(ORDER_PACKAGE_STATUS_SPEC)) {
    if (nexts.length === 0) continue;
    assertValidRule(keyFn(COLLECTIONS.ORDER_PACKAGES, status, "status"));
  }

  for (const afState of ALL_PACKAGE_AFTERSALE_STATES) {
    if (afState === "resolved") continue;
    assertValidRule(keyFn(COLLECTIONS.ORDER_PACKAGES, afState, "aftersaleState"));
  }

  for (const extraKey of [
    keyFn(COLLECTIONS.SHIPMENTS, "pickup_scheduled", "status"),
    keyFn(COLLECTIONS.SETTLEMENT_BATCHES, "exported", "status"),
    keyFn(COLLECTIONS.SETTLEMENT_BATCHES, "confirming", "status"),
    keyFn(COLLECTIONS.PHOTO_REVIEWS, "pending", "status"),
    keyFn(COLLECTIONS.PHOTO_REVIEWS, "needs_admin", "status"),
  ]) {
    assertValidRule(extraKey);
  }
});

test("A2-sets: ACTIVE_PRE_SHIP, NEAR_DUE_WATCHED (incl. manual_hold), and UNSETTLED are exported from @wxtz/shared", () => {
  const mod = shared as Record<string, unknown>;
  const activePreShip = mod.ACTIVE_PRE_SHIP as readonly string[] | undefined;
  const nearDueWatched = mod.NEAR_DUE_WATCHED as readonly string[] | undefined;
  const unsettled = mod.UNSETTLED as readonly string[] | undefined;

  assert.deepEqual(activePreShip, [
    "confirming",
    "waiting_dispatch",
    "offered",
    "making",
    "photo_review",
    "awaiting_seal",
    "ready_to_ship",
  ]);
  assert.ok(Array.isArray(nearDueWatched));
  assert.ok(nearDueWatched.includes("manual_hold"), "NEAR_DUE_WATCHED must include manual_hold");
  for (const s of activePreShip!) {
    assert.ok(nearDueWatched.includes(s), `NEAR_DUE_WATCHED must include ${s}`);
  }
  assert.deepEqual(unsettled, [
    "offered",
    "making",
    "photo_review",
    "awaiting_seal",
    "ready_to_ship",
    "shipped",
    "signed",
    "settled_ready",
    "lost_compensated",
    "manual_hold",
  ]);
});
