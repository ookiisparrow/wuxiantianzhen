# Blind Photo QC Review / SLA Escalation / Concurrent Cancellation TLA+ Model

Formal TLA+ model covering `submitFinishedWork` (standard, duplicate-flagged, skip-review), `submitKeptStockQcWork`, `sealAndSubmitShipment`, `loadPendingReviewForReviewer` (self-review isolation), `submitReviewerDecision` (photo-review CAS lock and reviewer counter updates), `adminArbitratePhotoReview`, `sweepPhotoReviewSla` (idempotent alert keeping queue open, never auto-approving), and concurrent package cancellation vs approval (`packages/cloud/src/services/fulfillment/photoReviewOps.ts`, `packages/cloud/src/services/fulfillment.ts`, `packages/cloud/src/kit/orderLifecycle.ts`).

- **Run**: `./scripts/with-node.sh node scripts/formal/check-blind-qc-sla.mjs`
- **Statechart check**: `./scripts/with-node.sh node formal/blind-qc-sla/view.mjs --check`
- **Full guide, covered files, bounds, and sync steps**: [.agents/skills/verify-blind-qc-sla-formal/SKILL.md](../../.agents/skills/verify-blind-qc-sla-formal/SKILL.md)
- **Model**: [BlindQcSla.tla](BlindQcSla.tla)
- **Configs**: [BlindQcSla.cfg](BlindQcSla.cfg) (main model, all 5 invariants must PASS), [mutants/](mutants/) (4 mutants; each must FAIL on its target invariant)
