import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const title = "盲审质检、SLA告警与取消并发防护状态图";

export const colors = {
  "制作待审": "blue",
  "待审流转": "orange",
  "已审待封": "yellow",
  "取消挂起": "purple",
  "安全终态": "tan",
  "风险拦截": "pink",
};

const INVARIANT_LABELS = {
  TypeOK: {
    label: "字段取值都在允许范围内",
    summary: "包裹、审照单、时钟、告警和审核员计数不会出现非法取值",
  },
  SingleFinalDecisionPerReview: {
    label: "每张审照单最多一次终审决定且计数一致",
    summary: "并发抢单下不会重复落锤，决定记录数、票数与审核员计数严格对应",
  },
  NoSelfReviewEverDecides: {
    label: "织女不能审核本人提交的成品照片",
    summary: "绑定同一织女的审核账号不能读取或提交本人审照单的终审结果",
  },
  SlaTimeoutNeverAutoApproves: {
    label: "审核超时只发一次告警且绝不自动通过",
    summary: "超时后保持审照单待审队列开放，只发一次幂等工单与系统告警",
  },
  CancelledPackageNeverEntersReadyToShip: {
    label: "已取消包裹不会因并发通过回到待发件",
    summary: "包裹一旦取消，即使并发收到审核通过也不会进入待封袋或待发件状态",
  },
};

const ENUM_STATE_LABELS = {
  pkgStatus: {
    making: "制作中",
    photo_review: "待成品审照",
    awaiting_seal: "审过待封袋",
    ready_to_ship: "已封袋待发件",
    cancelled_full: "已全额取消",
    cancelled_made: "已制作后取消",
  },
  revStatus: {
    none: "未创建审照单",
    pending: "待审核员盲审",
    needs_admin: "疑重待管理员仲裁",
    approved: "审核通过",
    rejected: "退回返工或关闭",
    archived_skip: "免审归档",
  },
  revFinalBy: {
    none: "尚未决定",
    r_self: "本人绑定账号",
    r1: "审核员r1",
    r2: "审核员r2",
    admin: "管理员仲裁",
    system_sla_auto: "系统超时自动通过",
    system_pkg_cancelled: "系统因包裹取消关闭",
    system_skip_archive: "系统免审归档",
  },
  adminPc: {
    idle: "管理员空闲",
    loaded: "管理员已读取快照",
    done: "管理员已结束仲裁",
  },
  revPc: {
    idle: "审核员空闲",
    loaded: "审核员已读取快照",
    done: "审核员已结束审单",
  },
};

const ACTION_META = {
  SubmitFinishedWork: { label: "提交成品照进入盲审或疑重仲裁队列", kind: "normal" },
  SubmitFinishedWorkSkip: { label: "免审直发归档并进入待封袋", kind: "normal" },
  SubmitKeptStockQc: { label: "已取消留货包裹补交入库质检照", kind: "normal" },
  SealAndSubmitShipment: { label: "核对无冻结后封袋转待发件", kind: "normal" },
  RequestAftersaleFreeze: { label: "买家申请售后冻结提交与封袋", kind: "guard" },
  CancelPackage: { label: "取消订单包并按情况关闭审照单", kind: "guard" },
  ReviewerLoad: { label: "审核员读取待审单并校验非自审", kind: "guard" },
  ReviewerCommit: { label: "审核员在版本锁内提交终审与计数", kind: "normal" },
  ReviewerCasReject: { label: "审核员遇版本冲突被拒绝并重试", kind: "guard" },
  AdminLoad: { label: "管理员读取待审或疑重审照单快照", kind: "normal" },
  AdminCommit: { label: "管理员在版本锁内完成仲裁", kind: "normal" },
  AdminCasReject: { label: "管理员遇版本冲突被拒绝并重试", kind: "guard" },
  TickSlaClock: { label: "审照单等待超时触发SLA时钟", kind: "normal" },
  SweepPhotoReviewSla: { label: "巡检超时审照单并幂等告警或关单", kind: "guard" },
  Done: { label: "全部停在安全终态", kind: "terminal" },
};

const FORBIDDEN_BUZZWORDS = [
  "赋能", "抓手", "闭环", "颗粒度", "对齐", "心智", "打法", "生态位",
  "降维", "沉淀", "底层逻辑", "组合拳", "赛道", "拉通", "矩阵", "天花板",
  "护城河", "痛点", "痒点", "爽点", "复盘", "发力", "串联", "联动",
  "透传", "倒逼", "提效", "降本", "生态", "链路", "口径", "画像",
  "协同", "范式", "维度", "机制化", "中台", "基建", "心流", "收口",
];

function countDecisions(v) {
  const revDocs = Object.values(v.revHasDecisionDoc ?? {}).filter(Boolean).length;
  return revDocs + (v.adminDecided ? 1 : 0);
}

function hasDuplicateDecisionBug(v) {
  const revDocs = Object.values(v.revHasDecisionDoc ?? {}).filter(Boolean).length;
  return countDecisions(v) > 1 || v.revVoteCount !== revDocs;
}

function hasSelfReviewBug(v) {
  return v.revFinalBy === "r_self" || Boolean(v.revHasDecisionDoc?.r_self);
}

function hasSlaAutoApproveBug(v) {
  return Boolean(v.slaAutoApproved) || v.revFinalBy === "system_sla_auto" || (v.slaAlertCount ?? 0) > 1;
}

function hasCancelledToReadyBug(v) {
  return Boolean(v.everCancelled) && v.pkgStatus !== "cancelled_full" && v.pkgStatus !== "cancelled_made";
}

function pkgRegionLabel(v) {
  if (hasCancelledToReadyBug(v)) return "异常：已取消包裹回到待发件";
  return ENUM_STATE_LABELS.pkgStatus[v.pkgStatus] ?? v.pkgStatus;
}

function reviewRegionLabel(v) {
  if (hasSelfReviewBug(v)) return "异常：本人审核落锤";
  if (hasSlaAutoApproveBug(v)) return "异常：超时自动通过";
  if (hasDuplicateDecisionBug(v)) return "异常：重复终审导致计数漂移";
  if (v.revStatus === "pending" && v.slaAlerted) return "待审核员盲审（已超时告警）";
  return ENUM_STATE_LABELS.revStatus[v.revStatus] ?? v.revStatus;
}

export function state(v) {
  return {
    "包裹状态": pkgRegionLabel(v),
    "审照单": reviewRegionLabel(v),
  };
}

export function group(v) {
  if (hasDuplicateDecisionBug(v) || hasSelfReviewBug(v) || hasSlaAutoApproveBug(v) || hasCancelledToReadyBug(v)) {
    return "风险拦截";
  }
  if (v.pkgStatus === "ready_to_ship" || v.pkgStatus === "cancelled_full") return "安全终态";
  if (v.pkgStatus === "cancelled_made") return v.pendingStockQc ? "取消挂起" : "安全终态";
  if (v.pkgStatus === "awaiting_seal") return "已审待封";
  if (v.pkgStatus === "photo_review") return "待审流转";
  return "制作待审";
}

export function step(action, _from, to) {
  if (action === "ReviewerLoad" && to?.revPc?.r_self === "loaded") {
    return "关闭非自审检查后本人账号读取待审单";
  }
  if (action === "ReviewerCommit" && to) {
    if (hasSelfReviewBug(to)) return "关闭非自审检查导致本人审核落锤";
    if (hasDuplicateDecisionBug(to)) return "关闭版本锁导致并发重复终审与计数漂移";
    if (hasCancelledToReadyBug(to)) return "关闭取消守卫导致已取消包裹回到待发件";
  }
  if (action === "AdminCommit" && to) {
    if (hasDuplicateDecisionBug(to)) return "关闭版本锁导致并发重复终审与计数漂移";
    if (hasCancelledToReadyBug(to)) return "关闭取消守卫导致已取消包裹回到待发件";
  }
  if (action === "SweepPhotoReviewSla" && to && hasSlaAutoApproveBug(to)) {
    return "关闭只告警守卫导致超时自动通过";
  }
  const meta = ACTION_META[action];
  if (!meta) throw new Error(`未映射的 TLA+ 动作: ${String(action)}`);
  return meta.label;
}

function stripTlaComments(src) {
  return src.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\\\*[^\n]*/g, "");
}

function parseCfgInvariants(cfgSrc) {
  const out = [];
  for (const line of stripTlaComments(cfgSrc).split(/\r?\n/)) {
    const m = line.match(/^\s*INVARIANT\s+(.+)$/);
    if (!m) continue;
    for (const tok of m[1].trim().split(/\s+/)) if (tok) out.push(tok);
  }
  return [...new Set(out)];
}

function parseNextActions(tlaSrc) {
  const match = stripTlaComments(tlaSrc).match(/^Next\s*==([\s\S]*?)(?=^\w+\s*==|^={4,}|$(?![\r\n]))/m);
  if (!match) return [];
  const actions = [];
  for (const raw of match[1].split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("\\/")) continue;
    const body = line.slice(2).trim();
    const existsMatch = body.match(/\\E\s+[^:]+:\s*([A-Za-z_][A-Za-z0-9_]*)/);
    if (existsMatch) { actions.push(existsMatch[1]); continue; }
    const plainMatch = body.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
    if (plainMatch) actions.push(plainMatch[1]);
  }
  return [...new Set(actions)];
}

function parseTypeOkEnums(tlaSrc) {
  const match = stripTlaComments(tlaSrc).match(/^TypeOK\s*==([\s\S]*?)(?=^\w+\s*==|^={4,})/m);
  if (!match) return {};
  const result = {};
  const re = /([A-Za-z_][A-Za-z0-9_]*)\s*\\in\s*(?:\[\s*[A-Za-z_][A-Za-z0-9_]*\s*->\s*)?\{([^}]+)\}/g;
  for (const m of match[1].matchAll(re)) {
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
  lines.push('  state "两个核心状态区域（同时存在）" as all_regions {');

  lines.push('    state "包裹履约与取消防回退" as r_pkg {');
  lines.push('      state "制作中" as p_making');
  lines.push('      state "待成品审照" as p_review');
  lines.push('      state "审过待封袋" as p_await');
  lines.push('      state "已封袋待发件" as p_ready');
  lines.push('      state "已全额取消" as p_cfull');
  lines.push('      state "已制作后取消" as p_cmade');
  lines.push('      state "异常：已取消包裹回到待发件" as p_bug_cancel');
  lines.push("      [*] --> p_making");
  lines.push("      p_making --> p_review: 提交成品照进入盲审或疑重仲裁队列");
  lines.push("      p_making --> p_await: 免审直发归档并进入待封袋");
  lines.push("      p_making --> p_making: 买家申请售后冻结提交与封袋");
  lines.push("      p_review --> p_await: 审核员在版本锁内提交终审与计数");
  lines.push("      p_review --> p_making: 审核员在版本锁内提交终审与计数");
  lines.push("      p_review --> p_await: 管理员在版本锁内完成仲裁");
  lines.push("      p_review --> p_making: 管理员在版本锁内完成仲裁");
  lines.push("      p_await --> p_ready: 核对无冻结后封袋转待发件");
  lines.push("      p_making --> p_cfull: 取消订单包并按情况关闭审照单");
  lines.push("      p_making --> p_cmade: 取消订单包并按情况关闭审照单");
  lines.push("      p_review --> p_cmade: 取消订单包并按情况关闭审照单");
  lines.push("      p_await --> p_cmade: 取消订单包并按情况关闭审照单");
  lines.push("      p_cmade --> p_cmade: 已取消留货包裹补交入库质检照");
  lines.push("      p_cmade --> p_bug_cancel: [关闭取消守卫] 关闭取消守卫导致已取消包裹回到待发件");
  lines.push("      p_ready --> p_ready: 全部停在安全终态");
  lines.push("      p_cfull --> p_cfull: 全部停在安全终态");
  lines.push("      p_cmade --> p_cmade: 全部停在安全终态");
  lines.push("    }");

  lines.push("    --");
  lines.push('    state "盲审单版本锁与SLA告警" as r_rev {');
  lines.push('      state "未创建审照单" as v_none');
  lines.push('      state "待审核员盲审" as v_pending');
  lines.push('      state "待审核员盲审（已超时告警）" as v_alerted');
  lines.push('      state "疑重待管理员仲裁" as v_admin');
  lines.push('      state "审核通过" as v_ok');
  lines.push('      state "退回返工或关闭" as v_rej');
  lines.push('      state "免审归档" as v_skip');
  lines.push('      state "异常：本人审核落锤" as v_bug_self');
  lines.push('      state "异常：超时自动通过" as v_bug_sla');
  lines.push('      state "异常：重复终审导致计数漂移" as v_bug_dup');
  lines.push("      [*] --> v_none");
  lines.push("      v_none --> v_pending: 提交成品照进入盲审或疑重仲裁队列");
  lines.push("      v_none --> v_admin: 提交成品照进入盲审或疑重仲裁队列");
  lines.push("      v_none --> v_skip: 免审直发归档并进入待封袋");
  lines.push("      v_none --> v_pending: 已取消留货包裹补交入库质检照");
  lines.push("      v_pending --> v_pending: 审核员读取待审单并校验非自审");
  lines.push("      v_pending --> v_pending: 审核员遇版本冲突被拒绝并重试");
  lines.push("      v_pending --> v_pending: 管理员读取待审或疑重审照单快照");
  lines.push("      v_pending --> v_pending: 管理员遇版本冲突被拒绝并重试");
  lines.push("      v_pending --> v_pending: 审照单等待超时触发SLA时钟");
  lines.push("      v_pending --> v_alerted: 巡检超时审照单并幂等告警或关单");
  lines.push("      v_pending --> v_ok: 审核员在版本锁内提交终审与计数");
  lines.push("      v_pending --> v_rej: 审核员在版本锁内提交终审与计数");
  lines.push("      v_alerted --> v_ok: 审核员在版本锁内提交终审与计数");
  lines.push("      v_admin --> v_ok: 管理员在版本锁内完成仲裁");
  lines.push("      v_admin --> v_rej: 管理员在版本锁内完成仲裁");
  lines.push("      v_pending --> v_rej: 巡检超时审照单并幂等告警或关单");
  lines.push("      v_pending --> v_bug_self: [关闭非自审检查] 关闭非自审检查导致本人审核落锤");
  lines.push("      v_pending --> v_bug_sla: [关闭只告警守卫] 关闭只告警守卫导致超时自动通过");
  lines.push("      v_ok --> v_bug_dup: [关闭版本锁] 关闭版本锁导致并发重复终审与计数漂移");
  lines.push("      v_ok --> v_ok: 全部停在安全终态");
  lines.push("      v_rej --> v_rej: 全部停在安全终态");
  lines.push("      v_skip --> v_skip: 全部停在安全终态");
  lines.push("    }");

  lines.push("  }");
  lines.push("  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834");
  lines.push("  classDef safe fill:#eef8f2,stroke:#2e8555,stroke-width:1.5px,color:#1b5e3a");
  lines.push("  class p_bug_cancel,v_bug_self,v_bug_sla,v_bug_dup breaks");
  lines.push("  class p_ready,p_cfull,p_cmade,v_ok,v_rej,v_skip safe");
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
  const probe = {
    pkgStatus: "making", aftersaleFreeze: false, pendingStockQc: false, restocked: false, everCancelled: false,
    revStatus: "none", revVersion: 0, revDuplicateFlag: false, revVoteCount: 0, revFinalBy: "none",
    clock: 0, slaAlerted: false, slaAlertCount: 0, slaAutoApproved: false, sysClosedCancelled: false,
    adminPc: "idle", adminDecided: false, revPc: { r_self: "idle", r1: "idle", r2: "idle" },
    revHasDecisionDoc: { r_self: false, r1: false, r2: false },
  };
  for (const act of actions) {
    if (!ACTION_META[act]) continue;
    const lbl = step(act, probe, probe);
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
    model: "BlindQcSla",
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
    warnings,
    errors,
  };
}

function parseCliArgs(argv) {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const opts = {
    mode: "check",
    spec: path.join(dir, "BlindQcSla.tla"),
    cfg: path.join(dir, "BlindQcSla.cfg"),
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
    console.error(`[BlindQcSla/view] 校验失败:\n- ${report.errors.join("\n- ")}`);
    process.exit(1);
  }
  if (opts.mode === "render") {
    process.stdout.write(report.mermaid);
    return;
  }
  if (opts.mode === "write") {
    fs.writeFileSync(opts.out, report.mermaid, "utf8");
    console.log(`[BlindQcSla/view] 已写入 ${opts.out}`);
    return;
  }
  if (!fs.existsSync(opts.out)) {
    console.error(`[BlindQcSla/view] 缺少状态图文件: ${opts.out}`);
    process.exit(1);
  }
  if (fs.readFileSync(opts.out, "utf8") !== report.mermaid) {
    console.error(`[BlindQcSla/view] ${opts.out} 与 view.mjs 生成结果不一致，请运行 --write 重新生成`);
    process.exit(1);
  }
  console.log(`[BlindQcSla/view] OK (${report.invariants.length} invariants, ${report.actions.length} actions, ${Object.values(report.enumStates).flat().length} enum values)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
