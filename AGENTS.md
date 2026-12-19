# AGENTS.md

仅保留自动门禁（12 道 `npm run verify`、[pre-commit](.githooks/pre-commit)、[pre-push](.githooks/pre-push)）未覆盖的边界、本机路径与技能路由；所有架构/类型/状态机/形式化约束均由门禁自动执行，此处不复述。

## 1. 权威边界与范围

- **事实源**：Schema、状态机、账本科目、路由与门禁以源码为准；业务底线与跨系统约束见 [01-项目意图.md](docs/01-项目意图.md)、[02-调研记录.md](docs/02-调研记录.md)、[07-技术架构与全量Schema终稿.md](docs/07-技术架构与全量Schema终稿.md)。
- **端形态与只读区**：仅做微信小程序、运营 Web 总控台与本机工作站，不做原生 iOS/Android 客户端；`archive/` 历史目录只读禁止引用或修改。

## 2. 提交前验证

- **代码门禁**：提交/推送前跑通 `npm run verify`（12/12 门禁回执）；合入 `main` 走 PR 过 CI（[verify.yml](.github/workflows/verify.yml)），发版前跑 `npm run check:remote-ci`。
- **E2E 取证**：改 `packages/admin`、`packages/cloud/src/runtime/router.ts` 或核心业务流转时，按 [verify-wxtz](.agents/skills/verify-wxtz/SKILL.md) 实操取证；接口或选择器变动同步更新 `.agents/skills/verify-wxtz/features/`。

## 3. 本机环境与 HTML 预览

- **Node 与浏览器**：Node v22 经 [with-node.sh](scripts/with-node.sh) 调用（`./scripts/with-node.sh ...`）；浏览器用 `ego-browser`（默认 `~/.local/bin/ego-browser` 或 `$EGO_BROWSER_BIN`，首用先跑 `ego-browser skill`）。沙盒拦路径、端口或 Git 锁时，仅对受阻单步申请宿主机权限。
- 新增/移动跨包文件后单独跑单测前，先运行 `npm run link:workspaces`。
- **HTML 预览**：交付 `design/**`、`docs/**` 下 `.html` 时，确认 `npm run preview:html`（`:3890`）或 `npm run dev`（`:3880`）局域网返回 `200 OK`，回复附文件链接、手机直达 URL（`http://<LAN_IP>:3890/<relPath>`）与总目录（`http://<LAN_IP>:3890/`）。

## 4. 技能路由与冲突裁决

- **`design/*` 默认草稿**：未点名「精修 / 定稿」走 [ux-draft](.agents/skills/ux-draft/SKILL.md)（织女端叠读 [design-copy-rules.md](.agents/rules/design-copy-rules.md)）。
- **精修定稿与生产前端**（点名「精修 / 定稿」或改 `packages/mp-*`、`packages/admin`）：走 [weaver-ux-guard](.agents/skills/weaver-ux-guard/SKILL.md) + [design-copy-rules.md](.agents/rules/design-copy-rules.md)，按需串联触控/动效/无障碍专项技能。
- **规范冲突优先级**：项目规则 > 触控/无障碍专项（Emil / WCAG） > 通用审美（`impeccable` / `frontend-design`）。
- **形式化模型（发件 WAL / 撤件 / 自动换快递、合包拆单与现货库存）**：改 [check-dispatch-reship.mjs](scripts/formal/check-dispatch-reship.mjs) 覆盖源码时，读 [verify-dispatch-reship-formal](.agents/skills/verify-dispatch-reship-formal/SKILL.md) 并跑 `npm run formal:dispatch-reship`；改 [check-order-split-stock.mjs](scripts/formal/check-order-split-stock.mjs) 覆盖源码时，读 [verify-order-split-stock-formal](.agents/skills/verify-order-split-stock-formal/SKILL.md) 并跑 `npm run formal:order-split-stock`。
- **日常协作**：非平凡任务 `/poteto-mode`，跨包/外部适配器先 `/architect`，合入前 `/interrogate`，改底层公共函数先 `/blast-radius`。
