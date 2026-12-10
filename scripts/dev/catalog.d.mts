export const BASE_YARNS: ReadonlyArray<readonly [id: string, name: string, sku: string, costFen: number]>;
export function mkPatternSteps(rows: ReadonlyArray<readonly [number, string, number]>): Array<{ rowNo: number; text: string; stitchCount: number }>;
export const BASE_PATTERNS: ReadonlyArray<{
  _id: string;
  skuCode: string;
  version: number;
  status: "approved";
  parts: Array<{ partName: string; steps: Array<{ rowNo: number; text: string; stitchCount: number }> }>;
}>;
export const BASE_STYLES: ReadonlyArray<{
  _id: string;
  name: string;
  standardMin: number;
  patternId: string;
  yarnBom: Array<{ yarnCode: string; netWeightG: number }>;
  materialCostFen: number;
  yarnPoolAccrualFen: number;
  craftFeeFen: number;
}>;
export const BASE_PRODUCTS: ReadonlyArray<readonly [string, string, "ready_stock" | "made_to_order", string, string, number, number]>;
