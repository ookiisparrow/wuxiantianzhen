import { classifyWorkstationFault, doesAftersaleRowMatchTargetOrder, extractWeaverShortCode, matchesWeaverAddressOption, normalizeProvinceBase, stripSyntheticChildSuffix, type DoudianDispatchGroupItem } from "@wxtz/shared";
import type { BrowserLockToken } from "./browserSession.ts";
import { buildParentOrderIdByTarget, parseGroupOrderIds } from "./domainHelpers.ts";
import type { DoudianEgoCdpDriver, WorkstationCloudClient } from "./drivers/egoCdpDriver.ts";
import { isBrowserNetworkHangError } from "./egoDriver.ts";
import { errMsg } from "./fsUtils.ts";
import type { ParsedDoudianAddressBook } from "./jsonParsers.ts";
import { formatDoudianRiskError } from "./rules/doudianRiskRules.ts";
import type { TaskQueueSnapshot } from "./taskQueue.ts";

export type SelfCheckMode = "light" | "full";
export type SelfCheckLayer = "L1" | "L2" | "L3" | "L4";
export type SelfCheckItemStatus = "pass" | "healed" | "warn" | "fail" | "skipped";
export type SelfCheckOverallStatus = "green" | "yellow" | "red";

export interface SelfCheckItem {
  id: string; layer: SelfCheckLayer; label: string; status: SelfCheckItemStatus;
  summary: string; detail?: string; hint?: string; durationMs: number;
}
export interface SelfCheckDryRunReadback {
  orderId: string; weaverId: string; weaverNo: string; doudianAddressAlias: string;
  selectedAddressText: string; selectedCarrierText: string; estimatedFreightFen: number | null;
  maxFreightFen: number; allGatesGreen: boolean; submitted: boolean; resetDone: boolean; blockingReasons: string[];
}
export interface SelfCheckReport {
  mode: SelfCheckMode; status: SelfCheckOverallStatus; checkedAt: number; durationMs: number;
  fromCache: boolean; counts: Record<SelfCheckItemStatus, number>; items: SelfCheckItem[];
  dryRunReadback?: SelfCheckDryRunReadback; summaryText: string;
}
export interface RunWorkstationSelfCheckInput {
  mode: SelfCheckMode; channelDriver: "ego_cdp" | "doudian_openapi";
  getChannelDriver?: () => "ego_cdp" | "doudian_openapi"; getDoudianShopId?: () => string | undefined;
  doudianShopId?: string; usesBrowserForDispatch?: boolean; hasCloudToken: boolean;
  cloud?: WorkstationCloudClient; egoDriver: DoudianEgoCdpDriver;
  syncCloudSettings: () => Promise<{ drifted: boolean; synced: boolean; note?: string }>;
  sendCloudHeartbeat?: () => Promise<boolean>;
  queueSnapshot?: TaskQueueSnapshot; activeCriticalExceptionCount: number; healedNotes?: string[]; nowFn?: () => number;
  riskPaused?: { kind: "auth_expired" | "captcha"; source?: "doudian" | "cloud"; reason: string; manualOnly?: boolean } | null;
  lockToken?: BrowserLockToken;
}

function findAddressMatches(book: ParsedDoudianAddressBook, g: DoudianDispatchGroupItem) {
  const cleanNo = String(g.weaverNo || "").trim().toUpperCase();
  const alias = String(g.doudianAddressAlias || "").trim();
  return book.addresses.filter((a) =>
    (Boolean(alias) && a.userName.trim() === alias) ||
    (Boolean(cleanNo) && (a.weaverNo?.toUpperCase() === cleanNo || extractWeaverShortCode(a.userName) === cleanNo || matchesWeaverAddressOption(a.userName, g.weaverNo.trim()))),
  );
}

function isOrderHitByRefundSet(
  orderId: string,
  refundSet: ReadonlySet<string>,
  parentMap?: Record<string, string>,
  refundRows?: ReadonlyArray<{ externalOrderId: string; parentExternalOrderId?: string }>,
): boolean {
  const clean = String(orderId || "").trim();
  if (!clean) return false;
  if (refundRows) {
    return refundRows.some((r) => doesAftersaleRowMatchTargetOrder({ externalOrderId: clean, parentExternalOrderId: parentMap?.[clean] }, r));
  }
  if (refundSet.has(clean)) return true;
  const stripped = stripSyntheticChildSuffix(clean);
  if (stripped !== clean && refundSet.has(stripped)) return true;
  const mappedParent = String(parentMap?.[clean] ?? "").trim();
  if (mappedParent && refundSet.has(mappedParent)) return true;
  return false;
}

export const LIGHT_SELF_CHECK_COOLDOWN_MS = 5 * 60_000;

export async function runWorkstationSelfCheck(input: RunWorkstationSelfCheckInput): Promise<SelfCheckReport> {
  const nowFn = input.nowFn ?? Date.now;
  const startedAt = nowFn();
  const items: SelfCheckItem[] = [];
  let dryRunReadback: SelfCheckDryRunReadback | undefined;

  type CheckOutcome = { status: SelfCheckItemStatus; summary: string; detail?: string; hint?: string };
  const addItem = (id: string, layer: SelfCheckLayer, label: string, out: CheckOutcome, t0 = nowFn()) => {
    items.push({
      id, layer, label, status: out.status, summary: out.summary,
      ...(out.detail ? { detail: out.detail } : {}),
      ...(out.hint ? { hint: out.hint } : {}),
      durationMs: Math.max(0, nowFn() - t0),
    });
  };
  const runCheck = async (id: string, layer: SelfCheckLayer, label: string, fn: () => Promise<CheckOutcome> | CheckOutcome) => {
    const t0 = nowFn();
    addItem(id, layer, label, await fn(), t0);
  };

  let cloudReachable = false;
  let overviewGroups: DoudianDispatchGroupItem[] = [];
  let effectiveDriver: "ego_cdp" | "doudian_openapi" = input.getChannelDriver?.() ?? input.channelDriver;

  await runCheck("cloud_auth_and_config", "L1", "云端凭证与配置同步", async () => {
    const preHeals = [...(input.healedNotes ?? [])];
    if (!input.cloud || !input.hasCloudToken) {
      return { status: "fail", summary: "缺少云端管理员 Token，无法拉取待发波次", hint: "请在运营总控台重新登录管理员口令，总控台会自动同步凭证到本机工作站。" };
    }
    try {
      const syncRes = await input.syncCloudSettings();
      cloudReachable = true;
      effectiveDriver = input.getChannelDriver?.() ?? input.channelDriver;
      if (syncRes.drifted && syncRes.synced) preHeals.push(syncRes.note || "已自动拉齐云端渠道与排产配置");
      return preHeals.length > 0
        ? { status: "healed", summary: `已自动修复：${preHeals.join("；")}` }
        : { status: "pass", summary: `云端鉴权有效，本地与云端配置一致（驱动 ${effectiveDriver}）` };
    } catch (err) {
      return { status: "fail", summary: "云端网关连接或鉴权失败", detail: errMsg(err).slice(0, 200), hint: "检查后台网关是否在线，或重新登录运营口令刷新凭证。" };
    }
  });

  await runCheck("cloud_health", "L1", "云端账本与死信探针", async () => {
    if (!cloudReachable || !input.cloud) return { status: "skipped", summary: "云端未连通，已跳过探针" };
    try {
      await input.sendCloudHeartbeat?.().catch((err) => { console.warn(`[selfCheck] sendCloudHeartbeat failed: ${errMsg(err)}`); return false; });
      const health = await input.cloud.invoke("admin.systemHealthCheck", {});
      const st = health?.status ?? "green";
      const checks = health?.checks ?? {};
      const openDlq = Number(checks.deadLetters?.metrics?.openCount ?? 0);
      const redSummaries = Object.values(checks)
        .filter((c) => c?.status === "red" && typeof c.summary === "string" && c.summary.trim().length > 0)
        .map((c) => c!.summary.trim());
      const yellowSummaries = Object.values(checks)
        .filter((c) => c?.status === "yellow" && typeof c.summary === "string" && c.summary.trim().length > 0)
        .map((c) => c!.summary.trim());
      const detail = [...new Set([
        ...redSummaries,
        ...yellowSummaries,
        checks.ledgerReconcile?.summary,
        checks.taxHeadroom?.summary,
      ].filter((s): s is string => typeof s === "string" && s.trim().length > 0))].join("；");
      if (st === "red") {
        return {
          status: "fail",
          summary: redSummaries.length > 0 ? `云端健康告警（${redSummaries.join("；")}）` : `云端健康告警（red · 死信 ${openDlq} 条）`,
          detail,
          hint: "可点弹窗上方「查看云端健康与异常记录」（或前往「设置 → 更多设置」）查看并处理。",
        };
      }
      if (st === "yellow" || openDlq > 0) {
        return {
          status: "warn",
          summary: yellowSummaries.length > 0 ? `云端预警（${yellowSummaries.join("；")}）` : `云端预警（yellow · 死信 ${openDlq} 条）`,
          detail,
          hint: "可正常发件，建议点弹窗上方「查看云端健康与异常记录」（设置 → 更多设置）核查预警原因。",
        };
      }
      return { status: "pass", summary: "云端健康 green，账本与死信正常", detail };
    } catch (err) {
      const msg = errMsg(err);
      return /NOT_FOUND|Unknown cloud action/i.test(msg)
        ? { status: "skipped", summary: "当前云端版本不含 systemHealthCheck 路由" }
        : { status: "warn", summary: "健康探针调用异常", detail: msg.slice(0, 160) };
    }
  });

  await runCheck("workstation_queue", "L1", "本地 WAL 队列与异常态", () => {
    const q = input.queueSnapshot;
    const blockedCount = (q?.counts.paused_auth ?? 0) + (q?.counts.paused_captcha ?? 0) + (q?.counts.dead_letter ?? 0);
    if (input.egoDriver?.hasPendingDispatchCheckpoint?.()) {
      return {
        status: "fail",
        summary: "磁盘存在未核销、损坏或不可读发件 WAL 检查点，已阻断新发件",
        hint: "请先执行「现在对账」查证抖店包裹并自动恢复，或确认实际发货状态后在异常卡片人工核销。",
      };
    }
    if (q && (q.breakerState !== "closed" || blockedCount > 0)) {
      return { status: "warn", summary: `队列存在阻断项（${q.breakerState} · 暂停/死信 ${blockedCount} 条）`, hint: "排查登录、验证码或失败原因后，可在待处理异常卡片点「恢复队列 / 重试失败任务」继续执行积压任务。" };
    }
    if (input.activeCriticalExceptionCount > 0) {
      return { status: "warn", summary: `工作站存在 ${input.activeCriticalExceptionCount} 条未确认高危告警`, hint: "请核对右侧栏红色安全拦截卡片后再发件。" };
    }
    return { status: "pass", summary: `WAL 队列正常（待跑 ${(q?.counts.queued ?? 0) + (q?.counts.retrying ?? 0)} 条，0 阻断）` };
  });

  const activeShopId = input.getDoudianShopId?.()?.trim() || input.doudianShopId?.trim() || undefined;
  const loadOverviewGroups = async () => {
    const ov = await input.cloud!.invoke("admin.overview", {});
    return (ov?.doudianDispatchGroups ?? []).filter(
      (g) => (!activeShopId || !g.doudianShopId || g.doudianShopId === activeShopId) && (g.unscheduledPackageCount ?? g.packageCount ?? parseGroupOrderIds(g).length) > 0,
    );
  };
  let dispatchQueueFetchError: string | undefined;
  if (cloudReachable && input.cloud) {
    let qRes: { groups?: DoudianDispatchGroupItem[] } | undefined;
    let qErr: unknown;
    try {
      qRes = await input.cloud.invoke("admin.listDoudianDispatchQueue", {
        ...(activeShopId ? { doudianShopId: activeShopId } : {}), onlyEligibleNow: false,
      });
    } catch (err) {
      qErr = err;
    }
    if (!qErr && Array.isArray(qRes?.groups)) {
      overviewGroups = qRes.groups.filter((g) => (g.unscheduledPackageCount ?? g.packageCount ?? parseGroupOrderIds(g).length) > 0);
    } else {
      try {
        overviewGroups = await loadOverviewGroups();
      } catch (ovErr) {
        overviewGroups = [];
        dispatchQueueFetchError = errMsg(ovErr) || (qErr ? errMsg(qErr) : "拉取云端待发队列失败");
      }
    }
  }

  let doudianSessionOk = false;
  let addressBook: ParsedDoudianAddressBook | null = null;
  let liveRefundedOrderIds: string[] = [];
  let liveRefundRows: ReadonlyArray<{ externalOrderId: string; parentExternalOrderId?: string }> | undefined;
  const runBrowserChecks = effectiveDriver === "ego_cdp" || input.usesBrowserForDispatch !== false;

  if (!runBrowserChecks) {
    doudianSessionOk = true;
    addItem("doudian_session", "L2", "抖店会话与风控状态", { status: "pass", summary: "当前使用官方 doudian_openapi 驱动且发件不依赖浏览器" });
    addItem("address_book_capacity", "L3", "抖店地址簿容量与织女匹配", { status: "skipped", summary: "纯 OpenAPI 模式下无需抓取浏览器地址簿" });
    addItem("dispatch_refund_collision", "L3", "待发单退货/售后碰撞核对", { status: "skipped", summary: "纯 OpenAPI 模式下由发件波次直调接口核对" });
  } else {
    await runCheck("doudian_session", "L2", "抖店会话与风控状态", async () => {
      if (input.riskPaused && input.riskPaused.source !== "cloud") {
        return {
          status: "fail",
          summary: input.riskPaused.manualOnly
            ? "工作站处于人工风控熔断暂停态，已跳过抖店页面探测"
            : "工作站处于风控熔断暂停态，已跳过抖店页面探测",
          detail: input.riskPaused.reason,
          hint: "请在 ego lite 完成登录/安全验证后，点击总控台「我已完成验证，恢复自动巡航」复核恢复。",
        };
      }
      let healedNote = "";
      try {
        let probe: Awaited<ReturnType<DoudianEgoCdpDriver["probeSessionAndAddressBook"]>>;
        try {
          probe = await input.egoDriver.probeSessionAndAddressBook();
        } catch (firstErr) {
          if (!isBrowserNetworkHangError(firstErr)) throw firstErr;
          const recLockOpt = input.lockToken ? { lockToken: input.lockToken } : {};
          const rec1 = await input.egoDriver.recoverBrowserNetwork({ allowAppRestart: false, ...recLockOpt });
          if (rec1?.recovered) {
            try {
              probe = await input.egoDriver.probeSessionAndAddressBook();
              healedNote = rec1.detail;
            } catch (secondErr) {
              if (!isBrowserNetworkHangError(secondErr)) throw secondErr;
              const rec2 = await input.egoDriver.recoverBrowserNetwork({ allowAppRestart: true, ...recLockOpt });
              if (!rec2?.recovered) throw secondErr;
              probe = await input.egoDriver.probeSessionAndAddressBook();
              healedNote = rec2.detail;
            }
          } else {
            const rec2 = await input.egoDriver.recoverBrowserNetwork({ allowAppRestart: true, ...recLockOpt });
            if (!rec2?.recovered) throw firstErr;
            probe = await input.egoDriver.probeSessionAndAddressBook();
            healedNote = rec2.detail;
          }
        }
        if (probe.shopMismatch) {
          return {
            status: "fail",
            summary: "抖店登录店铺身份不匹配（SHOP_MISMATCH）",
            detail: probe.shopMismatch.slice(0, 240),
            hint: "请核对 ego lite 当前登录的抖店店铺与工作站配置的 D1/D2 店铺是否一致，切回正确店铺后重试。",
          };
        }
        if (probe.authRedirected) {
          return { status: "fail", summary: "抖店后台登录已失效", detail: `页面已跳至登录页：${probe.finalUrl}`, hint: "请在 ego lite 浏览器中重新扫码登录抖店后台，再点「一键自检」复核。" };
        }
        if (probe.captchaDetected) {
          return { status: "fail", summary: "抖店触发滑块/安全验证", hint: "请在 ego lite 浏览器中人工完成滑块验证，再点「一键自检」复核。" };
        }
        doudianSessionOk = true;
        addressBook = probe.addressBook;
        return healedNote
          ? { status: "healed", summary: `已自动修复假死：${healedNote}` }
          : { status: "pass", summary: "ego-browser 在线，抖店登录态有效且无滑块拦截" };
      } catch (err) {
        const msg = errMsg(err);
        if (/SHOP_MISMATCH/.test(msg)) {
          return {
            status: "fail",
            summary: "抖店登录店铺身份不匹配（SHOP_MISMATCH）",
            detail: msg.slice(0, 240),
            hint: "请核对 ego lite 当前登录的抖店店铺与工作站配置的 D1/D2 店铺是否一致，切回正确店铺后重试。",
          };
        }
        return { status: "fail", summary: "无法探测抖店会话或 ego-browser 异常", detail: msg.slice(0, 200), hint: "自动恢复未成功，请手动重启 ego lite 浏览器或检查工作站日志。" };
      }
    });

    await runCheck("address_book_capacity", "L3", "抖店地址簿 500 槽余量", () => {
      if (!doudianSessionOk || !addressBook) return { status: "skipped", summary: "抖店会话未就绪，已跳过地址簿检查" };
      const used = addressBook.normalAddressCount;
      if (used >= 500 || addressBook.addAddressBlockedToday) {
        return { status: "fail", summary: `地址簿已满或当日新增受限（${used}/500）`, hint: "请前往「人员」页执行 3 锁冷降级腾出槽位或切至备店 D2。" };
      }
      if (used >= 450) return { status: "warn", summary: `地址簿逼近上限（${used}/500）`, hint: "建议提前清理长期停单织女的旧址。" };
      return { status: "pass", summary: `地址簿槽位充裕（${used}/500，抓取 ${addressBook.addresses.length} 条）` };
    });

    await runCheck("dispatch_weaver_aliases", "L3", "待发织女地址 1:1 匹配", () => {
      if (!doudianSessionOk || !addressBook) return { status: "skipped", summary: "抖店地址簿未就绪，已跳过匹配检查" };
      if (dispatchQueueFetchError) {
        return {
          status: "fail",
          summary: "拉取云端待发队列失败，无法核对待发织女地址匹配",
          detail: dispatchQueueFetchError,
          hint: "请检查云端网关连通性后重试。",
        };
      }
      if (overviewGroups.length === 0) return { status: "pass", summary: "当前 0 位待发织女，无需地址匹配" };
      const missing: string[] = [], duplicated: string[] = [], blocked: string[] = [], mismatched: string[] = [];
      for (const g of overviewGroups) {
        if (g.blockedReason) { blocked.push(`${g.weaverNo}(${g.blockedReason})`); continue; }
        const matches = findAddressMatches(addressBook, g);
        if (matches.length === 0) missing.push(g.doudianAddressAlias || g.weaverNo);
        else if (matches.length > 1) duplicated.push(`${g.doudianAddressAlias || g.weaverNo}(${matches.length}条)`);
        else if (g.expectedSenderAddress) {
          const hit = matches[0]!;
          const exp = g.expectedSenderAddress;
          const expProv = normalizeProvinceBase(exp.province ?? "");
          const hitProv = normalizeProvinceBase(hit.province ?? "");
          const expCity = String(exp.city ?? "").trim().replace(/(?:市|地区|自治州|盟)$/, "");
          const hitCity = String(hit.city ?? "").trim().replace(/(?:市|地区|自治州|盟)$/, "");
          const expLast4 = String(exp.contactPhoneLast4 ?? "").trim();
          const hitDigits = String(hit.mobile ?? "").replace(/\D/g, "");
          if ((expProv && hitProv && expProv !== hitProv) || (expCity && hitCity && expCity !== hitCity) || (expLast4 && hitDigits.length >= 4 && !hitDigits.endsWith(expLast4))) {
            mismatched.push(`${g.weaverNo}(抖店:${hit.province}${hit.city}≠云端:${exp.province}${exp.city})`);
          }
        }
      }
      if (missing.length || duplicated.length || blocked.length || mismatched.length) {
        const parts = [missing.length ? `缺失 ${missing.join("、")}` : "", duplicated.length ? `重名 ${duplicated.join("、")}` : "", blocked.length ? `待同步 ${blocked.join("、")}` : "", mismatched.length ? `地址漂移 ${mismatched.join("、")}` : ""].filter(Boolean);
        return { status: "fail", summary: `待发 ${overviewGroups.length} 人中存在地址异常`, detail: parts.join("；"), hint: "请先在「拍板 / 人员」页补录、更新或清理抖店重复地址，防止锁 2 拦停发件。" };
      }
      return { status: "pass", summary: `全部 ${overviewGroups.length} 位待发织女均在抖店地址簿 1:1 唯一命中` };
    });

    await runCheck("dispatch_refund_collision", "L3", "待发单退货/售后碰撞核对", async () => {
      const allPendingOrderIds = [...new Set(overviewGroups.flatMap((g) => parseGroupOrderIds(g)))];
      if (!doudianSessionOk) return { status: "skipped", summary: "抖店会话未就绪，已跳过退单核对" };
      if (dispatchQueueFetchError) {
        return {
          status: "fail",
          summary: "拉取云端待发队列失败，无法核对待发单退货/售后碰撞",
          detail: dispatchQueueFetchError,
          hint: "请检查云端网关连通性后重试。",
        };
      }
      if (allPendingOrderIds.length === 0) return { status: "pass", summary: "当前 0 笔待发订单，无退单碰撞风险" };
      try {
        const af = await input.egoDriver.probeActiveAftersalesFast();
        if (af.authRedirected || af.captchaDetected) {
          doudianSessionOk = false;
          return { status: "fail", summary: af.authRedirected ? "售后页登录已失效" : "售后页弹出安全验证", hint: "请在 ego lite 处理登录或滑块后再试。" };
        }
        liveRefundedOrderIds = af.activeRefundOrderIds;
        liveRefundRows = af.activeRefundRows;
        const refSet = new Set(liveRefundedOrderIds);
        const hits: string[] = [];
        for (const g of overviewGroups) {
          const parentMap = buildParentOrderIdByTarget(g);
          for (const id of parseGroupOrderIds(g)) {
            if (isOrderHitByRefundSet(id, refSet, parentMap, liveRefundRows)) hits.push(id);
          }
        }
        const uniqueHits = [...new Set(hits)];
        return uniqueHits.length > 0
          ? { status: "fail", summary: `发现 ${uniqueHits.length} 笔待发单在抖店已申请退货/退款`, detail: `命中单号：${uniqueHits.slice(0, 8).join("、")}`, hint: "请先执行「进单滤退同步」同步最新退单，避免误发已退订单。" }
          : { status: "pass", summary: `已核验 ${allPendingOrderIds.length} 笔待发单（对照 ${liveRefundedOrderIds.length} 笔抖店售后），0 笔退货碰撞` };
      } catch (err) {
        const msg = errMsg(err);
        const fault = classifyWorkstationFault(err);
        const isRisk =
          fault.code === "DOUDIAN_AUTH_EXPIRED" ||
          fault.code === "DOUDIAN_RISK_CHALLENGE" ||
          fault.code === "DOUDIAN_RATE_LIMITED" ||
          Boolean(formatDoudianRiskError(msg));
        const isUnrecognizedStatus = /未识别售后状态|未识别状态/i.test(msg);
        const isFailClosed = isUnrecognizedStatus || /Fail-Closed/i.test(msg);
        if (isRisk) doudianSessionOk = false;
        return {
          status: isRisk || isFailClosed ? "fail" : "warn",
          summary: isRisk
            ? "售后探针触发登录或安全验证"
            : isUnrecognizedStatus
              ? "售后页出现未识别状态（已按 Fail-Closed 拦停）"
              : isFailClosed
                ? "售后列表抓取未通过完整性校验（已按 Fail-Closed 拦停）"
                : "售后列表快速抓取失败",
          detail: msg.slice(0, 160),
          ...(isRisk
            ? { hint: "请在 ego lite 处理登录或滑块后再重跑自检。" }
            : isUnrecognizedStatus
              ? { hint: "抖店售后状态疑似改版，请人工核对售后页并更新状态映射规则后再发件。" }
              : isFailClosed
                ? { hint: "售后列表接口异常或分页截断，请检查网络与抖店页面状态后重跑自检。" }
                : {}),
        };
      }
    });
  }

  if (input.mode === "light") {
    addItem("online_post_full_drill", "L4", "在线寄件 DOM 契约与真单演练", { status: "skipped", summary: "开屏自动轻量自检跳过页面填单，点「一键自检」可运行全量真单演练" });
  } else if (!runBrowserChecks || !doudianSessionOk) {
    const reason = !runBrowserChecks ? ["纯 OpenAPI 模式不操作抖店网页 DOM", "纯 OpenAPI 模式不执行网页填单演练"] : ["抖店会话未就绪，已跳过 DOM 探测", "抖店会话未就绪，已跳过填单演练"];
    addItem("online_post_dom_contract", "L4", "在线寄件页 DOM 契约核对", { status: "skipped", summary: reason[0]! });
    addItem("online_post_dry_run", "L4", "真单填单不提交演练", { status: "skipped", summary: reason[1]! });
  } else {
    let domOk = true;
    await runCheck("online_post_dom_contract", "L4", "在线寄件页 DOM 契约核对", async () => {
      try {
        const domRes = await input.egoDriver.probeOnlinePostDomContract();
        if (!domRes) return { status: "skipped", summary: "当前传输层未启用实时 DOM 探测" };
        if (domRes.authRedirected || domRes.captchaDetected) {
          domOk = false;
          return { status: "fail", summary: domRes.authRedirected ? "在线寄件页登录已失效" : "在线寄件页弹出安全验证", hint: "请在 ego lite 完成登录或验证后重跑全检。" };
        }
        if (domRes.missingSelectors.length > 0) {
          domOk = false;
          return {
            status: "fail",
            summary: `缺失 ${domRes.missingSelectors.length} 个核心交互控件（疑似抖店改版）`,
            detail: `缺失：${domRes.missingSelectors.join("、")}（命中 ${domRes.foundSelectors.length} 项）`,
            hint: "请更新 doudian-locators.json 或启用 ARIA 自愈后再自动发件。",
          };
        }
        return { status: "pass", summary: `在线寄件页 ${domRes.foundSelectors.length} 个核心控件全部命中（当前可见 ${domRes.visibleRowCount} 行）` };
      } catch (err) {
        domOk = false;
        return { status: "fail", summary: "在线寄件页 DOM 探测失败", detail: errMsg(err).slice(0, 180) };
      }
    });

    await runCheck("online_post_dry_run", "L4", "真单填单不提交演练", async () => {
      const refundSet = new Set(liveRefundedOrderIds);
      const eligible = overviewGroups
        .filter((g) => !g.blockedReason)
        .flatMap((g) => {
          const parentMap = buildParentOrderIdByTarget(g);
          return parseGroupOrderIds(g).filter((id) => !isOrderHitByRefundSet(id, refundSet, parentMap, liveRefundRows)).map((orderId) => ({ group: g, orderId }));
        });
      const candidate = eligible.find((x) => /^\d{15,22}$/.test(x.orderId));
      if (!domOk) return { status: "skipped", summary: "在线寄件页控件未通过校验，已跳过真单演练" };
      if (dispatchQueueFetchError) {
        return {
          status: "fail",
          summary: "拉取云端待发队列失败，无法核对真单填单演练候选订单",
          detail: dispatchQueueFetchError,
          hint: "请检查云端网关连通性后重试。",
        };
      }
      if (!candidate && eligible.length > 0) {
        return {
          status: "skipped",
          summary: `当前仅有本地演示单号（${eligible[0]!.orderId}），已跳过真实抖店填单演练`,
          hint: "切换至线上 CloudBase 网关并存在真实 19 位抖店待发单时，自动执行真单不提交演练。",
        };
      }
      if (!candidate) return { status: "skipped", summary: "当前无待发单，已跳过填单演练" };
      try {
        const drill = await input.egoDriver.dryRunOnlinePostSingleOrder({
          group: candidate.group, orderId: candidate.orderId, liveRefundedOrderIds,
          ...(input.lockToken ? { lockToken: input.lockToken } : {}),
        });
        const { ok: _ok, ...readback } = drill;
        dryRunReadback = readback;
        if (drill.ok && !drill.submitted) {
          const freightYuan = drill.estimatedFreightFen !== null ? `¥${(drill.estimatedFreightFen / 100).toFixed(2)}` : "未知";
          return { status: "pass", summary: `5 锁全绿（单号 ${drill.orderId} · ${drill.selectedCarrierText} · ${freightYuan} · 未提交${drill.resetDone ? "并已重置页面" : ""}）` };
        }
        return {
          status: "fail",
          summary: `演练未通过 5 锁校验（单号 ${drill.orderId}）`,
          detail: drill.blockingReasons.join("；") || "填单读回未通过安全断言",
          hint: "请核查发件地址唯一性、快递选项或单包运费上限。",
        };
      } catch (err) {
        return { status: "fail", summary: "真单演练执行异常", detail: errMsg(err).slice(0, 180) };
      }
    });
  }

  const counts: Record<SelfCheckItemStatus, number> = { pass: 0, healed: 0, warn: 0, fail: 0, skipped: 0 };
  for (const it of items) counts[it.status]++;
  const status: SelfCheckOverallStatus = counts.fail > 0 ? "red" : counts.warn > 0 ? "yellow" : "green";
  const summaryParts = [
    counts.fail > 0 ? `${counts.fail} 项异常` : "",
    counts.warn > 0 ? `${counts.warn} 项预警` : "",
    counts.healed > 0 ? `${counts.healed} 项已自动修复` : "",
  ].filter(Boolean);

  return {
    mode: input.mode, status, checkedAt: nowFn(), durationMs: Math.max(0, nowFn() - startedAt),
    fromCache: false, counts, items, ...(dryRunReadback ? { dryRunReadback } : {}),
    summaryText: summaryParts.length > 0 ? summaryParts.join(" · ") : `${counts.pass} 项全部通过`,
  };
}
