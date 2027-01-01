import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  asFen,
  asLedgerEntryId,
  asUserId,
  type LedgerEntryDoc,
  type WeaverAccountDoc,
} from "@wxtz/shared";
import { InMemoryDb } from "../../packages/cloud/src/index.ts";
import { postLedgerPair } from "../../packages/cloud/src/kit/ledger.ts";
import { weaverAccountId } from "../../packages/cloud/src/kit/ids.ts";
import {
  fetchJson,
  readDbSnapshot,
  sleep,
  waitForCondition,
  type IsolatedServerHandle,
} from "../sim/_lib/cloudSim.ts";
import type { SimWeaverSpec } from "../sim/_lib/twinFixtures.ts";
import type { ChaosState } from "../sim/_lib/twinStack.ts";
import {
  assertRawSupplierYarnCsvMatchesAddress,
  deriveP105Step10WeekKey,
} from "./p1YarnClaimHelpers.ts";
import { runP1YarnClaimStep11Settle, runP1YarnClaimWave2PhotoAndQc } from "./p1YarnClaimStages.ts";
import { makeSolidPng, redactText, writeRedactedJson } from "./redaction.ts";
import type { MpDriver, VerifiedReconcileWaveResult } from "./runtimeAndDrivers.ts";
import {
  ADDITIONAL_TEST_CARDS,
  TARGET_TEST_BANK_NAME,
  TARGET_TEST_CARD_NO,
  isRecord,
  type ModalSpySnapshot,
  type StepRecord,
} from "./types.ts";

const CLAIM_WEAVER_CARD_NO = ADDITIONAL_TEST_CARDS[0];

export interface P1YarnClaimBranchRuntime {
  key: "control" | "claimBatchA" | "claimBatchB";
  externalOrderId: string;
  orderId: string;
  packageId: string;
  fulfillWeaver: SimWeaverSpec;
  reviewId: string;
  bagCode: string;
  trackingNo: string;
  deliverySec: number;
  qty: number;
}

export interface P1YarnClaimPostShipContext {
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
  branches: P1YarnClaimBranchRuntime[];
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

export interface P1YarnClaimPostShipResult {
  batchId: string;
  seedReturnedFen: number;
  externalSignMs: number;
  reconcileNowMs: number;
  finalReconcile: Record<string, unknown>;
  modalAudit: ModalSpySnapshot;
  yarnClaimSummary: {
    claimId: string;
    weekKey: string;
    nextWeekKey: string;
    step10ProbeAtMs: number;
    exportBatchId: string;
    sendAddrId: string;
    fulfillWeaverId: string;
  };
}

function buildActiveParcel(br: P1YarnClaimBranchRuntime, collectSec: number, signSec: number) {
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

export async function runP1YarnClaimPostQcSteps(ctx: P1YarnClaimPostShipContext): Promise<P1YarnClaimPostShipResult> {
  const {
    runId, outDir, twinOrigin, cloudOrigin, adminEgoSpace,
    allowedOrderIds, cloud, branches, mp, screenshots,
  } = ctx;
  const control = branches[0]!;
  const claimA = branches[1]!;
  const claimB = branches[2]!;
  const extControlId = control.externalOrderId;
  const wControl = control.fulfillWeaver;
  const wClaim = claimA.fulfillWeaver;

  const sealPackageOnMp = async (br: P1YarnClaimBranchRuntime, sealSz: number, sealRgb: [number, number, number]) => {
    mp.wireWeaver(br.fulfillWeaver.openid, cloudOrigin, true);
    mp.nav("reLaunch", "/pages/work/index", ["--wait", "1"]);
    const hw = await mp.waitForData<Record<string, unknown>>(
      "headWork",
      (v) => isRecord(v) && v.status === "awaiting_seal",
      { timeoutMs: 12_000, label: `${br.key} headWork awaiting_seal` },
    );
    const activeId = String(hw._id);
    if (activeId !== br.packageId) {
      await mp.tapSlotted(".queued-stack >>> .queued-dock", 0, `${br.key} open queue drawer`);
      await mp.waitForData("showQueueDrawer", (v) => v === true, { timeoutMs: 5000, label: `${br.key} queue drawer open` });
      await sleep(250);
      mp.tapRaw(`button.q-ret-btn.brand-btn[data-id="${br.packageId}"]`);
    } else {
      mp.tapRaw('button.v10-cta[data-step="seal"]');
    }
    await mp.waitForRoute("pages/submit/index", 10_000);
    await mp.waitForData("step", (v) => v === "seal", { timeoutMs: 8000, label: `${br.key} seal step` });
    mp.mockWx("scanCode", { errMsg: "scanCode:ok", result: br.bagCode, scanType: "QR_CODE" });
    await mp.tapSlotted(".act-title", 0, `${br.key} scan bag code`);
    await mp.waitForData("bagStickerCode", (v) => v === br.bagCode, { timeoutMs: 8000, label: `${br.key} bag code scanned` });
    const sealBuf = makeSolidPng(sealSz, sealSz, sealRgb);
    const sealMpPath = ctx.stagePngInMp(`p105-${br.key}-seal.png`, sealBuf);
    mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: sealMpPath, size: sealBuf.length, fileType: "image" }] });
    await mp.tapSlotted(".act-title", 1, `${br.key} upload seal photo`);
    await mp.waitForData("sealedPhotoFileId", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { timeoutMs: 10_000, label: `${br.key} seal photo uploaded` });
    mp.tapRaw("button.v10-cta");
    await mp.waitForData("step", (v) => v === "douyin_wait", { timeoutMs: 10_000, label: `${br.key} douyin_wait` });
    ctx.touchMpFetch();
  };

  const verifyWaybillOnMp = async (br: P1YarnClaimBranchRuntime) => {
    mp.wireWeaver(br.fulfillWeaver.openid, cloudOrigin, true);
    mp.nav("reLaunch", "/pages/work/index", ["--wait", "1"]);
    const hw = await mp.waitForData<Record<string, unknown>>(
      "headWork",
      (v) => isRecord(v) && typeof v._id === "string",
      { timeoutMs: 12_000, label: `${br.key} work loaded for verify` },
    );
    if (String(hw._id) === br.packageId) {
      mp.tapRaw('button.v10-cta[data-status="ready_to_ship"]');
    } else {
      await mp.tapSlotted(".queued-stack >>> .queued-dock", 0, `${br.key} open queue drawer for verify`);
      await mp.waitForData("showQueueDrawer", (v) => v === true, { timeoutMs: 5000, label: `${br.key} queue drawer` });
      await sleep(250);
      mp.tapRaw(`button.q-ret-btn.brand-btn[data-id="${br.packageId}"]`);
    }
    await mp.waitForRoute("pages/submit/index", 10_000);
    await mp.waitForData("boundTrackingNo", (v) => v === br.trackingNo, { timeoutMs: 10_000, label: `${br.key} boundTrackingNo` });
    mp.mockWx("scanCode", { errMsg: "scanCode:ok", result: br.trackingNo, scanType: "BARCODE" });
    mp.tapRaw('button.v10-cta[data-kind="douyin"]');
    await mp.waitForData("labelVerified", (v) => v === true, { timeoutMs: 8000, label: `${br.key} labelVerified` });
    ctx.touchMpFetch();
  };

  const dispatchBookedOnAdmin = async (targets: readonly P1YarnClaimBranchRuntime[], expectedReadyBtn: string, readyShot: string, doneShot: string) => {
    const readyUi = await ctx.runAdminEgo<{ readyBtnText: string }>(`
      const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
      const page = task.page("p1");
      await page.reload();
      await page.waitForFunction(() => !document.body.classList.contains("helper-offline") && Boolean(document.querySelector('button[data-wave="dispatch_all"]')), undefined, { timeout: 20000 });
      await page.waitForTimeout(300);
      const readyBtnText = await page.evaluate(() => document.querySelector('button[data-wave="dispatch_all"]')?.textContent?.trim() || "");
      await page.screenshot({ path: ${JSON.stringify(path.join(outDir, readyShot))} });
      fs.writeFileSync(OUT_FILE, JSON.stringify({ readyBtnText }), "utf8");
    `, 60_000);
    screenshots.push(readyShot);
    assert.equal(readyUi.readyBtnText, expectedReadyBtn, `Expected ${expectedReadyBtn}, got "${readyUi.readyBtnText}"`);

    const lastSealedAtMs = Math.max(
      ...targets.map((br) => Number((readDbSnapshot(cloud.dbFile).collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.updatedAt ?? 0)),
    );
    const sealCst = new Date(lastSealedAtMs + 8 * 3600_000);
    const sealCstMins = sealCst.getUTCHours() * 60 + sealCst.getUTCMinutes();
    const outsideWindow = sealCstMins < 8 * 60 + 30 || sealCstMins > 15 * 60 + 25;
    if (outsideWindow) {
      for (const br of targets) {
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
          await page.screenshot({ path: ${JSON.stringify(path.join(outDir, doneShot))} });
          fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");
        `, 90_000);
      }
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
        await page.screenshot({ path: ${JSON.stringify(path.join(outDir, doneShot))} });
        fs.writeFileSync(OUT_FILE, JSON.stringify({ dispatchToast }), "utf8");
      `, 120_000);
    }
    screenshots.push(doneShot);

    for (const br of targets) {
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
    for (const br of targets) {
      const tp = twinParcels.json.data?.list?.find((p) => p.trackNo === br.trackingNo);
      assert(tp, `${br.key}: missing parcel ${br.trackingNo} in Twin`);
      br.deliverySec = Number(tp.deliveryTime);
    }
  };

  ctx.setStep("4　首批双单封袋、预约快递与核对面单");
  await sealPackageOnMp(control, 32, [195, 85, 115]);
  await sealPackageOnMp(claimA, 34, [85, 155, 55]);
  await dispatchBookedOnAdmin([control, claimA], "现在发件（2）", "11-step04-admin-ready-2.png", "12-step04-admin-dispatched-2.png");
  await ctx.waitMpCacheExpiry();
  await verifyWaybillOnMp(control);
  await verifyWaybillOnMp(claimA);
  mp.shotMp("13-step04-waybill-verified.jpg");
  ctx.markPassed({
    externalOrderId: extControlId,
    step: "4　首批双单封袋、预约快递与核对面单",
    entryAction: "对照单与领线织女3件单先封袋预约快递并核对面单（留1件单待第6步凑团）",
    expected: "2笔独立运单回读并核单成功，claimBatchB 保持 making",
    actual: `2笔运单已核验：control=${control.trackingNo}, claimBatchA=${claimA.trackingNo}`,
    relatedIds: `${control.bagCode}/${control.trackingNo}, ${claimA.bagCode}/${claimA.trackingNo}`,
    evidence: "11-step04-admin-ready-2.png, 12-step04-admin-dispatched-2.png, 13-step04-waybill-verified.jpg",
    verdict: "通过",
  });

  ctx.setStep("5　首波揽收未满3团预选保存与门槛拦截");
  const nowBeforePickup1 = await ctx.getCloudNowMs();
  const collectSec1 = Math.ceil(Math.max(nowBeforePickup1, control.deliverySec * 1000, claimA.deliverySec * 1000) / 1000) + 60;
  await ctx.advanceUnifiedClock(120_000, "advance past wave1 pickup time");
  await ctx.chaosPost("/__chaos/seed", {
    parcels: [buildActiveParcel(control, collectSec1, 0), buildActiveParcel(claimA, collectSec1, 0)],
  });
  const rec5w1 = await ctx.runVerifiedAdminReconcileWave("p105-pickup-wave1");
  assert(String(rec5w1.logisticsAudit.summary ?? "").includes("实揽发货 2 单"), `Expected 实揽发货 2 单, got ${String(rec5w1.logisticsAudit.summary)}`);
  const rec5w2 = await ctx.runVerifiedAdminReconcileWave("p105-pickup-wave2");
  assert(String(rec5w2.logisticsAudit.summary ?? "").includes("实揽发货 0 单"), `Expected 实揽发货 0 单, got ${String(rec5w2.logisticsAudit.summary)}`);

  const wClaimAddr = (readDbSnapshot(cloud.dbFile).collections.addresses ?? []).find(
    (a) => a.ownerUserId === wClaim.userId && a.type === "weaver_send",
  );
  assert(wClaimAddr && typeof wClaimAddr._id === "string", `Missing weaver_send address for ${wClaim.userId}`);
  const sendAddrId = wClaimAddr._id;

  const preClaim3Res = await ctx.cloudInvokeRaw("weaver.submitYarnClaim", { sendAddrId, items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }] }, { app: "mp-weaver", openid: wClaim.openid });
  const preThresholdClaim3Rejected = String(preClaim3Res.json.code ?? "");
  assert(!preClaim3Res.json.ok && preThresholdClaim3Rejected === "INSUFFICIENT_YARN_POOL", `preClaim3: ${preClaim3Res.rawText}`);

  const preDraft3Res = await ctx.cloudInvokeRaw("weaver.saveYarnDraft", { items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }] }, { app: "mp-weaver", openid: wClaim.openid });
  const preThresholdDraft3Rejected = String(preDraft3Res.json.code ?? "");
  assert(!preDraft3Res.json.ok && preThresholdDraft3Rejected === "INSUFFICIENT_YARN_POOL", `preDraft3: ${preDraft3Res.rawText}`);

  const belowMin2Res = await ctx.cloudInvokeRaw("weaver.submitYarnClaim", { sendAddrId, items: [{ yarnCode: "YARN-WHITE-01", qty: 2 }] }, { app: "mp-weaver", openid: wClaim.openid });
  const belowMinQtyClaim2Rejected = String(belowMin2Res.json.code ?? "");
  assert(!belowMin2Res.json.ok && belowMinQtyClaim2Rejected === "YARN_CLAIM_MIN_QTY", `belowMin2: ${belowMin2Res.rawText}`);

  await ctx.waitMpCacheExpiry();
  mp.wireWeaver(wClaim.openid, cloudOrigin, true);
  mp.nav("switchTab", "/pages/yarn/index", ["--wait", "1"]);
  await mp.waitForData("", (d) => isRecord(d) && d.redeemableSkeins === 2 && Array.isArray(d.colorList) && d.colorList.length >= 2, { timeoutMs: 12_000, label: "yarn 2 skeins available" });
  const colorList05 = (mp.getData("colorList") as Array<Record<string, unknown>>) ?? [];
  const whiteIdx05 = colorList05.findIndex((c) => c.yarnCode === "YARN-WHITE-01");
  assert(whiteIdx05 >= 0, "YARN-WHITE-01 missing on yarn page");
  await mp.tapSlotted(".yarn-row >>> .yarn-add-btn", whiteIdx05, "add YARN-WHITE-01 #1");
  await mp.waitForData("selectedTotal", (v) => v === 1, { timeoutMs: 5000, label: "selectedTotal=1" });
  await mp.tapSlotted(".yarn-row >>> .yarn-step-btn.plus", 0, "add YARN-WHITE-01 #2");
  await mp.waitForData("selectedTotal", (v) => v === 2, { timeoutMs: 5000, label: "selectedTotal=2" });
  await mp.tapSlotted(".yarn-prog-base", 0, "save 2-skein yarn draft");
  await waitForCondition(async () => {
    const u = (readDbSnapshot(cloud.dbFile).collections.users ?? []).find((x) => x._id === wClaim.userId);
    const d = isRecord(u?.savedYarnDraft) ? u.savedYarnDraft : {};
    return d["YARN-WHITE-01"] === 2 ? d : null;
  }, { timeoutMs: 8000, pollMs: 250, label: "savedYarnDraft YARN-WHITE-01=2" });
  ctx.touchMpFetch();
  mp.shotMp("14a-step05-mp-draft-2skeins.jpg");
  writeRedactedJson(path.join(outDir, "db-snapshot-step05-pre-threshold-2skeins.json"), readDbSnapshot(cloud.dbFile), allowedOrderIds);
  ctx.markPassed({
    externalOrderId: extControlId,
    step: "5　首波揽收未满3团预选保存与门槛拦截",
    entryAction: "揽收对照单与3件单(1200分=2团)，织女在领毛线页预选奶白×2保存草稿并测3类超领/不满3团拦截",
    expected: "redeemable=2，savedYarnDraft={YARN-WHITE-01:2}，0申领0扣款，3类负向拦截生效",
    actual: `毛线池1200分(2团)草稿已存，预申领拦截(${preThresholdClaim3Rejected}/${preThresholdDraft3Rejected}/${belowMinQtyClaim2Rejected})`,
    relatedIds: `wClaim=${wClaim.userId}, pool=1200f`,
    evidence: "14a-step05-mp-draft-2skeins.jpg, db-snapshot-step05-pre-threshold-2skeins.json",
    verdict: "通过",
  });

  ctx.setStep("6　补足满3团并在小程序提交毛线申领");
  const modalAudit = await runP1YarnClaimWave2PhotoAndQc({
    cloudOrigin,
    cloudDbFile: cloud.dbFile,
    weavers: ctx.weavers,
    branches,
    mp,
    touchMpFetch: ctx.touchMpFetch,
    stagePngInMp: ctx.stagePngInMp,
    cloudInvoke: ctx.cloudInvoke,
    waitMpCacheExpiry: ctx.waitMpCacheExpiry,
  });
  assert.equal((readDbSnapshot(cloud.dbFile).collections.orderPackages ?? []).find((p) => p._id === claimB.packageId)?.status, "awaiting_seal", "claimBatchB must be awaiting_seal after Wave 2 QC");
  await sealPackageOnMp(claimB, 36, [120, 95, 205]);
  await dispatchBookedOnAdmin([claimB], "现在发件（1）", "14b-step06-admin-ready-1.png", "14c-step06-admin-dispatched-1.png");
  await ctx.waitMpCacheExpiry();
  await verifyWaybillOnMp(claimB);

  const nowBeforePickup2 = await ctx.getCloudNowMs();
  const collectSec2 = Math.ceil(Math.max(nowBeforePickup2, claimB.deliverySec * 1000) / 1000) + 60;
  const collectSec = Math.max(collectSec1, collectSec2);
  await ctx.advanceUnifiedClock(120_000, "advance past wave2 pickup time");
  await ctx.chaosPost("/__chaos/seed", {
    parcels: [buildActiveParcel(control, collectSec1, 0), buildActiveParcel(claimA, collectSec1, 0), buildActiveParcel(claimB, collectSec2, 0)],
  });
  const rec6w1 = await ctx.runVerifiedAdminReconcileWave("p105-pickup-wave3");
  assert(String(rec6w1.logisticsAudit.summary ?? "").includes("实揽发货 1 单"), `Expected 实揽发货 1 单, got ${String(rec6w1.logisticsAudit.summary)}`);
  const rec6w2 = await ctx.runVerifiedAdminReconcileWave("p105-pickup-wave4");
  assert(String(rec6w2.logisticsAudit.summary ?? "").includes("实揽发货 0 单"), `Expected 实揽发货 0 单, got ${String(rec6w2.logisticsAudit.summary)}`);

  const over4Res = await ctx.cloudInvokeRaw("weaver.submitYarnClaim", { sendAddrId, items: [{ yarnCode: "YARN-WHITE-01", qty: 4 }] }, { app: "mp-weaver", openid: wClaim.openid });
  const atThresholdClaim4Rejected = String(over4Res.json.code ?? "");
  assert(!over4Res.json.ok && atThresholdClaim4Rejected === "INSUFFICIENT_YARN_POOL", `over4Res: ${over4Res.rawText}`);

  await ctx.waitMpCacheExpiry();
  mp.wireWeaver(wClaim.openid, cloudOrigin, true);
  mp.nav("reLaunch", "/pages/yarn/index", ["--wait", "1"]);
  await mp.waitForData("", (d) => isRecord(d) && d.redeemableSkeins === 3 && d.selectedTotal === 2 && d.remainingSkeins === 1, { timeoutMs: 12_000, label: "yarn 3 skeins hydrated with draft 2" });
  const colorList06 = (mp.getData("colorList") as Array<Record<string, unknown>>) ?? [];
  const pinkAddIdx = colorList06.filter((c) => Number(c.claimQty ?? 0) <= 0).findIndex((c) => c.yarnCode === "YARN-PINK-02");
  assert(pinkAddIdx >= 0, "YARN-PINK-02 button index not found");
  await mp.tapSlotted(".yarn-row >>> .yarn-add-btn", pinkAddIdx, "add YARN-PINK-02 #1");
  await mp.waitForData("", (d) => isRecord(d) && d.selectedTotal === 3 && d.readyToShip === true, { timeoutMs: 5000, label: "selectedTotal=3 ready" });
  await mp.tapSlotted(".yarn-prog-base", 0, "open yarn claim confirm sheet");
  await mp.waitForData("showConfirmSheet", (v) => v === true, { timeoutMs: 5000, label: "yarn confirm sheet open" });
  mp.shotMp("15a-step06-mp-confirm-claim.jpg");
  mp.tapRaw("button.sheet-btn-allow");
  await mp.waitForData("pendingClaim", (v) => isRecord(v) && Number(v.totalSkeins) === 3, { timeoutMs: 10_000, label: "pendingClaim visible" });
  ctx.touchMpFetch();
  mp.shotMp("15b-step06-mp-claim-confirmed.jpg");

  const snapStep06 = readDbSnapshot(cloud.dbFile);
  const claimDoc06 = (snapStep06.collections.yarnClaims ?? []).find((c) => c.weaverId === wClaim.userId);
  assert(claimDoc06 && typeof claimDoc06._id === "string" && typeof claimDoc06.weekKey === "string");
  const claimId = claimDoc06._id;
  const weekKey = claimDoc06.weekKey;
  assert.equal(claimDoc06.status, "confirmed");
  assert.equal(Number(claimDoc06.poolDebitFen), 1530);
  assert.equal(Number((snapStep06.collections.weaverAccounts ?? []).find((a) => a.userId === wClaim.userId)?.yarnPoolBalanceFen), 70);

  const dupClaimRes = await ctx.cloudInvokeRaw("weaver.submitYarnClaim", { sendAddrId, items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }] }, { app: "mp-weaver", openid: wClaim.openid });
  const sameWeekDuplicateClaimRejected = String(dupClaimRes.json.code ?? "");
  assert(!dupClaimRes.json.ok && sameWeekDuplicateClaimRejected === "DUPLICATE_IDEMPOTENCY_KEY", `dupClaimRes: ${dupClaimRes.rawText}`);

  writeRedactedJson(path.join(outDir, "db-snapshot-step06-yarn-claimed-confirmed.json"), snapStep06, allowedOrderIds);
  ctx.markPassed({
    externalOrderId: extControlId,
    step: "6　补足满3团并在小程序提交毛线申领",
    entryAction: "揽收补足1600分(3团)，领毛线页继承奶白×2加选粉色×1提交申领并测4团超领与同周重复拦截",
    expected: "claim confirmed(poolDebit=1530f)，毛线池剩70分，草稿清空，仅1条yarn_out",
    actual: `claimId=${claimId} 已提交(1530分)，余70分，超领与重提拦截(${atThresholdClaim4Rejected}/${sameWeekDuplicateClaimRejected})`,
    relatedIds: `claim=${claimId}, week=${weekKey}`,
    evidence: "14b-step06-admin-ready-1.png, 14c-step06-admin-dispatched-1.png, 15a-step06-mp-confirm-claim.jpg, 15b-step06-mp-claim-confirmed.jpg, db-snapshot-step06-yarn-claimed-confirmed.json",
    verdict: "通过",
  });

  ctx.setStep("7　运营台导出与重下供应商毛线发货批次");
  await ctx.advanceUnifiedClock(60_000, "advance 60s before supplier yarn CSV export");
  const rawSupTmp1 = path.join(os.tmpdir(), `wxtz-p105-sup-exp-${runId}.csv`);
  const rawSupTmp2 = path.join(os.tmpdir(), `wxtz-p105-sup-redown-${runId}.csv`);
  let exportBatchId = "";
  let supBuf1 = Buffer.alloc(0);
  let supBuf2 = Buffer.alloc(0);
  try {
    const expUi = await ctx.runAdminEgo<{ expToast: string }>(`
      const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
      const page = task.page("p1");
      await page.reload();
      await page.waitForFunction(() => (document.querySelector("#btnOpenAuth")?.textContent || "").includes("账号"), undefined, { timeout: 15000 });
      await page.click('button[data-tab="settings"]');
      await page.waitForSelector('button[data-settings-sec="money"]', { timeout: 10000 });
      await page.click('button[data-settings-sec="money"]');
      await page.waitForSelector("#yarnWeekKey", { timeout: 10000 });
      await page.waitForTimeout(350);
      await page.fill("#yarnWeekKey", ${JSON.stringify(weekKey)});
      const preApi = await page.evaluate(() => performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api")).length);
      await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
      const dl1 = page.waitForEvent("download", { timeout: 30000 });
      await page.click("#btnExportYarnCsv");
      const d1 = await dl1;
      await d1.saveAs(${JSON.stringify(rawSupTmp1)});
      await page.waitForFunction((pre) => {
        const apis = performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api"));
        const t = document.querySelector("#toastText")?.textContent || "";
        return apis.length > pre && Boolean(document.querySelector("#toast.show")) && t.includes("1 笔");
      }, preApi, { timeout: 15000 });
      const expToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
      await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "16a-step07-admin-yarn-exported.png"))} });
      fs.writeFileSync(OUT_FILE, JSON.stringify({ expToast }), "utf8");
    `, 90_000);
    screenshots.push("16a-step07-admin-yarn-exported.png");
    assert(expUi.expToast.includes("1 笔"), `Unexpected yarn export toast: ${expUi.expToast}`);
    supBuf1 = fs.readFileSync(rawSupTmp1);

    const claimAfterExp = (readDbSnapshot(cloud.dbFile).collections.yarnClaims ?? []).find((c) => c._id === claimId);
    assert(claimAfterExp && claimAfterExp.status === "dispatched" && typeof claimAfterExp.exportBatchId === "string");
    exportBatchId = claimAfterExp.exportBatchId;

    await ctx.runAdminEgo<{ redownToast: string }>(`
      const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
      const page = task.page("p1");
      await page.fill("#yarnWeekKey", ${JSON.stringify(exportBatchId)});
      const preApi = await page.evaluate(() => performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api")).length);
      await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
      const dl2 = page.waitForEvent("download", { timeout: 30000 });
      await page.click("#btnRedownloadYarnCsv");
      const d2 = await dl2;
      await d2.saveAs(${JSON.stringify(rawSupTmp2)});
      await page.waitForFunction((pre) => {
        const apis = performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api"));
        const t = document.querySelector("#toastText")?.textContent || "";
        return apis.length > pre && Boolean(document.querySelector("#toast.show")) && t.includes("已重下批次");
      }, preApi, { timeout: 15000 });
      const redownToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
      fs.writeFileSync(OUT_FILE, JSON.stringify({ redownToast }), "utf8");
    `, 60_000);
    supBuf2 = fs.readFileSync(rawSupTmp2);
  } finally {
    fs.rmSync(rawSupTmp1, { force: true });
    fs.rmSync(rawSupTmp2, { force: true });
  }
  const rawSnapAfterExport = readDbSnapshot(cloud.dbFile);
  const rawAddrDoc = (rawSnapAfterExport.collections.addresses ?? []).find((a) => a._id === sendAddrId && a.ownerUserId === wClaim.userId);
  assert(rawAddrDoc, `Missing unredacted sendAddrId ${sendAddrId} for ${wClaim.userId} before redaction`);
  assertRawSupplierYarnCsvMatchesAddress({
    exportCsvBuf: supBuf1,
    redownloadCsvBuf: supBuf2,
    exportBatchId,
    claimId,
    addrDoc: rawAddrDoc,
    weaverNo: wClaim.weaverNo,
    expectedRawPhone: wClaim.phone,
  });
  fs.writeFileSync(path.join(outDir, "supplier-yarn-batch-redacted.csv"), redactText(supBuf1.toString("utf8"), allowedOrderIds), "utf8");

  const reExport = await ctx.cloudInvoke<{ exportedClaimCount: number }>("admin.exportSupplierYarnCsv", { weekKey });
  const secondSupplierExportClaimCountZero = Number(reExport.exportedClaimCount);
  assert.equal(secondSupplierExportClaimCountZero, 0, `Expected 0 on repeat export, got ${secondSupplierExportClaimCountZero}`);

  const cancelDispRes = await ctx.cloudInvokeRaw("weaver.cancelYarnClaim", { claimId }, { app: "mp-weaver", openid: wClaim.openid });
  const cancelDispatchedClaimRejected = String(cancelDispRes.json.code ?? "");
  assert(!cancelDispRes.json.ok && cancelDispatchedClaimRejected === "INVALID_STATE_TRANSITION", `cancelDispRes: ${cancelDispRes.rawText}`);

  const snapStep07 = readDbSnapshot(cloud.dbFile);
  writeRedactedJson(path.join(outDir, "db-snapshot-step07-supplier-batch-dispatched.json"), snapStep07, allowedOrderIds);
  ctx.markPassed({
    externalOrderId: extControlId,
    step: "7　运营台导出与重下供应商毛线发货批次",
    entryAction: `设置->账单与报表填 ${weekKey} 导出配线表，再填 ${exportBatchId} 重下并测重复导出与已导出不可取消`,
    expected: "BOM与重下字节完全一致，申领单 dispatched，毛线池仍70分，重导0笔，取消报 INVALID_STATE_TRANSITION",
    actual: `批次 ${exportBatchId} 导出并重下一致，重导0笔，取消被拦(${cancelDispatchedClaimRejected})`,
    relatedIds: `batch=${exportBatchId}, claim=${claimId}`,
    evidence: "16a-step07-admin-yarn-exported.png, supplier-yarn-batch-redacted.csv, db-snapshot-step07-supplier-batch-dispatched.json",
    verdict: "通过",
  });

  ctx.setStep("8　模拟供应商寄达与织女确认收货");
  await ctx.advanceUnifiedClock(3_600_000, "advance 1h for yarn delivery");
  await ctx.waitMpCacheExpiry();
  mp.wireWeaver(wClaim.openid, cloudOrigin, true);
  mp.nav("reLaunch", "/pages/yarn/index", ["--wait", "1"]);
  await mp.waitForData("inTransitClaim", (v) => isRecord(v) && v._id === claimId && Number(v.totalSkeins) === 3, { timeoutMs: 12_000, label: "inTransitClaim visible" });
  mp.shotMp("16b-step08-mp-in-transit.jpg");
  await mp.tapSlotted(".yarn-scroll-inner >>> .arrive-strip", 0, "open confirm received sheet");
  await mp.waitForData("showArriveSheet", (v) => v === true, { timeoutMs: 5000, label: "showArriveSheet open" });
  mp.tapRaw(`button.sheet-btn-allow[data-id="${claimId}"]`);
  await mp.waitForData("inTransitClaim", (v) => !isRecord(v) || !v._id, { timeoutMs: 10_000, label: "inTransitClaim cleared" });
  ctx.touchMpFetch();
  mp.shotMp("16c-step08-mp-received.jpg");

  const dupRecvRes = await ctx.cloudInvokeRaw("weaver.confirmYarnReceived", { claimId }, { app: "mp-weaver", openid: wClaim.openid });
  const duplicateConfirmReceivedRejected = String(dupRecvRes.json.code ?? "");
  assert(!dupRecvRes.json.ok && duplicateConfirmReceivedRejected === "FORBIDDEN", `dupRecvRes: ${dupRecvRes.rawText}`);

  const snapStep08 = readDbSnapshot(cloud.dbFile);
  assert.equal((snapStep08.collections.yarnClaims ?? []).find((c) => c._id === claimId)?.status, "received");
  assert.equal(Number((snapStep08.collections.weaverAccounts ?? []).find((a) => a.userId === wClaim.userId)?.yarnPoolBalanceFen), 70);
  writeRedactedJson(path.join(outDir, "db-snapshot-step08-yarn-received.json"), snapStep08, allowedOrderIds);
  ctx.markPassed({
    externalOrderId: extControlId,
    step: "8　模拟供应商寄达与织女确认收货",
    entryAction: "推进1小时后在小程序领毛线页点击在途卡片并确认收货，再测重复确认拦截",
    expected: "申领单 received(v3)，毛线池仍70分(仅扣1次)，重复确认报 FORBIDDEN",
    actual: `claimId=${claimId} 已确认收货，毛线池仍70分，重确认被拦(${duplicateConfirmReceivedRejected})`,
    relatedIds: `claim=${claimId}, batch=${exportBatchId}`,
    evidence: "16b-step08-mp-in-transit.jpg, 16c-step08-mp-received.jpg, db-snapshot-step08-yarn-received.json",
    verdict: "通过",
  });

  ctx.setStep("9　零签收对照、外部签收回传与双织女绑卡");
  await ctx.runAdminEgo<{ ok: boolean }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    await page.click('button[data-tab="inbox"]');
    await page.waitForSelector("#btnManualMenu", { timeout: 10000 });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");
  `, 30_000);
  await ctx.runVerifiedAdminReconcileWave("p105-step09-unsign-control");
  const snapStep09 = readDbSnapshot(cloud.dbFile);
  for (const br of branches) {
    assert.equal((snapStep09.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.status, "shipped");
    assert.equal((snapStep09.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.signedAt, undefined);
  }
  writeRedactedJson(path.join(outDir, "db-snapshot-step09-unsign-control.json"), snapStep09, allowedOrderIds);

  const signSec = collectSec + 3600;
  const externalSignMs = signSec * 1000;
  const nowBeforeSign = await ctx.getCloudNowMs();
  const signAdv = await ctx.advanceUnifiedClock(Math.max(10_000, externalSignMs + 360_000 - nowBeforeSign), "advance to signTime + 360s");
  await ctx.chaosPost("/__chaos/seed", {
    parcels: [
      buildActiveParcel(control, collectSec1, signSec),
      buildActiveParcel(claimA, collectSec1, signSec),
      buildActiveParcel(claimB, collectSec2, signSec),
    ],
  });
  const rec9 = await ctx.runVerifiedAdminReconcileWave("p105-step09-sign", "17a-step09-admin-signed.png");
  assert(String(rec9.logisticsAudit.summary ?? "").includes("签收 3 单"), `Expected 签收 3 单, got ${String(rec9.logisticsAudit.summary)}`);

  const bindCardOnMp = async (w: SimWeaverSpec, cardNo: string) => {
    await ctx.waitMpCacheExpiry();
    mp.wireWeaver(w.openid, cloudOrigin, true);
    mp.nav("reLaunch", "/pages/income/index", ["--wait", "1"]);
    await mp.waitForData("payableYuan", (v) => typeof v === "string", { timeoutMs: 12_000, label: `${w.userId} income loaded` });
    await mp.tapSlotted(".bank-sub", 0, `${w.userId} open bank-card`);
    await mp.waitForRoute("pages/bank-card/index", 8000);
    await sleep(300);
    mp.inputFormField("realName", w.realName, `${w.userId} realName`);
    mp.inputFormField("bankCardNo", cardNo, `${w.userId} bankCardNo`);
    mp.inputFormField("bankName", TARGET_TEST_BANK_NAME, `${w.userId} bankName`);
    await sleep(250);
    mp.tapRaw("button.v10-cta");
    await waitForCondition(async () => {
      const u = (readDbSnapshot(cloud.dbFile).collections.users ?? []).find((x) => x._id === w.userId);
      return u?.bankCardLast4 === cardNo.slice(-4) ? u : null;
    }, { timeoutMs: 10_000, pollMs: 250, label: `${w.userId} card bound` });
    ctx.touchMpFetch();
  };
  await bindCardOnMp(wControl, TARGET_TEST_CARD_NO);
  await bindCardOnMp(wClaim, CLAIM_WEAVER_CARD_NO);
  mp.shotMp("17b-step09-mp-card-bound.jpg");

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "9　零签收对照、外部签收回传与双织女绑卡",
    entryAction: "独立零签收对账后再写入3单外部签收时间并回传对账，双织女在小程序绑卡",
    expected: "零签收保持 shipped，正向回传后3单均 signed，双织女绑卡成功",
    actual: `3单签收完成(signedAt=${externalSignMs})，双织女已绑卡`,
    relatedIds: `signSec=${signSec}`,
    evidence: "db-snapshot-step09-unsign-control.json, 17a-step09-admin-signed.png, 17b-step09-mp-card-bound.jpg",
    verdict: "通过",
  });

  ctx.setStep("10　满7天工价计提与F-4负余额拒绝验证");
  const settleEligibleAtMs = externalSignMs + 7 * 86_400_000;
  const nowBefore7d = await ctx.getCloudNowMs();
  await ctx.advanceUnifiedClock(settleEligibleAtMs - 60_000 - nowBefore7d, "advance to settleEligibleAt - 60s");
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapPre7d = readDbSnapshot(cloud.dbFile);
  assert.equal(Number((snapPre7d.collections.weaverAccounts ?? []).find((a) => a.userId === wControl.userId)?.payableBalanceFen ?? 0), 0);
  assert.equal(Number((snapPre7d.collections.weaverAccounts ?? []).find((a) => a.userId === wClaim.userId)?.payableBalanceFen ?? 0), 0);

  const d7Adv = await ctx.advanceUnifiedClock(75_000, "cross exact 7-day settleEligibleAt (+15s)");
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");

  const snapStep10 = readDbSnapshot(cloud.dbFile);
  assert.equal(Number((snapStep10.collections.weaverAccounts ?? []).find((a) => a.userId === wControl.userId)?.payableBalanceFen), 2800);
  assert.equal(Number((snapStep10.collections.weaverAccounts ?? []).find((a) => a.userId === wClaim.userId)?.payableBalanceFen), 11200);
  assert.equal(Number((snapStep10.collections.weaverAccounts ?? []).find((a) => a.userId === wClaim.userId)?.yarnPoolBalanceFen), 70);

  await ctx.waitMpCacheExpiry();
  mp.wireWeaver(wClaim.openid, cloudOrigin, true);
  mp.nav("reLaunch", "/pages/income/index", ["--wait", "1"]);
  await mp.waitForData("payableYuan", (v) => v === "112.00", { timeoutMs: 12_000, label: "wClaim payableYuan 112.00" });
  mp.shotMp("17c-step10-mp-claim-payable-112.jpg");

  const step10ProbeAtMs = await ctx.getCloudNowMs();
  const nextWeekKey = deriveP105Step10WeekKey(step10ProbeAtMs);
  assert.notEqual(nextWeekKey, weekKey, "D+7 probe must land in a different ISO week");

  const nextWeekSkeinRes = await ctx.cloudInvokeRaw("weaver.submitYarnClaim", { sendAddrId, items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }] }, { app: "mp-weaver", openid: wClaim.openid });
  const postClaimNextWeekSkeinOverdrawRejected = String(nextWeekSkeinRes.json.code ?? "");
  assert(!nextWeekSkeinRes.json.ok && postClaimNextWeekSkeinOverdrawRejected === "INSUFFICIENT_YARN_POOL", `nextWeekSkeinRes: ${nextWeekSkeinRes.rawText}`);

  await ctx.cloudInvoke("admin.upsertYarn", {
    _id: "PACK-F4-PROBE",
    name: "F4超扣验证辅料包",
    brand: "测试厂",
    itemType: "material_pack",
    isBase12: false,
    isMaterialPack: true,
    unitWeightG: 50,
    unitCostFen: 800,
    supplierId: "SUP_JZH_01",
    supplierSkuCode: "JZH-PACK-F4",
    status: "active",
  });
  const packOverRes = await ctx.cloudInvokeRaw("weaver.submitYarnClaim", { sendAddrId, items: [{ yarnCode: "PACK-F4-PROBE", qty: 1 }] }, { app: "mp-weaver", openid: wClaim.openid });
  const postClaimNextWeekPackOverdebitLedgerDefaultRejected = String(packOverRes.json.code ?? "");
  assert(!packOverRes.json.ok && postClaimNextWeekPackOverdebitLedgerDefaultRejected === "INSUFFICIENT_YARN_POOL", `packOverRes: ${packOverRes.rawText}`);
  await ctx.cloudInvoke("admin.upsertYarn", {
    _id: "PACK-F4-PROBE",
    name: "F4超扣验证辅料包",
    brand: "测试厂",
    itemType: "material_pack",
    isBase12: false,
    isMaterialPack: true,
    unitWeightG: 50,
    unitCostFen: 800,
    supplierId: "SUP_JZH_01",
    supplierSkuCode: "JZH-PACK-F4",
    status: "out_of_stock",
  });

  const runClawbackProbe = async (amountFen: number, options?: { allowNegativeYarnFloorFen?: number }): Promise<string> => {
    const db = new InMemoryDb();
    await db.seedBatch(async () => {
      for (const acc of (snapStep08.collections.weaverAccounts ?? []) as unknown as WeaverAccountDoc[]) {
        await db.put<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, structuredClone(acc));
      }
      for (const entry of (snapStep08.collections.ledgerEntries ?? []) as unknown as LedgerEntryDoc[]) {
        await db.insert<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, structuredClone(entry));
      }
    });
    let caughtCode = "";
    try {
      await postLedgerPair(db, {
        _id: asLedgerEntryId(`f4_probe_${amountFen}_${options?.allowNegativeYarnFloorFen ?? "def"}`),
        eventType: "quality_refund",
        bizId: claimB.packageId,
        payeeId: wClaim.userId,
        debitAccount: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL,
        debitSubAccountId: asUserId(wClaim.userId),
        creditAccount: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
        amountFen: asFen(amountFen),
        memo: "F-4 negative yarn pool rejection probe",
        createdAt: d7Adv.nowUtcMs,
        ...(options ? { options } : {}),
      });
    } catch (err) {
      if (err instanceof AppError) caughtCode = err.code;
      else throw err;
    }
    const afterAcc = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wClaim.userId));
    assert.equal(Number(afterAcc?.yarnPoolBalanceFen), 70, `F-4 probe (${amountFen}) mutated balance`);
    return caughtCode;
  };
  const qualityRefundYarnClawback400ToNeg330Rejected = await runClawbackProbe(400);
  assert.equal(qualityRefundYarnClawback400ToNeg330Rejected, ERROR_CODES.INSUFFICIENT_YARN_POOL);
  const qualityRefundYarnClawback71ToNeg1Rejected = await runClawbackProbe(71);
  assert.equal(qualityRefundYarnClawback71ToNeg1Rejected, ERROR_CODES.INSUFFICIENT_YARN_POOL);
  const invalidPositiveFloorOptionRejected = await runClawbackProbe(10, { allowNegativeYarnFloorFen: 1 });
  assert.equal(invalidPositiveFloorOptionRejected, ERROR_CODES.VALIDATION_ERROR);

  writeRedactedJson(path.join(outDir, "f4-negative-yarn-controls.json"), {
    policyAssumption: "F-4:allowNegativeYarnFloorFen=0(pending-final-decision)",
    sourceRef: "packages/cloud/src/kit/ledger.ts:133",
    probeAtUtcMs: step10ProbeAtMs,
    wClaimPoolBeforeClawbackFen: 70,
    controls: {
      preThresholdClaim3Rejected,
      preThresholdDraft3Rejected,
      belowMinQtyClaim2Rejected,
      atThresholdClaim4Rejected,
      sameWeekDuplicateClaimRejected,
      secondSupplierExportClaimCountZero,
      cancelDispatchedClaimRejected,
      duplicateConfirmReceivedRejected,
      postClaimNextWeekSkeinOverdrawRejected,
      postClaimNextWeekPackOverdebitLedgerDefaultRejected,
      qualityRefundYarnClawback400ToNeg330Rejected,
      qualityRefundYarnClawback71ToNeg1Rejected,
      invalidPositiveFloorOptionRejected,
    },
  }, allowedOrderIds);
  const snapStep10Final = readDbSnapshot(cloud.dbFile);
  writeRedactedJson(path.join(outDir, "db-snapshot-step10-d7-accrued.json"), snapStep10Final, allowedOrderIds);

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "10　满7天工价计提与F-4负余额拒绝验证",
    entryAction: "跨满7天连跑两次日结，校验工价112元未受领线影响，执行F-4下周超扣与质量退款负余额冲回对照",
    expected: "对照2800分，领线织女11200分(小程序¥112.00)/毛线池70分，所有超扣与负余额冲回均严格拒绝",
    actual: "工价全额计提11200分无扣减，13项F-4负向对照全部按预期拒绝",
    relatedIds: `wClaim=${wClaim.userId}, nextWeek=${nextWeekKey}`,
    evidence: "17c-step10-mp-claim-payable-112.jpg, f4-negative-yarn-controls.json, db-snapshot-step10-d7-accrued.json",
    verdict: "通过",
  });

  const settleRes = await runP1YarnClaimStep11Settle(ctx);
  return {
    batchId: settleRes.batchId,
    seedReturnedFen: settleRes.seedReturnedFen,
    externalSignMs,
    reconcileNowMs: signAdv.nowUtcMs,
    finalReconcile: settleRes.finalReconcile,
    modalAudit,
    yarnClaimSummary: {
      claimId,
      weekKey,
      nextWeekKey,
      step10ProbeAtMs,
      exportBatchId,
      sendAddrId,
      fulfillWeaverId: wClaim.userId,
    },
  };
}
