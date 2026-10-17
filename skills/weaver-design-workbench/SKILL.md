---
name: weaver-design-workbench
description: Review or change the weaver mini-program design workbench in design/. Use for board/artboard checks, login-page exploration variants, screenshots, comment handoff, and regression checks. Not for generic UI design.
---

# Weaver Design Workbench

Use this when the task is about the local design workbench in `design/` — not for generic UI design or for the uni-app pages themselves.

## Read first

- `design/WORKFLOW.md` — the current board/artboard model, exploration flow, validation checklist.
- `design/README.md` — product/feature docs.

## Start and smoke check

```bash
cd design && python3 server.py
# in another shell, from repo root:
skills/weaver-design-workbench/scripts/smoke.sh
```

The server is <http://127.0.0.1:43182>. If the browser shows an old UI, hard refresh.

## Core model

```text
Board (canvas)
├─ flow board: 手机 artboards, real uni-app iframe
├─ explore board: 390×844 static artboards (login A/B/C)
└─ sheet board: one wide HTML, no phone frame
```

Every artboard has `boardId`, `src`, `device`, `tokens`, and optionally `static` + `variant`. Comments are scoped to the artboard (canvas id). Keep those fields intact.

## Common tasks

### Screenshot

```bash
skills/weaver-design-workbench/scripts/screenshot.sh \
  'http://127.0.0.1:43182/workbench.html' \
  'docs/ux/workbench-login-variants.png' 1428 983
```

For a single login variant:

```bash
skills/weaver-design-workbench/scripts/screenshot.sh \
  'http://127.0.0.1:43182/login-explore.html?variant=a' \
  'docs/ux/login-a.png' 390 844
```

### Add a page exploration

1. Read `design/WORKFLOW.md` §3.
2. Keep the full three-screen board HTML and add `?variant=a|b|c` single mode (390×844, no board header/card).
3. Add three static artboards on one explore board; each has the same `src` and a different `variant`.
4. Each artboard gets a name that states its bet (`A · 一句话`, `B · 先看钱`, `C · 有人带`).
5. Verify all three render different content; comments remain per artboard.

Do not turn a three-direction exploration into one phone artboard.

### Add a phone prototype or sheet

- Phone HTML: `＋HTML` → artboard on the active flow board.
- Wide sheet: `<meta name="wb-artboard" content="sheet">` plus optional `wb-width`/`wb-height` → new sheet board.
- Never put a sheet into a phone artboard.

### Verify

Run `scripts/smoke.sh`, then check:

- explore board has 3 visible artboards; main board has 2;
- switching boards does not mix cards;
- static artboards show distinct content and fixed 390 width;
- comments panel is enabled; `HTML`/sizes locked for static;
- no `design/__*.html` remains.

Use `scripts/clean-temp.sh` to remove test pages.

## Skillable vs judgment

Automate: server health, screenshots, board/artboard counts, temp cleanup, build/sync, handoff export.

Keep human: three-direction framing, copy tone for low-literacy users, visual taste, which direction to continue, whether a comment is resolved.

## Git

Commit feature + docs + screenshots together. Do not commit unrelated root files (`dsh-mobile-pair.*`). Main remote is Cursor Origin; if push fails with `Not logged in to Origin`, report it instead of rewriting history.
