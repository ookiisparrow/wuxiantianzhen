from __future__ import annotations

import asyncio
import copy
import inspect
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import planner  # noqa: E402


def _make_card(
    cid: str,
    *,
    depends_on: list[str] | None = None,
    touch_paths: list[str] | None = None,
    formal_models: list[str] | None = None,
    mode: str = "required",
    status: str = "todo",
    requires_human_gate: bool = False,
    profile: str | None = None,
    allow_net_growth: bool | None = None,
    reference_files: list[str] | None = None,
) -> dict[str, Any]:
    card: dict[str, Any] = {
        "id": cid,
        "title": f"Task {cid}",
        "mode": mode,
        "status": status,
        "dependsOn": list(depends_on or []),
        "touchPaths": list(touch_paths or [f"packages/cloud/src/services/{cid.lower()}.ts"]),
        "formalModels": list(formal_models or []),
        "localTests": ["packages/cloud/src/__tests__/router_and_security.test.ts"],
        "branch": f"refactor/{cid.lower()}",
        "requiresHumanGate": requires_human_gate,
        "specRef": f"docs/08-模块解耦与局部开发长期蓝图.md #{cid}",
        "acceptanceSummary": f"Complete {cid}",
    }
    if profile is not None:
        card["profile"] = profile
    if allow_net_growth is not None:
        card["allowNetGrowth"] = allow_net_growth
    if reference_files is not None:
        card["referenceFiles"] = list(reference_files)
    return card


def _make_manifest(cards: list[dict[str, Any]], brakes: dict[str, Any] | None = None) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "blueprintId": "test-bp",
        "docPath": "docs/08-模块解耦与局部开发长期蓝图.md",
        "mergeMode": "auto",
        "brakes": {
            "minCloudBundleHeadroomKiB": 15,
            "maxConsecutiveNetLineGrowth": 2,
            "maxAttemptsPerCard": 2,
            "maxCardsPerRun": 5,
            "maxWallSeconds": 14400,
            "maxTotalTokens": 150000000,
            **(brakes or {}),
        },
        "cards": cards,
    }


def _load_workflow_namespace(
    *,
    repo_root: Path,
    agent_fn: Any,
    with_budget_fn: Any,
    budget_exc_cls: type[Exception],
    tokens_fn: Any,
) -> dict[str, Any]:
    src = (SCRIPT_DIR / "run_blueprint_workflow.py").read_text(encoding="utf-8")
    marker = "\nresult = await main()\n"
    idx = src.find(marker)
    assert idx != -1, "Expected top-level await entrypoint in run_blueprint_workflow.py"
    module_src = src[:idx]

    async def _parallel(items: list[Any], fn: Any) -> list[Any]:
        return list(await asyncio.gather(*(fn(item) for item in items)))

    ns: dict[str, Any] = {
        "__name__": "run_blueprint_workflow_test",
        "args": {},
        "WORKSPACES": (str(repo_root),),
        "agent": agent_fn,
        "parallel": _parallel,
        "phase": lambda _name: None,
        "log": lambda *_a, **_kw: None,
        "tokens_used": tokens_fn,
        "with_budget": with_budget_fn,
        "BudgetExceeded": budget_exc_cls,
    }
    exec(compile(module_src, str(SCRIPT_DIR / "run_blueprint_workflow.py"), "exec"), ns)
    ns["_REPO_ROOT"] = repo_root
    return ns


class TestValidateManifest(unittest.TestCase):
    def test_valid_manifest_passes(self) -> None:
        m = _make_manifest([
            _make_card("A", profile="light", allow_net_growth=True),
            _make_card("B", depends_on=["A"], profile="heavy"),
        ])
        self.assertEqual(planner.validate_manifest(m), [])

    def test_real_bp08_tail_manifest_valid_and_synced(self) -> None:
        manifest_path = REPO_ROOT / "docs" / "blueprints" / "bp-08-tail.manifest.json"
        m = planner.load_manifest(manifest_path)
        self.assertEqual(planner.validate_manifest(m, repo_root=REPO_ROOT), [])

        by_id = {c["id"]: c for c in m["cards"]}
        self.assertEqual(by_id["PR-20a"]["status"], "done")
        self.assertEqual(by_id["PR-20b"]["status"], "done")
        self.assertEqual(by_id["PR-20b"]["prNumber"], 111)
        self.assertEqual(by_id["PR-20c"]["status"], "done")
        self.assertEqual(by_id["PR-20c"]["prNumber"], 113)
        self.assertEqual(by_id["PR-20d"]["profile"], "standard")
        self.assertIn(by_id["PR-14"]["profile"], ("light", "standard"))
        self.assertEqual(by_id["PR-15"]["profile"], "heavy")
        self.assertEqual(by_id["PR-16b"]["profile"], "heavy")
        self.assertEqual(by_id["PR-17"]["profile"], "heavy")
        self.assertEqual(by_id["PR-03"]["status"], "done")

        status_by_id = {c["id"]: c["status"] for c in m["cards"]}
        expected_next = next(
            (
                [c["id"]]
                for c in m["cards"]
                if c["mode"] == "required"
                and c["status"] == "todo"
                and all(status_by_id.get(dep) == "done" for dep in c["dependsOn"])
            ),
            [],
        )
        next_wave = planner.select_next_wave(m)
        self.assertEqual([c["id"] for c in next_wave], expected_next)

    def test_rejects_bad_profile_allow_net_growth_and_reference_files(self) -> None:
        m = _make_manifest([
            _make_card(
                "A",
                profile="turbo",
                allow_net_growth="yes",  # type: ignore[arg-type]
                reference_files=["../escape.ts", "packages/cloud/src/does-not-exist.ts"],
            )
        ])
        errs = planner.validate_manifest(m, repo_root=REPO_ROOT)
        self.assertTrue(any(".profile" in e for e in errs))
        self.assertTrue(any(".allowNetGrowth" in e for e in errs))
        self.assertTrue(any(".referenceFiles contains unsafe path" in e for e in errs))
        self.assertTrue(any(".referenceFiles path missing" in e for e in errs))

    def test_profile_budgets_calibrated(self) -> None:
        self.assertEqual(
            planner.resolve_card_budget(_make_card("L", profile="light")),
            {"maxTokens": 20_000_000, "maxSeconds": 1800},
        )
        self.assertEqual(
            planner.resolve_card_budget(_make_card("S")),
            {"maxTokens": 35_000_000, "maxSeconds": 3600},
        )
        self.assertEqual(
            planner.resolve_card_budget(_make_card("H", profile="heavy")),
            {"maxTokens": 50_000_000, "maxSeconds": 5400},
        )

    def test_rejects_bad_schema_version_and_bool_numbers(self) -> None:
        m = _make_manifest([_make_card("A")])
        m["schemaVersion"] = True
        m["brakes"]["maxCardsPerRun"] = True
        m["brakes"]["minCloudBundleHeadroomKiB"] = False
        errs = planner.validate_manifest(m)
        self.assertTrue(any("schemaVersion" in e for e in errs))
        self.assertTrue(any("maxCardsPerRun" in e for e in errs))
        self.assertTrue(any("minCloudBundleHeadroomKiB" in e for e in errs))

    def test_rejects_duplicate_ids_and_unknown_dependency(self) -> None:
        m = _make_manifest([_make_card("A"), _make_card("A"), _make_card("B", depends_on=["NOPE"])])
        errs = planner.validate_manifest(m)
        self.assertTrue(any("duplicate card id: A" in e for e in errs))
        self.assertTrue(any("unknown card id: NOPE" in e for e in errs))

    def test_rejects_two_and_three_node_cycles(self) -> None:
        m2 = _make_manifest([_make_card("A", depends_on=["B"]), _make_card("B", depends_on=["A"])])
        self.assertTrue(any("cycle" in e for e in planner.validate_manifest(m2)))

        m3 = _make_manifest([
            _make_card("A", depends_on=["C"]),
            _make_card("B", depends_on=["A"]),
            _make_card("C", depends_on=["B"]),
        ])
        self.assertTrue(any("cycle" in e for e in planner.validate_manifest(m3)))

    def test_rejects_invalid_mode_status_and_path_traversal(self) -> None:
        m = _make_manifest([_make_card("A", mode="maybe", status="wip")])
        m["docPath"] = "../secret.md"
        errs = planner.validate_manifest(m)
        self.assertTrue(any("docPath" in e for e in errs))
        self.assertTrue(any(".mode" in e for e in errs))
        self.assertTrue(any(".status" in e for e in errs))


class TestSelectNextWave(unittest.TestCase):
    def test_respects_dependencies_and_skips_non_required_or_done(self) -> None:
        m = _make_manifest([
            _make_card("OPT", mode="optional", status="todo"),
            _make_card("DEF", status="deferred"),
            _make_card("A", status="done"),
            _make_card("B", depends_on=["A"]),
            _make_card("C", depends_on=["B"]),
        ])
        wave = planner.select_next_wave(m)
        self.assertEqual([c["id"] for c in wave], ["B"])

    def test_only_ids_and_exclude_ids_filter_candidates(self) -> None:
        m = _make_manifest([_make_card("A"), _make_card("B")])
        self.assertEqual([c["id"] for c in planner.select_next_wave(m, only_ids={"B"})], ["B"])
        self.assertEqual([c["id"] for c in planner.select_next_wave(m, exclude_ids={"A"})], ["B"])

    def test_paths_overlap_distinguishes_dir_prefix_from_sibling_file(self) -> None:
        self.assertTrue(
            planner.paths_overlap(
                ["packages/cloud/src/services/douyinCsv"],
                ["packages/cloud/src/services/douyinCsv/shared.ts"],
            )
        )
        self.assertFalse(
            planner.paths_overlap(
                ["packages/cloud/src/services/douyinCsv"],
                ["packages/cloud/src/services/douyinCsv.ts"],
            )
        )

    def test_parallel_selection_blocks_path_model_and_human_gate_conflicts(self) -> None:
        m = _make_manifest([
            _make_card("A", touch_paths=["packages/cloud/src/a.ts"], formal_models=["m1"]),
            _make_card("B_PATH", touch_paths=["packages/cloud/src/a.ts"], formal_models=["m2"]),
            _make_card("C_MODEL", touch_paths=["packages/cloud/src/c.ts"], formal_models=["m1"]),
            _make_card("D_GATE", touch_paths=["packages/cloud/src/d.ts"], requires_human_gate=True),
            _make_card("E_OK", touch_paths=["packages/workstation/src/e.ts"], formal_models=["m3"]),
        ])
        wave = planner.select_next_wave(m, max_parallel=2)
        self.assertEqual([c["id"] for c in wave], ["A", "E_OK"])
        self.assertEqual([c["id"] for c in planner.select_next_wave(m, max_parallel=1)], ["A"])


class TestEvaluateBrakes(unittest.TestCase):
    def setUp(self) -> None:
        self.manifest = _make_manifest([
            _make_card(
                "A",
                touch_paths=[
                    "packages/cloud/src/runtime/routes/reviewer.ts",
                    "packages/cloud/src/runtime/projection.ts",
                    "packages/cloud/src/services/douyinCsv",
                ],
                reference_files=["packages/cloud/src/runtime/routes/buyer.ts"],
            ),
            _make_card("B", requires_human_gate=True),
            _make_card(
                "C_FORMAL",
                touch_paths=["packages/cloud/src/services/douyinCsv.ts"],
                formal_models=["order-split-stock"],
            ),
        ])

    def test_pass_when_clean(self) -> None:
        res = planner.evaluate_brakes(
            manifest=self.manifest,
            open_prs=[],
            completed_receipts=[{"cardId": "A", "status": "merged", "netProdLines": -5, "cloudBundleBytes": 900 * 1024}],
            card_attempts={"A": 1},
            next_cards=[_make_card("C")],
            last_receipt={
                "cardId": "A",
                "status": "merged",
                "netProdLines": -5,
                "cloudBundleBytes": 900 * 1024,
                "changedFiles": [
                    "packages/cloud/src/runtime/routes/reviewer.ts",
                    "packages/cloud/src/runtime/projection.ts",
                    "packages/cloud/src/services/douyinCsv/shared.ts",
                    "packages/cloud/src/__tests__/router_and_security.test.ts",
                    "packages/shared/src/contracts/weaverContracts.ts",
                    "docs/08-模块解耦与局部开发长期蓝图.md",
                    "docs/blueprints/bp-08-tail.manifest.json",
                ],
            },
        )
        self.assertFalse(res["stop"])
        self.assertIsNone(res["code"])

    def test_brake_scope_drift_positive_cases(self) -> None:
        drift_receipt = {
            "cardId": "A",
            "status": "merged",
            "prNumber": 113,
            "prUrl": "https://github.com/example/pull/113",
            "netProdLines": -52,
            "cloudBundleBytes": 900 * 1024,
            "changedFiles": [
                "packages/cloud/src/runtime/routes/reviewer.ts",
                "packages/cloud/src/runtime/adminJwt.ts",
                "packages/cloud/src/runtime/payloadValidator.ts",
                "packages/cloud/src/runtime/routes/buyer.ts",
                "packages/cloud/src/services/douyinCsv.ts",
                "scripts/formal/check-order-split-stock.mjs",
                "AGENTS.md",
                ".github/REVIEW_POLICY.md",
                ".agents/skills/run-blueprint/SKILL.md",
                ".agents/skills/verify-order-split-stock-formal/SKILL.md",
                "packages/workstation/src/__tests__/unrelated.test.ts",
                "../outside.ts",
            ],
        }
        res = planner.evaluate_brakes(
            manifest=self.manifest,
            open_prs=[],
            completed_receipts=[drift_receipt],
            card_attempts={"A": 1},
            last_receipt=drift_receipt,
        )
        self.assertTrue(res["stop"])
        self.assertEqual(res["code"], "SCOPE_DRIFT_EXCEEDED")
        self.assertEqual(
            res["details"]["driftFiles"],
            [
                "packages/cloud/src/runtime/adminJwt.ts",
                "packages/cloud/src/runtime/payloadValidator.ts",
                "packages/cloud/src/runtime/routes/buyer.ts",
                "packages/cloud/src/services/douyinCsv.ts",
                "scripts/formal/check-order-split-stock.mjs",
                "AGENTS.md",
                ".github/REVIEW_POLICY.md",
                ".agents/skills/run-blueprint/SKILL.md",
                ".agents/skills/verify-order-split-stock-formal/SKILL.md",
                "packages/workstation/src/__tests__/unrelated.test.ts",
                "../outside.ts",
            ],
        )

    def test_brake_scope_drift_negative_case_allows_formal_when_declared(self) -> None:
        receipt = {
            "cardId": "C_FORMAL",
            "status": "merged",
            "netProdLines": -2,
            "cloudBundleBytes": 900 * 1024,
            "changedFiles": [
                "packages/cloud/src/services/douyinCsv.ts",
                "formal/order-split-stock/OrderSplitStock.tla",
                "scripts/formal/check-order-split-stock.mjs",
                ".agents/skills/verify-order-split-stock-formal/SKILL.md",
                "packages/cloud/src/__tests__/wave3_ingest_and_cooling.test.ts",
                "CHANGELOG.md",
            ],
        }
        res = planner.evaluate_brakes(
            manifest=self.manifest,
            open_prs=[],
            completed_receipts=[receipt],
            card_attempts={"C_FORMAL": 1},
            last_receipt=receipt,
        )
        self.assertFalse(res["stop"])

    def test_brake_open_pr_exists(self) -> None:
        res = planner.evaluate_brakes(
            manifest=self.manifest,
            open_prs=[{"number": 94, "title": "PR #94"}],
            completed_receipts=[],
            card_attempts={},
        )
        self.assertTrue(res["stop"])
        self.assertEqual(res["code"], "OPEN_PR_EXISTS")

    def test_brake_human_gate_receipt_and_card_flag(self) -> None:
        r_merge = planner.evaluate_brakes(
            manifest=self.manifest,
            open_prs=[],
            completed_receipts=[],
            card_attempts={"A": 1},
            last_receipt={
                "cardId": "A",
                "status": "needs_human_merge",
                "prNumber": 94,
                "prUrl": "https://github.com/example/pull/94",
                "decisionsTsv": "F01 false-positive",
                "blockedReason": "DeepSeek chunk-blind false positive",
            },
        )
        self.assertTrue(r_merge["stop"])
        self.assertEqual(r_merge["code"], "HUMAN_GATE_REQUIRED")
        self.assertEqual(r_merge["details"]["prNumber"], 94)

        r_card = planner.evaluate_brakes(
            manifest=self.manifest,
            open_prs=[],
            completed_receipts=[],
            card_attempts={},
            next_cards=[self.manifest["cards"][1]],
        )
        self.assertTrue(r_card["stop"])
        self.assertEqual(r_card["code"], "HUMAN_GATE_REQUIRED")

    def test_brake_retry_exhausted_receipt_and_next_cards(self) -> None:
        r1 = planner.evaluate_brakes(
            manifest=self.manifest,
            open_prs=[],
            completed_receipts=[],
            card_attempts={"A": 1},
            last_receipt={"cardId": "A", "status": "failed", "blockedReason": "flaky test"},
        )
        self.assertFalse(r1["stop"])

        r2 = planner.evaluate_brakes(
            manifest=self.manifest,
            open_prs=[],
            completed_receipts=[],
            card_attempts={"A": 2},
            last_receipt={"cardId": "A", "status": "failed", "blockedReason": "still failing"},
        )
        self.assertTrue(r2["stop"])
        self.assertEqual(r2["code"], "CARD_RETRY_EXHAUSTED")

        r3 = planner.evaluate_brakes(
            manifest=self.manifest,
            open_prs=[],
            completed_receipts=[],
            card_attempts={"A": 2},
            next_cards=[self.manifest["cards"][0]],
        )
        self.assertTrue(r3["stop"])
        self.assertEqual(r3["code"], "CARD_RETRY_EXHAUSTED")

    def test_brake_cloud_bundle_headroom_low(self) -> None:
        import subprocess

        exported_cap = int(
            subprocess.run(
                [
                    str(REPO_ROOT / "scripts" / "with-node.sh"),
                    "node",
                    "--input-type=module",
                    "-e",
                    "import { CLOUD_BUNDLE_HARD_CAP_BYTES } from './scripts/build-cloud.mjs'; console.log(CLOUD_BUNDLE_HARD_CAP_BYTES);",
                ],
                cwd=REPO_ROOT,
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()
        )
        self.assertEqual(planner.CLOUD_BUNDLE_HARD_CAP_BYTES, exported_cap)
        self.assertEqual(planner.CLOUD_BUNDLE_HARD_CAP_BYTES, 990 * 1024)

        min_bytes = self.manifest["brakes"]["minCloudBundleHeadroomKiB"] * 1024
        low = planner.evaluate_brakes(
            manifest=self.manifest,
            open_prs=[],
            completed_receipts=[],
            card_attempts={"A": 1},
            last_receipt={
                "cardId": "A",
                "status": "merged",
                "cloudBundleBytes": planner.CLOUD_BUNDLE_HARD_CAP_BYTES - min_bytes + 1024,
            },
        )
        self.assertTrue(low["stop"])
        self.assertEqual(low["code"], "CLOUD_BUNDLE_HEADROOM_LOW")
        self.assertIn("/ 990 KiB", low["reason"])
        self.assertNotIn("1536", low["reason"])

        witness = planner.evaluate_brakes(
            manifest=self.manifest,
            open_prs=[],
            completed_receipts=[],
            card_attempts={"A": 1},
            last_receipt={
                "cardId": "A",
                "status": "merged",
                "cloudBundleBytes": 1_002_627,
            },
        )
        self.assertTrue(witness["stop"])
        self.assertEqual(witness["code"], "CLOUD_BUNDLE_HEADROOM_LOW")
        self.assertIn("/ 990 KiB", witness["reason"])

        ok = planner.evaluate_brakes(
            manifest=self.manifest,
            open_prs=[],
            completed_receipts=[],
            card_attempts={"A": 1},
            last_receipt={
                "cardId": "A",
                "status": "merged",
                "cloudBundleBytes": planner.CLOUD_BUNDLE_HARD_CAP_BYTES - min_bytes,
            },
        )
        self.assertFalse(ok["stop"])

    def test_brake_consecutive_net_line_growth_and_allow_net_growth_exemption(self) -> None:
        m = _make_manifest([
            _make_card("A", allow_net_growth=False),
            _make_card("B", allow_net_growth=True),
            _make_card("C"),
            _make_card("D"),
        ])
        exempt = [
            {"cardId": "A", "status": "merged", "netProdLines": 5},
            {"cardId": "B", "status": "merged", "netProdLines": 71},
        ]
        self.assertFalse(
            planner.evaluate_brakes(
                manifest=m,
                open_prs=[],
                completed_receipts=exempt,
                card_attempts={},
            )["stop"]
        )

        interrupted = [
            {"cardId": "A", "status": "merged", "netProdLines": 5},
            {"cardId": "C", "status": "merged", "netProdLines": 0},
            {"cardId": "D", "status": "merged", "netProdLines": 3},
        ]
        self.assertFalse(
            planner.evaluate_brakes(
                manifest=m,
                open_prs=[],
                completed_receipts=interrupted,
                card_attempts={},
            )["stop"]
        )

        streak = [
            {"cardId": "C", "status": "merged", "netProdLines": 5},
            {"cardId": "D", "status": "merged", "netProdLines": 3},
        ]
        res = planner.evaluate_brakes(
            manifest=m,
            open_prs=[],
            completed_receipts=streak,
            card_attempts={},
        )
        self.assertTrue(res["stop"])
        self.assertEqual(res["code"], "CONSECUTIVE_NET_LINE_GROWTH")

    def test_brake_run_card_limit_reached(self) -> None:
        m = copy.deepcopy(self.manifest)
        m["brakes"]["maxCardsPerRun"] = 2
        receipts = [
            {"cardId": "A", "status": "merged", "netProdLines": -2},
            {"cardId": "B", "status": "merged", "netProdLines": -1},
        ]
        res = planner.evaluate_brakes(
            manifest=m,
            open_prs=[],
            completed_receipts=receipts,
            card_attempts={},
        )
        self.assertTrue(res["stop"])
        self.assertEqual(res["code"], "RUN_CARD_LIMIT_REACHED")


class TestPromptAndTsv(unittest.TestCase):
    def test_render_card_prompt_removes_pressure_and_honors_profiles(self) -> None:
        light_card = _make_card(
            "PR-20d",
            profile="light",
            reference_files=["packages/cloud/src/runtime/routes/buyer.ts"],
        )
        heavy_card = _make_card(
            "PR-15",
            profile="heavy",
            formal_models=["order-split-stock"],
        )
        m = _make_manifest([light_card, heavy_card])

        light_prompt = planner.render_card_prompt(
            light_card,
            m,
            manifest_path="docs/blueprints/bp-08-tail.manifest.json",
            base_sha="abc1234",
            is_cloud_devbox=False,
        )
        self.assertNotIn("目标生产代码净行数 <= 0", light_prompt)
        self.assertNotIn("<= 0", light_prompt)
        self.assertNotIn("上一张实测云产物", light_prompt)
        self.assertNotIn("余量", light_prompt)
        self.assertIn("仅允许改动本卡 touchPaths", light_prompt)
        self.assertIn("[ -f .git ] && git checkout -f -B", light_prompt)
        self.assertIn("Draft PR 落盘远端检查点", light_prompt)
        self.assertIn("严禁为凑行数或腾包体修改无关文件", light_prompt)
        self.assertIn("如实上报净行数与包体", light_prompt)
        self.assertIn("跳过重复 `/architect` 与重型 `/interrogate`", light_prompt)
        self.assertIn("只读参考文件", light_prompt)
        self.assertIn("packages/cloud/src/runtime/routes/buyer.ts", light_prompt)
        self.assertIn("pnpm install --prefer-offline --frozen-lockfile", light_prompt)
        self.assertIn(".tools/formal", light_prompt)
        self.assertIn("git rev-parse --git-common-dir", light_prompt)
        self.assertIn("npm run verify:fast --", light_prompt)
        self.assertIn("只跑 1 次全量", light_prompt)
        self.assertIn("npm run pr:merge -- <pr>", light_prompt)

        heavy_prompt = planner.render_card_prompt(
            heavy_card,
            m,
            manifest_path="docs/blueprints/bp-08-tail.manifest.json",
            base_sha="abc1234",
            is_cloud_devbox=False,
        )
        self.assertIn("保留全套 `/architect` 跨边界设计与 `/interrogate` 对抗复核", heavy_prompt)
        self.assertIn("verify-order-split-stock-formal", heavy_prompt)
        self.assertIn("14 道 `verify`", heavy_prompt)
        self.assertNotIn("SYNC_COMMIT", heavy_prompt)
        self.assertNotIn("12 道", heavy_prompt)

        cloud_manifest = copy.deepcopy(m)
        cloud_manifest["mergeMode"] = "cloud"
        cloud_prompt = planner.render_card_prompt(
            cloud_manifest["cards"][1],
            cloud_manifest,
            manifest_path="docs/blueprints/bp-08-tail.manifest.json",
            base_sha="abc1234",
            is_cloud_devbox=True,
        )
        self.assertIn("npm run pr:merge:cloud -- <pr>", cloud_prompt)

    def test_append_run_tsv_writes_header_and_sanitizes_control_chars(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tsv = Path(tmp) / "nested" / "run.tsv"
            planner.append_run_tsv(
                tsv,
                {
                    "blueprintId": "bp-test",
                    "cardId": "PR-20b",
                    "attempt": 1,
                    "status": "needs_human_merge",
                    "prNumber": 105,
                    "blockedReason": "line1\tcol2\nline2\rline3",
                },
            )
            planner.append_run_tsv(
                tsv,
                {
                    "blueprintId": "bp-test",
                    "cardId": "PR-20c",
                    "attempt": 1,
                    "status": "merged",
                    "prNumber": 106,
                    "netProdLines": -4,
                    "cloudBundleBytes": 900 * 1024,
                },
            )
            lines = tsv.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 3)
            self.assertEqual(len(lines[0].split("\t")), len(planner.TSV_COLUMNS))
            self.assertEqual(len(lines[1].split("\t")), len(planner.TSV_COLUMNS))
            self.assertEqual(len(lines[2].split("\t")), len(planner.TSV_COLUMNS))
            self.assertIn("line1 col2 line2 line3", lines[1])

    def test_format_ketchup_summary_includes_drift_files_and_dry_run_wave(self) -> None:
        card_b = _make_card("PR-20d", status="todo")
        m = _make_manifest([_make_card("PR-20c", status="done"), card_b])
        drift_text = planner.format_ketchup_summary(
            m,
            [{"cardId": "PR-20c", "status": "merged", "prNumber": 113, "mergedSha": "33098ea", "netProdLines": -52, "cloudBundleBytes": 900 * 1024}],
            {
                "stop": True,
                "code": "SCOPE_DRIFT_EXCEEDED",
                "reason": "scope drift",
                "details": {"prUrl": "https://example/113", "driftFiles": ["packages/cloud/src/runtime/adminJwt.ts"]},
            },
        )
        self.assertIn("SCOPE_DRIFT_EXCEEDED", drift_text)
        self.assertIn("packages/cloud/src/runtime/adminJwt.ts", drift_text)

        dry_text = planner.format_ketchup_summary(
            m,
            [],
            {"stop": False, "code": None, "reason": "ok", "details": {}},
            dry_run=True,
            next_wave=[card_b],
        )
        self.assertIn("下一波就绪卡：PR-20d", dry_text)
        self.assertNotIn("待做必做卡已全部清零", dry_text)


class TestIssue107AndWorkflowRuntime(unittest.TestCase):
    def test_parse_remote_manifest_json_handles_malformed_and_non_dict(self) -> None:
        self.assertEqual(planner.parse_remote_manifest_json(None), (None, None))
        self.assertEqual(planner.parse_remote_manifest_json("   "), (None, None))

        bad_json, err1 = planner.parse_remote_manifest_json("{not-json")
        self.assertIsNone(bad_json)
        self.assertIsNotNone(err1)

        list_json, err2 = planner.parse_remote_manifest_json("[1, 2, 3]")
        self.assertIsNone(list_json)
        self.assertIsNotNone(err2)
        self.assertIn("JSON 对象", err2 or "")

        invalid_schema, err3 = planner.parse_remote_manifest_json("{}")
        self.assertIsNone(invalid_schema)
        self.assertIsNotNone(err3)

        valid_m = _make_manifest([_make_card("A")])
        parsed, err4 = planner.parse_remote_manifest_json(json.dumps(valid_m))
        self.assertIsNone(err4)
        self.assertEqual(parsed, valid_m)

    def test_record_wave_receipts_journals_all_parallel_receipts_without_early_break(self) -> None:
        m = _make_manifest([
            _make_card("A", touch_paths=["packages/cloud/src/a.ts"]),
            _make_card("B", touch_paths=["packages/workstation/src/b.ts"]),
        ])
        with tempfile.TemporaryDirectory() as tmp:
            tsv = Path(tmp) / "run.tsv"
            completed: list[dict[str, Any]] = []
            brake = planner.record_wave_receipts(
                manifest=m,
                wave_receipts=[
                    {
                        "cardId": "A",
                        "status": "merged",
                        "prNumber": 201,
                        "mergedSha": "aaaa111",
                        "netProdLines": -10,
                        "cloudBundleBytes": 900 * 1024,
                        "changedFiles": ["packages/cloud/src/unrelated.ts"],
                    },
                    {
                        "cardId": "B",
                        "status": "merged",
                        "prNumber": 202,
                        "mergedSha": "bbbb222",
                        "netProdLines": -2,
                        "cloudBundleBytes": 900 * 1024,
                        "changedFiles": ["packages/workstation/src/b.ts"],
                    },
                ],
                completed_receipts=completed,
                card_attempts={"A": 1, "B": 1},
                tsv_path=tsv,
            )
            self.assertTrue(brake["stop"])
            self.assertEqual(brake["code"], "SCOPE_DRIFT_EXCEEDED")
            self.assertEqual([r["cardId"] for r in completed], ["A", "B"])
            lines = tsv.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 3)
            self.assertIn("\tA\t", lines[1])
            self.assertIn("\tB\t", lines[2])

    def test_workflow_live_malformed_remote_manifest_stops_cleanly(self) -> None:
        class FakeBudgetExceeded(Exception):
            pass

        async def fake_agent(prompt: str, *, schema: Any, role: str, model: str, workspace: str) -> dict[str, Any]:
            self.assertIn("Preflight", role)
            return {
                "originMainSha": "33098ea",
                "isCloudDevbox": False,
                "openPrs": [],
                "manifestJson": "{broken-json",
            }

        async def fake_with_budget(fn: Any, **_kw: Any) -> Any:
            return await fn()

        with tempfile.TemporaryDirectory() as tmp:
            ns = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent,
                with_budget_fn=fake_with_budget,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": 0},
            )
            m = _make_manifest([_make_card("A", profile="light")])
            cfg = {
                "manifestPath": "docs/blueprints/test.manifest.json",
                "maxCards": 2,
                "maxParallel": 1,
                "onlyCardIds": None,
                "dryRun": False,
                "maxWallSeconds": 3600,
                "maxTotalTokens": 150_000_000,
            }
            summary = asyncio.run(ns["_run_live"](cfg, m))
            self.assertIn("HUMAN_GATE_REQUIRED", summary)
            self.assertIn("JSON 解析失败", summary)

    def test_workflow_live_per_card_budget_isolation_and_parallel_wave_verify(self) -> None:
        class FakeBudgetExceeded(Exception):
            pass

        recorded_budgets: list[tuple[str, int | None, int | None]] = []
        verify_calls: list[int] = []
        m = _make_manifest([
            _make_card("A", profile="light", touch_paths=["packages/cloud/src/a.ts"]),
            _make_card("B", profile="heavy", touch_paths=["packages/workstation/src/b.ts"]),
        ])

        async def fake_agent(prompt: str, *, schema: Any, role: str, model: str, workspace: str) -> dict[str, Any]:
            if role.startswith("Preflight"):
                return {
                    "originMainSha": "33098ea",
                    "isCloudDevbox": False,
                    "openPrs": [],
                    "manifestJson": json.dumps(m),
                }
            if role.startswith("A "):
                return {
                    "cardId": "A",
                    "status": "merged",
                    "prNumber": 301,
                    "prUrl": "https://example/301",
                    "headSha": "1111111",
                    "mergedSha": "aaaa111",
                    "netProdLines": -3,
                    "cloudBundleBytes": 900 * 1024,
                    "summary": "A done",
                }
            if role.startswith("B "):
                return {
                    "cardId": "B",
                    "status": "merged",
                    "prNumber": 302,
                    "prUrl": "https://example/302",
                    "headSha": "2222222",
                    "mergedSha": "bbbb222",
                    "netProdLines": -1,
                    "cloudBundleBytes": 900 * 1024,
                    "summary": "B done",
                }
            if role == "Verify PR #301":
                self.assertIn("gh pr view 301 ", prompt)
                verify_calls.append(301)
                return {
                    "verified": True,
                    "prState": "MERGED",
                    "mergeCommitSha": "aaaa111",
                    "originMainSha": "aaaa111",
                    "changedFiles": ["packages/cloud/src/unrelated.ts"],
                    "reason": "ok",
                }
            if role == "Verify PR #302":
                self.assertIn("gh pr view 302 ", prompt)
                verify_calls.append(302)
                return {
                    "verified": True,
                    "prState": "MERGED",
                    "mergeCommitSha": "bbbb222",
                    "originMainSha": "bbbb222",
                    "changedFiles": ["packages/workstation/src/b.ts"],
                    "reason": "ok",
                }
            raise AssertionError(f"Unexpected agent role: {role}")

        class FakeBudgetScope:
            pass

        async def fake_with_budget(fn: Any, *, max_agents: int | None = None, max_seconds: int | None = None, max_tokens: int | None = None) -> Any:
            params = inspect.signature(fn).parameters
            res = await (fn(FakeBudgetScope()) if len(params) == 1 else fn())
            tag = res.get("cardId") if isinstance(res, dict) and "cardId" in res else "probe"
            recorded_budgets.append((str(tag), max_tokens, max_seconds))
            if tag == "A":
                raise FakeBudgetExceeded("post-turn cache_read_tokens exceeded")
            return res

        with tempfile.TemporaryDirectory() as tmp:
            ns = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent,
                with_budget_fn=fake_with_budget,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": 100_000},
            )
            cfg = {
                "manifestPath": "docs/blueprints/test.manifest.json",
                "maxCards": 5,
                "maxParallel": 2,
                "onlyCardIds": None,
                "dryRun": False,
                "maxWallSeconds": 14400,
                "maxTotalTokens": 150_000_000,
            }
            summary = asyncio.run(ns["_run_live"](cfg, m))
            self.assertIn("SCOPE_DRIFT_EXCEEDED", summary)
            self.assertEqual(verify_calls, [301, 302])
            self.assertIn(("A", 20_000_000, 1800), recorded_budgets)
            self.assertIn(("B", 50_000_000, 5400), recorded_budgets)

            tsv_file = Path(tmp) / ".local-dev" / "blueprint-runs" / "test-bp.tsv"
            lines = tsv_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 3)
            self.assertIn("\tA\t", lines[1])
            self.assertIn("\tB\t", lines[2])

    def test_workflow_live_preflight_stops_exhausted_card_before_selection(self) -> None:
        class FakeBudgetExceeded(Exception):
            pass

        exec_count = 0
        m = _make_manifest([_make_card("A", profile="light")], brakes={"maxAttemptsPerCard": 2})

        async def fake_agent(prompt: str, *, schema: Any, role: str, model: str, workspace: str) -> dict[str, Any]:
            nonlocal exec_count
            if role.startswith("Preflight"):
                # Remote manifest keeps card A as todo even after merges/attempts
                return {
                    "originMainSha": "33098ea",
                    "isCloudDevbox": False,
                    "openPrs": [],
                    "manifestJson": json.dumps(m),
                }
            if role.startswith("A "):
                exec_count += 1
                return {
                    "cardId": "A",
                    "status": "merged",
                    "prNumber": 400 + exec_count,
                    "prUrl": f"https://example/{400 + exec_count}",
                    "headSha": "1111111",
                    "mergedSha": "aaaa111",
                    "netProdLines": -1,
                    "cloudBundleBytes": 900 * 1024,
                    "summary": "merged but forgot manifest flip",
                }
            if role.startswith("Verify PR #"):
                return {
                    "verified": True,
                    "prState": "MERGED",
                    "mergeCommitSha": "aaaa111",
                    "originMainSha": "bbbb222",
                    "changedFiles": ["packages/cloud/src/services/a.ts"],
                    "reason": "ok",
                }
            raise AssertionError(f"Unexpected role: {role}")

        async def fake_with_budget(fn: Any, **_kw: Any) -> Any:
            return await fn()

        with tempfile.TemporaryDirectory() as tmp:
            ns = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent,
                with_budget_fn=fake_with_budget,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": 0},
            )
            cfg = {
                "manifestPath": "docs/blueprints/test.manifest.json",
                "maxCards": 5,
                "maxParallel": 1,
                "onlyCardIds": None,
                "dryRun": False,
                "maxWallSeconds": 14400,
                "maxTotalTokens": 150_000_000,
            }
            summary = asyncio.run(ns["_run_live"](cfg, m))
            self.assertEqual(exec_count, 2)
            self.assertIn("CARD_RETRY_EXHAUSTED", summary)
            self.assertIn("Preflight 拦截", summary)

    def test_workflow_live_rechecks_run_budget_after_preflight_and_clamps_card_tokens(self) -> None:
        class FakeBudgetExceeded(Exception):
            pass

        class FakeBudgetScope:
            pass

        spent = {"total": 100_000}
        exec_budgets: list[tuple[int | None, int | None]] = []
        m = _make_manifest([_make_card("A", profile="light", touch_paths=["packages/cloud/src/a.ts"])])

        async def fake_agent_exhaust(prompt: str, *, schema: Any, role: str, model: str, workspace: str) -> dict[str, Any]:
            if role.startswith("Preflight"):
                spent["total"] = 1_000_000
                return {
                    "originMainSha": "63f69e1",
                    "isCloudDevbox": False,
                    "openPrs": [],
                    "manifestJson": json.dumps(m),
                }
            raise AssertionError(f"Execute must not launch when Preflight exhausts run budget: {role}")

        async def fake_with_budget(fn: Any, *, max_agents: int | None = None, max_seconds: int | None = None, max_tokens: int | None = None) -> Any:
            params = inspect.signature(fn).parameters
            res = await (fn(FakeBudgetScope()) if len(params) == 1 else fn())
            if isinstance(res, dict) and res.get("cardId") == "A":
                exec_budgets.append((max_tokens, max_seconds))
            return res

        with tempfile.TemporaryDirectory() as tmp:
            ns = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent_exhaust,
                with_budget_fn=fake_with_budget,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": spent["total"]},
            )
            cfg = {
                "manifestPath": "docs/blueprints/test.manifest.json",
                "maxCards": 2,
                "maxParallel": 1,
                "onlyCardIds": None,
                "dryRun": False,
                "maxWallSeconds": 3600,
                "maxTotalTokens": 1_000_000,
            }
            summary = asyncio.run(ns["_run_live"](cfg, m))
            self.assertIn("RUN_BUDGET_REACHED", summary)

        spent["total"] = 8_000_000

        async def fake_agent_clamp(prompt: str, *, schema: Any, role: str, model: str, workspace: str) -> dict[str, Any]:
            if role.startswith("Preflight"):
                return {
                    "originMainSha": "63f69e1",
                    "isCloudDevbox": False,
                    "openPrs": [],
                    "manifestJson": json.dumps(m),
                }
            if role.startswith("A "):
                spent["total"] = 20_000_000
                return {
                    "cardId": "A",
                    "status": "merged",
                    "prNumber": 501,
                    "prUrl": "https://example/501",
                    "headSha": "1111111",
                    "mergedSha": "aaaa111",
                    "netProdLines": 0,
                    "cloudBundleBytes": 900 * 1024,
                    "summary": "A done",
                }
            if role == "Verify PR #501":
                self.assertIn("gh pr view 501 ", prompt)
                return {
                    "verified": True,
                    "prState": "MERGED",
                    "mergeCommitSha": "aaaa111",
                    "originMainSha": "aaaa111",
                    "changedFiles": ["packages/cloud/src/a.ts"],
                    "reason": "ok",
                }
            raise AssertionError(f"Unexpected role: {role}")

        with tempfile.TemporaryDirectory() as tmp:
            ns = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent_clamp,
                with_budget_fn=fake_with_budget,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": spent["total"]},
            )
            cfg = {
                "manifestPath": "docs/blueprints/test.manifest.json",
                "maxCards": 2,
                "maxParallel": 1,
                "onlyCardIds": None,
                "dryRun": False,
                "maxWallSeconds": 3600,
                "maxTotalTokens": 20_000_000,
            }
            summary = asyncio.run(ns["_run_live"](cfg, m))
            self.assertEqual(exec_budgets, [(12_000_000, 1800)])
            self.assertIn("RUN_BUDGET_REACHED", summary)

    def test_prompts_prefer_local_gh_binary(self) -> None:
        manifest = {
            "schemaVersion": 1,
            "blueprintId": "bp-test-gh",
            "docPath": "docs/test.md",
            "mergeMode": "auto",
            "cards": [
                {
                    "id": "C1",
                    "title": "Test card",
                    "mode": "required",
                    "status": "todo",
                    "dependsOn": [],
                    "touchPaths": ["packages/cloud/src/a.ts"],
                    "formalModels": [],
                    "localTests": ["packages/cloud/src/__tests__/a.test.ts"],
                    "branch": "feat/c1",
                    "requiresHumanGate": False,
                    "specRef": "docs/test.md §1",
                    "acceptanceSummary": "ok",
                }
            ],
        }
        card_prompt = planner.render_card_prompt(
            manifest["cards"][0],
            manifest,
            manifest_path="docs/blueprints/test.manifest.json",
            base_sha="deadbeef",
            is_cloud_devbox=False,
        )
        ns = _load_workflow_namespace(
            repo_root=Path("."),
            agent_fn=lambda *a, **kw: None,
            with_budget_fn=lambda fn, **kw: fn(),
            budget_exc_cls=RuntimeError,
            tokens_fn=lambda: {"total_tokens": 0},
        )
        preflight_prompt = ns["_preflight_prompt"]("docs/blueprints/test.manifest.json", dry_run=False)
        verify_prompt = ns["_verify_merge_prompt"](123, "deadbeef")
        inspect_prompt = ns["_inspect_owned_pr_prompt"](123, "feat/c1")
        merge_prompt = planner.render_merge_owned_pr_prompt(
            manifest["cards"][0], manifest, {"number": 123, "url": "https://example/123"}
        )
        for label, prompt in [
            ("card", card_prompt),
            ("preflight", preflight_prompt),
            ("verify", verify_prompt),
            ("inspect", inspect_prompt),
            ("merge", merge_prompt),
        ]:
            self.assertIn("./scripts/with-node.sh gh", prompt, label)

        import os
        import stat
        import subprocess

        with tempfile.TemporaryDirectory() as tmp:
            fake_gh = Path(tmp) / "fake-gh"
            fake_gh.write_text("#!/bin/sh\necho fake-gh-ok:$*\n", encoding="utf-8")
            fake_gh.chmod(fake_gh.stat().st_mode | stat.S_IXUSR)
            env = {**os.environ, "WXTZ_GH_BIN": str(fake_gh)}
            res = subprocess.run(
                [str(REPO_ROOT / "scripts" / "with-node.sh"), "gh", "--version"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res.stdout.strip(), "fake-gh-ok:--version")


class TestSqliteResumeAndOwnedPrUnblock(unittest.TestCase):
    def test_sqlite_persists_attempts_and_growth_streak_and_exports_tsv(self) -> None:
        m = _make_manifest([
            _make_card("A", status="done"),
            _make_card("B", status="todo"),
            _make_card("C", status="todo"),
            _make_card("D", status="todo", allow_net_growth=True),
        ])
        with tempfile.TemporaryDirectory() as tmp:
            tsv = Path(tmp) / "bp.tsv"
            db = planner.default_state_db_path(tsv)

            completed_1: list[dict[str, Any]] = []
            attempts_1 = {"A": 1, "B": 1}
            planner.record_card_attempt(db, m["blueprintId"], "B", 1, status="failed")
            brake_1 = planner.record_wave_receipts(
                manifest=m,
                wave_receipts=[
                    {
                        "cardId": "A",
                        "status": "merged",
                        "prNumber": 601,
                        "mergedSha": "aaaa111",
                        "netProdLines": 5,
                        "cloudBundleBytes": 900 * 1024,
                    },
                    {
                        "cardId": "B",
                        "status": "failed",
                        "blockedReason": "timeout",
                    },
                ],
                completed_receipts=completed_1,
                card_attempts=attempts_1,
                tsv_path=tsv,
                db_path=db,
            )
            self.assertFalse(brake_1["stop"])

            # Guard F02: missing DB must not overwrite existing legacy TSV
            legacy_tsv = Path(tmp) / "legacy.tsv"
            legacy_tsv.write_text("header\nrow1\n", encoding="utf-8")
            planner.export_run_tsv(Path(tmp) / "missing.sqlite", m["blueprintId"], legacy_tsv)
            self.assertEqual(legacy_tsv.read_text(encoding="utf-8"), "header\nrow1\n")

            # Simulate restart: delete TSV and reload from SQLite only
            tsv.unlink()
            reloaded = planner.load_blueprint_state(db, m["blueprintId"], create_if_missing=False)
            self.assertEqual(reloaded["cardAttempts"], {"A": 1, "B": 1})
            self.assertEqual(reloaded["consecutiveNetLineGrowth"], 1)
            planner.export_run_tsv(db, m["blueprintId"], tsv)
            tsv_lines = tsv.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(tsv_lines), 3)
            self.assertIn("\tA\t", tsv_lines[1])
            self.assertIn("\tB\t", tsv_lines[2])

            # Second merged positive-growth card after restart must trip CONSECUTIVE_NET_LINE_GROWTH
            brake_2 = planner.record_wave_receipts(
                manifest=m,
                wave_receipts=[
                    {
                        "cardId": "C",
                        "status": "merged",
                        "prNumber": 602,
                        "mergedSha": "cccc333",
                        "netProdLines": 3,
                        "cloudBundleBytes": 900 * 1024,
                    }
                ],
                completed_receipts=[],
                card_attempts={"C": 1},
                tsv_path=tsv,
                db_path=db,
                persisted_growth_streak=reloaded["consecutiveNetLineGrowth"],
            )
            self.assertTrue(brake_2["stop"])
            self.assertEqual(brake_2["code"], "CONSECUTIVE_NET_LINE_GROWTH")
            reloaded_2 = planner.load_blueprint_state(db, m["blueprintId"], create_if_missing=False)
            self.assertEqual(reloaded_2["consecutiveNetLineGrowth"], 2)

            # Merging an allowNetGrowth card resets streak to 0
            brake_3 = planner.record_wave_receipts(
                manifest=m,
                wave_receipts=[
                    {
                        "cardId": "D",
                        "status": "merged",
                        "prNumber": 603,
                        "mergedSha": "dddd444",
                        "netProdLines": 40,
                        "cloudBundleBytes": 900 * 1024,
                    }
                ],
                completed_receipts=[],
                card_attempts={"D": 1},
                tsv_path=tsv,
                db_path=db,
                persisted_growth_streak=reloaded_2["consecutiveNetLineGrowth"],
            )
            self.assertFalse(brake_3["stop"])
            reloaded_3 = planner.load_blueprint_state(db, m["blueprintId"], create_if_missing=False)
            self.assertEqual(reloaded_3["consecutiveNetLineGrowth"], 0)

    def test_classify_open_prs_and_decide_owned_pr_action(self) -> None:
        card_a = _make_card("A", touch_paths=["packages/cloud/src/a.ts"])
        owned_pr = {"number": 701, "title": "feat: A", "url": "https://example/701", "headRefName": "refactor/a"}
        foreign_pr = {"number": 702, "title": "feat: X", "url": "https://example/702", "headRefName": "feat/other"}
        no_head_pr = {"number": 703, "title": "feat: ?"}

        owned, foreign = planner.classify_open_prs([owned_pr], [card_a])
        self.assertEqual(owned, [(card_a, owned_pr)])
        self.assertEqual(foreign, [])

        owned_f, foreign_f = planner.classify_open_prs([owned_pr, foreign_pr, no_head_pr], [card_a])
        self.assertEqual(owned_f, [(card_a, owned_pr)])
        self.assertEqual(foreign_f, [foreign_pr, no_head_pr])

        # Duplicate open PRs on same head branch fail closed to foreign
        dup_pr = {"number": 704, "title": "dup", "url": "https://example/704", "headRefName": "refactor/a"}
        owned_d, foreign_d = planner.classify_open_prs([owned_pr, dup_pr], [card_a])
        self.assertEqual(owned_d, [])
        self.assertEqual(len(foreign_d), 2)

        self.assertEqual(
            planner.decide_owned_pr_action(
                {"readyToMerge": True, "ciState": "success", "reviewState": "clean"},
                attempts=2,
                max_attempts=2,
            ),
            "merge",
        )
        self.assertEqual(
            planner.decide_owned_pr_action(
                {"readyToMerge": False, "ciState": "failure", "reviewState": "clean"},
                attempts=1,
                max_attempts=2,
            ),
            "repair",
        )
        self.assertEqual(
            planner.decide_owned_pr_action(
                {"readyToMerge": False, "ciState": "failure", "reviewState": "clean"},
                attempts=2,
                max_attempts=2,
            ),
            "stop_exhausted",
        )

    def test_workflow_live_resumes_attempts_across_restarts_and_stops_when_exhausted(self) -> None:
        class FakeBudgetExceeded(Exception):
            pass

        m = _make_manifest([_make_card("A", profile="light")], brakes={"maxAttemptsPerCard": 2})
        exec_calls = 0

        async def fake_agent(prompt: str, *, schema: Any, role: str, model: str, workspace: str) -> dict[str, Any]:
            nonlocal exec_calls
            if role.startswith("Preflight"):
                return {
                    "originMainSha": "1111111",
                    "isCloudDevbox": False,
                    "openPrs": [],
                    "manifestJson": json.dumps(m),
                }
            if role.startswith("A "):
                exec_calls += 1
                return {
                    "cardId": "A",
                    "status": "failed",
                    "prNumber": None,
                    "prUrl": None,
                    "headSha": None,
                    "mergedSha": None,
                    "netProdLines": None,
                    "cloudBundleBytes": None,
                    "changedFiles": None,
                    "blockedReason": f"fail #{exec_calls}",
                    "decisionsTsv": None,
                    "summary": "failed",
                }
            raise AssertionError(f"Unexpected role: {role}")

        async def fake_with_budget(fn: Any, **_kw: Any) -> Any:
            return await fn()

        with tempfile.TemporaryDirectory() as tmp:
            cfg = {
                "manifestPath": "docs/blueprints/test.manifest.json",
                "maxCards": 1,
                "maxParallel": 1,
                "onlyCardIds": None,
                "dryRun": False,
                "maxWallSeconds": 3600,
                "maxTotalTokens": 150_000_000,
            }
            # Run 1: exhausts attempt 1 & 2 across loop -> stops
            ns1 = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent,
                with_budget_fn=fake_with_budget,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": 0},
            )
            summary1 = asyncio.run(ns1["_run_live"](cfg, m))
            self.assertIn("CARD_RETRY_EXHAUSTED", summary1)
            self.assertEqual(exec_calls, 2)

            # Run 2 (fresh restart, empty in-memory dict): SQLite stops immediately at Preflight
            ns2 = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent,
                with_budget_fn=fake_with_budget,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": 0},
            )
            summary2 = asyncio.run(ns2["_run_live"](cfg, m))
            self.assertIn("CARD_RETRY_EXHAUSTED", summary2)
            self.assertEqual(exec_calls, 2)

    def test_workflow_live_resumes_owned_green_pr_and_repairs_failing_pr(self) -> None:
        class FakeBudgetExceeded(Exception):
            pass

        m_todo = _make_manifest([_make_card("A", profile="light")], brakes={"maxAttemptsPerCard": 2})
        m_done = copy.deepcopy(m_todo)
        m_done["cards"][0]["status"] = "done"

        async def fake_with_budget(fn: Any, **_kw: Any) -> Any:
            return await fn()

        # Case 1: owned green PR merges idempotently even when attempts == maxAttemptsPerCard
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / ".local-dev" / "blueprint-runs" / "test-bp.sqlite"
            planner.record_card_attempt(db, "test-bp", "A", 2, status="failed")
            roles_seen: list[str] = []

            async def fake_agent_green(prompt: str, *, schema: Any, role: str, model: str, workspace: str) -> dict[str, Any]:
                roles_seen.append(role)
                if role.startswith("Preflight"):
                    done = any(r.startswith("Verify PR #801") for r in roles_seen)
                    return {
                        "originMainSha": "bbbb222" if done else "aaaa111",
                        "isCloudDevbox": False,
                        "openPrs": [] if done else [{"number": 801, "title": "feat: A", "url": "https://example/801", "headRefName": "refactor/a"}],
                        "manifestJson": json.dumps(m_done if done else m_todo),
                    }
                if role == "Inspect PR #801":
                    return {
                        "prNumber": 801,
                        "headSha": "cccc333",
                        "readyToMerge": True,
                        "ciState": "success",
                        "reviewState": "clean",
                        "reason": "all green",
                    }
                if role == "Merge A PR #801":
                    self.assertIn("pr:merge -- 801", prompt)
                    return {
                        "cardId": "A",
                        "status": "merged",
                        "prNumber": 801,
                        "prUrl": "https://example/801",
                        "headSha": "cccc333",
                        "mergedSha": "bbbb222",
                        "netProdLines": -2,
                        "cloudBundleBytes": 900 * 1024,
                        "changedFiles": ["packages/cloud/src/services/a.ts"],
                        "summary": "merged owned PR",
                    }
                if role == "Verify PR #801":
                    return {
                        "verified": True,
                        "prState": "MERGED",
                        "mergeCommitSha": "bbbb222",
                        "originMainSha": "bbbb222",
                        "changedFiles": ["packages/cloud/src/services/a.ts"],
                        "reason": "ok",
                    }
                raise AssertionError(f"Unexpected role: {role}")

            ns = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent_green,
                with_budget_fn=fake_with_budget,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": 0},
            )
            cfg = {
                "manifestPath": "docs/blueprints/test.manifest.json",
                "maxCards": 2,
                "maxParallel": 1,
                "onlyCardIds": None,
                "dryRun": False,
                "maxWallSeconds": 3600,
                "maxTotalTokens": 150_000_000,
            }
            summary = asyncio.run(ns["_run_live"](cfg, m_todo))
            self.assertNotIn("OPEN_PR_EXISTS", summary)
            self.assertNotIn("CARD_RETRY_EXHAUSTED", summary)
            self.assertIn("PR #801", summary)
            self.assertIn("Merge A PR #801", roles_seen)

        # Case 2: owned failing PR with attempts < max dispatches repair on existing branch
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / ".local-dev" / "blueprint-runs" / "test-bp.sqlite"
            planner.record_card_attempt(db, "test-bp", "A", 1, status="failed")
            repair_prompt_seen: list[str] = []

            async def fake_agent_repair(prompt: str, *, schema: Any, role: str, model: str, workspace: str) -> dict[str, Any]:
                if role.startswith("Preflight"):
                    done = bool(repair_prompt_seen)
                    return {
                        "originMainSha": "dddd444" if done else "aaaa111",
                        "isCloudDevbox": False,
                        "openPrs": [] if done else [{"number": 802, "title": "feat: A", "url": "https://example/802", "headRefName": "refactor/a"}],
                        "manifestJson": json.dumps(m_done if done else m_todo),
                    }
                if role == "Inspect PR #802":
                    return {
                        "prNumber": 802,
                        "headSha": "eeee555",
                        "readyToMerge": False,
                        "ciState": "failure",
                        "reviewState": "clean",
                        "reason": "verify failed",
                    }
                if role.startswith("A "):
                    repair_prompt_seen.append(prompt)
                    return {
                        "cardId": "A",
                        "status": "merged",
                        "prNumber": 802,
                        "prUrl": "https://example/802",
                        "headSha": "eeee555",
                        "mergedSha": "dddd444",
                        "netProdLines": -1,
                        "cloudBundleBytes": 900 * 1024,
                        "changedFiles": ["packages/cloud/src/services/a.ts"],
                        "summary": "repaired and merged",
                    }
                if role == "Verify PR #802":
                    return {
                        "verified": True,
                        "prState": "MERGED",
                        "mergeCommitSha": "dddd444",
                        "originMainSha": "dddd444",
                        "changedFiles": ["packages/cloud/src/services/a.ts"],
                        "reason": "ok",
                    }
                raise AssertionError(f"Unexpected role: {role}")

            ns = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent_repair,
                with_budget_fn=fake_with_budget,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": 0},
            )
            summary = asyncio.run(ns["_run_live"](cfg, m_todo))
            self.assertEqual(len(repair_prompt_seen), 1)
            self.assertIn("续接已有 Open PR #802", repair_prompt_seen[0])
            self.assertIn("origin/refactor/a", repair_prompt_seen[0])
            self.assertNotIn("OPEN_PR_EXISTS", summary)
            self.assertIn("PR #802", summary)

        # Case 3: foreign open PR still brakes with OPEN_PR_EXISTS
        with tempfile.TemporaryDirectory() as tmp:
            async def fake_agent_foreign(prompt: str, *, schema: Any, role: str, model: str, workspace: str) -> dict[str, Any]:
                return {
                    "originMainSha": "aaaa111",
                    "isCloudDevbox": False,
                    "openPrs": [{"number": 803, "title": "other", "url": "https://example/803", "headRefName": "feat/unrelated"}],
                    "manifestJson": json.dumps(m_todo),
                }

            ns = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent_foreign,
                with_budget_fn=fake_with_budget,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": 0},
            )
            summary = asyncio.run(ns["_run_live"](cfg, m_todo))
            self.assertIn("OPEN_PR_EXISTS", summary)
            self.assertIn("#803", summary)

        # Case 4 (F04): failed merge-resume stops immediately instead of looping infinitely
        with tempfile.TemporaryDirectory() as tmp:
            merge_calls = 0

            async def fake_agent_merge_fail(prompt: str, *, schema: Any, role: str, model: str, workspace: str) -> dict[str, Any]:
                nonlocal merge_calls
                if role.startswith("Preflight"):
                    return {
                        "originMainSha": "aaaa111",
                        "isCloudDevbox": False,
                        "openPrs": [{"number": 804, "title": "feat: A", "url": "https://example/804", "headRefName": "refactor/a"}],
                        "manifestJson": json.dumps(m_todo),
                    }
                if role == "Inspect PR #804":
                    return {
                        "prNumber": 804,
                        "headSha": "ffff666",
                        "readyToMerge": True,
                        "ciState": "success",
                        "reviewState": "clean",
                        "reason": "all green",
                    }
                if role == "Merge A PR #804":
                    merge_calls += 1
                    return {
                        "cardId": "A",
                        "status": "failed",
                        "prNumber": 804,
                        "prUrl": "https://example/804",
                        "headSha": "ffff666",
                        "mergedSha": None,
                        "netProdLines": None,
                        "cloudBundleBytes": None,
                        "changedFiles": None,
                        "blockedReason": "gh pr merge rejected",
                        "decisionsTsv": None,
                        "summary": "merge failed",
                    }
                raise AssertionError(f"Unexpected role: {role}")

            ns = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent_merge_fail,
                with_budget_fn=fake_with_budget,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": 0},
            )
            summary = asyncio.run(ns["_run_live"](cfg, m_todo))
            self.assertEqual(merge_calls, 1)
            self.assertIn("HUMAN_GATE_REQUIRED", summary)
            self.assertIn("804", summary)

    def test_workflow_live_accumulates_intra_run_growth_without_double_counting(self) -> None:
        class FakeBudgetExceeded(Exception):
            pass

        m_states = [
            _make_manifest([_make_card("A", profile="light"), _make_card("B", profile="light"), _make_card("C", profile="light")]),
            _make_manifest([_make_card("A", status="done", profile="light"), _make_card("B", profile="light"), _make_card("C", profile="light")]),
            _make_manifest([_make_card("A", status="done", profile="light"), _make_card("B", status="done", profile="light"), _make_card("C", profile="light")]),
        ]
        merged_count = 0

        async def fake_agent(prompt: str, *, schema: Any, role: str, model: str, workspace: str) -> dict[str, Any]:
            nonlocal merged_count
            if role.startswith("Preflight"):
                return {
                    "originMainSha": f"aaa{merged_count:04d}",
                    "isCloudDevbox": False,
                    "openPrs": [],
                    "manifestJson": json.dumps(m_states[min(merged_count, 2)]),
                }
            if role.startswith("A ") or role.startswith("B ") or role.startswith("C "):
                cid = role.split()[0]
                return {
                    "cardId": cid,
                    "status": "merged",
                    "prNumber": 900 + merged_count,
                    "prUrl": f"https://example/{900 + merged_count}",
                    "headSha": "1111111",
                    "mergedSha": f"bbb{merged_count:04d}",
                    "netProdLines": 5,
                    "cloudBundleBytes": 900 * 1024,
                    "changedFiles": [f"packages/cloud/src/services/{cid.lower()}.ts"],
                    "summary": "merged +5",
                }
            if role.startswith("Verify PR #"):
                merged_count += 1
                cid = "a" if merged_count == 1 else "b"
                return {
                    "verified": True,
                    "prState": "MERGED",
                    "mergeCommitSha": f"bbb{merged_count - 1:04d}",
                    "originMainSha": f"bbb{merged_count:04d}",
                    "changedFiles": [f"packages/cloud/src/services/{cid}.ts"],
                    "reason": "ok",
                }
            raise AssertionError(f"Unexpected role: {role}")

        async def fake_with_budget(fn: Any, **_kw: Any) -> Any:
            return await fn()

        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / ".local-dev" / "blueprint-runs" / "test-bp.sqlite"
            ns = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent,
                with_budget_fn=fake_with_budget,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": 0},
            )
            cfg = {
                "manifestPath": "docs/blueprints/test.manifest.json",
                "maxCards": 5,
                "maxParallel": 1,
                "onlyCardIds": None,
                "dryRun": False,
                "maxWallSeconds": 3600,
                "maxTotalTokens": 150_000_000,
            }
            summary = asyncio.run(ns["_run_live"](cfg, m_states[0]))
            self.assertEqual(merged_count, 2)
            self.assertIn("CONSECUTIVE_NET_LINE_GROWTH", summary)
            state = planner.load_blueprint_state(db, "test-bp", create_if_missing=False)
            self.assertEqual(state["consecutiveNetLineGrowth"], 2)

    def test_validate_manifest_requires_formal_models_for_todo_cards(self) -> None:
        bp10_05_like = _make_card(
            "BP10-05-LIKE",
            touch_paths=["packages/cloud/src/runtime/wxCloudAdapter.ts"],
            formal_models=[],
            status="todo",
        )
        m1 = _make_manifest([bp10_05_like])
        errs1 = planner.validate_manifest(m1, REPO_ROOT)
        self.assertTrue(any("cron-lease-watchdog" in e for e in errs1), errs1)

        bp10_06_like = _make_card(
            "BP10-06-LIKE",
            touch_paths=["packages/shared/src/index.ts"],
            formal_models=[],
            status="todo",
        )
        m2 = _make_manifest([bp10_06_like])
        errs2 = planner.validate_manifest(m2, REPO_ROOT)
        self.assertTrue(any("blind-qc-sla" in e for e in errs2), errs2)

        # Already-done cards stay valid so historical manifests never break.
        done_card = _make_card(
            "BP10-05-DONE",
            touch_paths=["packages/cloud/src/runtime/wxCloudAdapter.ts"],
            formal_models=[],
            status="done",
        )
        self.assertEqual(planner.validate_manifest(_make_manifest([done_card]), REPO_ROOT), [])

    def test_scope_whitelist_allows_formal_tests_typings_and_ref_package_tests_without_weakening_drift(self) -> None:
        card = _make_card(
            "BP10-MIX",
            touch_paths=[
                "packages/cloud/src/runtime/wxCloudAdapter.ts",
                "packages/shared/src/index.ts",
                "packages/mp-buyer/app.ts",
            ],
            formal_models=["webhook-out-of-order"],
            reference_files=["packages/admin/index.html", "packages/cloud/src/runtime/routes/buyer.ts"],
        )
        allowed = [
            "scripts/audit/__tests__/formal_webhook_out_of_order.test.mjs",
            "packages/mp-buyer/typings/wx.d.ts",
            "packages/admin/src/__tests__/safeHtml.test.ts",
            "scripts/formal/check-cron-lease-watchdog.mjs",
            ".agents/skills/verify-cron-lease-watchdog-formal/SKILL.md",
            "scripts/formal/check-blind-qc-sla.mjs",
            ".agents/skills/verify-blind-qc-sla-formal/SKILL.md",
        ]
        self.assertEqual(
            planner.find_scope_drift_files(card, allowed, repo_root=REPO_ROOT),
            [],
        )
        # Unrelated prod files, referenced prod files, and unrelated package tests remain blocked.
        blocked = [
            "packages/cloud/src/runtime/adminJwt.ts",
            "packages/cloud/src/runtime/routes/buyer.ts",
            "packages/workstation/src/__tests__/unrelated.test.ts",
        ]
        self.assertEqual(
            planner.find_scope_drift_files(card, blocked, repo_root=REPO_ROOT),
            blocked,
        )

    def test_final_card_merge_reports_100_percent_without_spurious_growth_brake(self) -> None:
        m = _make_manifest([
            _make_card("C1", status="done"),
            _make_card("C2", status="todo"),
        ])
        receipt = {
            "cardId": "C2",
            "status": "merged",
            "prNumber": 171,
            "prUrl": "https://example/171",
            "mergedSha": "9bdf1a5",
            "netProdLines": 611,
            "cloudBundleBytes": 900 * 1024,
            "changedFiles": ["packages/cloud/src/services/c2.ts"],
            "summary": "final card merged",
        }
        with tempfile.TemporaryDirectory() as tmp:
            tsv = Path(tmp) / "run.tsv"
            brake = planner.record_wave_receipts(
                manifest=m,
                wave_receipts=[receipt],
                completed_receipts=[],
                card_attempts={"C2": 1},
                tsv_path=tsv,
                persisted_growth_streak=1,
            )
            self.assertFalse(brake["stop"])
            self.assertEqual(m["cards"][1]["status"], "done")
            summary = planner.format_ketchup_summary(m, [receipt], brake)
            self.assertIn("2 / 2（100.0%）", summary)
            self.assertNotIn("CONSECUTIVE_NET_LINE_GROWTH", summary)

    def test_unmeasured_merge_preserves_growth_streak_and_export_tsv_preserves_legacy_rows(self) -> None:
        cards_by_id = {
            "A": _make_card("A"),
            "B": _make_card("B"),
        }
        streak = planner.compute_growth_streak(
            [
                {"cardId": "A", "status": "merged", "netProdLines": 10},
                {"cardId": "B", "status": "merged", "netProdLines": None},
            ],
            cards_by_id,
            initial_streak=0,
        )
        self.assertEqual(streak, 1)

        with tempfile.TemporaryDirectory() as tmp:
            tsv = Path(tmp) / "bp.tsv"
            db = planner.default_state_db_path(tsv)
            planner.append_run_tsv(
                tsv,
                {
                    "timestampUtc": "2026-12-27T00:00:00+00:00",
                    "blueprintId": "test-bp",
                    "cardId": "LEGACY-01",
                    "attempt": 1,
                    "status": "merged",
                    "prNumber": 100,
                },
            )
            planner.save_run_event(
                db,
                "test-bp",
                {
                    "timestampUtc": "2026-12-28T00:00:00+00:00",
                    "blueprintId": "test-bp",
                    "cardId": "NEW-01",
                    "attempt": 1,
                    "status": "merged",
                    "prNumber": 101,
                },
                consecutive_net_line_growth=1,
            )
            planner.export_run_tsv(db, "test-bp", tsv)
            lines = tsv.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 3)
            self.assertIn("\tLEGACY-01\t", lines[1])
            self.assertIn("\tNEW-01\t", lines[2])

    def test_preflight_gh_auth_probe_fails_fast_before_card_execution(self) -> None:
        class FakeBudgetExceeded(Exception):
            pass

        x509_err = 'Get "https://api.github.com/user": x509: "api.github.com" certificate is not trusted'
        m = _make_manifest([_make_card("A", profile="light")])

        async def fake_with_budget(fn: Any, **_kw: Any) -> Any:
            return await fn()

        exec_calls = 0

        async def fake_agent(prompt: str, *, schema: Any, role: str, model: str, workspace: str) -> dict[str, Any]:
            nonlocal exec_calls
            if role.startswith("Preflight"):
                return {
                    "originMainSha": "1111111",
                    "isCloudDevbox": False,
                    "openPrs": [],
                    "manifestJson": json.dumps(m),
                    "ghAuthOk": False,
                    "ghAuthError": x509_err,
                }
            exec_calls += 1
            raise AssertionError(f"Card execution must not start when gh auth fails: {role}")

        with tempfile.TemporaryDirectory() as tmp:
            ns = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent,
                with_budget_fn=fake_with_budget,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": 0},
            )
            prompt = ns["_preflight_prompt"]("docs/blueprints/test.manifest.json", False)
            auth_idx = prompt.find("./scripts/with-node.sh gh auth status")
            list_idx = prompt.find("./scripts/with-node.sh gh pr list")
            self.assertGreaterEqual(auth_idx, 0)
            self.assertGreater(list_idx, auth_idx)
            self.assertIn("curl", prompt)

            direct_brake = planner.evaluate_brakes(
                manifest=m,
                open_prs=[],
                completed_receipts=[],
                card_attempts={},
                gh_auth_ok=False,
                gh_auth_error=x509_err,
            )
            self.assertTrue(direct_brake["stop"])
            self.assertEqual(direct_brake["code"], "HUMAN_GATE_REQUIRED")
            self.assertIn("x509", direct_brake["reason"])

            cfg = {
                "manifestPath": "docs/blueprints/test.manifest.json",
                "maxCards": 1,
                "maxParallel": 1,
                "onlyCardIds": None,
                "dryRun": False,
                "maxWallSeconds": 3600,
                "maxTotalTokens": 150_000_000,
            }
            summary = asyncio.run(ns["_run_live"](cfg, m))
            self.assertIn("HUMAN_GATE_REQUIRED", summary)
            self.assertIn("x509", summary)
            self.assertEqual(exec_calls, 0)

    def test_territory_s_stitch_pr_coexists_and_routes_around_overlapping_card(self) -> None:
        repo_root = Path(__file__).resolve().parents[2]
        card_admin = _make_card("C-ADMIN", touch_paths=["packages/admin/src/views/settingsViews.js"])
        card_cloud = _make_card("C-CLOUD", touch_paths=["packages/cloud/src/services/dispatch.ts"])
        manifest = _make_manifest([card_admin, card_cloud])

        valid_stitch_pr = {
            "number": 501,
            "title": "fix(admin): add aria label",
            "url": "https://example/501",
            "headRefName": "stitch/fix-admin-aria",
            "baseRefName": "main",
            "isDraft": False,
            "isCrossRepository": False,
            "authorLogin": "google-labs-stitch[bot]",
            "changedFilesCount": 1,
            "changedFiles": ["packages/admin/src/views/settingsViews.js"],
        }

        # Truncated file list (changedFilesCount != len(changedFiles)) fails closed
        truncated_stitch_pr = {**valid_stitch_pr, "changedFilesCount": 2}
        brake_truncated = planner.evaluate_brakes(
            manifest=manifest,
            open_prs=[truncated_stitch_pr],
            completed_receipts=[],
            card_attempts={},
            next_cards=[card_cloud],
            repo_root=repo_root,
        )
        self.assertTrue(brake_truncated["stop"])
        self.assertEqual(brake_truncated["code"], "OPEN_PR_EXISTS")

        # Sibling directory prefix confusion is rejected
        territory = planner.load_stitch_territory(repo_root)
        self.assertFalse(
            planner.is_territory_s_allowed_path(
                "packages/admin/src-evil/x.js",
                {**(territory or {}), "allowedPrefixes": ["packages/admin/src"], "deniedPrefixes": []},
            )
        )

        # Valid Territory-S Stitch PR causes select_next_wave to route around C-ADMIN and pick C-CLOUD
        picked = planner.select_next_wave(
            manifest,
            max_parallel=1,
            open_prs=[valid_stitch_pr],
            repo_root=repo_root,
        )
        self.assertEqual([c["id"] for c in picked], ["C-CLOUD"])
        brake = planner.evaluate_brakes(
            manifest=manifest,
            open_prs=[valid_stitch_pr],
            completed_receipts=[],
            card_attempts={},
            next_cards=picked,
            repo_root=repo_root,
        )
        self.assertFalse(brake["stop"])

        # When only the overlapping card is ready, evaluate_brakes stops with OPEN_PR_EXISTS
        only_admin = _make_manifest([card_admin])
        picked_overlap = planner.select_next_wave(
            only_admin,
            max_parallel=1,
            open_prs=[valid_stitch_pr],
            repo_root=repo_root,
        )
        self.assertEqual([c["id"] for c in picked_overlap], ["C-ADMIN"])
        brake_overlap = planner.evaluate_brakes(
            manifest=only_admin,
            open_prs=[valid_stitch_pr],
            completed_receipts=[],
            card_attempts={},
            next_cards=picked_overlap,
            repo_root=repo_root,
        )
        self.assertTrue(brake_overlap["stop"])
        self.assertEqual(brake_overlap["code"], "OPEN_PR_EXISTS")

        # Out-of-bounds Stitch PR (like #178) ALWAYS stops with OPEN_PR_EXISTS
        bad_stitch_pr = {
            **valid_stitch_pr,
            "number": 178,
            "changedFilesCount": 1,
            "changedFiles": ["packages/cloud/src/services/buyerMall.ts"],
        }
        brake_bad = planner.evaluate_brakes(
            manifest=manifest,
            open_prs=[bad_stitch_pr],
            completed_receipts=[],
            card_attempts={},
            next_cards=[card_cloud],
            repo_root=repo_root,
        )
        self.assertTrue(brake_bad["stop"])
        self.assertEqual(brake_bad["code"], "OPEN_PR_EXISTS")

    def test_stitch_pr_requires_explicit_same_repo_and_main_base_ref(self) -> None:
        repo_root = Path(__file__).resolve().parents[2]
        territory = planner.load_stitch_territory(repo_root)
        valid_stitch_pr = {
            "number": 502,
            "title": "fix(admin): add aria label",
            "url": "https://example/502",
            "headRefName": "stitch/fix-admin-aria",
            "baseRefName": "main",
            "isDraft": False,
            "isCrossRepository": False,
            "authorLogin": "google-labs-stitch[bot]",
            "changedFilesCount": 1,
            "changedFiles": ["packages/admin/src/views/settingsViews.js"],
        }
        self.assertTrue(planner.is_verified_territory_s_stitch_pr(valid_stitch_pr, territory))

        invalid_variants = [
            {k: v for k, v in valid_stitch_pr.items() if k != "isCrossRepository"},
            {**valid_stitch_pr, "isCrossRepository": None},
            {**valid_stitch_pr, "isCrossRepository": True},
            {k: v for k, v in valid_stitch_pr.items() if k != "baseRefName"},
            {**valid_stitch_pr, "baseRefName": None},
            {**valid_stitch_pr, "baseRefName": ""},
            {**valid_stitch_pr, "baseRefName": "   "},
            {**valid_stitch_pr, "baseRefName": "release/v1"},
        ]
        for variant in invalid_variants:
            self.assertFalse(planner.is_verified_territory_s_stitch_pr(variant, territory), variant)

    def test_discover_formal_model_coverage_expands_blind_qc_transitive_files(self) -> None:
        repo_root = Path(__file__).resolve().parents[2]
        coverage = planner.discover_formal_model_coverage(repo_root)
        blind_qc = coverage.get("blind-qc-sla", set())
        for rel in (
            "packages/cloud/src/kit/alerts.ts",
            "packages/cloud/src/kit/db.ts",
            "packages/cloud/src/kit/funnelTransition.ts",
            "packages/cloud/src/kit/transition.ts",
            "packages/cloud/src/services/fulfillment/keptStock.ts",
            "packages/shared/src/index.ts",
            "packages/shared/src/schemas.ts",
            "packages/shared/src/status.ts",
        ):
            self.assertIn(rel, blind_qc)

        card = _make_card("QC-TEST", touch_paths=["packages/cloud/src/kit/alerts.ts"])
        inferred = planner.infer_formal_models_for_card(card, repo_root, formal_coverage=coverage)
        self.assertIn("blind-qc-sla", inferred)

    def test_discover_formal_model_coverage_uses_ast_for_tricky_specifiers_in_tmp_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            formal_dir = tmp_root / "scripts" / "formal"
            src_dir = tmp_root / "packages" / "cloud" / "src"
            formal_dir.mkdir(parents=True)
            src_dir.mkdir(parents=True)
            (formal_dir / "check-spec-model.mjs").write_text(
                "\n".join(
                    [
                        "export const COVERED_FILES = Object.freeze([",
                        '  "packages/cloud/src/entry.ts",',
                        "]);",
                        "export const TRANSITIVE_COVERED_PREFIXES = Object.freeze([",
                        '  "packages/cloud/src/",',
                        "]);",
                    ]
                ),
                encoding="utf-8",
            )
            (src_dir / "entry.ts").write_text(
                "\n".join(
                    [
                        'export const API = "https://example.com/api"; import { sameLine } from "./same-line.ts";',
                        'import { nextLine } from "./next-line.ts";',
                        "import {",
                        "  multiLine,",
                        '} from "./multi-line.ts";',
                        r'import { escaped } from ".\u002fescaped.ts";',
                        'export const TRAP = "from \'./fake.ts\'";',
                        'export const TRAP2 = \'import "./fake2.ts"\';',
                        "export { sameLine, nextLine, multiLine, escaped };",
                    ]
                ),
                encoding="utf-8",
            )
            for name in ("same-line.ts", "next-line.ts", "multi-line.ts", "escaped.ts", "fake.ts", "fake2.ts"):
                (src_dir / name).write_text("export const v = 1;\n", encoding="utf-8")

            coverage = planner.discover_formal_model_coverage(tmp_root)
            self.assertEqual(
                coverage["spec-model"],
                {
                    "packages/cloud/src/entry.ts",
                    "packages/cloud/src/same-line.ts",
                    "packages/cloud/src/next-line.ts",
                    "packages/cloud/src/multi-line.ts",
                    "packages/cloud/src/escaped.ts",
                },
            )

    def test_dump_formal_coverage_cli_and_include_empty(self) -> None:
        import subprocess

        planner_path = SCRIPT_DIR / "planner.py"
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            formal_dir = tmp_root / "scripts" / "formal"
            formal_dir.mkdir(parents=True)
            (formal_dir / "check-empty-model.mjs").write_text(
                "export const NOTE = 'no paths';\n", encoding="utf-8"
            )
            self.assertEqual(planner.discover_formal_model_coverage(tmp_root), {})
            self.assertEqual(
                planner.discover_formal_model_coverage(tmp_root, include_empty=True),
                {"empty-model": set()},
            )
            proc = subprocess.run(
                [sys.executable, str(planner_path), "--dump-formal-coverage", "--json", "--repo-root", str(tmp_root)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(json.loads(proc.stdout), {"empty-model": []})

        repo_proc = subprocess.run(
            [sys.executable, str(planner_path), "--dump-formal-coverage", "--json"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(repo_proc.returncode, 0, repo_proc.stderr)
        expected = {k: sorted(v) for k, v in sorted(planner.discover_formal_model_coverage(REPO_ROOT).items())}
        self.assertEqual(len(expected), 6)
        self.assertEqual(json.loads(repo_proc.stdout), expected)

        bad_proc = subprocess.run(
            [sys.executable, str(planner_path), "--dump-formal-coverage"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(bad_proc.returncode, 0)

    def test_cloud_cli_prompt_includes_auto_update_behind_and_merge_numstat_guidance(self) -> None:
        m = _make_manifest([_make_card("A", touch_paths=["packages/cloud/src/a.ts"])])
        card = m["cards"][0]
        exec_prompt = planner.render_card_prompt(
            card,
            m,
            manifest_path="docs/blueprints/test.manifest.json",
            base_sha="aaaa1111",
            is_cloud_devbox=True,
            runtime_mode="cloud_cli",
            worktree_path="/tmp/wt-a",
        )
        self.assertIn("--auto-update-behind", exec_prompt)
        self.assertIn("git merge origin/main", exec_prompt)
        self.assertNotIn("SYNC_COMMIT", exec_prompt)
        merge_prompt = planner.render_merge_owned_pr_prompt(
            card,
            m,
            {"number": 99, "url": "https://example/99"},
            is_cloud_devbox=True,
            runtime_mode="cloud_cli",
        )
        self.assertIn("--auto-update-behind", merge_prompt)
        self.assertIn("netProdLines", merge_prompt)

    def test_workflow_budget_floor_and_in_loop_streak_refresh(self) -> None:
        class FakeBudgetExceeded(Exception):
            pass

        class FakeBudgetScope:
            pass

        spent = {"total": 0}
        m = _make_manifest(
            [
                _make_card("A", touch_paths=["packages/cloud/src/a.ts"]),
                _make_card("B", depends_on=["A"], touch_paths=["packages/cloud/src/b.ts"]),
                _make_card("C", depends_on=["B"], touch_paths=["packages/cloud/src/c.ts"]),
            ],
            brakes={"maxConsecutiveNetLineGrowth": 2, "maxCardsPerRun": 5},
        )
        with tempfile.TemporaryDirectory() as tmp:
            ns = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=lambda *a, **kw: None,
                with_budget_fn=lambda fn, **kw: fn(),
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": spent["total"]},
            )
            now_mono = time.monotonic()
            brake, _, _ = ns["_check_run_budget"](now_mono, 100_000.0, 1_500_000)
            self.assertIsNone(brake)
            spent["total"] = 600_000
            brake_low_tok, _, _ = ns["_check_run_budget"](now_mono, 100_000.0, 1_500_000)
            self.assertIsNotNone(brake_low_tok)
            self.assertEqual(brake_low_tok["code"], "RUN_BUDGET_REACHED")

        # Verify two consecutive +1 merges trigger brake, while one +1 followed by one 0 does not double-count
        state = {"done": set(), "sha": "base000"}

        async def fake_agent(prompt: str, *, schema: Any, role: str, model: str, workspace: str) -> dict[str, Any]:
            if role.startswith("Preflight"):
                cur_m = json.loads(json.dumps(m))
                for c in cur_m["cards"]:
                    if c["id"] in state["done"]:
                        c["status"] = "done"
                return {
                    "originMainSha": state["sha"],
                    "isCloudDevbox": False,
                    "openPrs": [],
                    "manifestJson": json.dumps(cur_m),
                }
            if role.startswith("A "):
                state["done"].add("A")
                state["sha"] = "shaA111"
                return {
                    "cardId": "A", "status": "merged", "prNumber": 11, "prUrl": "https://example/11",
                    "headSha": "h11", "mergedSha": "shaA111", "netProdLines": 5, "cloudBundleBytes": 900 * 1024, "summary": "A",
                }
            if role.startswith("B "):
                state["done"].add("B")
                state["sha"] = "shaB222"
                return {
                    "cardId": "B", "status": "merged", "prNumber": 12, "prUrl": "https://example/12",
                    "headSha": "h12", "mergedSha": "shaB222", "netProdLines": 0, "cloudBundleBytes": 900 * 1024, "summary": "B",
                }
            if role.startswith("C "):
                state["done"].add("C")
                state["sha"] = "shaC333"
                return {
                    "cardId": "C", "status": "merged", "prNumber": 13, "prUrl": "https://example/13",
                    "headSha": "h13", "mergedSha": "shaC333", "netProdLines": 5, "cloudBundleBytes": 900 * 1024, "summary": "C",
                }
            if role == "Verify PR #11":
                return {"verified": True, "prState": "MERGED", "mergeCommitSha": "shaA111", "originMainSha": "shaA111", "changedFiles": ["packages/cloud/src/a.ts"], "reason": "ok"}
            if role == "Verify PR #12":
                return {"verified": True, "prState": "MERGED", "mergeCommitSha": "shaB222", "originMainSha": "shaB222", "changedFiles": ["packages/cloud/src/b.ts"], "reason": "ok"}
            if role == "Verify PR #13":
                return {"verified": True, "prState": "MERGED", "mergeCommitSha": "shaC333", "originMainSha": "shaC333", "changedFiles": ["packages/cloud/src/c.ts"], "reason": "ok"}
            raise AssertionError(f"Unexpected role: {role}")

        async def fake_wb(fn: Any, **_kw: Any) -> Any:
            return await (fn(FakeBudgetScope()) if len(inspect.signature(fn).parameters) == 1 else fn())

        with tempfile.TemporaryDirectory() as tmp:
            ns = _load_workflow_namespace(
                repo_root=Path(tmp),
                agent_fn=fake_agent,
                with_budget_fn=fake_wb,
                budget_exc_cls=FakeBudgetExceeded,
                tokens_fn=lambda: {"total_tokens": 0},
            )
            cfg = {
                "manifestPath": "docs/blueprints/test.manifest.json",
                "maxCards": 5, "maxParallel": 1, "onlyCardIds": None, "dryRun": False,
                "maxWallSeconds": 14400, "maxTotalTokens": 150_000_000,
            }
            summary = asyncio.run(ns["_run_live"](cfg, m))
            self.assertNotIn("CONSECUTIVE_NET_LINE_GROWTH", summary)
            self.assertIn("3 / 3", summary)


if __name__ == "__main__":
    unittest.main()
