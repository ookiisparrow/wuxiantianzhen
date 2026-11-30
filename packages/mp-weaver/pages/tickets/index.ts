import { callWeaverCloud } from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

const KIND_TO_TYPE: Record<string, string> = {
  "毛线少了或发错": "yarn_supply",
  "图解看不懂": "pattern_help",
  "快递没上门": "logistics",
  "其他问题": "other",
};

Page({
  _busy: false,
  _recordStartAt: 0,

  data: {
    submitting: false,
    relatedId: "",
    ticketType: "yarn_supply",
    content: "",
    recording: false,
    voiceSec: 0,
    photoFileIds: [] as string[],
    inlineError: "",
    tickets: [] as any[],
    typeOptions: [
      { value: "yarn_supply", label: "毛线少了或发错" },
      { value: "pattern_help", label: "图解看不懂" },
      { value: "logistics", label: "快递没上门" },
      { value: "other", label: "其他问题" },
    ],
  },

  onLoad(query: Record<string, string>) {
    const patch: Record<string, any> = {};
    if (query.relatedId) patch.relatedId = query.relatedId;
    if (query.kind && KIND_TO_TYPE[query.kind]) {
      patch.ticketType = KIND_TO_TYPE[query.kind];
    }
    if (Object.keys(patch).length > 0) this.setData(patch);
  },

  onShow() {
    this.loadTickets();
  },

  async loadTickets() {
    try {
      const rows: any[] = (await callWeaverCloud("weaver.myTickets")) || [];
      this.setData({ tickets: rows });
    } catch (err: any) {
      const code = String(err?.code || "");
      if (code !== "UNAUTHORIZED" && code !== "FORBIDDEN") {
        this.setData({ inlineError: err?.message || "暂时无法读取历史反馈，请稍后重试。" });
      }
    }
  },

  onPickType(e: any) {
    const val = String(e.currentTarget?.dataset?.val || "other");
    this.setData({ ticketType: val, inlineError: "" });
  },

  onContentInput(e: any) {
    this.setData({ content: String(e.detail?.value || ""), inlineError: "" });
  },

  onToggleVoice() {
    if (this.data.recording) {
      const sec = Math.max(2, Math.round((Date.now() - this._recordStartAt) / 1000));
      this.setData({ recording: false, voiceSec: sec, inlineError: "" });
      wx.showToast({ title: `已录好 ${sec} 秒语音`, icon: "success" });
      return;
    }
    this._recordStartAt = Date.now();
    this.setData({ recording: true, inlineError: "" });
  },

  async onSubmitTicket() {
    if (this._busy) return;
    const text = this.data.content.trim();
    const combined = this.data.voiceSec > 0
      ? `语音说明 ${this.data.voiceSec} 秒${text ? ` · ${text}` : ""}`
      : text;
    if (!combined) {
      this.setData({ inlineError: "请先录一段语音或简单写一下遇到的问题。" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await callWeaverCloud("weaver.submitTicket", {
        type: this.data.ticketType,
        relatedId: this.data.relatedId || undefined,
        content: combined,
        photoFileIds: this.data.photoFileIds,
      });
      this.setData({ content: "", voiceSec: 0, recording: false });
      wx.showToast({ title: "已发给客服，正在为你处理", icon: "success" });
      await this.loadTickets();
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "发送失败，已保留内容请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },
});
