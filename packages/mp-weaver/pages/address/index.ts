import { fetchWeaverDashboard, normalizePhoneDigits } from "../../utils/cloud";
import { createWeaverPage, nextReqSeq, pickWeChatAddress, runBusy, saveDefaultWeaverAddress, validateAddressFields } from "../../utils/pageKit";

const ALLOWED_FIELDS = new Set(["contactName", "contactPhone", "detail"]);

createWeaverPage({
  _userEdited: false,
  data: { submitting: false, addressId: "", contactName: "", contactPhone: "", province: "浙江省", city: "杭州市", district: "西湖区", detail: "", inlineError: "", savedNotice: "" },
  onShow() { void this.loadCurrentAddress({ useCache: true }); },

  async loadCurrentAddress(opts: { useCache?: boolean } = {}) {
    if (this._userEdited) return;
    const isStale = nextReqSeq(this);
    try {
      const data = await fetchWeaverDashboard({ useCache: Boolean(opts.useCache), silent: true });
      if (isStale() || this._userEdited) return;
      const addr = data?.defaultAddress, user = data?.user;
      this.setData(addr
        ? {
            addressId: addr._id || "", contactName: addr.contactName || user?.realName || "",
            contactPhone: normalizePhoneDigits(addr.contactPhone || user?.phone || ""),
            province: addr.province || "浙江省", city: addr.city || "杭州市", district: typeof addr.district === "string" ? addr.district.trim() : "", detail: addr.detail || "",
          }
        : { contactName: this.data.contactName || user?.realName || "", contactPhone: normalizePhoneDigits(this.data.contactPhone || user?.phone || "") });
    } catch (err) {
      console.warn("[address] loadCurrentAddress failed:", err);
    }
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

  onRegionChange(e: WxPickerEvent<string[]>) {
    const v = e.detail?.value || [];
    this._userEdited = true;
    this.setData({ province: v[0] || this.data.province, city: v[1] || this.data.city, district: String(v[2] ?? "").trim(), inlineError: "", savedNotice: "" });
  },

  onFieldInput(e: WxInputEvent<{ field?: string }>) {
    const field = String(e.currentTarget?.dataset?.field || "");
    if (!ALLOWED_FIELDS.has(field)) return;
    this._userEdited = true;
    this.setData({ [field]: String(e.detail?.value || ""), inlineError: "", savedNotice: "" });
  },

  async onSaveAddress() {
    if (this._busy) return;
    const valid = validateAddressFields(this.data, { minDetailLen: 5, nameMsg: "请填写收件人姓名。", phoneMsg: "请填写 11 位有效手机号。", detailMsg: "请填写完整街道、小区和门牌号（至少 5 个字）。" });
    if (!valid.ok) return this.setData({ inlineError: valid.error });
    if (/[*<>]/.test(valid.detail)) return this.setData({ inlineError: "详细地址不能包含 *、<、> 等特殊符号。" });
    await runBusy(this, async () => {
      const saved = await saveDefaultWeaverAddress({
        ...(this.data.addressId ? { addressId: this.data.addressId } : {}),
        contactName: valid.contactName, contactPhone: valid.contactPhone,
        province: this.data.province, city: this.data.city, district: this.data.district, detail: valid.detail,
      });
      if (this._unloaded) return;
      this._userEdited = false;
      this.setData({ addressId: saved._id || this.data.addressId, contactPhone: valid.contactPhone, savedNotice: "收货与取件地址已保存。" });
      wx?.showToast?.({ title: "地址已保存", icon: "success" });
    }, { startPatch: { savedNotice: "" }, fallbackErr: "保存失败，请核对后重试。" });
  },
}, { suppressPickerOnShow: true });
