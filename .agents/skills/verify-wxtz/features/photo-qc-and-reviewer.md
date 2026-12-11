# 2-photo shipment QC, staff reviewer blind desk, and silent capacity gate

Verifies 2-photo QC (`frontOnScaleCard`, `sidePlumpness`), `mp-weaver` hidden `W-03` staff reviewer desk (`reviewer.*`), `mp-buyer` isolation (`FORBIDDEN`), retired `volunteer.*` removal (`NOT_FOUND`), and out-of-region `reserve` / `wait_capacity` release.

## Sub-features

- **2-photo QC (`weaver.submitFinishedWork`)**: Requires `frontOnScaleCard` + `sidePlumpness` (no `backStitch`), creates `photoReviews` (`requiredVotes: 1`).
- **Reviewer auth & isolation (`reviewer.login`, `admin.upsertReviewer`, `admin.listReviewers`)**: `scrypt` password check issues HS256 JWT under `mp-weaver` (works for non-weaver openids); any `reviewer.*` call under `mp-buyer` returns `FORBIDDEN`.
- **Blind card & decision guards (`reviewer.listPending`, `reviewer.getCard`, `reviewer.decide`, `reviewer.listHistory`)**: Redacts `weaverId`, exposes `photoSlots` + `customEmbroideryText`, enforces `dwellMs >= 2000`, requires valid `REVIEW_REJECT_PART_TAGS` on `reject`, blocks self-review (`weaverOpenid` / `boundUserId`), and transitions `photoReviews` + `orderPackages` via CAS.
- **Retired routes & silent pool**: `volunteer.*` routes return `NOT_FOUND`; non-priority provinces (e.g. `四川省`) enter `silentPool: "reserve"` via `weaver.funnelStep1`, land in `wait_capacity` after `admin.funnelSampleInspect`, and advance via `admin.funnelReleaseWaitCapacity`.

## How to get to it (user POV)

- Weaver submits 2 photos in `mp-weaver`; staff reviewer enters `W-03` (5-tap version footer), signs in (`rev_01` / `123456`), inspects >=2s, and submits `exquisite` / `pass` / `reject + partTags`.

## Driving it with ego-browser and control-wxtz

1. **Auth, isolation & legacy removal**: Call `reviewer.login` (`--role mp-weaver --openid oid_staff_rev_01`, `rev_01`/`123456`) to capture `<REV_TOKEN>`. Confirm `reviewer.login` and `reviewer.listPending` under `--role mp-buyer` return `FORBIDDEN`, and `volunteer.getExam` / `volunteer.vote` return `NOT_FOUND`.
2. **Negative guards on `rev_demo_01` (run before approving)**: Confirm `weaverId` is absent in `reviewer.listPending` / `reviewer.getCard`; verify self-review (`oid_w_mp_02`) returns `FORBIDDEN`, `dwellMs: 1200` returns `VALIDATION_ERROR`, and `verdict: "reject"` with empty `partTags` returns `VALIDATION_ERROR`.
3. **Positive approve & reject**: Approve `rev_demo_01` (`verdict: "exquisite"`, `dwellMs: 2200`) -> `pkg_rev_demo_01.status === "awaiting_seal"`. Submit 2 photos via `weaver.submitFinishedWork` on `pkg_making_demo_01`, reject with `partTags: ["五官歪斜"]` (`dwellMs: 2300`) -> returns to `"making"`, and verify `reviewer.listHistory`.
4. **Silent pool**: Submit `weaver.funnelStep1` (`四川省`/`成都市`) -> `silentPool: "reserve"`; advance via `admin.funnelPassPortfolio` -> `weaver.unlockExamSample` -> `admin.funnelPassTrialPhotos` -> `admin.funnelSampleInspect` (`wait_capacity`) -> `admin.funnelReleaseWaitCapacity` (`pending_contract`).
5. Inspect `photoReviews`, `reviewDecisions`, `reviewers`, `orderPackages`, and `recruitFunnel` via `control-wxtz.mjs inspect`.

## Gotchas

- `requiredVotes` defaults to `1`, so one accepted `reviewer.decide` immediately settles `rev_demo_01`; run all negative guard checks first.
- Keep `reviewMode: "required"` on packages submitted via `weaver.submitFinishedWork` so they enter `photo_review` rather than `archived_skip`.
