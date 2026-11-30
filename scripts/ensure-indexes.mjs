#!/usr/bin/env node
/**
 * Authoritative 30-collection index specification for Tencent CloudBase (`docs/07` §3).
 * Zero hardcoded legacy `envId` — target `envId` is supplied via `WXTZ_TCB_ENV_ID` only when deploying.
 */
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
  ],
  [COLLECTIONS.VOLUNTEERS]: [
    {
      name: "idx_status_todayDate",
      keys: [
        { field: "status", direction: 1 },
        { field: "todayDate", direction: 1 },
      ],
    },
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
      name: "idx_weaver_status_queueSeq",
      keys: [
        { field: "assignedWeaverId", direction: 1 },
        { field: "status", direction: 1 },
        { field: "queueSeq", direction: 1 },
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
      ],
    },
  ],
  [COLLECTIONS.VOLUNTEER_VOTES]: [
    { name: "idx_reviewId", keys: [{ field: "reviewId", direction: 1 }] },
    {
      name: "idx_volunteer_createdAt",
      keys: [
        { field: "volunteerUserId", direction: 1 },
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
    { name: "idx_weaverId", keys: [{ field: "weaverId", direction: 1 }] },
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

const isCli = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));
if (isCli || process.argv.includes("--check")) {
  const summary = validateIndexSpec();
  console.log(`[check:indexes] OK — ${summary.collectionCount} collections, ${summary.totalIndexes} indexes verified.`);
}
