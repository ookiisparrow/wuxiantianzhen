import {
  callBuyerCloud,
  ensureBuyerLoggedIn,
  fenToYuanText,
  type BuyerCatalogResponse,
  type BuyerSellabilityResponse,
} from "../../utils/cloud";

interface MallProductView {
  _id: string;
  skuCode: string;
  saleType: "made_to_order" | "ready_stock";
  title: string;
  priceYuan: string;
  sellable: boolean;
  availableUnits: number;
  capacityLabel: string;
}

const CATALOG_CACHE_TTL_MS = 15_000;
const SELLABILITY_CONCURRENCY = 5;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

function getBuyerCatalogCacheKey(): string {
  const localDev = typeof getApp === "function" ? getApp()?.globalData?.localDev : undefined;
  return localDev?.enabled ? String(localDev.openid || "oid_b_demo_01") : "__wx__";
}

function buildCapacityLabel(
  saleType: "made_to_order" | "ready_stock",
  sellable: boolean,
  availableUnits: number,
): string {
  if (saleType === "ready_stock") {
    return sellable ? `当前可接 ${availableUnits} 件` : "暂时售罄";
  }
  if (!sellable) return "当前排期已满";
  return availableUnits > 0 ? `当前可接 ${availableUnits} 件` : "手艺人排期可接";
}

Page({
  _reqSeq: 0,
  _unloaded: false,
  _restockBusy: false,

  data: {
    tab: "made_to_order" as "made_to_order" | "ready_stock",
    products: [] as MallProductView[],
    visibleProducts: [] as MallProductView[],
  },

  onShow() {
    this._unloaded = false;
    this.loadCatalog({ useCache: true });
  },

  onUnload() {
    this._unloaded = true;
  },

  _applyProducts(products: MallProductView[]) {
    if (this._unloaded) return;
    const tab = this.data.tab;
    const visibleProducts = products.filter((p) => p.saleType === tab);
    this.setData({ products, visibleProducts });
  },

  async loadCatalog(opts: { useCache?: boolean } = {}) {
    const seq = ++this._reqSeq;
    const app = typeof getApp === "function" ? getApp() : null;
    const gd = app?.globalData;
    const cacheKey = getBuyerCatalogCacheKey();

    if (opts.useCache && gd?._buyerCatalogCache) {
      const cached = gd._buyerCatalogCache as { key: string; products: MallProductView[]; fetchedAt: number };
      if (cached.key === cacheKey && Date.now() - cached.fetchedAt <= CATALOG_CACHE_TTL_MS) {
        this._applyProducts(cached.products);
        return;
      }
    }

    try {
      let fetchPromise: Promise<MallProductView[]>;
      if (gd?._buyerCatalogInFlight && gd._buyerCatalogInFlight.key === cacheKey) {
        fetchPromise = gd._buyerCatalogInFlight.promise as Promise<MallProductView[]>;
      } else {
        fetchPromise = (async () => {
          const data = await callBuyerCloud<BuyerCatalogResponse>("buyer.listCatalog", {}, { silent: true });
          const rawProducts = Array.isArray(data?.products) ? data.products : [];
          const enriched = await mapWithConcurrency(
            rawProducts,
            SELLABILITY_CONCURRENCY,
            async (p): Promise<MallProductView> => {
              const sell = await callBuyerCloud<BuyerSellabilityResponse>(
                "buyer.checkSellability",
                { productId: p._id, qty: 1 },
                { silent: true },
              ).catch((): BuyerSellabilityResponse => ({ sellable: false, availableReadyUnits: 0 }));
              const sellable = Boolean(sell?.sellable);
              const availableUnits = Number(sell?.availableReadyUnits ?? sell?.availableUnits ?? 0);
              return {
                _id: p._id,
                skuCode: p.skuCode,
                saleType: p.saleType,
                title: p.title || p.skuCode,
                priceYuan: fenToYuanText(p.priceFen),
                sellable,
                availableUnits,
                capacityLabel: buildCapacityLabel(p.saleType, sellable, availableUnits),
              };
            },
          );
          if (gd) {
            gd._buyerCatalogCache = { key: cacheKey, products: enriched, fetchedAt: Date.now() };
          }
          return enriched;
        })().finally(() => {
          if (gd?._buyerCatalogInFlight?.promise === fetchPromise) {
            gd._buyerCatalogInFlight = null;
          }
        });
        if (gd) {
          gd._buyerCatalogInFlight = { key: cacheKey, promise: fetchPromise };
        }
      }

      const enriched = await fetchPromise;
      if (this._unloaded || seq !== this._reqSeq) return;
      this._applyProducts(enriched);
    } catch {
      // ignore offline preview
    }
  },

  onSwitchTab(e: WxEvent) {
    const tab = String(e?.currentTarget?.dataset?.tab || "");
    if ((tab !== "made_to_order" && tab !== "ready_stock") || tab === this.data.tab) return;
    const visibleProducts = (this.data.products as MallProductView[]).filter((p) => p.saleType === tab);
    this.setData({ tab, visibleProducts });
  },

  async onBuyProduct(e: WxEvent) {
    const ds = e?.currentTarget?.dataset;
    const id = String(ds?.id || "");
    const sellable = Boolean(ds?.sellable);
    if (!id) return;

    if (!sellable) {
      if (this._restockBusy) return;
      this._restockBusy = true;
      try {
        await ensureBuyerLoggedIn({ silent: true });
        await callBuyerCloud("buyer.subscribeRestock", { productId: id }, { silent: true });
        wx?.showToast?.({ title: "已为您登记手艺人空档到货提醒", icon: "none" });
      } catch (err: any) {
        if (err?.code === "PHONE_REQUIRED") {
          wx?.showToast?.({ title: "请先在「我的订单」授权手机号后再登记到货提醒", icon: "none", duration: 2600 });
        } else {
          wx?.showToast?.({ title: err?.message || "登记到货提醒失败，请稍后重试", icon: "none" });
        }
      } finally {
        this._restockBusy = false;
      }
      return;
    }

    const app = typeof getApp === "function" ? getApp() : null;
    if (app?.globalData) {
      app.globalData.pendingCheckoutProductId = id;
    }
    // `pages/order/index` is a tabBar page; WeChat rejects `wx.navigateTo` on tabBar routes.
    wx?.switchTab?.({ url: "/pages/order/index" });
  },
});
