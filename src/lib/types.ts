export type StyleTier = "traffic" | "diff" | "trial";
export type WeaverStatus = "active" | "paused";
export type TaskStatus = "open" | "assigned" | "submitted" | "rework" | "accepted";
export type OrderStatus = "paid" | "shipped" | "confirmed" | "refunded";

export interface Style {
  id: string;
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
}

export interface Weaver {
  id: string;
  name: string;
  skills: string[];
  weeklyCapacity: number;
  status: WeaverStatus;
}

export interface Task {
  id: string;
  weaverId: string;
  styleId: string;
  promisedQty: number;
  dueDate: string;
  submittedQty: number;
  passedQty: number;
  failedQty: number;
  inboundFreight: number;
  status: TaskStatus;
  batchId?: string;
  note: string;
  createdAt: string;
}

export interface Batch {
  id: string;
  weaverId: string;
  styleId: string;
  taskId: string;
  qty: number;
  availableQty: number;
  inboundFreight: number;
  createdAt: string;
}

export interface Order {
  id: string;
  platformOrderId: string;
  styleId: string;
  batchId: string;
  weaverId: string;
  qty: number;
  paidAmount: number;
  platformFee: number;
  outboundFreight: number;
  status: OrderStatus;
  createdAt: string;
}

export interface Payout {
  id: string;
  weaverId: string;
  amount: number;
  createdAt: string;
  note: string;
}

export interface Activity {
  id: string;
  at: string;
  text: string;
}

export interface AppState {
  styles: Style[];
  weavers: Weaver[];
  tasks: Task[];
  batches: Batch[];
  orders: Order[];
  payouts: Payout[];
  activities: Activity[];
  counters: {
    weaver: number;
    task: number;
    batch: number;
    order: number;
    payout: number;
    style: number;
  };
}

export type Action =
  | { type: "hydrate"; state: AppState }
  | { type: "reset" }
  | {
      type: "addStyle";
      input: Omit<Style, "id">;
    }
  | {
      type: "addWeaver";
      input: Omit<Weaver, "id">;
    }
  | {
      type: "createTask";
      input: {
        weaverId: string;
        styleId: string;
        promisedQty: number;
        dueDate: string;
        note: string;
      };
    }
  | { type: "claimTask"; taskId: string; weaverId: string }
  | { type: "submitTask"; taskId: string; submittedQty: number }
  | { type: "advanceSubmitted"; taskId: string }
  | {
      type: "acceptTask";
      taskId: string;
      passedQty: number;
      failedQty: number;
      inboundFreight: number;
    }
  | {
      type: "createOrder";
      input: {
        platformOrderId: string;
        styleId: string;
        qty: number;
        paidAmount: number;
        platformFee: number;
        outboundFreight: number;
      };
    }
  | { type: "shipOrder"; orderId: string }
  | { type: "confirmOrder"; orderId: string }
  | { type: "refundOrder"; orderId: string }
  | { type: "payoutWeaver"; weaverId: string };
