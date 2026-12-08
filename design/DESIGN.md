# 无限天真 · 设计规范与已保留基线

> 本文件汇总当前已采纳的设计风格、文案设计规则与已保留的原型版本。自动生效的工作区规则同步位于 [design-copy-rules.md](file:///Users/sparrow/wuxiantianzhen/.agents/rules/design-copy-rules.md) 与 [AGENTS.md](file:///Users/sparrow/wuxiantianzhen/AGENTS.md#L46-L62)。

## 1. 已保留的当前版本基线

- **网页运营总控台定稿（2026-12-08 · F3-B3 紧凑高吞吐专版 · 全平铺零折叠顶栏）**：[admin-f3b3-pro-final.html](file:///Users/sparrow/wuxiantianzhen/design/admin-f3b3-pro-final.html)（比选演进稿：[功能三分类与 A/B/C](file:///Users/sparrow/wuxiantianzhen/design/admin-console-drafts-v1.html) · [B1–B3](file:///Users/sparrow/wuxiantianzhen/design/admin-b-variants-v1.html) · [B2-1–B2-4](file:///Users/sparrow/wuxiantianzhen/design/admin-b2-studio-v1.html) · [F1–F4](file:///Users/sparrow/wuxiantianzhen/design/admin-b2-fusion-v1.html) · [F3-A–F3-D](file:///Users/sparrow/wuxiantianzhen/design/admin-f3-polish-v1.html) · [F3-B0–F3-B3](file:///Users/sparrow/wuxiantianzhen/design/admin-f3b-final-v1.html) · [三风格比选](file:///Users/sparrow/wuxiantianzhen/design/admin-f3b3-complete-v1.html)）
  - **纯鼠标零快捷键 + 48px 全平铺单顶栏（零下拉折叠，按业务流程分组排序）**：左侧按「日常接单异常处理（`拍板 / 客服 / 导单 CSV`）｜商品筹备（`媒体色库 / 产品图解`）｜织女供给（`筛选招募 / 人员`）｜结算复盘（`财税毛线 / 经营复盘`）｜`系统配置`」平铺全部 10 个一级页签，右侧常驻只读 KPI 胶囊（`免税水位 / 2h冷静期弹窗 / 待发包数 / 复式账本0差 / Win11助手在线态`）。
  - **三类权责彻底隔离**：左栏分组折叠+常规项批量勾选「人工拍板」，右栏可一键收起「自动驾驶与双波次（10:30+15:30）/临期先发/按人单发/5·15·30分随机抖动巡航/实时流水」（切入产品图解与客服三栏重页面时自动收起为 52px 快捷条，随时可一键展开）。
  - **全业务核心重模块**：① 三栏「产品图解」工作台（左锚点 + 中 5 区编辑含主图/质检正侧标准图、12 色配色与材料 BOM、歌词式图解模块复用与针法短视频、价格工价与创作者联名净毛利实时计算、三端发布 + 右实时「织女歌词图解 / 买家商品卡」手机预览）；② 三栏「客服」工作台（左统一队列按织女工单/微信客服/飞鸽联动筛选 + 中对话与快捷话术 + 右只读无敏履约透视卡，飞鸽坚持只填草稿人工点发送）；③ 媒体与 12 色断色开关、10 题筛选与动态分位放行、经营复盘/余货清仓/审计日志、2h 冷静期/收件地址/协议版本/耗材预警。
- **织女考核通过后开工引导与发钱绑卡定稿 v3（已采纳并落包 `packages/mp-weaver`）**：[weaver-onboarding-guide-v3.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-onboarding-guide-v3.html)（对比演进稿：[v1](file:///Users/sparrow/wuxiantianzhen/design/weaver-onboarding-guide-v1.html) · [v2](file:///Users/sparrow/wuxiantianzhen/design/weaver-onboarding-guide-v2.html)）
  - 90%+ 织女已在报名登录留手机号、寄送实物测试小样预约快递上门时留好家庭住址与姓名，因此考核通过后默认只需 **1 屏核对寄送地址并在线签署《织女订单承揽合作协议》**即可进入接单（村镇自寄缺地址才自动前置 1 步 `wx.chooseAddress` 补填）。
  - **零身份证前置、发钱再绑卡**：开工前不收集身份证号；本人收款储蓄卡延后至首次赚到待发手工费时再 1 屏绑定（自动带出收货姓名），减少心理戒备与跳页。
- **织女端与审核端合一原型 v11（2026-12-04 合并 v10 + W-03 定稿 · ux-draft）**：[weaver-workbench-v11.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-workbench-v11.html)（独立审核草稿：[weaver-reviewer-v1.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-reviewer-v1.html) · 比选线框：[weaver-reviewer-wireframes.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-reviewer-wireframes.html)）
  - 21 屏完整可点闭环：保留织女端全部 15 屏工作流（4 Tab：`接单 / 干活 / 领毛线 / 我的`），并在「我的」页零隐藏元素的前提下，通过二级「关于与协议说明」及未报名「报名欢迎页」底部版本号 5 连击进入审核人员独立账号登录，切换为专职 2-Tab 审照台（`待审队列 / 审核记录`，顶栏左上角常驻「退出审核」一键切回织女端），采用上下双图竖排对照、点击放大、定制直绣醒目提示与三档快判（`很精致 / 合格可发 / 需返工 + 必选问题部位标签`）。
- **买家端 · 创作者引流一屏闪电直付草稿 v2（2026-12-04 最新 · ux-draft）**：[buyer-creator-v2.html](file:///Users/sparrow/wuxiantianzhen/design/buyer-creator-v2.html)（双架构对照基线 v1：[buyer-creator-v1.html](file:///Users/sparrow/wuxiantianzhen/design/buyer-creator-v1.html)）
  - 确立「C 端零售消费者为主 + 独立分舱连接原创创作者找织女代钩」（否定公开低折批发）与「创作者引流优先变现、成交后再解锁市集」两大核心机制：
  - **最快转化双通道**：公域（抖音/小红书）走平台官方店定向高佣站内 3 秒挂链成交 + 随袋护照码扫码认领回流；微信生态/口令（如 `葵01`）直达**「创作者一屏闪电直付页」**（隐藏底部 TabBar 零分流、免前置登录、版本/直绣/微信地址/绿色微信支付合一 1–2 点成交，满单自动切换下批补货微信排号蓄水态，支付成功页才温和解锁天真市集并锁 30 天破圈拉新分润）。
  - **创作者独立分舱（深蓝顶栏区隔）**：由「我的」底部低位入口进入，覆盖发起防泄密水印图解代钩企划、双通道分发页（公域选品 ID + 微信闪电码/口令）、匿名省份+工号防跳单进度、创作者亲自审照把关与含破圈拉新奖的分账账单。
- **纯净买家端 · 方案 A 线框草图第 2 轮（纯零售线框参考）**：[buyer-a-wireframes-r2.html](file:///Users/sparrow/wuxiantianzhen/design/buyer-a-wireframes-r2.html)
  - 2026-12-02 架构拍板：**取消审核志愿者，改为平台分配的「审核人员」（入口落定 W-03）；买家端（`packages/mp-buyer`）回归 100% 纯粹买家端**（仅保留 `市集` / `我的` 2 个一级底栏，零审核入口）。
  - 保留已确认的 11-29 细则：直播间与小程序同款同价无利润公开账本专款、纯毛线直绣 1–3 位字母/数字定制（零新增辅料 + 非默认不可退确认）、手作实况与随袋纪念卡仅展示**省份 + 织女工号**（无地级市）、标准款 7 天无理由退回平台退货站点。
- **历史探索存档（买家与志愿者同端阶段，已替代）**：[buyer-directions-hub.html](file:///Users/sparrow/wuxiantianzhen/design/buyer-directions-hub.html) · [buyer-a-wireframes.html](file:///Users/sparrow/wuxiantianzhen/design/buyer-a-wireframes.html) · [buyer-mall-prototype-v1.html](file:///Users/sparrow/wuxiantianzhen/design/buyer-mall-prototype-v1.html) · [volunteer-review-prototype-v1.html](file:///Users/sparrow/wuxiantianzhen/design/volunteer-review-prototype-v1.html)
- **织女工作台原型 v10（全链路逻辑畅通与可用性收口基线，待按 11-29 歧义排查微调）**：[weaver-workbench-v10.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-workbench-v10.html)
  - 基于双盲可用性审查与 2026-11-29 意图审定完成全路径收口（15 屏，手机框内 `15/15` 全可达零死锁，出货照精简为正面 + 侧面 2 张，新增特殊针法短视频讲解、部位对比图驳回、异地包装袋独立补领与工单语音录入）：
  - **装袋约好取件即刻解锁下一单图解**：完成包装与发货准备后立即解锁排队的下一单图解，释放晚间连续钩织产能。
  - **严格隐私隔离与双渠道发货（11-29 纠偏定稿）**：全端严禁向织女展示任何买家明文姓名、手机与详细地址（修正原文档误记）。小程序单上门户走快递100 一键预约，村镇不上门仅在商务核实支持「隐私寄件码（驿站核码打单、织女不见地址）」后开放；抖店单织女封袋拍封口照后点击「已装好」，由运营在抖店 ERP 批量叫快递，不让织女重复预约上门。领毛线页保持快递揽收（寄出）即入账且每周限申领 1 次，待同步清理驳回态残留的「重拍背面」旧文案并补齐纯毛线直绣定制提示。
  - **新手包在途衔接 + 拍照返回不困人 + 领毛线防误触**：直连筛选 `v7` 新手首日态（支持白纸配尺子写编号临时接首单）；拍照页点返回后提供「继续拍下一张」主按钮且不清空已拍记录；排队单开放 12 小时免费退回抽屉；修复领毛线 2 团记 1 团回滚问题，补齐首屏下滑看 12 色提示、寄出前收货地址确认抽屉与在途收货二次确认；收入看板账目与未绑卡文案 100% 自洽（12 色清单与收入流水页允许列表局部纵向滚动）。
- **织女筛选流程原型 v7（畅通闭环 + 免费新手包 + 全国静默分流基线，待按 11-29 歧义排查微调）**：[weaver-funnel-prototype-v7.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-funnel-prototype-v7.html)
  - 签约即免费安排寄送新手包（二维码包装袋、封口贴、纸卡片）并直跳 `weaver-workbench-v10.html?s=tab_offers&onboarding=new` 新手首日态。
  - 11-29 落包前待同步项：筛选判定改为「标记类淘汰 + 无固定及格线全池分位排名（如放行前 30%）」，仅达优先分位才进入试钩与实物小样终验；未达优先线或实物终验未通过均进入等候池（可等待低门槛订单或重考提分）。
- **织女工作台原型 v9（领毛线 R3-02 设计规范精修对照基线）**：[weaver-workbench-v9.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-workbench-v9.html)
  - 基于 3 轮线框比选胜出的 `R3-02`（[weaver-yarn-wireframes-r3.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-yarn-wireframes-r3.html)）按项目全套设计规范落版：
  - **极简单行顶卡 + 同位连点纯「+」按钮**：顶部卡片仅保留「你有 N 团免费毛线可领」单行标题（零副文案、零多余按钮），未选颜色行右侧采用 `44×44px` 无字纯 `+` 按钮，展开 `− N团 +` 后 `+` 键保持同一像素位方便拇指连点
  - **「满三团寄出」三段式绿色进度条动效主按钮**：底部主按钮初始为灰底「满三团寄出」，每加 1 团毛线以 `clip-path` 双层遮罩平滑推进 `1/3` → `2/3` → `3/3` 全绿（文字自动随绿底切换高对比度反白），满 3 团及超 3 团支持「确认寄出 X 团（留 Y 团下次领）」，1–2 团支持先记下颜色
  - **随滑吸顶瘦身窄条 + 在手订单用色动态置顶 + 外卖式底部已选篮**：开放 12 色全量纵向滑动，在手与排队订单用色自动置顶，滑到底部可点「展开改」就地增减已选色
- **领毛线 3 轮低保真线框探索稿**：[weaver-yarn-wireframes.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-yarn-wireframes.html) · [weaver-yarn-wireframes-r2.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-yarn-wireframes-r2.html) · [weaver-yarn-wireframes-r3.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-yarn-wireframes-r3.html)
- **领毛线页 4 套重设计并列对比稿（探索提案）**：[weaver-yarn-variants.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-yarn-variants.html)
  - 同一页面横向并列展示 4 套结构各异的领毛线方案（A 快递袋三格具象凑单槽 / B 买菜式显式 `−/+` 加减清单 / C 按在手订单一键配齐 + 自选切换 / D 深蓝大字看板 + 底部抽屉挑色），支持顶部同步切换 `0 / 1 / 2 / 3 / 5 团` 与在途包裹状态
- **织女工作台原型 v8（Topinspo 组件整合对照基线）**：[weaver-workbench-v8.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-workbench-v8.html)
  - **领毛线隐藏后台账户 + 纯「团数」显示（零人民币、零积分、零余线盘点）**：毛线额度由后台隐藏账户随订单自动累计，织女端前台既不展示人民币金额也不展示积分数值，仅按后台累计结果直接对应显示整数可领团数（够 1 团显示「可领 1 团毛线」、够 2 团显示「可领 2 团毛线」……）；织女可自由选择领取颜色与团数，满 3 团方可寄出，且不追踪织女手中存线余量
  - 合入 5 项 Topinspo 交互模式精修：**`middle-truncation` 中间截断**（长取件地址锁死门牌号、长单号与收款卡锁死末位尾号）+ **`undo-toast` + `exit-motion`**（「先不接」零弹窗打断、微缩淡出补位 + 底部 5 秒可找回胶囊）
  - 补齐 **`card-stack` 排队单层叠景深卡边**、**`key-value-alignment` + `divider-vs-space`**（新单详情与寄件页改为去冒号定宽两列对齐）与 **`loading-button` 锁宽双层零位移加载态**（加载态 `0px` 晃动）
- **织女工作台原型 v7（Origin-Aware 与弱网保障对照基线）**：[weaver-workbench-v7.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-workbench-v7.html)
  - 完整融合更新后的设计规范与 Emil Kowalski 交互细节：**Origin-Aware 触发源锚定浮层**（留单上限与图解辅助菜单就近从触发点缩放展开，非对称入/退场 `180ms/130ms`）+ **嵌套浮层栈顶逐层关闭**（`maskStack` LIFO）
  - 内建 **弱网（Throttled 3G）提交防连点锁重入 + 断网失败原地保留输入重试**，以及 **`17px` 舒适阅读接单保障说明**（对齐 2026-11-27 律师合规定稿）
  - 补齐 GPU `translateX` 滑块分段器、复制地址上下文勾标反馈与 `?s=&net=&wc=` URL 状态持久化，通过 `check-weaver-ux.mjs --browser` 双视口零告警校验
- **织女工作台原型 v6（四级视觉分层对照基线）**：[weaver-workbench-v6.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-workbench-v6.html)
  - 引入 `L0–L3` 四级视觉层级体系：接单页采用「L1 首推主卡（用线色点前置 + 唯一主按钮）+ L2 候选列表」并打通详情页，杜绝盲接与多主按钮抢焦
  - 按页面任务收敛 L0 状态栏（仅「接单」Tab 常驻开关并独立拆分「最多留几单」胶囊，「干活」页仅休息态轻提示，「领毛线/收入」零干扰），全站底部主操作栏锁定 `flex-shrink: 0` 兼容 `375×812` / `375×667` / `320×620` 零滚动零压扁
  - 对齐 14 天批量结款与未绑卡联动文案、领毛线缺线校准顺手加购、图解页 `>5:1` 相邻圈对比度 + 右上角画中画避让区 + 辅助抽屉护眼切换，通过 `check-weaver-ux.mjs` 零告警校验
- **织女工作台原型 v4/4-tab（功能对齐版）**：[weaver-workbench-4tab.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-workbench-4tab.html)
  - 保留 4-Tab 全流程状态演示，已同步 18 处文案整改与零押金更新，作为 v6 演进对照基线
- **织女筛选流程原型 v6（零押金签约最新定稿版）**：[weaver-funnel-prototype-v6.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-funnel-prototype-v6.html)
  - 对齐 2026-11-27 律师合规定稿，全面移除 200 元押金：首页展示「不收押金」，第 1 步改为「零押金与年满 18 周岁确认」，第 4 步改为「在线确认接单约定并直接开通接单」并直连工作台 `v9`
  - 保留 v5 首页微信一次性采集（登录 + 手机号 + 定位）、10 道审美暗标题、点选直进、全程可返回与快递100 上门取件，全 27 屏通过 `check-weaver-ux.mjs --browser` 双视口零溢出校验
- **织女筛选流程原型 v5（历史对照版）**：[weaver-funnel-prototype-v5.html](file:///Users/sparrow/wuxiantianzhen/design/weaver-funnel-prototype-v5.html)
  - 首页一次性完成微信原生采集（登录 + 手机号 + 位置，拒授可默认全国显示）
  - 10 道隐藏标签钩织审美题 + 静默分流机制（前台零失败提示）
  - 全程点选直进，非首页左上角全程保留「返回」
  - 寄样采用快递100 线下现结「预约上门取件」（仓库扫面单直认；保留村镇驿站自寄 + 后台 6 位织女码备选）
  - 注：该原型早于 2026-11-27 法律合规决策定稿，仍保留旧版 200 元押金流转示例；当前业务规则已改为**阶段 1 新手零押金接单**

## 2. 视觉与组件定版标准

- **主视觉风格**：质检靛青灰（`slate_indigo`）
  - 主色 `#293B63`（深态 `#1D2B4A`、浅底 `#F0F3F9`）
  - 页面底色 `#F5F6F8`、卡片 `#FFFFFF`、合格 `#177245`、警示 `#945610`、错误 `#C43626`
- **四级视觉层级（`L0–L3`）**：
  - `L0` 系统框架层（顶栏、根 Tab 状态栏、底部导航）-> `L1` 主舞台核心卡（全屏唯一主焦点与主 CTA）-> `L2` 次级说明与辅助区 -> `L3` 低权重工具操作
- **微信原生能力**：登录、手机号、收货地址簿、相机/相册、扫一扫、消息提醒、微信支付统一遵循微信官方组件规范（主色 `#07C160`，织女端不请求 GPS 定位，严禁对原生订阅弹窗做遮罩诱导勾选）。
- **字阶、画布与触控**：WeUI 字阶 `34 / 22 / 17 / 15 / 14 / 12px`，字重 `400–600`，可点控件高度 `>= 44px`（主按钮 `48–52px`），`375×812` 手机画布无 Emoji，一屏一画面禁止纵向滚动。

## 3. 文案设计规则（五条铁律）

1. **内部用语 → 通用语言**：严禁暴露业务、运营、财务、风控或研发内部术语，全部改为大众日常说法。
2. **小学生也能理解**：少笔画、高频口语字，禁用生僻字（如「茜」「挺括」）、书面语和英文缩写单位（统一用「厘米」）。
3. **对齐微信、抖音、淘宝成熟通用用语**：复用国民级 App 的熟悉表达（如 `微信一键登录`、`收货地址`、`预约上门取件`、`一键复制收件地址`、`扫一扫`、`开启消息提醒`、`查看进度`、`立即预约`、`原路退回`）。
4. **「四不出现」原则**：凡是不应该被织女看到、织女看到后没有意义、织女看到后会产生迷惑、或不能指导她具体行动的文案，一律不出现。
5. **零同屏重复，零废话填充（能不写就不写）**：同一屏同一层意思只说一次；标题已说清的不在副标题/卡片里重说；图示或按钮本身能看懂的不配冗余文字标签（如左右选图不写「选左边/选右边」、正误图示不重复上方拍摄要求）；选项本身直白时（如「接过单/没接过单」「每天 1–2 小时」）绝不硬凑同义副说明，考核题不写剧透式副标题。
6. **筛选题零正负面暗示（防迎合伪装）**：筛选类题目与选项严禁带褒贬词或明显“标准答案感”（如「愿意拆改 vs 不太想拆」「必须看视频」），一律设计成听起来都体面合理的中性习惯题、场景题或偏好题，让织女放松说真话，由后台暗标判分。

### 常见正反对照表

| 避免出现（反例） | 应该这样写（正例） | 触犯规则 |
|---|---|---|
| `织女入驻` / `毛线周转保证金` / `收线地址` | `报名接单` / `押金` / `收货地址` | ① 内部用语 |
| `回报完成` / `核对余线` / `袋码` / `封签` | `算完了` / `看看剩的毛线` / `每袋贴码` / `封条` | ① 内部用语 |
| `茜红` / `圆润挺括` / `高约 6cm` | `大红` / `圆圆鼓鼓的` / `高约 6 厘米` | ② 小学生难懂 |
| `比对卡` / `交期` / `期望上门` / `垫付` | `色卡` / `最晚寄出时间` / `想要快递员哪天来` / `自己先出` | ② 小学生难懂 |
| `约快递上门来取` / `刷新进展` / `复制收件地址` | `预约上门取件` / `查看进度` / `一键复制收件地址` | ③ 非主流通用语 |
| `防盗图核验` / `免拍身份证` / `无需写纸条` / `保持常亮中` | **直接删掉** | ④ 四不出现 |
| 标题说「按件算钱」副标题再说「按件拿手工费」/ 选项「每天 1–2 小时」下再写「有空钩一点」/ 正误图下方重复写上方要求 | **直接删掉，同一屏只说一次** | ⑤ 零同屏重复与废话填充 |
