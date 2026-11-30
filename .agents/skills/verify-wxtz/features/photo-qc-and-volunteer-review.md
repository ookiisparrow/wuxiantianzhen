# 2-photo shipment QC, ~2s volunteer blind review, and silent capacity gate

Verifies the 2026-11-29 finalized contract across `mp-weaver`, `mp-buyer` (volunteer entry), and `admin`: weavers submit 2 standard photos (`frontOnScaleCard` + `sidePlumpness`), fan volunteers pass a server-graded 5-question onboarding exam (with weaver accounts strictly barred), cast blind votes after a ~2s invisible browse guard (`dwellMs >= 2000`), and national non-priority applicants silently enter `reserve` / `wait_capacity` until released by admin.

## Sub-features

- **2-photo shipment submission (`weaver.submitFinishedWork`)**: Requires `frontOnScaleCard` and `sidePlumpness` (no `backStitch`), creates a 2-image `photoReviews` record (`status: "pending"`).
- **Server-graded volunteer exam & weaver exclusion (`volunteer.getExam`, `volunteer.passExam`)**: `volunteer.getExam` returns 5 questions without answer keys; `volunteer.passExam` grades `answers` server-side (rejects spoofed `correctCount`), and blocks any user with `roles.includes("weaver")`.
- **~2s invisible dwell guard (`volunteer.getCard`, `volunteer.vote`)**: Redacts `weaverId`, rejects `dwellMs < 2000`, accepts `dwellMs >= 2000` (no 8s countdown lock), and updates `photoReviews.voteCount`.
- **National silent pool & `wait_capacity` gate (`weaver.funnelStep1`, `admin.funnelReleaseWaitCapacity`)**: Non-priority provinces (e.g., `四川省`) enter `apply_entry` silently with `silentPool: "reserve"`, land in `wait_capacity` after physical sample inspection, and advance to `pending_contract` via `admin.funnelReleaseWaitCapacity`.

## How to get to it (user POV)

1. A weaver in `making` status uploads 2 finished-work photos (`frontOnScaleCard` + `sidePlumpness`) via `mp-weaver` (`pages/submit`).
2. A fan buyer enters the volunteer panel in `mp-buyer` (`pages/volunteer`), loads the 5-question defect-spotting exam, submits answers, opens the blind review card, inspects both photos for >= 2 seconds, and submits a 1–5 score.
3. An out-of-region weaver submits Step 1 onboarding (`pages/funnel`), passes trial & physical sample inspection, waits in `wait_capacity`, and is released by an operator via `admin.funnelReleaseWaitCapacity`.

## Driving it with ego-browser and control-wxtz

1. Launch and health-check an isolated server:
   ```bash
   /Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node \
     .agents/skills/verify-wxtz/scripts/control-wxtz.mjs launch --run-id <RUN_ID>
   /Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node \
     .agents/skills/verify-wxtz/scripts/control-wxtz.mjs doctor --run-id <RUN_ID>
   ```
2. Exercise the 2-photo + volunteer + silent-pool flows over live HTTP (`control-wxtz.mjs api --run-id <RUN_ID>`):
   - `mp-buyer` (`oid_fan_verify`): `auth.login` → `volunteer.getExam` → `volunteer.passExam` with forged `{ "correctCount": 5 }` (expect `ok: false`) → `volunteer.passExam` with `{ "answers": { "q1": "B", "q2": "A", "q3": "A", "q4": "B", "q5": "A" } }` (expect `ok: true, status: "active"`).
   - `mp-buyer` (`oid_w_live_01` linked to weaver phone): verify `volunteer.passExam` returns `ok: false` (`FORBIDDEN`).
   - `mp-weaver` (`oid_w_mp_02`): accept a `making` package → call `weaver.submitFinishedWork` with `{ frontOnScaleCard, sidePlumpness }` → inspect `photoReviews` (`photoFileIds.length === 2`).
   - `mp-buyer` (`oid_fan_verify`): `volunteer.getCard` (confirm no `weaverId`) → `volunteer.vote` with `dwellMs: 1200` (expect `ok: false`) → `volunteer.vote` with `dwellMs: 2200` (expect `ok: true`).
   - `mp-weaver` (`oid_sc_verify`): `weaver.funnelStep1` (`四川省 / 成都市`) → confirm `stage: "apply_entry", silentPool: "reserve"` → advance through `admin.funnelPassPortfolio` / `weaver.unlockExamSample` / `admin.funnelPassTrialPhotos` / `admin.funnelSampleInspect` (expect `stage: "wait_capacity"`) → `admin.funnelReleaseWaitCapacity` (expect `stage: "pending_contract"`).
3. Inspect persisted state via `control-wxtz.mjs inspect --run-id <RUN_ID> --collection photoReviews` and `--collection recruitFunnel`, and save artifacts under `.verify-artifacts/<RUN_ID>/`.
4. Always tear down with `control-wxtz.mjs cleanup --run-id <RUN_ID>`.

## Gotchas

- `scripts/dev/seed.ts` seeds `usr_w_live_01` and `usr_w_mp_02` with `creditScore: 100` (or check `reviewMode: "required"` on new MTO packages so `weaver.submitFinishedWork` enters `photo_review` instead of `skip`).
- Volunteer `getCard` and `vote` require `mp-buyer` app context (`--role mp-buyer`), whereas `weaver.submitFinishedWork` requires `--role mp-weaver`.
