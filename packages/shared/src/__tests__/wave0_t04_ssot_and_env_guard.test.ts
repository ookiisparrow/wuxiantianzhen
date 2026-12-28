import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DOUDIAN_API_ENDPOINTS } from "../doudian/endpoints.ts";
import * as riskTokensNamespace from "../doudian/riskTokens.ts";
import * as sharedNamespace from "../index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

type JsLexerMod = {
  lexJsTs: (src: string) => { codeNoComments: string };
};

async function loadJsLexer(): Promise<JsLexerMod> {
  const lexerUrl = pathToFileURL(path.join(ROOT, "scripts/audit/js-lexer.mjs")).href;
  return (await import(lexerUrl)) as JsLexerMod;
}

const REQUIRED_DOUDIAN_PATHS = [
  "/order/torder/checkIsAllowExport",
  "/order/torder/export",
  "/order/torder/queryDownloadStatus",
  "/order/torder/exportHistory/downloadfile",
  "/api/sc/onlinedeliver/settlement/ExportSettlementList",
  "/api/sc/onlinedeliver/settlement/ListExportSettlementTask",
  "/stock/manage/edit",
  "/product/tproduct/updateStock",
] as const;

test("T04-1: all 8 remaining Doudian API paths live in endpoints.ts with 0 hardcoded path literals in exportCenterDriver.ts or riskForensics.ts", async () => {
  const { lexJsTs } = await loadJsLexer();
  const endpointValues = new Set<string>(Object.values(DOUDIAN_API_ENDPOINTS));
  const missingFromEndpoints = REQUIRED_DOUDIAN_PATHS.filter((p) => !endpointValues.has(p));
  assert.deepEqual(
    missingFromEndpoints,
    [],
    `Missing Doudian API paths in packages/shared/src/doudian/endpoints.ts: ${missingFromEndpoints.join(", ")}`,
  );

  const targetFiles = [
    "packages/workstation/src/ego/exportCenterDriver.ts",
    "packages/workstation/src/ego/riskForensics.ts",
  ] as const;

  const hardcodedHits: string[] = [];
  for (const rel of targetFiles) {
    const code = lexJsTs(fs.readFileSync(path.join(ROOT, rel), "utf8")).codeNoComments;
    for (const apiPath of REQUIRED_DOUDIAN_PATHS) {
      const escaped = apiPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const exactPathRe = new RegExp(`${escaped}(?![A-Za-z0-9_/-])`);
      if (exactPathRe.test(code)) {
        hardcodedHits.push(`${rel} -> ${apiPath}`);
      }
    }
  }
  assert.deepEqual(
    hardcodedHits,
    [],
    `Hardcoded Doudian API path literals remain in workstation files: ${hardcodedHits.join("; ")}`,
  );
});

test("T04-2: DOUDIAN_LOGIN_URL_RE and DOUDIAN_AUTH_REDIRECT_URL_RE live in shared/src/doudian/riskTokens.ts and are not defined as regex literals in doudianRiskRules.ts", async () => {
  const { lexJsTs } = await loadJsLexer();
  const riskTokens = riskTokensNamespace as Record<string, unknown>;
  const sharedExports = sharedNamespace as Record<string, unknown>;

  for (const name of ["DOUDIAN_LOGIN_URL_RE", "DOUDIAN_AUTH_REDIRECT_URL_RE"] as const) {
    assert.equal(
      riskTokens[name] instanceof RegExp,
      true,
      `packages/shared/src/doudian/riskTokens.ts must export ${name} as a RegExp`,
    );
    assert.equal(
      sharedExports[name] instanceof RegExp,
      true,
      `@wxtz/shared must re-export ${name} as a RegExp`,
    );
  }

  const riskRulesRel = "packages/workstation/src/rules/doudianRiskRules.ts";
  const riskRulesCode = lexJsTs(fs.readFileSync(path.join(ROOT, riskRulesRel), "utf8")).codeNoComments;
  for (const name of ["DOUDIAN_LOGIN_URL_RE", "DOUDIAN_AUTH_REDIRECT_URL_RE"] as const) {
    const localRegexDefRe = new RegExp(`\\b${name}\\b\\s*=\\s*(?:\\/[^\\n]+\\/[dgimsuvy]*|new\\s+RegExp\\s*\\()`);
    assert.equal(
      localRegexDefRe.test(riskRulesCode),
      false,
      `${riskRulesRel} must import/re-export ${name} from @wxtz/shared instead of defining a local regex`,
    );
  }
});

test("T04-3: business_clock_guard.test.ts tightens autopilotEngine.ts CST HH:MM ceiling to <= 3", async () => {
  const { lexJsTs } = await loadJsLexer();
  const guardRel = "packages/shared/src/__tests__/business_clock_guard.test.ts";
  const code = lexJsTs(fs.readFileSync(path.join(ROOT, guardRel), "utf8")).codeNoComments;
  const allowMatch = code.match(/["'`]packages\/workstation\/src\/autopilotEngine\.ts["'`]\s*:\s*(\d+)/);
  const ceiling = allowMatch ? Number(allowMatch[1]) : 0;
  assert.ok(
    ceiling <= 3,
    `Expected packages/workstation/src/autopilotEngine.ts ceiling <= 3 in ${guardRel}, got ${ceiling}`,
  );
});

test("T04-4: zero hardcoded /Users/sparrow paths in .githooks/pre-commit, .githooks/pre-push, and scripts/check-remote-ci.mjs", () => {
  const targetFiles = [
    ".githooks/pre-commit",
    ".githooks/pre-push",
    "scripts/check-remote-ci.mjs",
  ] as const;

  const hits: string[] = [];
  for (const rel of targetFiles) {
    const raw = fs.readFileSync(path.join(ROOT, rel), "utf8");
    if (raw.includes("/Users/sparrow")) {
      hits.push(rel);
    }
  }
  assert.deepEqual(
    hits,
    [],
    `Hardcoded /Users/sparrow path found in: ${hits.join(", ")}`,
  );
});

function createGuardEnvFixtureRepo(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t04-guard-env-"));
  fs.mkdirSync(path.join(tmpRoot, "scripts"), { recursive: true });
  for (const entry of fs.readdirSync(path.join(ROOT, "scripts"), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".mjs")) {
      fs.copyFileSync(path.join(ROOT, "scripts", entry.name), path.join(tmpRoot, "scripts", entry.name));
    }
  }
  const filesToCopy = [
    "package.json",
    "AGENTS.md",
    "README.md",
    "cloudbaserc.json",
    "cloudbaserc.prod.json",
    "packages/mp-weaver/project.config.json",
    "packages/mp-weaver/app.ts",
    "packages/mp-buyer/project.config.json",
    "packages/mp-buyer/app.ts",
  ] as const;
  for (const rel of filesToCopy) {
    const src = path.join(ROOT, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(tmpRoot, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  fs.mkdirSync(path.join(tmpRoot, "archive"), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, "archive/.keep"), "");

  execFileSync("git", ["init", "-q"], { cwd: tmpRoot });
  execFileSync("git", ["config", "user.email", "test@wxtz.local"], { cwd: tmpRoot });
  execFileSync("git", ["config", "user.name", "test"], { cwd: tmpRoot });
  execFileSync("git", ["add", "-A"], { cwd: tmpRoot });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: tmpRoot });
  return tmpRoot;
}

test("T04-5: scripts/guard-env.mjs enforces concrete prod IDs in normal mode (without --release) and fails closed on git errors", () => {
  const baseRepo = createGuardEnvFixtureRepo();
  try {
    const runGuard = (repoDir: string, envOverrides?: NodeJS.ProcessEnv) =>
      spawnSync(process.execPath, [path.join(repoDir, "scripts/guard-env.mjs")], {
        cwd: repoDir,
        encoding: "utf8",
        env: { ...process.env, ...envOverrides },
      });

    const cleanRes = runGuard(baseRepo);
    assert.equal(
      cleanRes.status,
      0,
      `Expected clean fixture repo to pass guard-env.mjs, got exit=${String(cleanRes.status)} stderr=${cleanRes.stderr}`,
    );

    const badWeaverAppIdRepo = createGuardEnvFixtureRepo();
    try {
      const weaverCfgPath = path.join(badWeaverAppIdRepo, "packages/mp-weaver/project.config.json");
      const weaverCfg = JSON.parse(fs.readFileSync(weaverCfgPath, "utf8")) as Record<string, unknown>;
      weaverCfg.appid = "wx0000000000000000";
      fs.writeFileSync(weaverCfgPath, `${JSON.stringify(weaverCfg, null, 2)}\n`);
      const badAppRes = runGuard(badWeaverAppIdRepo);
      assert.notEqual(
        badAppRes.status,
        0,
        "guard-env.mjs (normal mode without --release) must reject non-prod appid in packages/mp-weaver/project.config.json",
      );
    } finally {
      fs.rmSync(badWeaverAppIdRepo, { recursive: true, force: true });
    }

    const badProdEnvRepo = createGuardEnvFixtureRepo();
    try {
      for (const rcName of ["cloudbaserc.json", "cloudbaserc.prod.json"] as const) {
        const rcPath = path.join(badProdEnvRepo, rcName);
        const rawRc = fs.readFileSync(rcPath, "utf8").replaceAll("cloud1-d8g0zdtwsc86f0ed8", "cloud1-0000000000000000");
        fs.writeFileSync(rcPath, rawRc);
      }
      const badEnvRes = runGuard(badProdEnvRepo);
      assert.notEqual(
        badEnvRes.status,
        0,
        "guard-env.mjs (normal mode without --release) must reject non-prod envId in cloudbaserc.prod.json",
      );
    } finally {
      fs.rmSync(badProdEnvRepo, { recursive: true, force: true });
    }

    const fakeGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t04-fake-git-"));
    try {
      const fakeGitBin = path.join(fakeGitDir, "git");
      fs.writeFileSync(fakeGitBin, "#!/bin/sh\necho 'fatal: simulated git failure' >&2\nexit 128\n", { mode: 0o755 });
      const gitErrRes = runGuard(baseRepo, { PATH: `${fakeGitDir}:${process.env.PATH ?? ""}` });
      assert.notEqual(
        gitErrRes.status,
        0,
        "guard-env.mjs must fail closed (exit != 0) when git execution errors instead of warning and passing",
      );
    } finally {
      fs.rmSync(fakeGitDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(baseRepo, { recursive: true, force: true });
  }
});

test("T04-6: scripts/guard-env.mjs enforces tracked Markdown path whitelist and allows approved docs", () => {
  const repo = createGuardEnvFixtureRepo();
  try {
    const runGuard = () =>
      spawnSync(process.execPath, [path.join(repo, "scripts/guard-env.mjs")], {
        cwd: repo,
        encoding: "utf8",
      });

    // Allowed paths pass
    const allowedDocs = [
      "CHANGELOG.md",
      "CLAUDE.md",
      "design/DESIGN.md",
      ".github/PULL_REQUEST_TEMPLATE.md",
      ".agents/skills/demo/SKILL.md",
      "docs/01-spec.md",
      "docs/review/notes.md",
      "docs/blueprints/README.md",
      "formal/demo-model/README.md",
    ];
    for (const rel of allowedDocs) {
      const dst = path.join(repo, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, "# ok\n", "utf8");
    }
    execFileSync("git", ["add", ...allowedDocs], { cwd: repo });
    assert.equal(runGuard().status, 0, "Whitelisted tracked markdown paths must pass guard:env");

    // Untracked temp markdown is ignored by tracked whitelist
    fs.writeFileSync(path.join(repo, "TEMP_NOTES.md"), "# temp\n", "utf8");
    assert.equal(runGuard().status, 0, "Untracked markdown must not fail tracked whitelist");

    // Unauthorized tracked root SUMMARY.md must fail
    fs.writeFileSync(path.join(repo, "SUMMARY.md"), "# rogue summary\n", "utf8");
    execFileSync("git", ["add", "SUMMARY.md"], { cwd: repo });
    const badRoot = runGuard();
    assert.notEqual(badRoot.status, 0, "Tracked root SUMMARY.md must be blocked by guard:env");
    assert.match(badRoot.stderr, /SUMMARY\.md/);

    // Remove rogue root doc, verify unnumbered docs/NOTES.md and unknown docs/random/REPORT.md fail
    execFileSync("git", ["rm", "-f", "SUMMARY.md"], { cwd: repo });
    for (const rogue of ["docs/NOTES.md", "docs/random/REPORT.md"]) {
      const dst = path.join(repo, rogue);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, "# rogue\n", "utf8");
      execFileSync("git", ["add", rogue], { cwd: repo });
      const res = runGuard();
      assert.notEqual(res.status, 0, `Tracked ${rogue} must be blocked by guard:env`);
      assert.match(res.stderr, new RegExp(rogue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      execFileSync("git", ["rm", "-f", rogue], { cwd: repo });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
