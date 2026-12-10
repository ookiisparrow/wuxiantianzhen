import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  parseDouyinSpreadsheetBuffer,
  type DetectedDouyinCsvKind,
  type ParsedDouyinCsvBundle,
  type ParsedDouyinLogisticsCsvRow,
  type ParsedDouyinOrderCsvRow,
  type ParsedDouyinRefundCsvRow,
  type ParsedDouyinShippingBillCsvRow,
} from "@wxtz/shared";
import { MAX_PROCESSED_CSV_HASHES, sanitizeProcessedCsvHashes } from "./stateStore.ts";

export const DEFAULT_MAX_PAIR_AGE_DIFF_MS = 30 * 60_000;
export const DEFAULT_CSV_HOT_FOLDER_CHUNK_SIZE = 250;
export const MAX_CSV_HOT_FOLDER_CHUNK_SIZE = 250;
export const UNPAIRED_ORDERS_DEFER_REASON =
  "未检测到同批次售后导出表（2 跳），按 Fail-Closed 暂缓订单入库防漏拦退单";

const TEMP_FILE_SUFFIXES = [".crdownload", ".part", ".tmp", ".download", ".partial"] as const;
const SUPPORTED_SPREADSHEET_EXTS = new Set([".csv", ".xlsx"]);
const FATAL_STRUCTURAL_WARNING_RE = /缺少(?:必需)?列|内容为空|未能识别|未在.*找到工作表|解压失败|解析.*失败/;

export interface CsvHotFolderCloudClient {
  invoke<T = unknown>(action: string, payload?: Record<string, unknown>): Promise<T>;
}

export interface CsvHotFolderScanOptions {
  hotFolderDir: string;
  cloud?: CsvHotFolderCloudClient;
  doudianShopId?: string;
  processedHashes?: Record<string, number>;
  onProcessedHashesChange?: (next: Record<string, number>) => void;
  maxPairAgeDiffMs?: number;
  chunkSize?: number;
  archiveProcessed?: boolean;
  nowFn?: () => number;
}

export interface CsvHotFolderIngestedFile {
  fileName: string;
  sha256: string;
  kind: DetectedDouyinCsvKind;
  rowCount: number;
  warnings?: string[];
}

export interface CsvHotFolderDeferredOrderFile {
  fileName: string;
  sha256: string;
  rowCount: number;
  reason: string;
}

export interface CsvHotFolderScanResult {
  scannedFiles: number;
  skippedDuplicateFiles: number;
  ingestedFiles: CsvHotFolderIngestedFile[];
  deferredUnpairedOrders: CsvHotFolderDeferredOrderFile[];
  warnings: string[];
  errors: string[];
  committedOrders: number;
  committedRefunds: number;
  committedLogistics: number;
  committedBills: number;
  cancelPickupPendingPackageIds: string[];
  nextProcessedHashes: Record<string, number>;
}

export interface CsvHotFolderWatcherOptions extends CsvHotFolderScanOptions {
  pollIntervalMs?: number;
  debounceMs?: number;
  onScanComplete?: (result: CsvHotFolderScanResult) => void;
  onError?: (error: unknown) => void;
}

export interface CsvHotFolderWatcher {
  start(): void;
  stop(): void;
  scanNow(): Promise<CsvHotFolderScanResult>;
  isRunning(): boolean;
}

interface CandidateSpreadsheetFile {
  fileName: string;
  filePath: string;
  mtimeMs: number;
}

interface ParsedFileBase {
  fileName: string;
  filePath: string;
  sha256: string;
  mtimeMs: number;
  rowCount: number;
  warnings?: string[];
}

interface ParsedOrdersFile extends ParsedFileBase {
  kind: "orders";
  rows: ParsedDouyinOrderCsvRow[];
}

interface ParsedRefundsFile extends ParsedFileBase {
  kind: "refunds";
  rows: ParsedDouyinRefundCsvRow[];
  closedRefundExternalIds: string[];
}

interface ParsedLogisticsFile extends ParsedFileBase {
  kind: "logistics";
  rows: ParsedDouyinLogisticsCsvRow[];
}

interface ParsedShippingBillsFile extends ParsedFileBase {
  kind: "shipping_bills";
  bills: ParsedDouyinShippingBillCsvRow[];
}

interface CommitDouyinCsvResponse {
  cancelPickupPendingPackageIds?: unknown;
}

function isSupportedHotFolderFileName(fileName: string): boolean {
  if (!fileName || fileName.startsWith(".") || fileName.startsWith("~$")) return false;
  const lower = fileName.toLowerCase();
  for (const suffix of TEMP_FILE_SUFFIXES) {
    if (lower.endsWith(suffix)) return false;
  }
  const ext = path.extname(lower);
  return SUPPORTED_SPREADSHEET_EXTS.has(ext);
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function normalizeChunkSize(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) {
    return DEFAULT_CSV_HOT_FOLDER_CHUNK_SIZE;
  }
  return Math.max(1, Math.min(MAX_CSV_HOT_FOLDER_CHUNK_SIZE, Math.floor(raw)));
}

function normalizeMaxPairAgeDiffMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return DEFAULT_MAX_PAIR_AGE_DIFF_MS;
  }
  return Math.floor(raw);
}

function collectCancelPickupIds(response: unknown, target: Set<string>): void {
  if (!response || typeof response !== "object" || Array.isArray(response)) return;
  const ids = (response as CommitDouyinCsvResponse).cancelPickupPendingPackageIds;
  if (!Array.isArray(ids)) return;
  for (const id of ids) {
    if (typeof id === "string" && id.trim()) {
      target.add(id.trim());
    }
  }
}

function archiveFileSafely(hotFolderDir: string, filePath: string, fileName: string, sha256: string): void {
  if (!fs.existsSync(filePath)) return;
  const processedDir = path.join(hotFolderDir, "processed");
  fs.mkdirSync(processedDir, { recursive: true });

  const parsed = path.parse(fileName);
  const shortHash = sha256.slice(0, 8);
  let targetPath = path.join(processedDir, fileName);
  if (fs.existsSync(targetPath)) {
    targetPath = path.join(processedDir, `${parsed.name}.${shortHash}${parsed.ext}`);
    let counter = 1;
    while (fs.existsSync(targetPath)) {
      targetPath = path.join(processedDir, `${parsed.name}.${shortHash}.${counter}${parsed.ext}`);
      counter++;
    }
  }

  try {
    fs.renameSync(filePath, targetPath);
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
    if (code === "EXDEV") {
      fs.copyFileSync(filePath, targetPath);
      fs.unlinkSync(filePath);
      return;
    }
    throw err;
  }
}

function dedupeOrdersLatestWins(files: readonly ParsedOrdersFile[]): ParsedDouyinOrderCsvRow[] {
  const byExtId = new Map<string, ParsedDouyinOrderCsvRow>();
  for (const file of files) {
    for (const row of file.rows) {
      const extId = row.externalOrderId.trim();
      if (!extId) continue;
      if (byExtId.has(extId)) {
        byExtId.delete(extId);
      }
      byExtId.set(extId, row);
    }
  }
  return [...byExtId.values()];
}

function dedupeRefunds(files: readonly ParsedRefundsFile[]): {
  refundRows: ParsedDouyinRefundCsvRow[];
  closedRefundExternalIds: string[];
} {
  const seenRefundKeys = new Set<string>();
  const refundRows: ParsedDouyinRefundCsvRow[] = [];
  const activeExtIds = new Set<string>();
  const closedSet = new Set<string>();

  for (const file of files) {
    for (const row of file.rows) {
      const extId = row.externalOrderId.trim();
      if (!extId) continue;
      activeExtIds.add(extId);
      const dedupeKey = `${extId}|${row.refundStatus}|${row.stage ?? ""}|${row.returnTrackingNo ?? ""}`;
      if (seenRefundKeys.has(dedupeKey)) continue;
      seenRefundKeys.add(dedupeKey);
      refundRows.push(row);
    }
    for (const closedId of file.closedRefundExternalIds) {
      const clean = closedId.trim();
      if (clean) closedSet.add(clean);
    }
  }

  const closedRefundExternalIds = [...closedSet].filter((id) => !activeExtIds.has(id));
  return { refundRows, closedRefundExternalIds };
}

function collectOrderIdsInChunk(orders: readonly ParsedDouyinOrderCsvRow[]): Set<string> {
  const ids = new Set<string>();
  for (const row of orders) {
    const extId = row.externalOrderId.trim();
    if (extId) ids.add(extId);
    const parentId = row.parentExternalOrderId?.trim();
    if (parentId) ids.add(parentId);
  }
  return ids;
}

function buildMatchingRefundSubset(
  ordersChunk: readonly ParsedDouyinOrderCsvRow[],
  refundsByExtId: ReadonlyMap<string, readonly ParsedDouyinRefundCsvRow[]>,
  limit: number,
): ParsedDouyinRefundCsvRow[] {
  if (ordersChunk.length === 0 || refundsByExtId.size === 0) return [];
  const targetIds = collectOrderIdsInChunk(ordersChunk);
  const matched: ParsedDouyinRefundCsvRow[] = [];
  for (const extId of targetIds) {
    const rows = refundsByExtId.get(extId);
    if (!rows) continue;
    for (const row of rows) {
      matched.push(row);
      if (matched.length >= limit) return matched;
    }
  }
  return matched;
}

function partitionRefundsForFirstOrderChunk(
  firstOrderChunk: readonly ParsedDouyinOrderCsvRow[],
  allRefunds: readonly ParsedDouyinRefundCsvRow[],
): ParsedDouyinRefundCsvRow[] {
  if (firstOrderChunk.length === 0 || allRefunds.length <= 1) return [...allRefunds];
  const firstOrderIds = collectOrderIdsInChunk(firstOrderChunk);
  const prioritized: ParsedDouyinRefundCsvRow[] = [];
  const rest: ParsedDouyinRefundCsvRow[] = [];
  for (const row of allRefunds) {
    if (firstOrderIds.has(row.externalOrderId.trim())) {
      prioritized.push(row);
    } else {
      rest.push(row);
    }
  }
  return [...prioritized, ...rest];
}

function listCandidateFiles(hotFolderDir: string): CandidateSpreadsheetFile[] {
  if (!hotFolderDir || !fs.existsSync(hotFolderDir)) return [];
  let dirStat: fs.Stats;
  try {
    dirStat = fs.statSync(hotFolderDir);
  } catch {
    return [];
  }
  if (!dirStat.isDirectory()) return [];

  const entries = fs.readdirSync(hotFolderDir, { withFileTypes: true });
  const candidates: CandidateSpreadsheetFile[] = [];
  for (const entry of entries) {
    const fileName = entry.name;
    if (!isSupportedHotFolderFileName(fileName)) continue;
    if (entry.isDirectory()) continue;
    const filePath = path.join(hotFolderDir, fileName);
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      candidates.push({ fileName, filePath, mtimeMs: stat.mtimeMs });
    } catch {
      // File may have been moved or removed mid-scan; skip cleanly
    }
  }

  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.fileName.localeCompare(b.fileName));
  return candidates;
}

function parseSpreadsheetFile(bytes: Uint8Array, fileName: string): ParsedDouyinCsvBundle {
  return parseDouyinSpreadsheetBuffer(bytes, fileName, (buf) => zlib.inflateRawSync(buf));
}

export async function scanAndIngestCsvHotFolder(opts: CsvHotFolderScanOptions): Promise<CsvHotFolderScanResult> {
  const nowFn = opts.nowFn ?? Date.now;
  const maxPairAgeDiffMs = normalizeMaxPairAgeDiffMs(opts.maxPairAgeDiffMs);
  const chunkSize = normalizeChunkSize(opts.chunkSize);
  const archiveProcessed = opts.archiveProcessed !== false;
  const doudianShopId = opts.doudianShopId?.trim() || undefined;

  const workingHashes: Record<string, number> = {
    ...(sanitizeProcessedCsvHashes(opts.processedHashes, MAX_PROCESSED_CSV_HASHES) ?? {}),
  };
  let hashesChanged = false;

  const ingestedFiles: CsvHotFolderIngestedFile[] = [];
  const deferredUnpairedOrders: CsvHotFolderDeferredOrderFile[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const cancelPickupSet = new Set<string>();

  let skippedDuplicateFiles = 0;
  let committedOrders = 0;
  let committedRefunds = 0;
  let committedLogistics = 0;
  let committedBills = 0;

  const candidates = listCandidateFiles(opts.hotFolderDir);
  const scannedFiles = candidates.length;

  const ordersFiles: ParsedOrdersFile[] = [];
  const refundsFiles: ParsedRefundsFile[] = [];
  const logisticsFiles: ParsedLogisticsFile[] = [];
  const shippingBillFiles: ParsedShippingBillsFile[] = [];

  for (const candidate of candidates) {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(candidate.filePath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${candidate.fileName}: 读取文件失败 (${msg})`);
      continue;
    }

    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    if (Object.prototype.hasOwnProperty.call(workingHashes, sha256)) {
      skippedDuplicateFiles++;
      continue;
    }

    let bundle: ParsedDouyinCsvBundle;
    try {
      bundle = parseSpreadsheetFile(bytes, candidate.fileName);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${candidate.fileName}: 解析表格失败 (${msg})`);
      continue;
    }

    if (bundle.kind === "unknown") {
      const reason = bundle.warnings.length > 0 ? bundle.warnings.join("；") : "未能识别抖店导出表类型";
      errors.push(`${candidate.fileName}: ${reason}`);
      continue;
    }

    const parsedRowCount =
      bundle.kind === "orders"
        ? (bundle.orderRows ?? []).length
        : bundle.kind === "refunds"
          ? (bundle.refundRows ?? []).length + (bundle.closedRefundExternalIds ?? []).length
          : bundle.kind === "logistics"
            ? (bundle.logisticsRows ?? []).length
            : (bundle.shippingBillRows ?? []).length;

    const bundleErrors = Array.isArray((bundle as { errors?: unknown }).errors)
      ? ((bundle as { errors?: unknown[] }).errors ?? []).map((e) => String(e)).filter(Boolean)
      : [];
    const fatalWarnings = bundle.warnings.filter((w) => FATAL_STRUCTURAL_WARNING_RE.test(w));

    if (bundleErrors.length > 0 || fatalWarnings.length > 0) {
      const reasons = [
        ...bundleErrors,
        ...fatalWarnings,
        ...bundle.warnings.filter((w) => !FATAL_STRUCTURAL_WARNING_RE.test(w)),
      ];
      errors.push(`${candidate.fileName}: ${reasons.join("；")}`);
      continue;
    }

    if (bundle.warnings.length > 0 && parsedRowCount === 0) {
      errors.push(`${candidate.fileName}: 无有效可入库行 (${bundle.warnings.join("；")})`);
      continue;
    }

    const fileWarnings = bundle.warnings.length > 0 ? [...bundle.warnings] : undefined;
    if (fileWarnings) {
      for (const w of fileWarnings) {
        warnings.push(`${candidate.fileName}: ${w}`);
      }
    }

    switch (bundle.kind) {
      case "orders": {
        const rows = bundle.orderRows ?? [];
        ordersFiles.push({
          fileName: candidate.fileName,
          filePath: candidate.filePath,
          sha256,
          mtimeMs: candidate.mtimeMs,
          kind: "orders",
          rows,
          rowCount: rows.length,
          ...(fileWarnings ? { warnings: fileWarnings } : {}),
        });
        break;
      }
      case "refunds": {
        const rows = bundle.refundRows ?? [];
        refundsFiles.push({
          fileName: candidate.fileName,
          filePath: candidate.filePath,
          sha256,
          mtimeMs: candidate.mtimeMs,
          kind: "refunds",
          rows,
          closedRefundExternalIds: bundle.closedRefundExternalIds ?? [],
          rowCount: rows.length,
          ...(fileWarnings ? { warnings: fileWarnings } : {}),
        });
        break;
      }
      case "logistics": {
        const rows = bundle.logisticsRows ?? [];
        logisticsFiles.push({
          fileName: candidate.fileName,
          filePath: candidate.filePath,
          sha256,
          mtimeMs: candidate.mtimeMs,
          kind: "logistics",
          rows,
          rowCount: rows.length,
          ...(fileWarnings ? { warnings: fileWarnings } : {}),
        });
        break;
      }
      case "shipping_bills": {
        const bills = bundle.shippingBillRows ?? [];
        shippingBillFiles.push({
          fileName: candidate.fileName,
          filePath: candidate.filePath,
          sha256,
          mtimeMs: candidate.mtimeMs,
          kind: "shipping_bills",
          bills,
          rowCount: bills.length,
          ...(fileWarnings ? { warnings: fileWarnings } : {}),
        });
        break;
      }
      default: {
        const _exhaustive: never = bundle.kind;
        errors.push(`${candidate.fileName}: 未知表格类型 ${String(_exhaustive)}`);
      }
    }
  }

  const markFileCommitted = (file: ParsedFileBase & { kind: DetectedDouyinCsvKind }): void => {
    const processedAt = nowFn();
    workingHashes[file.sha256] = processedAt;
    hashesChanged = true;
    ingestedFiles.push({
      fileName: file.fileName,
      sha256: file.sha256,
      kind: file.kind,
      rowCount: file.rowCount,
      ...(file.warnings && file.warnings.length > 0 ? { warnings: file.warnings } : {}),
    });
    if (archiveProcessed) {
      try {
        archiveFileSafely(opts.hotFolderDir, file.filePath, file.fileName, file.sha256);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${file.fileName}: 已入库但归档至 processed 失败 (${msg})`);
      }
    }
  };

  // Fail-Closed Jump 1 + Jump 2 Atomic Pairing Invariant
  const pairedOrdersFiles: ParsedOrdersFile[] = [];
  for (const orderFile of ordersFiles) {
    const hasFreshRefundPair = refundsFiles.some(
      (refundFile) => Math.abs(orderFile.mtimeMs - refundFile.mtimeMs) <= maxPairAgeDiffMs,
    );
    if (hasFreshRefundPair) {
      pairedOrdersFiles.push(orderFile);
    } else {
      deferredUnpairedOrders.push({
        fileName: orderFile.fileName,
        sha256: orderFile.sha256,
        rowCount: orderFile.rowCount,
        reason: UNPAIRED_ORDERS_DEFER_REASON,
      });
    }
  }

  if (refundsFiles.length > 0) {
    const mergedOrderRows = dedupeOrdersLatestWins(pairedOrdersFiles);
    const { refundRows: dedupedRefundRows, closedRefundExternalIds } = dedupeRefunds(refundsFiles);

    const orderChunks = chunkArray(mergedOrderRows, chunkSize);
    const orderedRefundRows = partitionRefundsForFirstOrderChunk(orderChunks[0] ?? [], dedupedRefundRows);
    const refundChunks = chunkArray(orderedRefundRows, chunkSize);
    const closedChunks = chunkArray(closedRefundExternalIds, chunkSize);

    const refundsByExtId = new Map<string, ParsedDouyinRefundCsvRow[]>();
    for (const rr of orderedRefundRows) {
      const extId = rr.externalOrderId.trim();
      if (!extId) continue;
      const list = refundsByExtId.get(extId);
      if (list) list.push(rr);
      else refundsByExtId.set(extId, [rr]);
    }

    let pairCommitOk = true;
    if (opts.cloud && (orderChunks.length > 0 || refundChunks.length > 0 || closedChunks.length > 0)) {
      try {
        const firstOrderChunk = orderChunks[0] ?? [];
        const firstRefundChunk = refundChunks[0] ?? [];
        const firstClosedChunk = closedChunks[0] ?? [];

        const firstRes = await opts.cloud.invoke("admin.commitDouyinCsv", {
          orderRows: firstOrderChunk,
          refundRows: firstRefundChunk,
          ...(firstClosedChunk.length > 0 ? { closedRefundExternalIds: firstClosedChunk } : {}),
          confirmZeroRefundsToday: orderedRefundRows.length === 0,
          ...(doudianShopId ? { doudianShopId } : {}),
        });
        collectCancelPickupIds(firstRes, cancelPickupSet);

        for (let i = 1; i < orderChunks.length; i++) {
          const orderChunk = orderChunks[i]!;
          const matchedRefunds = buildMatchingRefundSubset(orderChunk, refundsByExtId, chunkSize);
          const res = await opts.cloud.invoke("admin.commitDouyinCsv", {
            orderRows: orderChunk,
            refundRows: matchedRefunds,
            confirmZeroRefundsToday: true,
            ...(doudianShopId ? { doudianShopId } : {}),
          });
          collectCancelPickupIds(res, cancelPickupSet);
        }

        for (let j = 1; j < refundChunks.length; j++) {
          const res = await opts.cloud.invoke("admin.commitDouyinCsv", {
            orderRows: [],
            refundRows: refundChunks[j]!,
            confirmZeroRefundsToday: true,
            ...(doudianShopId ? { doudianShopId } : {}),
          });
          collectCancelPickupIds(res, cancelPickupSet);
        }

        for (let k = 1; k < closedChunks.length; k++) {
          const res = await opts.cloud.invoke("admin.commitDouyinCsv", {
            orderRows: [],
            refundRows: [],
            closedRefundExternalIds: closedChunks[k]!,
            confirmZeroRefundsToday: true,
            ...(doudianShopId ? { doudianShopId } : {}),
          });
          collectCancelPickupIds(res, cancelPickupSet);
        }

        committedOrders += mergedOrderRows.length;
        committedRefunds += orderedRefundRows.length;
      } catch (err) {
        pairCommitOk = false;
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`订单/售后批次入库失败: ${msg}`);
      }
    }

    if (pairCommitOk) {
      for (const file of pairedOrdersFiles) {
        markFileCommitted(file);
      }
      for (const file of refundsFiles) {
        markFileCommitted(file);
      }
    }
  }

  // Jump 3: Logistics (包裹中心)
  for (const file of logisticsFiles) {
    let fileOk = true;
    if (opts.cloud && file.rows.length > 0) {
      try {
        for (const chunk of chunkArray(file.rows, chunkSize)) {
          await opts.cloud.invoke("admin.importDouyinLogistics", { rows: chunk });
        }
        committedLogistics += file.rows.length;
      } catch (err) {
        fileOk = false;
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${file.fileName}: 物流回导入库失败 (${msg})`);
      }
    }
    if (fileOk) {
      markFileCommitted(file);
    }
  }

  // Jump 4: Shipping Bills (在线寄件运费账单)
  for (const file of shippingBillFiles) {
    let fileOk = true;
    if (opts.cloud && file.bills.length > 0) {
      try {
        for (const chunk of chunkArray(file.bills, chunkSize)) {
          await opts.cloud.invoke("admin.reconcileDouyinShippingBills", { bills: chunk });
        }
        committedBills += file.bills.length;
      } catch (err) {
        fileOk = false;
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${file.fileName}: 运费账单对账失败 (${msg})`);
      }
    }
    if (fileOk) {
      markFileCommitted(file);
    }
  }

  const nextProcessedHashes = sanitizeProcessedCsvHashes(workingHashes, MAX_PROCESSED_CSV_HASHES) ?? {};
  if (hashesChanged) {
    opts.onProcessedHashesChange?.(nextProcessedHashes);
  }

  return {
    scannedFiles,
    skippedDuplicateFiles,
    ingestedFiles,
    deferredUnpairedOrders,
    warnings,
    errors,
    committedOrders,
    committedRefunds,
    committedLogistics,
    committedBills,
    cancelPickupPendingPackageIds: [...cancelPickupSet],
    nextProcessedHashes,
  };
}

export function createCsvHotFolderWatcher(opts: CsvHotFolderWatcherOptions): CsvHotFolderWatcher {
  const pollIntervalMs =
    typeof opts.pollIntervalMs === "number" && Number.isFinite(opts.pollIntervalMs) && opts.pollIntervalMs >= 100
      ? Math.floor(opts.pollIntervalMs)
      : 15_000;
  const debounceMs =
    typeof opts.debounceMs === "number" && Number.isFinite(opts.debounceMs) && opts.debounceMs >= 0
      ? Math.floor(opts.debounceMs)
      : 800;

  let running = false;
  let watcher: fs.FSWatcher | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightScan: Promise<CsvHotFolderScanResult> | null = null;
  let rescanRequested = false;
  let currentHashes: Record<string, number> = {
    ...(sanitizeProcessedCsvHashes(opts.processedHashes, MAX_PROCESSED_CSV_HASHES) ?? {}),
  };

  const tryAttachFsWatcher = (): void => {
    if (!running || watcher || !opts.hotFolderDir) return;
    if (!fs.existsSync(opts.hotFolderDir)) return;
    try {
      const nextWatcher = fs.watch(opts.hotFolderDir, { persistent: false }, (_eventType, rawName) => {
        if (!running) return;
        if (typeof rawName === "string" && rawName) {
          if (rawName === "processed" || !isSupportedHotFolderFileName(rawName)) {
            return;
          }
        }
        scheduleDebouncedScan();
      });
      nextWatcher.on("error", (err) => {
        opts.onError?.(err);
        try { nextWatcher.close(); } catch {}
        if (watcher === nextWatcher) {
          watcher = null;
        }
      });
      watcher = nextWatcher;
    } catch (err) {
      opts.onError?.(err);
    }
  };

  const scanNow = (): Promise<CsvHotFolderScanResult> => {
    if (inFlightScan) {
      rescanRequested = true;
      return inFlightScan;
    }
    const run = (async () => {
      try {
        tryAttachFsWatcher();
        const result = await scanAndIngestCsvHotFolder({
          ...opts,
          processedHashes: currentHashes,
          onProcessedHashesChange: (next) => {
            currentHashes = next;
            opts.onProcessedHashesChange?.(next);
          },
        });
        currentHashes = result.nextProcessedHashes;
        opts.onScanComplete?.(result);
        return result;
      } catch (err) {
        opts.onError?.(err);
        throw err;
      } finally {
        inFlightScan = null;
        if (rescanRequested && running) {
          rescanRequested = false;
          scheduleDebouncedScan();
        }
      }
    })();
    inFlightScan = run;
    return run;
  };

  const scheduleDebouncedScan = (): void => {
    if (!running) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!running) return;
      void scanNow().catch(() => {
        // Error already forwarded to opts.onError
      });
    }, debounceMs);
    debounceTimer.unref?.();
  };

  const start = (): void => {
    if (running) return;
    running = true;
    tryAttachFsWatcher();
    pollTimer = setInterval(() => {
      if (!running) return;
      tryAttachFsWatcher();
      void scanNow().catch(() => {
        // Error already forwarded to opts.onError
      });
    }, pollIntervalMs);
    pollTimer.unref?.();
  };

  const stop = (): void => {
    running = false;
    rescanRequested = false;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (watcher) {
      try { watcher.close(); } catch {}
      watcher = null;
    }
  };

  return {
    start,
    stop,
    scanNow,
    isRunning: () => running,
  };
}
