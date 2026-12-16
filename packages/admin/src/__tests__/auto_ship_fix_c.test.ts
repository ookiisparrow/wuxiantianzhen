import test from "node:test";
import assert from "node:assert/strict";

const [coreMod, viewsMod, consoleMod] = await Promise.all([
  "../f3b3Core.js", "../f3b3Views.js", "../console.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const { STATE, resetSensitiveAdminState } = coreMod;
const { renderAll, renderCoolingModalBody, renderWeaverDrawerBody } = viewsMod;
const { handleGlobalClick, handleGlobalChange } = consoleMod;

const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdGVzdCIsInJvbGUiOiJhZG1pbiJ9.sig_test_123";
const jsonResp = (data: unknown, ok = true, status = 200) => ({ ok, status, text: async () => JSON.stringify(data) }) as Response;

function installTestDom() {
  const els = new Map<string, any>();
  const makeEl = (id: string) => {
    const cls = new Set<string>();
    const el: any = {
      id, innerHTML: "", textContent: "", value: "", disabled: false, checked: false, className: "", open: false, style: {},
      classList: {
        add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c), contains: (c: string) => cls.has(c),
        toggle: (c: string, f?: boolean) => (f === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : f ? cls.add(c) : cls.delete(c)),
      },
      contains: () => false, focus: () => {}, close() { this.open = false; }, showModal() { this.open = true; },
      remove: () => els.delete(id), querySelector: () => null,
    };
    return els.set(id, el), el;
  };
  for (const id of [
    "appRoot", "toast", "toastText", "toastUndo", "toastCloseBtn",
    "confirmModal", "cfmTitle", "cfmDesc", "cfmDetails", "btnCfmOk",
    "coolingModal", "coolTitle", "coolingList",
    "weaverDrawerModal", "weaverDrawerBody",
  ]) {
    makeEl(id);
  }

  class MockHTMLElement {}
  class MockHTMLInputElement extends MockHTMLElement {
    attrs = new Map<string, string>();
    value = "";
    checked = false;
    id = "";
    hasAttribute(k: string) { return this.attrs.has(k); }
    getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  }
  class MockHTMLSelectElement extends MockHTMLElement {
    attrs = new Map<string, string>();
    value = "";
    id = "";
    hasAttribute(k: string) { return this.attrs.has(k); }
    getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  }

  const prevDoc = (globalThis as any).document;
  const prevHtmlEl = (globalThis as any).HTMLElement;
  const prevInputEl = (globalThis as any).HTMLInputElement;
  const prevSelectEl = (globalThis as any).HTMLSelectElement;

  (globalThis as any).HTMLElement = MockHTMLElement;
  (globalThis as any).HTMLInputElement = MockHTMLInputElement;
  (globalThis as any).HTMLSelectElement = MockHTMLSelectElement;
  (globalThis as any).document = {
    body: makeEl("body"), activeElement: null,
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (t: string) => ({ tagName: t.toUpperCase(), click() {}, remove() {}, style: {} }),
  };

  return {
    els,
    appRoot: els.get("appRoot"),
    toastText: els.get("toastText"),
    confirmModal: els.get("confirmModal"),
    coolingModal: els.get("coolingModal"),
    makeEl,
    MockHTMLSelectElement,
    restore() {
      (globalThis as any).document = prevDoc;
      (globalThis as any).HTMLElement = prevHtmlEl;
      (globalThis as any).HTMLInputElement = prevInputEl;
      (globalThis as any).HTMLSelectElement = prevSelectEl;
    },
  };
}

function clickButton(opts: { id?: string; attrs?: Record<string, string> }) {
  const attrs = opts.attrs ?? {};
  const btn = {
    id: opts.id ?? "",
    closest: () => null,
    hasAttribute: (k: string) => Object.prototype.hasOwnProperty.call(attrs, k),
    getAttribute: (k: string) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    getAttributeNames: () => Object.keys(attrs),
  };
  return handleGlobalClick({ target: { closest: (sel: string) => (sel.includes("button") ? btn : null) } });
}

async function withEnv(
  fetchImpl: typeof fetch,
  fn: (dom: ReturnType<typeof installTestDom>) => Promise<void>,
) {
  const prevFetch = globalThis.fetch;
  const dom = installTestDom();
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.mode = "confirm";
    STATE.wsOnline = true;
    globalThis.fetch = fetchImpl;
    await fn(dom);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
    STATE.mode = "confirm";
    STATE.tab = "inbox";
  }
}

test("workstation awaiting_confirm card renders 确认发出/先不发 and dispatches with humanConfirmed: true", async () => {
  const wsCalls: Array<{ path: string; body: any }> = [];
  let overviewCalls = 0;
  await withEnv((async (u: any, init?: RequestInit) => {
    const url = String(u);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.includes("/api/workstation/")) {
      const path = new URL(url).pathname;
      wsCalls.push({ path, body });
      if (path === "/api/workstation/resolve-exception") {
        return jsonResp({ ok: false, message: "already resolved" }, false, 404);
      }
      return jsonResp({ ok: true, data: { dispatchedWeavers: 1, capturedWaybills: 1 } });
    }
    if (body.action === "admin.overview") {
      overviewCalls++;
      return jsonResp({ ok: true, data: { weavers: [], packages: [], doudianAddressTodos: [] } });
    }
    return jsonResp({ ok: true, data: {} });
  }) as typeof fetch, async (dom) => {
    STATE.tab = "inbox";
    STATE.wsSnapshot = {
      running: false,
      config: { autopilotEnabled: true, autopilotMode: "confirm_once" },
      exceptions: [{
        id: "exc_ac_1", kind: "awaiting_confirm", severity: "warn", weaverId: "usr_w_ac",
        title: "已为 ZJ26101 填好寄件单，等你点确认", detail: "核对后点确认发出即可。", createdAt: Date.now(),
      }],
    };
    renderAll();
    const html = dom.appRoot.innerHTML;
    const cardStack = html.slice(html.indexOf('<div class="task-cards-stack">'));
    assert.match(cardStack, /data-ws-confirm-weaver="usr_w_ac"[^>]*data-ws-exc-id="exc_ac_1"[^>]*>确认发出<\/button>/);
    assert.match(cardStack, /data-resolve-ws-exc="exc_ac_1"[^>]*>先不发<\/button>/);
    assert.doesNotMatch(cardStack, /现在对账/);

    await clickButton({ attrs: { "data-ws-confirm-weaver": "usr_w_ac", "data-ws-exc-id": "exc_ac_1" } });
    assert.deepEqual(wsCalls, [
      { path: "/api/workstation/dispatch", body: { singleWeaverId: "usr_w_ac", mode: "confirm_once", humanConfirmed: true } },
      { path: "/api/workstation/resolve-exception", body: { id: "exc_ac_1" } },
    ]);
    assert.equal(overviewCalls, 1);
    assert.equal(STATE.wsSnapshot.exceptions.length, 0);
    assert.match(dom.toastText.textContent, /已确认发出/);
  });
});

test("workstation freight_over_limit card renders 按 ¥X 放行发出/跳过 and dispatches with overrideMaxFreightFen", async () => {
  const wsCalls: Array<{ path: string; body: any }> = [];
  await withEnv((async (u: any, init?: RequestInit) => {
    const url = String(u);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.includes("/api/workstation/")) {
      const path = new URL(url).pathname;
      wsCalls.push({ path, body });
      if (path === "/api/workstation/dispatch") {
        return jsonResp({ ok: true, data: { dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0 } });
      }
      return jsonResp({ ok: true, data: { running: false, exceptions: [] } });
    }
    return jsonResp({ ok: true, data: { weavers: [], packages: [], doudianAddressTodos: [] } });
  }) as typeof fetch, async (dom) => {
    STATE.tab = "inbox";
    STATE.mode = "full";
    STATE.wsSnapshot = {
      running: false,
      config: { autopilotEnabled: true, autopilotMode: "full_auto" },
      exceptions: [
        {
          id: "exc_fr_1", kind: "freight_over_limit", severity: "warn",
          weaverId: "usr_w_fr", suggestedFreightFen: 950,
          title: "单包运费 ¥9.50 超过上限", detail: "放行会按 ¥9.50 发出。", createdAt: Date.now(),
        },
        {
          id: "exc_fr_invalid", kind: "freight_over_limit", severity: "warn",
          weaverId: "", suggestedFreightFen: 0,
          title: "运费信息不完整", detail: "请检查。", createdAt: Date.now(),
        },
      ],
    };
    renderAll();
    const html = dom.appRoot.innerHTML;
    assert.match(html, /data-ws-freight-weaver="usr_w_fr" data-ws-freight-fen="950" data-ws-exc-id="exc_fr_1"[^>]*>按 ¥9\.50 放行发出<\/button>/);
    assert.match(html, /data-resolve-ws-exc="exc_fr_1"[^>]*>跳过<\/button>/);
    assert.match(html, /data-resolve-ws-exc="exc_fr_invalid"[^>]*>知道了<\/button>/);

    await clickButton({ attrs: { "data-ws-freight-weaver": "usr_w_fr", "data-ws-freight-fen": "950", "data-ws-exc-id": "exc_fr_1" } });
    assert.deepEqual(wsCalls, [
      { path: "/api/workstation/dispatch", body: { singleWeaverId: "usr_w_fr", mode: "confirm_once", humanConfirmed: true, overrideMaxFreightFen: 950 } },
      { path: "/api/workstation/resolve-exception", body: { id: "exc_fr_1" } },
    ]);
    assert.match(dom.toastText.textContent, /按 ¥9\.50 放行发出/);
  });
});

test("workstation dispatch_wal_stuck requires confirm dialog before dispatch-wal/resolve and preserves copyPill; daily_slot_exhausted marks critical", async () => {
  const wsCalls: Array<{ path: string; body: any }> = [];
  await withEnv((async (u: any, init?: RequestInit) => {
    const url = String(u);
    if (url.includes("/api/workstation/")) {
      const path = new URL(url).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      wsCalls.push({ path, body });
      return jsonResp({ ok: true, data: { snapshot: { running: false, exceptions: [] } } });
    }
    return jsonResp({ ok: true, data: { weavers: [], packages: [], doudianAddressTodos: [] } });
  }) as typeof fetch, async (dom) => {
    STATE.tab = "inbox";
    STATE.wsSnapshot = {
      running: false,
      config: { autopilotEnabled: true },
      exceptions: [
        {
          id: "exc_wal_1", kind: "dispatch_wal_stuck", severity: "critical",
          weaverId: "usr_w_wal", weaverNo: "ZJ26108", orderIds: ["6948001", "6948002"],
          title: "发件状态未确认", detail: "请去抖店核对订单后解除锁定。", createdAt: Date.now(),
        },
        {
          id: "exc_slot_1", kind: "daily_slot_exhausted", severity: "warn",
          title: "今日自动发件次数已用完", detail: "明天再继续自动发件。", createdAt: Date.now(),
        },
      ],
    };
    renderAll();
    const html = dom.appRoot.innerHTML;
    assert.match(html, /data-copy-inline="6948001,6948002"[^>]*>复制详情<\/button>/);
    assert.match(html, /data-ws-wal-resolve="usr_w_wal" data-ws-exc-id="exc_wal_1"[^>]*>我已在抖店核实未发出，解除锁定<\/button>/);
    assert.match(html, /badge b-err">需要处理<\/span><h3 class="type-heading">今日自动发件次数已用完<\/h3>/);
    assert.match(html, /data-resolve-ws-exc="exc_slot_1"[^>]*>知道了<\/button>/);

    // First click opens confirmation dialog without calling workstation yet (shows weaverNo when present)
    await clickButton({ attrs: { "data-ws-wal-resolve": "usr_w_wal", "data-ws-exc-id": "exc_wal_1" } });
    assert.equal(wsCalls.length, 0);
    assert.equal(dom.confirmModal.open, true);
    assert.doesNotMatch(dom.els.get("cfmTitle").textContent + dom.els.get("cfmDesc").textContent, /WAL|wal/i);
    assert.match(dom.els.get("cfmDetails").innerHTML, /ZJ26108/);
    assert.doesNotMatch(dom.els.get("cfmDetails").innerHTML, /usr_w_wal/);
    assert.match(dom.els.get("cfmDetails").innerHTML, /6948001、6948002/);

    // Confirming triggers /api/workstation/dispatch-wal/resolve
    await clickButton({ id: "btnCfmOk" });
    assert.equal(dom.confirmModal.open, false);
    assert.deepEqual(wsCalls[0], {
      path: "/api/workstation/dispatch-wal/resolve",
      body: { weaverId: "usr_w_wal", orderIds: ["6948001", "6948002"] },
    });
    assert.match(dom.toastText.textContent, /已解除发件锁定/);

    // Fallback to weaverId when weaverNo is absent
    STATE.wsSnapshot.exceptions.push({
      id: "exc_wal_2", kind: "dispatch_wal_stuck", severity: "critical",
      weaverId: "usr_w_wal_fallback", title: "发件状态未确认", detail: "核对", createdAt: Date.now(),
    });
    renderAll();
    await clickButton({ attrs: { "data-ws-wal-resolve": "usr_w_wal_fallback", "data-ws-exc-id": "exc_wal_2" } });
    assert.match(dom.els.get("cfmDetails").innerHTML, /usr_w_wal_fallback/);
    await clickButton({ id: "btnCfmCancel" });
  });
});

test("[P0-03] maybeAutoRetryBlockedWeaver sends humanConfirmed: true when address is marked synced", async () => {
  const wsCalls: Array<{ path: string; body: any }> = [];
  await withEnv((async (u: any, init?: RequestInit) => {
    const url = String(u);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.includes("/api/workstation/")) {
      wsCalls.push({ path: new URL(url).pathname, body });
      return jsonResp({ ok: true, data: { dispatchedWeavers: 1 } });
    }
    if (body.action === "admin.listWeaversAndReviewers") return jsonResp({ ok: true, data: { weavers: [], reviewers: [] } });
    return jsonResp({ ok: true, data: { weavers: [], packages: [], doudianAddressTodos: [] } });
  }) as typeof fetch, async () => {
    STATE.mode = "confirm";
    STATE.weavers = [{ userId: "usr_blk_1", weaverNo: "ZJ26108" }];
    STATE.wsSnapshot = {
      running: false,
      config: { autoResumeAfterVerify: true },
      lastDispatch: { details: [{ weaverId: "usr_blk_1", weaverNo: "ZJ26108", outcome: "blocked" }] },
    };
    await clickButton({ attrs: { "data-resync-addr": "usr_blk_1:synced" } });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(wsCalls, [
      { path: "/api/workstation/dispatch", body: { singleWeaverId: "usr_blk_1", mode: "confirm_once", humanConfirmed: true } },
    ]);
  });
});

test("[P1-10] saving shipPolicy, cooling minutes, and schedule settings triggers /api/workstation/sync-settings when online", async () => {
  const syncCalls: string[] = [];
  await withEnv((async (u: any, init?: RequestInit) => {
    const url = String(u);
    if (url.includes("/api/workstation/")) {
      syncCalls.push(new URL(url).pathname);
      return jsonResp({ ok: true, data: { running: false } });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (body.action === "admin.updateSettings") {
      return jsonResp({ ok: true, data: { snapshot: { doudian: { shipPolicy: "single" }, entity: { solePropMonthlyCeilingFen: 10_000_000 }, warehouse: { returnAddr: "杭州市" } } } });
    }
    return jsonResp({ ok: true, data: {} });
  }) as typeof fetch, async (dom) => {
    STATE.tab = "settings";
    STATE.settingsSection = "auto";

    // 1. data-policy-select
    const sel = new dom.MockHTMLSelectElement();
    sel.attrs.set("data-policy-select", "");
    sel.value = "single";
    await handleGlobalChange({ target: sel });
    assert.equal(syncCalls.length, 1);

    // 2. data-cool & data-spot-cool
    await clickButton({ attrs: { "data-cool": "60" } });
    await clickButton({ attrs: { "data-spot-cool": "15" } });
    assert.equal(syncCalls.length, 3);

    // 3. btnSaveAllCfg
    const vals: Record<string, string> = {
      cfgDispStart: "09:00", cfgDispEnd: "20:00", cfgRevSla: "4", cfgHorMini: "5", cfgHorDy: "5",
      cfgCancelFree: "6", cfgStallPing: "24", cfgStallReclaim: "12", cfgClearDays: "14",
      cfgSkeinVal: "5", cfgMinSkein: "6", cfgYarnIn: "6", cfgYarnOut: "10", cfgRetAdv: "50",
      cfgRetAddr: "杭州市余杭区收样仓",
    };
    for (const [k, v] of Object.entries(vals)) dom.makeEl(k).value = v;
    await clickButton({ id: "btnSaveAllCfg" });
    assert.deepEqual(syncCalls, [
      "/api/workstation/sync-settings",
      "/api/workstation/sync-settings",
      "/api/workstation/sync-settings",
      "/api/workstation/sync-settings",
    ]);

    // 4. Offline does NOT call workstation sync-settings
    STATE.wsOnline = false;
    await clickButton({ attrs: { "data-cool": "120" } });
    assert.equal(syncCalls.length, 4);
  });
});

test("[P1-10] data-inbox-autofill-addr blocks on readyForSmsInput: false instead of showing success toast", async () => {
  let replyReady = false;
  let replyReason = "抖店地址库已达 500 上限";
  await withEnv((async (u: any) => {
    if (String(u).includes("/api/workstation/address-sync")) {
      return jsonResp({ ok: true, data: { readyForSmsInput: replyReady, blockReason: replyReason } });
    }
    return jsonResp({ ok: true, data: {} });
  }) as typeof fetch, async (dom) => {
    STATE.tasks = [{
      id: "addr:usr_w_a1", kind: "address_sync",
      raw: { userId: "usr_w_a1", weaverNo: "ZJ26111", doudianAddressAlias: "D1-ZJ26111", address: { contactPhone: "13800001111", province: "浙江省", city: "杭州市", district: "余杭区", detail: "良渚1号" } },
    }];
    await clickButton({ attrs: { "data-inbox-autofill-addr": "usr_w_a1" } });
    assert.match(dom.toastText.textContent, /抖店自动填址失败：抖店地址库已达 500 上限/);
    assert.ok(!STATE.logs.some((l: any) => l.txt.includes("已在抖店预填新织女地址")));

    replyReason = "";
    await clickButton({ attrs: { "data-inbox-autofill-addr": "usr_w_a1" } });
    assert.match(dom.toastText.textContent, /抖店新址弹窗预填未就绪，请先核查地址库或老地址/);

    replyReady = true;
    await clickButton({ attrs: { "data-inbox-autofill-addr": "usr_w_a1" } });
    assert.match(dom.toastText.textContent, /已在抖店填好地址/);
    assert.ok(STATE.logs.some((l: any) => l.txt.includes("已在抖店预填新织女地址")));
  });

  // M2-02: syncedDirectly: true (OpenAPI) auto-marks synced without requiring readyForSmsInput: true
  const syncedActions: Array<{ action: string; payload: any }> = [];
  await withEnv((async (u: any, init?: RequestInit) => {
    if (String(u).includes("/api/workstation/address-sync")) {
      return jsonResp({ ok: true, data: { readyForSmsInput: false, syncedDirectly: true, driver: "doudian_openapi" } });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (body.action) syncedActions.push({ action: body.action, payload: body.payload });
    return jsonResp({ ok: true, data: {} });
  }) as typeof fetch, async (dom) => {
    STATE.tasks = [{
      id: "addr:usr_w_oa1", kind: "address_sync",
      raw: { userId: "usr_w_oa1", weaverNo: "ZJ26112", doudianAddressAlias: "D1-ZJ26112", address: { contactPhone: "13800001112", province: "浙江省", city: "杭州市", district: "余杭区", detail: "良渚2号" } },
    }];
    await clickButton({ attrs: { "data-inbox-autofill-addr": "usr_w_oa1" } });
    assert.ok(syncedActions.some((a) => a.action === "admin.syncWeaverDoudianAddress" && a.payload?.userId === "usr_w_oa1" && a.payload?.state === "synced"));
    assert.match(dom.toastText.textContent, /已直接同步到抖店地址库/);
  });
});

test("[P1-10] cooling modal renders 立即放行派单 and calls admin.releaseCoolingPackage", async () => {
  const adminActions: Array<{ action: string; payload: any }> = [];
  let coolingList = [{ packageId: "pkg_cool_1", externalOrderIds: ["DY9001"], skuSummary: "奶白小熊×1", channel: "抖店", remainMin: 42 }];
  await withEnv((async (_u: any, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    adminActions.push({ action: body.action, payload: body.payload });
    if (body.action === "admin.releaseCoolingPackage") {
      coolingList = [];
      return jsonResp({ ok: true, data: { packageId: body.payload.packageId, dispatchedCount: 1 } });
    }
    if (body.action === "admin.overview") {
      return jsonResp({ ok: true, data: { weavers: [], packages: [], doudianAddressTodos: [], coolingOrders: coolingList } });
    }
    return jsonResp({ ok: true, data: {} });
  }) as typeof fetch, async (dom) => {
    STATE.overview = { weavers: [], packages: [], doudianAddressTodos: [], coolingOrders: coolingList };
    await clickButton({ attrs: { "data-open-cooling": "" } });
    assert.equal(dom.coolingModal.open, true);
    const listHtml = dom.els.get("coolingList").innerHTML;
    assert.match(listHtml, /冷静观察中/);
    assert.match(listHtml, /data-release-cooling="pkg_cool_1"[^>]*>立即放行派单<\/button>/);

    await clickButton({ attrs: { "data-release-cooling": "pkg_cool_1" } });
    assert.deepEqual(adminActions, [
      { action: "admin.releaseCoolingPackage", payload: { packageId: "pkg_cool_1" } },
      { action: "admin.overview", payload: {} },
    ]);
    assert.equal(dom.toastText.textContent, "已放行，等待马上派给织女");
    assert.match(dom.els.get("coolingList").innerHTML, /当前无处于冷静期等待中的订单包裹/);
  });
});

test("[P2-07] weaver address sync labels map pending_sync to 待登记地址 and retired to 已退出", async () => {
  await withEnv((async () => jsonResp({ ok: true, data: {} })) as typeof fetch, async (dom) => {
    STATE.tab = "settings";
    STATE.settingsSection = "weaver";
    STATE.weavers = [
      { userId: "usr_p", weaverNo: "ZJ26001", name: "张一", pool: "live", creditScore: 100, acceptingOrders: true, doudianAddrSyncState: "pending_sync", styleNames: [], recentPackages: [] },
      { userId: "usr_r", weaverNo: "ZJ26002", name: "李二", pool: "mp", creditScore: 95, acceptingOrders: false, doudianAddrSyncState: "retired", styleNames: [], recentPackages: [] },
    ];
    renderAll();
    const html = dom.appRoot.innerHTML;
    assert.match(html, /张一[\s\S]*?待登记地址/);
    assert.match(html, /李二[\s\S]*?已退出/);
    assert.doesNotMatch(html, /pending_sync|pending_add/);

    STATE.activeDrawerWeaverId = "usr_r";
    renderWeaverDrawerBody();
    assert.match(dom.els.get("weaverDrawerBody").innerHTML, /抖店地址状态[\s\S]*?已退出/);
  });
});
