import { Badge } from "@/components/ui/badge";
import type { OrderStatus, StyleTier, TaskStatus, WeaverStatus } from "@/lib/types";

const taskLabel: Record<TaskStatus, string> = {
  open: "可接",
  assigned: "制作中",
  submitted: "待验收",
  rework: "返工",
  accepted: "已入库",
};

const orderLabel: Record<OrderStatus, string> = {
  paid: "已付款",
  shipped: "已发货",
  confirmed: "已确认收货",
  refunded: "已退款",
};

const tierLabel: Record<StyleTier, string> = {
  traffic: "基础引流款",
  diff: "差异化款",
  trial: "创新试制款",
};

export function TaskStatusBadge({ status }: { status: TaskStatus }) {
  const variant =
    status === "submitted" || status === "rework"
      ? "destructive"
      : status === "open"
        ? "outline"
        : "secondary";
  return <Badge variant={variant}>{taskLabel[status]}</Badge>;
}

export function OrderStatusBadge({ status }: { status: OrderStatus }) {
  const variant =
    status === "refunded"
      ? "destructive"
      : status === "confirmed"
        ? "default"
        : "secondary";
  return <Badge variant={variant}>{orderLabel[status]}</Badge>;
}

export function TierBadge({ tier }: { tier: StyleTier }) {
  return <Badge variant={tier === "trial" ? "outline" : "secondary"}>{tierLabel[tier]}</Badge>;
}

export function WeaverStatusBadge({ status }: { status: WeaverStatus }) {
  return (
    <Badge variant={status === "active" ? "secondary" : "outline"}>
      {status === "active" ? "接单中" : "暂停"}
    </Badge>
  );
}

export { taskLabel, orderLabel, tierLabel };
