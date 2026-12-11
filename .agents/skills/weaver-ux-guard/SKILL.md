---
name: weaver-ux-guard
description: >-
  织女端适老、低识字与高信任交互守卫（融合 GOV.UK 一页一事、Vitaly Friedman 适老与 W3C COGA 认知友好规范、微信 WeUI 官方字阶及 Emil Kowalski 动效与触控准则）。凡设计、实现或审查织女端界面（design/*weaver* 与 packages/mp-weaver）必读并实跑校验脚本。
---

# 织女端适老与低认知负载 UX 守卫 (`weaver-ux-guard`)

织女端目标用户包含大量年长、老花眼或低识字手艺人。可自动拦截的 CSS、WeUI 字阶、Emoji、禁用词与替换词、英文单位、`<input>` 字号、禁用 `<select>`、视口与对比度规则已编码进 `scripts/check-weaver-ux.mjs`；文案与视觉基准见 `.agents/rules/design-copy-rules.md`。

以下仅列出**脚本无法自动判定、须在设计与精修阶段人工把关的语义与交互红线**：

## 1. 人工把关清单

1. **一屏一决策 & 持久标签（GOV.UK）**
   - 每屏最多承载 1 个输入域或 1 组互斥选择，严禁同屏混放两个独立决策（如「填快递单号」与「选发货方式」必须拆屏）。
   - 输入框上方必须有持久可见标题或说明，严禁仅靠输入即消失的 `placeholder` 提示填什么。
2. **直观引导 & 免打字优先（W3C COGA）**
   - 拍照标准页必须提供直观正误对比图示；凡可用微信授权、扫码、一键复制、单点直进完成的步骤，免打字入口放首位，手打键盘仅作兜底。
   - 严禁单靠颜色区分选中、合格/不合格或警告，必须叠加图形（勾/叉/感叹号）或文字标签。
   - 缺填或前置未完成须在控件旁展示持久行内提示（`role="alert"` / `.inline-hint`）并聚焦首错项，严禁仅靠 2 秒闪退 Toast 报错。
3. **焦点隔离与动效克制（Emil Kowalski）**
   - 底部抽屉或扫码层开启时，必须对背景主界面设置 `inert` 焦点隔离。
   - 键盘快捷键切屏、评审跳页、同屏切选项一律 `0ms` 瞬时更新；高频工作台零装饰动画（低频达成页若做编排，按业务重要度错峰 `30–60ms`）。
   - 触发式浮层与底部抽屉须从触发源方向展开（Origin-Aware）；可纵向滚动页面严禁直接挂抢占滚动的拖拽手势。
4. **弱网（3G）提交韧性（精修与落包必测）**
   - 在 Throttled 3G 下验证上传照片、预约取件、绑卡等异步按钮：点击即锁防重入、显示进行中反馈，失败后原地保留已填内容可重试。

## 2. 分阶段验证命令

```bash
# 阶段 A（design/* 草稿默认）：静态门禁（< 50ms，拦截动效/hover/reduced-motion/touch-action/视口/460px去壳/WeUI Token/Emoji/input字号/select/sim泄漏/死路由/栈顶Escape/禁用词与替换词/英文单位）
node .agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs design/<target>.html

# 阶段 B（精修定稿或落入 packages/mp-weaver 前）：叠加 ego-browser 375x667 & 320x620 双视口实测（零溢出、字号集合、触控热区、按钮防漂移、实色与有效透明度对比度 >= 4.5:1）
node .agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs design/<target>.html --browser
```
