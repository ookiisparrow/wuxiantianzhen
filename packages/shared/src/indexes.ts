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

type KeyField<K extends string> = K extends `-${infer F}` ? F : K;

interface TypedCloudIndexDef<F extends string> {
  readonly name: string;
  readonly keys: readonly [
    { readonly field: F; readonly direction: 1 | -1 },
    ...{ readonly field: F; readonly direction: 1 | -1 }[],
  ];
  readonly unique?: boolean;
  readonly sparse?: boolean;
}

function mkIdx<const K extends readonly [string, ...string[]]>(
  name: string | undefined,
  keys: K,
  unique?: boolean,
  sparse?: boolean,
): TypedCloudIndexDef<KeyField<K[number]>> {
  const toKey = (k: string): { readonly field: KeyField<K[number]>; readonly direction: 1 | -1 } =>
    k.startsWith("-")
      ? { field: k.slice(1) as KeyField<K[number]>, direction: -1 }
      : { field: k as KeyField<K[number]>, direction: 1 };
  const [first, ...rest] = keys;
  const built = [toKey(first), ...rest.map(toKey)] as const;
  return {
    name: name ?? `${unique ? "uk_" : "idx_"}${built.map((k) => k.field).join("_")}`,
    keys: [built[0], ...built.slice(1)],
    ...(unique ? { unique: true } : {}),
    ...(sparse ? { sparse: true } : {}),
  };
}

const ix = <const K extends readonly [string, ...string[]]>(...keys: K) => mkIdx(undefined, keys);
const is = <const K extends readonly [string, ...string[]]>(...keys: K) => mkIdx(undefined, keys, false, true);
const iu = <const K extends readonly [string, ...string[]]>(...keys: K) => mkIdx(undefined, keys, true);
const ius = <const K extends readonly [string, ...string[]]>(...keys: K) => mkIdx(undefined, keys, true, true);
const ixn = <const K extends readonly [string, ...string[]]>(name: string, ...keys: K) => mkIdx(name, keys);

export const CLOUD_INDEX_SPEC = {
  [C.USERS]: [
    iu("phone"),
    ius("buyerOpenid"),
    ius("weaverOpenid"),
    is("unionid"),
    ius("weaverNo"),
    ix("funnelStage"),
    ixn("idx_pool_funnel_accepting", "pool", "funnelStage", "acceptingOrders"),
    ixn("idx_roles_funnel_accepting", "roles", "funnelStage", "acceptingOrders"),
    is("doudianAddrSyncState"),
  ],
  [C.ADDRESSES]: [
    ixn("idx_owner_type", "ownerUserId", "type"),
    ix("type"),
  ],
  [C.RECRUIT_FUNNEL]: [
    ix("stage", "-updatedAt"),
    is("stage", "starterKitStatus"),
    is("silentPool", "stage"),
    is("isDisqualified", "-compositeScore"),
    is("samplePickupTaskId"),
    is("samplePickupOrderId"),
  ],
  [C.REVIEWERS]: [
    iu("username"),
    ix("status", "todayDate"),
    ix("status", "createdAt"),
    ix("status", "createdAt", "_id"),
    is("boundUserId"),
  ],
  [C.STYLES]: [ix("status")],
  [C.PRODUCTS]: [
    ixn("idx_onSale_saleType_sort", "isOnSale", "saleType", "sortOrder"),
    ix("skuCode"),
  ],
  [C.PATTERNS]: [
    ix("skuCode", "status"),
    ix("status"),
  ],
  [C.PATTERN_MODULES]: [
    ix("category", "status"),
    ix("status"),
  ],
  [C.WEAVER_STOCK]: [
    ix("skuCode", "-availableQty"),
    ix("availableQty", "oldestCreatedAt"),
    ix("weaverId", "reservedQty"),
    ix("reservedQty"),
  ],
  [C.ORDERS]: [
    ixn("idx_buyer_createdAt", "buyerUserId", "-createdAt"),
    ixn("idx_buyer_createdAt_id", "buyerUserId", "-createdAt", "_id"),
    ix("channel", "status", "-createdAt"),
    ix("channel", "status", "createdAt", "_id"),
    ix("status", "-paidAt", "-createdAt"),
    ix("status", "-createdAt"),
  ],
  [C.ORDER_PACKAGES]: [
    ixn("idx_status_pool_dispatchableAt", "status", "poolTarget", "dispatchableAt"),
    ix("status", "dispatchableAt"),
    ix("status", "dispatchableAt", "_id"),
    ix("status", "queueSeq"),
    ix("status", "-updatedAt"),
    ixn("idx_status_updatedAt_asc_id", "status", "updatedAt", "_id"),
    is("status", "dueAt"),
    ixn("idx_weaver_status_queueSeq", "assignedWeaverId", "status", "queueSeq"),
    ixn("idx_weaver_status_updatedAt", "assignedWeaverId", "status", "-updatedAt"),
    ixn("idx_weaver_status_updatedAt_id", "assignedWeaverId", "status", "-updatedAt", "_id"),
    ix("status", "settleEligibleAt"),
    ix("status", "settleEligibleAt", "_id"),
    ix("channel", "mergeKey", "status"),
    ix("channel", "status", "-updatedAt"),
    is("aftersaleState", "-updatedAt"),
    is("aftersaleState", "-updatedAt", "_id"),
    ix("-updatedAt"),
    ix("orderIds"),
    is("buyerUserId", "-createdAt"),
  ],
  [C.EXTERNAL_ORDER_INDEX]: [
    ix("packageId"),
    is("parentExternalOrderId"),
  ],
  [C.DISPATCH_OFFERS]: [
    ix("status", "expireAt"),
    ix("weaverId", "status"),
    ix("packageId"),
  ],
  [C.PHOTO_REVIEWS]: [
    ix("status", "slaDeadlineAt"),
    ix("status", "scene", "createdAt"),
    ix("imageHashes"),
    ix("targetId", "scene", "status"),
  ],
  [C.REVIEW_DECISIONS]: [
    ix("reviewId"),
    ixn("idx_reviewer_createdAt", "reviewerId", "-createdAt"),
    ixn("idx_reviewer_createdAt_id", "reviewerId", "-createdAt", "_id"),
  ],
  [C.SHIPMENTS]: [
    ix("packageId"),
    ix("status", "fulfillMode"),
    ix("status", "fulfillMode", "updatedAt", "_id"),
    is("trackingNo"),
    is("kuaidi100TaskId"),
    is("kuaidi100OrderId"),
    is("wxShippingSyncStatus", "status"),
    is("wxShippingSyncStatus", "status", "updatedAt", "_id"),
    is("voidedTrackingNos"),
    is("shippingCostFen"),
    ixn("idx_fulfillMode_updatedAt_desc_id", "fulfillMode", "-updatedAt", "_id"),
    ix("-updatedAt"),
  ],
  [C.PAYMENTS]: [
    ius("wxTransactionId"),
    iu("outTradeNo"),
    ixn("idx_buyer_status", "buyerUserId", "status"),
  ],
  [C.REFUNDS]: [
    ix("status", "-createdAt"),
    ixn("idx_status_createdAt_asc_id", "status", "createdAt", "_id"),
    ix("orderId"),
    ix("packageId"),
    is("status", "returnStationStatus"),
    is("status", "courierClaimStatus"),
  ],
  [C.TICKETS]: [
    ix("status", "role", "-createdAt"),
    ix("status", "role", "-createdAt", "_id"),
    ix("status", "-createdAt"),
    ix("status", "-createdAt", "_id"),
    ix("status", "-updatedAt"),
    ix("status", "-updatedAt", "_id"),
    ix("userId", "-createdAt"),
    ix("userId", "-createdAt", "_id"),
    ix("userId"),
  ],
  [C.YARN_CATALOG]: [ix("status", "isBase12")],
  [C.YARN_CLAIMS]: [
    ix("status", "weekKey"),
    ix("weaverId", "status"),
    ix("weaverId", "-createdAt"),
    ix("weaverId", "-createdAt", "_id"),
    is("exportBatchId"),
  ],
  [C.BAG_STICKERS]: [
    ix("weaverId", "status"),
    ix("status"),
    is("batchId"),
    ix("code"),
  ],
  [C.LEDGER_ACCOUNTS]: [ix("category")],
  [C.LEDGER_ENTRIES]: [
    ix("createdAt"),
    ix("payeeId", "-createdAt"),
    is("subAccountIds", "-createdAt"),
    is("settlementBatchId"),
    ix("bizId", "eventType"),
  ],
  [C.WEAVER_ACCOUNTS]: [
    ix("-payableBalanceFen"),
    ius("userId"),
  ],
  [C.STYLE_ENROLLMENTS]: [
    ix("skuCode", "status"),
    ix("weaverId", "status"),
  ],
  [C.SETTLEMENT_BATCHES]: [
    ix("status", "-createdAt"),
    ix("status", "-createdAt", "_id"),
  ],
  [C.NOTIFICATIONS]: [
    ix("userId", "channel", "status"),
    is("channel", "skuCode", "status"),
    is("channel", "skuCode", "status", "updatedAt", "_id"),
    ix("channel", "scene", "status", "-updatedAt"),
    ix("channel", "scene", "status", "-updatedAt", "_id"),
  ],
  [C.AUDIT_LOG]: [
    ix("-createdAt"),
    ixn("idx_createdAt_desc_id", "-createdAt", "_id"),
    ix("action", "-createdAt"),
  ],
  [C.CONFIG]: [
    is("kind"),
    ix("-updatedAt"),
    ixn("idx_updatedAt_desc_id", "-updatedAt", "_id"),
  ],
} as const satisfies Record<CollectionName, readonly CloudIndexDef[]>;

export type IndexedFieldFor<C extends CollectionName> =
  "_id" | (typeof CLOUD_INDEX_SPEC)[C][number]["keys"][number]["field"];
