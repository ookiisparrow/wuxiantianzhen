import {
  STATE, addLog, callWorkstation, captureEnvGuard, computeDualEnvState, formatWorkstationError,
  getActiveDbMode, runWorkstationSelfCheckApi,
} from "../f3b3Core.js";
import { renderAll } from "../f3b3Views.js";
import { $, runAction, safeRenderAll, showToast, switchTab, val } from "./uiFeedback.js";

const NUMERIC_ID_RE = /^[1-9]\d{0,31}$/;

/** @type {Record<string, string>} */
const DRILL_TITLES = {
  self_check: "① 全量体检与控件核对",
  readonly_sweep: "② 6 页只读巡航抓数",
  export_parcels: "③ 试跑包裹表导出",
  sync_stock: "④ 试跑免审改库存",
};

/** @type {Record<string, string>} */
const EXPORT_STATUS_LABELS = {
  downloaded: "已导出并下载",
  ingested: "已导出并入库",
  queued: "已触发排队导出",
  already_pending: "已有进行中导出任务",
  cooldown: "处于导出冷却期",
  needs_human_verify: "需要人工过验证",
  failed: "触发失败",
};

/** @param {string} route @param {unknown} body @param {{ timeoutMs?: number }} [opts] */
async function postWsSnapshot(route, body, opts = undefined) {
  const guard = captureEnvGuard();
  const res = await callWorkstation(route, body, opts);
  const snap = res?.snapshot && typeof res.snapshot === "object"
    ? res.snapshot
    : (res && typeof res === "object" && "running" in res ? res : null);
  if (snap && guard.isCurrent()) STATE.wsSnapshot = snap;
  return res;
}

export async function handleSaveShopProfiles() {
  if (!STATE.wsOnline) {
    showToast("本机电脑助手未连接，无法保存店铺档案");
    return;
  }
  if (STATE.fleverDrillRunning) {
    showToast("正在执行实测演练，请等待完成后再修改店铺档案");
    return;
  }
  const d1PlatformShopId = val("inpShopD1PlatformId");
  const testPlatformShopId = val("inpShopTestPlatformId");
  const testTemplateProductId = val("inpShopTestTemplateId");
  const testLeafCategoryId = val("inpShopTestLeafCatId");

  if (d1PlatformShopId && !NUMERIC_ID_RE.test(d1PlatformShopId)) {
    $("inpShopD1PlatformId")?.focus?.();
    throw new Error("主店 D1 店铺 ID 必须为纯数字（正整数）");
  }
  if (testPlatformShopId && !NUMERIC_ID_RE.test(testPlatformShopId)) {
    $("inpShopTestPlatformId")?.focus?.();
    throw new Error("备店 FLEVER 店铺 ID 必须为纯数字（正整数）");
  }
  if (testTemplateProductId && !NUMERIC_ID_RE.test(testTemplateProductId)) {
    $("inpShopTestTemplateId")?.focus?.();
    throw new Error("备店黄金母版商品 ID 必须为纯数字（正整数）");
  }
  if (testLeafCategoryId && !NUMERIC_ID_RE.test(testLeafCategoryId)) {
    $("inpShopTestLeafCatId")?.focus?.();
    throw new Error("备店叶子类目 ID 必须为纯数字（正整数）");
  }
  if (d1PlatformShopId && testPlatformShopId && d1PlatformShopId === testPlatformShopId) {
    $("inpShopTestPlatformId")?.focus?.();
    throw new Error("测试备店店铺 ID 不能与正式主店店铺 ID 相同");
  }

  const guard = captureEnvGuard();
  await postWsSnapshot("/api/workstation/shop-profiles", {
    d1PlatformShopId,
    testShopSlot: "FLEVER",
    testPlatformShopId,
    testTemplateProductId,
    testLeafCategoryId,
  });
  if (!guard.isCurrent()) return;
  addLog(`已保存抖店店铺档案（主店 D1：${d1PlatformShopId || "未填"}，备店 FLEVER：${testPlatformShopId || "未填"}）`);
  showToast("抖店店铺档案已保存");
  safeRenderAll();
}

export async function handleOpenFleverPanel() {
  STATE.envPopoverOpen = false;
  STATE.settingsSection = "device";
  await switchTab("settings");
  $("shopProfilesCard")?.scrollIntoView?.({ behavior: "smooth", block: "start" });
}

/** @param {string} targetSlot */
export async function handleSwitchWorkstationShop(targetSlot) {
  const slot = String(targetSlot || "").trim().toUpperCase();
  if (!slot) return;
  STATE.envPopoverOpen = false;
  if (!STATE.wsOnline) {
    renderAll();
    showToast("本机电脑助手未连接，无法切换操作店铺");
    return;
  }
  if (STATE.fleverDrillRunning) {
    renderAll();
    showToast("正在执行实测演练，请等待完成后再切换操作店铺");
    return;
  }
  if (slot === "FLEVER") {
    if (getActiveDbMode() !== "local") {
      renderAll();
      showToast("备店实测仅支持在「本机测试」下开启，请先在顶部切到本机测试", 4500);
      return;
    }
    const fleverPid = String(STATE.wsSnapshot?.shopProfiles?.FLEVER?.platformShopId || "").trim();
    if (!fleverPid || !NUMERIC_ID_RE.test(fleverPid)) {
      STATE.settingsSection = "device";
      await switchTab("settings");
      $("shopProfilesCard")?.scrollIntoView?.({ behavior: "smooth", block: "center" });
      $("inpShopTestPlatformId")?.focus?.();
      showToast("请先填入备店 FLEVER 的数字店铺 ID 并点保存", 4500);
      return;
    }
  }
  await runAction(async () => {
    const guard = captureEnvGuard();
    await postWsSnapshot("/api/workstation/config", { doudianShopId: slot });
    if (!guard.isCurrent()) return;
    const msg = slot === "FLEVER"
      ? "已切换到备店 FLEVER（真店实测模式）"
      : `已切回主店 D1（${getActiveDbMode() === "prod" ? "线上正式" : "本地仿真"}）`;
    addLog(msg);
    showToast(msg, 3600);
    safeRenderAll();
  }, "切换抖店店铺");
}

/** @param {string} kind */
export async function handleRunFleverDrill(kind) {
  const title = DRILL_TITLES[kind];
  if (!title || STATE.fleverDrillRunning) return;
  if (!STATE.wsOnline) {
    showToast("本机电脑助手未连接，无法执行实测");
    return;
  }
  const liveOnly = kind === "readonly_sweep" || kind === "export_parcels" || kind === "sync_stock";
  if (liveOnly) {
    const dual = computeDualEnvState();
    if (getActiveDbMode() !== "local" || dual.runtimeMode !== "test_shop") {
      showToast("切到「本机测试 + 备店实测」后解锁真店实测按钮，防止误触主店", 4500);
      return;
    }
  }
  const guard = captureEnvGuard();
  STATE.fleverDrillRunning = kind;
  safeRenderAll();
  try {
    let ok = true;
    let summary = "";
    let detail = "";
    if (kind === "self_check") {
      const res = await runWorkstationSelfCheckApi({ mode: "full", force: true });
      /** @type {import("../adminTypes.d.ts").SelfCheckItem[]} */
      const items = Array.isArray(res?.items) ? res.items : [];
      const passCnt = items.filter((i) => i.status === "pass").length;
      const warnCnt = items.filter((i) => i.status === "warn").length;
      const failCnt = items.filter((i) => i.status === "fail").length;
      ok = Boolean(res && res.status !== "red");
      summary = res?.summaryText || `核对 ${items.length} 项：通过 ${passCnt} / 提醒 ${warnCnt} / 失败 ${failCnt}`;
      detail = items
        .filter((i) => i.status === "fail" || i.status === "warn")
        .slice(0, 4)
        .map((i) => `${i.label}：${i.summary || i.detail || i.status}`)
        .join("；");
    } else if (kind === "readonly_sweep") {
      const res = await callWorkstation("/api/workstation/sync-readonly", {}, { timeoutMs: 120_000 });
      const prodCnt = Array.isArray(res?.products) ? res.products.length : 0;
      const ordersCnt = Number(res?.ordersCount ?? 0);
      const aftersalesCnt = Number(res?.aftersalesCount ?? 0);
      const parcelsCnt = Number(res?.parcelsCount ?? 0);
      const addrCnt = Number(res?.addressBook?.normalAddressCount ?? 0);
      const billsCnt = Number(res?.billsCount ?? 0);
      const authPages = Array.isArray(res?.authRedirectedPages) ? res.authRedirectedPages : [];
      const capPages = Array.isArray(res?.captchaPages) ? res.captchaPages : [];
      ok = authPages.length === 0 && capPages.length === 0;
      summary = `商品 ${prodCnt} · 订单 ${ordersCnt} · 售后 ${aftersalesCnt} · 包裹 ${parcelsCnt} · 地址 ${addrCnt} · 账单 ${billsCnt}`;
      if (!ok) detail = `异常页：登录跳转 ${authPages.join("、") || "无"} / 验证拦截 ${capPages.join("、") || "无"}`;
    } else if (kind === "export_parcels") {
      const res = await callWorkstation("/api/workstation/export/trigger", { reportKind: "parcels" }, { timeoutMs: 120_000 });
      const st = String(res?.status || "queued");
      ok = st !== "needs_human_verify" && st !== "failed";
      const stLbl = EXPORT_STATUS_LABELS[st] || st;
      summary = `包裹表导出：${stLbl}${res?.fileName ? ` · ${res.fileName}` : ""}${res?.taskId ? `（任务 ${res.taskId}）` : ""}`;
      detail = typeof res?.reason === "string" ? res.reason : "";
    } else if (kind === "sync_stock") {
      const res = await callWorkstation("/api/workstation/sync-stock", {}, { timeoutMs: 120_000 });
      const updated = Number(res?.updated ?? 0);
      const aligned = Number(res?.skippedAligned ?? 0);
      const mismatches = Array.isArray(res?.readbackMismatches) ? res.readbackMismatches : [];
      ok = mismatches.length === 0;
      summary = `已改库存 ${updated} 款 · 已对齐跳过 ${aligned} 款 · 回读不一致 ${mismatches.length} 款`;
      if (mismatches.length > 0) detail = `回读不一致 SKU：${mismatches.join("、")}`;
    }
    if (!guard.isCurrent()) return;
    STATE.fleverDrillResult = { kind, ok, title, summary, ...(detail ? { detail } : {}), at: Date.now() };
    addLog(`${title}${ok ? "通过" : "异常"}：${summary}`);
    showToast(`${title}${ok ? "完成" : "有异常"}：${summary}`, ok ? 3800 : 5200);
  } catch (err) {
    if (!guard.isCurrent()) return;
    const msg = formatWorkstationError(err);
    STATE.fleverDrillResult = { kind, ok: false, title, summary: "实测执行失败", detail: msg, at: Date.now() };
    addLog(`${title}失败：${msg}`);
    showToast(`${title}失败：${msg}`, 5200);
  } finally {
    if (STATE.fleverDrillRunning === kind) {
      STATE.fleverDrillRunning = "";
    }
    safeRenderAll();
  }
}
