import {
  extractWeaverShortCode,
  matchesWeaverAddressOption,
  type DoudianDispatchGroupItem,
} from "@wxtz/shared";
import type { DoudianEgoCdpDriver, WorkstationCloudClient } from "./drivers/egoCdpDriver.ts";
import { isBrowserNetworkHangError } from "./egoDriver.ts";
import type { ParsedDoudianAddressBook } from "./jsonParsers.ts";
import type { TaskQueueSnapshot } from "./taskQueue.ts";

export type SelfCheckMode = "light" | "full";
export type SelfCheckLayer = "L1" | "L2" | "L3" | "L4";
export type SelfCheckItemStatus = "pass" | "healed" | "warn" | "fail" | "skipped";
export type SelfCheckOverallStatus = "green" | "yellow" | "red";

export interface SelfCheckItem {
  id: string;
  layer: SelfCheckLayer;
  label: string;
  status: SelfCheckItemStatus;
  summary: string;
  detail?: string;
  hint?: string;
  durationMs: number;
}

export interface SelfCheckDryRunReadback {
  orderId: string;
  weaverId: string;
  weaverNo: string;
  doudianAddressAlias: string;
  selectedAddressText: string;
  selectedCarrierText: string;
  estimatedFreightFen: number | null;
  maxFreightFen: number;
  allGatesGreen: boolean;
  submitted: boolean;
  resetDone: boolean;
  blockingReasons: string[];
}

export interface SelfCheckReport {
  mode: SelfCheckMode;
  status: SelfCheckOverallStatus;
  checkedAt: number;
  durationMs: number;
  fromCache: boolean;
  counts: Record<SelfCheckItemStatus, number>;
  items: SelfCheckItem[];
  dryRunReadback?: SelfCheckDryRunReadback;
  summaryText: string;
}

export interface RunWorkstationSelfCheckInput {
  mode: SelfCheckMode;
  channelDriver: "ego_cdp" | "doudian_openapi";
  /** Q-08: Dynamic reader evaluated AFTER L1 syncCloudSettings completes. */
  getChannelDriver?: () => "ego_cdp" | "doudian_openapi";
  /** Q-08: Live shop ID used to scope L3/L4 dispatch queue queries. */
  getDoudianShopId?: () => string | undefined;
  doudianShopId?: string;
  /** S-12: Keep L2-L4 browser checks active whenever egoDriver handles online-post dispatch (even under doudian_openapi). */
  usesBrowserForDispatch?: boolean;
  hasCloudToken: boolean;
  cloud?: WorkstationCloudClient;
  egoDriver: DoudianEgoCdpDriver;
  syncCloudSettings: () => Promise<{ drifted: boolean; synced: boolean; note?: string }>;
  queueSnapshot?: TaskQueueSnapshot;
  activeCriticalExceptionCount: number;
  healedNotes?: string[];
  nowFn?: () => number;
}

interface CloudOverviewLite {
  doudianDispatchGroups?: DoudianDispatchGroupItem[];
}

interface CloudHealthLite {
  healthy?: boolean;
  status?: "green" | "yellow" | "red";
  checks?: {
    ledgerReconcile?: { status?: string; summary?: string };
    deadLetters?: { status?: string; summary?: string; metrics?: { openCount?: number } };
    taxHeadroom?: { status?: string; summary?: string };
  };
}

function parseGroupOrderIds(g: DoudianDispatchGroupItem): string[] {
  return String(g.unscheduledCommaOrderIds || g.commaOrderIds || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function countAddressMatches(book: ParsedDoudianAddressBook, g: DoudianDispatchGroupItem): number {
  const cleanNo = String(g.weaverNo || "").trim().toUpperCase();
  const alias = String(g.doudianAddressAlias || "").trim();
  return book.addresses.filter((a) => {
    if (alias && a.userName.trim() === alias) return true;
    if (!cleanNo) return false;
    return (
      a.weaverNo?.toUpperCase() === cleanNo ||
      extractWeaverShortCode(a.userName) === cleanNo ||
      matchesWeaverAddressOption(a.userName, g.weaverNo.trim())
    );
  }).length;
}

export const LIGHT_SELF_CHECK_COOLDOWN_MS = 5 * 60_000;

export async function runWorkstationSelfCheck(input: RunWorkstationSelfCheckInput): Promise<SelfCheckReport> {
  const nowFn = input.nowFn ?? Date.now;
  const startedAt = nowFn();
  const items: SelfCheckItem[] = [];
  let dryRunReadback: SelfCheckDryRunReadback | undefined;

  const pushItem = (
    id: string,
    layer: SelfCheckLayer,
    label: string,
    status: SelfCheckItemStatus,
    summary: string,
    t0: number,
    extra?: { detail?: string; hint?: string },
  ) => {
    items.push({
      id,
      layer,
      label,
      status,
      summary,
      ...(extra?.detail ? { detail: extra.detail } : {}),
      ...(extra?.hint ? { hint: extra.hint } : {}),
      durationMs: Math.max(0, nowFn() - t0),
    });
  };

  // ============================================================================
  // L1: 工作站凭证/配置静默自愈、云端健康、WAL 队列与残留告警
  // ============================================================================
  let cloudReachable = false;
  let overviewGroups: DoudianDispatchGroupItem[] = [];
  let effectiveDriver: "ego_cdp" | "doudian_openapi" = input.getChannelDriver?.() ?? input.channelDriver;

  {
    const t0 = nowFn();
    const preHeals = [...(input.healedNotes ?? [])];
    if (!input.cloud || !input.hasCloudToken) {
      pushItem(
        "cloud_auth_and_config",
        "L1",
        "云端凭证与配置同步",
        "fail",
        "缺少云端管理员 Token，无法拉取待发波次",
        t0,
        { hint: "请在运营总控台重新登录管理员口令，总控台会自动同步凭证到本机工作站。" },
      );
    } else {
      try {
        const syncRes = await input.syncCloudSettings();
        cloudReachable = true;
        // Q-08: Read channelDriver AFTER L1 syncCloudSettings completes!
        effectiveDriver = input.getChannelDriver?.() ?? input.channelDriver;
        if (syncRes.drifted && syncRes.synced) {
          preHeals.push(syncRes.note || "已自动拉齐云端渠道与排产配置");
        }
        if (preHeals.length > 0) {
          pushItem(
            "cloud_auth_and_config",
            "L1",
            "云端凭证与配置同步",
            "healed",
            `已自动修复：${preHeals.join("；")}`,
            t0,
          );
        } else {
          pushItem(
            "cloud_auth_and_config",
            "L1",
            "云端凭证与配置同步",
            "pass",
            `云端鉴权有效，本地与云端配置一致（驱动 ${effectiveDriver}）`,
            t0,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        pushItem(
          "cloud_auth_and_config",
          "L1",
          "云端凭证与配置同步",
          "fail",
          "云端网关连接或鉴权失败",
          t0,
          { detail: msg.slice(0, 200), hint: "检查后台网关是否在线，或重新登录运营口令刷新凭证。" },
        );
      }
    }
  }

  {
    const t0 = nowFn();
    if (!cloudReachable || !input.cloud) {
      pushItem("cloud_health", "L1", "云端账本与死信探针", "skipped", "云端未连通，已跳过探针", t0);
    } else {
      try {
        const health = await input.cloud.invoke<CloudHealthLite>("admin.systemHealthCheck", {});
        const st = health?.status ?? "green";
        const openDlq = Number(health?.checks?.deadLetters?.metrics?.openCount ?? 0);
        const detailParts = [
          health?.checks?.ledgerReconcile?.summary,
          health?.checks?.taxHeadroom?.summary,
        ].filter(Boolean);
        if (st === "red") {
          pushItem("cloud_health", "L1", "云端账本与死信探针", "fail", `云端健康告警（red · 死信 ${openDlq} 条）`, t0, {
            detail: detailParts.join("；"),
            hint: "请前往「系统配置 → 5. 系统健康巡检与死信队列」查看并处理。",
          });
        } else if (st === "yellow" || openDlq > 0) {
          pushItem("cloud_health", "L1", "云端账本与死信探针", "warn", `云端预警（yellow · 死信 ${openDlq} 条）`, t0, {
            detail: detailParts.join("；"),
            hint: "可正常发件，但建议尽快在系统配置页核查预警原因。",
          });
        } else {
          pushItem("cloud_health", "L1", "云端账本与死信探针", "pass", "云端健康 green，账本与死信正常", t0, {
            detail: detailParts.join("；"),
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/NOT_FOUND|Unknown cloud action/i.test(msg)) {
          pushItem("cloud_health", "L1", "云端账本与死信探针", "skipped", "当前云端版本不含 systemHealthCheck 路由", t0);
        } else {
          pushItem("cloud_health", "L1", "云端账本与死信探针", "warn", "健康探针调用异常", t0, { detail: msg.slice(0, 160) });
        }
      }
    }
  }

  {
    const t0 = nowFn();
    const q = input.queueSnapshot;
    const blockedCount =
      (q?.counts.paused_auth ?? 0) + (q?.counts.paused_captcha ?? 0) + (q?.counts.dead_letter ?? 0);
    if (q && (q.breakerState !== "closed" || blockedCount > 0)) {
      pushItem(
        "workstation_queue",
        "L1",
        "本地 WAL 队列与异常态",
        "warn",
        `队列存在阻断项（${q.breakerState} · 暂停/死信 ${blockedCount} 条）`,
        t0,
        { hint: "排查登录或验证码后，可在右侧栏点「恢复队列」继续执行积压任务。" },
      );
    } else if (input.activeCriticalExceptionCount > 0) {
      pushItem(
        "workstation_queue",
        "L1",
        "本地 WAL 队列与异常态",
        "warn",
        `工作站存在 ${input.activeCriticalExceptionCount} 条未确认高危告警`,
        t0,
        { hint: "请核对右侧栏红色安全拦截卡片后再发件。" },
      );
    } else {
      pushItem(
        "workstation_queue",
        "L1",
        "本地 WAL 队列与异常态",
        "pass",
        `WAL 队列正常（待跑 ${(q?.counts.queued ?? 0) + (q?.counts.retrying ?? 0)} 条，0 阻断）`,
        t0,
      );
    }
  }

  // Q-08: Fetch pending dispatch groups scoped to current doudianShopId via admin.listDoudianDispatchQueue
  const activeShopId = input.getDoudianShopId?.()?.trim() || input.doudianShopId?.trim() || undefined;
  if (cloudReachable && input.cloud) {
    try {
      const queueRes = await input.cloud.invoke<{ groups?: DoudianDispatchGroupItem[] }>(
        "admin.listDoudianDispatchQueue",
        {
          ...(activeShopId ? { doudianShopId: activeShopId } : {}),
          onlyEligibleNow: false,
        },
      );
      if (Array.isArray(queueRes?.groups)) {
        overviewGroups = queueRes.groups.filter(
          (g) => (g.unscheduledPackageCount ?? g.packageCount ?? parseGroupOrderIds(g).length) > 0,
        );
      } else {
        const ov = await input.cloud.invoke<CloudOverviewLite>("admin.overview", {});
        overviewGroups = (ov?.doudianDispatchGroups ?? []).filter((g) => {
          if (activeShopId && g.doudianShopId && g.doudianShopId !== activeShopId) return false;
          return (g.unscheduledPackageCount ?? g.packageCount ?? parseGroupOrderIds(g).length) > 0;
        });
      }
    } catch {
      try {
        const ov = await input.cloud.invoke<CloudOverviewLite>("admin.overview", {});
        overviewGroups = (ov?.doudianDispatchGroups ?? []).filter((g) => {
          if (activeShopId && g.doudianShopId && g.doudianShopId !== activeShopId) return false;
          return (g.unscheduledPackageCount ?? g.packageCount ?? parseGroupOrderIds(g).length) > 0;
        });
      } catch {
        overviewGroups = [];
      }
    }
  }

  // ============================================================================
  // L2 + L3: 抖店登录/滑块风控、地址簿 500 槽位、待发织女 1:1 匹配、退货碰撞
  // S-12: Keep L2-L4 browser checks active whenever egoDriver is used for dispatch
  // ============================================================================
  let doudianSessionOk = false;
  let addressBook: ParsedDoudianAddressBook | null = null;
  let liveRefundedOrderIds: string[] = [];
  const runBrowserChecks = effectiveDriver === "ego_cdp" || input.usesBrowserForDispatch !== false;

  if (!runBrowserChecks) {
    const t0 = nowFn();
    doudianSessionOk = true;
    pushItem("doudian_session", "L2", "抖店会话与风控状态", "pass", "当前使用官方 doudian_openapi 驱动且发件不依赖浏览器", t0);
    pushItem("address_book_capacity", "L3", "抖店地址簿容量与织女匹配", "skipped", "纯 OpenAPI 模式下无需抓取浏览器地址簿", t0);
    pushItem("dispatch_refund_collision", "L3", "待发单退货/售后碰撞核对", "skipped", "纯 OpenAPI 模式下由发件波次直调接口核对", t0);
  } else {
    const t0 = nowFn();
    let healedBrowserNote = "";
    try {
      let probe: Awaited<ReturnType<DoudianEgoCdpDriver["probeSessionAndAddressBook"]>>;
      try {
        probe = await input.egoDriver.probeSessionAndAddressBook();
      } catch (firstErr) {
        if (!isBrowserNetworkHangError(firstErr)) throw firstErr;
        const rec1 = await input.egoDriver.recoverBrowserNetwork({ allowAppRestart: false });
        if (rec1?.recovered) {
          try {
            probe = await input.egoDriver.probeSessionAndAddressBook();
            healedBrowserNote = rec1.detail;
          } catch (secondErr) {
            if (!isBrowserNetworkHangError(secondErr)) throw secondErr;
            const rec2 = await input.egoDriver.recoverBrowserNetwork({ allowAppRestart: true });
            if (!rec2?.recovered) throw secondErr;
            probe = await input.egoDriver.probeSessionAndAddressBook();
            healedBrowserNote = rec2.detail;
          }
        } else {
          const rec2 = await input.egoDriver.recoverBrowserNetwork({ allowAppRestart: true });
          if (!rec2?.recovered) throw firstErr;
          probe = await input.egoDriver.probeSessionAndAddressBook();
          healedBrowserNote = rec2.detail;
        }
      }
      if (probe.authRedirected) {
        pushItem("doudian_session", "L2", "抖店会话与风控状态", "fail", "抖店后台登录已失效", t0, {
          detail: `页面已跳至登录页：${probe.finalUrl}`,
          hint: "请在 ego lite 浏览器中重新扫码登录抖店后台，再点「一键自检」复核。",
        });
      } else if (probe.captchaDetected) {
        pushItem("doudian_session", "L2", "抖店会话与风控状态", "fail", "抖店触发滑块/安全验证", t0, {
          hint: "请在 ego lite 浏览器中人工完成滑块验证，再点「一键自检」复核。",
        });
      } else {
        doudianSessionOk = true;
        addressBook = probe.addressBook;
        if (healedBrowserNote) {
          pushItem("doudian_session", "L2", "抖店会话与风控状态", "healed", `已自动修复假死：${healedBrowserNote}`, t0);
        } else {
          pushItem("doudian_session", "L2", "抖店会话与风控状态", "pass", "ego-browser 在线，抖店登录态有效且无滑块拦截", t0);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pushItem("doudian_session", "L2", "抖店会话与风控状态", "fail", "无法探测抖店会话或 ego-browser 异常", t0, {
        detail: msg.slice(0, 200),
        hint: "自动恢复未成功，请手动重启 ego lite 浏览器或检查工作站日志。",
      });
    }

    // L3a: 地址簿 500 槽位
    {
      const t0 = nowFn();
      if (!doudianSessionOk || !addressBook) {
        pushItem("address_book_capacity", "L3", "抖店地址簿 500 槽余量", "skipped", "抖店会话未就绪，已跳过地址簿检查", t0);
      } else {
        const used = addressBook.normalAddressCount;
        if (used >= 500 || addressBook.addAddressBlockedToday) {
          pushItem(
            "address_book_capacity",
            "L3",
            "抖店地址簿 500 槽余量",
            "fail",
            `地址簿已满或当日新增受限（${used}/500）`,
            t0,
            { hint: "请前往「人员」页执行 3 锁冷降级腾出槽位或切至备店 D2。" },
          );
        } else if (used >= 450) {
          pushItem(
            "address_book_capacity",
            "L3",
            "抖店地址簿 500 槽余量",
            "warn",
            `地址簿逼近上限（${used}/500）`,
            t0,
            { hint: "建议提前清理长期停单织女的旧址。" },
          );
        } else {
          pushItem(
            "address_book_capacity",
            "L3",
            "抖店地址簿 500 槽余量",
            "pass",
            `地址簿槽位充裕（${used}/500，抓取 ${addressBook.addresses.length} 条）`,
            t0,
          );
        }
      }
    }

    // L3b: 待发织女 1:1 地址匹配
    {
      const t0 = nowFn();
      if (!doudianSessionOk || !addressBook) {
        pushItem("dispatch_weaver_aliases", "L3", "待发织女地址 1:1 匹配", "skipped", "抖店地址簿未就绪，已跳过匹配检查", t0);
      } else if (overviewGroups.length === 0) {
        pushItem("dispatch_weaver_aliases", "L3", "待发织女地址 1:1 匹配", "pass", "当前 0 位待发织女，无需地址匹配", t0);
      } else {
        const missing: string[] = [];
        const duplicated: string[] = [];
        const blocked: string[] = [];
        for (const g of overviewGroups) {
          if (g.blockedReason) {
            blocked.push(`${g.weaverNo}(${g.blockedReason})`);
            continue;
          }
          const cnt = countAddressMatches(addressBook, g);
          if (cnt === 0) missing.push(g.doudianAddressAlias || g.weaverNo);
          else if (cnt > 1) duplicated.push(`${g.doudianAddressAlias || g.weaverNo}(${cnt}条)`);
        }
        if (missing.length > 0 || duplicated.length > 0 || blocked.length > 0) {
          const parts: string[] = [];
          if (missing.length) parts.push(`缺失 ${missing.join("、")}`);
          if (duplicated.length) parts.push(`重名 ${duplicated.join("、")}`);
          if (blocked.length) parts.push(`待同步 ${blocked.join("、")}`);
          pushItem(
            "dispatch_weaver_aliases",
            "L3",
            "待发织女地址 1:1 匹配",
            "fail",
            `待发 ${overviewGroups.length} 人中存在地址异常`,
            t0,
            {
              detail: parts.join("；"),
              hint: "请先在「拍板 / 人员」页补录或清理抖店重复地址，防止锁 2 拦停发件。",
            },
          );
        } else {
          pushItem(
            "dispatch_weaver_aliases",
            "L3",
            "待发织女地址 1:1 匹配",
            "pass",
            `全部 ${overviewGroups.length} 位待发织女均在抖店地址簿 1:1 唯一命中`,
            t0,
          );
        }
      }
    }

    // L3c: 待发单退货/售后碰撞核对
    {
      const t0 = nowFn();
      const allPendingOrderIds = [...new Set(overviewGroups.flatMap(parseGroupOrderIds))];
      if (!doudianSessionOk) {
        pushItem("dispatch_refund_collision", "L3", "待发单退货/售后碰撞核对", "skipped", "抖店会话未就绪，已跳过退单核对", t0);
      } else if (allPendingOrderIds.length === 0) {
        pushItem("dispatch_refund_collision", "L3", "待发单退货/售后碰撞核对", "pass", "当前 0 笔待发订单，无退单碰撞风险", t0);
      } else {
        try {
          const af = await input.egoDriver.probeActiveAftersalesFast();
          if (af.authRedirected || af.captchaDetected) {
            pushItem(
              "dispatch_refund_collision",
              "L3",
              "待发单退货/售后碰撞核对",
              "fail",
              af.authRedirected ? "售后页登录已失效" : "售后页弹出安全验证",
              t0,
              { hint: "请在 ego lite 处理登录或滑块后再试。" },
            );
          } else {
            liveRefundedOrderIds = af.activeRefundOrderIds;
            const refSet = new Set(liveRefundedOrderIds);
            const hits = allPendingOrderIds.filter((id) => refSet.has(id));
            if (hits.length > 0) {
              pushItem(
                "dispatch_refund_collision",
                "L3",
                "待发单退货/售后碰撞核对",
                "fail",
                `发现 ${hits.length} 笔待发单在抖店已申请退货/退款`,
                t0,
                {
                  detail: `命中单号：${hits.slice(0, 8).join("、")}`,
                  hint: "请先执行「进单滤退同步」同步最新退单，避免误发已退订单。",
                },
              );
            } else {
              pushItem(
                "dispatch_refund_collision",
                "L3",
                "待发单退货/售后碰撞核对",
                "pass",
                `已核验 ${allPendingOrderIds.length} 笔待发单（对照 ${liveRefundedOrderIds.length} 笔抖店售后），0 笔退货碰撞`,
                t0,
              );
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isAuthOrRisk = /AUTH_EXPIRED|CAPTCHA_REQUIRED|滑块|安全验证|登录已失效/i.test(msg);
          pushItem(
            "dispatch_refund_collision",
            "L3",
            "待发单退货/售后碰撞核对",
            isAuthOrRisk ? "fail" : "warn",
            isAuthOrRisk ? "售后探针触发登录或安全验证" : "售后列表快速抓取失败",
            t0,
            {
              detail: msg.slice(0, 160),
              ...(isAuthOrRisk ? { hint: "请在 ego lite 处理登录或滑块后再重跑自检。" } : {}),
            },
          );
        }
      }
    }
  }

  // ============================================================================
  // L4: 在线寄件页 DOM 契约 & 真单「填单不提交」演练（仅 mode === "full"）
  // ============================================================================
  if (input.mode === "light") {
    const t0 = nowFn();
    pushItem(
      "online_post_full_drill",
      "L4",
      "在线寄件 DOM 契约与真单演练",
      "skipped",
      "开屏自动轻量自检跳过页面填单，点「一键自检」可运行全量真单演练",
      t0,
    );
  } else if (!runBrowserChecks) {
    const t0 = nowFn();
    pushItem("online_post_dom_contract", "L4", "在线寄件页 DOM 契约核对", "skipped", "纯 OpenAPI 模式不操作抖店网页 DOM", t0);
    pushItem("online_post_dry_run", "L4", "真单填单不提交演练", "skipped", "纯 OpenAPI 模式不执行网页填单演练", t0);
  } else if (!doudianSessionOk) {
    const t0 = nowFn();
    pushItem("online_post_dom_contract", "L4", "在线寄件页 DOM 契约核对", "skipped", "抖店会话未就绪，已跳过 DOM 探测", t0);
    pushItem("online_post_dry_run", "L4", "真单填单不提交演练", "skipped", "抖店会话未就绪，已跳过填单演练", t0);
  } else {
    // L4a: DOM 契约核对
    let domOk = true;
    {
      const t0 = nowFn();
      try {
        const domRes = await input.egoDriver.probeOnlinePostDomContract();
        if (!domRes) {
          pushItem("online_post_dom_contract", "L4", "在线寄件页 DOM 契约核对", "skipped", "当前传输层未启用实时 DOM 探测", t0);
        } else if (domRes.authRedirected || domRes.captchaDetected) {
          domOk = false;
          pushItem(
            "online_post_dom_contract",
            "L4",
            "在线寄件页 DOM 契约核对",
            "fail",
            domRes.authRedirected ? "在线寄件页登录已失效" : "在线寄件页弹出安全验证",
            t0,
            { hint: "请在 ego lite 完成登录或验证后重跑全检。" },
          );
        } else if (domRes.missingSelectors.length > 0) {
          domOk = false;
          pushItem(
            "online_post_dom_contract",
            "L4",
            "在线寄件页 DOM 契约核对",
            "fail",
            `缺失 ${domRes.missingSelectors.length} 个核心交互控件（疑似抖店改版）`,
            t0,
            {
              detail: `缺失：${domRes.missingSelectors.join("、")}（命中 ${domRes.foundSelectors.length} 项）`,
              hint: "请更新 doudian-locators.json 或启用 ARIA 自愈后再自动发件。",
            },
          );
        } else {
          pushItem(
            "online_post_dom_contract",
            "L4",
            "在线寄件页 DOM 契约核对",
            "pass",
            `在线寄件页 ${domRes.foundSelectors.length} 个核心控件全部命中（当前可见 ${domRes.visibleRowCount} 行）`,
            t0,
          );
        }
      } catch (err) {
        domOk = false;
        pushItem("online_post_dom_contract", "L4", "在线寄件页 DOM 契约核对", "fail", "在线寄件页 DOM 探测失败", t0, {
          detail: (err instanceof Error ? err.message : String(err)).slice(0, 180),
        });
      }
    }

    // L4b: 真单「填单不提交」演练
    {
      const t0 = nowFn();
      const refundSet = new Set(liveRefundedOrderIds);
      const isRealDoudianOrderId = (id: string) => /^\d{15,22}$/.test(id);
      const eligibleOrders = overviewGroups
        .filter((g) => !g.blockedReason)
        .flatMap((g) => parseGroupOrderIds(g).filter((id) => !refundSet.has(id)).map((orderId) => ({ group: g, orderId })));
      const candidate = eligibleOrders.find((x) => isRealDoudianOrderId(x.orderId));
      const onlyMockSeedOrder = !candidate && eligibleOrders.length > 0 ? eligibleOrders[0]!.orderId : "";

      if (!domOk) {
        pushItem("online_post_dry_run", "L4", "真单填单不提交演练", "skipped", "在线寄件页控件未通过校验，已跳过真单演练", t0);
      } else if (onlyMockSeedOrder) {
        pushItem(
          "online_post_dry_run",
          "L4",
          "真单填单不提交演练",
          "skipped",
          `当前仅有本地演示单号（${onlyMockSeedOrder}），已跳过真实抖店填单演练`,
          t0,
          { hint: "切换至线上 CloudBase 网关并存在真实 19 位抖店待发单时，自动执行真单不提交演练。" },
        );
      } else if (!candidate) {
        pushItem(
          "online_post_dry_run",
          "L4",
          "真单填单不提交演练",
          "skipped",
          "当前无待发单，已跳过填单演练",
          t0,
        );
      } else {
        try {
          const drill = await input.egoDriver.dryRunOnlinePostSingleOrder({
            group: candidate.group,
            orderId: candidate.orderId,
            liveRefundedOrderIds,
          });
          dryRunReadback = {
            orderId: drill.orderId,
            weaverId: drill.weaverId,
            weaverNo: drill.weaverNo,
            doudianAddressAlias: drill.doudianAddressAlias,
            selectedAddressText: drill.selectedAddressText,
            selectedCarrierText: drill.selectedCarrierText,
            estimatedFreightFen: drill.estimatedFreightFen,
            maxFreightFen: drill.maxFreightFen,
            allGatesGreen: drill.allGatesGreen,
            submitted: drill.submitted,
            resetDone: drill.resetDone,
            blockingReasons: drill.blockingReasons,
          };
          if (drill.ok && !drill.submitted) {
            const freightYuan =
              drill.estimatedFreightFen !== null ? `¥${(drill.estimatedFreightFen / 100).toFixed(2)}` : "未知";
            pushItem(
              "online_post_dry_run",
              "L4",
              "真单填单不提交演练",
              "pass",
              `5 锁全绿（单号 ${drill.orderId} · ${drill.selectedCarrierText} · ${freightYuan} · 未提交${drill.resetDone ? "并已重置页面" : ""}）`,
              t0,
            );
          } else {
            pushItem(
              "online_post_dry_run",
              "L4",
              "真单填单不提交演练",
              "fail",
              `演练未通过 5 锁校验（单号 ${drill.orderId}）`,
              t0,
              {
                detail: drill.blockingReasons.join("；") || "填单读回未通过安全断言",
                hint: "请核查发件地址唯一性、快递选项或单包运费上限。",
              },
            );
          }
        } catch (err) {
          pushItem("online_post_dry_run", "L4", "真单填单不提交演练", "fail", "真单演练执行异常", t0, {
            detail: (err instanceof Error ? err.message : String(err)).slice(0, 180),
          });
        }
      }
    }
  }

  const counts: Record<SelfCheckItemStatus, number> = {
    pass: 0,
    healed: 0,
    warn: 0,
    fail: 0,
    skipped: 0,
  };
  for (const it of items) counts[it.status]++;

  const status: SelfCheckOverallStatus = counts.fail > 0 ? "red" : counts.warn > 0 ? "yellow" : "green";
  const summaryParts: string[] = [];
  if (counts.fail > 0) summaryParts.push(`${counts.fail} 项异常`);
  if (counts.warn > 0) summaryParts.push(`${counts.warn} 项预警`);
  if (counts.healed > 0) summaryParts.push(`${counts.healed} 项已自动修复`);
  if (summaryParts.length === 0) summaryParts.push(`${counts.pass} 项全部通过`);

  return {
    mode: input.mode,
    status,
    checkedAt: nowFn(),
    durationMs: Math.max(0, nowFn() - startedAt),
    fromCache: false,
    counts,
    items,
    ...(dryRunReadback ? { dryRunReadback } : {}),
    summaryText: summaryParts.join(" · "),
  };
}
