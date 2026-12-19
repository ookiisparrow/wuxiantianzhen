---
name: ux-draft
description: >-
  轻量快捷的 UI 草稿提案工作流（design/* 默认模式）。聚焦提案方向、视觉层次与全流程页面完整性，
  省去多视口矩阵、极限压力数据与无障碍专项审查。
---

# 轻量草稿提案工作流 (`ux-draft`)

## 1. 双轨分工

| 维度 | 草稿提案（`ux-draft` · **默认**） | 精修定稿（**按需点名**） |
|---|---|---|
| **触发** | 新增/改版 `design/*.html`、对比布局方案 | 明确要求「精修 / 定稿」，或落入 `packages/mp-*`、`packages/admin` |
| **加载技能** | 仅本文件 + `.agents/rules/design-copy-rules.md`（多方案可加 `prototype`）；跳过 `break-ui` / `better-accessibility` / `choreograph` / `gestures` / `mobile-native` / `better-ui` | `weaver-ux-guard` + 触控/动效/无障碍/抗压专项 |
| **验证范围** | 静态自检（免 `--browser`、极限超长文本压力集；未改 `packages/*` 或 `scripts/*` 时免 `npm test` 与 `verify-wxtz`） | `check-weaver-ux.mjs --browser` 双视口实测 + 截图取证 |

## 2. 规范底座与默认动效

- 织女端文案、字阶、L0–L3 与配色 Token 直接遵守 `.agents/rules/design-copy-rules.md` 与 `packages/mp-weaver/app.wxss`（不附多套配色切换器）。
- 买家/志愿者端突出手作实拍、专款账目与双图快审；总控台突出桌面高密度、状态徽章与批量导入导出。
- 动效用 `cubic-bezier(0.23, 1, 0.32, 1)`、`120ms–220ms`（微淡入 `125ms`）；气泡设 `transform-origin`，抽屉自底滑入，仅模态居中。

## 3. 三步执行流

1. **先亮提案**：动笔前 1 句话定调布局、减负方式与流转；多方案时沿布局/密度/引导给 2–3 个实质不同提案（禁纯换色凑数）。
2. **单文件闭环**：输出自包含 HTML（内联 CSS、真实模拟数据、简洁 SVG，禁 Lorem Ipsum）；主流程与分支态全部可点并附跳页目录（禁占位块）；用 `history.replaceState` 同步 `?s=<screenId>`、`?v=<variant>`。
3. **静态自检与预览交付**：
   ```bash
   ./scripts/with-node.sh node scripts/check-html-preview.mjs design/<target>.html
   # 仅文件名不含 weaver 的织女端草稿需补跑（design/*weaver*.html 已自动串联静态检查）：
   ./scripts/with-node.sh node .agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs design/<target>.html
   ```
   确认 `npm run preview:html`（`:3890`）在线，交付文件链接、手机直达 URL（`http://<LAN_IP>:3890/design/<target>.html` 与总目录）、方案取舍表与待拍板问题，停手等反馈。
