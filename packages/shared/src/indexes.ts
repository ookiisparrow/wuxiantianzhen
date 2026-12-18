import { COLLECTIONS as C, type CollectionName } from "./collections.ts";

export interface CloudIndexKeyDef {
  readonly field: string;
  readonly direction: 1 | -1;
}

export interface CloudIndexDef {
  readonly name: string;
  readonly keys: readonly [CloudIndexKeyDef, ...CloudIndexKeyDef[]];
  readonly unique?: boolean;
  readonly sparse?: boolean;
}

export const CLOUD_INDEX_SPEC = {
  [C.USERS]: [
    { name: "uk_phone", keys: [{ field: "phone", direction: 1 }], unique: true },
    { name: "uk_buyerOpenid", keys: [{ field: "buyerOpenid", direction: 1 }], unique: true, sparse: true },
    { name: "uk_weaverOpenid", keys: [{ field: "weaverOpenid", direction: 1 }], unique: true, sparse: true },
    { name: "idx_unionid", keys: [{ field: "unionid", direction: 1 }], sparse: true },
    { name: "uk_weaverNo", keys: [{ field: "weaverNo", direction: 1 }], unique: true, sparse: true },
    { name: "idx_funnelStage", keys: [{ field: "funnelStage", direction: 1 }] },
    {
      name: "idx_pool_funnel_accepting",
      keys: [
        { field: "pool", direction: 1 },
        { field: "funnelStage", direction: 1 },
        { field: "acceptingOrders", direction: 1 },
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
    { name: "idx_doudianAddrSyncState", keys: [{ field: "doudianAddrSyncState", direction: 1 }], sparse: true },
  ],
  [C.ADDRESSES]: [
    { name: "idx_owner_type", keys: [{ field: "ownerUserId", direction: 1 }, { field: "type", direction: 1 }] },
    { name: "idx_type", keys: [{ field: "type", direction: 1 }] },
  ],
  [C.RECRUIT_FUNNEL]: [
    { name: "idx_stage_updatedAt", keys: [{ field: "stage", direction: 1 }, { field: "updatedAt", direction: -1 }] },
    { name: "idx_stage_starterKitStatus", keys: [{ field: "stage", direction: 1 }, { field: "starterKitStatus", direction: 1 }], sparse: true },
    { name: "idx_silentPool_stage", keys: [{ field: "silentPool", direction: 1 }, { field: "stage", direction: 1 }], sparse: true },
    { name: "idx_isDisqualified_compositeScore", keys: [{ field: "isDisqualified", direction: 1 }, { field: "compositeScore", direction: -1 }], sparse: true },
    { name: "idx_samplePickupTaskId", keys: [{ field: "samplePickupTaskId", direction: 1 }], sparse: true },
    { name: "idx_samplePickupOrderId", keys: [{ field: "samplePickupOrderId", direction: 1 }], sparse: true },
  ],
  [C.REVIEWERS]: [
    { name: "uk_username", keys: [{ field: "username", direction: 1 }], unique: true },
    { name: "idx_status_todayDate", keys: [{ field: "status", direction: 1 }, { field: "todayDate", direction: 1 }] },
    { name: "idx_status_createdAt", keys: [{ field: "status", direction: 1 }, { field: "createdAt", direction: 1 }] },
    { name: "idx_boundUserId", keys: [{ field: "boundUserId", direction: 1 }], sparse: true },
  ],
  [C.STYLES]: [
    { name: "idx_status", keys: [{ field: "status", direction: 1 }] },
  ],
  [C.PRODUCTS]: [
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
  [C.PATTERNS]: [
    { name: "idx_skuCode_status", keys: [{ field: "skuCode", direction: 1 }, { field: "status", direction: 1 }] },
    { name: "idx_status", keys: [{ field: "status", direction: 1 }] },
  ],
  [C.PATTERN_MODULES]: [
    { name: "idx_category_status", keys: [{ field: "category", direction: 1 }, { field: "status", direction: 1 }] },
    { name: "idx_status", keys: [{ field: "status", direction: 1 }] },
  ],
  [C.WEAVER_STOCK]: [
    { name: "idx_skuCode_availableQty", keys: [{ field: "skuCode", direction: 1 }, { field: "availableQty", direction: -1 }] },
    { name: "idx_availableQty_oldestCreatedAt", keys: [{ field: "availableQty", direction: 1 }, { field: "oldestCreatedAt", direction: 1 }] },
    { name: "idx_weaverId_reservedQty", keys: [{ field: "weaverId", direction: 1 }, { field: "reservedQty", direction: 1 }] },
    { name: "idx_reservedQty", keys: [{ field: "reservedQty", direction: 1 }] },
  ],
  [C.ORDERS]: [
    { name: "idx_buyer_createdAt", keys: [{ field: "buyerUserId", direction: 1 }, { field: "createdAt", direction: -1 }] },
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
    { name: "idx_status_createdAt", keys: [{ field: "status", direction: 1 }, { field: "createdAt", direction: -1 }] },
  ],
  [C.ORDER_PACKAGES]: [
    {
      name: "idx_status_pool_dispatchableAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "poolTarget", direction: 1 },
        { field: "dispatchableAt", direction: 1 },
      ],
    },
    { name: "idx_status_dispatchableAt", keys: [{ field: "status", direction: 1 }, { field: "dispatchableAt", direction: 1 }] },
    { name: "idx_status_queueSeq", keys: [{ field: "status", direction: 1 }, { field: "queueSeq", direction: 1 }] },
    { name: "idx_status_updatedAt", keys: [{ field: "status", direction: 1 }, { field: "updatedAt", direction: -1 }] },
    { name: "idx_status_dueAt", keys: [{ field: "status", direction: 1 }, { field: "dueAt", direction: 1 }], sparse: true },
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
    { name: "idx_status_settleEligibleAt", keys: [{ field: "status", direction: 1 }, { field: "settleEligibleAt", direction: 1 }] },
    {
      name: "idx_channel_mergeKey_status",
      keys: [
        { field: "channel", direction: 1 },
        { field: "mergeKey", direction: 1 },
        { field: "status", direction: 1 },
      ],
    },
    {
      name: "idx_channel_status_updatedAt",
      keys: [
        { field: "channel", direction: 1 },
        { field: "status", direction: 1 },
        { field: "updatedAt", direction: -1 },
      ],
    },
    { name: "idx_aftersaleState_updatedAt", keys: [{ field: "aftersaleState", direction: 1 }, { field: "updatedAt", direction: -1 }], sparse: true },
    { name: "idx_updatedAt", keys: [{ field: "updatedAt", direction: -1 }] },
    { name: "idx_orderIds", keys: [{ field: "orderIds", direction: 1 }] },
    { name: "idx_buyerUserId_createdAt", keys: [{ field: "buyerUserId", direction: 1 }, { field: "createdAt", direction: -1 }], sparse: true },
  ],
  [C.EXTERNAL_ORDER_INDEX]: [
    { name: "idx_packageId", keys: [{ field: "packageId", direction: 1 }] },
    { name: "idx_parentExternalOrderId", keys: [{ field: "parentExternalOrderId", direction: 1 }], sparse: true },
  ],
  [C.DISPATCH_OFFERS]: [
    { name: "idx_status_expireAt", keys: [{ field: "status", direction: 1 }, { field: "expireAt", direction: 1 }] },
    { name: "idx_weaverId_status", keys: [{ field: "weaverId", direction: 1 }, { field: "status", direction: 1 }] },
    { name: "idx_packageId", keys: [{ field: "packageId", direction: 1 }] },
  ],
  [C.PHOTO_REVIEWS]: [
    { name: "idx_status_slaDeadlineAt", keys: [{ field: "status", direction: 1 }, { field: "slaDeadlineAt", direction: 1 }] },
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
      name: "idx_targetId_scene_status",
      keys: [
        { field: "targetId", direction: 1 },
        { field: "scene", direction: 1 },
        { field: "status", direction: 1 },
      ],
    },
  ],
  [C.REVIEW_DECISIONS]: [
    { name: "idx_reviewId", keys: [{ field: "reviewId", direction: 1 }] },
    { name: "idx_reviewer_createdAt", keys: [{ field: "reviewerId", direction: 1 }, { field: "createdAt", direction: -1 }] },
  ],
  [C.SHIPMENTS]: [
    { name: "idx_packageId", keys: [{ field: "packageId", direction: 1 }] },
    { name: "idx_status_fulfillMode", keys: [{ field: "status", direction: 1 }, { field: "fulfillMode", direction: 1 }] },
    { name: "idx_trackingNo", keys: [{ field: "trackingNo", direction: 1 }], sparse: true },
    { name: "idx_kuaidi100TaskId", keys: [{ field: "kuaidi100TaskId", direction: 1 }], sparse: true },
    { name: "idx_kuaidi100OrderId", keys: [{ field: "kuaidi100OrderId", direction: 1 }], sparse: true },
    { name: "idx_wxShippingSyncStatus_status", keys: [{ field: "wxShippingSyncStatus", direction: 1 }, { field: "status", direction: 1 }], sparse: true },
    { name: "idx_voidedTrackingNos", keys: [{ field: "voidedTrackingNos", direction: 1 }], sparse: true },
    { name: "idx_shippingCostFen", keys: [{ field: "shippingCostFen", direction: 1 }], sparse: true },
    { name: "idx_updatedAt", keys: [{ field: "updatedAt", direction: -1 }] },
  ],
  [C.PAYMENTS]: [
    { name: "uk_wxTransactionId", keys: [{ field: "wxTransactionId", direction: 1 }], unique: true, sparse: true },
    { name: "uk_outTradeNo", keys: [{ field: "outTradeNo", direction: 1 }], unique: true },
    { name: "idx_buyer_status", keys: [{ field: "buyerUserId", direction: 1 }, { field: "status", direction: 1 }] },
  ],
  [C.REFUNDS]: [
    { name: "idx_status_createdAt", keys: [{ field: "status", direction: 1 }, { field: "createdAt", direction: -1 }] },
    { name: "idx_orderId", keys: [{ field: "orderId", direction: 1 }] },
    { name: "idx_packageId", keys: [{ field: "packageId", direction: 1 }] },
    { name: "idx_status_returnStationStatus", keys: [{ field: "status", direction: 1 }, { field: "returnStationStatus", direction: 1 }], sparse: true },
    { name: "idx_status_courierClaimStatus", keys: [{ field: "status", direction: 1 }, { field: "courierClaimStatus", direction: 1 }], sparse: true },
  ],
  [C.TICKETS]: [
    {
      name: "idx_status_role_createdAt",
      keys: [
        { field: "status", direction: 1 },
        { field: "role", direction: 1 },
        { field: "createdAt", direction: -1 },
      ],
    },
    { name: "idx_status_createdAt", keys: [{ field: "status", direction: 1 }, { field: "createdAt", direction: -1 }] },
    { name: "idx_status_updatedAt", keys: [{ field: "status", direction: 1 }, { field: "updatedAt", direction: -1 }] },
    { name: "idx_userId_createdAt", keys: [{ field: "userId", direction: 1 }, { field: "createdAt", direction: -1 }] },
    { name: "idx_userId", keys: [{ field: "userId", direction: 1 }] },
  ],
  [C.YARN_CATALOG]: [
    { name: "idx_status_isBase12", keys: [{ field: "status", direction: 1 }, { field: "isBase12", direction: 1 }] },
  ],
  [C.YARN_CLAIMS]: [
    { name: "idx_status_weekKey", keys: [{ field: "status", direction: 1 }, { field: "weekKey", direction: 1 }] },
    { name: "idx_weaverId_status", keys: [{ field: "weaverId", direction: 1 }, { field: "status", direction: 1 }] },
    { name: "idx_weaverId_createdAt", keys: [{ field: "weaverId", direction: 1 }, { field: "createdAt", direction: -1 }] },
    { name: "idx_exportBatchId", keys: [{ field: "exportBatchId", direction: 1 }], sparse: true },
  ],
  [C.BAG_STICKERS]: [
    { name: "idx_weaverId_status", keys: [{ field: "weaverId", direction: 1 }, { field: "status", direction: 1 }] },
    { name: "idx_status", keys: [{ field: "status", direction: 1 }] },
    { name: "idx_batchId", keys: [{ field: "batchId", direction: 1 }], sparse: true },
    { name: "idx_code", keys: [{ field: "code", direction: 1 }] },
  ],
  [C.LEDGER_ACCOUNTS]: [
    { name: "idx_category", keys: [{ field: "category", direction: 1 }] },
  ],
  [C.LEDGER_ENTRIES]: [
    { name: "idx_createdAt", keys: [{ field: "createdAt", direction: 1 }] },
    { name: "idx_payeeId_createdAt", keys: [{ field: "payeeId", direction: 1 }, { field: "createdAt", direction: -1 }] },
    { name: "idx_subAccountIds_createdAt", keys: [{ field: "subAccountIds", direction: 1 }, { field: "createdAt", direction: -1 }], sparse: true },
    { name: "idx_settlementBatchId", keys: [{ field: "settlementBatchId", direction: 1 }], sparse: true },
    { name: "idx_bizId_eventType", keys: [{ field: "bizId", direction: 1 }, { field: "eventType", direction: 1 }] },
  ],
  [C.WEAVER_ACCOUNTS]: [
    { name: "idx_payableBalanceFen", keys: [{ field: "payableBalanceFen", direction: -1 }] },
    { name: "uk_userId", keys: [{ field: "userId", direction: 1 }], unique: true, sparse: true },
  ],
  [C.STYLE_ENROLLMENTS]: [
    { name: "idx_skuCode_status", keys: [{ field: "skuCode", direction: 1 }, { field: "status", direction: 1 }] },
    { name: "idx_weaverId_status", keys: [{ field: "weaverId", direction: 1 }, { field: "status", direction: 1 }] },
  ],
  [C.SETTLEMENT_BATCHES]: [
    { name: "idx_status_createdAt", keys: [{ field: "status", direction: 1 }, { field: "createdAt", direction: -1 }] },
  ],
  [C.NOTIFICATIONS]: [
    {
      name: "idx_userId_channel_status",
      keys: [
        { field: "userId", direction: 1 },
        { field: "channel", direction: 1 },
        { field: "status", direction: 1 },
      ],
    },
    {
      name: "idx_channel_skuCode_status",
      keys: [
        { field: "channel", direction: 1 },
        { field: "skuCode", direction: 1 },
        { field: "status", direction: 1 },
      ],
      sparse: true,
    },
    {
      name: "idx_channel_scene_status_updatedAt",
      keys: [
        { field: "channel", direction: 1 },
        { field: "scene", direction: 1 },
        { field: "status", direction: 1 },
        { field: "updatedAt", direction: -1 },
      ],
    },
  ],
  [C.AUDIT_LOG]: [
    { name: "idx_createdAt", keys: [{ field: "createdAt", direction: -1 }] },
    { name: "idx_action_createdAt", keys: [{ field: "action", direction: 1 }, { field: "createdAt", direction: -1 }] },
  ],
  [C.CONFIG]: [
    { name: "idx_kind", keys: [{ field: "kind", direction: 1 }], sparse: true },
    { name: "idx_updatedAt", keys: [{ field: "updatedAt", direction: -1 }] },
  ],
} as const satisfies Record<CollectionName, readonly CloudIndexDef[]>;

export type IndexedFieldFor<C extends CollectionName> =
  "_id" | (typeof CLOUD_INDEX_SPEC)[C][number]["keys"][number]["field"];
