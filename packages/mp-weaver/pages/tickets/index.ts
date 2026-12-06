import { callWeaverCloud } from "../../utils/cloud";
import { safeDecodeQueryParam, shouldShowLoadError } from "../../utils/format";

type CanonicalTicketType = "yarn_issue" | "pattern_bug" | "order_issue" | "after_sale" | "other";

const TICKET_TYPE_ALIASES: Record<string, CanonicalTicketType> = {
  yarn_supply: "yarn_issue",
  pattern_help: "pattern_bug",
  logistics: "order_issue",
  yarn_issue: "yarn_issue",
  pattern_bug: "pattern_bug",
  order_issue: "order_issue",
  after_sale: "after_sale",
  other: "other",
};

const KIND_TO_TYPE: Record<string, CanonicalTicketType> = {
  "毛线少了或发错": "yarn_issue",
  "图解看不懂": "pattern_bug",
  "快递没上门": "order_issue",
  "其他问题": "other",
};

function normalizeTicketType(raw: string): CanonicalTicketType {
  return TICKET_TYPE_ALIASES[raw] || "other";
}

Page({
  _busy: false,
  _unloaded: false,
  _reqSeq: 0,
  _recordStartAt: 0,

  data: {
    submitting: false,
    relatedId: "",
    ticketType: "yarn_issue" as CanonicalTicketType,
    content: "",
    recording: false,
    voiceSec: 0,
    photoFileIds: [] as string[],
    inlineError: "",
    tickets: [] as any[],
    typeOptions: [
      { value: "yarn_issue", label: "毛线少了或发错" },
      { value: "pattern_bug", label: "图解看不懂" },
      { value: "order_issue", label: "快递没上门" },
      { value: "other", label: "其他问题" },
    ],
  },

  onLoad(query: Record<string, string>) {
    this._unloaded = false;
    const patch: Record<string, any> = {};
    const relatedId = safeDecodeQueryParam(query?.relatedId);
    const kind = safeDecodeQueryParam(query?.kind);
    if (relatedId) patch.relatedId = relatedId;
    if (kind && KIND_TO_TYPE[kind]) {
      patch.ticketType = KIND_TO_TYPE[kind];
    }
    if (Object.keys(patch).length > 0) this.setData(patch);
  },

  onShow() {
    this._unloaded = false;
    void this.loadTickets();
  },

  onHide() {
    if (this.data.recording) {
      this.setData({ recording: false });
    }
  },

  onUnload() {
    this._unloaded = true;
  },

  async loadTickets() {
    const seq = ++this._reqSeq;
    try {
      const rows: any[] = (await callWeaverCloud("weaver.myTickets", {}, { silent: true })) || [];
      if (this._unloaded || seq !== this._reqSeq) return;
      this.setData({ tickets: rows });
    } catch (err: any) {
      if (this._unloaded || seq !== this._reqSeq) return;
      if (shouldShowLoadError(err)) {
        this.setData({ inlineError: err?.message || "暂时无法读取历史反馈，请稍后重试。" });
      }
    }
  },

  onPickType(e: any) {
    const val = normalizeTicketType(String(e.currentTarget?.dataset?.val || "other"));
    this.setData({
      ticketType: val,
      ...(this.data.inlineError ? { inlineError: "" } : {}),
    });
  },

  onContentInput(e: any) {
    this.setData({
      content: String(e.detail?.value || ""),
      ...(this.data.inlineError ? { inlineError: "" } : {}),
    });
  },

  onToggleVoice() {
    if (this.data.recording) {
      const sec = Math.max(2, Math.round((Date.now() - this._recordStartAt) / 1000));
      this.setData({ recording: false, voiceSec: sec, inlineError: "" });
      wx?.showToast?.({ title: `已录好 ${sec} 秒语音`, icon: "success" });
      return;
    }
    this._recordStartAt = Date.now();
    this.setData({ recording: true, inlineError: "" });
  },

  async onSubmitTicket() {
    if (this._busy) return;
    let voiceSec = this.data.voiceSec;
    if (this.data.recording) {
      voiceSec = Math.max(2, Math.round((Date.now() - this._recordStartAt) / 1000));
      this.setData({ recording: false, voiceSec });
    }
    const text = this.data.content.trim();
    const combined = voiceSec > 0
      ? `语音说明 ${voiceSec} 秒${text ? ` · ${text}` : ""}`
      : text;
    if (!combined) {
      this.setData({ inlineError: "请先录一段语音或简单写一下遇到的问题。" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await callWeaverCloud("weaver.submitTicket", {
        type: normalizeTicketType(this.data.ticketType),
        relatedId: this.data.relatedId || undefined,
        content: combined,
        photoFileIds: this.data.photoFileIds,
      });
      if (this._unloaded) return;
      this.setData({ content: "", voiceSec: 0, recording: false });
      wx?.showToast?.({ title: "已发给客服，正在为你处理", icon: "success" });
      await this.loadTickets();
    } catch (err: any) {
      if (this._unloaded) return;
      this.setData({ inlineError: err?.message || "发送失败，已保留内容请重试。" });
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },
});
