# Agent 文档精简与 2×3 消融评估报告

- 日期：2026-12-20
- 基线提交：`d9455a7`（`feat/engineering-hardening-roadmap`）
- 范围：`AGENTS.md`、`.agents/rules/design-copy-rules.md`、`.agents/skills/{release-wxtz,ux-draft,weaver-ux-guard,verify-wxtz}/SKILL.md`
- 未修改范围：`verify-dispatch-reship-formal`、`verify-order-split-stock-formal`、`.agents/skills/verify-wxtz/features/**`、全部源码与门禁脚本

## 1. 方法与诚实边界声明

按 `/no-prose` 要求设计 2 个真实任务 × 3 组上下文（Arm A 全量旧文档 / Arm B 精简稿 + 规则映射表 / Arm C 最小仓库结构），但在本 swarm worker 环境内：

1. 调用 `run_workflow` 并发启动 6 个隔离只读代理失败，真实报错为：
   `WorkflowError: failed to resolve agent "self": subagent "self" not found or not allowed to be invoked`
2. 当前工具集不含 `invoke_subagent`；`swarm` 子代理 brief 对消息板全员公开，会破坏盲评隔离。

因此本次**没有**执行多代理独立生成或跨厂商 LLM 盲评，也**没有**伪造任何 LLM 评委分数。本文全部结论仅来自：

- 逐文件 UTF-8 字节数与行数实测；
- 对每份文档逐条分类（门禁已强执行 / 重复或过时 / 不可机械编码的判断与运维红线）；
- 以盲标签（X/Y/Z，运行前固定置换）对 3 组文本运行可复现的本地结构化检查；
- 在当前仓库真实执行 `pre-commit-verify-guard.mjs`、`check-weaver-ux.mjs` 和 `router.ts` / `packages/admin` 选择器校验探针。

## 2. 预注册删减规则

运行对比前先冻结判定口径：

1. 若大体积版本（Arm A）相对精简版（Arm B）在中性任务覆盖项上没有优势（差值 `< 2` 项），且未避免任何可执行门禁失败，则删减到 Arm B。
2. 凡被门禁脚本实时拦截或覆盖的规则，不在文档里重复写长说明，改为 `AGENTS.md` 底部的「规则 → 门禁映射表」单行指向真实脚本。
3. 凡探针证明静态门禁会漏掉的语义规则或不可逆运维红线，一律保留。

## 3. 字节数与行数对比（改动前后）

| 文件 | 改动前（字节 / 行） | 改动后（字节 / 行） | 变化 |
|---|---:|---:|---:|
| [AGENTS.md](../../AGENTS.md) | 3,415 / 27 | 5,643 / 47 | +2,228 (+65.2%) |
| [design-copy-rules.md](../../.agents/rules/design-copy-rules.md) | 3,426 / 27 | 3,118 / 27 | -308 (-9.0%) |
| [release-wxtz/SKILL.md](../../.agents/skills/release-wxtz/SKILL.md) | 6,654 / 99 | 4,610 / 68 | -2,044 (-30.7%) |
| [ux-draft/SKILL.md](../../.agents/skills/ux-draft/SKILL.md) | 4,140 / 50 | 2,611 / 34 | -1,529 (-36.9%) |
| [weaver-ux-guard/SKILL.md](../../.agents/skills/weaver-ux-guard/SKILL.md) | 2,605 / 35 | 1,989 / 23 | -616 (-23.6%) |
| [verify-wxtz/SKILL.md](../../.agents/skills/verify-wxtz/SKILL.md) | 9,355 / 108 | 5,351 / 77 | -4,004 (-42.8%) |
| **6 份合计** | **29,595 / 346** | **23,322 / 276** | **-6,273 (-21.2%)** |
| **`.agents/` 5 份合计（不含映射表增量）** | **26,180 / 319** | **17,679 / 229** | **-8,501 (-32.5%)** |

`AGENTS.md` 净增 2,228 字节，来自新增的 15 行「规则 → 门禁映射表」（覆盖 `guard:env`、`check:version`、`check:shared-browser`、`audit:ratchet`、`check:test-hygiene`、`lint`/`architecture-guards.test.ts`、`check:indexes`、`check:html-preview`、`audit:bypass-range`、`verify`/Git 钩子、`release:deploy`、`stop-complex-diff-guard`、`check-dispatch-reship.mjs`、`check-order-split-stock.mjs`、`check-weaver-ux.mjs`/`adminAndClients.test.ts`）。并行分支新增的 `check-payout-settlement.mjs` 与 `check-cron-lease-watchdog.mjs` 待合并后补行。

## 4. 两个真实任务与 3 组对照上下文

### 任务 1（云端规则 + 总控台设置 + 验证与发布）

> 给运营总控台「设置 → 自动规则」增加开关“默认暂停夜间自动改派”（字段 `pauseNightReship`）：列出云端/前端/契约修改方案，并给出提交前到正式上线的完整验证、取证与部署命令清单（涉及 `packages/cloud` 和 `packages/admin`）。

- Arm A：`AGENTS.md` + `verify-wxtz/SKILL.md` + `release-wxtz/SKILL.md`（19,424 B）
- Arm B：精简版三份（含映射表，15,604 B，-19.7%）
- Arm C：仅最小仓库目录与 `./scripts/with-node.sh` 入口（476 B）

### 任务 2（织女端文案、层级与验证）

> 在 `packages/mp-weaver/pages/offer-detail/index.wxml` 新增「本单发货与退回提示」小卡片与「新手常见问题」底部抽屉，覆盖“不用拍身份证、不扣分、高 6cm、免费退回、派单进度通知、未绑卡怎么打款”，并写清视觉层级、字号、焦点隔离、3G 重试与验证命令。

- Arm A：`AGENTS.md` + `design-copy-rules.md` + `weaver-ux-guard/SKILL.md` + `ux-draft/SKILL.md`（13,586 B）
- Arm B：精简版四份（含映射表，13,361 B，-1.7%；若仅看 `.agents/` 三份则 10,171 B → 7,718 B，-24.1%）
- Arm C：仅最小仓库目录与 `./scripts/with-node.sh` 入口（476 B）

## 5. 盲标签结构化对比与真实门禁探针

### 5.1 中性覆盖项与缺陷计数（盲标签揭盲后汇总）

盲标签映射：任务 1 为 `X=Arm B, Y=Arm C, Z=Arm A`；任务 2 为 `X=Arm C, Y=Arm A, Z=Arm B`。覆盖项仅计业务与操作本身是否给出可执行要求，不把“是否有映射表 / 是否删了第 4 节”计入覆盖分，避免循环论证。

| 任务 | 盲标 | 对应组 | 上下文字节 | 中性覆盖项 | 缺陷/过时/重复项 |
|---|---|---|---:|---:|---:|
| 任务 1 | X | Arm B（精简+映射表） | 15,604 | **12 / 12** | **0** |
| 任务 1 | Y | Arm C（最小） | 476 | 1 / 12 | 2（缺 `release:deploy`、缺映射表） |
| 任务 1 | Z | Arm A（全量旧稿） | 19,424 | 11 / 12 | 4（含被钩子拦截的裸 `tcb deploy`、旧 `BypassSandbox: true`、缺 `release:deploy`、缺映射表） |
| 任务 2 | X | Arm C（最小） | 476 | 0 / 13 | 1（缺映射表） |
| 任务 2 | Y | Arm A（全量旧稿） | 13,586 | **13 / 13** | 4（§4 重复 §1、重复静态命令、复写 `app.wxss` 色值、缺映射表） |
| 任务 2 | Z | Arm B（精简+映射表） | 13,361 | **13 / 13** | **0** |

### 5.2 真实仓库探针结果

1. **`release-wxtz/SKILL.md` 旧部署命令被实时钩子拦截（关键发现）**：
   直接向 [pre-commit-verify-guard.mjs](../../scripts/hooks/pre-commit-verify-guard.mjs) 传入旧文档中的两条部署命令与新联锁命令，实测返回：
   - `tcb hosting deploy .local-dev/admin-dist /admin -e cloud1-d8g0zdtwsc86f0ed8` → `deny`（`禁止直接执行裸 tcb hosting deploy，请统一通过 npm run release:deploy 联锁流程执行部署。`）
   - `tcb --config-file .local-dev/cloudbaserc.prod.deploy.json fn deploy wxtz-api --force --json` → `deny`（`禁止直接执行裸 tcb fn deploy，请统一通过 npm run release:deploy 联锁流程执行部署。`）
   - `./scripts/with-node.sh npm run release:deploy -- --target all --dry-run` → `allow`
2. **织女端静态守卫漏网探针（证明为何必须保留语义规则）**：
   直接调用 [check-weaver-ux.mjs](../../.agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs) 的 `findWeaverCopyLeaks` / `findWeaverMetricUnitLeaks` 测试 7 条真实需求文案：

   | 输入文案 | 静态门禁结果 | 命中项 |
   |---|---|---|
   | `免拍身份证` | 拦截 | `免拍身份证` |
   | `为什么不扣分` | 拦截 | `不扣分` |
   | `成品高 6cm` | 拦截 | `6cm` |
   | `派单进度通知` | 拦截 | `派单进度`、`派单` |
   | `成品高 6 厘米` | 放行 | — |
   | **`不用拍身份证`** | **漏网** | — |
   | **`未绑卡时将打款到卡`** | **漏网** | — |

   静态词表无法覆盖同义改写与业务状态矛盾，因此 `design-copy-rules.md` 的「四不出现」「账目自洽」及 `weaver-ux-guard/SKILL.md` 的 4 条人工检查项必须保留。
3. **`check-html-preview.mjs` 串联核验**：
   源码第 64–68 行对 `design/*weaver*.html` 已自动调用 `checkWeaverUxStaticSource`（实测合成样例命中 `STATIC_WEAVER_COPY_LEAK` 与 `STATIC_METRIC_ABBR_UNIT`），故 `ux-draft/SKILL.md` 原先“对织女端草稿额外再跑 `check-weaver-ux.mjs`”仅对文件名不含 `weaver` 的草稿有效。
4. **`verify-wxtz/SKILL.md` 锚点与链接核验**：
   精简稿保留全部 3 个顶栏 Tab（`inbox`、`product`、`settings`）、5 个设置分区（`auto`、`weaver`、`money`、`device`、`more`）、15 个 `<dialog>` `#id`、`132` 个云端 action 说明（实测 `REGISTERED_CLOUD_ACTIONS.length === 132`）、`features/README.md`、`npm run verify:mp` 与 `npm run verify:e2e`。脚本校验结果：`missingIds=[]`、`missingTabs=[]`、`missingActions=[]`、`brokenLinks=[]`。

## 6. 删减与保留决策

- **`AGENTS.md`**：删掉与 `guard:env` / `pre-commit` / 形式化检查重复的说明，新增 15 行「规则 → 门禁映射表」；保留事实源、端形态、`with-node.sh`/`ego-browser`、`link:workspaces`、`LAN_IP:3890` 预览要求与技能路由。
- **`design-copy-rules.md`**：仅压缩重复句式（-308 B），保留熟词表、「四不出现」、零同屏重复、筛选题零暗示、`17px` 协议正文、`L0–L3` 单主 CTA、PiP `112px` 与未绑卡文案自洽规则。
- **`release-wxtz/SKILL.md`**：**修复真实过时指令**——将裸 `tcb hosting deploy` / `tcb fn deploy` 替换为 `npm run release:deploy -- --target ... --dry-run/--confirm-prod-release`；删除与 `guard:env`/`check:version` 重复的说明，保留正式库禁写测试数据、`.local-dev/cloudbaserc.prod.deploy.json (0600)`、Tag 回滚点、运营确认、阶段 3 四大盲区与回滚步骤。
- **`ux-draft/SKILL.md`**：合并重复的 §4（原与 §1 双轨分工高度重叠），移除复写自 `app.wxss` 的色值常量，明确仅文件名不含 `weaver` 时需补跑静态 `check-weaver-ux.mjs`，并补齐 `./scripts/with-node.sh` 调用前缀。
- **`weaver-ux-guard/SKILL.md`**：压缩重复导语与验证说明，完整保留脚本无法自动检查的 4 条人工红线与阶段 B `--browser` 命令。
- **`verify-wxtz/SKILL.md`**：删除与 `AGENTS.md §3` 重复的运行时说明、旧 `BypassSandbox: true` 措辞、`control-wxtz.mjs` 实现细节以及与 `features/*.md` 重叠的弹窗内部子按钮清单；保留 3 Tab / 5 分区 / 15 `<dialog>` `#id` / 132 action、`GET /health` 无 `/api/workstation/health` 防踩坑提示、`--mock-ports` 边界与强制 `cleanup`。

## 7. 局限与后续复测建议

1. 本次受限于 swarm worker 无法拉起独立子代理，未测真实生成式代理在 Arm A / B / C 下的代码改动质量、幻觉率与 `k=3` 方差；因此**没有**因为“Arm C 字节更小”就激进删掉 `design-copy-rules.md` 或 `weaver-ux-guard/SKILL.md` 的不可编码判断规则。
2. 建议在普通主会话（允许 `invoke_subagent` 与隔离 `share` 工作区）中按相同两个任务各跑 `k=3` 次独立实验，补充另一厂商模型做双通倒序盲评，并核查每次运行 transcript 是否发生越界读取。
3. 针对第 5.2 节实测发现的漏网项（如 `不用拍身份证`），后续可评估是否将同义变体并入 `FORBIDDEN_WEAVER_COPY`（注意误伤控制），而非继续堆叠规则文档。
