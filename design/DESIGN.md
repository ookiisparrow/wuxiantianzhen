# 无限天真 · 设计规范与已保留基线

> 视觉 Token、四级层级（`L0–L3`）与文案判断铁律的唯一事实源位于 [.agents/rules/design-copy-rules.md](../.agents/rules/design-copy-rules.md)；禁用词与替换映射、字阶、视口与动效门禁已编码至 [.agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs](../.agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs) 与 [scripts/check-html-preview.mjs](../scripts/check-html-preview.mjs)。全局研发路由见 [AGENTS.md](../AGENTS.md)。

## 1. 当前生效基线（按端唯一主稿）

| 端与模块 | 当前定稿 / 主稿 | 核心拍板摘要 |
|---|---|---|
| **运营 Web 总控台** | [admin-f3b3-pro-final.html](./admin-f3b3-pro-final.html) | F3-B3 紧凑高吞吐专版：48px 全平铺零折叠 10 页签顶栏、三类权责隔离（左栏人工拍板 / 右栏可收起自动驾驶与双波次）、三栏产品图解与客服工作台、已落包 `packages/admin`。 |
| **织女开工引导与绑卡** | [weaver-onboarding-guide-v3.html](./weaver-onboarding-guide-v3.html) | 零押金、零身份证前置；考核通过后 1 屏核对寄送地址 + 在线签协议即接单，收款储蓄卡延后至首次赚到手工费再 1 屏绑定（已落包 `packages/mp-weaver`）。 |
| **织女工作台 + 专职审照台** | [weaver-workbench-v11.html](./weaver-workbench-v11.html) | 21 屏合一闭环：4-Tab 织女端（`接单 / 干活 / 领毛线 / 我的`，2 图出货、纯团数领毛线、零买家明文隐私）+ W-03 版本号 5 连击进入 2-Tab 专职审核员审照台（已落包 `packages/mp-weaver`）。 |
| **织女招募筛选漏斗** | [weaver-funnel-prototype-v7.html](./weaver-funnel-prototype-v7.html) | 零押金 + 免费新手包 + 全国静默分流 + 10 题暗标排名；落包需对齐「标记淘汰 + 无固定及格线全池分位放行 / `wait_capacity` 等候池」。 |
| **买家端 · 创作者闪电直付** | [buyer-creator-v2.html](./buyer-creator-v2.html) | C 端零售为主 + 独立创作者代钩分舱；微信口令直达一屏闪电直付页（隐藏底栏、1–2 点成交，成交后解锁市集并锁 30 天破圈拉新分润）。 |
| **纯净买家端线框基准** | [buyer-a-wireframes-r2.html](./buyer-a-wireframes-r2.html) | `packages/mp-buyer` 回归 100% 纯粹买家端（仅 `市集 / 我的` 2 底栏，零审核入口）；保留直播同价无利润专款、纯毛线 1–3 位直绣定制与「省份 + 织女工号」隐私边界。 |

## 2. 历史演进对照稿（只作追溯，不作新增依据）

- **运营总控台演进**：[admin-console-drafts-v1.html](./admin-console-drafts-v1.html) · [admin-b-variants-v1.html](./admin-b-variants-v1.html) · [admin-b2-studio-v1.html](./admin-b2-studio-v1.html) · [admin-b2-fusion-v1.html](./admin-b2-fusion-v1.html) · [admin-f3-polish-v1.html](./admin-f3-polish-v1.html) · [admin-f3b-final-v1.html](./admin-f3b-final-v1.html) · [admin-f3b3-complete-v1.html](./admin-f3b3-complete-v1.html) · [admin-f3b3-pro-v2.html](./admin-f3b3-pro-v2.html)
- **织女工作台与审照演进**：[weaver-workbench-4tab.html](./weaver-workbench-4tab.html) · [weaver-workbench-v6.html](./weaver-workbench-v6.html) · [weaver-workbench-v7.html](./weaver-workbench-v7.html) · [weaver-workbench-v8.html](./weaver-workbench-v8.html) · [weaver-workbench-v9.html](./weaver-workbench-v9.html) · [weaver-workbench-v10.html](./weaver-workbench-v10.html) · [weaver-reviewer-wireframes.html](./weaver-reviewer-wireframes.html) · [weaver-reviewer-v1.html](./weaver-reviewer-v1.html)
- **领毛线与引导探索稿**：[weaver-yarn-wireframes.html](./weaver-yarn-wireframes.html) · [weaver-yarn-wireframes-r2.html](./weaver-yarn-wireframes-r2.html) · [weaver-yarn-wireframes-r3.html](./weaver-yarn-wireframes-r3.html) · [weaver-yarn-variants.html](./weaver-yarn-variants.html) · [weaver-onboarding-guide-v1.html](./weaver-onboarding-guide-v1.html) · [weaver-onboarding-guide-v2.html](./weaver-onboarding-guide-v2.html)
- **织女漏斗早期稿**：[weaver-funnel-prototype-v5.html](./weaver-funnel-prototype-v5.html)（含旧 200 元押金，已废止） · [weaver-funnel-prototype-v6.html](./weaver-funnel-prototype-v6.html)
- **买家与志愿者早期存档**：[buyer-creator-v1.html](./buyer-creator-v1.html) · [buyer-directions-hub.html](./buyer-directions-hub.html) · [buyer-a-wireframes.html](./buyer-a-wireframes.html) · [buyer-mall-prototype-v1.html](./buyer-mall-prototype-v1.html) · [volunteer-review-prototype-v1.html](./volunteer-review-prototype-v1.html)
