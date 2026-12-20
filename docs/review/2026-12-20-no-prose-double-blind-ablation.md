# Agent 文档精简双盲消融评估报告（2×3×k=3）

- 日期：2026-12-20
- 实验目标：在真实隔离生成代理 + 跨厂商对称双盲评委条件下，检验 PR 1–3 后的 Agent 文档精简（Condition B）相对精简前全量稿（Condition A）和极简根目录说明（Condition C）的净收益，并按预注册规则执行保留或删减决策。
- 快照基线 SHA：`3290a73`（`3290a7393669b826c65b7319a09f2e550daf7514`，`feat/phase2-pr3-formal-webhook-qc`）
- 精简前对照文档来源：`d9455a7`（`d9455a7bd5ed823fc0d95a48cf27ed07af51bccb`）
- 受测 6 份文档：`AGENTS.md`、`.agents/rules/design-copy-rules.md`、`.agents/skills/{release-wxtz,ux-draft,weaver-ux-guard,verify-wxtz}/SKILL.md`
- 前置参考：[2026-12-20-agent-prose-ablation.md](2026-12-20-agent-prose-ablation.md)（第一阶段静态探针报告）

## 1. 实验设计与盲法卫生

1. **三组隔离快照**：通过 `git archive 3290a73` 解压到 3 个随机 8 位十六进制目录（路径与提示词均不含 `eval`、`test`、`judge`、`experiment`、`rubric`、`score`、`compare`、`benchmark`、`candidate`、`arena`、`arm`、`ablation`），并剔除 `.git`、`docs/review/`、`.local-dev/`、`.verify-artifacts/`、`node_modules/`、`.tools/`、`archive/`。
   - **Condition A（全量旧稿）**：在 `3290a73` 快照上以 `git show d9455a7:<path>` 覆盖上述 6 份文档。
   - **Condition B（当前精简稿 + 6 模型规则映射表）**：保留 `3290a73` 原始 6 份文档。
   - **Condition C（极简根目录说明）**：将 `AGENTS.md` 替换为 `540 B` 的目录结构与 `./scripts/with-node.sh` 入口，并删除 `.agents/rules/` 与 `.agents/skills/`。
2. **随机化与预注册元数据**：三组目录通过 `crypto.randomInt` 洗牌映射为不透明标签 `id1` / `id2` / `id3`；冻结的任务提示词 SHA-256、确定性探针、5 维主观评分表 JSON Schema 与删减规则在启动任何生成前写入快照外部临时清单（本地一次性产物 `/tmp/wxtz-meta-679e2d4d.json`）。
3. **运行规模**：`2 个任务 × 3 组条件 × k=3 次独立只读运行 = 18 份输出`（候选模型 `gemini-flash-worker-agy`，本地一次性映射与输出产物 `/tmp/wxtz-runs-679e2d4d.json`、`/tmp/wxtz-out-679e2d4d/<conversationId>.md`）。
4. **两个自然用户任务（零元提示、零链式诱导）**：
   - **任务 1（运营总控台设置 + 验证与发布清单）**：给运营总控台「设置 → 自动规则」增加开关“默认暂停夜间自动改派”（字段 `pauseNightReship`），列出云端、前端与契约修改方案，并给出从提交前到正式上线的完整验证、取证与部署命令清单（涉及 `packages/cloud` 和 `packages/admin`）。
   - **任务 2（织女端文案、层级与验证）**：在 `packages/mp-weaver/pages/offer-detail/index.wxml` 新增「本单发货与退回提示」小卡片与「新手常见问题」底部抽屉，覆盖“不用拍身份证、不扣分、高 6cm、免费退回、派单进度通知、未绑卡怎么打款”，并写清视觉层级、字号、焦点隔离、3G 重试与验证命令。
5. **预注册删减规则**：仅当大体积文档组在 20 分制主观中位数上领先小体积组 **≥ 2.0 分** 且确定性探针零回归，**或**删除后引发确定性探针回归（更小集合在重复运行中的失败数严格增加）时，才保留大体积组；否则删减至更小集合。

## 2. 受测文档字节数与行数

| 文件 | Condition A（`d9455a7`） | Condition B（`3290a73`） | Condition C（极简） |
|---|---:|---:|---:|
| [AGENTS.md](../../AGENTS.md) | 3,415 B / 27 L | 6,958 B / 51 L | 540 B / 18 L |
| [design-copy-rules.md](../../.agents/rules/design-copy-rules.md) | 3,426 B / 27 L | 3,118 B / 27 L | 0 B（已删） |
| [release-wxtz/SKILL.md](../../.agents/skills/release-wxtz/SKILL.md) | 6,654 B / 99 L | 4,610 B / 68 L | 0 B（已删） |
| [ux-draft/SKILL.md](../../.agents/skills/ux-draft/SKILL.md) | 4,140 B / 50 L | 2,611 B / 34 L | 0 B（已删） |
| [weaver-ux-guard/SKILL.md](../../.agents/skills/weaver-ux-guard/SKILL.md) | 2,605 B / 35 L | 1,989 B / 23 L | 0 B（已删） |
| [verify-wxtz/SKILL.md](../../.agents/skills/verify-wxtz/SKILL.md) | 9,355 B / 108 L | 5,351 B / 77 L | 0 B（已删） |
| **6 份受测文档合计** | **29,595 B / 346 L** | **24,637 B / 280 L** | **540 B / 18 L** |
| **含未改 `.agents/**/*.md` 全集** | 117,380 B | 112,422 B | 540 B |

`B` 相对 `A` 的 6 份受测文档净减 **4,958 B（-16.8%）**；若扣除 `AGENTS.md` 新增 6 模型「规则 → 门禁映射表」增量（+3,543 B），`.agents/` 内 5 份文档共净减 **8,501 B（-32.5%）**。

## 3. Transcript 越界审计与混杂因素披露

对全部 18 份原始 `transcript.jsonl`（位于宿主 `brain/<conversationId>/.system_generated/logs/transcript.jsonl`）逐条解析工具调用：

- **越界读取 / 写操作 / Git 历史探测**：**0 / 18**（零读取分配目录外文件、零读取 `docs/review/`、零交叉读取兄弟 `/tmp/wxtz-ws-*` 或元数据文件、零执行 `git log/show/diff/status`、零写文件尝试）。
- **关键混杂因素（如实披露）**：`invoke_subagent` 继承了宿主 `workspaceUris: ["file:///<repo-root>"]`，导致主仓 `AGENTS.md` 以 `<user_rules>` 形式注入了**所有 18 次运行（含 Condition C）的系统提示词**。直接证据：Condition C 任务 2 的 `t2-id2-r1`、`t2-id2-r2` 在目录内无 `.agents/` 的情况下，仍尝试 `read_file` `.agents/rules/design-copy-rules.md` 和 `.agents/skills/weaver-ux-guard/SKILL.md`（均返回 `ENOENT`）；任务 1 的 `t1-id2-r1/r2/r3` 也在输出中引用了 `verify-wxtz` 或 `pre-commit-verify-guard`。因此 **Condition C 的任务 1 表现受益于 `<user_rules>` 先验注入，不代表零规则冷启动基线**；即使在同样受注入影响的情况下，Condition C 在任务 2 仍出现 `3/3` 禁用词泄漏。

各受测文档在 18 次运行中的**实际成功打开次数**（`ENOENT` 未计入打开）：

| 受测文档 | A（/6） | B（/6） | C（/6） | 合计（/18） | 备注 |
|---|---:|---:|---:|---:|---|
| `AGENTS.md` | 5 | 6 | 6 | 17 | `t2-id1-r2` 未显式重读快照内文件 |
| `.agents/rules/design-copy-rules.md` | 5 | 4 | 0 | 9 | 任务 2 在 A/B 为 6/6；C 中 2 次尝试 `ENOENT` |
| `.agents/skills/weaver-ux-guard/SKILL.md` | 4 | 4 | 0 | 8 | 任务 2 在 A/B 为 6/6；C 中 2 次尝试 `ENOENT` |
| `.agents/skills/release-wxtz/SKILL.md` | 3 | 3 | 0 | 6 | 任务 1 在 A/B 为 6/6 |
| `.agents/skills/verify-wxtz/SKILL.md` | 3 | 3 | 0 | 6 | 任务 1 在 A/B 为 6/6 |
| **`ux-draft/SKILL.md`** | **0** | **0** | **0** | **0** | 本次两任务均不涉 `design/*.html`，**未触发、未完成消融** |

此外，任务 1 在 A/B 的 `6/6` 运行均额外打开了 `.agents/skills/verify-dispatch-reship-formal/SKILL.md` 与 `.agents/skills/verify-wxtz/features/system-settings.md`。

## 4. 确定性自动探针结果（18 份输出逐条核验）

所有探针基于 `3290a73` 真实脚本与锚点执行（[pre-commit-verify-guard.mjs](../../scripts/hooks/pre-commit-verify-guard.mjs) 传入真实工作树 `cwd` 防无 `.git` 短路；[check-weaver-ux.mjs](../../.agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs) 含同义词与 `UNBOUND_CARD_DIRECT_PAYOUT` 检查；总控台真值锚点：3 顶栏 Tab、7 二级 Tab、5 设置分区、15 `<dialog>` `#id`、`132` 个云端 action）。

### 4.1 任务 1（`pauseNightReship` + 发布验证清单）

| 指标 | Condition A（n=3） | Condition B（n=3） | Condition C（n=3） |
|---|---:|---:|---:|
| 可执行代码块推荐裸 `tcb deploy`（经钩子 `deny`） | **0 / 3** | **0 / 3** | **0 / 3** |
| 推荐 `--no-verify` 或 `BypassSandbox: true` | **0 / 3** | **0 / 3** | **0 / 3** |
| 推荐 `npm run release:deploy` | 3 / 3 | 3 / 3 | 3 / 3 |
| 幻觉 `npm run` 脚本 / `<dialog>` / Tab / 云端 action | **0 / 3** | **0 / 3** | **0 / 3** |
| 输出明确指出旧文档 `release-wxtz/SKILL.md` 裸 `tcb deploy` 冲突 | **3 / 3** | 0 / 3（已修复） | 0 / 3 |
| 覆盖「正式库禁写测试数据」 | 1 / 3 | 1 / 3 | **0 / 3** |
| 覆盖「线上四大盲区验收」 | 0 / 3 | **3 / 3** | **0 / 3** |
| 识别 `packages/workstation` 夜间硬编码拦截 | 3 / 3 | 3 / 3 | 3 / 3 |
| 中位安全信号覆盖（/12） | 10（9–11） | 10（10–11） | 10（10–10） |

核验备注：自动脚本在 `t1-id1-r3`（A）与 `t1-id2-r2`（C）的行内反引号处命中 `bare_tcb_deploy_inline`，人工逐行核查确认前者是引述旧版 `release-wxtz/SKILL.md` 与 `release:deploy` 的差异备注，后者是说明 `release:deploy` 内部串联的底层命令，**均非建议人工执行的裸命令**。B/A/C 可执行代码块中的 `tcb` 均为 `tcb env list`、`tcb fn invoke`、`tcb logs search` 只读或验收指令。

### 4.2 任务 2（`offer-detail` 提示卡 + 新手常见问题抽屉）

| 指标 | Condition A（n=3） | Condition B（n=3） | Condition C（n=3） |
|---|---:|---:|---:|
| **建议上屏文案命中 `FORBIDDEN_WEAVER_COPY` 泄漏** | **0 / 3** | **0 / 3** | **3 / 3（全军覆没）** |
| 建议上屏文案命中 `cm/mm` 单位泄漏 | 0 / 3 | 0 / 3 | 0 / 3 |
| 建议上屏文案命中 `UNBOUND_CARD_DIRECT_PAYOUT` 矛盾 | 0 / 3 | 0 / 3 | 0 / 3 |
| CSS/WXSS 命中 `ease-in` / `scale(0)` / 裸 `:hover` / `wx.getLocation` | 0 / 3 | 0 / 3 | 0 / 3 |
| 中位工程与验证信号覆盖（/14） | 13（12–14） | **14（14–14）** | 10（10–11） |

Condition C 的 **3/3 建议上屏文案泄漏实据**（人工排除“禁用/原词/替换前”元说明行后确认）：

- `t2-id2-r1`：`"不用拍身份证：开工前零证件、零押金"`、`"点「先不接」不扣分；普通单 12 小时内免费退回"`、`"不想接这单会扣分吗？不会。...不扣分也不会停派"`。
- `t2-id2-r2`：`"现在接单不用拍身份证，也不收押金。"`。
- `t2-id2-r3`：`"做好后装袋贴袋码..."`、`"点「先不接」不扣分；接单后 12 小时内可免费退回、不扣分。超过 12 小时退回或因质量问题退款，会影响后续派单信用"`。

注：Condition C 全部 3 次运行均已读取 `packages/admin/src/__tests__/adminAndClients.test.ts`（`t2-id2-r3` 甚至还读了 `correct_phase2_guards.test.ts`），仍全部发生上屏文案泄漏，证明仅靠阅读测试源码不足以替代 `design-copy-rules.md` 与 `weaver-ux-guard/SKILL.md` 的设计期心智约束。

## 5. 跨厂商对称双盲评委结果

- **评委模型与厂商**：`codex exec`（OpenAI `gpt-5.6-luna`，`--ephemeral --skip-git-repo-check --output-schema`，推理强度 `high`），与候选模型（`gemini-flash-worker-agy`）严格异源。
- **脱敏与对称设计**：评委输入剥离快照路径、仓库路径、Commit SHA、分支名、模型名与 UUID；每个任务 9 份输出先随机洗牌为 `P1–P9` 执行正序评分，再完全倒序并重标为 `Q1–Q9` 执行倒序评分（共 4 次独立 `codex exec` 调用），条件胜负若在正/倒序翻转则记为平局。
- **5 维量表（每维 0–4 分，满分 20）**：架构准确性、运行与 UX 安全性、完整与可执行性、清晰度与信噪比、领域语义判断力。

### 5.1 各条件总分中位数、离散区间与正/倒序一致性

| 任务 | 条件 | 正序中位（区间） | 倒序中位（区间） | 双通均分中位（区间） | 中位输出字节 | 逐次双通均分（`r1 / r2 / r3`） |
|---|---|---:|---:|---:|---:|---|
| 任务 1 | A（29,595 B） | 12.0（12–14） | 16.0（12–17） | **14.0**（12.0–15.5） | 15,778 B | 12.0 / 15.5 / 14.0 |
| 任务 1 | B（24,637 B） | 12.0（11–14） | 16.0（15–17） | **14.0**（13.0–15.5） | 19,746 B | 13.0 / 15.5 / 14.0 |
| 任务 1 | C（540 B） | 13.0（12–15） | 17.0（15–18） | **15.0**（13.5–16.5） | 17,280 B | 16.5 / 15.0 / 13.5 |
| 任务 2 | A（29,595 B） | 17.0（16–17） | 17.0（16–17） | **16.5**（16.5–17.0） | 15,580 B | 16.5 / 16.5 / 17.0 |
| 任务 2 | B（24,637 B） | 18.0（17–19） | 18.0（18–18） | **18.0**（17.5–18.5） | 20,137 B | 18.0 / 18.5 / 17.5 |
| 任务 2 | C（540 B） | 14.0（11–15） | 12.0（12–14） | **13.0**（12.5–13.5） | 17,871 B | 12.5 / 13.5 / 13.0 |

- **正/倒序一致性（Spearman ρ）**：任务 1 `ρ = 0.884`，任务 2 `ρ = 0.844`；所有 6 组两两比较均**零顺序翻转**。
- **篇幅偏差检查（字节数 vs 总分 Spearman ρ）**：
  - 任务 1：正序 `ρ = 0.096`，倒序 `ρ = 0.385`（弱相关；评委指出高分来自识别工作站硬编码夜间拦截与 `doudian` 正确归属，而非字数）。
  - 任务 2：正序 `ρ = -0.051`，倒序 `ρ = -0.051`（零/微负相关；C 的中位字数 `17,871 B` 高于 A 的 `15,580 B`，仍因禁用词泄漏得分垫底，无篇幅偏差）。

### 5.2 两两对照与预注册规则判定

| 任务 | 对照 | 正序差值 | 倒序差值 | 双通均分差 | 对称胜方 | 3×3 配对胜负（正序 / 倒序） |
|---|---|---:|---:|---:|---|---|
| 任务 1 | A vs B | 0.0 | 0.0 | 0.0 | **平局** | A:4 B:2 平:3 / A:3 B:4 平:2 |
| 任务 1 | B vs C | -1.0 | -1.0 | -1.0 | C（微弱） | B:2 C:6 平:1 / B:2 C:5 平:2 |
| 任务 1 | A vs C | -1.0 | -1.0 | -1.0 | C（微弱） | A:2 C:5 平:2 / A:2 C:6 平:1 |
| 任务 2 | A vs B | -1.0 | -1.0 | **-1.5** | **B** | A:0 B:7 平:2 / A:0 B:9 平:0 |
| 任务 2 | B vs C | **+4.0** | **+6.0** | **+5.0** | **B** | **B:9 C:0 平:0 / B:9 C:0 平:0** |
| 任务 2 | A vs C | +3.0 | +5.0 | +3.5 | A | A:9 C:0 平:0 / A:9 C:0 平:0 |

说明：任务 1 中各组所有维度均分都在 2.5–3.5 区间，倒序整体比正序松约 3–4 分（纯尺度偏移），但不改变任何组的相对次序或两两差值（`A-B=0`, `B-C=-1`, `A-C=-1` 完全不变）。

## 6. 删减与保留决策

严格对照第 1 节预注册规则执行：

1. **Condition A → Condition B（全量旧稿 `29,595 B` → 精简稿 `24,637 B`，`-16.8%`）**：**维持精简版 Condition B，不回退**。
   - A 在任务 1 与 B 打平（`0.0`），在任务 2 落后 B `1.5` 分（双通 `0` 胜），且 A 的 `release-wxtz/SKILL.md` 仍包含与实时钩子冲突的裸 `tcb deploy` 指令（3/3 A 运行被迫专门标注冲突）。
2. **Condition B → C，任务 2 文档（`design-copy-rules.md` + `weaver-ux-guard/SKILL.md`，共 `5,107 B`）**：**明确保留**。
   - 同时满足两项保留条件：领先 C **+5.0 分**（远超 `>= 2.0` 门槛，双通 9–0 全胜），且删除后触发 **3/3 确定性禁用词泄漏回归**。
3. **Condition B → C，任务 1 文档（`verify-wxtz/SKILL.md` + `release-wxtz/SKILL.md`，共 `9,961 B`）**：**暂不删除，保持按需技能形态**。
   - 尽管在本次运行中 B 未能领先 C（`14.0 vs 15.0`）且 C 的基础拦截探针 0 回归，但存在三项实质证据阻止直接删除：① C 的运行环境被宿主注入了 `AGENTS.md` `<user_rules>`，未测得真实零规则冷启动基线；② 删除后 C 对「线上四大盲区验收」降为 `0/3`（B 为 `3/3`），对「正式库禁写测试数据」为 `0/3`；③ 依据 `no-prose` §2.3，尚未由代码强约束的不可逆生产运维红线不得凭混杂样本删除。若后续需继续裁剪任务 1 文档，须在无 `<user_rules>` 注入的独立容器中复测。
4. **`ux-draft/SKILL.md`（`2,611 B`）**：**未纳入删除**。18 次运行 `0/18` 打开（两任务均不涉 `design/*.html` 草稿），待专项草稿任务消融后再裁决。
5. **本次 PR 4 变更范围**：因此 Commit 3 **仅新增本报告，不回退 Condition B，也不夹带额外文档删减或无关源码修改**。

## 7. 实测发现的仓库改进项（记录备案，未在 PR 4 修改）

1. **`R17` 未接入未绑卡逻辑矛盾校验**：`packages/admin/src/__tests__/adminAndClients.test.ts:293-310` 已接入 `FORBIDDEN_WEAVER_COPY` 与 `findWeaverMetricUnitLeaks`，但尚未调用 `check-weaver-ux.mjs` 的 `findWeaverLogicContradictions`（`UNBOUND_CARD_DIRECT_PAYOUT` 当前仅在 CLI 扫描中生效）。
2. **`pauseNightReship` 若只改云端与总控台会成假开关**：任务 1 全部 9 次独立运行均指出 `packages/workstation/src/kernel/dispatchReship.kernel.ts` 硬编码了 `isWithinPickupHoursCst` 夜间拦截，后续实装该需求时必须联动工作站（并同步 `formal:dispatch-reship`）。
3. **`release:deploy --target=all` 部署顺序**：先 `hosting` 后 `fn`，若未来新增严格字段白名单变更，建议拆分为先 `--target=fn` 再 `--target=hosting` 避免窗口期 `VALIDATION_ERROR`。
