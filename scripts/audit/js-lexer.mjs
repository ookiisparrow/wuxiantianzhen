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
export function lexJsTs(src) {
  const n = src.length;
  let i = 0;
  let line = 1;
  let codeNoComments = "";
  let codeOnly = "";
  const comments = [];
  const templateBodies = [];

  // Track whether `/` at current position starts a regex literal (vs division operator)
  let regexAllowed = true;
  // Stack of `{ braceDepth }` for `${ ... }` expressions inside template literals
  const templateExprStack = [];
  let braceDepth = 0;

  // Helper to update `regexAllowed` after punctuation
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
      // After `}` regex is usually allowed (end of block/statement); division after object literal is rare
      regexAllowed = true;
      return;
    }
    // Operators and delimiters that precede an expression allow a regex literal
    if ("([{:;,=!?&|+-*%^~<>".includes(ch)) {
      regexAllowed = true;
    }
  };

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    // Resume template literal after closing `}` of `${...}`
    if (ch === "}" && templateExprStack.length > 0 && templateExprStack[templateExprStack.length - 1] === braceDepth) {
      templateExprStack.pop();
      codeNoComments += "}";
      codeOnly += "}";
      i += 1;
      // Continue scanning the rest of the template literal
      const tplStart = i;
      const tplStartLine = line;
      while (i < n) {
        const c = src[i];
        if (c === "\\" && i + 1 < n) {
          const esc = src.slice(i, i + 2);
          codeNoComments += esc;
          codeOnly += esc[1] === "\n" ? " \n" : "  ";
          if (esc[1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (c === "$" && src[i + 1] === "{") {
          templateBodies.push({ startLine: tplStartLine, raw: src.slice(tplStart, i) });
          codeNoComments += "${";
          codeOnly += "${";
          i += 2;
          templateExprStack.push(braceDepth);
          regexAllowed = true;
          break;
        }
        if (c === "`") {
          templateBodies.push({ startLine: tplStartLine, raw: src.slice(tplStart, i) });
          codeNoComments += "`";
          codeOnly += "`";
          i += 1;
          regexAllowed = false;
          break;
        }
        codeNoComments += c;
        codeOnly += c === "\n" ? "\n" : " ";
        if (c === "\n") line += 1;
        i += 1;
      }
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      const text = src.slice(start, i);
      comments.push({ line: startLine, text, kind: "line" });
      const blank = blankPreservingNewlines(text);
      codeNoComments += blank;
      codeOnly += blank;
      continue;
    }

    // Block comment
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
      comments.push({ line: startLine, text, kind: "block" });
      const blank = blankPreservingNewlines(text);
      codeNoComments += blank;
      codeOnly += blank;
      continue;
    }

    // Regex literal (when `/` starts a regex rather than division)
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
        codeNoComments += rawRe;
        codeOnly += `/${" ".repeat(Math.max(0, rawRe.length - 2))}/`;
        i = j;
        regexAllowed = false;
        continue;
      }
    }

    // Single or double-quoted string
    if (ch === "'" || ch === '"') {
      const q = ch;
      codeNoComments += q;
      codeOnly += q;
      i += 1;
      while (i < n) {
        const c = src[i];
        if (c === "\\" && i + 1 < n) {
          const esc = src.slice(i, i + 2);
          codeNoComments += esc;
          codeOnly += esc[1] === "\n" ? " \n" : "  ";
          if (esc[1] === "\n") line += 1;
          i += 2;
          continue;
        }
        codeNoComments += c;
        if (c === q) {
          codeOnly += q;
          i += 1;
          break;
        }
        codeOnly += c === "\n" ? "\n" : " ";
        if (c === "\n") line += 1;
        i += 1;
      }
      regexAllowed = false;
      continue;
    }

    // Template literal
    if (ch === "`") {
      codeNoComments += "`";
      codeOnly += "`";
      i += 1;
      const tplStart = i;
      const tplStartLine = line;
      while (i < n) {
        const c = src[i];
        if (c === "\\" && i + 1 < n) {
          const esc = src.slice(i, i + 2);
          codeNoComments += esc;
          codeOnly += esc[1] === "\n" ? " \n" : "  ";
          if (esc[1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (c === "$" && src[i + 1] === "{") {
          templateBodies.push({ startLine: tplStartLine, raw: src.slice(tplStart, i) });
          codeNoComments += "${";
          codeOnly += "${";
          i += 2;
          templateExprStack.push(braceDepth);
          regexAllowed = true;
          break;
        }
        if (c === "`") {
          templateBodies.push({ startLine: tplStartLine, raw: src.slice(tplStart, i) });
          codeNoComments += "`";
          codeOnly += "`";
          i += 1;
          regexAllowed = false;
          break;
        }
        codeNoComments += c;
        codeOnly += c === "\n" ? "\n" : " ";
        if (c === "\n") line += 1;
        i += 1;
      }
      continue;
    }

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (ch === "\n") line += 1;
      codeNoComments += ch;
      codeOnly += ch;
      i += 1;
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < n && isIdentPart(src[i])) i += 1;
      const word = src.slice(start, i);
      codeNoComments += word;
      codeOnly += word;
      regexAllowed = REGEX_PREV_KEYWORDS.has(word);
      continue;
    }

    // Number literal
    if (isDigit(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[0-9a-fA-FxXoObBn_.]/.test(src[i])) i += 1;
      const num = src.slice(start, i);
      codeNoComments += num;
      codeOnly += num;
      regexAllowed = false;
      continue;
    }

    // Braces & punctuation
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);

    const twoChar = src.slice(i, i + 2);
    if (twoChar === "=>" || twoChar === "++" || twoChar === "--") {
      codeNoComments += twoChar;
      codeOnly += twoChar;
      setRegexAfterPunct(ch, twoChar);
      i += 2;
      continue;
    }

    codeNoComments += ch;
    codeOnly += ch;
    setRegexAfterPunct(ch, "");
    i += 1;
  }

  return { codeNoComments, codeOnly, comments, templateBodies };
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
