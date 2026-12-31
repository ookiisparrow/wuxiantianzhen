import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fetchJson, formatCstDateTime, readDbSnapshot, sleep, waitForCondition } from "../sim/_lib/cloudSim.ts";
import { assertFreightReconciliationDelta } from "./financeValidators.ts";
import { makeSolidPng, sha256Hex, writeRedactedJson } from "./redaction.ts";
import { WEAVER_PROJ, type RunnerContext } from "./runtimeAndDrivers.ts";
import { isRecord } from "./types.ts";
import {
  assertConsistentPickupEta,
  assertDeepBlindQcRedacted,
  assertDistinctThreePhotos,
  assertExactPatternLoaded,
  assertRealModalSpy,
  assertRealPreviewSpyAndShots,
  assertStrictBagBindingAndAdminReadyCount,
  assertUnifiedOfferCountdown,
} from "./validators.ts";

export async function runSteps01To09(ctx: RunnerContext): Promise<void> {
  const { mp, w1, bagCode, extOrderId, outDir, cloudOrigin, twinOrigin, adminEgoSpace } = ctx;

  ctx.setStep("1　进单");
  const step1Ui = await ctx.runAdminEgo<{ syncToast: string }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    await openManualMenu(page);
    await page.click('#manualMenuPopover button[data-wave="sync_all"]');
    await page.waitForFunction(() => (document.querySelector("#toastText")?.textContent || "").includes("同步完成"), undefined, { timeout: 45000 });
    const syncToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    await page.waitForTimeout(300);
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "02b-step01-admin-synced.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ syncToast }), "utf8");
  `, 90_000);
  ctx.screenshots.push("02b-step01-admin-synced.png");

  const cardAfterPull = await waitForCondition(async () => {
    const c = await ctx.cloudInvoke<{ found: boolean; orderId?: string; packageId?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: extOrderId });
    return c.found && c.packageId ? c : null;
  }, { timeoutMs: 15_000, pollMs: 300, label: "order pulled into cloud DB" });
  ctx.pkgId = cardAfterPull.packageId ?? "";
  assert(ctx.pkgId, "Missing packageId after pull");

  const snapStep1 = readDbSnapshot(ctx.cloud.dbFile);
  const matchingOrders = (snapStep1.collections.orders ?? []).filter((o) => o.externalOrderId === extOrderId);
  const matchingPkgs = (snapStep1.collections.orderPackages ?? []).filter((p) => Array.isArray(p.externalOrderIds) && p.externalOrderIds.includes(extOrderId));
  assert.equal(matchingOrders.length, 1);
  assert.equal(matchingPkgs.length, 1);
  const targetOrder = matchingOrders[0];
  const targetPkg1 = matchingPkgs[0];
  assert(targetOrder && targetPkg1);
  ctx.targetOrderId = String(targetOrder._id);
  assert.equal(targetOrder.skuCode, "TZ-SASA-01");
  assert.equal(targetOrder.qty, 1);
  assert.equal(targetOrder.totalPaidFen, 5800);
  assert.equal(targetPkg1.status, "confirming");
  const dispatchableAt1 = Number(targetPkg1.dispatchableAt ?? 0);
  assert.equal(dispatchableAt1 - Number(targetOrder.createdAt), 900_000, "Expected 15m spot cooling-off");

  await ctx.cloudDevCron("cron.dispatchTick");
  const pkgStillCool = (readDbSnapshot(ctx.cloud.dbFile).collections.orderPackages ?? []).find((p) => p._id === ctx.pkgId);
  assert.equal(pkgStillCool?.status, "confirming", "Cooling-off must prevent dispatch before dispatchableAt");

  const coolAdvance = await ctx.advanceUnifiedClock(16 * 60_000, "pass 15m spot cooling-off -> wall-clock offset 0");
  assert(coolAdvance.nowUtcMs >= dispatchableAt1);
  const mpNowPostCool = mp.readMpRealNowMs();
  ctx.clockSamplingDeltaMs = Math.abs(coolAdvance.nowUtcMs - mpNowPostCool);
  assert(ctx.clockSamplingDeltaMs < 5_000, `Clock parity delta >= 5000ms: ${ctx.clockSamplingDeltaMs}ms`);

  ctx.markPassed({
    externalOrderId: extOrderId,
    step: "1　进单",
    entryAction: "运营台手动执行->现在拉单(sync_all)，工作站从模拟抖店拉单入云；冷却内验证拦截后再推进统一时钟 +16m",
    expected: "按外部单号查到唯一订单与包裹，TZ-SASA-01×1 实付 5800 分，状态 confirming 且冷却内不派单，+16m 后可派单",
    actual: `syncToast="${step1Ui.syncToast}"；唯一订单与包裹落库(5800 分)，冷却内保持 confirming，跨端时差 ${ctx.clockSamplingDeltaMs}ms`,
    relatedIds: `order=${ctx.targetOrderId}, pkg=${ctx.pkgId}`,
    evidence: `01-doudian-order.png, 02a-admin-online.png, 02b-step01-admin-synced.png, dispatchableAt=${formatCstDateTime(dispatchableAt1)}`,
    verdict: "通过",
  });

  ctx.setStep("2　派单");
  const explicitDispatchCron = await ctx.cloudDevCron("cron.dispatchTick");
  const snapStep2 = readDbSnapshot(ctx.cloud.dbFile);
  const pkgStep2 = (snapStep2.collections.orderPackages ?? []).find((p) => p._id === ctx.pkgId);
  assert(pkgStep2 && pkgStep2.status === "offered" && pkgStep2.assignedWeaverId === w1.userId && pkgStep2.reviewMode === "required");
  const offersForPkg = (snapStep2.collections.dispatchOffers ?? []).filter((o) => o.packageId === ctx.pkgId);
  assert.equal(offersForPkg.length, 1);
  assert.equal(offersForPkg[0]?.weaverId, w1.userId);
  assert.equal(Number(offersForPkg[0]?.expireAt) - Number(offersForPkg[0]?.offeredAt), 3_600_000);

  mp.wireWeaver(w1.openid, cloudOrigin, true);
  mp.nav("reLaunch", "/pages/workbench/index", ["--wait", "1"]);
  const wbData = await mp.waitForData<Record<string, unknown>>(
    "",
    (d) =>
      isRecord(d) &&
      ((isRecord(d.primaryOffer) && d.primaryOffer._id === ctx.pkgId) ||
        (Array.isArray(d.otherOffers) && d.otherOffers.some((o) => isRecord(o) && o._id === ctx.pkgId))),
    { timeoutMs: 12_000, label: "w1 workbench contains target offer" },
  );
  const isPrimaryOffer = isRecord(wbData.primaryOffer) && wbData.primaryOffer._id === ctx.pkgId;
  const otherOffersList = Array.isArray(wbData.otherOffers) ? (wbData.otherOffers as Array<Record<string, unknown>>) : [];
  const subOfferIdx = isPrimaryOffer ? -1 : otherOffersList.findIndex((o) => isRecord(o) && o._id === ctx.pkgId);
  const targetOfferCard = (isPrimaryOffer ? wbData.primaryOffer : otherOffersList[subOfferIdx]) as Record<string, unknown>;
  assert.equal(String(targetOfferCard.craftYuanShort), "28");
  assert.equal(targetOfferCard.isReadyStockReuse, false);
  mp.shotMp("03-step02-workbench-offer.jpg");

  ctx.markPassed({
    externalOrderId: extOrderId,
    step: "2　派单",
    entryAction: "推进统一时钟触发并复调真实 cron.dispatchTick，织女打开小程序新单页(/pages/workbench/index)",
    expected: "包裹为 offered，唯一指派测试织女，新单页收到同一件邀约并展示工价 28 元，有效期 60 分钟",
    actual: `包裹 status=offered，reviewMode=required，dispatchOffers=1 条且仅指派 ${w1.weaverNo}，展示 ¥${String(targetOfferCard.craftYuanShort)}`,
    relatedIds: `pkg=${ctx.pkgId}, weaver=${w1.userId}(${w1.weaverNo}), offer=${String(offersForPkg[0]?._id)}`,
    evidence: `03-step02-workbench-offer.jpg, explicitCron=${JSON.stringify(explicitDispatchCron)}`,
    verdict: "通过",
  });

  ctx.setStep("3　接单制作");
  if (isPrimaryOffer) {
    await mp.tapSlotted(".offer-hero-card .detail-link", 0, "workbench primary offer detail link");
  } else {
    await mp.tapSlotted(".offer-sub-hit", subOfferIdx, `workbench sub-offer[${subOfferIdx}]`);
  }
  await mp.waitForRoute("pages/offer-detail/index", 10_000);
  const offerDetailData = await mp.waitForData<Record<string, unknown>>(
    "",
    (v) => isRecord(v) && isRecord(v.pkg) && v.pkg._id === ctx.pkgId,
    { label: "offer-detail loaded" },
  );
  const offerDetailPkg = offerDetailData.pkg as Record<string, unknown>;
  assert.equal(String(offerDetailPkg.craftYuanShort), "28");
  assert.equal(offerDetailPkg.isReadyStockReuse, false);
  ctx.checkedRemainMin = assertUnifiedOfferCountdown(offerDetailData.remainMin);
  mp.shotMp("04-step03-offer-detail.jpg");

  mp.tapRaw('button.v10-cta[data-decision="accept"]');
  await mp.waitForRoute("pages/work/index", 10_000);
  const headMaking = await mp.waitForData<Record<string, unknown>>(
    "headWork",
    (v) => isRecord(v) && v._id === ctx.pkgId && v.status === "making",
    { timeoutMs: 10_000, label: "work headWork making" },
  );
  assert.equal(headMaking.isHeadMaking, true);
  mp.shotMp("05-step03-work-making.jpg");

  mp.tapRaw("button.v10-cta");
  await mp.waitForRoute("pages/pattern/index", 10_000);
  const patInit = await mp.waitForData<Record<string, unknown>>("", (d) => isRecord(d) && Boolean(d.currStep), { label: "pattern loaded" });
  const headPatternResp = await ctx.cloudInvoke<Record<string, unknown>>("weaver.getHeadPattern", { packageId: ctx.pkgId }, { app: "mp-weaver", openid: w1.openid });
  const dbPatternDoc = (readDbSnapshot(ctx.cloud.dbFile).collections.patterns ?? []).find((p) => p._id === "pat_sasa_01");

  let patternStepsWalked = 0;
  for (let i = 0; i < 20; i++) {
    if (mp.getData("isLastStep") === true) break;
    mp.tapRaw('button.next-round-btn[data-delta="1"]');
    patternStepsWalked++;
    await sleep(200);
  }
  assert.equal(mp.getData("isLastStep"), true, "Pattern must reach final step");
  const patVerified = assertExactPatternLoaded({
    pageData: patInit,
    headPatternResp,
    dbPatternDoc,
    walkedSteps: patternStepsWalked,
  });
  mp.shotMp("06-step03-pattern-last.jpg");

  mp.tapRaw("button.done-btn");
  await mp.waitForRoute("pages/submit/index", 10_000);
  const submitInit = await mp.waitForData<Record<string, unknown>>(
    "",
    (d) => isRecord(d) && d.step === "front" && d.packageId === ctx.pkgId,
    { label: "submit front entered from pattern" },
  );
  assert.equal(submitInit.reviewMode, "required");

  const pkgStep3 = (readDbSnapshot(ctx.cloud.dbFile).collections.orderPackages ?? []).find((p) => p._id === ctx.pkgId);
  assert.equal(pkgStep3?.status, "making");
  assert.equal(pkgStep3?.assignedWeaverId, w1.userId);
  assert(typeof pkgStep3?.acceptedAt === "number" && pkgStep3.acceptedAt > 0);

  ctx.markPassed({
    externalOrderId: extOrderId,
    step: "3　接单制作",
    entryAction: "从新单卡片点进详情页接单，自动进「干活」页打开图解，逐圈走到末步点「钩好了，去拍成品照」",
    expected: "新单倒计时 55-60 分钟；making；严格核验 pat_sasa_01 与 TZ-SASA-01 部件步数一致；真实进入交图页 front",
    actual: `倒计时 remainMin=${ctx.checkedRemainMin} 分钟；图解严格校验通过(pat_sasa_01 / ${patVerified.partNames.join("+")} / 共 ${patVerified.totalSteps} 步)`,
    relatedIds: `pkg=${ctx.pkgId}, weaver=${w1.userId}, pattern=pat_sasa_01`,
    evidence: `04-step03-offer-detail.jpg, 05-step03-work-making.jpg, 06-step03-pattern-last.jpg, remainMin=${ctx.checkedRemainMin}`,
    verdict: "通过",
  });

  ctx.setStep("4　交图");
  mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: "/assets/guides/front-ok.png", size: 3441, fileType: "image" }] });
  await mp.tapSlotted(".upload-inner", 0, "submit front photo upload");
  await mp.waitForData("step", (v) => v === "side", { timeoutMs: 10_000, label: "auto-advance to side step" });
  const frontFileId = String(mp.getData("frontOnScaleCard") || "");
  const frontHash = String(mp.getData("frontImageHash") || "");
  assert(frontFileId.startsWith("cloud://local-uploads/"));

  mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: "/assets/guides/side-ok.png", size: 2855, fileType: "image" }] });
  await mp.tapSlotted(".upload-inner", 0, "submit side photo upload");
  const sideFileId = await mp.waitForData<string>(
    "sidePlumpness",
    (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"),
    { timeoutMs: 10_000, label: "side photo uploaded" },
  );
  const sideHash = String(mp.getData("sideImageHash") || "");
  assert.notEqual(frontFileId, sideFileId);
  assert(frontHash && sideHash && frontHash !== sideHash);

  mp.tapRaw("button.v10-cta");
  await mp.waitForData("step", (v) => v === "photo_wait", { timeoutMs: 10_000, label: "submit photo_wait" });
  mp.shotMp("07-step04-photos-submitted.jpg");

  const snapStep4 = readDbSnapshot(ctx.cloud.dbFile);
  assert.equal((snapStep4.collections.orderPackages ?? []).find((p) => p._id === ctx.pkgId)?.status, "photo_review");
  const pkgReviews = (snapStep4.collections.photoReviews ?? []).filter((r) => r.targetId === ctx.pkgId && r.status === "pending");
  assert.equal(pkgReviews.length, 1);
  ctx.reviewId = String(pkgReviews[0]?._id ?? "");
  const revHashes = Array.isArray(pkgReviews[0]?.imageHashes) ? (pkgReviews[0].imageHashes as string[]) : [];
  assert.equal(new Set(revHashes).size, 2);

  ctx.markPassed({
    externalOrderId: extOrderId,
    step: "4　交图",
    entryAction: "交图页先后上传 front-ok.png 与 side-ok.png 两份不同图片并点「提交 2 张成品照」",
    expected: "包裹进入 photo_review，生成 1 条待审记录，双图哈希不同且新手未跳审",
    actual: `包裹 status=photo_review，待审记录 ${ctx.reviewId}，两图哈希独立(${frontHash.slice(0, 8)} vs ${sideHash.slice(0, 8)})`,
    relatedIds: `pkg=${ctx.pkgId}, review=${ctx.reviewId}`,
    evidence: `07-step04-photos-submitted.jpg, front=${path.basename(frontFileId)}, side=${path.basename(sideFileId)}`,
    verdict: "通过",
  });

  ctx.setStep("5　审核");
  mp.nav("switchTab", "/pages/income/index", ["--wait", "1"]);
  await mp.waitForData("payableYuan", (v) => typeof v === "string", { label: "income loaded before reviewer switch" });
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

  const pendingList = await mp.waitForData<Array<Record<string, unknown>>>(
    "pendingReviews",
    (arr) => Array.isArray(arr) && arr.some((r) => isRecord(r) && r._id === ctx.reviewId),
    { timeoutMs: 10_000, label: "reviewer pendingReviews contains target reviewId" },
  );
  const revIdx = pendingList.findIndex((r) => r._id === ctx.reviewId);
  const revSessionToken = String(mp.evalFn('function() { var a = getApp(); var s = (a && a.globalData && a.globalData.reviewerSession) || wx.getStorageSync("wxtz_reviewer_session"); return s && s.token ? s.token : ""; }') ?? "");
  assert(revSessionToken.length > 10, "Missing persisted reviewer session token");
  const rawPendingApi = await ctx.cloudInvoke<Record<string, unknown>>("reviewer.listPending", {}, { app: "mp-weaver", openid: "oid_staff_rev_01", reviewerToken: revSessionToken });
  const rawCardApi = await ctx.cloudInvoke<Record<string, unknown>>("reviewer.getCard", { reviewId: ctx.reviewId }, { app: "mp-weaver", openid: "oid_staff_rev_01", reviewerToken: revSessionToken });
  const weaverAndOrderForbidden = [w1.userId, w1.weaverNo, w1.realName, w1.phone, w1.openid, ctx.targetOrderId, extOrderId];

  await mp.tapSlotted(".queue-foot", revIdx, `reviewer queue-card[${revIdx}] (${ctx.reviewId})`);
  const activeCard = await mp.waitForData<Record<string, unknown>>(
    "activeCard",
    (v) => isRecord(v) && v._id === ctx.reviewId,
    { timeoutMs: 10_000, label: "activeCard opened for target reviewId" },
  );
  assertDeepBlindQcRedacted([rawPendingApi, pendingList, activeCard], [...weaverAndOrderForbidden, ctx.pkgId]);
  assertDeepBlindQcRedacted([rawCardApi], weaverAndOrderForbidden);
  assert.equal(rawCardApi.targetId, ctx.pkgId);
  assert(!("weaverId" in rawCardApi));

  const activePhotos = Array.isArray(activeCard.photos) ? (activeCard.photos as Array<{ key: string; url: string }>) : [];
  assert(activePhotos.length >= 2 && activePhotos[0]?.url && activePhotos[1]?.url);
  assert.notEqual(activePhotos[0].url, activePhotos[1].url);
  const [p1Resp, p2Resp] = await Promise.all([fetch(activePhotos[0].url), fetch(activePhotos[1].url)]);
  assert(p1Resp.ok && p2Resp.ok);
  assert.equal(Buffer.from(await p1Resp.arrayBuffer()).length, 3441);
  assert.equal(Buffer.from(await p2Resp.arrayBuffer()).length, 2855);

  await sleep(2300);
  assert.equal(mp.getData("minDwellReady"), true);
  assert.equal(mp.getData("hasPhotoError"), false);
  const initialCardOpenedAt = Number(mp.getData("cardOpenedAt") || 0);
  assert(initialCardOpenedAt > 0);
  const cardShotPath = mp.shotMp("08a-step05-reviewer-card.jpg");

  const step05Probe = `[SO_CONSOLE_PROBE_STEP05_${ctx.runId}]`;
  ctx.requiredConsoleMarkers.push(step05Probe);
  mp.evalFn(`function() { console.info(${JSON.stringify(step05Probe)}); return true; }`);
  await sleep(200);

  assert(mp.installRealPreviewSpy(), "Failed to install pass-through spy on wx.previewImage");
  assert(mp.installRealModalSpy(), "Failed to install pass-through spy on wx.showModal");

  await mp.tapSlotted(".slot-img", 0, "reviewer real native preview front photo");
  await sleep(600);
  const frontPreviewShotPath = mp.shotMp("08b-step05-preview-front.jpg");
  await mp.dismissMpPreviewOverlayViaCua("1");
  await sleep(300);
  const cardAfterFrontClose = mp.getData("activeCard");
  assert(isRecord(cardAfterFrontClose) && cardAfterFrontClose._id === ctx.reviewId && Number(mp.getData("cardOpenedAt")) === initialCardOpenedAt);

  await mp.tapSlotted(".slot-img", 1, "reviewer real native preview side photo");
  await sleep(600);
  const sidePreviewShotPath = mp.shotMp("08c-step05-preview-side.jpg");
  await mp.dismissMpPreviewOverlayViaCua("2");
  await sleep(300);
  const cardAfterSideClose = mp.getData("activeCard");
  assert(isRecord(cardAfterSideClose) && cardAfterSideClose._id === ctx.reviewId && Number(mp.getData("cardOpenedAt")) === initialCardOpenedAt);
  const afterCloseShotPath = mp.shotMp("08c2-step05-preview-closed-natural.jpg");

  const previewSpySnap = mp.readPreviewSpy();
  const previewCheck = assertRealPreviewSpyAndShots({
    spy: previewSpySnap,
    expectedUrls: [activePhotos[0].url, activePhotos[1].url],
    cardShotBytes: fs.readFileSync(cardShotPath),
    frontPreviewShotBytes: fs.readFileSync(frontPreviewShotPath),
    sidePreviewShotBytes: fs.readFileSync(sidePreviewShotPath),
  });
  const closedShotHash = sha256Hex(fs.readFileSync(afterCloseShotPath));
  assert.notEqual(closedShotHash, previewCheck.shotHashes[1]);
  assert.notEqual(closedShotHash, previewCheck.shotHashes[2]);
  ctx.previewAudit = { spy: previewSpySnap, shotHashes: previewCheck.shotHashes, closedShotHash };

  assert.equal(mp.getData("minDwellReady"), true);
  mp.tapRaw('button.v-exquisite[data-verdict="exquisite"]');
  await mp.waitForData("activeCard", (v) => !isRecord(v) || v._id !== ctx.reviewId, { timeoutMs: 8000, label: "review verdict submitted" });
  const hasOpenReviewCard = (v: unknown): boolean => isRecord(v) && typeof v._id === "string" && v._id.length > 0;
  if (hasOpenReviewCard(mp.getData("activeCard"))) {
    const sr = mp.queryBoundingRects(".summary-strip")[0];
    assert(sr && sr.width > 0);
    mp.ideObj("automation_element_action", ["--project", WEAVER_PROJ, "--action", "tap", "--x", String(Math.round(sr.right - 36)), "--y", String(Math.round(sr.top + sr.height / 2))]);
    await mp.waitForData("activeCard", (v) => !hasOpenReviewCard(v), { timeoutMs: 6000, label: "back to queue list" });
  }
  const pendingAfter = mp.getData("pendingReviews");
  assert(Array.isArray(pendingAfter) && !pendingAfter.some((r) => isRecord(r) && r._id === ctx.reviewId));
  mp.shotMp("08d-step05-reviewer-queue-cleared.jpg");

  await mp.tapSlotted(".rev-header .brand-act", 0, "exit reviewer");
  await sleep(500);
  mp.shotMp("08e-step05-reviewer-exit-modal.jpg");
  await mp.clickMpNativeModalConfirmViaCua("确认退出");
  await mp.waitForRoute("pages/income/index", 8000);
  ctx.modalAudit = assertRealModalSpy(mp.readModalSpy(), 1);
  const postExitRevToken = String(mp.evalFn('function() { var a = getApp(); var s = (a && a.globalData && a.globalData.reviewerSession) || wx.getStorageSync("wxtz_reviewer_session"); return s && s.token ? s.token : ""; }') ?? "");
  assert.equal(postExitRevToken, "");

  mp.wireWeaver(w1.openid, cloudOrigin);
  mp.nav("switchTab", "/pages/work/index", ["--wait", "1"]);
  await mp.waitForRoute("pages/work/index", 8000);
  await mp.waitForData("headWork", (v) => isRecord(v) && v._id === ctx.pkgId && v.status === "awaiting_seal", { timeoutMs: 10_000, label: "w1 work headWork awaiting_seal" });
  assert(mp.findWorkingSelector(['button.v10-cta[data-step="seal"]'], "work enter-seal CTA"));
  mp.shotMp("09-step05-work-awaiting-seal.jpg");

  const snapStep5 = readDbSnapshot(ctx.cloud.dbFile);
  assert.equal((snapStep5.collections.photoReviews ?? []).find((r) => r._id === ctx.reviewId)?.status, "approved");
  assert.equal((snapStep5.collections.orderPackages ?? []).find((p) => p._id === ctx.pkgId)?.status, "awaiting_seal");

  ctx.markPassed({
    externalOrderId: extOrderId,
    step: "5　审核",
    entryAction: "经「我的->关于->5连点」登录 rev_01，深查脱敏与两图加载，真实放大两图并原生点击关闭回到原审图卡，判「很精致」后真实弹窗确认退出",
    expected: "全量盲审接口零泄露；真实 wx.previewImage 两次放大并原生关闭回原卡；真实 wx.showModal 确认退出并清空会话；包裹 awaiting_seal",
    actual: `盲审 0 泄露；未 mock 预览与弹窗，保持同一 cardOpenedAt=${initialCardOpenedAt}；会话已清空，包裹 awaiting_seal`,
    relatedIds: `pkg=${ctx.pkgId}, review=${ctx.reviewId}, reviewer=rev_01`,
    evidence: "08a-step05-reviewer-card.jpg, 08b-step05-preview-front.jpg, 08c-step05-preview-side.jpg, 08c2-step05-preview-closed-natural.jpg, 08d-step05-reviewer-queue-cleared.jpg, 08e-step05-reviewer-exit-modal.jpg, 09-step05-work-awaiting-seal.jpg",
    verdict: "通过",
  });

  ctx.setStep("6　封袋");
  mp.tapRaw('button.v10-cta[data-step="seal"]');
  await mp.waitForRoute("pages/submit/index", 10_000);
  await mp.waitForData("step", (v) => v === "seal", { timeoutMs: 8000, label: "submit seal step from work" });
  ctx.step6EtaText = String(mp.getData("douyinSealEtaText") || "");

  mp.mockWx("scanCode", { errMsg: "scanCode:ok", result: bagCode, scanType: "QR_CODE" });
  await mp.tapSlotted(".act-title", 0, "seal scan bag code");
  await mp.waitForData("bagStickerCode", (v) => v === bagCode, { timeoutMs: 8000, label: "bagStickerCode scanned" });

  const sealPngBuf = makeSolidPng(24, 24, [45, 138, 92]);
  const sealLocalPath = mp.stageDistinctSealPngInMp(sealPngBuf.toString("base64"));
  mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: sealLocalPath, size: sealPngBuf.length, fileType: "image" }] });
  await mp.tapSlotted(".act-title", 1, "seal upload 3rd distinct seal photo");
  const sealedFileId = await mp.waitForData<string>(
    "sealedPhotoFileId",
    (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"),
    { timeoutMs: 10_000, label: "sealedPhotoFileId uploaded" },
  );
  mp.shotMp("10a-step06-bag-seal-form.jpg");

  mp.tapRaw("button.v10-cta");
  await mp.waitForData("step", (v) => v === "douyin_wait", { timeoutMs: 10_000, label: "douyin_wait after seal" });
  ctx.touchMpFetch();
  mp.shotMp("10b-step06-douyin-wait.jpg");

  const uploadsDir = path.join(ctx.cloudDataDir, "uploads");
  const readUploaded = (fid: string) => fs.readFileSync(path.join(uploadsDir, path.basename(fid.replace(/^cloud:\/\/local-uploads\//, ""))));
  ctx.threePhotoAudit = assertDistinctThreePhotos({
    frontBytes: readUploaded(frontFileId),
    sideBytes: readUploaded(sideFileId),
    sealBytes: readUploaded(sealedFileId),
  });

  const snapStep6 = readDbSnapshot(ctx.cloud.dbFile);
  const pkgStep6 = (snapStep6.collections.orderPackages ?? []).find((p) => p._id === ctx.pkgId);
  assert.equal(pkgStep6?.status, "ready_to_ship");
  assert.equal(pkgStep6?.bagQrCode, bagCode);
  ctx.sealedCloudUpdatedAtMs = Number(pkgStep6?.updatedAt ?? 0);
  const shipStep6 = (snapStep6.collections.shipments ?? []).find((s) => s.packageId === ctx.pkgId);
  assert(!shipStep6 || !shipStep6.trackingNo);
  const stickerStep6 = (snapStep6.collections.bagStickers ?? []).find((b) => b.code === bagCode);

  const step6Admin = await ctx.runAdminEgo<{ readyBtnText: string }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    await page.reload();
    await page.waitForFunction(() => !document.body.classList.contains("helper-offline"), undefined, { timeout: 15000 });
    await page.waitForFunction(() => Boolean(document.querySelector('button[data-wave="dispatch_all"]')), undefined, { timeout: 10000 });
    await page.waitForTimeout(300);
    const readyBtnText = await page.evaluate(() => document.querySelector('button[data-wave="dispatch_all"]')?.textContent?.trim() || "");
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "11-step06-admin-ready-to-ship.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ readyBtnText }), "utf8");
  `, 60_000);
  ctx.screenshots.push("11-step06-admin-ready-to-ship.png");

  assertStrictBagBindingAndAdminReadyCount({
    stickerDoc: stickerStep6,
    pkgId: ctx.pkgId,
    weaverId: w1.userId,
    readyBtnText: step6Admin.readyBtnText,
    expectedCount: 1,
  });

  ctx.markPassed({
    externalOrderId: extOrderId,
    step: "6　封袋",
    entryAction: "从织女「干活」页点进装袋，扫袋码并上传第三份独立封口照提交",
    expected: "三张照片落盘字节与哈希互异；boundPackageId===pkgId；运营台精确展示「现在发件（1）」；取件提示与截单规则一致",
    actual: `三图字节 ${ctx.threePhotoAudit.sizes.join("/")}B 哈希互异；boundPackageId=${ctx.pkgId}；运营台 "${step6Admin.readyBtnText}"`,
    relatedIds: `pkg=${ctx.pkgId}, bag=${bagCode}`,
    evidence: "10a-step06-bag-seal-form.jpg, 10b-step06-douyin-wait.jpg, 11-step06-admin-ready-to-ship.png",
    verdict: "通过",
  });

  ctx.setStep("7　在线寄件");
  const sealCstDate = new Date(ctx.sealedCloudUpdatedAtMs + 8 * 3600_000);
  const sealCstMins = sealCstDate.getUTCHours() * 60 + sealCstDate.getUTCMinutes();
  const outsideSameDayWindow = sealCstMins < 8 * 60 + 30 || sealCstMins > 15 * 60 + 25;
  const outsideModeLabel = sealCstMins < 8 * 60 + 30 ? "single_weaver_before_0830_open" : "single_weaver_after_1525_cutoff";
  const singleWeaverSel = `button[data-ship-weaver="${w1.userId}"]`;
  const step7Ui = await ctx.runAdminEgo<{ dispatchToast: string; modeUsed: string }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    let modeUsed = "dispatch_all";
    const weaverSel = ${JSON.stringify(singleWeaverSel)};
    if (${JSON.stringify(outsideSameDayWindow)}) {
      modeUsed = ${JSON.stringify(outsideModeLabel)};
      const hasWeaverBtn = await page.evaluate((sel) => Boolean(document.querySelector(sel)), weaverSel);
      if (!hasWeaverBtn) {
        await openManualMenu(page);
        const detailsAlreadyOpen = await page.evaluate(() => Boolean(document.querySelector("#manualMenuPopover details")?.hasAttribute("open")));
        if (!detailsAlreadyOpen) {
          await page.click("#manualMenuPopover details > summary");
          await page.waitForSelector("#manualMenuPopover details[open] button[data-toggle-weavers]", { timeout: 5000 });
        }
        await page.click('#manualMenuPopover details[open] button[data-toggle-weavers]');
        await page.waitForSelector(weaverSel, { timeout: 10000 });
      }
      await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
      await page.click(weaverSel);
    } else {
      await openManualMenu(page);
      await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
      await page.click('#manualMenuPopover button[data-wave="dispatch_all"]');
    }
    await page.waitForTimeout(400);
    const hasConfirm = await page.evaluate(() => Boolean(document.querySelector("#confirmModal[open] #btnCfmOk")));
    if (hasConfirm) await page.click("#confirmModal[open] #btnCfmOk");
    await page.waitForFunction(({ sel, isOutside }) => {
      const toastShown = Boolean(document.querySelector("#toast.show"));
      const t = document.querySelector("#toastText")?.textContent || "";
      if (!toastShown || !t.includes("发件波次完成") || !t.includes("回读运单")) return false;
      if (isOutside) return t.includes("成功 1 人") && !document.querySelector(sel);
      return true;
    }, { sel: weaverSel, isOutside: ${JSON.stringify(outsideSameDayWindow)} }, { timeout: 60000 });
    const dispatchToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    await page.waitForTimeout(400);
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "12-step07-admin-dispatched.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ dispatchToast, modeUsed }), "utf8");
  `, 90_000);
  ctx.screenshots.push("12-step07-admin-dispatched.png");

  const cardWithWaybill = await waitForCondition(async () => {
    const c = await ctx.cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: extOrderId });
    return c.trackingNo ? c : null;
  }, { timeoutMs: 15_000, pollMs: 300, label: "waybill synced to cloud DB" });
  ctx.bookedTrackingNo = cardWithWaybill.trackingNo ?? "";
  assert(ctx.bookedTrackingNo, "Missing bookedTrackingNo");

  const twinState7 = await ctx.chaosState();
  assert.equal(twinState7.submittedOnlinePosts.length, 1);
  assert.deepEqual(twinState7.submittedOnlinePosts[0]?.orderIds, [extOrderId]);
  assert.deepEqual(twinState7.submittedOnlinePosts[0]?.trackingNos, [ctx.bookedTrackingNo]);

  const twinParcels7 = await fetchJson<{ code: number; data?: { list?: Array<{ trackNo: string; deliveryTime: number }> } }>(
    `${twinOrigin}/shopuser/power/getPackageList?page=1&pageSize=100`,
  );
  const twinParcel7 = twinParcels7.json.data?.list?.find((p) => p.trackNo === ctx.bookedTrackingNo);
  assert(twinParcel7, `Booked parcel ${ctx.bookedTrackingNo} missing in Twin`);
  ctx.bookedDeliverySec = Number(twinParcel7.deliveryTime);

  const snapStep7 = readDbSnapshot(ctx.cloud.dbFile);
  const pkgStep7 = (snapStep7.collections.orderPackages ?? []).find((p) => p._id === ctx.pkgId);
  const shipStep7 = (snapStep7.collections.shipments ?? []).find((s) => s.packageId === ctx.pkgId);
  const accStep7 = (snapStep7.collections.weaverAccounts ?? []).find((a) => a.userId === w1.userId);
  assert.equal(pkgStep7?.status, "ready_to_ship");
  assert(shipStep7 && shipStep7.trackingNo === ctx.bookedTrackingNo && shipStep7.status === "pickup_scheduled");
  assert(ctx.bookedDeliverySec * 1000 >= Number(pkgStep7?.acceptedAt ?? 0));
  ctx.bookedCloudUpdatedAtMs = Number(shipStep7.updatedAt ?? 0);
  assert.equal(Number(accStep7?.yarnPoolBalanceFen ?? 0), 0);
  assert.equal(Number(accStep7?.payableBalanceFen ?? 0), 0);

  ctx.markPassed({
    externalOrderId: extOrderId,
    step: "7　在线寄件",
    entryAction: outsideSameDayWindow
      ? "08:30–15:25 CST 常规窗口外从运营台真实点击「手动执行->更多工具->按织女单发->单发」并确认"
      : "运营台手动执行->现在发件(dispatch_all)并确认",
    expected: "抖店 1 次成功预约且 deliveryTime >= acceptedAt，运单 pickup_scheduled，包裹 ready_to_ship，双余额 0",
    actual: `dispatchToast="${step7Ui.dispatchToast}" (mode=${step7Ui.modeUsed})；运单 ${ctx.bookedTrackingNo}`,
    relatedIds: `pkg=${ctx.pkgId}, ship=${String(shipStep7._id)}, track=${ctx.bookedTrackingNo}`,
    evidence: "12-step07-admin-dispatched.png, twinSubmittedPosts=1",
    verdict: "通过",
  });

  ctx.setStep("8　核对面单");
  await ctx.waitMpCacheExpiry();
  mp.nav("switchTab", "/pages/work/index", ["--wait", "1"]);
  await mp.waitForRoute("pages/work/index", 8000);
  const headReady = await mp.waitForData<Record<string, unknown>>(
    "headWork",
    (v) => isRecord(v) && v._id === ctx.pkgId && v.status === "ready_to_ship",
    { timeoutMs: 10_000, label: "w1 work headWork ready_to_ship" },
  );
  assert.equal(headReady.labelVerified, false);
  mp.tapRaw('button.v10-cta[data-status="ready_to_ship"]');
  await mp.waitForRoute("pages/submit/index", 10_000);
  await mp.waitForData("boundTrackingNo", (v) => v === ctx.bookedTrackingNo, { timeoutMs: 10_000, label: "mp-weaver shows bookedTrackingNo" });
  ctx.step8EtaText = String(mp.getData("expectedPickupText") || "");
  assertConsistentPickupEta(ctx.step6EtaText, ctx.step8EtaText, ctx.sealedCloudUpdatedAtMs);

  mp.mockWx("scanCode", { errMsg: "scanCode:ok", result: ctx.bookedTrackingNo, scanType: "BARCODE" });
  mp.tapRaw('button.v10-cta[data-kind="douyin"]');
  await mp.waitForData("labelVerified", (v) => v === true, { timeoutMs: 8000, label: "labelVerified === true" });
  ctx.touchMpFetch();
  mp.shotMp("13-step08-waybill-verified.jpg");

  const snapStep8 = readDbSnapshot(ctx.cloud.dbFile);
  const pkgStep8 = (snapStep8.collections.orderPackages ?? []).find((p) => p._id === ctx.pkgId);
  const shipStep8 = (snapStep8.collections.shipments ?? []).find((s) => s.packageId === ctx.pkgId);
  ctx.labelVerifiedAtMs = Number(shipStep8?.labelVerifiedAt ?? 0);
  assert(ctx.labelVerifiedAtMs >= ctx.bookedCloudUpdatedAtMs);
  assert.equal(shipStep8?.status, "pickup_scheduled");
  assert.equal(pkgStep8?.status, "ready_to_ship");

  ctx.markPassed({
    externalOrderId: extOrderId,
    step: "8　核对面单",
    entryAction: "从「干活」页进入该袋，以模拟抖店生成的条码扫码提交",
    expected: "小程序显示同运单，预计取件文案与第 6 步一致；写入 labelVerifiedAt，未揽收前不进入 shipped",
    actual: `boundTrackingNo=${ctx.bookedTrackingNo}，取件提示一致，labelVerifiedAt=${formatCstDateTime(ctx.labelVerifiedAtMs)}`,
    relatedIds: `pkg=${ctx.pkgId}, ship=${String(shipStep8?._id)}, track=${ctx.bookedTrackingNo}`,
    evidence: `13-step08-waybill-verified.jpg, labelVerifiedAt=${ctx.labelVerifiedAtMs}`,
    verdict: "通过",
  });

  ctx.setStep("9　揽收");
  const nowBeforePickupMs = await ctx.getCloudNowMs();
  ctx.collectSec = Math.ceil(Math.max(nowBeforePickupMs, ctx.labelVerifiedAtMs, ctx.bookedCloudUpdatedAtMs, ctx.bookedDeliverySec * 1000) / 1000) + 60;
  await ctx.advanceUnifiedClock(120_000, "advance past courier pickup time");

  await ctx.chaosPost("/__chaos/seed", {
    parcels: [{
      trackNo: ctx.bookedTrackingNo,
      express: "yunda",
      expressName: "韵达快递",
      deliveryTime: ctx.bookedDeliverySec,
      collectTime: ctx.collectSec,
      signTime: 0,
      updateTime: ctx.collectSec,
      packageState: 1,
      packageStateDesc: "已揽收",
      online_send_track_status: "collected",
      deliver_goods_status: "deliver_goods_finish",
      buttons: ["view_detail"],
      orderList: [{ shop_order_id: extOrderId, orderId: extOrderId, skuOrderInfoList: [{ sku_order_id: extOrderId, skuOrderId: extOrderId }] }],
      exceptionList: [],
    }],
  });

  const twinBillsRes = await fetchJson<{ code: number; data?: { list?: Array<{ id: string; chargeNo?: string; logisticsNo?: string; settlementAmount: number }> } }>(
    `${twinOrigin}/api/sc/onlinedeliver/settlement/QuerySettlementList?page=1&pageSize=200`,
  );
  const twinBillsForTrack = (twinBillsRes.json.data?.list ?? []).filter((b) => (b.chargeNo || b.logisticsNo) === ctx.bookedTrackingNo);
  const dedupTwinBills = new Map<string, number>();
  for (const b of twinBillsForTrack) dedupTwinBills.set(String(b.id), Number(b.settlementAmount));
  const twinNetFreightFen = [...dedupTwinBills.values()].reduce((a, b) => a + b, 0);
  assert.equal(dedupTwinBills.size, 1);
  assert.equal(twinNetFreightFen, 350);

  const rec9Wave1 = await ctx.runVerifiedAdminReconcileWave("step09-pickup-round1");
  assert(
    String(rec9Wave1.logisticsAudit.summary ?? "").includes("实揽发货 1 单") &&
      String(rec9Wave1.logisticsAudit.summary ?? "").includes("签收 0 单"),
  );
  const rec9Wave2 = await ctx.runVerifiedAdminReconcileWave("step09-pickup-round2", "14-step09-admin-pickup-reconciled.png");
  assert(
    String(rec9Wave2.logisticsAudit.summary ?? "").includes("实揽发货 0 单") &&
      String(rec9Wave2.logisticsAudit.summary ?? "").includes("签收 0 单"),
  );

  const snapStep9 = rec9Wave2.snap;
  ctx.step9AuditLen = (snapStep9.collections.auditLog ?? []).length;
  const pkgStep9 = (snapStep9.collections.orderPackages ?? []).find((p) => p._id === ctx.pkgId);
  const shipStep9 = (snapStep9.collections.shipments ?? []).find((s) => s.packageId === ctx.pkgId);
  const accStep9 = (snapStep9.collections.weaverAccounts ?? []).find((a) => a.userId === w1.userId);
  const yarnEntries9 = (snapStep9.collections.ledgerEntries ?? []).filter((e) => e._id === `accrue_yarn:${ctx.pkgId}` || (e.eventType === "yarn_accrue_ship" && e.bizId === ctx.pkgId));

  assert.equal(pkgStep9?.status, "shipped");
  assert.equal(shipStep9?.status, "in_transit");
  const pickedUpAtMs = Number(shipStep9?.pickedUpAt ?? 0);
  assert.equal(pickedUpAtMs, ctx.collectSec * 1000);
  assert.equal(Number(pkgStep9?.shippedAt ?? 0), pickedUpAtMs);
  assert(Number(pkgStep9?.acceptedAt ?? 0) < ctx.sealedCloudUpdatedAtMs && ctx.sealedCloudUpdatedAtMs <= ctx.bookedCloudUpdatedAtMs && ctx.bookedCloudUpdatedAtMs <= ctx.labelVerifiedAtMs && ctx.labelVerifiedAtMs < pickedUpAtMs);
  assert.equal(yarnEntries9.length, 1);
  assert.equal(Number(accStep9?.yarnPoolBalanceFen ?? 0), 400);
  assert.equal(Number(accStep9?.payableBalanceFen ?? 0), 0);

  const shipCostFen = Number(shipStep9?.shippingCostFen ?? 0);
  const { ledgerShipNetFen } = assertFreightReconciliationDelta({
    externalNetFreightFen: twinNetFreightFen,
    shipmentShippingCostFen: shipCostFen,
    ledgerEntries: snapStep9.collections.ledgerEntries ?? [],
    pkgId: ctx.pkgId,
  });
  ctx.freightAudit = { twinNetFreightFen, shipmentShippingCostFen: shipCostFen, ledgerShipNetFen };

  writeRedactedJson(path.join(outDir, "db-snapshot-step09-core-fulfillment.json"), snapStep9, extOrderId);
  ctx.coreFulfillmentPassed = true;

  ctx.markPassed({
    externalOrderId: extOrderId,
    step: "9　揽收",
    entryAction: "模拟抖店补入晚于预约与扫码的揽收时间，运营台连续两次执行「现在对账(reconcile)」",
    expected: "包裹 shipped、运单 in_transit、时序严格递增；毛线 +4 元唯一，应付 0；运费净额 350 分三方一致",
    actual: `包裹 shipped、运单 in_transit，毛线 400 分唯一、应付 0；抖店账单=运单=分录=350 分`,
    relatedIds: `pkg=${ctx.pkgId}, ship=${String(shipStep9?._id)}, bill=${[...dedupTwinBills.keys()].join(",")}, ledger=accrue_yarn:${ctx.pkgId},ship_fee:${ctx.pkgId}`,
    evidence: "14-step09-admin-pickup-reconciled.png, db-snapshot-step09-core-fulfillment.json, reconcileCount=2",
    verdict: "通过",
  });
}
