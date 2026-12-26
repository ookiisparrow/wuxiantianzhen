const SENSITIVE_STEM = "bank.?card|bank.?account|card.?no|id.?card|id.?num(?:ber)?|cert.?no|real.?name|password|passcode|secret|private.?key|api.?(?:v3|key)|mch.?key|session.?key|authorization|cookie|credential|open.?id|union.?id|anti.?self|merge.?key|payout.?draft|saved.?yarn.?draft|yarn.?pool.?balance|buyer.?user.?id|(?:preferred|assigned).?weaver.?id|reserved.?stock.?(?:weaver|doc)|stock.?doc.?id|weaver.?craft|craft.?fee|wx.?fee|raw.?notify.?at|handler.?id|alert.?severity|(?:receiver|buyer|sender|contact).?(?:name|phone|mobile|tel|addr|detail|note|street)";
const ERROR_SENSITIVE_KEY_RE = new RegExp(`^(?:__proto__|constructor|prototype|detail|street|address|addresses|buyer|receiver|sender|weaver|jwt)$|${SENSITIVE_STEM}|\\b(?:jwt|token)\\b|token|phone|mobile|street|smart.?addr|full.?addr|detail.?addr|addr.?detail|home.?addr|address|(?:^|[_-])tel(?:no|number|ext)?\\d*$|[a-z]Tel(?:No|Number|Ext)?\\d*$`, "i");
const NON_ADMIN_ERR_KEY_RE = /^(?:weaver.?id|legal.?entity.?id|doudian.?shop.?id|external.?order.?id|operator.?id|return.?(?:advance|balance|station)|resale.?(?:order|price)|courier.?claim|restock.?qc.?passed)/i;
const MAP_SENSITIVE_KEY_RE = new RegExp(`^(?:__proto__|constructor|prototype|detail|street|address|addresses|phone|mobile|tel(?:no|number)?|jwt|(?:${SENSITIVE_STEM}).*|.*(?:open.?id|union.?id|anti.?self|token).*)$`, "i");
const CIPHER_VALUE_RE = /(?:enc:v[12]:|scrypt\$)/i;
const ERROR_SENSITIVE_VALUE_RE = /(?:enc:v[12]:|scrypt\$|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bas1_[A-Za-z0-9_-]{6,}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b|(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d))/i;
const CARD_DIGIT_VALUE_RE = /(?<!\d)\d{16,19}(?!\d)/;
const SAFE_NUMERIC_ID_KEYS = new Set(["extId", "orderId", "actualOrderId", "externalOrderId", "parentExternalOrderId"]);
const CLOUD_SCHEME_RE = /^cloud:\/\//i;
const KEY_CACHE = new Map<string, readonly string[]>();

type Split<S extends string> = S extends `${infer H} ${infer T}` ? H | Split<T> : S;
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const splitKeys = (spec: string): readonly string[] => {
  let list = KEY_CACHE.get(spec);
  if (!list) {
    const trimmed = spec.trim();
    list = trimmed ? trimmed.split(/\s+/) : [];
    KEY_CACHE.set(spec, list);
  }
  return list;
};

export const isSensitiveFieldKey = (key: string): boolean => ERROR_SENSITIVE_KEY_RE.test(key);
export const isRawCloudMediaUri = (val: unknown): boolean => typeof val === "string" && CLOUD_SCHEME_RE.test(val.trim());

export function pickKeys<T extends object, const K extends readonly (keyof T)[]>(src: T, keys: K): Pick<T, K[number]> {
  const out: Partial<Pick<T, K[number]>> = {};
  if (!isRec(src)) return out as Pick<T, K[number]>;
  for (const k of keys) {
    if (!Object.hasOwn(src, k)) continue;
    const v = src[k];
    if (v !== undefined) out[k] = v;
  }
  return out as Pick<T, K[number]>;
}

export function pick<T extends object, const S extends string>(
  src: T,
  spec: Split<S> extends keyof T ? S : never,
): Pick<T, Split<S> & keyof T> {
  return pickKeys(src, splitKeys(spec) as readonly (Split<S> & keyof T)[]);
}

export function pickOrNull(src: null | undefined, spec: string): null;
export function pickOrNull<T extends object, const S extends string>(
  src: T | null | undefined,
  spec: Split<S> extends keyof T ? S : never,
): Pick<T, Split<S> & keyof T> | null;
export function pickOrNull(src: object | null | undefined, spec: string): Record<string, unknown> | null {
  return isRec(src) ? pickKeys(src, splitKeys(spec) as readonly (keyof object)[]) : null;
}

export function mapObjects<T extends object, R>(items: readonly T[] | undefined, fn: (item: T) => R): R[] {
  if (!Array.isArray(items)) return [];
  const out: R[] = [];
  for (const item of items) if (isRec(item)) out.push(fn(item as T));
  return out;
}

export const pickList = <T extends object, const S extends string>(
  items: readonly T[] | undefined,
  spec: Split<S> extends keyof T ? S : never,
): Array<Pick<T, Split<S> & keyof T>> => mapObjects(items, (item) => pick(item, spec));

export const pickStrArr = <S extends string>(src: readonly S[] | undefined): S[] =>
  Array.isArray(src) ? src.filter((v): v is S => typeof v === "string") : [];

export function omitFromAllowlist<T extends string, const O extends readonly T[]>(
  allowlist: readonly T[],
  omit: O,
): readonly Exclude<T, O[number]>[] {
  const drop = new Set<string>(omit);
  return allowlist.filter((k): k is Exclude<T, O[number]> => !drop.has(k));
}

const isProtoKey = (k: string): boolean => k === "__proto__" || k === "constructor" || k === "prototype";
const isSafeStrVal = (v: unknown): string | undefined =>
  typeof v === "string" && !CIPHER_VALUE_RE.test(v) && !CLOUD_SCHEME_RE.test(v.trim()) ? v : undefined;

function mapRecord<V>(src: unknown, checkKey: (k: string) => boolean, mapVal: (v: unknown) => V | undefined, allowedKeys?: Iterable<string>): Record<string, V> {
  const out: Record<string, V> = {};
  if (!isRec(src)) return out;
  for (const k of allowedKeys ?? Object.keys(src)) {
    if (isProtoKey(k) || (allowedKeys ? !Object.hasOwn(src, k) : !checkKey(k))) continue;
    const v = mapVal(src[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

const isSafeMapKey = (k: string): boolean => !MAP_SENSITIVE_KEY_RE.test(k);
const isSafeMediaMapKey = (k: string): boolean =>
  !isProtoKey(k) && (k.includes("://") || k.includes("/") || !MAP_SENSITIVE_KEY_RE.test(k));

export const pickNumRecord = (src: unknown, allowedKeys?: Iterable<string>): Record<string, number> =>
  mapRecord(src, isSafeMapKey, (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined), allowedKeys);

export const pickStrRecord = (src: unknown, allowedKeys?: Iterable<string>): Record<string, string> =>
  mapRecord(src, isSafeMediaMapKey, isSafeStrVal, allowedKeys);

export const pickStrProps = (src: unknown, spec: string): Record<string, string> =>
  mapRecord(src, isSafeMapKey, isSafeStrVal, splitKeys(spec));

export const pickObjRecord = <T extends object, R>(src: unknown, fn: (item: T) => R, allowedKeys?: Iterable<string>): Record<string, R> =>
  mapRecord(src, isSafeMapKey, (v) => (isRec(v) ? fn(v as T) : undefined), allowedKeys);

function isSensitiveDetailString(val: string, key?: string): boolean {
  if (ERROR_SENSITIVE_VALUE_RE.test(val) || CLOUD_SCHEME_RE.test(val.trim())) return true;
  return (!key || !SAFE_NUMERIC_ID_KEYS.has(key)) && CARD_DIGIT_VALUE_RE.test(val);
}

function scrubDetailValue(val: unknown, depth: number, seen: WeakSet<object>, redactNonAdmin: boolean, key?: string): unknown {
  if (val === null || typeof val === "boolean") return val;
  if (typeof val === "number") return Number.isFinite(val) && !(Number.isInteger(val) && val >= 13_000_000_000 && val <= 19_999_999_999) ? val : undefined;
  if (typeof val === "string") return isSensitiveDetailString(val, key) ? undefined : val;
  if (typeof val !== "object" || depth <= 0 || seen.has(val)) return undefined;
  seen.add(val);
  try {
    if (Array.isArray(val)) {
      const out: unknown[] = [];
      for (const it of val) {
        const clean = scrubDetailValue(it, depth - 1, seen, redactNonAdmin);
        if (clean !== undefined) out.push(clean);
      }
      return val.length > 0 && out.length === 0 ? undefined : out;
    }
    const proto = Object.getPrototypeOf(val);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val)) {
      if (isSensitiveFieldKey(k) || (redactNonAdmin && NON_ADMIN_ERR_KEY_RE.test(k))) continue;
      const desc = Object.getOwnPropertyDescriptor(val, k);
      if (!desc || !("value" in desc)) continue;
      const clean = scrubDetailValue(desc.value, depth - 1, seen, redactNonAdmin, k);
      if (clean !== undefined) out[k] = clean;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } finally {
    seen.delete(val);
  }
}

export function sanitizeErrorDetails(details: unknown, redactNonAdmin = false): Record<string, unknown> | undefined {
  if (!isRec(details)) return undefined;
  try {
    const cleaned = scrubDetailValue(details, 6, new WeakSet<object>(), redactNonAdmin);
    return isRec(cleaned) ? cleaned : undefined;
  } catch (err: unknown) {
    console.warn("[cloud:projection] sanitizeErrorDetails failed:", err instanceof Error ? err.name : "error");
    return undefined;
  }
}
