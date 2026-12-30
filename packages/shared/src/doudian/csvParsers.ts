import { CST_OFFSET_MS, excelSerialToCstUtcMs } from "../cst.ts";
import {
  AFTERSALE_CLOSED_SUCCESS_RE, classifyDoudianAftersaleStage, extractDoudianOrderTags,
  isCorruptedExcelOrderId, mergeLogisticsIntoMap, normalizeCarrierCodeForCsv, normalizeCstBillTimeText,
} from "./extractors.ts";
import { classifyDoudianOrderStatus } from "./rulesCore.ts";
export type DetectedDouyinCsvKind = "orders" | "refunds" | "logistics" | "shipping_bills" | "unknown";
export interface ParsedDouyinOrderCsvRow {
  externalOrderId: string; parentExternalOrderId?: string; skuCode: string; qty: number; paidFen: number;
  province: string; city: string; maskedName: string; maskedPhone: string;
  promisedShipDeadlineAt?: number; buyerNote?: string; doudianRiskTags?: string[]; trackingNo?: string;
  saleMode?: "spot" | "presale"; parentTotalSkuCount?: number; aftersaleHoldStage?: "pending_review";
}
export interface ParsedDouyinRefundCsvRow {
  externalOrderId: string; parentExternalOrderId?: string; refundStatus: "refunding" | "refunded";
  stage?: "pending_review" | "confirmed"; returnTrackingNo?: string; reason?: string;
}
export interface ParsedDouyinLogisticsCsvRow {
  externalOrderId: string; parentExternalOrderId?: string; trackingNo: string;
  carrierCode?: string; pickedUpAtMs?: number; signedAtMs?: number; anomalyTypes?: string[];
}
export type BinarySpreadsheetInput = Uint8Array | ArrayBuffer | ArrayBufferView;
export interface ParsedDouyinShippingBillCsvRow { trackingNo: string; totalCostFen: number; billKey?: string; lineCount?: number }
export interface StrictDouyinShippingBillRow { trackingNo: string; totalCostFen: number; billKey: string; lineCount: number }
export interface StrictDouyinOrderMapResult { rows: ParsedDouyinOrderCsvRow[]; errors: string[]; warnings?: string[] }
export interface StrictDouyinRefundMapResult {
  rows: ParsedDouyinRefundCsvRow[]; closedRefundExternalIds: string[]; closedRefundEntries: ParsedClosedRefundEntry[];
  errors: string[]; skippedClosedCount: number;
}
export interface StrictDouyinParcelMapResult { rows: ParsedDouyinLogisticsCsvRow[]; mergedDuplicatesCount: number; errors: string[] }
export interface StrictDouyinBillMapResult { bills: StrictDouyinShippingBillRow[]; errors: string[] }
export interface ParsedClosedRefundEntry { externalOrderId: string; parentExternalOrderId?: string }
export type DouyinCsvFatalWarningCode =
  | "empty_file"
  | "unrecognized_header"
  | "mixed_report_kinds"
  | "missing_worksheet"
  | "missing_columns"
  | "unknown_aftersale_status"
  | "corrupted_order_id"
  | "corrupted_parent_order_id"
  | "invalid_qty"
  | "invalid_amount"
  | "invalid_datetime"
  | "missing_tracking_no"
  | "missing_bill_idempotency_key"
  | "corrupted_encoding"
  | "parse_error";
export interface DouyinCsvFatalWarning { code: DouyinCsvFatalWarningCode; message: string }
export interface ParsedDouyinCsvBundle {
  kind: DetectedDouyinCsvKind; headers: string[]; rowCount: number;
  orderRows?: ParsedDouyinOrderCsvRow[]; refundRows?: ParsedDouyinRefundCsvRow[];
  closedRefundExternalIds?: string[]; closedRefundEntries?: ParsedClosedRefundEntry[];
  logisticsRows?: ParsedDouyinLogisticsCsvRow[]; shippingBillRows?: ParsedDouyinShippingBillCsvRow[];
  warnings: string[]; fatalWarnings?: DouyinCsvFatalWarning[];
}
const ORDER_COLUMNS: Record<string, readonly string[]> = {
  externalOrderId: ["子订单编号", "子订单号", "主订单编号", "订单编号", "订单号"],
  parentExternalOrderId: ["主订单编号", "父订单编号"], skuCode: ["商家编码", "商品编码", "SKU编码", "款号"],
  qty: ["商品数量", "购买数量", "数量"], paid: ["商品实付金额", "子订单实付金额", "实付金额", "实付款", "支付金额", "订单应付金额"],
  province: ["省", "收件人省", "收货省份", "省份"], city: ["市", "收件人市", "收货城市", "城市"],
  maskedName: ["收件人", "收件人姓名", "收货人"], maskedPhone: ["收件人手机号", "收件人电话", "联系电话", "手机号"],
  trackingNo: ["快递单号", "运单号", "物流单号"], promisedShipDeadlineAt: ["承诺发货时间", "最晚发货时间", "应发货时间"],
  buyerNote: ["买家留言", "买家备注"], doudianRiskTags: ["订单标签", "风险标签", "标签"],
  orderStatus: ["订单状态"], aftersaleStatus: ["售后状态"], addressModified: ["是否修改过地址"],
  orderType: ["订单类型", "商品类型", "发货模式", "预售类型", "销售模式", "履约类型"],
};
const REFUND_COLUMNS: Record<string, readonly string[]> = {
  externalOrderId: ["子订单编号", "子订单号", "订单编号", "订单号", "商品单号"],
  parentExternalOrderId: ["主订单编号", "父订单编号", "主订单号"], refundStatus: ["售后状态", "退款状态"],
  returnTrackingNo: ["退货物流单号", "退货快递单号", "退回物流单号", "退货运单号"], reason: ["售后原因", "退款原因", "申请原因"],
};
const PARCEL_CENTER_COLUMNS: Record<string, readonly string[]> = {
  trackingNo: ["运单号", "快递单号", "物流单号"], externalOrderId: ["子订单编号", "子订单号", "订单编号", "订单号"],
  parentExternalOrderId: ["主订单编号", "父订单编号"], carrierCode: ["物流商", "快递公司", "物流公司"],
  parcelStatus: ["包裹状态", "寄件状态", "运单状态"],
  pickedUpAt: ["揽件时间", "揽收时间"], signedAt: ["签收时间"], anomalyType: ["当前异常类型", "异常类型"],
};
const SHIPPING_BILL_COLUMNS: Record<string, readonly string[]> = {
  trackingNo: ["运单号", "快递单号", "物流单号"], amountYuan: ["结算金额(元)", "结算金额（元）", "结算金额", "金额(元)", "金额（元）"],
  billId: ["账单编号", "结算单流水号", "动账流水号", "计费流水号", "流水号", "账单ID"],
  feeType: ["费用项", "费用名称", "费用类型", "收费项目"],
  billTime: ["计费时间", "结算时间", "动账时间", "入账时间", "账单时间"],
};
const CANCELLED_PARCEL_STATUS_RE = /已取消|取消寄件(?!失败)|已作废|作废|已关闭|商家取消/;
const VALID_CANONICAL_BILL_TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const EXPLICIT_AFTERSALE_ID_ALIASES = ["售后单号", "售后单编号", "售后服务单号", "售后编号"] as const;
const SUMMARY_ROW_LABEL_RE = /^(?:合计|总计|小计|汇总)[:：]?$/;
const YUAN_EXACT_RE = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/;
const ORDER_ROW_AFTERSALE_REFUNDED_RE = /退款成功|已退款|退货退款成功|仅退款成功/;
const ADDRESS_MODIFIED_YES_RE = /^(?:是|已修改|true|1)$/i;
const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const MAX_XLSX_MB = 50;
const MAX_XLSX_INFLATE_BYTES = MAX_XLSX_MB * 1024 * 1024;
const ORDER_AFTERSALE_EMPTY_RE = /^(?:-|–|—|--|无|未售后|无售后|暂无|未申请)$/i;
const toUint8 = (b: BinarySpreadsheetInput): Uint8Array =>
  b instanceof Uint8Array ? b : ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b);
const cleanCell = (v: unknown): string => String(v ?? "").trim().replace(/^="?(.*?)"?$/s, "$1").replace(/\t/g, "").trim();
const colAt = (cells: readonly string[], idx: Record<string, number>, k: string): string => (idx[k] !== undefined ? cleanCell(cells[idx[k]!]) : "");
const parentOfRow = (cells: readonly string[], idx: Record<string, number>, extId: string): string | undefined => {
  const p = colAt(cells, idx, "parentExternalOrderId");
  return p && p !== extId ? p : undefined;
};
const hasAnyHeader = (norm: readonly string[], aliases: readonly string[]): boolean => aliases.some((a) => norm.includes(a));
const isSummaryRow = (cells: readonly string[]): boolean => { const first = cells.map(cleanCell).find(Boolean); return Boolean(first && SUMMARY_ROW_LABEL_RE.test(first)); };
function parseYuanToFen(raw: unknown, allowSigned: boolean): number {
  const s = cleanCell(raw).replace(/[¥￥,，\s]/g, "");
  if (!s || (!allowSigned && (s[0] === "+" || s[0] === "-"))) return Number.NaN;
  const exact = YUAN_EXACT_RE.exec(s);
  if (exact) {
    const fen = (exact[1] === "-" ? -1 : 1) * (Number(exact[2]) * 100 + Number((exact[3] ?? "").padEnd(2, "0")));
    return Number.isSafeInteger(fen) ? fen || 0 : Number.NaN;
  }
  if (!/^[+-]?\d+\.\d+$/.test(s)) return Number.NaN;
  const num = Number(s);
  if (!Number.isFinite(num) || (!allowSigned && num < 0)) return Number.NaN;
  const scaled = num * 100, rounded = Math.round(scaled);
  return Number.isSafeInteger(rounded) && Math.abs(scaled - rounded) < 1e-6 ? rounded || 0 : Number.NaN;
}
export const yuanToFen = (raw: unknown): number => parseYuanToFen(raw, false);
export const signedYuanToFen = (raw: unknown): number => parseYuanToFen(raw, true);
export const isBadOrderId = (rawId: string): boolean => isCorruptedExcelOrderId(rawId);
export const classifyRefundStatus = (raw: string) => classifyDoudianAftersaleStage(undefined, raw);
export const normalizeCsvCarrierCode = (raw: string): string | undefined => normalizeCarrierCodeForCsv(cleanCell(raw));
export function parseCsvCstDateTimeMs(raw: unknown): number | undefined {
  const s = cleanCell(raw);
  if (!s || s === "-" || s === "--") return undefined;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const serial = Number(s);
    return Number.isFinite(serial) && serial > 40000 && serial < 60000 ? excelSerialToCstUtcMs(serial) : Number.NaN;
  }
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?:\.\d+)?)?$/.exec(s);
  if (!m) return Number.NaN;
  const [y, mo, d, hh, mm, ss] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return Number.NaN;
  const utcWall = Date.UTC(y, mo - 1, d, hh, mm, ss), dt = new Date(utcWall);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || dt.getUTCHours() !== hh || dt.getUTCMinutes() !== mm || dt.getUTCSeconds() !== ss) return Number.NaN;
  return utcWall - CST_OFFSET_MS;
}
function resolveColumns(header: readonly string[], spec: Record<string, readonly string[]>, requiredKeys: readonly string[], prefix = ""): { idx: Record<string, number>; missing: string[] } {
  const idx: Record<string, number> = {}, missing: string[] = [], norm = header.map(cleanCell);
  for (const [key, aliases] of Object.entries(spec)) {
    const found = aliases.map((a) => norm.indexOf(a)).find((pos) => pos >= 0) ?? -1;
    if (found >= 0) idx[key] = found;
    else if (requiredKeys.includes(key)) missing.push(`${prefix}${key}（可用列名：${aliases.join("/")}）`);
  }
  return { idx, missing };
}
export function detectDouyinCsvKind(headers: readonly string[]): DetectedDouyinCsvKind {
  const norm = headers.map(cleanCell).filter(Boolean);
  if (norm.length === 0) return "unknown";
  const hasOrderId = hasAnyHeader(norm, ORDER_COLUMNS.externalOrderId!) || hasAnyHeader(norm, REFUND_COLUMNS.externalOrderId!);
  const hasRefund = hasAnyHeader(norm, REFUND_COLUMNS.refundStatus!);
  const hasTrack = hasAnyHeader(norm, PARCEL_CENTER_COLUMNS.trackingNo!);
  if (hasOrderId && hasRefund && hasAnyHeader(norm, EXPLICIT_AFTERSALE_ID_ALIASES)) return "refunds";
  if (hasOrderId && hasAnyHeader(norm, ORDER_COLUMNS.skuCode!) && hasAnyHeader(norm, ORDER_COLUMNS.qty!) && hasAnyHeader(norm, ORDER_COLUMNS.paid!)) return "orders";
  if (hasTrack && hasAnyHeader(norm, SHIPPING_BILL_COLUMNS.amountYuan!)) return "shipping_bills";
  if (hasOrderId && hasRefund) return "refunds";
  if (hasOrderId && hasTrack) return "logistics";
  return "unknown";
}
export function parseCsvText(text: string): string[][] {
  const src = String(text ?? "").replace(/^\uFEFF/, ""), len = src.length, rows: string[][] = [];
  let row: string[] = [], i = 0;
  const pushRow = () => { if (row.some((c) => c.trim())) rows.push(row); row = []; };
  const scanToDelim = () => {
    const start = i;
    while (i < len) { const c = src.charCodeAt(i); if (c === 44 || c === 10 || c === 13) break; i++; }
    return i > start ? src.slice(start, i) : "";
  };
  while (i < len) {
    const ch = src.charCodeAt(i), isExcelQuoted = ch === 61 && i + 1 < len && src.charCodeAt(i + 1) === 34;
    if (ch === 34 || isExcelQuoted) {
      const prefix = isExcelQuoted ? "=" : "";
      i += isExcelQuoted ? 2 : 1;
      let segStart = i, parts: string[] | null = null, closed = false;
      while (i < len) {
        if (src.charCodeAt(i) === 34) {
          if (i + 1 < len && src.charCodeAt(i + 1) === 34) {
            (parts ??= prefix ? [prefix] : []).push(src.slice(segStart, i), '"');
            i += 2; segStart = i; continue;
          }
          closed = true; break;
        }
        i++;
      }
      if (!closed) throw new Error("CSV 格式错误：存在未闭合的引号字段");
      const val = parts === null ? prefix + src.slice(segStart, i) : (parts.push(src.slice(segStart, i)), parts.join(""));
      i++;
      const tail = scanToDelim();
      row.push(tail ? val + tail : val);
    } else row.push(scanToDelim());
    if (i >= len) { pushRow(); break; }
    const delim = src.charCodeAt(i);
    if (delim === 44) { if (++i === len) { row.push(""); pushRow(); } }
    else if (delim === 13 || delim === 10) { i += delim === 13 && i + 1 < len && src.charCodeAt(i + 1) === 10 ? 2 : 1; pushRow(); }
  }
  return rows;
}
function shouldReplaceRefundCsvRow(prev: ParsedDouyinRefundCsvRow | undefined, next: ParsedDouyinRefundCsvRow): boolean {
  return !prev || (prev.stage === "pending_review" && next.stage === "confirmed") || (prev.refundStatus === "refunding" && next.refundStatus === "refunded");
}
const msgsOf = (items: readonly DouyinCsvFatalWarning[]): string[] => items.map((f) => f.message);
const missingFatals = (missing: readonly string[]): DouyinCsvFatalWarning[] => missing.map((message) => ({ code: "missing_columns", message }));
const singleFatal = (code: DouyinCsvFatalWarningCode, message: string): DouyinCsvFatalWarning[] => [{ code, message }];
function collectOrderRows(
  table: readonly (readonly string[])[],
  headerRowIdx: number,
  headers: readonly string[],
  missingPrefix: string,
  failWholeOnAftersaleUnknown: boolean,
): { rows: ParsedDouyinOrderCsvRow[]; rowIssues: DouyinCsvFatalWarning[]; warnings: string[]; missing: string[] } {
  const { idx, missing } = resolveColumns(headers, ORDER_COLUMNS, ["externalOrderId", "skuCode", "qty", "paid", "province", "city", "maskedName", "maskedPhone"], missingPrefix);
  if (missing.length > 0) return { rows: [], rowIssues: [], warnings: [], missing };
  const rows: ParsedDouyinOrderCsvRow[] = [], rowIssues: DouyinCsvFatalWarning[] = [], warnings: string[] = [], nonPendingSamples: string[] = [];
  let skippedNonPendingCount = 0, missingSkuCount = 0;
  for (let i = headerRowIdx + 1; i < table.length; i++) {
    const cells = table[i]!;
    if (isSummaryRow(cells)) continue;
    const orderStatus = colAt(cells, idx, "orderStatus"), aftersaleStatus = colAt(cells, idx, "aftersaleStatus");
    const statusDecision = classifyDoudianOrderStatus(undefined, orderStatus);
    if (statusDecision === "closed") continue;
    if (statusDecision === "non_pending") {
      skippedNonPendingCount++;
      if (orderStatus && nonPendingSamples.length < 5 && !nonPendingSamples.includes(orderStatus)) nonPendingSamples.push(orderStatus);
      continue;
    }
    if (!AFTERSALE_CLOSED_SUCCESS_RE.test(aftersaleStatus) && ORDER_ROW_AFTERSALE_REFUNDED_RE.test(aftersaleStatus)) continue;
    const line = i + 1, externalOrderId = colAt(cells, idx, "externalOrderId"), parentRaw = colAt(cells, idx, "parentExternalOrderId");
    const rowErrs: DouyinCsvFatalWarning[] = [];
    let aftersaleHoldStage: "pending_review" | undefined;
    if (aftersaleStatus && !ORDER_AFTERSALE_EMPTY_RE.test(aftersaleStatus)) {
      const asCls = classifyDoudianAftersaleStage(undefined, aftersaleStatus);
      if (asCls.kind === "active") {
        if (asCls.refundStatus === "refunded") continue;
        aftersaleHoldStage = "pending_review";
      } else if (asCls.kind === "unknown") {
        if (failWholeOnAftersaleUnknown) rowErrs.push({ code: "unknown_aftersale_status", message: `订单表第 ${line} 行售后状态无法识别（Fail-Closed）：${aftersaleStatus}` });
        else { rowIssues.push({ code: "unknown_aftersale_status", message: `订单表第 ${line} 行售后状态无法识别：${cells[idx.aftersaleStatus!] ?? ""}` }); continue; }
      }
    }
    const skuCode = colAt(cells, idx, "skuCode"), qty = Number(colAt(cells, idx, "qty")), paidFen = parseYuanToFen(cells[idx.paid!], false);
    if (isCorruptedExcelOrderId(externalOrderId)) rowErrs.push({ code: "corrupted_order_id", message: `订单表第 ${line} 行订单号为空、疑似科学计数法或被 Excel 截断：${cells[idx.externalOrderId!] ?? ""}` });
    if (parentRaw && isCorruptedExcelOrderId(parentRaw)) rowErrs.push({ code: "corrupted_parent_order_id", message: `订单表第 ${line} 行主订单号疑似科学计数法或被 Excel 截断：${cells[idx.parentExternalOrderId!] ?? ""}` });
    if (!Number.isSafeInteger(qty) || qty <= 0) rowErrs.push({ code: "invalid_qty", message: `订单表第 ${line} 行数量非法：${cells[idx.qty!] ?? ""}` });
    if (!Number.isSafeInteger(paidFen) || paidFen < 0) rowErrs.push({ code: "invalid_amount", message: `订单表第 ${line} 行金额非法：${cells[idx.paid!] ?? ""}` });
    const promisedRaw = idx.promisedShipDeadlineAt !== undefined ? parseCsvCstDateTimeMs(cells[idx.promisedShipDeadlineAt]) : undefined;
    if (Number.isNaN(promisedRaw)) rowErrs.push({ code: "invalid_datetime", message: `订单表第 ${line} 行承诺发货时间格式非法：${cells[idx.promisedShipDeadlineAt!] ?? ""}` });
    if (rowErrs.length > 0) { rowIssues.push(...rowErrs); continue; }
    if (!skuCode) missingSkuCount++;
    const trackingNo = colAt(cells, idx, "trackingNo"), buyerNote = colAt(cells, idx, "buyerNote"), rawTags = colAt(cells, idx, "doudianRiskTags");
    const addressModified = colAt(cells, idx, "addressModified"), orderType = colAt(cells, idx, "orderType");
    const promisedShipDeadlineAt = typeof promisedRaw === "number" && Number.isFinite(promisedRaw) ? promisedRaw : undefined;
    const modeHintText = `${orderType} ${rawTags}`.trim();
    const saleMode: "presale" | "spot" | undefined = /预售|presale|presell/i.test(modeHintText)
      ? "presale"
      : /普通订单|现货|当日发|48小时内发货|\bspot\b/i.test(modeHintText) ? "spot" : undefined;
    const riskTagList: string[] = rawTags ? [...rawTags.split(/[,，、;|/]+/).map((t) => t.trim()).filter(Boolean), ...extractDoudianOrderTags(rawTags)] : [];
    if (ADDRESS_MODIFIED_YES_RE.test(addressModified) || /已修改/.test(addressModified)) riskTagList.push("已改地址");
    const riskTags = [...new Set(riskTagList)];
    rows.push({
      externalOrderId, ...(parentRaw && parentRaw !== externalOrderId ? { parentExternalOrderId: parentRaw } : {}),
      skuCode, qty, paidFen, province: colAt(cells, idx, "province"), city: colAt(cells, idx, "city"),
      maskedName: colAt(cells, idx, "maskedName"), maskedPhone: colAt(cells, idx, "maskedPhone"),
      ...(promisedShipDeadlineAt !== undefined ? { promisedShipDeadlineAt } : {}), ...(buyerNote ? { buyerNote } : {}),
      ...(riskTags.length > 0 ? { doudianRiskTags: riskTags } : {}), ...(trackingNo ? { trackingNo } : {}),
      ...(saleMode ? { saleMode } : {}), ...(aftersaleHoldStage ? { aftersaleHoldStage } : {}),
    });
  }
  if (missingSkuCount > 0) {
    warnings.push(`订单表含 ${missingSkuCount} 行缺失商家编码，已保留提交云端按整父单隔离防拆包`);
  }
  if (skippedNonPendingCount > 0) {
    const sampleText = nonPendingSamples.join("/") || "未知状态";
    warnings.push(
      rows.length === 0
        ? `订单表全部 ${skippedNonPendingCount} 行均为非待发货状态（${sampleText}），疑似抖店导出筛选条件漂移，已按 Fail-Closed 拦截`
        : `订单表已按待发货白名单跳过 ${skippedNonPendingCount} 行非待发货订单（${sampleText}）`,
    );
  }
  return { rows, rowIssues, warnings, missing: [] };
}

function collectRefundRows(
  table: readonly (readonly string[])[],
  headerRowIdx: number,
  headers: readonly string[],
  missingPrefix: string,
  includeEmptyReason: boolean,
): {
  refundRows: ParsedDouyinRefundCsvRow[]; closedRefundExternalIds: string[]; closedRefundEntries: ParsedClosedRefundEntry[];
  rowIssues: DouyinCsvFatalWarning[]; missing: string[]; skippedClosedCount: number;
} {
  const { idx, missing } = resolveColumns(headers, REFUND_COLUMNS, ["externalOrderId", "refundStatus"], missingPrefix);
  if (missing.length > 0) return { refundRows: [], closedRefundExternalIds: [], closedRefundEntries: [], rowIssues: [], missing, skippedClosedCount: 0 };
  const byOrder = new Map<string, ParsedDouyinRefundCsvRow>(), closedEntries: Array<{ extId: string; parent?: string }> = [];
  const activeOrderIds = new Set<string>(), activeAllIds = new Set<string>(), rowIssues: DouyinCsvFatalWarning[] = [];
  let skippedClosedCount = 0;
  for (let i = headerRowIdx + 1; i < table.length; i++) {
    const cells = table[i]!;
    if (isSummaryRow(cells)) continue;
    const line = i + 1, externalOrderId = colAt(cells, idx, "externalOrderId");
    if (isCorruptedExcelOrderId(externalOrderId)) { rowIssues.push({ code: "corrupted_order_id", message: `售后表第 ${line} 行订单号为空、疑似科学计数法或被 Excel 截断：${cells[idx.externalOrderId!] ?? ""}` }); continue; }
    const rawParent = colAt(cells, idx, "parentExternalOrderId");
    if (rawParent && isCorruptedExcelOrderId(rawParent)) { rowIssues.push({ code: "corrupted_parent_order_id", message: `售后表第 ${line} 行主订单号疑似科学计数法或被 Excel 截断：${cells[idx.parentExternalOrderId!] ?? ""}` }); continue; }
    const classified = classifyDoudianAftersaleStage(undefined, colAt(cells, idx, "refundStatus"));
    const parent = rawParent && rawParent !== externalOrderId ? rawParent : undefined;
    if (classified.kind === "closed") { skippedClosedCount++; closedEntries.push({ extId: externalOrderId, ...(parent ? { parent } : {}) }); continue; }
    if (classified.kind !== "active") { rowIssues.push({ code: "unknown_aftersale_status", message: `售后表第 ${line} 行售后状态无法识别：${cells[idx.refundStatus!] ?? ""}` }); continue; }
    activeOrderIds.add(externalOrderId); activeAllIds.add(externalOrderId);
    if (parent) activeAllIds.add(parent);
    const returnTrackingNo = colAt(cells, idx, "returnTrackingNo"), reason = colAt(cells, idx, "reason");
    const candidate: ParsedDouyinRefundCsvRow = {
      externalOrderId, ...(parent ? { parentExternalOrderId: parent } : {}), refundStatus: classified.refundStatus, stage: classified.stage,
      ...(returnTrackingNo ? { returnTrackingNo } : {}),
      ...(includeEmptyReason ? (idx.reason !== undefined ? { reason } : {}) : (reason ? { reason } : {})),
    };
    if (shouldReplaceRefundCsvRow(byOrder.get(externalOrderId), candidate)) byOrder.set(externalOrderId, candidate);
  }
  const refundRows = [...byOrder.values()], closedEntryByKey = new Map<string, ParsedClosedRefundEntry>();
  for (const e of closedEntries) {
    if (activeAllIds.has(e.extId) || (e.parent && activeOrderIds.has(e.parent))) continue;
    const key = `${e.extId}|${e.parent ?? ""}`;
    if (!closedEntryByKey.has(key)) closedEntryByKey.set(key, { externalOrderId: e.extId, ...(e.parent ? { parentExternalOrderId: e.parent } : {}) });
  }
  const closedRefundEntries = [...closedEntryByKey.values()];
  const closedRefundExternalIds = [...new Set(closedRefundEntries.map((e) => e.externalOrderId))];
  return { refundRows, closedRefundExternalIds, closedRefundEntries, rowIssues, missing: [], skippedClosedCount };
}

function collectParcelCenterRows(
  table: readonly (readonly string[])[],
  headerRowIdx: number,
  headers: readonly string[],
  missingPrefix: string,
): { logisticsRows: ParsedDouyinLogisticsCsvRow[]; mergedDuplicatesCount: number; rowIssues: DouyinCsvFatalWarning[]; missing: string[] } {
  const { idx, missing } = resolveColumns(headers, PARCEL_CENTER_COLUMNS, ["externalOrderId", "trackingNo"], missingPrefix);
  if (missing.length > 0) return { logisticsRows: [], mergedDuplicatesCount: 0, rowIssues: [], missing };
  const byKey = new Map<string, ParsedDouyinLogisticsCsvRow>(), rowIssues: DouyinCsvFatalWarning[] = [];
  let mergedDuplicatesCount = 0;
  for (let i = headerRowIdx + 1; i < table.length; i++) {
    const cells = table[i]!;
    if (isSummaryRow(cells)) continue;
    const parcelStatus = colAt(cells, idx, "parcelStatus");
    if (parcelStatus && CANCELLED_PARCEL_STATUS_RE.test(parcelStatus)) continue;
    const line = i + 1, externalOrderId = colAt(cells, idx, "externalOrderId"), trackingNo = colAt(cells, idx, "trackingNo");
    if (isCorruptedExcelOrderId(externalOrderId)) { rowIssues.push({ code: "corrupted_order_id", message: `包裹中心表第 ${line} 行订单号为空或疑似科学计数法：${cells[idx.externalOrderId!] ?? ""}` }); continue; }
    const rawParent = colAt(cells, idx, "parentExternalOrderId");
    if (rawParent && isCorruptedExcelOrderId(rawParent)) { rowIssues.push({ code: "corrupted_parent_order_id", message: `包裹中心表第 ${line} 行主订单号疑似科学计数法或被 Excel 截断：${cells[idx.parentExternalOrderId!] ?? ""}` }); continue; }
    if (!trackingNo) { rowIssues.push({ code: "missing_tracking_no", message: `包裹中心表第 ${line} 行运单号为空` }); continue; }
    const pickedUpAtMs = idx.pickedUpAt !== undefined ? parseCsvCstDateTimeMs(cells[idx.pickedUpAt]) : undefined;
    const signedAtMs = idx.signedAt !== undefined ? parseCsvCstDateTimeMs(cells[idx.signedAt]) : undefined;
    if (Number.isNaN(pickedUpAtMs)) { rowIssues.push({ code: "invalid_datetime", message: `包裹中心表第 ${line} 行揽件时间格式非法：${cells[idx.pickedUpAt!] ?? ""}` }); continue; }
    if (Number.isNaN(signedAtMs)) { rowIssues.push({ code: "invalid_datetime", message: `包裹中心表第 ${line} 行签收时间格式非法：${cells[idx.signedAt!] ?? ""}` }); continue; }
    const parent = parentOfRow(cells, idx, externalOrderId), rawCarrier = idx.carrierCode !== undefined ? colAt(cells, idx, "carrierCode") : "";
    const carrierCode = normalizeCarrierCodeForCsv(rawCarrier), anomaly = colAt(cells, idx, "anomalyType");
    if (mergeLogisticsIntoMap(byKey, {
      externalOrderId, ...(parent ? { parentExternalOrderId: parent } : {}), trackingNo, ...(carrierCode ? { carrierCode } : {}),
      ...(pickedUpAtMs !== undefined ? { pickedUpAtMs } : {}), ...(signedAtMs !== undefined ? { signedAtMs } : {}), ...(anomaly ? { anomalyTypes: [anomaly] } : {}),
    })) mergedDuplicatesCount++;
  }
  return { logisticsRows: [...byKey.values()], mergedDuplicatesCount, rowIssues, missing: [] };
}

function collectShippingBillRows(
  table: readonly (readonly string[])[],
  headerRowIdx: number,
  headers: readonly string[],
  missingPrefix: string,
  withLineCount: boolean,
): { shippingBillRows: ParsedDouyinShippingBillCsvRow[]; strictBills: StrictDouyinShippingBillRow[]; rowIssues: DouyinCsvFatalWarning[]; missing: string[] } {
  const { idx, missing } = resolveColumns(headers, SHIPPING_BILL_COLUMNS, ["trackingNo", "amountYuan"], missingPrefix);
  if (missing.length > 0) return { shippingBillRows: [], strictBills: [], rowIssues: [], missing };
  const shippingBillRows: ParsedDouyinShippingBillCsvRow[] = [], strictBills: StrictDouyinShippingBillRow[] = [], rowIssues: DouyinCsvFatalWarning[] = [], occ = new Map<string, number>();
  for (let i = headerRowIdx + 1; i < table.length; i++) {
    const cells = table[i]!;
    if (isSummaryRow(cells)) continue;
    const line = i + 1, trackingNo = colAt(cells, idx, "trackingNo");
    if (!trackingNo) { rowIssues.push({ code: "missing_tracking_no", message: `账单表第 ${line} 行运单号为空` }); continue; }
    const fen = parseYuanToFen(cells[idx.amountYuan!], true);
    if (Number.isNaN(fen)) { rowIssues.push({ code: "invalid_amount", message: `账单表第 ${line} 行结算金额非法：${cells[idx.amountYuan!] ?? ""}` }); continue; }
    const billId = colAt(cells, idx, "billId"), rawBillTime = colAt(cells, idx, "billTime");
    const normBillTime = normalizeCstBillTimeText(rawBillTime);
    const parsedBillTimeMs = VALID_CANONICAL_BILL_TIME_RE.test(normBillTime) ? parseCsvCstDateTimeMs(normBillTime) : Number.NaN;
    const hasValidBillTime = typeof parsedBillTimeMs === "number" && Number.isFinite(parsedBillTimeMs);
    if (!billId && !hasValidBillTime) {
      rowIssues.push({ code: "missing_bill_idempotency_key", message: `账单表第 ${line} 行缺少账单流水号且无有效动账/计费时间，拒绝生成空时间幂等键（Fail-Closed）` });
      continue;
    }
    const sig = `${trackingNo}|${colAt(cells, idx, "feeType")}|${hasValidBillTime ? normBillTime : ""}|${fen}`;
    const billKey = billId ? `csv:id:${billId}` : (occ.set(sig, (occ.get(sig) ?? 0) + 1), `csv:${sig}#${occ.get(sig)}`);
    if (withLineCount) strictBills.push({ trackingNo, totalCostFen: fen, billKey, lineCount: 1 });
    else shippingBillRows.push({ trackingNo, totalCostFen: fen, billKey });
  }
  return { shippingBillRows, strictBills, rowIssues, missing: [] };
}

export function mapDouyinOrderRows(table: readonly (readonly string[])[]): StrictDouyinOrderMapResult {
  if (table.length < 2) return { rows: [], errors: ["订单表为空或只有表头"] };
  const res = collectOrderRows(table, 0, table[0]!.map(cleanCell), "订单表缺少列：", true);
  if (res.missing.length > 0) return { rows: [], errors: res.missing };
  const errors = msgsOf(res.rowIssues);
  if (res.rows.length === 0 && res.warnings.length > 0 && errors.length === 0) errors.push(res.warnings[0]!);
  return errors.length > 0
    ? { rows: [], errors, ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}) }
    : { rows: res.rows, errors: [], ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}) };
}

export function mapDouyinRefundRows(table: readonly (readonly string[])[]): StrictDouyinRefundMapResult {
  if (table.length < 2) return { rows: [], closedRefundExternalIds: [], closedRefundEntries: [], errors: [], skippedClosedCount: 0 };
  const res = collectRefundRows(table, 0, table[0]!.map(cleanCell), "售后表缺少列：", true);
  if (res.missing.length > 0) return { rows: [], closedRefundExternalIds: [], closedRefundEntries: [], errors: res.missing, skippedClosedCount: 0 };
  return res.rowIssues.length > 0
    ? { rows: [], closedRefundExternalIds: [], closedRefundEntries: [], errors: msgsOf(res.rowIssues), skippedClosedCount: res.skippedClosedCount }
    : { rows: res.refundRows, closedRefundExternalIds: res.closedRefundExternalIds, closedRefundEntries: res.closedRefundEntries, errors: [], skippedClosedCount: res.skippedClosedCount };
}

export function mapDouyinParcelCenterRows(table: readonly (readonly string[])[]): StrictDouyinParcelMapResult {
  if (table.length < 2) return { rows: [], mergedDuplicatesCount: 0, errors: ["包裹中心导出表为空或只有表头"] };
  const res = collectParcelCenterRows(table, 0, table[0]!.map(cleanCell), "包裹中心表缺少必需列：");
  if (res.missing.length > 0) return { rows: [], mergedDuplicatesCount: 0, errors: res.missing };
  return res.rowIssues.length > 0
    ? { rows: [], mergedDuplicatesCount: 0, errors: msgsOf(res.rowIssues) }
    : { rows: res.logisticsRows, mergedDuplicatesCount: res.mergedDuplicatesCount, errors: [] };
}

export function mapDouyinShippingBillRows(table: readonly (readonly string[])[]): StrictDouyinBillMapResult {
  if (table.length < 2) return { bills: [], errors: ["在线寄件账单表为空或只有表头"] };
  const res = collectShippingBillRows(table, 0, table[0]!.map(cleanCell), "账单表缺少必需列：", true);
  if (res.missing.length > 0) return { bills: [], errors: res.missing };
  return res.rowIssues.length > 0 ? { bills: [], errors: msgsOf(res.rowIssues) } : { bills: res.strictBills, errors: [] };
}

function parseDouyinTable(table: readonly (readonly string[])[], fileName?: string): ParsedDouyinCsvBundle {
  if (table.length === 0) {
    const msg = fileName ? `文件「${fileName}」内容为空` : "表格内容为空";
    return { kind: "unknown", headers: [], rowCount: 0, warnings: [msg], fatalWarnings: singleFatal("empty_file", msg) };
  }
  let headerRowIdx = 0, headers = table[0]!.map(cleanCell), kind = detectDouyinCsvKind(headers);
  for (let r = 1; kind === "unknown" && r < Math.min(table.length, 20); r++) {
    const cand = table[r]!.map(cleanCell), ck = detectDouyinCsvKind(cand);
    if (ck !== "unknown") { headerRowIdx = r; headers = cand; kind = ck; }
  }
  if (kind === "unknown") {
    const msg = fileName ? `未能识别文件「${fileName}」的抖店表头类型` : "未能识别抖店 CSV/XLSX 表头类型";
    return { kind: "unknown", headers, rowCount: Math.max(0, table.length - 1), warnings: [msg], fatalWarnings: singleFatal("unrecognized_header", msg) };
  }
  if (kind === "orders") {
    const r = collectOrderRows(table, headerRowIdx, headers, "订单表缺少列：", false);
    if (r.missing.length > 0) return { kind, headers, rowCount: 0, orderRows: [], warnings: r.missing, fatalWarnings: missingFatals(r.missing) };
    return { kind, headers, rowCount: r.rows.length, orderRows: r.rows, warnings: [...msgsOf(r.rowIssues), ...r.warnings], ...(r.rowIssues.length > 0 ? { fatalWarnings: r.rowIssues } : {}) };
  }
  if (kind === "refunds") {
    const r = collectRefundRows(table, headerRowIdx, headers, "售后表缺少列：", false);
    if (r.missing.length > 0) return { kind, headers, rowCount: 0, refundRows: [], closedRefundExternalIds: [], warnings: r.missing, fatalWarnings: missingFatals(r.missing) };
    return {
      kind, headers, rowCount: r.refundRows.length, refundRows: r.refundRows,
      ...(r.closedRefundExternalIds.length > 0 ? { closedRefundExternalIds: r.closedRefundExternalIds, closedRefundEntries: r.closedRefundEntries } : {}),
      warnings: msgsOf(r.rowIssues), ...(r.rowIssues.length > 0 ? { fatalWarnings: r.rowIssues } : {}),
    };
  }
  if (kind === "logistics") {
    const r = collectParcelCenterRows(table, headerRowIdx, headers, "包裹中心表缺少必需列：");
    if (r.missing.length > 0) return { kind, headers, rowCount: 0, logisticsRows: [], warnings: r.missing, fatalWarnings: missingFatals(r.missing) };
    return { kind, headers, rowCount: r.logisticsRows.length, logisticsRows: r.logisticsRows, warnings: msgsOf(r.rowIssues), ...(r.rowIssues.length > 0 ? { fatalWarnings: r.rowIssues } : {}) };
  }
  const r = collectShippingBillRows(table, headerRowIdx, headers, "账单表缺少必需列：", false);
  if (r.missing.length > 0) return { kind, headers, rowCount: 0, shippingBillRows: [], warnings: r.missing, fatalWarnings: missingFatals(r.missing) };
  return { kind, headers, rowCount: r.shippingBillRows.length, shippingBillRows: r.shippingBillRows, warnings: msgsOf(r.rowIssues), ...(r.rowIssues.length > 0 ? { fatalWarnings: r.rowIssues } : {}) };
}
export function parseDouyinCsvText(text: string, fileName?: string): ParsedDouyinCsvBundle {
  try { return parseDouyinTable(parseCsvText(text), fileName); }
  catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: "unknown", headers: [], rowCount: 0, warnings: [msg], fatalWarnings: singleFatal("parse_error", msg) };
  }
}
const CODE_LEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15] as const;
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258] as const;
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0] as const;
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577] as const;
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13] as const;
interface CanonicalHuffman { counts: Int32Array; symbols: Int32Array }
function buildCanonicalHuffman(lengths: Uint8Array, start: number, count: number): CanonicalHuffman {
  const counts = new Int32Array(16), offsets = new Int32Array(16);
  for (let i = 0; i < count; i++) { const l = lengths[start + i]!; if (l > 15) throw new Error("无效的 .xlsx DEFLATE 编码长度"); counts[l] = counts[l]! + 1; }
  let sum = 0;
  for (let b = 1; b <= 15; b++) { offsets[b] = sum; sum += counts[b]!; }
  const symbols = new Int32Array(sum);
  for (let sym = 0; sym < count; sym++) { const l = lengths[start + sym]!; if (l > 0) symbols[offsets[l]!++] = sym; }
  return { counts, symbols };
}
const FIXED_LIT_TABLE = (() => {
  const l = new Uint8Array(288);
  l.fill(8, 0, 144); l.fill(9, 144, 256); l.fill(7, 256, 280); l.fill(8, 280, 288);
  return buildCanonicalHuffman(l, 0, 288);
})();
const FIXED_DIST_TABLE = buildCanonicalHuffman(new Uint8Array(32).fill(5), 0, 32);
function inflateRawPure(src: Uint8Array, maxBytes: number): Uint8Array {
  let bytePos = 0, bitBuf = 0, bitLen = 0, outLen = 0;
  let out = new Uint8Array(Math.min(maxBytes, Math.max(4096, src.byteLength * 4)));
  const ensureOut = (extra: number) => {
    const needed = outLen + extra;
    if (needed > maxBytes) throw new Error(`解压后 .xlsx 内容累计超过 ${MAX_XLSX_MB}MB 限制`);
    if (needed <= out.byteLength) return;
    let cap = out.byteLength * 2;
    while (cap < needed) cap *= 2;
    const grown = new Uint8Array(Math.min(maxBytes, cap));
    grown.set(out.subarray(0, outLen));
    out = grown;
  };
  const readBits = (n: number): number => {
    while (bitLen < n) {
      if (bytePos >= src.byteLength) throw new Error("无效的 .xlsx DEFLATE 数据流（提前结束）");
      bitBuf |= src[bytePos++]! << bitLen; bitLen += 8;
    }
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n; bitLen -= n;
    return val;
  };
  const readAlignedByte = (): number => {
    if (bitLen >= 8) { const b = bitBuf & 0xff; bitBuf >>>= 8; bitLen -= 8; return b; }
    if (bytePos >= src.byteLength) throw new Error("无效的 .xlsx DEFLATE 存储块（提前结束）");
    return src[bytePos++]!;
  };
  const decodeSym = (table: CanonicalHuffman): number => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len <= 15; len++) {
      code |= readBits(1);
      const count = table.counts[len]!;
      if (code - count < first) return table.symbols[index + (code - first)]!;
      index += count; first = (first + count) << 1; code <<= 1;
    }
    throw new Error("无效的 .xlsx DEFLATE Huffman 符号");
  };

  for (;;) {
    const isFinal = readBits(1), blockType = readBits(2);
    if (blockType === 0) {
      const skip = bitLen & 7;
      if (skip > 0) { bitBuf >>>= skip; bitLen -= skip; }
      const len = readAlignedByte() | (readAlignedByte() << 8), nlen = readAlignedByte() | (readAlignedByte() << 8);
      if (((len ^ nlen) & 0xffff) !== 0xffff) throw new Error("无效的 .xlsx DEFLATE 存储块校验");
      ensureOut(len);
      for (let i = 0; i < len; i++) out[outLen++] = readAlignedByte();
    } else if (blockType === 1 || blockType === 2) {
      let litTable = FIXED_LIT_TABLE, distTable = FIXED_DIST_TABLE;
      if (blockType === 2) {
        const hlit = readBits(5) + 257, hdist = readBits(5) + 1, hclen = readBits(4) + 4, clLens = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) clLens[CODE_LEN_ORDER[i]!] = readBits(3);
        const clTable = buildCanonicalHuffman(clLens, 0, 19), total = hlit + hdist, allLens = new Uint8Array(total);
        for (let idx = 0; idx < total; ) {
          const sym = decodeSym(clTable);
          if (sym < 16) allLens[idx++] = sym;
          else if (sym === 16) {
            if (idx === 0) throw new Error("无效的 .xlsx DEFLATE 重复长度");
            const rep = readBits(2) + 3, prev = allLens[idx - 1]!;
            for (let r = 0; r < rep && idx < total; r++) allLens[idx++] = prev;
          } else if (sym === 17) idx = Math.min(total, idx + readBits(3) + 3);
          else if (sym === 18) idx = Math.min(total, idx + readBits(7) + 11);
          else throw new Error("无效的 .xlsx DEFLATE 长度表符号");
        }
        litTable = buildCanonicalHuffman(allLens, 0, hlit);
        distTable = buildCanonicalHuffman(allLens, hlit, hdist);
      }
      for (;;) {
        const sym = decodeSym(litTable);
        if (sym < 256) { ensureOut(1); out[outLen++] = sym; }
        else if (sym === 256) break;
        else {
          const li = sym - 257;
          if (li < 0 || li >= LEN_BASE.length) throw new Error("无效的 .xlsx DEFLATE 长度码");
          const length = LEN_BASE[li]! + (LEN_EXTRA[li]! > 0 ? readBits(LEN_EXTRA[li]!) : 0);
          const di = decodeSym(distTable);
          if (di < 0 || di >= DIST_BASE.length) throw new Error("无效的 .xlsx DEFLATE 距离码");
          const dist = DIST_BASE[di]! + (DIST_EXTRA[di]! > 0 ? readBits(DIST_EXTRA[di]!) : 0);
          if (dist > outLen) throw new Error("无效的 .xlsx DEFLATE 回溯距离越界");
          ensureOut(length);
          for (let k = 0; k < length; k++) { out[outLen] = out[outLen - dist]!; outLen++; }
        }
      }
    } else throw new Error(`无效的 .xlsx DEFLATE 块类型：${blockType}`);
    if (isFinal) break;
  }
  return out.subarray(0, outLen);
}
const unescapeXmlText = (s: string): string =>
  s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (raw, ent: string) => {
    if (ent in XML_ENTITIES) return XML_ENTITIES[ent]!;
    if (ent[0] === "#") {
      const hex = ent[1] === "x" || ent[1] === "X";
      const cp = Number.parseInt(ent.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : raw;
    }
    return raw;
  });
const extractXmlRunsText = (xml: string): string =>
  [...xml.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, "").matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => unescapeXmlText(m[1]!)).join("");
function parseWorksheetXml(xml: string, sharedStrings: readonly string[]): string[][] {
  const rows: string[][] = [];
  for (const rm of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    if (!rm[1]) continue;
    const cells: string[] = [];
    let nextCol = 0;
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1] ?? "", inner = cm[2] ?? "", refM = /\br="([A-Z]+)\d+"/.exec(attrs);
      let colIdx = nextCol;
      if (refM) { colIdx = 0; for (let i = 0; i < refM[1]!.length; i++) colIdx = colIdx * 26 + (refM[1]!.charCodeAt(i) - 64); colIdx -= 1; }
      if (colIdx < 0 || colIdx > 1024) { nextCol = Math.min(colIdx + 1, 1025); continue; }
      nextCol = colIdx + 1;
      const cellType = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? "";
      let val = "";
      if (inner) {
        if (cellType === "inlineStr") val = extractXmlRunsText(inner);
        else {
          const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
          val = cellType === "s" ? (sharedStrings[vm ? Number(vm[1]!.trim()) : -1] ?? "") : (vm ? unescapeXmlText(vm[1]!) : "");
        }
      }
      while (cells.length < colIdx) cells.push("");
      cells[colIdx] = val;
    }
    if (cells.some((c) => String(c ?? "").trim())) rows.push(cells);
  }
  return rows;
}
interface ZipBudget {
  remainingBytes: number;
}
const MAX_NESTED_ZIP_DEPTH = 2;

interface ZipDirEntry {
  name: string;
  method: number;
  rawSlice: Uint8Array;
}
function listZipDirectoryEntries(
  u8: Uint8Array,
  opts?: { xlOnly?: boolean; allowTxt?: boolean },
): ZipDirEntry[] {
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const u16 = (o: number) => view.getUint16(o, true), u32 = (o: number) => view.getUint32(o, true);
  let eocd = -1;
  for (let i = u8.byteLength - 22, min = Math.max(0, u8.byteLength - 65557); i >= min; i--) if (u32(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("无效的 .xlsx 文件（未找到 ZIP 中央目录结束标记）");
  const cdSize = u32(eocd + 12), cdOffset = u32(eocd + 16);
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error("暂不支持 ZIP64 格式 .xlsx 文件");
  if (cdOffset + cdSize > u8.byteLength) throw new Error("无效的 .xlsx 文件（ZIP 中央目录越界）");

  const dec = new TextDecoder("utf-8"), entries: ZipDirEntry[] = [];
  let pos = cdOffset;
  while (pos + 46 <= cdOffset + cdSize && pos + 46 <= u8.byteLength && u32(pos) === 0x02014b50) {
    const flags = u16(pos + 8), method = u16(pos + 10), compSize = u32(pos + 20), uncompSize = u32(pos + 24), nameLen = u16(pos + 28), localOff = u32(pos + 42);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff) throw new Error("暂不支持 ZIP64 格式 .xlsx 文件");
    if (pos + 46 + nameLen > u8.byteLength) throw new Error("无效的 .xlsx 文件（ZIP 文件名越界）");
    const name = dec.decode(u8.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + u16(pos + 30) + u16(pos + 32);
    const lowerName = name.toLowerCase();
    if (name.endsWith("/") || name.startsWith("__MACOSX/") || /(?:^|\/)\./.test(name)) continue;
    if (opts?.xlOnly ? !name.startsWith("xl/") : (!name.startsWith("xl/") && !lowerName.endsWith(".csv") && !lowerName.endsWith(".xlsx") && !(opts?.allowTxt && lowerName.endsWith(".txt")))) continue;
    if ((flags & 0x0001) !== 0) throw new Error("检测到加密压缩包，暂不支持自动解压，请人工输入密码解压后导入");
    if (method !== 0 && method !== 8) throw new Error(`不支持的 .xlsx ZIP 压缩方式：${method}`);
    if (localOff + 30 > u8.byteLength || u32(localOff) !== 0x04034b50) throw new Error("无效的 .xlsx 文件（本地文件头损坏或越界）");
    const dataStart = localOff + 30 + u16(localOff + 26) + u16(localOff + 28);
    if (dataStart < localOff + 30 || dataStart + compSize > u8.byteLength) throw new Error("无效的 .xlsx 文件（ZIP 数据区越界）");
    entries.push({ name, method, rawSlice: u8.subarray(dataStart, dataStart + compSize) });
  }
  return entries;
}
function consumeZipBudget(budget: ZipBudget, method: number, bytesLen: number): void {
  if (bytesLen > budget.remainingBytes) {
    throw new Error(`${method === 0 ? "未压缩" : "解压后"} .xlsx 内容累计超过 ${MAX_XLSX_MB}MB 限制`);
  }
  budget.remainingBytes -= bytesLen;
}
async function inflateRawWithBudgetAsync(src: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "function") return inflateRawPure(src, maxBytes);
  const copy = new Uint8Array(src.byteLength);
  copy.set(src);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("zip budget exceeded").catch((err: unknown) => {
          console.warn("[csvParsers] cancel reader failed:", err instanceof Error ? err.message : String(err));
        });
        throw new Error(`解压后 .xlsx 内容累计超过 ${MAX_XLSX_MB}MB 限制`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}
async function readZipEntriesAsync(
  u8: Uint8Array,
  budget: ZipBudget,
  opts?: { xlOnly?: boolean; allowTxt?: boolean },
): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  for (const entry of listZipDirectoryEntries(u8, opts)) {
    const remaining = Math.max(0, budget.remainingBytes);
    if (entry.method === 0 && entry.rawSlice.byteLength > remaining) {
      throw new Error(`未压缩 .xlsx 内容累计超过 ${MAX_XLSX_MB}MB 限制`);
    }
    const bytes = entry.method === 0
      ? entry.rawSlice
      : await inflateRawWithBudgetAsync(entry.rawSlice, remaining);
    consumeZipBudget(budget, entry.method, bytes.byteLength);
    files.set(entry.name, bytes);
  }
  return files;
}
function readZipEntriesSync(
  u8: Uint8Array,
  inflateRaw?: (buf: Uint8Array, maxBytes?: number) => Uint8Array,
  budget?: ZipBudget,
  opts?: { xlOnly?: boolean; allowTxt?: boolean },
): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  const sharedBudget = budget ?? { remainingBytes: MAX_XLSX_INFLATE_BYTES };
  for (const entry of listZipDirectoryEntries(u8, opts)) {
    const remaining = Math.max(0, sharedBudget.remainingBytes);
    if (entry.method === 0 && entry.rawSlice.byteLength > remaining) {
      throw new Error(`未压缩 .xlsx 内容累计超过 ${MAX_XLSX_MB}MB 限制`);
    }
    const bytes = entry.method === 0
      ? entry.rawSlice
      : (inflateRaw ? inflateRaw(entry.rawSlice, remaining > 0 ? remaining : 1) : inflateRawPure(entry.rawSlice, remaining));
    consumeZipBudget(sharedBudget, entry.method, bytes.byteLength);
    files.set(entry.name, bytes);
  }
  return files;
}
function decodeCsvBytes(bytes: Uint8Array): { text: string; hadReplacement: boolean } {
  if (bytes.byteLength >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      const text = new TextDecoder("utf-16le").decode(bytes).replace(/^\uFEFF/, "");
      return { text, hadReplacement: text.includes("\uFFFD") };
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      const text = new TextDecoder("utf-16be").decode(bytes).replace(/^\uFEFF/, "");
      return { text, hadReplacement: text.includes("\uFFFD") };
    }
  }
  const decodeErrors: string[] = [];
  for (const enc of ["utf-8", "gb18030"] as const) {
    try {
      return { text: new TextDecoder(enc, { fatal: true }).decode(bytes).replace(/^\uFEFF/, ""), hadReplacement: false };
    } catch (err) {
      decodeErrors.push(`${enc}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  try {
    const text = new TextDecoder("gb18030").decode(bytes).replace(/^\uFEFF/, "");
    return { text, hadReplacement: text.includes("\uFFFD") };
  } catch (err) {
    console.warn("[csvParsers] gb18030 fallback failed:", err, decodeErrors);
    const text = new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
    return { text, hadReplacement: text.includes("\uFFFD") };
  }
}
export function decodeCsvText(bytes: BinarySpreadsheetInput): string {
  return decodeCsvBytes(toUint8(bytes)).text;
}
function mergeTableShards(tables: ReadonlyArray<string[][]>): string[][] {
  const merged: string[][] = [];
  let headerSig = "";
  const rowSig = (r: readonly string[]) => r.map(cleanCell).join("\u001f");
  for (const tbl of tables) {
    if (tbl.length === 0) continue;
    if (merged.length === 0) { headerSig = rowSig(tbl[0]!); merged.push(...tbl); continue; }
    const startIdx = rowSig(tbl[0]!) === headerSig ? 1 : 0;
    for (let i = startIdx; i < tbl.length; i++) merged.push(tbl[i]!);
  }
  return merged;
}
function parseXlsxFromEntries(files: ReadonlyMap<string, Uint8Array>): string[][] {
  const dec = new TextDecoder("utf-8"), ssBytes = files.get("xl/sharedStrings.xml");
  const ss = ssBytes ? [...dec.decode(ssBytes).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => extractXmlRunsText(m[1]!)) : [];
  const sheetNum = (k: string) => Number(/sheet(\d+)\.xml$/i.exec(k)?.[1] ?? 0);
  const sheetKeys = [...files.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)).sort((a, b) => sheetNum(a) - sheetNum(b));
  if (sheetKeys.length === 0) throw new Error("未在 .xlsx 中找到工作表 xl/worksheets/sheet1.xml");
  return mergeTableShards(sheetKeys.map((sk) => parseWorksheetXml(dec.decode(files.get(sk)!), ss)));
}
async function parseXlsxBytesInternal(
  u8: Uint8Array,
  budget: ZipBudget,
  depth: number,
): Promise<string[][]> {
  if (depth > MAX_NESTED_ZIP_DEPTH) {
    throw new Error(`压缩包嵌套层级超过 ${MAX_NESTED_ZIP_DEPTH} 层限制，按 Fail-Closed 拦截`);
  }
  return parseXlsxFromEntries(await readZipEntriesAsync(u8, budget, { xlOnly: true }));
}
export async function parseXlsxBytes(bytes: BinarySpreadsheetInput): Promise<string[][]> {
  return parseXlsxBytesInternal(toUint8(bytes), { remainingBytes: MAX_XLSX_INFLATE_BYTES }, 0);
}
async function parseSpreadsheetBytesInternal(
  u8: Uint8Array,
  budget: ZipBudget,
  depth: number,
): Promise<string[][]> {
  if (!(u8.byteLength >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04)) {
    return parseCsvText(decodeCsvBytes(u8).text);
  }
  if (depth > MAX_NESTED_ZIP_DEPTH) {
    throw new Error(`压缩包嵌套层级超过 ${MAX_NESTED_ZIP_DEPTH} 层限制，按 Fail-Closed 拦截`);
  }
  const files = await readZipEntriesAsync(u8, budget, { allowTxt: true });
  if ([...files.keys()].some((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))) return parseXlsxFromEntries(files);
  const shardKeys = [...files.keys()].filter((k) => /\.(?:csv|xlsx|txt)$/i.test(k)).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (shardKeys.length === 0) throw new Error("压缩包内未找到可解析的 .csv / .xlsx / .txt 表格文件");
  const tables: string[][][] = [];
  for (const k of shardKeys) {
    const data = files.get(k);
    if (!data) continue;
    const isSubZip = data.byteLength >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
    tables.push(isSubZip ? await parseXlsxBytesInternal(data, budget, depth + 1) : parseCsvText(decodeCsvBytes(data).text));
  }
  return mergeTableShards(tables);
}
export async function parseSpreadsheetBytes(bytes: BinarySpreadsheetInput): Promise<string[][]> {
  return parseSpreadsheetBytesInternal(toUint8(bytes), { remainingBytes: MAX_XLSX_INFLATE_BYTES }, 0);
}
function parseDecodedCsvBytes(bytes: Uint8Array, fileName?: string): ParsedDouyinCsvBundle {
  const decoded = decodeCsvBytes(bytes);
  const parsed = parseDouyinCsvText(decoded.text, fileName);
  if (decoded.hadReplacement) {
    const corruptedHeader = parsed.headers.some((h) => h.includes("\uFFFD"));
    const corruptedKey = (parsed.orderRows ?? []).some((r) => r.externalOrderId.includes("\uFFFD") || r.skuCode.includes("\uFFFD"))
      || (parsed.refundRows ?? []).some((r) => r.externalOrderId.includes("\uFFFD"))
      || (parsed.logisticsRows ?? []).some((r) => r.trackingNo.includes("\uFFFD") || r.externalOrderId.includes("\uFFFD"))
      || (parsed.shippingBillRows ?? []).some((r) => r.trackingNo.includes("\uFFFD"));
    if (corruptedHeader || corruptedKey) {
      const msg = "文件解码后在表头或关键编号列出现乱码字符（U+FFFD），按 Fail-Closed 拦截";
      return {
        kind: "unknown", headers: parsed.headers, rowCount: 0, warnings: [...parsed.warnings, msg],
        fatalWarnings: [...(parsed.fatalWarnings ?? []), { code: "corrupted_encoding", message: msg }],
      };
    }
    parsed.warnings.push("文件含少量异常字节，已按 GB18030 容错解码，请核对备注/姓名生僻字");
  }
  return parsed;
}
function parseDouyinSpreadsheetBufferInternal(
  input: Uint8Array,
  fileName: string | undefined,
  inflateRaw: ((buf: Uint8Array, maxBytes?: number) => Uint8Array) | undefined,
  budget: ZipBudget,
  depth: number,
): ParsedDouyinCsvBundle {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!(u8.byteLength >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04)) {
    return parseDecodedCsvBytes(u8, fileName);
  }
  try {
    if (depth > MAX_NESTED_ZIP_DEPTH) {
      throw new Error(`压缩包嵌套层级超过 ${MAX_NESTED_ZIP_DEPTH} 层限制，按 Fail-Closed 拦截`);
    }
    const files = readZipEntriesSync(u8, inflateRaw, budget), sheetNum = (k: string) => Number(/sheet(\d+)\.xml$/i.exec(k)?.[1] ?? 0);
    const sheetKeys = [...files.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)).sort((a, b) => sheetNum(a) - sheetNum(b));
    const mergeParsedBundles = (bundles: ParsedDouyinCsvBundle[], labels: string[], scopeLabel: string): ParsedDouyinCsvBundle => {
      if (bundles.length === 1) return bundles[0]!;
      const badIdx = bundles.findIndex((b) => b.kind === "unknown");
      if (badIdx >= 0) {
        const badName = labels[badIdx]!;
        const badBundle = bundles[badIdx]!;
        const msg = `${scopeLabel}「${badName}」无法识别（按 Fail-Closed 拦截）：${badBundle.warnings.join("；") || "表头未匹配"}`;
        const badFatals = badBundle.fatalWarnings?.length
          ? badBundle.fatalWarnings.map((f, i) => ({ code: f.code, message: i === 0 ? msg : `[${badName}] ${f.message}` }))
          : singleFatal("unrecognized_header", msg);
        return { kind: "unknown", headers: [], rowCount: 0, warnings: [msg], fatalWarnings: badFatals };
      }
      const kinds = new Set(bundles.map((b) => b.kind));
      if (kinds.size > 1) {
        const msg = `${scopeLabel}混杂多种报表类型（${[...kinds].join(" / ")}），按 Fail-Closed 拦截，请分别整理后导入`;
        return { kind: "unknown", headers: [], rowCount: 0, warnings: [msg], fatalWarnings: singleFatal("mixed_report_kinds", msg) };
      }
      const kind = bundles[0]!.kind;
      const warnings = bundles.flatMap((b, i) => b.warnings.map((w) => `[${labels[i]}] ${w}`));
      const fatalWarnings = bundles.flatMap((b, i) => (b.fatalWarnings ?? []).map((f) => ({ code: f.code, message: `[${labels[i]}] ${f.message}` })));
      const fatalOpt = fatalWarnings.length > 0 ? { fatalWarnings } : {};
      const rowCount = bundles.reduce((s, b) => s + b.rowCount, 0);
      if (kind === "orders") return { kind, headers: bundles[0]!.headers, rowCount, orderRows: bundles.flatMap((b) => b.orderRows ?? []), warnings, ...fatalOpt };
      if (kind === "refunds") {
        const refundRows = bundles.flatMap((b) => b.refundRows ?? []);
        const activeDirect = new Set(refundRows.map((r) => r.externalOrderId));
        const activeAll = new Set(refundRows.flatMap((r) => [r.externalOrderId, r.parentExternalOrderId].filter((x): x is string => Boolean(x))));
        const closedEntryByKey = new Map<string, ParsedClosedRefundEntry>();
        for (const b of bundles) {
          const entries: ParsedClosedRefundEntry[] = b.closedRefundEntries?.length
            ? b.closedRefundEntries
            : (b.closedRefundExternalIds ?? []).map((externalOrderId) => ({ externalOrderId }));
          for (const e of entries) {
            if (activeAll.has(e.externalOrderId) || activeDirect.has(e.externalOrderId)) continue;
            if (e.parentExternalOrderId && activeDirect.has(e.parentExternalOrderId)) continue;
            const key = `${e.externalOrderId}|${e.parentExternalOrderId ?? ""}`;
            if (!closedEntryByKey.has(key)) closedEntryByKey.set(key, e);
          }
        }
        const closedRefundEntries = [...closedEntryByKey.values()];
        const closedIds = [...new Set(closedRefundEntries.map((e) => e.externalOrderId))];
        return { kind, headers: bundles[0]!.headers, rowCount, refundRows, ...(closedIds.length ? { closedRefundExternalIds: closedIds, closedRefundEntries } : {}), warnings, ...fatalOpt };
      }
      if (kind === "logistics") {
        const byKey = new Map<string, ParsedDouyinLogisticsCsvRow>();
        for (const row of bundles.flatMap((b) => b.logisticsRows ?? [])) mergeLogisticsIntoMap(byKey, row);
        return { kind, headers: bundles[0]!.headers, rowCount, logisticsRows: [...byKey.values()], warnings, ...fatalOpt };
      }
      return { kind, headers: bundles[0]!.headers, rowCount, shippingBillRows: bundles.flatMap((b) => b.shippingBillRows ?? []), warnings, ...fatalOpt };
    };
    if (sheetKeys.length > 0) {
      const dec = new TextDecoder("utf-8"), ssBytes = files.get("xl/sharedStrings.xml");
      const ss = ssBytes ? [...dec.decode(ssBytes).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => extractXmlRunsText(m[1]!)) : [];
      const nonEmptyTables: Array<{ label: string; table: string[][] }> = [];
      for (const sk of sheetKeys) {
        const tbl = parseWorksheetXml(dec.decode(files.get(sk)!), ss);
        if (tbl.length > 0) nonEmptyTables.push({ label: sk.replace(/^xl\/worksheets\//i, ""), table: tbl });
      }
      if (nonEmptyTables.length === 0) return parseDouyinTable([], fileName);
      const sheetBundles = nonEmptyTables.map(({ label, table }) => parseDouyinTable(table, nonEmptyTables.length === 1 ? fileName : `${fileName ?? "xlsx"}:${label}`));
      return mergeParsedBundles(sheetBundles, nonEmptyTables.map((x) => x.label), "工作表");
    }
    const nestedKeys = [...files.keys()]
      .filter((k) => {
        const lk = k.toLowerCase();
        return !k.startsWith("__MACOSX/") && (lk.endsWith(".csv") || lk.endsWith(".xlsx"));
      })
      .sort((a, b) => a.localeCompare(b));
    if (nestedKeys.length === 0) {
      const msg = "未在 .xlsx 压缩包中找到工作表 xl/worksheets/sheet1.xml 或 CSV/XLSX 文件";
      return { kind: "unknown", headers: [], rowCount: 0, warnings: [msg], fatalWarnings: singleFatal("missing_worksheet", msg) };
    }
    const bundles: ParsedDouyinCsvBundle[] = nestedKeys.map((k) => {
      const bytes = files.get(k)!;
      return k.toLowerCase().endsWith(".xlsx")
        ? parseDouyinSpreadsheetBufferInternal(bytes, k, inflateRaw, budget, depth + 1)
        : parseDecodedCsvBytes(bytes, nestedKeys.length === 1 ? (fileName ?? k) : k);
    });
    return mergeParsedBundles(bundles, nestedKeys, "压缩包内文件");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: "unknown", headers: [], rowCount: 0, warnings: [msg], fatalWarnings: singleFatal("parse_error", msg) };
  }
}
export function parseDouyinSpreadsheetBuffer(
  input: Uint8Array,
  fileName?: string,
  inflateRaw?: (buf: Uint8Array, maxBytes?: number) => Uint8Array,
): ParsedDouyinCsvBundle {
  return parseDouyinSpreadsheetBufferInternal(input, fileName, inflateRaw, { remainingBytes: MAX_XLSX_INFLATE_BYTES }, 0);
}
