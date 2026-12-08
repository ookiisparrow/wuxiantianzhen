import { callWeaverCloud, fetchWeaverDashboard, normalizePhoneDigits } from "../../utils/cloud";
import { nextReqSeq, pickWeChatAddress, runBusy, validateAddressFields } from "../../utils/pageKit";

const ALLOWED_FIELDS = new Set(["contactName", "contactPhone", "detail"]);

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

  onLoad() { this._unloaded = false; },

  onShow() {
    this._unloaded = false;
    if (this._suppressNextOnShow) {
      this._suppressNextOnShow = false;
      return;
    }
    void this.loadCurrentAddress({ useCache: true });
  },

  onHide() { if (this._inNativePicker) this._suppressNextOnShow = true; },
  onUnload() { this._unloaded = true; },

  async loadCurrentAddress(opts: { useCache?: boolean } = {}) {
    if (this._userEdited) return;
    const isStale = nextReqSeq(this);
    try {
      const data = await fetchWeaverDashboard({ useCache: Boolean(opts.useCache), silent: true });
      if (isStale() || this._userEdited) return;
      const addr = data?.defaultAddress;
      const user = data?.user;
      this.setData(
        addr
          ? {
              addressId: addr._id || "",
              contactName: addr.contactName || user?.realName || "",
              contactPhone: normalizePhoneDigits(addr.contactPhone || user?.phone || ""),
              province: addr.province || "浙江省",
              city: addr.city || "杭州市",
              district: addr.district || "西湖区",
              detail: addr.detail || "",
            }
          : {
              contactName: this.data.contactName || user?.realName || "",
              contactPhone: normalizePhoneDigits(this.data.contactPhone || user?.phone || ""),
            },
      );
    } catch {}
  },

  async onChooseWeChatAddress() {
    const chosen = await pickWeChatAddress(this, {
      fallbackRegion: { province: this.data.province, city: this.data.city, district: this.data.district },
      unsupportedMsg: "当前环境暂不支持微信地址簿，请直接在下方填写。",
      failMsg: "未能读取微信地址，请检查微信授权或直接在下方填写。",
      clearKeys: ["inlineError", "savedNotice"],
    });
    if (!chosen) return;
    this._userEdited = true;
    this.setData(chosen);
    await this.onSaveAddress();
  },

  onRegionChange(e: any) {
    const val = e.detail?.value || [];
    this._userEdited = true;
    this.setData({
      province: val[0] || this.data.province,
      city: val[1] || this.data.city,
      district: val[2] || this.data.district,
      inlineError: "",
      savedNotice: "",
    });
  },

  onFieldInput(e: any) {
    const field = String(e.currentTarget?.dataset?.field || "");
    if (!ALLOWED_FIELDS.has(field)) return;
    this._userEdited = true;
    this.setData({ [field]: String(e.detail?.value || ""), inlineError: "", savedNotice: "" });
  },

  async onSaveAddress() {
    if (this._busy) return;
    const valid = validateAddressFields(this.data, {
      nameMsg: "请填写收件人姓名。",
      phoneMsg: "请填写 11 位有效手机号。",
      detailMsg: "请填写街道、小区和门牌号。",
    });
    if (!valid.ok) return this.setData({ inlineError: valid.error });
    await runBusy(this, async () => {
      const saved = await callWeaverCloud("weaver.saveAddress", {
        ...(this.data.addressId ? { addressId: this.data.addressId } : {}),
        contactName: valid.contactName,
        contactPhone: valid.contactPhone,
        province: this.data.province,
        city: this.data.city,
        district: this.data.district,
        detail: valid.detail,
        isDefault: true,
      });
      if (this._unloaded) return;
      this._userEdited = false;
      this.setData({ addressId: saved._id || this.data.addressId, contactPhone: valid.contactPhone, savedNotice: "收货与取件地址已保存。" });
      wx?.showToast?.({ title: "地址已保存", icon: "success" });
    }, { startPatch: { savedNotice: "" }, fallbackErr: "保存失败，请核对后重试。" });
  },
});
