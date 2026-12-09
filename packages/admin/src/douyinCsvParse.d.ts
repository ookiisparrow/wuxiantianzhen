type BinaryInput = Uint8Array | ArrayBuffer;

export interface DouyinOrderRow {
  externalOrderId: string;
  parentExternalOrderId?: string;
  skuCode: string;
  qty: number;
  paidFen: number;
  province: string;
  city: string;
  maskedName: string;
  maskedPhone: string;
  trackingNo?: string;
}
export interface DouyinRefundRow {
  externalOrderId: string;
  refundStatus: "refunding" | "refunded";
  stage?: "pending_review" | "confirmed";
  reason?: string;
}
export interface DouyinParcelLogisticsRow {
  externalOrderId: string;
  trackingNo?: string;
  carrierCode?: string;
  pickedUpAtMs?: number;
  signedAtMs?: number;
  anomalyTypes?: string[];
}
export interface DouyinShippingBillRow {
  trackingNo: string;
  totalCostFen: number;
  billKey?: string;
  lineCount: number;
}

export function decodeCsvBytes(bytes: BinaryInput): string;
export function parseCsvText(text: string): string[][];
export function parseXlsxBytes(bytes: BinaryInput): Promise<string[][]>;
export function parseSpreadsheetBytes(bytes: BinaryInput): Promise<string[][]>;
export function yuanToFen(raw: string): number;
export function signedYuanToFen(raw: string): number;
export function parseCstDateTimeMs(raw: string): number | undefined;
export function normalizeCarrierCode(raw: string): string | undefined;
export function isBadOrderId(raw: string): boolean;
export function mapDouyinOrderRows(table: string[][]): { rows: DouyinOrderRow[]; errors: string[] };
export function mapDouyinRefundRows(table: string[][]): {
  rows: DouyinRefundRow[];
  closedRefundExternalIds: string[];
  errors: string[];
  skippedClosedCount: number;
};
export function mapDouyinParcelCenterRows(table: string[][]): { rows: DouyinParcelLogisticsRow[]; mergedDuplicatesCount: number; errors: string[] };
export function mapDouyinShippingBillRows(table: string[][]): { bills: DouyinShippingBillRow[]; errors: string[] };
