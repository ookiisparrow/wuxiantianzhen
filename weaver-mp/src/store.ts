import { reactive } from "vue";

export type Tier = "traffic" | "trial";
export type TaskStatus = "open" | "assigned" | "submitted" | "accepted";

export interface Style {
  id: string;
  name: string;
  tier: Tier;
  pieceRate: number;
  materialCost: number;
  laborMinutes: number;
  qcStandard: string;
  diagramNote: string;
}

export interface Weaver {
  id: string;
  name: string;
  skills: string[];
  weeklyCapacity: number;
}

export interface Task {
  id: string;
  weaverId: string;
  styleId: string;
  qty: number;
  due: string;
  status: TaskStatus;
  note: string;
}

export interface Payout {
  id: string;
  weaverId: string;
  amount: number;
}

interface Shop {
  weaverId: string;
  tasks: Task[];
  payouts: Payout[];
}

const KEY = "gouzhi-mp-v1";

export const styles: Style[] = [
  {
    id: "st-a",
    name: "小樱桃胸针",
    tier: "traffic",
    pieceRate: 18,
    materialCost: 6.5,
    laborMinutes: 90,
    qcStandard: "两个果一样高，叶子不卷，线头藏好。",
    diagramNote: "图解 v1：花萼 6 针起，别针缝死，不用胶水。",
  },
  {
    id: "st-b",
    name: "草莓钥匙扣",
    tier: "traffic",
    pieceRate: 20,
    materialCost: 7,
    laborMinutes: 110,
    qcStandard: "颗粒匀，环好开，不漏棉。",
    diagramNote: "图解 v1：颗粒 8 组，叶子 3 片。",
  },
  {
    id: "st-c",
    name: "试制小花胸针",
    tier: "trial",
    pieceRate: 28,
    materialCost: 8,
    laborMinutes: 150,
    qcStandard: "花瓣 5 片，花心不歪。",
    diagramNote: "图解还没定，只给会做的人。",
  },
];

export const weavers: Weaver[] = [
  { id: "ZN0004", name: "阿南", skills: ["st-a", "st-b"], weeklyCapacity: 6 },
  { id: "ZN0001", name: "林晚", skills: ["st-a", "st-b"], weeklyCapacity: 6 },
  { id: "ZN0003", name: "小禾", skills: ["st-a", "st-c"], weeklyCapacity: 4 },
];

function seed(): Shop {
  return {
    weaverId: "ZN0004",
    payouts: [{ id: `pay-${Date.now() - 86400000}`, weaverId: "ZN0004", amount: 108 }],
    tasks: [
      {
        id: "RW-07",
        weaverId: "",
        styleId: "st-a",
        qty: 4,
        due: "10月24日",
        status: "open",
        note: "基础引流款。每件独立包装，整箱寄到仓库。",
      },
      {
        id: "RW-08",
        weaverId: "",
        styleId: "st-b",
        qty: 4,
        due: "10月24日",
        status: "open",
        note: "工钱更高，一件多 20 分钟。",
      },
      {
        id: "RW-09",
        weaverId: "",
        styleId: "st-c",
        qty: 2,
        due: "10月22日",
        status: "open",
        note: "试制款。图解没验证完，不会这款就不要接。",
      },
      {
        id: "RW-04",
        weaverId: "ZN0004",
        styleId: "st-a",
        qty: 6,
        due: "10月18日",
        status: "accepted",
        note: "已检查，等发钱。",
      },
      {
        id: "RW-05",
        weaverId: "ZN0004",
        styleId: "st-b",
        qty: 4,
        due: "10月18日",
        status: "accepted",
        note: "已检查，等发钱。",
      },
      {
        id: "RW-01",
        weaverId: "ZN0001",
        styleId: "st-a",
        qty: 6,
        due: "10月20日",
        status: "assigned",
        note: "林晚这周的活已经接满。",
      },
    ],
  };
}

function load(): Shop {
  try {
    const saved = uni.getStorageSync(KEY) as Shop | "";
    if (saved && saved.tasks && saved.weaverId) return saved;
  } catch {
    // 第一次打开用演示数据。
  }
  return seed();
}

export const shop = reactive<Shop>(load());

function save() {
  try {
    uni.setStorageSync(KEY, JSON.parse(JSON.stringify(shop)) as Shop);
  } catch {
    // 有些浏览器（比如 file:// 下的 Safari）不允许本地存储，演示仍应能点下去。
  }
}

export function yuan(value: number) {
  return `¥${value.toFixed(2)}`;
}

export function styleOf(id: string) {
  return styles.find((item) => item.id === id);
}

export function currentWeaver() {
  return weavers.find((item) => item.id === shop.weaverId) ?? weavers[0];
}

export function freeCapacity(weaver = currentWeaver()) {
  const used = shop.tasks
    .filter(
      (task) =>
        task.weaverId === weaver.id &&
        (task.status === "assigned" || task.status === "submitted"),
    )
    .reduce((sum, task) => sum + task.qty, 0);
  return Math.max(0, weaver.weeklyCapacity - used);
}

export function setWeaver(id: string) {
  shop.weaverId = id;
  save();
}

export function claim(taskId: string) {
  const weaver = currentWeaver();
  const task = shop.tasks.find((item) => item.id === taskId);
  if (!task || task.status !== "open") return "这单已经被人接了";
  if (!weaver.skills.includes(task.styleId)) return "不会这款";
  if (freeCapacity(weaver) < task.qty) {
    return `还能做 ${freeCapacity(weaver)} 件，这单要 ${task.qty} 件`;
  }
  task.weaverId = weaver.id;
  task.status = "assigned";
  save();
  return "";
}

export function deliver(taskId: string) {
  const task = shop.tasks.find((item) => item.id === taskId);
  if (!task || task.status !== "assigned" || task.weaverId !== shop.weaverId) return;
  task.status = "submitted";
  save();
}

export function advance(taskId: string) {
  const task = shop.tasks.find((item) => item.id === taskId);
  if (!task || task.status !== "submitted") return;
  task.status = "accepted";
  save();
}

export function ledger(weaverId = shop.weaverId) {
  const accrued = shop.tasks
    .filter((task) => task.weaverId === weaverId && task.status === "accepted")
    .reduce((sum, task) => sum + (styleOf(task.styleId)?.pieceRate ?? 0) * task.qty, 0);
  const paid = shop.payouts
    .filter((item) => item.weaverId === weaverId)
    .reduce((sum, item) => sum + item.amount, 0);
  return {
    accrued,
    paid,
    releasable: Math.max(0, accrued - paid),
  };
}

export function collect() {
  const row = ledger();
  if (row.releasable <= 0) return;
  shop.payouts.unshift({
    id: `pay-${Date.now()}`,
    weaverId: shop.weaverId,
    amount: row.releasable,
  });
  save();
}

export function resetShop() {
  const next = seed();
  shop.weaverId = next.weaverId;
  shop.tasks.splice(0, shop.tasks.length, ...next.tasks);
  shop.payouts.splice(0, shop.payouts.length);
  save();
}
