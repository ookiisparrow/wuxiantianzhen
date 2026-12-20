import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const title = "合包拆单、毒SKU隔离与现货库存状态图";

export const colors = {
  "导入前": "blue",
  "隔离与放行": "orange",
  "退单拆单": "purple",
  "补约发货": "teal",
  "现货下单与支付": "yellow",
  "完成": "tan",
  "风险拦截": "pink",
};

const INVARIANT_LABELS = {
  TypeOK: {
    label: "字段取值都在允许范围内",
    summary: "所有订单、包裹、运单和库存字段不会出现非法值",
  },
  SkuQuantityConservation: {
    label: "拆单前后件数守恒",
    summary: "保留子单与拆出退单件数之和恒为 2，不会多算或漏算",
  },
  NoPoisonedSiblingDispatched: {
    label: "含坏货号父单不放行任一子单",
    summary: "只要有一个子单缺少货号映射，整张父单都隔离，不发任何子单",
  },
  NoStaleWaybillShippedAfterSplit: {
    label: "拆单后不再按旧运单标已发",
    summary: "部分退单拆出子单后，留存子单不能被旧运单 T1 误标为已发货",
  },
  StockReservationConservation: {
    label: "现货库存守恒且关单不漏退",
    summary: "可售、预占和已售之和恒等于总库存，订单关闭时预占必须归零",
  },
};

const ENUM_STATE_LABELS = {
  c1PkgState: {
    pending: "子单1待导入",
    quarantined: "子单1已隔离",
    dispatchable: "子单1可发件",
  },
  c2PkgState: {
    pending: "子单2待导入",
    quarantined: "子单2已隔离",
    dispatchable: "子单2可发件",
  },
  survivingStatus: {
    ready_to_ship: "留存单待发件",
    manual_hold: "留存单人工暂停",
    shipped: "留存单已发货",
  },
  splitStatus: {
    none: "尚未拆单",
    cancelled_made: "子单2已拆出作废",
  },
  shipStatus: {
    pickup_scheduled: "已约上门取件",
    cancelled: "运单已取消",
    in_transit: "快递已揽收在途",
  },
  shipTrack: {
    T1: "旧运单T1",
    T2: "新运单T2",
    NONE: "无运单",
  },
  csvRowTrack: {
    T1: "暂存运单T1",
    NONE: "无暂存表格",
  },
  orderState: {
    none: "尚未下单",
    unpaid: "已预占待支付",
    paid: "已支付扣库存",
    closed: "已关单归还库存",
  },
};

const ACTION_META = {
  ImportCleanParent: {
    label: "导入正常父单",
    from: "imp_pending",
    to: "imp_clean",
    kind: "normal",
  },
  ImportPoisonedParent: {
    label: "导入含坏货号父单并整单隔离",
    from: "imp_pending",
    to: "imp_quarantined",
    kind: "guard",
  },
  CaptureLateCsvT1: {
    label: "暂存旧运单T1的揽收表格",
    from: "split_scheduled",
    to: "split_t1_buffered",
    kind: "normal",
  },
  PartialRefundSplitC2: {
    label: "部分退单拆出子单2并作废旧运单T1",
    from: "split_scheduled",
    to: "split_held_cancelled",
    kind: "guard",
  },
  ImportLateCsvT1: {
    label: "丢弃已作废旧运单T1的迟到表格",
    from: "split_t1_buffered",
    to: "split_held_cancelled",
    kind: "failure",
  },
  ManualReleaseAndRebookT2: {
    label: "人工核验放行并改约新运单T2",
    from: "split_held_cancelled",
    to: "split_rebooked_t2",
    kind: "normal",
  },
  CourierShipsFreshT2: {
    label: "快递员揽收新运单T2并标已发",
    from: "split_rebooked_t2",
    to: "split_shipped_t2",
    kind: "normal",
  },
  CreateReadyStockOrder: {
    label: "买家下单预占现货库存",
    from: "stk_none",
    to: "stk_unpaid",
    kind: "normal",
  },
  PaymentGatewayOk: {
    label: "支付成功将预占转为已售",
    from: "stk_unpaid",
    to: "stk_paid",
    kind: "normal",
  },
  PaymentGatewayFailed: {
    label: "支付失败还回预占并关单",
    from: "stk_unpaid",
    to: "stk_closed",
    kind: "failure",
  },
  PaymentGatewayCircuitOpen: {
    label: "支付通道熔断还回预占并关单",
    from: "stk_unpaid",
    to: "stk_closed",
    kind: "failure",
  },
  Done: {
    label: "全部停在安全终态",
    from: "stk_paid",
    to: "stk_paid",
    kind: "terminal",
  },
};

const FORBIDDEN_BUZZWORDS = [
  "赋能", "抓手", "闭环", "颗粒度", "对齐", "心智", "打法", "生态位",
  "降维", "沉淀", "底层逻辑", "组合拳", "赛道", "拉通", "矩阵", "天花板",
  "护城河", "痛点", "痒点", "爽点", "复盘", "发力", "串联", "联动",
  "透传", "倒逼", "提效", "降本", "生态", "链路", "口径", "画像",
  "协同", "范式", "维度", "机制化", "中台", "基建", "心流", "收口",
];

function isPoisonBug(v) {
  return Boolean(v.c2Poisoned && (v.c1PkgState === "dispatchable" || v.c2PkgState === "dispatchable"));
}

function isStaleShipBug(v) {
  return Boolean(v.partialRefundSplit && v.survivingStatus === "shipped" && v.shipTrack === "T1");
}

function isStockBug(v) {
  return v.available < 0 || v.reserved < 0 || (v.orderState === "closed" && v.reserved > 0);
}

function isQtyBug(v) {
  return v.survivingQty + v.splitQty !== 2;
}

function importRegionLabel(v) {
  if (!v.parentImported) return "等待导入父单";
  if (isPoisonBug(v)) return "异常：坏货号父单放行了子单";
  if (v.c2Poisoned && v.c1PkgState === "quarantined" && v.c2PkgState === "quarantined") return "含坏货号整单已隔离";
  if (!v.c2Poisoned && v.c1PkgState === "dispatchable" && v.c2PkgState === "dispatchable") return "正常父单整单可发件";
  const c1 = ENUM_STATE_LABELS.c1PkgState[v.c1PkgState] ?? v.c1PkgState;
  const c2 = ENUM_STATE_LABELS.c2PkgState[v.c2PkgState] ?? v.c2PkgState;
  return `${c1}、${c2}`;
}

function splitRegionLabel(v) {
  if (isQtyBug(v)) return "异常：拆单件数不守恒";
  if (isStaleShipBug(v)) return "异常：拆单后按旧运单T1标已发";
  if (v.partialRefundSplit && v.survivingStatus === "manual_hold" && v.shipStatus === "pickup_scheduled") {
    return "已拆单但旧运单T1未撤";
  }
  if (v.partialRefundSplit && v.survivingStatus === "manual_hold" && v.shipStatus === "cancelled") {
    return v.csvRowTrack === "T1" ? "已拆单冻结并暂存旧表格T1" : "已拆单冻结等人工处理";
  }
  if (v.partialRefundSplit && v.survivingStatus === "ready_to_ship" && v.shipStatus === "pickup_scheduled" && v.shipTrack === "T2") {
    return "已改约新运单T2待揽收";
  }
  if (v.partialRefundSplit && v.survivingStatus === "shipped" && v.shipTrack === "T2") {
    return "已用新运单T2发货";
  }
  if (!v.partialRefundSplit && v.survivingStatus === "ready_to_ship" && v.shipStatus === "pickup_scheduled") {
    return v.csvRowTrack === "T1" ? "合包待揽收并暂存旧表格T1" : "合包待揽收";
  }
  if (!v.partialRefundSplit && v.survivingStatus === "shipped") {
    return "合包已发货";
  }
  const st = ENUM_STATE_LABELS.survivingStatus[v.survivingStatus] ?? v.survivingStatus;
  const sh = ENUM_STATE_LABELS.shipStatus[v.shipStatus] ?? v.shipStatus;
  return `${st}、${sh}`;
}

function stockRegionLabel(v) {
  if (v.available < 0 || v.reserved < 0) return "异常：库存出现负数";
  if (v.orderState === "closed" && v.reserved > 0) return "异常：关单漏退预占库存";
  return ENUM_STATE_LABELS.orderState[v.orderState] ?? v.orderState;
}

export function state(v) {
  return {
    "父单导入": importRegionLabel(v),
    "合包拆单": splitRegionLabel(v),
    "现货库存": stockRegionLabel(v),
  };
}

export function group(v) {
  if (isPoisonBug(v) || isStaleShipBug(v) || isStockBug(v) || isQtyBug(v)) return "风险拦截";
  if (
    v.parentImported
    && (v.survivingStatus === "shipped" || v.survivingStatus === "manual_hold")
    && v.csvRowTrack === "NONE"
    && (v.orderState === "paid" || v.orderState === "closed")
  ) {
    return "完成";
  }
  if (v.partialRefundSplit && v.survivingStatus === "manual_hold") return "退单拆单";
  if (v.partialRefundSplit && v.survivingStatus === "ready_to_ship") return "补约发货";
  if (v.orderState === "unpaid") return "现货下单与支付";
  if (v.c2Poisoned || v.c1PkgState === "dispatchable") return "隔离与放行";
  return "导入前";
}

export function step(action, from, to) {
  if (action === "ImportPoisonedParent") {
    return to && to.c1PkgState === "dispatchable"
      ? "导入含坏货号父单但误放行好子单"
      : ACTION_META.ImportPoisonedParent.label;
  }
  if (action === "PartialRefundSplitC2") {
    return to && to.shipStatus === "pickup_scheduled"
      ? "部分退单拆出子单2但漏撤旧运单T1"
      : ACTION_META.PartialRefundSplitC2.label;
  }
  if (action === "ImportLateCsvT1") {
    if (to && to.survivingStatus === "shipped" && to.shipTrack === "T1" && to.partialRefundSplit) {
      return "旧运单T1迟到表格误把留存单标为已发";
    }
    if (to && from && to.survivingStatus === "shipped" && from.survivingStatus === "ready_to_ship") {
      return "旧运单T1揽收表格正常标为已发";
    }
    return ACTION_META.ImportLateCsvT1.label;
  }
  if (action === "PaymentGatewayCircuitOpen") {
    return to && to.reserved > 0
      ? "支付通道熔断关单但漏退预占库存"
      : ACTION_META.PaymentGatewayCircuitOpen.label;
  }
  const meta = ACTION_META[action];
  if (!meta) {
    throw new Error(`未映射的 TLA+ 动作: ${String(action)}`);
  }
  return meta.label;
}

function stripTlaComments(src) {
  return src.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\\\*[^\n]*/g, "");
}

function parseCfgInvariants(cfgSrc) {
  const cleaned = stripTlaComments(cfgSrc);
  const out = [];
  for (const line of cleaned.split(/\r?\n/)) {
    const m = line.match(/^\s*INVARIANT\s+(.+)$/);
    if (!m) continue;
    for (const tok of m[1].trim().split(/\s+/)) {
      if (tok) out.push(tok);
    }
  }
  return [...new Set(out)];
}

function parseNextActions(tlaSrc) {
  const cleaned = stripTlaComments(tlaSrc);
  const match = cleaned.match(/^Next\s*==([\s\S]*?)(?=^\w+\s*==|^={4,}|$(?![\r\n]))/m);
  if (!match) return [];
  const block = match[1];
  const actions = [];
  for (const raw of block.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("\\/")) continue;
    const body = line.slice(2).trim();
    const existsMatch = body.match(/\\E\s+[^:]+:\s*([A-Za-z_][A-Za-z0-9_]*)/);
    if (existsMatch) {
      actions.push(existsMatch[1]);
      continue;
    }
    const plainMatch = body.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
    if (plainMatch) actions.push(plainMatch[1]);
  }
  return [...new Set(actions)];
}

function parseTypeOkEnums(tlaSrc) {
  const cleaned = stripTlaComments(tlaSrc);
  const match = cleaned.match(/^TypeOK\s*==([\s\S]*?)(?=^\w+\s*==|^={4,})/m);
  if (!match) return {};
  const block = match[1];
  const result = {};
  const re = /([A-Za-z_][A-Za-z0-9_]*)\s*\\in\s*(?:\[\s*[A-Za-z_][A-Za-z0-9_]*\s*->\s*)?\{([^}]+)\}/g;
  for (const m of block.matchAll(re)) {
    const vals = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    if (vals.length > 0) result[m[1]] = [...new Set(vals)];
  }
  return result;
}

function sanitizeEdgeText(text) {
  return String(text)
    .replaceAll(":", "：")
    .replaceAll(";", "，")
    .replaceAll("#", "")
    .replaceAll("<", "小于")
    .replaceAll(">", "大于")
    .replaceAll('"', "'")
    .replaceAll("{", "（")
    .replaceAll("}", "）");
}

function quoteNode(text) {
  return JSON.stringify(sanitizeEdgeText(text));
}

function buildMermaidDiagram(invariants) {
  const lines = [
    "---",
    `title: ${JSON.stringify(title)}`,
    "---",
    "stateDiagram-v2",
    "  direction LR",
    '  state "安全规则（全部需满足）" as legend_rules {',
  ];
  invariants.forEach((inv, idx) => {
    const info = INVARIANT_LABELS[inv];
    lines.push(`    state ${quoteNode(`${idx + 1}. ${info.label}（${info.summary}）`)} as inv_${idx}`);
  });
  lines.push("  }");
  lines.push('  state "三个独立子流程（同时存在）" as all_regions {');

  lines.push('    state "父单导入与坏货号隔离" as r_import {');
  lines.push('      state "等待导入父单" as imp_pending');
  lines.push('      state "正常父单整单可发件" as imp_clean');
  lines.push('      state "含坏货号整单已隔离" as imp_quarantined');
  lines.push('      state "异常：坏货号父单放行了子单" as imp_bug_poison');
  lines.push("      [*] --> imp_pending");
  lines.push("      imp_pending --> imp_clean: 导入正常父单");
  lines.push("      imp_pending --> imp_quarantined: 导入含坏货号父单并整单隔离");
  lines.push("      imp_pending --> imp_bug_poison: [关闭隔离守卫] 导入含坏货号父单但误放行好子单");
  lines.push("    }");

  lines.push("    --");
  lines.push('    state "合包部分退单拆单与迟到表格" as r_split {');
  lines.push('      state "合包待揽收" as split_scheduled');
  lines.push('      state "合包待揽收并暂存旧表格T1" as split_t1_buffered');
  lines.push('      state "合包已发货" as split_shipped_t1');
  lines.push('      state "已拆单冻结等人工处理" as split_held_cancelled');
  lines.push('      state "已拆单但旧运单T1未撤" as split_bug_unvoided');
  lines.push('      state "异常：拆单后按旧运单T1标已发" as split_bug_stale_ship');
  lines.push('      state "已改约新运单T2待揽收" as split_rebooked_t2');
  lines.push('      state "已用新运单T2发货" as split_shipped_t2');
  lines.push("      [*] --> split_scheduled");
  lines.push("      split_scheduled --> split_t1_buffered: 暂存旧运单T1的揽收表格");
  lines.push("      split_t1_buffered --> split_shipped_t1: 旧运单T1揽收表格正常标为已发");
  lines.push("      split_scheduled --> split_held_cancelled: 部分退单拆出子单2并作废旧运单T1");
  lines.push("      split_t1_buffered --> split_held_cancelled: 部分退单拆出子单2并作废旧运单T1");
  lines.push("      split_t1_buffered --> split_held_cancelled: [迟到拦截] 丢弃已作废旧运单T1的迟到表格");
  lines.push("      split_scheduled --> split_bug_unvoided: [关闭拆单作废守卫] 部分退单拆出子单2但漏撤旧运单T1");
  lines.push("      split_t1_buffered --> split_bug_unvoided: [关闭拆单作废守卫] 部分退单拆出子单2但漏撤旧运单T1");
  lines.push("      split_bug_unvoided --> split_bug_stale_ship: [异常] 旧运单T1迟到表格误把留存单标为已发");
  lines.push("      split_held_cancelled --> split_rebooked_t2: 人工核验放行并改约新运单T2");
  lines.push("      split_rebooked_t2 --> split_shipped_t2: 快递员揽收新运单T2并标已发");
  lines.push("    }");

  lines.push("    --");
  lines.push('    state "现货库存预占与支付结果" as r_stock {');
  lines.push('      state "尚未下单" as stk_none');
  lines.push('      state "已预占待支付" as stk_unpaid');
  lines.push('      state "已支付扣库存" as stk_paid');
  lines.push('      state "已关单归还库存" as stk_closed');
  lines.push('      state "异常：关单漏退预占库存" as stk_bug_leak');
  lines.push("      [*] --> stk_none");
  lines.push("      stk_none --> stk_unpaid: 买家下单预占现货库存");
  lines.push("      stk_unpaid --> stk_paid: 支付成功将预占转为已售");
  lines.push("      stk_unpaid --> stk_closed: [失败] 支付失败还回预占并关单");
  lines.push("      stk_unpaid --> stk_closed: [熔断] 支付通道熔断还回预占并关单");
  lines.push("      stk_unpaid --> stk_bug_leak: [关闭熔断回滚守卫] 支付通道熔断关单但漏退预占库存");
  lines.push("      stk_paid --> stk_none: 买家继续下新订单");
  lines.push("      stk_closed --> stk_none: 买家继续下新订单");
  lines.push("      stk_paid --> stk_paid: 全部停在安全终态");
  lines.push("      stk_closed --> stk_closed: 全部停在安全终态");
  lines.push("    }");

  lines.push("  }");
  lines.push("  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834");
  lines.push("  classDef mayBreak fill:#fff3e6,stroke:#e8730c,stroke-width:2.5px,color:#b85a06");
  lines.push("  classDef safe fill:#eef8f2,stroke:#2e8555,stroke-width:1.5px,color:#1b5e3a");
  lines.push("  class imp_bug_poison,split_bug_stale_ship,stk_bug_leak breaks");
  lines.push("  class split_bug_unvoided mayBreak");
  lines.push("  class imp_clean,imp_quarantined,split_shipped_t2,stk_paid,stk_closed safe");
  return `${lines.join("\n")}\n`;
}

function collectTextsForBuzzwordCheck(invariants, actions, enums, mermaidText) {
  const items = [
    ["title", title],
    ...Object.keys(colors).map((k) => [`colors.${k}`, k]),
    ...invariants.flatMap((inv) => {
      const info = INVARIANT_LABELS[inv];
      return info ? [[`invariant.${inv}.label`, info.label], [`invariant.${inv}.summary`, info.summary]] : [];
    }),
    ...Object.entries(enums).flatMap(([field, vals]) =>
      vals.map((val) => [`enum.${field}.${val}`, ENUM_STATE_LABELS[field]?.[val] ?? ""]),
    ),
    ...actions.map((a) => [`action.${a}`, ACTION_META[a]?.label ?? ""]),
    ["mermaid", mermaidText],
  ];
  return items;
}

function validateModel(specPath, cfgPath) {
  const errors = [];
  const warnings = [];
  const tlaSrc = fs.readFileSync(specPath, "utf8");
  const cfgSrc = fs.readFileSync(cfgPath, "utf8");

  const invariants = parseCfgInvariants(cfgSrc);
  const actions = parseNextActions(tlaSrc);
  const enums = parseTypeOkEnums(tlaSrc);

  if (invariants.length === 0) errors.push("未在 .cfg 中解析到任何 INVARIANT");
  if (actions.length === 0) errors.push("未在 .tla 的 Next 中解析到任何动作");
  if (Object.keys(enums).length === 0) errors.push("未在 .tla 的 TypeOK 中解析到任何枚举状态");

  const missingInvariants = invariants.filter((inv) => !INVARIANT_LABELS[inv]);
  if (missingInvariants.length > 0) {
    errors.push(`缺少不变量中文映射: ${missingInvariants.join(", ")}`);
  }

  const missingActions = actions.filter((act) => !ACTION_META[act]);
  if (missingActions.length > 0) {
    errors.push(`缺少动作中文映射: ${missingActions.join(", ")}`);
  }

  const extraActions = Object.keys(ACTION_META).filter((act) => !actions.includes(act));
  if (extraActions.length > 0) {
    errors.push(`视图包含 .tla 中已不存在的多余动作: ${extraActions.join(", ")}`);
  }

  const missingEnums = [];
  for (const [field, vals] of Object.entries(enums)) {
    const map = ENUM_STATE_LABELS[field];
    for (const val of vals) {
      if (!map || !map[val]) missingEnums.push(`${field}.${val}`);
    }
  }
  if (missingEnums.length > 0) {
    errors.push(`缺少枚举状态中文映射: ${missingEnums.join(", ")}`);
  }

  const probeFrom = {
    parentImported: false,
    c2Poisoned: false,
    c1PkgState: "pending",
    c2PkgState: "pending",
    survivingStatus: "ready_to_ship",
    survivingQty: 2,
    splitStatus: "none",
    splitQty: 0,
    shipStatus: "pickup_scheduled",
    shipTrack: "T1",
    voidedTracks: [],
    partialRefundSplit: false,
    csvCaptured: false,
    csvRowTrack: "NONE",
    available: 2,
    reserved: 0,
    sold: 0,
    orderState: "none",
  };
  for (const act of actions) {
    if (!ACTION_META[act]) continue;
    const lbl = step(act, probeFrom, probeFrom);
    if (typeof lbl !== "string" || lbl.trim() === "" || /\bundefined\b|\bNaN\b|\[object Object\]/.test(lbl)) {
      errors.push(`动作 ${act} 的 step() 返回了非法或空标签: ${String(lbl)}`);
    }
  }

  const mermaid = missingInvariants.length === 0 ? buildMermaidDiagram(invariants) : "";
  if (mermaid) {
    if (/<\/?[A-Za-z][^>]*>/.test(mermaid)) errors.push("Mermaid 输出包含 HTML 标签");
    if (/\[\[/.test(mermaid)) errors.push("Mermaid 输出包含未转义的双中括号");
    for (const act of actions) {
      const lbl = ACTION_META[act]?.label;
      if (lbl && !mermaid.includes(sanitizeEdgeText(lbl))) {
        errors.push(`Mermaid 图遗漏动作边: ${act} (${lbl})`);
      }
    }
    for (const inv of invariants) {
      const lbl = INVARIANT_LABELS[inv]?.label;
      if (lbl && !mermaid.includes(sanitizeEdgeText(lbl))) {
        errors.push(`Mermaid 图遗漏不变量说明: ${inv} (${lbl})`);
      }
    }
    const opens = (mermaid.match(/\{/g) ?? []).length;
    const closes = (mermaid.match(/\}/g) ?? []).length;
    if (opens !== closes) errors.push(`Mermaid 大括号未闭合: {=${opens}, }=${closes}`);
  }

  for (const [loc, text] of collectTextsForBuzzwordCheck(invariants, actions, enums, mermaid)) {
    for (const word of FORBIDDEN_BUZZWORDS) {
      if (text.includes(word)) {
        errors.push(`禁止使用黑话词 "${word}"（位置: ${loc}）`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    model: "OrderSplitStock",
    title,
    colors,
    invariants,
    actions,
    enumStates: enums,
    invariantLabels: INVARIANT_LABELS,
    enumStateLabels: ENUM_STATE_LABELS,
    actionLabels: Object.fromEntries(Object.entries(ACTION_META).map(([k, v]) => [k, v.label])),
    failureActions: Object.entries(ACTION_META)
      .filter(([, v]) => v.kind === "failure" || v.kind === "guard")
      .map(([k]) => k),
    mermaid,
    warnings,
    errors,
  };
}

function parseCliArgs(argv) {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const opts = {
    mode: "check",
    spec: path.join(dir, "OrderSplitStock.tla"),
    cfg: path.join(dir, "OrderSplitStock.cfg"),
    out: path.join(dir, "statechart.mmd"),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") opts.mode = "check";
    else if (arg === "--write") opts.mode = "write";
    else if (arg === "--render") opts.mode = "render";
    else if (arg === "--dump-json") opts.mode = "dump-json";
    else if (arg === "--spec" && argv[i + 1]) opts.spec = path.resolve(argv[++i]);
    else if (arg === "--cfg" && argv[i + 1]) opts.cfg = path.resolve(argv[++i]);
    else if (arg === "--out" && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return opts;
}

function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  const report = validateModel(opts.spec, opts.cfg);

  if (opts.mode === "dump-json") {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.ok ? 0 : 1);
  }

  if (!report.ok) {
    console.error(`[OrderSplitStock/view] 校验失败:\n- ${report.errors.join("\n- ")}`);
    process.exit(1);
  }

  if (opts.mode === "render") {
    process.stdout.write(report.mermaid);
    return;
  }

  if (opts.mode === "write") {
    fs.writeFileSync(opts.out, report.mermaid, "utf8");
    console.log(`[OrderSplitStock/view] 已写入 ${opts.out}`);
    return;
  }

  if (!fs.existsSync(opts.out)) {
    console.error(`[OrderSplitStock/view] 缺少状态图文件: ${opts.out}`);
    process.exit(1);
  }
  const actual = fs.readFileSync(opts.out, "utf8");
  if (actual !== report.mermaid) {
    console.error(`[OrderSplitStock/view] ${opts.out} 与 view.mjs 生成结果不一致，请运行 --write 重新生成`);
    process.exit(1);
  }
  console.log(
    `[OrderSplitStock/view] OK (${report.invariants.length} invariants, ${report.actions.length} actions, ${Object.values(report.enumStates).flat().length} enum values)`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
