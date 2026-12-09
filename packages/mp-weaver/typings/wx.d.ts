interface WxEvent<Detail = Record<string, any>> {
  currentTarget?: { dataset?: Record<string, any> };
  target?: { dataset?: Record<string, any> };
  detail?: Detail;
}

interface WxChooseAddressSuccess {
  userName?: string;
  telNumber?: string;
  provinceName?: string;
  cityName?: string;
  countyName?: string;
  detailInfo?: string;
}

interface WxCloudClient {
  init(opts?: { env?: string; traceUser?: boolean }): Promise<void> | void;
  callFunction(opts: { name: string; data?: Record<string, any> }): Promise<{ result?: any }>;
  uploadFile?(opts: { cloudPath: string; filePath: string }): Promise<{ fileID?: string }>;
}

interface WxCloudApi extends WxCloudClient {
  Cloud?: new (opts: { resourceAppid: string; resourceEnv: string }) => WxCloudClient;
}

interface WxApi {
  cloud?: WxCloudApi;
  request(opts: {
    url: string;
    method?: string;
    header?: Record<string, string>;
    data?: any;
    timeout?: number;
    success?: (res: { statusCode?: number; data?: any }) => void;
    fail?: (err: { errMsg?: string }) => void;
  }): void;
  showToast?(opts: { title: string; icon?: "success" | "error" | "loading" | "none"; duration?: number }): void;
  showModal?(opts: {
    title?: string;
    content?: string;
    confirmText?: string;
    cancelText?: string;
    success?: (res: { confirm?: boolean; cancel?: boolean }) => void;
    fail?: (err: any) => void;
  }): void;
  chooseAddress?(opts: { success?: (res: WxChooseAddressSuccess) => void; fail?: (err: { errMsg?: string }) => void }): void;
  chooseMedia?(opts: { count?: number; mediaType?: string[]; sizeType?: string[] }): Promise<{ tempFiles?: Array<{ tempFilePath?: string; size?: number }> }>;
  scanCode?(opts: { onlyFromCamera?: boolean; success?: (res: { result?: string }) => void; fail?: (err: { errMsg?: string }) => void; complete?: () => void }): void;
  previewImage?(opts: { current?: string; urls: string[]; success?: () => void; fail?: (err: any) => void; complete?: () => void }): void;
  setClipboardData?(opts: { data: string; success?: () => void }): void;
  makePhoneCall?(opts: { phoneNumber: string; success?: () => void; fail?: (err: any) => void }): void;
  setNavigationBarTitle?(opts: { title: string }): void;
  setNavigationBarColor?(opts: { frontColor: string; backgroundColor: string }): void;
  setTabBarBadge?(opts: { index: number; text: string }): void;
  removeTabBarBadge?(opts: { index: number }): void;
  setKeepScreenOn?(opts: { keepScreenOn: boolean }): void;
  setVisualEffectOnCapture?(opts: { visualEffect: "none" | "hidden" }): void;
  vibrateShort?(opts: { type: "heavy" | "medium" | "light" }): void;
  getStorageSync?(key: string): any;
  setStorageSync?(key: string, data: any): void;
  removeStorageSync?(key: string): void;
  getSetting?(opts: {
    withSubscriptions?: boolean;
    success?: (res: { subscriptionsSetting?: { mainSwitch?: boolean; itemSettings?: Record<string, string> } }) => void;
    fail?: () => void;
  }): void;
  openSetting?(opts: { withSubscriptions?: boolean; complete?: () => void }): void;
  requestSubscribeMessage?(opts: {
    tmplIds: string[];
    success?: (res: Record<string, any>) => void;
    fail?: (err?: any) => void;
    complete?: (res?: any) => void;
  }): void;
  getFileSystemManager?(): {
    readFileSync(filePath: string, encoding: string): string;
    getFileInfo?(opts: { filePath: string; digestAlgorithm?: string; success?: (res: { digest?: string }) => void; fail?: () => void }): void;
  };
  getRecorderManager?(): {
    start(opts?: { duration?: number; sampleRate?: number; numberOfChannels?: number; encodeBitRate?: number; format?: string }): void;
    stop(): void;
    onStart?(cb: () => void): void;
    onStop?(cb: (res: { tempFilePath?: string; duration?: number; fileSize?: number }) => void): void;
    onError?(cb: (err: { errMsg?: string }) => void): void;
  };
  switchTab?(opts: { url: string; fail?: (err: any) => void }): void;
  navigateTo?(opts: { url: string; fail?: (err: any) => void }): void;
  redirectTo?(opts: { url: string; fail?: (err: any) => void }): void;
  reLaunch?(opts: { url: string }): void;
  navigateBack?(opts?: { delta?: number }): void;
  getAccountInfoSync?(): { miniProgram?: { envVersion?: "develop" | "trial" | "release" } };
  getDeviceInfo?(): { platform?: string };
  getSystemInfoSync?(): { platform?: string };
}

declare var wx: WxApi;
declare function App(opts: Record<string, any>): void;
declare function Page<T extends Record<string, any> = Record<string, any>>(
  opts: T & ThisType<T & { data: Record<string, any>; setData(patch: Record<string, any>, cb?: () => void): void }>,
): void;
declare function getApp<T = { globalData?: Record<string, any> }>(): T;
