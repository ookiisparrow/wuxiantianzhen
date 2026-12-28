# Stitch Loop 双回路边界说明

本仓库对 Stitch Loop 采用「物理领地硬隔离 + 越界秒拒」架构，所有规则均由 `scripts/stitch-territory.json`、`scripts/check-stitch-territory.mjs`、`.github/CODEOWNERS` 与 `.github/workflows/stitch-auto-merge.yml` 机械强制执行。

## Loop 1：`wxtz-frontend-auto`（开启自动 PR，分支固定 `stitch/*`）
- **允许写入范围（Territory S）**：
  - `packages/admin/index.html`、`packages/admin/src/`（排除 `safeHtml.*`、`workstationClient.js`、`adminTypes.d.ts`、`douyinCsvParse.d.ts`、`sharedDoudian*`、`controllers/workstationBridgeController.js`）
  - `packages/mp-weaver/pages/`、`components/`、`assets/`、`app.wxss`、`utils/{format,pageKit}.ts`、`__tests__/`
  - `packages/mp-buyer/pages/`、`components/`、`app.wxss`、`__tests__/`
- **硬约束**：
  - 单 PR 最多 8 个变更文件；`refactor` / `chore` 减熵 PR 生产代码净变化必须 `<= 0` 行；其余类型净增 `<= +40` 行。
  - 既有基线测试文件只读（仅允许新增测试文件）；禁止新增 `oxlint-disable`、`eslint-disable`、`@ts-ignore`、`@ts-expect-error`、`@wxtz-allow-swallow`、`as any`、`.skip`/`.only`/`.todo` 或 `SYNC_COMMIT`/`SYNC_COVERED_SHA256`。
  - 越界 PR 在 `verify.yml` / `ai-review.yml` 第 0 步直接失败，并由 `stitch-auto-merge.yml` 自动评论、关单并清理远端 `stitch/*` 分支（永久保留 `stitch/pr-assets`）。

## Loop 2：`wxtz-core-radar`（关闭自动 PR，锁定 Suggestions / Insights Only）
- **扫描范围（Territory C）**：`packages/cloud/`、`packages/shared/`、`packages/workstation/` 的鉴权越权、双盲脱敏、异常吞没与云函数包体冗余线索。
- **交接方式**：不创建 Git 分支、不提 PR、不触碰 `scripts/formal/*`；线索经 `npm run stitch:intake-insights -- --input <file.json>` 转为标准蓝图卡，由 Antigravity 按 TLA+ 流程执行并合入。
