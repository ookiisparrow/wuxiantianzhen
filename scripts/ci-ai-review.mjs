#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_MAX_DIFF_BYTES,
  buildReviewPrompt,
  collectDiffContext,
} from "./ai-review.mjs";
import {
  FINDING_ID_RE,
  applyAiReviewGate,
  computeFindingId,
  extractChangedFilesFromSummary,
  validateGateFinding,
} from "./ai-review-gate.mjs";
import { isMainModule, resolveGitToplevel } from "./verify-receipt.mjs";

export const PR_COMMENT_MARKER = "<!-- wxtz-ci-ai-review -->";
export const PR_COMMENT_STATE_V2_PREFIX = "<!-- wxtz-ci-ai-review-state-v2:";
export const CHECK_RUN_STATE_EXTERNAL_ID_PREFIX = "wxtz-ai-review-state:";
export const GITHUB_ACTIONS_BOT_LOGIN = "github-actions[bot]";
export const GITHUB_ACTIONS_BOT_USER_ID = 41898282;
export const GITHUB_ACTIONS_APP_SLUG = "github-actions";
export const GITHUB_ACTIONS_APP_ID = 15368;
export const VALID_ARBITRATE_EVIDENCE_TYPES = new Set(["test", "code_ref", "invariant"]);
export const MIN_ARBITRATE_REASON_CHARS = 20;
const FULL_HEX_SHA_RE = /^[0-9a-f]{40}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const ARBITRATE_KNOWN_KEYS = new Set([
  "head_sha",
  "finding_id",
  "verdict",
  "evidence_type",
  "evidence_ref",
  "reason",
]);
export const DEFAULT_API_BASE = "https://api.deepseek.com/v1";
export const DEFAULT_API_MODEL = "deepseek-reasoner";
export const DEFAULT_MAX_TOKENS = 4096;
export const DEFAULT_REASONER_MAX_TOKENS = 16384;
export const DEFAULT_REASONER_MAX_DIFF_BYTES = 24000;
export const MAX_REASONER_RETRY_TOKENS = 32768;
export const DEFAULT_TIMEOUT_MS = 180_000;
export const DEFAULT_TRANSIENT_RETRY_DELAY_MS = 1_500;
export const DEFAULT_MAX_CHUNKS = 32;
export const DEFAULT_CONCURRENCY = 4;

export function isReasoningModelName(model) {
  return /(?:reasoner|thinking|\br1\b)/i.test(String(model ?? ""));
}

export function resolveDefaultMaxTokens(model) {
  return isReasoningModelName(model) ? DEFAULT_REASONER_MAX_TOKENS : DEFAULT_MAX_TOKENS;
}

export function resolveDefaultMaxDiffBytes(model) {
  return isReasoningModelName(model) ? DEFAULT_REASONER_MAX_DIFF_BYTES : DEFAULT_MAX_DIFF_BYTES;
}

function formatResponseDiagnostic({ finishReason, usage, reasoningLen, maxTokens }) {
  const parts = [];
  if (finishReason) parts.push(`finish_reason=${finishReason}`);
  if (Number.isFinite(usage?.completion_tokens)) parts.push(`completion_tokens=${usage.completion_tokens}`);
  const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens;
  if (Number.isFinite(reasoningTokens)) parts.push(`reasoning_tokens=${reasoningTokens}`);
  else if (reasoningLen > 0) parts.push(`reasoning_chars=${reasoningLen}`);
  if (Number.isFinite(maxTokens)) parts.push(`max_tokens=${maxTokens}`);
  return parts.join(", ");
}

function appendInstructionToLastUserMessage(messages, instruction) {
  const next = messages.map((m) => ({ ...m }));
  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (next[i].role === "user") {
      next[i].content = `${next[i].content}\n\n${instruction}`;
      return next;
    }
  }
  return [...next, { role: "user", content: instruction }];
}

const JSON_SCHEMA_EXAMPLE = JSON.stringify(
  {
    summary: "Concise overall summary of this diff chunk.",
    findings: [
      {
        scope: "introduced",
        severity: "blocker",
        file: "packages/cloud/src/services/example.ts",
        line: 42,
        category: "correctness",
        title: "Short title",
        detail: "Concrete trigger path and impact.",
        suggestion: "Minimal concrete fix.",
      },
    ],
  },
  null,
  2,
);

function parsePositiveInt(raw, flagName) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`Invalid positive integer for ${flagName}: ${String(raw)}`);
  }
  return num;
}

function readFlagValue(argv, index, flagName) {
  const raw = argv[index + 1];
  const isRefFlag = flagName === "--base" || flagName === "--head";
  const val = isRefFlag && typeof raw === "string" ? raw.trim() : raw;
  if (val === undefined || val.length === 0 || (isRefFlag && val.startsWith("-"))) {
    throw new Error(`Missing or invalid value for ${flagName}`);
  }
  return val;
}

function validateApiBase(raw) {
  const trimmed = String(raw ?? "").trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid API base URL: ${trimmed}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported API base protocol: ${parsed.protocol}`);
  }
  return trimmed;
}

export function buildChatCompletionsUrl(apiBase) {
  const clean = validateApiBase(apiBase).replace(/\/+$/, "");
  return clean.endsWith("/chat/completions") ? clean : `${clean}/chat/completions`;
}

export function redactSecrets(text, secretValue = "") {
  let out = String(text ?? "");
  const secret = String(secretValue ?? "").trim();
  if (secret.length >= 4) {
    out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[REDACTED]");
  return out;
}

export function parseCiReviewArgs(argv, env = process.env) {
  const envBase = String(env.AI_REVIEW_API_BASE ?? "").trim();
  const envModel = String(env.AI_REVIEW_API_MODEL ?? "").trim();
  const envMaxTokens = String(env.AI_REVIEW_API_MAX_TOKENS ?? "").trim();
  const envMaxDiffBytes = String(env.AI_REVIEW_API_MAX_DIFF_BYTES ?? "").trim();
  const envMaxChunks = String(env.AI_REVIEW_API_MAX_CHUNKS ?? "").trim();
  const envTimeoutMs = String(env.AI_REVIEW_API_TIMEOUT_MS ?? "").trim();
  const envConcurrency = String(env.AI_REVIEW_API_CONCURRENCY ?? "").trim();

  let hasExplicitMaxTokens = Boolean(envMaxTokens);
  let hasExplicitMaxDiffBytes = Boolean(envMaxDiffBytes);
  const opts = {
    base: null,
    head: null,
    apiKey: String(env.AI_REVIEW_API_KEY || env.DEEPSEEK_API_KEY || "").trim(),
    apiBase: envBase ? validateApiBase(envBase) : DEFAULT_API_BASE,
    model: envModel || DEFAULT_API_MODEL,
    maxDiffBytes: envMaxDiffBytes ? parsePositiveInt(envMaxDiffBytes, "AI_REVIEW_API_MAX_DIFF_BYTES") : DEFAULT_MAX_DIFF_BYTES,
    maxChunks: envMaxChunks ? parsePositiveInt(envMaxChunks, "AI_REVIEW_API_MAX_CHUNKS") : DEFAULT_MAX_CHUNKS,
    concurrency: envConcurrency ? parsePositiveInt(envConcurrency, "AI_REVIEW_API_CONCURRENCY") : DEFAULT_CONCURRENCY,
    maxTokens: envMaxTokens ? parsePositiveInt(envMaxTokens, "AI_REVIEW_API_MAX_TOKENS") : DEFAULT_MAX_TOKENS,
    timeoutMs: envTimeoutMs ? parsePositiveInt(envTimeoutMs, "AI_REVIEW_API_TIMEOUT_MS") : DEFAULT_TIMEOUT_MS,
    commentOut: null,
    commentsIn: null,
    expectedStateSha256: null,
    arbitrateOnly: false,
    advisory: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--advisory") {
      opts.advisory = true;
    } else if (arg === "--arbitrate-only") {
      opts.arbitrateOnly = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--base") {
      opts.base = readFlagValue(argv, i, "--base");
      i += 1;
    } else if (arg.startsWith("--base=")) {
      const val = arg.slice("--base=".length);
      if (!val || val.startsWith("-")) throw new Error("Invalid value for --base");
      opts.base = val;
    } else if (arg === "--head") {
      opts.head = readFlagValue(argv, i, "--head");
      i += 1;
    } else if (arg.startsWith("--head=")) {
      const val = arg.slice("--head=".length).trim();
      if (!val || val.startsWith("-")) throw new Error("Invalid value for --head");
      opts.head = val;
    } else if (arg === "--model") {
      opts.model = readFlagValue(argv, i, "--model");
      i += 1;
    } else if (arg.startsWith("--model=")) {
      opts.model = arg.slice("--model=".length).trim();
      if (!opts.model) throw new Error("Invalid value for --model");
    } else if (arg === "--api-base") {
      opts.apiBase = validateApiBase(readFlagValue(argv, i, "--api-base"));
      i += 1;
    } else if (arg.startsWith("--api-base=")) {
      opts.apiBase = validateApiBase(arg.slice("--api-base=".length));
    } else if (arg === "--max-diff-bytes") {
      opts.maxDiffBytes = parsePositiveInt(readFlagValue(argv, i, "--max-diff-bytes"), "--max-diff-bytes");
      hasExplicitMaxDiffBytes = true;
      i += 1;
    } else if (arg.startsWith("--max-diff-bytes=")) {
      opts.maxDiffBytes = parsePositiveInt(arg.slice("--max-diff-bytes=".length), "--max-diff-bytes");
      hasExplicitMaxDiffBytes = true;
    } else if (arg === "--max-chunks") {
      opts.maxChunks = parsePositiveInt(readFlagValue(argv, i, "--max-chunks"), "--max-chunks");
      i += 1;
    } else if (arg.startsWith("--max-chunks=")) {
      opts.maxChunks = parsePositiveInt(arg.slice("--max-chunks=".length), "--max-chunks");
    } else if (arg === "--concurrency") {
      opts.concurrency = parsePositiveInt(readFlagValue(argv, i, "--concurrency"), "--concurrency");
      i += 1;
    } else if (arg.startsWith("--concurrency=")) {
      opts.concurrency = parsePositiveInt(arg.slice("--concurrency=".length), "--concurrency");
    } else if (arg === "--max-tokens") {
      opts.maxTokens = parsePositiveInt(readFlagValue(argv, i, "--max-tokens"), "--max-tokens");
      hasExplicitMaxTokens = true;
      i += 1;
    } else if (arg.startsWith("--max-tokens=")) {
      opts.maxTokens = parsePositiveInt(arg.slice("--max-tokens=".length), "--max-tokens");
      hasExplicitMaxTokens = true;
    } else if (arg === "--timeout-ms") {
      opts.timeoutMs = parsePositiveInt(readFlagValue(argv, i, "--timeout-ms"), "--timeout-ms");
      i += 1;
    } else if (arg.startsWith("--timeout-ms=")) {
      opts.timeoutMs = parsePositiveInt(arg.slice("--timeout-ms=".length), "--timeout-ms");
    } else if (arg === "--comment-out") {
      opts.commentOut = readFlagValue(argv, i, "--comment-out");
      i += 1;
    } else if (arg.startsWith("--comment-out=")) {
      opts.commentOut = arg.slice("--comment-out=".length).trim();
      if (!opts.commentOut) throw new Error("Invalid value for --comment-out");
    } else if (arg === "--comments-in") {
      opts.commentsIn = readFlagValue(argv, i, "--comments-in");
      i += 1;
    } else if (arg.startsWith("--comments-in=")) {
      opts.commentsIn = arg.slice("--comments-in=".length).trim();
      if (!opts.commentsIn) throw new Error("Invalid value for --comments-in");
    } else if (arg === "--expected-state-sha256") {
      const raw = readFlagValue(argv, i, "--expected-state-sha256").trim().toLowerCase();
      if (!SHA256_HEX_RE.test(raw)) {
        throw new Error(`Invalid 64-char hex digest for --expected-state-sha256: ${raw}`);
      }
      opts.expectedStateSha256 = raw;
      i += 1;
    } else if (arg.startsWith("--expected-state-sha256=")) {
      const raw = arg.slice("--expected-state-sha256=".length).trim().toLowerCase();
      if (!SHA256_HEX_RE.test(raw)) {
        throw new Error(`Invalid 64-char hex digest for --expected-state-sha256: ${raw}`);
      }
      opts.expectedStateSha256 = raw;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (opts.arbitrateOnly) {
    if (!opts.head || !FULL_HEX_SHA_RE.test(opts.head)) {
      throw new Error("--arbitrate-only requires a full 40-char --head commit SHA");
    }
    if (!opts.commentsIn) {
      throw new Error("--arbitrate-only requires --comments-in <path>");
    }
  }

  if (!hasExplicitMaxTokens) {
    opts.maxTokens = resolveDefaultMaxTokens(opts.model);
  }
  if (!hasExplicitMaxDiffBytes) {
    opts.maxDiffBytes = resolveDefaultMaxDiffBytes(opts.model);
  }
  return opts;
}

export function buildApiMessages(diffContext, chunk = null) {
  const system = [
    "You are performing a strict READ-ONLY PR code review following .github/REVIEW_POLICY.md.",
    "Respond ONLY with a single valid json object (no markdown fences, no commentary outside json).",
    "Keep internal reasoning concise (focus on real introduced defects; skip narrating clean lines) so output never truncates before the json object.",
    "Required fields: `summary` (string) and `findings` (array). Return `findings: []` when no real introduced defect exists.",
    "Each item in `findings` must include `scope` (`introduced` | `preexisting`), `severity` (`blocker` | `warning`), `file`, `category` (`security` | `correctness` | `data-integrity` | `ux-copy` | `test-or-docs` | `other`), `title`, `detail`, `suggestion`, and optional positive integer `line`.",
    "Exact json shape example:",
    JSON_SCHEMA_EXAMPLE,
  ].join("\n");

  return [
    { role: "system", content: system },
    { role: "user", content: buildReviewPrompt(diffContext, chunk) },
  ];
}

function stripJsonCodeFence(raw) {
  const trimmed = String(raw ?? "").trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

export function extractJsonFromModelContent(rawContent) {
  const stripped = stripJsonCodeFence(rawContent);
  if (!stripped) {
    return { ok: false, error: "model returned empty content" };
  }
  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch (err) {
    return { ok: false, error: `invalid json: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "output must be a json object" };
  }
  if (typeof parsed.summary !== "string") {
    return { ok: false, error: "summary must be a string" };
  }
  if (!Array.isArray(parsed.findings)) {
    return { ok: false, error: "findings must be an array" };
  }

  const findings = [];
  for (let i = 0; i < parsed.findings.length; i += 1) {
    const check = validateGateFinding(parsed.findings[i], i);
    if (!check.ok) {
      return { ok: false, error: check.error };
    }
    findings.push(check.finding);
  }
  return { ok: true, summary: parsed.summary, findings };
}

async function postChatCompletion({ url, apiKey, body, timeoutMs, fetchImpl }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

export async function invokeOpenAiCompatibleChunk(opts) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const apiKey = String(opts.apiKey ?? "");
  const url = buildChatCompletionsUrl(opts.apiBase);
  const retryDelayMs =
    typeof opts.retryDelayMs === "number" && Number.isFinite(opts.retryDelayMs) && opts.retryDelayMs >= 0
      ? opts.retryDelayMs
      : DEFAULT_TRANSIENT_RETRY_DELAY_MS;
  let useResponseFormat = true;
  let currentMaxTokens = opts.maxTokens ?? resolveDefaultMaxTokens(opts.model);
  let messages = opts.messages;
  let retriedSchema = false;
  let retriedTransient = false;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const body = {
      model: opts.model,
      messages,
      max_tokens: currentMaxTokens,
      ...(useResponseFormat ? { response_format: { type: "json_object" } } : {}),
    };

    let httpRes;
    try {
      httpRes = await postChatCompletion({ url, apiKey, body, timeoutMs: opts.timeoutMs, fetchImpl });
    } catch (err) {
      if (!retriedTransient) {
        retriedTransient = true;
        if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: redactSecrets(`API request failed: ${msg}`, apiKey) };
    }

    if (!httpRes.ok) {
      const snippet = redactSecrets(httpRes.text.slice(0, 400), apiKey);
      if (useResponseFormat && httpRes.status === 400 && /response_format|json_object/i.test(httpRes.text)) {
        useResponseFormat = false;
        continue;
      }
      if (!retriedTransient && (httpRes.status === 429 || (httpRes.status >= 500 && httpRes.status < 600))) {
        retriedTransient = true;
        if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
        continue;
      }
      return { ok: false, error: `API HTTP ${httpRes.status}: ${snippet}` };
    }

    let envelope;
    try {
      envelope = JSON.parse(httpRes.text);
    } catch {
      return { ok: false, error: `API returned non-JSON envelope: ${redactSecrets(httpRes.text.slice(0, 200), apiKey)}` };
    }

    const choice = envelope?.choices?.[0];
    const content = choice?.message?.content;
    const reasoningContent = choice?.message?.reasoning_content;
    const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "";
    const usage = envelope?.usage ?? null;
    const parsed = extractJsonFromModelContent(typeof content === "string" ? content : "");
    if (parsed.ok) {
      return { ok: true, summary: parsed.summary, findings: parsed.findings, usage };
    }

    if (!retriedSchema) {
      retriedSchema = true;
      if (parsed.error === "model returned empty content" && finishReason === "length") {
        if (isReasoningModelName(opts.model)) {
          currentMaxTokens = Math.min(Math.max(currentMaxTokens * 2, DEFAULT_REASONER_MAX_TOKENS), MAX_REASONER_RETRY_TOKENS);
        }
        messages = appendInstructionToLastUserMessage(
          opts.messages,
          "Keep reasoning brief and output ONLY the required valid json object.",
        );
      } else if (parsed.error === "model returned empty content") {
        useResponseFormat = false;
        messages = appendInstructionToLastUserMessage(
          opts.messages,
          "Previous response returned empty content. Output ONLY a single valid json object matching the required schema.",
        );
      } else {
        messages = [
          ...messages,
          { role: "assistant", content: typeof content === "string" ? content : "" },
          {
            role: "user",
            content: `Previous output was invalid (${parsed.error}). Return ONLY a single valid json object matching the required schema.`,
          },
        ];
      }
      continue;
    }

    const diag = formatResponseDiagnostic({
      finishReason,
      usage,
      reasoningLen: typeof reasoningContent === "string" ? reasoningContent.length : 0,
      maxTokens: currentMaxTokens,
    });
    return {
      ok: false,
      error: redactSecrets(`Schema validation failed after retry: ${parsed.error}${diag ? ` (${diag})` : ""}`, apiKey),
    };
  }

  return { ok: false, error: "Exhausted API retry attempts" };
}

export async function runCiAiReview(diffContext, opts) {
  const apiKey = String(opts.apiKey ?? "").trim();
  if (!apiKey) {
    return {
      kind: "runner_error",
      ok: false,
      exitCode: 2,
      reason: "Missing DEEPSEEK_API_KEY (or AI_REVIEW_API_KEY)",
    };
  }

  const allChunks = Array.isArray(diffContext.chunks) && diffContext.chunks.length > 0
    ? diffContext.chunks
    : [{ index: 1, total: 1, packageKey: "all", files: [], filesSummary: diffContext.filesSummary ?? "", diffText: diffContext.diffText ?? "", bytes: Buffer.byteLength(diffContext.diffText ?? "", "utf8"), partIndex: 1, partCount: 1 }];
  const maxChunks = opts.maxChunks ?? DEFAULT_MAX_CHUNKS;
  const activeChunks = allChunks.slice(0, maxChunks);
  const cappedChunkCount = Math.max(0, allChunks.length - activeChunks.length);
  const seen = new Set();
  const findings = [];
  const summaries = [];
  const usages = [];
  const usedModels = [];
  const pushModel = (m) => {
    if (m && !usedModels.includes(m)) usedModels.push(m);
  };
  const invokeChunk = opts.invokeChunk ?? invokeOpenAiCompatibleChunk;
  const rawConcurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
  const workerCount = Math.max(1, Math.min(activeChunks.length, Number.isInteger(rawConcurrency) && rawConcurrency >= 1 ? rawConcurrency : DEFAULT_CONCURRENCY));
  const chunkResults = new Array(activeChunks.length);
  let nextIdx = 0;
  let aborted = false;

  const evaluateOneChunk = async (chunk) => {
    const messages = buildApiMessages(diffContext, chunk);
    let chunkModel = opts.model;
    let res = await invokeChunk({
      apiBase: opts.apiBase,
      apiKey,
      model: chunkModel,
      maxTokens: opts.maxTokens ?? resolveDefaultMaxTokens(opts.model),
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      retryDelayMs: opts.retryDelayMs,
      messages,
      fetchImpl: opts.fetchImpl,
    });
    if (
      !res.ok &&
      /^deepseek-reasoner$/i.test(opts.model) &&
      /model returned empty content.*finish_reason=length/i.test(String(res.error ?? ""))
    ) {
      chunkModel = "deepseek-chat";
      res = await invokeChunk({
        apiBase: opts.apiBase,
        apiKey,
        model: chunkModel,
        maxTokens: DEFAULT_MAX_TOKENS,
        timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        retryDelayMs: opts.retryDelayMs,
        messages,
        fetchImpl: opts.fetchImpl,
      });
    }
    return { chunk, chunkModel, res };
  };

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!aborted) {
        const idx = nextIdx;
        if (idx >= activeChunks.length) return;
        nextIdx += 1;
        const outcome = await evaluateOneChunk(activeChunks[idx]);
        chunkResults[idx] = outcome;
        if (!outcome.res.ok) aborted = true;
      }
    }),
  );

  const firstFailed = chunkResults.find((o) => o && !o.res.ok);
  if (firstFailed) {
    return {
      kind: "runner_error",
      ok: false,
      exitCode: 2,
      reason: redactSecrets(firstFailed.res.error, apiKey),
    };
  }
  for (const outcome of chunkResults) {
    if (!outcome) {
      return { kind: "runner_error", ok: false, exitCode: 2, reason: "Chunk review aborted before completion" };
    }
    const { chunk, chunkModel, res } = outcome;
    pushModel(chunkModel);
    if (res.summary) {
      summaries.push(allChunks.length > 1 ? `[chunk ${chunk.index}/${allChunks.length} ${chunk.packageKey}] ${res.summary}` : res.summary);
    }
    for (const f of res.findings ?? []) {
      const key = `${f.scope}|${f.severity}|${f.file}|${f.line ?? ""}|${f.category}|${f.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(f);
    }
    if (res.usage) usages.push(res.usage);
  }

  const changedFiles = Array.isArray(diffContext.allChangedFiles) && diffContext.allChangedFiles.length > 0
    ? new Set(diffContext.allChangedFiles)
    : diffContext.filesSummary
      ? extractChangedFilesFromSummary(diffContext.filesSummary)
      : null;
  const gated = applyAiReviewGate(findings, { changedFiles });

  return {
    kind: "reviewed",
    ok: gated.ok,
    exitCode: gated.exitCode,
    status: gated.status,
    summary: summaries.join(" | "),
    baseFindings: gated.findings,
    findings: gated.findings,
    blockers: gated.blockers,
    warnings: gated.warnings,
    arbitrations: [],
    rejectedArbitrations: [],
    meta: {
      model: usedModels.length > 0 ? usedModels.join("+") : opts.model,
      apiBase: opts.apiBase,
      chunkCount: allChunks.length,
      reviewedChunkCount: activeChunks.length,
      cappedChunkCount,
      truncatedBytes: Number(diffContext.truncatedBytes ?? 0),
      downgradedCount: gated.downgradedCount,
      outsideDiffFileCount: gated.outsideDiffFileCount,
      arbitratedBlockerCount: 0,
      usage: usages.length === 1 ? usages[0] : usages.length > 0 ? usages : null,
    },
  };
}

function tokenizeArbitrateBlock(blockText) {
  const fields = {};
  const errors = [];
  let i = 0;
  const len = blockText.length;

  while (i < len) {
    while (i < len && /\s/.test(blockText[i])) i += 1;
    if (i >= len) break;

    const eqIdx = blockText.indexOf("=", i);
    if (eqIdx < 0) {
      errors.push(`unexpected token "${blockText.slice(i).trim().slice(0, 40)}"`);
      break;
    }
    const rawKey = blockText.slice(i, eqIdx).trim();
    if (!/^[a-z_]+$/.test(rawKey) || /\s/.test(rawKey)) {
      errors.push(`invalid field syntax near "${rawKey.slice(0, 32)}"`);
      break;
    }
    if (!ARBITRATE_KNOWN_KEYS.has(rawKey)) {
      errors.push(`unknown field "${rawKey}"`);
    } else if (Object.prototype.hasOwnProperty.call(fields, rawKey)) {
      errors.push(`duplicate field "${rawKey}"`);
    }

    i = eqIdx + 1;
    let val = "";
    if (i < len && (blockText[i] === '"' || blockText[i] === "'")) {
      const quote = blockText[i];
      i += 1;
      let closed = false;
      while (i < len) {
        const ch = blockText[i];
        if (ch === "\\" && i + 1 < len) {
          val += blockText[i + 1];
          i += 2;
          continue;
        }
        if (ch === quote) {
          closed = true;
          i += 1;
          break;
        }
        val += ch;
        i += 1;
      }
      if (!closed) {
        errors.push(`unclosed quote in field "${rawKey}"`);
        break;
      }
    } else if (rawKey === "reason") {
      const nlIdx = blockText.indexOf("\n", i);
      if (nlIdx < 0) {
        val = blockText.slice(i).trim();
        i = len;
      } else {
        val = blockText.slice(i, nlIdx).trim();
        i = nlIdx + 1;
      }
    } else {
      const start = i;
      while (i < len && !/\s/.test(blockText[i])) i += 1;
      val = blockText.slice(start, i);
    }

    if (ARBITRATE_KNOWN_KEYS.has(rawKey) && !Object.prototype.hasOwnProperty.call(fields, rawKey)) {
      fields[rawKey] = val;
    }
  }

  return { fields, errors };
}

export function parseArbitrateDirectivesFromBody(body) {
  const directives = [];
  if (typeof body !== "string" || !body.includes("/wxtz-arbitrate")) return directives;

  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let inFence = false;
  let fenceToken = "";

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const trimmed = line.trim();
    const fenceMatch = /^(```+|~~~+)/.exec(trimmed);
    if (fenceMatch) {
      const tok = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceToken = tok;
      } else if (tok === fenceToken) {
        inFence = false;
        fenceToken = "";
      }
      continue;
    }
    if (inFence || trimmed.startsWith(">")) continue;

    const cmdMatch = /^\/wxtz-arbitrate(?:\s+(.*))?$/.exec(trimmed);
    if (!cmdMatch) continue;

    const chunkLines = [];
    if (cmdMatch[1] && cmdMatch[1].trim()) {
      chunkLines.push(cmdMatch[1].trim());
    }
    while (idx + 1 < lines.length) {
      const nextTrimmed = lines[idx + 1].trim();
      if (!nextTrimmed || nextTrimmed.startsWith("```") || nextTrimmed.startsWith("~~~") || nextTrimmed.startsWith(">")) {
        break;
      }
      if (/^\/wxtz-arbitrate(?:\s|$)/.test(nextTrimmed)) break;
      if (!/^(?:head_sha|finding_id|verdict|evidence_type|evidence_ref|reason)\s*=/.test(nextTrimmed)) break;
      chunkLines.push(nextTrimmed);
      idx += 1;
    }

    const { fields, errors } = tokenizeArbitrateBlock(chunkLines.join("\n"));
    directives.push({ fields, parseErrors: errors, lineNumber: idx + 1 });
  }
  return directives;
}

export function parseAndValidateEvidenceRef(rawRef) {
  const trimmed = String(rawRef ?? "").trim();
  if (!trimmed) {
    return { ok: false, error: "missing evidence_ref" };
  }
  const colonIdx = trimmed.indexOf(":");
  const pathPart = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
  const rangePart = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : "";

  if (
    !pathPart ||
    pathPart.startsWith("/") ||
    pathPart.startsWith("-") ||
    pathPart.includes(":") ||
    pathPart.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(pathPart)
  ) {
    return { ok: false, error: `unsafe evidence_ref path "${trimmed}"` };
  }
  const segments = pathPart.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === ".." || seg === ".git" || seg.startsWith("-"))) {
    return { ok: false, error: `invalid relative path in evidence_ref "${trimmed}"` };
  }

  let startLine = null;
  let endLine = null;
  if (colonIdx >= 0) {
    const rangeMatch = /^(\d+)(?:-(\d+))?$/.exec(rangePart);
    if (!rangeMatch) {
      return { ok: false, error: `invalid line range in evidence_ref "${trimmed}"` };
    }
    startLine = Number(rangeMatch[1]);
    endLine = rangeMatch[2] !== undefined ? Number(rangeMatch[2]) : null;
    if (!Number.isInteger(startLine) || startLine < 1 || (endLine !== null && (!Number.isInteger(endLine) || endLine < startLine))) {
      return { ok: false, error: `out-of-order or zero line range in evidence_ref "${trimmed}"` };
    }
  }

  const normalizedRef =
    startLine === null ? pathPart : endLine !== null ? `${pathPart}:${startLine}-${endLine}` : `${pathPart}:${startLine}`;
  return { ok: true, relPath: pathPart, startLine, endLine, normalizedRef };
}

export function verifyGitBlobAtCommit(rootDir, commitSha, relPath) {
  const cleanSha = String(commitSha ?? "").trim().toLowerCase();
  if (!FULL_HEX_SHA_RE.test(cleanSha)) return false;
  const refCheck = parseAndValidateEvidenceRef(relPath);
  if (!refCheck.ok || refCheck.startLine !== null) return false;
  const proc = spawnSync("git", ["-c", "core.quotepath=false", "cat-file", "-t", `${cleanSha}:${refCheck.relPath}`], {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return proc.status === 0 && String(proc.stdout ?? "").trim() === "blob";
}

export function evaluateOwnerArbitrationComments(comments, opts = {}) {
  const normalizedHead = String(opts.headSha ?? "").trim().toLowerCase();
  if (!FULL_HEX_SHA_RE.test(normalizedHead)) {
    return {
      ok: false,
      reason: `Invalid 40-char headSha for arbitration: ${String(opts.headSha)}`,
      headSha: normalizedHead,
      acceptedByFindingId: new Map(),
      accepted: [],
      rejected: [],
      staleCount: 0,
    };
  }

  const checkBlob =
    typeof opts.verifyBlobInCommit === "function"
      ? opts.verifyBlobInCommit
      : opts.rootDir
        ? (sha, relPath) => verifyGitBlobAtCommit(opts.rootDir, sha, relPath)
        : null;

  const orderedComments = [...(Array.isArray(comments) ? comments : [])]
    .filter((c) => c && typeof c.body === "string" && !c.body.includes(PR_COMMENT_MARKER))
    .sort((a, b) => Number(a?.id ?? 0) - Number(b?.id ?? 0));

  const acceptedByFindingId = new Map();
  const rejected = [];
  let staleCount = 0;

  for (const comment of orderedComments) {
    const directives = parseArbitrateDirectivesFromBody(comment.body);
    if (directives.length === 0) continue;

    const author = String(comment?.user?.login ?? "unknown");
    const assoc = String(comment?.author_association ?? "");
    const isBot = String(comment?.user?.type ?? "").toLowerCase() === "bot";

    for (const dir of directives) {
      const f = dir.fields;
      const rawFid = String(f.finding_id ?? "").trim();

      if (assoc !== "OWNER" || isBot) {
        rejected.push({
          findingId: rawFid || "(missing)",
          author,
          commentId: comment?.id ?? null,
          reason: `author_association must be OWNER (got ${assoc || "none"}${isBot ? ", bot" : ""})`,
        });
        continue;
      }

      if (dir.parseErrors.length > 0) {
        rejected.push({
          findingId: rawFid || "(missing)",
          author,
          commentId: comment?.id ?? null,
          reason: dir.parseErrors.join("; "),
        });
        continue;
      }

      const rawSha = String(f.head_sha ?? "").trim().toLowerCase();
      if (!FULL_HEX_SHA_RE.test(rawSha)) {
        rejected.push({
          findingId: rawFid || "(missing)",
          author,
          commentId: comment?.id ?? null,
          reason: `head_sha must be a full 40-char commit SHA (got "${String(f.head_sha ?? "")}")`,
        });
        continue;
      }
      if (rawSha !== normalizedHead) {
        staleCount += 1;
        rejected.push({
          findingId: rawFid || "(missing)",
          author,
          commentId: comment?.id ?? null,
          staleHead: true,
          reason: `head_sha ${rawSha.slice(0, 7)} does not match PR HEAD ${normalizedHead.slice(0, 7)}`,
        });
        continue;
      }

      if (!rawFid || rawFid.includes("*") || rawFid.includes(",") || !/^F-[0-9a-f]{8}$/i.test(rawFid)) {
        rejected.push({
          findingId: rawFid || "(missing)",
          author,
          commentId: comment?.id ?? null,
          reason: `finding_id must match exact single F-<8hex> without wildcards (got "${rawFid}")`,
        });
        continue;
      }
      const findingId = `F-${rawFid.slice(2).toLowerCase()}`;

      const verdictVal = String(f.verdict ?? "").trim();
      if (verdictVal !== "false_positive") {
        rejected.push({
          findingId,
          author,
          commentId: comment?.id ?? null,
          reason: `verdict must be false_positive (got "${verdictVal}")`,
        });
        continue;
      }

      const evidenceType = String(f.evidence_type ?? "").trim();
      if (!VALID_ARBITRATE_EVIDENCE_TYPES.has(evidenceType)) {
        rejected.push({
          findingId,
          author,
          commentId: comment?.id ?? null,
          reason: `evidence_type must be test|code_ref|invariant (got "${evidenceType}")`,
        });
        continue;
      }

      const refRes = parseAndValidateEvidenceRef(f.evidence_ref);
      if (!refRes.ok) {
        rejected.push({
          findingId,
          author,
          commentId: comment?.id ?? null,
          reason: refRes.error,
        });
        continue;
      }
      if (checkBlob && !checkBlob(normalizedHead, refRes.relPath)) {
        rejected.push({
          findingId,
          author,
          commentId: comment?.id ?? null,
          reason: `evidence_ref "${refRes.relPath}" does not exist as a file in commit ${normalizedHead.slice(0, 7)}`,
        });
        continue;
      }

      const reason = String(f.reason ?? "").trim();
      const nonWs = reason.replace(/\s+/g, "");
      if (nonWs.length < MIN_ARBITRATE_REASON_CHARS || new Set(nonWs).size < 4) {
        rejected.push({
          findingId,
          author,
          commentId: comment?.id ?? null,
          reason: `reason must contain at least ${MIN_ARBITRATE_REASON_CHARS} meaningful non-whitespace characters (got ${nonWs.length})`,
        });
        continue;
      }

      acceptedByFindingId.set(findingId, {
        findingId,
        headSha: normalizedHead,
        verdict: "false_positive",
        evidenceType,
        evidenceRef: refRes.normalizedRef,
        relPath: refRes.relPath,
        reason,
        author,
        commentId: comment?.id ?? null,
      });
    }
  }

  return {
    ok: true,
    headSha: normalizedHead,
    acceptedByFindingId,
    accepted: [...acceptedByFindingId.values()],
    rejected,
    staleCount,
  };
}

function ensureFindingsHaveIds(findings) {
  const used = new Set();
  return (findings ?? []).map((item) => {
    const next = { ...item };
    if (typeof next.findingId === "string" && FINDING_ID_RE.test(next.findingId) && !used.has(next.findingId)) {
      used.add(next.findingId);
      return next;
    }
    let occ = 1;
    let id = computeFindingId(next, occ);
    while (used.has(id)) {
      occ += 1;
      id = computeFindingId(next, occ);
    }
    used.add(id);
    next.findingId = id;
    return next;
  });
}

export function applyOwnerArbitrationsToVerdict(verdict, arbitrationEval) {
  if (!verdict || verdict.kind !== "reviewed") return verdict;
  const meta = verdict.meta ?? {};
  if ((meta.cappedChunkCount ?? 0) > 0 || (meta.truncatedBytes ?? 0) > 0) {
    return verdict;
  }

  const rawBase = Array.isArray(verdict.baseFindings) ? verdict.baseFindings : verdict.findings;
  const baseFindings = ensureFindingsHaveIds(rawBase).map((f) => {
    const clean = { ...f };
    if (clean.preArbitrationSeverity) {
      clean.severity = clean.preArbitrationSeverity;
      delete clean.preArbitrationSeverity;
    }
    delete clean.arbitrated;
    delete clean.arbitration;
    return clean;
  });

  const acceptedMap = arbitrationEval?.acceptedByFindingId ?? new Map();
  const matchedIds = new Set();
  const nextFindings = baseFindings.map((f) => {
    if (f.severity === "blocker" && acceptedMap.has(f.findingId)) {
      const arb = acceptedMap.get(f.findingId);
      matchedIds.add(f.findingId);
      return {
        ...f,
        severity: "arbitrated",
        preArbitrationSeverity: "blocker",
        arbitrated: true,
        arbitration: arb,
      };
    }
    return f;
  });

  const unmatchedRejected = [];
  for (const [fid, arb] of acceptedMap.entries()) {
    if (!matchedIds.has(fid)) {
      unmatchedRejected.push({
        findingId: fid,
        author: arb.author,
        commentId: arb.commentId,
        reason: `finding_id ${fid} does not match any active introduced blocker on this commit`,
      });
    }
  }

  const blockers = nextFindings.filter((f) => f.severity === "blocker");
  const warnings = nextFindings.filter((f) => f.severity === "warning");
  const arbitrations = nextFindings.filter((f) => f.arbitrated && f.arbitration).map((f) => f.arbitration);
  const rejectedArbitrations = [...(arbitrationEval?.rejected ?? []), ...unmatchedRejected];

  const status =
    blockers.length > 0
      ? "block"
      : arbitrations.length > 0
        ? "pass_with_arbitration"
        : warnings.length > 0
          ? "warn"
          : "pass";
  const ok = blockers.length === 0;
  const exitCode = ok ? 0 : 1;

  return {
    ...verdict,
    ok,
    exitCode,
    status,
    baseFindings,
    findings: nextFindings,
    blockers,
    warnings,
    arbitrations,
    rejectedArbitrations,
    meta: {
      ...meta,
      arbitratedBlockerCount: arbitrations.length,
    },
  };
}

export function computeReviewStateTokenSha256(token) {
  return crypto.createHash("sha256").update(String(token), "utf8").digest("hex");
}

export function timingSafeEqualHex(a, b) {
  const left = String(a ?? "").trim().toLowerCase();
  const right = String(b ?? "").trim().toLowerCase();
  if (!SHA256_HEX_RE.test(left) || !SHA256_HEX_RE.test(right)) return false;
  return crypto.timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

export function serializeReviewStateComment(stateObj) {
  const payload = { ...stateObj, schemaVersion: 2 };
  const token = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${PR_COMMENT_STATE_V2_PREFIX} ${token} -->`;
}

export function verifyEmbeddedStateMatchesVisibleBody(body, state) {
  if (typeof body !== "string" || !state || typeof state !== "object" || !Array.isArray(state.baseFindings)) {
    return false;
  }
  const metaMatch =
    /^- model=`([^`]+)` \| chunks=(\d+)\/(\d+) \| truncatedBytes=(\d+) \| blockers=(\d+) \| warnings=(\d+) \| downgraded=(\d+)(?: \| arbitratedBlockers=(\d+))?(?: \| commit=`([0-9a-f]{7,40})`)?$/m.exec(
      body,
    );
  if (!metaMatch) return false;

  const expectedModel = String(state.model ?? state.meta?.model ?? "");
  if (expectedModel && metaMatch[1] !== expectedModel) return false;
  if (Number(metaMatch[2]) !== Number(state.meta?.reviewedChunkCount ?? state.meta?.chunkCount ?? 1)) return false;
  if (Number(metaMatch[3]) !== Number(state.meta?.chunkCount ?? 1)) return false;
  if (Number(metaMatch[4]) !== Number(state.meta?.truncatedBytes ?? 0)) return false;
  if (Number(metaMatch[7]) !== Number(state.meta?.downgradedCount ?? 0)) return false;

  const stateHead = String(state.headSha ?? "").trim().toLowerCase();
  const visibleCommit = String(metaMatch[9] ?? "").trim().toLowerCase();
  if (stateHead && (!visibleCommit || !stateHead.startsWith(visibleCommit))) {
    return false;
  }

  const ensured = ensureFindingsHaveIds(state.baseFindings);
  const stateBlockerIds = ensured
    .filter((f) => (f.preArbitrationSeverity ?? f.severity) === "blocker")
    .map((f) => f.findingId.toLowerCase())
    .sort();
  const stateWarningCount = ensured.filter((f) => (f.preArbitrationSeverity ?? f.severity) === "warning").length;

  const visibleBlockers = Number(metaMatch[5]);
  const visibleWarnings = Number(metaMatch[6]);
  const visibleArbitrated = metaMatch[8] !== undefined ? Number(metaMatch[8]) : 0;
  if (visibleBlockers + visibleArbitrated !== stateBlockerIds.length) return false;
  if (visibleWarnings !== stateWarningCount) return false;

  const visibleBlockerIds = [
    ...body.matchAll(/^- \*\*\[(F-[0-9a-f]{8})\]\[(?:BLOCKER|ARBITRATED \(false_positive from BLOCKER\))\]\[/gim),
  ]
    .map((m) => m[1].toLowerCase())
    .sort();
  if (visibleBlockerIds.length !== stateBlockerIds.length) return false;
  return visibleBlockerIds.every((id, idx) => id === stateBlockerIds[idx]);
}

export function extractReviewStateEnvelopeFromCommentBody(body) {
  if (typeof body !== "string" || !body.includes(PR_COMMENT_STATE_V2_PREFIX)) return null;
  const match = /<!-- wxtz-ci-ai-review-state-v2:\s*([A-Za-z0-9_-]+)\s*-->/.exec(body);
  if (!match) return null;
  const token = match[1];
  try {
    const jsonText = Buffer.from(token, "base64url").toString("utf8");
    const parsed = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== 2 || !Array.isArray(parsed.baseFindings)) {
      return null;
    }
    if (!verifyEmbeddedStateMatchesVisibleBody(body, parsed)) {
      return null;
    }
    return {
      token,
      sha256: computeReviewStateTokenSha256(token),
      state: parsed,
    };
  } catch {
    return null;
  }
}

export function extractReviewStateDigestFromCommentBody(body) {
  const envelope = extractReviewStateEnvelopeFromCommentBody(body);
  return envelope ? envelope.sha256 : null;
}

export function extractReviewStateFromCommentBody(body, opts = {}) {
  const envelope = extractReviewStateEnvelopeFromCommentBody(body);
  if (!envelope) return null;
  if (opts.expectedStateSha256 !== undefined && opts.expectedStateSha256 !== null && opts.expectedStateSha256 !== "") {
    if (!timingSafeEqualHex(envelope.sha256, opts.expectedStateSha256)) {
      return null;
    }
  }
  return envelope.state;
}

export function isTrustedGithubActionsBotComment(c) {
  if (
    !c ||
    typeof c.body !== "string" ||
    !c.body.includes(PR_COMMENT_MARKER) ||
    c.user?.login !== GITHUB_ACTIONS_BOT_LOGIN ||
    c.user?.type !== "Bot"
  ) {
    return false;
  }
  if (c.user?.id !== undefined && c.user?.id !== null && Number(c.user.id) !== GITHUB_ACTIONS_BOT_USER_ID) {
    return false;
  }
  if (c.performed_via_github_app !== undefined) {
    const app = c.performed_via_github_app;
    if (!app || app.slug !== GITHUB_ACTIONS_APP_SLUG) return false;
    if (app.id !== undefined && app.id !== null && Number(app.id) !== GITHUB_ACTIONS_APP_ID) return false;
  }
  return true;
}

function pickLatestBotReviewComment(comments) {
  let chosen = null;
  for (const c of Array.isArray(comments) ? comments : []) {
    if (!isTrustedGithubActionsBotComment(c)) {
      continue;
    }
    if (!chosen || Number(c.id ?? 0) >= Number(chosen.id ?? -1)) {
      chosen = c;
    }
  }
  return chosen;
}

export function arbitrateExistingPrReview({
  comments,
  headSha,
  expectedStateSha256 = null,
  rootDir = null,
  verifyBlobInCommit = null,
}) {
  const normalizedHead = String(headSha ?? "").trim().toLowerCase();
  if (!FULL_HEX_SHA_RE.test(normalizedHead)) {
    return { ok: false, exitCode: 2, reason: `Invalid 40-char headSha: ${String(headSha)}`, commentBody: null };
  }
  const latestBot = pickLatestBotReviewComment(comments);
  if (!latestBot) {
    return {
      ok: false,
      exitCode: 1,
      reason: "No existing trusted github-actions[bot] AI PR review comment found on this PR",
      commentBody: null,
    };
  }
  const envelope = extractReviewStateEnvelopeFromCommentBody(latestBot.body);
  if (!envelope) {
    return {
      ok: false,
      exitCode: 1,
      reason: "Existing AI PR review comment has no valid embedded v2 review state matching visible findings",
      commentBody: null,
    };
  }
  if (expectedStateSha256 !== null && expectedStateSha256 !== undefined && expectedStateSha256 !== "") {
    if (!timingSafeEqualHex(envelope.sha256, expectedStateSha256)) {
      return {
        ok: false,
        exitCode: 1,
        reason: "Embedded review state digest does not match authenticated Check Run state digest",
        commentBody: null,
      };
    }
  }
  const state = envelope.state;
  const stateHead = String(state.headSha ?? "").trim().toLowerCase();
  if (!FULL_HEX_SHA_RE.test(stateHead) || stateHead !== normalizedHead) {
    return {
      ok: false,
      exitCode: 1,
      reason: `Existing AI PR review comment commit (${stateHead.slice(0, 7) || "unknown"}) is not an exact 40-char match for PR HEAD ${normalizedHead.slice(0, 7)}`,
      commentBody: null,
    };
  }
  const meta = state.meta ?? {};
  if ((meta.cappedChunkCount ?? 0) > 0 || (meta.truncatedBytes ?? 0) > 0) {
    return {
      ok: false,
      exitCode: 1,
      reason: "Cannot arbitrate an incomplete review with capped chunks or truncated diff bytes",
      commentBody: null,
    };
  }

  const baseFindings = ensureFindingsHaveIds(state.baseFindings);
  const baseBlockers = baseFindings.filter((f) => f.severity === "blocker");
  const baseWarnings = baseFindings.filter((f) => f.severity === "warning");
  const baseVerdict = {
    kind: "reviewed",
    ok: baseBlockers.length === 0,
    exitCode: baseBlockers.length === 0 ? 0 : 1,
    status: baseBlockers.length > 0 ? "block" : baseWarnings.length > 0 ? "warn" : "pass",
    summary: String(state.summary ?? ""),
    baseFindings,
    findings: baseFindings,
    blockers: baseBlockers,
    warnings: baseWarnings,
    arbitrations: [],
    rejectedArbitrations: [],
    meta: {
      model: state.model ?? meta.model ?? DEFAULT_API_MODEL,
      chunkCount: Number(meta.chunkCount ?? 1),
      reviewedChunkCount: Number(meta.reviewedChunkCount ?? meta.chunkCount ?? 1),
      cappedChunkCount: Number(meta.cappedChunkCount ?? 0),
      truncatedBytes: Number(meta.truncatedBytes ?? 0),
      downgradedCount: Number(meta.downgradedCount ?? 0),
      outsideDiffFileCount: Number(meta.outsideDiffFileCount ?? 0),
      arbitratedBlockerCount: 0,
    },
  };

  const arbEval = evaluateOwnerArbitrationComments(comments, {
    headSha: normalizedHead,
    rootDir,
    verifyBlobInCommit,
  });
  const updatedVerdict = applyOwnerArbitrationsToVerdict(baseVerdict, arbEval);
  const commentBody = formatPrReviewComment(updatedVerdict, {
    model: baseVerdict.meta.model,
    headSha: normalizedHead,
  });

  return {
    ok: updatedVerdict.ok,
    exitCode: updatedVerdict.exitCode,
    verdict: updatedVerdict,
    commentBody,
  };
}

function sanitizeTsvCell(raw) {
  return String(raw ?? "").replace(/[\t\r\n]+/g, " ").trim();
}

export function formatPrReviewComment(verdict, extraMeta = {}) {
  const model = extraMeta.model ?? verdict?.meta?.model ?? DEFAULT_API_MODEL;
  const rawHeadSha = String(extraMeta.headSha ?? "").trim();
  const commit = rawHeadSha.slice(0, 7);
  const commitPart = commit ? ` | commit=\`${commit}\`` : "";

  if (verdict.kind === "skipped") {
    return `${PR_COMMENT_MARKER}\n### AI PR Review — SKIPPED\n\nNo diff changes detected for model \`${model}\`${commitPart}.\n`;
  }
  if (verdict.kind === "runner_error") {
    return [
      PR_COMMENT_MARKER,
      "### AI PR Review — ERROR",
      "",
      `- model=\`${model}\`${commitPart}`,
      `- reason: ${redactSecrets(verdict.reason)}`,
      "",
      "> Automated AI review encountered an error; `npm run pr:merge` stays fail-closed until a clean review completes.",
      "",
    ].join("\n");
  }

  const meta = verdict.meta ?? {};
  const ensuredFindings = ensureFindingsHaveIds(verdict.findings ?? []);
  const rawBaseFindings = Array.isArray(verdict.baseFindings) ? ensureFindingsHaveIds(verdict.baseFindings) : ensuredFindings;
  const arbitrations = Array.isArray(verdict.arbitrations) ? verdict.arbitrations : [];
  const arbitratedCount = Number(meta.arbitratedBlockerCount ?? arbitrations.length);
  const arbitratedPart = arbitratedCount > 0 ? ` | arbitratedBlockers=${arbitratedCount}` : "";

  const lines = [
    PR_COMMENT_MARKER,
    `### AI PR Review — ${verdict.status.toUpperCase()}`,
    "",
    `- model=\`${model}\` | chunks=${meta.reviewedChunkCount ?? meta.chunkCount ?? 1}/${meta.chunkCount ?? 1} | truncatedBytes=${meta.truncatedBytes ?? 0} | blockers=${verdict.blockers.length} | warnings=${verdict.warnings.length} | downgraded=${meta.downgradedCount ?? 0}${arbitratedPart}${commitPart}`,
  ];
  if ((meta.cappedChunkCount ?? 0) > 0) {
    lines.push("", `> Note: ${meta.cappedChunkCount} chunk(s) exceeded \`--max-chunks\` cap and were not reviewed automatically.`);
  }
  if (verdict.summary) {
    lines.push("", `**Summary:** ${verdict.summary}`);
  }
  if (ensuredFindings.length === 0) {
    lines.push("", "No introduced defects or warnings found.");
  } else {
    lines.push("");
    for (const f of ensuredFindings) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      const sev = f.arbitrated
        ? "ARBITRATED (false_positive from BLOCKER)"
        : f.downgradeReason
          ? `WARNING (downgraded from BLOCKER: ${f.downgradeReason})`
          : f.severity.toUpperCase();
      const outside = f.outsideDiffFile ? " [outside-diff-file]" : "";
      lines.push(`- **[${f.findingId}][${sev}][${f.scope}][${f.category}]** \`${loc}\`${outside} — ${f.title}`);
      lines.push(`  - Detail: ${f.detail}`);
      lines.push(`  - Suggestion: ${f.suggestion}`);
    }
    const tsvRows = ["id\tfile\tseverity\tdecision\treviewer_model\tevidence"];
    ensuredFindings.forEach((f, idx) => {
      const id = f.findingId ?? `F${String(idx + 1).padStart(2, "0")}`;
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      const sevCol = f.preArbitrationSeverity ?? f.severity;
      const decision = f.arbitrated ? "false-positive" : f.severity === "blocker" ? "fix" : "defer";
      const evidence = f.arbitrated && f.arbitration
        ? `${f.arbitration.evidenceType}:${f.arbitration.evidenceRef} — ${f.arbitration.reason}`
        : f.downgradeReason
          ? `downgraded:${f.downgradeReason}; pending owner triage`
          : "pending triage";
      tsvRows.push([id, loc, sevCol, decision, model, evidence].map(sanitizeTsvCell).join("\t"));
    });
    lines.push("", "<details><summary>decisions.tsv skeleton</summary>", "", "```tsv", ...tsvRows, "```", "", "</details>");
  }

  if (arbitrations.length > 0) {
    lines.push("", "#### Owner Arbitrations");
    for (const arb of arbitrations) {
      lines.push(
        `- \`${arb.findingId}\` — by @${arb.author} (\`OWNER\`), \`${arb.evidenceType}\` \`${arb.evidenceRef}\`: ${arb.reason}`,
      );
    }
  }

  const activeRejections = (Array.isArray(verdict.rejectedArbitrations) ? verdict.rejectedArbitrations : []).filter(
    (r) => !r?.staleHead,
  );
  if (activeRejections.length > 0) {
    lines.push("", "#### Rejected Arbitration Directives");
    for (const rej of activeRejections) {
      lines.push(`- \`${rej.findingId}\` (@${rej.author}): ${rej.reason}`);
    }
  }

  const statePayload = {
    schemaVersion: 2,
    headSha: rawHeadSha,
    model,
    summary: verdict.summary ?? "",
    meta: {
      model,
      chunkCount: meta.chunkCount ?? 1,
      reviewedChunkCount: meta.reviewedChunkCount ?? meta.chunkCount ?? 1,
      cappedChunkCount: meta.cappedChunkCount ?? 0,
      truncatedBytes: meta.truncatedBytes ?? 0,
      downgradedCount: meta.downgradedCount ?? 0,
      outsideDiffFileCount: meta.outsideDiffFileCount ?? 0,
    },
    baseFindings: rawBaseFindings.map((f) => ({
      findingId: f.findingId,
      scope: f.scope,
      severity: f.preArbitrationSeverity ?? f.severity,
      ...(f.originalSeverity ? { originalSeverity: f.originalSeverity } : {}),
      ...(f.downgradeReason ? { downgradeReason: f.downgradeReason } : {}),
      ...(f.outsideDiffFile ? { outsideDiffFile: true } : {}),
      file: f.file,
      ...(f.line !== undefined ? { line: f.line } : {}),
      category: f.category,
      title: f.title,
      detail: f.detail,
      suggestion: f.suggestion,
    })),
  };
  lines.push("", serializeReviewStateComment(statePayload), "");
  return lines.join("\n");
}

function writeCommentFile(commentOutPath, content) {
  if (!commentOutPath) return;
  fs.mkdirSync(path.dirname(path.resolve(commentOutPath)), { recursive: true });
  fs.writeFileSync(commentOutPath, content, "utf8");
}

function printHelp() {
  console.log(`Usage: node scripts/ci-ai-review.mjs [options]

Options:
  --base <ref>             Diff base ref (<ref>...HEAD, or <base>...<head> with --head)
  --head <ref>             Diff head ref (commit-to-commit with --base; omits working tree)
  --model <name>           Model name (default: ${DEFAULT_API_MODEL}, or AI_REVIEW_API_MODEL)
  --api-base <url>         OpenAI-compatible base URL (default: ${DEFAULT_API_BASE}, or AI_REVIEW_API_BASE)
  --max-diff-bytes <n>     Max diff bytes per chunk (default: ${DEFAULT_MAX_DIFF_BYTES})
  --max-chunks <n>         Max chunks per run (default: ${DEFAULT_MAX_CHUNKS}, or AI_REVIEW_API_MAX_CHUNKS)
  --concurrency <n>        Max concurrent chunk requests (default: ${DEFAULT_CONCURRENCY}, or AI_REVIEW_API_CONCURRENCY)
  --max-tokens <n>         Max completion tokens (default: ${DEFAULT_REASONER_MAX_TOKENS} for reasoning models, ${DEFAULT_MAX_TOKENS} otherwise)
  --timeout-ms <n>         Per-request timeout ms (default: ${DEFAULT_TIMEOUT_MS})
  --comments-in <path>     Read existing PR issue comments JSON for Owner /wxtz-arbitrate evaluation
  --expected-state-sha256 <hex> Verify 64-char SHA-256 digest of embedded Bot review state against Check Run
  --arbitrate-only         Deterministically re-evaluate existing Bot comment without calling DeepSeek API
  --comment-out <path>     Write Markdown PR comment to file
  --advisory               Exit 0 on reviewed verdicts (even if blockers exist)
  --json                   Print JSON verdict to stdout
  -h, --help               Show this help message
`);
}

function readCommentsJsonFile(commentsInPath) {
  if (!commentsInPath || !fs.existsSync(commentsInPath)) return null;
  const parsed = JSON.parse(fs.readFileSync(commentsInPath, "utf8"));
  if (Array.isArray(parsed)) {
    return parsed.length > 0 && Array.isArray(parsed[0]) ? parsed.flat() : parsed;
  }
  return null;
}

async function main() {
  let opts;
  try {
    opts = parseCiReviewArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[ci-ai-review] ERROR — ${String(err)}`);
    process.exit(2);
  }
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const rootDir = resolveGitToplevel(process.cwd()) ?? process.cwd();
  const effectiveHeadSha = opts.head ?? process.env.PR_HEAD_SHA ?? "";

  if (opts.arbitrateOnly) {
    let comments;
    try {
      comments = readCommentsJsonFile(opts.commentsIn);
      if (!Array.isArray(comments)) {
        throw new Error(`Invalid comments JSON array in ${opts.commentsIn}`);
      }
    } catch (err) {
      console.error(`[ci-ai-review] ERROR — Failed to load --comments-in: ${String(err)}`);
      process.exit(2);
    }

    const arbRes = arbitrateExistingPrReview({
      comments,
      headSha: opts.head,
      expectedStateSha256: opts.expectedStateSha256,
      rootDir,
    });
    if (arbRes.commentBody) {
      writeCommentFile(opts.commentOut, arbRes.commentBody);
    }
    if (opts.json) {
      console.log(JSON.stringify(arbRes.verdict ?? { ok: false, reason: arbRes.reason }, null, 2));
    } else if (arbRes.verdict) {
      const v = arbRes.verdict;
      const msg = `[ci-ai-review] ${v.status.toUpperCase()} — ${v.blockers.length} blocker(s), ${v.warnings.length} warning(s), arbitrated=${v.meta.arbitratedBlockerCount ?? 0} (zero-API arbitration)`;
      if (arbRes.exitCode === 0) console.log(msg);
      else console.error(msg);
    } else {
      console.error(`[ci-ai-review] BLOCKED — ${arbRes.reason}`);
    }
    process.exit(arbRes.exitCode);
  }

  let diffContext;
  try {
    diffContext = collectDiffContext(rootDir, { base: opts.base, head: opts.head, maxDiffBytes: opts.maxDiffBytes });
  } catch (err) {
    const errVerdict = { kind: "runner_error", ok: false, exitCode: 2, reason: `Failed to collect git diff: ${String(err)}` };
    writeCommentFile(opts.commentOut, formatPrReviewComment(errVerdict, { model: opts.model, headSha: effectiveHeadSha }));
    console.error(`[ci-ai-review] ERROR — ${errVerdict.reason}`);
    process.exit(2);
  }

  if (!diffContext.hasChanges) {
    if (Array.isArray(diffContext.excludedFiles) && diffContext.excludedFiles.length > 0) {
      const excludedPass = {
        kind: "reviewed",
        ok: true,
        exitCode: 0,
        status: "pass",
        summary: `All changed files (${diffContext.excludedFiles.length}) are excluded lockfiles or synced generated artifacts.`,
        baseFindings: [],
        findings: [],
        blockers: [],
        warnings: [],
        arbitrations: [],
        rejectedArbitrations: [],
        meta: {
          model: opts.model,
          apiBase: opts.apiBase,
          chunkCount: 1,
          reviewedChunkCount: 1,
          cappedChunkCount: 0,
          truncatedBytes: 0,
          downgradedCount: 0,
          outsideDiffFileCount: 0,
          arbitratedBlockerCount: 0,
          usage: null,
        },
      };
      writeCommentFile(opts.commentOut, formatPrReviewComment(excludedPass, { model: opts.model, headSha: effectiveHeadSha }));
      console.log(
        opts.json
          ? JSON.stringify(excludedPass, null, 2)
          : `[ci-ai-review] PASS — ${excludedPass.summary}`,
      );
      process.exit(0);
    }
    const skipped = { kind: "skipped", ok: true, exitCode: 0, status: "skipped", summary: "No changes to review", findings: [] };
    writeCommentFile(opts.commentOut, formatPrReviewComment(skipped, { model: opts.model, headSha: effectiveHeadSha }));
    console.log(opts.json ? JSON.stringify(skipped, null, 2) : "[ci-ai-review] SKIPPED — No changes to review.");
    process.exit(0);
  }

  let verdict = await runCiAiReview(diffContext, opts);
  if (verdict.kind === "reviewed" && opts.commentsIn && FULL_HEX_SHA_RE.test(effectiveHeadSha)) {
    try {
      const existingComments = readCommentsJsonFile(opts.commentsIn);
      if (Array.isArray(existingComments)) {
        const arbEval = evaluateOwnerArbitrationComments(existingComments, {
          headSha: effectiveHeadSha,
          rootDir,
        });
        verdict = applyOwnerArbitrationsToVerdict(verdict, arbEval);
      }
    } catch (err) {
      console.warn(`[ci-ai-review] WARN — Failed to evaluate --comments-in during review: ${String(err)}`);
    }
  }

  const commentBody = formatPrReviewComment(verdict, { model: opts.model, headSha: effectiveHeadSha });
  writeCommentFile(opts.commentOut, commentBody);

  if (opts.json) {
    console.log(JSON.stringify(verdict, null, 2));
  } else {
    const out = verdict.kind === "runner_error"
      ? `[ci-ai-review] ERROR — ${verdict.reason}`
      : `[ci-ai-review] ${verdict.status.toUpperCase()} — ${verdict.blockers.length} blocker(s), ${verdict.warnings.length} warning(s), arbitrated=${verdict.meta.arbitratedBlockerCount ?? 0}, downgraded=${verdict.meta.downgradedCount} (model=${verdict.meta.model}, chunks=${verdict.meta.reviewedChunkCount}/${verdict.meta.chunkCount})`;
    if (verdict.exitCode === 0 || opts.advisory && verdict.kind === "reviewed") console.log(out);
    else console.error(out);
  }

  if (opts.advisory && verdict.kind === "reviewed") {
    process.exit(0);
  }
  process.exit(verdict.exitCode);
}

if (isMainModule(import.meta.url)) {
  void main();
}
