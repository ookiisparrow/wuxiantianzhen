# AGENTS.md

仅保留自动门禁（`npm run verify`、[pre-commit](.githooks/pre-commit)、[pre-push](.githooks/pre-push)）未覆盖边界、本机路径与路由。

## 1. 权威边界与范围

- **事实源**：Schema、状态机、账本科目、路由与门禁以源码为准；业务底线、外部平台限制与跨系统约束见 [01-项目意图.md](docs/01-项目意图.md)、[02-调研记录.md](docs/02-调研记录.md)、[07-技术架构与全量Schema终稿.md](docs/07-技术架构与全量Schema终稿.md)。
- **端形态边界**：仅做微信小程序、运营 Web 总控台与本机工作站，不构建原生 iOS/Android 客户端。

## 2. 提交前验证

- **代码门禁**：提交/推送前跑通 `npm run verify`；合入 `main` 走 PR 过 CI（[verify.yml](.github/workflows/verify.yml)），发版前跑 `npm run check:remote-ci`。
- **E2E 取证**：改 `packages/admin`、`packages/cloud/src/runtime/router.ts` 或核心业务流转时，按 [verify-wxtz](.agents/skills/verify-wxtz/SKILL.md) 实操取证；接口或选择器变动同步更新 `.agents/skills/verify-wxtz/features/`。

## 3. 本机环境与 HTML 手机预览

- **Node 与浏览器**：Node v22 经 [with-node.sh](scripts/with-node.sh) 调用（`./scripts/with-node.sh ...`）；浏览器用 `ego-browser`（默认 `~/.local/bin/ego-browser` 或环境变量 `EGO_BROWSER_BIN`，首用先跑 `ego-browser skill`）。沙盒拦截路径、端口或 Git 锁时，仅对受阻单步申请宿主机权限。
- 新增/移动跨包文件后单独跑单测前，先运行 `npm run link:workspaces`。
- **HTML 预览**：交付 `design/**`、`docs/**` 下 `.html` 时，确认 `npm run preview:html`（`:3890`）或 `npm run dev`（`:3880`）局域网返回 `200 OK`，回复附文件链接、手机直达 URL（`http://<LAN_IP>:3890/<relPath>`）与总目录（`http://<LAN_IP>:3890/`）。

## 4. 技能路由与冲突裁决

- **`design/*` 默认草稿**：未点名「精修 / 定稿」走 [ux-draft](.agents/skills/ux-draft/SKILL.md)（织女端叠读 [design-copy-rules.md](.agents/rules/design-copy-rules.md)）。
- **精修定稿与生产前端**（点名「精修 / 定稿」或改 `packages/mp-*`、`packages/admin`）：走 [weaver-ux-guard](.agents/skills/weaver-ux-guard/SKILL.md) + [design-copy-rules.md](.agents/rules/design-copy-rules.md)，按需串联触控/动效/无障碍专项技能。
- **规范冲突优先级**：项目规则 > 触控/无障碍专项（Emil / WCAG） > 通用审美（`impeccable` / `frontend-design`）。
- **发件 WAL / 撤件 / 自动换快递**：改 [check-dispatch-reship.mjs](scripts/formal/check-dispatch-reship.mjs) 覆盖源码时，读 [verify-dispatch-reship-formal](.agents/skills/verify-dispatch-reship-formal/SKILL.md) 并跑 `npm run formal:dispatch-reship`。
- **日常协作**：非平凡任务 `/poteto-mode`，跨包/外部适配器先 `/architect`，合入前 `/interrogate`，改底层公共函数先 `/blast-radius`。

## 5. 规则与强制执行器对照表

| 规则 / 约束 | 强制执行器 / 入口 |
| :--- | :--- |
| 6 包 DAG、`ego/in-page/` 与 `*.kernel.ts` 边界、`no-discarded-cas`、`no-unapproved-suppression`、`no-raw-innerhtml`、全 6 包收紧 `wxtz/no-empty-catch`、0 `any` 与无环 | [wxtz-oxlint-plugin.mjs](scripts/lint/wxtz-oxlint-plugin.mjs) + [.oxlintrc.json](.oxlintrc.json) |
| `DbAdapter` / `TxDbAdapter` / `IndexedFieldFor<C>`：文档绑定、事务禁全表查、账本/审计仅追加、仅索引查询与重复键元组检测 | [db.ts](packages/cloud/src/kit/db.ts) + [indexes.ts](packages/shared/src/indexes.ts) + [ensure-indexes.mjs](scripts/ensure-indexes.mjs) |
| `CloudContractRegistry` 穷举、客户端禁直连 DB、总控台 `SafeHtml` 与 `strictNullChecks` | [cloudContracts.ts](packages/shared/src/contracts/cloudContracts.ts) + [router.ts](packages/cloud/src/runtime/router.ts) + [safeHtml.js](packages/admin/src/safeHtml.js) + [admin/tsconfig.json](packages/admin/tsconfig.json) + [cloud/architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| `clientPrimitives.ts` 四端同步（`admin`、`workstation` in-page、`mp-weaver`、`mp-buyer`）、纯 `*.kernel.ts`、`ego/in-page` 仅 DOM、`BrowserLockToken` 与抖店业务码/风控词/URL 真源 | [clientPrimitives.ts](packages/shared/src/clientPrimitives.ts) + [sync-shared-browser.mjs](scripts/sync-shared-browser.mjs) + [dispatchReship.kernel.ts](packages/workstation/src/kernel/dispatchReship.kernel.ts) + [tsconfig.inpage.json](packages/workstation/tsconfig.inpage.json) + [browserSession.ts](packages/workstation/src/browserSession.ts) + [endpoints.ts](packages/shared/src/doudian/endpoints.ts) + [orderIdentity.ts](packages/shared/src/doudian/orderIdentity.ts) + [workstation/architecture-guards.test.ts](packages/workstation/src/__tests__/architecture-guards.test.ts) |
| 五定律不变量、状态 Fuzz 与发件/换快递、拆单库存双 TLA+ 零漂移 | [worldInvariants.ts](packages/cloud/src/kit/worldInvariants.ts) + `packages/cloud/src/__tests__/stateful_conformance.test.ts` + [check-dispatch-reship.mjs](scripts/formal/check-dispatch-reship.mjs) + [OrderSplitStock.tla](formal/order-split-stock/OrderSplitStock.tla) + `scripts/formal/check-order-split-stock.mjs` |
| 织女/买家端递归禁词、英文单位、Emoji、`wx.getLocation` 与 `.wxss` 守卫 | [adminAndClients.test.ts](packages/admin/src/__tests__/adminAndClients.test.ts) + [check-weaver-ux.mjs](.agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs) |
| 全 6 包全局 `<= 1,200` 行（`0` 神文件豁免）、`0` 硬编码 `+8h` CST 偏移、`swallowedErrors` 收紧、禁旧环境/`archive/`、双 `cloudbaserc` 同步、告警单出口、禁跳测与 11/11 树哈希回执 | [guard-env.mjs](scripts/guard-env.mjs) + [ratchet.mjs](scripts/audit/ratchet.mjs) + [test-hygiene.mjs](scripts/audit/test-hygiene.mjs) + [business_clock_guard.test.ts](packages/shared/src/__tests__/business_clock_guard.test.ts) + [pre-commit-guard.mjs](scripts/pre-commit-guard.mjs) + [pre-push-guard.mjs](scripts/pre-push-guard.mjs) |
| Node v22 统一入口（`WXTZ_NODE_BIN` -> 最新 `pi-node` -> `PATH`） | [with-node.sh](scripts/with-node.sh) + [.agents/hooks.json](.agents/hooks.json) |
