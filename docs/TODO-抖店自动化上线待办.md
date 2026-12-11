# 抖店自动化系统上线待办清单（TODO）

> 记录时间：2026-12-10 · 对应基线：Wave A + Wave B + Wave C 全量落地并完成 236 单测与 17 项隔离压测

## P0 · 长期无人值守生产硬伤补齐

- [x] **熔断停机与高危异常手机强提醒（防「静默停摆」）**
  - **已落地**：共享脱敏格式化模块 [alertWebhook.ts](file:///Users/sparrow/wuxiantianzhen/packages/shared/src/doudian/alertWebhook.ts) + 工作站 [alertNotifier.ts](file:///Users/sparrow/wuxiantianzhen/packages/workstation/src/alertNotifier.ts)（支持飞书 / 企微 / 钉钉 / Bark / 自定义 Webhook，15 分钟同类型防轰炸冷却与脱敏）+ 总控台 `自动规则` 填址与一键测试按钮；覆盖 `riskPaused`、高危制作中退单、浏览器连续 3 次失联、发件拦停与每日发件/对账完成摘要。上线前仅需在总控台或环境变量 `WXTZ_ALERT_WEBHOOK_URL` 填入真实机器人地址并点 1 次「发测试提醒」。
- [ ] **线上云端 5 个 SCF 定时触发器接入**
  - **现状**：当前联调环境 `gengduomi-d2gx44r3jda1fb1c4` 使用 [cloudbaserc.json](file:///Users/sparrow/wuxiantianzhen/cloudbaserc.json)，未挂载 [cloudbaserc.prod.json](file:///Users/sparrow/wuxiantianzhen/cloudbaserc.prod.json) 中的 5 个定时任务（`dispatchHourly`、`fiveMinWatchdog`、`dailySettle0200`、`dueAndStockAlertDaily9am`、`weeklyGovernanceMonday9am`）；已新增 `node scripts/doctor.mjs --prod` 生产前置门禁自检。
  - **待线上执行**：正式投产前迁移至支持定时触发器的正式小程序云环境，替换 `cloudbaserc.prod.json` `envId` 与生产微信支付、快递 100 及强密钥环境变量（`WXTZ_ADMIN_JWT_SECRET`、`WXTZ_ADMIN_PASSCODE`、`WXTZ_BANK_CRYPTO_KEY`、`WXTZ_ALERT_WEBHOOK_URL`）。
- [x] **常驻宿主机防休眠与离线心跳守卫（代码与脚本已落地，常驻机执行 1 条电源命令即可）**
  - **已落地**：[server.ts](file:///Users/sparrow/wuxiantianzhen/packages/workstation/src/server.ts) macOS 启动自动挂接 `caffeinate -i -s -w <pid>` 防休眠；[manage-daemons.mjs](file:///Users/sparrow/wuxiantianzhen/scripts/manage-daemons.mjs) `status` 自动检测 `pmset -g` 休眠策略并给出修复命令（`sudo pmset -c sleep 0 disksleep 0`）；工作站每 5 分钟上报 `admin.workstationHeartbeat`，云端 `cron.fiveMinuteWatchdog` 超过 30 分钟无心跳自动触发站内告警 + 短信 + Webhook 手机提醒，并在 `admin.systemHealthCheck` 展示在线状态。

## P1 · 性能优化与真店首单闭环

- [ ] **多单织女同步精确回传 `orderTrackingPairs`（消除波次末尾包裹中心等待）**
  - **现状**：[egoCdpDriver.ts](file:///Users/sparrow/wuxiantianzhen/packages/workstation/src/drivers/egoCdpDriver.ts#L1312-L1383) 仅对 1 单织女走即时上传；1 位织女发 2–5 单时虽已从 `create_online_send_track_nos_and_deliver_goods` 同步拿到精确单号映射，仍清空数组走波次末尾 `parcelCenter` 2.5s/4s/6s 回补。
  - **改造**：在 `DispatchGroupExecutionResult` 透出 `orderTrackingPairs: Array<{ externalOrderId; trackingNo; carrierCode? }>`，多单织女同步入库并写入 `immediatelyUploadedOrders`，彻底消除波次末尾回补延迟。
- [ ] **真店「首单灰度」实操核验（来真单当天人工盯跑 1 次）**
  - [ ] 首笔单单 + 首笔多单真单验证 `full_auto` 网页直连发件（`create_online_send_track_nos_and_deliver_goods`）与抖店「已寄件」完全一致。
  - [x] 1 个测试款 SKU（`TZ-TEST-01` / `3858465159429357869`）验证 `previewOnline + /stock/manage/edit` 免审改库存 `3 → 2 → 3` 真实读回（2026-12-11 已实测并修正旧 `/product/tproduct/updateStock` 接口与 15s 评估超时问题）。
  - [ ] 1 次真实订单/售后零点击导表下载与热文件夹吞表闭环。
  - [ ] 开启自动巡航观察 1 次真实 `window.frontierInstance.fws` 实时推送在线与唤醒。

## P2 · 发布前工程卫生

- [ ] 整理当前工作树改动，按功能波次执行 `git commit` 并打发布 Tag（保留回滚点）。
- [ ] 在微信开发者工具编译、上传并提审新版织女端 `packages/mp-weaver` 与买家端 `packages/mp-buyer`。
