import { isPrivateOrTunnelHostname } from "../envStage.ts";
import { AUTH_REDIRECT_ALERT_RE, normalizeCarrierCode } from "./extractors.ts";
import { classifyWorkstationFault } from "./faultClassifier.ts";
import type { FourGateAssertionReport, SafeModelRecoveryProposal } from "./types.ts";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const TRUSTED_CLOUDBASE_ENV_IDS: readonly string[] = ["cloud1-d8g0zdtwsc86f0ed8"];

function tryParseUrl(raw: string | undefined): URL | null {
  const clean = String(raw ?? "").trim();
  if (!clean) return null;
  try { return new URL(clean); } catch { return null; }
}

export function redactSensitiveText(raw: string): string {
  return String(raw ?? "")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_JWT]")
    .replace(/\bwxtzrt_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_RT]")
    .replace(/\bwxtz-pair:[A-Za-z0-9_+=/\-]{12,}/g, "[REDACTED_PAIR]")
    .replace(/(?<!\d)((?:\+?86[\s-]?)?)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, "$1$2****$3")
    .replace(/(?:北京|天津|上海|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|广西|西藏|宁夏|新疆)(?:省|市|自治区|壮族自治区|回族自治区|维吾尔自治区)(?:(?!\s+[A-Za-z_]+[:=])[^\n|）)】，,。；;]){4,80}/g, "[REDACTED_ADDR]")
    .replace(/[\u4e00-\u9fa5]{2,6}市\s*[\u4e00-\u9fa5]{1,8}(?:区|县|市|旗)\s*[\u4e00-\u9fa5A-Za-z0-9-]{1,18}(?:街道|镇|乡|大道|路|街|巷|弄|村|社区|小区|花园|广场|大厦|园区)(?:(?!\s+[A-Za-z_]+[:=])[^\n|）)】，,。；;]){0,40}/g, "[REDACTED_ADDR]")
    .replace(/[\u4e00-\u9fa5A-Za-z0-9]{1,18}(?:街道|镇|乡|大道|路|街|巷|弄|村|社区|小区|花园|广场|大厦)\s*[A-Za-z0-9\-\u4e00-\u9fa5]{0,24}(?:号|栋|幢|座|单元|室|楼|组)[^\s,，。；;|）)]{0,12}/g, "[REDACTED_ADDR]");
}

export function isLocalhostEndpointUrl(rawUrl: string): boolean {
  const u = tryParseUrl(rawUrl);
  return Boolean(u && u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname.toLowerCase()));
}

export function isAllowedExternalEndpointUrl(rawUrl: string, opts?: { allowHttpLoopback?: boolean }): boolean {
  const u = tryParseUrl(rawUrl);
  if (!u) return false;
  if (u.protocol === "https:") {
    return Boolean(u.hostname) && !isPrivateOrTunnelHostname(u.hostname);
  }
  if (u.protocol === "http:") {
    return opts?.allowHttpLoopback !== false && LOCAL_HOSTS.has(u.hostname.toLowerCase());
  }
  return false;
}

function extractCloudbaseEnvPrefix(rawUrl: string | undefined): string | null {
  const host = tryParseUrl(rawUrl)?.hostname.toLowerCase();
  if (!host) return null;
  const m =
    /^([a-z0-9-]+?)(?:-\d+)?\.tcloudbaseapp\.com$/.exec(host) ??
    /^([a-z0-9-]+?)(?:-\d+)?\.[a-z0-9-]+\.app\.tcloudbase\.com$/.exec(host) ??
    /^([a-z0-9-]+?)\.service\.tcloudbase\.com$/.exec(host);
  return m?.[1] ?? null;
}

export function isTrustedCloudbaseHostname(hostname: string, extraAllowedHosts?: readonly string[], configuredEndpointUrl?: string): boolean {
  const host = hostname.toLowerCase();
  if (!host) return false;
  if ((extraAllowedHosts ?? []).some((h) => { const c = h.trim().toLowerCase(); return Boolean(c) && c === host; })) return true;
  const envIds = new Set(TRUSTED_CLOUDBASE_ENV_IDS.map((e) => e.toLowerCase()));
  const fromEndpoint = extractCloudbaseEnvPrefix(configuredEndpointUrl);
  if (fromEndpoint) envIds.add(fromEndpoint);
  for (const envId of envIds) {
    if (host === `${envId}.tcloudbaseapp.com` || host === `${envId}.service.tcloudbase.com`) return true;
    const tail = host.slice(envId.length + 1);
    if (host.startsWith(`${envId}-`) && (/^\d+\.tcloudbaseapp\.com$/.test(tail) || /^\d+\.[a-z0-9-]+\.app\.tcloudbase\.com$/.test(tail))) return true;
    if (host.startsWith(`${envId}.`) && /^[a-z0-9-]+\.app\.tcloudbase\.com$/.test(tail)) return true;
  }
  return false;
}

export function isTrustedWorkstationOrigin(
  rawOrigin: string | undefined,
  opts?: { extraAllowedOrigins?: readonly string[]; allowedExtensionIds?: readonly string[]; configuredEndpointUrl?: string },
): boolean {
  const clean = String(rawOrigin ?? "").trim();
  if (!clean) return false;
  const extraOrigins = (opts?.extraAllowedOrigins ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (extraOrigins.includes(clean.toLowerCase())) return true;
  const u = tryParseUrl(clean);
  if (!u) return false;
  if (u.protocol === "http:") return LOCAL_HOSTS.has(u.hostname.toLowerCase());
  if (u.protocol === "https:") {
    const extraHosts = extraOrigins.map((o) => tryParseUrl(o)?.hostname.toLowerCase() ?? o).filter(Boolean);
    return isTrustedCloudbaseHostname(u.hostname, extraHosts, opts?.configuredEndpointUrl);
  }
  if (u.protocol === "chrome-extension:") {
    const extId = u.hostname.toLowerCase();
    return Boolean(extId) && (opts?.allowedExtensionIds ?? []).some((id) => id.trim().toLowerCase() === extId);
  }
  return false;
}

export interface ParsedPairingCode {
  endpointUrl: string; deviceId: string; refreshToken: string; token?: string; expiresAt?: number; refreshExpiresAt?: number;
}

export function encodePairingCode(data: ParsedPairingCode): string {
  const json = JSON.stringify({
    e: data.endpointUrl.trim(), d: data.deviceId.trim(), r: data.refreshToken.trim(),
    ...(data.token ? { t: data.token.trim() } : {}),
    ...(typeof data.expiresAt === "number" ? { x: data.expiresAt } : {}),
    ...(typeof data.refreshExpiresAt === "number" ? { rx: data.refreshExpiresAt } : {}),
  });
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  const b64 = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `wxtz-pair:${b64}`;
}

export function isAuthExpiredError(err: unknown): boolean {
  const { code } = classifyWorkstationFault(err);
  return code === "DOUDIAN_AUTH_EXPIRED" || code === "CLOUD_AUTH_EXPIRED";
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
  if (firstPer.length !== secondPer.length || !firstPer.every((v, i) => v === secondPer[i])) return fail("二次复核期间逐包预估运费发生变动，已中止下单");
  if (first.estimatedFreightFen !== second.estimatedFreightFen) return fail("二次复核期间预估运费发生变动，已中止下单");
  if (second.estimatedFreightFen === null && (secondPer.length === 0 || secondPer.some((v) => !Number.isSafeInteger(v) || v <= 0))) {
    return fail("二次复核期间预估运费发生变动或未出价，已中止下单");
  }
  return { valid: true, reason: "两次快照 5 重数学硬锁完全一致" };
}

export interface PageCaptureOverflowInput {
  endpoint: string; totalReported: number; capturedCount: number; pageSizeObserved?: number;
  maxPages: number; truncated: boolean; stopReason?: string; softOverflowThreshold?: number;
}
export interface PageCaptureOverflowVerdict {
  overflow: boolean; recommendedMode: "page_json" | "scheduled_csv"; reason?: string; utilizationPct: number;
}
export function evaluatePageCaptureOverflow(input: PageCaptureOverflowInput): PageCaptureOverflowVerdict {
  const threshold = Math.max(1, Math.floor(input.softOverflowThreshold ?? 800));
  const totalReported = Math.max(0, Math.floor(Number(input.totalReported) || 0));
  const capturedCount = Math.max(0, Math.floor(Number(input.capturedCount) || 0));
  const effectiveCount = input.stopReason === "watermark_reached" && !input.truncated ? capturedCount : Math.max(capturedCount, totalReported);
  const utilizationPct = Math.min(100, Math.round((effectiveCount / threshold) * 100));
  const over = (reason: string): PageCaptureOverflowVerdict => ({ overflow: true, recommendedMode: "scheduled_csv", reason, utilizationPct });

  if (input.truncated) return over(`${input.endpoint} 分页抓取未完成（已抓 ${capturedCount}/${totalReported || "?"}，${input.stopReason ?? "truncated"}）`);
  if (input.stopReason === "max_pages_reached") return over(`${input.endpoint} 达到最大翻页上限 ${input.maxPages} 页（已抓 ${capturedCount} 条）`);
  if (input.stopReason !== "watermark_reached" && totalReported > threshold) return over(`${input.endpoint} 在列总量 ${totalReported} 超过页面直抓阈值 ${threshold}`);
  if (capturedCount >= threshold) return over(`${input.endpoint} 单次抓取增量 ${capturedCount} 条达到定时导表切换阈值 ${threshold}`);
  return { overflow: false, recommendedMode: "page_json", utilizationPct };
}

export type EscalationDecision =
  | { route: "proceed_submit" }
  | { route: "retry_after_l0_action"; action: "close_benign_popup" | "switch_carrier"; value: string }
  | { route: "escalate_l3"; kind: "captcha" | "auth_expired" | "refund_blocked" | "freight_over_limit" | "dispatch_blocked"; severity: "critical" | "warn"; title: string; detail: string; pauseWave: boolean; suggestedFreightFen?: number };

export function decideDispatchRecovery(input: {
  report: FourGateAssertionReport; weaverAlias: string; primaryCarrier: string; fallbackCarrier: string;
  maxFreightFen: number; l1MinConfidence: number; modelProposal?: SafeModelRecoveryProposal | null;
}): EscalationDecision {
  const { report } = input;
  const l3 = (
    kind: Extract<EscalationDecision, { route: "escalate_l3" }>["kind"], severity: "critical" | "warn",
    title: string, detail: string, pauseWave = false, suggestedFreightFen?: number,
  ): EscalationDecision => ({ route: "escalate_l3", kind, severity, title, detail, pauseWave, ...(suggestedFreightFen !== undefined ? { suggestedFreightFen } : {}) });

  const authAlert = report.blockingAlerts.find((a) => {
    if (AUTH_REDIRECT_ALERT_RE.test(a)) return true;
    const fc = classifyWorkstationFault(a).code;
    return fc === "DOUDIAN_AUTH_EXPIRED" || fc === "CLOUD_AUTH_EXPIRED";
  });
  if (authAlert) return l3("auth_expired", "critical", "抖店或后台登录已失效，自动发件已暂停", `页面提示「${authAlert.slice(0, 60)}」，请重新登录后再点恢复。`, true);
  const captchaAlert = report.blockingAlerts.find((a) => {
    if (/验证码|滑块|安全验证|锁死/.test(a)) return true;
    const fc = classifyWorkstationFault(a).code;
    return fc === "DOUDIAN_RISK_CHALLENGE" || fc === "DOUDIAN_RATE_LIMITED";
  });
  if (captchaAlert) return l3("captcha", "critical", "抖店弹出安全验证，自动发件已暂停", `页面提示「${captchaAlert.slice(0, 60)}」，请在左侧手动划完后点「继续自动跑」。`, true);
  if (report.refundedOrderIds.length > 0) return l3("refund_blocked", "critical", `已拦停退货/退款单发件（${input.weaverAlias}）`, `订单 ${report.refundedOrderIds.join("、")} 已申请退货或退款，系统已强制拦截不发货，防货财两空。`);
  if (report.allGreen) return { route: "proceed_submit" };

  const prop = input.modelProposal;
  if (prop && prop.confidence >= input.l1MinConfidence) {
    if (prop.action === "close_benign_popup" && prop.buttonText.trim()) return { route: "retry_after_l0_action", action: "close_benign_popup", value: prop.buttonText.trim() };
    if (prop.action === "switch_carrier") {
      const propCode = normalizeCarrierCode(prop.carrierName);
      const matched = propCode ? [input.primaryCarrier, input.fallbackCarrier].map((c) => c.trim()).find((c) => Boolean(c) && normalizeCarrierCode(c) === propCode) : undefined;
      if (matched) return { route: "retry_after_l0_action", action: "switch_carrier", value: matched };
    }
  }

  const freightGate = report.gates.find((g) => g.id === "freight_and_clean");
  const effectiveSingleFen = report.maxSinglePackageFreightFen ?? report.estimatedFreightFen;
  if (report.gates.filter((g) => g.id !== "freight_and_clean").every((g) => g.passed) && freightGate && !freightGate.passed && effectiveSingleFen !== null && effectiveSingleFen > input.maxFreightFen && report.blockingAlerts.length === 0) {
    return l3("freight_over_limit", "warn", `${input.weaverAlias} 单包运费 ¥${(effectiveSingleFen / 100).toFixed(2)} 超过上限 ¥${(input.maxFreightFen / 100).toFixed(2)}`, `当前所选「${report.selectedCarrierText || "快递"}」单包报价偏高（总报价 ¥${((report.estimatedFreightFen ?? effectiveSingleFen) / 100).toFixed(2)}），已先跳过此人继续发后面织女；你可拍板放行或跳过。`, false, effectiveSingleFen);
  }

  const firstFail = report.gates.find((g) => !g.passed);
  return l3("dispatch_blocked", "warn", `${input.weaverAlias} 发件被安全锁拦下`, firstFail ? `${firstFail.label}：${firstFail.detail}` : "未通过下单前 5 重安全校验，已自动跳过此人。");
}
