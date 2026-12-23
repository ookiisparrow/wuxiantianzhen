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

function findTopLevelArgEnd(tokens, startIdx, closeIdx) {
  let p = 0; let b = 0; let k = 0;
  for (let i = startIdx; i < closeIdx; i += 1) {
    const tok = tokens[i];
    if (tok.type !== "punct") continue;
    if (tok.value === "(") p += 1; else if (tok.value === ")") p -= 1;
    else if (tok.value === "{") b += 1; else if (tok.value === "}") b -= 1;
    else if (tok.value === "[") k += 1; else if (tok.value === "]") k -= 1;
    else if (tok.value === "," && p === 0 && b === 0 && k === 0) return i;
  }
  return closeIdx;
}

function extractStaticLiteralArgToken(tokens, startIdx, endIdx, { allowTsAssertions = true } = {}) {
  let s = startIdx; let e = endIdx; let unwrapped = false;
  while (s < e) {
    const u = unwrapParenTokens(tokens, s, e);
    if (u.unwrapped) { s = u.startIdx; e = u.endIdx; unwrapped = true; continue; }
    if (!allowTsAssertions) break;
    if (tokens[e - 1]?.type === "punct" && tokens[e - 1].value === "!") { e -= 1; continue; }
    if (tokens[s]?.type === "punct" && tokens[s].value === "<") {
      let angleDepth = 0; let gtIdx = -1;
      for (let i = s; i < e; i += 1) {
        if (tokens[i].type !== "punct") continue;
        if (tokens[i].value === "<") angleDepth += 1;
        else if (tokens[i].value === ">" || tokens[i].value === ">>" || tokens[i].value === ">>>") {
          angleDepth -= tokens[i].value === ">>>" ? 3 : tokens[i].value === ">>" ? 2 : 1;
          if (angleDepth <= 0) { gtIdx = i; break; }
        }
      }
      if (gtIdx > s && gtIdx < e - 1) { s = gtIdx + 1; continue; }
    }
    let p = 0; let b = 0; let k = 0; let cutIdx = -1;
    for (let i = s; i < e; i += 1) {
      const tok = tokens[i];
      if (tok.type === "punct") {
        if (tok.value === "(") p += 1; else if (tok.value === ")") p -= 1;
        else if (tok.value === "{") b += 1; else if (tok.value === "}") b -= 1;
        else if (tok.value === "[") k += 1; else if (tok.value === "]") k -= 1;
        continue;
      }
      if (p === 0 && b === 0 && k === 0 && i > s && tok.type === "ident" && !tok.isPropertyAccess && (tok.value === "as" || tok.value === "satisfies")) {
        cutIdx = i; break;
      }
    }
    if (cutIdx > s) { e = cutIdx; continue; }
    break;
  }
  const tok = e - s === 1 ? tokens[s] : null;
  return { token: tok && (tok.type === "string" || tok.type === "template") ? tok : null, unwrapped };
}

function isAllTypeClauseTokens(clauseTokens) {
  if (clauseTokens.length < 2 || clauseTokens[0].type !== "punct" || clauseTokens[0].value !== "{") return false;
  if (findMatchingTokenDelim(clauseTokens, 0, "{", "}") !== clauseTokens.length - 1) return false;
  const inner = clauseTokens.slice(1, -1);
  if (inner.length === 0) return false;
  const items = []; let cur = [];
  for (const tok of inner) {
    if (tok.type === "punct" && tok.value === ",") { if (cur.length > 0) items.push(cur); cur = []; }
    else cur.push(tok);
  }
  if (cur.length > 0) items.push(cur);
  return items.length > 0 && items.every((item) =>
    item[0]?.type === "ident" && item[0].value === "type" && item.length >= 2 && !(item[1]?.type === "ident" && item[1].value === "as"),
  );
}

export function scanJsTsModuleSpecifiers(src, { includeRequire = false, includeTypeOnly = false, isDivisionAt = null } = {}) {
  const { tokens, hasLexAnomaly } = tokenizeJsTs(src, { isDivisionAt });
  const specifiers = [];
  let unresolvableDynamicCount = 0;
  let parenDepth = 0; let braceDepth = 0; let bracketDepth = 0;
  const containerKinds = [];

  const pushSpec = (kind, litTok, { hasOptionsArg = false, unwrappedParens = false, isTypeOnly = false } = {}) => {
    if (!litTok || (litTok.type !== "string" && litTok.type !== "template")) return false;
    const cookedSpec = decodeJsStringLiteral(litTok.value);
    if (cookedSpec === null) return false;
    const cleanSpec = cookedSpec.replace(/[?#][\s\S]*$/, "");
    specifiers.push({
      kind, cookedSpec, cleanSpec, rawLiteral: litTok.value, tokenStart: litTok.start, tokenEnd: litTok.end,
      hasEscape: litTok.value.slice(1, -1).includes("\\"), hasQueryOrHash: cleanSpec !== cookedSpec,
      isTemplate: litTok.type === "template", hasOptionsArg, unwrappedParens, isTypeOnly,
    });
    return true;
  };

  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    if (tok.type === "punct") {
      if (tok.value === "(") { parenDepth += 1; containerKinds.push("paren"); }
      else if (tok.value === ")") { parenDepth = Math.max(0, parenDepth - 1); if (containerKinds[containerKinds.length - 1] === "paren") containerKinds.pop(); }
      else if (tok.value === "{") { braceDepth += 1; containerKinds.push(tok.braceKind ?? "block"); }
      else if (tok.value === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        if (containerKinds.length > 0 && containerKinds[containerKinds.length - 1] !== "paren" && containerKinds[containerKinds.length - 1] !== "bracket") containerKinds.pop();
      } else if (tok.value === "[") { bracketDepth += 1; containerKinds.push("bracket"); }
      else if (tok.value === "]") { bracketDepth = Math.max(0, bracketDepth - 1); if (containerKinds[containerKinds.length - 1] === "bracket") containerKinds.pop(); }
      continue;
    }
    if (tok.type !== "ident") continue;
    const cookedWord = tok.cookedValue ?? tok.value;

    if (!tok.isPropertyAccess && tok.value === "import") {
      const next = tokens[t + 1];
      if (next?.type === "punct" && next.value === "(") {
        const closeIdx = findMatchingTokenDelim(tokens, t + 1, "(", ")");
        if (closeIdx < 0) { unresolvableDynamicCount += 1; continue; }
        const firstArgEnd = findTopLevelArgEnd(tokens, t + 2, closeIdx);
        const { token: litTok, unwrapped } = extractStaticLiteralArgToken(tokens, t + 2, firstArgEnd);
        const enclosing = containerKinds[containerKinds.length - 1] ?? null;
        if (litTok === null && (enclosing === "object" || enclosing === "class") && tokens[closeIdx + 1]?.type === "punct" && tokens[closeIdx + 1].value === "{") continue;
        if (!litTok || !pushSpec("dynamic", litTok, { hasOptionsArg: firstArgEnd < closeIdx, unwrappedParens: unwrapped })) unresolvableDynamicCount += 1;
        continue;
      }
      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        if (next?.type === "string") { pushSpec("side_effect", next); t += 1; continue; }
        let fromIdx = -1; let clauseBrace = 0;
        for (let k = t + 1; k < tokens.length; k += 1) {
          const cur = tokens[k];
          if (cur.type === "punct") {
            if (cur.value === "{") clauseBrace += 1;
            else if (cur.value === "}") { clauseBrace -= 1; if (clauseBrace < 0) break; }
            else if (cur.value === ";" && clauseBrace === 0) break;
            continue;
          }
          if (clauseBrace === 0 && cur.type === "ident" && !cur.isPropertyAccess && cur.value === "from" && tokens[k + 1]?.type === "string") { fromIdx = k; break; }
        }
        if (fromIdx > t) {
          const clause = tokens.slice(t + 1, fromIdx);
          const isTypeOnly = (clause.length >= 2 && clause[0]?.type === "ident" && clause[0].value === "type") || isAllTypeClauseTokens(clause);
          if (!isTypeOnly || includeTypeOnly) pushSpec("import_from", tokens[fromIdx + 1], { isTypeOnly });
          t = fromIdx + 1;
        }
      }
      continue;
    }

    if (!tok.isPropertyAccess && tok.value === "export" && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      let off = t + 1; let isTypeOnly = false;
      if (tokens[off]?.type === "ident" && tokens[off].value === "type" && tokens[off + 1]?.type === "punct" && (tokens[off + 1].value === "*" || tokens[off + 1].value === "{")) {
        isTypeOnly = true; off += 1;
      }
      const next = tokens[off];
      if (next?.type === "punct" && next.value === "*") {
        if (tokens[off + 1]?.type === "ident" && tokens[off + 1].value === "from" && tokens[off + 2]?.type === "string") {
          if (!isTypeOnly || includeTypeOnly) pushSpec("export_star", tokens[off + 2], { isTypeOnly });
          t = off + 2; continue;
        }
        if (tokens[off + 1]?.type === "ident" && tokens[off + 1].value === "as" && tokens[off + 3]?.type === "ident" && tokens[off + 3].value === "from" && tokens[off + 4]?.type === "string") {
          if (!isTypeOnly || includeTypeOnly) pushSpec("export_ns", tokens[off + 4], { isTypeOnly });
          t = off + 4; continue;
        }
      }
      if (next?.type === "punct" && next.value === "{") {
        const closeIdx = findMatchingTokenDelim(tokens, off, "{", "}");
        if (closeIdx > off && tokens[closeIdx + 1]?.type === "ident" && tokens[closeIdx + 1].value === "from" && tokens[closeIdx + 2]?.type === "string") {
          const clauseTypeOnly = isTypeOnly || isAllTypeClauseTokens(tokens.slice(off, closeIdx + 1));
          if (!clauseTypeOnly || includeTypeOnly) pushSpec("export_named_from", tokens[closeIdx + 2], { isTypeOnly: clauseTypeOnly });
          t = closeIdx + 2;
        }
      }
      continue;
    }

    if (includeRequire && cookedWord === "require") {
      let openIdx = t + 1;
      while (tokens[openIdx]?.type === "punct" && tokens[openIdx].value === ")") openIdx += 1;
      if (tokens[openIdx]?.type === "punct" && tokens[openIdx].value === "(") {
        const closeIdx = findMatchingTokenDelim(tokens, openIdx, "(", ")");
        if (closeIdx > openIdx) {
          const firstArgEnd = findTopLevelArgEnd(tokens, openIdx + 1, closeIdx);
          const { token: litTok, unwrapped } = extractStaticLiteralArgToken(tokens, openIdx + 1, firstArgEnd);
          if (litTok) pushSpec("require", litTok, { hasOptionsArg: firstArgEnd < closeIdx, unwrappedParens: unwrapped });
        }
      }
    }
  }
  return { specifiers, unresolvableDynamicCount, hasLexAnomaly };
}
