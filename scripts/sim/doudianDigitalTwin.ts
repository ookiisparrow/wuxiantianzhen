import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { DOUDIAN_CAPTCHA_BIZ_CODE, DOUDIAN_WEB_AUTH_BIZ_CODES } from "@wxtz/shared";
import { renderDigitalTwinPage } from "./digitalTwinHtml.ts";

export interface DigitalTwinOptions {
  port?: number; host?: string; latencyProfile?: "zero" | "realistic"; maxQps?: number; strictCsrfValidation?: boolean;
}
export type StartTwinOptions = DigitalTwinOptions;
export interface DigitalTwinHandle { port: number; host: string; origin: string; close(): Promise<void>; reset(): void; }
export interface Snapshot2AmbushConfig {
  orderId?: string; kind: "refund" | "address_changed" | "freight_jump" | "buyer_risk";
  freightFen?: number; buyerWords?: string; alertMessage?: string; onSendcheck?: boolean; onSecondCallOnly?: boolean;
}
export interface CarrierQuoteConfig { name?: string; costFen: number; cantSend?: boolean; remark?: string; }
export interface ExportGateChaosConfig {
  reportKind?: "orders" | "aftersales" | "parcels" | "shipping_bills" | "all";
  verifyType?: string; cooldown?: boolean; passwordZip?: boolean; notAllowed?: boolean; message?: string; asyncPolls?: number;
}
export interface AutoWafConfig {
  enabled: boolean; maxReqPer10s: number; maxReqPer60s: number; maxHeavyGoodsPer60s: number; crossEndpointContagionMs: number;
}
export interface AutoWafMetrics {
  enabled: boolean; reqLast10s: number; reqLast60s: number; heavyGoodsLast60s: number;
  contagionActive: boolean; contagionRemainingMs: number; autoWafTriggeredCount: number; lastAutoWafReason: string | null;
}
export interface DigitalTwinChaosConfig {
  authExpired: boolean; authFailureMode?: "code_10008" | "redirect_302" | "html_200" | "http_401";
  csrfRotateOnce: boolean; captchaOnPath: string | null; captchaSolved: boolean; captchaBodyOnly?: boolean;
  dirtyExportFixtures?: boolean; stockBehavior: "ok" | "async_30001" | "rate_limit_400012";
  autoCombine: boolean; addAddressBlock: boolean; parcelDelayBeforeVisible: number;
  snapshot2Ambush: Snapshot2AmbushConfig | null; carrierQuotes?: Record<string, CarrierQuoteConfig>;
  carrierPromiseNotices?: string[]; exportGate: ExportGateChaosConfig | null;
  bookingFailOrderIds?: string[]; failDeliverOrderIds?: string[]; duplicateAddressWeaverNo?: string | null;
  extraDummyAddressCount?: number; partialSubmitFailOrderIds?: string[];
  carrierMatchNoticeByOrderId?: Record<string, string>; sendcheckWarningByOrderId?: Record<string, string>;
  rpcErrorOnPath?: string | null; autoWaf?: AutoWafConfig;
}
export interface TwinOrderItem {
  item_order_id: string; product_id: string; product_name: string; merchant_sku_code: string; code?: string;
  combo_num: number; pay_amount: number; combo_amount?: number; sku_order_status?: number;
  sku_order_status_info?: { order_status: number; order_status_text: string };
  aftersale_status?: number; after_sale_info?: { after_sale_status: number; after_sale_text?: string; after_sale_type_text?: string };
  tags?: Array<{ key?: string; text: string }>; sku_customization_info?: string;
}
export interface TwinOrder {
  shop_order_id: string; order_status: number;
  order_status_info: { order_status: number; order_status_text: string; dead_line_time?: number };
  create_time: number; update_time: number; pay_time: number; exp_ship_time: number; pay_amount: number;
  buyer_words: string; greet_words?: string;
  shop_order_tag?: Array<{ key?: string; text: string }>; address_tag?: Array<{ text: string }>; order_tag_list?: Array<{ text: string }>;
  receiver_info: {
    post_receiver: string; post_tel: string; can_view?: number;
    post_addr: { province: { name: string }; city: { name: string }; town?: { name: string }; detail?: string };
    shop_modify_address_tag_info?: Array<{ text: string }>; double_address_tag?: Array<{ text: string }>;
  };
  transfer_receiver_info?: { post_addr: { province: { name: string }; city: { name: string }; town?: { name: string }; detail?: string } };
  product_item: TwinOrderItem[];
}
export interface TwinAftersale {
  after_sale_info: {
    after_sale_id: string; related_id: string; shop_order_id: string; after_sale_status: number;
    after_sale_status_desc?: string; after_sale_status_tag?: { text: string };
    apply_time: number; update_time: number; return_logistics_code?: string; reason_text?: string; platform_auto_deal?: boolean;
  };
  order_info: {
    shop_order_id: string; sku_order_id?: string; create_time: number; update_time: number;
    related_order_info?: Array<{ sku_order_id: string; order_id?: string }>;
  };
  text_part?: { reason_text: string };
}
export interface TwinParcelException {
  uniqIdTail?: string; exceptionType?: string; exceptionSubType?: string; exceptionStatus?: string;
  exceptionDesc?: string; dealState?: string; reason?: string; exceptionName?: string; statusDesc?: string;
}
export interface TwinParcel {
  trackNo: string; express: string; expressName: string; deliveryTime: number; collectTime: number;
  signTime: number; updateTime: number; packageState: string | number; packageStateDesc: string;
  online_send_track_status: string; deliver_goods_status: string; buttons: string[];
  orderList: Array<{ shop_order_id?: string; orderId?: string; skuOrderInfoList?: Array<{ skuOrderId?: string; sku_order_id?: string }> }>;
  exceptionList: TwinParcelException[]; lastRouteNode?: string; visibleAfterReads?: number;
}
export interface TwinProductSku {
  id: string; sku_id: string; code: string; stock_num: number; step_stock_num: number;
  lock_stock_num: number; sku_type: number; spec_detail_ids: number[]; price: number; sku_status: boolean;
}
export interface TwinProduct {
  product_id: string; name: string; out_product_id?: string; img?: string; market_price: number; discount_price: number;
  stock_num: number; presell_type: number; delivery_delay_day: number; first_cid: string; second_cid: string;
  third_cid: string; leaf_cid: string; check_status: number; status: number; audit_time: number;
  req_token: string; sku_lock_infos: Record<string, unknown>; spec_prices: TwinProductSku[];
}
export interface TwinAddress {
  id: string; address_id?: string; user_name: string; mobile: string;
  province_id?: number; city_id?: number; town_id?: number; street_id?: number;
  province_name: string; city_name: string; town_name: string; street_name?: string;
  detail_address: string; detail: string; is_default: number; is_send_default: number;
  after_sale_note: string; remark: string; operation_pre_check_info: { can_delete: boolean; allow_delete: boolean };
}
export interface TwinShippingBill {
  id: string; chargeNo: string; logisticsNo?: string; fundType?: number; settlementAmount: number;
  settlementAmountYuan: string; amountUnit?: "fen" | "yuan"; feeCategoryId: number | string; feeName: string;
  status?: number; settlementTime: number; settleTime: number; extendMap?: Record<string, unknown>; _seq?: number;
}
export interface TwinAuditEntry { ts: number; method: string; pathname: string; query: string; status: number; note?: string; }
export interface TwinSubmittedOnlinePost { ts: number; carrierCode: string; addressUserName: string; orderIds: string[]; trackingNos: string[]; }
export interface TwinStockUpdateRecord { ts: number; productId: string; skuId: string; skuCode?: string; previousStock: number; targetStock: number; reqToken: string; async: boolean; }

type ReportKind = "orders" | "aftersales" | "parcels" | "shipping_bills";
interface ExportTaskRecord {
  taskId: string; reportKind: ReportKind; fileName: string; contentType: string;
  buffer: Buffer; createdAtSec: number; pollCount: number; requiredPolls: number;
}
interface PendingAsyncStockTask { reqToken: string; items: Array<{ productId: string; skuId: string; targetStock: number }>; pollCount: number; }

// RFC 6455 WebSocket Hub (/ws/frontier)
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const h = len < 126 ? Buffer.from([0x80 | opcode, len])
    : len < 65536 ? (() => { const b = Buffer.alloc(4); b[0] = 0x80 | opcode; b[1] = 126; b.writeUInt16BE(len, 2); return b; })()
    : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | opcode; b[1] = 127; b.writeBigUInt64BE(BigInt(len), 2); return b; })();
  return Buffer.concat([h, payload]);
}

class TwinWsHub {
  private readonly clients = new Set<Duplex>();
  private readonly hb: ReturnType<typeof setInterval>;
  constructor() {
    this.hb = setInterval(() => { if (this.clients.size > 0) this.broadcastJson("hi"); }, 15_000);
    this.hb.unref?.();
  }
  get clientCount(): number { return this.clients.size; }
  handleUpgrade(req: http.IncomingMessage, socket: Duplex): boolean {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || !key.trim()) { socket.destroy(); return false; }
    const accept = crypto.createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    this.clients.add(socket);
    try { socket.write(encodeWsFrame(0x01, Buffer.from("hi", "utf8"))); } catch {}
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const op = buf[0]! & 0x0f, masked = (buf[1]! & 0x80) !== 0;
        let len = buf[1]! & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const mLen = masked ? 4 : 0;
        if (buf.length < off + mLen + len) return;
        const mask = masked ? buf.subarray(off, off + 4) : null;
        const payload = Buffer.from(buf.subarray(off + mLen, off + mLen + len));
        buf = buf.subarray(off + mLen + len);
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
        if (op === 0x08) { this.clients.delete(socket); socket.end(); return; }
        if (op === 0x09) { try { socket.write(encodeWsFrame(0x0a, payload.subarray(0, 125))); } catch {} }
      }
    });
    const cleanup = () => { this.clients.delete(socket); };
    socket.on("close", cleanup); socket.on("error", cleanup);
    return true;
  }
  broadcastJson(payload: unknown): number {
    const frame = encodeWsFrame(0x01, Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload), "utf8"));
    let sent = 0;
    for (const c of this.clients) {
      if (c.destroyed) { this.clients.delete(c); continue; }
      try { c.write(frame); sent++; } catch { this.clients.delete(c); }
    }
    return sent;
  }
  disconnectAll(): number {
    const closeFrame = Buffer.from([0x88, 0x00]);
    let closed = 0;
    for (const c of [...this.clients]) {
      this.clients.delete(c);
      try { if (!c.destroyed) { c.write(closeFrame); c.end(); } closed++; } catch { try { c.destroy(); } catch {} }
    }
    return closed;
  }
  closeAll(): void { clearInterval(this.hb); for (const c of this.clients) { try { c.end(); } catch {} } this.clients.clear(); }
}

// OOXML (.xlsx), Password-Protected ZIP & CSV Builders
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const escapeXml = (v: string): string =>
  String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
function colLetters(zeroBasedCol: number): string {
  let n = zeroBasedCol + 1, out = "";
  while (n > 0) { out = String.fromCharCode(65 + ((n - 1) % 26)) + out; n = Math.floor((n - 1) / 26); }
  return out;
}

function buildZipArchive(entries: ReadonlyArray<{ name: string; content: Buffer }>, opts?: { markEncryptedBit?: boolean; zipCryptoPassword?: string }): Buffer {
  const localParts: Buffer[] = [], centralParts: Buffer[] = [];
  let offset = 0;
  const gpFlags = 0x0800 | (opts?.markEncryptedBit || opts?.zipCryptoPassword ? 0x0001 : 0);
  const encryptPkware = (plain: Buffer, crc: number, password: string): Buffer => {
    let k0 = 0x12345678, k1 = 0x23456789, k2 = 0x34567890;
    const crcB = (c: number, b: number) => ((c >>> 8) ^ CRC32_TABLE[(c ^ b) & 0xff]!) >>> 0;
    const upd = (b: number) => { k0 = crcB(k0, b); k1 = (Math.imul((k1 + (k0 & 0xff)) >>> 0, 134775813) + 1) >>> 0; k2 = crcB(k2, (k1 >>> 24) & 0xff); };
    for (let i = 0; i < password.length; i++) upd(password.charCodeAt(i) & 0xff);
    const hdr = Buffer.alloc(12);
    for (let i = 0; i < 11; i++) hdr[i] = (0x41 + i * 7) & 0xff;
    hdr[11] = (crc >>> 24) & 0xff;
    const combined = Buffer.concat([hdr, plain]), out = Buffer.alloc(combined.length);
    for (let i = 0; i < combined.length; i++) {
      const c = combined[i]!, t = (k2 | 2) >>> 0, k = (Math.imul(t, t ^ 1) >>> 8) & 0xff;
      upd(c); out[i] = c ^ k;
    }
    return out;
  };
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8"), raw = entry.content, deflated = zlib.deflateRawSync(raw), crc = crc32(raw);
    const payload = opts?.zipCryptoPassword ? encryptPkware(deflated, crc, opts.zipCryptoPassword) : deflated;
    const lh = Buffer.alloc(30), ch = Buffer.alloc(46);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(gpFlags, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(payload.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(gpFlags, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(payload.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    localParts.push(lh, nameBuf, payload); centralParts.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + payload.length;
  }
  const centralDir = Buffer.concat(centralParts), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

const XML_DECL = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;
const NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";

function buildXlsxBuffer(sheetName: string, rows: ReadonlyArray<ReadonlyArray<string | number>>, opts: { sharedStrings?: boolean; markEncryptedBit?: boolean } = {}): Buffer {
  const cleanSheet = sheetName.replace(/[\\/?*[\]:]/g, "").slice(0, 31) || "Sheet1";
  const shared: string[] = [], idxMap = new Map<string, number>();
  let totalRefs = 0;
  const intern = (s: string): number => {
    totalRefs++;
    const hit = idxMap.get(s);
    if (hit !== undefined) return hit;
    const idx = shared.length; shared.push(s); idxMap.set(s, idx); return idx;
  };
  const rowXml = rows.map((cells, rIdx) => {
    const rNo = rIdx + 1;
    const cellXml = cells.map((val, cIdx) => {
      const ref = `${colLetters(cIdx)}${rNo}`;
      if (typeof val === "number" && Number.isFinite(val)) return `<c r="${ref}"><v>${val}</v></c>`;
      return opts.sharedStrings
        ? `<c r="${ref}" t="s"><v>${intern(String(val ?? ""))}</v></c>`
        : `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(String(val ?? ""))}</t></is></c>`;
    }).join("");
    return `<row r="${rNo}">${cellXml}</row>`;
  }).join("");

  const ctXml = [
    `${XML_DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`,
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`,
    `<Default Extension="xml" ContentType="application/xml"/>`,
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`,
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    opts.sharedStrings
      ? `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>`
      : "",
    `</Types>`,
  ].join("");
  const entries: Array<{ name: string; content: Buffer }> = [
    { name: "[Content_Types].xml", content: Buffer.from(ctXml, "utf8") },
    { name: "_rels/.rels", content: Buffer.from(`${XML_DECL}<Relationships xmlns="${NS_PKG_REL}"><Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`, "utf8") },
    { name: "xl/workbook.xml", content: Buffer.from(`${XML_DECL}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><sheets><sheet name="${escapeXml(cleanSheet)}" sheetId="1" r:id="rId1"/></sheets></workbook>`, "utf8") },
    { name: "xl/_rels/workbook.xml.rels", content: Buffer.from(`${XML_DECL}<Relationships xmlns="${NS_PKG_REL}"><Relationship Id="rId1" Type="${NS_REL}/worksheet" Target="worksheets/sheet1.xml"/>${opts.sharedStrings ? `<Relationship Id="rId2" Type="${NS_REL}/sharedStrings" Target="sharedStrings.xml"/>` : ""}</Relationships>`, "utf8") },
    { name: "xl/worksheets/sheet1.xml", content: Buffer.from(`${XML_DECL}<worksheet xmlns="${NS_MAIN}"><sheetData>${rowXml}</sheetData></worksheet>`, "utf8") },
  ];
  if (opts.sharedStrings) {
    entries.push({ name: "xl/sharedStrings.xml", content: Buffer.from(`${XML_DECL}<sst xmlns="${NS_MAIN}" count="${totalRefs}" uniqueCount="${shared.length}">${shared.map((s) => `<si><t>${escapeXml(s)}</t></si>`).join("")}</sst>`, "utf8") });
  }
  return buildZipArchive(entries, { markEncryptedBit: opts.markEncryptedBit });
}

function buildCsvBuffer(rows: ReadonlyArray<ReadonlyArray<string | number>>): Buffer {
  const esc = (v: string | number): string => {
    const s = String(v ?? "");
    return s.startsWith('="') && s.endsWith('"') && !/[,\r\n]/.test(s) ? s : /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(rows.map((r) => r.map(esc).join(",")).join("\r\n"), "utf8")]);
}

function formatCstDateTime(epochSec: number): string {
  if (!epochSec || epochSec <= 0) return "";
  const dt = new Date(epochSec * 1000 + 8 * 3600_000), p = (n: number) => String(n).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())} ${p(dt.getUTCHours())}:${p(dt.getUTCMinutes())}:${p(dt.getUTCSeconds())}`;
}

// Constants, Default Seed & Pure Helpers
const AUTO_WAF_PREFIXES = ["/api/", "/after_sale/", "/shopuser/", "/product/", "/stock/", "/v1/", "/order/"] as const;
const HEAVY_GOODS_PATHS = new Set(["/product/tproduct/previewOnline", "/stock/manage/edit", "/product/tproduct/updateStock", "/product/tproduct/create"]);
const DEFAULT_CARRIER_QUOTES: Readonly<Record<string, CarrierQuoteConfig>> = {
  yunda: { name: "韵达快递", costFen: 350 }, zhongtong: { name: "中通快递", costFen: 380 }, jd: { name: "京东物流", costFen: 800 },
};
const REALISTIC_LATENCY_MS: Readonly<Record<string, number>> = {
  "/api/order/getPackageConfig": 100, "/api/order/searchlist": 210, "/shopuser/tshopuser/getAfterSaleList": 155,
  "/api/order/searchPackageList": 480, "/after_sale/pc/list": 290, "/shopuser/power/getPackageList": 300,
  "/api/sc/onlinedeliver/settlement/QuerySettlementList": 210, "/api/order/create_online_send_track_nos_and_deliver_goods": 650,
};
const CARRIER_RULES: ReadonlyArray<[string[], string, string, string]> = [
  [["yunda", "yd"], "韵达", "yunda", "韵达快递"], [["zhongtong", "zto"], "中通", "zhongtong", "中通快递"],
  [["jd"], "京东", "jd", "京东物流"], [["yuantong", "yto"], "圆通", "yuantong", "圆通快递"],
  [["shentong", "sto"], "申通", "shentong", "申通快递"], [["jtexpress", "jt"], "极兔", "jtexpress", "极兔速递"],
  [["shunfeng", "sf"], "顺丰", "shunfeng", "顺丰速运"],
];

const createDefaultAutoWafConfig = (): AutoWafConfig => ({ enabled: false, maxReqPer10s: 8, maxReqPer60s: 30, maxHeavyGoodsPer60s: 4, crossEndpointContagionMs: 180_000 });
const createDefaultChaosConfig = (): DigitalTwinChaosConfig => ({
  authExpired: false, authFailureMode: "code_10008", csrfRotateOnce: false, captchaOnPath: null, captchaSolved: true,
  captchaBodyOnly: false, dirtyExportFixtures: false, stockBehavior: "ok", autoCombine: false, addAddressBlock: false,
  parcelDelayBeforeVisible: 0, snapshot2Ambush: null, exportGate: null, autoWaf: createDefaultAutoWafConfig(),
});

function buildDefaultSeedData(nowSec: number) {
  const products: TwinProduct[] = [{
    product_id: "3858030749064233873", name: "小花园手工钩织小花挂件 [母版勿删]", out_product_id: "TZ-MOMO-01", img: "/__asset/momo.svg",
    market_price: 5900, discount_price: 3900, stock_num: 12, presell_type: 0, delivery_delay_day: 2,
    first_cid: "20005", second_cid: "200501", third_cid: "1000005698", leaf_cid: "1000005698", check_status: 3, status: 0,
    audit_time: nowSec - 7200, req_token: "twin_req_token_001", sku_lock_infos: {},
    spec_prices: [
      { id: "731000000000000101", sku_id: "731000000000000101", code: "TZ-MOMO-01", stock_num: 10, step_stock_num: 0, lock_stock_num: 0, sku_type: 0, spec_detail_ids: [1001, 2001], price: 3900, sku_status: true },
      { id: "731000000000000102", sku_id: "731000000000000102", code: "TZ-MOMO-01-CUST", stock_num: 2, step_stock_num: 0, lock_stock_num: 0, sku_type: 0, spec_detail_ids: [1001, 2002], price: 4900, sku_status: true },
    ],
  }];
  const orders: TwinOrder[] = [{
    shop_order_id: "6948100000000001001", order_status: 2,
    order_status_info: { order_status: 2, order_status_text: "待发货", dead_line_time: nowSec + 36 * 3600 },
    create_time: nowSec - 3600, update_time: nowSec - 1800, pay_time: nowSec - 3500, exp_ship_time: nowSec + 36 * 3600,
    pay_amount: 3900, buyer_words: "",
    receiver_info: { post_receiver: "林*", post_tel: "138****1234", can_view: 1, post_addr: { province: { name: "浙江省" }, city: { name: "杭州市" }, town: { name: "西湖区" }, detail: "文三路100号" } },
    product_item: [{
      item_order_id: "6948100000000001002", product_id: "3858030749064233873", product_name: "小花园手工钩织小花挂件",
      merchant_sku_code: "TZ-MOMO-01", code: "TZ-MOMO-01", combo_num: 1, pay_amount: 3900, combo_amount: 3900,
      sku_order_status: 2, sku_order_status_info: { order_status: 2, order_status_text: "待发货" }, aftersale_status: 0,
    }],
  }];
  const aftersales: TwinAftersale[] = [{
    after_sale_info: { after_sale_id: "AS900000000000000001", related_id: "6948100000000001902", shop_order_id: "6948100000000001901", after_sale_status: 27, after_sale_status_tag: { text: "商家已拒绝" }, apply_time: nowSec - 7200, update_time: nowSec - 1200, reason_text: "拍错了/不喜欢" },
    order_info: { shop_order_id: "6948100000000001901", sku_order_id: "6948100000000001902", create_time: nowSec - 14400, update_time: nowSec - 1200, related_order_info: [{ sku_order_id: "6948100000000001902", order_id: "6948100000000001902" }] },
    text_part: { reason_text: "拍错了/不喜欢" },
  }];
  const parcels: TwinParcel[] = [{
    trackNo: "YT980000000001", express: "yunda", expressName: "韵达快递", deliveryTime: nowSec - 86400 * 2,
    collectTime: nowSec - 86400 * 2 + 3600, signTime: nowSec - 3600, updateTime: nowSec - 3600,
    packageState: "3", packageStateDesc: "已签收", online_send_track_status: "signed", deliver_goods_status: "deliver_goods_finish",
    buttons: [], orderList: [{ shop_order_id: "6948100000000001801", orderId: "6948100000000001801", skuOrderInfoList: [{ skuOrderId: "6948100000000001802" }] }],
    exceptionList: [], lastRouteNode: "快件已签收",
  }];
  const addresses: TwinAddress[] = [
    { id: "addr_default_001", user_name: "小花园总仓", mobile: "13900000001", province_id: 330000, city_id: 330100, town_id: 330110, street_id: 330110001, province_name: "浙江省", city_name: "杭州市", town_name: "余杭区", street_name: "五常街道", detail_address: "文一西路998号1幢", detail: "文一西路998号1幢", is_default: 1, is_send_default: 1, after_sale_note: "", remark: "", operation_pre_check_info: { can_delete: false, allow_delete: false } },
    { id: "addr_weaver_001", user_name: "WV-HN-001 王大姐", mobile: "13800001111", province_id: 410000, city_id: 410100, town_id: 410105, street_id: 410105001, province_name: "河南省", city_name: "郑州市", town_name: "金水区", street_name: "花园路街道", detail_address: "丰产路88号3单元", detail: "丰产路88号3单元", is_default: 0, is_send_default: 0, after_sale_note: "", remark: "", operation_pre_check_info: { can_delete: true, allow_delete: true } },
  ];
  const shippingBills: TwinShippingBill[] = [{
    id: "bill_0001", chargeNo: "YT980000000001", logisticsNo: "", fundType: 2, settlementAmount: 350, settlementAmountYuan: "3.50",
    feeCategoryId: 600, feeName: "配送费", status: 4, settlementTime: nowSec - 3600, settleTime: nowSec - 3600, extendMap: {}, _seq: 1,
  }];
  return { orders, aftersales, parcels, products, addresses, shippingBills };
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch { return {}; }
}

const sendJson = (res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...(extraHeaders ?? {}) });
  res.end(JSON.stringify(body));
};
const parseIntParam = (raw: string | null, fb: number): number => {
  if (raw === null || raw === "") return fb;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fb;
};
const splitCommaIds = (raw: string | null | undefined): string[] =>
  raw ? [...new Set(String(raw).split(/[\s,，]+/).map((s) => s.trim()).filter(Boolean))] : [];
const normalizeCarrierDisplay = (code: string) => {
  const low = code.trim().toLowerCase(), hit = CARRIER_RULES.find(([aliases, zh]) => aliases.includes(low) || code.includes(zh));
  return hit ? { code: hit[2], name: hit[3] } : { code: low || "yunda", name: code || "韵达快递" };
};
function resolveLivePackageState(p: TwinParcel): string {
  const st = String(p.online_send_track_status ?? "").trim(), raw = String(p.packageState ?? "").trim();
  if (st === "shop_canceled" || st === "logistics_canceled" || raw === "8") return "8";
  if (p.signTime > 0 || st === "signed") return raw === "4" ? "4" : "3";
  if (p.collectTime > 0 || ["collected", "on_the_way", "delivering", "wait_pick"].includes(st)) return typeof p.packageState === "string" && ["1", "4", "5", "6", "7"].includes(raw) ? raw : "1";
  return p.packageState === "11" ? "11" : "2";
}
function deterministicRegionCode(name: string, base: number): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (Math.imul(h, 31) + name.charCodeAt(i)) >>> 0;
  return base + (h % 900);
}
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
const optNonNegInt = (v: unknown, fb: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : fb);
const parseTrimmedMap = (v: unknown): Record<string, string> | undefined => {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) { const kk = String(k).trim(), vv = String(val ?? "").trim(); if (kk && vv) out[kk] = vv; }
  return out;
};
const parseOptStr = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

export async function startDoudianDigitalTwin(opts?: DigitalTwinOptions): Promise<DigitalTwinHandle> {
  const host = opts?.host ?? "127.0.0.1", requestedPort = opts?.port ?? 0;
  const latencyProfile = opts?.latencyProfile === "realistic" ? "realistic" : "zero";
  const maxQps = typeof opts?.maxQps === "number" && Number.isFinite(opts.maxQps) && opts.maxQps > 0 ? opts.maxQps : 0;
  const strictCsrfValidation = opts?.strictCsrfValidation !== false;
  const wsHub = new TwinWsHub();

  let orders: TwinOrder[] = [], aftersales: TwinAftersale[] = [], parcels: TwinParcel[] = [];
  let products: TwinProduct[] = [], addresses: TwinAddress[] = [], shippingBills: TwinShippingBill[] = [];
  let chaosConfig: DigitalTwinChaosConfig = createDefaultChaosConfig();
  let csrfSeq = 1, csrfToken = "twin_csrf_1", csrfEnforceRequiredToken: string | null = null;
  let waybillSeq = 1, billSeq = 1, stockReqTokenSeq = 1, exportTaskSeq = 1, captchaTriggeredCount = 0, pageGotoCount = 0;
  let autoWafHits: Array<{ ts: number; heavyGoods: boolean }> = [], autoWafBlockedUntil = 0, autoWafTriggeredCount = 0, lastAutoWafReason: string | null = null;
  let qpsTokens = maxQps > 0 ? Math.max(1, maxQps) : 0, qpsLastRefillMs = Date.now(), totalExpressQuoteCalls = 0;
  let submittedOnlinePosts: TwinSubmittedOnlinePost[] = [], cancelledTrackingNos: string[] = [], stockUpdates: TwinStockUpdateRecord[] = [], auditLog: TwinAuditEntry[] = [];

  const exportTasks = new Map<string, ExportTaskRecord>(), pendingAsyncStock = new Map<string, PendingAsyncStockTask>();
  const completedAsyncStockTokens = new Set<string>(), orderSearchLookupCounts = new Map<string, number>(), expressQuoteCallCounts = new Map<string, number>();

  function reset(): void {
    ({ orders, aftersales, parcels, products, addresses, shippingBills } = buildDefaultSeedData(Math.floor(Date.now() / 1000)));
    chaosConfig = createDefaultChaosConfig();
    csrfSeq = 1; csrfToken = "twin_csrf_1"; csrfEnforceRequiredToken = null;
    waybillSeq = 1; billSeq = 2; stockReqTokenSeq = 1; exportTaskSeq = 1; captchaTriggeredCount = 0; pageGotoCount = 0;
    autoWafHits = []; autoWafBlockedUntil = 0; autoWafTriggeredCount = 0; lastAutoWafReason = null;
    qpsTokens = maxQps > 0 ? Math.max(1, maxQps) : 0; qpsLastRefillMs = Date.now(); totalExpressQuoteCalls = 0;
    submittedOnlinePosts = []; cancelledTrackingNos = []; stockUpdates = []; auditLog = [];
    exportTasks.clear(); pendingAsyncStock.clear(); completedAsyncStockTokens.clear(); orderSearchLookupCounts.clear(); expressQuoteCallCounts.clear();
  }
  reset();

  const recordAudit = (method: string, pathname: string, query: string, status: number, note?: string) => {
    auditLog.push({ ts: Date.now(), method, pathname, query, status, ...(note ? { note } : {}) });
    if (auditLog.length > 500) auditLog.splice(0, auditLog.length - 500);
  };
  const orderHasActiveAftersale = (ord: TwinOrder) => ord.product_item.some((it) => {
    const c = Number(it.aftersale_status ?? it.after_sale_info?.after_sale_status ?? 0); return c > 0 && c !== 14 && c !== 28;
  });
  const findOrderById = (id: string) => orders.find((o) => o.shop_order_id === id || o.product_item.some((p) => p.item_order_id === id));
  const expandCandidateIds = (ids: string[]) => {
    const set = new Set(ids);
    for (const oid of ids) { const ord = orders.find((o) => o.shop_order_id === oid); if (ord) for (const p of ord.product_item) if (p.item_order_id) set.add(p.item_order_id); }
    return set;
  };

  function applySnapshot2AmbushToOrderCopy(ord: TwinOrder, lookupCount: number): TwinOrder {
    const ambush = chaosConfig.snapshot2Ambush;
    if (!ambush || lookupCount < 2) return ord;
    if (ambush.orderId && ord.shop_order_id !== ambush.orderId && !ord.product_item.some((p) => p.item_order_id === ambush.orderId)) return ord;
    const cloned = structuredClone(ord);
    if (ambush.kind === "refund") {
      for (const it of cloned.product_item) { it.aftersale_status = 6; it.after_sale_info = { after_sale_status: 6, after_sale_text: "退款中", after_sale_type_text: "仅退款" }; }
      cloned.order_status_info = { ...cloned.order_status_info, order_status_text: "退款中" };
    } else if (ambush.kind === "address_changed") {
      const newAddr = { province: { name: "新疆维吾尔自治区" }, city: { name: "乌鲁木齐市" }, town: { name: "天山区" }, detail: "人民路88号（买家修改后新地址）" };
      cloned.receiver_info = { ...cloned.receiver_info, post_addr: newAddr, shop_modify_address_tag_info: [...(cloned.receiver_info.shop_modify_address_tag_info ?? []), { text: "买家已修改地址" }] };
      cloned.address_tag = [...(cloned.address_tag ?? []), { text: "修改地址" }];
      cloned.transfer_receiver_info = { post_addr: structuredClone(newAddr) };
    } else if (ambush.kind === "buyer_risk") cloned.buyer_words = ambush.buyerWords || "买家临时改地址，先别发";
    return cloned;
  }

  function checkExportChaosGate(reportKind: ReportKind): Record<string, unknown> | null {
    const g = chaosConfig.exportGate;
    if (!g || (g.reportKind && g.reportKind !== "all" && g.reportKind !== reportKind)) return null;
    if (g.verifyType) return { code: 0, data: { verify_type: g.verifyType, is_allow: false, reject_reason: g.message || `需人工完成 ${g.verifyType} 验证` } };
    if (g.cooldown) return { code: 0, msg: g.message || "导出操作过于频繁，3分钟内只能导出一次，请稍后再试", data: { is_allow: false, reject_reason: g.message || "导出冷却中，请3分钟后再试" } };
    if (g.notAllowed) return { code: 0, data: { is_allow: false, reject_reason: g.message || "当前账号暂不允许导出" } };
    return null;
  }

  function createExportTask(reportKind: ReportKind): ExportTaskRecord {
    const taskId = `twin_exp_${reportKind}_${exportTaskSeq++}`, nowSec = Math.floor(Date.now() / 1000);
    const g = chaosConfig.exportGate, gateApplies = Boolean(g && (!g.reportKind || g.reportKind === "all" || g.reportKind === reportKind));
    const encryptZip = Boolean(gateApplies && g?.passwordZip), requiredPolls = gateApplies ? optNonNegInt(g?.asyncPolls, 0) : 0;
    const dirty = Boolean(chaosConfig.dirtyExportFixtures), fmtId = (s: string) => (dirty ? `="\t${s}"` : s);
    const xlsxMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    const register = (fileName: string, contentType: string, buffer: Buffer): ExportTaskRecord => {
      const rec: ExportTaskRecord = { taskId, reportKind, fileName, contentType, buffer, createdAtSec: nowSec, pollCount: 0, requiredPolls };
      exportTasks.set(taskId, rec); return rec;
    };

    if (reportKind === "orders") {
      const rows: Array<Array<string | number>> = [dirty
        ? ["主订单编号", "子订单编号", "选购商品", "商品规格", "商品数量", "商品ID", "商家编码", "商品单价", "订单应付金额", "商品实付金额", "运费", "优惠总金额", "平台优惠", "商家优惠", "达人优惠", "支付方式", "手续费", "收件人", "收件人手机号", "省", "市", "区", "街道", "详细地址", "买家留言", "订单提交时间", "旗帜颜色", "商家备注", "订单完成时间", "支付完成时间", "APP渠道", "流量来源", "订单状态", "承诺发货时间", "售后状态", "售后原因", "快递信息", "快递单号", "快递公司", "订单类型"]
        : ["主订单编号", "子订单编号", "商家编码", "商品数量", "商品实付金额", "省", "市", "收件人", "收件人手机号", "承诺发货时间", "买家留言"]];
      let sumQty = 0, sumPayFen = 0;
      for (const ord of orders) {
        const addr = ord.transfer_receiver_info?.post_addr ?? ord.receiver_info.post_addr;
        const prov = addr.province?.name || ord.receiver_info.post_addr.province.name;
        const city = addr.city?.name || ord.receiver_info.post_addr.city.name;
        for (const it of ord.product_item) {
          if (dirty) {
            sumQty += it.combo_num; sumPayFen += it.pay_amount;
            const asCode = Number(it.aftersale_status ?? it.after_sale_info?.after_sale_status ?? 0);
            const asText = asCode === 27 ? "商家已拒绝" : it.after_sale_info?.after_sale_text || (asCode > 0 ? "退款中" : "-");
            rows.push([
              fmtId(ord.shop_order_id), fmtId(it.item_order_id), it.product_name, "默认款", it.combo_num, it.product_id,
              it.merchant_sku_code || it.code || "", (it.pay_amount / Math.max(1, it.combo_num) / 100).toFixed(2),
              (ord.pay_amount / 100).toFixed(2), (it.pay_amount / 100).toFixed(2), "0.00", "0.00", "0.00", "0.00", "0.00",
              "抖音支付", "0.00", ord.receiver_info.post_receiver, ord.receiver_info.post_tel, prov, city,
              addr.town?.name || ord.receiver_info.post_addr.town?.name || "", "", addr.detail || ord.receiver_info.post_addr.detail || "",
              ord.buyer_words || "", formatCstDateTime(ord.create_time), "灰", "", "", formatCstDateTime(ord.pay_time),
              "抖音", "小店自卖", ord.order_status_info?.order_status_text || "待发货", formatCstDateTime(ord.exp_ship_time),
              asText, asCode > 0 ? "买家申请退款" : "", "-", "", "", "普通订单",
            ]);
          } else {
            rows.push([ord.shop_order_id, it.item_order_id, it.merchant_sku_code || it.code || "", it.combo_num, (it.pay_amount / 100).toFixed(2), prov, city, ord.receiver_info.post_receiver, ord.receiver_info.post_tel, formatCstDateTime(ord.exp_ship_time), ord.buyer_words || ""]);
          }
        }
      }
      if (dirty) rows.push(["合计", "", "", "", sumQty, "", "", "", (sumPayFen / 100).toFixed(2), (sumPayFen / 100).toFixed(2), ...Array<string>(30).fill("")]);
      const csvBuf = buildCsvBuffer(rows), wrapZip = dirty && encryptZip;
      return register(wrapZip ? `orders_export_${taskId}.zip` : `orders_export_${taskId}.csv`, wrapZip ? "application/zip" : "text/csv; charset=utf-8",
        wrapZip ? buildZipArchive([{ name: `orders_export_${taskId}.csv`, content: csvBuf }], { markEncryptedBit: true, zipCryptoPassword: "twin1234" }) : csvBuf);
    }
    if (reportKind === "aftersales") {
      const rows: Array<Array<string | number>> = [["售后单号", "主订单编号", "子订单编号", "售后状态", "退货物流单号", "售后原因"],
        ...aftersales.map((a) => [fmtId(a.after_sale_info.after_sale_id), fmtId(a.order_info.shop_order_id), fmtId(a.order_info.sku_order_id || a.after_sale_info.related_id), a.after_sale_info.after_sale_status === 27 ? "商家已拒绝" : a.after_sale_info.after_sale_status_tag?.text || "退款中", a.after_sale_info.return_logistics_code || "", a.text_part?.reason_text || a.after_sale_info.reason_text || ""])];
      return register(`aftersales_export_${taskId}.xlsx`, xlsxMime, buildXlsxBuffer("售后单导出", rows, { sharedStrings: dirty, markEncryptedBit: encryptZip }));
    }
    if (reportKind === "parcels") {
      const rows: Array<Array<string | number>> = [dirty
        ? ["运单号", "主订单编号", "子订单编号", "物流商", "包裹状态", "发货时间", "揽件时间", "签收时间", "当前异常类型", "异常处理状态", "异常原因", "最新物流节点", "发件人省", "收件人省", "赔付金额", "备注"]
        : ["运单号", "主订单编号", "子订单编号", "物流商", "揽件时间", "签收时间", "当前异常类型"]];
      for (const p of parcels) {
        const o0 = p.orderList[0], parent0 = o0?.orderId || o0?.shop_order_id || "", child0 = o0?.skuOrderInfoList?.[0]?.skuOrderId || o0?.skuOrderInfoList?.[0]?.sku_order_id || parent0;
        if (dirty) {
          for (const ex of p.exceptionList.length ? p.exceptionList : [{ exceptionSubType: "COLLECT_OVERTIME", exceptionDesc: "揽收超时异常", dealState: "PENDING", reason: "快递员未按时揽收" }]) {
            const r: Array<string | number> = [p.trackNo, fmtId(parent0), fmtId(child0), p.expressName || p.express, p.packageStateDesc, formatCstDateTime(p.deliveryTime), formatCstDateTime(p.collectTime), formatCstDateTime(p.signTime), ex.exceptionSubType || ex.exceptionType || "TRANS_EXCEPTION", ex.dealState || "PENDING", ex.reason || ex.exceptionDesc || "", p.lastRouteNode || "", "浙江省", "浙江省", "0.00", ""];
            rows.push(r, [...r]);
          }
        } else {
          rows.push([p.trackNo, parent0, child0, p.expressName || p.express, formatCstDateTime(p.collectTime), formatCstDateTime(p.signTime), p.exceptionList.map((e) => e.exceptionSubType || e.exceptionDesc || e.exceptionType || "").filter(Boolean).join(";")]);
        }
      }
      return register(`parcels_export_${taskId}.xlsx`, xlsxMime, buildXlsxBuffer("包裹导出", rows, { sharedStrings: dirty, markEncryptedBit: encryptZip }));
    }
    const rows: Array<Array<string | number>> = [["账单编号", "运单号", "结算金额(元)", "费用项", "结算时间"],
      ...shippingBills.map((b) => [b.id, b.chargeNo || b.logisticsNo || "", b.settlementAmountYuan || (b.settlementAmount / 100).toFixed(2), b.feeName || String(b.feeCategoryId), formatCstDateTime(b.settlementTime || b.settleTime)])];
    if (dirty && !shippingBills.some((b) => b.settlementAmount < 0)) {
      const ref = shippingBills[0];
      rows.push([`${ref?.id ?? "bill_rev"}_reversal`, ref?.chargeNo || ref?.logisticsNo || "YT980000000001", "-3.50", "配送费（预扣）", formatCstDateTime(nowSec)]);
    }
    return register(`shipping_bills_${taskId}.xlsx`, xlsxMime, buildXlsxBuffer("运费账单", rows, { sharedStrings: dirty, markEncryptedBit: encryptZip }));
  }

  function applyStockMutation(productId: string, skuId: string, targetStock: number, reqToken: string, isAsync: boolean): boolean {
    const prod = products.find((p) => p.product_id === productId);
    const sku = prod?.spec_prices.find((s) => String(s.id) === skuId || String(s.sku_id) === skuId);
    if (!prod || !sku) return false;
    const prev = sku.stock_num;
    sku.stock_num = Math.max(0, Math.floor(targetStock));
    prod.stock_num = prod.spec_prices.reduce((acc, s) => acc + Math.max(0, s.stock_num), 0);
    stockUpdates.push({ ts: Date.now(), productId, skuId, skuCode: sku.code, previousStock: prev, targetStock: sku.stock_num, reqToken, async: isAsync });
    return true;
  }

  const getAutoWafConfig = (): AutoWafConfig => (chaosConfig.autoWaf ??= createDefaultAutoWafConfig());
  const clearAutoWafContagion = () => { autoWafBlockedUntil = 0; autoWafHits = []; chaosConfig.captchaSolved = true; };
  function computeAutoWafWindowCounts(now: number) {
    const cutoff60 = now - 60_000, cutoff10 = now - 10_000;
    let firstValid = 0;
    while (firstValid < autoWafHits.length && autoWafHits[firstValid]!.ts < cutoff60) firstValid++;
    if (firstValid > 0) autoWafHits.splice(0, firstValid);
    let reqLast10s = 0, heavyGoodsLast60s = 0;
    for (const h of autoWafHits) { if (h.ts >= cutoff10) reqLast10s++; if (h.heavyGoods) heavyGoodsLast60s++; }
    return { reqLast10s, reqLast60s: autoWafHits.length, heavyGoodsLast60s };
  }
  function getWafMetrics(now = Date.now()): AutoWafMetrics {
    const cfg = getAutoWafConfig(), counts = computeAutoWafWindowCounts(now);
    const contagionActive = cfg.enabled && autoWafBlockedUntil > now && !chaosConfig.captchaSolved;
    return { enabled: cfg.enabled, ...counts, contagionActive, contagionRemainingMs: contagionActive ? Math.max(0, autoWafBlockedUntil - now) : 0, autoWafTriggeredCount, lastAutoWafReason };
  }
  function evaluateAutoWaf(pathname: string, now = Date.now()): { action: "allow" } | { action: "block"; source: "auto_waf_contagion" | "auto_waf_trip"; reason: string } {
    const cfg = getAutoWafConfig();
    if (!cfg.enabled || !AUTO_WAF_PREFIXES.some((p) => pathname.startsWith(p))) return { action: "allow" };
    if (autoWafBlockedUntil > now && !chaosConfig.captchaSolved) {
      autoWafTriggeredCount++; captchaTriggeredCount++;
      return { action: "block", source: "auto_waf_contagion", reason: lastAutoWafReason ?? "auto_waf_contagion" };
    }
    const heavyGoods = HEAVY_GOODS_PATHS.has(pathname);
    autoWafHits.push({ ts: now, heavyGoods });
    const { reqLast10s, reqLast60s, heavyGoodsLast60s } = computeAutoWafWindowCounts(now);
    const tripReason = heavyGoods && heavyGoodsLast60s > cfg.maxHeavyGoodsPer60s ? `auto_waf_heavy_goods_60s(${heavyGoodsLast60s}>${cfg.maxHeavyGoodsPer60s})`
      : reqLast10s > cfg.maxReqPer10s ? `auto_waf_10s_burst(${reqLast10s}>${cfg.maxReqPer10s})`
      : reqLast60s > cfg.maxReqPer60s ? `auto_waf_60s_burst(${reqLast60s}>${cfg.maxReqPer60s})` : null;
    if (!tripReason) return { action: "allow" };
    autoWafBlockedUntil = now + cfg.crossEndpointContagionMs; chaosConfig.captchaSolved = false;
    lastAutoWafReason = tripReason; autoWafTriggeredCount++; captchaTriggeredCount++;
    return { action: "block", source: "auto_waf_trip", reason: tripReason };
  }

  function applyChaosConfigPatch(patch: Record<string, unknown>): void {
    for (const k of ["authExpired", "captchaSolved", "captchaBodyOnly", "dirtyExportFixtures", "autoCombine", "addAddressBlock"] as const) {
      if (typeof patch[k] === "boolean") chaosConfig[k] = patch[k];
    }
    if (["code_10008", "redirect_302", "html_200", "http_401"].includes(String(patch.authFailureMode))) chaosConfig.authFailureMode = patch.authFailureMode as DigitalTwinChaosConfig["authFailureMode"];
    if (typeof patch.csrfRotateOnce === "boolean") { chaosConfig.csrfRotateOnce = patch.csrfRotateOnce; if (!patch.csrfRotateOnce) csrfEnforceRequiredToken = null; }
    if (patch.captchaOnPath !== undefined) { chaosConfig.captchaOnPath = parseOptStr(patch.captchaOnPath); if (chaosConfig.captchaOnPath && patch.captchaSolved !== true) chaosConfig.captchaSolved = false; }
    if (["ok", "async_30001", "rate_limit_400012"].includes(String(patch.stockBehavior))) chaosConfig.stockBehavior = patch.stockBehavior as DigitalTwinChaosConfig["stockBehavior"];
    if (typeof patch.parcelDelayBeforeVisible === "number" && Number.isFinite(patch.parcelDelayBeforeVisible)) chaosConfig.parcelDelayBeforeVisible = optNonNegInt(patch.parcelDelayBeforeVisible, 0);
    if (patch.snapshot2Ambush !== undefined) { chaosConfig.snapshot2Ambush = isObj(patch.snapshot2Ambush) ? (patch.snapshot2Ambush as unknown as Snapshot2AmbushConfig) : null; orderSearchLookupCounts.clear(); expressQuoteCallCounts.clear(); totalExpressQuoteCalls = 0; }
    if (patch.carrierQuotes !== undefined) chaosConfig.carrierQuotes = isObj(patch.carrierQuotes) ? (patch.carrierQuotes as Record<string, CarrierQuoteConfig>) : undefined;
    if (Array.isArray(patch.carrierPromiseNotices)) chaosConfig.carrierPromiseNotices = patch.carrierPromiseNotices.map(String);
    if (patch.exportGate !== undefined) chaosConfig.exportGate = isObj(patch.exportGate) ? (patch.exportGate as unknown as ExportGateChaosConfig) : null;
    if (Array.isArray(patch.bookingFailOrderIds)) chaosConfig.bookingFailOrderIds = patch.bookingFailOrderIds.map(String);
    for (const k of ["failDeliverOrderIds", "partialSubmitFailOrderIds"] as const) {
      if (patch[k] !== undefined) chaosConfig[k] = Array.isArray(patch[k]) ? patch[k].map((s) => String(s).trim()).filter(Boolean) : [];
    }
    if (patch.duplicateAddressWeaverNo !== undefined) chaosConfig.duplicateAddressWeaverNo = parseOptStr(patch.duplicateAddressWeaverNo);
    if (patch.extraDummyAddressCount !== undefined) chaosConfig.extraDummyAddressCount = optNonNegInt(patch.extraDummyAddressCount, 0);
    if (patch.carrierMatchNoticeByOrderId !== undefined) chaosConfig.carrierMatchNoticeByOrderId = parseTrimmedMap(patch.carrierMatchNoticeByOrderId);
    if (patch.sendcheckWarningByOrderId !== undefined) chaosConfig.sendcheckWarningByOrderId = parseTrimmedMap(patch.sendcheckWarningByOrderId);
    if (patch.rpcErrorOnPath !== undefined) chaosConfig.rpcErrorOnPath = parseOptStr(patch.rpcErrorOnPath);
    if (patch.autoWaf !== undefined) {
      if (isObj(patch.autoWaf)) {
        const prev = getAutoWafConfig();
        chaosConfig.autoWaf = {
          enabled: typeof patch.autoWaf.enabled === "boolean" ? patch.autoWaf.enabled : prev.enabled,
          maxReqPer10s: optNonNegInt(patch.autoWaf.maxReqPer10s, prev.maxReqPer10s),
          maxReqPer60s: optNonNegInt(patch.autoWaf.maxReqPer60s, prev.maxReqPer60s),
          maxHeavyGoodsPer60s: optNonNegInt(patch.autoWaf.maxHeavyGoodsPer60s, prev.maxHeavyGoodsPer60s),
          crossEndpointContagionMs: optNonNegInt(patch.autoWaf.crossEndpointContagionMs, prev.crossEndpointContagionMs),
        };
        if (!chaosConfig.autoWaf.enabled) { autoWafBlockedUntil = 0; autoWafHits = []; }
      } else if (patch.autoWaf === null || patch.autoWaf === false) { chaosConfig.autoWaf = createDefaultAutoWafConfig(); autoWafBlockedUntil = 0; autoWafHits = []; }
    }
  }

  const server = http.createServer((req, res) => {
    void (async () => {
    const method = (req.method || "GET").toUpperCase();
    const { pathname, search: queryStr, searchParams: sp } = new URL(req.url || "/", `http://${host}`);
    let cachedJsonBody: Record<string, unknown> | undefined;
    const getJsonBody = async () => (cachedJsonBody ??= await readJsonBody(req));
    const reply = (body: unknown, note?: string, status = 200, headers?: Record<string, string>) => { recordAudit(method, pathname, queryStr, status, note); sendJson(res, status, body, headers); };
    const sendBin = (task: ExportTaskRecord) => {
      recordAudit(method, pathname, queryStr, 200, `download_bin:${task.fileName}`);
      res.writeHead(200, { "content-type": task.contentType, "content-disposition": `attachment; filename="${task.fileName}"`, "content-length": String(task.buffer.length) });
      res.end(task.buffer);
    };
    const sendAuthFailure = () => {
      const mode = chaosConfig.authFailureMode ?? "code_10008";
      if (mode === "redirect_302") { recordAudit(method, pathname, queryStr, 302, "auth_expired_302"); res.writeHead(302, { location: `/login/common?redirect=${encodeURIComponent(pathname)}`, "cache-control": "no-store" }); return res.end(); }
      if (mode === "html_200") { recordAudit(method, pathname, queryStr, 200, "auth_expired_html_200"); res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); return res.end(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>商家登录 - 抖店</title></head><body><h1>请先登录抖店商家后台</h1><form action="/login/passport" method="post"></form></body></html>`); }
      return mode === "http_401" ? reply({ code: Number(DOUDIAN_WEB_AUTH_BIZ_CODES[0] satisfies "401"), msg: "Unauthorized: session expired" }, "auth_expired_401", 401) : reply({ code: Number(DOUDIAN_WEB_AUTH_BIZ_CODES[2] satisfies "10008"), msg: "请先登录" }, "auth_expired");
    };

    if (method === "HEAD") { res.writeHead(200, { "x-ware-csrf-token": csrfToken, "x-secsdk-csrf-token": csrfToken, "cache-control": "no-store" }); return res.end(); }
    if (method === "GET" && pathname === "/__asset/momo.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=3600" });
      return res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120"><rect width="120" height="120" rx="16" fill="#eef2ff"/><circle cx="60" cy="60" r="34" fill="#293b63"/><circle cx="60" cy="60" r="14" fill="#f5c6aa"/></svg>`);
    }

    // 1. Chaos Control API
    if (pathname.startsWith("/__chaos/")) {
      if (method === "POST" && pathname === "/__chaos/reset") { reset(); return sendJson(res, 200, { ok: true, csrfToken }); }
      if (method === "POST" && pathname === "/__chaos/seed") {
        const body = await getJsonBody(), merge = body.mode === "merge";
        if (Array.isArray(body.orders)) orders = merge ? [...orders, ...(body.orders as TwinOrder[])] : (body.orders as TwinOrder[]);
        if (Array.isArray(body.aftersales)) aftersales = merge ? [...aftersales, ...(body.aftersales as TwinAftersale[])] : (body.aftersales as TwinAftersale[]);
        if (Array.isArray(body.parcels)) parcels = merge ? [...parcels, ...(body.parcels as TwinParcel[])] : (body.parcels as TwinParcel[]);
        if (Array.isArray(body.products)) products = merge ? [...products, ...(body.products as TwinProduct[])] : (body.products as TwinProduct[]);
        if (Array.isArray(body.addresses)) addresses = merge ? [...addresses, ...(body.addresses as TwinAddress[])] : (body.addresses as TwinAddress[]);
        if (Array.isArray(body.shippingBills)) { const stamped = (body.shippingBills as TwinShippingBill[]).map((b) => ({ ...b, _seq: b._seq ?? ++billSeq })); shippingBills = merge ? [...shippingBills, ...stamped] : stamped; }
        return sendJson(res, 200, { ok: true, counts: { orders: orders.length, aftersales: aftersales.length, parcels: parcels.length, products: products.length, addresses: addresses.length, shippingBills: shippingBills.length } });
      }
      if (method === "POST" && pathname === "/__chaos/config") { applyChaosConfigPatch(await getJsonBody()); return sendJson(res, 200, { ok: true, chaosConfig }); }
      if (method === "POST" && pathname === "/__chaos/captcha/solve") { clearAutoWafContagion(); return sendJson(res, 200, { ok: true, solved: true, notifiedClients: wsHub.broadcastJson({ __twinCmd: "captcha_solved" }) }); }
      if (method === "GET" && pathname === "/__chaos/captcha/status") return sendJson(res, 200, { solved: chaosConfig.captchaSolved, captchaOnPath: chaosConfig.captchaOnPath, captchaTriggeredCount });
      if (method === "POST" && pathname === "/__chaos/ws/push") {
        const body = await getJsonBody(), cmd = body.cmd ?? body.__twinCmd;
        if (cmd === "disconnect") return sendJson(res, 200, { ok: true, disconnected: wsHub.disconnectAll() });
        const outgoing = cmd === "reconnect_swap" ? { __twinCmd: "reconnect_swap" } : cmd === "captcha_solved" ? (clearAutoWafContagion(), { __twinCmd: "captcha_solved" }) : body.payload !== undefined ? body.payload : body;
        return sendJson(res, 200, { ok: true, clients: wsHub.broadcastJson(outgoing) });
      }
      if (method === "GET" && pathname === "/__chaos/state") return sendJson(res, 200, { submittedOnlinePosts, cancelledTrackingNos, stockUpdates, auditLog, wsClientsCount: wsHub.clientCount, csrfToken, captchaTriggeredCount, pageGotoCount, chaosConfig, wafMetrics: getWafMetrics() });
      return sendJson(res, 404, { ok: false, error: `Unknown chaos route: ${pathname}` });
    }

    // 2. HTML Pages, QPS & Latency
    if (method === "GET" && (pathname === "/" || pathname.startsWith("/ffa/"))) {
      pageGotoCount++; recordAudit(method, pathname, queryStr, 200, "html_page");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(renderDigitalTwinPage({ pathname, csrfToken, shopId: "D1", shopName: "小花园里(仿真孪生)" }));
    }
    if (maxQps > 0) {
      const now = Date.now();
      qpsTokens = Math.min(Math.max(1, maxQps), qpsTokens + Math.max(0, (now - qpsLastRefillMs) / 1000) * maxQps);
      qpsLastRefillMs = now;
      if (qpsTokens < 1) return reply({ code: 429, msg: "Too Many Requests: Twin QPS limit exceeded" }, "qps_limit_429", 429, { "retry-after": "1" });
      qpsTokens -= 1;
    }
    if (latencyProfile === "realistic") await new Promise<void>((r) => setTimeout(r, Math.max(1, Math.round((REALISTIC_LATENCY_MS[pathname] ?? 140) * (0.9 + Math.random() * 0.2)))));

    // 3. Session / CSRF & Risk Middleware
    if (method === "GET" && pathname === "/common/index/index") {
      if (chaosConfig.authExpired) return sendAuthFailure();
      if (csrfEnforceRequiredToken === null) csrfToken = `twin_csrf_${++csrfSeq}`;
      return reply({ code: 0, data: { token: csrfToken, shop_id: "D1", shop_name: "小花园里(仿真孪生)" } }, `csrf_rotated:${csrfToken}`, 200, { "x-ware-csrf-token": csrfToken, "x-secsdk-csrf-token": csrfToken, "set-cookie": `__token=${csrfToken}; Path=/` });
    }
    if (chaosConfig.authExpired) return sendAuthFailure();
    const pat = chaosConfig.captchaOnPath;
    if (pat && !chaosConfig.captchaSolved && (pathname === pat || pathname.includes(pat))) {
      captchaTriggeredCount++;
      return chaosConfig.captchaBodyOnly ? reply({ code: 0, data: { verify_type: "slide" } }, "captcha_body_only")
        : reply({ code: 10000, verify_data: { decision: "captcha", subtype: "slide" } }, "captcha_triggered", 200, { "bdturing-verify": "1", "x-vc-bdturing-parameters": JSON.stringify({ subtype: "slide" }) });
    }
    const autoWaf = evaluateAutoWaf(pathname);
    if (autoWaf.action === "block") {
      return reply({ code: Number(DOUDIAN_CAPTCHA_BIZ_CODE), st: Number(DOUDIAN_CAPTCHA_BIZ_CODE), msg: "操作过于频繁，请完成安全验证", verify_type: "slide", verify_data: { subtype: "slide", reason: autoWaf.reason } }, `${autoWaf.source}:${autoWaf.reason}`, 200,
        { "bdturing-verify": JSON.stringify({ subtype: "slide", type: "verify", source: autoWaf.source }), "x-vc-bdturing-parameters": JSON.stringify({ subtype: "slide" }) });
    }
    if (chaosConfig.csrfRotateOnce && method !== "GET") {
      chaosConfig.csrfRotateOnce = false; csrfToken = `twin_csrf_${++csrfSeq}`;
      if (strictCsrfValidation) csrfEnforceRequiredToken = csrfToken;
      return reply({ code: 10010, msg: "token expired" }, `csrf_rotate_once_10010:${csrfToken}`);
    }
    if (strictCsrfValidation && csrfEnforceRequiredToken !== null && method !== "GET") {
      const b = await getJsonBody();
      const supplied = [sp.get("__token") || "", typeof b.__token === "string" ? b.__token : "", String(req.headers["x-secsdk-csrf-token"] ?? ""), String(req.headers["x-ware-csrf-token"] ?? "")].map((s) => s.trim()).filter(Boolean);
      if (!supplied.includes(csrfToken)) return reply({ code: 10010, msg: "token expired" }, `csrf_strict_reject_10010:expected=${csrfToken}`);
      csrfEnforceRequiredToken = null;
    }
    if (chaosConfig.rpcErrorOnPath && pathname === chaosConfig.rpcErrorOnPath) return reply({ code: 50000, msg: "simulated_upstream_500" }, "simulated_upstream_500", 500);

    // 4. Orders
    if (method === "GET" && pathname === "/api/order/searchlist") {
      const page = Math.max(0, parseIntParam(sp.get("page"), 0)), rawPs = parseIntParam(sp.get("pageSize"), 100);
      if (rawPs > 200) return reply({ code: 602502051, st: 602502051, msg: "每页查询条数不能超过200", data: [] }, "err_602502051_pagesize_gt_200");
      const pageSize = Math.max(1, rawPs), orderIds = splitCommaIds(sp.get("order_id")), aftersaleStatus = sp.get("aftersale_status");
      let filtered = orders.slice();
      if (orderIds.length) {
        const targetSet = new Set(orderIds);
        filtered = filtered.filter((o) => targetSet.has(o.shop_order_id) || o.product_item.some((it) => targetSet.has(it.item_order_id)) || orderIds.some((tid) => tid.startsWith(`${o.shop_order_id}_`)));
      }
      if (sp.get("order_status") === "stock_up") filtered = filtered.filter((o) => o.order_status === 2);
      const materialized = orderIds.length === 0 ? filtered : filtered.map((o) => {
        const next = (orderSearchLookupCounts.get(o.shop_order_id) ?? 0) + 1;
        orderSearchLookupCounts.set(o.shop_order_id, next);
        return applySnapshot2AmbushToOrderCopy(o, next);
      });
      const finalFiltered = aftersaleStatus === "1" ? materialized.filter((o) => !orderHasActiveAftersale(o)) : aftersaleStatus === "2" ? materialized.filter(orderHasActiveAftersale) : materialized;
      const sorted = finalFiltered.sort((a, b) => (b.create_time || 0) - (a.create_time || 0));
      const sliced = sorted.slice(page * pageSize, (page + 1) * pageSize);
      return reply({ code: 0, st: 0, total: sorted.length, data: sliced }, `rows=${sliced.length}/${sorted.length}`);
    }
    if (method === "GET" && pathname === "/api/order/tabcnt") {
      const nowSec = Math.floor(Date.now() / 1000), stockUp = orders.filter((o) => o.order_status === 2).length;
      const expShip = orders.filter((o) => o.order_status === 2 && o.exp_ship_time > 0 && o.exp_ship_time - nowSec <= 24 * 3600).length;
      return reply({ code: 0, data: { stock_up: stockUp, exp_ship: expShip } }, `stock_up=${stockUp}`);
    }

    // 5. Aftersales
    if (method === "POST" && pathname === "/after_sale/pc/list") {
      const body = await getJsonBody();
      const rawPage = Number(body.page ?? parseIntParam(sp.get("page"), 1));
      const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
      const pageSize = Math.max(1, Math.min(200, Number(body.pageSize ?? parseIntParam(sp.get("pageSize"), 100)) || 100));
      const searchIds = splitCommaIds(typeof body.search_id === "string" ? body.search_id : typeof body.order_id === "string" ? body.order_id : undefined);
      const applyStart = Number(body.apply_time_start ?? 0), applyEnd = Number(body.apply_time_end ?? 0);
      let filtered = aftersales.slice();
      if (searchIds.length) {
        const set = new Set(searchIds);
        filtered = filtered.filter((a) => [a.after_sale_info.related_id, a.after_sale_info.shop_order_id, a.order_info.shop_order_id, a.order_info.sku_order_id || "", ...(a.order_info.related_order_info ?? []).flatMap((r) => [r.sku_order_id, r.order_id || ""])].some((id) => id && set.has(id)));
      } else {
        if (Number.isFinite(applyStart) && applyStart > 0) filtered = filtered.filter((a) => a.after_sale_info.apply_time >= applyStart);
        if (Number.isFinite(applyEnd) && applyEnd > 0) filtered = filtered.filter((a) => a.after_sale_info.apply_time <= applyEnd);
      }
      const orderBy = (Array.isArray(body.order_by) ? String(body.order_by[0] ?? "") : typeof body.order_by === "string" ? body.order_by : "apply_time desc").trim().toLowerCase();
      const sortAsc = /\basc\b/.test(orderBy), byUpd = /update_time/.test(orderBy);
      filtered.sort((a, b) => {
        const va = byUpd ? a.after_sale_info.update_time || 0 : a.after_sale_info.apply_time || 0;
        const vb = byUpd ? b.after_sale_info.update_time || 0 : b.after_sale_info.apply_time || 0;
        return sortAsc ? va - vb : vb - va;
      });
      const offset = (page - 1) * pageSize;
      const sliced = filtered.slice(offset, offset + pageSize).map((a) => {
        const { after_sale_status_desc: desc, platform_auto_deal: _auto, ...rest } = a.after_sale_info;
        return { ...a, after_sale_info: { ...rest, after_sale_status_tag: rest.after_sale_status === 27 ? { text: "商家已拒绝" } : rest.after_sale_status_tag ?? { text: desc || "退款中" } } };
      });
      return reply({ code: 0, st: 0, total: filtered.length, data: { items: sliced, has_more: offset + sliced.length < filtered.length, ftf_map: null } }, `items=${sliced.length}/${filtered.length}`);
    }
    if (method === "GET" && pathname === "/shopuser/aftersale/counts") {
      const cnt = (fn: (a: TwinAftersale) => boolean) => aftersales.filter(fn).length;
      const waitAudit = cnt((a) => a.after_sale_info.after_sale_status === 6);
      return reply({ code: 0, data: {
        wait_shop_audit_aggregate_count: waitAudit, wait_shop_receive_or_send_aggregate_count: cnt((a) => a.after_sale_info.after_sale_status === 11),
        wait_user_deal_aggregate_count: cnt((a) => a.after_sale_info.after_sale_status === 7 || a.after_sale_info.after_sale_status === 27),
        dispute_aggregate_count: cnt((a) => a.after_sale_info.after_sale_status === 29),
        platform_auto_deal_aggregate_count: cnt((a) => a.after_sale_info.platform_auto_deal === true || [12, 30, 39].includes(a.after_sale_info.after_sale_status)),
        all_audit: waitAudit,
      } });
    }

    // 6. Parcels
    if (method === "GET" && pathname === "/shopuser/power/getPackageList") {
      const startSec = parseIntParam(sp.get("deliveryTimeStart"), 0), endSec = parseIntParam(sp.get("deliveryTimeEnd"), 0);
      if (startSec > 0 && endSec > 0 && endSec - startSec > 30 * 86400) return reply({ code: 10001, msg: "查询时间跨度不能超过30天" }, "err_10001_range_gt_30d");
      const rawPage = sp.get("page") !== null ? parseIntParam(sp.get("page"), 0) : 1;
      if (rawPage <= 0) return reply({ code: 10002, msg: "invalid page", data: {} }, "err_10002_invalid_page");
      const pageSize = Math.max(1, Math.min(200, parseIntParam(sp.get("pageSize"), 100)));
      const visible: TwinParcel[] = [];
      for (const p of parcels) { if (typeof p.visibleAfterReads === "number" && p.visibleAfterReads > 0) p.visibleAfterReads -= 1; else visible.push(p); }
      const wantStates = new Set(splitCommaIds(sp.get("packageState")));
      const filtered = visible.filter((p) => (startSec <= 0 || p.deliveryTime >= startSec) && (endSec <= 0 || p.deliveryTime <= endSec) && (wantStates.size === 0 || wantStates.has(resolveLivePackageState(p)))).sort((a, b) => (b.deliveryTime || 0) - (a.deliveryTime || 0));
      const offset = (rawPage - 1) * pageSize;
      const sliced = filtered.slice(offset, offset + pageSize).map((p) => {
        const st = resolveLivePackageState(p);
        const stDesc = st === "8" ? "已取消" : st === "3" || st === "4" ? "已签收" : st === "1" ? "已揽收" : "待揽收";
        const route = st === "8" ? "商家已取消寄件" : st === "3" || st === "4" ? "快件已签收" : st === "1" ? "快递员已揽收" : "等待快递员上门揽收";
        return {
          trackNo: p.trackNo, express: p.express, expressName: p.expressName, deliveryTime: p.deliveryTime, collectTime: p.collectTime,
          signTime: p.signTime, updateTime: p.updateTime, packageState: st, packageStateDesc: p.packageStateDesc || stDesc,
          online_send_track_status: p.online_send_track_status, deliver_goods_status: p.deliver_goods_status, buttons: p.buttons, lastRouteNode: p.lastRouteNode ?? route,
          orderList: p.orderList.map((o) => {
            const pid = o.orderId ?? o.shop_order_id ?? "", skus = (o.skuOrderInfoList ?? []).map((ch) => ({ skuOrderId: ch.skuOrderId ?? ch.sku_order_id ?? pid }));
            return { orderId: pid, skuOrderInfoList: skus.length ? skus : [{ skuOrderId: pid }] };
          }),
          exceptionList: p.exceptionList.map((ex, idx) => {
            const done = Boolean(ex.statusDesc && /已完结|已处理|已忽略/.test(ex.statusDesc));
            return {
              uniqIdTail: ex.uniqIdTail ?? `${p.trackNo.slice(-4)}_${idx + 1}`, exceptionType: ex.exceptionType ?? "LOGISTICS_EXCEPTION",
              exceptionSubType: ex.exceptionSubType ?? "TRANS_EXCEPTION", exceptionStatus: ex.exceptionStatus ?? (done ? "done" : "work"),
              exceptionDesc: ex.exceptionDesc ?? ex.exceptionName ?? ex.reason ?? "包裹物流异常",
              dealState: ex.dealState ?? (done ? "DONE" : "PENDING"), reason: ex.reason ?? ex.exceptionDesc ?? ex.exceptionName ?? "包裹物流异常",
            };
          }),
        };
      });
      return reply({ code: 0, data: { list: sliced, total: filtered.length } }, `list=${sliced.length}/${filtered.length}`);
    }
    if (method === "GET" && pathname === "/shopuser/power/getPackageFastTagInfo") {
      const visible = parcels.filter((p) => !p.visibleAfterReads || p.visibleAfterReads <= 0);
      let ShippedCount = 0, ReceivedCount = 0, CancelCount = 0, TransitCount = 0, DeliveryCount = 0, ReadyPickCount = 0;
      let SignedCount = 0, RejectionCount = 0, CompensateWarningCount = 0, AfterSaleWarningCount = 0, UrgeCollectionCount = 0;
      for (const p of visible) {
        const st = resolveLivePackageState(p), exText = (e: TwinParcelException) => `${e.exceptionSubType ?? ""} ${e.exceptionDesc ?? ""}`;
        if (st === "2" || st === "11") ShippedCount++; else if (st === "1") ReceivedCount++; else if (st === "8") CancelCount++; else if (st === "3") SignedCount++;
        if (p.online_send_track_status === "on_the_way" || st === "4") TransitCount++;
        if (p.online_send_track_status === "delivering" || st === "5") DeliveryCount++;
        if (p.online_send_track_status === "wait_pick" || st === "6") ReadyPickCount++;
        if (p.online_send_track_status === "returned" || p.exceptionList.some((e) => /REJECT|拒收|退回/i.test(exText(e)))) RejectionCount++;
        if (p.exceptionList.some((e) => /COMPENSATE|赔付/i.test(exText(e)))) CompensateWarningCount++;
        if ((st === "2" || st === "11") && p.exceptionList.some((e) => /COLLECT|揽收/i.test(exText(e)))) UrgeCollectionCount++;
        if (p.orderList.some((o) => { const ord = orders.find((x) => x.shop_order_id === (o.orderId ?? o.shop_order_id)); return Boolean(ord && orderHasActiveAftersale(ord)); })) AfterSaleWarningCount++;
      }
      return reply({ code: 0, data: { Total: visible.length, ShippedCount, ReceivedCount, CancelCount, TransitCount, DeliveryCount, ReadyPickCount, SignedCount, RejectionCount, QuickRefundCount: 0, CompensateWarningCount, AfterSaleWarningCount, UrgeCollectionCount } });
    }
    if (method === "GET" && pathname === "/shopuser/power/getExceptionPackageAggr") {
      const counts = new Map<string, number>();
      for (const p of parcels) {
        if (p.visibleAfterReads && p.visibleAfterReads > 0) continue;
        for (const ex of p.exceptionList) {
          if (ex.dealState === "DONE" || ex.dealState === "IGNORED" || ex.exceptionStatus === "done" || ex.exceptionStatus === "closed" || (ex.statusDesc && /已完结|已处理|已忽略/.test(ex.statusDesc))) continue;
          const k = ex.exceptionSubType || ex.exceptionType || ex.exceptionName || "TRANS_EXCEPTION";
          counts.set(k, (counts.get(k) ?? 0) + 1);
        }
      }
      return reply({ code: 0, data: [...counts.entries()].map(([exceptionSubType, exceptionSubTypeCount]) => ({ exceptionSubType, exceptionSubTypeCount })) });
    }
    if (method === "GET" && pathname === "/api/order/searchPackageList") {
      const page = Math.max(0, parseIntParam(sp.get("page"), 0)), effectiveSize = Math.max(10, Math.min(200, parseIntParam(sp.get("pageSize"), 50)));
      const qIds = splitCommaIds(sp.get("order_id_or_track_no")), deliverStatus = sp.get("deliver_goods_status")?.trim();
      let filtered = deliverStatus ? parcels.filter((p) => p.deliver_goods_status === deliverStatus) : parcels.slice();
      if (qIds.length) {
        const set = new Set(qIds);
        filtered = filtered.filter((p) => set.has(p.trackNo) || p.orderList.some((o) => (o.shop_order_id && set.has(o.shop_order_id)) || (o.orderId && set.has(o.orderId)) || (o.skuOrderInfoList ?? []).some((ch) => (ch.skuOrderId && set.has(ch.skuOrderId)) || (ch.sku_order_id && set.has(ch.sku_order_id)))));
      }
      filtered.sort((a, b) => (b.deliveryTime || 0) - (a.deliveryTime || 0));
      const sliced = filtered.slice(page * effectiveSize, (page + 1) * effectiveSize).map((p) => ({
        tracking_no: p.trackNo, logistics_company_code: p.express, logistics_company_name: p.expressName,
        online_send_track_status: p.online_send_track_status, deliver_goods_status: p.deliver_goods_status, buttons: p.buttons, fetch_tracking_no_time: p.deliveryTime,
        order_list: p.orderList.map((o) => {
          const pid = o.shop_order_id ?? o.orderId ?? "", oid = o.orderId ?? o.shop_order_id ?? "", chs = o.skuOrderInfoList ?? [];
          return { shop_order_id: pid, order_id: oid, product_item: chs.length ? chs.map((c) => ({ item_order_id: c.skuOrderId ?? c.sku_order_id ?? oid, sku_order_id: c.skuOrderId ?? c.sku_order_id ?? oid })) : [{ item_order_id: oid, sku_order_id: oid }] };
        }),
      }));
      return reply({ code: 0, st: 0, page, size: effectiveSize, total: filtered.length, data: sliced }, `pkgs=${sliced.length}/${filtered.length},size=${effectiveSize}`);
    }

    // 7. Products & Stock
    if (method === "GET" && pathname === "/product/tproduct/list") {
      const page = Math.max(0, parseIntParam(sp.get("page"), 0)), pageSize = Math.max(1, Math.min(200, parseIntParam(sp.get("pageSize"), 100)));
      const sorted = products.slice().sort((a, b) => (b.audit_time || 0) - (a.audit_time || 0));
      const sliced = sorted.slice(page * pageSize, (page + 1) * pageSize).map(({ spec_prices, req_token: _r, sku_lock_infos: _l, ...rest }) => ({ ...rest, skus: spec_prices.map(({ code: _omitCode, ...s }) => s) }));
      return reply({ code: 0, total: sorted.length, data: sliced }, `products=${sliced.length}/${sorted.length}`);
    }
    if (method === "GET" && pathname === "/product/tproduct/previewOnline") {
      const pid = (sp.get("product_id") || "").trim(), prod = pid ? products.find((p) => p.product_id === pid) : undefined;
      return prod ? reply({ code: 0, data: { product_id: prod.product_id, req_token: prod.req_token, sku_lock_infos: prod.sku_lock_infos, spec_prices: prod.spec_prices } }, `product_id=${prod.product_id}`) : reply({ code: 10004, msg: "商品不存在", data: null }, "product_not_found");
    }
    if (method === "POST" && (pathname === "/stock/manage/edit" || pathname === "/product/tproduct/updateStock")) {
      const body = await getJsonBody();
      if (chaosConfig.stockBehavior === "rate_limit_400012") return reply({ code: Number(DOUDIAN_CAPTCHA_BIZ_CODE), msg: "操作过于频繁，请完成安全验证" }, "stock_rate_limit_400012");
      const isManageEdit = pathname === "/stock/manage/edit";
      const rawItems = Array.isArray(isManageEdit ? body.stock_list : body.stock_items) ? ((isManageEdit ? body.stock_list : body.stock_items) as Array<Record<string, unknown>>) : [];
      if (!rawItems.length) return reply({ code: 10002, msg: `${isManageEdit ? "stock_list" : "stock_items"} 不能为空` }, "stock_items_empty");
      const fallbackProductId = String(body.product_id ?? "").trim(), providedReqToken = typeof body.req_token === "string" ? body.req_token.trim() : "";
      const validated: Array<{ productId: string; skuId: string; targetStock: number }> = [];
      const touchedProds = new Set<TwinProduct>();
      for (const item of rawItems) {
        const itemPid = String((isManageEdit ? item?.product_id : undefined) ?? fallbackProductId).trim();
        const prod = products.find((p) => p.product_id === itemPid);
        if (!prod) return reply({ code: 10002, msg: "商品不存在" }, "stock_product_not_found");
        if (!isManageEdit && providedReqToken && prod.req_token && providedReqToken !== prod.req_token) return reply({ code: 10005, msg: "req_token 已失效，请重新获取 previewOnline" }, "stock_req_token_mismatch");
        const skuId = String(item?.sku_id ?? "").trim();
        const sku = prod.spec_prices.find((s) => String(s.id) === skuId || String(s.sku_id) === skuId);
        if (!sku) return reply({ code: 10002, msg: `SKU ${skuId} 不存在` }, "stock_sku_not_found");
        const rawBase = isManageEdit ? item?.stock_base_num : ((isObj(item.stock_inc_info) ? item.stock_inc_info : undefined)?.stock_base_num ?? item.stock_base_num);
        const hasBase = rawBase !== undefined && rawBase !== null && rawBase !== "";
        if (hasBase && (!Number.isFinite(Number(rawBase)) || Number(rawBase) !== sku.stock_num)) {
          return reply({ code: 10006, msg: `库存版本冲突 (CAS): sku=${skuId} expected=${Number(rawBase)} actual=${sku.stock_num}` }, `stock_cas_conflict:${skuId}`);
        }
        const baseNum = hasBase ? Number(rawBase) : sku.stock_num;
        const targetStock = isManageEdit ? baseNum + Number(item?.stock_incr_num ?? Number.NaN) : Number(item?.stock_num ?? Number.NaN);
        if (!skuId || !Number.isFinite(targetStock) || targetStock < 0) return reply({ code: 10002, msg: `无效库存项: ${skuId || "(empty)"}` }, "stock_invalid_item");
        validated.push({ productId: prod.product_id, skuId, targetStock: Math.floor(targetStock) });
        touchedProds.add(prod);
      }
      const reqToken = providedReqToken || `req_${++stockReqTokenSeq}_${Date.now()}`;
      if (chaosConfig.stockBehavior === "async_30001") {
        pendingAsyncStock.set(reqToken, { reqToken, items: validated, pollCount: 0 });
        return reply({ code: 30001, msg: "异步库存任务处理中", data: { req_token: reqToken } }, `stock_async_30001:${reqToken}`);
      }
      for (const it of validated) applyStockMutation(it.productId, it.skuId, it.targetStock, reqToken, false);
      for (const prod of touchedProds) prod.req_token = `twin_req_token_${++stockReqTokenSeq}`;
      return reply({ code: 0, data: isManageEdit ? null : { status: 2 }, msg: "success" }, `stock_updated:${validated.map((x) => `${x.skuId}->${x.targetStock}`).join(",")}`);
    }
    if (method === "GET" && pathname === "/product/tproduct/checkReqComplete") {
      const reqToken = (sp.get("req_token") || "").trim(), pending = pendingAsyncStock.get(reqToken);
      if (!pending) return reqToken && completedAsyncStockTokens.has(reqToken) ? reply({ code: 0, data: { status: 2 } }, "checkReqComplete_already_done") : reply({ code: 10004, msg: "req_token 不存在或已过期", data: null }, "checkReqComplete_unknown_token");
      if (++pending.pollCount < 2) return reply({ code: 0, data: { status: 1 } }, `checkReqComplete_poll_${pending.pollCount}`);
      pendingAsyncStock.delete(reqToken); completedAsyncStockTokens.add(reqToken);
      const touchedIds = new Set<string>();
      for (const it of pending.items) { applyStockMutation(it.productId, it.skuId, it.targetStock, reqToken, true); touchedIds.add(it.productId); }
      for (const pid of touchedIds) {
        const prod = products.find((p) => p.product_id === pid);
        if (prod) prod.req_token = `twin_req_token_${++stockReqTokenSeq}`;
      }
      return reply({ code: 0, data: { status: 2 } }, `checkReqComplete_committed:${pending.items.map((x) => `${x.skuId}->${x.targetStock}`).join(",")}`);
    }

    // 8. Addresses & Shipping Bills
    if (method === "GET" && pathname === "/shopuser/tshopuser/getAfterSaleList") {
      const rawPage = sp.get("page") !== null ? parseIntParam(sp.get("page"), 0) : 1;
      if (rawPage <= 0) return reply({ st: 602114002, code: 602114002, msg: "请输入正确的页码", data: null }, "err_602114002_invalid_page");
      const pageSize = Math.max(1, Math.min(500, parseIntParam(sp.get("pageSize"), 200))), keyword = (sp.get("keyword") || "").trim().toUpperCase();
      const enrich = (a: TwinAddress): TwinAddress => ({
        ...a, address_id: a.address_id ?? a.id,
        province_id: a.province_id ?? deterministicRegionCode(a.province_name || "浙江省", 330000),
        city_id: a.city_id ?? deterministicRegionCode(a.city_name || "杭州市", 330100),
        town_id: a.town_id ?? deterministicRegionCode(a.town_name || "西湖区", 330100),
        street_id: a.street_id ?? deterministicRegionCode(a.street_name || "核心街道", 330100000),
      });
      const materialized = addresses.map(enrich);
      if (chaosConfig.duplicateAddressWeaverNo) {
        const dupKey = chaosConfig.duplicateAddressWeaverNo.trim().toUpperCase();
        const orig = materialized.find((a) => `${a.user_name} ${a.remark}`.toUpperCase().includes(dupKey));
        if (orig) { const dupId = `${orig.address_id ?? orig.id}_dup`; materialized.push(enrich({ ...structuredClone(orig), id: dupId, address_id: dupId, detail_address: `${orig.detail_address} 副址`, detail: `${orig.detail} 副址`, is_default: 0, is_send_default: 0 })); }
      }
      for (let i = 1; i <= optNonNegInt(chaosConfig.extraDummyAddressCount, 0); i++) {
        const seq = String(i).padStart(4, "0"), dummyId = `addr_dummy_${seq}`;
        materialized.push(enrich({ id: dummyId, address_id: dummyId, user_name: `DUMMY-${seq} 占位地址`, mobile: `137${String(10000000 + i).slice(-8)}`, province_id: 320000, city_id: 320500, town_id: 320509, street_id: 320509001, province_name: "江苏省", city_name: "苏州市", town_name: "工业园区", street_name: "湖西街道", detail_address: `星海街${i}号`, detail: `星海街${i}号`, is_default: 0, is_send_default: 0, after_sale_note: "", remark: "", operation_pre_check_info: { can_delete: true, allow_delete: true } }));
      }
      const filtered = keyword ? materialized.filter((a) => `${a.user_name} ${a.mobile} ${a.province_name} ${a.city_name} ${a.town_name} ${a.detail_address} ${a.remark}`.toUpperCase().includes(keyword)) : materialized;
      const offset = (rawPage - 1) * pageSize, sliced = filtered.slice(offset, offset + pageSize);
      const defaultAddr = materialized.find((a) => a.is_default === 1 || a.is_send_default === 1) ?? materialized[0] ?? null;
      return reply({ code: 0, st: 0, total: filtered.length, data: { address_list: sliced, address_aggregate_list: sliced, default_address: defaultAddr, normal_address_count: filtered.length, abnormal_address_count: 0, total: filtered.length } }, `addrs=${sliced.length}/${filtered.length}`);
    }
    if (method === "GET" && pathname === "/shopuser/tshopuser/shopAddressPreCheck") return reply({ code: 0, data: { add_address_block: chaosConfig.addAddressBlock } });
    if (method === "GET" && pathname === "/api/sc/onlinedeliver/settlement/QuerySettlementList") {
      const rawPage = sp.get("page") !== null ? parseIntParam(sp.get("page"), 0) : 1;
      if (rawPage <= 0) return reply({ errno: 0, st: 0, code: 10000, msg: "invalid page", data: {} }, "err_10000_invalid_page");
      const pageSize = Math.max(1, Math.min(500, parseIntParam(sp.get("pageSize"), 200)));
      const startSec = parseIntParam(sp.get("settleTimeStart"), 0), endSec = parseIntParam(sp.get("settleTimeEnd"), 0);
      const filtered = shippingBills.filter((b) => (startSec <= 0 || (b.settlementTime || b.settleTime) >= startSec) && (endSec <= 0 || (b.settlementTime || b.settleTime) <= endSec))
        .sort((a, b) => (b.settlementTime || b.settleTime || 0) - (a.settlementTime || a.settleTime || 0) || (b._seq ?? 0) - (a._seq ?? 0));
      const offset = (rawPage - 1) * pageSize;
      const sliced = filtered.slice(offset, offset + pageSize).map((b) => {
        const feeCatId = typeof b.feeCategoryId === "number" ? b.feeCategoryId : /预扣|PRE/i.test(`${b.feeCategoryId} ${b.feeName}`) ? 601 : 600;
        const cleanExtend: Record<string, unknown> = {};
        if (isObj(b.extendMap)) for (const [k, v] of Object.entries(b.extendMap)) if (k !== "charge_node" && k !== "biz_no") cleanExtend[k] = v;
        const amtFen = Math.round(b.settlementAmount);
        return {
          id: b.id, chargeNo: b.chargeNo || b.logisticsNo || "", logisticsNo: "", fundType: b.fundType ?? 2,
          feeCategoryId: feeCatId, feeName: feeCatId === 601 ? "配送费（预扣）" : "配送费",
          settlementAmount: amtFen, settlementAmountYuan: (amtFen / 100).toFixed(2), status: b.status ?? 4,
          settlementTime: b.settlementTime || b.settleTime, settleTime: b.settleTime || b.settlementTime, extendMap: cleanExtend,
        };
      });
      return reply({ code: 0, st: 0, errno: 0, data: { list: sliced, total: filtered.length } }, `bills=${sliced.length}/${filtered.length}`);
    }

    // 9. Online Post Direct RPC
    if (method === "GET" && pathname === "/api/order/getPackageConfig") {
      const pkgCfg = { config_key: "package_combine_config", config_value: JSON.stringify({ auto_combine: chaosConfig.autoCombine }) };
      return reply({ code: 0, package_config: pkgCfg, data: { package_config: pkgCfg } }, `auto_combine=${chaosConfig.autoCombine}`);
    }
    if (method === "POST" && pathname === "/api/order/sendcheck") {
      const body = await getJsonBody(), reqOrderIds = Array.isArray(body.orderIds) ? body.orderIds.map(String) : [];
      const doubleCheckDetail: Array<{ title: string; subTitle: string }> = [], ambush = chaosConfig.snapshot2Ambush;
      if (ambush && ["refund", "address_changed", "buyer_risk"].includes(ambush.kind)) {
        const hit = !ambush.orderId || reqOrderIds.some((id) => id === ambush.orderId || id.startsWith(`${ambush.orderId}_`)) || orders.some((o) => reqOrderIds.includes(o.shop_order_id) && o.product_item.some((p) => p.item_order_id === ambush.orderId));
        if (hit && (ambush.onSendcheck === true || reqOrderIds.some((id) => (orderSearchLookupCounts.get(id) ?? 0) >= 2))) {
          doubleCheckDetail.push({ title: ambush.kind === "refund" ? "订单存在退款申请" : "买家已修改收货地址", subTitle: ambush.alertMessage || "请核实订单最新状态后再发货" });
        }
      }
      for (const oid of reqOrderIds) {
        const ord = findOrderById(oid);
        if (ord && orderHasActiveAftersale(ord)) doubleCheckDetail.push({ title: "订单存在售后/退款", subTitle: `订单 ${oid} 处于售后中，不可发货` });
      }
      if (chaosConfig.sendcheckWarningByOrderId) {
        const cids = expandCandidateIds(reqOrderIds);
        for (const item of Array.isArray(body.sendList) ? (body.sendList as Array<Record<string, unknown>>) : []) {
          if (item?.orderId) cids.add(String(item.orderId));
          for (const pi of Array.isArray(item?.productItem) ? (item.productItem as Array<Record<string, unknown>>) : []) if (pi?.skuOrderId) cids.add(String(pi.skuOrderId));
        }
        const seen = new Set<string>();
        for (const cid of cids) { const w = chaosConfig.sendcheckWarningByOrderId[cid]; if (w && !seen.has(w)) { seen.add(w); doubleCheckDetail.push({ title: "发货前校验拦截", subTitle: w }); } }
      }
      return reply({ code: 0, data: { doubleCheckDetail, dis_continue_btn: doubleCheckDetail.length > 0, needSerialNoShopOrders: [] } }, `alerts=${doubleCheckDetail.length}`);
    }
    if (method === "POST" && pathname === "/api/order/get_online_send_express_info") {
      const body = await getJsonBody(), shopOrderList = Array.isArray(body.shop_order_list) ? (body.shop_order_list as Array<Record<string, unknown>>) : [];
      const pkgCount = Math.max(1, shopOrderList.length);
      const reqShopIds = shopOrderList.flatMap((e) => (Array.isArray(e.order_base) ? (e.order_base as Array<Record<string, unknown>>) : []).map((b) => String(b?.shop_order_id ?? "")).filter(Boolean));
      totalExpressQuoteCalls++;
      let maxCalls = 0;
      for (const sid of reqShopIds) { const next = (expressQuoteCallCounts.get(sid) ?? 0) + 1; expressQuoteCallCounts.set(sid, next); if (next > maxCalls) maxCalls = next; }
      const ambush = chaosConfig.snapshot2Ambush;
      let freightJumpFen: number | null = null;
      if (ambush?.kind === "freight_jump") {
        const match = !ambush.orderId || reqShopIds.includes(ambush.orderId) || orders.some((o) => reqShopIds.includes(o.shop_order_id) && o.product_item.some((p) => p.item_order_id === ambush.orderId));
        if (match && (ambush.onSecondCallOnly === false || maxCalls >= 2 || (!ambush.orderId && totalExpressQuoteCalls >= 2))) {
          freightJumpFen = Number.isFinite(ambush.freightFen) ? Number(ambush.freightFen) : 2500;
        }
      }
      const expressInfo = Object.entries(chaosConfig.carrierQuotes ?? DEFAULT_CARRIER_QUOTES).map(([code, q]) => {
        const norm = normalizeCarrierDisplay(code), perPkgFen = freightJumpFen ?? q.costFen;
        return {
          logistics_company_code: norm.code, logistics_company_name: q.name || norm.name, cant_send: Boolean(q.cantSend),
          express_remark: q.remark || "", total_cost: perPkgFen * pkgCount, total_logistics_cost: perPkgFen * pkgCount,
          price_infos: Array.from({ length: pkgCount }, (_, i) => ({ shop_order_id: reqShopIds[i] || "", logistics_cost: perPkgFen, insured_cost: 0 })),
        };
      });
      return reply({ code: 0, data: { express_info: expressInfo, fail_order_ids: [], send_address_uncovered: null } }, `pkgs=${pkgCount}${freightJumpFen !== null ? `,freight_jump=${freightJumpFen}` : ""}`);
    }
    if (method === "GET" && pathname === "/api/order/is_tracking_no_and_logistics_company_match") {
      const notices = [...(chaosConfig.carrierPromiseNotices ?? [])];
      if (chaosConfig.carrierMatchNoticeByOrderId) {
        for (const cid of expandCandidateIds(splitCommaIds(sp.get("shop_order_ids")))) {
          const txt = chaosConfig.carrierMatchNoticeByOrderId[cid]; if (txt && !notices.includes(txt)) notices.push(txt);
        }
      }
      return reply({ code: 0, data: { notice_message_list: notices } }, notices.length ? `notices=${notices.length}` : undefined);
    }
    if (method === "POST" && pathname === "/api/order/create_online_send_track_nos_and_deliver_goods") {
      const body = await getJsonBody(), carrier = normalizeCarrierDisplay(String(body.logistics_company_code ?? "").trim() || "yunda");
      const addr = isObj(body.address) ? body.address : {}, shopOrderList = Array.isArray(body.shop_order_list) ? (body.shop_order_list as Array<Record<string, unknown>>) : [];
      const partialFailSet = new Set(chaosConfig.partialSubmitFailOrderIds ?? []), failSet = new Set(chaosConfig.bookingFailOrderIds ?? []), failDeliverSet = new Set(chaosConfig.failDeliverOrderIds ?? []);
      const nowSec = Math.floor(Date.now() / 1000);
      const senderValid = Boolean(String(addr.user_name ?? addr.reciever_name ?? addr.contact_name ?? "").trim()) && Boolean(String(addr.mobile ?? addr.phone ?? "").trim()) && Boolean(String(addr.detail_address ?? addr.detail ?? addr.province_name ?? addr.province ?? "").trim());
      const carrierQuote = Object.entries(chaosConfig.carrierQuotes ?? DEFAULT_CARRIER_QUOTES).find(([c]) => normalizeCarrierDisplay(c).code === carrier.code)?.[1];
      const carrierCostFen = carrierQuote?.costFen ?? 350;
      const successFetch: Array<Record<string, unknown>> = [], successDeliver: Array<Record<string, unknown>> = [];
      const failFetch: Array<Record<string, unknown>> = [], failDeliver: Array<Record<string, unknown>> = [];
      const bookedOrderIds: string[] = [], bookedTrackNos: string[] = [];
      const findInSet = (sids: string[], set: Set<string>) => sids.find((id) => set.has(id) || Boolean(findOrderById(id)?.product_item.some((p) => set.has(p.item_order_id))));
      const hasActiveParcel = (sid: string) => parcels.some((p) => p.online_send_track_status !== "shop_canceled" && p.online_send_track_status !== "logistics_canceled" && resolveLivePackageState(p) !== "8" && p.orderList.some((o) => o.shop_order_id === sid || o.orderId === sid || (o.skuOrderInfoList ?? []).some((ch) => ch.skuOrderId === sid || ch.sku_order_id === sid)));

      for (const pkgEntry of shopOrderList) {
        const sids = (Array.isArray(pkgEntry.order_base) ? (pkgEntry.order_base as Array<Record<string, unknown>>) : []).map((b) => String(b?.shop_order_id ?? "").trim()).filter(Boolean);
        if (!sids.length) continue;
        const pushFail = (id: string, msg: string, list = [{ shop_order_id: id }]) => { failFetch.push({ shop_order_id: id, shop_order_list: list, fail_msg: msg }); };
        if (!senderValid) { pushFail(sids[0]!, "发件人地址缺失或无效", sids.map((id) => ({ shop_order_id: id }))); continue; }
        if (carrierQuote?.cantSend) { pushFail(sids[0]!, "该物流商暂不支持揽收（cant_send）", sids.map((id) => ({ shop_order_id: id }))); continue; }
        const pFail = findInSet(sids, partialFailSet); if (pFail) { pushFail(pFail, "超区无法揽收"); continue; }
        const bFail = findInSet(sids, failSet); if (bFail) { pushFail(bFail, "订单风控拦截或已售后，取号失败"); continue; }

        let valErr: { id: string; msg: string } | null = null;
        const matchedOrders: TwinOrder[] = [];
        for (const sid of sids) {
          const ord = findOrderById(sid);
          if (!ord) { valErr = { id: sid, msg: "订单不存在" }; break; }
          if (ord.order_status === 3 || hasActiveParcel(ord.shop_order_id)) { valErr = { id: ord.shop_order_id, msg: "订单已发货，请勿重复取号" }; break; }
          if (ord.order_status !== 2) { valErr = { id: ord.shop_order_id, msg: "订单已关闭或状态不可发货" }; break; }
          if (orderHasActiveAftersale(ord)) { valErr = { id: ord.shop_order_id, msg: "订单存在售后/退款，禁止发货" }; break; }
          if (!matchedOrders.some((m) => m.shop_order_id === ord.shop_order_id)) matchedOrders.push(ord);
        }
        if (valErr) { pushFail(valErr.id, valErr.msg); continue; }

        const trackingNo = `YT99${String(waybillSeq++).padStart(10, "0")}`;
        bookedTrackNos.push(trackingNo);
        successFetch.push({
          tracking_no: trackingNo, logistics_company_code: carrier.code,
          shop_order_list: matchedOrders.flatMap((ord) => ord.product_item.length ? ord.product_item.map((p) => ({ shop_order_id: ord.shop_order_id, sku_order_id: p.item_order_id || ord.shop_order_id, item_order_id: p.item_order_id || ord.shop_order_id })) : [{ shop_order_id: ord.shop_order_id, sku_order_id: ord.shop_order_id, item_order_id: ord.shop_order_id }]),
        });
        const failDeliverOrder = matchedOrders.find((o) => failDeliverSet.has(o.shop_order_id) || o.product_item.some((p) => failDeliverSet.has(p.item_order_id)));
        const orderListForParcel: TwinParcel["orderList"] = matchedOrders.map((ord) => {
          bookedOrderIds.push(ord.shop_order_id);
          if (!failDeliverOrder) { ord.order_status = 3; ord.order_status_info = { order_status: 3, order_status_text: "已发货" }; ord.update_time = nowSec; }
          return { shop_order_id: ord.shop_order_id, orderId: ord.shop_order_id, skuOrderInfoList: ord.product_item.map((p) => ({ skuOrderId: p.item_order_id, sku_order_id: p.item_order_id })) };
        });
        if (failDeliverOrder) failDeliver.push({ tracking_no: trackingNo, shop_order_id: failDeliverOrder.shop_order_id, shop_order_list: matchedOrders.map((o) => ({ shop_order_id: o.shop_order_id })), fail_msg: "取号成功但发货回传失败", rich_fail_msg: "取号成功但发货回传失败" });
        else successDeliver.push({ tracking_no: trackingNo, shop_order_list: matchedOrders.map((o) => ({ shop_order_id: o.shop_order_id })) });
        parcels.unshift({
          trackNo: trackingNo, express: carrier.code, expressName: carrier.name, deliveryTime: nowSec, collectTime: 0, signTime: 0, updateTime: nowSec,
          packageState: "2", packageStateDesc: "待揽收", online_send_track_status: "wait_collect",
          deliver_goods_status: failDeliverOrder ? "deliver_goods_fail" : "deliver_goods_finish",
          buttons: ["cancel_online_send"], orderList: orderListForParcel, exceptionList: [], lastRouteNode: "等待快递员上门揽收",
          ...(chaosConfig.parcelDelayBeforeVisible > 0 ? { visibleAfterReads: chaosConfig.parcelDelayBeforeVisible } : {}),
        });
        const preSeq = ++billSeq;
        shippingBills.push({ id: `bill_pre_${preSeq}`, chargeNo: trackingNo, logisticsNo: "", fundType: 2, feeCategoryId: 601, feeName: "配送费（预扣）", settlementAmount: carrierCostFen, settlementAmountYuan: (carrierCostFen / 100).toFixed(2), status: 4, settlementTime: nowSec, settleTime: nowSec, extendMap: {}, _seq: preSeq });
      }
      if (bookedTrackNos.length) submittedOnlinePosts.push({ ts: Date.now(), carrierCode: carrier.code, addressUserName: String(addr.user_name ?? addr.reciever_name ?? ""), orderIds: bookedOrderIds, trackingNos: bookedTrackNos });
      return reply({ code: 0, data: { success_fetch_tracking_no_list: successFetch, success_deliver_list: successDeliver, fail_fetch_tracking_no_list: failFetch, fail_fetch_list: failFetch, fail_deliver_list: failDeliver } }, `booked=${bookedTrackNos.join(",")}${failFetch.length ? `,failFetch=${failFetch.length}` : ""}${failDeliver.length ? `,failDeliver=${failDeliver.length}` : ""}`);
    }
    if (method === "POST" && pathname === "/api/order/cancel_online_send_track_nos") {
      const body = await getJsonBody(), cancelList = Array.isArray(body.cancel_list) ? (body.cancel_list as Array<Record<string, unknown>>) : [];
      const successList: Array<{ tracking_no: string }> = [], failList: Array<{ tracking_no: string; fail_msg: string }> = [];
      const pickedUp = new Set(["collected", "on_the_way", "delivering", "wait_pick", "signed", "returned"]), nowSec = Math.floor(Date.now() / 1000);
      for (const item of cancelList) {
        const tn = String(item.tracking_no ?? "").trim();
        if (!tn) continue;
        const pkg = parcels.find((p) => p.trackNo === tn);
        if (!pkg) { failList.push({ tracking_no: tn, fail_msg: "未找到对应运单" }); continue; }
        if (pkg.collectTime > 0 || pickedUp.has(pkg.online_send_track_status)) { failList.push({ tracking_no: tn, fail_msg: "包裹已揽收，无法取消寄件" }); continue; }
        Object.assign(pkg, { online_send_track_status: "shop_canceled", packageState: "8", packageStateDesc: "已取消", buttons: [], updateTime: nowSec, lastRouteNode: "商家已取消寄件" });
        for (const o of pkg.orderList) {
          const ord = orders.find((x) => x.shop_order_id === (o.shop_order_id ?? o.orderId));
          if (ord && ord.order_status === 3) { ord.order_status = 2; ord.order_status_info = { order_status: 2, order_status_text: "待发货" }; ord.update_time = nowSec; }
        }
        if (!cancelledTrackingNos.includes(tn)) {
          cancelledTrackingNos.push(tn);
          const preBill = shippingBills.find((b) => (b.chargeNo || b.logisticsNo) === tn && b.settlementAmount > 0);
          const revAmt = preBill ? Math.abs(Math.round(preBill.settlementAmount)) : 350, revTime = Math.max(nowSec, (preBill?.settlementTime ?? preBill?.settleTime ?? nowSec) + 1), revSeq = ++billSeq;
          shippingBills.push({ id: `bill_rev_${revSeq}`, chargeNo: tn, logisticsNo: "", fundType: 2, feeCategoryId: 601, feeName: "配送费（预扣）", settlementAmount: -revAmt, settlementAmountYuan: (-revAmt / 100).toFixed(2), status: 4, settlementTime: revTime, settleTime: revTime, extendMap: {}, _seq: revSeq });
        }
        successList.push({ tracking_no: tn });
      }
      return reply({ code: 0, data: { success_list: successList, fail_list: failList } }, `cancelled=${successList.length},failed=${failList.length}`);
    }

    // 10. Export Center
    const triggerExport = (kind: ReportKind, toData: (id: string) => Record<string, unknown>, auditGate = false) => {
      const gate = checkExportChaosGate(kind);
      if (gate) return auditGate ? reply(gate, "export_gate_blocked") : sendJson(res, 200, gate);
      const task = createExportTask(kind);
      return reply({ code: 0, data: toData(task.taskId) }, `task=${task.taskId}`);
    };
    const tasksByKind = (kind: ReportKind) => [...exportTasks.values()].filter((t) => t.reportKind === kind).reverse();

    if (method === "GET" && pathname === "/order/torder/checkIsAllowExport") { const gate = checkExportChaosGate("orders"); return reply(gate ?? { code: 0, data: { is_allow: true } }, gate ? "export_gate_blocked" : "allow"); }
    if (method === "POST" && pathname === "/order/torder/export") return triggerExport("orders", (task_id) => ({ task_id }), true);
    if (method === "GET" && pathname === "/order/torder/exportHistory") return reply({ code: 0, data: { task_list: tasksByKind("orders").map((t) => ({ task_id: t.taskId, status: t.pollCount >= t.requiredPolls ? 2 : 1, file_name: t.fileName, create_time: t.createdAtSec })) } });
    if (method === "GET" && pathname === "/order/torder/queryDownloadStatus") return reply({ code: 0, data: splitCommaIds(sp.get("task_id_list")).map((id) => { const t = exportTasks.get(id); if (!t) return { task_id: id, status: 3 }; t.pollCount++; return { task_id: id, status: t.pollCount > t.requiredPolls ? 2 : 1 }; }) });
    if (method === "GET" && (pathname === "/order/torder/exportHistory/downloadfile" || pathname === "/order/torder/downloadfile")) {
      const task = exportTasks.get((sp.get("task_id") || "").trim());
      if (!task) return sendJson(res, 200, { code: 404, msg: "导出任务不存在" });
      if (!(sp.get("file_name") || "").trim()) {
        return reply(chaosConfig.exportGate?.passwordZip
          ? { code: 0, data: { need_popup: true, popup_params: { send_text: "导出文件已加密，请到导出中心获取密码" } } }
          : { code: 0, data: { file_name: task.fileName, download_url: `/__export/download/${task.taskId}` } }, "download_precheck");
      }
      return sendBin(task);
    }
    if (method === "GET" && pathname === "/shopuser/aftersale/export/config") {
      const fields = ["after_sale_id", "shop_order_id", "sku_order_id", "after_sale_status", "reason"];
      return reply(checkExportChaosGate("aftersales") ?? { code: 0, data: { export_version: 2, default_selected_fields: fields, remembered_fields: fields } });
    }
    if (method === "POST" && pathname === "/shopuser/aftersale/export") return triggerExport("aftersales", (task_id) => ({ task_id }));
    if (method === "GET" && pathname === "/shopuser/aftersale/export/history") return reply({ code: 0, data: { task_list: tasksByKind("aftersales").map((t) => { const done = ++t.pollCount > t.requiredPolls; return { task_id: t.taskId, status: done ? 2 : 1, resource_url: done ? `/__export/download/${t.taskId}` : "" }; }) } });
    if ((method === "GET" || method === "POST") && pathname === "/shopuser/power/exportPackageList") return triggerExport("parcels", (id) => ({ taskId: id, task_id: id }));
    if (method === "GET" && pathname === "/shopuser/power/queryExceptionExportStatus") return reply({ code: 0, data: splitCommaIds(sp.get("task_id_list")).map((id) => { const t = exportTasks.get(id); if (!t) return { task_id: id, taskId: id, status: "FAILED" }; return { task_id: id, taskId: id, status: ++t.pollCount > t.requiredPolls ? "SUCCESS" : "RUNNING" }; }) });
    if (method === "GET" && pathname === "/shopuser/power/downloadPackageException") { const task = exportTasks.get((sp.get("task_id") || "").trim()); return task ? sendBin(task) : sendJson(res, 404, { code: 404, msg: "包裹导出文件不存在" }); }
    if ((method === "GET" || method === "POST") && pathname === "/api/sc/onlinedeliver/settlement/ExportSettlementList") return triggerExport("shipping_bills", (id) => ({ taskId: id, id }));
    if (method === "GET" && pathname === "/api/sc/onlinedeliver/settlement/ListExportSettlementTask") return reply({ code: 0, data: { list: tasksByKind("shipping_bills").map((t) => { const done = ++t.pollCount > t.requiredPolls; return { taskId: t.taskId, id: t.taskId, status: done ? 60 : 20, statusDesc: done ? "成功" : "RUNNING", fileName: t.fileName, downloadUrl: done ? `/__export/download/${t.taskId}` : "" }; }) } });
    if (method === "GET" && pathname.startsWith("/__export/download/")) { const task = exportTasks.get(decodeURIComponent(pathname.slice("/__export/download/".length))); return task ? sendBin(task) : sendJson(res, 404, { code: 404, msg: "导出任务不存在" }); }

    return reply({ code: 404, msg: `Digital twin route not found: ${method} ${pathname}` }, "not_found", 404);
    })().catch((err: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { code: 500, msg: err instanceof Error ? err.message : String(err) });
      else res.end();
    });
  });

  server.on("upgrade", (req, socket) => {
    if (new URL(req.url || "/", `http://${host}`).pathname === "/ws/frontier") { wsHub.handleUpgrade(req, socket); return; }
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => { server.off("error", reject); resolve(); });
  });
  const actualPort = (server.address() as AddressInfo).port;
  return {
    port: actualPort, host, origin: `http://${host}:${actualPort}`, reset,
    async close(): Promise<void> { wsHub.closeAll(); server.closeAllConnections?.(); await new Promise<void>((r) => server.close(() => r())); },
  };
}

if (typeof process !== "undefined" && Array.isArray(process.argv) && process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const handle = await startDoudianDigitalTwin({ host: process.env.WXTZ_TWIN_HOST?.trim() || "127.0.0.1", port: parseIntParam(process.env.WXTZ_TWIN_PORT ?? null, 3895) });
  console.log(`[doudian-digital-twin] listening on ${handle.origin}`);
  const shutdown = () => { void handle.close().finally(() => process.exit(0)); };
  process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
}
