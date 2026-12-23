# PR Review Policy

This document is the single source of truth for PR code reviews in `wuxiantianzhen` (both local `npm run review:ai` and external LLMs connected to GitHub).

## 1. Convergence Goal (Google CL Standard)

Approve (`pass` or `warn`) when the PR leaves the codebase strictly healthier with no unacceptable new risk. Do not chase perfection. Returning `findings: []` is the best outcome when no real new defect exists; never pad findings.

## 2. `blocker` Bar (All Three Required)

1. **`scope = "introduced"`**: Created or worsened by this PR. Explicitly includes breaking untouched downstream callers and weakening tests or guard scripts.
2. **Concrete defect impact**: Runtime bug, race/lost CAS, auth or double-blind privacy leak, double-entry ledger / state-machine / dispatch-WAL invariant break, build/CI/deploy breakage, or weaver copy redline.
3. **Concrete trigger path**: Exact input, call path, or invariant violation.

**Architecture boundary note**: `packages/cloud/src/routes/*.ts` and `kit/parse.ts` enforce boundary auth and input validation. Do not speculate about missing auth or validation inside internal `services/*` functions when callers sit outside a `-U3` diff.

## 3. Preexisting Debt & Nits (`warning` Only)

`AGENTS.md` §2 forbids authors from modifying unrelated old code in feature PRs, so marking old issues as `blocker` creates a rule deadlock.

- Classify defects already present unchanged before this diff as `scope = "preexisting"` and `severity = "warning"`.
- Preexisting findings are never dropped; `scripts/ai-review-gate.mjs` automatically downgrades any `preexisting` `blocker` to `warning` while preserving the original annotation for follow-up Issue creation.
- Style preferences, refactoring ideas, extra edge-case test suggestions, and doc/skill reminders are `warning` (Nit) only.

## 4. Automated Gate Boundary

`npm run verify` enforces 12 automated gates defined in `scripts/verify-receipt.mjs` (`REQUIRED_VERIFY_STEPS`):

- `guard:env`, `check:version`, `check:shared-browser`, `audit:ratchet`, `check:test-hygiene`, `check:formal-drift`
- `lint`, `typecheck`, `check:indexes`, `check:html-preview`, `test`, `audit:bypass-range`

Do not emit formatting, lint, or TypeScript compile blockers that these gates already enforce.

## 5. Follow-Up Rounds & False Positives

- Follow-up reviews verify whether prior blockers are fixed and whether new fix lines introduced regressions. Do not move the goalposts on untouched code with new style or preference blockers.
- When a single-turn diff causes a false positive, do not add dead defensive code to appease the reviewer. Record `false-positive` with `file:line` or runnable test evidence per `docs/review/decisions-tsv-archiving-guide.md` (`decisions.tsv`).
- Defer preexisting warnings with `defer` and a GitHub Issue number.
