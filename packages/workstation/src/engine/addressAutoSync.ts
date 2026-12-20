import type { WeaverAddressSyncAction, WeaverAddressSyncResult } from "@wxtz/shared";
import type { WorkstationCloudClient } from "../drivers/cdpDriverTypes.ts";
import { formatDoudianRiskError, isCloudAuthExpiredError } from "../rules/doudianRiskRules.ts";

export interface AddressSyncTodoItem {
  userId: string;
  weaverNo?: string;
  doudianShopId?: string;
  doudianAddressAlias?: string;
  doudianAddrSyncState?: string;
  address?: {
    contactName?: string;
    contactPhone?: string;
    province?: string;
    city?: string;
    district?: string;
    detail?: string;
  };
}

export interface AddressAutoSyncState {
  waitingForSms: Set<string>;
  waitingSignatures?: Map<string, string>;
  blockedDeletes?: Map<string, { reason: string; alertedAt: number; lastCheckedAt?: number }>;
  lastRunAt: number;
}

export function createAddressAutoSyncState(): AddressAutoSyncState {
  return {
    waitingForSms: new Set<string>(),
    waitingSignatures: new Map<string, string>(),
    blockedDeletes: new Map<string, { reason: string; alertedAt: number; lastCheckedAt?: number }>(),
    lastRunAt: 0,
  };
}

function isConfirmedAddressAbsentInCompleteBook(res: WeaverAddressSyncResult, weaverNo: string): boolean {
  if (res.deleted) return true;
  if (res.safeToDelete) return false;
  if (!weaverNo.trim()) return false;
  const lock1 = res.locks?.find((l) => l.lockNo === 1);
  const lock3 = res.locks?.find((l) => l.lockNo === 3);
  if (lock1 && !lock1.passed) return false;
  if (!lock3 || lock3.passed) return false;
  const detail = lock3.detail ?? "";
  if (/分页采集不完整|缺少\s*normal_address_count|重复记录/.test(detail)) return false;
  return /完整地址簿确认已删除|命中\s*0\s*条/.test(detail);
}

function addressTodoSignature(todo: AddressSyncTodoItem): string {
  const a = todo.address;
  return [
    todo.doudianAddrSyncState ?? "pending_sync",
    a?.contactPhone ?? "",
    a?.province ?? "",
    a?.city ?? "",
    a?.district ?? "",
    a?.detail ?? "",
  ].join("|");
}

export async function autoSyncPendingWeaverAddresses(opts: {
  cloud: WorkstationCloudClient;
  now: number;
  channelDriver: string;
  shopId?: string;
  state?: AddressAutoSyncState;
  prepare: (action: WeaverAddressSyncAction) => Promise<WeaverAddressSyncResult>;
  onAlert: (title: string, detail: string, weaverId: string) => void;
}): Promise<{ attempted: number; synced: number; failed: number; deleted: number }> {
  const waitingForSms = opts.state?.waitingForSms ?? new Set<string>();
  const waitingSignatures = opts.state
    ? (opts.state.waitingSignatures ?? (opts.state.waitingSignatures = new Map<string, string>()))
    : new Map<string, string>();
  const blockedDeletes = opts.state
    ? (opts.state.blockedDeletes ?? (opts.state.blockedDeletes = new Map<string, { reason: string; alertedAt: number; lastCheckedAt?: number }>()))
    : new Map<string, { reason: string; alertedAt: number; lastCheckedAt?: number }>();
  const snap = await opts.cloud.invoke("admin.getCopilotStateSnapshot", opts.shopId ? { doudianShopId: opts.shopId } : {});
  const todos = (snap?.addressTodos ?? []).filter((t) => t.doudianAddrSyncState !== "synced" && Boolean(t.address));
  const deletionTodos = snap?.addressDeletionTodos ?? [];

  const activeDeletionIds = new Set(deletionTodos.map((t) => t.userId));
  for (const uid of [...blockedDeletes.keys()]) {
    if (!activeDeletionIds.has(uid)) blockedDeletes.delete(uid);
  }

  const activeTodoSigByUser = new Map(todos.map((t) => [t.userId, addressTodoSignature(t)]));
  for (const uid of [...waitingForSms]) {
    const activeSig = activeTodoSigByUser.get(uid);
    const prevSig = waitingSignatures.get(uid);
    if (!activeSig || (prevSig !== undefined && prevSig !== activeSig)) {
      waitingForSms.delete(uid);
      waitingSignatures.delete(uid);
    }
  }

  if (todos.length === 0 && deletionTodos.length === 0) return { attempted: 0, synced: 0, failed: 0, deleted: 0 };

  const maxBatch = opts.channelDriver === "doudian_openapi" ? 3 : 1;
  const maxDeletionScan = Math.max(maxBatch * 5, 10);
  let attempted = 0, synced = 0, failed = 0, deleted = 0;

  const recordBlockedDelete = (todo: { userId: string; weaverNo?: string; doudianAddrSyncState?: string }, reason: string) => {
    const blockKey = `${todo.doudianAddrSyncState ?? "cold_evicted"}|${reason}`;
    const prev = blockedDeletes.get(todo.userId);
    if (!prev || prev.reason !== blockKey) {
      opts.onAlert("冷淘汰织女旧址删址受阻", `织女 ${todo.weaverNo?.trim() || todo.userId} 旧址未通过 3 重删址锁：${reason}`, todo.userId);
      blockedDeletes.set(todo.userId, { reason: blockKey, alertedAt: opts.now, lastCheckedAt: opts.now });
    } else {
      blockedDeletes.set(todo.userId, { ...prev, lastCheckedAt: opts.now });
    }
    failed++;
  };
  const orderedDeletionTodos = [
    ...deletionTodos.filter((t) => !blockedDeletes.has(t.userId)),
    ...deletionTodos
      .filter((t) => blockedDeletes.has(t.userId))
      .sort((a, b) => (blockedDeletes.get(a.userId)?.lastCheckedAt ?? blockedDeletes.get(a.userId)?.alertedAt ?? 0) - (blockedDeletes.get(b.userId)?.lastCheckedAt ?? blockedDeletes.get(b.userId)?.alertedAt ?? 0)),
  ];
  let handledDeletions = 0;
  let scannedDeletions = 0;
  for (const todo of orderedDeletionTodos) {
    if (handledDeletions >= maxBatch || scannedDeletions >= maxDeletionScan) break;
    scannedDeletions++;
    const cleanWeaverNo = todo.weaverNo?.trim() ?? "";
    if (!cleanWeaverNo) {
      recordBlockedDelete(todo, "缺少织女短码 weaverNo，按 Fail-Closed 禁止自动确认已删址");
      continue;
    }
    attempted++;
    const res = await opts.prepare({
      kind: "verify_delete_3locks",
      weaverId: todo.userId,
      weaverNo: cleanWeaverNo,
    });
    if (isConfirmedAddressAbsentInCompleteBook(res, cleanWeaverNo)) {
      await opts.cloud.invoke("admin.syncWeaverDoudianAddress", {
        userId: todo.userId,
        state: (todo.doudianAddrSyncState === "retired" ? "retired" : "cold_evicted"),
        markAddressDeleted: true,
      });
      blockedDeletes.delete(todo.userId);
      deleted++;
      handledDeletions++;
    } else if (res.safeToDelete) {
      blockedDeletes.delete(todo.userId);
      opts.onAlert("冷淘汰织女旧址待清理", `织女 ${cleanWeaverNo} 已通过 3 重删址核验，请在抖店地址库删除旧址后标记清理完成`, todo.userId);
      handledDeletions++;
    } else {
      recordBlockedDelete(todo, res.blockReason ?? "仍有在途或默认地址保护");
    }
  }

  let handledTodos = 0;
  for (const todo of todos) {
    if (handledTodos >= maxBatch) break;
    if (waitingForSms.has(todo.userId)) continue;
    const isDirty = (todo.doudianAddrSyncState ?? "pending_sync") === "dirty_addr_changed";
    if (isDirty) {
      const preflight = await opts.cloud.invoke("admin.checkWeaverAddressDeletePreflight", {
        userId: todo.userId,
        ...(todo.doudianShopId ? { doudianShopId: todo.doudianShopId } : {}),
        allowDirtyAddressReplace: true,
      });
      if (preflight?.canDelete !== true) {
        opts.onAlert("织女改址待替换", `织女 ${todo.weaverNo ?? todo.userId} 的旧地址仍被待揽收预约件占用，等待自动撤件完成后再替换`, todo.userId);
        failed++;
        continue;
      }
    }
    const addr = todo.address!;
    const alias = todo.doudianAddressAlias ?? todo.weaverNo ?? todo.userId;
    attempted++;
    const res = await opts.prepare({
      kind: "prefill_new",
      weaverId: todo.userId,
      ...(todo.weaverNo ? { weaverNo: todo.weaverNo } : {}),
      alias,
      contactPhone: addr.contactPhone ?? "",
      province: addr.province ?? "",
      city: addr.city ?? "",
      district: addr.district ?? "",
      detail: addr.detail ?? "",
      ...(isDirty ? { allowDirtyAddressReplace: true } : {}),
    });
    if (res.syncedDirectly) {
      await opts.cloud.invoke("admin.syncWeaverDoudianAddress", { userId: todo.userId, state: "synced" });
      waitingForSms.delete(todo.userId);
      waitingSignatures.delete(todo.userId);
      synced++;
      handledTodos++;
      continue;
    }
    if (!res.readyForSmsInput) {
      opts.onAlert("织女地址自动预填失败", `织女 ${todo.weaverNo ?? todo.userId} 地址自动预填失败：${res.blockReason ?? "未知原因"}`, todo.userId);
      failed++;
      continue;
    }
    waitingForSms.add(todo.userId);
    waitingSignatures.set(todo.userId, addressTodoSignature(todo));
    opts.onAlert("织女地址预填已就绪", `织女 ${todo.weaverNo ?? todo.userId} 的抖店新址已自动预填，请在浏览器完成短信验证保存后到总控台点确认`, todo.userId);
    break;
  }
  return { attempted, synced, failed, deleted };
}

export async function maybeAutoSyncPendingWeaverAddresses(opts: {
  cloud: WorkstationCloudClient;
  now: number;
  channelDriver: string;
  shopId?: string;
  state: AddressAutoSyncState;
  prepare: (action: WeaverAddressSyncAction) => Promise<WeaverAddressSyncResult>;
  onAlert: (title: string, detail: string, weaverId: string) => void;
}): Promise<{ attempted: number; synced: number; failed: number; deleted: number }> {
  if (opts.now - opts.state.lastRunAt < 5 * 60_000) return { attempted: 0, synced: 0, failed: 0, deleted: 0 };
  opts.state.lastRunAt = opts.now;
  try {
    return await autoSyncPendingWeaverAddresses(opts);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (formatDoudianRiskError(msg) || isCloudAuthExpiredError(msg)) throw err;
    opts.onAlert("织女地址自动同步异常", msg, "address-sync");
    return { attempted: 0, synced: 0, failed: 1, deleted: 0 };
  }
}
