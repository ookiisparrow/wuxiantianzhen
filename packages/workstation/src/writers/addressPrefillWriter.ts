import { validateNewAddressForm } from "../../../doudian-copilot/src/core/extractors.ts";
import type { WeaverAddressSyncAction, WeaverAddressSyncResult } from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { EgoBrowserTransport } from "../egoDriver.ts";
import { evaluateJsonAddressDeleteLocks, type ParsedDoudianAddressBook } from "../jsonParsers.ts";

export interface AddressWriterOptions {
  transport: EgoBrowserTransport;
  locators: DoudianLocatorsConfig;
  addressBook: ParsedDoudianAddressBook;
}

/**
 * 织女地址池穿透执行器：
 * - `prefill_new`：先检查当日 `add_address_block`（防 5 次报错锁死）与 500 槽位水位，校验表单后预填新建弹窗，严禁填售后备注，停在短信验证码前；
 * - `verify_delete_3locks`：直接基于 `/shopuser/tshopuser/getAfterSaleList` JSON 的 `is_default` & `is_send_default` 执行 3 锁核验。
 */
export async function runWeaverAddressSyncWriter(
  action: WeaverAddressSyncAction,
  opts: AddressWriterOptions,
): Promise<WeaverAddressSyncResult> {
  if (action.kind === "verify_delete_3locks") {
    const check = evaluateJsonAddressDeleteLocks({
      targetWeaverNo: action.weaverNo,
      inFlightPackageCount: action.inFlightPackageCount ?? null,
      book: opts.addressBook,
    });
    return {
      driver: "ego_cdp",
      safeToDelete: check.safeToDelete,
      addAddressBlockedToday: opts.addressBook.addAddressBlockedToday,
      normalAddressCount: opts.addressBook.normalAddressCount,
      locks: check.locks,
      ...(!check.safeToDelete
        ? { blockReason: check.locks.find((l) => !l.passed)?.detail ?? "未通过 3 重删址硬锁" }
        : {}),
    };
  }

  if (opts.addressBook.addAddressBlockedToday) {
    return {
      driver: "ego_cdp",
      readyForSmsInput: false,
      addAddressBlockedToday: true,
      normalAddressCount: opts.addressBook.normalAddressCount,
      blockReason: "抖店地址库今日新增已触发 add_address_block 锁死（报错 5 次），请次日再试或联系抖店客服",
    };
  }

  if (opts.addressBook.normalAddressCount >= 500) {
    return {
      driver: "ego_cdp",
      readyForSmsInput: false,
      addAddressBlockedToday: false,
      normalAddressCount: opts.addressBook.normalAddressCount,
      blockReason: `抖店地址库已达 ${opts.addressBook.normalAddressCount}/500 上限，请先通过 3 锁核验清理冷淘汰织女旧址`,
    };
  }

  const formCheck = validateNewAddressForm({
    alias: action.alias ?? "",
    contactPhone: action.contactPhone ?? "",
    province: action.province ?? "",
    city: action.city ?? "",
    district: action.district ?? "",
    detail: action.detail ?? "",
    aftersaleRemark: "",
  });
  if (!formCheck.valid) {
    return {
      driver: "ego_cdp",
      readyForSmsInput: false,
      addAddressBlockedToday: false,
      normalAddressCount: opts.addressBook.normalAddressCount,
      blockReason: `新址表单前置拦截（防触发抖店 5 次报错锁死）：${formCheck.errors.join("；")}`,
    };
  }

  const exec = await opts.transport.executeAddressModalPrefill({
    input: {
      alias: action.alias!,
      contactPhone: action.contactPhone!,
      province: action.province!,
      city: action.city!,
      district: action.district ?? "",
      detail: action.detail!,
      smartFillLine:
        action.smartFillLine ??
        `${action.alias!} ${action.contactPhone!} ${action.province!}${action.city!}${action.district ?? ""}${action.detail!}`,
    },
    locators: opts.locators.writers.addressModal,
  });

  return {
    driver: "ego_cdp",
    readyForSmsInput: exec.readyForSmsInput,
    addAddressBlockedToday: opts.addressBook.addAddressBlockedToday,
    normalAddressCount: opts.addressBook.normalAddressCount,
    ...(!exec.readyForSmsInput ? { blockReason: exec.error ?? "新建地址弹窗预填失败" } : {}),
  };
}
