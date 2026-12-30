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

Do not emit formatting, lint, or TypeScript compile blockers that these gates already enforce (`check:contract-compat` enforces 133/133 TS7 response field/optionality/open-record compatibility and `spec.fields` retention; `lint` runs both `oxlint --type-aware` and `scripts/lint/ts7-semantic-guards.mjs` for route `DbAdapter` flow, `{ moved }`/`{ updated }` wrapper CAS checks, and `parse5` `packages/admin/index.html` security).

## 5. Follow-Up Rounds & False Positives

- Follow-up reviews verify whether prior blockers are fixed and whether new fix lines introduced regressions. Do not move the goalposts on untouched code with new style or preference blockers.
- When a single-turn diff causes a false positive, do not add dead defensive code to appease the reviewer. Record `false-positive` with `file:line` or runnable test evidence per `docs/review/decisions-tsv-archiving-guide.md` (`decisions.tsv`).
- When remote DeepSeek review emits a false-positive `introduced` `blocker` (`[F-<8hex>]`), the repository `OWNER` may post a PR comment with an unfenced line starting with `/wxtz-arbitrate` (`head_sha=<40-char SHA> finding_id=F-<8hex> verdict=false_positive evidence_type=test|code_ref|invariant evidence_ref=<path[:line[-end]]> reason="<>=20 non-whitespace chars>"`). The `issue_comment` workflow verifies the embedded v2 review state SHA-256 against the `github-actions` Check Run `external_id` on `HEAD`, re-evaluates the existing `github-actions[bot]` comment deterministically without calling the DeepSeek API, updates the verdict to `PASS_WITH_ARBITRATION` once all blockers on `HEAD` are covered, and marks the `AI PR 自动审查（Advisory）` Check Run green.
- Defer preexisting warnings with `defer` and a GitHub Issue number.

## 6. Remote DeepSeek Direct-Merge Gate (`npm run pr:merge`)

`.github/workflows/ai-review.yml` runs in parallel via `workflow_run` (`workflows: ["Verify"]`, `types: [requested]`, starting at second 0 on open same-repo PRs without triggering GitHub's public-repository default `pull_request_target` restriction) and `OWNER`-only `issue_comment` (`/wxtz-arbitrate`). The workflow checks out only the trusted default branch (`persist-credentials: false`, zero PR code execution), fetches PR commit objects for read-only `git diff` analysis (excluding `pnpm-lock.yaml`, `package-lock.json`, and synced generated artifacts by default), and publishes the `AI PR 自动审查（Advisory）` Check Run directly on `HEAD`.

A PR may be merged directly into `main` (including paths in `.github/CODEOWNERS`, unless the user explicitly instructed not to merge) only through `npm run pr:merge -- <pr>` (`scripts/pr-merge.mjs`), which requires all checks below on the PR's current `HEAD`:

1. PR is open, non-draft, non-conflicting, and passes `scripts/check-pr-metadata.mjs`.
2. All 3 remote `Verify` jobs in `.github/workflows/verify.yml` completed with `conclusion = "success"` (`jobs.verify` runs SANY + AST `check:formal-drift` on every PR; `jobs.formal` runs full 6-model TLC when a PR touches `formal/**`, `scripts/formal/**`, or `.github/workflows/verify.yml`, while `.github/workflows/nightly-deep.yml` runs full 6-model TLC and `FC_NUM_RUNS=2000` deep fuzzing nightly).
3. Remote **DeepSeek** review check (`AI PR 自动审查（Advisory）`) completed with `conclusion = "success"` and its `github-actions[bot]` comment (`<!-- wxtz-ci-ai-review -->`) reports `PASS`, `WARN`, or `PASS_WITH_ARBITRATION` (for `PASS_WITH_ARBITRATION`, `scripts/pr-merge.mjs` independently verifies matching `OWNER` `/wxtz-arbitrate` directives on the full 40-char `HEAD` SHA and commit-tree `evidence_ref`; `scripts/stitch-auto-merge.mjs` still requires native `PASS` or `WARN` for Stitch Bot PRs), `model = deepseek-*`, all chunks reviewed without capping, `truncatedBytes = 0`, `blockers = 0`, and a `commit` prefix matching `HEAD`.

**Quota-managed local Claude review (`npm run review:quota`, `--quota-auto`, and macOS `pr:merge`)**: On local macOS, after remote `Verify` (3/3) and remote DeepSeek both pass, `npm run pr:merge` probes `agy usage --json` (zero tokens) and applies 3-tier quota gating locked to `claude-sonnet-5-5` (`effort = medium`, single run right before merge, reusing archived v4 receipts):
- **Abundant** (`3p-weekly >= 40%` and `3p-5h >= 30%`): auto-reviews all code/config/guard PRs (skips pure `docs/`/`design/`/`README.md`/`CHANGELOG.md` diffs).
- **Conserve** (not abundant, and `3p-weekly >= 15%` and `3p-5h >= 15%`): auto-reviews **high-risk PRs only**, and reviews **only high-risk diff chunks** (receipt records tamper-evident `quotaScope = "high-risk-chunks"`).
- **Reserve / Unavailable** (`3p-weekly < 15%`, `3p-5h < 15%`, or missing 3P fraction buckets): automatically skips local Claude and falls back to remote `Verify` + DeepSeek merge.

Cloud Devbox (`isCloudDevboxEnv`), Stitch Bot PRs, `--cloud-deepseek-only`, and `--skip-auto-claude` always skip auto-Claude. Run `npm run review:quota` to inspect live quota, or `npm run review:ai -- --quota-auto --base origin/main` manually. Passing `--require-claude` (or `--claude-receipt <path>`) enforces a genuine full-PR Claude v4 receipt (`status` in `{"pass", "warn"}`, `blockerCount = 0`, `truncatedBytes = 0`, no Gemini fallback, and rejects partial `high-risk-chunks` receipts). Even without `--require-claude`, any fresh local receipt matching `HEAD` with `status = "block"` or `blockerCount > 0` still blocks `npm run pr:merge`. `--cloud-deepseek-only` (`npm run pr:merge:cloud`) remains accepted as a backward-compatible alias.

`scripts/pr-merge.mjs` defaults to `--squash` across normal and formal PRs (retaining legacy `--merge` fallback only if an explicit `+export const SYNC_COMMIT =` addition ever appears), always passes `--match-head-commit <headSha>`, and never uses `--admin`. Direct `gh pr merge` and `gh api` PR merge calls are blocked by `scripts/hooks/pre-commit-verify-guard.mjs`.
