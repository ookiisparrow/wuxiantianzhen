# 02. Weaver Accept, 2-Photo Submit, and Blind QC

Drives the weaver fulfillment handoff from `offered` through `making` and 2-photo QC upload (`photo_review`), enforces staff reviewer blind redaction and negative guards, and approves the finished piece into `awaiting_seal`.

## Sub-features

- `bf-weaver-accept`: Weaver accepts the dispatched offer (`weaver.respondOffer` with `decision: "accept"`), transitioning `orderPackages.status` from `offered` to `making`.
- `bf-weaver-2photo-submit`: Weaver submits `frontOnScaleCard` + `sidePlumpness` photos with unique `imageHashes` (`weaver.submitFinishedWork`), creating a `photoReviews` record (`status: "pending"`, `requiredVotes: 1`) and moving the package to `photo_review` (since fresh weavers have `completedOrderCount < 10`, enforcing `reviewMode: "required"`).
- `bf-blind-qc-guards`: Verifies cross-app isolation (`mp-buyer` calling `reviewer.login` -> `FORBIDDEN`), blind redaction (`reviewer.listPending` omits `weaverId` and `targetId`; `reviewer.getCard` omits `weaverId` / `weaverNo` / `realName`), minimum inspection dwell (`dwellMs < 2000` -> `VALIDATION_ERROR`), and mandatory reject tags (`verdict: "reject"` with empty `partTags` -> `VALIDATION_ERROR`).
- `bf-blind-qc-approve`: Staff reviewer (`rev_01` / `123456`) submits `verdict: "exquisite"` (or `"pass"`) with `dwellMs >= 2000`, transitioning `photoReviews.status` to `approved` and `orderPackages.status` to `awaiting_seal`.

## How to get to it (user POV)

- Weaver opens `mp-weaver` workbench, taps the pending offer card to open `offer-detail`, accepts it, follows pattern steps, and uploads 2 required photos on `pages/submit/index`.
- Staff reviewer enters the hidden `W-03` reviewer desk (5-tap `.version-footer` on `pages/about/index`), signs in with `rev_01` / `123456`, opens the blind review card, waits >= 2s, and taps `精品通过` (`exquisite`) or `合格通过` (`pass`).

## Driving it with control-bizflow and ego-browser

Preconditions:

- Stage 01 completed: `<pkgMainId>` and `<pkgCancelId>` are `offered` to `main` and `cancel` weavers (`creditScore: 100`, `completedOrderCount: 0`).

- **Accept offer.** Run `control-bizflow.ts api --run-id <RUN_ID> --role mp-weaver --openid <mainOpenid> --action weaver.respondOffer --payload '{"packageId":"<pkgMainId>","decision":"accept"}'`. Observable result: `data.status === "making"`.
- **Submit 2 QC photos.** Run `control-bizflow.ts api --run-id <RUN_ID> --role mp-weaver --openid <mainOpenid> --action weaver.submitFinishedWork --payload '{"packageId":"<pkgMainId>","photoSlots":{"frontOnScaleCard":"cloud://local/front-ok.png","sidePlumpness":"cloud://local/side-ok.png"},"imageHashes":["bf_f_1","bf_s_1"]}'`. Observable result: `data.nextStatus === "photo_review"` and non-empty `data.reviewId`.
- **Check cross-app isolation.** Run `control-bizflow.ts api --run-id <RUN_ID> --role mp-buyer --openid oid_b_demo_01 --action reviewer.login --payload '{"username":"rev_01","password":"123456"}' --allow-error`. Observable result: `ok: false`, `code: "FORBIDDEN"`.
- **Login reviewer & verify blind redaction.** Run `reviewer.login` under `--role mp-weaver --openid oid_staff_rev_01` to obtain `data.token` (`<revToken>`), then call `reviewer.listPending` and `reviewer.getCard` with `{"reviewerToken":"<revToken>","reviewId":"<reviewId>"}`. Observable result: `listPending` omits `weaverId` and `targetId`; `getCard` omits `weaverId`, `weaverNo`, and `realName`.
- **Verify negative guards.** Call `reviewer.decide` with `dwellMs: 1200` (`VALIDATION_ERROR`) and with `verdict: "reject", partTags: [], dwellMs: 2300` (`VALIDATION_ERROR`) using `--allow-error`.
- **Approve review.** Call `reviewer.decide` with `{"reviewerToken":"<revToken>","reviewId":"<reviewId>","verdict":"exquisite","dwellMs":2300}`. Verify via `admin.lookupOrderFulfillmentCard` and `inspect --collection orderPackages --id <pkgMainId>` that `status === "awaiting_seal"`.

## Gotchas

- **Duplicate image hashes escalate to admin**: Reusing identical `imageHashes` across submissions triggers `duplicateFlag -> needs_admin` instead of regular blind review. Always pass unique hashes per order.
- **`reviewerToken` belongs inside `--payload`**: `control-bizflow.ts api` forwards `reviewerToken` inside the JSON `--payload`, matching `wxtz-api` router expectations.
- **MP WebView coverage boundary**: Driving `mp-weaver` via `control-bizflow.ts api` proves cloud state transitions and guards without requiring WeChat DevTools GUI. When `packages/mp-weaver` WXML/WXSS/JS changes, also run `npm run verify:e2e` ([verify-four-end-e2e.ts](../../../../scripts/verify-four-end-e2e.ts)) or `npm run verify:mp`.
