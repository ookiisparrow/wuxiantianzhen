import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { ADDITIONAL_TEST_CARDS, KNOWN_SEED_FIXTURE_CARDS, TARGET_TEST_CARD_NO } from "./types.ts";

const TEXT_SCAN_EXTS = new Set([".json", ".csv", ".log", ".txt", ".md"]);
const HEX_DIGEST_RE = /(?<![0-9a-fA-F])[0-9a-f]{40,64}(?![0-9a-fA-F])/g;
const KNOWN_RAW_CARDS = new Set<string>([
  TARGET_TEST_CARD_NO,
  ...ADDITIONAL_TEST_CARDS,
  ...Object.values(KNOWN_SEED_FIXTURE_CARDS),
]);

export function isKnownRawCard(token: string): boolean {
  return KNOWN_RAW_CARDS.has(token);
}

export interface PiiLeakHit {
  file: string;
  kind: "known_card" | "unmasked_card" | "mobile_phone" | "secret_token";
  sample: string;
}

export function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function formatCstDateTimeMs(utcMs: number): string {
  return new Date(utcMs + 8 * 3600_000).toISOString().slice(0, -1).replace("T", " ");
}

export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function redactSegment(seg: string, allowed: ReadonlySet<string>): string {
  let out = seg.replace(/(?<!\d)(\d{6})\d{6,9}(\d{4})(?!\d)/g, (full, p6: string, p4: string) => {
    if (allowed.has(full)) return full;
    if (full.length >= 16 && full.length <= 19) return `${p6}******${p4}`;
    return full;
  });
  out = out.replace(/(?<!\d)(\d{4}[- ]\d{2})\d{2}[- ]\d{4}[- ](\d{4})(?:[- ]?\d{1,3})?(?!\d)/g, (full) => {
    const digits = full.replace(/[- ]/g, "");
    if (digits.length < 16 || digits.length > 19 || allowed.has(digits)) return full;
    return `${digits.slice(0, 6)}******${digits.slice(-4)}`;
  });
  out = out.replace(/(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, "$1****$2");
  out = out.replace(/(?<!\d)(1[3-9]\d)[- ]\d{4}[- ](\d{4})(?!\d)/g, "$1****$2");
  return out;
}

function isSafeHexDigest(tok: string): boolean {
  if (!/[a-f]/.test(tok)) return false;
  for (const card of KNOWN_RAW_CARDS) {
    if (tok.includes(card)) return false;
  }
  return true;
}

export function redactText(raw: string, preserveOrderIds: string | readonly string[]): string {
  const allowed = new Set(Array.isArray(preserveOrderIds) ? preserveOrderIds : [preserveOrderIds]);
  let result = "";
  let cursor = 0;
  for (const match of raw.matchAll(HEX_DIGEST_RE)) {
    const idx = match.index ?? 0;
    const tok = match[0];
    result += redactSegment(raw.slice(cursor, idx), allowed);
    result += isSafeHexDigest(tok) ? tok : redactSegment(tok, allowed);
    cursor = idx + tok.length;
  }
  result += redactSegment(raw.slice(cursor), allowed);
  return result;
}

export function writeRedactedJson(filePath: string, data: unknown, preserveOrderIds: string | readonly string[]): void {
  fs.writeFileSync(filePath, `${redactText(JSON.stringify(data, null, 2), preserveOrderIds)}\n`, "utf8");
}

export function scanTextForPiiLeaks(
  content: string,
  fileLabel: string,
  allowedOrderIds: readonly string[],
): PiiLeakHit[] {
  const hits: PiiLeakHit[] = [];
  const allowed = new Set(allowedOrderIds.filter(Boolean));

  for (const knownCard of KNOWN_RAW_CARDS) {
    if (content.includes(knownCard)) {
      hits.push({ file: fileLabel, kind: "known_card", sample: `${knownCard.slice(0, 6)}***${knownCard.slice(-4)}` });
    }
  }

  const contentWithoutHexDigests = content.replace(HEX_DIGEST_RE, "<hex>");

  for (const m of contentWithoutHexDigests.matchAll(/(?<!\d)(\d{16,19})(?!\d)/g)) {
    const token = m[1];
    if (!token || allowed.has(token) || KNOWN_RAW_CARDS.has(token)) continue;
    hits.push({ file: fileLabel, kind: "unmasked_card", sample: `${token.slice(0, 6)}***${token.slice(-4)}` });
  }

  for (const m of contentWithoutHexDigests.matchAll(/(?<!\d)(\d{4}(?:[- ]\d{4}){2}[- ]\d{4,7}|\d{4}(?:[- ]\d{4}){3}[- ]\d{1,3})(?!\d)/g)) {
    const raw = m[1];
    if (!raw) continue;
    const digits = raw.replace(/[- ]/g, "");
    if (digits.length < 16 || digits.length > 19 || allowed.has(digits)) continue;
    hits.push({
      file: fileLabel,
      kind: KNOWN_RAW_CARDS.has(digits) ? "known_card" : "unmasked_card",
      sample: `${digits.slice(0, 6)}***${digits.slice(-4)}`,
    });
  }

  for (const m of contentWithoutHexDigests.matchAll(/(?<!\d)(1[3-9]\d\d{8})(?!\d)/g)) {
    const phone = m[1];
    if (!phone) continue;
    hits.push({ file: fileLabel, kind: "mobile_phone", sample: `${phone.slice(0, 3)}****${phone.slice(-4)}` });
  }

  for (const m of contentWithoutHexDigests.matchAll(/(?<!\d)(1[3-9]\d(?:[- ]\d{4}){2})(?!\d)/g)) {
    const raw = m[1];
    if (!raw) continue;
    const digits = raw.replace(/[- ]/g, "");
    hits.push({ file: fileLabel, kind: "mobile_phone", sample: `${digits.slice(0, 3)}****${digits.slice(-4)}` });
  }

  const secretPatterns = [
    /Bearer\s+[A-Za-z0-9._-]{20,}/g,
    /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
    /wxtz-[A-Za-z0-9._-]+-(?:jwt-secret|bank-key|internal-key)[A-Za-z0-9._-]*/g,
  ];
  for (const re of secretPatterns) {
    for (const m of content.matchAll(re)) {
      const tok = m[0];
      if (tok) hits.push({ file: fileLabel, kind: "secret_token", sample: `${tok.slice(0, 12)}...` });
    }
  }

  return hits;
}

export function auditDirectoryRedaction(
  runDir: string,
  allowedOrderIds: readonly string[],
): { scannedFiles: number; leaks: PiiLeakHit[] } {
  const leaks: PiiLeakHit[] = [];
  let scannedFiles = 0;

  const walk = (currentDir: string): void => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!TEXT_SCAN_EXTS.has(ext)) continue;
      scannedFiles++;
      const relLabel = path.relative(runDir, fullPath).replace(/\\/g, "/");
      const content = fs.readFileSync(fullPath, "utf8");
      leaks.push(...scanTextForPiiLeaks(content, relLabel, allowedOrderIds));
    }
  };
  walk(runDir);

  return { scannedFiles, leaks };
}

export function assertZeroPiiLeaks(content: string, fileLabel: string, allowedOrderIds: readonly string[]): void {
  const leaks = scanTextForPiiLeaks(content, fileLabel, allowedOrderIds);
  assert.equal(
    leaks.length,
    0,
    `PII_LEAK_DETECTED in ${fileLabel}: ${leaks.map((l) => `${l.kind}(${l.sample})`).join(", ")}`,
  );
}

export function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = (crcTable[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rawRows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    row[0] = 0;
    for (let x = 0; x < width; x++) {
      row[1 + x * 3] = rgb[0];
      row[1 + x * 3 + 1] = rgb[1];
      row[1 + x * 3 + 2] = rgb[2];
    }
    rawRows.push(row);
  }
  const idat = zlib.deflateSync(Buffer.concat(rawRows));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
