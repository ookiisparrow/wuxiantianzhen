#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { builtinModules, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { compactJsWhitespace, tokenizeJsTs } from "./audit/js-lexer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "dist/cloud/wxtz-api");
const METHOD_DEF_PREV_WORDS = new Set(["async", "static", "get", "set"]);
const METHOD_DEF_PREV_PUNCTS = new Set(["{", ",", ";", "}", "*"]);
const LOCAL_EXPORT_START_WORDS = new Set(["default", "const", "let", "var", "function", "async", "class"]);
const STATEMENT_START_WORDS = new Set([
  "import",
  "export",
  "const",
  "let",
  "var",
  "function",
  "class",
  "if",
  "for",
  "while",
  "do",
  "switch",
  "try",
  "return",
  "throw",
  "break",
  "continue",
  "debugger",
]);

function stripSpecifierQueryHash(spec) {
  return spec.replace(/[?#][\s\S]*$/, "");
}

function decodeStaticModuleToken(tok, { allowTemplate = false } = {}) {
  if (!tok) return null;
  if (tok.type !== "string" && !(allowTemplate && tok.type === "template")) return null;
  if (tok.value.length < 2) return null;
  const rawSpec = tok.value.slice(1, -1);
  if (
    rawSpec.includes("\\") ||
    rawSpec.includes("\n") ||
    rawSpec.includes("\r") ||
    (tok.type === "template" && rawSpec.includes("${"))
  ) {
    return null;
  }
  return {
    rawSpec,
    cleanSpec: stripSpecifierQueryHash(rawSpec),
    isTemplate: tok.type === "template",
  };
}

function extractRawSpecifierCandidate(tok, { allowTemplate = false } = {}) {
  if (!tok || tok.value.length < 2) return null;
  if (tok.type !== "string" && !(allowTemplate && tok.type === "template")) return null;
  const rawSpec = tok.value.slice(1, -1);
  if (tok.type === "template" && rawSpec.includes("${")) return null;
  return {
    rawSpec,
    cleanSpec: stripSpecifierQueryHash(rawSpec),
    hasEscape: rawSpec.includes("\\") || rawSpec.includes("\n") || rawSpec.includes("\r"),
  };
}

function findMatchingDelim(tokens, openIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== "punct") continue;
    if (tok.value === openVal) depth += 1;
    else if (tok.value === closeVal) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseBraceSpecifierList(innerTokens, { pickExported = false } = {}) {
  const names = [];
  let i = 0;
  while (i < innerTokens.length) {
    const first = innerTokens[i];
    if (first.type !== "ident" || first.hasUnicodeEscape) return null;
    const second = innerTokens[i + 1];
    if (!second) {
      names.push(first.value);
      i += 1;
      break;
    }
    if (second.type === "punct" && second.value === ",") {
      names.push(first.value);
      i += 2;
      continue;
    }
    if (second.type === "ident" && second.value === "as") {
      const third = innerTokens[i + 2];
      if (!third || third.type !== "ident" || third.hasUnicodeEscape) return null;
      names.push(pickExported ? third.value : first.value);
      const fourth = innerTokens[i + 3];
      if (!fourth) {
        i += 3;
        break;
      }
      if (fourth.type === "punct" && fourth.value === ",") {
        i += 4;
        continue;
      }
      return null;
    }
    return null;
  }
  return names;
}

function isValidNamedSpecifierListSyntax(innerTokens) {
  let i = 0;
  while (i < innerTokens.length) {
    const first = innerTokens[i];
    if (first.type !== "ident" && first.type !== "string") return false;
    const second = innerTokens[i + 1];
    if (!second) return first.type === "ident";
    if (second.type === "punct" && second.value === ",") {
      if (first.type !== "ident") return false;
      i += 2;
      continue;
    }
    if (second.type === "ident" && second.value === "as") {
      const third = innerTokens[i + 2];
      if (!third || third.type !== "ident") return false;
      const fourth = innerTokens[i + 3];
      if (!fourth) return true;
      if (fourth.type === "punct" && fourth.value === ",") {
        i += 4;
        continue;
      }
      return false;
    }
    return false;
  }
  return true;
}

function validateImportClause(clauseTokens) {
  if (clauseTokens.length === 0) return { valid: false, namedBindings: null };
  if (clauseTokens.length === 1 && clauseTokens[0].type === "ident") {
    return { valid: true, namedBindings: null };
  }
  if (
    clauseTokens.length === 3 &&
    clauseTokens[0].type === "punct" &&
    clauseTokens[0].value === "*" &&
    clauseTokens[1].type === "ident" &&
    clauseTokens[1].value === "as" &&
    clauseTokens[2].type === "ident"
  ) {
    return { valid: true, namedBindings: null };
  }
  if (
    clauseTokens[0].type === "punct" &&
    clauseTokens[0].value === "{" &&
    clauseTokens[clauseTokens.length - 1].type === "punct" &&
    clauseTokens[clauseTokens.length - 1].value === "}"
  ) {
    const closeIdx = findMatchingDelim(clauseTokens, 0, "{", "}");
    if (closeIdx !== clauseTokens.length - 1) return { valid: false, namedBindings: null };
    const inner = clauseTokens.slice(1, -1);
    if (!isValidNamedSpecifierListSyntax(inner)) return { valid: false, namedBindings: null };
    return { valid: true, namedBindings: parseBraceSpecifierList(inner, { pickExported: false }) };
  }
  if (
    clauseTokens[0].type === "ident" &&
    clauseTokens[1]?.type === "punct" &&
    clauseTokens[1].value === ","
  ) {
    const rest = clauseTokens.slice(2);
    if (
      rest.length === 3 &&
      rest[0].type === "punct" &&
      rest[0].value === "*" &&
      rest[1].type === "ident" &&
      rest[1].value === "as" &&
      rest[2].type === "ident"
    ) {
      return { valid: true, namedBindings: null };
    }
    if (
      rest.length >= 2 &&
      rest[0].type === "punct" &&
      rest[0].value === "{" &&
      rest[rest.length - 1].type === "punct" &&
      rest[rest.length - 1].value === "}" &&
      findMatchingDelim(rest, 0, "{", "}") === rest.length - 1 &&
      isValidNamedSpecifierListSyntax(rest.slice(1, -1))
    ) {
      return { valid: true, namedBindings: null };
    }
  }
  return { valid: false, namedBindings: null };
}

function hasImportAttributesToken(tok) {
  return Boolean(
    tok &&
      tok.type === "ident" &&
      !tok.isPropertyAccess &&
      (tok.value === "with" || tok.value === "assert"),
  );
}

function isObjectOrClassMethodNamedImport(tokens, importIdx, closeParenIdx, enclosingKind) {
  if (enclosingKind !== "object" && enclosingKind !== "class") return false;
  if (tokens[closeParenIdx + 1]?.type !== "punct" || tokens[closeParenIdx + 1].value !== "{") {
    return false;
  }
  if (closeParenIdx > importIdx + 2) {
    const firstArg = tokens[importIdx + 2];
    if (firstArg?.type === "string" || firstArg?.type === "template" || firstArg?.type === "template_head") {
      return false;
    }
  }
  const prev = tokens[importIdx - 1];
  if (!prev) return false;
  if (prev.type === "punct" && METHOD_DEF_PREV_PUNCTS.has(prev.value)) return true;
  if (prev.type === "ident" && !prev.isPropertyAccess && METHOD_DEF_PREV_WORDS.has(prev.value)) {
    return true;
  }
  return false;
}

function scanModuleImports(src) {
  const { tokens, hasLexAnomaly } = tokenizeJsTs(src);
  const imports = [];
  const specifierCandidates = [];
  let unresolvable = hasLexAnomaly;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  const containerKinds = [];

  const recordCandidate = (tok, opts) => {
    const cand = extractRawSpecifierCandidate(tok, opts);
    if (cand) specifierCandidates.push(cand);
  };

  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    if (tok.type === "punct") {
      if (tok.value === "(") {
        parenDepth += 1;
        containerKinds.push("paren");
      } else if (tok.value === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
        if (containerKinds[containerKinds.length - 1] === "paren") containerKinds.pop();
      } else if (tok.value === "{") {
        braceDepth += 1;
        containerKinds.push(tok.braceKind ?? "block");
      } else if (tok.value === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        if (containerKinds.length > 0 && containerKinds[containerKinds.length - 1] !== "paren" && containerKinds[containerKinds.length - 1] !== "bracket") {
          containerKinds.pop();
        }
      } else if (tok.value === "[") {
        bracketDepth += 1;
        containerKinds.push("bracket");
      } else if (tok.value === "]") {
        bracketDepth = Math.max(0, bracketDepth - 1);
        if (containerKinds[containerKinds.length - 1] === "bracket") containerKinds.pop();
      }
      continue;
    }

    if (tok.type !== "ident" || tok.isPropertyAccess) continue;

    if (tok.value === "import") {
      const next = tokens[t + 1];
      if (next?.type === "punct" && next.value === ".") {
        const prop = tokens[t + 2];
        if (!prop || prop.type !== "ident" || prop.value !== "meta") {
          unresolvable = true;
        } else if (
          tokens[t + 3]?.type === "punct" &&
          tokens[t + 3].value === "." &&
          tokens[t + 4]?.type === "ident" &&
          tokens[t + 4].value === "resolve"
        ) {
          unresolvable = true;
        }
        continue;
      }

      if (next?.type === "punct" && next.value === "(") {
        const closeIdx = findMatchingDelim(tokens, t + 1, "(", ")");
        if (closeIdx < 0) {
          unresolvable = true;
          continue;
        }
        if (isObjectOrClassMethodNamedImport(tokens, t, closeIdx, containerKinds[containerKinds.length - 1] ?? null)) {
          continue;
        }
        let nestedParen = 0;
        let nestedBrace = 0;
        let nestedBracket = 0;
        let commaIdx = -1;
        for (let k = t + 2; k < closeIdx; k += 1) {
          const inner = tokens[k];
          if (inner.type !== "punct") continue;
          if (inner.value === "(") nestedParen += 1;
          else if (inner.value === ")") nestedParen -= 1;
          else if (inner.value === "{") nestedBrace += 1;
          else if (inner.value === "}") nestedBrace -= 1;
          else if (inner.value === "[") nestedBracket += 1;
          else if (inner.value === "]") nestedBracket -= 1;
          else if (inner.value === "," && nestedParen === 0 && nestedBrace === 0 && nestedBracket === 0) {
            commaIdx = k;
            break;
          }
        }
        const firstArgEnd = commaIdx >= 0 ? commaIdx : closeIdx;
        if (firstArgEnd - (t + 2) !== 1) {
          unresolvable = true;
          continue;
        }
        recordCandidate(tokens[t + 2], { allowTemplate: true });
        const decoded = decodeStaticModuleToken(tokens[t + 2], { allowTemplate: true });
        if (!decoded) {
          unresolvable = true;
          continue;
        }
        imports.push({
          kind: "dynamic",
          rawSpec: decoded.rawSpec,
          cleanSpec: decoded.cleanSpec,
          namedBindings: null,
        });
        continue;
      }

      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        if (next?.type === "string") {
          recordCandidate(next);
          const decoded = decodeStaticModuleToken(next);
          if (!decoded || hasImportAttributesToken(tokens[t + 2])) {
            unresolvable = true;
          } else {
            imports.push({
              kind: "side_effect",
              rawSpec: decoded.rawSpec,
              cleanSpec: decoded.cleanSpec,
              namedBindings: null,
            });
          }
          t += 1;
          continue;
        }

        let fromIdx = -1;
        let clauseBrace = 0;
        for (let k = t + 1; k < tokens.length; k += 1) {
          const cur = tokens[k];
          if (cur.type === "punct") {
            if (cur.value === "{") clauseBrace += 1;
            else if (cur.value === "}") {
              clauseBrace -= 1;
              if (clauseBrace < 0) break;
            } else if (cur.value === ";" && clauseBrace === 0) {
              break;
            }
            continue;
          }
          if (
            clauseBrace === 0 &&
            cur.type === "ident" &&
            cur.value === "from" &&
            tokens[k + 1]?.type === "string"
          ) {
            fromIdx = k;
            break;
          }
        }

        if (fromIdx < 0 || tokens[fromIdx + 1]?.type !== "string") {
          unresolvable = true;
          continue;
        }
        recordCandidate(tokens[fromIdx + 1]);
        const clause = validateImportClause(tokens.slice(t + 1, fromIdx));
        const decoded = decodeStaticModuleToken(tokens[fromIdx + 1]);
        if (!clause.valid || !decoded || hasImportAttributesToken(tokens[fromIdx + 2])) {
          unresolvable = true;
        } else {
          imports.push({
            kind: "import_from",
            rawSpec: decoded.rawSpec,
            cleanSpec: decoded.cleanSpec,
            namedBindings: clause.namedBindings,
          });
        }
        t = fromIdx + 1;
      }
      continue;
    }

    if (tok.value === "export" && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      const next = tokens[t + 1];
      if (!next) {
        unresolvable = true;
        continue;
      }
      if (next.type === "punct" && next.value === "*") {
        if (
          tokens[t + 2]?.type === "ident" &&
          tokens[t + 2].value === "from" &&
          tokens[t + 3]?.type === "string"
        ) {
          recordCandidate(tokens[t + 3]);
          const decoded = decodeStaticModuleToken(tokens[t + 3]);
          if (!decoded || hasImportAttributesToken(tokens[t + 4])) {
            unresolvable = true;
          } else {
            imports.push({
              kind: "export_star",
              rawSpec: decoded.rawSpec,
              cleanSpec: decoded.cleanSpec,
              namedBindings: null,
            });
          }
          t += 3;
          continue;
        }
        if (
          tokens[t + 2]?.type === "ident" &&
          tokens[t + 2].value === "as" &&
          (tokens[t + 3]?.type === "ident" || tokens[t + 3]?.type === "string") &&
          tokens[t + 4]?.type === "ident" &&
          tokens[t + 4].value === "from" &&
          tokens[t + 5]?.type === "string"
        ) {
          recordCandidate(tokens[t + 5]);
          const decoded = decodeStaticModuleToken(tokens[t + 5]);
          if (!decoded || hasImportAttributesToken(tokens[t + 6])) {
            unresolvable = true;
          } else {
            imports.push({
              kind: "export_ns",
              rawSpec: decoded.rawSpec,
              cleanSpec: decoded.cleanSpec,
              namedBindings: null,
            });
          }
          t += 5;
          continue;
        }
        unresolvable = true;
        continue;
      }

      if (next.type === "punct" && next.value === "{") {
        const closeIdx = findMatchingDelim(tokens, t + 1, "{", "}");
        if (closeIdx < 0) {
          unresolvable = true;
          continue;
        }
        if (tokens[closeIdx + 1]?.type === "ident" && tokens[closeIdx + 1].value === "from") {
          const specTok = tokens[closeIdx + 2];
          recordCandidate(specTok);
          const decoded = decodeStaticModuleToken(specTok);
          if (!decoded || hasImportAttributesToken(tokens[closeIdx + 3])) {
            unresolvable = true;
          } else {
            const namedBindings = parseBraceSpecifierList(tokens.slice(t + 2, closeIdx), {
              pickExported: false,
            });
            imports.push({
              kind: "export_named_from",
              rawSpec: decoded.rawSpec,
              cleanSpec: decoded.cleanSpec,
              namedBindings,
            });
          }
          t = specTok ? closeIdx + 2 : closeIdx + 1;
        } else {
          t = closeIdx;
        }
        continue;
      }

      if (!(next.type === "ident" && LOCAL_EXPORT_START_WORDS.has(next.value))) {
        unresolvable = true;
      }
    }
  }

  return { imports, specifierCandidates, unresolvable };
}

function walkSourceTs(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "__tests__" || ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkSourceTs(full, out);
    else if (ent.isFile() && ent.name.endsWith(".ts") && !ent.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function rewriteImports(jsCode, depthFromOutRoot) {
  const sharedPrefix = depthFromOutRoot === 0 ? "./shared/index.mjs" : `${"../".repeat(depthFromOutRoot)}shared/index.mjs`;
  return jsCode
    .replace(/^[ \t]+$/gm, "")
    .replace(/(from\s+["'])@wxtz\/shared(["'])/g, `$1${sharedPrefix}$2`)
    .replace(/(import\s*\(\s*["'])@wxtz\/shared(["']\s*\))/g, `$1${sharedPrefix}$2`)
    .replace(/(from\s+["'](?:\.\.?\/[^"']+))\.ts(["'])/g, "$1.mjs$2")
    .replace(/(^\s*import\s+["'](?:\.\.?\/[^"']+))\.ts(["'])/gm, "$1.mjs$2")
    .replace(/(import\s*\(\s*["'](?:\.\.?\/[^"']+))\.ts(["']\s*\))/g, "$1.mjs$2");
}

function compileTree(srcDir, outDir, outSubdir) {
  for (const absTs of walkSourceTs(srcDir)) {
    const dest = path.join(outDir, outSubdir, path.relative(srcDir, absTs).replace(/\.ts$/, ".mjs"));
    const relFromOutRoot = path.relative(outDir, path.dirname(dest));
    const depth = relFromOutRoot === "" ? 0 : relFromOutRoot.split(path.sep).length;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, compactJsWhitespace(rewriteImports(stripTypeScriptTypes(fs.readFileSync(absTs, "utf8"), { mode: "strip" }), depth)), "utf8");
  }
}

function walkMjsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkMjsFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith(".mjs")) out.push(full);
  }
  return out;
}

function collectReachableMjs(outDir, entryFile, scanCache = new Map()) {
  const reachable = new Set();
  const queue = [path.resolve(entryFile)];
  while (queue.length > 0) {
    const cur = queue.pop();
    if (reachable.has(cur) || !fs.existsSync(cur)) continue;
    reachable.add(cur);
    let scan = scanCache.get(cur);
    if (!scan) {
      scan = scanModuleImports(fs.readFileSync(cur, "utf8"));
      scanCache.set(cur, scan);
    }
    for (const imp of scan.imports) {
      if (!imp.cleanSpec.startsWith(".")) continue;
      const target = path.resolve(path.dirname(cur), imp.cleanSpec);
      if (fs.existsSync(target) && fs.statSync(target).isFile() && !reachable.has(target)) {
        queue.push(target);
      }
    }
  }
  return reachable;
}

function collectVarDeclarationExports(tokens, startIdx, names) {
  let i = startIdx;
  while (i < tokens.length) {
    const idTok = tokens[i];
    if (!idTok || idTok.type !== "ident" || idTok.hasUnicodeEscape) return { ok: false, nextIdx: i };
    names.add(idTok.value);
    i += 1;
    let p = 0;
    let b = 0;
    let k = 0;
    while (i < tokens.length) {
      const cur = tokens[i];
      if (cur.type === "punct") {
        if (cur.value === "(") p += 1;
        else if (cur.value === ")") p -= 1;
        else if (cur.value === "{") b += 1;
        else if (cur.value === "}") b -= 1;
        else if (cur.value === "[") k += 1;
        else if (cur.value === "]") k -= 1;
        else if (p === 0 && b === 0 && k === 0 && cur.value === ";") {
          return { ok: true, nextIdx: i };
        } else if (p === 0 && b === 0 && k === 0 && cur.value === ",") {
          i += 1;
          break;
        }
        i += 1;
        continue;
      }
      if (
        p === 0 &&
        b === 0 &&
        k === 0 &&
        cur.afterNewline &&
        cur.type === "ident" &&
        !cur.isPropertyAccess &&
        STATEMENT_START_WORDS.has(cur.value)
      ) {
        return { ok: true, nextIdx: i - 1 };
      }
      i += 1;
    }
    if (i >= tokens.length) return { ok: true, nextIdx: tokens.length - 1 };
  }
  return { ok: true, nextIdx: i - 1 };
}

function parseDirectModuleExports(absFile, directCache) {
  if (directCache.has(absFile)) return directCache.get(absFile);
  if (!fs.existsSync(absFile)) {
    directCache.set(absFile, null);
    return null;
  }
  const { tokens, hasLexAnomaly } = tokenizeJsTs(fs.readFileSync(absFile, "utf8"));
  if (hasLexAnomaly) {
    directCache.set(absFile, null);
    return null;
  }

  const directNames = new Set();
  const starTargets = [];
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    if (tok.type === "punct") {
      if (tok.value === "(") parenDepth += 1;
      else if (tok.value === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (tok.value === "{") braceDepth += 1;
      else if (tok.value === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (tok.value === "[") bracketDepth += 1;
      else if (tok.value === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (
      tok.type !== "ident" ||
      tok.isPropertyAccess ||
      tok.value !== "export" ||
      parenDepth !== 0 ||
      braceDepth !== 0 ||
      bracketDepth !== 0
    ) {
      continue;
    }

    const next = tokens[t + 1];
    if (!next) {
      directCache.set(absFile, null);
      return null;
    }
    if (next.type === "ident" && next.value === "default") {
      directNames.add("default");
      continue;
    }
    if (next.type === "ident" && (next.value === "const" || next.value === "let" || next.value === "var")) {
      const varRes = collectVarDeclarationExports(tokens, t + 2, directNames);
      if (!varRes.ok) {
        directCache.set(absFile, null);
        return null;
      }
      t = varRes.nextIdx;
      continue;
    }
    if (next.type === "ident" && next.value === "class") {
      const nameTok = tokens[t + 2];
      if (nameTok?.type !== "ident" || nameTok.hasUnicodeEscape) {
        directCache.set(absFile, null);
        return null;
      }
      directNames.add(nameTok.value);
      continue;
    }
    if (
      next.type === "ident" &&
      (next.value === "function" || (next.value === "async" && tokens[t + 2]?.value === "function"))
    ) {
      let fnIdx = next.value === "async" ? t + 3 : t + 2;
      if (tokens[fnIdx]?.type === "punct" && tokens[fnIdx].value === "*") fnIdx += 1;
      const nameTok = tokens[fnIdx];
      if (nameTok?.type !== "ident" || nameTok.hasUnicodeEscape) {
        directCache.set(absFile, null);
        return null;
      }
      directNames.add(nameTok.value);
      continue;
    }
    if (next.type === "punct" && next.value === "{") {
      const closeIdx = findMatchingDelim(tokens, t + 1, "{", "}");
      if (closeIdx < 0) {
        directCache.set(absFile, null);
        return null;
      }
      const exported = parseBraceSpecifierList(tokens.slice(t + 2, closeIdx), { pickExported: true });
      if (!exported) {
        directCache.set(absFile, null);
        return null;
      }
      for (const sym of exported) directNames.add(sym);
      t = closeIdx;
      continue;
    }
    if (next.type === "punct" && next.value === "*") {
      if (
        tokens[t + 2]?.type === "ident" &&
        tokens[t + 2].value === "as" &&
        tokens[t + 3]?.type === "ident" &&
        !tokens[t + 3].hasUnicodeEscape &&
        tokens[t + 4]?.type === "ident" &&
        tokens[t + 4].value === "from" &&
        tokens[t + 5]?.type === "string"
      ) {
        if (!decodeStaticModuleToken(tokens[t + 5])) {
          directCache.set(absFile, null);
          return null;
        }
        directNames.add(tokens[t + 3].value);
        t += 5;
        continue;
      }
      if (
        tokens[t + 2]?.type === "ident" &&
        tokens[t + 2].value === "from" &&
        tokens[t + 3]?.type === "string"
      ) {
        const decoded = decodeStaticModuleToken(tokens[t + 3]);
        if (!decoded || !decoded.cleanSpec.startsWith(".")) {
          directCache.set(absFile, null);
          return null;
        }
        starTargets.push(path.resolve(path.dirname(absFile), decoded.cleanSpec));
        t += 3;
        continue;
      }
      directCache.set(absFile, null);
      return null;
    }

    directCache.set(absFile, null);
    return null;
  }

  const parsed = { directNames, starTargets };
  directCache.set(absFile, parsed);
  return parsed;
}

function collectExportedSymbols(filePath, directCache = new Map()) {
  const names = new Set();
  const seen = new Set();
  const queue = [path.resolve(filePath)];
  while (queue.length > 0) {
    const cur = queue.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    const direct = parseDirectModuleExports(cur, directCache);
    if (direct === null) return null;
    for (const sym of direct.directNames) names.add(sym);
    for (const target of direct.starTargets) {
      if (!seen.has(target)) queue.push(target);
    }
  }
  return names;
}

export function collectBarrelNamedImports(outDir, reachableFiles, scanCache = new Map()) {
  const sharedIndexAbs = path.resolve(outDir, "shared/index.mjs");
  const cloudContractsAbs = path.resolve(outDir, "shared/contracts/cloudContracts.mjs");
  const barrelTargets = new Set([sharedIndexAbs, cloudContractsAbs]);
  const imported = new Set();

  for (const file of reachableFiles) {
    const absFile = path.resolve(file);
    let scan = scanCache.get(absFile);
    if (!scan) {
      scan = scanModuleImports(fs.readFileSync(absFile, "utf8"));
      scanCache.set(absFile, scan);
    }
    if (scan.unresolvable) return null;

    for (const imp of scan.imports) {
      if (!imp.cleanSpec.startsWith(".")) continue;
      const targetAbs = path.resolve(path.dirname(absFile), imp.cleanSpec);
      if (!barrelTargets.has(targetAbs)) continue;
      if (imp.cleanSpec !== imp.rawSpec) return null;

      if (imp.kind === "export_star" && absFile === sharedIndexAbs && targetAbs === cloudContractsAbs) {
        continue;
      }
      if ((imp.kind === "import_from" || imp.kind === "export_named_from") && imp.namedBindings !== null) {
        for (const name of imp.namedBindings) imported.add(name);
        continue;
      }
      return null;
    }
  }
  return imported;
}

function pruneBarrelStarExports(barrelPath, neededSymbols, exportCache) {
  if (!fs.existsSync(barrelPath)) return;
  const src = fs.readFileSync(barrelPath, "utf8");
  const lines = src.split("\n");
  const kept = [];
  for (const line of lines) {
    const m = line.match(/^\s*export\s*\*\s*from\s*["'](\.\.?\/[^"']+)["']\s*;?\s*$/);
    if (!m) {
      kept.push(line);
      continue;
    }
    const target = path.resolve(path.dirname(barrelPath), m[1]);
    const syms = collectExportedSymbols(target, exportCache);
    if (syms === null) {
      kept.push(line);
      continue;
    }
    let used = false;
    for (const s of syms) {
      if (neededSymbols.has(s)) {
        used = true;
        break;
      }
    }
    if (used) kept.push(line);
  }
  const next = kept.join("\n");
  if (next !== src) fs.writeFileSync(barrelPath, next, "utf8");
}

function removeEmptyDirs(dir, rootDir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const sub = path.join(dir, ent.name);
    removeEmptyDirs(sub, rootDir);
    if (sub !== rootDir && fs.readdirSync(sub).length === 0) fs.rmdirSync(sub);
  }
}

export function pruneUnreachableCloudModules(outDir, entryFile) {
  const scanCache = new Map();
  const initialReachable = collectReachableMjs(outDir, entryFile, scanCache);
  for (const file of initialReachable) {
    if (scanCache.get(file)?.unresolvable) return [];
  }
  const sharedNamed = collectBarrelNamedImports(outDir, initialReachable, scanCache);
  if (sharedNamed !== null) {
    const exportCache = new Map();
    const sharedIdxPath = path.join(outDir, "shared/index.mjs");
    const contractsIdxPath = path.join(outDir, "shared/contracts/cloudContracts.mjs");
    pruneBarrelStarExports(sharedIdxPath, sharedNamed, exportCache);
    pruneBarrelStarExports(contractsIdxPath, sharedNamed, exportCache);
    scanCache.delete(path.resolve(sharedIdxPath));
    scanCache.delete(path.resolve(contractsIdxPath));
  }
  const finalReachable = collectReachableMjs(outDir, entryFile, scanCache);
  const prunedFiles = [];
  for (const file of walkMjsFiles(outDir)) {
    if (!finalReachable.has(path.resolve(file))) {
      fs.rmSync(file, { force: true });
      prunedFiles.push(path.relative(outDir, file).replace(/\\/g, "/"));
    }
  }
  removeEmptyDirs(outDir, outDir);
  return prunedFiles.sort();
}

function computeDirBreakdown(outDir) {
  const byDir = new Map();
  let totalBytes = 0;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const bytes = fs.statSync(full).size;
        totalBytes += bytes;
        const relDir = path.relative(outDir, path.dirname(full)).replace(/\\/g, "/") || ".";
        byDir.set(relDir, (byDir.get(relDir) ?? 0) + bytes);
      }
    }
  };
  walk(outDir);
  const dirBreakdown = [...byDir.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([dir, bytes]) => ({ dir, bytes, kb: Number((bytes / 1024).toFixed(2)) }));
  return { totalBytes, dirBreakdown };
}

const NODE_BUILTINS = new Set(builtinModules.flatMap((m) => (m.startsWith("node:") ? [m, m.slice(5)] : [m, `node:${m}`])));

function readExternalRuntimeDeps(pkgPaths) {
  const deps = { "@cloudbase/node-sdk": "^4.2.1", "wx-server-sdk": "~2.6.3" };
  for (const rel of pkgPaths) {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
    for (const [name, ver] of Object.entries(pkg.dependencies ?? {})) {
      if (name.startsWith("@wxtz/")) continue;
      deps[name] = String(ver);
    }
  }
  return deps;
}

function packageNameFromSpecifier(spec) {
  if (spec.startsWith("@")) {
    const parts = spec.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
  }
  return spec.split("/")[0] ?? spec;
}

export function assertNoUndeclaredBareImports(outDir, declaredDeps) {
  const missing = [];
  const walkMjs = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkMjs(full);
      else if (ent.isFile() && ent.name.endsWith(".mjs")) {
        const rel = path.relative(outDir, full);
        const scan = scanModuleImports(fs.readFileSync(full, "utf8"));
        const seenSpecs = new Set();
        const checkSpec = (spec, hasEscape = false) => {
          if (!spec || spec.startsWith(".") || spec.startsWith("/")) return;
          const key = `${hasEscape ? "esc:" : ""}${spec}`;
          if (seenSpecs.has(key)) return;
          seenSpecs.add(key);
          if (hasEscape) {
            missing.push(`${rel} -> ${spec} (escaped specifier)`);
            return;
          }
          if (NODE_BUILTINS.has(spec)) return;
          const pkgName = packageNameFromSpecifier(spec);
          if (!Object.prototype.hasOwnProperty.call(declaredDeps, pkgName)) {
            missing.push(`${rel} -> ${spec}`);
          }
        };
        for (const imp of scan.imports) checkSpec(imp.cleanSpec, false);
        for (const cand of scan.specifierCandidates) checkSpec(cand.cleanSpec, cand.hasEscape);
      }
    }
  };
  walkMjs(outDir);
  if (missing.length > 0) {
    throw new Error(`Cloud bundle imports undeclared bare package(s) missing from dist/cloud/wxtz-api/package.json:\n${missing.join("\n")}`);
  }
}

export function buildCloudArtifact(opts = {}) {
  const outDir = opts.outDir ? path.resolve(opts.outDir) : OUT_DIR;
  const maxColdStartMs = Number(opts.maxColdStartMs ?? 150);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  compileTree(path.join(ROOT, "packages/shared/src"), outDir, "shared");
  compileTree(path.join(ROOT, "packages/cloud/src"), outDir, "cloud");

  const entryFile = path.join(outDir, "entry.mjs");
  fs.writeFileSync(entryFile, `export { doctor, main } from "./cloud/cloudEntry.mjs";\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "index.js"), `"use strict";
let entryPromise = null;
function loadEntry() {
  if (!entryPromise) entryPromise = import("./entry.mjs").catch((err) => { entryPromise = null; throw err; });
  return entryPromise;
}
exports.doctor = async function doctor() { return (await loadEntry()).doctor(); };
exports.main = async function main(event, context) { return (await loadEntry()).main(event, context); };
`, "utf8");

  const prunedFiles = pruneUnreachableCloudModules(outDir, entryFile);

  const declaredDeps = readExternalRuntimeDeps(["packages/shared/package.json", "packages/cloud/package.json"]);
  assertNoUndeclaredBareImports(outDir, declaredDeps);

  fs.writeFileSync(path.join(outDir, "package.json"), JSON.stringify({
    name: "wxtz-api", version: "0.1.0", private: true, main: "index.js", engines: { node: ">=18.0.0" },
    dependencies: declaredDeps,
  }, null, 2) + "\n", "utf8");

  const { totalBytes, dirBreakdown } = computeDirBreakdown(outDir);
  const maxBytes = Math.floor(1.5 * 1024 * 1024);
  if (totalBytes > maxBytes) throw new Error(`Cloud bundle size ${totalBytes} bytes exceeds 1.5 MB limit (${maxBytes} bytes)`);
  const headroomBytes = maxBytes - totalBytes;

  const probeEnv = { ...process.env, NODE_ENV: process.env.NODE_ENV === "production" ? "test" : (process.env.NODE_ENV ?? "test") };
  const coldProbe = execFileSync(process.execPath, [
    "-e",
    `const t0=performance.now();const fn=require(${JSON.stringify(path.join(outDir, "index.js"))});fn.main({action:"__doctor"}).then((r)=>{const coldMs=Number((performance.now()-t0).toFixed(2));if(!r.ok||!r.data.ok)process.exit(1);console.log(JSON.stringify({ok:true,coldMs,data:r.data}));}).catch((e)=>{console.error(e);process.exit(1);});`,
  ], { encoding: "utf8", env: probeEnv });
  const probeResult = JSON.parse(coldProbe.trim());
  if (probeResult.coldMs > maxColdStartMs) throw new Error(`Cloud bundle cold start ${probeResult.coldMs}ms exceeds ${maxColdStartMs}ms budget`);

  return {
    ok: true, outDir, totalBytes, totalKb: Number((totalBytes / 1024).toFixed(2)),
    maxBytes, headroomBytes, headroomKb: Number((headroomBytes / 1024).toFixed(2)),
    coldStartMs: probeResult.coldMs, collections: probeResult.data.collections,
    prunedFiles, dirBreakdown,
  };
}

if (Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  console.log(JSON.stringify(buildCloudArtifact(), null, 2));
}
