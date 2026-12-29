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

`npm run verify` enforces 14 automated gates defined in `scripts/verify-receipt.mjs` (`REQUIRED_VERIFY_STEPS`):

- `guard:env`, `check:version`, `check:shared-browser`, `check:contract-compat`, `audit:ratchet`, `check:test-hygiene`, `check:formal-drift`
- `lint`, `typecheck`, `check:indexes`, `check:html-preview`, `test`, `test:blueprint`, `audit:bypass-range`

Do not emit formatting, lint, or TypeScript compile blockers that these gates already enforce.

## 5. Follow-Up Rounds & False Positives

- Follow-up reviews verify whether prior blockers are fixed and whether new fix lines introduced regressions. Do not move the goalposts on untouched code with new style or preference blockers.
- When a single-turn diff causes a false positive, do not add dead defensive code to appease the reviewer. Record `false-positive` with `file:line` or runnable test evidence per `docs/review/decisions-tsv-archiving-guide.md` (`decisions.tsv`).
- Defer preexisting warnings with `defer` and a GitHub Issue number.

## 6. Remote DeepSeek Direct-Merge Gate (`npm run pr:merge`)

A PR may be merged directly into `main` (including paths in `.github/CODEOWNERS`, unless the user explicitly instructed not to merge) only through `npm run pr:merge -- <pr>` (`scripts/pr-merge.mjs`), which requires all checks below on the PR's current `HEAD`:

1. PR is open, non-draft, non-conflicting, and passes `scripts/check-pr-metadata.mjs`.
2. All 3 remote `Verify` jobs in `.github/workflows/verify.yml` completed with `conclusion = "success"`.
3. Remote **DeepSeek** review check (`AI PR 自动审查（Advisory）`) completed with `conclusion = "success"` and its `github-actions[bot]` comment (`<!-- wxtz-ci-ai-review -->`) reports `PASS` or `WARN`, `model = deepseek-*`, all chunks reviewed without capping, `truncatedBytes = 0`, `blockers = 0`, and a `commit` prefix matching `HEAD`.

**Optional local Claude review (`--require-claude`)**: Across both local macOS and Cloud Devbox environments, local Claude review (`npm run review:ai -- --base origin/main --model claude-sonnet-5-5 --no-fallback`, via `agy` or first-party Claude Code CLI `--runner claude` / `auto` using subscription OAuth `CLAUDE_CODE_OAUTH_TOKEN`) is optional by default so scarce Claude quota never stalls normal PRs or automated blueprint runs. When desired for high-risk changes, run it **after** remote `Verify` and DeepSeek pass; pass `--require-claude` (or `--claude-receipt <path>`) to enforce a genuine non-degraded Anthropic Claude receipt (`status` in `{"pass", "warn"}`, `blockerCount = 0`, `truncatedBytes = 0`, no Gemini quota fallback). Even without `--require-claude`, a fresh local receipt matching `HEAD` with `status = "block"` or `blockerCount > 0` still blocks `npm run pr:merge`. `--cloud-deepseek-only` (`npm run pr:merge:cloud`) remains accepted as a backward-compatible alias.

`scripts/pr-merge.mjs` enforces `--merge` when `scripts/formal/` advances `SYNC_COMMIT`, defaults to `--squash` otherwise, always passes `--match-head-commit <headSha>`, and never uses `--admin`. Direct `gh pr merge` and `gh api` PR merge calls are blocked by `scripts/hooks/pre-commit-verify-guard.mjs`.
