import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export type LexerModule = {
  lexJsTs: (src: string) => {
    codeNoComments: string;
    codeOnly: string;
    comments: Array<{ line: number; text: string; kind: string }>;
    templateBodies: Array<{ startLine: number; raw: string }>;
  };
  extractBalancedAligned: (
    codeOnly: string,
    rawAligned: string,
    openIdx: number,
    openCh: string,
    closeCh: string,
  ) => { bodyCodeOnly: string; bodyRaw: string; endIdx: number } | null;
  splitTopLevelCommasAligned: (
    codeOnly: string,
    rawAligned: string,
  ) => Array<{ codeOnly: string; raw: string }>;
};

export type VirtualSourceFile = {
  readonly rel: string;
  readonly raw: string;
};

type TypeAliasEntry = {
  readonly rel: string;
  readonly codeOnly: string;
  readonly raw: string;
};

const READONLY_OR_LIFECYCLE_METHODS = new Set([
  "capturePassiveJson",
  "runDeltaProbe",
  "captureMultiplexedSweep",
  "queryAftersalesByOrderIds",
  "fetchProductSkuPreview",
  "drainFrontierEvents",
  "probeOnlinePostDom",
  "recoverBrowserNetwork",
  "close",
]);

const ALLOWED_SESSION_CTORS = new Set([
  "browserSession.ts",
  "autopilotEngine.ts",
  "drivers/egoCdpDriver.ts",
  "server.ts",
]);

const ALLOWED_SESSION_PROTO_ACCESS = new Set([
  "browserSession.ts",
  "server.ts",
]);

function skipAngleBalanced(src: string, openIdx: number): number | null {
  if (src[openIdx] !== "<") return null;
  let angleDepth = 1;
  for (let i = openIdx + 1; i < src.length; i++) {
    if (src[i] === "=" && src[i + 1] === ">") {
      i++;
      continue;
    }
    if (src[i] === "<") angleDepth++;
    else if (src[i] === ">") {
      angleDepth--;
      if (angleDepth === 0) return i;
    }
  }
  return null;
}

function splitTopLevelUnionOrIntersection(
  codeOnly: string,
  raw: string,
  sep: "|" | "&",
): Array<{ codeOnly: string; raw: string }> {
  const parts: Array<{ codeOnly: string; raw: string }> = [];
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let start = 0;
  for (let i = 0; i < codeOnly.length; i++) {
    const ch = codeOnly[i];
    if (ch === "=" && codeOnly[i + 1] === ">") {
      i++;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "<") angleDepth++;
    else if (ch === ">") angleDepth = Math.max(0, angleDepth - 1);
    else if (
      ch === sep
      && codeOnly[i + 1] !== sep
      && codeOnly[i - 1] !== sep
      && parenDepth === 0
      && braceDepth === 0
      && bracketDepth === 0
      && angleDepth === 0
    ) {
      parts.push({ codeOnly: codeOnly.slice(start, i), raw: raw.slice(start, i) });
      start = i + 1;
    }
  }
  parts.push({ codeOnly: codeOnly.slice(start), raw: raw.slice(start) });
  return parts;
}

function readTypeSpan(
  codeOnly: string,
  raw: string,
  startIdx: number,
): { codeOnly: string; raw: string; endIdx: number } {
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let i = startIdx;
  while (i < codeOnly.length) {
    const ch = codeOnly[i];
    if (ch === "=" && codeOnly[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "{") braceDepth++;
    else if (ch === "}") {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && angleDepth === 0) break;
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "<") {
      if (skipAngleBalanced(codeOnly, i) !== null) angleDepth++;
    } else if (ch === ">" && angleDepth > 0) angleDepth--;
    else if (ch === ";" && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
      return {
        codeOnly: codeOnly.slice(startIdx, i),
        raw: raw.slice(startIdx, i),
        endIdx: i + 1,
      };
    } else if (ch === "\n" && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
      const before = codeOnly.slice(startIdx, i).trim();
      const after = codeOnly.slice(i + 1).trimStart();
      const continuesBefore = before.length === 0 || /[|&:,=?<.(]$/.test(before) || before.endsWith("=>");
      const continuesAfter = /^[|&?:.=]/.test(after);
      if (!continuesBefore && !continuesAfter) {
        return {
          codeOnly: codeOnly.slice(startIdx, i),
          raw: raw.slice(startIdx, i),
          endIdx: i + 1,
        };
      }
    }
    i++;
  }
  return {
    codeOnly: codeOnly.slice(startIdx, i),
    raw: raw.slice(startIdx, i),
    endIdx: i,
  };
}

function unwrapOuterParens(
  codeOnly: string,
  raw: string,
  extractBalancedAligned: LexerModule["extractBalancedAligned"],
): { codeOnly: string; raw: string } {
  let c = codeOnly;
  let r = raw;
  while (true) {
    const lead = c.length - c.trimStart().length;
    const trail = c.length - c.trimEnd().length;
    const cEnd = c.length - trail;
    if (lead >= cEnd || c[lead] !== "(") break;
    const bal = extractBalancedAligned(c, r, lead, "(", ")");
    if (!bal || bal.endIdx !== cEnd - 1) break;
    c = bal.bodyCodeOnly;
    r = bal.bodyRaw;
  }
  return { codeOnly: c.trim(), raw: r.trim() };
}

function lookupTypeAliases(
  name: string,
  fileAliases: Map<string, TypeAliasEntry>,
  globalAliases: Map<string, TypeAliasEntry[]>,
): TypeAliasEntry[] {
  const local = fileAliases.get(name);
  if (local) return [local];
  return globalAliases.get(name) ?? [];
}

function collectTypeAliases(
  lexedFiles: ReadonlyArray<{ rel: string; codeOnly: string; codeNoComments: string }>,
): {
  byFile: Map<string, Map<string, TypeAliasEntry>>;
  global: Map<string, TypeAliasEntry[]>;
} {
  const byFile = new Map<string, Map<string, TypeAliasEntry>>();
  const global = new Map<string, TypeAliasEntry[]>();
  const braceDepthAt = (src: string, target: number): number => {
    let d = 0;
    for (let i = 0; i < target; i++) {
      if (src[i] === "{") d++;
      else if (src[i] === "}") d = Math.max(0, d - 1);
    }
    return d;
  };
  for (const f of lexedFiles) {
    const fileMap = new Map<string, TypeAliasEntry>();
    byFile.set(f.rel, fileMap);
    const re = /\btype\s+([A-Za-z_$][\w$]*)\s*/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(f.codeOnly)) !== null) {
      const name = m[1];
      if (!name || braceDepthAt(f.codeOnly, m.index) !== 0) continue;
      let cursor = m.index + m[0].length;
      if (f.codeOnly[cursor] === "<") {
        const endAngle = skipAngleBalanced(f.codeOnly, cursor);
        if (endAngle === null) continue;
        cursor = endAngle + 1;
        while (cursor < f.codeOnly.length && /\s/.test(f.codeOnly[cursor] ?? "")) cursor++;
      }
      if (f.codeOnly[cursor] !== "=" || f.codeOnly[cursor + 1] === "=" || f.codeOnly[cursor + 1] === ">") continue;
      const span = readTypeSpan(f.codeOnly, f.codeNoComments, cursor + 1);
      const entry: TypeAliasEntry = { rel: f.rel, codeOnly: span.codeOnly, raw: span.raw };
      fileMap.set(name, entry);
      const arr = global.get(name) ?? [];
      arr.push(entry);
      global.set(name, arr);
    }
  }
  return { byFile, global };
}

function resolveObjectCallSignatures(
  bodyCodeOnly: string,
  bodyRaw: string,
  extractBalancedAligned: LexerModule["extractBalancedAligned"],
): Array<{ paramsCodeOnly: string; paramsRaw: string }> {
  const out: Array<{ paramsCodeOnly: string; paramsRaw: string }> = [];
  let i = 0;
  while (i < bodyCodeOnly.length) {
    while (i < bodyCodeOnly.length && /[\s;,]/.test(bodyCodeOnly[i] ?? "")) i++;
    if (i >= bodyCodeOnly.length) break;
    let cursor = i;
    if (bodyCodeOnly[cursor] === "<") {
      const endAngle = skipAngleBalanced(bodyCodeOnly, cursor);
      if (endAngle !== null) {
        cursor = endAngle + 1;
        while (cursor < bodyCodeOnly.length && /\s/.test(bodyCodeOnly[cursor] ?? "")) cursor++;
      }
    }
    if (bodyCodeOnly[cursor] === "(") {
      const pBal = extractBalancedAligned(bodyCodeOnly, bodyRaw, cursor, "(", ")");
      if (pBal) {
        const after = bodyCodeOnly.slice(pBal.endIdx + 1).trimStart();
        if (after.startsWith(":")) {
          out.push({ paramsCodeOnly: pBal.bodyCodeOnly, paramsRaw: pBal.bodyRaw });
        }
        const span = readTypeSpan(bodyCodeOnly, bodyRaw, pBal.endIdx + 1);
        i = Math.max(pBal.endIdx + 1, span.endIdx);
        continue;
      }
    }
    const span = readTypeSpan(bodyCodeOnly, bodyRaw, i);
    i = Math.max(i + 1, span.endIdx);
  }
  return out;
}

function resolveCallableParams(
  typeCodeOnly: string,
  typeRaw: string,
  fileAliases: Map<string, TypeAliasEntry>,
  byFile: Map<string, Map<string, TypeAliasEntry>>,
  globalAliases: Map<string, TypeAliasEntry[]>,
  extractBalancedAligned: LexerModule["extractBalancedAligned"],
  visited = new Set<string>(),
): Array<{ paramsCodeOnly: string; paramsRaw: string; originRel?: string }> {
  const unwrapped = unwrapOuterParens(typeCodeOnly, typeRaw, extractBalancedAligned);
  if (!unwrapped.codeOnly) return [];
  const unionParts = splitTopLevelUnionOrIntersection(unwrapped.codeOnly, unwrapped.raw, "|");
  if (unionParts.length > 1) {
    return unionParts.flatMap((p) => {
      const t = p.codeOnly.trim();
      if (t === "undefined" || t === "null" || t === "never" || t === "void") return [];
      return resolveCallableParams(p.codeOnly, p.raw, fileAliases, byFile, globalAliases, extractBalancedAligned, visited);
    });
  }
  const interParts = splitTopLevelUnionOrIntersection(unwrapped.codeOnly, unwrapped.raw, "&");
  if (interParts.length > 1) {
    return interParts.flatMap((p) =>
      resolveCallableParams(p.codeOnly, p.raw, fileAliases, byFile, globalAliases, extractBalancedAligned, visited));
  }
  let c = unwrapped.codeOnly;
  let r = unwrapped.raw;
  if (c.startsWith("{")) {
    const objBal = extractBalancedAligned(c, r, 0, "{", "}");
    if (!objBal) return [];
    return resolveObjectCallSignatures(objBal.bodyCodeOnly, objBal.bodyRaw, extractBalancedAligned);
  }
  if (c.startsWith("<")) {
    const endAngle = skipAngleBalanced(c, 0);
    if (endAngle === null) return [];
    const restStart = endAngle + 1;
    const trimmedLen = c.slice(restStart).length - c.slice(restStart).trimStart().length;
    c = c.slice(restStart + trimmedLen);
    r = r.slice(restStart + trimmedLen);
  }
  if (c.startsWith("(")) {
    const bal = extractBalancedAligned(c, r, 0, "(", ")");
    if (!bal) return [];
    const after = c.slice(bal.endIdx + 1).trimStart();
    if (after.startsWith("=>")) {
      return [{ paramsCodeOnly: bal.bodyCodeOnly, paramsRaw: bal.bodyRaw }];
    }
    return [];
  }
  const aliasMatch = c.match(/^([A-Za-z_$][\w$]*)/);
  if (!aliasMatch?.[1]) return [];
  let rest = c.slice(aliasMatch[0].length).trimStart();
  if (rest.startsWith("<")) {
    const endAngle = skipAngleBalanced(rest, 0);
    if (endAngle === null) return [];
    rest = rest.slice(endAngle + 1).trimStart();
  }
  if (rest.length > 0) return [];
  const aliasName = aliasMatch[1];
  const entries = lookupTypeAliases(aliasName, fileAliases, globalAliases);
  const out: Array<{ paramsCodeOnly: string; paramsRaw: string; originRel?: string }> = [];
  for (const entry of entries) {
    const key = `${entry.rel}::${aliasName}`;
    if (visited.has(key)) continue;
    const nextVisited = new Set(visited);
    nextVisited.add(key);
    const nextFileAliases = byFile.get(entry.rel) ?? fileAliases;
    for (const hit of resolveCallableParams(
      entry.codeOnly,
      entry.raw,
      nextFileAliases,
      byFile,
      globalAliases,
      extractBalancedAligned,
      nextVisited,
    )) {
      out.push({ ...hit, originRel: hit.originRel ?? entry.rel });
    }
  }
  return out;
}

function expandParamObjectAliases(
  paramsCodeOnly: string,
  paramsRaw: string,
  fileAliases: Map<string, TypeAliasEntry>,
  globalAliases: Map<string, TypeAliasEntry[]>,
  visited = new Set<string>(),
): string {
  const chunks = [paramsRaw];
  const typeRefRe = /:\s*([A-Za-z_$][\w$]*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = typeRefRe.exec(paramsCodeOnly)) !== null) {
    const refName = m[1];
    if (!refName || refName === "BrowserLockToken") continue;
    for (const entry of lookupTypeAliases(refName, fileAliases, globalAliases)) {
      const key = `${entry.rel}::${refName}`;
      if (visited.has(key)) continue;
      const nextVisited = new Set(visited);
      nextVisited.add(key);
      chunks.push(expandParamObjectAliases(entry.codeOnly, entry.raw, fileAliases, globalAliases, nextVisited));
    }
  }
  return chunks.join("\n");
}

interface InterfaceDeclEntry {
  readonly rel: string;
  readonly name: string;
  readonly extendsNames: string[];
  readonly bodyCodeOnly: string;
  readonly bodyRaw: string;
}

function parseExtendsNames(header: string): string[] {
  const extMatch = header.match(/\bextends\s+([\s\S]+)$/);
  if (!extMatch?.[1]) return [];
  const rawList = extMatch[1].trim();
  const names: string[] = [];
  let angleDepth = 0;
  let parenDepth = 0;
  let start = 0;
  for (let i = 0; i < rawList.length; i++) {
    const ch = rawList[i];
    if (ch === "<") angleDepth++;
    else if (ch === ">") angleDepth = Math.max(0, angleDepth - 1);
    else if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "," && angleDepth === 0 && parenDepth === 0) {
      const seg = rawList.slice(start, i).trim();
      const base = seg.match(/^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/)?.[1];
      if (base) names.push(base);
      start = i + 1;
    }
  }
  const tail = rawList.slice(start).trim();
  const tailBase = tail.match(/^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/)?.[1];
  if (tailBase) names.push(tailBase);
  return names;
}

function collectInterfaceDecls(
  lexedFiles: ReadonlyArray<{ rel: string; codeOnly: string; codeNoComments: string }>,
  extractBalancedAligned: LexerModule["extractBalancedAligned"],
): {
  byFile: Map<string, Map<string, InterfaceDeclEntry[]>>;
  global: Map<string, InterfaceDeclEntry[]>;
} {
  const byFile = new Map<string, Map<string, InterfaceDeclEntry[]>>();
  const global = new Map<string, InterfaceDeclEntry[]>();
  for (const f of lexedFiles) {
    const fileMap = new Map<string, InterfaceDeclEntry[]>();
    byFile.set(f.rel, fileMap);
    const ifaceRe = /\b(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)\b([^{]*)\{/g;
    let m: RegExpExecArray | null;
    while ((m = ifaceRe.exec(f.codeOnly)) !== null) {
      const name = m[1];
      if (!name) continue;
      const openBrace = m.index + m[0].length - 1;
      const bal = extractBalancedAligned(f.codeOnly, f.codeNoComments, openBrace, "{", "}");
      if (!bal) continue;
      const entry: InterfaceDeclEntry = {
        rel: f.rel,
        name,
        extendsNames: parseExtendsNames(m[2] ?? ""),
        bodyCodeOnly: bal.bodyCodeOnly,
        bodyRaw: bal.bodyRaw,
      };
      const fileArr = fileMap.get(name) ?? [];
      fileArr.push(entry);
      fileMap.set(name, fileArr);
      const globalArr = global.get(name) ?? [];
      globalArr.push(entry);
      global.set(name, globalArr);
    }
  }
  return { byFile, global };
}

function matchInterfaceMemberName(
  c: string,
  r: string,
  startIdx: number,
): { name: string; nextCursor: number } | null {
  let cursor = startIdx;
  const roMatch = c.slice(cursor).match(/^readonly\s+/);
  if (roMatch) cursor += roMatch[0].length;
  let name = "";
  const restC = c.slice(cursor);
  if (restC.startsWith("[")) {
    const computedMatch = restC.match(/^\[\s*(["'])[^\n]*?\1\s*\]/);
    if (computedMatch) {
      const rawKey = r.slice(cursor, cursor + computedMatch[0].length).match(/^\[\s*(["'])([^\n]*?)\1\s*\]/);
      if (rawKey?.[2]) {
        name = rawKey[2];
        cursor += computedMatch[0].length;
      }
    }
  } else if (restC.startsWith("\"") || restC.startsWith("'")) {
    const q = restC[0] ?? "\"";
    const closeIdx = restC.indexOf(q, 1);
    if (closeIdx > 1) {
      name = r.slice(cursor + 1, cursor + closeIdx);
      cursor += closeIdx + 1;
    }
  } else {
    const identMatch = restC.match(/^([A-Za-z_$][\w$]*)/);
    if (identMatch?.[1]) {
      name = identMatch[1];
      cursor += identMatch[0].length;
    }
  }
  if (!name) return null;
  const optMatch = c.slice(cursor).match(/^\s*\??\s*/);
  if (optMatch) cursor += optMatch[0].length;
  return { name, nextCursor: cursor };
}

export function parseEgoTransportMutatingMethods(
  lexedFiles: ReadonlyArray<{ rel: string; codeOnly: string; codeNoComments: string }>,
  extractBalancedAligned: LexerModule["extractBalancedAligned"],
): {
  mutatingMethods: Array<{ rel: string; name: string; paramsBlock: string }>;
  extendsViolations: string[];
} {
  const { byFile, global } = collectTypeAliases(lexedFiles);
  const interfaces = collectInterfaceDecls(lexedFiles, extractBalancedAligned);
  const ifaceBlocks: InterfaceDeclEntry[] = [];
  const extendsViolations: string[] = [];
  const visited = new Set<string>();
  const queue: InterfaceDeclEntry[] = [...(interfaces.global.get("EgoBrowserTransport") ?? [])];
  while (queue.length > 0) {
    const entry = queue.shift();
    if (!entry) continue;
    const visitKey = `${entry.rel}::${entry.name}::${entry.bodyCodeOnly.length}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);
    ifaceBlocks.push(entry);
    for (const baseName of entry.extendsNames) {
      const localHits = interfaces.byFile.get(entry.rel)?.get(baseName);
      const targets = localHits && localHits.length > 0 ? localHits : interfaces.global.get(baseName);
      if (!targets || targets.length === 0) {
        extendsViolations.push(
          `${entry.rel}: interface ${entry.name} extends unresolved base '${baseName}' — cannot verify BrowserLockToken enforcement`,
        );
        continue;
      }
      extendsViolations.push(
        `${entry.rel}: interface ${entry.name} uses extends '${baseName}' — checking inherited members for BrowserLockToken`,
      );
      queue.push(...targets);
    }
  }
  const mutatingMethods: Array<{ rel: string; name: string; paramsBlock: string }> = [];
  for (const block of ifaceBlocks) {
    const fileAliases = byFile.get(block.rel) ?? new Map<string, TypeAliasEntry>();
    const c = block.bodyCodeOnly;
    const r = block.bodyRaw;
    let i = 0;
    while (i < c.length) {
      while (i < c.length && /[\s;]/.test(c[i] ?? "")) i++;
      if (i >= c.length) break;
      const member = matchInterfaceMemberName(c, r, i);
      if (!member) {
        i++;
        continue;
      }
      const { name } = member;
      let cursor = member.nextCursor;
      if (c[cursor] === "<") {
        const endAngle = skipAngleBalanced(c, cursor);
        if (endAngle !== null) {
          cursor = endAngle + 1;
          while (cursor < c.length && /\s/.test(c[cursor] ?? "")) cursor++;
        }
      }
      if (c[cursor] === "(") {
        const pBal = extractBalancedAligned(c, r, cursor, "(", ")");
        if (pBal) {
          if (!READONLY_OR_LIFECYCLE_METHODS.has(name)) {
            const expanded = expandParamObjectAliases(pBal.bodyCodeOnly, pBal.bodyRaw, fileAliases, global);
            mutatingMethods.push({ rel: block.rel, name, paramsBlock: expanded });
          }
          const span = readTypeSpan(c, r, pBal.endIdx + 1);
          i = Math.max(pBal.endIdx + 1, span.endIdx);
          continue;
        }
      }
      if (c[cursor] === ":") {
        const span = readTypeSpan(c, r, cursor + 1);
        if (!READONLY_OR_LIFECYCLE_METHODS.has(name)) {
          const callables = resolveCallableParams(
            span.codeOnly,
            span.raw,
            fileAliases,
            byFile,
            global,
            extractBalancedAligned,
          );
          for (const callable of callables) {
            const originAliases = callable.originRel ? (byFile.get(callable.originRel) ?? fileAliases) : fileAliases;
            const expanded = expandParamObjectAliases(
              callable.paramsCodeOnly,
              callable.paramsRaw,
              originAliases,
              global,
            );
            mutatingMethods.push({ rel: block.rel, name, paramsBlock: expanded });
          }
        }
        i = Math.max(cursor + 1, span.endIdx);
        continue;
      }
      i = Math.max(i + 1, cursor);
    }
  }
  return { mutatingMethods, extendsViolations };
}

export async function scanEgoBrowserTransportLockViolations(
  files: readonly VirtualSourceFile[],
): Promise<string[]> {
  const { lexJsTs, extractBalancedAligned } = await loadJsLexer();
  const lexedFiles = files.map((file) => {
    const lex = lexJsTs(file.raw);
    return {
      rel: file.rel.replace(/\\/g, "/"),
      codeNoComments: lex.codeNoComments,
      codeOnly: lex.codeOnly,
    };
  });
  const { mutatingMethods, extendsViolations } = parseEgoTransportMutatingMethods(lexedFiles, extractBalancedAligned);
  const violations: string[] = [...extendsViolations];
  if (mutatingMethods.length === 0) {
    violations.push("Could not locate any mutating methods on interface EgoBrowserTransport");
    return violations;
  }
  const combinedCodeNoComments = lexedFiles.map((s) => s.codeNoComments).join("\n");
  for (const method of mutatingMethods) {
    if (/\blockToken\s*\?:/.test(method.paramsBlock)) {
      violations.push(`${method.rel}: ${method.name} declares optional 'lockToken?:' — BrowserLockToken MUST be required`);
    } else if (/\blockToken\s*:\s*(?:BrowserLockToken\s*\|\s*(?:undefined|null)|(?:undefined|null)\s*\|\s*BrowserLockToken)/.test(method.paramsBlock)) {
      violations.push(`${method.rel}: ${method.name} declares nullable/optional union 'lockToken: BrowserLockToken | undefined' — BrowserLockToken MUST be required`);
    } else if (!/\blockToken\s*:\s*BrowserLockToken\b/.test(method.paramsBlock)) {
      violations.push(`${method.rel}: ${method.name} is missing required 'lockToken: BrowserLockToken' parameter (if read-only, add to READONLY_OR_LIFECYCLE_METHODS)`);
    }
    const assertRe = new RegExp(`assertBrowserLockToken\\s*\\(\\s*[^,]+,\\s*["']${method.name}["']\\s*\\)`);
    if (!assertRe.test(combinedCodeNoComments)) {
      violations.push(`packages/workstation/src: implementation of ${method.name} must call assertBrowserLockToken(lockToken, "${method.name}")`);
    }
  }
  return violations;
}

function unwrapExprIdentifierOrMember(raw: string): string {
  let cur = raw.trim();
  while (cur.length > 0) {
    cur = cur.replace(/!+$/, "").trim();
    const castMatch = cur.match(/^([\s\S]+?)\s+(?:as|satisfies)\s+[\s\S]+$/);
    if (castMatch?.[1]) {
      cur = castMatch[1].trim();
      continue;
    }
    if (cur.startsWith("(") && cur.endsWith(")")) {
      let depth = 0;
      let wrapsAll = true;
      for (let i = 0; i < cur.length; i++) {
        if (cur[i] === "(") depth++;
        else if (cur[i] === ")") {
          depth--;
          if (depth === 0 && i < cur.length - 1) {
            wrapsAll = false;
            break;
          }
        }
      }
      if (wrapsAll) {
        cur = cur.slice(1, -1).trim();
        continue;
      }
    }
    break;
  }
  return cur;
}

function readBalancedRhs(codeOnly: string, raw: string, startIdx: number): string {
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let i = startIdx;
  while (i < codeOnly.length) {
    const ch = codeOnly[i];
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if ((ch === ";" || ch === "\n") && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      break;
    }
    i++;
  }
  return raw.slice(startIdx, i);
}

function isBrowserSessionModulePath(modPath: string): boolean {
  return /(?:^|\/)browserSession(?:\.[cm]?[jt]s)?$/.test(modPath.replace(/\\/g, "/"));
}

function isDynamicBrowserSessionImportNs(rawExpr: string): boolean {
  const cleaned = unwrapExprIdentifierOrMember(rawExpr);
  const m = cleaned.match(/^await\s+import\s*\(\s*["']([^"']+)["']\s*\)$/);
  return Boolean(m?.[1] && isBrowserSessionModulePath(m[1]));
}

function isBrowserSessionExpr(
  rawExpr: string,
  sessionAliases: Set<string>,
  namespaceAliases: Set<string>,
  containerKeys: Map<string, Set<string>>,
): boolean {
  const cleaned = unwrapExprIdentifierOrMember(rawExpr);
  if (sessionAliases.has(cleaned)) return true;
  const member = cleaned.match(/^([A-Za-z_$][\w$]*)\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*(?:["']([^"']+)["']|(\d+))\s*\])$/);
  if (member?.[1]) {
    const key = member[2] ?? member[3] ?? member[4];
    if (key === "BrowserSession" && namespaceAliases.has(member[1])) return true;
    if (key && containerKeys.get(member[1])?.has(key)) return true;
  }
  const dynMember = cleaned.match(
    /^([\s\S]+?)\s*(?:\.\s*BrowserSession|\[\s*["']BrowserSession["']\s*\])$/,
  );
  if (dynMember?.[1] && isDynamicBrowserSessionImportNs(dynMember[1])) return true;
  return false;
}

function extractContainerSessionKeys(
  rawRhs: string,
  sessionAliases: Set<string>,
  namespaceAliases: Set<string>,
  containerKeys: Map<string, Set<string>>,
  splitTopLevelCommasAligned: LexerModule["splitTopLevelCommasAligned"],
): Set<string> {
  const cleaned = unwrapExprIdentifierOrMember(rawRhs);
  const out = new Set<string>();
  const existing = containerKeys.get(cleaned);
  if (existing) {
    for (const k of existing) out.add(k);
    return out;
  }
  if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
    const body = cleaned.slice(1, -1);
    const items = splitTopLevelCommasAligned(body, body);
    items.forEach((item, idx) => {
      if (isBrowserSessionExpr(item.raw, sessionAliases, namespaceAliases, containerKeys)) {
        out.add(String(idx));
      }
    });
    return out;
  }
  if (cleaned.startsWith("{") && cleaned.endsWith("}")) {
    const body = cleaned.slice(1, -1);
    const entries = splitTopLevelCommasAligned(body, body);
    for (const entry of entries) {
      const text = entry.raw.trim();
      if (!text) continue;
      const kv = text.match(/^(?:["']([^"']+)["']|(\d+)|([A-Za-z_$][\w$]*))\s*:\s*([\s\S]+)$/);
      if (kv) {
        const key = kv[1] ?? kv[2] ?? kv[3];
        const val = kv[4] ?? "";
        if (key && isBrowserSessionExpr(val, sessionAliases, namespaceAliases, containerKeys)) {
          out.add(key);
        }
      } else if (isBrowserSessionExpr(text, sessionAliases, namespaceAliases, containerKeys)) {
        out.add(text);
      }
    }
  }
  return out;
}

function isReflectConstructExpr(
  rawExpr: string,
  reflectAliases: Set<string>,
): boolean {
  const cleaned = unwrapExprIdentifierOrMember(rawExpr);
  const member = cleaned.match(/^([A-Za-z_$][\w$]*)\s*(?:\.\s*construct|\[\s*["']construct["']\s*\])$/);
  return Boolean(member?.[1] && reflectAliases.has(member[1]));
}

function isGetPrototypeOfExpr(
  rawExpr: string,
  objectAliases: Set<string>,
  reflectAliases: Set<string>,
): boolean {
  const cleaned = unwrapExprIdentifierOrMember(rawExpr);
  const member = cleaned.match(/^([A-Za-z_$][\w$]*)\s*(?:\.\s*getPrototypeOf|\[\s*["']getPrototypeOf["']\s*\])$/);
  return Boolean(member?.[1] && (objectAliases.has(member[1]) || reflectAliases.has(member[1])));
}

function isBrowserSessionInstanceExpr(
  rawExpr: string,
  sessionInstanceIds: Set<string>,
  sessionAliases: Set<string>,
  namespaceAliases: Set<string>,
  containerKeys: Map<string, Set<string>>,
): boolean {
  const cleaned = unwrapExprIdentifierOrMember(rawExpr);
  if (sessionInstanceIds.has(cleaned)) return true;
  if (/\.getBrowserSession\s*\(\s*\)$/.test(cleaned)) return true;
  return isBrowserSessionExpr(cleaned, sessionAliases, namespaceAliases, containerKeys);
}

function scanFileBrowserSessionCtors(
  rel: string,
  codeOnly: string,
  codeNoComments: string,
  extractBalancedAligned: LexerModule["extractBalancedAligned"],
  splitTopLevelCommasAligned: LexerModule["splitTopLevelCommasAligned"],
): string[] {
  const sessionAliases = new Set<string>(["BrowserSession"]);
  const sessionTypeAliases = new Set<string>(["BrowserSession"]);
  const sessionInstanceIds = new Set<string>();
  const namespaceAliases = new Set<string>();
  const containerKeys = new Map<string, Set<string>>();
  const objectAliases = new Set<string>(["Object"]);
  const reflectAliases = new Set<string>(["Reflect"]);
  const reflectConstructAliases = new Set<string>();
  const getProtoAliases = new Set<string>();

  const importTypeNamedRe = /\bimport\s+(?:type\s+)?\{([^}]+)\}\s*from\s*["']([^"']+)["']/g;
  for (const m of codeOnly.matchAll(importTypeNamedRe)) {
    const rawMatch = codeNoComments.slice(m.index, m.index + m[0].length);
    const rawHit = rawMatch.match(/\bimport\s+(?:type\s+)?\{([^}]+)\}\s*from\s*["']([^"']+)["']/);
    const specList = rawHit?.[1] ?? "";
    const modPath = (rawHit?.[2] ?? "").replace(/\\/g, "/");
    if (!isBrowserSessionModulePath(modPath)) continue;
    for (const part of specList.split(",")) {
      const clean = part.trim().replace(/^type\s+/, "");
      const hit = clean.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      if (hit?.[1] === "BrowserSession") sessionTypeAliases.add(hit[2] ?? hit[1]);
    }
  }

  const importNamedRe = /\bimport\s*(?!type\b)\{([^}]+)\}\s*from\s*["']([^"']+)["']/g;
  for (const m of codeOnly.matchAll(importNamedRe)) {
    const rawMatch = codeNoComments.slice(m.index, m.index + m[0].length);
    const rawHit = rawMatch.match(/\bimport\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/);
    const specList = rawHit?.[1] ?? "";
    const modPath = (rawHit?.[2] ?? "").replace(/\\/g, "/");
    if (!isBrowserSessionModulePath(modPath)) continue;
    for (const part of specList.split(",")) {
      const clean = part.trim();
      if (!clean || /^type\s+/.test(clean)) continue;
      const hit = clean.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      if (hit?.[1] === "BrowserSession") sessionAliases.add(hit[2] ?? hit[1]);
    }
  }
  const importNsRe = /\bimport\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/g;
  for (const m of codeOnly.matchAll(importNsRe)) {
    const rawMatch = codeNoComments.slice(m.index, m.index + m[0].length);
    const rawHit = rawMatch.match(/\bimport\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/);
    const ns = rawHit?.[1];
    const modPath = (rawHit?.[2] ?? "").replace(/\\/g, "/");
    if (ns && isBrowserSessionModulePath(modPath)) namespaceAliases.add(ns);
  }

  const typedIdRe = /\b([A-Za-z_$][\w$]*)\s*\??\s*:\s*(?:readonly\s+)?([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)?)\b/g;
  for (const m of codeOnly.matchAll(typedIdRe)) {
    const idName = m[1];
    const typeExpr = (m[2] ?? "").replace(/\s+/g, "");
    if (!idName || !typeExpr) continue;
    if (sessionTypeAliases.has(typeExpr)) {
      sessionInstanceIds.add(idName);
      continue;
    }
    const dotParts = typeExpr.split(".");
    if (dotParts.length === 2 && dotParts[0] && dotParts[1] === "BrowserSession" && namespaceAliases.has(dotParts[0])) {
      sessionInstanceIds.add(idName);
    }
  }

  const varAssigns: Array<{ name: string; rhs: string }> = [];
  const varRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*(?!=|>)/g;
  let vm: RegExpExecArray | null;
  while ((vm = varRe.exec(codeOnly)) !== null) {
    if (vm[1]) varAssigns.push({ name: vm[1], rhs: readBalancedRhs(codeOnly, codeNoComments, vm.index + vm[0].length) });
  }
  const destructAssigns: Array<{ body: string; rhs: string }> = [];
  const destructRe = /\b(?:const|let|var)\s*\{([^}]+)\}\s*(?::[^=;\n]+)?=\s*(?!=|>)/g;
  let dm: RegExpExecArray | null;
  while ((dm = destructRe.exec(codeOnly)) !== null) {
    const openBrace = dm.index + dm[0].indexOf("{");
    const bal = extractBalancedAligned(codeOnly, codeNoComments, openBrace, "{", "}");
    if (!bal) continue;
    const rhs = readBalancedRhs(codeOnly, codeNoComments, dm.index + dm[0].length);
    destructAssigns.push({ body: bal.bodyRaw, rhs });
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const a of varAssigns) {
      const rhs = unwrapExprIdentifierOrMember(a.rhs);
      if (isBrowserSessionExpr(rhs, sessionAliases, namespaceAliases, containerKeys) && !sessionAliases.has(a.name)) {
        sessionAliases.add(a.name);
        changed = true;
      }
      if ((namespaceAliases.has(rhs) || isDynamicBrowserSessionImportNs(rhs)) && !namespaceAliases.has(a.name)) {
        namespaceAliases.add(a.name);
        changed = true;
      }
      const nextKeys = extractContainerSessionKeys(
        a.rhs,
        sessionAliases,
        namespaceAliases,
        containerKeys,
        splitTopLevelCommasAligned,
      );
      if (nextKeys.size > 0) {
        let keys = containerKeys.get(a.name);
        if (!keys) {
          keys = new Set<string>();
          containerKeys.set(a.name, keys);
        }
        for (const k of nextKeys) {
          if (!keys.has(k)) {
            keys.add(k);
            changed = true;
          }
        }
      }
      if (objectAliases.has(rhs) && !objectAliases.has(a.name)) {
        objectAliases.add(a.name);
        changed = true;
      }
      if (reflectAliases.has(rhs) && !reflectAliases.has(a.name)) {
        reflectAliases.add(a.name);
        changed = true;
      }
      if (isReflectConstructExpr(rhs, reflectAliases) && !reflectConstructAliases.has(a.name)) {
        reflectConstructAliases.add(a.name);
        changed = true;
      }
      if (isGetPrototypeOfExpr(rhs, objectAliases, reflectAliases) && !getProtoAliases.has(a.name)) {
        getProtoAliases.add(a.name);
        changed = true;
      }
      if (
        (sessionInstanceIds.has(rhs) || /\.getBrowserSession\s*\(\s*\)$/.test(rhs))
        && !sessionInstanceIds.has(a.name)
      ) {
        sessionInstanceIds.add(a.name);
        changed = true;
      }
    }
    for (const d of destructAssigns) {
      const rhs = unwrapExprIdentifierOrMember(d.rhs);
      for (const part of d.body.split(",")) {
        const clean = part.trim().split("=")[0]?.trim() ?? "";
        const hit = clean.match(/^([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?$/);
        if (!hit?.[1]) continue;
        const local = hit[2] ?? hit[1];
        if ((namespaceAliases.has(rhs) || isDynamicBrowserSessionImportNs(rhs)) && hit[1] === "BrowserSession" && !sessionAliases.has(local)) {
          sessionAliases.add(local);
          changed = true;
        }
        if (reflectAliases.has(rhs) && hit[1] === "construct" && !reflectConstructAliases.has(local)) {
          reflectConstructAliases.add(local);
          changed = true;
        }
        if ((objectAliases.has(rhs) || reflectAliases.has(rhs)) && hit[1] === "getPrototypeOf" && !getProtoAliases.has(local)) {
          getProtoAliases.add(local);
          changed = true;
        }
      }
    }
  }

  let newCount = 0;
  const newRe = /\bnew\s+/g;
  let nm: RegExpExecArray | null;
  while ((nm = newRe.exec(codeOnly)) !== null) {
    let i = nm.index + nm[0].length;
    let parenDepth = 0;
    let bracketDepth = 0;
    const start = i;
    while (i < codeOnly.length) {
      const ch = codeOnly[i];
      if (ch === "(") {
        if (i === start || parenDepth > 0 || codeOnly.slice(start, i).trim() === "") {
          parenDepth++;
          i++;
          continue;
        }
        break;
      }
      if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
        i++;
        continue;
      }
      if (ch === "[") {
        bracketDepth++;
        i++;
        continue;
      }
      if (ch === "]") {
        if (bracketDepth === 0) break;
        bracketDepth--;
        i++;
        continue;
      }
      if (parenDepth === 0 && bracketDepth === 0 && (ch === ";" || ch === "," || ch === "\n" || ch === "}")) break;
      i++;
    }
    const targetExpr = codeNoComments.slice(start, i);
    if (isBrowserSessionExpr(targetExpr, sessionAliases, namespaceAliases, containerKeys)) newCount++;
  }

  let reflectCount = 0;
  let protoAccessCount = 0;
  const identRe = /\b([A-Za-z_$][\w$]*)\b/g;
  let im: RegExpExecArray | null;
  while ((im = identRe.exec(codeOnly)) !== null) {
    const token = im[1];
    if (!token) continue;
    const tailRaw = codeNoComments.slice(im.index + token.length);
    if (sessionInstanceIds.has(token) || sessionAliases.has(token)) {
      if (/^\s*(?:\?\.)?\s*(?:\.\s*constructor\b|\[\s*["']constructor["']\s*\])/.test(tailRaw)) {
        protoAccessCount++;
      }
    }
    let protoOpenIdx = -1;
    if (objectAliases.has(token) || reflectAliases.has(token)) {
      const protoAccess = tailRaw.match(/^\s*(?:\.\s*getPrototypeOf|\[\s*["']getPrototypeOf["']\s*\])\s*\(/);
      if (protoAccess) protoOpenIdx = im.index + token.length + protoAccess[0].length - 1;
    } else if (getProtoAliases.has(token)) {
      const protoCall = codeOnly.slice(im.index + token.length).match(/^\s*\(/);
      if (protoCall) protoOpenIdx = im.index + token.length + protoCall[0].length - 1;
    }
    if (protoOpenIdx >= 0) {
      const bal = extractBalancedAligned(codeOnly, codeNoComments, protoOpenIdx, "(", ")");
      if (bal) {
        const args = splitTopLevelCommasAligned(bal.bodyCodeOnly, bal.bodyRaw);
        const firstArg = args[0]?.raw ?? "";
        if (isBrowserSessionInstanceExpr(firstArg, sessionInstanceIds, sessionAliases, namespaceAliases, containerKeys)) {
          protoAccessCount++;
        }
      }
    }
    let openParenIdx = -1;
    if (reflectAliases.has(token)) {
      const access = tailRaw.match(/^\s*(?:\.\s*construct|\[\s*["']construct["']\s*\])\s*\(/);
      if (access) openParenIdx = im.index + token.length + access[0].length - 1;
    } else if (reflectConstructAliases.has(token)) {
      const tailCode = codeOnly.slice(im.index + token.length);
      const call = tailCode.match(/^\s*\(/);
      if (call) openParenIdx = im.index + token.length + call[0].length - 1;
    }
    if (openParenIdx < 0) continue;
    const bal = extractBalancedAligned(codeOnly, codeNoComments, openParenIdx, "(", ")");
    if (!bal) continue;
    const args = splitTopLevelCommasAligned(bal.bodyCodeOnly, bal.bodyRaw);
    const firstArg = args[0]?.raw ?? "";
    if (isBrowserSessionExpr(firstArg, sessionAliases, namespaceAliases, containerKeys)) reflectCount++;
  }
  const getterCtorMatches = codeNoComments.match(
    /\.getBrowserSession\s*\(\s*\)\s*(?:\?\.)?\s*(?:\.\s*constructor\b|\[\s*["']constructor["']\s*\])/g,
  );
  if (getterCtorMatches) protoAccessCount += getterCtorMatches.length;

  const out: string[] = [];
  if (reflectCount > 0) {
    out.push(`${rel}: forbidden Reflect.construct(BrowserSession, ...) (${reflectCount})`);
  }
  if (protoAccessCount > 0 && !ALLOWED_SESSION_PROTO_ACCESS.has(rel)) {
    out.push(`${rel}: forbidden BrowserSession .constructor/getPrototypeOf access (${protoAccessCount})`);
  }
  if (newCount > 0 && !ALLOWED_SESSION_CTORS.has(rel)) {
    out.push(`${rel}: forbidden BrowserSession construction outside composition root (${newCount})`);
  }
  if (rel === "server.ts" && newCount !== 1) {
    out.push(`server.ts: expected exactly 1 new BrowserSession(), found ${newCount}`);
  }
  return out;
}

export async function scanBrowserSessionCtorViolations(
  files: readonly VirtualSourceFile[],
): Promise<string[]> {
  const { lexJsTs, extractBalancedAligned, splitTopLevelCommasAligned } = await loadJsLexer();
  const out: string[] = [];
  for (const file of files) {
    const rel = file.rel.replace(/\\/g, "/");
    const { codeOnly, codeNoComments } = lexJsTs(file.raw);
    out.push(...scanFileBrowserSessionCtors(rel, codeOnly, codeNoComments, extractBalancedAligned, splitTopLevelCommasAligned));
  }
  return out;
}

export async function loadJsLexer(): Promise<LexerModule> {
  const rootDir = path.resolve(SRC_DIR, "../../..");
  return (await import(pathToFileURL(path.join(rootDir, "scripts/audit/js-lexer.mjs")).href)) as LexerModule;
}
