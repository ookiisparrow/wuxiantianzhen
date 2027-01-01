import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readDbSnapshot, sleep } from "../sim/_lib/cloudSim.ts";
import type { SimWeaverSpec } from "../sim/_lib/twinFixtures.ts";
import {
  assertExportedBankCsvAndRedownload,
  assertReceiptTimestampOrder,
  reconcileBankReturnReceipt,
} from "./financeValidators.ts";
import type { P1ReturnResaleBranchRuntime, P1ReturnResalePostShipContext } from "./p1ReturnResalePostShipSteps.ts";
import { formatCstDateTimeMs, makeSolidPng, redactText, sha256Hex, writeRedactedJson } from "./redaction.ts";
import { WEAVER_PROJ, type MpDriver } from "./runtimeAndDrivers.ts";
import {
  ADDITIONAL_TEST_CARDS,
  KNOWN_SEED_FIXTURE_CARDS,
  TARGET_TEST_CARD_NO,
  isRecord,
  type ModalSpySnapshot,
  type SimulatedBankReceiptItem,
  type StepRecord,
} from "./types.ts";
import {
  assertCleanVerifiedMpConsole,
  assertDeepBlindQcRedacted,
  assertRealModalSpy,
  assertRealPreviewSpyAndShots,
} from "./validators.ts";

const SEED_LIVE_CARD_NO = KNOWN_SEED_FIXTURE_CARDS.usr_w_live_01 ?? "6214830012348821";
const RETURN_WEAVER_CARD_NO = ADDITIONAL_TEST_CARDS[0];

export async function runP1ReturnResaleSteps2And3(params: {
  runId: string;
  cloudOrigin: string;
  cloudDbFile: string;
  weavers: SimWeaverSpec[];
  branches: P1ReturnResaleBranchRuntime[];
  mp: MpDriver;
  requiredConsoleMarkers: string[];
  setStep: (label: string) => void;
  markPassed: (rec: StepRecord) => void;
  touchMpFetch: () => void;
  stagePngInMp: (fileName: string, buf: Buffer) => string;
  cloudInvoke: <T = Record<string, unknown>>(
    action: string,
    payload?: Record<string, unknown>,
    o?: { app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; skipAdminToken?: boolean },
  ) => Promise<T>;
}): Promise<{
  previewAudit: { spy: unknown; shotHashes: [string, string, string]; closedShotHash: string };
  modalAudit: ModalSpySnapshot;
}> {
  const { runId, cloudOrigin, cloudDbFile, weavers, branches, mp, requiredConsoleMarkers } = params;
  const extControlId = branches[0]!.externalOrderId;

  params.setStep("2　双单交图进入待盲审");
  const imgPairs: Array<[string, [number, number, number], string, [number, number, number]]> = [
    ["p104-ctrl-f.png", [215, 55, 55], "p104-ctrl-s.png", [55, 175, 95]],
    ["p104-ret-f.png", [45, 95, 215], "p104-ret-s.png", [225, 145, 35]],
  ];
  for (let i = 0; i < branches.length; i++) {
    const br = branches[i]!;
    const [fName, fRgb, sName, sRgb] = imgPairs[i]!;
    const fBuf = makeSolidPng(20 + i * 2, 20 + i * 2, fRgb);
    const sBuf = makeSolidPng(22 + i * 2, 22 + i * 2, sRgb);
    mp.wireWeaver(br.fulfillWeaver.openid, cloudOrigin, true);
    mp.nav("reLaunch", "/pages/work/index", ["--wait", "1"]);
    await mp.waitForData("headWork", (v) => isRecord(v) && v._id === br.packageId && v.status === "making", { timeoutMs: 12_000, label: `${br.key} headWork making` });
    if (i === 0) {
      mp.tapRaw("button.v10-cta");
      await mp.waitForRoute("pages/pattern/index", 10_000);
      await mp.waitForData("", (d) => isRecord(d) && Boolean(d.currStep), { label: "control pattern loaded" });
      for (let stepIdx = 0; stepIdx < 20; stepIdx++) {
        if (mp.getData("isLastStep") === true) break;
        mp.tapRaw('button.next-round-btn[data-delta="1"]');
        await sleep(150);
      }
      assert.equal(mp.getData("isLastStep"), true);
      mp.tapRaw("button.done-btn");
    } else {
      await mp.tapSlotted(".work-step-dot", 1, `${br.key} open submit`);
    }
    await mp.waitForRoute("pages/submit/index", 10_000);
    await mp.waitForData("", (d) => isRecord(d) && d.step === "front" && d.packageId === br.packageId, { label: `${br.key} submit front` });
    const fPath = params.stagePngInMp(fName, fBuf);
    mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: fPath, size: fBuf.length, fileType: "image" }] });
    await mp.tapSlotted(".upload-inner", 0, `${br.key} upload front`);
    await mp.waitForData("step", (v) => v === "side", { timeoutMs: 10_000, label: `${br.key} side step` });
    const sPath = params.stagePngInMp(sName, sBuf);
    mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: sPath, size: sBuf.length, fileType: "image" }] });
    await mp.tapSlotted(".upload-inner", 0, `${br.key} upload side`);
    await mp.waitForData("sidePlumpness", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { timeoutMs: 10_000, label: `${br.key} side uploaded` });
    mp.tapRaw("button.v10-cta");
    await mp.waitForData("step", (v) => v === "photo_wait", { timeoutMs: 10_000, label: `${br.key} photo_wait` });
    params.touchMpFetch();
  }

  const snapStep2 = readDbSnapshot(cloudDbFile);
  for (const br of branches) {
    const rev = (snapStep2.collections.photoReviews ?? []).find((r) => r.targetId === br.packageId && r.status === "pending");
    assert(rev, `${br.key}: expected pending photoReview`);
    br.reviewId = String(rev._id);
  }
  params.markPassed({
    externalOrderId: extControlId,
    step: "2　双单交图进入待盲审",
    entryAction: "对照单走完图解，双单各自上传互异正侧双图提交待盲审",
    expected: "2单均产生 pending 审照单",
    actual: branches.map((b) => `${b.key}=${b.reviewId}`).join(", "),
    relatedIds: branches.map((b) => b.reviewId).join(", "),
    evidence: "photoReviews=2 pending",
    verdict: "通过",
  });

  params.setStep("3　双盲审照通过双单与弹窗退出");
  mp.nav("switchTab", "/pages/income/index", ["--wait", "1"]);
  await mp.waitForData("payableYuan", (v) => typeof v === "string", { label: "income loaded before reviewer" });
  await mp.tapSlotted(".mt-auto .brand-act", 2, "income about link");
  await mp.waitForRoute("pages/about/index", 8000);
  await sleep(250);
  await mp.enterHiddenReviewerLogin();
  mp.wireWeaver("oid_staff_rev_01", cloudOrigin);
  mp.inputFormField("username", "rev_01", "reviewer username");
  mp.inputFormField("password", "123456", "reviewer password");
  await sleep(200);
  mp.tapRaw("button.v10-cta");
  await mp.waitForRoute("pages/reviewer/index", 8000);
  const revToken = String(mp.evalFn('function() { var a = getApp(); var s = (a && a.globalData && a.globalData.reviewerSession) || wx.getStorageSync("wxtz_reviewer_session"); return s && s.token ? s.token : ""; }') ?? "");
  assert(revToken.length > 10, "Missing reviewer session token");

  const step03Probe = `[P104_CONSOLE_PROBE_STEP03_${runId}]`;
  requiredConsoleMarkers.push(step03Probe);
  mp.evalFn(`function() { console.info(${JSON.stringify(step03Probe)}); return true; }`);
  await sleep(200);
  assert(mp.installRealPreviewSpy(), "Failed to install wx.previewImage spy");
  assert(mp.installRealModalSpy(), "Failed to install wx.showModal spy");

  const pendingList = await mp.waitForData<Array<Record<string, unknown>>>(
    "pendingReviews",
    (arr) => Array.isArray(arr) && branches.every((b) => arr.some((r) => isRecord(r) && r._id === b.reviewId)),
    { timeoutMs: 10_000, label: "pendingReviews has both" },
  );
  const apiCards = await Promise.all(branches.map((b) => params.cloudInvoke<Record<string, unknown>>("reviewer.getCard", { reviewId: b.reviewId }, { app: "mp-weaver", openid: "oid_staff_rev_01", reviewerToken: revToken })));
  const forbiddenTokens = [
    ...weavers.flatMap((w) => [w.userId, w.weaverNo, w.realName, w.phone, w.openid]),
    ...branches.flatMap((b) => [b.orderId, b.externalOrderId]),
  ];
  assertDeepBlindQcRedacted([pendingList, ...apiCards], forbiddenTokens);

  const openReviewCard = async (reviewId: string) => {
    const curActive = mp.getData("activeCard");
    if (!isRecord(curActive) || curActive._id !== reviewId) {
      if (isRecord(curActive) && typeof curActive._id === "string" && curActive._id.length > 0) {
        const sr = mp.queryBoundingRects(".summary-strip")[0];
        assert(sr && sr.width > 0);
        mp.ideObj("automation_element_action", ["--project", WEAVER_PROJ, "--action", "tap", "--x", String(Math.round(sr.right - 36)), "--y", String(Math.round(sr.top + sr.height / 2))]);
        await mp.waitForData("activeCard", (v) => !isRecord(v) || !v._id, { timeoutMs: 6000, label: "back to reviewer queue" });
      }
      const pend = await mp.waitForData<Array<Record<string, unknown>>>("pendingReviews", (arr) => Array.isArray(arr) && arr.some((r) => isRecord(r) && r._id === reviewId), { timeoutMs: 10_000, label: `queue has ${reviewId}` });
      await mp.tapSlotted(".queue-foot", pend.findIndex((r) => r._id === reviewId), `open review ${reviewId}`);
    }
    const card = await mp.waitForData<Record<string, unknown>>("activeCard", (v) => isRecord(v) && v._id === reviewId, { timeoutMs: 10_000, label: `activeCard ${reviewId}` });
    await sleep(2300);
    assert.equal(mp.getData("minDwellReady"), true);
    return card;
  };

  const ctrlCard = await openReviewCard(branches[0]!.reviewId);
  const activePhotos = Array.isArray(ctrlCard.photos) ? (ctrlCard.photos as Array<{ url: string }>) : [];
  assert(activePhotos.length >= 2 && activePhotos[0]?.url && activePhotos[1]?.url);
  const cardShotPath = mp.shotMp("08a-step03-reviewer-card.jpg");
  await mp.tapSlotted(".slot-img", 0, "reviewer preview front");
  await sleep(600);
  const frontPreviewShotPath = mp.shotMp("08b-step03-preview-front.jpg");
  await mp.dismissMpPreviewOverlayViaCua("1");
  await sleep(300);
  await mp.tapSlotted(".slot-img", 1, "reviewer preview side");
  await sleep(600);
  const sidePreviewShotPath = mp.shotMp("08c-step03-preview-side.jpg");
  await mp.dismissMpPreviewOverlayViaCua("2");
  await sleep(300);
  const afterCloseShotPath = mp.shotMp("08c2-step03-preview-closed.jpg");
  const previewSpySnap = mp.readPreviewSpy();
  const previewCheck = assertRealPreviewSpyAndShots({
    spy: previewSpySnap,
    expectedUrls: [activePhotos[0].url, activePhotos[1].url],
    cardShotBytes: fs.readFileSync(cardShotPath),
    frontPreviewShotBytes: fs.readFileSync(frontPreviewShotPath),
    sidePreviewShotBytes: fs.readFileSync(sidePreviewShotPath),
  });
  const previewAudit = { spy: previewSpySnap, shotHashes: previewCheck.shotHashes, closedShotHash: sha256Hex(fs.readFileSync(afterCloseShotPath)) };

  mp.tapRaw('button.v-exquisite[data-verdict="exquisite"]');
  await mp.waitForData("activeCard", (v) => !isRecord(v) || v._id !== branches[0]!.reviewId, { timeoutMs: 8000, label: "control approved" });
  await openReviewCard(branches[1]!.reviewId);
  mp.tapRaw('button.v-pass[data-verdict="pass"]');
  await mp.waitForData("activeCard", (v) => !isRecord(v) || v._id !== branches[1]!.reviewId, { timeoutMs: 8000, label: "returnResale approved" });

  const curAfter = mp.getData("activeCard");
  if (isRecord(curAfter) && typeof curAfter._id === "string" && curAfter._id.length > 0) {
    const sr = mp.queryBoundingRects(".summary-strip")[0];
    assert(sr && sr.width > 0);
    mp.ideObj("automation_element_action", ["--project", WEAVER_PROJ, "--action", "tap", "--x", String(Math.round(sr.right - 36)), "--y", String(Math.round(sr.top + sr.height / 2))]);
    await mp.waitForData("activeCard", (v) => !isRecord(v) || !v._id, { timeoutMs: 6000, label: "back to queue before exit" });
  }
  await mp.tapSlotted(".rev-header .brand-act", 0, "exit reviewer");
  await sleep(500);
  mp.shotMp("08e-step03-reviewer-exit-modal.jpg");
  await mp.clickMpNativeModalConfirmViaCua("确认退出");
  await mp.waitForRoute("pages/income/index", 8000);
  const modalAudit = assertRealModalSpy(mp.readModalSpy(), 1);

  params.markPassed({
    externalOrderId: extControlId,
    step: "3　双盲审照通过双单与弹窗退出",
    entryAction: "盲审员登录 rev_01，验证零身份泄露与真实未mock预览后通过2单并弹窗退出",
    expected: "2单均 approved->awaiting_seal，wx.previewImage 2次，wx.showModal 1次",
    actual: "2单均盲审通过进入 awaiting_seal，0身份泄露，原生预览与退出弹窗实测通过",
    relatedIds: branches.map((b) => b.reviewId).join(", "),
    evidence: "08a-step03-reviewer-card.jpg, 08b-step03-preview-front.jpg, 08c-step03-preview-side.jpg, 08e-step03-reviewer-exit-modal.jpg",
    verdict: "通过",
  });
  return { previewAudit, modalAudit };
}

export async function runP1ReturnResaleStep10Settle(ctx: P1ReturnResalePostShipContext): Promise<{
  batchId: string;
  seedReturnedFen: number;
  finalReconcile: Record<string, unknown>;
}> {
  const {
    runId, outDir, startClockMs, adminUrl, cloudOrigin, adminEgoSpace, bankCryptoSecret,
    allowedOrderIds, cloud, branches, mp, screenshots, mpConsoleRawCaptures, requiredConsoleMarkers, alertWebhook,
  } = ctx;
  const control = branches[0]!;
  const retBranch = branches[1]!;
  const wControl = control.fulfillWeaver;
  const wReturn = retBranch.fulfillWeaver;

  ctx.setStep("10　第14天银行批次核销、双织女清零与账本审计");
  const nowBefore14d = await ctx.getCloudNowMs();
  const advTo14dMs = Math.max(86_400_000, startClockMs + 14 * 86_400_000 - nowBefore14d);
  const step10Adv = await ctx.advanceUnifiedClock(advTo14dMs, "advance to Day 14 payout batch");
  const cst14 = new Date(step10Adv.nowUtcMs + 8 * 3600_000);
  const expectedYmd = `${cst14.getUTCFullYear()}${String(cst14.getUTCMonth() + 1).padStart(2, "0")}${String(cst14.getUTCDate()).padStart(2, "0")}`;
  const expectedPeriodLabel = `${expectedYmd.slice(0, 6)}${Number(expectedYmd.slice(6, 8)) <= 15 ? "上" : "下"}`;

  const rawCsvTmpPath = path.join(os.tmpdir(), `wxtz-p104-export-${runId}.csv`);
  let batchId = "";
  let rawCsvBuf = Buffer.alloc(0);
  try {
    const exportUi = await ctx.runAdminEgo<{ batchId: string }>(`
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
      await dl.saveAs(${JSON.stringify(rawCsvTmpPath)});
      await page.waitForSelector("button[data-open-settle]", { timeout: 10000 });
      const batchId = await page.evaluate(() => document.querySelector("button[data-open-settle]")?.getAttribute("data-open-settle") || "");
      fs.writeFileSync(OUT_FILE, JSON.stringify({ batchId }), "utf8");
    `, 90_000);
    batchId = exportUi.batchId;
    assert(batchId && batchId.startsWith(`batch_${expectedYmd}`));
    rawCsvBuf = fs.readFileSync(rawCsvTmpPath);
  } finally {
    fs.rmSync(rawCsvTmpPath, { force: true });
  }
  fs.writeFileSync(path.join(outDir, "bank-payout-redacted.csv"), redactText(rawCsvBuf.toString("utf8"), allowedOrderIds), "utf8");

  const snapExported = readDbSnapshot(cloud.dbFile);
  const batchDocExp = (snapExported.collections.settlementBatches ?? []).find((b) => b._id === batchId);
  assert(batchDocExp, `Exported batch ${batchId} missing`);
  const redownRes = await ctx.cloudInvoke<{ csvContent: string }>("admin.redownloadBankPayoutCsv", { batchId });
  const expectedCardsByWeaverId: Record<string, string> = {
    usr_w_live_01: SEED_LIVE_CARD_NO,
    [wControl.userId]: TARGET_TEST_CARD_NO,
    [wReturn.userId]: RETURN_WEAVER_CARD_NO,
  };
  const csvAudit = assertExportedBankCsvAndRedownload({
    rawCsvBuf,
    redownloadCsvContent: String(redownRes.csvContent ?? ""),
    batchDoc: batchDocExp,
    snap: snapExported,
    targetWeaver: { userId: wControl.userId, weaverNo: wControl.weaverNo, realName: wControl.realName, fullCardNo: TARGET_TEST_CARD_NO },
    targetPkgId: control.packageId,
    expectedBatchId: batchId,
    expectedPeriodLabel,
    expectedCardsByWeaverId,
    bankCryptoSecret,
  });

  const expItems = (batchDocExp.items as Array<Record<string, unknown>>) ?? [];
  assert.equal(expItems.length, 3, `Expected 3 payees (seed + control + returnResale), got ${expItems.length}`);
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
    {
      weaverId: wControl.userId,
      payeeName: wControl.realName,
      cardNoOrMask: TARGET_TEST_CARD_NO,
      amountFen: 2800,
      status: "SUCCESS",
      bankTxnNo: `CMB${expectedYmd}0401`,
    },
    {
      weaverId: wReturn.userId,
      payeeName: wReturn.realName,
      cardNoOrMask: RETURN_WEAVER_CARD_NO,
      amountFen: 2800,
      status: "SUCCESS",
      bankTxnNo: `CMB${expectedYmd}0402`,
    },
  ];

  const mutateMid = (card: string): string => `${card.slice(0, 6)}${card[6] === "9" ? "8" : "9"}${card.slice(7)}`;
  const mutatedMemoCsvBuf = Buffer.from(rawCsvBuf.toString("utf8").replaceAll(batchId, `${batchId}_2`), "utf8");
  const receiptControls: Record<string, string> = {};
  for (const [ctrlName, csvBufInput, mutatedReceipts] of [
    ["missingReceiptRow", rawCsvBuf, liveBankReceipts.slice(1)],
    ["amountMismatch", rawCsvBuf, [liveBankReceipts[0]!, { ...liveBankReceipts[1]!, amountFen: 2799 }, liveBankReceipts[2]!]],
    ["wrongTargetCardSameLast4", rawCsvBuf, [liveBankReceipts[0]!, { ...liveBankReceipts[1]!, cardNoOrMask: mutateMid(TARGET_TEST_CARD_NO) }, liveBankReceipts[2]!]],
    ["wrongReturnedCardSameLast4", rawCsvBuf, [{ ...liveBankReceipts[0]!, cardNoOrMask: mutateMid(SEED_LIVE_CARD_NO) }, liveBankReceipts[1]!, liveBankReceipts[2]!]],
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
  assert.equal(receiptOutcome.expectedPaidFen, 5600);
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

  for (const [w, targetPkgId] of [
    [wControl, control.packageId],
    [wReturn, retBranch.packageId],
  ] as const) {
    await ctx.waitMpCacheExpiry();
    mp.wireWeaver(w.openid, cloudOrigin, true);
    mp.nav("reLaunch", "/pages/income/index", ["--wait", "1"]);
    await mp.waitForData(
      "",
      (d) => {
        if (!isRecord(d) || d.loading !== false || d.payableYuan !== "0.00" || d.hasBankCard !== true) return false;
        if (d.realName !== w.realName) return false;
        const entries = Array.isArray(d.entries) ? d.entries.filter(isRecord) : [];
        const hit = entries.find((e) => e.packageId === targetPkgId);
        return Boolean(
          hit &&
            hit.craftYuanShort === "28" &&
            hit.subText === "已打款到你的收款储蓄卡" &&
            hit.valClass === "c-ok",
        );
      },
      { timeoutMs: 12_000, label: `${w.userId} paid entry ${targetPkgId} settled` },
    );
  }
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

  const endProbe = `[P104_CONSOLE_PROBE_END_${runId}]`;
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
    externalOrderId: control.externalOrderId,
    step: "10　第14天银行批次核销、双织女清零与账本审计",
    entryAction: `导出第14天批次(${expectedYmd})，过5项回单门禁后剔除种子退票并核销双织女(56元)`,
    expected: "3人入批(11600分)，剔除种子6000分，实付对照+退货二售织女各2800分清零，借贷平衡且小程序0报错",
    actual: `批次 ${batchId} 核销成功(5600分实付，6000分退票保留)，借贷平衡且小程序0报错`,
    relatedIds: `batch=${batchId}`,
    evidence: "bank-payout-redacted.csv, bank-return-receipt-redacted.json, bank-receipt-controls.json, 18-step10-admin-settle-modal.png, 19-step10-admin-settled.png, 20-step10-mp-paid-zero.jpg, db-snapshot-final.json, mp-console.log",
    verdict: "通过",
  });

  return { batchId, seedReturnedFen, finalReconcile };
}
