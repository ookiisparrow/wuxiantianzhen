import { AppError, ERROR_CODES } from "./errors.ts";

declare const FEN_BRAND: unique symbol;
export type Fen = number & { readonly [FEN_BRAND]: true };
export function asFen(n: number): Fen {
  if (!Number.isSafeInteger(n)) throw new AppError(ERROR_CODES.INVALID_AMOUNT, `Amount must be a safe integer in Fen, got: ${n}`);
  return n as Fen;
}
export function asNonNegativeFen(n: number): Fen {
  const v = asFen(n);
  if (v < 0) throw new AppError(ERROR_CODES.INVALID_AMOUNT, `Amount must be non-negative Fen, got: ${n}`);
  return v;
}
export function asPositiveFen(n: number): Fen {
  const v = asFen(n);
  if (v <= 0) throw new AppError(ERROR_CODES.INVALID_AMOUNT, `Amount must be positive Fen, got: ${n}`);
  return v;
}
export const ZERO_FEN = 0 as Fen;
export const WEAVER_DEPOSIT_FEN = 20000 as Fen;
export const addFen = (a: Fen, b: Fen): Fen => asFen((a as number) + (b as number));
export const subFen = (a: Fen, b: Fen): Fen => asFen((a as number) - (b as number));
export function mulFen(unitFen: Fen, qty: number): Fen {
  const unit = asFen(unitFen);
  if (!Number.isSafeInteger(qty)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Quantity must be a safe integer, got: ${qty}`);
  return asFen((unit as number) * qty);
}
export function formatYuan(fen: Fen): string {
  const safe = asFen(fen);
  const abs = Math.abs(safe);
  return `${safe < 0 ? "-" : ""}¥${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}
export interface YarnBomEntry { yarnCode: string; netWeightG: number; slotKey?: string }
export interface YarnPriceSpec { unitWeightG: number; unitCostFen: Fen }
export interface BomCalculationResult {
  items: Array<{ yarnCode: string; netWeightG: number; consumedG: number; costFen: Fen }>;
  yarnCostFen: Fen;
  extraAccessoryCostFen: Fen;
  totalMaterialCostFen: Fen;
}
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
function ceilMulDivSafeInt(a: number, b: number, denominator: number, label: string): number {
  const num = BigInt(a) * BigInt(b);
  const den = BigInt(denominator);
  const res = num === 0n ? 0n : (num + den - 1n) / den;
  if (res > MAX_SAFE_BIGINT) throw new AppError(ERROR_CODES.INVALID_AMOUNT, `${label} overflowed safe integer range`);
  return Number(res);
}
function assertWasteRateBp(wasteRateBp: number): void {
  if (!Number.isSafeInteger(wasteRateBp) || wasteRateBp < 0 || wasteRateBp > 10000) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid wasteRateBp: ${wasteRateBp}`);
  }
}
export function computeBomConsumedG(netWeightG: number, wasteRateBp = 1000): number {
  if (!Number.isSafeInteger(netWeightG) || netWeightG <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid netWeightG: ${netWeightG}`);
  }
  assertWasteRateBp(wasteRateBp);
  return ceilMulDivSafeInt(netWeightG, 10000 + wasteRateBp, 10000, "BOM consumedG");
}
export function calculateBomMaterialCost(
  yarnBom: readonly YarnBomEntry[],
  catalog: Readonly<Record<string, YarnPriceSpec>>,
  wasteRateBp = 1000,
  extraAccessoryCostFen: Fen = ZERO_FEN,
): BomCalculationResult {
  assertWasteRateBp(wasteRateBp);
  const safeExtra = asNonNegativeFen(extraAccessoryCostFen);
  const items: BomCalculationResult["items"] = [];
  let yarnCostFen: Fen = ZERO_FEN;

  for (const entry of yarnBom) {
    const spec = catalog[entry.yarnCode];
    if (!spec) throw new AppError(ERROR_CODES.NOT_FOUND, `Yarn spec not found in catalog: ${entry.yarnCode}`);
    if (!Number.isSafeInteger(spec.unitWeightG) || spec.unitWeightG <= 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid unitWeightG for ${entry.yarnCode}: ${spec.unitWeightG}`);
    }
    const consumedG = computeBomConsumedG(entry.netWeightG, wasteRateBp);
    const costFen = asNonNegativeFen(
      ceilMulDivSafeInt(consumedG, asNonNegativeFen(spec.unitCostFen) as number, spec.unitWeightG, `costFen(${entry.yarnCode})`),
    );
    yarnCostFen = addFen(yarnCostFen, costFen);
    items.push({ yarnCode: entry.yarnCode, netWeightG: entry.netWeightG, consumedG, costFen });
  }
  return { items, yarnCostFen, extraAccessoryCostFen: safeExtra, totalMaterialCostFen: addFen(yarnCostFen, safeExtra) };
}
export const computeStyleMaterialCostFen = (
  yarnBom: readonly YarnBomEntry[],
  catalog: Readonly<Record<string, YarnPriceSpec>>,
  wasteRateBp = 1000,
  extraAccessoryCostFen: Fen = ZERO_FEN,
): Fen => calculateBomMaterialCost(yarnBom, catalog, wasteRateBp, extraAccessoryCostFen).totalMaterialCostFen;

/**
 * Exact integer Fen allocation using the largest-remainder (Hamilton) method with BigInt arithmetic.
 * Guarantees sum(result) === totalFen, zero floating-point drift, and deterministic left-to-right tie-breaking.
 */
export function allocateFen(totalFen: Fen, weights: readonly number[]): Fen[] {
  const safeTotal = asFen(totalFen) as number;
  if (!Array.isArray(weights) || weights.length === 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "allocateFen requires at least one weight");
  }
  let weightSum = 0n;
  const bigWeights: bigint[] = [];
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i];
    if (typeof w !== "number" || !Number.isSafeInteger(w) || w < 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `allocateFen weight[${i}] must be a non-negative safe integer, got: ${w}`);
    }
    const bw = BigInt(w);
    bigWeights.push(bw);
    weightSum += bw;
  }
  if (weightSum <= 0n) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "allocateFen requires positive total weight");
  }
  if (safeTotal === 0) return weights.map(() => ZERO_FEN);

  const sign = safeTotal < 0 ? -1 : 1;
  const absTotal = BigInt(Math.abs(safeTotal));
  const shares: bigint[] = new Array(weights.length).fill(0n);
  const remainders: Array<{ idx: number; rem: bigint }> = [];
  let allocated = 0n;

  for (let i = 0; i < bigWeights.length; i++) {
    const bw = bigWeights[i]!;
    if (bw === 0n) continue;
    const numer = absTotal * bw;
    const q = numer / weightSum;
    const r = numer % weightSum;
    shares[i] = q;
    allocated += q;
    remainders.push({ idx: i, rem: r });
  }

  let left = Number(absTotal - allocated);
  remainders.sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.idx - b.idx));
  for (let i = 0; i < left && i < remainders.length; i++) {
    shares[remainders[i]!.idx] = shares[remainders[i]!.idx]! + 1n;
  }

  return shares.map((s) => (s === 0n ? ZERO_FEN : asFen(sign * Number(s))));
}
