#!/usr/bin/env node
/**
 * Formal verification runner for:
 *   抖店发件 WAL × 售后退单撤件 × 换快递 (DispatchReship.tla)
 *
 * Usage:
 *   npm run formal:dispatch-reship
 *   node scripts/formal/check-dispatch-reship.mjs [--bootstrap-only] [--main-only] [--mutant <name>] [--trace]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { lexJsTs } from "../audit/js-lexer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_DIR = path.join(ROOT, "formal/dispatch-reship");
const SPEC_FILE = path.join(MODEL_DIR, "DispatchReship.tla");
const MAIN_CFG = path.join(MODEL_DIR, "DispatchReship.cfg");
const CONTROL_CFG = path.join(MODEL_DIR, "control.cfg");
const MUTANTS_DIR = path.join(MODEL_DIR, "mutants");
const TOOLS_DIR = path.join(ROOT, ".tools/formal");
const JDK_DIR = path.join(TOOLS_DIR, "jdk");
const TLA_JAR = path.join(TOOLS_DIR, "tla2tools.jar");
const STATES_DIR = path.join(TOOLS_DIR, "states");

// Keep SYNC_COMMIT, SYNC_COVERED_SHA256, and COVERED_FILES in sync with .agents/skills/verify-dispatch-reship-formal/SKILL.md
export const SYNC_COMMIT = "ef4e1fa";
export const SYNC_COVERED_SHA256 = "86f2bc7dd2427f2fecf030cc3cf44158fba342ff47fe48404517f389f3ebdfad";
export const COVERED_FILES = Object.freeze([
  "packages/shared/src/shippingSchedule.ts",
  "packages/shared/src/doudian/extractors.ts",
  "packages/workstation/src/drivers/dispatchWalReconciler.ts",
  "packages/workstation/src/drivers/egoCdpDriver.ts",
  "packages/workstation/src/ego/bookingOutcome.ts",
  "packages/workstation/src/csvHotFolder.ts",
  "packages/workstation/src/egoDriver.ts",
  "packages/workstation/src/writers/dispatchWriter.ts",
  "packages/workstation/src/stateStore.ts",
  "packages/workstation/src/autopilotEngine.ts",
  "packages/workstation/src/server.ts",
  "packages/cloud/src/services/fulfillment.ts",
  "packages/cloud/src/services/douyinCsv/reshipAndReset.ts",
  "packages/cloud/src/services/douyinCsv/logisticsSync.ts",
  "packages/cloud/src/services/douyinCsv/dispatchQueue.ts",
  "packages/cloud/src/services/douyinCsv.ts",
  "packages/cloud/src/services/buyerMall.ts",
  "packages/cloud/src/runtime/routes/adminDispatch.ts",
  "formal/dispatch-reship/DispatchReship.tla",
  "formal/dispatch-reship/DispatchReship.cfg",
]);

const TRANSITIVE_COVERED_PREFIXES = Object.freeze([
  "packages/workstation/src/",
  "packages/cloud/src/",
  "packages/shared/src/",
]);

// Existing unrelated modules imported by monolithic hubs (adminDispatch.ts / egoCdpDriver.ts / server.ts).
// Traversal stops at these known non-dispatch subtrees to avoid false-positive drift when editing
// dispatch/governance or product/stock writers, while ANY newly created sidecar
// imported by a covered file is still captured automatically (fail-closed).
const UNRELATED_HUB_IMPORTS = new Set([
  // Cloud unrelated services / QC / express100 / admin console / generic ports & auth middleware
  "packages/cloud/src/services/adminConsoleService.ts",
  "packages/cloud/src/services/governance.ts",
  "packages/cloud/src/services/dispatch.ts",
  "packages/cloud/src/services/fulfillment/photoReviewOps.ts",
  "packages/cloud/src/services/fulfillment/keptStock.ts",
  "packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts",
  "packages/cloud/src/ports/wxpay.ts",
  "packages/cloud/src/ports/kuaidi100.ts",
  "packages/cloud/src/ports/wechat.ts",
  "packages/cloud/src/ports/http.ts",
  "packages/cloud/src/ports/index.ts",
  "packages/cloud/src/ports/webhooks.ts",
  "packages/cloud/src/runtime/adminJwt.ts",
  "packages/cloud/src/runtime/routes/guards.ts",
  "packages/cloud/src/runtime/routes/types.ts",
  "packages/cloud/src/kit/auth.ts",
  "packages/cloud/src/kit/crypto.ts",
  "packages/cloud/src/kit/routeAuth.ts",
  "packages/cloud/src/kit/config.ts",
  "packages/cloud/src/kit/address.ts",
  "packages/cloud/src/kit/parse.ts",
  "packages/cloud/src/kit/ids.ts",
  "packages/cloud/src/kit/ledger.ts",
  "packages/cloud/src/kit/capacity.ts",
  "packages/cloud/src/kit/speed.ts",
  "packages/cloud/src/kit/funnelTransition.ts",
  "packages/cloud/src/kit/eligibility.ts",
  "packages/cloud/src/kit/stockLock.ts",
  // Shared generic utility modules (non-dispatch-reship state machine)
  "packages/shared/src/regions.ts",
  "packages/shared/src/money.ts",
  "packages/shared/src/errors.ts",
  "packages/shared/src/ids.ts",
  "packages/shared/src/cst.ts",
  "packages/shared/src/businessClock.ts",
  "packages/shared/src/collections.ts",
  "packages/shared/src/clientPrimitives.ts",
  // Workstation unrelated catalog/listing/stock/address/http-server/selfCheck/passive-capture hubs
  "packages/workstation/src/drivers/cdpCatalogAndPullOps.ts",
  "packages/workstation/src/drivers/openApiDriver.ts",
  "packages/workstation/src/writers/productCloneWriter.ts",
  "packages/workstation/src/writers/stockDrawerWriter.ts",
  "packages/workstation/src/writers/addressPrefillWriter.ts",
  "packages/workstation/src/ego/exportCenterDriver.ts",
  "packages/workstation/src/ego/listingAndAddressTransport.ts",
  "packages/workstation/src/ego/passiveCaptureTransport.ts",
  "packages/workstation/src/ego/frontierListener.ts",
  "packages/workstation/src/ego/responseGuard.ts",
  "packages/workstation/src/server/httpRouteHandlers.ts",
  "packages/workstation/src/server/cloudHttpClient.ts",
  "packages/workstation/src/server/stateMigrationAndLock.ts",
  "packages/workstation/src/engine/addressAutoSync.ts",
  "packages/workstation/src/engine/cruiseAndStockOps.ts",
  "packages/workstation/src/engine/livenessGuard.ts",
  "packages/workstation/src/engine/poisonOrderAlerts.ts",
  "packages/workstation/src/engine/processGuards.ts",
  "packages/workstation/src/engine/riskAndHeartbeatOps.ts",
  "packages/workstation/src/selfCheck.ts",
  "packages/workstation/src/ariaHealer.ts",
  "packages/workstation/src/xlsxFallback.ts",
  "packages/workstation/src/alertNotifier.ts",
  "packages/workstation/src/jsonParsers.ts",
  "packages/workstation/src/wsServer.ts",
]);

export const REQUIRED_MAIN_INVARIANTS = Object.freeze([
  "TypeOK",
  "NoSilentLiveBooking",
  "AtMostOneLiveBooking",
]);

// Pinned toolchain versions
const JDK_VERSION_TAG = "jdk-21.0.5+11";
const TLA_RELEASE_TAG = "v1.7.4";
const TLA_DOWNLOAD_URL = `https://github.com/tlaplus/tlaplus/releases/download/${TLA_RELEASE_TAG}/tla2tools.jar`;
const TLA_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

// Known findings documented in .agents/skills/verify-dispatch-reship-formal/SKILL.md.
// Updated only when a finding is confirmed against real code or fixed in product code.
const EXPECTED_MAIN_VIOLATIONS = new Set([]);

// Expected invariant violations for each mutant config (filename without .cfg)
export const MUTANT_EXPECTATIONS = Object.freeze({
  no_wal_stuck_fail_closed: ["NoSilentLiveBooking", "AtMostOneLiveBooking"],
  no_cancelled_live_track_alert: ["NoSilentLiveBooking"],
  no_pre_gate_wal_reconcile: ["AtMostOneLiveBooking"],
  no_reship_cancel_before_book: ["AtMostOneLiveBooking"],
  no_skip_voided_track_on_active: ["NoSilentLiveBooking"],
});

const args = new Set(process.argv.slice(2));
const bootstrapOnly = args.has("--bootstrap-only");
const driftOnly = args.has("--drift-only");
const allowDrift = args.has("--allow-drift");
const mainOnly = args.has("--main-only");
const showTrace = args.has("--trace");
const mutantArgIdx = process.argv.indexOf("--mutant");
const onlyMutant = mutantArgIdx >= 0 ? process.argv[mutantArgIdx + 1] : null;

function parseJavaMajorVersion(javaBin) {
  const res = spawnSync(javaBin, ["-version"], { encoding: "utf8", timeout: 10_000 });
  if (res.status !== 0) return null;
  const text = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
  const m = text.match(/version\s+"(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  const major = Number(m[1]);
  if (major === 1 && m[2]) return Number(m[2]);
  return Number.isFinite(major) ? major : null;
}

function findJavaInDir(dir) {
  if (!fs.existsSync(dir)) return null;
  const candidates = [
    path.join(dir, "bin", process.platform === "win32" ? "java.exe" : "java"),
    path.join(dir, "Contents/Home/bin/java"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = path.join(dir, entry.name);
    for (const rel of [
      path.join("bin", process.platform === "win32" ? "java.exe" : "java"),
      "Contents/Home/bin/java",
    ]) {
      const p = path.join(sub, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

async function downloadFile(url, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.part-${process.pid}`;
  try {
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} downloading ${url}`);
    }
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpPath));
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    throw err;
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function mapAdoptiumPlatform() {
  const osMap = { darwin: "mac", linux: "linux", win32: "windows" };
  const archMap = { arm64: "aarch64", x64: "x64" };
  const adoptOs = osMap[process.platform];
  const adoptArch = archMap[process.arch];
  if (!adoptOs || !adoptArch) {
    throw new Error(`Unsupported platform/arch for Adoptium JDK bootstrap: ${process.platform}/${process.arch}`);
  }
  return { adoptOs, adoptArch };
}

async function ensureJava() {
  if (process.env.JAVA_HOME) {
    const candidate = findJavaInDir(process.env.JAVA_HOME);
    const ver = candidate ? parseJavaMajorVersion(candidate) : null;
    if (candidate && ver !== null && ver >= 11) return { bin: candidate, source: `JAVA_HOME (JDK ${ver})` };
  }
  const pathVer = parseJavaMajorVersion("java");
  if (pathVer !== null && pathVer >= 11) {
    return { bin: "java", source: `PATH (JDK ${pathVer})` };
  }
  const localJava = findJavaInDir(JDK_DIR);
  const localVer = localJava ? parseJavaMajorVersion(localJava) : null;
  if (localJava && localVer !== null && localVer >= 11) {
    return { bin: localJava, source: `.tools/formal/jdk (JDK ${localVer})` };
  }

  const { adoptOs, adoptArch } = mapAdoptiumPlatform();
  const ext = adoptOs === "windows" ? "zip" : "tar.gz";
  const url = `https://api.adoptium.net/v3/binary/version/${encodeURIComponent(JDK_VERSION_TAG)}/${adoptOs}/${adoptArch}/jdk/hotspot/normal/eclipse`;
  const archivePath = path.join(TOOLS_DIR, `temurin-${JDK_VERSION_TAG}-${adoptOs}-${adoptArch}.${ext}`);
  console.log(`[bootstrap] Downloading pinned Temurin ${JDK_VERSION_TAG} (${adoptOs}/${adoptArch})...`);
  await downloadFile(url, archivePath);
  fs.rmSync(JDK_DIR, { recursive: true, force: true });
  fs.mkdirSync(JDK_DIR, { recursive: true });
  if (ext === "tar.gz") {
    execFileSync("tar", ["-xzf", archivePath, "-C", JDK_DIR], { stdio: "inherit" });
  } else {
    execFileSync("unzip", ["-q", archivePath, "-d", JDK_DIR], { stdio: "inherit" });
  }
  fs.unlinkSync(archivePath);
  const extracted = findJavaInDir(JDK_DIR);
  const ver = extracted ? parseJavaMajorVersion(extracted) : null;
  if (!extracted || ver === null || ver < 11) {
    throw new Error(`Downloaded JDK in ${JDK_DIR} failed version check`);
  }
  return { bin: extracted, source: `.tools/formal/jdk (${JDK_VERSION_TAG}, JDK ${ver})` };
}

async function ensureTlaJar() {
  if (!fs.existsSync(TLA_JAR)) {
    console.log(`[bootstrap] Downloading pinned tla2tools.jar (${TLA_RELEASE_TAG})...`);
    await downloadFile(TLA_DOWNLOAD_URL, TLA_JAR);
  }
  const actualHash = sha256File(TLA_JAR);
  if (TLA_SHA256 === "PENDING_PIN") {
    console.log(`[bootstrap] tla2tools.jar SHA-256: ${actualHash}`);
  } else if (actualHash !== TLA_SHA256) {
    throw new Error(`tla2tools.jar SHA-256 mismatch!\n  expected: ${TLA_SHA256}\n  actual:   ${actualHash}\nDelete ${TLA_JAR} and retry.`);
  }
  return { jar: TLA_JAR, sha256: actualHash };
}

function stripTlaComments(src) {
  // Strip TLA+ block comments `(* ... *)` and line comments `\* ...`
  return src.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\\\*[^\n]*/g, "");
}

function resolveLocalModule(fromAbs, spec) {
  const base = path.resolve(path.dirname(fromAbs), spec);
  const candidates = [base];
  // NodeNext .js/.mjs/.cjs specifier -> .ts/.mts/.cts source resolution
  if (/\.[cm]?js$/.test(base)) {
    candidates.push(
      base.replace(/\.js$/, ".ts"),
      base.replace(/\.js$/, ".tsx"),
      base.replace(/\.mjs$/, ".mts"),
      base.replace(/\.cjs$/, ".cts"),
    );
  }
  candidates.push(
    `${base}.ts`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.mts"),
    path.join(base, "index.js"),
  );
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

export function collectEffectiveCoveredFiles(rootDir = ROOT, rootFiles = COVERED_FILES) {
  const seen = new Set(rootFiles);
  const queue = [...rootFiles];

  // Always track mutant configs on disk so tampering/deleting mutants trips drift
  const mutantsDir = path.join(rootDir, "formal/dispatch-reship/mutants");
  if (fs.existsSync(mutantsDir)) {
    for (const f of fs.readdirSync(mutantsDir).sort()) {
      if (f.endsWith(".cfg")) {
        seen.add(`formal/dispatch-reship/mutants/${f}`);
      }
    }
  }

  // Matches static `from "..."`, side-effect `import "..."`, and dynamic `import("...")` or ``import(`...`)`` (multiline safe)
  const importRe = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(?:["'](\.\.?\/[^"']+)["']|`(\.\.?\/[^`$]+)`)/g;

  while (queue.length > 0) {
    const rel = queue.shift();
    if (!/\.(?:[cm]?[tj]s|[tj]sx)$/.test(rel)) continue;
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const { codeNoComments } = lexJsTs(fs.readFileSync(abs, "utf8"));
    importRe.lastIndex = 0;
    let m;
    while ((m = importRe.exec(codeNoComments)) !== null) {
      const spec = m[1] ?? m[2];
      if (!spec) continue;
      const resolved = resolveLocalModule(abs, spec);
      if (!resolved) continue;
      const targetRel = path.relative(rootDir, resolved).replace(/\\/g, "/");
      if (seen.has(targetRel)) continue;
      if (targetRel.includes("/__tests__/") || targetRel.includes("/__repro__/")) continue;
      if (UNRELATED_HUB_IMPORTS.has(targetRel)) continue;
      if (TRANSITIVE_COVERED_PREFIXES.some((prefix) => targetRel.startsWith(prefix))) {
        seen.add(targetRel);
        queue.push(targetRel);
      }
    }
  }
  return [...seen].sort();
}

export function checkModelConstantParity(rootDir = ROOT) {
  const mismatches = [];
  const schedPath = path.join(rootDir, "packages/shared/src/shippingSchedule.ts");
  const tlaPath = path.join(rootDir, "formal/dispatch-reship/DispatchReship.tla");
  if (!fs.existsSync(schedPath) || !fs.existsSync(tlaPath)) {
    mismatches.push("Missing shippingSchedule.ts or DispatchReship.tla for constant parity check");
    return mismatches;
  }
  const schedCode = lexJsTs(fs.readFileSync(schedPath, "utf8")).codeNoComments;
  const tlaCode = stripTlaComments(fs.readFileSync(tlaPath, "utf8"));
  const codeMatch = schedCode.match(/export\s+const\s+AUTO_RESHIP_MAX_COUNT(?:\s*:\s*[^=]+)?\s*=\s*(\d+)(?:\s+as\s+const)?\s*;/);
  const tlaRangeMatches = [...tlaCode.matchAll(/reshipCount\s*\\in\s*0\.\.(\d+)/g)].map((m) => Number(m[1]));
  const tlaGuardMatches = [...tlaCode.matchAll(/reshipCount\s*<\s*(\d+)/g)].map((m) => Number(m[1]));

  if (!codeMatch) {
    mismatches.push("Could not parse AUTO_RESHIP_MAX_COUNT from packages/shared/src/shippingSchedule.ts");
  } else {
    const codeVal = Number(codeMatch[1]);
    const rangeOk = tlaRangeMatches.length > 0 && tlaRangeMatches.every((v) => v === codeVal);
    const guardOk = tlaGuardMatches.length > 0 && tlaGuardMatches.every((v) => v === codeVal);
    if (!rangeOk || !guardOk) {
      mismatches.push(
        `AUTO_RESHIP_MAX_COUNT mismatch: packages/shared/src/shippingSchedule.ts=${codeVal}, DispatchReship.tla has TypeOK 0..[${tlaRangeMatches.join(",")}] and InAutoReshipQueue <[${tlaGuardMatches.join(",")}] — update DispatchReship.tla and rerun npm run formal:dispatch-reship`,
      );
    }
    if (codeVal > 1 && /\breshipCount'\s*=\s*1\b/.test(tlaCode)) {
      mismatches.push(
        `DispatchReship.tla still hardcodes reshipCount' = 1 while AUTO_RESHIP_MAX_COUNT=${codeVal} — update transitions to reshipCount' = reshipCount + 1`,
      );
    }
  }
  return mismatches;
}

export function computeCoveredFilesHash(rootDir = ROOT, effectiveCoveredFiles = collectEffectiveCoveredFiles(rootDir)) {
  const hash = crypto.createHash("sha256");
  for (const rel of [...effectiveCoveredFiles].sort()) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      hash.update(`${rel}\0MISSING\n`);
      continue;
    }
    hash.update(`${rel}\0${sha256File(abs)}\n`);
  }
  return hash.digest("hex");
}

export function checkSkillSyncParity(rootDir = ROOT, syncCommit = SYNC_COMMIT, opts = {}) {
  const skillPath = path.join(rootDir, ".agents/skills/verify-dispatch-reship-formal/SKILL.md");
  if (!fs.existsSync(skillPath)) return [`Missing ${path.relative(rootDir, skillPath)}`];
  const src = fs.readFileSync(skillPath, "utf8");
  const errors = [];
  const m = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COMMIT\*\*[:：]\s*`([0-9a-f]{7,40})`/m);
  if (!m) {
    errors.push("Could not parse anchored `- **SYNC_COMMIT**：`<hash>`` from .agents/skills/verify-dispatch-reship-formal/SKILL.md");
  } else {
    const skillHash = m[1];
    if (opts.skipGit) {
      if (skillHash !== syncCommit) {
        errors.push(`SYNC_COMMIT mismatch: check-dispatch-reship.mjs="${syncCommit}" vs SKILL.md="${skillHash}" — keep both synchronized`);
      }
    } else {
      try {
        const resolvedScript = execFileSync("git", ["rev-parse", "--verify", `${syncCommit}^{commit}`], {
          cwd: rootDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        const resolvedSkill = execFileSync("git", ["rev-parse", "--verify", `${skillHash}^{commit}`], {
          cwd: rootDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        if (resolvedScript !== resolvedSkill) {
          errors.push(
            `SYNC_COMMIT mismatch: check-dispatch-reship.mjs="${syncCommit}" (${resolvedScript.slice(0, 12)}) vs SKILL.md="${skillHash}" (${resolvedSkill.slice(0, 12)}) — keep both synchronized`,
          );
        }
      } catch (err) {
        errors.push(
          `SYNC_COMMIT git resolution failed (script="${syncCommit}", SKILL.md="${skillHash}"): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : SYNC_COVERED_SHA256;
  if (typeof syncCoveredSha256 !== "string" || !/^[0-9a-f]{64}$/.test(syncCoveredSha256)) {
    errors.push(`SYNC_COVERED_SHA256 is missing or invalid ("${String(syncCoveredSha256 ?? "")}") — refusing fail-open`);
  } else {
    const hm = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COVERED_SHA256\*\*[:：]\s*`([0-9a-f]{64})`/m);
    if (!hm) {
      errors.push("Could not parse anchored `- **SYNC_COVERED_SHA256**：`<sha256>`` from .agents/skills/verify-dispatch-reship-formal/SKILL.md");
    } else if (hm[1] !== syncCoveredSha256) {
      errors.push(
        `SYNC_COVERED_SHA256 mismatch: check-dispatch-reship.mjs="${syncCoveredSha256.slice(0, 12)}" vs SKILL.md="${hm[1].slice(0, 12)}" — keep both synchronized`,
      );
    }
  }
  return errors;
}

export function readInvariantsFromCfg(cfgPath) {
  if (!fs.existsSync(cfgPath)) return [];
  const raw = stripTlaComments(fs.readFileSync(cfgPath, "utf8"));
  const lines = raw.split(/\r?\n/);
  const invs = [];
  let inInvariantsBlock = false;
  const CFG_SECTION_RE =
    /^\s*(?:SPECIFICATION|INIT|NEXT|CONSTANTS?|PROPERTIES|PROPERTY|SYMMETRY|VIEW|CONSTRAINTS?|ACTION_CONSTRAINTS?|CHECK_DEADLOCK|POSTCONDITION|ALIAS|INVARIANT|INVARIANTS)\b/;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const singleM = trimmed.match(/^INVARIANT\s+(\w+)/);
    if (singleM) {
      invs.push(singleM[1]);
      inInvariantsBlock = false;
      continue;
    }
    const blockM = trimmed.match(/^INVARIANTS(?:\s+(.*))?$/);
    if (blockM) {
      inInvariantsBlock = true;
      const rest = (blockM[1] ?? "").trim();
      if (rest) {
        for (const tok of rest.split(/\s+/)) {
          if (/^\w+$/.test(tok)) invs.push(tok);
        }
      }
      continue;
    }
    if (CFG_SECTION_RE.test(trimmed)) {
      inInvariantsBlock = false;
      continue;
    }
    if (inInvariantsBlock) {
      for (const tok of trimmed.split(/\s+/)) {
        if (/^\w+$/.test(tok)) invs.push(tok);
      }
    }
  }
  return [...new Set(invs)];
}

export function validateMainInvariants(mainInvs) {
  const errors = [];
  if (mainInvs.length === 0) {
    errors.push("DispatchReship.cfg declares 0 invariants — refusing silent pass");
  }
  for (const req of REQUIRED_MAIN_INVARIANTS) {
    if (!mainInvs.includes(req)) {
      errors.push(`DispatchReship.cfg missing required invariant '${req}' (found: [${mainInvs.join(", ")}])`);
    }
  }
  return errors;
}

export function validateMutantConfigs(mutantsDir, targetMutant = null) {
  const errors = [];
  if (!fs.existsSync(mutantsDir)) {
    return { ok: false, files: [], errors: [`Missing mutants directory: ${mutantsDir}`] };
  }
  const allCfgFiles = fs
    .readdirSync(mutantsDir)
    .filter((f) => f.endsWith(".cfg"))
    .sort();
  if (targetMutant) {
    const matched = allCfgFiles.filter((f) => f === `${targetMutant}.cfg` || f === targetMutant);
    if (matched.length === 0) {
      errors.push(`--mutant '${targetMutant}' matched 0 mutant configs in ${mutantsDir}`);
    }
    return { ok: errors.length === 0, files: matched, errors };
  }
  const presentNames = new Set(allCfgFiles.map((f) => f.replace(/\.cfg$/, "")));
  for (const expectedName of Object.keys(MUTANT_EXPECTATIONS)) {
    if (!presentNames.has(expectedName)) {
      errors.push(`Missing required mutant config '${expectedName}.cfg' in ${mutantsDir}`);
    }
  }
  if (allCfgFiles.length === 0) {
    errors.push(`No mutant .cfg files found in ${mutantsDir}`);
  }
  return { ok: errors.length === 0, files: allCfgFiles, errors };
}

export function evaluateFormalDrift(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const syncCommit = opts.syncCommit ?? SYNC_COMMIT;
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : SYNC_COVERED_SHA256;
  const effectiveCoveredFiles = collectEffectiveCoveredFiles(rootDir, opts.coveredFiles ?? COVERED_FILES);
  const actualCoveredSha256 = computeCoveredFilesHash(rootDir, effectiveCoveredFiles);
  const coveredHashMatched = Boolean(syncCoveredSha256) && actualCoveredSha256 === syncCoveredSha256;
  const constantMismatches = checkModelConstantParity(rootDir);
  const skillMismatches = checkSkillSyncParity(rootDir, syncCommit, {
    skipGit: opts.skipGit,
    syncCoveredSha256,
  });
  const cfgMismatches = [
    ...validateMainInvariants(readInvariantsFromCfg(path.join(rootDir, "formal/dispatch-reship/DispatchReship.cfg"))),
    ...validateMutantConfigs(path.join(rootDir, "formal/dispatch-reship/mutants")).errors,
  ];
  let committedDiff = "";
  let workingDiff = "";
  let gitError = null;

  if (!opts.skipGit) {
    try {
      // Fail closed if SYNC_COMMIT is not a real ancestor of HEAD (prevents spoofing future/side-branch commits)
      execFileSync("git", ["merge-base", "--is-ancestor", syncCommit, "HEAD"], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      committedDiff = execFileSync("git", ["diff", "--stat", `${syncCommit}..HEAD`, "--", ...effectiveCoveredFiles], {
        cwd: rootDir,
        encoding: "utf8",
      }).trim();
      workingDiff = execFileSync("git", ["status", "--short", "--", ...effectiveCoveredFiles], {
        cwd: rootDir,
        encoding: "utf8",
      }).trim();
    } catch (err) {
      gitError = err instanceof Error ? err.message : String(err);
    }
  }

  const fileDrift = !coveredHashMatched;
  const coveredHashMismatch = coveredHashMatched
    ? null
    : `Covered files SHA-256 mismatch: expected="${String(syncCoveredSha256).slice(0, 12)}" vs actual="${actualCoveredSha256.slice(0, 12)}"`;
  const hasDrift = Boolean(
    fileDrift
    || gitError
    || constantMismatches.length > 0
    || skillMismatches.length > 0
    || cfgMismatches.length > 0,
  );
  return {
    ok: !hasDrift,
    hasDrift,
    syncCommit,
    syncCoveredSha256,
    actualCoveredSha256,
    coveredHashMatched,
    coveredHashMismatch,
    effectiveCoveredFiles,
    committedDiff: coveredHashMatched ? "" : committedDiff,
    workingDiff: coveredHashMatched ? "" : workingDiff,
    constantMismatches,
    skillMismatches,
    cfgMismatches,
    gitError,
  };
}

function printDriftReport() {
  const report = evaluateFormalDrift();
  console.log(`\n=== Drift & Parity Check (SYNC_COMMIT=${report.syncCommit}, coveredSha256=${report.actualCoveredSha256.slice(0, 12)}, ${report.effectiveCoveredFiles.length} covered files) ===`);
  if (report.coveredHashMismatch) {
    console.error(`[DRIFT] ${report.coveredHashMismatch}`);
  }
  if (report.committedDiff) {
    console.error("[DRIFT] Committed changes in covered files since SYNC_COMMIT:");
    console.error(report.committedDiff);
  }
  if (report.workingDiff) {
    console.error("[DRIFT] Uncommitted working-tree changes in covered files:");
    console.error(report.workingDiff);
  }
  for (const m of report.constantMismatches) console.error(`[PARITY] ${m}`);
  for (const m of report.skillMismatches) console.error(`[PARITY] ${m}`);
  for (const m of report.cfgMismatches) console.error(`[CONFIG] ${m}`);
  if (report.gitError) {
    console.error(`[DRIFT] Unable to verify SYNC_COMMIT ancestry / git diff (${report.gitError}) — failing closed`);
  }
  if (report.ok) {
    console.log("Clean: zero drift in covered files (content-hash verified across transitive sidecars & model files) and full model/constant/config/SKILL parity.");
  }
  return report;
}

function parseTlcOutput(output) {
  const violatedInvs = [];
  for (const m of output.matchAll(/Error:\s+Invariant\s+(\w+)\s+is\s+violated\./g)) {
    violatedInvs.push(m[1]);
  }
  const deadlock = /Error:\s+Deadlock reached\./.test(output);
  const syntaxOrSemanticErr =
    /Semantic errors:|Lexical error|Was expecting|Parsing or semantic analysis failed|Exception in thread|TLC threw an unexpected exception/i.test(
      output,
    );
  const modelCompletedOk = /Model checking completed\. No error has been found\./.test(output);
  const statesMatch = output.match(/(\d+)\s+states generated,\s+(\d+)\s+distinct states found/);
  const states = statesMatch ? { generated: Number(statesMatch[1]), distinct: Number(statesMatch[2]) } : null;
  const elapsedMatch = output.match(/Finished in\s+(.+?)\s+at/);
  const elapsed = elapsedMatch ? elapsedMatch[1] : null;
  return { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed };
}

function runTlc(javaBin, cfgPath, label) {
  const metaDir = path.join(STATES_DIR, `${label}-${process.pid}`);
  fs.rmSync(metaDir, { recursive: true, force: true });
  fs.mkdirSync(metaDir, { recursive: true });
  const tlcArgs = [
    "-XX:+UseParallelGC",
    "-cp",
    TLA_JAR,
    "tlc2.TLC",
    "-workers",
    "auto",
    "-cleanup",
    "-metadir",
    metaDir,
    "-config",
    path.relative(MODEL_DIR, cfgPath),
    path.basename(SPEC_FILE),
  ];
  const res = spawnSync(javaBin, tlcArgs, {
    cwd: MODEL_DIR,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 600_000,
  });
  fs.rmSync(metaDir, { recursive: true, force: true });
  for (const f of fs.readdirSync(MODEL_DIR)) {
    if (f.startsWith("DispatchReship_TTrace_")) {
      fs.rmSync(path.join(MODEL_DIR, f), { force: true });
    }
  }
  const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  return { status: res.status, output, parsed: parseTlcOutput(output) };
}

function makeSingleInvariantCfg(baseCfgPath, invName, outPath) {
  const lines = fs.readFileSync(baseCfgPath, "utf8").split(/\r?\n/);
  const kept = [];
  let skippingInvariantsBlock = false;
  const CFG_SECTION_RE =
    /^\s*(?:SPECIFICATION|INIT|NEXT|CONSTANTS?|PROPERTIES|PROPERTY|SYMMETRY|VIEW|CONSTRAINTS?|ACTION_CONSTRAINTS?|CHECK_DEADLOCK|POSTCONDITION|ALIAS|INVARIANT|INVARIANTS)\b/;
  for (const l of lines) {
    if (/^\s*INVARIANT\s+/.test(l)) {
      skippingInvariantsBlock = false;
      continue;
    }
    if (/^\s*INVARIANTS\b/.test(l)) {
      skippingInvariantsBlock = true;
      continue;
    }
    if (skippingInvariantsBlock) {
      if (CFG_SECTION_RE.test(l)) {
        skippingInvariantsBlock = false;
        kept.push(l);
      }
      continue;
    }
    kept.push(l);
  }
  kept.push(`INVARIANT ${invName}`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${kept.join("\n")}\n`, "utf8");
}

async function main() {
  if (driftOnly) {
    const driftReport = printDriftReport();
    if (!driftReport.ok) {
      console.error("\n[FAIL] Formal dispatch-reship drift/parity check failed. Update formal/dispatch-reship/DispatchReship.tla if needed, run `npm run formal:dispatch-reship -- --allow-drift`, and sync SYNC_COVERED_SHA256 in both scripts/formal/check-dispatch-reship.mjs and .agents/skills/verify-dispatch-reship-formal/SKILL.md.");
      process.exit(1);
    }
    process.exit(0);
  }

  const java = await ensureJava();
  const tla = await ensureTlaJar();
  console.log(`[toolchain] Java: ${java.source}`);
  console.log(`[toolchain] TLC:  ${TLA_RELEASE_TAG} (sha256:${tla.sha256.slice(0, 12)}...)`);

  if (bootstrapOnly) {
    console.log("[bootstrap] Toolchain ready.");
    return;
  }

  const driftReport = printDriftReport();

  let exitCode = 0;
  if (!driftReport.ok) {
    if (allowDrift) {
      console.warn("[WARN] --allow-drift active; proceeding with TLC for iterative modeling ONLY (NOT valid for gate pass).");
    } else {
      console.error("[FAIL] Covered source/model drift detected — refusing to exit 0 until DispatchReship.tla & SYNC_COMMIT are reconciled (pass --allow-drift only while editing the model).");
      exitCode = 1;
    }
  }

  if (!onlyMutant) {
    console.log("\n=== Main Model (DispatchReship.cfg) ===");
    const mainInvs = readInvariantsFromCfg(MAIN_CFG);
    const invErrors = validateMainInvariants(mainInvs);
    if (invErrors.length > 0) {
      for (const e of invErrors) console.error(`  [FAIL] ${e}`);
      exitCode = 1;
    }
    for (const inv of mainInvs) {
      const singleCfg = path.join(STATES_DIR, `main-${inv}-${process.pid}.cfg`);
      makeSingleInvariantCfg(MAIN_CFG, inv, singleCfg);
      const run = runTlc(java.bin, singleCfg, `main-${inv}`);
      fs.rmSync(singleCfg, { force: true });
      const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
      const statsStr = states
        ? `${states.generated} generated, ${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}`
        : `exit=${run.status}`;

      if (syntaxOrSemanticErr) {
        console.error(`  [FAIL] ${inv}: TLA+ syntax/semantic error`);
        console.error(run.output);
        process.exit(1);
      }
      if (deadlock) {
        console.log(`  [FAIL] ${inv}: Deadlock reached [${statsStr}]`);
        if (showTrace) console.log(run.output);
        exitCode = 1;
      } else if (violatedInvs.includes(inv)) {
        if (EXPECTED_MAIN_VIOLATIONS.has(inv)) {
          console.log(`  [KNOWN FINDING] ${inv}: violated (documented baseline) [${statsStr}]`);
        } else {
          console.log(`  [FAIL] ${inv}: violated (UNEXPECTED) [${statsStr}]`);
          exitCode = 1;
        }
        if (showTrace) console.log(run.output);
      } else if (modelCompletedOk) {
        if (EXPECTED_MAIN_VIOLATIONS.has(inv)) {
          console.log(`  [PASS - RESOLVED!] ${inv}: previously documented finding now passes [${statsStr}]`);
        } else {
          console.log(`  [PASS] ${inv} [${statsStr}]`);
        }
      } else {
        console.log(`  [FAIL] ${inv}: unexpected TLC termination [${statsStr}]`);
        console.error(run.output);
        exitCode = 1;
      }
    }
  }

  if (!mainOnly && !onlyMutant && fs.existsSync(CONTROL_CFG)) {
    console.log("\n=== Control Baseline (control.cfg — must PASS all invariants) ===");
    const ctrlRun = runTlc(java.bin, CONTROL_CFG, "control");
    const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = ctrlRun.parsed;
    const statsStr = states
      ? `${states.generated} generated, ${states.distinct} distinct${elapsed ? ` (${elapsed})` : ""}`
      : `exit=${ctrlRun.status}`;
    if (syntaxOrSemanticErr) {
      console.error("  [FAIL] control: TLA+ syntax/semantic error");
      console.error(ctrlRun.output);
      exitCode = 1;
    } else if (modelCompletedOk && violatedInvs.length === 0 && !deadlock) {
      console.log(`  [PASS] control: all invariants hold [${statsStr}]`);
    } else {
      console.log(`  [FAIL] control: violated ${violatedInvs.join(", ") || (deadlock ? "Deadlock" : "error")} [${statsStr}]`);
      if (showTrace) console.log(ctrlRun.output);
      exitCode = 1;
    }
  }

  if (!mainOnly) {
    const mutantValidation = validateMutantConfigs(MUTANTS_DIR, onlyMutant);
    const mutantFiles = mutantValidation.files;
    console.log(`\n=== Mutants (${mutantFiles.length}) ===`);
    if (!mutantValidation.ok) {
      for (const e of mutantValidation.errors) console.error(`  [FAIL] ${e}`);
      exitCode = 1;
    }
    for (const file of mutantFiles) {
      const name = file.replace(/\.cfg$/, "");
      const cfgPath = path.join(MUTANTS_DIR, file);
      const run = runTlc(java.bin, cfgPath, `mutant-${name}`);
      const { violatedInvs, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
      const expected = MUTANT_EXPECTATIONS[name];
      const statsStr = states ? `${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}` : `exit=${run.status}`;

      if (syntaxOrSemanticErr) {
        console.log(`  [FAIL] ${name}: TLA+ syntax/semantic error`);
        console.error(run.output);
        exitCode = 1;
      } else if (violatedInvs.length > 0) {
        const matched = !expected || violatedInvs.some((v) => expected.includes(v));
        if (matched) {
          console.log(`  [PASS] ${name}: caught (${violatedInvs.join(", ")}) [${statsStr}]`);
        } else {
          console.log(`  [FAIL] ${name}: violated ${violatedInvs.join(", ")} (expected ${expected.join("|")}) [${statsStr}]`);
          exitCode = 1;
        }
      } else if (modelCompletedOk) {
        console.log(`  [FAIL] ${name}: NOT CAUGHT (model passed!) [${statsStr}]`);
        exitCode = 1;
      } else {
        console.log(`  [FAIL] ${name}: unexpected TLC termination [${statsStr}]`);
        console.error(run.output);
        exitCode = 1;
      }
      if (showTrace && onlyMutant) {
        console.log(run.output);
      }
    }
  }

  if (exitCode === 0 && !onlyMutant && !mainOnly) {
    console.log(`\n[formal] TLC verified covered files SHA-256: ${driftReport.actualCoveredSha256}`);
  }
  process.exit(exitCode);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
