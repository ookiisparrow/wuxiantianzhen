import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const title = "微信支付与快递100乱序回调状态图";

export const colors = {
  "待支付": "blue",
  "人工挂起": "orange",
  "履约发件": "yellow",
  "异常对账": "purple",
  "已退款": "teal",
  "完成": "tan",
  "风险拦截": "pink",
};

const INVARIANT_LABELS = {
  TypeOK: {
    label: "字段取值都在允许范围内",
    summary: "订单、支付、库存锁、退款、包裹、运单与回调缓冲不会出现非法取值",
  },
  PayLedgerIdempotent: {
    label: "同一订单收款凭证最多入账一次",
    summary: "重复支付回调不会重复记收款账，已付或已退状态与单次入账严格对应",
  },
  LatePayNeverDispatchesSilently: {
    label: "关单或现货锁过期后的晚到支付绝不静默派单",
    summary: "触发晚到支付时必须转入人工挂起并同步写入告警与挂起原因",
  },
  StaleCourierGenerationIgnored: {
    label: "过期重试批次或任务号不匹配的回调绝不改动新运单",
    summary: "预检查与事务内复检共同拦截旧 _rN 或错配 taskId 回调，防止覆盖新任务",
  },
  ShipmentMonotonicAfterTerminal: {
    label: "已签收与丢件终态绝不回退且取消运单对账必留异常",
    summary: "签收和丢件状态单调保持，已取消运单仅在实测揽收或签收时恢复并标异常与告警",
  },
};

const ENUM_STATE_LABELS = {
  orderSaleType: {
    ready_stock: "现货直发",
    made_to_order: "按单排产",
  },
  orderStatus: {
    unpaid: "待支付",
    closed: "已关单",
    paid: "已支付",
    fulfilled: "已履约",
    refunded: "已退款",
  },
  payStatus: {
    init: "待付款",
    closed: "已关闭",
    paid: "已收款",
  },
  stockLock: {
    none: "无现货锁",
    held: "已锁现货",
    expired_reclaimed: "锁已过期被回收",
  },
  refundStatus: {
    none: "无退款单",
    refunding: "退款处理中",
    failed: "退款失败待重试",
    succeeded: "退款已完成",
  },
  pkgStatus: {
    absent: "尚未建包",
    waiting_dispatch: "待派单",
    ready_to_ship: "待揽收",
    shipped: "运输中",
    signed: "已签收",
    manual_hold: "人工挂起",
    cancelled_full: "整单已取消",
  },
  latePayHoldReason: {
    none: "无晚到挂起原因",
    late_pay_after_close: "超时关单后晚到支付",
    ready_stock_expired_after_pay: "现货锁过期后晚到支付",
  },
  shipStatus: {
    absent: "尚未建运单",
    ready_to_ship: "待预约取件",
    pickup_scheduled: "已预约上门取件",
    in_transit: "运输中",
    signed: "已签收",
    lost_or_damaged: "丢件或损毁",
    cancelled: "已取消",
  },
  activeTask: {
    none: "无活动取件任务",
    t0: "取件任务t0",
    t1: "取件任务t1",
    t_foreign: "外来错配任务",
  },
};

const ACTION_META = {
  SweepCloseUnpaidOrder: { label: "超时关单并释放未付库存锁", kind: "normal" },
  OtherBuyerReclaimStock: { label: "其他买家回收过期现货锁", kind: "guard" },
  WxPaySuccessWebhook: { label: "处理微信支付成功回调并建包", kind: "guard" },
  RequestPreDispatchRefund: { label: "派单前或未接单挂起时发起秒退", kind: "normal" },
  CompletePreDispatchRefund: { label: "完成退款记账并更新订单为已退款", kind: "normal" },
  RefundGatewayFail: { label: "退款网关返回明确失败", kind: "failure" },
  ReconcileRetryFailedRefund: { label: "巡检重试失败的退款单", kind: "normal" },
  AdvanceToReadyToShip: { label: "完成派单钩织质检进入待发件", kind: "normal" },
  SchedulePickup: { label: "向快递100预约上门取件任务", kind: "normal" },
  PrecheckCourierCallback: { label: "快递回调通过事务前预检暂存", kind: "guard" },
  DeliverCourierCallback: { label: "快递回调原子到达并按规则处理", kind: "guard" },
  CommitPrecheckedCb: { label: "暂存回调进事务复检并决定是否写入", kind: "guard" },
  Done: { label: "全部停在安全终态", kind: "terminal" },
};

const FORBIDDEN_BUZZWORDS = [
  "赋能", "抓手", "闭环", "颗粒度", "对齐", "心智", "打法", "生态位",
  "降维", "沉淀", "底层逻辑", "组合拳", "赛道", "拉通", "矩阵", "天花板",
  "护城河", "痛点", "痒点", "爽点", "复盘", "发力", "串联", "联动",
  "透传", "倒逼", "提效", "降本", "生态", "链路", "口径", "画像",
  "协同", "范式", "维度", "机制化", "中台", "基建", "心流", "收口",
];

function stripTlaComments(src) {
  return src.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\\\*[^\n]*/g, "");
}

function parseCfgInvariants(cfgSrc) {
  const clean = stripTlaComments(cfgSrc);
  const out = [];
  for (const line of clean.split(/\r?\n/)) {
    const m = line.trim().match(/^INVARIANT\s+(\w+)/);
    if (m) out.push(m[1]);
  }
  return [...new Set(out)];
}

function parseNextActions(tlaSrc) {
  const clean = stripTlaComments(tlaSrc);
  const m = clean.match(/\bNext\s*==([\s\S]*?)(?:\n\s*\bSpec\s*==|\n\s*====)/);
  if (!m) return [];
  const names = new Set();
  for (const tok of m[1].matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)) {
    const name = tok[1];
    if (name === "E" || name === "CbTasks" || name === "CbGens" || name === "CbStates") continue;
    names.add(name);
  }
  return [...names];
}

function parseTypeOkEnums(tlaSrc) {
  const clean = stripTlaComments(tlaSrc);
  const m = clean.match(/\bTypeOK\s*==([\s\S]*?)(?:\n\s*\n\s*[A-Z]|\n\s*\*)/);
  const block = m ? m[1] : clean.slice(clean.indexOf("TypeOK =="));
  const enums = {};
  for (const line of block.split(/\r?\n/)) {
    const em = line.match(/\/\\\s*(\w+)\s*\\in\s*\{([^}]+)\}/);
    if (!em) continue;
    const vals = [...em[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    if (vals.length > 0) enums[em[1]] = vals;
  }
  return enums;
}

function sanitizeEdgeText(text) {
  return String(text).replace(/[<>]/g, "").replace(/"/g, "'");
}

function quoteNode(text) {
  return `"${sanitizeEdgeText(text)}"`;
}

export function step(action) {
  const meta = ACTION_META[action];
  return meta ? meta.label : "";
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
  lines.push('  state "两个并发子状态机（同时存在）" as all_regions {');

  lines.push('    state "微信支付回调、关单回收与派单前退款" as r_pay {');
  lines.push('      state "待支付" as p_unpaid');
  lines.push('      state "待支付但现货锁已被回收" as p_stock_exp');
  lines.push('      state "超时已关单" as p_closed');
  lines.push('      state "已支付待派单" as p_waiting');
  lines.push('      state "晚到支付人工挂起且已告警" as p_hold');
  lines.push('      state "退款处理中" as p_refunding');
  lines.push('      state "退款失败待巡检重试" as p_ref_fail');
  lines.push('      state "已退款" as p_refunded');
  lines.push('      state "异常：同一订单重复记收款账" as p_bug_dup');
  lines.push('      state "异常：晚到支付静默进入待派单" as p_bug_silent');
  lines.push("      [*] --> p_unpaid");
  lines.push("      p_unpaid --> p_closed: 超时关单并释放未付库存锁");
  lines.push("      p_unpaid --> p_stock_exp: 其他买家回收过期现货锁");
  lines.push("      p_unpaid --> p_waiting: 处理微信支付成功回调并建包");
  lines.push("      p_closed --> p_hold: 处理微信支付成功回调并建包");
  lines.push("      p_stock_exp --> p_hold: 处理微信支付成功回调并建包");
  lines.push("      p_waiting --> p_refunding: 派单前或未接单挂起时发起秒退");
  lines.push("      p_hold --> p_refunding: 派单前或未接单挂起时发起秒退");
  lines.push("      p_refunding --> p_refunded: 完成退款记账并更新订单为已退款");
  lines.push("      p_refunding --> p_ref_fail: 退款网关返回明确失败");
  lines.push("      p_ref_fail --> p_refunding: 巡检重试失败的退款单");
  lines.push("      p_waiting --> p_bug_dup: [关闭幂等键] 重复支付回调再次记账");
  lines.push("      p_closed --> p_bug_silent: [关闭挂起守卫] 晚到支付未转人工挂起");
  lines.push("      p_refunded --> p_refunded: 全部停在安全终态");
  lines.push("    }");

  lines.push("    --");
  lines.push('    state "快递100乱序回调、重试批次与终态单调" as r_ship {');
  lines.push('      state "待预约取件" as s_ready');
  lines.push('      state "已预约取件" as s_sched');
  lines.push('      state "回调暂存待事务复检" as s_buf');
  lines.push('      state "运输中" as s_transit');
  lines.push('      state "已签收" as s_signed');
  lines.push('      state "丢件或损毁" as s_lost');
  lines.push('      state "已取消" as s_cancelled');
  lines.push('      state "已取消运单实测揽收或签收对账" as s_reconciled');
  lines.push('      state "异常：过期或错配回调改动新运单" as s_bug_stale');
  lines.push('      state "异常：已签收状态回退到运输中" as s_bug_regress');
  lines.push("      [*] --> s_ready");
  lines.push("      p_waiting --> s_ready: 完成派单钩织质检进入待发件");
  lines.push("      s_ready --> s_sched: 向快递100预约上门取件任务");
  lines.push("      s_sched --> s_buf: 快递回调通过事务前预检暂存");
  lines.push("      s_buf --> s_sched: 暂存回调进事务复检并决定是否写入");
  lines.push("      s_sched --> s_ready: 快递回调原子到达并按规则处理");
  lines.push("      s_sched --> s_transit: 快递回调原子到达并按规则处理");
  lines.push("      s_sched --> s_cancelled: 快递回调原子到达并按规则处理");
  lines.push("      s_transit --> s_signed: 快递回调原子到达并按规则处理");
  lines.push("      s_transit --> s_lost: 快递回调原子到达并按规则处理");
  lines.push("      s_cancelled --> s_reconciled: 快递回调原子到达并按规则处理");
  lines.push("      s_sched --> s_bug_stale: [关闭任务号或批次校验或事务复检] 过期回调覆盖新任务");
  lines.push("      s_signed --> s_bug_regress: [关闭终态单调校验] 迟到运输中回调回退签收");
  lines.push("      s_signed --> s_signed: 全部停在安全终态");
  lines.push("      s_lost --> s_lost: 全部停在安全终态");
  lines.push("    }");

  lines.push("  }");
  lines.push("  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834");
  lines.push("  classDef safe fill:#eef8f2,stroke:#2e8555,stroke-width:1.5px,color:#1b5e3a");
  lines.push("  class p_bug_dup,p_bug_silent,s_bug_stale,s_bug_regress breaks");
  lines.push("  class p_refunded,s_signed,s_lost safe");
  return `${lines.join("\n")}\n`;
}

function collectTextsForBuzzwordCheck(invariants, actions, enums, mermaidText) {
  return [
    ["title", title],
    ...Object.keys(colors).map((k) => [`colors.${k}`, k]),
    ...invariants.flatMap((inv) => {
      const info = INVARIANT_LABELS[inv];
      return info ? [[`invariant.${inv}.label`, info.label], [`invariant.${inv}.summary`, info.summary]] : [];
    }),
    ...Object.entries(enums).flatMap(([field, vals]) => vals.map((val) => [`enum.${field}.${val}`, ENUM_STATE_LABELS[field]?.[val] ?? ""])),
    ...actions.map((a) => [`action.${a}`, ACTION_META[a]?.label ?? ""]),
    ["mermaid", mermaidText],
  ];
}

function validateModel(specPath, cfgPath) {
  const errors = [];
  const tlaSrc = fs.readFileSync(specPath, "utf8");
  const cfgSrc = fs.readFileSync(cfgPath, "utf8");
  const invariants = parseCfgInvariants(cfgSrc);
  const actions = parseNextActions(tlaSrc);
  const enums = parseTypeOkEnums(tlaSrc);
  if (invariants.length === 0) errors.push("未在 .cfg 中解析到任何 INVARIANT");
  if (actions.length === 0) errors.push("未在 .tla 的 Next 中解析到任何动作");
  if (Object.keys(enums).length === 0) errors.push("未在 .tla 的 TypeOK 中解析到任何枚举状态");
  const missingInvariants = invariants.filter((inv) => !INVARIANT_LABELS[inv]);
  if (missingInvariants.length > 0) errors.push(`缺少不变量中文映射: ${missingInvariants.join(", ")}`);
  const missingActions = actions.filter((act) => !ACTION_META[act]);
  if (missingActions.length > 0) errors.push(`缺少动作中文映射: ${missingActions.join(", ")}`);
  const extraActions = Object.keys(ACTION_META).filter((act) => !actions.includes(act));
  if (extraActions.length > 0) errors.push(`视图包含 .tla 中已不存在的多余动作: ${extraActions.join(", ")}`);
  const missingEnums = [];
  for (const [field, vals] of Object.entries(enums)) {
    const map = ENUM_STATE_LABELS[field];
    for (const val of vals) if (!map || !map[val]) missingEnums.push(`${field}.${val}`);
  }
  if (missingEnums.length > 0) errors.push(`缺少枚举状态中文映射: ${missingEnums.join(", ")}`);
  for (const act of actions) {
    if (!ACTION_META[act]) continue;
    const lbl = step(act);
    if (typeof lbl !== "string" || lbl.trim() === "") errors.push(`动作 ${act} 缺少中文标签`);
  }
  const mermaid = missingInvariants.length === 0 ? buildMermaidDiagram(invariants) : "";
  if (mermaid) {
    if (/<\/?[A-Za-z][^>]*>/.test(mermaid)) errors.push("Mermaid 输出包含 HTML 标签");
    if (/\[\[/.test(mermaid)) errors.push("Mermaid 输出包含未转义的双中括号");
    for (const act of actions) {
      const lbl = ACTION_META[act]?.label;
      if (lbl && !mermaid.includes(sanitizeEdgeText(lbl))) errors.push(`Mermaid 图遗漏动作边: ${act} (${lbl})`);
    }
    for (const inv of invariants) {
      const lbl = INVARIANT_LABELS[inv]?.label;
      if (lbl && !mermaid.includes(sanitizeEdgeText(lbl))) errors.push(`Mermaid 图遗漏不变量说明: ${inv} (${lbl})`);
    }
    const opens = (mermaid.match(/\{/g) ?? []).length;
    const closes = (mermaid.match(/\}/g) ?? []).length;
    if (opens !== closes) errors.push(`Mermaid 大括号未闭合: {=${opens}, }=${closes}`);
  }
  for (const [loc, text] of collectTextsForBuzzwordCheck(invariants, actions, enums, mermaid)) {
    for (const word of FORBIDDEN_BUZZWORDS) {
      if (text.includes(word)) errors.push(`禁止使用黑话词 "${word}"（位置: ${loc}）`);
    }
  }
  return {
    ok: errors.length === 0,
    model: "WebhookOutOfOrder",
    title,
    colors,
    invariants,
    actions,
    enumStates: enums,
    invariantLabels: INVARIANT_LABELS,
    enumStateLabels: ENUM_STATE_LABELS,
    actionLabels: Object.fromEntries(Object.entries(ACTION_META).map(([k, v]) => [k, v.label])),
    failureActions: Object.entries(ACTION_META).filter(([, v]) => v.kind === "failure" || v.kind === "guard").map(([k]) => k),
    mermaid,
    errors,
  };
}

function parseCliArgs(argv) {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const opts = {
    mode: "check",
    spec: path.join(dir, "WebhookOutOfOrder.tla"),
    cfg: path.join(dir, "WebhookOutOfOrder.cfg"),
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
    else throw new Error(`未知参数: ${arg}`);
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
    console.error(`[WebhookOutOfOrder/view] 校验失败:\n- ${report.errors.join("\n- ")}`);
    process.exit(1);
  }
  if (opts.mode === "render") {
    process.stdout.write(report.mermaid);
    return;
  }
  if (opts.mode === "write") {
    fs.writeFileSync(opts.out, report.mermaid, "utf8");
    console.log(`[WebhookOutOfOrder/view] 已写入 ${opts.out}`);
    return;
  }
  if (!fs.existsSync(opts.out)) {
    console.error(`[WebhookOutOfOrder/view] 缺少状态图文件: ${opts.out}`);
    process.exit(1);
  }
  if (fs.readFileSync(opts.out, "utf8") !== report.mermaid) {
    console.error(`[WebhookOutOfOrder/view] ${opts.out} 与 view.mjs 生成结果不一致，请运行 --write 重新生成`);
    process.exit(1);
  }
  console.log(`[WebhookOutOfOrder/view] OK (${report.invariants.length} invariants, ${report.actions.length} actions, ${Object.values(report.enumStates).flat().length} enum values)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
