import assert from "node:assert/strict";
import test from "node:test";
import {
  COLLECTIONS, HOUR_MS, asPackageId, asPhotoReviewId,
  type OrderPackageDoc, type PhotoReviewDoc, type UserDoc,
} from "@wxtz/shared";
import {
  InMemoryDb, reassignManualHoldPackage, respondDispatchOffer, submitFinishedWork,
  type DbAdapter,
} from "../index.ts";
import { T0, mkPkg, mkWeaver, seedCatalog, seedDoc } from "./_helpers.ts";

test("#341: reassignManualHoldPackage enforces resolveEffectiveQcTier instead of legacy creditScore >= 120 skip", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });

  const rookieHighScore = mkWeaver("usr_w_341_rookie", {
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    creditScore: 120,
    completedOrderCount: 0,
    qcTier: undefined,
  });
  const cooldownVeteran = mkWeaver("usr_w_341_cooldown", {
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    creditScore: 130,
    completedOrderCount: 25,
    qcTier: "skip",
    qcRejectCooldownOrders: 0,
  });
  const cleanVeteran = mkWeaver("usr_w_341_veteran", {
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    creditScore: 100,
    completedOrderCount: 22,
    qcTier: undefined,
    qcRejectCooldownOrders: 0,
  });

  await Promise.all([
    db.put(COLLECTIONS.USERS, rookieHighScore),
    db.put(COLLECTIONS.USERS, cooldownVeteran),
    db.put(COLLECTIONS.USERS, cleanVeteran),
    seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_341_rookie", {
      channel: "douyin_online",
      doudianShopId: "D1",
      status: "manual_hold",
      attemptCount: 1,
      reviewMode: "required",
    })),
    seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_341_cooldown", {
      channel: "douyin_online",
      doudianShopId: "D1",
      status: "manual_hold",
      attemptCount: 1,
      reviewMode: "required",
    })),
    seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_341_veteran", {
      channel: "douyin_online",
      doudianShopId: "D1",
      status: "manual_hold",
      attemptCount: 1,
      reviewMode: "required",
    })),
  ]);

  const rookieRes = await reassignManualHoldPackage(db, {
    packageId: asPackageId("pkg_341_rookie"),
    targetWeaverId: rookieHighScore._id,
    nowUtcMs: T0 + HOUR_MS,
  });
  assert.equal(rookieRes.package.status, "offered");
  assert.equal(rookieRes.package.reviewMode, "required");

  await respondDispatchOffer(db, {
    packageId: "pkg_341_rookie",
    weaverId: rookieHighScore._id,
    action: "accept",
    nowUtcMs: T0 + HOUR_MS + 1000,
  });
  const submitRes = await submitFinishedWork(db, {
    packageId: "pkg_341_rookie",
    weaverId: rookieHighScore._id,
    photoSlots: { frontOnScaleCard: "cloud://front_341.png", sidePlumpness: "cloud://side_341.png" },
    imageHashes: ["hash_341_front", "hash_341_side"],
    nowUtcMs: T0 + HOUR_MS + 2000,
  });
  assert.equal(submitRes.nextStatus, "photo_review");
  assert.ok(submitRes.reviewId);
  const reviewDoc = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(submitRes.reviewId));
  assert.equal(reviewDoc?.status, "pending");

  let injectedCooldown = false;
  const raceDb: DbAdapter = {
    get: (col, id) => db.get(col, id),
    put: (col, doc) => db.put(col, doc),
    insert: (col, doc) => db.insert(col, doc),
    remove: (col, id) => db.remove(col, id),
    find: (col, pred) => db.find(col, pred),
    findWhere: (col, filter, pred, opts) => db.findWhere(col, filter, pred, opts),
    atomicUpdate: (col, id, cond, mut) => db.atomicUpdate(col, id, cond, mut),
    transaction: async (fn) => {
      if (!injectedCooldown) {
        injectedCooldown = true;
        await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, cooldownVeteran._id, () => true, (u) => ({
          ...u,
          qcRejectCooldownOrders: 3,
          updatedAt: T0 + HOUR_MS + 2500,
        }));
      }
      return db.transaction(fn);
    },
  };
  const cooldownRes = await reassignManualHoldPackage(raceDb, {
    packageId: asPackageId("pkg_341_cooldown"),
    targetWeaverId: cooldownVeteran._id,
    nowUtcMs: T0 + HOUR_MS + 3000,
  });
  assert.equal(cooldownRes.package.status, "offered");
  assert.equal(cooldownRes.package.reviewMode, "required");

  const veteranRes = await reassignManualHoldPackage(db, {
    packageId: asPackageId("pkg_341_veteran"),
    targetWeaverId: cleanVeteran._id,
    nowUtcMs: T0 + HOUR_MS + 4000,
  });
  assert.equal(veteranRes.package.status, "offered");
  assert.equal(veteranRes.package.reviewMode, "skip");

  const persistedVeteranPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_341_veteran"));
  assert.equal(persistedVeteranPkg?.reviewMode, "skip");
});
