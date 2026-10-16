import { LOW_STOCK_THRESHOLD } from "@/lib/rules";
import { isOverdue, todayIso } from "@/lib/format";
import type { AppState, Order, Style, Task, Weaver } from "@/lib/types";

export function styleById(state: AppState, id: string) {
  return state.styles.find((item) => item.id === id);
}

export function weaverById(state: AppState, id: string) {
  return state.weavers.find((item) => item.id === id);
}

export function batchById(state: AppState, id: string) {
  return state.batches.find((item) => item.id === id);
}

export function availableForStyle(state: AppState, styleId: string) {
  return state.batches
    .filter((batch) => batch.styleId === styleId)
    .reduce((sum, batch) => sum + batch.availableQty, 0);
}

export function inProgressQty(state: AppState) {
  return state.tasks
    .filter((task) => task.status === "assigned" || task.status === "rework")
    .reduce((sum, task) => sum + task.promisedQty, 0);
}

export function pickBatch(state: AppState, styleId: string, qty: number) {
  return [...state.batches]
    .filter((batch) => batch.styleId === styleId && batch.availableQty >= qty)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
}

export function styleStock(state: AppState) {
  return state.styles.map((style) => {
    const available = availableForStyle(state, style.id);
    const making = state.tasks
      .filter(
        (task) =>
          task.styleId === style.id &&
          (task.status === "assigned" ||
            task.status === "rework" ||
            task.status === "submitted"),
      )
      .reduce((sum, task) => sum + task.promisedQty, 0);
    return { style, available, making, low: available < LOW_STOCK_THRESHOLD };
  });
}

export interface WeaverLedger {
  weaver: Weaver;
  accrued: number;
  confirmed: number;
  releasable: number;
  paid: number;
  clawback: number;
  openTasks: number;
  availableStock: number;
}

function laborFor(style: Style | undefined, qty: number) {
  return (style?.pieceRate ?? 0) * qty;
}

export function weaverLedgers(state: AppState): WeaverLedger[] {
  return state.weavers.map((weaver) => {
    const accrued = state.tasks
      .filter((task) => task.weaverId === weaver.id && task.status === "accepted")
      .reduce((sum, task) => {
        const style = styleById(state, task.styleId);
        return sum + laborFor(style, task.passedQty);
      }, 0);

    const weaverOrders = state.orders.filter((order) => order.weaverId === weaver.id);
    const confirmed = weaverOrders
      .filter((order) => order.status === "confirmed")
      .reduce((sum, order) => {
        const style = styleById(state, order.styleId);
        return sum + laborFor(style, order.qty);
      }, 0);

    const paid = state.payouts
      .filter((payout) => payout.weaverId === weaver.id)
      .reduce((sum, payout) => sum + payout.amount, 0);

    const clawback = Math.max(0, paid - confirmed);
    const releasable = Math.max(0, confirmed - paid);

    return {
      weaver,
      accrued,
      confirmed,
      releasable,
      paid,
      clawback,
      openTasks: state.tasks.filter(
        (task) =>
          task.weaverId === weaver.id &&
          (task.status === "assigned" ||
            task.status === "rework" ||
            task.status === "submitted"),
      ).length,
      availableStock: state.batches
        .filter((batch) => batch.weaverId === weaver.id)
        .reduce((sum, batch) => sum + batch.availableQty, 0),
    };
  });
}

export interface CrochetBooks {
  revenue: number;
  platformFee: number;
  material: number;
  pack: number;
  inboundFreight: number;
  outboundFreight: number;
  labor: number;
  contribution: number;
}

function isBooked(order: Order) {
  return order.status !== "refunded";
}

export function crochetBooks(state: AppState): CrochetBooks {
  const liveOrders = state.orders.filter(isBooked);
  const revenue = liveOrders.reduce((sum, order) => sum + order.paidAmount, 0);
  const platformFee = liveOrders.reduce((sum, order) => sum + order.platformFee, 0);
  const outboundFreight = liveOrders.reduce(
    (sum, order) => sum + order.outboundFreight,
    0,
  );
  const material = state.tasks
    .filter((task) => task.status === "accepted")
    .reduce((sum, task) => {
      const style = styleById(state, task.styleId);
      return sum + (style?.materialCost ?? 0) * task.passedQty;
    }, 0);
  const pack = state.tasks
    .filter((task) => task.status === "accepted")
    .reduce((sum, task) => {
      const style = styleById(state, task.styleId);
      return sum + (style?.packCost ?? 0) * task.passedQty;
    }, 0);
  const inboundFreight = state.batches.reduce(
    (sum, batch) => sum + batch.inboundFreight,
    0,
  );
  const labor = state.tasks
    .filter((task) => task.status === "accepted")
    .reduce((sum, task) => {
      const style = styleById(state, task.styleId);
      return sum + laborFor(style, task.passedQty);
    }, 0);

  return {
    revenue,
    platformFee,
    material,
    pack,
    inboundFreight,
    outboundFreight,
    labor,
    contribution:
      revenue -
      platformFee -
      material -
      pack -
      inboundFreight -
      outboundFreight -
      labor,
  };
}

export function alerts(state: AppState) {
  const items: { tone: "warn" | "info"; title: string; detail: string; href: string }[] =
    [];

  for (const task of state.tasks) {
    const weaver = weaverById(state, task.weaverId);
    const style = styleById(state, task.styleId);
    if (task.status === "submitted") {
      items.push({
        tone: "warn",
        title: "仓库待验收",
        detail: `${weaver?.name ?? "织女"} 提交了 ${style?.name ?? "款式"} ${task.submittedQty} 件`,
        href: "/tasks",
      });
    }
    if (isOverdue(task.dueDate, task.status)) {
      items.push({
        tone: "warn",
        title: "任务已过承诺日",
        detail: `${weaver?.name ?? "织女"} 的 ${style?.name ?? "款式"} 应于 ${task.dueDate} 交付`,
        href: "/tasks",
      });
    }
    if (task.status === "rework") {
      items.push({
        tone: "warn",
        title: "返工未完成",
        detail: `${style?.name ?? "款式"} 有 ${task.promisedQty} 件要按标准重做，不另付报酬`,
        href: "/tasks",
      });
    }
  }

  for (const row of styleStock(state)) {
    if (row.low && row.style.tier !== "trial") {
      items.push({
        tone: "info",
        title: `${row.style.name} 可售不足 ${LOW_STOCK_THRESHOLD} 件`,
        detail: `现有 ${row.available} 件，在制 ${row.making} 件。先补基础引流款，不要按织女产能盲目加单。`,
        href: "/stock",
      });
    }
  }

  for (const order of state.orders) {
    if (order.status === "paid") {
      items.push({
        tone: "info",
        title: "已付款待发货",
        detail: `${order.platformOrderId} 已锁定批次 ${order.batchId}`,
        href: "/orders",
      });
    }
    if (order.status === "shipped") {
      items.push({
        tone: "info",
        title: "已发货待确认",
        detail: `${order.platformOrderId} 确认收货后，对应件酬才可发放`,
        href: "/orders",
      });
    }
  }

  const releasable = weaverLedgers(state).filter((row) => row.releasable > 0);
  if (releasable.length) {
    items.push({
      tone: "info",
      title: "有可发放报酬",
      detail: releasable
        .map((row) => `${row.weaver.name} ¥${row.releasable.toFixed(2)}`)
        .join("、"),
      href: "/settlement",
    });
  }

  return items;
}

export function nextAction(state: AppState) {
  const submitted = state.tasks.find((task) => task.status === "submitted");
  if (submitted) {
    const weaver = weaverById(state, submitted.weaverId);
    const style = styleById(state, submitted.styleId);
    return {
      title: "先把到仓的一批验收掉",
      detail: `${weaver?.name ?? "织女"}的${style?.name ?? "成品"}已到仓。验收合格才会入库、记应付；不要先开新任务。`,
      href: "/tasks",
      label: "去验收",
    };
  }

  const paid = state.orders.find((order) => order.status === "paid");
  if (paid) {
    return {
      title: "把已付款订单交运",
      detail: `${paid.platformOrderId} 库存已经锁定，发货后等确认收货再动报酬。`,
      href: "/orders",
      label: "去发货",
    };
  }

  const shipped = state.orders.find((order) => order.status === "shipped");
  if (shipped) {
    return {
      title: "把确认收货的订单过账",
      detail: "确认收货是可发放的触发点，不是下单，也不是直播间口头成交。",
      href: "/orders",
      label: "去确认",
    };
  }

  const due = weaverLedgers(state).find((row) => row.releasable > 0);
  if (due) {
    return {
      title: "发放本期可结算报酬",
      detail: `${due.weaver.name} 已有确认收货对应的件酬，可以按周期发放。`,
      href: "/settlement",
      label: "去结算",
    };
  }

  const low = styleStock(state).find((row) => row.low && row.making === 0);
  if (low) {
    return {
      title: "按库存补一单基础款",
      detail: `${low.style.name} 可售不足，且没有在制。给会做这款的织女下任务，而不是每人固定 6 件。`,
      href: "/tasks",
      label: "去下任务",
    };
  }

  return {
    title: "闭环已经能转起来",
    detail: "下一件值得做的，是把演示数据换成你们真实的款式、件酬和一笔抖音订单。",
    href: "/rules",
    label: "看本期规则",
  };
}

export function taskLoad(state: AppState, weaverId: string) {
  return state.tasks
    .filter(
      (task) =>
        task.weaverId === weaverId &&
        (task.status === "assigned" ||
          task.status === "rework" ||
          task.status === "submitted"),
    )
    .reduce((sum, task) => sum + task.promisedQty, 0);
}

export function suggestQty(weaver: Weaver, state: AppState) {
  return Math.max(0, weaver.weeklyCapacity - taskLoad(state, weaver.id));
}

export function openTaskCount(tasks: Task[]) {
  return tasks.filter((task) => task.status !== "accepted").length;
}

export function todayLabel() {
  return todayIso();
}
