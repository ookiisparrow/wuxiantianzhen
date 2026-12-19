import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const title = "14天批量结款、核销租约与复式账本状态图";

export const colors = {
  "未建批": "blue",
  "待核销": "orange",
  "核销中": "yellow",
  "退票重结": "purple",
  "作废重开": "teal",
  "完成": "tan",
  "风险拦截": "pink",
};

const INVARIANT_LABELS = {
  TypeOK: {
    label: "字段取值都在允许范围内",
    summary: "批次、租约、包裹、应付余额和账本累计值不会出现非法取值",
  },
  DoubleEntryLedgerBalanced: {
    label: "复式记账借贷相等且余额对账一致",
    summary: "借贷总额始终相等，每位织女应付快照与账本重算结果一致且非负",
  },
  NoDuplicatePayoutPerPackage: {
    label: "每个包裹最多入账打款一次",
    summary: "跨批次和重试下不会重复入账，包裹已结状态与打款记录一一对应",
  },
  NoSupersededLeaseOrVoidedConfirm: {
    label: "过期被接管或已作废批次禁止写入",
    summary: "旧进程被新租约接管或批次作废后无法落账，批次锁与状态一致",
  },
  PartialBouncePreservesUnpaidObligation: {
    label: "部分退票完整保留未付工价与待结资格",
    summary: "被标退票的织女当批零打款，全额应付余额与待结款包裹留待下批重试",
  },
};

const ENUM_STATE_LABELS = {
  activeBatch: {
    none: "无活动批次",
    b1: "批次b1",
    b2: "批次b2",
  },
  lockOwner: {
    none: "批次锁空闲",
    b1: "批次b1持锁",
    b2: "批次b2持锁",
  },
  batchStatus: {
    none: "尚未生成批次",
    exported: "已导出待核销",
    confirming: "核销中",
    paid: "已结清关单",
    voided: "已作废",
  },
  leaseOwner: {
    none: "无租约持有人",
    a1: "管理员进程a1",
    a2: "管理员进程a2",
  },
  itemStatus: {
    absent: "未纳入本批",
    pending: "待打款核销",
    paid: "已打款成功",
    failed: "退票待下批重付",
  },
  pkgStatus: {
    settled_ready: "待结款",
    settled: "已结款",
  },
  pkgSettledBatch: {
    none: "尚未结入批次",
    b1: "已结入b1",
    b2: "已结入b2",
  },
  workerPc: {
    idle: "进程空闲",
    claimed: "进程持租约执行中",
  },
  workerLeaseBatch: {
    none: "未绑定核销批次",
    b1: "正在核销b1",
    b2: "正在核销b2",
  },
};

const ACTION_META = {
  CreateBatch: { label: "生成14天银行打款批次并加锁", kind: "normal" },
  ClaimConfirmLease: { label: "领取5分钟核销租约并登记退票", kind: "guard" },
  WorkerProcessPayee: { label: "逐人登记打款凭证并将包裹标为已结", kind: "normal" },
  WorkerCommitBatch: { label: "全部核销完成后关单并释放批次锁", kind: "normal" },
  WorkerCrashReleaseLease: { label: "中途故障时按租约号安全释放租约", kind: "failure" },
  WorkerStaleReject: { label: "失权旧进程被拒绝并退出", kind: "guard" },
  VoidBatch: { label: "作废未打款的导出或超时滞留批次", kind: "guard" },
  TickClock: { label: "时间推进直到5分钟租约到期", kind: "normal" },
  Done: { label: "全部停在安全终态", kind: "terminal" },
};

const FORBIDDEN_BUZZWORDS = [
  "赋能", "抓手", "闭环", "颗粒度", "对齐", "心智", "打法", "生态位",
  "降维", "沉淀", "底层逻辑", "组合拳", "赛道", "拉通", "矩阵", "天花板",
  "护城河", "痛点", "痒点", "爽点", "复盘", "发力", "串联", "联动",
  "透传", "倒逼", "提效", "降本", "生态", "链路", "口径", "画像",
  "协同", "范式", "维度", "机制化", "中台", "基建", "心流", "收口",
];

function hasLedgerBug(v) {
  return v.ledgerDebitTotal !== v.ledgerCreditTotal || v.ledgerDebitTotal !== 3 + v.payoutBankCredit;
}

function hasDuplicatePayoutBug(v) {
  return Object.values(v.payoutPostCount ?? {}).some((c) => c > 1);
}

function hasLeaseOrVoidBug(v) {
  if (v.staleLeaseViolation) return true;
  const voided = Array.isArray(v.voidedBatches) ? v.voidedBatches : [];
  for (const b of voided) {
    if ((v.payoutLedger?.[`${b},w1`] ?? 0) > 0 || (v.payoutLedger?.[`${b},w2`] ?? 0) > 0) return true;
  }
  return false;
}

function hasBounceBug(v) {
  if (v.batchStatus !== "confirming" && v.batchStatus !== "paid") return false;
  for (const w of ["w1", "w2"]) {
    if (v.itemStatus?.[w] === "failed") {
      if ((v.payoutLedger?.[`${v.activeBatch},${w}`] ?? 0) > 0 || v.pkgStatus?.[w] === "settled") return true;
    }
  }
  return false;
}

function batchRegionLabel(v) {
  if (hasLeaseOrVoidBug(v)) return "异常：过期或已作废批次仍被写入";
  if (hasBounceBug(v)) return "异常：已打款织女被误标退票";
  if (v.batchStatus === "confirming" && v.leaseOwner !== "none" && v.leaseExpiresAt > v.now) return "核销中且租约有效";
  if (v.batchStatus === "confirming" && v.leaseOwner !== "none" && v.leaseExpiresAt <= v.now) return "核销中但租约已过期";
  if (v.batchStatus === "confirming" && v.leaseOwner === "none") return "核销中等待接管或作废";
  return ENUM_STATE_LABELS.batchStatus[v.batchStatus] ?? v.batchStatus;
}

function ledgerRegionLabel(v) {
  if (hasLedgerBug(v)) return "异常：账本借贷不等";
  if (hasDuplicatePayoutBug(v)) return "异常：同一织女重复入账";
  const w1Pay = v.payableBal?.w1 ?? 0;
  const w2Pay = v.payableBal?.w2 ?? 0;
  if (w1Pay === 0 && w2Pay === 0) return "两位织女全额结清";
  if (w1Pay > 0 && w2Pay > 0) return "两位织女待付";
  return "部分已结、仍有退票待下批重付";
}

export function state(v) {
  return {
    "结款批次": batchRegionLabel(v),
    "复式账本": ledgerRegionLabel(v),
  };
}

export function group(v) {
  if (hasLedgerBug(v) || hasDuplicatePayoutBug(v) || hasLeaseOrVoidBug(v) || hasBounceBug(v)) return "风险拦截";
  if (v.lockOwner === "none" && (v.batchStatus === "paid" || v.batchStatus === "voided")) {
    const allZero = (v.payableBal?.w1 ?? 0) === 0 && (v.payableBal?.w2 ?? 0) === 0;
    if (allZero || v.nextBatchNum === 3) return "完成";
    if (v.batchStatus === "voided") return "作废重开";
    return "退票重结";
  }
  if (v.batchStatus === "confirming") return "核销中";
  if (v.batchStatus === "exported") return "待核销";
  return "未建批";
}

export function step(action, _from, to) {
  if (action === "WorkerProcessPayee" && to) {
    if (hasLedgerBug(to)) return "打款记账漏写银行贷方导致借贷不等";
    if (hasDuplicatePayoutBug(to)) return "绕过幂等键导致同一包裹重复打款";
    if (hasLeaseOrVoidBug(to)) return "失权旧进程绕过租约校验继续入账";
  }
  if (action === "ClaimConfirmLease" && to && hasBounceBug(to)) {
    return "接管时漏查凭证误把已打款织女标为退票";
  }
  if (action === "VoidBatch" && to && hasLeaseOrVoidBug(to)) {
    return "漏查打款凭证误作废已有入账的批次";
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

  lines.push('    state "批次生命周期与5分钟核销租约" as r_batch {');
  lines.push('      state "尚未生成批次" as b_none');
  lines.push('      state "已导出待核销" as b_exported');
  lines.push('      state "核销中且租约有效" as b_leased');
  lines.push('      state "核销中但租约已过期" as b_expired');
  lines.push('      state "核销中等待接管或作废" as b_released');
  lines.push('      state "已结清关单" as b_paid');
  lines.push('      state "已作废" as b_voided');
  lines.push('      state "异常：过期或已作废批次仍被写入" as b_bug_lease');
  lines.push('      state "异常：已打款织女被误标退票" as b_bug_bounce');
  lines.push("      [*] --> b_none");
  lines.push("      b_none --> b_exported: 生成14天银行打款批次并加锁");
  lines.push("      b_exported --> b_leased: 领取5分钟核销租约并登记退票");
  lines.push("      b_leased --> b_leased: 逐人登记打款凭证并将包裹标为已结");
  lines.push("      b_leased --> b_paid: 全部核销完成后关单并释放批次锁");
  lines.push("      b_leased --> b_released: 中途故障时按租约号安全释放租约");
  lines.push("      b_leased --> b_expired: 时间推进直到5分钟租约到期");
  lines.push("      b_expired --> b_leased: 领取5分钟核销租约并登记退票");
  lines.push("      b_expired --> b_released: 失权旧进程被拒绝并退出");
  lines.push("      b_released --> b_leased: 领取5分钟核销租约并登记退票");
  lines.push("      b_exported --> b_voided: 作废未打款的导出或超时滞留批次");
  lines.push("      b_expired --> b_voided: 作废未打款的导出或超时滞留批次");
  lines.push("      b_released --> b_voided: 作废未打款的导出或超时滞留批次");
  lines.push("      b_voided --> b_exported: 生成14天银行打款批次并加锁");
  lines.push("      b_paid --> b_exported: 生成14天银行打款批次并加锁");
  lines.push("      b_paid --> b_paid: 全部停在安全终态");
  lines.push("      b_voided --> b_voided: 全部停在安全终态");
  lines.push("      b_expired --> b_bug_lease: [关闭租约校验] 失权旧进程绕过租约校验继续入账");
  lines.push("      b_released --> b_bug_lease: [关闭作废检查] 漏查打款凭证误作废已有入账的批次");
  lines.push("      b_expired --> b_bug_bounce: [关闭退票检查] 接管时漏查凭证误把已打款织女标为退票");
  lines.push("    }");

  lines.push("    --");
  lines.push('    state "复式账本与织女应付余额" as r_ledger {');
  lines.push('      state "两位织女待付" as l_unpaid');
  lines.push('      state "部分已结、仍有退票待下批重付" as l_partial');
  lines.push('      state "两位织女全额结清" as l_settled');
  lines.push('      state "异常：账本借贷不等" as l_bug_unbal');
  lines.push('      state "异常：同一织女重复入账" as l_bug_dup');
  lines.push("      [*] --> l_unpaid");
  lines.push("      l_unpaid --> l_partial: 逐人登记打款凭证并将包裹标为已结");
  lines.push("      l_partial --> l_settled: 逐人登记打款凭证并将包裹标为已结");
  lines.push("      l_unpaid --> l_settled: 逐人登记打款凭证并将包裹标为已结");
  lines.push("      l_unpaid --> l_bug_unbal: [关闭借贷平衡检查] 打款记账漏写银行贷方导致借贷不等");
  lines.push("      l_partial --> l_bug_dup: [关闭幂等键检查] 绕过幂等键导致同一包裹重复打款");
  lines.push("      l_settled --> l_settled: 全部停在安全终态");
  lines.push("    }");

  lines.push("  }");
  lines.push("  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834");
  lines.push("  classDef safe fill:#eef8f2,stroke:#2e8555,stroke-width:1.5px,color:#1b5e3a");
  lines.push("  class b_bug_lease,b_bug_bounce,l_bug_unbal,l_bug_dup breaks");
  lines.push("  class b_paid,b_voided,l_settled safe");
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
    now: 0, nextBatchNum: 1, activeBatch: "none", lockOwner: "none", batchStatus: "none", voidedBatches: [],
    confirmingAt: -1, leaseOwner: "none", leaseOwnerEpoch: 0, leaseEpoch: 0, leaseExpiresAt: -1,
    itemStatus: { w1: "absent", w2: "absent" }, pkgStatus: { w1: "settled_ready", w2: "settled_ready" },
    pkgSettledBatch: { w1: "none", w2: "none" }, payableBal: { w1: 2, w2: 1 }, payoutLedger: {},
    payoutPostCount: { w1: 0, w2: 0 }, payoutDebit: { w1: 0, w2: 0 }, payoutBankCredit: 0,
    ledgerDebitTotal: 3, ledgerCreditTotal: 3, staleLeaseViolation: false,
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
    model: "PayoutSettlement",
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
    spec: path.join(dir, "PayoutSettlement.tla"),
    cfg: path.join(dir, "PayoutSettlement.cfg"),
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
    console.error(`[PayoutSettlement/view] 校验失败:\n- ${report.errors.join("\n- ")}`);
    process.exit(1);
  }
  if (opts.mode === "render") {
    process.stdout.write(report.mermaid);
    return;
  }
  if (opts.mode === "write") {
    fs.writeFileSync(opts.out, report.mermaid, "utf8");
    console.log(`[PayoutSettlement/view] 已写入 ${opts.out}`);
    return;
  }
  if (!fs.existsSync(opts.out)) {
    console.error(`[PayoutSettlement/view] 缺少状态图文件: ${opts.out}`);
    process.exit(1);
  }
  if (fs.readFileSync(opts.out, "utf8") !== report.mermaid) {
    console.error(`[PayoutSettlement/view] ${opts.out} 与 view.mjs 生成结果不一致，请运行 --write 重新生成`);
    process.exit(1);
  }
  console.log(`[PayoutSettlement/view] OK (${report.invariants.length} invariants, ${report.actions.length} actions, ${Object.values(report.enumStates).flat().length} enum values)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
