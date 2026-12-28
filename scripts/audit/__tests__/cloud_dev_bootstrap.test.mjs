import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const BOOTSTRAP_SCRIPT = path.join(ROOT, "scripts/bootstrap-cloud-dev.mjs");
const DOCTOR_SCRIPT = path.join(ROOT, "scripts/doctor.mjs");
const ENV_JSON_PATH = path.join(ROOT, ".agents/environment.json");

const bootstrapMod = await import(pathToFileURL(BOOTSTRAP_SCRIPT).href);
const doctorMod = await import(pathToFileURL(DOCTOR_SCRIPT).href);

const { TLA_JAR_REL_PATH, TLA_JAR_SHA256, inspectCloudDevReadiness, parseBootstrapArgs } = bootstrapMod;
const { evaluateDevPlatformChecks } = doctorMod;

test(".agents/environment.json matches run-repo-env.sh JSON object contract", () => {
  assert.equal(fs.existsSync(ENV_JSON_PATH), true);
  const parsed = JSON.parse(fs.readFileSync(ENV_JSON_PATH, "utf8"));
  assert.equal(typeof parsed, "object");
  assert.equal(Array.isArray(parsed), false);
  assert.equal(typeof parsed.install, "string");
  assert.equal(parsed.install.trim().length > 0, true);
  assert.match(parsed.install, /scripts\/bootstrap-cloud-dev\.mjs/);
});

test("parseBootstrapArgs validates supported flags and rejects unknown args", () => {
  const parsed = parseBootstrapArgs(["--check", "--non-interactive", "--json"]);
  assert.equal(parsed.check, true);
  assert.equal(parsed.nonInteractive, true);
  assert.equal(parsed.json, true);
  assert.throws(() => parseBootstrapArgs(["--bogus-flag"]), /Unknown argument/);
});

test("inspectCloudDevReadiness passes when all prerequisites match and fails closed on shallow clone, missing hooks, or bad TLA+ jar", () => {
  const makeHealthyDeps = (overrides = {}) => ({
    nodeVersion: "22.23.5",
    fsExists: () => true,
    computeSha256: () => TLA_JAR_SHA256,
    checkJava: () => ({ ok: true, major: 21, bin: "/usr/lib/jvm/java-21/bin/java" }),
    runText: (cmd, args) => {
      if (cmd === "pnpm" && args[0] === "--version") return { ok: true, status: 0, stdout: "11.21.0", stderr: "" };
      if (cmd === "git" && args[0] === "rev-parse") return { ok: true, status: 0, stdout: "false", stderr: "" };
      if (cmd === "git" && args[0] === "config") return { ok: true, status: 0, stdout: ".githooks", stderr: "" };
      return { ok: false, status: 1, stdout: "", stderr: "unexpected" };
    },
    ...overrides,
  });

  const healthy = inspectCloudDevReadiness("/tmp/fake-repo", makeHealthyDeps());
  assert.equal(healthy.ok, true, JSON.stringify(healthy.checks));

  const shallow = inspectCloudDevReadiness(
    "/tmp/fake-repo",
    makeHealthyDeps({
      runText: (cmd, args) => {
        if (cmd === "pnpm") return { ok: true, status: 0, stdout: "11.21.0", stderr: "" };
        if (cmd === "git" && args[0] === "rev-parse") return { ok: true, status: 0, stdout: "true", stderr: "" };
        if (cmd === "git" && args[0] === "config") return { ok: true, status: 0, stdout: ".githooks", stderr: "" };
        return { ok: false, status: 1, stdout: "", stderr: "" };
      },
    }),
  );
  assert.equal(shallow.ok, false);
  assert.equal(shallow.byId["git-history"].ok, false);
  assert.match(shallow.byId["git-history"].hint, /unshallow/);

  const missingHooks = inspectCloudDevReadiness(
    "/tmp/fake-repo",
    makeHealthyDeps({
      runText: (cmd, args) => {
        if (cmd === "pnpm") return { ok: true, status: 0, stdout: "11.21.0", stderr: "" };
        if (cmd === "git" && args[0] === "rev-parse") return { ok: true, status: 0, stdout: "false", stderr: "" };
        if (cmd === "git" && args[0] === "config") return { ok: false, status: 1, stdout: "", stderr: "" };
        return { ok: false, status: 1, stdout: "", stderr: "" };
      },
    }),
  );
  assert.equal(missingHooks.ok, false);
  assert.equal(missingHooks.byId["git-hooks"].ok, false);

  const badJar = inspectCloudDevReadiness(
    "/tmp/fake-repo",
    makeHealthyDeps({
      computeSha256: () => "0".repeat(64),
    }),
  );
  assert.equal(badJar.ok, false);
  assert.equal(badJar.byId["formal-toolchain"].ok, false);
  assert.match(badJar.byId["formal-toolchain"].detail, /SHA-256 mismatch/);

  const missingJar = inspectCloudDevReadiness(
    "/tmp/fake-repo",
    makeHealthyDeps({
      fsExists: (p) => !String(p).endsWith(TLA_JAR_REL_PATH),
    }),
  );
  assert.equal(missingJar.ok, false);
  assert.equal(missingJar.byId["formal-toolchain"].ok, false);
});

test("doctor.mjs evaluateDevPlatformChecks skips macOS WeChat DevTools on Linux Cloud Devbox and reports DeepSeek-only cloud policy", () => {
  const readiness = {
    ok: true,
    byId: {
      "git-history": { ok: true, detail: "full git history available", hint: "" },
      "git-hooks": { ok: true, detail: "core.hooksPath=.githooks", hint: "" },
      "formal-toolchain": { ok: true, detail: "JDK 21 + tla2tools.jar v1.7.4", hint: "" },
    },
  };

  const cloudChecks = evaluateDevPlatformChecks({
    rootDir: ROOT,
    platform: "linux",
    env: { ANTIGRAVITY_APP_DATA_DIR: "/opt/antigravity" },
    fsExists: (p) => p === "/opt/antigravity/bin/run-repo-env.sh",
    readiness,
  });
  assert.equal(cloudChecks.every((c) => c.ok), true, JSON.stringify(cloudChecks));
  const mpItem = cloudChecks.find((c) => c.label === "微信开发者工具");
  assert.equal(mpItem?.ok, true);
  assert.match(mpItem?.detail ?? "", /云端环境跳过/);
  const policyItem = cloudChecks.find((c) => c.label === "PR 合入策略");
  assert.match(policyItem?.detail ?? "", /npm run pr:merge/);
  assert.match(policyItem?.detail ?? "", /DeepSeek/);
  assert.match(policyItem?.detail ?? "", /--require-claude/);

  const macMissingMp = evaluateDevPlatformChecks({
    rootDir: ROOT,
    platform: "darwin",
    env: {},
    fsExists: () => false,
    readiness,
  });
  const macMpItem = macMissingMp.find((c) => c.label === "微信开发者工具");
  assert.equal(macMpItem?.ok, false);
});

test("inspectCloudDevReadiness resolves managed .tools/formal/jdk macOS bundle without JAVA_HOME or global java", () => {
  const fakeRoot = "/tmp/fake-macos-repo";
  const managedJdkDir = path.join(fakeRoot, ".tools/formal/jdk");
  const managedJava = path.join(managedJdkDir, "jdk-21.0.5+11", "Contents/Home/bin/java");
  const jarPath = path.join(fakeRoot, TLA_JAR_REL_PATH);
  const existingPaths = new Set([
    path.join(fakeRoot, "node_modules/typescript"),
    path.join(fakeRoot, "node_modules/oxlint"),
    path.join(fakeRoot, "node_modules/@wxtz/cloud"),
    managedJdkDir,
    managedJava,
    jarPath,
  ]);

  const res = inspectCloudDevReadiness(fakeRoot, {
    nodeVersion: "22.23.1",
    env: {},
    platform: "darwin",
    fsExists: (p) => existingPaths.has(String(p)),
    readDir: (d) =>
      String(d) === managedJdkDir
        ? [{ name: "jdk-21.0.5+11", isDirectory: () => true }]
        : [],
    computeSha256: () => TLA_JAR_SHA256,
    runText: (cmd, args) => {
      if (cmd === managedJava && args[0] === "-version") {
        return { ok: true, status: 0, stdout: "", stderr: 'openjdk version "21.0.5" 2024-10-15 LTS' };
      }
      if (cmd === "java") {
        return { ok: false, status: 1, stdout: "", stderr: "Unable to locate a Java Runtime." };
      }
      if (cmd === "pnpm" && args[0] === "--version") return { ok: true, status: 0, stdout: "11.21.0", stderr: "" };
      if (cmd === "git" && args[0] === "rev-parse") return { ok: true, status: 0, stdout: "false", stderr: "" };
      if (cmd === "git" && args[0] === "config") return { ok: true, status: 0, stdout: ".githooks", stderr: "" };
      return { ok: false, status: 1, stdout: "", stderr: "unexpected" };
    },
  });

  assert.equal(res.ok, true, JSON.stringify(res.checks));
  assert.equal(res.byId["formal-toolchain"].ok, true);
  assert.match(res.byId["formal-toolchain"].detail, /JDK 21 \+ tla2tools\.jar v1\.7\.4/);

  // Single-source guard: formal runners & bootstrap must import java-locator.mjs instead of duplicating findJavaInDir
  const formalDir = path.join(ROOT, "scripts/formal");
  for (const name of fs.readdirSync(formalDir).filter((f) => f.startsWith("check-") && f.endsWith(".mjs"))) {
    const src = fs.readFileSync(path.join(formalDir, name), "utf8");
    assert.equal(/\bfunction\s+findJavaInDir\b/.test(src), false, `${name} must not duplicate findJavaInDir`);
    assert.match(src, /from\s+["']\.\/java-locator\.mjs["']/);
  }

  // Linked worktree auto-discovery: omit toolsDirs so --git-common-dir resolves main-worktree .tools/formal
  const wtRoot = "/tmp/fake-linked-wt";
  const mainToolsDir = "/tmp/fake-main-repo/.tools/formal";
  const mainJdkDir = path.join(mainToolsDir, "jdk");
  const mainJava = path.join(mainJdkDir, "jdk-21.0.5+11", "Contents/Home/bin/java");
  const mainJar = path.join(mainToolsDir, "tla2tools.jar");
  const wtPaths = new Set([
    path.join(wtRoot, "node_modules/typescript"),
    path.join(wtRoot, "node_modules/oxlint"),
    path.join(wtRoot, "node_modules/@wxtz/cloud"),
    mainJdkDir,
    mainJava,
    mainJar,
  ]);
  const wtRunText = (cmd, args) => {
    if (cmd === mainJava && args[0] === "-version") {
      return { ok: true, status: 0, stdout: "", stderr: 'openjdk version "21.0.5" 2024-10-15 LTS' };
    }
    if (cmd === "pnpm" && args[0] === "--version") return { ok: true, status: 0, stdout: "11.21.0", stderr: "" };
    if (cmd === "git" && args[0] === "rev-parse" && args[1] === "--is-shallow-repository") {
      return { ok: true, status: 0, stdout: "false", stderr: "" };
    }
    if (cmd === "git" && args[0] === "rev-parse" && args[1] === "--git-common-dir") {
      return { ok: true, status: 0, stdout: "/tmp/fake-main-repo/.git", stderr: "" };
    }
    if (cmd === "git" && args[0] === "config") return { ok: true, status: 0, stdout: ".githooks", stderr: "" };
    return { ok: false, status: 1, stdout: "", stderr: "" };
  };
  const wtRes = inspectCloudDevReadiness(wtRoot, {
    nodeVersion: "22.23.1",
    env: {},
    platform: "darwin",
    skipWorktreeFallback: false,
    fsExists: (p) => wtPaths.has(String(p)),
    readDir: (d) => (String(d) === mainJdkDir ? [{ name: "jdk-21.0.5+11", isDirectory: () => true }] : []),
    computeSha256: () => TLA_JAR_SHA256,
    runText: wtRunText,
  });
  assert.equal(wtRes.byId["formal-toolchain"].ok, true, JSON.stringify(wtRes.byId["formal-toolchain"]));
  assert.match(wtRes.byId["formal-toolchain"].detail, /JDK 21 \+ tla2tools\.jar v1\.7\.4/);

  // Hermetic mock guard: custom fsExists without explicit skipWorktreeFallback suppresses worktree fallback for BOTH Java and jar
  const hermeticRes = inspectCloudDevReadiness(wtRoot, {
    nodeVersion: "22.23.1",
    env: {},
    platform: "darwin",
    fsExists: (p) => wtPaths.has(String(p)),
    readDir: (d) => (String(d) === mainJdkDir ? [{ name: "jdk-21.0.5+11", isDirectory: () => true }] : []),
    computeSha256: () => TLA_JAR_SHA256,
    runText: wtRunText,
  });
  assert.equal(hermeticRes.byId["formal-toolchain"].ok, false);
  assert.match(hermeticRes.byId["formal-toolchain"].detail, /Java >= 11 not found/);
});
