import { AppError, ERROR_CODES } from "@wxtz/shared";

const DEFAULT_MAX_STRING_LEN = 2048;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function bad(msg: string): never { throw new AppError(ERROR_CODES.VALIDATION_ERROR, msg); }
const opt = <T, A extends unknown[]>(fn: (v: unknown, f: string, ...a: A) => T) =>
  (v: unknown, f: string, ...a: A): T | undefined => (v === undefined || v === null ? undefined : fn(v, f, ...a));
function checkString(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== "string") bad(`参数 ${field} 必须为字符串`);
  const trimmed = value.trim();
  if (trimmed.length > maxLen) bad(`参数 ${field} 长度不能超过 ${maxLen} 字符`);
  return trimmed;
}
export function requireString(value: unknown, field: string, maxLen = DEFAULT_MAX_STRING_LEN): string {
  if (typeof value !== "string") bad(`参数 ${field} 必须为非空字符串`);
  const trimmed = value.trim();
  if (!trimmed) bad(`参数 ${field} 不能为空`);
  if (trimmed.length > maxLen) bad(`参数 ${field} 长度不能超过 ${maxLen} 字符`);
  return trimmed;
}
export function optionalString(value: unknown, field: string, maxLen = DEFAULT_MAX_STRING_LEN): string | undefined {
  if (value === undefined || value === null) return undefined;
  return checkString(value, field, maxLen) || undefined;
}
export const allowEmptyString = (value: unknown, field: string, fallback = "", maxLen = DEFAULT_MAX_STRING_LEN): string =>
  value === undefined || value === null ? fallback : checkString(value, field, maxLen);
export function requireEnum<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  const s = requireString(value, field);
  if (!(allowed as readonly string[]).includes(s)) bad(`参数 ${field} 必须为 ${allowed.join("、")} 之一`);
  return s as T;
}
export function optionalEnum<T extends string>(value: unknown, field: string, allowed: readonly T[]): T | undefined {
  const s = optionalString(value, field);
  if (s === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(s)) bad(`参数 ${field} 必须为 ${allowed.join("、")} 之一`);
  return s as T;
}
export function requireInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) bad(`参数 ${field} 必须为安全整数`);
  return value;
}
export function requirePositiveInt(value: unknown, field: string): number { const n = requireInt(value, field); if (n <= 0) bad(`参数 ${field} 必须为正整数`); return n; }
export function requireNonNegativeInt(value: unknown, field: string): number { const n = requireInt(value, field); if (n < 0) bad(`参数 ${field} 必须为非负整数`); return n; }
export function requireBoundedInt(value: unknown, field: string, min: number, max: number): number {
  const n = requireInt(value, field);
  if (n < min || n > max) bad(`参数 ${field} 必须在 ${min} 到 ${max} 之间`);
  return n;
}
export function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) bad(`参数 ${field} 必须为有效数字`);
  return value;
}
export function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") bad(`参数 ${field} 必须为布尔值`);
  return value;
}
export const optionalInt = opt(requireInt);
export const optionalPositiveInt = opt(requirePositiveInt);
export const optionalNonNegativeInt = opt(requireNonNegativeInt);
export const optionalBoundedInt = opt(requireBoundedInt);
export const optionalFiniteNumber = opt(requireFiniteNumber);
export const optionalBoolean = opt(requireBoolean);
export function requireArray(value: unknown, field: string, maxItems?: number): unknown[] {
  if (!Array.isArray(value)) bad(`参数 ${field} 必须为数组`);
  if (maxItems !== undefined && value.length > maxItems) bad(`参数 ${field} 最多允许 ${maxItems} 项`);
  return value;
}
export function optionalStringArray(value: unknown, field: string, maxItems = 5000, maxItemLen = DEFAULT_MAX_STRING_LEN): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) bad(`参数 ${field} 必须为字符串数组`);
  if (value.length > maxItems) bad(`参数 ${field} 最多允许 ${maxItems} 项`);
  return value.map((item, idx) => requireString(item, `${field}[${idx}]`, maxItemLen));
}
const MAX_OBJECT_DEPTH = 16;
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function assertSafeValue(value: unknown, field: string, depth: number): void {
  if (value === null || value === undefined || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) bad(`参数 ${field} 包含非法非有限数字`);
    return;
  }
  if (typeof value !== "object") bad(`参数 ${field} 包含非法值类型`);
  if (depth > MAX_OBJECT_DEPTH) bad(`参数 ${field} 嵌套层级不能超过 ${MAX_OBJECT_DEPTH}`);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertSafeValue(value[i], `${field}[${i}]`, depth + 1);
    return;
  }
  if (!isPlainObject(value)) bad(`参数 ${field} 必须为纯对象`);
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) bad(`参数 ${field} 包含非法保留键名：${key}`);
    assertSafeValue(value[key], `${field}.${key}`, depth + 1);
  }
}
export function requirePlainObject(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(value)) bad(`参数 ${field} 必须为对象`);
  assertSafeValue(value, field, 0);
  return value;
}
export function requireRecordArray(value: unknown, field: string, maxLen = 5000): Record<string, unknown>[] {
  const arr = requireArray(value, field, maxLen);
  return arr.map((item, idx) => requirePlainObject(item, `${field}[${idx}]`));
}
export function parseYarnQtyItems(value: unknown, field = "items", maxItems = 100): Array<{ yarnCode: string; qty: number }> {
  const raw = requireArray(value, field, maxItems);
  return raw.map((item, idx) => {
    const obj = requirePlainObject(item, `${field}[${idx}]`);
    const qty = typeof obj.qty === "number" ? obj.qty : Number.NaN;
    return { yarnCode: typeof obj.yarnCode === "string" ? obj.yarnCode : "", qty };
  });
}
export function compactObject<T extends object>(obj: T): T {
  for (const [k, v] of Object.entries(obj)) if (v === undefined) Reflect.deleteProperty(obj, k);
  return obj;
}
export function readPlainRecord(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) if (!FORBIDDEN_OBJECT_KEYS.has(k)) out[k] = v;
  return out;
}