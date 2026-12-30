#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { lexJsTs, lineNumberAtOffset, parseJsTsAst } from "./js-lexer.mjs";
import {
  CANONICAL_REPRO_DIR_SET,
  CANONICAL_TEST_DIR_SET,
  EXACT_SYNCED_GENERATED_FILE_SET,
  SRC_SCOPED_PACKAGE_SET,
} from "./test-hygiene.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const PROD_PACKAGE_DIRS = Object.freeze([
  { name: "shared", relDir: "packages/shared/src" },
  { name: "cloud", relDir: "packages/cloud/src" },
  { name: "workstation", relDir: "packages/workstation/src" },
  { name: "admin", relDir: "packages/admin/src" },
  { name: "mp-weaver", relDir: "packages/mp-weaver" },
  { name: "mp-buyer", relDir: "packages/mp-buyer" },
]);
export const WORKSPACE_PACKAGES = Object.freeze(PROD_PACKAGE_DIRS.map((p) => p.name));

export const MAX_SUPPRESSION_EXEMPTION_DAYS = 90;
export const MIN_SUPPRESSION_REASON_LEN = 4;
export const MIN_SUPPRESSION_APPROVER_LEN = 2;

const EXCLUDE_DIRS = new Set(["node_modules", "dist", "miniprogram_npm", ".git"]);
const JS_TS_EXT_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/;
const MISPLACED_TEST_FILE_RE = /\.test\.(?:[cm]?[tj]s|[tj]sx)$/i;
const FORBIDDEN_APPROVER_RE =
  /^(?:ai|bot|agent|llm|gpt|chatgpt|openai|claude|anthropic|gemini|codex|copilot|cursor|antigravity|assistant|auto|automated|self|machine|model|system|robot|script|ci|none|n\/a|na|tbd|todo|unknown)(?:$|[-_./:\s0-9].*)/i;

const LINT_DISABLE_DIRECTIVE_RE = /\b(?:oxlint|eslint)-disable(?:-next-line|-line)?\b/g;
export const LINT_DISABLE_TEST_RE = /\b(?:oxlint|eslint)-disable(?:-next-line|-line)?\b/;
export const TS_SUPPRESSION_RE = /(?:^|[^A-Za-z0-9_])@ts-(?:ignore|expect-error|nocheck)\b/;
const WXTZ_RULE_MENTION_RE = /\bwxtz\//i;
const VALID_RULE_NAME_RE = /^(?:@[a-z0-9-]+\/)?(?:[a-z0-9-]+\/)?[a-z][a-z0-9_-]*$/;
export const WORKAROUND_MARKER_RE = /\b(?:todo|fixme|hack|xxx|workaround)\b/i;
const SCRIPT_WORKAROUND_MARKER_RE = /\b(?:fixme|hack|xxx|workaround)\b|\btodo\s*:|(?:\/\/|\/\*+|\*)\s*todo\b/i;
const SCRIPT_UPPER_TODO_RE = /(?<!#\s)\bTODO\b/;

const REASON_ATTR_RE = /\breason="([^"\r\n]*)"/;
const APPROVED_BY_ATTR_RE = /\bapprovedBy="([^"\r\n]*)"/;
const EXPIRES_ATTR_RE = /\bexpires="([^"\r\n]*)"/;
const JSDOC_TAG_RE = /^@(type|param|returns|return|typedef|property|prop|template|callback)\b/;

export function getTodayCstIso(nowMs = Date.now()) {
  if (!Number.isFinite(nowMs)) {
    throw new TypeError(`Expected finite epoch milliseconds, got ${String(nowMs)}`);
  }
  return new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function isValidCalendarIsoDate(iso) {
  if (typeof iso !== "string") return false;
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function addDaysIso(iso, days) {
  if (!isValidCalendarIsoDate(iso)) {
    throw new Error(`Invalid ISO calendar date "${String(iso)}"`);
  }
  if (!Number.isSafeInteger(days)) {
    throw new TypeError(`Expected integer days offset, got ${String(days)}`);
  }
  const [y, mo, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1, d + days)).toISOString().slice(0, 10);
}

function readBalanced(str, startIdx, openCh, closeCh) {
  if (str[startIdx] !== openCh) return -1;
  let depth = 0;
  let quote = "";
  for (let i = startIdx; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\" && i + 1 < str.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function skipWs(str, idx) {
  let i = idx;
  while (i < str.length && /\s/.test(str[i])) i += 1;
  return i;
}

function isPureJsDocTypeSegment(inner) {
  let i = 0;
  let tagCount = 0;
  while (i < inner.length) {
    i = skipWs(inner, i);
    if (i >= inner.length) break;
    const tagMatch = inner.slice(i).match(JSDOC_TAG_RE);
    if (!tagMatch) return false;
    const tag = tagMatch[1];
    tagCount += 1;
    i = skipWs(inner, i + tagMatch[0].length);

    if (tag === "type" || tag === "returns" || tag === "return") {
      const endBrace = readBalanced(inner, i, "{", "}");
      if (endBrace < 0) return false;
      i = endBrace;
      continue;
    }

    if (tag === "param" || tag === "property" || tag === "prop" || tag === "typedef") {
      let sawTypeOrIdent = false;
      if (inner[i] === "{") {
        const endBrace = readBalanced(inner, i, "{", "}");
        if (endBrace < 0) return false;
        sawTypeOrIdent = true;
        i = skipWs(inner, endBrace);
      } else if (tag !== "typedef") {
        return false;
      }

      if (inner[i] === "[") {
        const endBracket = readBalanced(inner, i, "[", "]");
        if (endBracket < 0) return false;
        sawTypeOrIdent = true;
        i = endBracket;
      } else {
        const idMatch = inner.slice(i).match(/^[A-Za-z_$][\w$.]*/);
        if (idMatch) {
          sawTypeOrIdent = true;
          i += idMatch[0].length;
        } else if (tag !== "typedef") {
          return false;
        }
      }
      if (!sawTypeOrIdent) return false;
      continue;
    }

    if (tag === "template") {
      if (inner[i] === "{") {
        const endBrace = readBalanced(inner, i, "{", "}");
        if (endBrace < 0) return false;
        i = skipWs(inner, endBrace);
      }
      let paramCount = 0;
      while (i < inner.length) {
        if (inner[i] === "[") {
          const endBracket = readBalanced(inner, i, "[", "]");
          if (endBracket < 0) return false;
          i = endBracket;
          paramCount += 1;
        } else {
          const idMatch = inner.slice(i).match(/^[A-Za-z_$][\w$]*/);
          if (!idMatch) break;
          i += idMatch[0].length;
          paramCount += 1;
        }
        i = skipWs(inner, i);
        if (inner[i] === ",") {
          i = skipWs(inner, i + 1);
          continue;
        }
        break;
      }
      if (paramCount === 0) return false;
      continue;
    }

    if (tag === "callback") {
      const idMatch = inner.slice(i).match(/^[A-Za-z_$][\w$.]*/);
      if (!idMatch) return false;
      i += idMatch[0].length;
      continue;
    }
  }
  return tagCount > 0;
}

function cleanJsDocContentLines(commentText) {
  const rawBody = commentText.slice(3, commentText.endsWith("*/") ? -2 : undefined);
  return rawBody
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\*\s?/, "").trim())
    .filter((line) => line.length > 0);
}

export function isPureJsDocTypeBlock(relPath, commentText) {
  if (!relPath.endsWith(".js") || !commentText.startsWith("/**")) return false;
  const cleanedLines = cleanJsDocContentLines(commentText);
  if (cleanedLines.length === 0) return false;
  return isPureJsDocTypeSegment(cleanedLines.join("\n"));
}

export function countProseCommentLines(relPath, commentText) {
  if (!relPath.endsWith(".js") || !commentText.startsWith("/**")) {
    return countCommentNonBlankLines(commentText);
  }
  const cleanedLines = cleanJsDocContentLines(commentText);
  if (cleanedLines.length === 0) return countCommentNonBlankLines(commentText);
  if (isPureJsDocTypeSegment(cleanedLines.join("\n"))) return 0;

  let pureTypeTagCount = 0;
  let proseLines = 0;
  let idx = 0;
  while (idx < cleanedLines.length) {
    const line = cleanedLines[idx];
    if (!JSDOC_TAG_RE.test(line)) {
      proseLines += 1;
      idx += 1;
      continue;
    }
    let end = idx + 1;
    let candidate = line;
    while (end < cleanedLines.length && !JSDOC_TAG_RE.test(cleanedLines[end]) && !isPureJsDocTypeSegment(candidate)) {
      candidate = `${candidate}\n${cleanedLines[end]}`;
      end += 1;
    }
    if (isPureJsDocTypeSegment(candidate)) {
      pureTypeTagCount += 1;
      idx = end;
    } else {
      proseLines += 1;
      idx += 1;
    }
  }
  if (pureTypeTagCount === 0) {
    return countCommentNonBlankLines(commentText);
  }
  return proseLines;
}

export function countCommentNonBlankLines(commentText) {
  let count = 0;
  for (const line of commentText.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    if (line.trimStart().startsWith("#!")) continue;
    if (/^\/\/\/\s*<reference\b/.test(line.trimStart())) continue;
    count += 1;
  }
  return count;
}

function stripCommentWrapper(commentText) {
  if (commentText.startsWith("/*")) {
    return commentText.slice(2, commentText.endsWith("*/") ? -2 : undefined);
  }
  if (commentText.startsWith("//")) {
    return commentText.slice(2);
  }
  return commentText;
}

function findEarliestStopIdx(segment) {
  const candidates = [];
  const descMatch = segment.match(/(?:^|\s)--(?:\s|$)/);
  if (descMatch && descMatch.index !== undefined) {
    candidates.push(descMatch.index);
  }
  const attrMatch = segment.match(/\b(?:reason|expires|approvedBy)\s*=/);
  if (attrMatch && attrMatch.index !== undefined) {
    candidates.push(attrMatch.index);
  }
  const nextDirectiveMatch = segment.match(/\b(?:oxlint|eslint)-disable(?:-next-line|-line)?\b/);
  if (nextDirectiveMatch && nextDirectiveMatch.index !== undefined) {
    candidates.push(nextDirectiveMatch.index);
  }
  return candidates.length === 0 ? segment.length : Math.min(...candidates);
}

export function inspectLintDisableComment(commentText) {
  const body = stripCommentWrapper(commentText);
  if (WXTZ_RULE_MENTION_RE.test(body)) {
    return {
      ok: false,
      ruleId: "B01_self_disable",
      message: "Self-disable of wxtz/* rules is unconditionally forbidden",
    };
  }

  LINT_DISABLE_DIRECTIVE_RE.lastIndex = 0;
  let match;
  while ((match = LINT_DISABLE_DIRECTIVE_RE.exec(body)) !== null) {
    const afterDirective = body.slice(match.index + match[0].length);
    const stopIdx = findEarliestStopIdx(afterDirective);
    const ruleRegion = afterDirective
      .slice(0, stopIdx)
      .replace(/^\s*\*/gm, " ");
    const tokens = ruleRegion
      .split(/[\s,]+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);

    if (tokens.length === 0) {
      return {
        ok: false,
        ruleId: "B01_bare_disable",
        message: `Bare ${match[0]} without explicit rule name is forbidden`,
      };
    }

    const hasInvalidRuleToken = tokens.some(
      (tok) =>
        tok === "reason"
        || tok === "expires"
        || tok === "approvedBy"
        || !VALID_RULE_NAME_RE.test(tok),
    );
    if (hasInvalidRuleToken) {
      return {
        ok: false,
        ruleId: "B01_bare_disable",
        message: `${match[0]} must list explicit lint rule name(s) before "--" or metadata`,
      };
    }
  }

  return { ok: true };
}

export function isForbiddenApprover(approver) {
  const trimmed = typeof approver === "string" ? approver.trim() : "";
  return FORBIDDEN_APPROVER_RE.test(trimmed);
}

export function inspectSuppressionMetadata(commentText, todayIso, maxExpiresIso) {
  const problems = [];

  const reasonMatch = commentText.match(REASON_ATTR_RE);
  if (!reasonMatch) {
    problems.push('missing reason="..."');
  } else if (reasonMatch[1].trim().length < MIN_SUPPRESSION_REASON_LEN) {
    problems.push(`reason must be at least ${MIN_SUPPRESSION_REASON_LEN} non-whitespace chars`);
  }

  const approvedByMatch = commentText.match(APPROVED_BY_ATTR_RE);
  if (!approvedByMatch) {
    problems.push('missing approvedBy="..."');
  } else if (approvedByMatch[1].trim().length < MIN_SUPPRESSION_APPROVER_LEN) {
    problems.push(`approvedBy must be at least ${MIN_SUPPRESSION_APPROVER_LEN} non-whitespace chars`);
  } else if (isForbiddenApprover(approvedByMatch[1])) {
    problems.push(`self-minted/non-human approvedBy="${approvedByMatch[1].trim()}" is forbidden`);
  }

  const expiresMatch = commentText.match(EXPIRES_ATTR_RE);
  if (!expiresMatch) {
    problems.push('missing expires="YYYY-MM-DD"');
  } else {
    const expires = expiresMatch[1].trim();
    if (!isValidCalendarIsoDate(expires)) {
      problems.push(`invalid calendar date expires="${expires}"`);
    } else if (expires < todayIso) {
      problems.push(`expired suppression expires="${expires}" < today "${todayIso}"`);
    } else if (expires > maxExpiresIso) {
      problems.push(
        `suppression expiry exceeds ${MAX_SUPPRESSION_EXEMPTION_DAYS} days (expires="${expires}" > "${maxExpiresIso}")`,
      );
    }
  }

  return problems;
}

export function inspectSuppressionComment(commentText, todayIso, maxExpiresIso, isProd = true) {
  const hits = [];
  const isLintDisable = LINT_DISABLE_TEST_RE.test(commentText);
  const isTsSuppression = TS_SUPPRESSION_RE.test(commentText);
  if (isLintDisable) {
    const b01 = inspectLintDisableComment(commentText);
    if (!b01.ok) hits.push({ ruleId: b01.ruleId, message: b01.message });
  }
  if (isLintDisable || isTsSuppression) {
    const metaProblems = inspectSuppressionMetadata(commentText, todayIso, maxExpiresIso);
    if (metaProblems.length > 0) {
      hits.push({ ruleId: "B02_metadata", message: `Invalid suppression metadata (${metaProblems.join("; ")})` });
    }
    if (!isProd) {
      hits.push({ ruleId: "RT17_scripts_suppression", message: "Lint/TypeScript suppressions are unconditionally forbidden in scripts/" });
    }
  }
  if (isProd && WORKAROUND_MARKER_RE.test(commentText)) {
    hits.push({ ruleId: "B02_workaround_marker", message: "Unresolved todo/fixme/hack/xxx/workaround comment is forbidden in production packages" });
  } else if (!isProd && (SCRIPT_WORKAROUND_MARKER_RE.test(commentText) || SCRIPT_UPPER_TODO_RE.test(commentText))) {
    hits.push({ ruleId: "B02_workaround_marker", message: "Unresolved TODO/FIXME/HACK/XXX/workaround comment is forbidden in scripts/" });
  }
  return hits;
}

export function scanSourceSuppressions(rawSrc, relPath = "<memory>", opts = {}) {
  const todayIso = opts.todayIso ?? getTodayCstIso();
  if (!isValidCalendarIsoDate(todayIso)) {
    throw new Error(`Invalid opts.todayIso "${String(todayIso)}"`);
  }
  const maxExpiresIso = addDaysIso(todayIso, MAX_SUPPRESSION_EXEMPTION_DAYS);
  const scope = opts.scope ?? (relPath.startsWith("scripts/") ? "scripts" : "prod");
  const isProd = scope === "prod";

  const lexComments = lexJsTs(rawSrc).comments;
  const parsed = parseJsTsAst(rawSrc, relPath, { sourceType: "module" });
  const commentsByKey = new Map();
  for (const c of lexComments) commentsByKey.set(`${c.line}:${c.text}`, c);
  if (parsed.errors.length === 0) {
    for (const c of parsed.comments) {
      const entry = { line: lineNumberAtOffset(rawSrc, c.start), text: rawSrc.slice(c.start, c.end) };
      const key = `${entry.line}:${entry.text}`;
      if (!commentsByKey.has(key)) commentsByKey.set(key, entry);
    }
  }
  const comments = [...commentsByKey.values()].sort((a, b) => a.line - b.line);
  const violations = [];
  let proseCommentLines = 0;

  for (const comment of comments) {
    if (comment.text.trimStart().startsWith("#!")) continue;
    for (const hit of inspectSuppressionComment(comment.text, todayIso, maxExpiresIso, isProd)) {
      violations.push({ relPath, line: comment.line, ruleId: hit.ruleId, message: hit.message });
    }
    if (isProd) proseCommentLines += countProseCommentLines(relPath, comment.text);
  }

  return { violations, proseCommentLines };
}

export function walkGuardSourceFiles(absDir, rootDir = ROOT, dirViolations = null) {
  if (!fs.existsSync(absDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    const full = path.join(absDir, entry.name);
    const relPath = path.relative(rootDir, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" && CANONICAL_TEST_DIR_SET.has(relPath)) continue;
      if (entry.name === "__repro__" && CANONICAL_REPRO_DIR_SET.has(relPath)) continue;
      if (dirViolations && (entry.name === "__tests__" || entry.name === "__repro__")) {
        dirViolations.push({
          relPath,
          line: 1,
          ruleId: "FB02_noncanonical_test_dir",
          message: `Non-canonical ${entry.name}/ directory "${relPath}" is forbidden; use canonical TEST_DIRS/REPRO_DIRS only`,
        });
      }
      out.push(...walkGuardSourceFiles(full, rootDir, dirViolations));
    } else if (
      entry.isFile()
      && JS_TS_EXT_RE.test(entry.name)
      && !EXACT_SYNCED_GENERATED_FILE_SET.has(relPath)
    ) {
      out.push(full);
    }
  }
  return out;
}

export function checkSuppressionGuard(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const todayIso = opts.todayIso ?? getTodayCstIso();
  if (!isValidCalendarIsoDate(todayIso)) {
    throw new Error(`Invalid opts.todayIso "${String(todayIso)}"`);
  }
  const pkgSet = opts.packages === undefined || opts.packages === null ? null : new Set(opts.packages);

  const violations = [];
  const proseCommentLinesByFile = {};
  let proseCommentLines = 0;
  let scannedProdFiles = 0;
  let scannedScriptFiles = 0;

  for (const pkgSpec of PROD_PACKAGE_DIRS) {
    if (pkgSet && !pkgSet.has(pkgSpec.name)) continue;
    const walkRelDir = SRC_SCOPED_PACKAGE_SET.has(pkgSpec.name) ? `packages/${pkgSpec.name}` : pkgSpec.relDir;
    const absDir = path.join(rootDir, walkRelDir);
    for (const absFile of walkGuardSourceFiles(absDir, rootDir, violations)) {
      const relPath = path.relative(rootDir, absFile).replace(/\\/g, "/");
      const rawSrc = fs.readFileSync(absFile, "utf8");
      const scan = scanSourceSuppressions(rawSrc, relPath, { todayIso, scope: "prod" });
      scannedProdFiles += 1;
      if (SRC_SCOPED_PACKAGE_SET.has(pkgSpec.name) && !relPath.startsWith(`${pkgSpec.relDir}/`)) {
        violations.push({
          relPath,
          line: 1,
          ruleId: "FB02_outside_src",
          message: `Code file under packages/${pkgSpec.name}/ outside src/ is forbidden`,
        });
      }
      if (MISPLACED_TEST_FILE_RE.test(path.basename(relPath))) {
        violations.push({
          relPath,
          line: 1,
          ruleId: "RT04_misplaced_test",
          message: "Test file outside __tests__/ is forbidden; move to __tests__/ or __repro__/",
        });
      }
      violations.push(...scan.violations);
      proseCommentLines += scan.proseCommentLines;
      if (scan.proseCommentLines > 0) {
        proseCommentLinesByFile[relPath] = scan.proseCommentLines;
      }
    }
  }

  if (!pkgSet) {
    const scriptsAbsDir = path.join(rootDir, "scripts");
    for (const absFile of walkGuardSourceFiles(scriptsAbsDir, rootDir, violations)) {
      const relPath = path.relative(rootDir, absFile).replace(/\\/g, "/");
      const rawSrc = fs.readFileSync(absFile, "utf8");
      const scan = scanSourceSuppressions(rawSrc, relPath, { todayIso, scope: "scripts" });
      scannedScriptFiles += 1;
      if (MISPLACED_TEST_FILE_RE.test(path.basename(relPath))) {
        violations.push({
          relPath,
          line: 1,
          ruleId: "RT04_misplaced_test",
          message: "Test file outside __tests__/ is forbidden; move to __tests__/ or __repro__/",
        });
      }
      violations.push(...scan.violations);
    }
  }

  const formattedViolations = violations.map(
    (v) => `${v.relPath}:${v.line}: [${v.ruleId}] ${v.message}`,
  );

  return {
    ok: violations.length === 0,
    todayIso,
    scannedProdFiles,
    scannedScriptFiles,
    proseCommentLines,
    proseCommentLinesByFile,
    violations,
    formattedViolations,
  };
}

function main() {
  const asJson = parseArgs({ args: process.argv.slice(2), options: { json: { type: "boolean", default: false } }, strict: true, allowPositionals: false }).values.json;
  const res = checkSuppressionGuard();
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok: res.ok,
          todayIso: res.todayIso,
          scannedProdFiles: res.scannedProdFiles,
          scannedScriptFiles: res.scannedScriptFiles,
          proseCommentLines: res.proseCommentLines,
          proseCommentLinesByFile: res.proseCommentLinesByFile,
          violations: res.formattedViolations,
        },
        null,
        2,
      ),
    );
  } else if (res.ok) {
    console.log(
      `[suppression-guard] OK — ${res.scannedProdFiles} prod + ${res.scannedScriptFiles} script files clean (proseCommentLines=${res.proseCommentLines}).`,
    );
  } else {
    console.error(`[suppression-guard] FAILED (${res.formattedViolations.length} violation(s)):`);
    for (const v of res.formattedViolations) console.error(`  - ${v}`);
  }
  process.exit(res.ok ? 0 : 1);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
