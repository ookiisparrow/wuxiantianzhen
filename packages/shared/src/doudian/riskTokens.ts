export const DOUDIAN_WEB_AUTH_BIZ_CODES = Object.freeze([
  "401",
  "10005",
  "10008",
  "80200",
  "80302",
] as const);

/** OpenAPI also reports auth expiration via err_no=30001 (distinct from Web /stock/manage/edit async code 30001). */
export const DOUDIAN_OPENAPI_AUTH_BIZ_CODES = Object.freeze([
  ...DOUDIAN_WEB_AUTH_BIZ_CODES,
  "30001",
] as const);

export const DOUDIAN_AUTH_BIZ_CODE_PATTERN_SRC = "6\\d{4}0901";

export const DOUDIAN_CAPTCHA_BIZ_CODE = "400012";
export const DOUDIAN_RATE_LIMIT_BIZ_CODE = "400013";

export const DOUDIAN_DECISION_RISK_KEYWORDS = Object.freeze([
  "VERIFY",
  "BLOCK",
  "CAPTCHA",
  "CHALLENGE",
  "DENY",
  "FORBID",
  "SLIDE",
  "SMS",
] as const);

export const DOUDIAN_VERIFY_CENTER_RE_SRC = "verify_?center";
export const DOUDIAN_DECISION_KEYWORD_RE_SRC = `(?:${DOUDIAN_DECISION_RISK_KEYWORDS.join("|")})`;
export const DOUDIAN_DECISION_REASON_RE_SRC = `\\bdecision_[A-Za-z0-9_-]*${DOUDIAN_DECISION_KEYWORD_RE_SRC}[A-Za-z0-9_-]*\\b`;

export const DOUDIAN_WEB_AUTH_CODE_ALT_SRC = `(?:${DOUDIAN_WEB_AUTH_BIZ_CODES.join("|")}|${DOUDIAN_AUTH_BIZ_CODE_PATTERN_SRC})`;
export const DOUDIAN_OPENAPI_AUTH_CODE_ALT_SRC = `(?:${DOUDIAN_OPENAPI_AUTH_BIZ_CODES.join("|")}|${DOUDIAN_AUTH_BIZ_CODE_PATTERN_SRC})`;
export const DOUDIAN_RISK_BIZ_CODE_ALT_SRC = `(?:${DOUDIAN_CAPTCHA_BIZ_CODE}|${DOUDIAN_RATE_LIMIT_BIZ_CODE})`;

export const DOUDIAN_VERIFY_MARKERS_RE_SRC =
  `${DOUDIAN_VERIFY_CENTER_RE_SRC}|vc_is_render|verify_data|need_verify|verify_type_|captcha_html_response|bdturing`;

export const DOUDIAN_DOM_CAPTCHA_TEXT_RE = /安全验证|滑块验证|请完成验证|人机验证/;

export const DOUDIAN_CAPTCHA_HTML_SNIPPET_RE = new RegExp(
  `${DOUDIAN_VERIFY_CENTER_RE_SRC}|bdturing|secsdk-captcha|安全验证|滑块|人机验证|captcha`,
  "i",
);

export const DOUDIAN_LOGIN_URL_RE = /login|登录|passport|sso\.|account\.jinritemai/i;

export const DOUDIAN_AUTH_REDIRECT_URL_RE = /\/login|passport|sso\.|account\.jinritemai|verifycenter/i;

export const DOUDIAN_OPENAPI_NON_JSON_CAPTCHA_RE = new RegExp(
  `${DOUDIAN_VERIFY_CENTER_RE_SRC}|bdturing|captcha|verify|滑动|滑块|安全验证|人机验证|风控`,
  "i",
);
