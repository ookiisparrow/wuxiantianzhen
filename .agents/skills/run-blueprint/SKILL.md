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
   - 核查本轮参数：`maxCards`（默认沿用清单内 `maxCardsPerRun`，通常 `5`）、`maxParallel`（默认 `1` 严格串行）、可选 `onlyCardIds`。
2. **调用 `run_workflow`**：
   - `ScriptPath`：`<repo-root>/scripts/blueprint/run_blueprint_workflow.py`
   - `Cwd`：`<repo-root>`
   - `Args`：`{"manifestPath": "<rel-path>", "dryRun": false, "maxCards": 5, "maxParallel": 1}`
   - `Description`：简短说明本次执行的蓝图 ID 与模式（干跑/正式）。
   - 调用后结束本轮等待后台通知，不要轮询。
3. **如实汇报结果或刹车停机**：
   - 流水线运行结束后，直接用大白话把日志中的汇总发给用户：
     - 本轮已合入的 PR 编号、短 SHA、净行数变化与云函数包体实测值；
     - 当前蓝图清单剩余进度；
     - 若触发任一刹车线（`OPEN_PR_EXISTS`、`HUMAN_GATE_REQUIRED`、`CARD_RETRY_EXHAUSTED`、`SCOPE_DRIFT_EXCEEDED`、`CLOUD_BUNDLE_HEADROOM_LOW`、`CONSECUTIVE_NET_LINE_GROWTH`、`RUN_CARD_LIMIT_REACHED`），给出对应 PR 链接、越界文件或 `decisions.tsv` 反证和下一步处理建议。

## 关键约束

- 严禁绕过 `scripts/blueprint/planner.py` 的 7 条硬刹车线或现有双审/门禁联锁。
- 流水线规范与字段说明见 [docs/blueprints/README.md](../../../docs/blueprints/README.md) 与 [blueprint-manifest.schema.json](../../../docs/blueprints/blueprint-manifest.schema.json)。
- 运行日志落在已忽略的 `.local-dev/blueprint-runs/<blueprintId>.tsv`，不提交入库。
