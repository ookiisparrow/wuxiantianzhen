interface WxDataset {
  [key: string]: any;
}

interface WxEvent<Detail = Record<string, any>> {
  currentTarget?: { dataset?: WxDataset };
  target?: { dataset?: WxDataset };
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
  chooseAddress?(opts: {
    success?: (res: WxChooseAddressSuccess) => void;
    fail?: (err: { errMsg?: string }) => void;
  }): void;
  requestPayment?(opts: {
    [key: string]: any;
    success?: (res: any) => void;
    fail?: (err: { errMsg?: string }) => void;
    complete?: () => void;
  }): void;
  switchTab?(opts: { url: string; fail?: (err: any) => void }): void;
  getAccountInfoSync?(): { miniProgram?: { envVersion?: "develop" | "trial" | "release" } };
  getDeviceInfo?(): { platform?: string };
  getSystemInfoSync?(): { platform?: string };
}

declare var wx: WxApi;
declare function App(opts: Record<string, any>): void;
declare function Page(opts: Record<string, any>): void;
declare function getApp<T = { globalData?: Record<string, any> }>(): T;
