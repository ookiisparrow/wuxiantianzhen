---
name: weaver-ux-guard
description: >-
  织女端适老、低识字与高信任交互守卫（融合 GOV.UK 一页一事、Vitaly Friedman 适老与 W3C COGA 认知友好规范、微信 WeUI 官方字阶及 Emil Kowalski 动效与触控准则）。凡设计、实现或审查织女端界面（design/*weaver* 与 packages/mp-weaver）必读并实跑校验脚本。
---

# 织女端适老与低认知负载 UX 守卫 (`weaver-ux-guard`)

织女端面对年长、老花眼或低识字手艺人。静态与双视口检查已编码至 `scripts/check-weaver-ux.mjs`；文案与视觉基准见 `.agents/rules/design-copy-rules.md`。以下仅列脚本无法自动判定的交互红线。

## 1. 人工把关清单

1. **一屏一决策 & 持久标签（GOV.UK）**
   - 每屏最多 1 个输入域或 1 组互斥选择，禁同屏混放两个独立决策（如「填快递单号」与「选发货方式」必须拆屏）。
   - 输入框上方须有持久可见标题或说明，禁仅靠输入即消失的 `placeholder` 提示。
2. **直观引导 & 免打字优先（W3C COGA）**
   - 拍照标准页须配直观正误对比图示；能微信授权、扫码、一键复制或单点直进的步骤，免打字入口放首位，键盘兜底。
   - 禁单靠颜色区分选中、合格/不合格或警告，必须叠加图形（勾/叉/感叹号）或文字标签。
   - 缺填或前置未完成须在控件旁显示持久行内提示（`role="alert"` / `.inline-hint`）并聚焦首错项，禁仅靠 2 秒闪退 Toast 报错。
3. **焦点隔离与动效克制（Emil Kowalski）**
   - 底部抽屉或扫码层开启时，对背景主界面设 `inert` 焦点隔离。
   - 键盘切屏、评审跳页、同屏切选项 `0ms` 瞬时更新；高频工作台零装饰动画（低频达成页编排错峰 `30–60ms`）。
   - 浮层与底部抽屉从触发源方向展开（Origin-Aware）；纵向滚动页禁挂抢占滚动的拖拽手势。
4. **弱网（3G）提交韧性（精修与落包必测）**
   - Throttled 3G 下验证上传照片、预约取件、绑卡等异步按钮：点击即锁防重入、显示进行中反馈，失败后原地保留内容可重试。

## 2. 分阶段验证命令

```bash
# 阶段 A（design/* 草稿默认）：静态门禁
./scripts/with-node.sh node .agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs design/<target>.html

# 阶段 B（精修定稿或落入 packages/mp-weaver 前）：叠加 375x667 & 320x620 真机视口实测
./scripts/with-node.sh node .agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs design/<target>.html --browser
```
