"use client";

import { useMemo, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { TierBadge } from "@/components/status-pills";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatDate, yuan } from "@/lib/format";
import { styleById, suggestQty, weaverLedgers } from "@/lib/selectors";
import { useStore } from "@/lib/store";
import { toast } from "sonner";

const steps = [
  { id: "pick", label: "筛选" },
  { id: "make", label: "交付" },
  { id: "pay", label: "结款" },
] as const;

type StepId = (typeof steps)[number]["id"];

export default function PlayPage() {
  const { state, dispatch } = useStore();
  const [weaverId, setWeaverId] = useState("ZN0004");
  const [step, setStep] = useState<StepId>("pick");
  const [onlySkilled, setOnlySkilled] = useState(true);
  const [hideTrial, setHideTrial] = useState(true);

  const weaver = state.weavers.find((item) => item.id === weaverId) ?? state.weavers[0];
  const ledger = weaverLedgers(state).find((row) => row.weaver.id === weaver?.id);
  const free = weaver ? suggestQty(weaver, state) : 0;

  const openTasks = useMemo(() => {
    if (!weaver) return [];
    return state.tasks
      .filter((task) => task.status === "open")
      .map((task) => {
        const style = styleById(state, task.styleId);
        const skilled = weaver.skills.includes(task.styleId);
        const fits = free >= task.promisedQty;
        const reason = !skilled
          ? "不会这款"
          : !fits
            ? `这周还剩 ${free} 件产能，这单要 ${task.promisedQty} 件`
            : "";
        return { task, style, reason };
      })
      .filter((row) => (onlySkilled ? !row.reason.startsWith("不会") : true))
      .filter((row) => (hideTrial ? row.style?.tier !== "trial" : true))
      .sort((a, b) => (b.style?.pieceRate ?? 0) - (a.style?.pieceRate ?? 0));
  }, [state, weaver, free, onlySkilled, hideTrial]);

  const mine = state.tasks.filter(
    (task) =>
      task.weaverId === weaver?.id &&
      (task.status === "assigned" || task.status === "rework" || task.status === "submitted"),
  );
  const submitted = mine.filter((task) => task.status === "submitted");

  if (!weaver || !ledger) return null;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="织女视角"
        title={`${weaver.name}，先选一单你接得下的`}
        description="筛选只看你会做的款、件酬和这周还剩多少产能。接单之后按图解做完、独立包装寄仓。钱要等仓库验收，并且买家确认收货，才会变成可发放。"
      />

      <div className="flex gap-2 overflow-x-auto">
        {state.weavers.map((item) => (
          <Button
            key={item.id}
            size="sm"
            variant={item.id === weaver.id ? "default" : "outline"}
            onClick={() => setWeaverId(item.id)}
          >
            {item.name}
          </Button>
        ))}
      </div>

      <div className="grid grid-cols-3 gap-2">
        {steps.map((item, index) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setStep(item.id)}
            className={`rounded-xl border px-3 py-3 text-left ${
              step === item.id
                ? "border-primary bg-primary/5"
                : "border-border bg-card"
            }`}
          >
            <p className="text-xs text-muted-foreground">0{index + 1}</p>
            <p className="mt-1 font-medium">{item.label}</p>
          </button>
        ))}
      </div>

      {step === "pick" ? (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant={onlySkilled ? "default" : "outline"}
              onClick={() => setOnlySkilled((value) => !value)}
            >
              只看我会的
            </Button>
            <Button
              size="sm"
              variant={hideTrial ? "default" : "outline"}
              onClick={() => setHideTrial((value) => !value)}
            >
              先不看试制款
            </Button>
            <p className="text-sm text-muted-foreground">这周还能接 {free} 件</p>
          </div>
          {openTasks.length === 0 ? (
            <Card className="shadow-none">
              <CardContent className="py-8 text-sm leading-6 text-muted-foreground">
                没有符合筛选的可接任务。关掉「只看我会的」或「先不看试制款」，或者这周产能已经接满。
              </CardContent>
            </Card>
          ) : (
            openTasks.map(({ task, style, reason }) => (
              <Card key={task.id} className="shadow-none">
                <CardHeader className="gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {style ? <TierBadge tier={style.tier} /> : null}
                    <p className="text-xs text-muted-foreground">
                      {task.promisedQty} 件 · {formatDate(task.dueDate)} 前
                    </p>
                  </div>
                  <CardTitle className="font-heading text-2xl">
                    {style?.name ?? "款式"}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3 text-sm leading-6">
                  <p>
                    件酬 {yuan(style?.pieceRate ?? 0)}，线材自己买，定额{" "}
                    {yuan(style?.materialCost ?? 0)}，不另报销。预计{" "}
                    {style?.laborMinutes ?? 0} 分钟一件。
                  </p>
                  <p className="text-muted-foreground">{style?.qcStandard}</p>
                  <p className="text-muted-foreground">{task.note}</p>
                  {reason ? (
                    <p className="text-destructive">{reason}</p>
                  ) : (
                    <Button
                      onClick={() => {
                        dispatch({ type: "claimTask", taskId: task.id, weaverId: weaver.id });
                        setStep("make");
                        toast.success(`已接 ${style?.name ?? "这单"}，去做完再交付`);
                      }}
                    >
                      接这单
                    </Button>
                  )}
                </CardContent>
              </Card>
            ))
          )}
        </section>
      ) : null}

      {step === "make" ? (
        <section className="space-y-3">
          {mine.length === 0 ? (
            <Card className="shadow-none">
              <CardContent className="space-y-3 py-8">
                <p className="text-sm leading-6 text-muted-foreground">
                  {weaver.name} 还没有待交付的活。先在筛选里接一单。
                </p>
                <Button variant="outline" onClick={() => setStep("pick")}>
                  去筛选
                </Button>
              </CardContent>
            </Card>
          ) : (
            mine.map((task) => {
              const style = styleById(state, task.styleId);
              return (
                <Card key={task.id} className="shadow-none">
                  <CardHeader>
                    <CardTitle className="font-heading text-xl">{style?.name}</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-3 text-sm leading-6">
                    <p>
                      {task.promisedQty} 件，{formatDate(task.dueDate)} 前寄到仓库。按图解做，每件独立包装。
                    </p>
                    <p className="text-muted-foreground">{style?.diagramNote}</p>
                    {task.status === "submitted" ? (
                      <p>已经提交 {task.submittedQty} 件，等仓库点收。这一步还不能打款。</p>
                    ) : (
                      <Button
                        onClick={() => {
                          dispatch({
                            type: "submitTask",
                            taskId: task.id,
                            submittedQty: task.promisedQty,
                          });
                          setStep("pay");
                          toast.success("已按承诺件数交付，去看这笔钱卡在哪");
                        }}
                      >
                        交付 {task.promisedQty} 件
                      </Button>
                    )}
                  </CardContent>
                </Card>
              );
            })
          )}
        </section>
      ) : null}

      {step === "pay" ? (
        <section className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-3">
            <Money label="已入库应付" value={ledger.accrued} hint="验收合格才记，还不能打" />
            <Money label="可发放" value={ledger.releasable} hint="买家确认收货之后" />
            <Money label="已发放" value={ledger.paid} hint="按周期打到你这里" />
          </div>
          {submitted.map((task) => {
            const style = styleById(state, task.styleId);
            const labor = (style?.pieceRate ?? 0) * task.submittedQty;
            return (
              <Card key={task.id} className="shadow-none">
                <CardHeader>
                  <CardTitle className="text-lg">
                    {style?.name} 已交付，还不能结
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3 text-sm leading-6">
                  <p className="text-muted-foreground">
                    仓库还没验收。就算验收通过，也要等这 {task.submittedQty} 件卖出并确认收货，
                    {yuan(labor)} 才会变成可发放。下面这两步不是织女做的，演示里可以快进。
                  </p>
                  <Button
                    onClick={() => {
                      dispatch({ type: "advanceSubmitted", taskId: task.id });
                      toast.success("仓库已验收，买家已确认收货");
                    }}
                  >
                    快进到可发放
                  </Button>
                </CardContent>
              </Card>
            );
          })}
          <Card className="shadow-none">
            <CardContent className="space-y-3 py-6">
              <p className="text-sm leading-6 text-muted-foreground">
                {ledger.releasable > 0
                  ? `${weaver.name} 现在可以领 ${yuan(ledger.releasable)}。这是确认收货对应的件酬，不是直播间口头成交。`
                  : `${weaver.name} 现在没有可发放的钱。交付之后，先等验收和确认收货。`}
              </p>
              <Button
                disabled={ledger.releasable <= 0}
                onClick={() => {
                  dispatch({ type: "payoutWeaver", weaverId: weaver.id });
                  toast.success(`已向 ${weaver.name} 发放本期报酬`);
                }}
              >
                领取本期报酬
              </Button>
            </CardContent>
          </Card>
        </section>
      ) : null}
    </div>
  );
}

function Money({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <Card className="shadow-none">
      <CardHeader className="pb-2">
        <p className="text-xs text-muted-foreground">{label}</p>
        <CardTitle className="font-heading text-2xl">{yuan(value)}</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-xs leading-5 text-muted-foreground">{hint}</p>
      </CardContent>
    </Card>
  );
}
