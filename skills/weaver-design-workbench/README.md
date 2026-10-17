# Install

This is a project-local Agent Skill. To make it visible in DSH's skill catalog, link it into the user skills directory:

```bash
ln -s "$(pwd)/skills/weaver-design-workbench" ~/.agents/skills/weaver-design-workbench
```

Then reload/restart the agent session. The skill name is `weaver-design-workbench`.

It assumes the repository is at the workspace root and the workbench is `design/`.
