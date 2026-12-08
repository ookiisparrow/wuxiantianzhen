import { callReviewerCloud, saveReviewerSession, type ReviewerSession } from "../../utils/cloud";
import { runBusy } from "../../utils/pageKit";

interface LoginApiResponse {
  token?: string;
  expiresAt?: number;
  reviewer?: ReviewerSession["reviewer"];
}

Page({
  _busy: false,
  _unloaded: false,

  data: {
    username: "",
    password: "",
    submitting: false,
    inlineError: "",
  },

  onLoad() {
    this._unloaded = false;
  },

  onUnload() {
    this._unloaded = true;
  },

  onFieldInput(e: WxEvent<{ value?: string }>) {
    const field = String(e?.currentTarget?.dataset?.field || "");
    if (field !== "username" && field !== "password") return;
    this.setData({
      [field]: String(e?.detail?.value ?? ""),
      ...(this.data.inlineError ? { inlineError: "" } : {}),
    });
  },

  async onSubmitLogin() {
    if (this._busy) return;
    const username = this.data.username.trim();
    const password = this.data.password.trim();
    if (!username || !password) return this.setData({ inlineError: "请输入审核账号和登录密码" });

    let redirected = false;
    await runBusy(
      this,
      async () => {
        const res = await callReviewerCloud<LoginApiResponse>("reviewer.login", { username, password }, { silent: true });
        if (this._unloaded) return;
        if (!res?.token || !res?.reviewer?._id) {
          this.setData({ inlineError: "登录返回异常，请重试" });
          return;
        }
        saveReviewerSession({ token: res.token, expiresAt: Number(res.expiresAt || 0), reviewer: res.reviewer });
        redirected = true;
        wx?.redirectTo?.({ url: "/pages/reviewer/index" });
      },
      { fallbackErr: "账号或密码不正确，请检查后重试", skipReset: () => redirected },
    );
  },
});
