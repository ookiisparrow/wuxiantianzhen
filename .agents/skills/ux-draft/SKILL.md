---
name: ux-draft
description: >-
  轻量快捷的 UI 草稿提案工作流（design/* 默认模式）。聚焦设计提案方向、视觉层次与全流程 UI 界面完整性，内建项目配色与微信 WeUI 规范底座，省去重型多视口矩阵、极限压力数据与无障碍专项挑刺。凡新增或迭代 design/* 界面草稿且未明确要求「精修/定稿」时使用。
---

# 轻量草稿提案工作流 (`ux-draft`)

本技能用于探索期**快速设计提案**：聚焦界面结构、状态闭环与视觉层级，跳过精修阶段的重型测试开销。

## 1. 双轨分工

| 维度 | 草稿提案模式（`ux-draft` · **默认**） | 精修定稿模式（全链路 · **按需点名**） |
|---|---|---|
| **触发场景** | 新增/改版 `design/*.html`、探索新界面、对比布局方案 | 明确要求「精修 / 定稿」，或落入 `packages/mp-*`、`packages/admin` |
| **加载技能** | 仅读本文件 + `.agents/rules/design-copy-rules.md`（多方案可加读 `prototype`） | `weaver-ux-guard` + `mobile-native` / `gestures` / `emil-design-eng` / `choreograph` / `better-ui` / `better-accessibility` / `break-ui` |
| **交付重心** | **设计提案说服力 + 100% 页面与状态完整可点** | 像素级圆角、焦点陷阱、手势容错、极限长文本抗压 |
| **验证深度** | 毫秒级静态自检（免 `--browser` 与 `npm test`） | `check-weaver-ux.mjs --browser` 双视口实测 + `break-ui` 截图取证 |

## 2. 规范底座与分端重心

- **配色、字阶、L0–L3 与织女端规则**：直接遵守 `.agents/rules/design-copy-rules.md`（质检靛青灰 `--brand: #293B63` / `--bg: #F5F6F8`，不再附带多套配色切换器）。
- **其他端重心**：
  - 买家/志愿者端（`design/*buyer*` / `*volunteer*`）：突出手作实拍质感、专款透明账目、自选定制边界清晰、正侧双图约 2 秒隐形防误触快审顺畅。
  - 运营总控台（`design/*admin*`）：桌面高密度工作区、状态流转徽章清晰、批量导入导出动线直达。
- **零成本默认动效**：统一用 `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`，时长 `120ms–220ms`（微淡入 `125ms`）；触发式菜单/气泡设 `transform-origin` 指向触发源，底部抽屉自底滑入，仅独立模态居中。

## 3. 三步执行流

1. **先亮提案**：动笔前用 1 句话定调布局划分、减负方式与状态流转；需要多方案比选时，在右侧轻量切换栏沿 **布局结构 / 信息密度 / 引导方式** 给 2–3 个实质不同提案（禁纯换色凑变体）。
2. **单文件闭环交付**：
   - 输出单文件自包含 HTML（内联 CSS + 真实业务模拟数据 + 简洁 SVG 图示，禁 Lorem Ipsum）。
   - 主流程每一屏及分支状态（空态、待审、通过、驳回、抽屉/弹窗）全部可点，右侧附 **页面速览跳页目录**，严禁「此处略」占位块。
   - 切屏或多方案切换时用 `history.replaceState` 同步 URL 参数（如 `?s=<screenId>`、`?v=<variant>`），刷新不丢当前评审页。
3. **静态自检与手机预览交付**：
   - 跑静态门禁（自动校验 `viewport-fit=cover`、`460px` 真机去壳、WeUI Token、禁用词、死路由、栈顶关闭等）：
     ```bash
     node scripts/check-html-preview.mjs design/<target>.html
     # 织女端草稿额外执行（不加 --browser）：
     node .agents/skills/weaver-ux-guard/scripts/check-weaver-ux.mjs design/<target>.html
     ```
   - 确认 `npm run preview:html`（`0.0.0.0:3890`）在线，交付文件链接、手机局域网直达地址（`http://<LAN_IP>:3890/design/<target>.html` 与总目录）、决策取舍表（`方案亮点 / 取舍代价`）及待拍板问题，**立即停手等待反馈**。

## 4. 草稿期减负红线

用户拍板定稿前，明确跳过：
- 不加载 `break-ui`、`better-accessibility`、`choreograph`、`gestures`、`mobile-native`、`better-ui`；
- 不编写极限超长文本压力测试集；
- 不启动无头浏览器跑双视口矩阵；
- 未改动 `packages/*` 或 `scripts/*` 时不跑 `npm test` 与 `verify-wxtz`。
