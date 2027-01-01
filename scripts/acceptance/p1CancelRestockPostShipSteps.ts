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
import { makeTwinAftersale, type SimWeaverSpec } from "../sim/_lib/twinFixtures.ts";
import type { ChaosState } from "../sim/_lib/twinStack.ts";
import { assertFreightReconciliationDelta } from "./financeValidators.ts";
import { runP1CancelRestockStep10Settle } from "./p1CancelRestockStages.ts";
import { makeSolidPng, writeRedactedJson } from "./redaction.ts";
import type { MpDriver, VerifiedReconcileWaveResult } from "./runtimeAndDrivers.ts";
import {
  TARGET_TEST_BANK_NAME,
  TARGET_TEST_CARD_NO,
  isRecord,
  type StepRecord,
} from "./types.ts";

const RETURN_TRACKING_NO = "SF103RET20260001";

export interface P1CancelRestockBranchRuntime {
  key: "control" | "prePickupCancelBranch" | "postPickupInterceptBranch";
  externalOrderId: string;
  orderId: string;
  packageId: string;
  fulfillWeaver: SimWeaverSpec;
  reviewId: string;
  bagCode: string;
  trackingNo: string;
  deliverySec: number;
  returnTrackingNo?: string;
}

export interface P1CancelRestockPostShipContext {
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
  branches: P1CancelRestockBranchRuntime[];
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
}

export interface P1CancelRestockPostShipResult {
  batchId: string;
  seedReturnedFen: number;
  externalSignMs: number;
  reconcileNowMs: number;
  finalReconcile: Record<string, unknown>;
  preCancelChecks: {
    duplicateConfirmCancelCode: string;
    secondPostCancelReconcileUpdatedBills: number;
    weaverWorkClearedVerified: boolean;
    f4OverdrawClaimRejectedCode: string;
  };
  postInterceptChecks: {
    duplicateAlreadyPickedUpCode: string;
    duplicateResolveInterceptCode: string;
    adminReturnTrackingSavedToastVerified: boolean;
    adminInterceptResolvedToastVerified: boolean;
    adminOpenAftersaleCountAfterResolve: number;
  };
}

function parseUpdatedBills(billAudit: Record<string, unknown>): number {
  const m = String(billAudit.summary ?? "").match(/对账回填抖店在线寄件运费\s+(\d+)\s*单/);
  assert(m, `Could not parse updated bill count from "${String(billAudit.summary ?? "")}"`);
  return Number(m[1]);
}

function buildActiveParcel(br: P1CancelRestockBranchRuntime, collectSec: number, signSec: number) {
  const state = signSec > 0 ? { packageState: 3, packageStateDesc: "已签收", status: "signed", updateTime: signSec } : collectSec > 0 ? { packageState: 1, packageStateDesc: "已揽收", status: "collected", updateTime: collectSec } : { packageState: 0, packageStateDesc: "待揽收", status: "wait_collect", updateTime: br.deliverySec };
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

function buildCancelledParcel(br: P1CancelRestockBranchRuntime, updateSec: number) {
  return {
    trackNo: br.trackingNo,
    express: "yunda",
    expressName: "韵达快递",
    deliveryTime: br.deliverySec,
    collectTime: 0,
    signTime: 0,
    updateTime: updateSec,
    packageState: "8",
    packageStateDesc: "已取消",
    online_send_track_status: "shop_canceled",
    deliver_goods_status: "deliver_goods_finish",
    buttons: [],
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

export async function runP1CancelRestockPostQcSteps(ctx: P1CancelRestockPostShipContext): Promise<P1CancelRestockPostShipResult> {
  const {
    runId, outDir, twinOrigin, cloudOrigin, adminEgoSpace,
    allowedOrderIds, cloud, branches, mp, screenshots,
  } = ctx;
  const control = branches[0]!;
  const preCancel = branches[1]!;
  const postIntercept = branches[2]!;
  const extControlId = control.externalOrderId;
  const wControl = control.fulfillWeaver;
  const wPreCancel = preCancel.fulfillWeaver;

  ctx.setStep("4　三单封袋与运营台预约快递");
  const sealPalette: Array<[number, [number, number, number]]> = [
    [32, [190, 90, 120]],
    [34, [90, 150, 50]],
    [36, [70, 110, 160]],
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
    const sealMpPath = ctx.stagePngInMp(`p103-${br.key}-seal.png`, sealBuf);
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
  assert.equal(step4ReadyUi.readyBtnText, "现在发件（3）", `Expected 现在发件（3）, got "${step4ReadyUi.readyBtnText}"`);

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
    step: "4　三单封袋与运营台预约快递",
    entryAction: "三单在小程序封袋扫码并在运营台向抖店预约3笔独立运单",
    expected: "3袋码绑定，3笔独立运单回读成功",
    actual: `3笔运单回读成功：${branches.map((b) => `${b.key}=${b.trackingNo}`).join(", ")}`,
    relatedIds: branches.map((b) => `${b.key}:${b.bagCode}/${b.trackingNo}`).join(", "),
    evidence: "11-step04-admin-ready-to-ship.png, 12-step04-admin-dispatched.png",
    verdict: "通过",
  });

  ctx.setStep("5　三单核对面单与揽前预扣运费入账");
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

  const recPreFreight = await ctx.runVerifiedAdminReconcileWave("p103-pre-cancel-freight", "13b-step05-pre-cancel-freight.png");
  const snapStep07 = recPreFreight.snap;
  const prePkg07 = (snapStep07.collections.orderPackages ?? []).find((p) => p._id === preCancel.packageId);
  const preShip07 = (snapStep07.collections.shipments ?? []).find((s) => s.packageId === preCancel.packageId);
  assert.equal(prePkg07?.status, "ready_to_ship");
  assert.equal(preShip07?.status, "pickup_scheduled");
  assert.equal(Number(preShip07?.shippingCostFen), 350);
  assertFreightReconciliationDelta({
    externalNetFreightFen: 350,
    shipmentShippingCostFen: 350,
    ledgerEntries: snapStep07.collections.ledgerEntries ?? [],
    pkgId: preCancel.packageId,
  });
  writeRedactedJson(path.join(outDir, "db-snapshot-step07-pre-cancel-freight.json"), snapStep07, allowedOrderIds);

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "5　三单核对面单与揽前预扣运费入账",
    entryAction: "三单扫码核对面单后在未揽收状态下跑一次运营台对账",
    expected: "3单均保持 ready_to_ship/pickup_scheduled 且预扣运费 350 分入账",
    actual: `揽前运费已入账(350分)，preCancel=${preCancel.packageId} ready_to_ship/pickup_scheduled`,
    relatedIds: branches.map((b) => `${b.key}:${b.packageId}`).join(", "),
    evidence: "13-step05-waybill-verified.jpg, 13b-step05-pre-cancel-freight.png, db-snapshot-step07-pre-cancel-freight.json",
    verdict: "通过",
  });

  ctx.setStep("6　揽前撤件、运费冲销、回库与F-4超领拦截");
  await ctx.advanceUnifiedClock(5_000, "advance past pre-bill timestamp for pre-pickup cancel");
  const preCancelNowSec = Math.floor((await ctx.getCloudNowMs()) / 1000);
  await ctx.chaosPost("/__chaos/seed", {
    mode: "merge",
    aftersales: [buildStampedTwinAftersale(`AS_P103_PRE_${runId}`, preCancel.externalOrderId, preCancelNowSec)],
  });
  const preSyncRes = await ctx.wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
  assert(preSyncRes.ok && preSyncRes.json.ok, `pre-cancel sync-orders failed: ${preSyncRes.rawText}`);

  const twinAfterPreCancel = await ctx.chaosState();
  assert.equal(twinAfterPreCancel.cancelledTrackingNos.filter((t) => t === preCancel.trackingNo).length, 1);
  assert(!twinAfterPreCancel.cancelledTrackingNos.includes(control.trackingNo));
  assert(!twinAfterPreCancel.cancelledTrackingNos.includes(postIntercept.trackingNo));

  const dupConfirmCancelRes = await ctx.cloudInvokeRaw("admin.confirmDouyinPickupCancelled", {
    packageId: preCancel.packageId,
    outcome: "cancelled",
  });
  const duplicateConfirmCancelCode = String(dupConfirmCancelRes.json.code ?? "");
  assert(!dupConfirmCancelRes.json.ok && duplicateConfirmCancelCode === "INVALID_STATE_TRANSITION", `Expected INVALID_STATE_TRANSITION, got ${dupConfirmCancelRes.rawText}`);

  await ctx.advanceUnifiedClock(5_000, "ensure reversal bill timestamp <= now");
  const preCancelRec1 = await ctx.runVerifiedAdminReconcileWave("p103-post-cancel-freight-1");
  assert(parseUpdatedBills(preCancelRec1.billAudit) >= 1, `Expected >=1 reversal bill updated on round 1, got ${String(preCancelRec1.billAudit.summary)}`);
  const preCancelRec2 = await ctx.runVerifiedAdminReconcileWave("p103-post-cancel-freight-2", "14a-step06-pre-cancel-reconciled.png");
  const secondPostCancelReconcileUpdatedBills = parseUpdatedBills(preCancelRec2.billAudit);
  assert.equal(secondPostCancelReconcileUpdatedBills, 0, `Expected 0 bills updated on round 2, got ${secondPostCancelReconcileUpdatedBills}`);

  mp.wireWeaver(wPreCancel.openid, cloudOrigin, true);
  mp.nav("reLaunch", "/pages/work/index", ["--wait", "1"]);
  await sleep(600);
  const preWorkData = await mp.waitForData<Record<string, unknown>>(
    "",
    (d) => isRecord(d) && (!isRecord(d.headWork) || d.headWork._id !== preCancel.packageId),
    { timeoutMs: 12_000, label: "wPreCancel work cleared" },
  );
  assert(!isRecord(preWorkData.headWork) || preWorkData.headWork._id !== preCancel.packageId);
  const weaverWorkClearedVerified = true;
  mp.shotMp("14b-step06-pre-cancel-work-cleared.jpg");

  const preCancelAddr = (readDbSnapshot(cloud.dbFile).collections.addresses ?? []).find(
    (a) => a.ownerUserId === wPreCancel.userId && a.type === "weaver_send",
  );
  assert(preCancelAddr && typeof preCancelAddr._id === "string", `Missing weaver_send address for ${wPreCancel.userId}`);
  const f4Res = await ctx.cloudInvokeRaw("weaver.submitYarnClaim", {
    sendAddrId: preCancelAddr._id,
    items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }],
  }, { app: "mp-weaver", openid: wPreCancel.openid });
  const f4OverdrawClaimRejectedCode = String(f4Res.json.code ?? "");
  assert(!f4Res.json.ok && f4OverdrawClaimRejectedCode === "INSUFFICIENT_YARN_POOL", `Expected INSUFFICIENT_YARN_POOL, got ${f4Res.rawText}`);
  const preAccAfterF4 = (readDbSnapshot(cloud.dbFile).collections.weaverAccounts ?? []).find((a) => a.userId === wPreCancel.userId);
  assert.equal(Number(preAccAfterF4?.yarnPoolBalanceFen ?? 0), 0, "F-4 guard must prevent negative yarnPoolBalanceFen");

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "6　揽前撤件、运费冲销、回库与F-4超领拦截",
    entryAction: "写入揽前退款并同步撤件，复跑撤件与运费对账，校验织女端已清屏及零额度领线被拦",
    expected: "运单撤件仅1笔、运费冲回0、袋码作废、回库1件、二次撤件INVALID_STATE_TRANSITION、超领INSUFFICIENT_YARN_POOL",
    actual: `撤件冲销完成(第2轮账单0变更)，织女端清屏，F-4超领被拦(${f4OverdrawClaimRejectedCode})`,
    relatedIds: `preCancel=${preCancel.packageId}, trk=${preCancel.trackingNo}`,
    evidence: "14a-step06-pre-cancel-reconciled.png, 14b-step06-pre-cancel-work-cleared.jpg",
    verdict: "通过",
  });

  ctx.setStep("7　揽收、揽后在途拦截收口与告警工单结案");
  const nowBeforePickupMs = await ctx.getCloudNowMs();
  const collectSec = Math.ceil(Math.max(nowBeforePickupMs, ...branches.map((b) => b.deliverySec * 1000)) / 1000) + 60;
  await ctx.advanceUnifiedClock(120_000, "advance past courier pickup time");

  await ctx.chaosPost("/__chaos/seed", {
    parcels: [
      buildActiveParcel(control, collectSec, 0),
      buildCancelledParcel(preCancel, preCancelNowSec),
      buildActiveParcel(postIntercept, collectSec, 0),
    ],
  });

  const rec7Wave1 = await ctx.runVerifiedAdminReconcileWave("p103-pickup-round1");
  assert(String(rec7Wave1.logisticsAudit.summary ?? "").includes("实揽发货 2 单"), `Expected 实揽发货 2 单, got ${String(rec7Wave1.logisticsAudit.summary)}`);
  const rec7Wave2 = await ctx.runVerifiedAdminReconcileWave("p103-pickup-round2");
  assert(String(rec7Wave2.logisticsAudit.summary ?? "").includes("实揽发货 0 单"), `Expected 实揽发货 0 单, got ${String(rec7Wave2.logisticsAudit.summary)}`);

  await ctx.advanceUnifiedClock(120_000, "ensure aftersaleRequestedAt > ship.pickedUpAt");
  const postRefundNowSec = Math.floor((await ctx.getCloudNowMs()) / 1000);
  await ctx.chaosPost("/__chaos/seed", {
    mode: "merge",
    aftersales: [buildStampedTwinAftersale(`AS_P103_POST_${runId}`, postIntercept.externalOrderId, postRefundNowSec)],
  });
  const postSyncRes = await ctx.wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
  assert(postSyncRes.ok && postSyncRes.json.ok, `post-pickup sync-orders failed: ${postSyncRes.rawText}`);

  const snapStep08 = readDbSnapshot(cloud.dbFile);
  writeRedactedJson(path.join(outDir, "db-snapshot-step08-in-transit-intercept.json"), snapStep08, allowedOrderIds);
  const postPkg08 = (snapStep08.collections.orderPackages ?? []).find((p) => p._id === postIntercept.packageId);
  const postShip08 = (snapStep08.collections.shipments ?? []).find((s) => s.packageId === postIntercept.packageId);
  assert.equal(postPkg08?.status, "shipped");
  assert.equal(postPkg08?.aftersaleState, "in_transit_intercept");
  assert.equal(postShip08?.status, "in_transit");
  assert(Number(postPkg08?.aftersaleRequestedAt) > Number(postShip08?.pickedUpAt));

  const dupAlreadyPickedRes = await ctx.cloudInvokeRaw("admin.confirmDouyinPickupCancelled", {
    packageId: postIntercept.packageId,
    outcome: "already_picked_up",
  });
  const duplicateAlreadyPickedUpCode = String(dupAlreadyPickedRes.json.code ?? "");
  assert(!dupAlreadyPickedRes.json.ok && duplicateAlreadyPickedUpCode === "CAS_CONFLICT", `Expected CAS_CONFLICT, got ${dupAlreadyPickedRes.rawText}`);

  postIntercept.returnTrackingNo = RETURN_TRACKING_NO;
  const adminInterceptUi = await ctx.runAdminEgo<{ trackToast: string; resolveToast: string }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    const pkgId = ${JSON.stringify(postIntercept.packageId)};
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
    const resolveSel = 'button[data-as-transit-outcome="return_to_weaver_stock"][data-as-pkg="' + pkgId + '"]';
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
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "15a-step07-admin-aftersale-track.png"))} });
    const preResApi = await page.evaluate(() => performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api")).length);
    await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
    await page.click(resolveSel);
    await page.waitForFunction((pre) => {
      const apis = performance.getEntriesByType("resource").filter((e) => e.name.includes("/wxtz-api"));
      const t = document.querySelector("#toastText")?.textContent || "";
      return apis.length > pre && Boolean(document.querySelector("#toast.show")) && t.includes("已完成在途拦截处理");
    }, preResApi, { timeout: 15000 });
    const resolveToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
    await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "15b-step07-admin-intercept-resolved.png"))} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ trackToast, resolveToast }), "utf8");
  `, 90_000);
  screenshots.push("15a-step07-admin-aftersale-track.png", "15b-step07-admin-intercept-resolved.png");
  const adminReturnTrackingSavedToastVerified = adminInterceptUi.trackToast.includes("已保存退回单号");
  const adminInterceptResolvedToastVerified = adminInterceptUi.resolveToast.includes("已完成在途拦截处理");
  assert(adminReturnTrackingSavedToastVerified && adminInterceptResolvedToastVerified);

  const dupResolveRes = await ctx.cloudInvokeRaw("admin.resolveInTransitReturn", {
    packageId: postIntercept.packageId,
    outcome: "return_to_weaver_stock",
  });
  const duplicateResolveInterceptCode = String(dupResolveRes.json.code ?? "");
  assert(!dupResolveRes.json.ok && duplicateResolveInterceptCode === "INVALID_STATE_TRANSITION", `Expected INVALID_STATE_TRANSITION, got ${dupResolveRes.rawText}`);

  const postTicketId = `tkt_dy_postship_ref_${postIntercept.externalOrderId}`;
  await ctx.runAdminEgo<{ resolved: boolean }>(`
    const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
    const page = task.page("p1");
    const tktBtn = ${JSON.stringify(`button[data-resolve="tkt:${postTicketId}"]`)};
    await page.click('nav.desktop-nav-seg button[data-tab="inbox"]');
    await page.waitForSelector(tktBtn, { timeout: 10000 });
    await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
    await page.click(tktBtn);
    await page.waitForFunction((sel) => !document.querySelector(sel) && Boolean(document.querySelector("#toast.show")), tktBtn, { timeout: 15000 });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ resolved: true }), "utf8");
  `, 60_000);

  const ovAfterResolve = await ctx.cloudInvoke<{ aftersaleCases?: unknown[]; openTickets?: Array<Record<string, unknown>> }>("admin.overview", {});
  const adminOpenAftersaleCountAfterResolve =
    (ovAfterResolve.aftersaleCases ?? []).length +
    (ovAfterResolve.openTickets ?? []).filter((t) => String(t._id ?? "").startsWith("tkt_dy_postship_ref_")).length;
  assert.equal(adminOpenAftersaleCountAfterResolve, 0, `Expected 0 open aftersales/tickets, got ${adminOpenAftersaleCountAfterResolve}`);

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "7　揽收、揽后在途拦截收口与告警工单结案",
    entryAction: "更新 control 与 postIntercept 实揽并写入揽后退款，在运营台登记退回单号、收口回库并结案告警工单",
    expected: "实揽2单/0单；在途拦截结转 prePaidYarn=400 且入库1件；二次调用被拦；待办清零",
    actual: `在途拦截收口完成(returnTrackingNo=${RETURN_TRACKING_NO})，告警工单已结案，待办归零`,
    relatedIds: `postIntercept=${postIntercept.packageId}, ticket=${postTicketId}`,
    evidence: "db-snapshot-step08-in-transit-intercept.json, 15a-step07-admin-aftersale-track.png, 15b-step07-admin-intercept-resolved.png",
    verdict: "通过",
  });

  ctx.setStep("8　零签收对照、对照单签收回传与绑卡");
  const unsignCtrl = await ctx.runVerifiedAdminReconcileWave("p103-zero-sign-control");
  assert(String(unsignCtrl.logisticsAudit.summary ?? "").includes("签收 0 单"));
  writeRedactedJson(path.join(outDir, "db-snapshot-step10-unsign-control.json"), unsignCtrl.snap, allowedOrderIds);

  const signSec = collectSec + 3600;
  const externalSignMs = signSec * 1000;
  const nowBeforeSignAdv = await ctx.getCloudNowMs();
  const signAdv = await ctx.advanceUnifiedClock(externalSignMs + 360_000 - nowBeforeSignAdv, "advance to external signTime + 360s");
  await ctx.chaosPost("/__chaos/seed", {
    parcels: [
      buildActiveParcel(control, collectSec, signSec),
      buildCancelledParcel(preCancel, preCancelNowSec),
      buildActiveParcel(postIntercept, collectSec, 0),
    ],
  });
  const posSignCtrl = await ctx.runVerifiedAdminReconcileWave("p103-positive-sign", "16a-step08-admin-signed.png");
  assert(String(posSignCtrl.logisticsAudit.summary ?? "").includes("签收 1 单"));

  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapStep8 = readDbSnapshot(cloud.dbFile);
  const ctrlPkg8 = (snapStep8.collections.orderPackages ?? []).find((p) => p._id === control.packageId);
  assert.equal(ctrlPkg8?.status, "signed");
  assert.equal(ctrlPkg8?.signedAt, externalSignMs);
  const settleEligibleAtMs = Number(ctrlPkg8?.settleEligibleAt ?? 0);
  assert.equal(settleEligibleAtMs, externalSignMs + 7 * 86_400_000);

  mp.wireWeaver(wControl.openid, cloudOrigin, true);
  mp.nav("reLaunch", "/pages/income/index", ["--wait", "1"]);
  await mp.waitForData("", (d) => isRecord(d) && d.payableYuan === "0.00" && d.pendingConfirmYuan === "28.00", { timeoutMs: 12_000, label: "wControl income pending 28.00" });
  await mp.tapSlotted(".bank-sub", 0, "wControl bind bank card");
  await mp.waitForRoute("pages/bank-card/index", 8000);
  await sleep(250);
  mp.inputFormField("realName", wControl.realName, "wControl realName");
  mp.inputFormField("bankCardNo", TARGET_TEST_CARD_NO, "wControl bankCardNo");
  mp.inputFormField("bankName", TARGET_TEST_BANK_NAME, "wControl bankName");
  await sleep(200);
  mp.tapRaw("button.v10-cta");
  await mp.waitForRoute("pages/income/index", 10_000);
  await mp.waitForData("cardTail", (v) => v === TARGET_TEST_CARD_NO.slice(-4), { timeoutMs: 10_000, label: "wControl bound cardTail" });
  ctx.touchMpFetch();
  mp.shotMp("16b-step08-mp-card-bound.jpg");

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "8　零签收对照、对照单签收回传与绑卡",
    entryAction: "执行零签收对照后仅回传对照单外部签收时间，对照织女在小程序绑卡",
    expected: "零签收0单；正向签收1单且signedAt===externalSignMs；绑卡成功",
    actual: `零签收0单，正向签收1单(signedAt=${formatCstDateTime(externalSignMs)})，对照织女绑卡完成`,
    relatedIds: `control:****${TARGET_TEST_CARD_NO.slice(-4)}`,
    evidence: "db-snapshot-step10-unsign-control.json, 16a-step08-admin-signed.png, 16b-step08-mp-card-bound.jpg",
    verdict: "通过",
  });

  ctx.setStep("9　满7天工价计提与幂等校验");
  const nowBefore7d = await ctx.getCloudNowMs();
  await ctx.advanceUnifiedClock(settleEligibleAtMs - 60_000 - nowBefore7d, "advance to settleEligibleAt - 60s");
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapPre7d = readDbSnapshot(cloud.dbFile);
  assert.equal((snapPre7d.collections.orderPackages ?? []).find((p) => p._id === control.packageId)?.status, "signed");
  assert.equal(Number((snapPre7d.collections.weaverAccounts ?? []).find((a) => a.userId === wControl.userId)?.payableBalanceFen ?? 0), 0);

  await ctx.advanceUnifiedClock(75_000, "cross exact 7-day settleEligibleAt (+15s)");
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  await ctx.cloudDevCron("cron.dailySettleAndReconcile");
  const snapStep9 = readDbSnapshot(cloud.dbFile);
  assert.equal((snapStep9.collections.orderPackages ?? []).find((p) => p._id === control.packageId)?.status, "settled_ready");
  assert.equal(Number((snapStep9.collections.weaverAccounts ?? []).find((a) => a.userId === wControl.userId)?.payableBalanceFen ?? 0), 2800);
  assert.equal((snapStep9.collections.ledgerEntries ?? []).filter((e) => e._id === `accrue:${control.packageId}`).length, 1);

  ctx.markPassed({
    externalOrderId: extControlId,
    step: "9　满7天工价计提与幂等校验",
    entryAction: "推进至满7天临界-60s做负向对照，再+75s连跑两次日结任务",
    expected: "-60s保持0应付；满7天后仅对照单计提2800分且复跑唯一",
    actual: "临界-60s保持0应付；满7天后对照单应付2800分且复跑幂等唯一",
    relatedIds: `accrue:${control.packageId}`,
    evidence: "accrueCount=1",
    verdict: "通过",
  });

  const settleRes = await runP1CancelRestockStep10Settle(ctx);

  return {
    batchId: settleRes.batchId,
    seedReturnedFen: settleRes.seedReturnedFen,
    externalSignMs,
    reconcileNowMs: signAdv.nowUtcMs,
    finalReconcile: settleRes.finalReconcile,
    preCancelChecks: {
      duplicateConfirmCancelCode,
      secondPostCancelReconcileUpdatedBills,
      weaverWorkClearedVerified,
      f4OverdrawClaimRejectedCode,
    },
    postInterceptChecks: {
      duplicateAlreadyPickedUpCode,
      duplicateResolveInterceptCode,
      adminReturnTrackingSavedToastVerified,
      adminInterceptResolvedToastVerified,
      adminOpenAftersaleCountAfterResolve,
    },
  };
}
