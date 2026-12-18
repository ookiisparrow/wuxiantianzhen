import { AppError, ERROR_CODES } from "../errors.ts";
import { DOUDIAN_BIZ_CODE_FIELD_RE_SRC } from "./bizCode.ts";
import {
  DOUDIAN_CAPTCHA_BIZ_CODE,
  DOUDIAN_DECISION_REASON_RE_SRC,
  DOUDIAN_OPENAPI_AUTH_CODE_ALT_SRC,
  DOUDIAN_RISK_BIZ_CODE_ALT_SRC,
  DOUDIAN_VERIFY_MARKERS_RE_SRC,
  DOUDIAN_WEB_AUTH_CODE_ALT_SRC,
} from "./riskTokens.ts";

export type WorkstationFaultCode =
  | "DOUDIAN_AUTH_EXPIRED"
  | "DOUDIAN_RISK_CHALLENGE"
  | "DOUDIAN_RATE_LIMITED"
  | "CLOUD_AUTH_EXPIRED"
  | "CDP_BROWSER_DISCONNECTED"
  | "CDP_EVAL_TIMEOUT"
  | "WRITE_FIREWALL_BLOCKED"
  | "WORKSTATION_BUSY"
  | "ABORTED"
  | "BIZ_VALIDATION"
  | "TRANSIENT_OR_UNKNOWN";

const VALID_FAULT_CODES: ReadonlySet<WorkstationFaultCode> = new Set([
  "DOUDIAN_AUTH_EXPIRED",
  "DOUDIAN_RISK_CHALLENGE",
  "DOUDIAN_RATE_LIMITED",
  "CLOUD_AUTH_EXPIRED",
  "CDP_BROWSER_DISCONNECTED",
  "CDP_EVAL_TIMEOUT",
  "WRITE_FIREWALL_BLOCKED",
  "WORKSTATION_BUSY",
  "ABORTED",
  "BIZ_VALIDATION",
  "TRANSIENT_OR_UNKNOWN",
]);

export class WorkstationFaultError extends Error {
  readonly faultCode: WorkstationFaultCode;
  readonly authScope?: "doudian" | "cloud";

  constructor(faultCode: WorkstationFaultCode, message: string, opts?: { authScope?: "doudian" | "cloud" }) {
    super(message);
    this.name = "WorkstationFaultError";
    this.faultCode = faultCode;
    if (opts?.authScope) this.authScope = opts.authScope;
  }
}

const BUSY_FAULT_RE = /WORKSTATION_BUSY|工作站正忙/i;
const EXPLICIT_CAPTCHA_PREFIX_RE = /^\s*CAPTCHA_REQUIRED:/i;
const EXPLICIT_TIMEOUT_ERROR_RE = /due to timeout/i;
const ABORT_FAULT_RE = /(?:^|\b)ABORTED(?:_BEFORE_SUBMIT)?\s*:|紧急急停已触发|收到停止指令/i;
const FIREWALL_FAULT_RE = /LIVE_DOUDIAN_WRITE_BLOCKED|CLOUD_ENDPOINT_CHANGED_MID_RUN/i;
const SERIALIZED_BIZ_VALIDATION_RE = /^\s*\[(?:VALIDATION_ERROR|INVALID_AMOUNT|INVALID_STATE_TRANSITION)\]/;
const SERIALIZED_CLOUD_NON_AUTH_ERR_RE = /^\s*\[(?:EXTERNAL_GATEWAY_ERROR|CAS_CONFLICT|NOT_FOUND|CLOUD_ERR|DUPLICATE_IDEMPOTENCY_KEY)\]/;
const BIZ_VALIDATION_FAULT_RE = /建品前置校验拦截|违禁|禁用词|合规红线|低于成本底线|低于 BOM 核算材料费|商家编码.*非法|商品标题.*字节/i;
const CLOUD_AUTH_REJECTION_MSG_RE =
  /缺少运营后台登录凭证|运营后台登录(?:状态)?已?(?:过期|失效)|(?:运营后台|云端后台)?凭证(?:载荷|签名算法|签名|格式|头部|长度|版本)?(?:无效|非法|超限|错误|不匹配|已?过期|已?失效|已?吊销|校验失败)|云端后台登录(?:状态)?已?(?:过期|失效)|运营口令(?:错误|已变更)|未配置运营登录口令|设备(?:管理|会话|续期|免密续期)?凭证(?:无效|非法|已?过期|已?失效|已?吊销)?|登录(?:状态)?已?(?:过期|失效)|令牌已?(?:过期|失效)|请重新登录|(?:token|jwt|session)\s*(?:expired|invalid|revoked|malformed)/i;

export function isCloudAuthRejection(code: string | undefined, message: string): boolean {
  const normCode = String(code ?? "").trim().toUpperCase();
  if (normCode === "UNAUTHORIZED") return true;
  if (normCode !== "FORBIDDEN") return false;
  return CLOUD_AUTH_REJECTION_MSG_RE.test(String(message ?? ""));
}

const CLOUD_AUTH_FAULT_RE =
  /\[(?:FORBIDDEN|UNAUTHORIZED)\].*(?:运营后台|云端后台|管理员|重新登录|登录(?:状态)?已?(?:过期|失效)|令牌已过期|登录凭证|凭证(?:载荷|签名算法|签名|格式|头部|长度|版本)?(?:无效|非法|失效|已?过期|已?吊销)|运营口令错误|未配置运营登录口令)|(?:运营后台|云端后台)(?:登录(?:状态)?已?(?:过期|失效)|凭证(?:载荷|签名算法|签名|格式|头部|长度|版本)?(?:无效|非法|失效|已?过期|已?吊销))|缺少运营后台登录凭证|设备管理凭证已?吊销/i;
const SERIALIZED_CLOUD_FORBIDDEN_RE = /^\s*\[FORBIDDEN\]/i;
const AUTH_EXPIRED_FAULT_RE = new RegExp(
  `UNAUTHORIZED|AUTH_EXPIRED|TOKEN_EXPIRED|access_token\\s*(?:expired|invalid)|\\bHTTP[_ ]?401\\b|auth_login_page|auth_redirected|auth_html_response|login_code_1|\\bbiz_code_${DOUDIAN_WEB_AUTH_CODE_ALT_SRC}\\b|Doudian\\s+OpenAPI[^\\n]*\\[(?:${DOUDIAN_BIZ_CODE_FIELD_RE_SRC}=)?${DOUDIAN_OPENAPI_AUTH_CODE_ALT_SRC}\\]|未登录|登录(?:状态)?已?(?:过期|失效)|令牌已过期|凭证已?吊销|凭证(?:签名)?无效|凭证失效|缺少.*登录凭证|重新(?:扫码)?登录|跳转登录`,
  "i",
);
const RISK_CHALLENGE_FAULT_RE = new RegExp(
  `CAPTCHA(?:_REQUIRED)?|滑块|安全验证|人机验证|短信验证|安全风险.*验证|请完成验证|完成(?:安全|滑块|人机|图形|短信)验证|${DOUDIAN_VERIFY_MARKERS_RE_SRC}|${DOUDIAN_DECISION_REASON_RE_SRC}|\\bbiz_code_${DOUDIAN_CAPTCHA_BIZ_CODE}\\b|\\b${DOUDIAN_BIZ_CODE_FIELD_RE_SRC}\\s*[:=]\\s*${DOUDIAN_CAPTCHA_BIZ_CODE}\\b|Doudian\\s+OpenAPI[^\\n]*\\[(?:${DOUDIAN_BIZ_CODE_FIELD_RE_SRC}=)?${DOUDIAN_CAPTCHA_BIZ_CODE}\\]|RISK_PAUSED`,
  "i",
);
const CLOUD_HTTP_PREFIX_RE = /^\s*Cloud\s+HTTP\s+\d+/i;
const RATE_LIMIT_FAULT_RE = new RegExp(
  `频控|限流|\\bbiz_code_${DOUDIAN_RISK_BIZ_CODE_ALT_SRC}\\b|\\b${DOUDIAN_BIZ_CODE_FIELD_RE_SRC}\\s*[:=]\\s*${DOUDIAN_RISK_BIZ_CODE_ALT_SRC}\\b|Doudian\\s+OpenAPI[^\\n]*\\[(?:${DOUDIAN_BIZ_CODE_FIELD_RE_SRC}=)?${DOUDIAN_RISK_BIZ_CODE_ALT_SRC}\\]|\\bHTTP[_ ]?429\\b|\\bHTTP[_ ]?403\\b`,
  "i",
);
const CDP_HARD_DISCONNECT_RE =
  /无法启动 ego-browser|Execution context was destroyed|Target closed|session closed|Browser closed|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_CONNECTION_REFUSED|ECONNREFUSED|ECONNRESET|socket hang up|WebSocket|\bCDP\b|disconnected|浏览器.*失联/i;
const EGO_EXIT_CODE_DETAIL_RE = /ego-browser\s*退出码\s*-?\d+\s*[：:]\s*([\s\S]*)/i;
const EGO_EXIT_CODE_ANY_RE = /ego-browser\s*退出码/i;
const DOM_SELECTOR_MISS_RE = /waitForSelector|waiting for locator|未找到可点击|strict mode violation|element is not visible|not attached to the DOM|selector\b/i;
const CDP_TIMEOUT_FAULT_RE =
  /PageEvaluationTimeoutError|PageNavigationTimeoutError|had not committed|(?:ego-browser\s*)?脚本执行超时|ERR_TIMED_OUT|\bfetch_timeout\b|Timeout\s+\d+ms\s+exceeded/i;

function extractFaultMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err ?? "");
}

export function classifyWorkstationFault(err: unknown): { code: WorkstationFaultCode; message: string } {
  const message = extractFaultMessage(err);
  if (err && typeof err === "object" && "faultCode" in err) {
    const fc = (err as { faultCode?: unknown }).faultCode;
    if (typeof fc === "string" && VALID_FAULT_CODES.has(fc as WorkstationFaultCode)) {
      return { code: fc as WorkstationFaultCode, message };
    }
  }
  if (BUSY_FAULT_RE.test(message)) return { code: "WORKSTATION_BUSY", message };
  if (EXPLICIT_CAPTCHA_PREFIX_RE.test(message)) return { code: "DOUDIAN_RISK_CHALLENGE", message };
  if (err && typeof err === "object" && "authScope" in err && (err as { authScope?: unknown }).authScope === "cloud") {
    return { code: "CLOUD_AUTH_EXPIRED", message };
  }
  if (FIREWALL_FAULT_RE.test(message)) return { code: "WRITE_FIREWALL_BLOCKED", message };
  if (err instanceof Error && (err.name === "TimeoutError" || EXPLICIT_TIMEOUT_ERROR_RE.test(message))) {
    return { code: "TRANSIENT_OR_UNKNOWN", message };
  }
  if (ABORT_FAULT_RE.test(message)) return { code: "ABORTED", message };
  if (
    (err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR) ||
    SERIALIZED_BIZ_VALIDATION_RE.test(message) ||
    BIZ_VALIDATION_FAULT_RE.test(message)
  ) {
    return { code: "BIZ_VALIDATION", message };
  }
  if (SERIALIZED_CLOUD_FORBIDDEN_RE.test(message)) {
    return isCloudAuthRejection("FORBIDDEN", message)
      ? { code: "CLOUD_AUTH_EXPIRED", message }
      : { code: "TRANSIENT_OR_UNKNOWN", message };
  }
  if (CLOUD_AUTH_FAULT_RE.test(message)) return { code: "CLOUD_AUTH_EXPIRED", message };
  if (SERIALIZED_CLOUD_NON_AUTH_ERR_RE.test(message)) {
    return { code: "TRANSIENT_OR_UNKNOWN", message };
  }
  if (AUTH_EXPIRED_FAULT_RE.test(message)) return { code: "DOUDIAN_AUTH_EXPIRED", message };
  if (RISK_CHALLENGE_FAULT_RE.test(message)) return { code: "DOUDIAN_RISK_CHALLENGE", message };
  if (!CLOUD_HTTP_PREFIX_RE.test(message) && RATE_LIMIT_FAULT_RE.test(message)) return { code: "DOUDIAN_RATE_LIMITED", message };
  if (CDP_HARD_DISCONNECT_RE.test(message)) return { code: "CDP_BROWSER_DISCONNECTED", message };
  if (EGO_EXIT_CODE_ANY_RE.test(message)) {
    const detail = EGO_EXIT_CODE_DETAIL_RE.exec(message)?.[1]?.trim() ?? "";
    if (!detail) return { code: "CDP_BROWSER_DISCONNECTED", message };
    if (DOM_SELECTOR_MISS_RE.test(detail)) return { code: "TRANSIENT_OR_UNKNOWN", message };
    if (CDP_TIMEOUT_FAULT_RE.test(detail)) return { code: "CDP_EVAL_TIMEOUT", message };
    return { code: "CDP_BROWSER_DISCONNECTED", message };
  }
  if (CDP_TIMEOUT_FAULT_RE.test(message)) {
    if (DOM_SELECTOR_MISS_RE.test(message) && !/PageEvaluationTimeoutError|PageNavigationTimeoutError/i.test(message)) {
      return { code: "TRANSIENT_OR_UNKNOWN", message };
    }
    return { code: "CDP_EVAL_TIMEOUT", message };
  }
  return { code: "TRANSIENT_OR_UNKNOWN", message };
}
