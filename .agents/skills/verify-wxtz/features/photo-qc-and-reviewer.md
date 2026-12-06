# 2-photo shipment QC, staff reviewer blind desk, and silent capacity gate

Verifies the finalized 2026-12-04 contract across `mp-weaver` (including the `W-03` hidden staff reviewer desk), pure `mp-buyer`, and `admin`. Weavers upload 2 standard finished-work photos (`frontOnScaleCard` and `sidePlumpness`), platform-assigned staff reviewers sign in inside `mp-weaver` (`rev_01` / `123456`) to submit single-reviewer 3-tier verdicts after a 2-second dwell guard (`dwellMs >= 2000`), `mp-buyer` calls to `reviewer.*` return `FORBIDDEN`, legacy `volunteer.*` routes return `NOT_FOUND`, and out-of-region applicants enter `reserve` and `wait_capacity` until admin releases them.

## Sub-features

- **2-photo shipment submission (`weaver.submitFinishedWork`)**: Requires `frontOnScaleCard` and `sidePlumpness` (no `backStitch`), then creates a 2-image `photoReviews` document (`status: "pending"`, `requiredVotes: 1`).
- **Staff reviewer authentication and app isolation (`reviewer.login`, `admin.upsertReviewer`, `admin.listReviewers`)**: `reviewer.login` verifies `username` and `password` against `reviewers.passwordHash` (`scrypt`) and issues a short-lived HS256 JWT under `mp-weaver`, even when the caller's `openid` has no weaver profile. Any call to `reviewer.*` with `app: "mp-buyer"` returns `FORBIDDEN`.
- **Blind review queue and card (`reviewer.listPending`, `reviewer.getCard`, `reviewer.listHistory`)**: Exposes `photoSlots` (`frontOnScaleCard`, `sidePlumpness`) and `customEmbroideryText` while redacting `weaverId` from every response.
- **3-tier decision, 2-second dwell guard, and self-review block (`reviewer.decide`)**: Rejects `dwellMs < 2000`, rejects `verdict: "reject"` without at least one valid tag from `REVIEW_REJECT_PART_TAGS` (`尺寸超差`, `五官歪斜`, `瘪塌露棉`, `收口线头`, `脏污杂色`, `直绣字母有误`), blocks self-review when the caller's `weaverOpenid` or `boundUserId` owns the target package, and accepts `dwellMs >= 2000` with `exquisite`, `pass`, or `reject` + valid `partTags`. On acceptance, it transitions `photoReviews` and `orderPackages` via CAS, inserts `reviewDecisions` (`dec_${reviewId}_${reviewerId}`), and updates `reviewers` counts.
- **Legacy route removal**: Any call to retired `volunteer.*` actions (`volunteer.getExam`, `volunteer.passExam`, `volunteer.listPending`, `volunteer.getCard`, `volunteer.vote`) returns `NOT_FOUND`.
- **National silent pool and `wait_capacity` gate (`weaver.funnelStep1`, `admin.funnelReleaseWaitCapacity`)**: Non-priority provinces such as `四川省` enter `apply_entry` silently with `silentPool: "reserve"`, land in `wait_capacity` after physical sample inspection, and advance to `pending_contract` via `admin.funnelReleaseWaitCapacity`.

## How to get to it (user POV)

1. A weaver in `making` status uploads 2 finished-work photos (`frontOnScaleCard` and `sidePlumpness`) through `mp-weaver` (`pages/submit`).
2. A platform reviewer opens `mp-weaver`, triggers the `W-03` 5-tap entry (4th tab **我的** -> `pages/about` bottom version, or the `pages/funnel` welcome footer fallback), signs in at `pages/reviewer-login`, opens a pending card in the 2-tab `pages/reviewer` desk, inspects both photos for at least 2 seconds, selects `exquisite`, `pass`, or `reject` with part tags, and leaves via top-left **退出审核**.
3. An out-of-region applicant submits Step 1 onboarding (`pages/funnel`), passes trial and physical sample inspection, waits in `wait_capacity`, and moves to `pending_contract` after an operator calls `admin.funnelReleaseWaitCapacity`.

## Driving it with ego-browser and control-wxtz

1. Launch and health-check an isolated server:
	```bash
	/Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node \
		.agents/skills/verify-wxtz/scripts/control-wxtz.mjs launch --run-id <RUN_ID>
	/Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node \
		.agents/skills/verify-wxtz/scripts/control-wxtz.mjs doctor --run-id <RUN_ID>
	```
2. Verify reviewer login, app isolation, and legacy route removal over live HTTP (`control-wxtz.mjs api --run-id <RUN_ID>`):
	- Call `reviewer.login` with `--role mp-weaver --openid oid_staff_rev_01` (non-weaver openid) and `--payload '{"username":"rev_01","password":"123456"}'`. Expect `ok: true` with `token` and `reviewer` (no `passwordHash`). Save `token` as `<REV_TOKEN>`.
	- Call `reviewer.login` with `--role mp-buyer --openid oid_b_demo_01 --allow-error` and `--payload '{"username":"rev_01","password":"123456"}'`. Expect `ok: false` and `code: "FORBIDDEN"`.
	- Call `reviewer.listPending` with `--role mp-buyer --openid oid_b_demo_01 --allow-error` and `--payload '{"reviewerToken":"<REV_TOKEN>"}'`. Expect `ok: false` and `code: "FORBIDDEN"`.
	- Call `volunteer.getExam` and `volunteer.vote` with `--role mp-buyer --openid oid_b_demo_01 --allow-error`. Expect `ok: false` and `code: "NOT_FOUND"`.
3. Verify blind card redaction, validation guards, self-review block, and CAS decisions:
	- Call `reviewer.listPending` with `--role mp-weaver --openid oid_staff_rev_01` and `--payload '{"reviewerToken":"<REV_TOKEN>"}'`. Confirm `rev_demo_01` appears, `weaverId` is absent, and `photoSlots` (`frontOnScaleCard`, `sidePlumpness`) is present.
	- Call `reviewer.getCard` with `--role mp-weaver --openid oid_staff_rev_01` and `--payload '{"reviewerToken":"<REV_TOKEN>","reviewId":"rev_demo_01"}'`. Confirm `weaverId` is absent and `photoSlots` plus `customEmbroideryText` (when set on custom orders) are returned.
	- Self-review block: call `reviewer.decide` using `--role mp-weaver --openid oid_w_mp_02 --allow-error` (the `weaverOpenid` that owns `pkg_rev_demo_01`) with `--payload '{"reviewerToken":"<REV_TOKEN>","reviewId":"rev_demo_01","verdict":"pass","partTags":[],"dwellMs":2500}'`. Expect `ok: false` and `code: "FORBIDDEN"`.
	- Dwell guard: call `reviewer.decide` with `--role mp-weaver --openid oid_staff_rev_01 --allow-error` and `--payload '{"reviewerToken":"<REV_TOKEN>","reviewId":"rev_demo_01","verdict":"pass","partTags":[],"dwellMs":1200}'`. Expect `ok: false` (`VALIDATION_ERROR`).
	- Reject tag guard: call `reviewer.decide` with `--role mp-weaver --openid oid_staff_rev_01 --allow-error` and `--payload '{"reviewerToken":"<REV_TOKEN>","reviewId":"rev_demo_01","verdict":"reject","partTags":[],"dwellMs":2200}'`. Expect `ok: false` (`VALIDATION_ERROR`).
	- Valid approve decision: call `reviewer.decide` with `--role mp-weaver --openid oid_staff_rev_01` and `--payload '{"reviewerToken":"<REV_TOKEN>","reviewId":"rev_demo_01","verdict":"exquisite","partTags":[],"dwellMs":2200}'`. Expect `ok: true`, `photoReviews/rev_demo_01.status === "approved"`, `photoReviews/rev_demo_01.verdict === "exquisite"`, and `orderPackages/pkg_rev_demo_01.status === "awaiting_seal"`.
	- 2-photo submit and reject with valid tags: as `--role mp-weaver --openid oid_w_live_01`, call `weaver.submitFinishedWork` on `pkg_making_demo_01` with `frontOnScaleCard` and `sidePlumpness`, inspect the created `rev_*` id, then call `reviewer.decide` as `oid_staff_rev_01` with `verdict: "reject"`, `partTags: ["五官歪斜"]`, and `dwellMs: 2300`. Confirm `photoReviews.status === "rejected"`, `rejectPartTags` equals `["五官歪斜"]`, and `orderPackages/pkg_making_demo_01.status` returns to `"making"`.
	- Call `reviewer.listHistory` as `oid_staff_rev_01` and confirm both decisions appear in reverse chronological order.
4. Verify national silent pool and `wait_capacity` release:
	- As `--role mp-weaver --openid oid_sc_verify`, submit `weaver.funnelStep1` (`四川省` / `成都市`) and confirm `stage: "apply_entry"` and `silentPool: "reserve"`.
	- Advance through `admin.funnelPassPortfolio`, `weaver.unlockExamSample`, `admin.funnelPassTrialPhotos`, and `admin.funnelSampleInspect`. Confirm `stage: "wait_capacity"`.
	- Run `admin.funnelReleaseWaitCapacity` and confirm `stage: "pending_contract"`.
5. Inspect persisted collections and save proof files under `.verify-artifacts/<RUN_ID>/`:
	```bash
	/Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node \
		.agents/skills/verify-wxtz/scripts/control-wxtz.mjs inspect --run-id <RUN_ID> --collection photoReviews
	/Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node \
		.agents/skills/verify-wxtz/scripts/control-wxtz.mjs inspect --run-id <RUN_ID> --collection reviewDecisions
	/Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node \
		.agents/skills/verify-wxtz/scripts/control-wxtz.mjs inspect --run-id <RUN_ID> --collection reviewers
	/Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node \
		.agents/skills/verify-wxtz/scripts/control-wxtz.mjs inspect --run-id <RUN_ID> --collection orderPackages
	/Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node \
		.agents/skills/verify-wxtz/scripts/control-wxtz.mjs inspect --run-id <RUN_ID> --collection recruitFunnel
	```
6. Tear down the instance when finished:
	```bash
	/Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node \
		.agents/skills/verify-wxtz/scripts/control-wxtz.mjs cleanup --run-id <RUN_ID>
	```

## Gotchas

- `reviewer.*` actions require `--role mp-weaver`. Calling any `reviewer.*` action with `--role mp-buyer` fails with `FORBIDDEN`, even with a valid `reviewerToken`.
- `reviewer.login` succeeds for any `mp-weaver` `openid` without requiring `auth.login` or weaver enrollment first. Keep your test `openid` distinct from the package's `weaverOpenid` (for example, `oid_staff_rev_01` instead of `oid_w_mp_02` or `oid_w_live_01`) unless you are testing the self-review block.
- Verify `reviewMode: "required"` on any package submitted through `weaver.submitFinishedWork` so it enters `photo_review` rather than `archived_skip`.
- Because `requiredVotes` defaults to `1`, a single accepted `reviewer.decide` call immediately settles `photoReviews` and `orderPackages` via CAS. Run negative guard checks (`FORBIDDEN`, `dwellMs < 2000`, missing `partTags`) on `rev_demo_01` before submitting an accepted verdict.
