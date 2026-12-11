# 无限天真织女平台

去中心化云端手工艺工坊：直播间与小程序接收稳定款订单，分散在家的钩织手艺人接单制作并直发买家。

当前处于阶段 0 验证与阶段 1 研发期（个体户主体首发，后续平滑迁移至有限公司），开工前外部闸门见 [docs/05-待办与风险.md](./docs/05-待办与风险.md)。AI 代理规则与门禁详见 [AGENTS.md](./AGENTS.md)。

## 项目文档索引

| 文件 | 内容 |
|---|---|
| [docs/01-项目意图.md](./docs/01-项目意图.md) | 立项背景、目标人群、分期范围与已废弃方案 |
| [docs/02-调研记录.md](./docs/02-调研记录.md) | 抖店、快递100、顺丰、京东与财税合规官方调研记录 |
| [docs/03-项目设计.md](./docs/03-项目设计.md) | 业务流程、规则、数据模型、状态机、账本与 CSV 规范 |
| [docs/04-决策日志.md](./docs/04-决策日志.md) | 关键业务与架构决议台账 |
| [docs/05-待办与风险.md](./docs/05-待办与风险.md) | 开工闸门、待定事项、外部咨询清单与风险登记 |
| [docs/06-人力成本节点台账.md](./docs/06-人力成本节点台账.md) | 人工操作节点与后续自动化演进路径 |
| [docs/07-技术架构与全量Schema终稿.md](./docs/07-技术架构与全量Schema终稿.md) | **唯一研发技术基准**：双端小程序、全量 Schema、状态机、复式账本与六边形端口 |
| [docs/08-织女日常习惯与体验推敲（待讨论）.md](./docs/08-织女日常习惯与体验推敲（待讨论）.md) | 居家织女使用习惯备忘池 |
| [docs/09-研发进度日志.md](./docs/09-研发进度日志.md) | 按日研发交付、验证数据与工作区衔接 |
| [docs/10-抖店人工操作流程与插件傻瓜化SOP.md](./docs/10-抖店人工操作流程与插件傻瓜化SOP.md) | 抖店发件与异常收件箱操作规程 |
| [design/DESIGN.md](./design/DESIGN.md) | 各端当前生效 UI 原型基线索引 |
| `archive/2026-11-22-pre-project/` | 立项前原始存档，只读不改（早期原型位于分支 `legacy-prototype-2026-10`） |

## 仓库结构

| 路径 | 职责 |
|---|---|
| `packages/shared` | 集合 Schema、整数分 `Fen`、状态机、北京时间日历、双桶产能与图解拼装 |
| `packages/cloud` | 复式账本、现货锁、毛线库存、领域服务、六边形端口与 `wxtz-api` 统一路由 |
| `packages/mp-weaver` | 织女端微信小程序（含审核人员隐藏入口） |
| `packages/mp-buyer` | 买家商城微信小程序 |
| `packages/admin` | 运营 Web 总控台（F3-B3 10 页签） |
| `packages/workstation` | 本机运营助手服务（`127.0.0.1:3881`） |
| `scripts/dev-server.ts` | 本地联调与验收共用的唯一服务（种子见 `scripts/dev/seed.ts`） |

## 业务红线

- **资金独立**：全链路金额只用整数分 `Fen`；复式账本不可变，委外工价 `EXP_CRAFT_COST`、材料费 `EXP_MATERIAL_COST` 与运费补贴 `EXP_SHIPPING_PLATFORM` 独立记账，严禁倒扣材料费。
- **状态与边界**：状态变更统一走 `transitionStatus()` 乐观锁；费率、补贴、准入大区、定时任务与支付回调全部服务端收口。
- **真实调研**：外部规则只信官方来源并标证据等级，严禁自买测试或刷单。

## 本地开发

需要 Node 22.9+ 与 `pnpm install`：

```bash
cp .env.example .env.local   # 可选：不填则外部接口走本地模拟
npm run doctor               # 体检 Node、依赖、配置、端口与工具连通性
npm run dev                  # 启动本地联调服务 http://127.0.0.1:3880（总控台 /、控制台 /dev、预览 /preview）
npm run dev:reset            # 清空数据并重灌种子
npm run verify               # 环境隔离 + 全量类型检查 + 索引校验 + HTML预览校验 + 全量测试
```

- 微信开发者工具打开 `packages/mp-weaver` 或 `packages/mp-buyer`，开发版自动连本机服务；`/dev` 支持时间快进；`npm run tunnel` 暴露快递100 沙箱公网回调。
- 部署云函数：`npm run build:cloud` 生成 `dist/cloud/wxtz-api`（部署前确认 `cloudbaserc.json` 环境 ID）。
- 端到端实操验收见 [.agents/skills/verify-wxtz/SKILL.md](./.agents/skills/verify-wxtz/SKILL.md)。
