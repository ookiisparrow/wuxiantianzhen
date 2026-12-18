# AGENTS.md

仅保留自动门禁（`npm run verify`、[pre-commit](.githooks/pre-commit) 与 [pre-push](.githooks/pre-push)）无法覆盖的边界、本机路径与技能路由。

## 1. 权威边界与范围

- **事实源**：Schema、状态机、账本科目、路由与门禁以源码为准；业务底线、外部平台限制与跨系统约束见 [01-项目意图.md](docs/01-项目意图.md)、[02-调研记录.md](docs/02-调研记录.md)、[07-技术架构与全量Schema终稿.md](docs/07-技术架构与全量Schema终稿.md)。
- **端形态边界**：全平台仅做微信小程序、运营 Web 总控台与本机工作站，不构建原生 iOS/Android 客户端。

## 2. 提交前验证

- **代码门禁**：提交与推送前跑通 `npm run verify`；合入 `main` 走 PR 过远端 CI（[verify.yml](.github/workflows/verify.yml)），发版前跑 `npm run check:remote-ci` 核验目标提交全绿。
- **端到端实操取证**：改动涉及 `packages/admin`、`packages/cloud/src/runtime/router.ts` 或核心业务流转时，按 [verify-wxtz](.agents/skills/verify-wxtz/SKILL.md) 实操取证；接口或选择器变动同步更新 `.agents/skills/verify-wxtz/features/`。

## 3. 本机环境与 HTML 手机预览

- Node v22：`/Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node`；浏览器：`/Users/sparrow/.local/bin/ego-browser`（首次先跑 `/Users/sparrow/.local/bin/ego-browser skill`）。沙盒拦截路径、端口或 Git 锁时，仅对受阻单步申请宿主机权限。
- 新增/移动跨包文件后若单独跑单测，先运行 `npm run link:workspaces`。
- 交付 `design/**`、`docs/**` 下 `.html` 时，确认 `npm run preview:html`（`:3890`）或 `npm run dev`（`:3880`）局域网返回 `200 OK`，回复附文件链接、手机直达 URL（`http://<LAN_IP>:3890/<relPath>`）与总目录（`http://<LAN_IP>:3890/`）。

## 4. 技能路由与冲突裁决

- **`design/*` 默认草稿**：未点名「精修 / 定稿」走 [ux-draft](.agents/skills/ux-draft/SKILL.md)（织女端叠读 [design-copy-rules.md](.agents/rules/design-copy-rules.md)）。
- **精修定稿与生产前端**（点名「精修 / 定稿」或改 `packages/mp-*`、`packages/admin`）：走 [weaver-ux-guard](.agents/skills/weaver-ux-guard/SKILL.md) + [design-copy-rules.md](.agents/rules/design-copy-rules.md)，按需串联触控/动效/无障碍专项技能。
- **规范冲突优先级**：`AGENTS.md` 与项目规则 > 触控/无障碍专项（Emil / WCAG） > 通用审美（`impeccable` / `frontend-design`）。
- **发件 WAL / 撤件 / 自动换快递改动**：修改 [check-dispatch-reship.mjs](scripts/formal/check-dispatch-reship.mjs) 覆盖列表源码时，读 [verify-dispatch-reship-formal](.agents/skills/verify-dispatch-reship-formal/SKILL.md) 并跑 `npm run formal:dispatch-reship`。
- **日常协作**：非平凡任务 `/poteto-mode`，跨包/外部适配器先 `/architect`，多模块合入前 `/interrogate`，改底层公共函数先 `/blast-radius`。

## 5. 规则与强制执行器对照表

已知重复缺陷类均由 `npm run verify` 与远端 CI 自动拦截；已编译期/AST 化的规则不再在正文赘述。

| 规则 / 约束 | 强制执行器（`npm run verify` 自动拦截） |
| :--- | :--- |
| 6 包 DAG、`ego/in-page/` 与 `*.kernel.ts` 边界、`no-discarded-cas`、`no-unapproved-suppression`、`no-raw-innerhtml`、全 6 包生产代码 0 `any` 与无循环依赖 | [wxtz-oxlint-plugin.mjs](scripts/lint/wxtz-oxlint-plugin.mjs) + [.oxlintrc.json](.oxlintrc.json) |
| 能力类型 `DbAdapter` / `TxDbAdapter` / `IndexedFieldFor<C>`：编译期集合文档绑定、事务禁 `find`/`findWhere`、`LEDGER_ENTRIES`/`AUDIT_LOG` 仅追加、仅索引字段查询、重复键元组（`IndexOptionsConflict`）检测 | [db.ts](packages/cloud/src/kit/db.ts) + [indexes.ts](packages/shared/src/indexes.ts) + [ensure-indexes.mjs](scripts/ensure-indexes.mjs) |
| 四端 `CloudContractRegistry` 动作穷举、客户端禁直连 DB、总控台 `SafeHtml` 与 `strictNullChecks` | [cloudContracts.ts](packages/shared/src/contracts/cloudContracts.ts) + [router.ts](packages/cloud/src/runtime/router.ts) + [safeHtml.js](packages/admin/src/safeHtml.js) + [admin/tsconfig.json](packages/admin/tsconfig.json) + [cloud/architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| 纯 `*.kernel.ts`、`ego/in-page` 仅 DOM 编译、`BrowserLockToken` 写锁、`DOUDIAN_API_ENDPOINTS` / `DoudianOutboundOrderId` 及业务码/风控词/URL 唯一真源 | [dispatchReship.kernel.ts](packages/workstation/src/kernel/dispatchReship.kernel.ts) + [tsconfig.inpage.json](packages/workstation/tsconfig.inpage.json) + [browserSession.ts](packages/workstation/src/browserSession.ts) + [endpoints.ts](packages/shared/src/doudian/endpoints.ts) + [orderIdentity.ts](packages/shared/src/doudian/orderIdentity.ts) + [workstation/architecture-guards.test.ts](packages/workstation/src/__tests__/architecture-guards.test.ts) |
| 五定律世界不变量预言机、状态一致性 Fuzz、发件/换快递与拆单库存双 TLA+ 模型零漂移 | [worldInvariants.ts](packages/cloud/src/kit/worldInvariants.ts) + `packages/cloud/src/__tests__/stateful_conformance.test.ts` + [check-dispatch-reship.mjs](scripts/formal/check-dispatch-reship.mjs) + [OrderSplitStock.tla](formal/order-split-stock/OrderSplitStock.tla) + `scripts/formal/check-order-split-stock.mjs` |
| 织女/买家端小程序 100% 递归禁词、英文单位、Emoji、`wx.getLocation` 与 `.wxss` 静态守卫 | [adminAndClients.test.ts](packages/admin/src/__tests__/adminAndClients.test.ts) + [check-weaver-ux.mjs](.agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs) |
| 禁旧环境/AppID/包名与 `archive/` 引用、双 `cloudbaserc` 同步、CST 营业时钟、告警单出口、吞异常/行数棘轮、禁跳过测试与提交/推送 11/11 树哈希回执 | [guard-env.mjs](scripts/guard-env.mjs) + [ratchet.mjs](scripts/audit/ratchet.mjs) + [test-hygiene.mjs](scripts/audit/test-hygiene.mjs) + [business_clock_guard.test.ts](packages/shared/src/__tests__/business_clock_guard.test.ts) + [pre-commit-guard.mjs](scripts/pre-commit-guard.mjs) + [pre-push-guard.mjs](scripts/pre-push-guard.mjs) |
