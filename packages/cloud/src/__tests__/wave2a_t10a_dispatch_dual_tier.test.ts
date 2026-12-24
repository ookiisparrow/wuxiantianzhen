import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { COLLECTIONS, ERROR_CODES, HOUR_MS, type DispatchOfferDoc, type OrderPackageDoc } from "@wxtz/shared";
import { InMemoryDb, dispatchOfferId, respondDispatchOffer, sweepOffersAndStalledPackages, type DbAdapter, type TxDbAdapter } from "../index.ts";
import { T0, mkOffer, mkOrder, mkPkg, mkWeaver, putMany } from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DISPATCH_SCRIPT_PATH = path.join(ROOT, "scripts/formal/check-dispatch-reship.mjs");
const LEXER_SCRIPT_PATH = path.join(ROOT, "scripts/audit/js-lexer.mjs");

type FormalDriftReport = {
  ok: boolean;
  hasDrift: boolean;
  syncCommit: string;
  syncCoveredSha256: string;
  actualCoveredSha256: string;
  coveredHashMatched: boolean;
  coveredHashMismatch: string | null;
  effectiveCoveredFiles: string[];
  constantMismatches: string[];
  skillMismatches: string[];
  cfgMismatches: string[];
  gitError: string | null;
};

type DispatchReshipModule = Record<string, unknown> & {
  SYNC_COMMIT: string;
  SYNC_COVERED_SHA256: string;
  COVERED_FILES: readonly string[];
  collectEffectiveCoveredFiles: (rootDir?: string, rootFiles?: readonly string[]) => string[];
  computeCoveredFilesHash: (rootDir?: string, effectiveCoveredFiles?: readonly string[]) => string;
  evaluateFormalDrift: (opts?: {
    rootDir?: string;
    syncCommit?: string;
    syncCoveredSha256?: string;
    coveredFiles?: readonly string[];
    skipGit?: boolean;
  }) => FormalDriftReport;
};

type JsLexerModule = {
  lexJsTs: (src: string) => { codeNoComments: string };
};

const REQUIRED_TIER1_FILES = [
  "packages/shared/src/shippingSchedule.ts",
  "packages/workstation/src/ego/bookingOutcome.ts",
  "packages/workstation/src/kernel/dispatchReship.kernel.ts",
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

const REQUIRED_TIER2_SHELLS = [
  "packages/workstation/src/drivers/dispatchWalReconciler.ts",
  "packages/workstation/src/drivers/egoCdpDriver.ts",
  "packages/workstation/src/writers/dispatchWriter.ts",
  "packages/workstation/src/stateStore.ts",
  "packages/cloud/src/services/fulfillment.ts",
  "packages/workstation/src/drivers/cdpAutoReshipOps.ts",
  "packages/workstation/src/drivers/cdpDispatchWaveOps.ts",
  "packages/workstation/src/engine/cruiseAndStockOps.ts",
  "packages/workstation/src/drivers/cdpCatalogAndPullOps.ts",
  "packages/workstation/src/server/cloudHttpClient.ts",
  "packages/cloud/src/services/adminConsoleService.ts",
] as const;

async function loadDispatchModule(): Promise<DispatchReshipModule> {
  return (await import(pathToFileURL(DISPATCH_SCRIPT_PATH).href)) as DispatchReshipModule;
}

async function loadLexerModule(): Promise<JsLexerModule> {
  return (await import(pathToFileURL(LEXER_SCRIPT_PATH).href)) as JsLexerModule;
}

function createTempRepoCopy(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t10a-dual-tier-"));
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

function extractTier2CoveredShells(mod: DispatchReshipModule): string[] {
  const collected = new Set<string>();
  const rawGuards = mod.TIER2_SHELL_GUARDS ?? mod.TIER2_SHELL_FILES ?? mod.TIER2_SHELLS;
  if (Array.isArray(rawGuards)) {
    for (const item of rawGuards) {
      if (typeof item === "string") {
        collected.add(item);
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const candidate = rec.file ?? rec.path ?? rec.relPath ?? rec.shell;
        if (typeof candidate === "string") collected.add(candidate);
      }
    }
  } else if (rawGuards instanceof Map) {
    for (const key of rawGuards.keys()) {
      if (typeof key === "string") collected.add(key);
    }
  } else if (rawGuards && typeof rawGuards === "object") {
    for (const key of Object.keys(rawGuards)) {
      collected.add(key);
    }
  }

  for (const fnName of [
    "checkTier2ShellGuards",
    "verifyTier2ShellGuards",
    "evaluateTier2ShellGuards",
    "runTier2ShellGuards",
  ]) {
    const fn = mod[fnName];
    if (typeof fn === "function" && collected.size === 0) {
      const res = (fn as (rootDir: string) => unknown)(ROOT);
      if (res && typeof res === "object") {
        const rec = res as Record<string, unknown>;
        const list = rec.checkedFiles ?? rec.files ?? rec.coveredShells ?? rec.shells;
        if (Array.isArray(list)) {
          for (const entry of list) {
            if (typeof entry === "string") collected.add(entry);
          }
        }
      }
    }
  }
  return [...collected].sort();
}

function withTempFileMutation<T>(
  tmpRoot: string,
  relPath: string,
  mutate: (original: string) => string,
  run: () => T,
): T {
  const absPath = path.join(tmpRoot, relPath);
  const original = fs.readFileSync(absPath, "utf8");
  const mutated = mutate(original);
  assert.notEqual(mutated, original, `Mutation on ${relPath} produced identical source`);
  try {
    fs.writeFileSync(absPath, mutated, "utf8");
    return run();
  } finally {
    fs.writeFileSync(absPath, original, "utf8");
  }
}

test("T10a.1: check-dispatch-reship.mjs has no UNRELATED_HUB_IMPORTS entries and hashes <= 16 Tier-1 files", async () => {
  const mod = await loadDispatchModule();
  const { lexJsTs } = await loadLexerModule();
  const scriptSrc = fs.readFileSync(DISPATCH_SCRIPT_PATH, "utf8");
  const { codeNoComments } = lexJsTs(scriptSrc);

  const exportedDenylist = mod.UNRELATED_HUB_IMPORTS;
  if (exportedDenylist instanceof Set) {
    assert.equal(exportedDenylist.size, 0, `Expected empty UNRELATED_HUB_IMPORTS Set, got ${exportedDenylist.size}`);
  } else if (Array.isArray(exportedDenylist)) {
    assert.equal(exportedDenylist.length, 0, `Expected empty UNRELATED_HUB_IMPORTS array, got ${exportedDenylist.length}`);
  }
  for (const m of codeNoComments.matchAll(
    /UNRELATED_HUB_IMPORTS\s*=\s*(?:Object\.freeze\s*\(\s*)?(?:new\s+Set\s*\(\s*)?\[\s*([\s\S]*?)\]/g,
  )) {
    assert.equal(
      (m[1] ?? "").trim(),
      "",
      `UNRELATED_HUB_IMPORTS in check-dispatch-reship.mjs must be removed or empty, found: ${(m[1] ?? "").trim().slice(0, 160)}`,
    );
  }

  const live = mod.evaluateFormalDrift({ rootDir: ROOT });
  assert.equal(live.ok, true, `Clean ROOT must pass evaluateFormalDrift: ${JSON.stringify(live)}`);

  const covered = mod.collectEffectiveCoveredFiles(ROOT);
  assert.ok(
    covered.length <= 16,
    `Expected <= 16 Tier-1 effective covered files, got ${covered.length}: ${covered.join(", ")}`,
  );
  for (const req of REQUIRED_TIER1_FILES) {
    assert.ok(covered.includes(req), `Missing required Tier-1 covered file: ${req}`);
  }
  for (const dropped of [
    "packages/workstation/src/server.ts",
    "packages/cloud/src/services/buyerMall.ts",
    "packages/workstation/src/ego/riskForensics.ts",
    "packages/cloud/src/runtime/routes/adminDispatch.ts",
  ]) {
    assert.equal(covered.includes(dropped), false, `Unrelated hub ${dropped} must not be in Tier-1 hashed files`);
  }
});

test("T10a.2: fail-closed Tier-1 relative-sidecar guard blocks or hashes unlisted local sidecars imported by Tier-1 files", async () => {
  const mod = await loadDispatchModule();
  const tmpRoot = createTempRepoCopy();
  try {
    const clean = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipGit: true });
    assert.equal(clean.ok, true, `Baseline tmpRoot must pass evaluateFormalDrift: ${JSON.stringify(clean)}`);

    const rogueSidecarRel = "packages/cloud/src/services/douyinCsv/unlistedRogueSidecar.ts";
    const rogueSidecarAbs = path.join(tmpRoot, rogueSidecarRel);
    const logisticsAbs = path.join(tmpRoot, "packages/cloud/src/services/douyinCsv/logisticsSync.ts");
    const skillAbs = path.join(tmpRoot, ".agents/skills/verify-dispatch-reship-formal/SKILL.md");

    fs.writeFileSync(rogueSidecarAbs, "export const rogueSidecarMarker = 1;\n", "utf8");
    const origLogistics = fs.readFileSync(logisticsAbs, "utf8");
    fs.writeFileSync(
      logisticsAbs,
      `import { rogueSidecarMarker } from "./unlistedRogueSidecar.ts";\nvoid rogueSidecarMarker;\n${origLogistics}`,
      "utf8",
    );

    const pinnedShaWithV1 = mod.computeCoveredFilesHash(tmpRoot);
    const origSkill = fs.readFileSync(skillAbs, "utf8");
    const updatedSkill = origSkill.replace(
      /(^[ \t]*[-*]\s*\*\*SYNC_COVERED_SHA256\*\*[:：]\s*`)[0-9a-f]{64}(`)/m,
      `$1${pinnedShaWithV1}$2`,
    );
    fs.writeFileSync(skillAbs, updatedSkill, "utf8");

    fs.writeFileSync(rogueSidecarAbs, "export const rogueSidecarMarker = 2;\n", "utf8");
    const afterSidecarEdit = mod.evaluateFormalDrift({
      rootDir: tmpRoot,
      skipGit: true,
      syncCoveredSha256: pinnedShaWithV1,
    });
    assert.equal(
      afterSidecarEdit.ok,
      false,
      "Unlisted relative sidecar imported by Tier-1 logisticsSync.ts must fail closed on Tier-1 sidecar guard or covered hash",
    );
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

  await assert.rejects(() => sweepOffersAndStalledPackages(failPkgUpdateDb, T0 + HOUR_MS), /SIMULATED_PKG_WRITE_CRASH/);
  assert.deepEqual([
    (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.status,
    (await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, off._id))?.status,
  ], ["offered", "pending"]);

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

test("T10a.3: TIER2_SHELL_GUARDS (or exported Dual-Tier verifier) covers all 11 imperative shells", async () => {
  const mod = await loadDispatchModule();
  const coveredShells = extractTier2CoveredShells(mod);
  assert.ok(
    coveredShells.length >= REQUIRED_TIER2_SHELLS.length,
    `Expected TIER2_SHELL_GUARDS (or exported Dual-Tier verifier) to cover >= 11 shells, found ${coveredShells.length}: [${coveredShells.join(", ")}]`,
  );
  for (const shellRel of REQUIRED_TIER2_SHELLS) {
    assert.ok(
      coveredShells.includes(shellRel),
      `Missing required Tier-2 imperative shell guard coverage for ${shellRel}`,
    );
  }
});

test("T10a.4: Dual-Tier verification catches M6, M7 (RT-03), and M8 while E1/E2/E3 benign edits produce 0 false drift", async () => {
  const mod = await loadDispatchModule();
  const tmpRoot = createTempRepoCopy();
  try {
    const baseline = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipGit: true });
    assert.equal(baseline.ok, true, `Expected clean tmpRoot baseline, got: ${JSON.stringify(baseline)}`);

    const m6Report = withTempFileMutation(
      tmpRoot,
      "packages/workstation/src/engine/cruiseAndStockOps.ts",
      (src) =>
        src.replace(
          'if (st.config.channelDriver === "ego_cdp" && deps.opts.egoDriver.hasPendingDispatchCheckpoint()) await deps.opts.egoDriver.reconcilePendingDispatchWal(false);',
          "",
        ),
      () => mod.evaluateFormalDrift({ rootDir: tmpRoot, skipGit: true }),
    );
    assert.equal(m6Report.ok, false, "M6: removing pre-cancel reconcilePendingDispatchWal from cruiseAndStockOps.ts must be caught");

    const m7DropCodeReport = withTempFileMutation(
      tmpRoot,
      "packages/workstation/src/server/cloudHttpClient.ts",
      (src) =>
        src.replace(
          "`[${json.code ?? \"CLOUD_ERR\"}] ${json.message ?? \"云端后台调用失败\"}`",
          "`${json.message ?? \"云端后台调用失败\"}`",
        ),
      () => mod.evaluateFormalDrift({ rootDir: tmpRoot, skipGit: true }),
    );
    assert.equal(
      m7DropCodeReport.ok,
      false,
      "M7 / RT-03: dropping [${json.code ?? \"CLOUD_ERR\"}] prefix in cloudHttpClient.ts must be caught",
    );

    const m7DropBracketsReport = withTempFileMutation(
      tmpRoot,
      "packages/workstation/src/server/cloudHttpClient.ts",
      (src) =>
        src.replace(
          "`[${json.code ?? \"CLOUD_ERR\"}] ${json.message ?? \"云端后台调用失败\"}`",
          "`${json.code ?? \"CLOUD_ERR\"}: ${json.message ?? \"云端后台调用失败\"}`",
        ),
      () => mod.evaluateFormalDrift({ rootDir: tmpRoot, skipGit: true }),
    );
    assert.equal(
      m7DropBracketsReport.ok,
      false,
      "M7 / RT-03: dropping bracket delimiters around json.code in cloudHttpClient.ts must be caught",
    );

    const m8Report = withTempFileMutation(
      tmpRoot,
      "packages/workstation/src/writers/dispatchWriter.ts",
      (src) => src.replace("if (beforeSubmitCalled && !isAmbiguous) {", "if (beforeSubmitCalled) {"),
      () => mod.evaluateFormalDrift({ rootDir: tmpRoot, skipGit: true }),
    );
    assert.equal(m8Report.ok, false, "M8: removing !isAmbiguous guard before WAL clear in dispatchWriter.ts must be caught");

    const benignTargets = [
      "packages/workstation/src/server.ts",
      "packages/cloud/src/services/buyerMall.ts",
      "packages/workstation/src/ego/riskForensics.ts",
    ] as const;
    const saved = new Map<string, string>();
    try {
      for (const [idx, rel] of benignTargets.entries()) {
        const abs = path.join(tmpRoot, rel);
        const orig = fs.readFileSync(abs, "utf8");
        saved.set(abs, orig);
        fs.writeFileSync(abs, `${orig}\n// benign comment edit E${idx + 1}\n`, "utf8");
      }
      const benignReport = mod.evaluateFormalDrift({ rootDir: tmpRoot, skipGit: true });
      assert.equal(
        benignReport.ok,
        true,
        `E1/E2/E3 benign comment edits in server.ts, buyerMall.ts, riskForensics.ts must produce 0 false drift: ${JSON.stringify(benignReport)}`,
      );
      assert.equal(benignReport.coveredHashMatched, true);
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

  await assert.rejects(() => sweepOffersAndStalledPackages(failPkgUpdateDb, T0 + HOUR_MS), /SIMULATED_PKG_WRITE_CRASH/);
  assert.deepEqual([
    (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.status,
    (await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, off._id))?.status,
  ], ["offered", "pending"]);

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
