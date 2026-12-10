import crypto from "node:crypto";
import {
  AppError, COLLECTIONS, DAY_MS, DEFAULT_DOUDIAN_GOLDEN_TEMPLATE, ERROR_CODES, HOUR_MS, REGION_LABELS, ZERO_FEN, addFen,
  asNonNegativeFen, asPositiveFen, composeModularPatternAndBom, computeStyleMaterialCostFen,
  formatCstCompactYmd, formatDoudianAddressAlias, normalizeDoudianShopId, validateDoudianListingDraft,
  type AddressDoc, type BagStickerDoc, type DispatchOfferDoc, type DoudianAddrSyncState,
  type DoudianListingDraftSpec, type DoudianPublishAction, type DoudianShipMode, type Fen,
  type OrderPackageDoc, type PatternDoc, type PatternModuleDoc, type PatternStep, type PhotoReviewDoc, type ProductDoc,
  type ShipmentDoc, type StyleDoc, type StyleEnrollmentDoc, type SystemConfigDoc, type UserDoc, type WeaverStockDoc,
  type YarnBomEntry, type YarnCatalogDoc, type YarnPriceSpec, type RegionCode,
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../kit/address.ts";
import { assertNotSelfOrder, normalizeChinaMobilePhone } from "../kit/auth.ts";
import { runBounded } from "../kit/concurrency.ts";
import { DEFAULT_SETTINGS_VALUES, isHardProtectedConfigKey, mergeSystemConfig, readConfigValue } from "../kit/config.ts";
import { encryptBankCard } from "../kit/crypto.ts";
import { getManyByIds, type DbAdapter } from "../kit/db.ts";
import { countOccupiedDoudianShopSlots } from "../kit/doudian.ts";
import { evaluateWeaverPackageEligibility, type WeaverIneligibilityReason } from "../kit/eligibility.ts";
import { bagStickerId, dispatchOfferId, newPatternId, newProductId, newUserId, shipmentId, styleEnrollmentId, weaverStockId } from "../kit/ids.ts";
import { cancelPackageShipmentAndStickerTx } from "../kit/orderLifecycle.ts";
import {
  allowEmptyString, optionalBoundedInt, optionalNonNegativeInt, optionalString, optionalStringArray,
  requireArray, requireBoundedInt, requireEnum, requireNonNegativeInt, requirePlainObject,
  requirePositiveInt, requireString,
} from "../kit/parse.ts";
import { registerCancelledPackageToWeaverStock, releaseReservationsByDocIdsTx } from "../kit/stockLock.ts";
import { mustTransitionDoc } from "../kit/transition.ts";
import type { LogisticsPort } from "../ports/index.ts";

const LOCK1_IN_FLIGHT_DOUYIN_STATUSES: readonly OrderPackageDoc["status"][] = [
  "offered", "making", "photo_review", "awaiting_seal", "ready_to_ship", "manual_hold",
];
const MAX_DOUDIAN_SHOP_ACTIVE_SLOTS = 500;
const MAX_STICKER_BATCH_SIZE = 1000;
const STICKER_CONCURRENCY = 16;
const VALID_REGION_CODES = Object.keys(REGION_LABELS) as readonly RegionCode[];
const BAG_REPLENISH_PREFIX = "bag_sticker_replenish:";

const INELIGIBLE_REASON_MESSAGES: Readonly<Record<WeaverIneligibilityReason, string>> = {
  not_approved: "目标织女尚未通过准入转正",
  exiting_or_exited: "目标织女正在退出或已退出合作，不可派单",
  not_accepting_orders: "目标织女当前未开启接单开关",
  paused: "目标织女当前处于休假暂停期",
  penalty_paused: "目标织女当前处于惩罚停单期",
  stalled_head: "目标织女当前队首包裹处于停工待处理状态",
  low_credit_score: "目标织女信用分低于派单最低门槛",
  self_order: "禁止将买家本人的订单派给本人",
  doudian_ineligible: "目标织女不满足抖店直发条件（需 live 池、上门取件、地址已同步且店铺匹配）",
  missing_enrollment: "目标织女尚未通过该特殊款式的报名认证",
};

const requireFen = (v: unknown, field: string, mode: "positive" | "non_negative"): Fen =>
  mode === "positive" ? asPositiveFen(requirePositiveInt(v, field)) : asNonNegativeFen(requireNonNegativeInt(v, field));
const optionalNonNegFen = (v: unknown, field: string): Fen =>
  v === undefined ? ZERO_FEN : asNonNegativeFen(requireNonNegativeInt(v, field));
const optRawString = (v: unknown, field: string): string | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${field} 须为字符串`);
  return v;
};

function buildYarnPriceMap(
  yarnMap: ReadonlyMap<string, YarnCatalogDoc>,
  opts?: { requiredCodes?: readonly string[]; requireActive?: boolean },
): Record<string, YarnPriceSpec> {
  const catalog: Record<string, YarnPriceSpec> = {};
  if (opts?.requiredCodes) {
    for (const code of opts.requiredCodes) {
      const y = yarnMap.get(code);
      if (!y) throw new AppError(ERROR_CODES.NOT_FOUND, `BOM 引用的线材编码不存在：${code}`);
      if (opts.requireActive && y.status !== "active") {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `BOM 引用的线材非启用状态：${code} (${y.status})`);
      }
      catalog[y._id] = { unitWeightG: y.unitWeightG, unitCostFen: y.unitCostFen };
    }
    return catalog;
  }
  for (const [yId, y] of yarnMap) {
    if (y.unitWeightG > 0) catalog[yId] = { unitWeightG: y.unitWeightG, unitCostFen: y.unitCostFen };
  }
  return catalog;
}

function sanitizePatternSteps(steps: unknown, fieldPrefix: string): PatternStep[] {
  const list = requireArray(steps, fieldPrefix);
  if (list.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${fieldPrefix} 至少包含 1 步针法说明`);
  return list.map((raw, idx) => {
    const p = `${fieldPrefix}[${idx}]`;
    const s = requirePlainObject(raw, p);
    const stitchCount = optionalNonNegativeInt(s.stitchCount, `${p}.stitchCount`);
    const note = optRawString(s.note, `${p}.note`);
    const imageFileId = optRawString(s.imageFileId, `${p}.imageFileId`);
    const videoId = optRawString(s.videoId, `${p}.videoId`);
    return {
      rowNo: requirePositiveInt(s.rowNo, `${p}.rowNo`),
      text: requireString(s.text, `${p}.text`),
      ...(stitchCount !== undefined ? { stitchCount } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(imageFileId !== undefined ? { imageFileId } : {}),
      ...(videoId ? { videoId } : {}),
    };
  });
}

function sanitizeYarnBom(rawBom: unknown, allowEmpty: boolean): YarnBomEntry[] {
  if (rawBom === undefined || rawBom === null) {
    if (allowEmpty) return [];
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "款级线材克重 BOM 不能为空");
  }
  const list = requireArray(rawBom, "yarnBom");
  if (!allowEmpty && list.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "款级线材克重 BOM 不能为空");
  return list.map((raw, idx) => {
    const p = `yarnBom[${idx}]`;
    const b = requirePlainObject(raw, p);
    return {
      yarnCode: requireString(b.yarnCode, `${p}.yarnCode`),
      netWeightG: requirePositiveInt(b.netWeightG, `${p}.netWeightG`),
      ...(b.slotKey !== undefined ? { slotKey: requireString(b.slotKey, `${p}.slotKey`) } : {}),
    };
  });
}

export async function upsertYarnCatalogItem(
  db: DbAdapter,
  item: YarnCatalogDoc,
): Promise<YarnCatalogDoc & { impactedStyleIds: string[] }> {
  requirePlainObject(item, "item");
  const id = requireString(item._id, "_id");
  const itemType = requireEnum(item.itemType, "itemType", ["yarn", "accessory_kit", "material_pack"] as const);
  const status = requireEnum(item.status ?? "active", "status", ["active", "out_of_stock", "archived"] as const);
  const unitWeightG = requireNonNegativeInt(item.unitWeightG, "unitWeightG");
  if (itemType === "yarn" && unitWeightG <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "毛线单团克重须为正整数克");

  const packItems = item.packItems !== undefined
    ? requireArray(item.packItems, "packItems").map((pi, idx) => {
        const obj = requirePlainObject(pi, `packItems[${idx}]`);
        return { yarnCode: requireString(obj.yarnCode, `packItems[${idx}].yarnCode`), qty: requirePositiveInt(obj.qty, `packItems[${idx}].qty`) };
      })
    : undefined;

  const doc: YarnCatalogDoc = {
    _id: id, name: requireString(item.name, "name"), brand: allowEmptyString(item.brand, "brand", ""), itemType,
    isBase12: Boolean(item.isBase12), isMaterialPack: Boolean(item.isMaterialPack || itemType === "material_pack"),
    ...(packItems ? { packItems } : {}), unitWeightG,
    unitCostFen: requireFen(item.unitCostFen, "unitCostFen", status === "active" ? "positive" : "non_negative"),
    supplierId: optionalString(item.supplierId, "supplierId") ?? "SUP_JZH_MAIN",
    supplierSkuCode: requireString(item.supplierSkuCode, "supplierSkuCode"), status,
  };
  const prev = await db.get<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, id);
  await db.put(COLLECTIONS.YARN_CATALOG, doc);

  const impactedStyleIds: string[] = [];
  if (prev && doc.unitCostFen > prev.unitCostFen) {
    const candidateStyles = await db.findWhere<StyleDoc>(
      COLLECTIONS.STYLES, { status: { $in: ["active", "draft"] } }, (s) => s.yarnBom.some((b) => b.yarnCode === id),
    );
    if (candidateStyles.length > 0) {
      const yarnMap = await getManyByIds<YarnCatalogDoc>(
        db, COLLECTIONS.YARN_CATALOG, candidateStyles.flatMap((st) => st.yarnBom.map((b) => b.yarnCode)),
      );
      const catalog = buildYarnPriceMap(yarnMap);
      for (const st of candidateStyles) {
        if (!st.yarnBom.every((b) => Object.hasOwn(catalog, b.yarnCode))) continue;
        if (computeStyleMaterialCostFen(st.yarnBom, catalog, st.wasteRateBp, st.extraAccessoryCostFen) > st.yarnPoolAccrualFen) {
          impactedStyleIds.push(st._id);
        }
      }
    }
  }
  return { ...doc, impactedStyleIds };
}

export async function upsertPatternModule(
  db: DbAdapter,
  mod: Omit<PatternModuleDoc, "updatedAt" | "extraAccessoryCostFen"> & { extraAccessoryCostFen?: number | Fen },
  nowUtcMs: number = Date.now(),
): Promise<PatternModuleDoc> {
  requirePlainObject(mod, "mod");
  const yarnBom = sanitizeYarnBom(mod.yarnBom, true);
  const doc: PatternModuleDoc = {
    _id: requireString(mod._id, "_id"), name: requireString(mod.name, "name"),
    category: requireEnum(mod.category, "category", ["body", "head", "outfit", "accessory", "joint"] as const),
    standardMin: requirePositiveInt(mod.standardMin, "standardMin"), yarnBom,
    extraAccessoryCostFen: optionalNonNegFen(mod.extraAccessoryCostFen, "extraAccessoryCostFen"),
    steps: sanitizePatternSteps(mod.steps, "图解部件 steps"),
    authorUserId: optionalString(mod.authorUserId, "authorUserId") ?? "usr_admin",
    status: requireEnum(mod.status ?? "approved", "status", ["draft", "approved", "archived"] as const),
    updatedAt: nowUtcMs,
  };
  if (yarnBom.length > 0) {
    const yarnMap = await getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, yarnBom.map((b) => b.yarnCode));
    for (const entry of yarnBom) {
      if (!yarnMap.has(entry.yarnCode)) throw new AppError(ERROR_CODES.NOT_FOUND, `图解部件 BOM 引用的线材编码不存在：${entry.yarnCode}`);
    }
  }
  await db.put(COLLECTIONS.PATTERN_MODULES, doc);
  return doc;
}

export async function upsertPattern(
  db: DbAdapter,
  pat: Omit<PatternDoc, "_id" | "updatedAt" | "version" | "parts"> & {
    _id?: string; version?: number; parts?: PatternDoc["parts"];
    colorSlotOverridesByModule?: Record<string, Record<string, string>>;
  },
  nowUtcMs: number = Date.now(),
): Promise<PatternDoc> {
  requirePlainObject(pat, "pat");
  const id = pat._id !== undefined ? requireString(pat._id, "_id") : newPatternId();
  const skuCode = requireString(pat.skuCode, "skuCode");
  const version = requirePositiveInt(pat.version ?? 1, "version");
  const status = requireEnum(pat.status ?? "approved", "status", ["draft", "approved"] as const);

  if (status === "draft") {
    const activeStyles = await db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: "active" }, (s) => s.patternId === id, { limit: 1 });
    if (activeStyles.length > 0) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `图解 ${id} 正被在售款式 (${activeStyles[0]!._id}) 引用，禁止降级为草稿`);
    }
  }

  let resolvedParts: PatternDoc["parts"] = pat.parts !== undefined && pat.parts !== null
    ? requireArray(pat.parts, "parts").map((raw, idx) => {
        const obj = requirePlainObject(raw, `parts[${idx}]`);
        const moduleId = optionalString(obj.moduleId, `parts[${idx}].moduleId`);
        return { partName: requireString(obj.partName, `parts[${idx}].partName`), ...(moduleId ? { moduleId } : {}), steps: sanitizePatternSteps(obj.steps, `parts[${idx}].steps`) };
      })
    : [];

  const sourceModuleIds = pat.sourceModuleIds !== undefined ? optionalStringArray(pat.sourceModuleIds, "sourceModuleIds") : undefined;
  if (sourceModuleIds && sourceModuleIds.length > 0) {
    const modMap = await getManyByIds<PatternModuleDoc>(db, COLLECTIONS.PATTERN_MODULES, sourceModuleIds);
    const selections: Array<{ module: PatternModuleDoc; colorSlotOverrides?: Record<string, string> }> = [];
    const neededYarnCodes: string[] = [];
    for (const modId of sourceModuleIds) {
      const mod = modMap.get(modId);
      if (!mod) throw new AppError(ERROR_CODES.NOT_FOUND, `未找到图解部件模块：${modId}`);
      if (status === "approved" && mod.status !== "approved") {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `已审核图解引用的部件模块尚未通过审核：${modId}`);
      }
      const overrides = pat.colorSlotOverridesByModule?.[modId];
      selections.push({ module: mod, colorSlotOverrides: overrides });
      for (const entry of mod.yarnBom) neededYarnCodes.push((entry.slotKey && overrides?.[entry.slotKey]) || entry.yarnCode);
    }
    if (resolvedParts.length === 0) {
      const yarnMap = await getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, neededYarnCodes);
      resolvedParts = composeModularPatternAndBom(selections, buildYarnPriceMap(yarnMap)).assembledParts;
    }
  }
  if (resolvedParts.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "歌词式图解必须包含至少 1 个部位步骤或可拼装模块");

  const copyrightDocId = optionalString(pat.copyrightDocId, "copyrightDocId");
  const doc: PatternDoc = {
    _id: id, skuCode, version, ...(sourceModuleIds ? { sourceModuleIds } : {}), parts: resolvedParts,
    authorUserId: optionalString(pat.authorUserId, "authorUserId") ?? "usr_admin",
    ...(copyrightDocId ? { copyrightDocId } : {}), status, updatedAt: nowUtcMs,
  };
  await db.put(COLLECTIONS.PATTERNS, doc);
  return doc;
}

export interface UpsertStyleInput
  extends Pick<StyleDoc, "name" | "standardMin" | "patternId" | "yarnBom">,
    Partial<Omit<StyleDoc, "_id" | "name" | "standardMin" | "patternId" | "yarnBom" | "materialCostFen" | "yarnPoolAccrualFen" | "craftFeeFen" | "extraAccessoryCostFen" | "weaverShipShareFen" | "royaltyFen" | "creatorQcFeeFen">> {
  _id?: string;
  skuCode?: string;
  yarnPoolAccrualFen: number | Fen;
  craftFeeFen: number | Fen;
  extraAccessoryCostFen?: number | Fen;
  weaverShipShareFen?: number | Fen;
  royaltyFen?: number | Fen;
  creatorQcFeeFen?: number | Fen;
}

/** Upserts a `StyleDoc` after computing exact BOM `materialCostFen` and enforcing `yarnPoolAccrualFen >= materialCostFen`. */
export async function upsertStyleWithBom(db: DbAdapter, input: UpsertStyleInput): Promise<StyleDoc> {
  requirePlainObject(input, "input");
  const skuCode = requireString(input._id ?? input.skuCode, "skuCode");
  const name = requireString(input.name, "name");
  const patternId = requireString(input.patternId, "patternId");
  const standardMin = requirePositiveInt(input.standardMin, "standardMin");
  const yarnBom = sanitizeYarnBom(input.yarnBom, false);
  const riskClass = requireEnum(input.riskClass ?? "core", "riskClass", ["core", "trial"] as const);
  const ownerType = requireEnum(input.ownerType ?? "platform", "ownerType", ["platform", "creator"] as const);
  const creatorUserId = optionalString(input.creatorUserId, "creatorUserId");
  if (ownerType === "creator" && !creatorUserId) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "创作者归属款式 (ownerType=creator) 须指定 creatorUserId");
  }
  const qcOwner = requireEnum(input.qcOwner ?? "reviewer_or_admin", "qcOwner", ["reviewer_or_admin", "creator_led"] as const);
  const status = requireEnum(input.status ?? "active", "status", ["draft", "active", "archived"] as const);
  const trafficCommissionBp = requireBoundedInt(input.trafficCommissionBp ?? 0, "trafficCommissionBp", 0, 10000);
  const enrollmentQuota = optionalNonNegativeInt(input.enrollmentQuota, "enrollmentQuota");
  const enrollmentMinOrderCount = optionalNonNegativeInt(input.enrollmentMinOrderCount, "enrollmentMinOrderCount");
  const yarnCodes = yarnBom.map((b) => b.yarnCode);

  const [patternDoc, yarnMap, existingStyle] = await Promise.all([
    db.get<PatternDoc>(COLLECTIONS.PATTERNS, patternId),
    getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, yarnCodes),
    db.get<StyleDoc>(COLLECTIONS.STYLES, skuCode),
  ]);
  if (!patternDoc) throw new AppError(ERROR_CODES.NOT_FOUND, `关联图解不存在：${patternId}`);
  if (patternDoc.skuCode !== skuCode) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `关联图解 ${patternId} 绑定款号 (${patternDoc.skuCode}) 与当前款号 (${skuCode}) 不一致`);
  }
  if (status === "active" && patternDoc.status !== "approved") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `上架款式关联的图解尚未审核通过：${patternId}`);
  }

  const catalogMap = buildYarnPriceMap(yarnMap, { requiredCodes: yarnCodes, requireActive: status !== "archived" });
  const wasteRateBp = input.wasteRateBp ?? 1000;
  const extraAccessoryCostFen = optionalNonNegFen(input.extraAccessoryCostFen, "extraAccessoryCostFen");
  const materialCostFen = computeStyleMaterialCostFen(yarnBom, catalogMap, wasteRateBp, extraAccessoryCostFen);
  const yarnPoolAccrualFen = requireFen(input.yarnPoolAccrualFen, "yarnPoolAccrualFen", "non_negative");
  if (yarnPoolAccrualFen < materialCostFen) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `线材池计提(${yarnPoolAccrualFen}分)不得低于BOM核算材料成本(${materialCostFen}分)，严防线材池亏空`, { yarnPoolAccrualFen, materialCostFen });
  }
  const craftFeeFen = requireFen(input.craftFeeFen, "craftFeeFen", "positive");
  const weaverShipShareFen = optionalNonNegFen(input.weaverShipShareFen, "weaverShipShareFen");
  if (weaverShipShareFen > craftFeeFen) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "织女分摊邮费不得超过单件纯工价");

  const doudianProductId =
    input.doudianProductId !== undefined
      ? optionalString(input.doudianProductId, "doudianProductId", 64)
      : existingStyle?.doudianProductId;
  const autoSyncDoudianStock =
    input.autoSyncDoudianStock !== undefined
      ? Boolean(input.autoSyncDoudianStock)
      : existingStyle?.autoSyncDoudianStock;

  const doc: StyleDoc = {
    _id: skuCode, name, riskClass, standardMin, patternId, yarnBom, wasteRateBp,
    extraAccessoryCostFen, materialCostFen, yarnPoolAccrualFen, craftFeeFen, weaverShipShareFen,
    ownerType, creatorUserId, tutorialVideoUrl: optionalString(input.tutorialVideoUrl, "tutorialVideoUrl"),
    qcOwner, royaltyFen: optionalNonNegFen(input.royaltyFen, "royaltyFen"),
    creatorQcFeeFen: optionalNonNegFen(input.creatorQcFeeFen, "creatorQcFeeFen"),
    trafficCommissionBp, requiresEnrollment: Boolean(input.requiresEnrollment),
    enrollmentQuota, enrollmentMinOrderCount, licenseDocId: optionalString(input.licenseDocId, "licenseDocId"),
    ...(doudianProductId ? { doudianProductId } : {}),
    ...(autoSyncDoudianStock !== undefined ? { autoSyncDoudianStock } : {}),
    status,
  };
  await db.transaction(async (tx) => {
    await tx.put(COLLECTIONS.STYLES, doc);
    if (status === "archived" && !skuCode.endsWith("-CUST")) {
      const custStyle = await tx.get<StyleDoc>(COLLECTIONS.STYLES, `${skuCode}-CUST`);
      if (custStyle && custStyle.status !== "archived") {
        await tx.put(COLLECTIONS.STYLES, { ...custStyle, status: "archived" });
      }
    }
  });
  return doc;
}

/** Atomically binds a Doudian product_id and/or autoSyncDoudianStock whitelist flag on an existing StyleDoc. */
export async function bindStyleDoudianProduct(
  db: DbAdapter,
  params: { skuCode: string; doudianProductId?: string; autoSyncDoudianStock?: boolean },
): Promise<StyleDoc> {
  const skuCode = requireString(params.skuCode, "skuCode", 64);
  const nextProductId =
    params.doudianProductId !== undefined ? optionalString(params.doudianProductId, "doudianProductId", 64) : undefined;
  const hasAutoSync = params.autoSyncDoudianStock !== undefined;
  if (params.doudianProductId === undefined && !hasAutoSync) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "至少需要提供 doudianProductId 或 autoSyncDoudianStock 之一");
  }
  const existing = await db.get<StyleDoc>(COLLECTIONS.STYLES, skuCode);
  if (!existing) throw new AppError(ERROR_CODES.NOT_FOUND, `未找到款式主数据：${skuCode}`);
  const upd = await db.atomicUpdate<StyleDoc>(
    COLLECTIONS.STYLES,
    skuCode,
    () => true,
    (cur) => {
      const next: StyleDoc = { ...cur };
      if (params.doudianProductId !== undefined) {
        if (nextProductId) next.doudianProductId = nextProductId;
        else delete next.doudianProductId;
      }
      if (hasAutoSync) next.autoSyncDoudianStock = Boolean(params.autoSyncDoudianStock);
      return next;
    },
  );
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, `款式 ${skuCode} 绑定抖店商品并发冲突`);
  return upd.doc;
}

export interface UpsertProductInput
  extends Pick<ProductDoc, "skuCode" | "saleType" | "title">,
    Partial<Omit<ProductDoc, "skuCode" | "saleType" | "title" | "priceFen" | "buyerShipFeeFen" | "updatedAt">> {
  priceFen: number | Fen;
  buyerShipFeeFen?: number | Fen;
}

export async function upsertProduct(
  db: DbAdapter,
  input: UpsertProductInput,
  nowUtcMs: number = Date.now(),
): Promise<ProductDoc> {
  requirePlainObject(input, "input");
  const skuCode = requireString(input.skuCode, "skuCode");
  const title = requireString(input.title, "title");
  const saleType = requireEnum(input.saleType ?? "made_to_order", "saleType", ["made_to_order", "ready_stock"] as const);
  const priceFen = requireFen(input.priceFen, "priceFen", "positive");
  const buyerShipFeeFen = optionalNonNegFen(input.buyerShipFeeFen, "buyerShipFeeFen");
  const coverFileIds = optionalStringArray(input.coverFileIds, "coverFileIds");
  const detailFileIds = optionalStringArray(input.detailFileIds, "detailFileIds");

  const style = await db.get<StyleDoc>(COLLECTIONS.STYLES, skuCode);
  if (!style) throw new AppError(ERROR_CODES.NOT_FOUND, `未找到关联款式主数据：${skuCode}`);
  const isOnSale = input.isOnSale ?? true;
  if (isOnSale && style.status !== "active") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `关联款式 ${skuCode} 当前状态为 ${style.status}，非启用款式禁止上架销售`);
  }
  const minFloorFen = addFen(style.craftFeeFen, style.yarnPoolAccrualFen);
  if (priceFen < minFloorFen) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `商品售价 (${priceFen} 分) 不得低于单件纯工价与线材池计提之和 (${minFloorFen} 分)，严防错标价亏损`, { priceFen, minFloorFen });
  }

  const id = input._id !== undefined ? requireString(input._id, "_id") : newProductId();
  const doc: ProductDoc = {
    _id: id, skuCode, saleType, title, coverFileIds, detailFileIds, priceFen, buyerShipFeeFen,
    etaText: optionalString(input.etaText, "etaText") ?? (saleType === "ready_stock" ? "现货 48 小时内发出" : "下单后 3–5 天内发出"),
    sortOrder: typeof input.sortOrder === "number" && Number.isInteger(input.sortOrder) ? input.sortOrder : 10,
    isOnSale, updatedAt: nowUtcMs,
  };
  await db.put(COLLECTIONS.PRODUCTS, doc);
  return doc;
}

function escapeCsvCell(val: string | number): string {
  if (typeof val === "number") return String(val);
  const raw = String(val ?? "");
  let safe = /^\s*[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  safe = safe.replace(/(\r?\n)(\s*[=+\-@])/g, "$1'$2");
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function buildBagStickerCsv(codes: readonly string[], weaverNo: string, weaverId: string, batchId: string): string {
  const lines = ["code,weaverNo,weaverId,batchId"];
  for (const code of codes) {
    lines.push([code, weaverNo, weaverId, batchId].map(escapeCsvCell).join(","));
  }
  return lines.join("\n");
}

export interface BagStickerBatchResult {
  batchId: string;
  weaverId: string;
  weaverNo: string;
  createdCount: number;
  skippedCount: number;
  codes: string[];
  csvContent: string;
}

export async function generateBagStickerBatch(
  db: DbAdapter,
  params: { weaverId: string; batchId?: string; codes?: readonly string[]; qty?: number; nowUtcMs?: number },
): Promise<BagStickerBatchResult> {
  const weaverId = requireString(params.weaverId, "weaverId");
  const weaver = await db.get<UserDoc>(COLLECTIONS.USERS, weaverId);
  if (!weaver) throw new AppError(ERROR_CODES.NOT_FOUND, `织女不存在：${weaverId}`);
  const weaverNo = weaver.weaverNo ?? weaver._id;

  if (params.codes !== undefined) {
    const batchId = requireString(params.batchId, "batchId");
    const rawCodes = requireArray(params.codes, "codes", MAX_STICKER_BATCH_SIZE);
    if (rawCodes.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "批次号与袋码列表不能为空");

    const uniqueCodes: string[] = [];
    const seen = new Set<string>();
    let skippedCount = 0;
    for (const raw of rawCodes) {
      const code = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
      if (!code) continue;
      if (seen.has(code)) { skippedCount++; continue; }
      seen.add(code);
      uniqueCodes.push(code);
    }
    if (uniqueCodes.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "袋码列表中不含有效非空编码");

    const existingMap = await getManyByIds<BagStickerDoc>(db, COLLECTIONS.BAG_STICKERS, uniqueCodes.map(bagStickerId));
    const conflictingCodes: string[] = [];
    const codesToInsert: string[] = [];
    for (const code of uniqueCodes) {
      const existing = existingMap.get(bagStickerId(code));
      if (!existing) codesToInsert.push(code);
      else if (existing.weaverId !== weaverId) conflictingCodes.push(code);
      else skippedCount++;
    }
    if (conflictingCodes.length > 0) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, `存在已归属其他织女的袋码，拒绝覆盖或静默跳过：${conflictingCodes.slice(0, 5).join(", ")}`, { conflictingCodes });
    }

    let createdCount = 0;
    await runBounded(codesToInsert, STICKER_CONCURRENCY, async (code) => {
      const id = bagStickerId(code);
      if ((await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { _id: id, code, weaverId, batchId, status: "unused", version: 1 })).inserted) {
        createdCount++;
        return;
      }
      const raced = await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, id);
      if (raced && raced.weaverId !== weaverId) throw new AppError(ERROR_CODES.CAS_CONFLICT, `袋码 ${code} 并发归属冲突（已归属其他织女）`);
      skippedCount++;
    });
    return {
      batchId, weaverId, weaverNo, createdCount, skippedCount, codes: uniqueCodes,
      csvContent: buildBagStickerCsv(uniqueCodes, weaverNo, weaverId, batchId),
    };
  }

  if (params.qty === undefined) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请提供袋码列表 codes 或自动生成数量 qty (1-1000)");
  }

  const qty = requireBoundedInt(params.qty, "qty", 1, MAX_STICKER_BATCH_SIZE);
  const now = params.nowUtcMs ?? Date.now();
  const yymmdd = formatCstCompactYmd(now).slice(2);
  const weaverPrefix = weaverNo.toUpperCase().replace(/[^A-Z0-9_-]/g, "") || "WVR";
  const batchId = optionalString(params.batchId, "batchId", 80) ?? `BAG_${yymmdd}_${weaverPrefix}_${crypto.randomBytes(2).toString("hex").toUpperCase()}`;

  const existingWeaverStickers = await db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId });
  const dayPrefix = `${weaverPrefix}-B${yymmdd}-`;
  let maxSeq = 0;
  for (const s of existingWeaverStickers) {
    if (!s.code.startsWith(dayPrefix)) continue;
    const tail = s.code.slice(dayPrefix.length);
    const seqMatch = /^(\d+)/.exec(tail);
    if (seqMatch) {
      const n = Number(seqMatch[1]);
      if (Number.isSafeInteger(n) && n > maxSeq) maxSeq = n;
    }
  }

  const slots = Array.from({ length: qty }, (_, i) => maxSeq + 1 + i);
  const createdBySlot: string[] = new Array(qty);
  await runBounded(slots, STICKER_CONCURRENCY, async (seq, idx) => {
    const baseCode = `${dayPrefix}${String(seq).padStart(3, "0")}`;
    let candidate = baseCode;
    for (let attempt = 0; attempt < 10; attempt++) {
      const id = bagStickerId(candidate);
      if ((await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { _id: id, code: candidate, weaverId, batchId, status: "unused", version: 1 })).inserted) {
        createdBySlot[idx] = candidate;
        return;
      }
      candidate = `${baseCode}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    }
    throw new AppError(ERROR_CODES.CAS_CONFLICT, `自动生成袋码发生连续编号冲突，请重试`);
  });

  const codes = createdBySlot.filter((c): c is string => typeof c === "string" && c.length > 0);
  return {
    batchId, weaverId, weaverNo, createdCount: codes.length, skippedCount: 0, codes,
    csvContent: buildBagStickerCsv(codes, weaverNo, weaverId, batchId),
  };
}

export interface BagStickerReplenishRecord {
  weaverId: string;
  weaverNo: string;
  mode: "solo" | "yarn";
  qty: number;
  batchId: string;
  idempotencyKey?: string;
  remainingBefore: number;
  unusedCountAfter: number;
  replenishedAt: number;
  operatorId: string;
  note: string;
}

export interface BagStickerLowStockItem {
  weaverId: string;
  weaverNo: string;
  realName: string;
  region: string;
  remainingCount: number;
  status: "pending" | "sent";
  replenishMode?: "solo" | "yarn";
  replenishQty?: number;
  replenishBatchId?: string;
  replenishedAt?: number;
  note: string;
}

export interface BagStickerInventorySnapshot {
  bagStockTotal: number;
  lowStockThreshold: number;
  weavers: Array<{
    weaverId: string;
    weaverNo: string;
    realName: string;
    region: string;
    unusedCount: number;
  }>;
  lowStockQueue: BagStickerLowStockItem[];
}

export async function listBagStickerInventoryAndLowStock(
  db: DbAdapter,
  opts?: { threshold?: number; nowUtcMs?: number },
): Promise<BagStickerInventorySnapshot> {
  const threshold = opts?.threshold ?? DEFAULT_SETTINGS_VALUES.bagStickers.lowStockThreshold;
  const now = opts?.nowUtcMs ?? Date.now();

  const [unusedStickers, approvedWeavers, replenishDocs] = await Promise.all([
    db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { status: "unused" }),
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver", funnelStage: "approved" }),
    db.findWhere<SystemConfigDoc>(COLLECTIONS.CONFIG, { kind: "bag_sticker_replenish" }, (d) => d._id.startsWith(BAG_REPLENISH_PREFIX)),
  ]);

  const activeWeavers = approvedWeavers.filter((w) => w.exitStatus !== "exited");
  const unusedByWeaver = new Map<string, number>();
  for (const s of unusedStickers) {
    unusedByWeaver.set(s.weaverId, (unusedByWeaver.get(s.weaverId) ?? 0) + 1);
  }

  const replenishByWeaver = new Map<string, Partial<BagStickerReplenishRecord>>();
  for (const doc of replenishDocs) {
    const wId = readConfigValue<string>(doc, "weaverId", doc._id.slice(BAG_REPLENISH_PREFIX.length));
    if (!wId) continue;
    replenishByWeaver.set(wId, {
      weaverId: wId,
      weaverNo: readConfigValue<string | undefined>(doc, "weaverNo", undefined),
      mode: readConfigValue<"solo" | "yarn" | undefined>(doc, "mode", undefined),
      qty: readConfigValue<number | undefined>(doc, "qty", undefined),
      batchId: readConfigValue<string | undefined>(doc, "batchId", undefined),
      remainingBefore: readConfigValue<number | undefined>(doc, "remainingBefore", undefined),
      unusedCountAfter: readConfigValue<number | undefined>(doc, "unusedCountAfter", undefined),
      replenishedAt: readConfigValue<number | undefined>(doc, "replenishedAt", undefined),
      operatorId: readConfigValue<string | undefined>(doc, "operatorId", undefined),
      note: readConfigValue<string | undefined>(doc, "note", undefined),
    });
  }

  const weavers = activeWeavers
    .map((w) => ({
      weaverId: w._id,
      weaverNo: w.weaverNo ?? w._id,
      realName: w.realName || w.nickname || w.weaverNo || w._id,
      region: w.regionCode ? (REGION_LABELS[w.regionCode] ?? w.regionCode) : (w.cityQuotaKey?.split("-")[0] || "未分区"),
      unusedCount: unusedByWeaver.get(w._id) ?? 0,
    }))
    .sort((a, b) => a.weaverNo.localeCompare(b.weaverNo));

  const lowStockQueue: BagStickerLowStockItem[] = [];
  for (const w of weavers) {
    const rep = replenishByWeaver.get(w.weaverId);
    const repAt = typeof rep?.replenishedAt === "number" ? rep.replenishedAt : undefined;
    const repMode = rep?.mode === "solo" || rep?.mode === "yarn" ? rep.mode : undefined;
    const repWindowMs = repMode === "yarn" ? 7 * DAY_MS : 14 * DAY_MS;
    const withinWindow = repAt !== undefined && repAt >= now - repWindowMs;
    const repAfter = typeof rep?.unusedCountAfter === "number" ? rep.unusedCountAfter : undefined;
    const consumedBackBelowThreshold =
      w.unusedCount < threshold && repAfter !== undefined && w.unusedCount < repAfter;
    const isSent = Boolean(withinWindow && repMode && !consumedBackBelowThreshold);

    if (w.unusedCount < threshold || isSent) {
      lowStockQueue.push({
        weaverId: w.weaverId,
        weaverNo: w.weaverNo,
        realName: w.realName,
        region: w.region,
        remainingCount: w.unusedCount,
        status: isSent ? "sent" : "pending",
        ...(repMode ? { replenishMode: repMode } : {}),
        ...(typeof rep?.qty === "number" ? { replenishQty: rep.qty } : {}),
        ...(rep?.batchId ? { replenishBatchId: rep.batchId } : {}),
        ...(repAt !== undefined ? { replenishedAt: repAt } : {}),
        note: isSent
          ? (rep?.note || (repMode === "yarn"
              ? `已安排随本周毛线合并补寄 ${rep?.qty ?? DEFAULT_SETTINGS_VALUES.bagStickers.defaultReplenishQty} 枚（批次 ${rep?.batchId ?? ""}）`
              : `已安排异地独立补寄 ${rep?.qty ?? DEFAULT_SETTINGS_VALUES.bagStickers.defaultReplenishQty} 枚（批次 ${rep?.batchId ?? ""}）`))
          : `当前仅剩 ${w.unusedCount} 枚未使用袋码（低于 ${threshold} 枚预警线），请安排补寄`,
      });
    }
  }

  lowStockQueue.sort((a, b) => {
    if (a.status !== b.status) return a.status === "pending" ? -1 : 1;
    if (a.status === "pending") return a.remainingCount - b.remainingCount || a.weaverNo.localeCompare(b.weaverNo);
    return (b.replenishedAt ?? 0) - (a.replenishedAt ?? 0);
  });

  return {
    bagStockTotal: unusedStickers.length,
    lowStockThreshold: threshold,
    weavers,
    lowStockQueue,
  };
}

const BAG_REPLENISH_RAPID_DEDUP_MS = 30_000;

async function buildBagStickerReplenishReplay(
  db: DbAdapter,
  params: { weaverId: string; weaverNo: string; mode: "solo" | "yarn"; qty: number; batchId: string },
) {
  const [batchStickers, unusedStickers] = await Promise.all([
    db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: params.weaverId, batchId: params.batchId }),
    db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: params.weaverId, status: "unused" }),
  ]);
  const codes = batchStickers.map((s) => s.code).sort((a, b) => a.localeCompare(b));
  return {
    weaverId: params.weaverId,
    weaverNo: params.weaverNo,
    mode: params.mode,
    qty: params.qty,
    status: "sent" as const,
    batchId: params.batchId,
    createdCount: codes.length,
    remainingCountAfter: unusedStickers.length,
    codes,
    csvContent: buildBagStickerCsv(codes, params.weaverNo, params.weaverId, params.batchId),
    idempotentReplay: true,
  };
}

export async function recordBagStickerReplenishment(
  db: DbAdapter,
  params: {
    weaverId: string;
    mode: "solo" | "yarn";
    qty?: number;
    note?: string;
    batchId?: string;
    idempotencyKey?: string;
    operatorId: string;
    nowUtcMs?: number;
  },
): Promise<{
  weaverId: string;
  weaverNo: string;
  mode: "solo" | "yarn";
  qty: number;
  status: "sent";
  batchId: string;
  createdCount: number;
  remainingCountAfter: number;
  codes: string[];
  csvContent: string;
  idempotentReplay?: boolean;
}> {
  const now = params.nowUtcMs ?? Date.now();
  const weaverId = requireString(params.weaverId, "weaverId");
  const mode = requireEnum(params.mode, "mode", ["solo", "yarn"] as const);
  const qty = optionalBoundedInt(params.qty, "qty", 1, 500) ?? DEFAULT_SETTINGS_VALUES.bagStickers.defaultReplenishQty;
  const customNote = optionalString(params.note, "note", 300);
  const explicitBatchId = optionalString(params.batchId, "batchId", 80);
  const idempotencyKey = optionalString(params.idempotencyKey, "idempotencyKey", 120);

  const weaver = await db.get<UserDoc>(COLLECTIONS.USERS, weaverId);
  if (!weaver || weaver.funnelStage !== "approved" || weaver.exitStatus === "exited") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仅可为正式在岗织女登记袋码补寄");
  }
  const weaverNo = weaver.weaverNo ?? weaver._id;

  const idemDocId = idempotencyKey
    ? `${BAG_REPLENISH_PREFIX}idem:${idempotencyKey}`
    : explicitBatchId
      ? `${BAG_REPLENISH_PREFIX}batch:${explicitBatchId}`
      : undefined;

  if (idemDocId) {
    const existingIdem = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, idemDocId);
    const doneBatchId = readConfigValue<string | undefined>(existingIdem, "batchId", undefined);
    if (existingIdem && doneBatchId) {
      const doneMode = readConfigValue<"solo" | "yarn">(existingIdem, "mode", mode);
      const doneQty = readConfigValue<number>(existingIdem, "qty", qty);
      return buildBagStickerReplenishReplay(db, { weaverId, weaverNo, mode: doneMode, qty: doneQty, batchId: doneBatchId });
    }
    const claim = await db.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, {
      _id: idemDocId,
      kind: "bag_sticker_replenish_idem",
      weaverId,
      mode,
      qty,
      value: { weaverId, mode, qty, inFlight: true },
      updatedBy: params.operatorId,
      updatedAt: now,
    });
    if (!claim.inserted) {
      const raced = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, idemDocId);
      const racedBatchId = readConfigValue<string | undefined>(raced, "batchId", undefined);
      if (raced && racedBatchId) {
        return buildBagStickerReplenishReplay(db, {
          weaverId,
          weaverNo,
          mode: readConfigValue<"solo" | "yarn">(raced, "mode", mode),
          qty: readConfigValue<number>(raced, "qty", qty),
          batchId: racedBatchId,
        });
      }
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "袋码补寄请求正在处理中，请勿重复提交");
    }
  } else {
    const prevDoc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `${BAG_REPLENISH_PREFIX}${weaverId}`);
    const prevBatchId = readConfigValue<string | undefined>(prevDoc, "batchId", undefined);
    const prevMode = readConfigValue<string | undefined>(prevDoc, "mode", undefined);
    const prevQty = readConfigValue<number | undefined>(prevDoc, "qty", undefined);
    const prevRepAt = readConfigValue<number | undefined>(prevDoc, "replenishedAt", undefined);
    if (
      prevBatchId &&
      prevMode === mode &&
      prevQty === qty &&
      typeof prevRepAt === "number" &&
      Math.abs(now - prevRepAt) <= BAG_REPLENISH_RAPID_DEDUP_MS
    ) {
      return buildBagStickerReplenishReplay(db, { weaverId, weaverNo, mode, qty, batchId: prevBatchId });
    }
  }

  if (explicitBatchId) {
    const existingBatchStickers = await db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId, batchId: explicitBatchId }, undefined, { limit: 1 });
    if (existingBatchStickers.length > 0) {
      if (idemDocId) {
        await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
          _id: idemDocId,
          kind: "bag_sticker_replenish_idem",
          weaverId,
          mode,
          qty,
          batchId: explicitBatchId,
          value: { weaverId, mode, qty, batchId: explicitBatchId },
          updatedBy: params.operatorId,
          updatedAt: now,
        });
      }
      return buildBagStickerReplenishReplay(db, { weaverId, weaverNo, mode, qty, batchId: explicitBatchId });
    }
  }

  let batch: BagStickerBatchResult;
  const remainingBefore = (await db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId, status: "unused" })).length;
  try {
    batch = await generateBagStickerBatch(db, {
      weaverId,
      qty,
      ...(explicitBatchId ? { batchId: explicitBatchId } : {}),
      nowUtcMs: now,
    });
  } catch (err) {
    if (idemDocId) await db.remove(COLLECTIONS.CONFIG, idemDocId).catch(() => {});
    throw err;
  }

  const remainingCountAfter = remainingBefore + batch.createdCount;
  const resolvedNote =
    customNote ??
    (mode === "yarn"
      ? `随本周毛线合并补寄 ${batch.createdCount} 枚（批次 ${batch.batchId}）`
      : `异地独立补寄 ${batch.createdCount} 枚（批次 ${batch.batchId}）`);

  const record: BagStickerReplenishRecord = {
    weaverId,
    weaverNo: batch.weaverNo,
    mode,
    qty,
    batchId: batch.batchId,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    remainingBefore,
    unusedCountAfter: remainingCountAfter,
    replenishedAt: now,
    operatorId: params.operatorId,
    note: resolvedNote,
  };

  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: `${BAG_REPLENISH_PREFIX}${weaverId}`,
    kind: "bag_sticker_replenish",
    ...record,
    value: { ...record },
    updatedBy: params.operatorId,
    updatedAt: now,
  });
  if (idemDocId) {
    await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
      _id: idemDocId,
      kind: "bag_sticker_replenish_idem",
      ...record,
      value: { ...record },
      updatedBy: params.operatorId,
      updatedAt: now,
    });
  }

  return {
    weaverId,
    weaverNo: batch.weaverNo,
    mode,
    qty,
    status: "sent",
    batchId: batch.batchId,
    createdCount: batch.createdCount,
    remainingCountAfter,
    codes: batch.codes,
    csvContent: batch.csvContent,
  };
}

export async function upsertSystemConfig(
  db: DbAdapter, key: string, value: Record<string, unknown>, adminUserId: string, nowUtcMs: number = Date.now(),
): Promise<SystemConfigDoc> {
  return mergeSystemConfig(db, key, value, nowUtcMs, undefined, adminUserId);
}

export async function getSystemConfig(db: DbAdapter, key: string): Promise<SystemConfigDoc | null> {
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!cleanKey) return null;
  if (isHardProtectedConfigKey(cleanKey)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "系统内部受保护配置项禁止通过普通配置接口读取");
  }
  return db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, cleanKey);
}

export async function reassignManualHoldPackage(
  db: DbAdapter,
  params: { packageId: string; targetWeaverId?: string; logisticsPort?: Pick<LogisticsPort, "cancelPickup">; nowUtcMs?: number },
): Promise<{ package: OrderPackageDoc; offer?: DispatchOfferDoc }> {
  const now = params.nowUtcMs ?? Date.now();
  const [pkg, targetWeaver] = await Promise.all([
    db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId),
    params.targetWeaverId ? db.get<UserDoc>(COLLECTIONS.USERS, params.targetWeaverId) : Promise.resolve(null),
  ]);
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
  if (pkg.status !== "manual_hold") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `仅 manual_hold 状态包裹可执行异常改派（当前：${pkg.status}）`);
  }

  if (params.targetWeaverId) {
    if (!targetWeaver || targetWeaver.funnelStage !== "approved") {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "目标织女不存在或尚未通过准入转正");
    }
    assertNotSelfOrder(pkg.buyerUserId, targetWeaver._id);

    const uniqueSkus = [...new Set(pkg.itemsSnapshot.map((i) => i.skuCode).filter(Boolean))];
    const styleMap = await getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus);
    const requiredEnrollmentSkus = uniqueSkus.filter((sku) => styleMap.get(sku)?.requiresEnrollment);
    let certifiedStyleCodes: Set<string> | undefined;
    if (requiredEnrollmentSkus.length > 0) {
      const enrollMap = await getManyByIds<StyleEnrollmentDoc>(
        db, COLLECTIONS.STYLE_ENROLLMENTS, requiredEnrollmentSkus.map((sku) => styleEnrollmentId(sku, targetWeaver._id)),
      );
      certifiedStyleCodes = new Set(requiredEnrollmentSkus.filter((sku) => enrollMap.get(styleEnrollmentId(sku, targetWeaver._id))?.status === "certified"));
    }

    const detail = evaluateWeaverPackageEligibility(targetWeaver, pkg, { nowUtcMs: now, certifiedStyleCodes, requiredEnrollmentSkus });
    if (!detail.eligible) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        detail.reason ? INELIGIBLE_REASON_MESSAGES[detail.reason] : "目标织女当前不符合派单条件",
        { targetWeaverId: targetWeaver._id, reason: detail.reason },
      );
    }
  }

  const orderSet = new Set(pkg.orderIds);
  const matchesReservation = (r: WeaverStockDoc["reservations"][number]) => orderSet.has(r.orderId) || r.packageId === pkg._id;
  const [matchingStockDocs, existingShip, approvedQcReviews] = await Promise.all([
    db.findWhere<WeaverStockDoc>(
      COLLECTIONS.WEAVER_STOCK, { reservedQty: { $gt: 0 } }, (d) => d.reservations.some(matchesReservation),
    ),
    pkg.assignedWeaverId ? db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)) : Promise.resolve(null),
    pkg.assignedWeaverId
      ? db.findWhere<PhotoReviewDoc>(
          COLLECTIONS.PHOTO_REVIEWS,
          { targetId: pkg._id, scene: "shipment_qc", status: { $in: ["approved", "archived_skip"] } },
          undefined,
          { limit: 1 },
        )
      : Promise.resolve([] as PhotoReviewDoc[]),
  ]);
  const stockDocIdsToRelease = [...new Set([...(pkg.reservedStockDocId ? [pkg.reservedStockDocId] : []), ...matchingStockDocs.map((d) => d._id)])];
  const hasFinishedPhysicalItem = Boolean(
    pkg.assignedWeaverId && (pkg.isReadyStockReuse || pkg.bagQrCode || existingShip || approvedQcReviews.length > 0),
  );

  let cancelledPickupTaskId: string | undefined;
  let cancelledPickupOrderId: string | undefined;

  const txResult = await db.transaction(async (tx): Promise<{ package: OrderPackageDoc; offer?: DispatchOfferDoc }> => {
    const resetPkg = await mustTransitionDoc(
      tx, COLLECTIONS.ORDER_PACKAGES, pkg, "waiting_dispatch",
      {
        ...(!targetWeaver ? { lastManualResetAttempt: pkg.attemptCount } : {}),
        assignedWeaverId: undefined, queueSeq: undefined, bagQrCode: undefined,
        isReadyStockReuse: false, reservedStockDocId: undefined, dispatchableAt: now,
      },
      now, "订单包状态并发冲突",
    );

    const cancelRes = await cancelPackageShipmentAndStickerTx(tx, pkg, now);
    cancelledPickupTaskId = cancelRes.cancelledTaskId;
    cancelledPickupOrderId = cancelRes.cancelledOrderId;
    const releaseRes = await releaseReservationsByDocIdsTx(tx, stockDocIdsToRelease, matchesReservation, now);
    if (hasFinishedPhysicalItem && releaseRes.releasedUnits === 0) {
      await registerCancelledPackageToWeaverStock(tx, pkg, now);
    }

    if (!targetWeaver) return { package: resetPkg };

    const nextAttempt = pkg.attemptCount + 1;
    const offerDoc: DispatchOfferDoc = {
      _id: dispatchOfferId(pkg._id, nextAttempt), packageId: pkg._id, attemptNo: nextAttempt,
      weaverId: targetWeaver._id, matchTier: "national", status: "pending",
      offeredAt: now, expireAt: now + HOUR_MS, yarnAvailabilityConfirmed: false, version: 1,
    };
    if (!(await tx.insert(COLLECTIONS.DISPATCH_OFFERS, offerDoc)).inserted) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "改派邀约编号冲突，请刷新重试");
    }

    const offeredPkg = await mustTransitionDoc(
      tx, COLLECTIONS.ORDER_PACKAGES, resetPkg, "offered",
      {
        assignedWeaverId: targetWeaver._id, attemptCount: nextAttempt, lastManualResetAttempt: nextAttempt - 1,
        isReadyStockReuse: false, reviewMode: targetWeaver.creditScore >= 120 ? "skip" : "required",
      },
      now, "订单包改派邀约并发冲突",
    );
    return { package: offeredPkg, offer: offerDoc };
  });

  if (cancelledPickupTaskId && params.logisticsPort) {
    await params.logisticsPort.cancelPickup(cancelledPickupTaskId, "manual_hold_reassign", cancelledPickupOrderId).catch(() => {});
  }
  return txResult;
}

const findLock1InFlightDouyinPackages = (db: DbAdapter, userId: string): Promise<OrderPackageDoc[]> =>
  db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    assignedWeaverId: userId, channel: "douyin_online", status: { $in: LOCK1_IN_FLIGHT_DOUYIN_STATUSES },
  });

async function assertLock1ZeroInFlightDouyin(db: DbAdapter, userId: string, actionLabel: string): Promise<void> {
  const inFlight = await findLock1InFlightDouyinPackages(db, userId);
  if (inFlight.length > 0) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `锁 1 拦截：该织女仍有 ${inFlight.length} 笔在途或挂起抖店包裹，严禁${actionLabel}`, {
      inFlightPackageIds: inFlight.map((p) => p._id),
    });
  }
}

async function loadApprovedWeaver(db: DbAdapter, userId: string, errMsg: string): Promise<UserDoc> {
  const user = await db.get<UserDoc>(COLLECTIONS.USERS, userId);
  if (!user || user.funnelStage !== "approved") throw new AppError(ERROR_CODES.VALIDATION_ERROR, errMsg);
  return user;
}

async function updateApprovedWeaver(
  db: DbAdapter,
  userId: string,
  guard: (u: UserDoc) => boolean,
  mutate: (u: UserDoc) => UserDoc,
  conflictMsg: string,
): Promise<UserDoc> {
  const upd = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, userId, guard, mutate);
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg);
  return upd.doc;
}

async function assertDoudianLiveSlotReady(db: DbAdapter, user: UserDoc, shopId: string, primaryAddr: AddressDoc | null): Promise<void> {
  if (user.exitStatus === "exiting" || user.exitStatus === "exited") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "退出中或已退出的织女不可进入或同步抖店在用地址");
  }
  if ((user.shippingMode ?? "auto_pickup") !== "auto_pickup") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仅支持上门取件 (auto_pickup) 的织女可进入或同步抖店直发池");
  }
  if (!primaryAddr) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "织女尚未登记默认家庭发件地址 (weaver_send)，不可激活抖店发件槽位");
  }
  const occupied = await countOccupiedDoudianShopSlots(db, shopId, user._id);
  if (occupied >= MAX_DOUDIAN_SHOP_ACTIVE_SLOTS) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `抖店店铺 ${shopId} 活跃发件地址槽位已达上限 (${MAX_DOUDIAN_SHOP_ACTIVE_SLOTS})，请先冷淘汰或扩容新店`, {
      doudianShopId: shopId, occupiedSlots: occupied,
    });
  }
}

const buildDoudianAlias = (user: UserDoc, shopId: string, primaryAddr: AddressDoc | null, fallbackCarrierTag?: string): string =>
  formatDoudianAddressAlias({
    shopId, weaverNo: user.weaverNo ?? user._id,
    realName: user.realName || primaryAddr?.contactName || user.nickname || "织女",
    fallbackCarrierTag,
  });

/** Centralized Doudian pool promotion/demotion service (500-slot cap on live; Lock 1 on demotion). */
export async function promoteWeaverPoolService(
  db: DbAdapter,
  params: { userId: string; pool: "live" | "mp"; doudianShopId?: string; markSynced?: boolean; now?: number },
): Promise<UserDoc> {
  const now = params.now ?? Date.now();
  const userId = requireString(params.userId, "userId");
  const pool = requireEnum(params.pool, "pool", ["live", "mp"] as const);
  const user = await loadApprovedWeaver(db, userId, "织女尚未通过准入漏斗，不可切换排产池");
  if (user.exitStatus === "exiting" || user.exitStatus === "exited") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "退出中或已退出的织女不可切换排产池");
  }

  if (pool === "live") {
    const primaryAddr = await resolveDefaultWeaverSendAddress(db, user);
    const targetShop = normalizeDoudianShopId(params.doudianShopId ?? user.doudianShopId);
    await assertDoudianLiveSlotReady(db, user, targetShop, primaryAddr);
    const alias = buildDoudianAlias(user, targetShop, primaryAddr, user.fallbackCarrierTag);
    const sameShopSynced =
      user.pool === "live" && normalizeDoudianShopId(user.doudianShopId) === targetShop && user.doudianAddrSyncState === "synced";
    const nextSyncState: DoudianAddrSyncState = params.markSynced || sameShopSynced ? "synced" : "pending_sync";

    return updateApprovedWeaver(
      db, userId,
      (u) => u.funnelStage === "approved" && u.exitStatus !== "exiting" && u.exitStatus !== "exited",
      (u) => ({ ...u, pool: "live", doudianShopId: targetShop, doudianAddrSyncState: nextSyncState, doudianAddressAlias: alias, updatedAt: now }),
      "切换抖店 live 池状态并发冲突，请重试",
    );
  }

  if (user.pool === "live") await assertLock1ZeroInFlightDouyin(db, userId, "移出抖店 live 池");
  return updateApprovedWeaver(
    db, userId, (u) => u.funnelStage === "approved",
    (u) => ({
      ...u, pool: "mp",
      ...(u.doudianAddrSyncState && u.doudianAddrSyncState !== "cold_evicted" && u.doudianAddrSyncState !== "retired"
        ? { doudianAddrSyncState: "cold_evicted" as const }
        : {}),
      updatedAt: now,
    }),
    "切换小程序 mp 池状态并发冲突，请重试",
  );
}

/** Centralized Doudian sender-address sync state service (Lock 1 on evict/retire; 500-slot cap on synced). */
export async function syncWeaverDoudianAddressService(
  db: DbAdapter,
  params: { userId: string; state: DoudianAddrSyncState; doudianShopId?: string; fallbackCarrierTag?: string; now?: number },
): Promise<UserDoc> {
  const now = params.now ?? Date.now();
  const userId = requireString(params.userId, "userId");
  const state = requireEnum(params.state, "state", ["pending_sync", "synced", "dirty_addr_changed", "cold_evicted", "retired"] as const);
  if (state === "cold_evicted" || state === "retired") await assertLock1ZeroInFlightDouyin(db, userId, "删除抖店地址或冷降级");

  const existingUser = await loadApprovedWeaver(db, userId, "织女尚未通过准入漏斗，无法同步抖店地址态");
  const primaryAddr = await resolveDefaultWeaverSendAddress(db, existingUser);
  const resolvedShop = normalizeDoudianShopId(params.doudianShopId ?? existingUser.doudianShopId);
  if (state === "synced") await assertDoudianLiveSlotReady(db, existingUser, resolvedShop, primaryAddr);

  const resolvedFallbackTag =
    params.fallbackCarrierTag !== undefined ? params.fallbackCarrierTag.trim() || undefined : existingUser.fallbackCarrierTag;
  const alias = buildDoudianAlias(existingUser, resolvedShop, primaryAddr, resolvedFallbackTag);

  return updateApprovedWeaver(
    db, userId, (u) => u.funnelStage === "approved",
    (u) => ({
      ...u, pool: state === "synced" ? "live" : u.pool, doudianShopId: resolvedShop,
      doudianAddrSyncState: state, doudianAddressAlias: alias, fallbackCarrierTag: resolvedFallbackTag, updatedAt: now,
    }),
    "抖店地址态更新冲突，请重试",
  );
}

/** Read-only Lock 1 preflight for Doudian Copilot (`S6-09`) across all 6 in-flight Douyin statuses. */
export async function checkWeaverAddressDeletePreflight(
  db: DbAdapter,
  params: { userId: string; doudianShopId?: string },
): Promise<{
  userId: string; userExists: boolean; canDelete: boolean; doudianAddrSyncState?: DoudianAddrSyncState;
  inFlightPackageIds: string[]; inFlightByStatus: Record<string, number>; blockingShopIds: string[];
}> {
  const userId = requireString(params.userId, "userId");
  const [user, inFlight] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, userId),
    findLock1InFlightDouyinPackages(db, userId),
  ]);

  const inFlightByStatus: Record<string, number> = {};
  const shopSet = new Set<string>();
  for (const p of inFlight) {
    inFlightByStatus[p.status] = (inFlightByStatus[p.status] ?? 0) + 1;
    shopSet.add(normalizeDoudianShopId(p.doudianShopId));
  }
  return {
    userId, userExists: Boolean(user), canDelete: inFlight.length === 0,
    ...(user?.doudianAddrSyncState ? { doudianAddrSyncState: user.doudianAddrSyncState } : {}),
    inFlightPackageIds: inFlight.map((p) => p._id), inFlightByStatus, blockingShopIds: [...shopSet],
  };
}

export interface CatalogStudioAssets {
  patterns: PatternDoc[];
  patternModules: PatternModuleDoc[];
  styles: StyleDoc[];
  products: ProductDoc[];
  yarns: YarnCatalogDoc[];
  goldenTemplate: typeof DEFAULT_DOUDIAN_GOLDEN_TEMPLATE;
}

export async function listCatalogStudioAssets(db: DbAdapter): Promise<CatalogStudioAssets> {
  const [patterns, patternModules, styles, products, yarns] = await Promise.all([
    db.findWhere<PatternDoc>(COLLECTIONS.PATTERNS, { status: "approved" }),
    db.findWhere<PatternModuleDoc>(COLLECTIONS.PATTERN_MODULES, { status: "approved" }),
    db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: { $in: ["active", "draft"] } }),
    db.findWhere<ProductDoc>(COLLECTIONS.PRODUCTS, { isOnSale: { $in: [true, false] } }),
    db.findWhere<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, { status: { $in: ["active", "out_of_stock"] } }),
  ]);
  return {
    patterns,
    patternModules,
    styles,
    products,
    yarns,
    goldenTemplate: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  };
}

export interface PublishUnifiedCatalogItemInput {
  skuCode: string;
  name?: string;
  title: string;
  patternId: string;
  standardMin?: number;
  yarnBom?: YarnBomEntry[];
  wasteRateBp?: number;
  extraAccessoryCostFen?: number | Fen;
  craftFeeFen: number | Fen;
  yarnPoolAccrualFen: number | Fen;
  weaverShipShareFen?: number | Fen;
  platformOverheadFen?: number | Fen;
  priceFen: number | Fen;
  buyerShipFeeFen?: number | Fen;
  saleType?: "made_to_order" | "ready_stock";
  shipMode?: DoudianShipMode;
  enableCustomEmbroiderySku?: boolean;
  customEmbroideryExtraFen?: number | Fen;
  coverFileIds?: string[];
  detailFileIds?: string[];
  mainImagePaths?: string[];
  detailImagePaths?: string[];
  etaText?: string;
  sortOrder?: number;
  isOnSale?: boolean;
  productId?: string;
  templateProductId?: string;
  leafCategoryId?: string;
  publishAction?: DoudianPublishAction;
  riskClass?: "core" | "trial";
  requiresEnrollment?: boolean;
  doudianProductId?: string;
  autoSyncDoudianStock?: boolean;
  isZeroProfitSku?: boolean;
  customCraftBonusFen?: number | Fen;
  isCreatorCollab?: boolean;
  creatorName?: string;
  royaltyFen?: number | Fen;
  trafficCommissionBp?: number;
}

export interface PublishUnifiedCatalogItemResult {
  style: StyleDoc;
  customStyle?: StyleDoc;
  product: ProductDoc;
  patternId: string;
  doudianDraftSpec: DoudianListingDraftSpec;
  warnings: string[];
}

function deterministicProductId(skuCode: string, saleType: "made_to_order" | "ready_stock"): string {
  const slug = skuCode.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `prod_${slug || "sku"}_${saleType === "ready_stock" ? "ready" : "mto"}`;
}

/**
 * 一次录入 → 三端同源建品（云端原子落库）：
 * 在同一事务内校验标题字节长度/禁用词/线材池不亏空/售价覆盖成本底线，
 * 幂等写入 `styles` 与 `products`（微信小程序商品卡），并输出抖店母版克隆规范。
 */
export async function publishUnifiedCatalogItem(
  db: DbAdapter,
  input: PublishUnifiedCatalogItemInput,
  nowUtcMs: number = Date.now(),
): Promise<PublishUnifiedCatalogItemResult> {
  requirePlainObject(input, "input");
  const skuCode = requireString(input.skuCode, "skuCode", 40);
  const title = requireString(input.title, "title", 120);
  const name = optionalString(input.name, "name", 80) ?? title.slice(0, 40);
  const patternId = requireString(input.patternId, "patternId", 80);
  const saleType = requireEnum(input.saleType ?? "made_to_order", "saleType", ["made_to_order", "ready_stock"] as const);
  const riskClass = requireEnum(input.riskClass ?? "core", "riskClass", ["core", "trial"] as const);
  const publishAction = requireEnum(
    input.publishAction ?? "save_draft",
    "publishAction",
    ["save_draft", "pause_before_publish", "submit_publish"] as const,
  );
  const wasteRateBp = requireBoundedInt(input.wasteRateBp ?? 1000, "wasteRateBp", 0, 10000);
  const extraAccessoryCostFen = optionalNonNegFen(input.extraAccessoryCostFen, "extraAccessoryCostFen");
  const craftFeeFen = requireFen(input.craftFeeFen, "craftFeeFen", "positive");
  const yarnPoolAccrualFen = requireFen(input.yarnPoolAccrualFen, "yarnPoolAccrualFen", "non_negative");
  const weaverShipShareFen = input.weaverShipShareFen !== undefined
    ? optionalNonNegFen(input.weaverShipShareFen, "weaverShipShareFen")
    : asNonNegativeFen(300);
  const platformOverheadFen = optionalNonNegFen(input.platformOverheadFen, "platformOverheadFen");
  const priceFen = requireFen(input.priceFen, "priceFen", "positive");
  const buyerShipFeeFen = optionalNonNegFen(input.buyerShipFeeFen, "buyerShipFeeFen");
  const customExtraFen = optionalNonNegFen(input.customEmbroideryExtraFen, "customEmbroideryExtraFen");
  const enableCustom = Boolean(input.enableCustomEmbroiderySku);
  const coverFileIds = optionalStringArray(input.coverFileIds, "coverFileIds", 20, 300);
  const detailFileIds = optionalStringArray(input.detailFileIds, "detailFileIds", 30, 300);
  const mainImagePaths = optionalStringArray(input.mainImagePaths, "mainImagePaths", 20, 500);
  const detailImagePaths = optionalStringArray(input.detailImagePaths, "detailImagePaths", 30, 500);
  const templateProductId = optionalString(input.templateProductId, "templateProductId", 64)
    ?? DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId;
  const leafCategoryId = optionalString(input.leafCategoryId, "leafCategoryId", 64)
    ?? DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId;
  const isOnSale = input.isOnSale ?? true;

  const shipMode: DoudianShipMode = input.shipMode ?? (
    saleType === "ready_stock" ? { kind: "spot", hours: 48 } : { kind: "presale", days: 5 }
  );

  const custSkuCode = `${skuCode}-CUST`;
  const [sourcePattern, existingStyle, existingCustStyle] = await Promise.all([
    db.get<PatternDoc>(COLLECTIONS.PATTERNS, patternId),
    db.get<StyleDoc>(COLLECTIONS.STYLES, skuCode),
    db.get<StyleDoc>(COLLECTIONS.STYLES, custSkuCode),
  ]);
  if (!sourcePattern) throw new AppError(ERROR_CODES.NOT_FOUND, `关联图解不存在：${patternId}`);
  if (sourcePattern.status !== "approved") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `关联图解尚未审核通过，禁止建品：${patternId}`);
  }

  let derivedStandardMin = input.standardMin !== undefined ? requirePositiveInt(input.standardMin, "standardMin") : existingStyle?.standardMin;
  let derivedYarnBom = input.yarnBom !== undefined ? sanitizeYarnBom(input.yarnBom, false) : existingStyle?.yarnBom;

  if ((!derivedStandardMin || !derivedYarnBom || derivedYarnBom.length === 0) && sourcePattern.sourceModuleIds?.length) {
    const modMap = await getManyByIds<PatternModuleDoc>(db, COLLECTIONS.PATTERN_MODULES, sourcePattern.sourceModuleIds);
    const selections = sourcePattern.sourceModuleIds
      .map((mid) => modMap.get(mid))
      .filter((m): m is PatternModuleDoc => Boolean(m))
      .map((module) => ({ module }));
    if (selections.length > 0) {
      const allYarnCodes = selections.flatMap((s) => s.module.yarnBom.map((b) => b.yarnCode));
      const yarnMap = await getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, allYarnCodes);
      const composed = composeModularPatternAndBom(selections, buildYarnPriceMap(yarnMap), wasteRateBp);
      derivedStandardMin ??= composed.standardMin;
      if (!derivedYarnBom || derivedYarnBom.length === 0) derivedYarnBom = composed.mergedYarnBom;
    }
  }
  if (!derivedStandardMin) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "缺少款式标准工时 standardMin（分钟）");
  }
  if (!derivedYarnBom || derivedYarnBom.length === 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "款级线材克重 BOM 不能为空");
  }

  const yarnCodes = derivedYarnBom.map((b) => b.yarnCode);
  const yarnMap = await getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, yarnCodes);
  const catalogMap = buildYarnPriceMap(yarnMap, { requiredCodes: yarnCodes, requireActive: true });
  const materialCostFen = computeStyleMaterialCostFen(derivedYarnBom, catalogMap, wasteRateBp, extraAccessoryCostFen);

  const skus: DoudianListingDraftSpec["skus"] = enableCustom
    ? [
        { specLabel: "常规款（7天无理由）", skuCode, priceFen: Number(priceFen), initialSafeStock: 0 },
        {
          specLabel: "纯毛线直绣定制（不可退）",
          skuCode: `${skuCode}-CUST`,
          priceFen: Number(addFen(priceFen, customExtraFen)),
          initialSafeStock: 0,
        },
      ]
    : [{ skuCode, priceFen: Number(priceFen), initialSafeStock: 0 }];

  const doudianDraftSpec: DoudianListingDraftSpec = {
    skuCode,
    templateProductId,
    leafCategoryId,
    title,
    mainImagePaths,
    detailImagePaths,
    shipMode,
    skus,
    publishAction,
  };

  const validation = validateDoudianListingDraft(doudianDraftSpec, {
    craftFeeFen: Number(craftFeeFen),
    materialCostFen: Number(materialCostFen),
    yarnPoolAccrualFen: Number(yarnPoolAccrualFen),
    weaverShipShareFen: Number(weaverShipShareFen),
    platformOverheadFen: Number(platformOverheadFen),
  });
  if (!validation.valid) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `建品前置硬校验未通过：${validation.errors.join("；")}`, {
      errors: validation.errors,
      byteLen: validation.byteLen,
      forbiddenWords: validation.forbiddenWords,
    });
  }
  if (weaverShipShareFen > craftFeeFen) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "织女分摊邮费不得超过单件纯工价");
  }

  const productId = optionalString(input.productId, "productId", 80) ?? deterministicProductId(skuCode, saleType);
  const resolvedPatternId =
    sourcePattern.skuCode === skuCode
      ? sourcePattern._id
      : `pat_${skuCode.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_v${sourcePattern.version}`;

  const customCraftBonusFen =
    input.customCraftBonusFen !== undefined
      ? asNonNegativeFen(input.customCraftBonusFen)
      : (existingStyle?.customCraftBonusFen ?? ZERO_FEN);

  const { style, customStyle, product } = await db.transaction(async (tx) => {
    if (resolvedPatternId !== sourcePattern._id) {
      const clonedPattern: PatternDoc = {
        ...sourcePattern,
        _id: resolvedPatternId,
        skuCode,
        updatedAt: nowUtcMs,
      };
      await tx.put(COLLECTIONS.PATTERNS, clonedPattern);
    }

    const styleDoc: StyleDoc = {
      _id: skuCode,
      name,
      riskClass,
      standardMin: derivedStandardMin,
      patternId: resolvedPatternId,
      yarnBom: derivedYarnBom,
      wasteRateBp,
      extraAccessoryCostFen,
      materialCostFen,
      yarnPoolAccrualFen,
      craftFeeFen,
      weaverShipShareFen,
      ownerType:
        input.isCreatorCollab !== undefined
          ? (input.isCreatorCollab ? "creator" : "platform")
          : (existingStyle?.ownerType ?? "platform"),
      ...(input.isCreatorCollab === false
        ? {}
        : (optionalString(input.creatorName, "creatorName", 64) ?? existingStyle?.creatorUserId)
          ? { creatorUserId: optionalString(input.creatorName, "creatorName", 64) ?? existingStyle?.creatorUserId }
          : {}),
      ...(existingStyle?.tutorialVideoUrl ? { tutorialVideoUrl: existingStyle.tutorialVideoUrl } : {}),
      qcOwner: existingStyle?.qcOwner ?? "reviewer_or_admin",
      royaltyFen:
        input.royaltyFen !== undefined
          ? asNonNegativeFen(input.royaltyFen)
          : (input.isCreatorCollab === false ? ZERO_FEN : (existingStyle?.royaltyFen ?? ZERO_FEN)),
      creatorQcFeeFen: existingStyle?.creatorQcFeeFen ?? ZERO_FEN,
      trafficCommissionBp:
        input.trafficCommissionBp !== undefined
          ? Math.max(0, Math.min(5000, Math.round(Number(input.trafficCommissionBp) || 0)))
          : (input.isCreatorCollab === false ? 0 : (existingStyle?.trafficCommissionBp ?? 0)),
      ...(input.isZeroProfitSku !== undefined
        ? { isZeroProfitSku: Boolean(input.isZeroProfitSku) }
        : existingStyle?.isZeroProfitSku !== undefined
          ? { isZeroProfitSku: existingStyle.isZeroProfitSku }
          : {}),
      ...(input.customCraftBonusFen !== undefined
        ? { customCraftBonusFen }
        : existingStyle?.customCraftBonusFen !== undefined
          ? { customCraftBonusFen: existingStyle.customCraftBonusFen }
          : {}),
      requiresEnrollment: input.requiresEnrollment ?? existingStyle?.requiresEnrollment ?? false,
      ...(existingStyle?.enrollmentQuota !== undefined ? { enrollmentQuota: existingStyle.enrollmentQuota } : {}),
      ...(existingStyle?.enrollmentMinOrderCount !== undefined ? { enrollmentMinOrderCount: existingStyle.enrollmentMinOrderCount } : {}),
      ...(existingStyle?.licenseDocId ? { licenseDocId: existingStyle.licenseDocId } : {}),
      ...(optionalString(input.doudianProductId, "doudianProductId", 64) ?? existingStyle?.doudianProductId
        ? { doudianProductId: optionalString(input.doudianProductId, "doudianProductId", 64) ?? existingStyle?.doudianProductId }
        : {}),
      ...(input.autoSyncDoudianStock !== undefined
        ? { autoSyncDoudianStock: Boolean(input.autoSyncDoudianStock) }
        : existingStyle?.autoSyncDoudianStock !== undefined
          ? { autoSyncDoudianStock: existingStyle.autoSyncDoudianStock }
          : {}),
      status: "active",
    };
    await tx.put(COLLECTIONS.STYLES, styleDoc);

    let custStyleDoc: StyleDoc | undefined;
    if (enableCustom) {
      custStyleDoc = {
        ...styleDoc,
        _id: custSkuCode,
        name: `${name}（纯毛线直绣定制）`,
        craftFeeFen: addFen(craftFeeFen, customCraftBonusFen),
        customCraftBonusFen,
      };
      await tx.put(COLLECTIONS.STYLES, custStyleDoc);
    } else if (existingCustStyle && existingCustStyle.status !== "archived") {
      await tx.put(COLLECTIONS.STYLES, { ...existingCustStyle, status: "archived" });
    }

    const productDoc: ProductDoc = {
      _id: productId,
      skuCode,
      saleType,
      title,
      coverFileIds,
      detailFileIds,
      priceFen,
      buyerShipFeeFen,
      etaText:
        optionalString(input.etaText, "etaText", 80) ??
        (shipMode.kind === "spot" ? `现货 ${shipMode.hours} 小时内发出` : `下单后 ${shipMode.days} 天内发出`),
      sortOrder: typeof input.sortOrder === "number" && Number.isInteger(input.sortOrder) ? input.sortOrder : 10,
      isOnSale,
      updatedAt: nowUtcMs,
    };
    await tx.put(COLLECTIONS.PRODUCTS, productDoc);

    return { style: styleDoc, customStyle: custStyleDoc, product: productDoc };
  });

  return {
    style,
    ...(customStyle ? { customStyle } : {}),
    product,
    patternId: resolvedPatternId,
    doudianDraftSpec,
    warnings: validation.warnings,
  };
}

export interface UpsertWeaverProfileInput {
  userId?: string;
  phone: string;
  realName: string;
  nickname?: string;
  weaverNo: string;
  regionCode?: RegionCode;
  pool?: "live" | "mp";
  doudianShopId?: string;
  doudianAddrSyncState?: DoudianAddrSyncState;
  shippingMode?: "auto_pickup" | "self_dropoff";
  acceptingOrders?: boolean;
  dailyCapacityMin?: number;
  creditScore?: number;
  bankName?: string;
  bankCardNo?: string;
  tags?: string[];
  sendAddress: {
    contactName?: string;
    contactPhone?: string;
    province: string;
    city: string;
    district?: string;
    detail: string;
  };
  stockBySku?: Record<string, number>;
}

/** 运营建档/维护织女档案、默认发件地址及初始现货库存（幂等 upsert，校验编号与手机唯一性及 500 槽位硬上限）。 */
export async function upsertWeaverProfileService(
  db: DbAdapter,
  input: UpsertWeaverProfileInput,
  opts: { bankCryptoSecret?: string; now?: number } = {},
): Promise<{ user: UserDoc; address: AddressDoc; stockCount: number }> {
  const now = opts.now ?? Date.now();
  const userId = optionalString(input.userId, "userId", 80) ?? newUserId();
  const phone = normalizeChinaMobilePhone(requireString(input.phone, "phone", 32));
  const realName = requireString(input.realName, "realName", 40);
  const nickname = optionalString(input.nickname, "nickname", 60) ?? realName;
  const weaverNo = requireString(input.weaverNo, "weaverNo", 32);
  const regionCode = requireEnum(optionalString(input.regionCode, "regionCode", 32) ?? "jzh", "regionCode", VALID_REGION_CODES);
  const pool = requireEnum(input.pool ?? "live", "pool", ["live", "mp"] as const);
  const shippingMode = requireEnum(input.shippingMode ?? "auto_pickup", "shippingMode", ["auto_pickup", "self_dropoff"] as const);
  const doudianShopId = pool === "live" ? normalizeDoudianShopId(input.doudianShopId) : undefined;
  const doudianAddrSyncState: DoudianAddrSyncState | undefined =
    pool === "live"
      ? requireEnum(
          input.doudianAddrSyncState ?? "pending_sync",
          "doudianAddrSyncState",
          ["pending_sync", "synced", "dirty_addr_changed", "cold_evicted", "retired"] as const,
        )
      : undefined;
  const acceptingOrders = input.acceptingOrders ?? true;
  const dailyCapacityMin = optionalBoundedInt(input.dailyCapacityMin, "dailyCapacityMin", 60, 960) ?? 360;
  const creditScore = optionalBoundedInt(input.creditScore, "creditScore", 0, 130) ?? 110;
  const tags = optionalStringArray(input.tags, "tags", 20);

  const addrIn = requirePlainObject(input.sendAddress, "sendAddress");
  const province = requireString(addrIn.province, "sendAddress.province", 32);
  const city = requireString(addrIn.city, "sendAddress.city", 32);
  const district = optionalString(addrIn.district, "sendAddress.district", 32) ?? "";
  const detail = requireString(addrIn.detail, "sendAddress.detail", 160);
  const contactName = optionalString(addrIn.contactName, "sendAddress.contactName", 40) ?? realName;
  const rawContactPhone = optionalString(addrIn.contactPhone, "sendAddress.contactPhone", 32);
  const contactPhone = rawContactPhone ? normalizeChinaMobilePhone(rawContactPhone) : phone;

  const [existing, phoneHits, noHits] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, userId),
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { phone }, undefined, { limit: 2 }),
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { weaverNo }, undefined, { limit: 2 }),
  ]);
  if (phoneHits.some((u) => u._id !== userId)) {
    throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `手机号 ${phone} 已被其他账号占用`);
  }
  if (noHits.some((u) => u._id !== userId)) {
    throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `织女编号 ${weaverNo} 已被其他账号占用`);
  }

  const addrId = existing?.defaultSendAddrId ?? `addr_${userId}`;
  if (existing && existing.pool === "live") {
    const existingAddr = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, addrId);
    const poolDemoted = pool !== "live";
    const shopChanged = pool === "live" && normalizeDoudianShopId(existing.doudianShopId) !== doudianShopId;
    const stateEvictedOrRetired = doudianAddrSyncState === "cold_evicted" || doudianAddrSyncState === "retired";
    const addrMutated = Boolean(
      existingAddr &&
        (existingAddr.contactName !== contactName ||
          existingAddr.contactPhone !== contactPhone ||
          existingAddr.province !== province ||
          existingAddr.city !== city ||
          existingAddr.district !== district ||
          existingAddr.detail !== detail),
    );
    const aliasMutated = existing.realName !== realName || existing.weaverNo !== weaverNo;
    if (poolDemoted || shopChanged || stateEvictedOrRetired || (existing.doudianAddrSyncState === "synced" && (addrMutated || aliasMutated))) {
      await assertLock1ZeroInFlightDouyin(db, userId, "修改抖店排产池、店铺、同步态或已同步发件地址");
    }
  }
  const addressDoc: AddressDoc = {
    _id: addrId,
    ownerUserId: userId,
    type: "weaver_send",
    contactName,
    contactPhone,
    province,
    city,
    district,
    detail,
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  };

  if (pool === "live" && doudianShopId) {
    const occupied = await countOccupiedDoudianShopSlots(db, doudianShopId, userId);
    if (occupied >= MAX_DOUDIAN_SHOP_ACTIVE_SLOTS) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `抖店 ${doudianShopId} 活跃地址槽位已满（${occupied}/${MAX_DOUDIAN_SHOP_ACTIVE_SLOTS}）`);
    }
  }

  let bankCardEncrypted = existing?.bankCardEncrypted;
  let bankCardLast4 = existing?.bankCardLast4;
  const bankName = optionalString(input.bankName, "bankName", 64) ?? existing?.bankName;
  const plainCard = optionalString(input.bankCardNo, "bankCardNo", 32);
  if (plainCard) {
    const secret = (opts.bankCryptoSecret ?? "").trim();
    if (!secret) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "未配置银行卡加密密钥，无法保存卡号");
    const enc = encryptBankCard(plainCard, secret);
    bankCardEncrypted = enc.encrypted;
    bankCardLast4 = enc.last4;
  }

  const doudianAddressAlias =
    pool === "live" && doudianShopId
      ? formatDoudianAddressAlias({ shopId: doudianShopId, weaverNo, realName, fallbackCarrierTag: existing?.fallbackCarrierTag })
      : existing?.doudianAddressAlias;

  const roles = new Set(existing?.roles ?? []);
  roles.add("weaver");
  const userDoc: UserDoc = {
    ...(existing ?? {}),
    _id: userId,
    phone,
    nickname,
    realName,
    roles: [...roles],
    verifyLevel: bankCardEncrypted ? "payee" : (existing?.verifyLevel ?? "phone"),
    ...(bankName ? { bankName } : {}),
    ...(bankCardLast4 ? { bankCardLast4 } : {}),
    ...(bankCardEncrypted ? { bankCardEncrypted } : {}),
    pool,
    weaverNo,
    funnelStage: "approved",
    regionCode,
    cityQuotaKey: `${province}-${city}`,
    acceptingOrders,
    dailyCapacityMin,
    creditScore,
    shippingMode,
    ...(doudianShopId ? { doudianShopId } : {}),
    ...(doudianAddrSyncState ? { doudianAddrSyncState } : {}),
    ...(doudianAddressAlias ? { doudianAddressAlias } : {}),
    defaultSendAddrId: addrId,
    tags: tags.length > 0 ? tags : (existing?.tags ?? []),
    acceptsTrial: existing?.acceptsTrial ?? false,
    restDays: existing?.restDays ?? [],
    stockQuota: existing?.stockQuota ?? {},
    speedFactor: existing?.speedFactor ?? 1.0,
    consecutiveTimeouts: existing?.consecutiveTimeouts ?? 0,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  const { finalUserDoc, stockCount } = await db.transaction(async (tx) => {
    await tx.put(COLLECTIONS.ADDRESSES, addressDoc);
    // Preserve concurrent runtime counters & openids via atomicUpdate when updating an existing weaver
    const userUpd = await tx.atomicUpdate<UserDoc>(
      COLLECTIONS.USERS,
      userId,
      () => true,
      (cur) => ({
        ...cur,
        ...userDoc,
        ...(cur.buyerOpenid ? { buyerOpenid: cur.buyerOpenid } : {}),
        ...(cur.weaverOpenid ? { weaverOpenid: cur.weaverOpenid } : {}),
        ...(cur.unionid ? { unionid: cur.unionid } : {}),
        completedOrderCount: cur.completedOrderCount ?? userDoc.completedOrderCount ?? 0,
        consecutiveTimeouts: cur.consecutiveTimeouts ?? userDoc.consecutiveTimeouts ?? 0,
        speedFactor: cur.speedFactor ?? userDoc.speedFactor ?? 1.0,
        createdAt: cur.createdAt ?? userDoc.createdAt,
        updatedAt: now,
      }),
    );
    const savedUserDoc = userUpd.updated && userUpd.doc ? userUpd.doc : userDoc;
    if (!userUpd.updated) await tx.put(COLLECTIONS.USERS, userDoc);

    let txStockCount = 0;
    if (input.stockBySku && typeof input.stockBySku === "object" && !Array.isArray(input.stockBySku)) {
      for (const [rawSku, rawQty] of Object.entries(input.stockBySku)) {
        const skuCode = rawSku.trim();
        const qty = Number(rawQty);
        if (!skuCode || !Number.isInteger(qty) || qty < 0 || qty > 500) continue;
        const sid = weaverStockId(userId, skuCode);
        const items = Array.from({ length: qty }, (_, i) => ({
          sourceType: "premade_quota" as const,
          createdAt: now - (i + 1) * DAY_MS,
        }));
        const oldestCreatedAt = items.length > 0 ? items[items.length - 1]!.createdAt : now;
        // Atomically preserve live buyer stock reservations & reservedQty during concurrent edits
        const stkUpd = await tx.atomicUpdate<WeaverStockDoc>(
          COLLECTIONS.WEAVER_STOCK,
          sid,
          () => true,
          (cur) => {
            const reservedCount = Math.max(0, cur.reservedQty);
            const keptReserved = cur.items.slice(0, reservedCount);
            while (keptReserved.length < reservedCount) {
              keptReserved.push({ sourceType: "premade_quota" as const, createdAt: now });
            }
            const keptAvail = cur.items.slice(reservedCount, reservedCount + qty);
            const extraNeeded = Math.max(0, qty - keptAvail.length);
            const addedAvail = Array.from({ length: extraNeeded }, (_, i) => ({
              sourceType: "premade_quota" as const,
              createdAt: now - (i + 1) * DAY_MS,
            }));
            const mergedItems = [...keptReserved, ...keptAvail, ...addedAvail];
            const nextOldest = mergedItems.length > 0
              ? mergedItems.reduce((min, it) => (it.createdAt < min ? it.createdAt : min), mergedItems[0]!.createdAt)
              : now;
            return {
              ...cur,
              availableQty: qty,
              items: mergedItems,
              oldestCreatedAt: nextOldest,
              version: cur.version + 1,
              updatedAt: now,
            };
          },
        );
        if (!stkUpd.updated) {
          await tx.put<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, {
            _id: sid,
            weaverId: userId,
            skuCode,
            availableQty: qty,
            reservedQty: 0,
            reservations: [],
            items,
            oldestCreatedAt,
            version: 1,
            updatedAt: now,
          });
        }
        txStockCount += qty;
      }
    }

    return { finalUserDoc: savedUserDoc, stockCount: txStockCount };
  });

  return { user: finalUserDoc, address: addressDoc, stockCount };
}
