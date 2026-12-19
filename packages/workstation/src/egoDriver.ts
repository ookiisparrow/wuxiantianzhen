import {
  CANCELLED_DOUDIAN_TRACK_STATUSES,
  DOUDIAN_API_ENDPOINTS,
  DOUDIAN_PAGE_URLS,
  assertOutboundDoudianOrderId,
  assertOutboundDoudianOrderIds,
} from "@wxtz/shared";
import {
  BIND_BROWSER_SESSION_SYM,
  assertBrowserLockToken,
  attachBrowserSessionBinder,
  createBrowserLockOwnerGuard,
} from "./browserSession.ts";
import {
  evaluateCancelPickupAfterState,
  evaluatePackageCombineConfig,
  processRpcBookingResult,
  toCancelPickupOutcome,
  toDispatchExecutionOutcome,
  type RpcBookingResult,
} from "./ego/bookingOutcome.ts";
import { createEgoScriptRuntime } from "./ego/egoScriptRunner.ts";
import {
  AbortedBeforeSubmitError,
  extractCaptureItemTimeBounds,
  extractDomWaybillsFromCdpAndRows,
  filterActiveShippedWaybillTexts,
  harvestTrackingNumbersFromJson,
  isBrowserNetworkHangError,
  matchesExactSkuToken,
  parseDoudianTimestampToSec,
  resolveAllowedDoudianOrigin,
  verifyOnlinePostSnapshotsBeforeSubmit,
  type AddressPrefillExecutionInput,
  type AddressPrefillExecutionResult,
  type BrowserRecoveryResult,
  type CancelPickupExecutionResult,
  type CaptureStopReason,
  type CapturedJsonResponse,
  type CloneListingExecutionResult,
  type DeltaProbeOptions,
  type DirectFetchEndpointKind,
  type DispatchGroupExecutionInput,
  type DispatchGroupExecutionResult,
  type DispatchPageSnapshot,
  type EgoBrowserTransport,
  type EgoCliTransportOptions,
  type EgoScriptClockOptions,
  type OnlinePostDomProbeResult,
  type PassiveCaptureResult,
  type StockDrawerExecutionResult,
} from "./ego/egoTypes.ts";
import { buildExportTriggerScriptSnippet, classifyExportVerifyGate } from "./ego/exportCenterDriver.ts";
import { buildFrontierInstallAndDrainSnippet, classifyFrontierPayload } from "./ego/frontierListener.ts";
import { DOM_HELPERS_JS, ONLINE_POST_ORDER_PARSER_JS } from "./ego/inPageSnippets.ts";
import {
  evalCancelOnlinePostPickupDom,
  evalCheckReuseOnlinePostPage,
  evalPrepOnlinePostDrawer,
  evalPrepOnlinePostRows,
  evalReadOnlinePostSnapshot,
  evalWaitDrawerClosed,
  evalWaitOrderInputVisible,
} from "./ego/in-page/dispatchDom.ts";
import { evalCheckPageRiskDomWithVc, evalIsOnlinePostUrl, evalLocationProtocol } from "./ego/in-page/pageCommon.ts";
import { createListingAndAddressMethods } from "./ego/listingAndAddressTransport.ts";
import {
  runOnlinePostDomPhase3,
  runOnlinePostRpcGroup,
  type OnlinePostDomPhase1Result,
} from "./ego/onlinePostTransport.ts";
import { createPassiveCaptureMethods, parseDeltaProbeBodies } from "./ego/passiveCaptureTransport.ts";
import { buildInPageRiskFetchSnippet, classifyDoudianApiRisk } from "./ego/riskGuard.ts";
import { errMsg } from "./fsUtils.ts";
import { DOUDIAN_AUTH_ERR_RE, DOUDIAN_CAPTCHA_ERR_RE, DOUDIAN_LOGIN_URL_RE } from "./rules/doudianRiskRules.ts";

export {
  AbortedBeforeSubmitError,
  buildExportTriggerScriptSnippet,
  buildFrontierInstallAndDrainSnippet,
  buildInPageRiskFetchSnippet,
  classifyDoudianApiRisk,
  classifyExportVerifyGate,
  classifyFrontierPayload,
  evaluateCancelPickupAfterState,
  evaluatePackageCombineConfig,
  extractCaptureItemTimeBounds,
  extractDomWaybillsFromCdpAndRows,
  filterActiveShippedWaybillTexts,
  harvestTrackingNumbersFromJson,
  isBrowserNetworkHangError,
  matchesExactSkuToken,
  parseDeltaProbeBodies,
  parseDoudianTimestampToSec,
  processRpcBookingResult,
  resolveAllowedDoudianOrigin,
  verifyOnlinePostSnapshotsBeforeSubmit,
  type AddressPrefillExecutionInput,
  type AddressPrefillExecutionResult,
  type BrowserRecoveryResult,
  type CancelPickupExecutionResult,
  type CaptureStopReason,
  type CapturedJsonResponse,
  type CloneListingExecutionResult,
  type DeltaProbeOptions,
  type DirectFetchEndpointKind,
  type DispatchGroupExecutionInput,
  type DispatchGroupExecutionResult,
  type DispatchPageSnapshot,
  type EgoBrowserTransport,
  type EgoCliTransportOptions,
  type EgoScriptClockOptions,
  type OnlinePostDomProbeResult,
  type PassiveCaptureResult,
  type RpcBookingResult,
  type StockDrawerExecutionResult,
};

/** 真实 `ego lite`（`ego-browser nodejs --session`）常驻长连接 CDP 驱动实现。 */
export function createEgoCliTransport(opts: EgoCliTransportOptions = {}): EgoBrowserTransport {
  const runtime = createEgoScriptRuntime(opts);
  const {
    spaceName,
    sessionId,
    checkWriteAllowed,
    runTransportScript,
    ensureOriginSnippet,
    runEgoPage,
    finishNonPersistentSpace,
    recoverBrowserNetwork,
    buildNodePacedFetchSnippet,
  } = runtime;
  const assertTransportLock = createBrowserLockOwnerGuard(opts.browserSession);
  const passive = createPassiveCaptureMethods(runtime);
  const listingAndAddress = createListingAndAddressMethods(runtime, {
    fetchProductSkuPreview: passive.fetchProductSkuPreview,
  });

  const transport: EgoBrowserTransport = {
    supportsPipelinedSubmitHook: true,
    recoverBrowserNetwork,

    async close() {
      if (!sessionId) return;
      try {
        await runTransportScript<{ ok: boolean }>(
          (outFile) => `const fs = await import("node:fs"); const c = globalThis.__wxtzSessions?.[${JSON.stringify(spaceName)}]; if (c?.task) { try { await c.task.finish({ keep: [] }); } catch (e) { console.warn("[ego] close task.finish failed:", e?.message || e); } delete globalThis.__wxtzSessions[${JSON.stringify(spaceName)}]; } fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ok: true }), "utf8");`,
          { timeoutMs: 8000 },
        );
      } catch (err) {
        console.warn("[egoDriver] close session failed:", errMsg(err));
      }
    },

    capturePassiveJson: passive.capturePassiveJson,
    runDeltaProbe: passive.runDeltaProbe,
    captureMultiplexedSweep: passive.captureMultiplexedSweep,
    queryAftersalesByOrderIds: passive.queryAftersalesByOrderIds,
    fetchProductSkuPreview: passive.fetchProductSkuPreview,
    drainFrontierEvents: passive.drainFrontierEvents,
    async triggerExportReport(params) {
      assertTransportLock(params.lockToken, "triggerExportReport");
      return passive.triggerExportReport(params);
    },
    probeOnlinePostDom: passive.probeOnlinePostDom,

    async executeDirectStockUpdate(params) {
      assertTransportLock(params.lockToken, "executeDirectStockUpdate");
      return listingAndAddress.executeDirectStockUpdate(params);
    },
    async executeCloneListing(params) {
      assertTransportLock(params.lockToken, "executeCloneListing");
      return listingAndAddress.executeCloneListing(params);
    },
    async executeStockDrawerUpdate(params) {
      assertTransportLock(params.lockToken, "executeStockDrawerUpdate");
      return listingAndAddress.executeStockDrawerUpdate(params);
    },
    async executeAddressModalPrefill(params) {
      assertTransportLock(params.lockToken, "executeAddressModalPrefill");
      return listingAndAddress.executeAddressModalPrefill(params);
    },

    async executeOnlinePostGroup({ input, locators, beforeSubmitClick, shouldAbort: callShouldAbort, lockToken }) {
      assertTransportLock(lockToken, "executeOnlinePostGroup");
      assertBrowserLockToken(lockToken, "executeOnlinePostGroup");
      assertOutboundDoudianOrderIds(input.targetOrderIds);
      const checkAborted = () => Boolean(callShouldAbort?.() || opts.shouldAbort?.());
      if (input.mode !== "assist_fill" && !input.dryRunReset) {
        const wNo = String(input.weaverNo ?? "").trim();
        checkWriteAllowed("dispatch_submit", wNo ? { weaverNos: [wNo] } : undefined);
      }
      const onlinePostRatePath = input.mode === "assist_fill" || input.dryRunReset ? DOUDIAN_API_ENDPOINTS.orderSearchList : DOUDIAN_API_ENDPOINTS.onlineSendCreateAndDeliver;

      if (input.preferDirectRpc !== false && (input.mode === "full_auto" || input.mode === "confirm_once" || Boolean(input.dryRunReset))) {
        const rpcOutcome = await runOnlinePostRpcGroup(runtime, {
          input,
          locators,
          onlinePostRatePath,
          beforeSubmitClick,
          checkAborted,
        });
        if (rpcOutcome) return rpcOutcome;
      }

      // Track B (Visual DOM)
      const phase1 = await runEgoPage<OnlinePostDomPhase1Result>({
        timeoutMs: 75_000, ratePath: onlinePostRatePath, forensicsSource: "executeOnlinePostGroup:domPhase1",
        captchaExpr: "Boolean(_out?.captchaDetected)", skipFinish: true,
        riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
        buildBody: () => `
const INPUT = ${JSON.stringify(input)}, LOC = ${JSON.stringify(locators)}, steps = [];
await page.cdp("Network.enable"); await page.events();
const reuseCheck = INPUT.reuseCurrentPage !== false ? await ${evalCheckReuseOnlinePostPage(DOM_HELPERS_JS, "{ loc: LOC }")} : { reused: false };

if (reuseCheck?.reused) {
  steps.push("同页会话复用，跳过重进在线寄件页面");
  await ${evalWaitDrawerClosed(DOM_HELPERS_JS, "{ loc: LOC }")};
} else {
  await page.goto(LOC.pageUrl, { timeout: 35000 });
  await ${evalWaitOrderInputVisible(DOM_HELPERS_JS, "{ loc: LOC }")};
}

const prepRows = await ${evalPrepOnlinePostRows(DOM_HELPERS_JS, "{ inp: INPUT, loc: LOC }")};
steps.push(...(prepRows.steps || []));

const prepDrawer = await ${evalPrepOnlinePostDrawer(DOM_HELPERS_JS, "{ inp: INPUT, loc: LOC, canFillDrawer: prepRows.drawerOpened }")};
steps.push(...(prepDrawer.steps || []));

const readSnapshot = () => { const snapArg = { loc: LOC, addrScan: prepDrawer, targetIds: INPUT.targetOrderIds || [], parentOrderIdByTarget: INPUT.parentOrderIdByTarget || {}, knownRefundIds: INPUT.knownRefundedOrderIds || [] }; return ${evalReadOnlinePostSnapshot(DOM_HELPERS_JS, "snapArg")}; };

${buildNodePacedFetchSnippet()}
${ONLINE_POST_ORDER_PARSER_JS}
const queryLiveBackend = async () => {
  try {
    const proto = await ${evalLocationProtocol()}.catch((e) => { console.warn("[ego] read location.protocol failed:", e?.message || e); return ""; });
    if (!/^https?:$/.test(proto)) return { supported: false };
    const cleanTargets = (INPUT.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean);
    if (!cleanTargets.length) return { supported: false };
    const parentMap = INPUT.parentOrderIdByTarget && typeof INPUT.parentOrderIdByTarget === "object" ? INPUT.parentOrderIdByTarget : {};
    const knownRefundSet = new Set((INPUT.knownRefundedOrderIds || []).map((s) => String(s).trim()).filter(Boolean));
    const searchIds = [...new Set(cleanTargets.map((id) => String(parentMap[id] || "").trim() || id.replace(/_\\d+$/, "")))];
    const maxPages = 20, reqPageSize = 100, allRows = [];
    let total = 0, effectivePageSize = reqPageSize, truncated = false;
    for (let p = 0; p < maxPages; p++) {
      if (p > 0) await sleep(80);
      const res = await safeFetchJson(buildOnlinePostSearchUrl(searchIds, p), { credentials: "include" }, 5000);
      if (res.captchaDetected || res.authRedirected) {
        return { supported: true, captchaDetected: Boolean(res.captchaDetected), authRedirected: Boolean(res.authRedirected), blockingAlerts: [res.authRedirected ? "DOM 双快照复核期间抖店登录失效" : "DOM 双快照复核期间触发抖店安全验证"], refundedIds: [], fingerprints: {} };
      }
      const badCode = firstNonZeroDoudianBizCode(res.body);
      if (!res.ok || !Array.isArray(res.body?.data) || badCode !== undefined) {
        return { supported: true, blockingAlerts: ["DOM 双快照后端复核接口异常（" + (badCode !== undefined ? "code=" + String(badCode) : (res.reason || "HTTP " + String(res.status ?? "error"))) + "），按 Fail-Closed 中止自动发件"], refundedIds: [], fingerprints: {} };
      }
      const rows = res.body.data;
      allRows.push(...rows);
      const pt = Number(res.body?.total ?? res.body?.count ?? 0);
      if (Number.isFinite(pt) && pt > total) total = pt;
      if (p === 0 && rows.length > 0 && rows.length < effectivePageSize && (total > rows.length || (total === 0 && (searchIds.length > rows.length || cleanTargets.length > rows.length || hasUnseenOnlinePostTargets(allRows, cleanTargets, searchIds))))) effectivePageSize = rows.length;
      if (rows.length === 0) { if (total > 0 && allRows.length < total) truncated = true; break; }
      if (total > 0 && allRows.length >= total) break;
      if (total === 0 && rows.length < effectivePageSize) break;
      if (p === maxPages - 1 && ((total > 0 && allRows.length < total) || (total === 0 && rows.length >= effectivePageSize))) truncated = true;
    }
    const parsed = parseOnlinePostOrders({ data: allRows, total }, new Set(cleanTargets), knownRefundSet, false);
    const liveAlerts = [...parsed.riskAlerts];
    const refundedIds = [...parsed.rowRefundedOrderIds];
    if (truncated) liveAlerts.push("DOM 双快照后端复核分页不完整，按 Fail-Closed 中止自动发件");
    const foundSet = new Set([...parsed.selectedOrderIds, ...refundedIds]);
    const missingTargets = cleanTargets.filter((id) => !foundSet.has(id));
    if (missingTargets.length > 0) {
      liveAlerts.push("DOM 双快照后端待寄件复核缺失目标单（可能已进入售后或已取消）：" + missingTargets.slice(0, 5).join(","));
      refundedIds.push(...missingTargets);
    }
    return { supported: true, blockingAlerts: [...new Set(liveAlerts)], refundedIds: [...new Set(refundedIds)], fingerprints: parsed.addressFingerprints };
  } catch (e) {
    return { supported: true, blockingAlerts: ["DOM 双快照后端复核异常：" + String(e?.message || e).slice(0, 100)], refundedIds: [], fingerprints: {} };
  }
};

const rawFirst = await readSnapshot(), liveFirst = await queryLiveBackend();
await sleep(500);
const rawSecond = await readSnapshot(), liveSecond = await queryLiveBackend();
const mergeLive = (rawSnap, live) => {
  const { _domRowDigest, ...clean } = rawSnap;
  if (live?.supported) {
    clean.blockingAlerts = [...new Set([...(clean.blockingAlerts || []), ...(live.blockingAlerts || [])])];
    clean.rowRefundedOrderIds = [...new Set([...(clean.rowRefundedOrderIds || []), ...(live.refundedIds || [])])];
  }
  return clean;
};
const firstSnapshot = mergeLive(rawFirst, liveFirst), secondSnapshot = mergeLive(rawSecond, liveSecond);
if (rawFirst._domRowDigest && rawSecond._domRowDigest && rawFirst._domRowDigest !== rawSecond._domRowDigest) {
  secondSnapshot.blockingAlerts = [...new Set([...secondSnapshot.blockingAlerts, "二次复核期间页面订单行内容发生变化，已中止下单"])];
}
if (liveFirst?.supported && liveSecond?.supported) {
  const fp1 = liveFirst.fingerprints || {}, fp2 = liveSecond.fingerprints || {};
  const diffK = [...new Set([...Object.keys(fp1), ...Object.keys(fp2)])].find((k) => fp1[k] !== fp2[k]);
  if (diffK) secondSnapshot.blockingAlerts = [...new Set([...secondSnapshot.blockingAlerts, "订单 " + diffK + " 在 DOM 双快照 500ms 期间后端状态/收货地址发生变更，已中止下单"])];
}
const allAlerts = [...(firstSnapshot.blockingAlerts || []), ...(secondSnapshot.blockingAlerts || [])];
return {
  firstSnapshot, secondSnapshot, steps,
  captchaDetected: Boolean(liveFirst?.captchaDetected || liveSecond?.captchaDetected || allAlerts.some((a) => ${DOUDIAN_CAPTCHA_ERR_RE.toString()}.test(String(a)))),
  authRedirected: Boolean(liveFirst?.authRedirected || liveSecond?.authRedirected || allAlerts.some((a) => ${DOUDIAN_AUTH_ERR_RE.toString()}.test(String(a)))),
};`,
      });

      const wrapTrackB = (r: Omit<DispatchGroupExecutionResult, "outcome">): DispatchGroupExecutionResult => ({
        ...r,
        outcome: toDispatchExecutionOutcome(r),
      });
      const gateVerdict = verifyOnlinePostSnapshotsBeforeSubmit(input, phase1.firstSnapshot, phase1.secondSnapshot);
      const steps = [...(phase1.steps ?? [])];
      const riskBlocked = Boolean(phase1.authRedirected || phase1.captchaDetected);
      if (riskBlocked || (!gateVerdict.passed && input.mode !== "assist_fill" && !input.dryRunReset)) {
        const riskErr = phase1.authRedirected
          ? "AUTH_EXPIRED: 抖店登录已失效，已中止发件"
          : phase1.captchaDetected
            ? "CAPTCHA_REQUIRED: 触发抖店安全验证，已中止发件"
            : undefined;
        steps.push(`⛔ Node 5 锁校验未通过（未点击提交）：${riskErr ?? gateVerdict.reason ?? "安全锁拦截"}`);
        await finishNonPersistentSpace();
        return wrapTrackB({
          ok: !riskBlocked,
          firstSnapshot: phase1.firstSnapshot,
          secondSnapshot: phase1.secondSnapshot,
          submitted: false,
          ...(phase1.authRedirected ? { authRedirected: true } : {}),
          ...(phase1.captchaDetected ? { captchaDetected: true } : {}),
          capturedTrackingNos: [],
          steps,
          ...(riskErr ? { error: riskErr } : {}),
        });
      }
      if (input.mode === "full_auto" && !input.dryRunReset) {
        const abortTrackB = async (): Promise<DispatchGroupExecutionResult> => {
          steps.push("⛔ 收到停止/熔断指令，DOM Phase 3 下单前已中止（未提交）");
          await finishNonPersistentSpace();
          return wrapTrackB({
            ok: true,
            firstSnapshot: phase1.firstSnapshot,
            secondSnapshot: phase1.secondSnapshot,
            submitted: false,
            ambiguous: false,
            capturedTrackingNos: [],
            steps,
          });
        };
        if (checkAborted()) return abortTrackB();
        try {
          if (beforeSubmitClick) await beforeSubmitClick();
        } catch (err) {
          if (err instanceof AbortedBeforeSubmitError || checkAborted()) return abortTrackB();
          throw err;
        }
        if (checkAborted()) return abortTrackB();
      }

      return runOnlinePostDomPhase3(runtime, {
        input,
        locators,
        onlinePostRatePath,
        phase1,
        steps,
      });
    },

    async cancelOnlinePostPickup({ externalOrderId, trackingNo, weaverNo, locators, lockToken }) {
      assertTransportLock(lockToken, "cancelOnlinePostPickup");
      assertBrowserLockToken(lockToken, "cancelOnlinePostPickup");
      const outboundOid = assertOutboundDoudianOrderId(externalOrderId);
      const wNo = String(weaverNo ?? opts.getPendingCancelWeaverNo?.() ?? "").trim();
      checkWriteAllowed("cancel_pickup", wNo ? { weaverNos: [wNo] } : undefined);
      const pageUrl = locators.pageUrl || DOUDIAN_PAGE_URLS.onlinePost, cleanTrack = (trackingNo ?? "").trim();
      const raw = await runEgoPage<
        Partial<CancelPickupExecutionResult> & { finalObs?: { afterRowText?: string; pageCancelledText?: boolean; isLoading: boolean; hasExplicitEmptyState: boolean; renderedRowCount: number } }
      >({
        timeoutMs: 85_000, ratePath: DOUDIAN_API_ENDPOINTS.onlineSendCancelTrackNos, forensicsSource: "cancelOnlinePostPickup",
        captchaExpr: `Boolean(_out?.detail && ${DOUDIAN_CAPTCHA_ERR_RE.toString()}.test(String(_out.detail)))`,
        riskFlags: (r) => ({ captchaDetected: Boolean(r.detail && DOUDIAN_CAPTCHA_ERR_RE.test(r.detail)), authRedirected: Boolean(r.detail && DOUDIAN_AUTH_ERR_RE.test(r.detail)) }),
        buildBody: () => `
const LOC = ${JSON.stringify(locators)}, TARGET_OID = ${JSON.stringify(outboundOid)}, TARGET_TRACK = ${JSON.stringify(cleanTrack)};
${ensureOriginSnippet(pageUrl, 2200)}
if (${DOUDIAN_LOGIN_URL_RE.toString()}.test(String(await page.url()))) return { outcome: "cancel_failed", detail: "AUTH_EXPIRED: 抖店登录已失效，无法自动取消寄件" };
${buildNodePacedFetchSnippet()}
const rpcCancel = await (async ({ oid, track }) => {
  const PICKED_UP = new Set(["collected", "on_the_way", "delivering", "wait_pick", "signed", "returned"]);
  const CANCELLED = new Set(${JSON.stringify([...CANCELLED_DOUDIAN_TRACK_STATUSES])});
  const queryTokens = [...new Set([track, oid].filter(Boolean))];
  const isBizOkBody = (b) => Boolean(b && typeof b === "object" && !Array.isArray(b) && !firstNonZeroDoudianBizCode(b));
  const fmtRiskDetail = (r, prefix) => {
    const tag = r.authRedirected ? "AUTH_EXPIRED: " : "CAPTCHA_REQUIRED: ";
    const extra = [r.verifyType, r.reason].filter(Boolean).join(" / ");
    return tag + prefix + (r.authRedirected ? "登录已失效" : "触发抖店安全验证，请人工处理") + (extra ? "（" + extra + "）" : "");
  };
  const matchesPkg = (pkg) => {
    if (!pkg || typeof pkg !== "object") return false;
    const pt = String(pkg.tracking_no || "").trim();
    if (track && pt && pt !== track) return false;
    const hit = (Array.isArray(pkg.order_list) ? pkg.order_list : []).some((o) => String(o?.shop_order_id || "").trim() === oid || (Array.isArray(o?.product_item) && o.product_item.some((p) => String(p?.item_order_id || "").trim() === oid)));
    return hit || (Boolean(track) && pt === track);
  };
  const findPkg = async (errPrefix) => {
    for (const qt of queryTokens) {
      for (const st of ["deliver_goods_finish", "deliver_goods_wait"]) {
        const r = await safeFetchJson("${DOUDIAN_API_ENDPOINTS.onlineSendSearchPackageList}?appid=1&source=online_send&deliver_type=5&deliver_goods_status=" + st + "&package_type=0&page=0&pageSize=50&order=desc&order_by=fetch_tracking_no_time&receiver_address=%5B%5D&order_id_or_track_no=" + encodeURIComponent(qt) + "&_bid=ffa_order&aid=4272", { credentials: "include" }, 11000);
        if (r.captchaDetected || r.authRedirected) return { riskErr: fmtRiskDetail(r, errPrefix) };
        const hit = r.ok && isBizOkBody(r.body) && Array.isArray(r.body?.data) ? r.body.data.find(matchesPkg) : null;
        if (hit) return { pkg: hit };
      }
    }
    return { pkg: null };
  };
  const found = await findPkg("取消寄件查询");
  if (found.riskErr) return { handled: true, outcome: "cancel_failed", detail: found.riskErr };
  if (!found.pkg) return { handled: false };
  const pkgTrack = String(found.pkg.tracking_no || track || "").trim(), pkgCarrier = String(found.pkg.logistics_company_code || "").trim(), pkgStatus = String(found.pkg.online_send_track_status || "").trim().toLowerCase();
  const buttons = Array.isArray(found.pkg.buttons) ? found.pkg.buttons.map(String) : [];
  if (CANCELLED.has(pkgStatus)) return { handled: true, outcome: "cancelled", trackingNo: pkgTrack, detail: "抖店寄件单已处于取消状态（" + pkgStatus + "）" };
  if (PICKED_UP.has(pkgStatus)) return { handled: true, outcome: "already_picked_up", trackingNo: pkgTrack, detail: "快递已揽收或已在途（" + pkgStatus + "），自动升格在途拦截" };
  if (!buttons.includes("cancel_online_send")) return { handled: false };
  if (!pkgTrack || !pkgCarrier) return { handled: false };
  const cRes = await safeFetchJson("${DOUDIAN_API_ENDPOINTS.onlineSendCancelTrackNos}?_bid=ffa_order&aid=4272", {
    method: "POST", credentials: "include", headers: { "content-type": "application/json" },
    body: JSON.stringify({ appid: 1, tab: 1, cancel_list: [{ tracking_no: pkgTrack, logistics_company_code: pkgCarrier }], cancel_reason_list: ["不想寄/下错单了"] }),
  }, 11000);
  if (cRes.captchaDetected || cRes.authRedirected) return { handled: true, outcome: "cancel_failed", trackingNo: pkgTrack, detail: fmtRiskDetail(cRes, "取消寄件") };
  if (!cRes.ok || !cRes.body || typeof cRes.body !== "object") return { handled: false };
  const cData = cRes.body.data && typeof cRes.body.data === "object" ? cRes.body.data : {};
  const failList = Array.isArray(cData.fail_list) ? cData.fail_list : [], successList = Array.isArray(cData.success_list) ? cData.success_list : [];
  if (failList.length) {
    const fm = String(failList[0]?.fail_msg || cRes.body.msg || "取消寄件失败");
    const picked = /已揽收|已取件|已收件|已发出|待自提|运输中|派送中|派件中|已签收/.test(fm);
    return { handled: true, outcome: picked ? "already_picked_up" : "cancel_failed", trackingNo: pkgTrack, detail: (picked ? "取消时发现快递已被揽收：" : "直连取消寄件失败：") + fm };
  }
  if (isBizOkBody(cRes.body)) {
    if (successList.some((x) => (typeof x === "string" ? x.trim() : String(x?.tracking_no || "").trim()) === pkgTrack)) {
      return { handled: true, outcome: "cancelled", trackingNo: pkgTrack, detail: "已通过在线寄件直连 RPC 取消预约快递单并核验成功" };
    }
    const verify = await findPkg("取消后核验");
    if (verify.riskErr) return { handled: true, outcome: "cancel_failed", trackingNo: pkgTrack, detail: verify.riskErr };
    if (verify.pkg) {
      const afterSt = String(verify.pkg.online_send_track_status || "").trim().toLowerCase();
      if (CANCELLED.has(afterSt)) return { handled: true, outcome: "cancelled", trackingNo: pkgTrack, detail: "已通过在线寄件直连 RPC 取消预约快递单并经 searchPackageList 回读确认（" + afterSt + "）" };
      if (PICKED_UP.has(afterSt)) return { handled: true, outcome: "already_picked_up", trackingNo: pkgTrack, detail: "取消后回读发现快递已揽收或在途（" + afterSt + "），自动升格在途拦截" };
      return { handled: true, outcome: "cancel_failed", trackingNo: pkgTrack, detail: "取消接口返回空 success_list 且回读状态仍为 " + (afterSt || "未取消") + "，未确认取消" };
    }
    return { handled: true, outcome: "cancel_failed", trackingNo: pkgTrack, detail: "取消接口返回空 success_list 且回读未确认已取消状态，请人工核对" };
  }
  return { handled: false };
})({ oid: TARGET_OID, track: TARGET_TRACK }).catch((e) => { console.warn("[ego] rpcCancel failed, falling back to DOM:", e?.message || e); return { handled: false }; });

if (rpcCancel?.handled) return { outcome: rpcCancel.outcome, ...(rpcCancel.trackingNo || TARGET_TRACK ? { trackingNo: rpcCancel.trackingNo || TARGET_TRACK } : {}), detail: rpcCancel.detail };
if (!(await ${evalIsOnlinePostUrl()}.catch((e) => { console.warn("[ego] check online-post url failed:", e?.message || e); return false; }))) {
  await page.goto(${JSON.stringify(pageUrl)}, { waitUntil: "domcontentloaded" }).catch((e) => { console.warn("[ego] cancelOnlinePostPickup goto failed:", e?.message || e); }); await sleep(2200);
}
const domRisk = await ${evalCheckPageRiskDomWithVc(DOM_HELPERS_JS)}.catch((e) => { console.warn("[ego] cancelOnlinePostPickup domRisk evaluate failed:", e?.message || e); return { finalUrl: "", authRedirected: false, captchaDetected: false, vcActive: false }; });
if (domRisk.authRedirected || ${DOUDIAN_LOGIN_URL_RE.toString()}.test(String(domRisk.finalUrl || ""))) {
  return { outcome: "cancel_failed", ...(TARGET_TRACK ? { trackingNo: TARGET_TRACK } : {}), detail: "AUTH_EXPIRED: 取消寄件页面已跳转登录页，抖店登录已失效" };
}
if (domRisk.captchaDetected || domRisk.vcActive) {
  return { outcome: "cancel_failed", ...(TARGET_TRACK ? { trackingNo: TARGET_TRACK } : {}), detail: "CAPTCHA_REQUIRED: 取消寄件页面触发抖店安全验证，请人工处理" };
}
const res = await ${evalCancelOnlinePostPickupDom(DOM_HELPERS_JS, DOUDIAN_LOGIN_URL_RE.toString(), "{ loc: LOC, oid: TARGET_OID, track: TARGET_TRACK }")};
return { ...res, ...(TARGET_TRACK ? { trackingNo: TARGET_TRACK } : {}) };`,
      });
      if (raw.finalObs) {
        const verdict = evaluateCancelPickupAfterState(raw.finalObs);
        const track = raw.trackingNo || cleanTrack;
        const out: CancelPickupExecutionResult = {
          outcome: verdict.outcome,
          ...(track ? { trackingNo: track } : {}),
          detail: verdict.detail,
        };
        return { ...out, writeOutcome: toCancelPickupOutcome(out) };
      }
      const out: CancelPickupExecutionResult = {
        outcome: raw.outcome ?? "cancel_failed",
        ...(raw.trackingNo || cleanTrack ? { trackingNo: raw.trackingNo || cleanTrack } : {}),
        detail: raw.detail ?? "取消寄件失败",
      };
      return { ...out, writeOutcome: toCancelPickupOutcome(out) };
    },
  };
  attachBrowserSessionBinder(transport, (session) => {
    assertTransportLock[BIND_BROWSER_SESSION_SYM]?.(session);
  });
  return transport;
}
