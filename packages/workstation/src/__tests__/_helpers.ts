import fs from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  type CloudActionInput,
  type CloudActionOutput,
  type CloudCallArgs,
  type DoudianDeltaProbeSnapshot,
  type DoudianDispatchGroupItem,
  type DoudianListingDraftSpec,
  type SharedCloudActionName,
} from "@wxtz/shared";
import { InMemoryDb, createMockExternalPorts, dispatchCloudAction, signAdminJwt } from "@wxtz/cloud";
import { seedDevBaseline } from "../../../../scripts/dev/seed.ts";
import { WorkstationAutopilotEngine, type WorkstationAutopilotEngineOptions } from "../autopilotEngine.ts";
import { BrowserSession, type BrowserLockToken } from "../browserSession.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { DoudianEgoCdpDriver, type WorkstationCloudClient } from "../drivers/egoCdpDriver.ts";
import type { DispatchPageSnapshot, EgoBrowserTransport, PassiveCaptureResult } from "../egoDriver.ts";
import { createWorkstationServer, type WorkstationServerOptions } from "../server.ts";

export const TEST_SECRET = "wxtz-workstation-test-secret-2026-min32";
export const TEST_BANK_KEY = "wxtz-workstation-bank-key-2026-min32";

const DEFAULT_TEST_BROWSER_SESSION = new BrowserSession();

export function withTestBrowserLock<T>(
  fn: (lockToken: BrowserLockToken) => Promise<T>,
  opName = "test_browser_write",
): Promise<T> {
  return DEFAULT_TEST_BROWSER_SESSION.runExclusive(opName, fn);
}

export function makeCloudClient(db: InMemoryDb, now: number, sub = "usr_admin_ws"): WorkstationCloudClient {
  const ports = createMockExternalPorts();
  const adminToken = signAdminJwt({ sub, role: "admin", exp: now + 3_600_000 }, TEST_SECRET);
  return {
    async invoke<A extends SharedCloudActionName>(action: A, ...args: CloudCallArgs<A>): Promise<CloudActionOutput<A>> {
      const payload: Record<string, unknown> = Object.fromEntries(Object.entries(args[0] ?? {}));
      const res = await dispatchCloudAction({ db, ports, adminJwtSecret: TEST_SECRET, adminToken, bankCryptoSecret: TEST_BANK_KEY, nowUtcMs: now }, action, payload);
      if (!res.ok) throw new Error(`[${res.code}] ${res.message}`);
      return res.data as CloudActionOutput<A>;
    },
  };
}

export async function makeSeededCloud(now = 1_764_200_000_000, dbOpts?: { enforceWorldInvariants?: boolean }) {
  const db = new InMemoryDb(dbOpts);
  await seedDevBaseline(db, { nowUtcMs: now, bankCryptoSecret: TEST_BANK_KEY });
  return { db, cloud: makeCloudClient(db, now) };
}

export type TypedMockCloudHandlers = {
  readonly [A in SharedCloudActionName]?: (
    ...args: CloudCallArgs<A>
  ) => CloudActionOutput<A> | Promise<CloudActionOutput<A>>;
};

export function createTypedMockCloudClient(
  handlers: TypedMockCloudHandlers,
  onCall?: <A extends SharedCloudActionName>(action: A, ...args: CloudCallArgs<A>) => void,
): {
  invoke<A extends SharedCloudActionName>(
    action: A,
    ...args: CloudCallArgs<A>
  ): Promise<CloudActionOutput<A>>;
} {
  return {
    async invoke<A extends SharedCloudActionName>(
      action: A,
      ...args: CloudCallArgs<A>
    ): Promise<CloudActionOutput<A>> {
      onCall?.(action, ...args);
      const fn = handlers[action];
      if (!fn) {
        throw new Error(`[NOT_FOUND] Unhandled mock cloud action: ${action}`);
      }
      return await fn(...args);
    },
  };
}

export function makeMockCloud(
  handlers: Record<string, (payload: Record<string, unknown>) => unknown | Promise<unknown>>,
  onCall?: (action: string, payload: Record<string, unknown>) => void,
): WorkstationCloudClient {
  return {
    async invoke<A extends SharedCloudActionName>(action: A, ...args: CloudCallArgs<A>): Promise<CloudActionOutput<A>> {
      const payload: Record<string, unknown> = Object.fromEntries(Object.entries(args[0] ?? {}));
      onCall?.(action, payload);
      const fn = handlers[action];
      return (fn ? await fn(payload) : {}) as CloudActionOutput<A>;
    },
  };
}

export const makeCapture = (pageUrl: string, responses: PassiveCaptureResult["responses"] = [], extra: Partial<PassiveCaptureResult> = {}): PassiveCaptureResult => ({
  pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses, ...extra,
});
export const makeOkCap = (url: string, body: unknown, extra: Partial<PassiveCaptureResult> = {}): PassiveCaptureResult =>
  makeCapture(url, [{ url, status: 200, body }], extra);

export const makeOrderJson = (shopOrderId: string, sku = "TZ-SASA-01", extra: Record<string, unknown> = {}) => ({
  shop_order_id: shopOrderId, order_status: 2, pay_amount: 5800,
  receiver_info: { post_receiver: "林*", post_tel: "138****0001", post_addr: { province: "浙江省", city: "杭州市" } },
  product_item: [{ merchant_sku_code: sku, combo_num: 1, pay_amount: 5800 }],
  ...extra,
});

export const makeAftersaleJson = (shopOrderId: string, status: number | string, extraInfo: Record<string, unknown> = {}, extraOrd: Record<string, unknown> = {}) => ({
  after_sale_info: { ...(typeof status === "number" ? { after_sale_status: status } : { after_sale_status_desc: status }), ...extraInfo },
  order_info: { shop_order_id: shopOrderId, ...extraOrd },
});

export const makeParcelJson = (trackNo: string, orderList: unknown[], extra: Record<string, unknown> = {}) => ({
  trackNo, express: "yunda", collectTime: 1764210000, orderList, ...extra,
});

export const makeGoodSnap = (orderIds: readonly string[], weaverNo = "ZJ26108", carrier = "韵达快递", extra: Partial<DispatchPageSnapshot> = {}): DispatchPageSnapshot => {
  const addr = `D1-${weaverNo}-林姨 浙江省杭州市`;
  return {
    selectedOrderIds: [...orderIds], matchedAddressOptions: [addr], duplicateAddressDetected: false,
    verifiedUniqueAddressCount: 1, selectedAddressText: addr, selectedCarrierText: carrier,
    estimatedFreightFen: 420, perPackageFreightFen: orderIds.map(() => 420), blockingAlerts: [], rowRefundedOrderIds: [], ...extra,
  };
};

export const makeDispatchGroup = (overrides: Partial<DoudianDispatchGroupItem> & { orderIds?: string[] } = {}): DoudianDispatchGroupItem => {
  const { orderIds, ...rest } = overrides;
  const oids = orderIds ?? (rest.commaOrderIds ? rest.commaOrderIds.split(",").filter(Boolean) : ["6948123456789012345"]);
  const weaverNo = rest.weaverNo ?? "ZJ26108", comma = oids.join(",");
  return {
    weaverId: rest.weaverId ?? "usr_w1", weaverNo, doudianShopId: "D1", doudianAddressAlias: `D1-${weaverNo}-林姨`,
    doudianAddrSyncState: "synced", packageCount: oids.length, pickupScheduledCount: 0, unscheduledPackageCount: oids.length,
    riskLevel: "single", commaOrderIds: comma, unscheduledCommaOrderIds: comma,
    packages: oids.map((id, i) => ({ packageId: `pkg_${i + 1}`, externalOrderIds: [id], skuSummary: "TZ-SASA-01 × 1", buyerCity: "杭州市" })),
    ...rest,
  };
};

export const makeDraftSpec = (sku = "TZ-MOMO-01", overrides: Partial<DoudianListingDraftSpec> = {}): DoudianListingDraftSpec => ({
  skuCode: sku, templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId, leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
  title: "原创手工钩织毛线momo小花挂件包包挂饰", mainImagePaths: [], detailImagePaths: [],
  shipMode: { kind: "presale", days: 5 }, skus: [{ specLabel: "常规款", skuCode: sku, priceFen: 5800, initialSafeStock: 6 }],
  publishAction: "save_draft", ...overrides,
});

export const makeDeltaProbe = (overrides: Partial<DoudianDeltaProbeSnapshot> & Record<string, unknown> = {}): DoudianDeltaProbeSnapshot => ({
  ok: true, checkedAt: Date.now(), durationMs: 1, authRedirected: false, captchaDetected: false,
  stockUpOrders: 0, aftersaleWaitAuditCount: 0, aftersalePlatformAutoCount: 0, aftersaleAggregateTotal: 0,
  parcelTotal: 0, parcelAnomalyCount: 0, ...overrides,
});

export const makeSubmitRes = (orderIds: readonly string[], weaverNo: string, trackingNos: string[], carrier = "韵达快递", extra: Record<string, unknown> = {}) => {
  const snap = makeGoodSnap(orderIds, weaverNo, carrier);
  return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: true, capturedTrackingNos: trackingNos, ...extra };
};

type CaptureParam = Parameters<EgoBrowserTransport["capturePassiveJson"]>[0];
type RouteVal = Record<string, unknown> | ((p: CaptureParam) => unknown);
const CAPTURE_ROUTES = [
  ["goods", "goodsList", "/ffa/g/list", "https://fxg.jinritemai.com/product/tproduct/list"],
  ["orders", "orderList", "order/list", "https://fxg.jinritemai.com/api/order/searchlist"],
  ["aftersales", "aftersaleList", "aftersale", "https://fxg.jinritemai.com/after_sale/pc/list"],
  ["parcels", "parcelCenter", "parcelCenter", "https://fxg.jinritemai.com/shopuser/power/getPackageList"],
  ["addresses", "addressList", "address-list", "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList"],
  ["bills", "shippingBill", "merchant-shipping", "https://fxg.jinritemai.com/api/sc/onlinedeliver/settlement/QuerySettlementList"],
] as const;

export function makeCaptureByRoute(routes: Partial<Record<(typeof CAPTURE_ROUTES)[number][0], RouteVal>> & { extra?: Partial<PassiveCaptureResult>; onCall?: (p: CaptureParam) => void }): EgoBrowserTransport["capturePassiveJson"] {
  return async (p) => {
    routes.onCall?.(p);
    for (const [key, kind, sub, url] of CAPTURE_ROUTES) {
      const val = routes[key];
      if (val !== undefined && (p.directFetchKind === kind || p.pageUrl.includes(sub))) {
        return makeCapture(p.pageUrl, [{ url, status: 200, body: typeof val === "function" ? val(p) : val }], routes.extra);
      }
    }
    return makeCapture(p.pageUrl);
  };
}

export function makeTransport(overrides: Partial<EgoBrowserTransport> = {}): EgoBrowserTransport {
  return {
    capturePassiveJson: makeCaptureByRoute({ orders: { code: 0, data: [] }, aftersales: { data: { items: [] } } }),
    async executeCloneListing({ spec }) {
      return {
        ok: true, mode: "SaveDraft",
        readback: {
          title: spec.title,
          skuCodes: spec.skus.map((s) => s.skuCode),
          pricesFen: spec.skus.map((s) => s.priceFen),
          stocks: spec.skus.map((s) => s.initialSafeStock),
          shipModeKind: spec.shipMode.kind,
          ...(spec.shipMode.kind === "presale" ? { presaleDays: spec.shipMode.days } : {}),
        },
        checkPassed: true, checkMessages: [],
      };
    },
    async executeStockDrawerUpdate({ skuCode, productId, targetStock }) { return { ok: true, skuCode, productId, readbackStock: targetStock }; },
    async executeOnlinePostGroup({ input }) { return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD100000001"]); },
    async executeAddressModalPrefill() { return { ok: true, readyForSmsInput: true }; },
    ...overrides,
  };
}

export function makeMockAdapter(overrides: Record<string, unknown> = {}) {
  return {
    driverKind: "ego_cdp" as const,
    setActiveDriver() {},
    async pullOrdersAndAftersales() { return { driver: "ego_cdp" as const, ordersCount: 0, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [] }; },
    async syncProductSafeStocks() { return { driver: "ego_cdp" as const, updated: 0, skippedAligned: 0, readbackMismatches: [], details: [] }; },
    async executeDispatchWave() { return { driver: "ego_cdp" as const, dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 0, details: [] }; },
    async reconcileParcelsAndBills() { return { driver: "ego_cdp" as const, newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 }; },
    async createProductFromTemplate() { return { ok: false, driver: "ego_cdp" as const, skuCode: "X", fallbackToXlsx: true }; },
    ...overrides,
  };
}

export async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return await fn(dir); } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

export function createFakeEgoBin(dir: string, name: string, body: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!${process.execPath}\n${body}`, { mode: 0o755 });
  return filePath;
}

export async function withEngine<T>(
  opts: Partial<Omit<WorkstationAutopilotEngineOptions, "adapter" | "egoDriver">> & {
    transport?: EgoBrowserTransport; egoDriver?: DoudianEgoCdpDriver; adapter?: SalesChannelAdapter; adapterOverrides?: Record<string, unknown>;
  },
  fn: (ctx: { engine: WorkstationAutopilotEngine; adapter: SalesChannelAdapter; egoDriver: DoudianEgoCdpDriver }) => Promise<T>,
): Promise<T> {
  const { transport, egoDriver: givenDriver, adapter: givenAdapter, adapterOverrides, ...rest } = opts;
  const egoDriver = givenDriver ?? new DoudianEgoCdpDriver({ transport: transport ?? makeTransport(), cloud: rest.cloud });
  const adapter = givenAdapter ?? (adapterOverrides ? (makeMockAdapter(adapterOverrides) as unknown as SalesChannelAdapter) : new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver }));
  const engine = new WorkstationAutopilotEngine({ ...rest, adapter, egoDriver });
  try { return await fn({ engine, adapter, egoDriver }); } finally { engine.dispose(); }
}

export async function withWorkstationServer<T>(
  opts: WorkstationServerOptions,
  fn: (ctx: {
    ws: ReturnType<typeof createWorkstationServer>; port: number; baseUrl: string;
    req: (p: string, init?: { method?: string; body?: unknown; headers?: Record<string, string>; noToken?: boolean }) => Promise<Response>;
  }) => Promise<T>,
): Promise<T> {
  const ws = createWorkstationServer({ statePath: null, queuePath: null, ...opts });
  await new Promise<void>((resolve, reject) => { ws.server.once("error", reject); ws.server.listen(0, "127.0.0.1", () => resolve()); });
  const port = (ws.server.address() as net.AddressInfo).port, baseUrl = `http://127.0.0.1:${port}`;
  const req = (p: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; noToken?: boolean } = {}) => {
    const headers: Record<string, string> = { ...(init.noToken ? {} : { "X-Workstation-Token": ws.workstationToken }), ...init.headers };
    if (init.body !== undefined && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    return fetch(`${baseUrl}${p}`, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"), headers,
      ...(init.body !== undefined ? { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) } : {}),
    });
  };
  try { return await fn({ ws, port, baseUrl, req }); }
  finally {
    await ws.closeTransport(); ws.wsHub.closeAll();
    await new Promise<void>((resolve) => ws.server.close(() => resolve()));
  }
}
