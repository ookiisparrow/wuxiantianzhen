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
import { formatCstDateTimeMs, makeSolidPng, redactText, sha256Hex, writeRedactedJson } from "./redaction.ts";
import { WEAVER_PROJ, type MpDriver, type VerifiedReconcileWaveResult } from "./runtimeAndDrivers.ts";
import {
  ADDITIONAL_TEST_CARDS,
  KNOWN_SEED_FIXTURE_CARDS,
  TARGET_TEST_BANK_NAME,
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
export const P1_TEST_CARDS = [TARGET_TEST_CARD_NO, ADDITIONAL_TEST_CARDS[0], ADDITIONAL_TEST_CARDS[1]] as const;

export interface P1BranchRuntime {
  key: "control" | "rejectBranch" | "timeoutBranch";
  externalOrderId: string;
  orderId: string;
  packageId: string;
  fulfillWeaver: SimWeaverSpec;
  originalWeaverId?: string;
  cardNo: string;
  reviewId: string;
  bagCode: string;
  trackingNo: string;
  deliverySec: number;
  photoSizes: { front: number; side: number; seal: number };
}

export interface P1FulfillContext {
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
  weavers: SimWeaverSpec[];
  wControl: SimWeaverSpec;
  wReject: SimWeaverSpec;
  wTakeoverA: SimWeaverSpec;
  wTimeout: SimWeaverSpec;
  wTakeoverB: SimWeaverSpec;
  branches: P1BranchRuntime[];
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

export interface P1FulfillResult {
  batchId: string;
  seedReturnedFen: number;
  externalSignMs: number;
  reconcileNowMs: number;
  previewAudit: { spy: unknown; shotHashes: [string, string, string]; closedShotHash: string } | null;
  modalAudit: ModalSpySnapshot;
  finalReconcile: Record<string, unknown>;
}

export async function runP1ReassignFulfillAndSettle(ctx: P1FulfillContext): Promise<P1FulfillResult> {
  const {
    runId, outDir, startClockMs, adminUrl, twinOrigin, cloudOrigin, adminEgoSpace, bankCryptoSecret,
    allowedOrderIds, cloud, weavers, wControl, wReject, wTakeoverA, wTimeout, wTakeoverB,
    branches, mp, screenshots, mpConsoleRawCaptures, requiredConsoleMarkers, alertWebhook,
  } = ctx;
  const extControlId = branches[0]!.externalOrderId;
  const controlPkgId = branches[0]!.packageId;

  ctx.setStep("4　三单制作交图进入盲审");
  const pngPalette: Array<[number, [number, number, number]]> = [
    [20, [210, 60, 60]], [22, [60, 170, 90]], [24, [50, 90, 210]],
    [26, [220, 150, 40]], [28, [160, 60, 190]], [30, [40, 180, 180]],
    [32, [190, 90, 120]], [34, [90, 150, 50]], [36, [70, 110, 160]],
  ];
  for (let idx = 0; idx < branches.length; idx++) {
    const br = branches[idx]!;
    const [fSz, fRgb] = pngPalette[idx * 3]!;
    const [sSz, sRgb] = pngPalette[idx * 3 + 1]!;
    const frontBuf = makeSolidPng(fSz, fSz, fRgb);
    const sideBuf = makeSolidPng(sSz, sSz, sRgb);
    br.photoSizes.front = frontBuf.length;
    br.photoSizes.side = sideBuf.length;

    mp.wireWeaver(br.fulfillWeaver.openid, cloudOrigin, true);
    mp.nav("reLaunch", "/pages/work/index", ["--wait", "1"]);
    await mp.waitForData("headWork", (v) => isRecord(v) && v._id === br.packageId && v.status === "making", { timeoutMs: 12_000, label: `${br.key} headWork making` });
    mp.tapRaw("button.v10-cta");
    await mp.waitForRoute("pages/pattern/index", 10_000);
    await mp.waitForData("", (d) => isRecord(d) && Boolean(d.currStep), { label: `${br.key} pattern loaded` });
    for (let stepIdx = 0; stepIdx < 20; stepIdx++) {
      if (mp.getData("isLastStep") === true) break;
      mp.tapRaw('button.next-round-btn[data-delta="1"]');
      await sleep(150);
    }
    assert.equal(mp.getData("isLastStep"), true);
    mp.tapRaw("button.done-btn");
    await mp.waitForRoute("pages/submit/index", 10_000);
    const subInit = await mp.waitForData<Record<string, unknown>>("", (d) => isRecord(d) && d.step === "front" && d.packageId === br.packageId, { label: `${br.key} submit front` });
    assert.equal(subInit.reviewMode, "required", `${br.key}: submit page must enforce reviewMode=required`);

    const frontMpPath = ctx.stagePngInMp(`p101-${br.key}-front.png`, frontBuf);
    mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: frontMpPath, size: frontBuf.length, fileType: "image" }] });
    await mp.tapSlotted(".upload-inner", 0, `${br.key} front upload`);
    await mp.waitForData("step", (v) => v === "side", { timeoutMs: 10_000, label: `${br.key} advance to side` });

    const sideMpPath = ctx.stagePngInMp(`p101-${br.key}-side.png`, sideBuf);
    mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: sideMpPath, size: sideBuf.length, fileType: "image" }] });
    await mp.tapSlotted(".upload-inner", 0, `${br.key} side upload`);
    await mp.waitForData("sidePlumpness", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { timeoutMs: 10_000, label: `${br.key} side uploaded` });

    mp.tapRaw("button.v10-cta");
    await mp.waitForData("step", (v) => v === "photo_wait", { timeoutMs: 10_000, label: `${br.key} photo_wait` });
    ctx.touchMpFetch();

    const snapSub = readDbSnapshot(cloud.dbFile);
    assert.equal((snapSub.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.status, "photo_review");
    const rev = (snapSub.collections.photoReviews ?? []).find((r) => r.targetId === br.packageId && r.status === "pending");
    assert(rev, `${br.key}: missing pending photoReview`);
    br.reviewId = String(rev._id);
  }
  mp.shotMp("07-step04-photos-submitted.jpg");

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "4　三单制作交图进入盲审",
    entryAction: "对照单与两条改派接手单均在小程序完成图解并上传互异双图提交",
    expected: "三单均按各自审照等级(required)进入 photo_review 且生成唯一待审记录，无误跳审、无重复图误伤",
    actual: `三单均进入 photo_review：${branches.map((b) => `${b.key}=${b.reviewId}`).join(", ")}`,
    relatedIds: branches.map((b) => `${b.key}:${b.packageId}/${b.reviewId}`).join(", "),
    evidence: "07-step04-photos-submitted.jpg",
    verdict: "通过",
  });

  ctx.setStep("5　盲审员逐单审核与退出");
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

  const revSessionToken = String(mp.evalFn('function() { var a = getApp(); var s = (a && a.globalData && a.globalData.reviewerSession) || wx.getStorageSync("wxtz_reviewer_session"); return s && s.token ? s.token : ""; }') ?? "");
  assert(revSessionToken.length > 10, "Missing reviewer session token");
  const forbiddenTokens = [
    ...weavers.flatMap((w) => [w.userId, w.weaverNo, w.realName, w.phone, w.openid]),
    ...branches.flatMap((b) => [b.orderId, b.externalOrderId]),
  ];

  const step05Probe = `[P101_CONSOLE_PROBE_STEP05_${runId}]`;
  requiredConsoleMarkers.push(step05Probe);
  mp.evalFn(`function() { console.info(${JSON.stringify(step05Probe)}); return true; }`);
  await sleep(200);
  assert(mp.installRealPreviewSpy(), "Failed to install wx.previewImage spy");
  assert(mp.installRealModalSpy(), "Failed to install wx.showModal spy");

  let previewAudit: { spy: unknown; shotHashes: [string, string, string]; closedShotHash: string } | null = null;
  for (let idx = 0; idx < branches.length; idx++) {
    const br = branches[idx]!;
    const pendingList = await mp.waitForData<Array<Record<string, unknown>>>(
      "pendingReviews",
      (arr) => Array.isArray(arr) && arr.some((r) => isRecord(r) && r._id === br.reviewId),
      { timeoutMs: 10_000, label: `pendingReviews has ${br.reviewId}` },
    );
    const revIdx = pendingList.findIndex((r) => r._id === br.reviewId);
    const rawCardApi = await ctx.cloudInvoke<Record<string, unknown>>("reviewer.getCard", { reviewId: br.reviewId }, { app: "mp-weaver", openid: "oid_staff_rev_01", reviewerToken: revSessionToken });
    assertDeepBlindQcRedacted([pendingList, rawCardApi], forbiddenTokens);

    const curActive = mp.getData("activeCard");
    if (!isRecord(curActive) || curActive._id !== br.reviewId) {
      if (isRecord(curActive) && typeof curActive._id === "string" && curActive._id.length > 0) {
        const sr = mp.queryBoundingRects(".summary-strip")[0];
        assert(sr && sr.width > 0);
        mp.ideObj("automation_element_action", ["--project", WEAVER_PROJ, "--action", "tap", "--x", String(Math.round(sr.right - 36)), "--y", String(Math.round(sr.top + sr.height / 2))]);
        await mp.waitForData("activeCard", (v) => !isRecord(v) || !v._id, { timeoutMs: 6000, label: "back to reviewer queue" });
      }
      const freshPending = mp.getData("pendingReviews");
      const freshIdx = Array.isArray(freshPending) ? (freshPending as Array<Record<string, unknown>>).findIndex((r) => r._id === br.reviewId) : revIdx;
      await mp.tapSlotted(".queue-foot", freshIdx, `reviewer queue-card[${freshIdx}] (${br.reviewId})`);
    }
    const activeCard = await mp.waitForData<Record<string, unknown>>("activeCard", (v) => isRecord(v) && v._id === br.reviewId, { timeoutMs: 10_000, label: `activeCard ${br.reviewId}` });
    await sleep(2300);
    assert.equal(mp.getData("minDwellReady"), true);

    if (idx === 0) {
      const activePhotos = Array.isArray(activeCard.photos) ? (activeCard.photos as Array<{ url: string }>) : [];
      assert(activePhotos.length >= 2 && activePhotos[0]?.url && activePhotos[1]?.url);
      const cardShotPath = mp.shotMp("08a-step05-reviewer-card.jpg");
      await mp.tapSlotted(".slot-img", 0, "reviewer preview front");
      await sleep(600);
      const frontPreviewShotPath = mp.shotMp("08b-step05-preview-front.jpg");
      await mp.dismissMpPreviewOverlayViaCua("1");
      await sleep(300);
      await mp.tapSlotted(".slot-img", 1, "reviewer preview side");
      await sleep(600);
      const sidePreviewShotPath = mp.shotMp("08c-step05-preview-side.jpg");
      await mp.dismissMpPreviewOverlayViaCua("2");
      await sleep(300);
      const afterCloseShotPath = mp.shotMp("08c2-step05-preview-closed-natural.jpg");
      const previewSpySnap = mp.readPreviewSpy();
      const previewCheck = assertRealPreviewSpyAndShots({
        spy: previewSpySnap,
        expectedUrls: [activePhotos[0].url, activePhotos[1].url],
        cardShotBytes: fs.readFileSync(cardShotPath),
        frontPreviewShotBytes: fs.readFileSync(frontPreviewShotPath),
        sidePreviewShotBytes: fs.readFileSync(sidePreviewShotPath),
      });
      previewAudit = { spy: previewSpySnap, shotHashes: previewCheck.shotHashes, closedShotHash: sha256Hex(fs.readFileSync(afterCloseShotPath)) };
    }

    mp.tapRaw('button.v-exquisite[data-verdict="exquisite"]');
    await mp.waitForData("activeCard", (v) => !isRecord(v) || v._id !== br.reviewId, { timeoutMs: 8000, label: `review ${br.reviewId} approved` });
  }

  const activeAfterAll = mp.getData("activeCard");
  if (isRecord(activeAfterAll) && typeof activeAfterAll._id === "string" && activeAfterAll._id.length > 0) {
    const sr = mp.queryBoundingRects(".summary-strip")[0];
    assert(sr && sr.width > 0);
    mp.ideObj("automation_element_action", ["--project", WEAVER_PROJ, "--action", "tap", "--x", String(Math.round(sr.right - 36)), "--y", String(Math.round(sr.top + sr.height / 2))]);
    await mp.waitForData("activeCard", (v) => !isRecord(v) || !v._id, { timeoutMs: 6000, label: "back to queue before exit" });
  }
  await mp.tapSlotted(".rev-header .brand-act", 0, "exit reviewer");
  await sleep(500);
  mp.shotMp("08e-step05-reviewer-exit-modal.jpg");
  await mp.clickMpNativeModalConfirmViaCua("确认退出");
  await mp.waitForRoute("pages/income/index", 8000);
  const modalAudit = assertRealModalSpy(mp.readModalSpy(), 1);

  const snapStep5 = readDbSnapshot(cloud.dbFile);
  for (const br of branches) {
    assert.equal((snapStep5.collections.photoReviews ?? []).find((r) => r._id === br.reviewId)?.status, "approved");
    assert.equal((snapStep5.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.status, "awaiting_seal");
  }

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "5　盲审员逐单审核与退出",
    entryAction: "经「我的->关于->5连点」登录 rev_01，深查5织女3订单零泄露并逐单通过，真实未mock预览与退出弹窗确认",
    expected: "全量盲审接口零泄露，3单均 approved 进入 awaiting_seal，wx.previewImage 与 wx.showModal 未 mock",
    actual: "3单盲审均通过，0身份泄露，未mock预览与退出弹窗通过",
    relatedIds: branches.map((b) => `${b.key}:${b.reviewId}`).join(", "),
    evidence: "08a-step05-reviewer-card.jpg, 08b-step05-preview-front.jpg, 08c-step05-preview-side.jpg, 08e-step05-reviewer-exit-modal.jpg",
    verdict: "通过",
  });

  ctx.setStep("6　三单封袋与运营台发件预约");
  for (let idx = 0; idx < branches.length; idx++) {
    const br = branches[idx]!;
    const [sealSz, sealRgb] = pngPalette[idx * 3 + 2]!;
    const sealBuf = makeSolidPng(sealSz, sealSz, sealRgb);
    br.photoSizes.seal = sealBuf.length;

    mp.wireWeaver(br.fulfillWeaver.openid, cloudOrigin, true);
    mp.nav("reLaunch", "/pages/work/index", ["--wait", "1"]);
    await mp.waitForData("headWork", (v) => isRecord(v) && v._id === br.packageId && v.status === "awaiting_seal", { timeoutMs: 12_000, label: `${br.key} awaiting_seal` });
    mp.tapRaw('button.v10-cta[data-step="seal"]');
    await mp.waitForRoute("pages/submit/index", 10_000);
    await mp.waitForData("step", (v) => v === "seal", { timeoutMs: 8000, label: `${br.key} seal step` });

    mp.mockWx("scanCode", { errMsg: "scanCode:ok", result: br.bagCode, scanType: "QR_CODE" });
    await mp.tapSlotted(".act-title", 0, `${br.key} scan bag code`);
    await mp.waitForData("bagStickerCode", (v) => v === br.bagCode, { timeoutMs: 8000, label: `${br.key} bag code scanned` });

    const sealMpPath = ctx.stagePngInMp(`p101-${br.key}-seal.png`, sealBuf);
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

  const step6ReadyUi = await ctx.runAdminEgo<{ readyBtnText: string }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    await page.reload();
    await page.waitForFunction(() => !document.body.classList.contains("helper-offline") && Boolean(document.querySelector('button[data-wave="dispatch_all"]')), undefined, { timeout: 20000 });
    await page.waitForTimeout(300);
    const readyBtnText = await page.evaluate(() => document.querySelector('button[data-wave="dispatch_all"]')?.textContent?.trim() || "");
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "11-step06-admin-ready-to-ship.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ readyBtnText }), "utf8");
  `, 60_000);
  screenshots.push("11-step06-admin-ready-to-ship.png");
  assert.equal(step6ReadyUi.readyBtnText, "现在发件（3）", `Expected 现在发件（3）, got "${step6ReadyUi.readyBtnText}"`);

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
        const hasWeaverBtn = await page.evaluate((sel) => Boolean(document.querySelector(sel)), weaverSel);
        if (!hasWeaverBtn) {
          await openManualMenu(page);
          const detailsOpen = await page.evaluate(() => Boolean(document.querySelector("#manualMenuPopover details")?.hasAttribute("open")));
          if (!detailsOpen) {
            await page.click("#manualMenuPopover details > summary");
            await page.waitForSelector("#manualMenuPopover details[open] button[data-toggle-weavers]", { timeout: 5000 });
          }
          await page.click('#manualMenuPopover details[open] button[data-toggle-weavers]');
          await page.waitForSelector(weaverSel, { timeout: 10000 });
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
        await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "12-step07-admin-dispatched.png"))} });
        fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");
      `, 90_000);
    }
    screenshots.push("12-step07-admin-dispatched.png");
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
      await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "12-step07-admin-dispatched.png"))} });
      fs.writeFileSync(OUT_FILE, JSON.stringify({ dispatchToast }), "utf8");
    `, 120_000);
    screenshots.push("12-step07-admin-dispatched.png");
  }

  for (const br of branches) {
    const card = await waitForCondition(async () => {
      const c = await ctx.cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: br.externalOrderId });
      return c.trackingNo ? c : null;
    }, { timeoutMs: 15_000, pollMs: 300, label: `${br.key} waybill synced` });
    br.trackingNo = card.trackingNo ?? "";
    assert(br.trackingNo);
  }
  const twinParcels7 = await fetchJson<{ code: number; data?: { list?: Array<{ trackNo: string; deliveryTime: number }> } }>(
    `${twinOrigin}/shopuser/power/getPackageList?page=1&pageSize=100`,
  );
  for (const br of branches) {
    const tp = twinParcels7.json.data?.list?.find((p) => p.trackNo === br.trackingNo);
    assert(tp, `${br.key}: missing parcel ${br.trackingNo} in Twin`);
    br.deliverySec = Number(tp.deliveryTime);
  }

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "6　三单封袋与运营台发件预约",
    entryAction: "三单在小程序装袋贴码封口，运营台确认「现在发件（3）」后由工作站向抖店预约3笔独立运单",
    expected: "3个独立袋码绑定、3笔独立运单回读，原拒单/超时织女0袋码0运单",
    actual: `3笔运单回读成功：${branches.map((b) => `${b.key}=${b.trackingNo}`).join(", ")}`,
    relatedIds: branches.map((b) => `${b.key}:${b.bagCode}/${b.trackingNo}`).join(", "),
    evidence: "11-step06-admin-ready-to-ship.png, 12-step07-admin-dispatched.png",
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
  mp.shotMp("13-step08-waybill-verified.jpg");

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

  const rec9Wave1 = await ctx.runVerifiedAdminReconcileWave("p101-pickup-round1");
  assert(String(rec9Wave1.logisticsAudit.summary ?? "").includes("实揽发货 3 单"));
  const rec9Wave2 = await ctx.runVerifiedAdminReconcileWave("p101-pickup-round2", "14-step09-admin-pickup-reconciled.png");
  assert(String(rec9Wave2.logisticsAudit.summary ?? "").includes("实揽发货 0 单"));

  const snapStep9 = rec9Wave2.snap;
  for (const br of branches) {
    assert.equal((snapStep9.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.status, "shipped");
    const acc = (snapStep9.collections.weaverAccounts ?? []).find((a) => a.userId === br.fulfillWeaver.userId);
    assert.equal(Number(acc?.yarnPoolBalanceFen ?? 0), 400);
    assert.equal(Number(acc?.payableBalanceFen ?? 0), 0);
    assertFreightReconciliationDelta({
      externalNetFreightFen: 350,
      shipmentShippingCostFen: Number((snapStep9.collections.shipments ?? []).find((s) => s.packageId === br.packageId)?.shippingCostFen ?? 0),
      ledgerEntries: snapStep9.collections.ledgerEntries ?? [],
      pkgId: br.packageId,
    });
  }
  for (const origUid of [wReject.userId, wTimeout.userId]) {
    const accOrig = (snapStep9.collections.weaverAccounts ?? []).find((a) => a.userId === origUid);
    assert.equal(Number(accOrig?.yarnPoolBalanceFen ?? 0), 0);
    assert.equal(Number(accOrig?.payableBalanceFen ?? 0), 0);
  }

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "7　三单核对面单与揽收入账",
    entryAction: "三单扫码核对面单后写入抖店揽收时间，连续执行2轮运营台对账",
    expected: "实揽依次3单/0单，3位履约织女各入毛线400分、运费350分三方一致；原拒单/超时织女0入账",
    actual: "3单全部 shipped，毛线各+400分、运费各350分三方一致，原拒单/超时织女0入账",
    relatedIds: branches.map((b) => `${b.key}:${b.packageId}`).join(", "),
    evidence: "13-step08-waybill-verified.jpg, 14-step09-admin-pickup-reconciled.png",
    verdict: "通过",
  });

  ctx.setStep("8　零签收对照、外部签收回传与绑卡");
  const unsignCtrl = await ctx.runVerifiedAdminReconcileWave("p101-zero-sign-control");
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
  const posSignCtrl = await ctx.runVerifiedAdminReconcileWave("p101-positive-sign", "15-step10-admin-signed.png");
  assert(String(posSignCtrl.logisticsAudit.summary ?? "").includes("签收 3 单"));

  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapStep10 = readDbSnapshot(cloud.dbFile);
  let settleEligibleAtMs = 0;
  for (const br of branches) {
    const pkg = (snapStep10.collections.orderPackages ?? []).find((p) => p._id === br.packageId);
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
  mp.shotMp("16-step10-mp-card-bound.jpg");

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "8　零签收对照、外部签收回传与绑卡",
    entryAction: "执行独立零签收对照后回传3单外部签收时间，3位履约织女各自在小程序绑卡",
    expected: "零签收0单；正向签收3单且signedAt===externalSignMs；3位履约织女绑卡成功",
    actual: `零签收0单，正向签收3单(signedAt=${formatCstDateTime(externalSignMs)})，3位履约织女绑卡完成`,
    relatedIds: branches.map((b) => `${b.key}:****${b.cardNo.slice(-4)}`).join(", "),
    evidence: "db-snapshot-step10-unsign-control.json, 15-step10-admin-signed.png, 16-step10-mp-card-bound.jpg",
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
  const snapStep11 = readDbSnapshot(cloud.dbFile);
  for (const br of branches) {
    assert.equal((snapStep11.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.status, "settled_ready");
    assert.equal(Number((snapStep11.collections.weaverAccounts ?? []).find((a) => a.userId === br.fulfillWeaver.userId)?.payableBalanceFen ?? 0), 2800);
    assert.equal((snapStep11.collections.ledgerEntries ?? []).filter((e) => e._id === `accrue:${br.packageId}`).length, 1);
  }
  for (const origUid of [wReject.userId, wTimeout.userId]) {
    assert.equal(Number((snapStep11.collections.weaverAccounts ?? []).find((a) => a.userId === origUid)?.payableBalanceFen ?? 0), 0);
  }

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "9　满7天工价计提与幂等校验",
    entryAction: "推进至满7天临界-60s做负向对照，再+75s连跑两次日结任务",
    expected: "-60s保持0应付；满7天后3单各计提2800分且复跑唯一；原拒单/超时织女0计提",
    actual: "临界-60s保持0应付；满7天后3位履约织女各应付2800分，原拒单/超时织女0计提",
    relatedIds: branches.map((b) => `accrue:${b.packageId}`).join(", "),
    evidence: "accrueCount=3, origPayable=0",
    verdict: "通过",
  });

  ctx.setStep("10　第14天银行批次核销与账本审计");
  const nowBefore14d = await ctx.getCloudNowMs();
  const advTo14dMs = Math.max(86_400_000, startClockMs + 14 * 86_400_000 - nowBefore14d);
  const step12Adv = await ctx.advanceUnifiedClock(advTo14dMs, "advance to Day 14 payout batch");
  const cst14 = new Date(step12Adv.nowUtcMs + 8 * 3600_000);
  const expectedYmd = `${cst14.getUTCFullYear()}${String(cst14.getUTCMonth() + 1).padStart(2, "0")}${String(cst14.getUTCDate()).padStart(2, "0")}`;
  const expectedPeriodLabel = `${expectedYmd.slice(0, 6)}${Number(expectedYmd.slice(6, 8)) <= 15 ? "上" : "下"}`;

  const rawCsvTmpPath = path.join(os.tmpdir(), `wxtz-p101-export-${runId}.csv`);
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
    [wControl.userId]: P1_TEST_CARDS[0],
    [wTakeoverA.userId]: P1_TEST_CARDS[1],
    [wTakeoverB.userId]: P1_TEST_CARDS[2],
  };
  const csvAudit = assertExportedBankCsvAndRedownload({
    rawCsvBuf,
    redownloadCsvContent: String(redownRes.csvContent ?? ""),
    batchDoc: batchDocExp,
    snap: snapExported,
    targetWeaver: { userId: wControl.userId, weaverNo: wControl.weaverNo, realName: wControl.realName, fullCardNo: P1_TEST_CARDS[0] },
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
      bankTxnNo: `CMB${expectedYmd}010${i + 1}`,
    })),
  ];

  const mutateMid = (card: string): string => `${card.slice(0, 6)}${card[6] === "9" ? "8" : "9"}${card.slice(7)}`;
  const mutatedMemoCsvBuf = Buffer.from(rawCsvBuf.toString("utf8").replaceAll(batchId, `${batchId}_2`), "utf8");
  const receiptControls: Record<string, string> = {};
  for (const [ctrlName, csvBufInput, mutatedReceipts] of [
    ["missingReceiptRow", rawCsvBuf, liveBankReceipts.slice(1)],
    ["amountMismatch", rawCsvBuf, [liveBankReceipts[0]!, { ...liveBankReceipts[1]!, amountFen: 2799 }, liveBankReceipts[2]!, liveBankReceipts[3]!]],
    ["wrongTargetCardSameLast4", rawCsvBuf, [liveBankReceipts[0]!, { ...liveBankReceipts[1]!, cardNoOrMask: mutateMid(P1_TEST_CARDS[0]) }, liveBankReceipts[2]!, liveBankReceipts[3]!]],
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
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "18-step12-admin-settle-modal.png"))} });
    await page.click("#settlementModal[open] #btnSettleConfirm");
    await page.waitForFunction(() => !document.querySelector("#settlementModal[open]"), undefined, { timeout: 15000 });
    await page.waitForTimeout(400);
    const settleToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "19-step12-admin-settled.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ settleToast }), "utf8");
  `, 60_000);
  screenshots.push("18-step12-admin-settle-modal.png", "19-step12-admin-settled.png");

  await ctx.waitMpCacheExpiry();
  mp.wireWeaver(wTakeoverB.openid, cloudOrigin, true);
  mp.nav("reLaunch", "/pages/income/index", ["--wait", "1"]);
  await mp.waitForData("payableYuan", (v) => v === "0.00", { timeoutMs: 12_000, label: "wTakeoverB payableYuan === 0.00" });
  mp.shotMp("20-step12-mp-paid-zero.jpg");

  const finalReconcile = await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapFinal = readDbSnapshot(cloud.dbFile);
  const batchFinalDoc = (snapFinal.collections.settlementBatches ?? []).find((b) => b._id === batchId);
  assert(batchFinalDoc);
  assertReceiptTimestampOrder({
    batchCreatedAt: Number(batchDocExp.createdAt),
    reconciledAtUtcMs,
    batchPaidAt: Number(batchFinalDoc.paidAt),
  });

  const endProbe = `[P101_CONSOLE_PROBE_END_${runId}]`;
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
    expected: "3位履约织女settled/应付0/毛线400，原拒单/超时织女0分录0打款，借贷平衡且小程序0报错",
    actual: `批次 ${batchId} 核销成功(8400分实付，6000分退票保留)，原拒单/超时织女0分录，小程序0报错`,
    relatedIds: `batch=${batchId}`,
    evidence: "bank-payout-redacted.csv, bank-return-receipt-redacted.json, bank-receipt-controls.json, 18-step12-admin-settle-modal.png, 19-step12-admin-settled.png, 20-step12-mp-paid-zero.jpg, db-snapshot-final.json, mp-console.log",
    verdict: "通过",
  });

  return {
    batchId,
    seedReturnedFen,
    externalSignMs,
    reconcileNowMs: signAdv.nowUtcMs,
    previewAudit,
    modalAudit,
    finalReconcile,
  };
}
