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
import { pruneBoundedTimestampMap } from "./engine/livenessGuard.ts";
import { errMsg } from "./fsUtils.ts";

export { maskAlertWebhookUrl };

export const DEFAULT_ALERT_WEBHOOK_COOLDOWN_MS = 15 * 60_000;
export const DEFAULT_ALERT_BURST_LIMIT_PER_MINUTE = 3;
export const DEFAULT_ALERT_BURST_WINDOW_MS = 60_000;
export const DEFAULT_ALERT_BURST_FLUSH_DELAY_MS = 150;
export const DEFAULT_MAX_COOLDOWN_ENTRIES = 200;
export const DEFAULT_MAX_OUTBOX_SIZE = 50;
export const DEFAULT_OUTBOX_RETRY_BACKOFF_MS = [5_000, 15_000, 60_000, 300_000, 900_000, 1_800_000, 3_600_000] as const;

export function buildAlertCooldownKey(kind: string, entityKey?: string): string {
  const cleanKind = String(kind ?? "").trim();
  const cleanEntity = typeof entityKey === "string" ? entityKey.trim().slice(0, 128) : "";
  return cleanEntity ? `${cleanKind}:${cleanEntity}` : cleanKind;
}

export interface WorkstationAlertDeliveryResult {
  sent: boolean;
  skippedReason?: "disabled" | "no_url" | "cooldown" | "sim_blocked" | "invalid_url" | "burst_batched";
  provider?: AlertWebhookProvider;
  status?: number;
  reason?: string;
  error?: string;
  batched?: boolean;
  queuedForRetry?: boolean;
}

async function readResponseTextCapped(res: Response, maxBytes = 16_384): Promise<string> {
  if (!res.body || typeof res.body.getReader !== "function") {
    return (await res.text()).slice(0, maxBytes);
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
  } finally {
    try {
      await reader.cancel();
    } catch (err) {
      console.warn("[wxtz-workstation] alertNotifier reader.cancel failed:", errMsg(err));
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface WorkstationAlertNotifierOptions {
  cooldownMs?: number;
  maxCooldownEntries?: number;
  burstLimitPerMinute?: number;
  burstWindowMs?: number;
  burstFlushDelayMs?: number;
  outboxRetryBackoffMs?: readonly number[];
  maxOutboxSize?: number;
  immediateRetryDelayMs?: number;
  onDelivery?: (kind: string, res: WorkstationAlertDeliveryResult) => void;
  nowFn?: () => number;
  fetchImpl?: typeof fetch;
  isSimOnly?: () => boolean;
}

export interface WorkstationAlertSendInput {
  webhookUrl?: string;
  enabled?: boolean;
  kind: string;
  entityKey?: string;
  severity: AlertWebhookSeverity;
  title: string;
  message: string;
  shopId?: string;
  bypassCooldown?: boolean;
}

interface BufferedBurstItem {
  cooldownKey: string;
  kind: string;
  entityKey?: string;
  severity: AlertWebhookSeverity;
  title: string;
  message: string;
  shopId?: string;
  ts: number;
}

interface OutboxAlertItem {
  cooldownKey: string;
  webhookUrl: string;
  kind: string;
  severity: AlertWebhookSeverity;
  title: string;
  message: string;
  shopId?: string;
  retryAttempt: number;
  nextRetryAt: number;
  enqueuedAt: number;
}

const SEVERITY_RANK: Record<AlertWebhookSeverity, number> = {
  info: 0,
  warn: 1,
  critical: 2,
};

export class WorkstationAlertNotifier {
  private readonly cooldownMs: number;
  private readonly maxCooldownEntries: number;
  private readonly burstLimitPerMinute: number;
  private readonly burstWindowMs: number;
  private readonly burstFlushDelayMs: number;
  private readonly outboxRetryBackoffMs: readonly number[];
  private readonly maxOutboxSize: number;
  private readonly immediateRetryDelayMs: number;
  private readonly onDelivery?: (kind: string, res: WorkstationAlertDeliveryResult) => void;
  private readonly nowFn: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly isSimOnly: () => boolean;
  private lastSentAtByKind = new Map<string, number>();
  private inFlightKinds = new Set<string>();
  private recentSendTimestamps: number[] = [];
  private pendingBurstByUrl = new Map<string, BufferedBurstItem[]>();
  private pendingBurstKeys = new Set<string>();
  private burstFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private outbox: OutboxAlertItem[] = [];
  private outboxTimer: ReturnType<typeof setTimeout> | null = null;
  private outboxDraining = false;
  private disposed = false;

  constructor(opts: WorkstationAlertNotifierOptions = {}) {
    this.cooldownMs =
      typeof opts.cooldownMs === "number" && Number.isFinite(opts.cooldownMs) && opts.cooldownMs >= 0
        ? opts.cooldownMs
        : DEFAULT_ALERT_WEBHOOK_COOLDOWN_MS;
    this.maxCooldownEntries =
      typeof opts.maxCooldownEntries === "number" && Number.isInteger(opts.maxCooldownEntries) && opts.maxCooldownEntries >= 1
        ? opts.maxCooldownEntries
        : DEFAULT_MAX_COOLDOWN_ENTRIES;
    this.burstLimitPerMinute =
      typeof opts.burstLimitPerMinute === "number" && Number.isInteger(opts.burstLimitPerMinute) && opts.burstLimitPerMinute >= 0
        ? opts.burstLimitPerMinute
        : DEFAULT_ALERT_BURST_LIMIT_PER_MINUTE;
    this.burstWindowMs =
      typeof opts.burstWindowMs === "number" && Number.isFinite(opts.burstWindowMs) && opts.burstWindowMs > 0
        ? opts.burstWindowMs
        : DEFAULT_ALERT_BURST_WINDOW_MS;
    this.burstFlushDelayMs =
      typeof opts.burstFlushDelayMs === "number" && Number.isFinite(opts.burstFlushDelayMs) && opts.burstFlushDelayMs >= 0
        ? opts.burstFlushDelayMs
        : DEFAULT_ALERT_BURST_FLUSH_DELAY_MS;
    this.outboxRetryBackoffMs = opts.outboxRetryBackoffMs ?? DEFAULT_OUTBOX_RETRY_BACKOFF_MS;
    this.maxOutboxSize =
      typeof opts.maxOutboxSize === "number" && Number.isInteger(opts.maxOutboxSize) && opts.maxOutboxSize >= 1
        ? opts.maxOutboxSize
        : DEFAULT_MAX_OUTBOX_SIZE;
    this.immediateRetryDelayMs =
      typeof opts.immediateRetryDelayMs === "number" && Number.isFinite(opts.immediateRetryDelayMs) && opts.immediateRetryDelayMs >= 0
        ? opts.immediateRetryDelayMs
        : 400;
    this.onDelivery = opts.onDelivery;
    this.nowFn = opts.nowFn ?? Date.now;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.isSimOnly = opts.isSimOnly ?? (() => process.env.WXTZ_SIM_ONLY === "1");
  }

  dispose(): void {
    this.disposed = true;
    if (this.burstFlushTimer) {
      clearTimeout(this.burstFlushTimer);
      this.burstFlushTimer = null;
    }
    if (this.outboxTimer) {
      clearTimeout(this.outboxTimer);
      this.outboxTimer = null;
    }
  }

  getCooldownMapSize(): number {
    return this.lastSentAtByKind.size;
  }

  getOutboxSize(): number {
    return this.outbox.length;
  }

  getPendingBurstCount(): number {
    let total = 0;
    for (const items of this.pendingBurstByUrl.values()) total += items.length;
    return total;
  }

  clearCooldown(kind?: string): void {
    const clean = typeof kind === "string" ? kind.trim() : "";
    if (!clean) {
      this.lastSentAtByKind.clear();
      this.recentSendTimestamps = [];
      return;
    }
    this.lastSentAtByKind.delete(clean);
    const colonPrefix = `${clean}:`;
    const underscorePrefix = `${clean}_`;
    for (const key of [...this.lastSentAtByKind.keys()]) {
      if (key.startsWith(colonPrefix) || key.startsWith(underscorePrefix)) {
        this.lastSentAtByKind.delete(key);
      }
    }
  }

  private setCooldownTimestamp(cooldownKey: string, now: number): void {
    pruneBoundedTimestampMap(this.lastSentAtByKind, now, this.cooldownMs, this.maxCooldownEntries);
    this.lastSentAtByKind.set(cooldownKey, now);
  }

  private pruneBurstWindow(now: number): void {
    const cutoff = now - this.burstWindowMs;
    if (this.recentSendTimestamps.length === 0) return;
    this.recentSendTimestamps = this.recentSendTimestamps.filter((ts) => ts > cutoff);
  }

  private scheduleBurstFlush(): void {
    if (this.disposed || this.burstFlushTimer) return;
    this.burstFlushTimer = setTimeout(() => {
      this.burstFlushTimer = null;
      if (!this.disposed) {
        void this.flushBurst().catch((err) => {
          console.warn("[wxtz-workstation] alertNotifier flushBurst failed:", errMsg(err));
        });
      }
    }, Math.max(0, this.burstFlushDelayMs));
    this.burstFlushTimer.unref?.();
  }

  private scheduleOutboxDrain(): void {
    if (this.outboxTimer) {
      clearTimeout(this.outboxTimer);
      this.outboxTimer = null;
    }
    if (this.disposed || this.outbox.length === 0) return;
    let earliest = this.outbox[0]!.nextRetryAt;
    for (let i = 1; i < this.outbox.length; i++) {
      if (this.outbox[i]!.nextRetryAt < earliest) earliest = this.outbox[i]!.nextRetryAt;
    }
    const delayMs = Math.max(10, earliest - this.nowFn());
    this.outboxTimer = setTimeout(() => {
      this.outboxTimer = null;
      if (!this.disposed) {
        void this.drainOutbox().catch((err) => {
          console.warn("[wxtz-workstation] alertNotifier drainOutbox failed:", errMsg(err));
        });
      }
    }, delayMs);
    this.outboxTimer.unref?.();
  }

  private enqueueOutbox(item: Omit<OutboxAlertItem, "retryAttempt" | "nextRetryAt" | "enqueuedAt">, now: number): boolean {
    if (this.disposed || this.outboxRetryBackoffMs.length === 0) return false;
    const firstDelay = this.outboxRetryBackoffMs[0]!;
    const existingIdx = this.outbox.findIndex((entry) => entry.cooldownKey === item.cooldownKey);
    const entry: OutboxAlertItem = {
      ...item,
      retryAttempt: 0,
      nextRetryAt: now + firstDelay,
      enqueuedAt: now,
    };
    if (existingIdx >= 0) {
      this.outbox[existingIdx] = entry;
    } else {
      this.outbox.push(entry);
      while (this.outbox.length > this.maxOutboxSize) {
        const dropIdx = this.outbox.findIndex((e) => e.severity !== "critical");
        this.outbox.splice(dropIdx >= 0 ? dropIdx : 0, 1);
      }
    }
    this.scheduleOutboxDrain();
    return true;
  }

  private removeOutboxByKey(cooldownKey: string): void {
    if (this.outbox.length === 0) return;
    const next = this.outbox.filter((e) => e.cooldownKey !== cooldownKey);
    if (next.length !== this.outbox.length) {
      this.outbox = next;
      if (this.outbox.length === 0 && this.outboxTimer) {
        clearTimeout(this.outboxTimer);
        this.outboxTimer = null;
      }
    }
  }

  private async deliverSingleAttempt(
    url: string,
    payload: { kind: string; severity: AlertWebhookSeverity; title: string; message: string; shopId?: string },
    now: number,
  ): Promise<{ res: WorkstationAlertDeliveryResult; retryable: boolean }> {
    const req = formatAlertWebhookRequest(url, {
      kind: payload.kind,
      severity: payload.severity,
      title: redactSensitiveText(payload.title),
      message: redactSensitiveText(payload.message),
      ts: now,
      ...(payload.shopId ? { shopId: payload.shopId } : {}),
    });
    try {
      const res = await this.fetchImpl(req.url, {
        method: req.method,
        headers: req.headers,
        body: JSON.stringify(req.body),
        redirect: "error",
        signal: AbortSignal.timeout(6_000),
      });
      const rawText = await readResponseTextCapped(res);
      const parsed = parseAlertWebhookResponse(req.url, res.status, rawText);
      if (parsed.ok) {
        return { res: { sent: true, provider: req.provider, status: res.status }, retryable: false };
      }
      const reason = redactSensitiveText(
        parsed.reason || `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`,
      );
      const retryable = res.status >= 500 || res.status === 429;
      return { res: { sent: false, provider: req.provider, status: res.status, reason, error: reason }, retryable };
    } catch (err) {
      return {
        res: { sent: false, provider: req.provider, error: redactSensitiveText(errMsg(err)) },
        retryable: true,
      };
    }
  }

  private async deliverWithQuickRetry(
    url: string,
    payload: { kind: string; severity: AlertWebhookSeverity; title: string; message: string; shopId?: string },
    now: number,
  ): Promise<WorkstationAlertDeliveryResult> {
    let lastRes: WorkstationAlertDeliveryResult | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && this.immediateRetryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.immediateRetryDelayMs));
      }
      const { res, retryable } = await this.deliverSingleAttempt(url, payload, now);
      if (res.sent) return res;
      lastRes = res;
      if (!retryable) return res;
    }
    return lastRes ?? { sent: false, error: "Webhook 推送失败" };
  }

  async flushBurst(): Promise<WorkstationAlertDeliveryResult[]> {
    if (this.burstFlushTimer) {
      clearTimeout(this.burstFlushTimer);
      this.burstFlushTimer = null;
    }
    if (this.pendingBurstByUrl.size === 0) return [];
    const entries = [...this.pendingBurstByUrl.entries()];
    this.pendingBurstByUrl.clear();
    this.pendingBurstKeys.clear();
    const results: WorkstationAlertDeliveryResult[] = [];
    for (const [url, items] of entries) {
      if (items.length === 0) continue;
      const now = this.nowFn();
      let maxSeverity: AlertWebhookSeverity = "info";
      let shopId: string | undefined;
      for (const item of items) {
        if (SEVERITY_RANK[item.severity] > SEVERITY_RANK[maxSeverity]) maxSeverity = item.severity;
        if (!shopId && item.shopId) shopId = item.shopId;
      }
      const previewLines = items.slice(0, 10).map((it, idx) => {
        const tag = it.severity === "critical" ? "紧急" : it.severity === "warn" ? "预警" : "通知";
        return `${idx + 1}. [${tag}] ${it.title}：${it.message.slice(0, 80)}`;
      });
      if (items.length > 10) {
        previewLines.push(`… 另有 ${items.length - 10} 条告警已合并`);
      }
      const summaryPayload = {
        kind: "alert_burst_summary",
        severity: maxSeverity,
        title: `无限天真 · 告警合并汇总（${items.length} 条）`,
        message: previewLines.join("\n"),
        ...(shopId ? { shopId } : {}),
      };
      this.pruneBurstWindow(now);
      this.recentSendTimestamps.push(now);
      const res = await this.deliverWithQuickRetry(url, summaryPayload, now);
      if (!res.sent) {
        const queued = this.enqueueOutbox(
          {
            cooldownKey: `alert_burst_summary:${now}`,
            webhookUrl: url,
            ...summaryPayload,
          },
          now,
        );
        const finalRes: WorkstationAlertDeliveryResult = queued ? { ...res, queuedForRetry: true } : res;
        this.onDelivery?.("alert_burst_summary", finalRes);
        results.push(finalRes);
      } else {
        this.onDelivery?.("alert_burst_summary", res);
        results.push(res);
      }
    }
    return results;
  }

  async drainOutbox(): Promise<{ attempted: number; delivered: number; remaining: number }> {
    if (this.outboxDraining || this.outbox.length === 0) {
      return { attempted: 0, delivered: 0, remaining: this.outbox.length };
    }
    this.outboxDraining = true;
    let attempted = 0;
    let delivered = 0;
    try {
      const snapshot = [...this.outbox];
      for (const item of snapshot) {
        if (this.disposed) break;
        const now = this.nowFn();
        if (item.nextRetryAt > now) continue;
        // Skip if already removed by a newer successful send
        const curIdx = this.outbox.indexOf(item);
        if (curIdx < 0) continue;
        attempted++;
        const { res } = await this.deliverSingleAttempt(
          item.webhookUrl,
          {
            kind: item.kind,
            severity: item.severity,
            title: item.title,
            message: item.message,
            shopId: item.shopId,
          },
          now,
        );
        const stillIdx = this.outbox.indexOf(item);
        if (res.sent) {
          delivered++;
          if (stillIdx >= 0) this.outbox.splice(stillIdx, 1);
          this.setCooldownTimestamp(item.cooldownKey, now);
          this.onDelivery?.(item.kind, res);
        } else {
          item.retryAttempt++;
          if (item.retryAttempt >= this.outboxRetryBackoffMs.length) {
            if (stillIdx >= 0) this.outbox.splice(stillIdx, 1);
            this.onDelivery?.(item.kind, res);
          } else {
            item.nextRetryAt = this.nowFn() + this.outboxRetryBackoffMs[item.retryAttempt]!;
          }
        }
      }
      return { attempted, delivered, remaining: this.outbox.length };
    } finally {
      this.outboxDraining = false;
      this.scheduleOutboxDrain();
    }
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
    const cooldownKey = buildAlertCooldownKey(opts.kind, opts.entityKey);

    if (!opts.bypassCooldown) {
      pruneBoundedTimestampMap(this.lastSentAtByKind, now, this.cooldownMs, this.maxCooldownEntries);
      const lastAt = this.lastSentAtByKind.get(cooldownKey) ?? 0;
      if (lastAt > 0 && now - lastAt < this.cooldownMs) {
        return { sent: false, skippedReason: "cooldown" };
      }
      if (this.inFlightKinds.has(cooldownKey) || this.pendingBurstKeys.has(cooldownKey)) {
        return { sent: false, skippedReason: "cooldown" };
      }

      this.pruneBurstWindow(now);
      if (this.burstLimitPerMinute > 0 && this.recentSendTimestamps.length >= this.burstLimitPerMinute) {
        const list = this.pendingBurstByUrl.get(url) ?? [];
        list.push({
          cooldownKey,
          kind: opts.kind,
          ...(opts.entityKey ? { entityKey: opts.entityKey } : {}),
          severity: opts.severity,
          title: opts.title,
          message: opts.message,
          ...(opts.shopId ? { shopId: opts.shopId } : {}),
          ts: now,
        });
        this.pendingBurstByUrl.set(url, list);
        this.pendingBurstKeys.add(cooldownKey);
        this.setCooldownTimestamp(cooldownKey, now);
        this.scheduleBurstFlush();
        return { sent: false, skippedReason: "burst_batched", batched: true };
      }
      this.recentSendTimestamps.push(now);
      this.inFlightKinds.add(cooldownKey);
    }

    try {
      const res = await this.deliverWithQuickRetry(
        url,
        {
          kind: opts.kind,
          severity: opts.severity,
          title: opts.title,
          message: opts.message,
          shopId: opts.shopId,
        },
        now,
      );
      if (res.sent) {
        if (!opts.bypassCooldown) {
          this.setCooldownTimestamp(cooldownKey, now);
          this.removeOutboxByKey(cooldownKey);
        }
        return res;
      }
      if (!opts.bypassCooldown) {
        const queued = this.enqueueOutbox(
          {
            cooldownKey,
            webhookUrl: url,
            kind: opts.kind,
            severity: opts.severity,
            title: opts.title,
            message: opts.message,
            shopId: opts.shopId,
          },
          now,
        );
        return queued ? { ...res, queuedForRetry: true } : res;
      }
      return res;
    } finally {
      if (!opts.bypassCooldown) {
        this.inFlightKinds.delete(cooldownKey);
      }
    }
  }
}
