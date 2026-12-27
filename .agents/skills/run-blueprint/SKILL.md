---
name: run-blueprint
description: Run a machine-readable blueprint manifest via Antigravity run_workflow with isolated share worktrees, deterministic DAG scheduling, 7 hard brake lines, and independent post-merge verification. Use when the user invokes /run-blueprint or asks to auto-execute a blueprint queue.
---

# 蓝图自动推进流水线（`/run-blueprint`）

使用仓库内置的确定性 Python 调度器与 Antigravity `run_workflow` 工具自动推进一份已配对机读清单（`docs/blueprints/*.manifest.json`）的蓝图队列，把“查下一步 → 写 prompt → 开新会话 → 核验合并”收口成单条命令。

## 执行步骤

1. **确认参数与清单**：
   - 清单路径默认为用户指定的仓库相对路径（例如 `docs/blueprints/bp-08-tail.manifest.json`）。
   - 未明确要求正式修改业务代码前，先以 `dryRun: true` 跑一次只读预检，确认下一张就绪卡、远端无挂起 Open PR 及刹车线状态。
   - 核查本轮参数：`maxCards`（默认沿用清单内 `maxCardsPerRun`，通常 `5`；若用户要求跑完剩余全部必做卡，设为剩余必做卡数，并按各卡 `profile` 预算之和校准 `maxTotalTokens` 与 `maxWallSeconds`）、`maxParallel`（默认 `1` 严格串行）、可选 `onlyCardIds`。
2. **调用 `run_workflow`**：
   - `ScriptPath`：`<repo-root>/scripts/blueprint/run_blueprint_workflow.py`
   - `Cwd`：`<repo-root>`
   - `Args`：`{"manifestPath": "<rel-path>", "dryRun": false, "maxCards": 5, "maxParallel": 1}`
   - `Description`：简短说明本次执行的蓝图 ID 与模式（干跑/正式）。
   - 启动后在回复里顺手告知实时查看入口（工作流折叠卡片、阶段日志与 `.local-dev/blueprint-runs/<blueprintId>.tsv`），并提醒运行期间保持当前主会话开启且设备不休眠；调用后结束本轮等待后台通知，不要轮询。
3. **如实汇报结果或刹车停机**：
   - 汇报前必须以 GitHub 真实状态（`gh pr list`、`gh pr view <pr> --json state,files`、`origin/main`）交叉核对工作流汇总，不单信脚本汇总文本。
   - 流水线运行结束后，直接用大白话把核实后的汇总发给用户：
     - 本轮已合入的 PR 编号、短 SHA、净行数变化与云函数包体实测值；
     - 当前蓝图清单剩余进度；
     - 若触发任一刹车线（`OPEN_PR_EXISTS`、`HUMAN_GATE_REQUIRED`、`CARD_RETRY_EXHAUSTED`、`SCOPE_DRIFT_EXCEEDED`、`CLOUD_BUNDLE_HEADROOM_LOW`、`CONSECUTIVE_NET_LINE_GROWTH`、`RUN_CARD_LIMIT_REACHED`），给出对应 PR 链接、越界文件或 `decisions.tsv` 反证和下一步处理建议。
4. **停机核验与续跑分流**：
   - `HUMAN_GATE_REQUIRED`：由主会话独立读源码核实审核意见真伪并给出明确结论，请用户拍板合并；用户确认合入后，先执行 `git pull --ff-only origin main` 并确认远端 0 个 Open PR 再续跑。
   - `CARD_RETRY_EXHAUSTED` / `CLOUD_BUNDLE_HEADROOM_LOW`：先查子代理日志判断是否撞到单卡无法自解的全局瓶颈（如包体余量不足、档位过紧），优先在主会话单开前置 PR 解掉瓶颈并合入，再续跑队列。
   - 队列跑完拉取最新 `main` 后，如本地 `verify` 回执与新 `HEAD` 不一致，补跑一次 `./scripts/with-node.sh npm run verify` 刷新干净工作区回执。

## 关键约束

- 严禁在同一仓库同时在 Mac 与云端 Devbox 双开流水线（避免同卡撞分支与互相触发 `OPEN_PR_EXISTS` 刹车）；跨端统一以 `origin/main` 接力。
- 严禁绕过 `scripts/blueprint/planner.py` 的 7 条硬刹车线或现有双审/门禁联锁。
- 流水线规范与字段说明见 [docs/blueprints/README.md](../../../docs/blueprints/README.md) 与 [blueprint-manifest.schema.json](../../../docs/blueprints/blueprint-manifest.schema.json)。
- 运行日志落在已忽略的 `.local-dev/blueprint-runs/<blueprintId>.tsv`，不提交入库。
