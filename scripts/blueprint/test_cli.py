from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import cli  # noqa: E402
import planner  # noqa: E402


def _make_manifest(cards: list[dict[str, Any]], *, blueprint_id: str = "bp-cloud-test", brakes: dict[str, Any] | None = None) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "blueprintId": blueprint_id,
        "docPath": "docs/test-bp.md",
        "mergeMode": "auto",
        "brakes": {
            "minCloudBundleHeadroomKiB": 15,
            "maxConsecutiveNetLineGrowth": 2,
            "maxAttemptsPerCard": 2,
            "maxCardsPerRun": 5,
            "maxWallSeconds": 3600,
            "maxTotalTokens": 50_000_000,
            **(brakes or {}),
        },
        "cards": cards,
    }


def _make_card(
    cid: str,
    *,
    branch: str | None = None,
    status: str = "todo",
    depends_on: list[str] | None = None,
    touch_paths: list[str] | None = None,
    requires_human_gate: bool = False,
) -> dict[str, Any]:
    return {
        "id": cid,
        "title": f"Task {cid}",
        "mode": "required",
        "status": status,
        "dependsOn": depends_on or [],
        "touchPaths": touch_paths or [f"scripts/blueprint/{cid.lower()}.py"],
        "formalModels": [],
        "localTests": ["scripts/blueprint/test_sample.py"],
        "branch": branch or f"feat/{cid.lower()}",
        "requiresHumanGate": requires_human_gate,
        "specRef": f"docs/test-bp.md#{cid}",
        "acceptanceSummary": f"Complete {cid}",
    }


def _setup_fake_repo(root: Path, manifest: dict[str, Any], manifest_rel: str = "docs/blueprints/test.manifest.json") -> Path:
    (root / "docs" / "blueprints").mkdir(parents=True, exist_ok=True)
    (root / "docs" / "test-bp.md").write_text("# Test Blueprint\n", encoding="utf-8")
    (root / "scripts" / "blueprint").mkdir(parents=True, exist_ok=True)
    (root / "scripts" / "blueprint" / "test_sample.py").write_text("import unittest\n", encoding="utf-8")
    manifest_file = root / manifest_rel
    manifest_file.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest_file


class TestBlueprintCloudCli(unittest.TestCase):
    def test_dry_run_is_zero_write_and_reports_next_wave(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = _make_manifest([_make_card("C1"), _make_card("C2", depends_on=["C1"])])
            _setup_fake_repo(root, manifest)

            def runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111\n", "")
                if cmd[-3:] == ["gh", "auth", "status"]:
                    return cli.CmdResult(0, "Logged in\n", "")
                if "pr" in cmd and "list" in cmd:
                    return cli.CmdResult(0, "[]\n", "")
                if cmd[:2] == ["git", "show"]:
                    return cli.CmdResult(0, json.dumps(manifest), "")
                raise AssertionError(f"Unexpected cmd in dry-run: {cmd}")

            res = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                dry_run=True,
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(res["action"], "dry_run")
            self.assertFalse(res["brake"]["stop"])
            self.assertEqual(res["nextWave"], ["C1"])
            self.assertFalse((root / ".local-dev").exists())

    def test_gh_auth_failure_halts_at_preflight_zero_second(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = _make_manifest([_make_card("C1")])
            _setup_fake_repo(root, manifest)
            seen_cmds: list[list[str]] = []

            def runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                seen_cmds.append(cmd)
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "aaaa1111\n", "")
                if cmd[-3:] == ["gh", "auth", "status"]:
                    return cli.CmdResult(1, "", "token expired")
                if cmd[:2] == ["git", "show"]:
                    return cli.CmdResult(0, json.dumps(manifest), "")
                raise AssertionError(f"Should not execute after gh auth failure: {cmd}")

            res = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                dry_run=False,
                new_run=True,
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(res["action"], "stop")
            self.assertTrue(res["brake"]["stop"])
            self.assertEqual(res["brake"]["code"], "HUMAN_GATE_REQUIRED")
            self.assertIn("token expired", res["brake"]["reason"])
            self.assertFalse(any("list" in c for c in seen_cmds))

    def test_foreign_open_pr_triggers_open_pr_exists(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = _make_manifest([_make_card("C1")])
            _setup_fake_repo(root, manifest)
            foreign = [{"number": 99, "title": "other", "url": "https://github.com/o/r/pull/99", "headRefName": "fix/other"}]

            def runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "aaaa1111\n", "")
                if cmd[-3:] == ["gh", "auth", "status"]:
                    return cli.CmdResult(0, "ok\n", "")
                if "list" in cmd:
                    return cli.CmdResult(0, json.dumps(foreign), "")
                if cmd[:2] == ["git", "show"]:
                    return cli.CmdResult(0, json.dumps(manifest), "")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            res = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                new_run=True,
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(res["action"], "stop")
            self.assertEqual(res["brake"]["code"], "OPEN_PR_EXISTS")

    def test_owned_green_pr_returns_merge_action_and_failed_merge_stops_human_gate(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = _make_manifest([_make_card("C1", branch="feat/c1")])
            _setup_fake_repo(root, manifest)
            owned = [{"number": 42, "title": "feat: C1", "url": "https://github.com/o/r/pull/42", "headRefName": "feat/c1"}]

            def runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "aaaa1111\n", "")
                if cmd[-3:] == ["gh", "auth", "status"]:
                    return cli.CmdResult(0, "ok\n", "")
                if "list" in cmd:
                    return cli.CmdResult(0, json.dumps(owned), "")
                if cmd[:2] == ["git", "show"]:
                    return cli.CmdResult(0, json.dumps(manifest), "")
                if "view" in cmd and "42" in cmd:
                    return cli.CmdResult(0, json.dumps({
                        "number": 42,
                        "headRefOid": "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
                        "headRefName": "feat/c1",
                        "isDraft": False,
                        "mergeable": "MERGEABLE",
                        "mergeStateStatus": "CLEAN",
                    }), "")
                if "scripts/pr-merge.mjs" in cmd:
                    return cli.CmdResult(0, json.dumps({
                        "ok": True,
                        "headSha": "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
                        "summary": "PR #42 ready",
                    }), "")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            planned = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                new_run=True,
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(planned["action"], "merge_owned_pr")
            self.assertIn("```json", planned["prompt"])
            self.assertNotIn("调用 `finish`", planned["prompt"])

            rec = cli.record_card_result(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                receipt_raw=json.dumps({
                    "cardId": "C1",
                    "status": "failed",
                    "prNumber": 42,
                    "prUrl": "https://github.com/o/r/pull/42",
                    "blockedReason": "pr:merge rejected",
                    "summary": "merge failed",
                }),
                action_kind="merge",
                runner=runner,
            )
            self.assertTrue(rec["brake"]["stop"])
            self.assertEqual(rec["brake"]["code"], "HUMAN_GATE_REQUIRED")

    def test_owned_failing_pr_resumes_repair_then_exhausts(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = _make_manifest([_make_card("C1", branch="feat/c1")], brakes={"maxAttemptsPerCard": 2})
            _setup_fake_repo(root, manifest)
            owned = [{"number": 43, "title": "feat: C1", "url": "https://github.com/o/r/pull/43", "headRefName": "feat/c1"}]

            def runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "aaaa1111\n", "")
                if cmd[-3:] == ["gh", "auth", "status"]:
                    return cli.CmdResult(0, "ok\n", "")
                if "list" in cmd:
                    return cli.CmdResult(0, json.dumps(owned), "")
                if cmd[:2] == ["git", "show"]:
                    return cli.CmdResult(0, json.dumps(manifest), "")
                if "view" in cmd and "43" in cmd:
                    return cli.CmdResult(0, json.dumps({
                        "number": 43,
                        "headRefOid": "cccc3333cccc3333cccc3333cccc3333cccc3333",
                        "headRefName": "feat/c1",
                        "isDraft": False,
                        "mergeable": "MERGEABLE",
                        "mergeStateStatus": "UNSTABLE",
                    }), "")
                if "scripts/pr-merge.mjs" in cmd:
                    return cli.CmdResult(1, json.dumps({
                        "ok": False,
                        "stage": "remote-ci",
                        "summary": "Verify failed",
                    }), "")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            p1 = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                new_run=True,
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(p1["action"], "execute_card")
            self.assertEqual(p1["mode"], "resume_repair")
            self.assertEqual(p1["attempt"], 1)

            p2 = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(p2["action"], "execute_card")
            self.assertEqual(p2["attempt"], 2)

            p3 = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(p3["action"], "stop")
            self.assertEqual(p3["brake"]["code"], "CARD_RETRY_EXHAUSTED")

    def test_record_verifies_real_github_files_and_catches_spoofed_scope_drift(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = _make_manifest([_make_card("C1", touch_paths=["scripts/blueprint/c1.py"])])
            _setup_fake_repo(root, manifest)

            def runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if "view" in cmd and "55" in cmd:
                    return cli.CmdResult(0, json.dumps({
                        "state": "MERGED",
                        "url": "https://github.com/o/r/pull/55",
                        "headRefOid": "dddd4444",
                        "mergeCommit": {"oid": "eeee5555"},
                        "files": [
                            {"path": "scripts/blueprint/c1.py"},
                            {"path": "packages/cloud/src/runtime/router.ts"},
                        ],
                    }), "")
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "eeee5555\n", "")
                if cmd[:3] == ["git", "merge-base", "--is-ancestor"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "show"]:
                    return cli.CmdResult(0, json.dumps(manifest), "")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            fenced_output = """Done! Here is the receipt:
```json
{
  "cardId": "C1",
  "status": "merged",
  "prNumber": 55,
  "changedFiles": ["scripts/blueprint/c1.py"],
  "netProdLines": 10,
  "cloudBundleBytes": 1000000,
  "summary": "Merged PR #55"
}
```
"""
            rec = cli.record_card_result(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                receipt_raw=fenced_output,
                prev_origin_main_sha="aaaa1111",
                runner=runner,
            )
            self.assertEqual(rec["verifiedReceipt"]["status"], "merged")
            self.assertEqual(rec["verifiedReceipt"]["mergedSha"], "eeee5555")
            self.assertTrue(rec["brake"]["stop"])
            self.assertEqual(rec["brake"]["code"], "SCOPE_DRIFT_EXCEEDED")
            self.assertIn("packages/cloud/src/runtime/router.ts", rec["brake"]["details"]["driftFiles"])

    def test_verify_merged_receipt_rejects_unmerged_or_non_ancestor_commit(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)

            def non_ancestor_runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if "view" in cmd:
                    return cli.CmdResult(0, json.dumps({
                        "state": "MERGED",
                        "mergeCommit": {"oid": "deadbeef"},
                        "files": [{"path": "scripts/blueprint/c1.py"}],
                    }), "")
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "12345678\n", "")
                if cmd[:3] == ["git", "merge-base", "--is-ancestor"]:
                    return cli.CmdResult(1, "", "")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            ver = cli.verify_merged_receipt(
                root,
                {"cardId": "C1", "status": "merged", "prNumber": 60, "summary": "claimed merged"},
                prev_origin_main_sha="00000000",
                runner=non_ancestor_runner,
            )
            self.assertEqual(ver["status"], "failed")
            self.assertIn("未落入最新 origin/main", ver["blockedReason"])

    def test_multi_card_run_tracks_intra_run_growth_without_double_counting(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = _make_manifest(
                [
                    _make_card("C1", touch_paths=["scripts/blueprint/c1.py"]),
                    _make_card("C2", depends_on=["C1"], touch_paths=["scripts/blueprint/c2.py"]),
                    _make_card("C3", depends_on=["C2"], touch_paths=["scripts/blueprint/c3.py"]),
                ],
                brakes={"maxConsecutiveNetLineGrowth": 2, "maxCardsPerRun": 5},
            )
            _setup_fake_repo(root, manifest)
            state = {"manifest": manifest, "origin_sha": "sha0000"}

            def runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, state["origin_sha"] + "\n", "")
                if cmd[-3:] == ["gh", "auth", "status"]:
                    return cli.CmdResult(0, "ok\n", "")
                if "list" in cmd:
                    return cli.CmdResult(0, "[]\n", "")
                if cmd[:2] == ["git", "show"]:
                    return cli.CmdResult(0, json.dumps(state["manifest"]), "")
                if "view" in cmd and "101" in cmd:
                    return cli.CmdResult(0, json.dumps({
                        "state": "MERGED",
                        "mergeCommit": {"oid": "sha1111"},
                        "files": [{"path": "scripts/blueprint/c1.py"}],
                    }), "")
                if "view" in cmd and "102" in cmd:
                    return cli.CmdResult(0, json.dumps({
                        "state": "MERGED",
                        "mergeCommit": {"oid": "sha2222"},
                        "files": [{"path": "scripts/blueprint/c2.py"}],
                    }), "")
                if cmd[:3] == ["git", "merge-base", "--is-ancestor"]:
                    return cli.CmdResult(0, "", "")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            p1 = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                new_run=True,
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(p1["action"], "execute_card")
            self.assertEqual(p1["card"]["id"], "C1")

            state["origin_sha"] = "sha1111"
            state["manifest"] = _make_manifest(
                [
                    _make_card("C1", status="done", touch_paths=["scripts/blueprint/c1.py"]),
                    _make_card("C2", depends_on=["C1"], touch_paths=["scripts/blueprint/c2.py"]),
                    _make_card("C3", depends_on=["C2"], touch_paths=["scripts/blueprint/c3.py"]),
                ],
                brakes={"maxConsecutiveNetLineGrowth": 2, "maxCardsPerRun": 5},
            )
            r1 = cli.record_card_result(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                receipt_raw=json.dumps({"cardId": "C1", "status": "merged", "prNumber": 101, "netProdLines": 15, "summary": "ok"}),
                prev_origin_main_sha="sha0000",
                runner=runner,
            )
            self.assertFalse(r1["brake"]["stop"])

            p2 = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(p2["action"], "execute_card")
            self.assertEqual(p2["card"]["id"], "C2")

            state["origin_sha"] = "sha2222"
            state["manifest"] = _make_manifest(
                [
                    _make_card("C1", status="done", touch_paths=["scripts/blueprint/c1.py"]),
                    _make_card("C2", status="done", depends_on=["C1"], touch_paths=["scripts/blueprint/c2.py"]),
                    _make_card("C3", depends_on=["C2"], touch_paths=["scripts/blueprint/c3.py"]),
                ],
                brakes={"maxConsecutiveNetLineGrowth": 2, "maxCardsPerRun": 5},
            )
            r2 = cli.record_card_result(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                receipt_raw=json.dumps({"cardId": "C2", "status": "merged", "prNumber": 102, "netProdLines": 20, "summary": "ok"}),
                prev_origin_main_sha="sha1111",
                runner=runner,
            )
            self.assertTrue(r2["brake"]["stop"])
            self.assertEqual(r2["brake"]["code"], "CONSECUTIVE_NET_LINE_GROWTH")

    def test_real_git_worktree_prepare_links_workspace_deps_and_cleans_up(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            origin_bare = base / "origin.git"
            repo = base / "repo"
            subprocess.run(["git", "init", "--bare", str(origin_bare)], check=True, capture_output=True)
            subprocess.run(["git", "init", "-b", "main", str(repo)], check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)

            (repo / "packages" / "shared").mkdir(parents=True)
            (repo / "packages" / "shared" / "index.ts").write_text("export const x = 1;\n", encoding="utf-8")
            (repo / "packages" / "cloud").mkdir(parents=True)
            (repo / "packages" / "cloud" / "index.ts").write_text("export const y = 2;\n", encoding="utf-8")
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "remote", "add", "origin", str(origin_bare)], cwd=repo, check=True)
            subprocess.run(["git", "push", "-u", "origin", "main"], cwd=repo, check=True, capture_output=True)

            (repo / "node_modules" / "typescript").mkdir(parents=True)
            (repo / "node_modules" / "typescript" / "marker.txt").write_text("ts", encoding="utf-8")
            (repo / "node_modules" / "@wxtz").mkdir(parents=True)
            os.symlink("../../packages/cloud", str(repo / "node_modules" / "@wxtz" / "cloud"))
            (repo / "packages" / "cloud" / "node_modules" / "@wxtz").mkdir(parents=True)
            os.symlink("../../../shared", str(repo / "packages" / "cloud" / "node_modules" / "@wxtz" / "shared"))
            (repo / ".tools" / "formal").mkdir(parents=True)
            (repo / ".tools" / "formal" / "tla2tools.jar").write_text("jar", encoding="utf-8")

            card = _make_card("C1", branch="feat/wt-test")
            wt_path = cli.prepare_worktree(repo, "bp-wt", card, resume_branch=False)
            self.assertTrue(wt_path.is_dir())
            self.assertTrue((wt_path / "node_modules" / "typescript" / "marker.txt").is_file())
            self.assertEqual((wt_path / "node_modules" / "@wxtz" / "cloud").resolve(), (wt_path / "packages" / "cloud").resolve())
            self.assertEqual(
                (wt_path / "packages" / "cloud" / "node_modules" / "@wxtz" / "shared").resolve(),
                (wt_path / "packages" / "shared").resolve(),
            )
            self.assertEqual((wt_path / ".tools" / "formal" / "tla2tools.jar").read_text(encoding="utf-8"), "jar")

            branch_out = subprocess.run(
                ["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=wt_path, capture_output=True, text=True, check=True
            ).stdout.strip()
            self.assertEqual(branch_out, "feat/wt-test")

            removed = cli.cleanup_worktree(repo, "bp-wt", card_id="C1")
            self.assertEqual(len(removed), 1)
            self.assertFalse(wt_path.exists())

    def test_worktree_prep_failure_does_not_burn_sqlite_attempt(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = _make_manifest([_make_card("C1", branch="feat/c1")])
            _setup_fake_repo(root, manifest)

            def runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "aaaa1111\n", "")
                if cmd[-3:] == ["gh", "auth", "status"]:
                    return cli.CmdResult(0, "ok\n", "")
                if "list" in cmd and "pr" in cmd:
                    return cli.CmdResult(0, "[]\n", "")
                if cmd[:2] == ["git", "show"]:
                    return cli.CmdResult(0, json.dumps(manifest), "")
                if cmd[:3] == ["git", "worktree", "list"]:
                    return cli.CmdResult(0, f"worktree {root}\nbranch refs/heads/feat/c1\n\n", "")
                if cmd[:3] == ["git", "worktree", "prune"]:
                    return cli.CmdResult(0, "", "")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            with self.assertRaises(RuntimeError):
                cli.plan_next_step(
                    repo_root=root,
                    manifest_rel="docs/blueprints/test.manifest.json",
                    new_run=True,
                    prepare_wt=True,
                    runner=runner,
                    is_cloud_devbox=True,
                )

            db_path = planner.default_state_db_path(root / ".local-dev" / "blueprint-runs" / "bp-cloud-test.tsv")
            state = planner.load_blueprint_state(db_path, "bp-cloud-test", create_if_missing=False)
            self.assertEqual(state["cardAttempts"], {})

    def test_cloud_cli_prompt_rendering_and_extract_receipt_validation(self) -> None:
        manifest = _make_manifest([_make_card("C1")])
        card = manifest["cards"][0]
        cloud_prompt = planner.render_card_prompt(
            card,
            manifest,
            manifest_path="docs/blueprints/test.manifest.json",
            base_sha="aaaa1111",
            is_cloud_devbox=True,
            runtime_mode="cloud_cli",
            worktree_path="/repo/.local-dev/blueprint-worktrees/bp/C1",
        )
        self.assertIn("/repo/.local-dev/blueprint-worktrees/bp/C1", cloud_prompt)
        self.assertIn("```json", cloud_prompt)
        self.assertNotIn("调用 `finish`", cloud_prompt)

        wf_prompt = planner.render_card_prompt(
            card,
            manifest,
            manifest_path="docs/blueprints/test.manifest.json",
            base_sha="aaaa1111",
            is_cloud_devbox=False,
        )
        self.assertIn("调用 `finish`", wf_prompt)

        with self.assertRaises(ValueError):
            cli.extract_receipt_json('{"cardId": "C1", "status": "bogus", "summary": "bad"}')

    def test_verify_merged_receipt_overwrites_spoofed_sha_url_and_fails_closed_without_anchor(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)

            def auth_runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if "view" in cmd:
                    return cli.CmdResult(0, json.dumps({
                        "state": "MERGED",
                        "url": "https://github.com/real/repo/pull/77",
                        "headRefOid": "realhead1111",
                        "mergeCommit": {"oid": "realmerge2222"},
                        "files": [{"path": "scripts/blueprint/c1.py"}],
                    }), "")
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "realmerge2222\n", "")
                if cmd[:3] == ["git", "merge-base", "--is-ancestor"]:
                    return cli.CmdResult(0, "", "")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            ver = cli.verify_merged_receipt(
                root,
                {
                    "cardId": "C1",
                    "status": "merged",
                    "prNumber": 77,
                    "prUrl": "https://evil.example/fake/77",
                    "headSha": "fakehead",
                    "mergedSha": "fakemerge",
                    "summary": "spoofed",
                },
                prev_origin_main_sha=None,
                runner=auth_runner,
            )
            self.assertEqual(ver["status"], "merged")
            self.assertEqual(ver["prUrl"], "https://github.com/real/repo/pull/77")
            self.assertEqual(ver["headSha"], "realhead1111")
            self.assertEqual(ver["mergedSha"], "realmerge2222")

            def missing_anchor_runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if "view" in cmd:
                    return cli.CmdResult(0, json.dumps({
                        "state": "MERGED",
                        "mergeCommit": None,
                        "files": [{"path": "scripts/blueprint/c1.py"}],
                    }), "")
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "aaaa1111\n", "")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            ver_fail = cli.verify_merged_receipt(
                root,
                {"cardId": "C1", "status": "merged", "prNumber": 78, "summary": "missing merge oid and prev sha"},
                prev_origin_main_sha=None,
                runner=missing_anchor_runner,
            )
            self.assertEqual(ver_fail["status"], "failed")
            self.assertIn("未落入最新 origin/main", ver_fail["blockedReason"])

    def test_cross_repo_fork_pr_is_blocked_in_plan_and_inspect(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = _make_manifest([_make_card("C1", branch="feat/c1")])
            _setup_fake_repo(root, manifest)
            fork_pr = [
                {
                    "number": 88,
                    "title": "fork pr with same branch",
                    "url": "https://github.com/o/r/pull/88",
                    "headRefName": "feat/c1",
                    "isCrossRepository": True,
                }
            ]

            def runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "aaaa1111\n", "")
                if cmd[-3:] == ["gh", "auth", "status"]:
                    return cli.CmdResult(0, "ok\n", "")
                if "list" in cmd:
                    return cli.CmdResult(0, json.dumps(fork_pr), "")
                if cmd[:2] == ["git", "show"]:
                    return cli.CmdResult(0, json.dumps(manifest), "")
                if "view" in cmd and "88" in cmd:
                    return cli.CmdResult(0, json.dumps({
                        "number": 88,
                        "headRefOid": "bbbb2222",
                        "headRefName": "feat/c1",
                        "isCrossRepository": True,
                        "isDraft": False,
                        "mergeable": "MERGEABLE",
                        "mergeStateStatus": "CLEAN",
                    }), "")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            res = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                new_run=True,
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(res["action"], "stop")
            self.assertEqual(res["brake"]["code"], "OPEN_PR_EXISTS")

            inspected = cli.inspect_owned_pr(root, 88, "feat/c1", runner=runner)
            self.assertFalse(inspected["readyToMerge"])
            self.assertIn("isCrossRepository=true", inspected["reason"])

    def test_plan_resume_clears_stale_last_brake_for_summary(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = _make_manifest([_make_card("C1")])
            _setup_fake_repo(root, manifest)
            state: dict[str, Any] = {
                "open_prs": [
                    {"number": 99, "title": "foreign", "url": "https://github.com/o/r/pull/99", "headRefName": "fix/other"}
                ]
            }

            def runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "aaaa1111\n", "")
                if cmd[-3:] == ["gh", "auth", "status"]:
                    return cli.CmdResult(0, "ok\n", "")
                if "list" in cmd:
                    return cli.CmdResult(0, json.dumps(state["open_prs"]), "")
                if cmd[:2] == ["git", "show"]:
                    return cli.CmdResult(0, json.dumps(manifest), "")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            stopped = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                new_run=True,
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(stopped["brake"]["code"], "OPEN_PR_EXISTS")

            state["open_prs"] = []
            resumed = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(resumed["action"], "execute_card")

            summary = cli.render_session_summary(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                runner=runner,
            )
            self.assertFalse(summary["brake"]["stop"])
            self.assertNotIn("OPEN_PR_EXISTS", summary["summary"])

    def test_verify_merged_receipt_fails_closed_on_unexpected_merge_base_exit_code(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)

            def corrupt_runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if "view" in cmd:
                    return cli.CmdResult(0, json.dumps({
                        "state": "MERGED",
                        "mergeCommit": {"oid": "deadbeef"},
                        "files": [{"path": "scripts/blueprint/c1.py"}],
                    }), "")
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "99999999\n", "")
                if cmd[:3] == ["git", "merge-base", "--is-ancestor"]:
                    return cli.CmdResult(128, "", "fatal: Not a valid object name deadbeef")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            ver = cli.verify_merged_receipt(
                root,
                {"cardId": "C1", "status": "merged", "prNumber": 61, "summary": "claimed merged"},
                prev_origin_main_sha="00000000",
                runner=corrupt_runner,
            )
            self.assertEqual(ver["status"], "failed")
            self.assertIn("rc=128", ver["blockedReason"])
            self.assertIn("Not a valid object name", ver["blockedReason"])

    def test_record_card_result_preserves_worktree_on_failure_or_brake_and_cleans_on_clean_merge(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = _make_manifest([_make_card("C1", touch_paths=["scripts/blueprint/c1.py"])])
            _setup_fake_repo(root, manifest)
            wt_dir = root / ".local-dev" / "blueprint-worktrees" / "bp-cloud-test" / "C1"
            wt_dir.mkdir(parents=True, exist_ok=True)
            marker = wt_dir / "debug.log"
            marker.write_text("keep on fail/brake", encoding="utf-8")

            mode = {"state": "drift"}

            def runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if "view" in cmd:
                    files = (
                        [{"path": "scripts/blueprint/c1.py"}, {"path": "packages/cloud/src/runtime/router.ts"}]
                        if mode["state"] == "drift"
                        else [{"path": "scripts/blueprint/c1.py"}]
                    )
                    return cli.CmdResult(0, json.dumps({
                        "state": "MERGED",
                        "mergeCommit": {"oid": "eeee5555"},
                        "files": files,
                    }), "")
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "eeee5555\n", "")
                if cmd[:3] == ["git", "merge-base", "--is-ancestor"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "show"]:
                    return cli.CmdResult(0, json.dumps(manifest), "")
                if cmd[:3] == ["git", "worktree", "remove"]:
                    return cli.CmdResult(1, "", "not a real worktree")
                if cmd[:3] == ["git", "worktree", "prune"]:
                    return cli.CmdResult(0, "", "")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            rec_failed = cli.record_card_result(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                receipt_raw=json.dumps({"cardId": "C1", "status": "failed", "blockedReason": "test red", "summary": "failed"}),
                cleanup_wt=True,
                runner=runner,
            )
            self.assertEqual(rec_failed["removedWorktrees"], [])
            self.assertTrue(marker.is_file())

            rec_drift = cli.record_card_result(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                receipt_raw=json.dumps({"cardId": "C1", "status": "merged", "prNumber": 70, "netProdLines": -1, "summary": "merged"}),
                prev_origin_main_sha="aaaa1111",
                cleanup_wt=True,
                runner=runner,
            )
            self.assertTrue(rec_drift["brake"]["stop"])
            self.assertEqual(rec_drift["removedWorktrees"], [])
            self.assertTrue(marker.is_file())

            mode["state"] = "clean"
            rec_clean = cli.record_card_result(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                receipt_raw=json.dumps({"cardId": "C1", "status": "merged", "prNumber": 71, "netProdLines": -1, "summary": "merged"}),
                prev_origin_main_sha="aaaa1111",
                cleanup_wt=True,
                runner=runner,
            )
            self.assertFalse(rec_clean["brake"]["stop"])
            self.assertEqual(rec_clean["removedWorktrees"], [str(wt_dir)])
            self.assertFalse(wt_dir.exists())

    def test_prepare_worktree_refuses_to_reset_local_branch_ahead_of_origin_main(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            origin_bare = base / "origin.git"
            repo = base / "repo"
            subprocess.run(["git", "init", "--bare", str(origin_bare)], check=True, capture_output=True)
            subprocess.run(["git", "init", "-b", "main", str(repo)], check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
            (repo / "README.md").write_text("init\n", encoding="utf-8")
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "remote", "add", "origin", str(origin_bare)], cwd=repo, check=True)
            subprocess.run(["git", "push", "-u", "origin", "main"], cwd=repo, check=True, capture_output=True)

            subprocess.run(["git", "checkout", "-b", "feat/unpushed"], cwd=repo, check=True, capture_output=True)
            (repo / "wip.txt").write_text("keep me\n", encoding="utf-8")
            subprocess.run(["git", "add", "wip.txt"], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-m", "wip"], cwd=repo, check=True, capture_output=True)
            wip_sha = subprocess.run(
                ["git", "rev-parse", "HEAD"], cwd=repo, capture_output=True, text=True, check=True
            ).stdout.strip()
            subprocess.run(["git", "checkout", "main"], cwd=repo, check=True, capture_output=True)

            card_unpushed = _make_card("C1", branch="feat/unpushed")
            with self.assertRaisesRegex(RuntimeError, "ahead of origin/main"):
                cli.prepare_worktree(repo, "bp-wt", card_unpushed, resume_branch=False)

            after_sha = subprocess.run(
                ["git", "rev-parse", "refs/heads/feat/unpushed"], cwd=repo, capture_output=True, text=True, check=True
            ).stdout.strip()
            self.assertEqual(after_sha, wip_sha)

            subprocess.run(["git", "branch", "feat/stale", "origin/main"], cwd=repo, check=True)
            card_stale = _make_card("C2", branch="feat/stale")
            wt_path = cli.prepare_worktree(repo, "bp-wt", card_stale, resume_branch=False)
            self.assertTrue(wt_path.is_dir())
            cli.cleanup_worktree(repo, "bp-wt", card_id="C2")

    def test_max_parallel_emits_execute_wave_for_fresh_and_owned_prs_and_respects_wall_floor(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = _make_manifest(
                [
                    _make_card("A", branch="feat/a", touch_paths=["packages/cloud/src/a.ts"]),
                    _make_card("B", branch="feat/b", touch_paths=["packages/admin/src/b.js"]),
                    _make_card("C", branch="feat/c", touch_paths=["packages/workstation/src/c.ts"]),
                ],
                brakes={"maxCardsPerRun": 2, "maxAttemptsPerCard": 5},
            )
            _setup_fake_repo(root, manifest)
            state: dict[str, Any] = {"open_prs": []}

            def runner(cmd: list[str], _cwd: Path) -> cli.CmdResult:
                if cmd[:2] == ["git", "fetch"]:
                    return cli.CmdResult(0, "", "")
                if cmd[:2] == ["git", "rev-parse"]:
                    return cli.CmdResult(0, "aaaa1111\n", "")
                if cmd[-3:] == ["gh", "auth", "status"]:
                    return cli.CmdResult(0, "ok\n", "")
                if "list" in cmd and "pr" in cmd:
                    return cli.CmdResult(0, json.dumps(state["open_prs"]), "")
                if cmd[:2] == ["git", "show"]:
                    return cli.CmdResult(0, json.dumps(manifest), "")
                if "view" in cmd and "201" in cmd:
                    return cli.CmdResult(0, json.dumps({
                        "number": 201, "headRefOid": "h201", "headRefName": "feat/a",
                        "isCrossRepository": False, "isDraft": False, "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN",
                    }), "")
                if "view" in cmd and "202" in cmd:
                    return cli.CmdResult(0, json.dumps({
                        "number": 202, "headRefOid": "h202", "headRefName": "feat/b",
                        "isCrossRepository": False, "isDraft": False, "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN",
                    }), "")
                if "scripts/pr-merge.mjs" in cmd and "201" in cmd:
                    return cli.CmdResult(0, json.dumps({"ok": True, "headSha": "h201", "summary": "ready"}), "")
                if "scripts/pr-merge.mjs" in cmd and "202" in cmd:
                    return cli.CmdResult(1, json.dumps({"ok": False, "stage": "remote-ci", "headSha": "h202", "summary": "failed"}), "")
                raise AssertionError(f"Unexpected cmd: {cmd}")

            # dry_run honors max_parallel capped by maxCardsPerRun=2
            dry = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                dry_run=True,
                max_parallel=4,
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(dry["nextWave"], ["A", "B"])

            # Fresh parallel wave returns execute_wave with 2 waveItems
            fresh_wave = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                new_run=True,
                max_parallel=4,
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(fresh_wave["action"], "execute_wave")
            self.assertEqual([item["card"]["id"] for item in fresh_wave["waveItems"]], ["A", "B"])
            self.assertIn("--auto-update-behind", fresh_wave["waveItems"][0]["prompt"])

            # Owned PRs parallel wave mixes merge_owned_pr and resume_repair execute_card
            state["open_prs"] = [
                {"number": 201, "title": "A", "url": "https://example/201", "headRefName": "feat/a"},
                {"number": 202, "title": "B", "url": "https://example/202", "headRefName": "feat/b"},
            ]
            owned_wave = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(owned_wave["action"], "execute_wave")
            actions = {item["card"]["id"]: item["action"] for item in owned_wave["waveItems"]}
            self.assertEqual(actions, {"A": "merge_owned_pr", "B": "execute_card"})

            # max_parallel=1 keeps single-card backward-compatible action
            state["open_prs"] = []
            single = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                new_run=True,
                max_parallel=1,
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(single["action"], "execute_card")

            # Fresh run (elapsed == 0) clamps floor to max_wall so intentional small budgets can start
            small_fresh = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                new_run=True,
                max_wall_seconds=100,
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(small_fresh["action"], "execute_card")

            # Simulated elapsed time mid-run enforces the full 120s floor
            from datetime import datetime, timedelta, timezone

            sess_file = cli._session_path(root, "bp-cloud-test")
            sess = json.loads(sess_file.read_text(encoding="utf-8"))
            sess["startedAt"] = (datetime.now(timezone.utc) - timedelta(seconds=20)).isoformat(timespec="milliseconds")
            sess_file.write_text(json.dumps(sess, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            wall_stop = cli.plan_next_step(
                repo_root=root,
                manifest_rel="docs/blueprints/test.manifest.json",
                new_run=False,
                max_wall_seconds=100,
                runner=runner,
                is_cloud_devbox=True,
            )
            self.assertEqual(wall_stop["action"], "stop")
            self.assertEqual(wall_stop["brake"]["code"], "RUN_BUDGET_REACHED")
            self.assertEqual(wall_stop["brake"]["details"]["minWaveWallSeconds"], cli.MIN_WAVE_WALL_SECONDS)

            # Workflow _check_run_budget clamps floors on fresh zero-elapsed/zero-spent runs and enforces them mid-run
            wf_src = (SCRIPT_DIR / "run_blueprint_workflow.py").read_text(encoding="utf-8")
            wf_cut = wf_src.index("\nresult = await main()")

            fake_now = {"val": 1000.0}
            fake_spent = {"total": 0}
            wf_ns: dict[str, Any] = {
                "__name__": "wf_budget_test",
                "args": {},
                "WORKSPACES": [str(root)],
                "agent": lambda *a, **kw: None,
                "parallel": lambda *a, **kw: None,
                "phase": lambda *a, **kw: None,
                "log": lambda *a, **kw: None,
                "tokens_used": lambda: {"total_tokens": fake_spent["total"]},
                "with_budget": lambda fn, **kw: fn(),
                "BudgetExceeded": RuntimeError,
            }
            exec(compile(wf_src[:wf_cut], str(SCRIPT_DIR / "run_blueprint_workflow.py"), "exec"), wf_ns)
            orig_monotonic = wf_ns["time"].monotonic
            wf_ns["time"].monotonic = lambda: fake_now["val"]
            try:
                ok_fresh, rem_w, rem_t = wf_ns["_check_run_budget"](1000.0, 60, 500_000)
                self.assertIsNone(ok_fresh)
                self.assertEqual(rem_w, 60)
                self.assertEqual(rem_t, 500_000)

                # Sub-second elapsed still has elapsed_int == 0 and allows fresh small budget
                fake_now["val"] = 1000.2
                ok_subsec, _, _ = wf_ns["_check_run_budget"](1000.0, 60, 500_000)
                self.assertIsNone(ok_subsec)

                # Mid-run (elapsed >= 1s) enforces full MIN_WAVE_WALL_SECONDS=120
                fake_now["val"] = 1001.0
                stop_wall, _, _ = wf_ns["_check_run_budget"](1000.0, 60, 500_000)
                self.assertIsNotNone(stop_wall)
                self.assertEqual(stop_wall["code"], "RUN_BUDGET_REACHED")

                # Mid-run (spent > 0) enforces full MIN_WAVE_TOKENS=1_000_000
                fake_now["val"] = 1000.0
                fake_spent["total"] = 1
                stop_tok, _, _ = wf_ns["_check_run_budget"](1000.0, 60, 500_000)
                self.assertIsNotNone(stop_tok)
                self.assertEqual(stop_tok["code"], "RUN_BUDGET_REACHED")
            finally:
                wf_ns["time"].monotonic = orig_monotonic


if __name__ == "__main__":
    unittest.main()
