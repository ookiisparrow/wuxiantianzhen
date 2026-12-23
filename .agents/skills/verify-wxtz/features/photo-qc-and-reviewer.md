# 2-photo shipment QC, staff reviewer blind desk, and silent capacity gate

Verifies weaver onboarding/sample funnel, 2-photo QC (`frontOnScaleCard`, `sidePlumpness`), `mp-weaver` hidden `W-03` staff reviewer desk (`reviewer.*`), `#reviewerModal` management, `mp-buyer` isolation (`FORBIDDEN`), retired `volunteer.*` removal (`NOT_FOUND`), and out-of-region `reserve` / `wait_capacity` release.

## Sub-features

- **Weaver onboarding & 2-photo QC**: `weaver.funnelStep1`, `weaver.unlockExamSample`, `weaver.submitTrialPhotos`, `weaver.scheduleSampleShipment`, `weaver.signContract`, `weaver.confirmStarterKitReceived`, and `weaver.submitFinishedWork` (requires `frontOnScaleCard` + `sidePlumpness`, no `backStitch`, creates `photoReviews` with `requiredVotes: 1` and full multi-SKU `itemsSummary`). Unified QC tier ladder (single canonical `completedOrderCount` increment on shipment in `kit/speed.ts`): `<10` -> `required`, `10..19` -> `sampled` (20% sampled QC), `>=20` -> `skip` (no D+7 `creditScore >= 120` gate; rejection resets to `required` for 3 clean shipped orders).
- **Reviewer auth & management (`#reviewerModal`) & SLA arbitration**: `reviewer.login` (`scrypt` password check issues HS256 JWT under `mp-weaver`; any `reviewer.*` call under `mp-buyer` returns `FORBIDDEN`), `admin.upsertReviewer`, and `admin.listReviewers` (under `settings` -> `data-settings-sec="weaver"` -> `#foldWeaverRecruit`). When `sweepPhotoReviewSla` flags overdue `pending` reviews (`slaAlertedAt > 0`, never auto-approving), `admin.overview.escalatedReviews` surfaces both `needs_admin` and SLA-overdue `pending` reviews with resolved temp media URLs (`审照超时待仲裁` badge + `itemsSummary` on inbox review cards) for manual arbitration via `admin.arbitratePhotoReview`.
- **Blind card & decision guards**: `reviewer.listPending`, `reviewer.getCard`, `reviewer.decide`, `reviewer.listHistory` redact `weaverId`, expose `photoSlots`, full multi-SKU `itemsSummary` + `customEmbroideryText`, enforce `dwellMs >= 2000`, require valid `REVIEW_REJECT_PART_TAGS` on `reject`, block self-review (`weaverOpenid` / `boundUserId`), and transition `photoReviews` + `orderPackages` via CAS.
- **Retired routes & silent pool**: `volunteer.*` routes return `NOT_FOUND`; non-priority provinces (e.g. `四川省`) enter `silentPool: "reserve"` via `weaver.funnelStep1`, land in `wait_capacity` after `admin.funnelSampleInspect`, and advance via `admin.funnelReleaseWaitCapacity`.

## How to get to it (user POV)

- Weaver submits trial/shipment photos in `mp-weaver`; staff reviewer enters `W-03` (5-tap version footer), signs in (`rev_01` / `123456`), inspects >=2s, and submits `exquisite` / `pass` / `reject + partTags`.
- Admin manages reviewer accounts under `.desktop-nav-seg button[data-tab="settings"]` -> `button[data-settings-sec="weaver"]` -> expand `#foldWeaverRecruit > summary` (collapsed by default) -> `button[data-open-reviewer="new"]` (`#reviewerModal`: `#inpRevName`, `#inpRevAcc`, `#inpRevPwd`, `#selRevBound`, `#btnRevSave`).

## Driving it with ego-browser and control-wxtz

1. **Auth, isolation & legacy removal**: Call `reviewer.login` (`--role mp-weaver --openid oid_staff_rev_01`, `rev_01`/`123456`) to capture `<REV_TOKEN>`. Pass `"reviewerToken":"<REV_TOKEN>"` inside `--payload` for subsequent `reviewer.*` calls. Confirm `reviewer.login` (with valid `username`/`password`, otherwise payload validation fails first with `VALIDATION_ERROR`) and `reviewer.listPending` under `--role mp-buyer` return `FORBIDDEN`, and `volunteer.getExam` / `volunteer.vote` return `NOT_FOUND`.
2. **Negative guards on `rev_demo_01` (run before approving)**: Confirm `weaverId` is absent in `reviewer.listPending` / `reviewer.getCard`; verify self-review (`oid_w_mp_02`, via `reviewer.getCard` or `reviewer.decide` with `dwellMs >= 2000`) returns `FORBIDDEN`, `dwellMs: 1200` returns `VALIDATION_ERROR`, and `verdict: "reject"` with empty `partTags` returns `VALIDATION_ERROR`.
3. **Positive approve & reject**: Approve `rev_demo_01` (`verdict: "exquisite"`, `dwellMs: 2200`) -> `pkg_rev_demo_01.status === "awaiting_seal"`. Submit 2 photos via `weaver.submitFinishedWork` on `pkg_making_demo_01` (`--role mp-weaver --openid oid_w_live_01` with unique `imageHashes` to avoid `duplicateFlag -> needs_admin`), reject with `partTags: ["五官歪斜"]` (`dwellMs: 2300`) -> returns to `"making"`, and verify `reviewer.listHistory`.
4. **Silent pool & full onboarding**: Start with `auth.login` (`--role mp-weaver --openid oid_sc_verify_01`, `{"phoneCode":"wx_phone_13800009988"}`) to register a fresh candidate, then exercise `weaver.funnelStep1` (`四川省`/`成都市`) -> `admin.funnelPassPortfolio` -> `weaver.unlockExamSample` -> `weaver.submitTrialPhotos` -> `admin.funnelPassTrialPhotos` -> `weaver.scheduleSampleShipment` (`{"mode":"self_dropoff","trackingNo":"SF_SC_SAMPLE_01"}`) -> `admin.funnelSampleInspect` (`wait_capacity`) -> `admin.funnelReleaseWaitCapacity` (`pending_contract`) -> `weaver.signContract` -> `admin.shipStarterKit` -> `weaver.confirmStarterKitReceived`.
5. Inspect `photoReviews`, `reviewDecisions`, `reviewers`, `orderPackages`, and `recruitFunnel` via `control-wxtz.mjs inspect` (and run `npm run verify:mp` for Mini-Program DevTools coverage).

## Gotchas

- `requiredVotes` defaults to `1`, so one accepted `reviewer.decide` immediately settles `rev_demo_01`; run all negative guard checks first.
- Keep `reviewMode: "required"` on packages submitted via `weaver.submitFinishedWork` so they enter `photo_review` rather than `archived_skip`.
