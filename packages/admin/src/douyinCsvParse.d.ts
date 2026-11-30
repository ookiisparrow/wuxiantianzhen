export interface DouyinOrderRow {
  externalOrderId: string;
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
  reason?: string;
}
export function decodeCsvBytes(bytes: Uint8Array | ArrayBuffer): string;
export function parseCsvText(text: string): string[][];
export function yuanToFen(raw: string): number;
export function mapDouyinOrderRows(table: string[][]): { rows: DouyinOrderRow[]; errors: string[] };
export function mapDouyinRefundRows(table: string[][]): { rows: DouyinRefundRow[]; errors: string[] };
