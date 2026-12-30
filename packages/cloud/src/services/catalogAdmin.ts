import crypto from "node:crypto";
import {
  AppError, COLLECTIONS, DAY_MS, DEFAULT_DOUDIAN_GOLDEN_TEMPLATE, ERROR_CODES, HOUR_MS, MINUTE_MS, ORDER_PACKAGE_STATUS_SPEC, PACKAGE_STATUS_GROUPS, REGION_LABELS, REQUIRED_APPLICABLE_AGE, ZERO_FEN, ZERO_PROFIT_MAX_MARGIN_FEN, addFen, asAddressId, asBagStickerBatchId, asNonNegativeFen, asPatternId, asPatternModuleId, asPositiveFen, asProductId, asSkuCode, asYarnCode,
  canTransition, composeModularPatternAndBom, computeMinBreakEvenPriceFen, computeStyleMaterialCostFen, findForbiddenTitleWords, formatCstCompactYmd, formatDoudianAddressAlias, normalizeDoudianShopId,
  validateCrochetPattern, validateDoudianListingDraft, type AddressDoc, type BagStickerDoc, type DispatchOfferDoc, type DoudianAddrSyncState, type DoudianListingDraftSpec,
  type DoudianPublishAction, type DoudianShipMode, type Fen, type OrderPackageDoc, type PackageId, type PatternDoc, type PatternId, type PatternModuleDoc, type PatternStep, type PatternValidationWarning,
  type PhotoReviewDoc, type ProductDoc, type ProductId, type ShipmentDoc, type SkuCode, type StyleDoc, type StyleEnrollmentDoc, type SystemConfigDoc, type UserDoc, type UserId, type VerifyLevel, type WeaverStockDoc,
  type YarnBomEntry, type YarnCatalogDoc, type YarnPriceSpec, type RegionCode
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../kit/address.ts";
import { assertNotSelfOrder, buildNewUserDoc, normalizeChinaMobilePhone, patchUserFieldsAtomic, withAllocatedWeaverShortCodeTx, type UserFieldPatch } from "../kit/auth.ts";
import { runBounded } from "../kit/concurrency.ts";
import { DEFAULT_SETTINGS_VALUES, isHardProtectedConfigKey, mergeSystemConfig, readConfigValue } from "../kit/config.ts";
import { encryptBankCard } from "../kit/crypto.ts";
import { getManyByIds, type DbAdapter, type TxDbAdapter } from "../kit/db.ts";
import { countOccupiedDoudianShopSlots } from "../kit/doudian.ts";
import { evaluateWeaverPackageEligibility, type WeaverIneligibilityReason } from "../kit/eligibility.ts";
import { bagStickerId, dispatchOfferId, newPatternId, newProductId, newUserId, shipmentId, styleEnrollmentId, weaverStockId } from "../kit/ids.ts";
import { LOCK1_IN_FLIGHT_DOUYIN_STATUSES, cancelPackageShipmentAndStickerTx, closeOpenQcReviewsTx, escapeCsvCell, hasActiveAftersaleFreeze } from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { isRestockablePackageItem, releaseReservationsByDocIdsTx, restockFilteredItemsTx, setWeaverPremadeStockTx } from "../kit/stockLock.ts";
import { mustTransitionDoc, revokePackageActiveOfferTx, type DirectTransitionTarget } from "../kit/transition.ts";
import type { LogisticsPort } from "../ports/index.ts";

const MAX_DOUDIAN_SHOP_ACTIVE_SLOTS = 495, MAX_STICKER_BATCH_SIZE = 1000, STICKER_CONCURRENCY = 16, BAG_REPLENISH_RAPID_DEDUP_MS = 30_000, BAG_REPLENISH_INFLIGHT_TTL_MS = 5 * MINUTE_MS;
const VALID_REGION_CODES = Object.keys(REGION_LABELS) as readonly RegionCode[];
const BAG_REPLENISH_PREFIX = "bag_sticker_replenish:", PHONE_LOCK_PREFIX = "weaverPhone_";
const BAG_REPLENISH_KIND = "bag_sticker_replenish", BAG_REPLENISH_IDEM_KIND = "bag_sticker_replenish_idem";
const CFG_PROTECTED_MSG = "系统内部受保护配置项禁止读写";
const phoneLockKey = (phone: string): string => `${PHONE_LOCK_PREFIX}${crypto.createHash("sha256").update(phone).digest("hex").slice(0, 32)}`;
const ownerOf = (doc: SystemConfigDoc | null) => readConfigValue<string | undefined>(doc, "ownerUserId", undefined);
const isExitingOrExited = (u: { exitStatus?: UserDoc["exitStatus"] } | null | undefined): boolean => u?.exitStatus === "exiting" || u?.exitStatus === "exited";
const assertNotExiting = (u: { exitStatus?: UserDoc["exitStatus"] } | null | undefined, msg = "退出中或已退出的织女不可进入抖店池") => { if (isExitingOrExited(u)) throw new AppError(ERROR_CODES.FORBIDDEN, msg); };
const denyCfgKey = (): Promise<never> => Promise.reject(new AppError(ERROR_CODES.FORBIDDEN, CFG_PROTECTED_MSG));
const INELIGIBLE_REASON_MESSAGES: Readonly<Record<WeaverIneligibilityReason, string>> = {
  not_approved: "目标织女尚未通过准入转正", exiting_or_exited: "目标织女正在退出或已退出合作，不可派单",
  not_accepting_orders: "目标织女当前未开启接单开关", paused: "目标织女当前处于休假暂停期",
  penalty_paused: "目标织女当前处于惩罚停单期", stalled_head: "目标织女当前队首包裹处于停工待处理状态",
  low_credit_score: "目标织女信用分低于派单最低门槛", self_order: "禁止将买家本人的订单派给本人",
  doudian_ineligible: "目标织女不满足抖店直发条件（需 live 池、上门取件、地址已同步且店铺匹配）",
  missing_enrollment: "目标织女尚未通过该特殊款式的报名认证",
};
const optFen = (v: number | Fen | undefined, fb: Fen = ZERO_FEN): Fen => (v !== undefined ? asNonNegativeFen(v) : fb);
const optTrim = (v: string | undefined, fb?: string): string | undefined => (v !== undefined ? v.trim() || undefined : fb);
const skuSlug = (sku: string): string => sku.toLowerCase().replace(/[^a-z0-9]+/g, "_");
function vErr(msg: string): never { throw new AppError(ERROR_CODES.VALIDATION_ERROR, msg); }
const notFoundErr = (msg: string) => new AppError(ERROR_CODES.NOT_FOUND, msg);
const casErr = (msg: string, details?: Record<string, unknown>) => new AppError(ERROR_CODES.CAS_CONFLICT, msg, details);
const stateErr = (msg: string, details?: Record<string, unknown>) => new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, msg, details);
const BOM_EMPTY_MSG = "款级线材克重 BOM 不能为空", PKG_CONFLICT_MSG = "订单包状态并发冲突";
const patNotFound = (id: string) => notFoundErr(`关联图解不存在：${id}`);
const pkgNotFound = (id: string) => notFoundErr(`订单包不存在：${id}`);
function buildYarnPriceMap(yarnMap: ReadonlyMap<string, YarnCatalogDoc>, opts?: { requiredCodes?: readonly string[]; requireActive?: boolean }): Record<string, YarnPriceSpec> {
  const catalog: Record<string, YarnPriceSpec> = {};
  if (opts?.requiredCodes) {
    for (const code of opts.requiredCodes) {
      const y = yarnMap.get(code);
      if (!y) throw notFoundErr(`BOM 引用的线材编码不存在：${code}`);
      if (opts.requireActive && y.status !== "active") vErr(`BOM 引用的线材非启用状态：${code} (${y.status})`);
      catalog[y._id] = { unitWeightG: y.unitWeightG, unitCostFen: y.unitCostFen };
    }
    return catalog;
  }
  for (const [yId, y] of yarnMap) if (y.unitWeightG > 0) catalog[yId] = { unitWeightG: y.unitWeightG, unitCostFen: y.unitCostFen };
  return catalog;
}
function normalizePatternSteps(steps: readonly PatternStep[], fieldPrefix: string): PatternStep[] {
  if (steps.length === 0) vErr(`${fieldPrefix} 至少包含 1 步针法说明`);
  return steps.map((s) => ({
    rowNo: s.rowNo, text: s.text.trim(),
    ...(s.stitchCount !== undefined ? { stitchCount: s.stitchCount } : {}), ...(s.note !== undefined ? { note: s.note } : {}),
    ...(s.imageFileId !== undefined ? { imageFileId: s.imageFileId } : {}), ...(s.videoId ? { videoId: s.videoId } : {}),
  }));
}
function normalizeYarnBom(rawBom: readonly YarnBomEntry[] | undefined, allowEmpty: boolean): YarnBomEntry[] {
  if (!rawBom || rawBom.length === 0) { if (allowEmpty) return []; vErr(BOM_EMPTY_MSG); }
  return rawBom.map((b) => ({ yarnCode: b.yarnCode.trim(), netWeightG: b.netWeightG, ...(b.slotKey !== undefined ? { slotKey: b.slotKey.trim() } : {}) }));
}
export async function upsertYarnCatalogItem(db: DbAdapter, item: YarnCatalogDoc): Promise<YarnCatalogDoc & { impactedStyleIds: string[] }> {
  const id = item._id, status = item.status ?? "active", unitWeightG = item.unitWeightG;
  if (item.itemType === "yarn" && unitWeightG <= 0) vErr("毛线单团克重须为正整数克");
  const packItems = item.packItems?.map((pi) => ({ yarnCode: asYarnCode(pi.yarnCode), qty: pi.qty }));
  const doc: YarnCatalogDoc = {
    _id: id, name: item.name.trim(), brand: (item.brand ?? "").trim(), itemType: item.itemType, isBase12: Boolean(item.isBase12),
    isMaterialPack: Boolean(item.isMaterialPack || item.itemType === "material_pack"), ...(packItems ? { packItems } : {}), unitWeightG,
    unitCostFen: status === "active" ? asPositiveFen(item.unitCostFen) : asNonNegativeFen(item.unitCostFen),
    supplierId: item.supplierId?.trim() || "SUP_JZH_MAIN", supplierSkuCode: item.supplierSkuCode.trim(), status,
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
  const yarnBom = normalizeYarnBom(mod.yarnBom, true);
  const doc: PatternModuleDoc = {
    _id: mod._id, name: mod.name.trim(), category: mod.category,
    standardMin: mod.standardMin, yarnBom, extraAccessoryCostFen: optFen(mod.extraAccessoryCostFen),
    steps: normalizePatternSteps(mod.steps, "图解部件 steps"), authorUserId: mod.authorUserId?.trim() || "usr_admin",
    status: mod.status ?? "approved", updatedAt: nowUtcMs,
  };
  if (yarnBom.length > 0) {
    const yarnMap = await getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, yarnBom.map((b) => asYarnCode(b.yarnCode)));
    for (const entry of yarnBom) if (!yarnMap.has(entry.yarnCode)) throw notFoundErr(`图解部件 BOM 引用的线材编码不存在：${entry.yarnCode}`);
  }
  await db.put(COLLECTIONS.PATTERN_MODULES, doc);
  return doc;
}
export async function upsertPattern(
  db: DbAdapter, pat: Omit<PatternDoc, "_id" | "updatedAt" | "version" | "parts"> & { _id?: PatternId; version?: number; parts?: PatternDoc["parts"]; colorSlotOverridesByModule?: Record<string, Record<string, string>> },
  nowUtcMs: number = Date.now(),
): Promise<PatternDoc & { validationWarnings?: PatternValidationWarning[] }> {
  const id = pat._id ?? newPatternId(), skuCode = asSkuCode(pat.skuCode), version = pat.version ?? 1, status = pat.status ?? "approved";
  if (status === "draft") {
    const activeStyles = await db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: "active" }, (s) => s.patternId === id, { limit: 1 });
    if (activeStyles.length > 0) throw stateErr(`图解 ${id} 正被在售款式 (${activeStyles[0]!._id}) 引用，禁止降级为草稿`);
  }
  let resolvedParts: PatternDoc["parts"] = pat.parts ? pat.parts.map((part, idx) => ({
    partName: part.partName.trim(), ...(part.moduleId ? { moduleId: part.moduleId } : {}), steps: normalizePatternSteps(part.steps, `parts[${idx}].steps`),
  })) : [];
  const sourceModuleIds = pat.sourceModuleIds;
  if (sourceModuleIds?.length) {
    const modMap = await getManyByIds<PatternModuleDoc>(db, COLLECTIONS.PATTERN_MODULES, sourceModuleIds);
    const selections: Array<{ module: PatternModuleDoc; colorSlotOverrides?: Record<string, string> }> = [], neededYarnCodes: string[] = [];
    for (const modId of sourceModuleIds) {
      const mod = modMap.get(modId);
      if (!mod) throw notFoundErr(`未找到图解部件模块：${modId}`);
      if (status === "approved" && mod.status !== "approved") vErr(`已审核图解引用的部件模块尚未通过审核：${modId}`);
      const overrides = pat.colorSlotOverridesByModule?.[modId];
      selections.push({ module: mod, colorSlotOverrides: overrides });
      for (const entry of mod.yarnBom) neededYarnCodes.push((entry.slotKey && overrides?.[entry.slotKey]) || entry.yarnCode);
    }
    if (resolvedParts.length === 0) {
      resolvedParts = composeModularPatternAndBom(selections, buildYarnPriceMap(await getManyByIds<YarnCatalogDoc>(db, COLLECTIONS.YARN_CATALOG, neededYarnCodes.map((yc) => asYarnCode(yc))))).assembledParts.map((ap) => ({ ...ap, moduleId: asPatternModuleId(ap.moduleId) }));
    }
  }
  if (resolvedParts.length === 0) vErr("歌词式图解必须包含至少 1 个部位步骤或可拼装模块");
  const copyrightDocId = pat.copyrightDocId?.trim() || undefined;
  const doc: PatternDoc = { _id: id, skuCode, version, ...(sourceModuleIds ? { sourceModuleIds } : {}), parts: resolvedParts, authorUserId: pat.authorUserId?.trim() || "usr_admin", ...(copyrightDocId ? { copyrightDocId } : {}), status, updatedAt: nowUtcMs };
  await db.put(COLLECTIONS.PATTERNS, doc);
  const validationWarnings: PatternValidationWarning[] = validateCrochetPattern(doc.parts);
  return validationWarnings.length > 0 ? { ...doc, validationWarnings } : doc;
}
export interface UpsertStyleInput
  extends Pick<StyleDoc, "name" | "standardMin" | "yarnBom">,
    Partial<Omit<StyleDoc, "_id" | "name" | "standardMin" | "patternId" | "yarnBom" | "materialCostFen" | "yarnPoolAccrualFen" | "craftFeeFen" | "extraAccessoryCostFen" | "weaverShipShareFen" | "royaltyFen" | "creatorQcFeeFen" | "customCraftBonusFen">> {
  _id?: SkuCode; skuCode?: SkuCode; patternId: PatternId; yarnPoolAccrualFen: number | Fen; craftFeeFen: number | Fen;
  extraAccessoryCostFen?: number | Fen; weaverShipShareFen?: number | Fen; royaltyFen?: number | Fen; creatorQcFeeFen?: number | Fen; customCraftBonusFen?: number | Fen;
}
export interface UpsertProductInput
  extends Pick<ProductDoc, "saleType" | "title">,
    Partial<Omit<ProductDoc, "skuCode" | "saleType" | "title" | "priceFen" | "buyerShipFeeFen" | "updatedAt">> {
  skuCode: SkuCode; priceFen: number | Fen; buyerShipFeeFen?: number | Fen; doudianPriceFen?: number | Fen;
}
const deterministicProductId = (skuCode: string, saleType: "made_to_order" | "ready_stock"): ProductId =>
  asProductId(`prod_${skuSlug(skuCode).replace(/^_+|_+$/g, "") || "sku"}_${saleType === "ready_stock" ? "ready" : "mto"}`);
const styleCostArgs = (s: StyleDoc) => ({
  craftFeeFen: Number(s.craftFeeFen), yarnPoolAccrualFen: Number(s.yarnPoolAccrualFen),
  weaverShipShareFen: Number(s.weaverShipShareFen ?? 0), royaltyFen: Number(s.royaltyFen ?? 0),
  creatorQcFeeFen: Number(s.creatorQcFeeFen ?? 0), trafficCommissionBp: s.trafficCommissionBp ?? 0,
});
function assertProductPriceBounds(style: StyleDoc, priceFen: Fen, platformOverheadFen: number | Fen = 0): void {
  const minFloorFen = computeMinBreakEvenPriceFen({ ...styleCostArgs(style), platformOverheadFen: Number(platformOverheadFen) });
  if (!Number.isFinite(minFloorFen) || Number(priceFen) < minFloorFen) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `商品售价 (${priceFen} 分) 低于含版权/审照/分佣/技术服务费保本底线 (${minFloorFen} 分)，严防错标价亏损`, { priceFen, minFloorFen });
  if (style.isZeroProfitSku === true && Number(priceFen) > minFloorFen + ZERO_PROFIT_MAX_MARGIN_FEN) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `无利润公开账目专款（isZeroProfitSku）售价 (${priceFen} 分) 超出保本容差上限 (${minFloorFen + ZERO_PROFIT_MAX_MARGIN_FEN} 分)`, { priceFen, minFloorFen });
}
async function collectSkuProductCandidateIds(db: DbAdapter, skuCode: SkuCode, includeCust = false, extraId?: ProductId): Promise<ProductId[]> {
  const skus = includeCust && !skuCode.endsWith("-CUST") ? [skuCode, asSkuCode(`${skuCode}-CUST`)] : [skuCode];
  const ids = new Set<ProductId>(extraId ? [extraId] : []);
  for (const sku of skus) { ids.add(deterministicProductId(sku, "made_to_order")); ids.add(deterministicProductId(sku, "ready_stock")); }
  for (const r of await db.findWhere<ProductDoc>(COLLECTIONS.PRODUCTS, { skuCode: { $in: skus } })) ids.add(r._id);
  return [...ids];
}
type StyleMergeInput = Partial<Omit<UpsertStyleInput, "name" | "standardMin" | "patternId" | "yarnBom" | "yarnPoolAccrualFen" | "craftFeeFen">> & { creatorName?: string; isCreatorCollab?: boolean };
async function resolveStyleDocTx(
  tx: TxDbAdapter, cur: StyleDoc | null, input: StyleMergeInput,
  cfg: { skuCode: SkuCode; name: string; standardMin: number; patternId: PatternId; yarnBom: YarnBomEntry[]; yarnPoolAccrualFen: Fen; craftFeeFen: Fen; status: StyleDoc["status"]; defaultShipShareFen: Fen; requireActiveYarn: boolean; unified?: boolean },
): Promise<StyleDoc> {
  if (input.riskClass !== undefined && input.riskClass !== "core" && input.riskClass !== "trial") vErr("参数 riskClass 必须为 core 或 trial");
  const { skuCode, craftFeeFen, status, unified } = cfg, dropCollab = (unified && input.isCreatorCollab === false) || (!unified && input.ownerType === "platform");
  const wasteRateBp = input.wasteRateBp ?? cur?.wasteRateBp ?? 1000, extraAccessoryCostFen = optFen(input.extraAccessoryCostFen, cur?.extraAccessoryCostFen ?? ZERO_FEN);
  const weaverShipShareFen = optFen(input.weaverShipShareFen, cur?.weaverShipShareFen ?? cfg.defaultShipShareFen);
  const codes = cfg.yarnBom.map((b) => asYarnCode(b.yarnCode));
  const materialCostFen = computeStyleMaterialCostFen(cfg.yarnBom, buildYarnPriceMap(await getManyByIds<YarnCatalogDoc>(tx, COLLECTIONS.YARN_CATALOG, codes), { requiredCodes: codes, requireActive: cfg.requireActiveYarn }), wasteRateBp, extraAccessoryCostFen);
  if (weaverShipShareFen > craftFeeFen) vErr("织女分摊邮费不得超过单件纯工价");
  const ownerType = unified ? (input.isCreatorCollab !== undefined ? (input.isCreatorCollab ? "creator" : "platform") : (cur?.ownerType ?? "platform")) : (input.ownerType ?? cur?.ownerType ?? "platform");
  const creatorUserId = unified ? (dropCollab ? undefined : (input.creatorName?.trim() || cur?.creatorUserId)) : (input.creatorUserId !== undefined ? optTrim(input.creatorUserId) : (dropCollab ? undefined : cur?.creatorUserId));
  if (ownerType === "creator" && !creatorUserId && status !== "archived") vErr("创作者归属款式 (ownerType=creator) 须指定 creatorUserId");
  const doudianProductId = unified ? (input.doudianProductId?.trim() || cur?.doudianProductId) : optTrim(input.doudianProductId, cur?.doudianProductId);
  const next: StyleDoc = {
    ...(cur ?? {}), _id: skuCode, name: cfg.name, standardMin: cfg.standardMin, patternId: cfg.patternId, yarnBom: cfg.yarnBom,
    wasteRateBp, extraAccessoryCostFen, materialCostFen, yarnPoolAccrualFen: cfg.yarnPoolAccrualFen, craftFeeFen, weaverShipShareFen,
    riskClass: input.riskClass ?? cur?.riskClass ?? "core", ownerType, qcOwner: input.qcOwner ?? (dropCollab ? "reviewer_or_admin" : (cur?.qcOwner ?? "reviewer_or_admin")),
    royaltyFen: optFen(input.royaltyFen, dropCollab ? ZERO_FEN : (cur?.royaltyFen ?? ZERO_FEN)),
    creatorQcFeeFen: optFen(input.creatorQcFeeFen, dropCollab ? ZERO_FEN : (cur?.creatorQcFeeFen ?? ZERO_FEN)),
    trafficCommissionBp: input.trafficCommissionBp !== undefined ? (unified ? Math.max(0, Math.min(5000, Math.round(Number(input.trafficCommissionBp) || 0))) : input.trafficCommissionBp) : (dropCollab ? 0 : (cur?.trafficCommissionBp ?? 0)),
    requiresEnrollment: input.requiresEnrollment ?? cur?.requiresEnrollment ?? false, status, creatorUserId,
    tutorialVideoUrl: optTrim(input.tutorialVideoUrl, cur?.tutorialVideoUrl), licenseDocId: optTrim(input.licenseDocId, cur?.licenseDocId), doudianProductId,
    autoSyncDoudianStock: input.autoSyncDoudianStock !== undefined ? Boolean(input.autoSyncDoudianStock) : (cur?.autoSyncDoudianStock ?? (unified || doudianProductId ? true : undefined)),
  };
  if (input.enrollmentQuota !== undefined) next.enrollmentQuota = input.enrollmentQuota;
  if (input.enrollmentMinOrderCount !== undefined) next.enrollmentMinOrderCount = input.enrollmentMinOrderCount;
  if (input.isZeroProfitSku !== undefined) next.isZeroProfitSku = Boolean(input.isZeroProfitSku);
  if (input.customCraftBonusFen !== undefined) next.customCraftBonusFen = asNonNegativeFen(input.customCraftBonusFen);
  for (const k of ["creatorUserId", "tutorialVideoUrl", "licenseDocId", "doudianProductId"] as const) if (!next[k]) delete next[k];
  if (next.autoSyncDoudianStock === undefined) delete next.autoSyncDoudianStock;
  return next;
}
async function writeStyleWithLinkedTx(
  tx: TxDbAdapter,
  p: { skuCode: SkuCode; build: (cur: StyleDoc | null) => Promise<StyleDoc> | StyleDoc; customMode?: "cascade_inactive" | "sync" | "archive"; preserveCustPid?: boolean; preserveCustAutoSync?: boolean; candidateProductIds?: readonly ProductId[]; skipPriceBoundSku?: SkuCode; nowUtcMs?: number },
): Promise<{ style: StyleDoc; customStyle?: StyleDoc }> {
  const { skuCode } = p, cur = await tx.get<StyleDoc>(COLLECTIONS.STYLES, skuCode);
  const built = await p.build(cur);
  const style: StyleDoc = { ...built, ...(cur?.linkedProductIds ? { linkedProductIds: cur.linkedProductIds } : {}), catalogRevision: (cur?.catalogRevision ?? 0) + 1 };
  await tx.put(COLLECTIONS.STYLES, style);
  const custSku = !skuCode.endsWith("-CUST") ? asSkuCode(`${skuCode}-CUST`) : undefined;
  const offSkus = new Set<SkuCode>(style.status !== "active" ? [skuCode] : []), checkMap = new Map<SkuCode, StyleDoc>();
  if (style.status === "active" && p.skipPriceBoundSku !== skuCode) checkMap.set(skuCode, style);
  let customStyle: StyleDoc | undefined, curCust: StyleDoc | null = null;
  if (custSku && p.customMode) {
    curCust = await tx.get<StyleDoc>(COLLECTIONS.STYLES, custSku);
    if (p.customMode === "sync" || (p.customMode === "cascade_inactive" && style.status === "active" && curCust?.status === "active")) {
      const bonus = style.customCraftBonusFen ?? curCust?.customCraftBonusFen ?? ZERO_FEN;
      customStyle = { ...style, _id: custSku, name: `${style.name}（纯毛线直绣定制）`, craftFeeFen: addFen(style.craftFeeFen, bonus), customCraftBonusFen: bonus, catalogRevision: (curCust?.catalogRevision ?? 0) + 1 };
      if (curCust?.linkedProductIds) customStyle.linkedProductIds = curCust.linkedProductIds; else delete customStyle.linkedProductIds;
      if (p.preserveCustPid && curCust) { if (curCust.doudianProductId) customStyle.doudianProductId = curCust.doudianProductId; else delete customStyle.doudianProductId; }
      if (p.preserveCustAutoSync && curCust) { if (curCust.autoSyncDoudianStock !== undefined) customStyle.autoSyncDoudianStock = curCust.autoSyncDoudianStock; else delete customStyle.autoSyncDoudianStock; }
      await tx.put(COLLECTIONS.STYLES, customStyle);
      if (customStyle.status === "active") checkMap.set(custSku, customStyle);
      else offSkus.add(custSku);
    } else if (p.customMode === "archive" || style.status !== "active") {
      const targetStatus = p.customMode === "archive" ? "archived" : style.status;
      if (curCust && curCust.status !== targetStatus) await tx.put(COLLECTIONS.STYLES, { ...curCust, status: targetStatus, catalogRevision: (curCust.catalogRevision ?? 0) + 1 });
      offSkus.add(custSku);
    }
  }
  const allProdIds = [...new Set([...(p.candidateProductIds ?? []), ...(style.linkedProductIds ?? []), ...(curCust?.linkedProductIds ?? [])])];
  if (allProdIds.length > 0 && (offSkus.size > 0 || checkMap.size > 0)) {
    for (const prod of (await getManyByIds<ProductDoc>(tx, COLLECTIONS.PRODUCTS, allProdIds)).values()) {
      if (!prod.isOnSale) continue;
      if (offSkus.has(prod.skuCode)) await tx.put(COLLECTIONS.PRODUCTS, { ...prod, isOnSale: false, updatedAt: p.nowUtcMs ?? Date.now() });
      else { const st = checkMap.get(prod.skuCode); if (st) assertProductPriceBounds(st, prod.priceFen); }
    }
  }
  return { style, customStyle };
}
async function writeProductWithParityTx(
  tx: TxDbAdapter,
  input: Omit<UpsertProductInput, "saleType"> & { saleType?: "made_to_order" | "ready_stock" },
  opts: { prodId?: ProductId; defaultEtaText?: string; style?: StyleDoc; platformOverheadFen?: number | Fen; enforceDoudianLiveParity?: boolean; candidateProductIds: readonly ProductId[]; nowUtcMs: number },
): Promise<{ product: ProductDoc; style: StyleDoc }> {
  const { skuCode } = input, title = input.title.trim(), saleType = input.saleType ?? "made_to_order", priceFen = asPositiveFen(input.priceFen), { nowUtcMs } = opts;
  if (saleType !== "made_to_order" && saleType !== "ready_stock") vErr("参数 saleType 必须为 made_to_order 或 ready_stock");
  const forbidden = findForbiddenTitleWords(title);
  if (forbidden.length > 0) vErr(`商品标题包含违规/14+合规禁用词：${forbidden.join("、")}`);
  if (input.doudianPriceFen !== undefined && Number(asPositiveFen(input.doudianPriceFen)) !== Number(priceFen)) vErr(`双端同价拦截：小程序售价 (${priceFen} 分) 与抖店售价 (${input.doudianPriceFen} 分) 不一致`);
  const style = opts.style ?? (await tx.get<StyleDoc>(COLLECTIONS.STYLES, skuCode));
  if (!style) throw notFoundErr(`未找到关联款式主数据：${skuCode}`);
  const fallbackId = opts.prodId ?? deterministicProductId(skuCode, saleType);
  const allIds = [...new Set([...opts.candidateProductIds, ...(style.linkedProductIds ?? []), fallbackId])];
  const prodMap = await getManyByIds<ProductDoc>(tx, COLLECTIONS.PRODUCTS, allIds);
  let prodId = opts.prodId;
  if (!prodId) {
    const matched = [...prodMap.values()].filter((x) => x.skuCode === skuCode && x.saleType === saleType).sort((a, b) => Number(b.isOnSale) - Number(a.isOnSale) || Number(b._id === fallbackId) - Number(a._id === fallbackId) || a._id.localeCompare(b._id))[0];
    if (matched) prodId = matched._id;
    else if (!prodMap.has(fallbackId)) prodId = fallbackId;
    else {
      const hashedId = asProductId(`${fallbackId}_${crypto.createHash("sha256").update(skuCode).digest("hex").slice(0, 6)}`);
      prodId = !(prodMap.get(hashedId) ?? (await tx.get<ProductDoc>(COLLECTIONS.PRODUCTS, hashedId))) ? hashedId : newProductId();
    }
  }
  const cur = prodMap.get(prodId) ?? null, isOnSale = input.isOnSale ?? cur?.isOnSale ?? true, overhead = opts.platformOverheadFen ?? 0;
  if (isOnSale && style.status !== "active") vErr(`关联款式 ${skuCode} 当前状态为 ${style.status}，非启用款式禁止上架销售`);
  assertProductPriceBounds(style, priceFen, overhead);
  const liveSibs = [...prodMap.values()].filter((x) => x._id !== prodId && x.skuCode === skuCode && x.isOnSale);
  const diffSibs = liveSibs.filter((x) => Number(x.priceFen) !== Number(priceFen));
  const parityErr = (): never => vErr(`双端同价拦截：同款 ${skuCode} 已有在售商品 (${diffSibs[0]!._id}) 售价为 ${diffSibs[0]!.priceFen} 分，须保持一致`);
  if (isOnSale) {
    if (diffSibs.length > 0) {
      if (Boolean(cur?.isOnSale && cur.skuCode === skuCode && Number(cur.priceFen) !== Number(priceFen)) && diffSibs.every((x) => x.saleType !== saleType)) {
        for (const sib of diffSibs) await tx.put(COLLECTIONS.PRODUCTS, { ...sib, priceFen, updatedAt: nowUtcMs });
      } else parityErr();
    }
  } else {
    if ((opts.enforceDoudianLiveParity || input.doudianPriceFen !== undefined) && diffSibs.length > 0) parityErr();
    for (const sib of liveSibs) assertProductPriceBounds(style, sib.priceFen, overhead);
  }
  const defaultEta = opts.defaultEtaText ?? (saleType === "ready_stock" ? "现货 48 小时内发出" : "下单后 3–5 天内发出");
  const doc: ProductDoc = {
    _id: prodId, skuCode, saleType, title, priceFen, isOnSale, updatedAt: nowUtcMs,
    sortOrder: typeof input.sortOrder === "number" && Number.isInteger(input.sortOrder) ? input.sortOrder : (cur?.sortOrder ?? 10),
    buyerShipFeeFen: optFen(input.buyerShipFeeFen, cur?.buyerShipFeeFen ?? ZERO_FEN),
    coverFileIds: input.coverFileIds ?? cur?.coverFileIds ?? [], detailFileIds: input.detailFileIds ?? cur?.detailFileIds ?? [],
    etaText: input.etaText !== undefined ? (input.etaText.trim() || defaultEta) : (cur?.etaText ?? defaultEta),
  };
  await tx.put(COLLECTIONS.PRODUCTS, doc);
  const linkedProductIds = [...new Set([...[...prodMap.values()].filter((x) => x.skuCode === skuCode).map((x) => x._id), prodId])].sort();
  const nextStyle: StyleDoc = { ...style, linkedProductIds, catalogRevision: (style.catalogRevision ?? 0) + 1 };
  await tx.put(COLLECTIONS.STYLES, nextStyle);
  return { product: doc, style: nextStyle };
}
export async function upsertStyleWithBom(db: DbAdapter, input: UpsertStyleInput, nowUtcMs: number = Date.now()): Promise<StyleDoc> {
  const skuCode = input._id ?? input.skuCode ?? vErr("参数 skuCode 不能为空"), yarnBom = normalizeYarnBom(input.yarnBom, false);
  const candidateProductIds = await collectSkuProductCandidateIds(db, skuCode, true);
  return (await db.transaction((tx) => writeStyleWithLinkedTx(tx, {
    skuCode, customMode: "cascade_inactive", preserveCustPid: true, preserveCustAutoSync: true, candidateProductIds, nowUtcMs,
    build: async (cur) => {
      const patternDoc = await tx.get<PatternDoc>(COLLECTIONS.PATTERNS, input.patternId);
      if (!patternDoc) throw patNotFound(input.patternId);
      if (patternDoc.skuCode !== skuCode) vErr(`关联图解 ${input.patternId} 绑定款号 (${patternDoc.skuCode}) 与当前款号 (${skuCode}) 不一致`);
      const status = input.status ?? cur?.status ?? "active";
      if (status === "active" && patternDoc.status !== "approved") vErr(`上架款式关联的图解尚未审核通过：${input.patternId}`);
      const next = await resolveStyleDocTx(tx, cur, input, {
        skuCode, name: input.name.trim(), standardMin: input.standardMin, patternId: input.patternId, yarnBom,
        yarnPoolAccrualFen: asNonNegativeFen(input.yarnPoolAccrualFen), craftFeeFen: asPositiveFen(input.craftFeeFen),
        status, defaultShipShareFen: ZERO_FEN, requireActiveYarn: status !== "archived",
      });
      if (next.yarnPoolAccrualFen < next.materialCostFen) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `线材池计提(${next.yarnPoolAccrualFen}分)不得低于BOM核算材料成本(${next.materialCostFen}分)，严防线材池亏空`, { yarnPoolAccrualFen: next.yarnPoolAccrualFen, materialCostFen: next.materialCostFen });
      return next;
    },
  }))).style;
}
export async function bindStyleDoudianProduct(db: DbAdapter, params: { skuCode: SkuCode; doudianProductId?: string; autoSyncDoudianStock?: boolean }): Promise<StyleDoc> {
  const { skuCode } = params, nextPid = optTrim(params.doudianProductId), hasAutoSync = params.autoSyncDoudianStock !== undefined;
  if (params.doudianProductId === undefined && !hasAutoSync) vErr("至少需要提供 doudianProductId 或 autoSyncDoudianStock 之一");
  return (await db.transaction((tx) => writeStyleWithLinkedTx(tx, {
    skuCode, skipPriceBoundSku: skuCode,
    build: (cur) => {
      if (!cur) throw notFoundErr(`未找到款式主数据：${skuCode}`);
      const next: StyleDoc = { ...cur };
      if (params.doudianProductId !== undefined) { if (nextPid) next.doudianProductId = nextPid; else delete next.doudianProductId; }
      if (hasAutoSync) next.autoSyncDoudianStock = Boolean(params.autoSyncDoudianStock);
      else if (nextPid && cur.autoSyncDoudianStock === undefined) next.autoSyncDoudianStock = true;
      return next;
    },
  }))).style;
}
export async function upsertProduct(db: DbAdapter, input: UpsertProductInput, nowUtcMs: number = Date.now()): Promise<ProductDoc> {
  const prodId = input._id ?? newProductId(), candidateProductIds = await collectSkuProductCandidateIds(db, input.skuCode, false, prodId);
  return (await db.transaction((tx) => writeProductWithParityTx(tx, input, { prodId, candidateProductIds, nowUtcMs }))).product;
}
const buildBagStickerCsv = (codes: readonly string[], weaverNo: string, weaverId: string, batchId: string): string =>
  ["code,weaverNo,weaverId,batchId", ...codes.map((c) => [c, weaverNo, weaverId, batchId].map(escapeCsvCell).join(","))].join("\n");
export interface BagStickerBatchResult { batchId: string; weaverId: string; weaverNo: string; createdCount: number; skippedCount: number; codes: string[]; csvContent: string }
export async function generateBagStickerBatch(
  db: DbAdapter, params: { weaverId: UserId; batchId?: string; codes?: readonly string[]; qty?: number; nowUtcMs?: number },
): Promise<BagStickerBatchResult> {
  const { weaverId } = params, weaver = await db.get<UserDoc>(COLLECTIONS.USERS, weaverId);
  if (!weaver) throw notFoundErr(`织女不存在：${weaverId}`);
  const weaverNo = weaver.weaverNo ?? weaver._id;
  if (params.codes !== undefined) {
    const rawBatchId = params.batchId?.trim() ?? "";
    if (!rawBatchId || params.codes.length === 0) vErr("批次号与袋码列表不能为空");
    const batchId = asBagStickerBatchId(rawBatchId);
    if (params.codes.length > MAX_STICKER_BATCH_SIZE) vErr(`参数 codes 最多允许 ${MAX_STICKER_BATCH_SIZE} 项`);
    const uniqueCodes: string[] = [], seen = new Set<string>();
    let skippedCount = 0;
    for (const raw of params.codes) {
      const code = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
      if (!code) continue;
      if (seen.has(code)) { skippedCount++; continue; }
      seen.add(code); uniqueCodes.push(code);
    }
    if (uniqueCodes.length === 0) vErr("袋码列表中不含有效非空编码");
    const existingMap = await getManyByIds<BagStickerDoc>(db, COLLECTIONS.BAG_STICKERS, uniqueCodes.map(bagStickerId));
    const conflictingCodes: string[] = [], codesToInsert: string[] = [];
    for (const code of uniqueCodes) {
      const ex = existingMap.get(bagStickerId(code));
      if (!ex) codesToInsert.push(code); else if (ex.weaverId !== weaverId) conflictingCodes.push(code); else skippedCount++;
    }
    if (conflictingCodes.length > 0) throw casErr(`存在已归属其他织女的袋码，拒绝覆盖或静默跳过：${conflictingCodes.slice(0, 5).join(", ")}`, { conflictingCodes });
    let createdCount = 0;
    await runBounded(codesToInsert, STICKER_CONCURRENCY, async (code) => {
      const id = bagStickerId(code);
      if ((await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { _id: id, code, weaverId, batchId, status: "unused", version: 1 })).inserted) { createdCount++; return; }
      const raced = await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, id);
      if (raced && raced.weaverId !== weaverId) throw casErr(`袋码 ${code} 并发归属冲突（已归属其他织女）`);
      skippedCount++;
    });
    return { batchId, weaverId, weaverNo, createdCount, skippedCount, codes: uniqueCodes, csvContent: buildBagStickerCsv(uniqueCodes, weaverNo, weaverId, batchId) };
  }
  if (params.qty === undefined) vErr("请提供袋码列表 codes 或自动生成数量 qty (1-1000)");
  if (!Number.isSafeInteger(params.qty) || params.qty < 1 || params.qty > MAX_STICKER_BATCH_SIZE) vErr(`参数 qty 必须在 1 到 ${MAX_STICKER_BATCH_SIZE} 之间`);
  const qty = params.qty, yymmdd = formatCstCompactYmd(params.nowUtcMs ?? Date.now()).slice(2);
  const weaverPrefix = weaverNo.toUpperCase().replace(/[^A-Z0-9_-]/g, "") || "WVR";
  const batchId = asBagStickerBatchId(params.batchId?.trim() || `BAG_${yymmdd}_${weaverPrefix}_${crypto.randomBytes(2).toString("hex").toUpperCase()}`);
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
    throw casErr("自动生成袋码发生连续编号冲突，请重试");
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
    db.findWhere<SystemConfigDoc>(COLLECTIONS.CONFIG, { kind: BAG_REPLENISH_KIND }, (d) => d._id.startsWith(BAG_REPLENISH_PREFIX)),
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
export async function listWeaverUnusedBagStickers(db: DbAdapter, params: { weaverId: UserId; limit?: number }): Promise<{ weaverId: UserId; weaverNo: string; realName: string; unusedCount: number; items: Array<{ code: string; batchId: string }> }> {
  const { weaverId } = params, limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 50)));
  const [user, stickers] = await Promise.all([db.get<UserDoc>(COLLECTIONS.USERS, weaverId), db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId, status: "unused" })]);
  if (!user) throw notFoundErr(`织女不存在 (${weaverId})`);
  const sorted = [...stickers].sort((a, b) => a.code.localeCompare(b.code));
  return { weaverId, weaverNo: user.weaverNo ?? weaverId, realName: user.realName || user.nickname || user.weaverNo || weaverId, unusedCount: sorted.length, items: sorted.slice(0, limit).map((s) => ({ code: s.code, batchId: s.batchId })) };
}
async function buildBagStickerReplenishReplay(db: DbAdapter, p: { weaverId: UserId; weaverNo: string; mode: "solo" | "yarn"; qty: number; batchId: string }) {
  const [batchStickers, unusedStickers] = await Promise.all([
    db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: p.weaverId, batchId: p.batchId }),
    db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: p.weaverId, status: "unused" }),
  ]);
  const codes = batchStickers.map((s) => s.code).sort((a, b) => a.localeCompare(b));
  return { ...p, status: "sent" as const, createdCount: codes.length, remainingCountAfter: unusedStickers.length, codes, csvContent: buildBagStickerCsv(codes, p.weaverNo, p.weaverId, p.batchId), idempotentReplay: true };
}
const shaHex = (s: string, len: number): string => crypto.createHash("sha256").update(s).digest("hex").slice(0, len).toUpperCase();
const buildDeterministicReplenishCodes = (prefix: string, weaverId: string, batchId: string, qty: number): string[] => {
  const tag = shaHex(`${weaverId}:${batchId}`, 8);
  return Array.from({ length: qty }, (_, i) => `${prefix}-R${tag}-${String(i + 1).padStart(3, "0")}`);
};
function isReplenishClaimable(doc: SystemConfigDoc, now: number): boolean {
  if (readConfigValue<string | undefined>(doc, "batchId", undefined)) return false;
  if (readConfigValue<boolean>(doc, "inFlight", true) === false) return true;
  const exp = readConfigValue<number | undefined>(doc, "inFlightExpiresAt", undefined);
  if (typeof exp === "number" && Number.isFinite(exp) && exp > 0) return exp <= now;
  return now - (typeof doc.updatedAt === "number" && Number.isFinite(doc.updatedAt) ? doc.updatedAt : 0) >= BAG_REPLENISH_INFLIGHT_TTL_MS;
}
export async function recordBagStickerReplenishment(
  db: DbAdapter, params: { weaverId: UserId; mode: "solo" | "yarn"; qty?: number; note?: string; batchId?: string; idempotencyKey?: string; operatorId: string; nowUtcMs?: number },
): Promise<{ weaverId: UserId; weaverNo: string; mode: "solo" | "yarn"; qty: number; status: "sent"; batchId: string; createdCount: number; remainingCountAfter: number; codes: string[]; csvContent: string; idempotentReplay?: boolean }> {
  const now = params.nowUtcMs ?? Date.now(), { weaverId, mode } = params;
  const qty = params.qty ?? DEFAULT_SETTINGS_VALUES.bagStickers.defaultReplenishQty;
  const customNote = params.note?.trim() || undefined, explicitBatchId = params.batchId?.trim() || undefined, idempotencyKey = params.idempotencyKey?.trim() || undefined;
  const weaver = await db.get<UserDoc>(COLLECTIONS.USERS, weaverId);
  if (!weaver || weaver.funnelStage !== "approved" || weaver.exitStatus === "exited") vErr("仅可为正式在岗织女登记袋码补寄");
  if (!Number.isSafeInteger(qty) || qty < 1 || qty > MAX_STICKER_BATCH_SIZE) vErr(`参数 qty 必须在 1 到 ${MAX_STICKER_BATCH_SIZE} 之间`);
  const weaverNo = weaver.weaverNo ?? weaver._id;
  const idemDocId = idempotencyKey ? `${BAG_REPLENISH_PREFIX}idem:${idempotencyKey}` : explicitBatchId ? `${BAG_REPLENISH_PREFIX}batch:${explicitBatchId}` : undefined;
  const dupErr = (msg: string) => new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, msg);
  const readStr = (doc: SystemConfigDoc | null, key: string) => readConfigValue<string | undefined>(doc, key, undefined);
  const mkCfgDoc = (_id: string, kind: string, value: Record<string, unknown>, top: Record<string, unknown> = value): SystemConfigDoc =>
    ({ _id, kind, ...top, value, updatedBy: params.operatorId, updatedAt: now });
  const tryReplay = (doc: SystemConfigDoc | null) => {
    const doneBatchId = readStr(doc, "batchId");
    if (!doc || !doneBatchId) return null;
    if (readStr(doc, "weaverId") !== weaverId) throw dupErr("幂等键已绑定其他织女，请勿复用");
    return buildBagStickerReplenishReplay(db, { weaverId, weaverNo, mode: readConfigValue<"solo" | "yarn">(doc, "mode", mode), qty: readConfigValue<number>(doc, "qty", qty), batchId: doneBatchId });
  };
  let plannedBatchId = explicitBatchId ?? (idempotencyKey ? `BAG_IDEM_${shaHex(`${weaverId}:${idempotencyKey}`, 10)}` : undefined);
  let codePrefix = weaverNo.toUpperCase().replace(/[^A-Z0-9_-]/g, "") || "WVR", leaseToken: string | undefined;
  const isMyLease = (cur: SystemConfigDoc) => !readStr(cur, "batchId") && readStr(cur, "leaseToken") === leaseToken;
  const claimVal = (inFlightBatchId: string | undefined) => ({ weaverId, mode, qty, inFlight: true, inFlightBatchId, inFlightCodePrefix: codePrefix, leaseToken, inFlightExpiresAt: now + BAG_REPLENISH_INFLIGHT_TTL_MS });
  const mkRec = (batchId: string, wNo: string, remBefore: number, remAfter: number, codeLen: number): BagStickerReplenishRecord => ({
    weaverId, weaverNo: wNo, mode, qty, batchId, ...(idempotencyKey ? { idempotencyKey } : {}), remainingBefore: remBefore, unusedCountAfter: remAfter, replenishedAt: now, operatorId: params.operatorId,
    note: customNote ?? `${mode === "yarn" ? "随本周毛线合并" : "异地独立"}补寄 ${codeLen} 枚（批次 ${batchId}）`,
  });
  const finalizeTx = async (rec: BagStickerReplenishRecord) => {
    const latestDoc = mkCfgDoc(`${BAG_REPLENISH_PREFIX}${weaverId}`, BAG_REPLENISH_KIND, { ...rec });
    if (!(idemDocId && leaseToken)) { await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, latestDoc); return null; }
    const fin = await db.transaction(async (tx) => {
      const saved = await tx.atomicUpdate<SystemConfigDoc>(COLLECTIONS.CONFIG, idemDocId, isMyLease, () => mkCfgDoc(idemDocId, BAG_REPLENISH_IDEM_KIND, { ...rec }));
      if (!saved.updated) return { ok: false as const, doc: saved.doc };
      await tx.put<SystemConfigDoc>(COLLECTIONS.CONFIG, latestDoc);
      return { ok: true as const, doc: saved.doc };
    });
    return fin.ok ? null : (tryReplay(fin.doc) ?? (() => { throw dupErr("袋码补寄租约已被接管，请勿重复提交"); })());
  };
  if (idemDocId) {
    const existingReplay = tryReplay(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, idemDocId));
    if (existingReplay) return existingReplay;
    leaseToken = crypto.randomBytes(8).toString("hex");
    if (!(await db.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, mkCfgDoc(idemDocId, BAG_REPLENISH_IDEM_KIND, claimVal(plannedBatchId), { weaverId, mode, qty }))).inserted) {
      let mismatch = false;
      const takeover = await db.atomicUpdate<SystemConfigDoc>(
        COLLECTIONS.CONFIG, idemDocId,
        (cur) => {
          const curW = readStr(cur, "weaverId"), curQ = readConfigValue<number | undefined>(cur, "qty", undefined), curM = readStr(cur, "mode"), curB = readStr(cur, "inFlightBatchId");
          if (curW !== weaverId || (typeof curQ === "number" && curQ !== qty) || (curM && curM !== mode) || (explicitBatchId && curB && curB !== explicitBatchId)) { mismatch = true; return false; }
          return isReplenishClaimable(cur, now);
        },
        (cur) => {
          plannedBatchId = readStr(cur, "inFlightBatchId") ?? plannedBatchId;
          codePrefix = readStr(cur, "inFlightCodePrefix") ?? codePrefix;
          return mkCfgDoc(idemDocId, BAG_REPLENISH_IDEM_KIND, claimVal(plannedBatchId), { weaverId, mode, qty });
        },
      );
      if (!takeover.updated) {
        if (mismatch) throw dupErr("幂等键参数与原请求不一致，请勿复用");
        return (await tryReplay(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, idemDocId))) ?? (() => { throw dupErr("袋码补寄请求正在处理中，请勿重复提交"); })();
      }
    }
  } else {
    const prevDoc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `${BAG_REPLENISH_PREFIX}${weaverId}`);
    const prevBatchId = readStr(prevDoc, "batchId"), prevRepAt = readConfigValue<number | undefined>(prevDoc, "replenishedAt", undefined);
    if (prevBatchId && readStr(prevDoc, "mode") === mode && readConfigValue<number | undefined>(prevDoc, "qty", undefined) === qty && typeof prevRepAt === "number" && Math.abs(now - prevRepAt) <= BAG_REPLENISH_RAPID_DEDUP_MS) {
      return buildBagStickerReplenishReplay(db, { weaverId, weaverNo, mode, qty, batchId: prevBatchId });
    }
  }
  const detCodes = idemDocId && plannedBatchId ? buildDeterministicReplenishCodes(codePrefix, weaverId, plannedBatchId, qty) : undefined;
  if (explicitBatchId) {
    const existing = await db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId, batchId: explicitBatchId });
    const detSet = detCodes ? new Set(detCodes) : null;
    if (existing.length > 0 && (existing.length >= qty || !detSet || existing.some((s) => !detSet.has(s.code)))) {
      const replay = await buildBagStickerReplenishReplay(db, { weaverId, weaverNo, mode, qty, batchId: explicitBatchId });
      const raced = await finalizeTx(mkRec(explicitBatchId, weaverNo, Math.max(0, replay.remainingCountAfter - replay.codes.length), replay.remainingCountAfter, replay.codes.length));
      return raced ?? replay;
    }
  }
  let batch: BagStickerBatchResult;
  const remainingBefore = (await db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId, status: "unused" })).length;
  try {
    batch = await generateBagStickerBatch(db, { weaverId, qty, ...(plannedBatchId ? { batchId: plannedBatchId } : {}), ...(detCodes ? { codes: detCodes } : {}), nowUtcMs: now });
  } catch (err) {
    if (idemDocId && leaseToken) {
      const rel = await db.atomicUpdate<SystemConfigDoc>(COLLECTIONS.CONFIG, idemDocId, isMyLease, (cur) => ({ ...cur, value: { weaverId, mode, qty, inFlight: false, inFlightBatchId: plannedBatchId, inFlightCodePrefix: codePrefix }, updatedBy: params.operatorId, updatedAt: now }))
        .catch((rmErr: unknown) => { console.warn("[cloud:catalogAdmin] release idemDoc failed:", idemDocId, rmErr instanceof Error ? rmErr.message : String(rmErr)); return null; });
      if (rel && !rel.updated) console.warn("[cloud:catalogAdmin] release idemDoc skipped (lease changed):", idemDocId);
    }
    throw err;
  }
  const remainingCountAfter = remainingBefore + batch.createdCount;
  const raced = await finalizeTx(mkRec(batch.batchId, batch.weaverNo, remainingBefore, remainingCountAfter, batch.codes.length));
  if (raced) return raced;
  const isFullReplay = Boolean(detCodes && batch.codes.length === qty && batch.skippedCount === qty);
  return { weaverId, weaverNo: batch.weaverNo, mode, qty, status: "sent", batchId: batch.batchId, createdCount: isFullReplay ? batch.codes.length : batch.createdCount, remainingCountAfter, codes: batch.codes, csvContent: batch.csvContent, ...(isFullReplay ? { idempotentReplay: true } : {}) };
}
export const upsertSystemConfig = (db: DbAdapter, k: string, v: Record<string, unknown>, u: string, n = Date.now()) =>
  k.trim().startsWith(PHONE_LOCK_PREFIX) ? denyCfgKey() : mergeSystemConfig(db, k, v, n, undefined, u, { ordinaryOnly: true });
export async function getSystemConfig(db: DbAdapter, key: string): Promise<SystemConfigDoc | null> {
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!cleanKey) return null;
  if (isHardProtectedConfigKey(cleanKey) || cleanKey.startsWith(PHONE_LOCK_PREFIX)) throw new AppError(ERROR_CODES.FORBIDDEN, CFG_PROTECTED_MSG);
  return db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, cleanKey);
}
export async function reassignManualHoldPackage(
  db: DbAdapter, params: { packageId: PackageId; targetWeaverId?: UserId; logisticsPort?: Pick<LogisticsPort, "cancelPickup">; nowUtcMs?: number },
): Promise<{ package: OrderPackageDoc; offer?: DispatchOfferDoc }> {
  const now = params.nowUtcMs ?? Date.now();
  const [pkg, targetWeaver] = await Promise.all([db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId), params.targetWeaverId ? db.get<UserDoc>(COLLECTIONS.USERS, params.targetWeaverId) : Promise.resolve(null)]);
  if (!pkg) throw pkgNotFound(params.packageId);
  if (pkg.status !== "manual_hold") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `仅 manual_hold 状态包裹可执行异常改派（当前：${pkg.status}）`);
  if (hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹处于售后/退款冻结中，禁止改派或重入派单池");
  const uniquePkgSkus = [...new Set(pkg.itemsSnapshot.map((i) => i.skuCode).filter(Boolean))];
  const restockStyleMap = uniquePkgSkus.length > 0 ? await getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniquePkgSkus.map((s) => asSkuCode(s))) : new Map<string, StyleDoc>();
  if (params.targetWeaverId) {
    if (!targetWeaver || targetWeaver.funnelStage !== "approved") vErr("目标织女不存在或尚未通过准入转正");
    assertNotSelfOrder(pkg.buyerUserId, targetWeaver._id);
    const requiredEnrollmentSkus = uniquePkgSkus.filter((sku) => restockStyleMap.get(sku)?.requiresEnrollment);
    let certifiedStyleCodes: Set<string> | undefined;
    if (requiredEnrollmentSkus.length > 0) {
      const enrollMap = await getManyByIds<StyleEnrollmentDoc>(db, COLLECTIONS.STYLE_ENROLLMENTS, requiredEnrollmentSkus.map((sku) => styleEnrollmentId(sku, targetWeaver._id)));
      certifiedStyleCodes = new Set(requiredEnrollmentSkus.filter((sku) => enrollMap.get(styleEnrollmentId(sku, targetWeaver._id))?.status === "certified"));
    }
    const detail = evaluateWeaverPackageEligibility(targetWeaver, pkg, { nowUtcMs: now, certifiedStyleCodes, requiredEnrollmentSkus });
    if (!detail.eligible) throw new AppError(ERROR_CODES.VALIDATION_ERROR, detail.reason ? INELIGIBLE_REASON_MESSAGES[detail.reason] : "目标织女当前不符合派单条件", { targetWeaverId: targetWeaver._id, reason: detail.reason });
  }
  const orderSet = new Set<string>(pkg.orderIds), matchesReservation = (r: WeaverStockDoc["reservations"][number]) => orderSet.has(r.orderId) || r.packageId === pkg._id;
  const [matchingStockDocs, existingShip, approvedQcReviews] = await Promise.all([
    db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { reservedQty: { $gt: 0 } }, (d) => d.reservations.some(matchesReservation)),
    pkg.assignedWeaverId ? db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)) : Promise.resolve(null),
    pkg.assignedWeaverId ? db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: pkg._id, scene: "shipment_qc", status: { $in: ["approved", "archived_skip"] } }, undefined, { limit: 1 }) : Promise.resolve([] as PhotoReviewDoc[]),
  ]);
  const stockDocIdsToRelease = [...new Set([...(pkg.reservedStockDocId ? [pkg.reservedStockDocId] : []), ...matchingStockDocs.map((d) => d._id)])];
  const hasFinishedPhysicalItem = Boolean(pkg.assignedWeaverId && (pkg.isReadyStockReuse || pkg.bagQrCode || existingShip || approvedQcReviews.length > 0));
  let cancelledPickupTaskId: string | undefined, cancelledPickupOrderId: string | undefined;
  const txResult = await db.transaction(async (tx): Promise<{ package: OrderPackageDoc; offer?: DispatchOfferDoc }> => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg || freshPkg.status !== "manual_hold") throw new AppError(ERROR_CODES.CAS_CONFLICT, PKG_CONFLICT_MSG);
    if (hasActiveAftersaleFreeze(freshPkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹处于售后/退款冻结中，禁止改派或重入派单池");
    await revokePackageActiveOfferTx(tx, freshPkg._id, "cancelled", now, { expectedAttemptNo: freshPkg.attemptCount, includeAccepted: true, strictConflictMsg: "历史派单邀约取消冲突" });
    const resetPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "waiting_dispatch", {
      ...(!targetWeaver ? { lastManualResetAttempt: freshPkg.attemptCount } : {}), assignedWeaverId: undefined, queueSeq: undefined, bagQrCode: undefined, isReadyStockReuse: false, reservedStockDocId: undefined, preHoldStatus: undefined, pendingRiskHoldReason: undefined, dispatchableAt: now,
    }, now, PKG_CONFLICT_MSG);
    const cancelRes = await cancelPackageShipmentAndStickerTx(tx, pkg, now);
    cancelledPickupTaskId = cancelRes.cancelledTaskId; cancelledPickupOrderId = cancelRes.cancelledOrderId;
    const releaseRes = await releaseReservationsByDocIdsTx(tx, stockDocIdsToRelease, matchesReservation, now);
    if (hasFinishedPhysicalItem && releaseRes.releasedUnits === 0) {
      await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, restockStyleMap.get(it.skuCode)), now);
    }
    if (!targetWeaver) return { package: resetPkg };
    const nextAttempt = freshPkg.attemptCount + 1;
    const offerDoc: DispatchOfferDoc = { _id: dispatchOfferId(freshPkg._id, nextAttempt), packageId: freshPkg._id, attemptNo: nextAttempt, weaverId: targetWeaver._id, matchTier: "national", status: "pending", offeredAt: now, expireAt: now + HOUR_MS, yarnAvailabilityConfirmed: false, version: 1 };
    if (!(await tx.insert(COLLECTIONS.DISPATCH_OFFERS, offerDoc)).inserted) throw casErr("改派邀约编号冲突，请刷新重试");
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
export async function releaseManualHoldPackage(db: DbAdapter, params: { packageId: PackageId; adminUserId?: string; reason?: string; nowUtcMs?: number }): Promise<{ package: OrderPackageDoc }> {
  const now = params.nowUtcMs ?? Date.now();
  const cleanNote = (params.reason ?? "").trim() || `已由 ${params.adminUserId ?? "admin"} 人工核实放行`;
  const candidateReviewIds = (await db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: params.packageId, scene: "shipment_qc", status: { $in: ["pending", "needs_admin", "approved", "archived_skip"] } })).map((r) => r._id);
  let compactWeaverId: string | undefined;
  const released = await db.transaction(async (tx) => {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
    if (!pkg) throw pkgNotFound(params.packageId);
    if (pkg.status !== "manual_hold") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `仅 manual_hold 状态包裹可执行原位放行（当前：${pkg.status}）`);
    if (hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹处于售后/退款冻结中，请先解除售后冻结后再放行");
    const [ship, liveReviews] = await Promise.all([
      tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)),
      candidateReviewIds.length > 0 ? Promise.all(candidateReviewIds.map((id) => tx.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, id))) : Promise.resolve([] as Array<PhotoReviewDoc | null>),
    ]);
    const hasOpenQc = liveReviews.some((r) => r !== null && (r.status === "pending" || r.status === "needs_admin"));
    const hasApprovedQc = liveReviews.some((r) => r !== null && (r.status === "approved" || r.status === "archived_skip"));
    let targetStatus: DirectTransitionTarget<typeof COLLECTIONS.ORDER_PACKAGES>;
    if (pkg.preHoldStatus && pkg.preHoldStatus !== "cancelled_full" && pkg.preHoldStatus !== "cancelled_made" && canTransition(ORDER_PACKAGE_STATUS_SPEC, "manual_hold", pkg.preHoldStatus)) {
      if (pkg.preHoldStatus === "ready_to_ship" && (!pkg.assignedWeaverId || !pkg.bagQrCode || ship?.status === "cancelled")) {
        targetStatus = pkg.assignedWeaverId ? "awaiting_seal" : "waiting_dispatch";
      } else if (pkg.preHoldStatus === "photo_review") {
        targetStatus = !pkg.assignedWeaverId ? "waiting_dispatch" : hasOpenQc ? "photo_review" : "making";
      } else if (pkg.preHoldStatus === "offered" || ((pkg.preHoldStatus === "awaiting_seal" || pkg.preHoldStatus === "making") && !pkg.assignedWeaverId)) {
        targetStatus = "waiting_dispatch";
      } else {
        targetStatus = pkg.preHoldStatus;
      }
    } else if (pkg.assignedWeaverId && pkg.bagQrCode && ship && ship.status !== "cancelled") targetStatus = "ready_to_ship";
    else if (pkg.assignedWeaverId && (hasApprovedQc || ship?.status === "cancelled")) targetStatus = "awaiting_seal";
    else if (pkg.assignedWeaverId && pkg.acceptedAt) targetStatus = "making";
    else targetStatus = "waiting_dispatch";
    if (targetStatus === "making" && pkg.assignedWeaverId) compactWeaverId = pkg.assignedWeaverId;
    return mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, targetStatus, { preHoldStatus: undefined, pendingRiskHoldReason: undefined, aftersaleNote: cleanNote, ...(targetStatus === "waiting_dispatch" ? { dispatchableAt: Math.min(pkg.dispatchableAt, now) } : {}) }, now, "包裹原位放行并发冲突，请刷新重试");
  });
  if (compactWeaverId) await compactWeaverQueue(db, compactWeaverId, now);
  return { package: released };
}
const findLock1InFlightDouyinPackages = (db: DbAdapter, userId: string): Promise<OrderPackageDoc[]> =>
  db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: userId, channel: "douyin_online", status: { $in: LOCK1_IN_FLIGHT_DOUYIN_STATUSES } });
async function assertLock1ZeroInFlightDouyin(db: DbAdapter, userId: string, actionLabel: string): Promise<void> {
  const inFlight = await findLock1InFlightDouyinPackages(db, userId);
  if (inFlight.length > 0) throw stateErr(`锁 1 拦截：该织女仍有 ${inFlight.length} 笔在途或挂起抖店包裹，严禁${actionLabel}`, { inFlightPackageIds: inFlight.map((p) => p._id) });
}
async function loadApprovedWeaver(db: DbAdapter, userId: UserId, errMsg: string): Promise<UserDoc> {
  const user = await db.get<UserDoc>(COLLECTIONS.USERS, userId);
  if (!user || user.funnelStage !== "approved") vErr(errMsg);
  return user;
}
async function updateApprovedWeaver(db: DbAdapter, userId: UserId, guard: (u: UserDoc) => boolean, patch: (u: UserDoc) => UserFieldPatch, now: number, conflictMsg: string): Promise<UserDoc> {
  const upd = await patchUserFieldsAtomic(db, userId, patch, { guard, nowUtcMs: now });
  if (!upd.updated || !upd.doc) throw casErr(conflictMsg);
  return upd.doc;
}
async function assertShopSlotAvailable(db: DbAdapter, shopId: string, userId: UserId): Promise<void> {
  const occupied = await countOccupiedDoudianShopSlots(db, shopId, userId);
  if (occupied >= MAX_DOUDIAN_SHOP_ACTIVE_SLOTS) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `抖店 ${shopId} 活跃地址槽位已满 (${MAX_DOUDIAN_SHOP_ACTIVE_SLOTS})`, { doudianShopId: shopId, occupiedSlots: occupied });
}
async function assertDoudianLiveSlotReady(db: DbAdapter, user: UserDoc, shopId: string, primaryAddr: AddressDoc | null): Promise<void> {
  assertNotExiting(user);
  if ((user.shippingMode ?? "auto_pickup") !== "auto_pickup") vErr("抖店 live 池仅支持上门取件 (auto_pickup)");
  if (!primaryAddr) vErr("织女尚未登记默认发件地址 (weaver_send)");
  await assertShopSlotAvailable(db, shopId, user._id);
}
const buildDoudianAlias = (user: UserDoc, shopId: string, primaryAddr: AddressDoc | null, fallbackCarrierTag?: string): string =>
  formatDoudianAddressAlias({ shopId, weaverNo: user.weaverNo ?? user._id, realName: user.realName || primaryAddr?.contactName || user.nickname || "织女", fallbackCarrierTag });
export async function promoteWeaverPoolService(db: DbAdapter, params: { userId: UserId; pool: "live" | "mp"; doudianShopId?: string; markSynced?: boolean; now?: number }): Promise<UserDoc> {
  const now = params.now ?? Date.now(), { userId, pool } = params;
  const user = await loadApprovedWeaver(db, userId, "织女尚未通过准入漏斗，不可切换排产池");
  assertNotExiting(user);
  if (pool === "live") {
    const primaryAddr = await resolveDefaultWeaverSendAddress(db, user), targetShop = normalizeDoudianShopId(params.doudianShopId ?? user.doudianShopId);
    const shopSwitched = user.pool === "live" && normalizeDoudianShopId(user.doudianShopId) !== targetShop;
    if (shopSwitched) await assertLock1ZeroInFlightDouyin(db, userId, "切换抖店店铺");
    await assertDoudianLiveSlotReady(db, user, targetShop, primaryAddr);
    return updateApprovedWeaver(db, userId, (u) => u.funnelStage === "approved" && !isExitingOrExited(u) && (shopSwitched || u.pool !== "live" || normalizeDoudianShopId(u.doudianShopId) === targetShop), (u) => {
      const nextSync: DoudianAddrSyncState = params.markSynced || (u.pool === "live" && normalizeDoudianShopId(u.doudianShopId) === targetShop && u.doudianAddrSyncState === "synced") ? "synced" : "pending_sync";
      return { pool: "live", doudianShopId: targetShop, doudianAddrSyncState: nextSync, ...(nextSync === "synced" ? { doudianAddressDeletedAt: undefined } : {}), doudianAddressAlias: buildDoudianAlias(u, targetShop, primaryAddr, u.fallbackCarrierTag) };
    }, now, "切换抖店 live 池状态并发冲突，请重试");
  }
  const wasLive = user.pool === "live";
  if (wasLive) await assertLock1ZeroInFlightDouyin(db, userId, "移出抖店 live 池");
  return updateApprovedWeaver(db, userId, (u) => u.funnelStage === "approved" && !isExitingOrExited(u) && (wasLive || u.pool !== "live"), (u) => ({
    pool: "mp", ...(u.doudianAddrSyncState && u.doudianAddrSyncState !== "cold_evicted" && u.doudianAddrSyncState !== "retired" ? { doudianAddrSyncState: "cold_evicted" as const } : {}),
  }), now, "切换小程序 mp 池状态并发冲突，请重试");
}
export async function syncWeaverDoudianAddressService(db: DbAdapter, params: { userId: UserId; state: DoudianAddrSyncState; doudianShopId?: string; fallbackCarrierTag?: string; markAddressDeleted?: boolean; now?: number }): Promise<UserDoc> {
  const now = params.now ?? Date.now(), { userId, state } = params;
  let lock1Verified = state === "cold_evicted" || state === "retired";
  if (lock1Verified) await assertLock1ZeroInFlightDouyin(db, userId, "删除抖店地址或冷降级");
  const rawUser = await db.get<UserDoc>(COLLECTIONS.USERS, userId);
  const canUpdateRetiredExited = state === "retired" && rawUser?.doudianAddrSyncState === "retired";
  const existingUser = canUpdateRetiredExited && rawUser ? rawUser : await loadApprovedWeaver(db, userId, "织女尚未通过准入漏斗，无法同步抖店地址态");
  const primaryAddr = await resolveDefaultWeaverSendAddress(db, existingUser), resolvedShop = normalizeDoudianShopId(params.doudianShopId ?? existingUser.doudianShopId);
  const shopSwitched = existingUser.pool === "live" && normalizeDoudianShopId(existingUser.doudianShopId) !== resolvedShop;
  const syncDowngraded = existingUser.pool === "live" && existingUser.doudianAddrSyncState === "synced" && state !== "synced";
  if (!lock1Verified && (shopSwitched || syncDowngraded)) { await assertLock1ZeroInFlightDouyin(db, userId, "切换抖店店铺或降级地址同步态"); lock1Verified = true; }
  if (state === "synced") await assertDoudianLiveSlotReady(db, existingUser, resolvedShop, primaryAddr);
  const deletedAtPatch = (state === "cold_evicted" || state === "retired") && params.markAddressDeleted ? { doudianAddressDeletedAt: now } : state === "synced" ? { doudianAddressDeletedAt: undefined } : {};
  const nextPool = state === "synced" ? "live" : (state === "cold_evicted" || state === "retired") ? "mp" : undefined;
  return updateApprovedWeaver(db, userId, (u) => (u.funnelStage === "approved" || (state === "retired" && u.doudianAddrSyncState === "retired")) && (lock1Verified || u.pool !== "live" || ((params.doudianShopId === undefined || normalizeDoudianShopId(u.doudianShopId) === resolvedShop) && !(u.doudianAddrSyncState === "synced" && state !== "synced"))), (u) => {
    const liveShop = params.doudianShopId !== undefined ? resolvedShop : normalizeDoudianShopId(u.doudianShopId);
    const resolvedFallbackTag = params.fallbackCarrierTag !== undefined ? params.fallbackCarrierTag.trim() || undefined : u.fallbackCarrierTag;
    return { ...(nextPool ? { pool: nextPool } : {}), doudianShopId: liveShop, doudianAddrSyncState: state, doudianAddressAlias: buildDoudianAlias(u, liveShop, primaryAddr, resolvedFallbackTag), fallbackCarrierTag: resolvedFallbackTag, ...deletedAtPatch };
  }, now, "抖店地址态更新冲突，请重试");
}
export async function checkWeaverAddressDeletePreflight(db: DbAdapter, params: { userId: UserId; doudianShopId?: string; allowDirtyAddressReplace?: boolean }) {
  const { userId } = params;
  const [user, inFlight, cancelledPkgs] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, userId),
    findLock1InFlightDouyinPackages(db, userId),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: userId, channel: "douyin_online", status: { $in: PACKAGE_STATUS_GROUPS.CANCELLED } }),
  ]);
  const inFlightByStatus: Record<string, number> = {}, shopSet = new Set<string>();
  for (const p of inFlight) { inFlightByStatus[p.status] = (inFlightByStatus[p.status] ?? 0) + 1; shopSet.add(normalizeDoudianShopId(p.doudianShopId)); }
  const filterDirty = Boolean(params.allowDirtyAddressReplace && user?.doudianAddrSyncState === "dirty_addr_changed" && inFlight.length > 0);
  const shipIds = [...new Set([...(filterDirty ? inFlight : []), ...cancelledPkgs].map((p) => shipmentId(p._id)))];
  const shipMap = shipIds.length > 0 ? await getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, shipIds) : new Map<string, ShipmentDoc>();
  let blockingPackages = filterDirty ? inFlight.filter((p) => shipMap.get(shipmentId(p._id))?.status === "pickup_scheduled") : inFlight;
  for (const cp of cancelledPkgs) {
    if (shipMap.get(shipmentId(cp._id))?.status === "pickup_scheduled") {
      blockingPackages = [...blockingPackages, cp];
      inFlightByStatus[cp.status] = (inFlightByStatus[cp.status] ?? 0) + 1;
      shopSet.add(normalizeDoudianShopId(cp.doudianShopId));
    }
  }
  return { userId, userExists: Boolean(user), canDelete: Boolean(user) && blockingPackages.length === 0, ...(user?.doudianAddrSyncState ? { doudianAddrSyncState: user.doudianAddrSyncState } : {}), inFlightPackageIds: blockingPackages.map((p) => p._id), inFlightByStatus, blockingShopIds: [...shopSet] };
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
  skuCode: SkuCode; name?: string; title: string; patternId: PatternId; standardMin?: number; yarnBom?: YarnBomEntry[];
  wasteRateBp?: number; extraAccessoryCostFen?: number | Fen; craftFeeFen: number | Fen; yarnPoolAccrualFen: number | Fen;
  weaverShipShareFen?: number | Fen; platformOverheadFen?: number | Fen; priceFen: number | Fen; buyerShipFeeFen?: number | Fen;
  saleType?: "made_to_order" | "ready_stock"; shipMode?: DoudianShipMode; enableCustomEmbroiderySku?: boolean; customEmbroideryExtraFen?: number | Fen;
  coverFileIds?: string[]; detailFileIds?: string[]; mainImagePaths?: string[]; detailImagePaths?: string[];
  etaText?: string; sortOrder?: number; isOnSale?: boolean; productId?: ProductId; templateProductId?: string; leafCategoryId?: string;
  publishAction?: DoudianPublishAction; riskClass?: "core" | "trial"; requiresEnrollment?: boolean; doudianProductId?: string;
  autoSyncDoudianStock?: boolean; isZeroProfitSku?: boolean; customCraftBonusFen?: number | Fen;
  isCreatorCollab?: boolean; creatorName?: string; royaltyFen?: number | Fen; creatorQcFeeFen?: number | Fen; trafficCommissionBp?: number;
  applicableAge?: string; doudianPriceFen?: number | Fen;
}
export interface PublishUnifiedCatalogItemResult { style: StyleDoc; customStyle?: StyleDoc; product: ProductDoc; patternId: string; doudianDraftSpec: DoudianListingDraftSpec; warnings: string[] }
export async function publishUnifiedCatalogItem(db: DbAdapter, input: PublishUnifiedCatalogItemInput, nowUtcMs: number = Date.now()): Promise<PublishUnifiedCatalogItemResult> {
  const { skuCode, patternId } = input, title = input.title.trim(), saleType = input.saleType ?? "made_to_order";
  const craftFeeFen = asPositiveFen(input.craftFeeFen), yarnPoolAccrualFen = asNonNegativeFen(input.yarnPoolAccrualFen), priceFen = asPositiveFen(input.priceFen);
  const enableCustom = Boolean(input.enableCustomEmbroiderySku), custSkuCode = asSkuCode(`${skuCode}-CUST`);
  const shipMode: DoudianShipMode = input.shipMode ?? (saleType === "ready_stock" ? { kind: "spot", hours: 48 } : { kind: "presale", days: 5 });
  const dyPrice = input.doudianPriceFen !== undefined ? Number(asPositiveFen(input.doudianPriceFen)) : Number(priceFen);
  const doudianDraftSpec: DoudianListingDraftSpec = {
    skuCode, title, shipMode, publishAction: input.publishAction ?? "save_draft",
    templateProductId: input.templateProductId?.trim() || DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
    leafCategoryId: input.leafCategoryId?.trim() || DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
    mainImagePaths: input.mainImagePaths ?? [], detailImagePaths: input.detailImagePaths ?? [],
    applicableAge: input.applicableAge !== undefined ? input.applicableAge.trim() : REQUIRED_APPLICABLE_AGE,
    skus: enableCustom
      ? [{ specLabel: "常规款（7天无理由）", skuCode, priceFen: dyPrice, initialSafeStock: 0 }, { specLabel: "纯毛线直绣定制（不可退）", skuCode: custSkuCode, priceFen: dyPrice + Number(optFen(input.customEmbroideryExtraFen)), initialSafeStock: 0 }]
      : [{ skuCode, priceFen: dyPrice, initialSafeStock: 0 }],
  };
  const candidateProductIds = await collectSkuProductCandidateIds(db, skuCode, true, input.productId);
  return db.transaction(async (tx) => {
    const sourcePattern = await tx.get<PatternDoc>(COLLECTIONS.PATTERNS, patternId);
    if (!sourcePattern) throw patNotFound(patternId);
    if (sourcePattern.status !== "approved") vErr(`关联图解尚未审核通过，禁止建品：${patternId}`);
    const resolvedPatternId = sourcePattern.skuCode === skuCode ? sourcePattern._id : asPatternId(`pat_${skuSlug(skuCode)}_v${sourcePattern.version}`);
    let warnings: string[] = [];
    const { style, customStyle } = await writeStyleWithLinkedTx(tx, {
      skuCode, customMode: enableCustom ? "sync" : "archive", preserveCustPid: !input.doudianProductId?.trim(), preserveCustAutoSync: input.autoSyncDoudianStock === undefined,
      candidateProductIds, skipPriceBoundSku: skuCode, nowUtcMs,
      build: async (cur) => {
        const wasteRateBp = input.wasteRateBp ?? cur?.wasteRateBp ?? 1000;
        let derivedMin = input.standardMin ?? cur?.standardMin, derivedBom = input.yarnBom !== undefined ? normalizeYarnBom(input.yarnBom, false) : cur?.yarnBom;
        if ((!derivedMin || !derivedBom?.length) && sourcePattern.sourceModuleIds?.length) {
          const modMap = await getManyByIds<PatternModuleDoc>(tx, COLLECTIONS.PATTERN_MODULES, sourcePattern.sourceModuleIds);
          const sels = sourcePattern.sourceModuleIds.map((mid) => modMap.get(mid)).filter((m): m is PatternModuleDoc => Boolean(m)).map((module) => ({ module }));
          if (sels.length > 0) {
            const composed = composeModularPatternAndBom(sels, buildYarnPriceMap(await getManyByIds<YarnCatalogDoc>(tx, COLLECTIONS.YARN_CATALOG, sels.flatMap((s) => s.module.yarnBom.map((b) => asYarnCode(b.yarnCode))))), wasteRateBp);
            derivedMin ??= composed.standardMin;
            if (!derivedBom?.length) derivedBom = composed.mergedYarnBom;
          }
        }
        if (!derivedMin) vErr("缺少款式标准工时 standardMin（分钟）");
        if (!derivedBom?.length) vErr(BOM_EMPTY_MSG);
        const next = await resolveStyleDocTx(tx, cur, input, {
          skuCode, name: input.name?.trim() || title.slice(0, 40), standardMin: derivedMin, patternId: resolvedPatternId, yarnBom: derivedBom,
          yarnPoolAccrualFen, craftFeeFen, status: "active", defaultShipShareFen: asNonNegativeFen(300), requireActiveYarn: true, unified: true,
        });
        const validation = validateDoudianListingDraft(doudianDraftSpec, {
          ...styleCostArgs(next), materialCostFen: Number(next.materialCostFen), platformOverheadFen: Number(optFen(input.platformOverheadFen)),
          isZeroProfitSku: next.isZeroProfitSku === true, customCraftBonusFen: Number(next.customCraftBonusFen ?? ZERO_FEN), mpPriceFen: Number(priceFen),
        });
        if (!validation.valid) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `建品前置硬校验未通过：${validation.errors.join("；")}`, { errors: validation.errors, byteLen: validation.byteLen, forbiddenWords: validation.forbiddenWords });
        warnings = validation.warnings;
        if (resolvedPatternId !== sourcePattern._id) await tx.put(COLLECTIONS.PATTERNS, { ...sourcePattern, _id: resolvedPatternId, skuCode, updatedAt: nowUtcMs });
        return next;
      },
    });
    const { product, style: finalStyle } = await writeProductWithParityTx(tx, input, {
      prodId: input.productId, style, platformOverheadFen: optFen(input.platformOverheadFen), enforceDoudianLiveParity: true, candidateProductIds, nowUtcMs,
      defaultEtaText: shipMode.kind === "spot" ? `现货 ${shipMode.hours} 小时内发出` : `下单后 ${shipMode.days} 天内发出`,
    });
    return { style: finalStyle, ...(customStyle ? { customStyle } : {}), product, patternId: resolvedPatternId, doudianDraftSpec, warnings };
  });
}
export interface UpsertWeaverProfileInput {
  userId?: UserId; phone: string; realName: string; nickname?: string; weaverNo: string; regionCode?: RegionCode; pool?: "live" | "mp";
  doudianShopId?: string; doudianAddrSyncState?: DoudianAddrSyncState; shippingMode?: "auto_pickup" | "self_dropoff"; acceptingOrders?: boolean;
  dailyCapacityMin?: number; creditScore?: number; bankName?: string; bankCardNo?: string; tags?: string[];
  sendAddress: { contactName?: string; contactPhone?: string; province: string; city: string; district?: string; detail: string }; stockBySku?: Record<string, number>;
}
export async function upsertWeaverProfileService(
  db: DbAdapter, input: UpsertWeaverProfileInput, opts: { bankCryptoSecret?: string; now?: number } = {},
): Promise<{ user: UserDoc; address: AddressDoc; stockCount: number }> {
  const now = opts.now ?? Date.now(), userId = input.userId ?? newUserId();
  const phone = normalizeChinaMobilePhone(input.phone), realName = input.realName.trim();
  const explicitNickname = input.nickname?.trim() || undefined, weaverNo = input.weaverNo.trim().toUpperCase();
  const explicitRegionCode: RegionCode | undefined = input.regionCode && (VALID_REGION_CODES as readonly string[]).includes(input.regionCode) ? input.regionCode : undefined;
  const explicitBankName = input.bankName?.trim() || undefined, plainCard = input.bankCardNo?.trim(), tags = input.tags ?? [];
  const addrIn = input.sendAddress, province = addrIn.province.trim(), city = addrIn.city.trim(), district = addrIn.district?.trim() ?? "";
  const detail = addrIn.detail.trim(), contactName = addrIn.contactName?.trim() || realName;
  const contactPhone = addrIn.contactPhone?.trim() ? normalizeChinaMobilePhone(addrIn.contactPhone) : phone;
  const phoneErr = () => new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `手机号 ${phone} 已被其他账号占用`);
  const [existing, phoneHits] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, userId), db.findWhere<UserDoc>(COLLECTIONS.USERS, { phone }, undefined, { limit: 2 }),
  ]);
  if (phoneHits.some((u) => u._id !== userId)) throw phoneErr();
  const existingAddr = existing ? await resolveDefaultWeaverSendAddress(db, existing) : null;
  const preAddrId = existingAddr?._id ?? asAddressId(existing?.defaultSendAddrId ?? `addr_${userId}`);
  const addrMutated = Boolean(existingAddr && (existingAddr.contactName !== contactName || existingAddr.contactPhone !== contactPhone || existingAddr.province !== province || existingAddr.city !== city || existingAddr.district !== district || existingAddr.detail !== detail));
  const resolvePoolSpec = (base: UserDoc | null, resolvedNo: string) => {
    const pool = input.pool ?? base?.pool ?? "live", shippingMode = input.shippingMode ?? base?.shippingMode ?? "auto_pickup";
    if (pool === "live") assertNotExiting(base);
    if (pool === "live" && shippingMode !== "auto_pickup") vErr("抖店 live 池仅允许上门取件（auto_pickup）模式的织女");
    if (pool === "live" && (input.doudianAddrSyncState === "cold_evicted" || input.doudianAddrSyncState === "retired")) vErr("抖店 live 池不可设置地址态为 cold_evicted 或 retired");
    const shopId = pool === "live" ? normalizeDoudianShopId(input.doudianShopId ?? base?.doudianShopId) : undefined;
    const keepSynced = Boolean(
      pool === "live" && base?.pool === "live" && base.doudianAddrSyncState === "synced"
      && normalizeDoudianShopId(base.doudianShopId) === shopId && base.realName === realName
      && (!base.weaverNo || base.weaverNo.trim().toUpperCase() === resolvedNo) && !addrMutated,
    );
    let syncState: DoudianAddrSyncState | undefined;
    if (pool === "live") syncState = input.doudianAddrSyncState ?? (keepSynced ? "synced" : "pending_sync");
    else if (base?.pool === "live") syncState = base.doudianAddrSyncState && base.doudianAddrSyncState !== "cold_evicted" && base.doudianAddrSyncState !== "retired" ? "cold_evicted" : base.doudianAddrSyncState;
    return { pool, shippingMode, shopId, syncState };
  };
  const pre = resolvePoolSpec(existing, weaverNo);
  let lock1Verified = false;
  if (existing?.pool === "live") {
    const profileIdentityChanged = addrMutated || existing.realName !== realName || (Boolean(existing.weaverNo) && existing.weaverNo!.trim().toUpperCase() !== weaverNo);
    const syncDowngraded = existing.doudianAddrSyncState === "synced" && pre.syncState !== "synced";
    if (pre.pool !== "live" || normalizeDoudianShopId(existing.doudianShopId) !== pre.shopId || pre.syncState === "cold_evicted" || pre.syncState === "retired" || syncDowngraded || profileIdentityChanged) {
      await assertLock1ZeroInFlightDouyin(db, userId, "修改抖店排产池、店铺、同步态或已同步发件地址");
      lock1Verified = true;
    }
  }
  if (pre.pool === "live" && pre.shopId) await assertShopSlotAvailable(db, pre.shopId, userId);
  let newBankCard: { encrypted: string; last4: string } | undefined;
  if (plainCard) {
    const secret = (opts.bankCryptoSecret ?? "").trim();
    if (!secret) vErr("未配置银行卡加密密钥，无法保存卡号");
    newBankCard = encryptBankCard(plainCard, secret);
  }
  const buildProfilePatch = (cur: UserDoc, resolvedNo: string, resolvedAddrId: AddressDoc["_id"]): UserFieldPatch => {
    const { pool, shippingMode, shopId, syncState } = resolvePoolSpec(cur, resolvedNo);
    const alias = pool === "live" && shopId ? formatDoudianAddressAlias({ shopId, weaverNo: resolvedNo, realName, fallbackCarrierTag: cur.fallbackCarrierTag }) : cur.doudianAddressAlias;
    const verifyLevel: VerifyLevel = cur.verifyLevel === "full" ? "full" : (newBankCard || cur.bankCardEncrypted || cur.verifyLevel === "payee") ? "payee" : "phone";
    return {
      phone, realName, ...(explicitNickname ? { nickname: explicitNickname } : (!cur.nickname ? { nickname: realName } : {})),
      roles: cur.roles.includes("weaver") ? cur.roles : [...cur.roles, "weaver"], verifyLevel,
      ...(explicitBankName ? { bankName: explicitBankName } : {}), ...(newBankCard ? { bankCardLast4: newBankCard.last4, bankCardEncrypted: newBankCard.encrypted } : {}),
      pool, weaverNo: resolvedNo, funnelStage: "approved", ...(explicitRegionCode ? { regionCode: explicitRegionCode } : (!cur.regionCode ? { regionCode: "jzh" } : {})),
      cityQuotaKey: `${province}-${city}`, shippingMode, defaultSendAddrId: resolvedAddrId,
      ...(input.acceptingOrders !== undefined ? { acceptingOrders: input.acceptingOrders } : {}),
      ...(input.dailyCapacityMin !== undefined ? { dailyCapacityMin: input.dailyCapacityMin } : (cur.dailyCapacityMin <= 0 ? { dailyCapacityMin: 360 } : {})),
      ...(input.creditScore !== undefined ? { creditScore: input.creditScore } : {}),
      ...(shopId ? { doudianShopId: shopId } : {}), ...(syncState ? { doudianAddrSyncState: syncState } : {}), ...(syncState === "synced" ? { doudianAddressDeletedAt: undefined } : {}),
      ...(alias ? { doudianAddressAlias: alias } : {}), ...(tags.length > 0 ? { tags } : {}),
    };
  };
  const { finalUserDoc, savedAddress, stockCount } = await withAllocatedWeaverShortCodeTx(db, {
    userId, existingWeaverNo: existing?.weaverNo, explicitWeaverNo: weaverNo, retryOnUserConflict: true, nowUtcMs: now,
  }, async (tx, resolvedWeaverNo, liveUser) => {
    const nextPhoneKey = phoneLockKey(phone), phoneLock = await tx.get<SystemConfigDoc>(COLLECTIONS.CONFIG, nextPhoneKey);
    if (phoneLock && ownerOf(phoneLock) !== userId) throw phoneErr();
    if (!phoneLock && !(await tx.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: nextPhoneKey, ownerUserId: userId, value: { ownerUserId: userId }, updatedAt: now })).inserted) throw phoneErr();
    if (liveUser?.phone && liveUser.phone !== phone) {
      const oldPhoneKey = phoneLockKey(liveUser.phone), oldLock = await tx.get<SystemConfigDoc>(COLLECTIONS.CONFIG, oldPhoneKey);
      if (oldLock && ownerOf(oldLock) === userId) await tx.remove(COLLECTIONS.CONFIG, oldPhoneKey);
    }
    const resolvedAddrId = liveUser?.defaultSendAddrId ?? preAddrId;
    const addressDoc: AddressDoc = { _id: resolvedAddrId, ownerUserId: userId, type: "weaver_send", contactName, contactPhone, province, city, district, detail, isDefault: true, createdAt: now, updatedAt: now };
    await tx.put(COLLECTIONS.ADDRESSES, addressDoc);
    let savedUserDoc: UserDoc;
    if (liveUser) {
      const upd = await patchUserFieldsAtomic(tx, userId, (cur) => buildProfilePatch(cur, resolvedWeaverNo, resolvedAddrId), {
        nowUtcMs: now,
        guard: (cur) => lock1Verified || cur.pool !== "live" || (existing?.pool === "live" && cur.doudianAddrSyncState === existing.doudianAddrSyncState && normalizeDoudianShopId(cur.doudianShopId) === normalizeDoudianShopId(existing.doudianShopId)),
      });
      if (!upd.updated || !upd.doc) throw casErr("织女档案更新并发冲突，请重试");
      savedUserDoc = upd.doc;
    } else {
      const base = buildNewUserDoc({ _id: userId, phone, acceptingOrders: true, dailyCapacityMin: 360, creditScore: 110 }, now);
      savedUserDoc = { ...base, ...buildProfilePatch(base, resolvedWeaverNo, resolvedAddrId), updatedAt: now };
      if (!(await tx.insert(COLLECTIONS.USERS, savedUserDoc)).inserted) throw casErr("织女档案并发创建冲突，请重试");
    }
    let txStockCount = 0;
    if (input.stockBySku && typeof input.stockBySku === "object" && !Array.isArray(input.stockBySku)) {
      for (const [rawSku, rawQty] of Object.entries(input.stockBySku)) {
        const skuCodeRaw = rawSku.trim(), qty = Number(rawQty);
        if (!skuCodeRaw || !Number.isInteger(qty) || qty < 0 || qty > 500) continue;
        await setWeaverPremadeStockTx(tx, { weaverId: userId, skuCode: asSkuCode(skuCodeRaw), qty, nowUtcMs: now });
        txStockCount += qty;
      }
    }
    return { finalUserDoc: savedUserDoc, savedAddress: addressDoc, stockCount: txStockCount };
  });
  return { user: finalUserDoc, address: savedAddress, stockCount };
}
export async function holdPackageByAdmin(
  db: DbAdapter,
  params: { packageId: PackageId; reason?: string; operatorId?: string; nowUtcMs?: number },
): Promise<{ package: OrderPackageDoc }> {
  const now = params.nowUtcMs ?? Date.now();
  const cleanReason = (params.reason ?? "").trim() || `运营（${params.operatorId ?? "admin"}）手动暂挂防自动发件`;
  const openRevIds = (await db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, {
    targetId: params.packageId, scene: "shipment_qc", status: { $in: ["pending", "needs_admin"] },
  })).map((r) => r._id);
  let prevWeaverId: string | undefined;
  const heldPkg = await db.transaction(async (tx) => {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
    if (!pkg) throw notFoundErr(`包裹不存在：${params.packageId}`);
    if (pkg.status === "manual_hold") return pkg;
    if (!canTransition(ORDER_PACKAGE_STATUS_SPEC, pkg.status, "manual_hold")) {
      throw stateErr(`当前包裹状态 (${pkg.status}) 不支持转入人工暂挂（manual_hold）`);
    }
    const ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
    if (ship && (ship.status === "pickup_scheduled" || ship.status === "in_transit" || ship.status === "signed")) {
      throw stateErr(`包裹已进入运单状态 (${ship.status})，无法直接暂挂，请先取消寄件或走售后拦截`);
    }
    prevWeaverId = pkg.status === "offered" ? undefined : pkg.assignedWeaverId;
    const extraPatch = pkg.status === "offered"
      ? { preHoldStatus: pkg.status, assignedWeaverId: undefined, isReadyStockReuse: false, reservedStockDocId: undefined, queueSeq: undefined, aftersaleNote: cleanReason }
      : { preHoldStatus: pkg.status, queueSeq: undefined, aftersaleNote: cleanReason };
    const nextPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold", extraPatch, now, "包裹状态并发变更，请刷新后重试");
    if (pkg.status === "offered") {
      if (pkg.attemptCount > 0) await revokePackageActiveOfferTx(tx, pkg._id, "cancelled", now, { expectedAttemptNo: pkg.attemptCount });
      if (pkg.reservedStockDocId || pkg.isReadyStockReuse) {
        const stockDocIds = new Set<string>();
        if (pkg.reservedStockDocId) stockDocIds.add(pkg.reservedStockDocId);
        if (pkg.isReadyStockReuse && pkg.assignedWeaverId) {
          for (const item of pkg.itemsSnapshot) stockDocIds.add(weaverStockId(pkg.assignedWeaverId, item.skuCode));
        }
        if (stockDocIds.size > 0) {
          const orderSet = new Set<string>([...pkg.orderIds, pkg._id]);
          await releaseReservationsByDocIdsTx(tx, [...stockDocIds], (r) => orderSet.has(r.orderId) || r.packageId === pkg._id, now);
        }
      }
    } else if (pkg.status === "photo_review" && openRevIds.length > 0) {
      await closeOpenQcReviewsTx(tx, openRevIds, { decidedBy: params.operatorId ?? "admin", rejectReason: cleanReason, expectedTargetId: pkg._id, nowUtcMs: now });
    }
    return nextPkg;
  });
  if (prevWeaverId) await compactWeaverQueue(db, prevWeaverId, now);
  return { package: heldPkg };
}