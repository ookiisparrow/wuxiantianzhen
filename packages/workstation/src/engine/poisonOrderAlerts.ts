import type { OrdersPullResult } from "@wxtz/shared";
import type { CsvHotFolderScanResult } from "../csvHotFolder.ts";

export interface PoisonOrderAlertSpec {
  alertType: string;
  alertTitle: string;
  cardTitle: string;
  detail: string;
  dedupeKey: string;
}

export function buildPoisonOrderAlertSpecs(orders: OrdersPullResult): PoisonOrderAlertSpec[] {
  const specs: PoisonOrderAlertSpec[] = [];
  if (orders.missingSkuOrderIds?.length) {
    const ids = orders.missingSkuOrderIds;
    const detail = `已整父单隔离 ${ids.length} 笔缺商家编码的订单并继续入库其余健康订单：${ids.slice(0, 8).join("、")}${ids.length > 8 ? " 等" : ""}。请到抖店补全商品商家编码后系统会自动重试。`;
    specs.push({
      alertType: "poison_order_isolated",
      alertTitle: "无限天真 · 抓单隔离缺商家编码订单",
      cardTitle: `抓单隔离 ${ids.length} 笔缺商家编码订单`,
      detail,
      dedupeKey: `missing_sku:${ids.slice(0, 5).sort().join(",")}`,
    });
  }
  if (orders.isolatedOrderIds?.length) {
    const ids = orders.isolatedOrderIds;
    const detail = `已整父单隔离 ${ids.length} 笔缺少唯一子单号或字段非法的订单并继续入库其余健康订单：${ids.slice(0, 8).join("、")}${ids.length > 8 ? " 等" : ""}。`;
    specs.push({
      alertType: "poison_order_isolated",
      alertTitle: "无限天真 · 抓单隔离异常字段订单",
      cardTitle: `抓单隔离 ${ids.length} 笔异常字段订单`,
      detail,
      dedupeKey: `isolated_ord:${ids.slice(0, 5).sort().join(",")}`,
    });
  }
  const cloudSkipped = orders.committedSummary?.skippedOrderErrors;
  if (cloudSkipped?.length) {
    const ids = [...new Set(cloudSkipped.map((e) => e.parentExternalOrderId || e.externalOrderId))];
    const detail = `云端已整父单隔离 ${cloudSkipped.length} 条未上架/未知商家编码订单（其余订单正常入库）：${cloudSkipped.slice(0, 6).map((e) => `${e.externalOrderId}(${e.reason})`).join("；")}`;
    specs.push({
      alertType: "poison_order_isolated",
      alertTitle: "无限天真 · 云端隔离未上架款号订单",
      cardTitle: `云端隔离 ${cloudSkipped.length} 条未知/未上架款号订单`,
      detail,
      dedupeKey: `cloud_sku:${ids.slice(0, 5).sort().join(",")}`,
    });
  }
  return specs;
}

export function buildQuarantinedCsvAlertSpec(
  quarantined: NonNullable<CsvHotFolderScanResult["quarantinedFiles"]>,
): PoisonOrderAlertSpec | null {
  if (!quarantined.length) return null;
  const names = quarantined.map((q) => q.fileName);
  const detail = `已将 ${quarantined.length} 个损坏/异常表格移入 quarantine/ 隔离目录防阻塞后续入库：${quarantined.slice(0, 5).map((q) => `${q.fileName} (${q.reason})`).join("；")}`;
  return {
    alertType: "csv_quarantined",
    alertTitle: "无限天真 · 热文件夹已隔离损坏表格",
    cardTitle: `热文件夹隔离 ${quarantined.length} 个损坏/异常表格`,
    detail,
    dedupeKey: names.slice(0, 5).sort().join(","),
  };
}
