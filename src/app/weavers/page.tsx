"use client";

import { useMemo, useState } from "react";
import { HydrateGate } from "@/components/hydrate-gate";
import { PageHeader } from "@/components/page-header";
import { WeaverStatusBadge } from "@/components/status-pills";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
import { suggestQty, taskLoad } from "@/lib/selectors";
import { useStore } from "@/lib/store";
import { toast } from "sonner";

export default function WeaversPage() {
  return (
    <HydrateGate>
      <WeaversBody />
    </HydrateGate>
  );
}

function WeaversBody() {
  const { state, dispatch } = useStore();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);

  const styleOptions = useMemo(() => state.styles, [state.styles]);

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="生产人员"
        title="织女按会做的款和可用产能接任务"
        description="不要求每天汇报制作过程。系统只看她能做哪些款、这周还能接多少、质量是否需要返工。编码从 ZN0001 往下排。"
        actions={
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
              <Button>登记织女</Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>加入一位织女</DialogTitle>
                <DialogDescription>
                  先写清会做的款和周产能。自动分配以后再做，现在由负责人确认。
                </DialogDescription>
              </DialogHeader>
              <form
                className="grid gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  const name = String(data.get("name") || "").trim();
                  const weeklyCapacity = Number(data.get("weeklyCapacity"));
                  if (!name || !picked.length) {
                    toast.error("请填写姓名并至少选择一款会做的产品");
                    return;
                  }
                  dispatch({
                    type: "addWeaver",
                    input: {
                      name,
                      weeklyCapacity,
                      skills: picked,
                      status: "active",
                    },
                  });
                  setPicked([]);
                  setOpen(false);
                  toast.success(`${name} 已加入`);
                }}
              >
                <div className="grid gap-1.5">
                  <Label htmlFor="name">姓名</Label>
                  <Input id="name" name="name" required placeholder="阿南" />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="weeklyCapacity">每周大约可做件数</Label>
                  <Input
                    id="weeklyCapacity"
                    name="weeklyCapacity"
                    type="number"
                    min={1}
                    defaultValue={6}
                    required
                  />
                </div>
                <div className="grid gap-2">
                  <Label>会做的款</Label>
                  <div className="flex flex-wrap gap-2">
                    {styleOptions.map((style) => {
                      const on = picked.includes(style.id);
                      return (
                        <Button
                          key={style.id}
                          type="button"
                          size="sm"
                          variant={on ? "default" : "outline"}
                          onClick={() =>
                            setPicked((current) =>
                              current.includes(style.id)
                                ? current.filter((id) => id !== style.id)
                                : [...current, style.id],
                            )
                          }
                        >
                          {style.code} {style.name}
                        </Button>
                      );
                    })}
                  </div>
                </div>
                <DialogFooter>
                  <Button type="submit">保存</Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        }
      />

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {state.weavers.map((weaver) => {
          const load = taskLoad(state, weaver.id);
          const free = suggestQty(weaver, state);
          const names = weaver.skills
            .map((id) => state.styles.find((style) => style.id === id)?.name)
            .filter(Boolean)
            .join("、");
          return (
            <Card key={weaver.id} className="shadow-none">
              <CardHeader className="flex flex-row items-start justify-between gap-3">
                <div>
                  <p className="text-xs text-muted-foreground">{weaver.id}</p>
                  <CardTitle className="font-heading text-2xl">{weaver.name}</CardTitle>
                </div>
                <WeaverStatusBadge status={weaver.status} />
              </CardHeader>
              <CardContent className="space-y-3 text-sm">
                <p className="leading-6 text-muted-foreground">会做 {names || "尚未指定款式"}</p>
                <div className="grid grid-cols-2 gap-3 rounded-xl bg-muted/60 p-3">
                  <div>
                    <p className="text-xs text-muted-foreground">周产能</p>
                    <p className="mt-1 font-heading text-xl">{weaver.weeklyCapacity}</p>
                  </div>
                  <div>
                    <p className="text-xs text-muted-foreground">手头未入库</p>
                    <p className="mt-1 font-heading text-xl">{load}</p>
                  </div>
                </div>
                <p className="text-xs leading-5 text-muted-foreground">
                  {free > 0
                    ? `这周大约还能接 ${free} 件。下任务时按库存需要来，不要每人固定同一数量。`
                    : "手头任务已顶满产能，先等她提交或验收，再加新单。"}
                </p>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
