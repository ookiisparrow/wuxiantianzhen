import type { ReactNode } from "react";

export function EmptyState({
  title,
  detail,
  action,
}: {
  title: string;
  detail: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-start gap-3 rounded-xl border border-dashed border-border bg-card/60 px-5 py-10">
      <p className="font-heading text-lg text-foreground">{title}</p>
      <p className="max-w-lg text-sm leading-6 text-muted-foreground">{detail}</p>
      {action}
    </div>
  );
}
