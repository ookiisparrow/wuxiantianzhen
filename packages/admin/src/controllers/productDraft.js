import { STATE, defaultProdDraft, localStorageGet, localStorageSet } from "../f3b3Core.js";

export const PROD_DRAFT_KEY = "wxtz_prod_draft_v1";

export function saveProductDraftLocally() {
  try {
    STATE.prodDraftSavedAt = Date.now(); STATE.prodDraftRestored = false;
    localStorageSet(PROD_DRAFT_KEY, JSON.stringify({ prod: STATE.prod, activeProdKey: STATE.activeProdKey || "", savedAt: STATE.prodDraftSavedAt }));
  } catch {}
}

export const clearProductDraftLocally = () => { STATE.prodDraftSavedAt = 0; STATE.prodDraftRestored = false; localStorageSet(PROD_DRAFT_KEY, ""); };

export function restoreProductDraftLocally({ onlyUnsavedNew = false } = {}) {
  try {
    const raw = localStorageGet(PROD_DRAFT_KEY), parsed = raw ? JSON.parse(raw) : null;
    if (!parsed?.prod || typeof parsed.prod !== "object") return false;
    const savedKey = typeof parsed.activeProdKey === "string" ? parsed.activeProdKey : "";
    if (onlyUnsavedNew && savedKey) return false;
    const base = defaultProdDraft(), sp = parsed.prod;
    const finiteNum = (v, fb, min = 0) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= min ? n : fb;
    };
    const finiteInt = (v, fb, min = 0) => Math.floor(finiteNum(v, fb, min));
    const cleanSelectedYarns = {};
    if (sp.selectedYarns && typeof sp.selectedYarns === "object" && !Array.isArray(sp.selectedYarns)) {
      for (const [k, v] of Object.entries(sp.selectedYarns)) {
        const g = Number(v);
        if (typeof k === "string" && k.trim() && Number.isFinite(g) && g > 0) cleanSelectedYarns[k] = g;
      }
    }
    const cleanParts = Array.isArray(sp.parts) && sp.parts.length
      ? sp.parts
        .filter((pt) => pt && typeof pt === "object")
        .map((pt, idx) => ({
          name: typeof pt.name === "string" && pt.name.trim() ? pt.name : `部位${idx + 1}`,
          rounds: Array.isArray(pt.rounds) && pt.rounds.length
            ? pt.rounds
              .filter((rd) => rd && typeof rd === "object")
              .map((rd, rIdx) => ({
                r: typeof rd.r === "string" ? rd.r : `R${rIdx + 1}`,
                text: typeof rd.text === "string" ? rd.text : "",
                sts: finiteInt(rd.sts, 0, 0),
                note: typeof rd.note === "string" ? rd.note : "",
                videoId: typeof rd.videoId === "string" ? rd.videoId : "",
              }))
            : base.parts[0].rounds,
        }))
      : base.parts;
    const safeParts = cleanParts.length ? cleanParts : base.parts;
    STATE.prod = {
      ...base, ...sp,
      standardMin: finiteInt(sp.standardMin, base.standardMin, 1),
      priceYuan: finiteNum(sp.priceYuan, base.priceYuan, 0),
      craftFeeYuan: finiteNum(sp.craftFeeYuan, base.craftFeeYuan, 0),
      yarnPoolYuan: finiteNum(sp.yarnPoolYuan, base.yarnPoolYuan, 0),
      wasteRateBp: finiteInt(sp.wasteRateBp, base.wasteRateBp, 0),
      shipShareYuan: finiteNum(sp.shipShareYuan, base.shipShareYuan, 0),
      accessoryYuan: finiteNum(sp.accessoryYuan, base.accessoryYuan, 0),
      customExtraYuan: finiteNum(sp.customExtraYuan, base.customExtraYuan, 0),
      customCraftBonusYuan: finiteNum(sp.customCraftBonusYuan, base.customCraftBonusYuan, 0),
      royaltyYuan: finiteNum(sp.royaltyYuan, base.royaltyYuan, 0),
      trafficPct: finiteNum(sp.trafficPct, base.trafficPct, 0),
      activePartIdx: Math.min(safeParts.length - 1, finiteInt(sp.activePartIdx, 0, 0)),
      curPreviewRound: finiteInt(sp.curPreviewRound, 0, 0),
      selectedYarns: Object.keys(cleanSelectedYarns).length ? cleanSelectedYarns : base.selectedYarns,
      parts: safeParts,
    };
    STATE.activeProdKey = savedKey; STATE.prodDraftSavedAt = Number(parsed.savedAt) || Date.now();
    STATE.prodDraftRestored = true; STATE.prodNameError = "";
    return true;
  } catch { return false; }
}

export function initFreshProductDraft() {
  const fresh = defaultProdDraft(), s = String(Date.now());
  Object.assign(fresh, { skuCode: `TZ-NEW-${s.slice(-3)}`, patternId: `pat_new_${s.slice(-4)}`, title: "原创手工钩织毛线挂件包包挂饰新品" });
  STATE.activeProdKey = ""; STATE.prod = fresh; STATE.prodNameError = "";
}

export function buildUnifiedCatalogPayload() {
  const p = STATE.prod, skuCode = String(p.skuCode || "").trim(), title = String(p.title || "").trim();
  if (!skuCode) throw new Error("请填写款号 SKU Code");
  if (!title) throw new Error("请填写商品标题");
  const yarnBom = Object.entries(p.selectedYarns || {}).filter(([, g]) => Number(g) > 0).map(([yarnCode, g]) => ({ yarnCode, netWeightG: Math.max(1, Math.round(Number(g))) }));
  if (!yarnBom.length) throw new Error("请至少选择一种毛线色号并填写克重");
  const patternId = p.patternId || `pat_${skuCode.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_v1`;
  const parts = (p.parts || []).map((pt) => ({
    partName: String(pt.name || "主体").trim() || "主体",
    steps: (pt.rounds || []).map((rd, i) => ({
      rowNo: i + 1, text: String(rd.text || rd.r || `R${i + 1}`).trim() || `第 ${i + 1} 圈`, stitchCount: Math.max(0, Math.round(Number(rd.sts || 0))),
      ...(rd.note ? { note: String(rd.note).trim() } : {}), ...(rd.videoId ? { videoId: String(rd.videoId).trim() } : {}),
    })),
  }));
  const shipMode = { presale_7: { kind: "presale", days: 7 }, spot_48: { kind: "spot", hours: 48 }, spot_24: { kind: "spot", hours: 24 } }[p.shipMode] || { kind: "presale", days: 5 };
  const num = (v, fb) => (v === "" || v === null || v === undefined || !Number.isFinite(Number(v)) ? fb : Number(v));
  const fen = (v, fb, min = 0) => Math.max(min, Math.round(num(v, fb) * 100));
  return {
    patternPayload: { _id: patternId, skuCode, version: 1, status: "approved", parts },
    publishPayload: {
      skuCode, title, name: title.slice(0, 40), patternId, shipMode, saleType: shipMode.kind === "spot" ? "ready_stock" : "made_to_order",
      standardMin: Math.max(10, Math.round(num(p.standardMin, 90))), yarnBom, wasteRateBp: Math.max(0, Math.min(10000, Math.round(num(p.wasteRateBp, 1000)))),
      extraAccessoryCostFen: fen(p.accessoryYuan, 0), craftFeeFen: fen(p.craftFeeYuan, 28, 100), yarnPoolAccrualFen: fen(p.yarnPoolYuan, 4),
      weaverShipShareFen: fen(p.shipShareYuan, 3), priceFen: fen(p.priceYuan, 58, 100), enableCustomEmbroiderySku: Boolean(p.enableCustom),
      customEmbroideryExtraFen: fen(p.customExtraYuan, 0), customCraftBonusFen: fen(p.customCraftBonusYuan, 0),
      isZeroProfitSku: Boolean(p.isZeroProfitSku), autoSyncDoudianStock: p.autoSyncDoudianStock !== false, isCreatorCollab: Boolean(p.isCreatorCollab), creatorName: String(p.creatorName || "").trim() || undefined,
      royaltyFen: fen(p.royaltyYuan, 0), trafficCommissionBp: Math.max(0, Math.min(10000, Math.round(num(p.trafficPct, 0) * 100))),
      templateProductId: String(p.douyinTemplateId || "").trim() || undefined, leafCategoryId: String(p.leafCategoryId || "").trim() || undefined,
      publishAction: ["save_draft", "pause_before_publish", "submit_publish"].includes(p.publishMode) ? p.publishMode : "save_draft",
    },
  };
}

export function buildProductXlsxSpec(pub, plan) {
  const sp = plan?.[pub.skuCode], stock = sp && Number.isFinite(Number(sp.totalSafeQty)) ? Math.max(0, Math.floor(Number(sp.totalSafeQty))) : 0;
  const custSp = plan?.[`${pub.skuCode}-CUST`];
  const hasExplicitCust = custSp && Number.isFinite(Number(custSp.totalSafeQty));
  const custStock = hasExplicitCust ? Math.max(0, Math.floor(Number(custSp.totalSafeQty))) : Math.floor(stock / 2);
  const baseStock = hasExplicitCust ? stock : Math.max(0, stock - custStock);
  const skus = pub.enableCustomEmbroiderySku
    ? [
        { specLabel: "常规款（7天无理由）", skuCode: pub.skuCode, priceFen: pub.priceFen, initialSafeStock: baseStock },
        { specLabel: "纯毛线直绣定制（不可退）", skuCode: `${pub.skuCode}-CUST`, priceFen: pub.priceFen + Math.max(0, Math.round(Number(pub.customEmbroideryExtraFen || 0))), initialSafeStock: custStock },
      ]
    : [{ skuCode: pub.skuCode, priceFen: pub.priceFen, initialSafeStock: stock }];
  return {
    skuCode: pub.skuCode, templateProductId: pub.templateProductId || "3858030749064233873", leafCategoryId: pub.leafCategoryId || "1000005698",
    title: pub.title, mainImagePaths: [], detailImagePaths: [], shipMode: pub.shipMode, skus, publishAction: pub.publishAction,
  };
}

export function buildStockXlsxTargets(plan) {
  const styles = Array.isArray(STATE.studioAssets?.styles) ? STATE.studioAssets.styles : [];
  const styleBySku = new Map();
  for (const st of styles) {
    const code = String(st?._id || st?.skuCode || "").trim();
    if (code) styleBySku.set(code, st);
  }
  const shelfBySku = new Map();
  for (const d of Array.isArray(STATE.wsSnapshot?.lastStockSync?.details) ? STATE.wsSnapshot.lastStockSync.details : []) {
    const code = String(d?.skuCode || "").trim();
    const qty = Number(d?.currentShelfStock ?? d?.previousStock ?? d?.afterStock ?? d?.shelfStock);
    if (code && Number.isFinite(qty) && qty >= 0) shelfBySku.set(code, Math.floor(qty));
  }
  for (const p of Array.isArray(STATE.wsSnapshot?.lastReadonlySweep?.products) ? STATE.wsSnapshot.lastReadonlySweep.products : []) {
    for (const sku of Array.isArray(p?.skus) && p.skus.length > 0 ? p.skus : [null]) {
      const code = String(sku?.code ?? p?.skuCode ?? "").trim();
      const qty = Number(sku?.stockNum ?? p?.stockNum ?? p?.stock ?? p?.shelfStock ?? p?.currentShelfStock);
      if (code && !shelfBySku.has(code) && Number.isFinite(qty) && qty >= 0) shelfBySku.set(code, Math.floor(qty));
    }
  }
  return Object.entries(plan || {}).map(([skuCode, v]) => {
    const baseCode = skuCode.endsWith("-CUST") ? skuCode.slice(0, -5) : skuCode;
    const style = styleBySku.get(skuCode) || styleBySku.get(baseCode) || null;
    const productId = String(style?.doudianProductId || "").trim();
    const currentShelfStock = shelfBySku.has(skuCode) ? shelfBySku.get(skuCode) : undefined;
    return {
      skuCode,
      targetStock: Math.max(0, Math.floor(Number(v?.totalSafeQty || 0))),
      ...(productId ? { productId } : {}),
      allowAutoIncrease: style?.autoSyncDoudianStock === true,
      ...(currentShelfStock !== undefined ? { currentShelfStock } : {}),
    };
  });
}
