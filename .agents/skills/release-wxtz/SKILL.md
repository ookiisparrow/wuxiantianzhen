---
name: release-wxtz
description: >-
  无限天真（wuxiantianzhen）开发版验证到正式版上线发布流程：版本升级、联锁部署
  （npm run release:deploy → cloud1-d8g0zdtwsc86f0ed8）、织女端小程序提审及线上 4 大盲区验收。
---

# 无限天真发布流程 (`release-wxtz`)

唯一正式环境 `cloud1-d8g0zdtwsc86f0ed8`（织女端 AppID `wx54503a5b14130683`）；开发与仿真均在本机完成。

## 发布红线

1. 严禁向正式库写入测试数据；造单、派单、退单与压测仅在本机或仿真沙盒执行。
2. 生产部署配置仅存本地忽略文件 `.local-dev/cloudbaserc.prod.deploy.json`（`0600`）；禁直接执行裸 `tcb` 部署命令，统一走 `npm run release:deploy` 联锁脚本（详见 [release-deploy.mjs](../../../scripts/release-deploy.mjs)）。
3. 正式环境部署前先留 Git 提交与 Tag 回滚点；逐项列出待部署模块并等运营确认后再执行写操作。

## 阶段 1. 升版与门禁

```bash
git diff --name-only "$(git describe --tags --abbrev=0)"..HEAD
./scripts/with-node.sh npm run release:bump -- patch --note "本次上线改动说明"
./scripts/with-node.sh npm run verify
```

可选：`./scripts/with-node.sh node scripts/doctor.mjs --prod` 核对生产前置项。按改动范围补跑：
- 总控台 / 云端路由 / 状态机：按 [verify-wxtz](../verify-wxtz/SKILL.md) 跑独立 `--run-id` 实测并 `cleanup`。
- 抖店抓单 / 改库存 / 发件 / 熔断：`./scripts/with-node.sh node scripts/sim/run-plan-a-twin.ts`（大改追加 `run-plan-b-30day.ts`、`run-plan-c-chaos-ui.ts`、`run-hyper-sim-d.ts`）。
- 织女端生产界面：`./scripts/with-node.sh node .agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs <target> --browser`。

提交、推送、核验远端 CI 全绿并打 Tag（`git status` 排除临时文件）：

```bash
git add <本次发布文件> && git commit -m "release: vX.Y.Z <简短说明>"
git push origin HEAD
./scripts/with-node.sh npm run check:remote-ci
git tag vX.Y.Z
```

## 阶段 2. 正式部署

确认 `tcb env list` 可见 `cloud1-d8g0zdtwsc86f0ed8`（否则 `tcb logout && tcb login` 扫码 `wx54503a5b14130683`）。

1. **云端与总控台**（`release:deploy` 自动校验干净工作区、`guard:env --release`、`check:remote-ci`、`ensure-indexes --dry-run` 及 `--confirm-prod-release`；按变动选 `hosting` / `fn` / `indexes` / `all`）：
   ```bash
   ./scripts/with-node.sh npm run release:deploy -- --target all --dry-run
   # 确认计划与模块清单后执行：
   ./scripts/with-node.sh npm run release:deploy -- --target all --confirm-prod-release
   ```
   仅改总控台传 `--target hosting`（`release:bump` 后必发）；仅改云端传 `--target fn`（先确认 `.local-dev/cloudbaserc.prod.deploy.json` 与 [cloudbaserc.prod.json](../../../cloudbaserc.prod.json) 的 `runtime`/`triggers` 一致）；改集合/索引追加 `--target indexes`。
2. **本机工作站**（改 `packages/workstation`、`packages/shared` 或 `scripts/dev-server.ts`）：
   ```bash
   ./scripts/with-node.sh npm run daemon:restart && ./scripts/with-node.sh npm run daemon:status
   ```
3. **织女端小程序**（改 `packages/mp-weaver` 或同步发版）：按 `wechatide-skill` 核对 `appid`/`cloudEnvId` 上传 `X.Y.Z`，先体验版验收再提审正式版（`mp-buyer` 仍为测试号，暂不发版）。

## 阶段 3. 线上 4 大盲区验收

1. **云函数与定时器**：先只读探活 `tcb fn invoke wxtz-api -e cloud1-d8g0zdtwsc86f0ed8 --params '{"action":"buyer.listCatalog","app":"mp-buyer","payload":{}}'`；待下一个 5 分钟整点查 `tcb logs search -e cloud1-d8g0zdtwsc86f0ed8 --query 'function_name:"wxtz-api"' --limit 10`，确认部署后的 `fiveMinWatchdog` 返回 `200` 且 `"ok": true`。
2. **总控台与工作站**：强刷 `https://cloud1-d8g0zdtwsc86f0ed8-1557746601.tcloudbaseapp.com/admin/index.html`，核对 `vX.Y.Z`、心跳在线与 L1–L3 全绿（Safari 禁连 `ws://127.0.0.1:3881`）。
3. **织女端真机云通道**：体验版「关于」页底部为 `无限天真 · vX.Y.Z · 正式版`，实测加载与拍照上传。
4. **真店首波盯跑**：涉抖店抓单/改库存/发件时，保持工作站 `confirm_once` 人工盯跑 1–2 波。

## 紧急回滚

- 云端与总控台：`git switch -c rollback-v<旧版本> v<旧版本>` 后走阶段 2 `release:deploy`（已写库记录不自动回滚）。
- 小程序：微信公众平台版本管理回退。
- 本机工作站：总控台紧急停止，或 `./scripts/with-node.sh npm run daemon:uninstall`。
