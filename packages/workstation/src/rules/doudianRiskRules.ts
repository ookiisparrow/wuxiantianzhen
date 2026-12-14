export const DOUDIAN_PICKED_UP_ROW_RE = /已揽收|已取件|已收件|运输中|派送中|派件中|待自提|已签收|已发出/;

export const DOUDIAN_WAYBILL_CANCELLED_ROW_RE = /已取消寄件|取消寄件成功|运单已取消|运单已作废|商家取消/;

export const DOUDIAN_LOGIN_URL_RE = /login|登录|passport|sso\.|account\.jinritemai/i;

export const DOUDIAN_CAPTCHA_ERR_RE = /安全验证|验证码|滑块|CAPTCHA|verify_center|vc_is_render|verify_data|need_verify|verify_type_|captcha_html_response|bdturing|\bbiz_code_400012\b|http_429|http_403/i;

export const DOUDIAN_AUTH_ERR_RE = /AUTH_EXPIRED|auth_login_page|auth_redirected|auth_html_response|login_code_1|biz_code_(?:10005|10008|80200|80302)|http_401|登录已失效|登录失效|登录已过期/i;
