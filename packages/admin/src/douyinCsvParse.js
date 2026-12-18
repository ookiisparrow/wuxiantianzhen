import {
  AFTERSALE_CLOSED_SUCCESS_RE,
  classifyDoudianAftersaleStage,
  classifyDoudianOrderStatus,
  extractDoudianOrderTags,
  isCorruptedExcelOrderId,
  normalizeCarrierCodeForCsv,
  normalizeCstBillTimeText,
} from "./sharedDoudianRules.js";

const cols = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.split("|")]));
const ORDER_COLS = cols({
  externalOrderId: "子订单编号|子订单号|主订单编号|订单编号|订单号", parentExternalOrderId: "主订单编号|父订单编号",
  skuCode: "商家编码|商品编码|SKU编码|款号", qty: "商品数量|购买数量|数量",
  paid: "商品实付金额|子订单实付金额|实付金额|实付款|支付金额|订单应付金额",
  province: "省|收件人省|收货省份|省份", city: "市|收件人市|收货城市|城市",
  maskedName: "收件人|收件人姓名|收货人", maskedPhone: "收件人手机号|收件人电话|联系电话|手机号",
  trackingNo: "快递单号|运单号|物流单号", promisedShipDeadlineAt: "承诺发货时间|最晚发货时间|应发货时间",
  buyerNote: "买家留言|买家备注", doudianRiskTags: "订单标签|风险标签|标签",
  orderType: "订单类型|商品类型|预售类型|发货模式|销售模式|履约类型",
  orderStatus: "订单状态", aftersaleStatus: "售后状态", addressModified: "是否修改过地址",
});
const REFUND_COLS = cols({
  externalOrderId: "子订单编号|子订单号|订单编号|订单号|商品单号",
  parentExternalOrderId: "主订单编号|父订单编号|主订单号",
  refundStatus: "售后状态|退款状态",
  returnTrackingNo: "退货物流单号|退货快递单号|退回物流单号|退货运单号",
  reason: "售后原因|退款原因|申请原因",
});
const PARCEL_COLS = cols({
  trackingNo: "运单号|快递单号|物流单号", externalOrderId: "子订单编号|子订单号|订单编号|订单号",
  parentExternalOrderId: "主订单编号|父订单编号",
  carrierCode: "物流商|快递公司|物流公司", pickedUpAt: "揽件时间|揽收时间", signedAt: "签收时间", anomalyType: "当前异常类型|异常类型",
});
const BILL_COLS = cols({
  trackingNo: "运单号|快递单号|物流单号", amountYuan: "结算金额(元)|结算金额（元）|结算金额|金额(元)|金额（元）",
  billId: "账单编号|流水号|计费流水号|账单ID", feeType: "费用项|费用类型|收费项目", billTime: "计费时间|结算时间|账单时间",
});
const RE = {
  yuanExact: /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/, yuanFloat: /^[+-]?\d+\.\d+$/,
  closedOk: AFTERSALE_CLOSED_SUCCESS_RE,
  summaryLabel: /^(?:合计|总计|小计|汇总)[:：]?$/,
  orderAftersaleRefunded: /退款成功|已退款|退货退款成功|仅退款成功/,
  addrModYes: /^(?:是|已修改|true|1)$/i,
  rph: /<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, xmlT: /<t\b[^>]*>([\s\S]*?)<\/t>/g,
};
const extractOrderRiskTags = (text) => extractDoudianOrderTags(text);
const isSummaryRow = (cells) => {
  const first = (Array.isArray(cells) ? cells : []).map(clean).find(Boolean);
  return Boolean(first && RE.summaryLabel.test(first));
};
const XML_ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const MAX_XLSX_MB = 50, MAX_XLSX_BYTES = MAX_XLSX_MB * 1024 * 1024, MAX_XLSX_COL = 1024;
const toU8 = (b) => (b instanceof Uint8Array ? b : ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b));
const clean = (v) => String(v ?? "").trim().replace(/^="?(.*?)"?$/s, "$1").replace(/\t/g, "").trim();
const optCell = (cells, col) => (col !== undefined ? clean(cells[col]) : "");

export function decodeCsvBytes(bytes) {
  const u8 = toU8(bytes);
  if (u8.byteLength >= 2) {
    if (u8[0] === 0xff && u8[1] === 0xfe) return new TextDecoder("utf-16le").decode(u8).replace(/^\uFEFF/, "");
    if (u8[0] === 0xfe && u8[1] === 0xff) return new TextDecoder("utf-16be").decode(u8).replace(/^\uFEFF/, "");
  }
  for (const enc of ["utf-8", "gb18030"]) {
    try { return new TextDecoder(enc, { fatal: true }).decode(u8).replace(/^\uFEFF/, ""); } catch {}
  }
  try { return new TextDecoder("gb18030").decode(u8).replace(/^\uFEFF/, ""); }
  catch { return new TextDecoder("gbk").decode(u8).replace(/^\uFEFF/, ""); }
}

export function parseCsvText(text) {
  const src = String(text ?? ""), len = src.length, rows = [];
  let row = [], i = 0;
  const pushRow = () => { if (row.some((c) => c.trim())) rows.push(row); row = []; };
  const scanDelim = () => {
    const start = i;
    while (i < len && ![44, 10, 13].includes(src.charCodeAt(i))) i++;
    return i > start ? src.slice(start, i) : "";
  };
  while (i < len) {
    const ch = src.charCodeAt(i), excelQ = ch === 61 && i + 1 < len && src.charCodeAt(i + 1) === 34;
    if (ch === 34 || excelQ) {
      const prefix = excelQ ? "=" : "";
      i += excelQ ? 2 : 1;
      let seg = i, parts = /** @type {string[] | null} */ (null), closed = false;
      while (i < len) {
        if (src.charCodeAt(i) === 34) {
          if (i + 1 < len && src.charCodeAt(i + 1) === 34) {
            (parts ??= prefix ? [prefix] : []).push(src.slice(seg, i), '"'); i += 2; seg = i; continue;
          }
          closed = true; break;
        }
        i++;
      }
      if (!closed) throw new Error("CSV 格式错误：存在未闭合的引号字段");
      const val = parts === null ? prefix + src.slice(seg, i) : (parts.push(src.slice(seg, i)), parts.join(""));
      i++;
      row.push(val + scanDelim());
    } else row.push(scanDelim());
    if (i >= len) { pushRow(); break; }
    const d = src.charCodeAt(i);
    if (d === 44) { if (++i === len) { row.push(""); pushRow(); } }
    else if (d === 13 || d === 10) { i += d === 13 && i + 1 < len && src.charCodeAt(i + 1) === 10 ? 2 : 1; pushRow(); }
  }
  return rows;
}

export function isBadOrderId(id) {
  return isCorruptedExcelOrderId(id);
}

function resolveCols(header, spec, req, prefix) {
  const idx = {}, missing = [], norm = header.map(clean);
  for (const [k, aliases] of Object.entries(spec)) {
    const pos = aliases.map((a) => norm.indexOf(a)).find((p) => p >= 0) ?? -1;
    if (pos >= 0) idx[k] = pos;
    else if (!req || req.includes(k)) missing.push(`${prefix}${k}（可用列名：${aliases.join("/")}）`);
  }
  return { idx, missing };
}

function parseYuan(raw, signed) {
  const s = clean(raw).replace(/[¥￥,，\s]/g, "");
  if (!s || (!signed && (s[0] === "+" || s[0] === "-"))) return NaN;
  const m = RE.yuanExact.exec(s);
  if (m) {
    const fen = (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 100 + Number((m[3] ?? "").padEnd(2, "0")));
    return Number.isSafeInteger(fen) ? fen || 0 : NaN;
  }
  if (!RE.yuanFloat.test(s)) return NaN;
  const num = Number(s), scaled = num * 100, rounded = Math.round(scaled);
  return Number.isFinite(num) && (signed || num >= 0) && Number.isSafeInteger(rounded) && Math.abs(scaled - rounded) < 1e-6 ? rounded || 0 : NaN;
}
export const yuanToFen = (raw) => parseYuan(raw, false);
export const signedYuanToFen = (raw) => parseYuan(raw, true);

export function mapDouyinOrderRows(table) {
  if (table.length < 2) return { rows: [], errors: ["订单表为空或只有表头"] };
  const req = ["externalOrderId", "skuCode", "qty", "paid", "province", "city", "maskedName", "maskedPhone"];
  const { idx, missing } = resolveCols(table[0], ORDER_COLS, req, "订单表缺少列：");
  if (missing.length) return { rows: [], errors: missing };
  const rows = [], errors = [], warnings = [];
  let skippedNonPendingCount = 0;
  const nonPendingSamples = [];
  for (let i = 1; i < table.length; i++) {
    const c = table[i], line = i + 1;
    if (isSummaryRow(c)) continue;
    const orderStatus = optCell(c, idx.orderStatus), aftersaleStatus = optCell(c, idx.aftersaleStatus);
    const statusDecision = classifyDoudianOrderStatus(undefined, orderStatus);
    if (statusDecision === "closed") continue;
    if (statusDecision === "non_pending") {
      skippedNonPendingCount++;
      if (orderStatus && nonPendingSamples.length < 5 && !nonPendingSamples.includes(orderStatus)) nonPendingSamples.push(orderStatus);
      continue;
    }
    if (!RE.closedOk.test(aftersaleStatus) && RE.orderAftersaleRefunded.test(aftersaleStatus)) continue;
    let aftersaleHoldStage;
    if (aftersaleStatus && !/^(?:-|–|—|--|无|无售后|未申请|暂无)$/i.test(aftersaleStatus)) {
      const asCls = classifyDoudianAftersaleStage(undefined, aftersaleStatus);
      if (asCls.kind === "active") {
        if (asCls.refundStatus === "refunded") continue;
        aftersaleHoldStage = "pending_review";
      } else if (asCls.kind === "unknown") {
        errors.push(`订单表第 ${line} 行售后状态无法识别（Fail-Closed）：${aftersaleStatus}`);
      }
    }
    const externalOrderId = clean(c[idx.externalOrderId]);
    const parentId = optCell(c, idx.parentExternalOrderId), skuCode = clean(c[idx.skuCode]);
    const qty = Number(clean(c[idx.qty])), paidFen = yuanToFen(c[idx.paid]), trackingNo = optCell(c, idx.trackingNo);
    const buyerNote = optCell(c, idx.buyerNote), rawTags = optCell(c, idx.doudianRiskTags), addressModified = optCell(c, idx.addressModified);
    const orderType = optCell(c, idx.orderType);
    const saleModeHint = `${orderType} ${rawTags}`.trim();
    const saleMode = /预售|presale/i.test(saleModeHint)
      ? "presale"
      : /现货|当日发|48小时内发货|普通订单|spot/i.test(saleModeHint)
        ? "spot"
        : undefined;
    const promisedCell = idx.promisedShipDeadlineAt !== undefined ? optCell(c, idx.promisedShipDeadlineAt) : "";
    const promisedRaw = promisedCell ? parseCstDateTimeMs(promisedCell) : undefined;
    if (Number.isNaN(promisedRaw)) {
      errors.push(`订单表第 ${line} 行承诺发货时间格式非法：${c[idx.promisedShipDeadlineAt] ?? ""}`);
    }
    const promisedShipDeadlineAt = typeof promisedRaw === "number" && Number.isFinite(promisedRaw) ? promisedRaw : undefined;
    const riskTagList = rawTags
      ? [...rawTags.split(/[,，、;|/]+/).map((t) => t.trim()).filter(Boolean), ...extractOrderRiskTags(rawTags)]
      : [];
    if (RE.addrModYes.test(addressModified) || /已修改/.test(addressModified)) riskTagList.push("已改地址");
    const doudianRiskTags = [...new Set(riskTagList)];
    if (isBadOrderId(externalOrderId)) errors.push(`订单表第 ${line} 行订单号为空、疑似科学计数法或被 Excel 截断：${c[idx.externalOrderId] ?? ""}`);
    if (parentId && isBadOrderId(parentId)) errors.push(`订单表第 ${line} 行主订单号疑似科学计数法或被 Excel 截断：${c[idx.parentExternalOrderId] ?? ""}`);
    if (!skuCode) errors.push(`订单表第 ${line} 行商家编码为空`);
    if (!Number.isSafeInteger(qty) || qty <= 0) errors.push(`订单表第 ${line} 行数量非法：${c[idx.qty]}`);
    if (!Number.isSafeInteger(paidFen) || paidFen < 0) errors.push(`订单表第 ${line} 行金额非法：${c[idx.paid]}`);
    rows.push({
      externalOrderId, skuCode, qty, paidFen, province: clean(c[idx.province]), city: clean(c[idx.city]),
      maskedName: clean(c[idx.maskedName]), maskedPhone: clean(c[idx.maskedPhone]),
      ...(parentId && parentId !== externalOrderId ? { parentExternalOrderId: parentId } : {}),
      ...(promisedShipDeadlineAt !== undefined ? { promisedShipDeadlineAt } : {}),
      ...(saleMode ? { saleMode } : {}),
      ...(aftersaleHoldStage ? { aftersaleHoldStage } : {}),
      ...(buyerNote ? { buyerNote } : {}),
      ...(doudianRiskTags.length > 0 ? { doudianRiskTags } : {}),
      ...(trackingNo ? { trackingNo } : {}),
    });
  }
  if (skippedNonPendingCount > 0) {
    const sampleText = nonPendingSamples.join("/") || "未知状态";
    const warnMsg = rows.length === 0
      ? `订单表全部 ${skippedNonPendingCount} 行均为非待发货状态（${sampleText}），疑似抖店导出筛选条件漂移，已按 Fail-Closed 拦截`
      : `订单表已按待发货白名单跳过 ${skippedNonPendingCount} 行非待发货订单（${sampleText}）`;
    warnings.push(warnMsg);
    if (rows.length === 0 && errors.length === 0) errors.push(warnMsg);
  }
  return errors.length
    ? { rows: [], errors, ...(warnings.length ? { warnings } : {}) }
    : { rows, errors: [], ...(warnings.length ? { warnings } : {}) };
}

export function classifyRefundStatus(raw) {
  return classifyDoudianAftersaleStage(undefined, raw);
}

function shouldReplaceRefundRow(prev, next) {
  return !prev || (prev.stage === "pending_review" && next.stage === "confirmed") || (prev.refundStatus === "refunding" && next.refundStatus === "refunded");
}

export function mapDouyinRefundRows(table) {
  const empty = (errors = []) => ({ rows: [], closedRefundExternalIds: [], errors, skippedClosedCount: 0 });
  if (table.length < 2) return empty();
  const { idx, missing } = resolveCols(table[0], REFUND_COLS, ["externalOrderId", "refundStatus"], "售后表缺少列：");
  if (missing.length) return empty(missing);
  const byOrder = new Map(), errors = [], closedEntries = [], activeOrderIds = new Set(), activeAllIds = new Set();
  let skippedClosedCount = 0;
  for (let i = 1; i < table.length; i++) {
    const c = table[i], line = i + 1;
    if (isSummaryRow(c)) continue;
    const externalOrderId = clean(c[idx.externalOrderId]);
    if (isBadOrderId(externalOrderId)) { errors.push(`售后表第 ${line} 行订单号为空、疑似科学计数法或被 Excel 截断：${c[idx.externalOrderId] ?? ""}`); continue; }
    const rawParent = optCell(c, idx.parentExternalOrderId);
    if (rawParent && isBadOrderId(rawParent)) {
      errors.push(`售后表第 ${line} 行主订单号疑似科学计数法或被 Excel 截断：${c[idx.parentExternalOrderId] ?? ""}`);
      continue;
    }
    const parent = rawParent && rawParent !== externalOrderId ? rawParent : undefined;
    const res = classifyRefundStatus(clean(c[idx.refundStatus]));
    if (res.kind === "closed") { skippedClosedCount++; closedEntries.push({ extId: externalOrderId, ...(parent ? { parent } : {}) }); continue; }
    if (res.kind !== "active") { errors.push(`售后表第 ${line} 行售后状态无法识别：${c[idx.refundStatus] ?? ""}`); continue; }
    activeOrderIds.add(externalOrderId);
    activeAllIds.add(externalOrderId);
    if (parent) activeAllIds.add(parent);
    const returnTrackingNo = optCell(c, idx.returnTrackingNo);
    const candidate = {
      externalOrderId,
      ...(parent ? { parentExternalOrderId: parent } : {}),
      refundStatus: res.refundStatus,
      stage: res.stage,
      ...(returnTrackingNo ? { returnTrackingNo } : {}),
      ...(idx.reason !== undefined ? { reason: clean(c[idx.reason]) } : {}),
    };
    if (shouldReplaceRefundRow(byOrder.get(externalOrderId), candidate)) byOrder.set(externalOrderId, candidate);
  }
  const keptClosedEntries = closedEntries.filter((e) => !activeAllIds.has(e.extId) && !(e.parent && activeOrderIds.has(e.parent)));
  const closedRefundExternalIds = [...new Set(keptClosedEntries.map((e) => e.extId))];
  const closedRefundEntries = [...new Map(
    keptClosedEntries.map((e) => [
      `${e.extId}|${e.parent ?? ""}`,
      { externalOrderId: e.extId, ...(e.parent ? { parentExternalOrderId: e.parent } : {}) },
    ]),
  ).values()];
  return {
    rows: errors.length ? [] : [...byOrder.values()],
    closedRefundExternalIds: errors.length ? [] : closedRefundExternalIds,
    closedRefundEntries: errors.length ? [] : closedRefundEntries,
    errors,
    skippedClosedCount,
  };
}
export const normalizeCarrierCode = (raw) => normalizeCarrierCodeForCsv(clean(raw));

export function parseCstDateTimeMs(raw) {
  const s = clean(raw);
  if (!s || s === "-" || s === "--") return undefined;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n > 40000 && n < 60000 ? Math.round((n - 25569) * 86400e3) - 28800e3 : NaN;
  }
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.\d+)?)?)?$/.exec(s);
  if (!m) return NaN;
  const [y, mo, d, hh, mm, ss] = [m[1], m[2], m[3], m[4] ?? 0, m[5] ?? 0, m[6] ?? 0].map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return NaN;
  const utc = Date.UTC(y, mo - 1, d, hh, mm, ss), dt = new Date(utc);
  const ok = dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
    && dt.getUTCHours() === hh && dt.getUTCMinutes() === mm && dt.getUTCSeconds() === ss;
  return ok ? utc - 28800e3 : NaN;
}
const unescapeXml = (s) => s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (raw, ent) => {
  if (ent in XML_ENT) return XML_ENT[ent];
  const hex = ent[1] === "x" || ent[1] === "X", cp = parseInt(ent.slice(hex ? 2 : 1), hex ? 16 : 10);
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : raw;
});
const extractXmlText = (xml) => [...xml.replace(RE.rph, "").matchAll(RE.xmlT)].map((m) => unescapeXml(m[1])).join("");

async function inflateRaw(compressed) {
  if (typeof DecompressionStream !== "function") throw new Error("当前运行环境不支持 DecompressionStream，无法解析 .xlsx 文件");
  const ds = new DecompressionStream("deflate-raw"), writer = ds.writable.getWriter(), reader = ds.readable.getReader();
  const writeP = writer.write(compressed).then(() => writer.close()), chunks = [];
  let total = 0;
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      total += r.value.byteLength;
      if (total > MAX_XLSX_BYTES) {
        writeP.catch(() => {}); await reader.cancel().catch(() => {}); await writer.abort().catch(() => {});
        throw new Error(`解压后 .xlsx 内容超过 ${MAX_XLSX_MB}MB 限制`);
      }
      chunks.push(r.value);
    }
  } catch (err) { writeP.catch(() => {}); throw err; }
  await writeP;
  const out = new Uint8Array(total);
  for (let off = 0, k = 0; k < chunks.length; k++) { out.set(chunks[k], off); off += chunks[k].byteLength; }
  return out;
}

async function readZipEntries(bytes, { xlOnly = true } = {}) {
  const u8 = toU8(bytes), view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const u16 = (o) => view.getUint16(o, true), u32 = (o) => view.getUint32(o, true);
  let eocd = -1;
  for (let i = u8.byteLength - 22, min = Math.max(0, u8.byteLength - 65557); i >= min; i--) if (u32(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("无效的 .xlsx/.zip 文件（未找到 ZIP 中央目录结束标记）");
  const cdSize = u32(eocd + 12), cdOff = u32(eocd + 16), dec = new TextDecoder("utf-8"), files = new Map();
  if (cdSize === 0xffffffff || cdOff === 0xffffffff) throw new Error("暂不支持 ZIP64 格式压缩文件");
  if (cdOff + cdSize > u8.byteLength) throw new Error("无效的 .xlsx/.zip 文件（ZIP 中央目录越界）");
  let totalBytes = 0;
  for (let pos = cdOff, end = cdOff + cdSize; pos + 46 <= end && pos + 46 <= u8.byteLength && u32(pos) === 0x02014b50;) {
    const flags = u16(pos + 8), method = u16(pos + 10), comp = u32(pos + 20), uncomp = u32(pos + 24), nLen = u16(pos + 28), loc = u32(pos + 42);
    if (comp === 0xffffffff || uncomp === 0xffffffff || loc === 0xffffffff) throw new Error("暂不支持 ZIP64 格式压缩文件");
    if (pos + 46 + nLen > u8.byteLength) throw new Error("无效的 .xlsx/.zip 文件（ZIP 文件名越界）");
    const name = dec.decode(u8.subarray(pos + 46, pos + 46 + nLen));
    pos += 46 + nLen + u16(pos + 30) + u16(pos + 32);
    if (name.endsWith("/") || name.startsWith("__MACOSX/") || /(?:^|\/)\./.test(name)) continue;
    if (xlOnly && !name.startsWith("xl/")) continue;
    if ((flags & 0x0001) !== 0) {
      throw new Error("检测到加密/含密码保护的压缩包或 Excel 文件，无法自动解析，请先在抖店关闭压缩包密码或人工解压后导入");
    }
    if (method !== 0 && method !== 8) throw new Error(`不支持的 ZIP 压缩方式：${method}`);
    if (loc + 30 > u8.byteLength || u32(loc) !== 0x04034b50) throw new Error("无效的 .xlsx/.zip 文件（本地文件头损坏或越界）");
    const start = loc + 30 + u16(loc + 26) + u16(loc + 28);
    if (start < loc + 30 || start + comp > u8.byteLength) throw new Error("无效的 .xlsx/.zip 文件（ZIP 数据区越界）");
    const data = method === 0 ? u8.subarray(start, start + comp) : await inflateRaw(u8.subarray(start, start + comp));
    if ((totalBytes += data.byteLength) > MAX_XLSX_BYTES) throw new Error(`${method === 0 ? "未压缩" : "解压后"}文件内容累计超过 ${MAX_XLSX_MB}MB 限制`);
    files.set(name, data);
  }
  return files;
}

function parseSheetXml(xml, ss) {
  const rows = [], colIdx = (ls) => [...ls].reduce((a, ch) => a * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
  for (const rm of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    if (!rm[1]) continue;
    const cells = [];
    let autoCol = 0;
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1] ?? "", inner = cm[2] ?? "", refM = /\br="([A-Z]+)\d+"/.exec(attrs);
      const col = refM ? colIdx(refM[1]) : autoCol;
      if (col < 0 || col > MAX_XLSX_COL) { autoCol = Math.min(col + 1, MAX_XLSX_COL + 1); continue; }
      autoCol = col + 1;
      const t = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? "", vm = inner && t !== "inlineStr" ? /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner) : null;
      const val = !inner ? "" : t === "inlineStr" ? extractXmlText(inner) : t === "s" ? (ss[vm ? Number(vm[1].trim()) : -1] ?? "") : (vm ? unescapeXml(vm[1]) : "");
      while (cells.length < col) cells.push("");
      cells[col] = val;
    }
    if (cells.some((c) => String(c ?? "").trim())) rows.push(cells);
  }
  return rows;
}

function mergeTableShards(tables) {
  const merged = [];
  let headerSig = "";
  const rowSig = (r) => (Array.isArray(r) ? r.map(clean).join("\u001f") : "");
  for (const tbl of tables) {
    if (!Array.isArray(tbl) || tbl.length === 0) continue;
    if (merged.length === 0) {
      headerSig = rowSig(tbl[0]);
      merged.push(...tbl);
      continue;
    }
    const startIdx = rowSig(tbl[0]) === headerSig ? 1 : 0;
    for (let i = startIdx; i < tbl.length; i++) merged.push(tbl[i]);
  }
  return merged;
}

function parseXlsxFromEntries(files) {
  const dec = new TextDecoder("utf-8"), ss = [];
  const ssBytes = files.get("xl/sharedStrings.xml");
  if (ssBytes) for (const m of dec.decode(ssBytes).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) ss.push(extractXmlText(m[1]));
  const sNum = (k) => Number(/sheet(\d+)\.xml$/i.exec(k)?.[1] ?? 0);
  const sheetKeys = [...files.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => sNum(a) - sNum(b));
  if (sheetKeys.length === 0) throw new Error("未在 .xlsx 中找到工作表 xl/worksheets/sheet1.xml");
  const tables = sheetKeys.map((k) => parseSheetXml(dec.decode(files.get(k)), ss));
  return mergeTableShards(tables);
}

export async function parseXlsxBytes(bytes) {
  const files = await readZipEntries(bytes, { xlOnly: true });
  return parseXlsxFromEntries(files);
}

export async function parseSpreadsheetBytes(bytes) {
  const u8 = toU8(bytes);
  const isZip = u8.byteLength >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04;
  if (!isZip) return parseCsvText(decodeCsvBytes(u8));
  const files = await readZipEntries(u8, { xlOnly: false });
  const hasSheets = [...files.keys()].some((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k));
  if (hasSheets) return parseXlsxFromEntries(files);
  const shardKeys = [...files.keys()]
    .filter((k) => /\.(?:csv|xlsx|txt)$/i.test(k))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (shardKeys.length === 0) {
    throw new Error("压缩包内未找到可解析的 .csv / .xlsx / .txt 表格文件");
  }
  const tables = [];
  for (const k of shardKeys) {
    const data = files.get(k);
    if (!data) continue;
    const isSubZip = data.byteLength >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
    tables.push(isSubZip ? await parseXlsxBytes(data) : parseCsvText(decodeCsvBytes(data)));
  }
  return mergeTableShards(tables);
}

export function mapDouyinParcelCenterRows(table) {
  if (table.length < 2) return { rows: [], mergedDuplicatesCount: 0, errors: ["包裹中心导出表为空或只有表头"] };
  const { idx, missing } = resolveCols(table[0], PARCEL_COLS, ["externalOrderId", "trackingNo"], "包裹中心表缺少必需列：");
  if (missing.length) return { rows: [], mergedDuplicatesCount: 0, errors: missing };
  const errors = [], byKey = new Map();
  let merged = 0;
  for (let i = 1; i < table.length; i++) {
    const c = table[i], line = i + 1;
    if (isSummaryRow(c)) continue;
    const externalOrderId = clean(c[idx.externalOrderId]), trackingNo = clean(c[idx.trackingNo]);
    if (isBadOrderId(externalOrderId)) { errors.push(`包裹中心表第 ${line} 行订单号为空或疑似科学计数法：${c[idx.externalOrderId] ?? ""}`); continue; }
    const rawParent = optCell(c, idx.parentExternalOrderId);
    if (rawParent && isBadOrderId(rawParent)) {
      errors.push(`售后表第 ${line} 行主订单号疑似科学计数法或被 Excel 截断：${c[idx.parentExternalOrderId] ?? ""}`);
      continue;
    }
    const parent = rawParent && rawParent !== externalOrderId ? rawParent : undefined;
    const carrierCode = idx.carrierCode !== undefined ? normalizeCarrierCode(c[idx.carrierCode]) : undefined;
    const pickedUpAtMs = idx.pickedUpAt !== undefined ? parseCstDateTimeMs(c[idx.pickedUpAt]) : undefined;
    const signedAtMs = idx.signedAt !== undefined ? parseCstDateTimeMs(c[idx.signedAt]) : undefined;
    if (Number.isNaN(pickedUpAtMs)) { errors.push(`包裹中心表第 ${line} 行揽件时间格式非法：${c[idx.pickedUpAt]}`); continue; }
    if (Number.isNaN(signedAtMs)) { errors.push(`包裹中心表第 ${line} 行签收时间格式非法：${c[idx.signedAt]}`); continue; }
    const anomaly = optCell(c, idx.anomalyType), key = `${externalOrderId}::${trackingNo}`, prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, {
        externalOrderId, ...(parent ? { parentExternalOrderId: parent } : {}), ...(trackingNo ? { trackingNo } : {}), ...(carrierCode ? { carrierCode } : {}),
        ...(pickedUpAtMs !== undefined ? { pickedUpAtMs } : {}), ...(signedAtMs !== undefined ? { signedAtMs } : {}),
        ...(anomaly ? { anomalyTypes: [anomaly] } : {}),
      });
    } else {
      merged++;
      if (!prev.parentExternalOrderId && parent) prev.parentExternalOrderId = parent;
      if (!prev.carrierCode && carrierCode) prev.carrierCode = carrierCode;
      if (pickedUpAtMs !== undefined) prev.pickedUpAtMs = prev.pickedUpAtMs !== undefined ? Math.min(prev.pickedUpAtMs, pickedUpAtMs) : pickedUpAtMs;
      if (signedAtMs !== undefined) prev.signedAtMs = prev.signedAtMs !== undefined ? Math.max(prev.signedAtMs, signedAtMs) : signedAtMs;
      if (anomaly && !(prev.anomalyTypes ??= []).includes(anomaly)) prev.anomalyTypes.push(anomaly);
    }
  }
  return errors.length ? { rows: [], mergedDuplicatesCount: 0, errors } : { rows: [...byKey.values()], mergedDuplicatesCount: merged, errors: [] };
}

export function mapDouyinShippingBillRows(table) {
  if (table.length < 2) return { bills: [], errors: ["在线寄件账单表为空或只有表头"] };
  const { idx, missing } = resolveCols(table[0], BILL_COLS, ["trackingNo", "amountYuan"], "账单表缺少必需列：");
  if (missing.length) return { bills: [], errors: missing };
  const errors = [], bills = [], occ = new Map();
  for (let i = 1; i < table.length; i++) {
    const c = table[i], line = i + 1;
    if (isSummaryRow(c)) continue;
    const trackingNo = clean(c[idx.trackingNo]);
    if (!trackingNo) { errors.push(`账单表第 ${line} 行运单号为空`); continue; }
    const fen = signedYuanToFen(c[idx.amountYuan]);
    if (Number.isNaN(fen)) { errors.push(`账单表第 ${line} 行结算金额非法：${c[idx.amountYuan]}`); continue; }
    const billId = optCell(c, idx.billId);
    const rawBillTime = optCell(c, idx.billTime);
    const normBillTime = normalizeCstBillTimeText(rawBillTime);
    const sig = `${trackingNo}|${optCell(c, idx.feeType)}|${normBillTime}|${fen}`;
    const billKey = billId ? `csv:id:${billId}` : `csv:${sig}#${occ.set(sig, (occ.get(sig) ?? 0) + 1).get(sig)}`;
    bills.push({ trackingNo, totalCostFen: fen, billKey, lineCount: 1 });
  }
  return errors.length ? { bills: [], errors } : { bills, errors: [] };
}
