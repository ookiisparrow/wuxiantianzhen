// Bridge content script injected ONLY on authorized Web Admin Console origins
// (`*.tcloudbaseapp.com`, `127.0.0.1`, `localhost`). Enables 1-click zero-copy pairing.
(() => {
  if (typeof window === "undefined" || typeof chrome === "undefined" || !chrome.runtime?.sendMessage) return;
  try {
    document.documentElement.dataset.wxtzCopilotInstalled = "1";
    window.dispatchEvent(new CustomEvent("wxtz-copilot-ready"));
  } catch { }

  window.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== window) return;
    const data = event.data as { type?: string; pairingCode?: string; requestId?: string } | null;
    if (!data || data.type !== "WXTZ_COPILOT_PAIR_PUSH") return;
    const pairingCode = typeof data.pairingCode === "string" ? data.pairingCode.trim() : "";
    if (!pairingCode.startsWith("wxtz-pair:")) return;
    const requestId = typeof data.requestId === "string" ? data.requestId : "";

    void chrome.runtime
      .sendMessage<{ ok: boolean; error?: string }>({ type: "BG_ADMIN_BRIDGE_PAIR", payload: { pairingCode } })
      .then((resp) => {
        window.postMessage(
          {
            type: "WXTZ_COPILOT_PAIR_RESULT",
            requestId,
            ok: Boolean(resp?.ok),
            ...(resp?.error ? { error: resp.error } : {}),
          },
          window.location.origin,
        );
      })
      .catch((err) => {
        window.postMessage(
          {
            type: "WXTZ_COPILOT_PAIR_RESULT",
            requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          window.location.origin,
        );
      });
  });
})();
