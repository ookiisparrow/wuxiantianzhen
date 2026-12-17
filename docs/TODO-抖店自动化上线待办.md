# 抖店自动化系统上线待办清单（TODO）

> **进度真源已收口**：当前 2～4 周真店收口与上线进度请统一以根目录 [ROADMAP.md](../ROADMAP.md) 为准，并运行 `npm run project:status` 核对真账。本文件保留 2026-12-10～12-12 各轮审核修复明细作为历史台账。

> 记录时间：2026-12-10 · 对应基线：Wave A + Wave B + Wave C 全量落地并完成 236 单测与 17 项隔离压测（截至当前版本，全仓已扩充至 600+ 单测，其中 `packages/workstation` 单测超过 260 项）

## P0 · 长期无人值守生产硬伤补齐

- [x] **熔断停机与高危异常手机强提醒（防「静默停摆」）**
  - **已落地**：共享脱敏格式化模块 [alertWebhook.ts](file:///Users/sparrow/wuxiantianzhen/packages/shared/src/doudian/alertWebhook.ts) + 工作站 [alertNotifier.ts](file:///Users/sparrow/wuxiantianzhen/packages/workstation/src/alertNotifier.ts)（支持飞书 / 企微 / 钉钉 / Bark / 自定义 Webhook，15 分钟同类型防轰炸冷却与脱敏）+ 总控台 `自动规则` 填址与一键测试按钮；覆盖 `riskPaused`、高危制作中退单、浏览器连续 3 次失联、发件拦停与每日发件/对账完成摘要。上线前仅需在总控台或环境变量 `WXTZ_ALERT_WEBHOOK_URL` 填入真实机器人地址并点 1 次「发测试提醒」。
- [ ] **线上云端 5 个 SCF 定时触发器接入**
  - **现状**：早期联调/预发环境 `gengduomi-d2gx44r3jda1fb1c4` 使用 [cloudbaserc.json](file:///Users/sparrow/wuxiantianzhen/cloudbaserc.json)，未挂载 [cloudbaserc.prod.json](file:///Users/sparrow/wuxiantianzhen/cloudbaserc.prod.json) 中的 5 个定时任务（`dispatchHourly`、`fiveMinWatchdog`、`dailySettle0200`、`dueAndStockAlertDaily9am`、`weeklyGovernanceMonday9am`）；唯一正式微信云生产环境已确定为 `cloud1-d8g0zdtwsc86f0ed8`（与下方第 85 行及 `.agents/skills/release-wxtz/SKILL.md` 一致），且已新增 `node scripts/doctor.mjs --prod` 生产前置门禁自检。
  - **待线上执行**：正式投产前迁移至支持定时触发器的正式小程序云环境，替换 `cloudbaserc.prod.json` `envId` 与生产微信支付、快递 100 及强密钥环境变量（`WXTZ_ADMIN_JWT_SECRET`、`WXTZ_ADMIN_PASSCODE`、`WXTZ_BANK_CRYPTO_KEY`、`WXTZ_ALERT_WEBHOOK_URL`）。
- [x] **常驻宿主机防休眠与离线心跳守卫（代码与脚本已落地，常驻机执行 1 条电源命令即可）**
  - **已落地**：[server.ts](file:///Users/sparrow/wuxiantianzhen/packages/workstation/src/server.ts) macOS 启动自动挂接 `caffeinate -i -s -w <pid>` 防休眠；[manage-daemons.mjs](file:///Users/sparrow/wuxiantianzhen/scripts/manage-daemons.mjs) `status` 自动检测 `pmset -g` 休眠策略并给出修复命令（`sudo pmset -c sleep 0 disksleep 0`）；工作站每 5 分钟上报 `admin.workstationHeartbeat`，云端 `cron.fiveMinuteWatchdog` 超过 30 分钟无心跳自动触发站内告警 + 短信 + Webhook 手机提醒，并在 `admin.systemHealthCheck` 展示在线状态。

## P1 · 性能优化与真店首单闭环

- [x] **多单织女同步精确回传 `orderTrackingPairs`（消除波次末尾包裹中心等待）**
  - **已落地（Round 5）**：[egoDriver.ts](file:///Users/sparrow/wuxiantianzhen/packages/workstation/src/egoDriver.ts) 与 [egoCdpDriver.ts](file:///Users/sparrow/wuxiantianzhen/packages/workstation/src/drivers/egoCdpDriver.ts) 已对多单织女同步回传 `capturedWaybills` 并立即上传云端与 WAL，仅对无法自动推断的纯数字运单补充承运商兜底，消除波次末尾 `parcelCenter` 强制等待。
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

- [x] **P1-07 其余部分**：抖店在线寄件运费对账同步记入复式账本 `EXP_SHIPPING_PLATFORM`，以及复合 `billKey` 增量键顺序处理与跨源去重优化（Round 3 `M8-01` / `M8-02` / `M8-03` 已落地）。
- [x] **P1-08**：快递 100 `settled_fee` 回调 CAS 冲突重试及 `syncShipFeeLedgerTx` 调账键增加序号防金额回跳冲突（已过滤 `intercept_fee:` 并完成账单 CAS 重试闭环）。
- [x] **P1-10 其余部分**：总控台「快递规则（主/兜底快递、单包运费上限）与发件/对账钟点、自动库存巡航」可视化配置表单与动态钟点展示（Round 3 `M8-04` 已落地）。
- [x] **P1-11 其余部分**：`admin.holdPackage` 后台人工将未发货包裹转入 `manual_hold` 防自动发件的独立路由与总控台按钮（Round 3 `M8-05` 已落地）。
- [x] **P2-02**：`douyinCsv.ts` 及浏览器端 `douyinCsvParse.js` 售后行补充索引 `parentExternalOrderId` 并对齐状态分类（Round 3 `M1-05` 已落地）。
- [x] **P2-03**：`ariaHealer.ts` 自愈持久化与基于文件 `mtime` 自动热重载（`DoudianEgoCdpDriver.getLocators()` / `loadEffectiveLocators()`）已落地并补齐回归单测（Round 5）。
- [x] **P2-04**：Webhook 发送失败显式告警及熔断恢复后重置 15 分钟同类型告警冷却（Round 3 `M7-02` & Round 4 `M7-06`/`M7-07` 已闭环）。
- [x] **P2-05**：快递 100 `"auto"` 承运商保护、织女自寄快递商采集与前缀推断、微信发货严禁伪造 `"ZTO"`（Round 4 `M3-01`/`M3-03` 已落地；生产短信端口仍按线上环境变量接入）。
- [x] **P2-06 其余部分**：`registerCancelledPackageToWeaverStock` 同款多子单合并汇总入库，以及小程序快递 100 模糊超时重试封顶转挂起（Round 3 `M2-01` & Round 4 `M3-02`/`M3-08` 已落地）。
- [ ] **跨零点补发昨日波次**：跨午夜恢复风控后不补跑昨日波次（未发 `ready_to_ship` 包裹保留在当日 `10:30` / `15:30` 正常发出）。
- [ ] **OpenAPI 真实 v2 重写**：当前主线以个体户 `ego_cdp` 为主，`openApiDriver.ts` 已补 fail-closed 护栏，切企业店正式使用前需按真实抖店开放平台 v2 协议重写。
- [x] **SHOULD-4（`parcels`/`shipping_bills` 续拉）**：`exportCenterDriver` 的 `parcels` 与 `shipping_bills` 分支已消费 `resumeTaskId` 续拉（Round 5）。
- [x] **工作站实例锁安全加固**：`server.ts` 释放锁前同时核验文件 inode（`dev`/`ino`）与 PID 内容一致，杜绝误删新实例锁文件（Round 5）。

## 2026-12-11 全量模块审核（swarm 第二轮）

> 基线 `e293339` 分 8 个模块并行深度审核，去重检出 **44 项 `BLOCKS`** 与 **21 项 `DEGRADES`**（全数以独立复现单测证伪），已分两波无冲突修复并合入本地 `main`（单测由 `349` 增至 `459` 全绿，并通过 `verify-wxtz --run-id auto-ship-audit-c` 实操取证）：

- [x] **已修复项（全部 44 项 `BLOCKS` + 21 项 `DEGRADES`，0 暂缓）**：
  - **订单进件（S1）**：`S1-1`（同批新单+退款随分片原子入库）、`S1-2`（归档旧款不阻断历史已入库单及全店新单）、`S1-3`（不变非空售后表可正常配对新订单，连续未配对告警）、`S1-4`（热文件夹支持未加密 `.zip` 订单包）、`S1-5`（脱敏无尾号或 `coolMin=0` 不拆散同父单多子单）、`S1-6`（商家拒退 `27/29` 统一经 `classifyDoudianAftersaleStage` 判 `pending_review`）、`S1-7`（空页/多分片截断 fail-closed）、`S1-8`（轻探针比对 `aftersaleWaitAuditCount` 及 5 类分项计数 + 30 天窗口）、`S1-9`（缺 SKU 订单不阻断拉取提交售后）、`S1-10`（Frontier `export_ready` 统一走高危退单告警与撤件）、`S1-11`（订单 CSV 识别已关闭/退款成功行与改址标签，售后导出 30 天窗口）。
  - **云端派单与产能（S2）**：`S2-1`（少人池全员拒单/超时转 `manual_hold` + 高危告警）、`S2-2`（售后冻结期邀约过期标 `cancelled` 不拉黑无辜织女）、`S2-3`（冻结单自动让出队首 `queueSeq=1` 且禁止释单绕过冻结）、`S2-4`（`config/dispatchTickLock` 60s 原子租约防并发超派）、`S2-5a/b`（保护带余货锁包裹 + 跨父单合包上限默认 `840` 分钟，单父单超限整包 `manual_hold` 告警）、`S2-6`（禁止织女提前扫未下单抖店单踢出队列）、`S2-7`（审照升级 `needs_admin` / 派单耗尽建高危工单并由 `cron.fiveMinuteWatchdog` 推 Webhook）、`S2-8`（`reassignManualHoldPackage` 拦售后冻结）、`S2-9`（低分织女不污染区域保护与预算上限）、`S2-10`（停工回收清 `acceptedAt` 并排除同人立即重派，非余货派单清 `reservedStockDocId`）。
  - **发件波次执行（S3）**：`S3-1`（同父单存在未请求在途兄弟子单时拒绝整单提交）、`S3-2`（取号成功但发货失败不记入已发货/云端/WAL `submitted`）、`S3-3`（不从原始 `verifyRes` 捞取 `shop_canceled` 作废运单号）、`S3-4`（全链路兼容合成子单号 `_1`/`_2`）、`S3-5`（单织女明确未提交拒单不整波熔断）、`S3-6`（Track B 与第 5 锁支持 `parentOrderIdByTarget` 父单退款核验）、`S3-7`（发前精准退单子批空页 fail-closed）、`S3-8`（兼容京东 `JDVA`/`JDV`/`JDX` 面单正则）、`S3-9`（Track A Phase 1 预检接口 5xx/非 0 码 fail-closed）、`S3-10`（部分回补合并保留先前立即上传 WAL 单号）。
  - **调度与自治（S4）**：`S4-1`（`stop()` 改调 `clearTimers()` 不永久 `dispose`，重开自动运行恢复全部定时器与心跳）、`S4-2`（云端鉴权过期不再静默吞错回退 `manual`，持久化安全 `cloudSettings` 子集）、`S4-3`（拆分提醒键与实际自动完成键，切 `full_auto` 自动补发）、`S4-4`（队列识别 `biz_code_400012`/云端吊销且全部非 busy 失败均置 `reconcileBeforeDispatch`）、`S4-5`（`/api/workstation/config` 严格参数校验返回 400）。
  - **风控自愈与告警（S5）**：`S5-1`（同 `S4-1`）、`S5-2`（`checkPageRiskDom` 改调 `isVcDomActive` 忽略 `display:none` 隐藏验证码容器）、`S5-3`（导出加密/写接口风控标 `manualOnly: true` 禁止 60s 只读探针误清）、`S5-4`（同 `S4-2`）、`S5-5`（看门狗外部手机通道全失败时不锁死去重水位，5 分钟后重试）、`S5-6`（共享 `parseAlertWebhookResponse` 校验钉钉/飞书/企微/Bark HTTP 200 业务错误码）、`S5-7`（同 `S4-4`）、`S5-8`（自检阶段 1 复测失败升级 `allowAppRestart: true` + 补全断联正则）、`S5-9`（`prepareWeaverAddressSync` 补调 `ensureCloudEnvStageResolved`）、`S5-10`（心跳记录 `riskPausedSinceAt`，持续熔断 ≥30 分钟由看门狗兜底告警）。
  - **售后退款拦截（S6）**：`S6-1`（同 `S1-1`）、`S6-2`（同父单关闭售后与活跃子单退款双向防误解冻）、`S6-3`（同 `S1-6`）、`S6-4`（第 5 锁放行 `14/28`/售后已关闭合法单）、`S6-5`（拦截多子单父单 `sku_order_status=4` 已退子单）、`S6-6`（物流推进同步升格 `aftersaleState`，`confirmDouyinPickupCancelled` 幂等，撤件单条 try/catch 破毒丸）、`S6-7`（合包局部退单按 `aftersaleOrderIds` 撤退单而非 `externalOrderIds[0]`）、`S6-8`（撤件失败/`already_picked_up` 发手机告警）、`S6-9`（撤件态判定优先已揽收/运输中、收紧运单级取消正则）、`S6-10`（退单与回传运单竞态不丢活运单，挂 `cancel_pickup_pending` 与高危工单）、`S6-11`（同 `S3-6`）、`S6-12`（`refund_blocked` 不计连续失败熔断且发前探针先冻结隔离）、`S6-13`（`manual_hold` 新单保留 `pending_review`）、`S6-14`（心跳返回 `pendingCancelPickupCount` 绕过轻探针短路拉起撤件）、`S6-15`（`kit/stockLock.ts` 统一 `isRestockableStyle` 为 `riskClass !== "trial"`）。
  - **对账与库存回写（S7）**：`S7-1`（对账与异常上报透传 `parentExternalOrderId` 回退匹配，有未命中不推水位）、`S7-2`（`allocateUnassignedBacklogToWeavers` 仅向有余量织女注水扣减未派负载）、`S7-3`（锁仓下调钳位至 `lockStockNum` + 手机告警 + 10 分钟短退避，`channelRouter` 不吞防火墙/熔断错）、`S7-4`（轻探针短路满 60 分钟或云端安全库存下调仍执行压库存）、`S7-5`（商品列表补 `assertMatchedJson` fail-closed）、`S7-6`（库存抽屉补登录/验证码 DOM 检测）、`S7-7`（保留 `Order_Canceled` 负向退款行、排除已取消运单平均运费、未命中/CAS 冲突不推水位不标当日完成不归档）。
  - **总控台人机协同（S8）**：`S8-1`（同 `S4-1`）、`S8-2`（仅 `dispatchedWeavers > 0 && blockedExceptions === 0` 才销卡报喜，运费放行固定走 `confirm_once + humanConfirmed`，引擎原地更新同名卡片）、`S8-3`（对账不再清空未发 `awaiting_confirm` 卡片）、`S8-4`（WS 断连清凭证缓存，`resume-risk-pause` 强制重推有效 JWT）、`S8-5`（WAL 解锁重置当日发件槽位失败计数并自动续跑）、`S8-6`（`readyStats()` 补齐 `earliestDeadlineAt`/`doudianRiskTags` 临期加急识别）、`S8-7`（WS 建连/配置变化重绘设置页解除 `disabled` 并保护输入草稿）。

- [ ] **遗留与上线前必做（本轮未能在本地证明或需线上/真店配置）**：
  - [ ] **真店灰度补充验证（针对本轮行为变化）**：
    - 验证真实抖店 `/stock/manage/edit` 在 `lock_stock_num > 0` 时的真实约束语义（本轮已改为钳位至 `lockStockNum` 并告警）。
    - 验证多 SKU 商品走 DOM 抽屉兜底写库存时的列表行库存读回行为。
    - 观察发后 2.5s `parcelCenter` 回补是否存在宿主机与抖店服务器时钟偏移。
    - 核验 `prepareWeaverAddressSync` 退化到被动 CDP 且空响应时的地址簿兜底。
    - 核验合包新规则（同父单必合包、跨父单上限 `840` 分钟、单父单超限整包进 `manual_hold` 告警）、商家拒退（`27/29`）冻结待审、以及非 DOM 风控（导出加密/写接口验证）仅人工恢复的实操体验。
    - 上线无人值守前，在已登录抖店宿主执行一次运费账单只读抓包（`QuerySettlementList`），归档 1 份脱敏真实样本，核验线上报文是否稳定携带 `amountUnit` 或 `settlementAmountYuan`（若线上仅返回无单位整数 `settlementAmount`，先按实测字段补齐显式契约再切全自动）。
  - [x] **生产云端 Webhook 与总控台双处配置闭环（代码已落地）**：总控台「自动规则」保存/清空/开关手机推送 Webhook 时已同步调用 `admin.setAlertWebhook` 持久化至云端 `config/alertWebhook` 并展示云端同步状态（`env` / `db` / `none`）；云端 `cron.fiveMinuteWatchdog` 与每日定时任务统一采用 DB 非空地址优先、清空地址自动回退环境变量 `WXTZ_ALERT_WEBHOOK_URL`、`enabled=false` 显式关闭，且生产 `doctor` 强校验。上线前仍须在正式云环境挂载 `cloudbaserc.prod.json` 的 5 个 SCF 定时触发器。

## 2026-12-12 Round 3 全量八模块自动化发货审核与完善记录

> 基于 `v1.0.4`（`57feedb`）开展 M1–M8 全量八模块深度复核与收口完善（云端 + 共享 + 工作站 + 总控台 + 守护脚本）：

- [x] **M1 · 订单与售后进件**：同父单子单退款隔离防误杀健康兄弟单、同批合成子单父单退款拦截、已有订单改址风控挂起、多片 `.zip` 订单/售后包 Fail-Closed 合并与 `spotCoolMin` 精确生效；浏览器端 [douyinCsvParse.js](file:///Users/sparrow/wuxiantianzhen/packages/admin/src/douyinCsvParse.js) 与 `@wxtz/shared` 完整对齐（`parentExternalOrderId`、`商家已拒绝`/`退款失败`/`拦截中`/`待审核`/`待处理`/`待仲裁` 判活、`doudianRiskTags`/`buyerNote`/`promisedShipDeadlineAt` 提取、关闭/退款行过滤）；[console.js](file:///Users/sparrow/wuxiantianzhen/packages/admin/src/console.js) 多分片导表先提交全部退单分片再提交订单分片并双向索引 `parentExternalOrderId`（`M1-05`）。
- [x] **M2–M4 · 派单、履约与在线寄件内核**：强化派单锁与状态机流转保护、逐包运费一致性校验与发件防重放护栏、多单织女回补与发件链路加固。
- [x] **M5–M6 · 售后拦截、撤件与调度队列**：`cancelled_made` 孤儿待揽收运单自动在 `admin.overview` 与心跳暴露、合包部分退单精准隔离、小程序预约取件并发退款自动撤回、调度时钟与故障恢复闭环加固。
- [x] **M7 · 风控自愈、告警闭环与守护巡检**：新增云端 `admin.setAlertWebhook` 持久化（脱敏回显，DB 非空地址优先、清空地址自动回退环境变量 `WXTZ_ALERT_WEBHOOK_URL`、`enabled=false` 显式关闭，且生产 `doctor` 强校验）并在总控台「自动规则」打通本机 + 云端双端保存/清空/开关同步与状态指示（`M7-01`）；守护脚本休眠检测 Fail-Closed 收紧与看门狗告警全链路贯通。
- [x] **M8 · 对账、复式账本与总控台人机协同**：抖店运费对账自动记入复式账本 `EXP_SHIPPING_PLATFORM`、复合 `billKey` 交换律与 JSON/CSV 跨源去重（`M8-01` / `M8-02`）；总控台运费账单分片改用 `chunkBillsByTrackingNo` 严禁同运单号跨片撕裂（`M8-03`）；开放 7 项工作站自动化参数（主/兜底快递、单包运费上限、对账与早/晚发件钟点、自动库存巡航）实时编辑与动态钟点展示（`M8-04`）；新增 `admin.holdPackage` 与总控台「暂挂防自动发件」拦截按钮（`M8-05`）；补齐全部 13 类工作站异常卡片的一键闭环操作，含 `dispatch_ready` 确认发件波次按钮（`M8-06`）。
- [ ] **剩余生产投产运维项（仍须线上人工执行）**：
  - [ ] 正式云环境 `cloud1-d8g0zdtwsc86f0ed8` 挂载 [cloudbaserc.prod.json](file:///Users/sparrow/wuxiantianzhen/cloudbaserc.prod.json) 的 5 个 SCF 定时触发器（已在 Round 4 对齐 `Nodejs20.19` 与 `WXTZ_TCB_ENV_ID`），并补齐生产强密钥与微信模板 ID（以 `node scripts/doctor.mjs --prod` 全绿为准）。
  - [ ] 完成真店首笔单单/多单灰度发件、零点击导表与 Frontier 实时推送现场核验（见上方 P1 真店灰度清单）。

## 2026-12-12 Round 4 全量八模块自动化发货深度审核与根因清零

- [x] **M1–M8 共 83 项去重缺陷全部从根因修复并补齐 4 套回归单测**（见 [docs/11-自动化发货全模块审核问题与根因汇总.md](file:///Users/sparrow/wuxiantianzhen/docs/11-自动化发货全模块审核问题与根因汇总.md) 第 11 节及 `packages/{shared,cloud,workstation,admin}/src/__tests__/auto_ship_swarm_r4.test.ts`），覆盖生产 `WxCloudDbAdapter` 乘积不变量强守卫、织女小程序自寄承运商与动态 CST 时段、换发取消降级路由、损坏 WAL Fail-Closed、调度引擎防风暴与优雅关机、精准故障分类器与双端告警独立水位、有限公司免税刹车豁免与账单对账复式账本隔离。

## 2026-12-12 Round 5 全量八模块自动化发货深度审核与根因收口

- [x] **M1–M8 共 80 项去重缺陷（63 阻断 + 17 降级）全部从根因修复并补齐 4 套回归单测**（见 [docs/11-自动化发货全模块审核问题与根因汇总.md](file:///Users/sparrow/wuxiantianzhen/docs/11-自动化发货全模块审核问题与根因汇总.md) 第 12 节及 `packages/{shared,cloud,workstation,admin}/src/__tests__/auto_ship_swarm_r5.test.ts`），覆盖 `.zip`/多表 `.xlsx`/加密包 Fail-Closed、多单织女精确运单同步回传、`admin.releaseManualHold` 人工暂挂原位放行闭环、总控台离线云端直改手机告警、织女小程序无区县地址与售后冻结防护、`doctor.mjs --prod` 环境阶段与公网 Webhook 强门禁及 `manage-daemons.mjs` Node 版本与卸载等待加固。

## P2 · 发布前工程卫生

- [ ] 整理当前工作树改动，按功能波次执行 `git commit` 并打发布 Tag（保留回滚点）。
- [ ] 在微信开发者工具编译、上传并提审新版织女端 `packages/mp-weaver` 与买家端 `packages/mp-buyer`。
