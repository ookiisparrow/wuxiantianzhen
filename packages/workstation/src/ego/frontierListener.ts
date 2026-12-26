import type { FrontierPushEvent } from "@wxtz/shared";
import { evalLocationHref, evalSnippetResult, serializeSafeEvalArg } from "./in-page/pageCommon.ts";
import { isStealthSessionStateEnabled, STEALTH_PAGE_STATE_SYMBOL_KEY } from "./riskGuard.ts";

const FRONTIER_EVENT_PRIORITY: Readonly<Record<FrontierPushEvent["kind"], number>> = {
  aftersale_alert: 6,
  urgent_ship: 5,
  export_ready: 4,
  new_order: 3,
  todo_update: 2,
  other: 1,
};

const FRONTIER_CLASSIFIER_JS = `
  const AFTERSALE_RE = /退款|售后|退货|维权|纠纷|仲裁|介入|拦截|aftersale|refund/i;
  const URGENT_RE = /催发|加急|超时|即将超时|明日达|优先发货|揽收超时|urgent|exp_ship|ship_delay/i;
  const ORDER_RE = /新订单|新成交|待发货|已付款|新下单|下单|order/i;
  const decoder = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : null;

  const isPlainObj = (v) =>
    Boolean(v) && typeof v === "object" && !Array.isArray(v) && !(v instanceof ArrayBuffer) && !ArrayBuffer.isView(v);
  const asStr = (v) => (typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "");
  const decodeText = (raw) => {
    if (!raw) return null;
    if (typeof raw === "string") { const t = raw.trim(); return t && t !== "hi" ? t : null; }
    if (raw instanceof Uint8Array) { const t = decoder ? decoder.decode(raw).trim() : ""; return t && t !== "hi" ? t : null; }
    if (raw instanceof ArrayBuffer) { const t = decoder ? decoder.decode(new Uint8Array(raw)).trim() : ""; return t && t !== "hi" ? t : null; }
    if (ArrayBuffer.isView(raw)) {
      const t = decoder ? decoder.decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)).trim() : "";
      return t && t !== "hi" ? t : null;
    }
    return null;
  };
  const tryParseObj = (raw) => {
    if (isPlainObj(raw)) return raw;
    const t = decodeText(raw);
    if (!t || !t.startsWith("{")) return null;
    try { const p = JSON.parse(t); return isPlainObj(p) ? p : null; } catch (err) { console.warn("[frontier] JSON parse failed:", err?.message || err); return null; }
  };
  const isKnownObj = (o) =>
    Boolean(o && (typeof o.event_type === "string" || Array.isArray(o["230001"]) || isPlainObj(o.todo_reminder) ||
      "todo_desc" in o || "todo_num" in o || Array.isArray(o.web_floating_notices) || "unread_v2" in o || o.from === "xiaoxi_duanliandong"));
  const unwrapFrame = (raw) => {
    if (isPlainObj(raw)) {
      if (isKnownObj(raw)) return raw;
      const frame = isPlainObj(raw.message) ? raw.message : raw;
      for (const c of [frame.textPayload, frame.payload, raw.data, frame]) {
        if (c === undefined || c === null || c === raw) continue;
        const p = tryParseObj(c);
        if (p && isKnownObj(p)) return p;
      }
      return raw;
    }
    return tryParseObj(raw);
  };
  const classifyText = (txt) =>
    AFTERSALE_RE.test(txt) ? "aftersale_alert" : URGENT_RE.test(txt) ? "urgent_ship" : ORDER_RE.test(txt) ? "new_order" : "other";

  const classifyAll = (rawPayload, nowMs) => {
    const rec = unwrapFrame(rawPayload);
    if (!rec || rec.event_type === "refresh_agent_team_banner") return [];
    const ts = typeof nowMs === "number" && Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();

    if (rec.event_type === "async_task_status_change") {
      const data = isPlainObj(rec.data) ? rec.data : null;
      const info = isPlainObj(rec.async_task_info) ? rec.async_task_info : null;
      const bData = data && isPlainObj(data.banner_info) ? data.banner_info : null;
      const bInfo = info && isPlainObj(info.banner_info) ? info.banner_info : null;
      const banner = bData || bInfo;
      let taskId = [rec.task_id, rec.taskId, data?.task_id, data?.taskId, info?.task_id, info?.taskId,
        bData?.task_id, bData?.banner_id, bInfo?.task_id, bInfo?.banner_id].map(asStr).find(Boolean) || "";
      if (!taskId) {
        for (const pb of [bData?.post_body, bInfo?.post_body, data?.post_body]) {
          const obj = tryParseObj(pb);
          const id = asStr(obj?.task_id ?? obj?.taskId ?? obj?.id);
          if (id) { taskId = id; break; }
        }
      }
      const summary = asStr(banner?.banner_title ?? data?.title ?? info?.title ?? rec.title) ||
        (taskId ? "异步导出任务 " + taskId + " 已完成" : "异步导出任务已完成");
      return [{
        id: taskId ? "export_" + taskId : "export_" + ts,
        ts, kind: "export_ready", summary: summary.slice(0, 160), rawType: "async_task_status_change",
        ...(taskId ? { taskId } : {}),
      }];
    }

    if (Array.isArray(rec["230001"]) || isPlainObj(rec.todo_reminder) || "todo_desc" in rec || "todo_num" in rec) {
      const rawType = Array.isArray(rec["230001"]) ? "230001" : "todo_reminder";
      const list = Array.isArray(rec["230001"])
        ? rec["230001"].filter(isPlainObj).map((entry) => {
            const co = tryParseObj(entry.content_struct) || entry;
            return { r: isPlainObj(co.todo_reminder) ? co.todo_reminder : co, rawId: asStr(entry.id ?? entry.notice_id) };
          })
        : [{ r: isPlainObj(rec.todo_reminder) ? rec.todo_reminder : rec, rawId: asStr(rec.id ?? rec.notice_id) }];
      const todos = [];
      for (const { r, rawId } of list) {
        const todoDesc = asStr(r.todo_desc ?? r.desc ?? r.title);
        const jumpUrl = asStr(r.jump_url ?? r.url);
        const rawNum = Number(r.todo_num ?? r.num ?? r.count);
        const todoNum = Number.isFinite(rawNum) ? rawNum : undefined;
        if (todoDesc || jumpUrl || todoNum !== undefined) todos.push({ todoDesc, todoNum, jumpUrl, rawId });
      }
      return todos.map((t, idx) => {
        const combined = (t.todoDesc + " " + t.jumpUrl).trim();
        const pos = typeof t.todoNum === "number" && t.todoNum > 0;
        const kind = pos && AFTERSALE_RE.test(combined) ? "aftersale_alert" : pos && URGENT_RE.test(combined) ? "urgent_ship" : "todo_update";
        const summary = t.todoDesc || (t.todoNum !== undefined ? "抖店待办更新（当前 " + t.todoNum + " 条）" : "抖店待办数量更新");
        return {
          id: t.rawId ? "todo_" + t.rawId + (t.todoNum !== undefined ? "_" + t.todoNum : "") : todos.length > 1 ? "todo_" + ts + "_" + idx + "_" + (t.todoNum ?? 0) : "todo_" + ts + "_" + (t.todoNum ?? 0),
          ts, kind, summary: summary.slice(0, 160), rawType,
          ...(t.todoNum !== undefined ? { todoNum: t.todoNum } : {}),
        };
      });
    }

    if (Array.isArray(rec.web_floating_notices) || "unread_v2" in rec) {
      const notices = Array.isArray(rec.web_floating_notices) ? rec.web_floating_notices.filter(isPlainObj) : [];
      if (notices.length === 0) {
        return [{
          id: "arrival_" + ts + "_other",
          ts, kind: "other", summary: "抖店未读消息更新",
          rawType: "unread_v2",
        }];
      }
      return notices.map((n, idx) => {
        const combined = [asStr(n.title), asStr(n.content), asStr(n.template_code), asStr(n.jump_url ?? n.url), typeof n.ext_info === "string" ? n.ext_info : ""].filter(Boolean).join(" ");
        const kind = combined ? classifyText(combined) : "other";
        const summary = [asStr(n.title), asStr(n.content)].filter(Boolean).join("：") || "抖店实时消息通知";
        const baseId = asStr(n.notice_id ?? n.arrived_id ?? n.id);
        return {
          id: baseId || ("arrival_" + ts + "_" + kind + (notices.length > 1 ? "_" + idx : "")),
          ts, kind, summary: summary.slice(0, 160),
          rawType: asStr(n.template_code ?? n.type) || "web_floating_notices",
        };
      });
    }

    if (rec.from === "xiaoxi_duanliandong") {
      const title = asStr(rec.title);
      const kind = classifyText(title + " " + asStr(rec.url));
      return [{
        id: asStr(rec.notice_id) || "shopapp_" + ts + "_" + kind,
        ts, kind, summary: (title || "抖店消息同步").slice(0, 160), rawType: "xiaoxi_duanliandong",
      }];
    }
    return [];
  };
`;

const classifyFrontierImpl = new Function(`${FRONTIER_CLASSIFIER_JS}\nreturn classifyAll;`)() as (
  rawPayload: unknown,
  nowMs?: number,
) => FrontierPushEvent[];

export function classifyFrontierPayloadEvents(rawPayload: unknown, nowMs?: number): FrontierPushEvent[] {
  return classifyFrontierImpl(rawPayload, nowMs);
}

export function classifyFrontierPayload(rawPayload: unknown, nowMs?: number): FrontierPushEvent | null {
  const events = classifyFrontierPayloadEvents(rawPayload, nowMs);
  if (events.length === 0) return null;
  return events.reduce((best, cur) => (FRONTIER_EVENT_PRIORITY[cur.kind] > FRONTIER_EVENT_PRIORITY[best.kind] ? cur : best));
}

export interface FrontierRuntimeParams {
  stealth: boolean;
  stateKey: string;
  qKey: string;
  hKey: string;
}

export function buildFrontierRuntimeParams(stealth = isStealthSessionStateEnabled()): FrontierRuntimeParams {
  return {
    stealth,
    stateKey: STEALTH_PAGE_STATE_SYMBOL_KEY,
    qKey: stealth ? "frontierQueue" : "__wx" + "tzFrontierQueue",
    hKey: stealth ? "frontierHook" : "__wx" + "tzFrontierHook",
  };
}

const FRONTIER_INSTALL_AND_DRAIN_FN_JS = `(_fCfg) => {
  const MAX_QUEUE = 100;
  const _holder = _fCfg.stealth
    ? (() => {
        const _SYM = Symbol.for(_fCfg.stateKey);
        let st = window[_SYM];
        if (!st || typeof st !== "object") {
          st = {};
          try { Object.defineProperty(window, _SYM, { value: st, enumerable: false, configurable: true, writable: true }); }
          catch { window[_SYM] = st; }
        }
        return st;
      })()
    : window;
  const _qKey = _fCfg.qKey;
  const _hKey = _fCfg.hKey;
${FRONTIER_CLASSIFIER_JS}
  if (!Array.isArray(_holder[_qKey])) _holder[_qKey] = [];
  let hook = _holder[_hKey];
  if (!hook) {
    const onMessage = (evt) => {
      try {
        const frame = evt?.message;
        let parsed = null;
        for (const cand of [frame?.textPayload, frame?.payload, evt?.data, frame]) {
          if (cand === undefined || cand === null) continue;
          const obj = tryParseObj(cand);
          if (obj && isKnownObj(obj)) { parsed = obj; break; }
        }
        if (!parsed) return;
        const evs = classifyAll(parsed);
        if (!evs || evs.length === 0) return;
        if (!Array.isArray(_holder[_qKey])) _holder[_qKey] = [];
        _holder[_qKey].push(...evs);
        if (_holder[_qKey].length > MAX_QUEUE) {
          _holder[_qKey].splice(0, _holder[_qKey].length - MAX_QUEUE);
        }
      } catch (err) { console.warn("[frontier] onMessage handler failed:", err?.message || err); }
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
        } catch (err) { console.warn("[frontier] ensureAttached failed:", err?.message || err); }
      },
    };
    hook.timerId = window.setInterval(() => hook.ensureAttached(), 10000);
    _holder[_hKey] = hook;
  }
  hook.ensureAttached();
  const fws = window.frontierInstance?.fws || null;
  const wsReadyState = fws && typeof fws.readyState === "number" ? fws.readyState : null;
  const events = _holder[_qKey].splice(0, _holder[_qKey].length);
  return { installed: Boolean(hook.hookedFws && hook.hookedFws === fws), wsReadyState, events };
}`;

export function buildFrontierInstallAndDrainSnippet(): string {
  return `(${FRONTIER_INSTALL_AND_DRAIN_FN_JS})(${serializeSafeEvalArg(buildFrontierRuntimeParams())})`;
}

export const FRONTIER_DRAIN_PAGE_BODY_JS = `
const loginRe = parseHostRe(__P._sys.loginUrlRe);
let curHref = "";
try { curHref = await ${evalLocationHref()}; } catch (err) { console.warn("[frontier] read href failed:", err?.message || err); }
if (curHref && loginRe.test(curHref)) return { installed: false, wsReadyState: null, events: [], authRedirected: true };
if (!curHref || !curHref.startsWith(__P._sys.originPrefix)) {
  try {
    await page.goto(__P.orderListUrl, { timeout: 15000 });
    await sleep(600);
    curHref = await ${evalLocationHref()};
  } catch (err) {
    console.warn("[frontier] recover doudian page failed:", err?.message || err);
  }
  if (curHref && loginRe.test(curHref)) return { installed: false, wsReadyState: null, events: [], authRedirected: true };
}
const out = { installed: false, wsReadyState: null, events: [] };
if (!curHref || !curHref.startsWith(__P._sys.originPrefix)) return out;
try { return await ${evalSnippetResult(FRONTIER_INSTALL_AND_DRAIN_FN_JS, "__P.frontierCfg")}; }
catch (err) { console.warn("[frontier] drain failed:", err?.message || err); return out; }`;
