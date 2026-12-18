import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { DoudianListingDraftSpec, StockSyncTarget } from "@wxtz/shared";
import { evaluateStockSyncNeed } from "./domainHelpers.ts";
import { writeFileAtomic0600 } from "./fsUtils.ts";

const XML_HEADER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;
const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const escapeXml = (value: string): string =>
  String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

function colLetters(zeroBasedCol: number): string {
  let n = zeroBasedCol + 1;
  let out = "";
  while (n > 0) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildWorksheetXml(rows: ReadonlyArray<ReadonlyArray<string | number>>): string {
  const rowXml = rows.map((cells, rIdx) => {
    const rNo = rIdx + 1;
    const cellXml = cells.map((val, cIdx) => {
      const ref = `${colLetters(cIdx)}${rNo}`;
      return typeof val === "number" && Number.isFinite(val)
        ? `<c r="${ref}"><v>${val}</v></c>`
        : `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(String(val ?? ""))}</t></is></c>`;
    }).join("");
    return `<row r="${rNo}">${cellXml}</row>`;
  }).join("");
  return `${XML_HEADER}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`;
}

export function buildSimpleXlsxBuffer(sheetName: string, rows: ReadonlyArray<ReadonlyArray<string | number>>): Buffer {
  const cleanSheetName = sheetName.replace(/[\\/?*[\]:]/g, "").slice(0, 31) || "Sheet1";
  const relNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const pkgRelNs = "http://schemas.openxmlformats.org/package/2006/relationships";
  const entries: Array<[string, string]> = [
    ["[Content_Types].xml", `${XML_HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`],
    ["_rels/.rels", `${XML_HEADER}<Relationships xmlns="${pkgRelNs}"><Relationship Id="rId1" Type="${relNs}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `${XML_HEADER}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${relNs}"><sheets><sheet name="${escapeXml(cleanSheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `${XML_HEADER}<Relationships xmlns="${pkgRelNs}"><Relationship Id="rId1" Type="${relNs}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
    ["xl/worksheets/sheet1.xml", buildWorksheetXml(rows)],
  ];

  const localParts: Buffer[] = [], centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, xml] of entries) {
    const nameBuf = Buffer.from(name, "utf8"), raw = Buffer.from(xml, "utf8");
    const compressed = zlib.deflateRawSync(raw), crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(compressed.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, compressed);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(compressed.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

const todayStamp = () => new Date().toISOString().slice(0, 10).replace(/-/g, "");

export function generateProductImportXlsx(specs: readonly DoudianListingDraftSpec[]): { fileName: string; buffer: Buffer; rowCount: number } {
  const rows: Array<Array<string | number>> = [
    ["商品标题", "叶子类目ID", "母版商品ID", "规格名称", "商家编码", "售价(元)", "初始库存", "发货模式", "主图本地路径", "详情图本地路径"],
  ];
  for (const spec of specs) {
    const shipText = spec.shipMode.kind === "spot" ? `现货(${spec.shipMode.hours}小时)` : `全款预售(${spec.shipMode.days}天)`;
    for (const sku of spec.skus) {
      rows.push([
        spec.title, spec.leafCategoryId, spec.templateProductId, sku.specLabel || "默认款", sku.skuCode,
        Number((sku.priceFen / 100).toFixed(2)), sku.initialSafeStock, shipText,
        spec.mainImagePaths.join(";"), spec.detailImagePaths.join(";"),
      ]);
    }
  }
  return { fileName: `doudian-goods-import-${todayStamp()}.xlsx`, buffer: buildSimpleXlsxBuffer("抖店批量建品", rows), rowCount: rows.length - 1 };
}

export function generateStockUpdateXlsx(targets: readonly StockSyncTarget[]): { fileName: string; buffer: Buffer; rowCount: number } {
  const rows: Array<Array<string | number>> = [["商品ID", "商家编码", "原在架库存", "改后安全库存"]];
  for (const t of targets) {
    if (t.allowAutoIncrease === false) {
      if (typeof t.currentShelfStock === "number") {
        if (t.targetStock >= t.currentShelfStock) continue;
      } else if (t.targetStock > 0) {
        continue;
      }
    } else if (typeof t.currentShelfStock === "number") {
      if (!evaluateStockSyncNeed(t.currentShelfStock, t.targetStock, true).shouldUpdate) continue;
    }
    rows.push([t.productId ?? "", t.skuCode, t.currentShelfStock ?? "", t.targetStock]);
  }
  return { fileName: `doudian-stock-sync-${todayStamp()}.xlsx`, buffer: buildSimpleXlsxBuffer("抖店批量改库存", rows), rowCount: rows.length - 1 };
}

export const DEFAULT_XLSX_FALLBACK_DIR = path.join(os.tmpdir(), "wxtz-xlsx-fallback");
const XLSX_FALLBACK_RETENTION_MS = 7 * 24 * 60 * 60_000;

export function writeFallbackXlsxToDisk(fallback: { fileName: string; buffer: Buffer }, outputDir = DEFAULT_XLSX_FALLBACK_DIR): string {
  const safeName = path.basename(fallback.fileName).replace(/[^A-Za-z0-9._-]/g, "_") || `fallback-${Date.now()}.xlsx`;
  const filePath = path.join(outputDir, safeName);
  writeFileAtomic0600(filePath, fallback.buffer, { throwOnError: true });
  try {
    const cutoff = Date.now() - XLSX_FALLBACK_RETENTION_MS;
    for (const name of fs.readdirSync(outputDir)) {
      if (name === safeName || !name.toLowerCase().endsWith(".xlsx")) continue;
      const fullPath = path.join(outputDir, name);
      try {
        const st = fs.statSync(fullPath);
        if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(fullPath);
      } catch (err) { console.warn("[xlsxFallback] cleanup expired fallback file failed:", name, err); }
    }
  } catch (err) { console.warn("[xlsxFallback] scan fallback dir failed:", outputDir, err); }
  return filePath;
}
