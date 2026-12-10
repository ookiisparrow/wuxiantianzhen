import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryDb, createMockExternalPorts, signAdminJwt } from "@wxtz/cloud";
import { asFen, type OrderPackageDoc, type ShipmentDoc, type UserDoc } from "@wxtz/shared";
import { classifyPageUrl, evaluateFourDispatchGates } from "../core/extractors.ts";
import { DEFAULT_COPILOT_SETTINGS, DOUDIAN_PAGE_URLS, type DoudianDispatchGroupItem, type ScrapedAddressRow } from "../core/types.ts";
import { SETTINGS_KEY, resetStateStoreMemoryForTest } from "../background/runtime.ts";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export const PKG_DIR = path.join(ROOT, "packages/doudian-copilot");

export function readAllTsFilesRecursive(dir: string): Array<{ relPath: string; content: string }> {
  const out: Array<{ relPath: string; content: string }> = [];
  const walk = (cur: string) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) { if (ent.name !== "__tests__") walk(full); }
      else if (ent.isFile() && ent.name.endsWith(".ts") && !ent.name.endsWith(".d.ts")) out.push({ relPath: path.relative(PKG_DIR, full), content: fs.readFileSync(full, "utf8") });
    }
  };
  walk(dir);
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

export type GateInput = Parameters<typeof evaluateFourDispatchGates>[0];
export const mkGateInput = (ov: Partial<GateInput> = {}): GateInput => ({
  targetOrderIds: ["6941000000000000001"], selectedOrderIds: ["6941000000000000001"], weaverNo: "ZJ26108",
  matchedAddressOptions: ["D1-ZJ26108-林织巧"], selectedAddressText: "D1-ZJ26108-林织巧", selectedCarrierText: "中通快递",
  primaryCarrier: "中通快递", fallbackCarrier: "韵达快递", estimatedFreightFen: 290, maxFreightFen: 600, blockingAlerts: [], ...ov,
});
export const mkDispatchGroup = (id: string, no: string, orderId: string, ov: Partial<DoudianDispatchGroupItem> = {}): DoudianDispatchGroupItem => ({
  weaverId: id, weaverNo: no, doudianShopId: "D1", doudianAddressAlias: `D1-${no}-测试织女`, doudianAddrSyncState: "synced",
  packageCount: 1, pickupScheduledCount: 0, unscheduledPackageCount: 1, riskLevel: "single", commaOrderIds: orderId, unscheduledCommaOrderIds: orderId,
  packages: [{ packageId: `pkg_${id}`, externalOrderIds: [orderId], bagQrCode: `BAG_${id}`, skuSummary: "TZ-01x1", buyerCity: "杭州市" }], ...ov,
});
export const mkAddrRow = (ov: Partial<ScrapedAddressRow> = {}): ScrapedAddressRow => ({
  rowKey: "123993545", first5ColsText: "D1-HB26109-张芳 | 湖北省荆州市 | 偏远无记录", fullRowText: "D1-HB26109-张芳 偏远无记录",
  weaverNo: "HB26109", isDefaultAddress: false, isRemoteNoRecord: true, hasDeleteButton: true, ...ov,
});
export function mkCloudFixture(nowIso = "2026-12-09T12:00:00+08:00", secret = "test-copilot-jwt-secret-min-32-chars-ok") {
  const db = new InMemoryDb(), ports = createMockExternalPorts(), now = Date.parse(nowIso);
  const adminToken = signAdminJwt({ sub: "usr_admin", role: "admin", exp: now + 3_600_000 }, secret);
  return { db, ports, secret, now, ctx: { db, ports, invocationSource: "http_gateway" as const, adminJwtSecret: secret, adminToken, nowUtcMs: now } };
}
export const mkOrderPkg = (now: number, ov: Partial<OrderPackageDoc> = {}): OrderPackageDoc => ({
  _id: "pkg_1", channel: "douyin_online", poolTarget: "live", orderIds: ["ord_1"], externalOrderIds: ["6941000000000000001"],
  buyerProvince: "浙江省", buyerCity: "杭州市",
  itemsSnapshot: [{ skuCode: "TZ-01", qty: 1, standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(200), craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(300), weaverShipShareFen: asFen(200), saleType: "made_to_order" }],
  totalMin: 60, isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", status: "ready_to_ship", assignedWeaverId: "usr_w_1", dispatchableAt: now, version: 1, updatedAt: now, ...ov,
});
export const mkWeaverDoc = (now: number, ov: Partial<UserDoc> = {}): UserDoc => ({
  _id: "usr_w_1", phone: "13800001111", roles: ["weaver"], verifyLevel: "phone", pool: "live", weaverNo: "ZJ26111", realName: "林织女",
  doudianShopId: "D1", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-ZJ26111-林织女", funnelStage: "approved", acceptingOrders: true,
  dailyCapacityMin: 240, creditScore: 100, tags: [], acceptsTrial: false, restDays: [], stockQuota: {}, speedFactor: 1, consecutiveTimeouts: 0, createdAt: now, updatedAt: now, ...ov,
});
export const mkShipmentDoc = (now: number, ov: Partial<ShipmentDoc> = {}): ShipmentDoc => ({
  _id: "ship_1", packageId: "pkg_1", fulfillMode: "douyin_online", trackingNo: "YD_1", carrierCode: "yunda", status: "pickup_scheduled", pickupRetryCount: 0, version: 1, updatedAt: now, ...ov,
});
export const mkEmptySnapshot = (ov: Record<string, unknown> = {}) => ({
  knownActiveExternalOrderIds: [], readyDispatchGroups: [], deferredDispatchCount: 0, autoReshipTasks: [],
  urgentCancelShipments: [], flagSyncTasks: [], pickupTrackingOrderIds: [], addressTodos: [], ...ov,
});
export const mkComplete = (ov: Record<string, unknown> = {}) => ({
  tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [] as string[], hasNextPageButton: false, pagesScraped: 1, truncatedByMaxPages: false, ...ov,
});
export const mkAuthedStorage = (sOv: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Record<string, any> => ({
  [SETTINGS_KEY]: { ...DEFAULT_COPILOT_SETTINGS, adminToken: "mock.jwt.token", adminTokenExpiresAt: Date.now() + 3_600_000, ...sOv }, ...extra,
});
export const mkPrepareRes = (cmd: any, gateOv: Partial<GateInput> = {}) => {
  const alias = cmd.payload.doudianAddressAlias;
  return {
    report: evaluateFourDispatchGates(mkGateInput({
      targetOrderIds: cmd.payload.targetOrderIds, selectedOrderIds: cmd.payload.targetOrderIds, weaverNo: cmd.payload.weaverNo,
      matchedAddressOptions: [alias], selectedAddressText: alias, primaryCarrier: "韵达快递", fallbackCarrier: "中通快递",
      selectedCarrierText: "韵达快递", estimatedFreightFen: 320, knownRefundedOrderIds: cmd.payload.knownRefundedOrderIds, ...gateOv,
    })),
    steps: ["prepared"], duplicateAddressDetected: false, verifiedUniqueAddressCount: 1, matchedAddressOptions: [alias],
  };
};
export const jsonResp = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
export async function withMockFetch<T>(handler: (url: string, req: any, init: any) => Promise<Response> | Response, fn: () => Promise<T>): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (u: any, init: any) => { let parsed: any = {}; try { parsed = JSON.parse(String(init?.body ?? "{}")); } catch {} return handler(String(u), parsed, init); }) as any;
  try { return await fn(); } finally { globalThis.fetch = orig; }
}
export function withCloudMap<T>(routes: Record<string, ((payload: any, req: any) => any) | Record<string, any> | Response>, fn: () => Promise<T>, fallback: unknown = { ok: true, data: {} }): Promise<T> {
  return withMockFetch(async (_u, req) => {
    const h = routes[req.action];
    if (h === undefined) return fallback instanceof Response ? fallback : jsonResp(fallback);
    const out = typeof h === "function" ? await (h as (p: any, r: any) => unknown)(req.payload, req) : h;
    return out instanceof Response ? out : jsonResp(out && typeof out === "object" && "ok" in out ? out : { ok: true, data: out });
  }, fn);
}

export function installMockChromeEnv(opts?: {
  storage?: Record<string, any>;
  alarms?: Map<string, { name: string; scheduledTime: number; periodInMinutes?: number }>;
  onTabCommand?: (tabId: number, cmd: any) => any;
  tabCmds?: Record<string, (cmd: any, tabId: number) => any>;
  tabUrl?: string;
  initialTabs?: Array<{ id: number; url: string; active: boolean; status?: string }>;
  multiTab?: boolean;
  extId?: string;
  version?: string;
  reset?: boolean;
}) {
  const storage = opts?.storage ?? {}, alarms = opts?.alarms ?? new Map();
  const alarmOps: Array<{ op: "create" | "clear"; name: string; period?: number }> = [];
  const extId = opts?.extId ?? "test-ext-id";
  const tabMap = new Map<number, { id: number; url: string; status: string; active: boolean }>(
    (opts?.initialTabs ?? [{ id: 101, url: opts?.tabUrl ?? DOUDIAN_PAGE_URLS.online_post, active: true }]).map((t) => [t.id, { status: "complete", ...t }]),
  );
  let nextTabId = opts?.initialTabs ? 500 : 200;
  const updatedTabIds: number[] = [], activatedTabIds: number[] = [];
  const multi = Boolean(opts?.multiTab || opts?.initialTabs);

  (globalThis as any).chrome = {
    runtime: { id: extId, getManifest: () => ({ version: opts?.version ?? "0.4.8" }), getURL: (p: string) => `chrome-extension://${extId}/${p}`, sendMessage: async () => ({ ok: true }) },
    storage: {
      local: {
        get: async (key: string) => ({ [key]: storage[key] !== undefined ? structuredClone(storage[key]) : undefined }),
        set: async (items: Record<string, any>) => { for (const [k, v] of Object.entries(items)) storage[k] = structuredClone(v); },
        remove: async (k: string) => { delete storage[k]; },
      },
    },
    alarms: {
      get: async (name: string) => alarms.get(name),
      getAll: async () => [...alarms.values()],
      create: (name: string, info: { delayInMinutes?: number; periodInMinutes?: number }) => {
        alarmOps.push({ op: "create", name, period: info.periodInMinutes });
        alarms.set(name, { name, scheduledTime: Date.now() + (info.delayInMinutes ?? 1) * 60_000, periodInMinutes: info.periodInMinutes });
      },
      clear: async (name?: string) => { if (!name) return false; alarmOps.push({ op: "clear", name }); return alarms.delete(name); },
    },
    tabs: {
      query: async (q?: { active?: boolean; url?: string[] }) => {
        let l = [...tabMap.values()];
        if (multi && q?.active) l = l.filter((t) => t.active);
        if (multi && q?.url?.some((u) => u.includes("fxg.jinritemai.com"))) l = l.filter((t) => t.url.startsWith("https://fxg.jinritemai.com/"));
        return l;
      },
      get: async (id: number) => { const t = tabMap.get(id); if (t) return t; if (multi) throw new Error("No tab"); return [...tabMap.values()][0]!; },
      update: async (id: number, p: { url?: string; active?: boolean }) => {
        const t = tabMap.get(id) ?? [...tabMap.values()][0]!;
        if (multi && p.active) for (const o of tabMap.values()) o.active = false;
        Object.assign(t, p);
        updatedTabIds.push(t.id);
        if (p.active) activatedTabIds.push(t.id);
        return t;
      },
      create: async (p: { url: string; active?: boolean }) => {
        if (!multi) { const t = [...tabMap.values()][0]!; t.url = p.url; return t; }
        if (p.active) for (const o of tabMap.values()) o.active = false;
        const t = { id: ++nextTabId, url: p.url, status: "complete", active: Boolean(p.active) };
        tabMap.set(t.id, t);
        if (p.active) activatedTabIds.push(t.id);
        return t;
      },
      sendMessage: async (tabId: number, cmd: any) => {
        const tab = tabMap.get(tabId) ?? [...tabMap.values()][0]!;
        if (cmd.type === "COPILOT_PING") return { ok: true, data: { pageKind: classifyPageUrl(tab.url) } };
        if (cmd.type === "COPILOT_WAIT_READY") return { ok: true, data: { ready: true, authExpired: false, blockingAlerts: [] } };
        if (cmd.type === "P0_CLOSE_BENIGN_POPUPS") return { ok: true, data: { closedCount: 0, closedLabels: [] } };
        if (cmd.type === "P0_SWITCH_ONLINE_POST_TAB") return { ok: true, data: { switched: true } };
        if (opts?.tabCmds?.[cmd.type]) return { ok: true, data: await opts.tabCmds[cmd.type]!(cmd, tabId) };
        return opts?.onTabCommand ? { ok: true, data: await opts.onTabCommand(tabId, cmd) } : { ok: true, data: {} };
      },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
    },
    notifications: { create: () => {} },
  };
  if (opts?.reset) resetStateStoreMemoryForTest();
  return { storage, tabMap, alarms, alarmOps, updatedTabIds, activatedTabIds };
}

export class FakeElement {
  tagName: string; className: string; _ownText: string; attrs: Record<string, string>;
  children: FakeElement[] = []; parentElement: FakeElement | null = null;
  value = ""; disabled = false; readOnly = false; type = "text"; visible = true;
  scrollTop = 0; scrollHeight = 100; clientHeight = 100; overflowY = "visible";
  onClick?: () => void; onScroll?: () => void;
  constructor(tagName: string, o?: { className?: string; textContent?: string; attrs?: Record<string, string>; children?: FakeElement[]; type?: string; value?: string; scrollHeight?: number; clientHeight?: number; overflowY?: string; onClick?: () => void; onScroll?: () => void }) {
    this.tagName = tagName.toUpperCase(); this.className = o?.className ?? ""; this._ownText = o?.textContent ?? "";
    this.attrs = o?.attrs ?? {}; this.type = o?.type ?? "text"; this.value = o?.value ?? "";
    this.scrollHeight = o?.scrollHeight ?? 100; this.clientHeight = o?.clientHeight ?? 100;
    this.overflowY = o?.overflowY ?? "visible"; this.onClick = o?.onClick; this.onScroll = o?.onScroll;
    if (o?.children) this.append(...o.children);
  }
  get textContent(): string { return this.children.length ? [this._ownText, ...this.children.map((c) => c.textContent)].filter(Boolean).join(" ") : this._ownText; }
  set textContent(v: string) { this._ownText = v; this.children = []; }
  append(...nodes: FakeElement[]) { for (const n of nodes) { n.parentElement = this; this.children.push(n); } }
  getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
  hasAttribute(k: string): boolean { return k in this.attrs; }
  getBoundingClientRect() { return this.visible ? { width: 400, height: 240, top: 100, left: 0 } : { width: 0, height: 0, top: 0, left: 0 }; }
  focus() {} blur() {} scrollIntoView() {}
  click() { this.onClick?.(); }
  dispatchEvent(ev: { type?: string }) { if (ev?.type === "scroll") this.onScroll?.(); return true; }
  cloneNode(): FakeElement { const c = new FakeElement(this.tagName, { className: this.className, textContent: this._ownText, attrs: { ...this.attrs } }); for (const ch of this.children) c.append(ch.cloneNode()); return c; }
  remove() { if (this.parentElement) { this.parentElement.children = this.parentElement.children.filter((c) => c !== this); this.parentElement = null; } }
  contains(other: unknown): boolean { return other === this || this.children.some((c) => c.contains(other)); }
  matchesSingle(sel: string): boolean {
    const s = sel.trim(); if (!s) return false;
    const tm = /^([a-z0-9]+)/i.exec(s); if (tm && tm[1]!.toUpperCase() !== this.tagName) return false;
    for (const m of s.matchAll(/\[([^\]=*~^$|]+)(?:(\*?)=["']?([^"'\]]*)["']?)?\]/g)) {
      const actual = m[1]! === "class" ? this.className : (this.attrs[m[1]!] ?? null);
      if (actual === null || (m[2] === "*" && m[3] !== undefined && !actual.includes(m[3])) || (m[2] !== "*" && m[3] !== undefined && m[0].includes("=") && actual !== m[3])) return false;
    }
    return true;
  }
  matches(selectorList: string): boolean {
    return selectorList.split(",").some((part) => {
      const tokens = part.trim().split(/\s+/);
      if (!this.matchesSingle(tokens[tokens.length - 1]!)) return false;
      let cur = this.parentElement;
      for (let i = tokens.length - 2; i >= 0; i--) { while (cur && !cur.matchesSingle(tokens[i]!)) cur = cur.parentElement; if (!cur) return false; cur = cur.parentElement; }
      return true;
    });
  }
  closest(sel: string): FakeElement | null { for (let c: FakeElement | null = this; c; c = c.parentElement) if (c.matches(sel)) return c; return null; }
  querySelectorAll(sel: string): FakeElement[] { const out: FakeElement[] = [], w = (n: FakeElement) => { for (const c of n.children) { if (c.matches(sel)) out.push(c); w(c); } }; w(this); return out; }
  querySelector(sel: string): FakeElement | null { return this.querySelectorAll(sel)[0] ?? null; }
}

export function withFakeDom<T>(root: FakeElement, fn: () => Promise<T> | T, opts?: { bodyInnerText?: () => string; href?: string }): Promise<T> {
  const keys = ["document", "window", "location", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLButtonElement", "KeyboardEvent", "Event"] as const;
  const prev = Object.fromEntries(keys.map((k) => [k, (globalThis as any)[k]]));
  class FakeInput extends FakeElement {} class FakeTextArea extends FakeElement {} class FakeButton extends FakeElement {}
  const href = opts?.href ?? DOUDIAN_PAGE_URLS.aftersale_list, u = new URL(href);
  Object.assign(globalThis as any, {
    HTMLElement: FakeElement, HTMLInputElement: FakeInput, HTMLTextAreaElement: FakeTextArea, HTMLButtonElement: FakeButton,
    Event: class { type: string; constructor(t: string) { this.type = t; } },
    KeyboardEvent: class { type: string; key: string; constructor(t: string, init?: { key?: string }) { this.type = t; this.key = init?.key ?? ""; } },
    location: { href, hostname: u.hostname, pathname: u.pathname, search: u.search },
    window: { innerHeight: 700, scrollY: 0, scrollTo: () => {}, getComputedStyle: (el: FakeElement) => ({ display: el.visible ? "block" : "none", visibility: el.visible ? "visible" : "hidden", opacity: el.visible ? "1" : "0", overflowY: el.overflowY, overflow: el.overflowY }) },
    document: { body: { get innerText() { return opts?.bodyInnerText ? opts.bodyInnerText() : root.textContent; } }, documentElement: { scrollHeight: 700 }, querySelector: (sel: string) => root.querySelector(sel), querySelectorAll: (sel: string) => root.querySelectorAll(sel), dispatchEvent: () => true },
  });
  return Promise.resolve().then(() => fn()).finally(() => Object.assign(globalThis as any, prev));
}

export function mkTable(headers: string[]) {
  const table = new FakeElement("table"), tbody = new FakeElement("tbody");
  table.append(new FakeElement("thead", { children: [new FakeElement("tr", { children: headers.map((h) => new FakeElement("th", { textContent: h })) })] }), tbody);
  return { table, tbody };
}
