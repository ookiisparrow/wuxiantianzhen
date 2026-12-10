import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isAllowedExternalEndpointUrl, redactSensitiveText } from "@wxtz/shared";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE_LOCATORS_PATH = path.join(HERE, "playbooks", "doudian-locators.json");

export interface DoudianLocatorsConfig {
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
}

export type WriterSectionKey = keyof DoudianLocatorsConfig["writers"];

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** Loads base declarative locators merged with any verified local `locators.override.json`. */
export function loadEffectiveLocators(overridePath?: string): DoudianLocatorsConfig {
  const base = JSON.parse(fs.readFileSync(BASE_LOCATORS_PATH, "utf8")) as DoudianLocatorsConfig;
  if (!overridePath || !fs.existsSync(overridePath)) return base;
  try {
    const raw = JSON.parse(fs.readFileSync(overridePath, "utf8")) as unknown;
    if (!isPlainObj(raw) || !isPlainObj(raw.writers)) return base;
    const merged: DoudianLocatorsConfig = structuredClone(base);
    for (const section of ["productClone", "stockDrawer", "onlinePost", "addressModal"] as const) {
      const patch = raw.writers[section];
      if (isPlainObj(patch)) {
        Object.assign(merged.writers[section], patch);
      }
    }
    return merged;
  } catch {
    return base;
  }
}

/** Strips phones, addresses, JWTs, and tokens from ARIA snapshots before optional LLM self-healing. */
export function sanitizeAriaSnapshot(rawAria: string, maxChars = 12_000): string {
  const clean = redactSensitiveText(String(rawAria ?? ""))
    .replace(/\b\d{18,22}\b/g, "[REDACTED_ORDER_ID]")
    .replace(/\b\d{17}[\dXx]\b/g, "[REDACTED_ID]")
    .trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars)}\n[TRUNCATED]` : clean;
}

export interface AriaHealOptions {
  healerUrl?: string;
  healerApiKey?: string;
  overridePath?: string;
  section: WriterSectionKey;
  fieldKey: string;
  failedSelector: string;
  ariaSnapshot: string;
  verifyCandidate: (candidateSelector: string) => Promise<boolean>;
  fetchImpl?: typeof fetch;
}

export interface AriaHealResult {
  healed: boolean;
  selector?: string;
  reason: string;
}

/**
 * Fail-Closed ARIA 异常自愈器：
 * 仅在语义定位超时且非登录过期/非滑块时调用 1 次外部模型，
 * 候选定位器必须通过调用方 L0 读回校验后才写入 `locators.override.json`。
 */
export async function attemptAriaSelectorHeal(opts: AriaHealOptions): Promise<AriaHealResult> {
  const url = String(opts.healerUrl ?? "").trim();
  if (!url || !isAllowedExternalEndpointUrl(url)) {
    return { healed: false, reason: "未配置自愈模型接口，已触发 Fail-Closed 降级至官方 .xlsx / 人工接管" };
  }
  const fetcher = opts.fetchImpl ?? fetch;
  try {
    const res = await fetcher(url, {
      method: "POST",
      signal: AbortSignal.timeout(8_000),
      headers: {
        "Content-Type": "application/json",
        ...(opts.healerApiKey?.trim() ? { Authorization: `Bearer ${opts.healerApiKey.trim()}` } : {}),
      },
      body: JSON.stringify({
        task: "propose_single_selector",
        section: opts.section,
        fieldKey: opts.fieldKey,
        failedSelector: opts.failedSelector,
        redactedAriaSnapshot: sanitizeAriaSnapshot(opts.ariaSnapshot),
      }),
    });
    if (!res.ok) return { healed: false, reason: `自愈接口返回 HTTP_${res.status}` };
    const body = (await res.json()) as unknown;
    const candidate = isPlainObj(body) && typeof body.selector === "string" ? body.selector.trim() : "";
    if (!candidate || candidate.length > 200) {
      return { healed: false, reason: "自愈模型未返回有效候选定位器" };
    }
    const passedL0 = await opts.verifyCandidate(candidate);
    if (!passedL0) {
      return { healed: false, reason: `候选定位器「${candidate}」未通过 L0 读回硬断言，已丢弃` };
    }
    if (opts.overridePath) {
      persistLocatorOverride(opts.overridePath, opts.section, opts.fieldKey, candidate);
    }
    return { healed: true, selector: candidate, reason: `自愈定位器「${candidate}」已通过 L0 硬断言并写入本地覆盖表` };
  } catch (err) {
    return { healed: false, reason: `自愈请求失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export function persistLocatorOverride(
  overridePath: string,
  section: WriterSectionKey,
  fieldKey: string,
  selector: string,
): void {
  let current: { updatedAt: string; writers: Record<string, Record<string, string>> } = {
    updatedAt: new Date().toISOString(),
    writers: {},
  };
  if (fs.existsSync(overridePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(overridePath, "utf8")) as unknown;
      if (isPlainObj(parsed) && isPlainObj(parsed.writers)) {
        current = {
          updatedAt: new Date().toISOString(),
          writers: structuredClone(parsed.writers) as Record<string, Record<string, string>>,
        };
      }
    } catch {
      // reset corrupt override cleanly
    }
  }
  current.writers[section] ??= {};
  current.writers[section]![fieldKey] = selector;
  fs.mkdirSync(path.dirname(overridePath), { recursive: true });
  const tmpPath = `${overridePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(current, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, overridePath);
    try { fs.chmodSync(overridePath, 0o600); } catch {}
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}
