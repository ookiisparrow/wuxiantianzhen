const ORDER_COLUMNS = {
  externalOrderId: ["子订单编号", "子订单号", "主订单编号", "订单编号", "订单号"],
  parentExternalOrderId: ["主订单编号", "父订单编号"],
  skuCode: ["商家编码", "商品编码", "SKU编码", "款号"],
  qty: ["商品数量", "购买数量", "数量"],
  paid: ["商品实付金额", "子订单实付金额", "实付金额", "实付款", "支付金额", "订单应付金额"],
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

const PARCEL_CENTER_COLUMNS = {
  trackingNo: ["运单号", "快递单号", "物流单号"],
  externalOrderId: ["子订单编号", "子订单号", "订单编号", "订单号"],
  carrierCode: ["物流商", "快递公司", "物流公司"],
  // 只认「揽件时间」为真揽收，严禁映射「发货时间」或「包裹状态=已发货」
  pickedUpAt: ["揽件时间", "揽收时间"],
  signedAt: ["签收时间"],
  anomalyType: ["当前异常类型", "异常类型"],
};

const SHIPPING_BILL_COLUMNS = {
  trackingNo: ["运单号", "快递单号", "物流单号"],
  amountYuan: ["结算金额(元)", "结算金额（元）", "结算金额", "金额(元)", "金额（元）"],
  billId: ["账单编号", "流水号", "计费流水号", "账单ID"],
  feeType: ["费用项", "费用类型", "收费项目"],
  billTime: ["计费时间", "结算时间", "账单时间"],
};

const CARRIER_NAME_TO_CODE = {
  中通快递: "zhongtong", 中通: "zhongtong",
  极兔速递: "jtexpress", 极兔: "jtexpress",
  韵达快递: "yunda", 韵达: "yunda",
  申通快递: "shentong", 申通: "shentong",
  圆通速递: "yuantong", 圆通: "yuantong",
  京东物流: "jd", 京东快递: "jd", 京东: "jd",
  顺丰速运: "shunfeng", 顺丰: "shunfeng",
  邮政快递包裹: "ems", 中国邮政: "ems", EMS: "ems",
};

const YUAN_EXACT_RE = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/;
const YUAN_FLOAT_RE = /^[+-]?\d+\.\d+$/;
const AFTERSALE_INTERVENTION_RE = /(待平台处理|待平台介入|平台介入中|客服介入中|仲裁中)/;
const AFTERSALE_COUNTDOWN_PAREN_RE = /[（(][^（）()]{0,48}(?:自动关闭|超时|剩余|天后|小时后|分钟后|秒后)[^（）()]{0,48}[）)]/g;
const AFTERSALE_CLOSED_SUCCESS_RE = /(?:撤销|撤回|取消申请|关闭|拒绝|驳回)\s*(?:成功|完成)/;
const AFTERSALE_DONE_CELL_RE = /(?:退款成功|售后完成|已退款|退货退款成功|仅退款成功|退货成功|售后成功|退款完成|成功|完成)/;
const AFTERSALE_EXPLICIT_ACTIVE_CELL_RE =
  /(?:待商家|等待商家|待平台|待买家|等待买家|待退货|待收货|待修改|修改申请|退款中|退货中|处理中|售后中|换货中|补发中|退款申请中|退货申请中)/;
const AFTERSALE_CLOSED_CELL_RE = /关闭|撤销|撤回|取消|拒绝|驳回|审核不通过/;
const AFTERSALE_FALLBACK_ACTIVE_CELL_RE = /申请|退货/;
const AFTERSALE_CONFIRMED_REFUNDING_RE =
  /(?:待平台|平台介入|客服介入|仲裁|待买家退货|等待买家退货|待买家寄回|待商家收货|等待商家收货|待退货|待收货|退货中|已同意)/;
const AFTERSALE_PENDING_REVIEW_RE = /(?:待商家|等待商家|申请|待审核|待处理|待修改|待买家修改|等待买家修改|修改申请)/;
const RPH_RE = /<rPh\b[^>]*>[\s\S]*?<\/rPh>/g;
const XML_T_RE = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const MAX_XLSX_MB = 50;
const MAX_XLSX_INFLATE_BYTES = MAX_XLSX_MB * 1024 * 1024;
const MAX_XLSX_COL_INDEX = 1024;

function toUint8Array(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return new Uint8Array(bytes);
}

/** Decode file bytes: UTF-8 if valid (BOM stripped), otherwise GBK. */
export function decodeCsvBytes(bytes) {
  const u8 = toUint8Array(bytes);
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

  const pushRow = () => {
    for (let k = 0; k < row.length; k++) if (row[k].trim()) { rows.push(row); break; }
    row = [];
  };
  const scanToDelim = () => {
    const start = i;
    while (i < len) {
      const c = src.charCodeAt(i);
      if (c === 44 || c === 10 || c === 13) break;
      i++;
    }
    return i > start ? src.slice(start, i) : "";
  };

  while (i < len) {
    const ch = src.charCodeAt(i);
    const isExcelQuoted = ch === 61 && i + 1 < len && src.charCodeAt(i + 1) === 34;
    if (ch === 34 || isExcelQuoted) {
      const prefix = isExcelQuoted ? "=" : "";
      i += isExcelQuoted ? 2 : 1;
      let segStart = i;
      let parts = null;
      let closedQuote = false;
      while (i < len) {
        if (src.charCodeAt(i) === 34) {
          if (i + 1 < len && src.charCodeAt(i + 1) === 34) {
            (parts ??= prefix ? [prefix] : []).push(src.slice(segStart, i), '"');
            i += 2;
            segStart = i;
            continue;
          }
          closedQuote = true;
          break;
        }
        i++;
      }
      if (!closedQuote) {
        throw new Error("CSV 格式错误：存在未闭合的引号字段");
      }
      const value = parts === null ? prefix + src.slice(segStart, i) : (parts.push(src.slice(segStart, i)), parts.join(""));
      i++;
      const tail = scanToDelim();
      row.push(tail ? value + tail : value);
    } else {
      row.push(scanToDelim());
    }

    if (i >= len) { pushRow(); break; }
    const delim = src.charCodeAt(i);
    if (delim === 44) {
      if (++i === len) { row.push(""); pushRow(); }
    } else if (delim === 13 || delim === 10) {
      i += delim === 13 && i + 1 < len && src.charCodeAt(i + 1) === 10 ? 2 : 1;
      pushRow();
    }
  }
  return rows;
}

const clean = (v) => String(v ?? "").trim().replace(/^="?(.*?)"?$/s, "$1").replace(/\t/g, "").trim();

export function isBadOrderId(id) {
  const s = String(id ?? "").trim();
  if (!s) return true;
  if (/\de[+-]?\d+$/i.test(s) || /e\+/i.test(s)) return true;
  if (/^\d{14,15}0{4,}$/.test(s)) return true;
  return false;
}

function resolveColumns(header, spec, requiredKeys) {
  const idx = {};
  const missing = [];
  const normalized = header.map(clean);
  for (const [key, aliases] of Object.entries(spec)) {
    let found = -1;
    for (const alias of aliases) {
      const pos = normalized.indexOf(alias);
      if (pos >= 0) {
        found = pos;
        break;
      }
    }
    if (found >= 0) idx[key] = found;
    else if (!requiredKeys || requiredKeys.includes(key)) missing.push(`${key}（可用列名：${aliases.join("/")}）`);
  }
  return { idx, missing };
}

function parseYuanToFen(raw, allowSigned) {
  const s = clean(raw).replace(/[¥￥,，\s]/g, "");
  if (!s || (!allowSigned && (s[0] === "+" || s[0] === "-"))) return NaN;
  const exact = YUAN_EXACT_RE.exec(s);
  if (exact) {
    const fen = (exact[1] === "-" ? -1 : 1) * (Number(exact[2]) * 100 + Number((exact[3] ?? "").padEnd(2, "0")));
    return Number.isSafeInteger(fen) ? fen || 0 : NaN;
  }
  if (!YUAN_FLOAT_RE.test(s)) return NaN;
  const num = Number(s);
  if (!Number.isFinite(num) || (!allowSigned && num < 0)) return NaN;
  const scaled = num * 100;
  const rounded = Math.round(scaled);
  return Number.isSafeInteger(rounded) && Math.abs(scaled - rounded) < 1e-6 ? rounded || 0 : NaN;
}

export const yuanToFen = (raw) => parseYuanToFen(raw, false);
export const signedYuanToFen = (raw) => parseYuanToFen(raw, true);

/** Returns { rows, errors }. Rows are only returned when there are zero errors. */
export function mapDouyinOrderRows(table) {
  if (table.length < 2) return { rows: [], errors: ["订单表为空或只有表头"] };
  const req = ["externalOrderId", "skuCode", "qty", "paid", "province", "city", "maskedName", "maskedPhone"];
  const { idx, missing } = resolveColumns(table[0], ORDER_COLUMNS, req);
  if (missing.length) return { rows: [], errors: missing.map((m) => `订单表缺少列：${m}`) };

  const rows = [];
  const errors = [];
  for (let i = 1; i < table.length; i++) {
    const cells = table[i];
    const line = i + 1;
    const externalOrderId = clean(cells[idx.externalOrderId]);
    const parentExternalOrderId = idx.parentExternalOrderId !== undefined ? clean(cells[idx.parentExternalOrderId]) : "";
    const skuCode = clean(cells[idx.skuCode]);
    const qty = Number(clean(cells[idx.qty]));
    const paidFen = yuanToFen(cells[idx.paid]);
    if (isBadOrderId(externalOrderId)) errors.push(`订单表第 ${line} 行订单号为空、疑似科学计数法或被 Excel 截断：${cells[idx.externalOrderId] ?? ""}`);
    if (parentExternalOrderId && isBadOrderId(parentExternalOrderId)) {
      errors.push(`订单表第 ${line} 行主订单号疑似科学计数法或被 Excel 截断：${cells[idx.parentExternalOrderId] ?? ""}`);
    }
    if (!skuCode) errors.push(`订单表第 ${line} 行商家编码为空`);
    if (!Number.isSafeInteger(qty) || qty <= 0) errors.push(`订单表第 ${line} 行数量非法：${cells[idx.qty]}`);
    if (!Number.isSafeInteger(paidFen) || paidFen < 0) errors.push(`订单表第 ${line} 行金额非法：${cells[idx.paid]}`);
    const trackingNo = idx.trackingNo !== undefined ? clean(cells[idx.trackingNo]) : "";
    rows.push({
      externalOrderId,
      ...(parentExternalOrderId && parentExternalOrderId !== externalOrderId ? { parentExternalOrderId } : {}),
      skuCode,
      qty,
      paidFen,
      province: clean(cells[idx.province]),
      city: clean(cells[idx.city]),
      maskedName: clean(cells[idx.maskedName]),
      maskedPhone: clean(cells[idx.maskedPhone]),
      ...(trackingNo ? { trackingNo } : {}),
    });
  }
  return errors.length ? { rows: [], errors } : { rows, errors: [] };
}

function classifyRefundCsvStatus(rawStatus) {
  const src = String(rawStatus ?? "").replace(/\s+/g, " ").trim();
  if (!src) return { kind: "unknown" };
  const scan = src.replace(AFTERSALE_COUNTDOWN_PAREN_RE, " ").replace(/\s+/g, " ").trim();
  if (AFTERSALE_INTERVENTION_RE.test(scan)) {
    return { kind: "active", refundStatus: "refunding", stage: "confirmed" };
  }
  if (!AFTERSALE_CLOSED_SUCCESS_RE.test(scan) && AFTERSALE_DONE_CELL_RE.test(scan)) {
    return { kind: "active", refundStatus: "refunded", stage: "confirmed" };
  }
  if (AFTERSALE_EXPLICIT_ACTIVE_CELL_RE.test(scan)) {
    const stage = AFTERSALE_CONFIRMED_REFUNDING_RE.test(scan)
      ? "confirmed"
      : AFTERSALE_PENDING_REVIEW_RE.test(scan)
        ? "pending_review"
        : "confirmed";
    return { kind: "active", refundStatus: "refunding", stage };
  }
  if (AFTERSALE_CLOSED_CELL_RE.test(scan)) {
    return { kind: "closed" };
  }
  if (AFTERSALE_FALLBACK_ACTIVE_CELL_RE.test(scan)) {
    const stage = AFTERSALE_CONFIRMED_REFUNDING_RE.test(scan)
      ? "confirmed"
      : AFTERSALE_PENDING_REVIEW_RE.test(scan)
        ? "pending_review"
        : "confirmed";
    return { kind: "active", refundStatus: "refunding", stage };
  }
  return { kind: "unknown" };
}

export function mapDouyinRefundRows(table) {
  if (table.length < 2) return { rows: [], closedRefundExternalIds: [], errors: [], skippedClosedCount: 0 };
  const { idx, missing } = resolveColumns(table[0], REFUND_COLUMNS, ["externalOrderId", "refundStatus"]);
  if (missing.length) {
    return { rows: [], closedRefundExternalIds: [], errors: missing.map((m) => `售后表缺少列：${m}`), skippedClosedCount: 0 };
  }

  const rows = [];
  const errors = [];
  const closedSet = new Set();
  const activeOrderIds = new Set();
  let skippedClosedCount = 0;
  for (let i = 1; i < table.length; i++) {
    const cells = table[i];
    const line = i + 1;
    const externalOrderId = clean(cells[idx.externalOrderId]);
    if (isBadOrderId(externalOrderId)) {
      errors.push(`售后表第 ${line} 行订单号为空、疑似科学计数法或被 Excel 截断：${cells[idx.externalOrderId] ?? ""}`);
      continue;
    }
    const status = clean(cells[idx.refundStatus]);
    const classified = classifyRefundCsvStatus(status);
    if (classified.kind === "closed") {
      skippedClosedCount++;
      closedSet.add(externalOrderId);
      continue;
    }
    if (classified.kind !== "active") {
      errors.push(`售后表第 ${line} 行售后状态无法识别：${cells[idx.refundStatus] ?? ""}`);
      continue;
    }
    activeOrderIds.add(externalOrderId);
    rows.push({
      externalOrderId,
      refundStatus: classified.refundStatus,
      stage: classified.stage,
      ...(idx.reason !== undefined ? { reason: clean(cells[idx.reason]) } : {}),
    });
  }
  const closedRefundExternalIds = errors.length ? [] : [...closedSet].filter((id) => !activeOrderIds.has(id));
  return { rows: errors.length ? [] : rows, closedRefundExternalIds, errors, skippedClosedCount };
}

export function normalizeCarrierCode(raw) {
  const s = clean(raw);
  return s ? (CARRIER_NAME_TO_CODE[s] ?? s) : undefined;
}

/** Parses CST (UTC+8) datetime string or Excel serial date into UTC epoch ms (`undefined` if blank, `NaN` if malformed). */
export function parseCstDateTimeMs(raw) {
  const s = clean(raw);
  if (!s || s === "-" || s === "--") return undefined;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const serial = Number(s);
    return Number.isFinite(serial) && serial > 40000 && serial < 60000
      ? Math.round((serial - 25569) * 86400 * 1000) - 8 * 3600 * 1000
      : NaN;
  }
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(s);
  if (!m) return NaN;
  const [y, mo, d, hh, mm, ss] = [m[1], m[2], m[3], m[4] ?? 0, m[5] ?? 0, m[6] ?? 0].map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return NaN;
  const utcWall = Date.UTC(y, mo - 1, d, hh, mm, ss);
  const dt = new Date(utcWall);
  if (
    dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d ||
    dt.getUTCHours() !== hh || dt.getUTCMinutes() !== mm || dt.getUTCSeconds() !== ss
  ) return NaN;
  return utcWall - 8 * 3600 * 1000;
}

function unescapeXmlText(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (raw, ent) => {
    if (ent in XML_ENTITIES) return XML_ENTITIES[ent];
    if (ent[0] === "#") {
      const isHex = ent[1] === "x" || ent[1] === "X";
      const cp = parseInt(ent.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : raw;
    }
    return raw;
  });
}

function extractXmlRunsText(xml) {
  const cleaned = xml.replace(RPH_RE, "");
  let acc = "";
  let m;
  XML_T_RE.lastIndex = 0;
  while ((m = XML_T_RE.exec(cleaned)) !== null) acc += unescapeXmlText(m[1]);
  return acc;
}

function colLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) idx = idx * 26 + (letters.charCodeAt(i) - 64);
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
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_XLSX_INFLATE_BYTES) {
        writePromise.catch(() => {});
        await reader.cancel().catch(() => {});
        await writer.abort().catch(() => {});
        throw new Error(`解压后 .xlsx 内容超过 ${MAX_XLSX_MB}MB 限制`);
      }
      chunks.push(value);
    }
  } catch (err) {
    writePromise.catch(() => {});
    throw err;
  }
  await writePromise;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

async function readZipEntries(bytes) {
  const u8 = toUint8Array(bytes);
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const u16 = (o) => view.getUint16(o, true);
  const u32 = (o) => view.getUint32(o, true);

  let eocdOffset = -1;
  for (let i = u8.byteLength - 22, min = Math.max(0, u8.byteLength - 65557); i >= min; i--) {
    if (u32(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  if (eocdOffset < 0) throw new Error("无效的 .xlsx 文件（未找到 ZIP 中央目录结束标记）");

  const cdSize = u32(eocdOffset + 12);
  const cdOffset = u32(eocdOffset + 16);
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error("暂不支持 ZIP64 格式 .xlsx 文件");
  if (cdOffset + cdSize > u8.byteLength) throw new Error("无效的 .xlsx 文件（ZIP 中央目录越界）");

  const decoder = new TextDecoder("utf-8");
  const files = new Map();
  let totalInflatedBytes = 0;
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (pos + 46 <= cdEnd && pos + 46 <= u8.byteLength && u32(pos) === 0x02014b50) {
    const method = u16(pos + 10);
    const compSize = u32(pos + 20);
    const uncompSize = u32(pos + 24);
    const nameLen = u16(pos + 28);
    const localOff = u32(pos + 42);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff) {
      throw new Error("暂不支持 ZIP64 格式 .xlsx 文件");
    }
    if (pos + 46 + nameLen > u8.byteLength) throw new Error("无效的 .xlsx 文件（ZIP 文件名越界）");
    const name = decoder.decode(u8.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + u16(pos + 30) + u16(pos + 32);
    if (!name.startsWith("xl/")) continue;
    if (method !== 0 && method !== 8) throw new Error(`不支持的 .xlsx ZIP 压缩方式：${method}`);
    if (localOff + 30 > u8.byteLength || u32(localOff) !== 0x04034b50) {
      throw new Error("无效的 .xlsx 文件（本地文件头损坏或越界）");
    }
    const dataStart = localOff + 30 + u16(localOff + 26) + u16(localOff + 28);
    if (dataStart < localOff + 30 || dataStart + compSize > u8.byteLength) {
      throw new Error("无效的 .xlsx 文件（ZIP 数据区越界）");
    }
    const rawSlice = u8.subarray(dataStart, dataStart + compSize);
    if (method === 0) {
      totalInflatedBytes += compSize;
      if (totalInflatedBytes > MAX_XLSX_INFLATE_BYTES) throw new Error(`未压缩 .xlsx 内容累计超过 ${MAX_XLSX_MB}MB 限制`);
      files.set(name, rawSlice);
    } else {
      const entryBytes = await inflateRawBytes(rawSlice);
      totalInflatedBytes += entryBytes.byteLength;
      if (totalInflatedBytes > MAX_XLSX_INFLATE_BYTES) throw new Error(`解压后 .xlsx 内容累计超过 ${MAX_XLSX_MB}MB 限制`);
      files.set(name, entryBytes);
    }
  }
  return files;
}

function parseSharedStringsXml(xml) {
  const strings = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml)) !== null) strings.push(extractXmlRunsText(m[1]));
  return strings;
}

function parseWorksheetXml(xml, sharedStrings) {
  const rows = [];
  const rowRe = /<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g;
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let rm;
  while ((rm = rowRe.exec(xml)) !== null) {
    if (!rm[1]) continue;
    const cells = [];
    let nextAutoCol = 0;
    let cm;
    cellRe.lastIndex = 0;
    while ((cm = cellRe.exec(rm[1])) !== null) {
      const attrs = cm[1] ?? "";
      const inner = cm[2] ?? "";
      const refM = /\br="([A-Z]+)\d+"/.exec(attrs);
      const colIdx = refM ? colLettersToIndex(refM[1]) : nextAutoCol;
      if (colIdx < 0 || colIdx > MAX_XLSX_COL_INDEX) {
        nextAutoCol = Math.min(colIdx + 1, MAX_XLSX_COL_INDEX + 1);
        continue;
      }
      nextAutoCol = colIdx + 1;
      const cellType = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? "";
      let val = "";
      if (inner) {
        if (cellType === "inlineStr") {
          val = extractXmlRunsText(inner);
        } else {
          const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
          if (cellType === "s") {
            const sIdx = vm ? Number(vm[1].trim()) : -1;
            val = sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx] : "";
          } else {
            val = vm ? unescapeXmlText(vm[1]) : "";
          }
        }
      }
      while (cells.length < colIdx) cells.push("");
      cells[colIdx] = val;
    }
    if (cells.some((c) => String(c ?? "").trim())) rows.push(cells);
  }
  return rows;
}

/** Zero-dependency browser & Node `.xlsx` parser (OOXML ZIP + sharedStrings + first worksheet). */
export async function parseXlsxBytes(bytes) {
  const files = await readZipEntries(bytes);
  const decoder = new TextDecoder("utf-8");
  const ssBytes = files.get("xl/sharedStrings.xml");
  const sharedStrings = ssBytes ? parseSharedStringsXml(decoder.decode(ssBytes)) : [];
  const sheetNum = (k) => Number(/sheet(\d+)\.xml$/i.exec(k)?.[1] ?? 0);
  const sheetKey = files.has("xl/worksheets/sheet1.xml")
    ? "xl/worksheets/sheet1.xml"
    : [...files.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)).sort((a, b) => sheetNum(a) - sheetNum(b))[0];
  if (!sheetKey) throw new Error("未在 .xlsx 中找到工作表 xl/worksheets/sheet1.xml");
  return parseWorksheetXml(decoder.decode(files.get(sheetKey)), sharedStrings);
}

/** Auto-detects `.xlsx` (ZIP magic `PK\x03\x04`) vs CSV (UTF-8 / GBK) bytes. */
export async function parseSpreadsheetBytes(bytes) {
  const u8 = toUint8Array(bytes);
  return u8.byteLength >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04
    ? parseXlsxBytes(u8)
    : parseCsvText(decodeCsvBytes(u8));
}

/** Maps Doudian `包裹中心导出` rows, deduplicating multi-anomaly rows and strictly using `揽件时间` for pickup. */
export function mapDouyinParcelCenterRows(table) {
  if (table.length < 2) return { rows: [], mergedDuplicatesCount: 0, errors: ["包裹中心导出表为空或只有表头"] };
  const { idx, missing } = resolveColumns(table[0], PARCEL_CENTER_COLUMNS, ["externalOrderId", "trackingNo"]);
  if (missing.length) return { rows: [], mergedDuplicatesCount: 0, errors: missing.map((m) => `包裹中心表缺少必需列：${m}`) };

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
    if (Number.isNaN(pickedUpAtMs)) { errors.push(`包裹中心表第 ${line} 行揽件时间格式非法：${cells[idx.pickedUpAt]}`); continue; }
    if (Number.isNaN(signedAtMs)) { errors.push(`包裹中心表第 ${line} 行签收时间格式非法：${cells[idx.signedAt]}`); continue; }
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
      if (pickedUpAtMs !== undefined) existing.pickedUpAtMs = existing.pickedUpAtMs !== undefined ? Math.min(existing.pickedUpAtMs, pickedUpAtMs) : pickedUpAtMs;
      if (signedAtMs !== undefined) existing.signedAtMs = existing.signedAtMs !== undefined ? Math.max(existing.signedAtMs, signedAtMs) : signedAtMs;
      if (anomaly && !(existing.anomalyTypes ??= []).includes(anomaly)) existing.anomalyTypes.push(anomaly);
    }
  }
  return errors.length ? { rows: [], mergedDuplicatesCount: 0, errors } : { rows: [...byKey.values()], mergedDuplicatesCount, errors: [] };
}

/** Maps Doudian `在线寄件 → 查看账单` rows per-line with deterministic `billKey` for idempotent cross-day reconciliation. */
export function mapDouyinShippingBillRows(table) {
  if (table.length < 2) return { bills: [], errors: ["在线寄件账单表为空或只有表头"] };
  const { idx, missing } = resolveColumns(table[0], SHIPPING_BILL_COLUMNS, ["trackingNo", "amountYuan"]);
  if (missing.length) return { bills: [], errors: missing.map((m) => `账单表缺少必需列：${m}`) };

  const errors = [];
  const bills = [];
  const occByTrackSig = new Map();
  for (let i = 1; i < table.length; i++) {
    const cells = table[i];
    const line = i + 1;
    const trackingNo = clean(cells[idx.trackingNo]);
    if (!trackingNo) { errors.push(`账单表第 ${line} 行运单号为空`); continue; }
    const fen = signedYuanToFen(cells[idx.amountYuan]);
    if (Number.isNaN(fen)) { errors.push(`账单表第 ${line} 行结算金额非法：${cells[idx.amountYuan]}`); continue; }
    const billId = idx.billId !== undefined ? clean(cells[idx.billId]) : "";
    const feeType = idx.feeType !== undefined ? clean(cells[idx.feeType]) : "";
    const billTime = idx.billTime !== undefined ? clean(cells[idx.billTime]) : "";
    let billKey;
    if (billId) {
      billKey = `csv:id:${billId}`;
    } else {
      const sig = `${trackingNo}|${feeType}|${billTime}|${fen}`;
      const occ = (occByTrackSig.get(sig) ?? 0) + 1;
      occByTrackSig.set(sig, occ);
      billKey = `csv:${sig}#${occ}`;
    }
    bills.push({ trackingNo, totalCostFen: fen, billKey, lineCount: 1 });
  }

  return errors.length ? { bills: [], errors } : { bills, errors: [] };
}
