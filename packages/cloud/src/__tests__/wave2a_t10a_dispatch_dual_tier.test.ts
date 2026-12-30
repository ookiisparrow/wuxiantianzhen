import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { COLLECTIONS, ERROR_CODES, HOUR_MS, type DispatchOfferDoc, type OrderPackageDoc } from "@wxtz/shared";
import { DLQ_INVARIANT_QUARANTINE_SCENE, InMemoryDb, dispatchOfferId, listOpenDeadLetters, respondDispatchOffer, sweepOffersAndStalledPackages, type DbAdapter, type TxDbAdapter } from "../index.ts";
import { T0, mkOffer, mkOrder, mkPkg, mkWeaver, putMany } from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DISPATCH_SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-dispatch-reship.mjs");
const LEXER_SCRIPT_PATH = path.join(ROOT, "scripts/audit/js-lexer.mjs");

type FormalDriftReport = {
  ok: boolean;
  hasDrift: boolean;
  effectiveCoveredFiles: string[];
  sidecarMismatches: string[];
  constantMismatches: string[];
  skillMismatches: string[];
  cfgMismatches: string[];
};

type DispatchReshipModule = Record<string, unknown> & {
  COVERED_FILES: readonly string[];
  collectEffectiveCoveredFiles: (rootDir?: string, rootFiles?: readonly string[]) => string[];
  evaluateFormalDrift: (opts?: {
    rootDir?: string;
    coveredFiles?: readonly string[];
    skipSany?: boolean;
  }) => FormalDriftReport;
};

type JsLexerModule = {
  lexJsTs: (src: string) => { codeNoComments: string };
};

const REQUIRED_TIER1_FILES = [
  "packages/shared/src/shippingSchedule.ts",
  "packages/workstation/src/ego/bookingOutcome.ts",
  "packages/workstation/src/kernel/dispatchReship.kernel.ts",
  "packages/workstation/src/drivers/dispatchWalReconciler.ts",
  "packages/cloud/src/services/douyinCsv/reshipAndReset.ts",
  "packages/cloud/src/services/douyinCsv/logisticsSync.ts",
  "packages/cloud/src/services/douyinCsv/dispatchQueue.ts",
  "packages/cloud/src/services/douyinCsv.ts",
  "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts",
  "formal/dispatch-reship/DispatchReship.tla",
  "formal/dispatch-reship/DispatchReship.cfg",
  "formal/dispatch-reship/mutants/no_cancelled_live_track_alert.cfg",
  "formal/dispatch-reship/mutants/no_pre_gate_wal_reconcile.cfg",
  "formal/dispatch-reship/mutants/no_reship_cancel_before_book.cfg",
  "formal/dispatch-reship/mutants/no_skip_voided_track_on_active.cfg",
  "formal/dispatch-reship/mutants/no_wal_stuck_fail_closed.cfg",
] as const;

async function loadDispatchModule(): Promise<DispatchReshipModule> {
  return (await import(pathToFileURL(DISPATCH_SCRIPT_PATH).href)) as DispatchReshipModule;
}

async function loadLexerModule(): Promise<JsLexerModule> {
  return (await import(pathToFileURL(LEXER_SCRIPT_PATH).href)) as JsLexerModule;
}

function createTempRepoCopy(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t10a-dispatch-boundary-"));
  for (const relDir of [
    "packages/shared/src",
    "packages/workstation/src",
    "packages/cloud/src",
    "formal/dispatch-reship",
    ".agents/skills/verify-dispatch-reship-formal",
  ]) {
    fs.cpSync(path.join(ROOT, relDir), path.join(tmpRoot, relDir), {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}__tests__`) && !src.includes(`${path.sep}__repro__`),
    });
  }
  return tmpRoot;
}

test("T10a.1: check-dispatch-reship.mjs retires SYNC_COMMIT/SYNC_COVERED_SHA256/TIER2_SHELL_GUARDS and tracks <= 16 covered files", async () => {
  const mod = await loadDispatchModule();
  const { lexJsTs } = await loadLexerModule();
  const scriptSrc = fs.readFileSync(DISPATCH_SCRIPT_PATH, "utf8");
  const { codeNoComments } = lexJsTs(scriptSrc);

  assert.equal("SYNC_COMMIT" in mod, false);
  assert.equal("SYNC_COVERED_SHA256" in mod, false);
  assert.equal("TIER2_SHELL_GUARDS" in mod, false);
  assert.equal("UNRELATED_HUB_IMPORTS" in mod, false);
  assert.equal(/\b(?:SYNC_COMMIT|SYNC_COVERED_SHA256|TIER2_SHELL_GUARDS)\b/.test(codeNoComments), false);

  // SANY is enforced unconditionally by check:formal-drift (Gate 7); skip here so check-fix-feedback runs before TLA+ bootstrap (#297).
  const live = mod.evaluateFormalDrift({ rootDir: ROOT, skipSany: true });
  assert.equal(live.ok, true, `Clean ROOT must pass evaluateFormalDrift: ${JSON.stringify(live)}`);

  const covered = mod.collectEffectiveCoveredFiles(ROOT);
  assert.ok(
    covered.length <= 16,
    `Expected <= 16 effective covered files, got ${covered.length}: ${covered.join(", ")}`,
  );
  for (const req of REQUIRED_TIER1_FILES) {
    assert.ok(covered.includes(req), `Missing required covered file: ${req}`);
  }
  for (const dropped of [
    "packages/workstation/src/server.ts",
    "packages/cloud/src/services/buyerMall.ts",
    "packages/workstation/src/ego/riskForensics.ts",
    "packages/cloud/src/runtime/routes/adminDispatch.ts",
  ]) {
    assert.equal(covered.includes(dropped), false, `Unrelated hub ${dropped} must not be in covered files`);
  }
});

test("T10a.2: structural AST boundary blocks unlisted sidecars, bare '.', cross-workspace imports, and constant drift while peripheral edits produce 0 false drift", async () => {
  const mod = await loadDispatchModule();
  const tmpRoot = createTempRepoCopy();
  try {
    const clean = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipSany: true });
    assert.equal(clean.ok, true, `Baseline tmpRoot must pass evaluateFormalDrift: ${JSON.stringify(clean)}`);

    const rogueSidecarAbs = path.join(tmpRoot, "packages/cloud/src/services/douyinCsv/unlistedRogueSidecar.ts");
    const logisticsAbs = path.join(tmpRoot, "packages/cloud/src/services/douyinCsv/logisticsSync.ts");
    const origLogistics = fs.readFileSync(logisticsAbs, "utf8");
    try {
      fs.writeFileSync(rogueSidecarAbs, "export const rogueSidecarMarker = 1;\n", "utf8");
      fs.writeFileSync(
        logisticsAbs,
        `import { rogueSidecarMarker } from "./unlistedRogueSidecar.ts";\nvoid rogueSidecarMarker;\n${origLogistics}`,
        "utf8",
      );
      const afterSidecar = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipSany: true });
      assert.equal(afterSidecar.ok, false);
      assert.ok(afterSidecar.sidecarMismatches.some((m) => m.includes("unlistedRogueSidecar.ts")));
    } finally {
      fs.writeFileSync(logisticsAbs, origLogistics, "utf8");
      fs.rmSync(rogueSidecarAbs, { force: true });
    }

    const kernelAbs = path.join(tmpRoot, "packages/workstation/src/kernel/dispatchReship.kernel.ts");
    const origKernel = fs.readFileSync(kernelAbs, "utf8");
    try {
      fs.writeFileSync(kernelAbs, `import ".";\nimport "@wxtz/cloud";\n${origKernel}`, "utf8");
      const badImports = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipSany: true });
      assert.equal(badImports.ok, false);
      assert.ok(badImports.sidecarMismatches.some((m) => m.includes('bare directory relative import "."')));
      assert.ok(badImports.sidecarMismatches.some((m) => m.includes('cross-workspace package "@wxtz/cloud"')));
    } finally {
      fs.writeFileSync(kernelAbs, origKernel, "utf8");
    }

    const schedAbs = path.join(tmpRoot, "packages/shared/src/shippingSchedule.ts");
    const origSched = fs.readFileSync(schedAbs, "utf8");
    try {
      fs.writeFileSync(schedAbs, origSched.replace("AUTO_RESHIP_MAX_COUNT = 2", "AUTO_RESHIP_MAX_COUNT = 7"), "utf8");
      const badConst = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipSany: true });
      assert.equal(badConst.ok, false);
      assert.ok(badConst.constantMismatches.some((m) => m.includes("AUTO_RESHIP_MAX_COUNT mismatch")));
    } finally {
      fs.writeFileSync(schedAbs, origSched, "utf8");
    }

    const reconcilerRogueAbs = path.join(tmpRoot, "packages/workstation/src/drivers/unlistedReconcilerSidecar.ts");
    const reconcilerAbs = path.join(tmpRoot, "packages/workstation/src/drivers/dispatchWalReconciler.ts");
    const origReconciler = fs.readFileSync(reconcilerAbs, "utf8");
    try {
      fs.writeFileSync(reconcilerRogueAbs, "export const reconcilerRogue = 1;\n", "utf8");
      fs.writeFileSync(
        reconcilerAbs,
        `import { reconcilerRogue } from "./unlistedReconcilerSidecar.ts";\nvoid reconcilerRogue;\n${origReconciler}`,
        "utf8",
      );
      const afterReconcilerSidecar = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipSany: true });
      assert.equal(afterReconcilerSidecar.ok, false);
      assert.ok(afterReconcilerSidecar.sidecarMismatches.some((m) => m.includes("unlistedReconcilerSidecar.ts")));
    } finally {
      fs.writeFileSync(reconcilerAbs, origReconciler, "utf8");
      fs.rmSync(reconcilerRogueAbs, { force: true });
    }

    const benignTargets = [
      "packages/workstation/src/server.ts",
      "packages/cloud/src/services/buyerMall.ts",
      "packages/workstation/src/ego/riskForensics.ts",
      "packages/workstation/src/writers/dispatchWriter.ts",
      "packages/workstation/src/server/cloudHttpClient.ts",
    ] as const;
    const saved = new Map<string, string>();
    try {
      for (const [idx, rel] of benignTargets.entries()) {
        const abs = path.join(tmpRoot, rel);
        const orig = fs.readFileSync(abs, "utf8");
        saved.set(abs, orig);
        fs.writeFileSync(abs, `${orig}\nexport const __benignDispatchProbe${idx} = 1;\n`, "utf8");
      }
      const benignReport = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipSany: true });
      assert.equal(benignReport.ok, true, JSON.stringify(benignReport));
    } finally {
      for (const [abs, orig] of saved.entries()) {
        fs.writeFileSync(abs, orig, "utf8");
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("PR-10b: stale expired old-round offer only closes itself in tx without revoking new attemptCount round or penalizing weaver", async () => {
  const db = new InMemoryDb({ enforceWorldInvariants: false });
  const wOld = mkWeaver("usr_t10b_old", { phone: "13962000001", pool: "mp", acceptingOrders: true, consecutiveTimeouts: 0 });
  const wNew = mkWeaver("usr_t10b_new", { phone: "13962000002", pool: "mp", acceptingOrders: true, consecutiveTimeouts: 0 });
  const ord = mkOrder("ord_t10b_stale");
  const pkg = mkPkg("pkg_t10b_stale", { orderIds: [ord._id], status: "offered", assignedWeaverId: wNew._id, attemptCount: 2 });
  const staleOldOffer = mkOffer(dispatchOfferId(pkg._id, 1), pkg._id, wOld._id, { attemptNo: 1, status: "pending", expireAt: T0 - 1000 });
  const liveNewOffer = mkOffer(dispatchOfferId(pkg._id, 2), pkg._id, wNew._id, { attemptNo: 2, status: "pending", expireAt: T0 + HOUR_MS });
  await putMany(db, [
    [COLLECTIONS.USERS, wOld], [COLLECTIONS.USERS, wNew], [COLLECTIONS.ORDERS, ord],
    [COLLECTIONS.ORDER_PACKAGES, pkg], [COLLECTIONS.DISPATCH_OFFERS, staleOldOffer], [COLLECTIONS.DISPATCH_OFFERS, liveNewOffer],
  ]);

  const sweepRes = await sweepOffersAndStalledPackages(db, T0);
  assert.equal(sweepRes.timedOutOffers, 0);
  assert.equal((await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, staleOldOffer._id))?.status, "cancelled");
  assert.equal((await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, liveNewOffer._id))?.status, "pending");
  const pkgAfter = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))!;
  assert.deepEqual([pkgAfter.status, pkgAfter.assignedWeaverId, pkgAfter.attemptCount], ["offered", wNew._id, 2]);
  assert.equal((await db.get(COLLECTIONS.USERS, wOld._id))?.consecutiveTimeouts, 0);
  assert.equal((await db.get(COLLECTIONS.USERS, wNew._id))?.consecutiveTimeouts, 0);

  // New-round weaver can still accept cleanly after stale old-round offer cleanup
  const acc = await respondDispatchOffer(db, { packageId: pkg._id, weaverId: wNew._id, action: "accept", nowUtcMs: T0 + 100 });
  assert.equal(acc.status, "making");
  assert.equal((await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, liveNewOffer._id))?.status, "accepted");
  assert.equal((await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, staleOldOffer._id))?.status, "cancelled");
});

test("PR-10b: accept vs sweep timeout race and mid-tx rollback leave zero half-closed dispatch offers", async () => {
  const db = new InMemoryDb();
  const w = mkWeaver("usr_t10b_race", { phone: "13962000003", pool: "mp", acceptingOrders: true, consecutiveTimeouts: 0 });
  const ord = mkOrder("ord_t10b_race");
  const pkg = mkPkg("pkg_t10b_race", { orderIds: [ord._id], status: "offered", assignedWeaverId: w._id, attemptCount: 1 });
  const off = mkOffer(dispatchOfferId(pkg._id, 1), pkg._id, w._id, { attemptNo: 1, status: "pending", expireAt: T0 + HOUR_MS });
  await putMany(db, [[COLLECTIONS.USERS, w], [COLLECTIONS.ORDERS, ord], [COLLECTIONS.ORDER_PACKAGES, pkg], [COLLECTIONS.DISPATCH_OFFERS, off]]);

  const failPkgUpdateDb: DbAdapter = {
    get: db.get.bind(db), find: db.find.bind(db), findWhere: db.findWhere.bind(db),
    insert: db.insert.bind(db), put: db.put.bind(db), atomicUpdate: db.atomicUpdate.bind(db), remove: db.remove.bind(db),
    transaction: <T>(fn: (tx: TxDbAdapter) => Promise<T>) => db.transaction(async (realTx) => {
      const faulty: TxDbAdapter = {
        isTransaction: true, get: realTx.get.bind(realTx), insert: realTx.insert.bind(realTx), put: realTx.put.bind(realTx), remove: realTx.remove.bind(realTx),
        transaction: async (cb) => cb(faulty),
        atomicUpdate: async (col, id, guard, mutate) => {
          if (col === COLLECTIONS.ORDER_PACKAGES) throw new Error("SIMULATED_PKG_WRITE_CRASH");
          return realTx.atomicUpdate(col, id, guard, mutate);
        },
      };
      return fn(faulty);
    }),
  };

  const failRes = await sweepOffersAndStalledPackages(failPkgUpdateDb, T0 + HOUR_MS);
  assert.equal(failRes.timedOutOffers, 0);
  assert.deepEqual([
    (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.status,
    (await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, off._id))?.status,
  ], ["offered", "pending"]);
  assert.equal((await listOpenDeadLetters(db, 20)).some((d) => d.scene === DLQ_INVARIANT_QUARANTINE_SCENE && d.service === "dispatch" && d.operation === "sweep_expired_offer" && d.targetId === off._id && d.errorMessage.includes("SIMULATED_PKG_WRITE_CRASH")), true);

  const [acc, sw] = await Promise.allSettled([
    respondDispatchOffer(db, { packageId: pkg._id, weaverId: w._id, action: "accept", nowUtcMs: T0 + HOUR_MS }),
    sweepOffersAndStalledPackages(db, T0 + HOUR_MS),
  ]);
  const pkgEnd = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))!;
  const offEnd = (await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, off._id))!;
  if (offEnd.status === "accepted") {
    assert.deepEqual([acc.status, pkgEnd.status, (sw as PromiseFulfilledResult<{ timedOutOffers: number }>).value.timedOutOffers], ["fulfilled", "making", 0]);
  } else {
    assert.deepEqual([offEnd.status, pkgEnd.status, acc.status, (acc as PromiseRejectedResult).reason?.code], ["timeout", "waiting_dispatch", "rejected", ERROR_CODES.CAS_CONFLICT]);
  }
});
