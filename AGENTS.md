# AGENTS.md

仅保留自动门禁（`npm run verify` 与 [.githooks/pre-push](.githooks/pre-push)）无法覆盖的边界、本机路径与技能路由。

## 1. 权威边界与范围

- **事实源**：Schema、状态机、账本科目、路由与门禁以源码为准；业务底线、外部平台限制与跨系统约束见 [docs/01-项目意图.md](docs/01-项目意图.md)、[docs/02-调研记录.md](docs/02-调研记录.md)、[docs/07-技术架构与全量Schema终稿.md](docs/07-技术架构与全量Schema终稿.md)。
- **端形态边界**：全平台仅做微信小程序、运营 Web 总控台与本机工作站，不构建原生 iOS/Android 客户端。

## 2. 验证与写验分离

- **代码门禁**：提交前与推送前跑通 `npm run verify`；合入 `main` 走 PR 过远端 GitHub CI（[.github/workflows/verify.yml](.github/workflows/verify.yml)），发版前运行 `npm run check:remote-ci` 核验目标提交远端 CI 全绿。
- **端到端实操取证**：改动涉及 `packages/admin`、`packages/cloud/src/runtime/router.ts` 或核心业务流转时，按 [.agents/skills/verify-wxtz/SKILL.md](.agents/skills/verify-wxtz/SKILL.md) 实操取证；接口或选择器变动时同步更新 `.agents/skills/verify-wxtz/features/`。
- **写验分离**：唯一总进度表为 [ROADMAP.md](ROADMAP.md)，防糊弄与末尾【主线导航】规范遵守 [.agents/rules/solo-workflow.md](.agents/rules/solo-workflow.md)。**开发窗口无权把任务标成已验收。**

## 3. 本机环境与 HTML 手机预览

- Node v22：`/Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node`；浏览器：`/Users/sparrow/.local/bin/ego-browser`（首次操作先跑 `/Users/sparrow/.local/bin/ego-browser skill`）。沙盒拦截路径、端口监听或 Git 锁时，仅对受阻单步申请宿主机权限。
- 新增/移动跨包文件后若单独跑单测，先运行 `npm run link:workspaces`。
- 交付 `design/**`、`docs/**` 下 `.html` 时，确认 `npm run preview:html`（`:3890`）或 `npm run dev`（`:3880`）局域网返回 `200 OK`，回复附文件链接、手机局域网直达 URL（`http://<LAN_IP>:3890/<relPath>`）与总目录（`http://<LAN_IP>:3890/`）。

## 4. 技能路由与冲突裁决

- **`design/*` 默认草稿**：未点名「精修 / 定稿」时走 [.agents/skills/ux-draft/SKILL.md](.agents/skills/ux-draft/SKILL.md)（织女端叠读 [.agents/rules/design-copy-rules.md](.agents/rules/design-copy-rules.md)）。
- **精修定稿与生产前端（点名「精修 / 定稿」或改 `packages/mp-*`、`packages/admin`）**：走 [.agents/skills/weaver-ux-guard/SKILL.md](.agents/skills/weaver-ux-guard/SKILL.md) + [.agents/rules/design-copy-rules.md](.agents/rules/design-copy-rules.md)，按需串联触控/动效/无障碍专项技能。
- **规范冲突优先级**：`AGENTS.md` 与项目规则 > 触控/无障碍专项（Emil / WCAG） > 通用审美（`impeccable` / `frontend-design`）。
- **发件 WAL / 撤件 / 自动换快递改动**：修改 `scripts/formal/check-dispatch-reship.mjs` 覆盖列表源码时，读 [.agents/skills/verify-dispatch-reship-formal/SKILL.md](.agents/skills/verify-dispatch-reship-formal/SKILL.md) 并跑 `npm run formal:dispatch-reship`。
- **日常协作**：非平凡任务 `/poteto-mode`，跨包/外部适配器先 `/architect`，多模块合入前 `/interrogate`，改底层公共函数先 `/blast-radius`。
