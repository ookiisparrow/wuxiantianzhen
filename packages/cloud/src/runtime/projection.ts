const SENSITIVE_STEM = "bank.?(?:card|account)|card.?no|id.?(?:card|num(?:ber)?)|cert.?no|real.?name|password|passcode|secret|private.?key|api.?(?:v3|key)|mch.?key|session.?key|authorization|cookie|credential|(?:open|union).?id|anti.?self|merge.?key|payout.?draft|saved.?yarn.?draft|yarn.?pool.?balance|buyer.?user.?id|(?:preferred|assigned).?weaver.?id|reserved.?stock.?(?:weaver|doc)|stock.?doc.?id|weaver.?craft|craft.?fee|wx.?fee|raw.?notify.?at|handler.?id|alert.?severity|(?:receiver|buyer|sender|contact).?(?:name|phone|mobile|tel|addr|detail|note|street)";
const ERROR_SENSITIVE_KEY_RE = new RegExp(`^(?:detail|buyer|receiver|sender|weaver)$|${SENSITIVE_STEM}|\\bjwt\\b|token|phone|mobile|street|(?:smart|full|detail|home).?addr|addr.?detail|address|(?:^|[_-])tel(?:no|number|ext)?\\d*$|[a-z]Tel(?:No|Number|Ext)?\\d*$`, "i");
const NON_ADMIN_ERR_KEY_RE = /(?:weaver.?id|caller.?weaver|weaver.?no|bound.?user.?id|exif|final.?decision.?by|image.?hash|claim(?:ed.?(?:by|at)|.?expire)|duplicate.?flag|calibration.?sample|public.?standard|sla.?alerted|avg.?score|score.?spread|^(?:legal.?entity.?id|doudian.?shop.?id|external.?order.?id|operator.?id|return.?(?:advance|balance|station)|resale.?(?:order|price)|courier.?claim|restock.?qc.?passed))/i;
const MAP_SENSITIVE_KEY_RE = new RegExp(`^(?:detail|street|address|addresses|phone|mobile|tel(?:no|number)?|jwt|(?:${SENSITIVE_STEM}).*|.*(?:(?:open|union).?id|anti.?self|token).*)$`, "i");
const CIPHER_VALUE_RE = /(?:enc:v[12]:|scrypt\$)/i;
const ERROR_SENSITIVE_VALUE_RE = /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bas1_[A-Za-z0-9_-]{6,}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b|(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d))/i;
const NON_ADMIN_ERR_VAL_RE = /(?:(?:^|[\s/:,])(?:funnel|stock|stk)_|\busr_[A-Za-z0-9_-]+)/i;
const CARD_DIGIT_VALUE_RE = /(?<!\d)\d{16,19}(?!\d)/;
const SAFE_NUMERIC_ID_KEYS = new Set(["extId", "orderId", "actualOrderId", "externalOrderId", "parentExternalOrderId"]);
const CLOUD_SCHEME_RE = /^cloud:\/\//i;
const UNSAFE_MEDIA_SCHEME_RE = /^(?:javascript|data|vbscript):/i;
const PROTO_KEY_RE = /^(?:__proto__|constructor|prototype)$/i;
const KEY_CACHE = new Map<string, readonly string[]>();

type Split<S extends string> = S extends `${infer H} ${infer T}` ? H | Split<T> : S;
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isProtoKey = (k: string): boolean => PROTO_KEY_RE.test(k);
const splitKeys = (spec: string): readonly string[] => {
  let list = KEY_CACHE.get(spec);
  if (!list) KEY_CACHE.set(spec, (list = spec.trim().split(/\s+/).filter(Boolean)));
  return list;
};

export const isRawCloudMediaUri = (val: unknown): boolean => typeof val === "string" && CLOUD_SCHEME_RE.test(val.trim());
const isSafeStrVal = (v: unknown): string | undefined =>
  typeof v === "string" && !CIPHER_VALUE_RE.test(v) && !isRawCloudMediaUri(v) ? v : undefined;
const isSafeScalar = (v: unknown): boolean =>
  isSafeStrVal(v) !== undefined || (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean";
export const sanitizeMediaUrl = (val: unknown, stripRawCloud = false): string | undefined => {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  if (!trimmed || isProtoKey(trimmed) || CIPHER_VALUE_RE.test(trimmed) || UNSAFE_MEDIA_SCHEME_RE.test(trimmed)) return undefined;
  return stripRawCloud && isRawCloudMediaUri(trimmed) ? undefined : trimmed;
};

export function pickKeys<T extends object, const K extends readonly (keyof T)[]>(src: T, keys: K, ok?: (v: unknown) => boolean): Pick<T, K[number]> {
  const out: Partial<Pick<T, K[number]>> = {};
  if (!isRec(src)) return out as Pick<T, K[number]>;
  for (const k of keys) {
    if (!Object.hasOwn(src, k)) continue;
    const v = src[k];
    if (v !== undefined && (!ok || ok(v))) out[k] = v;
  }
  return out as Pick<T, K[number]>;
}

export const pick = <T extends object, const S extends string>(src: T, spec: Split<S> extends keyof T ? S : never): Pick<T, Split<S> & keyof T> =>
  pickKeys(src, splitKeys(spec) as readonly (Split<S> & keyof T)[]);
export const pickScalars = <T extends object, const S extends string>(src: T, spec: Split<S> extends keyof T ? S : never): Pick<T, Split<S> & keyof T> =>
  pickKeys(src, splitKeys(spec) as readonly (Split<S> & keyof T)[], isSafeScalar);

export function pickOrNull(src: null | undefined, spec: string): null;
export function pickOrNull<T extends object, const S extends string>(src: T | null | undefined, spec: Split<S> extends keyof T ? S : never): Pick<T, Split<S> & keyof T> | null;
export function pickOrNull(src: object | null | undefined, spec: string): Record<string, unknown> | null {
  return isRec(src) ? pickKeys(src, splitKeys(spec) as readonly (keyof object)[]) : null;
}

export const mapObjects = <T extends object, R>(items: readonly T[] | undefined, fn: (item: T) => R): R[] =>
  Array.isArray(items) ? items.filter(isRec).map((item) => fn(item as T)) : [];

export const pickList = <T extends object, const S extends string>(items: readonly T[] | undefined, spec: Split<S> extends keyof T ? S : never): Array<Pick<T, Split<S> & keyof T>> =>
  mapObjects(items, (item) => pick(item, spec));

export const pickStrArr = <S extends string>(src: readonly S[] | undefined): S[] =>
  Array.isArray(src) ? src.filter((v): v is S => typeof v === "string") : [];

export function omitFromAllowlist<T extends string, const O extends readonly T[]>(allowlist: readonly T[], omit: O): readonly Exclude<T, O[number]>[] {
  const drop = new Set<string>(omit);
  return allowlist.filter((k): k is Exclude<T, O[number]> => !drop.has(k));
}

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

const isSafeMapKey = (k: string): boolean => !isProtoKey(k) && !MAP_SENSITIVE_KEY_RE.test(k);
const isSafeMediaMapKey = (k: string): boolean => !isProtoKey(k) && (k.includes("://") || k.includes("/") || isSafeMapKey(k));

export const pickNumRecord = (src: unknown, allowedKeys?: Iterable<string>): Record<string, number> =>
  mapRecord(src, isSafeMapKey, (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined), allowedKeys);

export const pickStrRecord = (src: unknown, allowedKeys?: Iterable<string>): Record<string, string> =>
  mapRecord(src, isSafeMediaMapKey, isSafeStrVal, allowedKeys);

export const pickStrProps = (src: unknown, spec: string): Record<string, string> =>
  mapRecord(src, isSafeMapKey, isSafeStrVal, splitKeys(spec));

export const pickObjRecord = <T extends object, R>(src: unknown, fn: (item: T) => R, allowedKeys?: Iterable<string>): Record<string, R> =>
  mapRecord(src, isSafeMapKey, (v) => (isRec(v) ? fn(v as T) : undefined), allowedKeys);

function isSensitiveDetailString(val: string, redactNonAdmin: boolean, key?: string): boolean {
  if (CIPHER_VALUE_RE.test(val) || ERROR_SENSITIVE_VALUE_RE.test(val) || isRawCloudMediaUri(val) || (redactNonAdmin && NON_ADMIN_ERR_VAL_RE.test(val))) return true;
  return (!key || !SAFE_NUMERIC_ID_KEYS.has(key)) && CARD_DIGIT_VALUE_RE.test(val);
}

function scrubDetailValue(val: unknown, depth: number, seen: WeakSet<object>, redactNonAdmin: boolean, key?: string): unknown {
  if (val === null || typeof val === "boolean") return val;
  if (typeof val === "number") return Number.isFinite(val) && !(Number.isInteger(val) && val >= 13_000_000_000 && val <= 19_999_999_999) ? val : undefined;
  if (typeof val === "string") return isSensitiveDetailString(val, redactNonAdmin, key) ? undefined : val;
  if (typeof val !== "object" || depth <= 0 || seen.has(val)) return undefined;
  seen.add(val);
  try {
    if (Array.isArray(val)) {
      const out = val.map((it) => scrubDetailValue(it, depth - 1, seen, redactNonAdmin)).filter((x) => x !== undefined);
      return val.length > 0 && out.length === 0 ? undefined : out;
    }
    const proto = Object.getPrototypeOf(val);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val)) {
      if (isProtoKey(k) || ERROR_SENSITIVE_KEY_RE.test(k) || (redactNonAdmin && NON_ADMIN_ERR_KEY_RE.test(k))) continue;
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
