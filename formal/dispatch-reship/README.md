# Dispatch / Aftersale Cancel / Auto-Reship TLA+ Model

Formal TLA+ model for one `douyin_online` single-order package across workstation dispatch WAL, buyer refund auto-cancel, auto-reship, and concurrent admin CSV logistics import.

- **Run**: `npm run formal:dispatch-reship`
- **Full guide, covered files, bounds, and baseline findings**: [.agents/skills/verify-dispatch-reship-formal/SKILL.md](../../.agents/skills/verify-dispatch-reship-formal/SKILL.md)
- **Model**: [DispatchReship.tla](DispatchReship.tla)
- **Configs**: [DispatchReship.cfg](DispatchReship.cfg) (main baseline), [control.cfg](control.cfg) (must PASS), [mutants/](mutants/) (each must FAIL on its target invariant)
