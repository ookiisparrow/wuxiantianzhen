# AGENTS.md

本文件定义 `wuxiantianzhen` 仓库的全局工程边界、本机运行约束与按需技能路由。任何代理修改代码或文档前必须遵守以下约束。

## 1. 权威边界与主体解耦

- **唯一技术基准**：以 [docs/07-技术架构与全量Schema终稿.md](docs/07-技术架构与全量Schema终稿.md) 为最高优先级技术规范。`archive/` 为只读历史存档，不得参考或修改。
- **终端形态边界**：全平台仅包含织女端微信小程序 `packages/mp-weaver`（内置审核人员隐藏入口）、买家端微信小程序 `packages/mp-buyer` 以及运营 Web 总控台 `packages/admin`，不构建原生 iOS 或 Android 客户端。
- **主体迁移解耦**：阶段 0–1 以个体户主体运行，后续迁移至有限公司。所有集合主键必须使用内部 ID（如 `usr_<id>`、`ord_<id>`、`pkg_<id>`），严禁将微信 `openid` 作为集合主键或外键。

## 2. 提交前验证门禁

- **代码与预览静态门禁**：提交前与推送前必须运行 `npm run verify` 且全绿（由 [scripts/run-verify.mjs](scripts/run-verify.mjs) 串联 11 道门禁：旧环境/`archive/`/双清单隔离 `guard:env`、四端版本号 `check:version`、抖店共享规则同步 `check:shared-browser`、全仓 6 包架构棘轮 `audit:ratchet`、测试卫生 `check:test-hygiene`、形式化模型漂移 `check:formal-drift`、全仓 6 包 `oxlint --type-aware` + `import/no-cycle` `lint`、4 套 `typecheck`、30 集合索引 `check:indexes`、变更 HTML 与织女端静态预览 `check:html-preview` 及禁跳过严格单测 `test`；全绿时自动写入绑定当前提交号、工作区指纹与时间戳的防造假本地回执 `.local-dev/verify-receipt.json`，由 [.githooks/pre-push](.githooks/pre-push) 推前强校）。
- **端到端实操取证**：改动涉及 `packages/admin`、`packages/cloud/src/runtime/router.ts` 或核心业务流转时，必须按 `.agents/skills/verify-wxtz/SKILL.md` 用独立 `--run-id` 启服、跑 `doctor`、留存截图与只读库快照至 `.verify-artifacts/<RUN_ID>/`，并在结束时执行 `cleanup`。接口或页面选择器变动时同步更新 `.agents/skills/verify-wxtz/features/`。
- **一人防糊弄主线推进与写验分离**：严格遵守 [.agents/rules/solo-workflow.md](.agents/rules/solo-workflow.md) 与唯一总进度表 [ROADMAP.md](ROADMAP.md)（严格四态：`待做` / `待验收` / `已验收待上线` / `已上线`；随时以 `npm run project:status` 查真账）。**开发窗口无权把任务标成已验收**；凡落地业务代码、脚本或规则提交，回复末尾必须固定输出【主线导航】及 2～3 个可复制新窗口提示词，其中独立验收提示词固定以 `/blast-radius` 开头、**仅填写客观坐标**（目标提交 SHA、用户原始需求一句话、ROADMAP 编号、相关复现或测试脚本路径），严禁写入本轮自述结论、改动解释或测试结果摘要，并固定要求新窗口只读不改、直查 `git diff` 与全仓真实调用方、核查新增测试是否覆盖真实生产链路、亲手实跑受影响测试并附原始输出与退出码，未运行项标为「未验证」。

## 3. 本机环境与 HTML 手机预览交付

- 本机 Node v22 路径为 `/Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node`；浏览器自动化工具路径为 `/Users/sparrow/.local/bin/ego-browser`（首次操作前运行 `/Users/sparrow/.local/bin/ego-browser skill`）。沙盒拦截上述路径、本地端口监听或 Git 锁写入时，仅对受阻单步申请宿主机权限。
- 新增或移动跨包文件后，先运行 `node scripts/link-workspaces.mjs` 再执行测试。
- **全仓 HTML 手机预览交付**：新增或修改任意 `design/**`、`docs/**` 下的 `.html` 文件时，先跑 `node scripts/check-html-preview.mjs <target>`（织女端同步跑 `check-weaver-ux.mjs`），确认 `npm run preview:html`（`0.0.0.0:3890`，或 `npm run dev` 的 `:3880`）在线且局域网地址返回 `200 OK`，在回复中同时给出文件链接、手机局域网直达 URL（`http://<LAN_IP>:3890/<relPath>`）与总目录（`http://<LAN_IP>:3890/`）。

## 4. 技能路由与规范裁决优先级

- **UI 草稿提案（`design/*` 默认模式）**：新增或迭代原型且未点名「精修 / 定稿」时，仅读取 `.agents/skills/ux-draft/SKILL.md`（涉及织女端同时遵守 `.agents/rules/design-copy-rules.md`），完结前跑毫秒级静态自检，免 `--browser` 矩阵与 `npm test`。
- **精修定稿与生产前端落包（点名「精修 / 定稿」或修改 `packages/mp-*`、`packages/admin`）**：读取 `.agents/skills/weaver-ux-guard/SKILL.md` 与 `.agents/rules/design-copy-rules.md`，按需串联 `mobile-native`、`gestures`、`emil-design-eng`、`choreograph`、`better-ui`、`better-accessibility`、`break-ui`，完结前实跑 `node .agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs <target> --browser`。
- **规范冲突裁决优先级**：`AGENTS.md` 与项目规范（`design-copy-rules.md` / `ux-draft` / `weaver-ux-guard`） > 专项触控与无障碍约束（Emil / WCAG） > 通用视觉审美建议（`impeccable` / `frontend-design`）。
- **抖店发件 WAL / 退单撤件 / 自动换快递形式化验证**：修改 `dispatchWalReconciler.ts`、`egoCdpDriver.ts`、`dispatchWriter.ts`、`stateStore.ts`、`autopilotEngine.ts`、`reshipAndReset.ts`、`logisticsSync.ts`、`dispatchQueue.ts`、`douyinCsv.ts`（退单分支）、`buyerMall.ts`（`confirmDouyinPickupCancelled`）或 `admin.ts` 相关路由时，按 `.agents/skills/verify-dispatch-reship-formal/SKILL.md` 同步核对并运行 `npm run formal:dispatch-reship`。
- **日常研发协作**：遵循已安装的全局 `pstack` 工作流（非平凡任务用 `/poteto-mode`，跨包/外部适配器设计先 `/architect`，多模块合入前 `/interrogate`，改底层公共函数先 `/blast-radius`）。

## 5. 规则与强制执行器对照表

每条工程红线均对应 `npm run verify` 内的自动校验器；人工新增规则若尚无机器执行器，必须在同一改动中以最高可行层级（架构 → 类型 → 静态/单测门禁）固化。

| 规则 / 约束 | 强制执行器（`npm run verify` 内自动拦截） |
| :--- | :--- |
| `archive/` 只读且全仓零引用 | [scripts/guard-env.mjs](scripts/guard-env.mjs)（`npm run guard:env`） |
| 禁旧云环境 ID / 旧 AppID / 旧包名前缀 / 硬编码 `localDev.enabled: true` | [scripts/guard-env.mjs](scripts/guard-env.mjs)（`npm run guard:env`） |
| `cloudbaserc.json` 与 `cloudbaserc.prod.json` 及 5 个 SCF 定时触发器完全对齐 | [scripts/guard-env.mjs](scripts/guard-env.mjs) + [packages/cloud/src/main.ts](packages/cloud/src/main.ts) + [architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| 严禁微信 `openid`/`unionid` 作为集合主键或 `UserDoc` 外的外键 | [architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| 云端 `routes/*.ts` 与 `router.ts` 分片表双向穷举 + 四端调用动作存在性 | [packages/cloud/src/runtime/router.ts](packages/cloud/src/runtime/router.ts)（`defineActionChunk` 编译期类型）+ [architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| 服务层零横向互引、全仓 6 包零循环依赖（含静态与动态 `import()`，防拆文件循环旁路）、工作站禁引 `@wxtz/cloud`、禁高危/传染许可证依赖 | `.oxlintrc.json`（`import/no-cycle`）+ [modularity.test.ts](packages/cloud/src/__tests__/modularity.test.ts) + [architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| CAS 返回值必检、告警单出口（`postAlertWebhook` + `formatAlertWebhookRequest` 精确路径白名单，含 `.mts`/`.cjs`）、开放状态统一登记（含筛选变量）、CST 营业时钟唯一真源 | [scripts/audit/ratchet.mjs](scripts/audit/ratchet.mjs) + [architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) + [business_clock_guard.test.ts](packages/shared/src/__tests__/business_clock_guard.test.ts) |
| 全仓 6 包吞异常计数（正则安全 JS/TS 词法器防致盲；含 `catch { return; }`、`void e`、静默赋值、嵌套对象/TS 泛型回退、`.then(_, onRejected)`、模板内联脚本及 1 对 1 真实日历期满豁免 `@wxtz-allow-swallow`）与大文件行数只降不升（非白名单上限 1200 行，含 `console.js`） | [scripts/audit/js-lexer.mjs](scripts/audit/js-lexer.mjs) + [scripts/audit/ratchet.mjs](scripts/audit/ratchet.mjs) + [ratchet-baseline.json](scripts/audit/ratchet-baseline.json)（`npm run audit:ratchet`）+ [architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| 工作站全量浏览器写方法动态必持非可选 `BrowserLockToken`（白名单只读法）、`BrowserSession` 实例绑定令牌归属与单实例约束、风控正则单一真源（含 `new RegExp` 与 `drivers/*.ts`）、全量 `ego/*.ts` 注入脚本与模板零 `wxtz` 隐身痕迹 | [browserSession.ts](packages/workstation/src/browserSession.ts)（`tsc` + `WeakMap` 归属）+ [architecture-guards.test.ts](packages/workstation/src/__tests__/architecture-guards.test.ts) + [wave2_stealth_footprint.test.ts](packages/workstation/src/__tests__/wave2_stealth_footprint.test.ts) |
| 抖店共享规则三端同步与四端版本号一致 | [scripts/sync-shared-browser.mjs](scripts/sync-shared-browser.mjs) + [scripts/bump-version.mjs](scripts/bump-version.mjs) |
| 全仓 6 包悬空/误用 Promise 与 4 套 TypeScript 类型门禁 | `.oxlintrc.json`（`npm run lint`）+ `npm run typecheck` |
| 30 集合数据库索引完整性 | [scripts/ensure-indexes.mjs](scripts/ensure-indexes.mjs)（`npm run check:indexes`） |
| 织女端禁用词/英文单位单一真源与 `design/**`/`docs/**` HTML 手机预览规范 | [check-weaver-ux.mjs](.agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs) + [scripts/check-html-preview.mjs](scripts/check-html-preview.mjs) + [adminAndClients.test.ts](packages/admin/src/__tests__/adminAndClients.test.ts) |
| `verify-wxtz` 选择器/Tab/Action 与真实代码同步及文档本地链接有效 | [architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| 严禁 `__tests__/**`（含递归子目录）出现 `test`/`it`/`describe`/`suite` `.skip`/`.todo`/`.only`、命名导入 `skip`/`only`、任意上下文形参 `.skip()`、逐用例零断言或 `[FIXTURE/现状]`/`[BLOCKED_EXTERNAL]` 假绿测试（未修缺陷复现统一放 `__repro__/`） | [scripts/audit/js-lexer.mjs](scripts/audit/js-lexer.mjs) + [scripts/audit/test-hygiene.mjs](scripts/audit/test-hygiene.mjs)（`npm run check:test-hygiene`）+ [scripts/run-tests.mjs](scripts/run-tests.mjs)（`npm run test` 运行时拦截 `suite.skip`/子测试 `# SKIP`/`only` 诊断）+ [architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| 抖店发件/撤件/换快递形式化模型与全量源码（含 `fulfillment.ts`/`bookingOutcome.ts`/`csvHotFolder.ts`/`extractors.ts` 及全部新拆传递子模块）、`DispatchReship.{tla,cfg}`/全部 5 突变体防篡改、`AUTO_RESHIP_MAX_COUNT` 与 `reshipCount' = 1` 校验、`SKILL.md` 锚定 `SYNC_COMMIT` 及真实祖先校验（漂移或空配置必退出 1） | [scripts/formal/check-dispatch-reship.mjs](scripts/formal/check-dispatch-reship.mjs)（`npm run check:formal-drift` + `npm run formal:dispatch-reship`）+ [architecture-guards.test.ts](packages/cloud/src/__tests__/architecture-guards.test.ts) |
| 唯一总进度表 `ROADMAP.md` 严格四态与已验收/已上线提交号真实祖先校验、`npm run verify` 防造假回执、`.githooks/pre-push` 防推坏代码锁与 `subagent-*/swarm/*` 安全分支清理 | [scripts/verify-receipt.mjs](scripts/verify-receipt.mjs) + [scripts/run-verify.mjs](scripts/run-verify.mjs) + [scripts/project-status.mjs](scripts/project-status.mjs) + [scripts/pre-push-guard.mjs](scripts/pre-push-guard.mjs) + [scripts/clean-merged-branches.mjs](scripts/clean-merged-branches.mjs) + [solo_workflow_guards.test.ts](packages/cloud/src/__tests__/solo_workflow_guards.test.ts) |
