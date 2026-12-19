import crypto from "node:crypto";
import {
  AppError, COLLECTIONS, DAY_MS, DEFAULT_DOUDIAN_GOLDEN_TEMPLATE, ERROR_CODES, HOUR_MS, ORDER_PACKAGE_STATUS_SPEC, PACKAGE_STATUS_GROUPS, REGION_LABELS, ZERO_FEN, addFen, asAddressId, asNonNegativeFen, asPackageId, asPatternId, asPatternModuleId, asPositiveFen, asProductId, asSkuCode, asUserId, asYarnCode,
  canTransition, composeModularPatternAndBom, computeStyleMaterialCostFen, formatCstCompactYmd, formatDoudianAddressAlias, isValidWeaverShortCode, normalizeDoudianShopId,
  validateCrochetPattern, validateDoudianListingDraft, type AddressDoc, type BagStickerDoc, type DispatchOfferDoc, type DoudianAddrSyncState, type DoudianListingDraftSpec,
  type DoudianPublishAction, type DoudianShipMode, type Fen, type OrderPackageDoc, type PatternDoc, type PatternModuleDoc, type PatternStep, type PatternValidationWarning,
  type PhotoReviewDoc, type ProductDoc, type ShipmentDoc, type StyleDoc, type StyleEnrollmentDoc, type SystemConfigDoc, type UserDoc, type WeaverStockDoc,
  type YarnBomEntry, type YarnCatalogDoc, type YarnPriceSpec, type RegionCode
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
import { cancelPackageShipmentAndStickerTx, cancelPendingDispatchOfferTx, closeOpenQcReviewsTx, escapeCsvCell, hasActiveAftersaleFreeze } from "../kit/orderLifecycle.ts";
import { LOCK1_IN_FLIGHT_DOUYIN_STATUSES } from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import {
  allowEmptyString, optionalBoundedInt, optionalNonNegativeInt, optionalString, optionalStringArray, requireArray, requireBoundedInt, requireEnum,
  requireNonNegativeInt, requirePlainObject, requirePositiveInt, requireString
} from "../kit/parse.ts";
import { isRestockablePackageItem, releaseReservationsByDocIdsTx, restockFilteredItemsTx } from "../kit/stockLock.ts";
import { mustTransitionDoc, revokeActiveDispatchOfferTx } from "../kit/transition.ts";
import type { LogisticsPort } from "../ports/index.ts";

const MAX_DOUDIAN_SHOP_ACTIVE_SLOTS = 500, MAX_STICKER_BATCH_SIZE = 1000, STICKER_CONCURRENCY = 16, BAG_REPLENISH_RAPID_DEDUP_MS = 30_000;
const VALID_REGION_CODES = Object.keys(REGION_LABELS) as readonly RegionCode[];
const BAG_REPLENISH_PREFIX = "bag_sticker_replenish:";
const INELIGIBLE_REASON_MESSAGES: Readonly<Record<WeaverIneligibilityReason, string>> = {
  not_approved: "目标织女尚未通过准入转正", exiting_or_exited: "目标织女正在退出或已退出合作，不可派单",
  not_accepting_orders: "目标织女当前未开启接单开关", paused: "目标织女当前处于休假暂停期",
  penalty_paused: "目标织女当前处于惩罚停单期", stalled_head: "目标织女当前队首包裹处于停工待处理状态",
  low_credit_score: "目标织女信用分低于派单最低门槛", self_order: "禁止将买家本人的订单派给本人",
  doudian_ineligible: "目标织女不满足抖店直发条件（需 live 池、上门取件、地址已同步且店铺匹配）",
  missing_enrollment: "目标织女尚未通过该特殊款式的报名认证",
};
const requireFen = (v: unknown, field: string, mode: "positive" | "non_negative"): Fen =>
  mode === "positive" ? asPositiveFen(requirePositiveInt(v, field)) : asNonNegativeFen(requireNonNegativeInt(v, field));
const optionalNonNegFen = (v: unknown, field: string): Fen => v === undefined ? ZERO_FEN : asNonNegativeFen(requireNonNegativeInt(v, field));
const optRawString = (v: unknown, field: string): string | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${field} 须为字符串`);
  return v;
};
function buildYarnPriceMap(yarnMap: ReadonlyMap<string, YarnCatalogDoc>, opts?: { requiredCodes?: readonly string[]; requireActive?: boolean }): Record<string, YarnPriceSpec> {
  const catalog: Record<string, YarnPriceSpec> = {};
  if (opts?.requiredCodes) {
    for (const code of opts.requiredCodes) {
      const y = yarnMap.get(code);
      if (!y) throw new AppError(ERROR_CODES.NOT_FOUND, `BOM 引用的线材编码不存在：${code}`);
      if (opts.requireActive && y.status !== "active") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `BOM 引用的线材非启用状态：${code} (${y.status})`);
      catalog[y._id] = { unitWeightG: y.unitWeightG, unitCostFen: y.unitCostFen };
    }
    return catalog;
  }
  for (const [yId, y] of yarnMap) if (y.unitWeightG > 0) catalog[yId] = { unitWeightG: y.unitWeightG, unitCostFen: y.unitCostFen };
  return catalog;
}
function sanitizePatternSteps(steps: unknown, fieldPrefix: string): PatternStep[] {
  const list = requireArray(steps, fieldPrefix);
  if (list.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${fieldPrefix} 至少包含 1 步针法说明`);
  return list.map((raw, idx) => {
    const p = `${fieldPrefix}[${idx}]`, s = requirePlainObject(raw, p);
    const stitchCount = optionalNonNegativeInt(s.stitchCount, `${p}.stitchCount`), note = optRawString(s.note, `${p}.note`);
    const imageFileId = optRawString(s.imageFileId, `${p}.imageFileId`), videoId = optRawString(s.videoId, `${p}.videoId`);
    return {
      rowNo: requirePositiveInt(s.rowNo, `${p}.rowNo`), text: requireString(s.text, `${p}.text`),
      ...(stitchCount !== undefined ? { stitchCount } : {}), ...(note !== undefined ? { note } : {}),
      ...(imageFileId !== undefined ? { imageFileId } : {}), ...(videoId ? { videoId } : {}),
    };
  });
}
function sanitizeYarnBom(rawBom: unknown, allowEmpty: boolean): YarnBomEntry[] {
  if (rawBom === null || rawBom === undefined) { if (allowEmpty) return []; throw new AppError(ERROR_CODES.VALIDATION_ERROR, "款级线材克重 BOM 不能为空"); }
  const list = requireArray(rawBom, "yarnBom");
  if (!allowEmpty && list.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "款级线材克重 BOM 不能为空");
  return list.map((raw, idx) => {
    const p = `yarnBom[${idx}]`, b = requirePlainObject(raw, p);
    return { yarnCode: requireString(b.yarnCode, `${p}.yarnCode`), netWeightG: requirePositiveInt(b.netWeightG, `${p}.netWeightG`), ...(b.slotKey !== undefined ? { slotKey: requireString(b.slotKey, `${p}.slotKey`) } : {}) };
  });
}
export async function upsertYarnCatalogItem(db: DbAdapter, item: YarnCatalogDoc): Promise<YarnCatalogDoc & { impactedStyleIds: string[] }> {
  requirePlainObject(item, "item");
  const id = asYarnCode(requireString(item._id, "_id")), itemType = requireEnum(item.itemType, "itemType", ["yarn", "accessory_kit", "material_pack"] as const);
  const status = requireEnum(item.status ?? "active", "status", ["active", "out_of_stock", "archived"] as const), unitWeightG = requireNonNegativeInt(item.unitWeightG, "unitWeightG");
  if (itemType === "yarn" && unitWeightG <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "毛线单团克重须为正整数克");
  const packItems = item.packItems !== undefined ? requireArray(item.packItems, "packItems").map((pi, idx) => {
    const obj = requirePlainObject(pi, `packItems[${idx}]`);
    return { yarnCode: requireString(obj.yarnCode, `packItems[${idx}].yarnCode`), qty: requirePositiveInt(obj.qty, `packItems[${idx}].qty`) };
  }) : undefined;
  const doc: YarnCatalogDoc = {
    _id: id, name: requireString(item.name, "name"), brand: allowEmptyString(item.brand, "brand", ""), itemType, isBase12: Boolean(item.isBase12),
    isMaterialPack: Boolean(item.isMaterialPack || itemType === "material_pack"), ...(packItems ? { packItems } : {}), unitWeightG,
    unitCostFen: requireFen(item.unitCostFen, "unitCostFen", status === "active" ? "positive" : "non_negative"),
    supplierId: optionalString(item.supplierId, "supplierId") ?? "SUP_JZH_MAIN", supplierSkuCode: requireString(item.supplierSkuCode, "supplierSkuCode"), status,
  };
  const prev = await db.get<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, id);
  await db.put(COLLECTIONS.YARN_CATALOG, doc);
  const impactedStyleIds: string[] = [];
  if (prev && doc.unitCostFen > prev.unitCostFen) {
    const candidateStyles = await db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: { $in: ["active", "draft"] } }, (s) => s.yarnBom.some((b) => b.yarnCode === id));
    if (candidateStyles.length > 0) {
      const catalog = buildYarnPriceMap(await getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, candidateStyles.flatMap((st) => st.yarnBom.map((b) => asYarnCode(b.yarnCode)))));
      for (const st of candidateStyles) if (st.yarnBom.every((b) => Object.hasOwn(catalog, b.yarnCode)) && computeStyleMaterialCostFen(st.yarnBom, catalog, st.wasteRateBp, st.extraAccessoryCostFen) > st.yarnPoolAccrualFen) impactedStyleIds.push(st._id);
    }
  }
  return { ...doc, impactedStyleIds };
}
export async function upsertPatternModule(
  db: DbAdapter, mod: Omit<PatternModuleDoc, "updatedAt" | "extraAccessoryCostFen"> & { extraAccessoryCostFen?: number | Fen }, nowUtcMs: number = Date.now(),
): Promise<PatternModuleDoc> {
  requirePlainObject(mod, "mod");
  const yarnBom = sanitizeYarnBom(mod.yarnBom, true);
  const doc: PatternModuleDoc = {
    _id: asPatternModuleId(requireString(mod._id, "_id")), name: requireString(mod.name, "name"), category: requireEnum(mod.category, "category", ["body", "head", "outfit", "accessory", "joint"] as const),
    standardMin: requirePositiveInt(mod.standardMin, "standardMin"), yarnBom, extraAccessoryCostFen: optionalNonNegFen(mod.extraAccessoryCostFen, "extraAccessoryCostFen"),
    steps: sanitizePatternSteps(mod.steps, "图解部件 steps"), authorUserId: optionalString(mod.authorUserId, "authorUserId") ?? "usr_admin",
    status: requireEnum(mod.status ?? "approved", "status", ["draft", "approved", "archived"] as const), updatedAt: nowUtcMs,
  };
  if (yarnBom.length > 0) {
    const yarnMap = await getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, yarnBom.map((b) => asYarnCode(b.yarnCode)));
    for (const entry of yarnBom) if (!yarnMap.has(entry.yarnCode)) throw new AppError(ERROR_CODES.NOT_FOUND, `图解部件 BOM 引用的线材编码不存在：${entry.yarnCode}`);
  }
  await db.put(COLLECTIONS.PATTERN_MODULES, doc);
  return doc;
}
export async function upsertPattern(
  db: DbAdapter, pat: Omit<PatternDoc, "_id" | "updatedAt" | "version" | "parts"> & { _id?: string; version?: number; parts?: PatternDoc["parts"]; colorSlotOverridesByModule?: Record<string, Record<string, string>> },
  nowUtcMs: number = Date.now(),
): Promise<PatternDoc & { validationWarnings?: PatternValidationWarning[] }> {
  requirePlainObject(pat, "pat");
  const id = pat._id !== undefined ? asPatternId(requireString(pat._id, "_id")) : newPatternId(), skuCode = requireString(pat.skuCode, "skuCode");
  const version = requirePositiveInt(pat.version ?? 1, "version"), status = requireEnum(pat.status ?? "approved", "status", ["draft", "approved"] as const);
  if (status === "draft") {
    const activeStyles = await db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: "active" }, (s) => s.patternId === id, { limit: 1 });
    if (activeStyles.length > 0) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `图解 ${id} 正被在售款式 (${activeStyles[0]!._id}) 引用，禁止降级为草稿`);
  }
  let resolvedParts: PatternDoc["parts"] = pat.parts !== null && pat.parts !== undefined ? requireArray(pat.parts, "parts").map((raw, idx) => {
    const obj = requirePlainObject(raw, `parts[${idx}]`), moduleId = optionalString(obj.moduleId, `parts[${idx}].moduleId`);
    return { partName: requireString(obj.partName, `parts[${idx}].partName`), ...(moduleId ? { moduleId } : {}), steps: sanitizePatternSteps(obj.steps, `parts[${idx}].steps`) };
  }) : [];
  const sourceModuleIds = pat.sourceModuleIds !== undefined ? optionalStringArray(pat.sourceModuleIds, "sourceModuleIds") : undefined;
  if (sourceModuleIds?.length) {
    const modMap = await getManyByIds<PatternModuleDoc>(db, COLLECTIONS.PATTERN_MODULES, sourceModuleIds.map((mid) => asPatternModuleId(mid)));
    const selections: Array<{ module: PatternModuleDoc; colorSlotOverrides?: Record<string, string> }> = [], neededYarnCodes: string[] = [];
    for (const modId of sourceModuleIds) {
      const mod = modMap.get(modId);
      if (!mod) throw new AppError(ERROR_CODES.NOT_FOUND, `未找到图解部件模块：${modId}`);
      if (status === "approved" && mod.status !== "approved") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `已审核图解引用的部件模块尚未通过审核：${modId}`);
      const overrides = pat.colorSlotOverridesByModule?.[modId];
      selections.push({ module: mod, colorSlotOverrides: overrides });
      for (const entry of mod.yarnBom) neededYarnCodes.push((entry.slotKey && overrides?.[entry.slotKey]) || entry.yarnCode);
    }
    if (resolvedParts.length === 0) resolvedParts = composeModularPatternAndBom(selections, buildYarnPriceMap(await getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, neededYarnCodes.map((yc) => asYarnCode(yc))))).assembledParts;
  }
  if (resolvedParts.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "歌词式图解必须包含至少 1 个部位步骤或可拼装模块");
  const copyrightDocId = optionalString(pat.copyrightDocId, "copyrightDocId");
  const doc: PatternDoc = { _id: id, skuCode, version, ...(sourceModuleIds ? { sourceModuleIds } : {}), parts: resolvedParts, authorUserId: optionalString(pat.authorUserId, "authorUserId") ?? "usr_admin", ...(copyrightDocId ? { copyrightDocId } : {}), status, updatedAt: nowUtcMs };
  await db.put(COLLECTIONS.PATTERNS, doc);
  const validationWarnings: PatternValidationWarning[] = validateCrochetPattern(doc.parts);
  return validationWarnings.length > 0 ? { ...doc, validationWarnings } : doc;
}
export interface UpsertStyleInput
  extends Pick<StyleDoc, "name" | "standardMin" | "patternId" | "yarnBom">,
    Partial<Omit<StyleDoc, "_id" | "name" | "standardMin" | "patternId" | "yarnBom" | "materialCostFen" | "yarnPoolAccrualFen" | "craftFeeFen" | "extraAccessoryCostFen" | "weaverShipShareFen" | "royaltyFen" | "creatorQcFeeFen">> {
  _id?: string; skuCode?: string; yarnPoolAccrualFen: number | Fen; craftFeeFen: number | Fen;
  extraAccessoryCostFen?: number | Fen; weaverShipShareFen?: number | Fen; royaltyFen?: number | Fen; creatorQcFeeFen?: number | Fen;
}
export async function upsertStyleWithBom(db: DbAdapter, input: UpsertStyleInput): Promise<StyleDoc> {
  requirePlainObject(input, "input");
  const skuCode = asSkuCode(requireString(input._id ?? input.skuCode, "skuCode")), name = requireString(input.name, "name");
  const patternId = asPatternId(requireString(input.patternId, "patternId")), standardMin = requirePositiveInt(input.standardMin, "standardMin");
  const yarnBom = sanitizeYarnBom(input.yarnBom, false), riskClass = requireEnum(input.riskClass ?? "core", "riskClass", ["core", "trial"] as const);
  const ownerType = requireEnum(input.ownerType ?? "platform", "ownerType", ["platform", "creator"] as const), creatorUserId = optionalString(input.creatorUserId, "creatorUserId");
  if (ownerType === "creator" && !creatorUserId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "创作者归属款式 (ownerType=creator) 须指定 creatorUserId");
  const qcOwner = requireEnum(input.qcOwner ?? "reviewer_or_admin", "qcOwner", ["reviewer_or_admin", "creator_led"] as const);
  const status = requireEnum(input.status ?? "active", "status", ["draft", "active", "archived"] as const);
  const trafficCommissionBp = requireBoundedInt(input.trafficCommissionBp ?? 0, "trafficCommissionBp", 0, 10000);
  const yarnCodes = yarnBom.map((b) => asYarnCode(b.yarnCode));
  const [patternDoc, yarnMap, existingStyle] = await Promise.all([db.get<PatternDoc>(COLLECTIONS.PATTERNS, patternId), getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, yarnCodes), db.get<StyleDoc>(COLLECTIONS.STYLES, skuCode)]);
  if (!patternDoc) throw new AppError(ERROR_CODES.NOT_FOUND, `关联图解不存在：${patternId}`);
  if (patternDoc.skuCode !== skuCode) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `关联图解 ${patternId} 绑定款号 (${patternDoc.skuCode}) 与当前款号 (${skuCode}) 不一致`);
  if (status === "active" && patternDoc.status !== "approved") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `上架款式关联的图解尚未审核通过：${patternId}`);
  const wasteRateBp = input.wasteRateBp ?? 1000, extraAccessoryCostFen = optionalNonNegFen(input.extraAccessoryCostFen, "extraAccessoryCostFen");
  const materialCostFen = computeStyleMaterialCostFen(yarnBom, buildYarnPriceMap(yarnMap, { requiredCodes: yarnCodes, requireActive: status !== "archived" }), wasteRateBp, extraAccessoryCostFen);
  const yarnPoolAccrualFen = requireFen(input.yarnPoolAccrualFen, "yarnPoolAccrualFen", "non_negative");
  if (yarnPoolAccrualFen < materialCostFen) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `线材池计提(${yarnPoolAccrualFen}分)不得低于BOM核算材料成本(${materialCostFen}分)，严防线材池亏空`, { yarnPoolAccrualFen, materialCostFen });
  const craftFeeFen = requireFen(input.craftFeeFen, "craftFeeFen", "positive"), weaverShipShareFen = optionalNonNegFen(input.weaverShipShareFen, "weaverShipShareFen");
  if (weaverShipShareFen > craftFeeFen) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "织女分摊邮费不得超过单件纯工价");
  const doudianProductId = input.doudianProductId !== undefined ? optionalString(input.doudianProductId, "doudianProductId", 64) : existingStyle?.doudianProductId;
  const autoSyncDoudianStock = input.autoSyncDoudianStock !== undefined ? Boolean(input.autoSyncDoudianStock) : (existingStyle?.autoSyncDoudianStock ?? (doudianProductId ? true : undefined));
  const doc: StyleDoc = {
    _id: skuCode, name, riskClass, standardMin, patternId, yarnBom, wasteRateBp, extraAccessoryCostFen, materialCostFen, yarnPoolAccrualFen, craftFeeFen, weaverShipShareFen,
    ownerType, creatorUserId, tutorialVideoUrl: optionalString(input.tutorialVideoUrl, "tutorialVideoUrl"), qcOwner, royaltyFen: optionalNonNegFen(input.royaltyFen, "royaltyFen"),
    creatorQcFeeFen: optionalNonNegFen(input.creatorQcFeeFen, "creatorQcFeeFen"), trafficCommissionBp, requiresEnrollment: Boolean(input.requiresEnrollment),
    enrollmentQuota: optionalNonNegativeInt(input.enrollmentQuota, "enrollmentQuota"), enrollmentMinOrderCount: optionalNonNegativeInt(input.enrollmentMinOrderCount, "enrollmentMinOrderCount"),
    licenseDocId: optionalString(input.licenseDocId, "licenseDocId"), ...(doudianProductId ? { doudianProductId } : {}), ...(autoSyncDoudianStock !== undefined ? { autoSyncDoudianStock } : {}), status,
  };
  await db.transaction(async (tx) => {
    await tx.put(COLLECTIONS.STYLES, doc);
    if (status === "archived" && !skuCode.endsWith("-CUST")) {
      const custStyle = await tx.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode(`${skuCode}-CUST`));
      if (custStyle && custStyle.status !== "archived") await tx.put(COLLECTIONS.STYLES, { ...custStyle, status: "archived" });
    }
  });
  return doc;
}
export async function bindStyleDoudianProduct(db: DbAdapter, params: { skuCode: string; doudianProductId?: string; autoSyncDoudianStock?: boolean }): Promise<StyleDoc> {
  const skuCode = asSkuCode(requireString(params.skuCode, "skuCode", 64));
  const nextProductId = params.doudianProductId !== undefined ? optionalString(params.doudianProductId, "doudianProductId", 64) : undefined;
  const hasAutoSync = params.autoSyncDoudianStock !== undefined;
  if (params.doudianProductId === undefined && !hasAutoSync) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "至少需要提供 doudianProductId 或 autoSyncDoudianStock 之一");
  if (!(await db.get<StyleDoc>(COLLECTIONS.STYLES, skuCode))) throw new AppError(ERROR_CODES.NOT_FOUND, `未找到款式主数据：${skuCode}`);
  const upd = await db.atomicUpdate<StyleDoc>(COLLECTIONS.STYLES, skuCode, () => true, (cur) => {
    const next: StyleDoc = { ...cur };
    if (params.doudianProductId !== undefined) { if (nextProductId) next.doudianProductId = nextProductId; else delete next.doudianProductId; }
    if (hasAutoSync) next.autoSyncDoudianStock = Boolean(params.autoSyncDoudianStock);
    else if (nextProductId && cur.autoSyncDoudianStock === undefined) next.autoSyncDoudianStock = true;
    return next;
  });
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, `款式 ${skuCode} 绑定抖店商品并发冲突`);
  return upd.doc;
}
export interface UpsertProductInput
  extends Pick<ProductDoc, "skuCode" | "saleType" | "title">,
    Partial<Omit<ProductDoc, "skuCode" | "saleType" | "title" | "priceFen" | "buyerShipFeeFen" | "updatedAt">> {
  priceFen: number | Fen; buyerShipFeeFen?: number | Fen;
}
const buildProductDoc = (p: { _id: ProductDoc["_id"]; skuCode: string; saleType: "made_to_order" | "ready_stock"; title: string; coverFileIds: string[]; detailFileIds: string[]; priceFen: Fen; buyerShipFeeFen: Fen; etaText: string; sortOrder: unknown; isOnSale: boolean; updatedAt: number }): ProductDoc => ({
  _id: p._id, skuCode: p.skuCode, saleType: p.saleType, title: p.title, coverFileIds: p.coverFileIds, detailFileIds: p.detailFileIds, priceFen: p.priceFen,
  buyerShipFeeFen: p.buyerShipFeeFen, etaText: p.etaText, sortOrder: typeof p.sortOrder === "number" && Number.isInteger(p.sortOrder) ? p.sortOrder : 10, isOnSale: p.isOnSale, updatedAt: p.updatedAt,
});
export async function upsertProduct(db: DbAdapter, input: UpsertProductInput, nowUtcMs: number = Date.now()): Promise<ProductDoc> {
  requirePlainObject(input, "input");
  const skuCode = asSkuCode(requireString(input.skuCode, "skuCode")), title = requireString(input.title, "title");
  const saleType = requireEnum(input.saleType ?? "made_to_order", "saleType", ["made_to_order", "ready_stock"] as const);
  const priceFen = requireFen(input.priceFen, "priceFen", "positive"), buyerShipFeeFen = optionalNonNegFen(input.buyerShipFeeFen, "buyerShipFeeFen");
  const style = await db.get<StyleDoc>(COLLECTIONS.STYLES, skuCode);
  if (!style) throw new AppError(ERROR_CODES.NOT_FOUND, `未找到关联款式主数据：${skuCode}`);
  const isOnSale = input.isOnSale ?? true;
  if (isOnSale && style.status !== "active") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `关联款式 ${skuCode} 当前状态为 ${style.status}，非启用款式禁止上架销售`);
  const minFloorFen = addFen(style.craftFeeFen, style.yarnPoolAccrualFen);
  if (priceFen < minFloorFen) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `商品售价 (${priceFen} 分) 不得低于单件纯工价与线材池计提之和 (${minFloorFen} 分)，严防错标价亏损`, { priceFen, minFloorFen });
  const doc = buildProductDoc({
    _id: input._id !== undefined ? asProductId(requireString(input._id, "_id")) : newProductId(), skuCode, saleType, title,
    coverFileIds: optionalStringArray(input.coverFileIds, "coverFileIds"), detailFileIds: optionalStringArray(input.detailFileIds, "detailFileIds"),
    priceFen, buyerShipFeeFen, etaText: optionalString(input.etaText, "etaText") ?? (saleType === "ready_stock" ? "现货 48 小时内发出" : "下单后 3–5 天内发出"),
    sortOrder: input.sortOrder, isOnSale, updatedAt: nowUtcMs,
  });
  await db.put(COLLECTIONS.PRODUCTS, doc);
  return doc;
}
const buildBagStickerCsv = (codes: readonly string[], weaverNo: string, weaverId: string, batchId: string): string =>
  ["code,weaverNo,weaverId,batchId", ...codes.map((c) => [c, weaverNo, weaverId, batchId].map(escapeCsvCell).join(","))].join("\n");
export interface BagStickerBatchResult { batchId: string; weaverId: string; weaverNo: string; createdCount: number; skippedCount: number; codes: string[]; csvContent: string }
export async function generateBagStickerBatch(
  db: DbAdapter, params: { weaverId: string; batchId?: string; codes?: readonly string[]; qty?: number; nowUtcMs?: number },
): Promise<BagStickerBatchResult> {
  const weaverId = asUserId(requireString(params.weaverId, "weaverId")), weaver = await db.get<UserDoc>(COLLECTIONS.USERS, weaverId);
  if (!weaver) throw new AppError(ERROR_CODES.NOT_FOUND, `织女不存在：${weaverId}`);
  const weaverNo = weaver.weaverNo ?? weaver._id;
  if (params.codes !== undefined) {
    const batchId = requireString(params.batchId, "batchId"), rawCodes = requireArray(params.codes, "codes", MAX_STICKER_BATCH_SIZE);
    if (rawCodes.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "批次号与袋码列表不能为空");
    const uniqueCodes: string[] = [], seen = new Set<string>();
    let skippedCount = 0;
    for (const raw of rawCodes) {
      const code = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
      if (!code) continue;
      if (seen.has(code)) { skippedCount++; continue; }
      seen.add(code); uniqueCodes.push(code);
    }
    if (uniqueCodes.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "袋码列表中不含有效非空编码");
    const existingMap = await getManyByIds<BagStickerDoc>(db, COLLECTIONS.BAG_STICKERS, uniqueCodes.map(bagStickerId));
    const conflictingCodes: string[] = [], codesToInsert: string[] = [];
    for (const code of uniqueCodes) {
      const ex = existingMap.get(bagStickerId(code));
      if (!ex) codesToInsert.push(code); else if (ex.weaverId !== weaverId) conflictingCodes.push(code); else skippedCount++;
    }
    if (conflictingCodes.length > 0) throw new AppError(ERROR_CODES.CAS_CONFLICT, `存在已归属其他织女的袋码，拒绝覆盖或静默跳过：${conflictingCodes.slice(0, 5).join(", ")}`, { conflictingCodes });
    let createdCount = 0;
    await runBounded(codesToInsert, STICKER_CONCURRENCY, async (code) => {
      const id = bagStickerId(code);
      if ((await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { _id: id, code, weaverId, batchId, status: "unused", version: 1 })).inserted) { createdCount++; return; }
      const raced = await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, id);
      if (raced && raced.weaverId !== weaverId) throw new AppError(ERROR_CODES.CAS_CONFLICT, `袋码 ${code} 并发归属冲突（已归属其他织女）`);
      skippedCount++;
    });
    return { batchId, weaverId, weaverNo, createdCount, skippedCount, codes: uniqueCodes, csvContent: buildBagStickerCsv(uniqueCodes, weaverNo, weaverId, batchId) };
  }
  if (params.qty === undefined) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请提供袋码列表 codes 或自动生成数量 qty (1-1000)");
  const qty = requireBoundedInt(params.qty, "qty", 1, MAX_STICKER_BATCH_SIZE), yymmdd = formatCstCompactYmd(params.nowUtcMs ?? Date.now()).slice(2);
  const weaverPrefix = weaverNo.toUpperCase().replace(/[^A-Z0-9_-]/g, "") || "WVR";
  const batchId = optionalString(params.batchId, "batchId", 80) ?? `BAG_${yymmdd}_${weaverPrefix}_${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
  const dayPrefix = `${weaverPrefix}-B${yymmdd}-`;
  let maxSeq = 0;
  for (const s of await db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId })) {
    const seqMatch = s.code.startsWith(dayPrefix) ? /^(\d+)/.exec(s.code.slice(dayPrefix.length)) : null;
    if (seqMatch) { const n = Number(seqMatch[1]); if (Number.isSafeInteger(n) && n > maxSeq) maxSeq = n; }
  }
  const createdBySlot: string[] = new Array(qty);
  await runBounded(Array.from({ length: qty }, (_, i) => maxSeq + 1 + i), STICKER_CONCURRENCY, async (seq, idx) => {
    const baseCode = `${dayPrefix}${String(seq).padStart(3, "0")}`;
    let candidate = baseCode;
    for (let attempt = 0; attempt < 10; attempt++) {
      if ((await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { _id: bagStickerId(candidate), code: candidate, weaverId, batchId, status: "unused", version: 1 })).inserted) { createdBySlot[idx] = candidate; return; }
      candidate = `${baseCode}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    }
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "自动生成袋码发生连续编号冲突，请重试");
  });
  const codes = createdBySlot.filter((c): c is string => typeof c === "string" && c.length > 0);
  return { batchId, weaverId, weaverNo, createdCount: codes.length, skippedCount: 0, codes, csvContent: buildBagStickerCsv(codes, weaverNo, weaverId, batchId) };
}
export interface BagStickerReplenishRecord {
  weaverId: string; weaverNo: string; mode: "solo" | "yarn"; qty: number; batchId: string; idempotencyKey?: string;
  remainingBefore: number; unusedCountAfter: number; replenishedAt: number; operatorId: string; note: string;
}
export interface BagStickerLowStockItem {
  weaverId: string; weaverNo: string; realName: string; region: string; remainingCount: number; status: "pending" | "sent";
  replenishMode?: "solo" | "yarn"; replenishQty?: number; replenishBatchId?: string; replenishedAt?: number; note: string;
}
export interface BagStickerInventorySnapshot {
  bagStockTotal: number; lowStockThreshold: number;
  weavers: Array<{ weaverId: string; weaverNo: string; realName: string; region: string; unusedCount: number }>;
  lowStockQueue: BagStickerLowStockItem[];
}
export async function listBagStickerInventoryAndLowStock(db: DbAdapter, opts?: { threshold?: number; nowUtcMs?: number }): Promise<BagStickerInventorySnapshot> {
  const threshold = opts?.threshold ?? DEFAULT_SETTINGS_VALUES.bagStickers.lowStockThreshold, now = opts?.nowUtcMs ?? Date.now();
  const [unusedStickers, approvedWeavers, replenishDocs] = await Promise.all([
    db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { status: "unused" }),
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver", funnelStage: "approved" }),
    db.findWhere<SystemConfigDoc>(COLLECTIONS.CONFIG, { kind: "bag_sticker_replenish" }, (d) => d._id.startsWith(BAG_REPLENISH_PREFIX)),
  ]);
  const unusedByWeaver = new Map<string, number>(), replenishByWeaver = new Map<string, Partial<BagStickerReplenishRecord>>();
  for (const s of unusedStickers) unusedByWeaver.set(s.weaverId, (unusedByWeaver.get(s.weaverId) ?? 0) + 1);
  for (const doc of replenishDocs) {
    const wId = readConfigValue<string>(doc, "weaverId", doc._id.slice(BAG_REPLENISH_PREFIX.length));
    if (!wId) continue;
    const rv = <T>(k: string) => readConfigValue<T | undefined>(doc, k, undefined);
    replenishByWeaver.set(wId, { weaverId: wId, weaverNo: rv("weaverNo"), mode: rv("mode"), qty: rv("qty"), batchId: rv("batchId"), remainingBefore: rv("remainingBefore"), unusedCountAfter: rv("unusedCountAfter"), replenishedAt: rv("replenishedAt"), operatorId: rv("operatorId"), note: rv("note") });
  }
  const weavers = approvedWeavers.filter((w) => w.exitStatus !== "exited").map((w) => ({
    weaverId: w._id, weaverNo: w.weaverNo ?? w._id, realName: w.realName || w.nickname || w.weaverNo || w._id,
    region: w.regionCode ? (REGION_LABELS[w.regionCode] ?? w.regionCode) : (w.cityQuotaKey?.split("-")[0] || "未分区"), unusedCount: unusedByWeaver.get(w._id) ?? 0,
  })).sort((a, b) => a.weaverNo.localeCompare(b.weaverNo));
  const lowStockQueue: BagStickerLowStockItem[] = [];
  for (const w of weavers) {
    const rep = replenishByWeaver.get(w.weaverId), repAt = typeof rep?.replenishedAt === "number" ? rep.replenishedAt : undefined;
    const repMode = rep?.mode === "solo" || rep?.mode === "yarn" ? rep.mode : undefined, repAfter = typeof rep?.unusedCountAfter === "number" ? rep.unusedCountAfter : undefined;
    const isSent = Boolean(repAt !== undefined && repAt >= now - (repMode === "yarn" ? 7 : 14) * DAY_MS && repMode && !(w.unusedCount < threshold && repAfter !== undefined && w.unusedCount < repAfter));
    if (w.unusedCount < threshold || isSent) {
      lowStockQueue.push({
        weaverId: w.weaverId, weaverNo: w.weaverNo, realName: w.realName, region: w.region, remainingCount: w.unusedCount, status: isSent ? "sent" : "pending",
        ...(repMode ? { replenishMode: repMode } : {}), ...(typeof rep?.qty === "number" ? { replenishQty: rep.qty } : {}),
        ...(rep?.batchId ? { replenishBatchId: rep.batchId } : {}), ...(repAt !== undefined ? { replenishedAt: repAt } : {}),
        note: isSent ? (rep?.note || `已安排${repMode === "yarn" ? "随本周毛线合并" : "异地独立"}补寄 ${rep?.qty ?? DEFAULT_SETTINGS_VALUES.bagStickers.defaultReplenishQty} 枚（批次 ${rep?.batchId ?? ""}）`)
          : `当前仅剩 ${w.unusedCount} 枚未使用袋码（低于 ${threshold} 枚预警线），请安排补寄`,
      });
    }
  }
  lowStockQueue.sort((a, b) => (a.status !== b.status ? (a.status === "pending" ? -1 : 1) : a.status === "pending" ? a.remainingCount - b.remainingCount || a.weaverNo.localeCompare(b.weaverNo) : (b.replenishedAt ?? 0) - (a.replenishedAt ?? 0)));
  return { bagStockTotal: unusedStickers.length, lowStockThreshold: threshold, weavers, lowStockQueue };
}
export async function listWeaverUnusedBagStickers(
  db: DbAdapter,
  params: { weaverId: string; limit?: number },
): Promise<{ weaverId: string; weaverNo: string; realName: string; unusedCount: number; items: Array<{ code: string; batchId: string }> }> {
  const weaverId = asUserId(requireString(params.weaverId, "weaverId", 80));
  const limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 50)));
  const [user, stickers] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, weaverId),
    db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId, status: "unused" }),
  ]);
  if (!user) throw new AppError(ERROR_CODES.NOT_FOUND, `织女不存在 (${weaverId})`);
  const sorted = [...stickers].sort((a, b) => a.code.localeCompare(b.code));
  return {
    weaverId,
    weaverNo: user.weaverNo ?? weaverId,
    realName: user.realName || user.nickname || user.weaverNo || weaverId,
    unusedCount: sorted.length,
    items: sorted.slice(0, limit).map((s) => ({ code: s.code, batchId: s.batchId })),
  };
}
async function buildBagStickerReplenishReplay(db: DbAdapter, p: { weaverId: string; weaverNo: string; mode: "solo" | "yarn"; qty: number; batchId: string }) {
  const [batchStickers, unusedStickers] = await Promise.all([
    db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: p.weaverId, batchId: p.batchId }),
    db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: p.weaverId, status: "unused" }),
  ]);
  const codes = batchStickers.map((s) => s.code).sort((a, b) => a.localeCompare(b));
  return { ...p, status: "sent" as const, createdCount: codes.length, remainingCountAfter: unusedStickers.length, codes, csvContent: buildBagStickerCsv(codes, p.weaverNo, p.weaverId, p.batchId), idempotentReplay: true };
}
export async function recordBagStickerReplenishment(
  db: DbAdapter, params: { weaverId: string; mode: "solo" | "yarn"; qty?: number; note?: string; batchId?: string; idempotencyKey?: string; operatorId: string; nowUtcMs?: number },
): Promise<{ weaverId: string; weaverNo: string; mode: "solo" | "yarn"; qty: number; status: "sent"; batchId: string; createdCount: number; remainingCountAfter: number; codes: string[]; csvContent: string; idempotentReplay?: boolean }> {
  const now = params.nowUtcMs ?? Date.now(), weaverId = asUserId(requireString(params.weaverId, "weaverId")), mode = requireEnum(params.mode, "mode", ["solo", "yarn"] as const);
  const qty = optionalBoundedInt(params.qty, "qty", 1, 500) ?? DEFAULT_SETTINGS_VALUES.bagStickers.defaultReplenishQty;
  const customNote = optionalString(params.note, "note", 300), explicitBatchId = optionalString(params.batchId, "batchId", 80), idempotencyKey = optionalString(params.idempotencyKey, "idempotencyKey", 120);
  const weaver = await db.get<UserDoc>(COLLECTIONS.USERS, weaverId);
  if (!weaver || weaver.funnelStage !== "approved" || weaver.exitStatus === "exited") throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仅可为正式在岗织女登记袋码补寄");
  const weaverNo = weaver.weaverNo ?? weaver._id;
  const idemDocId = idempotencyKey ? `${BAG_REPLENISH_PREFIX}idem:${idempotencyKey}` : explicitBatchId ? `${BAG_REPLENISH_PREFIX}batch:${explicitBatchId}` : undefined;
  const tryReplay = (doc: SystemConfigDoc | null) => {
    const doneBatchId = readConfigValue<string | undefined>(doc, "batchId", undefined);
    return doc && doneBatchId ? buildBagStickerReplenishReplay(db, { weaverId, weaverNo, mode: readConfigValue<"solo" | "yarn">(doc, "mode", mode), qty: readConfigValue<number>(doc, "qty", qty), batchId: doneBatchId }) : null;
  };
  if (idemDocId) {
    const existingReplay = tryReplay(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, idemDocId));
    if (existingReplay) return existingReplay;
    if (!(await db.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: idemDocId, kind: "bag_sticker_replenish_idem", weaverId, mode, qty, value: { weaverId, mode, qty, inFlight: true }, updatedBy: params.operatorId, updatedAt: now })).inserted) {
      const racedReplay = tryReplay(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, idemDocId));
      if (racedReplay) return racedReplay;
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "袋码补寄请求正在处理中，请勿重复提交");
    }
  } else {
    const prevDoc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `${BAG_REPLENISH_PREFIX}${weaverId}`);
    const prevBatchId = readConfigValue<string | undefined>(prevDoc, "batchId", undefined), prevRepAt = readConfigValue<number | undefined>(prevDoc, "replenishedAt", undefined);
    if (prevBatchId && readConfigValue<string | undefined>(prevDoc, "mode", undefined) === mode && readConfigValue<number | undefined>(prevDoc, "qty", undefined) === qty && typeof prevRepAt === "number" && Math.abs(now - prevRepAt) <= BAG_REPLENISH_RAPID_DEDUP_MS) {
      return buildBagStickerReplenishReplay(db, { weaverId, weaverNo, mode, qty, batchId: prevBatchId });
    }
  }
  if (explicitBatchId && (await db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId, batchId: explicitBatchId }, undefined, { limit: 1 })).length > 0) {
    if (idemDocId) await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: idemDocId, kind: "bag_sticker_replenish_idem", weaverId, mode, qty, batchId: explicitBatchId, value: { weaverId, mode, qty, batchId: explicitBatchId }, updatedBy: params.operatorId, updatedAt: now });
    return buildBagStickerReplenishReplay(db, { weaverId, weaverNo, mode, qty, batchId: explicitBatchId });
  }
  let batch: BagStickerBatchResult;
  const remainingBefore = (await db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId, status: "unused" })).length;
  try { batch = await generateBagStickerBatch(db, { weaverId, qty, ...(explicitBatchId ? { batchId: explicitBatchId } : {}), nowUtcMs: now }); }
  catch (err) {
    if (idemDocId) {
      await db.remove(COLLECTIONS.CONFIG, idemDocId).catch((rmErr: unknown) => {
        console.warn("[cloud:catalogAdmin] cleanup idemDoc failed:", idemDocId, rmErr instanceof Error ? rmErr.message : String(rmErr));
      });
    }
    throw err;
  }
  const remainingCountAfter = remainingBefore + batch.createdCount;
  const record: BagStickerReplenishRecord = {
    weaverId, weaverNo: batch.weaverNo, mode, qty, batchId: batch.batchId, ...(idempotencyKey ? { idempotencyKey } : {}),
    remainingBefore, unusedCountAfter: remainingCountAfter, replenishedAt: now, operatorId: params.operatorId,
    note: customNote ?? `${mode === "yarn" ? "随本周毛线合并" : "异地独立"}补寄 ${batch.createdCount} 枚（批次 ${batch.batchId}）`,
  };
  const saveCfg = (_id: string, kind: string) => db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id, kind, ...record, value: { ...record }, updatedBy: params.operatorId, updatedAt: now });
  await saveCfg(`${BAG_REPLENISH_PREFIX}${weaverId}`, "bag_sticker_replenish");
  if (idemDocId) await saveCfg(idemDocId, "bag_sticker_replenish_idem");
  return { weaverId, weaverNo: batch.weaverNo, mode, qty, status: "sent", batchId: batch.batchId, createdCount: batch.createdCount, remainingCountAfter, codes: batch.codes, csvContent: batch.csvContent };
}
export const upsertSystemConfig = (db: DbAdapter, key: string, value: Record<string, unknown>, adminUserId: string, nowUtcMs: number = Date.now()): Promise<SystemConfigDoc> =>
  mergeSystemConfig(db, key, value, nowUtcMs, undefined, adminUserId);
export async function getSystemConfig(db: DbAdapter, key: string): Promise<SystemConfigDoc | null> {
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!cleanKey) return null;
  if (isHardProtectedConfigKey(cleanKey)) throw new AppError(ERROR_CODES.FORBIDDEN, "系统内部受保护配置项禁止通过普通配置接口读取");
  return db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, cleanKey);
}
export async function reassignManualHoldPackage(
  db: DbAdapter, params: { packageId: string; targetWeaverId?: string; logisticsPort?: Pick<LogisticsPort, "cancelPickup">; nowUtcMs?: number },
): Promise<{ package: OrderPackageDoc; offer?: DispatchOfferDoc }> {
  const now = params.nowUtcMs ?? Date.now();
  const [pkg, targetWeaver] = await Promise.all([db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(params.packageId)), params.targetWeaverId ? db.get<UserDoc>(COLLECTIONS.USERS, asUserId(params.targetWeaverId)) : Promise.resolve(null)]);
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
  if (pkg.status !== "manual_hold") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `仅 manual_hold 状态包裹可执行异常改派（当前：${pkg.status}）`);
  if (hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹处于售后/退款冻结中，禁止改派或重入派单池");
  if (params.targetWeaverId) {
    if (!targetWeaver || targetWeaver.funnelStage !== "approved") throw new AppError(ERROR_CODES.VALIDATION_ERROR, "目标织女不存在或尚未通过准入转正");
    assertNotSelfOrder(pkg.buyerUserId, targetWeaver._id);
    const uniqueSkus = [...new Set(pkg.itemsSnapshot.map((i) => i.skuCode).filter(Boolean))];
    const styleMap = await getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus.map((s) => asSkuCode(s))), requiredEnrollmentSkus = uniqueSkus.filter((sku) => styleMap.get(sku)?.requiresEnrollment);
    let certifiedStyleCodes: Set<string> | undefined;
    if (requiredEnrollmentSkus.length > 0) {
      const enrollMap = await getManyByIds<StyleEnrollmentDoc>(db, COLLECTIONS.STYLE_ENROLLMENTS, requiredEnrollmentSkus.map((sku) => styleEnrollmentId(sku, targetWeaver._id)));
      certifiedStyleCodes = new Set(requiredEnrollmentSkus.filter((sku) => enrollMap.get(styleEnrollmentId(sku, targetWeaver._id))?.status === "certified"));
    }
    const detail = evaluateWeaverPackageEligibility(targetWeaver, pkg, { nowUtcMs: now, certifiedStyleCodes, requiredEnrollmentSkus });
    if (!detail.eligible) throw new AppError(ERROR_CODES.VALIDATION_ERROR, detail.reason ? INELIGIBLE_REASON_MESSAGES[detail.reason] : "目标织女当前不符合派单条件", { targetWeaverId: targetWeaver._id, reason: detail.reason });
  }
  const uniquePkgSkus = [...new Set(pkg.itemsSnapshot.map((i) => i.skuCode).filter(Boolean))];
  const orderSet = new Set<string>(pkg.orderIds), matchesReservation = (r: WeaverStockDoc["reservations"][number]) => orderSet.has(r.orderId) || r.packageId === pkg._id;
  const [matchingStockDocs, existingShip, approvedQcReviews, restockStyleMap, priorActiveOffers] = await Promise.all([
    db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { reservedQty: { $gt: 0 } }, (d) => d.reservations.some(matchesReservation)),
    pkg.assignedWeaverId ? db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)) : Promise.resolve(null),
    pkg.assignedWeaverId ? db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: pkg._id, scene: "shipment_qc", status: { $in: ["approved", "archived_skip"] } }, undefined, { limit: 1 }) : Promise.resolve([] as PhotoReviewDoc[]),
    uniquePkgSkus.length > 0 ? getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniquePkgSkus.map((s) => asSkuCode(s))) : Promise.resolve(new Map<string, StyleDoc>()),
    db.findWhere<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, { packageId: pkg._id }, (o) => o.status === "accepted" || o.status === "pending"),
  ]);
  const stockDocIdsToRelease = [...new Set([...(pkg.reservedStockDocId ? [pkg.reservedStockDocId] : []), ...matchingStockDocs.map((d) => d._id)])];
  const hasFinishedPhysicalItem = Boolean(pkg.assignedWeaverId && (pkg.isReadyStockReuse || pkg.bagQrCode || existingShip || approvedQcReviews.length > 0));
  let cancelledPickupTaskId: string | undefined, cancelledPickupOrderId: string | undefined;
  const txResult = await db.transaction(async (tx): Promise<{ package: OrderPackageDoc; offer?: DispatchOfferDoc }> => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg || freshPkg.status !== "manual_hold") throw new AppError(ERROR_CODES.CAS_CONFLICT, "订单包状态并发冲突");
    if (hasActiveAftersaleFreeze(freshPkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹处于售后/退款冻结中，禁止改派或重入派单池");
    for (const prevOff of priorActiveOffers) {
      const prevOffUpd = await revokeActiveDispatchOfferTx(tx, prevOff._id, "cancelled", now, { allowPending: true });
      if (!prevOffUpd.updated && (prevOffUpd.doc?.status === "accepted" || prevOffUpd.doc?.status === "pending")) throw new AppError(ERROR_CODES.CAS_CONFLICT, "历史派单邀约取消冲突");
    }
    const resetPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "waiting_dispatch", {
      ...(!targetWeaver ? { lastManualResetAttempt: freshPkg.attemptCount } : {}), assignedWeaverId: undefined, queueSeq: undefined, bagQrCode: undefined, isReadyStockReuse: false, reservedStockDocId: undefined, preHoldStatus: undefined, pendingRiskHoldReason: undefined, dispatchableAt: now,
    }, now, "订单包状态并发冲突");
    const cancelRes = await cancelPackageShipmentAndStickerTx(tx, pkg, now);
    cancelledPickupTaskId = cancelRes.cancelledTaskId; cancelledPickupOrderId = cancelRes.cancelledOrderId;
    const releaseRes = await releaseReservationsByDocIdsTx(tx, stockDocIdsToRelease, matchesReservation, now);
    if (hasFinishedPhysicalItem && releaseRes.releasedUnits === 0) {
      await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, restockStyleMap.get(it.skuCode)), now);
    }
    if (!targetWeaver) return { package: resetPkg };
    const nextAttempt = pkg.attemptCount + 1;
    const offerDoc: DispatchOfferDoc = { _id: dispatchOfferId(pkg._id, nextAttempt), packageId: pkg._id, attemptNo: nextAttempt, weaverId: targetWeaver._id, matchTier: "national", status: "pending", offeredAt: now, expireAt: now + HOUR_MS, yarnAvailabilityConfirmed: false, version: 1 };
    if (!(await tx.insert(COLLECTIONS.DISPATCH_OFFERS, offerDoc)).inserted) throw new AppError(ERROR_CODES.CAS_CONFLICT, "改派邀约编号冲突，请刷新重试");
    const resolvedReviewMode: OrderPackageDoc["reviewMode"] = targetWeaver.qcTier ?? (targetWeaver.creditScore >= 120 ? "skip" : "required");
    return {
      package: await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, resetPkg, "offered", { assignedWeaverId: targetWeaver._id, attemptCount: nextAttempt, lastManualResetAttempt: nextAttempt - 1, isReadyStockReuse: false, reviewMode: resolvedReviewMode }, now, "订单包改派邀约并发冲突"),
      offer: offerDoc,
    };
  });
  if (cancelledPickupTaskId && params.logisticsPort) {
    await params.logisticsPort.cancelPickup(cancelledPickupTaskId, "manual_hold_reassign", cancelledPickupOrderId).catch((cancelErr: unknown) => {
      console.warn("[cloud:catalogAdmin] reassignManualHoldPackage cancelPickup failed:", cancelledPickupTaskId, cancelErr instanceof Error ? cancelErr.message : String(cancelErr));
    });
  }
  return txResult;
}
export async function releaseManualHoldPackage(
  db: DbAdapter,
  params: { packageId: string; adminUserId?: string; reason?: string; nowUtcMs?: number },
): Promise<{ package: OrderPackageDoc }> {
  const now = params.nowUtcMs ?? Date.now();
  const cleanNote = (params.reason ?? "").trim() || `已由 ${params.adminUserId ?? "admin"} 人工核实放行`;
  const candidateReviewIds = (await db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, {
    targetId: params.packageId,
    scene: "shipment_qc",
    status: { $in: ["pending", "needs_admin", "approved", "archived_skip"] },
  })).map((r) => r._id);
  let compactWeaverId: string | undefined;
  const released = await db.transaction(async (tx) => {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(params.packageId));
    if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
    if (pkg.status !== "manual_hold") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `仅 manual_hold 状态包裹可执行原位放行（当前：${pkg.status}）`);
    if (hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹处于售后/退款冻结中，请先解除售后冻结后再放行");
    const [ship, liveReviews] = await Promise.all([
      tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)),
      candidateReviewIds.length > 0
        ? Promise.all(candidateReviewIds.map((id) => tx.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, id)))
        : Promise.resolve([] as Array<PhotoReviewDoc | null>),
    ]);
    const hasOpenQc = liveReviews.some((r) => r !== null && (r.status === "pending" || r.status === "needs_admin"));
    const hasApprovedQc = liveReviews.some((r) => r !== null && (r.status === "approved" || r.status === "archived_skip"));
    let targetStatus: OrderPackageDoc["status"];
    if (pkg.preHoldStatus && canTransition(ORDER_PACKAGE_STATUS_SPEC, "manual_hold", pkg.preHoldStatus)) {
      if (pkg.preHoldStatus === "ready_to_ship" && (!pkg.assignedWeaverId || !pkg.bagQrCode || ship?.status === "cancelled")) {
        targetStatus = pkg.assignedWeaverId ? "awaiting_seal" : "waiting_dispatch";
      } else if (pkg.preHoldStatus === "photo_review") {
        targetStatus = !pkg.assignedWeaverId ? "waiting_dispatch" : hasOpenQc ? "photo_review" : "making";
      } else if (pkg.preHoldStatus === "awaiting_seal" && !pkg.assignedWeaverId) {
        targetStatus = "waiting_dispatch";
      } else if (pkg.preHoldStatus === "making" && !pkg.assignedWeaverId) {
        targetStatus = "waiting_dispatch";
      } else if (pkg.preHoldStatus === "offered") {
        targetStatus = "waiting_dispatch";
      } else {
        targetStatus = pkg.preHoldStatus;
      }
    } else if (pkg.assignedWeaverId && pkg.bagQrCode && ship && ship.status !== "cancelled") {
      targetStatus = "ready_to_ship";
    } else if (pkg.assignedWeaverId && (hasApprovedQc || ship?.status === "cancelled")) {
      targetStatus = "awaiting_seal";
    } else if (pkg.assignedWeaverId && pkg.acceptedAt) {
      targetStatus = "making";
    } else {
      targetStatus = "waiting_dispatch";
    }
    if (targetStatus === "making" && pkg.assignedWeaverId) compactWeaverId = pkg.assignedWeaverId;
    return mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, targetStatus, {
      preHoldStatus: undefined,
      pendingRiskHoldReason: undefined,
      aftersaleNote: cleanNote,
      ...(targetStatus === "waiting_dispatch" ? { dispatchableAt: Math.min(pkg.dispatchableAt, now) } : {}),
    }, now, "包裹原位放行并发冲突，请刷新重试");
  });
  if (compactWeaverId) await compactWeaverQueue(db, compactWeaverId, now);
  return { package: released };
}
const findLock1InFlightDouyinPackages = (db: DbAdapter, userId: string): Promise<OrderPackageDoc[]> =>
  db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: userId, channel: "douyin_online", status: { $in: LOCK1_IN_FLIGHT_DOUYIN_STATUSES } });
async function assertLock1ZeroInFlightDouyin(db: DbAdapter, userId: string, actionLabel: string): Promise<void> {
  const inFlight = await findLock1InFlightDouyinPackages(db, userId);
  if (inFlight.length > 0) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `锁 1 拦截：该织女仍有 ${inFlight.length} 笔在途或挂起抖店包裹，严禁${actionLabel}`, { inFlightPackageIds: inFlight.map((p) => p._id) });
}
async function loadApprovedWeaver(db: DbAdapter, userId: string, errMsg: string): Promise<UserDoc> {
  const user = await db.get<UserDoc>(COLLECTIONS.USERS, asUserId(userId));
  if (!user || user.funnelStage !== "approved") throw new AppError(ERROR_CODES.VALIDATION_ERROR, errMsg);
  return user;
}
async function updateApprovedWeaver(db: DbAdapter, userId: string, guard: (u: UserDoc) => boolean, mutate: (u: UserDoc) => UserDoc, conflictMsg: string): Promise<UserDoc> {
  const upd = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, asUserId(userId), guard, mutate);
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg);
  return upd.doc;
}
async function assertDoudianLiveSlotReady(db: DbAdapter, user: UserDoc, shopId: string, primaryAddr: AddressDoc | null): Promise<void> {
  if (user.exitStatus === "exiting" || user.exitStatus === "exited") throw new AppError(ERROR_CODES.FORBIDDEN, "退出中或已退出的织女不可进入或同步抖店在用地址");
  if ((user.shippingMode ?? "auto_pickup") !== "auto_pickup") throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仅支持上门取件 (auto_pickup) 的织女可进入或同步抖店直发池");
  if (!primaryAddr) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "织女尚未登记默认家庭发件地址 (weaver_send)，不可激活抖店发件槽位");
  const occupied = await countOccupiedDoudianShopSlots(db, shopId, user._id);
  if (occupied >= MAX_DOUDIAN_SHOP_ACTIVE_SLOTS) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `抖店店铺 ${shopId} 活跃发件地址槽位已达上限 (${MAX_DOUDIAN_SHOP_ACTIVE_SLOTS})，请先冷淘汰或扩容新店`, { doudianShopId: shopId, occupiedSlots: occupied });
}
const buildDoudianAlias = (user: UserDoc, shopId: string, primaryAddr: AddressDoc | null, fallbackCarrierTag?: string): string =>
  formatDoudianAddressAlias({ shopId, weaverNo: user.weaverNo ?? user._id, realName: user.realName || primaryAddr?.contactName || user.nickname || "织女", fallbackCarrierTag });
export async function promoteWeaverPoolService(db: DbAdapter, params: { userId: string; pool: "live" | "mp"; doudianShopId?: string; markSynced?: boolean; now?: number }): Promise<UserDoc> {
  const now = params.now ?? Date.now(), userId = requireString(params.userId, "userId"), pool = requireEnum(params.pool, "pool", ["live", "mp"] as const);
  const user = await loadApprovedWeaver(db, userId, "织女尚未通过准入漏斗，不可切换排产池");
  if (user.exitStatus === "exiting" || user.exitStatus === "exited") throw new AppError(ERROR_CODES.FORBIDDEN, "退出中或已退出的织女不可切换排产池");
  if (pool === "live") {
    const primaryAddr = await resolveDefaultWeaverSendAddress(db, user), targetShop = normalizeDoudianShopId(params.doudianShopId ?? user.doudianShopId);
    await assertDoudianLiveSlotReady(db, user, targetShop, primaryAddr);
    const nextSyncState: DoudianAddrSyncState = params.markSynced || (user.pool === "live" && normalizeDoudianShopId(user.doudianShopId) === targetShop && user.doudianAddrSyncState === "synced") ? "synced" : "pending_sync";
    return updateApprovedWeaver(db, userId, (u) => u.funnelStage === "approved" && u.exitStatus !== "exiting" && u.exitStatus !== "exited", (u) => ({ ...u, pool: "live", doudianShopId: targetShop, doudianAddrSyncState: nextSyncState, doudianAddressAlias: buildDoudianAlias(user, targetShop, primaryAddr, user.fallbackCarrierTag), updatedAt: now }), "切换抖店 live 池状态并发冲突，请重试");
  }
  if (user.pool === "live") await assertLock1ZeroInFlightDouyin(db, userId, "移出抖店 live 池");
  return updateApprovedWeaver(db, userId, (u) => u.funnelStage === "approved", (u) => ({
    ...u, pool: "mp", ...(u.doudianAddrSyncState && u.doudianAddrSyncState !== "cold_evicted" && u.doudianAddrSyncState !== "retired" ? { doudianAddrSyncState: "cold_evicted" as const } : {}), updatedAt: now,
  }), "切换小程序 mp 池状态并发冲突，请重试");
}
export async function syncWeaverDoudianAddressService(db: DbAdapter, params: { userId: string; state: DoudianAddrSyncState; doudianShopId?: string; fallbackCarrierTag?: string; markAddressDeleted?: boolean; now?: number }): Promise<UserDoc> {
  const now = params.now ?? Date.now(), userId = requireString(params.userId, "userId"), state = requireEnum(params.state, "state", ["pending_sync", "synced", "dirty_addr_changed", "cold_evicted", "retired"] as const);
  if (state === "cold_evicted" || state === "retired") await assertLock1ZeroInFlightDouyin(db, userId, "删除抖店地址或冷降级");
  const existingUser = await loadApprovedWeaver(db, userId, "织女尚未通过准入漏斗，无法同步抖店地址态");
  const primaryAddr = await resolveDefaultWeaverSendAddress(db, existingUser), resolvedShop = normalizeDoudianShopId(params.doudianShopId ?? existingUser.doudianShopId);
  if (state === "synced") await assertDoudianLiveSlotReady(db, existingUser, resolvedShop, primaryAddr);
  const resolvedFallbackTag = params.fallbackCarrierTag !== undefined ? params.fallbackCarrierTag.trim() || undefined : existingUser.fallbackCarrierTag;
  const deletedAtPatch = (state === "cold_evicted" || state === "retired") && params.markAddressDeleted
    ? { doudianAddressDeletedAt: now }
    : state === "synced"
      ? { doudianAddressDeletedAt: undefined }
      : {};
  return updateApprovedWeaver(db, userId, (u) => u.funnelStage === "approved", (u) => ({
    ...u, pool: state === "synced" ? "live" : u.pool, doudianShopId: resolvedShop, doudianAddrSyncState: state, doudianAddressAlias: buildDoudianAlias(existingUser, resolvedShop, primaryAddr, resolvedFallbackTag), fallbackCarrierTag: resolvedFallbackTag, ...deletedAtPatch, updatedAt: now,
  }), "抖店地址态更新冲突，请重试");
}
export async function checkWeaverAddressDeletePreflight(db: DbAdapter, params: { userId: string; doudianShopId?: string; allowDirtyAddressReplace?: boolean }) {
  const userId = asUserId(requireString(params.userId, "userId"));
  const [user, inFlight, cancelledPkgs] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, userId),
    findLock1InFlightDouyinPackages(db, userId),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: userId, channel: "douyin_online", status: { $in: PACKAGE_STATUS_GROUPS.CANCELLED } }),
  ]);
  const inFlightByStatus: Record<string, number> = {}, shopSet = new Set<string>();
  for (const p of inFlight) { inFlightByStatus[p.status] = (inFlightByStatus[p.status] ?? 0) + 1; shopSet.add(normalizeDoudianShopId(p.doudianShopId)); }
  let blockingPackages = inFlight;
  if (params.allowDirtyAddressReplace && user?.doudianAddrSyncState === "dirty_addr_changed" && inFlight.length > 0) {
    const shipMap = await getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, inFlight.map((p) => shipmentId(p._id)));
    blockingPackages = inFlight.filter((p) => {
      const sh = shipMap.get(shipmentId(p._id));
      return sh?.status === "pickup_scheduled";
    });
  }
  if (cancelledPkgs.length > 0) {
    const cancShipMap = await getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, cancelledPkgs.map((p) => shipmentId(p._id)));
    for (const cp of cancelledPkgs) {
      if (cancShipMap.get(shipmentId(cp._id))?.status === "pickup_scheduled") {
        blockingPackages = [...blockingPackages, cp];
        inFlightByStatus[cp.status] = (inFlightByStatus[cp.status] ?? 0) + 1;
        shopSet.add(normalizeDoudianShopId(cp.doudianShopId));
      }
    }
  }
  return {
    userId, userExists: Boolean(user), canDelete: Boolean(user) && blockingPackages.length === 0,
    ...(user?.doudianAddrSyncState ? { doudianAddrSyncState: user.doudianAddrSyncState } : {}),
    inFlightPackageIds: blockingPackages.map((p) => p._id), inFlightByStatus, blockingShopIds: [...shopSet],
  };
}
export interface CatalogStudioAssets { patterns: PatternDoc[]; patternModules: PatternModuleDoc[]; styles: StyleDoc[]; products: ProductDoc[]; yarns: YarnCatalogDoc[]; goldenTemplate: typeof DEFAULT_DOUDIAN_GOLDEN_TEMPLATE }
export async function listCatalogStudioAssets(db: DbAdapter): Promise<CatalogStudioAssets> {
  const [patterns, patternModules, styles, products, yarns] = await Promise.all([
    db.findWhere<PatternDoc>(COLLECTIONS.PATTERNS, { status: "approved" }), db.findWhere<PatternModuleDoc>(COLLECTIONS.PATTERN_MODULES, { status: "approved" }),
    db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: { $in: ["active", "draft"] } }), db.findWhere<ProductDoc>(COLLECTIONS.PRODUCTS, { isOnSale: { $in: [true, false] } }),
    db.findWhere<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, { status: { $in: ["active", "out_of_stock"] } }),
  ]);
  return { patterns, patternModules, styles, products, yarns, goldenTemplate: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE };
}
export interface PublishUnifiedCatalogItemInput {
  skuCode: string; name?: string; title: string; patternId: string; standardMin?: number; yarnBom?: YarnBomEntry[];
  wasteRateBp?: number; extraAccessoryCostFen?: number | Fen; craftFeeFen: number | Fen; yarnPoolAccrualFen: number | Fen;
  weaverShipShareFen?: number | Fen; platformOverheadFen?: number | Fen; priceFen: number | Fen; buyerShipFeeFen?: number | Fen;
  saleType?: "made_to_order" | "ready_stock"; shipMode?: DoudianShipMode; enableCustomEmbroiderySku?: boolean; customEmbroideryExtraFen?: number | Fen;
  coverFileIds?: string[]; detailFileIds?: string[]; mainImagePaths?: string[]; detailImagePaths?: string[];
  etaText?: string; sortOrder?: number; isOnSale?: boolean; productId?: string; templateProductId?: string; leafCategoryId?: string;
  publishAction?: DoudianPublishAction; riskClass?: "core" | "trial"; requiresEnrollment?: boolean; doudianProductId?: string;
  autoSyncDoudianStock?: boolean; isZeroProfitSku?: boolean; customCraftBonusFen?: number | Fen;
  isCreatorCollab?: boolean; creatorName?: string; royaltyFen?: number | Fen; trafficCommissionBp?: number;
}
export interface PublishUnifiedCatalogItemResult { style: StyleDoc; customStyle?: StyleDoc; product: ProductDoc; patternId: string; doudianDraftSpec: DoudianListingDraftSpec; warnings: string[] }
const deterministicProductId = (skuCode: string, saleType: "made_to_order" | "ready_stock"): string =>
  `prod_${skuCode.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "sku"}_${saleType === "ready_stock" ? "ready" : "mto"}`;
export async function publishUnifiedCatalogItem(db: DbAdapter, input: PublishUnifiedCatalogItemInput, nowUtcMs: number = Date.now()): Promise<PublishUnifiedCatalogItemResult> {
  requirePlainObject(input, "input");
  const skuCode = asSkuCode(requireString(input.skuCode, "skuCode", 40)), title = requireString(input.title, "title", 120);
  const name = optionalString(input.name, "name", 80) ?? title.slice(0, 40), patternId = asPatternId(requireString(input.patternId, "patternId", 80));
  const saleType = requireEnum(input.saleType ?? "made_to_order", "saleType", ["made_to_order", "ready_stock"] as const);
  const riskClass = requireEnum(input.riskClass ?? "core", "riskClass", ["core", "trial"] as const);
  const publishAction = requireEnum(input.publishAction ?? "save_draft", "publishAction", ["save_draft", "pause_before_publish", "submit_publish"] as const);
  const wasteRateBp = requireBoundedInt(input.wasteRateBp ?? 1000, "wasteRateBp", 0, 10000);
  const extraAccessoryCostFen = optionalNonNegFen(input.extraAccessoryCostFen, "extraAccessoryCostFen"), craftFeeFen = requireFen(input.craftFeeFen, "craftFeeFen", "positive");
  const yarnPoolAccrualFen = requireFen(input.yarnPoolAccrualFen, "yarnPoolAccrualFen", "non_negative");
  const weaverShipShareFen = input.weaverShipShareFen !== undefined ? optionalNonNegFen(input.weaverShipShareFen, "weaverShipShareFen") : asNonNegativeFen(300);
  const platformOverheadFen = optionalNonNegFen(input.platformOverheadFen, "platformOverheadFen"), priceFen = requireFen(input.priceFen, "priceFen", "positive");
  const buyerShipFeeFen = optionalNonNegFen(input.buyerShipFeeFen, "buyerShipFeeFen"), customExtraFen = optionalNonNegFen(input.customEmbroideryExtraFen, "customEmbroideryExtraFen");
  const enableCustom = Boolean(input.enableCustomEmbroiderySku), isOnSale = input.isOnSale ?? true;
  const coverFileIds = optionalStringArray(input.coverFileIds, "coverFileIds", 20, 300), detailFileIds = optionalStringArray(input.detailFileIds, "detailFileIds", 30, 300);
  const mainImagePaths = optionalStringArray(input.mainImagePaths, "mainImagePaths", 20, 500), detailImagePaths = optionalStringArray(input.detailImagePaths, "detailImagePaths", 30, 500);
  const templateProductId = optionalString(input.templateProductId, "templateProductId", 64) ?? DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId;
  const leafCategoryId = optionalString(input.leafCategoryId, "leafCategoryId", 64) ?? DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId;
  const shipMode: DoudianShipMode = input.shipMode ?? (saleType === "ready_stock" ? { kind: "spot", hours: 48 } : { kind: "presale", days: 5 });
  const custSkuCode = asSkuCode(`${skuCode}-CUST`);
  const [sourcePattern, existingStyle, existingCustStyle] = await Promise.all([db.get<PatternDoc>(COLLECTIONS.PATTERNS, patternId), db.get<StyleDoc>(COLLECTIONS.STYLES, skuCode), db.get<StyleDoc>(COLLECTIONS.STYLES, custSkuCode)]);
  if (!sourcePattern) throw new AppError(ERROR_CODES.NOT_FOUND, `关联图解不存在：${patternId}`);
  if (sourcePattern.status !== "approved") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `关联图解尚未审核通过，禁止建品：${patternId}`);
  let derivedStandardMin = input.standardMin !== undefined ? requirePositiveInt(input.standardMin, "standardMin") : existingStyle?.standardMin;
  let derivedYarnBom = input.yarnBom !== undefined ? sanitizeYarnBom(input.yarnBom, false) : existingStyle?.yarnBom;
  if ((!derivedStandardMin || !derivedYarnBom?.length) && sourcePattern.sourceModuleIds?.length) {
    const modMap = await getManyByIds<PatternModuleDoc>(db, COLLECTIONS.PATTERN_MODULES, sourcePattern.sourceModuleIds.map((mid) => asPatternModuleId(mid)));
    const selections = sourcePattern.sourceModuleIds.map((mid) => modMap.get(mid)).filter((m): m is PatternModuleDoc => Boolean(m)).map((module) => ({ module }));
    if (selections.length > 0) {
      const composed = composeModularPatternAndBom(selections, buildYarnPriceMap(await getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, selections.flatMap((s) => s.module.yarnBom.map((b) => asYarnCode(b.yarnCode))))), wasteRateBp);
      derivedStandardMin ??= composed.standardMin;
      if (!derivedYarnBom?.length) derivedYarnBom = composed.mergedYarnBom;
    }
  }
  if (!derivedStandardMin) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "缺少款式标准工时 standardMin（分钟）");
  if (!derivedYarnBom?.length) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "款级线材克重 BOM 不能为空");
  const yarnCodes = derivedYarnBom.map((b) => asYarnCode(b.yarnCode));
  const materialCostFen = computeStyleMaterialCostFen(derivedYarnBom, buildYarnPriceMap(await getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, yarnCodes), { requiredCodes: yarnCodes, requireActive: true }), wasteRateBp, extraAccessoryCostFen);
  const skus: DoudianListingDraftSpec["skus"] = enableCustom
    ? [{ specLabel: "常规款（7天无理由）", skuCode, priceFen: Number(priceFen), initialSafeStock: 0 }, { specLabel: "纯毛线直绣定制（不可退）", skuCode: custSkuCode, priceFen: Number(addFen(priceFen, customExtraFen)), initialSafeStock: 0 }]
    : [{ skuCode, priceFen: Number(priceFen), initialSafeStock: 0 }];
  const doudianDraftSpec: DoudianListingDraftSpec = { skuCode, templateProductId, leafCategoryId, title, mainImagePaths, detailImagePaths, shipMode, skus, publishAction };
  const validation = validateDoudianListingDraft(doudianDraftSpec, { craftFeeFen: Number(craftFeeFen), materialCostFen: Number(materialCostFen), yarnPoolAccrualFen: Number(yarnPoolAccrualFen), weaverShipShareFen: Number(weaverShipShareFen), platformOverheadFen: Number(platformOverheadFen) });
  if (!validation.valid) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `建品前置硬校验未通过：${validation.errors.join("；")}`, { errors: validation.errors, byteLen: validation.byteLen, forbiddenWords: validation.forbiddenWords });
  if (weaverShipShareFen > craftFeeFen) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "织女分摊邮费不得超过单件纯工价");
  const productId = asProductId(optionalString(input.productId, "productId", 80) ?? deterministicProductId(skuCode, saleType));
  const resolvedPatternId = sourcePattern.skuCode === skuCode ? sourcePattern._id : asPatternId(`pat_${skuCode.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_v${sourcePattern.version}`);
  const customCraftBonusFen = input.customCraftBonusFen !== undefined ? asNonNegativeFen(input.customCraftBonusFen) : (existingStyle?.customCraftBonusFen ?? ZERO_FEN);
  const resolvedCreatorId = input.isCreatorCollab === false ? undefined : (optionalString(input.creatorName, "creatorName", 64) ?? existingStyle?.creatorUserId);
  const resolvedDoudianPid = optionalString(input.doudianProductId, "doudianProductId", 64) ?? existingStyle?.doudianProductId;
  const resolvedAutoSync = input.autoSyncDoudianStock !== undefined ? Boolean(input.autoSyncDoudianStock) : (existingStyle?.autoSyncDoudianStock ?? true);
  const resolvedZeroProfit = input.isZeroProfitSku !== undefined ? Boolean(input.isZeroProfitSku) : existingStyle?.isZeroProfitSku;
  const { style, customStyle, product } = await db.transaction(async (tx) => {
    if (resolvedPatternId !== sourcePattern._id) await tx.put(COLLECTIONS.PATTERNS, { ...sourcePattern, _id: resolvedPatternId, skuCode, updatedAt: nowUtcMs });
    const styleDoc: StyleDoc = {
      _id: skuCode, name, riskClass, standardMin: derivedStandardMin, patternId: resolvedPatternId, yarnBom: derivedYarnBom, wasteRateBp, extraAccessoryCostFen, materialCostFen, yarnPoolAccrualFen, craftFeeFen, weaverShipShareFen,
      ownerType: input.isCreatorCollab !== undefined ? (input.isCreatorCollab ? "creator" : "platform") : (existingStyle?.ownerType ?? "platform"),
      ...(resolvedCreatorId ? { creatorUserId: resolvedCreatorId } : {}), ...(existingStyle?.tutorialVideoUrl ? { tutorialVideoUrl: existingStyle.tutorialVideoUrl } : {}),
      qcOwner: existingStyle?.qcOwner ?? "reviewer_or_admin", royaltyFen: input.royaltyFen !== undefined ? asNonNegativeFen(input.royaltyFen) : (input.isCreatorCollab === false ? ZERO_FEN : (existingStyle?.royaltyFen ?? ZERO_FEN)),
      creatorQcFeeFen: existingStyle?.creatorQcFeeFen ?? ZERO_FEN,
      trafficCommissionBp: input.trafficCommissionBp !== undefined ? Math.max(0, Math.min(5000, Math.round(Number(input.trafficCommissionBp) || 0))) : (input.isCreatorCollab === false ? 0 : (existingStyle?.trafficCommissionBp ?? 0)),
      ...(resolvedZeroProfit !== undefined ? { isZeroProfitSku: resolvedZeroProfit } : {}),
      ...(input.customCraftBonusFen !== undefined || existingStyle?.customCraftBonusFen !== undefined ? { customCraftBonusFen } : {}),
      requiresEnrollment: input.requiresEnrollment ?? existingStyle?.requiresEnrollment ?? false,
      ...(existingStyle?.enrollmentQuota !== undefined ? { enrollmentQuota: existingStyle.enrollmentQuota } : {}),
      ...(existingStyle?.enrollmentMinOrderCount !== undefined ? { enrollmentMinOrderCount: existingStyle.enrollmentMinOrderCount } : {}),
      ...(existingStyle?.licenseDocId ? { licenseDocId: existingStyle.licenseDocId } : {}),
      ...(resolvedDoudianPid ? { doudianProductId: resolvedDoudianPid } : {}), ...(resolvedAutoSync !== undefined ? { autoSyncDoudianStock: resolvedAutoSync } : {}), status: "active",
    };
    await tx.put(COLLECTIONS.STYLES, styleDoc);
    let custStyleDoc: StyleDoc | undefined;
    if (enableCustom) {
      const nextCustStyle: StyleDoc = { ...styleDoc, _id: custSkuCode, name: `${name}（纯毛线直绣定制）`, craftFeeFen: addFen(craftFeeFen, customCraftBonusFen), customCraftBonusFen };
      custStyleDoc = nextCustStyle;
      await tx.put(COLLECTIONS.STYLES, nextCustStyle);
    } else if (existingCustStyle && existingCustStyle.status !== "archived") await tx.put(COLLECTIONS.STYLES, { ...existingCustStyle, status: "archived" });
    const productDoc = buildProductDoc({
      _id: productId, skuCode, saleType, title, coverFileIds, detailFileIds, priceFen, buyerShipFeeFen,
      etaText: optionalString(input.etaText, "etaText", 80) ?? (shipMode.kind === "spot" ? `现货 ${shipMode.hours} 小时内发出` : `下单后 ${shipMode.days} 天内发出`),
      sortOrder: input.sortOrder, isOnSale, updatedAt: nowUtcMs,
    });
    await tx.put(COLLECTIONS.PRODUCTS, productDoc);
    return { style: styleDoc, customStyle: custStyleDoc, product: productDoc };
  });
  return { style, ...(customStyle ? { customStyle } : {}), product, patternId: resolvedPatternId, doudianDraftSpec, warnings: validation.warnings };
}
export interface UpsertWeaverProfileInput {
  userId?: string; phone: string; realName: string; nickname?: string; weaverNo: string; regionCode?: RegionCode; pool?: "live" | "mp";
  doudianShopId?: string; doudianAddrSyncState?: DoudianAddrSyncState; shippingMode?: "auto_pickup" | "self_dropoff"; acceptingOrders?: boolean;
  dailyCapacityMin?: number; creditScore?: number; bankName?: string; bankCardNo?: string; tags?: string[];
  sendAddress: { contactName?: string; contactPhone?: string; province: string; city: string; district?: string; detail: string }; stockBySku?: Record<string, number>;
}
export async function upsertWeaverProfileService(
  db: DbAdapter, input: UpsertWeaverProfileInput, opts: { bankCryptoSecret?: string; now?: number } = {},
): Promise<{ user: UserDoc; address: AddressDoc; stockCount: number }> {
  const rawUserId = optionalString(input.userId, "userId", 80);
  const now = opts.now ?? Date.now(), userId = rawUserId ? asUserId(rawUserId) : newUserId();
  const phone = normalizeChinaMobilePhone(requireString(input.phone, "phone", 32)), realName = requireString(input.realName, "realName", 40);
  const nickname = optionalString(input.nickname, "nickname", 60) ?? realName, weaverNo = requireString(input.weaverNo, "weaverNo", 32).toUpperCase();
  if (!isValidWeaverShortCode(weaverNo)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `织女短码格式非法（须为 7 位省码+2位年份+3位避4序号，如 ZJ26101）：${weaverNo}`);
  }
  const regionCode = requireEnum(optionalString(input.regionCode, "regionCode", 32) ?? "jzh", "regionCode", VALID_REGION_CODES);
  const pool = requireEnum(input.pool ?? "live", "pool", ["live", "mp"] as const), shippingMode = requireEnum(input.shippingMode ?? "auto_pickup", "shippingMode", ["auto_pickup", "self_dropoff"] as const);
  if (pool === "live" && shippingMode !== "auto_pickup") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "抖店 live 池仅允许上门取件（auto_pickup）模式的织女");
  }
  const doudianShopId = pool === "live" ? normalizeDoudianShopId(input.doudianShopId) : undefined;
  const doudianAddrSyncState: DoudianAddrSyncState | undefined = pool === "live" ? requireEnum(input.doudianAddrSyncState ?? "pending_sync", "doudianAddrSyncState", ["pending_sync", "synced", "dirty_addr_changed", "cold_evicted", "retired"] as const) : undefined;
  const acceptingOrders = input.acceptingOrders ?? true, dailyCapacityMin = optionalBoundedInt(input.dailyCapacityMin, "dailyCapacityMin", 60, 960) ?? 360;
  const creditScore = optionalBoundedInt(input.creditScore, "creditScore", 0, 130) ?? 110, tags = optionalStringArray(input.tags, "tags", 20);
  const addrIn = requirePlainObject(input.sendAddress, "sendAddress"), province = requireString(addrIn.province, "sendAddress.province", 32);
  const city = requireString(addrIn.city, "sendAddress.city", 32), district = optionalString(addrIn.district, "sendAddress.district", 32) ?? "";
  const detail = requireString(addrIn.detail, "sendAddress.detail", 160), contactName = optionalString(addrIn.contactName, "sendAddress.contactName", 40) ?? realName;
  const rawContactPhone = optionalString(addrIn.contactPhone, "sendAddress.contactPhone", 32), contactPhone = rawContactPhone ? normalizeChinaMobilePhone(rawContactPhone) : phone;
  const [existing, phoneHits, noHits] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, userId), db.findWhere<UserDoc>(COLLECTIONS.USERS, { phone }, undefined, { limit: 2 }), db.findWhere<UserDoc>(COLLECTIONS.USERS, { weaverNo }, undefined, { limit: 2 }),
  ]);
  if (phoneHits.some((u) => u._id !== userId)) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `手机号 ${phone} 已被其他账号占用`);
  if (noHits.some((u) => u._id !== userId)) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `织女编号 ${weaverNo} 已被其他账号占用`);
  const addrId = asAddressId(existing?.defaultSendAddrId ?? `addr_${userId}`);
  if (existing?.pool === "live") {
    const existingAddr = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, addrId);
    const addrMutated = Boolean(existingAddr && (existingAddr.contactName !== contactName || existingAddr.contactPhone !== contactPhone || existingAddr.province !== province || existingAddr.city !== city || existingAddr.district !== district || existingAddr.detail !== detail));
    if (pool !== "live" || normalizeDoudianShopId(existing.doudianShopId) !== doudianShopId || doudianAddrSyncState === "cold_evicted" || doudianAddrSyncState === "retired" || (existing.doudianAddrSyncState === "synced" && (addrMutated || existing.realName !== realName || existing.weaverNo !== weaverNo))) {
      await assertLock1ZeroInFlightDouyin(db, userId, "修改抖店排产池、店铺、同步态或已同步发件地址");
    }
  }
  const addressDoc: AddressDoc = { _id: addrId, ownerUserId: userId, type: "weaver_send", contactName, contactPhone, province, city, district, detail, isDefault: true, createdAt: now, updatedAt: now };
  if (pool === "live" && doudianShopId) {
    const occupied = await countOccupiedDoudianShopSlots(db, doudianShopId, userId);
    if (occupied >= MAX_DOUDIAN_SHOP_ACTIVE_SLOTS) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `抖店 ${doudianShopId} 活跃地址槽位已满（${occupied}/${MAX_DOUDIAN_SHOP_ACTIVE_SLOTS}）`);
  }
  let bankCardEncrypted = existing?.bankCardEncrypted, bankCardLast4 = existing?.bankCardLast4;
  const bankName = optionalString(input.bankName, "bankName", 64) ?? existing?.bankName, plainCard = optionalString(input.bankCardNo, "bankCardNo", 32);
  if (plainCard) {
    const secret = (opts.bankCryptoSecret ?? "").trim();
    if (!secret) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "未配置银行卡加密密钥，无法保存卡号");
    ({ encrypted: bankCardEncrypted, last4: bankCardLast4 } = encryptBankCard(plainCard, secret));
  }
  const doudianAddressAlias = pool === "live" && doudianShopId ? formatDoudianAddressAlias({ shopId: doudianShopId, weaverNo, realName, fallbackCarrierTag: existing?.fallbackCarrierTag }) : existing?.doudianAddressAlias;
  const userDoc: UserDoc = {
    ...(existing ?? {}), _id: userId, phone, nickname, realName, roles: [...new Set([...(existing?.roles ?? []), "weaver" as const])], verifyLevel: bankCardEncrypted ? "payee" : (existing?.verifyLevel ?? "phone"),
    ...(bankName ? { bankName } : {}), ...(bankCardLast4 ? { bankCardLast4 } : {}), ...(bankCardEncrypted ? { bankCardEncrypted } : {}),
    pool, weaverNo, funnelStage: "approved", regionCode, cityQuotaKey: `${province}-${city}`, acceptingOrders, dailyCapacityMin, creditScore, shippingMode,
    ...(doudianShopId ? { doudianShopId } : {}), ...(doudianAddrSyncState ? { doudianAddrSyncState } : {}), ...(doudianAddressAlias ? { doudianAddressAlias } : {}),
    defaultSendAddrId: addrId, tags: tags.length > 0 ? tags : (existing?.tags ?? []), acceptsTrial: existing?.acceptsTrial ?? false, restDays: existing?.restDays ?? [],
    stockQuota: existing?.stockQuota ?? {}, speedFactor: existing?.speedFactor ?? 1.0, consecutiveTimeouts: existing?.consecutiveTimeouts ?? 0, createdAt: existing?.createdAt ?? now, updatedAt: now,
  };
  const { finalUserDoc, stockCount } = await db.transaction(async (tx) => {
    const resKey = `weaverNo_${weaverNo}`;
    const existingRes = await tx.get<SystemConfigDoc>(COLLECTIONS.CONFIG, resKey);
    if (existingRes) {
      const owner = readConfigValue<string | undefined>(existingRes, "ownerUserId", undefined);
      if (owner && owner !== userId) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `织女编号 ${weaverNo} 已被占用`);
    } else if (!(await tx.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: resKey, ownerUserId: userId, weaverNo, value: { ownerUserId: userId, weaverNo }, updatedAt: now })).inserted) {
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `织女编号 ${weaverNo} 已被占用`);
    }
    await tx.put(COLLECTIONS.ADDRESSES, addressDoc);
    const userUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, userId, () => true, (cur) => ({
      ...cur, ...userDoc, ...(cur.buyerOpenid ? { buyerOpenid: cur.buyerOpenid } : {}), ...(cur.weaverOpenid ? { weaverOpenid: cur.weaverOpenid } : {}), ...(cur.unionid ? { unionid: cur.unionid } : {}),
      completedOrderCount: cur.completedOrderCount ?? userDoc.completedOrderCount ?? 0, consecutiveTimeouts: cur.consecutiveTimeouts ?? userDoc.consecutiveTimeouts ?? 0,
      speedFactor: cur.speedFactor ?? userDoc.speedFactor ?? 1.0, createdAt: cur.createdAt ?? userDoc.createdAt, updatedAt: now,
    }));
    const savedUserDoc = userUpd.updated && userUpd.doc ? userUpd.doc : userDoc;
    if (!userUpd.updated) await tx.put(COLLECTIONS.USERS, userDoc);
    let txStockCount = 0;
    if (input.stockBySku && typeof input.stockBySku === "object" && !Array.isArray(input.stockBySku)) {
      const mkPremade = (n: number) => Array.from({ length: n }, (_, i) => ({ sourceType: "premade_quota" as const, createdAt: now - (i + 1) * DAY_MS }));
      for (const [rawSku, rawQty] of Object.entries(input.stockBySku)) {
        const skuCode = rawSku.trim(), qty = Number(rawQty);
        if (!skuCode || !Number.isInteger(qty) || qty < 0 || qty > 500) continue;
        const sid = weaverStockId(userId, skuCode);
        const stkUpd = await tx.atomicUpdate<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, sid, () => true, (cur) => {
          const rCnt = Math.max(0, cur.reservedQty), keptRes = cur.items.slice(0, rCnt);
          while (keptRes.length < rCnt) keptRes.push({ sourceType: "premade_quota" as const, createdAt: now });
          const keptAvail = cur.items.slice(rCnt, rCnt + qty), merged = [...keptRes, ...keptAvail, ...mkPremade(Math.max(0, qty - keptAvail.length))];
          return { ...cur, availableQty: qty, items: merged, oldestCreatedAt: merged.length > 0 ? merged.reduce((m, it) => (it.createdAt < m ? it.createdAt : m), merged[0]!.createdAt) : now, version: cur.version + 1, updatedAt: now };
        });
        if (!stkUpd.updated) {
          const items = mkPremade(qty);
          await tx.put<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { _id: sid, weaverId: userId, skuCode, availableQty: qty, reservedQty: 0, reservations: [], items, oldestCreatedAt: items.length > 0 ? items[items.length - 1]!.createdAt : now, version: 1, updatedAt: now });
        }
        txStockCount += qty;
      }
    }
    return { finalUserDoc: savedUserDoc, stockCount: txStockCount };
  });
  return { user: finalUserDoc, address: addressDoc, stockCount };
}
export async function holdPackageByAdmin(
  db: DbAdapter,
  params: { packageId: string; reason?: string; operatorId?: string; nowUtcMs?: number },
): Promise<{ package: OrderPackageDoc }> {
  const now = params.nowUtcMs ?? Date.now();
  const cleanReason = (params.reason ?? "").trim() || `运营（${params.operatorId ?? "admin"}）手动暂挂防自动发件`;
  const openRevIds = (await db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, {
    targetId: params.packageId, scene: "shipment_qc", status: { $in: ["pending", "needs_admin"] },
  })).map((r) => r._id);
  let prevWeaverId: string | undefined;
  const heldPkg = await db.transaction(async (tx) => {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(params.packageId));
    if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `包裹不存在：${params.packageId}`);
    if (pkg.status === "manual_hold") return pkg;
    if (!canTransition(ORDER_PACKAGE_STATUS_SPEC, pkg.status, "manual_hold")) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 (${pkg.status}) 不支持转入人工暂挂（manual_hold）`);
    }
    const ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
    if (ship && (ship.status === "pickup_scheduled" || ship.status === "in_transit" || ship.status === "signed")) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹已进入运单状态 (${ship.status})，无法直接暂挂，请先取消寄件或走售后拦截`);
    }
    prevWeaverId = pkg.status === "offered" ? undefined : pkg.assignedWeaverId;
    const extraPatch = pkg.status === "offered"
      ? { preHoldStatus: pkg.status, assignedWeaverId: undefined, isReadyStockReuse: false, reservedStockDocId: undefined, queueSeq: undefined, aftersaleNote: cleanReason }
      : { preHoldStatus: pkg.status, queueSeq: undefined, aftersaleNote: cleanReason };
    const nextPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold", extraPatch, now, "包裹状态并发变更，请刷新后重试");
    if (pkg.status === "offered") {
      if (pkg.attemptCount > 0) await cancelPendingDispatchOfferTx(tx, pkg._id, now, pkg.attemptCount);
      if (pkg.reservedStockDocId || pkg.isReadyStockReuse) {
        const stockDocIds = new Set<string>();
        if (pkg.reservedStockDocId) stockDocIds.add(pkg.reservedStockDocId);
        if (pkg.isReadyStockReuse && pkg.assignedWeaverId) {
          for (const item of pkg.itemsSnapshot) stockDocIds.add(weaverStockId(pkg.assignedWeaverId, item.skuCode));
        }
        if (stockDocIds.size > 0) {
          const orderSet = new Set<string>(pkg.orderIds);
          await releaseReservationsByDocIdsTx(tx, [...stockDocIds], (r) => orderSet.has(r.orderId) || r.packageId === pkg._id || r.orderId === pkg._id, now);
        }
      }
    } else if (pkg.status === "photo_review" && openRevIds.length > 0) {
      await closeOpenQcReviewsTx(tx, openRevIds, { decidedBy: params.operatorId ?? "admin", rejectReason: cleanReason, nowUtcMs: now });
    }
    return nextPkg;
  });
  if (prevWeaverId) await compactWeaverQueue(db, prevWeaverId, now);
  return { package: heldPkg };
}