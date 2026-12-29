---
name: run-blueprint
description: Run a machine-readable blueprint manifest via Antigravity run_workflow (desktop) or scripts/blueprint/cli.py + isolated git worktree + invoke_subagent (Cloud Devbox), with deterministic DAG scheduling, 7 hard brake lines, and independent post-merge verification. Use when the user invokes /run-blueprint or asks to auto-execute a blueprint queue.
---

# 蓝图自动推进流水线（`/run-blueprint`）

使用仓库内置的确定性 Python 调度器自动推进一份已配对机读清单（`docs/blueprints/*.manifest.json`）的蓝图队列，把“查下一步 → 写 prompt → 开独立上下文 → 核验合并”收口成单条流程。本技能支持**双模式**，按当前会话工具能力自动择路：

- **模式 A（桌面端 `run_workflow`）**：当前会话具备 `run_workflow` 工具时，直接执行 `scripts/blueprint/run_blueprint_workflow.py`（支持 `workspace="share"` 与平台级单卡 `with_budget` token 熔断）。
- **模式 B（云端 Devbox CLI 模式）**：当前远程会话无 `run_workflow` 工具或不支持 `workspace="share"` 时，走确定性 CLI `scripts/blueprint/cli.py` + 隔离 `git worktree`（`.local-dev/blueprint-worktrees/`）+ `invoke_subagent`（`self`），复用同一个 `scripts/blueprint/planner.py` 真源（DAG 排班、7 条硬刹车线、SQLite 断点续跑、自有 PR 幂等收尾与独立 GitHub 合入核验完全等价）；多卡无人值守推进建议由用户配合 `/goal` 发起。

## 模式 A：桌面端（具备 `run_workflow`）

1. **确认参数与清单**：
   - 清单路径默认为用户指定的仓库相对路径（例如 `docs/blueprints/bp-08-tail.manifest.json`）。
   - 未明确要求正式修改业务代码前，先以 `dryRun: true` 跑一次只读预检，确认下一张就绪卡、远端无挂起 Open PR 及刹车线状态。
   - 核查本轮参数：`maxCards`（默认沿用清单内 `maxCardsPerRun`，通常 `5`；若用户要求跑完剩余全部必做卡，设为剩余必做卡数，并按各卡 `profile` 预算之和校准 `maxTotalTokens` 与 `maxWallSeconds`）、`maxParallel`（默认 `1` 严格串行）、可选 `onlyCardIds`。
2. **调用 `run_workflow`**：
   - `ScriptPath`：`<repo-root>/scripts/blueprint/run_blueprint_workflow.py`
   - `Cwd`：`<repo-root>`
   - `Args`：`{"manifestPath": "<rel-path>", "dryRun": false, "maxCards": 5, "maxParallel": 1}`
   - 启动后告知实时查看入口（工作流折叠卡片、阶段日志与 `.local-dev/blueprint-runs/<blueprintId>.tsv`），并提醒运行期间保持当前主会话开启且设备不休眠；调用后结束本轮等待后台通知，不要轮询。

## 模式 B：云端 Devbox（无 `run_workflow`，走 `cli.py` + `invoke_subagent`）

1. **干跑预检（零写入，默认先跑）**：
   - 执行 `python3 scripts/blueprint/cli.py plan --manifest <rel-path> --dry-run`（或 `./scripts/with-node.sh npm run blueprint:cloud -- plan --manifest <rel-path> --dry-run`）。
   - 检查返回 JSON 中的 `brake`、`ownedPrs`、`foreignPrs`、`nextWave` 与 `summary`；确认无刹车后再进入正式推进。
2. **正式循环推进（支持串行 `--max-parallel 1` 或多赛道并行 `--max-parallel N` + 隔离 `git worktree`）**：
   - **首轮启动**加 `--new-run`（重置本轮计数并锁定 `initialGrowthStreak`），后续每轮不加 `--new-run`：
     ```bash
     python3 scripts/blueprint/cli.py plan --manifest <rel-path> --new-run --prepare-worktree [--max-parallel N] [--max-cards M] [--only ID1,ID2]
     ```
   - 按返回 JSON 的 `action` 分派：
     - `stop` / `done`：立刻结束循环，向用户汇报 `summary`。
     - `execute_card`（`mode: "fresh"` 或 `"resume_repair"`，单卡模式）：用 `invoke_subagent` 派生 1 个 `TypeName="self"` 子代理（`Model="inherit"`），将 `payload["prompt"]` 原样作为 `Prompt` 传入（已内含隔离 `worktreePath` 与输出 ```` ```json ```` 回执要求）；等待子代理返回通知，严禁轮询。
     - `merge_owned_pr`（单卡模式）：用 `invoke_subagent` 派生 1 个 `TypeName="self"` 子代理执行幂等 `pr:merge` 收尾（`payload["prompt"]`）。
     - `execute_wave`（并行模式 `--max-parallel > 1`）：在**同一次** `invoke_subagent` 调用中为 `payload["waveItems"]` 的每一项并发派生 `TypeName="self"` 子代理（`Model="inherit"`），所有子代理各自在隔离 worktree 中运行；本机 `npm run verify` 与 `npm run pr:merge` 自动经 `<git-common-dir>/wxtz-full-verify.lock` 与 `wxtz-pr-merge.lock` 跨 worktree 串行排队，且云端 prompt 默认携带 `--auto-update-behind`（落后 `main` 时自动 `update-branch` 并等远端 CI + DeepSeek 复评后合入）。等待本波所有子代理全部结束后再拉取最新 `origin/main` 并启动下一波。
   - **独立核验与落盘（绝不跳过）**：每收到一个子代理回复，立刻将其回执传入 `record`（自动以真实 `gh pr view` + `git merge-base --is-ancestor` 校验合并与真实 `changedFiles`，写 SQLite/TSV、判 7 条硬刹车线并清理临时 worktree）：
     ```bash
     python3 scripts/blueprint/cli.py record --manifest <rel-path> --prev-sha <originMainSha> --action-kind <execute|merge> --cleanup-worktree --receipt-file <tmp-or-stdin>
     ```
   - 若 `record` 返回 `brake.stop == true`：立刻停机（等当前波次在途子代理落盘完）并向用户汇报 `summary`；否则回到 `plan`（不带 `--new-run`）推进下一波。
   - 若整轮结束后仍有残留 worktree，可运行 `python3 scripts/blueprint/cli.py cleanup --manifest <rel-path>` 兜底清理。

## 如实汇报与停机续跑分流（双模式共用）

1. **真实状态核对**：汇报前核对 GitHub 真实状态（`gh pr list`、`gh pr view <pr> --json state,files`、`origin/main`），用大白话汇总已合入 PR 编号、短 SHA、净行数、云包实测值、剩余进度及刹车原因。
2. **停机分流**：
   - `HUMAN_GATE_REQUIRED`：主会话独立读源码核实审核意见真伪并给出结论，待人工确认合入并同步 `origin/main` 后再续跑。
   - `CARD_RETRY_EXHAUSTED` / `CLOUD_BUNDLE_HEADROOM_LOW`：先查日志判断是否撞到全局瓶颈（包体余量不足、档位过紧），优先单开前置 PR 解掉瓶颈再续跑。
   - 队列跑完拉取最新 `main` 后，如本地 `verify` 回执与新 `HEAD` 不一致，补跑一次 `./scripts/with-node.sh npm run verify`。

## 关键约束

- 严禁在同一仓库同时在 Mac 与云端 Devbox 双开流水线（避免同卡撞分支与互相触发 `OPEN_PR_EXISTS` 刹车）；跨端统一以 `origin/main` 接力。
- 严禁绕过 `scripts/blueprint/planner.py` 的 7 条硬刹车线、`cli.py record` 的独立 GitHub 复核或现有双审/门禁联锁。
- 流水线规范与字段说明见 [docs/blueprints/README.md](../../../docs/blueprints/README.md) 与 [blueprint-manifest.schema.json](../../../docs/blueprints/blueprint-manifest.schema.json)。
- 运行日志（`.tsv`、`.sqlite`、`.session.json`）与临时 worktree 均落在已忽略的 `.local-dev/` 下，不提交入库。
