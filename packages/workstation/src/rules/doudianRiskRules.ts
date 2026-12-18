import {
  DOUDIAN_CAPTCHA_BIZ_CODE,
  DOUDIAN_DECISION_REASON_RE_SRC,
  DOUDIAN_RATE_LIMIT_BIZ_CODE,
  DOUDIAN_RISK_BIZ_CODE_ALT_SRC,
  DOUDIAN_VERIFY_CENTER_RE_SRC,
  DOUDIAN_VERIFY_MARKERS_RE_SRC,
  DOUDIAN_WEB_AUTH_CODE_ALT_SRC,
} from "@wxtz/shared";

export const DOUDIAN_PICKED_UP_ROW_RE = /已揽收|已取件|已收件|运输中|派送中|派件中|待自提|已签收|已发出/;

export const DOUDIAN_WAYBILL_CANCELLED_ROW_RE = /已取消寄件|取消寄件成功|运单已取消|运单已作废|商家取消/;

export const DOUDIAN_LOGIN_URL_RE = /login|登录|passport|sso\.|account\.jinritemai/i;

export const DOUDIAN_AUTH_REDIRECT_URL_RE = /\/login|passport|sso\.|account\.jinritemai|verifycenter/i;

export const DOUDIAN_VERIFY_REDIRECT_URL_RE = new RegExp(`${DOUDIAN_VERIFY_CENTER_RE_SRC}|bdturing`, "i");

export const DOUDIAN_STOCK_WRITE_URL_RE = /(?:editStock|updateStock)/i;

export const DOUDIAN_CLOCK_SKEW_HEADROOM_SEC = 300;

export const DOUDIAN_CAPTCHA_ERR_RE = new RegExp(
  `CAPTCHA_REQUIRED|安全验证|验证码|滑块|人机验证|请完成验证|CAPTCHA|${DOUDIAN_VERIFY_MARKERS_RE_SRC}|${DOUDIAN_DECISION_REASON_RE_SRC}|\\bbiz_code_${DOUDIAN_RISK_BIZ_CODE_ALT_SRC}\\b|\\bhttp[_ ]?429\\b|\\bhttp[_ ]?403\\b`,
  "i",
);

export const NON_DOM_VERIFY_CHALLENGE_RE = new RegExp(
  `(?:${DOUDIAN_VERIFY_CENTER_RE_SRC}|vc_is_render|verify_data|need_verify|bdturing|biz_code_${DOUDIAN_CAPTCHA_BIZ_CODE}|${DOUDIAN_CAPTCHA_BIZ_CODE}\\b|decision_|password_zip|not_allowed|sms_verify|sms|slide|risk_block|captcha_block|blocked_by_risk|verify_type)`,
  "i",
);

export const READ_PATH_RATE_LIMIT_RE = new RegExp(
  `(?:rate_limit|http_429|biz_code_${DOUDIAN_RATE_LIMIT_BIZ_CODE}|\\b${DOUDIAN_RATE_LIMIT_BIZ_CODE}\\b|\\b429\\b)`,
  "i",
);

export const DOUDIAN_AUTH_ERR_RE = new RegExp(
  `AUTH_EXPIRED|auth_login_page|auth_redirected|auth_html_response|login_code_1|\\bbiz_code_${DOUDIAN_WEB_AUTH_CODE_ALT_SRC}\\b|\\bhttp[_ ]?401\\b|登录已失效|登录失效|登录已过期|重新扫码登录`,
  "i",
);

export const CLOUD_AUTH_EXPIRED_ERR_RE = /CLOUD_AUTH_EXPIRED/i;

export function isCloudAuthExpiredError(raw?: string): boolean {
  return CLOUD_AUTH_EXPIRED_ERR_RE.test(String(raw ?? ""));
}

export function formatDoudianRiskError(raw?: string): string | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (DOUDIAN_AUTH_ERR_RE.test(text)) return /AUTH_EXPIRED/i.test(text) ? text : `AUTH_EXPIRED: ${text}`;
  if (DOUDIAN_CAPTCHA_ERR_RE.test(text)) return /CAPTCHA_REQUIRED/i.test(text) ? text : `CAPTCHA_REQUIRED: ${text}`;
  return null;
}

export function rethrowIfDoudianRiskError(raw?: string): void {
  const formatted = formatDoudianRiskError(raw);
  if (formatted) throw new Error(formatted);
}
