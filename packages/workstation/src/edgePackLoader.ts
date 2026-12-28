import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DOUDIAN_ORIGIN,
  WRITER_SECTION_KEYS,
  evaluateDriftBreakerForModule,
  isValidLocatorPatchValue,
  parseDriftBreakerState,
  validateDoudianEdgePack,
  type DoudianDriftBreakerModuleEntry,
  type DoudianDriftBreakerState,
  type DoudianEdgePack,
  type DriftModuleKey,
  type EdgePackValidationOptions,
} from "@wxtz/shared";
import { errMsg, isRecord, readJsonSafe, writeFileAtomic0600 } from "./fsUtils.ts";

const BASE_EDGE_PACK_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "playbooks", "doudian-locators.json");

export const DEFAULT_DRIFT_BREAKER_PATH = path.join(os.homedir(), ".wxtz-workstation", "doudian-drift-breaker.json");
export const DEFAULT_DRIFT_SNAPSHOT_DIR = path.join(os.homedir(), ".wxtz-workstation", "drift-snapshots");

export function getBaseEdgePackPath(): string {
  return BASE_EDGE_PACK_PATH;
}

export function resolveDriftBreakerPath(overridePath?: string): string {
  const clean = overridePath?.trim() || process.env.WXTZ_DRIFT_BREAKER_PATH?.trim();
  return clean ? path.resolve(clean) : DEFAULT_DRIFT_BREAKER_PATH;
}

function resolveRelativeDoudianUrl(val: string): string {
  return val.startsWith("/") ? `${DOUDIAN_ORIGIN}${val}` : val;
}

export interface LoadEdgePackOptions extends EdgePackValidationOptions {
  readonly basePath?: string;
  readonly overridePath?: string;
}

export function loadValidatedEdgePack(opts: LoadEdgePackOptions = {}): DoudianEdgePack {
  const basePath = opts.basePath?.trim() || BASE_EDGE_PACK_PATH;
  const rawBase: unknown = JSON.parse(fs.readFileSync(basePath, "utf8"));
  const validation = validateDoudianEdgePack(rawBase, {
    isSafeRegex: opts.isSafeRegex,
    allowLoopbackUrls: opts.allowLoopbackUrls ?? true,
  });
  if (!validation.ok) {
    throw new Error(`EDGE_PACK_INVALID: 声明式抖店规则包校验失败（${basePath}）：${validation.errors.join("；")}`);
  }
  const resolved = structuredClone(validation.pack);
  for (const ep of Object.values(resolved.passiveJsonEndpoints)) {
    ep.pageUrl = resolveRelativeDoudianUrl(ep.pageUrl);
  }
  for (const section of WRITER_SECTION_KEYS) {
    const sec = resolved.writers[section] as Record<string, unknown>;
    for (const [k, v] of Object.entries(sec)) {
      if (typeof v === "string" && /(?:url|template)$/i.test(k) && v.startsWith("/")) {
        sec[k] = resolveRelativeDoudianUrl(v);
      }
    }
  }
  const rawOverride = readJsonSafe(opts.overridePath);
  if (!isRecord(rawOverride) || !isRecord(rawOverride.writers)) return resolved;
  for (const section of WRITER_SECTION_KEYS) {
    const patch = rawOverride.writers[section];
    const baseSection = resolved.writers[section] as Record<string, unknown>;
    if (!isRecord(patch)) continue;
    for (const [k, v] of Object.entries(patch)) {
      if (/(?:url|template)$/i.test(k)) continue;
      if (!Object.prototype.hasOwnProperty.call(baseSection, k)) continue;
      if (!isValidLocatorPatchValue(k, baseSection[k], v, { ...opts, allowLoopbackUrls: false })) continue;
      baseSection[k] = Array.isArray(v)
        ? (v as string[]).map((item) => item.trim())
        : (v as string).trim();
    }
  }
  return resolved;
}

function makeFailClosedCorruptBreaker(reason: string): DoudianDriftBreakerState {
  const nowIso = new Date().toISOString();
  return {
    schemaVersion: 1,
    active: true,
    updatedAt: nowIso,
    source: "manual",
    shopSlot: "D1",
    modules: {
      onlinePost: { module: "onlinePost", action: "confirm_once", reason, detectedAt: nowIso },
      productClone: { module: "productClone", action: "xlsx_fallback", reason, detectedAt: nowIso },
      stockDrawer: { module: "stockDrawer", action: "xlsx_fallback", reason, detectedAt: nowIso },
      addressModal: { module: "addressModal", action: "confirm_once", reason, detectedAt: nowIso },
    },
  };
}

export function readDriftBreakerState(breakerPath?: string): DoudianDriftBreakerState | null {
  const target = resolveDriftBreakerPath(breakerPath);
  if (!fs.existsSync(target)) return null;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(target, "utf8"));
    const state = parseDriftBreakerState(parsed);
    if (!state) {
      console.warn("[edgePackLoader] drift breaker schema invalid, failing closed:", target);
      return makeFailClosedCorruptBreaker("断路器文件结构损坏，按 Fail-Closed 自动降级保护");
    }
    return state;
  } catch (err) {
    console.warn("[edgePackLoader] read drift breaker failed, failing closed:", target, errMsg(err));
    return makeFailClosedCorruptBreaker(`断路器文件解析失败（${errMsg(err).slice(0, 80)}），按 Fail-Closed 自动降级保护`);
  }
}

export function writeDriftBreakerState(state: DoudianDriftBreakerState, breakerPath?: string): string {
  const validated = parseDriftBreakerState(state);
  if (!validated) {
    throw new Error("EDGE_PACK_INVALID: drift breaker state failed schema validation");
  }
  const target = resolveDriftBreakerPath(breakerPath);
  writeFileAtomic0600(target, JSON.stringify(validated, null, 2), { throwOnError: true });
  return target;
}

export function clearDriftBreakerState(breakerPath?: string, opts?: { onlySource?: DoudianDriftBreakerState["source"] }): boolean {
  const target = resolveDriftBreakerPath(breakerPath);
  if (!fs.existsSync(target)) return false;
  if (opts?.onlySource) {
    const existing = readDriftBreakerState(target);
    if (existing && existing.source !== opts.onlySource) return false;
  }
  fs.rmSync(target, { force: true });
  return true;
}

export function getActiveDriftBreakerEntry(
  module: DriftModuleKey,
  breakerPath?: string,
): DoudianDriftBreakerModuleEntry | null {
  return evaluateDriftBreakerForModule(readDriftBreakerState(breakerPath), module);
}
