import { compactJsWhitespace, tokenizeJsTs } from "./audit/js-lexer.mjs";

const PURE_DELIMS = new Set(["(", ")", "[", "]", "{", "}", ";", ",", ":"]);
const LINE_BREAK_RE = /[\r\n\u2028\u2029]/;

function needsSpaceBetween(prev, cur) {
  const pt = prev.type;
  const ct = cur.type;
  const pv = prev.value;
  const cv = cur.value;

  if (pt === "template_head" || pt === "template_middle" || ct === "template_middle" || ct === "template_tail") {
    return false;
  }
  if (pt === "string" || pt === "template") {
    return ct === "ident" && (pv === '"use strict"' || pv === "'use strict'");
  }
  if (ct === "string") {
    return false;
  }
  if (ct === "template" || ct === "template_head") {
    return pt === "ident";
  }
  if (pt === "punct" && ct === "punct") {
    if (PURE_DELIMS.has(pv) || PURE_DELIMS.has(cv)) {
      return pv === "?" && cv === ".";
    }
    return true;
  }
  if (pt === "punct") {
    if (pv === "." && ct === "number") return true;
    if (pv === "/" && ct === "regex") return true;
    return false;
  }
  if (ct === "punct") {
    if (pt === "number" && cv.startsWith(".")) return true;
    return false;
  }
  return true;
}

export function compactCloudJs(src, { isDivisionAt = null, canParse = null } = {}) {
  const fallback = compactJsWhitespace(src, { isDivisionAt });
  if (!fallback) return fallback;
  const { tokens, hasLexAnomaly } = tokenizeJsTs(fallback, { isDivisionAt });
  if (hasLexAnomaly || tokens.length === 0) return fallback;

  let out = "";
  for (let i = 0; i < tokens.length; i += 1) {
    const cur = tokens[i];
    if (i > 0) {
      const prev = tokens[i - 1];
      const gap = fallback.slice(prev.end, cur.start);
      if (LINE_BREAK_RE.test(gap)) {
        out += "\n";
      } else if (gap.length > 0 && needsSpaceBetween(prev, cur)) {
        out += " ";
      }
    }
    out += cur.value;
  }
  const candidate = out ? `${out}\n` : "";
  if (!candidate || candidate.length >= fallback.length) return fallback;
  if (typeof canParse === "function" && !canParse(candidate)) return fallback;
  return candidate;
}
