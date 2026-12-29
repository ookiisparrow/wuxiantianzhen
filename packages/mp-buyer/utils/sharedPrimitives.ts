// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts + packages/shared/src/contracts/cloudContracts.ts — DO NOT EDIT.
// Run: node scripts/sync-shared-browser.mjs

export const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;
export const MINUTE_MS = 60 * 1000;

export const toCstDate = (utcMs: number): Date => new Date(utcMs + CST_OFFSET_MS);

export const excelSerialToCstUtcMs = (serial: number): number =>
  Math.round((serial - 25569) * DAY_MS) - CST_OFFSET_MS;

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function readErrorMessage(err: unknown, fallback = ""): string {
  if (typeof err === "string" && err) return err;
  if (isRecord(err)) {
    if (typeof err.message === "string" && err.message) return err.message;
    if (typeof err.errMsg === "string" && err.errMsg) return err.errMsg;
  }
  return fallback;
}

export const readErrorCode = (err: unknown): string =>
  isRecord(err) && typeof err.code === "string" ? err.code : "";

export const isWeChatCancelError = (err: unknown): boolean =>
  isRecord(err) && String(err.errMsg || err.message || "").toLowerCase().includes("cancel");

export const normalizePhoneDigits = (raw: string): string => {
  const d = String(raw || "").replace(/\D+/g, "");
  return (d.length === 13 && d.startsWith("86") ? d.slice(2) : d).slice(0, 11);
};

export const fenToYuanText = (fen: number | undefined | null): string =>
  (typeof fen === "number" && Number.isFinite(fen) ? fen / 100 : 0).toFixed(2);

export const BUYER_REFUND_TRIGGERS = Object.freeze([
  "buyer_pre_dispatch",
  "buyer_in_making",
  "in_transit_intercept",
  "buyer_return_7d",
  "quality_defect",
] as const);
