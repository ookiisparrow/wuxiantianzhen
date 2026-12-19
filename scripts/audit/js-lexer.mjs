/**
 * Zero-dependency JS/TS lexer supporting line/block comments, single/double-quoted
 * strings, nested template literals (`...${...}...`), and regex literals (`/re/flags`).
 *
 * Used by audit guards (`ratchet.mjs`, `test-hygiene.mjs`, architecture guards) so regex
 * literals containing quotes or slash-star sequences never blind downstream scanners.
 */

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "yield",
  "await",
  "new",
  "else",
  "do",
  "export",
  "default",
]);

function isIdentStart(ch) {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_" || ch === "$";
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isDigit(ch) {
  return ch >= "0" && ch <= "9";
}

function blankPreservingNewlines(text) {
  return text.replace(/[^\n]/g, " ");
}

/**
 * Lexes JS/TS source into segments and produces clean views with exact line preservation:
 * - `codeNoComments`: comments replaced with spaces (strings/templates/regex preserved)
 * - `codeOnly`: comments, string bodies, template text bodies, and regex bodies blanked (preserving quotes/slashes/newlines)
 * - `comments`: array of `{ line, text, kind: "line" | "block" }`
 * - `templateBodies`: array of `{ startLine, raw }` for raw template-literal text chunks (useful for scanning in-page JS)
 */
function runJsLexer(src, { collectMetadata = true, buildCompact = false } = {}) {
  const n = src.length;
  let i = 0;
  let line = 1;
  let codeNoComments = "";
  let codeOnly = "";
  const comments = [];
  const templateBodies = [];
  let compact = "";
  let sawWs = false;
  let sawNewline = false;

  if (buildCompact && src.startsWith("#!")) {
    const nl = src.indexOf("\n");
    const end = nl === -1 ? n : nl + 1;
    compact += src.slice(0, end);
    if (collectMetadata) {
      codeNoComments += compact;
      codeOnly += compact;
    }
    i = end;
    if (nl !== -1) line += 1;
  }

  let regexAllowed = true;
  const templateExprStack = [];
  let braceDepth = 0;

  const flushCompactWs = () => {
    if (!buildCompact || (!sawWs && !sawNewline)) return;
    if (compact.length > 0) compact += sawNewline ? "\n" : " ";
    sawWs = false;
    sawNewline = false;
  };

  const setRegexAfterPunct = (ch, twoChar) => {
    if (twoChar === "++" || twoChar === "--") {
      regexAllowed = false;
      return;
    }
    if (twoChar === "=>") {
      regexAllowed = true;
      return;
    }
    if (ch === ")" || ch === "]") {
      regexAllowed = false;
      return;
    }
    if (ch === "}") {
      regexAllowed = true;
      return;
    }
    if ("([{:;,=!?&|+-*%^~<>".includes(ch)) {
      regexAllowed = true;
    }
  };

  const scanTemplateRest = () => {
    const tplStart = i;
    const tplStartLine = line;
    while (i < n) {
      const c = src[i];
      if (c === "\\" && i + 1 < n) {
        const esc = src.slice(i, i + 2);
        if (collectMetadata) {
          codeNoComments += esc;
          codeOnly += esc[1] === "\n" ? " \n" : "  ";
        }
        if (buildCompact) compact += esc;
        if (esc[1] === "\n") line += 1;
        i += 2;
        continue;
      }
      if (c === "$" && src[i + 1] === "{") {
        if (collectMetadata) {
          templateBodies.push({ startLine: tplStartLine, raw: src.slice(tplStart, i) });
          codeNoComments += "${";
          codeOnly += "${";
        }
        if (buildCompact) compact += "${";
        i += 2;
        templateExprStack.push(braceDepth);
        regexAllowed = true;
        return;
      }
      if (c === "`") {
        if (collectMetadata) {
          templateBodies.push({ startLine: tplStartLine, raw: src.slice(tplStart, i) });
          codeNoComments += "`";
          codeOnly += "`";
        }
        if (buildCompact) compact += "`";
        i += 1;
        regexAllowed = false;
        return;
      }
      if (collectMetadata) {
        codeNoComments += c;
        codeOnly += c === "\n" ? "\n" : " ";
      }
      if (buildCompact) compact += c;
      if (c === "\n") line += 1;
      i += 1;
    }
  };

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === "}" && templateExprStack.length > 0 && templateExprStack[templateExprStack.length - 1] === braceDepth) {
      templateExprStack.pop();
      flushCompactWs();
      if (collectMetadata) {
        codeNoComments += "}";
        codeOnly += "}";
      }
      if (buildCompact) compact += "}";
      i += 1;
      scanTemplateRest();
      continue;
    }

    if (ch === "/" && next === "/") {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      const text = src.slice(start, i);
      if (collectMetadata) {
        comments.push({ line: startLine, text, kind: "line" });
        const blank = blankPreservingNewlines(text);
        codeNoComments += blank;
        codeOnly += blank;
      }
      sawWs = true;
      continue;
    }

    if (ch === "/" && next === "*") {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") line += 1;
        i += 1;
      }
      if (i < n) i += 2;
      const text = src.slice(start, i);
      if (collectMetadata) {
        comments.push({ line: startLine, text, kind: "block" });
        const blank = blankPreservingNewlines(text);
        codeNoComments += blank;
        codeOnly += blank;
      }
      sawWs = true;
      if (text.includes("\n")) sawNewline = true;
      continue;
    }

    if (ch === "/" && regexAllowed) {
      const start = i;
      let j = i + 1;
      let inClass = false;
      let valid = false;
      while (j < n) {
        const c = src[j];
        if (c === "\n" || c === "\r") break;
        if (c === "\\" && j + 1 < n) {
          j += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          j += 1;
          while (j < n && /[a-z]/i.test(src[j])) j += 1;
          valid = true;
          break;
        }
        j += 1;
      }
      if (valid) {
        const rawRe = src.slice(start, j);
        flushCompactWs();
        if (collectMetadata) {
          codeNoComments += rawRe;
          codeOnly += `/${" ".repeat(Math.max(0, rawRe.length - 2))}/`;
        }
        if (buildCompact) compact += rawRe;
        i = j;
        regexAllowed = false;
        continue;
      }
    }

    if (ch === "'" || ch === '"') {
      const q = ch;
      const strStart = i;
      flushCompactWs();
      if (collectMetadata) {
        codeNoComments += q;
        codeOnly += q;
      }
      i += 1;
      while (i < n) {
        const c = src[i];
        if (c === "\\" && i + 1 < n) {
          const esc = src.slice(i, i + 2);
          if (collectMetadata) {
            codeNoComments += esc;
            codeOnly += esc[1] === "\n" ? " \n" : "  ";
          }
          if (esc[1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (collectMetadata) codeNoComments += c;
        if (c === q) {
          if (collectMetadata) codeOnly += q;
          i += 1;
          break;
        }
        if (collectMetadata) codeOnly += c === "\n" ? "\n" : " ";
        if (c === "\n") line += 1;
        i += 1;
      }
      if (buildCompact) compact += src.slice(strStart, i);
      regexAllowed = false;
      continue;
    }

    if (ch === "`") {
      flushCompactWs();
      if (collectMetadata) {
        codeNoComments += "`";
        codeOnly += "`";
      }
      if (buildCompact) compact += "`";
      i += 1;
      scanTemplateRest();
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (ch === "\n") {
        line += 1;
        sawNewline = true;
      }
      sawWs = true;
      if (collectMetadata) {
        codeNoComments += ch;
        codeOnly += ch;
      }
      i += 1;
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < n && isIdentPart(src[i])) i += 1;
      const word = src.slice(start, i);
      flushCompactWs();
      if (collectMetadata) {
        codeNoComments += word;
        codeOnly += word;
      }
      if (buildCompact) compact += word;
      regexAllowed = REGEX_PREV_KEYWORDS.has(word);
      continue;
    }

    if (isDigit(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[0-9a-fA-FxXoObBn_.]/.test(src[i])) i += 1;
      const num = src.slice(start, i);
      flushCompactWs();
      if (collectMetadata) {
        codeNoComments += num;
        codeOnly += num;
      }
      if (buildCompact) compact += num;
      regexAllowed = false;
      continue;
    }

    flushCompactWs();
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);

    const twoChar = src.slice(i, i + 2);
    if (twoChar === "=>" || twoChar === "++" || twoChar === "--") {
      if (collectMetadata) {
        codeNoComments += twoChar;
        codeOnly += twoChar;
      }
      if (buildCompact) compact += twoChar;
      setRegexAfterPunct(ch, twoChar);
      i += 2;
      continue;
    }

    if (collectMetadata) {
      codeNoComments += ch;
      codeOnly += ch;
    }
    if (buildCompact) compact += ch;
    setRegexAfterPunct(ch, "");
    i += 1;
  }

  return { codeNoComments, codeOnly, comments, templateBodies, compact };
}

export function lexJsTs(src) {
  const { codeNoComments, codeOnly, comments, templateBodies } = runJsLexer(src, {
    collectMetadata: true,
    buildCompact: false,
  });
  return { codeNoComments, codeOnly, comments, templateBodies };
}

export function compactJsWhitespace(src) {
  const { compact } = runJsLexer(src, { collectMetadata: false, buildCompact: true });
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
      if (depth === 0) {
        return {
          bodyCodeOnly: codeOnly.slice(openIdx + 1, i),
          bodyRaw: rawAligned.slice(openIdx + 1, i),
          endIdx: i,
        };
      }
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
