# `decisions.tsv` 审查决策归档规范

本文约定无限天真（wuxiantianzhen）工程审查中 `decisions.tsv` 的统一格式、脱敏红线、PR 评论归档与跨模型抽查流程，用于沉淀 `npm run review:ai`、`/interrogate` 与人工复核的可追溯结论。

## 1. 文件位置与 6 列格式

- 归档位置：按日期或 PR 编号放在 `docs/review/<YYYY-MM-DD>-pr-<num>-decisions.tsv`（纯 UTF-8、Tab 分隔、首行表头、换行符 `\n`）。
- 固定 6 列（禁止增删列或把多行文本直接写入单元格）：

| 列名 | 含义 | 取值示例 |
| :--- | :--- | :--- |
| `id` | 本次审查发现的唯一序号 | `F01`, `F02` |
| `file` | 相对仓库根路径（可带 `:行号`） | `packages/cloud/src/services/ledger.ts:142` |
| `severity` | 严重度 | `blocker` / `warning` |
| `decision` | 最终处置结论 | `fix` / `accept-risk` / `defer` / `false-positive` |
| `reviewer_model` | 给出发现或复核的厂商与模型 | `google/gemini-2.5-pro`, `anthropic/claude-sonnet-4-6` |
| `evidence` | 可复现证据或修复提交（单行） | `commit abc1234; cmd: npm run verify (12/12)` |

示例：

```tsv
id	file	severity	decision	reviewer_model	evidence
F01	packages/workstation/src/ego/riskForensics.ts:88	blocker	fix	google/gemini-2.5-pro	commit 8f12a3c; test: interrogate_ca175c2_regression.test.ts pass
F02	scripts/ai-review.mjs:210	warning	false-positive	anthropic/claude-sonnet-4-6	单测已覆盖多字节 UTF-8 切片边界（ai_review_chunked.test.mjs）
```

规则要求：
- 所有 `blocker` 只能取 `fix` 或 `false-positive`；若为 `false-positive`，`evidence` 必须附上可复跑命令或单测证明。
- 所有 `defer` 必须写明跟踪 PR/Issue 编号与触发条件，不得只写「后续再看」。
- `scope=preexisting` 的老问题若被模型误标为 `blocker`，会由 `scripts/ai-review-gate.mjs` 自动降级为 `warning`（保留原标注与原因，不卡当前 PR）；如需后续跟进，按 `defer` 记录对应 GitHub Issue 编号。
- 单元格内禁止出现真实 Tab 或换行符；如需引用多段说明，精简为单行并指向 PR 评论锚点。

## 2. 脱敏红线

入库或贴入 PR 评论前，**严禁**包含以下任意明文：
- 令牌与密钥：`Bearer ...`、`token`、`__token`、`msToken`、`sessionid`、`sid_tt`、`csrf`、`Cookie`、`x-secsdk-csrf-token`、云端私钥、Webhook 签名密钥。
- 个人信息与手机号：真实 `+86` / `86` / 11 位手机号（脱敏为 `138****5678`）、真实微信号、openid、身份证号。
- 真实收发货地址：省市区加门牌号的真实地址（仅保留脱敏占位如 `某市某区***` 或仿真测试夹具）。
- 线上原始抓包报文或未脱敏 URL 查询参数（`_signature`、`post_tel`、`csrftoken` 等）。

提交前可抽查文本是否含手机号或密钥特征；发现泄露立即打码并轮换凭证。

## 3. PR 评论归档约定

1. 合入 `main` 前，把该 PR 的 `ai-review` 汇总摘要（含 `reviewerVendor`、`reviewerModel`、`effort`、`chunkCount`、`truncatedBytes`）与 `decisions.tsv` 结论贴到 PR 评论区，标题统一为 `## Review Decisions (chunks=N, truncatedBytes=0)`。
2. 对 `packages/cloud/src/services/`、`packages/workstation/src/drivers/`、`packages/workstation/src/ego/`、`formal/`、`scripts/formal/`、`scripts/audit/`、`.github/workflows/` 等高风险路径，评论里每条决策必须带可复跑命令与结果，不接受纯文字判断。
3. 回执 `.local-dev/ai-review-receipt.json` 属本机运行产物（已 gitignore），不提交仓库；跨会话审计以 PR 评论和归档 TSV 为准。
4. 云端 Advisory 自动审查由 `.github/workflows/ai-review.yml` 与 `scripts/ci-ai-review.mjs` 执行（使用仓库 Secret `DEEPSEEK_API_KEY`，不替代 `verify.yml` 必填合入门禁），结果以 `<!-- wxtz-ci-ai-review -->` 标记原地更新到同一条 PR 评论并附带 6 列 `decisions.tsv` 骨架。

## 4. 跨模型抽查流程

1. 异构厂商优先：使用 `npm run review:ai -- --author-vendor <author> --reviewer-vendor <other> --reviewer-model <model>`，默认 `effort=medium`、零截断（`truncatedBytes=0`）。
2. 每周对已合入的 `fix` / `false-positive` / `accept-risk` 条目按风险分层抽查（高风险路径 100% 保留可复现命令，其余至少抽查 10% 或 5 条）。
3. 抽查时由**与原作者和原审查者不同厂商的模型**（或另一位工程师）核对 `decisions.tsv` 与对应 commit diff：
   - 确认 `truncatedBytes=0`、`chunkCount >= 1`、`effort >= medium`。
   - 重跑 `evidence` 列记录的测试或形式化命令验证真实性。
   - 若发现漏判或误标 `false-positive`，新增补丁 PR 并追加新一行 `id`（保留原行以便复盘误报率）。
