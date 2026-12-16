import type { WeaverAddressSyncAction, WeaverAddressSyncResult } from "@wxtz/shared";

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
  lastRunAt: number;
}

export function createAddressAutoSyncState(): AddressAutoSyncState {
  return { waitingForSms: new Set<string>(), lastRunAt: 0 };
}

export async function autoSyncPendingWeaverAddresses(opts: {
  cloud: { invoke<T = unknown>(action: string, payload?: Record<string, unknown>): Promise<T> };
  now: number;
  channelDriver: string;
  shopId?: string;
  state?: AddressAutoSyncState;
  prepare: (action: WeaverAddressSyncAction) => Promise<WeaverAddressSyncResult>;
  onAlert: (title: string, detail: string, weaverId: string) => void;
}): Promise<{ attempted: number; synced: number; failed: number; deleted: number }> {
  const waitingForSms = opts.state?.waitingForSms ?? new Set<string>();
  const snap = await opts.cloud.invoke<{
    addressTodos?: AddressSyncTodoItem[];
    addressDeletionTodos?: AddressSyncTodoItem[];
  }>("admin.getCopilotStateSnapshot", opts.shopId ? { doudianShopId: opts.shopId } : {});
  const todos = (snap?.addressTodos ?? []).filter((t) => t.doudianAddrSyncState !== "synced" && Boolean(t.address));
  const deletionTodos = snap?.addressDeletionTodos ?? [];
  if (todos.length === 0 && deletionTodos.length === 0) return { attempted: 0, synced: 0, failed: 0, deleted: 0 };

  const maxBatch = opts.channelDriver === "doudian_openapi" ? 3 : 1;
  let attempted = 0, synced = 0, failed = 0, deleted = 0;

  for (const todo of deletionTodos.slice(0, maxBatch)) {
    attempted++;
    const res = await opts.prepare({
      kind: "verify_delete_3locks",
      weaverId: todo.userId,
      weaverNo: todo.weaverNo ?? todo.userId,
    });
    if (res.deleted) {
      await opts.cloud.invoke("admin.syncWeaverDoudianAddress", {
        userId: todo.userId,
        state: (todo.doudianAddrSyncState === "retired" ? "retired" : "cold_evicted"),
        markAddressDeleted: true,
      });
      deleted++;
    } else if (res.safeToDelete) {
      opts.onAlert("冷淘汰织女旧址待清理", `织女 ${todo.weaverNo ?? todo.userId} 已通过 3 重删址核验，请在抖店地址库删除旧址后标记清理完成`, todo.userId);
    } else {
      opts.onAlert("冷淘汰织女旧址删址受阻", `织女 ${todo.weaverNo ?? todo.userId} 旧址未通过 3 重删址锁：${res.blockReason ?? "仍有在途或默认地址保护"}`, todo.userId);
      failed++;
    }
  }

  for (const todo of todos.slice(0, maxBatch)) {
    if (waitingForSms.has(todo.userId)) continue;
    const isDirty = (todo.doudianAddrSyncState ?? "pending_sync") === "dirty_addr_changed";
    if (isDirty) {
      const preflight = await opts.cloud.invoke<{ canDelete?: boolean }>("admin.checkWeaverAddressDeletePreflight", {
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
      synced++;
      continue;
    }
    if (!res.readyForSmsInput) {
      opts.onAlert("织女地址自动预填失败", `织女 ${todo.weaverNo ?? todo.userId} 地址自动预填失败：${res.blockReason ?? "未知原因"}`, todo.userId);
      failed++;
      continue;
    }
    waitingForSms.add(todo.userId);
    opts.onAlert("织女地址预填已就绪", `织女 ${todo.weaverNo ?? todo.userId} 的抖店新址已自动预填，请在浏览器完成短信验证保存后到总控台点确认`, todo.userId);
    break;
  }
  return { attempted, synced, failed, deleted };
}

export async function maybeAutoSyncPendingWeaverAddresses(opts: {
  cloud: { invoke<T = unknown>(action: string, payload?: Record<string, unknown>): Promise<T> };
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
    opts.onAlert("织女地址自动同步异常", err instanceof Error ? err.message : String(err), "address-sync");
    return { attempted: 0, synced: 0, failed: 1, deleted: 0 };
  }
}
