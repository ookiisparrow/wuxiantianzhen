"use client";

import { EmptyState } from "@/components/empty-state";
import { HydrateGate } from "@/components/hydrate-gate";
import { PageHeader } from "@/components/page-header";
import { TierBadge } from "@/components/status-pills";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDateTime, qty, yuan } from "@/lib/format";
import { styleStock } from "@/lib/selectors";
import { useStore } from "@/lib/store";

export default function StockPage() {
  return (
    <HydrateGate>
      <StockBody />
    </HydrateGate>
  );
}

function StockBody() {
  const { state } = useStore();
  const rows = styleStock(state);

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="仓储履约"
        title="库存必须带着织女和批次"
        description="如果仓库只记“款式 A 还剩 20 件”，后面就无法知道谁的货卖出去了。第一期按批次和数量管理，不给每件打序列号。"
      />

      <div className="grid gap-3 md:grid-cols-3">
        {rows.map(({ style, available, making, low }) => (
          <Card key={style.id} className="shadow-none">
            <CardHeader className="flex flex-row items-start justify-between gap-2">
              <div>
                <p className="text-xs text-muted-foreground">{style.code}</p>
                <CardTitle className="font-heading text-xl">{style.name}</CardTitle>
              </div>
              <TierBadge tier={style.tier} />
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <p className="font-heading text-2xl">{qty(available)}</p>
              <p className="text-muted-foreground">在制 / 待验 {making} 件</p>
              <p className="text-xs leading-5 text-muted-foreground">
                {low
                  ? "可售偏低。若没有在制，再决定是否补任务，不要按织女产能自动加单。"
                  : "先消化现货。生产计划跟销量走，不跟满员产能走。"}
              </p>
            </CardContent>
          </Card>
        ))}
      </div>

      {state.batches.length === 0 ? (
        <EmptyState
          title="还没有入库批次"
          detail="织女提交并通过验收后，这里会出现 PC 开头的生产批次。出库时订单会锁定其中一批。"
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>批次</TableHead>
                <TableHead>织女</TableHead>
                <TableHead>款式</TableHead>
                <TableHead>入库</TableHead>
                <TableHead>可发</TableHead>
                <TableHead>寄仓运费</TableHead>
                <TableHead>入库时间</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {state.batches.map((batch) => {
                const weaver = state.weavers.find((item) => item.id === batch.weaverId);
                const style = state.styles.find((item) => item.id === batch.styleId);
                return (
                  <TableRow key={batch.id}>
                    <TableCell className="font-medium">
                      {batch.id}
                      <div className="text-xs text-muted-foreground">{batch.taskId}</div>
                    </TableCell>
                    <TableCell>
                      {weaver?.id}
                      <div className="text-xs text-muted-foreground">{weaver?.name}</div>
                    </TableCell>
                    <TableCell>{style?.name}</TableCell>
                    <TableCell>{batch.qty}</TableCell>
                    <TableCell>{batch.availableQty}</TableCell>
                    <TableCell>{yuan(batch.inboundFreight)}</TableCell>
                    <TableCell>{formatDateTime(batch.createdAt)}</TableCell>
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
