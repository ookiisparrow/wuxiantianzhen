import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { DoudianListingDraftSpec, StockSyncTarget } from "@wxtz/shared";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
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

function buildWorksheetXml(rows: ReadonlyArray<ReadonlyArray<string | number>>): string {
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
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`;
}

/** Zero-dependency pure-memory OOXML ZIP (.xlsx) builder compatible with Excel, WPS, Doudian import & admin parser. */
export function buildSimpleXlsxBuffer(
  sheetName: string,
  rows: ReadonlyArray<ReadonlyArray<string | number>>,
): Buffer {
  const cleanSheetName = sheetName.replace(/[\\/?*[\]:]/g, "").slice(0, 31) || "Sheet1";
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
          `<sheets><sheet name="${escapeXml(cleanSheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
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
      content: Buffer.from(buildWorksheetXml(rows), "utf8"),
    },
  ];

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = entry.content;
    const compressed = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8
    localHeader.writeUInt16LE(8, 8);      // deflate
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
    centralHeader.writeUInt16LE(0x0800, 8);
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

/** 生成抖店「/ffa/menu_tools/goods_tools -> Excel导入」标准批量建品 .xlsx 兜底文件。 */
export function generateProductImportXlsx(specs: readonly DoudianListingDraftSpec[]): {
  fileName: string;
  buffer: Buffer;
  rowCount: number;
} {
  const header = [
    "商品标题",
    "叶子类目ID",
    "母版商品ID",
    "规格名称",
    "商家编码",
    "售价(元)",
    "初始库存",
    "发货模式",
    "主图本地路径",
    "详情图本地路径",
  ];
  const rows: Array<Array<string | number>> = [header];
  for (const spec of specs) {
    const shipText =
      spec.shipMode.kind === "spot"
        ? `现货(${spec.shipMode.hours}小时)`
        : `全款预售(${spec.shipMode.days}天)`;
    for (const sku of spec.skus) {
      rows.push([
        spec.title,
        spec.leafCategoryId,
        spec.templateProductId,
        sku.specLabel || "默认款",
        sku.skuCode,
        Number((sku.priceFen / 100).toFixed(2)),
        sku.initialSafeStock,
        shipText,
        spec.mainImagePaths.join(";"),
        spec.detailImagePaths.join(";"),
      ]);
    }
  }
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return {
    fileName: `doudian-goods-import-${stamp}.xlsx`,
    buffer: buildSimpleXlsxBuffer("抖店批量建品", rows),
    rowCount: rows.length - 1,
  };
}

/** 生成抖店「/ffa/morder/stock-manage/list -> 批量导入」标准改库存 .xlsx 兜底文件。 */
export function generateStockUpdateXlsx(targets: readonly StockSyncTarget[]): {
  fileName: string;
  buffer: Buffer;
  rowCount: number;
} {
  const header = ["商品ID", "商家编码", "原在架库存", "改后安全库存"];
  const rows: Array<Array<string | number>> = [header];
  for (const t of targets) {
    // Q-02: Respect allowAutoIncrease === false (never raise stock above currentShelfStock)
    if (t.allowAutoIncrease === false) {
      if (typeof t.currentShelfStock !== "number" || t.targetStock >= t.currentShelfStock) {
        continue;
      }
    }
    rows.push([
      t.productId ?? "",
      t.skuCode,
      t.currentShelfStock ?? "",
      t.targetStock,
    ]);
  }
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return {
    fileName: `doudian-stock-sync-${stamp}.xlsx`,
    buffer: buildSimpleXlsxBuffer("抖店批量改库存", rows),
    rowCount: rows.length - 1,
  };
}

export const DEFAULT_XLSX_FALLBACK_DIR = path.join(os.tmpdir(), "wxtz-xlsx-fallback");
const XLSX_FALLBACK_RETENTION_MS = 7 * 24 * 60 * 60_000;

function pruneExpiredFallbackXlsx(dir: string, keepFileName: string, nowMs: number = Date.now()): void {
  try {
    const cutoff = nowMs - XLSX_FALLBACK_RETENTION_MS;
    for (const name of fs.readdirSync(dir)) {
      if (name === keepFileName || !name.toLowerCase().endsWith(".xlsx")) continue;
      const fullPath = path.join(dir, name);
      try {
        const st = fs.statSync(fullPath);
        if (st.isFile() && st.mtimeMs < cutoff) {
          fs.unlinkSync(fullPath);
        }
      } catch {}
    }
  } catch {}
}

/** Persists a generated fallback `.xlsx` buffer to disk atomically and returns the real existing filePath. */
export function writeFallbackXlsxToDisk(
  fallback: { fileName: string; buffer: Buffer },
  outputDir: string = DEFAULT_XLSX_FALLBACK_DIR,
): string {
  const safeName = path.basename(fallback.fileName).replace(/[^A-Za-z0-9._-]/g, "_") || `fallback-${Date.now()}.xlsx`;
  fs.mkdirSync(outputDir, { recursive: true });
  const filePath = path.join(outputDir, safeName);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, fallback.buffer, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  pruneExpiredFallbackXlsx(outputDir, safeName);
  return filePath;
}
