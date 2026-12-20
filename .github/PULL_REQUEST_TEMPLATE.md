## Why
<!-- State the problem, user impact, or goal this PR solves. -->

## What changed
- <!-- List the concrete behavior or structural changes. -->

## Scope
- <!-- Files/packages touched; note what is explicitly out of scope. -->

## Blast Radius
- Risk level & affected callers/contracts/schemas: <!-- low / medium / high -->
- Rollback: <!-- `git revert <sha>` or prior tag/config recovery step; note any DB/migration impact. -->

## Verification
- [ ] `./scripts/with-node.sh npm run verify` (all 12 gates green)
- [ ] `./scripts/with-node.sh npm run review:ai -- --base origin/main --author-vendor <vendor>` (no unresolved blockers)
- [ ] If touching formal-covered files: `./scripts/with-node.sh npm run formal:<slug>`
- [ ] If touching `packages/admin`, `router.ts`, or core flows: `verify-wxtz` E2E evidence
- [ ] If touching `packages/mp-weaver` / `packages/mp-buyer`: `./scripts/with-node.sh npm run verify:mp`
- [ ] Evidence / logs: <!-- link or paste concise command summary -->
