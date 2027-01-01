import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(spec, ctx, next) {
    const ts = spec.startsWith(".") && !path.extname(spec) && ctx.parentURL
      ? path.resolve(path.dirname(fileURLToPath(ctx.parentURL)), `${spec}.ts`)
      : "";
    return ts && fs.existsSync(ts) ? next(pathToFileURL(ts).href, ctx) : next(spec, ctx);
  },
});

const loadUtil = async <T>(rel: string): Promise<T> =>
  (await import(pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), rel)).href)) as T;

const formatMod = await loadUtil<{
  computeLocalDouyinPickupEtaText: (nowMs?: number) => string;
  formatDueDateText: (dueAt?: number, isReadyStockReuse?: boolean) => string;
  formatPackageForV10: (p: Record<string, unknown>) => Record<string, unknown>;
  formatPauseUntilLabel: (pauseUntil?: number, nowMs?: number) => string;
  formatRejectBannerDetail: (rejectTagsText: string, rejectReasonText: string) => string;
  formatShortYuan: (fen: number) => string;
  formatWeaverIncomeEntry: (e: Record<string, unknown>, hasBankCard: boolean) => Record<string, unknown>;
  resolveYarnSwatch: (code: string, fallbackName?: string) => { code: string; name: string; hex: string };
  safeDecodeQueryParam: (raw: unknown) => string;
  shortBagTail: (code: string) => string;
  shouldShowLoadError: (err: unknown) => boolean;
  syncWeaverTabBadges: (offerCount: number, redeemableSkeins: number) => void;
}>("../utils/format.ts");

const pageKitMod = await loadUtil<{
  createFiveTapTrigger: (hintKey?: string) => { reset: (p: MockPageCtx, clearHint?: boolean) => void; tap: (p: MockPageCtx) => void };
  formatAddrLine: (a?: Record<string, unknown> | null) => string;
  formatAddrSummary: (a: Record<string, unknown>) => { addrFullText: string; addrSummaryLine: string };
  nextReqSeq: (p: MockPageCtx) => () => boolean;
  runBusy: <T>(p: MockPageCtx, fn: () => Promise<T>, opts?: Record<string, unknown>) => Promise<T | undefined>;
  validateAddressFields: (
    fields: { contactName: string; contactPhone: string; detail: string },
    opts?: { minNameLen?: number; minDetailLen?: number },
  ) => { ok: true; contactName: string; contactPhone: string; detail: string } | { ok: false; error: string };
}>("../utils/pageKit.ts");

const cloudMod = await loadUtil<{
  callWeaverCloud: (action: string, payload?: Record<string, unknown>, opts?: { silent?: boolean }) => Promise<unknown>;
  clearReviewerSession: () => void;
  fetchWeaverDashboard: (opts?: { useCache?: boolean; maxAgeMs?: number; silent?: boolean }) => Promise<unknown>;
  getCachedWeaverDashboard: (maxAgeMs?: number) => unknown;
  getReviewerSession: () => { token: string; expiresAt: number; reviewer: { _id: string; username: string; displayName: string; totalCount?: number } } | null;
  invalidateWeaverDashboardCache: () => void;
  saveReviewerSession: (s: { token: string; expiresAt: number; reviewer: { _id: string; username: string; displayName: string; totalCount?: number } }) => void;
}>("../utils/cloud.ts");

type MockPageCtx = {
  _busy?: boolean;
  _unloaded?: boolean;
  _reqSeq?: number;
  _tapCount?: number;
  _lastTapAt?: number;
  _hintTimer?: ReturnType<typeof setTimeout> | null;
  data: Record<string, unknown>;
  setData(patch: Record<string, unknown>): void;
};

function makeCtx(data: Record<string, unknown> = {}): MockPageCtx {
  const ctx: MockPageCtx = {
    data: { ...data },
    setData(patch) { Object.assign(ctx.data, patch); },
  };
  return ctx;
}

function withMockWx<R>(opts: {
  globalData?: Record<string, unknown>;
  storage?: Record<string, unknown>;
  wx?: Record<string, unknown>;
}, fn: (storage: Record<string, unknown>) => R): R {
  const g = globalThis as Record<string, unknown>;
  const prevWx = g.wx;
  const prevGetApp = g.getApp;
  const storage: Record<string, unknown> = { ...(opts.storage ?? {}) };
  const globalData: Record<string, unknown> = { ...(opts.globalData ?? {}) };
  g.getApp = () => ({ globalData });
  g.wx = {
    getStorageSync: (k: string) => storage[k],
    setStorageSync: (k: string, v: unknown) => { storage[k] = v; },
    removeStorageSync: (k: string) => { delete storage[k]; },
    showToast() {},
    ...(opts.wx ?? {}),
  };
  const restore = () => {
    if (prevWx === undefined) delete g.wx; else g.wx = prevWx;
    if (prevGetApp === undefined) delete g.getApp; else g.getApp = prevGetApp;
  };
  try {
    const out = fn(storage);
    if (out instanceof Promise) return out.finally(restore) as R;
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

test("mp-weaver format: yarn swatch, CST pickup ETA, due/pause labels, short yuan, safe decode, bag tail & error filter", () => {
  assert.deepEqual(formatMod.resolveYarnSwatch("YARN-WHITE-01"), { code: "YARN-WHITE-01", name: "奶白", hex: "#FAF8F3" });
  assert.deepEqual(formatMod.resolveYarnSwatch("CUSTOM-01", "浅绿棉线"), { code: "CUSTOM-01", name: "浅绿棉线", hex: "#7B9C87" });
  assert.deepEqual(formatMod.resolveYarnSwatch("UNKNOWN-99"), { code: "UNKNOWN-99", name: "UNKNOWN-99", hex: "#D4DCE8" });

  assert.equal(formatMod.computeLocalDouyinPickupEtaText(Date.parse("2026-12-12T08:00:00+08:00")), "预计今天上午 9 点后上门取件");
  assert.equal(formatMod.computeLocalDouyinPickupEtaText(Date.parse("2026-12-12T10:30:00+08:00")), "预计今天下午 5 点前上门取件");
  assert.equal(formatMod.computeLocalDouyinPickupEtaText(Date.parse("2026-12-12T15:26:00+08:00")), "已过今天取件时间，明天上午上门取件");

  assert.equal(formatMod.formatDueDateText(undefined, true), "现成款式直接装袋 · 今天内装袋寄出");
  assert.equal(formatMod.formatDueDateText(Number.NaN, false), "3 天内做好");
  assert.match(formatMod.formatDueDateText(Date.parse("2026-12-20T12:00:00+08:00"), false), /12 月 20 日前做好/);

  assert.equal(formatMod.formatShortYuan(2800), "28");
  assert.equal(formatMod.formatShortYuan(2850), "28.50");
  assert.equal(formatMod.formatShortYuan(Number.NaN), "0");

  const baseNow = Date.parse("2026-12-12T10:00:00+08:00");
  assert.equal(formatMod.formatPauseUntilLabel(baseNow - 1000, baseNow), "手动恢复前暂停");
  assert.equal(formatMod.formatPauseUntilLabel(Date.parse("2026-12-13T08:00:00+08:00"), baseNow), "明早 8 点自动恢复");
  assert.equal(formatMod.formatPauseUntilLabel(Date.parse("2026-12-16T08:00:00+08:00"), baseNow), "12 月 16 日自动恢复");

  assert.equal(formatMod.safeDecodeQueryParam("%E5%B0%8F%E8%90%A8%E8%90%A8"), "小萨萨");
  assert.equal(formatMod.safeDecodeQueryParam("%E0%A4%A"), "%E0%A4%A");
  assert.equal(formatMod.safeDecodeQueryParam(42), "");

  assert.equal(formatMod.shortBagTail("ZJ26101-B261211-007"), "007");
  assert.equal(formatMod.shortBagTail("BAG-X"), "BAG-X");
  assert.equal(formatMod.shortBagTail(""), "待贴号");

  assert.equal(formatMod.shouldShowLoadError({ code: "UNAUTHORIZED" }), false);
  assert.equal(formatMod.shouldShowLoadError({ code: "FORBIDDEN" }), false);
  assert.equal(formatMod.shouldShowLoadError({ code: "PHONE_REQUIRED" }), false);
  assert.equal(formatMod.shouldShowLoadError({ code: "NETWORK_ERROR" }), true);
  assert.equal(formatMod.shouldShowLoadError(new Error("boom")), true);
});

test("mp-weaver format: formatPackageForV10 computes multi-item sums, deduped swatches, channel statuses & aftersale freeze", () => {
  const makingHead = formatMod.formatPackageForV10({
    _id: "pkg_1",
    channel: "mp_wechat",
    status: "making",
    queueSeq: 1,
    bagQrCode: "ZJ26101-B261211-012",
    itemsSnapshot: [
      { skuCode: "TZ-A", skuName: "小萨萨", qty: 2, craftFeeFen: 2800, yarnBomSnapshot: [{ yarnCode: "YARN-WHITE-01" }, { yarnCode: "YARN-PINK-02" }] },
      { skuCode: "TZ-B", skuName: "小莫莫", qty: 1, craftFeeFen: 1550, yarnBomSnapshot: [{ yarnCode: "YARN-WHITE-01" }] },
    ],
    latestRejectPartTags: ["头部", "耳朵"],
  });
  assert.equal(makingHead.title, "小萨萨×2 + 小莫莫");
  assert.equal(makingHead.totalQty, 3);
  assert.equal(makingHead.craftFen, 7150);
  assert.equal(makingHead.craftYuan, "71.50");
  assert.equal(makingHead.craftYuanShort, "71.50");
  assert.equal((makingHead.colorDots as unknown[]).length, 2);
  assert.equal(makingHead.bagShortDisplay, "012");
  assert.equal(makingHead.statusText, "正在做");
  assert.equal(makingHead.isHeadMaking, true);
  assert.equal(makingHead.hasRejectionHint, true);
  assert.equal(makingHead.rejectTagsText, "头部、耳朵");

  const frozenDouyin = formatMod.formatPackageForV10({
    _id: "pkg_2",
    channel: "douyin_online",
    status: "making",
    queueSeq: 1,
    aftersaleState: "cancel_pickup_pending",
    itemsSnapshot: [{ skuCode: "TZ-A", skuName: "小萨萨", qty: 1, craftFeeFen: 2800 }],
  });
  assert.equal(frozenDouyin.isFrozen, true);
  assert.equal(frozenDouyin.isHeadMaking, false);
  assert.equal(frozenDouyin.aftersaleNoticeText, "买家已退单，不用交给快递员，留着下次卖");

  const dyVerified = formatMod.formatPackageForV10({
    _id: "pkg_3",
    channel: "douyin_online",
    status: "ready_to_ship",
    shipmentPreview: { trackingNo: "SF9988776655", labelVerifiedAt: 100 },
  });
  assert.equal(dyVerified.statusText, "面单已核对");
  assert.equal(dyVerified.trackingLast4, "6655");

  const mpPickup = formatMod.formatPackageForV10({
    _id: "pkg_4",
    channel: "mp_wechat",
    status: "ready_to_ship",
    shipmentPreview: { status: "pickup_scheduled" },
  });
  const mpUnsched = formatMod.formatPackageForV10({
    _id: "pkg_5",
    channel: "mp_wechat",
    status: "ready_to_ship",
  });
  const pendingStock = formatMod.formatPackageForV10({
    _id: "pkg_6",
    channel: "mp_wechat",
    status: "cancelled_made",
    pendingStockQcAt: 123,
  });
  assert.equal(mpPickup.statusText, "已约上门取件");
  assert.equal(mpUnsched.statusText, "待预约上门取件");
  assert.equal(pendingStock.statusText, "待交图入成品库");

  const normalReview = formatMod.formatPackageForV10({
    _id: "pkg_7",
    channel: "douyin_online",
    status: "photo_review",
  });
  const manualCheckReview = formatMod.formatPackageForV10({
    _id: "pkg_8",
    channel: "douyin_online",
    status: "photo_review",
    photoManualCheck: true,
  });
  assert.equal(normalReview.photoManualCheck, false);
  assert.equal(normalReview.statusText, "照片查看中");
  assert.equal(manualCheckReview.photoManualCheck, true);
  assert.equal(manualCheckReview.statusText, "人工核对中");
});

test("mp-weaver format: formatWeaverIncomeEntry distinguishes returned advance, resale unpaid, partial paid, bounced, and settled states", () => {
  const advBound = formatMod.formatWeaverIncomeEntry({ packageId: "pkg_r1", title: "小萨萨", qty: 1, craftFeeFen: 1400, paidCraftFeeFen: 0, returnPayoutStage: "advance_unpaid", status: "returned" }, true);
  assert.equal(advBound.craftYuanShort, "14");
  assert.equal(advBound.subText, "退货先付一半 · 等待下个打款日自动打款");
  assert.equal(advBound.valClass, "c-brand");

  const advUnbound = formatMod.formatWeaverIncomeEntry({ packageId: "pkg_r1", title: "小萨萨", qty: 1, craftFeeFen: 1400, paidCraftFeeFen: 0, returnPayoutStage: "advance_unpaid", status: "returned" }, false);
  assert.equal(advUnbound.subText, "退货先付一半 · 绑卡后一并打款");

  const advPaid = formatMod.formatWeaverIncomeEntry({ packageId: "pkg_r1", title: "小萨萨", qty: 1, craftFeeFen: 1400, paidCraftFeeFen: 1400, returnPayoutStage: "settled", status: "returned" }, true);
  assert.equal(advPaid.craftYuanShort, "14");
  assert.equal(advPaid.subText, "已打款到你的收款储蓄卡");
  assert.equal(advPaid.valClass, "c-ok");

  const partialPaid = formatMod.formatWeaverIncomeEntry({ packageId: "pkg_r1", title: "小萨萨", qty: 1, craftFeeFen: 2800, paidCraftFeeFen: 1400, returnPayoutStage: "partial_paid", status: "returned" }, true);
  assert.equal(partialPaid.craftYuanShort, "28");
  assert.equal(partialPaid.subText, "已打款 ¥14 · 剩余 ¥14 等待下个打款日自动打款");
  assert.equal(partialPaid.valClass, "c-brand");

  const resaleUnpaidOrBounced = formatMod.formatWeaverIncomeEntry({ packageId: "pkg_r1", title: "小萨萨", qty: 1, craftFeeFen: 2800, paidCraftFeeFen: 0, returnPayoutStage: "resale_unpaid", status: "returned" }, true);
  assert.equal(resaleUnpaidOrBounced.craftYuanShort, "28");
  assert.equal(resaleUnpaidOrBounced.subText, "退货重卖手工费 · 等待下个打款日自动打款");
  assert.equal(resaleUnpaidOrBounced.valClass, "c-brand");

  const unknownReturnStage = formatMod.formatWeaverIncomeEntry({ packageId: "pkg_r2", title: "小萨萨", qty: 1, craftFeeFen: 1400, status: "returned" }, true);
  assert.equal(unknownReturnStage.subText, "退货处理中 · 等待下个打款日自动打款");
  assert.equal(unknownReturnStage.valClass, "c-brand");

  const fullPaid = formatMod.formatWeaverIncomeEntry({ packageId: "pkg_r1", title: "小萨萨", qty: 1, craftFeeFen: 2800, paidCraftFeeFen: 2800, returnPayoutStage: "settled", status: "returned" }, true);
  assert.equal(fullPaid.craftYuanShort, "28");
  assert.equal(fullPaid.subText, "已打款到你的收款储蓄卡");
  assert.equal(fullPaid.valClass, "c-ok");

  const normalSigned = formatMod.formatWeaverIncomeEntry({ packageId: "pkg_n1", title: "小萨萨", qty: 1, craftFeeFen: 2800, status: "signed" }, true);
  assert.equal(normalSigned.subText, "买家已签收 · 满 7 天计入待打款");
  assert.equal(normalSigned.valClass, "c-muted");

  const normalSettled = formatMod.formatWeaverIncomeEntry({ packageId: "pkg_n2", title: "小萨萨", qty: 1, craftFeeFen: 2800, status: "settled" }, true);
  assert.equal(normalSettled.subText, "已打款到你的收款储蓄卡");
  assert.equal(normalSettled.valClass, "c-ok");
});

test("mp-weaver format: formatRejectBannerDetail and formatPackageForV10 deduplicate identical reject tags and reason (#354)", () => {
  assert.equal(formatMod.formatRejectBannerDetail("五官歪斜、瘪塌露棉", "五官歪斜、瘪塌露棉"), "五官歪斜、瘪塌露棉");
  assert.equal(formatMod.formatRejectBannerDetail("五官歪斜", "左耳比右耳高一圈"), "五官歪斜 · 左耳比右耳高一圈");
  assert.equal(formatMod.formatRejectBannerDetail("五官歪斜、瘪塌露棉", "五官歪斜"), "五官歪斜、瘪塌露棉");
  assert.equal(formatMod.formatRejectBannerDetail("五官歪斜", "请调整五官歪斜并补棉"), "请调整五官歪斜并补棉");
  assert.equal(formatMod.formatRejectBannerDetail("五官歪斜", ""), "五官歪斜");
  assert.equal(formatMod.formatRejectBannerDetail("", "光线偏暗请重拍"), "光线偏暗请重拍");
  assert.equal(formatMod.formatRejectBannerDetail("", ""), "请调整后重拍上传");

  const dupRework = formatMod.formatPackageForV10({
    _id: "pkg_rej_dup",
    channel: "douyin_online",
    status: "making",
    queueSeq: 1,
    latestRejectPartTags: ["五官歪斜", "瘪塌露棉"],
    latestRejectReason: "五官歪斜、瘪塌露棉",
    itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1, craftFeeFen: 2800 }],
  });
  assert.equal(dupRework.rejectTagsText, "五官歪斜、瘪塌露棉");
  assert.equal(dupRework.rejectReasonText, "五官歪斜、瘪塌露棉");
  assert.equal(dupRework.rejectBannerText, "五官歪斜、瘪塌露棉");
});

test("mp-weaver format: syncWeaverTabBadges caps counts at 99+ and removes badges when zero", () => {
  const calls: Array<{ kind: string; index: number; text?: string }> = [];
  withMockWx({
    wx: {
      setTabBarBadge: ({ index, text }: { index: number; text: string }) => calls.push({ kind: "set", index, text }),
      removeTabBarBadge: ({ index }: { index: number }) => calls.push({ kind: "rm", index }),
    },
  }, () => {
    formatMod.syncWeaverTabBadges(120, 0);
    assert.deepEqual(calls, [{ kind: "set", index: 0, text: "99+" }, { kind: "rm", index: 2 }]);
  });
});

test("mp-weaver pageKit: address formatting/validation, nextReqSeq, runBusy & five-tap reviewer entry", async () => {
  assert.equal(pageKitMod.formatAddrLine(null), "");
  const sum = pageKitMod.formatAddrSummary({
    contactName: "张桂芬",
    contactPhone: "13805738821",
    province: "浙江省",
    city: "嘉兴市",
    district: "桐乡市",
    detail: "乌镇镇植材路12幢3单元402室超长门牌",
  });
  assert.match(sum.addrSummaryLine, /^张桂芬 138\*\*\*\*8821 · /);
  assert.ok(sum.addrSummaryLine.endsWith("…"));

  assert.equal(pageKitMod.validateAddressFields({ contactName: " ", contactPhone: "13800138000", detail: "测试路1号" }).ok, false);
  assert.equal(pageKitMod.validateAddressFields({ contactName: "林芳", contactPhone: "12345", detail: "测试路1号" }).ok, false);
  assert.equal(pageKitMod.validateAddressFields({ contactName: "林芳", contactPhone: "13800138000", detail: "  " }).ok, false);
  assert.deepEqual(
    pageKitMod.validateAddressFields({ contactName: " 林芳 ", contactPhone: "+86 138-0013-8000", detail: " 文三路88号 " }),
    { ok: true, contactName: "林芳", contactPhone: "13800138000", detail: "文三路88号" },
  );

  const reqCtx = makeCtx();
  const isStale1 = pageKitMod.nextReqSeq(reqCtx);
  const isStale2 = pageKitMod.nextReqSeq(reqCtx);
  assert.equal(isStale1(), true);
  assert.equal(isStale2(), false);
  reqCtx._unloaded = true;
  assert.equal(isStale2(), true);

  await withMockWx({}, async () => {
    const busyCtx = makeCtx({ submitting: false, inlineError: "old" });
    let hits = 0;
    let release!: () => void;
    const p1 = pageKitMod.runBusy(busyCtx, async () => { hits++; await new Promise<void>((r) => { release = r; }); return "ok"; });
    const p2 = pageKitMod.runBusy(busyCtx, async () => { hits++; return "dup"; });
    assert.equal(await p2, undefined);
    release();
    assert.equal(await p1, "ok");
    assert.equal(hits, 1);
    assert.equal(busyCtx.data.submitting, false);

    await pageKitMod.runBusy(busyCtx, async () => { throw { errMsg: "scanCode:fail cancel" }; }, { ignoreCancel: true, fallbackErr: "失败" });
    assert.equal(busyCtx.data.inlineError, "");
    await pageKitMod.runBusy(busyCtx, async () => { throw new Error("server down"); }, { fallbackErr: "失败" });
    assert.equal(busyCtx.data.inlineError, "server down");
  });

  const navUrls: string[] = [];
  const prevNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    withMockWx({ wx: { navigateTo: ({ url }: { url: string }) => navUrls.push(url) } }, () => {
      const trigger = pageKitMod.createFiveTapTrigger("tapHint");
      const ctx = makeCtx({ tapHint: "" });
      trigger.tap(ctx);
      trigger.tap(ctx);
      assert.equal(ctx.data.tapHint, "");
      trigger.tap(ctx);
      assert.equal(ctx.data.tapHint, "再点 2 次进入审核登录");
      trigger.tap(ctx);
      assert.equal(ctx.data.tapHint, "再点 1 次进入审核登录");
      trigger.tap(ctx);
      assert.deepEqual(navUrls, ["/pages/reviewer-login/index"]);
      assert.equal(ctx.data.tapHint, "");

      trigger.tap(ctx);
      trigger.tap(ctx);
      now += 2500;
      trigger.tap(ctx);
      assert.equal(ctx.data.tapHint, "");
      trigger.reset(ctx, true);
    });
  } finally {
    Date.now = prevNow;
  }
});

test("mp-weaver cloud: reviewer session TTL & dashboard cache invalidation on mutations only", async () => {
  let dashCalls = 0;
  await withMockWx({
    wx: {
      cloud: {
        callFunction: async ({ data }: { data: { action: string } }) => {
          if (data.action === "weaver.dashboard") {
            dashCalls++;
            return { result: { ok: true, data: { packages: [], callSeq: dashCalls } } };
          }
          return { result: { ok: true, data: { saved: true } } };
        },
      },
    },
  }, async () => {
    cloudMod.saveReviewerSession({
      token: "tok_rev_1",
      expiresAt: Date.now() + 60_000,
      reviewer: { _id: "rev_1", username: "qc1", displayName: "审照员", totalCount: 5 },
    });
    assert.equal(cloudMod.getReviewerSession()?.token, "tok_rev_1");
    cloudMod.saveReviewerSession({
      token: "tok_expired",
      expiresAt: Date.now() - 10,
      reviewer: { _id: "rev_1", username: "qc1", displayName: "审照员" },
    });
    assert.equal(cloudMod.getReviewerSession(), null);
    cloudMod.clearReviewerSession();

    const d1 = (await cloudMod.fetchWeaverDashboard({ useCache: true })) as { callSeq: number };
    const d2 = (await cloudMod.fetchWeaverDashboard({ useCache: true })) as { callSeq: number };
    assert.equal(d1.callSeq, 1);
    assert.equal(d2.callSeq, 1);
    await cloudMod.callWeaverCloud("weaver.myTickets", {});
    assert.notEqual(cloudMod.getCachedWeaverDashboard(), null);
    await cloudMod.callWeaverCloud("weaver.saveAddress", { contactName: "林芳" });
    assert.equal(cloudMod.getCachedWeaverDashboard(), null);
    const d3 = (await cloudMod.fetchWeaverDashboard({ useCache: true })) as { callSeq: number };
    assert.equal(d3.callSeq, 2);
  });
});
