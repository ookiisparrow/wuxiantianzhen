import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const TLA_JAR_REL_PATH = ".tools/formal/tla2tools.jar";
export const TLA_JAR_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

export function parseJavaMajorFromOutput(text) {
  const m = String(text ?? "").match(/version\s+"(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  const major = Number(m[1]);
  if (major === 1 && m[2]) return Number(m[2]);
  return Number.isFinite(major) ? major : null;
}

function defaultRunText(cmd, args, cwd) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status ?? 1,
    stdout: String(res.stdout ?? "").trim(),
    stderr: String(res.stderr ?? "").trim(),
  };
}

export function parseJavaMajorVersion(javaBin, opts = {}) {
  const runText = opts.runText ?? defaultRunText;
  const res = runText(javaBin, ["-version"], opts.cwd);
  if (!res.ok) return null;
  return parseJavaMajorFromOutput(`${res.stderr}\n${res.stdout}`);
}

export function findJavaInDir(dir, opts = {}) {
  const fsExists = opts.fsExists ?? fs.existsSync;
  const readDir = opts.readDir ?? ((d) => fs.readdirSync(d, { withFileTypes: true }));
  const platform = opts.platform ?? process.platform;
  if (!dir || !fsExists(dir)) return null;
  const exe = platform === "win32" ? "java.exe" : "java";
  const directCandidates = [path.join(dir, "bin", exe), path.join(dir, "Contents/Home/bin/java")];
  for (const candidate of directCandidates) {
    if (fsExists(candidate)) return candidate;
  }
  let entries = [];
  try {
    entries = readDir(dir);
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry?.isDirectory?.()) continue;
    for (const rel of [path.join("bin", exe), "Contents/Home/bin/java"]) {
      const candidate = path.join(dir, entry.name, rel);
      if (fsExists(candidate)) return candidate;
    }
  }
  return null;
}

export function candidateFormalToolsDirs(rootDir, opts = {}) {
  const dirs = [path.join(rootDir, ".tools/formal")];
  if (opts.skipWorktreeFallback) return dirs;
  try {
    let commonGit = "";
    if (typeof opts.runText === "function") {
      const res = opts.runText("git", ["rev-parse", "--git-common-dir"], rootDir);
      if (res?.ok && typeof res.stdout === "string") commonGit = res.stdout.trim();
    } else {
      commonGit = execFileSync("git", ["rev-parse", "--git-common-dir"], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    }
    if (commonGit) {
      const commonRoot = path.resolve(rootDir, commonGit, "..");
      const fallback = path.join(commonRoot, ".tools/formal");
      if (!dirs.includes(fallback)) dirs.push(fallback);
    }
  } catch {
    return dirs;
  }
  return dirs;
}

function defaultSha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function defaultIsFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveFormalJava(rootDir, opts = {}) {
  const env = opts.env ?? process.env;
  const toolsDirs = opts.toolsDirs ?? candidateFormalToolsDirs(rootDir, opts);
  const localToolsDir = path.join(rootDir, ".tools/formal");

  for (const toolsDir of toolsDirs) {
    const localJava = findJavaInDir(path.join(toolsDir, "jdk"), opts);
    const localVer = localJava ? parseJavaMajorVersion(localJava, { ...opts, cwd: rootDir }) : null;
    if (localJava && localVer !== null && localVer >= 11) {
      const label = toolsDir === localToolsDir ? ".tools/formal/jdk" : "main worktree .tools/formal/jdk";
      return { ok: true, major: localVer, bin: localJava, source: `${label} (JDK ${localVer})` };
    }
  }

  if (env.JAVA_HOME) {
    const envJava = findJavaInDir(env.JAVA_HOME, opts);
    const envVer = envJava ? parseJavaMajorVersion(envJava, { ...opts, cwd: rootDir }) : null;
    if (envJava && envVer !== null && envVer >= 11) {
      return { ok: true, major: envVer, bin: envJava, source: `JAVA_HOME (JDK ${envVer})` };
    }
  }

  const pathVer = parseJavaMajorVersion("java", { ...opts, cwd: rootDir });
  if (pathVer !== null && pathVer >= 11) {
    return { ok: true, major: pathVer, bin: "java", source: `PATH (JDK ${pathVer})` };
  }

  return { ok: false, major: null, bin: null, source: null };
}

export function findFormalToolchain(rootDir, opts = {}) {
  const toolsDirs = opts.toolsDirs ?? candidateFormalToolsDirs(rootDir, opts);
  const isFile = opts.isFile ?? (opts.fsExists ? (p) => opts.fsExists(p) : defaultIsFile);
  const computeSha256 = opts.computeSha256 ?? defaultSha256File;
  const expectedSha256 = opts.expectedSha256 ?? TLA_JAR_SHA256;

  const javaInfo = opts.checkJava ? opts.checkJava(rootDir) : resolveFormalJava(rootDir, { ...opts, toolsDirs });
  let tlaJar = null;
  let jarSha256 = null;
  let jarValid = false;

  for (const toolsDir of toolsDirs) {
    const jar = path.join(toolsDir, "tla2tools.jar");
    if (!isFile(jar)) continue;
    try {
      const hash = computeSha256(jar);
      if (!tlaJar) {
        tlaJar = jar;
        jarSha256 = hash;
      }
      if (hash === expectedSha256) {
        tlaJar = jar;
        jarSha256 = hash;
        jarValid = true;
        break;
      }
    } catch {
      if (!tlaJar) tlaJar = jar;
    }
  }

  return {
    available: Boolean(javaInfo.ok && jarValid),
    javaBin: javaInfo.bin ?? null,
    javaSource: javaInfo.source ?? (javaInfo.ok ? `JDK ${javaInfo.major}` : null),
    javaMajor: javaInfo.major ?? null,
    tlaJar,
    jarSha256,
    jarValid,
  };
}
