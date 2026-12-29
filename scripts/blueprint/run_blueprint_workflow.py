from __future__ import annotations

import sys
import time
from pathlib import Path, PurePosixPath
from typing import Any

# Run inside Antigravity run_workflow: globals (args, WORKSPACES, agent, parallel, phase, log,
# tokens_used, with_budget, BudgetExceeded) are injected by the workflow runtime.
_CWD = Path.cwd().resolve()
_WS_ROOT = Path(WORKSPACES[0]).resolve() if WORKSPACES else _CWD
_REPO_ROOT = _CWD if (_CWD / "scripts" / "blueprint" / "planner.py").is_file() else _WS_ROOT
_SCRIPT_DIR = str(_REPO_ROOT / "scripts" / "blueprint")
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import planner  # noqa: E402


def _read_args() -> dict[str, Any]:
    raw = args if isinstance(args, dict) else {}
    manifest_rel = str(raw.get("manifestPath") or "").strip()
    if not manifest_rel or manifest_rel.startswith("/") or ".." in PurePosixPath(manifest_rel).parts:
        raise ValueError(f"Invalid manifestPath arg: {manifest_rel!r}")
    only_raw = raw.get("onlyCardIds")
    only_ids = {str(x).strip() for x in only_raw if str(x).strip()} if isinstance(only_raw, list) else None
    max_parallel = int(raw.get("maxParallel", 1))
    if max_parallel < 1:
        raise ValueError("maxParallel must be >= 1")
    return {
        "manifestPath": manifest_rel,
        "maxCards": int(raw["maxCards"]) if raw.get("maxCards") is not None else None,
        "maxParallel": max_parallel,
        "onlyCardIds": only_ids,
        "dryRun": bool(raw.get("dryRun", False)),
        "maxWallSeconds": int(raw["maxWallSeconds"]) if raw.get("maxWallSeconds") is not None else None,
        "maxTotalTokens": int(raw["maxTotalTokens"]) if raw.get("maxTotalTokens") is not None else None,
    }


def _preflight_prompt(manifest_rel: str, dry_run: bool) -> str:
    fetch_line = (
        "1. 不要执行 git fetch、git checkout 或任何写入操作（保持当前工作区完全只读）。运行 `git rev-parse origin/main` 读取本地已知 origin/main SHA。"
        if dry_run
        else "1. 执行 `git fetch origin main`（严禁 checkout 或修改工作区任何文件），然后运行 `git rev-parse origin/main`。"
    )
    return f"""你是蓝图流水线的只读 Preflight 探针，严格禁止修改、新建或删除任何文件，禁止 checkout 分支。
{fetch_line}
2. 先运行 `./scripts/with-node.sh gh auth status` 校验 GitHub CLI 鉴权与 TLS 连通性（严禁用 `curl` 等绕过 `gh` 来掩盖失败）：
   - 退出码为 0 时记 `ghAuthOk: true`、`ghAuthError: null`；
   - 退出码非 0 时记 `ghAuthOk: false`、`ghAuthError` 填真实 stderr 摘要，可直接令 `openPrs: []` 并继续收集其余只读字段后立刻 `finish`。
3. 仅当 `ghAuthOk` 为 `true` 时，运行 `./scripts/with-node.sh gh pr list --state open --json number,title,url,headRefName,baseRefName,isDraft,isCrossRepository,author,changedFiles,files` 获取远端未合 PR 列表（自动优先 `$WXTZ_GH_BIN` / `$HOME/.local/node/bin/gh`，绕开本机插件 shim TLS 报错），并将 `author.login` 填入 `authorLogin`、整数 `changedFiles` 填入 `changedFilesCount`、`[f.path for f in files]` 填入 `changedFiles`。
4. 运行 `git show origin/main:{manifest_rel}` 读取 origin/main 上的最新清单 JSON 字符串（不存在或失败则返回 null）。
5. 运行 `uname -s` 判断当前是否运行在 Linux 云端 Devbox（Linux 且存在 `/workspace` 或环境变量表明 devbox 才算 True；macOS 一定是 False）。
6. 立刻调用 `finish` 返回符合 schema 的对象，不要做任何多余动作。"""


def _verify_merge_prompt(pr_number: int, prev_sha: str) -> str:
    return f"""你是蓝图流水线的独立只读合入复核探针，禁止修改任何文件或 checkout 分支。
1. 运行 `./scripts/with-node.sh gh pr view {pr_number} --json state,mergeCommit,files`（自动优先 `$WXTZ_GH_BIN` / `$HOME/.local/node/bin/gh`）。
2. 运行 `git fetch origin main && git rev-parse origin/main`。
3. 核验：PR 的 `state` 是否严格等于 `"MERGED"`，且最新 `origin/main` SHA 是否不同于 `{prev_sha}`（或已包含 `mergeCommit.oid`）。
4. 立刻调用 `finish` 返回 verified/prState/mergeCommitSha/originMainSha/changedFiles/reason（其中 `changedFiles` 为 `files[].path` 字符串数组）。"""


def _inspect_owned_pr_prompt(pr_number: int, branch: str) -> str:
    return f"""你是蓝图流水线的只读 Open PR 状态探针，禁止修改任何文件、禁止合并或关闭 PR。
1. 运行 `./scripts/with-node.sh gh pr view {pr_number} --json number,headRefOid,headRefName,isDraft,mergeable,mergeStateStatus,statusCheckRollup,comments`（自动优先 `$WXTZ_GH_BIN` / `$HOME/.local/node/bin/gh`）。
2. 核对 `headRefName` 是否为 `{branch}`，并汇总：
   - `ciState`: 全部必需检查（含远端 3 项 Verify）已完成且通过为 `"success"`，仍在运行为 `"pending"`，有失败为 `"failure"`，否则 `"unknown"`。
   - `reviewState`: 针对当前 `headRefOid` 存在 `github-actions[bot]` `deepseek-*` 完整评论且 0 introduced blocker（`PASS` 或 `WARN`）为 `"clean"`，有 blocker/截断为 `"blocked"`，暂无对应评论为 `"pending"`，否则 `"unknown"`。
   - `readyToMerge`: 仅当非 Draft、无冲突（`mergeable != "CONFLICTING"`）、`ciState == "success"` 且 `reviewState == "clean"` 时为 `true`。
3. 立刻调用 `finish` 返回符合 schema 的对象。"""


async def _run_dry(cfg: dict[str, Any], local_manifest: dict[str, Any]) -> str:
    phase("Preflight (Dry-Run)")
    preflight = await with_budget(
        lambda: agent(
            _preflight_prompt(cfg["manifestPath"], dry_run=True),
            schema=planner.PREFLIGHT_SCHEMA,
            role="Preflight (Dry-Run)",
            model="flash",
            workspace="inherit",
        ),
        max_agents=1,
        max_seconds=180,
        max_tokens=1_000_000,
    )
    active_manifest = local_manifest
    remote_m, remote_err = planner.parse_remote_manifest_json(preflight.get("manifestJson"))
    if remote_m is not None:
        active_manifest = remote_m
    elif remote_err is not None:
        log(f"remote manifest skipped in dry-run: {remote_err}")

    tsv_path = _REPO_ROOT / ".local-dev" / "blueprint-runs" / f"{active_manifest['blueprintId']}.tsv"
    db_path = planner.default_state_db_path(tsv_path)
    persisted = planner.load_blueprint_state(db_path, active_manifest["blueprintId"], create_if_missing=False)
    next_wave = planner.select_next_wave(
        active_manifest,
        max_parallel=cfg["maxParallel"],
        only_ids=cfg["onlyCardIds"],
        open_prs=preflight["openPrs"],
        repo_root=_REPO_ROOT,
    )
    owned_prs, isolated_stitch, foreign_prs = planner.classify_open_prs_for_brakes(
        preflight["openPrs"], next_wave, repo_root=_REPO_ROOT
    )
    brake = planner.evaluate_brakes(
        manifest=active_manifest,
        open_prs=preflight["openPrs"],
        completed_receipts=[],
        card_attempts=persisted["cardAttempts"],
        next_cards=next_wave,
        max_cards_override=cfg["maxCards"],
        manifest_path=cfg["manifestPath"],
        persisted_growth_streak=persisted["consecutiveNetLineGrowth"],
        repo_root=_REPO_ROOT,
        gh_auth_ok=bool(preflight.get("ghAuthOk", True)),
        gh_auth_error=preflight.get("ghAuthError"),
    )
    log(f"origin/main SHA: {preflight['originMainSha']}")
    log(f"isCloudDevbox: {preflight['isCloudDevbox']}")
    log(f"ghAuthOk: {preflight.get('ghAuthOk', True)}")
    log(f"openPrs: {len(preflight['openPrs'])} (owned={len(owned_prs)}, isolatedStitch={len(isolated_stitch)}, foreign={len(foreign_prs)})")
    log(f"persistedState: attempts={persisted['cardAttempts']}, growthStreak={persisted['consecutiveNetLineGrowth']}")
    log(
        "nextWave:",
        [
            f"{c['id']}(profile={planner.get_card_profile(c)}, budget={planner.resolve_card_budget(c)})"
            for c in next_wave
        ],
    )
    if next_wave:
        preview = planner.render_card_prompt(
            next_wave[0],
            active_manifest,
            manifest_path=cfg["manifestPath"],
            base_sha=preflight["originMainSha"],
            is_cloud_devbox=preflight["isCloudDevbox"],
        )
        log(f"promptPreview ({next_wave[0]['id']}, {len(preview)} chars):\n{preview[:600]}...")
    summary = planner.format_ketchup_summary(
        active_manifest, [], brake, dry_run=True, next_wave=next_wave
    )
    log(summary)
    return summary


async def _execute_single_card(
    card: dict[str, Any],
    *,
    active_manifest: dict[str, Any],
    manifest_rel: str,
    base_sha: str,
    is_cloud_devbox: bool,
    remaining_wall_seconds: int,
    remaining_run_tokens: int | None = None,
    resume_pr: dict[str, Any] | None = None,
    resume_reason: str | None = None,
) -> dict[str, Any]:
    profile = planner.get_card_profile(card)
    budget = planner.resolve_card_budget(card)
    card_seconds = min(budget["maxSeconds"], max(1, remaining_wall_seconds))
    card_tokens = (
        min(budget["maxTokens"], max(1, remaining_run_tokens))
        if remaining_run_tokens is not None
        else budget["maxTokens"]
    )
    prompt = planner.render_card_prompt(
        card,
        active_manifest,
        manifest_path=manifest_rel,
        base_sha=base_sha,
        is_cloud_devbox=is_cloud_devbox,
        resume_pr=resume_pr,
        resume_reason=resume_reason,
    )
    captured: list[dict[str, Any]] = []

    async def _run_card_agent() -> dict[str, Any]:
        receipt = await agent(
            prompt,
            schema=planner.CARD_RECEIPT_SCHEMA,
            role=f"{card['id']} {card['title']}",
            model="inherit",
            workspace="share",
        )
        captured.append(receipt)
        return receipt

    try:
        return await with_budget(
            _run_card_agent,
            max_agents=1,
            max_seconds=card_seconds,
            max_tokens=card_tokens,
        )
    except BudgetExceeded as exc:
        if captured:
            log(f"card {card['id']} returned receipt before post-turn budget check triggered: {exc}")
            return captured[0]
        return {
            "cardId": card["id"],
            "status": "failed",
            "prNumber": None,
            "prUrl": None,
            "headSha": None,
            "mergedSha": None,
            "netProdLines": None,
            "cloudBundleBytes": None,
            "changedFiles": None,
            "blockedReason": (
                f"单卡执行触发独立预算上限（profile={profile}, "
                f"maxTokens={card_tokens}, maxSeconds={card_seconds}s）：{exc}"
            ),
            "decisionsTsv": None,
            "summary": f"卡片 {card['id']} 超出单卡预算并已安全中止。",
        }


async def _verify_wave_receipts(
    wave_receipts: list[dict[str, Any]],
    *,
    prev_origin_main_sha: str,
) -> list[dict[str, Any]]:
    verified_receipts: list[dict[str, Any]] = []
    for receipt in wave_receipts:
        if receipt.get("status") != "merged":
            verified_receipts.append(receipt)
            continue

        pr_num = receipt.get("prNumber")
        if not isinstance(pr_num, int) or isinstance(pr_num, bool) or pr_num < 1:
            verified_receipts.append(
                {
                    **receipt,
                    "status": "failed",
                    "blockedReason": "执行代理返回 merged 但缺少合法 prNumber",
                }
            )
            continue

        phase(f"Verify {receipt['cardId']} PR #{pr_num}")

        def _make_verify_call(target_pr: int):
            return lambda: agent(
                _verify_merge_prompt(target_pr, prev_origin_main_sha),
                schema=planner.VERIFY_MERGE_SCHEMA,
                role=f"Verify PR #{target_pr}",
                model="flash",
                workspace="inherit",
            )

        try:
            ver = await with_budget(
                _make_verify_call(pr_num),
                max_agents=1,
                max_seconds=180,
                max_tokens=1_000_000,
            )
        except BudgetExceeded as exc:
            verified_receipts.append(
                {
                    **receipt,
                    "status": "failed",
                    "blockedReason": f"独立复核超时或超预算：{exc}",
                }
            )
            continue
        updated = dict(receipt)
        if isinstance(ver.get("changedFiles"), list):
            updated["changedFiles"] = [str(f) for f in ver["changedFiles"] if isinstance(f, str)]
        if not ver.get("verified"):
            updated["status"] = "failed"
            updated["blockedReason"] = f"独立复核未通过：{ver.get('reason')}"
        verified_receipts.append(updated)
    return verified_receipts


MIN_WAVE_WALL_SECONDS = 120
MIN_WAVE_TOKENS = 1_000_000


def _check_run_budget(
    run_started_at: float,
    max_wall: int,
    max_tok: int,
) -> tuple[dict[str, Any] | None, int, int]:
    elapsed_seconds = max(0.0, time.monotonic() - run_started_at)
    elapsed_int = int(elapsed_seconds)
    spent_tokens = int((tokens_used() or {}).get("total_tokens", 0))
    remaining_wall = int(max_wall - elapsed_seconds)
    remaining_tokens = max_tok - spent_tokens
    wall_floor = min(MIN_WAVE_WALL_SECONDS, max_wall) if elapsed_int == 0 and max_wall > 0 else MIN_WAVE_WALL_SECONDS
    token_floor = min(MIN_WAVE_TOKENS, max_tok) if spent_tokens == 0 and max_tok > 0 else MIN_WAVE_TOKENS
    wall_exhausted = max_wall <= 0 or (max_wall - elapsed_int) < wall_floor or remaining_wall <= 0
    tokens_exhausted = max_tok <= 0 or remaining_tokens <= 0 or remaining_tokens < token_floor
    if wall_exhausted or tokens_exhausted:
        return (
            {
                "stop": True,
                "code": "RUN_BUDGET_REACHED",
                "reason": (
                    f"已达整轮预算下限/上限（剩余 {remaining_tokens} tokens / {remaining_wall}s，"
                    f"已用 {spent_tokens} / {max_tok} tokens，{elapsed_int}s / {max_wall}s），"
                    "安全收尾不中断已完成记账。"
                ),
                "details": {
                    "spentTokens": spent_tokens,
                    "maxTotalTokens": max_tok,
                    "elapsedSeconds": elapsed_int,
                    "maxWallSeconds": max_wall,
                    "remainingTokens": remaining_tokens,
                    "remainingWallSeconds": remaining_wall,
                    "minWaveWallSeconds": wall_floor,
                    "minWaveTokens": token_floor,
                },
            },
            max(0, remaining_wall),
            max(0, remaining_tokens),
        )
    return None, remaining_wall, remaining_tokens


async def _execute_merge_owned_pr(
    card: dict[str, Any],
    pr: dict[str, Any],
    *,
    active_manifest: dict[str, Any],
    is_cloud_devbox: bool,
    remaining_wall_seconds: int,
    remaining_run_tokens: int | None = None,
) -> dict[str, Any]:
    pr_num = int(pr["number"])
    prompt = planner.render_merge_owned_pr_prompt(
        card,
        active_manifest,
        pr,
        is_cloud_devbox=is_cloud_devbox,
    )
    call_seconds = min(600, max(1, remaining_wall_seconds))
    call_tokens = min(2_000_000, max(1, remaining_run_tokens)) if remaining_run_tokens is not None else 2_000_000
    try:
        return await with_budget(
            lambda: agent(
                prompt,
                schema=planner.CARD_RECEIPT_SCHEMA,
                role=f"Merge {card['id']} PR #{pr_num}",
                model="inherit",
                workspace="inherit",
            ),
            max_agents=1,
            max_seconds=call_seconds,
            max_tokens=call_tokens,
        )
    except BudgetExceeded as exc:
        return {
            "cardId": card["id"],
            "status": "failed",
            "prNumber": pr_num,
            "prUrl": pr.get("url"),
            "headSha": None,
            "mergedSha": None,
            "netProdLines": None,
            "cloudBundleBytes": None,
            "changedFiles": None,
            "blockedReason": f"自有 PR #{pr_num} 幂等收尾触发预算上限：{exc}",
            "decisionsTsv": None,
            "summary": f"自有 PR #{pr_num} 自动合入超时中止。",
        }


async def _run_live(cfg: dict[str, Any], initial_manifest: dict[str, Any]) -> str:
    brakes_cfg = {**planner.DEFAULT_BRAKES, **(initial_manifest.get("brakes") or {})}
    max_cards = cfg["maxCards"] if cfg["maxCards"] is not None else int(brakes_cfg["maxCardsPerRun"])
    max_wall = cfg["maxWallSeconds"] if cfg["maxWallSeconds"] is not None else int(brakes_cfg["maxWallSeconds"])
    max_tok = cfg["maxTotalTokens"] if cfg["maxTotalTokens"] is not None else int(brakes_cfg["maxTotalTokens"])
    max_attempts = int(brakes_cfg["maxAttemptsPerCard"])
    tsv_path = _REPO_ROOT / ".local-dev" / "blueprint-runs" / f"{initial_manifest['blueprintId']}.tsv"
    db_path = planner.default_state_db_path(tsv_path)
    persisted = planner.load_blueprint_state(db_path, initial_manifest["blueprintId"], create_if_missing=True)

    completed_receipts: list[dict[str, Any]] = []
    card_attempts: dict[str, int] = dict(persisted["cardAttempts"])
    persisted_growth_streak = int(persisted["consecutiveNetLineGrowth"])
    active_manifest = initial_manifest
    brake: dict[str, Any] = {"stop": False, "code": None, "reason": "ok", "details": {}}
    run_started_at = time.monotonic()

    for step_idx in range(1, max_cards * max_attempts + 3):
        budget_brake, _, _ = _check_run_budget(run_started_at, max_wall, max_tok)
        if budget_brake is not None:
            brake = budget_brake
            break

        phase(f"Preflight #{step_idx}")
        preflight = await with_budget(
            lambda: agent(
                _preflight_prompt(cfg["manifestPath"], dry_run=False),
                schema=planner.PREFLIGHT_SCHEMA,
                role=f"Preflight #{step_idx}",
                model="flash",
                workspace="inherit",
            ),
            max_agents=1,
            max_seconds=180,
            max_tokens=1_000_000,
        )
        post_preflight_brake, remaining_wall, remaining_tokens = _check_run_budget(
            run_started_at, max_wall, max_tok
        )
        if post_preflight_brake is not None:
            brake = post_preflight_brake
            break
        if preflight.get("ghAuthOk") is False:
            brake = planner.evaluate_brakes(
                manifest=active_manifest,
                open_prs=preflight.get("openPrs") or [],
                completed_receipts=completed_receipts,
                card_attempts=card_attempts,
                gh_auth_ok=False,
                gh_auth_error=preflight.get("ghAuthError"),
                max_cards_override=max_cards,
                manifest_path=cfg["manifestPath"],
                persisted_growth_streak=persisted_growth_streak,
                repo_root=_REPO_ROOT,
            )
            break
        remote_manifest, remote_err = planner.parse_remote_manifest_json(preflight.get("manifestJson"))
        if remote_err is not None:
            brake = {
                "stop": True,
                "code": "HUMAN_GATE_REQUIRED",
                "reason": remote_err,
                "details": {},
            }
            break
        if remote_manifest is not None:
            active_manifest = remote_manifest

        active_max_attempts = int(
            {**planner.DEFAULT_BRAKES, **(active_manifest.get("brakes") or {})}["maxAttemptsPerCard"]
        )
        next_wave_all = planner.select_next_wave(
            active_manifest,
            max_parallel=cfg["maxParallel"],
            only_ids=cfg["onlyCardIds"],
            open_prs=preflight["openPrs"],
            repo_root=_REPO_ROOT,
        )
        owned_prs, _, foreign_prs = planner.classify_open_prs_for_brakes(
            preflight["openPrs"], next_wave_all, repo_root=_REPO_ROOT
        )
        if foreign_prs:
            brake = planner.evaluate_brakes(
                manifest=active_manifest,
                open_prs=preflight["openPrs"],
                completed_receipts=completed_receipts,
                card_attempts=card_attempts,
                next_cards=next_wave_all,
                last_receipt=None,
                max_cards_override=max_cards,
                manifest_path=cfg["manifestPath"],
                persisted_growth_streak=persisted_growth_streak,
                repo_root=_REPO_ROOT,
                gh_auth_ok=bool(preflight.get("ghAuthOk", True)),
                gh_auth_error=preflight.get("ghAuthError"),
            )
            if not brake.get("stop"):
                pr_nums = [str(p.get("number", "?")) for p in foreign_prs]
                brake = {
                    "stop": True,
                    "code": "OPEN_PR_EXISTS",
                    "reason": f"检测到远端存在非当前待跑卡的未合 Open PR（#{', #'.join(pr_nums)}），已停机防止分支碰撞。",
                    "details": {"openPrs": foreign_prs},
                }
            break

        if owned_prs:
            card, owned_pr = owned_prs[0]
            pr_num = int(owned_pr["number"])
            phase(f"Inspect {card['id']} PR #{pr_num}")

            def _make_inspect_call(target_pr: int, target_branch: str):
                return lambda: agent(
                    _inspect_owned_pr_prompt(target_pr, target_branch),
                    schema=planner.PR_RESUME_STATUS_SCHEMA,
                    role=f"Inspect PR #{target_pr}",
                    model="flash",
                    workspace="inherit",
                )

            try:
                pr_status = await with_budget(
                    _make_inspect_call(pr_num, card["branch"]),
                    max_agents=1,
                    max_seconds=180,
                    max_tokens=1_000_000,
                )
            except BudgetExceeded as exc:
                brake = {
                    "stop": True,
                    "code": "HUMAN_GATE_REQUIRED",
                    "reason": f"检查自有 PR #{pr_num} 状态超预算：{exc}",
                    "details": {"cardId": card["id"], "prNumber": pr_num, "prUrl": owned_pr.get("url")},
                }
                break

            action = planner.decide_owned_pr_action(
                pr_status,
                attempts=card_attempts.get(card["id"], 0),
                max_attempts=active_max_attempts,
            )
            if action == "stop_exhausted":
                brake = {
                    "stop": True,
                    "code": "CARD_RETRY_EXHAUSTED",
                    "reason": (
                        f"自有 PR #{pr_num}（{card['id']}）未全绿且已达重试上限"
                        f"（{card_attempts.get(card['id'], 0)} / {active_max_attempts} 次），已停机。"
                    ),
                    "details": {
                        "cardId": card["id"],
                        "prNumber": pr_num,
                        "prUrl": owned_pr.get("url"),
                        "reason": pr_status.get("reason"),
                    },
                }
                break

            resume_brake = planner.evaluate_brakes(
                manifest=active_manifest,
                open_prs=preflight["openPrs"],
                completed_receipts=completed_receipts,
                card_attempts=card_attempts,
                next_cards=[card],
                last_receipt=None,
                max_cards_override=max_cards,
                manifest_path=cfg["manifestPath"],
                persisted_growth_streak=persisted_growth_streak,
                allow_merge_resume_ids={card["id"]} if action == "merge" else None,
                repo_root=_REPO_ROOT,
                gh_auth_ok=bool(preflight.get("ghAuthOk", True)),
                gh_auth_error=preflight.get("ghAuthError"),
            )
            if resume_brake["stop"]:
                brake = resume_brake
                break

            exec_brake, remaining_wall, remaining_tokens = _check_run_budget(run_started_at, max_wall, max_tok)
            if exec_brake is not None:
                brake = exec_brake
                break

            if action == "merge":
                phase(f"Resume-Merge {card['id']} PR #{pr_num}")
                wave_receipts = [
                    await _execute_merge_owned_pr(
                        card,
                        owned_pr,
                        active_manifest=active_manifest,
                        is_cloud_devbox=preflight["isCloudDevbox"],
                        remaining_wall_seconds=remaining_wall,
                        remaining_run_tokens=remaining_tokens,
                    )
                ]
            else:
                next_attempt = card_attempts.get(card["id"], 0) + 1
                card_attempts[card["id"]] = next_attempt
                planner.record_card_attempt(
                    db_path,
                    active_manifest["blueprintId"],
                    card["id"],
                    next_attempt,
                    status="resuming_pr",
                    pr_number=pr_num,
                    pr_url=owned_pr.get("url"),
                    blocked_reason=str(pr_status.get("reason") or ""),
                )
                phase(f"Resume-Repair {card['id']} PR #{pr_num}")
                wave_receipts = [
                    await _execute_single_card(
                        card,
                        active_manifest=active_manifest,
                        manifest_rel=cfg["manifestPath"],
                        base_sha=preflight["originMainSha"],
                        is_cloud_devbox=preflight["isCloudDevbox"],
                        remaining_wall_seconds=remaining_wall,
                        remaining_run_tokens=remaining_tokens,
                        resume_pr=owned_pr,
                        resume_reason=str(pr_status.get("reason") or ""),
                    )
                ]

            verified_receipts = await _verify_wave_receipts(
                wave_receipts,
                prev_origin_main_sha=preflight["originMainSha"],
            )
            wave_brake = planner.record_wave_receipts(
                manifest=active_manifest,
                wave_receipts=verified_receipts,
                completed_receipts=completed_receipts,
                card_attempts=card_attempts,
                tsv_path=tsv_path,
                db_path=db_path,
                persisted_growth_streak=persisted_growth_streak,
                max_cards_override=max_cards,
                manifest_path=cfg["manifestPath"],
                repo_root=_REPO_ROOT,
            )
            if wave_brake["stop"]:
                brake = wave_brake
                break
            if action == "merge" and verified_receipts[0].get("status") != "merged":
                brake = {
                    "stop": True,
                    "code": "HUMAN_GATE_REQUIRED",
                    "reason": (
                        f"自有 PR #{pr_num} 幂等收尾未完成，已停机防无限重试："
                        f"{verified_receipts[0].get('blockedReason') or verified_receipts[0].get('summary') or 'merge failed'}"
                    ),
                    "details": {
                        "cardId": card["id"],
                        "prNumber": pr_num,
                        "prUrl": owned_pr.get("url"),
                    },
                }
                break
            continue

        exhausted_ids = planner.find_exhausted_cards(
            active_manifest,
            card_attempts,
            only_ids=cfg["onlyCardIds"],
        )
        if exhausted_ids:
            brake = {
                "stop": True,
                "code": "CARD_RETRY_EXHAUSTED",
                "reason": (
                    f"Preflight 拦截：卡片 {', '.join(exhausted_ids)} 已达重试上限"
                    f"（{active_max_attempts} 次），已停机。"
                ),
                "details": {"cardIds": exhausted_ids, "maxAttemptsPerCard": active_max_attempts},
            }
            break

        next_wave = planner.select_next_wave(
            active_manifest,
            max_parallel=cfg["maxParallel"],
            only_ids=cfg["onlyCardIds"],
            exclude_ids=set(exhausted_ids),
            open_prs=preflight["openPrs"],
            repo_root=_REPO_ROOT,
        )
        brake = planner.evaluate_brakes(
            manifest=active_manifest,
            open_prs=preflight["openPrs"],
            completed_receipts=completed_receipts,
            card_attempts=card_attempts,
            next_cards=next_wave,
            last_receipt=None,
            max_cards_override=max_cards,
            manifest_path=cfg["manifestPath"],
            persisted_growth_streak=persisted_growth_streak,
            repo_root=_REPO_ROOT,
            gh_auth_ok=bool(preflight.get("ghAuthOk", True)),
            gh_auth_error=preflight.get("ghAuthError"),
        )
        if brake["stop"] or not next_wave:
            break

        for c in next_wave:
            next_attempt = card_attempts.get(c["id"], 0) + 1
            card_attempts[c["id"]] = next_attempt
            planner.record_card_attempt(
                db_path,
                active_manifest["blueprintId"],
                c["id"],
                next_attempt,
                status="running",
            )

        phase(f"Execute {','.join(c['id'] for c in next_wave)}")
        exec_brake, remaining_wall, remaining_tokens = _check_run_budget(run_started_at, max_wall, max_tok)
        if exec_brake is not None:
            brake = exec_brake
            break

        def _build_exec(card: dict[str, Any]):
            return _execute_single_card(
                card,
                active_manifest=active_manifest,
                manifest_rel=cfg["manifestPath"],
                base_sha=preflight["originMainSha"],
                is_cloud_devbox=preflight["isCloudDevbox"],
                remaining_wall_seconds=remaining_wall,
                remaining_run_tokens=remaining_tokens,
            )

        if len(next_wave) == 1:
            wave_receipts = [await _build_exec(next_wave[0])]
        else:
            wave_receipts = await parallel(next_wave, _build_exec)

        verified_receipts = await _verify_wave_receipts(
            wave_receipts,
            prev_origin_main_sha=preflight["originMainSha"],
        )
        wave_brake = planner.record_wave_receipts(
            manifest=active_manifest,
            wave_receipts=verified_receipts,
            completed_receipts=completed_receipts,
            card_attempts=card_attempts,
            tsv_path=tsv_path,
            db_path=db_path,
            persisted_growth_streak=persisted_growth_streak,
            max_cards_override=max_cards,
            manifest_path=cfg["manifestPath"],
            repo_root=_REPO_ROOT,
        )
        if wave_brake["stop"]:
            brake = wave_brake
            break

    if db_path.is_file():
        planner.export_run_tsv(db_path, initial_manifest["blueprintId"], tsv_path)
    summary = planner.format_ketchup_summary(
        active_manifest, completed_receipts, brake, dry_run=False, next_wave=[]
    )
    log(summary)
    return summary


async def main() -> str:
    cfg = _read_args()
    manifest_file = _REPO_ROOT / cfg["manifestPath"]
    local_manifest = planner.load_manifest(manifest_file)
    errors = planner.validate_manifest(local_manifest, _REPO_ROOT)
    if errors:
        raise ValueError(f"Manifest validation failed ({cfg['manifestPath']}): {'; '.join(errors)}")

    if cfg["dryRun"]:
        res = await _run_dry(cfg, local_manifest)
        log("tokens_used:", tokens_used())
        return res

    res = await _run_live(cfg, local_manifest)
    log("tokens_used:", tokens_used())
    return res


result = await main()
result
