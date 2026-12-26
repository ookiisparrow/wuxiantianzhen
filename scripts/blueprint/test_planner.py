from __future__ import annotations

import copy
import sys
import tempfile
import unittest
from pathlib import Path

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
) -> dict:
    return {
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


def _make_manifest(cards: list[dict], brakes: dict | None = None) -> dict:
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
            "maxTotalTokens": 30000000,
            **(brakes or {}),
        },
        "cards": cards,
    }


class TestValidateManifest(unittest.TestCase):
    def test_valid_manifest_passes(self) -> None:
        m = _make_manifest([_make_card("A"), _make_card("B", depends_on=["A"])])
        self.assertEqual(planner.validate_manifest(m), [])

    def test_real_bp08_tail_manifest_valid_against_repo_root(self) -> None:
        manifest_path = REPO_ROOT / "docs" / "blueprints" / "bp-08-tail.manifest.json"
        m = planner.load_manifest(manifest_path)
        self.assertEqual(planner.validate_manifest(m, repo_root=REPO_ROOT), [])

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

    def test_only_ids_filters_candidates(self) -> None:
        m = _make_manifest([_make_card("A"), _make_card("B")])
        wave = planner.select_next_wave(m, only_ids={"B"})
        self.assertEqual([c["id"] for c in wave], ["B"])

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
        self.manifest = _make_manifest([_make_card("A"), _make_card("B", requires_human_gate=True)])

    def test_pass_when_clean(self) -> None:
        res = planner.evaluate_brakes(
            manifest=self.manifest,
            open_prs=[],
            completed_receipts=[{"cardId": "A", "status": "merged", "netProdLines": -5, "cloudBundleBytes": 1500 * 1024}],
            card_attempts={"A": 1},
            next_cards=[_make_card("C")],
            last_receipt={"cardId": "A", "status": "merged", "netProdLines": -5, "cloudBundleBytes": 1500 * 1024},
        )
        self.assertFalse(res["stop"])
        self.assertIsNone(res["code"])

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

    def test_brake_retry_exhausted(self) -> None:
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

    def test_brake_cloud_bundle_headroom_low(self) -> None:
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

    def test_brake_consecutive_net_line_growth(self) -> None:
        interrupted = [
            {"cardId": "A", "status": "merged", "netProdLines": 5},
            {"cardId": "B", "status": "merged", "netProdLines": 0},
            {"cardId": "C", "status": "merged", "netProdLines": 3},
        ]
        self.assertFalse(
            planner.evaluate_brakes(
                manifest=self.manifest,
                open_prs=[],
                completed_receipts=interrupted,
                card_attempts={},
            )["stop"]
        )

        streak = [
            {"cardId": "A", "status": "merged", "netProdLines": 5},
            {"cardId": "B", "status": "merged", "netProdLines": 3},
        ]
        res = planner.evaluate_brakes(
            manifest=self.manifest,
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
    def test_render_card_prompt_and_merge_command(self) -> None:
        m = _make_manifest([_make_card("PR-20b", formal_models=["order-split-stock"])])
        local_prompt = planner.render_card_prompt(
            m["cards"][0],
            m,
            manifest_path="docs/blueprints/bp-08-tail.manifest.json",
            base_sha="abc1234",
            is_cloud_devbox=False,
            last_bundle_bytes=1515 * 1024,
        )
        self.assertIn("poteto-mode/SKILL.md", local_prompt)
        self.assertIn("/poteto-mode", local_prompt)
        self.assertIn("abc1234", local_prompt)
        self.assertIn("npm run pr:merge -- <pr>", local_prompt)
        self.assertIn("按需加跑", local_prompt)
        self.assertIn("git push -u origin refactor/pr-20b", local_prompt)
        self.assertIn("verify-order-split-stock-formal", local_prompt)

        cloud_manifest = copy.deepcopy(m)
        cloud_manifest["mergeMode"] = "cloud"
        cloud_prompt = planner.render_card_prompt(
            cloud_manifest["cards"][0],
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
                    "cloudBundleBytes": 1536000,
                },
            )
            lines = tsv.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 3)
            header_cols = lines[0].split("\t")
            self.assertEqual(len(header_cols), len(planner.TSV_COLUMNS))
            self.assertEqual(len(lines[1].split("\t")), len(planner.TSV_COLUMNS))
            self.assertEqual(len(lines[2].split("\t")), len(planner.TSV_COLUMNS))
            self.assertIn("line1 col2 line2 line3", lines[1])

    def test_format_ketchup_summary(self) -> None:
        m = _make_manifest([_make_card("A", status="done"), _make_card("B", status="todo")])
        text = planner.format_ketchup_summary(
            m,
            [{"cardId": "A", "status": "merged", "prNumber": 105, "mergedSha": "abcdef1234567", "netProdLines": -4, "cloudBundleBytes": 1510 * 1024}],
            {"stop": True, "code": "HUMAN_GATE_REQUIRED", "reason": "test stop", "details": {"prUrl": "https://example/105"}},
        )
        self.assertIn("1 / 2（50.0%）", text)
        self.assertIn("PR #105", text)
        self.assertIn("HUMAN_GATE_REQUIRED", text)
        self.assertIn("https://example/105", text)

    def test_format_ketchup_summary_dry_run_shows_next_wave(self) -> None:
        card_b = _make_card("PR-20b", status="todo")
        m = _make_manifest([_make_card("PR-20a", status="done"), card_b])
        text = planner.format_ketchup_summary(
            m,
            [],
            {"stop": False, "code": None, "reason": "ok", "details": {}},
            dry_run=True,
            next_wave=[card_b],
        )
        self.assertIn("下一波就绪卡：PR-20b", text)
        self.assertNotIn("待做必做卡已全部清零", text)


if __name__ == "__main__":
    unittest.main()
