# AGENTS.md

仅保留自动门禁未覆盖的边界、本机路径与技能路由；完整门禁清单见 [docs/review/guards-index.md](docs/review/guards-index.md)。

## 1. 权威边界与范围

- **事实源**：Schema、状态机、账本科目、路由与门禁以源码为准；业务底线见 [01-项目意图.md](docs/01-项目意图.md)、[02-调研记录.md](docs/02-调研记录.md)、[07-技术架构与全量Schema终稿.md](docs/07-技术架构与全量Schema终稿.md)。
- **端形态与禁区**：仅做微信小程序、运营 Web 总控台与本机工作站（不做原生 iOS/Android）；`archive/` 只读禁改/禁引用。

## 2. GitHub 协作、验证与合入

- **分支与提交**：从最新 `main` 拉特性分支（`<type>/<short-kebab>`，单 PR 一件事、最小 diff）；commit/PR 标题遵循 Conventional Commits，按 [PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md) 关联 Issue（`Closes #N` / `Refs #N`）；无关老问题不静默修改，真问题查重后建 Issue 跟踪（误报与纯风格 Nit 不建单）。
- **PR 与合入**：未过全量检查先开 Draft PR；详细审查与仲裁规则见 [REVIEW_POLICY.md](.github/REVIEW_POLICY.md) 与 [cloud-dev-workflow.md](docs/review/cloud-dev-workflow.md)。当 3 项远端 `Verify` 全绿且 `github-actions[bot]` `deepseek-*` 对当前 `HEAD` 达 0 introduced blocker（原生 `PASS`/`WARN`，或 `OWNER` `/wxtz-arbitrate` 仲裁通过）时，模型可直接跑 `npm run pr:merge -- <pr>`（默认 Squash，覆盖 [CODEOWNERS](.github/CODEOWNERS)，除非用户要求暂缓）；高危改动按需跑本地 Claude（`--require-claude`）。
- **安全边界**：不自行关闭 PR、不删远端分支、不发 Tag/Release、不改仓库/Ruleset 设置，不对有评审评论的分支强推重写历史；发版前跑 `npm run check:remote-ci`，正式部署统一走 `npm run release:deploy`（禁裸 `tcb deploy`）。
- **E2E 取证**：改 `packages/admin`、`packages/cloud/src/runtime/router.ts` 或核心业务流转时，按 [verify-wxtz](.agents/skills/verify-wxtz/SKILL.md) 实操取证并同步更新 `.agents/skills/verify-wxtz/features/`。

## 3. 本机环境与 HTML 预览

- **Node、云端与浏览器**：Node v22 经 [with-node.sh](scripts/with-node.sh) 调用；云端 Devbox 用 `npm run bootstrap:cloud` 初始化；本机浏览器用 `ego-browser`（首用先跑 `ego-browser skill`）；沙盒受阻时仅对单步申请宿主机权限。新增/移动跨包文件后单测前先跑 `npm run link:workspaces`。
- **HTML 预览**：交付 `design/**`、`docs/**` 下 `.html` 时，确认 `npm run preview:html`（`:3890`）或 `npm run dev`（`:3880`）局域网返回 `200 OK`，回复附文件链接、手机直达 URL（`http://<LAN_IP>:3890/<relPath>`）与总目录（`http://<LAN_IP>:3890/`）。

## 4. 技能路由与冲突裁决

- **`design/*` 默认草稿**：未点名「精修 / 定稿」走 [ux-draft](.agents/skills/ux-draft/SKILL.md)（织女端叠读 [design-copy-rules.md](.agents/rules/design-copy-rules.md)）。
- **精修定稿与生产前端**（点名「精修 / 定稿」或改 `packages/mp-*`、`packages/admin`）：走 [weaver-ux-guard](.agents/skills/weaver-ux-guard/SKILL.md) + [design-copy-rules.md](.agents/rules/design-copy-rules.md)，按需串联触控/动效/无障碍专项技能。
- **规范冲突优先级**：项目规则 > 触控/无障碍专项（Emil / WCAG） > 通用审美（`impeccable`）。
- **日常协作与蓝图**：非平凡任务 `/poteto-mode`，跨包/外部适配器先 `/architect`，改底层公共函数先 `/blast-radius`，合入前 `/interrogate`；蓝图自动推进走 [run-blueprint](.agents/skills/run-blueprint/SKILL.md)（规范见 [docs/blueprints/README.md](docs/blueprints/README.md)）。

## 5. 门禁与形式化验证入口

- **自动化门禁索引**：25+ 项机械约束（环境/版本/契约/Lint/架构/织女端/蓝图/Stitch 领地等，含棘轮上限：单文件 `<= 1050` 行、叙事注释 `<= 31` 行）详见 [docs/review/guards-index.md](docs/review/guards-index.md)，由 `npm run verify`、`npm run verify:fast`、`npm run verify:changed` 及 `.githooks`/CI 强制执行。
- **形式化模型（6 套）**：触及对应源码时同步阅读 `.agents/skills/verify-<slug>-formal/SKILL.md`，并运行 `npm run check:formal-drift` 及对应验证命令：`npm run formal:dispatch-reship`、`npm run formal:order-split-stock`、`npm run formal:payout-settlement`、`npm run formal:cron-lease-watchdog`、`npm run formal:webhook-out-of-order`、`npm run formal:blind-qc-sla`。
