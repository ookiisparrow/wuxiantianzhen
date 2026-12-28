import { parseSync } from "oxc-parser";

const EXPR_PREV_KEYWORDS = new Set([
  "return", "throw", "case", "in", "instanceof", "typeof", "void", "delete", "yield", "await", "new",
]);
const STMT_PREFIX_KEYWORDS = new Set(["else", "do"]);
const JUMP_STATEMENT_KEYWORDS = new Set(["break", "continue", "debugger"]);
const COND_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);
const FOR_DECL_KEYWORDS = new Set(["var", "let", "const", "async", "using", "await"]);
const RESTRICTED_VALUE_KEYWORDS = new Set(["return", "throw", "yield"]);
const VAR_DECL_KEYWORDS = new Set(["var", "let", "const", "using"]);
const RESERVED_KEYWORDS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
  "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "import",
  "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw", "true", "try",
  "typeof", "var", "void", "while", "with", "yield",
]);
const OBJECT_MEMBER_MODIFIERS = new Set(["async", "get", "set", "readonly"]);
const CLASS_MEMBER_MODIFIERS = new Set([
  "static", "async", "get", "set", "accessor", "readonly", "public", "private", "protected", "override", "abstract", "declare",
]);
const UNAMBIGUOUS_REGEX_PREV_PUNCTS = new Set([
  "(", "[", "{", ",", ";", "=", "==", "===", "!=", "!==", "<", "<=", "<<", "<<=", ">=", ">>", ">>>",
  ">>=", ">>>=", "+", "+=", "-", "-=", "*", "**", "*=", "**=", "%", "%=", "&", "&&", "&=", "&&=",
  "|", "||", "|=", "||=", "^", "^=", "??", "??=", "?", "~", "=>",
]);
const FOUR_CHAR_PUNCTS = new Set([">>>="]);
const THREE_CHAR_PUNCTS = new Set(["...", "**=", "<<=", ">>=", "&&=", "||=", "??=", "===", "!==", ">>>"]);
const TWO_CHAR_PUNCTS = new Set([
  "=>", "++", "--", "**", "<<", ">>", "<=", ">=", "==", "!=", "&&", "||", "??", "+=", "-=", "*=", "%=", "&=", "|=", "^=",
]);

function isLineTerminator(ch) {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

function isLineCountBreak(src, idx) {
  const ch = src[idx];
  return ch === "\n" || ch === "\u2028" || ch === "\u2029" || (ch === "\r" && src[idx + 1] !== "\n");
}

function isWhitespace(ch) {
  return (
    ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\v" || ch === "\f" ||
    ch === "\u00a0" || ch === "\ufeff" || ch === "\u2028" || ch === "\u2029" ||
    (ch.charCodeAt(0) > 127 && /\s/.test(ch))
  );
}

function readCodePoint(src, idx) {
  const cp = src.codePointAt(idx);
  return cp === undefined ? "" : String.fromCodePoint(cp);
}

function readUnicodeEscape(src, idx) {
  if (src[idx] !== "\\" || src[idx + 1] !== "u") return null;
  if (src[idx + 2] === "{") {
    const close = src.indexOf("}", idx + 3);
    if (close < 0) return null;
    const hex = src.slice(idx + 3, close);
    if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
    const cp = parseInt(hex, 16);
    if (!Number.isInteger(cp) || cp > 0x10ffff) return null;
    return { ch: String.fromCodePoint(cp), end: close + 1 };
  }
  const hex = src.slice(idx + 2, idx + 6);
  if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
  const code = parseInt(hex, 16);
  if (code >= 0xd800 && code <= 0xdbff && src[idx + 6] === "\\" && src[idx + 7] === "u") {
    const lowHex = src.slice(idx + 8, idx + 12);
    if (/^[0-9a-fA-F]{4}$/.test(lowHex)) {
      const low = parseInt(lowHex, 16);
      if (low >= 0xdc00 && low <= 0xdfff) {
        return { ch: String.fromCodePoint(((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000), end: idx + 12 };
      }
    }
  }
  return { ch: String.fromCharCode(code), end: idx + 6 };
}

function isIdentStart(ch) {
  if (!ch) return false;
  if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_" || ch === "$") return true;
  return (ch.codePointAt(0) ?? 0) > 127 && /[\p{ID_Start}$_]/u.test(ch);
}

function isIdentPart(ch) {
  if (!ch) return false;
  if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_" || ch === "$") return true;
  return (ch.codePointAt(0) ?? 0) > 127 && /[\p{ID_Continue}$\u200c\u200d]/u.test(ch);
}

const SINGLE_CHAR_STRING_ESCAPES = {
  n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "`": "`",
};

export function decodeJsStringLiteral(rawLiteral) {
  if (typeof rawLiteral !== "string" || rawLiteral.length < 2) return null;
  const q = rawLiteral[0];
  if ((q !== "'" && q !== '"' && q !== "`") || rawLiteral[rawLiteral.length - 1] !== q) return null;
  const isTpl = q === "`";
  const inner = rawLiteral.slice(1, -1);
  let out = "";
  for (let k = 0; k < inner.length; ) {
    const c = inner[k];
    if (c === "\\") {
      if (k + 1 >= inner.length) return null;
      const esc = inner[k + 1];
      if (esc === "\r" && inner[k + 2] === "\n") { k += 3; continue; }
      if (esc === "\n" || esc === "\r" || esc === "\u2028" || esc === "\u2029") { k += 2; continue; }
      if (Object.prototype.hasOwnProperty.call(SINGLE_CHAR_STRING_ESCAPES, esc)) {
        out += SINGLE_CHAR_STRING_ESCAPES[esc];
        k += 2;
        continue;
      }
      if (esc === "0") {
        if (k + 2 < inner.length && isDigit(inner[k + 2])) return null;
        out += "\0";
        k += 2;
        continue;
      }
      if (esc >= "1" && esc <= "9") return null;
      if (esc === "x") {
        const hex = inner.slice(k + 2, k + 4);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
        out += String.fromCharCode(parseInt(hex, 16));
        k += 4;
        continue;
      }
      if (esc === "u") {
        if (inner[k + 2] === "{") {
          const close = inner.indexOf("}", k + 3);
          if (close < 0) return null;
          const hex = inner.slice(k + 3, close);
          if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
          const cp = parseInt(hex, 16);
          if (!Number.isInteger(cp) || cp > 0x10ffff) return null;
          out += String.fromCodePoint(cp);
          k = close + 1;
          continue;
        }
        const hex = inner.slice(k + 2, k + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        out += String.fromCharCode(parseInt(hex, 16));
        k += 6;
        continue;
      }
      out += esc;
      k += 2;
      continue;
    }
    if (isTpl) {
      if (c === "$" && inner[k + 1] === "{") return null;
      if (c === "\r") { out += "\n"; k += inner[k + 1] === "\n" ? 2 : 1; continue; }
    } else if (c === "\n" || c === "\r") {
      return null;
    }
    out += c;
    k += 1;
  }
  return out;
}

function isDigit(ch) {
  return ch >= "0" && ch <= "9";
}

function blankPreservingNewlines(text) {
  return text.replace(/[^\n\r\u2028\u2029]/g, " ");
}

function containsLineTerminator(text) {
  for (let k = 0; k < text.length; k += 1) {
    if (isLineTerminator(text[k])) return true;
  }
  return false;
}

function peekNextTokenPreview(src, pos) {
  const n = src.length;
  let j = pos;
  let sawLt = false;
  while (j < n) {
    const c = src[j];
    if (isWhitespace(c)) { if (isLineTerminator(c)) sawLt = true; j += 1; continue; }
    if (c === "/" && src[j + 1] === "/") { j += 2; while (j < n && !isLineTerminator(src[j])) j += 1; continue; }
    if (c === "/" && src[j + 1] === "*") {
      j += 2;
      while (j < n) {
        if (src[j] === "*" && src[j + 1] === "/") { j += 2; break; }
        if (isLineTerminator(src[j])) sawLt = true;
        j += 1;
      }
      continue;
    }
    break;
  }
  if (j >= n) return { ch: "", word: "", sawLineTerm: sawLt };
  const ch = src[j];
  let word = "";
  if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_" || ch === "$") {
    let k = j + 1;
    while (k < n && ((src[k] >= "A" && src[k] <= "Z") || (src[k] >= "a" && src[k] <= "z") || isDigit(src[k]) || src[k] === "_" || src[k] === "$")) k += 1;
    word = src.slice(j, k);
  }
  return { ch, word, sawLineTerm: sawLt };
}

function isLegalEscapedKeywordPosition(isPropAccess, top, prevToken, prevModulePhase, containerDepth, sawLt, nextPreview) {
  if (isPropAccess) return true;
  const prevPunct = prevToken?.type === "punct" ? prevToken.value : null;
  const prevWord = prevToken?.type === "ident" && !prevToken.isPropertyAccess ? prevToken.value : null;
  if (top.container === "brace" && (top.kind === "object" || top.kind === "ts_type")) {
    const validPrev =
      prevPunct === "{" || prevPunct === "," || prevPunct === "*" ||
      (top.kind === "ts_type" && prevPunct === ";") ||
      (prevWord !== null && OBJECT_MEMBER_MODIFIERS.has(prevWord));
    if (validPrev && (nextPreview.ch === ":" || nextPreview.ch === "(" || nextPreview.ch === "<" || nextPreview.ch === "?")) return true;
  }
  if (top.container === "brace" && top.kind === "class") {
    const validPrev =
      prevPunct === "{" || prevPunct === ";" || prevPunct === "*" || prevPunct === "}" ||
      (prevWord !== null && CLASS_MEMBER_MODIFIERS.has(prevWord)) ||
      (sawLt && prevPunct !== "=" && prevPunct !== ":" && prevPunct !== "(" && prevPunct !== "[" && prevPunct !== ",");
    if (validPrev && (nextPreview.ch === "(" || nextPreview.ch === "=" || nextPreview.ch === ";" || nextPreview.ch === "}" ||
      nextPreview.ch === ":" || nextPreview.ch === "!" || nextPreview.ch === "?" || nextPreview.ch === "<" || nextPreview.sawLineTerm)) return true;
  }
  if (top.container === "brace" && top.kind === "module") {
    if (prevModulePhase === "import_clause") {
      if ((prevPunct === "{" || prevPunct === "," || prevWord === "type") && nextPreview.word === "as") return true;
    } else if (prevModulePhase === "export_clause") {
      if (prevWord === "as" || ((prevPunct === "{" || prevPunct === "," || prevWord === "type") && nextPreview.word === "as")) return true;
    }
  }
  return containerDepth === 1 && prevModulePhase === "export_clause" && prevWord === "as";
}

function runJsLexer(src, { collectMetadata = true, collectTokens = false, buildCompact = false, isDivisionAt = null } = {}) {
  const n = src.length;
  let i = 0;
  let line = 1;
  let codeNoComments = "";
  let codeOnly = "";
  const comments = [];
  const templateBodies = [];
  const tokens = [];
  let compact = "";
  let sawWs = false;
  let sawNewline = false;
  let sawLineTerm = false;
  let hasLexAnomaly = false;

  const emitMeta = (nc, co = nc) => {
    if (collectMetadata) { codeNoComments += nc; codeOnly += co; }
  };
  const emitBoth = (nc, co = nc, cmp = nc) => {
    emitMeta(nc, co);
    if (buildCompact) compact += cmp;
  };

  if (src.startsWith("#!")) {
    let end = 2;
    while (end < n && !isLineTerminator(src[end])) end += 1;
    const text = src.slice(0, end);
    emitMeta(blankPreservingNewlines(text));
    if (buildCompact) compact += text;
    i = end;
  }

  let regexAllowed = true;
  let valueExprPos = false;
  let prevToken = null;
  let prevPrevUnDottedWord = null;
  let sawExport = false;
  let exportDefaultActive = false;
  let asyncExprPos = null;
  let expectJumpLabel = false;
  let moduleDeclPhase = null;
  let atModuleDeclEnd = false;

  const containerStack = [{ container: "root", kind: "root", ternaryDepth: 0, varDeclPhase: "none" }];
  const pendingDeclStack = [];
  const topFrame = () => containerStack[containerStack.length - 1];
  const prunePendingDecls = () => {
    while (pendingDeclStack.length > 0 && pendingDeclStack[pendingDeclStack.length - 1].stackDepth > containerStack.length) {
      pendingDeclStack.pop();
    }
  };
  const flushCompactWs = () => {
    if (!buildCompact || (!sawWs && !sawNewline)) return;
    if (compact.length > 0) compact += sawNewline ? "\n" : " ";
    sawWs = false;
    sawNewline = false;
  };
  const applyPendingLineTerminatorAsi = () => {
    if (!sawLineTerm) return;
    if (prevToken && prevToken.type === "ident" && !prevToken.isPropertyAccess) {
      if (RESTRICTED_VALUE_KEYWORDS.has(prevToken.value)) valueExprPos = false;
      else if (JUMP_STATEMENT_KEYWORDS.has(prevToken.value)) { regexAllowed = true; valueExprPos = false; }
    }
    if (expectJumpLabel) { expectJumpLabel = false; regexAllowed = true; valueExprPos = false; }
    if (atModuleDeclEnd) { regexAllowed = true; valueExprPos = false; atModuleDeclEnd = false; moduleDeclPhase = null; }
    const top = topFrame();
    if (top.varDeclPhase === "after_binding") {
      if (src[i] === "/" && src[i + 1] !== "/" && src[i + 1] !== "*") {
        top.varDeclPhase = "none";
        regexAllowed = true;
        valueExprPos = false;
      } else if (src[i] !== "=" && src[i] !== "," && src[i] !== ";" && src[i] !== ":") {
        top.varDeclPhase = "none";
      }
    }
    asyncExprPos = null;
  };
  const resetAfterValueToken = (clearModulePhase = true) => {
    regexAllowed = false;
    valueExprPos = false;
    sawExport = false;
    exportDefaultActive = false;
    asyncExprPos = null;
    expectJumpLabel = false;
    if (clearModulePhase) { moduleDeclPhase = null; atModuleDeclEnd = false; }
  };
  const recordToken = (type, value, start, end, isPropertyAccess = false, extra = null) => {
    const tok = extra
      ? { type, value, start, end, afterNewline: sawLineTerm, isPropertyAccess, ...extra }
      : { type, value, start, end, afterNewline: sawLineTerm, isPropertyAccess };
    if (collectTokens) tokens.push(tok);
    prevPrevUnDottedWord =
      prevToken && prevToken.type === "ident" && !prevToken.isPropertyAccess ? prevToken.value : null;
    prevToken = tok;
    sawLineTerm = false;
    return tok;
  };

  const scanTemplateRest = (fromTemplateOpen) => {
    const segStart = i - 1;
    const tplStart = i;
    const tplStartLine = line;
    const afterNl = sawLineTerm;
    while (i < n) {
      const c = src[i];
      if (c === "\\" && i + 1 < n) {
        if (src[i + 1] === "\r" && src[i + 2] === "\n") {
          emitBoth("\\\r\n", "  \n", "\\\r\n");
          line += 1;
          i += 3;
          continue;
        }
        const esc = src.slice(i, i + 2);
        emitBoth(esc, isLineTerminator(esc[1]) ? ` ${esc[1]}` : "  ", esc);
        if (isLineCountBreak(src, i + 1)) line += 1;
        i += 2;
        continue;
      }
      if (c === "$" && src[i + 1] === "{") {
        if (collectMetadata) templateBodies.push({ startLine: tplStartLine, raw: src.slice(tplStart, i) });
        emitBoth("${");
        i += 2;
        containerStack.push({ container: "template", kind: "template", ternaryDepth: 0, varDeclPhase: "none" });
        sawLineTerm = afterNl;
        recordToken(fromTemplateOpen ? "template_head" : "template_middle", src.slice(segStart, i), segStart, i);
        regexAllowed = true;
        valueExprPos = true;
        sawExport = false;
        exportDefaultActive = false;
        asyncExprPos = null;
        expectJumpLabel = false;
        return;
      }
      if (c === "`") {
        if (collectMetadata) templateBodies.push({ startLine: tplStartLine, raw: src.slice(tplStart, i) });
        emitBoth("`");
        i += 1;
        sawLineTerm = afterNl;
        recordToken(fromTemplateOpen ? "template" : "template_tail", src.slice(segStart, i), segStart, i);
        resetAfterValueToken(false);
        const top = topFrame();
        if (top.container === "paren" && top.isForHeader && !top.sawSemicolon) top.prevWasForOfLhs = false;
        return;
      }
      emitBoth(c, isLineTerminator(c) ? c : " ", c);
      if (isLineCountBreak(src, i)) line += 1;
      i += 1;
    }
    hasLexAnomaly = true;
  };

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === "/" && next === "/") {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < n && !isLineTerminator(src[i])) i += 1;
      const text = src.slice(start, i);
      if (collectMetadata) {
        comments.push({ line: startLine, text, kind: "line" });
        emitMeta(blankPreservingNewlines(text));
      }
      sawWs = true;
      continue;
    }

    if (ch === "/" && next === "*") {
      const start = i;
      const startLine = line;
      i += 2;
      let closed = false;
      while (i < n) {
        if (src[i] === "*" && src[i + 1] === "/") { i += 2; closed = true; break; }
        if (isLineCountBreak(src, i)) line += 1;
        i += 1;
      }
      if (!closed) hasLexAnomaly = true;
      const text = src.slice(start, i);
      if (collectMetadata) {
        comments.push({ line: startLine, text, kind: "block" });
        emitMeta(blankPreservingNewlines(text));
      }
      sawWs = true;
      if (containsLineTerminator(text)) { sawNewline = true; sawLineTerm = true; }
      continue;
    }

    if (isWhitespace(ch)) {
      const isLt = isLineTerminator(ch);
      const isCollapsibleWs = ch === " " || ch === "\t" || isLt;
      if (isLineCountBreak(src, i)) line += 1;
      if (isLt) { sawNewline = true; sawLineTerm = true; }
      if (isCollapsibleWs) sawWs = true;
      else if (buildCompact) { flushCompactWs(); compact += ch; }
      emitMeta(ch);
      i += 1;
      continue;
    }

    applyPendingLineTerminatorAsi();

    if (ch === "}" && topFrame().container === "template") {
      containerStack.pop();
      prunePendingDecls();
      flushCompactWs();
      emitBoth("}");
      i += 1;
      scanTemplateRest(false);
      continue;
    }

    let canStartRegex = regexAllowed;
    if (ch === "/" && typeof isDivisionAt === "function") {
      if (
        prevToken === null ||
        (prevToken.type === "punct" && UNAMBIGUOUS_REGEX_PREV_PUNCTS.has(prevToken.value)) ||
        (prevToken.type === "ident" && !prevToken.isPropertyAccess && EXPR_PREV_KEYWORDS.has(prevToken.value))
      ) {
        canStartRegex = true;
      } else {
        canStartRegex = !isDivisionAt(src, i);
      }
    }

    if (ch === "/" && canStartRegex) {
      const start = i;
      let j = i + 1;
      let inClass = false;
      let valid = false;
      while (j < n) {
        const c = src[j];
        if (isLineTerminator(c)) break;
        if (c === "\\") {
          if (j + 1 >= n || isLineTerminator(src[j + 1])) break;
          j += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          j += 1;
          while (j < n) {
            const flagCh = readCodePoint(src, j);
            if (!flagCh || !isIdentPart(flagCh)) break;
            j += flagCh.length;
          }
          valid = true;
          break;
        }
        j += 1;
      }
      if (valid) {
        const rawRe = src.slice(start, j);
        flushCompactWs();
        emitBoth(rawRe, `/${" ".repeat(Math.max(0, rawRe.length - 2))}/`, rawRe);
        i = j;
        recordToken("regex", rawRe, start, j);
        resetAfterValueToken(true);
        const top = topFrame();
        if (top.container === "paren" && top.isForHeader && !top.sawSemicolon) top.prevWasForOfLhs = false;
        continue;
      }
      hasLexAnomaly = true;
    }

    if (ch === "'" || ch === '"') {
      const q = ch;
      const strStart = i;
      flushCompactWs();
      emitMeta(q);
      i += 1;
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === "\\" && i + 1 < n) {
          if (src[i + 1] === "\r" && src[i + 2] === "\n") {
            emitMeta("\\\r\n", "  \n");
            line += 1;
            i += 3;
            continue;
          }
          const esc = src.slice(i, i + 2);
          emitMeta(esc, isLineTerminator(esc[1]) ? ` ${esc[1]}` : "  ");
          if (isLineCountBreak(src, i + 1)) line += 1;
          i += 2;
          continue;
        }
        if (c === "\n" || c === "\r") break;
        if (collectMetadata) codeNoComments += c;
        if (c === q) {
          if (collectMetadata) codeOnly += q;
          i += 1;
          closed = true;
          break;
        }
        if (collectMetadata) codeOnly += isLineTerminator(c) ? c : " ";
        if (isLineCountBreak(src, i)) line += 1;
        i += 1;
      }
      if (!closed) hasLexAnomaly = true;
      const rawStr = src.slice(strStart, i);
      if (buildCompact) compact += rawStr;
      recordToken("string", rawStr, strStart, i);
      resetAfterValueToken(false);
      if (containerStack.length === 1 && (moduleDeclPhase === "import_start" || moduleDeclPhase === "expect_spec")) {
        moduleDeclPhase = "after_spec";
        atModuleDeclEnd = true;
      } else {
        moduleDeclPhase = null;
        atModuleDeclEnd = false;
      }
      const top = topFrame();
      if (top.container === "paren" && top.isForHeader && !top.sawSemicolon) top.prevWasForOfLhs = false;
      continue;
    }

    if (ch === "`") {
      flushCompactWs();
      emitBoth("`");
      i += 1;
      moduleDeclPhase = null;
      atModuleDeclEnd = false;
      scanTemplateRest(true);
      continue;
    }

    if (ch === "#" && i + 1 < n) {
      const privStartCh = readCodePoint(src, i + 1);
      const privStartEsc = src[i + 1] === "\\" ? readUnicodeEscape(src, i + 1) : null;
      if (isIdentStart(privStartCh) || (privStartEsc !== null && isIdentStart(privStartEsc.ch))) {
        const start = i;
        let cooked = "#";
        let hasUnicodeEscape = false;
        if (privStartEsc !== null) { cooked += privStartEsc.ch; hasUnicodeEscape = true; i = privStartEsc.end; }
        else { cooked += privStartCh; i += 1 + privStartCh.length; }
        while (i < n) {
          if (src[i] === "\\") {
            const esc = readUnicodeEscape(src, i);
            if (esc && isIdentPart(esc.ch)) { cooked += esc.ch; hasUnicodeEscape = true; i = esc.end; continue; }
            hasLexAnomaly = true;
            break;
          }
          const partCh = readCodePoint(src, i);
          if (partCh && isIdentPart(partCh)) { cooked += partCh; i += partCh.length; continue; }
          break;
        }
        const priv = src.slice(start, i);
        flushCompactWs();
        emitBoth(priv);
        recordToken("private_ident", priv, start, i, false, hasUnicodeEscape ? { cookedValue: cooked, hasUnicodeEscape: true } : null);
        resetAfterValueToken(true);
        continue;
      }
    }

    if (isDigit(ch) || (ch === "." && i + 1 < n && isDigit(next))) {
      const start = i;
      if (ch === "0" && i + 1 < n && /[xXbBoO]/.test(next)) {
        const radix = next.toLowerCase();
        i += 2;
        if (radix === "x") while (i < n && /[0-9a-fA-F_]/.test(src[i])) i += 1;
        else if (radix === "b") while (i < n && /[01_]/.test(src[i])) i += 1;
        else while (i < n && /[0-7_]/.test(src[i])) i += 1;
        if (i < n && src[i] === "n") i += 1;
      } else {
        let sawDot = false;
        if (ch === ".") { sawDot = true; i += 1; }
        while (i < n && (isDigit(src[i]) || src[i] === "_")) i += 1;
        if (!sawDot && i < n && src[i] === ".") { i += 1; while (i < n && (isDigit(src[i]) || src[i] === "_")) i += 1; }
        if (i < n && (src[i] === "e" || src[i] === "E")) {
          const afterE = src[i + 1];
          if ((afterE !== undefined && isDigit(afterE)) || ((afterE === "+" || afterE === "-") && src[i + 2] !== undefined && isDigit(src[i + 2]))) {
            i += afterE === "+" || afterE === "-" ? 2 : 1;
            while (i < n && (isDigit(src[i]) || src[i] === "_")) i += 1;
          }
        }
        if (i < n && src[i] === "n") i += 1;
      }
      const num = src.slice(start, i);
      flushCompactWs();
      emitBoth(num);
      recordToken("number", num, start, i);
      resetAfterValueToken(true);
      const top = topFrame();
      if (top.container === "paren" && top.isForHeader && !top.sawSemicolon) top.prevWasForOfLhs = false;
      continue;
    }

    const fullCh = readCodePoint(src, i);
    const startEsc = ch === "\\" ? readUnicodeEscape(src, i) : null;
    if (isIdentStart(fullCh) || (startEsc !== null && isIdentStart(startEsc.ch))) {
      const start = i;
      let cooked = "";
      let hasUnicodeEscape = false;
      if (startEsc !== null) { cooked += startEsc.ch; hasUnicodeEscape = true; i = startEsc.end; }
      else { cooked += fullCh; i += fullCh.length; }
      while (i < n) {
        if (src[i] === "\\") {
          const esc = readUnicodeEscape(src, i);
          if (esc && isIdentPart(esc.ch)) { cooked += esc.ch; hasUnicodeEscape = true; i = esc.end; continue; }
          hasLexAnomaly = true;
          break;
        }
        const partCh = readCodePoint(src, i);
        if (partCh && isIdentPart(partCh)) { cooked += partCh; i += partCh.length; continue; }
        break;
      }
      const word = src.slice(start, i);
      const isPropAccess = prevToken !== null && prevToken.type === "punct" && (prevToken.value === "." || prevToken.value === "?.");
      const prevModulePhase = moduleDeclPhase;
      if (
        hasUnicodeEscape &&
        RESERVED_KEYWORDS.has(cooked) &&
        !isLegalEscapedKeywordPosition(isPropAccess, topFrame(), prevToken, prevModulePhase, containerStack.length, sawLineTerm, peekNextTokenPreview(src, i))
      ) {
        hasLexAnomaly = true;
      }
      const inObjectKeyPos =
        topFrame().container === "brace" && topFrame().kind === "object" &&
        prevToken !== null && prevToken.type === "punct" && (prevToken.value === "{" || prevToken.value === ",");
      const prevWasExport = sawExport;
      const prevExportDefault = exportDefaultActive;
      const prevAsyncExprPos = asyncExprPos;
      const wasExpectJumpLabel = expectJumpLabel;

      flushCompactWs();
      emitBoth(word);
      recordToken("ident", word, start, i, isPropAccess, hasUnicodeEscape ? { cookedValue: cooked, hasUnicodeEscape: true } : null);

      sawExport = false;
      exportDefaultActive = false;
      asyncExprPos = null;
      expectJumpLabel = false;
      atModuleDeclEnd = false;

      if (containerStack.length === 1) {
        if (!isPropAccess && word === "import") moduleDeclPhase = "import_start";
        else if (!isPropAccess && word === "export") moduleDeclPhase = "export_start";
        else if (!isPropAccess && word === "from" && (prevModulePhase === "import_clause" || prevModulePhase === "export_clause" || prevModulePhase === "expect_spec")) moduleDeclPhase = "expect_spec";
        else if (prevModulePhase === "import_start") moduleDeclPhase = "import_clause";
        else if (prevModulePhase === "after_spec" && !isPropAccess && (word === "with" || word === "assert")) moduleDeclPhase = "expect_attr_brace";
        else if (prevModulePhase !== "import_clause" && prevModulePhase !== "export_clause") moduleDeclPhase = null;
      }

      const top = topFrame();
      if (!isPropAccess && !inObjectKeyPos && VAR_DECL_KEYWORDS.has(word) && !(top.container === "paren" && top.isForHeader) && !(top.container === "brace" && top.kind === "object")) {
        top.varDeclPhase = "expect_binding";
      } else if (!isPropAccess && top.varDeclPhase === "expect_binding") {
        top.varDeclPhase = "after_binding";
      }
      if (isPropAccess) {
        regexAllowed = false;
        valueExprPos = false;
        if (top.container === "paren" && top.isForHeader && !top.sawSemicolon) top.prevWasForOfLhs = true;
      } else if (wasExpectJumpLabel) {
        regexAllowed = true;
        valueExprPos = false;
      } else if (EXPR_PREV_KEYWORDS.has(word)) {
        regexAllowed = true;
        valueExprPos = true;
        if (top.container === "paren" && top.isForHeader && !top.sawSemicolon) top.prevWasForOfLhs = false;
      } else if (STMT_PREFIX_KEYWORDS.has(word)) {
        regexAllowed = true;
        valueExprPos = false;
      } else if (JUMP_STATEMENT_KEYWORDS.has(word)) {
        regexAllowed = true;
        valueExprPos = false;
        if (word === "break" || word === "continue") expectJumpLabel = true;
      } else if (word === "export") {
        regexAllowed = true;
        valueExprPos = false;
        sawExport = true;
      } else if (word === "default") {
        regexAllowed = true;
        if (prevWasExport) { exportDefaultActive = true; valueExprPos = true; }
        else valueExprPos = false;
      } else if (word === "of" && top.container === "paren" && top.isForHeader && !top.sawSemicolon && top.prevWasForOfLhs) {
        regexAllowed = true;
        valueExprPos = true;
        top.prevWasForOfLhs = false;
      } else if (word === "async") {
        asyncExprPos = prevExportDefault ? false : valueExprPos;
        regexAllowed = false;
        valueExprPos = false;
        if (top.container === "paren" && top.isForHeader && !top.sawSemicolon) top.prevWasForOfLhs = false;
      } else if ((word === "function" || word === "class" || word === "interface") && !inObjectKeyPos) {
        const isExpr = word === "function" && prevAsyncExprPos !== null ? prevAsyncExprPos : prevExportDefault ? false : valueExprPos;
        pendingDeclStack.push({ kind: word === "interface" ? "ts_type" : word, isExpr, stackDepth: containerStack.length, angleDepth: 0, sawParams: false });
        regexAllowed = false;
        valueExprPos = false;
      } else {
        regexAllowed = false;
        valueExprPos = false;
        if (top.container === "paren" && top.isForHeader && !top.sawSemicolon) top.prevWasForOfLhs = !FOR_DECL_KEYWORDS.has(word);
      }
      continue;
    }

    const start = i;
    let punct = ch;
    const four = src.slice(i, i + 4);
    const three = src.slice(i, i + 3);
    const two = src.slice(i, i + 2);
    if (FOUR_CHAR_PUNCTS.has(four)) punct = four;
    else if (THREE_CHAR_PUNCTS.has(three)) punct = three;
    else if (two === "?." && (src[i + 2] === undefined || !isDigit(src[i + 2]))) punct = two;
    else if (two === "/=" && !canStartRegex) punct = two;
    else if (TWO_CHAR_PUNCTS.has(two)) punct = two;

    const prevTokBeforePunct = prevToken;
    const prevPrevWordBeforePunct = prevPrevUnDottedWord;
    const prevModulePhase = moduleDeclPhase;
    const wasRegexAllowed = regexAllowed;
    flushCompactWs();
    emitBoth(punct);
    i += punct.length;
    const punctTok = recordToken("punct", punct, start, i);
    if (punct === "\\") hasLexAnomaly = true;

    sawExport = false;
    exportDefaultActive = false;
    asyncExprPos = null;
    expectJumpLabel = false;
    atModuleDeclEnd = false;

    const activeDecl =
      pendingDeclStack.length > 0 && pendingDeclStack[pendingDeclStack.length - 1].stackDepth === containerStack.length
        ? pendingDeclStack[pendingDeclStack.length - 1]
        : null;

    if (punct === "(") {
      const prevWord = prevTokBeforePunct && prevTokBeforePunct.type === "ident" && !prevTokBeforePunct.isPropertyAccess ? prevTokBeforePunct.value : null;
      const isForAwait = prevWord === "await" && prevPrevWordBeforePunct === "for";
      const isCond = (prevWord !== null && COND_PAREN_KEYWORDS.has(prevWord)) || isForAwait;
      const isForHeader = prevWord === "for" || isForAwait;
      const isFnDeclParams = activeDecl !== null && activeDecl.kind === "function" && activeDecl.angleDepth === 0 && !activeDecl.sawParams;
      containerStack.push({
        container: "paren", kind: isCond ? "cond" : "expr", afterCloseRegexAllowed: isCond,
        isForHeader, isFnDeclParams, sawSemicolon: false, prevWasForOfLhs: false, ternaryDepth: 0, varDeclPhase: "none",
      });
      if (prevModulePhase === "import_start") moduleDeclPhase = null;
      regexAllowed = true;
      valueExprPos = true;
    } else if (punct === ")") {
      if (topFrame().container === "paren") {
        const closed = containerStack.pop();
        prunePendingDecls();
        if (closed.isFnDeclParams && pendingDeclStack.length > 0) {
          const topDecl = pendingDeclStack[pendingDeclStack.length - 1];
          if (topDecl.stackDepth === containerStack.length && topDecl.kind === "function") topDecl.sawParams = true;
        }
        regexAllowed = closed.afterCloseRegexAllowed;
      } else { hasLexAnomaly = true; regexAllowed = false; }
      valueExprPos = false;
      const top = topFrame();
      if (top.container === "paren" && top.isForHeader && !top.sawSemicolon) top.prevWasForOfLhs = true;
    } else if (punct === "[") {
      const closesVarBinding = topFrame().varDeclPhase === "expect_binding";
      containerStack.push({ container: "bracket", kind: "bracket", ternaryDepth: 0, varDeclPhase: "none", closesVarBinding });
      regexAllowed = true;
      valueExprPos = true;
    } else if (punct === "]") {
      if (topFrame().container === "bracket") {
        const closed = containerStack.pop();
        prunePendingDecls();
        if (closed.closesVarBinding) topFrame().varDeclPhase = "after_binding";
      } else hasLexAnomaly = true;
      regexAllowed = false;
      valueExprPos = false;
      const top = topFrame();
      if (top.container === "paren" && top.isForHeader && !top.sawSemicolon) top.prevWasForOfLhs = true;
    } else if (punct === "{") {
      const closesVarBinding = topFrame().varDeclPhase === "expect_binding";
      const isTsTypeBrace =
        activeDecl !== null &&
        (activeDecl.kind === "ts_type" || activeDecl.angleDepth > 0 || (activeDecl.kind === "function" && !activeDecl.sawParams) ||
          (prevTokBeforePunct !== null && prevTokBeforePunct.type === "punct" &&
            (prevTokBeforePunct.value === ":" || prevTokBeforePunct.value === "&" || prevTokBeforePunct.value === "|")));
      const pushBrace = (kind, afterCloseRegexAllowed, isModuleWith, closesVar) => {
        containerStack.push({ container: "brace", kind, afterCloseRegexAllowed, isModuleWith, ternaryDepth: 0, varDeclPhase: "none", closesVarBinding: closesVar });
      };
      if (prevTokBeforePunct && prevTokBeforePunct.type === "punct" && prevTokBeforePunct.value === "=>") {
        pushBrace("arrow", true, false, false);
      } else if (activeDecl && isTsTypeBrace) {
        if (activeDecl.kind === "ts_type") pendingDeclStack.pop();
        pushBrace("ts_type", activeDecl.kind === "ts_type", false, false);
      } else if (activeDecl) {
        pendingDeclStack.pop();
        pushBrace(activeDecl.kind, !activeDecl.isExpr, false, false);
      } else if (
        containerStack.length === 1 &&
        (prevModulePhase === "import_start" || prevModulePhase === "import_clause" || prevModulePhase === "export_start" || prevModulePhase === "expect_attr_brace")
      ) {
        const isModuleWith = prevModulePhase === "expect_attr_brace";
        pushBrace("module", true, isModuleWith, false);
        if (prevModulePhase === "import_start") moduleDeclPhase = "import_clause";
        else if (prevModulePhase === "export_start") moduleDeclPhase = "export_clause";
        else if (isModuleWith) moduleDeclPhase = null;
      } else if (valueExprPos) {
        pushBrace("object", false, false, closesVarBinding);
      } else {
        pushBrace("block", true, false, closesVarBinding);
      }
      punctTok.braceKind = topFrame().kind;
      regexAllowed = true;
      valueExprPos = false;
    } else if (punct === "}") {
      if (topFrame().container === "brace") {
        const closed = containerStack.pop();
        prunePendingDecls();
        regexAllowed = closed.afterCloseRegexAllowed;
        if (closed.closesVarBinding) topFrame().varDeclPhase = "after_binding";
        if (closed.isModuleWith) { moduleDeclPhase = "after_spec"; atModuleDeclEnd = true; }
      } else { hasLexAnomaly = true; regexAllowed = true; }
      valueExprPos = false;
      const top = topFrame();
      if (top.container === "paren" && top.isForHeader && !top.sawSemicolon) top.prevWasForOfLhs = true;
    } else if (punct === ";") {
      if (activeDecl) pendingDeclStack.pop();
      const top = topFrame();
      top.varDeclPhase = "none";
      if (top.container === "paren" && top.isForHeader) { top.sawSemicolon = true; top.prevWasForOfLhs = false; }
      moduleDeclPhase = null;
      regexAllowed = true;
      valueExprPos = false;
    } else if (punct === "?") {
      topFrame().ternaryDepth += 1;
      regexAllowed = true;
      valueExprPos = true;
    } else if (punct === ":") {
      const top = topFrame();
      if (top.ternaryDepth > 0) { top.ternaryDepth -= 1; regexAllowed = true; valueExprPos = true; }
      else if (top.container === "brace" && top.kind === "object") { regexAllowed = true; valueExprPos = true; }
      else if (activeDecl && prevTokBeforePunct?.type === "punct" && prevTokBeforePunct.value === ")") { regexAllowed = false; valueExprPos = false; }
      else { regexAllowed = true; valueExprPos = false; }
    } else if (punct === "." || punct === "?.") {
      if (prevModulePhase === "import_start") moduleDeclPhase = null;
      regexAllowed = false;
      valueExprPos = false;
    } else if (punct === "++" || punct === "--") {
      regexAllowed = false;
      valueExprPos = false;
    } else if (punct === "!") {
      if (!wasRegexAllowed && !punctTok.afterNewline) { regexAllowed = false; valueExprPos = false; }
      else {
        regexAllowed = true;
        valueExprPos = true;
        const top = topFrame();
        if (top.container === "paren" && top.isForHeader && !top.sawSemicolon) top.prevWasForOfLhs = false;
      }
    } else if (activeDecl && punct === "<") {
      activeDecl.angleDepth += 1;
      regexAllowed = true;
      valueExprPos = true;
    } else if (activeDecl && activeDecl.angleDepth > 0 && (punct === ">" || punct === ">>" || punct === ">>>")) {
      activeDecl.angleDepth = Math.max(0, activeDecl.angleDepth - (punct === ">>>" ? 3 : punct === ">>" ? 2 : 1));
      regexAllowed = false;
      valueExprPos = false;
    } else {
      if (punct === "*" && containerStack.length === 1) {
        if (prevModulePhase === "import_start") moduleDeclPhase = "import_clause";
        else if (prevModulePhase === "export_start") moduleDeclPhase = "export_clause";
      } else if (containerStack.length === 1 && prevModulePhase !== "import_clause" && prevModulePhase !== "export_clause") {
        moduleDeclPhase = null;
      }
      regexAllowed = true;
      valueExprPos = true;
      const top = topFrame();
      if (punct === "=" && top.varDeclPhase === "after_binding") top.varDeclPhase = "in_init";
      else if (punct === "," && (top.varDeclPhase === "after_binding" || top.varDeclPhase === "in_init")) top.varDeclPhase = "expect_binding";
      if (top.container === "paren" && top.isForHeader && !top.sawSemicolon) top.prevWasForOfLhs = false;
    }
  }

  if (containerStack.length !== 1) hasLexAnomaly = true;
  return { codeNoComments, codeOnly, comments, templateBodies, compact, tokens, hasLexAnomaly };
}

export function lexJsTs(src, opts = {}) {
  const { codeNoComments, codeOnly, comments, templateBodies } = runJsLexer(src, {
    collectMetadata: true, collectTokens: false, buildCompact: false, isDivisionAt: opts.isDivisionAt ?? null,
  });
  return { codeNoComments, codeOnly, comments, templateBodies };
}

export function tokenizeJsTs(src, opts = {}) {
  const { codeNoComments, codeOnly, comments, templateBodies, tokens, hasLexAnomaly } = runJsLexer(src, {
    collectMetadata: true, collectTokens: true, buildCompact: false, isDivisionAt: opts.isDivisionAt ?? null,
  });
  return { codeNoComments, codeOnly, comments, templateBodies, tokens, hasLexAnomaly };
}

export function compactJsWhitespace(src, opts = {}) {
  const { compact } = runJsLexer(src, {
    collectMetadata: false, collectTokens: false, buildCompact: true, isDivisionAt: opts.isDivisionAt ?? null,
  });
  return compact ? `${compact}\n` : "";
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

export function findMatchingTokenDelim(tokens, openIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== "punct") continue;
    if (tok.value === openVal) depth += 1;
    else if (tok.value === closeVal) { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

export function unwrapParenTokens(tokens, startIdx, endIdx) {
  let s = startIdx;
  let e = endIdx;
  while (e - s >= 2 && tokens[s]?.type === "punct" && tokens[s].value === "(" && findMatchingTokenDelim(tokens, s, "(", ")") === e - 1) {
    s += 1;
    e -= 1;
  }
  return { startIdx: s, endIdx: e, unwrapped: s > startIdx };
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
