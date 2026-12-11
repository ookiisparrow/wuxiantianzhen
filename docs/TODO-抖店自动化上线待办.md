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

## 2026-12-11 全量审核修复（阶段 B · 已落地至当前工作树）

> 基于 `6da875c` 全量 7 切片只读审核与两轮修复（见 `packages/*/src/__tests__/auto_ship_fix_*.test.ts` 与 `.verify-artifacts/auto-ship-fix/` 实操取证）：

- [x] **全部 14 项 P0 阻断性隐患已修复**（`P0-01` ~ `P0-14`）：
  - `P0-01` ~ `P0-05`：直连下单 `processRpcBookingResult` 补全 `fail_fetch_tracking_no_list`、`AUTH_EXPIRED:`/`CAPTCHA_REQUIRED:` 前缀与正则、Track B DOM 轮询风控检测；`confirm_once` / `collision_high_risk` 不再截断整波且接入总控台「确认发出」卡片与手机告警；明确未提交与中止时回滚 `submitting` WAL 检查点；多单部分下单失败剥离失败单并推告警与继续回补未拿单号订单。
  - `P0-06` ~ `P0-11`：`aftersaleList` 改用 30 天全量窗口并按 160 单分批全覆盖（修复水位裁剪与丢父单号漏拦）；拆分 `lastSyncedDeltaProbe` 防止未入库短路；收紧热文件夹 `FATAL_WARN_RE` 并免除空退款表哈希去重；打通 `scheduled_csv` 的 `resumeTaskId` 续拉、失败 fail-closed 告警与高危制作中退单识别；缺 `skuCode` 订单 fail-closed 拦截；修复并发/被动分页截断漏抓。
  - `P0-12` ~ `P0-14`：波次部分阻断/中断不再误标 `dailySuccessDateKeys`、每日任务耗尽与风控探测达上限发 `critical` 告警且保留 15 分钟长间隔探测；Track A `fetchAllAddresses` 带关键词不回退全局总数；工作站启动加 `<statePath>.lock` PID 实例独占锁与 `EADDRINUSE` 安全退出、移除 WAL 吞错；云端无法匹配织女的 `waiting_dispatch` 超阈值自动转 `manual_hold` 并建幂等告警工单。
- [x] **已修 P1 / P2 关键项**：
  - `P1-01`（风控解除自动 `taskQueue.resume()`）、`P1-02`（发货相关 `cancelOnlinePostPickup` DOM 风控、`safeFetchJson` 验证 HTML、`assertNotRiskPaused`）、`P1-03`（`??` 空串不回退）、`P1-04`（连续 2 次失败熔断、`assist_fill` 首人暂停）、`P1-05`（`rpcPhase3Raw` 与回补未收口 `unresolvedWaybillOrderIds` 告警）、`P1-06`（对账三端健康校验与 14 天/动态 29 天窗口）、`P1-07` 部分（按运单号分片账单及 CAS 冲突禁止推水位）、`P1-09`（撤件冷却到期绕过短路、先提全部退款分片、`auto` 截断记 `lastOverflowAt`）、`P1-10` 部分（`shipPolicy` 刷新联动、超限运费放行/WAL 解锁/冷静期立即放行按钮、预填未就绪拦截与重码校验）、`P1-11`（接单拦冻结、预开工退单释放预占余货、停工/超时跳过冻结单、`awaiting_seal` 滞留告警、快递爽约首次建工单）、`P1-12`（`openApiDriver` fail-closed 护栏与禁止伪造省市）、`P2-01`（回补/恢复比对 `parentExternalOrderId`）、`P2-06` 部分（`releaseCoolingPackage` 拦冻结并置顶 `dispatchableAt = 0`）、`P2-07` 部分（`pending_sync`/`retired` 标签）。

## 遗留（本次审核识别但按范围决策暂缓）

- [ ] **P1-07 其余部分**：抖店在线寄件运费对账同步记入复式账本 `EXP_SHIPPING_PLATFORM`，以及复合 `billKey` 增量键顺序处理优化。
- [ ] **P1-08**：快递 100 `settled_fee` 回调 CAS 冲突重试及 `syncShipFeeLedgerTx` 调账键增加序号防金额回跳冲突。
- [ ] **P1-10 其余部分**：总控台「快递规则（主/兜底快递、单包运费上限）与发件/对账钟点」可视化配置表单。
- [ ] **P1-11 其余部分**：`admin.holdPackage` 后台人工将 `making`/`awaiting_seal`/`ready_to_ship` 转入 `manual_hold` 的独立路由（以及工作站自动换快递消费 `autoReshipTasks`）。
- [ ] **P2-02**：`douyinCsv.ts` 售后行补充索引 `parentExternalOrderId`。
- [ ] **P2-03**：`ariaHealer.ts` 全页面接入及自愈后运行时热重载 `locators` 并重试。
- [ ] **P2-04**：Webhook 发送失败显式告警及熔断恢复后重置 15 分钟同类型告警冷却。
- [ ] **P2-05**：快递 100 `"auto"` 承运商覆写、织女自寄快递商采集、生产短信端口对接、账单元/分启发式消歧。
- [ ] **P2-06 其余部分**：`registerCancelledPackageToWeaverStock` 同款多子单合并汇总入库，以及小程序快递 100 模糊超时重试封顶转挂起。
- [ ] **跨零点补发昨日波次**：跨午夜恢复风控后不补跑昨日波次（未发 `ready_to_ship` 包裹保留在当日 `10:30` / `15:30` 正常发出）。
- [ ] **OpenAPI 真实 v2 重写**：当前主线以个体户 `ego_cdp` 为主，`openApiDriver.ts` 已补 fail-closed 护栏，切企业店正式使用前需按真实抖店开放平台 v2 协议重写。
- [ ] **SHOULD-4（`scheduled_csv` 单侧冷却与 `parcels`/`shipping_bills` 续拉）**：`orders`/`aftersales` 单侧命中 5m 冷却时本轮会延迟至下一批再扫盘；`exportCenterDriver` 的 `parcels` 与 `shipping_bills` 分支暂未消费 `resumeTaskId`。
- [ ] **工作站实例锁空文件竞态与少量代码去重**：`server.ts` `openSync("wx")` 与写入 PID 之间存在极窄竞态窗口；`riskGuard.ts` 与 `autopilotEngine.ts` 局部重复判错逻辑可后续抽共用 helper。

## P2 · 发布前工程卫生

- [ ] 整理当前工作树改动，按功能波次执行 `git commit` 并打发布 Tag（保留回滚点）。
- [ ] 在微信开发者工具编译、上传并提审新版织女端 `packages/mp-weaver` 与买家端 `packages/mp-buyer`。
