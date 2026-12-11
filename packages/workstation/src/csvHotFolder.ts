import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  parseDouyinSpreadsheetBuffer,
  type DetectedDouyinCsvKind,
  type ParsedDouyinLogisticsCsvRow,
  type ParsedDouyinOrderCsvRow,
  type ParsedDouyinRefundCsvRow,
  type ParsedDouyinShippingBillCsvRow,
} from "@wxtz/shared";
import { commitDouyinBatchToCloud } from "./domainHelpers.ts";
import { chunkArray, errMsg } from "./fsUtils.ts";
import { MAX_PROCESSED_CSV_HASHES, sanitizeProcessedCsvHashes } from "./stateStore.ts";

export const DEFAULT_MAX_PAIR_AGE_DIFF_MS = 30 * 60_000;
export const DEFAULT_CSV_HOT_FOLDER_CHUNK_SIZE = 250;
export const MAX_CSV_HOT_FOLDER_CHUNK_SIZE = 250;
export const MAX_CLOUD_SHIPPING_BILL_BATCH_SIZE = 5000;
export const UNPAIRED_ORDERS_DEFER_REASON = "未检测到同批次售后导出表（2 跳），按 Fail-Closed 暂缓订单入库防漏拦退单";

const TEMP_SUFFIXES = [".crdownload", ".part", ".tmp", ".download", ".partial"] as const;
const SUPPORTED_EXTS = new Set([".csv", ".xlsx", ".zip"]);
const FATAL_WARN_RE = /缺少(?:必需)?列|内容为空|未能识别|未在.*找到工作表|解压失败|解析.*失败|售后状态无法识别|科学计数法|被 Excel 截断|订单号为空|商家编码为空|数量非法|金额非法/;

export interface CsvHotFolderCloudClient { invoke<T = unknown>(action: string, payload?: Record<string, unknown>): Promise<T>; }
export interface CsvHotFolderScanOptions {
  hotFolderDir: string; cloud?: CsvHotFolderCloudClient; doudianShopId?: string;
  processedHashes?: Record<string, number>; onProcessedHashesChange?: (next: Record<string, number>) => void;
  maxPairAgeDiffMs?: number; chunkSize?: number; archiveProcessed?: boolean; nowFn?: () => number;
}
export interface CsvHotFolderIngestedFile { fileName: string; sha256: string; kind: DetectedDouyinCsvKind; rowCount: number; warnings?: string[]; }
export interface CsvHotFolderDeferredOrderFile { fileName: string; sha256: string; rowCount: number; reason: string; }
export interface CsvHotFolderScanResult {
  scannedFiles: number; skippedDuplicateFiles: number; ingestedFiles: CsvHotFolderIngestedFile[];
  deferredUnpairedOrders: CsvHotFolderDeferredOrderFile[]; warnings: string[]; errors: string[];
  committedOrders: number; committedRefunds: number; committedLogistics: number; committedBills: number;
  committedRefundExternalIds: string[];
  cancelPickupPendingPackageIds: string[]; nextProcessedHashes: Record<string, number>;
}

interface ParsedFileBase { fileName: string; filePath: string; sha256: string; mtimeMs: number; rowCount: number; warnings?: string[]; }
type ParsedOrdersFile = ParsedFileBase & { kind: "orders"; rows: ParsedDouyinOrderCsvRow[] };
type ParsedRefundsFile = ParsedFileBase & { kind: "refunds"; rows: ParsedDouyinRefundCsvRow[]; closedRefundExternalIds: string[]; alreadyProcessedHash?: boolean };
type ParsedLogisticsFile = ParsedFileBase & { kind: "logistics"; rows: ParsedDouyinLogisticsCsvRow[] };
type ParsedBillsFile = ParsedFileBase & { kind: "shipping_bills"; bills: ParsedDouyinShippingBillCsvRow[] };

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
  try { if (!fs.statSync(dir).isDirectory()) return []; } catch { return []; }
  const out: Array<{ fileName: string; filePath: string; mtimeMs: number }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!isSupportedName(entry.name) || entry.isDirectory()) continue;
    const filePath = path.join(dir, entry.name);
    try { const st = fs.statSync(filePath); if (st.isFile()) out.push({ fileName: entry.name, filePath, mtimeMs: st.mtimeMs }); } catch {}
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs || a.fileName.localeCompare(b.fileName));
}

export async function scanAndIngestCsvHotFolder(opts: CsvHotFolderScanOptions): Promise<CsvHotFolderScanResult> {
  const nowFn = opts.nowFn ?? Date.now;
  const maxPairAgeDiffMs = typeof opts.maxPairAgeDiffMs === "number" && Number.isFinite(opts.maxPairAgeDiffMs) && opts.maxPairAgeDiffMs >= 0
    ? Math.floor(opts.maxPairAgeDiffMs) : DEFAULT_MAX_PAIR_AGE_DIFF_MS;
  const chunkSize = typeof opts.chunkSize === "number" && Number.isFinite(opts.chunkSize) && opts.chunkSize >= 1
    ? Math.max(1, Math.min(MAX_CSV_HOT_FOLDER_CHUNK_SIZE, Math.floor(opts.chunkSize))) : DEFAULT_CSV_HOT_FOLDER_CHUNK_SIZE;
  const archiveProcessed = opts.archiveProcessed !== false, doudianShopId = opts.doudianShopId?.trim() || undefined;
  const workingHashes: Record<string, number> = { ...(sanitizeProcessedCsvHashes(opts.processedHashes, MAX_PROCESSED_CSV_HASHES) ?? {}) };
  let hashesChanged = false, skippedDuplicateFiles = 0, committedOrders = 0, committedRefunds = 0, committedLogistics = 0, committedBills = 0;
  const ingestedFiles: CsvHotFolderIngestedFile[] = [], deferredUnpairedOrders: CsvHotFolderDeferredOrderFile[] = [];
  const warnings: string[] = [], errors: string[] = [], cancelPickupSet = new Set<string>();
  const candidates = listCandidateFiles(opts.hotFolderDir);
  const ordersFiles: ParsedOrdersFile[] = [], refundsFiles: ParsedRefundsFile[] = [], logisticsFiles: ParsedLogisticsFile[] = [], shippingBillFiles: ParsedBillsFile[] = [];

  for (const c of candidates) {
    let bytes: Buffer;
    try { bytes = fs.readFileSync(c.filePath); } catch (err) { errors.push(`${c.fileName}: 读取文件失败 (${errMsg(err)})`); continue; }
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const isDuplicateHash = Object.prototype.hasOwnProperty.call(workingHashes, sha256);
    let bundle;
    try { bundle = parseDouyinSpreadsheetBuffer(bytes, c.fileName, (buf) => zlib.inflateRawSync(buf)); }
    catch (err) {
      if (isDuplicateHash) { skippedDuplicateFiles++; continue; }
      errors.push(`${c.fileName}: 解析表格失败 (${errMsg(err)})`);
      continue;
    }
    if (isDuplicateHash && bundle.kind !== "refunds") { skippedDuplicateFiles++; continue; }
    if (bundle.kind === "unknown") { errors.push(`${c.fileName}: ${bundle.warnings.length ? bundle.warnings.join("；") : "未能识别抖店导出表类型"}`); continue; }
    const parsedRowCount = bundle.kind === "orders" ? (bundle.orderRows ?? []).length
      : bundle.kind === "refunds" ? (bundle.refundRows ?? []).length + (bundle.closedRefundExternalIds ?? []).length
      : bundle.kind === "logistics" ? (bundle.logisticsRows ?? []).length : (bundle.shippingBillRows ?? []).length;
    const bundleErrors = Array.isArray((bundle as { errors?: unknown }).errors) ? ((bundle as { errors?: unknown[] }).errors ?? []).map(String).filter(Boolean) : [];
    const fatalWarnings = bundle.warnings.filter((w) => FATAL_WARN_RE.test(w));
    if (bundleErrors.length > 0 || fatalWarnings.length > 0) {
      if (isDuplicateHash) { skippedDuplicateFiles++; continue; }
      errors.push(`${c.fileName}: ${[...bundleErrors, ...fatalWarnings, ...bundle.warnings.filter((w) => !FATAL_WARN_RE.test(w))].join("；")}`);
      continue;
    }
    if (bundle.warnings.length > 0 && parsedRowCount === 0) {
      if (isDuplicateHash) { skippedDuplicateFiles++; continue; }
      errors.push(`${c.fileName}: 无有效可入库行 (${bundle.warnings.join("；")})`);
      continue;
    }
    const fileWarnings = bundle.warnings.length > 0 ? [...bundle.warnings] : undefined;
    if (!isDuplicateHash) for (const w of fileWarnings ?? []) warnings.push(`${c.fileName}: ${w}`);
    const base: Omit<ParsedFileBase, "rowCount"> = { fileName: c.fileName, filePath: c.filePath, sha256, mtimeMs: c.mtimeMs, ...(fileWarnings ? { warnings: fileWarnings } : {}) };
    if (bundle.kind === "orders") ordersFiles.push({ ...base, kind: "orders", rows: bundle.orderRows ?? [], rowCount: (bundle.orderRows ?? []).length });
    else if (bundle.kind === "refunds") refundsFiles.push({ ...base, kind: "refunds", rows: bundle.refundRows ?? [], closedRefundExternalIds: bundle.closedRefundExternalIds ?? [], rowCount: (bundle.refundRows ?? []).length, ...(isDuplicateHash ? { alreadyProcessedHash: true } : {}) });
    else if (bundle.kind === "logistics") logisticsFiles.push({ ...base, kind: "logistics", rows: bundle.logisticsRows ?? [], rowCount: (bundle.logisticsRows ?? []).length });
    else shippingBillFiles.push({ ...base, kind: "shipping_bills", bills: bundle.shippingBillRows ?? [], rowCount: (bundle.shippingBillRows ?? []).length });
  }

  const markCommitted = (file: ParsedFileBase & { kind: DetectedDouyinCsvKind }, skipHashRecord = false) => {
    if (!skipHashRecord) {
      workingHashes[file.sha256] = nowFn();
      hashesChanged = true;
    }
    ingestedFiles.push({ fileName: file.fileName, sha256: file.sha256, kind: file.kind, rowCount: file.rowCount, ...(file.warnings?.length ? { warnings: file.warnings } : {}) });
    if (archiveProcessed) {
      try { archiveFileSafely(opts.hotFolderDir, file.filePath, file.fileName, file.sha256); }
      catch (err) { errors.push(`${file.fileName}: 已入库但归档至 processed 失败 (${errMsg(err)})`); }
    }
  };

  const pairedOrdersFiles: ParsedOrdersFile[] = [];
  for (const ofile of ordersFiles) {
    if (refundsFiles.some((rf) => Math.abs(ofile.mtimeMs - rf.mtimeMs) <= maxPairAgeDiffMs)) pairedOrdersFiles.push(ofile);
    else deferredUnpairedOrders.push({ fileName: ofile.fileName, sha256: ofile.sha256, rowCount: ofile.rowCount, reason: UNPAIRED_ORDERS_DEFER_REASON });
  }

  const activeRefundsFiles: ParsedRefundsFile[] = [];
  for (const rf of refundsFiles) {
    const usedForPairing = pairedOrdersFiles.some((of) => Math.abs(of.mtimeMs - rf.mtimeMs) <= maxPairAgeDiffMs);
    if (rf.alreadyProcessedHash && !usedForPairing) {
      skippedDuplicateFiles++;
      continue;
    }
    if (rf.alreadyProcessedHash && rf.warnings?.length) {
      for (const w of rf.warnings) warnings.push(`${rf.fileName}: ${w}`);
    }
    activeRefundsFiles.push(rf);
  }

  let committedRefundExternalIds: string[] = [];
  if (activeRefundsFiles.length > 0) {
    const orderByExt = new Map<string, ParsedDouyinOrderCsvRow>();
    for (const f of pairedOrdersFiles) for (const r of f.rows) { const id = r.externalOrderId.trim(); if (id) { orderByExt.delete(id); orderByExt.set(id, r); } }
    const mergedOrders = [...orderByExt.values()];
    const seenRefund = new Set<string>(), activeIds = new Set<string>(), closedSet = new Set<string>(), mergedRefunds: ParsedDouyinRefundCsvRow[] = [];
    for (const f of activeRefundsFiles) {
      for (const r of f.rows) {
        const id = r.externalOrderId.trim();
        if (!id) continue;
        activeIds.add(id);
        if (r.parentExternalOrderId?.trim()) activeIds.add(r.parentExternalOrderId.trim());
        const key = `${id}|${r.refundStatus}|${r.stage ?? ""}|${r.returnTrackingNo ?? ""}`;
        if (!seenRefund.has(key)) { seenRefund.add(key); mergedRefunds.push(r); }
      }
      for (const cid of f.closedRefundExternalIds) if (cid.trim()) closedSet.add(cid.trim());
    }
    const closedIds = [...closedSet].filter((id) => !activeIds.has(id));
    let pairCommitOk = true;
    if (opts.cloud && (mergedOrders.length > 0 || mergedRefunds.length > 0 || closedIds.length > 0)) {
      try {
        const summary = await commitDouyinBatchToCloud({
          cloud: opts.cloud, orderRows: mergedOrders, refundRows: mergedRefunds, closedRefundExternalIds: closedIds,
          doudianShopId, chunkSize, closedChunkSize: chunkSize, skipWhenAllEmpty: true,
        });
        for (const id of summary.cancelPickupPendingPackageIds ?? []) cancelPickupSet.add(id);
        committedOrders += mergedOrders.length; committedRefunds += mergedRefunds.length;
        committedRefundExternalIds = [...activeIds];
      } catch (err) { pairCommitOk = false; errors.push(`订单/售后批次入库失败: ${errMsg(err)}`); }
    }
    if (pairCommitOk) {
      for (const f of pairedOrdersFiles) markCommitted(f);
      for (const f of activeRefundsFiles) {
        const isZeroRefundEmpty = f.rows.length === 0 && f.closedRefundExternalIds.length === 0;
        markCommitted(f, isZeroRefundEmpty);
      }
    }
  }

  const commitChunkedFiles = async <T extends ParsedFileBase & { kind: DetectedDouyinCsvKind }, R>(
    files: readonly T[],
    getChunks: (f: T) => readonly (readonly R[])[],
    action: string,
    payloadKey: string,
    failLabel: string,
    checkRes?: (res: unknown) => string | undefined,
  ): Promise<number> => {
    let total = 0;
    for (const f of files) {
      let ok = true;
      const chunkFailures: string[] = [];
      try {
        const chunks = getChunks(f);
        if (opts.cloud) {
          for (const chunk of chunks) {
            if (chunk.length === 0) continue;
            const res = await opts.cloud.invoke(action, { [payloadKey]: chunk });
            total += chunk.length;
            const resErr = checkRes?.(res);
            if (resErr) { ok = false; chunkFailures.push(resErr); }
          }
        }
      } catch (err) {
        ok = false;
        errors.push(`${f.fileName}: ${failLabel} (${errMsg(err)})`);
      }
      if (chunkFailures.length > 0) errors.push(`${f.fileName}: ${failLabel} (${chunkFailures.join("；")})`);
      if (ok) markCommitted(f);
    }
    return total;
  };
  committedLogistics = await commitChunkedFiles(logisticsFiles, (f) => chunkArray(f.rows, chunkSize), "admin.importDouyinLogistics", "rows", "物流回导入库失败");
  committedBills = await commitChunkedFiles(
    shippingBillFiles,
    (f) => chunkShippingBillsByTrackingNo(f.bills, chunkSize),
    "admin.reconcileDouyinShippingBills",
    "bills",
    "运费账单对账失败",
    (res) => {
      const conflicts = res && typeof res === "object" && Array.isArray((res as { casConflictTrackingNos?: unknown }).casConflictTrackingNos)
        ? ((res as { casConflictTrackingNos: unknown[] }).casConflictTrackingNos).map(String).filter(Boolean)
        : [];
      return conflicts.length > 0 ? `并发冲突运单 ${conflicts.length} 笔（${conflicts.slice(0, 5).join(", ")}），保留原文件待重试` : undefined;
    },
  );

  const nextProcessedHashes = sanitizeProcessedCsvHashes(workingHashes, MAX_PROCESSED_CSV_HASHES) ?? {};
  if (hashesChanged) opts.onProcessedHashesChange?.(nextProcessedHashes);
  return {
    scannedFiles: candidates.length, skippedDuplicateFiles, ingestedFiles, deferredUnpairedOrders, warnings, errors,
    committedOrders, committedRefunds, committedLogistics, committedBills,
    committedRefundExternalIds,
    cancelPickupPendingPackageIds: [...cancelPickupSet], nextProcessedHashes,
  };
}
