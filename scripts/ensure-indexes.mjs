#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { ALL_COLLECTION_NAMES, COLLECTIONS } from "@wxtz/shared";

const idx = (name, keys, opts) => ({
  name,
  keys: keys.map((k) => (k.startsWith("-") ? { field: k.slice(1), direction: -1 } : { field: k, direction: 1 })),
  ...opts,
});

const U = { unique: true };
const S = { sparse: true };
const US = { unique: true, sparse: true };

export const CLOUD_INDEX_SPEC = {
  [COLLECTIONS.USERS]: [
    idx("uk_phone", ["phone"], U),
    idx("uk_buyerOpenid", ["buyerOpenid"], US),
    idx("uk_weaverOpenid", ["weaverOpenid"], US),
    idx("idx_unionid", ["unionid"], S),
    idx("uk_weaverNo", ["weaverNo"], US),
    idx("idx_funnelStage", ["funnelStage"]),
    idx("idx_pool_funnel_accepting", ["pool", "funnelStage", "acceptingOrders"]),
    idx("idx_roles_funnel_accepting", ["roles", "funnelStage", "acceptingOrders"]),
  ],
  [COLLECTIONS.ADDRESSES]: [
    idx("idx_owner_type", ["ownerUserId", "type"]),
    idx("idx_type", ["type"]),
  ],
  [COLLECTIONS.RECRUIT_FUNNEL]: [
    idx("idx_stage_updatedAt", ["stage", "-updatedAt"]),
    idx("idx_stage_starterKitStatus", ["stage", "starterKitStatus"], S),
    idx("idx_silentPool_stage", ["silentPool", "stage"], S),
    idx("idx_isDisqualified_compositeScore", ["isDisqualified", "-compositeScore"], S),
  ],
  [COLLECTIONS.REVIEWERS]: [
    idx("uk_username", ["username"], U),
    idx("idx_status_todayDate", ["status", "todayDate"]),
    idx("idx_boundUserId", ["boundUserId"], S),
  ],
  [COLLECTIONS.STYLES]: [idx("idx_status", ["status"])],
  [COLLECTIONS.PRODUCTS]: [
    idx("idx_onSale_saleType_sort", ["isOnSale", "saleType", "sortOrder"]),
    idx("idx_skuCode", ["skuCode"]),
  ],
  [COLLECTIONS.PATTERNS]: [
    idx("idx_skuCode_status", ["skuCode", "status"]),
    idx("idx_status", ["status"]),
  ],
  [COLLECTIONS.PATTERN_MODULES]: [
    idx("idx_category_status", ["category", "status"]),
    idx("idx_status", ["status"]),
  ],
  [COLLECTIONS.WEAVER_STOCK]: [
    idx("idx_skuCode_availableQty", ["skuCode", "-availableQty"]),
    idx("idx_availableQty_oldestCreatedAt", ["availableQty", "oldestCreatedAt"]),
    idx("idx_weaverId_reservedQty", ["weaverId", "reservedQty"]),
    idx("idx_reservedQty", ["reservedQty"]),
  ],
  [COLLECTIONS.ORDERS]: [
    idx("idx_buyer_createdAt", ["buyerUserId", "-createdAt"]),
    idx("idx_channel_status_createdAt", ["channel", "status", "-createdAt"]),
    idx("idx_status_paidAt_createdAt", ["status", "-paidAt", "-createdAt"]),
    idx("idx_status_createdAt", ["status", "-createdAt"]),
  ],
  [COLLECTIONS.ORDER_PACKAGES]: [
    idx("idx_status_pool_dispatchableAt", ["status", "poolTarget", "dispatchableAt"]),
    idx("idx_status_dispatchableAt", ["status", "dispatchableAt"]),
    idx("idx_status_queueSeq", ["status", "queueSeq"]),
    idx("idx_status_updatedAt", ["status", "-updatedAt"]),
    idx("idx_status_dueAt", ["status", "dueAt"], S),
    idx("idx_weaver_status_queueSeq", ["assignedWeaverId", "status", "queueSeq"]),
    idx("idx_weaver_status_updatedAt", ["assignedWeaverId", "status", "-updatedAt"]),
    idx("idx_status_settleEligibleAt", ["status", "settleEligibleAt"]),
    idx("idx_channel_mergeKey_status", ["channel", "mergeKey", "status"]),
    idx("idx_channel_status_updatedAt", ["channel", "status", "-updatedAt"]),
    idx("idx_aftersaleState_updatedAt", ["aftersaleState", "-updatedAt"], S),
    idx("idx_updatedAt", ["-updatedAt"]),
    idx("idx_orderIds", ["orderIds"]),
    idx("idx_buyerUserId_createdAt", ["buyerUserId", "-createdAt"], S),
  ],
  [COLLECTIONS.EXTERNAL_ORDER_INDEX]: [
    idx("idx_packageId", ["packageId"]),
    idx("idx_parentExternalOrderId", ["parentExternalOrderId"], S),
  ],
  [COLLECTIONS.DISPATCH_OFFERS]: [
    idx("idx_status_expireAt", ["status", "expireAt"]),
    idx("idx_weaverId_status", ["weaverId", "status"]),
    idx("idx_packageId", ["packageId"]),
  ],
  [COLLECTIONS.PHOTO_REVIEWS]: [
    idx("idx_status_slaDeadlineAt", ["status", "slaDeadlineAt"]),
    idx("idx_status_scene_createdAt", ["status", "scene", "createdAt"]),
    idx("idx_imageHashes", ["imageHashes"]),
    idx("idx_targetId_scene_status", ["targetId", "scene", "status"]),
  ],
  [COLLECTIONS.REVIEW_DECISIONS]: [
    idx("idx_reviewId", ["reviewId"]),
    idx("idx_reviewer_createdAt", ["reviewerId", "-createdAt"]),
  ],
  [COLLECTIONS.SHIPMENTS]: [
    idx("idx_packageId", ["packageId"]),
    idx("idx_status_fulfillMode", ["status", "fulfillMode"]),
    idx("idx_trackingNo", ["trackingNo"], S),
    idx("idx_kuaidi100TaskId", ["kuaidi100TaskId"], S),
    idx("idx_kuaidi100OrderId", ["kuaidi100OrderId"], S),
    idx("idx_wxShippingSyncStatus_status", ["wxShippingSyncStatus", "status"], S),
  ],
  [COLLECTIONS.PAYMENTS]: [
    idx("uk_wxTransactionId", ["wxTransactionId"], US),
    idx("uk_outTradeNo", ["outTradeNo"], U),
    idx("idx_buyer_status", ["buyerUserId", "status"]),
  ],
  [COLLECTIONS.REFUNDS]: [
    idx("idx_status_createdAt", ["status", "-createdAt"]),
    idx("idx_orderId", ["orderId"]),
    idx("idx_packageId", ["packageId"]),
    idx("idx_status_returnStationStatus", ["status", "returnStationStatus"], S),
    idx("idx_status_courierClaimStatus", ["status", "courierClaimStatus"], S),
  ],
  [COLLECTIONS.TICKETS]: [
    idx("idx_status_role_createdAt", ["status", "role", "-createdAt"]),
    idx("idx_status_createdAt", ["status", "-createdAt"]),
    idx("idx_status_updatedAt", ["status", "-updatedAt"]),
    idx("idx_userId_createdAt", ["userId", "-createdAt"]),
    idx("idx_userId", ["userId"]),
  ],
  [COLLECTIONS.YARN_CATALOG]: [idx("idx_status_isBase12", ["status", "isBase12"])],
  [COLLECTIONS.YARN_CLAIMS]: [
    idx("idx_status_weekKey", ["status", "weekKey"]),
    idx("idx_weaverId_status", ["weaverId", "status"]),
    idx("idx_weaverId_createdAt", ["weaverId", "-createdAt"]),
    idx("idx_exportBatchId", ["exportBatchId"], S),
  ],
  [COLLECTIONS.BAG_STICKERS]: [
    idx("idx_weaverId_status", ["weaverId", "status"]),
    idx("idx_status", ["status"]),
  ],
  [COLLECTIONS.LEDGER_ACCOUNTS]: [idx("idx_category", ["category"])],
  [COLLECTIONS.LEDGER_ENTRIES]: [
    idx("idx_createdAt", ["createdAt"]),
    idx("idx_payeeId_createdAt", ["payeeId", "-createdAt"]),
    idx("idx_subAccountIds_createdAt", ["subAccountIds", "-createdAt"], S),
    idx("idx_settlementBatchId", ["settlementBatchId"], S),
    idx("idx_bizId_eventType", ["bizId", "eventType"]),
  ],
  [COLLECTIONS.WEAVER_ACCOUNTS]: [idx("idx_payableBalanceFen", ["-payableBalanceFen"])],
  [COLLECTIONS.STYLE_ENROLLMENTS]: [
    idx("idx_skuCode_status", ["skuCode", "status"]),
    idx("idx_weaverId_status", ["weaverId", "status"]),
    idx("idx_status_weaverId", ["status", "weaverId"]),
  ],
  [COLLECTIONS.SETTLEMENT_BATCHES]: [idx("idx_status_createdAt", ["status", "-createdAt"])],
  [COLLECTIONS.NOTIFICATIONS]: [
    idx("idx_userId_channel_status", ["userId", "channel", "status"]),
    idx("idx_channel_skuCode_status", ["channel", "skuCode", "status"], S),
    idx("idx_channel_scene_status_updatedAt", ["channel", "scene", "status", "-updatedAt"]),
  ],
  [COLLECTIONS.AUDIT_LOG]: [
    idx("idx_createdAt", ["-createdAt"]),
    idx("idx_action_createdAt", ["action", "-createdAt"]),
  ],
  [COLLECTIONS.CONFIG]: [
    idx("idx_kind", ["kind"], S),
    idx("idx_updatedAt", ["-updatedAt"]),
  ],
};

export function validateIndexSpec() {
  const expected = new Set(Array.from(ALL_COLLECTION_NAMES, String));
  const declared = Object.keys(CLOUD_INDEX_SPEC);
  const missing = [...expected].filter((c) => !(c in CLOUD_INDEX_SPEC));
  const unknown = declared.filter((c) => !expected.has(c));
  if (missing.length > 0 || unknown.length > 0) {
    throw new Error(`Index spec mismatch: missing=[${missing.join(",")}] unknown=[${unknown.join(",")}]`);
  }

  let totalIndexes = 0;
  for (const [col, indexes] of Object.entries(CLOUD_INDEX_SPEC)) {
    const seen = new Set();
    for (const spec of indexes) {
      if (!spec.name || seen.has(spec.name)) throw new Error(`Duplicate or empty index name in ${col}: ${spec.name}`);
      seen.add(spec.name);
      if (!Array.isArray(spec.keys) || spec.keys.length === 0) throw new Error(`Index ${col}.${spec.name} has empty keys`);
      for (const k of spec.keys) {
        if (!k.field || (k.direction !== 1 && k.direction !== -1)) {
          throw new Error(`Invalid key in ${col}.${spec.name}: ${JSON.stringify(k)}`);
        }
      }
      totalIndexes++;
    }
  }
  return { ok: true, collectionCount: declared.length, totalIndexes };
}

const NOT_EXIST_RE = /not exist|does not exist|not found|ResourceNotFound|TableNotFound/i;
const isTableExistsErr = (out) =>
  !NOT_EXIST_RE.test(out) && /already exists?|resource\s+exist|ResourceInUse|TableExist|TableAlreadyExist/i.test(out);
const isIndexExistsErr = (out) =>
  !NOT_EXIST_RE.test(out) &&
  !/duplicate key|E11000|\b23505\b|unique constraint|IndexOptionsConflict/i.test(out) &&
  /already exists?|resource\s+exist|IndexExist|IndexAlreadyExist/i.test(out);

/**
 * Provisions all 30 collections and their indexes on a live CloudBase environment via `tcb api`.
 * Safe to re-run: ignores "already exists" responses on both tables and indexes.
 * @param {{ envId: string; tcbBin?: string; includeSparseUnique?: boolean }} opts
 */
export function applyIndexesToCloudBase(opts) {
  const envId = String(opts.envId || "").trim();
  if (!envId) throw new Error("Missing --env-id <envId>");
  const tcbBin = opts.tcbBin || process.env.WXTZ_TCB_BIN || "tcb";
  const summary = validateIndexSpec();

  let createdTables = 0, existingTables = 0, createdIndexes = 0, existingIndexes = 0;
  const degradedSparseUniqueIndexes = [];

  const callTcb = (action, body) => {
    try {
      const out = execFileSync(
        tcbBin,
        ["api", "tcb", action, "--api-version", "2018-06-08", "--body", JSON.stringify(body)],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      return { ok: true, out };
    } catch (err) {
      return { ok: false, out: `${err?.stdout ?? ""}\n${err?.stderr ?? ""}\n${err?.message ?? ""}` };
    }
  };

  for (const [tableName, indexes] of Object.entries(CLOUD_INDEX_SPEC)) {
    const createRes = callTcb("CreateTable", { EnvId: envId, TableName: tableName });
    if (createRes.ok) createdTables++;
    else if (isTableExistsErr(createRes.out)) existingTables++;
    else throw new Error(`CreateTable(${tableName}) failed: ${createRes.out}`);

    for (const spec of indexes) {
      // Sparse unique indexes on pgdoc/FlexDB can reject multiple docs lacking an optional field;
      // default to non-unique when `sparse: true` unless explicitly opted in.
      const isUnique = Boolean(spec.unique && (!spec.sparse || opts.includeSparseUnique));
      if (spec.unique && spec.sparse && !opts.includeSparseUnique) {
        degradedSparseUniqueIndexes.push(`${tableName}.${spec.name}`);
      }
      const idxRes = callTcb("UpdateTable", {
        EnvId: envId,
        TableName: tableName,
        CreateIndexes: [{
          IndexName: spec.name,
          MgoKeySchema: {
            MgoIsUnique: isUnique,
            MgoIndexKeys: spec.keys.map((k) => ({ Name: k.field, Direction: String(k.direction) })),
          },
        }],
      });
      if (idxRes.ok) createdIndexes++;
      else if (isIndexExistsErr(idxRes.out)) existingIndexes++;
      else throw new Error(`UpdateTable(${tableName}.${spec.name}) failed: ${idxRes.out}`);
    }
  }

  if (degradedSparseUniqueIndexes.length > 0) {
    console.warn(
      `[ensure-indexes] WARN: sparse+unique degraded to non-unique for CloudBase pgdoc (${degradedSparseUniqueIndexes.join(", ")}); pass --include-sparse-unique to force MgoIsUnique:true.`,
    );
  }

  return {
    ok: true,
    envId,
    collectionCount: summary.collectionCount,
    totalIndexes: summary.totalIndexes,
    createdTables,
    existingTables,
    createdIndexes,
    existingIndexes,
    degradedSparseUniqueIndexes,
  };
}

const isCli = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));
if (isCli || process.argv.includes("--check")) {
  if (process.argv.includes("--apply")) {
    const i = process.argv.indexOf("--env-id");
    const envId = (i >= 0 ? process.argv[i + 1] : "") || process.env.WXTZ_TCB_ENV_ID || "";
    const includeSparseUnique = process.argv.includes("--include-sparse-unique");
    console.log(JSON.stringify(applyIndexesToCloudBase({ envId, includeSparseUnique }), null, 2));
  } else {
    const summary = validateIndexSpec();
    console.log(`[check:indexes] OK — ${summary.collectionCount} collections, ${summary.totalIndexes} indexes verified.`);
  }
}
