"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import {
  BookOpen,
  Boxes,
  CircleDollarSign,
  ClipboardList,
  LayoutDashboard,
  Menu,
  Package,
  Shirt,
  Users,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";

const links = [
  { href: "/", label: "总览", icon: LayoutDashboard },
  { href: "/styles", label: "款式", icon: Shirt },
  { href: "/weavers", label: "织女", icon: Users },
  { href: "/tasks", label: "生产", icon: ClipboardList },
  { href: "/stock", label: "库存", icon: Boxes },
  { href: "/orders", label: "订单", icon: Package },
  { href: "/settlement", label: "结算", icon: CircleDollarSign },
  { href: "/rules", label: "规则", icon: BookOpen },
];

function PageSkeleton() {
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

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();

  return (
    <nav className="flex flex-col gap-1">
      {links.map((link) => {
        const active = pathname === link.href;
        const Icon = link.icon;
        return (
          <Link
            key={link.href}
            href={link.href}
            onClick={onNavigate}
            className={cn(
              "flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors",
              active
                ? "bg-sidebar-accent text-sidebar-accent-foreground"
                : "text-sidebar-foreground/75 hover:bg-sidebar-accent/70 hover:text-sidebar-foreground",
            )}
          >
            <Icon className="size-4" />
            {link.label}
          </Link>
        );
      })}
    </nav>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const { mounted } = useStore();
  const [open, setOpen] = useState(false);

  return (
    <div className="min-h-svh bg-background">
      <aside className="fixed inset-y-0 left-0 hidden w-60 flex-col border-r border-sidebar-border bg-sidebar px-4 py-5 md:flex">
        <Brand />
        <Separator className="my-4" />
        <NavLinks />
        <p className="mt-auto pt-6 text-xs leading-5 text-muted-foreground">
          第一期只服务负责人。织女端和小程序以后再拆，不先做第二套录入。
        </p>
      </aside>

      <div className="md:pl-60">
        <header className="sticky top-0 z-30 flex items-center gap-3 border-b border-border/80 bg-background/90 px-4 py-3 backdrop-blur md:hidden">
          <Button
            variant="outline"
            size="icon-sm"
            onClick={() => setOpen(true)}
            aria-label="打开菜单"
          >
            <Menu />
          </Button>
          <span className="font-heading text-base">钩织运营台</span>
        </header>
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent side="left" className="w-72 bg-sidebar">
            <SheetHeader>
              <SheetTitle className="sr-only">导航</SheetTitle>
              <Brand />
            </SheetHeader>
            <div className="px-2 pb-6">
              <NavLinks onNavigate={() => setOpen(false)} />
            </div>
          </SheetContent>
        </Sheet>
        <main className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
          {mounted ? children : <PageSkeleton />}
        </main>
      </div>
    </div>
  );
}

function Brand() {
  return (
    <Link href="/" className="flex items-center gap-3 px-1">
      <span className="grid size-9 place-items-center rounded-lg bg-primary text-sm font-medium text-primary-foreground">
        钩
      </span>
      <span>
        <span className="block font-heading text-base leading-none">钩织运营台</span>
        <span className="mt-1 block text-xs text-muted-foreground">第一期闭环</span>
      </span>
    </Link>
  );
}
