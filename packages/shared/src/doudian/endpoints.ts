export const DOUDIAN_API_ENDPOINTS = Object.freeze({
  productList: "/product/tproduct/list",
  productPreviewOnline: "/product/tproduct/previewOnline",
  productCheckReqComplete: "/product/tproduct/checkReqComplete",
  productCreate: "/product/tproduct/create",
  orderSearchList: "/api/order/searchlist",
  orderTabCount: "/api/order/tabcnt",
  orderExport: "/api/order/export",
  orderPackageConfig: "/api/order/getPackageConfig",
  onlineSendExpressInfo: "/api/order/get_online_send_express_info",
  onlineSendCheck: "/api/order/sendcheck",
  onlineSendTrackingMatch: "/api/order/is_tracking_no_and_logistics_company_match",
  onlineSendCreateAndDeliver: "/api/order/create_online_send_track_nos_and_deliver_goods",
  onlineSendCancelTrackNos: "/api/order/cancel_online_send_track_nos",
  onlineSendSearchPackageList: "/api/order/searchPackageList",
  aftersaleList: "/after_sale/pc/list",
  aftersaleCounts: "/shopuser/aftersale/counts",
  parcelPackageList: "/shopuser/power/getPackageList",
  parcelFastTagInfo: "/shopuser/power/getPackageFastTagInfo",
  parcelExceptionAggr: "/shopuser/power/getExceptionPackageAggr",
  addressAfterSaleList: "/shopuser/tshopuser/getAfterSaleList",
  addressPreCheck: "/shopuser/tshopuser/shopAddressPreCheck",
  settlementQueryList: "/api/sc/onlinedeliver/settlement/QuerySettlementList",
} as const);

export type DoudianApiEndpointKey = keyof typeof DOUDIAN_API_ENDPOINTS;
export type DoudianApiEndpointPath = (typeof DOUDIAN_API_ENDPOINTS)[DoudianApiEndpointKey];
