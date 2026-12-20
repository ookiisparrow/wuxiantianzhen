import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  toOutboundDoudianOrderId,
  type DoudianOutboundOrderId,
  type DoudianRealSkuOrderId,
  type DoudianShopOrderId,
  type DoudianSyntheticSlotId,
} from "@wxtz/shared";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { BrowserSession, type BrowserLockToken } from "../browserSession.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import { SHARED_DOUDIAN_RULES_JS } from "../ego/sharedRulesSnippet.ts";
import { DOUDIAN_PICKED_UP_ROW_RE } from "../rules/doudianRiskRules.ts";
import { DEFAULT_PRIMARY_CARRIER } from "../rules/shipDefaults.ts";
import { TASK_POLICIES, type WorkstationTaskKind } from "../taskQueue.ts";
import { runDispatchWaveWriter } from "../writers/dispatchWriter.ts";
import { runProductCloneWriter } from "../writers/productCloneWriter.ts";
import { runStockDrawerSyncWriter } from "../writers/stockDrawerWriter.ts";
import { makeDispatchGroup, makeDraftSpec, makeGoodSnap, makeTransport, withTestBrowserLock } from "./_helpers.ts";

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXCLUDE_DIRS = new Set(["__tests__", "__repro__", "node_modules", "dist"]);

function walkProdTsFiles(dir: string, exts: readonly string[] = [".ts"]): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkProdTsFiles(full, exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out.sort();
}

void test("Workstation architecture guard: in-page PICKED_UP_RE stays identical to single-source DOUDIAN_PICKED_UP_ROW_RE across all workstation files", () => {
  const matches: Array<{ rel: string; source: string }> = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    const src = fs.readFileSync(abs, "utf8");
    for (const m of src.matchAll(/const PICKED_UP_RE\s*=\s*(\/[^/\n]+\/);/g)) {
      if (m[1]) matches.push({ rel, source: m[1].slice(1, -1) });
    }
  }
  assert.ok(matches.length >= 1, "Expected at least one literal in-page PICKED_UP_RE in packages/workstation/src");
  for (const hit of matches) {
    assert.equal(
      hit.source,
      DOUDIAN_PICKED_UP_ROW_RE.source,
      `${hit.rel}: in-page PICKED_UP_RE drifted from rules/doudianRiskRules.ts DOUDIAN_PICKED_UP_ROW_RE`,
    );
  }
});

void test("Workstation architecture guard: SHARED_DOUDIAN_RULES_JS embeds content-hash __version check", () => {
  assert.match(SHARED_DOUDIAN_RULES_JS, /const _rv = "[0-9a-f]{12}";/);
  assert.match(SHARED_DOUDIAN_RULES_JS, /globalThis\[_rk\]\.__version === _rv/);
  assert.match(SHARED_DOUDIAN_RULES_JS, /__version:\s*_rv/);
});

void test("Workstation architecture guard: TASK_POLICIES covers every WorkstationTaskKind and locks create_product non-retryable", () => {
  const expectedKinds: readonly WorkstationTaskKind[] = [
    "sync_orders",
    "sync_stock",
    "dispatch",
    "reconcile",
    "address_sync",
    "create_product",
  ];
  assert.deepEqual(Object.keys(TASK_POLICIES).sort(), [...expectedKinds].sort());
  assert.equal(TASK_POLICIES.create_product.retryable, false);
  assert.equal(TASK_POLICIES.create_product.defaultMaxAttempts, 1);
  assert.equal(TASK_POLICIES.create_product.onCrash, "dead_letter");
  assert.equal(TASK_POLICIES.dispatch.onCrash, "reconcile_first");
  assert.ok((TASK_POLICIES.dispatch.confirmationTtlMs ?? 0) > 0);
});

void test("Workstation architecture guard: no file under ego/ ever falls back to tasks[0]/arr[0]/list[0]/task_list[0] in export status pollers", () => {
  const egoDir = path.join(SRC_DIR, "ego");
  const violations: string[] = [];
  for (const abs of walkProdTsFiles(egoDir)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    const src = fs.readFileSync(abs, "utf8");
    if (/RESUME_TASK_ID\s*\?\s*null\s*:\s*(?:tasks|arr|list)\[0\]/.test(src)) violations.push(`${rel}: RESUME_TASK_ID fallback to [0]`);
    if (/taskId\s*\?\s*\([^)]+\|\|\s*null\)\s*:\s*\(list\[0\]/.test(src)) violations.push(`${rel}: taskId fallback to list[0]`);
    if (/\.find\([^)]+\)\s*\|\|\s*(?:tasks|arr|list)\[0\]/.test(src)) violations.push(`${rel}: .find(...) || [0] fallback`);
    if (/task_list[^;\n]*\[0\]/.test(src)) violations.push(`${rel}: task_list[0] fallback`);
    if (src.includes("/order/torder/exportHistory?")) violations.push(`${rel}: forbidden /order/torder/exportHistory fallback`);
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: default carrier literal is centralized in rules/shipDefaults.ts", () => {
  assert.equal(DEFAULT_PRIMARY_CARRIER, "韵达快递");
  const violations: string[] = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    if (rel === "rules/shipDefaults.ts") continue;
    const src = fs.readFileSync(abs, "utf8");
    if (src.includes(`"${DEFAULT_PRIMARY_CARRIER}"`)) {
      violations.push(`${rel}: use DEFAULT_PRIMARY_CARRIER from rules/shipDefaults.ts instead of literal "${DEFAULT_PRIMARY_CARRIER}"`);
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: server.ts task executor enforces exhaustive never check on task.kind", () => {
  const serverSrc = fs.readFileSync(path.join(SRC_DIR, "server.ts"), "utf8");
  assert.match(serverSrc, /switch\s*\(\s*task\.kind\s*\)/);
  assert.match(serverSrc, /const\s+_exhaustive:\s*never\s*=\s*task\.kind/);
});

type WorkstationRatchetModule = {
  checkRatchet: (opts?: { packages?: readonly string[]; checkR6?: boolean }) => {
    ok: boolean;
    violations: string[];
  };
};

async function loadWorkstationRatchet(): Promise<WorkstationRatchetModule> {
  const rootDir = path.resolve(SRC_DIR, "../../..");
  const url = pathToFileURL(path.join(rootDir, "scripts/audit/ratchet.mjs")).href;
  return (await import(url)) as WorkstationRatchetModule;
}

void test("Workstation ratchet guard: swallowed-error count stays <= scripts/audit/ratchet-baseline.json", async () => {
  const { checkRatchet } = await loadWorkstationRatchet();
  const res = checkRatchet({ packages: ["workstation"], checkR6: false });
  const swallowedViolations = res.violations.filter((v) => v.startsWith("swallowedErrors."));
  assert.deepEqual(swallowedViolations, [], swallowedViolations.join("\n"));
});

void test("Workstation ratchet guard: watched file line counts and 1200-line ceiling stay <= scripts/audit/ratchet-baseline.json", async () => {
  const { checkRatchet } = await loadWorkstationRatchet();
  const res = checkRatchet({ packages: ["workstation"], checkR6: false });
  const lineViolations = res.violations.filter(
    (v) => v.startsWith("watchedFileLines[") || v.startsWith("maxFileLines[") || v.startsWith("fileLineAllowlist["),
  );
  assert.deepEqual(lineViolations, [], lineViolations.join("\n"));
});

type LexerModule = {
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

function parseEgoTransportMutatingMethods(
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

async function loadJsLexer(): Promise<LexerModule> {
  const rootDir = path.resolve(SRC_DIR, "../../..");
  return (await import(pathToFileURL(path.join(rootDir, "scripts/audit/js-lexer.mjs")).href)) as LexerModule;
}

void test("Workstation architecture guard: zero duplicated risk/auth regexes across workstation (incl. openApiDriver/selfCheck/ego) and 3-layer parity with @wxtz/shared riskTokens", async () => {
  const { lexJsTs } = await loadJsLexer();
  const {
    DOUDIAN_CAPTCHA_BIZ_CODE,
    DOUDIAN_RATE_LIMIT_BIZ_CODE,
    DOUDIAN_WEB_AUTH_BIZ_CODES,
    classifyWorkstationFault,
  } = await import("@wxtz/shared");
  const { classifyDoudianApiRisk } = await import("../ego/riskGuard.ts");
  const { formatDoudianRiskError } = await import("../rules/doudianRiskRules.ts");

  const STRICT_RISK_LITERAL_RE =
    /\/[^/\n]*(?:AUTH_EXPIRED|CAPTCHA_REQUIRED|verify_?center|bdturing|biz_code_40001[23]|登录已失效|登录失效|secsdk-captcha)[^/\n]*\/[gimsuy]*/g;
  const BROAD_RISK_LITERAL_RE =
    /\/[^/\n]*(?:AUTH_EXPIRED|CAPTCHA_REQUIRED|verify_?center|bdturing|biz_code_40001[23]|登录已失效|登录失效|secsdk-captcha|安全验证|滑块)[^/\n]*\/[gimsuy]*/g;
  const STRICT_RISK_TOKEN_RE =
    /(?:AUTH_EXPIRED|CAPTCHA_REQUIRED|verify_?center|bdturing|biz_code_40001[23]|登录已失效|登录失效|secsdk-captcha)/;
  const BROAD_RISK_TOKEN_RE =
    /(?:AUTH_EXPIRED|CAPTCHA_REQUIRED|verify_?center|bdturing|biz_code_40001[23]|登录已失效|登录失效|secsdk-captcha|安全验证|滑块)/;

  const isBroadScope = (rel: string) =>
    rel.startsWith("writers/")
    || rel.startsWith("engine/")
    || rel.startsWith("drivers/")
    || rel === "selfCheck.ts"
    || rel === "ego/riskGuard.ts"
    || rel === "ego/exportCenterDriver.ts"
    || rel === "ego/inPageSnippets.ts";

  const scanRiskRegexDup = (rel: string, rawSrc: string): string[] => {
    const out: string[] = [];
    const literalRe = isBroadScope(rel) ? BROAD_RISK_LITERAL_RE : STRICT_RISK_LITERAL_RE;
    const tokenRe = isBroadScope(rel) ? BROAD_RISK_TOKEN_RE : STRICT_RISK_TOKEN_RE;
    const checkCode = (code: string, suffix = "") => {
      const lit = code.match(literalRe);
      if (lit) {
        out.push(
          `${rel}${suffix}: duplicated risk/auth regex literal (${lit[0].slice(0, 60)}); import single-source rules from @wxtz/shared (doudian/riskTokens.ts) or rules/doudianRiskRules.ts`,
        );
      }
      for (const m of code.matchAll(/\bnew\s+RegExp\s*\(\s*([^)]+)\)/g)) {
        if (tokenRe.test(m[1] ?? "")) {
          out.push(
            `${rel}${suffix}: duplicated risk/auth new RegExp(${(m[1] ?? "").slice(0, 60)}); delegate to @wxtz/shared riskTokens or rules/doudianRiskRules.ts`,
          );
        }
      }
    };
    const lex = lexJsTs(rawSrc);
    checkCode(lex.codeNoComments);
    for (const tpl of lex.templateBodies) {
      checkCode(lexJsTs(tpl.raw).codeNoComments, `:${tpl.startLine}`);
    }
    return out;
  };

  // RED proofs on real past mistakes across openApiDriver, selfCheck, ego/riskGuard, and egoDriver
  assert.ok(scanRiskRegexDup("drivers/openApiDriver.ts", `const isCaptcha = /captcha|verify|bdturing|滑动|安全验证|风控/i.test(snippet);`).length >= 1);
  assert.ok(scanRiskRegexDup("selfCheck.ts", `const isRisk = /AUTH_EXPIRED|CAPTCHA_REQUIRED|滑块|安全验证|登录已失效/i.test(msg);`).length >= 1);
  assert.ok(scanRiskRegexDup("ego/riskGuard.ts", "const s = `if (/verifycenter|verify_center|bdturing|安全验证|滑块|captcha/i.test(head)) {}`;").length >= 1);
  assert.ok(scanRiskRegexDup("egoDriver.ts", "const s = `if (/登录已失效|登录失效|登录已过期|重新扫码登录/.test(t)) {}`;").length >= 1);

  // 3-layer parity proof: riskGuard -> doudianRiskRules -> faultClassifier stay aligned on all canonical codes & tokens
  for (const authCode of [...DOUDIAN_WEB_AUTH_BIZ_CODES, "600010901"]) {
    const apiRisk = classifyDoudianApiRisk({ status: 200, body: { sub_code: authCode } });
    assert.equal(apiRisk.kind, "auth_expired", `riskGuard missed auth code ${authCode}`);
    assert.match(formatDoudianRiskError(apiRisk.reason) ?? "", /^AUTH_EXPIRED:/, `doudianRiskRules missed ${apiRisk.reason}`);
    assert.equal(classifyWorkstationFault(apiRisk.reason).code, "DOUDIAN_AUTH_EXPIRED", `faultClassifier missed ${apiRisk.reason}`);
  }
  const capRisk = classifyDoudianApiRisk({ status: 200, body: { status_code: DOUDIAN_CAPTCHA_BIZ_CODE } });
  assert.equal(capRisk.kind, "captcha");
  assert.match(formatDoudianRiskError(capRisk.reason) ?? "", /^CAPTCHA_REQUIRED:/);
  assert.equal(classifyWorkstationFault(capRisk.reason).code, "DOUDIAN_RISK_CHALLENGE");

  const rateRisk = classifyDoudianApiRisk({ status: 200, body: { st: DOUDIAN_RATE_LIMIT_BIZ_CODE } });
  assert.equal(rateRisk.kind, "captcha");
  assert.match(formatDoudianRiskError(rateRisk.reason) ?? "", /^CAPTCHA_REQUIRED:/);
  assert.equal(classifyWorkstationFault(rateRisk.reason).code, "DOUDIAN_RATE_LIMITED");

  for (const verifyToken of ["verifycenter", "verify_center", "decision_PRE_VERIFY_POST"]) {
    assert.match(formatDoudianRiskError(verifyToken) ?? "", /^CAPTCHA_REQUIRED:/, `doudianRiskRules missed ${verifyToken}`);
    assert.equal(classifyWorkstationFault(verifyToken).code, "DOUDIAN_RISK_CHALLENGE", `faultClassifier missed ${verifyToken}`);
  }

  // Live codebase scan across ALL workstation production files (zero legacy exemptions)
  const violations: string[] = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    if (rel === "rules/doudianRiskRules.ts") continue;
    violations.push(...scanRiskRegexDup(rel, fs.readFileSync(abs, "utf8")));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: EVERY non-readonly method on EgoBrowserTransport (incl. merged interfaces, generic methods, arrow props, and function-type-alias props) requires non-optional BrowserLockToken and enforces assertBrowserLockToken", async () => {
  const { lexJsTs, extractBalancedAligned } = await loadJsLexer();
  const files: VirtualSourceFile[] = walkProdTsFiles(SRC_DIR).map((abs) => ({
    rel: path.relative(SRC_DIR, abs).replace(/\\/g, "/"),
    raw: fs.readFileSync(abs, "utf8"),
  }));
  const lexed = files.map((f) => {
    const lex = lexJsTs(f.raw);
    return { rel: f.rel, codeOnly: lex.codeOnly, codeNoComments: lex.codeNoComments };
  });
  const { mutatingMethods } = parseEgoTransportMutatingMethods(lexed, extractBalancedAligned);
  assert.ok(mutatingMethods.length >= 7, `Expected >=7 mutating methods on EgoBrowserTransport, found ${mutatingMethods.map((m) => m.name).join(", ")}`);
  const violations = await scanEgoBrowserTransportLockViolations(files);
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: BrowserSession has single-owner wiring, forbids rogue instantiations, and rejects cross-session tokens at runtime", async () => {
  const files: VirtualSourceFile[] = walkProdTsFiles(SRC_DIR).map((abs) => ({
    rel: path.relative(SRC_DIR, abs).replace(/\\/g, "/"),
    raw: fs.readFileSync(abs, "utf8"),
  }));
  const ctorViolations = await scanBrowserSessionCtorViolations(files);
  assert.deepEqual(ctorViolations, [], ctorViolations.join("\n"));

  const serverSrc = fs.readFileSync(path.join(SRC_DIR, "server.ts"), "utf8");
  assert.match(serverSrc, /new\s+DoudianEgoCdpDriver\s*\(\{[\s\S]{0,600}\bbrowserSession\b/, "server.ts must pass shared browserSession into DoudianEgoCdpDriver");
  assert.match(serverSrc, /new\s+WorkstationAutopilotEngine\s*\(\{[\s\S]{0,600}\bbrowserSession\b/, "server.ts must pass shared browserSession into WorkstationAutopilotEngine");

  // Runtime behavior proof: engine inherits egoDriver's single BrowserSession, blocks concurrent access, AND rejects tokens minted by a rogue BrowserSession
  const sharedDriver = new DoudianEgoCdpDriver({
    transport: makeTransport({
      async triggerExportReport({ reportKind }) {
        return { ok: true, reportKind, status: "queued" };
      },
    }),
  });
  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: sharedDriver });
  const engine = new WorkstationAutopilotEngine({ adapter, egoDriver: sharedDriver, deferAutostart: true });
  try {
    await sharedDriver.getBrowserSession().runExclusive("driver_op", async () => {
      assert.equal(engine.isRunning(), true, "engine.isRunning() must observe active lock held by egoDriver's shared BrowserSession");
      await assert.rejects(
        () => engine.triggerExportAndIngest("orders"),
        /工作站正忙|BROWSER_BUSY|正在执行/,
        "concurrent engine browser op must fail while egoDriver holds the shared BrowserSession lock",
      );
      // Interrogate Finding 5 proof: token from a rogue BrowserSession must be rejected with BROWSER_SESSION_SPLIT_OWNER
      await new BrowserSession().runExclusive("rogue_sidecar", async (rogueToken) => {
        await assert.rejects(
          () => sharedDriver.triggerExportReport({
            reportKind: "orders",
            startSec: 1700000000,
            endSec: 1700003600,
            saveDir: "/tmp",
            lockToken: rogueToken,
          }),
          /BROWSER_SESSION_SPLIT_OWNER/,
          "egoDriver.triggerExportReport must reject a lockToken minted by a different BrowserSession",
        );
        await assert.rejects(
          () => sharedDriver.cancelScheduledPickup({
            externalOrderId: toOutboundDoudianOrderId("ORD_ROGUE"),
            trackingNo: "YT_ROGUE",
            lockToken: rogueToken,
          }),
          /BROWSER_SESSION_SPLIT_OWNER/,
          "egoDriver.cancelScheduledPickup must reject a lockToken minted by a different BrowserSession",
        );
      });
    });
  } finally {
    engine.dispose();
  }

  // Runtime behavior proof: explicitly passing a distinct BrowserSession throws BROWSER_SESSION_SPLIT_OWNER
  const otherSession = new BrowserSession();
  assert.throws(
    () => new WorkstationAutopilotEngine({ adapter, egoDriver: sharedDriver, browserSession: otherSession, deferAutostart: true }),
    /BROWSER_SESSION_SPLIT_OWNER/,
  );
});

void test("Workstation behavior guard: unified doudianRiskRules catches biz_code_400013 across all 3 writers and rejects forged BrowserLockToken", async () => {
  const locators = loadEffectiveLocators();
  const forgedToken = { opName: "forged", acquiredAt: Date.now() } as unknown as BrowserLockToken;
  const cliTransport = createEgoCliTransport({ doudianOrigin: "http://127.0.0.1:3905" });

  await assert.rejects(
    () => cliTransport.executeCloneListing({ cloneUrl: "http://127.0.0.1:3905/ffa/g/create", spec: makeDraftSpec("TZ-LOCK-01"), locators: locators.writers.productClone, lockToken: forgedToken }),
    /BROWSER_LOCK_REQUIRED/,
  );
  await assert.rejects(
    () => cliTransport.executeAddressModalPrefill({
      input: { alias: "D1-ZJ26001-林姨", contactPhone: "13800001111", province: "浙江省", city: "杭州市", district: "西湖区", detail: "测试路1号", smartFillLine: "D1-ZJ26001-林姨 13800001111 浙江省杭州市西湖区测试路1号" },
      locators: locators.writers.addressModal,
      lockToken: forgedToken,
    }),
    /BROWSER_LOCK_REQUIRED/,
  );
  await assert.rejects(
    () => cliTransport.triggerExportReport!({
      reportKind: "orders",
      startSec: 1700000000,
      endSec: 1700003600,
      saveDir: "/tmp",
      lockToken: forgedToken,
    }),
    /BROWSER_LOCK_REQUIRED/,
  );

  // Past drift proof: biz_code_400013 previously missed CAPTCHA_REQUIRED in productCloneWriter, stockDrawerWriter, and dispatchWriter
  await assert.rejects(
    () => withTestBrowserLock((lockToken) => runProductCloneWriter(makeDraftSpec("TZ-RISK-400013"), {
      locators,
      lockToken,
      transport: makeTransport({
        async executeCloneListing() {
          return { ok: false, mode: "SaveDraft", readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] }, checkPassed: false, checkMessages: [], error: "biz_code_400013" };
        },
      }),
    })),
    /CAPTCHA_REQUIRED: biz_code_400013/,
  );
  await assert.rejects(
    () => withTestBrowserLock((lockToken) => runStockDrawerSyncWriter([{ skuCode: "TZ-RISK-400013", targetStock: 5, currentShelfStock: 1 }], {
      locators,
      lockToken,
      currentProducts: [],
      transport: makeTransport({
        async executeStockDrawerUpdate({ skuCode }) {
          return { ok: false, skuCode, error: "biz_code_400013" };
        },
      }),
    })),
    /CAPTCHA_REQUIRED: biz_code_400013/,
  );
  await assert.rejects(
    () => withTestBrowserLock((lockToken) => runDispatchWaveWriter({
      locators,
      lockToken,
      groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26001", orderIds: ["6963000000000010001"] })],
      liveRefundedOrderIds: [],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      transport: makeTransport({
        async executeOnlinePostGroup() {
          return { ok: false, firstSnapshot: makeGoodSnap(["6963000000000010001"], "ZJ26001"), submitted: false, capturedTrackingNos: [], steps: [], error: "biz_code_400013" };
        },
      }),
    }, { mode: "full_auto" })),
    /CAPTCHA_REQUIRED: biz_code_400013/,
  );
});

void test("Workstation ratchet guard: R6 class bans stay <= scripts/audit/ratchet-baseline.json", async () => {
  const { checkRatchet } = await loadWorkstationRatchet();
  const res = checkRatchet({ packages: ["workstation"], checkR6: true });
  const r6Violations = res.violations.filter((v) => v.startsWith("r6ClassBans."));
  assert.deepEqual(r6Violations, [], r6Violations.join("\n"));
});

void test("Workstation architecture guard: Doudian biz-code extraction uses single-source @wxtz/shared bizCode helpers everywhere", async () => {
  const { lexJsTs } = await loadJsLexer();
  const {
    DOUDIAN_BIZ_CODE_FIELDS,
    DOUDIAN_BIZ_CODE_JS_SNIPPET,
    findFirstNonZeroDoudianBizCode,
  } = await import("@wxtz/shared");

  const HAND_ROLLED_BIZ_CODE_RE =
    /\[\s*(?:[\w$?.]+\.(?:code|st|err_no|errno|status_code|sub_code)\s*,\s*){2,}[\w$?.]+\.(?:code|st|err_no|errno|status_code|sub_code)\s*\]|\b[\w$?.]+\.(?:code|st|err_no|errno|status_code|sub_code)\s*\?\?\s*[\w$?.]+\.(?:code|st|err_no|errno|status_code|sub_code)\s*\?\?\s*[\w$?.]+\.(?:code|st|err_no|errno|status_code|sub_code)/;

  const scanBizCodeDup = (rel: string, rawSrc: string): string[] => {
    const out: string[] = [];
    const lex = lexJsTs(rawSrc);
    const hitOuter = lex.codeNoComments.match(HAND_ROLLED_BIZ_CODE_RE);
    if (hitOuter) {
      out.push(`${rel}: hand-rolled Doudian biz-code list (${hitOuter[0].slice(0, 80)}); use findFirstNonZeroDoudianBizCode / extractDoudianBizCodeEntries / DOUDIAN_BIZ_CODE_JS_SNIPPET from "@wxtz/shared"`);
    }
    for (const tpl of lex.templateBodies) {
      const inner = lexJsTs(tpl.raw).codeNoComments;
      const hitInner = inner.match(HAND_ROLLED_BIZ_CODE_RE);
      if (hitInner) {
        out.push(`${rel}:${tpl.startLine}: hand-rolled in-page Doudian biz-code list (${hitInner[0].slice(0, 80)}); use firstNonZeroDoudianBizCode / extractDoudianBizCodes from DOUDIAN_BIZ_CODE_JS_SNIPPET`);
      }
    }
    return out;
  };

  // RED proofs on real past mistakes from pre-014fa68 ariaHealer.ts and ego/riskGuard.ts
  assert.ok(
    scanBizCodeDup("ariaHealer.ts", `for (const rc of [body.code, body.errno, body.err_no, body.status_code]) { void rc; }`).length >= 1,
    "Must catch hand-rolled [body.code, body.errno, body.err_no, body.status_code] array that dropped st/sub_code",
  );
  assert.ok(
    scanBizCodeDup("ego/riskGuard.ts", "export const s = `const rc = r.body.code ?? r.body.st ?? r.body.err_no ?? r.body.errno;`;").length >= 1,
    "Must catch hand-rolled in-page nullish chain that dropped status_code/sub_code",
  );

  // Behavior parity: Node & in-page snippet both detect non-zero across every canonical field
  const inPageFn = new Function(`${DOUDIAN_BIZ_CODE_JS_SNIPPET}\nreturn firstNonZeroDoudianBizCode;`)() as (body: unknown) => string | undefined;
  for (const field of DOUDIAN_BIZ_CODE_FIELDS) {
    assert.equal(findFirstNonZeroDoudianBizCode({ [field]: 400012 }), "400012", `Node helper missed field ${field}`);
    assert.equal(inPageFn({ [field]: 400012 }), "400012", `In-page snippet missed field ${field}`);
  }

  // Live codebase check across workstation + shared (excluding single-source bizCode.ts)
  const violations: string[] = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    violations.push(...scanBizCodeDup(`packages/workstation/src/${rel}`, fs.readFileSync(abs, "utf8")));
  }
  const sharedDir = path.resolve(SRC_DIR, "../../shared/src");
  for (const abs of walkProdTsFiles(sharedDir)) {
    const rel = path.relative(sharedDir, abs).replace(/\\/g, "/");
    if (rel === "doudian/bizCode.ts") continue;
    violations.push(...scanBizCodeDup(`packages/shared/src/${rel}`, fs.readFileSync(abs, "utf8")));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: Doudian /ffa/ page URLs come from single-source @wxtz/shared DOUDIAN_PAGE_URLS and stay synced with doudian-locators.json", async () => {
  const { lexJsTs } = await loadJsLexer();
  const { DOUDIAN_PAGE_URLS } = await import("@wxtz/shared");

  const HARDCODED_FFA_URL_RE = /https:\/\/fxg\.jinritemai\.com\/ffa\/[^\s"'`)]+/g;
  const scanHardcodedFfaUrls = (rel: string, rawSrc: string): string[] => {
    const { codeNoComments } = lexJsTs(rawSrc);
    const hits = codeNoComments.match(HARDCODED_FFA_URL_RE) ?? [];
    return hits.map(
      (u) => `${rel}: hardcoded Doudian page URL "${u}" — import DOUDIAN_PAGE_URLS from "@wxtz/shared" instead`,
    );
  };

  // RED proofs on real pre-014fa68 drifted URLs in exportCenterDriver.ts & egoDriver.ts
  assert.ok(
    scanHardcodedFfaUrls("ego/exportCenterDriver.ts", `export const U = { aftersales: "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list" };`).length === 1,
    "Must catch stale hardcoded aftersales URL",
  );
  assert.ok(
    scanHardcodedFfaUrls("ego/exportCenterDriver.ts", `export const U = { parcels: "https://fxg.jinritemai.com/ffa/morder/logistics/parcelcenter" };`).length === 1,
    "Must catch stale hardcoded parcelcenter URL",
  );
  assert.ok(
    scanHardcodedFfaUrls("ego/frontierListener.ts", "const s = `await page.goto(\"https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up\");`;").length === 1,
    "Must catch hardcoded /ffa/ URL inside template literal",
  );

  // Parity proof against doudian-locators.json
  const locators = loadEffectiveLocators();
  assert.equal(locators.passiveJsonEndpoints.goodsList?.pageUrl, DOUDIAN_PAGE_URLS.goodsList);
  assert.equal(locators.passiveJsonEndpoints.orderList?.pageUrl, DOUDIAN_PAGE_URLS.orderList);
  assert.equal(locators.passiveJsonEndpoints.aftersaleList?.pageUrl, DOUDIAN_PAGE_URLS.aftersaleList);
  assert.equal(locators.passiveJsonEndpoints.parcelCenter?.pageUrl, DOUDIAN_PAGE_URLS.parcelCenter);
  assert.equal(locators.passiveJsonEndpoints.addressList?.pageUrl, DOUDIAN_PAGE_URLS.addressList);
  assert.equal(locators.passiveJsonEndpoints.shippingBill?.pageUrl, DOUDIAN_PAGE_URLS.shippingBill);
  assert.ok(
    String(locators.writers.productClone.cloneUrlTemplate ?? "").startsWith(`${DOUDIAN_PAGE_URLS.goodsCreate}?`),
    "doudian-locators.json productClone.cloneUrlTemplate drifted from DOUDIAN_PAGE_URLS.goodsCreate",
  );
  assert.equal(locators.writers.productClone.xlsxToolsUrl, DOUDIAN_PAGE_URLS.goodsTools);
  assert.equal(locators.writers.stockDrawer.goodsListUrl, DOUDIAN_PAGE_URLS.goodsList);
  assert.equal(locators.writers.stockDrawer.xlsxStockUrl, DOUDIAN_PAGE_URLS.stockManageList);
  assert.equal(locators.writers.onlinePost.pageUrl, DOUDIAN_PAGE_URLS.onlinePost);
  assert.equal(locators.writers.addressModal.pageUrl, DOUDIAN_PAGE_URLS.addressList);

  // Live codebase check across workstation + shared (excluding single-source urls.ts)
  const violations: string[] = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    violations.push(...scanHardcodedFfaUrls(`packages/workstation/src/${rel}`, fs.readFileSync(abs, "utf8")));
  }
  const sharedDir = path.resolve(SRC_DIR, "../../shared/src");
  for (const abs of walkProdTsFiles(sharedDir)) {
    const rel = path.relative(sharedDir, abs).replace(/\\/g, "/");
    if (rel === "doudian/urls.ts") continue;
    violations.push(...scanHardcodedFfaUrls(`packages/shared/src/${rel}`, fs.readFileSync(abs, "utf8")));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: synthetic child order ID suffix logic lives solely in @wxtz/shared orderIdentity.ts", async () => {
  const { lexJsTs } = await loadJsLexer();
  const { hasSyntheticChildSuffix, stripSyntheticChildSuffix } = await import("@wxtz/shared");

  const INLINE_SUFFIX_RE = /\/_\\d\+\$\//;
  const LOCAL_STRIP_DEF_RE = /\b(?:function\s+(?:strip|has)SyntheticChildSuffix|const\s+(?:strip|has)SyntheticChildSuffix\s*=)/;

  const scanSyntheticChildDup = (rel: string, rawSrc: string): string[] => {
    const out: string[] = [];
    const { codeNoComments } = lexJsTs(rawSrc);
    if (LOCAL_STRIP_DEF_RE.test(codeNoComments)) {
      out.push(`${rel}: duplicate local stripSyntheticChildSuffix definition — import stripSyntheticChildSuffix from "@wxtz/shared"`);
    }
    if (INLINE_SUFFIX_RE.test(codeNoComments)) {
      out.push(`${rel}: inline /_\\d+$/ regex — use hasSyntheticChildSuffix / stripSyntheticChildSuffix from "@wxtz/shared" (doudian/orderIdentity.ts)`);
    }
    return out;
  };

  // RED proofs on real past duplicates across dispatchWalReconciler, egoCdpDriver, selfCheck, and admin
  assert.ok(scanSyntheticChildDup("drivers/dispatchWalReconciler.ts", `function stripSyntheticChildSuffix(id: string) { return id.replace(/_\\d+$/, ""); }`).length >= 2);
  assert.ok(scanSyntheticChildDup("drivers/egoCdpDriver.ts", `const stripSyntheticChildSuffix = (oid: string): string => oid.replace(/_\\d+$/, "");`).length >= 2);
  assert.ok(scanSyntheticChildDup("selfCheck.ts", `const stripped = clean.replace(/_\\d+$/, "");`).length === 1);
  assert.ok(scanSyntheticChildDup("routes/admin.ts", `pkg.externalOrderIds.some((id) => /_\\d+$/.test(id));`).length === 1);
  assert.ok(scanSyntheticChildDup("packages/admin/src/douyinCsvParse.js", `const stripSyntheticChildSuffix = (id) => id.replace(/_\\d+$/, "");`).length >= 2);

  // Behavior sanity
  assert.equal(hasSyntheticChildSuffix("6948500000000000300_2"), true);
  assert.equal(hasSyntheticChildSuffix("6948500000000000300"), false);
  assert.equal(stripSyntheticChildSuffix(" 6948500000000000300_2 "), "6948500000000000300");

  // Live codebase check across shared, cloud, workstation, and admin (excluding single-source orderIdentity.ts and generated sharedDoudianRules.js)
  const rootDir = path.resolve(SRC_DIR, "../../..");
  const scanSpecs: Array<{ dir: string; exts: readonly string[] }> = [
    { dir: path.join(rootDir, "packages/shared/src"), exts: [".ts"] },
    { dir: path.join(rootDir, "packages/cloud/src"), exts: [".ts"] },
    { dir: path.join(rootDir, "packages/workstation/src"), exts: [".ts"] },
    { dir: path.join(rootDir, "packages/admin/src"), exts: [".js"] },
  ];
  const violations: string[] = [];
  for (const { dir, exts } of scanSpecs) {
    for (const abs of walkProdTsFiles(dir, exts)) {
      const rel = path.relative(rootDir, abs).replace(/\\/g, "/");
      if (rel === "packages/shared/src/doudian/orderIdentity.ts" || rel === "packages/admin/src/sharedDoudianRules.js" || rel === "packages/admin/src/sharedDoudianCsvParse.js") continue;
      violations.push(...scanSyntheticChildDup(rel, fs.readFileSync(abs, "utf8")));
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: canonical Doudian API endpoints come from single-source @wxtz/shared DOUDIAN_API_ENDPOINTS", async () => {
  const { lexJsTs } = await loadJsLexer();
  const { DOUDIAN_API_ENDPOINTS } = await import("@wxtz/shared");

  // Endpoints fully centralized across all workstation source files (zero exemptions)
  const STRICT_ENDPOINTS = [
    DOUDIAN_API_ENDPOINTS.productList,
    DOUDIAN_API_ENDPOINTS.productCheckReqComplete,
    DOUDIAN_API_ENDPOINTS.orderSearchList,
    DOUDIAN_API_ENDPOINTS.orderTabCount,
    DOUDIAN_API_ENDPOINTS.orderExport,
    DOUDIAN_API_ENDPOINTS.orderPackageConfig,
    DOUDIAN_API_ENDPOINTS.onlineSendExpressInfo,
    DOUDIAN_API_ENDPOINTS.onlineSendCheck,
    DOUDIAN_API_ENDPOINTS.onlineSendTrackingMatch,
    DOUDIAN_API_ENDPOINTS.onlineSendCreateAndDeliver,
    DOUDIAN_API_ENDPOINTS.onlineSendCancelTrackNos,
    DOUDIAN_API_ENDPOINTS.onlineSendSearchPackageList,
    DOUDIAN_API_ENDPOINTS.aftersaleList,
    DOUDIAN_API_ENDPOINTS.aftersaleCounts,
    DOUDIAN_API_ENDPOINTS.parcelPackageList,
    DOUDIAN_API_ENDPOINTS.parcelFastTagInfo,
    DOUDIAN_API_ENDPOINTS.parcelExceptionAggr,
    DOUDIAN_API_ENDPOINTS.addressAfterSaleList,
    DOUDIAN_API_ENDPOINTS.addressPreCheck,
    DOUDIAN_API_ENDPOINTS.settlementQueryList,
  ];
  const ALL_ENDPOINTS = Object.values(DOUDIAN_API_ENDPOINTS);

  const scanEndpointLiterals = (rel: string, rawSrc: string, endpoints: readonly string[]): string[] => {
    const out: string[] = [];
    const { codeNoComments } = lexJsTs(rawSrc);
    for (const ep of endpoints) {
      if (codeNoComments.includes(ep)) {
        out.push(`${rel}: hardcoded Doudian API endpoint "${ep}" — import DOUDIAN_API_ENDPOINTS from "@wxtz/shared" instead`);
      }
    }
    return out;
  };

  // RED proofs on past duplicated literals in drivers and in-page snippets
  assert.ok(
    scanEndpointLiterals("drivers/egoCdpDriver.ts", `assertMatchedJson(cap, "/shopuser/power/getPackageList", "a", "b", "c");`, STRICT_ENDPOINTS).length === 1,
    "Must catch hardcoded /shopuser/power/getPackageList literal",
  );
  assert.ok(
    scanEndpointLiterals("egoDriver.ts", "const js = `await safeFetchJson(\"/api/order/searchlist?page=0\");`;", STRICT_ENDPOINTS).length === 1,
    "Must catch hardcoded /api/order/searchlist inside template literal",
  );
  assert.ok(
    scanEndpointLiterals("ego/riskForensics.ts", `heavyPathPrefixes: ["/product/tproduct/previewOnline", "/product/tproduct/create"]`, ALL_ENDPOINTS).length === 2,
    "Must catch hardcoded productPreviewOnline/productCreate literals in ego/riskForensics.ts",
  );

  const violations: string[] = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    violations.push(...scanEndpointLiterals(`packages/workstation/src/${rel}`, fs.readFileSync(abs, "utf8"), ALL_ENDPOINTS));
  }
  const sharedDir = path.resolve(SRC_DIR, "../../shared/src");
  for (const abs of walkProdTsFiles(sharedDir)) {
    const rel = path.relative(sharedDir, abs).replace(/\\/g, "/");
    if (rel === "doudian/endpoints.ts") continue;
    violations.push(...scanEndpointLiterals(`packages/shared/src/${rel}`, fs.readFileSync(abs, "utf8"), ALL_ENDPOINTS));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: DoudianOutboundOrderId blocks DoudianSyntheticSlotId at compile time and normalizes outbound IDs at runtime", async () => {
  const {
    formatOutboundDoudianOrderIds,
    parseDoudianExternalOrderId,
    toOutboundDoudianOrderId,
  } = await import("@wxtz/shared");

  // Compile-time type proof: synthetic slot ID MUST NOT be assignable to DoudianOutboundOrderId
  const parsedSynth = parseDoudianExternalOrderId("6948500000000000300_2", "6948500000000000300");
  assert.equal(parsedSynth.kind, "synthetic_slot");
  const synthId: DoudianSyntheticSlotId = parsedSynth.rawId;
  // @ts-expect-error DoudianSyntheticSlotId cannot be assigned directly to DoudianOutboundOrderId
  const _rejectedSyntheticOutbound: DoudianOutboundOrderId = synthId;
  void _rejectedSyntheticOutbound;

  // Valid branded assignments compile cleanly
  const validShop: DoudianOutboundOrderId = parsedSynth.parentId as DoudianShopOrderId;
  const parsedReal = parseDoudianExternalOrderId("6948500000000000399", "6948500000000000300");
  assert.equal(parsedReal.kind, "real_child");
  const validReal: DoudianOutboundOrderId = parsedReal.rawId as DoudianRealSkuOrderId;
  assert.equal(validShop, "6948500000000000300");
  assert.equal(validReal, "6948500000000000399");

  // Runtime boundary normalization proofs
  assert.equal(toOutboundDoudianOrderId("6948500000000000300_2"), "6948500000000000300");
  assert.equal(toOutboundDoudianOrderId("6948500000000000300_2", "6948500000000000300"), "6948500000000000300");
  assert.equal(toOutboundDoudianOrderId("6948500000000000399", "6948500000000000300"), "6948500000000000399");
  assert.equal(toOutboundDoudianOrderId("6948500000000000300", "6948500000000000300"), "6948500000000000300");
  assert.equal(toOutboundDoudianOrderId("6948500000000000400"), "6948500000000000400");
  assert.throws(() => toOutboundDoudianOrderId(""), /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/);
  assert.throws(() => toOutboundDoudianOrderId("   "), /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/);

  assert.deepEqual(
    formatOutboundDoudianOrderIds([
      " 6948500000000000300_1 ",
      "6948500000000000300_2",
      "6948500000000000300",
      "6948500000000000399",
      "",
      "   ",
    ]),
    ["6948500000000000300", "6948500000000000399"],
  );

  const guardSession = new BrowserSession();
  const guardTransport = createEgoCliTransport({ egoBinPath: process.execPath, persistentSession: false });
  const guardDriver = new DoudianEgoCdpDriver({ transport: guardTransport, browserSession: guardSession });
  const onlineLocators = loadEffectiveLocators().writers.onlinePost;
  await guardSession.runExclusive("guard_b16", async (lockToken) => {
    await assert.rejects(
      () => guardTransport.queryAftersalesByOrderIds!([synthId as unknown as DoudianOutboundOrderId]),
      /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/,
    );
    await assert.rejects(
      () => guardTransport.cancelOnlinePostPickup!({
        externalOrderId: synthId as unknown as DoudianOutboundOrderId,
        locators: onlineLocators,
        lockToken,
      }),
      /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/,
    );
    await assert.rejects(
      () => guardDriver.cancelScheduledPickup({
        externalOrderId: "6951234567890_1" as unknown as DoudianOutboundOrderId,
        lockToken,
      }),
      /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/,
    );
    await assert.rejects(
      () => guardTransport.executeOnlinePostGroup({
        input: {
          weaverId: "usr_w1",
          weaverNo: "ZJ26108",
          doudianAddressAlias: "D1-ZJ26108",
          targetOrderIds: ["6951234567890_1" as unknown as DoudianOutboundOrderId],
          primaryCarrier: DEFAULT_PRIMARY_CARRIER,
          fallbackCarrier: "中通快递",
          maxFreightFen: 600,
          knownRefundedOrderIds: [],
          mode: "assist_fill",
        },
        locators: onlineLocators,
        lockToken,
      }),
      /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/,
    );
  });
});
