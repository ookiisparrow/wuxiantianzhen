---
name: weaver-ux-guard
description: >-
  织女端适老、低识字与高信任交互守卫。凡设计、实现或审查织女端界面（design/*weaver* 与 packages/mp-weaver）必读并实跑校验脚本。
---

# 织女端适老与低认知负载 UX 守卫 (`weaver-ux-guard`)

静态规则见 `scripts/check-weaver-ux.mjs`（`design/*weaver*.html` 由 `check-html-preview.mjs` 自动调用），文案与视觉基准见 `.agents/rules/design-copy-rules.md`。以下仅列脚本无法判定的交互红线：

1. **一屏一决策 & 持久标签**：每屏最多 1 个输入域或 1 组互斥选择（如「填单号」与「选发货方式」必须拆屏）；输入框上方须有持久标题，禁仅靠 `placeholder`。
2. **直观引导 & 免打字优先**：拍照标准页配正误对比图；微信授权、扫码、一键复制、单点直进优先；禁单靠颜色区分选中/合格/警告，须叠加图形或文字；缺填或前置未完成用持久行内提示（`role="alert"` / `.inline-hint`）并聚焦首错项，禁仅靠 2 秒 Toast。
3. **焦点隔离与动效克制**：底部抽屉或扫码层开启时对背景设 `inert`；键盘切屏、跳页、同屏切选项 `0ms` 瞬时更新，高频工作台零装饰动画（达成页可错峰 `30–60ms`）；浮层/抽屉 Origin-Aware 展开，纵向滚动页禁挂抢占滚动的拖拽手势。
4. **弱网（3G）提交韧性**（精修与落包必测）：异步按钮（上传照片、预约取件、绑卡）点击即锁防重入、显进行中态，失败保留内容原地可重试。

## 验证命令

```bash
# 阶段 A（草稿且文件名不含 weaver 时单跑）：
./scripts/with-node.sh node .agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs design/<target>.html
# 阶段 B（精修定稿或落入 packages/mp-weaver 前）：375x667 & 320x620 双视口实测
./scripts/with-node.sh node .agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs design/<target>.html --browser
```
