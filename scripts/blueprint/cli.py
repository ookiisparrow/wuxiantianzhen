#!/usr/bin/env python3
"""Cloud Devbox CLI driver for wuxiantianzhen blueprint manifests.

Reuses scripts/blueprint/planner.py as the single source of truth for DAG
validation, conflict-isolated card selection, SQLite/TSV state persistence,
7 hard brake lines, owned-PR resume, and Ketchup summaries — without requiring
the desktop-only Antigravity `run_workflow` runtime or `workspace="share"`.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Callable

_SCRIPT_DIR = Path(__file__).resolve().parent
_DEFAULT_REPO_ROOT = _SCRIPT_DIR.parent.parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

import planner  # noqa: E402

WORKSPACE_PACKAGES = ("shared", "cloud", "admin", "mp-buyer", "mp-weaver", "workstation")
SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._-]+$")
FENCED_JSON_RE = re.compile(r"```(?:json)?\s*\n(.*?)\n```", re.S | re.I)
VALID_RECEIPT_STATUSES = frozenset({"merged", "needs_human_merge", "needs_human_decision", "failed"})
MIN_WAVE_WALL_SECONDS = 120


@dataclass(frozen=True)
class CmdResult:
    returncode: int
    stdout: str
    stderr: str

    @property
    def ok(self) -> bool:
        return self.returncode == 0


CommandRunner = Callable[[list[str], Path], CmdResult]


def default_command_runner(cmd: list[str], cwd: Path) -> CmdResult:
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(cwd),
            capture_output=True,
            text=True,
            check=False,
        )
        return CmdResult(proc.returncode, proc.stdout or "", proc.stderr or "")
    except OSError as exc:
        return CmdResult(127, "", str(exc))


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _parse_iso_utc(raw: str | None) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except ValueError:
        return None


def _validate_manifest_rel(manifest_rel: str) -> str:
    cleaned = str(manifest_rel or "").strip().replace("\\", "/")
    if not cleaned or cleaned.startswith("/") or ".." in PurePosixPath(cleaned).parts:
        raise ValueError(f"Invalid manifest path: {manifest_rel!r}")
    return cleaned


def _validate_safe_id(label: str, value: str) -> str:
    cleaned = str(value or "").strip()
    if not cleaned or not SAFE_ID_RE.match(cleaned) or cleaned in (".", ".."):
        raise ValueError(f"Unsafe {label}: {value!r}")
    return cleaned


def _detect_cloud_devbox() -> bool:
    if not sys.platform.startswith("linux"):
        return False
    return (
        Path("/workspace").is_dir()
        or Path("/opt/antigravity/bin").is_dir()
        or os.environ.get("HOME") == "/home/antigravity"
    )


def _runs_dir(repo_root: Path) -> Path:
    return repo_root / ".local-dev" / "blueprint-runs"


def _tsv_path(repo_root: Path, blueprint_id: str) -> Path:
    safe_bid = _validate_safe_id("blueprintId", blueprint_id)
    return _runs_dir(repo_root) / f"{safe_bid}.tsv"


def _session_path(repo_root: Path, blueprint_id: str) -> Path:
    safe_bid = _validate_safe_id("blueprintId", blueprint_id)
    return _runs_dir(repo_root) / f"{safe_bid}.session.json"


def _worktrees_root(repo_root: Path, blueprint_id: str) -> Path:
    safe_bid = _validate_safe_id("blueprintId", blueprint_id)
    return repo_root / ".local-dev" / "blueprint-worktrees" / safe_bid


def _card_worktree_path(repo_root: Path, blueprint_id: str, card_id: str) -> Path:
    safe_cid = _validate_safe_id("cardId", card_id)
    return _worktrees_root(repo_root, blueprint_id) / safe_cid


def _load_session(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (ValueError, OSError):
        return None


def _save_session(path: Path, session: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".session.json.tmp")
    tmp.write_text(json.dumps(session, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _validate_max_parallel(value: int | None) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"max_parallel must be an integer >= 1 (got {value!r})")
    return value


def _init_or_load_session(
    *,
    repo_root: Path,
    blueprint_id: str,
    manifest_rel: str,
    persisted_growth_streak: int,
    max_cards: int | None,
    max_wall_seconds: int | None,
    max_parallel: int | None = None,
    only_ids: set[str] | None,
    new_run: bool,
    dry_run: bool,
) -> dict[str, Any]:
    validated_parallel = _validate_max_parallel(max_parallel)
    sess_file = _session_path(repo_root, blueprint_id)
    existing = None if new_run else _load_session(sess_file)
    if existing is not None and existing.get("blueprintId") == blueprint_id:
        if max_cards is not None:
            existing["maxCards"] = max_cards
        if max_wall_seconds is not None:
            existing["maxWallSeconds"] = max_wall_seconds
        if validated_parallel is not None:
            existing["maxParallel"] = validated_parallel
        elif not isinstance(existing.get("maxParallel"), int) or isinstance(existing.get("maxParallel"), bool) or existing["maxParallel"] < 1:
            existing["maxParallel"] = 1
        if only_ids is not None:
            existing["onlyCardIds"] = sorted(only_ids)
        return existing

    session: dict[str, Any] = {
        "blueprintId": blueprint_id,
        "manifestPath": manifest_rel,
        "startedAt": _utc_now_iso(),
        "maxCards": max_cards,
        "maxWallSeconds": max_wall_seconds,
        "maxParallel": validated_parallel if validated_parallel is not None else 1,
        "onlyCardIds": sorted(only_ids) if only_ids is not None else None,
        "initialGrowthStreak": int(persisted_growth_streak),
        "completedReceipts": [],
        "lastBrake": None,
    }
    if not dry_run:
        _save_session(sess_file, session)
    return session


def _check_wall_budget(session: dict[str, Any], default_max_wall: int) -> dict[str, Any] | None:
    max_wall = (
        int(session["maxWallSeconds"])
        if isinstance(session.get("maxWallSeconds"), int) and not isinstance(session.get("maxWallSeconds"), bool)
        else int(default_max_wall)
    )
    started = _parse_iso_utc(session.get("startedAt"))
    if started is None:
        return None
    elapsed = max(0, int((datetime.now(timezone.utc) - started).total_seconds()))
    remaining = max_wall - elapsed
    effective_floor = min(MIN_WAVE_WALL_SECONDS, max_wall) if elapsed == 0 and max_wall > 0 else MIN_WAVE_WALL_SECONDS
    if max_wall <= 0 or elapsed >= max_wall or remaining < effective_floor:
        return {
            "stop": True,
            "code": "RUN_BUDGET_REACHED",
            "reason": (
                f"已达整轮墙钟预算上限或不足以安全开新波（已用 {elapsed}s / {max_wall}s，"
                f"剩余 {max(0, remaining)}s < 最小波次预留 {effective_floor}s），安全收尾不中断已完成记账。"
            ),
            "details": {
                "elapsedSeconds": elapsed,
                "remainingSeconds": max(0, remaining),
                "maxWallSeconds": max_wall,
                "minWaveWallSeconds": effective_floor,
            },
        }
    return None


def _run_with_node(repo_root: Path, runner: CommandRunner, args: list[str]) -> CmdResult:
    wrapper = repo_root / "scripts" / "with-node.sh"
    if wrapper.is_file():
        return runner([str(wrapper), *args], repo_root)
    return runner(args, repo_root)


def run_preflight(
    repo_root: Path,
    manifest_rel: str,
    *,
    dry_run: bool,
    runner: CommandRunner = default_command_runner,
    is_cloud_devbox: bool | None = None,
) -> dict[str, Any]:
    if not dry_run:
        fetch_res = runner(["git", "fetch", "origin", "main"], repo_root)
        if not fetch_res.ok:
            return {
                "originMainSha": "",
                "isCloudDevbox": _detect_cloud_devbox() if is_cloud_devbox is None else is_cloud_devbox,
                "openPrs": [],
                "manifestJson": None,
                "ghAuthOk": True,
                "ghAuthError": None,
                "preflightError": f"git fetch origin main 失败：{fetch_res.stderr.strip() or fetch_res.stdout.strip()}",
            }

    sha_res = runner(["git", "rev-parse", "origin/main"], repo_root)
    origin_main_sha = sha_res.stdout.strip() if sha_res.ok else ""

    auth_res = _run_with_node(repo_root, runner, ["gh", "auth", "status"])
    gh_auth_ok = auth_res.ok
    gh_auth_error = None if gh_auth_ok else (auth_res.stderr.strip() or auth_res.stdout.strip() or "gh auth status failed")

    open_prs: list[dict[str, Any]] = []
    preflight_error: str | None = None
    if gh_auth_ok:
        pr_res = _run_with_node(
            repo_root,
            runner,
            ["gh", "pr", "list", "--state", "open", "--json", "number,title,url,headRefName,baseRefName,isDraft,isCrossRepository,author,changedFiles,files"],
        )
        if not pr_res.ok:
            preflight_error = f"gh pr list 失败：{pr_res.stderr.strip() or pr_res.stdout.strip()}"
        else:
            try:
                parsed_prs = json.loads(pr_res.stdout or "[]")
                if not isinstance(parsed_prs, list):
                    raise ValueError("gh pr list output is not a JSON list")
                open_prs = parsed_prs
            except ValueError as exc:
                preflight_error = f"gh pr list JSON 解析失败：{exc}"

    show_res = runner(["git", "show", f"origin/main:{manifest_rel}"], repo_root)
    manifest_json = show_res.stdout if show_res.ok and show_res.stdout.strip() else None

    return {
        "originMainSha": origin_main_sha,
        "isCloudDevbox": _detect_cloud_devbox() if is_cloud_devbox is None else is_cloud_devbox,
        "openPrs": open_prs,
        "manifestJson": manifest_json,
        "ghAuthOk": gh_auth_ok,
        "ghAuthError": gh_auth_error,
        "preflightError": preflight_error,
    }


def inspect_owned_pr(
    repo_root: Path,
    pr_number: int,
    expected_branch: str,
    *,
    runner: CommandRunner = default_command_runner,
) -> dict[str, Any]:
    view_res = _run_with_node(
        repo_root,
        runner,
        [
            "gh",
            "pr",
            "view",
            str(pr_number),
            "--json",
            "number,headRefOid,headRefName,isCrossRepository,isDraft,mergeable,mergeStateStatus",
        ],
    )
    if not view_res.ok:
        return {
            "prNumber": pr_number,
            "headSha": None,
            "readyToMerge": False,
            "ciState": "unknown",
            "reviewState": "unknown",
            "reason": f"gh pr view #{pr_number} 失败：{view_res.stderr.strip() or view_res.stdout.strip()}",
        }
    try:
        pr_info = json.loads(view_res.stdout)
    except ValueError as exc:
        return {
            "prNumber": pr_number,
            "headSha": None,
            "readyToMerge": False,
            "ciState": "unknown",
            "reviewState": "unknown",
            "reason": f"gh pr view #{pr_number} JSON 解析失败：{exc}",
        }

    head_sha = pr_info.get("headRefOid")
    if pr_info.get("isCrossRepository") is True:
        return {
            "prNumber": pr_number,
            "headSha": head_sha,
            "readyToMerge": False,
            "ciState": "unknown",
            "reviewState": "unknown",
            "reason": f"PR #{pr_number} 来自跨仓库 Fork（isCrossRepository=true），拒绝按自有分支 PR 自动续接",
        }
    actual_branch = str(pr_info.get("headRefName") or "")
    if actual_branch != expected_branch:
        return {
            "prNumber": pr_number,
            "headSha": head_sha,
            "readyToMerge": False,
            "ciState": "unknown",
            "reviewState": "unknown",
            "reason": f"PR #{pr_number} 分支不匹配（实际 {actual_branch!r}，期望 {expected_branch!r}）",
        }

    dry_res = _run_with_node(
        repo_root,
        runner,
        ["node", "scripts/pr-merge.mjs", str(pr_number), "--dry-run", "--json"],
    )
    dry_payload: dict[str, Any] = {}
    if dry_res.stdout.strip():
        try:
            parsed = json.loads(dry_res.stdout)
            if isinstance(parsed, dict):
                dry_payload = parsed
        except ValueError:
            dry_payload = {}

    if dry_res.ok and dry_payload.get("ok") is True:
        return {
            "prNumber": pr_number,
            "headSha": dry_payload.get("headSha") or head_sha,
            "readyToMerge": True,
            "ciState": "success",
            "reviewState": "clean",
            "reason": str(dry_payload.get("summary") or "pr:merge --dry-run 通过"),
        }

    stage = str(dry_payload.get("stage") or "")
    summary = str(dry_payload.get("summary") or dry_res.stderr.strip() or dry_res.stdout.strip() or "pr:merge --dry-run 未通过")
    lower = summary.lower()
    if stage == "remote-ci":
        ci_state = "pending" if any(k in lower for k in ("in_progress", "queued", "运行中", "未完成", "pending")) else "failure"
        review_state = "unknown"
    elif stage == "deepseek-review":
        ci_state = "success"
        review_state = "pending" if any(k in lower for k in ("仍在运行", "未找到", "缺少远端", "pending", "in_progress", "queued")) else "blocked"
    else:
        ci_state = "unknown"
        review_state = "unknown"

    return {
        "prNumber": pr_number,
        "headSha": dry_payload.get("headSha") or head_sha,
        "readyToMerge": False,
        "ciState": ci_state,
        "reviewState": review_state,
        "reason": summary,
    }


def _link_worktree_deps(repo_root: Path, worktree_root: Path) -> None:
    src_nm = repo_root / "node_modules"
    if src_nm.is_dir():
        dst_nm = worktree_root / "node_modules"
        dst_nm.mkdir(parents=True, exist_ok=True)
        for entry in src_nm.iterdir():
            if entry.name == "@wxtz":
                continue
            link_path = dst_nm / entry.name
            if not link_path.exists() and not link_path.is_symlink():
                os.symlink(str(entry), str(link_path), target_is_directory=entry.is_dir())

        scope_dir = dst_nm / "@wxtz"
        scope_dir.mkdir(parents=True, exist_ok=True)
        for pkg in WORKSPACE_PACKAGES:
            pkg_dir = worktree_root / "packages" / pkg
            if not pkg_dir.is_dir():
                continue
            link_path = scope_dir / pkg
            rel_target = os.path.relpath(pkg_dir, scope_dir)
            if link_path.is_symlink() or link_path.exists():
                if link_path.is_dir() and not link_path.is_symlink():
                    shutil.rmtree(link_path)
                else:
                    link_path.unlink()
            os.symlink(rel_target, str(link_path), target_is_directory=True)

        for pkg in WORKSPACE_PACKAGES:
            src_pkg_nm = repo_root / "packages" / pkg / "node_modules"
            if not src_pkg_nm.is_dir():
                continue
            dst_pkg_nm = worktree_root / "packages" / pkg / "node_modules"
            dst_pkg_nm.mkdir(parents=True, exist_ok=True)
            for entry in src_pkg_nm.iterdir():
                if entry.name == "@wxtz":
                    continue
                link_path = dst_pkg_nm / entry.name
                if not link_path.exists() and not link_path.is_symlink():
                    os.symlink(str(entry), str(link_path), target_is_directory=entry.is_dir())
            src_pkg_scope = src_pkg_nm / "@wxtz"
            if src_pkg_scope.is_dir():
                dst_pkg_scope = dst_pkg_nm / "@wxtz"
                dst_pkg_scope.mkdir(parents=True, exist_ok=True)
                for dep in src_pkg_scope.iterdir():
                    dep_dir = worktree_root / "packages" / dep.name
                    if not dep_dir.is_dir():
                        continue
                    link_path = dst_pkg_scope / dep.name
                    rel_target = os.path.relpath(dep_dir, dst_pkg_scope)
                    if link_path.is_symlink() or link_path.exists():
                        if link_path.is_dir() and not link_path.is_symlink():
                            shutil.rmtree(link_path)
                        else:
                            link_path.unlink()
                    os.symlink(rel_target, str(link_path), target_is_directory=True)

    src_formal = repo_root / ".tools" / "formal"
    if src_formal.is_dir():
        dst_tools = worktree_root / ".tools"
        dst_tools.mkdir(parents=True, exist_ok=True)
        dst_formal = dst_tools / "formal"
        if dst_formal.is_symlink() or dst_formal.exists():
            if dst_formal.is_dir() and not dst_formal.is_symlink():
                shutil.rmtree(dst_formal)
            else:
                dst_formal.unlink()
        os.symlink(str(src_formal), str(dst_formal), target_is_directory=True)


def _find_branch_worktrees(repo_root: Path, branch: str, runner: CommandRunner) -> list[Path]:
    res = runner(["git", "worktree", "list", "--porcelain"], repo_root)
    if not res.ok:
        return []
    matches: list[Path] = []
    cur_path: Path | None = None
    target_ref = f"refs/heads/{branch}"
    for line in res.stdout.splitlines():
        if line.startswith("worktree "):
            cur_path = Path(line[len("worktree ") :].strip()).resolve()
        elif line.startswith("branch ") and cur_path is not None:
            if line[len("branch ") :].strip() == target_ref:
                matches.append(cur_path)
        elif not line.strip():
            cur_path = None
    return matches


def cleanup_worktree(
    repo_root: Path,
    blueprint_id: str,
    *,
    card_id: str | None = None,
    runner: CommandRunner = default_command_runner,
) -> list[str]:
    removed: list[str] = []
    root = _worktrees_root(repo_root, blueprint_id)
    targets = [_card_worktree_path(repo_root, blueprint_id, card_id)] if card_id else (
        sorted(p for p in root.iterdir() if p.is_dir()) if root.is_dir() else []
    )
    for target in targets:
        if not target.exists() and not target.is_symlink():
            continue
        res = runner(["git", "worktree", "remove", "--force", str(target)], repo_root)
        if not res.ok and target.exists():
            shutil.rmtree(target, ignore_errors=True)
        removed.append(str(target))
    runner(["git", "worktree", "prune"], repo_root)
    return removed


def prepare_worktree(
    repo_root: Path,
    blueprint_id: str,
    card: dict[str, Any],
    *,
    resume_branch: bool = False,
    runner: CommandRunner = default_command_runner,
) -> Path:
    branch = str(card["branch"]).strip()
    wt_path = _card_worktree_path(repo_root, blueprint_id, card["id"])
    cleanup_worktree(repo_root, blueprint_id, card_id=card["id"], runner=runner)

    wt_parent = _worktrees_root(repo_root, blueprint_id).resolve()
    for holder in _find_branch_worktrees(repo_root, branch, runner):
        if holder == wt_path.resolve() or wt_parent in holder.parents:
            runner(["git", "worktree", "remove", "--force", str(holder)], repo_root)
            runner(["git", "worktree", "prune"], repo_root)
        else:
            raise RuntimeError(
                f"Branch {branch!r} is currently checked out in {holder}; switch that worktree back to main before running."
            )

    if resume_branch:
        fetch_res = runner(["git", "fetch", "origin", branch], repo_root)
        if not fetch_res.ok:
            raise RuntimeError(f"git fetch origin {branch} failed: {fetch_res.stderr.strip() or fetch_res.stdout.strip()}")
        start_point = f"origin/{branch}"
    else:
        local_ref = f"refs/heads/{branch}"
        ref_res = runner(["git", "show-ref", "--verify", "--quiet", local_ref], repo_root)
        if ref_res.returncode == 0:
            ahead_res = runner(["git", "rev-list", "--count", f"origin/main..{local_ref}"], repo_root)
            if not ahead_res.ok:
                detail = ahead_res.stderr.strip() or ahead_res.stdout.strip() or f"exit={ahead_res.returncode}"
                raise RuntimeError(f"Failed to check local branch {branch!r} ahead of origin/main: {detail}")
            try:
                ahead_count = int(ahead_res.stdout.strip())
            except ValueError as exc:
                raise RuntimeError(
                    f"Unexpected git rev-list output for local branch {branch!r}: {ahead_res.stdout.strip()!r}"
                ) from exc
            if ahead_count > 0:
                raise RuntimeError(
                    f"Local branch {branch!r} already exists with {ahead_count} unpushed commit(s) ahead of origin/main; "
                    "refusing to reset with -B."
                )
        elif ref_res.returncode != 1:
            detail = ref_res.stderr.strip() or ref_res.stdout.strip() or f"exit={ref_res.returncode}"
            raise RuntimeError(f"Failed to inspect local ref {local_ref!r}: {detail}")
        start_point = "origin/main"

    wt_path.parent.mkdir(parents=True, exist_ok=True)
    add_res = runner(["git", "worktree", "add", "-B", branch, str(wt_path), start_point], repo_root)
    if not add_res.ok:
        raise RuntimeError(f"git worktree add failed: {add_res.stderr.strip() or add_res.stdout.strip()}")

    _link_worktree_deps(repo_root, wt_path)
    return wt_path


def extract_receipt_json(raw_text: str) -> dict[str, Any]:
    text = str(raw_text or "").strip()
    if not text:
        raise ValueError("Receipt input is empty")

    candidates: list[Any] = []
    try:
        candidates.append(json.loads(text))
    except ValueError:
        pass

    for match in FENCED_JSON_RE.finditer(text):
        snippet = match.group(1).strip()
        try:
            candidates.append(json.loads(snippet))
        except ValueError:
            continue

    valid_objs = [
        obj
        for obj in candidates
        if isinstance(obj, dict) and isinstance(obj.get("cardId"), str) and isinstance(obj.get("status"), str)
    ]
    if not valid_objs:
        raise ValueError("Could not parse a valid CARD_RECEIPT JSON object (requires cardId and status)")

    receipt = dict(valid_objs[-1])
    if receipt["status"] not in VALID_RECEIPT_STATUSES:
        raise ValueError(
            f"Invalid receipt status {receipt['status']!r}; expected one of {sorted(VALID_RECEIPT_STATUSES)}"
        )
    if not isinstance(receipt.get("summary"), str):
        receipt["summary"] = str(receipt.get("summary") or "")
    return receipt


def verify_merged_receipt(
    repo_root: Path,
    receipt: dict[str, Any],
    *,
    prev_origin_main_sha: str | None = None,
    runner: CommandRunner = default_command_runner,
) -> dict[str, Any]:
    updated = dict(receipt)
    if updated.get("status") != "merged":
        return updated

    pr_num = updated.get("prNumber")
    if not isinstance(pr_num, int) or isinstance(pr_num, bool) or pr_num < 1:
        updated["status"] = "failed"
        updated["blockedReason"] = "执行代理返回 merged 但缺少合法 prNumber"
        return updated

    pr_res = _run_with_node(
        repo_root,
        runner,
        ["gh", "pr", "view", str(pr_num), "--json", "state,mergeCommit,files,url,headRefOid"],
    )
    if not pr_res.ok:
        updated["status"] = "failed"
        updated["blockedReason"] = f"独立复核失败（gh pr view #{pr_num}）：{pr_res.stderr.strip() or pr_res.stdout.strip()}"
        return updated

    try:
        pr_data = json.loads(pr_res.stdout)
    except ValueError as exc:
        updated["status"] = "failed"
        updated["blockedReason"] = f"独立复核失败（gh pr view JSON 解析异常）：{exc}"
        return updated

    files = pr_data.get("files")
    if isinstance(files, list):
        updated["changedFiles"] = [
            str(f["path"]) for f in files if isinstance(f, dict) and isinstance(f.get("path"), str)
        ]

    merge_commit = pr_data.get("mergeCommit") if isinstance(pr_data.get("mergeCommit"), dict) else {}
    merge_oid = merge_commit.get("oid") if isinstance(merge_commit.get("oid"), str) and merge_commit["oid"].strip() else None
    if merge_oid:
        updated["mergedSha"] = merge_oid
    if isinstance(pr_data.get("url"), str) and pr_data["url"].strip():
        updated["prUrl"] = pr_data["url"]
    if isinstance(pr_data.get("headRefOid"), str) and pr_data["headRefOid"].strip():
        updated["headSha"] = pr_data["headRefOid"]

    pr_state = str(pr_data.get("state") or "")
    if pr_state != "MERGED":
        updated["status"] = "failed"
        updated["blockedReason"] = f"独立复核未通过：PR #{pr_num} 实际状态为 {pr_state!r}，并非 MERGED"
        return updated

    fetch_res = runner(["git", "fetch", "origin", "main"], repo_root)
    rev_res = runner(["git", "rev-parse", "origin/main"], repo_root)
    if not fetch_res.ok or not rev_res.ok:
        updated["status"] = "failed"
        updated["blockedReason"] = (
            f"独立复核未通过：无法拉取最新 origin/main（{fetch_res.stderr.strip() or rev_res.stderr.strip()}）"
        )
        return updated

    new_origin_main = rev_res.stdout.strip()
    if merge_oid:
        anc_res = runner(["git", "merge-base", "--is-ancestor", merge_oid, "origin/main"], repo_root)
        if anc_res.ok:
            advanced = True
        elif anc_res.returncode == 1:
            advanced = False
        else:
            updated["status"] = "failed"
            detail = anc_res.stderr.strip() or anc_res.stdout.strip() or f"exit={anc_res.returncode}"
            updated["blockedReason"] = (
                f"独立复核未通过：git merge-base --is-ancestor 异常退出（rc={anc_res.returncode}）：{detail}"
            )
            return updated
    elif prev_origin_main_sha:
        advanced = bool(new_origin_main and new_origin_main != prev_origin_main_sha)
    else:
        advanced = False

    if not advanced:
        updated["status"] = "failed"
        updated["blockedReason"] = (
            f"独立复核未通过：PR #{pr_num} 合并提交（{merge_oid or 'unknown'}）未落入最新 origin/main（{new_origin_main[:7]}）"
        )
    return updated


def plan_next_step(
    *,
    repo_root: Path,
    manifest_rel: str,
    dry_run: bool = False,
    max_cards: int | None = None,
    max_wall_seconds: int | None = None,
    max_parallel: int | None = None,
    only_ids: set[str] | None = None,
    new_run: bool = False,
    prepare_wt: bool = False,
    runner: CommandRunner = default_command_runner,
    is_cloud_devbox: bool | None = None,
) -> dict[str, Any]:
    manifest_rel = _validate_manifest_rel(manifest_rel)
    _validate_max_parallel(max_parallel)
    local_manifest = planner.load_manifest(repo_root / manifest_rel)
    errors = planner.validate_manifest(local_manifest, repo_root)
    if errors:
        raise ValueError(f"Manifest validation failed ({manifest_rel}): {'; '.join(errors)}")

    preflight = run_preflight(
        repo_root,
        manifest_rel,
        dry_run=dry_run,
        runner=runner,
        is_cloud_devbox=is_cloud_devbox,
    )
    active_manifest = local_manifest
    remote_m, remote_err = planner.parse_remote_manifest_json(preflight.get("manifestJson"))
    if remote_err is not None and not dry_run:
        brake = {"stop": True, "code": "HUMAN_GATE_REQUIRED", "reason": remote_err, "details": {}}
        return {
            "action": "stop",
            "brake": brake,
            "originMainSha": preflight["originMainSha"],
            "isCloudDevbox": preflight["isCloudDevbox"],
            "summary": planner.format_ketchup_summary(active_manifest, [], brake, dry_run=False, next_wave=[]),
        }
    if remote_m is not None:
        active_manifest = remote_m

    blueprint_id = active_manifest["blueprintId"]
    brakes_cfg = {**planner.DEFAULT_BRAKES, **(active_manifest.get("brakes") or {})}
    tsv_path = _tsv_path(repo_root, blueprint_id)
    db_path = planner.default_state_db_path(tsv_path)
    persisted = planner.load_blueprint_state(db_path, blueprint_id, create_if_missing=not dry_run)
    session = _init_or_load_session(
        repo_root=repo_root,
        blueprint_id=blueprint_id,
        manifest_rel=manifest_rel,
        persisted_growth_streak=persisted["consecutiveNetLineGrowth"],
        max_cards=max_cards,
        max_wall_seconds=max_wall_seconds,
        max_parallel=max_parallel,
        only_ids=only_ids,
        new_run=new_run,
        dry_run=dry_run,
    )

    effective_max_cards = (
        int(session["maxCards"])
        if isinstance(session.get("maxCards"), int) and not isinstance(session.get("maxCards"), bool)
        else int(brakes_cfg["maxCardsPerRun"])
    )
    effective_max_parallel = (
        int(session["maxParallel"])
        if isinstance(session.get("maxParallel"), int)
        and not isinstance(session.get("maxParallel"), bool)
        and session["maxParallel"] >= 1
        else 1
    )
    effective_only_ids = set(session["onlyCardIds"]) if isinstance(session.get("onlyCardIds"), list) else only_ids
    completed_receipts: list[dict[str, Any]] = list(session.get("completedReceipts") or [])
    merged_required_count = sum(1 for r in completed_receipts if r.get("status") == "merged")
    remaining_slots = max(1, effective_max_cards - merged_required_count)
    wave_width = min(effective_max_parallel, remaining_slots)
    initial_growth_streak = int(session.get("initialGrowthStreak", persisted["consecutiveNetLineGrowth"]))
    card_attempts: dict[str, int] = dict(persisted["cardAttempts"])
    active_max_attempts = int(brakes_cfg["maxAttemptsPerCard"])

    def _stop_payload(brake_obj: dict[str, Any], *, next_wave: list[dict[str, Any]] | None = None) -> dict[str, Any]:
        if not dry_run:
            session["lastBrake"] = brake_obj
            _save_session(_session_path(repo_root, blueprint_id), session)
            if db_path.is_file():
                planner.export_run_tsv(db_path, blueprint_id, tsv_path)
        return {
            "action": "dry_run" if dry_run else "stop",
            "brake": brake_obj,
            "originMainSha": preflight["originMainSha"],
            "isCloudDevbox": preflight["isCloudDevbox"],
            "nextWave": [c["id"] for c in (next_wave or [])],
            "summary": planner.format_ketchup_summary(
                active_manifest,
                completed_receipts if not dry_run else [],
                brake_obj,
                dry_run=dry_run,
                next_wave=next_wave or [],
            ),
        }

    def _eval_brakes(
        *,
        open_prs: list[dict[str, Any]],
        completed: list[dict[str, Any]] | None = None,
        next_cards: list[dict[str, Any]] | None = None,
        growth_streak: int | None = None,
        allow_merge_resume_ids: set[str] | None = None,
        gh_auth_ok: bool = True,
        gh_auth_error: str | None = None,
    ) -> dict[str, Any]:
        return planner.evaluate_brakes(
            manifest=active_manifest,
            open_prs=open_prs,
            completed_receipts=completed_receipts if completed is None else completed,
            card_attempts=card_attempts,
            next_cards=next_cards,
            max_cards_override=effective_max_cards,
            manifest_path=manifest_rel,
            persisted_growth_streak=initial_growth_streak if growth_streak is None else growth_streak,
            allow_merge_resume_ids=allow_merge_resume_ids,
            repo_root=repo_root,
            gh_auth_ok=gh_auth_ok,
            gh_auth_error=gh_auth_error,
        )

    if preflight.get("preflightError"):
        return _stop_payload(
            {
                "stop": True,
                "code": "HUMAN_GATE_REQUIRED",
                "reason": str(preflight["preflightError"]),
                "details": {},
            }
        )

    if preflight.get("ghAuthOk") is False:
        return _stop_payload(
            _eval_brakes(
                open_prs=preflight.get("openPrs") or [],
                gh_auth_ok=False,
                gh_auth_error=preflight.get("ghAuthError"),
            )
        )

    if not dry_run:
        wall_brake = _check_wall_budget(session, int(brakes_cfg["maxWallSeconds"]))
        if wall_brake is not None:
            return _stop_payload(wall_brake)

    next_wave_all = planner.select_next_wave(
        active_manifest,
        max_parallel=wave_width,
        only_ids=effective_only_ids,
        open_prs=preflight["openPrs"],
        repo_root=repo_root,
    )
    same_repo_prs = [p for p in preflight["openPrs"] if not (isinstance(p, dict) and p.get("isCrossRepository") is True)]
    cross_repo_prs = [p for p in preflight["openPrs"] if isinstance(p, dict) and p.get("isCrossRepository") is True]
    owned_prs, _, same_repo_foreign = planner.classify_open_prs_for_brakes(
        same_repo_prs, next_wave_all, repo_root=repo_root
    )
    foreign_prs = [*same_repo_foreign, *cross_repo_prs]

    def _clear_last_brake() -> None:
        if not dry_run:
            session["lastBrake"] = {"stop": False, "code": None, "reason": "ok", "details": {}}
            _save_session(_session_path(repo_root, blueprint_id), session)

    if dry_run:
        brake = _eval_brakes(
            open_prs=preflight["openPrs"],
            completed=[],
            next_cards=next_wave_all,
            growth_streak=persisted["consecutiveNetLineGrowth"],
            gh_auth_ok=bool(preflight.get("ghAuthOk", True)),
            gh_auth_error=preflight.get("ghAuthError"),
        )
        if not brake.get("stop") and cross_repo_prs:
            pr_nums = [str(p.get("number", "?")) for p in cross_repo_prs]
            brake = {
                "stop": True,
                "code": "OPEN_PR_EXISTS",
                "reason": f"检测到跨仓库 Fork Open PR（#{', #'.join(pr_nums)}），已拦截防止误接。",
                "details": {"openPrs": cross_repo_prs},
            }
        payload = _stop_payload(brake, next_wave=next_wave_all)
        payload["ownedPrs"] = [
            {"cardId": c["id"], "prNumber": p.get("number"), "url": p.get("url")} for c, p in owned_prs
        ]
        payload["foreignPrs"] = foreign_prs
        payload["persistedState"] = {
            "cardAttempts": persisted["cardAttempts"],
            "consecutiveNetLineGrowth": persisted["consecutiveNetLineGrowth"],
        }
        return payload

    if foreign_prs:
        brake = _eval_brakes(open_prs=preflight["openPrs"], next_cards=next_wave_all)
        if not brake.get("stop"):
            pr_nums = [str(p.get("number", "?")) for p in foreign_prs]
            brake = {
                "stop": True,
                "code": "OPEN_PR_EXISTS",
                "reason": f"检测到远端存在非当前待跑卡的未合 Open PR（#{', #'.join(pr_nums)}），已停机防止分支碰撞。",
                "details": {"openPrs": foreign_prs},
            }
        return _stop_payload(brake)

    if owned_prs:
        if effective_max_parallel == 1:
            card, owned_pr = owned_prs[0]
            pr_num = int(owned_pr["number"])
            pr_status = inspect_owned_pr(repo_root, pr_num, card["branch"], runner=runner)
            action_kind = planner.decide_owned_pr_action(
                pr_status,
                attempts=card_attempts.get(card["id"], 0),
                max_attempts=active_max_attempts,
            )
            if action_kind == "stop_exhausted":
                return _stop_payload(
                    {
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
                )

            resume_brake = _eval_brakes(
                open_prs=preflight["openPrs"],
                next_cards=[card],
                allow_merge_resume_ids={card["id"]} if action_kind == "merge" else None,
            )
            if resume_brake["stop"]:
                return _stop_payload(resume_brake)

            if action_kind == "merge":
                _clear_last_brake()
                prompt = planner.render_merge_owned_pr_prompt(
                    card,
                    active_manifest,
                    owned_pr,
                    is_cloud_devbox=preflight["isCloudDevbox"],
                    runtime_mode="cloud_cli",
                )
                return {
                    "action": "merge_owned_pr",
                    "card": card,
                    "pr": owned_pr,
                    "prStatus": pr_status,
                    "originMainSha": preflight["originMainSha"],
                    "isCloudDevbox": preflight["isCloudDevbox"],
                    "prompt": prompt,
                    "brake": {"stop": False, "code": None, "reason": "ok", "details": {}},
                }

            wt_path_str: str | None = None
            if prepare_wt:
                wt_path_str = str(
                    prepare_worktree(repo_root, blueprint_id, card, resume_branch=True, runner=runner)
                )
            next_attempt = card_attempts.get(card["id"], 0) + 1
            card_attempts[card["id"]] = next_attempt
            planner.record_card_attempt(
                db_path,
                blueprint_id,
                card["id"],
                next_attempt,
                status="resuming_pr",
                pr_number=pr_num,
                pr_url=owned_pr.get("url"),
                blocked_reason=str(pr_status.get("reason") or ""),
            )
            _clear_last_brake()
            prompt = planner.render_card_prompt(
                card,
                active_manifest,
                manifest_path=manifest_rel,
                base_sha=preflight["originMainSha"],
                is_cloud_devbox=preflight["isCloudDevbox"],
                resume_pr=owned_pr,
                resume_reason=str(pr_status.get("reason") or ""),
                runtime_mode="cloud_cli",
                worktree_path=wt_path_str,
            )
            return {
                "action": "execute_card",
                "mode": "resume_repair",
                "card": card,
                "attempt": next_attempt,
                "pr": owned_pr,
                "prStatus": pr_status,
                "worktreePath": wt_path_str,
                "originMainSha": preflight["originMainSha"],
                "isCloudDevbox": preflight["isCloudDevbox"],
                "budget": planner.resolve_card_budget(card),
                "prompt": prompt,
                "brake": {"stop": False, "code": None, "reason": "ok", "details": {}},
            }

        inspected_owned: list[tuple[dict[str, Any], dict[str, Any], dict[str, Any], str]] = []
        for card, owned_pr in owned_prs:
            pr_num = int(owned_pr["number"])
            pr_status = inspect_owned_pr(repo_root, pr_num, card["branch"], runner=runner)
            action_kind = planner.decide_owned_pr_action(
                pr_status,
                attempts=card_attempts.get(card["id"], 0),
                max_attempts=active_max_attempts,
            )
            if action_kind == "stop_exhausted":
                return _stop_payload(
                    {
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
                )
            inspected_owned.append((card, owned_pr, pr_status, action_kind))

        resume_brake = _eval_brakes(
            open_prs=preflight["openPrs"],
            next_cards=[c for c, _, _, _ in inspected_owned],
            allow_merge_resume_ids={c["id"] for c, _, _, kind in inspected_owned if kind == "merge"},
        )
        if resume_brake["stop"]:
            return _stop_payload(resume_brake)

        wt_paths_by_id: dict[str, str | None] = {}
        for card, _, _, action_kind in inspected_owned:
            if action_kind != "merge" and prepare_wt:
                wt_paths_by_id[card["id"]] = str(
                    prepare_worktree(repo_root, blueprint_id, card, resume_branch=True, runner=runner)
                )
            else:
                wt_paths_by_id[card["id"]] = None

        wave_items: list[dict[str, Any]] = []
        for card, owned_pr, pr_status, action_kind in inspected_owned:
            if action_kind == "merge":
                prompt = planner.render_merge_owned_pr_prompt(
                    card,
                    active_manifest,
                    owned_pr,
                    is_cloud_devbox=preflight["isCloudDevbox"],
                    runtime_mode="cloud_cli",
                )
                wave_items.append(
                    {
                        "action": "merge_owned_pr",
                        "card": card,
                        "pr": owned_pr,
                        "prStatus": pr_status,
                        "prompt": prompt,
                    }
                )
            else:
                pr_num = int(owned_pr["number"])
                next_attempt = card_attempts.get(card["id"], 0) + 1
                card_attempts[card["id"]] = next_attempt
                planner.record_card_attempt(
                    db_path,
                    blueprint_id,
                    card["id"],
                    next_attempt,
                    status="resuming_pr",
                    pr_number=pr_num,
                    pr_url=owned_pr.get("url"),
                    blocked_reason=str(pr_status.get("reason") or ""),
                )
                wt_path_str = wt_paths_by_id[card["id"]]
                prompt = planner.render_card_prompt(
                    card,
                    active_manifest,
                    manifest_path=manifest_rel,
                    base_sha=preflight["originMainSha"],
                    is_cloud_devbox=preflight["isCloudDevbox"],
                    resume_pr=owned_pr,
                    resume_reason=str(pr_status.get("reason") or ""),
                    runtime_mode="cloud_cli",
                    worktree_path=wt_path_str,
                )
                wave_items.append(
                    {
                        "action": "execute_card",
                        "mode": "resume_repair",
                        "card": card,
                        "attempt": next_attempt,
                        "pr": owned_pr,
                        "prStatus": pr_status,
                        "worktreePath": wt_path_str,
                        "budget": planner.resolve_card_budget(card),
                        "prompt": prompt,
                    }
                )
        _clear_last_brake()
        return {
            "action": "execute_wave",
            "waveItems": wave_items,
            "originMainSha": preflight["originMainSha"],
            "isCloudDevbox": preflight["isCloudDevbox"],
            "brake": {"stop": False, "code": None, "reason": "ok", "details": {}},
        }

    exhausted_ids = planner.find_exhausted_cards(
        active_manifest,
        card_attempts,
        only_ids=effective_only_ids,
    )
    if exhausted_ids:
        return _stop_payload(
            {
                "stop": True,
                "code": "CARD_RETRY_EXHAUSTED",
                "reason": (
                    f"Preflight 拦截：卡片 {', '.join(exhausted_ids)} 已达重试上限"
                    f"（{active_max_attempts} 次），已停机。"
                ),
                "details": {"cardIds": exhausted_ids, "maxAttemptsPerCard": active_max_attempts},
            }
        )

    next_wave = planner.select_next_wave(
        active_manifest,
        max_parallel=wave_width,
        only_ids=effective_only_ids,
        exclude_ids=set(exhausted_ids),
        open_prs=preflight["openPrs"],
        repo_root=repo_root,
    )
    brake = _eval_brakes(open_prs=preflight["openPrs"], next_cards=next_wave)
    if brake["stop"]:
        return _stop_payload(brake, next_wave=next_wave)
    if not next_wave:
        _clear_last_brake()
        if db_path.is_file():
            planner.export_run_tsv(db_path, blueprint_id, tsv_path)
        return {
            "action": "done",
            "brake": brake,
            "originMainSha": preflight["originMainSha"],
            "isCloudDevbox": preflight["isCloudDevbox"],
            "summary": planner.format_ketchup_summary(
                active_manifest, completed_receipts, brake, dry_run=False, next_wave=[]
            ),
        }

    if effective_max_parallel == 1:
        card = next_wave[0]
        wt_path_str = None
        if prepare_wt:
            wt_path_str = str(
                prepare_worktree(repo_root, blueprint_id, card, resume_branch=False, runner=runner)
            )
        next_attempt = card_attempts.get(card["id"], 0) + 1
        card_attempts[card["id"]] = next_attempt
        planner.record_card_attempt(
            db_path,
            blueprint_id,
            card["id"],
            next_attempt,
            status="running",
        )
        _clear_last_brake()
        prompt = planner.render_card_prompt(
            card,
            active_manifest,
            manifest_path=manifest_rel,
            base_sha=preflight["originMainSha"],
            is_cloud_devbox=preflight["isCloudDevbox"],
            runtime_mode="cloud_cli",
            worktree_path=wt_path_str,
        )
        return {
            "action": "execute_card",
            "mode": "fresh",
            "card": card,
            "attempt": next_attempt,
            "worktreePath": wt_path_str,
            "originMainSha": preflight["originMainSha"],
            "isCloudDevbox": preflight["isCloudDevbox"],
            "budget": planner.resolve_card_budget(card),
            "prompt": prompt,
            "brake": {"stop": False, "code": None, "reason": "ok", "details": {}},
        }

    wt_paths_by_id = {}
    for card in next_wave:
        wt_paths_by_id[card["id"]] = (
            str(prepare_worktree(repo_root, blueprint_id, card, resume_branch=False, runner=runner))
            if prepare_wt
            else None
        )

    wave_items = []
    for card in next_wave:
        next_attempt = card_attempts.get(card["id"], 0) + 1
        card_attempts[card["id"]] = next_attempt
        planner.record_card_attempt(
            db_path,
            blueprint_id,
            card["id"],
            next_attempt,
            status="running",
        )
        wt_path_str = wt_paths_by_id[card["id"]]
        prompt = planner.render_card_prompt(
            card,
            active_manifest,
            manifest_path=manifest_rel,
            base_sha=preflight["originMainSha"],
            is_cloud_devbox=preflight["isCloudDevbox"],
            runtime_mode="cloud_cli",
            worktree_path=wt_path_str,
        )
        wave_items.append(
            {
                "action": "execute_card",
                "mode": "fresh",
                "card": card,
                "attempt": next_attempt,
                "worktreePath": wt_path_str,
                "budget": planner.resolve_card_budget(card),
                "prompt": prompt,
            }
        )
    _clear_last_brake()
    return {
        "action": "execute_wave",
        "waveItems": wave_items,
        "originMainSha": preflight["originMainSha"],
        "isCloudDevbox": preflight["isCloudDevbox"],
        "brake": {"stop": False, "code": None, "reason": "ok", "details": {}},
    }


def record_card_result(
    *,
    repo_root: Path,
    manifest_rel: str,
    receipt_raw: str,
    prev_origin_main_sha: str | None = None,
    action_kind: str = "execute",
    cleanup_wt: bool = False,
    runner: CommandRunner = default_command_runner,
) -> dict[str, Any]:
    manifest_rel = _validate_manifest_rel(manifest_rel)
    receipt = extract_receipt_json(receipt_raw)
    verified = verify_merged_receipt(
        repo_root,
        receipt,
        prev_origin_main_sha=prev_origin_main_sha,
        runner=runner,
    )

    local_manifest = planner.load_manifest(repo_root / manifest_rel)
    show_res = runner(["git", "show", f"origin/main:{manifest_rel}"], repo_root)
    remote_m, _ = planner.parse_remote_manifest_json(show_res.stdout if show_res.ok else None)
    active_manifest = remote_m if remote_m is not None else local_manifest

    blueprint_id = active_manifest["blueprintId"]
    brakes_cfg = {**planner.DEFAULT_BRAKES, **(active_manifest.get("brakes") or {})}
    tsv_path = _tsv_path(repo_root, blueprint_id)
    db_path = planner.default_state_db_path(tsv_path)
    persisted = planner.load_blueprint_state(db_path, blueprint_id, create_if_missing=True)
    session = _init_or_load_session(
        repo_root=repo_root,
        blueprint_id=blueprint_id,
        manifest_rel=manifest_rel,
        persisted_growth_streak=persisted["consecutiveNetLineGrowth"],
        max_cards=None,
        max_wall_seconds=None,
        only_ids=None,
        new_run=False,
        dry_run=False,
    )

    completed_receipts: list[dict[str, Any]] = list(session.get("completedReceipts") or [])
    initial_growth_streak = int(session.get("initialGrowthStreak", persisted["consecutiveNetLineGrowth"]))
    card_attempts: dict[str, int] = dict(persisted["cardAttempts"])
    cid = str(verified.get("cardId") or "")
    if cid and card_attempts.get(cid, 0) < 1:
        card_attempts[cid] = 1
    effective_max_cards = (
        int(session["maxCards"])
        if isinstance(session.get("maxCards"), int) and not isinstance(session.get("maxCards"), bool)
        else int(brakes_cfg["maxCardsPerRun"])
    )

    brake = planner.record_wave_receipts(
        manifest=active_manifest,
        wave_receipts=[verified],
        completed_receipts=completed_receipts,
        card_attempts=card_attempts,
        tsv_path=tsv_path,
        db_path=db_path,
        persisted_growth_streak=initial_growth_streak,
        max_cards_override=effective_max_cards,
        manifest_path=manifest_rel,
        repo_root=repo_root,
    )
    if action_kind == "merge" and verified.get("status") != "merged" and not brake.get("stop"):
        pr_num = verified.get("prNumber")
        brake = {
            "stop": True,
            "code": "HUMAN_GATE_REQUIRED",
            "reason": (
                f"自有 PR #{pr_num} 幂等收尾未完成，已停机防无限重试："
                f"{verified.get('blockedReason') or verified.get('summary') or 'merge failed'}"
            ),
            "details": {
                "cardId": verified.get("cardId"),
                "prNumber": pr_num,
                "prUrl": verified.get("prUrl"),
            },
        }

    planner.export_run_tsv(db_path, blueprint_id, tsv_path)
    session["completedReceipts"] = completed_receipts
    session["lastBrake"] = brake
    _save_session(_session_path(repo_root, blueprint_id), session)

    removed_worktrees: list[str] = []
    if (
        cleanup_wt
        and verified.get("status") == "merged"
        and not brake.get("stop")
        and isinstance(verified.get("cardId"), str)
        and SAFE_ID_RE.match(verified["cardId"])
    ):
        removed_worktrees = cleanup_worktree(repo_root, blueprint_id, card_id=verified["cardId"], runner=runner)

    done_count, total_required = planner.compute_progress(active_manifest)
    summary = planner.format_ketchup_summary(
        active_manifest, completed_receipts, brake, dry_run=False, next_wave=[]
    )
    return {
        "verifiedReceipt": verified,
        "brake": brake,
        "progress": {"done": done_count, "totalRequired": total_required},
        "removedWorktrees": removed_worktrees,
        "tsvPath": str(tsv_path),
        "summary": summary,
    }


def render_session_summary(
    *,
    repo_root: Path,
    manifest_rel: str,
    runner: CommandRunner = default_command_runner,
) -> dict[str, Any]:
    manifest_rel = _validate_manifest_rel(manifest_rel)
    local_manifest = planner.load_manifest(repo_root / manifest_rel)
    show_res = runner(["git", "show", f"origin/main:{manifest_rel}"], repo_root)
    remote_m, _ = planner.parse_remote_manifest_json(show_res.stdout if show_res.ok else None)
    active_manifest = remote_m if remote_m is not None else local_manifest

    blueprint_id = active_manifest["blueprintId"]
    session = _load_session(_session_path(repo_root, blueprint_id)) or {}
    completed_receipts = list(session.get("completedReceipts") or [])
    brake = session.get("lastBrake") or {"stop": False, "code": None, "reason": "ok", "details": {}}
    done_count, total_required = planner.compute_progress(active_manifest)
    summary = planner.format_ketchup_summary(
        active_manifest, completed_receipts, brake, dry_run=False, next_wave=[]
    )
    return {
        "blueprintId": blueprint_id,
        "progress": {"done": done_count, "totalRequired": total_required},
        "brake": brake,
        "summary": summary,
    }


def _parse_only_ids(raw: str | None) -> set[str] | None:
    if not raw:
        return None
    items = {part.strip() for part in raw.split(",") if part.strip()}
    return items or None


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="blueprint-cloud",
        description="Cloud Devbox deterministic blueprint scheduler CLI (reuses planner.py).",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_plan = sub.add_parser("plan", help="Run Preflight, evaluate 7 brakes, and emit next card action.")
    p_plan.add_argument("--manifest", required=True, help="Repo-relative path to blueprint *.manifest.json")
    p_plan.add_argument("--dry-run", action="store_true", help="Read-only preflight check (zero writes)")
    p_plan.add_argument("--new-run", action="store_true", help="Reset current run session counters")
    p_plan.add_argument("--max-cards", type=int, default=None, help="Override maxCardsPerRun")
    p_plan.add_argument("--max-wall-seconds", type=int, default=None, help="Override maxWallSeconds")
    p_plan.add_argument("--max-parallel", type=int, default=None, help="Override maxParallel wave width (default: 1)")
    p_plan.add_argument("--only", default=None, help="Comma-separated card IDs filter")
    p_plan.add_argument(
        "--prepare-worktree",
        action="store_true",
        help="Create isolated git worktree under .local-dev/blueprint-worktrees/ with linked node_modules and .tools/formal",
    )

    p_rec = sub.add_parser("record", help="Verify PR merge on GitHub, persist SQLite/TSV, and evaluate 7 brakes.")
    p_rec.add_argument("--manifest", required=True, help="Repo-relative path to blueprint *.manifest.json")
    src_group = p_rec.add_mutually_exclusive_group(required=True)
    src_group.add_argument("--receipt-json", help="Raw JSON string or fenced ```json``` subagent output")
    src_group.add_argument("--receipt-file", help="Path to receipt file, or '-' to read from stdin")
    p_rec.add_argument("--prev-sha", default=None, help="Previous origin/main SHA before merge")
    p_rec.add_argument(
        "--action-kind",
        choices=("execute", "merge"),
        default="execute",
        help="Whether the recorded step was execute_card or merge_owned_pr",
    )
    p_rec.add_argument("--cleanup-worktree", action="store_true", help="Remove the card worktree after recording")

    p_clean = sub.add_parser("cleanup", help="Remove temporary blueprint worktree(s) and prune.")
    p_clean.add_argument("--manifest", required=True, help="Repo-relative path to blueprint *.manifest.json")
    p_clean.add_argument("--card-id", default=None, help="Optional single cardId to clean (default: all for blueprint)")

    p_sum = sub.add_parser("summary", help="Print Ketchup summary for current blueprint run.")
    p_sum.add_argument("--manifest", required=True, help="Repo-relative path to blueprint *.manifest.json")
    p_sum.add_argument("--json", action="store_true", help="Output structured JSON instead of markdown")

    return parser


def main(argv: list[str] | None = None, *, repo_root: Path = _DEFAULT_REPO_ROOT) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "plan":
            payload = plan_next_step(
                repo_root=repo_root,
                manifest_rel=args.manifest,
                dry_run=args.dry_run,
                max_cards=args.max_cards,
                max_wall_seconds=args.max_wall_seconds,
                max_parallel=args.max_parallel,
                only_ids=_parse_only_ids(args.only),
                new_run=args.new_run,
                prepare_wt=args.prepare_worktree,
            )
            print(json.dumps(payload, ensure_ascii=False, indent=2))
            return 0

        if args.command == "record":
            if args.receipt_json is not None:
                raw_receipt = args.receipt_json
            elif args.receipt_file == "-":
                raw_receipt = sys.stdin.read()
            else:
                raw_receipt = Path(args.receipt_file).read_text(encoding="utf-8")
            payload = record_card_result(
                repo_root=repo_root,
                manifest_rel=args.manifest,
                receipt_raw=raw_receipt,
                prev_origin_main_sha=args.prev_sha,
                action_kind=args.action_kind,
                cleanup_wt=args.cleanup_worktree,
            )
            print(json.dumps(payload, ensure_ascii=False, indent=2))
            return 0

        if args.command == "cleanup":
            manifest = planner.load_manifest(repo_root / _validate_manifest_rel(args.manifest))
            removed = cleanup_worktree(repo_root, manifest["blueprintId"], card_id=args.card_id)
            print(json.dumps({"blueprintId": manifest["blueprintId"], "removedWorktrees": removed}, ensure_ascii=False, indent=2))
            return 0

        if args.command == "summary":
            payload = render_session_summary(repo_root=repo_root, manifest_rel=args.manifest)
            if args.json:
                print(json.dumps(payload, ensure_ascii=False, indent=2))
            else:
                print(payload["summary"])
            return 0
    except Exception as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
