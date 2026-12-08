import { AppError, ERROR_CODES } from "./errors.ts";
import {
  ZERO_FEN,
  addFen,
  asNonNegativeFen,
  calculateBomMaterialCost,
  type BomCalculationResult,
  type Fen,
  type YarnBomEntry,
  type YarnPriceSpec,
} from "./money.ts";
import type { PatternModuleDoc, PatternStep } from "./schemas.ts";

export interface ModuleSelection {
  module: PatternModuleDoc;
  colorSlotOverrides?: Readonly<Record<string, string>>;
}

export interface ComposedStyleBlueprint {
  standardMin: number;
  mergedYarnBom: YarnBomEntry[];
  extraAccessoryCostFen: Fen;
  bomCost: BomCalculationResult;
  assembledParts: Array<{ partName: string; moduleId: string; steps: PatternStep[] }>;
}

export function composeModularPatternAndBom(
  selections: readonly ModuleSelection[],
  catalog: Readonly<Record<string, YarnPriceSpec>>,
  wasteRateBp: number = 1000,
): ComposedStyleBlueprint {
  if (selections.length === 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "At least one pattern module is required to compose a style");
  }

  let standardMin = 0;
  let extraAccessoryCostFen: Fen = ZERO_FEN;
  const netWeightByYarn = new Map<string, number>();
  const assembledParts: ComposedStyleBlueprint["assembledParts"] = [];

  for (const { module: mod, colorSlotOverrides } of selections) {
    if (!Number.isFinite(mod.standardMin) || mod.standardMin <= 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Module ${mod._id} must have positive finite standardMin`);
    }
    standardMin += mod.standardMin;
    if (!Number.isFinite(standardMin)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "Composed standardMin overflowed");
    }
    extraAccessoryCostFen = addFen(extraAccessoryCostFen, asNonNegativeFen(mod.extraAccessoryCostFen));

    for (const entry of mod.yarnBom) {
      if (!Number.isSafeInteger(entry.netWeightG) || entry.netWeightG <= 0) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          `Module ${mod._id} yarn ${entry.yarnCode} must have positive integer netWeightG, got: ${entry.netWeightG}`,
        );
      }
      const code = (entry.slotKey && colorSlotOverrides?.[entry.slotKey]) || entry.yarnCode;
      const next = (netWeightByYarn.get(code) ?? 0) + entry.netWeightG;
      if (!Number.isSafeInteger(next)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Merged netWeightG overflowed for yarn ${code}`);
      }
      netWeightByYarn.set(code, next);
    }

    assembledParts.push({ partName: mod.name, moduleId: mod._id, steps: mod.steps.map((s) => ({ ...s })) });
  }

  const mergedYarnBom: YarnBomEntry[] = Array.from(netWeightByYarn, ([yarnCode, netWeightG]) => ({
    yarnCode,
    netWeightG,
  }));
  const bomCost = calculateBomMaterialCost(mergedYarnBom, catalog, wasteRateBp, extraAccessoryCostFen);
  return { standardMin, mergedYarnBom, extraAccessoryCostFen, bomCost, assembledParts };
}
