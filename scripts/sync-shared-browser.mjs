#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { BUYER_REFUND_TRIGGERS, CLOUD_ACTION_META } from "../packages/shared/src/contracts/cloudContracts.ts";
import { VALID_PROVINCE_SHORT_CODES } from "../packages/shared/src/regions.ts";
import { parseJsTsAst, walkAst } from "./audit/js-lexer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRIM_FILE = path.join(ROOT, "packages/shared/src/clientPrimitives.ts");
const SRC_FILE = path.join(ROOT, "packages/shared/src/doudian/rulesCore.ts");
const ORDER_IDENTITY_FILE = path.join(ROOT, "packages/shared/src/doudian/orderIdentity.ts");
const EXTRACTORS_FILE = path.join(ROOT, "packages/shared/src/doudian/extractors.ts");
const CSV_PARSERS_FILE = path.join(ROOT, "packages/shared/src/doudian/csvParsers.ts");
const ADMIN_OUT = path.join(ROOT, "packages/admin/src/sharedDoudianRules.js");
const ADMIN_DTS_OUT = path.join(ROOT, "packages/admin/src/sharedDoudianRules.d.ts");
const ADMIN_CSV_OUT = path.join(ROOT, "packages/admin/src/sharedDoudianCsvParse.js");
const ADMIN_CSV_DTS_OUT = path.join(ROOT, "packages/admin/src/sharedDoudianCsvParse.d.ts");
const INPAGE_OUT = path.join(ROOT, "packages/workstation/src/ego/sharedRulesSnippet.ts");
const MP_WEAVER_OUT = path.join(ROOT, "packages/mp-weaver/utils/sharedPrimitives.ts");
const MP_BUYER_OUT = path.join(ROOT, "packages/mp-buyer/utils/sharedPrimitives.ts");
const ALLOWED_RULES_SOURCES = new Set(["../clientPrimitives.ts"]);
const ALLOWED_CSV_SOURCES = new Set(["../cst.ts", "./extractors.ts", "./rulesCore.ts"]);
const INLINED_EXTRACTOR_FUNCTIONS = new Set(["mergeLogisticsIntoMap"]);
const BROWSER_GLOBALS = new Set([
  "Array", "ArrayBuffer", "BigInt", "Blob", "Boolean", "DataView", "Date", "DecompressionStream",
  "Error", "EvalError", "Float32Array", "Float64Array", "Function", "Infinity",
  "Int8Array", "Int16Array", "Int32Array", "JSON", "Map", "Math", "NaN", "Number", "Object",
  "Promise", "Proxy", "RangeError", "ReferenceError", "Reflect", "RegExp", "Set", "String",
  "Symbol", "SyntaxError", "TextDecoder", "TextEncoder", "TypeError", "URIError",
  "Uint8Array", "Uint8ClampedArray", "Uint16Array", "Uint32Array", "WeakMap", "WeakSet",
  "console", "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent",
  "globalThis", "isFinite", "isNaN", "parseFloat", "parseInt", "undefined",
]);
const MP_GLOBALS = new Set([...BROWSER_GLOBALS, "wx"]);
const MP_RUNTIME_PRIMITIVES_TS = `export type CloudResult<T = unknown> = { ok: boolean; data?: T; code?: string; message?: string };
export type CloudRuntimeHost = { cloudEnvId?: string; cloudResourceAppid?: string; _cloudInstance?: WxCloudInstance | null; _cloudInitPromise?: Promise<WxCloudInstance> | null };

export const UPGRADE_PROMPT_COPY = "小程序有新功能啦，点一下马上更新";
export const UPGRADE_FALLBACK_COPY = "小程序有新功能啦，请稍后重新打开小程序";
const UPDATE_NOT_READY_COPY = "更新还没准备好，请稍后再试";

export const apiErr = (message: string, code?: string): Error & { code?: string } => Object.assign(new Error(message), code ? { code } : {});
const getWx = (): typeof wx | undefined => (typeof wx !== "undefined" ? wx : undefined);

export function createUpdateManagerController(): { register: () => void; prompt: (existingUm?: WxUpdateManager) => void } {
  let modalShowing = false;
  let bound = false;
  let ready = false;
  let pendingApply = false;
  let inPromptEnsure = false;
  let boundUm: WxUpdateManager | undefined;
  const ensure = (existingUm?: WxUpdateManager): WxUpdateManager | undefined => {
    const wxApi = getWx();
    const um = existingUm ?? boundUm ?? (typeof wxApi?.getUpdateManager === "function" ? wxApi.getUpdateManager() : undefined);
    if (!um) return undefined;
    if (bound && existingUm && existingUm !== boundUm) {
      bound = false;
      ready = false;
      pendingApply = false;
      boundUm = undefined;
    }
    if (!bound) {
      bound = true;
      boundUm = um;
      um.onUpdateReady(() => {
        if (boundUm !== um) return;
        ready = true;
        if (inPromptEnsure) return;
        if (pendingApply) { pendingApply = false; um.applyUpdate(); return; }
        prompt(um);
      });
      um.onUpdateFailed(() => {
        if (boundUm !== um) return;
        ready = false;
        pendingApply = false;
        getWx()?.showToast?.({ title: UPDATE_NOT_READY_COPY, icon: "none", duration: 2600 });
      });
    }
    return um;
  };
  const prompt = (existingUm?: WxUpdateManager): void => {
    if (modalShowing) return;
    let um: WxUpdateManager | undefined;
    inPromptEnsure = true;
    try { um = ensure(existingUm); }
    finally { inPromptEnsure = false; }
    const wxApi = getWx();
    if (!um || !ready) {
      if (um && !wxApi?.showModal) pendingApply = true;
      wxApi?.showToast?.({ title: UPGRADE_FALLBACK_COPY, icon: "none", duration: 2600 });
      return;
    }
    if (!wxApi?.showModal) { um.applyUpdate(); return; }
    modalShowing = true;
    try {
      wxApi.showModal({
        title: "发现新版本",
        content: UPGRADE_PROMPT_COPY,
        showCancel: false,
        confirmText: "立即更新",
        success: (res) => { modalShowing = false; if (res?.confirm && ready && boundUm === um) um.applyUpdate(); },
        fail: () => { modalShowing = false; },
      });
    } catch (err) {
      modalShowing = false;
      throw err;
    }
  };
  return { register: () => { ensure(); }, prompt };
}

export function postLocalJson<T = Record<string, unknown>>(url: string, data: Record<string, unknown>): Promise<CloudResult<T>> {
  const wxApi = getWx();
  if (typeof wxApi?.request !== "function") return Promise.reject(apiErr("当前环境不支持本地网络请求", "NETWORK_ERROR"));
  return new Promise((resolve, reject) => wxApi.request({
    url, method: "POST", header: { "Content-Type": "application/json" }, timeout: 15_000, data,
    success({ statusCode, data: p }) {
      const rec = isRecord(p) ? p : null;
      if (typeof statusCode === "number" && statusCode >= 400) {
        const msg = typeof rec?.message === "string" && rec.message.trim() ? rec.message : \`请求失败 (\${statusCode})\`;
        const code = typeof rec?.code === "string" && rec.code.trim() ? rec.code : "HTTP_ERROR";
        return reject(apiErr(msg, code));
      }
      if (!rec) return reject(apiErr("服务端返回数据格式异常，请稍后重试", "INVALID_RESPONSE"));
      resolve(rec as unknown as CloudResult<T>);
    },
    fail(err) {
      const raw = readErrorMessage(err);
      reject(apiErr(raw.toLowerCase().includes("url not in domain list") ? "手机预览请先点右上角「···」选「打开调试」，重启后即可连上电脑联调服务" : raw || "无法连接本机联调服务，请确认手机和电脑在同一 Wi-Fi 并已运行 npm run dev", "NETWORK_ERROR"));
    },
  }));
}

export function initCloudRuntime(gd: CloudRuntimeHost): void {
  if (typeof wx === "undefined" || !wx?.cloud) return;
  const resourceAppid = String(gd?.cloudResourceAppid || "").trim(), resourceEnv = String(gd?.cloudEnvId || "").trim();
  if (resourceAppid && resourceEnv && typeof wx.cloud.Cloud === "function") {
    const shared = new wx.cloud.Cloud({ resourceAppid, resourceEnv });
    gd._cloudInstance = shared;
    let initRaw: Promise<unknown>;
    try {
      initRaw = Promise.resolve(shared.init());
    } catch (err) {
      if (gd._cloudInstance === shared) gd._cloudInstance = null;
      throw err;
    }
    const nextPromise = initRaw.then(() => shared).catch((err) => {
      if (gd._cloudInstance === shared) gd._cloudInstance = null;
      if (gd._cloudInitPromise === nextPromise) gd._cloudInitPromise = null;
      throw err;
    });
    gd._cloudInitPromise = nextPromise;
    return;
  }
  if (typeof wx.cloud.init === "function") {
    void wx.cloud.init({ ...(resourceEnv ? { env: resourceEnv } : {}), traceUser: true });
  }
}

export async function resolveCloudClient(gd?: CloudRuntimeHost): Promise<WxCloudInstance> {
  const wxApi = getWx();
  const resourceAppid = String(gd?.cloudResourceAppid || "").trim(), resourceEnv = String(gd?.cloudEnvId || "").trim();
  if (gd && !gd._cloudInitPromise && !gd._cloudInstance && resourceAppid && resourceEnv && typeof wxApi?.cloud?.Cloud === "function") initCloudRuntime(gd);
  const client = (await gd?._cloudInitPromise) || gd?._cloudInstance || wxApi?.cloud;
  if (!client || typeof client.callFunction !== "function") throw apiErr("云服务暂不可用，请稍后重试", "CLOUD_UNAVAILABLE");
  return client;
}`;

function parseModuleAst(source, label) {
  const parsed = parseJsTsAst(source, label, { sourceType: "module" });
  if (parsed.errors?.length) {
    throw new Error(`oxc-parser failed on ${label}: ${parsed.errors[0].message ?? String(parsed.errors[0])}`);
  }
  return parsed.program;
}

function moduleExportName(node) {
  return node.type === "Identifier" ? node.name : node.value;
}

function collectPatternNames(pattern, out) {
  if (!pattern) return;
  if (pattern.type === "Identifier") out.add(pattern.name);
  else if (pattern.type === "AssignmentPattern") collectPatternNames(pattern.left, out);
  else if (pattern.type === "RestElement") collectPatternNames(pattern.argument, out);
  else if (pattern.type === "ArrayPattern") {
    for (const el of pattern.elements) collectPatternNames(el, out);
  } else if (pattern.type === "ObjectPattern") {
    for (const prop of pattern.properties) {
      collectPatternNames(prop.type === "RestElement" ? prop.argument : prop.value, out);
    }
  }
}

function extractExportNamesFromAst(program, label) {
  const valueNames = [];
  const typeNames = [];
  for (const stmt of program.body) {
    if (stmt.type === "ExportDefaultDeclaration" || stmt.type === "ExportAllDeclaration") {
      throw new Error(`Unsupported ${stmt.type} in ${label}`);
    }
    if (stmt.type !== "ExportNamedDeclaration") continue;
    if (stmt.declaration) {
      const decl = stmt.declaration;
      const isTypeExport = stmt.exportKind === "type";
      if (decl.type === "TSTypeAliasDeclaration" || decl.type === "TSInterfaceDeclaration") {
        if (decl.id?.name) typeNames.push(decl.id.name);
      } else if (decl.type === "VariableDeclaration") {
        const target = new Set();
        for (const d of decl.declarations) collectPatternNames(d.id, target);
        (isTypeExport ? typeNames : valueNames).push(...target);
      } else if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration" || decl.type === "TSEnumDeclaration") {
        if (decl.id?.name) (isTypeExport ? typeNames : valueNames).push(decl.id.name);
      }
    } else {
      for (const spec of stmt.specifiers) {
        const isType = stmt.exportKind === "type" || spec.exportKind === "type";
        (isType ? typeNames : valueNames).push(moduleExportName(spec.exported));
      }
    }
  }
  return { valueNames, typeNames };
}

export function stripAllowedImports(source, program, allowedSources, label) {
  const ranges = [];
  const valueImports = [];
  for (const stmt of program.body) {
    if (stmt.type === "ExportAllDeclaration" || (stmt.type === "ExportNamedDeclaration" && stmt.source)) {
      throw new Error(`${label} may not re-export from external modules for browser generation`);
    }
    if (stmt.type !== "ImportDeclaration") continue;
    const specSource = stmt.source.value;
    if (stmt.attributes?.length) {
      throw new Error(`${label} may not use import attributes from "${specSource}" for browser generation`);
    }
    if (!allowedSources.has(specSource)) {
      const allowedList = [...allowedSources].sort().join(", ");
      throw new Error(allowedList
        ? `${label} may only import from ${allowedList} (found "${specSource}")`
        : `${label} must remain zero-import for browser, mini-program, & in-page generation (found "${specSource}")`);
    }
    let start = stmt.start;
    let end = stmt.end;
    while (start > 0 && (source[start - 1] === " " || source[start - 1] === "\t")) start--;
    if (start > 0 && source[start - 1] !== "\n" && source[start - 1] !== "\r") start = stmt.start;
    while (end < source.length && (source[end] === " " || source[end] === "\t")) end++;
    if (source[end] === "\r" && source[end + 1] === "\n") end += 2;
    else if (source[end] === "\n") end += 1;
    ranges.push([start, end]);
    if (stmt.importKind === "type") continue;
    for (const spec of stmt.specifiers) {
      if (spec.importKind === "type") continue;
      if (spec.type !== "ImportSpecifier") {
        throw new Error(`${label} must use named imports from "${specSource}"`);
      }
      valueImports.push({
        source: specSource,
        imported: moduleExportName(spec.imported),
        local: spec.local.name,
      });
    }
  }
  walkAst(program, (node) => {
    if (node.type === "ImportExpression") {
      throw new Error(`${label} may not use dynamic import() for browser generation`);
    }
  });
  ranges.sort((a, b) => a[0] - b[0]);
  let out = "";
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start < cursor) continue;
    out += source.slice(cursor, start);
    cursor = end;
  }
  return { code: out + source.slice(cursor), valueImports };
}

export function buildCsvRuleImports(valueImports, availableRuleValues) {
  const specs = new Map();
  for (const imp of valueImports) {
    if (imp.source === "./extractors.ts" && INLINED_EXTRACTOR_FUNCTIONS.has(imp.imported)) {
      if (imp.local !== imp.imported) {
        throw new Error(`Inlined helper "${imp.imported}" cannot be aliased as "${imp.local}" in csvParsers.ts`);
      }
      continue;
    }
    if (!availableRuleValues.has(imp.imported)) {
      throw new Error(
        `packages/shared/src/doudian/csvParsers.ts imports "${imp.imported}" from "${imp.source}", which is not exported by sharedDoudianRules.js`,
      );
    }
    const clause = imp.local === imp.imported ? imp.imported : `${imp.imported} as ${imp.local}`;
    specs.set(clause, clause);
  }
  return [...specs.values()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function extractMergeLogisticsTs(source, program) {
  let ifaceText = null;
  let fnText = null;
  for (const stmt of program.body) {
    if (stmt.type !== "ExportNamedDeclaration" || !stmt.declaration) continue;
    const decl = stmt.declaration;
    if (decl.type === "TSInterfaceDeclaration" && decl.id?.name === "MergeableLogisticsRow") {
      ifaceText = source.slice(stmt.start, stmt.end);
    } else if (decl.type === "FunctionDeclaration" && decl.id?.name === "mergeLogisticsIntoMap") {
      fnText = source.slice(decl.start, decl.end);
    }
  }
  if (!ifaceText || !fnText) {
    throw new Error("Could not extract MergeableLogisticsRow / mergeLogisticsIntoMap from packages/shared/src/doudian/extractors.ts");
  }
  return `${ifaceText}\n\n${fnText}`;
}

function extractSynthChildSuffixRegex(source, program) {
  for (const stmt of program.body) {
    if (stmt.type !== "VariableDeclaration") continue;
    for (const decl of stmt.declarations) {
      if (decl.id?.type === "Identifier" && decl.id.name === "SYNTH_CHILD_SUFFIX_RE") {
        if (decl.init?.type === "Literal" && decl.init.regex) {
          return source.slice(decl.init.start, decl.init.end);
        }
        throw new Error("SYNTH_CHILD_SUFFIX_RE in packages/shared/src/doudian/orderIdentity.ts must be a regex literal");
      }
    }
  }
  throw new Error("Could not extract SYNTH_CHILD_SUFFIX_RE from packages/shared/src/doudian/orderIdentity.ts");
}

function resolveOxlintBin() {
  const localBin = path.join(ROOT, "node_modules/.bin/oxlint");
  if (fs.existsSync(localBin)) return localBin;
  const realLexer = fs.realpathSync(path.join(ROOT, "scripts/audit/js-lexer.mjs"));
  let dir = path.dirname(realLexer);
  while (true) {
    const candidate = path.join(dir, "node_modules/.bin/oxlint");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`Could not locate local oxlint binary from ${ROOT}`);
}

function toReadonlyGlobals(names) {
  return Object.fromEntries([...names].map((name) => [name, "readonly"]));
}

function assertNoUnboundIdentifiersBatch(entries) {
  const oxlintBin = resolveOxlintBin();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-oxlint-unbound-"));
  try {
    const labelByFile = new Map();
    const browserFiles = [];
    const mpFiles = [];
    const allFiles = [];
    for (let i = 0; i < entries.length; i++) {
      const { code, label, profile } = entries[i];
      const fileName = `${profile}-${i}.mjs`;
      fs.writeFileSync(path.join(tmpDir, fileName), code, "utf8");
      labelByFile.set(fileName, label);
      allFiles.push(fileName);
      if (profile === "mp") mpFiles.push(fileName);
      else browserFiles.push(fileName);
    }
    const config = {
      env: { builtin: false },
      categories: {
        correctness: "off", suspicious: "off", pedantic: "off",
        perf: "off", style: "off", restriction: "off", nursery: "off",
      },
      rules: { "no-undef": "error" },
      overrides: [
        ...(browserFiles.length ? [{ files: browserFiles, globals: toReadonlyGlobals(BROWSER_GLOBALS) }] : []),
        ...(mpFiles.length ? [{ files: mpFiles, globals: toReadonlyGlobals(MP_GLOBALS) }] : []),
      ],
    };
    const cfgPath = path.join(tmpDir, "oxlint.json");
    fs.writeFileSync(cfgPath, JSON.stringify(config), "utf8");
    const res = spawnSync(oxlintBin, ["--no-ignore", "-c", cfgPath, "-f", "json", ...allFiles], {
      cwd: tmpDir,
      encoding: "utf8",
    });
    if (res.error) throw new Error(`oxlint invocation failed: ${res.error.message}`);
    let parsed;
    try {
      parsed = JSON.parse(res.stdout || "");
    } catch {
      const detail = (res.stderr || res.stdout || "").trim().slice(0, 400);
      throw new Error(`oxlint returned invalid JSON (exit ${res.status}): ${detail}`);
    }
    const diagnostics = Array.isArray(parsed?.diagnostics) ? parsed.diagnostics : [];
    if (diagnostics.length > 0) {
      const byLabel = new Map();
      for (const d of diagnostics) {
        const label = labelByFile.get(path.basename(String(d.filename ?? ""))) ?? String(d.filename ?? "unknown");
        const line = d.labels?.[0]?.span?.line;
        const msg = line ? `${d.message} (line ${line})` : String(d.message ?? d.code ?? "error");
        const list = byLabel.get(label) ?? [];
        list.push(msg);
        byLabel.set(label, list);
      }
      const summary = [...byLabel.entries()].map(([label, msgs]) => `${label}: ${msgs.join(", ")}`).join("; ");
      throw new Error(`Unbound identifier(s) detected in generated ${summary}`);
    }
    if (res.status !== 0) {
      throw new Error(`oxlint failed with exit code ${res.status}: ${(res.stderr || res.stdout || "").trim().slice(0, 400)}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function buildReexportDts(header, valueEntries, typeEntries) {
  const blocks = [header];
  if (valueEntries.length > 0) blocks.push(`export {\n${valueEntries.map((n) => `  ${n},`).join("\n")}\n} from "@wxtz/shared";`);
  if (typeEntries.length > 0) blocks.push(`export type {\n${typeEntries.map((n) => `  ${n},`).join("\n")}\n} from "@wxtz/shared";`);
  return `${blocks.join("\n\n")}\n`;
}

function cleanStripped(raw) {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/^[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim() + "\n";
}

export function buildSharedBrowserArtifacts() {
  const primSource = fs.readFileSync(PRIM_FILE, "utf8");
  const primAst = parseModuleAst(primSource, "packages/shared/src/clientPrimitives.ts");
  stripAllowedImports(primSource, primAst, new Set(), "packages/shared/src/clientPrimitives.ts");

  const tsSource = fs.readFileSync(SRC_FILE, "utf8");
  const rulesAst = parseModuleAst(tsSource, "packages/shared/src/doudian/rulesCore.ts");
  const { code: rulesWithoutAllowedImport } = stripAllowedImports(
    tsSource,
    rulesAst,
    ALLOWED_RULES_SOURCES,
    "packages/shared/src/doudian/rulesCore.ts",
  );
  const combinedSource = `${cleanStripped(primSource)}\n${cleanStripped(rulesWithoutAllowedImport)}`;
  const strippedEsm = cleanStripped(stripTypeScriptTypes(combinedSource, { mode: "strip" }));
  const adminJs = `// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts + packages/shared/src/doudian/rulesCore.ts — DO NOT EDIT.\n// Run: node scripts/sync-shared-browser.mjs\n\n${strippedEsm}`;

  const primExports = extractExportNamesFromAst(primAst, "packages/shared/src/clientPrimitives.ts");
  const rulesExports = extractExportNamesFromAst(rulesAst, "packages/shared/src/doudian/rulesCore.ts");
  const adminDts = buildReexportDts(
    "// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts + packages/shared/src/doudian/rulesCore.ts — DO NOT EDIT.\n// Run: node scripts/sync-shared-browser.mjs",
    [...primExports.valueNames, ...rulesExports.valueNames],
    [...primExports.typeNames, ...rulesExports.typeNames],
  );

  const extractorsSource = fs.readFileSync(EXTRACTORS_FILE, "utf8");
  const extractorsAst = parseModuleAst(extractorsSource, "packages/shared/src/doudian/extractors.ts");
  const mergeInternalTs = extractMergeLogisticsTs(extractorsSource, extractorsAst);

  const csvSource = fs.readFileSync(CSV_PARSERS_FILE, "utf8");
  const csvAst = parseModuleAst(csvSource, "packages/shared/src/doudian/csvParsers.ts");
  const { code: csvWithoutAllowedImports, valueImports: csvValueImports } = stripAllowedImports(
    csvSource,
    csvAst,
    ALLOWED_CSV_SOURCES,
    "packages/shared/src/doudian/csvParsers.ts",
  );
  const availableRuleValues = new Set([...primExports.valueNames, ...rulesExports.valueNames]);
  const csvRuleImports = buildCsvRuleImports(csvValueImports, availableRuleValues);
  const csvCombined = `${cleanStripped(mergeInternalTs)}\n${cleanStripped(csvWithoutAllowedImports)}`;
  const csvStripped = cleanStripped(stripTypeScriptTypes(csvCombined, { mode: "strip" }));
  const csvImportBlock = csvRuleImports.length > 0
    ? `import {\n${csvRuleImports.map((spec) => `  ${spec},`).join("\n")}\n} from "./sharedDoudianRules.js";`
    : "";
  const csvHeader = [
    "// AUTO-GENERATED FROM packages/shared/src/doudian/csvParsers.ts (+ mergeLogisticsIntoMap from extractors.ts) — DO NOT EDIT.",
    "// Run: node scripts/sync-shared-browser.mjs",
    ...(csvImportBlock ? ["", csvImportBlock] : []),
  ].join("\n");
  const csvAliases = [
    "export {",
    "  decodeCsvText as decodeCsvBytes,",
    "  normalizeCsvCarrierCode as normalizeCarrierCode,",
    "  parseCsvCstDateTimeMs as parseCstDateTimeMs,",
    "};",
  ].join("\n");
  const adminCsvJs = `${csvHeader}\n\n${csvStripped}\n${csvAliases}\n`;

  const csvExports = extractExportNamesFromAst(csvAst, "packages/shared/src/doudian/csvParsers.ts");
  const adminCsvDts = buildReexportDts(
    "// AUTO-GENERATED FROM packages/shared/src/doudian/csvParsers.ts — DO NOT EDIT.\n// Run: node scripts/sync-shared-browser.mjs",
    [
      ...csvExports.valueNames,
      "decodeCsvText as decodeCsvBytes",
      "normalizeCsvCarrierCode as normalizeCarrierCode",
      "parseCsvCstDateTimeMs as parseCstDateTimeMs",
    ],
    csvExports.typeNames,
  );

  const orderIdentitySource = fs.readFileSync(ORDER_IDENTITY_FILE, "utf8");
  const orderIdentityAst = parseModuleAst(orderIdentitySource, "packages/shared/src/doudian/orderIdentity.ts");
  const synthChildSuffixRe = extractSynthChildSuffixRegex(orderIdentitySource, orderIdentityAst);
  const strippedBody = cleanStripped(
    strippedEsm
      .replace(/^\/\/[^\n]*$/gm, "")
      .replace(/^export\s+(?=(?:const|let|var|function|async\s+function)\b)/gm, ""),
  );
  const inPageOrderSlotHelper = `const VALID_PROVINCE_SHORT_CODES = new Set(${JSON.stringify([...VALID_PROVINCE_SHORT_CODES])});\nconst SYNTH_ORDER_SLOT_RE = ${synthChildSuffixRe};\nfunction stripSyntheticOrderSlot(id) {\n  return String(id ?? "").trim().replace(SYNTH_ORDER_SLOT_RE, "");\n}`;
  const inPageModuleBody = cleanStripped(`${strippedBody}\n${inPageOrderSlotHelper}`);
  const rulesVersion = crypto.createHash("sha256").update(inPageModuleBody).digest("hex").slice(0, 12);
  const inPageBody = `(() => {\n  const _rk = Symbol.for("app.rules.v1");\n  const _rv = ${JSON.stringify(rulesVersion)};\n  if (globalThis[_rk] && globalThis[_rk].__version === _rv) return;\n  const _mod = (() => {\n${inPageModuleBody}\nreturn {\n  __version: _rv,\n  CST_OFFSET_MS,\n  toCstDate,\n  excelSerialToCstUtcMs,\n  DOUDIAN_FALLBACK_CARRIER_ALLOWLIST,\n  CANCELLED_DOUDIAN_TRACK_STATUSES,\n  VALID_PROVINCE_SHORT_CODES,\n  AFTERSALE_CLOSED_TEXT_STRIP_RE,\n  matchKnownCarrierCode,\n  normalizeCarrierCodeRaw,\n  normalizeCarrierCode,\n  normalizeCarrierCodeForCsv,\n  inferCarrierCodeFromTrackingNo,\n  extractDoudianOrderTags,\n  isCorruptedExcelOrderId,\n  classifyDoudianAftersaleStage,\n  classifyAftersaleStatusText,\n  isClosedDoudianChildSkuItem,\n  hasActiveDoudianItemAftersale,\n  stripSyntheticOrderSlot,\n};\n  })();\n  try { Object.defineProperty(globalThis, _rk, { value: _mod, enumerable: false, configurable: true }); }\n  catch { globalThis[_rk] = _mod; }\n})();\n`;
  const inPageTs = `// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts + packages/shared/src/doudian/rulesCore.ts — DO NOT EDIT.\n// Run: node scripts/sync-shared-browser.mjs\n\nexport const SHARED_DOUDIAN_RULES_JS: string = ${JSON.stringify(inPageBody)};\n`;
  const readOnlyWeaverActions = Object.keys(CLOUD_ACTION_META)
    .filter((action) => CLOUD_ACTION_META[action].domain === "weaver" && CLOUD_ACTION_META[action].readOnly)
    .sort();
  const readOnlyWeaverBlock = `export const READ_ONLY_WEAVER_ACTIONS = Object.freeze([\n${readOnlyWeaverActions.map((a) => `  ${JSON.stringify(a)},`).join("\n")}\n] as const);\n`;
  stripAllowedImports(MP_RUNTIME_PRIMITIVES_TS, parseModuleAst(MP_RUNTIME_PRIMITIVES_TS, "MP_RUNTIME_PRIMITIVES_TS.ts"), new Set(), "MP_RUNTIME_PRIMITIVES_TS.ts");
  const mpHeader = `/// <reference path="../typings/wx.d.ts" />\n// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts + packages/shared/src/contracts/cloudContracts.ts + scripts/sync-shared-browser.mjs — DO NOT EDIT.\n// Run: node scripts/sync-shared-browser.mjs\n\n`;
  const mpRuntimeBlock = `${cleanStripped(MP_RUNTIME_PRIMITIVES_TS)}`;
  const mpWeaverSharedPrimitivesTs = `${mpHeader}${cleanStripped(primSource)}\n${readOnlyWeaverBlock}\n${mpRuntimeBlock}`;
  const buyerRefundTriggersBlock = `export const BUYER_REFUND_TRIGGERS = Object.freeze([\n${BUYER_REFUND_TRIGGERS.map((t) => `  ${JSON.stringify(t)},`).join("\n")}\n] as const);\n`;
  const mpBuyerSharedPrimitivesTs = `${mpHeader}${cleanStripped(primSource)}\n${buyerRefundTriggersBlock}\n${mpRuntimeBlock}`;
  const mpWeaverJs = cleanStripped(stripTypeScriptTypes(mpWeaverSharedPrimitivesTs, { mode: "strip" }));
  const mpBuyerJs = cleanStripped(stripTypeScriptTypes(mpBuyerSharedPrimitivesTs, { mode: "strip" }));
  assertNoUnboundIdentifiersBatch([
    { code: adminJs, label: "packages/admin/src/sharedDoudianRules.js", profile: "browser" },
    { code: adminCsvJs, label: "packages/admin/src/sharedDoudianCsvParse.js", profile: "browser" },
    { code: inPageBody, label: "packages/workstation/src/ego/sharedRulesSnippet.ts", profile: "browser" },
    { code: mpWeaverJs, label: "packages/mp-weaver/utils/sharedPrimitives.ts", profile: "mp" },
    { code: mpBuyerJs, label: "packages/mp-buyer/utils/sharedPrimitives.ts", profile: "mp" },
  ]);

  return { adminJs, adminDts, adminCsvJs, adminCsvDts, inPageTs, mpWeaverSharedPrimitivesTs, mpBuyerSharedPrimitivesTs };
}

export function syncSharedBrowser({ checkOnly = false } = {}) {
  const { adminJs, adminDts, adminCsvJs, adminCsvDts, inPageTs, mpWeaverSharedPrimitivesTs, mpBuyerSharedPrimitivesTs } = buildSharedBrowserArtifacts();
  const targets = [
    { filePath: ADMIN_OUT, expected: adminJs, label: "packages/admin/src/sharedDoudianRules.js" },
    { filePath: ADMIN_DTS_OUT, expected: adminDts, label: "packages/admin/src/sharedDoudianRules.d.ts" },
    { filePath: ADMIN_CSV_OUT, expected: adminCsvJs, label: "packages/admin/src/sharedDoudianCsvParse.js" },
    { filePath: ADMIN_CSV_DTS_OUT, expected: adminCsvDts, label: "packages/admin/src/sharedDoudianCsvParse.d.ts" },
    { filePath: INPAGE_OUT, expected: inPageTs, label: "packages/workstation/src/ego/sharedRulesSnippet.ts" },
    { filePath: MP_WEAVER_OUT, expected: mpWeaverSharedPrimitivesTs, label: "packages/mp-weaver/utils/sharedPrimitives.ts" },
    { filePath: MP_BUYER_OUT, expected: mpBuyerSharedPrimitivesTs, label: "packages/mp-buyer/utils/sharedPrimitives.ts" },
  ];

  if (checkOnly) {
    const stale = [];
    for (const t of targets) {
      const actual = fs.existsSync(t.filePath) ? fs.readFileSync(t.filePath, "utf8") : null;
      if (actual !== t.expected) stale.push(t.label);
    }
    if (stale.length > 0) {
      throw new Error(`Shared browser/in-page rule artifacts are out of sync: ${stale.join(", ")}. Run: node scripts/sync-shared-browser.mjs`);
    }
    return { ok: true, checked: targets.map((t) => t.label) };
  }

  for (const t of targets) {
    fs.mkdirSync(path.dirname(t.filePath), { recursive: true });
    fs.writeFileSync(t.filePath, t.expected, "utf8");
  }
  return { ok: true, written: targets.map((t) => t.label) };
}

if (Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  let parsedCli;
  try {
    parsedCli = parseArgs({
      args: process.argv.slice(2),
      options: { check: { type: "boolean", default: false } },
      strict: true,
      allowPositionals: false,
    });
  } catch (err) {
    console.error(`[sync-shared-browser] Invalid CLI arguments: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  try {
    const res = syncSharedBrowser({ checkOnly: Boolean(parsedCli.values.check) });
    console.log(JSON.stringify(res));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
