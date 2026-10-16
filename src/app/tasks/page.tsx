"use client";

import { useMemo, useState } from "react";
import { EmptyState } from "@/components/empty-state";
import { HydrateGate } from "@/components/hydrate-gate";
import { PageHeader } from "@/components/page-header";
import { TaskStatusBadge } from "@/components/status-pills";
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
import { Textarea } from "@/components/ui/textarea";
import { addDaysIso, formatDate, isOverdue, todayIso } from "@/lib/format";
import { suggestQty } from "@/lib/selectors";
import { useStore } from "@/lib/store";
import { toast } from "sonner";

export default function TasksPage() {
  return (
    <HydrateGate>
      <TasksBody />
    </HydrateGate>
  );
}

function TasksBody() {
  const { state, dispatch } = useStore();
  const [open, setOpen] = useState(false);
  const [styleId, setStyleId] = useState(state.styles[0]?.id ?? "");
  const [weaverId, setWeaverId] = useState("");
  const [qcTask, setQcTask] = useState<string | null>(null);

  const capable = useMemo(
    () =>
      state.weavers.filter(
        (weaver) => weaver.status === "active" && weaver.skills.includes(styleId),
      ),
    [state.weavers, styleId],
  );

  const selectedWeaver = state.weavers.find((item) => item.id === weaverId);
  const qc = state.tasks.find((item) => item.id === qcTask);

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="生产闭环"
        title="任务只记录承诺、交付和验收"
        description="织女按任务做完、独立包装后寄仓。仓库点收合格才入库并记应付。返工不另付，报废不计报酬。"
        actions={
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
              <Button>分配任务</Button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-md">
              <DialogHeader>
                <DialogTitle>按库存需要分配，不要按人头摊</DialogTitle>
                <DialogDescription>
                  系统先给出会做这款、还有余量的织女。第一期仍由你确认后发出。
                </DialogDescription>
              </DialogHeader>
              <form
                className="grid gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  if (!weaverId || !styleId) {
                    toast.error("请选择款式和织女");
                    return;
                  }
                  dispatch({
                    type: "createTask",
                    input: {
                      weaverId,
                      styleId,
                      promisedQty: Number(data.get("promisedQty")),
                      dueDate: String(data.get("dueDate")),
                      note: String(data.get("note") || ""),
                    },
                  });
                  setOpen(false);
                  toast.success("任务已发出");
                }}
              >
                <div className="grid gap-1.5">
                  <Label>款式</Label>
                  <Select
                    value={styleId}
                    onValueChange={(value) => {
                      setStyleId(value);
                      setWeaverId("");
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="选择款式" />
                    </SelectTrigger>
                    <SelectContent>
                      {state.styles.map((style) => (
                        <SelectItem key={style.id} value={style.id}>
                          {style.code} {style.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1.5">
                  <Label>织女</Label>
                  <Select value={weaverId} onValueChange={setWeaverId}>
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="选择会做这款的人" />
                    </SelectTrigger>
                    <SelectContent>
                      {capable.map((weaver) => (
                        <SelectItem key={weaver.id} value={weaver.id}>
                          {weaver.name} · 还可接 {suggestQty(weaver, state)} 件
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {capable.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      没有人标记会做这款。先到织女页补技能，或先把试制款限制在打样的人。
                    </p>
                  ) : null}
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="promisedQty">承诺件数</Label>
                  <Input
                    id="promisedQty"
                    name="promisedQty"
                    type="number"
                    min={1}
                    defaultValue={selectedWeaver ? Math.max(1, suggestQty(selectedWeaver, state) || 4) : 4}
                    required
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="dueDate">承诺交付日</Label>
                  <Input
                    id="dueDate"
                    name="dueDate"
                    type="date"
                    defaultValue={addDaysIso(7)}
                    required
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="note">一次说清楚的要求</Label>
                  <Textarea
                    id="note"
                    name="note"
                    rows={2}
                    placeholder="按该款图解和验收标准。独立包装后整箱寄仓。"
                  />
                </div>
                <DialogFooter>
                  <Button type="submit">确认分配</Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        }
      />

      {state.tasks.length === 0 ? (
        <EmptyState
          title="还没有生产任务"
          detail="有可售库存时不必为了填满织女产能而下单。库存不够了，再按款式找会做的人。"
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>任务</TableHead>
                <TableHead>织女 / 款式</TableHead>
                <TableHead>数量</TableHead>
                <TableHead>承诺日</TableHead>
                <TableHead>状态</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {state.tasks.map((task) => {
                const weaver = state.weavers.find((item) => item.id === task.weaverId);
                const style = state.styles.find((item) => item.id === task.styleId);
                return (
                  <TableRow key={task.id}>
                    <TableCell className="font-medium">
                      <div>{task.id}</div>
                      <div className="max-w-48 text-xs text-muted-foreground">
                        {task.note || "按款式标准执行"}
                      </div>
                    </TableCell>
                    <TableCell>
                      {weaver?.name}
                      <div className="text-xs text-muted-foreground">{style?.name}</div>
                    </TableCell>
                    <TableCell>
                      承诺 {task.promisedQty}
                      {task.submittedQty ? ` · 提交 ${task.submittedQty}` : ""}
                      {task.passedQty ? ` · 合格 ${task.passedQty}` : ""}
                    </TableCell>
                    <TableCell>
                      {formatDate(task.dueDate)}
                      {isOverdue(task.dueDate, task.status) ? (
                        <div className="text-xs text-destructive">已过承诺日</div>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <TaskStatusBadge status={task.status} />
                    </TableCell>
                    <TableCell className="text-right">
                      {task.status === "assigned" || task.status === "rework" ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            dispatch({
                              type: "submitTask",
                              taskId: task.id,
                              submittedQty: task.promisedQty,
                            });
                            toast.success(`${task.id} 已按承诺件数提交到仓`);
                          }}
                        >
                          模拟提交
                        </Button>
                      ) : null}
                      {task.status === "submitted" ? (
                        <Button size="sm" onClick={() => setQcTask(task.id)}>
                          验收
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

      <Dialog open={Boolean(qc)} onOpenChange={(next) => !next && setQcTask(null)}>
        {qc ? (
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>按批次点收 {qc.id}</DialogTitle>
              <DialogDescription>
                提交 {qc.submittedQty} 件。合格件数入库并记应付，不合格进入返工，不另付加班费。
              </DialogDescription>
            </DialogHeader>
            <form
              className="grid gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                const data = new FormData(event.currentTarget);
                const passedQty = Number(data.get("passedQty"));
                const failedQty = Number(data.get("failedQty"));
                if (passedQty + failedQty !== qc.submittedQty) {
                  toast.error("合格与不合格件数必须等于提交数");
                  return;
                }
                dispatch({
                  type: "acceptTask",
                  taskId: qc.id,
                  passedQty,
                  failedQty,
                  inboundFreight: Number(data.get("inboundFreight") || 0),
                });
                setQcTask(null);
                toast.success("验收结果已记入库存和应付");
              }}
            >
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="passedQty">合格</Label>
                  <Input
                    id="passedQty"
                    name="passedQty"
                    type="number"
                    min={0}
                    defaultValue={qc.submittedQty}
                    required
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="failedQty">不合格</Label>
                  <Input
                    id="failedQty"
                    name="failedQty"
                    type="number"
                    min={0}
                    defaultValue={0}
                    required
                  />
                </div>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="inboundFreight">寄仓运费</Label>
                <Input
                  id="inboundFreight"
                  name="inboundFreight"
                  type="number"
                  step="0.1"
                  defaultValue={12}
                />
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                今天 {todayIso()}。合格品会生成生产批次，仓库必须知道是谁做的哪一款。
              </p>
              <DialogFooter>
                <Button type="submit">确认入库</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        ) : null}
      </Dialog>
    </div>
  );
}
