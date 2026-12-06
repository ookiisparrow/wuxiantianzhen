# 07 技术架构与全量 Schema 终稿（开发蓝图）

> 版本：2026-12-06（整合 30 条根本意图、11-29 歧义排查定稿、11-30 9 问题拍板，2026-12-02/12-04 角色边界与多抖店定稿，2026-12-05 抖店商品卡与在线寄件主链路重构、`mp-weaver` 云环境主宿主与 7 位省码永久短码规范，以及 2026-12-06 多包裹防贴错闭环、Windows 11 运营端 + Chrome 侧边栏伴侣插件演进与 500 席位两阶段 LRU 热缓存定稿）
> 定位：**研发开工唯一技术权威文档**。整合了 `01-项目意图.md`、`03-项目设计.md`、`04-决策日志.md` 及律师合规定稿变更，消除全部历史冲突。外部依赖闸门与 2 项延后待讨论事项（`F-3` 单位经济与开工套装成本、`F-4` 免费毛线负余额边界；原 `F-2` 激励专题已随取消粉丝审核而关闭废止）见 `05-待办与风险.md`。

---

## 1. 总体架构与分期定位

### 1.1 主体与分期策略
| 阶段 | 主体 | 范围与核心链路 |
|---|---|---|
| **阶段 0（验证，立即并行）** | 个体户 | 3–5 位熟人织女；固定款（设计源头尽量不用额外辅料）；**抖店商品卡 + PC 原生在线寄件**（锁定 1 家主物流商聚单冲阶梯，对照试用 `service_id=50` 中通吉优惠寄）；运营审照；手工结款；合作毛线供应商选型与表格一件代发验证。 |
| **阶段 1A（一期 MVP，分两步上线）** | 个体户 | **以「抖店商品卡 + 在线寄件」为绝对主链路，小程序池前期定位为补充而非并行**：①**供需与准入**：设准入门槛且吸纳织女速度严禁超过获取订单速度；保留 `tagFlags`/`compositeScore` 字段，前期由运营按分手动放行进试钩与自费寄样终验，零保证金 `18+` 在线签约并由**平台自备开工套装（起步线材 + 二维码包装袋 + 封签）**寄出；前 500 位可上门取件织女签约**默认归入抖店织女池（主池，底层枚举兼容 `'live'`，天然主接抖店 + 兼接小程序补充单）**，统一签发 **7 位省码永久短码**（如 `ZJ26108`），须运营在抖店地址库录完发件别名 `D1-ZJ26108-姓名[-快递单字]` 并标 `synced` 方开放抖店派单（改址自动标 `dirty_addr_changed` 熔断）；②**两步上线与渠道分工**：**第一步（首销闭环，零阻塞）**仅需 **`mp-weaver`（设为正式云环境主宿主，工具类目更快过审，内置 `W-03` 审核台）+ `admin` Web + `cloud`** 即可跑通抖店商品卡全天滚动导单（早/午/晚多波次）+ 全天整点派单 + PC 原生在线寄件（Admin 按织女分组一键复制单号串/短码别名/智能地址串 + 聚单 1 家主承运商 + `包裹中心`/`查看账单` 双 CSV 回流；严禁微信小程序中转抖音验证码）；**第二步（补充链路随后接上）**再将纯粹买家端 `mp-buyer`（作为副端共享 `mp-weaver` 云环境，不阻塞首销）与微信支付接入，前期聚焦公域随袋护照码扫码认领沉淀、成品余货/退货站点清仓与创作者微信私域闪电直付单/测新款；快递 100 真实 API（`cOrder`/`bOrder`）前期低水位仅承接考级小样寄样与少量小程序补充单；③**核心质检与结算**：出货正侧 2 张照全量留档、平台分配审核人员（`reviewer`，入口采用 `W-03` 方案内置于 `mp-weaver`）单人三档快审（`exquisite`/`pass`/`reject`，2 小时未判转 `needs_admin` 弹运营秒审）、新手必审→抽检→熟手免审直发、定价预扣 3 元运费后 100% 净到手纯工价、快递揽收即计提免费毛线池、14 天网银批量代发、平台退货站点（抖店 7 天无理由先付部分+重售补尾款，丢件先结织女后理赔）。 |
| **阶段 1B（规模化增强，破 30–50 织女后按需开启）** | 个体户 | 在 1A 留好的 Schema 字段上按需打开：全自动相对分位放行（如前 30% 自动开闸）、纯毛线直绣自选定制工艺、图解单圈短视频讲解、语音工单，以及按真实订单量与主毛线供应商落地完善毛线代发体系（原 `F-2` 已关闭废止）。 |
| **阶段 2（放大迁移）** | 迁移有限公司 | 在织女扩至 20–30 人 / 月流水逼近 ¥5–8 万或引入外部独立商家（多商家代收分账防二清合规）前提前 1.5–2 个月启动有限公司升级；**微信小程序无需走「账号迁移」（不注销、不换 AppID）**：优先走工商「个转企·直接变更（保留原信用代码）」→「名称修正 + 变更备案」，若新设公司则走同账号「小程序主体变更」（**严禁提前注销个体户**以保法人扫脸免公证，按「先绑新公司商户号 → 旧户隔日无交易后解绑」实现支付不断链，7 天内重审类目与代码并注销原备案重备，微信开放平台不换绑保 `unionid`）；同步开通微信支付 `transfer-bills` 自动打款；以有限公司主体启动三方一致软著与抖店开放平台 API（`/order` 自动拉单 + `/address/create` 自动录地址免逐个验码；因抖店在线寄件 API 暂停新增，80–300 单/日发件层可配确定性非 Agent 半自动填选脚本人工点确认，300+ 单/日切顺丰/京东全国总对总月结电子面单或区域集货点）；外部创作者注册与独占授权分成、多独立商家持牌分账、团队（`orgId`）、区域点（`hubId`）、灵活用工/个税合规申报、B 端代钩。 |

### 1.2 Monorepo 结构与端职责
独立新仓，复刻小棉鸭验证过的工程骨架，包名作用域统一为 **`@wxtz/*`**：

```text
wuxiantianzhen/
├── packages/
│   ├── shared/          # 纯 TS：Fen 整数分、状态机规格、COLLECTIONS 常量、错误码、校验、时区(CST)
│   ├── cloud/           # 微信云开发云函数（TS + esbuild 打包），所有数据库读写唯一入口
│   ├── mp-buyer/        # 纯粹买家端小程序（电商类目，一级 2 Tab：天真市集 / 我的订单）：商城、余货专区、无利润专款账目、微信支付、手作实况与售后/客服（零审核与外部角色页面）
│   ├── mp-weaver/       # 织女/审核人员/创作者端小程序（工具类目）：接单、歌词式图解、成品照/袋码封签、线材申领与收货确认、收入 + 【W-03 隐藏入口审核人员工作台】 + 【内部图解编辑器】
│   └── admin/           # 运营 Web 后台（Vue 3 + Vite）：抖店 CSV 导入/回导、派单干预、漏斗与审照、待发货、线材导表、14 天结款、配置中心
└── scripts/             # verify-rw-cloud-bundles.cjs / deploy-fns.mjs / check-indexes.mjs / push-mp-preview.mjs
```

> **建仓防误连铁律（3 处必改）**：① `cloudbaserc.json` 禁用旧 `envId`（`cloudbase-d4gcssqbv06865479`）；② `project.config.json` 禁用旧 `appid`（`wxcbd2fb68b81bcfb1`），且为 `mp-buyer` 和 `mp-weaver` 分别配置独立 AppID（共用同一云环境）；③ 全部包作用域为 `@wxtz/*`。

### 1.3 6 条工程不变量（开发强约束）
1. **单源集合名册 + 全锁权限**：所有集合名定义在 `shared/src/collections.ts`；云数据库安全规则全部锁死（仅云函数可读写，客户端零直连 DB）。
2. **金额全链整数分 `Fen`**：严禁浮点数存储或计算金额；账本记录不可修改/删除，纠错只允许写冲正分录。
3. **唯一状态流转入口**：所有状态变更必须走 `cloud/src/kit/transition.ts` 的 DB 层 CAS 条件更新；任何一次性副作用（扣线材池、发通知、写账本、预约取件）严绑 `moved === true`。
4. **确定性 `_id` 幂等**：导单索引、派单尝试、线材申领、支付/退款回调、账本流水全部采用确定性主键，天然防重入与并发脏写。
5. **下单快照隔离**：订单包创建时把售价、工价、工时、色号、运费分摊写入 `itemsSnapshot`，后续修改商品/款式目录绝不影响在途与历史订单。
6. **主体迁移与跨端解耦**：`users._id` 严禁使用 `openid`，统一采用平台内部 `usr_<ulid>` + `phone` 唯一索引；订单、订单包、支付单、复式账分录与结款批次预留 `legalEntityId`（如 `sole_prop` / `ltd`）隔离新旧主体账簿与月度免税水位；微信支付适配器与 `/webhook/wxpay` 须支持按 `mchId` 路由多商户凭证，保障换公司后 7–15 天旧单原路退款零报错。
7. **双小程序云环境共享与微信发货回传**：双小程序同主体共用同一正式云环境时，**明确以 `mp-weaver` 为云环境主宿主**（工具类目先行上线跑通抖店商品卡首销），副端 **`mp-buyer`** 随后上线时必须使用 `new wx.cloud.Cloud({ resourceAppid, resourceEnv })` 环境共享初始化（不可裸调 `wx.cloud.init`）；实物微信支付订单在揽收转 `shipped` 时必须调用微信「小程序发货信息管理服务」`upload_shipping_info` 回传运单号，避免商户资金被冻结 10–15 天。

---

## 2. 跨端身份、角色与隔离边界

### 2.1 一账号多角色（`users.roles[]`）
一个自然人通过唯一 `userId` 贯通双端小程序，允许多角色共存：`buyer`（买家）、`weaver`（织女）、`reviewer`（平台分配审核人员）、`creator`（图解创作者）、`admin`（运营）。审核人员凭独立账号密码（`reviewers` 集合，Node `scrypt` 密码哈希 + 短时效 HS256 JWT）从 `mp-weaver` 隐藏入口登录，不要求先注册为织女。

* **登录归并规则**：客户端登录时先按当前端对应的 `buyerOpenid` 或 `weaverOpenid` 查 `users`；未命中时要求微信授权手机号（或短信验证），按 `phone` 匹配已有 `userId` 并补写该端 `openid`；若 `phone` 亦不存在则新建 `usr_<ulid>`。绑定微信开放平台后同步落库 `unionid`。
* **主体升级自愈（2026-12-05 官网实核更新）**：将来个体户升有限公司时，微信小程序走同账号**「小程序主体变更」**（或工商个转企保信用代码走**「名称修正」**），不注销原小程序且 AppID/`openid` 保持不变，且只要不更换微信开放平台账号则 `unionid` 亦不变；即便极端情况新设 AppID 导致 `openid` 变更，仍可通过 `users._id` + 唯一手机号（配合受控迁移换绑开关）无缝归并老用户，历史订单、信用分、线材池余额与账本零丢失。

### 2.2 五条硬安全与合规隔离线
| 隔离项 | 强制技术实现 |
|---|---|
| **织女看不到买家明文信息** | `addresses` 集合仅云函数可读；`mp-weaver` 所有接口只返回 `buyerProvince`、`buyerCity`，绝不吐出姓名/手机/详细地址。抖店订单系统本身不落买家明文地址。 |
| **禁止自买自接（防刷单）** | 派单候选过滤硬条件：`orderPackage.buyerUserId !== candidate.userId`（为空则不限制，抖店订单无 `buyerUserId`）。 |
| **图解防外泄** | 仅队首订单包（`queueSeq === 1` 且 `status === 'making'`）可请求图解接口；图片下发 5 分钟短时效私有云存储 URL；前端叠全屏织女工号水印 + 开启 `wx.setVisualEffectOnCapture` 防截屏/录屏。 |
| **审核人员盲审隔离与防自审** | 审核人员账号由后台 `admin.upsertReviewer` 统一签发（`reviewers` 集合，`scrypt` 哈希 + 短时效 JWT），入口采用 `W-03` 方案藏于 `mp-weaver` 第 4 Tab「我的」→ `pages/about` 底部版本号连点 5 下（并在 `pages/funnel` 欢迎页底脚提供 5 连击兜底），进入 `pages/reviewer-login` 登录后切换至专职 2-Tab `pages/reviewer` 工作台（左上角常驻「退出审核」）；`mp-buyer` 严禁调用 `reviewer.*` 接口（一律返回 `FORBIDDEN`）；审核接口严禁下发 `weaverId`/`weaverNo`/昵称；服务端同时按调用方 `weaverOpenid` 对应用户与账号 `boundUserId` 双重拦截自审本单；保留约 2 秒隐形浏览防误触管控（`dwellMs >= 2000`，取消生硬 8 秒倒计时）后执行三档快判（`exquisite` 很精致 / `pass` 合格可发 / `reject` 需返工+必选问题部位标签 `REVIEW_REJECT_PART_TAGS`）。 |
| **UGC 图片内容安全与压缩** | 凡跨用户展示的上传图片（作品照、成品照、售后图等）强制接入微信 `security.mediaCheckAsync` 图片内容安全审核（防小程序提审拒审）；前端上传前统一压缩至 ≤500KB 控制云存储流量成本。 |

### 2.3 `admin` Web 后台鉴权方案
Web 端无微信 `OPENID`，严禁前端暴露任何云开发密钥。`admin` 所有请求经云函数 HTTP 触发器/云托管网关进入，采用**管理员账号密码 + 短时效 JWT（或微信扫码绑定 `roles` 含 `admin` 的账号）**双重校验；所有写操作写入 `auditLog`。

### 2.4 织女端歌词图解「后台听书 / 小窗追剧」伴随体验硬规范（不做独立 App）
阶段 0 与阶段 1 坚决采用微信小程序（规避独立 App 的企业主体限制、ICP 备案、软著与双端商店长审核），通过以下 4 条前端工程硬约束实现准原生伴随体验：
1. **严禁抢占系统音频焦点**：图解与工作流页面不挂载任何自动发声或独占音频焦点的 `<video>`/媒体组件；翻圈与步进反馈统一采用轻微触感震动 `wx.vibrateShort({ type: 'light' })`；若未来增加提示音效，必须前置调用 `wx.setInnerAudioOption({ mixWithOther: true, obeyMuteSwitch: false })` 开启混音，**100% 保证喜马拉雅/小宇宙/番茄畅听/微信读书等后台有声书与播客不断流**。
2. **自动保持屏幕常亮**：进入歌词图解页自动调用 `wx.setKeepScreenOn({ keepScreenOn: true })`，退出页面恢复默认，避免织女双手绕线时频繁黑屏锁机。
3. **OLED 深色护眼省电模式**：图解页内置深色底（黑底浅字）一键切换并记忆偏好，降低连续数小时屏幕常亮的电量消耗与夜间视觉疲劳。
4. **画中画小窗（PiP）与安卓分屏布局适配**：将“当前高亮圈针数”与超大“下一圈”交互热区排布在屏幕**中下部**，顶部预留安全留白区以避让 iOS/Android 视频 App 的右上角画中画追剧小窗，同时自适应安卓系统上下分屏的矮视口高度。

---

## 3. 全量数据库 Schema（26 核心集合 + 4 系统集合）

> 约定：时间字段统一为 UTC 毫秒时间戳（`number`），展示与业务日界线统一按 `CST (UTC+8)` 计算；金额字段均以 `Fen` 结尾（整数分）。

### 3.1 账号、地址、准入漏斗与审核人员（4 集合）

#### 1) `users`
* `_id`：`usr_<ulid>`（**平台内部主键，禁用 `openid`**）
* 核心字段：
  * 身份与跨端：`buyerOpenid?`, `weaverOpenid?`, `unionid?`, `phone`（唯一索引）, `nickname`, `avatarFileId`
  * 角色与标签：`roles: ('buyer'|'weaver'|'reviewer'|'creator'|'admin')[]`, `tags: string[]`
  * 分级实名：`verifyLevel: 'none' | 'phone' | 'payee' | 'full'`, `realName?`, `idCardHash?`, `bankCardEncrypted?`（仅云函数解密，供结款导出）
  * 织女属性：`weaverNo?`（**2026-12-05 定稿 7 位永久短码**：`2位国标省码 + 2位入驻年份 + 3位避4递增序号`，如 `ZJ26108`、`JS26115`，正则 `/\b[A-Z]{2}\d{5}\b/`，终身唯一不可变，详见下节 §3.1.1）, `regionCode?: 'jzh' | 'north' | 'sw_ygc' | 'nw' | 'south_central'`, `poolTier?: 'priority' | 'reserve' | 'disqualified'`（筛选后相对分位与淘汰标记池位）, `shippingMode: 'auto_pickup' | 'self_dropoff'`（在准入考核摸底核验能否上门取件：能上门标 `auto_pickup` 进抖店织女池；村镇不上门无法走抖店在线寄件，仅在商务核实支持「隐私寄件码」后开通 `self_dropoff` 归入 `mp` 补充池，否则暂留储备池）, `pool?: 'live' | 'mp'`（**2026-12-05 定位反转**：业务语义上 `'live'` 即**抖店织女池（主池）**，前 500 位可上门织女签约默认归入 `'live'` 且天然双接抖店单与小程序补充单；`'mp'` 降级为**前期补充池**，仅承接抖店乡镇盲区但快递 100 可达或暂未录地址/满 500 溢流缓冲织女；数据库底层枚举暂保留 `'live' | 'mp'` 兼容）, `poolRank?`, `cityQuotaKey?`（`省-市`）, `funnelStage: 'none'|'apply_entry'|'wait_tier'|'trial_make'|'sample_inspect'|'wait_capacity'|'pending_contract'|'approved'|'rejected'`, `ageConfirmedAt?`, `contractSignedAt?`, `contractVersion?`, `acceptingOrders: boolean`, `acceptsTrial: boolean`（阶段 2）, `restDays: string[]`（`YYYY-MM-DD`）, `dailyCapacityMin: number`, `speedFactor: number`（初始 `1.0`，按近 10 单实际耗时在 `0.6 ~ 1.3` 平滑微调）, `stockQuota: Record<string, number>`, `savedYarnDraft?: Record<string, number>`（可领 `1–2` 团毛线时预先记下的色号与团数草稿；满 `3` 团提交寄出后自动清空，不统计织女家中余线克重）, `unusedBagStickerCount?: number`（剩余可用袋码数，低于阈值触发独立补寄）, `consecutiveCleanOrders: number`（连续合格零返工单数，用于驱动新手必审→抽检→熟手免审三阶跃迁；遇质量差评归零回退）, `excellentRateBp: number`（近 N 单三档快审「很精致」占比万分比，用于熟手免审与高品控优单派发）, `qcTier: 'required' | 'sampled' | 'skip'`（新手逐单必审、连续满 10 单进 20% 抽检、连续满 20 单且高精致率达标升熟手免审直发）, `creditScore: number`（辅助排序分，初始 `100`）, `activityScore: number`（近期接单响应率与活跃度评分，用于动态调节派单确认等待窗口时长，取代强制停单惩罚）, `offerWindowMin: number`（动态派单确认时长分钟，高活跃给 `60`，低活跃逐步缩短如 `30` / `15` 防长时间占单）, `consecutiveTimeouts: number`, `doudianShopId?: string`（多抖店扩展标识如 `D1`/`D2`，每店活跃地址上限 500 织女、不够开新抖店）, `doudianAddressAlias?`（**动态运营发件别名，不给买家看**：常规主物流商拼为 `{doudianShopId}-{weaverNo}-{realName}` 如 `D1-ZJ26108-王秀英`，乡镇兜底/特殊快递自动附单字尾标如 `D1-ZJ26108-王秀英-邮`）, `doudianAddrSyncState?: 'pending_sync' | 'synced' | 'dirty_addr_changed' | 'cold_evicted' | 'retired'`（**派单硬门禁与 500 席位两阶段换血，2026-12-06 实测定稿**：抖店单仅可派给 `pool === 'live' && shippingMode === 'auto_pickup' && doudianAddrSyncState === 'synced'` 且匹配 `doudianShopId` 的织女；织女改址自动标 `dirty_addr_changed` 熔断抖店派单。因 12-06 实测确认**个体户网页端每次新建地址（含删旧后同号重加）均强制收短信验证码**，个体户期严禁高频踢短休织女，仅对确认退出/改址/关接单≥30天零在途单/僵尸号过 3 把硬锁（零在途单 + 非默认退货地址 + 短码唯一）后删旧并标 `cold_evicted` 冷降级（保留账号与短码，仍可接小程序补充单，重回抖店须补 1 次验码）；**升有限公司接官方 `/address/create` 免验码 API 后**，冷织女恢复接单/接单瞬间 100ms 无感热换入并重标 `synced`，配合 Windows 11 插件按水位滞回 `460→400` 批量删旧，将单店 500 存量升级为热并发缓存、稳挂 1,500–2,500 总注册织女）, `defaultSendAddrId?`
  * 预留字段：`orgId?: string`（二期团队）, `creatorLevel?: number`, `firstReferrerCreatorId?: string`（**2026-12-04 预留**：记录新客首次引流创作者，支撑 30 天破圈拉新分润）, `firstReferrerExpireAt?: number`
* 索引：`phone (unique)`, `buyerOpenid (sparse unique)`, `weaverOpenid (sparse unique)`, `unionid (sparse)`, `weaverNo (sparse unique)`, `(pool, acceptingOrders, funnelStage)`

##### §3.1.1 织女永久短码与抖店动态别名编码规范（2026-12-05 定稿）
1. **双层分离原则**：
   * **永久短码 `weaverNo`（7 位，终身不变）**：`2位国标省码字母 + 2位入驻年份 + 3位递增序号`，示例 **`ZJ26108`**、**`JS26115`**、**`SC26102`**。
     * 序号按省每年从 **`101`** 起跳，自动跳过所有包含数字 **`4`** 的号段（每省每年容纳 729 位，天然掩盖早期冷启动真实人数并照顾中老年织女习惯）；
     * 严格校验正则 **`/\b[A-Z]{2}\d{5}\b/`**：2 位字母锚点彻底杜绝在抖店在线寄件「联系人 + 手机号 + 详细地址」联合搜索框中与手机号子串、门牌号或邮编撞车，确保脚本/Agent 一次搜索 **`matches.length === 1` 唯一命中**并可做发前读回断言；
     * 省码天然表达大区归属且零记忆成本，并与买家侧「仅露省份 + 织女工号、绝不露地级市」隐私红线严丝合缝；跨省搬家不换工号（系统派单永远读实时收发地址）。
   * **抖店动态发件别名 `doudianAddressAlias`（仅后台与抖店地址库使用，严禁展示给买家）**：
     * 常规主物流商：**`{店铺号}-{短码}-{织女真实姓名}`**（如 `D1-ZJ26108-王秀英`）；
     * 乡镇兜底或特殊承运商：**`{店铺号}-{短码}-{织女真实姓名}-{快递单字}`**（如 `D1-ZJ26108-王秀英-邮` / `-圆`），让运营与发件脚本 0 秒读尾标切承运商；调店、换快递、退池重进只改别名、不换永久短码。
2. **严禁编入永久短码的 4 类信息**：① 质检免审等级 / 信用分 / 优劣池位；② 地级市 / 区县 / 手机号尾号；③ 渠道池归属（抖店池 / 小程序池）或抖店序号；④ 单日产能 / 擅长款 / 定制技能标签。
3. **31 省区市标准 2 位大写省码表（对齐 GB/T 2260 / ISO 3166-2:CN，零重码）**：
   * **江浙沪核心区（`jzh`）**：上海 `SH`、江苏 `JS`、浙江 `ZJ`、安徽 `AH`
   * **北方区域（`north`）**：北京 `BJ`、天津 `TJ`、河北 `HE`、山西 `SX`、内蒙古 `NM`、辽宁 `LN`、吉林 `JL`、黑龙江 `HL`、山东 `SD`、河南 `HA`
   * **云贵川西南区（`sw_ygc`）**：重庆 `CQ`、四川 `SC`、贵州 `GZ`、云南 `YN`
   * **西北方向（`nw`）**：西藏 `XZ`、陕西 `SN`、甘肃 `GS`、青海 `QH`、宁夏 `NX`、新疆 `XJ`
   * **华南华中区（`south_central`）**：福建 `FJ`、江西 `JX`、湖北 `HB`、湖南 `HN`、广东 `GD`、广西 `GX`、海南 `HI`
4. **全链路 8 大核心复用场景**：
   1. 抖店在线寄件脚本/Agent 唯一搜索定位（`matches.length === 1`）与发前文本断言防误选发件地；
   2. 抖店 `包裹中心` 与 `在线寄件账单` 双 CSV 反向对账兜底（手工拆单/补发/重名织女直接按短码正则归因）；
   3. 线下逆向拆箱秒认人（抖店 7 天退货回退货站点撕面单后凭随袋小卡短码定位原织女触发二段结款；考级实物小样包裹纸条防无主件）；
   4. 微信好友备注（`短码-姓名`）与社群沟通零重名索引；
   5. 14 天网银代发附言（`ZJ26108-2612上`）与毛线供应商每周代发表对账主键；
   6. 买家公域随袋手作护照卡（`No. ZJ26108 · 浙江`）扫码认领沉淀小程序，并在全程双盲隔离下支撑「同织女复购优先（`matchTier: 'repeat'`）」；
   7. 抖店买家咨询与晒图好评的极速定位与脱敏正向回传；
   8. 定制袋码批次前缀（防代钩串袋）、满屏图解防泄密水印与断档/疑假成品白纸手写拍照核验。

#### 2) `addresses`（仅云函数可读，加密/隔离）
* `_id`：`addr_<ulid>`
* 字段：`ownerUserId`, `type: 'buyer_recv' | 'weaver_send'`, `contactName`, `contactPhone`, `province`, `city`, `district`, `detail`, `isDefault: boolean`, `createdAt`, `updatedAt`
* 索引：`(ownerUserId, type)`

#### 3) `recruitFunnel`（标记淘汰 + 无固定及格线动态分位排名 + 实物终验漏斗，2026-11-29 歧义排查定稿）
* `_id`：`funnel_${userId}`（确定性主键）
* 字段：
  * `userId`, `stage: 'apply_entry' | 'wait_tier' | 'trial_make' | 'sample_inspect' | 'wait_capacity' | 'pending_contract' | 'approved' | 'rejected'`, `silentPool: 'priority' | 'reserve' | 'disqualified'`（前台零挫败感、全国报名零拦截；命中硬淘汰标记进 `disqualified`，未淘汰但低于当前放行分位进 `reserve` / `wait_tier`）
  * 第 1 步（标记类题 + 打分类题 + 带手写日期纸条旧作，无固定及格线）：`regionCode`, `ageConfirmed: boolean`（年满 18 周岁准入确认）, `tagFlags: string[]`（标记类结果，含硬淘汰标记与地域/上门属性标记）, `isDisqualified: boolean`（命中任一硬淘汰标记即完全拒绝）, `aestheticScore: number`, `patternQuizScore: number`, `compositeScore: number`（内部综合排序分，不设死分数线）, `percentileRank?: number`（全池相对分位，如 `0.22` 表示前 22%；高品控常规单默认放行前 30%，其余 70% 进 `wait_tier` 等候匹配低品质门槛单或继续重考提分）, `retakeCount: number`, `portfolioAttempts: number`（≤2）, `portfolioReviewId?`
  * 第 2 步（**仅达当前优先放行分位如前 30% 可进入**，专用非卖品考级小样正侧 2 张照初验，绝不外泄在售爆款商业图解）：`examSampleCode: string`, `trialAttempts: number`（≤2）, `trialReviewId?`, `trialPassedAt?`
  * 第 3 步（**最后一道真实履约核验关**：自费寄考级小样实物终验 + 快递上门取件能力摸底打标 + **同步落库家庭住址**）：`sampleAttempts: number`（≤1，邮费自理）, `sampleShippingMode?: 'auto_pickup' | 'self_dropoff'`, `sampleTrackingNo?`, `sampleReceivedAt?`, `sampleInspectResult?: 'pass'|'fail'`（**实物未通过不拉黑，退回 `wait_tier` 优先放行标准之下**继续等候低门槛单或重考）。预约快递上门寄样时直接写入织女 `addresses` 默认取件/收货地址（`defaultSendAddrId`），供后续寄送新手包、领毛线与正式单上门取件全链复用。
  * 第 4 步（供需阀门核验 + **确认接单前必签零押金电子合同《织女订单承揽合作协议》**）：读取 `config/recruitGate`（严守「吸纳织女速度不超过获取订单速度」，单量不足先停在 `wait_capacity` 等候池排号，单量充足开闸进 `pending_contract`）；**签署合同后即刻进入接单工作台**。因为手机号（登录时已授权）与家庭住址（寄样预约快递上门时已落库）均已齐备，90%+ 织女只需 **1 屏核对寄送地址并勾选年满 18 周岁签署合同**即可开通（仅村镇自寄未留地址时自动前置 1 步 `wx.chooseAddress` 补填地址）；**开工前不采集身份证号，收款储蓄卡延后至首次有待发手工费时再绑定（姓名自动带出收货人）**。字段：`contractSignedAt?`, `contractVersion?`, `starterKitShipmentId?`（签约自动触发平台寄送**自备开工套装**：起步线材 + 背印合规标识二维码包装袋 + 防拆封签 + 刻度卡 + 工号纪念卡，彻底解决新手有袋无线断点，套装成本纳入 `F-3` 核算；在途期允许白纸尺子手写编号过渡）
  * （历史保留字段）：`depositStatus?: 'abolished'`
  * `firstOrderPkgId?`, `updatedAt`
* 索引：`(stage, updatedAt)`, `(silentPool, stage)`, `(isDisqualified, compositeScore)`

#### 4) `reviewers`（平台审核人员账号档案：`ReviewerAccountDoc`）
* `_id`：`revacc_${username}`（确定性主键，规范化为小写并去除首尾空格）
* 字段：`username: string`（平台分配登录名）, `displayName: string`（审核台显示名）, `passwordHash: string`（`scrypt` 盐哈希，格式 `scrypt$<saltHex>$<hashHex>`，严禁下发给客户端）, `status: 'active' | 'disabled'`, `boundUserId?: string`（可选绑定自然人 `userId`，供服务端叠加阻断自审）, `todayCount: number`, `todayDate: string`（`YYYY-MM-DD`，按 CST 日切重置）, `totalCount: number`, `exquisiteCount: number`, `passCount: number`, `rejectCount: number`, `createdAt: number`, `updatedAt: number`
* 入口与权限边界（2026-12-04 采纳 `W-03`）：入口置于 `mp-weaver` 第 4 Tab「我的」→ `pages/about` 底部版本号连点 5 下（同步在未报名织女可见的 `pages/funnel` 欢迎页底脚提供 5 连击兜底），跳转 `pages/reviewer-login` 输账密登录（非织女 `openid` 亦可登录），换取短时效 HS256 JWT 后进入专职 2-Tab `pages/reviewer` 工作台（左上角常驻「退出审核」随时切回织女端）。`mp-buyer` 严禁调用 `reviewer.*` 接口（返回 `FORBIDDEN`）；历史粉丝考核与积分体系（原 `F-2`）已废止。
* 索引：`(status, todayDate)`, `boundUserId (sparse)`

---

### 3.2 款式、商品、图解与余货（4 集合）

#### 5) `styles`（款级主数据）
* `_id`：`<skuCode>`（如 `TZ-SASA-01`，与抖店商家编码一致）
* 字段：
  * 基础与工时：`name`, `riskClass: 'core' | 'trial'`（阶段 1 仅 `core`）, `standardMin: number`（标准工时分钟）, `patternId`
  * **线材克重 BOM 与源头去辅料化原则（2026-11-29 更新）**：`yarnBom: Array<{ yarnCode: string, netWeightG: number }>`（每色实测净耗克重，整数克）, `wasteRateBp: number`（默认 `1000` 即 10%）, `extraAccessoryCostFen: number`（**产品研发源头尽可能减少直至不用额外辅料**，五官等优先用毛线钩绣完成，常规纯毛线款本项为 `0`）
  * **自动核算材料费与线材池计提**：
    * 单色含损耗克重：`consumedG = ceil(netWeightG * (10000 + wasteRateBp) / 10000)`
    * 单件材料费 `materialCostFen = sum( ceil(consumedG * yarn.unitCostFen / yarn.unitWeightG) ) + extraAccessoryCostFen`
    * `yarnPoolAccrualFen`（每单划入织女线材池，**≥ `materialCostFen` 且直接计入产品定价成本**，从数学上保证线材池永不亏空）
  * 费用、无利润专款标识、博主把关与版权：`isZeroProfitSku: boolean`（直播间与小程序商城同步售卖同一批无利润专款并公开成本构成，常规商品为 `false` 保留合理平台毛利且不公开成本拆解；全端禁用「零抽佣/公益/慈善」字眼）, `craftFeeFen`（**100% 净到手纯工价**：已在定价拆解中预扣抽佣、包装费、3 元运费分摊与平台运营费，结算时严禁二次扣减 `weaverShipShareFen`）, `customCraftBonusFen`（买家开启纯毛线直绣定制时给织女的额外净工价）, `royaltyFen`（创作固定分成，自有款为 0）, `creatorQcFeeFen`（预留接缝：博主亲自审照把关分成，自有款为 0）, `trafficCommissionBp`（预留接缝：博主自带流量成交分成万分比）, `creatorUserId?`（原创手工博主 `userId`）, `tutorialVideoUrl?`（博主教学视频）, `qcOwner: 'reviewer_or_admin' | 'creator_led'`（开启 `creator_led` 时该款成品照与试做照直接推给原创博主把关，超时运营兜底）, `requiresEnrollment: boolean`（是否限量报名特色材料款）, `enrollmentQuota?: number`, `enrollmentMinOrderCount?: number`, `weaverShipShareFen`（定价拆解明细备查字段，如 `300` 分，**仅作成本拆解展示与归集，严禁从 `craftFeeFen` 二次倒扣**）, `ownerType: 'platform' | 'creator'`, `licenseDocId`, `status: 'draft' | 'active' | 'archived'`

#### 6) `products`（小程序买家端上架商品：同步无利润专款 + 纯毛线直绣自选定制）
* `_id`：`prod_<ulid>`
* 字段：`skuCode`, `saleType: 'made_to_order' | 'ready_stock'`（定制排单 3–5 天发 / 成品余货专区 48h 发）, `allowCustomOption: boolean`（销售页内置消费者自选定制开关，采用**纯毛线直绣 1–3 位字母/数字**，零新增木牌等额外辅料；不选定制支持防拆封签完好 7 天无理由退货，选定制收取 `customFeeFen` 且下单前须由买家非默认主动勾选不可退确认框落库留痕，定制内容同步透传至织女接单/图解页与审核人员审照页）, `customFeeFen?: number`, `isZeroProfitDisplay: boolean`（与直播间同款同价的无利润公开账目专款为 `true`）, `costBreakdownPublic?: { craftFeeFen: number, materialFeeFen: number, packAndShipFen: number, platformServiceFeeFen: number }`, `qualityGradeNoticeVersion: string`（公示《三级质量分级标准》版本）, `title`, `coverFileIds: string[]`, `detailFileIds: string[]`, `priceFen`, `buyerShipFeeFen`, `etaText: string`（默认“下单后 3–5 天内发出”或“现货 48 小时内发出”）, `sortOrder`, `isOnSale: boolean`, `updatedAt`
* 索引：`(isOnSale, saleType, sortOrder)`, `skuCode`

#### 7) `patterns`（歌词式图解）与 `patternModules`（可拼装图解部件库）
* `patterns._id`：`pat_<ulid>`；字段：`skuCode`, `version`, `sourceModuleIds?: string[]`, `parts: Array<{ partName, moduleId?, steps: Array<{ rowNo, text, stitchCount?, note?, imageFileId?, tipVideoUrl?, tipLabel? }> }>`（**特殊钩织技巧行支持挂载 `tipVideoUrl` 短视频直观讲解**，织女点按才弹出播放，平时不自动发声抢音频焦点）, `authorUserId`, `copyrightDocId`, `status: 'draft' | 'approved'`, `updatedAt`
* `patternModules._id`：`mod_<code>`；字段：`name`, `category: 'body' | 'head' | 'outfit' | 'accessory' | 'joint'`, `standardMin`, `yarnBom: Array<{ yarnCode, netWeightG, slotKey? }>`（支持按 `slotKey` 换色定制）, `extraAccessoryCostFen`, `steps`, `authorUserId`, `status`——由 `@wxtz/shared` 的 `composeModularPatternAndBom()` 自动合并局部工时、局部克重 BOM 与歌词步骤。

#### 8) `weaverStock`（织女成品余货与淡季配额预备现货，带并发防超卖预占锁）
* `_id`：`stock_${weaverId}_${skuCode}`（确定性主键）
* 字段：`weaverId`, `skuCode`, `availableQty: number`（可售现货数）, `reservedQty: number`（下单未支付预占数，15 分钟超时释放）, `reservations: Array<{ orderId, qty, expireAt }>`, `items: Array<{ sourceType: 'cancelled_order' | 'premade_quota', sourcePkgId?, reviewId?, createdAt, clearedAt? }>`（支持取消转余货 + 常青款淡季配额预做现货，售出后按正常签收周期结款）, `oldestCreatedAt: number`（超 7 天未清触发直播专场提醒）, `updatedAt`
* **防超卖硬约束**：小程序现货下单必须执行 DB 原子条件更新 `where({ _id, availableQty: _.gte(qty) }).update({ availableQty: _.inc(-qty), reservedQty: _.inc(qty) })`；未支付超 15 分钟由定时任务释放回 `availableQty`。
* 索引：`(skuCode, availableQty)`, `(availableQty, oldestCreatedAt)`

---

### 3.3 订单、派单、质检与物流（7 集合）

#### 9) `orders`（买家订单主表，与 `orderPackages` 一对多）
* `_id`：`ord_<ulid>`
* 字段：`channel: 'douyin_online' | 'mp_wechat'`, `legalEntityId?: string`（**2026-12-05 预留**：`sole_prop` / `ltd`，隔离个体户与公司账簿及免税水位）, `doudianShopId?: string`（多抖店隔离，如 `D1`/`D2`）, `externalOrderId?`（抖店订单号）, `buyerUserId?`（小程序订单必填）, `referrerCreatorId?`（预留接缝：短视频/专属码/短口令引流归因的手工博主 `userId`）, `receiverAddrId?`（小程序订单引用 `addresses._id`）, `productId?`, `skuCode`, `qty: number`（小程序首版一单一款）, `customSpec?: { type: 'yarn_embroidery', text: string, yarnCode?: string, customFeeFen: number, nonReturnConsentAt: number }`（买家自选纯毛线直绣定制，零新增辅料，非默认勾选不可退留痕）, `totalPaidFen`, `buyerShipFeeFen`, `paymentId?`, `status: 'unpaid' | 'paid' | 'fulfilled' | 'refunding' | 'refunded' | 'closed'`, `paidAt?`, `createdAt`, `updatedAt`
* 索引：`(buyerUserId, createdAt)`, `(channel, status, createdAt)`

#### 10) `orderPackages`（核心履约单元——订单包）
* `_id`：`pkg_<ulid>`
* 字段：
  * 来源与归属：`channel: 'douyin_online' | 'mp_wechat'`, `doudianShopId?: string`（多抖店归属，如 `D1`/`D2`）, `poolTarget: 'live' | 'mp'`, `orderIds: string[]`, `externalOrderIds: string[]`, `buyerUserId?`, `buyerProvince`, `buyerCity`, `mergeKey?`（抖店合单 `sha256`）
  * 下单快照：`itemsSnapshot: Array<{ skuCode, qty, standardMin, yarnBomSnapshot: Array<{ yarnCode, consumedG }>, materialCostFen, craftFeeFen, customSpec?: { text: string, yarnCode?: string, customCraftBonusFen: number }, yarnPoolAccrualFen, weaverShipShareFen, saleType }>`, `totalMin: number`（`craftFeeFen` 为 100% 净到手纯工价，严禁结算再扣 `weaverShipShareFen`）
  * 状态与派单：`status`（见 §4.1）, `assignedWeaverId?`, `queueSeq?: number`（单线串行执行锁：织女可接取多个订单包排队，但同一时间仅 `queueSeq === 1` 可打开图解制作及寄出，上一单封袋准备待发后才解锁下一单）, `isReadyStockReuse: boolean`, `attemptCount: number`, `reviewMode: 'required' | 'sampled' | 'skip'`（按连续零返工三阶决定；`skip` 免审单仍须拍正侧 2 张照落库留档与 pHash 查重，仅免等审核直接装袋）
  * 实物绑定与时间：`bagQrCode?`, `orderConfirmDocId?`（每单接单同步生成电子《订单确认单》留痕）, `dispatchableAt`, `acceptedAt?`, `dueAt?`（付款+14 天）, `shippedAt?`, `signedAt?`, `settleEligibleAt?`（签收+7 天）, `settledBatchId?`, `version: number`（CAS 乐观锁）
* 索引：`(status, poolTarget, dispatchableAt)`, `(assignedWeaverId, status, queueSeq)`, `(status, settleEligibleAt)`, `(channel, mergeKey, status)`

#### 11) `externalOrderIndex`（外部订单幂等去重表）
* `_id`：`${channel}:${externalOrderId}`
* 字段：`orderId`, `packageId`, `createdAt`

#### 12) `dispatchOffers`（派单邀约记录）
* `_id`：`offer_${packageId}_${attemptNo}`（确定性主键）
* 字段：`packageId`, `attemptNo`, `weaverId`, `matchTier: 'stock' | 'repeat' | 'same_province' | 'same_region' | 'national'`, `status: 'pending' | 'accepted' | 'rejected' | 'timeout' | 'cancelled'`, `offeredAt`, `smsReminderSentAt?`（超时前 10 分钟补发短信标记）, `expireAt`（按织女 `offerWindowMin` 动态计算：高活跃 `+60` 分钟，低活跃逐步缩短如 `30` / `15` 分钟防占单）, `respondedAt?`, `yarnAvailabilityConfirmed: boolean`（注：线团无条码可扫，色号归属由小程序领线记录掌控，接单仅确认手头有余量）
* 索引：`(status, expireAt)`, `(weaverId, status)`

#### 13) `photoReviews`（统一审照单：正侧 2 张照全量留档 + 单审核人员三档快审 + 看图说话驳回 + 2 小时 SLA 升级）
* `_id`：`rev_<ulid>`
* 字段：`scene: 'shipment_qc' | 'funnel_portfolio' | 'funnel_trial'`, `targetId`（`packageId` 或 `funnelId`）, `weaverId`（仅后端自审拦截与流转用，**严禁下发给审核人员客户端**；服务端同步比对调用方 `weaverOpenid` 对应用户与审核账号 `boundUserId` 自动拦截自审）, `skuCode?`, `customEmbroideryText?`（若为买家自选纯毛线直绣定制单，同步下发给审核人员核对字母无误）, `photoSlots?: { frontOnScaleCard: string, sidePlumpness: string }`（正侧 2 个角度：正面压标准刻度卡验尺寸造型、侧面轻捏验立体饱满度与收口）, `photoFileIds: string[]`, `imageHashes: string[]`（pHash 跨单/跨织女查重，**免审单同样落库防老图复拍与售后留证**）, `duplicateFlag: boolean`, `exifMeta?: object`, `isCalibrationSample: boolean`, `isPublicStandard?: boolean`, `requiredVotes: number`（**默认 `1`**，单名平台审核人员一次终判即经 CAS 流转 `photoReviews` 与 `orderPackages`）, `slaDeadlineAt: number`（默认提交 +2 小时；超 2 小时仍处于 `pending` 自动升级为 `needs_admin` 弹运营秒审）, `voteCount: number`, `status: 'pending' | 'needs_admin' | 'approved' | 'rejected' | 'archived_skip'`（`archived_skip` 用于熟手免审单留档）, `verdict?: 'exquisite' | 'pass' | 'reject'`（`ReviewVerdict` 三档快审结论：`很精致` / `合格可发` / `需返工`）, `rejectPartTags?: string[]`（选 `reject` 时必选至少 1 项 `REVIEW_REJECT_PART_TAGS`：`尺寸超差`/`五官歪斜`/`瘪塌露棉`/`收口线头`/`脏污杂色`/`直绣字母有误`，禁止纯抽象文字评语）, `comparisonPhotoPair?: { goodFileId: string, badFileId: string }`（「看图说话」正误实拍对比图）, `rejectReason?`, `finalDecisionBy?`, `version: number`（CAS 乐观锁）, `createdAt`, `decidedAt?`
* 索引：`(status, slaDeadlineAt)`, `(status, scene, createdAt)`, `imageHashes`, `(targetId, scene)`

#### 14) `reviewDecisions`（审核人员三档审照决议：`ReviewDecisionDoc`）
* `_id`：`dec_${reviewId}_${reviewerId}`（确定性主键，单审单幂等防重判）
* 字段：`reviewId: string`, `reviewerId: string`（关联 `reviewers._id`）, `reviewerName: string`（落判时冗余记录 `displayName` 供历史记录与审计查询）, `skuCode?: string`, `verdict: 'exquisite' | 'pass' | 'reject'`（三档快判：`很精致` / `合格可发` / `需返工`；选 `reject` 时 `partTags` 必选至少 1 个有效部位标签）, `partTags: string[]`（校验属于 `REVIEW_REJECT_PART_TAGS`）, `dwellMs: number`（前端通过上下双图对照与加载过渡隐形管控 `>= 2000`，服务端拒绝 `dwellMs < 2000`）, `createdAt: number`
* 索引：`(reviewId)`, `(reviewerId, createdAt)`

#### 15) `shipments`（物流发货单：区分双渠道发货并严守买家隐私）
* `_id`：`ship_${packageId}`（确定性主键）
* 字段：`packageId`, `fulfillMode: 'douyin_online' | 'douyin_erp' | 'kuaidi100_pickup' | 'weaver_self_ship'`（抖店单主走 `douyin_online` / 兼容历史 `douyin_erp`：织女封袋点「已装好」后由运营在抖店 PC 在线寄件按动态别名批量叫件，不让织女重复预约上门，**严禁抖店单降级为 `weaver_self_ship`**；小程序补充单上门户走 `kuaidi100_pickup`，村镇户仅在商务核实支持「隐私寄件码（驿站核码打单、织女不见买家明文地址）」后开通 `weaver_self_ship`，严禁任何界面展示买家明文地址）, `hubId?: string`（二期预留）, `pickupWindow?: string`, `privacyDropoffCode?: string`（村镇隐私寄件码，待快递100/菜鸟商务确认）, `sealedPhotoFileId?`, `doudianAddressAlias?`, `senderAddrId?`, `receiverAddrId?`, `kuaidi100TaskId?`, `carrierCode?`, `trackingNo?`（**2026-12-06 拆态纪律与实测铁律**：刚生成运单号或 `包裹中心 .xlsx` 仅有 `发货时间`/无 `揽件时间` 时仅落 `status='pickup_scheduled'`，仅供多包防贴错核验，**严禁提前推进 `orderPackages` 至 `shipped` 或计提毛线池**；仅凭非空 `揽件时间` 写入 `pickedUpAt` 并推进 `shipped`；支持由运营直传 `包裹中心 .xlsx`（按 `(运单号, 订单编号)` 去重多异常行并记录 `anomalyTypes`）、浏览器侧边伴侣即时回读、或织女端贴单时通过 `weaver.reportTrackingNo` 反向扫码上报）, `pickedUpAt?: number`, `labelVerifiedAt?: number`（多包异款/定制件完成「面单条码 ↔ 袋码」核验时间留痕）, `anomalyTypes?: string[]`（`包裹中心` 去重聚合后的超时/滞留异常标签）, `shippingCostFen?: number`（支持按 `运单号` 聚合在线寄件「预扣 + 次日尾差」两笔账单回填）, `selfShipReimbFen?: number`, `insuredFeeFen?: number`, `pickupRetryCount: number`（失败自动重约 ≤2 次）, `status: 'awaiting_seal' | 'ready_to_ship' | 'pickup_scheduled' | 'in_transit' | 'signed' | 'lost_or_damaged' | 'cancelled'`, `updatedAt`
* 索引：`(status, fulfillMode)`, `trackingNo (sparse)`, `kuaidi100TaskId (sparse)`

---

### 3.4 支付、退款与工单（3 集合）

#### 16) `payments`（微信小程序支付单）
* `_id`：`pay_${orderId}`（确定性主键）
* 字段：`orderId`, `buyerUserId`, `mchId`（记录收款商户号，支持主体迁移对账）, `outTradeNo`, `wxTransactionId?`, `amountFen`, `wxFeeFen?`, `status: 'init' | 'paid' | 'closed'`, `paidAt?`, `rawNotifyAt?`
* 索引：`wxTransactionId (sparse unique)`, `outTradeNo (unique)`

#### 17) `refunds`（退款单）
* `_id`：`ref_${orderId}_${seq}`（确定性主键）
* 字段：`orderId`, `packageId`, `channel`, `trigger: 'buyer_pre_dispatch' | 'buyer_in_making' | 'buyer_return_7d' | 'quality_defect' | 'logistics_loss'`, `autoApproved: boolean`, `amountFen`, `wxRefundId?`, `weaverCraftPolicy: 'none' | 'keep_as_stock' | 'keep_paid' | 'partial_then_resale' | 'forfeit_craft_only'`, `partialPaidFen?: number`, `returnStationReceivedAt?: number`, `resaleOrderId?: string`, `resaleBalancePaidAt?: number`, `status: 'pending_review' | 'refunding' | 'succeeded' | 'rejected' | 'failed'`, `operatorId?`, `reason`, `createdAt`, `completedAt?`（注：`buyer_in_making` 仅常规固定款可做完并通过正侧 2 张审照后转入 `weaverStock`；抖店 `buyer_return_7d` 退回平台退货站点，先给织女支付一部分工价 `partialPaidFen`，退货品再次卖出后补付剩余工价；`logistics_loss` 快递丢件先全额给织女结款，再由平台向快递公司理赔）
* 索引：`(status, createdAt)`, `orderId`, `packageId`

#### 18) `tickets`（织女语音/点选工单 & 小程序售后单）
* `_id`：`tkt_<ulid>`
* 字段：`userId`, `role: 'buyer' | 'weaver'`, `type: 'order_issue' | 'after_sale' | 'yarn_issue' | 'pattern_bug' | 'bag_supply' | 'other'`, `relatedId?`, `content`, `voiceFileId?`（支持低识字织女按住发语音免打字）, `voiceDurationSec?`, `photoFileIds: string[]`, `status: 'open' | 'processing' | 'resolved'`, `reply?`, `handlerId?`, `createdAt`, `updatedAt`
* 索引：`(status, role, createdAt)`, `userId`

---

### 3.5 线材、异地包装袋耗材与复式账本（6 集合）

#### 19) `yarnCatalog`（12 基础色指定毛线目录，合作供应商选型中）
* `_id`：`<yarnCode>`
* 字段：`name`, `brand`, `itemType: 'yarn' | 'accessory_kit' | 'material_pack'`（**2026-11-29 审定：合作毛线供应商仍在选型中，且产品设计源头主动减少直至不用额外辅料，日常聚焦 12 基础色毛线统管**）, `isBase12: boolean`, `isMaterialPack: boolean`, `packItems?: Array<{ yarnCode, qty }>`, `unitWeightG: number`（每团标准克重，整数克，如 50g）, `unitCostFen`, `supplierId`（待选定合作毛线供应商）, `supplierSkuCode`（对齐合作供应商官方编码）, `status: 'active' | 'out_of_stock' | 'archived'`

#### 20) `yarnClaims`（每周线材申领，表格一件代发）
* `_id`：`claim_${weaverId}_${weekKey}`（确定性主键，如 `claim_usr_xxx_2026W48`）
* 字段：`weaverId`, `weekKey`, `sendAddrId`（引用织女地址）, `items: Array<{ yarnCode, supplierSkuCode, qty, unitWeightG, unitCostFen }>`, `totalQty: number`（校验 `>= 3` 团，**每周最多申领 1 次**匹配固定周度导表集中代发；免费毛线额度在**快递揽收寄出时即入账**，服务端将 `yarnPoolBalanceFen` 按 `skeinRedeemUnitFen` 折算为整数可领团数 `redeemableSkeins`，不向织女端暴露分值或金额；满 `1` 团可预记颜色，满 `3` 团支持部分支取留存）, `materialsCostFen`, `shippingFeeFen`, `status: 'reserved' | 'confirmed' | 'dispatched' | 'received' | 'cancelled'`, `exportBatchId?`, `receivedConfirmedAt?`, `confirmPhotoFileId?`, `createdAt`
* 索引：`(status, weekKey)`, `exportBatchId (sparse)`

#### 21) `bagStickers`（定制二维码包装袋与防拆封签：异地独立分仓补寄 + 背印防打假合规标识）
* `_id`：`stk_<code>`
* 字段：`code`, `weaverId`, `batchId`, `isTempHandwritten?: boolean`（新手包在途或耗材断档期允许拍手写编号并附合规说明小卡应急放行）, `status: 'unused' | 'bound' | 'void'`, `boundPackageId?`, `boundAt?`
* **物理合规与异地补寄规则（2026-11-29 定）**：
  1. **防三无与玩具打假背标**：平台定制二维码包装袋背面统一规范印刷品名、出品方名称与地址、材质、执行标准及「14 周岁以上成人收藏摆件挂件，非儿童玩具」警示；随袋配发仅印有织女工号与完工日期的手作温度小卡（零私联信息）。
  2. **与毛线异地分仓独立补寄**：二维码包装袋与外部供应商毛线不在同一地点寄送，严禁假设混装塞入毛线包裹；系统监测织女剩余 `unused` 袋码 `< 10` 时自动生成平台耗材点独立补寄待办（同时开放织女端一键免费申领补充袋）。
* 索引：`(weaverId, status)`

#### 22) `ledgerAccounts`（复式账科目表，待会计终审口径）
* `_id`：`<accountCode>`（如 `ASSET_WXPAY_CASH`、`LIAB_WEAVER_PAYABLE`、`LIAB_YARN_POOL` 等，见 §6）
* 字段：`name`, `category: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'`, `normalSide: 'debit' | 'credit'`

#### 23) `ledgerEntries`（不可变复式账分录——资金唯一事实）
* `_id`：确定性幂等键（见 §6）
* 字段：`eventType`, `legalEntityId?: string`（**2026-12-05 预留**：区分个体户与有限公司会计主体）, `bizId`（关联 `packageId`/`orderId`/`claimId`/`batchId`）, `payeeId?`（织女/创作者 `userId`，与账号解耦支持将来团队收款）, `settlementBatchId?`, `lines: Array<{ accountCode, subAccountId?, debitFen: number, creditFen: number }>`, `memo`, `createdAt`
* **强校验**：写入云函数必须校验 `lines.length >= 2` 且 `sum(debitFen) === sum(creditFen) > 0`；禁止任何 update/delete。
* 索引：`(payeeId, createdAt)`, `(settlementBatchId)`, `(bizId, eventType)`

#### 24) `weaverAccounts`（织女余额原子并发锁闸门）
* `_id`：`acc_${userId}`（确定性主键）
* 字段：`userId`, `yarnPoolBalanceFen: number`, `payableBalanceFen: number`, `depositFen: number`, `version: number`, `updatedAt`
* **并发安全与对账铁律**：`ledgerEntries` 仍是唯一账务事实；`weaverAccounts` 用于高并发防透支原子锁（申领扣池与退出退还统一执行 DB 条件更新 `where({ _id, yarnPoolBalanceFen: _.gte(costFen) })`）；每日 `cron` 全量校验 `weaverAccounts === sum(ledgerEntries)`，发现 1 分差异立即告警。

#### 25) `styleEnrollments`（特色款限量报名池——手工博主生态预留接缝）
* `_id`：`enroll_${skuCode}_${weaverId}`（确定性主键）
* 字段：`skuCode`, `weaverId`, `creatorUserId`, `status: 'applied' | 'materials_ready' | 'certified' | 'revoked'`, `certifiedBy?`, `certifiedAt?`, `createdAt`
* **用途**：针对用到非 12 基础色特殊材料的博主款，限量开放织女报名名额；派单引擎只需一行判断（当 `style.requiresEnrollment=true` 时，仅从 `status='certified'` 的已报名织女中派单），彻底解决特色款备料与囤货风险。阶段 1 建表留接缝，自有款跑顺后即无缝启用。

#### 系统支撑集合（4 个）
* `settlementBatches`（`_id: batch_${YYYYMMDD}`）：14 天批量结款批次、人数、总金额、**网银标准批量代发模板（招行/网商银行格式）Excel 导出记录**、打款回执一键核销态。
* `notifications`（`_id: ntf_<ulid>`）：订阅消息授权余量池、触达结果、超时前 10 分钟短信补发记录。**小程序权限去重与合规规则（2026-11-30 定）**：① 仅在提交作品、签署开通、接单（拒单不触发）、交成品与领毛线等正向动作同步触发 `wx.requestSubscribeMessage`（单次打包 3 个核心模板）；② `App.onLaunch/onShow` 预拉 `wx.getSetting({ withSubscriptions: true })` 缓存，保留 TAP 点击态：已勾「总是保持并允许」则 0 弹窗静默续额 `+1`，未勾「总是保持」按本地持久化存储执行 **24 小时冷却**，严禁在系统窗上方叠加遮罩/箭头诱导勾选；③ 后续单量放大后可平滑切换至**微信认证服务号模板消息**（凭 `unionid` 关注一次终身零弹窗）。
* `auditLog`（`_id: aud_<ulid>`）：运营关键动作审计（改派、强制审过、修改配置、导出结款）。
* `config`（`_id: <key>`）：动态配置项，含 `regions` 与 `activeRecruitRegions`（一期 `['jzh']`）、`recruitGate`、`dispatchWindow`（8–21 整点）、**`queueHorizonDays`（按渠道分开锁排队工时上限：`mp_wechat: 3` 天可用工时，匹配“3–5 天内发出”承诺；`douyin_online` 按预售天数单独配）**、**`stallGuard`（中途停工快速熔断：接单 `12h` 内无责主动转单；队首超 `24h` 无动静自动询问，`6h` 不回自动收回改派，夜间睡眠时段顺延）**、`reviewSlaHours`（`2`，审照单超 2 小时仍处于 `pending` 时自动升为 `needs_admin` 弹运营秒审）、`monthlyRevenueTaxAlertFen`（个体户月流水免税临界预警线）、`yarnShippingRates`、`yarnMinQty`（3 团）、`skeinRedeemUnitFen`（每 1 团免费毛线对应的后台补贴池折算分值）、`payoutChannel`、`wxpayActiveMch`、`kuaidi100Config`、`stockClearDays`（7 天）。

---

## 4. 核心状态机设计

### 4.1 订单包主状态机 `ORDER_PACKAGE_STATUS_SPEC`
抖店（`douyin_online`）与小程序（`mp_wechat`）共用同一套状态机，唯一流转入口为 `kit/transition.ts`：

```text
[confirming] ──(合单窗结束/小程序支付即过)──► [waiting_dispatch]
      │                                              │
 (派单前取消)                                   (整点派单)
      ▼                                              ▼
[cancelled_full]                              [offered] ──(拒接/动态窗口超时, <上限)──► [waiting_dispatch]
                                                 │  │
                                          (连续无人接/超24h)
                                                 │  └──────────────────────────► [manual_hold]
                                            (一键接单·确认有线)
                                                 │  │
                   (余货复用 isReadyStockReuse=true：不扣线材克重，跳过制作与审照)──┐
                                                 ▼                                │
                                              [making] ──(开工后买家退款, 常规固定款)──► [cancelled_made] (须做完并通过正侧2张审照才入 weaverStock)
                                                 │  │                             │
                                  (需审单：裸拍成品照)  └─(熟手免审 reviewMode=skip：仍拍正侧2张留档查重 + 扫袋码封签直出)──┐
                                                 ▼                                │                             │
                                           [photo_review] ──(驳回重做)──► [making] │                             │
                                                 │                                │                             │
                                              (审过)                              │                             │
                                                 ▼                                │                             │
                                           [awaiting_seal] ◄──────────────────────┘                             │
                                                 │                                                              │
                                     (装袋+扫袋码+贴封签拍照)                                                    │
                                                 ▼                                                              │
                                           [ready_to_ship] ◄────────────────────────────────────────────────────┘
                                                 │
                      ┌── 抖店：织女点已装好，运营在抖店PC在线寄件批量叫件并回导双表CSV ──┐
                      └── 小程序补充：快递100上门取件回调（或核实后的隐私寄件码） ──┘
                                                 ▼
                                             [shipped]（揽收即计提免费毛线池）──(丢件/破损：先全额结织女，平台找快递理赔)──► [lost_compensated]
                                                 │
                                              (签收)
                                                 ▼
                                             [signed] ──(抖店7天退回平台退货站点：先付部分，重售补尾款 / 质量退款)──► [returned] / [quality_refunded]
                                                 │
                                            (满7天无售后)
                                                 ▼
                                           [settled_ready]（计提100%净到手纯工价）──(14天批量结款)──► [settled]
```

**两渠道差异收敛（仅发生在入口与出口 2 处；前期抖店商品卡为主链路、小程序为补充链路）**：
1. **入池与取消**：抖店商品卡订单采用**日内多波次滚动 CSV 导入**（如早 09:00 / 午 13:30 / 晚 18:00，每次均强制校验售后退款表或勾选「确认当前 0 退款」先行拦退），合单等待窗 `confirming` 支持按波次灵活设置（单件直拍可 0 冷静期立即进 `waiting_dispatch`，或设 2 小时短合单窗，匹配商品卡较短发货承诺）；小程序补充订单微信支付回调成功直接进 `waiting_dispatch`，派单前买家申请退款由云函数自动调微信退款并转 `cancelled_full`，常规固定款开工后申请退款进 `refunds(pending_review)` 由运营审核通过后转 `cancelled_made`，**须由织女完工并通过正侧 2 张审照后才入 `weaverStock`**（买家自选纯毛线直绣定制款开工后原则上不可取消）。
2. **派单门禁、发货与签收**：
   * `douyin_online`（**主链路，2026-12-05 商品卡与在线寄件收口；2026-12-06 补齐多包防贴错与四连跳演进接缝**）：派单引擎仅允许派给 `pool === 'live' && shippingMode === 'auto_pickup' && doudianAddrSyncState === 'synced'` 且归属同 `doudianShopId` 的织女（改址自动熔断；严禁抖店单降级为 `weaver_self_ship` 织女自寄；支持同款粘性加权 `SKU Affinity` 聚批减负）。在 `ready_to_ship` 仅由织女确认封袋点「已装好」，进入 `admin` 待发货台按织女自动聚合并计算**多包混发风险等级**（单包 / 全同款免核对 / 异款需核对 / 同城同姓高危撞车）；运营在**抖店 PC 端** `发货中心 → 在线寄件` 按固定波次（每日 15:30 截单赶 17:00 当日揽收）一键粘贴逗号分隔单号串 → 搜索 7 位永久短码 `ZJ26108`（`matches.length === 1` 发前断言）秒切发货地址 → 默认选**全店统一主物流商**（别名带 `-邮` 时切乡镇兜底商）发起免打单上门取件。**多包裹防贴错闭环**：① 定制袋正面透明开窗并在二维码旁印 1.5–2cm 超大 3 位连号短码（如 `081`）；② 全同款无定制批次提示「随便贴」，必要时同款池内原子互换重绑 `bagQrCode ↔ trackingNo`；③ 异款/定制批次由织女扫面单条码弹出「成品实拍图 + 大号短码」（定制件二次扫袋码红绿震动强锁），无单号时自动降级为「成品图+短码 ↔ 面单省市与脱敏姓氏」对照卡，并支持织女端贴单时**反向扫面单上报 `trackingNo`**以彻底消除运营紧迫的「第 3 跳即时导表」；④ 回导/捕获运单号仅写入 `shipments.status='pickup_scheduled'`，待「包裹中心」或轨迹推送确认**真实揽收**后再转 `shipped` 计提毛线池。店铺前置 4 项开关不变：**关闭「自动合并」**、**发货地改「系统计算发货地」**、**一品一件开「自动发货」**、**退货地址锁平台仓且 `售后备注` 禁写内部标签**；新织女录地址合并进转正微信沟通顺手完成（500 存量删旧释放，禁小程序中转验证码）。抖店 ↔ 后台「人工四连跳」的 5 大百倍优化演进路线（织女反扫免第 3 跳 + 同款聚批 + 本地目录桥/Chrome Side-Panel 人机确认伴侣 + 升公司官方 API/总对总月结 + `mp-buyer` 复购沉淀）详见 `docs/06-人力成本节点台账.md` §1.5。
   * `mp_wechat`（**前期补充链路**）：进入 `ready_to_ship` 时自动触发快递100 上门取件 API（失败自动重约 ≤2 次，仍失败进 `manual_hold`），村镇不上门仅在商务核实支持「隐私寄件码」后开放。
   * 两渠道统一规则：**快递揽收进入 `shipped` 即原子计提免费毛线补贴池**（抖店回导揽收与快递 100 揽收回调须保持一致，不拖延至签收满 7 天）。

### 4.2 标记淘汰与动态分位准入状态机 `RECRUIT_FUNNEL_SPEC`（2026-11-29 歧义排查定稿）
```text
[apply_entry] (第1步·全国零拦截报名 + 18+年龄确认 + 标记类题 + 打分类题 + 带日期纸条旧作，无固定及格线)
   ├── 命中硬淘汰标记 ──► [rejected]（前台零打击感，后台记 disqualified 完全拒绝）
   ├── 未淘汰但低于当前优先放行分位（如后 70% 或非开放大区）──► [wait_tier]（等候匹配低品质门槛单，允许继续重考提分）
   ▼ 达到当前优先放行分位（如前 30% 且在开放大区）
[trial_make] (第2步·专用非卖品考级小样正侧 2 张照初验：零商业图解泄密风险，≤2次)
   │ 通过
   ▼
[sample_inspect] (第3步·最后一道核验关：自费寄考级小样实物终验 + 预约上门取件同步采集落库家庭住址 + 摸底打标)
   ├── 实物未通过 ──► 回落至 [wait_tier]（不拉黑，退回优先放行标准之下继续等候低门槛单或重考）
   │ 终验通过 ──► 读取 config/recruitGate（在库织女单量不足时先停在 [wait_capacity] 等候池排号）
   ▼
[pending_contract] (第4步·单量充足开闸，确认接单前必签零押金《织女订单承揽合作协议》；沿用寄样地址 1 屏签约，村镇自寄缺地址才补 1 步；不收身份证，储蓄卡延后至首次发手工费前再绑)
   │ 合同签署完成（同步触发平台耗材点独立免费寄送新手包，在途期可用白纸尺子编号先接首单）
   ▼
[approved]（签署完成即刻进入接单工作台，自主开关接单，按活跃度动态分配确认窗口；每单同步生成电子《订单确认单》）
```

### 4.3 织女产能与安全可售库存算法 `CAPACITY_SPEC`（2026-11-28 更新：纯工时窗口 + 成品余货）

织女手中常备基础色线材由隐藏补贴池满 3 团提前补给，平台不再统计织女家中的余线克重或弹出 50g 盘点，产能计算收敛为**「窗口净可用工时切分 + `weaverStock` 成品余货」**（特色材料款仍受 `styleEnrollments` 准入约束）：

1. **单织女窗口净可用工时 `freeMin(w, H)`**
   * 设渠道承诺对应的制作窗口天数为 $H$（**抖店商品卡主池** $H_{\text{live}}$ 按商品卡当前在架承诺发货天数减 2 天物流缓冲动态配置，默认 3–5 天；小程序补充池 $H_{\text{mp}} = 3$ 天，匹配 3–5 天发）。
   * 过滤不可接单织女：若 `acceptingOrders=false` 或队首处于超 24h 停工预警中，直接 `freeMin = 0`（取消强制停单 7 天惩罚）；计算抖店商品卡在架水位时，同步过滤 `shippingMode !== 'auto_pickup'` 或 `doudianAddrSyncState !== 'synced'` 的织女。
   * 扣除窗口内休息日：`activeDays = H - count(restDays in next H days)`。
   * 结合个人手速修正系数 `speedFactor`（初始 `1.0`，按近 10 单实际交货速度在 `0.6 ~ 1.3` 平滑微调）与 `0.70` 安全垫，减去在途积压工时 `backlogMin`（`offered + making + photo_review` 订单包工时之和）：
     $$\text{freeMin}(w, H) = \max\Bigl(0,\; \lfloor \text{activeDays} \times \text{dailyCapacityMin} \times \text{speedFactor} \times 0.70 \rfloor - \text{backlogMin}(w)\Bigr)$$

2. **单织女对指定款 $S$ 的真实可接件数 `u(w, S)`**
   * 若 `S.requiresEnrollment === true` 且织女未在 `styleEnrollments` 获得 `certified` 资格，则 $u(w, S) = 0$。
   * 否则按可用工时折算：$u(w, S) = \lfloor \text{freeMin}(w, H) / \text{standardMin}(S) \rfloor$。

3. **两端的库存输出方式（防多款重复透支同一批工时 + 扣减未分配积压）**
   * **抖店商品卡在架安全库存水位（`admin` 工作区 ① 置顶照抄，防超卖且防断货掉商品卡流量权重）**：
     * 先计算单店抖店池（`pool='live' && doudianAddrSyncState==='synced'`）各织女 `freeMin(w, H)`，并**扣除同店处于 `confirming` / `waiting_dispatch` 的未分配抖店待派积压工时**，再折算净可挂件数。
     * 单爆款主推：$\text{SafeQty}(S) = \text{availableStock}(S) + \lfloor \eta \times \text{NetUnits}(S) \rfloor$（$\eta = 0.85$ 为接单响应率折算）。
     * 多款同在架：运营输入主副款预计权重（如 A 款 70%、B 款 30%），系统先按比例切分净可用工时再分别折算件数求和，**严防把同一位织女的空闲工时在多张商品卡上重复挂卖**。
   * **小程序补充池实时动态控量**：所有在售定制款实时共享抖店池富余工时与 `mp` 补充池的 `freeMin`；顾客点进商品页/下单前实时计算当前款 $S$ 是否有至少 1 位候选织女满足 $u(w, S) \ge 1$ 且池总净工时足够，为 0 则显示“暂时售罄”并开放到货提醒。

---

## 5. 云函数模块与定时任务规划

### 5.1 云函数分组（低冷启动、按域收口）
| 云函数名 | 服务对象 | 核心 Action |
|---|---|---|
| `auth` | 双端 + Admin | 跨端登录归并（openid → phone → `userId`）、分级实名提交、角色查询 |
| `buyer` | `mp-buyer`（纯粹买家端 · 零售主舞台 + 创作者独立分舱） | 一级底栏 2 Tab（`天真市集` / `我的订单`，零审核人员入口）；商品与余货列表（带实时剩余工时 70% 容量检查、直播间同步无利润公开账目专款、纯毛线直绣自选定制开关、口令直达入口）、**创作者单轨一屏闪电直付页**（扫码/口令直达，买前隐藏市集零分流、免前置登录 1–2 点微信支付，成交后解锁市集，满单自动切下批补货微信排号）、公域包裹随袋卡片码认领电子手作护照、仅露「省份 + 织女工号」的手作实况与翻转纪念卡、退款售后；「我的」底部低位入口切入**创作者代钩独立分舱**（发起防泄密图解代钩企划、取公域定向高佣/微信闪电码、匿名审照把关与分成账单，设计稿见 `design/buyer-creator-v1.html` / `v2.html`） |
| `weaver` | `mp-weaver`（4 Tab：`接单` / `干活` / `领毛线` / `我的`） | 一键接单/拒单（余货复用直通装袋，接单生成《订单确认单》，展示纯毛线直绣定制要求与 100% 净到手纯工价）、串行队列与歌词式图解获取（仅队首 `queueSeq=1` 解锁，支持特殊技巧短视频按需点看）、正侧 2 张照全量留档（必审/抽检单送审，熟手免审单留档查重直进装袋封签；抖店单封袋后点「已装好」，小程序单约快递100 上门或隐私寄件码；**多包异款/定制件支持扫面单条码亮成品图与 3 位大号短码、定制件双扫袋码红绿防错、无单号自动切省市+脱敏姓氏对照卡，及贴单反向扫面单上报 `trackingNo` / 同款池自动换绑**）、免费毛线揽收即入账并按整数团展示与每周限 1 次申领、二维码包装袋异地独立免费补领与断档手写码应急、零押金电子签署《织女订单承揽合作协议》、收入账单与绑卡、标记加分位漏斗提交与重考、语音/点选工单；第 4 Tab「我的」→ `pages/about` 版本号 5 连击及 `pages/funnel` 欢迎页底脚 5 连击承载 `W-03` 审核入口 |
| `reviewer` | `mp-weaver`（`W-03` 隐藏入口 → `pages/reviewer-login` → 专职 2-Tab `pages/reviewer` 工作台，左上角「退出审核」） | 仅限 `mp-weaver` 调用（`mp-buyer` 调用返回 `FORBIDDEN`）：`reviewer.login`（`scrypt` 校验账密签发短时效 JWT，非织女 `openid` 亦可登录）、`reviewer.listPending`（待审队列，隐藏 `weaverId`）、`reviewer.getCard`（盲审卡，含正侧 `photoSlots` 与 `customEmbroideryText`，不返回 `weaverId`）、`reviewer.decide`（校验 `dwellMs >= 2000`、`reject` 必选合法 `partTags`、按 `weaverOpenid` 与 `boundUserId` 双重拦截自审，单人终判经 CAS 流转 `photoReviews` 与 `orderPackages` 并写入 `reviewDecisions`）、`reviewer.listHistory`（个人审核记录）；后台配套 `admin.upsertReviewer` / `admin.listReviewers` 管理审核人员账号 |
| `admin` | `admin` Web | JWT/扫码鉴权；**首页实时计算抖店商品卡各款在架安全库存水位**（仅计入 `synced` 抖店织女并扣减未派积压工时）；**抖店多波次导单页双框防呆（未传售后退款表且未勾选确认“当前0退款”时锁死派单按钮，支持 0 冷静期立即入派或短合单窗）**；**抖店在线寄件主工作台**（按织女自动分组展示 `D1-ZJ26108-姓名[-快递单字]` 与**多包混发风险标红（单包/同款免核/异款/同城同姓高危）**、一键复制逗号分隔订单号串与短码搜索词、500 存量地址同步/改址熔断待办队列及一键复制抖音单行智能地址串、**抖店「包裹中心」与「在线寄件账单」双 CSV 真实文件上传回流且严格拆清 `pickup_scheduled` 与 `shipped`**，预留**已采纳、暂未实现的运营端 Chrome Side-Panel 伴侣插件（`06` §1.6 P0/P1 全链路 8 项辅助接口：发件回写、导表同步、飞鸽客服透视卡、售后防误退举证包、库存/开关巡检、乡镇预查与地址同步）**）；每周线材申领按主供应商模板一键导出 CSV 并标 `dispatched`、漏斗终审与样品入库验收、成品照 10 秒仲裁、审核人员账号管理（`admin.upsertReviewer` / `admin.listReviewers`）、异常改派、14 天结款网银批量模板生成（附言带短码）与打款确认、款式 BOM/商品/个性化定制属性/配置管理 |
| `webhook-wxpay` | 微信支付回调 | 验签解密 → 幂等更新 `payments`/`refunds` → 写复式账 → 驱动 `orders`/`orderPackages` 状态 |
| `webhook-kuaidi100` | 快递100 回调 | 验签 → 写运单号/实际运费 → 驱动 `shipments` 与 `orderPackages`（`shipped` / `signed` / 异常重试）→ 同步调微信 `upload_shipping_info` 回传实物发货信息防资金冻结 |
| `cron` | 定时触发器 | 见下表 |

### 5.2 定时任务清单
| 定时规则 | 任务 |
|---|---|
| 每天 8:00–21:00 整点 | `dispatchTick`：全天整点滚动对**抖店织女池（`live`）**与**小程序补充池（`mp`）**按优先级执行派单（余货优先 → 随袋短码认领回头客 `repeat` → 同省 → 同大区 → 全国，拦截自买自接；抖店单强制要求 `auto_pickup` + `doudianAddrSyncState === 'synced'` + 同 `doudianShopId`） |
| 每 5 分钟 | `offerStockAndSlaWatchdog`：①按各织女动态响应窗口 `offerWindowMin` 提前 10 分钟补短信、超时 `timeout` 改派并同步刷新活跃度（取消强制锁单 7 天）；②扫描超 15 分钟未支付的 `weaverStock` 现货预占锁并释放；③扫描超 2 小时仍处于 `pending` 的 `photoReviews`，经 CAS 自动升级为 `needs_admin` 弹运营秒审；④队首 `making` 超 24 小时无动静发询问，再超 6 小时（避开夜间 0–8 点）自动收回改派 |
| 每天 02:00 | `settleAndReconcileSweep`：签收满 7 天无售后的订单包转 `settled_ready` 并全额计提 100% 净到手纯工价（不再二次扣 3 元运费分摊；若为经核实开通的村镇自寄则同步计提标准协议价邮费补贴）；同时全量对账校验 `weaverAccounts === sum(ledgerEntries)` |
| 每天 09:00 | `dueAndStockAlert`：临近交期提醒；成品余货超 7 天未清提醒运营开专场；检查当月流水是否接近个体户免税临界线（提醒迁公司与切换合规代发通道） |
| 每周一 09:00 | `weeklyGovernance`：计算 `recruitGate`（近 4 周人均单量）；汇总预计垫付现金流提醒 |

---

## 6. 复式账本科目草案与标准幂等键（待会计最终核定）

| 科目编码 | 名称 | 类别 | 说明 |
|---|---|---|---|
| `ASSET_WXPAY_CASH` | 微信支付商户号资金 | 资产 | 小程序买家实付货款 |
| `ASSET_DOUYIN_AR` | 抖店应收货款 | 资产 | 抖店订单货款 |
| `ASSET_KD100_PREPAID` | 快递100 预充余额 | 资产 | 小程序寄件运费预充 |
| `LIAB_WEAVER_PAYABLE` | 应付织女结款 | 负债 | 待 14 天批量打款的织女应得 |
| `LIAB_YARN_POOL` | 织女平台领线补贴额度池 | 负债/促销预提 | **律师定性为平台按单赠送的免费领线优惠/代金券补贴（非代管资金、不可提现）**；严禁透支，按 `subAccountId = weaverId` 聚合 |
| `LIAB_WEAVER_DEPOSIT` | 织女合作履约保证金（**已废止**） | 负债 | **2026-11-27 已取消收取 200 元入驻保证金**；本科目仅保留用于兼容早期试跑/历史退款核销对账 |
| `LIAB_CREATOR_PAYABLE` | 应付创作者分成 | 负债 | 阶段 2 外部创作者分成 |
| `REV_PRODUCT_SALES` | 商品销售收入 | 收入 | 自营卖方商品收入（含平台服务费口径） |
| `EXP_CRAFT_COST` | 委外钩织纯工价成本 | 费用 | 织女按款固定纯劳动工价（不含材料费） |
| `EXP_MATERIAL_COST` | 单件毛线与辅料材料费 | 费用 | 按款级克重 BOM 自动核算并计入售价的材料成本，专款划入织女线材池 |
| `EXP_SHIPPING_PLATFORM` | 平台承担物流费 | 费用 | 实际运费减去买家与织女分摊后的差额（抖店在线寄件账单分`配送费（预扣）`与次日`配送费`尾差两笔扣款，对账入账须按 `运单号` 聚合求和；发件账户须保持 `可用余额 - 未结算 - 10元信控 ≥ 0`） |
| `EXP_PAYMENT_FEE` | 支付渠道手续费 | 费用 | 微信/抖店手续费 |
| `EXP_LOSS_COMP` | 售后与丢损兜底支出 | 费用 | 质量退款平台差额、快递丢件兜底赔付（理赔到账冲回） |

**核心资金事件与确定性幂等键**：
1. 小程序收款（`pay:${orderId}`）：借 `ASSET_WXPAY_CASH`，贷 `REV_PRODUCT_SALES`（同时记微信手续费 `fee:${orderId}`）。
2. **快递揽收（寄出）即计提免费毛线补贴池（`accrue_yarn:${pkgId}`）**：订单包进入 `shipped` 时立即入账，借 `EXP_MATERIAL_COST`（`yarnPoolAccrualFen`，≥ `materialCostFen`，已计入商品定价运营费构成），贷 `LIAB_YARN_POOL`（`yarnPoolAccrualFen`），并原子递增 `weaverAccounts.yarnPoolBalanceFen`（绝不拖延到 14 天后卡死织女补线）。
3. **签收满 7 天计提 100% 净到手纯工价（`accrue:${pkgId}`）**：售价拆解已提前扣除抽佣、包装、3 元运费与运营费，`craftFeeFen`（加自选纯毛线直绣 `customCraftBonusFen`）即织女全额净到手纯工价，**严禁再从 `craftFeeFen` 二次扣减 `weaverShipShareFen`**；借 `EXP_CRAFT_COST`（`craftFeeFen`），贷 `LIAB_WEAVER_PAYABLE`（`craftFeeFen`）。
4. 每周线材申领扣池（`yarn_out:${claimId}`，每周最多 1 次）：通过 `weaverAccounts` 执行 DB 原子条件扣减 `where({ yarnPoolBalanceFen: _.gte(materialsCostFen + shippingFeeFen) })` → 成功后按**实际材料成本 + 实际邮费**写不可变分录：借 `LIAB_YARN_POOL`，贷 `LIAB_SUPPLIER_PAYABLE` / 现金（不得按折算面额虚增供应商应付）。
5. （历史保留）合作履约保证金仅用于兼容早期已缴账户原路退还（`deposit_out:${userId}`），新准入织女自 2026-11-27 起零保证金签约；极端塞异物等违约凭《织女订单承揽合作协议》高额违约条款追责。
6. 质量退款（`qual_ref:${refundId}`）：退买家全款，**不计提该单织女工价、不倒扣织女其他现金应得**，平台差额入 `EXP_LOSS_COMP`（已入账免费毛线的负余额冲回边界归入 `F-4` 后续细化）。
7. **抖店 7 天无理由退货二段结款（`return_adv:${pkgId}` + `return_resale:${pkgId}`）**：平台设退货站点接收完好退回商品；确认退回后先给织女计提部分预付工价（先付比例在 `F-3` 核算并同步律师条款），该退货件再次卖出后将剩余工价计提至 `LIAB_WEAVER_PAYABLE` 补付给织女。
8. **快递丢件赔付（`loss_comp:${pkgId}`）**：退买家或重做入 `EXP_LOSS_COMP`，**先按 `accrue:${pkgId}` 全额给织女结款**，随后平台向快递公司索赔，理赔到账冲减 `EXP_LOSS_COMP`。
9. 14 天批量结款（`payout:${batchId}:${payeeId}`）：借 `LIAB_WEAVER_PAYABLE`，贷银行存款/支付通道。

---

## 7. 上线前与升公司前外部核对清单（2026-12-05 更新）

1. **三份协议正式起草与财税交割口径**：`docs/research/outbound/三份协议起草需求清单-2026-11-30.md` 已于 2026-12-05 校订完毕（已清除旧「粉丝志愿者」表述并保留升公司承继条款），可直接发赵老师完成正式文本起草；外发会计咨询清单，敲定个税扣缴、复式账科目及**切公司交割日在途应付/毛线池承接口径**；致电注册地市监局确认是否支持「个转企·直接变更」保留原信用代码。
2. **两步上线、微信主体与付费能力配置（2026-12-05 重排）**：**第一步（抖店商品卡首销，零阻塞）**先以个体户注册 **`mp-weaver`**（工具类目更快过审，**设为正式云环境主宿主**）并完成 ICP 备案、《用户隐私保护指引》审核、`getPhoneNumber` 付费资源包购买、订阅消息模板申请与短信服务商实名签名（3–7 工作日），配合 `admin` + `cloud` 即刻跑通抖店商品卡与在线寄件全闭环；**第二步（补充链路）**再以同个体户主体注册 **`mp-buyer`**（电商类目 + 微信支付商户号，通过 `resourceAppid` 共享 `mp-weaver` 云环境）并与 `mp-weaver` 绑定同一微信开放平台（后期升公司不注销、不换 AppID、不换绑开放平台，且**严禁提前注销个体户**）；后端 `upload_shipping_info` 与双端共享云环境初始化代码已就绪，上线填入正式 AppID/密钥即可生效。
3. **快递100 商务确认（前期低水位非首销阻塞）**：因抖店单全走抖店在线寄件，快递 100 前期仅服务考级小样寄样（`cOrder`）与后续少量小程序补充单（`bOrder`），个体户预充余额保持几百元低水位滚动即可；逐步核实住宅上门取件覆盖、隐私面单隐藏规则、HTTPS 回调、协议价与村镇隐私寄件码。
4. **实物 5 件套打样、供应商筛查与首笔真实抖店单终验**：按 1–3 个月用量小批打样合规背标透明开窗二维码袋（**二维码旁直印 1.5–2cm 超大 3 位连号短码如 `081` 与面单粘贴框防多包贴错**）、一次性封签、标准刻度卡、随袋小卡与非卖品考级小样图解；敲定平台退货站点与考级收样真实地址；核验主毛线供应商的对公结算/增值税开票能力、打单 Excel 模板/官方色号表/偏远运费表；用 1 笔真实顾客订单完成抖店最后 3 项终验（① 导出订单报表确认商家编码字段；② 拍下快递员上门代打纸质面单核验买家隐私虚拟号脱敏、省市/品名显示、面单尺寸及下单至出单号延迟；③ 实测中通吉 `service_id=50` 优惠寄跨省上门代打与单价对比，确认未占优则锁定抖店 PC 原生在线寄件）。
