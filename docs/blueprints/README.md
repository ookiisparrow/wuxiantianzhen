# 蓝图自动推进清单与运行说明

本目录保存蓝图的**机读排班清单**（`*.manifest.json`），与对应中文蓝图（如 [08-模块解耦与局部开发长期蓝图.md](../08-模块解耦与局部开发长期蓝图.md)）配套使用：中文蓝图负责给人和审稿人讲清楚业务与验收背景，清单 JSON 负责给 [planner.py](../../scripts/blueprint/planner.py)、[run_blueprint_workflow.py](../../scripts/blueprint/run_blueprint_workflow.py)（桌面端 `run_workflow`）与 [cli.py](../../scripts/blueprint/cli.py)（云端 Devbox CLI）做确定性排班、并发冲突检查、单卡分级预算和刹车线拦截。

## 1. 启动方式

在 Antigravity 对话里使用 [run-blueprint](../../.agents/skills/run-blueprint/SKILL.md) 技能触发，按环境自动择路：

- **桌面端（支持 `run_workflow`）**：
  - 干跑预检（只校验清单、查远端挂起 PR、输出下一波计划，不改任何文件）：
    `Args: {"manifestPath": "docs/blueprints/bp-08-tail.manifest.json", "dryRun": true}`
  - 正式自动推进（默认 `maxParallel = 1` 严格串行，每张卡在独立 `workspace="share"` 副本中执行）：
    `Args: {"manifestPath": "docs/blueprints/bp-08-tail.manifest.json", "maxCards": 5}`
- **云端 Devbox（无 `run_workflow`，通过 `cli.py` + 隔离 `git worktree` + `invoke_subagent` 驱动，多卡托管推荐配合 `/goal`）**：
  - 干跑预检：`./scripts/with-node.sh npm run blueprint:cloud -- plan --manifest docs/blueprints/bp-10-runtime-cage.manifest.json --dry-run`
  - 正式取卡/取波并准备隔离工作树（默认 `--max-parallel 1`；传 `--max-parallel N` 返回 `execute_wave` 与多条 `waveItems`，`verify` 与 `pr:merge` 自动经 `<git-common-dir>` 跨工作树互斥锁串行，且云端命令带 `--auto-update-behind`）：`./scripts/with-node.sh npm run blueprint:cloud -- plan --manifest <rel-path> --new-run --prepare-worktree [--max-parallel N]`
  - 独立 GitHub 核验落盘并清理工作树：`./scripts/with-node.sh npm run blueprint:cloud -- record --manifest <rel-path> --prev-sha <sha> --cleanup-worktree --receipt-file -`

运行日志（`.tsv`、`.sqlite`、`.session.json`）与临时 worktree 仅写入已忽略的 `.local-dev/`，不污染工作区；合入后的独立 GitHub 复核与状态落盘均在单卡执行之外完成。

## 2. 清单写法、卡片分级与同步规则

- 结构约束见 [blueprint-manifest.schema.json](./blueprint-manifest.schema.json)。
- 每次新增蓝图时，同时新建 `docs/blueprints/<id>.manifest.json`，填写每张卡的 `id`、`mode`（`required`/`optional`）、`status`、`dependsOn`、`touchPaths`、`formalModels`、`localTests`、`branch`、`requiresHumanGate`、`specRef` 与 `acceptanceSummary`。
- 可选卡片扩展字段（v3.1）：
  - `profile`：`light`（20M tokens / 30m，跳过重复 `/architect` 与重型 `/interrogate`）、`standard`（35M / 60m，默认）、`heavy`（50M / 90m，保留全套 `/architect` + `/interrogate` + 形式化验证）。
  - `allowNetGrowth`：布尔值，显式声明本卡允许净增生产代码（不计入 `CONSECUTIVE_NET_LINE_GROWTH` 连续膨胀计数）。
  - `referenceFiles`：只读参考文件列表（仅用于对齐风格，不属于可编辑白名单）。
- 迭代开发期优先用 `./scripts/with-node.sh npm run verify:fast -- <tests>` 快检（`guard:env` + `lint` + `typecheck` + `check:formal-drift` + 指定单测），提交前只跑 1 次全量 `npm run verify`。
- 每张卡在合入前必须在**同一个 PR** 中同步更新中文蓝图验收记录与清单中的卡片 `status: "done"` 及元数据（`prNumber`、`mergedSha`、`netProdLines`、`cloudBundleBytes`）。
- 若某张卡在 `main` 上已独立完成，启动前或收尾时同步把清单内对应卡片标为 `done`（可附 `prNumber` / `mergedSha`）。

## 3. 7 条硬刹车线

任一刹车触发即停机并汇报，绝不静默跳过或硬冲：

| 刹车码 | 默认触发条件 | 恢复方式 |
|---|---|---|
| `OPEN_PR_EXISTS` | 启动前或每轮间发现远端存在未合 Open PR | 先处理并合并/关闭挂起 PR，再重跑流水线 |
| `HUMAN_GATE_REQUIRED` | 卡片设 `requiresHumanGate: true`，或回执为 `needs_human_merge` / `needs_human_decision`（如审核误报假 blocker 或远端清单损坏） | 按汇报链接与 `decisions.tsv` 人工拍板或点合并，再继续跑 |
| `CARD_RETRY_EXHAUSTED` | 同一张卡失败次数达到 `maxAttemptsPerCard`（默认 `2`），含 Preflight 选卡前显式拦截 | 排查最后一次失败分支与 PR 日志，修复或拆分后再续跑 |
| `SCOPE_DRIFT_EXCEEDED` | PR 实际改动了不在 `touchPaths` 且非测试/契约/文档（及声明形式化目录）白名单内的无关生产源码 | 核查越界文件是否需回滚或拆分独立卡片，再继续跑 |
| `CLOUD_BUNDLE_HEADROOM_LOW` | 云函数包体距 `1536 KiB` 上限余量低于 `minCloudBundleHeadroomKiB`（默认 `15 KiB`） | 单开瘦身卡或由维护者调整本轮阈值 |
| `CONSECUTIVE_NET_LINE_GROWTH` | 连续 `maxConsecutiveNetLineGrowth`（默认 `2`）张未标 `allowNetGrowth: true` 的合入卡 `netProdLines > 0` | 人工复核是否存在膨胀趋势，必要时先单开收口卡再续跑 |
| `RUN_CARD_LIMIT_REACHED` | 本轮已合入必做卡数达到 `maxCardsPerRun`（默认 `5`） | 正常收尾，确认汇总后可再次触发下一批 |

## 4. 本地校验

```bash
./scripts/with-node.sh npm run test:blueprint
```
