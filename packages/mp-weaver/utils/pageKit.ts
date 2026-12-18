import type { CloudActionInput, CloudActionOutput } from "../../shared/src/contracts/cloudContracts.ts";
import {
  callWeaverCloud, chooseWeChatAddressNormalized, isWeChatCancelError, normalizePhoneDigits, readErrorMessage, uploadWeaverImage,
  type NormalizedWeChatAddress, type WeaverAddressDoc,
} from "./cloud";
import { REVIEWER_ENTRY_REQUIRED_TAPS, REVIEWER_ENTRY_TAP_WINDOW_MS } from "./format";

export type TimerHandle = ReturnType<typeof setTimeout> | null;
export interface WeaverPageCtx<D extends Record<string, unknown> = Record<string, unknown>> {
  _busy?: boolean; _unloaded?: boolean; _reqSeq?: number; _inNativePicker?: boolean; _suppressNextOnShow?: boolean;
  _tapCount?: number; _lastTapAt?: number; _hintTimer?: TimerHandle; _navTimer?: TimerHandle;
  data: D; setData(patch: Record<string, unknown>, cb?: () => void): void;
}

export const formatAddrLine = (a?: WeaverAddressDoc | null): string =>
  a ? `${a.province || ""}${a.city || ""}${a.district || ""}${a.detail || ""}`.trim() : "";

export function formatAddrSummary(addr: WeaverAddressDoc) {
  const full = formatAddrLine(addr), d = String(addr.contactPhone || "").replace(/\D+/g, "");
  const masked = d.length === 11 ? `${d.slice(0, 3)}****${d.slice(-4)}` : d || "未填写";
  const contact = addr.contactName ? `${addr.contactName} ${masked}` : masked;
  return { addrFullText: full, addrSummaryLine: full ? `${contact} · ${full.length > 20 ? `${full.slice(0, 20)}…` : full}` : "请补充收货地址和联系电话" };
}

const hasUnref = (v: unknown): v is { unref: () => void } =>
  typeof v === "object" && v !== null && "unref" in v && typeof (v as { unref?: unknown }).unref === "function";

export function startTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const t = setTimeout(fn, ms);
  if (hasUnref(t)) t.unref();
  return t;
}
export const clearTimer = (t?: TimerHandle): null => { if (t) clearTimeout(t); return null; };
export const clearDelayedNav = (p: WeaverPageCtx): void => { p._navTimer = clearTimer(p._navTimer); };
export function scheduleDelayedNav(p: WeaverPageCtx, fn: () => void, delayMs = 500): void {
  p._navTimer = clearTimer(p._navTimer);
  p._navTimer = startTimer(() => { p._navTimer = null; if (!p._unloaded) fn(); }, delayMs);
}
export function nextReqSeq(page: WeaverPageCtx): () => boolean {
  const seq = (page._reqSeq = (page._reqSeq || 0) + 1);
  return () => Boolean(page._unloaded) || seq !== page._reqSeq;
}

export function createWeaverPage<
  D extends Record<string, unknown>,
  T extends Record<string, unknown>,
>(
  def: T & { data: D } & ThisType<T & WeaverPageCtx<D>>,
  opts?: { suppressPickerOnShow?: boolean },
): void {
  const origLoad = typeof def.onLoad === "function" ? (def.onLoad as (this: WeaverPageCtx<D>, q: Record<string, string>) => unknown) : undefined;
  const origShow = typeof def.onShow === "function" ? (def.onShow as (this: WeaverPageCtx<D>) => unknown) : undefined;
  const origHide = typeof def.onHide === "function" ? (def.onHide as (this: WeaverPageCtx<D>) => unknown) : undefined;
  const origUnload = typeof def.onUnload === "function" ? (def.onUnload as (this: WeaverPageCtx<D>) => unknown) : undefined;
  Page<D, Record<string, unknown>>({
    _busy: false, _unloaded: false, _reqSeq: 0, _inNativePicker: false, _suppressNextOnShow: false,
    onNoop() {},
    ...def,
    onLoad(this: WeaverPageCtx<D>, q: Record<string, string>) { this._unloaded = false; return origLoad?.call(this, q); },
    onShow(this: WeaverPageCtx<D>) {
      this._unloaded = false;
      if (opts?.suppressPickerOnShow && this._suppressNextOnShow) { this._suppressNextOnShow = false; return; }
      return origShow?.call(this);
    },
    onHide(this: WeaverPageCtx<D>) {
      if (opts?.suppressPickerOnShow && this._inNativePicker) this._suppressNextOnShow = true;
      return origHide?.call(this);
    },
    onUnload(this: WeaverPageCtx<D>) {
      this._unloaded = true;
      clearDelayedNav(this);
      return origUnload?.call(this);
    },
  });
}

export async function runBusy<T>(
  page: WeaverPageCtx,
  fn: () => Promise<T>,
  opts: { errKey?: string; fallbackErr?: string; startPatch?: Record<string, unknown>; clearError?: boolean; ignoreCancel?: boolean; skipReset?: () => boolean; onError?: (err: unknown) => void } = {},
): Promise<T | undefined> {
  if (page._busy) return undefined;
  const errKey = opts.errKey ?? "inlineError";
  page._busy = true;
  page.setData({ submitting: true, ...(opts.clearError === false ? {} : { [errKey]: "" }), ...opts.startPatch });
  try { return await fn(); }
  catch (err: unknown) {
    if (!page._unloaded && !(opts.ignoreCancel && isWeChatCancelError(err))) {
      if (opts.onError) opts.onError(err);
      else if (opts.fallbackErr) page.setData({ [errKey]: readErrorMessage(err, opts.fallbackErr) });
    }
    return undefined;
  } finally {
    page._busy = false;
    if (!page._unloaded && !opts.skipReset?.()) page.setData({ submitting: false });
  }
}

export function scanCodeWithFallback(page: WeaverPageCtx, opts: { onResult: (code: string) => void; onUnsupported?: () => void; onFail?: () => void }): void {
  if (page._busy || page._inNativePicker) return;
  if (page.data.inlineError) page.setData({ inlineError: "" });
  if (!wx?.scanCode) return opts.onUnsupported?.();
  page._inNativePicker = true;
  wx.scanCode({
    onlyFromCamera: true,
    success: (res) => { if (!page._unloaded) opts.onResult(String(res?.result || "").trim()); },
    fail: (err) => { if (!page._unloaded && !isWeChatCancelError(err)) opts.onFail?.(); },
    complete: () => { page._inNativePicker = false; },
  });
}

const hashFile = (filePath: string): Promise<string> => new Promise((resolve) => {
  try {
    const fsm = wx?.getFileSystemManager?.();
    if (!fsm?.getFileInfo || !filePath) return resolve("");
    fsm.getFileInfo({ filePath, digestAlgorithm: "md5", success: (r) => resolve(String(r?.digest || "").trim()), fail: () => resolve("") });
  } catch { resolve(""); }
});

export async function chooseAndUploadPhoto(
  page: WeaverPageCtx,
  opts: { count?: number; makeCloudPath: (idx: number) => string; withHash?: boolean },
): Promise<{ fileIds: string[]; hashes: string[] } | null> {
  if (page._busy || page._inNativePicker) return null;
  if (!wx?.chooseMedia) { page.setData({ inlineError: "当前环境暂不支持拍照上传，请升级微信后重试。" }); return null; }
  if (page.data.inlineError) page.setData({ inlineError: "" });
  page._inNativePicker = true;
  try {
    const media = await wx.chooseMedia({ count: opts.count ?? 1, mediaType: ["image"], sizeType: ["compressed"] });
    const files = (media?.tempFiles || []).filter((f): f is { tempFilePath: string } => Boolean(f?.tempFilePath));
    if (!files.length || page._unloaded) return null;
    page._busy = true;
    page.setData({ submitting: true });
    const fileIds = await Promise.all(files.map((f, i) => uploadWeaverImage(f.tempFilePath, opts.makeCloudPath(i))));
    const hashes = opts.withHash ? await Promise.all(files.map((f) => hashFile(f.tempFilePath))) : [];
    return page._unloaded ? null : { fileIds, hashes };
  } catch (err: unknown) {
    if (!page._unloaded && !isWeChatCancelError(err)) page.setData({ inlineError: readErrorMessage(err, "上传照片失败，请重试。") });
    return null;
  } finally {
    page._inNativePicker = page._busy = false;
    if (!page._unloaded) page.setData({ submitting: false });
  }
}

export async function pickWeChatAddress(
  page: WeaverPageCtx,
  opts: { fallbackRegion?: { province?: string; city?: string; district?: string }; unsupportedMsg?: string; failMsg?: string; onUnsupported?: () => void; clearKeys?: string[]; allowBusy?: boolean } = {},
): Promise<NormalizedWeChatAddress | null> {
  if ((!opts.allowBusy && page._busy) || page._inNativePicker) return null;
  if (!wx?.chooseAddress) {
    if (opts.onUnsupported) opts.onUnsupported();
    else page.setData({ inlineError: opts.unsupportedMsg || "当前环境暂不支持微信地址簿，请在下方填写。" });
    return null;
  }
  const clear: Record<string, string> = {};
  for (const k of opts.clearKeys ?? ["inlineError"]) if (page.data[k]) clear[k] = "";
  if (Object.keys(clear).length) page.setData(clear);
  page._inNativePicker = true;
  try { const chosen = await chooseWeChatAddressNormalized(opts.fallbackRegion); return page._unloaded ? null : chosen; }
  catch (err: unknown) {
    if (!page._unloaded && !isWeChatCancelError(err)) page.setData({ inlineError: opts.failMsg || "未能读取微信地址，请检查微信授权或改用手动填写。" });
    return null;
  } finally { page._inNativePicker = false; }
}

export function validateAddressFields(
  fields: { contactName: string; contactPhone: string; detail: string },
  opts: { minNameLen?: number; minDetailLen?: number; nameMsg?: string; phoneMsg?: string; detailMsg?: string } = {},
): { ok: true; contactName: string; contactPhone: string; detail: string } | { ok: false; error: string } {
  const contactName = fields.contactName.trim(), contactPhone = normalizePhoneDigits(fields.contactPhone), detail = fields.detail.trim();
  if (contactName.length < (opts.minNameLen ?? 1)) return { ok: false, error: opts.nameMsg || "请填写收件人姓名。" };
  if (!/^1\d{10}$/.test(contactPhone)) return { ok: false, error: opts.phoneMsg || "请填写 11 位常用手机号" };
  if (detail.length < (opts.minDetailLen ?? 1)) return { ok: false, error: opts.detailMsg || "请填写街道、小区和门牌号" };
  return { ok: true, contactName, contactPhone, detail };
}

export function saveDefaultWeaverAddress(payload: CloudActionInput<"weaver.saveAddress">): Promise<CloudActionOutput<"weaver.saveAddress">> {
  return callWeaverCloud("weaver.saveAddress", { ...payload, isDefault: true });
}

export function createFiveTapTrigger(hintKey = "tapHint") {
  const reset = (p: WeaverPageCtx, clearHint = false) => {
    p._hintTimer = clearTimer(p._hintTimer);
    p._tapCount = p._lastTapAt = 0;
    if (clearHint && p.data[hintKey]) p.setData({ [hintKey]: "" });
  };
  return {
    reset,
    tap(p: WeaverPageCtx) {
      const now = Date.now();
      if (now - (p._lastTapAt || 0) > REVIEWER_ENTRY_TAP_WINDOW_MS) p._tapCount = 0;
      p._lastTapAt = now;
      const left = REVIEWER_ENTRY_REQUIRED_TAPS - (p._tapCount = (p._tapCount || 0) + 1);
      p._hintTimer = clearTimer(p._hintTimer);
      if (left > 0) {
        const hint = p._tapCount >= 3 ? `再点 ${left} 次进入审核登录` : "";
        if (hint !== p.data[hintKey]) p.setData({ [hintKey]: hint });
        if (hint) p._hintTimer = startTimer(() => { p._hintTimer = null; p._tapCount = p._lastTapAt = 0; if (!p._unloaded && p.data[hintKey]) p.setData({ [hintKey]: "" }); }, REVIEWER_ENTRY_TAP_WINDOW_MS);
        return;
      }
      reset(p, true);
      wx?.navigateTo?.({ url: "/pages/reviewer-login/index" });
    },
  };
}
