import {
  AppError,
  BAG_STICKER_STATUS_SPEC,
  COLLECTIONS,
  ERROR_CODES,
  HOUR_MS,
  ORDER_PACKAGE_STATUS_SPEC,
  ZERO_FEN,
  asNonNegativeFen,
  asPositiveFen,
  composeModularPatternAndBom,
  computeStyleMaterialCostFen,
  type BagStickerDoc,
  type DispatchOfferDoc,
  type Fen,
  type OrderPackageDoc,
  type PatternDoc,
  type PatternModuleDoc,
  type PatternStep,
  type ProductDoc,
  type StyleDoc,
  type SystemConfigDoc,
  type UserDoc,
  type YarnBomEntry,
  type YarnCatalogDoc,
  type YarnPriceSpec,
} from "@wxtz/shared";
import { assertNotSelfOrder } from "../kit/auth.ts";
import { getManyByIds, type DbAdapter } from "../kit/db.ts";
import { bagStickerId, dispatchOfferId, newPatternId, newProductId } from "../kit/ids.ts";
import { releaseStockReservationForOrderOrPackage } from "../kit/stockLock.ts";
import { transitionStatus } from "../kit/transition.ts";

const VALID_YARN_TYPES: ReadonlySet<YarnCatalogDoc["itemType"]> = new Set(["yarn", "accessory_kit", "material_pack"]);
const VALID_YARN_STATUSES: ReadonlySet<YarnCatalogDoc["status"]> = new Set(["active", "out_of_stock", "archived"]);
const VALID_MODULE_CATEGORIES: ReadonlySet<PatternModuleDoc["category"]> = new Set([
  "body",
  "head",
  "outfit",
  "accessory",
  "joint",
]);
const VALID_MODULE_STATUSES: ReadonlySet<PatternModuleDoc["status"]> = new Set(["draft", "approved", "archived"]);
const VALID_PATTERN_STATUSES: ReadonlySet<PatternDoc["status"]> = new Set(["draft", "approved"]);
const VALID_STYLE_STATUSES: ReadonlySet<StyleDoc["status"]> = new Set(["draft", "active", "archived"]);
const VALID_RISK_CLASSES: ReadonlySet<StyleDoc["riskClass"]> = new Set(["core", "trial"]);
const VALID_OWNER_TYPES: ReadonlySet<StyleDoc["ownerType"]> = new Set(["platform", "creator"]);
const VALID_QC_OWNERS: ReadonlySet<StyleDoc["qcOwner"]> = new Set(["reviewer_or_admin", "creator_led"]);
const MAX_STICKER_BATCH_SIZE = 5000;
const STICKER_CONCURRENCY = 16;

function requireNumberFen(value: unknown, field: string, mode: "positive" | "non_negative"): Fen {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 须为安全整数分`);
  }
  return mode === "positive" ? asPositiveFen(value) : asNonNegativeFen(value);
}

function validateStringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 须为字符串数组`);
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const raw = value[i];
    if (typeof raw !== "string" || !raw.trim()) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field}[${i}] 须为非空字符串`);
    }
    out.push(raw.trim());
  }
  return out;
}

function sanitizePatternSteps(steps: unknown, fieldPrefix: string): PatternStep[] {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${fieldPrefix} 至少包含 1 步针法说明`);
  }
  return steps.map((raw, idx) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${fieldPrefix}[${idx}] 格式非法`);
    }
    const s = raw as Record<string, unknown>;
    if (typeof s.rowNo !== "number" || !Number.isInteger(s.rowNo) || s.rowNo <= 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${fieldPrefix}[${idx}].rowNo 须为正整数`);
    }
    const text = typeof s.text === "string" ? s.text.trim() : "";
    if (!text) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${fieldPrefix}[${idx}].text 不能为空`);
    }
    const step: PatternStep = { rowNo: s.rowNo, text };
    if (s.stitchCount !== undefined) {
      if (typeof s.stitchCount !== "number" || !Number.isInteger(s.stitchCount) || s.stitchCount < 0) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${fieldPrefix}[${idx}].stitchCount 须为非负整数`);
      }
      step.stitchCount = s.stitchCount;
    }
    if (s.note !== undefined) {
      if (typeof s.note !== "string") {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${fieldPrefix}[${idx}].note 须为字符串`);
      }
      step.note = s.note;
    }
    if (s.imageFileId !== undefined) {
      if (typeof s.imageFileId !== "string") {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${fieldPrefix}[${idx}].imageFileId 须为字符串`);
      }
      step.imageFileId = s.imageFileId;
    }
    return step;
  });
}

function sanitizeYarnBom(rawBom: unknown, allowEmpty: boolean): YarnBomEntry[] {
  if (rawBom === undefined || rawBom === null) {
    if (allowEmpty) return [];
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "款级线材克重 BOM 不能为空");
  }
  if (!Array.isArray(rawBom) || (!allowEmpty && rawBom.length === 0)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "款级线材克重 BOM 不能为空");
  }
  return rawBom.map((raw, idx) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `yarnBom[${idx}] 格式非法`);
    }
    const b = raw as Record<string, unknown>;
    const yarnCode = typeof b.yarnCode === "string" ? b.yarnCode.trim() : "";
    if (!yarnCode) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `yarnBom[${idx}].yarnCode 不能为空`);
    }
    if (typeof b.netWeightG !== "number" || !Number.isInteger(b.netWeightG) || b.netWeightG <= 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `yarnBom[${idx}].netWeightG 须为正整数克`);
    }
    const entry: YarnBomEntry = { yarnCode, netWeightG: b.netWeightG };
    if (b.slotKey !== undefined) {
      if (typeof b.slotKey !== "string" || !b.slotKey.trim()) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `yarnBom[${idx}].slotKey 须为非空字符串`);
      }
      entry.slotKey = b.slotKey.trim();
    }
    return entry;
  });
}

export async function upsertYarnCatalogItem(db: DbAdapter, item: YarnCatalogDoc): Promise<YarnCatalogDoc> {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "线材目录参数须为对象");
  }
  const id = typeof item._id === "string" ? item._id.trim() : "";
  const name = typeof item.name === "string" ? item.name.trim() : "";
  const supplierSkuCode = typeof item.supplierSkuCode === "string" ? item.supplierSkuCode.trim() : "";
  if (!id || !name || !supplierSkuCode) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "线材目录编码、名称与主供应商标准编码不能为空");
  }
  const itemType = item.itemType;
  if (!VALID_YARN_TYPES.has(itemType)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的线材类型 itemType：${String(itemType)}`);
  }
  const status = item.status ?? "active";
  if (!VALID_YARN_STATUSES.has(status)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的线材状态 status：${String(status)}`);
  }
  if (typeof item.unitWeightG !== "number" || !Number.isInteger(item.unitWeightG) || item.unitWeightG < 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的标准克重 unitWeightG：${String(item.unitWeightG)}`);
  }
  if (itemType === "yarn" && item.unitWeightG <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "毛线单团克重须为正整数克");
  }
  const unitCostFen = requireNumberFen(item.unitCostFen, "unitCostFen", "non_negative");

  let packItems: YarnCatalogDoc["packItems"];
  if (item.packItems !== undefined) {
    if (!Array.isArray(item.packItems)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "packItems 须为数组");
    }
    packItems = item.packItems.map((pi, idx) => {
      if (!pi || typeof pi !== "object" || Array.isArray(pi)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `packItems[${idx}] 格式非法`);
      }
      const code = typeof pi.yarnCode === "string" ? pi.yarnCode.trim() : "";
      if (!code || typeof pi.qty !== "number" || !Number.isInteger(pi.qty) || pi.qty <= 0) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `packItems[${idx}] 须包含有效 yarnCode 与正整数 qty`);
      }
      return { yarnCode: code, qty: pi.qty };
    });
  }

  // Explicit field construction (no untrusted spread / mass assignment)
  const doc: YarnCatalogDoc = {
    _id: id,
    name,
    brand: typeof item.brand === "string" ? item.brand.trim() : "",
    itemType,
    isBase12: Boolean(item.isBase12),
    isMaterialPack: Boolean(item.isMaterialPack || itemType === "material_pack"),
    ...(packItems ? { packItems } : {}),
    unitWeightG: item.unitWeightG,
    unitCostFen,
    supplierId:
      typeof item.supplierId === "string" && item.supplierId.trim() ? item.supplierId.trim() : "SUP_JZH_MAIN",
    supplierSkuCode,
    status,
  };
  await db.put(COLLECTIONS.YARN_CATALOG, doc);
  return doc;
}

export async function upsertPatternModule(
  db: DbAdapter,
  mod: Omit<PatternModuleDoc, "updatedAt" | "extraAccessoryCostFen"> & { extraAccessoryCostFen?: number | Fen },
  nowUtcMs: number = Date.now(),
): Promise<PatternModuleDoc> {
  if (!mod || typeof mod !== "object" || Array.isArray(mod)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "图解部件参数须为对象");
  }
  const id = typeof mod._id === "string" ? mod._id.trim() : "";
  const name = typeof mod.name === "string" ? mod.name.trim() : "";
  if (!id || !name) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "图解部件编码与名称不能为空");
  }
  if (!VALID_MODULE_CATEGORIES.has(mod.category)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的图解部件分类 category：${String(mod.category)}`);
  }
  const status = mod.status ?? "approved";
  if (!VALID_MODULE_STATUSES.has(status)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的图解部件状态 status：${String(status)}`);
  }
  const steps = sanitizePatternSteps(mod.steps, "图解部件 steps");
  if (typeof mod.standardMin !== "number" || !Number.isInteger(mod.standardMin) || mod.standardMin <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "图解部件标准工时须为正整数分钟");
  }
  const extraAccessoryCostFen =
    mod.extraAccessoryCostFen !== undefined
      ? requireNumberFen(mod.extraAccessoryCostFen, "extraAccessoryCostFen", "non_negative")
      : ZERO_FEN;

  const doc: PatternModuleDoc = {
    _id: id,
    name,
    category: mod.category,
    standardMin: mod.standardMin,
    yarnBom: sanitizeYarnBom(mod.yarnBom, true),
    extraAccessoryCostFen,
    steps,
    authorUserId:
      typeof mod.authorUserId === "string" && mod.authorUserId.trim() ? mod.authorUserId.trim() : "usr_admin",
    status,
    updatedAt: nowUtcMs,
  };
  await db.put(COLLECTIONS.PATTERN_MODULES, doc);
  return doc;
}

export async function upsertPattern(
  db: DbAdapter,
  pat: Omit<PatternDoc, "_id" | "updatedAt" | "version" | "parts"> & {
    _id?: string;
    version?: number;
    parts?: PatternDoc["parts"];
    colorSlotOverridesByModule?: Record<string, Record<string, string>>;
  },
  nowUtcMs: number = Date.now(),
): Promise<PatternDoc> {
  if (!pat || typeof pat !== "object" || Array.isArray(pat)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "图解参数须为对象");
  }
  const id = pat._id !== undefined ? (typeof pat._id === "string" ? pat._id.trim() : "") : newPatternId();
  const skuCode = typeof pat.skuCode === "string" ? pat.skuCode.trim() : "";
  if (!id || !skuCode) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "图解编码与关联款号(skuCode)不能为空");
  }
  const version = pat.version ?? 1;
  if (typeof version !== "number" || !Number.isInteger(version) || version <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "图解版本号须为正整数");
  }
  const status = pat.status ?? "approved";
  if (!VALID_PATTERN_STATUSES.has(status)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的图解状态 status：${String(status)}`);
  }

  let resolvedParts: PatternDoc["parts"] = [];
  if (pat.parts !== undefined && pat.parts !== null) {
    if (!Array.isArray(pat.parts)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "图解 parts 须为数组");
    }
    resolvedParts = pat.parts.map((raw, idx) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `parts[${idx}] 格式非法`);
      }
      const partName = typeof raw.partName === "string" ? raw.partName.trim() : "";
      if (!partName) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `parts[${idx}].partName 不能为空`);
      }
      return {
        partName,
        ...(typeof raw.moduleId === "string" && raw.moduleId.trim() ? { moduleId: raw.moduleId.trim() } : {}),
        steps: sanitizePatternSteps(raw.steps, `parts[${idx}].steps`),
      };
    });
  }

  const sourceModuleIds =
    pat.sourceModuleIds !== undefined ? validateStringList(pat.sourceModuleIds, "sourceModuleIds") : undefined;

  if (sourceModuleIds && sourceModuleIds.length > 0 && resolvedParts.length === 0) {
    // Batch-fetch ONLY referenced pattern modules and ONLY referenced yarns (zero N+1, zero full-table yarn scan!)
    const modMap = await getManyByIds<PatternModuleDoc>(db, COLLECTIONS.PATTERN_MODULES, sourceModuleIds);
    const selections: Array<{ module: PatternModuleDoc; colorSlotOverrides?: Record<string, string> }> = [];
    const neededYarnCodes: string[] = [];

    for (const modId of sourceModuleIds) {
      const mod = modMap.get(modId);
      if (!mod) {
        throw new AppError(ERROR_CODES.NOT_FOUND, `未找到图解部件模块：${modId}`);
      }
      const overrides = pat.colorSlotOverridesByModule?.[modId];
      selections.push({ module: mod, colorSlotOverrides: overrides });
      for (const entry of mod.yarnBom) {
        const resolved = (entry.slotKey && overrides?.[entry.slotKey]) || entry.yarnCode;
        neededYarnCodes.push(resolved);
      }
    }

    const yarnMap = await getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, neededYarnCodes);
    const catalog: Record<string, YarnPriceSpec> = {};
    for (const [yId, y] of yarnMap.entries()) {
      if (y.unitWeightG > 0) {
        catalog[yId] = { unitWeightG: y.unitWeightG, unitCostFen: y.unitCostFen };
      }
    }
    const composed = composeModularPatternAndBom(selections, catalog);
    resolvedParts = composed.assembledParts;
  }

  if (resolvedParts.length === 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "歌词式图解必须包含至少 1 个部位步骤或可拼装模块");
  }

  const doc: PatternDoc = {
    _id: id,
    skuCode,
    version,
    ...(sourceModuleIds ? { sourceModuleIds } : {}),
    parts: resolvedParts,
    authorUserId:
      typeof pat.authorUserId === "string" && pat.authorUserId.trim() ? pat.authorUserId.trim() : "usr_admin",
    ...(typeof pat.copyrightDocId === "string" && pat.copyrightDocId.trim()
      ? { copyrightDocId: pat.copyrightDocId.trim() }
      : {}),
    status,
    updatedAt: nowUtcMs,
  };
  await db.put(COLLECTIONS.PATTERNS, doc);
  return doc;
}

export interface UpsertStyleInput {
  _id?: string;
  skuCode?: string;
  name: string;
  riskClass?: "core" | "trial";
  standardMin: number;
  patternId: string;
  yarnBom: YarnBomEntry[];
  wasteRateBp?: number;
  extraAccessoryCostFen?: number | Fen;
  yarnPoolAccrualFen: number | Fen;
  craftFeeFen: number | Fen;
  weaverShipShareFen?: number | Fen;
  ownerType?: "platform" | "creator";
  creatorUserId?: string;
  tutorialVideoUrl?: string;
  qcOwner?: "reviewer_or_admin" | "creator_led";
  royaltyFen?: number | Fen;
  creatorQcFeeFen?: number | Fen;
  trafficCommissionBp?: number;
  requiresEnrollment?: boolean;
  enrollmentQuota?: number;
  enrollmentMinOrderCount?: number;
  licenseDocId?: string;
  status?: "draft" | "active" | "archived";
}

/**
 * Upserts a `StyleDoc` after computing exact BOM `materialCostFen` from `YARN_CATALOG`
 * and enforcing `yarnPoolAccrualFen >= materialCostFen` (docs/07 §3.2 #5) so the yarn pool never runs a deficit.
 */
export async function upsertStyleWithBom(
  db: DbAdapter,
  input: UpsertStyleInput,
): Promise<StyleDoc> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "款式参数须为对象");
  }
  const rawSku = input._id ?? input.skuCode;
  const skuCode = typeof rawSku === "string" ? rawSku.trim() : "";
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const patternId = typeof input.patternId === "string" ? input.patternId.trim() : "";
  if (!skuCode || !name || !patternId) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "款号(skuCode)、款名与关联图解(patternId)不能为空");
  }
  if (typeof input.standardMin !== "number" || !Number.isInteger(input.standardMin) || input.standardMin <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "标准工时 standardMin 须为正整数分钟");
  }
  const yarnBom = sanitizeYarnBom(input.yarnBom, false);

  const riskClass = input.riskClass ?? "core";
  if (!VALID_RISK_CLASSES.has(riskClass)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的风险分级 riskClass：${String(riskClass)}`);
  }
  const ownerType = input.ownerType ?? "platform";
  if (!VALID_OWNER_TYPES.has(ownerType)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的归属类型 ownerType：${String(ownerType)}`);
  }
  const qcOwner = input.qcOwner ?? "reviewer_or_admin";
  if (!VALID_QC_OWNERS.has(qcOwner)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的质检主体 qcOwner：${String(qcOwner)}`);
  }
  const status = input.status ?? "active";
  if (!VALID_STYLE_STATUSES.has(status)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的款式状态 status：${String(status)}`);
  }
  const trafficCommissionBp = input.trafficCommissionBp ?? 0;
  if (
    typeof trafficCommissionBp !== "number" ||
    !Number.isInteger(trafficCommissionBp) ||
    trafficCommissionBp < 0 ||
    trafficCommissionBp > 10000
  ) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "trafficCommissionBp 须为 0-10000 之间的整数万分比");
  }
  if (
    input.enrollmentQuota !== undefined &&
    (typeof input.enrollmentQuota !== "number" || !Number.isInteger(input.enrollmentQuota) || input.enrollmentQuota < 0)
  ) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "enrollmentQuota 须为非负整数");
  }
  if (
    input.enrollmentMinOrderCount !== undefined &&
    (typeof input.enrollmentMinOrderCount !== "number" ||
      !Number.isInteger(input.enrollmentMinOrderCount) ||
      input.enrollmentMinOrderCount < 0)
  ) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "enrollmentMinOrderCount 须为非负整数");
  }

  // Batch-fetch patternDoc and all referenced yarn docs in parallel (eliminates N+1 sequential db.get)
  const [patternDoc, yarnMap] = await Promise.all([
    db.get<PatternDoc>(COLLECTIONS.PATTERNS, patternId),
    getManyByIds<YarnCatalogDoc>(
      db,
      COLLECTIONS.YARN_CATALOG,
      yarnBom.map((b) => b.yarnCode),
    ),
  ]);
  if (!patternDoc) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `关联图解不存在：${patternId}`);
  }
  if (status === "active" && patternDoc.status !== "approved") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `上架款式关联的图解尚未审核通过：${patternId}`);
  }

  const catalogMap: Record<string, YarnPriceSpec> = {};
  for (const entry of yarnBom) {
    const yarnDoc = yarnMap.get(entry.yarnCode);
    if (!yarnDoc) {
      throw new AppError(ERROR_CODES.NOT_FOUND, `BOM 引用的线材编码不存在：${entry.yarnCode}`);
    }
    catalogMap[yarnDoc._id] = {
      unitWeightG: yarnDoc.unitWeightG,
      unitCostFen: yarnDoc.unitCostFen,
    };
  }

  const wasteRateBp = input.wasteRateBp ?? 1000;
  const extraAccessoryCostFen =
    input.extraAccessoryCostFen !== undefined
      ? requireNumberFen(input.extraAccessoryCostFen, "extraAccessoryCostFen", "non_negative")
      : ZERO_FEN;
  const materialCostFen = computeStyleMaterialCostFen(yarnBom, catalogMap, wasteRateBp, extraAccessoryCostFen);

  const yarnPoolAccrualFen = requireNumberFen(input.yarnPoolAccrualFen, "yarnPoolAccrualFen", "non_negative");
  if (yarnPoolAccrualFen < materialCostFen) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      `线材池计提(${yarnPoolAccrualFen}分)不得低于BOM核算材料成本(${materialCostFen}分)，严防线材池亏空`,
      { yarnPoolAccrualFen, materialCostFen },
    );
  }

  const craftFeeFen = requireNumberFen(input.craftFeeFen, "craftFeeFen", "positive");
  const weaverShipShareFen =
    input.weaverShipShareFen !== undefined
      ? requireNumberFen(input.weaverShipShareFen, "weaverShipShareFen", "non_negative")
      : ZERO_FEN;
  if (weaverShipShareFen > craftFeeFen) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "织女分摊邮费不得超过单件纯工价");
  }
  const royaltyFen =
    input.royaltyFen !== undefined ? requireNumberFen(input.royaltyFen, "royaltyFen", "non_negative") : ZERO_FEN;
  const creatorQcFeeFen =
    input.creatorQcFeeFen !== undefined
      ? requireNumberFen(input.creatorQcFeeFen, "creatorQcFeeFen", "non_negative")
      : ZERO_FEN;

  const doc: StyleDoc = {
    _id: skuCode,
    name,
    riskClass,
    standardMin: input.standardMin,
    patternId,
    yarnBom,
    wasteRateBp,
    extraAccessoryCostFen,
    materialCostFen,
    yarnPoolAccrualFen,
    craftFeeFen,
    weaverShipShareFen,
    ownerType,
    creatorUserId: typeof input.creatorUserId === "string" ? input.creatorUserId.trim() || undefined : undefined,
    tutorialVideoUrl:
      typeof input.tutorialVideoUrl === "string" ? input.tutorialVideoUrl.trim() || undefined : undefined,
    qcOwner,
    royaltyFen,
    creatorQcFeeFen,
    trafficCommissionBp,
    requiresEnrollment: Boolean(input.requiresEnrollment),
    enrollmentQuota: input.enrollmentQuota,
    enrollmentMinOrderCount: input.enrollmentMinOrderCount,
    licenseDocId: typeof input.licenseDocId === "string" ? input.licenseDocId.trim() || undefined : undefined,
    status,
  };
  await db.put(COLLECTIONS.STYLES, doc);
  return doc;
}

export interface UpsertProductInput {
  _id?: string;
  skuCode: string;
  saleType: "made_to_order" | "ready_stock";
  title: string;
  coverFileIds?: string[];
  detailFileIds?: string[];
  priceFen: number | Fen;
  buyerShipFeeFen?: number | Fen;
  etaText?: string;
  sortOrder?: number;
  isOnSale?: boolean;
}

export async function upsertProduct(
  db: DbAdapter,
  input: UpsertProductInput,
  nowUtcMs: number = Date.now(),
): Promise<ProductDoc> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "商品参数须为对象");
  }
  const skuCode = typeof input.skuCode === "string" ? input.skuCode.trim() : "";
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!skuCode || !title) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "商品关联款号与标题不能为空");
  }
  const saleType = input.saleType ?? "made_to_order";
  if (saleType !== "made_to_order" && saleType !== "ready_stock") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的售卖模式 saleType：${String(saleType)}`);
  }

  const priceFen = requireNumberFen(input.priceFen, "priceFen", "positive");
  const buyerShipFeeFen =
    input.buyerShipFeeFen !== undefined
      ? requireNumberFen(input.buyerShipFeeFen, "buyerShipFeeFen", "non_negative")
      : ZERO_FEN;
  const coverFileIds = validateStringList(input.coverFileIds, "coverFileIds");
  const detailFileIds = validateStringList(input.detailFileIds, "detailFileIds");

  const style = await db.get<StyleDoc>(COLLECTIONS.STYLES, skuCode);
  if (!style) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `未找到关联款式主数据：${skuCode}`);
  }

  const id = input._id !== undefined ? (typeof input._id === "string" ? input._id.trim() : "") : newProductId();
  if (!id) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "商品编码 _id 不能为空");
  }

  const doc: ProductDoc = {
    _id: id,
    skuCode,
    saleType,
    title,
    coverFileIds,
    detailFileIds,
    priceFen,
    buyerShipFeeFen,
    etaText:
      typeof input.etaText === "string" && input.etaText.trim()
        ? input.etaText.trim()
        : saleType === "ready_stock"
          ? "现货 48 小时内发出"
          : "下单后 3–5 天内发出",
    sortOrder: typeof input.sortOrder === "number" && Number.isInteger(input.sortOrder) ? input.sortOrder : 10,
    isOnSale: input.isOnSale ?? true,
    updatedAt: nowUtcMs,
  };
  await db.put(COLLECTIONS.PRODUCTS, doc);
  return doc;
}

export async function generateBagStickerBatch(
  db: DbAdapter,
  params: { weaverId: string; batchId: string; codes: readonly string[] },
): Promise<{ createdCount: number; skippedCount: number }> {
  const batchId = typeof params.batchId === "string" ? params.batchId.trim() : "";
  if (!batchId || !Array.isArray(params.codes) || params.codes.length === 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "批次号与袋码列表不能为空");
  }
  if (params.codes.length > MAX_STICKER_BATCH_SIZE) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `单次生成袋码数量不得超过 ${MAX_STICKER_BATCH_SIZE} 张`);
  }

  const weaver = await db.get<UserDoc>(COLLECTIONS.USERS, params.weaverId);
  if (!weaver) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `织女不存在：${params.weaverId}`);
  }

  // Deduplicate in-memory first (counting in-batch duplicates as skipped), then batch-insert in bounded concurrency
  const uniqueCodes: string[] = [];
  const seen = new Set<string>();
  let skippedCount = 0;
  for (const raw of params.codes) {
    const code = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
    if (!code) continue;
    if (seen.has(code)) {
      skippedCount++;
      continue;
    }
    seen.add(code);
    uniqueCodes.push(code);
  }

  let createdCount = 0;
  let cursor = 0;
  const limit = Math.min(STICKER_CONCURRENCY, uniqueCodes.length);
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (cursor < uniqueCodes.length) {
        const code = uniqueCodes[cursor++]!;
        const ins = await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, {
          _id: bagStickerId(code),
          code,
          weaverId: params.weaverId,
          batchId,
          status: "unused",
          version: 1,
        });
        if (ins.inserted) createdCount++;
        else skippedCount++;
      }
    }),
  );

  return { createdCount, skippedCount };
}

export async function upsertSystemConfig(
  db: DbAdapter,
  key: string,
  value: Record<string, unknown>,
  adminUserId: string,
  nowUtcMs: number = Date.now(),
): Promise<SystemConfigDoc> {
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!cleanKey || !value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "配置项 key 与对象 value 不能为空");
  }
  if (cleanKey === "settlementBatchLock") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "系统内部结款批次锁配置项禁止通过普通配置接口覆写");
  }
  const doc: SystemConfigDoc = {
    ...value,
    _id: cleanKey,
    value,
    updatedBy: adminUserId,
    updatedAt: nowUtcMs,
  };
  await db.put(COLLECTIONS.CONFIG, doc);
  return doc;
}

export async function getSystemConfig(db: DbAdapter, key: string): Promise<SystemConfigDoc | null> {
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!cleanKey) return null;
  return db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, cleanKey);
}

/**
 * Recovers an `OrderPackageDoc` from `manual_hold`:
 *  - Without `targetWeaverId`: resets `lastManualResetAttempt` and returns package to `waiting_dispatch` pool;
 *  - With `targetWeaverId`: validates approved weaver + anti-self-order FIRST, then atomically voids bound
 *    sticker, inserts fresh `DispatchOfferDoc`, and transitions `manual_hold -> waiting_dispatch -> offered`.
 */
export async function reassignManualHoldPackage(
  db: DbAdapter,
  params: {
    packageId: string;
    targetWeaverId?: string;
    nowUtcMs?: number;
  },
): Promise<{ package: OrderPackageDoc; offer?: DispatchOfferDoc }> {
  const now = params.nowUtcMs ?? Date.now();
  const [pkg, targetWeaver] = await Promise.all([
    db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId),
    params.targetWeaverId ? db.get<UserDoc>(COLLECTIONS.USERS, params.targetWeaverId) : Promise.resolve(null),
  ]);
  if (!pkg) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
  }
  if (pkg.status !== "manual_hold") {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `仅 manual_hold 状态包裹可执行异常改派（当前：${pkg.status}）`,
    );
  }

  // Validate targetWeaver & anti-self-order BEFORE mutating any sticker, stock reservation, or package!
  if (params.targetWeaverId) {
    if (!targetWeaver || targetWeaver.funnelStage !== "approved") {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "目标织女不存在或尚未通过准入转正");
    }
    assertNotSelfOrder(pkg.buyerUserId, targetWeaver._id);
  }

  // Atomic transaction: package CAS + optional bound sticker void + optional targeted offer insert & offered transition
  const txResult = await db.transaction(async (tx): Promise<{ package: OrderPackageDoc; offer?: DispatchOfferDoc }> => {
    const tr1 = await transitionStatus(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      pkg._id,
      ORDER_PACKAGE_STATUS_SPEC,
      "manual_hold",
      "waiting_dispatch",
      pkg.version,
      () => ({
        ...(!targetWeaver ? { lastManualResetAttempt: pkg.attemptCount } : {}),
        assignedWeaverId: undefined,
        queueSeq: undefined,
        bagQrCode: undefined,
        isReadyStockReuse: false,
        dispatchableAt: now,
      }),
      now,
    );
    if (!tr1.moved || !tr1.doc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "订单包状态并发冲突");
    }

    // Void prior bound bag sticker atomically inside tx so failed CAS/validation never burns stickers
    if (pkg.bagQrCode) {
      const oldSticker = await tx.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId(pkg.bagQrCode));
      if (oldSticker && oldSticker.status === "bound") {
        await transitionStatus(
          tx,
          COLLECTIONS.BAG_STICKERS,
          oldSticker._id,
          BAG_STICKER_STATUS_SPEC,
          "bound",
          "void",
          oldSticker.version,
          undefined,
          now,
        );
      }
    }

    if (!targetWeaver) {
      return { package: tr1.doc };
    }

    const nextAttempt = pkg.attemptCount + 1;
    const offerDoc: DispatchOfferDoc = {
      _id: dispatchOfferId(pkg._id, nextAttempt),
      packageId: pkg._id,
      attemptNo: nextAttempt,
      weaverId: targetWeaver._id,
      matchTier: "national",
      status: "pending",
      offeredAt: now,
      expireAt: now + HOUR_MS,
      yarnAvailabilityConfirmed: false,
      version: 1,
    };
    const ins = await tx.insert(COLLECTIONS.DISPATCH_OFFERS, offerDoc);
    if (!ins.inserted) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "改派邀约编号冲突，请刷新重试");
    }

    const reviewMode: OrderPackageDoc["reviewMode"] = targetWeaver.creditScore >= 120 ? "skip" : "required";
    const tr2 = await transitionStatus(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      pkg._id,
      ORDER_PACKAGE_STATUS_SPEC,
      "waiting_dispatch",
      "offered",
      tr1.doc.version,
      () => ({
        assignedWeaverId: targetWeaver._id,
        attemptCount: nextAttempt,
        lastManualResetAttempt: nextAttempt - 1,
        isReadyStockReuse: false,
        reviewMode,
      }),
      now,
    );
    if (!tr2.moved || !tr2.doc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "订单包改派邀约并发冲突");
    }
    return { package: tr2.doc, offer: offerDoc };
  });

  // Release any ready-stock reservation ONLY AFTER the manual_hold transition commits!
  await releaseStockReservationForOrderOrPackage(db, {
    orderIds: pkg.orderIds,
    packageId: pkg._id,
    nowUtcMs: now,
  });

  return txResult;
}
