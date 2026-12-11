# 无限天真 · 版本更新记录（CHANGELOG）

> 每次通过 `npm run release:bump -- <patch|minor|major> --note "..."` 同步前端版本号时自动追加。

## v1.0.4 (2026-12-12)

- **范围**：开发版 → 正式版（基线 `9f6d3db`）
- **变更**：自动发货全链路 8 模块审核修复：44 项阻断 + 21 项降级（进件/派单/发件/调度/风控告警/售后拦截/对账库存/总控台），新增云端高危工单 Webhook 推送与派单租约锁

## v1.0.3 (2026-12-11)

- **范围**：全端统一正式微信云环境（`cloud1-d8g0zdtwsc86f0ed8`）+ 前端版本号显示与发布 Skill
- **变更**：
  - 开通并迁移至唯一正式微信云环境 `cloud1-d8g0zdtwsc86f0ed8`（织女端正式 AppID `wx54503a5b14130683`），取缔旧测试库 `gengduomi` 并加入 `guard:env` 黑名单。
  - 修复微信云开发 Nodejs20 SCF 定时器上下文识别（5 个云端定时任务实测 `200 OK`）。
  - 运营总控台、织女端小程序、买家端小程序统一接入 `v1.0.3` 前端版本号与环境标识，新增 `scripts/bump-version.mjs` 自动同步脚本与 `.agents/skills/release-wxtz/SKILL.md` 发布流程 Skill。
