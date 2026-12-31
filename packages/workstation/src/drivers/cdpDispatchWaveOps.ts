import {
  DOUDIAN_API_ENDPOINTS,
  formatOutboundDoudianOrderIds,
  inferCarrierCodeFromTrackingNo,
  normalizeDoudianShopId,
  stripSyntheticChildSuffix,
  type DispatchWaveResult,
  type DoudianDispatchGroupItem,
  type DoudianOutboundOrderId,
  type EnvStage,
  type OrderFulfillmentCard,
} from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { BrowserLockToken } from "../browserSession.ts";
import {
  buildParentOrderIdByTarget,
  commitDouyinBatchToCloud,
  filterDispatchGroups,
  parseGroupOrderIds,
} from "../domainHelpers.ts";
import type { EgoBrowserTransport, PassiveCaptureResult } from "../egoDriver.ts";
import { chunkArray, errMsg, isRecord } from "../fsUtils.ts";
import {
  mergeDoudianAftersaleResponses,
  mergeDoudianParcelResponses,
  type ParsedAftersaleRow,
} from "../jsonParsers.ts";
import {
  assertPersistentDispatchWalPath,
  deriveDispatchCheckpointKey,
  findPendingDispatchCheckpoint,
  normalizeDispatchWalPath,
  removeDispatchCheckpoint,
  upsertDispatchCheckpoint,
  type SyncCursorsState,
} from "../stateStore.ts";
import {
  runDispatchWaveWriter,
  type WorkstationDispatchWaveOptions,
} from "../writers/dispatchWriter.ts";
import {
  assertCaptureHealthy,
  assertMatchedJson,
  isRiskOrAuthFault,
  type CaptureEndpointFn,
  type CdpDispatchConfig,
  type WorkstationCloudClient,
} from "./cdpDriverTypes.ts";
import {
  extractFailedLogisticsImportIds,
  type DouyinLogisticsImportResponse,
} from "./dispatchWalReconciler.ts";

export function isActiveHighRiskMakingCard(card: OrderFulfillmentCard | undefined): boolean {
  if (!card?.found || !card.isMakingOrPast) return false;
  const st = String(card.packageStatus ?? "");
  const shipSt = String(card.shipmentStatus ?? "");
  if (st === "refunded" || st === "quality_refunded" || st === "returned") return false;
  if (st === "cancelled_made" && (!shipSt || shipSt === "cancelled")) return false;
  return true;
}

export async function batchLookupFulfillmentCards(
  cloud: WorkstationCloudClient,
  externalOrderIds: readonly string[],
  shouldAbort?: () => boolean,
): Promise<Map<string, OrderFulfillmentCard>> {
  const uniqueIds = [...new Set(externalOrderIds.map((s) => String(s ?? "").trim()).filter(Boolean))];
  const cards = new Map<string, OrderFulfillmentCard>();
  for (const chunk of chunkArray(uniqueIds, 200)) {
    if (shouldAbort?.()) throw new Error("紧急急停已触发，退单碰撞检查已中止");
    try {
      const res = await cloud.invoke("admin.batchLookupOrderFulfillmentCards", { externalOrderIds: chunk });
      if (isRecord(res?.cards)) {
        for (const [oid, card] of Object.entries(res.cards)) if (card) cards.set(oid, card as OrderFulfillmentCard);
        continue;
      }
    } catch (err) {
      console.warn(`[cdp] batchLookupOrderFulfillmentCards failed, falling back to single lookup: ${errMsg(err)}`);
    }
    for (const oid of chunk) {
      if (shouldAbort?.()) throw new Error("紧急急停已触发，退单碰撞检查已中止");
      try {
        const card = await cloud.invoke("admin.lookupOrderFulfillmentCard", { externalOrderId: oid });
        if (card) cards.set(oid, card);
      } catch (singleErr) {
        throw new Error(`退单履约状态查询失败：${errMsg(singleErr)}`);
      }
    }
  }
  return cards;
}

export function isolateRefundedDispatchGroups(
  groups: readonly DoudianDispatchGroupItem[],
  refundedSet: ReadonlySet<string>,
  opts?: { onlyEligibleNow?: boolean; nowMs?: number },
): { groups: DoudianDispatchGroupItem[]; isolatedDetails: NonNullable<DispatchWaveResult["details"]> } {
  if (refundedSet.size === 0) return { groups: [...groups], isolatedDetails: [] };
  const nowMs = opts?.nowMs ?? Date.now();
  const isRefundedId = (id: string): boolean => {
    const clean = id.trim();
    return Boolean(clean) && (refundedSet.has(clean) || refundedSet.has(stripSyntheticChildSuffix(clean)));
  };
  const kept: DoudianDispatchGroupItem[] = [];
  const isolatedDetails: NonNullable<DispatchWaveResult["details"]> = [];
  for (const g of groups) {
    if (g.blockedReason) { kept.push(g); continue; }
    const pkgs = g.packages ?? [];
    if (pkgs.length > 0) {
      const healthyPkgs = pkgs.filter((p) =>
        !p.externalOrderIds.some(isRefundedId) && !(p.parentExternalOrderIds ?? []).some(isRefundedId),
      );
      if (healthyPkgs.length === pkgs.length) {
        const rawOids = parseGroupOrderIds(g);
        if (!rawOids.some(isRefundedId)) { kept.push(g); continue; }
        const healthyOids = rawOids.filter((id) => !isRefundedId(id));
        isolatedDetails.push({
          weaverId: g.weaverId, weaverNo: g.weaverNo, outcome: "blocked",
          blockKind: "refund_blocked", reason: "发前精准退单核对命中活跃售后，已隔离防发件",
        });
        if (healthyOids.length > 0) {
          kept.push({ ...g, commaOrderIds: healthyOids.join(","), unscheduledCommaOrderIds: healthyOids.join(",") });
        }
        continue;
      }
      isolatedDetails.push({
        weaverId: g.weaverId, weaverNo: g.weaverNo, outcome: "blocked",
        blockKind: "refund_blocked", reason: "发前精准退单核对命中活跃售后，已隔离防发件",
      });
      if (healthyPkgs.length === 0) continue;
      const healthyAllIds = [...new Set(healthyPkgs.flatMap((p) => p.externalOrderIds))];
      const healthyUnscheduled = healthyPkgs.filter((p) =>
        !(p.shipmentStatus === "pickup_scheduled" || Boolean(p.trackingNo)) &&
        !(opts?.onlyEligibleNow && typeof p.dispatchEligibleAt === "number" && p.dispatchEligibleAt > nowMs),
      );
      const healthyUnschedIds = [...new Set(healthyUnscheduled.flatMap((p) => p.externalOrderIds))];
      if (healthyUnschedIds.length === 0) continue;
      kept.push({
        ...g,
        packageCount: healthyPkgs.length,
        unscheduledPackageCount: healthyUnscheduled.length,
        commaOrderIds: healthyAllIds.join(","),
        unscheduledCommaOrderIds: healthyUnschedIds.join(","),
        packages: healthyPkgs,
      });
      continue;
    }
    const rawOids = parseGroupOrderIds(g);
    const healthyOids = rawOids.filter((id) => !isRefundedId(id));
    if (healthyOids.length === rawOids.length) { kept.push(g); continue; }
    isolatedDetails.push({
      weaverId: g.weaverId, weaverNo: g.weaverNo, outcome: "blocked",
      blockKind: "refund_blocked", reason: "发前精准退单核对命中活跃售后，已隔离防发件",
    });
    if (healthyOids.length > 0) {
      kept.push({ ...g, commaOrderIds: healthyOids.join(","), unscheduledCommaOrderIds: healthyOids.join(",") });
    }
  }
  return { groups: kept, isolatedDetails };
}

function recordCloudDroppedRefunded(
  before: readonly DoudianDispatchGroupItem[],
  after: readonly DoudianDispatchGroupItem[],
  refundedSet: ReadonlySet<string>,
): NonNullable<DispatchWaveResult["details"]> {
  if (refundedSet.size === 0 || before.length === 0) return [];
  const afterOrderIdsByWeaver = new Map<string, Set<string>>();
  for (const g of after) afterOrderIdsByWeaver.set(g.weaverId, new Set(parseGroupOrderIds(g)));
  const dropped: NonNullable<DispatchWaveResult["details"]> = [];
  for (const g of before) {
    if (g.blockedReason) continue;
    const beforeOids = parseGroupOrderIds(g);
    const afterSet = afterOrderIdsByWeaver.get(g.weaverId);
    const lostAny = beforeOids.some((oid) => !afterSet?.has(oid));
    if (lostAny) {
      dropped.push({
        weaverId: g.weaverId,
        weaverNo: g.weaverNo,
        outcome: "blocked",
        blockKind: "refund_blocked",
        reason: "发前实时退单巡检命中活跃售后，已自动同步冻结防发件",
      });
    }
  }
  return dropped;
}

export interface DispatchWaveOpDeps {
  transport: EgoBrowserTransport;
  cloud: WorkstationCloudClient;
  walPath: string | null | undefined;
  nowFn: () => number;
  waybillRetryDelaysMs: readonly number[];
  getLocators: () => DoudianLocatorsConfig;
  getDispatchConfig: () => CdpDispatchConfig;
  getCloudEnvStage?: () => EnvStage | undefined;
  getShouldAbort: () => (() => boolean) | undefined;
  captureEndpoint: CaptureEndpointFn;
  updateSyncCursors: (patch: SyncCursorsState) => void;
  reconcilePendingDispatchWal: (forceReconcile: boolean) => Promise<void>;
  assertValidAftersaleCapture: (cap: PassiveCaptureResult, label: string) => PassiveCaptureResult["responses"];
  verifyCaptureShopIdentity?: (cap: PassiveCaptureResult, label: string) => void;
  verifyActiveShopIdentity?: (label: string) => void;
}

export async function executeDispatchWaveOp(
  deps: DispatchWaveOpDeps,
  opts: WorkstationDispatchWaveOptions & { preferDirectRpc?: boolean },
  lockToken: BrowserLockToken,
): Promise<DispatchWaveResult> {
  const { nowFn, cloud } = deps;
  const walPath = normalizeDispatchWalPath(deps.walPath);
  const nowSec = Math.floor(nowFn() / 1000);

  await deps.reconcilePendingDispatchWal(Boolean(opts.reconcileBeforeDispatch));

  const cfg = deps.getDispatchConfig();
  const walScopeFields = {
    ...(cfg.doudianShopId ? { doudianShopId: normalizeDoudianShopId(cfg.doudianShopId) } : {}),
    ...(deps.getCloudEnvStage?.() ? { cloudEnvStage: deps.getCloudEnvStage() } : {}),
  };
  const preferDirectRpc = opts.preferDirectRpc ?? cfg.onlinePostDirectRpc;
  const afterStart30dSec = nowSec - 30 * 86400;
  const onlyEligibleNow = !opts.singleWeaverId && !opts.urgentOnly;

  const runFullAftersaleScan = async (): Promise<{
    refundedSet: Set<string>;
    detectedRefundRows: ParsedAftersaleRow[];
    closedOrderIds: string[];
    closedEntries: NonNullable<ReturnType<typeof mergeDoudianAftersaleResponses>["closedEntries"]>;
  }> => {
    const cap = await deps.captureEndpoint("aftersaleList", "发前实时退单巡检", {
      paginate: true, maxPages: 30, preferMaxPageSize: true, stopBeforeEpochSec: afterStart30dSec, applyTimeStartSec: afterStart30dSec,
    });
    const merged = mergeDoudianAftersaleResponses(deps.assertValidAftersaleCapture(cap, "发前退单巡检"));
    if (merged.unrecognizedStatusCount > 0) throw new Error(`发前退单巡检含 ${merged.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止发件`);
    if (cap.newestItemEpochSec) deps.updateSyncCursors({ aftersaleWatermarkSec: cap.newestItemEpochSec });
    const refundedSet = new Set<string>();
    for (const x of merged.rows) {
      const ext = x.externalOrderId?.trim();
      const parent = x.parentExternalOrderId?.trim();
      if (ext) refundedSet.add(ext);
      if (parent && (!ext || ext === parent || ext.startsWith(`${parent}_`))) refundedSet.add(parent);
    }
    return {
      refundedSet,
      detectedRefundRows: merged.rows,
      closedOrderIds: merged.closedOrderIds ?? [],
      closedEntries: merged.closedEntries ?? [],
    };
  };
  const fetchQueue = () =>
    cloud.invoke("admin.listDoudianDispatchQueue", {
      ...(cfg.doudianShopId ? { doudianShopId: cfg.doudianShopId } : {}),
      onlyEligibleNow,
    });

  let queueRes: { groups: DoudianDispatchGroupItem[] };
  let liveRefundedOrderIds: string[];
  let isolatedRefundDetails: NonNullable<DispatchWaveResult["details"]> = [];
  let groupsForWave: DoudianDispatchGroupItem[];
  const allowPreDropRefunded = opts.mode !== "assist_fill" && !opts.dryRunReset;
  if (typeof deps.transport.queryAftersalesByOrderIds === "function") {
    queueRes = await fetchQueue();
    const beforeGroups = filterDispatchGroups(queueRes.groups ?? [], opts, nowFn());
    const queryIds: DoudianOutboundOrderId[] = formatOutboundDoudianOrderIds(
      beforeGroups
        .filter((g) => !g.blockedReason)
        .flatMap((g) => [
          ...parseGroupOrderIds(g, true),
          ...(g.packages ?? []).flatMap((p) => p.parentExternalOrderIds ?? []),
        ]),
    );
    const refundedSet = new Set<string>();
    const detectedRefundByExt = new Map<string, ParsedAftersaleRow>();
    const closedOrderIdSet = new Set<string>();
    const closedEntriesAll: NonNullable<ReturnType<typeof mergeDoudianAftersaleResponses>["closedEntries"]> = [];
    if (queryIds.length > 0) {
      for (const chunk of chunkArray(queryIds, 160)) {
        const cap = await deps.transport.queryAftersalesByOrderIds(chunk);
        assertCaptureHealthy(cap, "发前精准退单核对");
        deps.verifyCaptureShopIdentity?.(cap, "发前精准退单核对");
        const merged = mergeDoudianAftersaleResponses(deps.assertValidAftersaleCapture(cap, "发前精准退单核对"));
        if (merged.unrecognizedStatusCount > 0) throw new Error(`发前精准退单核对含 ${merged.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止发件`);
        for (const r of merged.rows) {
          const ext = r.externalOrderId?.trim();
          const parent = r.parentExternalOrderId?.trim();
          if (ext) {
            refundedSet.add(ext);
            detectedRefundByExt.set(ext, r);
          }
          if (parent && (!ext || ext === parent || ext.startsWith(`${parent}_`))) refundedSet.add(parent);
        }
        for (const cid of merged.closedOrderIds ?? []) if (cid.trim()) closedOrderIdSet.add(cid.trim());
        for (const ce of merged.closedEntries ?? []) closedEntriesAll.push(ce);
      }
    }
    liveRefundedOrderIds = [...refundedSet];
    const closedOrderIds = [...closedOrderIdSet].filter((id) => !refundedSet.has(id));
    const closedEntries = closedEntriesAll.filter((ce) => !refundedSet.has(ce.externalOrderId));
    if (detectedRefundByExt.size > 0 || closedOrderIds.length > 0 || closedEntries.length > 0) {
      await commitDouyinBatchToCloud({
        cloud,
        orderRows: [],
        refundRows: [...detectedRefundByExt.values()],
        closedRefundExternalIds: closedOrderIds,
        closedRefundEntries: closedEntries,
        doudianShopId: cfg.doudianShopId,
        chunkSize: 250,
        closedChunkSize: 500,
        autoDispatchNow: false,
        skipWhenAllEmpty: true,
      });
      queueRes = await fetchQueue();
    }
    const scopedGroups = filterDispatchGroups(queueRes.groups ?? [], opts, nowFn());
    const cloudDropped = detectedRefundByExt.size > 0 ? recordCloudDroppedRefunded(beforeGroups, scopedGroups, refundedSet) : [];
    if (allowPreDropRefunded) {
      const isolated = isolateRefundedDispatchGroups(scopedGroups, refundedSet, { onlyEligibleNow, nowMs: nowFn() });
      groupsForWave = isolated.groups;
      const alreadyIsoWeavers = new Set(isolated.isolatedDetails.map((d) => d.weaverId));
      isolatedRefundDetails = [...isolated.isolatedDetails, ...cloudDropped.filter((d) => !alreadyIsoWeavers.has(d.weaverId))];
    } else {
      groupsForWave = scopedGroups;
      isolatedRefundDetails = cloudDropped;
    }
  } else {
    const fullScan = await runFullAftersaleScan();
    liveRefundedOrderIds = [...fullScan.refundedSet];
    let beforeGroups: DoudianDispatchGroupItem[] = [];
    const hasAftersaleDelta =
      fullScan.detectedRefundRows.length > 0 ||
      fullScan.closedOrderIds.length > 0 ||
      fullScan.closedEntries.length > 0;
    if (hasAftersaleDelta) {
      if (fullScan.detectedRefundRows.length > 0) {
        beforeGroups = filterDispatchGroups((await fetchQueue()).groups ?? [], opts, nowFn());
      }
      await commitDouyinBatchToCloud({
        cloud,
        orderRows: [],
        refundRows: fullScan.detectedRefundRows,
        closedRefundExternalIds: fullScan.closedOrderIds,
        closedRefundEntries: fullScan.closedEntries,
        doudianShopId: cfg.doudianShopId,
        chunkSize: 250,
        closedChunkSize: 500,
        autoDispatchNow: false,
        skipWhenAllEmpty: true,
      });
    }
    queueRes = await fetchQueue();
    const scopedGroups = filterDispatchGroups(queueRes.groups ?? [], opts, nowFn());
    const cloudDropped = fullScan.detectedRefundRows.length > 0 ? recordCloudDroppedRefunded(beforeGroups, scopedGroups, fullScan.refundedSet) : [];
    if (allowPreDropRefunded) {
      const isolated = isolateRefundedDispatchGroups(scopedGroups, fullScan.refundedSet, { onlyEligibleNow, nowMs: nowFn() });
      groupsForWave = isolated.groups;
      const alreadyIsoWeavers = new Set(isolated.isolatedDetails.map((d) => d.weaverId));
      isolatedRefundDetails = [...isolated.isolatedDetails, ...cloudDropped.filter((d) => !alreadyIsoWeavers.has(d.weaverId))];
    } else {
      groupsForWave = scopedGroups;
      isolatedRefundDetails = cloudDropped;
    }
  }

  const dispatchTransport: EgoBrowserTransport = preferDirectRpc
    ? deps.transport
    : {
        ...deps.transport,
        executeOnlinePostGroup: (params) => deps.transport.executeOnlinePostGroup({ ...params, input: { ...params.input, preferDirectRpc: false } }),
      };

  const immediateWaybillByOid = new Map<string, { trackingNo: string; carrierCode?: string }>();
  const failedOrdersByWeaver = new Map<string, Set<string>>();
  const submittedOrdersByWeaver = new Map<string, string[]>();
  const pipelineEnabled = Boolean(deps.transport.supportsPipelinedSubmitHook);
  let pendingUpload: Promise<void> | null = null;
  const flushPending = async () => { if (!pendingUpload) return; const p = pendingUpload; pendingUpload = null; await p; };

  deps.verifyActiveShopIdentity?.("执行发件波次");
  const res = await runDispatchWaveWriter(
    {
      transport: dispatchTransport,
      locators: deps.getLocators(),
      lockToken,
      groups: groupsForWave,
      liveRefundedOrderIds,
      primaryCarrier: cfg.primaryCarrier,
      fallbackCarrier: cfg.fallbackCarrier,
      maxFreightFen: cfg.maxFreightFen,
      shouldAbort: opts.shouldAbort ?? deps.getShouldAbort(),
      onBeforeWeaverSubmit: ({ weaverId, weaverNo, targetOrderIds, parentOrderIdByTarget }) => {
        const persistentWalPath = assertPersistentDispatchWalPath(walPath, "执行真实发件提交");
        const checkpointKey = deriveDispatchCheckpointKey({ weaverId, targetOrderIds });
        upsertDispatchCheckpoint(persistentWalPath, {
          checkpointKey,
          ...walScopeFields,
          weaverId, weaverNo, targetOrderIds,
          ...(parentOrderIdByTarget && Object.keys(parentOrderIdByTarget).length > 0 ? { parentOrderIdByTarget } : {}),
          status: "submitting", updatedAt: Date.now(),
        });
      },
      onWeaverNotSubmitted: ({ weaverId, targetOrderIds }) => {
        if (!walPath) return;
        const cpKey = deriveDispatchCheckpointKey({ weaverId, targetOrderIds });
        const existing = findPendingDispatchCheckpoint(walPath, weaverId, { checkpointKey: cpKey, orderIds: targetOrderIds });
        if (existing?.status === "submitting") {
          removeDispatchCheckpoint(
            walPath,
            weaverId,
            existing.checkpointKey ? { checkpointKey: existing.checkpointKey } : { orderIds: existing.targetOrderIds },
          );
        }
      },
      ...(pipelineEnabled ? { onBeforeSubmitClick: flushPending, onWaveFinally: flushPending } : {}),
      onAfterWeaverSubmitted: async ({ weaverId, weaverNo, targetOrderIds, trackingNos, selectedCarrierCode, parentOrderIdByTarget, capturedWaybills, failedOrderIds, warning }) => {
        const origCpKey = deriveDispatchCheckpointKey({ weaverId, targetOrderIds });
        const immediateTracks = [...new Set(trackingNos.map((t) => t.trim()).filter(Boolean))];
        const failedSetRaw = new Set((failedOrderIds ?? []).map((s) => s.trim()).filter(Boolean));
        const nonFailedTargetIds = targetOrderIds.filter((oid) => !failedSetRaw.has(oid.trim()));
        const fallbackCarrier = selectedCarrierCode?.trim() || undefined;
        const exactRows = capturedWaybills?.length
          ? capturedWaybills
              .map((w) => {
                const extId = w.externalOrderId.trim();
                const track = w.trackingNo.trim();
                const mappedParent = parentOrderIdByTarget?.[extId]?.trim();
                const cCode = w.carrierCode?.trim() || (!inferCarrierCodeFromTrackingNo(track) ? fallbackCarrier : undefined);
                return {
                  externalOrderId: extId,
                  ...(mappedParent && mappedParent !== extId ? { parentExternalOrderId: mappedParent } : {}),
                  trackingNo: track,
                  ...(cCode ? { carrierCode: cCode } : {}),
                };
              })
              .filter((w) => w.externalOrderId && w.trackingNo && !failedSetRaw.has(w.externalOrderId))
          : targetOrderIds.length === 1 && nonFailedTargetIds.length === 1 && immediateTracks.length === 1
            ? (() => {
                const extId = nonFailedTargetIds[0]!;
                const track = immediateTracks[0]!;
                const cCode = !inferCarrierCodeFromTrackingNo(track) ? fallbackCarrier : undefined;
                return [{
                  externalOrderId: extId,
                  ...(parentOrderIdByTarget?.[extId] && parentOrderIdByTarget[extId] !== extId ? { parentExternalOrderId: parentOrderIdByTarget[extId] } : {}),
                  trackingNo: track,
                  ...(cCode ? { carrierCode: cCode } : {}),
                }];
              })()
            : [];
        const immediateSet = new Set(exactRows.map((r) => r.externalOrderId));
        const failedSet = new Set([...failedSetRaw].filter((id) => !immediateSet.has(id)));
        if (failedSet.size > 0) failedOrdersByWeaver.set(weaverId, failedSet);
        const effectiveTargetOrderIds = targetOrderIds.filter((oid) => !failedSet.has(oid));
        submittedOrdersByWeaver.set(weaverId, effectiveTargetOrderIds);
        if (effectiveTargetOrderIds.length === 0) {
          const pendingCp = walPath
            ? findPendingDispatchCheckpoint(walPath, weaverId, { checkpointKey: origCpKey, orderIds: targetOrderIds })
            : undefined;
          if (walPath && pendingCp) {
            removeDispatchCheckpoint(
              walPath,
              weaverId,
              pendingCp.checkpointKey ? { checkpointKey: pendingCp.checkpointKey } : { orderIds: pendingCp.targetOrderIds },
            );
          }
          return;
        }
        const walTargetIds = effectiveTargetOrderIds;
        const effCpKey = deriveDispatchCheckpointKey({ weaverId, targetOrderIds: walTargetIds });
        if (walPath && effCpKey !== origCpKey) {
          removeDispatchCheckpoint(walPath, weaverId, { checkpointKey: origCpKey });
        }
        const walParentField = parentOrderIdByTarget && Object.keys(parentOrderIdByTarget).length > 0 ? { parentOrderIdByTarget } : {};
        const hasImmediate = exactRows.length > 0;
        const isPartial = Boolean(warning && /部分下单失败/.test(warning)) || failedSet.size > 0;
        const applyUploadRes = (uploadRes: DouyinLogisticsImportResponse | undefined) => {
          const parsed = extractFailedLogisticsImportIds(uploadRes, exactRows.map((r) => r.externalOrderId));
          const okRows = exactRows.filter((r) => !parsed.failedExternalOrderIds.has(r.externalOrderId));
          for (const r of okRows) {
            immediateWaybillByOid.set(r.externalOrderId, { trackingNo: r.trackingNo, ...(r.carrierCode ? { carrierCode: r.carrierCode } : {}) });
          }
          const okSet = new Set(okRows.map((r) => r.externalOrderId));
          const allConfirmed = !parsed.hasAnyCasConflict && effectiveTargetOrderIds.length > 0 && effectiveTargetOrderIds.every((oid) => okSet.has(oid));
          upsertDispatchCheckpoint(walPath, {
            checkpointKey: effCpKey,
            ...walScopeFields,
            weaverId, weaverNo, targetOrderIds: walTargetIds, ...walParentField,
            status: allConfirmed ? "submitted" : "pending_waybill_upload",
            trackingNos: immediateTracks, waybills: exactRows, updatedAt: Date.now(),
          });
        };

        if (hasImmediate && pipelineEnabled && !isPartial) {
          await flushPending();
          upsertDispatchCheckpoint(walPath, {
            checkpointKey: effCpKey,
            ...walScopeFields,
            weaverId, weaverNo, targetOrderIds: walTargetIds, ...walParentField,
            status: "pending_waybill_upload", trackingNos: immediateTracks, waybills: exactRows, updatedAt: Date.now(),
          });
          const task = cloud.invoke("admin.importDouyinLogistics", { rows: exactRows }).then(applyUploadRes);
          task.catch((err) => {
            console.warn(`[cdp] pipelined importDouyinLogistics failed for ${weaverNo}: ${errMsg(err)}`);
          });
          pendingUpload = task;
          return;
        }
        await flushPending();
        upsertDispatchCheckpoint(walPath, {
          checkpointKey: effCpKey,
          ...walScopeFields,
          weaverId, weaverNo, targetOrderIds: walTargetIds, ...walParentField,
          status: "pending_waybill_upload",
          trackingNos: immediateTracks, ...(exactRows.length > 0 ? { waybills: exactRows } : {}), updatedAt: Date.now(),
        });
        if (hasImmediate) {
          const upRes = await cloud.invoke("admin.importDouyinLogistics", { rows: exactRows });
          applyUploadRes(upRes);
        }
      },
    },
    opts,
  );

  const pendingToDetail = new Map<string, number>();
  const parentByTarget = new Map<string, string>();
  for (const g of groupsForWave) {
    for (const [childId, parentId] of Object.entries(buildParentOrderIdByTarget(g))) {
      parentByTarget.set(childId, parentId);
    }
  }
  const resolveSubmittedOids = (weaverId: string, g: DoudianDispatchGroupItem | undefined): string[] =>
    submittedOrdersByWeaver.get(weaverId) ?? (() => { const oids = g ? parseGroupOrderIds(g) : []; const f = failedOrdersByWeaver.get(weaverId); return f ? oids.filter((oid) => !f.has(oid)) : oids; })();
  const details = res.details ?? [];
  for (let idx = 0; idx < details.length; idx++) {
    const d = details[idx]!;
    if (d.outcome !== "submitted") continue;
    const g = groupsForWave.find((x) => x.weaverId === d.weaverId);
    const effectiveOids = resolveSubmittedOids(d.weaverId, g);
    if (effectiveOids.length === 0 || effectiveOids.every((oid) => immediateWaybillByOid.has(oid))) continue;
    if (!effectiveOids.some((oid) => immediateWaybillByOid.has(oid))) d.trackingNos = [];
    for (const oid of effectiveOids) if (!immediateWaybillByOid.has(oid)) pendingToDetail.set(oid, idx);
  }

  if (pendingToDetail.size > 0) {
    const abortBackfill = opts.shouldAbort ?? deps.getShouldAbort();
    const recoveredRows: Array<{ externalOrderId: string; parentExternalOrderId?: string; trackingNo: string; carrierCode?: string; pickedUpAtMs?: number; signedAtMs?: number }> = [];
    for (const delayMs of deps.waybillRetryDelaysMs) {
      if (pendingToDetail.size === 0 || abortBackfill?.()) break;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (abortBackfill?.()) break;
      try {
        const cap = await deps.captureEndpoint("parcelCenter", "发后运单回补核对", { paginate: true, maxPages: 15, preferMaxPageSize: true, stopBeforeEpochSec: Math.floor(Date.now() / 1000) - 2 * 3600 });
        assertCaptureHealthy(cap, "发后运单回补核对");
        if (cap.truncated) throw new Error("发后运单回补分页采集不完整（truncated）");
        const pkgResps = cap.responses.filter((r) => r.url.includes(DOUDIAN_API_ENDPOINTS.parcelPackageList));
        if (pkgResps.length === 0) continue;
        const validResps = assertMatchedJson(cap, DOUDIAN_API_ENDPOINTS.parcelPackageList, "发后运单回补核对", "包裹", "跳过无效响应并重试");
        const merged = mergeDoudianParcelResponses(validResps);
        for (const row of merged.logisticsRows) {
          const track = row.trackingNo?.trim();
          if (!track) continue;
          const rowIds = new Set([row.externalOrderId, row.parentExternalOrderId].filter((id): id is string => Boolean(id)));
          const matchedOids = [...pendingToDetail.keys()].filter((oid) => {
            const mappedParent = parentByTarget.get(oid);
            return rowIds.has(oid) || rowIds.has(stripSyntheticChildSuffix(oid)) || Boolean(mappedParent && rowIds.has(mappedParent));
          });
          for (const matchedOid of matchedOids) {
            const dIdx = pendingToDetail.get(matchedOid)!;
            const mappedParent = parentByTarget.get(matchedOid);
            recoveredRows.push({
              ...row,
              externalOrderId: matchedOid,
              ...(mappedParent && !row.parentExternalOrderId ? { parentExternalOrderId: mappedParent } : {}),
              trackingNo: track,
            });
            const det = details[dIdx]!;
            det.trackingNos = [...new Set([...(det.trackingNos ?? []), track])];
            pendingToDetail.delete(matchedOid);
          }
        }
      } catch (err) {
        if (isRiskOrAuthFault(err)) throw err;
      }
    }
    if (recoveredRows.length > 0) {
      const failedBackfillIds = new Set<string>();
      for (const chunk of chunkArray(recoveredRows, 250)) {
        const r = await cloud.invoke("admin.importDouyinLogistics", { rows: chunk });
        const parsed = extractFailedLogisticsImportIds(r, chunk.map((c) => c.externalOrderId));
        for (const id of parsed.failedExternalOrderIds) failedBackfillIds.add(id);
      }
      const confirmedRecovered = recoveredRows.filter((r) => !failedBackfillIds.has(r.externalOrderId));
      for (const badId of failedBackfillIds) {
        const dIdx = details.findIndex((d) => d.outcome === "submitted" && resolveSubmittedOids(d.weaverId, groupsForWave.find((x) => x.weaverId === d.weaverId)).includes(badId));
        if (dIdx >= 0) pendingToDetail.set(badId, dIdx);
      }
      const recByOid = new Map(confirmedRecovered.map((r) => [r.externalOrderId, { trackingNo: r.trackingNo, ...(r.carrierCode ? { carrierCode: r.carrierCode } : {}) }]));
      for (const d of details) {
        if (d.outcome !== "submitted") continue;
        const g = groupsForWave.find((x) => x.weaverId === d.weaverId);
        const effectiveOids = resolveSubmittedOids(d.weaverId, g);
        if (effectiveOids.length === 0) continue;
        const allRecovered = effectiveOids.every((oid) => immediateWaybillByOid.has(oid) || recByOid.has(oid));
        const anyRecovered = effectiveOids.some((oid) => recByOid.has(oid));
        const effCpKey = deriveDispatchCheckpointKey({ weaverId: d.weaverId, targetOrderIds: effectiveOids });
        const existingCp = walPath
          ? findPendingDispatchCheckpoint(walPath, d.weaverId, { checkpointKey: effCpKey, orderIds: effectiveOids })
          : undefined;
        const cpParentMap = existingCp?.parentOrderIdByTarget ?? (g ? buildParentOrderIdByTarget(g) : undefined);
        const cpParentField = cpParentMap && Object.keys(cpParentMap).length > 0 ? { parentOrderIdByTarget: cpParentMap } : {};
        const mergedWaybillMap = new Map<string, { trackingNo: string; carrierCode?: string }>();
        for (const w of existingCp?.waybills ?? []) {
          if (w.externalOrderId && w.trackingNo) {
            mergedWaybillMap.set(w.externalOrderId, { trackingNo: w.trackingNo, ...(w.carrierCode ? { carrierCode: w.carrierCode } : {}) });
          }
        }
        for (const oid of effectiveOids) {
          const imm = immediateWaybillByOid.get(oid);
          if (imm) mergedWaybillMap.set(oid, imm);
          const rec = recByOid.get(oid);
          if (rec) mergedWaybillMap.set(oid, rec);
        }
        const mergedWaybills = [...mergedWaybillMap.entries()].map(([externalOrderId, v]) => ({
          externalOrderId, trackingNo: v.trackingNo, ...(v.carrierCode ? { carrierCode: v.carrierCode } : {}),
        }));
        const cpKey = existingCp?.checkpointKey ?? effCpKey;
        const cpWeaverNo = (g?.weaverNo || existingCp?.weaverNo || d.weaverNo || "").trim();
        if (!cpWeaverNo) continue;
        if (allRecovered) {
          upsertDispatchCheckpoint(walPath, {
            checkpointKey: cpKey,
            ...walScopeFields,
            weaverId: d.weaverId, weaverNo: cpWeaverNo, targetOrderIds: effectiveOids, ...cpParentField, status: "submitted",
            trackingNos: d.trackingNos ?? [], ...(mergedWaybills.length > 0 ? { waybills: mergedWaybills } : {}), updatedAt: Date.now(),
          });
        } else if (anyRecovered) {
          upsertDispatchCheckpoint(walPath, {
            checkpointKey: cpKey,
            ...walScopeFields,
            weaverId: d.weaverId, weaverNo: cpWeaverNo, targetOrderIds: effectiveOids, ...cpParentField, status: "pending_waybill_upload",
            trackingNos: d.trackingNos ?? [], ...(mergedWaybills.length > 0 ? { waybills: mergedWaybills } : {}), updatedAt: Date.now(),
          });
        }
      }
    }
  }

  const unresolvedWaybillOrderIds = [...pendingToDetail.keys()];
  if (unresolvedWaybillOrderIds.length > 0) {
    res.unresolvedWaybillOrderIds = unresolvedWaybillOrderIds;
  }

  if (isolatedRefundDetails.length > 0) {
    res.blockedExceptions += isolatedRefundDetails.length;
    res.details = [...isolatedRefundDetails, ...details];
  }

  const verifiedTracks = new Set(details.filter((d) => d.outcome === "submitted").flatMap((d) => d.trackingNos ?? []).map((t) => t.trim()).filter(Boolean));
  res.capturedWaybills = verifiedTracks.size;
  return res;
}
