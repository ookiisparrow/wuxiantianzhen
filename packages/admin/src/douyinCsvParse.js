/**
 * Parse Douyin (抖店) order / after-sale CSV exports in the browser into the row shapes
 * `admin.previewDouyinCsv` expects. Handles UTF-8 (with or without BOM) and GBK files,
 * quoted fields, Excel-style ="..." order numbers, and yuan-to-fen conversion.
 *
 * Column names come from the alias lists below. Confirm them against a real export and
 * add aliases here; unmatched required columns are reported instead of guessed.
 */

const ORDER_COLUMNS = {
  externalOrderId: ["子订单编号", "子订单号", "主订单编号", "订单编号", "订单号"],
  skuCode: ["商家编码", "商品编码", "SKU编码", "款号"],
  qty: ["商品数量", "购买数量", "数量"],
  paid: ["订单应付金额", "商品实付金额", "实付金额", "实付款", "支付金额"],
  province: ["省", "收件人省", "收货省份", "省份"],
  city: ["市", "收件人市", "收货城市", "城市"],
  maskedName: ["收件人", "收件人姓名", "收货人"],
  maskedPhone: ["收件人手机号", "收件人电话", "联系电话", "手机号"],
  trackingNo: ["快递单号", "运单号", "物流单号"],
};

const REFUND_COLUMNS = {
  externalOrderId: ["子订单编号", "子订单号", "订单编号", "订单号"],
  refundStatus: ["售后状态", "退款状态"],
  reason: ["售后原因", "退款原因", "申请原因"],
};

/** Decode file bytes: UTF-8 if valid (BOM stripped), otherwise GBK. */
export function decodeCsvBytes(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(u8).replace(/^\uFEFF/, "");
  } catch {
    return new TextDecoder("gbk").decode(u8);
  }
}

/** RFC 4180-ish CSV parser: quoted fields, escaped quotes, CRLF, trailing blank lines. */
export function parseCsvText(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

function clean(v) {
  // Excel exports often wrap long numbers as ="123..." or append a tab to stop scientific notation.
  return String(v ?? "")
    .trim()
    .replace(/^="?(.*?)"?$/, "$1")
    .replace(/\t/g, "")
    .trim();
}

function resolveColumns(header, spec) {
  const idx = {};
  const missing = [];
  const normalized = header.map((h) => clean(h));
  for (const [key, aliases] of Object.entries(spec)) {
    const found = normalized.findIndex((h) => aliases.includes(h));
    if (found >= 0) idx[key] = found;
    else missing.push(`${key}（可用列名：${aliases.join("/")}）`);
  }
  return { idx, missing };
}

export function yuanToFen(raw) {
  const s = clean(raw).replace(/[¥,，\s]/g, "");
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return NaN;
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}

/** Returns { rows, errors }. `errors` lists missing columns or unparsable cells; rows are only returned when there are none. */
export function mapDouyinOrderRows(table) {
  if (table.length < 2) return { rows: [], errors: ["订单表为空或只有表头"] };
  const { idx, missing } = resolveColumns(table[0], ORDER_COLUMNS);
  const required = missing.filter((m) => !m.startsWith("trackingNo"));
  if (required.length) return { rows: [], errors: required.map((m) => `订单表缺少列：${m}`) };
  const rows = [];
  const errors = [];
  table.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const qty = Number(clean(cells[idx.qty]));
    const paidFen = yuanToFen(cells[idx.paid]);
    if (!Number.isInteger(qty) || qty <= 0) errors.push(`订单表第 ${line} 行数量非法：${cells[idx.qty]}`);
    if (!Number.isInteger(paidFen)) errors.push(`订单表第 ${line} 行金额非法：${cells[idx.paid]}`);
    const row = {
      externalOrderId: clean(cells[idx.externalOrderId]),
      skuCode: clean(cells[idx.skuCode]),
      qty,
      paidFen,
      province: clean(cells[idx.province]),
      city: clean(cells[idx.city]),
      maskedName: clean(cells[idx.maskedName]),
      maskedPhone: clean(cells[idx.maskedPhone]),
    };
    if (idx.trackingNo !== undefined && clean(cells[idx.trackingNo])) row.trackingNo = clean(cells[idx.trackingNo]);
    rows.push(row);
  });
  return errors.length ? { rows: [], errors } : { rows, errors: [] };
}

export function mapDouyinRefundRows(table) {
  if (table.length < 2) return { rows: [], errors: [] };
  const { idx, missing } = resolveColumns(table[0], REFUND_COLUMNS);
  const required = missing.filter((m) => !m.startsWith("reason"));
  if (required.length) return { rows: [], errors: required.map((m) => `售后表缺少列：${m}`) };
  const rows = table.slice(1).map((cells) => {
    const status = clean(cells[idx.refundStatus]);
    return {
      externalOrderId: clean(cells[idx.externalOrderId]),
      refundStatus: /成功|完成|已退款/.test(status) ? "refunded" : "refunding",
      ...(idx.reason !== undefined ? { reason: clean(cells[idx.reason]) } : {}),
    };
  });
  return { rows, errors: [] };
}
