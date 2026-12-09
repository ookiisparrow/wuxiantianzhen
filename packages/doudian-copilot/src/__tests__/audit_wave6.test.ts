import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COLLECTIONS,
  asFen,
  classifyDoudianPreDispatchAction,
  type OrderDoc,
  type OrderPackageDoc,
  type ShipmentDoc,
  type UserDoc,
} from "@wxtz/shared";
import { InMemoryDb, createMockExternalPorts, dispatchCloudAction, signAdminJwt } from "@wxtz/cloud";
import {
  encodePairingCode,
  isAllowedAdminBridgeTabUrl,
} from "../core/autonomy.ts";
import {
  classifyPageUrl,
  evaluateFourDispatchGates,
} from "../core/extractors.ts";
import {
  DEFAULT_COPILOT_SETTINGS,
  DOUDIAN_PAGE_URLS,
  type DoudianDispatchGroupItem,
} from "../core/types.ts";
import {
  ALARM_DAILY_CLOCK,
  AUTOPILOT_STATE_KEY,
  PENDING_BRIDGE_PAIR_KEY,
  SETTINGS_KEY,
  getLiveState,
  handleAlarmEvent,
  loadDailyProgress,
  loadPendingBridgePair,
  loadSettings,
  pauseAutopilot,
  resetStateStoreMemoryForTest,
} from "../background/runtime.ts";
import {
  handleBackgroundMessage,
  handleDoudianTabUpdated,
} from "../background/serviceWorker.ts";
import {
  captureShippedWaybillsBestEffort,
  runDispatchWave,
} from "../background/workflows/dispatchWave.ts";
import {
  queryAftersalesForOrdersAndFlagMakingAlerts,
  runAutoOrderSync,
  runAutoReconcile,
} from "../background/workflows/syncAndReconcile.ts";
import { parseOnlinePostRowItems } from "../content/onlinePost.ts";
import {
  classifyAftersaleStage,
  handleCapGoodsStockDownward,
  handleQueryAftersalesByOrders,
} from "../content/scrapers.ts";
import { renderExceptionCard } from "../sidepanel/renderCockpit.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const PKG_DIR = path.join(ROOT, "packages/doudian-copilot");

function mkCloudFixture() {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const secret = "test-wave6-copilot-jwt-secret-min-32-chars";
  const now = Date.parse("2026-12-09T12:00:00+08:00");
  const adminToken = signAdminJwt({ sub: "usr_admin_w6", role: "admin", exp: now + 3_600_000 }, secret);
  const ctx = { db, ports, invocationSource: "http_gateway" as const, adminJwtSecret: secret, adminToken, nowUtcMs: now };
  return { db, ports, secret, now, ctx };
}

function mkDispatchGroup(id: string, no: string, orderId: string, overrides: Partial<DoudianDispatchGroupItem> = {}): DoudianDispatchGroupItem {
  return {
    weaverId: id,
    weaverNo: no,
    doudianShopId: "D1",
    doudianAddressAlias: `D1-${no}-织女`,
    doudianAddrSyncState: "synced",
    packageCount: 1,
    pickupScheduledCount: 0,
    unscheduledPackageCount: 1,
    riskLevel: "single",
    commaOrderIds: orderId,
    unscheduledCommaOrderIds: orderId,
    packages: [{ packageId: `pkg_${id}`, externalOrderIds: [orderId], bagQrCode: `BAG_${id}`, skuSummary: "TZ-01x1", buyerCity: "杭州市" }],
    ...overrides,
  };
}

function installMockChromeEnv(opts?: {
  storage?: Record<string, any>;
  onTabCommand?: (tabId: number, cmd: any) => any;
  tabUrl?: string;
}) {
  const storage = opts?.storage ?? {};
  const tabs: Record<number, { id: number; url: string; status: string; active: boolean }> = {
    101: { id: 101, url: opts?.tabUrl ?? DOUDIAN_PAGE_URLS.online_post, status: "complete", active: true },
  };
  (globalThis as any).chrome = {
    runtime: {
      id: "wave6-ext-id",
      getManifest: () => ({ version: "0.4.8" }),
      getURL: (p: string) => `chrome-extension://wave6-ext-id/${p}`,
      sendMessage: async () => ({ ok: true }),
    },
    storage: {
      local: {
        get: async (key: string) => ({ [key]: storage[key] !== undefined ? structuredClone(storage[key]) : undefined }),
        set: async (items: Record<string, any>) => {
          for (const [k, v] of Object.entries(items)) storage[k] = structuredClone(v);
        },
        remove: async (k: string) => { delete storage[k]; },
      },
    },
    alarms: {
      get: async () => undefined,
      getAll: async () => [],
      create: () => {},
      clear: async () => true,
    },
    tabs: {
      query: async () => [tabs[101]],
      get: async (id: number) => tabs[id] ?? tabs[101],
      update: async (id: number, props: { url?: string; active?: boolean }) => {
        if (props.url) tabs[id]!.url = props.url;
        if (props.active !== undefined) tabs[id]!.active = props.active;
        return tabs[id];
      },
      create: async (props: { url: string; active?: boolean }) => {
        tabs[101]!.url = props.url;
        return tabs[101];
      },
      sendMessage: async (tabId: number, cmd: any) => {
        if (cmd.type === "COPILOT_PING") return { ok: true, data: { pageKind: classifyPageUrl(tabs[tabId]!.url) } };
        if (cmd.type === "COPILOT_WAIT_READY") return { ok: true, data: { ready: true, authExpired: false, blockingAlerts: [] } };
        if (cmd.type === "P0_CLOSE_BENIGN_POPUPS") return { ok: true, data: { closedCount: 0, closedLabels: [] } };
        if (cmd.type === "P0_SWITCH_ONLINE_POST_TAB") return { ok: true, data: { switched: true } };
        return opts?.onTabCommand ? { ok: true, data: await opts.onTabCommand(tabId, cmd) } : { ok: true, data: {} };
      },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
    },
    notifications: { create: () => {} },
  };
  return { storage, tabs };
}

class FakeElement {
  tagName: string;
  className: string;
  _ownText: string;
  attrs: Record<string, string>;
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  value = "";
  disabled = false;
  readOnly = false;
  type = "text";
  visible = true;
  scrollTop = 0;
  scrollHeight = 100;
  clientHeight = 100;
  overflowY = "visible";
  onClick?: () => void;
  onScroll?: () => void;

  constructor(tagName: string, opts?: {
    className?: string;
    textContent?: string;
    attrs?: Record<string, string>;
    children?: FakeElement[];
    type?: string;
    value?: string;
    scrollHeight?: number;
    clientHeight?: number;
    overflowY?: string;
    onClick?: () => void;
    onScroll?: () => void;
  }) {
    this.tagName = tagName.toUpperCase();
    this.className = opts?.className ?? "";
    this._ownText = opts?.textContent ?? "";
    this.attrs = opts?.attrs ?? {};
    this.type = opts?.type ?? "text";
    this.value = opts?.value ?? "";
    this.scrollHeight = opts?.scrollHeight ?? 100;
    this.clientHeight = opts?.clientHeight ?? 100;
    this.overflowY = opts?.overflowY ?? "visible";
    this.onClick = opts?.onClick;
    this.onScroll = opts?.onScroll;
    if (opts?.children) this.append(...opts.children);
  }

  get textContent(): string {
    if (this.children.length === 0) return this._ownText;
    const parts = [this._ownText, ...this.children.map((c) => c.textContent)].filter(Boolean);
    return parts.join(" ");
  }

  set textContent(v: string) {
    this._ownText = v;
    this.children = [];
  }

  append(...nodes: FakeElement[]) {
    for (const n of nodes) {
      n.parentElement = this;
      this.children.push(n);
    }
  }

  getAttribute(k: string): string | null {
    return this.attrs[k] ?? null;
  }

  hasAttribute(k: string): boolean {
    return k in this.attrs;
  }

  getBoundingClientRect() {
    return this.visible ? { width: 400, height: 240, top: 100, left: 0 } : { width: 0, height: 0, top: 0, left: 0 };
  }

  focus() {}
  blur() {}
  scrollIntoView() {}

  click() {
    this.onClick?.();
  }

  dispatchEvent(ev: { type?: string }) {
    if (ev?.type === "scroll") this.onScroll?.();
    return true;
  }

  cloneNode(): FakeElement {
    const clone = new FakeElement(this.tagName, {
      className: this.className,
      textContent: this._ownText,
      attrs: { ...this.attrs },
    });
    for (const c of this.children) clone.append(c.cloneNode());
    return clone;
  }

  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }

  contains(other: unknown): boolean {
    if (other === this) return true;
    return this.children.some((c) => c.contains(other));
  }

  matchesSingle(sel: string): boolean {
    const s = sel.trim();
    if (!s) return false;
    const tagMatch = /^([a-z0-9]+)/i.exec(s);
    if (tagMatch && tagMatch[1]!.toUpperCase() !== this.tagName) return false;
    for (const m of s.matchAll(/\[([^\]=*~^$|]+)(?:(\*?)=["']?([^"'\]]*)["']?)?\]/g)) {
      const attrName = m[1]!;
      const op = m[2];
      const expected = m[3];
      const actual = attrName === "class" ? this.className : (this.attrs[attrName] ?? null);
      if (actual === null) return false;
      if (op === "*" && expected !== undefined) {
        if (!actual.includes(expected)) return false;
      } else if (expected !== undefined && m[0].includes("=")) {
        if (actual !== expected) return false;
      }
    }
    return true;
  }

  matches(selectorList: string): boolean {
    return selectorList.split(",").some((part) => {
      const tokens = part.trim().split(/\s+/);
      const leaf = tokens[tokens.length - 1]!;
      if (!this.matchesSingle(leaf)) return false;
      if (tokens.length === 1) return true;
      let cur = this.parentElement;
      for (let idx = tokens.length - 2; idx >= 0; idx--) {
        while (cur && !cur.matchesSingle(tokens[idx]!)) cur = cur.parentElement;
        if (!cur) return false;
        cur = cur.parentElement;
      }
      return true;
    });
  }

  closest(selectorList: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selectorList)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selectorList: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const c of node.children) {
        if (c.matches(selectorList)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selectorList: string): FakeElement | null {
    return this.querySelectorAll(selectorList)[0] ?? null;
  }
}

function withFakeDom<T>(root: FakeElement, fn: () => Promise<T> | T, opts?: { bodyInnerText?: () => string; href?: string }): Promise<T> {
  const prev = {
    document: (globalThis as any).document,
    window: (globalThis as any).window,
    location: (globalThis as any).location,
    HTMLElement: (globalThis as any).HTMLElement,
    HTMLInputElement: (globalThis as any).HTMLInputElement,
    HTMLTextAreaElement: (globalThis as any).HTMLTextAreaElement,
    HTMLButtonElement: (globalThis as any).HTMLButtonElement,
    KeyboardEvent: (globalThis as any).KeyboardEvent,
    Event: (globalThis as any).Event,
  };

  class FakeInputElement extends FakeElement {}
  class FakeTextAreaElement extends FakeElement {}
  class FakeButtonElement extends FakeElement {}

  const href = opts?.href ?? DOUDIAN_PAGE_URLS.aftersale_list;
  const u = new URL(href);
  (globalThis as any).HTMLElement = FakeElement;
  (globalThis as any).HTMLInputElement = FakeInputElement;
  (globalThis as any).HTMLTextAreaElement = FakeTextAreaElement;
  (globalThis as any).HTMLButtonElement = FakeButtonElement;
  (globalThis as any).Event = class { type: string; constructor(type: string) { this.type = type; } };
  (globalThis as any).KeyboardEvent = class { type: string; key: string; constructor(type: string, init?: { key?: string }) { this.type = type; this.key = init?.key ?? ""; } };
  (globalThis as any).location = { href, hostname: u.hostname, pathname: u.pathname, search: u.search };
  (globalThis as any).window = {
    innerHeight: 700,
    scrollY: 0,
    scrollTo: () => {},
    getComputedStyle: (el: FakeElement) => ({
      display: el.visible ? "block" : "none",
      visibility: el.visible ? "visible" : "hidden",
      opacity: el.visible ? "1" : "0",
      overflowY: el.overflowY,
      overflow: el.overflowY,
    }),
  };
  (globalThis as any).document = {
    body: {
      get innerText() {
        return opts?.bodyInnerText ? opts.bodyInnerText() : root.textContent;
      },
    },
    documentElement: { scrollHeight: 700 },
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    dispatchEvent: () => true,
  };

  return Promise.resolve()
    .then(() => fn())
    .finally(() => {
      Object.assign(globalThis as any, prev);
    });
}

test("S-01: Multi-SKU order row parses unambiguous sub-orders cleanly and flags ambiguous multi-SKU rows without fabricating totalQty on SKU #1", () => {
  const nowMs = Date.parse("2026-12-09T12:00:00+08:00");

  // 1) Ambiguous multi-SKU parent row with totalCell "共 3 件" and no distinct sub-order IDs:
  //    MUST NOT assign qty=3 to SKU #1, MUST flag with 多SKU合单需核对 and route to manual_hold!
  const ambiguous = parseOnlinePostRowItems({
    extId: "6941000000000001001",
    goodsCell: "【钩织花】商家编码：TZ-A01 默认×1 | 【钩织花】商家编码：TZ-B02 默认×2",
    totalCell: "共 3 件",
    amountCell: "¥147.00",
    recvCell: "周*，138****0001 浙江省杭州市西湖区",
    noteCell: "暂无备注",
    timeCell: "2026/12/09 10:00:00",
    fullText: "6941000000000001001 | 商家编码：TZ-A01 ×1 | 商家编码：TZ-B02 ×2 | 共 3 件 | ¥147.00",
    nowMs,
  });
  assert.equal(ambiguous.items.length, 1);
  assert.equal(ambiguous.items[0]!.skuCode, "TZ-A01");
  assert.equal(ambiguous.items[0]!.qty, 1, "Must NEVER fabricate totalQty=3 onto SKU #1");
  assert.ok(ambiguous.items[0]!.doudianRiskTags?.includes("多SKU合单需核对"));
  assert.match(ambiguous.items[0]!.buyerNote ?? "", /多SKU合单需核对/);
  assert.equal(
    classifyDoudianPreDispatchAction({
      buyerNote: ambiguous.items[0]!.buyerNote,
      doudianRiskTags: ambiguous.items[0]!.doudianRiskTags,
    }),
    "hold_for_review",
    "Ambiguous multi-SKU row must hold for manual review in cloud instead of auto-dispatching",
  );
  assert.ok(ambiguous.warnings.some((w) => w.includes("TZ-A01") && w.includes("TZ-B02")));

  // 2) Ambiguous multi-SKU parent row with NO per-item qty (only "共 4 件") -> qty=1, never 4!
  const noPerItemQty = parseOnlinePostRowItems({
    extId: "6941000000000001002",
    goodsCell: "商家编码：TZ-A01 商家编码：TZ-B02",
    totalCell: "共 4 件",
    amountCell: "¥196.00",
    recvCell: "林*，139****0002 江苏省苏州市",
    noteCell: "",
    timeCell: "2026/12/09 10:00:00",
    fullText: "6941000000000001002 | 商家编码：TZ-A01 商家编码：TZ-B02 | 共 4 件",
    nowMs,
  });
  assert.equal(noPerItemQty.items[0]!.qty, 1);
  assert.ok(noPerItemQty.items[0]!.doudianRiskTags?.includes("多SKU合单需核对"));

  // 3) Unambiguous multi-SKU sub-rows with distinct 商品单ID + per-item SKU + qty summing to totalQty:
  const unambiguous = parseOnlinePostRowItems({
    extId: "6941000000000001003",
    goodsCell: "商家编码：TZ-A01 ×1 商品单ID:6941000000000001011 | 商家编码：TZ-B02 ×2 商品单ID:6941000000000001012",
    subItemTexts: [
      "商家编码：TZ-A01 ×1 ¥49.00 商品单ID:6941000000000001011",
      "商家编码：TZ-B02 ×2 ¥98.00 商品单ID:6941000000000001012",
    ],
    totalCell: "共 3 件",
    amountCell: "¥147.00",
    recvCell: "王*，137****0003 浙江省宁波市",
    noteCell: "",
    timeCell: "2026/12/09 10:00:00",
    fullText: "6941000000000001003 | 共 3 件",
    nowMs,
  });
  assert.equal(unambiguous.items.length, 2);
  assert.equal(unambiguous.items[0]!.externalOrderId, "6941000000000001011");
  assert.equal(unambiguous.items[0]!.parentExternalOrderId, "6941000000000001003");
  assert.equal(unambiguous.items[0]!.skuCode, "TZ-A01");
  assert.equal(unambiguous.items[0]!.qty, 1);
  assert.equal(unambiguous.items[1]!.externalOrderId, "6941000000000001012");
  assert.equal(unambiguous.items[1]!.parentExternalOrderId, "6941000000000001003");
  assert.equal(unambiguous.items[1]!.skuCode, "TZ-B02");
  assert.equal(unambiguous.items[1]!.qty, 2);
  assert.equal(unambiguous.warnings.length, 0);

  // 4) Single SKU row keeps totalQty=3 cleanly with no false multi-SKU warning
  const singleSku = parseOnlinePostRowItems({
    extId: "6941000000000001004",
    goodsCell: "【钩织花】商家编码：TZ-A01 默认",
    totalCell: "共 3 件",
    amountCell: "¥147.00",
    recvCell: "陈*，136****0004 浙江省杭州市",
    noteCell: "",
    timeCell: "2026/12/09 10:00:00",
    fullText: "6941000000000001004 | 商家编码：TZ-A01 | 共 3 件",
    nowMs,
  });
  assert.equal(singleSku.items.length, 1);
  assert.equal(singleSku.items[0]!.skuCode, "TZ-A01");
  assert.equal(singleSku.items[0]!.qty, 3);
  assert.equal(singleSku.items[0]!.doudianRiskTags, undefined);
});

test("S-03: P0_CANCEL_UNPICKED_WAYBILL confirms pickup cancellation to cloud and transitions cancel_pickup_pending out in real cloud", async () => {
  const { db, now, ctx } = mkCloudFixture();
  const pkg1: OrderPackageDoc = {
    _id: "pkg_cancel_1",
    channel: "douyin_online",
    poolTarget: "live",
    orderIds: ["ord_cancel_1"],
    externalOrderIds: ["6941000000000003001"],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [{
      skuCode: "TZ-01", qty: 1, standardMin: 60, yarnBomSnapshot: [],
      materialCostFen: asFen(200), craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(300), weaverShipShareFen: asFen(200), saleType: "made_to_order",
    }],
    totalMin: 60,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "required",
    status: "ready_to_ship",
    aftersaleState: "cancel_pickup_pending",
    assignedWeaverId: "usr_w_cancel_1",
    dispatchableAt: now,
    version: 1,
    updatedAt: now,
  };
  const ord1: OrderDoc = {
    _id: "ord_cancel_1", channel: "douyin_online", externalOrderId: "6941000000000003001", skuCode: "TZ-01",
    qty: 1, totalPaidFen: asFen(4900), buyerShipFeeFen: asFen(0), status: "paid", paidAt: now, createdAt: now, updatedAt: now,
  };
  const ship1: ShipmentDoc = {
    _id: "ship_pkg_cancel_1", packageId: "pkg_cancel_1", fulfillMode: "douyin_online",
    trackingNo: "YD_CANCEL_1", carrierCode: "yunda", status: "pickup_scheduled", pickupRetryCount: 0, version: 1, updatedAt: now,
  };
  await db.insert(COLLECTIONS.ORDER_PACKAGES, pkg1);
  await db.insert(COLLECTIONS.ORDERS, ord1);
  await db.insert(COLLECTIONS.SHIPMENTS, ship1);

  const confirmCalls: any[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.getCopilotStateSnapshot") {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          knownActiveExternalOrderIds: [],
          readyDispatchGroups: [],
          deferredDispatchCount: 0,
          autoReshipTasks: [],
          urgentCancelShipments: [
            { packageId: "pkg_cancel_1", externalOrderIds: ["6941000000000003001"], trackingNo: "YD_CANCEL_1", reason: "买家确认退单" },
            { packageId: "pkg_cancel_2", externalOrderIds: ["6941000000000003002"], trackingNo: "YD_PICKED_2", reason: "买家确认退单" },
          ],
          flagSyncTasks: [],
          pickupTrackingOrderIds: [],
          addressTodos: [],
        },
      }), { status: 200 });
    }
    if (req.action === "admin.confirmDouyinPickupCancelled") {
      confirmCalls.push(req.payload);
      if (req.payload.packageId === "pkg_cancel_1") {
        const cloudRes = await dispatchCloudAction(ctx, "admin.confirmDouyinPickupCancelled", req.payload);
        return new Response(JSON.stringify(cloudRes), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, data: { outcome: req.payload.outcome } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({
      storage: { [SETTINGS_KEY]: { ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.tok", adminTokenExpiresAt: Date.now() + 3_600_000 } },
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_SCRAPE_ONLINE_POST_PENDING") {
          return { rows: [], warnings: [], completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 } };
        }
        if (cmd.type === "P0_CANCEL_UNPICKED_WAYBILL") {
          if (cmd.payload.externalOrderId === "6941000000000003001") {
            return { cancelled: true, reason: "已自动取消未揽收寄件（预扣 ¥3.50 自动退回）" };
          }
          return { cancelled: false, reason: "快递员已扫描揽收，禁止自动取消寄件" };
        }
        return {};
      },
    });
    resetStateStoreMemoryForTest();

    const res = await runAutoOrderSync();
    assert.equal(res.ok, true);
    assert.equal(confirmCalls.length, 2);
    assert.equal(confirmCalls[0].packageId, "pkg_cancel_1");
    assert.equal(confirmCalls[0].trackingNo, "YD_CANCEL_1");
    assert.equal(confirmCalls[0].outcome, "cancelled");
    assert.equal(confirmCalls[1].packageId, "pkg_cancel_2");
    assert.equal(confirmCalls[1].outcome, "already_picked_up");

    // Verify real cloud transitioned pkg_cancel_1 out of cancel_pickup_pending -> cancelled_made / resolved!
    const updatedPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_cancel_1");
    assert.equal(updatedPkg?.status, "cancelled_made");
    assert.equal(updatedPkg?.aftersaleState, "resolved");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("S-05: Aftersale stage classification (pending_review vs confirmed), closedOrderIds exclusion & <=500 chunked commit", async () => {
  assert.equal(classifyAftersaleStage("refunded", "退款成功"), "confirmed");
  assert.equal(classifyAftersaleStage("refunding", "待平台介入"), "confirmed");
  assert.equal(classifyAftersaleStage("refunding", "仲裁中"), "confirmed");
  assert.equal(classifyAftersaleStage("refunding", "待买家退货"), "confirmed");
  assert.equal(classifyAftersaleStage("refunding", "退货中"), "confirmed");
  assert.equal(classifyAftersaleStage("refunding", "待商家收货"), "confirmed");
  assert.equal(classifyAftersaleStage("refunding", "退款中"), "confirmed");
  assert.equal(classifyAftersaleStage("refunding", "待商家处理"), "pending_review");
  assert.equal(classifyAftersaleStage("refunding", "待商家审核"), "pending_review");
  assert.equal(classifyAftersaleStage("refunding", "退款申请中"), "pending_review");

  // 1) DOM test: scrape 4 orders (pending_review, confirmed platform intervention, closed only, and closed+confirmed mixed)
  const root = new FakeElement("div");
  const table = new FakeElement("table");
  const thead = new FakeElement("thead");
  const headTr = new FakeElement("tr");
  headTr.append(new FakeElement("th", { textContent: "订单信息" }), new FakeElement("th", { textContent: "售后状态" }));
  thead.append(headTr);
  const tbody = new FakeElement("tbody");
  const mkRow = (oid: string, status: string) => {
    const tr = new FakeElement("tr");
    tr.append(
      new FakeElement("td", { textContent: `订单编号：${oid}` }),
      new FakeElement("td", { textContent: status }),
    );
    return tr;
  };
  tbody.append(
    mkRow("6941000000000005001", "待商家处理"),
    mkRow("6941000000000005002", "待平台介入"),
    mkRow("6941000000000005003", "买家已撤销"),
    mkRow("6941000000000005004", "买家已撤销"),
    mkRow("6941000000000005004", "退款成功"),
  );
  table.append(thead, tbody);
  root.append(table);

  await withFakeDom(root, async () => {
    const q = await handleQueryAftersalesByOrders({
      orderIds: [
        "6941000000000005001",
        "6941000000000005002",
        "6941000000000005003",
        "6941000000000005004",
      ],
    });
    const byId = new Map(q.rows.map((r) => [r.externalOrderId, r]));
    assert.equal(byId.get("6941000000000005001")?.stage, "pending_review");
    assert.equal(byId.get("6941000000000005002")?.stage, "confirmed");
    assert.equal(byId.get("6941000000000005004")?.stage, "confirmed");
    assert.equal(byId.get("6941000000000005004")?.refundStatus, "refunded");
    assert.deepEqual(
      q.closedOrderIds,
      ["6941000000000005003"],
      "Must collect closedOrderIds and exclude order 5004 which also has an active/confirmed aftersale row",
    );
  });

  // 2) syncAndReconcile forwards stage AND chunks closedRefundExternalIds <= 500 to admin.commitDouyinCsv
  const commitCalls: any[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.commitDouyinCsv") {
      commitCalls.push(req.payload);
      return new Response(JSON.stringify({ ok: true, data: { autoUnfrozenCount: 1 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: { found: false } }), { status: 200 });
  }) as any;

  try {
    const manyOrderIds = Array.from({ length: 520 }, (_, i) => `694100000000005${String(i).padStart(4, "0")}`);
    const activeId = manyOrderIds[0]!;
    installMockChromeEnv({
      storage: { [SETTINGS_KEY]: { ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.tok", adminTokenExpiresAt: Date.now() + 3_600_000 } },
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_QUERY_AFTERSALES_BY_ORDERS") {
          const batch: string[] = cmd.payload.orderIds;
          const rows = batch.includes(activeId)
            ? [{ externalOrderId: activeId, refundStatus: "refunding", stage: "pending_review", rawStatusText: "待商家处理" }]
            : [];
          const closedOrderIds = batch.filter((id) => id !== activeId);
          return {
            queried: true,
            rows,
            closedOrderIds,
            completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: false, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1, truncatedByMaxPages: false },
          };
        }
        return {};
      },
    });
    resetStateStoreMemoryForTest();

    await queryAftersalesForOrdersAndFlagMakingAlerts(
      { ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.tok" },
      manyOrderIds,
      { syncToBackend: true },
    );
    assert.equal(commitCalls.length, 2, "519 closedRefundExternalIds must be chunked into 2 calls (<= 500 each)");
    assert.equal(commitCalls[0].refundRows.length, 1);
    assert.equal(commitCalls[0].refundRows[0].stage, "pending_review");
    assert.equal(commitCalls[0].closedRefundExternalIds.length, 500);
    assert.equal(commitCalls[1].closedRefundExternalIds.length, 19);
    assert.ok(!commitCalls[0].closedRefundExternalIds.includes(activeId));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("S-08: Immediate per-weaver waybill upload happens before next weaver, and submittedOrderIds are NOT cleared when cloud import fails", async () => {
  const O1 = "6941000000000008001";
  const O2 = "6941000000000008002";
  const groups = [mkDispatchGroup("usr_w81", "ZJ26801", O1), mkDispatchGroup("usr_w82", "ZJ26802", O2)];
  const timeline: string[] = [];
  let failNextLogisticsUpload = false;

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.listDoudianDispatchQueue") {
      return new Response(JSON.stringify({ ok: true, data: { groups, addressTodos: [] } }), { status: 200 });
    }
    if (req.action === "admin.importDouyinLogistics") {
      if (failNextLogisticsUpload) {
        return new Response(JSON.stringify({ ok: false, code: "INTERNAL", message: "transient cloud outage" }), { status: 500 });
      }
      const ids = (req.payload.rows ?? []).map((r: any) => r.externalOrderId).join(",");
      timeline.push(`upload:${ids}`);
      return new Response(JSON.stringify({ ok: true, data: { pickupScheduledUpdated: req.payload.rows.length } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({
      storage: {
        [SETTINGS_KEY]: {
          ...DEFAULT_COPILOT_SETTINGS,
          adminToken: "mock.jwt.tok",
          adminTokenExpiresAt: Date.now() + 3_600_000,
          autopilotMode: "full_auto",
          minPaceDelayMs: 1500,
          maxPaceDelayMs: 1500,
        },
      },
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_PREPARE_DISPATCH_GROUP") {
          const alias = cmd.payload.doudianAddressAlias;
          timeline.push(`prepare:${cmd.payload.weaverNo}`);
          return {
            report: evaluateFourDispatchGates({
              targetOrderIds: cmd.payload.targetOrderIds,
              selectedOrderIds: cmd.payload.targetOrderIds,
              weaverNo: cmd.payload.weaverNo,
              matchedAddressOptions: [alias],
              selectedAddressText: alias,
              selectedCarrierText: "韵达快递",
              primaryCarrier: "韵达快递",
              fallbackCarrier: "中通快递",
              estimatedFreightFen: 320,
              maxFreightFen: 600,
              blockingAlerts: [],
            }),
            steps: [],
            duplicateAddressDetected: false,
            verifiedUniqueAddressCount: 1,
            matchedAddressOptions: [alias],
          };
        }
        if (cmd.type === "P0_VERIFY_AND_SUBMIT_DISPATCH") {
          timeline.push(`submit:${cmd.payload.weaverNo}`);
          return {
            submitted: true,
            reason: "ok",
            report: { selectedCarrierText: "韵达快递", estimatedFreightFen: 320 },
          };
        }
        if (cmd.type === "P0_QUERY_AFTERSALES_BY_ORDERS") {
          return {
            rows: [],
            queried: true,
            completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1, truncatedByMaxPages: false },
          };
        }
        if (cmd.type === "P0_SCRAPE_SHIPPED_WAYBILLS") {
          const qIds: string[] = cmd.payload?.orderIds ?? [O1, O2];
          const rows = qIds.map((id) => ({
            trackingNo: `YD_${id.slice(-4)}`,
            externalOrderIds: [id],
            carrierLabel: "韵达快递",
          }));
          return { rows };
        }
        return {};
      },
    });
    resetStateStoreMemoryForTest();

    // Part A: Weaver 1 waybill uploads IMMEDIATELY after weaver 1 submits, BEFORE weaver 2 prepares!
    const res = await runDispatchWave();
    assert.equal(res.ok, true);
    const idxUpload1 = timeline.indexOf(`upload:${O1}`);
    const idxPrepare2 = timeline.indexOf("prepare:ZJ26802");
    const idxUpload2 = timeline.indexOf(`upload:${O2}`);
    assert.ok(idxUpload1 >= 0 && idxPrepare2 >= 0 && idxUpload2 >= 0, `Unexpected timeline: ${JSON.stringify(timeline)}`);
    assert.ok(idxUpload1 < idxPrepare2, `Weaver 1 waybill must upload before weaver 2 prepares: ${JSON.stringify(timeline)}`);
    assert.equal(getLiveState().submittedOrderIds?.length ?? 0, 0);

    // Part B: Cloud upload failure MUST NOT clear submittedOrderIds prematurely
    getLiveState().submittedAny = true;
    getLiveState().submittedOrderIds = [O1];
    failNextLogisticsUpload = true;
    await captureShippedWaybillsBestEffort({ ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.tok" }, 1, { maxAttempts: 1 });
    assert.deepEqual(getLiveState().submittedOrderIds, [O1], "Failed cloud upload must preserve submittedOrderIds");
    assert.equal(getLiveState().submittedAny, true);

    // Once cloud recovers, retry uploads and THEN clears submittedOrderIds
    failNextLogisticsUpload = false;
    await captureShippedWaybillsBestEffort({ ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.tok" }, 1, { maxAttempts: 1 });
    assert.deepEqual(getLiveState().submittedOrderIds, []);
    assert.equal(getLiveState().submittedAny, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("S-11: autoReship records reship in cloud even when newTrackingNo is delayed, preventing next-cycle re-cancel loop", async () => {
  const { db, now, ctx } = mkCloudFixture();
  const EXT_ID = "6941000000000011001";
  const weaver: UserDoc = {
    _id: "usr_w_reship_11", phone: "13800001111", roles: ["weaver"], verifyLevel: "phone", pool: "live",
    weaverNo: "ZJ26111", realName: "林织女", doudianShopId: "D1", doudianAddrSyncState: "synced",
    doudianAddressAlias: "D1-ZJ26111-林织女", funnelStage: "approved", acceptingOrders: true,
    dailyCapacityMin: 240, creditScore: 100, tags: [], acceptsTrial: false, restDays: [],
    stockQuota: {}, speedFactor: 1, consecutiveTimeouts: 0, createdAt: now, updatedAt: now,
  };
  const pkg: OrderPackageDoc = {
    _id: "pkg_reship_11", channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
    orderIds: ["ord_reship_11"], externalOrderIds: [EXT_ID],
    buyerProvince: "浙江省", buyerCity: "杭州市",
    itemsSnapshot: [{
      skuCode: "TZ-01", qty: 1, standardMin: 60, yarnBomSnapshot: [],
      materialCostFen: asFen(200), craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(300), weaverShipShareFen: asFen(200), saleType: "made_to_order",
    }],
    totalMin: 60, isReadyStockReuse: false, attemptCount: 1, reviewMode: "required",
    status: "ready_to_ship", assignedWeaverId: weaver._id, dispatchableAt: now, version: 1, updatedAt: now,
  };
  const ship: ShipmentDoc = {
    _id: "ship_pkg_reship_11", packageId: pkg._id, fulfillMode: "douyin_online",
    trackingNo: "YD_OLD_11", carrierCode: "yunda", status: "pickup_scheduled",
    reshipRequestedAt: now - 60_000, reshipReason: "快递员爽约", pickupRetryCount: 0, version: 1, updatedAt: now - 60_000,
  };
  await db.insert(COLLECTIONS.USERS, weaver);
  await db.insert(COLLECTIONS.ORDER_PACKAGES, pkg);
  await db.insert(COLLECTIONS.SHIPMENTS, ship);
  await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: `douyin_online:${EXT_ID}`, orderId: "ord_reship_11", packageId: pkg._id, createdAt: now });

  const recordedReships: any[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.getCopilotStateSnapshot") {
      const snapRes = await dispatchCloudAction(ctx, "admin.getCopilotStateSnapshot", req.payload);
      return new Response(JSON.stringify(snapRes), { status: 200 });
    }
    if (req.action === "admin.recordAutoReship") {
      recordedReships.push(req.payload);
      const res = await dispatchCloudAction(ctx, "admin.recordAutoReship", req.payload);
      return new Response(JSON.stringify(res), { status: 200 });
    }
    if (req.action === "admin.importDouyinLogistics") {
      const res = await dispatchCloudAction(ctx, "admin.importDouyinLogistics", req.payload);
      return new Response(JSON.stringify(res), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({
      storage: {
        [SETTINGS_KEY]: {
          ...DEFAULT_COPILOT_SETTINGS,
          adminToken: "mock.jwt.tok",
          adminTokenExpiresAt: Date.now() + 3_600_000,
          autopilotMode: "full_auto",
          enableZeroHumanAutoReship: true,
        },
      },
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_SCRAPE_ONLINE_POST_PENDING") {
          return { rows: [], warnings: [], completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 } };
        }
        if (cmd.type === "P0_SCRAPE_SHIPPED_WAYBILLS") return { rows: [] };
        if (cmd.type === "P0_QUERY_AFTERSALES_BY_ORDERS") {
          return {
            rows: [],
            queried: true,
            completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1, truncatedByMaxPages: false },
          };
        }
        if (cmd.type === "P0_CANCEL_AND_RESHIP_ORDER") {
          // Simulate Doudian >9s async waybill delay: reshipped=true, newTrackingNo=undefined!
          return { reshipped: true, waybillPending: true, newCarrierCode: "jtexpress", reason: "重约已提交，新运单号将在下周期自动补回传" };
        }
        return {};
      },
    });
    resetStateStoreMemoryForTest();

    const sync1 = await runAutoOrderSync();
    assert.equal(sync1.ok, true);
    assert.equal(recordedReships.length, 1, "Must call admin.recordAutoReship even when newTrackingNo is delayed");
    assert.ok(recordedReships[0].newTrackingNo.startsWith("PENDING_RESHIP_"));
    assert.equal(recordedReships[0].newCarrierCode, "jtexpress");

    // Next cycle snapshot MUST NOT re-emit autoReshipTasks (preventing re-cancel & blacklisting jtexpress!)
    const nextSnap = await dispatchCloudAction(ctx, "admin.getCopilotStateSnapshot", { doudianShopId: "D1" });
    assert.equal(nextSnap.ok, true);
    assert.equal((nextSnap as any).data.autoReshipTasks.length, 0, "Next cycle must NOT re-cancel newly issued reship");
    assert.ok((nextSnap as any).data.pickupTrackingOrderIds.includes(EXT_ID), "Order stays in pickupTrackingOrderIds to backfill real waybill");

    // When Doudian allocates the real trackingNo later, importDouyinLogistics cleanly overwrites placeholder
    const backfill = await dispatchCloudAction(ctx, "admin.importDouyinLogistics", {
      rows: [{ externalOrderId: EXT_ID, trackingNo: "JT_REAL_998877", carrierCode: "jtexpress" }],
    });
    assert.equal(backfill.ok, true);
    const updatedShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, "ship_pkg_reship_11");
    assert.equal(updatedShip?.trackingNo, "JT_REAL_998877");
    assert.equal(updatedShip?.carrierCode, "jtexpress");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("A-01: Strict adminBridge allowlist rejects arbitrary *.tcloudbaseapp.com and requires operator confirmation on cross-origin pairing", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "manifest.json"), "utf8"));
  assert.ok(!JSON.stringify(manifest).includes("https://*.tcloudbaseapp.com/*"), "Wildcard *.tcloudbaseapp.com must be removed from manifest");
  assert.equal(isAllowedAdminBridgeTabUrl("https://evil-tenant-999.tcloudbaseapp.com/admin"), false);
  assert.equal(isAllowedAdminBridgeTabUrl("https://gengduomi-d2gx44r3jda1fb1c4-1440904924.tcloudbaseapp.com/admin/index.html"), true);

  const prodEndpoint = "https://gengduomi-d2gx44r3jda1fb1c4-1440904924.ap-shanghai.app.tcloudbase.com/wxtz-api";
  const localEndpoint = "http://127.0.0.1:3880/wxtz-api";
  const crossOriginCode = encodePairingCode({
    endpointUrl: localEndpoint,
    deviceId: "dev_0123456789abcdef",
    refreshToken: "wxtzrt_cross_origin_secret_token_99",
  });

  let refreshCalls = 0;
  let syncCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.refreshSession") {
      refreshCalls++;
      return new Response(JSON.stringify({
        ok: true,
        data: {
          token: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiIsImV4cCI6MTk5OTk5OTk5OTAwMH0.sig_new",
          expiresAt: Date.now() + 12 * 3_600_000,
          sub: "usr_admin",
          deviceId: "dev_0123456789abcdef",
          refreshToken: "wxtzrt_rotated_9999999999999999",
          refreshExpiresAt: Date.now() + 30 * 86_400_000,
        },
      }), { status: 200 });
    }
    if (req.action === "admin.getCopilotStateSnapshot") {
      syncCalls++;
      return new Response(JSON.stringify({ ok: true, data: { knownActiveExternalOrderIds: [], readyDispatchGroups: [], deferredDispatchCount: 0, autoReshipTasks: [], urgentCancelShipments: [], flagSyncTasks: [], pickupTrackingOrderIds: [] } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as any;

  try {
    const storage: Record<string, any> = {
      [SETTINGS_KEY]: {
        ...DEFAULT_COPILOT_SETTINGS,
        endpointUrl: prodEndpoint,
        adminToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiIsImV4cCI6MTk5OTk5OTk5OTAwMH0.sig_prod",
        deviceId: "dev_aaaa1111bbbb2222",
        refreshToken: "wxtzrt_prod_refresh_token_123456",
      },
    };
    installMockChromeEnv({ storage });
    resetStateStoreMemoryForTest();

    // 1) Arbitrary *.tcloudbaseapp.com tab is rejected by serviceWorker
    const evilResp = await handleBackgroundMessage(
      { type: "BG_ADMIN_BRIDGE_PAIR", payload: { pairingCode: crossOriginCode } },
      { id: "wave6-ext-id", tab: { url: "https://attacker-12345.tcloudbaseapp.com/index.html" } },
    );
    assert.equal(evilResp.ok, false);
    assert.equal(refreshCalls, 0);

    // 2) Trusted admin bridge tab pushing a DIFFERENT endpoint origin -> deferred for operator confirmation!
    const pendingResp = await handleBackgroundMessage(
      { type: "BG_ADMIN_BRIDGE_PAIR", payload: { pairingCode: crossOriginCode } },
      { id: "wave6-ext-id", tab: { url: "https://gengduomi-d2gx44r3jda1fb1c4-1440904924.tcloudbaseapp.com/admin/index.html" } },
    );
    assert.equal(pendingResp.ok, true);
    assert.equal((pendingResp.data as any)?.pendingConfirmation, true);
    assert.equal(refreshCalls, 0, "Must NOT exchange refresh token before operator confirmation");
    assert.equal(syncCalls, 0, "Must NOT trigger runAutoOrderSync before operator confirmation");
    assert.equal((await loadSettings()).endpointUrl, prodEndpoint, "Configured endpointUrl must remain unchanged");
    assert.equal((await loadPendingBridgePair())?.targetEndpointUrl, localEndpoint);
    assert.ok(storage[PENDING_BRIDGE_PAIR_KEY]);

    const exc = getLiveState().exceptions.find((e) => e.id === "system:pending_bridge_pair");
    assert.ok(exc, "Must surface pending pairing confirmation card in sidepanel inbox");
    const cardHtml = renderExceptionCard(exc!);
    assert.match(cardHtml, /data-exc-act="approve-bridge-pair"/);
    assert.match(cardHtml, /data-exc-act="reject-bridge-pair"/);

    // 3) Reject keeps prod endpoint untouched
    const rejectResp = await handleBackgroundMessage(
      { type: "BG_RESOLVE_PENDING_BRIDGE_PAIR", payload: { approve: false } },
      { id: "wave6-ext-id" },
    );
    assert.equal(rejectResp.ok, true);
    assert.equal((await loadSettings()).endpointUrl, prodEndpoint);
    assert.equal(await loadPendingBridgePair(), null);

    // 4) Re-request and approve completes switch to localEndpoint
    await handleBackgroundMessage(
      { type: "BG_ADMIN_BRIDGE_PAIR", payload: { pairingCode: crossOriginCode } },
      { id: "wave6-ext-id", tab: { url: "http://127.0.0.1:3880/admin/" } },
    );
    const approveResp = await handleBackgroundMessage(
      { type: "BG_RESOLVE_PENDING_BRIDGE_PAIR", payload: { approve: true } },
      { id: "wave6-ext-id" },
    );
    assert.equal(approveResp.ok, true);
    assert.equal(refreshCalls, 1);
    assert.equal((await loadSettings()).endpointUrl, localEndpoint);
    assert.equal(await loadPendingBridgePair(), null);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("F-04: runAutoReconcile sends per-line un-aggregated shipping bills with stable billKeys (zero Day-1 double-counting)", async () => {
  const { db, now, ctx } = mkCloudFixture();
  await db.insert(COLLECTIONS.SHIPMENTS, {
    _id: "ship_f04_1",
    packageId: "pkg_f04_1",
    fulfillMode: "douyin_online",
    trackingNo: "JT_F04_001",
    carrierCode: "jtexpress",
    status: "in_transit",
    pickupRetryCount: 0,
    version: 1,
    updatedAt: now,
  } satisfies ShipmentDoc);

  let billRowsForDay: any[] = [];
  const submittedBillBatches: any[][] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.reconcileDouyinShippingBills") {
      submittedBillBatches.push(req.payload.bills);
      const res = await dispatchCloudAction(ctx, "admin.reconcileDouyinShippingBills", req.payload);
      return new Response(JSON.stringify(res), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({
      storage: { [SETTINGS_KEY]: { ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.tok", adminTokenExpiresAt: Date.now() + 3_600_000 } },
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_SCRAPE_PARCEL_CENTER_DOM") {
          return { rows: [], completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 } };
        }
        if (cmd.type === "P0_SCRAPE_SHIPPING_BILLS_DOM") {
          return { rows: billRowsForDay, completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: false, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 } };
        }
        return {};
      },
    });
    resetStateStoreMemoryForTest();

    // Day 1: pre-deducted fee B1 = ¥1.80
    billRowsForDay = [
      { trackingNo: "JT_F04_001", amountFen: 180, feeType: "配送费（预扣）", settlementTimestamp: "2026-12-08 10:00", billId: "B1" },
    ];
    await runAutoReconcile(true);
    let ship = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, "ship_f04_1");
    assert.equal(ship?.shippingCostFen, 180);

    // Day 2: B1 = ¥1.80 STILL visible + new weight diff B2 = ¥1.00
    billRowsForDay = [
      { trackingNo: "JT_F04_001", amountFen: 180, feeType: "配送费（预扣）", settlementTimestamp: "2026-12-08 10:00", billId: "B1" },
      { trackingNo: "JT_F04_001", amountFen: 100, feeType: "配送费（续重补差）", settlementTimestamp: "2026-12-09 08:00", billId: "B2" },
    ];
    await runAutoReconcile(true);

    // Must send 2 independent per-line entries with stable billKeys (NOT 1 aggregated 280 entry)
    assert.equal(submittedBillBatches[1]!.length, 2);
    assert.equal(submittedBillBatches[1]![0].billKey, "JT_F04_001|id:B1");
    assert.equal(submittedBillBatches[1]![1].billKey, "JT_F04_001|id:B2");

    ship = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, "ship_f04_1");
    assert.equal(ship?.shippingCostFen, 280, "Day 1 fee B1 must NEVER be double-counted on Day 2 (280, not 460)");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Q-03: ALARM_DAILY_CLOCK stamps dateKey only after clean completion, and cold-start tabs.onUpdated hydrates before recovery", async () => {
  const cst0935 = Date.parse("2026-12-09T09:35:00+08:00");
  const cst1540 = Date.parse("2026-12-09T15:40:00+08:00");
  const storage: Record<string, any> = {
    [SETTINGS_KEY]: {
      ...DEFAULT_COPILOT_SETTINGS,
      adminToken: "mock.jwt.tok",
      adminTokenExpiresAt: Date.now() + 3_600_000,
      autopilotEnabled: true,
      reconcileTimeCst: "09:30",
      dispatchTimeCst: "15:30",
    },
  };
  installMockChromeEnv({ storage, tabUrl: DOUDIAN_PAGE_URLS.online_post });
  resetStateStoreMemoryForTest();

  // 1) Interrupted reconcile (paused_captcha) MUST NOT stamp reconcileDateKey
  await handleAlarmEvent(
    { name: ALARM_DAILY_CLOCK, scheduledTime: cst0935 },
    {
      runAutoOrderSync: async () => ({ ok: true }),
      runAutoReconcile: async () => {
        await pauseAutopilot("paused_captcha", { id: "captcha:reconcile", kind: "captcha", severity: "critical", title: "滑块", detail: "滑块" });
        return { ok: false, summary: "paused" };
      },
      runDispatchWave: async () => ({ ok: true }),
    },
    cst0935,
  );
  assert.equal((await loadDailyProgress(cst0935)).reconcileDateKey, undefined, "Captcha-interrupted reconcile must not stamp reconcileDateKey");

  // Recover and rerun cleanly -> now reconcileDateKey IS stamped
  getLiveState().phase = "idle";
  getLiveState().exceptions = [];
  await handleAlarmEvent(
    { name: ALARM_DAILY_CLOCK, scheduledTime: cst0935 },
    {
      runAutoOrderSync: async () => ({ ok: true }),
      runAutoReconcile: async () => ({ ok: true, summary: "done" }),
      runDispatchWave: async () => ({ ok: true }),
    },
    cst0935,
  );
  assert.equal((await loadDailyProgress(cst0935)).reconcileDateKey, "2026-12-09");

  // 2) Interrupted dispatch (throws or paused_auth_expired) MUST NOT stamp dispatchAttemptedDateKey
  await handleAlarmEvent(
    { name: ALARM_DAILY_CLOCK, scheduledTime: cst1540 },
    {
      runAutoOrderSync: async () => ({ ok: true }),
      runAutoReconcile: async () => ({ ok: true }),
      runDispatchWave: async () => {
        await pauseAutopilot("paused_auth_expired", { id: "auth:expired", kind: "auth_expired", severity: "critical", title: "过期", detail: "过期" });
        return { ok: false };
      },
    },
    cst1540,
  );
  assert.equal((await loadDailyProgress(cst1540)).dispatchAttemptedDateKey, undefined, "Auth-interrupted dispatch must not stamp dispatchAttemptedDateKey");

  // 3) Cold-start MV3 SW wakeup on tabs.onUpdated hydrates paused_auth_expired from storage BEFORE checking phase!
  assert.equal(storage[AUTOPILOT_STATE_KEY].phase, "paused_auth_expired");
  resetStateStoreMemoryForTest();
  assert.equal(getLiveState().phase, "idle", "In-memory phase starts as idle on cold SW restart");

  const recovered = await handleDoudianTabUpdated(101, { status: "complete" }, { url: DOUDIAN_PAGE_URLS.online_post });
  assert.equal(recovered, true, "tabs.onUpdated must hydrate storage first and recover paused_auth_expired");
  assert.equal(getLiveState().phase, "idle");
  assert.equal(getLiveState().exceptions.some((e) => e.id === "auth:expired"), false);
});

test("Q-05: Aftersale virtual scroll + accurate truncatedByMaxPages, truncated pending skips vanished inference, 20-order batch chunking, and accurate flag sync", async () => {
  // 1) Virtual scroll + accurate truncatedByMaxPages in handleQueryAftersalesByOrders
  const root = new FakeElement("div");
  const scroller = new FakeElement("div", {
    className: "aurora-table-body",
    scrollHeight: 600,
    clientHeight: 200,
    overflowY: "auto",
  });
  const table = new FakeElement("table");
  const thead = new FakeElement("thead");
  const hTr = new FakeElement("tr");
  hTr.append(new FakeElement("th", { textContent: "订单信息" }), new FakeElement("th", { textContent: "售后状态" }));
  thead.append(hTr);
  const tbody = new FakeElement("tbody");

  const mkRow = (oid: string, status: string) => {
    const tr = new FakeElement("tr");
    tr.append(new FakeElement("td", { textContent: `订单编号：${oid}` }), new FakeElement("td", { textContent: status }));
    return tr;
  };
  const renderVirtualSlice = () => {
    tbody.children = [];
    if (scroller.scrollTop < 120) tbody.append(mkRow("6941000000000009001", "退款成功"));
    else tbody.append(mkRow("6941000000000009002", "待商家处理"));
  };
  scroller.onScroll = renderVirtualSlice;
  renderVirtualSlice();
  table.append(thead, tbody);
  scroller.append(table);
  // Enabled Next Page button -> when maxPages: 1, truncatedByMaxPages MUST be true!
  const nextPageBtn = new FakeElement("li", { className: "aurora-pagination-next", attrs: { "aria-label": "下一页" } });
  root.append(scroller, nextPageBtn);

  await withFakeDom(root, async () => {
    const res = await handleQueryAftersalesByOrders({
      orderIds: ["6941000000000009001", "6941000000000009002"],
      maxPages: 1,
    });
    assert.deepEqual(
      res.rows.map((r) => r.externalOrderId).sort(),
      ["6941000000000009001", "6941000000000009002"],
      "Must scroll virtualized table container to collect off-screen rows",
    );
    assert.equal(res.completeness.truncatedByMaxPages, true, "Must compute truncatedByMaxPages accurately (never hardcode false)");
  });

  // 2) 20-order batch chunking in queryAftersalesForOrdersAndFlagMakingAlerts
  const queryBatchSizes: number[] = [];
  installMockChromeEnv({
    storage: { [SETTINGS_KEY]: { ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.tok", adminTokenExpiresAt: Date.now() + 3_600_000 } },
    onTabCommand: (_tabId, cmd) => {
      if (cmd.type === "P0_QUERY_AFTERSALES_BY_ORDERS") {
        queryBatchSizes.push(cmd.payload.orderIds.length);
        return {
          queried: true,
          rows: [],
          closedOrderIds: [],
          completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1, truncatedByMaxPages: false },
        };
      }
      return {};
    },
  });
  resetStateStoreMemoryForTest();
  const ids45 = Array.from({ length: 45 }, (_, i) => `694100000000009${String(i).padStart(4, "0")}`);
  await queryAftersalesForOrdersAndFlagMakingAlerts({ ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.tok" }, ids45, { syncToBackend: false });
  assert.deepEqual(queryBatchSizes, [20, 20, 5], "Must chunk P0_QUERY_AFTERSALES_BY_ORDERS into batches <= 20");

  // 3) Truncated pendingRes skips vanished inference + accurate flag sync only records actually matched packages
  let aftersaleQueriesDuringTruncatedSync = 0;
  const syncedFlagItems: any[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.getCopilotStateSnapshot") {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          knownActiveExternalOrderIds: ["6941000000000009101", "6941000000000009102"],
          readyDispatchGroups: [],
          deferredDispatchCount: 0,
          autoReshipTasks: [],
          urgentCancelShipments: [],
          flagSyncTasks: [
            { packageId: "pkg_f1", externalOrderIds: ["6941000000000009201"], flagColor: "yellow" },
            { packageId: "pkg_f2", externalOrderIds: ["6941000000000009202"], flagColor: "yellow" },
            { packageId: "pkg_f3", externalOrderIds: ["6941000000000009203"], flagColor: "yellow" },
          ],
          pickupTrackingOrderIds: [],
          addressTodos: [],
        },
      }), { status: 200 });
    }
    if (req.action === "admin.recordSyncedDoudianFlags") {
      syncedFlagItems.push(...(req.payload.items ?? []));
      return new Response(JSON.stringify({ ok: true, data: { updatedCount: req.payload.items.length } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({
      storage: { [SETTINGS_KEY]: { ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.tok", adminTokenExpiresAt: Date.now() + 3_600_000, enableInternalFlagSync: true } },
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_SCRAPE_ONLINE_POST_PENDING") {
          return {
            rows: [{ externalOrderId: "6941000000000009101", skuCode: "TZ-01", qty: 1, paidFen: 4900, province: "浙江省", city: "杭州市", maskedName: "周*", maskedPhone: "138****0001" }],
            warnings: [],
            completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: false, blockingAlerts: [], hasNextPageButton: true, pagesScraped: 3, truncatedByMaxPages: true },
          };
        }
        if (cmd.type === "P0_QUERY_AFTERSALES_BY_ORDERS") {
          aftersaleQueriesDuringTruncatedSync++;
          return { queried: true, rows: [], completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 } };
        }
        if (cmd.type === "P1_APPLY_INTERNAL_FLAGS") {
          // Only 1 of 3 orders actually matched in DOM!
          return { applied: true, count: 1, matchedOrderIds: ["6941000000000009201"], reason: "ok" };
        }
        return {};
      },
    });
    resetStateStoreMemoryForTest();

    const syncRes = await runAutoOrderSync();
    assert.equal(syncRes.ok, true);
    assert.equal(aftersaleQueriesDuringTruncatedSync, 0, "Must NOT infer vanishedOrderIds when pendingRes.completeness.truncatedByMaxPages is true");
    assert.deepEqual(
      syncedFlagItems,
      [{ packageId: "pkg_f1", flagColor: "yellow" }],
      "Must ONLY record packages whose orderIds were actually matched/flagged (never blindly mark whole batch)",
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Q-07: handleCapGoodsStockDownward searches by SKU and resets to page 1 so SKUs on pages 1..N-1 are never missed", async () => {
  // Case A: Parked on page 3 (showing TZ-P3); searching TZ-P1 filters table to TZ-P1 (stock 20) and caps to 8
  {
    let currentSkuRows = [{ sku: "TZ-P3", stock: 12 }];
    let savedStockValue = "";
    const root = new FakeElement("div");

    const searchInput = new FakeElement("input", { attrs: { placeholder: "请输入商家编码" } });
    const table = new FakeElement("table");
    const thead = new FakeElement("thead");
    const hTr = new FakeElement("tr");
    hTr.append(new FakeElement("th", { textContent: "商品信息" }), new FakeElement("th", { textContent: "总库存" }));
    thead.append(hTr);
    const tbody = new FakeElement("tbody");

    const dlg = new FakeElement("div", { attrs: { role: "dialog" }, textContent: "编辑库存" });
    dlg.visible = false;
    const stockInput = new FakeElement("input", { attrs: { placeholder: "库存改为" } });
    const saveBtn = new FakeElement("button", {
      textContent: "保存",
      onClick: () => {
        savedStockValue = stockInput.value;
        dlg.visible = false;
      },
    });
    dlg.append(stockInput, saveBtn);

    const renderRows = () => {
      tbody.children = [];
      for (const r of currentSkuRows) {
        const tr = new FakeElement("tr");
        const tdInfo = new FakeElement("td", { textContent: `商家编码：${r.sku}` });
        const tdStock = new FakeElement("td", { textContent: String(r.stock) });
        const editBtn = new FakeElement("button", {
          textContent: "编辑",
          onClick: () => { dlg.visible = true; },
        });
        tdStock.append(editBtn);
        tr.append(tdInfo, tdStock);
        tbody.append(tr);
      }
    };
    const searchBtn = new FakeElement("button", {
      textContent: "查询",
      onClick: () => {
        if (searchInput.value.trim().toUpperCase() === "TZ-P1") {
          currentSkuRows = [{ sku: "TZ-P1", stock: 20 }];
          renderRows();
        }
      },
    });
    renderRows();
    table.append(thead, tbody);
    root.append(searchInput, searchBtn, table, dlg);

    await withFakeDom(root, async () => {
      const capRes = await handleCapGoodsStockDownward({ skuCode: "TZ-P1", targetSafeStock: 8 });
      assert.equal(capRes.capped, true);
      assert.equal(capRes.previousStock, 20);
      assert.equal(capRes.targetSafeStock, 8);
      assert.equal(savedStockValue, "8");
    }, { href: DOUDIAN_PAGE_URLS.goods_list });
  }

  // Case B: No search input available, parked on page 2 -> resets to page 1, finds TZ-P1 (stock 15), caps to 5
  {
    let activePage = 2;
    let savedStockValue = "";
    const root = new FakeElement("div");
    const table = new FakeElement("table");
    const thead = new FakeElement("thead");
    const hTr = new FakeElement("tr");
    hTr.append(new FakeElement("th", { textContent: "商品信息" }), new FakeElement("th", { textContent: "总库存" }));
    thead.append(hTr);
    const tbody = new FakeElement("tbody");

    const dlg = new FakeElement("div", { attrs: { role: "dialog" }, textContent: "编辑库存" });
    dlg.visible = false;
    const stockInput = new FakeElement("input", { attrs: { placeholder: "库存改为" } });
    const saveBtn = new FakeElement("button", {
      textContent: "保存",
      onClick: () => {
        savedStockValue = stockInput.value;
        dlg.visible = false;
      },
    });
    dlg.append(stockInput, saveBtn);

    const page1Li = new FakeElement("li", { className: "aurora-pagination-item aurora-pagination-item-1", attrs: { title: "1" }, textContent: "1" });
    const page2Li = new FakeElement("li", { className: "aurora-pagination-item aurora-pagination-item-active", attrs: { title: "2" }, textContent: "2" });

    const renderPage = () => {
      tbody.children = [];
      page1Li.className = activePage === 1 ? "aurora-pagination-item aurora-pagination-item-1 aurora-pagination-item-active" : "aurora-pagination-item aurora-pagination-item-1";
      page2Li.className = activePage === 2 ? "aurora-pagination-item aurora-pagination-item-active" : "aurora-pagination-item";
      const row = activePage === 1 ? { sku: "TZ-P1", stock: 15 } : { sku: "TZ-P2", stock: 9 };
      const tr = new FakeElement("tr");
      const tdInfo = new FakeElement("td", { textContent: `商家编码：${row.sku}` });
      const tdStock = new FakeElement("td", { textContent: String(row.stock) });
      tdStock.append(new FakeElement("button", { textContent: "编辑", onClick: () => { dlg.visible = true; } }));
      tr.append(tdInfo, tdStock);
      tbody.append(tr);
    };
    page1Li.onClick = () => { activePage = 1; renderPage(); };
    renderPage();
    table.append(thead, tbody);
    root.append(table, page1Li, page2Li, dlg);

    await withFakeDom(root, async () => {
      const capRes = await handleCapGoodsStockDownward({ skuCode: "TZ-P1", targetSafeStock: 5 });
      assert.equal(capRes.capped, true);
      assert.equal(capRes.previousStock, 15);
      assert.equal(savedStockValue, "5");
    }, { href: DOUDIAN_PAGE_URLS.goods_list });
  }
});

test("Wave2 P0-7: full_auto dispatch and autoReship fail closed on incomplete or active-refund aftersale checks", async () => {
  const O_DISPATCH = "6941000000000090001";
  const O_RESHIP = "6941000000000090002";
  let submitCalls = 0;
  let reshipCalls = 0;

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.action === "admin.listDoudianDispatchQueue") {
      return new Response(JSON.stringify({ ok: true, data: { groups: [mkDispatchGroup("usr_w99", "ZJ26999", O_DISPATCH)], addressTodos: [] } }), { status: 200 });
    }
    if (req.action === "admin.getCopilotStateSnapshot") {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          knownActiveExternalOrderIds: [],
          readyDispatchGroups: [],
          deferredDispatchCount: 0,
          autoReshipTasks: [{
            packageId: "pkg_reship_failclosed",
            externalOrderIds: [O_RESHIP],
            weaverId: "usr_w99",
            weaverNo: "ZJ26999",
            doudianAddressAlias: "D1-ZJ26999-周试",
            trackingNo: "YD_OLD_99",
            failedCarrierCode: "yunda",
            excludedCarriers: ["yunda"],
            blockedCarriers: [],
            preferJdUrgentRelay: false,
            reason: "未上门",
          }],
          urgentCancelShipments: [],
          flagSyncTasks: [],
          pickupTrackingOrderIds: [],
          addressTodos: [],
        },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as any;

  try {
    installMockChromeEnv({
      storage: {
        [SETTINGS_KEY]: {
          ...DEFAULT_COPILOT_SETTINGS,
          adminToken: "mock.jwt.tok",
          adminTokenExpiresAt: Date.now() + 3_600_000,
          autopilotMode: "full_auto",
          enableZeroHumanAutoReship: true,
        },
      },
      onTabCommand: (_tabId, cmd) => {
        if (cmd.type === "P0_PREPARE_DISPATCH_GROUP") {
          const alias = cmd.payload.doudianAddressAlias;
          return {
            report: evaluateFourDispatchGates({
              targetOrderIds: cmd.payload.targetOrderIds,
              selectedOrderIds: cmd.payload.targetOrderIds,
              weaverNo: cmd.payload.weaverNo,
              matchedAddressOptions: [alias],
              selectedAddressText: alias,
              selectedCarrierText: "韵达快递",
              primaryCarrier: "韵达快递",
              fallbackCarrier: "中通快递",
              estimatedFreightFen: 320,
              maxFreightFen: 600,
              blockingAlerts: [],
            }),
            steps: [],
            duplicateAddressDetected: false,
            verifiedUniqueAddressCount: 1,
            matchedAddressOptions: [alias],
          };
        }
        if (cmd.type === "P0_QUERY_AFTERSALES_BY_ORDERS") {
          const qIds: string[] = cmd.payload?.orderIds ?? [];
          if (qIds.includes(O_RESHIP)) {
            return {
              queried: true,
              rows: [{ externalOrderId: O_RESHIP, refundStatus: "refunding", rawStatusText: "仅退款待处理" }],
              completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: false, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 },
            };
          }
          // Return incomplete completeness signal for O_DISPATCH -> must fail closed!
          return {
            queried: true,
            rows: [],
            completeness: { tableHeaderPresent: false, explicitEmptyStateVisible: false, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 0 },
          };
        }
        if (cmd.type === "P0_VERIFY_AND_SUBMIT_DISPATCH") {
          submitCalls++;
          return { submitted: true, reason: "ok", report: {} };
        }
        if (cmd.type === "P0_CANCEL_AND_RESHIP_ORDER") {
          reshipCalls++;
          return { reshipped: true, reason: "ok", newTrackingNo: "JT_999" };
        }
        if (cmd.type === "P0_SCRAPE_ONLINE_POST_PENDING") {
          return { rows: [], warnings: [], completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 1 } };
        }
        return {};
      },
    });
    resetStateStoreMemoryForTest();

    const waveOut = await runDispatchWave();
    assert.equal(waveOut.ok, false);
    assert.equal(submitCalls, 0, "full_auto must NEVER submit when pre-submit aftersale completeness fails");

    resetStateStoreMemoryForTest();
    const syncOut = await runAutoOrderSync();
    assert.equal(syncOut.ok, true);
    assert.equal(reshipCalls, 0, "autoReship must NEVER cancel/reship when live aftersale query flags active refund");
  } finally {
    globalThis.fetch = origFetch;
  }
});
