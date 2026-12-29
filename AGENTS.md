# AGENTS.md

仅保留自动门禁未覆盖的边界、本机路径、技能路由与规则映射表；可机械校验的约束均由下方门禁强制执行。

## 1. 权威边界与范围

- **事实源**：Schema、状态机、账本科目、路由与门禁以源码为准；业务底线见 [01-项目意图.md](docs/01-项目意图.md)、[02-调研记录.md](docs/02-调研记录.md)、[07-技术架构与全量Schema终稿.md](docs/07-技术架构与全量Schema终稿.md)。
- **端形态**：仅做微信小程序、运营 Web 总控台与本机工作站，不做原生 iOS/Android 客户端。

## 2. GitHub 协作、验证与取证

- **分支与提交**：从最新 `main` 拉特性分支（`<type>/<short-kebab>`，单 PR 只做一件事、保持最小 diff）；commit 与 PR 标题遵循 Conventional Commits（`feat:`/`fix:`/`refactor:`/`docs:`/`test:`/`chore:`）；发现无关老问题不静默修改，查重后建跟踪 Issue 并记入 PR 说明。
- **PR 与合入（单人 + 大模型）**：按 [PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md) 填写并关联 Issue（`Closes #N` / `Refs #N`）；未过全量检查先开 Draft PR，检查全绿再转 Ready，合入 `main` 走 PR 过 CI（[verify.yml](.github/workflows/verify.yml)，普通 PR 跑 SANY + AST 形式化侧车漂移校验，触及 `formal/**`、`scripts/formal/**` 或 `verify.yml` 时加跑全套 6 模型 TLC，每日凌晨由 [nightly-deep.yml](.github/workflows/nightly-deep.yml) 全量深检）并统一经 `npm run pr:merge -- <pr>`（[pr-merge.mjs](scripts/pr-merge.mjs)，默认 Squash and merge 并沿用 PR 标题）执行。本地 `npm run review:ai` 与外部大模型审 PR 统一遵循 [REVIEW_POLICY.md](.github/REVIEW_POLICY.md)。
- **审批与安全边界**：PR 通过全部 3 项远端 `Verify` 检查、且远端 `github-actions[bot]` `deepseek-*` 评论（[ai-review.yml](.github/workflows/ai-review.yml) 以受信任 `workflow_run` `Verify: [requested]` 零串行并行检出默认分支做只读 diff 并显式回写 `HEAD` Check Run）对当前 `HEAD` 达 0 introduced blocker（原生 `PASS`/`WARN`，或仓库 `OWNER` 发送 `/wxtz-arbitrate` 绑定 40 位 `head_sha`、`F-<8hex>` 与真实 commit 树证据零重跑仲裁后的 `PASS_WITH_ARBITRATION`，无截断、分片完整）时，模型可直接运行 `npm run pr:merge -- <pr>` 合入（覆盖 [CODEOWNERS](.github/CODEOWNERS) 路径，除非用户明确交代不合并）；本机 macOS 与云端 Devbox 规则统一，本地 Claude 审查（`npm run review:ai -- --base origin/main --model claude-sonnet-5-5 --no-fallback`）改为高危改动按需加跑（`--require-claude` 强检，且已有匹配 `HEAD` 的 `block` 回执仍会拦停；`npm run pr:merge:cloud` 保留兼容别名，详见 [REVIEW_POLICY.md](.github/REVIEW_POLICY.md) 与 [cloud-dev-workflow.md](docs/review/cloud-dev-workflow.md)）。未满足审查门禁或被明确要求暂缓时只推送并更新 PR。**不自行关闭 PR、不删远端分支、不发 Tag/Release、不改 GitHub 仓库/Ruleset 设置**，也禁止对已有评审评论的分支强推重写历史；发版前跑 `npm run check:remote-ci`。
- **非阻断问题与 Issue 建单边界**：验证中发现的真实无关老问题（如测试/仿真漂移）及双审中核实为真的非阻断 `warning`（非误报、非纯风格 Nit），模型可直接先查 Open Issue 去重再创建 GitHub Issue 跟踪，并把 `#编号` 记入 PR 说明/评论或交付汇报（与 [REVIEW_POLICY.md](.github/REVIEW_POLICY.md)、[decisions-tsv-archiving-guide.md](docs/review/decisions-tsv-archiving-guide.md) 对齐）；分片误报与纯风格建议不建 Issue。
- **E2E 取证**：改 `packages/admin`、`packages/cloud/src/runtime/router.ts` 或核心业务流转时，按 [verify-wxtz](.agents/skills/verify-wxtz/SKILL.md) 实操取证；接口或选择器变动同步更新 `.agents/skills/verify-wxtz/features/`。

## 3. 本机环境与 HTML 预览

- **Node、云端初始化与浏览器**：Node v22 经 [with-node.sh](scripts/with-node.sh) 调用（`./scripts/with-node.sh ...`）；云端 Devbox 经 [environment.json](.agents/environment.json) 与 `npm run bootstrap:cloud`（[bootstrap-cloud-dev.mjs](scripts/bootstrap-cloud-dev.mjs)）自动完成浅克隆补全、依赖软链、`.githooks` 与 TLA+ 工具链初始化（详见 [cloud-dev-workflow.md](docs/review/cloud-dev-workflow.md)）；本机浏览器用 `ego-browser`（默认 `~/.local/bin/ego-browser` 或 `$EGO_BROWSER_BIN`，首用先跑 `ego-browser skill`）。沙盒拦路径、端口或 Git 锁时，仅对受阻单步申请宿主机权限。
- 新增/移动跨包文件后单独跑单测前，先运行 `npm run link:workspaces`。
- **HTML 预览**：交付 `design/**`、`docs/**` 下 `.html` 时，确认 `npm run preview:html`（`:3890`）或 `npm run dev`（`:3880`）局域网返回 `200 OK`，回复附文件链接、手机直达 URL（`http://<LAN_IP>:3890/<relPath>`）与总目录（`http://<LAN_IP>:3890/`）。

## 4. 技能路由与冲突裁决

- **`design/*` 默认草稿**：未点名「精修 / 定稿」走 [ux-draft](.agents/skills/ux-draft/SKILL.md)（织女端叠读 [design-copy-rules.md](.agents/rules/design-copy-rules.md)）。
- **精修定稿与生产前端**（点名「精修 / 定稿」或改 `packages/mp-*`、`packages/admin`）：走 [weaver-ux-guard](.agents/skills/weaver-ux-guard/SKILL.md) + [design-copy-rules.md](.agents/rules/design-copy-rules.md)，按需串联触控/动效/无障碍专项技能。
- **规范冲突优先级**：项目规则 > 触控/无障碍专项（Emil / WCAG） > 通用审美（`impeccable` / `frontend-design`）。
- **形式化变更**：触及下表形式化覆盖源码时，同步阅读对应技能并跑 `npm run formal:*`。
- **日常协作**：非平凡任务 `/poteto-mode`，跨包/外部适配器先 `/architect`，合入前 `/interrogate`，改底层公共函数先 `/blast-radius`。
- **蓝图自动推进**：按机读清单串行/受控并行推进蓝图队列并执行 7 条硬刹车线走 [run-blueprint](.agents/skills/run-blueprint/SKILL.md)（清单规范见 [docs/blueprints/README.md](docs/blueprints/README.md)）。

## 5. 规则 → 门禁映射表

| 核心约束 | 强制执行入口 |
|---|---|
| `archive/` 只读禁改/禁引用；禁用旧环境 ID；敏感文件禁入库 | `npm run guard:env`（[guard-env.mjs](scripts/guard-env.mjs)） |
| 跨端版本号与 `CHANGELOG.md` 同步 | `npm run check:version`（[bump-version.mjs](scripts/bump-version.mjs)） |
| 跨版本接口契约只增不删（兼容窗口禁删 Action/输入字段或收窄枚举，TS7 133/133 响应字段全覆盖对账、禁必选变可选与开放字典逃逸） | `npm run check:contract-compat`（[check-contract-compat.mjs](scripts/check-contract-compat.mjs)，纳入 `verify` / `verify:fast`） |
| 抖店规则与 CSV 解析三端同源 | `npm run check:shared-browser`（[sync-shared-browser.mjs](scripts/sync-shared-browser.mjs)） |
| 吞错计数、单文件 `<= 1200` 行、叙事注释 `<= 39` 行、R6 禁用类 | `npm run audit:ratchet`（[ratchet.mjs](scripts/audit/ratchet.mjs)） |
| 禁跳过/弱化/现状固化测试与无 CI 分档裸墙钟超时断言 | `npm run check:test-hygiene`（[test-hygiene.mjs](scripts/audit/test-hygiene.mjs)） |
| 禁 `as any`/循环依赖/丢弃基础与包装 CAS/路由 `DbAdapter` 越界直连 DB/Admin `index.html` 内联事件与外链脚本/账本非仅追加/客户端直连 DB/工作站与共享包生产零外部 npm 依赖/坏链接/高危依赖/未注册云端 action | `npm run lint`（[.oxlintrc.json](.oxlintrc.json)、[wxtz-oxlint-plugin.mjs](scripts/lint/wxtz-oxlint-plugin.mjs)、[ts7-semantic-guards.mjs](scripts/lint/ts7-semantic-guards.mjs)）、`npm run test`（[architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts)、[edgePackSchema.ts](packages/shared/src/doudian/edgePackSchema.ts)） |
| 云库集合索引与防冲突 | `npm run check:indexes`（[ensure-indexes.mjs](scripts/ensure-indexes.mjs)） |
| HTML 预览视口 / 触控 / 手机去壳 / `design/*weaver*.html` 静态检查 | `npm run check:html-preview`（[check-html-preview.mjs](scripts/check-html-preview.mjs)） |
| 门禁防绕过负向回归 | `npm run audit:bypass-range`（[bypass-range.mjs](scripts/audit/bypass-range.mjs)） |
| 14 道门禁全绿回执、无状态按变更分档秒级快检（禁伪造回执）、禁 `--no-verify`、禁直推 `main` 与禁 `gh pr merge --admin` | `npm run verify`（[run-verify.mjs](scripts/run-verify.mjs)）、`npm run verify:changed`（[verify-changed.mjs](scripts/verify-changed.mjs)）、`npm run verify:fast`（[run-verify-fast.mjs](scripts/run-verify-fast.mjs)）、[.githooks/pre-commit](.githooks/pre-commit)、[.githooks/pre-push](.githooks/pre-push)（[pre-push-guard.mjs](scripts/pre-push-guard.mjs)）、[pre-commit-verify-guard.mjs](scripts/hooks/pre-commit-verify-guard.mjs) |
| 形式化验证 JDK 与 `tla2tools.jar` 单一真源定位（兼容 macOS `.tools/formal/jdk` 与多 worktree） | [java-locator.mjs](scripts/formal/java-locator.mjs)、[bootstrap-cloud-dev.mjs](scripts/bootstrap-cloud-dev.mjs)、[cloud_dev_bootstrap.test.mjs](scripts/audit/__tests__/cloud_dev_bootstrap.test.mjs) |
| 堆叠/普通 PR 防冲突推送联锁、PR 按路径触发重型 TLC 与每日夜间深检 | [.githooks/pre-push](.githooks/pre-push)（[pre-push-guard.mjs](scripts/pre-push-guard.mjs)）、`npm run check:remote-ci`（[check-remote-ci.mjs](scripts/check-remote-ci.mjs)）、[verify.yml](.github/workflows/verify.yml)、[nightly-deep.yml](.github/workflows/nightly-deep.yml)、[ci_workflow_guards.test.ts](packages/cloud/src/__tests__/ci_workflow_guards.test.ts)、[correct_phase2_guards.test.ts](packages/cloud/src/__tests__/correct_phase2_guards.test.ts) |
| PR 标题 Conventional Commits 与模板必填章节校验 | `npm run check:pr-metadata`（[check-pr-metadata.mjs](scripts/check-pr-metadata.mjs)、[verify.yml](.github/workflows/verify.yml)） |
| 词法器支持 `U+2028`/`U+2029`/`\r` 行终止符与设备会话单一真源解析 | `npm run test`（[js-lexer.mjs](scripts/audit/js-lexer.mjs)、[architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts)） |
| 正式部署联锁与禁裸 `tcb deploy` | `npm run release:deploy`（[release-deploy.mjs](scripts/release-deploy.mjs)）、[pre-commit-verify-guard.mjs](scripts/hooks/pre-commit-verify-guard.mjs) |
| 复杂改动停止前复核、AI 审查受信任 `workflow_run: [Verify, requested]` 并行隔离、锁文件/生成产物排除、确定性 `findingId` 与单分片瞬态重试 | [stop-complex-diff-guard.mjs](scripts/hooks/stop-complex-diff-guard.mjs)、[ai-review.yml](.github/workflows/ai-review.yml)、`npm run review:ai`（[ai-review-gate.mjs](scripts/ai-review-gate.mjs)、[ci-ai-review.mjs](scripts/ci-ai-review.mjs)、[REVIEW_POLICY.md](.github/REVIEW_POLICY.md)） |
| 远端 `Verify` + DeepSeek 零 blocker / `OWNER` `/wxtz-arbitrate` 证据仲裁直合联锁（本地 Claude 按需 `--require-claude`）与禁裸 `gh pr merge` | `npm run pr:merge`（[pr-merge.mjs](scripts/pr-merge.mjs)）、[pre-commit-verify-guard.mjs](scripts/hooks/pre-commit-verify-guard.mjs)、[ai-review-receipt.mjs](scripts/ai-review-receipt.mjs)、[REVIEW_POLICY.md](.github/REVIEW_POLICY.md) |
| 发件 WAL × 撤件 × 自动换快递模型同步 | `npm run check:formal-drift`、`npm run formal:dispatch-reship`（[check-dispatch-reship.mjs](scripts/formal/check-dispatch-reship.mjs)、[verify-dispatch-reship-formal](.agents/skills/verify-dispatch-reship-formal/SKILL.md)） |
| 毒丸隔离 × 合包拆单 × 现货库存模型同步 | `npm run check:formal-drift`、`npm run formal:order-split-stock`（[check-order-split-stock.mjs](scripts/formal/check-order-split-stock.mjs)、[verify-order-split-stock-formal](.agents/skills/verify-order-split-stock-formal/SKILL.md)） |
| 14 天网银结款 × 5 分钟核销租约 × 退票复式账本模型同步 | `npm run check:formal-drift`、`npm run formal:payout-settlement`（[check-payout-settlement.mjs](scripts/formal/check-payout-settlement.mjs)、[verify-payout-settlement-formal](.agents/skills/verify-payout-settlement-formal/SKILL.md)） |
| 派单定时任务租约 × 5 分钟巡检补跑竞态模型同步 | `npm run check:formal-drift`、`npm run formal:cron-lease-watchdog`（[check-cron-lease-watchdog.mjs](scripts/formal/check-cron-lease-watchdog.mjs)、[verify-cron-lease-watchdog-formal](.agents/skills/verify-cron-lease-watchdog-formal/SKILL.md)） |
| 微信支付/快递100 乱序重放 × `_rN`/taskId 世代围栏 × 终态单调模型同步 | `npm run check:formal-drift`、`npm run formal:webhook-out-of-order`（[check-webhook-out-of-order.mjs](scripts/formal/check-webhook-out-of-order.mjs)、[verify-webhook-out-of-order-formal](.agents/skills/verify-webhook-out-of-order-formal/SKILL.md)） |
| 成品盲审质检 × 防自审隔离 × SLA 告警不自动通过 × CAS 与取消竞态模型同步 | `npm run check:formal-drift`、`npm run formal:blind-qc-sla`（[check-blind-qc-sla.mjs](scripts/formal/check-blind-qc-sla.mjs)、[verify-blind-qc-sla-formal](.agents/skills/verify-blind-qc-sla-formal/SKILL.md)） |
| 织女端禁用词、矛盾话术、`cm/mm`、`ease-in`、`scale(0)`、裸 `:hover`、禁 `wx.getLocation` | [check-weaver-ux.mjs](.agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs)、[adminAndClients.test.ts](packages/admin/src/__tests__/adminAndClients.test.ts) |
| 售后拆包/预派单拆出唯一入口、CAS 禁丢 `upd.doc` 旧快照回传与跨渠道退单/重售隔离 | `npm run test`（[architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts)、[correct_aftersale_reversal_invariants.test.ts](packages/cloud/src/__tests__/correct_aftersale_reversal_invariants.test.ts)） |
| 云函数 V8 模块语法权威、未知语法禁删与跨脚本模块说明符同源扫描 | `npm run test`（[correct_phase2_guards.test.ts](packages/cloud/src/__tests__/correct_phase2_guards.test.ts)、[pr31_build_cloud_scanner.test.ts](packages/cloud/src/__tests__/pr31_build_cloud_scanner.test.ts)、[architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts)）、`npm run build:cloud`（[build-cloud.mjs](scripts/build-cloud.mjs)、[js-lexer.mjs](scripts/audit/js-lexer.mjs)） |
| 蓝图机读清单 DAG 无环校验、冲突隔离选卡、形式化模型覆盖同步、Preflight 第 0 秒 `gh auth status` 探针、单入口 `./scripts/with-node.sh gh`、云端 CLI + 隔离 worktree 驱动、终卡收尾与 SQLite/TSV 保留及 7 条硬刹车线 | `npm run test:blueprint`（[planner.py](scripts/blueprint/planner.py)、[run_blueprint_workflow.py](scripts/blueprint/run_blueprint_workflow.py)、[cli.py](scripts/blueprint/cli.py)、[test_planner.py](scripts/blueprint/test_planner.py)、[test_cli.py](scripts/blueprint/test_cli.py)、[with-node.sh](scripts/with-node.sh)、[blueprint-manifest.schema.json](docs/blueprints/blueprint-manifest.schema.json)） |
| Stitch Loop 物理领地硬隔离（`Territory S` 白名单禁 `index.html`/`f3b3Core.js`/`120000` 软链、缺失 patch 本地 blob 回退或 fail-closed、Gate 0 秒拒、禁改基线测试/抑制符、`yield-to-primary` fail-closed、人类误用 `stitch/*` 仅禁合入不关单删分支、越界自动关单删分支且保留 `stitch/pr-assets`、双 Token 隔离、蓝图同波绕行与后端洞察转瘦身卡） | [stitch-territory.json](scripts/stitch-territory.json)、[check-stitch-territory.mjs](scripts/check-stitch-territory.mjs)、[stitch-auto-merge.mjs](scripts/stitch-auto-merge.mjs)、[stitch-intake-insights.mjs](scripts/stitch-intake-insights.mjs)、[stitch_territory_hard_wall.test.mjs](scripts/audit/__tests__/stitch_territory_hard_wall.test.mjs) |
