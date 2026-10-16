"use client";

import { useMemo, useState } from "react";
import { EmptyState } from "@/components/empty-state";
import { HydrateGate } from "@/components/hydrate-gate";
import { PageHeader } from "@/components/page-header";
import { OrderStatusBadge } from "@/components/status-pills";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDateTime, yuan } from "@/lib/format";
import { DEFAULT_OUTBOUND_FREIGHT, PLATFORM_FEE_RATE } from "@/lib/rules";
import { availableForStyle, pickBatch } from "@/lib/selectors";
import { useStore } from "@/lib/store";
import { toast } from "sonner";

export default function OrdersPage() {
  return (
    <HydrateGate>
      <OrdersBody />
    </HydrateGate>
  );
}

function OrdersBody() {
  const { state, dispatch } = useStore();
  const [open, setOpen] = useState(false);
  const [styleId, setStyleId] = useState(state.styles[0]?.id ?? "");
  const style = state.styles.find((item) => item.id === styleId);
  const batch = useMemo(
    () => (styleId ? pickBatch(state, styleId, 1) : undefined),
    [state, styleId],
  );
  const available = styleId ? availableForStyle(state, styleId) : 0;

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="销售与结算状态"
        title="下单、确认收货和平台结算不是一回事"
        description="这一期用手录抖音订单，把付款、发货、确认收货和退款分开。织女报酬只在确认收货后进入可发放，不看直播间口头成交。"
        actions={
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
              <Button>录入订单</Button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-md">
              <DialogHeader>
                <DialogTitle>按真实成交录入一笔</DialogTitle>
                <DialogDescription>
                  系统会按先进先出锁定一个生产批次。没有可发库存就不要先记销量。
                </DialogDescription>
              </DialogHeader>
              <form
                className="grid gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  const qty = Number(data.get("qty"));
                  if (!pickBatch(state, styleId, qty)) {
                    toast.error("没有足够的同批次可发库存");
                    return;
                  }
                  dispatch({
                    type: "createOrder",
                    input: {
                      platformOrderId: String(data.get("platformOrderId") || "").trim(),
                      styleId,
                      qty,
                      paidAmount: Number(data.get("paidAmount")),
                      platformFee: Number(data.get("platformFee")),
                      outboundFreight: Number(data.get("outboundFreight")),
                    },
                  });
                  setOpen(false);
                  toast.success("订单已锁定批次库存");
                }}
              >
                <div className="grid gap-1.5">
                  <Label htmlFor="platformOrderId">抖音订单号</Label>
                  <Input
                    id="platformOrderId"
                    name="platformOrderId"
                    required
                    placeholder="DY-8842xxx"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label>款式</Label>
                  <Select value={styleId} onValueChange={setStyleId}>
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {state.styles.map((item) => (
                        <SelectItem key={item.id} value={item.id}>
                          {item.name} · 可发 {availableForStyle(state, item.id)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="grid gap-1.5">
                    <Label htmlFor="qty">件数</Label>
                    <Input id="qty" name="qty" type="number" min={1} defaultValue={1} required />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="paidAmount">实付</Label>
                    <Input
                      id="paidAmount"
                      name="paidAmount"
                      type="number"
                      step="0.1"
                      defaultValue={style?.sellPrice}
                      required
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="platformFee">平台费</Label>
                    <Input
                      id="platformFee"
                      name="platformFee"
                      type="number"
                      step="0.01"
                      defaultValue={Number(
                        ((style?.sellPrice ?? 0) * PLATFORM_FEE_RATE).toFixed(2),
                      )}
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="outboundFreight">出库运费</Label>
                    <Input
                      id="outboundFreight"
                      name="outboundFreight"
                      type="number"
                      step="0.1"
                      defaultValue={DEFAULT_OUTBOUND_FREIGHT}
                    />
                  </div>
                </div>
                <p className="text-xs leading-5 text-muted-foreground">
                  {batch
                    ? `将锁定批次 ${batch.id}，生产者 ${batch.weaverId}。现有可发 ${available} 件。`
                    : "这款目前没有可发库存。"}
                </p>
                <DialogFooter>
                  <Button type="submit" disabled={!batch}>
                    确认付款并锁库
                  </Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        }
      />

      {state.orders.length === 0 ? (
        <EmptyState
          title="还没有销售订单"
          detail="有库存后再录入真实平台订单。不要用直播间口播数量代替可分账数量。"
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>订单</TableHead>
                <TableHead>款式 / 批次</TableHead>
                <TableHead>金额</TableHead>
                <TableHead>状态</TableHead>
                <TableHead className="text-right">流转</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {state.orders.map((order) => {
                const styleItem = state.styles.find((item) => item.id === order.styleId);
                const weaver = state.weavers.find((item) => item.id === order.weaverId);
                return (
                  <TableRow key={order.id}>
                    <TableCell className="font-medium">
                      {order.platformOrderId}
                      <div className="text-xs text-muted-foreground">
                        {formatDateTime(order.createdAt)}
                      </div>
                    </TableCell>
                    <TableCell>
                      {styleItem?.name} × {order.qty}
                      <div className="text-xs text-muted-foreground">
                        {order.batchId} · {weaver?.name}
                      </div>
                    </TableCell>
                    <TableCell>
                      {yuan(order.paidAmount)}
                      <div className="text-xs text-muted-foreground">
                        平台费 {yuan(order.platformFee)} · 运费 {yuan(order.outboundFreight)}
                      </div>
                    </TableCell>
                    <TableCell>
                      <OrderStatusBadge status={order.status} />
                    </TableCell>
                    <TableCell className="space-x-2 text-right">
                      {order.status === "paid" ? (
                        <Button
                          size="sm"
                          onClick={() => {
                            dispatch({ type: "shipOrder", orderId: order.id });
                            toast.success("已交运");
                          }}
                        >
                          发货
                        </Button>
                      ) : null}
                      {order.status === "shipped" ? (
                        <Button
                          size="sm"
                          onClick={() => {
                            dispatch({ type: "confirmOrder", orderId: order.id });
                            toast.success("已确认收货，件酬可发放");
                          }}
                        >
                          确认收货
                        </Button>
                      ) : null}
                      {order.status !== "refunded" ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            dispatch({ type: "refundOrder", orderId: order.id });
                            toast.success("已退款并回库");
                          }}
                        >
                          退款
                        </Button>
                      ) : null}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
