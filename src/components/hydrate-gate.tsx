"use client";

import type { ReactNode } from "react";
import { useStore } from "@/lib/store";

export function HydrateGate({ children }: { children: ReactNode }) {
  const { ready } = useStore();

  if (!ready) {
    return (
      <div className="space-y-4">
        <div className="h-10 w-48 animate-pulse rounded-lg bg-muted" />
        <div className="h-24 animate-pulse rounded-xl bg-muted" />
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="h-28 animate-pulse rounded-xl bg-muted" />
          <div className="h-28 animate-pulse rounded-xl bg-muted" />
          <div className="h-28 animate-pulse rounded-xl bg-muted" />
        </div>
      </div>
    );
  }

  return children;
}
