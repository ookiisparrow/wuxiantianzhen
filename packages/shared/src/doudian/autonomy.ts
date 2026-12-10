import { AUTH_REDIRECT_ALERT_RE, formatCstHm, normalizeCarrierCode } from "./extractors.ts";
import type { FourGateAssertionReport, PageCompletenessSignals, SafeModelRecoveryProposal } from "./types.ts";

export function redactSensitiveText(raw: string): string {
  return String(raw ?? "")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_JWT]")
    .replace(/\bwxtzrt_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_RT]")
    .replace(/\bwxtz-pair:[A-Za-z0-9_+=/\-]{12,}/g, "[REDACTED_PAIR]")
    .replace(/(?<!\d)((?:\+?86[\s-]?)?)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, "$1$2****$3")
    .replace(/(?:北京|天津|上海|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|广西|西藏|宁夏|新疆)(?:省|市|自治区|壮族自治区|回族自治区|维吾尔自治区)(?:(?!\s+[A-Za-z_]+[:=])[^\n|）)】，,。；;]){4,80}/g, "[REDACTED_ADDR]")
    .replace(/[\u4e00-\u9fa5A-Za-z0-9]{1,18}(?:街道|镇|乡|大道|路|街|巷|弄|村|社区|小区|花园|广场|大厦)\s*[A-Za-z0-9\-\u4e00-\u9fa5]{0,24}(?:号|栋|幢|座|单元|室|楼|组)[^\s,，。；;|）)]{0,12}/g, "[REDACTED_ADDR]");
}

export function isAllowedExternalEndpointUrl(rawUrl: string): boolean {
  const clean = String(rawUrl ?? "").trim();
  if (!clean) return false;
  try {
    const u = new URL(clean);
    if (u.protocol === "https:") return Boolean(u.hostname);
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isLocalhostEndpointUrl(rawUrl: string): boolean {
  const clean = String(rawUrl ?? "").trim();
  if (!clean) return false;
  try {
    const u = new URL(clean);
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export const TRUSTED_CLOUDBASE_ENV_IDS: readonly string[] = ["gengduomi-d2gx44r3jda1fb1c4"];

function extractCloudbaseEnvPrefix(rawUrl: string | undefined): string | null {
  const clean = String(rawUrl ?? "").trim();
  if (!clean) return null;
  try {
    const u = new URL(clean);
    const host = u.hostname.toLowerCase();
    const mApp = /^([a-z0-9-]+?)(?:-\d+)?\.tcloudbaseapp\.com$/.exec(host);
    if (mApp?.[1]) return mApp[1];
    const mRegionalApp = /^([a-z0-9-]+?)(?:-\d+)?\.[a-z0-9-]+\.app\.tcloudbase\.com$/.exec(host);
    if (mRegionalApp?.[1]) return mRegionalApp[1];
    const mSvc = /^([a-z0-9-]+?)\.service\.tcloudbase\.com$/.exec(host);
    return mSvc?.[1] ?? null;
  } catch {
    return null;
  }
}

export function isTrustedCloudbaseHostname(
  hostname: string,
  extraAllowedHosts?: readonly string[],
  configuredEndpointUrl?: string,
): boolean {
  const host = hostname.toLowerCase();
  const extraSet = new Set((extraAllowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean));
  if (extraSet.has(host)) return true;

  const envIds = new Set(TRUSTED_CLOUDBASE_ENV_IDS.map((e) => e.toLowerCase()));
  const fromEndpoint = extractCloudbaseEnvPrefix(configuredEndpointUrl);
  if (fromEndpoint) envIds.add(fromEndpoint);

  for (const envId of envIds) {
    if (host === `${envId}.tcloudbaseapp.com` || host === `${envId}.service.tcloudbase.com`) return true;
    if (host.startsWith(`${envId}-`) && /^\d+\.tcloudbaseapp\.com$/.test(host.slice(envId.length + 1))) return true;
    if (host.startsWith(`${envId}.`) && /^[a-z0-9-]+\.app\.tcloudbase\.com$/.test(host.slice(envId.length + 1))) return true;
    if (host.startsWith(`${envId}-`) && /^\d+\.[a-z0-9-]+\.app\.tcloudbase\.com$/.test(host.slice(envId.length + 1))) return true;
  }
  return false;
}

export function isAllowedAdminBridgeTabUrl(
  rawUrl: string | undefined,
  opts?: { extraAllowedHosts?: readonly string[]; configuredEndpointUrl?: string },
): boolean {
  const clean = String(rawUrl ?? "").trim();
  if (!clean) return false;
  try {
    const u = new URL(clean);
    if (u.protocol === "https:") {
      return isTrustedCloudbaseHostname(u.hostname, opts?.extraAllowedHosts, opts?.configuredEndpointUrl);
    }
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isTrustedWorkstationOrigin(
  rawOrigin: string | undefined,
  opts?: { extraAllowedOrigins?: readonly string[]; allowedExtensionIds?: readonly string[]; configuredEndpointUrl?: string },
): boolean {
  const clean = String(rawOrigin ?? "").trim();
  if (!clean) return false;
  const extraOrigins = (opts?.extraAllowedOrigins ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (extraOrigins.includes(clean.toLowerCase())) return true;
  try {
    const u = new URL(clean);
    if (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname.toLowerCase())) {
      return true;
    }
    if (u.protocol === "https:") {
      const extraHosts = extraOrigins
        .map((o) => {
          try {
            return new URL(o).hostname.toLowerCase();
          } catch {
            return o.toLowerCase();
          }
        })
        .filter(Boolean);
      return isTrustedCloudbaseHostname(u.hostname, extraHosts, opts?.configuredEndpointUrl);
    }
    if (u.protocol === "chrome-extension:") {
      const allowedExts = new Set((opts?.allowedExtensionIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean));
      return allowedExts.has(u.hostname.toLowerCase());
    }
    return false;
  } catch {
    return false;
  }
}

export function formatEndpointShortLabel(rawUrl: string): string {
  const clean = String(rawUrl ?? "").trim();
  if (!clean) return "未配置后台";
  if (isLocalhostEndpointUrl(clean)) return "本机联调后台";
  try {
    const u = new URL(clean);
    if (/\.tcloudbase\.com$/i.test(u.hostname)) return "正式云端后台";
    return u.hostname;
  } catch {
    return "自定义后台";
  }
}

export function stripInternalErrorPrefix(raw: string): string {
  return String(raw ?? "")
    .replace(/^(?:AUTH_EXPIRED|UNAUTHORIZED|FORBIDDEN|NOT_FOUND|HTTP_\d+)\s*[:：]\s*/i, "")
    .replace(/^\[(?:AUTH_EXPIRED|UNAUTHORIZED|FORBIDDEN|NOT_FOUND|ERROR|HTTP_\d+)\]\s*/i, "")
    .trim();
}

export function formatNextScheduleLabel(
  dispatchTimeCst: string,
  reconcileTimeCst: string,
  nowMs: number = Date.now(),
): string {
  const hm = formatCstHm(nowMs);
  if (hm < reconcileTimeCst) return `下次早盘 今日 ${reconcileTimeCst}`;
  if (hm < dispatchTimeCst) return `下次发件 今日 ${dispatchTimeCst}`;
  return `下次定时 明日 ${reconcileTimeCst}`;
}

export interface ParsedPairingCode {
  endpointUrl: string;
  deviceId: string;
  refreshToken: string;
  token?: string;
  expiresAt?: number;
  refreshExpiresAt?: number;
}

export function encodePairingCode(data: ParsedPairingCode): string {
  const json = JSON.stringify({
    e: data.endpointUrl.trim(),
    d: data.deviceId.trim(),
    r: data.refreshToken.trim(),
    ...(data.token ? { t: data.token.trim() } : {}),
    ...(typeof data.expiresAt === "number" ? { x: data.expiresAt } : {}),
    ...(typeof data.refreshExpiresAt === "number" ? { rx: data.refreshExpiresAt } : {}),
  });
  const b64 = typeof btoa === "function"
    ? btoa(unescape(encodeURIComponent(json))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
    : Buffer.from(json, "utf8").toString("base64url");
  return `wxtz-pair:${b64}`;
}

export function parsePairingCode(raw: string): ParsedPairingCode | null {
  const clean = String(raw ?? "").trim();
  if (!clean.startsWith("wxtz-pair:")) return null;
  const payload = clean.slice("wxtz-pair:".length).trim();
  if (payload.length < 16 || payload.length > 4096) return null;
  try {
    const b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const jsonText = typeof atob === "function"
      ? decodeURIComponent(escape(atob(padded)))
      : Buffer.from(padded, "base64").toString("utf8");
    const obj = JSON.parse(jsonText) as Record<string, unknown>;
    const endpointUrl = typeof obj.e === "string" ? obj.e.trim() : typeof obj.endpointUrl === "string" ? obj.endpointUrl.trim() : "";
    const deviceId = typeof obj.d === "string" ? obj.d.trim() : typeof obj.deviceId === "string" ? obj.deviceId.trim() : "";
    const refreshToken = typeof obj.r === "string" ? obj.r.trim() : typeof obj.refreshToken === "string" ? obj.refreshToken.trim() : "";
    const token = typeof obj.t === "string" ? obj.t.trim() : typeof obj.token === "string" ? obj.token.trim() : "";
    const expiresAt = typeof obj.x === "number" && Number.isFinite(obj.x) ? obj.x : typeof obj.expiresAt === "number" && Number.isFinite(obj.expiresAt) ? obj.expiresAt : undefined;
    const refreshExpiresAt = typeof obj.rx === "number" && Number.isFinite(obj.rx) ? obj.rx : typeof obj.refreshExpiresAt === "number" && Number.isFinite(obj.refreshExpiresAt) ? obj.refreshExpiresAt : undefined;
    if (!isAllowedExternalEndpointUrl(endpointUrl) || !/^dev_[a-f0-9]{8,32}$/.test(deviceId) || refreshToken.length < 16) return null;
    return {
      endpointUrl,
      deviceId,
      refreshToken,
      ...(token ? { token } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(refreshExpiresAt !== undefined ? { refreshExpiresAt } : {}),
    };
  } catch {
    return null;
  }
}

/** Decodes JWT `exp` (epoch-seconds or epoch-ms) to epoch ms (`S6-12`). */
export function decodeJwtExpMs(token: string | undefined): number | null {
  const parts = String(token ?? "").trim().split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const { exp } = JSON.parse(typeof atob === "function" ? atob(padded) : Buffer.from(padded, "base64").toString("utf8")) as { exp?: unknown };
    return typeof exp === "number" && Number.isFinite(exp) && exp > 0 ? (exp >= 1e12 ? exp : exp * 1000) : null;
  } catch {
    return null;
  }
}

export function isTokenExpiringSoon(expiresAtMs: number | null | undefined, minHeadroomMs = 30 * 60_000, nowMs: number = Date.now()): boolean {
  return typeof expiresAtMs === "number" && Number.isFinite(expiresAtMs) && expiresAtMs - nowMs < minHeadroomMs;
}

export function isAuthExpiredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /UNAUTHORIZED|AUTH_EXPIRED|TOKEN_EXPIRED|HTTP_401|HTTP_403|未登录|登录已过期|登录失效|令牌已过期|凭证失效|重新登录|跳转登录/i.test(msg);
}

export function validateDoubleSnapshotEqual(first: FourGateAssertionReport, second: FourGateAssertionReport): { valid: boolean; reason: string } {
  const fail = (reason: string) => ({ valid: false, reason });
  if (!first.allGreen || !second.allGreen) return fail("至少一次校验未全绿，已阻止提交");
  if (first.refundedOrderIds.length > 0 || second.refundedOrderIds.length > 0) return fail("检测到退货/退款订单，严禁发货");
  if (first.blockingAlerts.length > 0 || second.blockingAlerts.length > 0) return fail("检测到页面异常或风控弹窗，已阻止提交");
  const sortIds = (ids: readonly string[]) => [...ids].sort().join(",");
  if (sortIds(first.matchedOrderIds) !== sortIds(second.matchedOrderIds)) return fail("二次复核期间选中订单发生变化，已中止下单");
  if (first.matchedAddressText.trim() !== second.matchedAddressText.trim() || !second.matchedAddressText.trim()) return fail("二次复核期间发件地址发生变化或为空，已中止下单");
  if (first.selectedCarrierText.trim() !== second.selectedCarrierText.trim() || !second.selectedCarrierText.trim()) return fail("二次复核期间所选快递商发生变化，已中止下单");
  const firstPer = first.perPackageFreightFen ?? [];
  const secondPer = second.perPackageFreightFen ?? [];
  const perEqual = firstPer.length === secondPer.length && firstPer.every((v, i) => v === secondPer[i]);
  if (!perEqual) return fail("二次复核期间逐包预估运费发生变动，已中止下单");
  if (first.estimatedFreightFen !== second.estimatedFreightFen) return fail("二次复核期间预估运费发生变动，已中止下单");
  if (second.estimatedFreightFen === null) {
    if (
      secondPer.length === 0 ||
      secondPer.length !== first.matchedOrderIds.length ||
      secondPer.some((v) => !Number.isSafeInteger(v) || v <= 0)
    ) {
      return fail("二次复核期间预估运费发生变动或未出价，已中止下单");
    }
  }
  return { valid: true, reason: "两次快照 5 重数学硬锁完全一致" };
}

export function verifyPageCompletenessForZeroRefund(
  scrapedRefundCount: number,
  signals: PageCompletenessSignals,
): { canCommit: boolean; confirmZeroRefundsToday: boolean; blockReason?: string } {
  const block = (blockReason: string) => ({ canCommit: false, confirmZeroRefundsToday: false, blockReason });
  if (signals.blockingAlerts.length > 0) return block(`售后页出现风控或异常弹窗（${signals.blockingAlerts[0]}），已暂停入库以防漏拦退单`);
  if (signals.truncatedByMaxPages) return block(`售后退单超过自动翻页上限或翻页未生效（已读 ${signals.pagesScraped ?? "?"} 页仍有近期退单未读），已中止自动入库防漏拦退单，请改用底部表格兜底`);
  if ((signals.unrecognizedStatusCount ?? 0) > 0) {
    return block(`售后页存在 ${signals.unrecognizedStatusCount} 条无法识别状态的记录（可能页面改版），已中止自动入库防漏拦退单，请核对售后页或改用底部表格兜底`);
  }
  if (scrapedRefundCount > 0) return { canCommit: true, confirmZeroRefundsToday: false };
  if (signals.explicitEmptyStateVisible || signals.tableHeaderPresent) return { canCommit: true, confirmZeroRefundsToday: true };
  return block("售后页尚未完整渲染出表头或「暂无数据」提示，拒绝盲目按 0 退单入库");
}

export function shouldContinuePagination(input: {
  pageIndex: number;
  maxPages: number;
  hasNextButton: boolean;
  blockingAlerts: readonly string[];
  nextPageChanged: boolean;
  reachedLookbackCutoff?: boolean;
}): {
  continueLoop: boolean;
  truncatedByMaxPages: boolean;
  stopReason: "continue" | "blocking_alert" | "no_next_page" | "lookback_cutoff" | "max_pages_reached" | "page_unchanged";
} {
  const stop = (stopReason: "blocking_alert" | "no_next_page" | "lookback_cutoff" | "max_pages_reached" | "page_unchanged", truncatedByMaxPages = false) =>
    ({ continueLoop: false, truncatedByMaxPages, stopReason });
  if (input.blockingAlerts.length > 0) return stop("blocking_alert");
  if (!input.hasNextButton) return stop("no_next_page");
  if (input.reachedLookbackCutoff) return stop("lookback_cutoff");
  if (!input.nextPageChanged) return stop("page_unchanged", true);
  if (input.pageIndex >= Math.max(1, input.maxPages)) return stop("max_pages_reached", true);
  return { continueLoop: true, truncatedByMaxPages: false, stopReason: "continue" };
}

export interface PageCaptureOverflowInput {
  endpoint: string;
  totalReported: number;
  capturedCount: number;
  pageSizeObserved?: number;
  maxPages: number;
  truncated: boolean;
  stopReason?: string;
  softOverflowThreshold?: number;
}

export interface PageCaptureOverflowVerdict {
  overflow: boolean;
  recommendedMode: "page_json" | "scheduled_csv";
  reason?: string;
  utilizationPct: number;
}

/** Evaluates whether passive page-JSON capture is approaching or exceeding its safe throughput ceiling and should suggest scheduled CSV export. */
export function evaluatePageCaptureOverflow(input: PageCaptureOverflowInput): PageCaptureOverflowVerdict {
  const threshold = Math.max(1, Math.floor(input.softOverflowThreshold ?? 800));
  const totalReported = Math.max(0, Math.floor(Number(input.totalReported) || 0));
  const capturedCount = Math.max(0, Math.floor(Number(input.capturedCount) || 0));
  const effectiveCount =
    input.stopReason === "watermark_reached" && !input.truncated
      ? capturedCount
      : Math.max(capturedCount, totalReported);
  const utilizationPct = Math.min(100, Math.round((effectiveCount / threshold) * 100));

  if (input.truncated) {
    return {
      overflow: true,
      recommendedMode: "scheduled_csv",
      reason: `${input.endpoint} 分页抓取未完成（已抓 ${capturedCount}/${totalReported || "?"}，${input.stopReason ?? "truncated"}）`,
      utilizationPct,
    };
  }
  if (input.stopReason === "max_pages_reached") {
    return {
      overflow: true,
      recommendedMode: "scheduled_csv",
      reason: `${input.endpoint} 达到最大翻页上限 ${input.maxPages} 页（已抓 ${capturedCount} 条）`,
      utilizationPct,
    };
  }
  if (input.stopReason !== "watermark_reached" && totalReported > threshold) {
    return {
      overflow: true,
      recommendedMode: "scheduled_csv",
      reason: `${input.endpoint} 在列总量 ${totalReported} 超过页面直抓阈值 ${threshold}`,
      utilizationPct,
    };
  }
  if (capturedCount >= threshold) {
    return {
      overflow: true,
      recommendedMode: "scheduled_csv",
      reason: `${input.endpoint} 单次抓取增量 ${capturedCount} 条达到定时导表切换阈值 ${threshold}`,
      utilizationPct,
    };
  }
  return {
    overflow: false,
    recommendedMode: "page_json",
    utilizationPct,
  };
}

export function computeHumanPaceDelayMs(minMs = 4000, maxMs = 9000, rng: () => number = Math.random): number {
  const lo = Math.max(1500, Math.min(minMs, maxMs));
  return Math.round(lo + (Math.max(lo, maxMs) - lo) * Math.min(1, Math.max(0, rng())));
}

export function shouldTripCircuitBreaker(consecutiveFailures: number, limit = 2): boolean {
  return consecutiveFailures >= Math.max(1, limit);
}

export type EscalationDecision =
  | { route: "proceed_submit" }
  | { route: "retry_after_l0_action"; action: "close_benign_popup" | "switch_carrier"; value: string }
  | {
      route: "escalate_l3";
      kind: "captcha" | "auth_expired" | "refund_blocked" | "freight_over_limit" | "dispatch_blocked";
      severity: "critical" | "warn";
      title: string;
      detail: string;
      pauseWave: boolean;
      suggestedFreightFen?: number;
    };

export function decideDispatchRecovery(input: {
  report: FourGateAssertionReport;
  weaverAlias: string;
  primaryCarrier: string;
  fallbackCarrier: string;
  maxFreightFen: number;
  l1MinConfidence: number;
  modelProposal?: SafeModelRecoveryProposal | null;
}): EscalationDecision {
  const { report } = input;
  const l3 = (
    kind: Extract<EscalationDecision, { route: "escalate_l3" }>["kind"],
    severity: "critical" | "warn",
    title: string,
    detail: string,
    pauseWave = false,
    suggestedFreightFen?: number,
  ): EscalationDecision => ({ route: "escalate_l3", kind, severity, title, detail, pauseWave, ...(suggestedFreightFen !== undefined ? { suggestedFreightFen } : {}) });

  const authAlert = report.blockingAlerts.find((a) => AUTH_REDIRECT_ALERT_RE.test(a));
  if (authAlert) return l3("auth_expired", "critical", "抖店或后台登录已失效，自动发件已暂停", `页面提示「${authAlert.slice(0, 60)}」，请重新登录后再点恢复。`, true);
  const captchaAlert = report.blockingAlerts.find((a) => /验证码|滑块|安全验证|锁死/.test(a));
  if (captchaAlert) return l3("captcha", "critical", "抖店弹出安全验证，自动发件已暂停", `页面提示「${captchaAlert.slice(0, 60)}」，请在左侧手动划完后点「继续自动跑」。`, true);
  if (report.refundedOrderIds.length > 0) {
    return l3("refund_blocked", "critical", `已拦停退货/退款单发件（${input.weaverAlias}）`, `订单 ${report.refundedOrderIds.join("、")} 已申请退货或退款，系统已强制拦截不发货，防货财两空。`);
  }
  if (report.allGreen) return { route: "proceed_submit" };

  const prop = input.modelProposal;
  if (prop && prop.confidence >= input.l1MinConfidence) {
    if (prop.action === "close_benign_popup" && prop.buttonText.trim()) {
      return { route: "retry_after_l0_action", action: "close_benign_popup", value: prop.buttonText.trim() };
    }
    if (prop.action === "switch_carrier") {
      const propCode = normalizeCarrierCode(prop.carrierName);
      const matched = propCode
        ? [input.primaryCarrier, input.fallbackCarrier].map((c) => c.trim()).find((c) => Boolean(c) && normalizeCarrierCode(c) === propCode)
        : undefined;
      if (matched) return { route: "retry_after_l0_action", action: "switch_carrier", value: matched };
    }
  }

  const freightGate = report.gates.find((g) => g.id === "freight_and_clean");
  const effectiveSingleFen = report.maxSinglePackageFreightFen ?? report.estimatedFreightFen;
  if (
    report.gates.filter((g) => g.id !== "freight_and_clean").every((g) => g.passed) &&
    freightGate &&
    !freightGate.passed &&
    effectiveSingleFen !== null &&
    effectiveSingleFen > input.maxFreightFen &&
    report.blockingAlerts.length === 0
  ) {
    return l3(
      "freight_over_limit",
      "warn",
      `${input.weaverAlias} 单包运费 ¥${(effectiveSingleFen / 100).toFixed(2)} 超过上限 ¥${(input.maxFreightFen / 100).toFixed(2)}`,
      `当前所选「${report.selectedCarrierText || "快递"}」单包报价偏高（总报价 ¥${((report.estimatedFreightFen ?? effectiveSingleFen) / 100).toFixed(2)}），已先跳过此人继续发后面织女；你可拍板放行或跳过。`,
      false,
      effectiveSingleFen,
    );
  }

  const firstFail = report.gates.find((g) => !g.passed);
  return l3(
    "dispatch_blocked",
    "warn",
    `${input.weaverAlias} 发件被安全锁拦下`,
    firstFail ? `${firstFail.label}：${firstFail.detail}` : "未通过下单前 5 重安全校验，已自动跳过此人。",
  );
}

export async function querySafeRecoveryModel(params: {
  url: string;
  apiKey?: string;
  layer: "L1" | "L2";
  pageKind: string;
  failedGates: Array<{ id: string; detail: string }>;
  visibleAlerts: string[];
  allowedCarriers: string[];
  timeoutMs?: number;
}): Promise<SafeModelRecoveryProposal | null> {
  const cleanUrl = params.url.trim();
  if (!cleanUrl || !isAllowedExternalEndpointUrl(cleanUrl)) return null;
  try {
    const res = await fetch(cleanUrl, {
      method: "POST",
      signal: AbortSignal.timeout(params.timeoutMs ?? (params.layer === "L1" ? 3500 : 8500)),
      headers: { "Content-Type": "application/json", ...(params.apiKey?.trim() ? { Authorization: `Bearer ${params.apiKey.trim()}` } : {}) },
      body: JSON.stringify({
        layer: params.layer,
        pageKind: params.pageKind,
        allowedActions: ["close_benign_popup", "switch_carrier", "escalate_human"],
        allowedCarriers: params.allowedCarriers,
        failedGates: params.failedGates.map((g) => ({ id: g.id, detail: redactSensitiveText(g.detail) })),
        visibleAlerts: params.visibleAlerts.map(redactSensitiveText),
      }),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown> | null;
    if (!body || typeof body.confidence !== "number") return null;
    const reason = String(body.reason ?? "");
    if (body.action === "close_benign_popup" && typeof body.buttonText === "string") return { action: "close_benign_popup", buttonText: body.buttonText, confidence: body.confidence, reason };
    if (body.action === "switch_carrier" && typeof body.carrierName === "string") return { action: "switch_carrier", carrierName: body.carrierName, confidence: body.confidence, reason };
    return null;
  } catch {
    return null;
  }
}
