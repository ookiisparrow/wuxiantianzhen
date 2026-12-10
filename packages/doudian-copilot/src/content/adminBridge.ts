(() => {
  if (typeof window === "undefined" || typeof chrome === "undefined" || !chrome.runtime?.sendMessage) return;
  const isTrusted = (rawUrl: string): boolean => {
    try {
      const u = new URL(rawUrl);
      const h = u.hostname.toLowerCase();
      if (u.protocol === "http:") return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
      return u.protocol === "https:" && (h === "gengduomi-d2gx44r3jda1fb1c4.tcloudbaseapp.com" || /^gengduomi-d2gx44r3jda1fb1c4-\d+\.tcloudbaseapp\.com$/.test(h));
    } catch { return false; }
  };
  if (!isTrusted(window.location.href)) return;
  try {
    document.documentElement.dataset.wxtzCopilotInstalled = "1";
    window.dispatchEvent(new CustomEvent("wxtz-copilot-ready"));
  } catch {}
  window.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data as { type?: string; pairingCode?: string; requestId?: string } | null;
    if (data?.type !== "WXTZ_COPILOT_PAIR_PUSH") return;
    const pairingCode = typeof data.pairingCode === "string" ? data.pairingCode.trim() : "";
    if (!pairingCode.startsWith("wxtz-pair:")) return;
    const requestId = typeof data.requestId === "string" ? data.requestId : "";
    const reply = (payload: Record<string, unknown>) => window.postMessage({ type: "WXTZ_COPILOT_PAIR_RESULT", requestId, ...payload }, window.location.origin);
    void chrome.runtime.sendMessage<{ ok: boolean; data?: { pendingConfirmation?: boolean; targetEndpointUrl?: string }; error?: string }>({
      type: "BG_ADMIN_BRIDGE_PAIR",
      payload: { pairingCode },
    }).then((r) => reply({
      ok: Boolean(r?.ok),
      ...(r?.data?.pendingConfirmation ? { pendingConfirmation: true } : {}),
      ...(r?.data?.targetEndpointUrl ? { targetEndpointUrl: r.data.targetEndpointUrl } : {}),
      ...(r?.error ? { error: r.error } : {}),
    })).catch((err) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  });
})();
