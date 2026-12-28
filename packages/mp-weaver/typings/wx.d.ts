import type { ReviewerSession, WeaverDashboardData } from "../utils/cloud";
import type { FormattedPackage } from "../utils/format";

declare global {
interface WxErrorLike {
  errMsg?: string;
  message?: string;
  code?: string;
}
interface WxDatasetEvent<D extends Record<string, unknown> = Record<string, string | undefined>> {
  currentTarget?: { dataset?: D };
  target?: { dataset?: D };
  detail?: Record<string, unknown>;
}
interface WxInputEvent<D extends Record<string, unknown> = Record<string, string | undefined>> {
  currentTarget?: { dataset?: D };
  target?: { dataset?: D };
  detail?: { value?: string };
}
interface WxPickerEvent<V = string | string[], D extends Record<string, unknown> = Record<string, string | undefined>> {
  currentTarget?: { dataset?: D };
  target?: { dataset?: D };
  detail?: { value?: V };
}
interface WxEvent<Detail = Record<string, unknown>, D extends Record<string, unknown> = Record<string, unknown>> {
  currentTarget?: { dataset?: D };
  target?: { dataset?: D };
  detail?: Detail;
}
interface WxLaunchOptions {
  query?: Record<string, string | undefined>;
  scene?: number;
  path?: string;
}
interface WxChooseAddressSuccess {
  userName?: string; telNumber?: string; provinceName?: string; cityName?: string; countyName?: string; detailInfo?: string;
}
interface WxCloudInstance {
  init(opts?: { env?: string; traceUser?: boolean }): Promise<void> | void;
  callFunction(opts: { name: string; data?: Record<string, unknown> }): Promise<{ result?: unknown }>;
  uploadFile?(opts: { cloudPath: string; filePath: string }): Promise<{ fileID?: string }>;
  getTempFileURL?(opts: { fileList: string[] }): Promise<{ fileList?: Array<{ fileID?: string; tempFileURL?: string; status?: number; errMsg?: string }> }>;
}
interface WxCloudApi extends WxCloudInstance {
  Cloud?: new (opts: { resourceAppid: string; resourceEnv: string }) => WxCloudInstance;
}
interface WxLocalDevConfig {
  enabled: boolean;
  apiUrl: string;
  devOrigin?: string;
  lanOrigin?: string;
  openid?: string;
}
interface WxSubscribeState {
  synced: boolean;
  mainSwitch: boolean;
  itemSettings: Record<string, string>;
}
interface WeaverGlobalData {
  cloudEnvId?: string;
  cloudResourceAppid?: string;
  _cloudInstance?: WxCloudInstance | null;
  _cloudInitPromise?: Promise<WxCloudInstance> | null;
  localDev?: WxLocalDevConfig;
  subscribeTemplates?: { dispatchOffer?: string; reviewResult?: string; yarnDispatched?: string };
  user?: Record<string, unknown> | null;
  _dashboardCache?: { key: string; data: WeaverDashboardData; fetchedAt: number } | null;
  _dashboardInFlight?: { key: string; promise: Promise<WeaverDashboardData> } | null;
  _dashboardCacheVersion?: number;
  cachedPackages?: FormattedPackage[] | null;
  cachedPackagesAt?: number;
  reviewerSession?: ReviewerSession | null;
  _subscribeState?: WxSubscribeState;
  _lastSubscribePromptAt?: number;
}
type WxGlobalData = WeaverGlobalData;
interface WxUpdateManager {
  onCheckForUpdate(cb: (res: { hasUpdate: boolean }) => void): void;
  onUpdateReady(cb: () => void): void;
  onUpdateFailed(cb: () => void): void;
  applyUpdate(): void;
}
interface WxApi {
  cloud?: WxCloudApi;
  request(opts: { url: string; method?: string; header?: Record<string, string>; data?: unknown; timeout?: number; success?: (res: { statusCode?: number; data?: unknown }) => void; fail?: (err: WxErrorLike) => void }): void;
  showToast?(opts: { title: string; icon?: "success" | "error" | "loading" | "none"; duration?: number }): void;
  showModal?(opts: { title?: string; content?: string; showCancel?: boolean; confirmText?: string; cancelText?: string; success?: (res: { confirm?: boolean; cancel?: boolean }) => void; fail?: (err: WxErrorLike) => void }): void;
  getUpdateManager?(): WxUpdateManager;
  chooseAddress?(opts: { success?: (res: WxChooseAddressSuccess) => void; fail?: (err: WxErrorLike) => void }): void;
  chooseMedia?(opts: { count?: number; mediaType?: string[]; sizeType?: string[] }): Promise<{ tempFiles?: Array<{ tempFilePath?: string; size?: number }> }>;
  scanCode?(opts: { onlyFromCamera?: boolean; success?: (res: { result?: string }) => void; fail?: (err: WxErrorLike) => void; complete?: () => void }): void;
  previewImage?(opts: { current?: string; urls: string[]; success?: () => void; fail?: (err: WxErrorLike) => void; complete?: () => void }): void;
  setClipboardData?(opts: { data: string; success?: () => void }): void;
  makePhoneCall?(opts: { phoneNumber: string; success?: () => void; fail?: (err: WxErrorLike) => void }): void;
  setNavigationBarTitle?(opts: { title: string }): void;
  setNavigationBarColor?(opts: { frontColor: string; backgroundColor: string }): void;
  setTabBarBadge?(opts: { index: number; text: string }): void;
  removeTabBarBadge?(opts: { index: number }): void;
  setKeepScreenOn?(opts: { keepScreenOn: boolean }): void;
  setVisualEffectOnCapture?(opts: { visualEffect: "none" | "hidden" }): void;
  vibrateShort?(opts: { type: "heavy" | "medium" | "light" }): void;
  getStorageSync?(key: string): unknown;
  setStorageSync?(key: string, data: unknown): void;
  removeStorageSync?(key: string): void;
  getSetting?(opts: { withSubscriptions?: boolean; success?: (res: { subscriptionsSetting?: { mainSwitch?: boolean; itemSettings?: Record<string, string> } }) => void; fail?: () => void }): void;
  openSetting?(opts: { withSubscriptions?: boolean; complete?: () => void }): void;
  requestSubscribeMessage?(opts: { tmplIds: string[]; success?: (res: Record<string, unknown>) => void; fail?: (err?: WxErrorLike) => void; complete?: (res?: Record<string, unknown> & WxErrorLike) => void }): void;
  getFileSystemManager?(): {
    readFileSync(filePath: string, encoding: string): string;
    getFileInfo?(opts: { filePath: string; digestAlgorithm?: string; success?: (res: { digest?: string }) => void; fail?: () => void }): void;
  };
  getRecorderManager?(): {
    start(opts?: { duration?: number; sampleRate?: number; numberOfChannels?: number; encodeBitRate?: number; format?: string }): void;
    stop(): void;
    onStart?(cb: () => void): void;
    onStop?(cb: (res: { tempFilePath?: string; duration?: number; fileSize?: number }) => void): void;
    onError?(cb: (err: WxErrorLike) => void): void;
  };
  switchTab?(opts: { url: string; fail?: (err: WxErrorLike) => void }): void;
  navigateTo?(opts: { url: string; fail?: (err: WxErrorLike) => void }): void;
  redirectTo?(opts: { url: string; fail?: (err: WxErrorLike) => void }): void;
  reLaunch?(opts: { url: string }): void;
  navigateBack?(opts?: { delta?: number }): void;
  getAccountInfoSync?(): { miniProgram?: { envVersion?: "develop" | "trial" | "release" } };
  getDeviceInfo?(): { platform?: string };
  getSystemInfoSync?(): { platform?: string };
}

var wx: WxApi;
function App<T extends Record<string, unknown> = Record<string, unknown>>(opts: T & ThisType<T>): void;
function Page<
  D extends Record<string, unknown> = Record<string, unknown>,
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  opts: T & { data?: D } & ThisType<T & { data: D; setData(patch: Record<string, unknown>, cb?: () => void): void }>,
): void;
interface WxComponentPropertyOption<T = unknown> {
  type: StringConstructor | NumberConstructor | BooleanConstructor | ArrayConstructor | ObjectConstructor | null;
  value?: T;
  observer?: string | ((newVal: T, oldVal: T, changedPath?: Array<string | number>) => void);
}
interface WxComponentOptions<
  P extends Record<string, unknown> = Record<string, unknown>,
  D extends Record<string, unknown> = Record<string, unknown>,
  M extends Record<string, (...args: never[]) => unknown> = Record<string, (...args: never[]) => unknown>,
> {
  options?: {
    multipleSlots?: boolean;
    styleIsolation?: "isolated" | "apply-shared" | "shared" | "page-isolated" | "page-apply-shared" | "page-shared";
    virtualHost?: boolean;
  };
  externalClasses?: string[];
  behaviors?: Array<string | Record<string, unknown>>;
  properties?: { [K in keyof P]: WxComponentPropertyOption<P[K]> };
  data?: D;
  lifetimes?: {
    created?: () => void;
    attached?: () => void;
    ready?: () => void;
    moved?: () => void;
    detached?: () => void;
    error?: (err: Error) => void;
  };
  pageLifetimes?: {
    show?: () => void;
    hide?: () => void;
    resize?: (size: Record<string, unknown>) => void;
    routeDone?: () => void;
  };
  created?: () => void;
  attached?: () => void;
  ready?: () => void;
  moved?: () => void;
  detached?: () => void;
  observers?: Record<string, (...args: unknown[]) => void>;
  methods?: M & ThisType<WxComponentInstance<P, D> & M>;
}
interface WxComponentInstance<
  P extends Record<string, unknown> = Record<string, unknown>,
  D extends Record<string, unknown> = Record<string, unknown>,
> {
  properties: P;
  data: D & P;
  setData(patch: Partial<D> & Record<string, unknown>, cb?: () => void): void;
  triggerEvent(name: string, detail?: Record<string, unknown>, options?: { bubbles?: boolean; composed?: boolean; capturePhase?: boolean }): void;
}
function Component<
  P extends Record<string, unknown> = Record<string, unknown>,
  D extends Record<string, unknown> = Record<string, unknown>,
  M extends Record<string, (...args: never[]) => unknown> = Record<string, (...args: never[]) => unknown>,
>(
  opts: WxComponentOptions<P, D, M> & ThisType<WxComponentInstance<P, D> & M>,
): void;
function getApp<T = { globalData?: WeaverGlobalData }>(): T;
}
