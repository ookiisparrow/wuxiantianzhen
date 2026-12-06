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

const SCIENTIFIC_NOTATION_RE = /^\d+(\.\d+)?e\+\d+$/i;

/** Decode file bytes: UTF-8 if valid (BOM stripped), otherwise GBK. */
export function decodeCsvBytes(bytes) {
  const u8 =
    bytes instanceof Uint8Array
      ? bytes
      : ArrayBuffer.isView(bytes)
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : new Uint8Array(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(u8).replace(/^\uFEFF/, "");
  } catch {
    return new TextDecoder("gbk").decode(u8);
  }
}

/** Fast slice-based RFC 4180 CSV parser: quoted fields, escaped quotes, Excel ="...", CRLF, trailing blank lines. */
export function parseCsvText(text) {
  const src = String(text ?? "");
  const len = src.length;
  const rows = [];
  let row = [];
  let i = 0;

  const pushRowIfNonEmpty = () => {
    for (let k = 0; k < row.length; k++) {
      if (row[k].trim() !== "") {
        rows.push(row);
        break;
      }
    }
    row = [];
  };

  while (i < len) {
    const ch = src.charCodeAt(i);
    // Enter quote mode only at field start (`"..."`) or Excel formula prefix (`="..."`),
    // so literal mid-field quotes in unquoted text (e.g. `12"公仔`) never corrupt subsequent rows.
    const isExcelQuoted = ch === 61 /* = */ && i + 1 < len && src.charCodeAt(i + 1) === 34 /* " */;
    if (ch === 34 /* " */ || isExcelQuoted) {
      const prefix = isExcelQuoted ? "=" : "";
      i += isExcelQuoted ? 2 : 1;
      let segStart = i;
      let parts = null;
      while (i < len) {
        if (src.charCodeAt(i) === 34 /* " */) {
          if (i + 1 < len && src.charCodeAt(i + 1) === 34 /* " */) {
            if (parts === null) parts = prefix ? [prefix] : [];
            parts.push(src.slice(segStart, i), '"');
            i += 2;
            segStart = i;
            continue;
          }
          break;
        }
        i++;
      }
      let value;
      if (parts === null) {
        value = prefix ? prefix + src.slice(segStart, i) : src.slice(segStart, i);
      } else {
        parts.push(src.slice(segStart, i));
        value = parts.join("");
      }
      if (i < len && src.charCodeAt(i) === 34) i++;
      const tailStart = i;
      while (i < len) {
        const tc = src.charCodeAt(i);
        if (tc === 44 /* , */ || tc === 10 /* \n */ || tc === 13 /* \r */) break;
        i++;
      }
      if (i > tailStart) value += src.slice(tailStart, i);
      row.push(value);
    } else {
      const fieldStart = i;
      while (i < len) {
        const c = src.charCodeAt(i);
        if (c === 44 /* , */ || c === 10 /* \n */ || c === 13 /* \r */) break;
        i++;
      }
      row.push(src.slice(fieldStart, i));
    }

    if (i >= len) {
      pushRowIfNonEmpty();
      break;
    }
    const delim = src.charCodeAt(i);
    if (delim === 44 /* , */) {
      i++;
      if (i === len) {
        row.push("");
        pushRowIfNonEmpty();
      }
    } else if (delim === 13 /* \r */ || delim === 10 /* \n */) {
      if (delim === 13 && i + 1 < len && src.charCodeAt(i + 1) === 10) i += 2;
      else i++;
      pushRowIfNonEmpty();
    }
  }

  return rows;
}

function clean(v) {
  // Excel exports often wrap long numbers as ="123..." or append a tab to stop scientific notation.
  return String(v ?? "")
    .trim()
    .replace(/^="?(.*?)"?$/s, "$1")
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
  const s = clean(raw).replace(/[¥￥,，\s]/g, "");
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return NaN;
  const fen = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(fen) ? fen : NaN;
}

function isBadOrderId(id) {
  return !id || SCIENTIFIC_NOTATION_RE.test(id) || /e\+/i.test(id);
}

/** Returns { rows, errors }. `errors` lists missing columns or unparsable cells; rows are only returned when there are none. */
export function mapDouyinOrderRows(table) {
  if (table.length < 2) return { rows: [], errors: ["订单表为空或只有表头"] };
  const { idx, missing } = resolveColumns(table[0], ORDER_COLUMNS);
  const required = missing.filter((m) => !m.startsWith("trackingNo"));
  if (required.length) return { rows: [], errors: required.map((m) => `订单表缺少列：${m}`) };
  const rows = [];
  const errors = [];
  for (let i = 1; i < table.length; i++) {
    const cells = table[i];
    const line = i + 1;
    const externalOrderId = clean(cells[idx.externalOrderId]);
    const skuCode = clean(cells[idx.skuCode]);
    const qty = Number(clean(cells[idx.qty]));
    const paidFen = yuanToFen(cells[idx.paid]);
    if (isBadOrderId(externalOrderId)) {
      errors.push(`订单表第 ${line} 行订单号为空或疑似科学计数法：${cells[idx.externalOrderId] ?? ""}`);
    }
    if (!skuCode) errors.push(`订单表第 ${line} 行商家编码为空`);
    if (!Number.isSafeInteger(qty) || qty <= 0) errors.push(`订单表第 ${line} 行数量非法：${cells[idx.qty]}`);
    if (!Number.isSafeInteger(paidFen) || paidFen < 0) errors.push(`订单表第 ${line} 行金额非法：${cells[idx.paid]}`);
    const row = {
      externalOrderId,
      skuCode,
      qty,
      paidFen,
      province: clean(cells[idx.province]),
      city: clean(cells[idx.city]),
      maskedName: clean(cells[idx.maskedName]),
      maskedPhone: clean(cells[idx.maskedPhone]),
    };
    if (idx.trackingNo !== undefined) {
      const trackingNo = clean(cells[idx.trackingNo]);
      if (trackingNo) row.trackingNo = trackingNo;
    }
    rows.push(row);
  }
  return errors.length ? { rows: [], errors } : { rows, errors: [] };
}

export function mapDouyinRefundRows(table) {
  if (table.length < 2) return { rows: [], errors: [] };
  const { idx, missing } = resolveColumns(table[0], REFUND_COLUMNS);
  const required = missing.filter((m) => !m.startsWith("reason"));
  if (required.length) return { rows: [], errors: required.map((m) => `售后表缺少列：${m}`) };
  const rows = [];
  const errors = [];
  for (let i = 1; i < table.length; i++) {
    const cells = table[i];
    const line = i + 1;
    const externalOrderId = clean(cells[idx.externalOrderId]);
    if (isBadOrderId(externalOrderId)) {
      errors.push(`售后表第 ${line} 行订单号为空或疑似科学计数法：${cells[idx.externalOrderId] ?? ""}`);
      continue;
    }
    const status = clean(cells[idx.refundStatus]);
    rows.push({
      externalOrderId,
      refundStatus: /成功|完成|已退款/.test(status) ? "refunded" : "refunding",
      ...(idx.reason !== undefined ? { reason: clean(cells[idx.reason]) } : {}),
    });
  }
  return errors.length ? { rows: [], errors } : { rows, errors: [] };
}

// ---------------- Zero-dep XLSX (OOXML) + 包裹中心 / 在线寄件账单 解析器 ----------------

const PARCEL_CENTER_COLUMNS = {
  trackingNo: ["运单号", "快递单号", "物流单号"],
  externalOrderId: ["订单编号", "子订单编号", "子订单号", "订单号"],
  carrierCode: ["物流商", "快递公司", "物流公司"],
  packageStatus: ["包裹状态", "物流状态"],
  // 2026-12-06 实测铁律：只认「揽件时间」为真揽收，严禁映射「发货时间」或「包裹状态=已发货」
  pickedUpAt: ["揽件时间", "揽收时间"],
  signedAt: ["签收时间"],
  anomalyType: ["当前异常类型", "异常类型"],
};

const SHIPPING_BILL_COLUMNS = {
  trackingNo: ["运单号", "快递单号", "物流单号"],
  feeItem: ["费用项", "费项"],
  amountYuan: ["结算金额(元)", "结算金额（元）", "结算金额", "金额(元)", "金额（元）"],
};

const CARRIER_NAME_TO_CODE = {
  中通快递: "zhongtong",
  中通: "zhongtong",
  极兔速递: "jtexpress",
  极兔: "jtexpress",
  韵达快递: "yunda",
  韵达: "yunda",
  申通快递: "shentong",
  申通: "shentong",
  圆通速递: "yuantong",
  圆通: "yuantong",
  京东物流: "jd",
  京东快递: "jd",
  京东: "jd",
  顺丰速运: "shunfeng",
  顺丰: "shunfeng",
  邮政快递包裹: "ems",
  中国邮政: "ems",
  EMS: "ems",
};

export function normalizeCarrierCode(raw) {
  const s = clean(raw);
  if (!s) return undefined;
  return CARRIER_NAME_TO_CODE[s] ?? s;
}

/**
 * Parses a China Standard Time (UTC+8) datetime string such as `2026-11-24 12:46:16` or
 * `2026/11/24 12:46:16` into exact UTC epoch milliseconds. Returns `undefined` for blank cells
 * and `NaN` for malformed non-empty strings.
 */
export function parseCstDateTimeMs(raw) {
  const s = clean(raw);
  if (!s || s === "-" || s === "--") return undefined;
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(s);
  if (!m) return NaN;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4] ?? 0);
  const mm = Number(m[5] ?? 0);
  const ss = Number(m[6] ?? 0);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return NaN;
  return Date.UTC(y, mo - 1, d, hh, mm, ss) - 8 * 3600 * 1000;
}

export function signedYuanToFen(raw) {
  const s = clean(raw).replace(/[¥￥,，\s]/g, "");
  const m = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return NaN;
  const sign = m[1] === "-" ? -1 : 1;
  const fen = sign * (Number(m[2]) * 100 + Number((m[3] ?? "").padEnd(2, "0")));
  return Number.isSafeInteger(fen) ? fen : NaN;
}

function unescapeXmlText(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ent) => {
    if (ent === "amp") return "&";
    if (ent === "lt") return "<";
    if (ent === "gt") return ">";
    if (ent === "quot") return '"';
    if (ent === "apos") return "'";
    if (ent.startsWith("#x") || ent.startsWith("#X")) return String.fromCodePoint(parseInt(ent.slice(2), 16));
    if (ent.startsWith("#")) return String.fromCodePoint(parseInt(ent.slice(1), 10));
    return _;
  });
}

function colLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

async function inflateRawBytes(compressed) {
  if (typeof DecompressionStream !== "function") {
    throw new Error("当前运行环境不支持 DecompressionStream，无法解析 .xlsx 文件");
  }
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(compressed).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writePromise;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function readZipEntries(bytes) {
  const u8 =
    bytes instanceof Uint8Array
      ? bytes
      : ArrayBuffer.isView(bytes)
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : new Uint8Array(bytes);
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

  // Locate End of Central Directory (EOCD signature 0x06054b50)
  const minEocd = Math.max(0, u8.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = u8.byteLength - 22; i >= minEocd; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("无效的 .xlsx 文件（未找到 ZIP 中央目录结束标记）");
  }

  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder("utf-8");
  const files = new Map();

  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (pos + 46 <= cdEnd && pos + 46 <= u8.byteLength) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOff = view.getUint32(pos + 42, true);
    const name = decoder.decode(u8.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    if (!name.startsWith("xl/")) continue;
    if (localOff + 30 > u8.byteLength || view.getUint32(localOff, true) !== 0x04034b50) continue;
    const localNameLen = view.getUint16(localOff + 26, true);
    const localExtraLen = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + localNameLen + localExtraLen;
    const rawSlice = u8.subarray(dataStart, dataStart + compSize);
    if (method === 0) {
      files.set(name, rawSlice);
    } else if (method === 8) {
      files.set(name, await inflateRawBytes(rawSlice));
    }
  }
  return files;
}

function parseSharedStringsXml(xml) {
  const strings = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
  let m;
  while ((m = siRe.exec(xml)) !== null) {
    let acc = "";
    let tm;
    tRe.lastIndex = 0;
    while ((tm = tRe.exec(m[1])) !== null) {
      acc += unescapeXmlText(tm[1]);
    }
    strings.push(acc);
  }
  return strings;
}

function parseWorksheetXml(xml, sharedStrings) {
  const rows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
  const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
  let rm;
  while ((rm = rowRe.exec(xml)) !== null) {
    const cells = [];
    let nextAutoCol = 0;
    let cm;
    cellRe.lastIndex = 0;
    while ((cm = cellRe.exec(rm[1])) !== null) {
      const attrs = cm[1];
      const inner = cm[2];
      const refM = /\br="([A-Z]+)\d+"/.exec(attrs);
      const colIdx = refM ? colLettersToIndex(refM[1]) : nextAutoCol;
      nextAutoCol = colIdx + 1;
      const typeM = /\bt="([^"]+)"/.exec(attrs);
      const cellType = typeM ? typeM[1] : "";

      let val = "";
      if (cellType === "s") {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(inner);
        const sIdx = vm ? Number(vm[1].trim()) : -1;
        val = sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx] : "";
      } else if (cellType === "inlineStr") {
        let tm;
        tRe.lastIndex = 0;
        while ((tm = tRe.exec(inner)) !== null) val += unescapeXmlText(tm[1]);
      } else {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(inner);
        val = vm ? unescapeXmlText(vm[1]) : "";
      }
      while (cells.length < colIdx) cells.push("");
      cells[colIdx] = val;
    }
    if (cells.some((c) => String(c ?? "").trim() !== "")) {
      rows.push(cells);
    }
  }
  return rows;
}

/**
 * Zero-dependency browser & Node `.xlsx` parser (OOXML ZIP + sharedStrings + first worksheet).
 */
export async function parseXlsxBytes(bytes) {
  const files = await readZipEntries(bytes);
  const decoder = new TextDecoder("utf-8");
  const ssBytes = files.get("xl/sharedStrings.xml");
  const sharedStrings = ssBytes ? parseSharedStringsXml(decoder.decode(ssBytes)) : [];
  const sheetKey =
    files.has("xl/worksheets/sheet1.xml")
      ? "xl/worksheets/sheet1.xml"
      : [...files.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)).sort()[0];
  if (!sheetKey) {
    throw new Error("未在 .xlsx 中找到工作表 xl/worksheets/sheet1.xml");
  }
  return parseWorksheetXml(decoder.decode(files.get(sheetKey)), sharedStrings);
}

/**
 * Automatically detects `.xlsx` (ZIP magic header `PK\x03\x04`) vs CSV (UTF-8 / GBK) bytes.
 */
export async function parseSpreadsheetBytes(bytes) {
  const u8 =
    bytes instanceof Uint8Array
      ? bytes
      : ArrayBuffer.isView(bytes)
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : new Uint8Array(bytes);
  if (u8.byteLength >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04) {
    return parseXlsxBytes(u8);
  }
  return parseCsvText(decodeCsvBytes(u8));
}

/**
 * Maps Doudian `包裹中心导出-*.xlsx` (or CSV) rows into `admin.importDouyinLogistics` payload rows:
 *  - Deduplicates multi-anomaly rows by `(externalOrderId, trackingNo)` (merging `anomalyTypes`);
 *  - Strictly maps `揽件时间 -> pickedUpAtMs` and `签收时间 -> signedAtMs` (NEVER treating `包裹状态=已发货`
 *    or `发货时间` as courier pickup!).
 */
export function mapDouyinParcelCenterRows(table) {
  if (table.length < 2) return { rows: [], mergedDuplicatesCount: 0, errors: ["包裹中心导出表为空或只有表头"] };
  const { idx, missing } = resolveColumns(table[0], PARCEL_CENTER_COLUMNS);
  const requiredMissing = missing.filter((m) => m.startsWith("externalOrderId") || m.startsWith("trackingNo"));
  if (requiredMissing.length) {
    return {
      rows: [],
      mergedDuplicatesCount: 0,
      errors: requiredMissing.map((m) => `包裹中心表缺少必需列：${m}`),
    };
  }

  const errors = [];
  const byKey = new Map();
  let mergedDuplicatesCount = 0;

  for (let i = 1; i < table.length; i++) {
    const cells = table[i];
    const line = i + 1;
    const externalOrderId = clean(cells[idx.externalOrderId]);
    const trackingNo = clean(cells[idx.trackingNo]);
    if (isBadOrderId(externalOrderId)) {
      errors.push(`包裹中心表第 ${line} 行订单号为空或疑似科学计数法：${cells[idx.externalOrderId] ?? ""}`);
      continue;
    }
    const carrierCode = idx.carrierCode !== undefined ? normalizeCarrierCode(cells[idx.carrierCode]) : undefined;
    const pickedUpAtMs = idx.pickedUpAt !== undefined ? parseCstDateTimeMs(cells[idx.pickedUpAt]) : undefined;
    const signedAtMs = idx.signedAt !== undefined ? parseCstDateTimeMs(cells[idx.signedAt]) : undefined;
    if (Number.isNaN(pickedUpAtMs)) {
      errors.push(`包裹中心表第 ${line} 行揽件时间格式非法：${cells[idx.pickedUpAt]}`);
      continue;
    }
    if (Number.isNaN(signedAtMs)) {
      errors.push(`包裹中心表第 ${line} 行签收时间格式非法：${cells[idx.signedAt]}`);
      continue;
    }
    const anomaly = idx.anomalyType !== undefined ? clean(cells[idx.anomalyType]) : "";

    const key = `${externalOrderId}::${trackingNo}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        externalOrderId,
        ...(trackingNo ? { trackingNo } : {}),
        ...(carrierCode ? { carrierCode } : {}),
        ...(pickedUpAtMs !== undefined ? { pickedUpAtMs } : {}),
        ...(signedAtMs !== undefined ? { signedAtMs } : {}),
        ...(anomaly ? { anomalyTypes: [anomaly] } : {}),
      });
    } else {
      mergedDuplicatesCount++;
      if (!existing.carrierCode && carrierCode) existing.carrierCode = carrierCode;
      if (pickedUpAtMs !== undefined) {
        existing.pickedUpAtMs =
          existing.pickedUpAtMs !== undefined ? Math.min(existing.pickedUpAtMs, pickedUpAtMs) : pickedUpAtMs;
      }
      if (signedAtMs !== undefined) {
        existing.signedAtMs =
          existing.signedAtMs !== undefined ? Math.max(existing.signedAtMs, signedAtMs) : signedAtMs;
      }
      if (anomaly) {
        existing.anomalyTypes = existing.anomalyTypes ?? [];
        if (!existing.anomalyTypes.includes(anomaly)) existing.anomalyTypes.push(anomaly);
      }
    }
  }

  return errors.length
    ? { rows: [], mergedDuplicatesCount: 0, errors }
    : { rows: [...byKey.values()], mergedDuplicatesCount, errors: [] };
}

/**
 * Maps Doudian `在线寄件 → 查看账单` rows and aggregates pre-deducted (`配送费（预扣）`) + next-day weight diff
 * (`配送费`) into one summed `totalCostFen` per `trackingNo`.
 */
export function mapDouyinShippingBillRows(table) {
  if (table.length < 2) return { bills: [], errors: ["在线寄件账单表为空或只有表头"] };
  const { idx, missing } = resolveColumns(table[0], SHIPPING_BILL_COLUMNS);
  const requiredMissing = missing.filter((m) => m.startsWith("trackingNo") || m.startsWith("amountYuan"));
  if (requiredMissing.length) {
    return { bills: [], errors: requiredMissing.map((m) => `账单表缺少必需列：${m}`) };
  }

  const errors = [];
  const byTrack = new Map();
  for (let i = 1; i < table.length; i++) {
    const cells = table[i];
    const line = i + 1;
    const trackingNo = clean(cells[idx.trackingNo]);
    if (!trackingNo) {
      errors.push(`账单表第 ${line} 行运单号为空`);
      continue;
    }
    const fen = signedYuanToFen(cells[idx.amountYuan]);
    if (Number.isNaN(fen)) {
      errors.push(`账单表第 ${line} 行结算金额非法：${cells[idx.amountYuan]}`);
      continue;
    }
    const prev = byTrack.get(trackingNo);
    if (!prev) {
      byTrack.set(trackingNo, { trackingNo, totalCostFen: fen, lineCount: 1 });
    } else {
      prev.totalCostFen += fen;
      prev.lineCount += 1;
    }
  }

  const bills = [...byTrack.values()];
  for (const b of bills) {
    if (b.totalCostFen < 0) {
      errors.push(`运单 ${b.trackingNo} 聚合后总运费为负（${b.totalCostFen} 分），请核对退款冲正行`);
    }
  }
  return errors.length ? { bills: [], errors } : { bills, errors: [] };
}
