import {
  DOUDIAN_API_ENDPOINTS,
  DOUDIAN_BIZ_CODE_JS_SNIPPET,
  DOUDIAN_DOM_CAPTCHA_TEXT_RE,
  DOUDIAN_ORIGIN,
} from "@wxtz/shared";
import {
  DOUDIAN_AUTH_REDIRECT_URL_RE,
  DOUDIAN_CLOCK_SKEW_HEADROOM_SEC,
  DOUDIAN_VERIFY_REDIRECT_URL_RE,
} from "../rules/doudianRiskRules.ts";
import {
  buildDoudianDirectRequestSnippet,
  buildMetaParserSnippet,
  buildOnlinePostOrderParserSnippet,
} from "./in-page/directPagination.ts";
import { buildDomHelpersSnippet } from "./in-page/domHelpers.ts";
import { SHARED_DOUDIAN_RULES_JS } from "./sharedRulesSnippet.ts";

export * from "./in-page/domHelpers.ts";

export const DOM_HELPERS_JS = buildDomHelpersSnippet({
  sharedRulesJs: SHARED_DOUDIAN_RULES_JS,
  verifyRedirectUrlReSource: DOUDIAN_VERIFY_REDIRECT_URL_RE.toString(),
  authRedirectUrlReSource: DOUDIAN_AUTH_REDIRECT_URL_RE.toString(),
  domCaptchaTextReSource: DOUDIAN_DOM_CAPTCHA_TEXT_RE.toString(),
});

export const META_PARSER_JS = buildMetaParserSnippet(DOUDIAN_BIZ_CODE_JS_SNIPPET);

const compiledMeta = new Function(`${META_PARSER_JS}\nreturn { toSec, parseMeta };`)() as {
  toSec: (v: unknown) => number | null;
  parseMeta: (body: unknown, kind?: string) => {
    total: number;
    count: number;
    parsedCount: number;
    minSec: number | null;
    maxSec: number | null;
    hasMore: boolean | null;
    isList: boolean;
  };
};

export const parseDoudianTimestampToSecShared = (v: unknown): number | null => compiledMeta.toSec(v);

export const extractCaptureItemTimeBoundsShared = (body: unknown, kind?: string) => {
  const { total, count, parsedCount, minSec, maxSec } = compiledMeta.parseMeta(body, kind);
  return { total, count, parsedCount, minSec, maxSec };
};

export const DOUDIAN_DIRECT_REQUEST_JS = buildDoudianDirectRequestSnippet({
  endpoints: {
    productList: DOUDIAN_API_ENDPOINTS.productList,
    orderSearchList: DOUDIAN_API_ENDPOINTS.orderSearchList,
    aftersaleList: DOUDIAN_API_ENDPOINTS.aftersaleList,
    parcelPackageList: DOUDIAN_API_ENDPOINTS.parcelPackageList,
    addressAfterSaleList: DOUDIAN_API_ENDPOINTS.addressAfterSaleList,
    addressPreCheck: DOUDIAN_API_ENDPOINTS.addressPreCheck,
    settlementQueryList: DOUDIAN_API_ENDPOINTS.settlementQueryList,
  },
  clockSkewHeadroomSec: DOUDIAN_CLOCK_SKEW_HEADROOM_SEC,
  defaultOrigin: DOUDIAN_ORIGIN,
});

export const ONLINE_POST_ORDER_PARSER_JS = buildOnlinePostOrderParserSnippet({
  sharedRulesJs: SHARED_DOUDIAN_RULES_JS,
  orderSearchListEndpoint: DOUDIAN_API_ENDPOINTS.orderSearchList,
});
