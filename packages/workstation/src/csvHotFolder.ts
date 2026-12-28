import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  CST_OFFSET_MS,
  parseDouyinSpreadsheetBuffer,
  type DetectedDouyinCsvKind,
  type ParsedClosedRefundEntry,
  type ParsedDouyinLogisticsCsvRow,
  type ParsedDouyinOrderCsvRow,
  type ParsedDouyinRefundCsvRow,
  type ParsedDouyinShippingBillCsvRow,
} from "@wxtz/shared";
import { commitDouyinBatchToCloud } from "./domainHelpers.ts";
import type { WorkstationCloudClient } from "./drivers/cdpDriverTypes.ts";
import { chunkArray, errMsg } from "./fsUtils.ts";
import { MAX_PROCESSED_CSV_HASHES, sanitizeProcessedCsvHashes } from "./stateStore.ts";

export const DEFAULT_MAX_PAIR_AGE_DIFF_MS = 30 * 60_000;
export const DEFAULT_CSV_HOT_FOLDER_CHUNK_SIZE = 250;
export const MAX_CSV_HOT_FOLDER_CHUNK_SIZE = 250;
export const MAX_CLOUD_SHIPPING_BILL_BATCH_SIZE = 5000;
export const UNPAIRED_ORDERS_DEFER_REASON = "未检测到同批次售后导出表（2 跳），按 Fail-Closed 暂缓订单入库防漏拦退单";

const MAX_XLSX_INFLATE_BYTES = 50 * 1024 * 1024;
const inflateZipRaw = (buf: Uint8Array, maxBytes?: number) =>
  zlib.inflateRawSync(buf, { maxOutputLength: Math.max(1, maxBytes ?? MAX_XLSX_INFLATE_BYTES) });

const TEMP_SUFFIXES = [".crdownload", ".part", ".tmp", ".download", ".partial"] as const;
const SUPPORTED_EXTS = new Set([".csv", ".xlsx", ".zip"]);
const FATAL_WARN_RE = /缺少(?:必需)?列|内容为空|未能识别|未在.*找到工作表|解压失败|解析.*失败|售后状态无法识别|科学计数法|被 Excel 截断|订单号为空|数量非法|金额非法|时间格式非法|运单号为空|缺少账单流水号/;

export type CsvHotFolderCloudClient = WorkstationCloudClient;
export interface CsvHotFolderScanOptions {
  hotFolderDir: string; cloud?: CsvHotFolderCloudClient; doudianShopId?: string;
  processedHashes?: Record<string, number>; onProcessedHashesChange?: (next: Record<string, number>) => void;
  maxPairAgeDiffMs?: number; chunkSize?: number; archiveProcessed?: boolean; nowFn?: () => number;
  minFileStabilityMs?: number;
  skipStabilityPaths?: ReadonlySet<string>;
}
export interface CsvHotFolderIngestedFile { fileName: string; sha256: string; kind: DetectedDouyinCsvKind; rowCount: number; warnings?: string[]; }
export interface CsvHotFolderDeferredOrderFile { fileName: string; sha256: string; rowCount: number; reason: string; }
export interface CsvHotFolderSkippedOrderError { externalOrderId: string; parentExternalOrderId?: string; reason: string; }
export interface CsvHotFolderScanResult {
  scannedFiles: number; skippedDuplicateFiles: number; ingestedFiles: CsvHotFolderIngestedFile[];
  deferredUnpairedOrders: CsvHotFolderDeferredOrderFile[]; warnings: string[]; errors: string[];
  quarantinedFiles?: Array<{ fileName: string; targetPath: string; reason: string }>;
  skippedOrderErrors?: CsvHotFolderSkippedOrderError[];
  retryableRemainderFiles?: string[];
  committedOrders: number; committedRefunds: number; committedLogistics: number; committedBills: number;
  committedRefundExternalIds: string[];
  committedRefundParentByExternalId?: Record<string, string>;
  cancelPickupPendingPackageIds: string[]; nextProcessedHashes: Record<string, number>;
}

interface ParsedFileBase { fileName: string; filePath: string; sha256: string; mtimeMs: number; rowCount: number; warnings?: string[]; }
type ParsedOrdersFile = ParsedFileBase & { kind: "orders"; rows: ParsedDouyinOrderCsvRow[] };
type ParsedRefundsFile = ParsedFileBase & { kind: "refunds"; rows: ParsedDouyinRefundCsvRow[]; closedRefundExternalIds: string[]; closedRefundEntries: ParsedClosedRefundEntry[]; alreadyProcessedHash?: boolean; skipArchive?: boolean };
type ParsedLogisticsFile = ParsedFileBase & { kind: "logistics"; rows: ParsedDouyinLogisticsCsvRow[] };
type ParsedBillsFile = ParsedFileBase & { kind: "shipping_bills"; bills: ParsedDouyinShippingBillCsvRow[] };

function escapeCsvCell(val: string): string {
  return /[",\r\n]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val;
}

function formatCstDateTimeForCsv(utcMs?: number): string {
  if (typeof utcMs !== "number" || !Number.isFinite(utcMs) || utcMs <= 0) return "";
  return new Date(utcMs + CST_OFFSET_MS).toISOString().slice(0, 19).replace("T", " ");
}

function serializeRetryableOrdersCsv(rows: readonly ParsedDouyinOrderCsvRow[]): string {
  const header = [
    "主订单编号", "子订单编号", "商家编码", "商品数量", "商品实付金额",
    "省", "市", "收件人", "收件人手机号", "快递单号",
    "承诺发货时间", "买家留言", "订单标签", "销售模式", "售后状态",
  ];
  const lines = [header.join(",")];
  for (const r of rows) {
    const cells = [
      r.parentExternalOrderId ?? r.externalOrderId,
      r.externalOrderId,
      r.skuCode,
      String(r.qty),
      (r.paidFen / 100).toFixed(2),
      r.province,
      r.city,
      r.maskedName,
      r.maskedPhone,
      r.trackingNo ?? "",
      formatCstDateTimeForCsv(r.promisedShipDeadlineAt),
      r.buyerNote ?? "",
      r.doudianRiskTags?.join(",") ?? "",
      r.saleMode === "spot" ? "现货" : r.saleMode === "presale" ? "预售" : "",
      r.aftersaleHoldStage === "pending_review" ? "退款待处理" : "",
    ];
    lines.push(cells.map(escapeCsvCell).join(","));
  }
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

function writeRetryableRemainderCsv(
  hotFolderDir: string,
  sourceFile: ParsedOrdersFile,
  skippedRows: readonly ParsedDouyinOrderCsvRow[],
): string {
  const parsed = path.parse(sourceFile.fileName);
  const cleanStem = parsed.name.replace(/\.retry-[a-f0-9]{6,12}(?:\.\d+)?$/i, "");
  const content = serializeRetryableOrdersCsv(skippedRows);
  const shortHash = crypto.createHash("sha256").update(content, "utf8").digest("hex").slice(0, 8);
  let fileName = `${cleanStem}.retry-${shortHash}.csv`;
  let targetPath = path.join(hotFolderDir, fileName);
  for (let i = 1; fs.existsSync(targetPath) && path.resolve(targetPath) !== path.resolve(sourceFile.filePath); i++) {
    fileName = `${cleanStem}.retry-${shortHash}.${i}.csv`;
    targetPath = path.join(hotFolderDir, fileName);
  }
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
  try {
    const mtime = new Date(sourceFile.mtimeMs);
    fs.utimesSync(targetPath, mtime, mtime);
  } catch (err) {
    console.warn("[csvHotFolder] preserve remainder mtime failed:", fileName, errMsg(err));
  }
  return fileName;
}

function isSupportedName(name: string): boolean {
  if (!name || name.startsWith(".") || name.startsWith("~$")) return false;
  const lower = name.toLowerCase();
  return !TEMP_SUFFIXES.some((s) => lower.endsWith(s)) && SUPPORTED_EXTS.has(path.extname(lower));
}

function archiveFileSafely(hotFolderDir: string, filePath: string, fileName: string, sha256: string): void {
  if (!fs.existsSync(filePath)) return;
  const processedDir = path.join(hotFolderDir, "processed");
  fs.mkdirSync(processedDir, { recursive: true });
  const parsed = path.parse(fileName), shortHash = sha256.slice(0, 8);
  let targetPath = path.join(processedDir, fileName);
  if (fs.existsSync(targetPath)) {
    targetPath = path.join(processedDir, `${parsed.name}.${shortHash}${parsed.ext}`);
    for (let i = 1; fs.existsSync(targetPath); i++) targetPath = path.join(processedDir, `${parsed.name}.${shortHash}.${i}${parsed.ext}`);
  }
  try { fs.renameSync(filePath, targetPath); }
  catch (err) {
    if (err && typeof err === "object" && (err as { code?: unknown }).code === "EXDEV") { fs.copyFileSync(filePath, targetPath); fs.unlinkSync(filePath); return; }
    throw err;
  }
}

function quarantineFileSafely(
  hotFolderDir: string, filePath: string, fileName: string, sha256: string, nowMs: number,
): { targetPath?: string; error?: string } {
  if (!fs.existsSync(filePath)) return {};
  const quarantineDir = path.join(hotFolderDir, "quarantine");
  const parsed = path.parse(fileName), stamp = new Date(nowMs).toISOString().replace(/[-:.TZ]/g, "");
  let targetPath = path.join(quarantineDir, `${parsed.name}.${stamp}.${sha256.slice(0, 8)}${parsed.ext}`);
  for (let i = 1; fs.existsSync(targetPath); i++) targetPath = path.join(quarantineDir, `${parsed.name}.${stamp}.${sha256.slice(0, 8)}.${i}${parsed.ext}`);
  try {
    fs.mkdirSync(quarantineDir, { recursive: true });
    try { fs.renameSync(filePath, targetPath); }
    catch (err) {
      if (err && typeof err === "object" && (err as { code?: unknown }).code === "EXDEV") { fs.copyFileSync(filePath, targetPath); fs.unlinkSync(filePath); }
      else throw err;
    }
    return { targetPath };
  } catch (err) {
    return { error: errMsg(err) };
  }
}

export function chunkShippingBillsByTrackingNo(
  bills: readonly ParsedDouyinShippingBillCsvRow[],
  maxChunkSize: number,
  maxCloudBatchSize = MAX_CLOUD_SHIPPING_BILL_BATCH_SIZE,
): ParsedDouyinShippingBillCsvRow[][] {
  if (bills.length === 0) return [];
  const groups: ParsedDouyinShippingBillCsvRow[][] = [];
  const groupIndexByTrack = new Map<string, number>();
  for (const bill of bills) {
    const track = String(bill.trackingNo ?? "").trim();
    if (!track) {
      groups.push([bill]);
      continue;
    }
    const existingIdx = groupIndexByTrack.get(track);
    if (existingIdx !== undefined) groups[existingIdx]!.push(bill);
    else {
      groupIndexByTrack.set(track, groups.length);
      groups.push([bill]);
    }
  }
  const chunks: ParsedDouyinShippingBillCsvRow[][] = [];
  let current: ParsedDouyinShippingBillCsvRow[] = [];
  for (const group of groups) {
    if (group.length > maxCloudBatchSize) {
      const track = String(group[0]?.trackingNo ?? "").trim();
      throw new Error(`运单号 ${track} 含 ${group.length} 条账单记录，超过单批上限 ${maxCloudBatchSize}，无法不拆单提交`);
    }
    if (current.length > 0 && current.length + group.length > maxChunkSize) {
      chunks.push(current);
      current = [];
    }
    current.push(...group);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function listCandidateFiles(dir: string): Array<{ fileName: string; filePath: string; mtimeMs: number }> {
  if (!dir || !fs.existsSync(dir)) return [];
  try { if (!fs.statSync(dir).isDirectory()) return []; } catch (err) { console.warn("[csvHotFolder] stat dir failed:", errMsg(err)); return []; }
  const out: Array<{ fileName: string; filePath: string; mtimeMs: number }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!isSupportedName(entry.name) || entry.isDirectory()) continue;
    const filePath = path.join(dir, entry.name);
    try { const st = fs.statSync(filePath); if (st.isFile()) out.push({ fileName: entry.name, filePath, mtimeMs: st.mtimeMs }); } catch (err) { console.warn("[csvHotFolder] stat file failed:", entry.name, errMsg(err)); }
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs || a.fileName.localeCompare(b.fileName));
}

export async function scanAndIngestCsvHotFolder(opts: CsvHotFolderScanOptions): Promise<CsvHotFolderScanResult> {
  const nowFn = opts.nowFn ?? Date.now;
  const minFileStabilityMs = typeof opts.minFileStabilityMs === "number" && Number.isFinite(opts.minFileStabilityMs) && opts.minFileStabilityMs > 0
    ? Math.floor(opts.minFileStabilityMs) : 0;
  const maxPairAgeDiffMs = typeof opts.maxPairAgeDiffMs === "number" && Number.isFinite(opts.maxPairAgeDiffMs) && opts.maxPairAgeDiffMs >= 0
    ? Math.floor(opts.maxPairAgeDiffMs) : DEFAULT_MAX_PAIR_AGE_DIFF_MS;
  const chunkSize = typeof opts.chunkSize === "number" && Number.isFinite(opts.chunkSize) && opts.chunkSize >= 1
    ? Math.max(1, Math.min(MAX_CSV_HOT_FOLDER_CHUNK_SIZE, Math.floor(opts.chunkSize))) : DEFAULT_CSV_HOT_FOLDER_CHUNK_SIZE;
  const archiveProcessed = opts.archiveProcessed !== false, doudianShopId = opts.doudianShopId?.trim() || undefined;
  const workingHashes: Record<string, number> = { ...(sanitizeProcessedCsvHashes(opts.processedHashes, MAX_PROCESSED_CSV_HASHES) ?? {}) };
  let hashesChanged = false, skippedDuplicateFiles = 0, committedOrders = 0, committedRefunds = 0, committedLogistics = 0, committedBills = 0;
  const ingestedFiles: CsvHotFolderIngestedFile[] = [], deferredUnpairedOrders: CsvHotFolderDeferredOrderFile[] = [];
  const quarantinedFiles: Array<{ fileName: string; targetPath: string; reason: string }> = [];
  const skippedOrderErrors: CsvHotFolderSkippedOrderError[] = [];
  const retryableRemainderFiles: string[] = [];
  const warnings: string[] = [], errors: string[] = [], cancelPickupSet = new Set<string>();
  const recordQuarantine = (filePath: string, fileName: string, sha256: string, reason: string) => {
    errors.push(`${fileName}: ${reason}`);
    const q = quarantineFileSafely(opts.hotFolderDir, filePath, fileName, sha256, nowFn());
    if (q.targetPath) quarantinedFiles.push({ fileName, targetPath: q.targetPath, reason });
    else if (q.error) errors.push(`${fileName}: 隔离失败 (${q.error})`);
  };
  const candidates = listCandidateFiles(opts.hotFolderDir);
  const ordersFiles: ParsedOrdersFile[] = [], refundsFiles: ParsedRefundsFile[] = [], logisticsFiles: ParsedLogisticsFile[] = [], shippingBillFiles: ParsedBillsFile[] = [];

  for (const c of candidates) {
    let bytes: Buffer;
    try {
      const stBefore = fs.statSync(c.filePath);
      if (stBefore.size === 0) { warnings.push(`${c.fileName}: 文件当前为 0 字节，疑似仍在写入，已跳过待下次扫描`); continue; }
      const skipStability = Boolean(opts.skipStabilityPaths?.has(path.resolve(c.filePath)));
      if (minFileStabilityMs > 0 && !skipStability) {
        const refNowMs = stBefore.mtimeMs - nowFn() > 60_000 ? Date.now() : nowFn();
        if (refNowMs - stBefore.mtimeMs < minFileStabilityMs) {
          warnings.push(`${c.fileName}: 文件刚写入（< ${minFileStabilityMs}ms），暂缓本轮扫描防读到半写入数据`);
          continue;
        }
      }
      bytes = fs.readFileSync(c.filePath);
      const stAfter = fs.statSync(c.filePath);
      if (bytes.byteLength !== stBefore.size || stAfter.size !== stBefore.size || stAfter.mtimeMs !== stBefore.mtimeMs) {
        warnings.push(`${c.fileName}: 读取期间文件大小或修改时间发生变化，疑似仍在写入，已跳过待下次扫描`);
        continue;
      }
    } catch (err) { errors.push(`${c.fileName}: 读取文件失败 (${errMsg(err)})`); continue; }
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const isDuplicateHash = Object.prototype.hasOwnProperty.call(workingHashes, sha256);
    let bundle;
    try { bundle = parseDouyinSpreadsheetBuffer(bytes, c.fileName, inflateZipRaw); }
    catch (err) {
      if (isDuplicateHash) { skippedDuplicateFiles++; continue; }
      recordQuarantine(c.filePath, c.fileName, sha256, `解析表格失败 (${errMsg(err)})`);
      continue;
    }
    if (isDuplicateHash && bundle.kind !== "refunds") { skippedDuplicateFiles++; continue; }
    if (bundle.kind === "unknown") { recordQuarantine(c.filePath, c.fileName, sha256, bundle.warnings.length ? bundle.warnings.join("；") : "未能识别抖店导出表类型"); continue; }
    const parsedRowCount = bundle.kind === "orders" ? (bundle.orderRows ?? []).length
      : bundle.kind === "refunds" ? (bundle.refundRows ?? []).length + (bundle.closedRefundExternalIds ?? []).length
      : bundle.kind === "logistics" ? (bundle.logisticsRows ?? []).length : (bundle.shippingBillRows ?? []).length;
    const bundleErrors = Array.isArray((bundle as { errors?: unknown }).errors) ? ((bundle as { errors?: unknown[] }).errors ?? []).map(String).filter(Boolean) : [];
    const fatalWarnings = bundle.warnings.filter((w) => FATAL_WARN_RE.test(w));
    if (bundleErrors.length > 0 || fatalWarnings.length > 0) {
      if (isDuplicateHash) { skippedDuplicateFiles++; continue; }
      recordQuarantine(c.filePath, c.fileName, sha256, [...bundleErrors, ...fatalWarnings, ...bundle.warnings.filter((w) => !FATAL_WARN_RE.test(w))].join("；"));
      continue;
    }
    if (bundle.warnings.length > 0 && parsedRowCount === 0) {
      if (isDuplicateHash) { skippedDuplicateFiles++; continue; }
      recordQuarantine(c.filePath, c.fileName, sha256, `无有效可入库行 (${bundle.warnings.join("；")})`);
      continue;
    }
    const fileWarnings = bundle.warnings.length > 0 ? [...bundle.warnings] : undefined;
    if (!isDuplicateHash) for (const w of fileWarnings ?? []) warnings.push(`${c.fileName}: ${w}`);
    const base: Omit<ParsedFileBase, "rowCount"> = { fileName: c.fileName, filePath: c.filePath, sha256, mtimeMs: c.mtimeMs, ...(fileWarnings ? { warnings: fileWarnings } : {}) };
    if (bundle.kind === "orders") ordersFiles.push({ ...base, kind: "orders", rows: bundle.orderRows ?? [], rowCount: (bundle.orderRows ?? []).length });
    else if (bundle.kind === "refunds") refundsFiles.push({ ...base, kind: "refunds", rows: bundle.refundRows ?? [], closedRefundExternalIds: bundle.closedRefundExternalIds ?? [], closedRefundEntries: bundle.closedRefundEntries ?? [], rowCount: (bundle.refundRows ?? []).length, ...(isDuplicateHash ? { alreadyProcessedHash: true } : {}) });
    else if (bundle.kind === "logistics") logisticsFiles.push({ ...base, kind: "logistics", rows: bundle.logisticsRows ?? [], rowCount: (bundle.logisticsRows ?? []).length });
    else shippingBillFiles.push({ ...base, kind: "shipping_bills", bills: bundle.shippingBillRows ?? [], rowCount: (bundle.shippingBillRows ?? []).length });
  }

  const markCommitted = (file: ParsedFileBase & { kind: DetectedDouyinCsvKind; skipArchive?: boolean }, skipHashRecord = false) => {
    if (!skipHashRecord) {
      workingHashes[file.sha256] = nowFn();
      hashesChanged = true;
    }
    if (!file.skipArchive) {
      ingestedFiles.push({ fileName: file.fileName, sha256: file.sha256, kind: file.kind, rowCount: file.rowCount, ...(file.warnings?.length ? { warnings: file.warnings } : {}) });
      if (archiveProcessed) {
        try { archiveFileSafely(opts.hotFolderDir, file.filePath, file.fileName, file.sha256); }
        catch (err) { errors.push(`${file.fileName}: 已入库但归档至 processed 失败 (${errMsg(err)})`); }
      }
    }
  };

  const isPairedWithRefunds = (ofile: ParsedOrdersFile, rf: ParsedRefundsFile): boolean =>
    ofile.mtimeMs - rf.mtimeMs <= maxPairAgeDiffMs && rf.mtimeMs - ofile.mtimeMs <= 24 * 3600_000;

  if (ordersFiles.some((of) => !refundsFiles.some((rf) => isPairedWithRefunds(of, rf)))) {
    const processedDir = path.join(opts.hotFolderDir, "processed");
    const minOrderMtime = Math.min(...ordersFiles.map((o) => o.mtimeMs));
    const maxOrderMtime = Math.max(...ordersFiles.map((o) => o.mtimeMs));
    const recentProcessed = listCandidateFiles(processedDir).filter(
      (c) => minOrderMtime - c.mtimeMs <= maxPairAgeDiffMs && c.mtimeMs - maxOrderMtime <= 24 * 3600_000,
    );
    const seenRefundHashes = new Set(refundsFiles.map((r) => r.sha256));
    for (const c of recentProcessed) {
      try {
        const bytes = fs.readFileSync(c.filePath);
        const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
        if (seenRefundHashes.has(sha256)) continue;
        const bundle = parseDouyinSpreadsheetBuffer(bytes, c.fileName, inflateZipRaw);
        if (bundle.kind !== "refunds") continue;
        const bundleErrors = Array.isArray((bundle as { errors?: unknown }).errors) ? ((bundle as { errors?: unknown[] }).errors ?? []).map(String).filter(Boolean) : [];
        if (bundleErrors.length > 0 || bundle.warnings.some((w) => FATAL_WARN_RE.test(w))) continue;
        seenRefundHashes.add(sha256);
        refundsFiles.push({
          fileName: c.fileName, filePath: c.filePath, sha256, mtimeMs: c.mtimeMs,
          kind: "refunds", rows: bundle.refundRows ?? [],
          closedRefundExternalIds: bundle.closedRefundExternalIds ?? [],
          closedRefundEntries: bundle.closedRefundEntries ?? [],
          rowCount: (bundle.refundRows ?? []).length,
          alreadyProcessedHash: true, skipArchive: true,
        });
      } catch (err) {
        console.warn("[csvHotFolder] parse processed refund file failed:", c.fileName, errMsg(err));
      }
    }
  }

  const pairedOrdersFiles: ParsedOrdersFile[] = [];
  for (const ofile of ordersFiles) {
    if (refundsFiles.some((rf) => isPairedWithRefunds(ofile, rf))) pairedOrdersFiles.push(ofile);
    else deferredUnpairedOrders.push({ fileName: ofile.fileName, sha256: ofile.sha256, rowCount: ofile.rowCount, reason: UNPAIRED_ORDERS_DEFER_REASON });
  }

  const activeRefundsFiles: ParsedRefundsFile[] = [];
  for (const rf of refundsFiles) {
    const usedForPairing = pairedOrdersFiles.some((of) => isPairedWithRefunds(of, rf));
    if (rf.alreadyProcessedHash && !usedForPairing) {
      if (!rf.skipArchive) skippedDuplicateFiles++;
      continue;
    }
    if (rf.alreadyProcessedHash && !rf.skipArchive && rf.warnings?.length) {
      for (const w of rf.warnings) warnings.push(`${rf.fileName}: ${w}`);
    }
    activeRefundsFiles.push(rf);
  }

  let committedRefundExternalIds: string[] = [];
  let committedRefundParentByExternalId: Record<string, string> = {};
  if (pairedOrdersFiles.length > 0 || activeRefundsFiles.length > 0) {
    const mergedOrders: ParsedDouyinOrderCsvRow[] = [];
    const seenExactOrderRows = new Set<string>();
    for (const f of pairedOrdersFiles) for (const r of f.rows) {
      const id = r.externalOrderId.trim();
      if (!id) continue;
      const exactKey = [id, r.parentExternalOrderId?.trim() ?? "", r.skuCode.trim(), r.qty, r.paidFen].join("|");
      if (seenExactOrderRows.has(exactKey)) continue;
      seenExactOrderRows.add(exactKey);
      mergedOrders.push(r);
    }
    const seenRefund = new Set<string>(), activeDirectIds = new Set<string>(), activeAllIds = new Set<string>(), activeParentByExt: Record<string, string> = {}, closedEntryMap = new Map<string, ParsedClosedRefundEntry>(), mergedRefunds: ParsedDouyinRefundCsvRow[] = [];
    for (const f of activeRefundsFiles) {
      for (const r of f.rows) {
        const id = r.externalOrderId.trim();
        if (!id) continue;
        const pid = r.parentExternalOrderId?.trim();
        activeDirectIds.add(id);
        activeAllIds.add(id);
        if (pid) {
          activeAllIds.add(pid);
          if (pid !== id && !activeParentByExt[id]) activeParentByExt[id] = pid;
        }
        const key = `${id}|${r.refundStatus}|${r.stage ?? ""}|${r.returnTrackingNo ?? ""}`;
        if (!seenRefund.has(key)) { seenRefund.add(key); mergedRefunds.push(r); }
      }
      if (!f.alreadyProcessedHash) {
        for (const ce of f.closedRefundEntries ?? []) {
          const id = ce.externalOrderId.trim();
          const pid = ce.parentExternalOrderId?.trim() || undefined;
          if (!id) continue;
          const k = `${id}::${pid ?? ""}`;
          if (!closedEntryMap.has(k)) closedEntryMap.set(k, { externalOrderId: id, ...(pid ? { parentExternalOrderId: pid } : {}) });
        }
        for (const cid of f.closedRefundExternalIds) {
          const id = cid.trim();
          if (!id) continue;
          if (![...closedEntryMap.values()].some((e) => e.externalOrderId === id)) {
            closedEntryMap.set(`${id}::`, { externalOrderId: id });
          }
        }
      }
    }
    const closedEntries: ParsedClosedRefundEntry[] = [];
    for (const ce of closedEntryMap.values()) {
      if (ce.parentExternalOrderId) {
        if (activeDirectIds.has(ce.externalOrderId) || activeDirectIds.has(ce.parentExternalOrderId)) continue;
      } else if (activeAllIds.has(ce.externalOrderId)) {
        continue;
      }
      closedEntries.push(ce);
    }
    const closedIds = [...new Set(closedEntries.map((e) => e.externalOrderId))];
    let pairCommitOk = true;
    const skippedKeySet = new Set<string>();
    const isOrderRowSkipped = (r: ParsedDouyinOrderCsvRow): boolean => {
      const ext = r.externalOrderId.trim();
      const parent = r.parentExternalOrderId?.trim() ?? "";
      return (ext.length > 0 && skippedKeySet.has(ext)) || (parent.length > 0 && skippedKeySet.has(parent));
    };
    if (!opts.cloud) {
      pairCommitOk = false;
      errors.push("缺少云端客户端（cloud 未配置），拒绝入库与归档表格文件");
    } else if (mergedOrders.length > 0 || mergedRefunds.length > 0 || closedEntries.length > 0) {
      let refundPhaseCommitted = false;
      try {
        const summary = await commitDouyinBatchToCloud({
          cloud: opts.cloud, orderRows: mergedOrders, refundRows: mergedRefunds,
          closedRefundExternalIds: closedIds, closedRefundEntries: closedEntries,
          doudianShopId, chunkSize, closedChunkSize: chunkSize, skipWhenAllEmpty: true,
          onRefundPhaseCommitted: () => { refundPhaseCommitted = true; },
        });
        for (const id of summary.cancelPickupPendingPackageIds ?? []) cancelPickupSet.add(id);
        const batchSkipped = summary.skippedOrderErrors ?? [];
        for (const e of batchSkipped) {
          skippedOrderErrors.push(e);
          const ext = e.externalOrderId.trim();
          const parent = e.parentExternalOrderId?.trim();
          if (ext) skippedKeySet.add(ext);
          if (parent) skippedKeySet.add(parent);
        }
        const committedOrderRowsCount = batchSkipped.length > 0
          ? mergedOrders.filter((r) => !isOrderRowSkipped(r)).length
          : mergedOrders.length;
        committedOrders += committedOrderRowsCount; committedRefunds += mergedRefunds.length;
        committedRefundExternalIds = [...activeDirectIds];
        committedRefundParentByExternalId = { ...activeParentByExt };
        if (batchSkipped.length > 0) {
          warnings.push(
            `云端已整父单隔离 ${batchSkipped.length} 条未上架/未知商家编码订单，已保留待补齐款号后重试：${batchSkipped.slice(0, 5).map((e) => `${e.externalOrderId}(${e.reason})`).join("；")}`,
          );
        }
      } catch (err) {
        pairCommitOk = false;
        errors.push(`订单/售后批次入库失败: ${errMsg(err)}`);
        if (refundPhaseCommitted) {
          committedRefunds += mergedRefunds.length;
          committedRefundExternalIds = [...activeDirectIds];
          committedRefundParentByExternalId = { ...activeParentByExt };
        }
      }
    }
    if (pairCommitOk) {
      for (const f of pairedOrdersFiles) {
        if (skippedKeySet.size === 0) {
          markCommitted(f);
          continue;
        }
        const skippedRows = f.rows.filter(isOrderRowSkipped);
        if (skippedRows.length === 0) {
          markCommitted(f);
        } else if (skippedRows.length === f.rows.length) {
          retryableRemainderFiles.push(f.fileName);
        } else {
          try {
            const remainderName = writeRetryableRemainderCsv(opts.hotFolderDir, f, skippedRows);
            retryableRemainderFiles.push(remainderName);
            markCommitted({ ...f, rowCount: f.rows.length - skippedRows.length });
          } catch (remErr) {
            errors.push(`${f.fileName}: 生成待重试剩余订单表失败 (${errMsg(remErr)})`);
          }
        }
      }
      for (const f of activeRefundsFiles) {
        if (f.skipArchive) continue;
        const isZeroRefundEmpty = f.rows.length === 0 && f.closedRefundExternalIds.length === 0;
        markCommitted(f, isZeroRefundEmpty);
      }
    }
  }

  const commitChunkedFiles = async <T extends ParsedFileBase & { kind: DetectedDouyinCsvKind }, R>(
    files: readonly T[],
    getChunks: (f: T) => readonly (readonly R[])[],
    sendChunk: (cloud: CsvHotFolderCloudClient, chunk: R[]) => Promise<unknown>,
    failLabel: string,
    checkRes?: (res: unknown) => string | undefined,
    shouldQuarantine?: (res: unknown) => boolean,
  ): Promise<number> => {
    let total = 0;
    for (const f of files) {
      let ok = true;
      let threwError = false;
      let anyQuarantinableFailure = false;
      let anyNonQuarantinableFailure = false;
      const chunkFailures: string[] = [];
      if (!opts.cloud) {
        ok = false;
        errors.push(`${f.fileName}: 缺少云端客户端（cloud 未配置），拒绝入库与归档表格文件`);
      } else {
        try {
          const chunks = getChunks(f);
          for (const chunk of chunks) {
            if (chunk.length === 0) continue;
            const res = await sendChunk(opts.cloud, [...chunk]);
            total += chunk.length;
            const resErr = checkRes?.(res);
            if (resErr) {
              ok = false;
              chunkFailures.push(resErr);
              if (shouldQuarantine?.(res)) anyQuarantinableFailure = true;
              else anyNonQuarantinableFailure = true;
            }
          }
        } catch (err) {
          ok = false;
          threwError = true;
          errors.push(`${f.fileName}: ${failLabel} (${errMsg(err)})`);
        }
      }
      if (chunkFailures.length > 0) {
        const reason = `${failLabel} (${chunkFailures.join("；")})`;
        if (anyQuarantinableFailure && !anyNonQuarantinableFailure && !threwError) recordQuarantine(f.filePath, f.fileName, f.sha256, reason);
        else errors.push(`${f.fileName}: ${reason}`);
      }
      if (ok) markCommitted(f);
    }
    return total;
  };
  committedLogistics = await commitChunkedFiles(
    logisticsFiles,
    (f) => chunkArray(f.rows, chunkSize),
    (cloud, chunk) => cloud.invoke("admin.importDouyinLogistics", { rows: chunk }),
    "物流回导入库失败",
    (res) => {
      if (!res || typeof res !== "object") return undefined;
      const r = res as { casConflictIds?: unknown; notFoundIds?: unknown };
      const conflicts = Array.isArray(r.casConflictIds) ? r.casConflictIds.map(String).filter(Boolean) : [];
      const notFound = Array.isArray(r.notFoundIds) ? r.notFoundIds.map(String).filter(Boolean) : [];
      const reasons: string[] = [];
      if (conflicts.length > 0) reasons.push(`并发冲突订单 ${conflicts.length} 笔（${conflicts.slice(0, 5).join(", ")}）`);
      if (notFound.length > 0 && deferredUnpairedOrders.length > 0) reasons.push(`存在 ${notFound.length} 笔未入库订单（本批次有待配对订单表暂缓）`);
      return reasons.length > 0 ? `${reasons.join("；")}，保留原文件待重试` : undefined;
    },
  );
  committedBills = await commitChunkedFiles(
    shippingBillFiles,
    (f) => chunkShippingBillsByTrackingNo(f.bills, chunkSize),
    (cloud, chunk) => cloud.invoke("admin.reconcileDouyinShippingBills", { bills: chunk, tolerateNegativeNet: true }),
    "运费账单对账失败",
    (res) => {
      if (!res || typeof res !== "object") return undefined;
      const r = res as { casConflictTrackingNos?: unknown; skippedReversalCount?: unknown; negativeNetTrackingNos?: unknown; notFoundTrackingNos?: unknown };
      const conflicts = Array.isArray(r.casConflictTrackingNos) ? r.casConflictTrackingNos.map(String).filter(Boolean) : [];
      const negs = Array.isArray(r.negativeNetTrackingNos) ? r.negativeNetTrackingNos.map(String).filter(Boolean) : [];
      const notFound = Array.isArray(r.notFoundTrackingNos) ? r.notFoundTrackingNos.map(String).filter(Boolean) : [];
      const skippedRev = typeof r.skippedReversalCount === "number" ? r.skippedReversalCount : 0;
      const reasons: string[] = [];
      if (conflicts.length > 0) reasons.push(`并发冲突运单 ${conflicts.length} 笔（${conflicts.slice(0, 5).join(", ")}）`);
      if (negs.length > 0) reasons.push(`净运费为负运单 ${negs.length} 笔（${negs.slice(0, 5).join(", ")}）`);
      if (skippedRev > 0) reasons.push(`待配对冲销行 ${skippedRev} 笔`);
      const hasDeferredNotFound = notFound.length > 0 && deferredUnpairedOrders.length > 0;
      if (hasDeferredNotFound) reasons.push(`未命中运单 ${notFound.length} 笔（本批次有待配对订单表暂缓）`);
      return reasons.length > 0 ? `${reasons.join("；")}，${negs.length > 0 && conflicts.length === 0 && skippedRev === 0 && !hasDeferredNotFound ? "已移入 quarantine/ 隔离" : "保留原文件待重试"}` : undefined;
    },
    (res) => {
      if (!res || typeof res !== "object") return false;
      const r = res as { casConflictTrackingNos?: unknown; skippedReversalCount?: unknown; negativeNetTrackingNos?: unknown; notFoundTrackingNos?: unknown };
      const conflicts = Array.isArray(r.casConflictTrackingNos) ? r.casConflictTrackingNos.filter(Boolean) : [];
      const negs = Array.isArray(r.negativeNetTrackingNos) ? r.negativeNetTrackingNos.filter(Boolean) : [];
      const notFound = Array.isArray(r.notFoundTrackingNos) ? r.notFoundTrackingNos.filter(Boolean) : [];
      const skippedRev = typeof r.skippedReversalCount === "number" ? r.skippedReversalCount : 0;
      const hasDeferredNotFound = notFound.length > 0 && deferredUnpairedOrders.length > 0;
      return negs.length > 0 && conflicts.length === 0 && skippedRev === 0 && !hasDeferredNotFound;
    },
  );

  const nextProcessedHashes = sanitizeProcessedCsvHashes(workingHashes, MAX_PROCESSED_CSV_HASHES) ?? {};
  if (hashesChanged) opts.onProcessedHashesChange?.(nextProcessedHashes);
  return {
    scannedFiles: candidates.length, skippedDuplicateFiles, ingestedFiles, deferredUnpairedOrders, warnings, errors,
    ...(quarantinedFiles.length > 0 ? { quarantinedFiles } : {}),
    ...(skippedOrderErrors.length > 0 ? { skippedOrderErrors } : {}),
    ...(retryableRemainderFiles.length > 0 ? { retryableRemainderFiles } : {}),
    committedOrders, committedRefunds, committedLogistics, committedBills,
    committedRefundExternalIds,
    ...(Object.keys(committedRefundParentByExternalId).length > 0 ? { committedRefundParentByExternalId } : {}),
    cancelPickupPendingPackageIds: [...cancelPickupSet], nextProcessedHashes,
  };
}
