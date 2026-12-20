# 14-Day Settlement Batch / 5-Min Confirm Lease / Partial Bounce / Double-Entry Ledger TLA+ Model

Formal TLA+ model covering `createSettlementBatchAndExportBankCsv`, `confirmSettlementBatchPaid` (5-min lease claim, expiry takeover, per-payee idempotent payout transaction, finalization & lock release), `voidSettlementBatch`, partial-bounce unpaid obligation re-entry, and double-entry ledger balance invariants (`packages/cloud/src/services/supplyAndPayout.ts`, `packages/cloud/src/kit/ledger.ts`).

- **Run**: `./scripts/with-node.sh node scripts/formal/check-payout-settlement.mjs`
- **Statechart check**: `./scripts/with-node.sh node formal/payout-settlement/view.mjs --check`
- **Full guide, covered files, bounds, and sync steps**: [.agents/skills/verify-payout-settlement-formal/SKILL.md](../../.agents/skills/verify-payout-settlement-formal/SKILL.md)
- **Model**: [PayoutSettlement.tla](PayoutSettlement.tla)
- **Configs**: [PayoutSettlement.cfg](PayoutSettlement.cfg) (main model, all 5 invariants must PASS), [mutants/](mutants/) (5 mutants; each must FAIL on its target invariant)
