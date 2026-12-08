import { callBuyerCloud, ensureBuyerLoggedIn, fenToYuanText, type BuyerCatalogResponse, type BuyerProductRaw, type BuyerSellabilityResponse } from "../../utils/cloud";

type SaleTab = "made_to_order" | "ready_stock";

interface MallProductView {
  _id: string;
  skuCode: string;
  saleType: SaleTab;
  title: string;
  priceYuan: string;
  sellable: boolean;
  availableUnits: number;
  capacityLabel: string;
}

const CATALOG_CACHE_TTL_MS = 15_000;

function toProductView(p: BuyerProductRaw, sell: BuyerSellabilityResponse | undefined, readyFallback: number): MallProductView {
  const sellable = sell ? Boolean(sell.sellable) : readyFallback > 0;
  const availableUnits = Number(sell?.availableReadyUnits ?? sell?.availableUnits ?? readyFallback);
  const capacityLabel =
    p.saleType === "ready_stock"
      ? sellable ? `当前可接 ${availableUnits} 件` : "暂时售罄"
      : !sellable
        ? "当前排期已满"
        : availableUnits > 0 ? `当前可接 ${availableUnits} 件` : "手艺人排期可接";
  return { _id: p._id, skuCode: p.skuCode, saleType: p.saleType, title: p.title || p.skuCode, priceYuan: fenToYuanText(p.priceFen), sellable, availableUnits, capacityLabel };
}

Page({
  _reqSeq: 0,
  _unloaded: false,
  _restockBusy: false,

  data: {
    tab: "made_to_order" as SaleTab,
    loading: false,
    loadError: "",
    products: [] as MallProductView[],
    visibleProducts: [] as MallProductView[],
  },

  onShow() {
    this._unloaded = false;
    this.loadCatalog({ useCache: true });
  },
  onUnload() { this._unloaded = true; },
  onRetryLoad() { this.loadCatalog({ useCache: false }); },

  _applyProducts(products: MallProductView[], loadError = "") {
    if (this._unloaded) return;
    const tab = this.data.tab as SaleTab;
    this.setData({ products, visibleProducts: products.filter((p) => p.saleType === tab), loading: false, loadError });
  },

  async loadCatalog(opts: { useCache?: boolean } = {}) {
    const seq = ++this._reqSeq;
    const gd = typeof getApp === "function" ? getApp()?.globalData : undefined;
    const cacheKey = gd?.localDev?.enabled ? String(gd.localDev.openid || "oid_b_demo_01") : "__wx__";
    const cached = gd?._buyerCatalogCache as { key: string; products: MallProductView[]; fetchedAt: number } | undefined;
    if (opts.useCache && cached?.key === cacheKey && Date.now() - cached.fetchedAt <= CATALOG_CACHE_TTL_MS) return this._applyProducts(cached.products);

    if (!this._unloaded && (this.data.products.length === 0 || this.data.loadError)) {
      this.setData({ loading: this.data.products.length === 0, loadError: "" });
    }

    try {
      let req: Promise<MallProductView[]> | null =
        gd?._buyerCatalogInFlight?.key === cacheKey ? (gd._buyerCatalogInFlight.promise as Promise<MallProductView[]>) : null;
      if (!req) {
        req = callBuyerCloud<BuyerCatalogResponse>("buyer.listCatalog", { includeSellability: true }, { silent: true })
          .then((data) => {
            const sellMap = data?.sellabilityByProductId;
            const list = (Array.isArray(data?.products) ? data.products : []).map((p) =>
              toProductView(
                p,
                sellMap?.[p._id] ?? p.sellability ?? (typeof p.sellable === "boolean" ? { sellable: p.sellable, availableReadyUnits: p.availableReadyUnits, availableUnits: p.availableUnits } : undefined),
                Number(data?.readyStockBySku?.[p.skuCode] ?? 0),
              ),
            );
            if (gd) gd._buyerCatalogCache = { key: cacheKey, products: list, fetchedAt: Date.now() };
            return list;
          })
          .finally(() => { if (gd?._buyerCatalogInFlight?.promise === req) gd._buyerCatalogInFlight = null; });
        if (gd) gd._buyerCatalogInFlight = { key: cacheKey, promise: req };
      }
      const products = await req;
      if (!this._unloaded && seq === this._reqSeq) this._applyProducts(products);
    } catch (err: any) {
      if (!this._unloaded && seq === this._reqSeq) this.setData({ loading: false, loadError: err?.message || "加载商品失败，请检查网络后重试" });
    }
  },

  onSwitchTab(e: WxEvent) {
    const tab = String(e?.currentTarget?.dataset?.tab || "");
    if ((tab !== "made_to_order" && tab !== "ready_stock") || tab === this.data.tab) return;
    this.setData({ tab, visibleProducts: (this.data.products as MallProductView[]).filter((p) => p.saleType === tab) });
  },

  async onBuyProduct(e: WxEvent) {
    const ds = e?.currentTarget?.dataset;
    const id = String(ds?.id || "");
    if (!id) return;
    if (!ds?.sellable) {
      if (this._restockBusy) return;
      this._restockBusy = true;
      try {
        await ensureBuyerLoggedIn({ silent: true });
        await callBuyerCloud("buyer.subscribeRestock", { productId: id }, { silent: true });
        wx?.showToast?.({ title: "已为您登记手艺人空档到货提醒", icon: "none" });
      } catch (err: any) {
        const title = err?.code === "PHONE_REQUIRED" ? "请先在「我的订单」授权手机号后再登记到货提醒" : err?.message || "登记到货提醒失败，请稍后重试";
        wx?.showToast?.({ title, icon: "none", duration: 2600 });
      } finally {
        this._restockBusy = false;
      }
      return;
    }
    const gd = typeof getApp === "function" ? getApp()?.globalData : undefined;
    if (gd) gd.pendingCheckoutProductId = id;
    wx?.switchTab?.({ url: "/pages/order/index" });
  },
});
