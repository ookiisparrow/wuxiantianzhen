import { yuanToFenInt } from "../f3b3Core.js";

export const CSV_UPLOAD_CHUNK_SIZE = 250;

/**
 * @template T
 * @param {readonly T[]} rows
 * @param {number} [size]
 * @returns {T[][]}
 */
export function chunkRows(rows, size = CSV_UPLOAD_CHUNK_SIZE) {
  const list = Array.isArray(rows) ? rows : [], lim = Number.isFinite(Number(size)) && Number(size) >= 1 ? Math.floor(Number(size)) : CSV_UPLOAD_CHUNK_SIZE;
  /** @type {T[][]} */
  const out = [];
  for (let i = 0; i < list.length; i += lim) out.push(list.slice(i, i + lim));
  return out;
}

/**
 * @template {{ externalOrderId?: string; parentExternalOrderId?: string }} T
 * @param {readonly T[]} orders
 * @param {number} [size]
 * @returns {T[][]}
 */
export function chunkOrdersByParent(orders, size = CSV_UPLOAD_CHUNK_SIZE) {
  const list = Array.isArray(orders) ? orders : [];
  const lim = Number.isFinite(Number(size)) && Number(size) >= 1 ? Math.floor(Number(size)) : CSV_UPLOAD_CHUNK_SIZE;
  if (!list.length) return [];
  /** @type {Map<string, T[]>} */
  const groups = new Map();
  for (const row of list) {
    const parent = String(row?.parentExternalOrderId ?? "").trim();
    const ext = String(row?.externalOrderId ?? "").trim();
    const key = parent || ext || "__empty__";
    let arr = groups.get(key);
    if (!arr) { arr = []; groups.set(key, arr); }
    arr.push(row);
  }
  /** @type {T[][]} */
  const chunks = [];
  /** @type {T[]} */
  let cur = [];
  for (const group of groups.values()) {
    if (cur.length > 0 && cur.length + group.length > lim) { chunks.push(cur); cur = []; }
    cur.push(...group);
    if (cur.length >= lim) { chunks.push(cur); cur = []; }
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/**
 * @template {{ trackingNo?: string }} T
 * @param {readonly T[]} bills
 * @param {number} [size]
 * @returns {T[][]}
 */
export function chunkBillsByTrackingNo(bills, size = CSV_UPLOAD_CHUNK_SIZE) {
  const list = Array.isArray(bills) ? bills : [];
  const lim = Number.isFinite(Number(size)) && Number(size) >= 1 ? Math.floor(Number(size)) : CSV_UPLOAD_CHUNK_SIZE;
  if (!list.length) return [];
  /** @type {Map<string, T[]>} */
  const groups = new Map();
  for (const bill of list) {
    const key = String(bill?.trackingNo ?? "").trim() || "__empty__";
    let arr = groups.get(key);
    if (!arr) { arr = []; groups.set(key, arr); }
    arr.push(bill);
  }
  /** @type {T[][]} */
  const chunks = [];
  /** @type {T[]} */
  let cur = [];
  for (const group of groups.values()) {
    if (cur.length > 0 && cur.length + group.length > lim) { chunks.push(cur); cur = []; }
    cur.push(...group);
    if (cur.length >= lim) { chunks.push(cur); cur = []; }
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/**
 * @template {{ externalOrderId?: string; parentExternalOrderId?: string }} R
 * @param {readonly R[]} refunds
 * @returns {Map<string, R[]>}
 */
export function indexRefundsByOrderKeys(refunds) {
  /** @type {Map<string, R[]>} */
  const byKey = new Map();
  /** @param {string | undefined} key @param {R} rr */
  const add = (key, rr) => {
    const k = String(key ?? "").trim();
    if (!k) return;
    let list = byKey.get(k);
    if (!list) { list = []; byKey.set(k, list); }
    if (!list.includes(rr)) list.push(rr);
  };
  for (const rr of refunds || []) {
    add(rr?.externalOrderId, rr);
    add(rr?.parentExternalOrderId, rr);
  }
  return byKey;
}

/**
 * @template {{ externalOrderId?: string; parentExternalOrderId?: string }} O
 * @template R
 * @param {readonly O[]} orderChunk
 * @param {ReadonlyMap<string, readonly R[]>} byExtId
 * @param {number} maxRows
 * @returns {R[]}
 */
export function buildMatchingRefundSubset(orderChunk, byExtId, maxRows) {
  if (!orderChunk.length || !byExtId.size) return [];
  /** @type {R[]} */
  const out = [];
  /** @type {Set<R>} */
  const seen = new Set();
  for (const ord of orderChunk) {
    for (const id of [ord?.externalOrderId, ord?.parentExternalOrderId]) {
      for (const rr of byExtId.get(String(id ?? "").trim()) || []) {
        if (!seen.has(rr)) { seen.add(rr); out.push(rr); if (out.length >= maxRows) return out; }
      }
    }
  }
  return out;
}

/**
 * @template {{ externalOrderId?: string; parentExternalOrderId?: string }} O
 * @template {{ externalOrderId?: string; parentExternalOrderId?: string }} R
 * @param {readonly O[]} firstOrders
 * @param {readonly R[]} allRefunds
 * @param {number} chunkSize
 * @returns {R[]}
 */
export function partitionRefundsForFirstChunk(firstOrders, allRefunds, chunkSize) {
  if (allRefunds.length <= chunkSize || !firstOrders.length) return [...allRefunds];
  const firstIds = new Set(firstOrders.flatMap((o) => [String(o?.externalOrderId ?? "").trim(), String(o?.parentExternalOrderId ?? "").trim()]).filter(Boolean));
  /** @type {R[]} */
  const matched = [];
  /** @type {R[]} */
  const rest = [];
  for (const rr of allRefunds) {
    const hit = firstIds.has(String(rr?.externalOrderId ?? "").trim()) || firstIds.has(String(rr?.parentExternalOrderId ?? "").trim());
    (hit ? matched : rest).push(rr);
  }
  return [...matched, ...rest];
}

/** @param {{ refundId: string; isBad?: boolean; rawYuan?: string | number; claimRefNo?: string }} arg */
export function buildCourierClaimPayload({ refundId, isBad, rawYuan, claimRefNo }) {
  const ref = String(claimRefNo ?? "").trim();
  if (isBad) return { refundId, writeOff: true, ...(ref ? { claimRefNo: ref } : {}) };
  if (!ref) throw new Error("登记快递理赔到账须填写理赔单号");
  return { refundId, claimedFen: yuanToFenInt(rawYuan, "实收赔付元", { minFen: 1, maxFen: 1_000_000 }), claimRefNo: ref };
}
