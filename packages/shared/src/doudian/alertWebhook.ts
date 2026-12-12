import { isAllowedExternalEndpointUrl, redactSensitiveText } from "./autonomy.ts";

export type AlertWebhookProvider = "feishu" | "wecom" | "dingtalk" | "bark" | "custom";
export type AlertWebhookSeverity = "critical" | "warn" | "info";

export interface AlertWebhookPayloadInput {
  kind: string;
  severity: AlertWebhookSeverity;
  title: string;
  message: string;
  ts?: number;
  shopId?: string;
}

export interface FormattedAlertWebhookRequest {
  provider: AlertWebhookProvider;
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: Record<string, unknown>;
  redactedTitle: string;
  redactedMessage: string;
}

const MAX_TITLE_LEN = 120;
const MAX_MESSAGE_LEN = 800;

const SEVERITY_TAGS: Record<AlertWebhookSeverity, string> = {
  critical: "紧急",
  warn: "提醒",
  info: "日报",
};

interface PayloadBuildContext {
  input: AlertWebhookPayloadInput;
  severityTag: string;
  redactedTitle: string;
  redactedMessage: string;
  text: string;
}

const buildTextContentPayload = ({ text }: PayloadBuildContext): Record<string, unknown> => ({
  msgtype: "text",
  text: { content: text },
});

const PROVIDER_PAYLOAD_BUILDERS: Record<AlertWebhookProvider, (ctx: PayloadBuildContext) => Record<string, unknown>> = {
  feishu: ({ text }) => ({
    msg_type: "text",
    content: { text },
  }),
  wecom: buildTextContentPayload,
  dingtalk: buildTextContentPayload,
  bark: ({ input, severityTag, redactedTitle, redactedMessage }) => ({
    title: `[${severityTag}] ${redactedTitle}`,
    body: redactedMessage,
    group: "wxtz-workstation",
    level: input.severity === "critical" ? "timeSensitive" : "active",
  }),
  custom: ({ input, redactedTitle, redactedMessage, text }) => ({
    event: input.kind,
    severity: input.severity,
    title: redactedTitle,
    message: redactedMessage,
    ts: input.ts ?? Date.now(),
    ...(input.shopId ? { shopId: input.shopId } : {}),
    msgtype: "text",
    text: { content: text },
    content: { text },
  }),
};

function parseUrlSafe(rawUrl: string): URL | null {
  const clean = String(rawUrl ?? "").trim();
  if (!clean) return null;
  try {
    return new URL(clean);
  } catch {
    return null;
  }
}

function trimClean(raw: string, maxLen: number): string {
  const clean = raw.trim();
  if (clean.length <= maxLen) return clean;
  let cut = clean.slice(0, Math.max(0, maxLen - 1));
  if (cut.length > 0 && /[\uD800-\uDBFF]$/.test(cut)) {
    cut = cut.slice(0, -1);
  }
  return `${cut.trimEnd()}…`;
}

export function detectAlertWebhookProvider(rawUrl: string): AlertWebhookProvider {
  const u = parseUrlSafe(rawUrl);
  if (!u) return "custom";
  const host = u.hostname.toLowerCase();
  if (host === "open.feishu.cn" || host === "open.larksuite.com") return "feishu";
  if (host === "qyapi.weixin.qq.com") return "wecom";
  if (host === "oapi.dingtalk.com") return "dingtalk";
  if (host === "api.day.app" || /\/bark(?:\/|$)/i.test(u.pathname)) return "bark";
  return "custom";
}

const SAFE_WEBHOOK_ROUTE_SEGMENTS = new Set([
  "open-apis",
  "cgi-bin",
  "robot",
  "api",
  "hook",
  "hooks",
  "webhook",
  "webhooks",
  "bark",
  "push",
  "send",
  "notify",
  "v1",
  "v2",
]);

export function maskAlertWebhookUrl(rawUrl: string): string {
  const u = parseUrlSafe(rawUrl);
  if (!u || !u.host) return "";
  const origin = `${u.protocol}//${u.host}`;
  const segments = u.pathname.split("/").filter(Boolean);

  const maskedQueryParts: string[] = [];
  if (u.search.length > 1) {
    for (const rawPair of u.search.slice(1).split("&").filter(Boolean)) {
      const eq = rawPair.indexOf("=");
      maskedQueryParts.push(eq < 0 ? "***" : `${rawPair.slice(0, eq)}=***`);
    }
  }
  const maskedQuery = maskedQueryParts.length > 0 ? `?${maskedQueryParts.join("&")}` : "";

  const first = segments[0];
  if (!first) return `${origin}${maskedQuery}`;

  const keepFirst = SAFE_WEBHOOK_ROUTE_SEGMENTS.has(first.toLowerCase());
  if (segments.length === 1) {
    const maskedPath = keepFirst ? `/${first}` : "/***";
    return `${origin}${maskedPath}${maskedQuery}`;
  }

  const maskedPath = keepFirst
    ? maskedQuery ? `/${first}/...` : `/${first}/...***`
    : maskedQuery ? "/..." : "/...***";
  return `${origin}${maskedPath}${maskedQuery}`;
}

export function formatAlertWebhookRequest(rawUrl: string, input: AlertWebhookPayloadInput): FormattedAlertWebhookRequest {
  const url = String(rawUrl ?? "").trim();
  if (!isAllowedExternalEndpointUrl(url)) {
    throw new Error("Alert webhook URL must use https:// or local http://localhost / http://127.0.0.1");
  }
  const provider = detectAlertWebhookProvider(url);
  const redactedTitle = trimClean(redactSensitiveText(input.title), MAX_TITLE_LEN);
  const redactedMessage = trimClean(redactSensitiveText(input.message), MAX_MESSAGE_LEN);
  const severityTag = SEVERITY_TAGS[input.severity] ?? "提醒";
  const text = `[${severityTag}] ${redactedTitle}\n${redactedMessage}`;
  const body = PROVIDER_PAYLOAD_BUILDERS[provider]({
    input,
    severityTag,
    redactedTitle,
    redactedMessage,
    text,
  });

  return {
    provider,
    url,
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body,
    redactedTitle,
    redactedMessage,
  };
}

function readReasonText(data: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = data[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

export function parseAlertWebhookResponse(
  url: string,
  status: number,
  rawText: string,
): { ok: boolean; reason?: string } {
  if (!Number.isFinite(status) || status < 200 || status >= 300) {
    return { ok: false, reason: `HTTP ${status}` };
  }
  const trimmed = String(rawText ?? "").trim();
  const provider = detectAlertWebhookProvider(url);
  const isStructuredJsonProvider = provider === "feishu" || provider === "wecom" || provider === "dingtalk" || provider === "bark";
  if (/^<(?:!doctype\s+html|html)\b/i.test(trimmed)) {
    return { ok: false, reason: `${provider} returned HTML response body` };
  }
  if (!trimmed) {
    return isStructuredJsonProvider ? { ok: false, reason: `${provider} empty response body` } : { ok: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return isStructuredJsonProvider ? { ok: false, reason: `${provider} invalid JSON response` } : { ok: true };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return isStructuredJsonProvider ? { ok: false, reason: `${provider} non-object JSON response` } : { ok: true };
  }
  const data = parsed as Record<string, unknown>;

  if (provider === "dingtalk" || provider === "wecom") {
    if (data.errcode !== undefined && Number(data.errcode) !== 0) {
      const detail = readReasonText(data, ["errmsg", "message", "msg"]);
      return { ok: false, reason: `${provider} errcode=${String(data.errcode)}${detail ? `: ${detail}` : ""}` };
    }
    return { ok: true };
  }
  if (provider === "feishu") {
    if (data.code !== undefined && Number(data.code) !== 0) {
      const detail = readReasonText(data, ["msg", "message"]);
      return { ok: false, reason: `feishu code=${String(data.code)}${detail ? `: ${detail}` : ""}` };
    }
    if (data.StatusCode !== undefined && Number(data.StatusCode) !== 0) {
      const detail = readReasonText(data, ["StatusMessage", "msg", "message"]);
      return { ok: false, reason: `feishu StatusCode=${String(data.StatusCode)}${detail ? `: ${detail}` : ""}` };
    }
    return { ok: true };
  }
  if (provider === "bark") {
    if (data.code !== undefined && Number(data.code) !== 200) {
      const detail = readReasonText(data, ["message", "msg"]);
      return { ok: false, reason: `bark code=${String(data.code)}${detail ? `: ${detail}` : ""}` };
    }
    return { ok: true };
  }
  if (data.ok === false) {
    const detail = readReasonText(data, ["reason", "error", "message", "msg", "errmsg"]);
    return { ok: false, reason: detail ? `webhook ok=false: ${detail}` : "webhook ok=false" };
  }
  if (data.errcode !== undefined && data.errcode !== null && data.errcode !== "" && Number(data.errcode) !== 0) {
    const detail = readReasonText(data, ["errmsg", "message", "msg", "error"]);
    return { ok: false, reason: `webhook errcode=${String(data.errcode)}${detail ? `: ${detail}` : ""}` };
  }
  if (data.code !== undefined && data.code !== null && data.code !== "") {
    const num = Number(data.code);
    if (num !== 0 && num !== 200) {
      const detail = readReasonText(data, ["message", "msg", "errmsg", "error"]);
      return { ok: false, reason: `webhook code=${String(data.code)}${detail ? `: ${detail}` : ""}` };
    }
  }
  return { ok: true };
}
