import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v) && !(v instanceof ArrayBuffer) && !ArrayBuffer.isView(v);
}

export function asStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "";
}

export function asInt(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v);
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) {
    const n = Number.parseInt(v.trim(), 10);
    return Number.isSafeInteger(n) ? n : undefined;
  }
  return undefined;
}

export function asPosInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

export function asNonNegInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
}

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err ?? "");
}

export function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (items.length === 0) return [];
  const step = Math.max(1, Math.floor(size));
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += step) out.push(items.slice(i, i + step));
  return out;
}

export function readJsonSafe(filePath?: string | null): unknown {
  if (!filePath || !fs.existsSync(filePath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  } catch (err) {
    console.warn(`[fsUtils] readJsonSafe failed for ${filePath}:`, errMsg(err));
    return undefined;
  }
}

export function writeFileAtomic0600(
  targetPath: string,
  content: string | Buffer,
  opts?: { throwOnError?: boolean },
): boolean {
  let tmpPath: string | undefined;
  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    const fd = fs.openSync(tmpPath, "w", 0o600);
    try {
      if (typeof content === "string") {
        fs.writeFileSync(fd, content, { encoding: "utf8" });
      } else {
        fs.writeFileSync(fd, content);
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, targetPath);
    tmpPath = undefined;
    try { fs.chmodSync(targetPath, 0o600); } catch (chmodErr) { console.warn(`[fsUtils] chmod 0600 failed for ${targetPath}:`, errMsg(chmodErr)); }
    return true;
  } catch (err) {
    if (tmpPath) {
      try { fs.unlinkSync(tmpPath); } catch (unlinkErr) {
        if ((unlinkErr as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
          console.warn(`[fsUtils] cleanup temp file failed for ${tmpPath}:`, errMsg(unlinkErr));
        }
      }
    }
    if (opts?.throwOnError) throw err;
    return false;
  }
}
