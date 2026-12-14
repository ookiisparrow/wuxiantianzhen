import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { computeDoudianPickupSchedule } from "../index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
let mpHooksRegistered = false;

function ensureMpTsHooks(): void {
  if (mpHooksRegistered) return;
  mpHooksRegistered = true;
  registerHooks({
    resolve(spec, ctx, next) {
      const ts = spec.startsWith(".") && !path.extname(spec) && ctx.parentURL
        ? path.resolve(path.dirname(fileURLToPath(ctx.parentURL)), `${spec}.ts`)
        : "";
      return ts && fs.existsSync(ts) ? next(pathToFileURL(ts).href, ctx) : next(spec, ctx);
    },
  });
}

test("L5-08: standard pickup cutoff aligns with 15:30 CST final wave (15:25 CST) across shared shippingSchedule and mp-weaver", async () => {
  const t0829 = Date.parse("2026-12-14T08:29:00+08:00");
  const t0830 = Date.parse("2026-12-14T08:30:00+08:00");
  const t1525 = Date.parse("2026-12-14T15:25:00+08:00");
  const t1526 = Date.parse("2026-12-14T15:26:00+08:00");
  const t1531 = Date.parse("2026-12-14T15:31:00+08:00");
  const t1600 = Date.parse("2026-12-14T16:00:00+08:00");
  const t1645 = Date.parse("2026-12-14T16:45:00+08:00");
  const tomorrow0830 = Date.parse("2026-12-15T08:30:00+08:00");

  const atCutoff = computeDoudianPickupSchedule({ nowUtcMs: t1525, promisedShipDeadlineAt: t1525 + 48 * 3600_000 });
  assert.equal(atCutoff.isDeferredToTomorrow, false);
  assert.equal(atCutoff.dispatchEligibleAt, t1525);
  assert.equal(atCutoff.cutoffMinuteOfDayCst, 15 * 60 + 25);
  assert.match(atCutoff.expectedPickupText, /今天下午 5 点前/);

  for (const ts of [t1526, t1531, t1645]) {
    const deferred = computeDoudianPickupSchedule({ nowUtcMs: ts, promisedShipDeadlineAt: ts + 48 * 3600_000 });
    assert.equal(deferred.isDeferredToTomorrow, true, `Expected normal seal at ${new Date(ts).toISOString()} to defer to tomorrow`);
    assert.equal(deferred.dispatchEligibleAt, tomorrow0830);
    assert.equal(deferred.preferJdUrgentRelay, false);
    assert.equal(deferred.cutoffMinuteOfDayCst, 15 * 60 + 25);
    assert.match(deferred.expectedPickupText, /明天上午/);
  }

  const urgentAfterWave = computeDoudianPickupSchedule({ nowUtcMs: t1600, promisedShipDeadlineAt: t1600 + 10 * 3600_000 });
  assert.equal(urgentAfterWave.isDeferredToTomorrow, false);
  assert.equal(urgentAfterWave.preferJdUrgentRelay, true);
  assert.equal(urgentAfterWave.dispatchEligibleAt, t1600);
  assert.match(urgentAfterWave.expectedPickupText, /京东/);

  ensureMpTsHooks();
  const formatUrl = pathToFileURL(path.join(ROOT, "packages/mp-weaver/utils/format.ts")).href;
  const { computeLocalDouyinPickupEtaText } = (await import(formatUrl)) as {
    computeLocalDouyinPickupEtaText: (nowMs?: number) => string;
  };
  assert.match(computeLocalDouyinPickupEtaText(t0829), /今天上午 9 点后/);
  assert.match(computeLocalDouyinPickupEtaText(t0830), /今天下午 5 点前/);
  assert.match(computeLocalDouyinPickupEtaText(t1525), /今天下午 5 点前/);
  assert.match(computeLocalDouyinPickupEtaText(t1526), /明天上午/);
  assert.match(computeLocalDouyinPickupEtaText(t1531), /明天上午/);
  assert.match(computeLocalDouyinPickupEtaText(t1645), /明天上午/);
});

test("A4 businessClock: pickup business hours, elapsedPickupHoursCst, inclusive dispatch window, and 24/7 urgent relay", async () => {
  const shared = (await import("../index.ts")) as Record<string, unknown>;
  const isWithinPickupHoursCst = shared.isWithinPickupHoursCst as ((nowMs: number) => boolean) | undefined;
  const elapsedPickupHoursCst = shared.elapsedPickupHoursCst as ((fromMs: number, toMs: number) => number) | undefined;
  const isWithinDispatchWindowInclusiveCst = shared.isWithinDispatchWindowInclusiveCst as
    | ((nowUtcMs: number, start?: string, end?: string) => boolean)
    | undefined;
  const isUrgentRelayAllowed = shared.isUrgentRelayAllowed as ((nowMs: number, eligibleAtMs: number) => boolean) | undefined;

  assert.equal(typeof isWithinPickupHoursCst, "function", "businessClock must export isWithinPickupHoursCst");
  assert.equal(typeof elapsedPickupHoursCst, "function", "businessClock must export elapsedPickupHoursCst");
  assert.equal(typeof isWithinDispatchWindowInclusiveCst, "function", "businessClock must export isWithinDispatchWindowInclusiveCst");
  assert.equal(typeof isUrgentRelayAllowed, "function", "businessClock must export isUrgentRelayAllowed");

  assert.equal(isWithinPickupHoursCst!(Date.parse("2026-12-14T08:29:00+08:00")), false);
  assert.equal(isWithinPickupHoursCst!(Date.parse("2026-12-14T08:30:00+08:00")), true);
  assert.equal(isWithinPickupHoursCst!(Date.parse("2026-12-14T17:30:00+08:00")), true);
  assert.equal(isWithinPickupHoursCst!(Date.parse("2026-12-14T17:31:00+08:00")), false);

  assert.equal(
    elapsedPickupHoursCst!(Date.parse("2026-12-14T15:30:00+08:00"), Date.parse("2026-12-14T21:30:00+08:00")),
    2,
  );
  assert.equal(
    elapsedPickupHoursCst!(Date.parse("2026-12-14T15:30:00+08:00"), Date.parse("2026-12-15T09:30:00+08:00")),
    3,
  );
  assert.equal(
    elapsedPickupHoursCst!(Date.parse("2026-12-14T15:30:00+08:00"), Date.parse("2026-12-15T12:30:00+08:00")),
    6,
  );
  assert.equal(
    elapsedPickupHoursCst!(Date.parse("2026-12-14T10:30:00+08:00"), Date.parse("2026-12-14T16:30:00+08:00")),
    6,
  );
  assert.equal(
    elapsedPickupHoursCst!(Date.parse("2026-12-14T19:00:00+08:00"), Date.parse("2026-12-15T14:30:00+08:00")),
    6,
  );
  assert.equal(
    elapsedPickupHoursCst!(Date.parse("2026-12-14T07:00:00+08:00"), Date.parse("2026-12-14T14:30:00+08:00")),
    6,
  );
  assert.equal(
    elapsedPickupHoursCst!(Date.parse("2026-12-14T15:30:00+08:00"), Date.parse("2026-12-16T12:30:00+08:00")),
    15,
  );
  assert.equal(
    elapsedPickupHoursCst!(Date.parse("2026-12-14T15:30:00+08:00"), Date.parse("2026-12-14T15:00:00+08:00")),
    0,
  );

  assert.equal(isWithinDispatchWindowInclusiveCst!(Date.parse("2026-12-14T07:59:00+08:00"), "08:00", "21:00"), false);
  assert.equal(isWithinDispatchWindowInclusiveCst!(Date.parse("2026-12-14T08:00:00+08:00"), "08:00", "21:00"), true);
  assert.equal(isWithinDispatchWindowInclusiveCst!(Date.parse("2026-12-14T21:00:00+08:00"), "08:00", "21:00"), true);
  assert.equal(isWithinDispatchWindowInclusiveCst!(Date.parse("2026-12-14T21:00:59+08:00"), "08:00", "21:00"), true);
  assert.equal(isWithinDispatchWindowInclusiveCst!(Date.parse("2026-12-14T21:01:00+08:00"), "08:00", "21:00"), false);

  const t1810 = Date.parse("2026-12-14T18:10:00+08:00");
  const t2000 = Date.parse("2026-12-14T20:00:00+08:00");
  const t0700 = Date.parse("2026-12-15T07:00:00+08:00");
  const t0730 = Date.parse("2026-12-15T07:30:00+08:00");
  const t0830 = Date.parse("2026-12-15T08:30:00+08:00");
  assert.equal(isUrgentRelayAllowed!(t1810, t1810), true);
  assert.equal(isUrgentRelayAllowed!(t2000, t1810), true);
  assert.equal(isUrgentRelayAllowed!(t0730, t0700), true);
  assert.equal(isUrgentRelayAllowed!(t1810, t0830), false);
  assert.equal(isUrgentRelayAllowed!(t0730, t0830), false);
});
