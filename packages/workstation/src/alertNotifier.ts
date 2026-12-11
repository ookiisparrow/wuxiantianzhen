import {
  formatAlertWebhookRequest,
  isAllowedExternalEndpointUrl,
  isLocalhostEndpointUrl,
  maskAlertWebhookUrl,
  parseAlertWebhookResponse,
  type AlertWebhookProvider,
  type AlertWebhookSeverity,
} from "@wxtz/shared";
import { redactSensitiveText } from "./ego/riskForensics.ts";
import { errMsg } from "./fsUtils.ts";

export { maskAlertWebhookUrl };

export const DEFAULT_ALERT_WEBHOOK_COOLDOWN_MS = 15 * 60_000;

export interface WorkstationAlertDeliveryResult {
  sent: boolean;
  skippedReason?: "disabled" | "no_url" | "cooldown" | "sim_blocked" | "invalid_url";
  provider?: AlertWebhookProvider;
  status?: number;
  reason?: string;
  error?: string;
}

async function readResponseTextCapped(res: Response, maxBytes = 16_384): Promise<string> {
  if (!res.body || typeof res.body.getReader !== "function") {
    return (await res.text().catch(() => "")).slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remain = maxBytes - total;
      chunks.push(value.byteLength > remain ? value.subarray(0, remain) : value);
      total += Math.min(value.byteLength, remain);
    }
  } catch {
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface WorkstationAlertNotifierOptions {
  cooldownMs?: number;
  nowFn?: () => number;
  fetchImpl?: typeof fetch;
  isSimOnly?: () => boolean;
}

export interface WorkstationAlertSendInput {
  webhookUrl?: string;
  enabled?: boolean;
  kind: string;
  severity: AlertWebhookSeverity;
  title: string;
  message: string;
  shopId?: string;
  bypassCooldown?: boolean;
}

export class WorkstationAlertNotifier {
  private readonly cooldownMs: number;
  private readonly nowFn: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly isSimOnly: () => boolean;
  private lastSentAtByKind = new Map<string, number>();
  private inFlightKinds = new Set<string>();

  constructor(opts: WorkstationAlertNotifierOptions = {}) {
    this.cooldownMs =
      typeof opts.cooldownMs === "number" && Number.isFinite(opts.cooldownMs) && opts.cooldownMs >= 0
        ? opts.cooldownMs
        : DEFAULT_ALERT_WEBHOOK_COOLDOWN_MS;
    this.nowFn = opts.nowFn ?? Date.now;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.isSimOnly = opts.isSimOnly ?? (() => process.env.WXTZ_SIM_ONLY === "1");
  }

  async send(opts: WorkstationAlertSendInput): Promise<WorkstationAlertDeliveryResult> {
    if (!opts.bypassCooldown && opts.enabled === false) {
      return { sent: false, skippedReason: "disabled" };
    }
    const url = String(opts.webhookUrl ?? "").trim();
    if (!url) {
      return { sent: false, skippedReason: "no_url" };
    }
    if (!isAllowedExternalEndpointUrl(url)) {
      return {
        sent: false,
        skippedReason: "invalid_url",
        error: "Webhook 地址仅允许 https:// 或本机 localhost",
      };
    }
    if (this.isSimOnly() && !isLocalhostEndpointUrl(url)) {
      return { sent: false, skippedReason: "sim_blocked" };
    }

    const now = this.nowFn();
    if (!opts.bypassCooldown) {
      const lastAt = this.lastSentAtByKind.get(opts.kind) ?? 0;
      if (lastAt > 0 && now - lastAt < this.cooldownMs) {
        return { sent: false, skippedReason: "cooldown" };
      }
      if (this.inFlightKinds.has(opts.kind)) {
        return { sent: false, skippedReason: "cooldown" };
      }
    }

    const req = formatAlertWebhookRequest(url, {
      kind: opts.kind,
      severity: opts.severity,
      title: redactSensitiveText(opts.title),
      message: redactSensitiveText(opts.message),
      ts: now,
      ...(opts.shopId ? { shopId: opts.shopId } : {}),
    });

    if (!opts.bypassCooldown) {
      this.inFlightKinds.add(opts.kind);
    }

    try {
      const res = await this.fetchImpl(req.url, {
        method: req.method,
        headers: req.headers,
        body: JSON.stringify(req.body),
        signal: AbortSignal.timeout(6_000),
      });
      const rawText = await readResponseTextCapped(res);
      const parsed = parseAlertWebhookResponse(req.url, res.status, rawText);
      if (parsed.ok) {
        if (!opts.bypassCooldown) {
          this.lastSentAtByKind.set(opts.kind, now);
        }
        return { sent: true, provider: req.provider, status: res.status };
      }
      const reason = redactSensitiveText(
        parsed.reason || `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`,
      );
      return {
        sent: false,
        provider: req.provider,
        status: res.status,
        reason,
        error: reason,
      };
    } catch (err) {
      return {
        sent: false,
        provider: req.provider,
        error: redactSensitiveText(errMsg(err)),
      };
    } finally {
      if (!opts.bypassCooldown) {
        this.inFlightKinds.delete(opts.kind);
      }
    }
  }
}
