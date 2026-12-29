import { isRecord } from "../clientPrimitives.ts";
import { DOUDIAN_HOSTNAME, DOUDIAN_ROOT_DOMAIN } from "./urls.ts";

export const DOUDIAN_EDGE_PACK_SCHEMA_VERSION = 1 as const;
export const DRIFT_BREAKER_SCHEMA_VERSION = 1 as const;

export const WRITER_SECTION_KEYS = ["productClone", "stockDrawer", "onlinePost", "addressModal"] as const;
export type EdgePackWriterSectionKey = (typeof WRITER_SECTION_KEYS)[number];

export const DRIFT_MODULE_KEYS = [
  "productClone",
  "stockDrawer",
  "onlinePost",
  "addressModal",
  "shopIdExtract",
  "presaleRules",
] as const;
export type DriftModuleKey = (typeof DRIFT_MODULE_KEYS)[number];

export type DriftDegradeAction = "xlsx_fallback" | "confirm_once";

export const DEFAULT_DRIFT_DEGRADE_ACTION: Readonly<Record<DriftModuleKey, DriftDegradeAction>> = Object.freeze({
  productClone: "xlsx_fallback",
  presaleRules: "xlsx_fallback",
  stockDrawer: "xlsx_fallback",
  onlinePost: "confirm_once",
  addressModal: "confirm_once",
  shopIdExtract: "confirm_once",
});

export interface ShopIdExtractRules {
  primaryGlobalPaths: string[][];
  fallbackGlobalPaths: string[][];
  cookieKeys: string[];
  queryKeys: string[];
  invalidLiterals: string[];
  maxLength: number;
}

export interface PresaleRadioRules {
  mixedExcludeRegex: string;
  presaleLabelRegex: string;
  presaleParentOnlyRegex: string;
  presaleSubLabelRegex: string;
  spotLabelRegex: string;
  disabledClassRegex: string;
  checkedClassRegex: string;
  presaleDaysHostRegex: string;
  presaleDaysHintRegex: string;
}

export interface ExportHeaderAliases {
  orders?: string[];
  aftersales?: string[];
  parcels?: string[];
  shippingBills?: string[];
}

export interface DoudianEdgePack {
  schemaVersion: number;
  version: string;
  goldenTemplate: {
    templateProductId: string;
    leafCategoryId: string;
    markerTag: string;
  };
  passiveJsonEndpoints: Record<string, { pageUrl: string; urlPatterns: string[] }>;
  writers: {
    productClone: Record<string, string>;
    stockDrawer: Record<string, string | string[]>;
    onlinePost: Record<string, string>;
    addressModal: Record<string, string>;
  };
  shopIdExtract: ShopIdExtractRules;
  presaleRules: PresaleRadioRules;
  exportHeaderAliases?: ExportHeaderAliases;
}

export interface DoudianDriftBreakerModuleEntry {
  module: DriftModuleKey;
  action: DriftDegradeAction;
  reason: string;
  detectedAt: string;
  failedChecks?: string[];
}

export interface DoudianDriftBreakerState {
  schemaVersion: number;
  active: boolean;
  updatedAt: string;
  source: "flever_sentinel" | "canary_pack" | "manual";
  shopSlot: string;
  modules: Partial<Record<DriftModuleKey, DoudianDriftBreakerModuleEntry>>;
  lastAriaSnapshotPath?: string;
}

export interface EdgePackValidationOptions {
  readonly isSafeRegex?: (pattern: string) => boolean;
  readonly allowLoopbackUrls?: boolean;
}

export type EdgePackValidationResult =
  | { readonly ok: true; readonly pack: DoudianEdgePack; readonly regexCount: number }
  | { readonly ok: false; readonly errors: readonly string[] };

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_GLOBAL_SEGMENTS = new Set(["__proto__", "constructor", "prototype", "eval", "Function", "process", "require", "global", "globalThis", "window", "document"]);
const SAFE_GLOBAL_SEGMENT_RE = /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/;
const SAFE_PARAM_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NUMERIC_ID_RE = /^[1-9]\d{0,31}$/;
const REQUIRED_PRESALE_KEYS: ReadonlyArray<keyof PresaleRadioRules> = [
  "mixedExcludeRegex",
  "presaleLabelRegex",
  "presaleParentOnlyRegex",
  "presaleSubLabelRegex",
  "spotLabelRegex",
  "disabledClassRegex",
  "checkedClassRegex",
  "presaleDaysHostRegex",
  "presaleDaysHintRegex",
];

const EXECUTABLE_JS_VECTOR_RE =
  /(?:javascript\s*:|vbscript\s*:|data\s*:\s*(?:text\/(?:javascript|html)|application\/(?:javascript|xhtml\+xml)|image\/svg\+xml)|<\s*script\b|<\s*svg\b|\bon[a-z]+\s*=|\bfunction\s*\(|\beval\s*(?:\(|`|\/\*)|\bnew\s+Function\b|\bimport\s*\(|\brequire\s*\(|\bchild_process\b|\bprocess\s*(?:\.|\?\.|\[)|\bglobalThis\s*(?:\.|\?\.|\[)|\bwindow\s*(?:\.|\?\.|\[)|\bdocument\s*(?:\.|\?\.|\[)|(?:[)\w$]\s*=>)|;\s*return\b)/i;

const BACKREFERENCE_RE = /\\[1-9]/;
const COMPACT_URI_SCHEME_RE = /(?:javascript:|vbscript:|data:text\/javascript|data:application\/javascript|data:text\/html|data:image\/svg\+xml|data:application\/xhtml\+xml)/i;
export const MAX_SAFE_REGEX_REPETITIONS = 25;

export function hasObviousReDoS(pattern: string): boolean {
  if (typeof pattern !== "string" || !pattern || pattern.length > 260) return true;
  if (BACKREFERENCE_RE.test(pattern)) return true;
  let inCharClass = false;
  let totalRepetitions = 0;
  const stack: Array<{ hasQuantifier: boolean }> = [];
  const readQuantifier = (startIdx: number): { isMulti: boolean; endIdx: number } | null => {
    const ch = pattern[startIdx];
    let res: { isMulti: boolean; endIdx: number } | null = null;
    if (ch === "+" || ch === "*") res = { isMulti: true, endIdx: startIdx };
    else if (ch === "?") res = { isMulti: false, endIdx: startIdx };
    else if (ch === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(startIdx));
      if (!m) return null;
      const min = Number(m[1]);
      const hasComma = m[0].includes(",");
      const max = hasComma ? (m[2] ? Number(m[2]) : Number.POSITIVE_INFINITY) : min;
      res = { isMulti: max > 1, endIdx: startIdx + m[0].length - 1 };
    }
    if (!res) return null;
    if (pattern[res.endIdx + 1] === "?") {
      res = { isMulti: res.isMulti, endIdx: res.endIdx + 1 };
    }
    return res;
  };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") { i++; continue; }
    if (inCharClass) { if (ch === "]") inCharClass = false; continue; }
    if (ch === "[") { inCharClass = true; continue; }
    if (ch === "(") {
      stack.push({ hasQuantifier: false });
      if (pattern[i + 1] === "?") {
        const rest = pattern.slice(i + 2);
        const namedMatch = /^<(?!=|!)[^>]+>/.exec(rest);
        if (namedMatch) {
          i += 1 + namedMatch[0].length;
        } else if (rest.startsWith(":")) {
          i += 2;
        } else if (rest.startsWith("=") || rest.startsWith("!")) {
          i += 2;
        } else if (rest.startsWith("<=") || rest.startsWith("<!")) {
          i += 3;
        } else {
          const flagsMatch = /^[imsux-]+:/.exec(rest);
          if (flagsMatch) i += 1 + flagsMatch[0].length;
        }
      }
      continue;
    }
    if (ch === ")") {
      const closed = stack.pop();
      if (!closed) return true;
      const q = readQuantifier(i + 1);
      if (q) {
        totalRepetitions += 1;
        if (totalRepetitions > MAX_SAFE_REGEX_REPETITIONS) return true;
        if (q.isMulti && closed.hasQuantifier) return true;
        const parent = stack[stack.length - 1];
        if (parent) parent.hasQuantifier = true;
        i = q.endIdx;
      } else if (closed.hasQuantifier) {
        const parent = stack[stack.length - 1];
        if (parent) parent.hasQuantifier = true;
      }
      continue;
    }
    const q = readQuantifier(i);
    if (q) {
      totalRepetitions += 1;
      if (totalRepetitions > MAX_SAFE_REGEX_REPETITIONS) return true;
      const top = stack[stack.length - 1];
      if (top) top.hasQuantifier = true;
      i = q.endIdx;
    }
  }
  return inCharClass || stack.length > 0;
}

export function containsExecutableJsVector(value: string): boolean {
  if (EXECUTABLE_JS_VECTOR_RE.test(value)) return true;
  const compact = value.replace(/[\s\x00-\x1f\x7f]+/g, "");
  return COMPACT_URI_SCHEME_RE.test(compact);
}

export function isAllowedEdgePackUrl(rawUrl: string, allowLoopbackUrls = true): boolean {
  if (typeof rawUrl !== "string") return false;
  if (/[\x00-\x1f\x7f\\]/.test(rawUrl)) return false;
  const clean = rawUrl.trim();
  if (!clean || containsExecutableJsVector(clean)) return false;
  if (clean.startsWith("/")) {
    if (clean.startsWith("//") || !URL.canParse(clean, `https://${DOUDIAN_HOSTNAME}`)) return false;
    const resolved = new URL(clean, `https://${DOUDIAN_HOSTNAME}`);
    return resolved.origin === `https://${DOUDIAN_HOSTNAME}` && !resolved.username && !resolved.password;
  }
  if (!URL.canParse(clean)) return false;
  const u = new URL(clean);
  if (u.username || u.password) return false;
  if (u.protocol === "https:") {
    return u.hostname === DOUDIAN_HOSTNAME || u.hostname.endsWith(`.${DOUDIAN_ROOT_DOMAIN}`);
  }
  if (allowLoopbackUrls && u.protocol === "http:") {
    return u.hostname === "127.0.0.1" || u.hostname === "localhost";
  }
  return false;
}

function scanForbiddenOwnKeys(node: unknown, pathLabel: string, errors: string[], seen = new Set<object>()): void {
  if (!node || typeof node !== "object") return;
  if (seen.has(node)) {
    errors.push(`${pathLabel}: circular reference is forbidden`);
    return;
  }
  seen.add(node);
  if (Array.isArray(node)) {
    node.forEach((item, idx) => scanForbiddenOwnKeys(item, `${pathLabel}[${idx}]`, errors, seen));
    return;
  }
  for (const key of Object.getOwnPropertyNames(node)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      errors.push(`${pathLabel}.${key}: forbidden prototype key`);
      continue;
    }
    scanForbiddenOwnKeys((node as Record<string, unknown>)[key], `${pathLabel}.${key}`, errors, seen);
  }
}

export function validateEdgePackRegexField(
  pathLabel: string,
  pattern: unknown,
  opts: EdgePackValidationOptions,
  errors: string[],
): boolean {
  if (typeof pattern !== "string") {
    errors.push(`${pathLabel}: regex must be a string`);
    return false;
  }
  const clean = pattern.trim();
  if (!clean || clean.length > 260) {
    errors.push(`${pathLabel}: regex must be a non-empty string (<= 260 chars)`);
    return false;
  }
  if (containsExecutableJsVector(clean)) {
    errors.push(`${pathLabel}: regex contains forbidden executable JS vector`);
    return false;
  }
  try {
    new RegExp(clean);
  } catch {
    errors.push(`${pathLabel}: invalid regex syntax`);
    return false;
  }
  if (hasObviousReDoS(clean)) {
    errors.push(`${pathLabel}: unsafe regex rejected (nested quantifier or backreference)`);
    return false;
  }
  if (opts.isSafeRegex && !opts.isSafeRegex(clean)) {
    errors.push(`${pathLabel}: unsafe regex rejected by safe-regex2`);
    return false;
  }
  return true;
}

function validatePathList(
  pathLabel: string,
  rawList: unknown,
  errors: string[],
  requireNonEmpty: boolean,
): string[][] {
  if (!Array.isArray(rawList)) {
    errors.push(`${pathLabel}: must be an array of string segment arrays`);
    return [];
  }
  if (requireNonEmpty && rawList.length === 0) {
    errors.push(`${pathLabel}: must not be empty`);
    return [];
  }
  const out: string[][] = [];
  rawList.forEach((entry, idx) => {
    const itemLabel = `${pathLabel}[${idx}]`;
    if (!Array.isArray(entry) || entry.length === 0 || entry.length > 8) {
      errors.push(`${itemLabel}: path must be a non-empty segment array (<= 8 segments)`);
      return;
    }
    const segs: string[] = [];
    for (let s = 0; s < entry.length; s++) {
      const seg = entry[s];
      if (typeof seg !== "string" || !SAFE_GLOBAL_SEGMENT_RE.test(seg) || FORBIDDEN_GLOBAL_SEGMENTS.has(seg)) {
        errors.push(`${itemLabel}[${s}]: invalid identifier segment "${String(seg)}"`);
        return;
      }
      segs.push(seg);
    }
    out.push(segs);
  });
  return out;
}

function validateKeyList(pathLabel: string, rawList: unknown, errors: string[]): string[] {
  if (!Array.isArray(rawList) || rawList.length === 0) {
    errors.push(`${pathLabel}: must be a non-empty string array`);
    return [];
  }
  const out: string[] = [];
  rawList.forEach((item, idx) => {
    if (typeof item !== "string" || !SAFE_PARAM_KEY_RE.test(item)) {
      errors.push(`${pathLabel}[${idx}]: invalid key "${String(item)}"`);
      return;
    }
    out.push(item);
  });
  return out;
}

function validateStringField(pathLabel: string, val: unknown, maxLen: number, errors: string[]): string {
  if (typeof val !== "string") {
    errors.push(`${pathLabel}: must be a string`);
    return "";
  }
  const clean = val.trim();
  if (!clean || clean.length > maxLen) {
    errors.push(`${pathLabel}: must be a non-empty string (<= ${maxLen} chars)`);
    return "";
  }
  if (containsExecutableJsVector(clean)) {
    errors.push(`${pathLabel}: contains forbidden executable JS vector`);
    return "";
  }
  return clean;
}

export function validateDoudianEdgePack(
  raw: unknown,
  opts: EdgePackValidationOptions = {},
): EdgePackValidationResult {
  const errors: string[] = [];
  let regexCount = 0;
  const allowLoopback = opts.allowLoopbackUrls ?? true;

  if (!isRecord(raw)) {
    return { ok: false, errors: ["edgePack: root must be a JSON object"] };
  }
  scanForbiddenOwnKeys(raw, "edgePack", errors);

  const schemaVersion = raw.schemaVersion ?? DOUDIAN_EDGE_PACK_SCHEMA_VERSION;
  if (schemaVersion !== DOUDIAN_EDGE_PACK_SCHEMA_VERSION) {
    errors.push(`edgePack.schemaVersion: expected ${DOUDIAN_EDGE_PACK_SCHEMA_VERSION}, received ${String(schemaVersion)}`);
  }
  const version = validateStringField("edgePack.version", raw.version, 64, errors);

  const gtRaw = raw.goldenTemplate;
  if (!isRecord(gtRaw)) {
    errors.push("edgePack.goldenTemplate: must be an object");
  }
  const templateProductId = isRecord(gtRaw) ? validateStringField("edgePack.goldenTemplate.templateProductId", gtRaw.templateProductId, 64, errors) : "";
  const leafCategoryId = isRecord(gtRaw) ? validateStringField("edgePack.goldenTemplate.leafCategoryId", gtRaw.leafCategoryId, 64, errors) : "";
  const markerTag = isRecord(gtRaw) ? validateStringField("edgePack.goldenTemplate.markerTag", gtRaw.markerTag, 64, errors) : "";
  if (templateProductId && !NUMERIC_ID_RE.test(templateProductId)) {
    errors.push("edgePack.goldenTemplate.templateProductId: must be a numeric ID");
  }
  if (leafCategoryId && !NUMERIC_ID_RE.test(leafCategoryId)) {
    errors.push("edgePack.goldenTemplate.leafCategoryId: must be a numeric ID");
  }

  const passiveJsonEndpoints: Record<string, { pageUrl: string; urlPatterns: string[] }> = {};
  if (!isRecord(raw.passiveJsonEndpoints)) {
    errors.push("edgePack.passiveJsonEndpoints: must be an object");
  } else {
    for (const [epKey, epVal] of Object.entries(raw.passiveJsonEndpoints)) {
      if (!isRecord(epVal)) {
        errors.push(`edgePack.passiveJsonEndpoints.${epKey}: must be an object`);
        continue;
      }
      const pageUrl = validateStringField(`edgePack.passiveJsonEndpoints.${epKey}.pageUrl`, epVal.pageUrl, 260, errors);
      if (pageUrl && !isAllowedEdgePackUrl(pageUrl, allowLoopback)) {
        errors.push(`edgePack.passiveJsonEndpoints.${epKey}.pageUrl: URL "${pageUrl}" outside allowed Doudian domain`);
      }
      if (!Array.isArray(epVal.urlPatterns) || epVal.urlPatterns.length === 0) {
        errors.push(`edgePack.passiveJsonEndpoints.${epKey}.urlPatterns: must be a non-empty string array`);
        continue;
      }
      const urlPatterns: string[] = [];
      epVal.urlPatterns.forEach((pat, idx) => {
        const cleanPat = validateStringField(`edgePack.passiveJsonEndpoints.${epKey}.urlPatterns[${idx}]`, pat, 200, errors);
        if (cleanPat) urlPatterns.push(cleanPat);
      });
      passiveJsonEndpoints[epKey] = { pageUrl, urlPatterns };
    }
  }

  const writers: DoudianEdgePack["writers"] = {
    productClone: {},
    stockDrawer: {},
    onlinePost: {},
    addressModal: {},
  };
  if (!isRecord(raw.writers)) {
    errors.push("edgePack.writers: must be an object");
  } else {
    for (const secKey of WRITER_SECTION_KEYS) {
      const secRaw = raw.writers[secKey];
      if (!isRecord(secRaw)) {
        errors.push(`edgePack.writers.${secKey}: must be an object`);
        continue;
      }
      const target = writers[secKey] as Record<string, string | string[]>;
      for (const [fieldKey, fieldVal] of Object.entries(secRaw)) {
        const fieldPath = `edgePack.writers.${secKey}.${fieldKey}`;
        if (Array.isArray(fieldVal)) {
          if (/(?:url|template|regex)$/i.test(fieldKey)) {
            errors.push(`${fieldPath}: array value is forbidden for URL/template/regex field`);
            continue;
          }
          if (fieldVal.length === 0) {
            errors.push(`${fieldPath}: array must not be empty`);
            continue;
          }
          const arr: string[] = [];
          fieldVal.forEach((it, idx) => {
            const s = validateStringField(`${fieldPath}[${idx}]`, it, 200, errors);
            if (s) arr.push(s);
          });
          target[fieldKey] = arr;
          continue;
        }
        const s = validateStringField(fieldPath, fieldVal, 260, errors);
        if (s && /(?:url|template)$/i.test(fieldKey) && !isAllowedEdgePackUrl(s, allowLoopback)) {
          errors.push(`${fieldPath}: URL "${s}" outside allowed Doudian domain`);
        }
        if (/regex$/i.test(fieldKey)) {
          regexCount++;
          validateEdgePackRegexField(fieldPath, fieldVal, opts, errors);
        }
        target[fieldKey] = s;
      }
    }
  }

  const shopRaw = raw.shopIdExtract;
  let shopIdExtract: ShopIdExtractRules = {
    primaryGlobalPaths: [],
    fallbackGlobalPaths: [],
    cookieKeys: [],
    queryKeys: [],
    invalidLiterals: ["0", "null", "undefined", "nan"],
    maxLength: 64,
  };
  if (!isRecord(shopRaw)) {
    errors.push("edgePack.shopIdExtract: must be an object");
  } else {
    const primaryGlobalPaths = validatePathList("edgePack.shopIdExtract.primaryGlobalPaths", shopRaw.primaryGlobalPaths, errors, true);
    const fallbackGlobalPaths = validatePathList("edgePack.shopIdExtract.fallbackGlobalPaths", shopRaw.fallbackGlobalPaths, errors, false);
    const cookieKeys = validateKeyList("edgePack.shopIdExtract.cookieKeys", shopRaw.cookieKeys, errors);
    const queryKeys = validateKeyList("edgePack.shopIdExtract.queryKeys", shopRaw.queryKeys, errors);
    const invalidLiterals: string[] = [];
    if (!Array.isArray(shopRaw.invalidLiterals) || shopRaw.invalidLiterals.length === 0) {
      errors.push("edgePack.shopIdExtract.invalidLiterals: must be a non-empty string array");
    } else {
      shopRaw.invalidLiterals.forEach((item, idx) => {
        if (typeof item !== "string" || !item.trim() || item.length > 32) {
          errors.push(`edgePack.shopIdExtract.invalidLiterals[${idx}]: invalid literal`);
          return;
        }
        invalidLiterals.push(item.trim().toLowerCase());
      });
    }
    const maxLen = shopRaw.maxLength;
    if (typeof maxLen !== "number" || !Number.isInteger(maxLen) || maxLen < 8 || maxLen > 128) {
      errors.push("edgePack.shopIdExtract.maxLength: must be an integer between 8 and 128");
    }
    shopIdExtract = {
      primaryGlobalPaths,
      fallbackGlobalPaths,
      cookieKeys,
      queryKeys,
      invalidLiterals,
      maxLength: typeof maxLen === "number" && Number.isInteger(maxLen) ? maxLen : 64,
    };
  }

  const presaleRaw = raw.presaleRules;
  const presaleRules: Record<string, string> = {};
  if (!isRecord(presaleRaw)) {
    errors.push("edgePack.presaleRules: must be an object");
  } else {
    for (const key of REQUIRED_PRESALE_KEYS) {
      regexCount++;
      const val = presaleRaw[key];
      if (validateEdgePackRegexField(`edgePack.presaleRules.${key}`, val, opts, errors)) {
        presaleRules[key] = (val as string).trim();
      }
    }
  }

  let exportHeaderAliases: ExportHeaderAliases | undefined;
  if (raw.exportHeaderAliases !== undefined) {
    if (!isRecord(raw.exportHeaderAliases)) {
      errors.push("edgePack.exportHeaderAliases: must be an object when present");
    } else {
      const aliases: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(raw.exportHeaderAliases)) {
        if (!Array.isArray(v) || v.length === 0) {
          errors.push(`edgePack.exportHeaderAliases.${k}: must be a non-empty string array`);
          continue;
        }
        const cleaned: string[] = [];
        v.forEach((h, idx) => {
          const s = validateStringField(`edgePack.exportHeaderAliases.${k}[${idx}]`, h, 64, errors);
          if (s) cleaned.push(s);
        });
        aliases[k] = cleaned;
      }
      exportHeaderAliases = aliases as ExportHeaderAliases;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const pack: DoudianEdgePack = {
    schemaVersion: DOUDIAN_EDGE_PACK_SCHEMA_VERSION,
    version,
    goldenTemplate: { templateProductId, leafCategoryId, markerTag },
    passiveJsonEndpoints,
    writers,
    shopIdExtract,
    presaleRules: presaleRules as unknown as PresaleRadioRules,
    ...(exportHeaderAliases ? { exportHeaderAliases } : {}),
  };
  return { ok: true, pack, regexCount };
}

export function collectEdgePackRegexEntries(pack: DoudianEdgePack): Array<{ path: string; pattern: string }> {
  const entries: Array<{ path: string; pattern: string }> = [];
  for (const secKey of WRITER_SECTION_KEYS) {
    const sec = pack.writers[secKey] as Record<string, unknown>;
    for (const [k, v] of Object.entries(sec)) {
      if (/regex$/i.test(k) && typeof v === "string") {
        entries.push({ path: `writers.${secKey}.${k}`, pattern: v });
      }
    }
  }
  for (const key of REQUIRED_PRESALE_KEYS) {
    const v = pack.presaleRules[key];
    if (typeof v === "string") {
      entries.push({ path: `presaleRules.${key}`, pattern: v });
    }
  }
  return entries;
}

export function isValidLocatorPatchValue(
  key: string,
  baseVal: unknown,
  patchVal: unknown,
  opts: EdgePackValidationOptions = {},
): boolean {
  if (/(?:url|template)$/i.test(key)) return false;
  if (Array.isArray(baseVal)) {
    return (
      Array.isArray(patchVal) &&
      patchVal.length > 0 &&
      patchVal.every((x) => typeof x === "string" && x.length <= 200 && x.trim().length > 0 && !containsExecutableJsVector(x))
    );
  }
  if (typeof patchVal !== "string" || patchVal.length > 260) return false;
  const clean = patchVal.trim();
  if (!clean || containsExecutableJsVector(clean)) return false;
  if (/regex$/i.test(key)) {
    const tmpErrors: string[] = [];
    return validateEdgePackRegexField(key, clean, opts, tmpErrors);
  }
  return true;
}

export function parseDriftBreakerState(raw: unknown): DoudianDriftBreakerState | null {
  if (!isRecord(raw)) return null;
  if (Object.prototype.hasOwnProperty.call(raw, "__proto__")) return null;
  if (raw.schemaVersion !== DRIFT_BREAKER_SCHEMA_VERSION) return null;
  if (typeof raw.active !== "boolean") return null;
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt.trim() : "";
  if (!updatedAt) return null;
  const source = raw.source === "flever_sentinel" || raw.source === "canary_pack" || raw.source === "manual"
    ? raw.source
    : null;
  if (!source) return null;
  const shopSlot = typeof raw.shopSlot === "string" && raw.shopSlot.trim() ? raw.shopSlot.trim().toUpperCase() : "FLEVER";
  if (!isRecord(raw.modules)) return null;
  const modules: Partial<Record<DriftModuleKey, DoudianDriftBreakerModuleEntry>> = {};
  const allowedSet = new Set<string>(DRIFT_MODULE_KEYS);
  for (const [k, v] of Object.entries(raw.modules)) {
    if (!allowedSet.has(k) || !isRecord(v)) continue;
    const modKey = k as DriftModuleKey;
    const action: DriftDegradeAction = v.action === "xlsx_fallback" || v.action === "confirm_once"
      ? v.action
      : DEFAULT_DRIFT_DEGRADE_ACTION[modKey];
    const reason = typeof v.reason === "string" ? v.reason.trim().slice(0, 500) : "";
    const detectedAt = typeof v.detectedAt === "string" ? v.detectedAt.trim() : updatedAt;
    const failedChecks = Array.isArray(v.failedChecks)
      ? v.failedChecks.filter((c): c is string => typeof c === "string" && c.trim().length > 0).map((c) => c.trim().slice(0, 160))
      : undefined;
    modules[modKey] = {
      module: modKey,
      action,
      reason: reason || `检测到 ${modKey} 结构漂移`,
      detectedAt,
      ...(failedChecks && failedChecks.length > 0 ? { failedChecks } : {}),
    };
  }
  if (raw.active !== (Object.keys(modules).length > 0)) return null;
  const lastAriaSnapshotPath = typeof raw.lastAriaSnapshotPath === "string" && raw.lastAriaSnapshotPath.trim()
    ? raw.lastAriaSnapshotPath.trim().slice(0, 400)
    : undefined;
  return {
    schemaVersion: DRIFT_BREAKER_SCHEMA_VERSION,
    active: raw.active,
    updatedAt,
    source,
    shopSlot,
    modules,
    ...(lastAriaSnapshotPath ? { lastAriaSnapshotPath } : {}),
  };
}

export function evaluateDriftBreakerForModule(
  state: DoudianDriftBreakerState | null | undefined,
  module: DriftModuleKey,
): DoudianDriftBreakerModuleEntry | null {
  if (!state || !state.active) return null;
  return state.modules[module] ?? null;
}

export function createDriftBreakerState(input: {
  source: DoudianDriftBreakerState["source"];
  shopSlot: string;
  driftedModules: ReadonlyArray<{ module: DriftModuleKey; reason: string; failedChecks?: readonly string[]; action?: DriftDegradeAction }>;
  lastAriaSnapshotPath?: string;
  nowIso?: string;
}): DoudianDriftBreakerState {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const modules: Partial<Record<DriftModuleKey, DoudianDriftBreakerModuleEntry>> = {};
  for (const item of input.driftedModules) {
    modules[item.module] = {
      module: item.module,
      action: item.action ?? DEFAULT_DRIFT_DEGRADE_ACTION[item.module],
      reason: item.reason.trim().slice(0, 500) || `检测到 ${item.module} 结构漂移`,
      detectedAt: nowIso,
      ...(item.failedChecks && item.failedChecks.length > 0
        ? { failedChecks: item.failedChecks.map((c) => c.trim().slice(0, 160)).filter(Boolean) }
        : {}),
    };
  }
  return {
    schemaVersion: DRIFT_BREAKER_SCHEMA_VERSION,
    active: Object.keys(modules).length > 0,
    updatedAt: nowIso,
    source: input.source,
    shopSlot: input.shopSlot.trim().toUpperCase() || "FLEVER",
    modules,
    ...(input.lastAriaSnapshotPath ? { lastAriaSnapshotPath: input.lastAriaSnapshotPath } : {}),
  };
}
