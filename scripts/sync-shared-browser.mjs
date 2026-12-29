#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { BUYER_REFUND_TRIGGERS, CLOUD_ACTION_META } from "../packages/shared/src/contracts/cloudContracts.ts";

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
const ALLOWED_RULES_IMPORT_RE = /^\s*import\s+(?:type\s+)?\{[^}]*\}\s*from\s*["']\.\.\/clientPrimitives\.ts["'];?\r?\n?/gm;
const ALLOWED_CSV_IMPORT_RE = /^\s*import\s+(?:type\s+)?\{[^}]*\}\s*from\s*["'](?:\.\.\/cst\.ts|\.\/extractors\.ts|\.\/rulesCore\.ts)["'];?\r?\n?/gm;

function extractExportNames(tsSource) {
  const valueNames = [...tsSource.matchAll(/^export\s+(?:async\s+)?(?:const|let|var|function)\s+([A-Za-z_$][\w$]*)\b/gm)].map((m) => m[1]);
  const typeNames = [...tsSource.matchAll(/^export\s+(?:type|interface)\s+([A-Za-z_$][\w$]*)\b/gm)].map((m) => m[1]);
  return { valueNames, typeNames };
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
  if (/^\s*import\s+/m.test(primSource)) {
    throw new Error("packages/shared/src/clientPrimitives.ts must remain zero-import for browser, mini-program, & in-page generation");
  }
  const tsSource = fs.readFileSync(SRC_FILE, "utf8");
  const rulesWithoutAllowedImport = tsSource.replace(ALLOWED_RULES_IMPORT_RE, "");
  if (/^\s*import\s+/m.test(rulesWithoutAllowedImport)) {
    throw new Error('packages/shared/src/doudian/rulesCore.ts may only import from "../clientPrimitives.ts" for browser & in-page generation');
  }
  const combinedSource = `${cleanStripped(primSource)}\n${cleanStripped(rulesWithoutAllowedImport)}`;
  const strippedEsm = cleanStripped(stripTypeScriptTypes(combinedSource, { mode: "strip" }));
  const adminJs = `// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts + packages/shared/src/doudian/rulesCore.ts — DO NOT EDIT.\n// Run: node scripts/sync-shared-browser.mjs\n\n${strippedEsm}`;
  const primExports = extractExportNames(primSource);
  const rulesExports = extractExportNames(rulesWithoutAllowedImport);
  const adminDts = buildReexportDts(
    "// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts + packages/shared/src/doudian/rulesCore.ts — DO NOT EDIT.\n// Run: node scripts/sync-shared-browser.mjs",
    [...primExports.valueNames, ...rulesExports.valueNames],
    [...primExports.typeNames, ...rulesExports.typeNames],
  );

  const extractorsSource = fs.readFileSync(EXTRACTORS_FILE, "utf8");
  const mergeMatch = extractorsSource.match(/export\s+interface\s+MergeableLogisticsRow\s*\{[\s\S]*?\n\}\n\nexport\s+function\s+mergeLogisticsIntoMap[\s\S]*?\n\}/);
  if (!mergeMatch) {
    throw new Error("Could not extract mergeLogisticsIntoMap from packages/shared/src/doudian/extractors.ts");
  }
  const csvSource = fs.readFileSync(CSV_PARSERS_FILE, "utf8");
  const csvWithoutAllowedImports = csvSource.replace(ALLOWED_CSV_IMPORT_RE, "");
  if (/^\s*import\s+/m.test(csvWithoutAllowedImports)) {
    throw new Error('packages/shared/src/doudian/csvParsers.ts may only import from "../cst.ts", "./extractors.ts", or "./rulesCore.ts"');
  }
  const mergeInternalTs = mergeMatch[0].replace(/^export\s+function\s+mergeLogisticsIntoMap/m, "function mergeLogisticsIntoMap");
  const csvCombined = `${cleanStripped(mergeInternalTs)}\n${cleanStripped(csvWithoutAllowedImports)}`;
  const csvStripped = cleanStripped(stripTypeScriptTypes(csvCombined, { mode: "strip" }));
  const csvHeader = [
    "// AUTO-GENERATED FROM packages/shared/src/doudian/csvParsers.ts (+ mergeLogisticsIntoMap from extractors.ts) — DO NOT EDIT.",
    "// Run: node scripts/sync-shared-browser.mjs",
    "",
    "import {",
    "  AFTERSALE_CLOSED_SUCCESS_RE,",
    "  CST_OFFSET_MS,",
    "  classifyDoudianAftersaleStage,",
    "  classifyDoudianOrderStatus,",
    "  excelSerialToCstUtcMs,",
    "  extractDoudianOrderTags,",
    "  isCorruptedExcelOrderId,",
    "  normalizeCarrierCodeForCsv,",
    "  normalizeCstBillTimeText,",
    '} from "./sharedDoudianRules.js";',
  ].join("\n");
  const csvAliases = [
    "export {",
    "  decodeCsvText as decodeCsvBytes,",
    "  normalizeCsvCarrierCode as normalizeCarrierCode,",
    "  parseCsvCstDateTimeMs as parseCstDateTimeMs,",
    "};",
  ].join("\n");
  const adminCsvJs = `${csvHeader}\n\n${csvStripped}\n${csvAliases}\n`;
  const csvExports = extractExportNames(csvWithoutAllowedImports);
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
  const synthSuffixMatch = orderIdentitySource.match(/const\s+SYNTH_CHILD_SUFFIX_RE\s*=\s*(\/[^;\n]+\/)\s*;/);
  if (!synthSuffixMatch) {
    throw new Error("Could not extract SYNTH_CHILD_SUFFIX_RE from packages/shared/src/doudian/orderIdentity.ts");
  }
  const strippedBody = cleanStripped(
    strippedEsm
      .replace(/^\/\/[^\n]*$/gm, "")
      .replace(/^export\s+(?=(?:const|let|var|function|async\s+function)\b)/gm, ""),
  );
  const inPageOrderSlotHelper = `const SYNTH_ORDER_SLOT_RE = ${synthSuffixMatch[1]};\nfunction stripSyntheticOrderSlot(id) {\n  return String(id ?? "").trim().replace(SYNTH_ORDER_SLOT_RE, "");\n}`;
  const inPageModuleBody = cleanStripped(`${strippedBody}\n${inPageOrderSlotHelper}`);
  const rulesVersion = crypto.createHash("sha256").update(inPageModuleBody).digest("hex").slice(0, 12);
  const inPageBody = `(() => {\n  const _rk = Symbol.for("app.rules.v1");\n  const _rv = ${JSON.stringify(rulesVersion)};\n  if (globalThis[_rk] && globalThis[_rk].__version === _rv) return;\n  const _mod = (() => {\n${inPageModuleBody}\nreturn {\n  __version: _rv,\n  CST_OFFSET_MS,\n  toCstDate,\n  excelSerialToCstUtcMs,\n  DOUDIAN_FALLBACK_CARRIER_ALLOWLIST,\n  CANCELLED_DOUDIAN_TRACK_STATUSES,\n  AFTERSALE_CLOSED_TEXT_STRIP_RE,\n  matchKnownCarrierCode,\n  normalizeCarrierCodeRaw,\n  normalizeCarrierCode,\n  normalizeCarrierCodeForCsv,\n  inferCarrierCodeFromTrackingNo,\n  extractDoudianOrderTags,\n  isCorruptedExcelOrderId,\n  classifyDoudianAftersaleStage,\n  classifyAftersaleStatusText,\n  isClosedDoudianChildSkuItem,\n  hasActiveDoudianItemAftersale,\n  stripSyntheticOrderSlot,\n};\n  })();\n  try { Object.defineProperty(globalThis, _rk, { value: _mod, enumerable: false, configurable: true }); }\n  catch { globalThis[_rk] = _mod; }\n})();\n`;
  const inPageTs = `// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts + packages/shared/src/doudian/rulesCore.ts — DO NOT EDIT.\n// Run: node scripts/sync-shared-browser.mjs\n\nexport const SHARED_DOUDIAN_RULES_JS: string = ${JSON.stringify(inPageBody)};\n`;
  const readOnlyWeaverActions = Object.keys(CLOUD_ACTION_META)
    .filter((action) => CLOUD_ACTION_META[action].domain === "weaver" && CLOUD_ACTION_META[action].readOnly)
    .sort();
  const readOnlyWeaverBlock = `export const READ_ONLY_WEAVER_ACTIONS = Object.freeze([\n${readOnlyWeaverActions.map((a) => `  ${JSON.stringify(a)},`).join("\n")}\n] as const);\n`;
  const mpWeaverSharedPrimitivesTs = `// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts + packages/shared/src/contracts/cloudContracts.ts — DO NOT EDIT.\n// Run: node scripts/sync-shared-browser.mjs\n\n${cleanStripped(primSource)}\n${readOnlyWeaverBlock}`;
  const buyerRefundTriggersBlock = `export const BUYER_REFUND_TRIGGERS = Object.freeze([\n${BUYER_REFUND_TRIGGERS.map((t) => `  ${JSON.stringify(t)},`).join("\n")}\n] as const);\n`;
  const mpBuyerSharedPrimitivesTs = `// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts + packages/shared/src/contracts/cloudContracts.ts — DO NOT EDIT.\n// Run: node scripts/sync-shared-browser.mjs\n\n${cleanStripped(primSource)}\n${buyerRefundTriggersBlock}`;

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
  const checkOnly = process.argv.includes("--check");
  try {
    const res = syncSharedBrowser({ checkOnly });
    console.log(JSON.stringify(res));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
