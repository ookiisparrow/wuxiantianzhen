---
name: release-wxtz
description: >-
  无限天真（wuxiantianzhen）开发版验证到正式版上线发布流程。涵盖版本升级与 CHANGELOG 同步、
  开发版与仿真抖店门禁、Git 回滚点、唯一正式微信云环境 cloud1-d8g0zdtwsc86f0ed8 部署
  （wxtz-api 云函数、5 个定时触发器、静态托管总控台、织女端小程序）及线上 4 大盲区验收。
  在准备把开发版改动发布到正式环境、升级前端版本号或核查上线门禁时使用。
---

# 无限天真发布流程 (`release-wxtz`)

云端唯一正式环境为 `cloud1-d8g0zdtwsc86f0ed8`（织女端正式 AppID `wx54503a5b14130683`）；日常开发与仿真测试全部在本机完成。

## 发布红线

1. 严禁向正式库 `cloud1-d8g0zdtwsc86f0ed8` 写入任何假测试数据；造单、派单、退单和 30 天压测只在本机或仿真沙盒执行。
2. 严禁提交密钥到 Git；生产部署清单仅存本地忽略文件 `.local-dev/cloudbaserc.prod.deploy.json`（`0600`）、`.env.local`、`.env.cloud.local`。
3. 统一通过 `npm run release:bump` 同步版本号与 [CHANGELOG.md](../../../CHANGELOG.md)，禁手工单改某一端。
4. 部署前先留 Git 提交与版本号 Tag 回滚点；禁盲目 `git add -A`，提交前用 `git status` 排除临时取证或无关文件。
5. 正式环境部署为不可逆写操作：阶段 1 全部通过后，列出本次部署模块清单并等运营确认，再执行阶段 2。

## 阶段 1. 升级版本号与开发版门禁

查看上次发版以来的改动（首次打 Tag 前用 `git status`）：

```bash
git diff --name-only "$(git describe --tags --abbrev=0)"..HEAD
```

升级版本号并跑通全仓门禁（若 `verify` 失败，修完直接重跑验证，勿重复执行 `release:bump`）：

```bash
./scripts/with-node.sh npm run release:bump -- patch --note "本次上线改动说明"
./scripts/with-node.sh npm run verify
```

可选执行 `./scripts/with-node.sh node scripts/doctor.mjs --prod` 核对生产前置项（未导出生产密钥或未配齐订阅模板时会返回非零，按输出核对已知待配项）。

按改动范围补跑对应沙盒验证：

- 改动总控台、云端路由或核心状态机：按 [.agents/skills/verify-wxtz/SKILL.md](../verify-wxtz/SKILL.md) 跑独立 `--run-id` 端到端实测并执行 `cleanup`。
- 改动抖店抓单、改库存、5 锁发件或风控熔断：`./scripts/with-node.sh node scripts/sim/run-plan-a-twin.ts`（大改追加 `run-plan-b-30day.ts`、`run-plan-c-chaos-ui.ts`、`run-hyper-sim-d.ts`）。
- 改动织女端生产界面：`./scripts/with-node.sh node .agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs <target> --browser`。

全部通过后提交、推送、确认远端 CI 全绿（仅紧急线上止血时允许传 `--allow-unverified-ci "<原因>"`）并打 Tag，向运营汇报待部署模块清单，确认后进入阶段 2：

```bash
git status
git add <本次发布相关文件>
git commit -m "release: vX.Y.Z <简短说明>"
git push origin HEAD
./scripts/with-node.sh npm run check:remote-ci
git tag vX.Y.Z
```

## 阶段 2. 部署到正式环境 (`cloud1-d8g0zdtwsc86f0ed8`)

先确认 `tcb env list` 可见 `cloud1-d8g0zdtwsc86f0ed8`；不可见时执行 `tcb logout && tcb login` 选微信公众平台账号并扫码 `wx54503a5b14130683`。

1. 运营总控台（每次 `release:bump` 后均需同步发布，保证线上版本与 `CHANGELOG.md` 一致）：
   ```bash
   ./scripts/with-node.sh npm run build:admin
   tcb hosting deploy .local-dev/admin-dist /admin -e cloud1-d8g0zdtwsc86f0ed8
   ```
2. 后端（仅 `packages/cloud`、`packages/shared` 或 `cloudbaserc.prod.json` 改动时执行）。先确认 `.local-dev/cloudbaserc.prod.deploy.json`（`0600`）与 [cloudbaserc.prod.json](../../../cloudbaserc.prod.json) 的 `runtime` / `triggers` 一致（缺失时按模板补齐生产密钥生成）：
   ```bash
   test -f .local-dev/cloudbaserc.prod.deploy.json
   ./scripts/with-node.sh npm run build:cloud
   tcb --config-file .local-dev/cloudbaserc.prod.deploy.json fn deploy wxtz-api --force --json
   ```
   若变更了集合或索引，补跑上线同步：
   ```bash
   ./scripts/with-node.sh node scripts/ensure-indexes.mjs --apply --env-id cloud1-d8g0zdtwsc86f0ed8
   ```
3. 本地工作站与本地总控台（仅 `packages/workstation`、`packages/shared` 或 `scripts/dev-server.ts` 改动时执行）：
   ```bash
   ./scripts/with-node.sh npm run daemon:restart
   ./scripts/with-node.sh npm run daemon:status
   ```
4. 织女端小程序（仅 `packages/mp-weaver` 改动或需同步发新版时执行）。按 `wechatide-skill` 核对 `appid` 为 `wx54503a5b14130683`、`cloudEnvId` 为 `cloud1-d8g0zdtwsc86f0ed8`，上传版本号 `X.Y.Z`，在公众平台先设体验版验收再提审正式版。（`packages/mp-buyer` 仍为测试号，暂不纳入正式发版。）

## 阶段 3. 线上 4 大盲区验收

开发版不覆盖真实云库索引、SCF 定时器、真机云通道与真实抖店改版，每次部署后逐项核实：

1. **云函数与定时器真日志**（部署后端时必查）：先跑只读探活：
   ```bash
   tcb fn invoke wxtz-api -e cloud1-d8g0zdtwsc86f0ed8 --params '{"action":"buyer.listCatalog","app":"mp-buyer","payload":{}}'
   ```
   等到部署后下一个 5 分钟整点，执行 `tcb logs search -e cloud1-d8g0zdtwsc86f0ed8 --query 'function_name:"wxtz-api"' --limit 10`，核对**部署时间之后**的新一条 `fiveMinWatchdog` 返回 `200` 且 `"ok": true`，无 `FORBIDDEN` 或 `INTERNAL_ERROR`。
2. **总控台版本与工作站连通**：强刷 `https://cloud1-d8g0zdtwsc86f0ed8-1557746601.tcloudbaseapp.com/admin/index.html`，确认顶栏为 `vX.Y.Z`、工作站心跳在线且 L1–L3 自检全绿。Safari 禁连 `ws://127.0.0.1:3881`，本地操作用 Chrome、`ego lite` 或 `http://127.0.0.1:3880/` 切线上正式。
3. **织女端真机云通道**（上传小程序时必查）：微信扫体验版码，确认「关于」页底部为 `无限天真 · vX.Y.Z · 正式版`，实测一次页面加载与拍照上传。
4. **真店首波盯跑**（涉及抖店抓单、改库存或发件时必查）：保持工作站在 `confirm_once`（确认后发）人工盯跑 1–2 波真实订单。

## 紧急回滚

- 后端与总控台：`git switch -c rollback-v<旧版本> v<旧版本>` 后重跑阶段 2 对应构建与部署命令（云端已写库记录不自动回滚）。
- 小程序：在微信公众平台版本管理页点版本回退。
- 本地工作站：在总控台点紧急停止，或运行 `./scripts/with-node.sh npm run daemon:uninstall`。
