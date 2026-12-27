import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DOUDIAN_HOSTNAME,
  DOUDIAN_ORIGIN,
  DOUDIAN_ROOT_DOMAIN,
  findFirstNonZeroDoudianBizCode,
  isAllowedExternalEndpointUrl,
  redactSensitiveText,
  resolveDoudianGoldenTemplate,
  type DoudianGoldenTemplateTarget,
  type DoudianShopProfile,
} from "@wxtz/shared";
import { errMsg, isRecord, readJsonSafe, writeFileAtomic0600 } from "./fsUtils.ts";

const BASE_LOCATORS_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "playbooks", "doudian-locators.json");
const WRITER_SECTIONS = ["productClone", "stockDrawer", "onlinePost", "addressModal"] as const;

export interface DoudianLocatorsConfig {
  version: string;
  goldenTemplate: { templateProductId: string; leafCategoryId: string; markerTag: string };
  passiveJsonEndpoints: Record<string, { pageUrl: string; urlPatterns: string[] }>;
  writers: {
    productClone: Record<string, string>;
    stockDrawer: Record<string, string | string[]>;
    onlinePost: Record<string, string>;
    addressModal: Record<string, string>;
  };
}

export type WriterSectionKey = keyof DoudianLocatorsConfig["writers"];

function isAllowedLocatorUrl(rawUrl: string): boolean {
  const clean = rawUrl.trim();
  if (!clean) return false;
  try {
    const u = new URL(clean);
    if (u.protocol === "https:") return u.hostname === DOUDIAN_HOSTNAME || u.hostname.endsWith(`.${DOUDIAN_ROOT_DOMAIN}`);
    if (u.protocol === "http:") return u.hostname === "127.0.0.1" || u.hostname === "localhost";
    return false;
  } catch (err) {
    console.warn("[ariaHealer] invalid locator URL:", clean, errMsg(err));
    return false;
  }
}

function isValidLocatorPatchValue(key: string, baseVal: unknown, patchVal: unknown): boolean {
  if (Array.isArray(baseVal)) {
    return Array.isArray(patchVal) && patchVal.length > 0 && patchVal.every((x) => typeof x === "string" && x.trim().length > 0 && x.length <= 200);
  }
  if (typeof patchVal !== "string") return false;
  const clean = patchVal.trim();
  if (!clean || clean.length > 260) return false;
  if (/url$/i.test(key)) return isAllowedLocatorUrl(clean);
  if (/regex$/i.test(key)) {
    try { new RegExp(clean); return true; } catch (err) { console.warn("[ariaHealer] invalid locator regex:", key, errMsg(err)); return false; }
  }
  return true;
}

function resolveRelativeDoudianUrl(val: string): string {
  return val.startsWith("/") ? `${DOUDIAN_ORIGIN}${val}` : val;
}

export function loadEffectiveLocators(overridePath?: string): DoudianLocatorsConfig {
  const base = JSON.parse(fs.readFileSync(BASE_LOCATORS_PATH, "utf8")) as DoudianLocatorsConfig;
  for (const ep of Object.values(base.passiveJsonEndpoints)) {
    if (typeof ep.pageUrl === "string") ep.pageUrl = resolveRelativeDoudianUrl(ep.pageUrl);
  }
  for (const section of WRITER_SECTIONS) {
    const sec = base.writers[section] as Record<string, unknown>;
    for (const [k, v] of Object.entries(sec)) {
      if (typeof v === "string" && (/(?:url|template)$/i.test(k) && v.startsWith("/"))) {
        sec[k] = resolveRelativeDoudianUrl(v);
      }
    }
  }
  const raw = readJsonSafe(overridePath);
  if (!isRecord(raw) || !isRecord(raw.writers)) return base;
  const merged = structuredClone(base);
  for (const section of WRITER_SECTIONS) {
    const patch = raw.writers[section];
    const baseSection = merged.writers[section] as Record<string, unknown>;
    if (!isRecord(patch)) continue;
    for (const [k, v] of Object.entries(patch)) {
      if (!Object.prototype.hasOwnProperty.call(baseSection, k)) continue;
      if (!isValidLocatorPatchValue(k, baseSection[k], v)) continue;
      baseSection[k] = v;
    }
  }
  return merged;
}

export function resolveLocatorsForShop(
  locators: DoudianLocatorsConfig,
  profile?: Pick<DoudianShopProfile, "templateProductId" | "leafCategoryId">,
  fallback?: Partial<DoudianGoldenTemplateTarget>,
): DoudianLocatorsConfig {
  const resolved = resolveDoudianGoldenTemplate(profile, {
    templateProductId: fallback?.templateProductId?.trim() || locators.goldenTemplate.templateProductId,
    leafCategoryId: fallback?.leafCategoryId?.trim() || locators.goldenTemplate.leafCategoryId,
  });
  return {
    ...locators,
    goldenTemplate: {
      ...locators.goldenTemplate,
      templateProductId: resolved.templateProductId,
      leafCategoryId: resolved.leafCategoryId,
    },
  };
}

export function sanitizeAriaSnapshot(rawAria: string, maxChars = 12_000): string {
  const clean = redactSensitiveText(String(rawAria ?? ""))
    .replace(/\b\d{18,22}\b/g, "[REDACTED_ORDER_ID]")
    .replace(/\b\d{17}[\dXx]\b/g, "[REDACTED_ID]")
    .trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars)}\n[TRUNCATED]` : clean;
}

export interface AriaHealOptions {
  healerUrl?: string; healerApiKey?: string; overridePath?: string; section: WriterSectionKey;
  fieldKey: string; failedSelector: string; ariaSnapshot: string;
  verifyCandidate: (candidateSelector: string) => Promise<boolean>; fetchImpl?: typeof fetch;
}
export interface AriaHealResult { healed: boolean; disabled?: boolean; selector?: string; reason: string; }

export function isAriaHealerConfigured(url?: string): boolean {
  const clean = String(url ?? "").trim();
  return Boolean(clean && isAllowedExternalEndpointUrl(clean));
}

export async function attemptAriaSelectorHeal(opts: AriaHealOptions): Promise<AriaHealResult> {
  const url = String(opts.healerUrl ?? "").trim();
  if (!isAriaHealerConfigured(url)) {
    return { healed: false, disabled: true, reason: "未配置自愈模型接口，已触发 Fail-Closed 降级至官方 .xlsx / 人工接管" };
  }
  if (/url$/i.test(opts.fieldKey)) {
    return { healed: false, reason: `禁止通过自愈模型覆盖 URL 配置键 ${opts.fieldKey}` };
  }
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, {
      method: "POST", signal: AbortSignal.timeout(8_000),
      headers: { "Content-Type": "application/json", ...(opts.healerApiKey?.trim() ? { Authorization: `Bearer ${opts.healerApiKey.trim()}` } : {}) },
      body: JSON.stringify({
        task: "propose_single_selector", section: opts.section, fieldKey: opts.fieldKey,
        failedSelector: opts.failedSelector, redactedAriaSnapshot: sanitizeAriaSnapshot(opts.ariaSnapshot),
      }),
    });
    if (!res.ok) return { healed: false, reason: `自愈接口返回 HTTP_${res.status}` };
    const body = (await res.json()) as unknown;
    if (!isRecord(body)) return { healed: false, reason: "自愈接口返回非对象响应" };
    if (body.ok === false || (typeof body.error === "string" && body.error.trim())) {
      return { healed: false, reason: `自愈接口返回错误：${String(body.error || "ok=false").slice(0, 120)}` };
    }
    const badCode = findFirstNonZeroDoudianBizCode(body);
    if (badCode) return { healed: false, reason: `自愈接口返回业务异常码 ${badCode}` };
    const candidate = typeof body.selector === "string" ? body.selector.trim() : "";
    if (!candidate || candidate.length > 200) return { healed: false, reason: "自愈模型未返回有效候选定位器" };
    if (/regex$/i.test(opts.fieldKey)) {
      try { new RegExp(candidate); } catch (err) { return { healed: false, reason: `候选定位器正则语法无效（${errMsg(err)}），已丢弃` }; }
    }
    if (!(await opts.verifyCandidate(candidate))) return { healed: false, reason: `候选定位器「${candidate}」未通过 L0 读回硬断言，已丢弃` };
    if (opts.overridePath) persistLocatorOverride(opts.overridePath, opts.section, opts.fieldKey, candidate);
    return { healed: true, selector: candidate, reason: `自愈定位器「${candidate}」已通过 L0 硬断言并写入本地覆盖表` };
  } catch (err) {
    return { healed: false, reason: `自愈请求失败：${errMsg(err)}` };
  }
}

export function persistLocatorOverride(overridePath: string, section: WriterSectionKey, fieldKey: string, selector: string): void {
  const parsed = readJsonSafe(overridePath);
  const writers: Record<string, Record<string, string>> =
    isRecord(parsed) && isRecord(parsed.writers) ? structuredClone(parsed.writers) as Record<string, Record<string, string>> : {};
  writers[section] ??= {};
  writers[section]![fieldKey] = selector;
  writeFileAtomic0600(overridePath, JSON.stringify({ updatedAt: new Date().toISOString(), writers }, null, 2), { throwOnError: true });
}
