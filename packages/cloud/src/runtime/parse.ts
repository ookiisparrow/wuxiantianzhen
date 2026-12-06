import { AppError, ERROR_CODES } from "@wxtz/shared";

/**
 * Strict runtime boundary parsers for untrusted `router.ts` payloads.
 * Eliminates silent `String(undefined) === "undefined"` and `Number(undefined) === NaN` coercion bugs.
 */

export function requireString(value: unknown, field: string, maxLen?: number): string {
  if (typeof value !== "string") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 必须为非空字符串`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 不能为空`);
  }
  if (maxLen !== undefined && trimmed.length > maxLen) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 长度不能超过 ${maxLen} 字符`);
  }
  return trimmed;
}

export function optionalString(value: unknown, field: string, maxLen?: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 必须为字符串`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (maxLen !== undefined && trimmed.length > maxLen) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 长度不能超过 ${maxLen} 字符`);
  }
  return trimmed;
}

export function allowEmptyString(value: unknown, field: string, fallback = "", maxLen?: number): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 必须为字符串`);
  }
  const trimmed = value.trim();
  if (maxLen !== undefined && trimmed.length > maxLen) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 长度不能超过 ${maxLen} 字符`);
  }
  return trimmed;
}

export function requireEnum<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  const s = requireString(value, field);
  if (!(allowed as readonly string[]).includes(s)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 必须为 ${allowed.join("、")} 之一`);
  }
  return s as T;
}

export function optionalEnum<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
): T | undefined {
  const s = optionalString(value, field);
  if (s === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(s)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 必须为 ${allowed.join("、")} 之一`);
  }
  return s as T;
}

export function requireInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 必须为安全整数`);
  }
  return value;
}

export function optionalInt(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  return requireInt(value, field);
}

export function requirePositiveInt(value: unknown, field: string): number {
  const n = requireInt(value, field);
  if (n <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 必须为正整数`);
  }
  return n;
}

export function optionalPositiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  return requirePositiveInt(value, field);
}

export function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 必须为有效数字`);
  }
  return value;
}

export function optionalFiniteNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  return requireFiniteNumber(value, field);
}

export function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 必须为布尔值`);
  }
  return value;
}

export function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  return requireBoolean(value, field);
}

export function optionalStringArray(value: unknown, field: string, maxItems?: number): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 必须为字符串数组`);
  }
  if (maxItems !== undefined && value.length > maxItems) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 最多允许 ${maxItems} 项`);
  }
  return value.map((item, idx) => requireString(item, `${field}[${idx}]`));
}

export function requirePlainObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 ${field} 必须为对象`);
  }
  return value as Record<string, unknown>;
}
