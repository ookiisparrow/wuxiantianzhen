#!/usr/bin/env node
/**
 * Authoritative 30-collection index specification for Tencent CloudBase (`docs/07` §3).
 * Zero hardcoded legacy `envId` — target `envId` is supplied via `WXTZ_TCB_ENV_ID` only when deploying.
 */
import { execFileSync } from "node:child_process";
import { ALL_COLLECTION_NAMES, COLLECTIONS } from "@wxtz/shared";

/**
 * @typedef {{ name: string, keys: Array<{ field: string, direction: 1 | -1 }>, unique?: boolean, sparse?: boolean }} IndexSpec
 */

/** @type {Record<string, IndexSpec[]>} */
export const CLOUD_INDEX_SPEC = {
  [COLLECTIONS.USERS]: [
    { name: "uk_phone", keys: [{ field: "phone", direction: 1 }], unique: true },
    { name: "uk_buyerOpenid", keys: [{ field: "buyerOpenid", direction: 1 }], unique: true, sparse: true },
    { name: "uk_weaverOpenid", keys: [{ field: "weaverOpenid", direction: 1 }], unique: true, sparse: true },
    { name: "idx_unionid", keys: [{ field: "unionid", direction: 1 }], sparse: true },
    { name: "uk_weaverNo", keys: [{ field: "weaverNo", direction: 1 }], unique: true, sparse: true },
    {
      name: "idx_pool_accepting_funnel",
      keys: [
        { field: "pool", direction: 1 },
        { field: "acceptingOrders", direction: 1 },
        { field: "funnelStage", direction: 1 },
      ],
    },
    {
      name: "idx_roles_funnel_accepting",
      keys: [
        { field: "roles", direction: 1 },
        { field: "funnelStage", direction: 1 },
        { field: "acceptingOrders", direction: 1 },
      ],
    },
  ],
  [COLLECTIONS.ADDRESSES]: [
    {
      name: "idx_owner_type",
      keys: [
        { field: "ownerUserId", direction: 1 },
        { field: "type", direction: 1 },
      ],
    },
  ],
  [COLLECTIONS.RECRUIT_FUNNEL]: [
    {
      name: "idx_stage_updatedAt",
      keys: [
        { field: "stage", direction: 1 },
        { field: "updatedAt", direction: -1 },
      ],
    },
    {
      name: "idx_stage_starterKitStatus",
      keys: [
        { field: "stage", direction: 1 },
        { field: "starterKitStatus", direction: 1 },
      ],
      sparse: true,
    },
  ],
  [COLLECTIONS.REVIEWERS]: [
    { name: "uk_username", keys: [{ field: "username", direction: 1 }], unique: true },
    {
      name: "idx_status_todayDate",
      keys: [
        { field: "status", direction: 1 },
        { field: "todayDate", direction: 1 },
      ],
    },
    { name: "idx_boundUserId", keys: [{ field: "boundUserId", direction: 1 }], sparse: true },
  ],
  [COLLECTIONS.STYLES]: [{ name: "idx_status", keys: [{ field: "status", direction: 1 }] }],
  [COLLECTIONS.PRODUCTS]: [
    {
      name: "idx_onSale_saleType_sort",
      keys: [
        { field: "isOnSale", direction: 1 },
        { field: "saleType", direction: 1 },
        { field: "sortOrder", direction: 1 },
      ],
    },
    { name: "idx_skuCode", keys: [{ field: "skuCode", direction: 1 }] },
  ],
  [COLLECTIONS.PATTERNS]: [
    {
      name: "idx_skuCode_status",
      keys: [
        { field: "skuCode", direction: 1 },
        { field: "status", direction: 1 },
      ],
    },
  ],
  [COLLECTIONS.PATTERN_MODULES]: [
    {
      name: "idx_category_status",
      keys: [
        { field: "category", direction: 1 },
        { field: "status", direction: 1 },
      ],
    },
  ],
  [COLLECTIONS.WEAVER_STOCK]: [
    {
      name: "idx_skuCode_availableQty",
      keys: [
        { field: "skuCode", direction: 1 },
        { field: "availableQty", direction: -1 },
      ],
    },
    {
      name: "idx_availableQty_oldestCreatedAt",
      keys: [
        { field: "availableQty", direction: 1 },
        { field: "oldestCreatedAt", direction: 1 },
      ],
    },
    {
      name: "idx_weaverId_reservedQty",
      keys: [
        { field: "weaverId", direction: 1 },
        { field: "reservedQty", direction: 1 },
      ],
    },
    { name: "idx_reservedQty", keys: [{ field: "reservedQty", direction: 1 }] },
  ],
  [COLLECTIONS.ORDERS]: [
    {
      name: "idx_buyer_createdAt",
      keys: [
        { field: "buyerUserId", direction: 1 },
        { field: "createdAt", direction: -1 },
      ],
    },
    {
      name: "idx_channel_status_createdAt",
      keys: [
        { field: "channel", direction: 1 },
        { field: "status", direction: 1 },
        { field: "createdAt", direction: -1 },
      ],
    },
    {
      name: "idx_status_paidAt_createdAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "paidAt", direction: -1 },
        { field: "createdAt", direction: -1 },
      ],
    },
    {
      name: "idx_status_createdAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "createdAt", direction: -1 },
      ],
    },
  ],
  [COLLECTIONS.ORDER_PACKAGES]: [
    {
      name: "idx_status_pool_dispatchableAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "poolTarget", direction: 1 },
        { field: "dispatchableAt", direction: 1 },
      ],
    },
    {
      name: "idx_status_dispatchableAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "dispatchableAt", direction: 1 },
      ],
    },
    {
      name: "idx_status_queueSeq",
      keys: [
        { field: "status", direction: 1 },
        { field: "queueSeq", direction: 1 },
      ],
    },
    {
      name: "idx_status_updatedAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "updatedAt", direction: -1 },
      ],
    },
    {
      name: "idx_status_dueAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "dueAt", direction: 1 },
      ],
      sparse: true,
    },
    {
      name: "idx_weaver_status_queueSeq",
      keys: [
        { field: "assignedWeaverId", direction: 1 },
        { field: "status", direction: 1 },
        { field: "queueSeq", direction: 1 },
      ],
    },
    {
      name: "idx_weaver_status_updatedAt",
      keys: [
        { field: "assignedWeaverId", direction: 1 },
        { field: "status", direction: 1 },
        { field: "updatedAt", direction: -1 },
      ],
    },
    {
      name: "idx_status_settleEligibleAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "settleEligibleAt", direction: 1 },
      ],
    },
    {
      name: "idx_channel_mergeKey_status",
      keys: [
        { field: "channel", direction: 1 },
        { field: "mergeKey", direction: 1 },
        { field: "status", direction: 1 },
      ],
    },
    { name: "idx_orderIds", keys: [{ field: "orderIds", direction: 1 }] },
  ],
  [COLLECTIONS.EXTERNAL_ORDER_INDEX]: [
    { name: "idx_packageId", keys: [{ field: "packageId", direction: 1 }] },
  ],
  [COLLECTIONS.DISPATCH_OFFERS]: [
    {
      name: "idx_status_expireAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "expireAt", direction: 1 },
      ],
    },
    {
      name: "idx_weaverId_status",
      keys: [
        { field: "weaverId", direction: 1 },
        { field: "status", direction: 1 },
      ],
    },
    { name: "idx_packageId", keys: [{ field: "packageId", direction: 1 }] },
  ],
  [COLLECTIONS.PHOTO_REVIEWS]: [
    {
      name: "idx_status_slaDeadlineAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "slaDeadlineAt", direction: 1 },
      ],
    },
    {
      name: "idx_status_scene_createdAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "scene", direction: 1 },
        { field: "createdAt", direction: 1 },
      ],
    },
    { name: "idx_imageHashes", keys: [{ field: "imageHashes", direction: 1 }] },
    {
      name: "idx_targetId_scene",
      keys: [
        { field: "targetId", direction: 1 },
        { field: "scene", direction: 1 },
        { field: "status", direction: 1 },
      ],
    },
  ],
  [COLLECTIONS.REVIEW_DECISIONS]: [
    { name: "idx_reviewId", keys: [{ field: "reviewId", direction: 1 }] },
    {
      name: "idx_reviewer_createdAt",
      keys: [
        { field: "reviewerId", direction: 1 },
        { field: "createdAt", direction: -1 },
      ],
    },
  ],
  [COLLECTIONS.SHIPMENTS]: [
    {
      name: "idx_status_fulfillMode",
      keys: [
        { field: "status", direction: 1 },
        { field: "fulfillMode", direction: 1 },
      ],
    },
    { name: "idx_trackingNo", keys: [{ field: "trackingNo", direction: 1 }], sparse: true },
    { name: "idx_kuaidi100TaskId", keys: [{ field: "kuaidi100TaskId", direction: 1 }], sparse: true },
    { name: "idx_kuaidi100OrderId", keys: [{ field: "kuaidi100OrderId", direction: 1 }], sparse: true },
    {
      name: "idx_wxShippingSyncStatus_status",
      keys: [
        { field: "wxShippingSyncStatus", direction: 1 },
        { field: "status", direction: 1 },
      ],
      sparse: true,
    },
  ],
  [COLLECTIONS.PAYMENTS]: [
    { name: "uk_wxTransactionId", keys: [{ field: "wxTransactionId", direction: 1 }], unique: true, sparse: true },
    { name: "uk_outTradeNo", keys: [{ field: "outTradeNo", direction: 1 }], unique: true },
    {
      name: "idx_buyer_status",
      keys: [
        { field: "buyerUserId", direction: 1 },
        { field: "status", direction: 1 },
      ],
    },
  ],
  [COLLECTIONS.REFUNDS]: [
    {
      name: "idx_status_createdAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "createdAt", direction: -1 },
      ],
    },
    { name: "idx_orderId", keys: [{ field: "orderId", direction: 1 }] },
    { name: "idx_packageId", keys: [{ field: "packageId", direction: 1 }] },
    {
      name: "idx_status_returnStationStatus",
      keys: [
        { field: "status", direction: 1 },
        { field: "returnStationStatus", direction: 1 },
      ],
      sparse: true,
    },
    {
      name: "idx_status_courierClaimStatus",
      keys: [
        { field: "status", direction: 1 },
        { field: "courierClaimStatus", direction: 1 },
      ],
      sparse: true,
    },
  ],
  [COLLECTIONS.TICKETS]: [
    {
      name: "idx_status_role_createdAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "role", direction: 1 },
        { field: "createdAt", direction: -1 },
      ],
    },
    { name: "idx_userId", keys: [{ field: "userId", direction: 1 }] },
  ],
  [COLLECTIONS.YARN_CATALOG]: [
    {
      name: "idx_status_isBase12",
      keys: [
        { field: "status", direction: 1 },
        { field: "isBase12", direction: 1 },
      ],
    },
  ],
  [COLLECTIONS.YARN_CLAIMS]: [
    {
      name: "idx_status_weekKey",
      keys: [
        { field: "status", direction: 1 },
        { field: "weekKey", direction: 1 },
      ],
    },
    {
      name: "idx_weaverId_status",
      keys: [
        { field: "weaverId", direction: 1 },
        { field: "status", direction: 1 },
      ],
    },
    { name: "idx_exportBatchId", keys: [{ field: "exportBatchId", direction: 1 }], sparse: true },
  ],
  [COLLECTIONS.BAG_STICKERS]: [
    {
      name: "idx_weaverId_status",
      keys: [
        { field: "weaverId", direction: 1 },
        { field: "status", direction: 1 },
      ],
    },
  ],
  [COLLECTIONS.LEDGER_ACCOUNTS]: [{ name: "idx_category", keys: [{ field: "category", direction: 1 }] }],
  [COLLECTIONS.LEDGER_ENTRIES]: [
    {
      name: "idx_payeeId_createdAt",
      keys: [
        { field: "payeeId", direction: 1 },
        { field: "createdAt", direction: -1 },
      ],
    },
    { name: "idx_settlementBatchId", keys: [{ field: "settlementBatchId", direction: 1 }], sparse: true },
    {
      name: "idx_bizId_eventType",
      keys: [
        { field: "bizId", direction: 1 },
        { field: "eventType", direction: 1 },
      ],
    },
  ],
  [COLLECTIONS.WEAVER_ACCOUNTS]: [
    { name: "idx_payableBalanceFen", keys: [{ field: "payableBalanceFen", direction: -1 }] },
  ],
  [COLLECTIONS.STYLE_ENROLLMENTS]: [
    {
      name: "idx_skuCode_status",
      keys: [
        { field: "skuCode", direction: 1 },
        { field: "status", direction: 1 },
      ],
    },
    { name: "idx_weaverId_status", keys: [{ field: "weaverId", direction: 1 }, { field: "status", direction: 1 }] },
    {
      name: "idx_status_weaverId",
      keys: [
        { field: "status", direction: 1 },
        { field: "weaverId", direction: 1 },
      ],
    },
  ],
  [COLLECTIONS.SETTLEMENT_BATCHES]: [
    {
      name: "idx_status_createdAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "createdAt", direction: -1 },
      ],
    },
  ],
  [COLLECTIONS.NOTIFICATIONS]: [
    {
      name: "idx_userId_channel_status",
      keys: [
        { field: "userId", direction: 1 },
        { field: "channel", direction: 1 },
        { field: "status", direction: 1 },
      ],
    },
  ],
  [COLLECTIONS.AUDIT_LOG]: [
    {
      name: "idx_action_createdAt",
      keys: [
        { field: "action", direction: 1 },
        { field: "createdAt", direction: -1 },
      ],
    },
  ],
  [COLLECTIONS.CONFIG]: [{ name: "idx_updatedAt", keys: [{ field: "updatedAt", direction: -1 }] }],
};

export function validateIndexSpec() {
  const expected = new Set(ALL_COLLECTION_NAMES);
  const declared = Object.keys(CLOUD_INDEX_SPEC);
  const missing = [...expected].filter((c) => !(c in CLOUD_INDEX_SPEC));
  const unknown = declared.filter((c) => !expected.has(/** @type {any} */ (c)));
  if (missing.length > 0 || unknown.length > 0) {
    throw new Error(`Index spec mismatch: missing=[${missing.join(",")}] unknown=[${unknown.join(",")}]`);
  }

  let totalIndexes = 0;
  for (const [col, indexes] of Object.entries(CLOUD_INDEX_SPEC)) {
    const seenNames = new Set();
    for (const idx of indexes) {
      if (!idx.name || seenNames.has(idx.name)) {
        throw new Error(`Duplicate or empty index name in ${col}: ${idx.name}`);
      }
      seenNames.add(idx.name);
      if (!Array.isArray(idx.keys) || idx.keys.length === 0) {
        throw new Error(`Index ${col}.${idx.name} has empty keys`);
      }
      for (const k of idx.keys) {
        if (!k.field || (k.direction !== 1 && k.direction !== -1)) {
          throw new Error(`Invalid key in ${col}.${idx.name}: ${JSON.stringify(k)}`);
        }
      }
      totalIndexes++;
    }
  }

  return {
    ok: true,
    collectionCount: declared.length,
    totalIndexes,
  };
}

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

  let createdTables = 0;
  let existingTables = 0;
  let createdIndexes = 0;
  let existingIndexes = 0;

  const callTcbApi = (action, bodyObj) => {
    try {
      const out = execFileSync(
        tcbBin,
        ["api", "tcb", action, "--api-version", "2018-06-08", "--body", JSON.stringify(bodyObj)],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      return { ok: true, out };
    } catch (err) {
      const combined = `${err?.stdout ?? ""}\n${err?.stderr ?? ""}\n${err?.message ?? ""}`;
      return { ok: false, out: combined };
    }
  };

  for (const [tableName, indexes] of Object.entries(CLOUD_INDEX_SPEC)) {
    const createRes = callTcbApi("CreateTable", { EnvId: envId, TableName: tableName });
    if (createRes.ok) {
      createdTables++;
    } else if (/already exists|ResourceInUse|TableExist|exist/i.test(createRes.out)) {
      existingTables++;
    } else {
      throw new Error(`CreateTable(${tableName}) failed: ${createRes.out}`);
    }

    for (const idx of indexes) {
      // Sparse unique indexes on pgdoc/FlexDB can reject multiple documents lacking an optional field
      // unless sparse uniqueness is supported; default to non-unique index when `sparse: true` unless opted in.
      const isUnique = Boolean(idx.unique && (!idx.sparse || opts.includeSparseUnique));
      const idxRes = callTcbApi("UpdateTable", {
        EnvId: envId,
        TableName: tableName,
        CreateIndexes: [
          {
            IndexName: idx.name,
            MgoKeySchema: {
              MgoIsUnique: isUnique,
              MgoIndexKeys: idx.keys.map((k) => ({ Name: k.field, Direction: String(k.direction) })),
            },
          },
        ],
      });
      if (idxRes.ok) {
        createdIndexes++;
      } else if (/already exists|IndexExist|exist|duplicate/i.test(idxRes.out)) {
        existingIndexes++;
      } else {
        throw new Error(`UpdateTable(${tableName}.${idx.name}) failed: ${idxRes.out}`);
      }
    }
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
  };
}

const isCli = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));
if (isCli || process.argv.includes("--check")) {
  if (process.argv.includes("--apply")) {
    const idxFlag = process.argv.indexOf("--env-id");
    const envId = (idxFlag >= 0 ? process.argv[idxFlag + 1] : "") || process.env.WXTZ_TCB_ENV_ID || "";
    const result = applyIndexesToCloudBase({ envId });
    console.log(JSON.stringify(result, null, 2));
  } else {
    const summary = validateIndexSpec();
    console.log(`[check:indexes] OK — ${summary.collectionCount} collections, ${summary.totalIndexes} indexes verified.`);
  }
}
