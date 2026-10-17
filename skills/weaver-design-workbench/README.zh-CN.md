# 安装

这是一个项目内的 Agent Skill。要让 DSH 在技能目录里看到它，把它链接到用户技能目录：

```bash
ln -s "$(pwd)/skills/weaver-design-workbench" ~/.agents/skills/weaver-design-workbench
```

然后重新加载/重启会话。技能名是 `weaver-design-workbench`。

它假设仓库根目录就是工作区，工作台在 `design/`。
