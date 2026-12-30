import { parseSync } from "oxc-parser";

function isLineTerminator(ch) {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

function blankPreservingNewlines(text) {
  return text.replace(/[^\n\r\u2028\u2029]/g, " ");
}

function makeLineCursor(src) {
  let pos = 0;
  let line = 1;
  return (offset) => {
    const limit = Math.min(offset, src.length);
    if (limit < pos) { pos = 0; line = 1; }
    while (pos < limit) {
      const ch = src[pos];
      if (ch === "\n" || ch === "\u2028" || ch === "\u2029") line += 1;
      else if (ch === "\r" && src[pos + 1] !== "\n") line += 1;
      pos += 1;
    }
    return line;
  };
}

function applyBlankSpans(src, spans) {
  if (spans.length === 0) return src;
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor || span.end <= span.start) continue;
    if (span.start > cursor) out += src.slice(cursor, span.start);
    const body = src.slice(span.start, span.end);
    out += span.isRegex
      ? `/${blankPreservingNewlines(body.slice(1, -1))}/`
      : blankPreservingNewlines(body);
    cursor = span.end;
  }
  if (cursor < src.length) out += src.slice(cursor);
  return out;
}

function hasAstNode(root, predicate) {
  let found = false;
  walkAst(root, (node) => {
    if (found) return false;
    if (predicate(node)) { found = true; return false; }
  });
  return found;
}

function hasSuspiciousYieldDiv(program) {
  return hasAstNode(
    program,
    (n) => n.type === "BinaryExpression" && n.operator === "/" && n.left?.type === "Identifier" && n.left.name === "yield",
  );
}

function pickTsOrTsxParse(src, offset, maxEnd, source) {
  const parsed = parseSync("module.ts", source, { sourceType: "module" });
  const mayBeTsx = src.includes("</") && (
    parsed.errors.length > 0 ||
    hasAstNode(parsed.program, (n) => n.type === "TSTypeAssertion")
  );
  if (parsed.errors.length === 0 && !mayBeTsx) {
    return hasSuspiciousYieldDiv(parsed.program) ? null : { parsed, offset, maxEnd };
  }
  const tsx = parseSync("module.tsx", source, { sourceType: "module" });
  if (tsx.errors.length === 0) {
    return hasSuspiciousYieldDiv(tsx.program) ? null : { parsed: tsx, offset, maxEnd };
  }
  if (parsed.errors.length === 0) {
    return hasSuspiciousYieldDiv(parsed.program) ? null : { parsed, offset, maxEnd };
  }
  return null;
}

function parseForLex(src) {
  const direct = pickTsOrTsxParse(src, 0, src.length, src);
  if (direct) return direct;
  if (!src.startsWith("#!")) {
    const prefix = "async function *__wxtz_lex__() {\n";
    const wrapped = `${prefix}${src}\n}`;
    return pickTsOrTsxParse(src, prefix.length, prefix.length + src.length, wrapped);
  }
  return null;
}

const FALLBACK_REGEX_KEYWORDS = new Set([
  "return", "throw", "case", "in", "of", "instanceof", "typeof", "void", "delete", "yield", "await", "new", "else", "do",
]);

function lexJsTsFallback(src) {
  const n = src.length;
  let i = 0;
  let line = 1;
  let regexAllowed = true;
  const noCommentSpans = [];
  const codeOnlySpans = [];
  const comments = [];
  const templateBodies = [];
  const tplDepths = [];
  const countLineBreak = (idx) => {
    const c = src[idx];
    if (c === "\n" || c === "\u2028" || c === "\u2029" || (c === "\r" && src[idx + 1] !== "\n")) line += 1;
  };
  const scanTemplateRest = () => {
    const tplStart = i;
    const tplStartLine = line;
    while (i < n) {
      const c = src[i];
      if (c === "\\" && i + 1 < n) {
        if (src[i + 1] === "\r" && src[i + 2] === "\n") { line += 1; i += 3; continue; }
        countLineBreak(i + 1);
        i += 2;
        continue;
      }
      if (c === "$" && src[i + 1] === "{") {
        if (i > tplStart) codeOnlySpans.push({ start: tplStart, end: i });
        templateBodies.push({ startLine: tplStartLine, raw: src.slice(tplStart, i) });
        tplDepths.push(0);
        regexAllowed = true;
        i += 2;
        return;
      }
      if (c === "`") {
        if (i > tplStart) codeOnlySpans.push({ start: tplStart, end: i });
        templateBodies.push({ startLine: tplStartLine, raw: src.slice(tplStart, i) });
        regexAllowed = false;
        i += 1;
        return;
      }
      countLineBreak(i);
      i += 1;
    }
    if (n > tplStart) codeOnlySpans.push({ start: tplStart, end: n });
  };

  if (src.startsWith("#!")) {
    let end = 2;
    while (end < n && !isLineTerminator(src[end])) end += 1;
    noCommentSpans.push({ start: 0, end });
    codeOnlySpans.push({ start: 0, end });
    i = end;
  }
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < n && !isLineTerminator(src[i])) i += 1;
      comments.push({ line: startLine, text: src.slice(start, i), kind: "line" });
      noCommentSpans.push({ start, end: i });
      codeOnlySpans.push({ start, end: i });
      continue;
    }
    if (ch === "/" && next === "*") {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < n) {
        if (src[i] === "*" && src[i + 1] === "/") { i += 2; break; }
        countLineBreak(i);
        i += 1;
      }
      comments.push({ line: startLine, text: src.slice(start, i), kind: "block" });
      noCommentSpans.push({ start, end: i });
      codeOnlySpans.push({ start, end: i });
      continue;
    }
    if (ch === "/" && regexAllowed) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n && !isLineTerminator(src[j])) {
        const c = src[j];
        if (c === "\\") {
          if (j + 1 >= n || isLineTerminator(src[j + 1])) break;
          j += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          j += 1;
          while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        codeOnlySpans.push({ start: i, end: j, isRegex: true });
        regexAllowed = false;
        i = j;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      const start = i + 1;
      i += 1;
      while (i < n) {
        const c = src[i];
        if (c === "\\" && i + 1 < n) {
          if (src[i + 1] === "\r" && src[i + 2] === "\n") { line += 1; i += 3; continue; }
          countLineBreak(i + 1);
          i += 2;
          continue;
        }
        if (c === "\n" || c === "\r") {
          if (i > start) codeOnlySpans.push({ start, end: i });
          break;
        }
        if (c === ch) {
          if (i > start) codeOnlySpans.push({ start, end: i });
          i += 1;
          break;
        }
        countLineBreak(i);
        i += 1;
      }
      if (i >= n && n > start) codeOnlySpans.push({ start, end: n });
      regexAllowed = false;
      continue;
    }
    if (ch === "`") { i += 1; scanTemplateRest(); continue; }
    if (tplDepths.length > 0) {
      if (ch === "{") { tplDepths[tplDepths.length - 1] += 1; regexAllowed = true; i += 1; continue; }
      if (ch === "}") {
        if (tplDepths[tplDepths.length - 1] === 0) { tplDepths.pop(); i += 1; scanTemplateRest(); continue; }
        tplDepths[tplDepths.length - 1] -= 1;
        regexAllowed = true;
        i += 1;
        continue;
      }
    }
    if (ch === " " || ch === "\t" || ch === "\v" || ch === "\f" || isLineTerminator(ch)) {
      countLineBreak(i);
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      regexAllowed = FALLBACK_REGEX_KEYWORDS.has(src.slice(start, i));
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < n && /[0-9a-zA-Z_.]/.test(src[i])) i += 1;
      regexAllowed = false;
      continue;
    }
    regexAllowed = "([{,;=:?!&|^~+-*%<>".includes(ch);
    i += 1;
  }
  return {
    codeNoComments: applyBlankSpans(src, noCommentSpans),
    codeOnly: applyBlankSpans(src, codeOnlySpans),
    comments,
    templateBodies,
  };
}

export function lexJsTs(src) {
  const result = parseForLex(src);
  if (!result) return lexJsTsFallback(src);
  const { parsed, offset, maxEnd } = result;
  const noCommentSpans = [];
  const codeOnlySpans = [];
  const comments = [];
  const rawTemplates = [];

  if (offset === 0 && parsed.program.hashbang) {
    const hb = parsed.program.hashbang;
    noCommentSpans.push({ start: hb.start, end: hb.end });
    codeOnlySpans.push({ start: hb.start, end: hb.end });
  }
  const commentLine = makeLineCursor(src);
  for (const c of parsed.comments) {
    if (c.start < offset || c.end > maxEnd) continue;
    const start = c.start - offset;
    const end = c.end - offset;
    noCommentSpans.push({ start, end });
    codeOnlySpans.push({ start, end });
    comments.push({
      line: commentLine(start),
      text: src.slice(start, end),
      kind: c.type === "Line" ? "line" : "block",
    });
  }
  walkAst(parsed.program, (node) => {
    if (node.start < offset || node.end > maxEnd) return;
    const start = node.start - offset;
    const end = node.end - offset;
    if (node.type === "Literal") {
      if (node.regex) {
        if (end - start >= 2) codeOnlySpans.push({ start, end, isRegex: true });
        return;
      }
      if (typeof node.value === "string" && end - start > 2) {
        codeOnlySpans.push({ start: start + 1, end: end - 1 });
      }
      return;
    }
    if (node.type === "TemplateElement") {
      const qStart = start + 1;
      const qEnd = end - (node.tail ? 1 : 2);
      if (qEnd >= qStart) {
        if (qEnd > qStart) codeOnlySpans.push({ start: qStart, end: qEnd });
        rawTemplates.push({ start: qStart, raw: src.slice(qStart, qEnd) });
      }
    }
  });
  rawTemplates.sort((a, b) => a.start - b.start);
  const tplLine = makeLineCursor(src);
  const templateBodies = rawTemplates.map(({ start, raw }) => ({ startLine: tplLine(start), raw }));
  return {
    codeNoComments: applyBlankSpans(src, noCommentSpans),
    codeOnly: applyBlankSpans(src, codeOnlySpans),
    comments,
    templateBodies,
  };
}

/**
 * Extracts balanced delimiter contents from lexed `codeOnly` (or `codeNoComments` aligned 1:1 with `codeOnly`).
 * Because `codeOnly` has all comments, string bodies, template bodies, and regex bodies blanked out at identical
 * character offsets, delimiter matching on `codeOnly` can NEVER be fooled by `")"` or `"}"` inside strings or regexes.
 */
export function extractBalancedAligned(codeOnly, rawAligned, openIdx, openCh, closeCh) {
  if (codeOnly[openIdx] !== openCh) return null;
  let depth = 0;
  for (let i = openIdx; i < codeOnly.length; i += 1) {
    const ch = codeOnly[i];
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return { bodyCodeOnly: codeOnly.slice(openIdx + 1, i), bodyRaw: rawAligned.slice(openIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

/**
 * Splits a comma-separated expression list at depth 0 using aligned `codeOnly` and `rawAligned`.
 */
export function splitTopLevelCommasAligned(codeOnly, rawAligned) {
  const parts = [];
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let start = 0;
  for (let i = 0; i < codeOnly.length; i += 1) {
    const ch = codeOnly[i];
    if (ch === "(") depthParen += 1;
    else if (ch === ")") depthParen -= 1;
    else if (ch === "{") depthBrace += 1;
    else if (ch === "}") depthBrace -= 1;
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") depthBracket -= 1;
    else if (ch === "," && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      parts.push({ codeOnly: codeOnly.slice(start, i), raw: rawAligned.slice(start, i) });
      start = i + 1;
    }
  }
  parts.push({ codeOnly: codeOnly.slice(start), raw: rawAligned.slice(start) });
  return parts;
}

export function parseJsTsAst(src, filename = "module.ts", { sourceType = "module" } = {}) {
  return parseSync(filename, src, { sourceType });
}

export function lineNumberAtOffset(src, offset) {
  let line = 1;
  const limit = Math.min(offset, src.length);
  for (let i = 0; i < limit; i += 1) {
    const ch = src[i];
    if (ch === "\n" || ch === "\u2028" || ch === "\u2029") line += 1;
    else if (ch === "\r" && src[i + 1] !== "\n") line += 1;
  }
  return line;
}

export function unwrapAstExpr(node) {
  let cur = node;
  let unwrappedParens = false;
  while (cur && typeof cur === "object") {
    if (cur.type === "ParenthesizedExpression") {
      unwrappedParens = true;
      cur = cur.expression;
      continue;
    }
    if (
      cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "TSTypeAssertion" ||
      cur.type === "TSInstantiationExpression"
    ) {
      cur = cur.expression;
      continue;
    }
    break;
  }
  return { node: cur, unwrappedParens };
}

export function walkAst(node, visitor, parent = null) {
  if (!node || typeof node !== "object") return;
  if (typeof node.type === "string") {
    if (visitor(node, parent) === false) return;
  }
  for (const key of Object.keys(node)) {
    if (key === "start" || key === "end" || key === "loc" || key === "parent") continue;
    const val = node[key];
    if (!val || typeof val !== "object") continue;
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === "object" && typeof item.type === "string") {
          walkAst(item, visitor, node);
        }
      }
    } else if (typeof val.type === "string") {
      walkAst(val, visitor, node);
    }
  }
}

function isStaticStringAstNode(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") {
    return { cookedSpec: node.value, isTemplate: false, start: node.start, end: node.end };
  }
  if (
    node.type === "TemplateLiteral" &&
    Array.isArray(node.expressions) &&
    node.expressions.length === 0 &&
    Array.isArray(node.quasis) &&
    node.quasis.length === 1
  ) {
    const cooked = node.quasis[0]?.value?.cooked;
    if (typeof cooked === "string") {
      return { cookedSpec: cooked, isTemplate: true, start: node.start, end: node.end };
    }
  }
  return null;
}

function headerEndsWithFrom(src, start, end, comments) {
  const ranges = comments.filter((c) => c.end > start && c.start < end);
  let out = "";
  let pos = start;
  for (const c of ranges) {
    if (c.start > pos) out += src.slice(pos, c.start);
    pos = Math.max(pos, c.end);
  }
  if (pos < end) out += src.slice(pos, end);
  return /\bfrom\s*$/.test(out);
}

export function scanJsTsModuleSpecifiers(src, { includeRequire = false, includeTypeOnly = false } = {}) {
  const parsed = parseJsTsAst(src, "module.ts", { sourceType: "module" });
  const specifiers = [];
  let unresolvableDynamicCount = 0;

  const pushSpec = (kind, lit, { hasOptionsArg = false, unwrappedParens = false, isTypeOnly = false } = {}) => {
    if (!lit) return false;
    const rawLiteral = src.slice(lit.start, lit.end);
    const cookedSpec = lit.cookedSpec;
    const cleanSpec = cookedSpec.replace(/[?#][\s\S]*$/, "");
    specifiers.push({
      kind,
      cookedSpec,
      cleanSpec,
      rawLiteral,
      tokenStart: lit.start,
      tokenEnd: lit.end,
      hasEscape: rawLiteral.slice(1, -1).includes("\\"),
      hasQueryOrHash: cleanSpec !== cookedSpec,
      isTemplate: lit.isTemplate,
      hasOptionsArg,
      unwrappedParens,
      isTypeOnly,
    });
    return true;
  };

  walkAst(parsed.program, (node) => {
    if (node.type === "ImportDeclaration" && node.source) {
      const specs = Array.isArray(node.specifiers) ? node.specifiers : [];
      const isTypeOnly =
        node.importKind === "type" ||
        (specs.length > 0 && specs.every((s) => s.type === "ImportSpecifier" && s.importKind === "type"));
      if (!isTypeOnly || includeTypeOnly) {
        const isSideEffect =
          specs.length === 0 && !headerEndsWithFrom(src, node.start, node.source.start, parsed.comments);
        pushSpec(
          isSideEffect ? "side_effect" : "import_from",
          isStaticStringAstNode(node.source),
          { isTypeOnly },
        );
      }
      return;
    }

    if (node.type === "ExportAllDeclaration" && node.source) {
      const isTypeOnly = node.exportKind === "type";
      if (!isTypeOnly || includeTypeOnly) {
        pushSpec(node.exported ? "export_ns" : "export_star", isStaticStringAstNode(node.source), { isTypeOnly });
      }
      return;
    }

    if (node.type === "ExportNamedDeclaration" && node.source) {
      const specs = Array.isArray(node.specifiers) ? node.specifiers : [];
      const isTypeOnly =
        node.exportKind === "type" ||
        (specs.length > 0 && specs.every((s) => s.exportKind === "type"));
      if (!isTypeOnly || includeTypeOnly) {
        pushSpec("export_named_from", isStaticStringAstNode(node.source), { isTypeOnly });
      }
      return;
    }

    if (node.type === "ImportExpression") {
      const { node: inner, unwrappedParens } = unwrapAstExpr(node.source);
      const lit = isStaticStringAstNode(inner);
      if (!lit || !pushSpec("dynamic", lit, { hasOptionsArg: node.options !== null && node.options !== undefined, unwrappedParens })) {
        unresolvableDynamicCount += 1;
      }
      return;
    }

    if (includeTypeOnly && node.type === "TSImportType") {
      const arg = node.argument ?? node.source;
      const lit =
        arg?.type === "TSLiteralType"
          ? isStaticStringAstNode(arg.literal)
          : isStaticStringAstNode(unwrapAstExpr(arg).node);
      if (lit) pushSpec("dynamic", lit, { isTypeOnly: true });
      return;
    }

    if (includeRequire && node.type === "TSImportEqualsDeclaration" && node.moduleReference?.type === "TSExternalModuleReference") {
      const lit = isStaticStringAstNode(node.moduleReference.expression);
      if (lit) pushSpec("require", lit);
      return;
    }

    if (includeRequire && node.type === "CallExpression") {
      const { node: callee } = unwrapAstExpr(node.callee);
      if (callee?.type === "Identifier" && callee.name === "require" && Array.isArray(node.arguments) && node.arguments.length > 0) {
        const { node: argInner, unwrappedParens } = unwrapAstExpr(node.arguments[0]);
        const lit = isStaticStringAstNode(argInner);
        if (lit) {
          pushSpec("require", lit, { hasOptionsArg: node.arguments.length > 1, unwrappedParens });
        }
      }
    }
  });

  specifiers.sort((a, b) => a.tokenStart - b.tokenStart);
  return { specifiers, unresolvableDynamicCount, hasLexAnomaly: parsed.errors.length > 0 };
}
