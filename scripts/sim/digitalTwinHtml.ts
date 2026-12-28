export interface DigitalTwinPageParams {
  pathname: string;
  csrfToken: string;
  shopId?: string;
  shopName?: string;
}

const escapeHtml = (raw: string): string =>
  String(raw).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const safeInlineJson = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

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
      <label class="field"><span>订单号</span><input id="order_id" type="text" placeholder="请输入订单号，多个用英文逗号隔开" autocomplete="off" /></label>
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
        <thead><tr><th style="width:42px;"><input type="checkbox" id="cb-select-all" /></th><th>订单号 / 运单号</th><th>商品 / 商家编码</th><th>状态 / 留言</th><th>金额 / 快递</th><th>操作</th></tr></thead>
        <tbody id="orders-tbody"><tr><td colspan="6" class="aurora-empty">加载中...</td></tr></tbody>
      </table>
    </section>
    <div id="toast-root" class="toast-root"></div>
    <div id="dispatch-drawer" class="aurora-drawer-section" role="dialog" aria-label="发起寄件" style="display:none;">
      <div class="drawer-header"><h2>发起寄件</h2><button type="button" class="aurora-drawer-close" aria-label="Close">×</button></div>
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
        <div class="drawer-block"><div class="block-label">发货物流商</div><div id="carrier-cards-list" class="carrier-cards-list"></div></div>
        <div class="drawer-block">
          <div class="block-label">待寄订单明细</div>
          <table class="drawer-orders-table"><thead><tr><th>订单号</th><th>商品</th><th>预估运费</th></tr></thead><tbody id="drawer-orders-tbody"></tbody></table>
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
    <div id="cancel-modal" class="online-post-cancel-modal aurora-modal-content" role="dialog" aria-label="取消寄件" style="display:none;">
      <div class="modal-header"><h3>取消寄件</h3><button type="button" class="aurora-modal-close" aria-label="Close">×</button></div>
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
  </div>`;
}

function renderOnlinePostScript(): string {
  return `(function initOnlinePostUi() {
  const $ = (id) => document.getElementById(id), root = $("twin-online-post");
  if (!root) return;
  const st = { tab: "pending", aftersaleFilter: "", pendingOrders: [], shippedPackages: [], selectedOrderKeys: new Set(), addresses: [], selectedAddress: null, expressInfos: [], selectedCarrierCode: "", cancelTarget: null };
  const tbody = $("orders-tbody"), orderIdInput = $("order_id"), aftersaleSelect = root.querySelector(".aftersale-select");
  const aftersaleHidden = $("aftersale_status"), aftersaleDisplay = $("aftersale-display"), aftersaleDropdown = $("aftersale-dropdown");
  const cbSelectAll = $("cb-select-all"), toastRoot = $("toast-root"), tableSpinner = $("table-spinner"), drawerSpinner = $("drawer-spinner");
  const drawer = $("dispatch-drawer"), senderDropdown = $("sender-dropdown"), senderSearchInput = $("sender-search-input");
  const senderOptionsList = $("sender-options-list"), carrierCardsList = $("carrier-cards-list"), drawerOrdersTbody = $("drawer-orders-tbody");
  const drawerQuoteSummary = $("drawer-quote-summary"), cancelModal = $("cancel-modal"), btnCancelConfirm = $("btn-cancel-confirm");

  const apiJson = async (url, body) => (await window.fetch(url, body ? { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : { credentials: "include" })).json().catch(() => null);
  const setSpin = (el, on) => { if (el) { el.style.display = on ? "flex" : "none"; el.classList.toggle("aurora-spin-spinning", on); } };
  const showToast = (text, isErr) => {
    toastRoot.innerHTML = "";
    const el = document.createElement("div");
    el.className = isErr ? "aurora-message-error" : "aurora-message-success";
    el.setAttribute("role", isErr ? "alert" : "status");
    el.textContent = text;
    toastRoot.appendChild(el);
    window.setTimeout(() => { if (el.parentElement === toastRoot) toastRoot.removeChild(el); }, 6000);
  };
  const setEmpty = (cols, msg) => { tbody.innerHTML = '<tr><td colspan="' + cols + '" class="aurora-empty">' + msg + "</td></tr>"; };
  const fmtAddr = (a) => a ? [a.user_name || a.reciever_name, a.mobile, a.province_name || a.province, a.city_name || a.city, a.town_name || a.town, a.street_name || a.street, a.detail_address || a.detail, a.remark].filter((s) => typeof s === "string" && s.trim()).join(" ") : "";
  const rowKey = (ord) => { const its = Array.isArray(ord.product_item) ? ord.product_item : []; return its.length === 1 && its[0]?.item_order_id ? String(its[0].item_order_id) : String(ord.shop_order_id || ""); };
  const statusLabelOf = (ord) => {
    for (const it of Array.isArray(ord.product_item) ? ord.product_item : []) {
      const code = Number(it?.aftersale_status || it?.after_sale_info?.after_sale_status || 0);
      const txt = String(it?.after_sale_info?.after_sale_text || it?.after_sale_info?.after_sale_type_text || "");
      if (code > 0 || txt) return txt || "退款中";
    }
    return String(ord.order_status_info?.order_status_text || "待发货");
  };
  const pkgStatusText = (s) => (s === "shop_canceled" || s === "logistics_canceled" ? "已取消" : s === "signed" ? "已签收" : ["collected", "on_the_way", "delivering", "wait_pick"].includes(s) ? "已揽收" : "待揽收");
  const selectedOrders = () => st.pendingOrders.filter((o) => st.selectedOrderKeys.has(rowKey(o)));
  const buildShopOrderList = (list) => list.map((ord) => ({ package_weight: 1000, insure_amount: 0, combine_id: "", order_base: [{ shop_order_id: String(ord.shop_order_id || ""), is_cancel_combine: false }] }));

  $("btn-dismiss-guide")?.addEventListener("click", () => { if ($("download-guide-popover")) $("download-guide-popover").style.display = "none"; });

  function renderPendingTable() {
    if (!st.pendingOrders.length) return setEmpty(6, "暂无数据");
    tbody.innerHTML = "";
    for (const ord of st.pendingOrders) {
      const key = rowKey(ord), items = Array.isArray(ord.product_item) ? ord.product_item : [];
      const childIds = items.map((p) => String(p.item_order_id || "")).filter((id) => id && id !== String(ord.shop_order_id));
      const skuSummary = items.map((p) => (p.merchant_sku_code || p.code || "") + " " + (p.product_name || "") + " x" + (p.combo_num || 1)).join("；");
      const buyerNote = String(ord.buyer_words || "").trim(), tr = document.createElement("tr");
      tr.setAttribute("data-row-key", key);
      tr.innerHTML =
        '<td><input type="checkbox" class="row-cb"' + (st.selectedOrderKeys.has(key) ? " checked" : "") + " /></td>" +
        '<td><div class="order-id-main">' + String(ord.shop_order_id || "") + "</div>" + (childIds.length ? '<div class="order-id-sub">' + childIds.join(" ") + "</div>" : "") + "</td>" +
        "<td>" + skuSummary + '</td><td><span class="status-pill">' + statusLabelOf(ord) + "</span>" + (buyerNote ? '<div class="buyer-note">' + buyerNote + "</div>" : "") + "</td>" +
        "<td>¥" + (Number(ord.pay_amount || 0) / 100).toFixed(2) + '</td><td><span class="muted">待寄件</span></td>';
      const cb = tr.querySelector(".row-cb");
      cb.addEventListener("change", () => { cb.checked ? st.selectedOrderKeys.add(key) : st.selectedOrderKeys.delete(key); });
      tbody.appendChild(tr);
    }
  }

  function renderShippedTable() {
    if (!st.shippedPackages.length) return setEmpty(6, "暂无数据");
    tbody.innerHTML = "";
    for (const pkg of st.shippedPackages) {
      const ordIds = (Array.isArray(pkg.order_list) ? pkg.order_list : []).flatMap((o) => {
        const ids = o?.shop_order_id ? [String(o.shop_order_id)] : [];
        for (const p of Array.isArray(o?.product_item) ? o.product_item : []) if (p?.item_order_id && !ids.includes(String(p.item_order_id))) ids.push(String(p.item_order_id));
        return ids;
      });
      const stText = pkgStatusText(String(pkg.online_send_track_status || "")), canCancel = Array.isArray(pkg.buttons) && pkg.buttons.includes("cancel_online_send") && stText === "待揽收";
      const tr = document.createElement("tr");
      tr.setAttribute("data-row-key", String(pkg.tracking_no || ordIds[0] || ""));
      tr.innerHTML =
        '<td><input type="checkbox" disabled /></td><td><div class="order-id-main">' + ordIds.join(" ") + '</div><div class="track-no">' + String(pkg.tracking_no || "") + "</div></td>" +
        '<td>在线寄件包裹</td><td><span class="status-pill">' + stText + "</span></td><td>" + String(pkg.logistics_company_name || pkg.logistics_company_code || "") + "</td>" +
        "<td>" + (canCancel ? '<button type="button" class="btn-cancel-pickup">取消寄件</button>' : '<span class="muted">' + stText + "</span>") + "</td>";
      tr.querySelector(".btn-cancel-pickup")?.addEventListener("click", () => openCancelModal(pkg));
      tbody.appendChild(tr);
    }
  }

  async function loadTab(tab) {
    setSpin(tableSpinner, true);
    try {
      const q = String(orderIdInput.value || "").trim();
      if (tab === "pending") {
        const qs = new URLSearchParams({ appid: "1", source: "online_send", deliver_type: "5", tab: "stock_up", order_status: "stock_up", scene: "1", page: "0", pageSize: "100", _bid: "ffa_order", aid: "4272" });
        if (q) qs.set("order_id", q);
        if (st.aftersaleFilter) qs.set("aftersale_status", st.aftersaleFilter);
        const body = await apiJson("/api/order/searchlist?" + qs.toString());
        st.pendingOrders = Array.isArray(body?.data) ? body.data : [];
        renderPendingTable();
      } else {
        const qs = new URLSearchParams({ appid: "1", source: "online_send", deliver_type: "5", deliver_goods_status: "deliver_goods_finish", package_type: "0", page: "0", pageSize: "50", order: "desc", order_by: "fetch_tracking_no_time", _bid: "ffa_order", aid: "4272" });
        if (q) qs.set("order_id_or_track_no", q);
        const body = await apiJson("/api/order/searchPackageList?" + qs.toString());
        st.shippedPackages = Array.isArray(body?.data) ? body.data : [];
        renderShippedTable();
      }
    } finally { window.setTimeout(() => setSpin(tableSpinner, false), 30); }
  }

  for (const btn of root.querySelectorAll("[role='tab']")) {
    btn.addEventListener("click", () => {
      st.tab = btn.getAttribute("data-tab") || "pending";
      for (const b of root.querySelectorAll("[role='tab']")) {
        const act = b.getAttribute("data-tab") === st.tab;
        b.setAttribute("aria-selected", String(act));
        b.classList.toggle("aurora-tabs-tab-active", act);
      }
      loadTab(st.tab);
    });
  }

  aftersaleSelect.addEventListener("click", (e) => {
    const opt = e.target?.closest?.("[role='option']");
    if (opt) {
      st.aftersaleFilter = opt.getAttribute("data-val") || "";
      aftersaleHidden.value = st.aftersaleFilter;
      aftersaleDisplay.textContent = opt.textContent || "全部售后状态";
      aftersaleDropdown.style.display = "none";
      aftersaleSelect.setAttribute("aria-expanded", "false");
      return;
    }
    const open = aftersaleDropdown.style.display !== "none";
    aftersaleDropdown.style.display = open ? "none" : "block";
    aftersaleSelect.setAttribute("aria-expanded", String(!open));
  });

  $("btn-query").addEventListener("click", () => loadTab(st.tab));
  cbSelectAll.addEventListener("change", () => {
    st.selectedOrderKeys.clear();
    if (cbSelectAll.checked) for (const o of st.pendingOrders) st.selectedOrderKeys.add(rowKey(o));
    renderPendingTable();
  });

  function renderSenderOptions(filterText) {
    senderOptionsList.innerHTML = "";
    const q = String(filterText || "").trim().toUpperCase();
    for (const a of st.addresses.filter((x) => !q || fmtAddr(x).toUpperCase().includes(q))) {
      const div = document.createElement("div");
      div.className = "aurora-select-item-option"; div.setAttribute("role", "option"); div.textContent = fmtAddr(a);
      div.addEventListener("click", async () => {
        st.selectedAddress = a;
        const txt = fmtAddr(a);
        $("sender-selected-text").textContent = txt; $("sender-select-input").value = txt;
        senderDropdown.style.display = "none";
        await refreshDrawerQuotes();
      });
      senderOptionsList.appendChild(div);
    }
  }

  function renderDrawerOrdersAndQuote() {
    const chosen = st.expressInfos.find((c) => String(c.logistics_company_code || "") === st.selectedCarrierCode) || null;
    const priceInfos = Array.isArray(chosen?.price_infos) ? chosen.price_infos : [];
    drawerOrdersTbody.innerHTML = "";
    selectedOrders().forEach((ord, idx) => {
      const pi = priceInfos[idx] || priceInfos[0], pkgFen = pi ? Number(pi.logistics_cost || 0) + Number(pi.insured_cost || 0) : 0;
      const title = (Array.isArray(ord.product_item) ? ord.product_item : []).map((p) => p.merchant_sku_code || p.product_name || "").join(" ");
      const tr = document.createElement("tr");
      tr.innerHTML = "<td>" + rowKey(ord) + "</td><td>" + title + "</td><td>" + (pkgFen > 0 ? "物流费：¥" + (pkgFen / 100).toFixed(2) : "计价中...") + "</td>";
      drawerOrdersTbody.appendChild(tr);
    });
    drawerQuoteSummary.textContent = chosen && Number(chosen.total_cost || 0) > 0 ? "预估总报价：¥" + (Number(chosen.total_cost) / 100).toFixed(2) : "预估总报价：--";
  }

  function renderCarrierCards() {
    carrierCardsList.innerHTML = "";
    for (const c of st.expressInfos) {
      const code = String(c.logistics_company_code || ""), costFen = Number(c.total_cost || 0), act = Boolean(code && code === st.selectedCarrierCode);
      const card = document.createElement("div");
      card.className = "expressCard__item" + (act ? " expressCardActive" : "") + (c.cant_send ? " disabled" : "");
      card.setAttribute("role", "radio"); card.setAttribute("aria-checked", String(act)); card.setAttribute("data-carrier-code", code);
      card.textContent = String(c.logistics_company_name || code) + (costFen > 0 ? " ¥" + (costFen / 100).toFixed(2) : " 不可寄");
      if (!c.cant_send) card.addEventListener("click", () => { st.selectedCarrierCode = code; renderCarrierCards(); });
      carrierCardsList.appendChild(card);
    }
    renderDrawerOrdersAndQuote();
  }

  async function refreshDrawerQuotes() {
    const selected = selectedOrders();
    if (!selected.length) return;
    const body = await apiJson("/api/order/get_online_send_express_info?_bid=ffa_order&aid=4272", {
      appid: 1, source: "online_send", deliver_type: 5, address: st.selectedAddress || {}, fetch_type: 0, shop_order_list: buildShopOrderList(selected),
    });
    st.expressInfos = Array.isArray(body?.data?.express_info) ? body.data.express_info : [];
    const firstAvail = st.expressInfos.find((c) => !c.cant_send);
    if (!st.selectedCarrierCode || !st.expressInfos.some((c) => c.logistics_company_code === st.selectedCarrierCode && !c.cant_send)) {
      st.selectedCarrierCode = firstAvail ? String(firstAvail.logistics_company_code || "") : "";
    }
    renderCarrierCards();
  }

  const closeDrawer = () => { drawer.style.display = "none"; senderDropdown.style.display = "none"; };
  $("btn-open-drawer").addEventListener("click", async () => {
    if (!selectedOrders().length) return showToast("请先勾选需要寄件的订单", true);
    drawer.style.display = "flex"; setSpin(drawerSpinner, true);
    try {
      const addrBody = await apiJson("/shopuser/tshopuser/getAfterSaleList?page=1&pageSize=500&sort=2&source=send_deliver&_bid=ffa_order&aid=4272");
      st.addresses = Array.isArray(addrBody?.data?.address_list) ? addrBody.data.address_list : [];
      renderSenderOptions(""); await refreshDrawerQuotes();
    } finally { window.setTimeout(() => setSpin(drawerSpinner, false), 30); }
  });
  drawer.querySelector(".aurora-drawer-close").addEventListener("click", closeDrawer);
  $("btn-drawer-cancel").addEventListener("click", closeDrawer);
  $("sender-select-trigger").addEventListener("click", () => {
    const open = senderDropdown.style.display !== "none";
    senderDropdown.style.display = open ? "none" : "block";
    if (!open) { senderSearchInput.value = ""; renderSenderOptions(""); senderSearchInput.focus(); }
  });
  senderSearchInput.addEventListener("input", () => renderSenderOptions(senderSearchInput.value));
  senderSearchInput.addEventListener("keydown", (e) => { if (e.key === "Enter") renderSenderOptions(senderSearchInput.value); });

  $("btn-drawer-submit").addEventListener("click", async () => {
    const selected = selectedOrders();
    if (!selected.length || !st.selectedAddress || !st.selectedCarrierCode) return showToast("下单失败：请先选择发货地址和物流商", true);
    const body = await apiJson("/api/order/create_online_send_track_nos_and_deliver_goods?_bid=ffa_order&aid=4272", {
      appid: 1, source: "online_send", deliver_type: 5, address: st.selectedAddress, fetch_type: 0, logistics_company_code: st.selectedCarrierCode, shop_order_list: buildShopOrderList(selected),
    });
    const data = body?.data || {}, okList = Array.isArray(data.success_fetch_tracking_no_list) ? data.success_fetch_tracking_no_list : [];
    const failList = [
      ...(Array.isArray(data.fail_fetch_tracking_no_list) ? data.fail_fetch_tracking_no_list : Array.isArray(data.fail_fetch_list) ? data.fail_fetch_list : []),
      ...(Array.isArray(data.fail_deliver_list) ? data.fail_deliver_list : []),
    ];
    if (failList.length && okList.length) showToast("成功 " + okList.length + " 单，失败 " + failList.length + " 单", true);
    else if (failList.length || !body || Number(body.code || 0) !== 0) return showToast("下单失败：" + String(failList[0]?.fail_msg || body?.msg || "未知错误"), true);
    else showToast("寄件成功，已发货 " + okList.length + " 单", false);
    closeDrawer(); st.selectedOrderKeys.clear(); await loadTab("pending");
  });

  function openCancelModal(pkg) {
    st.cancelTarget = pkg;
    $("cancel-modal-desc").textContent = "确认取消运单 " + String(pkg.tracking_no || "") + "？请选择取消原因：";
    for (const cb of cancelModal.querySelectorAll(".cancel-reason-cb")) cb.checked = false;
    btnCancelConfirm.disabled = true; cancelModal.style.display = "block";
  }
  const closeCancelModal = () => { cancelModal.style.display = "none"; st.cancelTarget = null; };
  for (const cb of cancelModal.querySelectorAll(".cancel-reason-cb")) {
    cb.addEventListener("change", () => { btnCancelConfirm.disabled = ![...cancelModal.querySelectorAll(".cancel-reason-cb")].some((el) => el.checked); });
  }
  $("btn-cancel-dismiss").addEventListener("click", closeCancelModal);
  cancelModal.querySelector(".aurora-modal-close").addEventListener("click", closeCancelModal);
  btnCancelConfirm.addEventListener("click", async () => {
    const pkg = st.cancelTarget;
    if (!pkg) return;
    const reasons = [...cancelModal.querySelectorAll(".cancel-reason-cb:checked")].map((el) => el.value);
    const body = await apiJson("/api/order/cancel_online_send_track_nos?_bid=ffa_order&aid=4272", {
      appid: 1, tab: 1, cancel_list: [{ tracking_no: pkg.tracking_no, logistics_company_code: pkg.logistics_company_code }], cancel_reason_list: reasons.length ? reasons : ["不想寄/下错单了"],
    });
    const failList = Array.isArray(body?.data?.fail_list) ? body.data.fail_list : [];
    closeCancelModal();
    showToast(failList.length ? String(failList[0].fail_msg || "取消寄件失败") : "取消寄件成功", failList.length > 0);
    await loadTab("shipped");
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { aftersaleDropdown.style.display = "none"; closeDrawer(); closeCancelModal(); } });
  loadTab("pending");
})();`;
}

function renderAddressListBody(): string {
  return `
  <div id="twin-address-list" class="address-list-root">
    <header class="twin-header">
      <h1>地址库管理 · 抖店仿真孪生</h1>
      <div class="address-header-actions"><span id="addr-count-badge" class="status-pill">已加载 0 / 500</span><button type="button" id="btn-new-address" class="btn-primary">新建地址</button></div>
    </header>
    <section class="table-wrap"><table class="addresses-table"><thead><tr><th>联系人 / 编号</th><th>手机号</th><th>省市区</th><th>详细地址</th><th>标签</th></tr></thead><tbody id="addresses-tbody"><tr><td colspan="5" class="aurora-empty">加载中...</td></tr></tbody></table></section>
    <div id="addr-toast-root" class="toast-root"></div>
    <div id="address-create-modal" class="address-create-modal aurora-modal-content auxo-modal-content" role="dialog" aria-label="新建地址" style="display:none;">
      <div class="modal-header"><h3>新建地址</h3><button type="button" class="aurora-modal-close" aria-label="Close">×</button></div>
      <div class="modal-body address-modal-body">
        <div class="addr-form-group"><label for="addr-smart-fill">智能填写</label><textarea id="addr-smart-fill" rows="2" placeholder="粘贴地址信息，支持智能识别省市区、联系人、手机号"></textarea><div class="smart-fill-actions"><button type="button" id="btn-smart-fill" class="btn-accent">智能识别</button><span id="smart-fill-status" class="muted"></span></div></div>
        <div class="addr-form-group"><label for="addr-contact-name">联系人</label><input id="addr-contact-name" type="text" placeholder="请输入联系人" autocomplete="off" /></div>
        <div class="addr-form-group"><label for="addr-contact-phone">手机号</label><input id="addr-contact-phone" type="text" placeholder="请输入手机号" autocomplete="off" /></div>
        <div class="addr-form-group"><label>所在地区（省 / 市 / 区）</label><div class="addr-region-row"><input id="addr-province" type="text" placeholder="省" autocomplete="off" /><input id="addr-city" type="text" placeholder="市" autocomplete="off" /><input id="addr-district" type="text" placeholder="区/县" autocomplete="off" /></div></div>
        <div class="addr-form-group"><label for="addr-detail">详细地址</label><textarea id="addr-detail" rows="2" placeholder="请输入详细地址"></textarea></div>
        <div class="addr-form-group"><label for="addr-aftersale-remark">售后备注</label><input id="addr-aftersale-remark" type="text" placeholder="请输入售后备注（选填）" value="" autocomplete="off" /></div>
        <div class="addr-form-group"><label for="addr-sms-code">短信验证码</label><input id="addr-sms-code" type="text" placeholder="请输入短信验证码" value="" autocomplete="off" /></div>
      </div>
      <div class="modal-footer"><button type="button" id="btn-addr-cancel">取消</button><button type="button" id="btn-addr-save" class="btn-primary">确定</button></div>
    </div>
  </div>`;
}

function renderAddressListScript(): string {
  return `(function initAddressListUi() {
  const $ = (id) => document.getElementById(id);
  if (!$("twin-address-list")) return;
  const tbody = $("addresses-tbody"), modal = $("address-create-modal");
  const fieldIds = ["addr-smart-fill", "addr-contact-name", "addr-contact-phone", "addr-province", "addr-city", "addr-district", "addr-detail", "addr-aftersale-remark", "addr-sms-code"];
  const closeModal = () => { modal.style.display = "none"; };
  $("btn-new-address").addEventListener("click", () => { for (const id of fieldIds) $(id).value = ""; $("smart-fill-status").textContent = ""; modal.style.display = "block"; });
  modal.querySelector(".aurora-modal-close").addEventListener("click", closeModal);
  $("btn-addr-cancel").addEventListener("click", closeModal);
  $("btn-addr-save").addEventListener("click", closeModal);
  $("btn-smart-fill").addEventListener("click", () => {
    const raw = String($("addr-smart-fill").value || "").trim();
    if (!raw) return;
    const phone = raw.match(/1[3-9]\\d{9}/);
    if (phone && !$("addr-contact-phone").value) $("addr-contact-phone").value = phone[0];
    const reg = raw.match(/([\\u4e00-\\u9fa5]{2,8}(?:省|自治区|市))([\\u4e00-\\u9fa5]{2,8}(?:市|州|盟|区))?([\\u4e00-\\u9fa5]{2,8}(?:区|县|市|旗))?/);
    if (reg) { if (reg[1]) $("addr-province").value = reg[1]; if (reg[2]) $("addr-city").value = reg[2]; if (reg[3]) $("addr-district").value = reg[3]; }
    const tokens = raw.split(/\\s+/).filter(Boolean);
    if (tokens.length && !$("addr-contact-name").value) $("addr-contact-name").value = tokens[0];
    $("smart-fill-status").textContent = "已智能识别";
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });
  (async () => {
    try {
      const body = await (await window.fetch("/shopuser/tshopuser/getAfterSaleList?sort=1&page=1&pageSize=200&abnormal_address=0&_bid=ffa_order&aid=4272", { credentials: "include" })).json().catch(() => null);
      const list = Array.isArray(body?.data?.address_list) ? body.data.address_list : [];
      $("addr-count-badge").textContent = "已加载 " + Number(body?.data?.normal_address_count ?? body?.data?.total ?? list.length) + " / 500";
      if (!list.length) { tbody.innerHTML = '<tr><td colspan="5" class="aurora-empty">暂无地址</td></tr>'; return; }
      tbody.innerHTML = "";
      for (const a of list.slice(0, 50)) {
        const tags = [a.is_default === 1 && "默认退货", a.is_send_default === 1 && "默认发货"].filter(Boolean), tr = document.createElement("tr");
        tr.innerHTML = "<td>" + String(a.user_name || "") + "</td><td>" + String(a.mobile || "") + "</td><td>" + [a.province_name, a.city_name, a.town_name].filter(Boolean).join(" ") + "</td><td>" + String(a.detail_address || a.detail || "") + "</td><td>" + (tags.length ? '<span class="status-pill">' + tags.join(" / ") + "</span>" : '<span class="muted">普通</span>') + "</td>";
        tbody.appendChild(tr);
      }
    } catch { tbody.innerHTML = '<tr><td colspan="5" class="aurora-empty">地址加载失败</td></tr>'; }
  })();
})();`;
}

const TWIN_STYLES = `
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif;background:#f5f6f8;color:#1d2129;font-size:14px}
.online-post-root,.address-list-root,.generic-shell{max-width:1180px;margin:0 auto;padding:16px}
.address-header-actions,.aurora-tabs,.smart-fill-actions{display:flex;align-items:center;gap:10px}
.twin-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:14px}.twin-header h1{margin:0;font-size:18px;color:#293b63}
.aurora-tabs-tab{padding:8px 16px;border:1px solid #d0d5dd;background:#fff;border-radius:6px;cursor:pointer;font-size:14px}
.aurora-tabs-tab-active,.btn-primary{background:#293b63;color:#fff;border-color:#293b63}.btn-accent{background:#1677ff;color:#fff;border-color:#1677ff}.btn-danger{background:#d93025;color:#fff;border-color:#d93025}
.filter-bar{display:flex;flex-wrap:wrap;gap:12px;align-items:center;background:#fff;padding:12px;border-radius:8px;margin-bottom:12px;border:1px solid #e5e6eb}
.field{display:flex;align-items:center;gap:8px;position:relative}input[type="text"]{padding:7px 10px;border:1px solid #c9cdd4;border-radius:4px;min-width:240px}
.aurora-select{position:relative;min-width:180px;border:1px solid #c9cdd4;border-radius:4px;padding:7px 10px;background:#fff;cursor:pointer}
.aurora-select-dropdown{position:absolute;top:calc(100% + 4px);left:0;min-width:260px;max-height:280px;overflow-y:auto;background:#fff;border:1px solid #c9cdd4;border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,.12);z-index:200;padding:6px}
.aurora-select-item-option{padding:8px 10px;border-radius:4px;cursor:pointer}.aurora-select-item-option:hover{background:#eef2ff}
button{padding:7px 14px;border-radius:4px;border:1px solid #c9cdd4;background:#fff;cursor:pointer;font-size:14px}button:disabled{opacity:.45;cursor:not-allowed}
.table-wrap{background:#fff;border-radius:8px;border:1px solid #e5e6eb;overflow:hidden}table{width:100%;border-collapse:collapse}
th,td{padding:10px 12px;border-bottom:1px solid #f0f1f5;text-align:left;vertical-align:top}th{background:#fafafa;font-weight:600;color:#4e5969}
.order-id-main{font-weight:600;font-family:monospace}.order-id-sub,.track-no,.buyer-note,.muted{color:#6b7280;font-size:12px;margin-top:2px}
.status-pill{display:inline-block;padding:2px 8px;border-radius:999px;background:#eef2ff;color:#293b63;font-size:12px}.aurora-empty{text-align:center;color:#86909c;padding:28px}
.toast-root{position:fixed;top:16px;right:16px;z-index:9500}.aurora-message-success,.aurora-message-error{padding:10px 16px;border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.08)}
.aurora-message-success{background:#e8ffea;color:#007d34;border:1px solid #7be188}.aurora-message-error{background:#ffece8;color:#cb2634;border:1px solid #fdcdc5}
.aurora-drawer-section{position:fixed;top:0;right:0;width:560px;max-width:96vw;height:100vh;background:#fff;box-shadow:-8px 0 28px rgba(0,0,0,.18);z-index:3000;flex-direction:column}
.drawer-header,.drawer-footer,.modal-header,.modal-footer{padding:14px 18px;border-bottom:1px solid #e5e6eb;display:flex;justify-content:space-between;align-items:center}
.drawer-footer,.modal-footer{border-bottom:none;border-top:1px solid #e5e6eb}.drawer-body{flex:1;overflow-y:auto;padding:16px 18px}
.drawer-block{margin-bottom:16px}.block-label{font-weight:600;margin-bottom:8px;color:#293b63}.sender-aurora-select{width:100%}.aurora-select-selector{display:flex;align-items:center;gap:6px}
.aurora-select-input,.aurora-select-search-input{width:1px;height:1px;opacity:.01;min-width:0;padding:0;border:0;position:absolute;pointer-events:none}
.download_guidePopover__3-m6Z{position:fixed;right:16px;bottom:16px;z-index:150;background:#fffbe6;border:1px solid #ffe58f;color:#614700;padding:8px 12px;border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.08);display:flex;align-items:center;gap:8px;font-size:12px}
.popover-dismiss-btn{border:none;background:transparent;padding:0 4px;cursor:pointer;font-size:14px;color:#8c6d1f}
.aurora-spin{display:flex;align-items:center;justify-content:center;gap:8px;padding:8px 12px;background:rgba(255,255,255,.88);color:#293b63;font-size:13px;border-bottom:1px solid #f0f1f5}
.aurora-spin-dot{width:12px;height:12px;border-radius:50%;border:2px solid #293b63;border-top-color:transparent;display:inline-block}
.aurora-spin-spinning .aurora-spin-dot{animation:twin-spin .8s linear infinite}@keyframes twin-spin{to{transform:rotate(360deg)}}
.carrier-cards-list{display:flex;flex-wrap:wrap;gap:10px}.expressCard__item{padding:10px 14px;border:1px solid #c9cdd4;border-radius:6px;cursor:pointer;background:#fff;min-width:140px}
.expressCardActive{border-color:#293b63;background:#eef2ff;font-weight:600}.quote-summary{font-weight:600;color:#d96b43;font-size:15px}
.online-post-cancel-modal,.address-create-modal{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:#fff;border-radius:8px;box-shadow:0 12px 36px rgba(0,0,0,.22);z-index:4000;border:1px solid #e5e6eb}
.online-post-cancel-modal{width:420px;max-width:92vw}.address-create-modal{width:520px;max-width:94vw;max-height:90vh;overflow-y:auto}
.address-modal-body,.addr-form-group,.cancelReasonList{display:flex;flex-direction:column}.address-modal-body{gap:12px}.addr-form-group{gap:6px}
.addr-form-group label{font-weight:600;color:#293b63;font-size:13px}.addr-form-group input[type="text"],.addr-form-group textarea{width:100%;min-width:0;padding:8px 10px;border:1px solid #c9cdd4;border-radius:4px;font-size:14px;font-family:inherit}
.addr-region-row{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.modal-body{padding:16px 18px}.cancelReasonList{gap:10px;margin-top:10px}.cancelReasonList label{display:flex;align-items:center;gap:8px;cursor:pointer}`;

export function renderDigitalTwinPage(params: DigitalTwinPageParams): string {
  const pathname = params.pathname || "/ffa/morder/order/list";
  const csrfToken = params.csrfToken || "twin_csrf_initial";
  const shopId = params.shopId || "D1", shopName = params.shopName || "小花园里(仿真孪生)";
  const isOnlinePost = pathname.includes("/logistics/online-post"), isAddressList = pathname.includes("/address-list");
  const isGoodsCreate = pathname.includes("/ffa/g/create"), isGoodsList = pathname.includes("/ffa/g/list");
  const initialUserInfo = { data: { token: csrfToken, shop_id: shopId, shop_name: shopName } };

  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<title>抖店商家后台 · ${escapeHtml(pathname)}</title><style>${TWIN_STYLES}</style></head><body><script>
(function bootstrapDoudianTwinRuntime() {
  window.__INITIAL_USER_INFO__ = ${safeInlineJson(initialUserInfo)};
  window.__vc_is_render__ = false;
  window.__twinFetchViolations = [];
  window.__twinSecsdkCsrf = "";
  try { if (!localStorage.getItem("__tea_cache_tokens_1215")) localStorage.setItem("__tea_cache_tokens_1215", JSON.stringify({ web_id: "twin_ttwid_7419001" })); } catch {}

  const nativeFetch = window.fetch.bind(window), pendingCaptchaWaiters = [];
  function renderCaptchaOverlay() {
    let el = document.getElementById("captcha_container");
    if (!el) {
      el = document.createElement("div"); el.id = "captcha_container";
      el.style.cssText = "position:fixed;inset:0;width:360px;height:280px;display:block;z-index:99999;background:#fff;border:2px solid #d96b43;padding:20px;box-shadow:0 8px 32px rgba(0,0,0,0.3);";
      el.textContent = "请完成滑块验证";
      (document.body || document.documentElement).appendChild(el);
    } else el.style.display = "block";
  }
  function clearCaptchaOverlay() { window.__vc_is_render__ = false; const el = document.getElementById("captcha_container"); if (el?.parentNode) el.parentNode.removeChild(el); }
  function notifyCaptchaSolved() { clearCaptchaOverlay(); while (pendingCaptchaWaiters.length) { try { pendingCaptchaWaiters.shift()(); } catch {} } }
  function waitForCaptchaSolved(signal) {
    return new Promise((resolve, reject) => {
      let done = false, pollId = null;
      const finish = (err) => { if (done) return; done = true; if (pollId !== null) { window.clearInterval(pollId); pollId = null; } err ? reject(err) : resolve(); };
      pendingCaptchaWaiters.push(() => finish());
      if (signal) { if (signal.aborted) return finish(new DOMException("Aborted", "AbortError")); signal.addEventListener("abort", () => finish(new DOMException("Aborted", "AbortError")), { once: true }); }
      pollId = window.setInterval(async () => {
        if (done) return;
        try { const st = await (await nativeFetch("/__chaos/captcha/status", { credentials: "include" })).json().catch(() => null); if (st?.solved === true) notifyCaptchaSolved(); } catch {}
      }, 250);
    });
  }
  const isChaosUrl = (s) => { try { return new URL(s, location.origin).pathname.startsWith("/__chaos/"); } catch { return false; } };
  const appendQueryParam = (urlStr, key, val) => {
    try {
      const u = new URL(urlStr, location.origin);
      if (u.origin !== location.origin || u.pathname.startsWith("/__chaos/")) return urlStr;
      if (!u.searchParams.has(key)) u.searchParams.set(key, val);
      return /^https?:\\/\\//.test(urlStr) ? u.toString() : u.pathname + u.search + u.hash;
    } catch { return urlStr; }
  };
  const mergeHeader = (init, name, val) => {
    const next = Object.assign({}, init || {}), h = new Headers(next.headers || undefined);
    if (!h.has(name)) h.set(name, val);
    next.headers = h; return next;
  };
  async function layer5TTGCaptchaTrap(urlStr, init) {
    const resp = await nativeFetch(urlStr, init);
    if (isChaosUrl(urlStr)) return resp;
    try { const refreshed = resp.headers.get("x-ware-csrf-token") || resp.headers.get("x-secsdk-csrf-token"); if (refreshed && urlStr.includes("/common/index/index")) window.__twinSecsdkCsrf = refreshed; } catch {}
    if (!(resp.headers.get("bdturing-verify") || resp.headers.get("x-vc-bdturing-parameters"))) return resp;
    window.__vc_is_render__ = true; renderCaptchaOverlay(); await waitForCaptchaSolved(init?.signal); clearCaptchaOverlay();
    return nativeFetch(urlStr, init);
  }
  async function layer4SecsdkCsrf(urlStr, init) {
    if (String(init?.method || "GET").toUpperCase() === "POST" && !isChaosUrl(urlStr)) {
      if (!window.__twinSecsdkCsrf) {
        try { const h = (await nativeFetch("/getSecsdkCsrfToken", { method: "HEAD", credentials: "include" })).headers; window.__twinSecsdkCsrf = h.get("x-ware-csrf-token") || h.get("x-secsdk-csrf-token") || window.__INITIAL_USER_INFO__?.data?.token || "twin_csrf_hdr"; }
        catch { window.__twinSecsdkCsrf = "twin_csrf_hdr"; }
      }
      return layer5TTGCaptchaTrap(urlStr, mergeHeader(init, "x-secsdk-csrf-token", window.__twinSecsdkCsrf));
    }
    return layer5TTGCaptchaTrap(urlStr, init);
  }
  const layer3BdmsMsToken = (u, init) => String(init?.method || "GET").toUpperCase() !== "GET" ? layer4SecsdkCsrf(u, init) : layer4SecsdkCsrf(appendQueryParam(u, "msToken", "ms_" + (window.__INITIAL_USER_INFO__?.data?.token || "twin_ms_token")), init);
  const layer2VerifyFp = (u, init) => String(init?.method || "GET").toUpperCase() !== "GET" ? layer3BdmsMsToken(u, init) : layer3BdmsMsToken(appendQueryParam(u, "verifyFp", "verify_twin_fp"), init);

  window.fetch = function doudianFiveLayerFetch(input, init) {
    if (typeof input !== "string") {
      window.__twinFetchViolations.push({ ts: Date.now(), kind: "non_string_fetch_input", ctor: input?.constructor ? input.constructor.name : typeof input });
      return Promise.reject(new TypeError("Doudian 5-layer fetch guard: input must be a string URL (never a Request instance)"));
    }
    return layer2VerifyFp(input, init);
  };

  const encoder = new TextEncoder();
  let frontierSeqId = 0;
  function createFrontierSocket() {
    const ws = new WebSocket((location.protocol === "https:" ? "wss:" : "ws:") + "//" + location.host + "/ws/frontier");
    const listeners = new Map();
    let manualClose = false, reconnectScheduled = false;
    const emit = (type, ev) => { for (const fn of [...(listeners.get(type) || [])]) { try { fn(ev); } catch {} } };
    const fws = {
      get readyState() { return ws.readyState; }, get wsReadyState() { return ws.readyState; },
      addEventListener(type, fn) { if (typeof fn === "function") { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); } },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      close() { manualClose = true; try { ws.close(); } catch {} },
    };
    ws.addEventListener("close", () => {
      emit("close", { type: "close" });
      if (!manualClose && !reconnectScheduled) { reconnectScheduled = true; window.setTimeout(() => { if (window.frontierInstance?.fws === fws) window.frontierInstance.fws = createFrontierSocket(); }, 120); }
    });
    ws.addEventListener("message", (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : "";
      if (!raw) return;
      if (raw === "hi") {
        frontierSeqId++;
        emit("message", { message: { payload: encoder.encode("hi"), payloadType: "text/plain;charset=utf-8", textPayload: "hi", service: 1, method: 0, headers: [{ key: "frame_type", value: "heartbeat" }], SeqID: frontierSeqId }, data: "hi" });
        return;
      }
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch {}
      if (parsed?.__twinCmd === "reconnect_swap") { manualClose = true; try { ws.close(); } catch {} window.frontierInstance.fws = createFrontierSocket(); return; }
      if (parsed?.__twinCmd === "captcha_solved") { notifyCaptchaSolved(); return; }
      frontierSeqId++;
      const isTodo = Boolean(parsed && typeof parsed === "object" && Array.isArray(parsed["230001"]));
      emit("message", { message: { payload: encoder.encode(raw), payloadType: "text/plain;charset=utf-8", textPayload: raw, service: isTodo ? 20046 : 10001, method: 1, headers: [{ key: "biz_type", value: isTodo ? "230001" : "fxg_frontier" }, { key: "content_type", value: "application/json;charset=utf-8" }], SeqID: frontierSeqId }, data: raw });
    });
    return fws;
  }
  window.frontierInstance = { fws: createFrontierSocket() };
})();
</script>
${isOnlinePost ? renderOnlinePostBody() : isAddressList ? renderAddressListBody() : isGoodsCreate ? `<div id="twin-goods-create" class="generic-shell"><h1>建品母版 · 抖店仿真孪生</h1><label>标题<input id="pg-title-input" type="text" value="" /></label><div class="ship-mode-group"><label class="auxo-radio-wrapper"><input type="radio" name="ship_mode" value="spot" />现货</label><label class="auxo-radio-wrapper"><input type="radio" name="ship_mode" value="presale" checked />全款预售</label><input type="text" placeholder="请输入" value="14" /></div><input type="text" placeholder="请输入库存" value="4" /><input type="text" placeholder="请输入erp编码" value="" /><input class="ecom-g-input-number-input" placeholder="请输入" value="58" /><button type="button">填写检查</button><button type="button">保存草稿</button><button type="button">发布商品</button></div>` : isGoodsList ? `<div id="twin-goods-list" class="generic-shell"><h1>商品列表 · 抖店仿真孪生</h1><input type="text" placeholder="请输入商家编码/商品名称/商品ID" /><button type="button">补充库存</button><div class="auxo-drawer-content" style="display:none;"><table><tbody><tr><td><input class="optimus_fems-input-number-input" type="number" value="0" /></td></tr></tbody></table><button type="button">保 存</button><button type="button">取 消</button></div></div>` : `<div class="generic-shell"><h1>抖店仿真孪生壳页</h1><p>当前路由：<code>${escapeHtml(pathname)}</code></p><p>店铺：${escapeHtml(shopName)} (${escapeHtml(shopId)})</p></div>`}
${isOnlinePost ? `<script>${renderOnlinePostScript()}</script>` : isAddressList ? `<script>${renderAddressListScript()}</script>` : ""}
</body></html>`;
}
