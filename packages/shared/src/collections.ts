const BASE_COLLECTIONS = {
  USERS: "users",
  ADDRESSES: "addresses",
  RECRUIT_FUNNEL: "recruitFunnel",
  REVIEWERS: "reviewers",

  STYLES: "styles",
  PRODUCTS: "products",
  PATTERNS: "patterns",
  PATTERN_MODULES: "patternModules",
  WEAVER_STOCK: "weaverStock",

  ORDERS: "orders",
  ORDER_PACKAGES: "orderPackages",
  EXTERNAL_ORDER_INDEX: "externalOrderIndex",
  DISPATCH_OFFERS: "dispatchOffers",
  PHOTO_REVIEWS: "photoReviews",
  REVIEW_DECISIONS: "reviewDecisions",
  SHIPMENTS: "shipments",

  PAYMENTS: "payments",
  REFUNDS: "refunds",
  TICKETS: "tickets",

  YARN_CATALOG: "yarnCatalog",
  YARN_CLAIMS: "yarnClaims",
  BAG_STICKERS: "bagStickers",
  LEDGER_ACCOUNTS: "ledgerAccounts",
  LEDGER_ENTRIES: "ledgerEntries",
  WEAVER_ACCOUNTS: "weaverAccounts",
  STYLE_ENROLLMENTS: "styleEnrollments",

  SETTLEMENT_BATCHES: "settlementBatches",
  NOTIFICATIONS: "notifications",
  AUDIT_LOG: "auditLog",
  CONFIG: "config",
} as const;

type CoreCollectionMap = typeof BASE_COLLECTIONS;

export type CollectionName = CoreCollectionMap[keyof CoreCollectionMap];

export const ALL_COLLECTION_NAMES: readonly CollectionName[] = Object.values(BASE_COLLECTIONS);

export const COLLECTIONS: CoreCollectionMap & { readonly SYSTEM_CONFIG: "config" } = Object.defineProperty(
  { ...BASE_COLLECTIONS },
  "SYSTEM_CONFIG",
  {
    value: "config",
    enumerable: false,
    writable: false,
    configurable: false,
  },
) as CoreCollectionMap & { readonly SYSTEM_CONFIG: "config" };
