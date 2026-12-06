import {
  callWeaverCloud,
  chooseWeChatAddressNormalized,
  fetchWeaverDashboard,
  isWeChatCancelError,
  normalizePhoneDigits,
} from "../../utils/cloud";

Page({
  _busy: false,
  _unloaded: false,
  _reqSeq: 0,
  _inNativePicker: false,
  _suppressNextOnShow: false,
  _userEdited: false,

  data: {
    submitting: false,
    addressId: "",
    contactName: "",
    contactPhone: "",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "",
    inlineError: "",
    savedNotice: "",
  },

  onLoad() {
    this._unloaded = false;
  },

  onShow() {
    this._unloaded = false;
    if (this._suppressNextOnShow) {
      this._suppressNextOnShow = false;
      return;
    }
    void this.loadCurrentAddress({ useCache: true });
  },

  onHide() {
    if (this._inNativePicker) {
      this._suppressNextOnShow = true;
    }
  },

  onUnload() {
    this._unloaded = true;
  },

  async loadCurrentAddress(opts: { useCache?: boolean } = {}) {
    if (this._userEdited) return;
    const seq = ++this._reqSeq;
    try {
      const data = await fetchWeaverDashboard({ useCache: Boolean(opts.useCache), silent: true });
      if (this._unloaded || seq !== this._reqSeq || this._userEdited) return;
      const addr = data?.defaultAddress;
      const user = data?.user || {};
      if (addr) {
        this.setData({
          addressId: addr._id || "",
          contactName: addr.contactName || user.realName || "",
          contactPhone: normalizePhoneDigits(addr.contactPhone || user.phone || ""),
          province: addr.province || "浙江省",
          city: addr.city || "杭州市",
          district: addr.district || "西湖区",
          detail: addr.detail || "",
        });
      } else {
        this.setData({
          contactName: this.data.contactName || user.realName || "",
          contactPhone: normalizePhoneDigits(this.data.contactPhone || user.phone || ""),
        });
      }
    } catch {
      // ignore
    }
  },

  async onChooseWeChatAddress() {
    if (this._busy) return;
    if (!wx.chooseAddress) {
      this.setData({ inlineError: "当前环境暂不支持微信地址簿，请直接在下方填写。" });
      return;
    }
    if (this.data.inlineError || this.data.savedNotice) {
      this.setData({ inlineError: "", savedNotice: "" });
    }
    this._inNativePicker = true;
    try {
      const chosen = await chooseWeChatAddressNormalized({
        province: this.data.province,
        city: this.data.city,
        district: this.data.district,
      });
      if (this._unloaded) return;
      this._userEdited = true;
      this.setData({
        contactName: chosen.contactName,
        contactPhone: chosen.contactPhone,
        province: chosen.province,
        city: chosen.city,
        district: chosen.district,
        detail: chosen.detail,
      });
      await this.onSaveAddress();
    } catch (err: any) {
      if (this._unloaded || isWeChatCancelError(err)) return;
      this.setData({ inlineError: "未能读取微信地址，请检查微信授权或直接在下方填写。" });
    } finally {
      this._inNativePicker = false;
    }
  },

  onRegionChange(e: any) {
    const val = e.detail?.value || [];
    this._userEdited = true;
    this.setData({
      province: val[0] || this.data.province,
      city: val[1] || this.data.city,
      district: val[2] || this.data.district,
      ...(this.data.inlineError ? { inlineError: "" } : {}),
    });
  },

  onFieldInput(e: any) {
    const field = e.currentTarget?.dataset?.field;
    const val = String(e.detail?.value || "");
    const patch: Record<string, any> = {};
    if (field === "contactName") patch.contactName = val;
    else if (field === "contactPhone") patch.contactPhone = val;
    else if (field === "detail") patch.detail = val;
    else return;
    this._userEdited = true;
    if (this.data.inlineError) patch.inlineError = "";
    this.setData(patch);
  },

  async onSaveAddress() {
    if (this._busy) return;
    const contactName = this.data.contactName.trim();
    const contactPhone = normalizePhoneDigits(this.data.contactPhone);
    const detail = this.data.detail.trim();
    if (!contactName) {
      this.setData({ inlineError: "请填写收件人姓名。" });
      return;
    }
    if (!/^1\d{10}$/.test(contactPhone)) {
      this.setData({ inlineError: "请填写 11 位有效手机号。" });
      return;
    }
    if (!detail) {
      this.setData({ inlineError: "请填写街道、小区和门牌号。" });
      return;
    }

    this._busy = true;
    this.setData({ submitting: true, inlineError: "", savedNotice: "" });
    try {
      const saved = await callWeaverCloud("weaver.saveAddress", {
        ...(this.data.addressId ? { addressId: this.data.addressId } : {}),
        contactName,
        contactPhone,
        province: this.data.province,
        city: this.data.city,
        district: this.data.district,
        detail,
        isDefault: true,
      });
      if (this._unloaded) return;
      this._userEdited = false;
      this.setData({
        addressId: saved._id || this.data.addressId,
        contactPhone,
        savedNotice: "收货与取件地址已保存。",
      });
      wx?.showToast?.({ title: "地址已保存", icon: "success" });
    } catch (err: any) {
      if (this._unloaded) return;
      this.setData({ inlineError: err?.message || "保存失败，请核对后重试。" });
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },
});
