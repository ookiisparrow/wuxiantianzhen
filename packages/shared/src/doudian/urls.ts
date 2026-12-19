export const DOUDIAN_ORIGIN = "https://fxg.jinritemai.com";
export const DOUDIAN_OPENAPI_ORIGIN = "https://openapi-fxg.jinritemai.com";
export const DOUDIAN_HOSTNAME = "fxg.jinritemai.com";
export const DOUDIAN_ROOT_DOMAIN = "jinritemai.com";

export const DOUDIAN_PAGE_URLS = Object.freeze({
  goodsList: `${DOUDIAN_ORIGIN}/ffa/g/list`,
  goodsCreate: `${DOUDIAN_ORIGIN}/ffa/g/create`,
  goodsTools: `${DOUDIAN_ORIGIN}/ffa/menu_tools/goods_tools`,
  stockManageList: `${DOUDIAN_ORIGIN}/ffa/morder/stock-manage/list`,
  orderList: `${DOUDIAN_ORIGIN}/ffa/morder/order/list?tab=stock_up`,
  orderExport: `${DOUDIAN_ORIGIN}/ffa/morder/order/export`,
  aftersaleList: `${DOUDIAN_ORIGIN}/ffa/merchant-aftersale-workbench/aftersale/list`,
  parcelCenter: `${DOUDIAN_ORIGIN}/ffa/logistics/parcelCenter`,
  onlinePost: `${DOUDIAN_ORIGIN}/ffa/morder/logistics/online-post`,
  addressList: `${DOUDIAN_ORIGIN}/ffa/morder/logistics/address-list`,
  shippingBill: `${DOUDIAN_ORIGIN}/ffa/settlement_center/merchant-shipping`,
} as const);
