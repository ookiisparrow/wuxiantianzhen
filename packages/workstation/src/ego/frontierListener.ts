import type { FrontierPushEvent } from "@wxtz/shared";

const AFTERSALE_KW_RE = /退款|售后|退货|维权|纠纷|仲裁|介入|拦截|aftersale|refund/i;
const URGENT_SHIP_KW_RE = /催发|加急|超时|即将超时|明日达|优先发货|揽收超时|urgent|exp_ship|ship_delay/i;
const NEW_ORDER_KW_RE = /新订单|新成交|待发货|已付款|新下单|下单|order/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(value)
  );
}

function asStr(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function decodePayloadText(raw: unknown): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "hi") return null;
    return trimmed;
  }
  if (raw instanceof Uint8Array) {
    const text = new TextDecoder("utf-8").decode(raw).trim();
    return text && text !== "hi" ? text : null;
  }
  if (raw instanceof ArrayBuffer) {
    const text = new TextDecoder("utf-8").decode(new Uint8Array(raw)).trim();
    return text && text !== "hi" ? text : null;
  }
  if (ArrayBuffer.isView(raw)) {
    const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    const text = new TextDecoder("utf-8").decode(view).trim();
    return text && text !== "hi" ? text : null;
  }
  return null;
}

function tryParseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw;
  const text = decodePayloadText(raw);
  if (!text || !text.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isKnownFrontierObject(obj: Record<string, unknown>): boolean {
  return (
    typeof obj.event_type === "string" ||
    Array.isArray(obj["230001"]) ||
    isRecord(obj.todo_reminder) ||
    "todo_desc" in obj ||
    "todo_num" in obj ||
    Array.isArray(obj.web_floating_notices) ||
    "unread_v2" in obj ||
    obj.from === "xiaoxi_duanliandong"
  );
}

function unwrapFrontierFrameObject(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) {
    if (isKnownFrontierObject(raw)) return raw;
    const frame = isRecord(raw.message) ? raw.message : raw;
    for (const candidate of [frame.textPayload, frame.payload, raw.data, frame]) {
      if (candidate === undefined || candidate === null || candidate === raw) continue;
      const parsed = tryParseJsonObject(candidate);
      if (parsed && isKnownFrontierObject(parsed)) return parsed;
    }
    return raw;
  }
  return tryParseJsonObject(raw);
}

function classifyTextKind(text: string): FrontierPushEvent["kind"] {
  if (AFTERSALE_KW_RE.test(text)) return "aftersale_alert";
  if (URGENT_SHIP_KW_RE.test(text)) return "urgent_ship";
  if (NEW_ORDER_KW_RE.test(text)) return "new_order";
  return "other";
}

function extractTaskIdFromAsyncPayload(rec: Record<string, unknown>): string | undefined {
  const data = isRecord(rec.data) ? rec.data : undefined;
  const asyncInfo = isRecord(rec.async_task_info) ? rec.async_task_info : undefined;
  const bannerFromData = data && isRecord(data.banner_info) ? data.banner_info : undefined;
  const bannerFromAsync = asyncInfo && isRecord(asyncInfo.banner_info) ? asyncInfo.banner_info : undefined;

  const directCandidates = [
    rec.task_id,
    rec.taskId,
    data?.task_id,
    data?.taskId,
    asyncInfo?.task_id,
    asyncInfo?.taskId,
    bannerFromData?.task_id,
    bannerFromData?.banner_id,
    bannerFromAsync?.task_id,
    bannerFromAsync?.banner_id,
  ];
  for (const cand of directCandidates) {
    const s = asStr(cand);
    if (s) return s;
  }

  for (const rawPostBody of [bannerFromData?.post_body, bannerFromAsync?.post_body, data?.post_body]) {
    const obj = tryParseJsonObject(rawPostBody);
    const id = asStr(obj?.task_id ?? obj?.taskId ?? obj?.id);
    if (id) return id;
  }
  return undefined;
}

interface ExtractedTodoReminder {
  todoDesc: string;
  todoNum?: number;
  jumpUrl: string;
  rawId?: string;
}

function extractTodoReminders(rec: Record<string, unknown>): ExtractedTodoReminder[] {
  if (Array.isArray(rec["230001"])) {
    const items: ExtractedTodoReminder[] = [];
    for (const entry of rec["230001"]) {
      if (!isRecord(entry)) continue;
      const contentObj = tryParseJsonObject(entry.content_struct) ?? entry;
      const reminder = isRecord(contentObj.todo_reminder) ? contentObj.todo_reminder : contentObj;
      const todoDesc = asStr(reminder.todo_desc ?? reminder.desc ?? reminder.title);
      const jumpUrl = asStr(reminder.jump_url ?? reminder.url);
      const rawNum = Number(reminder.todo_num ?? reminder.num ?? reminder.count);
      const todoNum = Number.isFinite(rawNum) ? rawNum : undefined;
      if (todoDesc || jumpUrl || todoNum !== undefined) {
        items.push({
          todoDesc,
          ...(todoNum !== undefined ? { todoNum } : {}),
          jumpUrl,
          rawId: asStr(entry.id ?? entry.notice_id) || undefined,
        });
      }
    }
    return items;
  }

  const reminder = isRecord(rec.todo_reminder)
    ? rec.todo_reminder
    : "todo_desc" in rec || "todo_num" in rec
      ? rec
      : null;
  if (!reminder) return [];
  const todoDesc = asStr(reminder.todo_desc ?? reminder.desc ?? reminder.title);
  const jumpUrl = asStr(reminder.jump_url ?? reminder.url);
  const rawNum = Number(reminder.todo_num ?? reminder.num ?? reminder.count);
  const todoNum = Number.isFinite(rawNum) ? rawNum : undefined;
  if (!todoDesc && !jumpUrl && todoNum === undefined) return [];
  return [
    {
      todoDesc,
      ...(todoNum !== undefined ? { todoNum } : {}),
      jumpUrl,
      rawId: asStr(rec.id ?? rec.notice_id) || undefined,
    },
  ];
}

const FRONTIER_EVENT_PRIORITY: Readonly<Record<FrontierPushEvent["kind"], number>> = {
  aftersale_alert: 6,
  urgent_ship: 5,
  export_ready: 4,
  new_order: 3,
  todo_update: 2,
  other: 1,
};

/**
 * Pure multi-event classifier converting decoded Doudian Frontier WebSocket (`pbbp2.Frame`,
 * `Uint8Array`/`textPayload`, or JSON object/string) into all normalized `FrontierPushEvent`s in the frame.
 */
export function classifyFrontierPayloadEvents(rawPayload: unknown, nowMs?: number): FrontierPushEvent[] {
  const rec = unwrapFrontierFrameObject(rawPayload);
  if (!rec) return [];
  const ts = typeof nowMs === "number" && Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();

  if (rec.event_type === "refresh_agent_team_banner") {
    return [];
  }

  // 1. Async export / batch task completion (`ecom_ai_helper` / `EmbedHelper`)
  if (rec.event_type === "async_task_status_change") {
    const data = isRecord(rec.data) ? rec.data : undefined;
    const asyncInfo = isRecord(rec.async_task_info) ? rec.async_task_info : undefined;
    const banner =
      (data && isRecord(data.banner_info) ? data.banner_info : undefined) ??
      (asyncInfo && isRecord(asyncInfo.banner_info) ? asyncInfo.banner_info : undefined);
    const taskId = extractTaskIdFromAsyncPayload(rec);
    const summary =
      asStr(banner?.banner_title ?? data?.title ?? asyncInfo?.title ?? rec.title) ||
      (taskId ? `异步导出任务 ${taskId} 已完成` : "异步导出任务已完成");
    return [
      {
        id: taskId ? `export_${taskId}` : `export_${ts}`,
        ts,
        kind: "export_ready",
        summary: summary.slice(0, 160),
        rawType: "async_task_status_change",
        ...(taskId ? { taskId } : {}),
      },
    ];
  }

  // 2. Real-time pending todo counters (`230001` / `todo_reminder`) — emit ALL items in multi-item arrays
  if (Array.isArray(rec["230001"]) || isRecord(rec.todo_reminder) || "todo_desc" in rec || "todo_num" in rec) {
    const todos = extractTodoReminders(rec);
    if (todos.length === 0) return [];
    const rawType = Array.isArray(rec["230001"]) ? "230001" : "todo_reminder";
    return todos.map((todo, idx) => {
      const combined = `${todo.todoDesc} ${todo.jumpUrl}`.trim();
      const hasPositiveTodo = typeof todo.todoNum === "number" && todo.todoNum > 0;
      const kind: FrontierPushEvent["kind"] =
        hasPositiveTodo && AFTERSALE_KW_RE.test(combined)
          ? "aftersale_alert"
          : hasPositiveTodo && URGENT_SHIP_KW_RE.test(combined)
            ? "urgent_ship"
            : "todo_update";
      const summary =
        todo.todoDesc ||
        (todo.todoNum !== undefined ? `抖店待办更新（当前 ${todo.todoNum} 条）` : "抖店待办数量更新");
      return {
        id: todo.rawId
          ? `todo_${todo.rawId}`
          : todos.length > 1
            ? `todo_${ts}_${idx}_${todo.todoNum ?? 0}`
            : `todo_${ts}_${todo.todoNum ?? 0}`,
        ts,
        kind,
        summary: summary.slice(0, 160),
        rawType,
        ...(todo.todoNum !== undefined ? { todoNum: todo.todoNum } : {}),
      };
    });
  }

  // 3. Ordinary arrival notifications (`web_floating_notices` / `unread_v2`)
  if (Array.isArray(rec.web_floating_notices) || "unread_v2" in rec) {
    const notices = Array.isArray(rec.web_floating_notices)
      ? rec.web_floating_notices.filter((n): n is Record<string, unknown> => isRecord(n))
      : [];
    const first = notices[0];
    const parts: string[] = [];
    for (const n of notices) {
      parts.push(
        asStr(n.title),
        asStr(n.content),
        asStr(n.template_code),
        asStr(n.jump_url ?? n.url),
        typeof n.ext_info === "string" ? n.ext_info : "",
      );
    }
    const combined = parts.filter(Boolean).join(" ");
    const kind = combined ? classifyTextKind(combined) : "other";
    const noticeId = asStr(first?.notice_id ?? first?.arrived_id ?? first?.id);
    const summary =
      [asStr(first?.title), asStr(first?.content)].filter(Boolean).join("：") ||
      (notices.length > 0 ? "抖店实时消息通知" : "抖店未读消息更新");
    return [
      {
        id: noticeId || `arrival_${ts}_${kind}`,
        ts,
        kind,
        summary: summary.slice(0, 160),
        rawType: asStr(first?.template_code ?? first?.type) || (notices.length > 0 ? "web_floating_notices" : "unread_v2"),
      },
    ];
  }

  // 4. Cross-device arrival sync (`xiaoxi_duanliandong`)
  if (rec.from === "xiaoxi_duanliandong") {
    const title = asStr(rec.title);
    const url = asStr(rec.url);
    const kind = classifyTextKind(`${title} ${url}`);
    const noticeId = asStr(rec.notice_id);
    return [
      {
        id: noticeId || `shopapp_${ts}_${kind}`,
        ts,
        kind,
        summary: (title || "抖店消息同步").slice(0, 160),
        rawType: "xiaoxi_duanliandong",
      },
    ];
  }

  return [];
}

/**
 * Pure single-event classifier (returns the highest-priority event in the frame, or `null` for noise).
 * For multi-item `230001` frames, prefer `classifyFrontierPayloadEvents` to consume every item.
 */
export function classifyFrontierPayload(rawPayload: unknown, nowMs?: number): FrontierPushEvent | null {
  const events = classifyFrontierPayloadEvents(rawPayload, nowMs);
  if (events.length === 0) return null;
  if (events.length === 1) return events[0]!;
  let best = events[0]!;
  for (let i = 1; i < events.length; i++) {
    const cur = events[i]!;
    if (FRONTIER_EVENT_PRIORITY[cur.kind] > FRONTIER_EVENT_PRIORITY[best.kind]) {
      best = cur;
    }
  }
  return best;
}

/**
 * Returns a self-contained IIFE that idempotently attaches a passive message listener onto
 * `window.frontierInstance.fws.addEventListener("message", fn)` (with a 10s `fws` reference-swap watcher,
 * capped at 100 queued events in `window.__wxtzFrontierQueue`, zero extra network traffic), then drains
 * and returns `{ installed, wsReadyState, events }`.
 */
export function buildFrontierInstallAndDrainSnippet(): string {
  return `(() => {
  const MAX_QUEUE = 100;
  const AFTERSALE_RE = /退款|售后|退货|维权|纠纷|仲裁|介入|拦截|aftersale|refund/i;
  const URGENT_RE = /催发|加急|超时|即将超时|明日达|优先发货|揽收超时|urgent|exp_ship|ship_delay/i;
  const ORDER_RE = /新订单|新成交|待发货|已付款|新下单|下单|order/i;

  const asStr = (v) => (typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "");
  const tryParse = (v) => {
    if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof ArrayBuffer) && !ArrayBuffer.isView(v)) return v;
    if (typeof v !== "string") return null;
    const s = v.trim();
    if (!s.startsWith("{")) return null;
    try {
      const p = JSON.parse(s);
      return p && typeof p === "object" && !Array.isArray(p) ? p : null;
    } catch {
      return null;
    }
  };
  const classifyText = (txt) =>
    AFTERSALE_RE.test(txt) ? "aftersale_alert" : URGENT_RE.test(txt) ? "urgent_ship" : ORDER_RE.test(txt) ? "new_order" : "other";

  const classifyAll = (parsed) => {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    if (parsed.event_type === "refresh_agent_team_banner") return [];
    const ts = Date.now();
    if (parsed.event_type === "async_task_status_change") {
      const data = parsed.data && typeof parsed.data === "object" ? parsed.data : null;
      const asyncInfo = parsed.async_task_info && typeof parsed.async_task_info === "object" ? parsed.async_task_info : null;
      const banner = data?.banner_info || asyncInfo?.banner_info || null;
      let taskId = asStr(
        parsed.task_id ?? parsed.taskId ?? data?.task_id ?? data?.taskId ??
        asyncInfo?.task_id ?? asyncInfo?.taskId ?? banner?.task_id ?? banner?.banner_id
      );
      if (!taskId && banner?.post_body) {
        const pb = tryParse(banner.post_body);
        taskId = asStr(pb?.task_id ?? pb?.taskId ?? pb?.id);
      }
      const summary = asStr(banner?.banner_title ?? data?.title ?? asyncInfo?.title ?? parsed.title) || (taskId ? "异步导出任务 " + taskId + " 已完成" : "异步导出任务已完成");
      return [{
        id: taskId ? "export_" + taskId : "export_" + ts,
        ts,
        kind: "export_ready",
        summary: summary.slice(0, 160),
        rawType: "async_task_status_change",
        ...(taskId ? { taskId } : {}),
      }];
    }
    if (Array.isArray(parsed["230001"]) || (parsed.todo_reminder && typeof parsed.todo_reminder === "object") || "todo_desc" in parsed || "todo_num" in parsed) {
      const rawEntries = [];
      if (Array.isArray(parsed["230001"])) {
        for (const item of parsed["230001"]) {
          if (!item || typeof item !== "object") continue;
          const co = tryParse(item.content_struct) || item;
          const r = co && typeof co.todo_reminder === "object" ? co.todo_reminder : co;
          if (r && (r.todo_desc || r.desc || r.title || r.jump_url || r.url || r.todo_num !== undefined || r.num !== undefined || r.count !== undefined)) {
            rawEntries.push({ reminder: r, rawId: asStr(item.id ?? item.notice_id) });
          }
        }
      } else {
        const r = parsed.todo_reminder && typeof parsed.todo_reminder === "object" ? parsed.todo_reminder : parsed;
        if (r) rawEntries.push({ reminder: r, rawId: asStr(parsed.id ?? parsed.notice_id) });
      }
      if (rawEntries.length === 0) return [];
      const rawType = Array.isArray(parsed["230001"]) ? "230001" : "todo_reminder";
      return rawEntries.map(({ reminder, rawId }, idx) => {
        const todoDesc = asStr(reminder.todo_desc ?? reminder.desc ?? reminder.title);
        const jumpUrl = asStr(reminder.jump_url ?? reminder.url);
        const rawNum = Number(reminder.todo_num ?? reminder.num ?? reminder.count);
        const todoNum = Number.isFinite(rawNum) ? rawNum : undefined;
        const combined = (todoDesc + " " + jumpUrl).trim();
        const hasPositiveTodo = typeof todoNum === "number" && todoNum > 0;
        const kind =
          hasPositiveTodo && AFTERSALE_RE.test(combined)
            ? "aftersale_alert"
            : hasPositiveTodo && URGENT_RE.test(combined)
              ? "urgent_ship"
              : "todo_update";
        return {
          id: rawId
            ? "todo_" + rawId
            : rawEntries.length > 1
              ? "todo_" + ts + "_" + idx + "_" + (todoNum ?? 0)
              : "todo_" + ts + "_" + (todoNum ?? 0),
          ts,
          kind,
          summary: (todoDesc || (todoNum !== undefined ? "抖店待办更新（当前 " + todoNum + " 条）" : "抖店待办数量更新")).slice(0, 160),
          rawType,
          ...(todoNum !== undefined ? { todoNum } : {}),
        };
      });
    }
    if (Array.isArray(parsed.web_floating_notices) || "unread_v2" in parsed) {
      const notices = Array.isArray(parsed.web_floating_notices) ? parsed.web_floating_notices.filter((x) => x && typeof x === "object") : [];
      const first = notices[0] || null;
      const combined = notices.map((n) => [asStr(n.title), asStr(n.content), asStr(n.template_code), asStr(n.jump_url ?? n.url), typeof n.ext_info === "string" ? n.ext_info : ""].filter(Boolean).join(" ")).join(" ");
      const kind = combined ? classifyText(combined) : "other";
      const noticeId = asStr(first?.notice_id ?? first?.arrived_id ?? first?.id);
      const summary = [asStr(first?.title), asStr(first?.content)].filter(Boolean).join("：") || (notices.length > 0 ? "抖店实时消息通知" : "抖店未读消息更新");
      return [{
        id: noticeId || "arrival_" + ts + "_" + kind,
        ts,
        kind,
        summary: summary.slice(0, 160),
        rawType: asStr(first?.template_code ?? first?.type) || (notices.length > 0 ? "web_floating_notices" : "unread_v2"),
      }];
    }
    if (parsed.from === "xiaoxi_duanliandong") {
      const title = asStr(parsed.title);
      const url = asStr(parsed.url);
      const kind = classifyText(title + " " + url);
      return [{
        id: asStr(parsed.notice_id) || "shopapp_" + ts + "_" + kind,
        ts,
        kind,
        summary: (title || "抖店消息同步").slice(0, 160),
        rawType: "xiaoxi_duanliandong",
      }];
    }
    return [];
  };

  if (!Array.isArray(window.__wxtzFrontierQueue)) {
    window.__wxtzFrontierQueue = [];
  }

  let hook = window.__wxtzFrontierHook;
  if (!hook) {
    const decoder = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : null;
    const decodeRaw = (raw) => {
      if (!raw) return null;
      if (typeof raw === "string") return raw === "hi" ? null : raw;
      if (raw instanceof ArrayBuffer) return decoder ? decoder.decode(new Uint8Array(raw)) : null;
      if (raw instanceof Uint8Array) return decoder ? decoder.decode(raw) : null;
      if (ArrayBuffer.isView(raw)) {
        return decoder ? decoder.decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)) : null;
      }
      if (typeof raw === "object" && !Array.isArray(raw)) return raw;
      return null;
    };
    const isKnownObj = (o) =>
      Boolean(
        o &&
          (typeof o.event_type === "string" ||
            Array.isArray(o["230001"]) ||
            (o.todo_reminder && typeof o.todo_reminder === "object") ||
            "todo_desc" in o ||
            "todo_num" in o ||
            Array.isArray(o.web_floating_notices) ||
            "unread_v2" in o ||
            o.from === "xiaoxi_duanliandong"),
      );
    const onMessage = (evt) => {
      try {
        const frame = evt?.message;
        const candidates = [frame?.textPayload, frame?.payload, evt?.data, frame];
        let parsed = null;
        for (const cand of candidates) {
          if (cand === undefined || cand === null) continue;
          const decoded = decodeRaw(cand);
          if (!decoded) continue;
          const obj = tryParse(decoded);
          if (obj && isKnownObj(obj)) {
            parsed = obj;
            break;
          }
        }
        if (!parsed) return;
        const evs = classifyAll(parsed);
        if (!evs || evs.length === 0) return;
        if (!Array.isArray(window.__wxtzFrontierQueue)) window.__wxtzFrontierQueue = [];
        for (const ev of evs) {
          window.__wxtzFrontierQueue.push(ev);
        }
        if (window.__wxtzFrontierQueue.length > MAX_QUEUE) {
          window.__wxtzFrontierQueue.splice(0, window.__wxtzFrontierQueue.length - MAX_QUEUE);
        }
      } catch {
        // Passive tap never throws into FWS dispatchEvent loop
      }
    };
    hook = {
      hookedFws: null,
      onMessage,
      timerId: null,
      ensureAttached() {
        try {
          const fws = window.frontierInstance?.fws || null;
          if (fws && typeof fws.addEventListener === "function" && this.hookedFws !== fws) {
            fws.addEventListener("message", this.onMessage);
            this.hookedFws = fws;
          }
        } catch {}
      },
    };
    hook.timerId = window.setInterval(() => hook.ensureAttached(), 10000);
    window.__wxtzFrontierHook = hook;
  }

  hook.ensureAttached();
  const fws = window.frontierInstance?.fws || null;
  const wsReadyState = fws && typeof fws.readyState === "number" ? fws.readyState : null;
  const events = window.__wxtzFrontierQueue.splice(0, window.__wxtzFrontierQueue.length);
  return {
    installed: Boolean(hook.hookedFws && hook.hookedFws === fws),
    wsReadyState,
    events,
  };
})()`;
}
