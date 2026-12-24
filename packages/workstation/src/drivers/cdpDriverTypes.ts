import {
  classifyWorkstationFault,
  type CloudActionOutput,
  type CloudCallArgs,
  type DoudianDispatchGroupItem,
  type EnvStage,
  type SharedCloudActionName,
} from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { BrowserSession } from "../browserSession.ts";
import type {
  AutoReshipItemOutcomeValue,
  AutoReshipOutcomeValue,
} from "../ego/bookingOutcome.ts";
import { assertCapturedResponseHealthy } from "../ego/responseGuard.ts";
import type {
  DirectFetchEndpointKind,
  EgoBrowserTransport,
  PassiveCaptureResult,
} from "../egoDriver.ts";
import { errMsg } from "../fsUtils.ts";
import type {
  ParsedDoudianAddressBook,
  ParsedDoudianProduct,
} from "../jsonParsers.ts";
import type { Outcome } from "../outcome.ts";
import { formatDoudianRiskError } from "../rules/doudianRiskRules.ts";
import type {
  DispatchWalStuckEntry,
  SyncCursorsState,
} from "../stateStore.ts";

export interface WorkstationCloudClient {
  invoke<A extends SharedCloudActionName>(
    action: A,
    ...args: CloudCallArgs<A>
  ): Promise<CloudActionOutput<A>>;
}

export interface EgoCdpDriverOptions {
  transport: EgoBrowserTransport;
  cloud?: WorkstationCloudClient;
  locators?: DoudianLocatorsConfig;
  doudianShopId?: string;
  primaryCarrier?: string;
  fallbackCarrier?: string;
  maxFreightFen?: number;
  getLiveConfig?: () => {
    doudianShopId?: string;
    primaryCarrier?: string;
    fallbackCarrier?: string;
    maxFreightFen?: number;
    onlinePostDirectRpc?: boolean;
  };
  healerUrl?: string;
  healerApiKey?: string;
  overridePath?: string;
  initialLearnedProductIds?: Record<string, string>;
  onLearnedProductIds?: (map: Record<string, string>) => void;
  initialSyncCursors?: SyncCursorsState;
  onSyncCursors?: (next: SyncCursorsState) => void;
  waybillRetryDelaysMs?: readonly number[];
  dispatchCheckpointPath?: string | null;
  shouldAbort?: () => boolean;
  previewPacingMs?: number;
  maxBlindPreviewProbes?: number;
  nowFn?: () => number;
  browserSession?: BrowserSession;
  getCloudEnvStage?: () => EnvStage | undefined;
}

export interface ReadonlyAuditSummary {
  products: ParsedDoudianProduct[];
  ordersCount: number;
  aftersalesCount: number;
  skippedClosedAftersales: number;
  unrecognizedAftersales: number;
  parcelsCount: number;
  pickupScheduledOnlyCount: number;
  pickedUpCount: number;
  signedCount: number;
  anomaliesCount: number;
  addressBook: ParsedDoudianAddressBook;
  billsCount: number;
  authRedirectedPages: string[];
  captchaPages: string[];
}

export interface CdpDispatchConfig {
  doudianShopId: string | undefined;
  primaryCarrier: string;
  fallbackCarrier: string;
  maxFreightFen: number;
  onlinePostDirectRpc: boolean;
}

export interface CaptureEndpointOptions {
  paginate?: boolean;
  maxPages?: number;
  preferMaxPageSize?: boolean;
  stopBeforeEpochSec?: number;
  packageState?: string;
  applyTimeStartSec?: number;
  searchOrderIds?: readonly string[];
  noAutoRecover?: boolean;
  skipHealthCheck?: boolean;
  directFetchKind?: DirectFetchEndpointKind | false;
}

export type CaptureEndpointFn = (
  key: keyof DoudianLocatorsConfig["passiveJsonEndpoints"],
  label: string,
  opts?: CaptureEndpointOptions,
) => Promise<PassiveCaptureResult>;

export interface AutoReshipDetail {
  packageId: string;
  weaverNo: string;
  oldTrackingNo: string;
  newTrackingNo?: string;
  newCarrierCode?: string;
  outcome: "reshipped" | "already_picked_up" | "cancel_failed" | "rebook_failed";
  reason?: string;
  writeOutcome: Outcome<AutoReshipItemOutcomeValue>;
}

export interface AutoReshipResult {
  attempted: number;
  reshipped: number;
  alreadyPickedUp: number;
  failed: number;
  details: AutoReshipDetail[];
  outcome: Outcome<AutoReshipOutcomeValue>;
  pendingWalEntries?: DispatchWalStuckEntry[];
}

export interface DryRunOnlinePostParams {
  group: DoudianDispatchGroupItem;
  orderId: string;
  liveRefundedOrderIds: readonly string[];
}

export interface DryRunOnlinePostResult {
  ok: boolean;
  orderId: string;
  weaverId: string;
  weaverNo: string;
  doudianAddressAlias: string;
  selectedAddressText: string;
  selectedCarrierText: string;
  estimatedFreightFen: number | null;
  maxFreightFen: number;
  allGatesGreen: boolean;
  blockingReasons: string[];
  submitted: boolean;
  resetDone: boolean;
}

export const DIRECT_FETCH_KEYS = new Set<DirectFetchEndpointKind>([
  "goodsList",
  "orderList",
  "aftersaleList",
  "parcelCenter",
  "addressList",
  "shippingBill",
]);

export function isRiskOrAuthFault(err: unknown): boolean {
  const fc = classifyWorkstationFault(err).code;
  return (
    fc === "DOUDIAN_AUTH_EXPIRED" ||
    fc === "CLOUD_AUTH_EXPIRED" ||
    fc === "DOUDIAN_RISK_CHALLENGE" ||
    fc === "DOUDIAN_RATE_LIMITED" ||
    Boolean(formatDoudianRiskError(errMsg(err)))
  );
}

export function assertCaptureHealthy(cap: PassiveCaptureResult, label: string): void {
  if (cap.authRedirected) {
    throw new Error(`AUTH_EXPIRED: 抖店「${label}」登录已失效（${cap.finalUrl}），请在 ego lite 中重新扫码登录`);
  }
  if (cap.captchaDetected) {
    throw new Error(`CAPTCHA_REQUIRED: 抖店「${label}」弹出安全验证，请人工处理后重试`);
  }
}

export function assertMatchedJson(
  cap: PassiveCaptureResult,
  urlPart: string,
  label: string,
  noun: string,
  failMsg: string,
): PassiveCaptureResult["responses"] {
  const matched = cap.responses.filter((r) => r.url.includes(urlPart));
  if (matched.length === 0) {
    throw new Error(`${label}未捕获到有效的${noun}列表 JSON 响应（可能超时或页面未加载），${failMsg}`);
  }
  for (const r of matched) {
    assertCapturedResponseHealthy(r, label, noun, failMsg);
  }
  return matched;
}
