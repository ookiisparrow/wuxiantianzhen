import { AppError, CONTRACT_EPOCH, ERROR_CODES, type SharedCloudActionName } from "@wxtz/shared";
import { isPlainObject, requirePlainObject } from "../kit/parse.ts";
import { ADMIN_ACTION_PAYLOAD_SPECS } from "./payloadValidatorSpecsAdmin.ts";
import { CLIENT_ACTION_PAYLOAD_SPECS } from "./payloadValidatorSpecsClient.ts";
import type { ActionPayloadRegistry, ActionPayloadSpec, MapValueSpec, NestedArrayItemSpec, NestedObjectPayloadSpec, PayloadFieldKind, PayloadUpcastFn } from "./payloadValidatorTypes.ts";

export type { ActionPayloadSpec, PayloadFieldKind, PayloadUpcastFn };

export const ACTION_PAYLOAD_SPECS: ActionPayloadRegistry = { ...CLIENT_ACTION_PAYLOAD_SPECS, ...ADMIN_ACTION_PAYLOAD_SPECS };

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const vErr = (msg: string) => new AppError(ERROR_CODES.VALIDATION_ERROR, msg);

function matchesFieldKind(value: unknown, kind: PayloadFieldKind): boolean {
  switch (kind) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "boolean": return typeof value === "boolean";
    case "object": return isPlainObject(value);
    case "array": return Array.isArray(value);
    default: { const _exhaustive: never = kind; return _exhaustive; }
  }
}

function validateArrayItems(action: SharedCloudActionName, fieldPath: string, arr: unknown[], itemSpec: NestedArrayItemSpec): void {
  for (let i = 0; i < arr.length; i += 1) {
    const item = arr[i], itemPath = `${fieldPath}[${i}]`;
    if (!matchesFieldKind(item, itemSpec.kind)) throw vErr(`接口 ${action} 参数 ${itemPath} 类型错误，期望 ${itemSpec.kind}`);
    if (itemSpec.kind === "object") validateObjectBySpec(action, `${itemPath}.`, item as Record<string, unknown>, itemSpec.objectSpec);
    else if (itemSpec.kind === "array") validateArrayItems(action, itemPath, item as unknown[], itemSpec.itemSpec);
    else if (itemSpec.enumValues && (typeof item !== "string" || !itemSpec.enumValues.includes(item))) throw vErr(`接口 ${action} 参数 ${itemPath} 取值非法`);
  }
}

function validateMapBySpec(action: SharedCloudActionName, fieldPath: string, obj: Record<string, unknown>, valueSpec: MapValueSpec): void {
  const expected = typeof valueSpec === "string" ? valueSpec : "object";
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) throw vErr(`接口 ${action} 禁止传入非法字段：${fieldPath}.${key}`);
    const val = obj[key];
    if (val === undefined) continue;
    if (!matchesFieldKind(val, expected)) throw vErr(`接口 ${action} 参数 ${fieldPath}.${key} 类型错误，期望 ${expected}`);
    if (typeof valueSpec !== "string") validateMapBySpec(action, `${fieldPath}.${key}`, val as Record<string, unknown>, valueSpec.valueSpec);
  }
}

function validateObjectBySpec(action: SharedCloudActionName, prefix: string, obj: Record<string, unknown>, spec: NestedObjectPayloadSpec): void {
  if (spec.required) {
    for (const reqKey of spec.required) {
      if (!Object.hasOwn(obj, reqKey) || obj[reqKey] === undefined) throw vErr(`接口 ${action} 缺少必填参数：${prefix}${reqKey}`);
    }
  }
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) throw vErr(`接口 ${action} 禁止传入非法字段：${prefix}${key}`);
    if (!Object.hasOwn(spec.fields, key)) throw vErr(`接口 ${action} 不支持未知参数：${prefix}${key}`);
    const val = obj[key];
    if (val === undefined) continue;
    if (val === null) {
      if (spec.nullable?.includes(key)) continue;
      throw vErr(`接口 ${action} 参数 ${prefix}${key} 不允许为 null`);
    }
    const expected = spec.fields[key]!;
    if (!matchesFieldKind(val, expected)) throw vErr(`接口 ${action} 参数 ${prefix}${key} 类型错误，期望 ${expected}`);
    const enumValues = spec.enums && Object.hasOwn(spec.enums, key) ? spec.enums[key] : undefined;
    if (enumValues && (typeof val !== "string" || !enumValues.includes(val))) throw vErr(`接口 ${action} 参数 ${prefix}${key} 取值非法`);
    const nestedObjSpec = spec.nestedObjects && Object.hasOwn(spec.nestedObjects, key) ? spec.nestedObjects[key] : undefined;
    if (nestedObjSpec && expected === "object") validateObjectBySpec(action, `${prefix}${key}.`, val as Record<string, unknown>, nestedObjSpec);
    const mapValueSpec = spec.mapValues && Object.hasOwn(spec.mapValues, key) ? spec.mapValues[key] : undefined;
    if (mapValueSpec && expected === "object") validateMapBySpec(action, `${prefix}${key}`, val as Record<string, unknown>, mapValueSpec);
    const arrItemSpec = spec.arrayItems && Object.hasOwn(spec.arrayItems, key) ? spec.arrayItems[key] : undefined;
    if (arrItemSpec && expected === "array") validateArrayItems(action, `${prefix}${key}`, val as unknown[], arrItemSpec);
  }
}

export function applyPayloadUpcast(
  raw: Record<string, unknown>,
  clientEpoch: number,
  spec: Pick<ActionPayloadSpec, "deprecatedFields" | "upcast">,
  action: string,
): Record<string, unknown> {
  requirePlainObject(raw, action);
  if (clientEpoch >= CONTRACT_EPOCH) return raw;
  let next: Record<string, unknown> = { ...raw };
  if (spec.upcast) {
    next = spec.upcast(next, clientEpoch);
    requirePlainObject(next, action);
  }
  if (spec.deprecatedFields && spec.deprecatedFields.length > 0) {
    for (const key of spec.deprecatedFields) {
      if (Object.hasOwn(next, key)) delete next[key];
    }
  }
  return next;
}

export function upcastPayload(
  action: SharedCloudActionName,
  raw: Record<string, unknown>,
  clientEpoch: number = CONTRACT_EPOCH,
): Record<string, unknown> {
  if (!Object.hasOwn(ACTION_PAYLOAD_SPECS, action)) throw new AppError(ERROR_CODES.NOT_FOUND, `Unknown cloud action: ${action}`);
  return applyPayloadUpcast(raw, clientEpoch, ACTION_PAYLOAD_SPECS[action] as Pick<ActionPayloadSpec, "deprecatedFields" | "upcast">, action);
}

export function validateCloudActionPayload(
  action: SharedCloudActionName,
  payload: Record<string, unknown>,
  clientEpoch: number = CONTRACT_EPOCH,
): Record<string, unknown> {
  if (!Object.hasOwn(ACTION_PAYLOAD_SPECS, action)) throw new AppError(ERROR_CODES.NOT_FOUND, `Unknown cloud action: ${action}`);
  const spec = ACTION_PAYLOAD_SPECS[action] as NestedObjectPayloadSpec & Pick<ActionPayloadSpec, "deprecatedFields" | "upcast">;
  const upcasted = applyPayloadUpcast(payload, clientEpoch, spec, action);
  validateObjectBySpec(action, "", upcasted, spec);
  return upcasted;
}
