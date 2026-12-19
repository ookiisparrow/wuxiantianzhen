#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractBalancedAligned, lexJsTs, splitTopLevelCommasAligned } from "./js-lexer.mjs";
import { checkSuppressionGuard, isForbiddenApprover } from "./suppression-guard.mjs";
import {
  CANONICAL_REPRO_DIR_SET,
  CANONICAL_TEST_DIR_SET,
  SRC_SCOPED_PACKAGE_SET,
} from "./test-hygiene.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const BASELINE_REL_PATH = "scripts/audit/ratchet-baseline.json";
export const BASELINE_PATH = path.join(ROOT, BASELINE_REL_PATH);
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

export const WATCHED_FILES = Object.freeze([]);

const EXCLUDE_DIRS = new Set(["node_modules", "dist", ".git"]);
const WATCHED_FILE_SET = new Set(WATCHED_FILES);

const ALLOW_SWALLOW_MARKER_RE = /@wxtz-allow-swallow\b/g;
const ALLOW_SWALLOW_STRICT_RE =
  /^@wxtz-allow-swallow\(\s*reason="([^"]+)"\s*,\s*expires="(\d{4}-\d{2}-\d{2})"\s*,\s*approvedBy="([^"]+)"\s*\)/;
const MAX_SWALLOW_EXEMPTION_DAYS = 366;

const DIRECT_POST_ALERT_WEBHOOK_RE = /\b(?:postAlertWebhook|formatAlertWebhookRequest)\s*\(/g;
const FIND_WHERE_CALL_RE = /\bfindWhere(?:Chunked)?\s*(?:<[^>()]*>)?\s*\(/g;
const ORDER_PACKAGES_STATUS_IN_LITERAL_RE = /\bORDER_PACKAGES\b[\s\S]*?\bstatus\s*:\s*\{\s*\$in\s*:\s*\[/;
const STATUS_IN_VAR_DECL_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\{[^;{}]*\bstatus\s*:\s*\{\s*\$in\s*:\s*\[/g;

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
  return lexJsTs(src).codeNoComments;
}

function isValidCalendarIsoDate(iso) {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function addDaysIso(iso, days) {
  const [y, mo, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function lineNumberAt(src, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < src.length; i += 1) {
    if (src[i] === "\n") line += 1;
  }
  return line;
}

function trimAligned(codeOnly, raw) {
  let start = 0;
  let end = codeOnly.length;
  while (start < end && /\s/.test(codeOnly[start])) start += 1;
  while (end > start && /\s/.test(codeOnly[end - 1])) end -= 1;
  return { codeOnly: codeOnly.slice(start, end), raw: raw.slice(start, end) };
}

function stripOuterParensAndTsCasts(codeOnly, raw) {
  let cur = trimAligned(codeOnly, raw);
  while (true) {
    let changed = false;
    while (cur.codeOnly.startsWith("(") && cur.codeOnly.endsWith(")")) {
      const b = extractBalancedAligned(cur.codeOnly, cur.raw, 0, "(", ")");
      if (b && b.endIdx === cur.codeOnly.length - 1) {
        cur = trimAligned(b.bodyCodeOnly, b.bodyRaw);
        changed = true;
      } else {
        break;
      }
    }
    // Strip trailing top-level TypeScript `as <Type>` or `satisfies <Type>`
    let depthParen = 0;
    let depthBrace = 0;
    let depthBracket = 0;
    let castIdx = -1;
    for (let i = 0; i < cur.codeOnly.length; i += 1) {
      const ch = cur.codeOnly[i];
      if (ch === "(") depthParen += 1;
      else if (ch === ")") depthParen -= 1;
      else if (ch === "{") depthBrace += 1;
      else if (ch === "}") depthBrace -= 1;
      else if (ch === "[") depthBracket += 1;
      else if (ch === "]") depthBracket -= 1;
      else if (depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
        const tail = cur.codeOnly.slice(i);
        const m = tail.match(/^\s+(?:as|satisfies)\s+\S/);
        if (m && i > 0) {
          castIdx = i;
          break;
        }
      }
    }
    if (castIdx > 0) {
      cur = trimAligned(cur.codeOnly.slice(0, castIdx), cur.raw.slice(0, castIdx));
      changed = true;
    }
    if (!changed) break;
  }
  return cur;
}

const BINARY_OP_GROUPS = Object.freeze([
  new Set(["??", "||", "&&"]),
  new Set(["|"]),
  new Set(["^"]),
  new Set(["&"]),
  new Set(["===", "!==", "==", "!="]),
  new Set(["<=", ">=", "<", ">"]),
  new Set([">>>", ">>", "<<"]),
  new Set(["+", "-"]),
  new Set(["*", "/", "%"]),
  new Set(["**"]),
]);

const ALL_BINARY_OPS_SORTED = Object.freeze([
  "===", "!==", ">>>", "&&=", "||=", "??=", "**=", "<<=", ">>=",
  "==", "!=", "<=", ">=", ">>", "<<", "&&", "||", "??", "**", "=>",
  "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "?.",
  "+", "-", "*", "/", "%", "&", "|", "^", "<", ">", "=",
]);

function isValueEndChar(ch) {
  return /[A-Za-z0-9_$)\]}'"`/]/.test(ch);
}

function findTopLevelBinarySplit(c, r, groupOps) {
  let dp = 0;
  let db = 0;
  let dk = 0;
  const tokens = [];
  for (let i = 0; i < c.length; i += 1) {
    const ch = c[i];
    if (ch === "(") { dp += 1; continue; }
    if (ch === ")") { dp -= 1; continue; }
    if (ch === "{") { db += 1; continue; }
    if (ch === "}") { db -= 1; continue; }
    if (ch === "[") { dk += 1; continue; }
    if (ch === "]") { dk -= 1; continue; }
    if (dp !== 0 || db !== 0 || dk !== 0) continue;
    const matched = ALL_BINARY_OPS_SORTED.find((op) => c.startsWith(op, i));
    if (!matched) continue;
    if (groupOps.has(matched)) {
      let prevIdx = i - 1;
      while (prevIdx >= 0 && /\s/.test(c[prevIdx])) prevIdx -= 1;
      const isBinaryAddSub = (matched !== "+" && matched !== "-") || (prevIdx >= 0 && isValueEndChar(c[prevIdx]));
      if (isBinaryAddSub && i > 0 && i + matched.length < c.length) {
        tokens.push({ start: i, end: i + matched.length });
      }
    }
    i += matched.length - 1;
  }
  if (tokens.length === 0) return null;
  const last = tokens[tokens.length - 1];
  return {
    leftCode: c.slice(0, last.start),
    leftRaw: r.slice(0, last.start),
    rightCode: c.slice(last.end),
    rightRaw: r.slice(last.end),
  };
}

function findTopLevelTernarySplit(c, r) {
  let dp = 0;
  let db = 0;
  let dk = 0;
  let qIdx = -1;
  let qDepth = 0;
  for (let i = 0; i < c.length; i += 1) {
    const ch = c[i];
    if (ch === "(") { dp += 1; continue; }
    if (ch === ")") { dp -= 1; continue; }
    if (ch === "{") { db += 1; continue; }
    if (ch === "}") { db -= 1; continue; }
    if (ch === "[") { dk += 1; continue; }
    if (ch === "]") { dk -= 1; continue; }
    if (dp !== 0 || db !== 0 || dk !== 0) continue;
    if (ch === "?") {
      if (c[i + 1] === "?" || c[i + 1] === ".") { i += 1; continue; }
      if (qIdx < 0) qIdx = i;
      qDepth += 1;
    } else if (ch === ":" && qIdx >= 0) {
      qDepth -= 1;
      if (qDepth === 0) {
        return {
          condCode: c.slice(0, qIdx),
          condRaw: r.slice(0, qIdx),
          consCode: c.slice(qIdx + 1, i),
          consRaw: r.slice(qIdx + 1, i),
          altCode: c.slice(i + 1),
          altRaw: r.slice(i + 1),
        };
      }
    }
  }
  return null;
}

function isTrivialTemplateLiteralAligned(c, r, trivialVars = null) {
  if (!c.startsWith("`") || !c.endsWith("`") || c.length < 2) return false;
  let i = 1;
  const end = c.length - 1;
  while (i < end) {
    if (c[i] === "$" && c[i + 1] === "{") {
      const b = extractBalancedAligned(c, r, i + 1, "{", "}");
      if (!b || b.endIdx >= end) return false;
      if (!isTrivialLiteralExprAligned(b.bodyCodeOnly, b.bodyRaw, 0, trivialVars)) return false;
      i = b.endIdx + 1;
      continue;
    }
    if (c[i] !== " " && c[i] !== "\n" && c[i] !== "\r" && c[i] !== "\t") return false;
    i += 1;
  }
  return true;
}

function isTrivialLiteralExprAligned(codeOnlyRaw, rawAligned, depth = 0, trivialVars = null) {
  if (depth > 16) return false;
  const cur = stripOuterParensAndTsCasts(codeOnlyRaw, rawAligned);
  const c = cur.codeOnly;
  const r = cur.raw;
  if (!c) return true;
  if (/^(?:null|undefined|false|true|NaN|Infinity|-?\d+(?:\.\d+)?|void\s+0|void\s+[A-Za-z_$][\w$]*)$/.test(c)) return true;
  if (trivialVars && trivialVars.has(c)) return true;
  // Quoted string or no-substitution template literal (codeOnly has quotes with spaces inside)
  if (/^(?:' *'|" *"|` *`)$/.test(c)) return true;
  if (isTrivialTemplateLiteralAligned(c, r, trivialVars)) return true;
  // Promise.resolve(<trivial>)
  const prMatch = c.match(/^Promise\s*\.\s*resolve\s*\(/);
  if (prMatch) {
    const openIdx = prMatch[0].length - 1;
    const b = extractBalancedAligned(c, r, openIdx, "(", ")");
    if (b && b.endIdx === c.length - 1) {
      return !b.bodyCodeOnly.trim() || isTrivialLiteralExprAligned(b.bodyCodeOnly, b.bodyRaw, depth + 1, trivialVars);
    }
  }
  // Primitive coercion wrappers of trivial values: Number(0), String(""), Boolean(0), Object(null)
  const wrapMatch = c.match(/^(?:Number|String|Boolean|BigInt|Object|Array|Symbol)\s*\(/);
  if (wrapMatch) {
    const openIdx = wrapMatch[0].length - 1;
    const b = extractBalancedAligned(c, r, openIdx, "(", ")");
    if (b && b.endIdx === c.length - 1) {
      if (!b.bodyCodeOnly.trim()) return true;
      const elems = splitTopLevelCommasAligned(b.bodyCodeOnly, b.bodyRaw).filter((p) => p.codeOnly.trim().length > 0);
      return elems.every((p) => isTrivialLiteralExprAligned(p.codeOnly, p.raw, depth + 1, trivialVars));
    }
  }
  const builtinCallMatch = c.match(/^(?:Math|JSON|Array|Object)\s*\.\s*[A-Za-z_$][\w$]*\s*\(/);
  if (builtinCallMatch) {
    const openIdx = builtinCallMatch[0].length - 1;
    const b = extractBalancedAligned(c, r, openIdx, "(", ")");
    if (b && b.endIdx === c.length - 1) {
      if (!b.bodyCodeOnly.trim()) return true;
      const elems = splitTopLevelCommasAligned(b.bodyCodeOnly, b.bodyRaw).filter((p) => p.codeOnly.trim().length > 0);
      return elems.every((p) => isTrivialLiteralExprAligned(p.codeOnly, p.raw, depth + 1, trivialVars));
    }
  }
  // Array literal of trivial literals: [], [null], [0, ""]
  if (c.startsWith("[") && c.endsWith("]")) {
    const b = extractBalancedAligned(c, r, 0, "[", "]");
    if (b && b.endIdx === c.length - 1) {
      if (!b.bodyCodeOnly.trim()) return true;
      const elems = splitTopLevelCommasAligned(b.bodyCodeOnly, b.bodyRaw).filter((p) => p.codeOnly.trim().length > 0);
      return elems.every((p) => isTrivialLiteralExprAligned(p.codeOnly, p.raw, depth + 1, trivialVars));
    }
  }
  // Object literal (nested allowed) of trivial literals: { ok: false, result: { stage: "skipped" } }
  if (c.startsWith("{") && c.endsWith("}")) {
    const b = extractBalancedAligned(c, r, 0, "{", "}");
    if (b && b.endIdx === c.length - 1) {
      if (!b.bodyCodeOnly.trim()) return true;
      const props = splitTopLevelCommasAligned(b.bodyCodeOnly, b.bodyRaw).filter((p) => p.codeOnly.trim().length > 0);
      return props.every((p) => {
        const trimmed = trimAligned(p.codeOnly, p.raw);
        let colonIdx = -1;
        let dp = 0;
        let db = 0;
        let dk = 0;
        for (let i = 0; i < trimmed.codeOnly.length; i += 1) {
          const ch = trimmed.codeOnly[i];
          if (ch === "(") dp += 1;
          else if (ch === ")") dp -= 1;
          else if (ch === "{") db += 1;
          else if (ch === "}") db -= 1;
          else if (ch === "[") dk += 1;
          else if (ch === "]") dk -= 1;
          else if (ch === ":" && dp === 0 && db === 0 && dk === 0) {
            colonIdx = i;
            break;
          }
        }
        if (colonIdx < 0) return false;
        const keyCode = trimmed.codeOnly.slice(0, colonIdx).trim();
        if (!/^(?:[A-Za-z_$][\w$]*|' *'|" *")$/.test(keyCode)) return false;
        return isTrivialLiteralExprAligned(trimmed.codeOnly.slice(colonIdx + 1), trimmed.raw.slice(colonIdx + 1), depth + 1, trivialVars);
      });
    }
  }
  // Comma sequence expression of trivial expressions: (0, 0)
  const commaParts = splitTopLevelCommasAligned(c, r);
  if (commaParts.length > 1) {
    return commaParts.every((p) => p.codeOnly.trim().length > 0 && isTrivialLiteralExprAligned(p.codeOnly, p.raw, depth + 1, trivialVars));
  }
  // Ternary expression of trivial expressions: true ? 0 : 1
  const tern = findTopLevelTernarySplit(c, r);
  if (tern) {
    return (
      isTrivialLiteralExprAligned(tern.condCode, tern.condRaw, depth + 1, trivialVars)
      && isTrivialLiteralExprAligned(tern.consCode, tern.consRaw, depth + 1, trivialVars)
      && isTrivialLiteralExprAligned(tern.altCode, tern.altRaw, depth + 1, trivialVars)
    );
  }
  // Binary constant expression of trivial expressions: 0 + 0, "" + "", null ?? []
  for (const groupOps of BINARY_OP_GROUPS) {
    const bin = findTopLevelBinarySplit(c, r, groupOps);
    if (bin) {
      return (
        isTrivialLiteralExprAligned(bin.leftCode, bin.leftRaw, depth + 1, trivialVars)
        && isTrivialLiteralExprAligned(bin.rightCode, bin.rightRaw, depth + 1, trivialVars)
      );
    }
  }
  // Unary prefix expression of trivial expression: !0, ~0, +0, -0, typeof null, void (0 + 0)
  const unaryM = c.match(/^(?:!|~|\+(?!\+)|-(?!-)|typeof\s+|void\s+)/);
  if (unaryM) {
    const restC = c.slice(unaryM[0].length);
    const restR = r.slice(unaryM[0].length);
    if (restC.trim().length > 0) {
      return isTrivialLiteralExprAligned(restC, restR, depth + 1, trivialVars);
    }
  }
  return false;
}

function splitTopLevelStatementsAligned(codeOnly, raw) {
  const stmts = [];
  let dp = 0;
  let db = 0;
  let dk = 0;
  let start = 0;
  for (let i = 0; i < codeOnly.length; i += 1) {
    const ch = codeOnly[i];
    if (ch === "(") dp += 1;
    else if (ch === ")") dp -= 1;
    else if (ch === "{") db += 1;
    else if (ch === "}") db -= 1;
    else if (ch === "[") dk += 1;
    else if (ch === "]") dk -= 1;
    else if (ch === ";" && dp === 0 && db === 0 && dk === 0) {
      const seg = trimAligned(codeOnly.slice(start, i), raw.slice(start, i));
      if (seg.codeOnly.length > 0) stmts.push(seg);
      start = i + 1;
    }
  }
  const tail = trimAligned(codeOnly.slice(start), raw.slice(start));
  if (tail.codeOnly.length > 0) stmts.push(tail);
  return stmts;
}

function isConsequentOnlyThrowOrSilent(codeOnly, raw, catchParamName) {
  let innerCode = codeOnly;
  let innerRaw = raw;
  if (innerCode.startsWith("{") && innerCode.endsWith("}")) {
    const b = extractBalancedAligned(innerCode, innerRaw, 0, "{", "}");
    if (!b || b.endIdx !== innerCode.length - 1) return false;
    innerCode = b.bodyCodeOnly;
    innerRaw = b.bodyRaw;
  }
  const stmts = splitTopLevelStatementsAligned(innerCode, innerRaw);
  if (stmts.length === 0) return true;
  return stmts.every(
    (s) => /^throw\b/.test(s.codeOnly) || isSilentCatchBodyAligned(s.codeOnly, s.raw, catchParamName) !== null,
  );
}

function isSingleBranchIfSilent(codeOnly, raw, catchParamName) {
  const m = codeOnly.match(/^if\s*\(/);
  if (!m) return false;
  const condBal = extractBalancedAligned(codeOnly, raw, m[0].length - 1, "(", ")");
  if (!condBal) return false;
  const afterCond = trimAligned(codeOnly.slice(condBal.endIdx + 1), raw.slice(condBal.endIdx + 1));
  if (!afterCond.codeOnly) return false;
  let consCode;
  let consRaw;
  if (afterCond.codeOnly.startsWith("{")) {
    const bodyBal = extractBalancedAligned(afterCond.codeOnly, afterCond.raw, 0, "{", "}");
    if (!bodyBal) return false;
    const tail = afterCond.codeOnly.slice(bodyBal.endIdx + 1).trim();
    if (tail.length > 0) return false;
    consCode = afterCond.codeOnly.slice(0, bodyBal.endIdx + 1);
    consRaw = afterCond.raw.slice(0, bodyBal.endIdx + 1);
  } else {
    if (/\belse\b/.test(afterCond.codeOnly)) return false;
    consCode = afterCond.codeOnly;
    consRaw = afterCond.raw;
  }
  if (!isConsequentOnlyThrowOrSilent(consCode, consRaw, catchParamName)) return false;
  const cond = stripOuterParensAndTsCasts(condBal.bodyCodeOnly, condBal.bodyRaw).codeOnly;
  if (/^(?:false|0|null|undefined|NaN|' *'|" *"|` *`|!\s*true|!\s*1)$/.test(cond)) return true;
  if (!catchParamName) return true;
  const mentionsParam = new RegExp(`\\b${catchParamName}\\b`).test(cond);
  if (mentionsParam) return false;
  return !/error|err\b|fault|abort|cancel|stale|unloaded|seq/i.test(cond);
}

function isSilentCatchBodyAligned(bodyCodeOnly, bodyRaw, catchParamName = null) {
  const stmts = splitTopLevelStatementsAligned(bodyCodeOnly, bodyRaw);
  if (stmts.length === 0) return "empty_catch";

  const trivialVars = new Set();
  let lastKind = null;
  for (const s of stmts) {
    const c = s.codeOnly;
    const r = s.raw;
    if (/^(?:continue|break)$/.test(c)) {
      lastKind = "silent_jump";
      continue;
    }
    if (/^void\s+(?:0|[A-Za-z_$][\w$]*)$/.test(c)) {
      lastKind = "silent_void";
      continue;
    }
    if (
      c !== "return" &&
      c !== "throw" &&
      c !== "debugger" &&
      (isTrivialLiteralExprAligned(c, r, 0, trivialVars) || /^[A-Za-z_$][\w$]*$/.test(c))
    ) {
      lastKind = "silent_noop_expr";
      continue;
    }
    const declM = c.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*/);
    if (declM) {
      const rhsCode = c.slice(declM[0].length);
      const rhsRaw = r.slice(declM[0].length);
      const rhsStripped = stripOuterParensAndTsCasts(rhsCode, rhsRaw);
      if (isTrivialLiteralExprAligned(rhsCode, rhsRaw, 0, trivialVars)) {
        trivialVars.add(declM[1]);
        lastKind = "silent_void";
        continue;
      }
      if (/^[A-Za-z_$][\w$]*$/.test(rhsStripped.codeOnly)) {
        if (trivialVars.has(rhsStripped.codeOnly)) trivialVars.add(declM[1]);
        lastKind = "silent_void";
        continue;
      }
      return null;
    }
    if (isSingleBranchIfSilent(c, r, catchParamName)) {
      lastKind = "silent_partial_if";
      continue;
    }
    const assignM = c.match(/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*=\s*([\s\S]+)$/);
    if (assignM) {
      const eqIdx = c.indexOf("=");
      if (isTrivialLiteralExprAligned(c.slice(eqIdx + 1), r.slice(eqIdx + 1), 0, trivialVars)) {
        lastKind = "silent_assign_literal";
        continue;
      }
      return null;
    }
    const retM = c.match(/^return(?:\s+([\s\S]*))?$/);
    if (retM) {
      const restCode = c.slice("return".length);
      const restRaw = r.slice("return".length);
      if (!restCode.trim()) {
        lastKind = "silent_return_void";
        continue;
      }
      const restStripped = stripOuterParensAndTsCasts(restCode, restRaw);
      if (
        isTrivialLiteralExprAligned(restCode, restRaw, 0, trivialVars) ||
        /^[A-Za-z_$][\w$]*$/.test(restStripped.codeOnly)
      ) {
        lastKind = "silent_return_literal";
        continue;
      }
      return null;
    }
    return null;
  }
  return lastKind;
}

function findLocalHandlerDefAligned(ident, fileCodeOnly, fileRaw) {
  if (!fileCodeOnly) return null;
  // function ident(...) { ... }
  const fnRe = new RegExp(`\\bfunction\\s+${ident}\\s*\\(`, "g");
  const fm = fnRe.exec(fileCodeOnly);
  if (fm) {
    const pBal = extractBalancedAligned(fileCodeOnly, fileRaw, fm.index + fm[0].length - 1, "(", ")");
    if (pBal) {
      const openBrace = fileCodeOnly.indexOf("{", pBal.endIdx + 1);
      if (openBrace >= 0) {
        const bBal = extractBalancedAligned(fileCodeOnly, fileRaw, openBrace, "{", "}");
        if (bBal) {
          return { kind: "block", codeOnly: bBal.bodyCodeOnly, raw: bBal.bodyRaw };
        }
      }
    }
  }
  // const/let/var ident = <expr>;
  const varRe = new RegExp(`\\b(?:const|let|var)\\s+${ident}\\b[^=;]*=`, "g");
  const vm = varRe.exec(fileCodeOnly);
  if (vm) {
    const start = vm.index + vm[0].length;
    let dp = 0;
    let db = 0;
    let dk = 0;
    let end = fileCodeOnly.length;
    for (let i = start; i < fileCodeOnly.length; i += 1) {
      const ch = fileCodeOnly[i];
      if (ch === "(") dp += 1;
      else if (ch === ")") dp -= 1;
      else if (ch === "{") db += 1;
      else if (ch === "}") {
        if (db === 0) {
          end = i;
          break;
        }
        db -= 1;
        if (db === 0 && dp === 0 && dk === 0) {
          end = i + 1;
          break;
        }
      } else if (ch === "[") dk += 1;
      else if (ch === "]") dk -= 1;
      else if ((ch === ";" || ch === "\n") && dp === 0 && db === 0 && dk === 0) {
        const seg = fileCodeOnly.slice(start, i).trim();
        if (seg.length > 0 && !seg.endsWith("=>")) {
          end = i;
          break;
        }
      }
    }
    return { kind: "expr", codeOnly: fileCodeOnly.slice(start, end), raw: fileRaw.slice(start, end) };
  }
  return null;
}

function classifyPromiseRejectionHandlerAligned(argCodeOnly, argRaw, fileCodeOnly = "", fileRaw = "", visitedIdents = new Set()) {
  const cur = stripOuterParensAndTsCasts(argCodeOnly, argRaw);
  const c = cur.codeOnly;
  const r = cur.raw;
  if (!c) return null;

  // Bare identifier callback (e.g. `.catch(noop)`, `.catch(ignoreErr)`, or local silent function alias)
  if (/^[A-Za-z_$][\w$]*$/.test(c)) {
    if (/^(?:noop|ignore\w*|swallow\w*|silence\w*|eat\w*|drop\w*|discard\w*|empty\w*)$/i.test(c)) {
      return "dot_catch_noop";
    }
    if (fileCodeOnly && !visitedIdents.has(c)) {
      visitedIdents.add(c);
      const def = findLocalHandlerDefAligned(c, fileCodeOnly, fileRaw);
      if (def?.kind === "block") {
        return isSilentCatchBodyAligned(def.codeOnly, def.raw);
      }
      if (def?.kind === "expr") {
        return classifyPromiseRejectionHandlerAligned(def.codeOnly, def.raw, fileCodeOnly, fileRaw, visitedIdents);
      }
    }
    return null;
  }

  // Arrow function: `(async )? ( (...) | ident ) ( : ReturnType )? => body`
  let idx = 0;
  const asyncM = c.match(/^async\s+/);
  if (asyncM) idx = asyncM[0].length;

  let afterParamsIdx = -1;
  if (c[idx] === "(") {
    const pBal = extractBalancedAligned(c, r, idx, "(", ")");
    if (pBal) afterParamsIdx = pBal.endIdx + 1;
  } else {
    const idM = c.slice(idx).match(/^[A-Za-z_$][\w$]*/);
    if (idM) afterParamsIdx = idx + idM[0].length;
  }
  if (afterParamsIdx >= 0) {
    // Find top-level `=>` after optional TS return type annotation `: ...`
    let dp = 0;
    let db = 0;
    let dk = 0;
    let da = 0;
    let arrowIdx = -1;
    for (let j = afterParamsIdx; j < c.length - 1; j += 1) {
      const ch = c[j];
      if (ch === "(") dp += 1;
      else if (ch === ")") dp -= 1;
      else if (ch === "{") db += 1;
      else if (ch === "}") db -= 1;
      else if (ch === "[") dk += 1;
      else if (ch === "]") dk -= 1;
      else if (ch === "<") da += 1;
      else if (ch === ">" && c[j - 1] !== "=") da = Math.max(0, da - 1);
      else if (ch === "=" && c[j + 1] === ">" && dp === 0 && db === 0 && dk === 0 && da === 0) {
        arrowIdx = j;
        break;
      }
    }
    if (arrowIdx >= 0) {
      const rhs = trimAligned(c.slice(arrowIdx + 2), r.slice(arrowIdx + 2));
      if (rhs.codeOnly.startsWith("{") && rhs.codeOnly.endsWith("}")) {
        const b = extractBalancedAligned(rhs.codeOnly, rhs.raw, 0, "{", "}");
        if (b && b.endIdx === rhs.codeOnly.length - 1) return isSilentCatchBodyAligned(b.bodyCodeOnly, b.bodyRaw);
      } else {
        const rhsStripped = stripOuterParensAndTsCasts(rhs.codeOnly, rhs.raw);
        if (
          isTrivialLiteralExprAligned(rhs.codeOnly, rhs.raw) ||
          /^[A-Za-z_$][\w$]*$/.test(rhsStripped.codeOnly)
        ) {
          return "dot_catch_literal";
        }
      }
      return null;
    }
  }

  // Function expression: `(async )? function [name](...) [ : ReturnType ] { ... }`
  const fnHead = c.match(/^(?:async\s+)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\(/);
  if (fnHead) {
    const pBal = extractBalancedAligned(c, r, fnHead[0].length - 1, "(", ")");
    if (pBal) {
      const openBrace = c.indexOf("{", pBal.endIdx + 1);
      if (openBrace >= 0) {
        const bBal = extractBalancedAligned(c, r, openBrace, "{", "}");
        if (bBal && bBal.endIdx === c.length - 1) {
          return isSilentCatchBodyAligned(bBal.bodyCodeOnly, bBal.bodyRaw);
        }
      }
    }
  }

  return null;
}

function findEnclosingTryInfo(codeOnly, catchIdx) {
  // Walk backwards over whitespace to find the `}` closing the `try { ... }` block
  let i = catchIdx - 1;
  while (i >= 0 && /\s/.test(codeOnly[i])) i -= 1;
  if (i < 0 || codeOnly[i] !== "}") return null;
  // Find matching `{`
  let depth = 0;
  let openBraceIdx = -1;
  for (let j = i; j >= 0; j -= 1) {
    if (codeOnly[j] === "}") depth += 1;
    else if (codeOnly[j] === "{") {
      depth -= 1;
      if (depth === 0) {
        openBraceIdx = j;
        break;
      }
    }
  }
  if (openBraceIdx < 0) return null;
  const beforeBrace = codeOnly.slice(0, openBraceIdx);
  const tryMatch = beforeBrace.match(/\btry\s*$/);
  if (!tryMatch) return null;
  const tryIdx = openBraceIdx - tryMatch[0].length;
  return {
    line: lineNumberAt(codeOnly, tryIdx),
    bodyCodeOnly: codeOnly.slice(openBraceIdx + 1, i).trim(),
  };
}

function isPureDecodeUriFallback(tryBodyCodeOnly, catchBodyCodeOnly) {
  const retIdent = catchBodyCodeOnly.trim().match(/^return\s+([A-Za-z_$][\w$]*)\s*;?$/);
  if (!retIdent) return false;
  const ident = retIdent[1];
  const tryM = tryBodyCodeOnly.match(/^return\s+decodeURIComponent\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*;?$/);
  return Boolean(tryM && tryM[1] === ident);
}

function isIdenticalNonTrivialIdentArrow(arg0, arg1) {
  const c0 = arg0.codeOnly.trim();
  const c1 = arg1.codeOnly.trim();
  if (!c0 || c0 !== c1) return false;
  const m = c0.match(/^\(\s*\)\s*=>\s*([A-Za-z_$][\w$]*)$/);
  if (!m) return false;
  return !/^(?:undefined|null|NaN|Infinity|true|false|noop|ignore\w*|swallow\w*|silence\w*|eat\w*|drop\w*|discard\w*|empty\w*)$/i.test(m[1]);
}

function resolvePromiseMethodKey(rawKey, codeNoComments, searchBeforeIdx) {
  const trimmed = rawKey.trim();
  const litM = trimmed.match(/^(["'`])(catch|then)\1$/);
  if (litM) return litM[2];
  if (!/^[A-Za-z_$][\w$]*$/.test(trimmed)) return null;
  const prefix = codeNoComments.slice(0, searchBeforeIdx);
  const esc = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const varRe = new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*(?::[^=]+)?=\\s*(["'\`])(catch|then)\\1`, "g");
  let lastMethod = null;
  let vm;
  while ((vm = varRe.exec(prefix)) !== null) lastMethod = vm[2];
  if (lastMethod) return lastMethod;
  const paramLitRe = new RegExp(`\\b${esc}\\s*:\\s*(["'])(catch|then)\\1`, "g");
  while ((vm = paramLitRe.exec(prefix)) !== null) lastMethod = vm[2];
  if (lastMethod) return lastMethod;
  const paramTypeRe = new RegExp(`\\b${esc}\\s*:\\s*([A-Za-z_$][\\w$]*)`, "g");
  let typeName = null;
  while ((vm = paramTypeRe.exec(prefix)) !== null) typeName = vm[1];
  if (typeName) {
    const tEsc = typeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const genRe = new RegExp(`\\b${tEsc}\\s+extends\\s+(["'])(catch|then)\\1`, "g");
    while ((vm = genRe.exec(prefix)) !== null) lastMethod = vm[2];
    if (lastMethod) return lastMethod;
    const aliasRe = new RegExp(`\\btype\\s+${tEsc}\\s*=\\s*(["'])(catch|then)\\1`, "g");
    while ((vm = aliasRe.exec(prefix)) !== null) lastMethod = vm[2];
    if (lastMethod) return lastMethod;
  }
  return null;
}

function scanLexedSwallowed(lex, baseLineOffset, validExemptions, hits) {
  const { codeOnly, codeNoComments } = lex;

  const consumeExemption = (candidateLines) => {
    for (const ex of validExemptions) {
      if (ex.used) continue;
      if (candidateLines.includes(ex.line)) {
        ex.used = true;
        return true;
      }
    }
    return false;
  };

  // 1. try { ... } catch (...) { ... }
  const catchRe = /\bcatch\b/g;
  let m;
  while ((m = catchRe.exec(codeOnly)) !== null) {
    const before = codeOnly.slice(Math.max(0, m.index - 2), m.index);
    if (before.endsWith(".")) continue;
    const tryInfo = findEnclosingTryInfo(codeOnly, m.index);
    if (tryInfo === null) continue; // skips object/class methods like `{ catch() {} }`
    const tryLineLocal = tryInfo.line;

    let braceSearchStart = m.index + m[0].length;
    while (braceSearchStart < codeOnly.length && /\s/.test(codeOnly[braceSearchStart])) braceSearchStart += 1;
    let catchParamName = null;
    if (codeOnly[braceSearchStart] === "(") {
      const pBal = extractBalancedAligned(codeOnly, codeNoComments, braceSearchStart, "(", ")");
      if (!pBal) continue;
      const pm = pBal.bodyCodeOnly.trim().match(/^([A-Za-z_$][\w$]*)/);
      if (pm) catchParamName = pm[1];
      braceSearchStart = pBal.endIdx + 1;
      while (braceSearchStart < codeOnly.length && /\s/.test(codeOnly[braceSearchStart])) braceSearchStart += 1;
    }
    if (codeOnly[braceSearchStart] !== "{") continue;
    const bal = extractBalancedAligned(codeOnly, codeNoComments, braceSearchStart, "{", "}");
    if (!bal) continue;
    if (isPureDecodeUriFallback(tryInfo.bodyCodeOnly, bal.bodyCodeOnly)) continue;
    const kind = isSilentCatchBodyAligned(bal.bodyCodeOnly, bal.bodyRaw, catchParamName);
    if (kind) {
      const catchLine = baseLineOffset + lineNumberAt(codeOnly, m.index) - 1;
      const tryLine = baseLineOffset + tryLineLocal - 1;
      if (!consumeExemption([catchLine, catchLine - 1, tryLine, tryLine - 1])) {
        hits.push({
          line: catchLine,
          kind,
          snippet: codeNoComments.slice(m.index, bal.endIdx + 1).replace(/\s+/g, " ").slice(0, 90),
        });
      }
    }
  }

  // 2. .catch<...>(handler), .then<...>(onFulfilled, onRejected), and computed p[c](...)
  const promiseHandlerRe = /\.\s*(catch|then)\s*(?:<[^>()]*>)?\s*\(/g;
  while ((m = promiseHandlerRe.exec(codeOnly)) !== null) {
    const method = m[1];
    const parenIdx = m.index + m[0].length - 1;
    const bal = extractBalancedAligned(codeOnly, codeNoComments, parenIdx, "(", ")");
    if (!bal) continue;
    const args = splitTopLevelCommasAligned(bal.bodyCodeOnly, bal.bodyRaw);
    if (method === "then" && args.length >= 2 && isIdenticalNonTrivialIdentArrow(args[0], args[1])) {
      continue;
    }
    const handlerArg = method === "catch" ? args[0] : args.length >= 2 ? args[1] : null;
    if (!handlerArg) continue;
    const kind = classifyPromiseRejectionHandlerAligned(handlerArg.codeOnly, handlerArg.raw, codeOnly, codeNoComments);
    if (kind) {
      const hitLine = baseLineOffset + lineNumberAt(codeOnly, m.index) - 1;
      if (!consumeExemption([hitLine, hitLine - 1])) {
        hits.push({
          line: hitLine,
          kind,
          snippet: codeNoComments.slice(m.index, bal.endIdx + 1).replace(/\s+/g, " ").slice(0, 90),
        });
      }
    }
  }

  const computedCallRe = /(?<=[A-Za-z0-9_$)\]])\s*\[\s*([^\]\r\n]+)\s*\]\s*(?:<[^>()]*>)?\s*\(/g;
  while ((m = computedCallRe.exec(codeOnly)) !== null) {
    const rawKey = codeNoComments.slice(m.index + m[0].indexOf("[") + 1, m.index + m[0].lastIndexOf("]"));
    const method = resolvePromiseMethodKey(rawKey, codeNoComments, m.index);
    if (!method) continue;
    const parenIdx = m.index + m[0].length - 1;
    const bal = extractBalancedAligned(codeOnly, codeNoComments, parenIdx, "(", ")");
    if (!bal) continue;
    const args = splitTopLevelCommasAligned(bal.bodyCodeOnly, bal.bodyRaw);
    if (method === "then" && args.length >= 2 && isIdenticalNonTrivialIdentArrow(args[0], args[1])) {
      continue;
    }
    const handlerArg = method === "catch" ? args[0] : args.length >= 2 ? args[1] : null;
    if (!handlerArg) continue;
    const kind = classifyPromiseRejectionHandlerAligned(handlerArg.codeOnly, handlerArg.raw, codeOnly, codeNoComments);
    if (kind) {
      const hitLine = baseLineOffset + lineNumberAt(codeOnly, m.index) - 1;
      if (!consumeExemption([hitLine, hitLine - 1])) {
        hits.push({
          line: hitLine,
          kind,
          snippet: codeNoComments.slice(m.index, bal.endIdx + 1).replace(/\s+/g, " ").slice(0, 90),
        });
      }
    }
  }

  const reflectApplyRe = /\bReflect\s*\.\s*apply\s*(?:<[^>()]*>)?\s*\(/g;
  while ((m = reflectApplyRe.exec(codeOnly)) !== null) {
    const parenIdx = m.index + m[0].length - 1;
    const bal = extractBalancedAligned(codeOnly, codeNoComments, parenIdx, "(", ")");
    if (!bal) continue;
    const args = splitTopLevelCommasAligned(bal.bodyCodeOnly, bal.bodyRaw);
    if (args.length < 3) continue;
    const targetStripped = stripOuterParensAndTsCasts(args[0].codeOnly, args[0].raw).codeOnly;
    const targetMethodM = targetStripped.match(/(?:\.\s*(catch|then)|\[\s*(["'`])(catch|then)\2\s*\])\s*$/);
    const method = targetMethodM ? (targetMethodM[1] ?? targetMethodM[3]) : null;
    if (!method) continue;
    const argList = stripOuterParensAndTsCasts(args[2].codeOnly, args[2].raw);
    if (!argList.codeOnly.startsWith("[") || !argList.codeOnly.endsWith("]")) continue;
    const arrBal = extractBalancedAligned(argList.codeOnly, argList.raw, 0, "[", "]");
    if (!arrBal || arrBal.endIdx !== argList.codeOnly.length - 1) continue;
    const callArgs = splitTopLevelCommasAligned(arrBal.bodyCodeOnly, arrBal.bodyRaw);
    if (method === "then" && callArgs.length >= 2 && isIdenticalNonTrivialIdentArrow(callArgs[0], callArgs[1])) {
      continue;
    }
    const handlerArg = method === "catch" ? callArgs[0] : callArgs.length >= 2 ? callArgs[1] : null;
    if (!handlerArg) continue;
    const kind = classifyPromiseRejectionHandlerAligned(handlerArg.codeOnly, handlerArg.raw, codeOnly, codeNoComments);
    if (kind) {
      const hitLine = baseLineOffset + lineNumberAt(codeOnly, m.index) - 1;
      if (!consumeExemption([hitLine, hitLine - 1])) {
        hits.push({
          line: hitLine,
          kind,
          snippet: codeNoComments.slice(m.index, bal.endIdx + 1).replace(/\s+/g, " ").slice(0, 90),
        });
      }
    }
  }
}

export function scanSwallowedErrors(rawSrc, opts = {}) {
  const todayIso = opts.todayIso ?? new Date().toISOString().slice(0, 10);
  const maxIso = addDaysIso(todayIso, MAX_SWALLOW_EXEMPTION_DAYS);
  const lex = lexJsTs(rawSrc);
  const hits = [];
  const invalidExemptions = [];
  const validExemptions = [];

  // Parse @wxtz-allow-swallow STRICTLY inside real JS/TS comments (every occurrence per comment)
  for (const c of lex.comments) {
    ALLOW_SWALLOW_MARKER_RE.lastIndex = 0;
    let m;
    while ((m = ALLOW_SWALLOW_MARKER_RE.exec(c.text)) !== null) {
      const rest = c.text.slice(m.index);
      const strict = rest.match(ALLOW_SWALLOW_STRICT_RE);
      if (!strict) {
        invalidExemptions.push({
          line: c.line,
          reason: 'Malformed @wxtz-allow-swallow — required format: @wxtz-allow-swallow(reason="...", expires="YYYY-MM-DD", approvedBy="...")',
        });
        continue;
      }
      const reason = strict[1].trim();
      const expires = strict[2];
      const approvedBy = strict[3].trim();
      if (!reason || !approvedBy) {
        invalidExemptions.push({ line: c.line, reason: "Empty/whitespace reason or approvedBy in @wxtz-allow-swallow" });
        continue;
      }
      if (isForbiddenApprover(approvedBy)) {
        invalidExemptions.push({ line: c.line, reason: `Self-minted/non-human approvedBy="${approvedBy}" is forbidden in @wxtz-allow-swallow` });
        continue;
      }
      if (!isValidCalendarIsoDate(expires)) {
        invalidExemptions.push({ line: c.line, reason: `Invalid calendar date in @wxtz-allow-swallow (expires="${expires}")` });
        continue;
      }
      if (expires < todayIso) {
        invalidExemptions.push({ line: c.line, reason: `Expired @wxtz-allow-swallow (expires="${expires}" < today "${todayIso}")` });
        continue;
      }
      if (expires > maxIso) {
        invalidExemptions.push({
          line: c.line,
          reason: `Overly distant @wxtz-allow-swallow expiry (expires="${expires}" > max ${MAX_SWALLOW_EXEMPTION_DAYS}d "${maxIso}")`,
        });
        continue;
      }
      validExemptions.push({ line: c.line, used: false });
    }
  }

  scanLexedSwallowed(lex, 1, validExemptions, hits);

  // Also scan JS embedded inside template literals (e.g. in-page ego browser scripts) with full comment stripping
  for (const tpl of lex.templateBodies) {
    if (!/\bcatch\b|\.\s*then\b/.test(tpl.raw)) continue;
    const innerLex = lexJsTs(tpl.raw);
    scanLexedSwallowed(innerLex, tpl.startLine, validExemptions, hits);
  }

  hits.sort((a, b) => a.line - b.line);
  return { hits, invalidExemptions };
}

function walkProdSourceFiles(dir, rootDir = ROOT) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      if (entry.name === "__tests__" && CANONICAL_TEST_DIR_SET.has(rel)) continue;
      if (entry.name === "__repro__" && CANONICAL_REPRO_DIR_SET.has(rel)) continue;
      out.push(...walkProdSourceFiles(full, rootDir));
    } else if (/\.(?:[cm]?[tj]s|[tj]sx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function extractBalancedParenBody(src, openParenIdx) {
  const b = extractBalancedAligned(src, src, openParenIdx, "(", ")");
  return b ? b.bodyRaw : src.slice(openParenIdx + 1);
}

function countOrderPackageStatusInLiterals(strippedSrc) {
  let count = 0;
  const statusInFilterVars = new Set();
  STATUS_IN_VAR_DECL_RE.lastIndex = 0;
  let vm;
  while ((vm = STATUS_IN_VAR_DECL_RE.exec(strippedSrc)) !== null) {
    statusInFilterVars.add(vm[1]);
  }
  FIND_WHERE_CALL_RE.lastIndex = 0;
  let match;
  while ((match = FIND_WHERE_CALL_RE.exec(strippedSrc)) !== null) {
    const openParenIdx = match.index + match[0].length - 1;
    const argsBody = extractBalancedParenBody(strippedSrc, openParenIdx);
    if (ORDER_PACKAGES_STATUS_IN_LITERAL_RE.test(argsBody)) {
      count += 1;
      continue;
    }
    if (/\bORDER_PACKAGES\b/.test(argsBody) && statusInFilterVars.size > 0) {
      for (const varName of statusInFilterVars) {
        if (new RegExp(`,\\s*${varName}\\b`).test(argsBody)) {
          count += 1;
          break;
        }
      }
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
  return (
    relPath === "packages/shared/src/doudian/alertWebhook.ts"
    || relPath === "packages/cloud/src/kit/alertExit.ts"
    || relPath === "packages/workstation/src/alertNotifier.ts"
  );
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
    const walkRelDir = SRC_SCOPED_PACKAGE_SET.has(pkgSpec.name) ? `packages/${pkgSpec.name}` : pkgSpec.relDir;
    const srcRoot = path.join(rootDir, walkRelDir);
    for (const abs of walkProdSourceFiles(srcRoot, rootDir)) {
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

  const suppressionReport = checkSuppressionGuard({ rootDir, todayIso: opts.todayIso });

  return {
    swallowedErrors,
    invalidSwallowExemptions,
    suppressionViolations: suppressionReport.formattedViolations,
    proseCommentLines: suppressionReport.proseCommentLines,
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
      suppressionViolationDetails: suppressionReport.violations,
      proseCommentLinesByFile: suppressionReport.proseCommentLinesByFile,
    },
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function normalizeBaseRef(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /^0+$/.test(trimmed)) return null;
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid base git ref: ${trimmed}`);
  }
  return trimmed;
}

function resolveBaselineRelPath(rootDir, baselinePath) {
  if (baselinePath) {
    const rel = path.relative(rootDir, baselinePath).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel;
    }
  }
  return BASELINE_REL_PATH;
}

function loadBaselineFromGitRef(rootDir, baseRef, relPath = BASELINE_REL_PATH) {
  const resolvedSha = execFileSync("git", ["rev-parse", "--verify", `${baseRef}^{commit}`], {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const listed = execFileSync("git", ["ls-tree", "--name-only", resolvedSha, "--", relPath], {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!listed) {
    return { exists: false, baseline: null, resolvedSha };
  }
  const rawJson = execFileSync("git", ["show", `${resolvedSha}:${relPath}`], {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { exists: true, baseline: JSON.parse(rawJson), resolvedSha };
}

export function compareBaselinesMonotonic(baseBaseline, currentBaseline) {
  const regressions = [];
  if (!isPlainObject(baseBaseline)) {
    return { ok: false, regressions: ["base baseline must be an object"] };
  }
  if (!isPlainObject(currentBaseline)) {
    return { ok: false, regressions: ["current baseline must be an object"] };
  }

  for (const key of ["defaultMaxFileLines", "maxProseCommentLines"]) {
    if (!Object.hasOwn(baseBaseline, key) || !isFiniteNumber(baseBaseline[key])) continue;
    const baseVal = baseBaseline[key];
    const curVal = currentBaseline[key];
    if (!Object.hasOwn(currentBaseline, key) || !isFiniteNumber(curVal)) {
      regressions.push(`${key}: removed or invalid (base ${baseVal})`);
    } else if (curVal > baseVal) {
      regressions.push(`${key}: ${baseVal} -> ${curVal} (+${curVal - baseVal})`);
    }
  }

  for (const section of ["swallowedErrors", "watchedFileLines", "r6ClassBans"]) {
    const baseMap = baseBaseline[section];
    if (!isPlainObject(baseMap)) continue;
    const curMap = currentBaseline[section];
    if (!isPlainObject(curMap)) {
      regressions.push(`${section}: removed or invalid section`);
      continue;
    }
    for (const [key, baseVal] of Object.entries(baseMap).sort(([a], [b]) => a.localeCompare(b))) {
      if (!isFiniteNumber(baseVal)) continue;
      const curVal = curMap[key];
      if (!Object.hasOwn(curMap, key) || !isFiniteNumber(curVal)) {
        regressions.push(`${section}["${key}"]: removed or invalid (base ${baseVal})`);
      } else if (curVal > baseVal) {
        regressions.push(`${section}["${key}"]: ${baseVal} -> ${curVal} (+${curVal - baseVal})`);
      }
    }
  }

  const baseAllow = isPlainObject(baseBaseline.fileLineAllowlist) ? baseBaseline.fileLineAllowlist : {};
  const rawCurAllow = currentBaseline.fileLineAllowlist;
  if (rawCurAllow !== undefined && !isPlainObject(rawCurAllow)) {
    regressions.push("fileLineAllowlist: invalid object");
  } else {
    const curAllow = rawCurAllow ?? {};
    for (const [rel, curVal] of Object.entries(curAllow).sort(([a], [b]) => a.localeCompare(b))) {
      if (!isFiniteNumber(curVal)) {
        regressions.push(`fileLineAllowlist["${rel}"]: invalid limit ${String(curVal)}`);
      } else if (!Object.hasOwn(baseAllow, rel) || !isFiniteNumber(baseAllow[rel])) {
        regressions.push(`fileLineAllowlist["${rel}"]: added ${curVal} (not in base allowlist)`);
      } else if (curVal > baseAllow[rel]) {
        regressions.push(`fileLineAllowlist["${rel}"]: ${baseAllow[rel]} -> ${curVal} (+${curVal - baseAllow[rel]})`);
      }
    }
  }

  return { ok: regressions.length === 0, regressions };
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
  const warnings = [];
  const improvements = [];

  let baseRef = null;
  if (opts.baseRef !== undefined && opts.baseRef !== null) {
    try {
      baseRef = normalizeBaseRef(opts.baseRef);
    } catch (err) {
      violations.push(`baselineRegression[${String(opts.baseRef)}]: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (baseRef) {
    const rawReason =
      opts.allowBaselineIncreaseReason !== undefined
        ? opts.allowBaselineIncreaseReason
        : process.env.WXTZ_ALLOW_BASELINE_INCREASE_REASON;
    const allowReason = typeof rawReason === "string" ? rawReason.trim() : "";
    const relBaselinePath = resolveBaselineRelPath(rootDir, opts.baselinePath);
    try {
      const baseLoad = loadBaselineFromGitRef(rootDir, baseRef, relBaselinePath);
      if (baseLoad.exists) {
        const cmp = compareBaselinesMonotonic(baseLoad.baseline, baseline);
        if (!cmp.ok) {
          if (allowReason.length > 0) {
            warnings.push(
              `[NEEDS_HUMAN_REVIEW] Ratchet baseline regression vs ${baseRef} allowed by WXTZ_ALLOW_BASELINE_INCREASE_REASON="${allowReason}": ${cmp.regressions.join("; ")}`,
            );
          } else {
            for (const reg of cmp.regressions) {
              violations.push(`baselineRegression[${baseRef}]: ${reg}`);
            }
          }
        }
      }
    } catch (err) {
      violations.push(`baselineRegression[${baseRef}]: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const inv of measured.invalidSwallowExemptions) {
    const pkg = inv.split("/")[1];
    if (pkgSet.has(pkg)) violations.push(`swallowExemption: ${inv}`);
  }

  for (const sv of measured.details.suppressionViolationDetails ?? []) {
    if (sv.relPath.startsWith("packages/")) {
      const pkg = sv.relPath.split("/")[1];
      if (pkgSet.has(pkg)) {
        violations.push(`suppressionGuard: ${sv.relPath}:${sv.line}: [${sv.ruleId}] ${sv.message}`);
      }
    } else if (!opts.packages) {
      violations.push(`suppressionGuard: ${sv.relPath}:${sv.line}: [${sv.ruleId}] ${sv.message}`);
    }
  }

  if (!opts.packages) {
    const curProse = measured.proseCommentLines;
    const baseProse = baseline.maxProseCommentLines;
    if (typeof baseProse !== "number") {
      violations.push("Missing maxProseCommentLines in ratchet-baseline.json");
    } else if (curProse > baseProse) {
      const proseEntries = Object.entries(measured.details.proseCommentLinesByFile ?? {})
        .sort(([relA, a], [relB, b]) => b - a || relA.localeCompare(relB));
      const shownFiles = proseEntries
        .slice(0, 12)
        .map(([rel, count]) => `${rel}(${count})`)
        .join(", ");
      const extraCount = proseEntries.length > 12 ? `, +${proseEntries.length - 12} more` : "";
      violations.push(
        `maxProseCommentLines: ${curProse} > baseline ${baseProse} (+${curProse - baseProse}) — remove narrative comments (in .js files, pure JSDoc type tags like @param/@returns/@type without prose count as 0)${shownFiles ? ` [files: ${shownFiles}${extraCount}]` : ""}`,
      );
    } else if (curProse < baseProse) {
      improvements.push(`maxProseCommentLines: ${baseProse} -> ${curProse}`);
    }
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
    const r6Guidance = {
      orderPackageStatusInLiteralOutsideRegistry: {
        byFileKey: "statusInLiteralByFile",
        replacement: "packages/shared/src/stateWatch.ts",
      },
      directPostAlertWebhookOutsideAlertExit: {
        byFileKey: "directWebhookByFile",
        replacement: "packages/cloud/src/kit/alertExit.ts",
      },
    };
    for (const key of ["orderPackageStatusInLiteralOutsideRegistry", "directPostAlertWebhookOutsideAlertExit"]) {
      const cur = measured.r6ClassBans[key];
      const base = baseline.r6ClassBans?.[key];
      if (typeof base !== "number") {
        violations.push(`Missing r6ClassBans.${key} in ratchet-baseline.json`);
      } else if (cur > base) {
        const guidance = r6Guidance[key];
        const offenders = Object.entries(measured.details[guidance.byFileKey] ?? {})
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([rel, count]) => `${rel}(${count})`)
          .join(", ");
        violations.push(
          `r6ClassBans.${key}: ${cur} > baseline ${base} (+${cur - base}) — use ${guidance.replacement} instead${offenders ? ` (files: ${offenders})` : ""}`,
        );
      } else if (cur < base) {
        improvements.push(`r6ClassBans.${key}: ${base} -> ${cur}`);
      }
    }
  }

  return { ok: violations.length === 0, violations, warnings, improvements, measured, baseline };
}

export function diffTightenedBaselineFields(prevBaseline, nextBaseline) {
  const tightened = [];
  if (!isPlainObject(prevBaseline) || !isPlainObject(nextBaseline)) return tightened;
  for (const key of ["defaultMaxFileLines", "maxProseCommentLines"]) {
    if (isFiniteNumber(prevBaseline[key]) && isFiniteNumber(nextBaseline[key]) && nextBaseline[key] < prevBaseline[key]) {
      tightened.push(`${key}: ${prevBaseline[key]} -> ${nextBaseline[key]}`);
    }
  }
  for (const section of ["swallowedErrors", "watchedFileLines", "r6ClassBans"]) {
    const prevMap = prevBaseline[section];
    const nextMap = nextBaseline[section];
    if (!isPlainObject(prevMap) || !isPlainObject(nextMap)) continue;
    for (const [key, prevVal] of Object.entries(prevMap).sort(([a], [b]) => a.localeCompare(b))) {
      if (isFiniteNumber(prevVal) && isFiniteNumber(nextMap[key]) && nextMap[key] < prevVal) {
        tightened.push(`${section}["${key}"]: ${prevVal} -> ${nextMap[key]}`);
      }
    }
  }
  const prevAllow = isPlainObject(prevBaseline.fileLineAllowlist) ? prevBaseline.fileLineAllowlist : {};
  const nextAllow = isPlainObject(nextBaseline.fileLineAllowlist) ? nextBaseline.fileLineAllowlist : {};
  for (const [rel, prevVal] of Object.entries(prevAllow).sort(([a], [b]) => a.localeCompare(b))) {
    if (!isFiniteNumber(prevVal)) continue;
    if (!Object.hasOwn(nextAllow, rel)) {
      tightened.push(`fileLineAllowlist["${rel}"]: ${prevVal} -> removed`);
    } else if (isFiniteNumber(nextAllow[rel]) && nextAllow[rel] < prevVal) {
      tightened.push(`fileLineAllowlist["${rel}"]: ${prevVal} -> ${nextAllow[rel]}`);
    }
  }
  return tightened;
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

  const curProse = measured.proseCommentLines;
  const oldProse = prev?.maxProseCommentLines;
  if (typeof oldProse === "number" && curProse > oldProse) {
    increases.push(`maxProseCommentLines: ${oldProse} -> ${curProse}`);
  }
  const nextMaxProse =
    typeof oldProse === "number" && !allowIncrease ? Math.min(oldProse, curProse) : curProse;

  if (measured.invalidSwallowExemptions.length > 0 || measured.suppressionViolations.length > 0) {
    return {
      ok: false,
      increases: [
        ...measured.invalidSwallowExemptions.map((s) => `swallowExemption: ${s}`),
        ...measured.suppressionViolations.map((s) => `suppressionGuard: ${s}`),
      ],
      nextBaseline: null,
      measured,
    };
  }

  if (increases.length > 0 && !allowIncrease) {
    return { ok: false, increases, nextBaseline: null, measured };
  }

  const nextBaseline = {
    schemaVersion: 3,
    defaultMaxFileLines: maxFileLines,
    maxProseCommentLines: nextMaxProse,
    swallowedErrors: nextSwallowed,
    watchedFileLines: nextWatched,
    fileLineAllowlist: nextAllow,
    r6ClassBans: nextR6,
  };
  return {
    ok: true,
    increases,
    tightened: diffTightenedBaselineFields(prev, nextBaseline),
    nextBaseline,
    measured,
  };
}

function parseRatchetCliArgs(argv, env = process.env) {
  let doUpdate = false;
  let doTighten = false;
  let allowIncrease = false;
  let asJson = false;
  let explicitBase = false;
  let baseRef = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--update") {
      doUpdate = true;
    } else if (arg === "--tighten") {
      doTighten = true;
    } else if (arg === "--allow-increase") {
      allowIncrease = true;
    } else if (arg === "--json") {
      asJson = true;
    } else if (arg === "--base") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing git ref argument for --base");
      }
      explicitBase = true;
      baseRef = normalizeBaseRef(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--base=")) {
      explicitBase = true;
      baseRef = normalizeBaseRef(arg.slice("--base=".length));
    }
  }

  if (doTighten && allowIncrease) {
    throw new Error("Cannot combine --tighten with --allow-increase");
  }

  if (!explicitBase) {
    baseRef = normalizeBaseRef(env?.WXTZ_DIFF_BASE);
  }

  const allowBaselineIncreaseReason =
    typeof env?.WXTZ_ALLOW_BASELINE_INCREASE_REASON === "string"
      ? env.WXTZ_ALLOW_BASELINE_INCREASE_REASON.trim()
      : "";

  return { doUpdate, doTighten, allowIncrease, asJson, baseRef, allowBaselineIncreaseReason };
}

function main() {
  let cli;
  try {
    cli = parseRatchetCliArgs(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`Invalid ratchet CLI arguments: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const { doUpdate, doTighten, allowIncrease, asJson, baseRef, allowBaselineIncreaseReason } = cli;

  if (doTighten) {
    if (!fs.existsSync(BASELINE_PATH)) {
      console.error(`Missing ratchet baseline file for --tighten: ${path.relative(ROOT, BASELINE_PATH)}`);
      process.exit(1);
    }
    const res = buildUpdatedBaseline({ allowIncrease: false });
    if (!res.ok) {
      console.error("Refusing to tighten ratchet baseline (increase or guard violation detected):");
      for (const item of res.increases) console.error(`  - ${item}`);
      process.exit(1);
    }
    if (res.tightened.length === 0) {
      if (asJson) {
        console.log(JSON.stringify({ tightened: false, tightenedFields: [], baseline: res.nextBaseline }, null, 2));
      } else {
        console.log("Ratchet baseline already tight (no fields lowered).");
      }
      return;
    }
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(res.nextBaseline, null, 2)}\n`, "utf8");
    if (asJson) {
      console.log(JSON.stringify({ tightened: true, tightenedFields: res.tightened, baseline: res.nextBaseline }, null, 2));
    } else {
      console.log(`Tightened ${path.relative(ROOT, BASELINE_PATH)}:`);
      for (const item of res.tightened) console.log(`  - ${item}`);
    }
    return;
  }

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

  const res = checkRatchet({
    baseRef,
    allowBaselineIncreaseReason,
  });
  for (const w of res.warnings) {
    console.warn(w);
  }
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok: res.ok,
          violations: res.violations,
          warnings: res.warnings,
          improvements: res.improvements,
          measured: {
            swallowedErrors: res.measured.swallowedErrors,
            watchedFileLines: res.measured.watchedFileLines,
            oversizedNonWatchedFiles: res.measured.oversizedNonWatchedFiles,
            r6ClassBans: res.measured.r6ClassBans,
            proseCommentLines: res.measured.proseCommentLines,
            suppressionViolations: res.measured.suppressionViolations,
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

function resolveEntryPath(filePath) {
  const resolved = path.resolve(filePath);
  return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
}

const isEntrypoint =
  Boolean(process.argv[1]) && resolveEntryPath(process.argv[1]) === resolveEntryPath(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main();
}
