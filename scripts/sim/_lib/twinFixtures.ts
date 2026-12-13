import assert from "node:assert/strict";
import { formatWeaverShortCode, isValidWeaverShortCode, nextNonFourShortSeq } from "@wxtz/shared";
import type {
  TwinAddress,
  TwinAftersale,
  TwinOrder,
  TwinParcel,
  TwinProduct,
  TwinShippingBill,
} from "../doudianDigitalTwin.ts";

export interface SimWeaverSpec {
  userId: string;
  weaverNo: string;
  realName: string;
  phone: string;
  openid: string;
  province: string;
  city: string;
  district: string;
  detail: string;
  alias: string;
  addressId: string;
  bagCodes: string[];
}

export const SIM_STYLES = [
  { skuCode: "TZ-SASA-01", name: "天真宝宝·sasa 挂件", productId: "3700000001", skuId: "990001", priceFen: 5800 },
  { skuCode: "TZ-PAPA-01", name: "天真宝宝·papa 桌面摆件", productId: "3700000002", skuId: "990002", priceFen: 6800 },
  { skuCode: "TZ-MOMO-01", name: "天真宝宝·momo 钥匙扣", productId: "3700000003", skuId: "990003", priceFen: 4900 },
] as const;

const WEAVER_BASE_ROWS: ReadonlyArray<[string, string, string, string, string]> = [
  ["陈清织", "浙江省", "嘉兴市", "南湖区", "凌公塘路"],
  ["林婉织", "浙江省", "杭州市", "拱墅区", "湖墅南路"],
  ["周晴织", "江苏省", "苏州市", "吴中区", "东吴北路"],
  ["许宁织", "江苏省", "无锡市", "滨湖区", "太湖大道"],
  ["何柔织", "浙江省", "宁波市", "鄞州区", "天童南路"],
];

export function makeSimWeavers(opts: {
  idPrefix: string;
  noBase: number;
  phonePrefix: string;
  addrPrefix: string;
  streetBase: number;
}): SimWeaverSpec[] {
  const yearTwo = Math.floor(opts.noBase / 1000) % 100;
  let nextSeq = (opts.noBase % 1000) + 1;
  return WEAVER_BASE_ROWS.map(([realName, province, city, district, road], i) => {
    const n = i + 1;
    const seq = nextNonFourShortSeq(nextSeq);
    nextSeq = seq + 1;
    const no = formatWeaverShortCode("ZJ", yearTwo, seq);
    assert(isValidWeaverShortCode(no), `invalid weaver short code: ${no}`);
    return {
      userId: `usr_${opts.idPrefix}_w${n}`,
      weaverNo: no,
      realName,
      phone: `${opts.phonePrefix}${String(1000 + n)}`,
      openid: `oid_${opts.idPrefix}_w${n}`,
      province,
      city,
      district,
      detail: `${road} ${opts.streetBase + n} 号`,
      alias: `D1-${no}-${realName}`,
      addressId: `${opts.addrPrefix}_${opts.streetBase + n}`,
      bagCodes: [],
    };
  });
}

export function makeOrderId(scenarioNo: number, seq: number): string {
  assert(seq >= 1 && seq <= 999, "seq must be 1..999");
  const suffix = `${scenarioNo}${String(seq).padStart(3, "0")}`;
  const checkDigit = ((scenarioNo * 7 + seq * 3) % 9) + 1;
  const id = `69261001000010${suffix}${checkDigit}`;
  assert(/^\d{19}$/.test(id) && !id.endsWith("0000"), `invalid order id: ${id}`);
  return id;
}

const CST_UTC_OFFSET_HOURS = 8;
const PRE_CUTOFF_DISPATCH_HOUR_CST = 11;

export function yesterdayDaytimeCstMs(): number {
  const d = new Date(Date.now() - 24 * 3600_000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), PRE_CUTOFF_DISPATCH_HOUR_CST - CST_UTC_OFFSET_HOURS, 0, 0, 0);
}

export function cstMs(ymd: string, hm: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  const [hh, mm] = hm.split(":").map(Number);
  return Date.UTC(y!, m! - 1, d!, hh! - CST_UTC_OFFSET_HOURS, mm!, 0, 0);
}

export function makeTwinProduct(spec: {
  productId: string;
  skuId: string;
  skuCode: string;
  title: string;
  priceFen: number;
  stockNum: number;
}): TwinProduct {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    product_id: spec.productId,
    name: spec.title,
    out_product_id: spec.skuCode,
    market_price: spec.priceFen + 1000,
    discount_price: spec.priceFen,
    stock_num: spec.stockNum,
    presell_type: 0,
    delivery_delay_day: 0,
    first_cid: "20001",
    second_cid: "20010",
    third_cid: "20100",
    leaf_cid: "20100",
    check_status: 3,
    status: 0,
    audit_time: nowSec - 3600,
    req_token: `req_tok_${spec.productId}_${nowSec}`,
    sku_lock_infos: {},
    spec_prices: [{
      id: spec.skuId,
      sku_id: spec.skuId,
      code: spec.skuCode,
      stock_num: spec.stockNum,
      step_stock_num: 0,
      lock_stock_num: 0,
      sku_type: 0,
      spec_detail_ids: [1001],
      price: spec.priceFen,
      sku_status: true,
    }],
  };
}

export function makeTwinAddress(w: SimWeaverSpec, isDefault = false): TwinAddress {
  return {
    id: w.addressId,
    user_name: w.alias,
    mobile: w.phone,
    province_name: w.province,
    city_name: w.city,
    town_name: w.district,
    street_name: "核心街道",
    detail_address: w.detail,
    detail: w.detail,
    is_default: isDefault ? 1 : 0,
    is_send_default: isDefault ? 1 : 0,
    after_sale_note: "",
    remark: "",
    operation_pre_check_info: { can_delete: !isDefault, allow_delete: !isDefault },
  };
}

export function makeTwinOrder(spec: {
  orderId: string;
  skuCode: string;
  productId: string;
  productName: string;
  paidFen?: number;
  qty?: number;
  province?: string;
  city?: string;
  buyerName?: string;
  buyerPhone?: string;
  orderStatus?: number;
  buyerWords?: string;
  createdAgoSec?: number;
}): TwinOrder {
  const nowSec = Math.floor(Date.now() / 1000);
  const createSec = nowSec - (spec.createdAgoSec ?? 1800);
  const paidFen = spec.paidFen ?? 5800;
  const qty = spec.qty ?? 1;
  const status = spec.orderStatus ?? 2;
  return {
    shop_order_id: spec.orderId,
    order_status: status,
    order_status_info: {
      order_status: status,
      order_status_text: status === 2 ? "备货中" : status === 3 ? "已发货" : "已关闭",
      dead_line_time: nowSec + 48 * 3600,
    },
    create_time: createSec,
    update_time: createSec + 60,
    pay_time: createSec + 10,
    exp_ship_time: nowSec + 48 * 3600,
    pay_amount: paidFen,
    buyer_words: spec.buyerWords ?? "",
    receiver_info: {
      post_receiver: spec.buyerName ?? `买家_${spec.orderId.slice(-4)}`,
      post_tel: spec.buyerPhone ?? `139****${spec.orderId.slice(-4)}`,
      post_addr: {
        province: { name: spec.province ?? "浙江省" },
        city: { name: spec.city ?? "杭州市" },
        town: { name: "西湖区" },
      },
    },
    product_item: [{
      item_order_id: spec.orderId,
      product_id: spec.productId,
      product_name: spec.productName,
      merchant_sku_code: spec.skuCode,
      code: spec.skuCode,
      combo_num: qty,
      pay_amount: paidFen,
      sku_order_status: status,
      aftersale_status: 0,
    }],
  };
}

export function makeTwinMultiChildOrder(spec: {
  parentOrderId: string;
  children: ReadonlyArray<{
    childOrderId: string;
    skuCode: string;
    productId: string;
    productName: string;
    paidFen?: number;
    qty?: number;
  }>;
  province?: string;
  city?: string;
  buyerName?: string;
  buyerPhone?: string;
  orderStatus?: number;
  buyerWords?: string;
  createdAgoSec?: number;
}): TwinOrder {
  const nowSec = Math.floor(Date.now() / 1000);
  const createSec = nowSec - (spec.createdAgoSec ?? 1800);
  const status = spec.orderStatus ?? 2;
  const totalPayFen = spec.children.reduce((s, c) => s + (c.paidFen ?? 5800), 0);
  return {
    shop_order_id: spec.parentOrderId,
    order_status: status,
    order_status_info: {
      order_status: status,
      order_status_text: status === 2 ? "备货中" : status === 3 ? "已发货" : "已关闭",
      dead_line_time: nowSec + 48 * 3600,
    },
    create_time: createSec,
    update_time: createSec + 60,
    pay_time: createSec + 10,
    exp_ship_time: nowSec + 48 * 3600,
    pay_amount: totalPayFen,
    buyer_words: spec.buyerWords ?? "",
    receiver_info: {
      post_receiver: spec.buyerName ?? `买家_${spec.parentOrderId.slice(-4)}`,
      post_tel: spec.buyerPhone ?? `139****${spec.parentOrderId.slice(-4)}`,
      post_addr: {
        province: { name: spec.province ?? "浙江省" },
        city: { name: spec.city ?? "杭州市" },
        town: { name: "西湖区" },
      },
    },
    product_item: spec.children.map((c) => ({
      item_order_id: c.childOrderId,
      product_id: c.productId,
      product_name: c.productName,
      merchant_sku_code: c.skuCode,
      code: c.skuCode,
      combo_num: c.qty ?? 1,
      pay_amount: c.paidFen ?? 5800,
      sku_order_status: status,
      aftersale_status: 0,
    })),
  };
}

export function makeTwinSyntheticMultiSkuOrder(spec: {
  parentOrderId: string;
  items: ReadonlyArray<{
    skuCode: string;
    productId: string;
    productName: string;
    paidFen?: number;
    qty?: number;
  }>;
  province?: string;
  city?: string;
  buyerName?: string;
  buyerPhone?: string;
  orderStatus?: number;
  buyerWords?: string;
  createdAgoSec?: number;
}): TwinOrder {
  return makeTwinMultiChildOrder({
    parentOrderId: spec.parentOrderId,
    children: spec.items.map((it) => ({ ...it, childOrderId: "" })),
    ...(spec.province !== undefined ? { province: spec.province } : {}),
    ...(spec.city !== undefined ? { city: spec.city } : {}),
    ...(spec.buyerName !== undefined ? { buyerName: spec.buyerName } : {}),
    ...(spec.buyerPhone !== undefined ? { buyerPhone: spec.buyerPhone } : {}),
    ...(spec.orderStatus !== undefined ? { orderStatus: spec.orderStatus } : {}),
    ...(spec.buyerWords !== undefined ? { buyerWords: spec.buyerWords } : {}),
    ...(spec.createdAgoSec !== undefined ? { createdAgoSec: spec.createdAgoSec } : {}),
  });
}

export function makeTwinAftersale(spec: {
  aftersaleId: string;
  orderId: string;
  parentOrderId?: string;
  statusCode: number;
  statusText: string;
  reason?: string;
  applyAgoSec?: number;
}): TwinAftersale {
  const nowSec = Math.floor(Date.now() / 1000);
  const ts = nowSec - (spec.applyAgoSec ?? 900);
  const reason = spec.reason ?? "买家拍错/不想要";
  const parentId = spec.parentOrderId ?? spec.orderId;
  return {
    after_sale_info: {
      after_sale_id: spec.aftersaleId,
      related_id: spec.orderId,
      shop_order_id: parentId,
      after_sale_status: spec.statusCode,
      after_sale_status_desc: spec.statusText,
      after_sale_status_tag: { text: spec.statusText },
      apply_time: ts,
      update_time: ts + 30,
      reason_text: reason,
    },
    order_info: {
      shop_order_id: parentId,
      sku_order_id: spec.orderId,
      create_time: ts - 1800,
      update_time: ts + 30,
      related_order_info: [{ sku_order_id: spec.orderId, order_id: parentId }],
    },
    text_part: { reason_text: reason },
  };
}

export function makeTwinParcel(spec: {
  orderId: string;
  parentOrderId?: string;
  childOrderIds?: readonly string[];
  trackingNo: string;
  carrierCode?: string;
  carrierName?: string;
  pickedUp?: boolean;
  signed?: boolean;
  onlineSendTrackStatus?: string;
  buttons?: string[];
  deliveryAgoSec?: number;
}): TwinParcel {
  const nowSec = Math.floor(Date.now() / 1000);
  const deliverySec = nowSec - (spec.deliveryAgoSec ?? 1800);
  const collectSec = spec.pickedUp || spec.signed ? deliverySec + 300 : 0;
  const signSec = spec.signed ? deliverySec + 900 : 0;
  const shopOrderId = spec.parentOrderId ?? spec.orderId;
  const skuList = (spec.childOrderIds?.length ? spec.childOrderIds : [spec.orderId]).map((cid) => ({ sku_order_id: cid }));
  return {
    trackNo: spec.trackingNo,
    express: spec.carrierCode ?? "yunda",
    expressName: spec.carrierName ?? "韵达快递",
    deliveryTime: deliverySec,
    collectTime: collectSec,
    signTime: signSec,
    updateTime: signSec || collectSec || deliverySec,
    packageState: spec.signed ? 3 : spec.pickedUp ? 2 : 1,
    packageStateDesc: spec.signed ? "已签收" : spec.pickedUp ? "已揽收" : "待揽收",
    online_send_track_status: spec.onlineSendTrackStatus ?? (spec.signed ? "signed" : spec.pickedUp ? "collected" : "wait_collect"),
    deliver_goods_status: "deliver_goods_finish",
    buttons: spec.buttons ?? (spec.pickedUp || spec.signed ? ["view_detail"] : ["cancel_online_send"]),
    orderList: [{ shop_order_id: shopOrderId, orderId: shopOrderId, skuOrderInfoList: skuList }],
    exceptionList: [],
  };
}

export function makeTwinBill(spec: {
  billId: string;
  trackingNo: string;
  amountFen: number;
  settleAgoSec?: number;
}): TwinShippingBill {
  const ts = Math.floor(Date.now() / 1000) - (spec.settleAgoSec ?? 1200);
  return {
    id: spec.billId,
    chargeNo: spec.trackingNo,
    logisticsNo: spec.trackingNo,
    settlementAmount: spec.amountFen,
    settlementAmountYuan: (spec.amountFen / 100).toFixed(2),
    amountUnit: "fen",
    feeCategoryId: "BASE_FREIGHT",
    feeName: "在线寄件基础运费",
    settlementTime: ts,
    settleTime: ts,
  };
}
