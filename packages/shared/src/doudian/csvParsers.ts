import { extractDoudianOrderTags } from "./extractors.ts";

export type DetectedDouyinCsvKind = "orders" | "refunds" | "logistics" | "shipping_bills" | "unknown";

export interface ParsedDouyinOrderCsvRow {
  externalOrderId: string;
  parentExternalOrderId?: string;
  skuCode: string;
  qty: number;
  paidFen: number;
  province: string;
  city: string;
  maskedName: string;
  maskedPhone: string;
  promisedShipDeadlineAt?: number;
  buyerNote?: string;
  doudianRiskTags?: string[];
  trackingNo?: string;
}

export interface ParsedDouyinRefundCsvRow {
  externalOrderId: string;
  parentExternalOrderId?: string;
  refundStatus: "refunding" | "refunded";
  stage?: "pending_review" | "confirmed";
  returnTrackingNo?: string;
  reason?: string;
}

export interface ParsedDouyinLogisticsCsvRow {
  externalOrderId: string;
  parentExternalOrderId?: string;
  trackingNo: string;
  carrierCode?: string;
  pickedUpAtMs?: number;
  signedAtMs?: number;
  anomalyTypes?: string[];
}

export interface ParsedDouyinShippingBillCsvRow {
  trackingNo: string;
  totalCostFen: number;
  billKey?: string;
}

export interface ParsedDouyinCsvBundle {
  kind: DetectedDouyinCsvKind;
  headers: string[];
  rowCount: number;
  orderRows?: ParsedDouyinOrderCsvRow[];
  refundRows?: ParsedDouyinRefundCsvRow[];
  closedRefundExternalIds?: string[];
  logisticsRows?: ParsedDouyinLogisticsCsvRow[];
  shippingBillRows?: ParsedDouyinShippingBillCsvRow[];
  warnings: string[];
}

const ORDER_COLUMNS: Record<string, readonly string[]> = {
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
  promisedShipDeadlineAt: ["承诺发货时间", "最晚发货时间", "应发货时间"],
  buyerNote: ["买家留言", "买家备注"],
  doudianRiskTags: ["订单标签", "风险标签", "标签"],
};

const REFUND_COLUMNS: Record<string, readonly string[]> = {
  externalOrderId: ["子订单编号", "子订单号", "订单编号", "订单号", "商品单号"],
  parentExternalOrderId: ["主订单编号", "父订单编号", "主订单号"],
  refundStatus: ["售后状态", "退款状态"],
  returnTrackingNo: ["退货物流单号", "退货快递单号", "退回物流单号", "退货运单号"],
  reason: ["售后原因", "退款原因", "申请原因"],
};

const EXPLICIT_AFTERSALE_ID_ALIASES: readonly string[] = [
  "售后单号",
  "售后单编号",
  "售后服务单号",
  "售后编号",
];

const SUMMARY_ROW_LABEL_RE = /^(?:合计|总计|小计|汇总)[:：]?$/;

const PARCEL_CENTER_COLUMNS: Record<string, readonly string[]> = {
  trackingNo: ["运单号", "快递单号", "物流单号"],
  externalOrderId: ["子订单编号", "子订单号", "订单编号", "订单号"],
  parentExternalOrderId: ["主订单编号", "父订单编号"],
  carrierCode: ["物流商", "快递公司", "物流公司"],
  // IRON RULE: Only map true courier pickup time, never `发货时间` or `包裹状态=已发货`
  pickedUpAt: ["揽件时间", "揽收时间"],
  signedAt: ["签收时间"],
  anomalyType: ["当前异常类型", "异常类型"],
};

const SHIPPING_BILL_COLUMNS: Record<string, readonly string[]> = {
  trackingNo: ["运单号", "快递单号", "物流单号"],
  amountYuan: ["结算金额(元)", "结算金额（元）", "结算金额", "金额(元)", "金额（元）"],
  billId: ["账单编号", "流水号", "计费流水号", "账单ID"],
  feeType: ["费用项", "费用类型", "收费项目"],
  billTime: ["计费时间", "结算时间", "账单时间"],
};

const CARRIER_NAME_TO_CODE: Record<string, string> = {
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

const YUAN_EXACT_RE = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/;
const YUAN_FLOAT_RE = /^[+-]?\d+\.\d+$/;
const AFTERSALE_INTERVENTION_RE = /(待平台处理|待平台介入|平台介入中|客服介入中|仲裁中)/;
const AFTERSALE_COUNTDOWN_PAREN_RE = /[（(][^（）()]{0,48}(?:自动关闭|超时|剩余|天后|小时后|分钟后|秒后)[^（）()]{0,48}[）)]/g;
const AFTERSALE_CLOSED_SUCCESS_RE = /(?:撤销|撤回|取消申请|关闭|拒绝|驳回)\s*(?:成功|完成)/;
const AFTERSALE_DONE_CELL_RE = /(?:退款成功|售后完成|已退款|退货退款成功|仅退款成功|退货成功|售后成功|退款完成|成功|完成)/;
const AFTERSALE_EXPLICIT_ACTIVE_CELL_RE =
  /(?:待商家|等待商家|待平台|待买家|等待买家|待退货|待收货|待修改|修改申请|退款中|退货中|处理中|售后中|换货中|补发中|退款申请中|退货申请中|补寄|维修|上门取件|待取件|协商|待仲裁|仲裁|拦截中|退款失败)/;
const AFTERSALE_CLOSED_CELL_RE = /关闭|撤销|撤回|取消|驳回|审核不通过|平台(?:已)?拒绝/;
const AFTERSALE_MERCHANT_REJECTED_RE = /拒绝/;
const AFTERSALE_FALLBACK_ACTIVE_CELL_RE = /申请|退货/;
const AFTERSALE_CONFIRMED_REFUNDING_RE =
  /(?:待平台|平台介入|客服介入|仲裁|待买家退货|等待买家退货|待买家寄回|待商家收货|等待商家收货|待退货|待收货|退货中|已同意)/;
const AFTERSALE_PENDING_REVIEW_RE = /(?:待商家|等待商家|申请|待审核|待处理|待修改|待买家修改|等待买家修改|修改申请)/;

const RPH_RE = /<rPh\b[^>]*>[\s\S]*?<\/rPh>/g;
const XML_T_RE = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const MAX_XLSX_MB = 50;
const MAX_XLSX_INFLATE_BYTES = MAX_XLSX_MB * 1024 * 1024;
const MAX_XLSX_COL_INDEX = 1024;

function cleanCell(v: unknown): string {
  return String(v ?? "").trim().replace(/^="?(.*?)"?$/s, "$1").replace(/\t/g, "").trim();
}

function isBadOrderId(id: string): boolean {
  const s = String(id ?? "").trim();
  if (!s) return true;
  if (/\de[+-]?\d+$/i.test(s) || /e\+/i.test(s)) return true;
  if (/^\d{14,15}0{4,}$/.test(s)) return true;
  return false;
}

function parseYuanToFen(raw: unknown, allowSigned: boolean): number {
  const s = cleanCell(raw).replace(/[¥￥,，\s]/g, "");
  if (!s || (!allowSigned && (s[0] === "+" || s[0] === "-"))) return Number.NaN;
  const exact = YUAN_EXACT_RE.exec(s);
  if (exact) {
    const fen = (exact[1] === "-" ? -1 : 1) * (Number(exact[2]) * 100 + Number((exact[3] ?? "").padEnd(2, "0")));
    return Number.isSafeInteger(fen) ? fen || 0 : Number.NaN;
  }
  if (!YUAN_FLOAT_RE.test(s)) return Number.NaN;
  const num = Number(s);
  if (!Number.isFinite(num) || (!allowSigned && num < 0)) return Number.NaN;
  const scaled = num * 100;
  const rounded = Math.round(scaled);
  return Number.isSafeInteger(rounded) && Math.abs(scaled - rounded) < 1e-6 ? rounded || 0 : Number.NaN;
}

function normalizeCsvCarrierCode(raw: unknown): string | undefined {
  const s = cleanCell(raw);
  return s ? (CARRIER_NAME_TO_CODE[s] ?? s) : undefined;
}

/** Parses CST (UTC+8) datetime string or Excel serial date into UTC epoch ms (`undefined` if blank, `NaN` if malformed). */
function parseCsvCstDateTimeMs(raw: unknown): number | undefined {
  const s = cleanCell(raw);
  if (!s || s === "-" || s === "--") return undefined;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const serial = Number(s);
    return Number.isFinite(serial) && serial > 40000 && serial < 60000
      ? Math.round((serial - 25569) * 86400 * 1000) - 8 * 3600 * 1000
      : Number.NaN;
  }
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(s);
  if (!m) return Number.NaN;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4] ?? 0);
  const mm = Number(m[5] ?? 0);
  const ss = Number(m[6] ?? 0);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return Number.NaN;
  const utcWall = Date.UTC(y, mo - 1, d, hh, mm, ss);
  const dt = new Date(utcWall);
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== mo - 1 ||
    dt.getUTCDate() !== d ||
    dt.getUTCHours() !== hh ||
    dt.getUTCMinutes() !== mm ||
    dt.getUTCSeconds() !== ss
  ) {
    return Number.NaN;
  }
  return utcWall - 8 * 3600 * 1000;
}

function resolveColumns(
  header: readonly string[],
  spec: Record<string, readonly string[]>,
  requiredKeys?: readonly string[],
): { idx: Record<string, number>; missing: string[] } {
  const idx: Record<string, number> = {};
  const missing: string[] = [];
  const normalized = header.map(cleanCell);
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
    else if (!requiredKeys || requiredKeys.includes(key)) {
      missing.push(`${key}（可用列名：${aliases.join("/")}）`);
    }
  }
  return { idx, missing };
}

function hasAnyHeader(normalized: readonly string[], aliases: readonly string[]): boolean {
  for (const alias of aliases) {
    if (normalized.includes(alias)) return true;
  }
  return false;
}

/** Auto-detects which of the 4 Doudian spreadsheet exports a header row belongs to. */
export function detectDouyinCsvKind(headers: readonly string[]): DetectedDouyinCsvKind {
  const normalized = headers.map(cleanCell).filter(Boolean);
  if (normalized.length === 0) return "unknown";

  const hasOrderId = hasAnyHeader(normalized, ORDER_COLUMNS.externalOrderId!) || hasAnyHeader(normalized, REFUND_COLUMNS.externalOrderId!);
  const hasSkuCode = hasAnyHeader(normalized, ORDER_COLUMNS.skuCode!);
  const hasQty = hasAnyHeader(normalized, ORDER_COLUMNS.qty!);
  const hasPaid = hasAnyHeader(normalized, ORDER_COLUMNS.paid!);
  const hasRefundStatus = hasAnyHeader(normalized, REFUND_COLUMNS.refundStatus!);
  const hasExplicitAftersaleId = hasAnyHeader(normalized, EXPLICIT_AFTERSALE_ID_ALIASES);
  const hasTrackingNo = hasAnyHeader(normalized, PARCEL_CENTER_COLUMNS.trackingNo!);
  const hasBillAmount = hasAnyHeader(normalized, SHIPPING_BILL_COLUMNS.amountYuan!);

  if (hasOrderId && hasRefundStatus && hasExplicitAftersaleId) return "refunds";
  if (hasOrderId && hasSkuCode && hasQty && hasPaid) return "orders";
  if (hasTrackingNo && hasBillAmount) return "shipping_bills";
  if (hasOrderId && hasRefundStatus) return "refunds";
  if (hasOrderId && hasTrackingNo) return "logistics";
  return "unknown";
}

function parseCsvTable(text: string): string[][] {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  const len = src.length;
  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;

  const pushRow = (): void => {
    for (let k = 0; k < row.length; k++) {
      if (row[k]!.trim()) {
        rows.push(row);
        break;
      }
    }
    row = [];
  };

  const scanToDelim = (): string => {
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
      let parts: string[] | null = null;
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

    if (i >= len) {
      pushRow();
      break;
    }
    const delim = src.charCodeAt(i);
    if (delim === 44) {
      if (++i === len) {
        row.push("");
        pushRow();
      }
    } else if (delim === 13 || delim === 10) {
      i += delim === 13 && i + 1 < len && src.charCodeAt(i + 1) === 10 ? 2 : 1;
      pushRow();
    }
  }
  return rows;
}

function classifyRefundCsvStatus(
  rawStatus: string,
): { kind: "active"; refundStatus: "refunding" | "refunded"; stage: "pending_review" | "confirmed" } | { kind: "closed" } | { kind: "unknown" } {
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
  if (AFTERSALE_MERCHANT_REJECTED_RE.test(scan)) {
    return { kind: "active", refundStatus: "refunding", stage: "pending_review" };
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

function isSummaryRow(cells: readonly string[]): boolean {
  for (let i = 0; i < cells.length; i++) {
    const val = cleanCell(cells[i]);
    if (!val) continue;
    return SUMMARY_ROW_LABEL_RE.test(val);
  }
  return false;
}

function parseDouyinTable(table: readonly (readonly string[])[], fileName?: string): ParsedDouyinCsvBundle {
  if (table.length === 0) {
    return {
      kind: "unknown",
      headers: [],
      rowCount: 0,
      warnings: [fileName ? `文件「${fileName}」内容为空` : "表格内容为空"],
    };
  }
  const maxHeaderScan = Math.min(table.length, 20);
  let headerRowIdx = 0;
  let headers = table[0]!.map(cleanCell);
  let kind = detectDouyinCsvKind(headers);
  if (kind === "unknown") {
    for (let r = 1; r < maxHeaderScan; r++) {
      const candidateHeaders = table[r]!.map(cleanCell);
      const candidateKind = detectDouyinCsvKind(candidateHeaders);
      if (candidateKind !== "unknown") {
        headerRowIdx = r;
        headers = candidateHeaders;
        kind = candidateKind;
        break;
      }
    }
  }
  const warnings: string[] = [];

  if (kind === "unknown") {
    return {
      kind: "unknown",
      headers,
      rowCount: Math.max(0, table.length - 1),
      warnings: [fileName ? `未能识别文件「${fileName}」的抖店表头类型` : "未能识别抖店 CSV/XLSX 表头类型"],
    };
  }

  if (kind === "orders") {
    const req = ["externalOrderId", "skuCode", "qty", "paid", "province", "city", "maskedName", "maskedPhone"];
    const { idx, missing } = resolveColumns(headers, ORDER_COLUMNS, req);
    if (missing.length > 0) {
      return { kind: "orders", headers, rowCount: 0, orderRows: [], warnings: missing.map((m) => `订单表缺少列：${m}`) };
    }
    const orderRows: ParsedDouyinOrderCsvRow[] = [];
    for (let i = headerRowIdx + 1; i < table.length; i++) {
      const cells = table[i]!;
      if (isSummaryRow(cells)) continue;
      const line = i + 1;
      const externalOrderId = cleanCell(cells[idx.externalOrderId!]);
      const parentExternalOrderId = idx.parentExternalOrderId !== undefined ? cleanCell(cells[idx.parentExternalOrderId]) : "";
      const skuCode = cleanCell(cells[idx.skuCode!]);
      const qty = Number(cleanCell(cells[idx.qty!]));
      const paidFen = parseYuanToFen(cells[idx.paid!], false);
      let rowValid = true;
      if (isBadOrderId(externalOrderId)) {
        warnings.push(`订单表第 ${line} 行订单号为空、疑似科学计数法或被 Excel 截断：${cells[idx.externalOrderId!] ?? ""}`);
        rowValid = false;
      }
      if (parentExternalOrderId && isBadOrderId(parentExternalOrderId)) {
        warnings.push(`订单表第 ${line} 行主订单号疑似科学计数法或被 Excel 截断：${cells[idx.parentExternalOrderId!] ?? ""}`);
        rowValid = false;
      }
      if (!skuCode) {
        warnings.push(`订单表第 ${line} 行商家编码为空`);
        rowValid = false;
      }
      if (!Number.isSafeInteger(qty) || qty <= 0) {
        warnings.push(`订单表第 ${line} 行数量非法：${cells[idx.qty!] ?? ""}`);
        rowValid = false;
      }
      if (!Number.isSafeInteger(paidFen) || paidFen < 0) {
        warnings.push(`订单表第 ${line} 行金额非法：${cells[idx.paid!] ?? ""}`);
        rowValid = false;
      }
      if (!rowValid) continue;

      const trackingNo = idx.trackingNo !== undefined ? cleanCell(cells[idx.trackingNo]) : "";
      const promisedRaw = idx.promisedShipDeadlineAt !== undefined ? parseCsvCstDateTimeMs(cells[idx.promisedShipDeadlineAt]) : undefined;
      const promisedShipDeadlineAt = typeof promisedRaw === "number" && Number.isFinite(promisedRaw) ? promisedRaw : undefined;
      const buyerNote = idx.buyerNote !== undefined ? cleanCell(cells[idx.buyerNote]) : "";
      const rawTagsCell = idx.doudianRiskTags !== undefined ? cleanCell(cells[idx.doudianRiskTags]) : "";
      const riskTags = rawTagsCell
        ? [...new Set([...rawTagsCell.split(/[,，、;|/]+/).map((t) => t.trim()).filter(Boolean), ...extractDoudianOrderTags(rawTagsCell)])]
        : [];

      orderRows.push({
        externalOrderId,
        ...(parentExternalOrderId && parentExternalOrderId !== externalOrderId ? { parentExternalOrderId } : {}),
        skuCode,
        qty,
        paidFen,
        province: cleanCell(cells[idx.province!]),
        city: cleanCell(cells[idx.city!]),
        maskedName: cleanCell(cells[idx.maskedName!]),
        maskedPhone: cleanCell(cells[idx.maskedPhone!]),
        ...(promisedShipDeadlineAt !== undefined ? { promisedShipDeadlineAt } : {}),
        ...(buyerNote ? { buyerNote } : {}),
        ...(riskTags.length > 0 ? { doudianRiskTags: riskTags } : {}),
        ...(trackingNo ? { trackingNo } : {}),
      });
    }
    return { kind: "orders", headers, rowCount: orderRows.length, orderRows, warnings };
  }

  if (kind === "refunds") {
    const { idx, missing } = resolveColumns(headers, REFUND_COLUMNS, ["externalOrderId", "refundStatus"]);
    if (missing.length > 0) {
      return { kind: "refunds", headers, rowCount: 0, refundRows: [], closedRefundExternalIds: [], warnings: missing.map((m) => `售后表缺少列：${m}`) };
    }
    const refundRows: ParsedDouyinRefundCsvRow[] = [];
    const closedSet = new Set<string>();
    const activeSet = new Set<string>();
    for (let i = headerRowIdx + 1; i < table.length; i++) {
      const cells = table[i]!;
      if (isSummaryRow(cells)) continue;
      const line = i + 1;
      const externalOrderId = cleanCell(cells[idx.externalOrderId!]);
      if (isBadOrderId(externalOrderId)) {
        warnings.push(`售后表第 ${line} 行订单号为空、疑似科学计数法或被 Excel 截断：${cells[idx.externalOrderId!] ?? ""}`);
        continue;
      }
      const parentExternalOrderId = idx.parentExternalOrderId !== undefined ? cleanCell(cells[idx.parentExternalOrderId]) : "";
      const status = cleanCell(cells[idx.refundStatus!]);
      const classified = classifyRefundCsvStatus(status);
      if (classified.kind === "closed") {
        closedSet.add(externalOrderId);
        continue;
      }
      if (classified.kind !== "active") {
        warnings.push(`售后表第 ${line} 行售后状态无法识别：${cells[idx.refundStatus!] ?? ""}`);
        continue;
      }
      activeSet.add(externalOrderId);
      const returnTrackingNo = idx.returnTrackingNo !== undefined ? cleanCell(cells[idx.returnTrackingNo]) : "";
      const reason = idx.reason !== undefined ? cleanCell(cells[idx.reason]) : "";
      refundRows.push({
        externalOrderId,
        ...(parentExternalOrderId && parentExternalOrderId !== externalOrderId ? { parentExternalOrderId } : {}),
        refundStatus: classified.refundStatus,
        stage: classified.stage,
        ...(returnTrackingNo ? { returnTrackingNo } : {}),
        ...(reason ? { reason } : {}),
      });
    }
    const closedRefundExternalIds = [...closedSet].filter((id) => !activeSet.has(id));
    return {
      kind: "refunds",
      headers,
      rowCount: refundRows.length,
      refundRows,
      ...(closedRefundExternalIds.length > 0 ? { closedRefundExternalIds } : {}),
      warnings,
    };
  }

  if (kind === "logistics") {
    const { idx, missing } = resolveColumns(headers, PARCEL_CENTER_COLUMNS, ["externalOrderId", "trackingNo"]);
    if (missing.length > 0) {
      return { kind: "logistics", headers, rowCount: 0, logisticsRows: [], warnings: missing.map((m) => `包裹中心表缺少必需列：${m}`) };
    }
    const byKey = new Map<string, ParsedDouyinLogisticsCsvRow>();
    for (let i = headerRowIdx + 1; i < table.length; i++) {
      const cells = table[i]!;
      if (isSummaryRow(cells)) continue;
      const line = i + 1;
      const externalOrderId = cleanCell(cells[idx.externalOrderId!]);
      const trackingNo = cleanCell(cells[idx.trackingNo!]);
      if (isBadOrderId(externalOrderId)) {
        warnings.push(`包裹中心表第 ${line} 行订单号为空或疑似科学计数法：${cells[idx.externalOrderId!] ?? ""}`);
        continue;
      }
      if (!trackingNo) {
        warnings.push(`包裹中心表第 ${line} 行运单号为空`);
        continue;
      }
      const parentExternalOrderId = idx.parentExternalOrderId !== undefined ? cleanCell(cells[idx.parentExternalOrderId]) : "";
      const carrierCode = idx.carrierCode !== undefined ? normalizeCsvCarrierCode(cells[idx.carrierCode]) : undefined;
      const pickedUpAtMs = idx.pickedUpAt !== undefined ? parseCsvCstDateTimeMs(cells[idx.pickedUpAt]) : undefined;
      const signedAtMs = idx.signedAt !== undefined ? parseCsvCstDateTimeMs(cells[idx.signedAt]) : undefined;
      if (Number.isNaN(pickedUpAtMs)) {
        warnings.push(`包裹中心表第 ${line} 行揽件时间格式非法：${cells[idx.pickedUpAt!] ?? ""}`);
        continue;
      }
      if (Number.isNaN(signedAtMs)) {
        warnings.push(`包裹中心表第 ${line} 行签收时间格式非法：${cells[idx.signedAt!] ?? ""}`);
        continue;
      }
      const anomaly = idx.anomalyType !== undefined ? cleanCell(cells[idx.anomalyType]) : "";
      const key = `${externalOrderId}::${trackingNo}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          externalOrderId,
          ...(parentExternalOrderId && parentExternalOrderId !== externalOrderId ? { parentExternalOrderId } : {}),
          trackingNo,
          ...(carrierCode ? { carrierCode } : {}),
          ...(pickedUpAtMs !== undefined ? { pickedUpAtMs } : {}),
          ...(signedAtMs !== undefined ? { signedAtMs } : {}),
          ...(anomaly ? { anomalyTypes: [anomaly] } : {}),
        });
      } else {
        if (!existing.parentExternalOrderId && parentExternalOrderId && parentExternalOrderId !== externalOrderId) {
          existing.parentExternalOrderId = parentExternalOrderId;
        }
        if (!existing.carrierCode && carrierCode) existing.carrierCode = carrierCode;
        if (pickedUpAtMs !== undefined) {
          existing.pickedUpAtMs = existing.pickedUpAtMs !== undefined ? Math.min(existing.pickedUpAtMs, pickedUpAtMs) : pickedUpAtMs;
        }
        if (signedAtMs !== undefined) {
          existing.signedAtMs = existing.signedAtMs !== undefined ? Math.max(existing.signedAtMs, signedAtMs) : signedAtMs;
        }
        if (anomaly && !(existing.anomalyTypes ??= []).includes(anomaly)) {
          existing.anomalyTypes.push(anomaly);
        }
      }
    }
    const logisticsRows = [...byKey.values()];
    return { kind: "logistics", headers, rowCount: logisticsRows.length, logisticsRows, warnings };
  }

  // kind === "shipping_bills"
  const { idx, missing } = resolveColumns(headers, SHIPPING_BILL_COLUMNS, ["trackingNo", "amountYuan"]);
  if (missing.length > 0) {
    return { kind: "shipping_bills", headers, rowCount: 0, shippingBillRows: [], warnings: missing.map((m) => `账单表缺少必需列：${m}`) };
  }
  const shippingBillRows: ParsedDouyinShippingBillCsvRow[] = [];
  const occByTrackSig = new Map<string, number>();
  for (let i = headerRowIdx + 1; i < table.length; i++) {
    const cells = table[i]!;
    if (isSummaryRow(cells)) continue;
    const line = i + 1;
    const trackingNo = cleanCell(cells[idx.trackingNo!]);
    if (!trackingNo) {
      warnings.push(`账单表第 ${line} 行运单号为空`);
      continue;
    }
    const fen = parseYuanToFen(cells[idx.amountYuan!], true);
    if (Number.isNaN(fen)) {
      warnings.push(`账单表第 ${line} 行结算金额非法：${cells[idx.amountYuan!] ?? ""}`);
      continue;
    }
    const billId = idx.billId !== undefined ? cleanCell(cells[idx.billId]) : "";
    const feeType = idx.feeType !== undefined ? cleanCell(cells[idx.feeType]) : "";
    const billTime = idx.billTime !== undefined ? cleanCell(cells[idx.billTime]) : "";
    let billKey: string;
    if (billId) {
      billKey = `csv:id:${billId}`;
    } else {
      const sig = `${trackingNo}|${feeType}|${billTime}|${fen}`;
      const occ = (occByTrackSig.get(sig) ?? 0) + 1;
      occByTrackSig.set(sig, occ);
      billKey = `csv:${sig}#${occ}`;
    }
    shippingBillRows.push({ trackingNo, totalCostFen: fen, billKey });
  }
  return { kind: "shipping_bills", headers, rowCount: shippingBillRows.length, shippingBillRows, warnings };
}

/** Parses UTF-8 CSV text from any of the 4 Doudian spreadsheet exports. */
export function parseDouyinCsvText(text: string, fileName?: string): ParsedDouyinCsvBundle {
  try {
    const table = parseCsvTable(text);
    return parseDouyinTable(table, fileName);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: "unknown", headers: [], rowCount: 0, warnings: [msg] };
  }
}

// ============================================================================
// Synchronous Zero-Dependency OOXML (.xlsx) & RFC 1951 DEFLATE Inflater
// ============================================================================

const CODE_LEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15] as const;
const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
] as const;
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
] as const;
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
] as const;
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
] as const;

interface CanonicalHuffman {
  counts: Int32Array;
  symbols: Int32Array;
}

function buildCanonicalHuffman(lengths: Uint8Array, start: number, count: number): CanonicalHuffman {
  const counts = new Int32Array(16);
  for (let i = 0; i < count; i++) {
    const len = lengths[start + i]!;
    if (len > 15) throw new Error("无效的 .xlsx DEFLATE 编码长度");
    counts[len] = counts[len]! + 1;
  }
  const offsets = new Int32Array(16);
  let sum = 0;
  for (let bits = 1; bits <= 15; bits++) {
    offsets[bits] = sum;
    sum += counts[bits]!;
  }
  const symbols = new Int32Array(sum);
  for (let sym = 0; sym < count; sym++) {
    const len = lengths[start + sym]!;
    if (len > 0) {
      const idx = offsets[len]!;
      symbols[idx] = sym;
      offsets[len] = idx + 1;
    }
  }
  return { counts, symbols };
}

const FIXED_LIT_TABLE = (() => {
  const lens = new Uint8Array(288);
  lens.fill(8, 0, 144);
  lens.fill(9, 144, 256);
  lens.fill(7, 256, 280);
  lens.fill(8, 280, 288);
  return buildCanonicalHuffman(lens, 0, 288);
})();

const FIXED_DIST_TABLE = (() => {
  const lens = new Uint8Array(32);
  lens.fill(5);
  return buildCanonicalHuffman(lens, 0, 32);
})();

/** Pure TypeScript RFC 1951 raw DEFLATE inflater (zero Node/DOM deps; enforces `maxBytes`). */
function inflateRawPure(src: Uint8Array, maxBytes: number): Uint8Array {
  let bytePos = 0;
  let bitBuf = 0;
  let bitLen = 0;

  let out = new Uint8Array(Math.min(maxBytes, Math.max(4096, src.byteLength * 4)));
  let outLen = 0;

  const ensureOut = (extra: number): void => {
    const needed = outLen + extra;
    if (needed > maxBytes) throw new Error(`解压后 .xlsx 内容超过 ${MAX_XLSX_MB}MB 限制`);
    if (needed <= out.byteLength) return;
    let nextCap = out.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    const grown = new Uint8Array(Math.min(maxBytes, nextCap));
    grown.set(out.subarray(0, outLen));
    out = grown;
  };

  const readBits = (n: number): number => {
    while (bitLen < n) {
      if (bytePos >= src.byteLength) throw new Error("无效的 .xlsx DEFLATE 数据流（提前结束）");
      bitBuf |= src[bytePos++]! << bitLen;
      bitLen += 8;
    }
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitLen -= n;
    return val;
  };

  const readAlignedByte = (): number => {
    if (bitLen >= 8) {
      const b = bitBuf & 0xff;
      bitBuf >>>= 8;
      bitLen -= 8;
      return b;
    }
    if (bytePos >= src.byteLength) throw new Error("无效的 .xlsx DEFLATE 存储块（提前结束）");
    return src[bytePos++]!;
  };

  const decodeSym = (table: CanonicalHuffman): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= 15; len++) {
      code |= readBits(1);
      const count = table.counts[len]!;
      if (code - count < first) return table.symbols[index + (code - first)]!;
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error("无效的 .xlsx DEFLATE Huffman 符号");
  };

  for (;;) {
    const isFinal = readBits(1);
    const blockType = readBits(2);
    if (blockType === 0) {
      const skipBits = bitLen & 7;
      if (skipBits > 0) {
        bitBuf >>>= skipBits;
        bitLen -= skipBits;
      }
      const b0 = readAlignedByte();
      const b1 = readAlignedByte();
      const n0 = readAlignedByte();
      const n1 = readAlignedByte();
      const len = b0 | (b1 << 8);
      const nlen = n0 | (n1 << 8);
      if (((len ^ nlen) & 0xffff) !== 0xffff) throw new Error("无效的 .xlsx DEFLATE 存储块校验");
      ensureOut(len);
      for (let i = 0; i < len; i++) out[outLen++] = readAlignedByte();
    } else if (blockType === 1 || blockType === 2) {
      let litTable: CanonicalHuffman;
      let distTable: CanonicalHuffman;
      if (blockType === 1) {
        litTable = FIXED_LIT_TABLE;
        distTable = FIXED_DIST_TABLE;
      } else {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        const clLens = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) clLens[CODE_LEN_ORDER[i]!] = readBits(3);
        const clTable = buildCanonicalHuffman(clLens, 0, 19);
        const total = hlit + hdist;
        const allLens = new Uint8Array(total);
        let idx = 0;
        while (idx < total) {
          const sym = decodeSym(clTable);
          if (sym < 16) {
            allLens[idx++] = sym;
          } else if (sym === 16) {
            if (idx === 0) throw new Error("无效的 .xlsx DEFLATE 重复长度");
            const rep = readBits(2) + 3;
            const prev = allLens[idx - 1]!;
            for (let r = 0; r < rep && idx < total; r++) allLens[idx++] = prev;
          } else if (sym === 17) {
            const rep = readBits(3) + 3;
            idx = Math.min(total, idx + rep);
          } else if (sym === 18) {
            const rep = readBits(7) + 11;
            idx = Math.min(total, idx + rep);
          } else {
            throw new Error("无效的 .xlsx DEFLATE 长度表符号");
          }
        }
        litTable = buildCanonicalHuffman(allLens, 0, hlit);
        distTable = buildCanonicalHuffman(allLens, hlit, hdist);
      }

      for (;;) {
        const sym = decodeSym(litTable);
        if (sym < 256) {
          ensureOut(1);
          out[outLen++] = sym;
        } else if (sym === 256) {
          break;
        } else {
          const lenIdx = sym - 257;
          if (lenIdx < 0 || lenIdx >= LEN_BASE.length) throw new Error("无效的 .xlsx DEFLATE 长度码");
          const length = LEN_BASE[lenIdx]! + (LEN_EXTRA[lenIdx]! > 0 ? readBits(LEN_EXTRA[lenIdx]!) : 0);
          const distSym = decodeSym(distTable);
          if (distSym < 0 || distSym >= DIST_BASE.length) throw new Error("无效的 .xlsx DEFLATE 距离码");
          const dist = DIST_BASE[distSym]! + (DIST_EXTRA[distSym]! > 0 ? readBits(DIST_EXTRA[distSym]!) : 0);
          if (dist > outLen) throw new Error("无效的 .xlsx DEFLATE 回溯距离越界");
          ensureOut(length);
          for (let k = 0; k < length; k++) {
            out[outLen] = out[outLen - dist]!;
            outLen++;
          }
        }
      }
    } else {
      throw new Error(`无效的 .xlsx DEFLATE 块类型：${blockType}`);
    }
    if (isFinal) break;
  }

  return out.subarray(0, outLen);
}

function unescapeXmlText(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (raw, ent: string) => {
    if (ent in XML_ENTITIES) return XML_ENTITIES[ent]!;
    if (ent[0] === "#") {
      const isHex = ent[1] === "x" || ent[1] === "X";
      const cp = Number.parseInt(ent.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : raw;
    }
    return raw;
  });
}

function extractXmlRunsText(xml: string): string {
  const cleaned = xml.replace(RPH_RE, "");
  let acc = "";
  let m: RegExpExecArray | null;
  XML_T_RE.lastIndex = 0;
  while ((m = XML_T_RE.exec(cleaned)) !== null) acc += unescapeXmlText(m[1]!);
  return acc;
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) idx = idx * 26 + (letters.charCodeAt(i) - 64);
  return idx - 1;
}

function parseSharedStringsXml(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) strings.push(extractXmlRunsText(m[1]!));
  return strings;
}

function parseWorksheetXml(xml: string, sharedStrings: readonly string[]): string[][] {
  const rows: string[][] = [];
  const rowRe = /<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g;
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(xml)) !== null) {
    if (!rm[1]) continue;
    const cells: string[] = [];
    let nextAutoCol = 0;
    let cm: RegExpExecArray | null;
    cellRe.lastIndex = 0;
    while ((cm = cellRe.exec(rm[1])) !== null) {
      const attrs = cm[1] ?? "";
      const inner = cm[2] ?? "";
      const refM = /\br="([A-Z]+)\d+"/.exec(attrs);
      const colIdx = refM ? colLettersToIndex(refM[1]!) : nextAutoCol;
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
            const sIdx = vm ? Number(vm[1]!.trim()) : -1;
            val = sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx]! : "";
          } else {
            val = vm ? unescapeXmlText(vm[1]!) : "";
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

function readZipEntriesSync(
  u8: Uint8Array,
  inflateRaw?: (buf: Uint8Array) => Uint8Array,
): Map<string, Uint8Array> {
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const u16 = (o: number) => view.getUint16(o, true);
  const u32 = (o: number) => view.getUint32(o, true);

  let eocdOffset = -1;
  for (let i = u8.byteLength - 22, min = Math.max(0, u8.byteLength - 65557); i >= min; i--) {
    if (u32(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("无效的 .xlsx 文件（未找到 ZIP 中央目录结束标记）");

  const cdSize = u32(eocdOffset + 12);
  const cdOffset = u32(eocdOffset + 16);
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error("暂不支持 ZIP64 格式 .xlsx 文件");
  if (cdOffset + cdSize > u8.byteLength) throw new Error("无效的 .xlsx 文件（ZIP 中央目录越界）");

  const decoder = new TextDecoder("utf-8");
  const files = new Map<string, Uint8Array>();
  let totalInflatedBytes = 0;
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (pos + 46 <= cdEnd && pos + 46 <= u8.byteLength && u32(pos) === 0x02014b50) {
    const flags = u16(pos + 8);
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

    const isRelevant = name.startsWith("xl/") || name.toLowerCase().endsWith(".csv");
    if (!isRelevant) continue;
    if ((flags & 0x0001) !== 0) {
      throw new Error("检测到加密压缩包，暂不支持自动解压，请人工输入密码解压后导入");
    }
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
      const remainingBudget = MAX_XLSX_INFLATE_BYTES - totalInflatedBytes;
      const entryBytes = inflateRaw ? inflateRaw(rawSlice) : inflateRawPure(rawSlice, remainingBudget);
      totalInflatedBytes += entryBytes.byteLength;
      if (totalInflatedBytes > MAX_XLSX_INFLATE_BYTES) throw new Error(`解压后 .xlsx 内容累计超过 ${MAX_XLSX_MB}MB 限制`);
      files.set(name, entryBytes);
    }
  }
  return files;
}

function decodeCsvBytes(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    try {
      return new TextDecoder("gb18030").decode(bytes).replace(/^\uFEFF/, "");
    } catch {
      return new TextDecoder("gbk").decode(bytes).replace(/^\uFEFF/, "");
    }
  }
}

/**
 * Synchronously parses a raw `.csv` (UTF-8 BOM or GB18030/GBK) or `.xlsx`/`.zip` buffer into a
 * typed Doudian spreadsheet bundle. Optionally accepts a custom `inflateRaw` (e.g. `zlib.inflateRawSync`);
 * falls back to a built-in pure-TS RFC 1951 inflater when omitted.
 */
export function parseDouyinSpreadsheetBuffer(
  input: Uint8Array,
  fileName?: string,
  inflateRaw?: (buf: Uint8Array) => Uint8Array,
): ParsedDouyinCsvBundle {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  const isZip = u8.byteLength >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04;
  if (!isZip) {
    return parseDouyinCsvText(decodeCsvBytes(u8), fileName);
  }
  try {
    const files = readZipEntriesSync(u8, inflateRaw);
    const sheetNum = (k: string): number => Number(/sheet(\d+)\.xml$/i.exec(k)?.[1] ?? 0);
    const sheetKey = files.has("xl/worksheets/sheet1.xml")
      ? "xl/worksheets/sheet1.xml"
      : [...files.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)).sort((a, b) => sheetNum(a) - sheetNum(b))[0];
    if (sheetKey) {
      const decoder = new TextDecoder("utf-8");
      const ssBytes = files.get("xl/sharedStrings.xml");
      const sharedStrings = ssBytes ? parseSharedStringsXml(decoder.decode(ssBytes)) : [];
      const table = parseWorksheetXml(decoder.decode(files.get(sheetKey)!), sharedStrings);
      return parseDouyinTable(table, fileName);
    }
    const csvKey = [...files.keys()].find((k) => k.toLowerCase().endsWith(".csv"));
    if (csvKey) {
      return parseDouyinCsvText(decodeCsvBytes(files.get(csvKey)!), fileName ?? csvKey);
    }
    return {
      kind: "unknown",
      headers: [],
      rowCount: 0,
      warnings: ["未在 .xlsx 压缩包中找到工作表 xl/worksheets/sheet1.xml 或 CSV 文件"],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: "unknown", headers: [], rowCount: 0, warnings: [msg] };
  }
}
