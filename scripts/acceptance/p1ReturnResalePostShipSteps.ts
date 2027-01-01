import assert from "node:assert/strict";
import path from "node:path";
import {
  fetchJson,
  formatCstDateTime,
  readDbSnapshot,
  sleep,
  waitForCondition,
  type IsolatedServerHandle,
} from "../sim/_lib/cloudSim.ts";
import { makeTwinAftersale, makeTwinOrder, type SimWeaverSpec } from "../sim/_lib/twinFixtures.ts";
import type { ChaosState } from "../sim/_lib/twinStack.ts";
import { assertFreightReconciliationDelta } from "./financeValidators.ts";
import { runP1ReturnResaleStep10Settle } from "./p1ReturnResaleStages.ts";
import { makeSolidPng, writeRedactedJson } from "./redaction.ts";
import type { MpDriver, VerifiedReconcileWaveResult } from "./runtimeAndDrivers.ts";
import {
  ADDITIONAL_TEST_CARDS,
  TARGET_TEST_BANK_NAME,
  TARGET_TEST_CARD_NO,
  isRecord,
  type StepRecord,
} from "./types.ts";

const RETURN_TRACKING_NO = "SF104RET20260001";
const RETURN_WEAVER_CARD_NO = ADDITIONAL_TEST_CARDS[0];

export interface P1ReturnResaleBranchRuntime {
  key: "control" | "returnResaleBranch";
  externalOrderId: string;
  orderId: string;
  packageId: string;
  fulfillWeaver: SimWeaverSpec;
  reviewId: string;
  bagCode: string;
  trackingNo: string;
  deliverySec: number;
  returnTrackingNo?: string;
  refundId?: string;
  resaleExternalOrderId?: string;
  resaleOrderId?: string;
  resaleCancelledPackageId?: string;
}

export interface P1ReturnResalePostShipContext {
  runId: string;
  outDir: string;
  startClockMs: number;
  adminUrl: string;
  twinOrigin: string;
  cloudOrigin: string;
  adminEgoSpace: string;
  bankCryptoSecret: string;
  allowedOrderIds: string[];
  cloud: IsolatedServerHandle;
  branches: P1ReturnResaleBranchRuntime[];
  extResaleNewId: string;
  mp: MpDriver;
  screenshots: string[];
  mpConsoleRawCaptures: unknown[];
  requiredConsoleMarkers: string[];
  alertWebhook: { url: string; received: Array<{ ts: number; path: string; body: unknown }> };
  setStep: (label: string) => void;
  markPassed: (rec: StepRecord) => void;
  waitMpCacheExpiry: () => Promise<void>;
  touchMpFetch: () => void;
  stagePngInMp: (fileName: string, buf: Buffer) => string;
  cloudInvokeRaw: <T = Record<string, unknown>>(
    action: string,
    payload?: Record<string, unknown>,
    o?: { app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; skipAdminToken?: boolean },
  ) => ReturnType<typeof fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>>;
  cloudInvoke: <T = Record<string, unknown>>(
    action: string,
    payload?: Record<string, unknown>,
    o?: { app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; skipAdminToken?: boolean },
  ) => Promise<T>;
  cloudDevCron: (action: string) => Promise<Record<string, unknown>>;
  wsApi: <T = Record<string, unknown>>(
    method: "GET" | "POST",
    routePath: string,
    body?: Record<string, unknown>,
  ) => ReturnType<typeof fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>>;
  chaosPost: (subpath: string, body?: unknown) => Promise<unknown>;
  chaosState: () => Promise<ChaosState>;
  getCloudNowMs: () => Promise<number>;
  advanceUnifiedClock: (advanceMs: number, label: string) => Promise<{ nowUtcMs: number; offsetMs: number; crons: Record<string, unknown> }>;
  runAdminEgo: <T = Record<string, unknown>>(body: string, timeoutMs?: number) => Promise<T>;
  runVerifiedAdminReconcileWave: (label: string, screenshotName?: string) => Promise<VerifiedReconcileWaveResult>;
  runAdminSyncAll: (shotName: string) => Promise<void>;
}

export interface P1ReturnResalePostShipResult {
  batchId: string;
  seedReturnedFen: number;
  externalSignMs: number;
  reconcileNowMs: number;
  finalReconcile: Record<string, unknown>;
  returnResaleChecks: {
    d7FrozenPayableBeforeStationFen: number;
    duplicateRecordStationCode: string;
    sameOrderResaleRejectedCode: string;
    duplicateCompleteResaleCode: string;
    resaleLookupDedupFlag: boolean;
    postResaleSyncCreatedPackages: number;
    postResaleDispatchCount: number;
    mpStage1PayableYuan: string;
    mpStage2PayableYuan: string;
    adminReturnTrackingSavedToastVerified: boolean;
    adminReturnStationRecordedToastVerified: boolean;
    adminResaleSettledToastVerified: boolean;
    adminOpenAftersaleCountAfterResale: number;
  };
}

function buildActiveParcel(br: P1ReturnResaleBranchRuntime, collectSec: number, signSec: number) {
  const state = signSec > 0
    ? { packageState: 3, packageStateDesc: "已签收", status: "signed", updateTime: signSec }
    : collectSec > 0
      ? { packageState: 1, packageStateDesc: "已揽收", status: "collected", updateTime: collectSec }
      : { packageState: 0, packageStateDesc: "待揽收", status: "wait_collect", updateTime: br.deliverySec };
  return {
    trackNo: br.trackingNo,
    express: "yunda",
    expressName: "韵达快递",
    deliveryTime: br.deliverySec,
    collectTime: collectSec,
    signTime: signSec,
    updateTime: state.updateTime,
    packageState: state.packageState,
    packageStateDesc: state.packageStateDesc,
    online_send_track_status: state.status,
    deliver_goods_status: "deliver_goods_finish",
    buttons: ["view_detail"],
    orderList: [{ shop_order_id: br.externalOrderId, orderId: br.externalOrderId, skuOrderInfoList: [{ sku_order_id: br.externalOrderId, skuOrderId: br.externalOrderId }] }],
    exceptionList: [],
  };
}

function buildStampedTwinAftersale(aftersaleId: string, orderId: string, nowSec: number) {
  const asDoc = makeTwinAftersale({ aftersaleId, orderId, statusCode: 12, statusText: "退款成功", applyAgoSec: 0 });
  asDoc.after_sale_info.apply_time = nowSec;
  asDoc.after_sale_info.update_time = nowSec;
  asDoc.order_info.update_time = nowSec;
  return asDoc;
}

function sumDbWeaverStockAvailableQty(dbFile: string): number {
  let total = 0;
  for (const st of readDbSnapshot(dbFile).collections.weaverStock ?? []) {
    total += Number(st.availableQty ?? 0);
  }
  return total;
}

async function syncOrdersWhenIdle(ctx: P1ReturnResalePostShipContext, label: string) {
  return waitForCondition(async () => {
    const r = await ctx.wsApi<{ orders?: { committedSummary?: { createdPackages?: number } }; createdPackages?: number }>(
      "POST",
      "/api/workstation/sync-orders",
      { pullOnly: true },
    );
    if (!r.ok || !r.json.ok) {
      if (r.rawText.includes("工作站正忙")) return null;
      throw new Error(`${label} failed (HTTP ${r.status}): ${r.rawText}`);
    }
    return r;
  }, { timeoutMs: 30_000, pollMs: 500, label });
}

function readExcessStockQty(dbFile: string): { weaverExcessQty: number; returnStationQty: number; totalQty: number } {
  const doc = (readDbSnapshot(dbFile).collections.config ?? []).find((c) => c._id === "analyticsSnapshot");
  const val = isRecord(doc?.value) ? doc.value : null;
  const ex = isRecord(val?.excessStock) ? val.excessStock : null;
  assert(ex, "Missing config.analyticsSnapshot.value.excessStock");
  return {
    weaverExcessQty: Number(ex.weaverExcessQty),
    returnStationQty: Number(ex.returnStationQty),
    totalQty: Number(ex.totalQty),
  };
}

export async function runP1ReturnResalePostQcSteps(ctx: P1ReturnResalePostShipContext): Promise<P1ReturnResalePostShipResult> {
  const {
    runId, outDir, twinOrigin, cloudOrigin, adminEgoSpace,
    allowedOrderIds, cloud, branches, extResaleNewId, mp, screenshots,
  } = ctx;
  const control = branches[0]!;
  const retBranch = branches[1]!;
  const extControlId = control.externalOrderId;
  const wControl = control.fulfillWeaver;
  const wReturn = retBranch.fulfillWeaver;

  ctx.setStep("4　双单封袋与运营台预约快递");
  const sealPalette: Array<[number, [number, number, number]]> = [
    [32, [195, 85, 115]],
    [34, [85, 155, 55]],
  ];
  for (let idx = 0; idx < branches.length; idx++) {
    const br = branches[idx]!;
    const [sealSz, sealRgb] = sealPalette[idx]!;
    mp.wireWeaver(br.fulfillWeaver.openid, cloudOrigin, true);
    mp.nav("reLaunch", "/pages/work/index", ["--wait", "1"]);
    await mp.waitForData("headWork", (v) => isRecord(v) && v._id === br.packageId && v.status === "awaiting_seal", { timeoutMs: 12_000, label: `${br.key} awaiting_seal` });
    mp.tapRaw('button.v10-cta[data-step="seal"]');
    await mp.waitForRoute("pages/submit/index", 10_000);
    await mp.waitForData("step", (v) => v === "seal", { timeoutMs: 8000, label: `${br.key} seal step` });

    mp.mockWx("scanCode", { errMsg: "scanCode:ok", result: br.bagCode, scanType: "QR_CODE" });
    await mp.tapSlotted(".act-title", 0, `${br.key} scan bag code`);
    await mp.waitForData("bagStickerCode", (v) => v === br.bagCode, { timeoutMs: 8000, label: `${br.key} bag code scanned` });

    const sealBuf = makeSolidPng(sealSz, sealSz, sealRgb);
    const sealMpPath = ctx.stagePngInMp(`p104-${br.key}-seal.png`, sealBuf);
    mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: sealMpPath, size: sealBuf.length, fileType: "image" }] });
    await mp.tapSlotted(".act-title", 1, `${br.key} upload seal photo`);
    await mp.waitForData("sealedPhotoFileId", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { timeoutMs: 10_000, label: `${br.key} seal photo uploaded` });

    mp.tapRaw("button.v10-cta");
    await mp.waitForData("step", (v) => v === "douyin_wait", { timeoutMs: 10_000, label: `${br.key} douyin_wait` });
    ctx.touchMpFetch();
  }

  const snapStep4 = readDbSnapshot(cloud.dbFile);
  let lastSealedAtMs = 0;
  for (const br of branches) {
    const pkg = (snapStep4.collections.orderPackages ?? []).find((p) => p._id === br.packageId);
    assert.equal(pkg?.status, "ready_to_ship");
    assert.equal(pkg?.bagQrCode, br.bagCode);
    lastSealedAtMs = Math.max(lastSealedAtMs, Number(pkg?.updatedAt ?? 0));
  }

  const step4ReadyUi = await ctx.runAdminEgo<{ readyBtnText: string }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    await page.reload();
    await page.waitForFunction(() => !document.body.classList.contains("helper-offline") && Boolean(document.querySelector('button[data-wave="dispatch_all"]')), undefined, { timeout: 20000 });
    await page.waitForTimeout(300);
    const readyBtnText = await page.evaluate(() => document.querySelector('button[data-wave="dispatch_all"]')?.textContent?.trim() || "");
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "11-step04-admin-ready-to-ship.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ readyBtnText }), "utf8");
  `, 60_000);
  screenshots.push("11-step04-admin-ready-to-ship.png");
  assert.equal(step4ReadyUi.readyBtnText, "现在发件（2）", `Expected 现在发件（2）, got "${step4ReadyUi.readyBtnText}"`);

  const sealCst = new Date(lastSealedAtMs + 8 * 3600_000);
  const sealCstMins = sealCst.getUTCHours() * 60 + sealCst.getUTCMinutes();
  const outsideWindow = sealCstMins < 8 * 60 + 30 || sealCstMins > 15 * 60 + 25;
  if (outsideWindow) {
    for (const br of branches) {
      const weaverBtnSel = `button[data-ship-weaver="${br.fulfillWeaver.userId}"]`;
      await ctx.runAdminEgo<{ ok: boolean }>(`
        const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
        const page = task.page("p1");
        const weaverSel = ${JSON.stringify(weaverBtnSel)};
        const preCnt = await page.evaluate(() => performance.getEntriesByType("resource").filter((e) => e.name.includes("/api/workstation/dispatch")).length);
        const isInteractable = (sel) => page.evaluate((s) => {
          const el = document.querySelector(s);
          return Boolean(el && el.getClientRects().length > 0 && !el.closest("details:not([open])") && !el.closest("[hidden]"));
        }, sel);
        if (!(await isInteractable(weaverSel))) {
          await openManualMenu(page);
          const detailsOpen = await page.evaluate(() => Boolean(document.querySelector("#manualMenuPopover details")?.hasAttribute("open")));
          if (!detailsOpen) {
            await page.click("#manualMenuPopover details > summary");
            await page.waitForSelector("#manualMenuPopover details[open] button[data-toggle-weavers]", { timeout: 5000 });
          }
          await page.click('#manualMenuPopover details[open] button[data-toggle-weavers]');
          await page.waitForFunction((s) => {
            const el = document.querySelector(s);
            return Boolean(el && el.getClientRects().length > 0 && !el.closest("details:not([open])") && !el.closest("[hidden]"));
          }, weaverSel, { timeout: 10000 });
        }
        await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
        await page.click(weaverSel);
        await page.waitForTimeout(400);
        const hasConfirm = await page.evaluate(() => Boolean(document.querySelector("#confirmModal[open] #btnCfmOk")));
        if (hasConfirm) await page.click("#confirmModal[open] #btnCfmOk");
        await page.waitForFunction(({ pre, sel }) => {
          const entries = performance.getEntriesByType("resource").filter((e) => e.name.includes("/api/workstation/dispatch"));
          const toastText = document.querySelector("#toastText")?.textContent || "";
          return entries.length > pre && !document.querySelector(sel) && Boolean(document.querySelector("#toast.show")) && toastText.includes("成功 1 人");
        }, { pre: preCnt, sel: weaverSel }, { timeout: 60000 });
        await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "12-step04-admin-dispatched.png"))} });
        fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");
      `, 90_000);
    }
    screenshots.push("12-step04-admin-dispatched.png");
  } else {
    await ctx.runAdminEgo<{ dispatchToast: string }>(`
      const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
      const page = task.page("p1");
      await openManualMenu(page);
      await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
      await page.click('#manualMenuPopover button[data-wave="dispatch_all"]');
      await page.waitForTimeout(400);
      const hasConfirm = await page.evaluate(() => Boolean(document.querySelector("#confirmModal[open] #btnCfmOk")));
      if (hasConfirm) await page.click("#confirmModal[open] #btnCfmOk");
      await page.waitForFunction(() => {
        const t = document.querySelector("#toastText")?.textContent || "";
        return Boolean(document.querySelector("#toast.show")) && t.includes("发件波次完成") && t.includes("回读运单");
      }, undefined, { timeout: 90000 });
      const dispatchToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
      await page.waitForTimeout(400);
      await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "12-step04-admin-dispatched.png"))} });
      fs.writeFileSync(OUT_FILE, JSON.stringify({ dispatchToast }), "utf8");
    `, 120_000);
    screenshots.push("12-step04-admin-dispatched.png");
  }

  for (const br of branches) {
    const card = await waitForCondition(async () => {
      const c = await ctx.cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: br.externalOrderId });
      return c.trackingNo ? c : null;
    }, { timeoutMs: 15_000, pollMs: 300, label: `${br.key} waybill synced` });
    br.trackingNo = card.trackingNo ?? "";
    assert(br.trackingNo);
  }
  const twinParcels = await fetchJson<{ code: number; data?: { list?: Array<{ trackNo: string; deliveryTime: number }> } }>(
    `${twinOrigin}/shopuser/power/getPackageList?page=1&pageSize=100`,
  );
  for (const br of branches) {
    const tp = twinParcels.json.data?.list?.find((p) => p.trackNo === br.trackingNo);
    assert(tp, `${br.key}: missing parcel ${br.trackingNo} in Twin`);
    br.deliverySec = Number(tp.deliveryTime);
  }

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "4　双单封袋与运营台预约快递",
    entryAction: "双单在小程序封袋扫码并在运营台向抖店预约2笔独立运单",
    expected: "2袋码绑定，2笔独立运单回读成功",
    actual: `2笔运单回读成功：${branches.map((b) => `${b.key}=${b.trackingNo}`).join(", ")}`,
    relatedIds: branches.map((b) => `${b.key}:${b.bagCode}/${b.trackingNo}`).join(", "),
    evidence: "11-step04-admin-ready-to-ship.png, 12-step04-admin-dispatched.png",
    verdict: "通过",
  });

  ctx.setStep("5　双单核对面单与揽收入账");
  for (const br of branches) {
    mp.wireWeaver(br.fulfillWeaver.openid, cloudOrigin, true);
    mp.nav("reLaunch", "/pages/work/index", ["--wait", "1"]);
    await mp.waitForData("headWork", (v) => isRecord(v) && v._id === br.packageId && v.status === "ready_to_ship", { timeoutMs: 12_000, label: `${br.key} headWork ready_to_ship` });
    mp.tapRaw('button.v10-cta[data-status="ready_to_ship"]');
    await mp.waitForRoute("pages/submit/index", 10_000);
    await mp.waitForData("boundTrackingNo", (v) => v === br.trackingNo, { timeoutMs: 10_000, label: `${br.key} boundTrackingNo` });
    mp.mockWx("scanCode", { errMsg: "scanCode:ok", result: br.trackingNo, scanType: "BARCODE" });
    mp.tapRaw('button.v10-cta[data-kind="douyin"]');
    await mp.waitForData("labelVerified", (v) => v === true, { timeoutMs: 8000, label: `${br.key} labelVerified` });
    ctx.touchMpFetch();
  }
  mp.shotMp("13-step05-waybill-verified.jpg");

  const nowBeforePickupMs = await ctx.getCloudNowMs();
  const collectSec = Math.ceil(Math.max(nowBeforePickupMs, ...branches.map((b) => b.deliverySec * 1000)) / 1000) + 60;
  await ctx.advanceUnifiedClock(120_000, "advance past courier pickup time");
  await ctx.chaosPost("/__chaos/seed", {
    parcels: branches.map((br) => buildActiveParcel(br, collectSec, 0)),
  });
  const rec5Wave1 = await ctx.runVerifiedAdminReconcileWave("p104-pickup-round1");
  assert(String(rec5Wave1.logisticsAudit.summary ?? "").includes("实揽发货 2 单"), `Expected 实揽发货 2 单, got ${String(rec5Wave1.logisticsAudit.summary)}`);
  const rec5Wave2 = await ctx.runVerifiedAdminReconcileWave("p104-pickup-round2", "13b-step05-pickup-reconciled.png");
  assert(String(rec5Wave2.logisticsAudit.summary ?? "").includes("实揽发货 0 单"), `Expected 实揽发货 0 单, got ${String(rec5Wave2.logisticsAudit.summary)}`);
  for (const br of branches) {
    assert.equal((rec5Wave2.snap.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.status, "shipped");
    const acc = (rec5Wave2.snap.collections.weaverAccounts ?? []).find((a) => a.userId === br.fulfillWeaver.userId);
    assert.equal(Number(acc?.yarnPoolBalanceFen ?? 0), 400);
    assert.equal(Number(acc?.payableBalanceFen ?? 0), 0);
    assertFreightReconciliationDelta({
      externalNetFreightFen: 350,
      shipmentShippingCostFen: Number((rec5Wave2.snap.collections.shipments ?? []).find((s) => s.packageId === br.packageId)?.shippingCostFen ?? 0),
      ledgerEntries: rec5Wave2.snap.collections.ledgerEntries ?? [],
      pkgId: br.packageId,
    });
  }

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "5　双单核对面单与揽收入账",
    entryAction: "双单扫码核对面单后写入抖店揽收并连跑两轮运营台对账",
    expected: "实揽依次2单/0单，双织女毛线各+400分、运费各350分三方一致",
    actual: "双单均 shipped，毛线各+400分、运费各350分三方一致",
    relatedIds: branches.map((b) => `${b.key}:${b.packageId}`).join(", "),
    evidence: "13-step05-waybill-verified.jpg, 13b-step05-pickup-reconciled.png",
    verdict: "通过",
  });

  ctx.setStep("6　零签收对照、外部签收回传与双织女绑卡");
  const unsignCtrl = await ctx.runVerifiedAdminReconcileWave("p104-zero-sign-control");
  assert(String(unsignCtrl.logisticsAudit.summary ?? "").includes("签收 0 单"));
  writeRedactedJson(path.join(outDir, "db-snapshot-step06-unsign-control.json"), unsignCtrl.snap, allowedOrderIds);

  const signSec = collectSec + 3600;
  const externalSignMs = signSec * 1000;
  const nowBeforeSignAdv = await ctx.getCloudNowMs();
  const signAdv = await ctx.advanceUnifiedClock(externalSignMs + 360_000 - nowBeforeSignAdv, "advance to external signTime + 360s");
  await ctx.chaosPost("/__chaos/seed", {
    parcels: branches.map((br) => buildActiveParcel(br, collectSec, signSec)),
  });
  const posSignCtrl = await ctx.runVerifiedAdminReconcileWave("p104-positive-sign", "14a-step06-admin-signed.png");
  assert(String(posSignCtrl.logisticsAudit.summary ?? "").includes("签收 2 单"));
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapStep6 = readDbSnapshot(cloud.dbFile);
  let settleEligibleAtMs = 0;
  for (const br of branches) {
    const pkg = (snapStep6.collections.orderPackages ?? []).find((p) => p._id === br.packageId);
    assert.equal(pkg?.status, "signed");
    assert.equal(pkg?.signedAt, externalSignMs);
    settleEligibleAtMs = Number(pkg?.settleEligibleAt ?? 0);
    assert.equal(settleEligibleAtMs, externalSignMs + 7 * 86_400_000);
  }

  for (const [w, cardNo] of [[wControl, TARGET_TEST_CARD_NO], [wReturn, RETURN_WEAVER_CARD_NO]] as const) {
    mp.wireWeaver(w.openid, cloudOrigin, true);
    mp.nav("reLaunch", "/pages/income/index", ["--wait", "1"]);
    await mp.waitForData("", (d) => isRecord(d) && d.payableYuan === "0.00" && d.pendingConfirmYuan === "28.00", { timeoutMs: 12_000, label: `${w.userId} income pending 28.00` });
    await mp.tapSlotted(".bank-sub", 0, `${w.userId} bind bank card`);
    await mp.waitForRoute("pages/bank-card/index", 8000);
    await sleep(250);
    mp.inputFormField("realName", w.realName, `${w.userId} realName`);
    mp.inputFormField("bankCardNo", cardNo, `${w.userId} bankCardNo`);
    mp.inputFormField("bankName", TARGET_TEST_BANK_NAME, `${w.userId} bankName`);
    await sleep(200);
    mp.tapRaw("button.v10-cta");
    await mp.waitForRoute("pages/income/index", 10_000);
    await mp.waitForData("cardTail", (v) => v === cardNo.slice(-4), { timeoutMs: 10_000, label: `${w.userId} bound cardTail` });
    ctx.touchMpFetch();
  }
  mp.shotMp("14b-step06-mp-card-bound.jpg");

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "6　零签收对照、外部签收回传与双织女绑卡",
    entryAction: "执行零签收对照后回传双单外部签收时间，双织女在小程序绑卡",
    expected: "零签收0单；正向签收2单且signedAt===externalSignMs；双织女绑卡成功",
    actual: `零签收0单，正向签收2单(signedAt=${formatCstDateTime(externalSignMs)})，双织女绑卡完成`,
    relatedIds: `control:****${TARGET_TEST_CARD_NO.slice(-4)}, return:****${RETURN_WEAVER_CARD_NO.slice(-4)}`,
    evidence: "db-snapshot-step06-unsign-control.json, 14a-step06-admin-signed.png, 14b-step06-mp-card-bound.jpg",
    verdict: "通过",
  });

  ctx.setStep("7　签收后退货登记、退回单号与满7天冻结对照");
  await ctx.advanceUnifiedClock(120_000, "ensure aftersaleRequestedAt > signedAt");
  const retApplySec = Math.floor(Date.now() / 1000);
  await ctx.chaosPost("/__chaos/seed", {
    mode: "merge",
    aftersales: [buildStampedTwinAftersale(`AS_P104_RET_${runId}`, retBranch.externalOrderId, retApplySec)],
  });
  const retSyncRes = await syncOrdersWhenIdle(ctx, "return sync-orders");
  assert(retSyncRes.ok && retSyncRes.json.ok, `return sync-orders failed: ${retSyncRes.rawText}`);
  const retPkgAfterSync = (readDbSnapshot(cloud.dbFile).collections.orderPackages ?? []).find((p) => p._id === retBranch.packageId);
  assert.equal(retPkgAfterSync?.aftersaleState, "signed_return_pending", `Expected signed_return_pending after return sync, got ${String(retPkgAfterSync?.aftersaleState)} (sync=${retSyncRes.rawText})`);

  retBranch.returnTrackingNo = RETURN_TRACKING_NO;
  const trackUi = await ctx.runAdminEgo<{ trackToast: string }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    const pkgId = ${JSON.stringify(retBranch.packageId)};
    const retTrack = ${JSON.stringify(RETURN_TRACKING_NO)};
    await page.reload();
    await page.waitForFunction(() => !document.body.classList.contains("helper-offline") && Boolean(document.querySelector('button[data-tab="settings"]')), undefined, { timeout: 20000 });
    await page.click('button[data-tab="settings"]');
    await page.waitForSelector('button[data-settings-sec="more"]', { timeout: 10000 });
    await page.click('button[data-settings-sec="more"]');
    await page.waitForSelector('button[data-tab="cs"]', { timeout: 10000 });
    await page.click('button[data-tab="cs"]');
    await page.waitForSelector('button[data-cs-mode="aftersales"]', { timeout: 10000 });
    await page.click('button[data-cs-mode="aftersales"]');
    const trackSel = '#asTrack_' + pkgId;
    const saveSel = 'button[data-as-save-track="' + pkgId + '"]';
    await page.waitForSelector(trackSel, { timeout: 10000 });
    await page.fill(trackSel, retTrack);
    const preTrackApi = await page.evaluate(() => performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api")).length);
    await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
    await page.click(saveSel);
    await page.waitForFunction((pre) => {
      const apis = performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api"));
      const t = document.querySelector("#toastText")?.textContent || "";
      return apis.length > pre && Boolean(document.querySelector("#toast.show")) && t.includes("已保存退回单号");
    }, preTrackApi, { timeout: 15000 });
    const trackToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "15a-step07-admin-return-track.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ trackToast }), "utf8");
  `, 90_000);
  screenshots.push("15a-step07-admin-return-track.png");
  const adminReturnTrackingSavedToastVerified = trackUi.trackToast.includes("已保存退回单号");
  assert(adminReturnTrackingSavedToastVerified);

  const nowBefore7d = await ctx.getCloudNowMs();
  await ctx.advanceUnifiedClock(settleEligibleAtMs - 60_000 - nowBefore7d, "advance to settleEligibleAt - 60s");
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapPre7d = readDbSnapshot(cloud.dbFile);
  assert.equal((snapPre7d.collections.orderPackages ?? []).find((p) => p._id === control.packageId)?.status, "signed");
  assert.equal(Number((snapPre7d.collections.weaverAccounts ?? []).find((a) => a.userId === wControl.userId)?.payableBalanceFen ?? 0), 0);
  assert.equal(Number((snapPre7d.collections.weaverAccounts ?? []).find((a) => a.userId === wReturn.userId)?.payableBalanceFen ?? 0), 0);

  await ctx.advanceUnifiedClock(75_000, "cross exact 7-day settleEligibleAt (+15s)");
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapStep07 = readDbSnapshot(cloud.dbFile);
  writeRedactedJson(path.join(outDir, "db-snapshot-step07-signed-return-pending.json"), snapStep07, allowedOrderIds);
  assert.equal((snapStep07.collections.orderPackages ?? []).find((p) => p._id === control.packageId)?.status, "settled_ready");
  assert.equal(Number((snapStep07.collections.weaverAccounts ?? []).find((a) => a.userId === wControl.userId)?.payableBalanceFen ?? 0), 2800);
  assert.equal((snapStep07.collections.ledgerEntries ?? []).filter((e) => e._id === `accrue:${control.packageId}`).length, 1);
  const retPkg07 = (snapStep07.collections.orderPackages ?? []).find((p) => p._id === retBranch.packageId);
  const d7FrozenPayableBeforeStationFen = Number((snapStep07.collections.weaverAccounts ?? []).find((a) => a.userId === wReturn.userId)?.payableBalanceFen ?? 0);
  assert.equal(retPkg07?.status, "signed");
  assert.equal(retPkg07?.aftersaleState, "signed_return_pending");
  assert.equal(d7FrozenPayableBeforeStationFen, 0);
  assert.equal((snapStep07.collections.ledgerEntries ?? []).filter((e) => e._id === `accrue:${retBranch.packageId}`).length, 0);

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "7　签收后退货登记、退回单号与满7天冻结对照",
    entryAction: "签收后注入抖店退货售后并登记退回单号，跨满7天连跑两次日结",
    expected: "对照单满7天计提2800分；退货单保持 signed_return_pending 冻结0计提",
    actual: `对照单 settled_ready(2800分)，退货单冻结(0分)，returnTrackingNo=${RETURN_TRACKING_NO}`,
    relatedIds: `return=${retBranch.packageId}, trk=${RETURN_TRACKING_NO}`,
    evidence: "15a-step07-admin-return-track.png, db-snapshot-step07-signed-return-pending.json",
    verdict: "通过",
  });

  ctx.setStep("8　退货到站先付50%工价(F-3)与防重校验");
  await ctx.advanceUnifiedClock(3_600_000, "advance 1h for station arrival");
  const stationUi = await ctx.runAdminEgo<{ stationToast: string; stationBanner: string }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    const pkgId = ${JSON.stringify(retBranch.packageId)};
    const btnSel = 'button[data-as-return-station="' + pkgId + '"]';
    await page.waitForSelector(btnSel, { timeout: 10000 });
    const preApi = await page.evaluate(() => performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api")).length);
    await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
    await page.click(btnSel);
    await page.waitForFunction((pre) => {
      const apis = performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api"));
      const t = document.querySelector("#toastText")?.textContent || "";
      return apis.length > pre && Boolean(document.querySelector("#toast.show")) && t.includes("已登记到站并预付 50% 工价");
    }, preApi, { timeout: 15000 });
    const stationToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    await page.waitForFunction(() => (document.body?.textContent || "").includes("平台退货站点待重售 (1)"), undefined, { timeout: 10000 });
    const stationBanner = await page.evaluate(() => document.body?.textContent?.includes("平台退货站点待重售 (1)") ? "平台退货站点待重售 (1)" : "");
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "15b-step08-admin-return-station.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ stationToast, stationBanner }), "utf8");
  `, 90_000);
  screenshots.push("15b-step08-admin-return-station.png");
  const adminReturnStationRecordedToastVerified = stationUi.stationToast.includes("已登记到站并预付 50% 工价");
  assert(adminReturnStationRecordedToastVerified && stationUi.stationBanner === "平台退货站点待重售 (1)");

  const retTicketId = `tkt_dy_postship_ref_${retBranch.externalOrderId}`;
  const watchTicketId = `tkt_watch_aftersale_signed_return_pending_${retBranch.packageId}`;
  await ctx.runAdminEgo<{ resolved: boolean }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    const tktBtn = ${JSON.stringify(`button[data-resolve="tkt:${retTicketId}"]`)};
    const watchBtn = ${JSON.stringify(`button[data-resolve="tkt:${watchTicketId}"]`)};
    await page.click('nav.desktop-nav-seg button[data-tab="inbox"]');
    await page.waitForSelector(tktBtn, { timeout: 10000 });
    await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
    await page.click(tktBtn);
    await page.waitForFunction((sel) => !document.querySelector(sel) && Boolean(document.querySelector("#toast.show")), tktBtn, { timeout: 15000 });
    const hasWatch = await page.waitForSelector(watchBtn, { timeout: 3000 }).then(() => true).catch(() => false);
    if (hasWatch) {
      await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
      await page.click(watchBtn);
      await page.waitForFunction((sel) => !document.querySelector(sel) && Boolean(document.querySelector("#toast.show")), watchBtn, { timeout: 15000 });
    }
    fs.writeFileSync(OUT_FILE, JSON.stringify({ resolved: true }), "utf8");
  `, 60_000);

  const rec8 = await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  assert.equal(Array.isArray(rec8.mismatches) ? rec8.mismatches.length : -1, 0);
  const snapStep08 = readDbSnapshot(cloud.dbFile);
  writeRedactedJson(path.join(outDir, "db-snapshot-step08-return-at-station.json"), snapStep08, allowedOrderIds);
  const refStep08 = (snapStep08.collections.refunds ?? []).find((r) => r.packageId === retBranch.packageId);
  assert(refStep08 && typeof refStep08._id === "string", "Missing refund doc after return at station");
  retBranch.refundId = refStep08._id;
  assert.equal(refStep08.returnStationStatus, "received_at_station");
  assert.equal(Number(refStep08.returnAdvanceFen), 1400);
  assert.equal(Number(refStep08.returnBalanceFen), 1400);
  const wQty8 = sumDbWeaverStockAvailableQty(cloud.dbFile);
  assert.deepEqual(readExcessStockQty(cloud.dbFile), { weaverExcessQty: wQty8, returnStationQty: 1, totalQty: wQty8 + 1 });

  const dupStationRes = await ctx.cloudInvokeRaw("admin.recordDouyinReturnAtStation", { packageId: retBranch.packageId });
  const duplicateRecordStationCode = String(dupStationRes.json.code ?? "");
  assert(!dupStationRes.json.ok && duplicateRecordStationCode === "INVALID_STATE_TRANSITION", `Expected INVALID_STATE_TRANSITION, got ${dupStationRes.rawText}`);

  const selfResaleRes = await ctx.cloudInvokeRaw("admin.completeReturnStationResale", {
    refundId: retBranch.refundId,
    resaleOrderId: retBranch.externalOrderId,
  });
  const sameOrderResaleRejectedCode = String(selfResaleRes.json.code ?? "");
  assert(!selfResaleRes.json.ok && sameOrderResaleRejectedCode === "VALIDATION_ERROR", `Expected VALIDATION_ERROR, got ${selfResaleRes.rawText}`);

  await ctx.waitMpCacheExpiry();
  mp.wireWeaver(wReturn.openid, cloudOrigin, true);
  mp.nav("reLaunch", "/pages/income/index", ["--wait", "1"]);
  await mp.waitForData("", (d) => isRecord(d) && d.payableYuan === "14.00" && d.pendingConfirmYuan === "0.00", { timeoutMs: 12_000, label: "wReturn stage1 payableYuan 14.00" });
  const mpStage1PayableYuan = String(mp.getData("payableYuan") ?? "");
  ctx.touchMpFetch();
  mp.shotMp("16a-step08-mp-advance-14.jpg");

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "8　退货到站先付50%工价(F-3)与防重校验",
    entryAction: "运营台点击登记退货到站(50%预付)，结案告警工单，验证二次到站/同单重售拦截与小程序显示14元",
    expected: "refund received_at_station(1400/1400)，站点余货=1，织女应付14.00元，异常调用被拦",
    actual: `refund=${retBranch.refundId} 已到站先付1400分，站点余货1件，小程序¥${mpStage1PayableYuan}`,
    relatedIds: `refund=${retBranch.refundId}, ticket=${retTicketId}`,
    evidence: "15b-step08-admin-return-station.png, 16a-step08-mp-advance-14.jpg, db-snapshot-step08-return-at-station.json",
    verdict: "通过",
  });

  ctx.setStep("9　新买家二售进单、站点余货核销补50%尾款与防重派");
  await ctx.advanceUnifiedClock(3_600_000, "advance 1h for resale order");
  const resaleNowSec = Math.floor((await ctx.getCloudNowMs()) / 1000);
  const resaleTwinOrd = makeTwinOrder({
    orderId: extResaleNewId,
    skuCode: "TZ-SASA-01",
    productId: "3700000001",
    productName: "天真宝宝·sasa 挂件",
    paidFen: 5800,
    qty: 1,
    buyerName: "陈二售",
    city: "苏州市",
  });
  resaleTwinOrd.create_time = resaleNowSec - 300;
  resaleTwinOrd.pay_time = resaleNowSec - 290;
  resaleTwinOrd.update_time = resaleNowSec - 240;
  resaleTwinOrd.exp_ship_time = resaleNowSec + 48 * 3600;
  resaleTwinOrd.order_status_info.dead_line_time = resaleNowSec + 48 * 3600;
  await ctx.chaosPost("/__chaos/seed", { mode: "merge", orders: [resaleTwinOrd] });
  await ctx.runAdminSyncAll("17a-step09-resale-order-synced.png");

  const resaleCard = await waitForCondition(async () => {
    const c = await ctx.cloudInvoke<{ found: boolean; packageId?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: extResaleNewId });
    return c.found && c.packageId ? c : null;
  }, { timeoutMs: 15_000, pollMs: 300, label: "resale order pulled" });
  const snapPreResale = readDbSnapshot(cloud.dbFile);
  const ordResalePre = (snapPreResale.collections.orders ?? []).find((o) => o.externalOrderId === extResaleNewId);
  assert(ordResalePre && typeof ordResalePre._id === "string", "Missing pulled resale order");
  retBranch.resaleExternalOrderId = extResaleNewId;
  retBranch.resaleOrderId = ordResalePre._id;
  retBranch.resaleCancelledPackageId = resaleCard.packageId!;

  const resaleUi = await ctx.runAdminEgo<{ resaleToast: string }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    const refundId = ${JSON.stringify(retBranch.refundId)};
    const resaleExt = ${JSON.stringify(extResaleNewId)};
    await page.reload();
    await page.waitForFunction(() => !document.body.classList.contains("helper-offline") && Boolean(document.querySelector('button[data-tab="settings"]')), undefined, { timeout: 20000 });
    await page.click('button[data-tab="settings"]');
    await page.waitForSelector('button[data-settings-sec="more"]', { timeout: 10000 });
    await page.click('button[data-settings-sec="more"]');
    await page.waitForSelector('button[data-tab="cs"]', { timeout: 10000 });
    await page.click('button[data-tab="cs"]');
    await page.waitForSelector('button[data-cs-mode="aftersales"]', { timeout: 10000 });
    await page.click('button[data-cs-mode="aftersales"]');
    await page.waitForSelector('button[data-tab="finance"]', { timeout: 10000 });
    await page.click('button[data-tab="finance"]');
    const inpSel = '#inpResale_' + refundId;
    const settleSel = 'button[data-resale-settle="' + refundId + '"]';
    await page.waitForSelector(inpSel, { timeout: 10000 });
    await page.waitForTimeout(800);
    await page.waitForSelector(inpSel, { timeout: 10000 });
    await page.fill(inpSel, resaleExt);
    await page.waitForFunction(({ sel, val }) => document.querySelector(sel)?.value === val, { sel: inpSel, val: resaleExt }, { timeout: 5000 });
    const preApi = await page.evaluate(() => performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api")).length);
    await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
    await page.click(settleSel);
    await page.waitForFunction(({ pre, sel }) => {
      const apis = performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api"));
      const t = document.querySelector("#toastText")?.textContent || "";
      if (Boolean(document.querySelector("#toast.show")) && t.includes("请填写")) return true;
      return apis.length > pre && !document.querySelector(sel) && Boolean(document.querySelector("#toast.show")) && t.includes("已完成退货站点重售补尾款");
    }, { pre: preApi, sel: inpSel }, { timeout: 15000 });
    let resaleToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    if (resaleToast.includes("请填写")) {
      await page.waitForSelector(inpSel, { timeout: 10000 });
      await page.fill(inpSel, resaleExt);
      const preApi2 = await page.evaluate(() => performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api")).length);
      await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
      await page.click(settleSel);
      await page.waitForFunction(({ pre, sel }) => {
        const apis = performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api"));
        const t = document.querySelector("#toastText")?.textContent || "";
        return apis.length > pre && !document.querySelector(sel) && Boolean(document.querySelector("#toast.show")) && t.includes("已完成退货站点重售补尾款");
      }, { pre: preApi2, sel: inpSel }, { timeout: 15000 });
      resaleToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    }
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "17c-step09-admin-resale-settled.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ resaleToast }), "utf8");
  `, 90_000);
  screenshots.push("17c-step09-admin-resale-settled.png");
  const adminResaleSettledToastVerified = resaleUi.resaleToast.includes("已完成退货站点重售补尾款");
  assert(adminResaleSettledToastVerified);

  const dupResaleRes = await ctx.cloudInvokeRaw("admin.completeReturnStationResale", {
    refundId: retBranch.refundId,
    resaleOrderId: extResaleNewId,
  });
  const duplicateCompleteResaleCode = String(dupResaleRes.json.code ?? "");
  assert(!dupResaleRes.json.ok && duplicateCompleteResaleCode === "INVALID_STATE_TRANSITION", `Expected INVALID_STATE_TRANSITION, got ${dupResaleRes.rawText}`);

  const dedupLookup = await ctx.cloudInvoke<{ found: boolean; resaleDedup?: boolean }>("admin.lookupOrderFulfillmentCard", { externalOrderId: extResaleNewId });
  const resaleLookupDedupFlag = dedupLookup.found === false && dedupLookup.resaleDedup === true;
  assert(resaleLookupDedupFlag, `Expected {found:false, resaleDedup:true}, got ${JSON.stringify(dedupLookup)}`);

  await ctx.advanceUnifiedClock(16 * 60_000, "pass cooling window for closed resale dup package");
  await ctx.cloudInvoke("admin.manageWeaverStatus", { userId: wReturn.userId, acceptingOrders: true });
  const postSyncRes = await syncOrdersWhenIdle(ctx, "post-resale sync-orders");
  assert(postSyncRes.ok && postSyncRes.json.ok, `post-resale sync-orders failed (HTTP ${postSyncRes.status}): ${postSyncRes.rawText}`);
  const postResaleSyncCreatedPackages = Number(
    postSyncRes.json.data?.orders?.committedSummary?.createdPackages ?? postSyncRes.json.data?.createdPackages ?? 0,
  );
  assert.equal(postResaleSyncCreatedPackages, 0, `Expected 0 createdPackages on re-sync, got ${postResaleSyncCreatedPackages}`);
  const postDispatchTick = await ctx.cloudDevCron("cron.dispatchTick");
  const postResaleDispatchCount = Number(postDispatchTick.dispatchedCount ?? 0);
  assert.equal(postResaleDispatchCount, 0, `Expected 0 dispatchedCount after resale, got ${postResaleDispatchCount}`);
  await ctx.cloudInvoke("admin.manageWeaverStatus", { userId: wReturn.userId, acceptingOrders: false });

  const rec9 = await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  assert.equal(Array.isArray(rec9.mismatches) ? rec9.mismatches.length : -1, 0);
  const wQty9 = sumDbWeaverStockAvailableQty(cloud.dbFile);
  assert.deepEqual(readExcessStockQty(cloud.dbFile), { weaverExcessQty: wQty9, returnStationQty: 0, totalQty: wQty9 });
  const ovAfterResale = await ctx.cloudInvoke<{ aftersaleCases?: unknown[]; returnStationItems?: unknown[]; openTickets?: Array<Record<string, unknown>> }>("admin.overview", {});
  const adminOpenAftersaleCountAfterResale =
    (ovAfterResale.aftersaleCases ?? []).length +
    (ovAfterResale.returnStationItems ?? []).length +
    (ovAfterResale.openTickets ?? []).filter((t) => {
      const tid = String(t._id ?? "");
      return tid.startsWith("tkt_dy_postship_ref_") || (tid.startsWith("tkt_watch_aftersale_") && String(t.relatedId ?? "") === retBranch.packageId);
    }).length;
  assert.equal(adminOpenAftersaleCountAfterResale, 0, `Expected 0 open aftersales/station/tickets, got ${adminOpenAftersaleCountAfterResale}`);

  await ctx.waitMpCacheExpiry();
  mp.wireWeaver(wReturn.openid, cloudOrigin, true);
  mp.nav("reLaunch", "/pages/income/index", ["--wait", "1"]);
  await mp.waitForData("", (d) => isRecord(d) && d.payableYuan === "28.00" && d.pendingConfirmYuan === "0.00", { timeoutMs: 12_000, label: "wReturn stage2 payableYuan 28.00" });
  const mpStage2PayableYuan = String(mp.getData("payableYuan") ?? "");
  ctx.touchMpFetch();
  mp.shotMp("17b-step09-mp-resale-28.jpg");

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "9　新买家二售进单、站点余货核销补50%尾款与防重派",
    entryAction: "注入新买家二售单同步后从售后看板跳转财务页补发尾款，复跑同步与派单验证幂等防重派",
    expected: "refund resold，二售预派单 cancelled_full，resale_dedup 生效，站点余货0，织女应付28.00元",
    actual: `二售单 ${extResaleNewId} 已去重关闭(${retBranch.resaleCancelledPackageId})，尾款+1400分，小程序¥${mpStage2PayableYuan}`,
    relatedIds: `refund=${retBranch.refundId}, resale=${extResaleNewId}`,
    evidence: "17a-step09-resale-order-synced.png, 17c-step09-admin-resale-settled.png, 17b-step09-mp-resale-28.jpg",
    verdict: "通过",
  });

  const settleRes = await runP1ReturnResaleStep10Settle(ctx);

  return {
    batchId: settleRes.batchId,
    seedReturnedFen: settleRes.seedReturnedFen,
    externalSignMs,
    reconcileNowMs: signAdv.nowUtcMs,
    finalReconcile: settleRes.finalReconcile,
    returnResaleChecks: {
      d7FrozenPayableBeforeStationFen,
      duplicateRecordStationCode,
      sameOrderResaleRejectedCode,
      duplicateCompleteResaleCode,
      resaleLookupDedupFlag,
      postResaleSyncCreatedPackages,
      postResaleDispatchCount,
      mpStage1PayableYuan,
      mpStage2PayableYuan,
      adminReturnTrackingSavedToastVerified,
      adminReturnStationRecordedToastVerified,
      adminResaleSettledToastVerified,
      adminOpenAftersaleCountAfterResale,
    },
  };
}
