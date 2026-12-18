# AGENTS.md

仅保留自动门禁（`npm run verify`、[.githooks/pre-commit](.githooks/pre-commit) 与 [.githooks/pre-push](.githooks/pre-push)）无法覆盖的边界、本机路径与技能路由。

## 1. 权威边界与范围

- **事实源**：Schema、状态机、账本科目、路由与门禁以源码为准；业务底线、外部平台限制与跨系统约束见 [docs/01-项目意图.md](docs/01-项目意图.md)、[docs/02-调研记录.md](docs/02-调研记录.md)、[docs/07-技术架构与全量Schema终稿.md](docs/07-技术架构与全量Schema终稿.md)。
- **端形态边界**：全平台仅做微信小程序、运营 Web 总控台与本机工作站，不构建原生 iOS/Android 客户端。

## 2. 提交前验证

- **代码门禁**：提交前与推送前跑通 `npm run verify`；合入 `main` 走 PR 过远端 GitHub CI（[.github/workflows/verify.yml](.github/workflows/verify.yml)），发版前运行 `npm run check:remote-ci` 核验目标提交远端 CI 全绿。
- **端到端实操取证**：改动涉及 `packages/admin`、`packages/cloud/src/runtime/router.ts` 或核心业务流转时，按 [.agents/skills/verify-wxtz/SKILL.md](.agents/skills/verify-wxtz/SKILL.md) 实操取证；接口或选择器变动时同步更新 `.agents/skills/verify-wxtz/features/`。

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

## 5. 规则与强制执行器对照表

每条已知重复缺陷类均对应 `npm run verify`（与远端 CI [.github/workflows/verify.yml](.github/workflows/verify.yml)）中的自动门禁；若规则已成架构不可能项，直接删表项不留废话。

| 规则 / 约束 | 强制执行器（`npm run verify` 自动拦截） |
| :--- | :--- |
| 禁旧云环境 ID / 旧 AppID / 旧包名 / `archive/` 写入或引用 / 双 `cloudbaserc` 漂移 | [scripts/guard-env.mjs](scripts/guard-env.mjs) + [packages/cloud/src/__tests__/architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| 云端路由分片双向穷举 + 四端动作名存在性 + `LEDGER_ENTRIES` 仅追加 + 客户端禁直连 DB | [packages/cloud/src/runtime/router.ts](packages/cloud/src/runtime/router.ts) + [packages/cloud/src/__tests__/architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| CAS 返回值必检、告警单出口、开放状态统一登记、CST 营业时钟唯一真源、吞异常与大文件行数棘轮 | [scripts/audit/ratchet.mjs](scripts/audit/ratchet.mjs) + [packages/shared/src/__tests__/business_clock_guard.test.ts](packages/shared/src/__tests__/business_clock_guard.test.ts) + [packages/cloud/src/__tests__/architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| 严禁跳过测试（`skip`/`todo`/`only`）与坏状态写绿测试 | [scripts/audit/test-hygiene.mjs](scripts/audit/test-hygiene.mjs) + [scripts/run-tests.mjs](scripts/run-tests.mjs) |
| 抖店发件/撤件/换快递源码与 TLA+ 模型/常量/突变体/`SKILL.md` 内容哈希零漂移 | [scripts/formal/check-dispatch-reship.mjs](scripts/formal/check-dispatch-reship.mjs) + [packages/cloud/src/__tests__/architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| 工作站写浏览器必持同实例 `BrowserLockToken`、无循环依赖、无 `[0]` 导出轮询兜底 | [packages/workstation/src/browserSession.ts](packages/workstation/src/browserSession.ts) + [packages/workstation/src/__tests__/architecture-guards.test.ts](packages/workstation/src/__tests__/architecture-guards.test.ts) + `.oxlintrc.json` |
| 抖店业务码 6 字段提取唯一真源（禁手写 `[*.code, *.err_no, ...]` / 链式 `??`） | [packages/shared/src/doudian/bizCode.ts](packages/shared/src/doudian/bizCode.ts) + [packages/workstation/src/__tests__/architecture-guards.test.ts](packages/workstation/src/__tests__/architecture-guards.test.ts) |
| 抖店风控/登录失效码表与正则唯一真源 + 三层分类一致性（零历史白名单） | [packages/shared/src/doudian/riskTokens.ts](packages/shared/src/doudian/riskTokens.ts) + [packages/workstation/src/rules/doudianRiskRules.ts](packages/workstation/src/rules/doudianRiskRules.ts) + [packages/workstation/src/__tests__/architecture-guards.test.ts](packages/workstation/src/__tests__/architecture-guards.test.ts) |
| 抖店 `/ffa/` 页面 URL 唯一真源且与 `doudian-locators.json` 强制同步 | [packages/shared/src/doudian/urls.ts](packages/shared/src/doudian/urls.ts) + [packages/workstation/src/__tests__/architecture-guards.test.ts](packages/workstation/src/__tests__/architecture-guards.test.ts) |
| 抖店合成子单号后缀（`_\d+$`）判定与剥离唯一真源 | [packages/shared/src/doudian/orderIdentity.ts](packages/shared/src/doudian/orderIdentity.ts) + [packages/workstation/src/__tests__/architecture-guards.test.ts](packages/workstation/src/__tests__/architecture-guards.test.ts) |
| 本地提交/推送必持 11/11 全绿整树哈希回执 | [scripts/pre-commit-guard.mjs](scripts/pre-commit-guard.mjs) + [scripts/pre-push-guard.mjs](scripts/pre-push-guard.mjs) + [packages/cloud/src/__tests__/solo_workflow_guards.test.ts](packages/cloud/src/__tests__/solo_workflow_guards.test.ts) |
