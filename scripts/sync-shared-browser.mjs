#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { CLOUD_ACTION_META } from "../packages/shared/src/contracts/cloudContracts.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRIM_FILE = path.join(ROOT, "packages/shared/src/clientPrimitives.ts");
const SRC_FILE = path.join(ROOT, "packages/shared/src/doudian/rulesCore.ts");
const ORDER_IDENTITY_FILE = path.join(ROOT, "packages/shared/src/doudian/orderIdentity.ts");
const ADMIN_OUT = path.join(ROOT, "packages/admin/src/sharedDoudianRules.js");
const INPAGE_OUT = path.join(ROOT, "packages/workstation/src/ego/sharedRulesSnippet.ts");
const MP_WEAVER_OUT = path.join(ROOT, "packages/mp-weaver/utils/sharedPrimitives.ts");
const MP_BUYER_OUT = path.join(ROOT, "packages/mp-buyer/utils/sharedPrimitives.ts");
const ALLOWED_RULES_IMPORT_RE = /^\s*import\s+(?:type\s+)?\{[^}]*\}\s*from\s*["']\.\.\/clientPrimitives\.ts["'];?\r?\n?/gm;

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
  const sharedPrimitivesTs = `// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts — DO NOT EDIT.\n// Run: node scripts/sync-shared-browser.mjs\n\n${cleanStripped(primSource)}`;
  const readOnlyWeaverActions = Object.keys(CLOUD_ACTION_META)
    .filter((action) => CLOUD_ACTION_META[action].domain === "weaver" && CLOUD_ACTION_META[action].readOnly)
    .sort();
  const readOnlyWeaverBlock = `export const READ_ONLY_WEAVER_ACTIONS = Object.freeze([\n${readOnlyWeaverActions.map((a) => `  ${JSON.stringify(a)},`).join("\n")}\n] as const);\n`;
  const mpWeaverSharedPrimitivesTs = `// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts + packages/shared/src/contracts/cloudContracts.ts — DO NOT EDIT.\n// Run: node scripts/sync-shared-browser.mjs\n\n${cleanStripped(primSource)}\n${readOnlyWeaverBlock}`;

  return { adminJs, inPageTs, sharedPrimitivesTs, mpWeaverSharedPrimitivesTs };
}

export function syncSharedBrowser({ checkOnly = false } = {}) {
  const { adminJs, inPageTs, sharedPrimitivesTs, mpWeaverSharedPrimitivesTs } = buildSharedBrowserArtifacts();
  const targets = [
    { filePath: ADMIN_OUT, expected: adminJs, label: "packages/admin/src/sharedDoudianRules.js" },
    { filePath: INPAGE_OUT, expected: inPageTs, label: "packages/workstation/src/ego/sharedRulesSnippet.ts" },
    { filePath: MP_WEAVER_OUT, expected: mpWeaverSharedPrimitivesTs, label: "packages/mp-weaver/utils/sharedPrimitives.ts" },
    { filePath: MP_BUYER_OUT, expected: sharedPrimitivesTs, label: "packages/mp-buyer/utils/sharedPrimitives.ts" },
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
