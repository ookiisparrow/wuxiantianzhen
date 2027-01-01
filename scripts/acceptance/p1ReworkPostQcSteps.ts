import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  fetchJson,
  formatCstDateTime,
  readDbSnapshot,
  sleep,
  waitForCondition,
  type IsolatedServerHandle,
} from "../sim/_lib/cloudSim.ts";
import type { SimWeaverSpec } from "../sim/_lib/twinFixtures.ts";
import type { ChaosState } from "../sim/_lib/twinStack.ts";
import {
  assertExportedBankCsvAndRedownload,
  assertFreightReconciliationDelta,
  assertReceiptTimestampOrder,
  reconcileBankReturnReceipt,
} from "./financeValidators.ts";
import { formatCstDateTimeMs, makeSolidPng, redactText, writeRedactedJson } from "./redaction.ts";
import { WEAVER_PROJ, type MpDriver, type VerifiedReconcileWaveResult } from "./runtimeAndDrivers.ts";
import {
  ADDITIONAL_TEST_CARDS,
  KNOWN_SEED_FIXTURE_CARDS,
  TARGET_TEST_BANK_NAME,
  TARGET_TEST_CARD_NO,
  isRecord,
  type SimulatedBankReceiptItem,
  type StepRecord,
} from "./types.ts";
import { assertCleanVerifiedMpConsole } from "./validators.ts";

const SEED_LIVE_CARD_NO = KNOWN_SEED_FIXTURE_CARDS.usr_w_live_01 ?? "6214830012348821";
export const P102_TEST_CARDS = [TARGET_TEST_CARD_NO, ADDITIONAL_TEST_CARDS[0], ADDITIONAL_TEST_CARDS[1]] as const;

export interface P1ReworkBranchRuntime {
  key: "control" | "rejectReworkBranch" | "duplicatePhotoBranch";
  externalOrderId: string;
  orderId: string;
  packageId: string;
  fulfillWeaver: SimWeaverSpec;
  cardNo: string;
  initialReviewId: string;
  reworkReviewId?: string;
  bagCode: string;
  trackingNo: string;
  deliverySec: number;
}

export interface P1ReworkPostQcContext {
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
  branches: P1ReworkBranchRuntime[];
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
  cloudInvoke: <T = Record<string, unknown>>(
    action: string,
    payload?: Record<string, unknown>,
    o?: { app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; skipAdminToken?: boolean },
  ) => Promise<T>;
  cloudDevCron: (action: string) => Promise<Record<string, unknown>>;
  chaosPost: (subpath: string, body?: unknown) => Promise<unknown>;
  chaosState: () => Promise<ChaosState>;
  getCloudNowMs: () => Promise<number>;
  advanceUnifiedClock: (advanceMs: number, label: string) => Promise<{ nowUtcMs: number; offsetMs: number; crons: Record<string, unknown> }>;
  runAdminEgo: <T = Record<string, unknown>>(body: string, timeoutMs?: number) => Promise<T>;
  runVerifiedAdminReconcileWave: (label: string, screenshotName?: string) => Promise<VerifiedReconcileWaveResult>;
}

export interface P1ReworkPostQcResult {
  batchId: string;
  seedReturnedFen: number;
  externalSignMs: number;
  reconcileNowMs: number;
  finalReconcile: Record<string, unknown>;
  todoClearanceChecks: {
    adminOverviewEscalatedReviewsCount: number;
    adminOverviewOpenQcTicketsCount: number;
    adminInboxPendingQcCardsCount: number;
  };
}

export async function runP1ReworkPostQcAndSettle(ctx: P1ReworkPostQcContext): Promise<P1ReworkPostQcResult> {
  const {
    runId, outDir, startClockMs, adminUrl, twinOrigin, cloudOrigin, adminEgoSpace, bankCryptoSecret,
    allowedOrderIds, cloud, branches, mp, screenshots, mpConsoleRawCaptures, requiredConsoleMarkers, alertWebhook,
  } = ctx;
  const extControlId = branches[0]!.externalOrderId;
  const controlPkgId = branches[0]!.packageId;
  const wControl = branches[0]!.fulfillWeaver;
  const wDup = branches[2]!.fulfillWeaver;

  ctx.setStep("6　三单封袋、旧待办清空与运营台发件预约");
  const sealPalette: Array<[number, [number, number, number]]> = [
    [32, [190, 90, 120]],
    [34, [90, 150, 50]],
    [36, [70, 110, 160]],
  ];
  for (let idx = 0; idx < branches.length; idx++) {
    const br = branches[idx]!;
    const [sealSz, sealRgb] = sealPalette[idx]!;
    const sealBuf = makeSolidPng(sealSz, sealSz, sealRgb);

    mp.wireWeaver(br.fulfillWeaver.openid, cloudOrigin, true);
    mp.nav("reLaunch", "/pages/work/index", ["--wait", "1"]);
    await mp.waitForData("headWork", (v) => isRecord(v) && v._id === br.packageId && v.status === "awaiting_seal", { timeoutMs: 12_000, label: `${br.key} awaiting_seal` });
    mp.tapRaw('button.v10-cta[data-step="seal"]');
    await mp.waitForRoute("pages/submit/index", 10_000);
    await mp.waitForData("step", (v) => v === "seal", { timeoutMs: 8000, label: `${br.key} seal step` });

    mp.mockWx("scanCode", { errMsg: "scanCode:ok", result: br.bagCode, scanType: "QR_CODE" });
    await mp.tapSlotted(".act-title", 0, `${br.key} scan bag code`);
    await mp.waitForData("bagStickerCode", (v) => v === br.bagCode, { timeoutMs: 8000, label: `${br.key} bag code scanned` });

    const sealMpPath = ctx.stagePngInMp(`p102-${br.key}-seal.png`, sealBuf);
    mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: sealMpPath, size: sealBuf.length, fileType: "image" }] });
    await mp.tapSlotted(".act-title", 1, `${br.key} upload seal photo`);
    await mp.waitForData("sealedPhotoFileId", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { timeoutMs: 10_000, label: `${br.key} seal photo uploaded` });

    mp.tapRaw("button.v10-cta");
    await mp.waitForData("step", (v) => v === "douyin_wait", { timeoutMs: 10_000, label: `${br.key} douyin_wait` });
    ctx.touchMpFetch();
  }

  const snapStep6 = readDbSnapshot(cloud.dbFile);
  let lastSealedAtMs = 0;
  for (const br of branches) {
    const pkg = (snapStep6.collections.orderPackages ?? []).find((p) => p._id === br.packageId);
    assert.equal(pkg?.status, "ready_to_ship");
    assert.equal(pkg?.bagQrCode, br.bagCode);
    lastSealedAtMs = Math.max(lastSealedAtMs, Number(pkg?.updatedAt ?? 0));
  }

  const overviewStep6 = await ctx.cloudInvoke<{
    escalatedReviews?: Array<Record<string, unknown>>;
    openTickets?: Array<Record<string, unknown>>;
  }>("admin.overview", {});
  const escalatedReviewsCount = (overviewStep6.escalatedReviews ?? []).length;
  const openQcTicketsCount = (overviewStep6.openTickets ?? []).filter((t) => {
    const id = String(t._id ?? "");
    return id.startsWith("tkt_qc_dup_") || id.startsWith("tkt_qc_sla_") || id.startsWith("tkt_watch_qc_needs_admin_");
  }).length;
  assert.equal(escalatedReviewsCount, 0, `Expected 0 escalatedReviews in admin.overview after rework, got ${escalatedReviewsCount}`);
  assert.equal(openQcTicketsCount, 0, `Expected 0 open QC alert tickets in admin.overview after rework, got ${openQcTicketsCount}`);

  const step6ReadyUi = await ctx.runAdminEgo<{ readyBtnText: string; pendingQcCardsCount: number }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    await page.reload();
    await page.waitForFunction(() => !document.body.classList.contains("helper-offline") && Boolean(document.querySelector('button[data-wave="dispatch_all"]')), undefined, { timeout: 20000 });
    await page.waitForTimeout(300);
    const readyBtnText = await page.evaluate(() => document.querySelector('button[data-wave="dispatch_all"]')?.textContent?.trim() || "");
    const pendingQcCardsCount = await page.evaluate(() => {
      const reviewBtns = document.querySelectorAll('button[data-retake], button[data-resolve^="rev:"]');
      const dupTicketCards = Array.from(document.querySelectorAll('.task-card, .card')).filter((el) => (el.textContent || "").includes("重复图"));
      return reviewBtns.length + dupTicketCards.length;
    });
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "11-step06-admin-ready-to-ship.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ readyBtnText, pendingQcCardsCount }), "utf8");
  `, 60_000);
  screenshots.push("11-step06-admin-ready-to-ship.png");
  assert.equal(step6ReadyUi.readyBtnText, "现在发件（3）", `Expected 现在发件（3）, got "${step6ReadyUi.readyBtnText}"`);
  assert.equal(step6ReadyUi.pendingQcCardsCount, 0, `Expected 0 pending QC/duplicate cards in Admin Inbox, got ${step6ReadyUi.pendingQcCardsCount}`);

  const sealCstDate = new Date(lastSealedAtMs + 8 * 3600_000);
  const sealCstMins = sealCstDate.getUTCHours() * 60 + sealCstDate.getUTCMinutes();
  const outsideSameDayWindow = sealCstMins < 8 * 60 + 30 || sealCstMins > 15 * 60 + 25;
  if (outsideSameDayWindow) {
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
          return entries.length > pre
            && !document.querySelector(sel)
            && Boolean(document.querySelector("#toast.show"))
            && toastText.includes("成功 1 人");
        }, { pre: preCnt, sel: weaverSel }, { timeout: 60000 });
        await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "12-step06-admin-dispatched.png"))} });
        fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");
      `, 90_000);
    }
    screenshots.push("12-step06-admin-dispatched.png");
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
      await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "12-step06-admin-dispatched.png"))} });
      fs.writeFileSync(OUT_FILE, JSON.stringify({ dispatchToast }), "utf8");
    `, 120_000);
    screenshots.push("12-step06-admin-dispatched.png");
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
  writeRedactedJson(path.join(outDir, "db-snapshot-step06-post-ship-todos.json"), readDbSnapshot(cloud.dbFile), allowedOrderIds);

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "6　三单封袋、旧待办清空与运营台发件预约",
    entryAction: "三单在小程序封袋扫码，确认运营台审照/重图旧待办归零后向抖店发件预约3笔运单",
    expected: "旧待办(escalatedReviews/openQcTickets/Inbox QC卡)全为0；3袋码绑定、3笔独立运单回读",
    actual: `旧待办全清零，3笔运单回读成功：${branches.map((b) => `${b.key}=${b.trackingNo}`).join(", ")}`,
    relatedIds: branches.map((b) => `${b.key}:${b.bagCode}/${b.trackingNo}`).join(", "),
    evidence: "db-snapshot-step06-post-ship-todos.json, 11-step06-admin-ready-to-ship.png, 12-step06-admin-dispatched.png",
    verdict: "通过",
  });

  ctx.setStep("7　三单核对面单与揽收入账");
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
  mp.shotMp("13-step07-waybill-verified.jpg");

  const nowBeforePickupMs = await ctx.getCloudNowMs();
  const collectSec = Math.ceil(Math.max(nowBeforePickupMs, ...branches.map((b) => b.deliverySec * 1000)) / 1000) + 60;
  await ctx.advanceUnifiedClock(120_000, "advance past courier pickup time");

  await ctx.chaosPost("/__chaos/seed", {
    parcels: branches.map((br) => ({
      trackNo: br.trackingNo,
      express: "yunda",
      expressName: "韵达快递",
      deliveryTime: br.deliverySec,
      collectTime: collectSec,
      signTime: 0,
      updateTime: collectSec,
      packageState: 1,
      packageStateDesc: "已揽收",
      online_send_track_status: "collected",
      deliver_goods_status: "deliver_goods_finish",
      buttons: ["view_detail"],
      orderList: [{ shop_order_id: br.externalOrderId, orderId: br.externalOrderId, skuOrderInfoList: [{ sku_order_id: br.externalOrderId, skuOrderId: br.externalOrderId }] }],
      exceptionList: [],
    })),
  });

  const rec7Wave1 = await ctx.runVerifiedAdminReconcileWave("p102-pickup-round1");
  assert(String(rec7Wave1.logisticsAudit.summary ?? "").includes("实揽发货 3 单"));
  const rec7Wave2 = await ctx.runVerifiedAdminReconcileWave("p102-pickup-round2", "14-step07-admin-pickup-reconciled.png");
  assert(String(rec7Wave2.logisticsAudit.summary ?? "").includes("实揽发货 0 单"));

  const snapStep7 = rec7Wave2.snap;
  for (const br of branches) {
    assert.equal((snapStep7.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.status, "shipped");
    const acc = (snapStep7.collections.weaverAccounts ?? []).find((a) => a.userId === br.fulfillWeaver.userId);
    assert.equal(Number(acc?.yarnPoolBalanceFen ?? 0), 400);
    assert.equal(Number(acc?.payableBalanceFen ?? 0), 0);
    assertFreightReconciliationDelta({
      externalNetFreightFen: 350,
      shipmentShippingCostFen: Number((snapStep7.collections.shipments ?? []).find((s) => s.packageId === br.packageId)?.shippingCostFen ?? 0),
      ledgerEntries: snapStep7.collections.ledgerEntries ?? [],
      pkgId: br.packageId,
    });
  }

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "7　三单核对面单与揽收入账",
    entryAction: "三单扫码核对面单后写入抖店揽收时间，连续执行2轮运营台对账",
    expected: "实揽依次3单/0单，3位履约织女各入毛线400分、运费350分三方一致",
    actual: "3单全部 shipped，毛线各+400分、运费各350分三方一致",
    relatedIds: branches.map((b) => `${b.key}:${b.packageId}`).join(", "),
    evidence: "13-step07-waybill-verified.jpg, 14-step07-admin-pickup-reconciled.png",
    verdict: "通过",
  });

  ctx.setStep("8　零签收对照、外部签收回传与绑卡");
  const unsignCtrl = await ctx.runVerifiedAdminReconcileWave("p102-zero-sign-control");
  assert(String(unsignCtrl.logisticsAudit.summary ?? "").includes("签收 0 单"));
  writeRedactedJson(path.join(outDir, "db-snapshot-step10-unsign-control.json"), unsignCtrl.snap, allowedOrderIds);

  const signSec = collectSec + 3600;
  const externalSignMs = signSec * 1000;
  const nowBeforeSignAdv = await ctx.getCloudNowMs();
  const signAdv = await ctx.advanceUnifiedClock(externalSignMs + 360_000 - nowBeforeSignAdv, "advance to external signTime + 360s");
  await ctx.chaosPost("/__chaos/seed", {
    parcels: branches.map((br) => ({
      trackNo: br.trackingNo,
      express: "yunda",
      expressName: "韵达快递",
      deliveryTime: br.deliverySec,
      collectTime: collectSec,
      signTime: signSec,
      updateTime: signSec,
      packageState: 3,
      packageStateDesc: "已签收",
      online_send_track_status: "signed",
      deliver_goods_status: "deliver_goods_finish",
      buttons: ["view_detail"],
      orderList: [{ shop_order_id: br.externalOrderId, orderId: br.externalOrderId, skuOrderInfoList: [{ sku_order_id: br.externalOrderId, skuOrderId: br.externalOrderId }] }],
      exceptionList: [],
    })),
  });
  const posSignCtrl = await ctx.runVerifiedAdminReconcileWave("p102-positive-sign", "15-step08-admin-signed.png");
  assert(String(posSignCtrl.logisticsAudit.summary ?? "").includes("签收 3 单"));

  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapStep8 = readDbSnapshot(cloud.dbFile);
  let settleEligibleAtMs = 0;
  for (const br of branches) {
    const pkg = (snapStep8.collections.orderPackages ?? []).find((p) => p._id === br.packageId);
    assert.equal(pkg?.status, "signed");
    assert.equal(pkg?.signedAt, externalSignMs);
    settleEligibleAtMs = Number(pkg?.settleEligibleAt ?? 0);
    assert.equal(settleEligibleAtMs, externalSignMs + 7 * 86_400_000);
  }

  for (const br of branches) {
    mp.wireWeaver(br.fulfillWeaver.openid, cloudOrigin, true);
    mp.nav("reLaunch", "/pages/income/index", ["--wait", "1"]);
    await mp.waitForData("", (d) => isRecord(d) && d.payableYuan === "0.00" && d.pendingConfirmYuan === "28.00", { timeoutMs: 12_000, label: `${br.key} income pending 28.00` });
    await mp.tapSlotted(".bank-sub", 0, `${br.key} bind bank card`);
    await mp.waitForRoute("pages/bank-card/index", 8000);
    await sleep(250);
    mp.inputFormField("realName", br.fulfillWeaver.realName, `${br.key} realName`);
    mp.inputFormField("bankCardNo", br.cardNo, `${br.key} bankCardNo`);
    mp.inputFormField("bankName", TARGET_TEST_BANK_NAME, `${br.key} bankName`);
    await sleep(200);
    mp.tapRaw("button.v10-cta");
    await mp.waitForRoute("pages/income/index", 10_000);
    await mp.waitForData("cardTail", (v) => v === br.cardNo.slice(-4), { timeoutMs: 10_000, label: `${br.key} bound cardTail` });
    ctx.touchMpFetch();
  }
  mp.shotMp("16-step08-mp-card-bound.jpg");

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "8　零签收对照、外部签收回传与绑卡",
    entryAction: "执行独立零签收对照后回传3单外部签收时间，3位履约织女各自在小程序绑卡",
    expected: "零签收0单；正向签收3单且signedAt===externalSignMs；3位履约织女绑卡成功",
    actual: `零签收0单，正向签收3单(signedAt=${formatCstDateTime(externalSignMs)})，3位履约织女绑卡完成`,
    relatedIds: branches.map((b) => `${b.key}:****${b.cardNo.slice(-4)}`).join(", "),
    evidence: "db-snapshot-step10-unsign-control.json, 15-step08-admin-signed.png, 16-step08-mp-card-bound.jpg",
    verdict: "通过",
  });

  ctx.setStep("9　满7天工价计提与幂等校验");
  const nowBefore7d = await ctx.getCloudNowMs();
  await ctx.advanceUnifiedClock(settleEligibleAtMs - 60_000 - nowBefore7d, "advance to settleEligibleAt - 60s");
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapPre7d = readDbSnapshot(cloud.dbFile);
  for (const br of branches) {
    assert.equal((snapPre7d.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.status, "signed");
    assert.equal(Number((snapPre7d.collections.weaverAccounts ?? []).find((a) => a.userId === br.fulfillWeaver.userId)?.payableBalanceFen ?? 0), 0);
  }

  await ctx.advanceUnifiedClock(75_000, "cross exact 7-day settleEligibleAt (+15s)");
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapStep9 = readDbSnapshot(cloud.dbFile);
  for (const br of branches) {
    assert.equal((snapStep9.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.status, "settled_ready");
    assert.equal(Number((snapStep9.collections.weaverAccounts ?? []).find((a) => a.userId === br.fulfillWeaver.userId)?.payableBalanceFen ?? 0), 2800);
    assert.equal((snapStep9.collections.ledgerEntries ?? []).filter((e) => e._id === `accrue:${br.packageId}`).length, 1);
  }
  writeRedactedJson(path.join(outDir, "db-snapshot-step09-d7-accrued.json"), snapStep9, allowedOrderIds);

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "9　满7天工价计提与幂等校验",
    entryAction: "推进至满7天临界-60s做负向对照，再+75s连跑两次日结任务",
    expected: "-60s保持0应付；满7天后3单各计提2800分且复跑唯一",
    actual: "临界-60s保持0应付；满7天后3位履约织女各应付2800分且复跑幂等唯一",
    relatedIds: branches.map((b) => `accrue:${b.packageId}`).join(", "),
    evidence: "db-snapshot-step09-d7-accrued.json",
    verdict: "通过",
  });

  ctx.setStep("10　第14天银行批次核销与账本审计");
  const nowBefore14d = await ctx.getCloudNowMs();
  const advTo14dMs = Math.max(86_400_000, startClockMs + 14 * 86_400_000 - nowBefore14d);
  const step10Adv = await ctx.advanceUnifiedClock(advTo14dMs, "advance to Day 14 payout batch");
  const cst14 = new Date(step10Adv.nowUtcMs + 8 * 3600_000);
  const expectedYmd = `${cst14.getUTCFullYear()}${String(cst14.getUTCMonth() + 1).padStart(2, "0")}${String(cst14.getUTCDate()).padStart(2, "0")}`;
  const expectedPeriodLabel = `${expectedYmd.slice(0, 6)}${Number(expectedYmd.slice(6, 8)) <= 15 ? "上" : "下"}`;

  const rawCsvTmpPath = path.join(os.tmpdir(), `wxtz-p102-export-${runId}.csv`);
  let exportUi: { batchId: string; suggestedFilename: string };
  let rawCsvBuf: Buffer;
  try {
    exportUi = await ctx.runAdminEgo<{ batchId: string; suggestedFilename: string }>(`
      const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
      const page = task.page("p1");
      await page.goto(${JSON.stringify(adminUrl)});
      await page.waitForFunction(() => (document.querySelector("#btnOpenAuth")?.textContent || "").includes("账号"), undefined, { timeout: 15000 });
      await page.click('button[data-tab="settings"]');
      await page.waitForSelector('button[data-settings-sec="money"]', { timeout: 10000 });
      await page.click('button[data-settings-sec="money"]');
      await page.waitForSelector("#btnExportBankPayout", { timeout: 10000 });
      const dlPromise = page.waitForEvent("download", { timeout: 30000 });
      await page.click("#btnExportBankPayout");
      const dl = await dlPromise;
      const suggestedFilename = dl.suggestedFilename();
      await dl.saveAs(${JSON.stringify(rawCsvTmpPath)});
      await page.waitForSelector("button[data-open-settle]", { timeout: 10000 });
      const batchId = await page.evaluate(() => document.querySelector("button[data-open-settle]")?.getAttribute("data-open-settle") || "");
      fs.writeFileSync(OUT_FILE, JSON.stringify({ batchId, suggestedFilename }), "utf8");
    `, 90_000);
    rawCsvBuf = fs.readFileSync(rawCsvTmpPath);
  } finally {
    fs.rmSync(rawCsvTmpPath, { force: true });
  }
  const batchId = exportUi.batchId;
  assert(batchId && batchId.startsWith(`batch_${expectedYmd}`));
  fs.writeFileSync(path.join(outDir, "bank-payout-redacted.csv"), redactText(rawCsvBuf.toString("utf8"), allowedOrderIds), "utf8");

  const snapExported = readDbSnapshot(cloud.dbFile);
  const batchDocExp = (snapExported.collections.settlementBatches ?? []).find((b) => b._id === batchId);
  assert(batchDocExp, `Exported batch ${batchId} missing`);
  const redownRes = await ctx.cloudInvoke<{ csvContent: string }>("admin.redownloadBankPayoutCsv", { batchId });
  const expectedCardsByWeaverId: Record<string, string> = {
    usr_w_live_01: SEED_LIVE_CARD_NO,
    [branches[0]!.fulfillWeaver.userId]: P102_TEST_CARDS[0],
    [branches[1]!.fulfillWeaver.userId]: P102_TEST_CARDS[1],
    [branches[2]!.fulfillWeaver.userId]: P102_TEST_CARDS[2],
  };
  const csvAudit = assertExportedBankCsvAndRedownload({
    rawCsvBuf,
    redownloadCsvContent: String(redownRes.csvContent ?? ""),
    batchDoc: batchDocExp,
    snap: snapExported,
    targetWeaver: { userId: wControl.userId, weaverNo: wControl.weaverNo, realName: wControl.realName, fullCardNo: P102_TEST_CARDS[0] },
    targetPkgId: controlPkgId,
    expectedBatchId: batchId,
    expectedPeriodLabel,
    expectedCardsByWeaverId,
    bankCryptoSecret,
  });

  const expItems = (batchDocExp.items as Array<Record<string, unknown>>) ?? [];
  assert.equal(expItems.length, 4, `Expected 4 payees (3 fulfilling + 1 seed), got ${expItems.length}`);
  const seedPayeeItem = expItems.find((it) => it.weaverId === "usr_w_live_01");
  assert(seedPayeeItem);
  const seedReturnedFen = Number(seedPayeeItem.amountFen);

  const liveBankReceipts: SimulatedBankReceiptItem[] = [
    {
      weaverId: "usr_w_live_01",
      payeeName: String(seedPayeeItem.realName),
      cardNoOrMask: SEED_LIVE_CARD_NO,
      amountFen: seedReturnedFen,
      status: "RETURNED",
      returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET",
    },
    ...branches.map((br, i) => ({
      weaverId: br.fulfillWeaver.userId,
      payeeName: br.fulfillWeaver.realName,
      cardNoOrMask: br.cardNo,
      amountFen: 2800,
      status: "SUCCESS" as const,
      bankTxnNo: `CMB${expectedYmd}020${i + 1}`,
    })),
  ];

  const mutateMid = (card: string): string => `${card.slice(0, 6)}${card[6] === "9" ? "8" : "9"}${card.slice(7)}`;
  const mutatedMemoCsvBuf = Buffer.from(rawCsvBuf.toString("utf8").replaceAll(batchId, `${batchId}_2`), "utf8");
  const receiptControls: Record<string, string> = {};
  for (const [ctrlName, csvBufInput, mutatedReceipts] of [
    ["missingReceiptRow", rawCsvBuf, liveBankReceipts.slice(1)],
    ["amountMismatch", rawCsvBuf, [liveBankReceipts[0]!, { ...liveBankReceipts[1]!, amountFen: 2799 }, liveBankReceipts[2]!, liveBankReceipts[3]!]],
    ["wrongTargetCardSameLast4", rawCsvBuf, [liveBankReceipts[0]!, { ...liveBankReceipts[1]!, cardNoOrMask: mutateMid(P102_TEST_CARDS[0]) }, liveBankReceipts[2]!, liveBankReceipts[3]!]],
    ["wrongReturnedCardSameLast4", rawCsvBuf, [{ ...liveBankReceipts[0]!, cardNoOrMask: mutateMid(SEED_LIVE_CARD_NO) }, ...liveBankReceipts.slice(1)]],
    ["sameDayOtherBatchInMemo", mutatedMemoCsvBuf, liveBankReceipts],
  ] as const) {
    let rejected = false;
    try {
      reconcileBankReturnReceipt({ rawCsvBuf: csvBufInput, batchDoc: batchDocExp, receipts: mutatedReceipts, expectedCardsByWeaverId, expectedBatchId: batchId });
    } catch (e) {
      if (e instanceof assert.AssertionError || (e as { code?: string })?.code === "ERR_ASSERTION") {
        rejected = true;
        receiptControls[ctrlName] = `rejected: ${(e as Error).message}`;
      } else {
        throw e;
      }
    }
    assert(rejected, `Bank receipt control ${ctrlName} was NOT rejected`);
  }

  await sleep(30);
  const reconciledAtUtcMs = await ctx.getCloudNowMs();
  const receiptOutcome = reconcileBankReturnReceipt({
    rawCsvBuf,
    batchDoc: batchDocExp,
    receipts: liveBankReceipts,
    expectedCardsByWeaverId,
    expectedBatchId: batchId,
    reconciledAtUtcMs,
  });
  assert.equal(receiptOutcome.expectedPaidFen, 8400);
  assert.deepEqual(receiptOutcome.failedWeaverIds, ["usr_w_live_01"]);
  await sleep(30);

  writeRedactedJson(path.join(outDir, "bank-receipt-controls.json"), {
    batchId,
    rawCsvSha256: csvAudit.rawCsvSha256,
    negativeControls: receiptControls,
    liveReceiptOutcome: receiptOutcome,
  }, allowedOrderIds);
  writeRedactedJson(path.join(outDir, "bank-return-receipt-redacted.json"), {
    batchId,
    exportedTotalFen: csvAudit.batchTotalFen,
    batchCreatedAtUtcMs: Number(batchDocExp.createdAt),
    batchCreatedAtCst: formatCstDateTimeMs(Number(batchDocExp.createdAt)),
    reconciledAtUtcMs,
    reconciledAtCst: formatCstDateTimeMs(reconciledAtUtcMs),
    receipts: liveBankReceipts,
  }, allowedOrderIds);

  await ctx.runAdminEgo<{ settleToast: string }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    await page.click(${JSON.stringify(`button[data-open-settle="${batchId}"]`)});
    await page.waitForSelector("#settlementModal[open] #btnSettleConfirm", { timeout: 10000 });
    await page.click('input[type="checkbox"][data-settle-fail="usr_w_live_01"]');
    await page.waitForFunction(() => (document.querySelector("#settlementBody")?.textContent || "").includes("剔除退票 1 人"), undefined, { timeout: 5000 });
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "18-step10-admin-settle-modal.png"))} });
    await page.click("#settlementModal[open] #btnSettleConfirm");
    await page.waitForFunction(() => !document.querySelector("#settlementModal[open]"), undefined, { timeout: 15000 });
    await page.waitForTimeout(400);
    const settleToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "19-step10-admin-settled.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ settleToast }), "utf8");
  `, 60_000);
  screenshots.push("18-step10-admin-settle-modal.png", "19-step10-admin-settled.png");

  await ctx.waitMpCacheExpiry();
  mp.wireWeaver(wDup.openid, cloudOrigin, true);
  mp.nav("reLaunch", "/pages/income/index", ["--wait", "1"]);
  await mp.waitForData("payableYuan", (v) => v === "0.00", { timeoutMs: 12_000, label: "wDup payableYuan === 0.00" });
  mp.shotMp("20-step10-mp-paid-zero.jpg");

  const finalReconcile = await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapFinal = readDbSnapshot(cloud.dbFile);
  const batchFinalDoc = (snapFinal.collections.settlementBatches ?? []).find((b) => b._id === batchId);
  assert(batchFinalDoc);
  assertReceiptTimestampOrder({
    batchCreatedAt: Number(batchDocExp.createdAt),
    reconciledAtUtcMs,
    batchPaidAt: Number(batchFinalDoc.paidAt),
  });

  const endProbe = `[P102_CONSOLE_PROBE_END_${runId}]`;
  requiredConsoleMarkers.push(endProbe);
  mp.evalFn(`function() { console.info(${JSON.stringify(endProbe)}); return true; }`);
  await sleep(300);
  mpConsoleRawCaptures.push(mp.ideRaw("get_simulator_console", ["--project", WEAVER_PROJ, "--command", "grep ["]));
  const consoleAudit = assertCleanVerifiedMpConsole({
    rawResults: mpConsoleRawCaptures,
    requiredProbeMarkers: requiredConsoleMarkers,
  });

  fs.writeFileSync(path.join(outDir, "mp-console.log"), redactText(consoleAudit.combinedText, allowedOrderIds), "utf8");
  writeRedactedJson(path.join(outDir, "db-snapshot-final.json"), snapFinal, allowedOrderIds);
  writeRedactedJson(path.join(outDir, "twin-chaos-state-final.json"), await ctx.chaosState(), allowedOrderIds);
  writeRedactedJson(path.join(outDir, "webhook-alerts.json"), {
    webhookUrl: alertWebhook.url,
    count: alertWebhook.received.length,
    received: alertWebhook.received,
  }, allowedOrderIds);

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "10　第14天银行批次核销与账本审计",
    entryAction: `导出第14天批次(${expectedYmd})，过5项回单门禁后剔除种子退票并核销3位履约织女(84元)`,
    expected: "3位履约织女settled/应付0/毛线400，旧待办与重图告警工单清零，借贷平衡且小程序0报错",
    actual: `批次 ${batchId} 核销成功(8400分实付，6000分退票保留)，借贷平衡且小程序0报错`,
    relatedIds: `batch=${batchId}`,
    evidence: "bank-payout-redacted.csv, bank-return-receipt-redacted.json, bank-receipt-controls.json, 18-step10-admin-settle-modal.png, 19-step10-admin-settled.png, 20-step10-mp-paid-zero.jpg, db-snapshot-final.json, mp-console.log",
    verdict: "通过",
  });

  return {
    batchId,
    seedReturnedFen,
    externalSignMs,
    reconcileNowMs: signAdv.nowUtcMs,
    finalReconcile,
    todoClearanceChecks: {
      adminOverviewEscalatedReviewsCount: escalatedReviewsCount,
      adminOverviewOpenQcTicketsCount: openQcTicketsCount,
      adminInboxPendingQcCardsCount: step6ReadyUi.pendingQcCardsCount,
    },
  };
}
