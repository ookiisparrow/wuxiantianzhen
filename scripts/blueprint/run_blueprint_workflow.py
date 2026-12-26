from __future__ import annotations

import json
import sys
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
2. 运行 `gh pr list --state open --json number,title,url,headRefName` 获取远端未合 PR 列表。
3. 运行 `git show origin/main:{manifest_rel}` 读取 origin/main 上的最新清单 JSON 字符串（不存在或失败则返回 null）。
4. 运行 `uname -s` 判断当前是否运行在 Linux 云端 Devbox（Linux 且存在 `/workspace` 或环境变量表明 devbox 才算 True；macOS 一定是 False）。
5. 立刻调用 `finish` 返回符合 schema 的对象，不要做任何多余动作。"""


def _verify_merge_prompt(pr_number: int, prev_sha: str) -> str:
    return f"""你是蓝图流水线的独立只读合入复核探针，禁止修改任何文件或 checkout 分支。
1. 运行 `gh pr view {pr_number} --json state,mergeCommit`。
2. 运行 `git fetch origin main && git rev-parse origin/main`。
3. 核验：PR 的 `state` 是否严格等于 `"MERGED"`，且最新 `origin/main` SHA 是否不同于 `{prev_sha}`（或已包含 `mergeCommit.oid`）。
4. 立刻调用 `finish` 返回 verified/prState/mergeCommitSha/originMainSha/reason。"""


async def _run_dry(cfg: dict[str, Any], local_manifest: dict[str, Any]) -> str:
    phase("Preflight (Dry-Run)")
    preflight = await agent(
        _preflight_prompt(cfg["manifestPath"], dry_run=True),
        schema=planner.PREFLIGHT_SCHEMA,
        role="Preflight (Dry-Run)",
        model="flash",
        workspace="inherit",
    )
    active_manifest = local_manifest
    if preflight.get("manifestJson"):
        try:
            remote_m = json.loads(preflight["manifestJson"])
            if not planner.validate_manifest(remote_m):
                active_manifest = remote_m
        except json.JSONDecodeError:
            pass

    next_wave = planner.select_next_wave(
        active_manifest,
        max_parallel=cfg["maxParallel"],
        only_ids=cfg["onlyCardIds"],
    )
    brake = planner.evaluate_brakes(
        manifest=active_manifest,
        open_prs=preflight["openPrs"],
        completed_receipts=[],
        card_attempts={},
        next_cards=next_wave,
        max_cards_override=cfg["maxCards"],
    )
    log(f"origin/main SHA: {preflight['originMainSha']}")
    log(f"isCloudDevbox: {preflight['isCloudDevbox']}")
    log(f"openPrs: {len(preflight['openPrs'])}")
    log(f"nextWave: {[c['id'] for c in next_wave]}")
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


async def _run_live(cfg: dict[str, Any], initial_manifest: dict[str, Any]) -> str:
    brakes_cfg = {**planner.DEFAULT_BRAKES, **(initial_manifest.get("brakes") or {})}
    max_cards = cfg["maxCards"] if cfg["maxCards"] is not None else int(brakes_cfg["maxCardsPerRun"])
    tsv_path = _REPO_ROOT / ".local-dev" / "blueprint-runs" / f"{initial_manifest['blueprintId']}.tsv"

    completed_receipts: list[dict[str, Any]] = []
    card_attempts: dict[str, int] = {}
    last_bundle_bytes: int | None = None
    active_manifest = initial_manifest
    brake: dict[str, Any] = {"stop": False, "code": None, "reason": "ok", "details": {}}

    for step_idx in range(1, max_cards * int(brakes_cfg["maxAttemptsPerCard"]) + 3):
        phase(f"Preflight #{step_idx}")
        preflight = await agent(
            _preflight_prompt(cfg["manifestPath"], dry_run=False),
            schema=planner.PREFLIGHT_SCHEMA,
            role=f"Preflight #{step_idx}",
            model="flash",
            workspace="inherit",
        )
        if preflight.get("manifestJson"):
            remote_manifest = json.loads(preflight["manifestJson"])
            remote_errors = planner.validate_manifest(remote_manifest)
            if remote_errors:
                brake = {
                    "stop": True,
                    "code": "HUMAN_GATE_REQUIRED",
                    "reason": f"origin/main 上的清单校验失败：{'; '.join(remote_errors)}",
                    "details": {},
                }
                break
            active_manifest = remote_manifest

        next_wave = planner.select_next_wave(
            active_manifest,
            max_parallel=cfg["maxParallel"],
            only_ids=cfg["onlyCardIds"],
        )
        brake = planner.evaluate_brakes(
            manifest=active_manifest,
            open_prs=preflight["openPrs"],
            completed_receipts=completed_receipts,
            card_attempts=card_attempts,
            next_cards=next_wave,
            last_receipt=None,
            max_cards_override=max_cards,
        )
        if brake["stop"] or not next_wave:
            break

        for c in next_wave:
            card_attempts[c["id"]] = card_attempts.get(c["id"], 0) + 1

        phase(f"Execute {','.join(c['id'] for c in next_wave)}")

        def _build_exec(card: dict[str, Any]):
            prompt = planner.render_card_prompt(
                card,
                active_manifest,
                manifest_path=cfg["manifestPath"],
                base_sha=preflight["originMainSha"],
                is_cloud_devbox=preflight["isCloudDevbox"],
                last_bundle_bytes=last_bundle_bytes,
            )
            return agent(
                prompt,
                schema=planner.CARD_RECEIPT_SCHEMA,
                role=f"{card['id']} {card['title']}",
                model="inherit",
                workspace="share",
            )

        if len(next_wave) == 1:
            wave_receipts = [await _build_exec(next_wave[0])]
        else:
            wave_receipts = await parallel(next_wave, _build_exec)

        for receipt in wave_receipts:
            if receipt.get("status") == "merged":
                pr_num = receipt.get("prNumber")
                if not isinstance(pr_num, int) or pr_num < 1:
                    receipt = {
                        **receipt,
                        "status": "failed",
                        "blockedReason": "执行代理返回 merged 但缺少合法 prNumber",
                    }
                else:
                    phase(f"Verify {receipt['cardId']} PR #{pr_num}")
                    ver = await agent(
                        _verify_merge_prompt(pr_num, preflight["originMainSha"]),
                        schema=planner.VERIFY_MERGE_SCHEMA,
                        role=f"Verify PR #{pr_num}",
                        model="flash",
                        workspace="inherit",
                    )
                    if not ver.get("verified"):
                        receipt = {
                            **receipt,
                            "status": "failed",
                            "blockedReason": f"独立复核未通过：{ver.get('reason')}",
                        }

            if isinstance(receipt.get("cloudBundleBytes"), int) and receipt["cloudBundleBytes"] > 0:
                last_bundle_bytes = receipt["cloudBundleBytes"]

            planner.append_run_tsv(
                tsv_path,
                {
                    "blueprintId": active_manifest["blueprintId"],
                    "cardId": receipt.get("cardId"),
                    "attempt": card_attempts.get(str(receipt.get("cardId", "")), 1),
                    "status": receipt.get("status"),
                    "prNumber": receipt.get("prNumber"),
                    "prUrl": receipt.get("prUrl"),
                    "mergedSha": receipt.get("mergedSha"),
                    "netProdLines": receipt.get("netProdLines"),
                    "cloudBundleBytes": receipt.get("cloudBundleBytes"),
                    "blockedReason": receipt.get("blockedReason"),
                },
            )
            completed_receipts.append(receipt)
            brake = planner.evaluate_brakes(
                manifest=active_manifest,
                open_prs=[],
                completed_receipts=completed_receipts,
                card_attempts=card_attempts,
                last_receipt=receipt,
                max_cards_override=max_cards,
            )
            if brake["stop"]:
                break

        if brake["stop"]:
            break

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
        try:
            res = await with_budget(
                lambda: _run_dry(cfg, local_manifest),
                max_agents=2,
                max_seconds=180,
                max_tokens=500_000,
            )
            log("tokens_used:", tokens_used())
            return res
        except BudgetExceeded:
            raise

    brakes_cfg = {**planner.DEFAULT_BRAKES, **(local_manifest.get("brakes") or {})}
    max_cards = cfg["maxCards"] if cfg["maxCards"] is not None else int(brakes_cfg["maxCardsPerRun"])
    max_wall = cfg["maxWallSeconds"] if cfg["maxWallSeconds"] is not None else int(brakes_cfg["maxWallSeconds"])
    max_tok = cfg["maxTotalTokens"] if cfg["maxTotalTokens"] is not None else int(brakes_cfg["maxTotalTokens"])
    max_agents = max(6, max_cards * int(brakes_cfg["maxAttemptsPerCard"]) * 4)

    try:
        res = await with_budget(
            lambda: _run_live(cfg, local_manifest),
            max_agents=max_agents,
            max_seconds=max_wall,
            max_tokens=max_tok,
        )
        log("tokens_used:", tokens_used())
        return res
    except BudgetExceeded:
        log("tokens_used (stopped by budget):", tokens_used())
        raise


result = await main()
result
