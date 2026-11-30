import { callWeaverCloud, uploadWeaverImage } from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

Page({
  _busy: false,

  data: {
    submitting: false,
    relatedId: "",
    ticketType: "pattern_help",
    content: "",
    photoFileIds: [] as string[],
    inlineError: "",
    submittedNotice: "",
    tickets: [] as any[],
    typeOptions: [
      { value: "pattern_help", label: "图解有疑问" },
      { value: "logistics", label: "快递或寄件" },
      { value: "yarn_supply", label: "毛线或材料包" },
      { value: "other", label: "其他问题" },
    ],
  },

  onLoad(query: Record<string, string>) {
    if (query.relatedId) {
      this.setData({ relatedId: query.relatedId });
    }
  },

  onShow() {
    this.loadTickets();
  },

  async loadTickets() {
    try {
      const rows: any[] = (await callWeaverCloud("weaver.myTickets")) || [];
      const statusMap: Record<string, string> = {
        open: "等待回复",
        processing: "处理中",
        resolved: "已回复",
      };
      this.setData({
        tickets: rows.map((t) => ({
          ...t,
          statusText: statusMap[t.status] || t.status,
        })),
      });
    } catch {
      // ignore
    }
  },

  onPickType(e: any) {
    const val = String(e.currentTarget?.dataset?.val || "other");
    this.setData({ ticketType: val, inlineError: "" });
  },

  onContentInput(e: any) {
    this.setData({ content: String(e.detail?.value || ""), inlineError: "" });
  },

  async onAddPhoto() {
    if (this._busy) return;
    try {
      const media = await wx.chooseMedia({ count: 2, mediaType: ["image"], sizeType: ["compressed"] });
      const files = media?.tempFiles || [];
      if (!files.length) return;
      this._busy = true;
      this.setData({ submitting: true, inlineError: "" });
      const next = [...this.data.photoFileIds];
      for (const f of files) {
        const cloudPath = `weaver-tickets/${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jpg`;
        const fileID = await uploadWeaverImage(f.tempFilePath, cloudPath);
        next.push(fileID);
      }
      this.setData({ photoFileIds: next.slice(-2) });
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "上传图片失败，请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onSubmitTicket() {
    if (this._busy) return;
    const content = this.data.content.trim();
    if (!content) {
      this.setData({ inlineError: "请简单写一下遇到的问题，方便我们尽快帮你处理。" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "", submittedNotice: "" });
    try {
      await callWeaverCloud("weaver.submitTicket", {
        type: this.data.ticketType,
        relatedId: this.data.relatedId || undefined,
        content,
        photoFileIds: this.data.photoFileIds,
      });
      this.setData({
        content: "",
        photoFileIds: [],
        submittedNotice: "留言已收到，工作人员回复后会在这里显示。",
      });
      wx.showToast({ title: "已提交给客服", icon: "success" });
      await this.loadTickets();
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "提交失败，已保留内容请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },
});
