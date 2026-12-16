#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const BASELINE_PATH = path.join(ROOT, "scripts/audit/ratchet-baseline.json");
export const DEFAULT_MAX_FILE_LINES = 1200;

export const RATCHET_PACKAGES = Object.freeze(["shared", "cloud", "workstation", "admin", "mp-weaver", "mp-buyer"]);
export const ALL_LINE_GUARD_PACKAGES = Object.freeze([
  { name: "shared", relDir: "packages/shared/src" },
  { name: "cloud", relDir: "packages/cloud/src" },
  { name: "workstation", relDir: "packages/workstation/src" },
  { name: "admin", relDir: "packages/admin/src" },
  { name: "mp-weaver", relDir: "packages/mp-weaver" },
  { name: "mp-buyer", relDir: "packages/mp-buyer" },
]);

export const WATCHED_FILES = Object.freeze([
  "packages/workstation/src/egoDriver.ts",
  "packages/workstation/src/autopilotEngine.ts",
  "packages/workstation/src/drivers/egoCdpDriver.ts",
  "packages/workstation/src/server.ts",
  "packages/cloud/src/runtime/routes/system.ts",
  "packages/cloud/src/services/fulfillment.ts",
  "packages/cloud/src/services/buyerMall.ts",
  "packages/admin/src/console.js",
]);

const EXCLUDE_DIRS = new Set(["__tests__", "__repro__", "node_modules", "dist", ".git"]);
const WATCHED_FILE_SET = new Set(WATCHED_FILES);

const ALLOW_SWALLOW_MARKER_RE = /@wxtz-allow-swallow\b/;
const ALLOW_SWALLOW_STRICT_RE =
  /@wxtz-allow-swallow\(\s*reason="([^"]+)"\s*,\s*expires="(\d{4}-\d{2}-\d{2})"\s*,\s*approvedBy="([^"]+)"\s*\)/;

const DIRECT_POST_ALERT_WEBHOOK_RE = /\bpostAlertWebhook\s*\(/g;
const FIND_WHERE_CALL_RE = /\bfindWhere(?:Chunked)?\s*(?:<[^>()]*>)?\s*\(/g;
const ORDER_PACKAGES_STATUS_IN_LITERAL_RE = /\bORDER_PACKAGES\b[\s\S]*?\bstatus\s*:\s*\{\s*\$in\s*:\s*\[/;

export function countLines(src) {
  if (!src) return 0;
  const normalized = src.endsWith("\r\n") ? src.slice(0, -2) : src.endsWith("\n") ? src.slice(0, -1) : src;
  return normalized.length === 0 ? 0 : normalized.split(/\r?\n/).length;
}

/**
 * Strips JS/TS line and block comments while preserving string literals and template literals.
 * Preserves newlines so line numbers remain stable if callers inspect offsets.
 */
export function stripComments(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = src[i];
        out += c;
        i += 1;
        if (c === "\\" && i < n) {
          out += src[i];
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      out += " ";
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

function walkProdSourceFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkProdSourceFiles(full));
    } else if (/\.(?:ts|js|mjs)$/.test(entry.name) && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function extractBalanced(src, openIdx, openCh, closeCh) {
  let depth = 0;
  let i = openIdx;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return { body: src.slice(openIdx + 1, i), endIdx: i };
    }
    i += 1;
  }
  return null;
}

function isTrivialLiteralExpr(exprRaw) {
  let e = exprRaw.trim();
  while (e.startsWith("(") && e.endsWith(")")) {
    const b = extractBalanced(e, 0, "(", ")");
    if (b && b.endIdx === e.length - 1) e = b.body.trim();
    else break;
  }
  if (!e) return true;
  if (/^(?:null|undefined|false|true|NaN|Infinity|-?\d+(?:\.\d+)?|\[\s*\]|\{\s*\})$/.test(e)) return true;
  if (/^(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\$])*`)$/.test(e)) return true;
  if (e.startsWith("{") && e.endsWith("}")) {
    const b = extractBalanced(e, 0, "{", "}");
    if (b && b.endIdx === e.length - 1) {
      const inner = b.body.trim();
      if (!inner) return true;
      const parts = inner.split(",").map((s) => s.trim()).filter(Boolean);
      return parts.every((p) => {
        const idx = p.indexOf(":");
        if (idx < 0) return false;
        const k = p.slice(0, idx).trim();
        const v = p.slice(idx + 1).trim();
        return /^(?:[A-Za-z_$][\w$]*|["'][^"']+["'])$/.test(k) && isTrivialLiteralExpr(v);
      });
    }
  }
  return false;
}

function isSilentCatchBody(bodyRaw) {
  const body = bodyRaw.trim().replace(/^;+|;+$/g, "").trim();
  if (!body) return "empty_catch";
  if (/^(?:continue|break)$/.test(body)) return "silent_jump";
  if (/^void\s+[A-Za-z_$][\w$]*$/.test(body)) return "silent_void";
  const retM = body.match(/^return(?:\s+([\s\S]*))?$/);
  if (retM) {
    const expr = (retM[1] ?? "").trim();
    if (!expr) return "silent_return_void";
    if (isTrivialLiteralExpr(expr)) return "silent_return_literal";
  }
  return null;
}

export function scanSwallowedErrors(rawSrc, opts = {}) {
  const todayIso = opts.todayIso ?? new Date().toISOString().slice(0, 10);
  const rawLines = rawSrc.split(/\r?\n/);
  const stripped = stripComments(rawSrc);
  const hits = [];
  const invalidExemptions = [];

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineText = rawLines[idx] ?? "";
    if (!ALLOW_SWALLOW_MARKER_RE.test(lineText)) continue;
    const m = lineText.match(ALLOW_SWALLOW_STRICT_RE);
    if (!m) {
      invalidExemptions.push({ line: idx + 1, reason: 'Malformed @wxtz-allow-swallow — required format: @wxtz-allow-swallow(reason="...", expires="YYYY-MM-DD", approvedBy="...")' });
      continue;
    }
    const expires = m[2];
    if (expires < todayIso) {
      invalidExemptions.push({ line: idx + 1, reason: `Expired @wxtz-allow-swallow (expires="${expires}" < today "${todayIso}")` });
    }
  }

  const hasValidExemptionNear = (lineNo) => {
    for (const candidate of [lineNo - 1, lineNo - 2]) {
      if (candidate < 0 || candidate >= rawLines.length) continue;
      const m = (rawLines[candidate] ?? "").match(ALLOW_SWALLOW_STRICT_RE);
      if (m && m[2] >= todayIso) return true;
    }
    return false;
  };

  const catchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{/g;
  let m;
  while ((m = catchRe.exec(stripped)) !== null) {
    const before = stripped.slice(Math.max(0, m.index - 2), m.index);
    if (before.endsWith(".")) continue;
    const braceIdx = m.index + m[0].length - 1;
    const bal = extractBalanced(stripped, braceIdx, "{", "}");
    if (!bal) continue;
    const kind = isSilentCatchBody(bal.body);
    if (kind) {
      const line = stripped.slice(0, m.index).split("\n").length;
      if (!hasValidExemptionNear(line)) {
        hits.push({ line, kind, snippet: stripped.slice(m.index, bal.endIdx + 1).replace(/\s+/g, " ").slice(0, 90) });
      }
    }
  }

  const dotCatchRe = /\.catch\s*\(/g;
  while ((m = dotCatchRe.exec(stripped)) !== null) {
    const parenIdx = m.index + m[0].length - 1;
    const bal = extractBalanced(stripped, parenIdx, "(", ")");
    if (!bal) continue;
    const arg = bal.body.trim();
    let kind = null;
    const arrowM = arg.match(/^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*([\s\S]*)$/);
    if (arrowM) {
      const rhs = arrowM[1].trim();
      if (rhs.startsWith("{") && rhs.endsWith("}")) {
        const b = extractBalanced(rhs, 0, "{", "}");
        if (b && b.endIdx === rhs.length - 1) kind = isSilentCatchBody(b.body);
      } else if (isTrivialLiteralExpr(rhs)) {
        kind = "dot_catch_literal";
      }
    } else {
      const fnM = arg.match(/^(?:async\s+)?function\s*[A-Za-z_$]?[\w$]*\s*\([^)]*\)\s*\{([\s\S]*)\}$/);
      if (fnM) kind = isSilentCatchBody(fnM[1]);
    }
    if (kind) {
      const line = stripped.slice(0, m.index).split("\n").length;
      if (!hasValidExemptionNear(line)) {
        hits.push({ line, kind, snippet: stripped.slice(m.index, bal.endIdx + 1).replace(/\s+/g, " ").slice(0, 90) });
      }
    }
  }

  return { hits, invalidExemptions };
}

function extractBalancedParenBody(src, openParenIdx) {
  let depth = 0;
  let i = openParenIdx;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return src.slice(openParenIdx + 1, i);
    }
    i += 1;
  }
  return src.slice(openParenIdx + 1);
}

function countOrderPackageStatusInLiterals(strippedSrc) {
  let count = 0;
  FIND_WHERE_CALL_RE.lastIndex = 0;
  let match;
  while ((match = FIND_WHERE_CALL_RE.exec(strippedSrc)) !== null) {
    const openParenIdx = match.index + match[0].length - 1;
    const argsBody = extractBalancedParenBody(strippedSrc, openParenIdx);
    if (ORDER_PACKAGES_STATUS_IN_LITERAL_RE.test(argsBody)) {
      count += 1;
    }
  }
  return count;
}

function countDirectPostAlertWebhookCalls(strippedSrc) {
  let count = 0;
  DIRECT_POST_ALERT_WEBHOOK_RE.lastIndex = 0;
  let match;
  while ((match = DIRECT_POST_ALERT_WEBHOOK_RE.exec(strippedSrc)) !== null) {
    const prefix = strippedSrc.slice(Math.max(0, match.index - 24), match.index);
    if (/\bfunction\s+$/.test(prefix)) continue;
    count += 1;
  }
  return count;
}

function isStateRegistryFile(relPath) {
  return relPath === "packages/cloud/src/kit/stateWatch.ts";
}

function isAllowedAlertExitFile(relPath) {
  return relPath === "packages/shared/src/doudian/alertWebhook.ts" || relPath === "packages/cloud/src/kit/alertExit.ts";
}

export function measureRatchetMetrics(rootDir = ROOT, maxFileLines = DEFAULT_MAX_FILE_LINES, opts = {}) {
  const swallowedErrors = Object.fromEntries(RATCHET_PACKAGES.map((p) => [p, 0]));
  const swallowedByFile = {};
  const invalidSwallowExemptions = [];
  const watchedFileLines = {};
  const allFileLines = {};
  const oversizedNonWatchedFiles = {};
  const statusInLiteralByFile = {};
  const directWebhookByFile = {};
  let orderPackageStatusInLiteralOutsideRegistry = 0;
  let directPostAlertWebhookOutsideAlertExit = 0;
  const r6PkgSet = new Set(["shared", "cloud", "workstation"]);

  for (const rel of WATCHED_FILES) {
    const abs = path.join(rootDir, rel);
    watchedFileLines[rel] = fs.existsSync(abs) ? countLines(fs.readFileSync(abs, "utf8")) : 0;
  }

  for (const pkgSpec of ALL_LINE_GUARD_PACKAGES) {
    const srcRoot = path.join(rootDir, pkgSpec.relDir);
    for (const abs of walkProdSourceFiles(srcRoot)) {
      const rel = path.relative(rootDir, abs).replace(/\\/g, "/");
      const raw = fs.readFileSync(abs, "utf8");
      const lines = countLines(raw);
      allFileLines[rel] = lines;

      if (!WATCHED_FILE_SET.has(rel) && lines > maxFileLines) {
        oversizedNonWatchedFiles[rel] = lines;
      }

      const swScan = scanSwallowedErrors(raw, { todayIso: opts.todayIso });
      if (swScan.hits.length > 0) {
        swallowedErrors[pkgSpec.name] += swScan.hits.length;
        swallowedByFile[rel] = swScan.hits;
      }
      for (const ex of swScan.invalidExemptions) {
        invalidSwallowExemptions.push(`${rel}:${ex.line}: ${ex.reason}`);
      }

      if (!r6PkgSet.has(pkgSpec.name)) continue;
      const stripped = stripComments(raw);

      if (!isStateRegistryFile(rel)) {
        const statusHits = countOrderPackageStatusInLiterals(stripped);
        if (statusHits > 0) {
          orderPackageStatusInLiteralOutsideRegistry += statusHits;
          statusInLiteralByFile[rel] = statusHits;
        }
      }

      if (!isAllowedAlertExitFile(rel)) {
        const webhookHits = countDirectPostAlertWebhookCalls(stripped);
        if (webhookHits > 0) {
          directPostAlertWebhookOutsideAlertExit += webhookHits;
          directWebhookByFile[rel] = webhookHits;
        }
      }
    }
  }

  return {
    swallowedErrors,
    invalidSwallowExemptions,
    watchedFileLines,
    oversizedNonWatchedFiles,
    allFileLines,
    r6ClassBans: {
      orderPackageStatusInLiteralOutsideRegistry,
      directPostAlertWebhookOutsideAlertExit,
    },
    details: {
      swallowedByFile,
      statusInLiteralByFile,
      directWebhookByFile,
    },
  };
}

export function loadBaseline(baselinePath = BASELINE_PATH) {
  if (!fs.existsSync(baselinePath)) {
    throw new Error(`Missing ratchet baseline file: ${baselinePath}`);
  }
  return JSON.parse(fs.readFileSync(baselinePath, "utf8"));
}

export function checkRatchet(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const baseline = opts.baseline ?? loadBaseline(opts.baselinePath ?? BASELINE_PATH);
  const maxFileLines = typeof baseline.defaultMaxFileLines === "number" ? baseline.defaultMaxFileLines : DEFAULT_MAX_FILE_LINES;
  const packages = opts.packages ?? ALL_LINE_GUARD_PACKAGES.map((p) => p.name);
  const pkgSet = new Set(packages);
  const checkR6 = opts.checkR6 !== false;

  const measured = measureRatchetMetrics(rootDir, maxFileLines, { todayIso: opts.todayIso });
  const violations = [];
  const improvements = [];

  for (const inv of measured.invalidSwallowExemptions) {
    const pkg = inv.split("/")[1];
    if (pkgSet.has(pkg)) violations.push(`swallowExemption: ${inv}`);
  }

  for (const pkg of RATCHET_PACKAGES) {
    if (!pkgSet.has(pkg)) continue;
    const cur = measured.swallowedErrors[pkg];
    const base = baseline.swallowedErrors?.[pkg];
    if (typeof base !== "number") {
      violations.push(`Missing swallowedErrors.${pkg} in ratchet-baseline.json`);
    } else if (cur > base) {
      const sampleLocs = Object.entries(measured.details.swallowedByFile)
        .filter(([rel]) => rel.startsWith(`packages/${pkg}/`))
        .flatMap(([rel, hits]) => hits.map((h) => `${rel}:${h.line}[${h.kind}]`))
        .slice(0, 6)
        .join(", ");
      violations.push(`swallowedErrors.${pkg}: ${cur} > baseline ${base} (+${cur - base}) — log/rethrow/propagate Outcome<T> instead (sample: ${sampleLocs})`);
    } else if (cur < base) {
      improvements.push(`swallowedErrors.${pkg}: ${base} -> ${cur}`);
    }
  }

  for (const rel of WATCHED_FILES) {
    const pkg = rel.split("/")[1];
    if (!pkgSet.has(pkg)) continue;
    const cur = measured.watchedFileLines[rel];
    const base = baseline.watchedFileLines?.[rel];
    if (typeof base !== "number") {
      violations.push(`Missing watchedFileLines["${rel}"] in ratchet-baseline.json`);
    } else if (cur > base) {
      violations.push(`watchedFileLines["${rel}"]: ${cur} lines > baseline ${base} (+${cur - base})`);
    } else if (cur < base) {
      improvements.push(`watchedFileLines["${rel}"]: ${base} -> ${cur} lines`);
    }
  }

  const allowlist = baseline.fileLineAllowlist ?? {};
  for (const [rel, lines] of Object.entries(measured.allFileLines)) {
    const pkg = rel.split("/")[1];
    if (!pkgSet.has(pkg) || WATCHED_FILE_SET.has(rel)) continue;
    const allowedLimit = typeof allowlist[rel] === "number" ? allowlist[rel] : maxFileLines;
    if (lines > allowedLimit) {
      violations.push(
        typeof allowlist[rel] === "number"
          ? `fileLineAllowlist["${rel}"]: ${lines} lines > allowlisted ${allowedLimit} (+${lines - allowedLimit})`
          : `maxFileLines["${rel}"]: ${lines} lines > limit ${maxFileLines} (+${lines - maxFileLines})`,
      );
    } else if (typeof allowlist[rel] === "number" && lines < allowlist[rel]) {
      improvements.push(`fileLineAllowlist["${rel}"]: ${allowlist[rel]} -> ${lines} lines`);
    }
  }

  if (checkR6) {
    for (const key of ["orderPackageStatusInLiteralOutsideRegistry", "directPostAlertWebhookOutsideAlertExit"]) {
      const cur = measured.r6ClassBans[key];
      const base = baseline.r6ClassBans?.[key];
      if (typeof base !== "number") {
        violations.push(`Missing r6ClassBans.${key} in ratchet-baseline.json`);
      } else if (cur > base) {
        violations.push(`r6ClassBans.${key}: ${cur} > baseline ${base} (+${cur - base})`);
      } else if (cur < base) {
        improvements.push(`r6ClassBans.${key}: ${base} -> ${cur}`);
      }
    }
  }

  return { ok: violations.length === 0, violations, improvements, measured, baseline };
}

export function buildUpdatedBaseline({ rootDir = ROOT, baselinePath = BASELINE_PATH, allowIncrease = false } = {}) {
  const hasExisting = fs.existsSync(baselinePath);
  const prev = hasExisting ? loadBaseline(baselinePath) : null;
  const maxFileLines = typeof prev?.defaultMaxFileLines === "number" ? prev.defaultMaxFileLines : DEFAULT_MAX_FILE_LINES;
  const measured = measureRatchetMetrics(rootDir, maxFileLines);
  const increases = [];

  const nextSwallowed = {};
  for (const pkg of RATCHET_PACKAGES) {
    const cur = measured.swallowedErrors[pkg];
    const old = prev?.swallowedErrors?.[pkg];
    if (typeof old === "number" && cur > old) {
      increases.push(`swallowedErrors.${pkg}: ${old} -> ${cur}`);
    }
    nextSwallowed[pkg] = typeof old === "number" && !allowIncrease ? Math.min(old, cur) : cur;
  }

  const nextWatched = {};
  for (const rel of WATCHED_FILES) {
    const cur = measured.watchedFileLines[rel];
    const old = prev?.watchedFileLines?.[rel];
    if (typeof old === "number" && cur > old) {
      increases.push(`watchedFileLines["${rel}"]: ${old} -> ${cur}`);
    }
    nextWatched[rel] = typeof old === "number" && !allowIncrease ? Math.min(old, cur) : cur;
  }

  const prevAllow = prev?.fileLineAllowlist ?? {};
  const nextAllow = {};
  for (const [rel, lines] of Object.entries(measured.oversizedNonWatchedFiles).sort(([a], [b]) => a.localeCompare(b))) {
    const old = prevAllow[rel];
    if (prev && (typeof old !== "number" || lines > old)) {
      increases.push(`fileLineAllowlist["${rel}"]: ${typeof old === "number" ? old : maxFileLines} -> ${lines}`);
    }
    nextAllow[rel] = typeof old === "number" && !allowIncrease ? Math.min(old, lines) : lines;
  }

  const nextR6 = {};
  for (const key of ["orderPackageStatusInLiteralOutsideRegistry", "directPostAlertWebhookOutsideAlertExit"]) {
    const cur = measured.r6ClassBans[key];
    const old = prev?.r6ClassBans?.[key];
    if (typeof old === "number" && cur > old) {
      increases.push(`r6ClassBans.${key}: ${old} -> ${cur}`);
    }
    nextR6[key] = typeof old === "number" && !allowIncrease ? Math.min(old, cur) : cur;
  }

  if (increases.length > 0 && !allowIncrease) {
    return { ok: false, increases, nextBaseline: null, measured };
  }

  const nextBaseline = {
    schemaVersion: 2,
    defaultMaxFileLines: maxFileLines,
    swallowedErrors: nextSwallowed,
    watchedFileLines: nextWatched,
    fileLineAllowlist: nextAllow,
    r6ClassBans: nextR6,
  };
  return { ok: true, increases, nextBaseline, measured };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const doUpdate = args.has("--update");
  const allowIncrease = args.has("--allow-increase");
  const asJson = args.has("--json");

  if (doUpdate) {
    const res = buildUpdatedBaseline({ allowIncrease });
    if (!res.ok) {
      console.error("Refusing to raise ratchet baseline without --allow-increase:");
      for (const item of res.increases) console.error(`  - ${item}`);
      process.exit(1);
    }
    fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(res.nextBaseline, null, 2)}\n`, "utf8");
    if (asJson) {
      console.log(JSON.stringify({ updated: true, baseline: res.nextBaseline }, null, 2));
    } else {
      console.log(`Updated ${path.relative(ROOT, BASELINE_PATH)}`);
      console.log(JSON.stringify(res.nextBaseline, null, 2));
    }
    return;
  }

  const res = checkRatchet();
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok: res.ok,
          violations: res.violations,
          improvements: res.improvements,
          measured: {
            swallowedErrors: res.measured.swallowedErrors,
            watchedFileLines: res.measured.watchedFileLines,
            oversizedNonWatchedFiles: res.measured.oversizedNonWatchedFiles,
            r6ClassBans: res.measured.r6ClassBans,
          },
          baseline: res.baseline,
        },
        null,
        2,
      ),
    );
  } else if (res.ok) {
    console.log("Ratchet check PASSED.");
    if (res.improvements.length > 0) {
      console.log("Metrics lowered below baseline (run `npm run audit:ratchet -- --update` to tighten):");
      for (const item of res.improvements) console.log(`  - ${item}`);
    }
  } else {
    console.error("Ratchet check FAILED:");
    for (const v of res.violations) console.error(`  - ${v}`);
  }
  process.exit(res.ok ? 0 : 1);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
