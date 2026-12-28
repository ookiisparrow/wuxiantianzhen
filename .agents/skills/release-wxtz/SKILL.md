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

1. **云端、总控台与本机工作站**（`release:deploy` 自动校验干净工作区、白天安全发布窗 `10:00–16:00 CST`、`guard:env --release`、`check:remote-ci`、`ensure-indexes --dry-run` 及 `--confirm-prod-release`；`--target all` 先冻结 SHA-256 归档至 `.local-dev/releases/<ver>-<sha>/`，再按 **`apply_indexes → deploy_fn → post_fn_probe → deploy_hosting_release → deploy_hosting_entry → post_hosting_probe → deploy_workstation → post_workstation_probe`** 顺序切流；任意 25 秒零写只读探针失败会立即阻断后续切流并自动调用 `release:rollback` 回推上一版冻结归档）：
   ```bash
   ./scripts/with-node.sh npm run release:deploy -- --target all --dry-run
   # 确认计划与模块清单后执行（非 10:00–16:00 CST 应急发布须显式传入 --emergency-window-reason <原因> 并留审计）：
   ./scripts/with-node.sh npm run release:deploy -- --target all --confirm-prod-release
   # 单独执行发版后 25 秒零写只读探针：
   ./scripts/with-node.sh npm run probe:post-deploy -- --phase all --expected-sha "$(git rev-parse HEAD)"
   # 查看防注水 <= 0.5% 变更可靠性账单与晋升阀门（Stage 0/1/2）：
   ./scripts/with-node.sh npm run release:governor -- --status --dry-run
   ```
   变更可靠性阀门：`Stage 0`（连续干净发版 `< 20` 次）必传 `--confirm-prod-release`；`Stage 1`（连续 `>= 20` 次）白天 `10:00–16:00 CST` 可自动放行 `low_static` 与非账本 `routine_service`；`Stage 2`（连续 `>= 50` 次且滚动故障/回滚率 `<= 0.5%`）白天自动放行全部常规发布；`human_red_line`（小程序正式发版、网银结款加密/CSV、密钥配置）永久锁定人工确认；任一 `release-rollback` 或 72h 逃逸事故立即熔断退回 `Stage 0`，直至关联 `BP10-09` 先红后绿修复 PR 合入并重新累计满 20 次干净发版。
   仅改总控台传 `--target hosting`（`release:bump` 后必发，先传不可变 `/admin/releases/<ver>-<sha>/` 子目录，最后覆盖 2 KiB 顶层 `index.html` 与 `release.json`）；仅改云端传 `--target fn`（先确认 `.local-dev/cloudbaserc.prod.deploy.json` 与 [cloudbaserc.prod.json](../../../cloudbaserc.prod.json) 的 `runtime`/`triggers` 一致）；改集合/索引传 `--target indexes`；仅更新本机工作站分离快照传 `--target workstation`。
2. **本机工作站（独立只读快照 `~/.wxtz-workstation/current`）**：
   ```bash
   ./scripts/with-node.sh npm run daemon:deploy-release && ./scripts/with-node.sh npm run daemon:status
   ```
   `com.wxtz.workstation` 固定从 `~/.wxtz-workstation/current` 分离工作树启动（与开发目录解耦，显式读取 `~/.wxtz-workstation/.env.local`）；切链前自动校验 `/api/workstation/status` 空闲且无 `submitting` / `pending_waybill_upload` WAL 检查点。
3. **织女端小程序**（改 `packages/mp-weaver` 或同步发版）：按 `wechatide-skill` 核对 `appid`/`cloudEnvId` 上传 `X.Y.Z`，先体验版验收再提审正式版（`mp-buyer` 仍为测试号，暂不发版）。

## 阶段 3. 线上 4 大盲区验收

1. **云函数与定时器**：先只读探活 `tcb fn invoke wxtz-api -e cloud1-d8g0zdtwsc86f0ed8 --params '{"action":"buyer.listCatalog","app":"mp-buyer","payload":{}}'`；待下一个 5 分钟整点查 `tcb logs search -e cloud1-d8g0zdtwsc86f0ed8 --query 'function_name:"wxtz-api"' --limit 10`，确认部署后的 `fiveMinWatchdog` 返回 `200` 且 `"ok": true`。
2. **总控台与工作站**：强刷 `https://cloud1-d8g0zdtwsc86f0ed8-1557746601.tcloudbaseapp.com/admin/index.html`，核对 `vX.Y.Z`、心跳在线与 L1–L3 全绿（Safari 禁连 `ws://127.0.0.1:3881`）。
3. **织女端真机云通道**：体验版「关于」页底部为 `无限天真 · vX.Y.Z · 正式版`，实测加载与拍照上传。
4. **真店首波盯跑**：涉抖店抓单/改库存/发件时，保持工作站 `confirm_once` 人工盯跑 1–2 波。

## 紧急回滚（10 秒零编译）

- 云端、总控台与工作站（零 Git 切换、零重编译，直接校验 `.local-dev/releases/<ver>-<sha>/manifest.json` SHA-256 并回推上一版冻结云包、2 KiB `/admin` 入口与工作站软链）：
  ```bash
  ./scripts/with-node.sh npm run release:rollback -- --dry-run
  ./scripts/with-node.sh npm run release:rollback -- --confirm-rollback
  # 指定版本或单端回滚：
  ./scripts/with-node.sh npm run release:rollback -- --to <ver>-<sha> --target <fn|hosting|workstation|all> --confirm-rollback
  ```
  （已写库记录不自动回滚；若工作站存在未决 `submitting` / `pending_waybill_upload` WAL，切链会自动 Fail-Closed 拦截。）
- 小程序：微信公众平台版本管理回退。
- 本机工作站紧急停止：总控台紧急停止，或 `./scripts/with-node.sh npm run daemon:uninstall`。
