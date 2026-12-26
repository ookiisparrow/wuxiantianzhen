from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any

CLOUD_BUNDLE_HARD_CAP_BYTES = 1536 * 1024
DEFAULT_BRAKES: dict[str, int | float] = {
    "minCloudBundleHeadroomKiB": 15,
    "maxConsecutiveNetLineGrowth": 2,
    "maxAttemptsPerCard": 2,
    "maxCardsPerRun": 5,
    "maxWallSeconds": 14400,
    "maxTotalTokens": 30000000,
}

VALID_MERGE_MODES = frozenset({"auto", "local", "cloud"})
VALID_MODES = frozenset({"required", "optional"})
VALID_STATUSES = frozenset({"todo", "done", "deferred", "blocked"})
HUMAN_GATE_RECEIPT_STATUSES = frozenset({"needs_human_merge", "needs_human_decision"})
FAILED_RECEIPT_STATUSES = frozenset({"failed", "error"})
BLUEPRINT_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
SHA_RE = re.compile(r"^[0-9a-f]{7,40}$")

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
                    "headRefName": {"type": "string"},
                },
            },
        },
        "manifestJson": {"type": ["string", "null"]},
    },
    "additionalProperties": False,
}

VERIFY_MERGE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "required": ["verified", "prState", "originMainSha", "reason"],
    "properties": {
        "verified": {"type": "boolean"},
        "prState": {"type": "string"},
        "mergeCommitSha": {"type": ["string", "null"]},
        "originMainSha": {"type": "string"},
        "reason": {"type": "string"},
    },
    "additionalProperties": False,
}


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
    if value.startswith("/"):
        return False
    parts = PurePosixPath(value).parts
    return bool(parts) and ".." not in parts


def load_manifest(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError(f"Manifest must be a JSON object: {path}")
    return data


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
        if not isinstance(card.get("requiresHumanGate"), bool):
            errors.append(f"{prefix}.requiresHumanGate must be a boolean")

        deps = card.get("dependsOn")
        if not _is_str_list(deps, allow_empty=True):
            errors.append(f"{prefix}.dependsOn must be a string array")
        else:
            deps_by_id[cid] = list(deps)

        if not _is_str_list(card.get("touchPaths"), allow_empty=False):
            errors.append(f"{prefix}.touchPaths must be a non-empty string array")
        if not _is_str_list(card.get("formalModels"), allow_empty=True):
            errors.append(f"{prefix}.formalModels must be a string array")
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
    return tuple(part for part in PurePosixPath(raw_path.strip()).parts if part not in ("", "."))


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
        if all(status_by_id.get(dep) == "done" for dep in card["dependsOn"]):
            candidates.append(card)

    if not candidates or max_parallel == 1:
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
) -> dict[str, Any]:
    brakes = {**DEFAULT_BRAKES, **(manifest.get("brakes") or {})}
    max_cards = max_cards_override if max_cards_override is not None else int(brakes["maxCardsPerRun"])

    if open_prs:
        pr_nums = [str(p.get("number", "?")) for p in open_prs]
        return {
            "stop": True,
            "code": "OPEN_PR_EXISTS",
            "reason": f"检测到远端存在未合 Open PR（#{', #'.join(pr_nums)}），已停机防止分支碰撞。",
            "details": {"openPrs": open_prs},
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

    if last_receipt and last_receipt.get("status") in FAILED_RECEIPT_STATUSES:
        cid = str(last_receipt.get("cardId", ""))
        attempts = card_attempts.get(cid, 0)
        if attempts >= int(brakes["maxAttemptsPerCard"]):
            return {
                "stop": True,
                "code": "CARD_RETRY_EXHAUSTED",
                "reason": f"卡片 {cid} 已尝试 {attempts} 次仍未合入（上限 {brakes['maxAttemptsPerCard']} 次），已停机。",
                "details": {
                    "cardId": cid,
                    "attempts": attempts,
                    "blockedReason": last_receipt.get("blockedReason"),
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
                    f"{brakes['minCloudBundleHeadroomKiB']} KiB（当前 {bundle_bytes / 1024:.2f} KiB / 1536 KiB）。"
                ),
                "details": {
                    "cloudBundleBytes": bundle_bytes,
                    "headroomBytes": headroom_bytes,
                    "minHeadroomBytes": min_headroom_bytes,
                },
            }

    merged_receipts = [r for r in completed_receipts if r.get("status") == "merged"]
    streak_limit = int(brakes["maxConsecutiveNetLineGrowth"])
    if len(merged_receipts) >= streak_limit:
        tail = merged_receipts[-streak_limit:]
        if all(_is_int(r.get("netProdLines")) and r["netProdLines"] > 0 for r in tail):
            detail_pairs = [f"{r.get('cardId')}(+{r.get('netProdLines')})" for r in tail]
            return {
                "stop": True,
                "code": "CONSECUTIVE_NET_LINE_GROWTH",
                "reason": f"连续 {streak_limit} 张已合入卡片净增生产代码（{', '.join(detail_pairs)}），触发防膨胀停机。",
                "details": {"cards": detail_pairs},
            }

    if len(merged_receipts) >= max_cards:
        return {
            "stop": True,
            "code": "RUN_CARD_LIMIT_REACHED",
            "reason": f"本轮已完成 {len(merged_receipts)} 张必做卡，达到单轮上限 {max_cards}，正常收尾。",
            "details": {"mergedCount": len(merged_receipts), "maxCards": max_cards},
        }

    return {"stop": False, "code": None, "reason": "ok", "details": {}}


def resolve_merge_command(merge_mode: str, is_cloud_devbox: bool) -> str:
    if merge_mode == "cloud":
        return "./scripts/with-node.sh npm run pr:merge:cloud -- <pr>"
    if merge_mode == "local":
        return "./scripts/with-node.sh npm run pr:merge -- <pr>"
    if is_cloud_devbox:
        return "./scripts/with-node.sh npm run pr:merge:cloud -- <pr>"
    return "./scripts/with-node.sh npm run pr:merge -- <pr>"


def render_card_prompt(
    card: dict[str, Any],
    manifest: dict[str, Any],
    *,
    manifest_path: str,
    base_sha: str,
    is_cloud_devbox: bool = False,
    last_bundle_bytes: int | None = None,
) -> str:
    merge_cmd = resolve_merge_command(manifest["mergeMode"], is_cloud_devbox)
    bundle_line = (
        f"上一张实测云产物：{last_bundle_bytes / 1024:.2f} KiB / 1536 KiB（余量 {(CLOUD_BUNDLE_HARD_CAP_BYTES - last_bundle_bytes) / 1024:.2f} KiB）"
        if _is_int(last_bundle_bytes) and last_bundle_bytes > 0
        else "云产物硬上限：1536 KiB（构建后记录实测字节与余量）"
    )
    formal_skills = ", ".join(
        f".agents/skills/verify-{m}-formal/SKILL.md" for m in card["formalModels"]
    )
    formal_section = (
        f"受影响形式化模型：{', '.join(card['formalModels'])}（改动涉及覆盖源码时按对应技能 {formal_skills} 跑通，推进 SYNC_COMMIT 时合入必用 --merge）。"
        if card["formalModels"]
        else "形式化模型：默认无；如触及监控文件或 Tier-2 壳层，仍须跑通 ./scripts/with-node.sh npm run check:formal-drift。"
    )
    review_line = (
        "云端 Devbox 审查路径：跳过本地 Claude 审查，等待远端 3 项 Verify + DeepSeek 0 introduced blocker 后用下方 pr:merge:cloud 命令合入。"
        if (manifest["mergeMode"] == "cloud" or (manifest["mergeMode"] == "auto" and is_cloud_devbox))
        else "本机审查路径：运行 `./scripts/with-node.sh npm run review:ai -- --base origin/main --model claude-sonnet-5-5 --no-fallback`，并等待远端 3 项 Verify + DeepSeek 0 introduced blocker。"
    )
    tests_str = "\n".join(f"  - {t}" for t in card["localTests"])
    paths_str = "\n".join(f"  - {p}" for p in card["touchPaths"])

    return f"""/poteto-mode 执行蓝图卡片 {card['id']}（{card['title']}），并在验收通过后直接完成合入。

重要前置与隔离约束（你运行在临时 share 工作区，退出后会被自动删除）：
1. 先同步远端主干并切目标分支：
   `git fetch origin main && git checkout -B {card['branch']} origin/main`
   基准 SHA 参考：`{base_sha}`（若远端已前进以最新 `origin/main` 为准）。
2. 先确认隔离工作区依赖就绪：
   - 云端 Devbox：`./scripts/with-node.sh npm run bootstrap:cloud:check`（缺项跑 `bootstrap:cloud`）。
   - 本机 macOS：检查 `node_modules` 与 `.tools/formal/tla2tools.jar`；缺 `node_modules` 时执行 `./scripts/with-node.sh pnpm install --frozen-lockfile && ./scripts/with-node.sh npm run link:workspaces`。
3. **退出前必推送**：无论成功合入、遇到审核误报、还是失败，只要产生了有效提交，结束前必须 `git push -u origin {card['branch']}` 并保持 GitHub PR 存在（禁止丢代码在临时工作区）。

任务范围与验收标准：
- 规范来源：{card['specRef']}
- 验收要点：{card['acceptanceSummary']}
- 建议关注路径：
{paths_str}
- 必跑局测：
{tests_str}
- {formal_section}
- 防膨胀纪律（docs/08 §2.3）：先减后加、收口重复逻辑，目标生产代码净行数 <= 0 且不显著抬高包体；{bundle_line}。

状态同步要求（必须在同一个 PR 内更新）：
1. 更新 `{manifest['docPath']}` 对应卡片验收记录与实测数据（若属分角色子卡，未完总卡前保留总框未勾）。
2. 更新 `{manifest_path}` 中 `id == "{card['id']}"` 的条目：`status: "done"`，并写入实测 `netProdLines` 与 `cloudBundleBytes`（若有云产物变化；未改则写本次实测值或省略 `null`）。

验证、双审与合入：
- 跑完 `/architect`（跨边界改动）、最小实现、`/interrogate` 复核。
- 跑通 `./scripts/with-node.sh npm run verify`（12 道门禁）、`./scripts/with-node.sh npm run build:cloud`、`./scripts/with-node.sh npm run smoke:cloud`、`./scripts/with-node.sh npm run check:formal-drift`。
- {review_line}
- 全部通过后执行 `{merge_cmd}` 合入 `main`（推进 `SYNC_COMMIT` 时严禁 Squash）。
- 如核实为远端 DeepSeek 分片盲区误报导致 `pr:merge` fail-closed：严禁放水绕过，先在 PR 评论贴出 `decisions.tsv` 反证，再通过 `finish` 返回 `status: "needs_human_merge"`、`prNumber`、`prUrl`、`decisionsTsv` 与 `blockedReason`。

最终必须调用 `finish` 工具返回符合 schema 的 JSON 回执（`cardId: "{card['id']}"`，准确填报实测 `prNumber`/`prUrl`/`headSha`/`mergedSha`/`netProdLines`/`cloudBundleBytes` 与简短中文 `summary`）。"""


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
