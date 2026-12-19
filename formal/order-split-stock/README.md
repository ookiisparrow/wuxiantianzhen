# Whole-Parent Poison-SKU / Partial Refund Split / Ready-Stock TLA+ Model

Formal TLA+ model covering whole-parent poison-SKU isolation on Douyin order import, merged 2-child partial aftersale refund split under concurrent late logistics CSV, and ready-stock reservation across payment gateway outcomes (`ok` / `failed` / `circuit_open`).

- **Run**: `npm run formal:order-split-stock`
- **Full guide, covered files, bounds, and sync steps**: [.agents/skills/verify-order-split-stock-formal/SKILL.md](../../.agents/skills/verify-order-split-stock-formal/SKILL.md)
- **Model**: [OrderSplitStock.tla](OrderSplitStock.tla)
- **Configs**: [OrderSplitStock.cfg](OrderSplitStock.cfg) (main model, all 5 invariants must PASS), [mutants/](mutants/) (4 mutants; each must FAIL on its target invariant)
