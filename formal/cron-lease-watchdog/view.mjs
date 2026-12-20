import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const title = "派单定时任务租约与5分钟巡检状态图";

export const colors = {
  "空闲等待": "blue",
  "执行中": "teal",
  "异常挂起": "orange",
  "巡检退避与跳过": "purple",
  "补跑恢复": "yellow",
  "完成或已告警": "tan",
  "风险拦截": "pink",
};

const INVARIANT_LABELS = {
  TypeOK: {
    label: "字段取值都在允许范围内",
    summary: "租约状态、持有令牌、时钟和巡检结果不会出现非法值",
  },
  NoDualValidLeaseInCritical: {
    label: "同一时刻最多一个未过期执行者",
    summary: "两个执行者不能同时持有未过期租约进入派单执行区",
  },
  LeaseTokenOwnership: {
    label: "持有未过期租约者必为锁记录主人",
    summary: "执行中且租约未过期时，锁记录必须归属该执行者且未到期",
  },
  WatchdogNoActiveOverlap: {
    label: "5分钟巡检不闯入运行中的有效租约",
    summary: "有工作实例持有未过期租约时，巡检补跑不得同时进入执行区",
  },
  NoSwallowedExpiredLease: {
    label: "巡检不吞掉已过期的卡滞租约",
    summary: "发现崩溃留下的过期运行租约时，必须接管补跑而不能静默跳过",
  },
  ExhaustedFailureAlerts: {
    label: "连续失败3次停止补跑并告警",
    summary: "任务连续失败满3次进入耗尽状态时，必须发出告警通知",
  },
  RunningLeaseWellFormed: {
    label: "运行中租约必带令牌和过期时间",
    summary: "只要状态为运行中，锁记录就必须存在且含有有效持有令牌与到期时间",
  },
};

const ENUM_STATE_LABELS = {
  leaseStatus: {
    none: "无执行记录",
    running: "租约运行中",
    succeeded: "最近执行成功",
    failed: "最近执行失败",
  },
  pc: {
    idle: "空闲",
    checked_free: "误判可抢占",
    critical: "正在派单执行",
    releasing: "延迟准备释放锁",
    crashed: "执行中途崩溃",
  },
  wdOutcome: {
    pending: "巡检待检查",
    skipped_active: "见有效租约跳过",
    skipped_backoff: "退避期内跳过",
    recovered: "已接管补跑",
    exhausted_alerted: "耗尽已告警",
    exhausted_silent: "异常：耗尽未告警",
    swallowed_expired: "异常：吞掉过期租约",
  },
};

const ACTION_META = {
  AdvanceClock: { label: "时间推进到下一检查点", kind: "normal" },
  WorkerCasAcquire: { label: "原子抢占租约进入派单", kind: "guard" },
  WorkerObserveFreeNoCas: { label: "未加锁先读到空闲状态", kind: "failure" },
  WorkerBlindWriteNoCas: { label: "无校验覆盖写入租约", kind: "failure" },
  WorkerSucceedFinalize: { label: "执行成功并按令牌释放租约", kind: "normal" },
  WorkerFailFinalize: { label: "执行失败记次数并按令牌释放", kind: "failure" },
  WorkerCrashMidTick: { label: "中途崩溃留下未释放租约", kind: "failure" },
  WorkerStallToRelease: { label: "执行超时后进入延迟释放", kind: "guard" },
  WorkerStaleRelease: { label: "迟到释放按令牌防误删", kind: "guard" },
  WatchdogSkipActive: { label: "巡检见未过期租约安全跳过", kind: "guard" },
  WatchdogSkipBackoff: { label: "巡检见失败未满5分钟退避", kind: "guard" },
  WatchdogExhaustedEscalate: { label: "连续失败满3次停跑并告警", kind: "guard" },
  WatchdogCatchupAcquire: { label: "巡检接管过期或到点任务补跑", kind: "normal" },
  WatchdogFinishRecovery: { label: "巡检补跑完成并释放租约", kind: "normal" },
  Done: { label: "停在安全结束状态", kind: "terminal" },
};

const FORBIDDEN_BUZZWORDS = [
  "赋能", "抓手", "闭环", "颗粒度", "对齐", "心智", "打法", "生态位",
  "降维", "沉淀", "底层逻辑", "组合拳", "赛道", "拉通", "矩阵", "天花板",
  "护城河", "痛点", "痒点", "爽点", "复盘", "发力", "串联", "联动",
  "透传", "倒逼", "提效", "降本", "生态", "链路", "口径", "画像",
  "协同", "范式", "维度", "机制化", "中台", "基建", "心流", "收口",
];

function validActiveActors(v) {
  const actors = ["w1", "w2", "wd"];
  return actors.filter((a) => v.pc[a] === "critical" && v.myExp[a] > v.clock);
}

function hasDualLeaseBug(v) {
  return validActiveActors(v).length > 1;
}

function hasOwnershipBug(v) {
  return validActiveActors(v).some(
    (a) => !v.leaseExists || v.leaseHolder !== v.myTok[a] || v.leaseExp !== v.myExp[a] || v.leaseStatus !== "running",
  );
}

function hasWatchdogOverlapBug(v) {
  return v.pc.wd === "critical" && ["w1", "w2"].some((w) => v.pc[w] === "critical" && v.myExp[w] > v.clock);
}

function hasSwallowedBug(v) {
  return v.wdOutcome === "swallowed_expired";
}

function hasSilentExhaustBug(v) {
  return v.wdOutcome === "exhausted_silent" && !v.alertExhausted;
}

function hasMalformedLeaseBug(v) {
  return v.leaseStatus === "running" && (!v.leaseExists || v.leaseHolder === "none" || v.leaseExp <= 0);
}

function leaseRegionLabel(v) {
  if (hasMalformedLeaseBug(v)) return "异常：运行中租约缺少令牌或到期时间";
  if (hasDualLeaseBug(v)) return "异常：两个执行者同时持有有效租约";
  if (hasOwnershipBug(v)) return "异常：锁记录被覆盖或误删";
  if (v.leaseStatus === "running" && v.leaseExp <= v.clock) return "租约已过期等接管";
  return ENUM_STATE_LABELS.leaseStatus[v.leaseStatus] ?? v.leaseStatus;
}

function workerRegionLabel(v) {
  if (hasDualLeaseBug(v) || hasOwnershipBug(v)) return "异常：并发抢占或迟到误删";
  const states = [v.pc.w1, v.pc.w2];
  if (states.includes("critical")) return "工作实例正在派单执行";
  if (states.includes("releasing")) return "工作实例延迟准备释放锁";
  if (states.includes("checked_free")) return "工作实例误判空闲待写锁";
  if (states.includes("crashed")) return "工作实例执行中途崩溃";
  return "工作实例全部空闲";
}

function watchdogRegionLabel(v) {
  if (hasWatchdogOverlapBug(v)) return "异常：巡检闯入有效租约";
  if (hasSwallowedBug(v)) return "异常：吞掉过期租约";
  if (hasSilentExhaustBug(v)) return "异常：耗尽未告警";
  if (v.pc.wd === "critical") return "巡检正在接管补跑";
  return ENUM_STATE_LABELS.wdOutcome[v.wdOutcome] ?? v.wdOutcome;
}

export function state(v) {
  return {
    "租约记录": leaseRegionLabel(v),
    "派单实例": workerRegionLabel(v),
    "5分钟巡检": watchdogRegionLabel(v),
  };
}

export function group(v) {
  if (
    hasDualLeaseBug(v)
    || hasOwnershipBug(v)
    || hasWatchdogOverlapBug(v)
    || hasSwallowedBug(v)
    || hasSilentExhaustBug(v)
    || hasMalformedLeaseBug(v)
  ) {
    return "风险拦截";
  }
  if (v.pc.wd === "critical") return "补跑恢复";
  if (v.wdOutcome === "skipped_active" || v.wdOutcome === "skipped_backoff") return "巡检退避与跳过";
  if (v.wdOutcome === "exhausted_alerted" || (v.leaseStatus === "succeeded" && v.pc.w1 === "idle" && v.pc.w2 === "idle" && v.pc.wd === "idle")) {
    return "完成或已告警";
  }
  if (v.pc.w1 === "crashed" || v.pc.w2 === "crashed" || v.pc.w1 === "releasing" || v.pc.w2 === "releasing") {
    return "异常挂起";
  }
  if (v.pc.w1 === "critical" || v.pc.w2 === "critical") return "执行中";
  return "空闲等待";
}

export function step(action, from, to) {
  if (action === "WorkerStaleRelease") {
    if (to && from && hasOwnershipBug(to) && !hasOwnershipBug(from)) {
      return "关闭令牌校验后迟到释放误删新锁";
    }
    return ACTION_META.WorkerStaleRelease.label;
  }
  if (action === "WatchdogCatchupAcquire") {
    if (to && to.wdOutcome === "swallowed_expired") {
      return "关闭过期回收后巡检吞掉卡滞租约";
    }
    if (to && hasWatchdogOverlapBug(to)) {
      return "关闭租约检查后巡检闯入执行区";
    }
    return ACTION_META.WatchdogCatchupAcquire.label;
  }
  if (action === "WatchdogExhaustedEscalate") {
    if (to && to.wdOutcome === "exhausted_silent") {
      return "关闭告警后连续失败满3次静默停跑";
    }
    return ACTION_META.WatchdogExhaustedEscalate.label;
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
  lines.push('  state "两个并行视图（派单实例与5分钟巡检）" as all_regions {');

  lines.push('    state "派单实例抢占与释放" as r_worker {');
  lines.push('      state "空闲等待" as w_idle');
  lines.push('      state "正在派单执行" as w_critical');
  lines.push('      state "执行超时待释放" as w_releasing');
  lines.push('      state "中途崩溃挂起" as w_crashed');
  lines.push('      state "误判空闲待写锁" as w_bug_nocas_read');
  lines.push('      state "异常：并发双持有效租约" as w_bug_dual');
  lines.push('      state "异常：迟到释放误删新锁" as w_bug_clobber');
  lines.push("      [*] --> w_idle");
  lines.push("      w_idle --> w_idle: 时间推进到下一检查点");
  lines.push("      w_idle --> w_critical: 原子抢占租约进入派单");
  lines.push("      w_critical --> w_idle: 执行成功并按令牌释放租约");
  lines.push("      w_critical --> w_idle: 执行失败记次数并按令牌释放");
  lines.push("      w_critical --> w_crashed: 中途崩溃留下未释放租约");
  lines.push("      w_critical --> w_releasing: 执行超时后进入延迟释放");
  lines.push("      w_releasing --> w_idle: 迟到释放按令牌防误删");
  lines.push("      w_releasing --> w_bug_clobber: [关闭令牌校验] 关闭令牌校验后迟到释放误删新锁");
  lines.push("      w_idle --> w_bug_nocas_read: [关闭原子抢占] 未加锁先读到空闲状态");
  lines.push("      w_bug_nocas_read --> w_bug_dual: [关闭原子抢占] 无校验覆盖写入租约");
  lines.push("      w_idle --> w_idle: 停在安全结束状态");
  lines.push("    }");

  lines.push("    --");
  lines.push('    state "5分钟巡检观察与补跑" as r_watchdog {');
  lines.push('      state "巡检待检查" as wd_pending');
  lines.push('      state "见有效租约跳过" as wd_skip_active');
  lines.push('      state "退避期内跳过" as wd_skip_backoff');
  lines.push('      state "巡检接管补跑中" as wd_running');
  lines.push('      state "补跑已完成" as wd_done');
  lines.push('      state "连续失败满3次已告警" as wd_exhausted_ok');
  lines.push('      state "异常：巡检闯入有效租约" as wd_bug_overlap');
  lines.push('      state "异常：吞掉过期租约" as wd_bug_swallow');
  lines.push('      state "异常：耗尽未告警" as wd_bug_silent');
  lines.push("      [*] --> wd_pending");
  lines.push("      wd_pending --> wd_skip_active: 巡检见未过期租约安全跳过");
  lines.push("      wd_pending --> wd_skip_backoff: 巡检见失败未满5分钟退避");
  lines.push("      wd_pending --> wd_exhausted_ok: 连续失败满3次停跑并告警");
  lines.push("      wd_pending --> wd_running: 巡检接管过期或到点任务补跑");
  lines.push("      wd_running --> wd_done: 巡检补跑完成并释放租约");
  lines.push("      wd_pending --> wd_bug_overlap: [关闭巡检避让] 关闭租约检查后巡检闯入执行区");
  lines.push("      wd_pending --> wd_bug_swallow: [关闭过期回收] 关闭过期回收后巡检吞掉卡滞租约");
  lines.push("      wd_pending --> wd_bug_silent: [关闭耗尽告警] 关闭告警后连续失败满3次静默停跑");
  lines.push("    }");

  lines.push("  }");
  lines.push("  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834");
  lines.push("  classDef mayBreak fill:#fff3e6,stroke:#e8730c,stroke-width:2.5px,color:#b85a06");
  lines.push("  classDef safe fill:#eef8f2,stroke:#2e8555,stroke-width:1.5px,color:#1b5e3a");
  lines.push("  class w_bug_dual,w_bug_clobber,wd_bug_overlap,wd_bug_swallow,wd_bug_silent breaks");
  lines.push("  class w_bug_nocas_read mayBreak");
  lines.push("  class wd_skip_active,wd_skip_backoff,wd_done,wd_exhausted_ok safe");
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
    clock: 0,
    tokSeq: 0,
    leaseExists: false,
    leaseStatus: "none",
    leaseHolder: "none",
    leaseExp: 0,
    consecFails: 0,
    failedAt: -1,
    lastOkAt: -1,
    pc: { w1: "idle", w2: "idle", wd: "idle" },
    myTok: { w1: "none", w2: "none", wd: "none" },
    myExp: { w1: 0, w2: 0, wd: 0 },
    wdOutcome: "pending",
    alertExhausted: false,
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
    model: "CronLeaseWatchdog",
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
    spec: path.join(dir, "CronLeaseWatchdog.tla"),
    cfg: path.join(dir, "CronLeaseWatchdog.cfg"),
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
    console.error(`[CronLeaseWatchdog/view] 校验失败:\n- ${report.errors.join("\n- ")}`);
    process.exit(1);
  }

  if (opts.mode === "render") {
    process.stdout.write(report.mermaid);
    return;
  }

  if (opts.mode === "write") {
    fs.writeFileSync(opts.out, report.mermaid, "utf8");
    console.log(`[CronLeaseWatchdog/view] 已写入 ${opts.out}`);
    return;
  }

  if (!fs.existsSync(opts.out)) {
    console.error(`[CronLeaseWatchdog/view] 缺少状态图文件: ${opts.out}`);
    process.exit(1);
  }
  const actual = fs.readFileSync(opts.out, "utf8");
  if (actual !== report.mermaid) {
    console.error(`[CronLeaseWatchdog/view] ${opts.out} 与 view.mjs 生成结果不一致，请运行 --write 重新生成`);
    process.exit(1);
  }
  console.log(
    `[CronLeaseWatchdog/view] OK (${report.invariants.length} invariants, ${report.actions.length} actions, ${Object.values(report.enumStates).flat().length} enum values)`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
