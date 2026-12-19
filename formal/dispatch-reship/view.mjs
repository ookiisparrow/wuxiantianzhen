import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const title = "抖店发件日志、退单撤件与自动换快递状态图";

export const colors = {
  "待命": "blue",
  "发件中": "teal",
  "撤件中": "orange",
  "换快递中": "purple",
  "恢复对账": "yellow",
  "人工处理": "pink",
  "已结束": "tan",
};

const INVARIANT_LABELS = {
  TypeOK: {
    label: "字段取值都在允许范围内",
    summary: "所有运单、包裹、售后、日志和工作站步骤字段不会出现非法值",
  },
  NoSilentLiveBooking: {
    label: "空闲时不漏管任何有效预约单",
    summary: "工作站空闲时，抖店上每一张待揽收预约单必须被云端跟踪、留在发件日志里，或已提醒人工",
  },
  AtMostOneLiveBooking: {
    label: "空闲时同包最多一张有效预约单",
    summary: "工作站空闲时，同一个包裹在抖店上最多只能有一张待揽收预约单",
  },
};

const ENUM_STATE_LABELS = {
  dd: {
    none: "未预约",
    live: "待揽收",
    cancelled: "已取消",
    picked: "已揽收",
  },
  refund: {
    none: "无退单",
    pending: "退单审核中",
    confirmed: "退单已确认",
  },
  pkgStatus: {
    ready_to_ship: "包裹待发件",
    manual_hold: "包裹人工暂停",
    cancelled_made: "包裹已退单作废",
    shipped: "包裹已发货",
  },
  aft: {
    none: "无售后",
    pending_review: "售后待核实",
    cancel_pickup_pending: "待撤回上门取件",
    in_transit_intercept: "已揽收待拦截",
    resolved: "售后已处理完",
  },
  shipStatus: {
    ready_to_ship: "运单待预约",
    pickup_scheduled: "已约上门取件",
    in_transit: "快递在途中",
    cancelled: "运单已取消",
  },
  walDispStatus: {
    none: "无发件日志",
    submitting: "发件提交中日志",
    pending_waybill_upload: "发件运单待回传日志",
  },
  walReshipStatus: {
    none: "无换快递日志",
    submitting: "换快递提交中日志",
    pending_waybill_upload: "换快递运单待回传日志",
  },
  wsOutcome: {
    none: "无撤件结果",
    cancelled: "已成功取消",
    already_picked_up: "快递已被取走",
    cancel_failed: "取消失败",
  },
  wsPc: {
    idle: "空闲等待任务",
    disp_pre_refund: "发件前核查退单",
    disp_wal_sub: "发件前写入提交日志",
    disp_book: "向抖店预约快递",
    disp_wal_pend: "写入待回传运单日志",
    disp_import: "把发件运单回传云端",
    canc_dd: "去抖店取消上门取件",
    canc_confirm: "回传撤件结果到云端",
    reship_live_refund: "换快递前核查退单",
    reship_cancel_old: "换快递前先撤旧运单",
    reship_after_cancel: "旧单已处理准备重约",
    reship_book: "向抖店预约新快递",
    reship_wal_pend: "写入换快递待回传日志",
    reship_record: "把新运单写入云端",
    reship_rollback: "回滚取消新预约的快递",
  },
};

const PC_GROUP = {
  idle: "待命",
  disp_pre_refund: "发件中",
  disp_wal_sub: "发件中",
  disp_book: "发件中",
  disp_wal_pend: "发件中",
  disp_import: "发件中",
  canc_dd: "撤件中",
  canc_confirm: "撤件中",
  reship_live_refund: "换快递中",
  reship_cancel_old: "换快递中",
  reship_after_cancel: "换快递中",
  reship_book: "换快递中",
  reship_wal_pend: "换快递中",
  reship_record: "换快递中",
  reship_rollback: "换快递中",
};

const ACTION_META = {
  BuyerRequestsRefund: { label: "买家发起退单申请", kind: "env" },
  MerchantConfirmsRefund: { label: "商家确认退单", kind: "env" },
  CourierPicksUp: { label: "快递员上门揽收包裹", kind: "env" },
  PickupOverdue: { label: "上门取件超时未揽收", kind: "env" },
  CloudImportsRefund: { label: "云端收到退单并冻结包裹", kind: "cloud" },
  AdminCsvCapture: { label: "后台暂存一份抖店物流表格", kind: "csv" },
  AdminCsvImportBuffered: { label: "后台导入暂存的物流表格", kind: "csv" },
  WsCrash: { label: "工作站突然崩溃重启", kind: "failure" },
  WsReconcileDispSaved: { label: "重启后补传发件待回传运单", kind: "reconcile" },
  WsReconcileDispPhaseBMatch: { label: "重启后查到抖店已约发件单并补录", kind: "reconcile" },
  WsReconcileDispPhaseBStuck: { label: "发件日志查无结果保留记录并提醒人工", kind: "failure" },
  WsReconcileReshipSavedOk: { label: "重启后补录换快递新运单", kind: "reconcile" },
  WsReconcileReshipStuck: { label: "换快递日志卡住保留记录并提醒人工", kind: "failure" },
  WsReconcileReshipPhaseBMatchOk: { label: "重启后查到换快递新单并补录", kind: "reconcile" },
  WsDispStart: { label: "开始发件并确认无未结日志", kind: "dispatch" },
  WsDispPreRefundClean: { label: "发件前核查无退单继续发件", kind: "dispatch" },
  WsDispPreRefundHit: { label: "发件前查出退单立刻停发并冻结", kind: "failure" },
  WsDispWriteWalSubmitting: { label: "点预约前先写发件提交日志", kind: "dispatch" },
  WsDispBookDoudian: { label: "向抖店提交预约并拿到运单号", kind: "dispatch" },
  WsDispNotSubmitted: { label: "预约未提交成功清掉提交日志", kind: "failure" },
  WsDispWriteWalPending: { label: "拿到运单号后写待回传日志", kind: "dispatch" },
  WsDispImportCloud: { label: "把发件运单回传云端并清日志", kind: "dispatch" },
  WsCancelStart: { label: "开始退单撤件并确认无未结日志", kind: "cancel" },
  WsCancelOnDoudian: { label: "去抖店尝试取消上门取件", kind: "cancel" },
  WsCancelConfirmCloud: { label: "把撤件结果写回云端", kind: "cancel" },
  WsReshipStart: { label: "超时未揽收开始换快递并确认无未结日志", kind: "reship" },
  WsReshipLiveRefundClean: { label: "换快递前核查无退单继续换", kind: "reship" },
  WsReshipLiveRefundHit: { label: "换快递前查出退单停止重约并冻结", kind: "failure" },
  WsReshipCancelOldOk: { label: "先取消旧预约单成功", kind: "reship" },
  WsReshipCancelOldPickedUp: { label: "取消旧单时发现已被揽收改为在途", kind: "failure" },
  WsReshipCancelOldFailed: { label: "取消旧单失败立即放弃重约", kind: "failure" },
  WsReshipCancelOnly: { label: "仅撤掉旧单未重约并回写待发件", kind: "failure" },
  WsReshipWriteWalSubmitting: { label: "重约前先写换快递提交日志", kind: "reship" },
  WsReshipBookDoudian: { label: "向抖店预约新快递拿到新运单号", kind: "reship" },
  WsReshipNotSubmitted: { label: "新单未提交成功清日志并退回待发件", kind: "failure" },
  WsReshipWriteWalPending: { label: "拿到新运单号后写待回传日志", kind: "reship" },
  WsReshipRecordOk: { label: "云端确认记录换快递新运单", kind: "reship" },
  WsReshipRecordRejected: { label: "云端拒收新运单转入回滚取消", kind: "failure" },
  WsReshipRollbackCancelOk: { label: "回滚取消新单成功并提醒人工", kind: "failure" },
  WsReshipRollbackCancelFail: { label: "回滚取消新单失败保留日志并提醒人工", kind: "failure" },
  IdleDone: { label: "空闲时保持当前状态不变", kind: "terminal" },
};

const FORBIDDEN_BUZZWORDS = [
  "赋能", "抓手", "闭环", "颗粒度", "对齐", "心智", "打法", "生态位",
  "降维", "沉淀", "底层逻辑", "组合拳", "赛道", "拉通", "矩阵", "天花板",
  "护城河", "痛点", "痒点", "爽点", "复盘", "发力", "串联", "联动",
  "透传", "倒逼", "提效", "降本", "生态", "链路", "口径", "画像",
  "协同", "范式", "维度", "机制化", "中台", "基建", "心流", "收口",
];

function liveTracks(v) {
  const dd = v?.dd ?? {};
  return Object.entries(dd)
    .filter(([, st]) => st === "live")
    .map(([t]) => t);
}

function isWatched(v, t) {
  const alerted = Array.isArray(v?.alerted) ? v.alerted : [];
  return (
    (v.shipTrack === t && v.shipStatus === "pickup_scheduled")
    || (v.walDispStatus === "pending_waybill_upload" && v.walDispTrack === t)
    || (v.walReshipStatus === "pending_waybill_upload" && v.walReshipTrack === t)
    || v.walDispStatus === "submitting"
    || v.walReshipStatus === "submitting"
    || alerted.includes(t)
  );
}

function hasMultiLiveBug(v) {
  return v.wsPc === "idle" && liveTracks(v).length > 1;
}

function hasSilentLiveBug(v) {
  return v.wsPc === "idle" && liveTracks(v).some((t) => !isWatched(v, t));
}

function idleStatePair(v) {
  if (hasMultiLiveBug(v)) return ["人工处理", "异常：空闲时出现多张待揽收预约单"];
  if (hasSilentLiveBug(v)) return ["人工处理", "异常：空闲时存在无人跟踪的预约单"];
  if (v.walStuckAlert) return ["人工处理", "日志卡住待人工核查"];
  if (v.walDispStatus === "pending_waybill_upload") return ["恢复对账", "发件运单待补传"];
  if (v.walDispStatus === "submitting") return ["恢复对账", "发件提交结果待对账"];
  if (v.walReshipStatus === "pending_waybill_upload") return ["恢复对账", "换快递新运单待补传"];
  if (v.walReshipStatus === "submitting") return ["恢复对账", "换快递提交结果待对账"];
  if (v.pkgStatus === "cancelled_made" && v.aft === "cancel_pickup_pending") {
    return ["撤件中", "已退单但仍有旧运单待撤"];
  }
  if (v.pkgStatus === "cancelled_made" && v.aft === "in_transit_intercept") {
    return ["人工处理", "已退单但包裹已在途待拦截"];
  }
  if (v.pkgStatus === "cancelled_made" && v.shipStatus === "cancelled") {
    return ["已结束", "已退单且已撤件"];
  }
  if (v.pkgStatus === "shipped" && v.aft === "in_transit_intercept") {
    return ["人工处理", "已揽收但有退单待拦截"];
  }
  if (v.pkgStatus === "shipped") return ["已结束", "包裹已揽收发出"];
  if (v.aft === "cancel_pickup_pending") return ["撤件中", "待自动撤回上门取件"];
  if (v.aft === "pending_review") return ["人工处理", "退单审核中已冻结包裹"];
  if (v.pkgStatus === "manual_hold") return ["人工处理", "包裹已人工暂停"];
  if (v.shipStatus === "pickup_scheduled" && v.overdue) return ["换快递中", "超时未揽收待换快递"];
  if (v.shipStatus === "pickup_scheduled") return ["待命", "已约上门取件等待揽收"];
  if (v.shipStatus === "cancelled") return ["已结束", "运单已取消"];
  return ["待命", "待预约发件"];
}

export function state(v) {
  if (v.wsPc === "idle") return idleStatePair(v);
  const label = ENUM_STATE_LABELS.wsPc[v.wsPc];
  const grp = PC_GROUP[v.wsPc];
  if (!label || !grp) {
    throw new Error(`未映射的工作站阶段: ${String(v.wsPc)}`);
  }
  return [grp, label];
}

export function group(v) {
  return state(v)[0];
}

export function step(action, from, to) {
  if (action === "WsReconcileDispPhaseBStuck") {
    return to && !to.walStuckAlert && to.walDispStatus === "none"
      ? "发件日志查无结果但误删日志且未提醒"
      : ACTION_META.WsReconcileDispPhaseBStuck.label;
  }
  if (action === "WsReconcileReshipStuck") {
    return to && !to.walStuckAlert && to.walReshipStatus === "none"
      ? "换快递日志卡住但误删日志且未提醒"
      : ACTION_META.WsReconcileReshipStuck.label;
  }
  if (action === "WsReshipCancelOldFailed") {
    return to && to.wsPc === "reship_after_cancel"
      ? "取消旧单失败但仍继续预约新快递"
      : ACTION_META.WsReshipCancelOldFailed.label;
  }
  if (action === "WsCancelOnDoudian") {
    if (to?.wsOutcome === "cancelled") return "在抖店成功取消上门取件";
    if (to?.wsOutcome === "already_picked_up") return "去取消时发现包裹已被揽收";
    if (to?.wsOutcome === "cancel_failed") return "在抖店取消上门取件失败";
    return ACTION_META.WsCancelOnDoudian.label;
  }
  if (action === "WsCancelConfirmCloud") {
    if (from?.wsOutcome === "cancel_failed") return "回传撤件失败并提醒人工处理";
    if (from?.wsOutcome === "already_picked_up") return "回传已被揽收改为在途拦截并提醒人工";
    if (from?.wsOutcome === "cancelled") return "回传已撤件并关闭待撤任务";
    return ACTION_META.WsCancelConfirmCloud.label;
  }
  if (action === "AdminCsvImportBuffered") {
    const prevAlerted = Array.isArray(from?.alerted) ? from.alerted.length : 0;
    const nextAlerted = Array.isArray(to?.alerted) ? to.alerted.length : 0;
    if (from?.pkgStatus === "cancelled_made" && nextAlerted > prevAlerted) {
      return "已退单包裹扫到新运单并立刻报警待撤";
    }
    if (from?.pkgStatus === "cancelled_made" && nextAlerted === prevAlerted && to?.shipStatus === "cancelled") {
      return "已退单包裹扫到表格但忽略或跳过";
    }
    if (to?.pkgStatus === "shipped" && from?.pkgStatus !== "shipped") {
      return "物流表格确认已揽收并更新为已发货";
    }
    return ACTION_META.AdminCsvImportBuffered.label;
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
  const match = cleaned.match(/^Next\s*==([\s\S]*?)(?=^\w+\s*==|^={4,})/m);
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
    '  state "安全规则（全部需满足）" as legend_rules {',
  ];
  invariants.forEach((inv, idx) => {
    const info = INVARIANT_LABELS[inv];
    lines.push(`    state ${quoteNode(`${idx + 1}. ${info.label}（${info.summary}）`)} as inv_${idx}`);
  });
  lines.push("  }");

  lines.push('  state "待命与外部事件" as grp_idle {');
  lines.push('    state "空闲等待任务" as s_idle');
  lines.push('    state "外部退单与物流变化" as s_env');
  lines.push('    state "后台物流表格暂存区" as s_csv');
  lines.push("  }");

  lines.push('  state "发件流程" as grp_disp {');
  lines.push('    state "发件前核查退单" as s_disp_pre_refund');
  lines.push('    state "发件前写入提交日志" as s_disp_wal_sub');
  lines.push('    state "向抖店预约快递" as s_disp_book');
  lines.push('    state "写入待回传运单日志" as s_disp_wal_pend');
  lines.push('    state "把发件运单回传云端" as s_disp_import');
  lines.push("  }");

  lines.push('  state "退单自动撤件" as grp_canc {');
  lines.push('    state "去抖店取消上门取件" as s_canc_dd');
  lines.push('    state "回传撤件结果到云端" as s_canc_confirm');
  lines.push("  }");

  lines.push('  state "超时自动换快递" as grp_reship {');
  lines.push('    state "换快递前核查退单" as s_reship_live_refund');
  lines.push('    state "换快递前先撤旧运单" as s_reship_cancel_old');
  lines.push('    state "旧单已处理准备重约" as s_reship_after_cancel');
  lines.push('    state "向抖店预约新快递" as s_reship_book');
  lines.push('    state "写入换快递待回传日志" as s_reship_wal_pend');
  lines.push('    state "把新运单写入云端" as s_reship_record');
  lines.push('    state "回滚取消新预约的快递" as s_reship_rollback');
  lines.push("  }");

  lines.push('  state "崩溃恢复与人工核查" as grp_recover {');
  lines.push('    state "待补传发件或换快递日志" as s_wal_pending');
  lines.push('    state "日志卡住待人工核查" as s_wal_stuck');
  lines.push('    state "异常：空闲时存在无人跟踪的预约单" as s_bug_silent_live');
  lines.push('    state "异常：空闲时出现多张待揽收预约单" as s_bug_multi_live');
  lines.push("  }");

  lines.push("  [*] --> s_idle");
  lines.push("  s_idle --> s_idle: 空闲时保持当前状态不变");
  lines.push("  s_idle --> s_env: 买家发起退单申请");
  lines.push("  s_env --> s_env: 商家确认退单");
  lines.push("  s_env --> s_env: 快递员上门揽收包裹");
  lines.push("  s_env --> s_env: 上门取件超时未揽收");
  lines.push("  s_env --> s_idle: 云端收到退单并冻结包裹");
  lines.push("  s_idle --> s_csv: 后台暂存一份抖店物流表格");
  lines.push("  s_csv --> s_idle: 后台导入暂存的物流表格");
  lines.push("  s_csv --> s_wal_stuck: [报警] 已退单包裹扫到新运单并立刻报警待撤");
  lines.push("  s_csv --> s_bug_silent_live: [关闭守卫] 已退单包裹扫到表格但忽略或跳过");

  lines.push("  s_idle --> s_disp_pre_refund: 开始发件并确认无未结日志");
  lines.push("  s_disp_pre_refund --> s_disp_wal_sub: 发件前核查无退单继续发件");
  lines.push("  s_disp_pre_refund --> s_idle: [止损] 发件前查出退单立刻停发并冻结");
  lines.push("  s_disp_wal_sub --> s_disp_book: 点预约前先写发件提交日志");
  lines.push("  s_disp_book --> s_disp_wal_pend: 向抖店提交预约并拿到运单号");
  lines.push("  s_disp_book --> s_idle: [未提交] 预约未提交成功清掉提交日志");
  lines.push("  s_disp_wal_pend --> s_disp_import: 拿到运单号后写待回传日志");
  lines.push("  s_disp_import --> s_idle: 把发件运单回传云端并清日志");

  lines.push("  s_idle --> s_canc_dd: 开始退单撤件并确认无未结日志");
  lines.push("  s_canc_dd --> s_canc_confirm: 去抖店尝试取消上门取件");
  lines.push("  s_canc_confirm --> s_idle: 把撤件结果写回云端");

  lines.push("  s_idle --> s_reship_live_refund: 超时未揽收开始换快递并确认无未结日志");
  lines.push("  s_reship_live_refund --> s_reship_cancel_old: 换快递前核查无退单继续换");
  lines.push("  s_reship_live_refund --> s_idle: [止损] 换快递前查出退单停止重约并冻结");
  lines.push("  s_reship_cancel_old --> s_reship_after_cancel: 先取消旧预约单成功");
  lines.push("  s_reship_cancel_old --> s_idle: [已取走] 取消旧单时发现已被揽收改为在途");
  lines.push("  s_reship_cancel_old --> s_idle: [失败拦截] 取消旧单失败立即放弃重约");
  lines.push("  s_reship_cancel_old --> s_reship_after_cancel: [关闭守卫] 取消旧单失败但仍继续预约新快递");
  lines.push("  s_reship_after_cancel --> s_idle: [仅撤旧单] 仅撤掉旧单未重约并回写待发件");
  lines.push("  s_reship_after_cancel --> s_reship_book: 重约前先写换快递提交日志");
  lines.push("  s_reship_book --> s_reship_wal_pend: 向抖店预约新快递拿到新运单号");
  lines.push("  s_reship_book --> s_idle: [未提交] 新单未提交成功清日志并退回待发件");
  lines.push("  s_reship_wal_pend --> s_reship_record: 拿到新运单号后写待回传日志");
  lines.push("  s_reship_record --> s_idle: 云端确认记录换快递新运单");
  lines.push("  s_reship_record --> s_reship_rollback: [被拒] 云端拒收新运单转入回滚取消");
  lines.push("  s_reship_rollback --> s_idle: [回滚成功] 回滚取消新单成功并提醒人工");
  lines.push("  s_reship_rollback --> s_wal_stuck: [回滚失败] 回滚取消新单失败保留日志并提醒人工");

  lines.push("  s_disp_book --> s_wal_pending: [崩溃] 工作站突然崩溃重启");
  lines.push("  s_disp_import --> s_wal_pending: [崩溃] 工作站突然崩溃重启");
  lines.push("  s_reship_book --> s_wal_pending: [崩溃] 工作站突然崩溃重启");
  lines.push("  s_reship_record --> s_wal_pending: [崩溃] 工作站突然崩溃重启");
  lines.push("  s_wal_pending --> s_idle: 重启后补传发件待回传运单");
  lines.push("  s_wal_pending --> s_idle: 重启后查到抖店已约发件单并补录");
  lines.push("  s_wal_pending --> s_wal_stuck: [失败保留] 发件日志查无结果保留记录并提醒人工");
  lines.push("  s_wal_pending --> s_idle: 重启后补录换快递新运单");
  lines.push("  s_wal_pending --> s_wal_stuck: [失败保留] 换快递日志卡住保留记录并提醒人工");
  lines.push("  s_wal_pending --> s_idle: 重启后查到换快递新单并补录");

  lines.push("  s_wal_pending --> s_bug_silent_live: [关闭守卫] 发件日志查无结果但误删日志且未提醒");
  lines.push("  s_wal_pending --> s_bug_silent_live: [关闭守卫] 换快递日志卡住但误删日志且未提醒");
  lines.push("  s_reship_book --> s_bug_multi_live: [关闭守卫] 未清旧单又约新单导致多张待揽收");

  lines.push("  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834");
  lines.push("  classDef mayBreak fill:#fff3e6,stroke:#e8730c,stroke-width:2.5px,color:#b85a06");
  lines.push("  classDef safe fill:#eef8f2,stroke:#2e8555,stroke-width:1.5px,color:#1b5e3a");
  lines.push("  class s_bug_silent_live,s_bug_multi_live breaks");
  lines.push("  class s_wal_stuck,s_wal_pending mayBreak");
  lines.push("  class s_idle safe");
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
    ...Object.entries(enums).flatMap(([field, vals]) =>
      vals.map((val) => [`enum.${field}.${val}`, ENUM_STATE_LABELS[field]?.[val] ?? ""]),
    ),
    ...actions.map((a) => [`action.${a}`, ACTION_META[a]?.label ?? ""]),
    ["mermaid", mermaidText],
  ];
}

function makeBaseVars() {
  return {
    dd: { T1: "none", T2: "none", T3: "none" },
    nextIdx: 1,
    refund: "none",
    pkgStatus: "ready_to_ship",
    aft: "none",
    hasConfirmedRefund: false,
    shipStatus: "ready_to_ship",
    shipTrack: "NONE",
    voided: [],
    reshipCount: 0,
    overdue: false,
    walDispStatus: "none",
    walDispTrack: "NONE",
    walReshipStatus: "none",
    walReshipTrack: "NONE",
    wsPc: "idle",
    wsOldTrack: "NONE",
    wsNewTrack: "NONE",
    wsOutcome: "none",
    crashes: 0,
    csvRow: "NONE",
    csvPicked: false,
    csvCaptures: 0,
    alerted: [],
    walStuckAlert: false,
  };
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

  const baseVars = makeBaseVars();
  for (const pc of enums.wsPc ?? []) {
    if (!ENUM_STATE_LABELS.wsPc[pc]) continue;
    const pair = state({ ...baseVars, wsPc: pc });
    if (!Array.isArray(pair) || pair.length !== 2 || !Object.hasOwn(colors, pair[0])) {
      errors.push(`工作站阶段 ${pc} 返回了无效分组: ${JSON.stringify(pair)}`);
    }
  }

  for (const act of actions) {
    if (!ACTION_META[act]) continue;
    const lbl = step(act, baseVars, baseVars);
    if (typeof lbl !== "string" || lbl.trim() === "" || /\bundefined\b|\bNaN\b|\[object Object\]/.test(lbl)) {
      errors.push(`动作 ${act} 的 step() 返回了非法或空标签: ${String(lbl)}`);
    }
  }

  const mermaid = missingInvariants.length === 0 ? buildMermaidDiagram(invariants) : "";
  if (mermaid) {
    if (/<\/?[A-Za-z][^>]*>/.test(mermaid)) errors.push("Mermaid 输出包含 HTML 标签");
    if (/\[\[/.test(mermaid)) errors.push("Mermaid 输出包含未转义的双中括号");
    for (const pc of enums.wsPc ?? []) {
      const lbl = ENUM_STATE_LABELS.wsPc[pc];
      if (lbl && !mermaid.includes(sanitizeEdgeText(lbl))) {
        errors.push(`Mermaid 图遗漏工作站阶段: ${pc} (${lbl})`);
      }
    }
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
    model: "DispatchReship",
    title,
    colors,
    invariants,
    actions,
    enumStates: enums,
    invariantLabels: INVARIANT_LABELS,
    enumStateLabels: ENUM_STATE_LABELS,
    actionLabels: Object.fromEntries(Object.entries(ACTION_META).map(([k, v]) => [k, v.label])),
    failureActions: Object.entries(ACTION_META)
      .filter(([, v]) => v.kind === "failure")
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
    spec: path.join(dir, "DispatchReship.tla"),
    cfg: path.join(dir, "DispatchReship.cfg"),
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
    console.error(`[DispatchReship/view] 校验失败:\n- ${report.errors.join("\n- ")}`);
    process.exit(1);
  }

  if (opts.mode === "render") {
    process.stdout.write(report.mermaid);
    return;
  }

  if (opts.mode === "write") {
    fs.writeFileSync(opts.out, report.mermaid, "utf8");
    console.log(`[DispatchReship/view] 已写入 ${opts.out}`);
    return;
  }

  if (!fs.existsSync(opts.out)) {
    console.error(`[DispatchReship/view] 缺少状态图文件: ${opts.out}`);
    process.exit(1);
  }
  const actual = fs.readFileSync(opts.out, "utf8");
  if (actual !== report.mermaid) {
    console.error(`[DispatchReship/view] ${opts.out} 与 view.mjs 生成结果不一致，请运行 --write 重新生成`);
    process.exit(1);
  }
  console.log(
    `[DispatchReship/view] OK (${report.invariants.length} invariants, ${report.actions.length} actions, ${Object.values(report.enumStates).flat().length} enum values)`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
