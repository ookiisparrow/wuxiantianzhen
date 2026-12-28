import {
  WRITER_SECTION_KEYS,
  containsExecutableJsVector,
  findFirstNonZeroDoudianBizCode,
  hasObviousReDoS,
  isAllowedExternalEndpointUrl,
  redactSensitiveText,
  resolveDoudianGoldenTemplate,
  type DoudianEdgePack,
  type DoudianGoldenTemplateTarget,
  type DoudianShopProfile,
  type EdgePackWriterSectionKey,
} from "@wxtz/shared";
import { loadValidatedEdgePack } from "./edgePackLoader.ts";
import { errMsg, isRecord, readJsonSafe, writeFileAtomic0600 } from "./fsUtils.ts";

export type DoudianLocatorsConfig = DoudianEdgePack;
export type WriterSectionKey = EdgePackWriterSectionKey;

export function loadEffectiveLocators(overridePath?: string): DoudianLocatorsConfig {
  return loadValidatedEdgePack({ overridePath });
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
  isSafeRegex?: (pattern: string) => boolean;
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
  if (/(?:url|template)$/i.test(opts.fieldKey)) {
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
    if (containsExecutableJsVector(candidate)) {
      return { healed: false, reason: "候选定位器包含可执行脚本特征，已按零 JS 规则包边界拒绝" };
    }
    if (/regex$/i.test(opts.fieldKey)) {
      try { new RegExp(candidate); } catch (err) { return { healed: false, reason: `候选定位器正则语法无效（${errMsg(err)}），已丢弃` }; }
      if (hasObviousReDoS(candidate) || (opts.isSafeRegex && !opts.isSafeRegex(candidate))) {
        return { healed: false, reason: "候选定位器正则存在回溯风险（ReDoS），已丢弃" };
      }
    }
    if (!(await opts.verifyCandidate(candidate))) return { healed: false, reason: `候选定位器「${candidate}」未通过 L0 读回硬断言，已丢弃` };
    if (opts.overridePath) persistLocatorOverride(opts.overridePath, opts.section, opts.fieldKey, candidate, { isSafeRegex: opts.isSafeRegex });
    return { healed: true, selector: candidate, reason: `自愈定位器「${candidate}」已通过 L0 硬断言并写入本地覆盖表` };
  } catch (err) {
    return { healed: false, reason: `自愈请求失败：${errMsg(err)}` };
  }
}

const FORBIDDEN_OVERRIDE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_WRITER_SECTIONS = new Set<string>(WRITER_SECTION_KEYS);

export function persistLocatorOverride(
  overridePath: string,
  section: WriterSectionKey,
  fieldKey: string,
  selector: string,
  opts?: { isSafeRegex?: (pattern: string) => boolean },
): void {
  if (!ALLOWED_WRITER_SECTIONS.has(section) || FORBIDDEN_OVERRIDE_KEYS.has(section)) {
    throw new Error(`EDGE_PACK_INVALID: 非法定位器分组 ${String(section)}`);
  }
  if (typeof fieldKey !== "string" || !fieldKey.trim() || FORBIDDEN_OVERRIDE_KEYS.has(fieldKey)) {
    throw new Error(`EDGE_PACK_INVALID: 非法定位器键名 ${String(fieldKey)}`);
  }
  if (/(?:url|template)$/i.test(fieldKey)) {
    throw new Error(`EDGE_PACK_INVALID: 禁止覆盖 URL 配置键 ${fieldKey}`);
  }
  if (typeof selector !== "string" || selector.length > 260 || !selector.trim()) {
    throw new Error(`EDGE_PACK_INVALID: 定位器值必须为非空字符串且 <= 260 字符 (${section}.${fieldKey})`);
  }
  const cleanSelector = selector.trim();
  if (containsExecutableJsVector(cleanSelector)) {
    throw new Error(`EDGE_PACK_INVALID: 禁止写入包含可执行脚本特征的定位器 (${section}.${fieldKey})`);
  }
  if (/regex$/i.test(fieldKey)) {
    new RegExp(cleanSelector);
    if (hasObviousReDoS(cleanSelector) || (opts?.isSafeRegex && !opts.isSafeRegex(cleanSelector))) {
      throw new Error(`EDGE_PACK_INVALID: 禁止写入存在回溯风险的正则定位器 (${section}.${fieldKey})`);
    }
  }
  const parsed = readJsonSafe(overridePath);
  const writers: Record<string, Record<string, string | string[]>> = {};
  if (isRecord(parsed) && isRecord(parsed.writers)) {
    for (const sec of WRITER_SECTION_KEYS) {
      const rawSec = parsed.writers[sec];
      if (!isRecord(rawSec)) continue;
      const copy: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(rawSec)) {
        if (FORBIDDEN_OVERRIDE_KEYS.has(k)) continue;
        if (typeof v === "string") copy[k] = v;
        else if (Array.isArray(v) && v.every((x) => typeof x === "string")) copy[k] = [...v];
      }
      writers[sec] = copy;
    }
  }
  writers[section] ??= {};
  writers[section]![fieldKey] = cleanSelector;
  writeFileAtomic0600(overridePath, JSON.stringify({ updatedAt: new Date().toISOString(), writers }, null, 2), { throwOnError: true });
}
