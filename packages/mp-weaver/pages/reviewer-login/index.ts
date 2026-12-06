import { callReviewerCloud, saveReviewerSession, type ReviewerSession } from "../../utils/cloud";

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
    const val = String(e?.detail?.value ?? "");
    const patch: Record<string, any> = {};
    if (field === "username") {
      patch.username = val;
    } else if (field === "password") {
      patch.password = val;
    } else {
      return;
    }
    if (this.data.inlineError) patch.inlineError = "";
    this.setData(patch);
  },

  async onSubmitLogin() {
    if (this._busy) return;
    const username = this.data.username.trim();
    const password = this.data.password.trim();
    if (!username || !password) {
      this.setData({ inlineError: "请输入审核账号和登录密码" });
      return;
    }

    this._busy = true;
    let redirected = false;
    this.setData({ submitting: true, inlineError: "" });
    try {
      const res = await callReviewerCloud<LoginApiResponse>(
        "reviewer.login",
        { username, password },
        { silent: true },
      );
      if (this._unloaded) return;
      if (!res?.token || !res?.reviewer?._id) {
        this.setData({ inlineError: "登录返回异常，请重试" });
        return;
      }
      saveReviewerSession({
        token: res.token,
        expiresAt: Number(res.expiresAt || 0),
        reviewer: res.reviewer,
      });
      redirected = true;
      wx?.redirectTo?.({ url: "/pages/reviewer/index" });
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ inlineError: err?.message || "账号或密码不正确，请检查后重试" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded && !redirected) {
        this.setData({ submitting: false });
      }
    }
  },
});
