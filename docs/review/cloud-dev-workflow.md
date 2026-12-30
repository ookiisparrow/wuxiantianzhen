# 云端 Devbox 开发与合入操作手册

本文档定义 `wuxiantianzhen` 在 Antigravity 云端 Devbox（Ubuntu 24.04）上的标准开发、12 道门禁、6 套 TLA+ 形式化校验与远端 DeepSeek 单审直合流程，与 [AGENTS.md](../../AGENTS.md) 和 [REVIEW_POLICY.md](../../.github/REVIEW_POLICY.md) 保持单一真源对齐。

## 1. 冷启动与环境体检

新开云端会话时，VM 通过 `.agents/environment.json` 自动执行 [`scripts/bootstrap-cloud-dev.mjs`](../../scripts/bootstrap-cloud-dev.mjs)（`--non-interactive`），按顺序幂等完成：

1. 校验 Node `>= 22.9.0` 与 `pnpm` 就绪。
2. 检测浅克隆（`git rev-parse --is-shallow-repository`），若为浅克隆自动执行 `git fetch --unshallow origin`（确保 TLA+ 历史 `SYNC_COMMIT` 祖先校验通过）。
3. 执行 `pnpm install --frozen-lockfile` 与 `npm run link:workspaces`。
4. 执行 `npm run hooks:install` 激活 `.githooks/pre-commit` 与 `.githooks/pre-push`。
5. 校验 `Java >= 11` 与 pinned `.tools/formal/tla2tools.jar`（`v1.7.4` SHA-256），缺失时自动拉取校验。

手动复检或修复命令：

```bash
./scripts/with-node.sh npm run bootstrap:cloud:check   # 只读检查（不修改环境）
./scripts/with-node.sh npm run bootstrap:cloud         # 幂等修复全部前置项
./scripts/with-node.sh npm run doctor                  # 综合体检（云端自动跳过 macOS 微信开发者工具）
```

## 2. 日常提交、12 道门禁与 TLA+ 形式化校验

```bash
# 1) 从最新 main 拉特性分支
git checkout main && git pull --ff-only origin main
git checkout -b <type>/<short-kebab> main

# 2) 运行全部 12 道门禁并写入 .local-dev/verify-receipt.json
./scripts/with-node.sh npm run verify

# 3) 提交与推送（.githooks/pre-commit 与 pre-push 自动校验回执，禁 --no-verify，禁直推 main）
git add -A
git commit -m "<type>(<scope>): <summary>"
git push -u origin <type>/<short-kebab>
```

触及形式化覆盖源码时，运行对应模型（或全量 6 套主模型 + 29 个 mutant）：

```bash
./scripts/with-node.sh npm run formal:dispatch-reship
./scripts/with-node.sh npm run formal:order-split-stock
./scripts/with-node.sh npm run formal:payout-settlement
./scripts/with-node.sh npm run formal:cron-lease-watchdog
./scripts/with-node.sh npm run formal:webhook-out-of-order
./scripts/with-node.sh npm run formal:blind-qc-sla
```

若本 PR 推进了 `scripts/formal/` 中的 `SYNC_COMMIT`，[`scripts/pr-merge.mjs`](../../scripts/pr-merge.mjs) 会自动强制 `--merge`（禁止 Squash）以保留 `git merge-base --is-ancestor` 祖先链。

可选的远端 CI 同源扩展预检：

```bash
./scripts/with-node.sh npm run build:admin
./scripts/with-node.sh npm run build:cloud && ./scripts/with-node.sh npm run smoke:cloud
./scripts/with-node.sh npm run test:fuzz
./scripts/with-node.sh npm run sim:soak
./scripts/with-node.sh npm run check:remote-ci
```

## 3. PR 审查与合入（远端 Verify + DeepSeek，本机按额度三档加跑 Claude）

远端默认强制要求 `Verify`（3 项）与远端 DeepSeek（`AI PR 自动审查（Advisory）`）零 blocker 门禁；本机 macOS 会在远端全绿后通过 `agy usage --json`（0 token）自动分档加跑 1 次本地 `claude-sonnet-5-5`（`effort=medium`），云端 Devbox 保持单 DeepSeek：

1. 按 [PULL_REQUEST_TEMPLATE.md](../../.github/PULL_REQUEST_TEMPLATE.md) 填写 PR 正文并用 `node scripts/check-pr-metadata.mjs` 校验后创建 PR。
2. 等待 GitHub Actions 全部通过：
   - 3 项 `Verify`（`全仓门禁、严格单测与压测仿真`、`云函数构建与 Node 20.19 产物冒烟`、`抖店发件/撤件/换快递 TLA+ 形式化校验`）均为 `success`；
   - `AI PR 自动审查（Advisory）` 产出 `github-actions[bot]` 评论（`deepseek-*`、`PASS` 或 `WARN`、`blockers=0`、`truncatedBytes=0`、分片完整、commit 前缀匹配 `HEAD`）。
3. 逐条核实 DeepSeek 非阻断 `warning`（真实遗留查重后建 Issue，误报/纯风格 Nit 不建单），然后统一预检并合入：

```bash
./scripts/with-node.sh npm run review:quota          # 0 token 查看本机 Claude/Gemini 额度档位
./scripts/with-node.sh npm run pr:merge -- <pr> --dry-run
./scripts/with-node.sh npm run pr:merge -- <pr>
```

本机三档规则（同时看 `3p-weekly` 与 `3p-5h` 较紧项）：
- **充裕档**（周 `>= 40%` 且 5h `>= 30%`）：全部代码/配置/门禁 PR 合入前跑 1 次 `claude-sonnet-5-5`（跳过纯 `docs/`/`design/`/`README.md`/`CHANGELOG.md` 改动）。
- **省流档**（周/5h 均 `>= 15%` 但未达充裕档）：仅高危 PR 触发，且只把高危分片送给 Claude（回执写入防篡改 `quotaScope: "high-risk-chunks"`）。
- **保底档 / 不可用**（任一 `< 15%` 或无比例桶）：自动跳过本地 Claude，保留额度应急，按远端 `Verify` + DeepSeek 合入。

> 如需手动按配额跑一次范围审查，可运行 `npm run review:ai -- --quota-auto --base origin/main`；如需临时跳过本机自动加跑，传 `--skip-auto-claude`。如需强制校验完整全分片本地 Claude 回执，请在远端全绿后加跑 `npm run review:ai -- --base origin/main --model claude-sonnet-5-5 --no-fallback`，再传入 `--require-claude`（拒绝 `high-risk-chunks` 部分回执）。`npm run pr:merge:cloud`（`--cloud-deepseek-only`）继续保留为兼容别名。禁止使用裸 `gh pr merge` 或 `--admin`。

## 4. 云端与本地 macOS 能力边界

| 能力项 | 云端 Devbox | 本地 macOS | 说明 |
|---|---|---|---|
| 12 道 `verify`、`test:fuzz`、`sim:soak`、6 套 TLA+ | 支持 | 支持 | 完全对齐 GitHub Actions `verify` 与 `formal` 任务 |
| 蓝图队列自动推进（`/run-blueprint`） | 支持（`cli.py` + `git worktree` + `invoke_subagent`） | 支持（`run_workflow` + `share`） | 均复用 `scripts/blueprint/planner.py` 7 条硬刹车线与 SQLite/TSV；云端无单卡 token 硬熔断，多卡托管推荐配合 `/goal` |
| 云函数 `Node 20.19` 产物冒烟 | 远端 CI 兜底 | 远端 CI / 本地 nvm | 云端 VM 用 Node 22 快速预检，精确 20.19 由 GitHub Actions `cloud-node20` 把关 |
| PR 审查与直合 | 远端 `Verify` + DeepSeek（`pr:merge`） | 远端 `Verify` + DeepSeek + 按 `agy usage --json` 三档自动加跑 1 次本地 `claude-sonnet-5-5`（`--skip-auto-claude` 可跳过，`--require-claude` 强检全分片） | 均禁 `--admin`、禁裸 `gh pr merge`、均自动强制 `SYNC_COMMIT` 用 `--merge` |
| 微信开发者工具（`verify:mp` / 真机提审） | 不支持 | 支持 | 仅 macOS 客户端可用 |
| 本机工作站 CDP（`ego-browser`）与 `daemon:*` | 不支持 | 支持 | LaunchAgent 与本机抖店工作站归属本地 Mac |
| 生产 CloudBase 部署密钥（`.env.cloud.local`） | 不托管 | 本地保管 | 严格遵循 `guard:env` 不入库红线 |
