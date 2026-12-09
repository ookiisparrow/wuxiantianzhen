// Bridge content script injected ONLY on authorized Web Admin Console origins
// (project CloudBase hosting `gengduomi-d2gx44r3jda1fb1c4*.tcloudbaseapp.com`, `127.0.0.1`, `localhost`).
// Enables 1-click zero-copy pairing with strict origin validation.
(() => {
  if (typeof window === "undefined" || typeof chrome === "undefined" || !chrome.runtime?.sendMessage) return;

  const isTrustedAdminBridgeOrigin = (rawUrl: string): boolean => {
    try {
      const u = new URL(rawUrl);
      const host = u.hostname.toLowerCase();
      if (u.protocol === "http:") {
        return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
      }
      if (u.protocol === "https:") {
        return (
          host === "gengduomi-d2gx44r3jda1fb1c4.tcloudbaseapp.com" ||
          /^gengduomi-d2gx44r3jda1fb1c4-\d+\.tcloudbaseapp\.com$/.test(host)
        );
      }
      return false;
    } catch {
      return false;
    }
  };

  if (!isTrustedAdminBridgeOrigin(window.location.href)) return;

  try {
    document.documentElement.dataset.wxtzCopilotInstalled = "1";
    window.dispatchEvent(new CustomEvent("wxtz-copilot-ready"));
  } catch { }

  window.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data as { type?: string; pairingCode?: string; requestId?: string } | null;
    if (!data || data.type !== "WXTZ_COPILOT_PAIR_PUSH") return;
    const pairingCode = typeof data.pairingCode === "string" ? data.pairingCode.trim() : "";
    if (!pairingCode.startsWith("wxtz-pair:")) return;
    const requestId = typeof data.requestId === "string" ? data.requestId : "";

    void chrome.runtime
      .sendMessage<{ ok: boolean; data?: { pendingConfirmation?: boolean; targetEndpointUrl?: string }; error?: string }>({
        type: "BG_ADMIN_BRIDGE_PAIR",
        payload: { pairingCode },
      })
      .then((resp) => {
        window.postMessage(
          {
            type: "WXTZ_COPILOT_PAIR_RESULT",
            requestId,
            ok: Boolean(resp?.ok),
            ...(resp?.data?.pendingConfirmation ? { pendingConfirmation: true } : {}),
            ...(resp?.data?.targetEndpointUrl ? { targetEndpointUrl: resp.data.targetEndpointUrl } : {}),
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
