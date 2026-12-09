import { callWeaverCloud, uploadWeaverImage } from "../../utils/cloud";
import { safeDecodeQueryParam, shouldShowLoadError } from "../../utils/format";
import { nextReqSeq, runBusy } from "../../utils/pageKit";

type CanonicalTicketType = "yarn_issue" | "pattern_bug" | "order_issue" | "after_sale" | "other";

const TICKET_ALIASES: Record<string, CanonicalTicketType> = {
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

const normalizeType = (raw: string): CanonicalTicketType => TICKET_ALIASES[raw] || "other";

Page({
  _busy: false,
  _unloaded: false,
  _reqSeq: 0,
  _recorder: null as ReturnType<NonNullable<WxApi["getRecorderManager"]>> | null,
  _voiceTempPath: "",

  data: {
    submitting: false,
    relatedId: "",
    ticketType: "yarn_issue" as CanonicalTicketType,
    content: "",
    recording: false,
    voiceSec: 0,
    voiceAvailable: typeof wx !== "undefined" && typeof wx?.getRecorderManager === "function",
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
    const relatedId = safeDecodeQueryParam(query?.relatedId);
    const kind = safeDecodeQueryParam(query?.kind);
    const patch: Record<string, any> = {
      ...(relatedId ? { relatedId } : {}),
      ...(kind && KIND_TO_TYPE[kind] ? { ticketType: KIND_TO_TYPE[kind] } : {}),
    };
    if (Object.keys(patch).length) this.setData(patch);
  },

  onShow() {
    this._unloaded = false;
    void this.loadTickets();
  },
  onHide() {
    if (this.data.recording) {
      try { this._recorder?.stop(); } catch {}
      this.setData({ recording: false });
    }
  },
  onUnload() {
    this._unloaded = true;
    if (this.data.recording) {
      try { this._recorder?.stop(); } catch {}
    }
  },

  async loadTickets() {
    const isStale = nextReqSeq(this);
    try {
    const tickets: any[] = (await callWeaverCloud("weaver.myTickets", {}, { silent: true })) || [];
      if (!isStale()) {
        const typeLabelMap: Record<string, string> = {
          yarn_issue: "毛线问题",
          pattern_bug: "图解问题",
          order_issue: "快递/订单",
          after_sale: "售后协助",
          other: "其他问题",
        };
        const statusLabelMap: Record<string, string> = { open: "已收到", processing: "处理中", resolved: "已回复" };
        const formatted = tickets.map((t) => ({
          _id: t._id,
          typeLabel: typeLabelMap[String(t.type || "")] || "其他问题",
          statusLabel: statusLabelMap[String(t.status || "")] || "已收到",
          resolved: t.status === "resolved",
          content: String(t.content || ""),
          reply: String(t.reply || ""),
          hasVoice: Boolean(t.voiceFileId),
        }));
        this.setData({ tickets: formatted });
      }
    } catch (err: any) {
      if (!isStale() && shouldShowLoadError(err)) this.setData({ inlineError: err?.message || "暂时无法读取历史反馈，请稍后重试。" });
    }
  },

  onPickType(e: any) { this.setData({ ticketType: normalizeType(String(e.currentTarget?.dataset?.val || "other")), inlineError: "" }); },
  onContentInput(e: any) { this.setData({ content: String(e.detail?.value || ""), inlineError: "" }); },

  _ensureRecorder() {
    if (this._recorder) return this._recorder;
    if (typeof wx === "undefined" || typeof wx.getRecorderManager !== "function") return null;
    const rec = wx.getRecorderManager();
    rec.onStart?.(() => {
      if (!this._unloaded) this.setData({ recording: true, inlineError: "" });
    });
    rec.onStop?.((res) => {
      if (this._unloaded) return;
      const tempFilePath = String(res?.tempFilePath || "").trim();
      const sec = Math.max(1, Math.round(Number(res?.duration || 0) / 1000));
      if (!tempFilePath) {
        this._voiceTempPath = "";
        this.setData({ recording: false, voiceSec: 0, inlineError: "没有录到声音，请再试一次或直接打字。" });
        return;
      }
      this._voiceTempPath = tempFilePath;
      this.setData({ recording: false, voiceSec: sec, inlineError: "" });
      wx?.showToast?.({ title: `已录好 ${sec} 秒语音`, icon: "success" });
    });
    rec.onError?.(() => {
      if (!this._unloaded) {
        this._voiceTempPath = "";
        this.setData({ recording: false, voiceSec: 0, inlineError: "录音没成功，请检查麦克风权限或直接打字说明。" });
      }
    });
    this._recorder = rec;
    return rec;
  },

  onToggleVoice() {
    const rec = this._ensureRecorder();
    if (!rec) {
      this.setData({ voiceAvailable: false, inlineError: "当前暂不支持录音，请直接打字写下遇到的问题。" });
      return;
    }
    if (this.data.recording) {
      rec.stop();
      return;
    }
    this._voiceTempPath = "";
    this.setData({ voiceSec: 0, inlineError: "" });
    rec.start({ duration: 60000, format: "mp3" });
  },

  async onSubmitTicket() {
    if (this._busy) return;
    if (this.data.recording) {
      return this.setData({ inlineError: "请先点停止结束录音，再发给客服。" });
    }
    const text = this.data.content.trim();
    const hasVoice = this.data.voiceSec > 0 && Boolean(this._voiceTempPath);
    if (!hasVoice && !text) {
      return this.setData({
        inlineError: this.data.voiceAvailable ? "请先录一段语音，或简单写一下遇到的问题。" : "请简单写一下遇到的问题。",
      });
    }

    await runBusy(this, async () => {
      const uploadedIds = [...(this.data.photoFileIds || [])];
      let voiceFileId: string | undefined;
      if (hasVoice) {
        voiceFileId = await uploadWeaverImage(this._voiceTempPath, `tickets/voice/voice_${Date.now()}.mp3`);
      }
      const combined = hasVoice ? `语音说明 ${this.data.voiceSec} 秒${text ? ` · ${text}` : ""}` : text;
      await callWeaverCloud("weaver.submitTicket", {
        type: normalizeType(this.data.ticketType),
        relatedId: this.data.relatedId || undefined,
        content: combined,
        photoFileIds: uploadedIds,
        ...(voiceFileId ? { voiceFileId } : {}),
      });
      if (this._unloaded) return;
      this._voiceTempPath = "";
      this.setData({ content: "", voiceSec: 0, recording: false });
      wx?.showToast?.({ title: "已发给客服，正在为你处理", icon: "success" });
      await this.loadTickets();
    }, { fallbackErr: "发送失败，已保留内容请重试。" });
  },
});
