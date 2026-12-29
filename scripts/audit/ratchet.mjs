#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractBalancedAligned,
  lexJsTs,
  lineNumberAtOffset,
  parseJsTsAst,
  splitTopLevelCommasAligned,
  unwrapAstExpr,
  walkAst,
} from "./js-lexer.mjs";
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

const NOOP_HANDLER_NAME_RE = /^(?:noop|ignore\w*|swallow\w*|silence\w*|eat\w*|drop\w*|discard\w*|empty\w*)$/i;
const TRIVIAL_IDENT_NAMES = new Set(["undefined", "NaN", "Infinity"]);
const WRAPPER_GLOBAL_NAMES = new Set(["Number", "String", "Boolean", "BigInt", "Object", "Array", "Symbol"]);
const BUILTIN_NAMESPACE_NAMES = new Set(["Math", "JSON", "Array", "Object"]);
const PARTIAL_IF_ERR_RE = /error|err\b|fault|abort|cancel|stale|unloaded|seq/i;

function unwrapExpr(node) {
  let cur = unwrapAstExpr(node).node;
  while (cur?.type === "ChainExpression") cur = unwrapAstExpr(cur.expression).node;
  return cur;
}

function getIdentName(node) {
  const cur = unwrapExpr(node);
  return cur?.type === "Identifier" ? cur.name : null;
}

function isTrivialLiteralAst(node, trivialVars = null, depth = 0) {
  if (!node || depth > 16) return false;
  const cur = unwrapExpr(node);
  if (!cur) return false;
  switch (cur.type) {
    case "Literal":
      return true;
    case "Identifier":
      return TRIVIAL_IDENT_NAMES.has(cur.name) || Boolean(trivialVars?.has(cur.name));
    case "TemplateLiteral":
      return (cur.expressions ?? []).every((e) => isTrivialLiteralAst(e, trivialVars, depth + 1));
    case "ArrayExpression":
      return (cur.elements ?? []).every((el) => !el || (el.type !== "SpreadElement" && isTrivialLiteralAst(el, trivialVars, depth + 1)));
    case "ObjectExpression":
      return (cur.properties ?? []).every((prop) =>
        prop?.type === "Property" && !prop.computed && isTrivialLiteralAst(prop.value, trivialVars, depth + 1),
      );
    case "SequenceExpression":
      return (cur.expressions ?? []).every((e) => isTrivialLiteralAst(e, trivialVars, depth + 1));
    case "ConditionalExpression":
      return (
        isTrivialLiteralAst(cur.test, trivialVars, depth + 1) &&
        isTrivialLiteralAst(cur.consequent, trivialVars, depth + 1) &&
        isTrivialLiteralAst(cur.alternate, trivialVars, depth + 1)
      );
    case "BinaryExpression":
    case "LogicalExpression":
      return (
        isTrivialLiteralAst(cur.left, trivialVars, depth + 1) &&
        isTrivialLiteralAst(cur.right, trivialVars, depth + 1)
      );
    case "UnaryExpression":
      return (
        (cur.operator === "!" || cur.operator === "~" || cur.operator === "+" || cur.operator === "-" || cur.operator === "typeof" || cur.operator === "void") &&
        isTrivialLiteralAst(cur.argument, trivialVars, depth + 1)
      );
    case "CallExpression": {
      const callee = unwrapExpr(cur.callee);
      const args = cur.arguments ?? [];
      if (args.some((a) => a?.type === "SpreadElement")) return false;
      const argsTrivial = args.every((a) => isTrivialLiteralAst(a, trivialVars, depth + 1));
      if (!argsTrivial) return false;
      if (callee?.type === "Identifier" && WRAPPER_GLOBAL_NAMES.has(callee.name)) return true;
      if (callee?.type === "MemberExpression" && !callee.computed && callee.object?.type === "Identifier" && callee.property?.type === "Identifier") {
        if (callee.object.name === "Promise" && callee.property.name === "resolve") return true;
        if (BUILTIN_NAMESPACE_NAMES.has(callee.object.name)) return true;
      }
      return false;
    }
    default:
      return false;
  }
}

function isFalseOrNullishLiteralAst(node) {
  const cur = unwrapExpr(node);
  if (!cur) return false;
  if (cur.type === "Literal") {
    return cur.value === false || cur.value === 0 || cur.value === null || cur.value === "" || Number.isNaN(cur.value);
  }
  if (cur.type === "Identifier") return cur.name === "undefined" || cur.name === "NaN";
  if (cur.type === "TemplateLiteral") return (cur.expressions ?? []).length === 0 && (cur.quasis?.[0]?.value?.cooked ?? "") === "";
  if (cur.type === "UnaryExpression" && cur.operator === "!") {
    const inner = unwrapExpr(cur.argument);
    return inner?.type === "Literal" && (inner.value === true || inner.value === 1);
  }
  return false;
}

function astMentionsIdent(node, targetName) {
  if (!node || !targetName) return false;
  let found = false;
  walkAst(node, (n, parent) => {
    if (found) return false;
    if (n.type === "Identifier" && n.name === targetName) {
      if (parent?.type === "MemberExpression" && !parent.computed && parent.property === n) return;
      if (parent?.type === "Property" && !parent.computed && !parent.shorthand && parent.key === n) return;
      found = true;
      return false;
    }
  });
  return found;
}

function unwrapStatements(stmtOrBlock) {
  if (!stmtOrBlock) return [];
  if (stmtOrBlock.type === "BlockStatement") return stmtOrBlock.body ?? [];
  return [stmtOrBlock];
}

function isConsequentOnlyThrowOrSilentAst(node, catchParamName, rawSrc) {
  const stmts = unwrapStatements(node);
  if (stmts.length === 0) return true;
  return stmts.every((s) => s.type === "ThrowStatement" || isSilentStmtListAst([s], catchParamName, rawSrc) !== null);
}

function isSingleBranchIfSilentAst(ifNode, catchParamName, rawSrc) {
  if (!ifNode || ifNode.type !== "IfStatement" || ifNode.alternate) return false;
  if (!isConsequentOnlyThrowOrSilentAst(ifNode.consequent, catchParamName, rawSrc)) return false;
  if (isFalseOrNullishLiteralAst(ifNode.test)) return true;
  if (!catchParamName) return true;
  if (astMentionsIdent(ifNode.test, catchParamName)) return false;
  if (!rawSrc) return false;
  const condText = rawSrc.slice(ifNode.test.start, ifNode.test.end);
  return !PARTIAL_IF_ERR_RE.test(condText);
}

function isSilentStmtListAst(stmts, catchParamName = null, rawSrc = "") {
  const meaningful = (stmts ?? []).filter((s) => s && s.type !== "EmptyStatement");
  if (meaningful.length === 0) return "empty_catch";

  const trivialVars = new Set();
  let lastKind = null;
  for (const s of meaningful) {
    if (s.type === "ContinueStatement" || s.type === "BreakStatement") {
      lastKind = "silent_jump";
      continue;
    }
    if (s.type === "ExpressionStatement") {
      const expr = unwrapExpr(s.expression);
      if (expr?.type === "UnaryExpression" && expr.operator === "void" && (expr.argument?.type === "Identifier" || (expr.argument?.type === "Literal" && expr.argument.value === 0))) {
        lastKind = "silent_void";
        continue;
      }
      if (expr && (isTrivialLiteralAst(expr, trivialVars) || expr.type === "Identifier")) {
        lastKind = "silent_noop_expr";
        continue;
      }
      if (expr?.type === "AssignmentExpression" && expr.operator === "=" && isTrivialLiteralAst(expr.right, trivialVars)) {
        const left = unwrapExpr(expr.left);
        if (left?.type === "Identifier" || left?.type === "MemberExpression") {
          lastKind = "silent_assign_literal";
          continue;
        }
      }
      return null;
    }
    if (s.type === "VariableDeclaration" && (s.declarations ?? []).length > 0) {
      let ok = true;
      for (const d of s.declarations) {
        if (d.id?.type !== "Identifier") { ok = false; break; }
        if (!d.init) { trivialVars.add(d.id.name); continue; }
        const init = unwrapExpr(d.init);
        if (isTrivialLiteralAst(init, trivialVars)) {
          trivialVars.add(d.id.name);
          continue;
        }
        if (init?.type === "Identifier") {
          if (trivialVars.has(init.name)) trivialVars.add(d.id.name);
          continue;
        }
        ok = false;
        break;
      }
      if (ok) { lastKind = "silent_void"; continue; }
      return null;
    }
    if (s.type === "IfStatement" && isSingleBranchIfSilentAst(s, catchParamName, rawSrc)) {
      lastKind = "silent_partial_if";
      continue;
    }
    if (s.type === "ReturnStatement") {
      if (!s.argument) { lastKind = "silent_return_void"; continue; }
      const arg = unwrapExpr(s.argument);
      if (isTrivialLiteralAst(arg, trivialVars) || arg?.type === "Identifier") {
        lastKind = "silent_return_literal";
        continue;
      }
      return null;
    }
    return null;
  }
  return lastKind;
}

function collectLocalDefs(program) {
  const fnDefs = new Map();
  const promiseMethodVars = new Map();
  const stringTypeAliases = new Map();
  const addDef = (map, name, node) => {
    if (!map.has(name)) map.set(name, node);
  };
  walkAst(program, (node) => {
    if (node.type === "FunctionDeclaration" && node.id?.type === "Identifier") {
      addDef(fnDefs, node.id.name, node);
    } else if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init) {
      addDef(fnDefs, node.id.name, node.init);
      const init = unwrapExpr(node.init);
      if (init?.type === "Literal" && (init.value === "catch" || init.value === "then")) {
        addDef(promiseMethodVars, node.id.name, init.value);
      } else if (init?.type === "TemplateLiteral" && (init.expressions ?? []).length === 0) {
        const cooked = init.quasis?.[0]?.value?.cooked;
        if (cooked === "catch" || cooked === "then") addDef(promiseMethodVars, node.id.name, cooked);
      }
    } else if (node.type === "TSTypeAliasDeclaration" && node.id?.type === "Identifier") {
      const ta = node.typeAnnotation;
      if (ta?.type === "TSLiteralType" && ta.literal?.type === "Literal" && (ta.literal.value === "catch" || ta.literal.value === "then")) {
        addDef(stringTypeAliases, node.id.name, ta.literal.value);
      }
    } else if (node.type === "Identifier" && node.typeAnnotation?.typeAnnotation) {
      const ta = node.typeAnnotation.typeAnnotation;
      if (ta?.type === "TSLiteralType" && ta.literal?.type === "Literal" && (ta.literal.value === "catch" || ta.literal.value === "then")) {
        addDef(promiseMethodVars, node.name, ta.literal.value);
      } else if (ta?.type === "TSTypeReference" && ta.typeName?.type === "Identifier") {
        addDef(promiseMethodVars, node.name, { typeRef: ta.typeName.name });
      }
    } else if (node.type === "TSTypeParameter" && node.name?.type === "Identifier" && node.constraint) {
      const c = node.constraint;
      if (c?.type === "TSLiteralType" && c.literal?.type === "Literal" && (c.literal.value === "catch" || c.literal.value === "then")) {
        addDef(stringTypeAliases, node.name.name, c.literal.value);
      }
    }
  });
  return { fnDefs, promiseMethodVars, stringTypeAliases };
}

function resolveMemberPromiseMethod(memberNode, defs) {
  if (!memberNode || memberNode.type !== "MemberExpression") return null;
  if (!memberNode.computed) {
    const name = memberNode.property?.type === "Identifier" ? memberNode.property.name : null;
    return name === "catch" || name === "then" ? name : null;
  }
  const prop = unwrapExpr(memberNode.property);
  if (prop?.type === "Literal" && (prop.value === "catch" || prop.value === "then")) return prop.value;
  if (prop?.type === "TemplateLiteral" && (prop.expressions ?? []).length === 0) {
    const cooked = prop.quasis?.[0]?.value?.cooked;
    return cooked === "catch" || cooked === "then" ? cooked : null;
  }
  if (prop?.type === "Identifier") {
    const mapped = defs.promiseMethodVars.get(prop.name);
    if (mapped === "catch" || mapped === "then") return mapped;
    if (mapped && typeof mapped === "object" && mapped.typeRef) {
      return defs.stringTypeAliases.get(mapped.typeRef) ?? null;
    }
  }
  return null;
}

function isPureDecodeUriFallbackAst(tryBlock, catchBody) {
  const tryStmts = unwrapStatements(tryBlock).filter((s) => s.type !== "EmptyStatement");
  const catchStmts = unwrapStatements(catchBody).filter((s) => s.type !== "EmptyStatement");
  if (tryStmts.length !== 1 || catchStmts.length !== 1) return false;
  if (tryStmts[0].type !== "ReturnStatement" || catchStmts[0].type !== "ReturnStatement") return false;
  const retArg = unwrapExpr(catchStmts[0].argument);
  const tryArg = unwrapExpr(tryStmts[0].argument);
  if (retArg?.type !== "Identifier" || tryArg?.type !== "CallExpression") return false;
  const callee = unwrapExpr(tryArg.callee);
  return (
    callee?.type === "Identifier" &&
    callee.name === "decodeURIComponent" &&
    tryArg.arguments?.length === 1 &&
    getIdentName(tryArg.arguments[0]) === retArg.name
  );
}

function isIdenticalNonTrivialIdentArrowAst(arg0, arg1) {
  const a0 = unwrapExpr(arg0);
  const a1 = unwrapExpr(arg1);
  if (a0?.type !== "ArrowFunctionExpression" || a1?.type !== "ArrowFunctionExpression") return false;
  if ((a0.params ?? []).length !== 0 || (a1.params ?? []).length !== 0) return false;
  if (a0.expression !== true || a1.expression !== true) return false;
  const id0 = getIdentName(a0.body);
  const id1 = getIdentName(a1.body);
  if (!id0 || id0 !== id1) return false;
  return !TRIVIAL_IDENT_NAMES.has(id0) && !["undefined", "null", "true", "false"].includes(id0) && !NOOP_HANDLER_NAME_RE.test(id0);
}

function classifyPromiseRejectionHandlerAst(node, defs, rawSrc, visited = new Set()) {
  const cur = unwrapExpr(node);
  if (!cur) return null;
  if (cur.type === "Identifier") {
    if (NOOP_HANDLER_NAME_RE.test(cur.name)) return "dot_catch_noop";
    if (!visited.has(cur.name) && defs.fnDefs.has(cur.name)) {
      visited.add(cur.name);
      return classifyPromiseRejectionHandlerAst(defs.fnDefs.get(cur.name), defs, rawSrc, visited);
    }
    return null;
  }
  if (cur.type === "ArrowFunctionExpression") {
    if (cur.body?.type === "BlockStatement") return isSilentStmtListAst(cur.body.body, null, rawSrc);
    const expr = unwrapExpr(cur.body);
    return expr && (isTrivialLiteralAst(expr) || expr.type === "Identifier") ? "dot_catch_literal" : null;
  }
  if ((cur.type === "FunctionExpression" || cur.type === "FunctionDeclaration") && cur.body?.type === "BlockStatement") {
    return isSilentStmtListAst(cur.body.body, null, rawSrc);
  }
  return null;
}

function findEnclosingTryBodyLex(codeOnly, catchIdx) {
  let i = catchIdx - 1;
  while (i >= 0 && /\s/.test(codeOnly[i])) i -= 1;
  if (i < 0 || codeOnly[i] !== "}") return { matched: false, prevIsCloseBrace: false, openBraceIdx: -1, tryBody: null };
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
  if (openBraceIdx < 0) return { matched: false, prevIsCloseBrace: true, openBraceIdx: -1, tryBody: null };
  if (!/\btry\s*$/.test(codeOnly.slice(0, openBraceIdx))) {
    return { matched: false, prevIsCloseBrace: false, openBraceIdx, tryBody: null };
  }
  return { matched: true, prevIsCloseBrace: true, openBraceIdx, tryBody: codeOnly.slice(openBraceIdx + 1, i) };
}

function isPureDecodeUriFallbackLex(tryBodyCodeOnly, catchBodyCodeOnly) {
  if (!tryBodyCodeOnly) return false;
  const retM = catchBodyCodeOnly.trim().match(/^return\s+([A-Za-z_$][\w$]*)\s*;?$/);
  const tryM = tryBodyCodeOnly.trim().match(/^return\s+decodeURIComponent\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*;?$/);
  return Boolean(retM && tryM && retM[1] === tryM[1]);
}

function parseWrappedExprAst(rawExpr, relPath) {
  const wrapped = `const __wxtz_h = (${rawExpr});`;
  const parsed = parseJsTsAst(wrapped, relPath, { sourceType: "module" });
  if (parsed.errors.length > 0) return { expr: null, wrapped };
  const decl = parsed.program.body?.[0]?.declarations?.[0];
  return { expr: decl?.init ?? null, wrapped };
}

function scanTemplateQuasiLexFallback(rawSrc, baseLineOffset, validExemptions, hits, relPath) {
  const { codeOnly, codeNoComments } = lexJsTs(rawSrc);
  const emptyDefs = { fnDefs: new Map(), promiseMethodVars: new Map(), stringTypeAliases: new Map() };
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

  const catchRe = /\bcatch\b/g;
  let m;
  while ((m = catchRe.exec(codeOnly)) !== null) {
    if (codeOnly.slice(0, m.index).trimEnd().endsWith(".")) continue;
    const tryInfo = findEnclosingTryBodyLex(codeOnly, m.index);
    if (!tryInfo.matched && !tryInfo.prevIsCloseBrace) continue;
    let braceStart = m.index + m[0].length;
    while (braceStart < codeOnly.length && /\s/.test(codeOnly[braceStart])) braceStart += 1;
    let catchParamName = null;
    if (codeOnly[braceStart] === "(") {
      const pBal = extractBalancedAligned(codeOnly, codeNoComments, braceStart, "(", ")");
      if (!pBal) continue;
      const pm = pBal.bodyCodeOnly.trim().match(/^([A-Za-z_$][\w$]*)/);
      if (pm) catchParamName = pm[1];
      braceStart = pBal.endIdx + 1;
      while (braceStart < codeOnly.length && /\s/.test(codeOnly[braceStart])) braceStart += 1;
    }
    if (codeOnly[braceStart] !== "{") continue;
    const bal = extractBalancedAligned(codeOnly, codeNoComments, braceStart, "{", "}");
    if (!bal) continue;
    if (isPureDecodeUriFallbackLex(tryInfo.tryBody, bal.bodyCodeOnly)) continue;
    const wrapped = `async function __wxtz_c() {${bal.bodyRaw}}`;
    const parsedBody = parseJsTsAst(wrapped, relPath, { sourceType: "module" });
    if (parsedBody.errors.length > 0) continue;
    const bodyStmts = parsedBody.program.body?.[0]?.body?.body;
    const kind = isSilentStmtListAst(bodyStmts, catchParamName, wrapped);
    if (!kind) continue;
    const catchLine = baseLineOffset + lineNumberAtOffset(codeOnly, m.index) - 1;
    const candidateLines = [catchLine, catchLine - 1];
    if (tryInfo.openBraceIdx >= 0) {
      const tryLine = baseLineOffset + lineNumberAtOffset(codeOnly, tryInfo.openBraceIdx) - 1;
      candidateLines.push(tryLine, tryLine - 1);
    }
    if (!consumeExemption(candidateLines)) {
      hits.push({
        line: catchLine,
        kind,
        snippet: codeNoComments.slice(m.index, bal.endIdx + 1).replace(/\s+/g, " ").slice(0, 90),
      });
    }
  }

  const promiseHandlerRe = /\.\s*(catch|then)\s*(?:<[^>()]*>)?\s*\(/g;
  while ((m = promiseHandlerRe.exec(codeOnly)) !== null) {
    const method = m[1];
    const parenIdx = m.index + m[0].length - 1;
    const bal = extractBalancedAligned(codeOnly, codeNoComments, parenIdx, "(", ")");
    if (!bal) continue;
    const args = splitTopLevelCommasAligned(bal.bodyCodeOnly, bal.bodyRaw);
    if (method === "then" && args.length >= 2) {
      const a0 = parseWrappedExprAst(args[0].raw, relPath).expr;
      const a1 = parseWrappedExprAst(args[1].raw, relPath).expr;
      if (a0 && a1 && isIdenticalNonTrivialIdentArrowAst(a0, a1)) continue;
    }
    const handlerArg = method === "catch" ? args[0] : args.length >= 2 ? args[1] : null;
    if (!handlerArg) continue;
    const { expr, wrapped } = parseWrappedExprAst(handlerArg.raw, relPath);
    if (!expr) continue;
    const kind = classifyPromiseRejectionHandlerAst(expr, emptyDefs, wrapped);
    if (!kind) continue;
    const hitLine = baseLineOffset + lineNumberAtOffset(codeOnly, m.index) - 1;
    if (!consumeExemption([hitLine, hitLine - 1])) {
      hits.push({
        line: hitLine,
        kind,
        snippet: codeNoComments.slice(m.index, bal.endIdx + 1).replace(/\s+/g, " ").slice(0, 90),
      });
    }
  }
}

function scanAstSwallowed(rawSrc, baseLineOffset, validExemptions, hits, relPath = "module.ts", isTemplateQuasi = false) {
  const parsed = parseJsTsAst(rawSrc, relPath, { sourceType: "module" });
  if (parsed.errors.length > 0 && isTemplateQuasi) {
    scanTemplateQuasiLexFallback(rawSrc, baseLineOffset, validExemptions, hits, relPath);
    return;
  }
  const hitsBefore = hits.length;
  const defs = collectLocalDefs(parsed.program);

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

  walkAst(parsed.program, (node, parent) => {
    if (node.type === "CatchClause" && parent?.type === "TryStatement") {
      if (isPureDecodeUriFallbackAst(parent.block, node.body)) return;
      const catchParamName = node.param?.type === "Identifier" ? node.param.name : null;
      const kind = isSilentStmtListAst(node.body?.body, catchParamName, rawSrc);
      if (kind) {
        const catchLine = baseLineOffset + lineNumberAtOffset(rawSrc, node.start) - 1;
        const tryLine = baseLineOffset + lineNumberAtOffset(rawSrc, parent.start) - 1;
        if (!consumeExemption([catchLine, catchLine - 1, tryLine, tryLine - 1])) {
          hits.push({
            line: catchLine,
            kind,
            snippet: rawSrc.slice(node.start, node.end).replace(/\s+/g, " ").slice(0, 90),
          });
        }
      }
      return;
    }

    if (node.type === "CallExpression") {
      const callee = unwrapExpr(node.callee);
      let method = null;
      let callArgs = node.arguments ?? [];

      if (callee?.type === "MemberExpression") {
        method = resolveMemberPromiseMethod(callee, defs);
        if (
          !method &&
          !callee.computed &&
          callee.object?.type === "Identifier" &&
          callee.object.name === "Reflect" &&
          callee.property?.type === "Identifier" &&
          callee.property.name === "apply" &&
          callArgs.length >= 3
        ) {
          const target = unwrapExpr(callArgs[0]);
          const third = unwrapExpr(callArgs[2]);
          if (target?.type === "MemberExpression" && third?.type === "ArrayExpression") {
            method = resolveMemberPromiseMethod(target, defs);
            callArgs = third.elements ?? [];
          }
        }
      }

      if (!method) return;
      if (method === "then" && callArgs.length >= 2 && isIdenticalNonTrivialIdentArrowAst(callArgs[0], callArgs[1])) {
        return;
      }
      const handlerArg = method === "catch" ? callArgs[0] : callArgs.length >= 2 ? callArgs[1] : null;
      if (!handlerArg) return;
      const kind = classifyPromiseRejectionHandlerAst(handlerArg, defs, rawSrc);
      if (kind) {
        const hitLine = baseLineOffset + lineNumberAtOffset(rawSrc, callee?.property?.start ?? node.start) - 1;
        if (!consumeExemption([hitLine, hitLine - 1])) {
          hits.push({
            line: hitLine,
            kind,
            snippet: rawSrc.slice(node.start, node.end).replace(/\s+/g, " ").slice(0, 90),
          });
        }
      }
      return;
    }

    if (node.type === "TemplateLiteral") {
      for (const q of node.quasis ?? []) {
        const innerStart = rawSrc[q.start] === "`" || rawSrc[q.start] === "}" ? q.start + 1 : q.start;
        const innerEnd =
          rawSrc[q.end - 1] === "`" ? q.end - 1 : rawSrc.slice(q.end - 2, q.end) === "${" ? q.end - 2 : q.end;
        if (innerEnd <= innerStart) continue;
        const raw = rawSrc.slice(innerStart, innerEnd);
        if (!/\bcatch\b|\.\s*then\b/.test(raw)) continue;
        scanAstSwallowed(raw, baseLineOffset + lineNumberAtOffset(rawSrc, innerStart) - 1, validExemptions, hits, relPath, true);
      }
    }
  });

  if (parsed.errors.length > 0 && !isTemplateQuasi && hits.length === hitsBefore) {
    const structuralErrors = parsed.errors.filter(
      (e) => !/'return' statement can only be used within a function body|outside.*function|await.*async/i.test(String(e?.message ?? "")),
    );
    if (structuralErrors.length > 0) {
      const firstErr = structuralErrors[0];
      const errStart = firstErr?.labels?.[0]?.start ?? 0;
      hits.push({
        line: lineNumberAtOffset(rawSrc, errStart),
        kind: "parse_error",
        snippet: `AST parse error (fail-closed): ${firstErr?.message ?? "unknown syntax error"}`.slice(0, 90),
      });
    }
  }
}

export function scanSwallowedErrors(rawSrc, opts = {}) {
  const todayIso = opts.todayIso ?? new Date().toISOString().slice(0, 10);
  const maxIso = addDaysIso(todayIso, MAX_SWALLOW_EXEMPTION_DAYS);
  const parsed = parseJsTsAst(rawSrc, "module.ts", { sourceType: "module" });
  const comments = parsed.errors.length === 0
    ? parsed.comments.map((c) => ({ line: lineNumberAtOffset(rawSrc, c.start), text: rawSrc.slice(c.start, c.end) }))
    : lexJsTs(rawSrc).comments;
  const hits = [];
  const invalidExemptions = [];
  const validExemptions = [];

  for (const c of comments) {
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

  scanAstSwallowed(rawSrc, 1, validExemptions, hits);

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

  const suppressionReport = checkSuppressionGuard({ rootDir, todayIso: opts.todayIso, packages: opts.packages });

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

  const measured = measureRatchetMetrics(rootDir, maxFileLines, { todayIso: opts.todayIso, packages: opts.packages });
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
