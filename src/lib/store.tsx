"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { todayIso } from "@/lib/format";
import { createSeedState } from "@/lib/seed";
import { pickBatch, styleById, suggestQty, weaverLedgers } from "@/lib/selectors";
import type { Action, AppState, Task } from "@/lib/types";

const STORAGE_KEY = "gouzhi-ops-v2";

function stamp() {
  return new Date().toISOString();
}

function pad(value: number) {
  return String(value).padStart(2, "0");
}

function dateCode(iso = todayIso()) {
  return iso.replaceAll("-", "").slice(2);
}

function pushActivity(state: AppState, text: string): AppState {
  return {
    ...state,
    activities: [{ id: `act-${stamp()}`, at: stamp(), text }, ...state.activities].slice(
      0,
      40,
    ),
  };
}

function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "hydrate":
      return action.state;
    case "reset":
      return createSeedState();
    case "addStyle": {
      const id = `st-${state.counters.style}`;
      return pushActivity(
        {
          ...state,
          styles: [...state.styles, { ...action.input, id }],
          counters: { ...state.counters, style: state.counters.style + 1 },
        },
        `新款 ${action.input.code} ${action.input.name} 已建档，版本 ${action.input.version}。`,
      );
    }
    case "addWeaver": {
      const id = `ZN${String(state.counters.weaver).padStart(4, "0")}`;
      return pushActivity(
        {
          ...state,
          weavers: [...state.weavers, { ...action.input, id }],
          counters: { ...state.counters, weaver: state.counters.weaver + 1 },
        },
        `织女 ${id} ${action.input.name} 已加入，周产能 ${action.input.weeklyCapacity} 件。`,
      );
    }
    case "createTask": {
      const id = `RW-${dateCode()}-${pad(state.counters.task)}`;
      const task: Task = {
        id,
        weaverId: action.input.weaverId,
        styleId: action.input.styleId,
        promisedQty: action.input.promisedQty,
        dueDate: action.input.dueDate,
        submittedQty: 0,
        passedQty: 0,
        failedQty: 0,
        inboundFreight: 0,
        status: "assigned",
        note: action.input.note,
        createdAt: stamp(),
      };
      const weaver = state.weavers.find((item) => item.id === action.input.weaverId);
      const style = styleById(state, action.input.styleId);
      return pushActivity(
        {
          ...state,
          tasks: [task, ...state.tasks],
          counters: { ...state.counters, task: state.counters.task + 1 },
        },
        `已把 ${style?.name ?? "款式"} ${action.input.promisedQty} 件分配给 ${weaver?.name ?? "织女"}，承诺 ${action.input.dueDate} 前交付。`,
      );
    }
    case "claimTask": {
      const task = state.tasks.find((item) => item.id === action.taskId);
      const weaver = state.weavers.find((item) => item.id === action.weaverId);
      if (!task || task.status !== "open" || !weaver || weaver.status !== "active") {
        return state;
      }
      if (!weaver.skills.includes(task.styleId)) return state;
      if (suggestQty(weaver, state) < task.promisedQty) return state;
      const style = styleById(state, task.styleId);
      return pushActivity(
        {
          ...state,
          tasks: state.tasks.map((item) =>
            item.id === task.id
              ? { ...item, weaverId: weaver.id, status: "assigned" as const }
              : item,
          ),
        },
        `${weaver.name} 接了 ${style?.name ?? "款式"} ${task.promisedQty} 件，承诺 ${task.dueDate} 前交付。`,
      );
    }
    case "submitTask": {
      const task = state.tasks.find((item) => item.id === action.taskId);
      if (!task || (task.status !== "assigned" && task.status !== "rework")) {
        return state;
      }
      return pushActivity(
        {
          ...state,
          tasks: state.tasks.map((item) =>
            item.id === action.taskId
              ? {
                  ...item,
                  submittedQty: action.submittedQty,
                  status: "submitted",
                }
              : item,
          ),
        },
        `${action.taskId} 已提交 ${action.submittedQty} 件，等待仓库按批次点收。`,
      );
    }
    case "acceptTask": {
      const task = state.tasks.find((item) => item.id === action.taskId);
      if (!task || task.status !== "submitted") return state;
      if (action.passedQty + action.failedQty !== task.submittedQty) return state;

      const now = stamp();
      let next = { ...state };
      let batchId: string | undefined;

      if (action.passedQty > 0) {
        batchId = `PC-${dateCode()}-${pad(state.counters.batch)}`;
        next = {
          ...next,
          batches: [
            {
              id: batchId,
              weaverId: task.weaverId,
              styleId: task.styleId,
              taskId: task.id,
              qty: action.passedQty,
              availableQty: action.passedQty,
              inboundFreight: action.inboundFreight,
              createdAt: now,
            },
            ...next.batches,
          ],
          counters: { ...next.counters, batch: next.counters.batch + 1 },
        };
      }

      const style = styleById(state, task.styleId);
      const remaining = action.failedQty;

      next = {
        ...next,
        tasks: next.tasks.map((item) => {
          if (item.id !== task.id) return item;
          if (remaining > 0) {
            return {
              ...item,
              passedQty: item.passedQty + action.passedQty,
              failedQty: item.failedQty + action.failedQty,
              inboundFreight: item.inboundFreight + action.inboundFreight,
              promisedQty: remaining,
              submittedQty: 0,
              status: "rework" as const,
              batchId: batchId ?? item.batchId,
              note: item.note,
            };
          }
          return {
            ...item,
            passedQty: item.passedQty + action.passedQty,
            failedQty: item.failedQty + action.failedQty,
            inboundFreight: item.inboundFreight + action.inboundFreight,
            status: "accepted" as const,
            batchId: batchId ?? item.batchId,
          };
        }),
      };

      const labor = (style?.pieceRate ?? 0) * action.passedQty;
      const text =
        remaining > 0
          ? `${task.id} 验收通过 ${action.passedQty} 件，已入库${batchId ? ` ${batchId}` : ""}，应付 ${labor.toFixed(2)} 元；${remaining} 件返工，不另付。`
          : `${task.id} 全部合格，批次 ${batchId} 已上架，应付劳动报酬 ${labor.toFixed(2)} 元。`;
      return pushActivity(next, text);
    }
    case "createOrder": {
      const batch = pickBatch(state, action.input.styleId, action.input.qty);
      if (!batch) return state;
      const id = `ord-${state.counters.order}`;
      const style = styleById(state, action.input.styleId);
      return pushActivity(
        {
          ...state,
          orders: [
            {
              id,
              platformOrderId: action.input.platformOrderId,
              styleId: action.input.styleId,
              batchId: batch.id,
              weaverId: batch.weaverId,
              qty: action.input.qty,
              paidAmount: action.input.paidAmount,
              platformFee: action.input.platformFee,
              outboundFreight: action.input.outboundFreight,
              status: "paid",
              createdAt: stamp(),
            },
            ...state.orders,
          ],
          batches: state.batches.map((item) =>
            item.id === batch.id
              ? { ...item, availableQty: item.availableQty - action.input.qty }
              : item,
          ),
          counters: { ...state.counters, order: state.counters.order + 1 },
        },
        `订单 ${action.input.platformOrderId} 已付款，从批次 ${batch.id} 锁定 ${style?.name ?? "商品"} ${action.input.qty} 件。`,
      );
    }
    case "shipOrder": {
      const order = state.orders.find((item) => item.id === action.orderId);
      if (!order || order.status !== "paid") return state;
      return pushActivity(
        {
          ...state,
          orders: state.orders.map((item) =>
            item.id === action.orderId ? { ...item, status: "shipped" } : item,
          ),
        },
        `${order.platformOrderId} 已交运。确认收货前，织女报酬仍停在应付。`,
      );
    }
    case "confirmOrder": {
      const order = state.orders.find((item) => item.id === action.orderId);
      if (!order || order.status !== "shipped") return state;
      const style = styleById(state, order.styleId);
      const labor = (style?.pieceRate ?? 0) * order.qty;
      return pushActivity(
        {
          ...state,
          orders: state.orders.map((item) =>
            item.id === action.orderId ? { ...item, status: "confirmed" } : item,
          ),
        },
        `${order.platformOrderId} 已确认收货，${labor.toFixed(2)} 元件酬转为可发放。`,
      );
    }
    case "refundOrder": {
      const order = state.orders.find((item) => item.id === action.orderId);
      if (!order || order.status === "refunded") return state;
      return pushActivity(
        {
          ...state,
          orders: state.orders.map((item) =>
            item.id === action.orderId ? { ...item, status: "refunded" } : item,
          ),
          batches: state.batches.map((item) =>
            item.id === order.batchId
              ? { ...item, availableQty: item.availableQty + order.qty }
              : item,
          ),
        },
        order.status === "confirmed"
          ? `${order.platformOrderId} 已退款并回库。对应件酬从可发放扣回；若已发放，下期抵扣。`
          : `${order.platformOrderId} 已退款，库存回到批次 ${order.batchId}。报酬仍按入库应付，不按未成交单发放。`,
      );
    }
    case "advanceSubmitted": {
      const task = state.tasks.find((item) => item.id === action.taskId);
      if (!task || task.status !== "submitted" || !task.weaverId) return state;
      const accepted = reducer(state, {
        type: "acceptTask",
        taskId: task.id,
        passedQty: task.submittedQty,
        failedQty: 0,
        inboundFreight: 12,
      });
      const batch = accepted.batches.find(
        (item) => item.taskId === task.id && item.availableQty >= task.submittedQty,
      );
      if (!batch) return accepted;
      const style = styleById(accepted, task.styleId);
      const qty = task.submittedQty;
      const sell = (style?.sellPrice ?? 0) * qty;
      return pushActivity(
        {
          ...accepted,
          orders: [
            {
              id: `ord-${accepted.counters.order}`,
              platformOrderId: `DY-DEMO-${task.id.slice(-2)}`,
              styleId: task.styleId,
              batchId: batch.id,
              weaverId: task.weaverId,
              qty,
              paidAmount: Number(sell.toFixed(2)),
              platformFee: Number((sell * 0.05).toFixed(2)),
              outboundFreight: 6 * qty,
              status: "confirmed",
              createdAt: stamp(),
            },
            ...accepted.orders,
          ],
          batches: accepted.batches.map((item) =>
            item.id === batch.id
              ? { ...item, availableQty: item.availableQty - qty }
              : item,
          ),
          counters: { ...accepted.counters, order: accepted.counters.order + 1 },
        },
        `演示后续：${task.id} 仓库验收通过，${qty} 件已确认收货，件酬可以发放。`,
      );
    }
    case "payoutWeaver": {
      const ledger = weaverLedgers(state).find(
        (row) => row.weaver.id === action.weaverId,
      );
      if (!ledger || ledger.releasable <= 0) return state;
      return pushActivity(
        {
          ...state,
          payouts: [
            {
              id: `pay-${state.counters.payout}`,
              weaverId: action.weaverId,
              amount: ledger.releasable,
              createdAt: stamp(),
              note: "按确认收货件数发放本期可发放报酬",
            },
            ...state.payouts,
          ],
          counters: { ...state.counters, payout: state.counters.payout + 1 },
        },
        `已向 ${ledger.weaver.name} 发放 ${ledger.releasable.toFixed(2)} 元。`,
      );
    }
    default:
      return state;
  }
}

interface StoreValue {
  state: AppState;
  dispatch: (action: Action) => void;
}

const StoreContext = createContext<StoreValue | null>(null);

const listeners = new Set<() => void>();
const serverSnapshot = createSeedState();
let current: AppState = serverSnapshot;
let loaded = false;

function emit() {
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readStorage() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return serverSnapshot;
    const parsed = JSON.parse(raw) as AppState;
    if (parsed?.styles && parsed?.weavers) return parsed;
  } catch {
    // Keep seed data if the browser cache is unreadable.
  }
  return serverSnapshot;
}

function getClientSnapshot() {
  return current;
}

function apply(action: Action) {
  current = reducer(current, action);
  if (typeof window !== "undefined") {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  }
  emit();
}

function loadClientStore() {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  const stored = readStorage();
  if (stored === current) return;
  current = stored;
  emit();
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const state = useSyncExternalStore(subscribe, getClientSnapshot, () => serverSnapshot);
  const dispatch = useCallback((action: Action) => apply(action), []);
  const value = useMemo(() => ({ state, dispatch }), [state, dispatch]);

  useEffect(() => {
    loadClientStore();
  }, []);

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore() {
  const value = useContext(StoreContext);
  if (!value) {
    throw new Error("useStore must be used inside StoreProvider");
  }
  return value;
}

