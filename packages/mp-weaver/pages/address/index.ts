import { callWeaverCloud } from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

Page({
  _busy: false,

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

  onShow() {
    this.loadCurrentAddress();
  },

  async loadCurrentAddress() {
    try {
      const data = await callWeaverCloud("weaver.dashboard");
      const addr = data?.defaultAddress;
      const user = data?.user || {};
      if (addr) {
        this.setData({
          addressId: addr._id || "",
          contactName: addr.contactName || user.realName || "",
          contactPhone: addr.contactPhone || user.phone || "",
          province: addr.province || "浙江省",
          city: addr.city || "杭州市",
          district: addr.district || "西湖区",
          detail: addr.detail || "",
        });
      } else {
        this.setData({
          contactName: this.data.contactName || user.realName || "",
          contactPhone: this.data.contactPhone || user.phone || "",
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
    this.setData({ inlineError: "", savedNotice: "" });
    try {
      const chosen: any = await new Promise((resolve, reject) => {
        wx.chooseAddress({ success: resolve, fail: reject });
      });
      this.setData({
        contactName: String(chosen.userName || "").trim(),
        contactPhone: String(chosen.telNumber || "").trim(),
        province: String(chosen.provinceName || "").trim(),
        city: String(chosen.cityName || "").trim(),
        district: String(chosen.countyName || "").trim(),
        detail: String(chosen.detailInfo || "").trim(),
      });
      await this.onSaveAddress();
    } catch {
      // User cancelled picker
    }
  },

  onRegionChange(e: any) {
    const val = e.detail?.value || [];
    this.setData({
      province: val[0] || this.data.province,
      city: val[1] || this.data.city,
      district: val[2] || this.data.district,
      inlineError: "",
    });
  },

  onFieldInput(e: any) {
    const field = e.currentTarget?.dataset?.field;
    const val = String(e.detail?.value || "");
    if (field === "contactName") this.setData({ contactName: val, inlineError: "" });
    else if (field === "contactPhone") this.setData({ contactPhone: val, inlineError: "" });
    else if (field === "detail") this.setData({ detail: val, inlineError: "" });
  },

  async onSaveAddress() {
    if (this._busy) return;
    const contactName = this.data.contactName.trim();
    const contactPhone = this.data.contactPhone.trim();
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
      this.setData({
        addressId: saved._id || this.data.addressId,
        savedNotice: "收货与取件地址已保存。",
      });
      wx.showToast({ title: "地址已保存", icon: "success" });
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "保存失败，请核对后重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },
});
