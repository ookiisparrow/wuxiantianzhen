# 抖店自动化系统上线待办清单（TODO）

> 记录时间：2026-12-10 · 对应基线：Wave A + Wave B + Wave C 全量落地并完成 236 单测与 17 项隔离压测

## P0 · 长期无人值守生产硬伤补齐

- [ ] **熔断停机与高危异常手机强提醒（防「静默停摆」）**
  - **现状**：[autopilotEngine.ts](file:///Users/sparrow/wuxiantianzhen/packages/workstation/src/autopilotEngine.ts#L357-L366) 触发 `riskPaused`（抖店登录过期、滑块/短信风控）或高危制作中退单时，仅在网页总控台和本地日志展示，不会推送手机。
  - **改造**：在工作站配置增加 `alertWebhookUrl`（支持飞书 / 企业微信 / 钉钉群机器人 / Bark / 自定义 Webhook），在 `setRiskPause`、高危制作中退单、浏览器连续失联、每日发件/对账完成时发送脱敏摘要推送（内置同类型 15 分钟防轰炸冷却）。
- [ ] **线上云端 5 个 SCF 定时触发器接入**
  - **现状**：当前联调环境 `gengduomi-d2gx44r3jda1fb1c4` 使用 [cloudbaserc.json](file:///Users/sparrow/wuxiantianzhen/cloudbaserc.json)，未挂载 [cloudbaserc.prod.json](file:///Users/sparrow/wuxiantianzhen/cloudbaserc.prod.json) 中的 5 个定时任务（`dispatchHourly`、`fiveMinWatchdog`、`dailySettle0200`、`dueAndStockAlertDaily9am`、`weeklyGovernanceMonday9am`）。
  - **改造**：正式投产前迁移至支持定时触发器的正式小程序云环境，核对生产微信支付、快递 100 及强密钥环境变量（`WXTZ_ADMIN_JWT_SECRET`、`WXTZ_ADMIN_PASSCODE`、`WXTZ_BANK_CRYPTO_KEY`）。
- [ ] **常驻宿主机防休眠与离线心跳守卫**
  - **现状**：`ego lite` 与 `:3881` 工作站依赖本地 Mac 常亮不休眠。
  - **改造**：在常驻机配置 `caffeinate` / 电源防休眠与开机自启检查，云端或告警通道增加工作站心跳超时（如 > 30 分钟无心跳）手机提醒。

## P1 · 性能优化与真店首单闭环

- [ ] **多单织女同步精确回传 `orderTrackingPairs`（消除波次末尾包裹中心等待）**
  - **现状**：[egoCdpDriver.ts](file:///Users/sparrow/wuxiantianzhen/packages/workstation/src/drivers/egoCdpDriver.ts#L1312-L1383) 仅对 1 单织女走即时上传；1 位织女发 2–5 单时虽已从 `create_online_send_track_nos_and_deliver_goods` 同步拿到精确单号映射，仍清空数组走波次末尾 `parcelCenter` 2.5s/4s/6s 回补。
  - **改造**：在 `DispatchGroupExecutionResult` 透出 `orderTrackingPairs: Array<{ externalOrderId; trackingNo; carrierCode? }>`，多单织女同步入库并写入 `immediatelyUploadedOrders`，彻底消除波次末尾回补延迟。
- [ ] **真店「首单灰度」实操核验（来真单当天人工盯跑 1 次）**
  - [ ] 首笔单单 + 首笔多单真单验证 `full_auto` 网页直连发件（`create_online_send_track_nos_and_deliver_goods`）与抖店「已寄件」完全一致。
  - [ ] 1 个测试款 SKU 验证 `previewOnline + updateStock` 免审改库存真实读回。
  - [ ] 1 次真实订单/售后零点击导表下载与热文件夹吞表闭环。
  - [ ] 开启自动巡航观察 1 次真实 `window.frontierInstance.fws` 实时推送在线与唤醒。

## P2 · 发布前工程卫生

- [ ] 整理当前工作树改动，按功能波次执行 `git commit` 并打发布 Tag（保留回滚点）。
- [ ] 在微信开发者工具编译、上传并提审新版织女端 `packages/mp-weaver` 与买家端 `packages/mp-buyer`。
