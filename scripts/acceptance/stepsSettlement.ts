import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatCstDateTime, readDbSnapshot, sleep } from "../sim/_lib/cloudSim.ts";
import {
  assertExportedBankCsvAndRedownload,
  assertFinalSettlementAndLedger,
  assertReceiptTimestampOrder,
  reconcileBankReturnReceipt,
} from "./financeValidators.ts";
import { formatCstDateTimeMs, redactText, writeRedactedJson } from "./redaction.ts";
import { WEAVER_PROJ, type RunnerContext } from "./runtimeAndDrivers.ts";
import {
  KNOWN_SEED_FIXTURE_CARDS,
  TARGET_TEST_BANK_NAME,
  TARGET_TEST_CARD_NO,
  isRecord,
  type SimulatedBankReceiptItem,
} from "./types.ts";
import {
  assertCleanVerifiedMpConsole,
  assertExternalSignBackPropagated,
  assertStep10IndependentZeroSignControl,
} from "./validators.ts";

const SEED_LIVE_CARD_NO = KNOWN_SEED_FIXTURE_CARDS.usr_w_live_01 ?? "6214830012348821";
const TEST_CARD_LAST4 = TARGET_TEST_CARD_NO.slice(-4);

export async function runSteps10To12(ctx: RunnerContext): Promise<void> {
  const { mp, w1, extOrderId, outDir, adminEgoSpace, adminUrl, runId } = ctx;

  ctx.setStep("10　签收");
  const unsignCtrl = await ctx.runVerifiedAdminReconcileWave("step10-zero-sign-control");
  assert(
    String(unsignCtrl.logisticsAudit.summary ?? "").includes("实揽发货 0 单") &&
      String(unsignCtrl.logisticsAudit.summary ?? "").includes("签收 0 单"),
  );
  const pkgPreSignCtrl = (unsignCtrl.snap.collections.orderPackages ?? []).find((p) => p._id === ctx.pkgId);
  const shipPreSignCtrl = (unsignCtrl.snap.collections.shipments ?? []).find((s) => s.packageId === ctx.pkgId);
  assert.equal(pkgPreSignCtrl?.status, "shipped");
  assert.equal(pkgPreSignCtrl?.signedAt, undefined);
  assert.equal(shipPreSignCtrl?.status, "in_transit");

  writeRedactedJson(path.join(outDir, "db-snapshot-step10-unsign-control.json"), unsignCtrl.snap, extOrderId);
  writeRedactedJson(path.join(outDir, "step10-unsign-control.json"), {
    externalOrderId: extOrderId,
    packageId: ctx.pkgId,
    preAuditLen: unsignCtrl.preAuditLen,
    postAuditLen: unsignCtrl.postAuditLen,
    preTwinAuditLen: unsignCtrl.preTwinAuditLen,
    postTwinAuditLen: unsignCtrl.postTwinAuditLen,
    workstationReconcileResponse: unsignCtrl.wsBody,
    logisticsAudit: unsignCtrl.logisticsAudit,
    billAudit: unsignCtrl.billAudit,
    packageState: { status: pkgPreSignCtrl?.status, signedAt: pkgPreSignCtrl?.signedAt ?? null },
    shipmentState: { status: shipPreSignCtrl?.status, trackingNo: shipPreSignCtrl?.trackingNo },
  }, extOrderId);

  ctx.signSec = ctx.collectSec + 3600;
  const externalSignMs = ctx.signSec * 1000;
  const nowBeforeSignAdv = await ctx.getCloudNowMs();
  const advToSignPlus360s = externalSignMs + 360_000 - nowBeforeSignAdv;
  assert(advToSignPlus360s > 0, `Expected positive advance to external signTime + 360s, got ${advToSignPlus360s}`);
  const signAdv = await ctx.advanceUnifiedClock(advToSignPlus360s, "advance to exact external signTime + 360s");
  await ctx.chaosPost("/__chaos/seed", {
    parcels: [{
      trackNo: ctx.bookedTrackingNo,
      express: "yunda",
      expressName: "韵达快递",
      deliveryTime: ctx.bookedDeliverySec,
      collectTime: ctx.collectSec,
      signTime: ctx.signSec,
      updateTime: ctx.signSec,
      packageState: 3,
      packageStateDesc: "已签收",
      online_send_track_status: "signed",
      deliver_goods_status: "deliver_goods_finish",
      buttons: ["view_detail"],
      orderList: [{ shop_order_id: extOrderId, orderId: extOrderId, skuOrderInfoList: [{ sku_order_id: extOrderId, skuOrderId: extOrderId }] }],
      exceptionList: [],
    }],
  });

  const posSignCtrl = await ctx.runVerifiedAdminReconcileWave("step10-positive-external-sign");
  assert(String(posSignCtrl.logisticsAudit.summary ?? "").includes("签收 1 单"));

  const step10CsvViewUi = await ctx.runAdminEgo<{ hasManualSignBtn: boolean }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    await openManualMenu(page);
    await page.click('#manualMenuPopover button[data-tab="csv"]');
    await page.waitForTimeout(500);
    const hasManualSignBtn = await page.evaluate((pid) => Boolean(document.querySelector(\`button[data-confirm-signed="\${pid}"]\`)), ${JSON.stringify(ctx.pkgId)});
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "15-step10-admin-signed.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ hasManualSignBtn }), "utf8");
  `, 60_000);
  ctx.screenshots.push("15-step10-admin-signed.png");
  assert.equal(step10CsvViewUi.hasManualSignBtn, false);

  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapStep10 = readDbSnapshot(ctx.cloud.dbFile);
  const pkgStep10 = (snapStep10.collections.orderPackages ?? []).find((p) => p._id === ctx.pkgId);
  const shipStep10 = (snapStep10.collections.shipments ?? []).find((s) => s.packageId === ctx.pkgId);
  const orderStep10 = (snapStep10.collections.orders ?? []).find((o) => o._id === ctx.targetOrderId);
  const accStep10Pre = (snapStep10.collections.weaverAccounts ?? []).find((a) => a.userId === w1.userId);
  assertStep10IndependentZeroSignControl({
    step9AuditLen: ctx.step9AuditLen,
    finalAuditLog: snapStep10.collections.auditLog ?? [],
    unsignControlPkg: pkgPreSignCtrl,
    unsignControlShip: shipPreSignCtrl,
  });
  assertExternalSignBackPropagated({
    pkgDoc: pkgStep10,
    shipDoc: shipStep10,
    orderDoc: orderStep10,
    auditLog: snapStep10.collections.auditLog ?? [],
    externalSignMs,
    reconcileNowMs: signAdv.nowUtcMs,
    pkgId: ctx.pkgId,
  });
  const signedAtMs = Number(pkgStep10?.signedAt ?? 0);
  const settleEligibleAtMs = Number(pkgStep10?.settleEligibleAt ?? 0);
  assert.equal(Number(accStep10Pre?.payableBalanceFen ?? 0), 0);
  assert(!(snapStep10.collections.ledgerEntries ?? []).some((e) => e._id === `accrue:${ctx.pkgId}`));

  await ctx.waitMpCacheExpiry();
  mp.nav("switchTab", "/pages/income/index", ["--wait", "1"]);
  await mp.waitForRoute("pages/income/index", 8000);
  const incBeforeBind = await mp.waitForData<Record<string, unknown>>(
    "",
    (d) => isRecord(d) && d.payableYuan === "0.00" && d.pendingConfirmYuan === "28.00",
    { timeoutMs: 10_000, label: "income pendingConfirmYuan=28.00" },
  );
  assert.equal(incBeforeBind.hasBankCard, false);

  await mp.tapSlotted(".bank-sub", 0, "income bind bank card strip");
  await mp.waitForRoute("pages/bank-card/index", 8000);
  await sleep(300);
  mp.inputFormField("realName", w1.realName, "bank-card realName");
  mp.inputFormField("bankCardNo", TARGET_TEST_CARD_NO, "bank-card bankCardNo");
  mp.inputFormField("bankName", TARGET_TEST_BANK_NAME, "bank-card bankName");
  await sleep(250);
  mp.tapRaw("button.v10-cta");
  await mp.waitForRoute("pages/income/index", 10_000);
  await mp.waitForData("cardTail", (v) => v === TEST_CARD_LAST4, { timeoutMs: 10_000, label: "income bound cardTail" });
  assert.equal(mp.getData("hasBankCard"), true);
  ctx.touchMpFetch();
  mp.shotMp("16-step10-mp-card-bound.jpg");

  const w1AfterCard = (readDbSnapshot(ctx.cloud.dbFile).collections.users ?? []).find((u) => u._id === w1.userId);
  assert.equal(w1AfterCard?.bankCardLast4, TEST_CARD_LAST4);
  assert(typeof w1AfterCard?.bankCardEncrypted === "string" && w1AfterCard.bankCardEncrypted.length > 10);

  ctx.step10Summary = {
    preAuditLen: unsignCtrl.preAuditLen,
    postAuditLen: unsignCtrl.postAuditLen,
    logisticsAuditSummary: unsignCtrl.logisticsAudit.summary,
    positiveLogisticsAuditSummary: posSignCtrl.logisticsAudit.summary,
  };

  ctx.markPassed({
    externalOrderId: extOrderId,
    step: "10　签收",
    entryAction: "先在 signTime=0 下跑独立对账；再推进统一时钟至 signTime+360s 写入外部 signTime 回传入云；织女绑卡",
    expected: "独立零签收对照通过；正向回传 pkg.signedAt===externalSignMs 且零 confirmPackageSigned；未到期应付 0；绑卡成功",
    actual: `零签收对照完成(auditLog ${unsignCtrl.preAuditLen}->${unsignCtrl.postAuditLen})；正向签收 1 单后 pkg.signedAt=${formatCstDateTime(signedAtMs)}；绑尾号 ${TEST_CARD_LAST4}`,
    relatedIds: `pkg=${ctx.pkgId}, weaver=${w1.userId}, card=****${TEST_CARD_LAST4}`,
    evidence: `step10-unsign-control.json, db-snapshot-step10-unsign-control.json, 15-step10-admin-signed.png, 16-step10-mp-card-bound.jpg, externalSignMs=${signedAtMs}`,
    verdict: "通过",
  });

  ctx.setStep("11　计提");
  const nowBefore7d = await ctx.getCloudNowMs();
  const advToJustBefore7d = settleEligibleAtMs - 60_000 - nowBefore7d;
  assert(advToJustBefore7d > 0);
  await ctx.advanceUnifiedClock(advToJustBefore7d, "advance to settleEligibleAt - 60s (boundary negative control)");
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapBefore7d = readDbSnapshot(ctx.cloud.dbFile);
  assert.equal((snapBefore7d.collections.orderPackages ?? []).find((p) => p._id === ctx.pkgId)?.status, "signed");
  assert.equal(Number((snapBefore7d.collections.weaverAccounts ?? []).find((a) => a.userId === w1.userId)?.payableBalanceFen ?? 0), 0);
  assert(!(snapBefore7d.collections.ledgerEntries ?? []).some((e) => e._id === `accrue:${ctx.pkgId}`));

  const step11Advance = await ctx.advanceUnifiedClock(75_000, "cross exact 7-day settleEligibleAt (+15s)");
  const step11Cron1 = await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const step11Cron2 = await ctx.cloudDevCron("cron.dailySettleAndReconcile");

  const snapStep11 = readDbSnapshot(ctx.cloud.dbFile);
  const pkgStep11 = (snapStep11.collections.orderPackages ?? []).find((p) => p._id === ctx.pkgId);
  const accStep11 = (snapStep11.collections.weaverAccounts ?? []).find((a) => a.userId === w1.userId);
  const accrueEntries = (snapStep11.collections.ledgerEntries ?? []).filter((e) => e._id === `accrue:${ctx.pkgId}` || (e.eventType === "craft_accrue" && e.bizId === ctx.pkgId));
  assert.equal(pkgStep11?.status, "settled_ready");
  assert.equal(Number(accStep11?.payableBalanceFen ?? 0), 2800);
  assert.equal(Number(accStep11?.yarnPoolBalanceFen ?? 0), 400);
  assert.equal(accrueEntries.length, 1);

  await ctx.waitMpCacheExpiry();
  mp.nav("switchTab", "/pages/work/index", ["--wait", "1"]);
  mp.nav("switchTab", "/pages/income/index", ["--wait", "1"]);
  const payableBeforePayout = await mp.waitForData<string>("payableYuan", (v) => v === "28.00", { timeoutMs: 10_000, label: "w1 income payableYuan === 28.00" });
  ctx.touchMpFetch();
  mp.shotMp("17-step11-mp-payable-28.jpg");

  ctx.markPassed({
    externalOrderId: extOrderId,
    step: "11　计提",
    entryAction: "先推进至 settleEligibleAt - 60s 跑日结做临界对照，再推进 +75s 连续两次执行 cron.dailySettleAndReconcile",
    expected: "满 7 天前保持 signed/0 元；满 7 天后 settled_ready、应付 28 元、毛线 4 元、复跑唯一",
    actual: `临界 -60s 保持 signed/0 分；越过 7 天(${formatCstDateTime(step11Advance.nowUtcMs)} CST)后 settled_ready、应付 ¥${payableBeforePayout}、毛线 400 分，accrue 唯一`,
    relatedIds: `pkg=${ctx.pkgId}, ledger=accrue:${ctx.pkgId}`,
    evidence: `17-step11-mp-payable-28.jpg, cron1=${JSON.stringify(step11Cron1)}, cron2=${JSON.stringify(step11Cron2)}`,
    verdict: "通过",
  });

  ctx.setStep("12　核销");
  const nowBefore14d = await ctx.getCloudNowMs();
  const targetDay14Ms = ctx.startClockMs + 14 * 86_400_000;
  const advTo14dMs = Math.max(86_400_000, targetDay14Ms - nowBefore14d);
  const step12Advance = await ctx.advanceUnifiedClock(advTo14dMs, "advance to Day 14 semi-monthly payout batch");
  const cst14 = new Date(step12Advance.nowUtcMs + 8 * 3600_000);
  const expectedYmd = `${cst14.getUTCFullYear()}${String(cst14.getUTCMonth() + 1).padStart(2, "0")}${String(cst14.getUTCDate()).padStart(2, "0")}`;
  const expectedPeriodLabel = `${expectedYmd.slice(0, 6)}${Number(expectedYmd.slice(6, 8)) <= 15 ? "上" : "下"}`;

  const rawCsvTmpPath = path.join(os.tmpdir(), `wxtz-so-v2-first-export-${runId}.csv`);
  let exportUi: { batchId: string; suggestedFilename: string; exportToast: string };
  let rawCsvBuf: Buffer;
  try {
    exportUi = await ctx.runAdminEgo<{ batchId: string; suggestedFilename: string; exportToast: string }>(`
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
      const exportToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
      fs.writeFileSync(OUT_FILE, JSON.stringify({ batchId, suggestedFilename, exportToast }), "utf8");
    `, 90_000);
    rawCsvBuf = fs.readFileSync(rawCsvTmpPath);
  } finally {
    fs.rmSync(rawCsvTmpPath, { force: true });
  }
  ctx.batchId = exportUi.batchId;
  assert(ctx.batchId && ctx.batchId.startsWith(`batch_${expectedYmd}`));
  fs.writeFileSync(path.join(outDir, "bank-payout-redacted.csv"), redactText(rawCsvBuf.toString("utf8"), extOrderId), "utf8");

  const snapExported = readDbSnapshot(ctx.cloud.dbFile);
  const batchDocExp = (snapExported.collections.settlementBatches ?? []).find((b) => b._id === ctx.batchId);
  assert(batchDocExp, `Exported batch ${ctx.batchId} missing`);
  const redownRes = await ctx.cloudInvoke<{ csvContent: string }>("admin.redownloadBankPayoutCsv", { batchId: ctx.batchId });
  const expectedCardsByWeaverId: Record<string, string> = {
    [w1.userId]: TARGET_TEST_CARD_NO,
    usr_w_live_01: SEED_LIVE_CARD_NO,
  };
  const csvAudit = assertExportedBankCsvAndRedownload({
    rawCsvBuf,
    redownloadCsvContent: String(redownRes.csvContent ?? ""),
    batchDoc: batchDocExp,
    snap: snapExported,
    targetWeaver: { userId: w1.userId, weaverNo: w1.weaverNo, realName: w1.realName, fullCardNo: TARGET_TEST_CARD_NO },
    targetPkgId: ctx.pkgId,
    expectedBatchId: ctx.batchId,
    expectedPeriodLabel,
    expectedCardsByWeaverId,
    bankCryptoSecret: `wxtz-${runId}-bank-key-2026-min32chars`,
  });

  const expItems = (batchDocExp.items as Array<Record<string, unknown>>) ?? [];
  const seedPayeeItem = expItems.find((it) => it.weaverId !== w1.userId);
  assert(seedPayeeItem && seedPayeeItem.weaverId === "usr_w_live_01");
  ctx.seedReturnedFen = Number(seedPayeeItem.amountFen);
  ctx.bankTxnNo = `CMB${expectedYmd}0001`;

  const liveBankReceipts: SimulatedBankReceiptItem[] = [
    {
      weaverId: String(seedPayeeItem.weaverId),
      payeeName: String(seedPayeeItem.realName),
      cardNoOrMask: SEED_LIVE_CARD_NO,
      amountFen: ctx.seedReturnedFen,
      status: "RETURNED",
      returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET",
    },
    {
      weaverId: w1.userId,
      payeeName: w1.realName,
      cardNoOrMask: TARGET_TEST_CARD_NO,
      amountFen: 2800,
      status: "SUCCESS",
      bankTxnNo: ctx.bankTxnNo,
    },
  ];

  const mutateMid = (card: string): string => `${card.slice(0, 6)}${card[6] === "9" ? "8" : "9"}${card.slice(7)}`;
  const mutatedMemoCsvBuf = Buffer.from(rawCsvBuf.toString("utf8").replaceAll(ctx.batchId, `${ctx.batchId}_2`), "utf8");
  const receiptControls: Record<string, string> = {};
  for (const [ctrlName, csvBufInput, mutatedReceipts] of [
    ["missingReceiptRow", rawCsvBuf, [liveBankReceipts[1]!]],
    ["amountMismatch", rawCsvBuf, [liveBankReceipts[0]!, { ...liveBankReceipts[1]!, amountFen: 2799 }]],
    ["wrongTargetCardSameLast4", rawCsvBuf, [liveBankReceipts[0]!, { ...liveBankReceipts[1]!, cardNoOrMask: mutateMid(TARGET_TEST_CARD_NO) }]],
    ["wrongReturnedCardSameLast4", rawCsvBuf, [{ ...liveBankReceipts[0]!, cardNoOrMask: mutateMid(SEED_LIVE_CARD_NO) }, liveBankReceipts[1]!]],
    ["sameDayOtherBatchInMemo", mutatedMemoCsvBuf, liveBankReceipts],
  ] as const) {
    let rejected = false;
    try {
      reconcileBankReturnReceipt({
        rawCsvBuf: csvBufInput,
        batchDoc: batchDocExp,
        receipts: mutatedReceipts,
        expectedCardsByWeaverId,
        expectedBatchId: ctx.batchId,
      });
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
    expectedBatchId: ctx.batchId,
    reconciledAtUtcMs,
  });
  assert.equal(receiptOutcome.expectedPaidFen, 2800);
  assert.deepEqual(receiptOutcome.failedWeaverIds, ["usr_w_live_01"]);
  assert(reconciledAtUtcMs > Number(batchDocExp.createdAt));
  await sleep(30);

  ctx.bankReceiptSummary = { rawCsvSha256: csvAudit.rawCsvSha256, negativeControls: receiptControls, liveReceiptOutcome: receiptOutcome };
  writeRedactedJson(path.join(outDir, "bank-receipt-controls.json"), {
    batchId: ctx.batchId,
    rawCsvSha256: csvAudit.rawCsvSha256,
    negativeControls: receiptControls,
    liveReceiptOutcome: receiptOutcome,
  }, extOrderId);
  writeRedactedJson(path.join(outDir, "bank-return-receipt-redacted.json"), {
    batchId: ctx.batchId,
    exportedTotalFen: csvAudit.batchTotalFen,
    batchCreatedAtUtcMs: Number(batchDocExp.createdAt),
    batchCreatedAtCst: formatCstDateTimeMs(Number(batchDocExp.createdAt)),
    reconciledAtUtcMs,
    reconciledAtCst: formatCstDateTimeMs(reconciledAtUtcMs),
    receipts: liveBankReceipts,
  }, extOrderId);

  const settleUi = await ctx.runAdminEgo<{ modalTextAfterCheck: string; confirmBtnText: string; settleToast: string }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    await page.click(${JSON.stringify(`button[data-open-settle="${ctx.batchId}"]`)});
    await page.waitForSelector("#settlementModal[open] #btnSettleConfirm", { timeout: 10000 });
    await page.click('input[type="checkbox"][data-settle-fail="usr_w_live_01"]');
    await page.waitForFunction(() => (document.querySelector("#settlementBody")?.textContent || "").includes("剔除退票 1 人"), undefined, { timeout: 5000 });
    const modalTextAfterCheck = await page.evaluate(() => document.querySelector("#settlementBody")?.textContent?.trim() || "");
    const confirmBtnText = await page.evaluate(() => document.querySelector("#btnSettleConfirm")?.textContent?.trim() || "");
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "18-step12-admin-settle-modal.png"))} });
    await page.click("#settlementModal[open] #btnSettleConfirm");
    await page.waitForFunction(() => !document.querySelector("#settlementModal[open]"), undefined, { timeout: 15000 });
    await page.waitForTimeout(400);
    const settleToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "19-step12-admin-settled.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ modalTextAfterCheck, confirmBtnText, settleToast }), "utf8");
  `, 60_000);
  ctx.screenshots.push("18-step12-admin-settle-modal.png", "19-step12-admin-settled.png");
  assert(settleUi.modalTextAfterCheck.includes("¥28.00") && settleUi.modalTextAfterCheck.includes("剔除退票 1 人"));
  assert(settleUi.confirmBtnText.includes("¥28.00"));
  assert(settleUi.settleToast.includes("已核销"));

  await ctx.waitMpCacheExpiry();
  mp.nav("switchTab", "/pages/work/index", ["--wait", "1"]);
  mp.nav("switchTab", "/pages/income/index", ["--wait", "1"]);
  const payableAfterPayout = await mp.waitForData<string>("payableYuan", (v) => v === "0.00", { timeoutMs: 10_000, label: "w1 payableYuan === 0.00" });
  ctx.touchMpFetch();
  mp.shotMp("20-step12-mp-paid-zero.jpg");

  const finalReconcile = await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapFinal = readDbSnapshot(ctx.cloud.dbFile);
  const batchFinalDoc = (snapFinal.collections.settlementBatches ?? []).find((b) => b._id === ctx.batchId);
  assert(batchFinalDoc, `Final batch ${ctx.batchId} missing`);
  assertReceiptTimestampOrder({
    batchCreatedAt: Number(batchDocExp.createdAt),
    reconciledAtUtcMs,
    batchPaidAt: Number(batchFinalDoc.paidAt),
  });
  assertStep10IndependentZeroSignControl({
    step9AuditLen: ctx.step9AuditLen,
    finalAuditLog: snapFinal.collections.auditLog ?? [],
    unsignControlPkg: pkgPreSignCtrl,
    unsignControlShip: shipPreSignCtrl,
  });
  const finalAudit = assertFinalSettlementAndLedger({
    snapFinal,
    cloudDbFile: ctx.cloud.dbFile,
    finalReconcileResp: finalReconcile,
    batchId: ctx.batchId,
    pkgId: ctx.pkgId,
    targetWeaverId: w1.userId,
    returnedWeaverId: "usr_w_live_01",
    expectedReturnedPayableFen: ctx.seedReturnedFen,
  });
  const wsHbDoc = (snapFinal.collections.config ?? []).find((c) => c._id === "workstationHeartbeat");
  assert.notEqual(wsHbDoc?.alertDeliveryFailed, true);

  const endProbe = `[SO_CONSOLE_PROBE_END_${runId}]`;
  ctx.requiredConsoleMarkers.push(endProbe);
  mp.evalFn(`function() { console.info(${JSON.stringify(endProbe)}); return true; }`);
  await sleep(300);
  ctx.mpConsoleRawCaptures.push(mp.ideRaw("get_simulator_console", ["--project", WEAVER_PROJ, "--command", "grep ["]));
  const consoleAudit = assertCleanVerifiedMpConsole({
    rawResults: ctx.mpConsoleRawCaptures,
    requiredProbeMarkers: ctx.requiredConsoleMarkers,
  });

  fs.writeFileSync(path.join(outDir, "mp-console.log"), redactText(consoleAudit.combinedText, extOrderId), "utf8");
  writeRedactedJson(path.join(outDir, "db-snapshot-final.json"), snapFinal, extOrderId);
  writeRedactedJson(path.join(outDir, "twin-chaos-state-final.json"), await ctx.chaosState(), extOrderId);
  writeRedactedJson(path.join(outDir, "webhook-alerts.json"), {
    webhookUrl: ctx.alertWebhook.url,
    count: ctx.alertWebhook.received.length,
    received: ctx.alertWebhook.received,
  }, extOrderId);

  ctx.clockSummary = {
    clockSamplingDeltaMs: ctx.clockSamplingDeltaMs,
    offerRemainMin: ctx.checkedRemainMin,
    step6EtaText: ctx.step6EtaText,
    step8EtaText: ctx.step8EtaText,
    externalSignMs: signedAtMs,
    reconcileNowMs: signAdv.nowUtcMs,
    batchCreatedAtMs: Number(batchDocExp.createdAt),
    receiptReconciledAtMs: reconciledAtUtcMs,
    batchPaidAtMs: Number(batchFinalDoc.paidAt),
  };
  ctx.finalLedgerAudit = finalAudit.ledgerAudit;
  ctx.finalDailyReconcile = finalAudit.dailyReconcile;
  ctx.workstationAlertDeliveryFailed = Boolean(wsHbDoc?.alertDeliveryFailed ?? false);

  ctx.markPassed({
    externalOrderId: extOrderId,
    step: "12　核销",
    entryAction: `推进至第 14 天批次日(${expectedYmd})，首次导出并核对全卡号与精确批次附言，过 5 项回单门禁后勾选退票并核销目标单 28 元`,
    expected: "含 BOM 字节一致；整批全卡号与精确附言匹配；5 项门禁全拦；目标单 settled/应付 0/毛线 400/4 笔分录精确匹配；退票人保留余额；借贷平衡且小程序 0 报错",
    actual: `导出 ${exportUi.suggestedFilename}(${csvAudit.dataRows.length} 行)，5 项门禁全拦；勾选退票后目标单 settled、应付 ¥${payableAfterPayout}，借贷平衡(${finalAudit.ledgerAudit.totalDebitFen} 分)，${ctx.requiredConsoleMarkers.length} 枚控制台探针命中且 0 报错`,
    relatedIds: `pkg=${ctx.pkgId}, batch=${ctx.batchId}, bankTxn=${ctx.bankTxnNo}, ledger=payout:${ctx.batchId}:${w1.userId}`,
    evidence: "bank-payout-redacted.csv, bank-return-receipt-redacted.json, bank-receipt-controls.json, 18-step12-admin-settle-modal.png, 19-step12-admin-settled.png, 20-step12-mp-paid-zero.jpg, db-snapshot-final.json, mp-console.log",
    verdict: "通过",
  });
}
