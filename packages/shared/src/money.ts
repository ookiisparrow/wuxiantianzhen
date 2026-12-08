import { AppError, ERROR_CODES } from "./errors.ts";

declare const FEN_BRAND: unique symbol;
export type Fen = number & { readonly [FEN_BRAND]: true };

export function asFen(n: number): Fen {
  if (!Number.isSafeInteger(n)) {
    throw new AppError(ERROR_CODES.INVALID_AMOUNT, `Amount must be a safe integer in Fen, got: ${n}`);
  }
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
  if (!Number.isSafeInteger(qty)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Quantity must be a safe integer, got: ${qty}`);
  }
  return asFen((unit as number) * qty);
}

export function formatYuan(fen: Fen): string {
  const safe = asFen(fen);
  const abs = Math.abs(safe);
  return `${safe < 0 ? "-" : ""}¥${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

export interface YarnBomEntry {
  yarnCode: string;
  netWeightG: number;
  slotKey?: string;
}

export interface YarnPriceSpec {
  unitWeightG: number;
  unitCostFen: Fen;
}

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
  if (res > MAX_SAFE_BIGINT) {
    throw new AppError(ERROR_CODES.INVALID_AMOUNT, `${label} overflowed safe integer range`);
  }
  return Number(res);
}

export function computeBomConsumedG(netWeightG: number, wasteRateBp: number = 1000): number {
  if (!Number.isSafeInteger(netWeightG) || netWeightG <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid netWeightG: ${netWeightG}`);
  }
  if (!Number.isSafeInteger(wasteRateBp) || wasteRateBp < 0 || wasteRateBp > 10000) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid wasteRateBp: ${wasteRateBp}`);
  }
  return ceilMulDivSafeInt(netWeightG, 10000 + wasteRateBp, 10000, "BOM consumedG");
}

export function calculateBomMaterialCost(
  yarnBom: readonly YarnBomEntry[],
  catalog: Readonly<Record<string, YarnPriceSpec>>,
  wasteRateBp: number = 1000,
  extraAccessoryCostFen: Fen = ZERO_FEN,
): BomCalculationResult {
  if (!Number.isSafeInteger(wasteRateBp) || wasteRateBp < 0 || wasteRateBp > 10000) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid wasteRateBp: ${wasteRateBp}`);
  }
  const safeExtra = asNonNegativeFen(extraAccessoryCostFen);
  const items: BomCalculationResult["items"] = [];
  let yarnCostFen: Fen = ZERO_FEN;

  for (const entry of yarnBom) {
    const spec = catalog[entry.yarnCode];
    if (!spec) throw new AppError(ERROR_CODES.NOT_FOUND, `Yarn spec not found in catalog: ${entry.yarnCode}`);
    if (!Number.isSafeInteger(spec.unitWeightG) || spec.unitWeightG <= 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid unitWeightG for ${entry.yarnCode}: ${spec.unitWeightG}`);
    }
    const unitCostFen = asNonNegativeFen(spec.unitCostFen);
    const consumedG = computeBomConsumedG(entry.netWeightG, wasteRateBp);
    const costFen = asNonNegativeFen(
      ceilMulDivSafeInt(consumedG, unitCostFen as number, spec.unitWeightG, `costFen(${entry.yarnCode})`),
    );
    yarnCostFen = addFen(yarnCostFen, costFen);
    items.push({ yarnCode: entry.yarnCode, netWeightG: entry.netWeightG, consumedG, costFen });
  }

  return {
    items,
    yarnCostFen,
    extraAccessoryCostFen: safeExtra,
    totalMaterialCostFen: addFen(yarnCostFen, safeExtra),
  };
}

export function computeStyleMaterialCostFen(
  yarnBom: readonly YarnBomEntry[],
  catalog: Readonly<Record<string, YarnPriceSpec>>,
  wasteRateBp: number = 1000,
  extraAccessoryCostFen: Fen = ZERO_FEN,
): Fen {
  return calculateBomMaterialCost(yarnBom, catalog, wasteRateBp, extraAccessoryCostFen).totalMaterialCostFen;
}
