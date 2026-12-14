import {
  extractWeaverShortCode,
  matchesWeaverAddressOption,
  validateNewAddressForm,
  type WeaverAddressSyncAction,
  type WeaverAddressSyncResult,
} from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import { assertBrowserLockToken, type BrowserLockToken } from "../browserSession.ts";
import type { EgoBrowserTransport } from "../egoDriver.ts";
import { evaluateJsonAddressDeleteLocks, type ParsedDoudianAddressBook } from "../jsonParsers.ts";

export interface AddressWriterOptions {
  transport: EgoBrowserTransport; locators: DoudianLocatorsConfig; addressBook: ParsedDoudianAddressBook; lockToken: BrowserLockToken;
}

export async function runWeaverAddressSyncWriter(action: WeaverAddressSyncAction, opts: AddressWriterOptions): Promise<WeaverAddressSyncResult> {
  assertBrowserLockToken(opts.lockToken, "runWeaverAddressSyncWriter");
  const { addressBook: book } = opts;
  const base = { driver: "ego_cdp" as const, addAddressBlockedToday: book.addAddressBlockedToday, normalAddressCount: book.normalAddressCount };
  if (action.kind === "verify_delete_3locks") {
    const check = evaluateJsonAddressDeleteLocks({ targetWeaverNo: action.weaverNo, inFlightPackageCount: action.inFlightPackageCount ?? null, book });
    return {
      ...base, safeToDelete: check.safeToDelete, locks: check.locks,
      ...(!check.safeToDelete ? { blockReason: check.locks.find((l) => !l.passed)?.detail ?? "未通过 3 重删址硬锁" } : {}),
    };
  }
  const reject = (blockReason: string): WeaverAddressSyncResult => ({ ...base, readyForSmsInput: false, blockReason });
  if (book.addAddressBlockedToday) return reject("抖店地址库今日新增已触发 add_address_block 锁死（报错 5 次），请次日再试或联系抖店客服");
  if (book.normalAddressCount >= 500) return reject(`抖店地址库已达 ${book.normalAddressCount}/500 上限，请先通过 3 锁核验清理冷淘汰织女旧址`);

  const candidateCodes = [...new Set([
    String(action.weaverNo ?? "").trim().toUpperCase(),
    ...(action.alias ? [extractWeaverShortCode(action.alias) ?? ""] : []),
  ].filter(Boolean))];
  if (candidateCodes.length > 0 && book.addresses.some((a) => candidateCodes.some((code) =>
    a.weaverNo?.toUpperCase() === code ||
    extractWeaverShortCode(a.userName) === code ||
    matchesWeaverAddressOption(a.userName, code)
  ))) {
    return reject("抖店已存在同短码旧地址，请先删旧址再新建");
  }

  const aliasCode = extractWeaverShortCode(action.alias ?? "");
  if (!aliasCode) {
    return reject("新址联系人别名（alias）必须包含有效织女短码（如 8801），否则发件门禁无法精确匹配");
  }
  const cleanWeaverNo = String(action.weaverNo ?? "").trim().toUpperCase();
  if (cleanWeaverNo && aliasCode !== cleanWeaverNo) {
    return reject(`新址联系人别名短码（${aliasCode}）与目标织女短码（${cleanWeaverNo}）不一致，已拦截预填`);
  }

  const formCheck = validateNewAddressForm({
    alias: action.alias ?? "", contactPhone: action.contactPhone ?? "", province: action.province ?? "",
    city: action.city ?? "", district: action.district ?? "", detail: action.detail ?? "", aftersaleRemark: "",
  });
  if (!formCheck.valid) return reject(`新址表单前置拦截（防触发抖店 5 次报错锁死）：${formCheck.errors.join("；")}`);

  const exec = await opts.transport.executeAddressModalPrefill({
    input: {
      alias: action.alias!, contactPhone: action.contactPhone!, province: action.province!, city: action.city!,
      district: action.district ?? "", detail: action.detail!,
      smartFillLine: action.smartFillLine ?? `${action.alias!} ${action.contactPhone!} ${action.province!}${action.city!}${action.district ?? ""}${action.detail!}`,
    },
    locators: opts.locators.writers.addressModal, lockToken: opts.lockToken,
  });
  return { ...base, readyForSmsInput: exec.readyForSmsInput, ...(!exec.readyForSmsInput ? { blockReason: exec.error ?? "新建地址弹窗预填失败" } : {}) };
}
