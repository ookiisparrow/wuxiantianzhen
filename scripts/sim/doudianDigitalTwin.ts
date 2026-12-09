import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { renderDigitalTwinPage } from "./digitalTwinHtml.ts";

export interface DigitalTwinOptions {
  port?: number;
  host?: string;
}

export interface DigitalTwinHandle {
  port: number;
  host: string;
  origin: string;
  close(): Promise<void>;
  reset(): void;
}

export interface Snapshot2AmbushConfig {
  orderId?: string;
  kind: "refund" | "address_changed" | "freight_jump" | "buyer_risk";
  freightFen?: number;
  buyerWords?: string;
  alertMessage?: string;
  onSendcheck?: boolean;
  onSecondCallOnly?: boolean;
}

export interface CarrierQuoteConfig {
  name?: string;
  costFen: number;
  cantSend?: boolean;
  remark?: string;
}

export interface ExportGateChaosConfig {
  reportKind?: "orders" | "aftersales" | "parcels" | "shipping_bills" | "all";
  verifyType?: string;
  cooldown?: boolean;
  passwordZip?: boolean;
  notAllowed?: boolean;
  message?: string;
}

export interface DigitalTwinChaosConfig {
  authExpired: boolean;
  csrfRotateOnce: boolean;
  captchaOnPath: string | null;
  captchaSolved: boolean;
  stockBehavior: "ok" | "async_30001" | "rate_limit_400012";
  autoCombine: boolean;
  addAddressBlock: boolean;
  parcelDelayBeforeVisible: number;
  snapshot2Ambush: Snapshot2AmbushConfig | null;
  carrierQuotes?: Record<string, CarrierQuoteConfig>;
  carrierPromiseNotices?: string[];
  exportGate: ExportGateChaosConfig | null;
  bookingFailOrderIds?: string[];
  duplicateAddressWeaverNo?: string | null;
  extraDummyAddressCount?: number;
  partialSubmitFailOrderIds?: string[];
  carrierMatchNoticeByOrderId?: Record<string, string>;
  sendcheckWarningByOrderId?: Record<string, string>;
  rpcErrorOnPath?: string | null;
}

export interface TwinOrderItem {
  item_order_id: string;
  product_id: string;
  product_name: string;
  merchant_sku_code: string;
  code?: string;
  combo_num: number;
  pay_amount: number;
  combo_amount?: number;
  sku_order_status?: number;
  sku_order_status_info?: { order_status: number; order_status_text: string };
  aftersale_status?: number;
  after_sale_info?: {
    after_sale_status: number;
    after_sale_text?: string;
    after_sale_type_text?: string;
  };
  tags?: Array<{ key?: string; text: string }>;
  sku_customization_info?: string;
}

export interface TwinOrder {
  shop_order_id: string;
  order_status: number;
  order_status_info: { order_status: number; order_status_text: string; dead_line_time?: number };
  create_time: number;
  update_time: number;
  pay_time: number;
  exp_ship_time: number;
  pay_amount: number;
  buyer_words: string;
  greet_words?: string;
  shop_order_tag?: Array<{ key?: string; text: string }>;
  address_tag?: Array<{ text: string }>;
  order_tag_list?: Array<{ text: string }>;
  receiver_info: {
    post_receiver: string;
    post_tel: string;
    can_view?: number;
    post_addr: {
      province: { name: string };
      city: { name: string };
      town?: { name: string };
    };
    shop_modify_address_tag_info?: Array<{ text: string }>;
    double_address_tag?: Array<{ text: string }>;
  };
  transfer_receiver_info?: {
    post_addr: {
      province: { name: string };
      city: { name: string };
    };
  };
  product_item: TwinOrderItem[];
}

export interface TwinAftersale {
  after_sale_info: {
    after_sale_id: string;
    related_id: string;
    shop_order_id: string;
    after_sale_status: number;
    after_sale_status_desc: string;
    after_sale_status_tag?: { text: string };
    apply_time: number;
    update_time: number;
    return_logistics_code?: string;
    reason_text?: string;
  };
  order_info: {
    shop_order_id: string;
    sku_order_id?: string;
    create_time: number;
    update_time: number;
    related_order_info?: Array<{ sku_order_id: string; order_id?: string }>;
  };
  text_part?: { reason_text: string };
}

export interface TwinParcel {
  trackNo: string;
  express: string;
  expressName: string;
  deliveryTime: number;
  collectTime: number;
  signTime: number;
  updateTime: number;
  packageState: number;
  packageStateDesc: string;
  online_send_track_status: string;
  deliver_goods_status: string;
  buttons: string[];
  orderList: Array<{
    shop_order_id: string;
    orderId?: string;
    skuOrderInfoList?: Array<{ sku_order_id: string }>;
  }>;
  exceptionList: Array<{
    exceptionSubType?: string;
    exceptionName: string;
    exceptionDesc?: string;
    statusDesc?: string;
  }>;
  visibleAfterReads?: number;
}

export interface TwinProductSku {
  id: string;
  sku_id: string;
  code: string;
  stock_num: number;
  step_stock_num: number;
  lock_stock_num: number;
  sku_type: number;
  spec_detail_ids: number[];
  price: number;
  sku_status: boolean;
}

export interface TwinProduct {
  product_id: string;
  name: string;
  out_product_id?: string;
  img?: string;
  market_price: number;
  discount_price: number;
  stock_num: number;
  presell_type: number;
  delivery_delay_day: number;
  first_cid: string;
  second_cid: string;
  third_cid: string;
  leaf_cid: string;
  check_status: number;
  status: number;
  audit_time: number;
  req_token: string;
  sku_lock_infos: Record<string, unknown>;
  spec_prices: TwinProductSku[];
}

export interface TwinAddress {
  id: string;
  address_id?: string;
  user_name: string;
  mobile: string;
  province_name: string;
  city_name: string;
  town_name: string;
  street_name?: string;
  detail_address: string;
  detail: string;
  is_default: number;
  is_send_default: number;
  after_sale_note: string;
  remark: string;
  operation_pre_check_info: { can_delete: boolean; allow_delete: boolean };
}

export interface TwinShippingBill {
  id: string;
  chargeNo: string;
  logisticsNo: string;
  settlementAmount: number;
  settlementAmountYuan: string;
  amountUnit: "fen";
  feeCategoryId: string;
  feeName: string;
  settlementTime: number;
  settleTime: number;
  extendMap?: { biz_no?: string; charge_node?: string };
}

export interface TwinAuditEntry {
  ts: number;
  method: string;
  pathname: string;
  query: string;
  status: number;
  note?: string;
}

export interface TwinSubmittedOnlinePost {
  ts: number;
  carrierCode: string;
  addressUserName: string;
  orderIds: string[];
  trackingNos: string[];
}

export interface TwinStockUpdateRecord {
  ts: number;
  productId: string;
  skuId: string;
  skuCode?: string;
  previousStock: number;
  targetStock: number;
  reqToken: string;
  async: boolean;
}

interface ExportTaskRecord {
  taskId: string;
  reportKind: "orders" | "aftersales" | "parcels" | "shipping_bills";
  fileName: string;
  contentType: string;
  buffer: Buffer;
  createdAtSec: number;
  pollCount: number;
}

interface PendingAsyncStockTask {
  reqToken: string;
  productId: string;
  skuId: string;
  targetStock: number;
  pollCount: number;
}

// ============================================================================
// Zero-dependency RFC 6455 WebSocket Hub for /ws/frontier
// ============================================================================
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) {
    const header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = len;
    return Buffer.concat([header, payload]);
  }
  if (len < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

function encodeWsPongFrame(payload: Buffer): Buffer {
  const len = Math.min(payload.length, 125);
  const header = Buffer.alloc(2);
  header[0] = 0x8a;
  header[1] = len;
  return Buffer.concat([header, payload.subarray(0, len)]);
}

class TwinWsHub {
  private readonly clients = new Set<Duplex>();

  get clientCount(): number {
    return this.clients.size;
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex): boolean {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || !key.trim()) {
      socket.destroy();
      return false;
    }
    const accept = crypto.createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
    const responseHeaders = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n");
    socket.write(responseHeaders);
    this.clients.add(socket);

    let recvBuf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      while (recvBuf.length >= 2) {
        const opcode = recvBuf[0]! & 0x0f;
        const masked = (recvBuf[1]! & 0x80) !== 0;
        let payloadLen = recvBuf[1]! & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (recvBuf.length < 4) return;
          payloadLen = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) return;
          payloadLen = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (recvBuf.length < offset + maskLen + payloadLen) return;

        const maskKey = masked ? recvBuf.subarray(offset, offset + 4) : null;
        const rawPayload = Buffer.from(recvBuf.subarray(offset + maskLen, offset + maskLen + payloadLen));
        recvBuf = recvBuf.subarray(offset + maskLen + payloadLen);

        if (maskKey) {
          for (let i = 0; i < rawPayload.length; i++) {
            rawPayload[i] = rawPayload[i]! ^ maskKey[i % 4]!;
          }
        }
        if (opcode === 0x08) {
          this.clients.delete(socket);
          socket.end();
          return;
        }
        if (opcode === 0x09) {
          try {
            socket.write(encodeWsPongFrame(rawPayload));
          } catch {}
        }
      }
    });

    const cleanup = () => {
      this.clients.delete(socket);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
    return true;
  }

  broadcastJson(payload: unknown): number {
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    const frame = encodeWsTextFrame(text);
    let sent = 0;
    for (const client of this.clients) {
      if (client.destroyed) {
        this.clients.delete(client);
        continue;
      }
      try {
        client.write(frame);
        sent++;
      } catch {
        this.clients.delete(client);
      }
    }
    return sent;
  }

  closeAll(): void {
    for (const client of this.clients) {
      try {
        client.end();
      } catch {}
    }
    this.clients.clear();
  }
}

// ============================================================================
// Zero-dependency DEFLATE OOXML (.xlsx) & CSV generators
// ============================================================================
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function escapeXml(value: string): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function colLetters(zeroBasedCol: number): string {
  let n = zeroBasedCol + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildDeflateXlsxBuffer(
  sheetName: string,
  rows: ReadonlyArray<ReadonlyArray<string | number>>,
  markEncryptedBit = false,
): Buffer {
  const cleanSheet = sheetName.replace(/[\\/?*[\]:]/g, "").slice(0, 31) || "Sheet1";
  const rowXml = rows
    .map((cells, rIdx) => {
      const rNo = rIdx + 1;
      const cellXml = cells
        .map((val, cIdx) => {
          const ref = `${colLetters(cIdx)}${rNo}`;
          if (typeof val === "number" && Number.isFinite(val)) {
            return `<c r="${ref}"><v>${val}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(String(val ?? ""))}</t></is></c>`;
        })
        .join("");
      return `<row r="${rNo}">${cellXml}</row>`;
    })
    .join("");
  const sheetXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`;

  const entries: Array<{ name: string; content: Buffer }> = [
    {
      name: "[Content_Types].xml",
      content: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
          `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
          `<Default Extension="xml" ContentType="application/xml"/>` +
          `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
          `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
          `</Types>`,
        "utf8",
      ),
    },
    {
      name: "_rels/.rels",
      content: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
          `</Relationships>`,
        "utf8",
      ),
    },
    {
      name: "xl/workbook.xml",
      content: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
          `<sheets><sheet name="${escapeXml(cleanSheet)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
        "utf8",
      ),
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
          `</Relationships>`,
        "utf8",
      ),
    },
    {
      name: "xl/worksheets/sheet1.xml",
      content: Buffer.from(sheetXml, "utf8"),
    },
  ];

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const gpFlags = 0x0800 | (markEncryptedBit ? 0x0001 : 0x0000);

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = entry.content;
    const compressed = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(gpFlags, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(gpFlags, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildCsvBuffer(rows: ReadonlyArray<ReadonlyArray<string | number>>): Buffer {
  const esc = (v: string | number): string => {
    const s = String(v ?? "");
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const body = rows.map((r) => r.map(esc).join(",")).join("\r\n");
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, "utf8")]);
}

function formatCstDateTime(epochSec: number): string {
  if (!epochSec || epochSec <= 0) return "";
  const dt = new Date(epochSec * 1000 + 8 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())} ${p(dt.getUTCHours())}:${p(dt.getUTCMinutes())}:${p(dt.getUTCSeconds())}`;
}

// ============================================================================
// Default Seed Data Builder
// ============================================================================
function createDefaultChaosConfig(): DigitalTwinChaosConfig {
  return {
    authExpired: false,
    csrfRotateOnce: false,
    captchaOnPath: null,
    captchaSolved: true,
    stockBehavior: "ok",
    autoCombine: false,
    addAddressBlock: false,
    parcelDelayBeforeVisible: 0,
    snapshot2Ambush: null,
    exportGate: null,
  };
}

function buildDefaultSeedData(nowSec: number): {
  orders: TwinOrder[];
  aftersales: TwinAftersale[];
  parcels: TwinParcel[];
  products: TwinProduct[];
  addresses: TwinAddress[];
  shippingBills: TwinShippingBill[];
} {
  const products: TwinProduct[] = [
    {
      product_id: "3858030749064233873",
      name: "小花园手工钩织小花挂件 [母版勿删]",
      out_product_id: "TZ-MOMO-01",
      img: "https://p3-aio.ecombdimg.com/twin-momo.jpg",
      market_price: 5900,
      discount_price: 3900,
      stock_num: 12,
      presell_type: 0,
      delivery_delay_day: 2,
      first_cid: "20005",
      second_cid: "200501",
      third_cid: "1000005698",
      leaf_cid: "1000005698",
      check_status: 3,
      status: 0,
      audit_time: nowSec - 7200,
      req_token: "twin_req_token_001",
      sku_lock_infos: {},
      spec_prices: [
        {
          id: "731000000000000101",
          sku_id: "731000000000000101",
          code: "TZ-MOMO-01",
          stock_num: 10,
          step_stock_num: 0,
          lock_stock_num: 0,
          sku_type: 0,
          spec_detail_ids: [1001, 2001],
          price: 3900,
          sku_status: true,
        },
        {
          id: "731000000000000102",
          sku_id: "731000000000000102",
          code: "TZ-MOMO-01-CUST",
          stock_num: 2,
          step_stock_num: 0,
          lock_stock_num: 0,
          sku_type: 0,
          spec_detail_ids: [1001, 2002],
          price: 4900,
          sku_status: true,
        },
      ],
    },
  ];

  const orders: TwinOrder[] = [
    {
      shop_order_id: "6948100000000000001",
      order_status: 2,
      order_status_info: { order_status: 2, order_status_text: "待发货", dead_line_time: nowSec + 36 * 3600 },
      create_time: nowSec - 3600,
      update_time: nowSec - 1800,
      pay_time: nowSec - 3500,
      exp_ship_time: nowSec + 36 * 3600,
      pay_amount: 3900,
      buyer_words: "",
      receiver_info: {
        post_receiver: "林*",
        post_tel: "138****1234",
        can_view: 1,
        post_addr: {
          province: { name: "浙江省" },
          city: { name: "杭州市" },
          town: { name: "西湖区" },
        },
      },
      product_item: [
        {
          item_order_id: "6948100000000000001",
          product_id: "3858030749064233873",
          product_name: "小花园手工钩织小花挂件",
          merchant_sku_code: "TZ-MOMO-01",
          code: "TZ-MOMO-01",
          combo_num: 1,
          pay_amount: 3900,
          combo_amount: 3900,
          sku_order_status: 2,
          sku_order_status_info: { order_status: 2, order_status_text: "待发货" },
          aftersale_status: 0,
        },
      ],
    },
  ];

  const aftersales: TwinAftersale[] = [
    {
      after_sale_info: {
        after_sale_id: "AS900000000000000001",
        related_id: "6948100000000000901",
        shop_order_id: "6948100000000000900",
        after_sale_status: 27,
        after_sale_status_desc: "商家已拒绝，待买家修改",
        after_sale_status_tag: { text: "商家已拒绝" },
        apply_time: nowSec - 7200,
        update_time: nowSec - 1200,
        reason_text: "拍错了/不喜欢",
      },
      order_info: {
        shop_order_id: "6948100000000000900",
        sku_order_id: "6948100000000000901",
        create_time: nowSec - 14400,
        update_time: nowSec - 1200,
        related_order_info: [{ sku_order_id: "6948100000000000901", order_id: "6948100000000000901" }],
      },
      text_part: { reason_text: "拍错了/不喜欢" },
    },
  ];

  const parcels: TwinParcel[] = [
    {
      trackNo: "YT980000000001",
      express: "yunda",
      expressName: "韵达快递",
      deliveryTime: nowSec - 86400 * 2,
      collectTime: nowSec - 86400 * 2 + 3600,
      signTime: nowSec - 3600,
      updateTime: nowSec - 3600,
      packageState: 3,
      packageStateDesc: "已签收",
      online_send_track_status: "signed",
      deliver_goods_status: "deliver_goods_finish",
      buttons: [],
      orderList: [
        {
          shop_order_id: "6948100000000000800",
          orderId: "6948100000000000800",
          skuOrderInfoList: [{ sku_order_id: "6948100000000000801" }],
        },
      ],
      exceptionList: [],
    },
  ];

  const addresses: TwinAddress[] = [
    {
      id: "addr_default_001",
      user_name: "小花园总仓",
      mobile: "13900000001",
      province_name: "浙江省",
      city_name: "杭州市",
      town_name: "余杭区",
      street_name: "五常街道",
      detail_address: "文一西路998号1幢",
      detail: "文一西路998号1幢",
      is_default: 1,
      is_send_default: 1,
      after_sale_note: "",
      remark: "",
      operation_pre_check_info: { can_delete: false, allow_delete: false },
    },
    {
      id: "addr_weaver_001",
      user_name: "WV-HN-001 王大姐",
      mobile: "13800001111",
      province_name: "河南省",
      city_name: "郑州市",
      town_name: "金水区",
      street_name: "花园路街道",
      detail_address: "丰产路88号3单元",
      detail: "丰产路88号3单元",
      is_default: 0,
      is_send_default: 0,
      after_sale_note: "",
      remark: "",
      operation_pre_check_info: { can_delete: true, allow_delete: true },
    },
  ];

  const shippingBills: TwinShippingBill[] = [
    {
      id: "bill_0001",
      chargeNo: "CHG9800000001",
      logisticsNo: "YT980000000001",
      settlementAmount: 350,
      settlementAmountYuan: "3.50",
      amountUnit: "fen",
      feeCategoryId: "BASE_FREIGHT",
      feeName: "基础运费",
      settlementTime: nowSec - 3600,
      settleTime: nowSec - 3600,
      extendMap: { biz_no: "YT980000000001", charge_node: "Order_Collected" },
    },
  ];

  return { orders, aftersales, parcels, products, addresses, shippingBills };
}

// ============================================================================
// HTTP Helpers
// ============================================================================
async function readBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readBodyBuffer(req)).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

function parseIntParam(raw: string | null, fallback: number): number {
  if (raw === null || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function splitCommaIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return [...new Set(String(raw).split(/[\s,，]+/).map((s) => s.trim()).filter(Boolean))];
}

function normalizeCarrierDisplay(code: string): { code: string; name: string } {
  const low = code.trim().toLowerCase();
  if (low === "yunda" || low === "yd" || code.includes("韵达")) return { code: "yunda", name: "韵达快递" };
  if (low === "zhongtong" || low === "zto" || code.includes("中通")) return { code: "zhongtong", name: "中通快递" };
  if (low === "jd" || code.includes("京东")) return { code: "jd", name: "京东物流" };
  if (low === "yuantong" || low === "yto" || code.includes("圆通")) return { code: "yuantong", name: "圆通快递" };
  if (low === "shentong" || low === "sto" || code.includes("申通")) return { code: "shentong", name: "申通快递" };
  if (low === "jtexpress" || low === "jt" || code.includes("极兔")) return { code: "jtexpress", name: "极兔速递" };
  if (low === "shunfeng" || low === "sf" || code.includes("顺丰")) return { code: "shunfeng", name: "顺丰速运" };
  return { code: low || "yunda", name: code || "韵达快递" };
}

// ============================================================================
// Digital Twin Server
// ============================================================================
export async function startDoudianDigitalTwin(opts?: DigitalTwinOptions): Promise<DigitalTwinHandle> {
  const host = opts?.host ?? "127.0.0.1";
  const requestedPort = opts?.port ?? 0;
  const wsHub = new TwinWsHub();

  let orders: TwinOrder[] = [];
  let aftersales: TwinAftersale[] = [];
  let parcels: TwinParcel[] = [];
  let products: TwinProduct[] = [];
  let addresses: TwinAddress[] = [];
  let shippingBills: TwinShippingBill[] = [];
  let chaosConfig: DigitalTwinChaosConfig = createDefaultChaosConfig();

  let csrfSeq = 1;
  let csrfToken = "twin_csrf_1";
  let waybillSeq = 1;
  let exportTaskSeq = 1;
  let captchaTriggeredCount = 0;
  let pageGotoCount = 0;

  let submittedOnlinePosts: TwinSubmittedOnlinePost[] = [];
  let cancelledTrackingNos: string[] = [];
  let stockUpdates: TwinStockUpdateRecord[] = [];
  let auditLog: TwinAuditEntry[] = [];

  const exportTasks = new Map<string, ExportTaskRecord>();
  const pendingAsyncStock = new Map<string, PendingAsyncStockTask>();
  const orderSearchLookupCounts = new Map<string, number>();
  const expressQuoteCallCounts = new Map<string, number>();
  let totalExpressQuoteCalls = 0;

  function reset(): void {
    const nowSec = Math.floor(Date.now() / 1000);
    const seed = buildDefaultSeedData(nowSec);
    orders = seed.orders;
    aftersales = seed.aftersales;
    parcels = seed.parcels;
    products = seed.products;
    addresses = seed.addresses;
    shippingBills = seed.shippingBills;
    chaosConfig = createDefaultChaosConfig();
    csrfSeq = 1;
    csrfToken = "twin_csrf_1";
    waybillSeq = 1;
    exportTaskSeq = 1;
    captchaTriggeredCount = 0;
    pageGotoCount = 0;
    submittedOnlinePosts = [];
    cancelledTrackingNos = [];
    stockUpdates = [];
    auditLog = [];
    exportTasks.clear();
    pendingAsyncStock.clear();
    orderSearchLookupCounts.clear();
    expressQuoteCallCounts.clear();
    totalExpressQuoteCalls = 0;
  }

  reset();

  function recordAudit(method: string, pathname: string, query: string, status: number, note?: string): void {
    auditLog.push({ ts: Date.now(), method, pathname, query, status, ...(note ? { note } : {}) });
    if (auditLog.length > 500) {
      auditLog.splice(0, auditLog.length - 500);
    }
  }

  function matchesOrderId(ord: TwinOrder, targetSet: Set<string>): boolean {
    if (targetSet.has(ord.shop_order_id)) return true;
    for (const it of ord.product_item) {
      if (targetSet.has(it.item_order_id)) return true;
    }
    for (const tid of targetSet) {
      if (tid.startsWith(`${ord.shop_order_id}_`)) return true;
    }
    return false;
  }

  function orderHasActiveAftersale(ord: TwinOrder): boolean {
    for (const it of ord.product_item) {
      const code = Number(it.aftersale_status ?? it.after_sale_info?.after_sale_status ?? 0);
      if (code > 0 && code !== 14 && code !== 28) return true;
    }
    return false;
  }

  function applySnapshot2AmbushToOrderCopy(ord: TwinOrder, lookupCount: number): TwinOrder {
    const ambush = chaosConfig.snapshot2Ambush;
    if (!ambush) return ord;
    const hitOrder =
      !ambush.orderId ||
      ord.shop_order_id === ambush.orderId ||
      ord.product_item.some((p) => p.item_order_id === ambush.orderId);
    if (!hitOrder || lookupCount < 2) return ord;

    const cloned = structuredClone(ord);
    if (ambush.kind === "refund") {
      for (const it of cloned.product_item) {
        it.aftersale_status = 6;
        it.after_sale_info = {
          after_sale_status: 6,
          after_sale_text: "退款中",
          after_sale_type_text: "仅退款",
        };
      }
      cloned.order_status_info = {
        ...cloned.order_status_info,
        order_status_text: "退款中",
      };
    } else if (ambush.kind === "address_changed" || ambush.kind === "buyer_risk") {
      cloned.buyer_words = ambush.buyerWords || "买家临时改地址，先别发";
      cloned.receiver_info = {
        ...cloned.receiver_info,
        post_addr: {
          province: { name: "新疆维吾尔自治区" },
          city: { name: "乌鲁木齐市" },
        },
      };
    }
    return cloned;
  }

  function checkExportChaosGate(reportKind: "orders" | "aftersales" | "parcels" | "shipping_bills"): Record<string, unknown> | null {
    const g = chaosConfig.exportGate;
    if (!g) return null;
    if (g.reportKind && g.reportKind !== "all" && g.reportKind !== reportKind) return null;
    if (g.verifyType) {
      return { code: 0, data: { verify_type: g.verifyType, is_allow: false, reject_reason: g.message || `需人工完成 ${g.verifyType} 验证` } };
    }
    if (g.cooldown) {
      return { code: 0, msg: g.message || "导出操作过于频繁，3分钟内只能导出一次，请稍后再试", data: { is_allow: false, reject_reason: g.message || "导出冷却中，请3分钟后再试" } };
    }
    if (g.notAllowed) {
      return { code: 0, data: { is_allow: false, reject_reason: g.message || "当前账号暂不允许导出" } };
    }
    return null;
  }

  function createExportTask(reportKind: "orders" | "aftersales" | "parcels" | "shipping_bills"): ExportTaskRecord {
    const taskId = `twin_exp_${reportKind}_${exportTaskSeq++}`;
    const nowSec = Math.floor(Date.now() / 1000);
    const encryptZip = Boolean(
      chaosConfig.exportGate?.passwordZip &&
        (!chaosConfig.exportGate.reportKind ||
          chaosConfig.exportGate.reportKind === "all" ||
          chaosConfig.exportGate.reportKind === reportKind),
    );

    if (reportKind === "orders") {
      const rows: Array<Array<string | number>> = [
        ["主订单编号", "子订单编号", "商家编码", "商品数量", "商品实付金额", "省", "市", "收件人", "收件人手机号", "承诺发货时间", "买家留言"],
      ];
      for (const ord of orders) {
        const prov = ord.transfer_receiver_info?.post_addr?.province?.name || ord.receiver_info.post_addr.province.name;
        const city = ord.transfer_receiver_info?.post_addr?.city?.name || ord.receiver_info.post_addr.city.name;
        for (const it of ord.product_item) {
          rows.push([
            ord.shop_order_id,
            it.item_order_id,
            it.merchant_sku_code || it.code || "",
            it.combo_num,
            (it.pay_amount / 100).toFixed(2),
            prov,
            city,
            ord.receiver_info.post_receiver,
            ord.receiver_info.post_tel,
            formatCstDateTime(ord.exp_ship_time),
            ord.buyer_words || "",
          ]);
        }
      }
      const rec: ExportTaskRecord = {
        taskId,
        reportKind,
        fileName: `orders_export_${taskId}.csv`,
        contentType: "text/csv; charset=utf-8",
        buffer: buildCsvBuffer(rows),
        createdAtSec: nowSec,
        pollCount: 0,
      };
      exportTasks.set(taskId, rec);
      return rec;
    }

    if (reportKind === "aftersales") {
      const rows: Array<Array<string | number>> = [
        ["售后单号", "主订单编号", "子订单编号", "售后状态", "退货物流单号", "售后原因"],
      ];
      for (const a of aftersales) {
        rows.push([
          a.after_sale_info.after_sale_id,
          a.order_info.shop_order_id,
          a.order_info.sku_order_id || a.after_sale_info.related_id,
          a.after_sale_info.after_sale_status_desc || a.after_sale_info.after_sale_status_tag?.text || "退款中",
          a.after_sale_info.return_logistics_code || "",
          a.text_part?.reason_text || a.after_sale_info.reason_text || "",
        ]);
      }
      const rec: ExportTaskRecord = {
        taskId,
        reportKind,
        fileName: `aftersales_export_${taskId}.xlsx`,
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        buffer: buildDeflateXlsxBuffer("售后单导出", rows, encryptZip),
        createdAtSec: nowSec,
        pollCount: 0,
      };
      exportTasks.set(taskId, rec);
      return rec;
    }

    if (reportKind === "parcels") {
      const rows: Array<Array<string | number>> = [
        ["运单号", "主订单编号", "子订单编号", "物流商", "揽件时间", "签收时间", "当前异常类型"],
      ];
      for (const p of parcels) {
        const ord0 = p.orderList[0];
        const child0 = ord0?.skuOrderInfoList?.[0]?.sku_order_id || ord0?.orderId || ord0?.shop_order_id || "";
        rows.push([
          p.trackNo,
          ord0?.shop_order_id || "",
          child0,
          p.expressName || p.express,
          formatCstDateTime(p.collectTime),
          formatCstDateTime(p.signTime),
          p.exceptionList.map((e) => e.exceptionName).join(";"),
        ]);
      }
      const rec: ExportTaskRecord = {
        taskId,
        reportKind,
        fileName: `parcels_export_${taskId}.xlsx`,
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        buffer: buildDeflateXlsxBuffer("包裹导出", rows, encryptZip),
        createdAtSec: nowSec,
        pollCount: 0,
      };
      exportTasks.set(taskId, rec);
      return rec;
    }

    const rows: Array<Array<string | number>> = [
      ["账单编号", "运单号", "结算金额(元)", "费用项", "结算时间"],
    ];
    for (const b of shippingBills) {
      rows.push([
        b.id,
        b.logisticsNo,
        b.settlementAmountYuan || (b.settlementAmount / 100).toFixed(2),
        b.feeName || b.feeCategoryId,
        formatCstDateTime(b.settlementTime || b.settleTime),
      ]);
    }
    const rec: ExportTaskRecord = {
      taskId,
      reportKind,
      fileName: `shipping_bills_${taskId}.xlsx`,
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: buildDeflateXlsxBuffer("运费账单", rows, encryptZip),
      createdAtSec: nowSec,
      pollCount: 0,
    };
    exportTasks.set(taskId, rec);
    return rec;
  }

  function applyStockMutation(productId: string, skuId: string, targetStock: number, reqToken: string, isAsync: boolean): boolean {
    const prod = products.find((p) => p.product_id === productId);
    if (!prod) return false;
    const sku = prod.spec_prices.find((s) => String(s.id) === skuId || String(s.sku_id) === skuId);
    if (!sku) return false;
    const prev = sku.stock_num;
    sku.stock_num = Math.max(0, Math.floor(targetStock));
    prod.stock_num = prod.spec_prices.reduce((acc, s) => acc + Math.max(0, s.stock_num), 0);
    stockUpdates.push({
      ts: Date.now(),
      productId,
      skuId,
      skuCode: sku.code,
      previousStock: prev,
      targetStock: sku.stock_num,
      reqToken,
      async: isAsync,
    });
    return true;
  }

  function isCaptchaTriggeredForPath(pathname: string): boolean {
    const pat = chaosConfig.captchaOnPath;
    if (!pat || chaosConfig.captchaSolved) return false;
    return pathname === pat || pathname.includes(pat);
  }

  const server = http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const parsedUrl = new URL(req.url || "/", `http://${host}`);
    const pathname = parsedUrl.pathname;
    const queryStr = parsedUrl.search;

    // ------------------------------------------------------------------
    // 0. HEAD preflight (secsdk.csrf + recoverBrowserNetwork)
    // ------------------------------------------------------------------
    if (method === "HEAD") {
      res.writeHead(200, {
        "x-secsdk-csrf-token": csrfToken,
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    // ------------------------------------------------------------------
    // 1. Chaos Control API (/__chaos/*) — never blocked by risk/auth chaos
    // ------------------------------------------------------------------
    if (pathname.startsWith("/__chaos/")) {
      if (method === "POST" && pathname === "/__chaos/reset") {
        reset();
        sendJson(res, 200, { ok: true, csrfToken });
        return;
      }
      if (method === "POST" && pathname === "/__chaos/seed") {
        const body = await readJsonBody(req);
        const mode = body.mode === "merge" ? "merge" : "replace";
        if (Array.isArray(body.orders)) {
          orders = mode === "merge" ? [...orders, ...(body.orders as TwinOrder[])] : (body.orders as TwinOrder[]);
        }
        if (Array.isArray(body.aftersales)) {
          aftersales =
            mode === "merge"
              ? [...aftersales, ...(body.aftersales as TwinAftersale[])]
              : (body.aftersales as TwinAftersale[]);
        }
        if (Array.isArray(body.parcels)) {
          parcels = mode === "merge" ? [...parcels, ...(body.parcels as TwinParcel[])] : (body.parcels as TwinParcel[]);
        }
        if (Array.isArray(body.products)) {
          products =
            mode === "merge"
              ? [...products, ...(body.products as TwinProduct[])]
              : (body.products as TwinProduct[]);
        }
        if (Array.isArray(body.addresses)) {
          addresses =
            mode === "merge"
              ? [...addresses, ...(body.addresses as TwinAddress[])]
              : (body.addresses as TwinAddress[]);
        }
        if (Array.isArray(body.shippingBills)) {
          shippingBills =
            mode === "merge"
              ? [...shippingBills, ...(body.shippingBills as TwinShippingBill[])]
              : (body.shippingBills as TwinShippingBill[]);
        }
        sendJson(res, 200, {
          ok: true,
          counts: {
            orders: orders.length,
            aftersales: aftersales.length,
            parcels: parcels.length,
            products: products.length,
            addresses: addresses.length,
            shippingBills: shippingBills.length,
          },
        });
        return;
      }
      if (method === "POST" && pathname === "/__chaos/config") {
        const patch = await readJsonBody(req);
        if (typeof patch.authExpired === "boolean") chaosConfig.authExpired = patch.authExpired;
        if (typeof patch.csrfRotateOnce === "boolean") chaosConfig.csrfRotateOnce = patch.csrfRotateOnce;
        if (patch.captchaOnPath !== undefined) {
          chaosConfig.captchaOnPath = typeof patch.captchaOnPath === "string" && patch.captchaOnPath.trim()
            ? patch.captchaOnPath.trim()
            : null;
          if (chaosConfig.captchaOnPath && patch.captchaSolved !== true) {
            chaosConfig.captchaSolved = false;
          }
        }
        if (typeof patch.captchaSolved === "boolean") chaosConfig.captchaSolved = patch.captchaSolved;
        if (patch.stockBehavior === "ok" || patch.stockBehavior === "async_30001" || patch.stockBehavior === "rate_limit_400012") {
          chaosConfig.stockBehavior = patch.stockBehavior;
        }
        if (typeof patch.autoCombine === "boolean") chaosConfig.autoCombine = patch.autoCombine;
        if (typeof patch.addAddressBlock === "boolean") chaosConfig.addAddressBlock = patch.addAddressBlock;
        if (typeof patch.parcelDelayBeforeVisible === "number" && Number.isFinite(patch.parcelDelayBeforeVisible)) {
          chaosConfig.parcelDelayBeforeVisible = Math.max(0, Math.floor(patch.parcelDelayBeforeVisible));
        }
        if (patch.snapshot2Ambush !== undefined) {
          chaosConfig.snapshot2Ambush =
            patch.snapshot2Ambush && typeof patch.snapshot2Ambush === "object"
              ? (patch.snapshot2Ambush as Snapshot2AmbushConfig)
              : null;
          orderSearchLookupCounts.clear();
          expressQuoteCallCounts.clear();
          totalExpressQuoteCalls = 0;
        }
        if (patch.carrierQuotes !== undefined) {
          chaosConfig.carrierQuotes =
            patch.carrierQuotes && typeof patch.carrierQuotes === "object"
              ? (patch.carrierQuotes as Record<string, CarrierQuoteConfig>)
              : undefined;
        }
        if (Array.isArray(patch.carrierPromiseNotices)) {
          chaosConfig.carrierPromiseNotices = patch.carrierPromiseNotices.map(String);
        }
        if (patch.exportGate !== undefined) {
          chaosConfig.exportGate =
            patch.exportGate && typeof patch.exportGate === "object"
              ? (patch.exportGate as ExportGateChaosConfig)
              : null;
        }
        if (Array.isArray(patch.bookingFailOrderIds)) {
          chaosConfig.bookingFailOrderIds = patch.bookingFailOrderIds.map(String);
        }
        if (patch.duplicateAddressWeaverNo !== undefined) {
          chaosConfig.duplicateAddressWeaverNo =
            typeof patch.duplicateAddressWeaverNo === "string" && patch.duplicateAddressWeaverNo.trim()
              ? patch.duplicateAddressWeaverNo.trim()
              : null;
        }
        if (patch.extraDummyAddressCount !== undefined) {
          chaosConfig.extraDummyAddressCount =
            typeof patch.extraDummyAddressCount === "number" && Number.isFinite(patch.extraDummyAddressCount)
              ? Math.max(0, Math.floor(patch.extraDummyAddressCount))
              : 0;
        }
        if (patch.partialSubmitFailOrderIds !== undefined) {
          chaosConfig.partialSubmitFailOrderIds = Array.isArray(patch.partialSubmitFailOrderIds)
            ? patch.partialSubmitFailOrderIds.map((s) => String(s).trim()).filter(Boolean)
            : [];
        }
        if (patch.carrierMatchNoticeByOrderId !== undefined) {
          if (
            patch.carrierMatchNoticeByOrderId &&
            typeof patch.carrierMatchNoticeByOrderId === "object" &&
            !Array.isArray(patch.carrierMatchNoticeByOrderId)
          ) {
            const map: Record<string, string> = {};
            for (const [k, v] of Object.entries(patch.carrierMatchNoticeByOrderId as Record<string, unknown>)) {
              const key = String(k).trim();
              const val = String(v ?? "").trim();
              if (key && val) map[key] = val;
            }
            chaosConfig.carrierMatchNoticeByOrderId = map;
          } else {
            chaosConfig.carrierMatchNoticeByOrderId = undefined;
          }
        }
        if (patch.sendcheckWarningByOrderId !== undefined) {
          if (
            patch.sendcheckWarningByOrderId &&
            typeof patch.sendcheckWarningByOrderId === "object" &&
            !Array.isArray(patch.sendcheckWarningByOrderId)
          ) {
            const map: Record<string, string> = {};
            for (const [k, v] of Object.entries(patch.sendcheckWarningByOrderId as Record<string, unknown>)) {
              const key = String(k).trim();
              const val = String(v ?? "").trim();
              if (key && val) map[key] = val;
            }
            chaosConfig.sendcheckWarningByOrderId = map;
          } else {
            chaosConfig.sendcheckWarningByOrderId = undefined;
          }
        }
        if (patch.rpcErrorOnPath !== undefined) {
          chaosConfig.rpcErrorOnPath =
            typeof patch.rpcErrorOnPath === "string" && patch.rpcErrorOnPath.trim()
              ? patch.rpcErrorOnPath.trim()
              : null;
        }
        sendJson(res, 200, { ok: true, chaosConfig });
        return;
      }
      if (method === "POST" && pathname === "/__chaos/captcha/solve") {
        chaosConfig.captchaSolved = true;
        const sent = wsHub.broadcastJson({ __twinCmd: "captcha_solved" });
        sendJson(res, 200, { ok: true, solved: true, notifiedClients: sent });
        return;
      }
      if (method === "GET" && pathname === "/__chaos/captcha/status") {
        sendJson(res, 200, {
          solved: chaosConfig.captchaSolved,
          captchaOnPath: chaosConfig.captchaOnPath,
          captchaTriggeredCount,
        });
        return;
      }
      if (method === "POST" && pathname === "/__chaos/ws/push") {
        const body = await readJsonBody(req);
        let outgoing: unknown = body;
        if (body.cmd === "reconnect_swap" || body.__twinCmd === "reconnect_swap") {
          outgoing = { __twinCmd: "reconnect_swap" };
        } else if (body.cmd === "captcha_solved" || body.__twinCmd === "captcha_solved") {
          chaosConfig.captchaSolved = true;
          outgoing = { __twinCmd: "captcha_solved" };
        } else if (body.payload !== undefined) {
          outgoing = body.payload;
        }
        const clients = wsHub.broadcastJson(outgoing);
        sendJson(res, 200, { ok: true, clients });
        return;
      }
      if (method === "GET" && pathname === "/__chaos/state") {
        sendJson(res, 200, {
          submittedOnlinePosts,
          cancelledTrackingNos,
          stockUpdates,
          auditLog,
          wsClientsCount: wsHub.clientCount,
          csrfToken,
          captchaTriggeredCount,
          pageGotoCount,
          chaosConfig,
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: `Unknown chaos route: ${pathname}` });
      return;
    }

    // ------------------------------------------------------------------
    // 2. HTML Pages (/ffa/* and /)
    // ------------------------------------------------------------------
    if (method === "GET" && (pathname === "/" || pathname.startsWith("/ffa/"))) {
      pageGotoCount++;
      recordAudit(method, pathname, queryStr, 200, "html_page");
      const html = renderDigitalTwinPage({
        pathname,
        csrfToken,
        shopId: "D1",
        shopName: "小花园里(仿真孪生)",
      });
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(html);
      return;
    }

    // ------------------------------------------------------------------
    // 3. Session / CSRF refresh (/common/index/index)
    // ------------------------------------------------------------------
    if (method === "GET" && pathname === "/common/index/index") {
      if (chaosConfig.authExpired) {
        recordAudit(method, pathname, queryStr, 200, "auth_expired");
        sendJson(res, 200, { code: 10008, msg: "请先登录" });
        return;
      }
      csrfSeq++;
      csrfToken = `twin_csrf_${csrfSeq}`;
      recordAudit(method, pathname, queryStr, 200, `csrf_rotated:${csrfToken}`);
      sendJson(
        res,
        200,
        { code: 0, data: { token: csrfToken, shop_id: "D1", shop_name: "小花园里(仿真孪生)" } },
        {
          "x-secsdk-csrf-token": csrfToken,
          "set-cookie": `__token=${csrfToken}; Path=/`,
        },
      );
      return;
    }

    // ------------------------------------------------------------------
    // 4. Risk / Auth / CSRF Chaos Middleware for Doudian API endpoints
    // ------------------------------------------------------------------
    if (chaosConfig.authExpired) {
      recordAudit(method, pathname, queryStr, 200, "auth_expired");
      sendJson(res, 200, { code: 10008, msg: "请先登录" });
      return;
    }

    if (isCaptchaTriggeredForPath(pathname)) {
      captchaTriggeredCount++;
      recordAudit(method, pathname, queryStr, 200, "captcha_triggered");
      sendJson(
        res,
        200,
        { code: 10000, verify_data: { decision: "captcha", subtype: "slide" } },
        {
          "bdturing-verify": "1",
          "x-vc-bdturing-parameters": JSON.stringify({ subtype: "slide" }),
        },
      );
      return;
    }

    if (chaosConfig.csrfRotateOnce && method !== "GET") {
      chaosConfig.csrfRotateOnce = false;
      recordAudit(method, pathname, queryStr, 200, "csrf_rotate_once_10010");
      sendJson(res, 200, { code: 10010, msg: "token expired" });
      return;
    }

    if (chaosConfig.rpcErrorOnPath && pathname === chaosConfig.rpcErrorOnPath) {
      recordAudit(method, pathname, queryStr, 500, "simulated_upstream_500");
      sendJson(res, 500, { code: 50000, msg: "simulated_upstream_500" });
      return;
    }

    // ------------------------------------------------------------------
    // 5. Orders: /api/order/searchlist & /api/order/tabcnt
    // ------------------------------------------------------------------
    if (method === "GET" && pathname === "/api/order/searchlist") {
      const page = Math.max(0, parseIntParam(parsedUrl.searchParams.get("page"), 0));
      const pageSize = Math.max(1, Math.min(200, parseIntParam(parsedUrl.searchParams.get("pageSize"), 100)));
      const orderIdParam = parsedUrl.searchParams.get("order_id");
      const orderIds = splitCommaIds(orderIdParam);
      const orderStatusParam = parsedUrl.searchParams.get("order_status");
      const aftersaleStatusParam = parsedUrl.searchParams.get("aftersale_status");

      let filtered = orders.slice();
      if (orderIds.length > 0) {
        const targetSet = new Set(orderIds);
        filtered = filtered.filter((ord) => matchesOrderId(ord, targetSet));
      }
      if (orderStatusParam === "stock_up") {
        filtered = filtered.filter((ord) => ord.order_status === 2);
      }

      // Apply snapshot2Ambush on 2nd consecutive lookup of an order_id during dispatch
      const materialized = filtered.map((ord) => {
        if (orderIds.length === 0) return ord;
        const lookupKey = ord.shop_order_id;
        const nextCount = (orderSearchLookupCounts.get(lookupKey) ?? 0) + 1;
        orderSearchLookupCounts.set(lookupKey, nextCount);
        return applySnapshot2AmbushToOrderCopy(ord, nextCount);
      });

      const finalFiltered =
        aftersaleStatusParam === "1" && orderIds.length === 0
          ? materialized.filter((ord) => !orderHasActiveAftersale(ord))
          : materialized;

      const sorted = finalFiltered.sort((a, b) => (b.create_time || 0) - (a.create_time || 0));
      const start = page * pageSize;
      const sliced = sorted.slice(start, start + pageSize);
      recordAudit(method, pathname, queryStr, 200, `rows=${sliced.length}/${sorted.length}`);
      sendJson(res, 200, { code: 0, st: 0, total: sorted.length, data: sliced });
      return;
    }

    if (method === "GET" && pathname === "/api/order/tabcnt") {
      const nowSec = Math.floor(Date.now() / 1000);
      const stockUp = orders.filter((o) => o.order_status === 2).length;
      const expShip = orders.filter((o) => o.order_status === 2 && o.exp_ship_time > 0 && o.exp_ship_time - nowSec <= 24 * 3600).length;
      recordAudit(method, pathname, queryStr, 200, `stock_up=${stockUp}`);
      sendJson(res, 200, { code: 0, data: { stock_up: stockUp, exp_ship: expShip } });
      return;
    }

    // ------------------------------------------------------------------
    // 6. Aftersales: POST /after_sale/pc/list & GET /shopuser/aftersale/counts
    // ------------------------------------------------------------------
    if (method === "POST" && pathname === "/after_sale/pc/list") {
      const body = await readJsonBody(req);
      const page = Math.max(1, Number(body.page ?? parseIntParam(parsedUrl.searchParams.get("page"), 1)) || 1);
      const pageSize = Math.max(1, Math.min(200, Number(body.pageSize ?? parseIntParam(parsedUrl.searchParams.get("pageSize"), 100)) || 100));
      const searchIds = splitCommaIds(
        typeof body.search_id === "string"
          ? body.search_id
          : typeof body.order_id === "string"
            ? body.order_id
            : undefined,
      );
      const applyStart = Number(body.apply_time_start ?? 0);
      const applyEnd = Number(body.apply_time_end ?? 0);

      let filtered = aftersales.slice();
      if (searchIds.length > 0) {
        const targetSet = new Set(searchIds);
        filtered = filtered.filter((a) => {
          const candidates = [
            a.after_sale_info.related_id,
            a.after_sale_info.shop_order_id,
            a.order_info.shop_order_id,
            a.order_info.sku_order_id || "",
            ...(a.order_info.related_order_info ?? []).flatMap((r) => [r.sku_order_id, r.order_id || ""]),
          ].filter(Boolean);
          return candidates.some((id) => targetSet.has(id));
        });
      } else {
        if (Number.isFinite(applyStart) && applyStart > 0) {
          filtered = filtered.filter((a) => a.after_sale_info.apply_time >= applyStart);
        }
        if (Number.isFinite(applyEnd) && applyEnd > 0) {
          filtered = filtered.filter((a) => a.after_sale_info.apply_time <= applyEnd);
        }
      }

      filtered.sort((a, b) => (b.after_sale_info.apply_time || 0) - (a.after_sale_info.apply_time || 0));
      const offset = (page - 1) * pageSize;
      const sliced = filtered.slice(offset, offset + pageSize);
      const hasMore = offset + sliced.length < filtered.length;
      recordAudit(method, pathname, queryStr, 200, `items=${sliced.length}/${filtered.length}`);
      sendJson(res, 200, {
        code: 0,
        data: {
          items: sliced,
          total: filtered.length,
          has_more: hasMore,
        },
      });
      return;
    }

    if (method === "GET" && pathname === "/shopuser/aftersale/counts") {
      const waitAudit = aftersales.filter((a) => a.after_sale_info.after_sale_status === 6).length;
      const waitRecv = aftersales.filter((a) => a.after_sale_info.after_sale_status === 11).length;
      const waitUser = aftersales.filter((a) => a.after_sale_info.after_sale_status === 7 || a.after_sale_info.after_sale_status === 27).length;
      const dispute = aftersales.filter((a) => a.after_sale_info.after_sale_status === 29).length;
      recordAudit(method, pathname, queryStr, 200);
      sendJson(res, 200, {
        code: 0,
        data: {
          wait_shop_audit_aggregate_count: waitAudit,
          wait_shop_receive_or_send_aggregate_count: waitRecv,
          wait_user_deal_aggregate_count: waitUser,
          dispute_aggregate_count: dispute,
          platform_auto_deal_aggregate_count: 0,
          all_audit: waitAudit,
        },
      });
      return;
    }

    // ------------------------------------------------------------------
    // 7. Parcels: getPackageList, getPackageFastTagInfo, getExceptionPackageAggr, searchPackageList
    // ------------------------------------------------------------------
    if (method === "GET" && pathname === "/shopuser/power/getPackageList") {
      const startSec = parseIntParam(parsedUrl.searchParams.get("deliveryTimeStart"), 0);
      const endSec = parseIntParam(parsedUrl.searchParams.get("deliveryTimeEnd"), 0);
      if (startSec > 0 && endSec > 0 && endSec - startSec > 30 * 86400) {
        recordAudit(method, pathname, queryStr, 200, "err_10001_range_gt_30d");
        sendJson(res, 200, { code: 10001, msg: "查询时间跨度不能超过30天" });
        return;
      }
      const page = Math.max(1, parseIntParam(parsedUrl.searchParams.get("page"), 1));
      const pageSize = Math.max(1, Math.min(200, parseIntParam(parsedUrl.searchParams.get("pageSize"), 100)));
      const packageStateParam = parsedUrl.searchParams.get("packageState");

      // Decrement parcelDelayBeforeVisible on each read
      const visible: TwinParcel[] = [];
      for (const p of parcels) {
        if (typeof p.visibleAfterReads === "number" && p.visibleAfterReads > 0) {
          p.visibleAfterReads -= 1;
          continue;
        }
        visible.push(p);
      }

      let filtered = visible.filter((p) => p.online_send_track_status !== "shop_canceled" && p.online_send_track_status !== "logistics_canceled");
      if (startSec > 0) filtered = filtered.filter((p) => p.deliveryTime >= startSec);
      if (endSec > 0) filtered = filtered.filter((p) => p.deliveryTime <= endSec);
      if (packageStateParam && packageStateParam.trim()) {
        const wantState = Number.parseInt(packageStateParam.trim(), 10);
        if (Number.isFinite(wantState)) {
          filtered = filtered.filter((p) => p.packageState === wantState);
        }
      }
      filtered.sort((a, b) => (b.deliveryTime || 0) - (a.deliveryTime || 0));
      const offset = (page - 1) * pageSize;
      const sliced = filtered.slice(offset, offset + pageSize);
      recordAudit(method, pathname, queryStr, 200, `list=${sliced.length}/${filtered.length}`);
      sendJson(res, 200, { code: 0, data: { list: sliced, total: filtered.length } });
      return;
    }

    if (method === "GET" && pathname === "/shopuser/power/getPackageFastTagInfo") {
      const visible = parcels.filter(
        (p) => (!p.visibleAfterReads || p.visibleAfterReads <= 0) && p.online_send_track_status !== "shop_canceled",
      );
      const shipped = visible.filter((p) => p.collectTime > 0 && p.packageState !== 3).length;
      const signed = visible.filter((p) => p.packageState === 3 || p.signTime > 0).length;
      recordAudit(method, pathname, queryStr, 200);
      sendJson(res, 200, {
        code: 0,
        data: { Total: visible.length, ShippedCount: shipped, SignedCount: signed },
      });
      return;
    }

    if (method === "GET" && pathname === "/shopuser/power/getExceptionPackageAggr") {
      const counts = new Map<string, number>();
      for (const p of parcels) {
        if (p.visibleAfterReads && p.visibleAfterReads > 0) continue;
        for (const ex of p.exceptionList) {
          if (ex.statusDesc && /已完结|已处理|已忽略/.test(ex.statusDesc)) continue;
          const k = ex.exceptionSubType || ex.exceptionName || "TRANS_EXCEPTION";
          counts.set(k, (counts.get(k) ?? 0) + 1);
        }
      }
      const data = [...counts.entries()].map(([exceptionSubType, exceptionSubTypeCount]) => ({
        exceptionSubType,
        exceptionSubTypeCount,
      }));
      recordAudit(method, pathname, queryStr, 200);
      sendJson(res, 200, { code: 0, data });
      return;
    }

    if (method === "GET" && pathname === "/api/order/searchPackageList") {
      const page = Math.max(0, parseIntParam(parsedUrl.searchParams.get("page"), 0));
      const pageSize = Math.max(1, Math.min(200, parseIntParam(parsedUrl.searchParams.get("pageSize"), 50)));
      const qIds = splitCommaIds(parsedUrl.searchParams.get("order_id_or_track_no"));
      const deliverStatus = parsedUrl.searchParams.get("deliver_goods_status");

      let filtered = parcels.slice();
      if (deliverStatus && deliverStatus.trim()) {
        filtered = filtered.filter((p) => p.deliver_goods_status === deliverStatus.trim());
      }
      if (qIds.length > 0) {
        const targetSet = new Set(qIds);
        filtered = filtered.filter((p) => {
          if (targetSet.has(p.trackNo)) return true;
          return p.orderList.some(
            (o) =>
              targetSet.has(o.shop_order_id) ||
              (o.orderId && targetSet.has(o.orderId)) ||
              (o.skuOrderInfoList ?? []).some((ch) => targetSet.has(ch.sku_order_id)),
          );
        });
      }
      filtered.sort((a, b) => (b.deliveryTime || 0) - (a.deliveryTime || 0));
      const start = page * pageSize;
      const sliced = filtered.slice(start, start + pageSize).map((p) => ({
        tracking_no: p.trackNo,
        logistics_company_code: p.express,
        logistics_company_name: p.expressName,
        online_send_track_status: p.online_send_track_status,
        deliver_goods_status: p.deliver_goods_status,
        buttons: p.buttons,
        fetch_tracking_no_time: p.deliveryTime,
        order_list: p.orderList.map((o) => ({
          shop_order_id: o.shop_order_id,
          product_item: (o.skuOrderInfoList ?? []).map((ch) => ({ item_order_id: ch.sku_order_id })),
        })),
      }));
      recordAudit(method, pathname, queryStr, 200, `pkgs=${sliced.length}/${filtered.length}`);
      sendJson(res, 200, { code: 0, total: filtered.length, data: sliced });
      return;
    }

    // ------------------------------------------------------------------
    // 8. Products & Stock: list, previewOnline, updateStock, checkReqComplete
    // ------------------------------------------------------------------
    if (method === "GET" && pathname === "/product/tproduct/list") {
      const page = Math.max(0, parseIntParam(parsedUrl.searchParams.get("page"), 0));
      const pageSize = Math.max(1, Math.min(200, parseIntParam(parsedUrl.searchParams.get("pageSize"), 100)));
      const sorted = products.slice().sort((a, b) => (b.audit_time || 0) - (a.audit_time || 0));
      const start = page * pageSize;
      const sliced = sorted.slice(start, start + pageSize);
      recordAudit(method, pathname, queryStr, 200, `products=${sliced.length}/${sorted.length}`);
      sendJson(res, 200, { code: 0, total: sorted.length, data: sliced });
      return;
    }

    if (method === "GET" && pathname === "/product/tproduct/previewOnline") {
      const productId = (parsedUrl.searchParams.get("product_id") || "").trim();
      const prod = products.find((p) => p.product_id === productId) || products[0];
      if (!prod) {
        recordAudit(method, pathname, queryStr, 200, "product_not_found");
        sendJson(res, 200, { code: 404, msg: "商品不存在" });
        return;
      }
      recordAudit(method, pathname, queryStr, 200, `product_id=${prod.product_id}`);
      sendJson(res, 200, {
        code: 0,
        data: {
          product_id: prod.product_id,
          req_token: prod.req_token,
          sku_lock_infos: prod.sku_lock_infos,
          spec_prices: prod.spec_prices,
        },
      });
      return;
    }

    if (method === "POST" && pathname === "/product/tproduct/updateStock") {
      const body = await readJsonBody(req);
      if (chaosConfig.stockBehavior === "rate_limit_400012") {
        recordAudit(method, pathname, queryStr, 200, "stock_rate_limit_400012");
        sendJson(res, 200, { code: 400012, msg: "操作过于频繁，请完成安全验证" });
        return;
      }
      const productId = String(body.product_id ?? "").trim();
      const reqToken = String(body.req_token ?? "").trim() || `req_${Date.now()}`;
      const items = Array.isArray(body.stock_items) ? (body.stock_items as Array<Record<string, unknown>>) : [];
      const firstItem = items[0];
      const skuId = String(firstItem?.sku_id ?? "").trim();
      const targetStock = Number(firstItem?.stock_num ?? 0);

      if (chaosConfig.stockBehavior === "async_30001") {
        pendingAsyncStock.set(reqToken, {
          reqToken,
          productId,
          skuId,
          targetStock,
          pollCount: 0,
        });
        recordAudit(method, pathname, queryStr, 200, `stock_async_30001:${reqToken}`);
        sendJson(res, 200, { code: 30001, msg: "异步库存任务处理中", data: { req_token: reqToken } });
        return;
      }

      const applied = applyStockMutation(productId, skuId, targetStock, reqToken, false);
      if (!applied) {
        recordAudit(method, pathname, queryStr, 200, "stock_sku_not_found");
        sendJson(res, 200, { code: 10002, msg: "商品或SKU不存在" });
        return;
      }
      recordAudit(method, pathname, queryStr, 200, `stock_updated:${skuId}->${targetStock}`);
      sendJson(res, 200, { code: 0, data: { status: 2 } });
      return;
    }

    if (method === "GET" && pathname === "/product/tproduct/checkReqComplete") {
      const reqToken = (parsedUrl.searchParams.get("req_token") || "").trim();
      const pending = pendingAsyncStock.get(reqToken);
      if (!pending) {
        recordAudit(method, pathname, queryStr, 200, "checkReqComplete_done");
        sendJson(res, 200, { code: 0, data: { status: 2 } });
        return;
      }
      pending.pollCount += 1;
      if (pending.pollCount < 2) {
        recordAudit(method, pathname, queryStr, 200, `checkReqComplete_poll_${pending.pollCount}`);
        sendJson(res, 200, { code: 0, data: { status: 1 } });
        return;
      }
      pendingAsyncStock.delete(reqToken);
      applyStockMutation(pending.productId, pending.skuId, pending.targetStock, reqToken, true);
      recordAudit(method, pathname, queryStr, 200, `checkReqComplete_committed:${pending.skuId}->${pending.targetStock}`);
      sendJson(res, 200, { code: 0, data: { status: 2 } });
      return;
    }

    // ------------------------------------------------------------------
    // 9. Addresses: getAfterSaleList & shopAddressPreCheck
    // ------------------------------------------------------------------
    if (method === "GET" && pathname === "/shopuser/tshopuser/getAfterSaleList") {
      const page = Math.max(1, parseIntParam(parsedUrl.searchParams.get("page"), 1));
      const pageSize = Math.max(1, Math.min(500, parseIntParam(parsedUrl.searchParams.get("pageSize"), 200)));
      const keyword = (parsedUrl.searchParams.get("keyword") || "").trim().toUpperCase();

      const materialized: TwinAddress[] = addresses.map((a) => ({
        ...a,
        address_id: a.address_id ?? a.id,
      }));

      if (chaosConfig.duplicateAddressWeaverNo) {
        const dupTarget = chaosConfig.duplicateAddressWeaverNo.trim().toUpperCase();
        const orig = materialized.find((a) => `${a.user_name} ${a.remark}`.toUpperCase().includes(dupTarget));
        if (orig) {
          const dupId = `${orig.address_id ?? orig.id}_dup`;
          materialized.push({
            ...structuredClone(orig),
            id: dupId,
            address_id: dupId,
            detail_address: `${orig.detail_address} 副址`,
            detail: `${orig.detail} 副址`,
            is_default: 0,
            is_send_default: 0,
          });
        }
      }

      const extraDummyCount = Math.max(0, Math.floor(chaosConfig.extraDummyAddressCount ?? 0));
      for (let i = 1; i <= extraDummyCount; i++) {
        const seq = String(i).padStart(4, "0");
        const dummyId = `addr_dummy_${seq}`;
        materialized.push({
          id: dummyId,
          address_id: dummyId,
          user_name: `DUMMY-${seq} 占位地址`,
          mobile: `137${String(10000000 + i).slice(-8)}`,
          province_name: "江苏省",
          city_name: "苏州市",
          town_name: "工业园区",
          street_name: "湖西街道",
          detail_address: `星海街${i}号`,
          detail: `星海街${i}号`,
          is_default: 0,
          is_send_default: 0,
          after_sale_note: "",
          remark: "",
          operation_pre_check_info: { can_delete: true, allow_delete: true },
        });
      }

      let filtered = materialized;
      if (keyword) {
        filtered = filtered.filter((a) => {
          const hay = `${a.user_name} ${a.mobile} ${a.province_name} ${a.city_name} ${a.town_name} ${a.detail_address} ${a.remark}`.toUpperCase();
          return hay.includes(keyword);
        });
      }
      const offset = (page - 1) * pageSize;
      const sliced = filtered.slice(offset, offset + pageSize);
      recordAudit(method, pathname, queryStr, 200, `addrs=${sliced.length}/${filtered.length}`);
      sendJson(res, 200, {
        code: 0,
        data: {
          address_list: sliced,
          normal_address_count: filtered.length,
          abnormal_address_count: 0,
          total: filtered.length,
        },
      });
      return;
    }

    if (method === "GET" && pathname === "/shopuser/tshopuser/shopAddressPreCheck") {
      recordAudit(method, pathname, queryStr, 200);
      sendJson(res, 200, { code: 0, data: { add_address_block: chaosConfig.addAddressBlock } });
      return;
    }

    // ------------------------------------------------------------------
    // 10. Shipping Bills: QuerySettlementList
    // ------------------------------------------------------------------
    if (method === "GET" && pathname === "/api/sc/onlinedeliver/settlement/QuerySettlementList") {
      const page = Math.max(1, parseIntParam(parsedUrl.searchParams.get("page"), 1));
      const pageSize = Math.max(1, Math.min(500, parseIntParam(parsedUrl.searchParams.get("pageSize"), 200)));
      const startSec = parseIntParam(parsedUrl.searchParams.get("settleTimeStart"), 0);
      const endSec = parseIntParam(parsedUrl.searchParams.get("settleTimeEnd"), 0);

      let filtered = shippingBills.slice();
      if (startSec > 0) filtered = filtered.filter((b) => (b.settlementTime || b.settleTime) >= startSec);
      if (endSec > 0) filtered = filtered.filter((b) => (b.settlementTime || b.settleTime) <= endSec);
      filtered.sort((a, b) => (b.settlementTime || b.settleTime || 0) - (a.settlementTime || a.settleTime || 0));
      const offset = (page - 1) * pageSize;
      const sliced = filtered.slice(offset, offset + pageSize);
      recordAudit(method, pathname, queryStr, 200, `bills=${sliced.length}/${filtered.length}`);
      sendJson(res, 200, { code: 0, data: { list: sliced, total: filtered.length } });
      return;
    }

    // ------------------------------------------------------------------
    // 11. Online Post Direct RPC
    // ------------------------------------------------------------------
    if (method === "GET" && pathname === "/api/order/getPackageConfig") {
      const cfgValue = JSON.stringify({ auto_combine: chaosConfig.autoCombine });
      const pkgCfg = { config_key: "package_combine_config", config_value: cfgValue };
      recordAudit(method, pathname, queryStr, 200, `auto_combine=${chaosConfig.autoCombine}`);
      sendJson(res, 200, { code: 0, package_config: pkgCfg, data: { package_config: pkgCfg } });
      return;
    }

    if (method === "POST" && pathname === "/api/order/sendcheck") {
      const body = await readJsonBody(req);
      const reqOrderIds = Array.isArray(body.orderIds) ? body.orderIds.map(String) : [];
      const doubleCheckDetail: Array<{ title: string; subTitle: string }> = [];

      const ambush = chaosConfig.snapshot2Ambush;
      if (ambush && (ambush.kind === "refund" || ambush.kind === "address_changed" || ambush.kind === "buyer_risk")) {
        const hitAmbush =
          !ambush.orderId ||
          reqOrderIds.some((id) => id === ambush.orderId || id.startsWith(`${ambush.orderId}_`)) ||
          orders.some(
            (o) =>
              reqOrderIds.includes(o.shop_order_id) &&
              o.product_item.some((p) => p.item_order_id === ambush.orderId),
          );
        const alreadySeenTwice = reqOrderIds.some((id) => (orderSearchLookupCounts.get(id) ?? 0) >= 2);
        if (hitAmbush && (ambush.onSendcheck === true || alreadySeenTwice)) {
          doubleCheckDetail.push({
            title: ambush.kind === "refund" ? "订单存在退款申请" : "买家已修改收货地址",
            subTitle: ambush.alertMessage || "请核实订单最新状态后再发货",
          });
        }
      }

      for (const oid of reqOrderIds) {
        const ord = orders.find((o) => o.shop_order_id === oid);
        if (ord && orderHasActiveAftersale(ord)) {
          doubleCheckDetail.push({
            title: "订单存在售后/退款",
            subTitle: `订单 ${oid} 处于售后中，不可发货`,
          });
        }
      }

      if (chaosConfig.sendcheckWarningByOrderId) {
        const sendList = Array.isArray(body.sendList) ? (body.sendList as Array<Record<string, unknown>>) : [];
        const candidateIds = new Set<string>(reqOrderIds);
        for (const oid of reqOrderIds) {
          const ord = orders.find((o) => o.shop_order_id === oid);
          if (ord) {
            for (const p of ord.product_item) {
              if (p.item_order_id) candidateIds.add(p.item_order_id);
            }
          }
        }
        for (const item of sendList) {
          if (item?.orderId) candidateIds.add(String(item.orderId));
          const pis = Array.isArray(item?.productItem) ? (item.productItem as Array<Record<string, unknown>>) : [];
          for (const pi of pis) {
            if (pi?.skuOrderId) candidateIds.add(String(pi.skuOrderId));
          }
        }
        const seenWarnings = new Set<string>();
        for (const cid of candidateIds) {
          const warn = chaosConfig.sendcheckWarningByOrderId[cid];
          if (warn && !seenWarnings.has(warn)) {
            seenWarnings.add(warn);
            doubleCheckDetail.push({
              title: "发货前校验拦截",
              subTitle: warn,
            });
          }
        }
      }

      recordAudit(method, pathname, queryStr, 200, `alerts=${doubleCheckDetail.length}`);
      sendJson(res, 200, {
        code: 0,
        data: {
          doubleCheckDetail,
          dis_continue_btn: doubleCheckDetail.length > 0,
          needSerialNoShopOrders: [],
        },
      });
      return;
    }

    if (method === "POST" && pathname === "/api/order/get_online_send_express_info") {
      const body = await readJsonBody(req);
      const shopOrderList = Array.isArray(body.shop_order_list)
        ? (body.shop_order_list as Array<Record<string, unknown>>)
        : [];
      const pkgCount = Math.max(1, shopOrderList.length);
      const reqShopIds: string[] = [];
      for (const entry of shopOrderList) {
        const bases = Array.isArray(entry.order_base) ? (entry.order_base as Array<Record<string, unknown>>) : [];
        for (const b of bases) {
          if (b?.shop_order_id) reqShopIds.push(String(b.shop_order_id));
        }
      }

      totalExpressQuoteCalls += 1;
      let maxOrderCallCount = 0;
      for (const sid of reqShopIds) {
        const next = (expressQuoteCallCounts.get(sid) ?? 0) + 1;
        expressQuoteCallCounts.set(sid, next);
        if (next > maxOrderCallCount) maxOrderCallCount = next;
      }

      const ambush = chaosConfig.snapshot2Ambush;
      let freightJumpFen: number | null = null;
      if (ambush && ambush.kind === "freight_jump") {
        const orderMatches =
          !ambush.orderId ||
          reqShopIds.includes(ambush.orderId) ||
          orders.some(
            (o) =>
              reqShopIds.includes(o.shop_order_id) &&
              o.product_item.some((p) => p.item_order_id === ambush.orderId),
          );
        const callTriggered = ambush.onSecondCallOnly
          ? maxOrderCallCount >= 2 || totalExpressQuoteCalls >= 2
          : (Boolean(ambush.orderId) && orderMatches) || maxOrderCallCount >= 2 || totalExpressQuoteCalls >= 2;
        if (orderMatches && callTriggered) {
          freightJumpFen = Number.isFinite(ambush.freightFen) ? Number(ambush.freightFen) : 2500;
        }
      }

      const defaultQuotes: Record<string, CarrierQuoteConfig> = {
        yunda: { name: "韵达快递", costFen: 350 },
        zhongtong: { name: "中通快递", costFen: 380 },
        jd: { name: "京东物流", costFen: 800 },
      };
      const quotesMap = chaosConfig.carrierQuotes ?? defaultQuotes;

      const expressInfo = Object.entries(quotesMap).map(([code, q]) => {
        const norm = normalizeCarrierDisplay(code);
        const perPkgFen = freightJumpFen !== null ? freightJumpFen : q.costFen;
        const priceInfos = Array.from({ length: pkgCount }, (_, idx) => ({
          shop_order_id: reqShopIds[idx] || "",
          logistics_cost: perPkgFen,
          insured_cost: 0,
        }));
        return {
          logistics_company_code: norm.code,
          logistics_company_name: q.name || norm.name,
          cant_send: Boolean(q.cantSend),
          express_remark: q.remark || "",
          total_cost: perPkgFen * pkgCount,
          total_logistics_cost: perPkgFen * pkgCount,
          price_infos: priceInfos,
        };
      });

      recordAudit(method, pathname, queryStr, 200, `pkgs=${pkgCount}${freightJumpFen !== null ? `,freight_jump=${freightJumpFen}` : ""}`);
      sendJson(res, 200, {
        code: 0,
        data: {
          express_info: expressInfo,
          fail_order_ids: [],
          send_address_uncovered: null,
        },
      });
      return;
    }

    if (method === "GET" && pathname === "/api/order/is_tracking_no_and_logistics_company_match") {
      const reqShopOrderIds = splitCommaIds(parsedUrl.searchParams.get("shop_order_ids"));
      const notices: string[] = [...(chaosConfig.carrierPromiseNotices ?? [])];
      if (chaosConfig.carrierMatchNoticeByOrderId) {
        const candidateIds = new Set<string>(reqShopOrderIds);
        for (const oid of reqShopOrderIds) {
          const ord = orders.find((o) => o.shop_order_id === oid);
          if (ord) {
            for (const p of ord.product_item) {
              if (p.item_order_id) candidateIds.add(p.item_order_id);
            }
          }
        }
        for (const cid of candidateIds) {
          const noticeText = chaosConfig.carrierMatchNoticeByOrderId[cid];
          if (noticeText && !notices.includes(noticeText)) {
            notices.push(noticeText);
          }
        }
      }
      recordAudit(method, pathname, queryStr, 200, notices.length > 0 ? `notices=${notices.length}` : undefined);
      sendJson(res, 200, {
        code: 0,
        data: { notice_message_list: notices },
      });
      return;
    }

    if (method === "POST" && pathname === "/api/order/create_online_send_track_nos_and_deliver_goods") {
      const body = await readJsonBody(req);
      const carrier = normalizeCarrierDisplay(String(body.logistics_company_code ?? "yunda"));
      const addrObj = (body.address && typeof body.address === "object" ? body.address : {}) as Record<string, unknown>;
      const shopOrderList = Array.isArray(body.shop_order_list)
        ? (body.shop_order_list as Array<Record<string, unknown>>)
        : [];
      const partialFailSet = new Set(chaosConfig.partialSubmitFailOrderIds ?? []);
      const failSet = new Set(chaosConfig.bookingFailOrderIds ?? []);
      const nowSec = Math.floor(Date.now() / 1000);

      const successFetch: Array<{ shop_order_id: string; tracking_no: string; logistics_company_code: string }> = [];
      const successDeliver: Array<{ shop_order_id: string; tracking_no: string }> = [];
      const failFetch: Array<{ shop_order_id: string; fail_msg: string }> = [];
      const bookedOrderIds: string[] = [];
      const bookedTrackNos: string[] = [];

      for (const pkgEntry of shopOrderList) {
        const bases = Array.isArray(pkgEntry.order_base) ? (pkgEntry.order_base as Array<Record<string, unknown>>) : [];
        const sids = bases.map((b) => String(b?.shop_order_id ?? "").trim()).filter(Boolean);
        if (sids.length === 0) continue;

        const partialFailedId = sids.find((id) => {
          if (partialFailSet.has(id)) return true;
          const ord = orders.find((o) => o.shop_order_id === id);
          return Boolean(ord?.product_item.some((p) => partialFailSet.has(p.item_order_id)));
        });
        if (partialFailedId) {
          failFetch.push({ shop_order_id: partialFailedId, fail_msg: "超区无法揽收" });
          continue;
        }

        const failedId = sids.find((id) => {
          if (failSet.has(id)) return true;
          const ord = orders.find((o) => o.shop_order_id === id);
          return Boolean(ord?.product_item.some((p) => failSet.has(p.item_order_id)));
        });
        if (failedId) {
          failFetch.push({ shop_order_id: failedId, fail_msg: "订单风控拦截或已售后，取号失败" });
          continue;
        }

        const trackingNo = `YT99${String(waybillSeq++).padStart(10, "0")}`;
        bookedTrackNos.push(trackingNo);
        const orderListForParcel: TwinParcel["orderList"] = [];

        for (const sid of sids) {
          bookedOrderIds.push(sid);
          successFetch.push({ shop_order_id: sid, tracking_no: trackingNo, logistics_company_code: carrier.code });
          successDeliver.push({ shop_order_id: sid, tracking_no: trackingNo });

          const ord = orders.find((o) => o.shop_order_id === sid);
          if (ord) {
            ord.order_status = 3;
            ord.order_status_info = { order_status: 3, order_status_text: "已发货" };
            ord.update_time = nowSec;
            orderListForParcel.push({
              shop_order_id: sid,
              orderId: sid,
              skuOrderInfoList: ord.product_item.map((p) => ({ sku_order_id: p.item_order_id })),
            });
          } else {
            orderListForParcel.push({
              shop_order_id: sid,
              orderId: sid,
              skuOrderInfoList: [{ sku_order_id: sid }],
            });
          }
        }

        parcels.unshift({
          trackNo: trackingNo,
          express: carrier.code,
          expressName: carrier.name,
          deliveryTime: nowSec,
          collectTime: 0,
          signTime: 0,
          updateTime: nowSec,
          packageState: 1,
          packageStateDesc: "待揽收",
          online_send_track_status: "wait_collect",
          deliver_goods_status: "deliver_goods_finish",
          buttons: ["cancel_online_send"],
          orderList: orderListForParcel,
          exceptionList: [],
          ...(chaosConfig.parcelDelayBeforeVisible > 0
            ? { visibleAfterReads: chaosConfig.parcelDelayBeforeVisible }
            : {}),
        });
      }

      if (bookedTrackNos.length > 0) {
        submittedOnlinePosts.push({
          ts: Date.now(),
          carrierCode: carrier.code,
          addressUserName: String(addrObj.user_name ?? addrObj.reciever_name ?? ""),
          orderIds: bookedOrderIds,
          trackingNos: bookedTrackNos,
        });
      }

      recordAudit(method, pathname, queryStr, 200, `booked=${bookedTrackNos.join(",")}`);
      sendJson(res, 200, {
        code: 0,
        data: {
          success_fetch_tracking_no_list: successFetch,
          success_deliver_list: successDeliver,
          fail_fetch_list: failFetch,
          fail_deliver_list: [],
        },
      });
      return;
    }

    if (method === "POST" && pathname === "/api/order/cancel_online_send_track_nos") {
      const body = await readJsonBody(req);
      const cancelList = Array.isArray(body.cancel_list) ? (body.cancel_list as Array<Record<string, unknown>>) : [];
      const successList: Array<{ tracking_no: string }> = [];
      const failList: Array<{ tracking_no: string; fail_msg: string }> = [];
      const pickedUpStatuses = new Set(["collected", "on_the_way", "delivering", "wait_pick", "signed", "returned"]);

      for (const item of cancelList) {
        const tn = String(item.tracking_no ?? "").trim();
        if (!tn) continue;
        const pkg = parcels.find((p) => p.trackNo === tn);
        if (!pkg) {
          failList.push({ tracking_no: tn, fail_msg: "未找到对应运单" });
          continue;
        }
        if (pkg.collectTime > 0 || pickedUpStatuses.has(pkg.online_send_track_status)) {
          failList.push({ tracking_no: tn, fail_msg: "包裹已揽收，无法取消寄件" });
          continue;
        }
        pkg.online_send_track_status = "shop_canceled";
        pkg.packageStateDesc = "已取消";
        pkg.buttons = [];
        if (!cancelledTrackingNos.includes(tn)) {
          cancelledTrackingNos.push(tn);
        }
        successList.push({ tracking_no: tn });
      }

      recordAudit(method, pathname, queryStr, 200, `cancelled=${successList.length},failed=${failList.length}`);
      sendJson(res, 200, {
        code: 0,
        data: {
          success_list: successList,
          fail_list: failList,
        },
      });
      return;
    }

    // ------------------------------------------------------------------
    // 12. Export Center (all 4 jumps + /__export/download/:taskId)
    // ------------------------------------------------------------------
    if (method === "GET" && pathname === "/order/torder/checkIsAllowExport") {
      const gate = checkExportChaosGate("orders");
      recordAudit(method, pathname, queryStr, 200, gate ? "export_gate_blocked" : "allow");
      sendJson(res, 200, gate ?? { code: 0, data: { is_allow: true } });
      return;
    }

    if (method === "POST" && pathname === "/order/torder/export") {
      const gate = checkExportChaosGate("orders");
      if (gate) {
        recordAudit(method, pathname, queryStr, 200, "export_gate_blocked");
        sendJson(res, 200, gate);
        return;
      }
      const task = createExportTask("orders");
      recordAudit(method, pathname, queryStr, 200, `task=${task.taskId}`);
      sendJson(res, 200, { code: 0, data: { task_id: task.taskId } });
      return;
    }

    if (method === "GET" && pathname === "/order/torder/exportHistory") {
      const list = [...exportTasks.values()]
        .filter((t) => t.reportKind === "orders")
        .reverse()
        .map((t) => ({ task_id: t.taskId, status: 2, file_name: t.fileName, create_time: t.createdAtSec }));
      recordAudit(method, pathname, queryStr, 200);
      sendJson(res, 200, { code: 0, data: { task_list: list } });
      return;
    }

    if (method === "GET" && pathname === "/order/torder/queryDownloadStatus") {
      const ids = splitCommaIds(parsedUrl.searchParams.get("task_id_list"));
      const data = ids.map((id) => {
        const t = exportTasks.get(id);
        if (t) t.pollCount += 1;
        return { task_id: id, status: t ? 2 : 3 };
      });
      recordAudit(method, pathname, queryStr, 200);
      sendJson(res, 200, { code: 0, data });
      return;
    }

    if (
      method === "GET" &&
      (pathname === "/order/torder/exportHistory/downloadfile" || pathname === "/order/torder/downloadfile")
    ) {
      const taskId = (parsedUrl.searchParams.get("task_id") || "").trim();
      const fileNameParam = (parsedUrl.searchParams.get("file_name") || "").trim();
      const task = exportTasks.get(taskId);
      if (!task) {
        sendJson(res, 200, { code: 404, msg: "导出任务不存在" });
        return;
      }
      if (!fileNameParam) {
        const gate = chaosConfig.exportGate?.passwordZip
          ? { code: 0, data: { need_popup: true, popup_params: { send_text: "导出文件已加密，请到导出中心获取密码" } } }
          : { code: 0, data: { file_name: task.fileName, download_url: `/__export/download/${task.taskId}` } };
        recordAudit(method, pathname, queryStr, 200, "download_precheck");
        sendJson(res, 200, gate);
        return;
      }
      recordAudit(method, pathname, queryStr, 200, `download_bin:${task.fileName}`);
      res.writeHead(200, {
        "content-type": task.contentType,
        "content-disposition": `attachment; filename="${task.fileName}"`,
        "content-length": String(task.buffer.length),
      });
      res.end(task.buffer);
      return;
    }

    if (method === "GET" && pathname === "/shopuser/aftersale/export/config") {
      const gate = checkExportChaosGate("aftersales");
      recordAudit(method, pathname, queryStr, 200);
      sendJson(
        res,
        200,
        gate ?? {
          code: 0,
          data: {
            export_version: 2,
            default_selected_fields: ["after_sale_id", "shop_order_id", "sku_order_id", "after_sale_status", "reason"],
            remembered_fields: ["after_sale_id", "shop_order_id", "sku_order_id", "after_sale_status", "reason"],
          },
        },
      );
      return;
    }

    if (method === "POST" && pathname === "/shopuser/aftersale/export") {
      const gate = checkExportChaosGate("aftersales");
      if (gate) {
        sendJson(res, 200, gate);
        return;
      }
      const task = createExportTask("aftersales");
      recordAudit(method, pathname, queryStr, 200, `task=${task.taskId}`);
      sendJson(res, 200, { code: 0, data: { task_id: task.taskId } });
      return;
    }

    if (method === "GET" && pathname === "/shopuser/aftersale/export/history") {
      const list = [...exportTasks.values()]
        .filter((t) => t.reportKind === "aftersales")
        .reverse()
        .map((t) => ({
          task_id: t.taskId,
          status: 2,
          resource_url: `/__export/download/${t.taskId}`,
        }));
      recordAudit(method, pathname, queryStr, 200);
      sendJson(res, 200, { code: 0, data: { task_list: list } });
      return;
    }

    if ((method === "GET" || method === "POST") && pathname === "/shopuser/power/exportPackageList") {
      const gate = checkExportChaosGate("parcels");
      if (gate) {
        sendJson(res, 200, gate);
        return;
      }
      const task = createExportTask("parcels");
      recordAudit(method, pathname, queryStr, 200, `task=${task.taskId}`);
      sendJson(res, 200, { code: 0, data: { taskId: task.taskId, task_id: task.taskId } });
      return;
    }

    if (method === "GET" && pathname === "/shopuser/power/queryExceptionExportStatus") {
      const ids = splitCommaIds(parsedUrl.searchParams.get("task_id_list"));
      const data = ids.map((id) => ({
        task_id: id,
        taskId: id,
        status: exportTasks.has(id) ? "SUCCESS" : "FAILED",
      }));
      recordAudit(method, pathname, queryStr, 200);
      sendJson(res, 200, { code: 0, data });
      return;
    }

    if (method === "GET" && pathname === "/shopuser/power/downloadPackageException") {
      const taskId = (parsedUrl.searchParams.get("task_id") || "").trim();
      const task = exportTasks.get(taskId);
      if (!task) {
        sendJson(res, 404, { code: 404, msg: "包裹导出文件不存在" });
        return;
      }
      recordAudit(method, pathname, queryStr, 200, `download_bin:${task.fileName}`);
      res.writeHead(200, {
        "content-type": task.contentType,
        "content-disposition": `attachment; filename="${task.fileName}"`,
        "content-length": String(task.buffer.length),
      });
      res.end(task.buffer);
      return;
    }

    if ((method === "GET" || method === "POST") && pathname === "/api/sc/onlinedeliver/settlement/ExportSettlementList") {
      const gate = checkExportChaosGate("shipping_bills");
      if (gate) {
        sendJson(res, 200, gate);
        return;
      }
      const task = createExportTask("shipping_bills");
      recordAudit(method, pathname, queryStr, 200, `task=${task.taskId}`);
      sendJson(res, 200, { code: 0, data: { taskId: task.taskId, id: task.taskId } });
      return;
    }

    if (method === "GET" && pathname === "/api/sc/onlinedeliver/settlement/ListExportSettlementTask") {
      const list = [...exportTasks.values()]
        .filter((t) => t.reportKind === "shipping_bills")
        .reverse()
        .map((t) => ({
          taskId: t.taskId,
          id: t.taskId,
          status: 60,
          statusDesc: "成功",
          fileName: t.fileName,
          downloadUrl: `/__export/download/${t.taskId}`,
        }));
      recordAudit(method, pathname, queryStr, 200);
      sendJson(res, 200, { code: 0, data: { list } });
      return;
    }

    if (method === "GET" && pathname.startsWith("/__export/download/")) {
      const taskId = decodeURIComponent(pathname.slice("/__export/download/".length));
      const task = exportTasks.get(taskId);
      if (!task) {
        sendJson(res, 404, { code: 404, msg: "导出任务不存在" });
        return;
      }
      recordAudit(method, pathname, queryStr, 200, `download_bin:${task.fileName}`);
      res.writeHead(200, {
        "content-type": task.contentType,
        "content-disposition": `attachment; filename="${task.fileName}"`,
        "content-length": String(task.buffer.length),
      });
      res.end(task.buffer);
      return;
    }

    recordAudit(method, pathname, queryStr, 404, "not_found");
    sendJson(res, 404, { code: 404, msg: `Digital twin route not found: ${method} ${pathname}` });
  });

  server.on("upgrade", (req, socket) => {
    const u = new URL(req.url || "/", `http://${host}`);
    if (u.pathname === "/ws/frontier") {
      wsHub.handleUpgrade(req, socket);
      return;
    }
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const actualPort = addr.port;
  const origin = `http://${host}:${actualPort}`;

  return {
    port: actualPort,
    host,
    origin,
    reset,
    async close(): Promise<void> {
      wsHub.closeAll();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

// ============================================================================
// Direct CLI entry point (`node scripts/sim/doudianDigitalTwin.ts`)
// ============================================================================
const isMain =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  const port = parseIntParam(process.env.WXTZ_TWIN_PORT ?? null, 3895);
  const host = process.env.WXTZ_TWIN_HOST?.trim() || "127.0.0.1";
  const handle = await startDoudianDigitalTwin({ host, port });
  console.log(`[doudian-digital-twin] listening on ${handle.origin}`);
  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
