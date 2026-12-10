export interface DigitalTwinPageParams {
  pathname: string;
  csrfToken: string;
  shopId?: string;
  shopName?: string;
}

function escapeHtml(raw: string): string {
  return String(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function renderOnlinePostBody(): string {
  return `
  <div id="twin-online-post" class="online-post-root">
    <header class="twin-header">
      <h1>在线寄件 · 抖店仿真孪生</h1>
      <div class="aurora-tabs" role="tablist">
        <button type="button" role="tab" class="aurora-tabs-tab aurora-tabs-tab-active" aria-selected="true" data-tab="pending">待寄件</button>
        <button type="button" role="tab" class="aurora-tabs-tab" aria-selected="false" data-tab="shipped">已寄件</button>
      </div>
    </header>

    <section class="filter-bar">
      <label class="field">
        <span>订单号</span>
        <input id="order_id" type="text" placeholder="请输入订单号，多个用英文逗号隔开" autocomplete="off" />
      </label>

      <div class="field aftersale-field">
        <span>售后状态</span>
        <div class="aurora-select aftersale-select" role="combobox" aria-expanded="false" tabindex="0">
          <input id="aftersale_status" type="search" class="aurora-select-search-input" autocomplete="off" readonly value="" aria-label="售后状态" />
          <span class="aurora-select-selection-item" id="aftersale-display">全部售后状态</span>
          <div class="aurora-select-dropdown" id="aftersale-dropdown" style="display:none;">
            <div class="aurora-select-item-option" role="option" data-val="">全部售后状态</div>
            <div class="aurora-select-item-option" role="option" data-val="1">无售后或售后关闭</div>
            <div class="aurora-select-item-option" role="option" data-val="1">无售后</div>
            <div class="aurora-select-item-option" role="option" data-val="2">售后中</div>
          </div>
        </div>
      </div>

      <button type="button" id="btn-query" class="btn-primary">查询</button>
      <button type="button" id="btn-open-drawer" class="btn-accent">发起寄件</button>
    </section>

    <div class="download_guidePopover__3-m6Z" id="download-guide-popover" role="tooltip">
      <span>提示：可下载抖店官方打印组件提升批量打单体验</span>
      <button type="button" class="popover-dismiss-btn" id="btn-dismiss-guide" aria-label="关闭引导">×</button>
    </div>

    <section class="table-wrap">
      <div id="table-spinner" class="aurora-spin" aria-live="polite" style="display:none;"><span class="aurora-spin-dot"></span><span>加载中...</span></div>
      <table class="orders-table">
        <thead>
          <tr>
            <th style="width:42px;"><input type="checkbox" id="cb-select-all" /></th>
            <th>订单号 / 运单号</th>
            <th>商品 / 商家编码</th>
            <th>状态 / 留言</th>
            <th>金额 / 快递</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody id="orders-tbody">
          <tr><td colspan="6" class="aurora-empty">加载中...</td></tr>
        </tbody>
      </table>
    </section>

    <div id="toast-root" class="toast-root"></div>

    <!-- Aurora Online-Post Dispatch Drawer -->
    <div id="dispatch-drawer" class="aurora-drawer-section" role="dialog" aria-label="发起寄件" style="display:none;">
      <div class="drawer-header">
        <h2>发起寄件</h2>
        <button type="button" class="aurora-drawer-close" aria-label="Close">×</button>
      </div>
      <div class="drawer-body">
        <div id="drawer-spinner" class="aurora-spin" aria-live="polite" style="display:none;"><span class="aurora-spin-dot"></span><span>报价加载中...</span></div>
        <div class="drawer-block sender-address-block">
          <div class="block-label">发货地址</div>
          <div class="aurora-select sender-aurora-select" role="combobox" aria-expanded="false">
            <div class="aurora-select-selector" id="sender-select-trigger">
              <input type="text" class="aurora-select-input" id="sender-select-input" readonly value="" placeholder="请选择发货地址" />
              <span class="aurora-select-selection-item" id="sender-selected-text">请选择发货地址</span>
            </div>
            <div class="aurora-select-dropdown sender-dropdown" id="sender-dropdown" style="display:none;">
              <input type="text" id="sender-search-input" placeholder="搜索地址/联系人/联系电话" autocomplete="off" />
              <div id="sender-options-list"></div>
            </div>
          </div>
        </div>

        <div class="drawer-block">
          <div class="block-label">发货物流商</div>
          <div id="carrier-cards-list" class="carrier-cards-list"></div>
        </div>

        <div class="drawer-block">
          <div class="block-label">待寄订单明细</div>
          <table class="drawer-orders-table">
            <thead>
              <tr>
                <th>订单号</th>
                <th>商品</th>
                <th>预估运费</th>
              </tr>
            </thead>
            <tbody id="drawer-orders-tbody"></tbody>
          </table>
        </div>
      </div>
      <div class="drawer-footer">
        <div id="drawer-quote-summary" class="quote-summary">预估总报价：--</div>
        <div class="drawer-footer-actions">
          <button type="button" id="btn-drawer-cancel">取消</button>
          <button type="button" id="btn-drawer-submit" class="btn-primary">寄件并发货</button>
        </div>
      </div>
    </div>

    <!-- Aurora Cancel Pickup Modal -->
    <div id="cancel-modal" class="online-post-cancel-modal aurora-modal-content" role="dialog" aria-label="取消寄件" style="display:none;">
      <div class="modal-header">
        <h3>取消寄件</h3>
        <button type="button" class="aurora-modal-close" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <p id="cancel-modal-desc">请选择取消寄件原因：</p>
        <div class="cancelReasonList">
          <label><input type="checkbox" class="cancel-reason-cb" value="不想寄/下错单了" /> 不想寄/下错单了</label>
          <label><input type="checkbox" class="cancel-reason-cb" value="买家申请退款" /> 买家申请退款</label>
          <label><input type="checkbox" class="cancel-reason-cb" value="发件地址填错了" /> 发件地址填错了</label>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" id="btn-cancel-dismiss">我再想想</button>
        <button type="button" id="btn-cancel-confirm" class="btn-danger" disabled>取消寄件</button>
      </div>
    </div>
  </div>
  `;
}

function renderOnlinePostScript(): string {
  return `
(function initOnlinePostUi() {
  const root = document.getElementById("twin-online-post");
  if (!root) return;

  const state = {
    tab: "pending",
    aftersaleFilter: "",
    pendingOrders: [],
    shippedPackages: [],
    selectedOrderKeys: new Set(),
    addresses: [],
    selectedAddress: null,
    expressInfos: [],
    selectedCarrierCode: "",
    cancelTarget: null,
  };

  const tbody = document.getElementById("orders-tbody");
  const orderIdInput = document.getElementById("order_id");
  const aftersaleSelect = root.querySelector(".aftersale-select");
  const aftersaleHidden = document.getElementById("aftersale_status");
  const aftersaleDisplay = document.getElementById("aftersale-display");
  const aftersaleDropdown = document.getElementById("aftersale-dropdown");
  const btnQuery = document.getElementById("btn-query");
  const btnOpenDrawer = document.getElementById("btn-open-drawer");
  const cbSelectAll = document.getElementById("cb-select-all");
  const toastRoot = document.getElementById("toast-root");
  const tableSpinner = document.getElementById("table-spinner");
  const drawerSpinner = document.getElementById("drawer-spinner");
  const guidePopover = document.getElementById("download-guide-popover");
  const btnDismissGuide = document.getElementById("btn-dismiss-guide");
  if (btnDismissGuide && guidePopover) {
    btnDismissGuide.addEventListener("click", () => {
      guidePopover.style.display = "none";
    });
  }

  function setSpinning(el, active) {
    if (!el) return;
    if (active) {
      el.style.display = "flex";
      el.classList.add("aurora-spin-spinning");
    } else {
      el.classList.remove("aurora-spin-spinning");
      el.style.display = "none";
    }
  }

  const drawer = document.getElementById("dispatch-drawer");
  const drawerCloseBtn = drawer.querySelector(".aurora-drawer-close");
  const btnDrawerCancel = document.getElementById("btn-drawer-cancel");
  const btnDrawerSubmit = document.getElementById("btn-drawer-submit");
  const senderTrigger = document.getElementById("sender-select-trigger");
  const senderSelectedText = document.getElementById("sender-selected-text");
  const senderSelectInput = document.getElementById("sender-select-input");
  const senderDropdown = document.getElementById("sender-dropdown");
  const senderSearchInput = document.getElementById("sender-search-input");
  const senderOptionsList = document.getElementById("sender-options-list");
  const carrierCardsList = document.getElementById("carrier-cards-list");
  const drawerOrdersTbody = document.getElementById("drawer-orders-tbody");
  const drawerQuoteSummary = document.getElementById("drawer-quote-summary");

  const cancelModal = document.getElementById("cancel-modal");
  const cancelModalDesc = document.getElementById("cancel-modal-desc");
  const btnCancelDismiss = document.getElementById("btn-cancel-dismiss");
  const btnCancelConfirm = document.getElementById("btn-cancel-confirm");
  const cancelModalClose = cancelModal.querySelector(".aurora-modal-close");

  function showToast(text, isError) {
    toastRoot.innerHTML = "";
    const el = document.createElement("div");
    el.className = isError ? "aurora-message-error" : "aurora-message-success";
    el.setAttribute("role", isError ? "alert" : "status");
    el.textContent = text;
    toastRoot.appendChild(el);
    window.setTimeout(() => {
      if (el.parentElement === toastRoot) toastRoot.removeChild(el);
    }, 6000);
  }

  function formatAddressText(a) {
    if (!a) return "";
    return [
      a.user_name || a.reciever_name || "",
      a.mobile || "",
      a.province_name || a.province || "",
      a.city_name || a.city || "",
      a.town_name || a.town || "",
      a.street_name || a.street || "",
      a.detail_address || a.detail || "",
      a.remark || "",
    ].filter((s) => typeof s === "string" && s.trim()).join(" ");
  }

  function getOrderRowKey(ord) {
    const items = Array.isArray(ord.product_item) ? ord.product_item : [];
    if (items.length === 1 && items[0] && items[0].item_order_id) {
      return String(items[0].item_order_id);
    }
    return String(ord.shop_order_id || "");
  }

  function getOrderStatusLabel(ord) {
    const items = Array.isArray(ord.product_item) ? ord.product_item : [];
    for (const it of items) {
      const asCode = Number(it && (it.aftersale_status || (it.after_sale_info && it.after_sale_info.after_sale_status)) || 0);
      const asText = String((it && it.after_sale_info && (it.after_sale_info.after_sale_text || it.after_sale_info.after_sale_type_text)) || "");
      if (asCode > 0 || asText) return asText || "退款中";
    }
    return String((ord.order_status_info && ord.order_status_info.order_status_text) || "待发货");
  }

  function renderPendingTable() {
    tbody.innerHTML = "";
    if (!state.pendingOrders.length) {
      const tr = document.createElement("tr");
      tr.innerHTML = '<td colspan="6" class="aurora-empty">暂无数据</td>';
      tbody.appendChild(tr);
      return;
    }
    for (const ord of state.pendingOrders) {
      const key = getOrderRowKey(ord);
      const items = Array.isArray(ord.product_item) ? ord.product_item : [];
      const childIds = items.map((p) => String(p.item_order_id || "")).filter((id) => id && id !== String(ord.shop_order_id));
      const skuSummary = items.map((p) => (p.merchant_sku_code || p.code || "") + " " + (p.product_name || "") + " x" + (p.combo_num || 1)).join("；");
      const statusLabel = getOrderStatusLabel(ord);
      const buyerNote = String(ord.buyer_words || "").trim();
      const tr = document.createElement("tr");
      tr.setAttribute("data-row-key", key);
      const checked = state.selectedOrderKeys.has(key);
      tr.innerHTML =
        '<td><input type="checkbox" class="row-cb"' + (checked ? " checked" : "") + ' /></td>' +
        '<td><div class="order-id-main">' + String(ord.shop_order_id || "") + '</div>' +
        (childIds.length ? '<div class="order-id-sub">' + childIds.join(" ") + '</div>' : '') + '</td>' +
        '<td>' + skuSummary + '</td>' +
        '<td><span class="status-pill">' + statusLabel + '</span>' + (buyerNote ? '<div class="buyer-note">' + buyerNote + '</div>' : '') + '</td>' +
        '<td>¥' + (Number(ord.pay_amount || 0) / 100).toFixed(2) + '</td>' +
        '<td><span class="muted">待寄件</span></td>';
      const cb = tr.querySelector(".row-cb");
      cb.addEventListener("change", () => {
        if (cb.checked) state.selectedOrderKeys.add(key);
        else state.selectedOrderKeys.delete(key);
      });
      tbody.appendChild(tr);
    }
  }

  function mapPkgStatusText(st) {
    if (st === "shop_canceled" || st === "logistics_canceled") return "已取消";
    if (st === "collected" || st === "on_the_way" || st === "delivering" || st === "wait_pick") return "已揽收";
    if (st === "signed") return "已签收";
    return "待揽收";
  }

  function renderShippedTable() {
    tbody.innerHTML = "";
    if (!state.shippedPackages.length) {
      const tr = document.createElement("tr");
      tr.innerHTML = '<td colspan="6" class="aurora-empty">暂无数据</td>';
      tbody.appendChild(tr);
      return;
    }
    for (const pkg of state.shippedPackages) {
      const ordIds = (Array.isArray(pkg.order_list) ? pkg.order_list : []).flatMap((o) => {
        const ids = [];
        if (o && o.shop_order_id) ids.push(String(o.shop_order_id));
        if (o && Array.isArray(o.product_item)) {
          for (const p of o.product_item) {
            if (p && p.item_order_id && !ids.includes(String(p.item_order_id))) ids.push(String(p.item_order_id));
          }
        }
        return ids;
      });
      const stText = mapPkgStatusText(String(pkg.online_send_track_status || ""));
      const buttons = Array.isArray(pkg.buttons) ? pkg.buttons : [];
      const canCancel = buttons.includes("cancel_online_send") && stText === "待揽收";
      const tr = document.createElement("tr");
      tr.setAttribute("data-row-key", String(pkg.tracking_no || ordIds[0] || ""));
      tr.innerHTML =
        '<td><input type="checkbox" disabled /></td>' +
        '<td><div class="order-id-main">' + ordIds.join(" ") + '</div><div class="track-no">' + String(pkg.tracking_no || "") + '</div></td>' +
        '<td>在线寄件包裹</td>' +
        '<td><span class="status-pill">' + stText + '</span></td>' +
        '<td>' + String(pkg.logistics_company_name || pkg.logistics_company_code || "") + '</td>' +
        '<td>' + (canCancel ? '<button type="button" class="btn-cancel-pickup">取消寄件</button>' : '<span class="muted">' + stText + '</span>') + '</td>';
      const cancelBtn = tr.querySelector(".btn-cancel-pickup");
      if (cancelBtn) {
        cancelBtn.addEventListener("click", () => openCancelModal(pkg));
      }
      tbody.appendChild(tr);
    }
  }

  async function loadPendingOrders() {
    setSpinning(tableSpinner, true);
    try {
      const q = String(orderIdInput.value || "").trim();
      const qs = new URLSearchParams({
        appid: "1",
        source: "online_send",
        deliver_type: "5",
        tab: "stock_up",
        order_status: "stock_up",
        scene: "1",
        page: "0",
        pageSize: "100",
        _bid: "ffa_order",
        aid: "4272",
      });
      if (q) qs.set("order_id", q);
      if (state.aftersaleFilter) qs.set("aftersale_status", state.aftersaleFilter);
      const resp = await window.fetch("/api/order/searchlist?" + qs.toString(), { credentials: "include" });
      const body = await resp.json().catch(() => null);
      state.pendingOrders = Array.isArray(body && body.data) ? body.data : [];
      renderPendingTable();
    } finally {
      window.setTimeout(() => setSpinning(tableSpinner, false), 30);
    }
  }

  async function loadShippedPackages() {
    setSpinning(tableSpinner, true);
    try {
      const q = String(orderIdInput.value || "").trim();
      const qs = new URLSearchParams({
        appid: "1",
        source: "online_send",
        deliver_type: "5",
        deliver_goods_status: "deliver_goods_finish",
        package_type: "0",
        page: "0",
        pageSize: "50",
        order: "desc",
        order_by: "fetch_tracking_no_time",
        _bid: "ffa_order",
        aid: "4272",
      });
      if (q) qs.set("order_id_or_track_no", q);
      const resp = await window.fetch("/api/order/searchPackageList?" + qs.toString(), { credentials: "include" });
      const body = await resp.json().catch(() => null);
      state.shippedPackages = Array.isArray(body && body.data) ? body.data : [];
      renderShippedTable();
    } finally {
      window.setTimeout(() => setSpinning(tableSpinner, false), 30);
    }
  }

  function switchTab(nextTab) {
    state.tab = nextTab;
    for (const btn of root.querySelectorAll("[role='tab']")) {
      const isAct = btn.getAttribute("data-tab") === nextTab;
      btn.setAttribute("aria-selected", isAct ? "true" : "false");
      btn.classList.toggle("aurora-tabs-tab-active", isAct);
    }
    if (nextTab === "pending") loadPendingOrders();
    else loadShippedPackages();
  }

  for (const btn of root.querySelectorAll("[role='tab']")) {
    btn.addEventListener("click", () => switchTab(btn.getAttribute("data-tab") || "pending"));
  }

  aftersaleSelect.addEventListener("click", (e) => {
    const opt = e.target && e.target.closest ? e.target.closest("[role='option']") : null;
    if (opt) {
      state.aftersaleFilter = opt.getAttribute("data-val") || "";
      aftersaleHidden.value = state.aftersaleFilter;
      aftersaleDisplay.textContent = opt.textContent || "全部售后状态";
      aftersaleDropdown.style.display = "none";
      aftersaleSelect.setAttribute("aria-expanded", "false");
      return;
    }
    const open = aftersaleDropdown.style.display !== "none";
    aftersaleDropdown.style.display = open ? "none" : "block";
    aftersaleSelect.setAttribute("aria-expanded", open ? "false" : "true");
  });

  btnQuery.addEventListener("click", () => {
    if (state.tab === "pending") loadPendingOrders();
    else loadShippedPackages();
  });

  cbSelectAll.addEventListener("change", () => {
    state.selectedOrderKeys.clear();
    if (cbSelectAll.checked) {
      for (const ord of state.pendingOrders) state.selectedOrderKeys.add(getOrderRowKey(ord));
    }
    renderPendingTable();
  });

  function getSelectedOrders() {
    return state.pendingOrders.filter((ord) => state.selectedOrderKeys.has(getOrderRowKey(ord)));
  }

  function renderSenderOptions(filterText) {
    senderOptionsList.innerHTML = "";
    const q = String(filterText || "").trim().toUpperCase();
    const list = state.addresses.filter((a) => !q || formatAddressText(a).toUpperCase().includes(q));
    for (const a of list) {
      const div = document.createElement("div");
      div.className = "aurora-select-item-option";
      div.setAttribute("role", "option");
      div.textContent = formatAddressText(a);
      div.addEventListener("click", async () => {
        state.selectedAddress = a;
        const txt = formatAddressText(a);
        senderSelectedText.textContent = txt;
        senderSelectInput.value = txt;
        senderDropdown.style.display = "none";
        await refreshDrawerQuotes();
      });
      senderOptionsList.appendChild(div);
    }
  }

  function renderDrawerOrdersAndQuote() {
    const selected = getSelectedOrders();
    const chosen = state.expressInfos.find((c) => String(c.logistics_company_code || "") === state.selectedCarrierCode) || null;
    const priceInfos = chosen && Array.isArray(chosen.price_infos) ? chosen.price_infos : [];
    drawerOrdersTbody.innerHTML = "";
    selected.forEach((ord, idx) => {
      const key = getOrderRowKey(ord);
      const pi = priceInfos[idx] || priceInfos[0] || null;
      const pkgFen = pi ? Number(pi.logistics_cost || 0) + Number(pi.insured_cost || 0) : 0;
      const items = Array.isArray(ord.product_item) ? ord.product_item : [];
      const title = items.map((p) => p.merchant_sku_code || p.product_name || "").join(" ");
      const tr = document.createElement("tr");
      tr.innerHTML =
        '<td>' + key + '</td>' +
        '<td>' + title + '</td>' +
        '<td>' + (pkgFen > 0 ? "物流费：¥" + (pkgFen / 100).toFixed(2) : "计价中...") + '</td>';
      drawerOrdersTbody.appendChild(tr);
    });
    if (chosen && Number(chosen.total_cost || 0) > 0) {
      drawerQuoteSummary.textContent = "预估总报价：¥" + (Number(chosen.total_cost) / 100).toFixed(2);
    } else {
      drawerQuoteSummary.textContent = "预估总报价：--";
    }
  }

  function renderCarrierCards() {
    carrierCardsList.innerHTML = "";
    for (const c of state.expressInfos) {
      const code = String(c.logistics_company_code || "");
      const name = String(c.logistics_company_name || code);
      const costFen = Number(c.total_cost || 0);
      const isActive = code && code === state.selectedCarrierCode;
      const card = document.createElement("div");
      card.className = "expressCard__item" + (isActive ? " expressCardActive" : "") + (c.cant_send ? " disabled" : "");
      card.setAttribute("role", "radio");
      card.setAttribute("aria-checked", isActive ? "true" : "false");
      card.setAttribute("data-carrier-code", code);
      card.textContent = name + (costFen > 0 ? " ¥" + (costFen / 100).toFixed(2) : " 不可寄");
      if (!c.cant_send) {
        card.addEventListener("click", () => {
          state.selectedCarrierCode = code;
          renderCarrierCards();
          renderDrawerOrdersAndQuote();
        });
      }
      carrierCardsList.appendChild(card);
    }
    renderDrawerOrdersAndQuote();
  }

  async function refreshDrawerQuotes() {
    const selected = getSelectedOrders();
    if (!selected.length) return;
    const shopOrderList = selected.map((ord) => ({
      package_weight: 1000,
      insure_amount: 0,
      combine_id: "",
      order_base: [{ shop_order_id: String(ord.shop_order_id || ""), is_cancel_combine: false }],
    }));
    const resp = await window.fetch("/api/order/get_online_send_express_info?_bid=ffa_order&aid=4272", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        appid: 1,
        source: "online_send",
        deliver_type: 5,
        address: state.selectedAddress || {},
        fetch_type: 0,
        shop_order_list: shopOrderList,
      }),
    });
    const body = await resp.json().catch(() => null);
    state.expressInfos = Array.isArray(body && body.data && body.data.express_info) ? body.data.express_info : [];
    const firstAvail = state.expressInfos.find((c) => !c.cant_send);
    if (!state.selectedCarrierCode || !state.expressInfos.some((c) => c.logistics_company_code === state.selectedCarrierCode && !c.cant_send)) {
      state.selectedCarrierCode = firstAvail ? String(firstAvail.logistics_company_code || "") : "";
    }
    renderCarrierCards();
  }

  async function openDispatchDrawer() {
    const selected = getSelectedOrders();
    if (!selected.length) {
      showToast("请先勾选需要寄件的订单", true);
      return;
    }
    drawer.style.display = "flex";
    setSpinning(drawerSpinner, true);
    try {
      const addrResp = await window.fetch("/shopuser/tshopuser/getAfterSaleList?page=1&pageSize=500&sort=2&source=send_deliver&_bid=ffa_order&aid=4272", { credentials: "include" });
      const addrBody = await addrResp.json().catch(() => null);
      state.addresses = Array.isArray(addrBody && addrBody.data && addrBody.data.address_list) ? addrBody.data.address_list : [];
      renderSenderOptions("");
      await refreshDrawerQuotes();
    } finally {
      window.setTimeout(() => setSpinning(drawerSpinner, false), 30);
    }
  }

  function closeDispatchDrawer() {
    drawer.style.display = "none";
    senderDropdown.style.display = "none";
  }

  btnOpenDrawer.addEventListener("click", openDispatchDrawer);
  drawerCloseBtn.addEventListener("click", closeDispatchDrawer);
  btnDrawerCancel.addEventListener("click", closeDispatchDrawer);

  senderTrigger.addEventListener("click", () => {
    const open = senderDropdown.style.display !== "none";
    senderDropdown.style.display = open ? "none" : "block";
    if (!open) {
      senderSearchInput.value = "";
      renderSenderOptions("");
      senderSearchInput.focus();
    }
  });

  senderSearchInput.addEventListener("input", () => {
    renderSenderOptions(senderSearchInput.value);
  });
  senderSearchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") renderSenderOptions(senderSearchInput.value);
  });

  btnDrawerSubmit.addEventListener("click", async () => {
    const selected = getSelectedOrders();
    if (!selected.length || !state.selectedAddress || !state.selectedCarrierCode) {
      showToast("下单失败：请先选择发货地址和物流商", true);
      return;
    }
    const shopOrderList = selected.map((ord) => ({
      package_weight: 1000,
      insure_amount: 0,
      combine_id: "",
      order_base: [{ shop_order_id: String(ord.shop_order_id || ""), is_cancel_combine: false }],
    }));
    const resp = await window.fetch("/api/order/create_online_send_track_nos_and_deliver_goods?_bid=ffa_order&aid=4272", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        appid: 1,
        source: "online_send",
        deliver_type: 5,
        address: state.selectedAddress,
        fetch_type: 0,
        logistics_company_code: state.selectedCarrierCode,
        shop_order_list: shopOrderList,
      }),
    });
    const body = await resp.json().catch(() => null);
    const data = (body && body.data) || {};
    const okList = Array.isArray(data.success_fetch_tracking_no_list) ? data.success_fetch_tracking_no_list : [];
    const failList = [
      ...(Array.isArray(data.fail_fetch_tracking_no_list)
        ? data.fail_fetch_tracking_no_list
        : Array.isArray(data.fail_fetch_list)
          ? data.fail_fetch_list
          : []),
      ...(Array.isArray(data.fail_deliver_list) ? data.fail_deliver_list : []),
    ];
    if (failList.length > 0 && okList.length > 0) {
      showToast("成功 " + okList.length + " 单，失败 " + failList.length + " 单", true);
      closeDispatchDrawer();
      state.selectedOrderKeys.clear();
      await loadPendingOrders();
      return;
    }
    if (failList.length > 0 || !body || Number(body.code || 0) !== 0) {
      showToast("下单失败：" + String((failList[0] && failList[0].fail_msg) || (body && body.msg) || "未知错误"), true);
      return;
    }
    showToast("寄件成功，已发货 " + okList.length + " 单", false);
    closeDispatchDrawer();
    state.selectedOrderKeys.clear();
    await loadPendingOrders();
  });

  function openCancelModal(pkg) {
    state.cancelTarget = pkg;
    cancelModalDesc.textContent = "确认取消运单 " + String(pkg.tracking_no || "") + "？请选择取消原因：";
    for (const cb of cancelModal.querySelectorAll(".cancel-reason-cb")) {
      cb.checked = false;
    }
    btnCancelConfirm.disabled = true;
    cancelModal.style.display = "block";
  }

  function closeCancelModal() {
    cancelModal.style.display = "none";
    state.cancelTarget = null;
  }

  for (const cb of cancelModal.querySelectorAll(".cancel-reason-cb")) {
    cb.addEventListener("change", () => {
      const anyChecked = [...cancelModal.querySelectorAll(".cancel-reason-cb")].some((el) => el.checked);
      btnCancelConfirm.disabled = !anyChecked;
    });
  }
  btnCancelDismiss.addEventListener("click", closeCancelModal);
  cancelModalClose.addEventListener("click", closeCancelModal);

  btnCancelConfirm.addEventListener("click", async () => {
    const pkg = state.cancelTarget;
    if (!pkg) return;
    const reasons = [...cancelModal.querySelectorAll(".cancel-reason-cb:checked")].map((el) => el.value);
    const resp = await window.fetch("/api/order/cancel_online_send_track_nos?_bid=ffa_order&aid=4272", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        appid: 1,
        tab: 1,
        cancel_list: [{ tracking_no: pkg.tracking_no, logistics_company_code: pkg.logistics_company_code }],
        cancel_reason_list: reasons.length ? reasons : ["不想寄/下错单了"],
      }),
    });
    const body = await resp.json().catch(() => null);
    const failList = Array.isArray(body && body.data && body.data.fail_list) ? body.data.fail_list : [];
    closeCancelModal();
    if (failList.length > 0) {
      showToast(String(failList[0].fail_msg || "取消寄件失败"), true);
    } else {
      showToast("取消寄件成功", false);
    }
    await loadShippedPackages();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      aftersaleDropdown.style.display = "none";
      senderDropdown.style.display = "none";
      closeDispatchDrawer();
      closeCancelModal();
    }
  });

  loadPendingOrders();
})();
  `;
}

function renderAddressListBody(): string {
  return `
  <div id="twin-address-list" class="address-list-root">
    <header class="twin-header">
      <h1>地址库管理 · 抖店仿真孪生</h1>
      <div class="address-header-actions">
        <span id="addr-count-badge" class="status-pill">已加载 0 / 500</span>
        <button type="button" id="btn-new-address" class="btn-primary">新建地址</button>
      </div>
    </header>

    <section class="table-wrap">
      <table class="addresses-table">
        <thead>
          <tr>
            <th>联系人 / 编号</th>
            <th>手机号</th>
            <th>省市区</th>
            <th>详细地址</th>
            <th>标签</th>
          </tr>
        </thead>
        <tbody id="addresses-tbody">
          <tr><td colspan="5" class="aurora-empty">加载中...</td></tr>
        </tbody>
      </table>
    </section>

    <div id="addr-toast-root" class="toast-root"></div>

    <!-- Aurora Create Address Modal -->
    <div id="address-create-modal" class="address-create-modal aurora-modal-content auxo-modal-content" role="dialog" aria-label="新建地址" style="display:none;">
      <div class="modal-header">
        <h3>新建地址</h3>
        <button type="button" class="aurora-modal-close" aria-label="Close">×</button>
      </div>
      <div class="modal-body address-modal-body">
        <div class="addr-form-group">
          <label for="addr-smart-fill">智能填写</label>
          <textarea id="addr-smart-fill" rows="2" placeholder="粘贴地址信息，支持智能识别省市区、联系人、手机号"></textarea>
          <div class="smart-fill-actions">
            <button type="button" id="btn-smart-fill" class="btn-accent">智能识别</button>
            <span id="smart-fill-status" class="muted"></span>
          </div>
        </div>

        <div class="addr-form-group">
          <label for="addr-contact-name">联系人</label>
          <input id="addr-contact-name" type="text" placeholder="请输入联系人" autocomplete="off" />
        </div>

        <div class="addr-form-group">
          <label for="addr-contact-phone">手机号</label>
          <input id="addr-contact-phone" type="text" placeholder="请输入手机号" autocomplete="off" />
        </div>

        <div class="addr-form-group">
          <label>所在地区（省 / 市 / 区）</label>
          <div class="addr-region-row">
            <input id="addr-province" type="text" placeholder="省" autocomplete="off" />
            <input id="addr-city" type="text" placeholder="市" autocomplete="off" />
            <input id="addr-district" type="text" placeholder="区/县" autocomplete="off" />
          </div>
        </div>

        <div class="addr-form-group">
          <label for="addr-detail">详细地址</label>
          <textarea id="addr-detail" rows="2" placeholder="请输入详细地址"></textarea>
        </div>

        <div class="addr-form-group">
          <label for="addr-aftersale-remark">售后备注</label>
          <input id="addr-aftersale-remark" type="text" placeholder="请输入售后备注（选填）" value="" autocomplete="off" />
        </div>

        <div class="addr-form-group">
          <label for="addr-sms-code">短信验证码</label>
          <input id="addr-sms-code" type="text" placeholder="请输入短信验证码" value="" autocomplete="off" />
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" id="btn-addr-cancel">取消</button>
        <button type="button" id="btn-addr-save" class="btn-primary">确定</button>
      </div>
    </div>
  </div>
  `;
}

function renderAddressListScript(): string {
  return `
(function initAddressListUi() {
  const root = document.getElementById("twin-address-list");
  if (!root) return;

  const tbody = document.getElementById("addresses-tbody");
  const countBadge = document.getElementById("addr-count-badge");
  const btnNewAddress = document.getElementById("btn-new-address");
  const modal = document.getElementById("address-create-modal");
  const modalCloseBtn = modal.querySelector(".aurora-modal-close");
  const btnCancel = document.getElementById("btn-addr-cancel");
  const btnSave = document.getElementById("btn-addr-save");
  const btnSmartFill = document.getElementById("btn-smart-fill");
  const smartFillStatus = document.getElementById("smart-fill-status");

  const smartFillEl = document.getElementById("addr-smart-fill");
  const contactNameEl = document.getElementById("addr-contact-name");
  const contactPhoneEl = document.getElementById("addr-contact-phone");
  const provinceEl = document.getElementById("addr-province");
  const cityEl = document.getElementById("addr-city");
  const districtEl = document.getElementById("addr-district");
  const detailEl = document.getElementById("addr-detail");
  const remarkEl = document.getElementById("addr-aftersale-remark");
  const smsCodeEl = document.getElementById("addr-sms-code");

  function resetModalFields() {
    smartFillEl.value = "";
    contactNameEl.value = "";
    contactPhoneEl.value = "";
    provinceEl.value = "";
    cityEl.value = "";
    districtEl.value = "";
    detailEl.value = "";
    remarkEl.value = "";
    smsCodeEl.value = "";
    smartFillStatus.textContent = "";
  }

  function openModal() {
    resetModalFields();
    modal.style.display = "block";
  }

  function closeModal() {
    modal.style.display = "none";
  }

  btnNewAddress.addEventListener("click", openModal);
  modalCloseBtn.addEventListener("click", closeModal);
  btnCancel.addEventListener("click", closeModal);

  btnSmartFill.addEventListener("click", () => {
    const raw = String(smartFillEl.value || "").trim();
    if (!raw) return;
    const phoneMatch = raw.match(/1[3-9]\\d{9}/);
    if (phoneMatch && !contactPhoneEl.value) {
      contactPhoneEl.value = phoneMatch[0];
    }
    const regionMatch = raw.match(/([\\u4e00-\\u9fa5]{2,8}(?:省|自治区|市))([\\u4e00-\\u9fa5]{2,8}(?:市|州|盟|区))?([\\u4e00-\\u9fa5]{2,8}(?:区|县|市|旗))?/);
    if (regionMatch) {
      if (regionMatch[1]) provinceEl.value = regionMatch[1];
      if (regionMatch[2]) cityEl.value = regionMatch[2];
      if (regionMatch[3]) districtEl.value = regionMatch[3];
    }
    const tokens = raw.split(/\\s+/).filter(Boolean);
    if (tokens.length > 0 && !contactNameEl.value) {
      contactNameEl.value = tokens[0];
    }
    smartFillStatus.textContent = "已智能识别";
  });

  btnSave.addEventListener("click", () => {
    closeModal();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeModal();
  });

  async function loadAddresses() {
    try {
      const resp = await window.fetch("/shopuser/tshopuser/getAfterSaleList?sort=1&page=1&pageSize=200&abnormal_address=0&_bid=ffa_order&aid=4272", { credentials: "include" });
      const body = await resp.json().catch(() => null);
      const list = Array.isArray(body && body.data && body.data.address_list) ? body.data.address_list : [];
      const total = Number((body && body.data && (body.data.normal_address_count ?? body.data.total)) || list.length);
      countBadge.textContent = "已加载 " + total + " / 500";
      tbody.innerHTML = "";
      if (!list.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="aurora-empty">暂无地址</td></tr>';
        return;
      }
      for (const a of list.slice(0, 50)) {
        const tr = document.createElement("tr");
        const tags = [];
        if (a.is_default === 1) tags.push("默认退货");
        if (a.is_send_default === 1) tags.push("默认发货");
        tr.innerHTML =
          "<td>" + String(a.user_name || "") + "</td>" +
          "<td>" + String(a.mobile || "") + "</td>" +
          "<td>" + [a.province_name, a.city_name, a.town_name].filter(Boolean).join(" ") + "</td>" +
          "<td>" + String(a.detail_address || a.detail || "") + "</td>" +
          "<td>" + (tags.length ? '<span class="status-pill">' + tags.join(" / ") + "</span>" : '<span class="muted">普通</span>') + "</td>";
        tbody.appendChild(tr);
      }
    } catch {
      tbody.innerHTML = '<tr><td colspan="5" class="aurora-empty">地址加载失败</td></tr>';
    }
  }

  loadAddresses();
})();
  `;
}

/**
 * Renders the in-page HTML shell for all `/ffa/*` Doudian Digital Twin routes.
 * Includes:
 * 1. `window.__INITIAL_USER_INFO__` & `__tea_cache_tokens_1215`
 * 2. 5-layer `window.fetch` wrapper (string-URL assertion, `msToken` injection, `HEAD` CSRF preflight + `x-secsdk-csrf-token`,
 *    and authentic `TTGCaptcha` Promise-hanging trap with `#captcha_container` + `window.__vc_is_render__`)
 * 3. Real RFC 6455 WebSocket-backed `window.frontierInstance.fws` with `reconnect_swap` reference swap support
 * 4. Interactive `/ffa/morder/logistics/online-post` workspace matching `ariaHealer.ts` & `egoDriver.ts` DOM contracts
 */
export function renderDigitalTwinPage(params: DigitalTwinPageParams): string {
  const pathname = params.pathname || "/ffa/morder/order/list";
  const csrfToken = params.csrfToken || "twin_csrf_initial";
  const shopId = params.shopId || "D1";
  const shopName = params.shopName || "小花园里(仿真孪生)";
  const isOnlinePost = pathname.includes("/logistics/online-post");
  const isAddressList = pathname.includes("/address-list");

  const initialUserInfo = {
    data: {
      token: csrfToken,
      shop_id: shopId,
      shop_name: shopName,
    },
  };

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>抖店商家后台 · ${escapeHtml(pathname)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; background: #f5f6f8; color: #1d2129; font-size: 14px; }
    .online-post-root, .address-list-root, .generic-shell { max-width: 1180px; margin: 0 auto; padding: 16px; }
    .address-header-actions { display: flex; align-items: center; gap: 10px; }
    .twin-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
    .twin-header h1 { margin: 0; font-size: 18px; color: #293b63; }
    .aurora-tabs { display: flex; gap: 8px; }
    .aurora-tabs-tab { padding: 8px 16px; border: 1px solid #d0d5dd; background: #fff; border-radius: 6px; cursor: pointer; font-size: 14px; }
    .aurora-tabs-tab-active { background: #293b63; color: #fff; border-color: #293b63; }
    .filter-bar { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; background: #fff; padding: 12px; border-radius: 8px; margin-bottom: 12px; border: 1px solid #e5e6eb; }
    .field { display: flex; align-items: center; gap: 8px; position: relative; }
    input[type="text"] { padding: 7px 10px; border: 1px solid #c9cdd4; border-radius: 4px; min-width: 240px; }
    .aurora-select { position: relative; min-width: 180px; border: 1px solid #c9cdd4; border-radius: 4px; padding: 7px 10px; background: #fff; cursor: pointer; }
    .aurora-select-dropdown { position: absolute; top: calc(100% + 4px); left: 0; min-width: 260px; max-height: 280px; overflow-y: auto; background: #fff; border: 1px solid #c9cdd4; border-radius: 6px; box-shadow: 0 8px 24px rgba(0,0,0,0.12); z-index: 200; padding: 6px; }
    .aurora-select-item-option { padding: 8px 10px; border-radius: 4px; cursor: pointer; }
    .aurora-select-item-option:hover { background: #eef2ff; }
    button { padding: 7px 14px; border-radius: 4px; border: 1px solid #c9cdd4; background: #fff; cursor: pointer; font-size: 14px; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-primary { background: #293b63; color: #fff; border-color: #293b63; }
    .btn-accent { background: #1677ff; color: #fff; border-color: #1677ff; }
    .btn-danger { background: #d93025; color: #fff; border-color: #d93025; }
    .table-wrap { background: #fff; border-radius: 8px; border: 1px solid #e5e6eb; overflow: hidden; }
    table { width: 100%; border-collapse: collapse; }
    th, td { padding: 10px 12px; border-bottom: 1px solid #f0f1f5; text-align: left; vertical-align: top; }
    th { background: #fafafa; font-weight: 600; color: #4e5969; }
    .order-id-main { font-weight: 600; font-family: monospace; }
    .order-id-sub, .track-no, .buyer-note, .muted { color: #6b7280; font-size: 12px; margin-top: 2px; }
    .status-pill { display: inline-block; padding: 2px 8px; border-radius: 999px; background: #eef2ff; color: #293b63; font-size: 12px; }
    .aurora-empty { text-align: center; color: #86909c; padding: 28px; }
    .toast-root { position: fixed; top: 16px; right: 16px; z-index: 9500; }
    .aurora-message-success { background: #e8ffea; color: #007d34; border: 1px solid #7be188; padding: 10px 16px; border-radius: 6px; box-shadow: 0 4px 12px rgba(0,0,0,0.08); }
    .aurora-message-error { background: #ffece8; color: #cb2634; border: 1px solid #fdcdc5; padding: 10px 16px; border-radius: 6px; box-shadow: 0 4px 12px rgba(0,0,0,0.08); }
    .aurora-drawer-section { position: fixed; top: 0; right: 0; width: 560px; max-width: 96vw; height: 100vh; background: #fff; box-shadow: -8px 0 28px rgba(0,0,0,0.18); z-index: 3000; flex-direction: column; }
    .drawer-header, .drawer-footer, .modal-header, .modal-footer { padding: 14px 18px; border-bottom: 1px solid #e5e6eb; display: flex; justify-content: space-between; align-items: center; }
    .drawer-footer, .modal-footer { border-bottom: none; border-top: 1px solid #e5e6eb; }
    .drawer-body { flex: 1; overflow-y: auto; padding: 16px 18px; }
    .drawer-block { margin-bottom: 16px; }
    .block-label { font-weight: 600; margin-bottom: 8px; color: #293b63; }
    .sender-aurora-select { width: 100%; }
    .aurora-select-selector { display: flex; align-items: center; gap: 6px; }
    .aurora-select-input, .aurora-select-search-input { width: 1px; height: 1px; opacity: 0.01; min-width: 0; padding: 0; border: 0; position: absolute; pointer-events: none; }
    .download_guidePopover__3-m6Z { position: fixed; right: 16px; bottom: 16px; z-index: 150; background: #fffbe6; border: 1px solid #ffe58f; color: #614700; padding: 8px 12px; border-radius: 6px; box-shadow: 0 4px 12px rgba(0,0,0,0.08); display: flex; align-items: center; gap: 8px; font-size: 12px; }
    .popover-dismiss-btn { border: none; background: transparent; padding: 0 4px; cursor: pointer; font-size: 14px; color: #8c6d1f; }
    .aurora-spin { display: flex; align-items: center; justify-content: center; gap: 8px; padding: 8px 12px; background: rgba(255,255,255,0.88); color: #293b63; font-size: 13px; border-bottom: 1px solid #f0f1f5; }
    .aurora-spin-dot { width: 12px; height: 12px; border-radius: 50%; border: 2px solid #293b63; border-top-color: transparent; display: inline-block; }
    .aurora-spin-spinning .aurora-spin-dot { animation: twin-spin 0.8s linear infinite; }
    @keyframes twin-spin { to { transform: rotate(360deg); } }
    .carrier-cards-list { display: flex; flex-wrap: wrap; gap: 10px; }
    .expressCard__item { padding: 10px 14px; border: 1px solid #c9cdd4; border-radius: 6px; cursor: pointer; background: #fff; min-width: 140px; }
    .expressCardActive { border-color: #293b63; background: #eef2ff; font-weight: 600; }
    .quote-summary { font-weight: 600; color: #d96b43; font-size: 15px; }
    .online-post-cancel-modal { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); width: 420px; max-width: 92vw; background: #fff; border-radius: 8px; box-shadow: 0 12px 36px rgba(0,0,0,0.22); z-index: 4000; border: 1px solid #e5e6eb; }
    .address-create-modal { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); width: 520px; max-width: 94vw; max-height: 90vh; overflow-y: auto; background: #fff; border-radius: 8px; box-shadow: 0 12px 36px rgba(0,0,0,0.22); z-index: 4000; border: 1px solid #e5e6eb; }
    .address-modal-body { display: flex; flex-direction: column; gap: 12px; }
    .addr-form-group { display: flex; flex-direction: column; gap: 6px; }
    .addr-form-group label { font-weight: 600; color: #293b63; font-size: 13px; }
    .addr-form-group input[type="text"], .addr-form-group textarea { width: 100%; min-width: 0; padding: 8px 10px; border: 1px solid #c9cdd4; border-radius: 4px; font-size: 14px; font-family: inherit; }
    .addr-region-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
    .smart-fill-actions { display: flex; align-items: center; gap: 10px; }
    .modal-body { padding: 16px 18px; }
    .cancelReasonList { display: flex; flex-direction: column; gap: 10px; margin-top: 10px; }
    .cancelReasonList label { display: flex; align-items: center; gap: 8px; cursor: pointer; }
  </style>
</head>
<body>
  <script>
  (function bootstrapDoudianTwinRuntime() {
    window.__INITIAL_USER_INFO__ = ${safeInlineJson(initialUserInfo)};
    window.__vc_is_render__ = false;
    window.__twinFetchViolations = [];
    window.__twinSecsdkCsrf = "";
    try {
      if (!localStorage.getItem("__tea_cache_tokens_1215")) {
        localStorage.setItem("__tea_cache_tokens_1215", JSON.stringify({ web_id: "twin_ttwid_7419001" }));
      }
    } catch {}

    const nativeFetch = window.fetch.bind(window);
    const pendingCaptchaWaiters = [];

    function renderCaptchaOverlay() {
      let el = document.getElementById("captcha_container");
      if (!el) {
        el = document.createElement("div");
        el.id = "captcha_container";
        el.style.cssText = "position:fixed;inset:0;width:360px;height:280px;display:block;z-index:99999;background:#fff;border:2px solid #d96b43;padding:20px;box-shadow:0 8px 32px rgba(0,0,0,0.3);";
        el.textContent = "请完成滑块验证";
        (document.body || document.documentElement).appendChild(el);
      } else {
        el.style.display = "block";
      }
    }

    function clearCaptchaOverlay() {
      window.__vc_is_render__ = false;
      const el = document.getElementById("captcha_container");
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }

    function notifyCaptchaSolved() {
      clearCaptchaOverlay();
      while (pendingCaptchaWaiters.length > 0) {
        const resolve = pendingCaptchaWaiters.shift();
        try { resolve(); } catch {}
      }
    }

    function waitForCaptchaSolved(signal) {
      return new Promise((resolve, reject) => {
        let done = false;
        let pollId = null;
        const finish = (err) => {
          if (done) return;
          done = true;
          if (pollId !== null) {
            window.clearInterval(pollId);
            pollId = null;
          }
          if (err) reject(err);
          else resolve();
        };
        pendingCaptchaWaiters.push(() => finish());
        if (signal) {
          if (signal.aborted) {
            finish(new DOMException("Aborted", "AbortError"));
            return;
          }
          signal.addEventListener("abort", () => finish(new DOMException("Aborted", "AbortError")), { once: true });
        }
        pollId = window.setInterval(async () => {
          if (done) return;
          try {
            const stResp = await nativeFetch("/__chaos/captcha/status", { credentials: "include" });
            const st = await stResp.json().catch(() => null);
            if (st && st.solved === true) {
              notifyCaptchaSolved();
            }
          } catch {}
        }, 250);
      });
    }

    function isChaosUrl(urlStr) {
      try {
        const u = new URL(urlStr, location.origin);
        return u.pathname.startsWith("/__chaos/");
      } catch {
        return false;
      }
    }

    function appendQueryParam(urlStr, key, value) {
      try {
        const u = new URL(urlStr, location.origin);
        if (u.origin !== location.origin || u.pathname.startsWith("/__chaos/")) return urlStr;
        if (!u.searchParams.has(key)) u.searchParams.set(key, value);
        return urlStr.startsWith("http://") || urlStr.startsWith("https://")
          ? u.toString()
          : u.pathname + u.search + u.hash;
      } catch {
        return urlStr;
      }
    }

    function mergeHeader(init, name, value) {
      const next = Object.assign({}, init || {});
      const h = new Headers(next.headers || undefined);
      if (!h.has(name)) h.set(name, value);
      next.headers = h;
      return next;
    }

    // Layer 1 (innermost): native transport + authentic TTGCaptcha Promise-hanging trap
    async function layer5TTGCaptchaTrap(urlStr, init) {
      const resp = await nativeFetch(urlStr, init);
      if (isChaosUrl(urlStr)) return resp;
      try {
        const refreshedCsrf = resp.headers.get("x-ware-csrf-token") || resp.headers.get("x-secsdk-csrf-token");
        if (refreshedCsrf && urlStr.includes("/common/index/index")) {
          window.__twinSecsdkCsrf = refreshedCsrf;
        }
      } catch {}
      const bdturing = resp.headers.get("bdturing-verify") || resp.headers.get("x-vc-bdturing-parameters");
      if (!bdturing) return resp;

      window.__vc_is_render__ = true;
      renderCaptchaOverlay();
      await waitForCaptchaSolved(init && init.signal);
      clearCaptchaOverlay();
      return nativeFetch(urlStr, init);
    }

    // Layer 2: secsdk.csrf automatic HEAD /getSecsdkCsrfToken preflight & x-secsdk-csrf-token injection on POST
    async function layer4SecsdkCsrf(urlStr, init) {
      const method = String((init && init.method) || "GET").toUpperCase();
      if (method === "POST" && !isChaosUrl(urlStr)) {
        if (!window.__twinSecsdkCsrf) {
          try {
            const headResp = await nativeFetch("/getSecsdkCsrfToken", { method: "HEAD", credentials: "include" });
            window.__twinSecsdkCsrf =
              headResp.headers.get("x-ware-csrf-token") ||
              headResp.headers.get("x-secsdk-csrf-token") ||
              (window.__INITIAL_USER_INFO__ && window.__INITIAL_USER_INFO__.data && window.__INITIAL_USER_INFO__.data.token) ||
              "twin_csrf_hdr";
          } catch {
            window.__twinSecsdkCsrf = "twin_csrf_hdr";
          }
        }
        return layer5TTGCaptchaTrap(urlStr, mergeHeader(init, "x-secsdk-csrf-token", window.__twinSecsdkCsrf));
      }
      return layer5TTGCaptchaTrap(urlStr, init);
    }

    // Layer 3: bdms msToken attachment (GET only — matching live #9 where raw fetch POST only gets x-secsdk-csrf-token)
    function layer3BdmsMsToken(urlStr, init) {
      const method = String((init && init.method) || "GET").toUpperCase();
      if (method !== "GET") {
        return layer4SecsdkCsrf(urlStr, init);
      }
      const tok =
        (window.__INITIAL_USER_INFO__ && window.__INITIAL_USER_INFO__.data && window.__INITIAL_USER_INFO__.data.token) ||
        "twin_ms_token";
      const taggedUrl = appendQueryParam(urlStr, "msToken", "ms_" + tok);
      return layer4SecsdkCsrf(taggedUrl, init);
    }

    // Layer 4: verifyFp telemetry tagger (GET only — matching live #9)
    function layer2VerifyFp(urlStr, init) {
      const method = String((init && init.method) || "GET").toUpperCase();
      if (method !== "GET") {
        return layer3BdmsMsToken(urlStr, init);
      }
      const taggedUrl = appendQueryParam(urlStr, "verifyFp", "verify_twin_fp");
      return layer3BdmsMsToken(taggedUrl, init);
    }

    // Layer 5 (outermost): strict string-URL guard (rejects non-string Request instances)
    window.fetch = function doudianFiveLayerFetch(input, init) {
      if (typeof input !== "string") {
        window.__twinFetchViolations.push({
          ts: Date.now(),
          kind: "non_string_fetch_input",
          ctor: input && input.constructor ? input.constructor.name : typeof input,
        });
        return Promise.reject(
          new TypeError("Doudian 5-layer fetch guard: input must be a string URL (never a Request instance)"),
        );
      }
      return layer2VerifyFp(input, init);
    };

    // Real RFC 6455 WebSocket-backed window.frontierInstance.fws with pbbp2.Frame shape,
    // "hi" heartbeats, multi-item "230001" frames, and real socket disconnect/reconnect_swap support
    const encoder = new TextEncoder();
    let frontierSeqId = 0;
    function createFrontierSocket() {
      const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = wsProto + "//" + location.host + "/ws/frontier";
      const listeners = new Map();
      const ws = new WebSocket(wsUrl);
      let manualClose = false;
      let reconnectScheduled = false;

      const emitMessage = (frame, rawData) => {
        const set = listeners.get("message");
        if (!set) return;
        for (const fn of [...set]) {
          try {
            fn({ message: frame, data: rawData });
          } catch {}
        }
      };

      const scheduleReconnect = () => {
        if (manualClose || reconnectScheduled) return;
        reconnectScheduled = true;
        window.setTimeout(() => {
          if (window.frontierInstance && window.frontierInstance.fws === fws) {
            window.frontierInstance.fws = createFrontierSocket();
          }
        }, 120);
      };

      const fws = {
        get readyState() {
          return ws.readyState;
        },
        get wsReadyState() {
          return ws.readyState;
        },
        addEventListener(type, fn) {
          if (typeof fn !== "function") return;
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          const set = listeners.get(type);
          if (set) set.delete(fn);
        },
        close() {
          manualClose = true;
          try { ws.close(); } catch {}
        },
      };

      ws.addEventListener("close", () => {
        const closeListeners = listeners.get("close");
        if (closeListeners) {
          for (const fn of [...closeListeners]) {
            try { fn({ type: "close" }); } catch {}
          }
        }
        scheduleReconnect();
      });

      ws.addEventListener("message", (ev) => {
        const raw = typeof ev.data === "string" ? ev.data : "";
        if (!raw) return;
        if (raw === "hi") {
          frontierSeqId += 1;
          const hbBytes = encoder.encode("hi");
          emitMessage(
            {
              payload: hbBytes,
              payloadType: "text/plain;charset=utf-8",
              textPayload: "hi",
              service: 1,
              method: 0,
              headers: [{ key: "frame_type", value: "heartbeat" }],
              SeqID: frontierSeqId,
            },
            "hi",
          );
          return;
        }
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch {}
        if (parsed && typeof parsed === "object" && parsed.__twinCmd === "reconnect_swap") {
          manualClose = true;
          try { ws.close(); } catch {}
          window.frontierInstance.fws = createFrontierSocket();
          return;
        }
        if (parsed && typeof parsed === "object" && parsed.__twinCmd === "captcha_solved") {
          notifyCaptchaSolved();
          return;
        }
        frontierSeqId += 1;
        const bytes = encoder.encode(raw);
        const isTodo230001 = Boolean(parsed && typeof parsed === "object" && Array.isArray(parsed["230001"]));
        const frame = {
          payload: bytes,
          payloadType: "text/plain;charset=utf-8",
          textPayload: raw,
          service: isTodo230001 ? 20046 : 10001,
          method: 1,
          headers: [
            { key: "biz_type", value: isTodo230001 ? "230001" : "fxg_frontier" },
            { key: "content_type", value: "application/json;charset=utf-8" },
          ],
          SeqID: frontierSeqId,
        };
        emitMessage(frame, raw);
      });

      return fws;
    }

    window.frontierInstance = {
      fws: createFrontierSocket(),
    };
  })();
  </script>

  ${
    isOnlinePost
      ? renderOnlinePostBody()
      : isAddressList
        ? renderAddressListBody()
        : `<div class="generic-shell"><h1>抖店仿真孪生壳页</h1><p>当前路由：<code>${escapeHtml(pathname)}</code></p><p>店铺：${escapeHtml(shopName)} (${escapeHtml(shopId)})</p></div>`
  }

  ${isOnlinePost ? `<script>${renderOnlinePostScript()}</script>` : isAddressList ? `<script>${renderAddressListScript()}</script>` : ""}
</body>
</html>`;
}
