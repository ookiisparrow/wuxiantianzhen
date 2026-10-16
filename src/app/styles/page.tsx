"use client";

import { useState, type ComponentProps } from "react";
import { HydrateGate } from "@/components/hydrate-gate";
import { PageHeader } from "@/components/page-header";
import { TierBadge } from "@/components/status-pills";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { yuan } from "@/lib/format";
import { availableForStyle } from "@/lib/selectors";
import { useStore } from "@/lib/store";
import type { StyleTier } from "@/lib/types";
import { toast } from "sonner";

export default function StylesPage() {
  return (
    <HydrateGate>
      <StylesBody />
    </HydrateGate>
  );
}

function StylesBody() {
  const { state, dispatch } = useStore();
  const [open, setOpen] = useState(false);

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="产品与设计"
        title="先把款式写成可执行标准"
        description="只给一张外观图，织女会各自摸索。正式生产的款必须有编号、版本、材料、图解说明、验收标准和件酬。试制款先小量，不要复制给多人。"
        actions={
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
              <Button>新建款式</Button>
            </DialogTrigger>
            <StyleForm
              onSubmit={(input) => {
                dispatch({ type: "addStyle", input });
                setOpen(false);
                toast.success(`${input.code} ${input.name} 已建档`);
              }}
            />
          </Dialog>
        }
      />

      <div className="grid gap-4">
        {state.styles.map((style) => {
          const available = availableForStyle(state, style.id);
          const unitCost = style.pieceRate + style.materialCost + style.packCost;
          return (
            <Card key={style.id} className="shadow-none">
              <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <p className="text-xs text-muted-foreground">
                    {style.code} · {style.version}
                  </p>
                  <CardTitle className="mt-1 font-heading text-2xl">{style.name}</CardTitle>
                </div>
                <div className="flex flex-wrap gap-2">
                  <TierBadge tier={style.tier} />
                </div>
              </CardHeader>
              <CardContent className="grid gap-6 lg:grid-cols-[1fr_14rem]">
                <dl className="grid gap-4 text-sm sm:grid-cols-2">
                  <Field label="材料标准" value={style.materialSpec} />
                  <Field label="图解 / 制作说明" value={style.diagramNote} />
                  <Field label="验收标准" value={style.qcStandard} />
                  <Field
                    label="成本口径"
                    value={`件酬 ${yuan(style.pieceRate)}，材料定额 ${yuan(style.materialCost)}，包装定额 ${yuan(style.packCost)}。单件直接成本约 ${yuan(unitCost)}，尚未计入平台费和运费。`}
                  />
                </dl>
                <div className="rounded-xl bg-muted/60 p-4 text-sm">
                  <p className="text-muted-foreground">售价 / 可售</p>
                  <p className="mt-1 font-heading text-2xl">{yuan(style.sellPrice)}</p>
                  <p className="mt-2 text-muted-foreground">仓库可发 {available} 件</p>
                  <p className="mt-3 text-xs leading-5 text-muted-foreground">
                    预计工时 {style.laborMinutes} 分钟。件酬是劳动报酬，不含材料报销。
                  </p>
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 leading-6">{value}</dd>
    </div>
  );
}

function StyleForm({
  onSubmit,
}: {
  onSubmit: (input: {
    code: string;
    name: string;
    version: string;
    tier: StyleTier;
    sellPrice: number;
    pieceRate: number;
    materialCost: number;
    packCost: number;
    laborMinutes: number;
    materialSpec: string;
    diagramNote: string;
    qcStandard: string;
  }) => void;
}) {
  const [tier, setTier] = useState<StyleTier>("traffic");

  return (
    <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>登记一款可生产的标准</DialogTitle>
        <DialogDescription>
          没有验收标准和件酬，就不要进入任务分配。试制款先写清楚“尚未验证”。
        </DialogDescription>
      </DialogHeader>
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          onSubmit({
            code: String(data.get("code") || "").trim().toUpperCase(),
            name: String(data.get("name") || "").trim(),
            version: String(data.get("version") || "v1").trim(),
            tier,
            sellPrice: Number(data.get("sellPrice")),
            pieceRate: Number(data.get("pieceRate")),
            materialCost: Number(data.get("materialCost")),
            packCost: Number(data.get("packCost")),
            laborMinutes: Number(data.get("laborMinutes")),
            materialSpec: String(data.get("materialSpec") || "").trim(),
            diagramNote: String(data.get("diagramNote") || "").trim(),
            qcStandard: String(data.get("qcStandard") || "").trim(),
          });
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Labeled name="code" label="款式编号" placeholder="D" required />
          <Labeled name="name" label="名称" placeholder="柠檬胸针" required />
          <Labeled name="version" label="版本" defaultValue="v1" required />
          <div className="grid gap-1.5">
            <Label>层级</Label>
            <Select value={tier} onValueChange={(value) => setTier(value as StyleTier)}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="traffic">基础引流款</SelectItem>
                <SelectItem value="diff">差异化款</SelectItem>
                <SelectItem value="trial">创新试制款</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Labeled name="sellPrice" label="售价" type="number" step="0.1" required />
          <Labeled name="pieceRate" label="件酬" type="number" step="0.1" required />
          <Labeled name="materialCost" label="材料定额" type="number" step="0.1" required />
          <Labeled name="packCost" label="包装定额" type="number" step="0.1" required />
          <Labeled name="laborMinutes" label="预计分钟" type="number" required />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="materialSpec">材料标准</Label>
          <Textarea id="materialSpec" name="materialSpec" required rows={2} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="diagramNote">图解说明</Label>
          <Textarea id="diagramNote" name="diagramNote" required rows={2} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="qcStandard">验收标准</Label>
          <Textarea id="qcStandard" name="qcStandard" required rows={2} />
        </div>
        <DialogFooter>
          <Button type="submit">保存款式</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function Labeled({
  name,
  label,
  ...props
}: ComponentProps<typeof Input> & { name: string; label: string }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={name}>{label}</Label>
      <Input id={name} name={name} {...props} />
    </div>
  );
}
