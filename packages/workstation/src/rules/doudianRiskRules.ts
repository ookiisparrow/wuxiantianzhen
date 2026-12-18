export const DOUDIAN_PICKED_UP_ROW_RE = /已揽收|已取件|已收件|运输中|派送中|派件中|待自提|已签收|已发出/;

export const DOUDIAN_WAYBILL_CANCELLED_ROW_RE = /已取消寄件|取消寄件成功|运单已取消|运单已作废|商家取消/;

export const DOUDIAN_LOGIN_URL_RE = /login|登录|passport|sso\.|account\.jinritemai/i;

export const DOUDIAN_AUTH_REDIRECT_URL_RE = /\/login|passport|sso\.|account\.jinritemai|verifycenter/i;

export const DOUDIAN_VERIFY_REDIRECT_URL_RE = /verifycenter|verify_center|bdturing/i;

export const DOUDIAN_STOCK_WRITE_URL_RE = /(?:editStock|updateStock)/i;

export const DOUDIAN_CLOCK_SKEW_HEADROOM_SEC = 300;

export const DOUDIAN_CAPTCHA_ERR_RE = /CAPTCHA_REQUIRED|安全验证|验证码|滑块|人机验证|请完成验证|CAPTCHA|verify_?center|vc_is_render|verify_data|need_verify|verify_type_|captcha_html_response|bdturing|\bdecision_[A-Za-z0-9_-]*(?:VERIFY|BLOCK|CAPTCHA|CHALLENGE|DENY|FORBID|SLIDE|SMS)[A-Za-z0-9_-]*\b|\bbiz_code_40001[23]\b|\bhttp[_ ]?429\b|\bhttp[_ ]?403\b/i;

export const NON_DOM_VERIFY_CHALLENGE_RE =
  /(?:verify_?center|vc_is_render|verify_data|need_verify|bdturing|biz_code_400012|400012\b|decision_|password_zip|not_allowed|sms_verify|sms|slide|risk_block|captcha_block|blocked_by_risk|verify_type)/i;

export const READ_PATH_RATE_LIMIT_RE = /(?:rate_limit|http_429|biz_code_400013|\b400013\b|\b429\b)/i;

export const DOUDIAN_AUTH_ERR_RE = /AUTH_EXPIRED|auth_login_page|auth_redirected|auth_html_response|login_code_1|\bbiz_code_(?:401|10005|10008|80200|80302|6\d{4}0901)\b|\bhttp[_ ]?401\b|登录已失效|登录失效|登录已过期|重新扫码登录/i;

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
