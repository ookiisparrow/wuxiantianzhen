"use client";

import { HydrateGate } from "@/components/hydrate-gate";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { deferredDecisions, lockedRules } from "@/lib/rules";
import { useStore } from "@/lib/store";
import { toast } from "sonner";

export default function RulesPage() {
  return (
    <HydrateGate>
      <RulesBody />
    </HydrateGate>
  );
}

function RulesBody() {
  const { dispatch } = useStore();

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="第一期默认规则"
        title="能推进开发的，是先锁一套可改的默认"
        description="这些不是最终法律或税务意见，而是为了让闭环能转起来的建议默认。不同意就改规则，不要先改技术栈。演示数据存在这台浏览器里，可随时复位。"
        actions={
          <Button
            variant="outline"
            onClick={() => {
              dispatch({ type: "reset" });
              toast.success("已恢复演示数据");
            }}
          >
            恢复演示数据
          </Button>
        }
      />

      <section className="grid gap-3">
        {lockedRules.map((rule, index) => (
          <Card key={rule.id} className="shadow-none">
            <CardHeader>
              <p className="text-xs text-muted-foreground">默认 {index + 1}</p>
              <CardTitle className="text-lg">{rule.title}</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-sm leading-6 text-muted-foreground">{rule.detail}</p>
            </CardContent>
          </Card>
        ))}
      </section>

      <section className="space-y-3">
        <h2 className="font-heading text-lg">先不做、但不要假装已经决定</h2>
        <div className="grid gap-3 md:grid-cols-2">
          {deferredDecisions.map((item) => (
            <Card key={item.id} className="shadow-none">
              <CardHeader>
                <p className="text-xs text-muted-foreground">优先级 {item.priority}</p>
                <CardTitle className="text-base">{item.title}</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm leading-6 text-muted-foreground">{item.note}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      </section>

      <Card className="border-primary/20 bg-primary/5 shadow-none">
        <CardHeader>
          <CardTitle>建议的推进顺序</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm leading-6">
          <p>1. 用这个工作台把小樱桃或草莓钥匙扣走完整条链，看账本结余是否对得上宣传口径。</p>
          <p>2. 把演示款式、件酬、材料定额换成你们真实的一款引流款。</p>
          <p>3. 用一两笔真实抖音订单核对：付款、确认收货、退款分别怎么进账。</p>
          <p>4. 规则稳定后，再考虑微信小程序织女端、抖音订单接口和贴单机。现在接入只会把未定规则写死。</p>
        </CardContent>
      </Card>
    </div>
  );
}
