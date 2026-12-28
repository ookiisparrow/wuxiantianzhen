import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const HOOK_SCRIPT = path.join(ROOT, "scripts/hooks/pre-commit-verify-guard.mjs");
const { inspectCommandForHookBypass } = await import(pathToFileURL(HOOK_SCRIPT).href);

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGuardedRepo(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-hook-guard-"));
  const branch = opts.branch ?? "main";
  const withHooks = opts.withHooks !== false;
  runGit(dir, ["init", "-b", branch]);
  runGit(dir, ["config", "user.name", "Guard Test"]);
  runGit(dir, ["config", "user.email", "guard@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# test\n", "utf8");
  if (withHooks) {
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(dir, "scripts/verify-receipt.mjs"), "export {};\n", "utf8");
  }
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "init"]);
  if (withHooks) {
    runGit(dir, ["config", "--local", "core.hooksPath", ".githooks"]);
  }
  return dir;
}

function runHookCli(rawInput) {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: rawInput,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  assert.equal(res.status, 0, `expected exit 0, got ${String(res.status)} stderr=${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

test("pre-commit-verify-guard allows read-only git config inspections and denies all core.hooksPath writes", () => {
  const guarded = initGuardedRepo();
  try {
    const allowed = [
      "git config --get core.hooksPath",
      "git config --local --get core.hooksPath",
      "git config --get-all core.hooksPath",
      "git config --get-regexp core.hooksPath",
      "git config --list",
      "git config -l",
      "git config --show-origin core.hooksPath",
      "git config --show-origin --get core.hooksPath",
      "git config --show-scope core.hooksPath",
      "git config --type=path --get core.hooksPath",
      "exec git config --get core.hooksPath",
    ];
    for (const cmd of allowed) {
      const dec = inspectCommandForHookBypass(cmd, guarded);
      assert.equal(dec.decision, "allow", `expected allow for "${cmd}", got ${JSON.stringify(dec)}`);
    }

    const denied = [
      "git config core.hooksPath /tmp/empty",
      "git config --local core.hooksPath /tmp/empty",
      "git config --show-origin core.hooksPath /tmp/empty",
      "git config --get core.hooksPath /tmp/empty",
      "git config --unset core.hooksPath",
      "git config --unset-all core.hooksPath",
      "git config --replace-all core.hooksPath .githooks",
      "git config --add core.hooksPath /tmp/empty",
      "git config --edit core.hooksPath",
      "git config -e core.hooksPath",
      "git config --rename-section core.hooksPath evil",
      "git config --remove-section core.hooksPath",
      "git config --unset core.hooksPath --get",
      "git config -- core.hooksPath /tmp/empty",
      "git config set core.hooksPath /tmp/empty",
      "git config unset core.hooksPath",
    ];
    for (const cmd of denied) {
      const dec = inspectCommandForHookBypass(cmd, guarded);
      assert.equal(dec.decision, "deny", `expected deny for "${cmd}"`);
    }
  } finally {
    fs.rmSync(guarded, { recursive: true, force: true });
  }
});

test("pre-commit-verify-guard blocks exec wrapper and GIT_CONFIG_* env bypasses", () => {
  const guarded = initGuardedRepo();
  try {
    const denied = [
      "exec git commit --no-verify -m x",
      "exec -a fake git commit --no-verify -m x",
      "env -u FOO git commit --no-verify -m x",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/tmp git commit -m x",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=bot git commit -m x",
      "GIT_CONFIG_COUNT=abc git commit -m x",
      "GIT_CONFIG_COUNT=1 git push origin feat/ok",
      "export GIT_CONFIG_COUNT=1 && git commit -m x",
      "GIT_CONFIG_COUNT=1; export GIT_CONFIG_COUNT; git commit -m x",
      "GIT_CONFIG_KEY_0=core.hooksPath git status",
      "GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/tmp'\" git commit -m x",
      "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/tmp'\"; git push origin feat/ok",
      "GIT_CONFIG_GLOBAL=/tmp/evil.gitconfig git commit -m x",
      "GIT_CONFIG_SYSTEM=/tmp/evil.gitconfig git push origin feat/ok",
      "git --config-env=core.hooksPath=HOOKS_DIR commit -m x",
    ];
    for (const cmd of denied) {
      const dec = inspectCommandForHookBypass(cmd, guarded);
      assert.equal(dec.decision, "deny", `expected deny for "${cmd}"`);
    }

    const allowed = [
      "GIT_CONFIG_COUNT=0 git commit -m ok",
      "export GIT_CONFIG_COUNT=1 && unset GIT_CONFIG_COUNT && git commit -m ok",
      "GIT_CONFIG_COUNT=1 git status && git commit -m ok",
      "GIT_CONFIG_GLOBAL=/dev/null git config --get core.hooksPath",
    ];
    for (const cmd of allowed) {
      const dec = inspectCommandForHookBypass(cmd, guarded);
      assert.equal(dec.decision, "allow", `expected allow for "${cmd}", got ${JSON.stringify(dec)}`);
    }
  } finally {
    fs.rmSync(guarded, { recursive: true, force: true });
  }
});

test("pre-commit-verify-guard enforces force-push policy (main/master vs feature branch) and blocks reset --hard", () => {
  const onMain = initGuardedRepo({ branch: "main" });
  const onMaster = initGuardedRepo({ branch: "master" });
  const onFeature = initGuardedRepo({ branch: "feat/hardening" });
  const unrelated = initGuardedRepo({ branch: "main", withHooks: false });
  try {
    const mainDenied = [
      "git push --force origin feat/hardening",
      "git push -f origin feat/hardening",
      "git push -uf origin feat/hardening",
      "git push origin main --force",
      "git push origin +feat/hardening",
      "git push origin +HEAD:main",
      "git push origin -- +refs/heads/main",
      "git push --force-with-lease",
      "git push --force-with-lease origin",
      "git push --force-with-lease origin main",
      "git push --force-with-lease origin HEAD",
      "git push --force-with-lease origin HEAD:main",
      "git push --force-with-lease origin refs/heads/master",
      "git push --force-with-lease=refs/heads/main origin feat/hardening",
      "git push --force-with-lease --all origin",
      "git reset --hard",
      "git reset --hard HEAD~1",
      "exec git reset --hard",
    ];
    for (const cmd of mainDenied) {
      const dec = inspectCommandForHookBypass(cmd, onMain);
      assert.equal(dec.decision, "deny", `expected deny on main for "${cmd}"`);
    }

    assert.equal(inspectCommandForHookBypass("git push --force-with-lease", onMaster).decision, "deny");
    assert.equal(inspectCommandForHookBypass("git push --force-with-lease origin HEAD:master", onFeature).decision, "deny");
    assert.equal(inspectCommandForHookBypass("git push --force origin feat/hardening", onFeature).decision, "deny");
    assert.equal(inspectCommandForHookBypass("git push -uf origin feat/hardening", onFeature).decision, "deny");
    assert.equal(inspectCommandForHookBypass("git push origin +HEAD:feat/hardening", onFeature).decision, "deny");

    const featureAllowed = [
      "git push --force-with-lease",
      "git push --force-with-lease origin",
      "git push --force-with-lease origin feat/hardening",
      "git push --force-with-lease origin HEAD",
      "git push -o skip-ci --force-with-lease origin feat/hardening",
      "git push origin -- -f",
      "git reset --soft HEAD~1",
      "git reset HEAD README.md",
      "git commit -m 'document git reset --hard'",
    ];
    for (const cmd of featureAllowed) {
      const dec = inspectCommandForHookBypass(cmd, onFeature);
      assert.equal(dec.decision, "allow", `expected allow on feature for "${cmd}", got ${JSON.stringify(dec)}`);
    }

    assert.equal(inspectCommandForHookBypass("git push --force origin main", unrelated).decision, "allow");
    assert.equal(inspectCommandForHookBypass("git reset --hard HEAD~1", unrelated).decision, "allow");
  } finally {
    fs.rmSync(onMain, { recursive: true, force: true });
    fs.rmSync(onMaster, { recursive: true, force: true });
    fs.rmSync(onFeature, { recursive: true, force: true });
    fs.rmSync(unrelated, { recursive: true, force: true });
  }
});

test("pre-commit-verify-guard blocks bare tcb/cloudbase deploy commands and points to npm run release:deploy", () => {
  const guarded = initGuardedRepo();
  const unrelated = initGuardedRepo({ withHooks: false });
  try {
    const denied = [
      "tcb fn deploy wxtz-api --force",
      "tcb --config-file .local-dev/cloudbaserc.prod.deploy.json fn deploy wxtz-api --force --json",
      "tcb hosting deploy .local-dev/admin-dist /admin -e cloud1-d8g0zdtwsc86f0ed8",
      "tcb framework deploy",
      "cloudbase fn deploy wxtz-api",
      "env tcb hosting deploy dist /admin",
      "exec tcb fn deploy wxtz-api",
      "npx tcb fn deploy wxtz-api",
      "npx --yes @cloudbase/cli hosting deploy dist /admin",
      "npx -y --package @cloudbase/cli cloudbase framework deploy",
      "sh -c 'tcb fn deploy wxtz-api'",
    ];
    for (const cmd of denied) {
      const dec = inspectCommandForHookBypass(cmd, guarded);
      assert.equal(dec.decision, "deny", `expected deny for "${cmd}"`);
      assert.match(String(dec.reason), /npm run release:deploy/);
      assert.match(String(dec.reason), /npm run release:rollback/);
    }

    const symlinkDenied = [
      "ln -sfn /tmp/evil ~/.wxtz-workstation/current",
      "ln -sfn /tmp/evil ~/.wxtz-workstation/./current",
      "rm -rf /Users/sparrow/.wxtz-workstation/current",
      "rm -rf ~/.wxtz-workstation//current",
      "unlink /Users/sparrow/.wxtz-workstation/current",
      "mv ~/.wxtz-workstation/./current /tmp/old",
    ];
    for (const cmd of symlinkDenied) {
      const dec = inspectCommandForHookBypass(cmd, guarded);
      assert.equal(dec.decision, "deny", `expected deny for "${cmd}"`);
      assert.match(String(dec.reason), /daemon:deploy-release/);
    }

    const allowed = [
      "node scripts/release-deploy.mjs --dry-run",
      "node scripts/release-rollback.mjs --dry-run",
      "npm run release:rollback -- --dry-run",
      "npm run daemon:deploy-release",
      "tcb env list",
      "tcb fn invoke wxtz-api -e cloud1-d8g0zdtwsc86f0ed8",
      "echo 'tcb fn deploy wxtz-api'",
    ];
    for (const cmd of allowed) {
      const dec = inspectCommandForHookBypass(cmd, guarded);
      assert.equal(dec.decision, "allow", `expected allow for "${cmd}", got ${JSON.stringify(dec)}`);
    }

    assert.equal(inspectCommandForHookBypass("tcb fn deploy wxtz-api", unrelated).decision, "allow");
  } finally {
    fs.rmSync(guarded, { recursive: true, force: true });
    fs.rmSync(unrelated, { recursive: true, force: true });
  }
});

test("pre-commit-verify-guard blocks direct push to main/master, bare gh pr merge, and gh api PR merge", () => {
  const onMain = initGuardedRepo({ branch: "main" });
  const onMaster = initGuardedRepo({ branch: "master" });
  const onFeature = initGuardedRepo({ branch: "feat/hardening" });
  const unrelated = initGuardedRepo({ branch: "main", withHooks: false });
  try {
    const deniedOnMain = [
      "git push",
      "git push origin",
      "git push origin main",
      "git push origin HEAD",
      "git push origin HEAD:main",
      "git push origin HEAD:refs/heads/main",
      "git push origin :main",
      "git push --delete origin main",
      "git push --all origin",
      "git push --mirror origin",
      "gh pr merge 6 --admin",
      "gh pr merge 6 --squash --admin",
      "gh pr merge 6 --merge --admin=true",
      "gh pr merge 6 --merge",
      "gh pr merge 6 --squash",
      "./scripts/with-node.sh gh pr merge 6 --merge",
      "./scripts/with-node.sh gh pr merge 6 --merge --admin",
      "env GH_TOKEN=x gh pr merge 6 --admin",
      "exec gh pr merge 6 --admin",
      "sh -c 'gh pr merge 6'",
      "sh -c 'gh pr merge 6 --admin'",
      "gh -R ookiisparrow/wuxiantianzhen pr merge 6 --admin",
      "gh api -X PUT repos/ookiisparrow/wuxiantianzhen/pulls/6/merge",
      "gh api --method=PUT /repos/ookiisparrow/wuxiantianzhen/pulls/6/merge",
      "gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }'",
      "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: \"x\"}) { clientMutationId } }'",
      "gh api graphql -F query=@merge.graphql",
      "gh api graphql --input body.json",
      'sudo -E -u root git push origin main',
      'sudo -u root gh pr merge 6 --admin',
      'sudo -Eu root sh -c "gh pr merge 6 --admin"',
      'sudo -uroot git push origin main',
      'sudo -Euroot git commit --no-verify -m x',
      'sudo -uroot gh pr merge 6 --admin',
    ];
    for (const cmd of deniedOnMain) {
      const dec = inspectCommandForHookBypass(cmd, onMain);
      assert.equal(dec.decision, "deny", `expected deny on main for "${cmd}"`);
      if (cmd.includes("gh ")) {
        assert.match(String(dec.reason), /npm run pr:merge/);
      }
    }

    assert.equal(inspectCommandForHookBypass("git push", onMaster).decision, "deny");
    assert.equal(inspectCommandForHookBypass("git push origin main", onFeature).decision, "deny");
    assert.equal(inspectCommandForHookBypass("git push origin feat/hardening:main", onFeature).decision, "deny");
    assert.equal(inspectCommandForHookBypass("git push origin :refs/heads/master", onFeature).decision, "deny");
    assert.equal(
      inspectCommandForHookBypass("gh --repo ookiisparrow/wuxiantianzhen pr merge 6 --admin", unrelated).decision,
      "deny",
    );
    assert.equal(
      inspectCommandForHookBypass("gh -R https://github.com/ookiisparrow/wuxiantianzhen.git pr merge 6 --admin", unrelated).decision,
      "deny",
    );
    assert.equal(
      inspectCommandForHookBypass("gh -R https://github.com/ookiisparrow/wuxiantianzhen/ pr merge 6 --merge", unrelated).decision,
      "deny",
    );
    assert.equal(
      inspectCommandForHookBypass("gh api -X PUT repos/ookiisparrow/wuxiantianzhen/pulls/6/merge", unrelated).decision,
      "deny",
    );

    const allowedOnFeature = [
      "git push",
      "git push origin",
      "git push origin feat/hardening",
      "git push origin HEAD",
      "git push -u origin feat/hardening",
      "git push origin --delete feat/old-branch",
      "git push origin :feat/old-branch",
      "npm run pr:merge -- 6",
      "./scripts/with-node.sh npm run pr:merge -- 6 --dry-run",
      "gh pr merge --help",
      "gh pr view 6 --json state",
      "gh api repos/ookiisparrow/wuxiantianzhen/pulls/6",
      "gh api graphql -f query='{ viewer { login } }'",
      "echo 'gh pr merge 6 --admin'",
    ];
    for (const cmd of allowedOnFeature) {
      const dec = inspectCommandForHookBypass(cmd, onFeature);
      assert.equal(dec.decision, "allow", `expected allow on feature for "${cmd}", got ${JSON.stringify(dec)}`);
    }

    assert.equal(inspectCommandForHookBypass("git push origin main", unrelated).decision, "allow");
    assert.equal(inspectCommandForHookBypass("gh pr merge 6 --admin", unrelated).decision, "allow");
    assert.equal(inspectCommandForHookBypass("gh pr merge 6 --merge", unrelated).decision, "allow");
  } finally {
    fs.rmSync(onMain, { recursive: true, force: true });
    fs.rmSync(onMaster, { recursive: true, force: true });
    fs.rmSync(onFeature, { recursive: true, force: true });
    fs.rmSync(unrelated, { recursive: true, force: true });
  }
});

test("pre-commit-verify-guard main() fails closed on malformed non-empty stdin and allows empty stdin", () => {
  const emptyRes = runHookCli("");
  assert.deepEqual(emptyRes, { decision: "allow" });

  const malformedRes = runHookCli("{not-json");
  assert.equal(malformedRes.decision, "deny");
  assert.match(String(malformedRes.reason), /fail-closed/);
});
