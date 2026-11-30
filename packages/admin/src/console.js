import { decodeCsvBytes, mapDouyinOrderRows, mapDouyinRefundRows, parseCsvText } from "./douyinCsvParse.js";

const endpointInput = document.getElementById("endpointInput");
const jwtInput = document.getElementById("jwtInput");
const modeBadge = document.getElementById("modeBadge");

function updateModeBadge() {
  const url = endpointInput.value.trim();
  const live = Boolean(url);
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(url);
  modeBadge.textContent = !live ? "本地交互沙盒模式" : isLocal ? "已连本机联调服务" : "已连 CloudBase 生产接口";
  modeBadge.className = `badge ${live ? "badge-live" : "badge-demo"}`;
  if (live && jwtInput.value.trim()) {
    refreshOverview().catch(() => {});
  }
}
endpointInput.addEventListener("input", updateModeBadge);
jwtInput.addEventListener("input", updateModeBadge);
jwtInput.addEventListener("change", updateModeBadge);

// Tab navigation across all 6 operational workspaces
document.getElementById("workspaceNav").addEventListener("click", (e) => {
  const btn = e.target.closest(".nav-tab");
  if (!btn) return;
  document.querySelectorAll(".nav-tab").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
  btn.classList.add("active");
  document.getElementById(btn.dataset.panel)?.classList.add("active");
  if (
    (btn.dataset.panel === "ws-ship" || btn.dataset.panel === "ws-funnel") &&
    endpointInput.value.trim() &&
    jwtInput.value.trim()
  ) {
    refreshOverview().catch(() => {});
  }
});

/**
 * Calls live CloudBase HTTP endpoint if configured, otherwise executes deterministic sandbox simulation
 * matching `@wxtz/cloud` `dispatchCloudAction` contracts 1:1.
 */
async function callAdmin(action, payload = {}) {
  const url = endpointInput.value.trim();
  if (url) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action,
        adminToken: jwtInput.value.trim(),
        payload,
      }),
    });
    const json = await res.json();
    if (!json.ok) throw new Error(`[${json.code}] ${json.message}`);
    return json.data;
  }

  // Deterministic local sandbox preview
  switch (action) {
    case "admin.liveSafeStockPlan": {
      const wSasa = Number(payload.shareWeights?.["TZ-SASA-01"] ?? 70);
      const wPapa = Number(payload.shareWeights?.["TZ-PAPA-01"] ?? 30);
      const totalW = Math.max(1, wSasa + wPapa);
      const days = Number(payload.horizonDays ?? 5);
      const poolUnits = days * 16; // 18 active JZH live weavers
      const sasaCraft = Math.floor(((poolUnits * wSasa) / totalW) * 0.85);
      const papaCraft = Math.floor(((poolUnits * wPapa) / totalW) * 0.85);
      return {
        "TZ-SASA-01": { readyStock: 4, craftCapacity: sasaCraft, totalSafeQty: 4 + sasaCraft },
        "TZ-PAPA-01": { readyStock: 2, craftCapacity: papaCraft, totalSafeQty: 2 + papaCraft },
      };
    }
    case "admin.previewDouyinCsv": {
      const hasRefunds = payload.refundRows !== undefined;
      const valid = hasRefunds || Boolean(payload.confirmZeroRefundsToday);
      return {
        valid,
        blockingErrors: valid ? [] : ["尚未上传今日售后退款表（若今日确实 0 退款，请勾选“确认今日 0 退款”后再导入）"],
        newOrderCount: Array.isArray(payload.orderRows) ? payload.orderRows.length : 0,
        mergedIntoExistingPkgCount: 0,
      };
    }
    case "admin.commitDouyinCsv": {
      if (payload.refundRows === undefined && !payload.confirmZeroRefundsToday) {
        throw new Error("[VALIDATION_ERROR] 请同时上传抖店退单CSV，或勾选【确认今日0退单】后再执行导单！");
      }
      const count = Array.isArray(payload.orderRows) ? payload.orderRows.length : 0;
      return {
        createdPackages: count,
        mergedOrders: 0,
        cancelledPreMake: payload.refundRows?.length ?? 0,
      };
    }
    case "admin.exportSupplierYarnCsv":
      return {
        exportBatchId: `yexp_${payload.weekKey}`,
        exportedClaimCount: 12,
        csvContent: [
          "claimId,weaverNo,recipient,phone,address,supplierSkuCode,qty",
          "claim_usr_01_2026-W48,WV-JZH-001,苏杭巧手,13800001111,浙江省嘉兴市南湖区***,JZH-4P-001,4",
          "claim_usr_02_2026-W48,WV-JZH-002,姑苏织造,13900002222,江苏省苏州市吴中区***,JZH-ACC-STD,2",
        ].join("\n"),
      };
    case "admin.exportBankPayoutCsv":
      return {
        batchId: "settle_20261124",
        payeeCount: 14,
        totalAmountFen: 486200,
        csvContent: [
          "batchId,weaverNo,bankAccountName,bankName,cardNo,netPayableYuan,memo",
          "settle_20261124,WV-JZH-001,林**,招商银行杭州分行,6214********8821,392.00,无限天真14天净工价结算",
        ].join("\n"),
      };
    case "admin.confirmBankPayoutPaid":
      return { paidPayees: 14, settledPackages: 168 };
    case "admin.funnelApproveContract":
      return {
        _id: payload.userId,
        weaverNo: payload.weaverNo,
        contractVersion: payload.contractVersion || "v2026.11",
        funnelStage: "approved",
        pool: "mp",
      };
    default:
      return { ok: true };
  }
}

function downloadTextFile(filename, content) {
  const blob = new Blob(["\uFEFF" + content], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
}

// ① Safe Stock Calculator
document.getElementById("btnCalcStock").addEventListener("click", async () => {
  const box = document.getElementById("stockResult");
  try {
    const horizonDays = Number(document.getElementById("horizonDays").value || 5);
    const wSasa = Number(document.getElementById("weightSasa").value || 70);
    const wPapa = Number(document.getElementById("weightPapa").value || 30);
    const plan = await callAdmin("admin.liveSafeStockPlan", {
      horizonDays,
      shareWeights: { "TZ-SASA-01": wSasa, "TZ-PAPA-01": wPapa },
    });
    box.innerHTML = Object.entries(plan)
      .map(
        ([sku, v]) =>
          `<div><strong>${sku}</strong>：建议挂车安全上限 <strong>${v.totalSafeQty} 件</strong>（余货直发 ${v.readyStock} + 排产净产能 ${v.craftCapacity}）</div>`,
      )
      .join("");
  } catch (err) {
    box.textContent = err.message;
  }
});

// ② Douyin Dual-CSV Guard
async function runCsvFlow(action) {
  const box = document.getElementById("csvResult");
  try {
    const orderRows = JSON.parse(document.getElementById("orderCsvJson").value || "[]");
    const rawRefund = document.getElementById("refundCsvJson").value.trim();
    const refundRows = rawRefund ? JSON.parse(rawRefund) : undefined;
    const confirmZeroRefundsToday = document.getElementById("chkZeroRefund").checked;
    const res = await callAdmin(action, { orderRows, refundRows, confirmZeroRefundsToday });
    if (action === "admin.previewDouyinCsv") {
      box.textContent = res.valid
        ? `🔍 Dry-Run 预检通过：新增订单 ${res.newOrderCount} 笔，合并入现有包裹 ${res.mergedIntoExistingPkgCount} 笔。`
        : `⛔ Dry-Run 预检拦截：${res.blockingErrors.join("；")}`;
    } else {
      box.textContent = `✅ 正式导入成功：新建包裹 ${res.createdPackages} 单，同买家合并 ${res.mergedOrders} 单，自动秒拦未开工退单 ${res.cancelledPreMake} 单。`;
    }
  } catch (err) {
    box.textContent = `⛔ 强校验拦截：${err.message}`;
  }
}
document.getElementById("btnPreviewCsv").addEventListener("click", () => runCsvFlow("admin.previewDouyinCsv"));
document.getElementById("btnCommitCsv").addEventListener("click", () => runCsvFlow("admin.commitDouyinCsv"));

async function loadCsvFile(inputId, targetId, mapper, label) {
  const input = document.getElementById(inputId);
  const hint = document.getElementById("csvFileHint");
  const file = input?.files?.[0];
  if (!file) return;
  const table = parseCsvText(decodeCsvBytes(new Uint8Array(await file.arrayBuffer())));
  const { rows, errors } = mapper(table);
  if (errors.length) {
    hint.textContent = `⛔ ${label}解析失败：${errors.slice(0, 5).join("；")}`;
    return;
  }
  document.getElementById(targetId).value = JSON.stringify(rows, null, 2);
  hint.textContent = `✅ ${label}已解析 ${rows.length} 行（${file.name}），请先预检再导入。`;
}
document
  .getElementById("orderCsvFile")
  ?.addEventListener("change", () => loadCsvFile("orderCsvFile", "orderCsvJson", mapDouyinOrderRows, "订单表"));
document
  .getElementById("refundCsvFile")
  ?.addEventListener("change", () => loadCsvFile("refundCsvFile", "refundCsvJson", mapDouyinRefundRows, "售后表"));

// ③ Seed Grouped Ready-to-Ship & Arbitrate Demos (and live refresh when connected)
function renderFunnelQueueAction(f) {
  if (f.stage === "apply_entry") {
    return `<button class="btn-primary" data-fq-action="passPortfolio" data-uid="${f.userId}">通过作品集</button>`;
  }
  if (f.stage === "trial_make") {
    return `<button class="btn-primary" data-fq-action="passTrial" data-uid="${f.userId}">通过试钩照</button>`;
  }
  if (f.stage === "sample_inspect") {
    return `<button class="btn-primary" data-fq-action="passSample" data-uid="${f.userId}">实物终验通过</button>`;
  }
  if (f.stage === "wait_capacity") {
    return `<button class="btn-primary" data-fq-action="releaseCapacity" data-uid="${f.userId}">开闸放行签约</button>`;
  }
  return `<span class="badge badge-live">待签约 (${f.userId})</span>`;
}

async function refreshOverview() {
  const data = await callAdmin("admin.overview");
  if (!data || !Array.isArray(data.readyPackages)) return;
  document.getElementById("readyShipGroups").innerHTML =
    data.readyPackages.length === 0
      ? `<div class="list-item"><span class="muted">当前暂无待打单包裹</span></div>`
      : data.readyPackages
          .map(
            (p) =>
              `<div class="list-item"><div><strong>包裹 ${p._id}</strong><div class="muted" style="margin:2px 0 0">织女 ${p.assignedWeaverId || "-"}</div></div><span class="badge badge-live">待打单</span></div>`,
          )
          .join("");
  document.getElementById("manualHoldList").innerHTML =
    (data.manualHoldPackages || [])
      .map(
        (p) =>
          `<div class="list-item" data-hold-pkg="${p._id}"><div><strong>包裹 ${p._id}</strong> · 人工挂起</div><div class="btn-group"><input data-hold-target="${p._id}" placeholder="目标织女ID(可空)" style="width:140px" /><button class="btn-primary" data-reassign-pkg="${p._id}">改派</button></div></div>`,
      )
      .join("") || `<div class="list-item"><span class="muted">当前暂无人工挂起包裹</span></div>`;

  const starterBox = document.getElementById("starterKitList");
  if (starterBox) {
    starterBox.innerHTML =
      (data.pendingStarterKits || [])
        .map(
          (f) =>
            `<div class="list-item" data-kit-uid="${f.userId}"><div><strong>${f.userId}</strong><div class="muted" style="margin:2px 0 0">已签约 · 待寄发开工套装</div></div><div class="btn-group"><input data-kit-track="${f.userId}" placeholder="填写寄出单号" style="width:150px" /><button class="btn-primary" data-ship-kit="${f.userId}">标记已寄出</button></div></div>`,
        )
        .join("") || `<div class="list-item"><span class="muted">当前暂无待发开工套装</span></div>`;
  }

  document.getElementById("arbitrateList").innerHTML =
    (data.escalatedReviews || [])
      .map(
        (r) =>
          `<div class="list-item" data-review-id="${r._id}"><div><strong>${r._id}</strong> · 超时升级待仲裁</div><div class="btn-group"><button class="btn-primary" data-approve="true" data-rev="${r._id}">10秒通过</button><button class="btn-ghost" data-approve="false" data-rev="${r._id}">打回返修</button></div></div>`,
      )
      .join("") || `<div class="list-item"><span class="muted">当前暂无超时待仲裁审照单</span></div>`;

  const fqBox = document.getElementById("funnelQueueList");
  if (fqBox) {
    fqBox.innerHTML =
      (data.funnelCandidates || [])
        .map(
          (f) =>
            `<div class="list-item"><div><strong>${f.userId}</strong><div class="muted" style="margin:2px 0 0">阶段 ${f.stage} · 池位 ${f.silentPool || "priority"}</div></div><div class="btn-group">${renderFunnelQueueAction(f)}</div></div>`,
        )
        .join("") || `<div class="list-item"><span class="muted">当前暂无待审漏斗候选人</span></div>`;
  }

  const afterSaleBox = document.getElementById("afterSaleList");
  if (afterSaleBox) {
    const rows = [];
    for (const r of data.pendingRefunds || []) {
      rows.push(
        `<div class="list-item"><div><strong>待审退款 ${r._id}</strong><div class="muted" style="margin:2px 0 0">类型 ${r.trigger} · ¥${(r.amountFen / 100).toFixed(2)}</div></div><div class="btn-group"><button class="btn-primary" data-ref-approve="true" data-ref-id="${r._id}">同意退款</button><button class="btn-ghost" data-ref-approve="false" data-ref-id="${r._id}">驳回</button></div></div>`,
      );
    }
    for (const r of data.returnStationItems || []) {
      const balYuan = ((r.returnBalanceFen || 0) / 100).toFixed(2);
      rows.push(
        `<div class="list-item"><div><strong>退货站点在库 ${r._id}</strong><div class="muted" style="margin:2px 0 0">包 ${r.packageId} · 待重售尾款 ¥${balYuan}</div></div><div class="btn-group"><input data-resale-ord="${r._id}" placeholder="重售新订单号" style="width:130px" /><button class="btn-primary" data-resale-id="${r._id}">重售补尾款</button></div></div>`,
      );
    }
    for (const r of data.pendingCourierClaims || []) {
      rows.push(
        `<div class="list-item"><div><strong>待理赔丢件 ${r._id}</strong><div class="muted" style="margin:2px 0 0">包 ${r.packageId} · 已先结织女</div></div><div class="btn-group"><input data-claim-fen="${r._id}" type="number" placeholder="赔付(分)" style="width:95px" /><button class="btn-primary" data-claim-id="${r._id}">登记理赔到账</button></div></div>`,
      );
    }
    afterSaleBox.innerHTML =
      rows.join("") || `<div class="list-item"><span class="muted">当前暂无待处理退款、退货在库件或丢件理赔</span></div>`;
  }
}

document.getElementById("readyShipGroups").innerHTML = [
  { alias: "织女001-嘉兴南湖", count: 5, bagCodes: "BAG-8801..8805" },
  { alias: "织女006-苏州吴中", count: 3, bagCodes: "BAG-9102..9104" },
]
  .map(
    (g) =>
      `<div class="list-item"><div><strong>退货地址别名：${g.alias}</strong><div class="muted" style="margin:2px 0 0">待打单 ${g.count} 包（袋码 ${g.bagCodes}）</div></div><span class="badge badge-live">中通吉批量打单就绪</span></div>`,
  )
  .join("");

document.getElementById("manualHoldList").innerHTML = `<div class="list-item"><div><strong>包裹 pkg_hold_demo_01</strong> · 连续 3 次邀约未接</div><span class="badge badge-demo">待人工指派</span></div>`;

document.getElementById("manualHoldList").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-reassign-pkg]");
  if (!btn) return;
  const packageId = btn.dataset.reassignPkg;
  const targetInput = document.querySelector(`input[data-hold-target="${packageId}"]`);
  const targetWeaverId = targetInput?.value?.trim() || undefined;
  const box = document.getElementById("manualHoldResult");
  try {
    const res = await callAdmin("admin.reassignManualHold", { packageId, targetWeaverId });
    const pkgObj = res.package || res;
    if (box) box.textContent = `✅ 已重派包裹 ${pkgObj._id || packageId} -> 状态 ${pkgObj.status || "waiting_dispatch"}`;
    await refreshOverview();
  } catch (err) {
    if (box) box.textContent = `⛔ 改派失败：${err.message}`;
  }
});

document.getElementById("starterKitList")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-ship-kit]");
  if (!btn) return;
  const userId = btn.dataset.shipKit;
  const trackInput = document.querySelector(`input[data-kit-track="${userId}"]`);
  const trackingNo = trackInput?.value?.trim() || "";
  const box = document.getElementById("starterKitResult");
  try {
    const res = await callAdmin("admin.shipStarterKit", { userId, trackingNo });
    if (box) box.textContent = `✅ 已寄发开工套装给 ${res.userId}（单号 ${res.starterKitTrackingNo}）`;
    await refreshOverview();
  } catch (err) {
    if (box) box.textContent = `⛔ 寄发失败：${err.message}`;
  }
});

document.getElementById("btnImportDouyinLogistics")?.addEventListener("click", async () => {
  const box = document.getElementById("douyinLogisticsResult");
  try {
    const rows = JSON.parse(document.getElementById("douyinLogisticsJson").value || "[]");
    const res = await callAdmin("admin.importDouyinLogistics", { rows });
    if (box) {
      box.textContent = `✅ 回导完成：已发货 ${res.shippedCount} 单，已签收 ${res.signedCount} 单，跳过 ${res.skippedCount} 单。`;
    }
    await refreshOverview();
  } catch (err) {
    if (box) box.textContent = `⛔ 回导失败：${err.message}`;
  }
});

document.getElementById("funnelQueueList")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-fq-action]");
  if (!btn) return;
  const act = btn.dataset.fqAction;
  const userId = btn.dataset.uid;
  const box = document.getElementById("funnelQueueResult");
  try {
    let res;
    if (act === "passPortfolio") res = await callAdmin("admin.funnelPassPortfolio", { userId });
    else if (act === "passTrial") res = await callAdmin("admin.funnelPassTrialPhotos", { userId });
    else if (act === "passSample") {
      res = await callAdmin("admin.funnelSampleInspect", {
        userId,
        trackingNo: `SAMPLE_${Date.now()}`,
        passed: true,
        shippingModeConfirmed: "auto_pickup",
      });
    } else if (act === "releaseCapacity") {
      res = await callAdmin("admin.funnelReleaseWaitCapacity", { userId });
    }
    if (box) box.textContent = `✅ 候选人 ${userId} 已推进至阶段 ${res?.stage || "done"}`;
    await refreshOverview();
  } catch (err) {
    if (box) box.textContent = `⛔ 操作失败：${err.message}`;
  }
});

document.getElementById("btnRecordDouyinReturn")?.addEventListener("click", async () => {
  const box = document.getElementById("afterSaleResult");
  try {
    const packageId = document.getElementById("retPkgId").value.trim();
    const advanceRatioBp = Number(document.getElementById("retAdvanceBp").value || 5000);
    const res = await callAdmin("admin.recordDouyinReturnAtStation", { packageId, advanceRatioBp });
    if (box) {
      box.textContent = `✅ 已入退货站点 (${res.refund._id})：先付织女 ¥${(res.advanceFen / 100).toFixed(2)}，待重售尾款 ¥${(res.remainingBalanceFen / 100).toFixed(2)}。`;
    }
    await refreshOverview();
  } catch (err) {
    if (box) box.textContent = `⛔ 登记失败：${err.message}`;
  }
});

document.getElementById("afterSaleList")?.addEventListener("click", async (e) => {
  const box = document.getElementById("afterSaleResult");
  const refBtn = e.target.closest("button[data-ref-approve]");
  if (refBtn) {
    try {
      const res = await callAdmin("admin.resolveRefund", {
        refundId: refBtn.dataset.refId,
        approve: refBtn.dataset.refApprove === "true",
      });
      if (box) box.textContent = `✅ 退款单 ${res._id} 已处理 -> ${res.status}`;
      await refreshOverview();
    } catch (err) {
      if (box) box.textContent = `⛔ 处理失败：${err.message}`;
    }
    return;
  }

  const resaleBtn = e.target.closest("button[data-resale-id]");
  if (resaleBtn) {
    const refundId = resaleBtn.dataset.resaleId;
    const ordInput = document.querySelector(`input[data-resale-ord="${refundId}"]`);
    try {
      const res = await callAdmin("admin.completeReturnStationResale", {
        refundId,
        resaleOrderId: ordInput?.value?.trim() || "",
      });
      if (box) box.textContent = `✅ 退货件已重售，补付织女尾款 ¥${(res.paidBalanceFen / 100).toFixed(2)}。`;
      await refreshOverview();
    } catch (err) {
      if (box) box.textContent = `⛔ 补付失败：${err.message}`;
    }
    return;
  }

  const claimBtn = e.target.closest("button[data-claim-id]");
  if (claimBtn) {
    const refundId = claimBtn.dataset.claimId;
    const fenInput = document.querySelector(`input[data-claim-fen="${refundId}"]`);
    try {
      const res = await callAdmin("admin.recordCourierClaimRecovery", {
        refundId,
        claimedFen: Number(fenInput?.value || 0),
        claimRefNo: `CLAIM_${Date.now()}`,
      });
      if (box) box.textContent = `✅ 快递理赔已到账 ¥${((res.courierClaimedFen || 0) / 100).toFixed(2)}，已冲减平台垫付。`;
      await refreshOverview();
    } catch (err) {
      if (box) box.textContent = `⛔ 理赔登记失败：${err.message}`;
    }
  }
});

document.getElementById("arbitrateList").innerHTML = `<div class="list-item" id="arbRow1"><div><strong>rev_pkg_092_1 (TZ-SASA-01)</strong> · 满2h仅1票(5分)自动升级</div><div class="btn-group"><button class="btn-primary" data-approve="true">10秒通过</button><button class="btn-ghost" data-approve="false">打回返修</button></div></div>`;

document.getElementById("arbitrateList").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-approve]");
  if (!btn) return;
  const approve = btn.dataset.approve === "true";
  const reviewId = btn.dataset.rev || "rev_pkg_092_1";
  const row = btn.closest(".list-item") || document.getElementById("arbRow1");
  try {
    await callAdmin("admin.arbitratePhotoReview", { reviewId, approve });
    if (row) {
      row.innerHTML = `<span>✅ 已完成 10 秒仲裁 (${reviewId})：${approve ? "通过并解锁扫码装袋" : "已退回返修"}</span>`;
    }
  } catch (err) {
    if (row) {
      row.innerHTML = `<span>⛔ 仲裁失败：${err.message}</span>`;
    }
  }
});

// ④ Funnel Contract Approval (Zero Deposit)
document.getElementById("btnApproveWeaver").addEventListener("click", async () => {
  const box = document.getElementById("funnelResult");
  try {
    const res = await callAdmin("admin.funnelApproveContract", {
      userId: document.getElementById("funnelUserId").value.trim(),
      weaverNo: document.getElementById("funnelWeaverNo").value.trim(),
      contractVersion: document.getElementById("funnelContractVer")?.value.trim() || "v2026.11",
    });
    box.textContent = `🎉 已确认协议 (${res.contractVersion || "v2026.11"}) 签署并正式开通织女 ${res.weaverNo}（零押金 · 初始排产池：${res.pool}）！`;
    await refreshOverview();
  } catch (err) {
    box.textContent = err.message;
  }
});

// ⑤ Weekly Supplier Yarn CSV Export
document.getElementById("btnExportYarnCsv").addEventListener("click", async () => {
  const preview = document.getElementById("yarnCsvPreview");
  try {
    const weekKey = document.getElementById("yarnWeekKey").value.trim();
    const res = await callAdmin("admin.exportSupplierYarnCsv", { weekKey });
    preview.textContent = res.csvContent;
    downloadTextFile(`jzh-supplier-yarn-${weekKey}.csv`, res.csvContent);
  } catch (err) {
    preview.textContent = `⛔ 导出失败：${err.message}`;
  }
});

// ⑥ 14-Day Corporate Bank Batch Payout CSV
let latestBatchId = "settle_20261124";
document.getElementById("btnExportBankCsv").addEventListener("click", async () => {
  const preview = document.getElementById("bankCsvPreview");
  try {
    const res = await callAdmin("admin.exportBankPayoutCsv");
    latestBatchId = res.batchId;
    preview.textContent = res.csvContent;
    downloadTextFile(`bank-payout-${res.batchId}.csv`, res.csvContent);
  } catch (err) {
    preview.textContent = `⛔ 导出失败：${err.message}`;
  }
});

document.getElementById("btnConfirmBankPaid").addEventListener("click", async () => {
  const preview = document.getElementById("bankCsvPreview");
  try {
    const res = await callAdmin("admin.confirmBankPayoutPaid", { batchId: latestBatchId });
    preview.textContent =
      `✅ 批次 ${latestBatchId} 已核销：共完成 ${res.paidPayees} 位织女汇款（结清 ${res.settledPackages} 个订单包）。`;
  } catch (err) {
    preview.textContent = `⛔ 核销失败：${err.message}`;
  }
});

// Auto-bind to local persistent dev server when opened from `npm run dev`
(async function bootstrapLocalDev() {
  if (location.protocol !== "http:" || endpointInput.value.trim()) return;
  try {
    const res = await fetch("/__dev/bootstrap");
    if (!res.ok) return;
    const info = await res.json();
    if (info?.mode === "local-dev" && info.apiUrl && info.adminToken) {
      endpointInput.value = info.apiUrl;
      jwtInput.value = info.adminToken;
      updateModeBadge();
    }
  } catch {
    // Ignore when running standalone static HTML
  }
})();
