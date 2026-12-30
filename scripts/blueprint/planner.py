from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import subprocess
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any

CLOUD_BUNDLE_HARD_CAP_BYTES = 990 * 1024
DEFAULT_BRAKES: dict[str, int | float] = {
    "minCloudBundleHeadroomKiB": 15,
    "maxConsecutiveNetLineGrowth": 2,
    "maxAttemptsPerCard": 2,
    "maxCardsPerRun": 5,
    "maxWallSeconds": 14400,
    "maxTotalTokens": 150000000,
}

VALID_MERGE_MODES = frozenset({"auto", "local", "cloud"})
VALID_MODES = frozenset({"required", "optional"})
VALID_STATUSES = frozenset({"todo", "done", "deferred", "blocked"})
VALID_PROFILES = frozenset({"light", "standard", "heavy"})
DEFAULT_PROFILE = "standard"
PROFILE_BUDGETS: dict[str, dict[str, int]] = {
    "light": {"maxTokens": 20_000_000, "maxSeconds": 1800},
    "standard": {"maxTokens": 35_000_000, "maxSeconds": 3600},
    "heavy": {"maxTokens": 50_000_000, "maxSeconds": 5400},
}

HUMAN_GATE_RECEIPT_STATUSES = frozenset({"needs_human_merge", "needs_human_decision"})
FAILED_RECEIPT_STATUSES = frozenset({"failed", "error"})
BLUEPRINT_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
SHA_RE = re.compile(r"^[0-9a-f]{7,40}$")
TEST_BASENAME_RE = re.compile(r"(?:\.(?:test|spec)\.[^./]+$|^test_.+\.py$)")
COVERED_FILES_BLOCK_RE = re.compile(r"COVERED_FILES\s*=\s*Object\.freeze\(\[(.*?)\]\)", re.S)
QUOTED_STR_RE = re.compile(r"""["']([^"']+)["']""")
TIER2_SHELL_RE = re.compile(r"""tier2Shell\(\s*["']([^"']+)["']""")
TRANSITIVE_SHARED_RE = re.compile(r"""TRANSITIVE_COVERED_PREFIXES\s*=\s*Object\.freeze\(\[[^\]]*["']packages/shared/src/["']""", re.S)
TRANSITIVE_PREFIXES_BLOCK_RE = re.compile(r"TRANSITIVE_COVERED_PREFIXES\s*=\s*Object\.freeze\(\[(.*?)\]\)", re.S)
UNRELATED_HUB_BLOCK_RE = re.compile(r"UNRELATED_HUB_IMPORTS\s*=\s*new\s+Set\(\[(.*?)\]\)", re.S)

TSV_COLUMNS = (
    "timestampUtc",
    "blueprintId",
    "cardId",
    "attempt",
    "status",
    "prNumber",
    "prUrl",
    "mergedSha",
    "netProdLines",
    "cloudBundleBytes",
    "blockedReason",
)

CARD_RECEIPT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "required": ["cardId", "status", "summary"],
    "properties": {
        "cardId": {"type": "string"},
        "status": {
            "type": "string",
            "enum": ["merged", "needs_human_merge", "needs_human_decision", "failed"],
        },
        "prNumber": {"type": ["integer", "null"]},
        "prUrl": {"type": ["string", "null"]},
        "headSha": {"type": ["string", "null"]},
        "mergedSha": {"type": ["string", "null"]},
        "netProdLines": {"type": ["integer", "null"]},
        "cloudBundleBytes": {"type": ["integer", "null"]},
        "changedFiles": {
            "type": ["array", "null"],
            "items": {"type": "string"},
        },
        "blockedReason": {"type": ["string", "null"]},
        "decisionsTsv": {"type": ["string", "null"]},
        "summary": {"type": "string"},
    },
    "additionalProperties": False,
}

PREFLIGHT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "required": ["originMainSha", "isCloudDevbox", "openPrs", "manifestJson"],
    "properties": {
        "originMainSha": {"type": "string"},
        "isCloudDevbox": {"type": "boolean"},
        "openPrs": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["number", "title", "url"],
                "properties": {
                    "number": {"type": "integer"},
                    "title": {"type": "string"},
                    "url": {"type": "string"},
                    "headRefName": {"type": ["string", "null"]},
                    "baseRefName": {"type": ["string", "null"]},
                    "isDraft": {"type": ["boolean", "null"]},
                    "isCrossRepository": {"type": ["boolean", "null"]},
                    "authorLogin": {"type": ["string", "null"]},
                    "changedFilesCount": {"type": ["integer", "null"]},
                    "changedFiles": {
                        "type": ["array", "null"],
                        "items": {"type": "string"},
                    },
                },
            },
        },
        "manifestJson": {"type": ["string", "null"]},
        "ghAuthOk": {"type": "boolean"},
        "ghAuthError": {"type": ["string", "null"]},
    },
    "additionalProperties": False,
}

VERIFY_MERGE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "required": ["verified", "prState", "originMainSha", "changedFiles", "reason"],
    "properties": {
        "verified": {"type": "boolean"},
        "prState": {"type": "string"},
        "mergeCommitSha": {"type": ["string", "null"]},
        "originMainSha": {"type": "string"},
        "changedFiles": {
            "type": "array",
            "items": {"type": "string"},
        },
        "reason": {"type": "string"},
    },
    "additionalProperties": False,
}

PR_RESUME_STATUS_SCHEMA: dict[str, Any] = {
    "type": "object",
    "required": ["prNumber", "readyToMerge", "ciState", "reviewState", "reason"],
    "properties": {
        "prNumber": {"type": "integer"},
        "headSha": {"type": ["string", "null"]},
        "readyToMerge": {"type": "boolean"},
        "ciState": {"type": "string"},
        "reviewState": {"type": "string"},
        "reason": {"type": "string"},
    },
    "additionalProperties": False,
}


def default_state_db_path(tsv_path: Path) -> Path:
    return tsv_path.with_suffix(".sqlite")


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _connect_state_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=5.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS meta (
            blueprint_id TEXT PRIMARY KEY,
            consecutive_net_line_growth INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS card_attempts (
            blueprint_id TEXT NOT NULL,
            card_id TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            last_status TEXT,
            last_pr_number INTEGER,
            last_pr_url TEXT,
            last_blocked_reason TEXT,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (blueprint_id, card_id)
        );
        CREATE TABLE IF NOT EXISTS run_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp_utc TEXT NOT NULL,
            blueprint_id TEXT NOT NULL,
            card_id TEXT NOT NULL,
            attempt INTEGER NOT NULL,
            status TEXT NOT NULL,
            pr_number INTEGER,
            pr_url TEXT,
            merged_sha TEXT,
            net_prod_lines INTEGER,
            cloud_bundle_bytes INTEGER,
            blocked_reason TEXT
        );
        """
    )
    return conn


def load_blueprint_state(
    db_path: Path,
    blueprint_id: str,
    *,
    create_if_missing: bool = True,
) -> dict[str, Any]:
    if not create_if_missing and not db_path.is_file():
        return {"cardAttempts": {}, "consecutiveNetLineGrowth": 0, "events": []}
    conn = _connect_state_db(db_path)
    try:
        meta_row = conn.execute(
            "SELECT consecutive_net_line_growth FROM meta WHERE blueprint_id = ?",
            (blueprint_id,),
        ).fetchone()
        streak = int(meta_row["consecutive_net_line_growth"]) if meta_row is not None else 0
        attempt_rows = conn.execute(
            "SELECT card_id, attempts FROM card_attempts WHERE blueprint_id = ?",
            (blueprint_id,),
        ).fetchall()
        card_attempts = {str(r["card_id"]): int(r["attempts"]) for r in attempt_rows}
        event_rows = conn.execute(
            """
            SELECT timestamp_utc, blueprint_id, card_id, attempt, status,
                   pr_number, pr_url, merged_sha, net_prod_lines,
                   cloud_bundle_bytes, blocked_reason
            FROM run_events
            WHERE blueprint_id = ?
            ORDER BY id ASC
            """,
            (blueprint_id,),
        ).fetchall()
        events = [
            {
                "timestampUtc": r["timestamp_utc"],
                "blueprintId": r["blueprint_id"],
                "cardId": r["card_id"],
                "attempt": r["attempt"],
                "status": r["status"],
                "prNumber": r["pr_number"],
                "prUrl": r["pr_url"],
                "mergedSha": r["merged_sha"],
                "netProdLines": r["net_prod_lines"],
                "cloudBundleBytes": r["cloud_bundle_bytes"],
                "blockedReason": r["blocked_reason"],
            }
            for r in event_rows
        ]
        return {
            "cardAttempts": card_attempts,
            "consecutiveNetLineGrowth": streak,
            "events": events,
        }
    finally:
        conn.close()


def record_card_attempt(
    db_path: Path,
    blueprint_id: str,
    card_id: str,
    attempts: int,
    *,
    status: str | None = None,
    pr_number: int | None = None,
    pr_url: str | None = None,
    blocked_reason: str | None = None,
) -> None:
    now = _utc_now_iso()
    conn = _connect_state_db(db_path)
    try:
        with conn:
            conn.execute(
                """
                INSERT INTO card_attempts (
                    blueprint_id, card_id, attempts, last_status,
                    last_pr_number, last_pr_url, last_blocked_reason, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(blueprint_id, card_id) DO UPDATE SET
                    attempts = excluded.attempts,
                    last_status = COALESCE(excluded.last_status, card_attempts.last_status),
                    last_pr_number = COALESCE(excluded.last_pr_number, card_attempts.last_pr_number),
                    last_pr_url = COALESCE(excluded.last_pr_url, card_attempts.last_pr_url),
                    last_blocked_reason = COALESCE(excluded.last_blocked_reason, card_attempts.last_blocked_reason),
                    updated_at = excluded.updated_at
                """,
                (blueprint_id, card_id, int(attempts), status, pr_number, pr_url, blocked_reason, now),
            )
    finally:
        conn.close()


def save_run_event(
    db_path: Path,
    blueprint_id: str,
    row: dict[str, Any],
    *,
    consecutive_net_line_growth: int,
) -> None:
    now = _utc_now_iso()
    ts = str(row.get("timestampUtc") or now)
    card_id = str(row.get("cardId") or "")
    attempt = int(row.get("attempt") or 0)
    status = str(row.get("status") or "")
    pr_number = row.get("prNumber") if _is_int(row.get("prNumber")) else None
    pr_url = str(row["prUrl"]) if row.get("prUrl") is not None else None
    merged_sha = str(row["mergedSha"]) if row.get("mergedSha") is not None else None
    net_prod_lines = row.get("netProdLines") if _is_int(row.get("netProdLines")) else None
    cloud_bundle_bytes = row.get("cloudBundleBytes") if _is_int(row.get("cloudBundleBytes")) else None
    blocked_reason = str(row["blockedReason"]) if row.get("blockedReason") is not None else None

    conn = _connect_state_db(db_path)
    try:
        with conn:
            conn.execute(
                """
                INSERT INTO run_events (
                    timestamp_utc, blueprint_id, card_id, attempt, status,
                    pr_number, pr_url, merged_sha, net_prod_lines,
                    cloud_bundle_bytes, blocked_reason
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    ts,
                    blueprint_id,
                    card_id,
                    attempt,
                    status,
                    pr_number,
                    pr_url,
                    merged_sha,
                    net_prod_lines,
                    cloud_bundle_bytes,
                    blocked_reason,
                ),
            )
            conn.execute(
                """
                INSERT INTO card_attempts (
                    blueprint_id, card_id, attempts, last_status,
                    last_pr_number, last_pr_url, last_blocked_reason, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(blueprint_id, card_id) DO UPDATE SET
                    attempts = MAX(card_attempts.attempts, excluded.attempts),
                    last_status = excluded.last_status,
                    last_pr_number = COALESCE(excluded.last_pr_number, card_attempts.last_pr_number),
                    last_pr_url = COALESCE(excluded.last_pr_url, card_attempts.last_pr_url),
                    last_blocked_reason = excluded.last_blocked_reason,
                    updated_at = excluded.updated_at
                """,
                (blueprint_id, card_id, attempt, status, pr_number, pr_url, blocked_reason, now),
            )
            conn.execute(
                """
                INSERT INTO meta (blueprint_id, consecutive_net_line_growth, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(blueprint_id) DO UPDATE SET
                    consecutive_net_line_growth = excluded.consecutive_net_line_growth,
                    updated_at = excluded.updated_at
                """,
                (blueprint_id, max(0, int(consecutive_net_line_growth)), now),
            )
    finally:
        conn.close()


def _read_existing_tsv_rows(tsv_path: Path) -> list[dict[str, str]]:
    if not tsv_path.is_file():
        return []
    raw_lines = tsv_path.read_text(encoding="utf-8").splitlines()
    if not raw_lines:
        return []
    header = raw_lines[0].split("\t")
    rows: list[dict[str, str]] = []
    for line in raw_lines[1:]:
        if not line.strip():
            continue
        cells = line.split("\t")
        row = {col: (cells[idx] if idx < len(cells) else "") for idx, col in enumerate(header)}
        rows.append(row)
    return rows


def export_run_tsv(db_path: Path, blueprint_id: str, tsv_path: Path) -> None:
    if not db_path.is_file():
        return
    state = load_blueprint_state(db_path, blueprint_id, create_if_missing=False)
    existing_rows = _read_existing_tsv_rows(tsv_path)
    db_keys = {
        (
            _sanitize_tsv_cell(r.get("timestampUtc")),
            _sanitize_tsv_cell(r.get("cardId")),
            _sanitize_tsv_cell(r.get("attempt")),
            _sanitize_tsv_cell(r.get("status")),
        )
        for r in state["events"]
    }
    legacy_rows = [
        row
        for row in existing_rows
        if (
            _sanitize_tsv_cell(row.get("timestampUtc")),
            _sanitize_tsv_cell(row.get("cardId")),
            _sanitize_tsv_cell(row.get("attempt")),
            _sanitize_tsv_cell(row.get("status")),
        )
        not in db_keys
    ]
    tsv_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = tsv_path.with_suffix(f"{tsv_path.suffix}.tmp")
    lines = ["\t".join(TSV_COLUMNS)]
    for row in (*legacy_rows, *state["events"]):
        lines.append("\t".join(_sanitize_tsv_cell(row.get(col)) for col in TSV_COLUMNS))
    tmp_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.replace(tmp_path, tsv_path)


def load_stitch_territory(repo_root: Path | None) -> dict[str, Any] | None:
    if repo_root is None:
        return None
    cfg_path = repo_root / "scripts" / "stitch-territory.json"
    if not cfg_path.is_file():
        return None
    try:
        parsed = json.loads(cfg_path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) and parsed.get("schemaVersion") == 1 else None
    except (OSError, ValueError):
        return None


def _normalize_territory_path(raw_path: Any) -> str:
    if not isinstance(raw_path, str):
        return ""
    cleaned = raw_path.strip().replace("\\", "/")
    while cleaned.startswith("./") or cleaned.startswith("/"):
        cleaned = cleaned[2:] if cleaned.startswith("./") else cleaned[1:]
    while "//" in cleaned:
        cleaned = cleaned.replace("//", "/")
    if not cleaned:
        return ""
    parts = cleaned.split("/")
    if any(p in ("..", ".git", "") for p in parts):
        return ""
    return cleaned


def _matches_dir_prefix(rel: str, prefix: str) -> bool:
    norm_p = prefix.rstrip("/")
    return bool(norm_p) and (rel == norm_p or rel.startswith(f"{norm_p}/"))


def is_territory_s_allowed_path(raw_path: Any, territory: dict[str, Any] | None) -> bool:
    if not territory:
        return False
    rel = _normalize_territory_path(raw_path)
    if not rel:
        return False
    denied_exact = territory.get("deniedExactPaths") or []
    denied_prefixes = territory.get("deniedPrefixes") or []
    if rel in denied_exact or any(_matches_dir_prefix(rel, p) for p in denied_prefixes):
        return False
    allowed_exact = territory.get("allowedExactPaths") or []
    allowed_prefixes = territory.get("allowedPrefixes") or []
    return rel in allowed_exact or any(_matches_dir_prefix(rel, p) for p in allowed_prefixes)


def _extract_pr_file_paths(pr: dict[str, Any]) -> list[str] | None:
    raw = pr.get("changedFiles") if isinstance(pr.get("changedFiles"), list) else pr.get("files")
    if not isinstance(raw, list):
        return None
    out: list[str] = []
    for item in raw:
        if isinstance(item, str):
            out.append(item)
        elif isinstance(item, dict) and isinstance(item.get("path"), str):
            out.append(item["path"])
        elif isinstance(item, dict) and isinstance(item.get("filename"), str):
            out.append(item["filename"])
        else:
            return None
    return out


def is_verified_territory_s_stitch_pr(pr: Any, territory: dict[str, Any] | None) -> bool:
    if not isinstance(pr, dict) or not territory:
        return False
    if pr.get("isCrossRepository") is not False:
        return False
    base_ref = pr.get("baseRefName")
    if not isinstance(base_ref, str) or base_ref.strip() != "main":
        return False
    author_raw = pr.get("authorLogin")
    if not isinstance(author_raw, str) or not author_raw.strip():
        author_obj = pr.get("author")
        author_raw = author_obj.get("login") if isinstance(author_obj, dict) else ""
    author_norm = str(author_raw or "").strip().lower()
    bot_logins = [str(s).lower() for s in (territory.get("stitchBotLogins") or [])]
    if author_norm not in bot_logins:
        return False
    head_ref = str(pr.get("headRefName") or "").strip()
    prefix = str(territory.get("stitchBranchPrefix") or "stitch/")
    preserved = territory.get("preservedStitchBranches") or []
    if not head_ref.startswith(prefix) or head_ref in preserved:
        return False
    files = _extract_pr_file_paths(pr)
    max_files = int((territory.get("budgets") or {}).get("maxChangedFiles", 8))
    if not files or len(files) > max_files:
        return False
    reported_count = pr.get("changedFilesCount")
    if reported_count is None and _is_int(pr.get("changedFiles")):
        reported_count = pr.get("changedFiles")
    if not _is_int(reported_count) or reported_count != len(files):
        return False
    return all(is_territory_s_allowed_path(p, territory) for p in files)


def _card_overlaps_stitch_pr(card: dict[str, Any], pr_files: list[str]) -> bool:
    card_paths = [
        *[p for p in (card.get("touchPaths") or []) if _is_nonempty_str(p)],
        *[p for p in (card.get("localTests") or []) if _is_nonempty_str(p)],
    ]
    return paths_overlap(card_paths, pr_files)


def classify_open_prs_for_brakes(
    open_prs: list[dict[str, Any]],
    next_cards: list[dict[str, Any]] | None,
    *,
    repo_root: Path | None = None,
) -> tuple[list[tuple[dict[str, Any], dict[str, Any]]], list[dict[str, Any]], list[dict[str, Any]]]:
    owned, foreign = classify_open_prs(open_prs, next_cards)
    if not foreign:
        return owned, [], []
    territory = load_stitch_territory(repo_root)
    if not territory:
        return owned, [], foreign
    isolated_stitch: list[dict[str, Any]] = []
    blocking_foreign: list[dict[str, Any]] = []
    cards_to_check = next_cards or []
    for pr in foreign:
        if not is_verified_territory_s_stitch_pr(pr, territory):
            blocking_foreign.append(pr)
            continue
        pr_files = _extract_pr_file_paths(pr) or []
        if any(_card_overlaps_stitch_pr(card, pr_files) for card in cards_to_check):
            blocking_foreign.append(pr)
        else:
            isolated_stitch.append(pr)
    return owned, isolated_stitch, blocking_foreign


def classify_open_prs(
    open_prs: list[dict[str, Any]],
    next_cards: list[dict[str, Any]] | None,
) -> tuple[list[tuple[dict[str, Any], dict[str, Any]]], list[dict[str, Any]]]:
    if not open_prs:
        return [], []
    if not next_cards:
        return [], list(open_prs)

    cards_by_branch = {
        str(c["branch"]).strip(): c
        for c in next_cards
        if isinstance(c, dict) and _is_nonempty_str(c.get("branch"))
    }
    branch_counts: dict[str, int] = {}
    for pr in open_prs:
        head = pr.get("headRefName") if isinstance(pr, dict) else None
        if _is_nonempty_str(head):
            key = str(head).strip()
            branch_counts[key] = branch_counts.get(key, 0) + 1

    owned: list[tuple[dict[str, Any], dict[str, Any]]] = []
    foreign: list[dict[str, Any]] = []
    for pr in open_prs:
        head = pr.get("headRefName") if isinstance(pr, dict) else None
        key = str(head).strip() if _is_nonempty_str(head) else ""
        card = cards_by_branch.get(key) if key else None
        if card is not None and branch_counts.get(key, 0) == 1:
            owned.append((card, pr))
        else:
            foreign.append(pr)
    return owned, foreign


def decide_owned_pr_action(
    pr_status: dict[str, Any],
    *,
    attempts: int,
    max_attempts: int,
) -> str:
    if (
        pr_status.get("readyToMerge") is True
        and pr_status.get("ciState") == "success"
        and pr_status.get("reviewState") == "clean"
    ):
        return "merge"
    if attempts < max_attempts:
        return "repair"
    return "stop_exhausted"


def _is_unexpected_growth(receipt: dict[str, Any], cards_by_id: dict[str, dict[str, Any]]) -> bool:
    cid = str(receipt.get("cardId", ""))
    card = cards_by_id.get(cid)
    if card is not None and card.get("allowNetGrowth") is True:
        return False
    return _is_int(receipt.get("netProdLines")) and receipt["netProdLines"] > 0


def compute_growth_streak(
    receipts: list[dict[str, Any]],
    cards_by_id: dict[str, dict[str, Any]],
    *,
    initial_streak: int = 0,
) -> int:
    streak = max(0, int(initial_streak))
    for receipt in receipts:
        if receipt.get("status") != "merged":
            continue
        cid = str(receipt.get("cardId", ""))
        card = cards_by_id.get(cid)
        if card is not None and card.get("allowNetGrowth") is True:
            streak = 0
        elif _is_int(receipt.get("netProdLines")):
            streak = (streak + 1) if receipt["netProdLines"] > 0 else 0
    return streak


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _is_nonempty_str(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _is_str_list(value: Any, *, allow_empty: bool) -> bool:
    if not isinstance(value, list):
        return False
    if not allow_empty and len(value) == 0:
        return False
    return all(_is_nonempty_str(item) for item in value)


def _is_safe_rel_path(value: str) -> bool:
    normalized = value.strip().replace("\\", "/")
    if not normalized or normalized.startswith("/"):
        return False
    parts = PurePosixPath(normalized).parts
    return bool(parts) and ".." not in parts


def load_manifest(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError(f"Manifest must be a JSON object: {path}")
    return data


def parse_remote_manifest_json(raw_json: Any) -> tuple[dict[str, Any] | None, str | None]:
    if raw_json is None:
        return None, None
    if not isinstance(raw_json, str):
        return None, "origin/main 清单内容不是字符串"
    if not raw_json.strip():
        return None, None
    try:
        parsed = json.loads(raw_json)
    except (ValueError, TypeError) as exc:
        return None, f"origin/main 清单 JSON 解析失败：{exc}"
    if not isinstance(parsed, dict):
        return None, "origin/main 清单根元素必须为 JSON 对象"
    errors = validate_manifest(parsed)
    if errors:
        return None, f"origin/main 上的清单校验失败：{'; '.join(errors)}"
    return parsed, None


def get_card_profile(card: dict[str, Any]) -> str:
    profile = card.get("profile")
    if isinstance(profile, str) and profile in VALID_PROFILES:
        return profile
    return DEFAULT_PROFILE


def resolve_card_budget(card: dict[str, Any]) -> dict[str, int]:
    return dict(PROFILE_BUDGETS[get_card_profile(card)])


def _find_cycle(deps_by_id: dict[str, list[str]]) -> list[str] | None:
    state: dict[str, int] = {}
    stack: list[str] = []

    def dfs(node: str) -> list[str] | None:
        state[node] = 1
        stack.append(node)
        for dep in deps_by_id.get(node, []):
            dep_state = state.get(dep, 0)
            if dep_state == 1:
                idx = stack.index(dep)
                return stack[idx:] + [dep]
            if dep_state == 0:
                found = dfs(dep)
                if found:
                    return found
        stack.pop()
        state[node] = 2
        return None

    for cid in deps_by_id:
        if state.get(cid, 0) == 0:
            found = dfs(cid)
            if found:
                return found
    return None


def _resolve_local_js_ts_module(repo_root: Path, from_abs: Path, spec: str) -> Path | None:
    if spec == "@wxtz/shared":
        base = repo_root / "packages" / "shared" / "src" / "index.ts"
    elif spec.startswith("@wxtz/shared/"):
        base = repo_root / "packages" / "shared" / "src" / spec[len("@wxtz/shared/") :]
    else:
        base = (from_abs.parent / spec).resolve()
    candidates: list[Path] = [base]
    base_str = str(base)
    if re.search(r"\.[cm]?js$", base_str):
        candidates.extend(
            [
                Path(re.sub(r"\.js$", ".ts", base_str)),
                Path(re.sub(r"\.js$", ".tsx", base_str)),
                Path(re.sub(r"\.mjs$", ".mts", base_str)),
                Path(re.sub(r"\.cjs$", ".cts", base_str)),
            ]
        )
    candidates.extend(
        [
            Path(f"{base_str}.ts"),
            Path(f"{base_str}.mts"),
            Path(f"{base_str}.cts"),
            Path(f"{base_str}.js"),
            Path(f"{base_str}.mjs"),
            Path(f"{base_str}.cjs"),
            base / "index.ts",
            base / "index.mts",
            base / "index.js",
        ]
    )
    for cand in candidates:
        if cand.is_file():
            return cand
    return None


def _scan_js_ts_specifiers_batch(files: list[Path]) -> dict[str, list[str]]:
    scripts_dir = Path(__file__).resolve().parents[1]
    script = (
        "import fs from 'node:fs';"
        "import { pathToFileURL } from 'node:url';"
        "const { scanJsTsModuleSpecifiers } = await import(pathToFileURL(process.argv[1]).href);"
        "const out = {};"
        "for (const p of JSON.parse(fs.readFileSync(0, 'utf8'))) {"
        " const { specifiers } = scanJsTsModuleSpecifiers(fs.readFileSync(p, 'utf8'), { includeRequire: true, includeTypeOnly: true });"
        " out[p] = specifiers.map((s) => s.cleanSpec);"
        "}"
        "process.stdout.write(JSON.stringify(out));"
    )
    proc = subprocess.run(
        [str(scripts_dir / "with-node.sh"), "node", "--input-type=module", "-e", script, str(scripts_dir / "audit" / "js-lexer.mjs")],
        input=json.dumps([str(p) for p in files]),
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if proc.returncode != 0:
        detail = proc.stderr.strip() or proc.stdout.strip()
        raise RuntimeError(f"js-lexer specifier scan failed (exit {proc.returncode}): {detail}")
    return json.loads(proc.stdout)


def discover_formal_model_coverage(
    repo_root: Path,
    *,
    include_empty: bool = False,
) -> dict[str, set[str]]:
    formal_dir = repo_root / "scripts" / "formal"
    if not formal_dir.is_dir():
        return {}
    coverage: dict[str, set[str]] = {}
    for script_path in sorted(formal_dir.glob("check-*.mjs")):
        slug = script_path.name[len("check-") : -len(".mjs")]
        src = script_path.read_text(encoding="utf-8")
        files: set[str] = set()
        root_code_files: list[str] = []
        block_match = COVERED_FILES_BLOCK_RE.search(src)
        if block_match:
            for item in QUOTED_STR_RE.findall(block_match.group(1)):
                norm = item.strip().replace("\\", "/")
                files.add(norm)
                root_code_files.append(norm)
        for item in TIER2_SHELL_RE.findall(src):
            files.add(item.strip().replace("\\", "/"))
        trans_match = TRANSITIVE_PREFIXES_BLOCK_RE.search(src)
        if not trans_match and TRANSITIVE_SHARED_RE.search(src):
            files.add("packages/shared/src/index.ts")
        if trans_match:
            prefixes = tuple(
                p.strip().replace("\\", "/")
                for p in QUOTED_STR_RE.findall(trans_match.group(1))
                if p.strip()
            )
            hub_match = UNRELATED_HUB_BLOCK_RE.search(src)
            unrelated = (
                {u.strip().replace("\\", "/") for u in QUOTED_STR_RE.findall(hub_match.group(1))}
                if hub_match
                else set()
            )
            mutants_dir = repo_root / "formal" / slug / "mutants"
            if mutants_dir.is_dir():
                for mf in sorted(mutants_dir.iterdir()):
                    if mf.is_file() and mf.suffix in (".cfg", ".tla"):
                        files.add(f"formal/{slug}/mutants/{mf.name}")
            queue = list(root_code_files)
            scanned: set[str] = set()
            while queue and prefixes:
                batch: list[Path] = []
                for rel in queue:
                    if rel in scanned or not re.search(r"\.(?:[cm]?[tj]s|[tj]sx)$", rel):
                        continue
                    abs_file = repo_root / rel
                    if not abs_file.is_file():
                        continue
                    scanned.add(rel)
                    batch.append(abs_file)
                queue = []
                if not batch:
                    break
                specs_by_file = _scan_js_ts_specifiers_batch(batch)
                for abs_file in batch:
                    for spec in specs_by_file.get(str(abs_file), ()):
                        if (
                            not spec.startswith("./")
                            and not spec.startswith("../")
                            and spec != "@wxtz/shared"
                            and not spec.startswith("@wxtz/shared/")
                        ):
                            continue
                        resolved = _resolve_local_js_ts_module(repo_root, abs_file, spec)
                        if resolved is None:
                            continue
                        try:
                            target_rel = resolved.resolve().relative_to(repo_root.resolve()).as_posix()
                        except ValueError:
                            continue
                        if (
                            target_rel in files
                            or "/__tests__/" in target_rel
                            or "/__repro__/" in target_rel
                            or target_rel in unrelated
                        ):
                            continue
                        if any(target_rel.startswith(prefix) for prefix in prefixes):
                            files.add(target_rel)
                            queue.append(target_rel)
        if files or include_empty:
            coverage[slug] = files
    return coverage


def infer_formal_models_for_card(
    card: dict[str, Any],
    repo_root: Path | None,
    *,
    formal_coverage: dict[str, set[str]] | None = None,
) -> set[str]:
    if formal_coverage is None:
        if repo_root is None:
            return set()
        formal_coverage = discover_formal_model_coverage(repo_root)
    touch_paths = [p for p in (card.get("touchPaths") or []) if _is_nonempty_str(p)]
    matched: set[str] = set()
    for slug, covered_files in formal_coverage.items():
        if any(
            _path_matches_prefix(covered, tp) or _path_matches_prefix(tp, covered)
            for covered in covered_files
            for tp in touch_paths
        ):
            matched.add(slug)
    return matched


def validate_manifest(manifest: dict[str, Any], repo_root: Path | None = None) -> list[str]:
    errors: list[str] = []
    if not isinstance(manifest, dict):
        return ["manifest must be a JSON object"]

    if manifest.get("schemaVersion") != 1 or isinstance(manifest.get("schemaVersion"), bool):
        errors.append("schemaVersion must be integer 1")

    blueprint_id = manifest.get("blueprintId")
    if not _is_nonempty_str(blueprint_id) or not BLUEPRINT_ID_RE.match(blueprint_id):
        errors.append("blueprintId must match ^[a-z0-9][a-z0-9-]*$")

    doc_path = manifest.get("docPath")
    if not _is_nonempty_str(doc_path) or not _is_safe_rel_path(doc_path):
        errors.append("docPath must be a safe non-empty relative path")
    elif repo_root is not None and not (repo_root / doc_path).is_file():
        errors.append(f"docPath does not exist under repo root: {doc_path}")

    if manifest.get("mergeMode") not in VALID_MERGE_MODES:
        errors.append(f"mergeMode must be one of {sorted(VALID_MERGE_MODES)}")

    brakes = manifest.get("brakes")
    if not isinstance(brakes, dict):
        errors.append("brakes must be an object")
    else:
        for key in ("minCloudBundleHeadroomKiB",):
            val = brakes.get(key)
            if not _is_number(val) or val < 0:
                errors.append(f"brakes.{key} must be a non-negative number")
        for key, min_val in (
            ("maxConsecutiveNetLineGrowth", 1),
            ("maxAttemptsPerCard", 1),
            ("maxCardsPerRun", 1),
            ("maxWallSeconds", 60),
            ("maxTotalTokens", 10000),
        ):
            val = brakes.get(key)
            if not _is_int(val) or val < min_val:
                errors.append(f"brakes.{key} must be an integer >= {min_val}")

    cards = manifest.get("cards")
    if not isinstance(cards, list) or len(cards) == 0:
        errors.append("cards must be a non-empty array")
        return errors

    seen_ids: set[str] = set()
    deps_by_id: dict[str, list[str]] = {}
    formal_coverage = discover_formal_model_coverage(repo_root) if repo_root is not None else None
    for idx, card in enumerate(cards):
        prefix = f"cards[{idx}]"
        if not isinstance(card, dict):
            errors.append(f"{prefix} must be an object")
            continue
        cid = card.get("id")
        if not _is_nonempty_str(cid):
            errors.append(f"{prefix}.id must be a non-empty string")
            continue
        prefix = f"card {cid}"
        if cid in seen_ids:
            errors.append(f"duplicate card id: {cid}")
            continue
        seen_ids.add(cid)

        for str_key in ("title", "branch", "specRef", "acceptanceSummary"):
            if not _is_nonempty_str(card.get(str_key)):
                errors.append(f"{prefix}.{str_key} must be a non-empty string")
        if card.get("mode") not in VALID_MODES:
            errors.append(f"{prefix}.mode must be one of {sorted(VALID_MODES)}")
        if card.get("status") not in VALID_STATUSES:
            errors.append(f"{prefix}.status must be one of {sorted(VALID_STATUSES)}")
        if "profile" in card and card["profile"] not in VALID_PROFILES:
            errors.append(f"{prefix}.profile must be one of {sorted(VALID_PROFILES)}")
        if "allowNetGrowth" in card and not isinstance(card["allowNetGrowth"], bool):
            errors.append(f"{prefix}.allowNetGrowth must be a boolean")
        if not isinstance(card.get("requiresHumanGate"), bool):
            errors.append(f"{prefix}.requiresHumanGate must be a boolean")

        deps = card.get("dependsOn")
        if not _is_str_list(deps, allow_empty=True):
            errors.append(f"{prefix}.dependsOn must be a string array")
        else:
            deps_by_id[cid] = list(deps)

        touch_paths = card.get("touchPaths")
        if not _is_str_list(touch_paths, allow_empty=False):
            errors.append(f"{prefix}.touchPaths must be a non-empty string array")
        elif any(not _is_safe_rel_path(tp) for tp in touch_paths):
            errors.append(f"{prefix}.touchPaths must contain only safe relative paths")

        if "referenceFiles" in card:
            ref_files = card["referenceFiles"]
            if not _is_str_list(ref_files, allow_empty=True):
                errors.append(f"{prefix}.referenceFiles must be a string array")
            else:
                for ref_rel in ref_files:
                    if not _is_safe_rel_path(ref_rel):
                        errors.append(f"{prefix}.referenceFiles contains unsafe path: {ref_rel}")
                    elif repo_root is not None and not (repo_root / ref_rel).is_file():
                        errors.append(f"{prefix}.referenceFiles path missing: {ref_rel}")

        if not _is_str_list(card.get("formalModels"), allow_empty=True):
            errors.append(f"{prefix}.formalModels must be a string array")
        elif repo_root is not None and card.get("status") == "todo":
            inferred_models = infer_formal_models_for_card(
                card, repo_root, formal_coverage=formal_coverage
            )
            missing_models = sorted(inferred_models - set(card["formalModels"]))
            if missing_models:
                errors.append(
                    f"{prefix}.touchPaths intersects formal model(s) {', '.join(missing_models)} — add them to {prefix}.formalModels"
                )
        if not _is_str_list(card.get("localTests"), allow_empty=False):
            errors.append(f"{prefix}.localTests must be a non-empty string array")
        elif repo_root is not None:
            for test_rel in card["localTests"]:
                if not _is_safe_rel_path(test_rel) or not (repo_root / test_rel).is_file():
                    errors.append(f"{prefix}.localTests path missing: {test_rel}")

        if "prNumber" in card and (not _is_int(card["prNumber"]) or card["prNumber"] < 1):
            errors.append(f"{prefix}.prNumber must be an integer >= 1")
        if "mergedSha" in card and (
            not isinstance(card["mergedSha"], str) or not SHA_RE.match(card["mergedSha"])
        ):
            errors.append(f"{prefix}.mergedSha must be a 7-40 char lowercase hex SHA")
        if "netProdLines" in card and not _is_int(card["netProdLines"]):
            errors.append(f"{prefix}.netProdLines must be an integer")
        if "cloudBundleBytes" in card and (
            not _is_int(card["cloudBundleBytes"]) or card["cloudBundleBytes"] < 0
        ):
            errors.append(f"{prefix}.cloudBundleBytes must be a non-negative integer")

    for cid, deps in deps_by_id.items():
        for dep in deps:
            if dep not in seen_ids:
                errors.append(f"card {cid} dependsOn unknown card id: {dep}")

    valid_deps = {cid: [d for d in deps if d in seen_ids] for cid, deps in deps_by_id.items()}
    cycle = _find_cycle(valid_deps)
    if cycle:
        errors.append(f"dependency cycle detected: {' -> '.join(cycle)}")

    return errors


def _normalize_parts(raw_path: str) -> tuple[str, ...]:
    cleaned = raw_path.strip().replace("\\", "/")
    return tuple(part for part in PurePosixPath(cleaned).parts if part not in ("", "."))


def _path_matches_prefix(file_path: str, prefix_path: str) -> bool:
    file_parts = _normalize_parts(file_path)
    prefix_parts = _normalize_parts(prefix_path)
    if not file_parts or not prefix_parts or ".." in file_parts or ".." in prefix_parts:
        return False
    if len(file_parts) < len(prefix_parts):
        return False
    return file_parts[: len(prefix_parts)] == prefix_parts


def paths_overlap(paths_a: list[str], paths_b: list[str]) -> bool:
    norm_a = [_normalize_parts(p) for p in paths_a]
    norm_b = [_normalize_parts(p) for p in paths_b]
    for a in norm_a:
        for b in norm_b:
            if not a or not b:
                continue
            shorter = min(len(a), len(b))
            if a[:shorter] == b[:shorter]:
                return True
    return False


def _allowed_test_roots(card: dict[str, Any]) -> set[tuple[str, ...]]:
    roots: set[tuple[str, ...]] = set()
    for raw in (
        *(card.get("touchPaths") or []),
        *(card.get("localTests") or []),
        *(card.get("referenceFiles") or []),
    ):
        parts = _normalize_parts(raw)
        if not parts:
            continue
        if parts[0] == "packages" and len(parts) >= 2:
            roots.add((parts[0], parts[1]))
        else:
            roots.add((parts[0],))
    return roots


def is_scope_whitelisted(
    file_path: str,
    card: dict[str, Any],
    *,
    manifest_doc_path: str | None = None,
    manifest_path: str | None = None,
    repo_root: Path | None = None,
) -> bool:
    if not _is_nonempty_str(file_path) or not _is_safe_rel_path(file_path):
        return False
    parts = _normalize_parts(file_path)
    if not parts:
        return False

    for tp in card.get("touchPaths") or []:
        if _path_matches_prefix(file_path, tp):
            return True

    for test_path in card.get("localTests") or []:
        if parts == _normalize_parts(test_path):
            return True

    allowed_roots = _allowed_test_roots(card)
    if (
        "__tests__" in parts
        or "__repro__" in parts
        or TEST_BASENAME_RE.search(parts[-1])
        or parts[-1].endswith((".d.ts", ".d.mts"))
    ):
        if any(len(parts) >= len(root) and parts[: len(root)] == root for root in allowed_roots):
            return True

    if _path_matches_prefix(file_path, "packages/shared/src/contracts"):
        return True

    if _path_matches_prefix(file_path, "docs") or parts == ("CHANGELOG.md",):
        return True

    if manifest_doc_path and parts == _normalize_parts(manifest_doc_path):
        return True
    if manifest_path and parts == _normalize_parts(manifest_path):
        return True

    declared_models = set(card.get("formalModels") or [])
    inferred_models = infer_formal_models_for_card(card, repo_root) if repo_root is not None else set()
    effective_formal = declared_models | inferred_models
    if declared_models:
        if _path_matches_prefix(file_path, "formal") or _path_matches_prefix(file_path, "scripts/formal"):
            return True
    if effective_formal:
        for model in effective_formal:
            if (
                _path_matches_prefix(file_path, f"formal/{model}")
                or parts == ("scripts", "formal", f"check-{model}.mjs")
                or parts == (".agents", "skills", f"verify-{model}-formal", "SKILL.md")
                or parts == ("scripts", "audit", "__tests__", f"formal_{model.replace('-', '_')}.test.mjs")
            ):
                return True

    return False


def find_scope_drift_files(
    card: dict[str, Any],
    changed_files: list[str],
    *,
    manifest_doc_path: str | None = None,
    manifest_path: str | None = None,
    repo_root: Path | None = None,
) -> list[str]:
    drift: list[str] = []
    seen: set[str] = set()
    for raw in changed_files:
        if not isinstance(raw, str):
            continue
        cleaned = raw.strip().replace("\\", "/")
        if not cleaned or cleaned in seen:
            continue
        seen.add(cleaned)
        if not is_scope_whitelisted(
            cleaned,
            card,
            manifest_doc_path=manifest_doc_path,
            manifest_path=manifest_path,
            repo_root=repo_root,
        ):
            drift.append(cleaned)
    return drift


def find_exhausted_cards(
    manifest: dict[str, Any],
    card_attempts: dict[str, int],
    *,
    only_ids: set[str] | None = None,
) -> list[str]:
    brakes = {**DEFAULT_BRAKES, **(manifest.get("brakes") or {})}
    max_attempts = int(brakes["maxAttemptsPerCard"])
    exhausted: list[str] = []
    for card in manifest["cards"]:
        if card["mode"] != "required" or card["status"] != "todo":
            continue
        if only_ids is not None and card["id"] not in only_ids:
            continue
        if card_attempts.get(card["id"], 0) >= max_attempts:
            exhausted.append(card["id"])
    return exhausted


def _cards_conflict(card_a: dict[str, Any], card_b: dict[str, Any]) -> bool:
    if card_a.get("requiresHumanGate") or card_b.get("requiresHumanGate"):
        return True
    if paths_overlap(card_a["touchPaths"], card_b["touchPaths"]):
        return True
    return not set(card_a["formalModels"]).isdisjoint(card_b["formalModels"])


def select_next_wave(
    manifest: dict[str, Any],
    *,
    max_parallel: int = 1,
    only_ids: set[str] | None = None,
    exclude_ids: set[str] | None = None,
    open_prs: list[dict[str, Any]] | None = None,
    repo_root: Path | None = None,
) -> list[dict[str, Any]]:
    errors = validate_manifest(manifest)
    if errors:
        raise ValueError(f"Invalid manifest: {'; '.join(errors)}")
    if not _is_int(max_parallel) or max_parallel < 1:
        raise ValueError("max_parallel must be an integer >= 1")

    status_by_id = {c["id"]: c["status"] for c in manifest["cards"]}
    candidates: list[dict[str, Any]] = []
    for card in manifest["cards"]:
        if card["mode"] != "required" or card["status"] != "todo":
            continue
        if only_ids is not None and card["id"] not in only_ids:
            continue
        if exclude_ids is not None and card["id"] in exclude_ids:
            continue
        if all(status_by_id.get(dep) == "done" for dep in card["dependsOn"]):
            candidates.append(card)

    if not candidates:
        return []

    if open_prs:
        territory = load_stitch_territory(repo_root)
        stitch_files: list[str] = []
        if territory:
            for pr in open_prs:
                if is_verified_territory_s_stitch_pr(pr, territory):
                    stitch_files.extend(_extract_pr_file_paths(pr) or [])
        if stitch_files:
            disjoint = [c for c in candidates if not _card_overlaps_stitch_pr(c, stitch_files)]
            overlapping = [c for c in candidates if _card_overlaps_stitch_pr(c, stitch_files)]
            candidates = disjoint if disjoint else overlapping[:1]

    if max_parallel == 1:
        return candidates[:1]

    selected: list[dict[str, Any]] = []
    for cand in candidates:
        if len(selected) >= max_parallel:
            break
        if all(not _cards_conflict(cand, picked) for picked in selected):
            selected.append(cand)
    return selected


def evaluate_brakes(
    *,
    manifest: dict[str, Any],
    open_prs: list[dict[str, Any]],
    completed_receipts: list[dict[str, Any]],
    card_attempts: dict[str, int],
    next_cards: list[dict[str, Any]] | None = None,
    last_receipt: dict[str, Any] | None = None,
    max_cards_override: int | None = None,
    manifest_path: str | None = None,
    persisted_growth_streak: int = 0,
    allow_merge_resume_ids: set[str] | None = None,
    repo_root: Path | None = None,
    gh_auth_ok: bool = True,
    gh_auth_error: str | None = None,
) -> dict[str, Any]:
    if gh_auth_ok is False:
        err_detail = str(gh_auth_error or "gh auth status failed").strip()
        return {
            "stop": True,
            "code": "HUMAN_GATE_REQUIRED",
            "reason": (
                f"Preflight 第 0 秒鉴权探针失败（./scripts/with-node.sh gh auth status 异常）："
                f"{err_detail}。已立即停机，避免烧卡后在建 PR 阶段才失败。"
            ),
            "details": {"ghAuthOk": False, "ghAuthError": err_detail},
        }

    brakes = {**DEFAULT_BRAKES, **(manifest.get("brakes") or {})}
    max_cards = max_cards_override if max_cards_override is not None else int(brakes["maxCardsPerRun"])
    max_attempts = int(brakes["maxAttemptsPerCard"])
    cards_by_id = {c["id"]: c for c in manifest.get("cards", []) if isinstance(c, dict) and "id" in c}

    if open_prs:
        _, _, foreign_prs = classify_open_prs_for_brakes(open_prs, next_cards, repo_root=repo_root)
        if foreign_prs:
            pr_nums = [str(p.get("number", "?")) for p in foreign_prs]
            return {
                "stop": True,
                "code": "OPEN_PR_EXISTS",
                "reason": f"检测到远端存在非当前待跑卡的未合 Open PR（#{', #'.join(pr_nums)}），已停机防止分支碰撞。",
                "details": {"openPrs": foreign_prs},
            }

    if last_receipt and last_receipt.get("status") in HUMAN_GATE_RECEIPT_STATUSES:
        return {
            "stop": True,
            "code": "HUMAN_GATE_REQUIRED",
            "reason": (
                f"卡片 {last_receipt.get('cardId')} 触发人工拍板（{last_receipt.get('status')}）："
                f"{last_receipt.get('blockedReason') or last_receipt.get('summary') or '需要维护者确认'}"
            ),
            "details": {
                "cardId": last_receipt.get("cardId"),
                "prNumber": last_receipt.get("prNumber"),
                "prUrl": last_receipt.get("prUrl"),
                "decisionsTsv": last_receipt.get("decisionsTsv"),
            },
        }

    if next_cards:
        gated = [c["id"] for c in next_cards if c.get("requiresHumanGate")]
        if gated:
            return {
                "stop": True,
                "code": "HUMAN_GATE_REQUIRED",
                "reason": f"下一张待执行卡片标记 requiresHumanGate=true（{', '.join(gated)}），等待人工确认。",
                "details": {"cardIds": gated},
            }

        merge_resume_set = allow_merge_resume_ids or set()
        exhausted_next = [
            c["id"]
            for c in next_cards
            if c["id"] not in merge_resume_set and card_attempts.get(c["id"], 0) >= max_attempts
        ]
        if exhausted_next:
            return {
                "stop": True,
                "code": "CARD_RETRY_EXHAUSTED",
                "reason": f"候选卡片已达重试上限（{', '.join(exhausted_next)}，上限 {max_attempts} 次），已停机。",
                "details": {"cardIds": exhausted_next, "maxAttemptsPerCard": max_attempts},
            }

    if last_receipt and last_receipt.get("status") in FAILED_RECEIPT_STATUSES:
        cid = str(last_receipt.get("cardId", ""))
        attempts = card_attempts.get(cid, 0)
        if attempts >= max_attempts:
            return {
                "stop": True,
                "code": "CARD_RETRY_EXHAUSTED",
                "reason": f"卡片 {cid} 已尝试 {attempts} 次仍未合入（上限 {max_attempts} 次），已停机。",
                "details": {
                    "cardId": cid,
                    "attempts": attempts,
                    "blockedReason": last_receipt.get("blockedReason"),
                    "prUrl": last_receipt.get("prUrl"),
                },
            }

    if last_receipt and isinstance(last_receipt.get("changedFiles"), list):
        cid = str(last_receipt.get("cardId", ""))
        card = cards_by_id.get(cid)
        if card is not None:
            drift_files = find_scope_drift_files(
                card,
                last_receipt["changedFiles"],
                manifest_doc_path=manifest.get("docPath"),
                manifest_path=manifest_path,
                repo_root=repo_root,
            )
            if drift_files:
                return {
                    "stop": True,
                    "code": "SCOPE_DRIFT_EXCEEDED",
                    "reason": (
                        f"卡片 {cid} 改动了不在 touchPaths 与白名单内的无关生产源码"
                        f"（{', '.join(drift_files)}），已拦截停机。"
                    ),
                    "details": {
                        "cardId": cid,
                        "driftFiles": drift_files,
                        "prNumber": last_receipt.get("prNumber"),
                        "prUrl": last_receipt.get("prUrl"),
                    },
                }

    if last_receipt and _is_int(last_receipt.get("cloudBundleBytes")) and last_receipt["cloudBundleBytes"] > 0:
        bundle_bytes = last_receipt["cloudBundleBytes"]
        headroom_bytes = CLOUD_BUNDLE_HARD_CAP_BYTES - bundle_bytes
        min_headroom_bytes = int(round(float(brakes["minCloudBundleHeadroomKiB"]) * 1024))
        if headroom_bytes < min_headroom_bytes:
            return {
                "stop": True,
                "code": "CLOUD_BUNDLE_HEADROOM_LOW",
                "reason": (
                    f"云产物余量不足：{headroom_bytes / 1024:.2f} KiB < 警戒线 "
                    f"{brakes['minCloudBundleHeadroomKiB']} KiB（当前 {bundle_bytes / 1024:.2f} KiB / {CLOUD_BUNDLE_HARD_CAP_BYTES // 1024} KiB）。"
                ),
                "details": {
                    "cloudBundleBytes": bundle_bytes,
                    "headroomBytes": headroom_bytes,
                    "minHeadroomBytes": min_headroom_bytes,
                },
            }

    has_remaining_required = any(
        c.get("mode") == "required" and c.get("status") == "todo"
        for c in manifest.get("cards", [])
        if isinstance(c, dict)
    )
    merged_receipts = [r for r in completed_receipts if r.get("status") == "merged"]
    streak_limit = int(brakes["maxConsecutiveNetLineGrowth"])
    growth_streak = compute_growth_streak(
        merged_receipts,
        cards_by_id,
        initial_streak=persisted_growth_streak,
    )
    if has_remaining_required and growth_streak >= streak_limit:
        tail = [
            r for r in merged_receipts[-streak_limit:] if _is_unexpected_growth(r, cards_by_id)
        ]
        detail_pairs = [f"{r.get('cardId')}(+{r.get('netProdLines')})" for r in tail]
        if persisted_growth_streak > 0 and len(detail_pairs) < streak_limit:
            detail_pairs.insert(0, f"历史连续+{persisted_growth_streak}")
        return {
            "stop": True,
            "code": "CONSECUTIVE_NET_LINE_GROWTH",
            "reason": f"连续 {streak_limit} 张已合入卡片净增生产代码（{', '.join(detail_pairs)}），触发防膨胀停机。",
            "details": {"cards": detail_pairs, "consecutiveNetLineGrowth": growth_streak},
        }

    if has_remaining_required and len(merged_receipts) >= max_cards:
        return {
            "stop": True,
            "code": "RUN_CARD_LIMIT_REACHED",
            "reason": f"本轮已完成 {len(merged_receipts)} 张必做卡，达到单轮上限 {max_cards}，正常收尾。",
            "details": {"mergedCount": len(merged_receipts), "maxCards": max_cards},
        }

    return {"stop": False, "code": None, "reason": "ok", "details": {}}


def record_wave_receipts(
    *,
    manifest: dict[str, Any],
    wave_receipts: list[dict[str, Any]],
    completed_receipts: list[dict[str, Any]],
    card_attempts: dict[str, int],
    tsv_path: Path,
    db_path: Path | None = None,
    persisted_growth_streak: int = 0,
    max_cards_override: int | None = None,
    manifest_path: str | None = None,
    repo_root: Path | None = None,
) -> dict[str, Any]:
    cards_by_id = {c["id"]: c for c in manifest.get("cards", []) if isinstance(c, dict) and "id" in c}
    first_brake: dict[str, Any] = {"stop": False, "code": None, "reason": "ok", "details": {}}
    for receipt in wave_receipts:
        row = {
            "timestampUtc": _utc_now_iso(),
            "blueprintId": manifest["blueprintId"],
            "cardId": receipt.get("cardId"),
            "attempt": card_attempts.get(str(receipt.get("cardId", "")), 1),
            "status": receipt.get("status"),
            "prNumber": receipt.get("prNumber"),
            "prUrl": receipt.get("prUrl"),
            "mergedSha": receipt.get("mergedSha"),
            "netProdLines": receipt.get("netProdLines"),
            "cloudBundleBytes": receipt.get("cloudBundleBytes"),
            "blockedReason": receipt.get("blockedReason"),
        }
        completed_receipts.append(receipt)
        if receipt.get("status") == "merged":
            card_obj = cards_by_id.get(str(receipt.get("cardId", "")))
            if card_obj is not None:
                card_obj["status"] = "done"
        current_streak = compute_growth_streak(
            completed_receipts,
            cards_by_id,
            initial_streak=persisted_growth_streak,
        )
        if db_path is not None:
            save_run_event(
                db_path,
                manifest["blueprintId"],
                row,
                consecutive_net_line_growth=current_streak,
            )
        append_run_tsv(tsv_path, row)
        current_brake = evaluate_brakes(
            manifest=manifest,
            open_prs=[],
            completed_receipts=completed_receipts,
            card_attempts=card_attempts,
            last_receipt=receipt,
            max_cards_override=max_cards_override,
            manifest_path=manifest_path,
            persisted_growth_streak=persisted_growth_streak,
            repo_root=repo_root,
        )
        if not first_brake["stop"] and current_brake["stop"]:
            first_brake = current_brake
    return first_brake


def resolve_merge_command(merge_mode: str, is_cloud_devbox: bool) -> str:
    if merge_mode == "cloud":
        return "./scripts/with-node.sh npm run pr:merge:cloud -- <pr>"
    return "./scripts/with-node.sh npm run pr:merge -- <pr>"


def _render_profile_workflow_line(profile: str) -> str:
    if profile == "light":
        return (
            "卡片分级：`light`（轻量模式）— 跳过重复 `/architect` 与重型 `/interrogate`，"
            "直接按边界硬约束完成最小实现；迭代期使用 `verify:fast`，提交前只跑 1 次全量 14 道 `verify` 与远端 DeepSeek 复核。"
        )
    if profile == "heavy":
        return (
            "卡片分级：`heavy`（高危重型模式）— 保留全套 `/architect` 跨边界设计与 `/interrogate` 对抗复核及对应形式化验证；"
            "迭代期使用 `verify:fast`，提交前只跑 1 次全量 14 道 `verify` 与远端 DeepSeek 复核。"
        )
    return (
        "卡片分级：`standard`（标准模式）— 跨边界改动按需做轻量设计核对，避免重复铺陈；"
        "迭代期使用 `verify:fast`，提交前只跑 1 次全量 14 道 `verify` 与远端 DeepSeek 复核。"
    )


def render_card_prompt(
    card: dict[str, Any],
    manifest: dict[str, Any],
    *,
    manifest_path: str,
    base_sha: str,
    is_cloud_devbox: bool = False,
    resume_pr: dict[str, Any] | None = None,
    resume_reason: str | None = None,
    runtime_mode: str = "workflow",
    worktree_path: str | None = None,
) -> str:
    merge_cmd = resolve_merge_command(manifest["mergeMode"], is_cloud_devbox)
    profile = get_card_profile(card)
    formal_skills = ", ".join(
        f".agents/skills/verify-{m}-formal/SKILL.md" for m in card["formalModels"]
    )
    formal_section = (
        f"受影响形式化模型：{', '.join(card['formalModels'])}（改动涉及覆盖源码或模型时按对应技能 {formal_skills} 跑通 `npm run formal:<slug>`，合入统一走默认 Squash）。"
        if card["formalModels"]
        else "形式化模型：默认无；全仓 `check:formal-drift`（SANY + AST 侧车漂移守卫）仍须全绿。"
    )
    review_line = (
        "统一审查路径：等待远端 3 项 Verify + 远端 DeepSeek 0 introduced blocker 后直接用下方 pr:merge 命令合入（本机 macOS 的 `pr:merge` 会在远端全绿后自动探测 `agy usage --json` 三档 Claude 配额并按档位跑 1 次 `claude-sonnet-5-5` `medium` 复核，修代码迭代期勿提前手跑 `review:ai` 以免消耗配额；云端 Devbox 自动保持单 DeepSeek）。"
    )
    tests_str = "\n".join(f"  - {t}" for t in card["localTests"])
    tests_cli = " ".join(card["localTests"])
    paths_str = "\n".join(f"  - {p}" for p in card["touchPaths"])
    ref_files = card.get("referenceFiles") or []
    ref_section = (
        "\n- 只读参考文件（仅供对齐风格与既有约定，严禁修改）：\n"
        + "\n".join(f"  - {r}" for r in ref_files)
        if ref_files
        else ""
    )
    is_cloud_cli = runtime_mode == "cloud_cli"
    if resume_pr is not None:
        pr_num = resume_pr.get("number")
        pr_url = resume_pr.get("url") or ""
        reason_line = f"（原因：{resume_reason}）" if resume_reason else ""
        branch_step = (
            f"1. **续接已有 Open PR #{pr_num}**{reason_line}（{pr_url}），切勿重置丢弃已有提交：\n"
            f"   `git fetch origin main {card['branch']} && ([ -f .git ] && git checkout -f -B {card['branch']} origin/{card['branch']} && git clean -fd || git checkout -B {card['branch']} origin/{card['branch']})`\n"
            f"   基准 SHA 参考：`{base_sha}`（先查看 PR #{pr_num} 失败日志与审查评论，最小改动修复并推回同分支）。"
        )
    else:
        branch_step = (
            f"1. 先同步远端主干并切目标分支（在链接工作树内自动清理继承自父目录的未跟踪文件）：\n"
            f"   `git fetch origin main && ([ -f .git ] && git checkout -f -B {card['branch']} origin/main && git clean -fd || git checkout -B {card['branch']} origin/main)`\n"
            f"   基准 SHA 参考：`{base_sha}`（若远端已前进以最新 `origin/main` 为准）。"
        )

    if is_cloud_cli:
        merge_cmd = f"{merge_cmd} --auto-update-behind"
        opening_line = (
            f"先调用 `lookup_skill(\"poteto-mode\")` 并按 `/poteto-mode` 执行蓝图卡片 {card['id']}（{card['title']}），并在验收通过后直接完成合入。"
        )
        wt_hint = f"独立 git worktree 目录 `{worktree_path}`" if worktree_path else "当前独立 git worktree"
        isolation_header = (
            f"重要前置与隔离约束（你运行在 {wt_hint} 中，严禁修改主仓根目录文件或切主仓分支；所有文件编辑与命令 `Cwd` 必须在该 worktree 目录内执行）："
        )
        conflict_note = (
            "\n- 并行波次冲突处理：若兄弟卡先合入导致本 PR 落后（`behind`），`pr:merge --auto-update-behind` 会自动触发 update-branch、等远端 CI 与 DeepSeek 复评后合入；若遇合并冲突（`dirty`），请执行 `git fetch origin main && git merge origin/main`（禁止对已有评审评论的分支强推重写历史），解决冲突后重跑 `./scripts/with-node.sh npm run verify`（长任务设 `NotificationTimeoutSeconds: 900`）并 `git push` 再重试合入。"
        )
        false_positive_return = (
            "先在 PR 评论贴出 `decisions.tsv` 反证，再在最终回执 JSON 中返回 `status: \"needs_human_merge\"`、`prNumber`、`prUrl`、`decisionsTsv` 与 `blockedReason`。"
        )
        receipt_footer = (
            "最终回复末尾必须输出唯一一个 ```json ... ``` 代码块（符合 `CARD_RECEIPT_SCHEMA`，不含注释与多余字段，"
            f"`cardId: \"{card['id']}\"`，`status` 仅取 `merged`/`needs_human_merge`/`needs_human_decision`/`failed`，"
            "准确填报实测 `prNumber`/`prUrl`/`headSha`/`mergedSha`/`netProdLines`/`cloudBundleBytes`/`blockedReason`/`decisionsTsv` 与简短中文 `summary`），"
            "供主会话直接传入 `scripts/blueprint/cli.py record` 核验落盘。"
        )
    else:
        conflict_note = ""
        opening_line = (
            f"先读取 `~/.gemini/config/plugins/pstack/skills/poteto-mode/SKILL.md` 并按 `/poteto-mode` 执行蓝图卡片 {card['id']}（{card['title']}），并在验收通过后直接完成合入。"
        )
        isolation_header = "重要前置与隔离约束（你运行在临时 share 工作区，退出后会被自动删除）："
        false_positive_return = (
            "先在 PR 评论贴出 `decisions.tsv` 反证，再通过 `finish` 返回 `status: \"needs_human_merge\"`、`prNumber`、`prUrl`、`decisionsTsv` 与 `blockedReason`。"
        )
        receipt_footer = (
            f"最终必须调用 `finish` 工具返回符合 schema 的 JSON 回执（`cardId: \"{card['id']}\"`，准确填报实测 `prNumber`/`prUrl`/`headSha`/`mergedSha`/`netProdLines`/`cloudBundleBytes` 与简短中文 `summary`）。"
        )

    return f"""{opening_line}

{isolation_header}
{branch_step}
2. 先确认隔离工作区依赖就绪：
   - 云端 Devbox：`./scripts/with-node.sh npm run bootstrap:cloud:check`（缺项跑 `bootstrap:cloud`）。
   - 本机 macOS：检查 `node_modules` 与 `.tools/formal/tla2tools.jar`；缺 `node_modules` 时执行 `./scripts/with-node.sh pnpm install --prefer-offline --frozen-lockfile && ./scripts/with-node.sh npm run link:workspaces`；缺 `.tools/formal/tla2tools.jar` 且主仓已有时执行 `MAIN_REPO=$(dirname "$(git rev-parse --git-common-dir)") && [ -d "$MAIN_REPO/.tools/formal" ] && mkdir -p .tools && ln -sfn "$MAIN_REPO/.tools/formal" .tools/formal`。
3. **防丢码检查点与退出前必推送**：首次跑通本地 `npm run verify` 后，必须**立刻** `git commit`、`git push -u origin {card['branch']}` 并创建 Draft PR 落盘远端检查点，然后再启动 `/interrogate` 对抗挑刺、追加修复提交并转 Ready 合入；无论成功合入、遇到审核误报、还是失败，只要产生了有效提交，结束前必须 `git push -u origin {card['branch']}` 并保持 GitHub PR 存在（严禁把改动一直留在未提交临时工作区）。

任务范围与边界硬约束：
- 规范来源：{card['specRef']}
- 验收要点：{card['acceptanceSummary']}
- 允许改动的生产源码路径（touchPaths）：
{paths_str}{ref_section}
- 必跑局测：
{tests_str}
- {formal_section}
- 边界硬约束：仅允许改动本卡 touchPaths 及直接关联测试/契约/文档，严禁为凑行数或腾包体修改无关文件；如实上报净行数与包体，由外层刹车决定是否单开瘦身卡。

状态同步要求（必须在同一个 PR 内更新）：
1. 更新 `{manifest['docPath']}` 对应卡片验收记录与实测数据（若属分角色子卡，未完总卡前保留总框未勾）。
2. 更新 `{manifest_path}` 中 `id == "{card['id']}"` 的条目：`status: "done"`，并写入实测 `netProdLines` 与 `cloudBundleBytes`（若有云产物变化；未改则写本次实测值或省略 `null`）。

验证、审查与合入：
- {_render_profile_workflow_line(profile)}
- 迭代期快检：改码与修测期间优先使用 `./scripts/with-node.sh npm run verify:fast -- {tests_cli}` 快速闭环；最终提交前只跑 1 次全量 `./scripts/with-node.sh npm run verify`（14 道门禁），并跑通 `./scripts/with-node.sh npm run build:cloud` 与 `./scripts/with-node.sh npm run smoke:cloud`。
- 创建或查询 PR 时统一运行 `./scripts/with-node.sh gh ...`（自动优先 `$WXTZ_GH_BIN` 或 `$HOME/.local/node/bin/gh`，避免本机插件 shim 触发 TLS 证书报错）。
- {review_line}
- 全部通过后执行 `{merge_cmd}` 合入 `main`（默认 Squash and merge，严禁跳过门禁或使用 `--admin`）。{conflict_note}
- 如核实为远端 DeepSeek 分片盲区误报导致 `pr:merge` fail-closed：严禁放水绕过，{false_positive_return}

{receipt_footer}"""


def render_merge_owned_pr_prompt(
    card: dict[str, Any],
    manifest: dict[str, Any],
    pr: dict[str, Any],
    *,
    is_cloud_devbox: bool = False,
    runtime_mode: str = "workflow",
) -> str:
    pr_num = pr.get("number")
    merge_cmd = resolve_merge_command(manifest["mergeMode"], is_cloud_devbox).replace("<pr>", str(pr_num))
    if runtime_mode == "cloud_cli":
        merge_cmd = f"{merge_cmd} --auto-update-behind"
        step2 = (
            f"2. 如合入成功，运行 `./scripts/with-node.sh gh pr view {pr_num} --json state,url,headRefOid,mergeCommit` 读取真实 `mergedSha`/`headSha`/`url`，"
            f"并用 `git fetch origin main && git diff --numstat <base>..<head>`（排除测试与文档）或 `gh pr diff {pr_num}` 估算并填入真实整数 `netProdLines`（若无法获取可省略），"
            f"在回复末尾输出唯一一个 ```json ... ``` 回执块（`cardId: \"{card['id']}\"`、`status: \"merged\"`、`prNumber: {pr_num}` 及上述实测字段与中文 `summary`）。"
        )
        step3 = (
            "3. 如 `pr:merge` 拒绝（fail-closed），不要绕过，输出 `status: \"needs_human_merge\"` 或 `\"failed\"` 的 JSON 回执块并写清真实 `blockedReason`。"
        )
    else:
        step2 = (
            f"2. 如合入成功，运行 `./scripts/with-node.sh gh pr view {pr_num} --json state,url,headRefOid,mergeCommit` 读取真实 `mergedSha`/`headSha`/`url`，立刻调用 `finish` 返回 `status: \"merged\"`。"
        )
        step3 = (
            "3. 如 `pr:merge` 拒绝（fail-closed），不要绕过，调用 `finish` 返回 `status: \"needs_human_merge\"` 或 `\"failed\"` 并写清真实报错。"
        )
    return f"""蓝图卡片 {card['id']} 的自有分支 Open PR #{pr_num}（`{card['branch']}`）经预检确认远端门禁与审查已全绿。
禁止修改任何代码或创建新分支，直接执行幂等收尾：
1. 运行 `{merge_cmd}` 完成合入（严禁跳过门禁或使用 `--admin`）。
{step2}
{step3}"""


def _sanitize_tsv_cell(value: Any) -> str:
    if value is None:
        return ""
    return str(value).replace("\t", " ").replace("\r", " ").replace("\n", " ").strip()


def append_run_tsv(tsv_path: Path, row: dict[str, Any]) -> None:
    tsv_path.parent.mkdir(parents=True, exist_ok=True)
    write_header = not tsv_path.exists() or tsv_path.stat().st_size == 0
    ts = row.get("timestampUtc") or datetime.now(timezone.utc).isoformat(timespec="seconds")
    values = [
        _sanitize_tsv_cell(ts if col == "timestampUtc" else row.get(col))
        for col in TSV_COLUMNS
    ]
    with tsv_path.open("a", encoding="utf-8") as fh:
        if write_header:
            fh.write("\t".join(TSV_COLUMNS) + "\n")
        fh.write("\t".join(values) + "\n")


def compute_progress(manifest: dict[str, Any]) -> tuple[int, int]:
    required = [c for c in manifest["cards"] if c["mode"] == "required"]
    done = sum(1 for c in required if c["status"] == "done")
    return done, len(required)


def format_ketchup_summary(
    manifest: dict[str, Any],
    completed_receipts: list[dict[str, Any]],
    brake: dict[str, Any],
    *,
    dry_run: bool = False,
    next_wave: list[dict[str, Any]] | None = None,
) -> str:
    done_count, total_required = compute_progress(manifest)
    pct = (done_count / total_required * 100.0) if total_required > 0 else 100.0
    mode_tag = "干跑预检（零写入）" if dry_run else "自动推进"
    lines = [
        f"## 蓝图流水线汇总：{manifest['blueprintId']}（{mode_tag}）",
        f"- 清单进度：{done_count} / {total_required}（{pct:.1f}%）",
    ]

    merged = [r for r in completed_receipts if r.get("status") == "merged"]
    if merged:
        lines.append(f"- 本轮已合入（{len(merged)}）：")
        for r in merged:
            bundle = (
                f"{r['cloudBundleBytes'] / 1024:.2f} KiB"
                if _is_int(r.get("cloudBundleBytes")) and r["cloudBundleBytes"] > 0
                else "未报"
            )
            delta = (
                f"{r['netProdLines']:+d} 行"
                if _is_int(r.get("netProdLines"))
                else "未报"
            )
            lines.append(
                f"  - {r.get('cardId')} · PR #{r.get('prNumber')} · `{str(r.get('mergedSha') or '')[:7]}` · 净行数 {delta} · 云产物 {bundle}"
            )
    else:
        lines.append("- 本轮已合入：无")

    if brake.get("stop"):
        lines.append(f"- 停止原因：`{brake.get('code')}` — {brake.get('reason')}")
        details = brake.get("details") or {}
        if details.get("prUrl"):
            lines.append(f"- 相关 PR：{details['prUrl']}")
        if details.get("driftFiles"):
            lines.append(f"- 越界文件：{', '.join(details['driftFiles'])}")
        if details.get("decisionsTsv"):
            lines.append(f"- 审查反证：`{details['decisionsTsv']}`")
    elif dry_run:
        if next_wave:
            lines.append(f"- 预检结论：未触发刹车线，下一波就绪卡：{', '.join(c['id'] for c in next_wave)}")
        elif done_count == total_required:
            lines.append("- 预检结论：所有必做卡已完成。")
        else:
            lines.append("- 预检结论：当前无可执行就绪卡（请检查前置依赖或筛选条件）。")
    elif done_count == total_required:
        lines.append("- 停止原因：待做必做卡已全部清零。")
    else:
        lines.append("- 停止原因：当前无可执行就绪卡（可能被前置依赖或筛选条件阻塞）。")
    return "\n".join(lines)


def _cli_main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Blueprint planner utilities")
    parser.add_argument(
        "--dump-formal-coverage",
        action="store_true",
        help="Dump formal model file coverage map derived from scripts/formal/check-*.mjs",
    )
    parser.add_argument(
        "--repo-root",
        default=None,
        help="Repository root directory (defaults to current working directory)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit JSON output",
    )
    args = parser.parse_args(argv)
    if args.dump_formal_coverage and args.json:
        root = Path(args.repo_root).resolve() if args.repo_root else Path.cwd().resolve()
        coverage = discover_formal_model_coverage(root, include_empty=True)
        payload = {slug: sorted(files) for slug, files in sorted(coverage.items())}
        print(json.dumps(payload, indent=2))
        return 0
    parser.error("Usage: planner.py --dump-formal-coverage --json [--repo-root <dir>]")
    return 2


if __name__ == "__main__":
    raise SystemExit(_cli_main())
