"use client";

import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatDateTime, qty, yuan } from "@/lib/format";
import {
  alerts,
  availableForStyle,
  crochetBooks,
  inProgressQty,
  nextAction,
  weaverLedgers,
} from "@/lib/selectors";
import { useStore } from "@/lib/store";

const pipeline = [
  { href: "/styles", label: "款式标准", hint: "图解、材料、验收、件酬" },
  { href: "/tasks", label: "任务验收", hint: "分配、提交、合格入库" },
  { href: "/stock", label: "批次库存", hint: "织女 + 款式 + 批次" },
  { href: "/orders", label: "销售发货", hint: "付款、交运、确认、退款" },
  { href: "/settlement", label: "织女结算", hint: "应付、可发放、实付" },
];

export default function OverviewPage() {
  return <OverviewBody />;
}

function OverviewBody() {
  const { state } = useStore();
  const books = crochetBooks(state);
  const ledgers = weaverLedgers(state);
  const action = nextAction(state);
  const flags = alerts(state);
  const sellable = state.styles.reduce(
    (sum, style) => sum + availableForStyle(state, style.id),
    0,
  );
  const releasable = ledgers.reduce((sum, row) => sum + row.releasable, 0);

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="负责人工作台"
        title="先把一件货的完整规则跑通"
        description="不要从技术选型或小程序页面开始。这一期只做基础引流款：从标准到任务、入库、抖音订单、退款和织女拿到钱，账能对上。"
      />

      <Card className="border-primary/20 bg-primary/5 shadow-none">
        <CardHeader className="gap-2">
          <p className="text-xs font-medium tracking-[0.16em] text-primary uppercase">
            这一步由你来当织女
          </p>
          <CardTitle className="font-heading text-2xl">筛选、接单、交付、结款</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <p className="max-w-xl text-sm leading-6 text-muted-foreground">
            默认扮演阿南。她会做小樱桃和草莓钥匙扣，这周还没有活。先比较件酬和工时，接一单，做完提交，再看这笔钱什么时候能发。
          </p>
          <Button asChild>
            <Link href="/play">
              开始扮演
              <ArrowRight data-icon="inline-end" />
            </Link>
          </Button>
        </CardContent>
      </Card>

      <Card className="shadow-none">
        <CardHeader className="gap-2">
          <p className="text-xs font-medium tracking-[0.16em] text-primary uppercase">
            现在最该做的一步
          </p>
          <CardTitle className="font-heading text-2xl">{action.title}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <p className="max-w-xl text-sm leading-6 text-muted-foreground">
            {action.detail}
          </p>
          <Button asChild>
            <Link href={action.href}>
              {action.label}
              <ArrowRight data-icon="inline-end" />
            </Link>
          </Button>
        </CardContent>
      </Card>

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Metric label="可售库存" value={qty(sellable)} hint="按批次可发，不是在制件数" />
        <Metric label="在制与待验" value={qty(inProgressQty(state))} hint="已分配未入库" />
        <Metric label="可发放报酬" value={yuan(releasable)} hint="仅确认收货对应件数" />
        <Metric
          label="钩织账本结余"
          value={yuan(books.contribution)}
          hint={books.contribution >= 0 ? "按当前口径尚未亏到引流款" : "按当前口径引流款在贴钱"}
        />
      </section>

      <section>
        <h2 className="mb-3 font-heading text-lg">闭环怎么走</h2>
        <div className="grid gap-3 md:grid-cols-5">
          {pipeline.map((step, index) => (
            <Link
              key={step.href}
              href={step.href}
              className="rounded-xl border border-border bg-card p-4 transition-colors hover:border-primary/30"
            >
              <p className="text-xs text-muted-foreground">0{index + 1}</p>
              <p className="mt-2 font-medium">{step.label}</p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">{step.hint}</p>
            </Link>
          ))}
        </div>
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="shadow-none">
          <CardHeader>
            <CardTitle>需要人看的事</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {flags.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                没有待验收、逾期、低库存或待发货。正常单继续自动停在规则上即可。
              </p>
            ) : (
              flags.slice(0, 6).map((item) => (
                <Link
                  key={`${item.title}-${item.detail}`}
                  href={item.href}
                  className="block rounded-lg border border-border/80 px-3 py-2.5 hover:bg-muted/50"
                >
                  <p className="text-sm font-medium">{item.title}</p>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    {item.detail}
                  </p>
                </Link>
              ))
            )}
          </CardContent>
        </Card>

        <Card className="shadow-none">
          <CardHeader>
            <CardTitle>最近流水</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {state.activities.slice(0, 6).map((item) => (
              <div key={item.id} className="flex gap-3">
                <span className="mt-1 size-1.5 shrink-0 rounded-full bg-primary/70" />
                <div>
                  <p className="text-sm leading-6">{item.text}</p>
                  <p className="text-xs text-muted-foreground">{formatDateTime(item.at)}</p>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function Metric({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint: string;
}) {
  return (
    <Card className="shadow-none">
      <CardHeader className="pb-2">
        <p className="text-xs text-muted-foreground">{label}</p>
        <CardTitle className="font-heading text-2xl">{value}</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-xs leading-5 text-muted-foreground">{hint}</p>
      </CardContent>
    </Card>
  );
}
