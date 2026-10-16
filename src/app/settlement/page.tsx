"use client";

import { HydrateGate } from "@/components/hydrate-gate";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDateTime, yuan } from "@/lib/format";
import { crochetBooks, weaverLedgers } from "@/lib/selectors";
import { useStore } from "@/lib/store";
import { toast } from "sonner";

export default function SettlementPage() {
  return (
    <HydrateGate>
      <SettlementBody />
    </HydrateGate>
  );
}

function SettlementBody() {
  const { state, dispatch } = useStore();
  const books = crochetBooks(state);
  const ledgers = weaverLedgers(state);

  const bookRows = [
    ["钩织销售收入", books.revenue, "已付款且未退款的订单实付"],
    ["平台费用", -books.platformFee, "按订单录入，不按口播佣金估"],
    ["材料定额", -books.material, "合格入库件数 × 款式材料定额"],
    ["包装定额", -books.pack, "织女端独立包装，按件定额"],
    ["寄仓运费", -books.inboundFreight, "按批次实际运费"],
    ["出库运费", -books.outboundFreight, "按未退款订单实际运费"],
    ["织女劳动报酬", -books.labor, "合格入库件数 × 件酬，含尚未发放"],
  ] as const;

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="财务口径"
        title="钩织账本单独算，不跟直播利润搅在一起"
        description="对外说钩织不赚商品利润，就要用同一套口径核验。这里只记钩织直接成本和织女报酬。其他商品利润、场地和运营费用不进这本账。"
      />

      <Card className="shadow-none">
        <CardHeader>
          <CardTitle className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
            <span>钩织商品独立账本</span>
            <span className="font-heading text-2xl">{yuan(books.contribution)}</span>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {bookRows.map(([label, amount, hint]) => (
            <div
              key={label}
              className="flex items-start justify-between gap-4 border-b border-border/60 py-2 last:border-0"
            >
              <div>
                <p className="text-sm">{label}</p>
                <p className="text-xs text-muted-foreground">{hint}</p>
              </div>
              <p className="text-sm tabular-nums">{yuan(amount)}</p>
            </div>
          ))}
          <p className="text-xs leading-5 text-muted-foreground">
            {books.contribution >= 0
              ? "按当前演示数据，钩织账本还没有明显亏到引流款。售价、件酬或运费一变，这个数就会动。"
              : "按当前口径，钩织引流款在贴直接成本。要维持“不赚利润”的说法，应调件酬、售价或把部分运费改记到经营账本，并对外保持同一套算法。"}
          </p>
        </CardContent>
      </Card>

      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>织女</TableHead>
              <TableHead>应付（已入库）</TableHead>
              <TableHead>已确认收货</TableHead>
              <TableHead>可发放</TableHead>
              <TableHead>已发放</TableHead>
              <TableHead className="text-right">本期发放</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {ledgers.map((row) => (
              <TableRow key={row.weaver.id}>
                <TableCell className="font-medium">
                  {row.weaver.name}
                  <div className="text-xs text-muted-foreground">{row.weaver.id}</div>
                </TableCell>
                <TableCell>{yuan(row.accrued)}</TableCell>
                <TableCell>{yuan(row.confirmed)}</TableCell>
                <TableCell>{yuan(row.releasable)}</TableCell>
                <TableCell>
                  {yuan(row.paid)}
                  {row.clawback > 0 ? (
                    <div className="text-xs text-destructive">
                      下期需抵扣 {yuan(row.clawback)}
                    </div>
                  ) : null}
                </TableCell>
                <TableCell className="text-right">
                  <Button
                    size="sm"
                    disabled={row.releasable <= 0}
                    onClick={() => {
                      dispatch({ type: "payoutWeaver", weaverId: row.weaver.id });
                      toast.success(`已向 ${row.weaver.name} 发放本期可发放金额`);
                    }}
                  >
                    发放
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <section className="space-y-3">
        <h2 className="font-heading text-lg">发放记录</h2>
        {state.payouts.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            还没有实付记录。确认收货后的件酬会停在可发放，等你按周期点一次发放。
          </p>
        ) : (
          <div className="space-y-2">
            {state.payouts.map((payout) => {
              const weaver = state.weavers.find((item) => item.id === payout.weaverId);
              return (
                <div
                  key={payout.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-4 py-3 text-sm"
                >
                  <span>
                    {weaver?.name} · {payout.note}
                  </span>
                  <span className="text-muted-foreground">
                    {yuan(payout.amount)} · {formatDateTime(payout.createdAt)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
