#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_MAX_DIFF_BYTES,
  buildReviewPrompt,
  collectDiffContext,
} from "./ai-review.mjs";
import {
  applyAiReviewGate,
  extractChangedFilesFromSummary,
  validateGateFinding,
} from "./ai-review-gate.mjs";
import { isMainModule, resolveGitToplevel } from "./verify-receipt.mjs";

export const PR_COMMENT_MARKER = "<!-- wxtz-ci-ai-review -->";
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
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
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

  const changedFiles = diffContext.filesSummary ? extractChangedFilesFromSummary(diffContext.filesSummary) : null;
  const gated = applyAiReviewGate(findings, { changedFiles });

  return {
    kind: "reviewed",
    ok: gated.ok,
    exitCode: gated.exitCode,
    status: gated.status,
    summary: summaries.join(" | "),
    findings: gated.findings,
    blockers: gated.blockers,
    warnings: gated.warnings,
    meta: {
      model: usedModels.length > 0 ? usedModels.join("+") : opts.model,
      apiBase: opts.apiBase,
      chunkCount: allChunks.length,
      reviewedChunkCount: activeChunks.length,
      cappedChunkCount,
      truncatedBytes: Number(diffContext.truncatedBytes ?? 0),
      downgradedCount: gated.downgradedCount,
      outsideDiffFileCount: gated.outsideDiffFileCount,
      usage: usages.length === 1 ? usages[0] : usages.length > 0 ? usages : null,
    },
  };
}

function sanitizeTsvCell(raw) {
  return String(raw ?? "").replace(/[\t\r\n]+/g, " ").trim();
}

export function formatPrReviewComment(verdict, extraMeta = {}) {
  const model = extraMeta.model ?? verdict?.meta?.model ?? DEFAULT_API_MODEL;
  const commit = String(extraMeta.headSha ?? "").slice(0, 7);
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
      "> Advisory workflow error; CI merge gates in `verify.yml` remain unaffected.",
      "",
    ].join("\n");
  }

  const meta = verdict.meta ?? {};
  const lines = [
    PR_COMMENT_MARKER,
    `### AI PR Review — ${verdict.status.toUpperCase()}`,
    "",
    `- model=\`${model}\` | chunks=${meta.reviewedChunkCount ?? meta.chunkCount ?? 1}/${meta.chunkCount ?? 1} | truncatedBytes=${meta.truncatedBytes ?? 0} | blockers=${verdict.blockers.length} | warnings=${verdict.warnings.length} | downgraded=${meta.downgradedCount ?? 0}${commitPart}`,
  ];
  if ((meta.cappedChunkCount ?? 0) > 0) {
    lines.push("", `> Note: ${meta.cappedChunkCount} chunk(s) exceeded \`--max-chunks\` cap and were not reviewed automatically.`);
  }
  if (verdict.summary) {
    lines.push("", `**Summary:** ${verdict.summary}`);
  }
  if (verdict.findings.length === 0) {
    lines.push("", "No introduced defects or warnings found.");
  } else {
    lines.push("");
    for (const f of verdict.findings) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      const sev = f.downgradeReason ? `WARNING (downgraded from BLOCKER: ${f.downgradeReason})` : f.severity.toUpperCase();
      const outside = f.outsideDiffFile ? " [outside-diff-file]" : "";
      lines.push(`- **[${sev}][${f.scope}][${f.category}]** \`${loc}\`${outside} — ${f.title}`);
      lines.push(`  - Detail: ${f.detail}`);
      lines.push(`  - Suggestion: ${f.suggestion}`);
    }
    const tsvRows = ["id\tfile\tseverity\tdecision\treviewer_model\tevidence"];
    verdict.findings.forEach((f, idx) => {
      const id = `F${String(idx + 1).padStart(2, "0")}`;
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      const decision = f.severity === "blocker" ? "fix" : "defer";
      const evidence = f.downgradeReason ? `downgraded:${f.downgradeReason}; pending owner triage` : "pending triage";
      tsvRows.push([id, loc, f.severity, decision, model, evidence].map(sanitizeTsvCell).join("\t"));
    });
    lines.push("", "<details><summary>decisions.tsv skeleton</summary>", "", "```tsv", ...tsvRows, "```", "", "</details>");
  }
  lines.push("");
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
  --comment-out <path>     Write Markdown PR comment to file
  --advisory               Exit 0 on reviewed verdicts (even if blockers exist)
  --json                   Print JSON verdict to stdout
  -h, --help               Show this help message
`);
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
  let diffContext;
  try {
    diffContext = collectDiffContext(rootDir, { base: opts.base, head: opts.head, maxDiffBytes: opts.maxDiffBytes });
  } catch (err) {
    const errVerdict = { kind: "runner_error", ok: false, exitCode: 2, reason: `Failed to collect git diff: ${String(err)}` };
    writeCommentFile(opts.commentOut, formatPrReviewComment(errVerdict, { model: opts.model, headSha: process.env.PR_HEAD_SHA }));
    console.error(`[ci-ai-review] ERROR — ${errVerdict.reason}`);
    process.exit(2);
  }

  if (!diffContext.hasChanges) {
    const skipped = { kind: "skipped", ok: true, exitCode: 0, status: "skipped", summary: "No changes to review", findings: [] };
    writeCommentFile(opts.commentOut, formatPrReviewComment(skipped, { model: opts.model, headSha: process.env.PR_HEAD_SHA }));
    console.log(opts.json ? JSON.stringify(skipped, null, 2) : "[ci-ai-review] SKIPPED — No changes to review.");
    process.exit(0);
  }

  const verdict = await runCiAiReview(diffContext, opts);
  const commentBody = formatPrReviewComment(verdict, { model: opts.model, headSha: process.env.PR_HEAD_SHA });
  writeCommentFile(opts.commentOut, commentBody);

  if (opts.json) {
    console.log(JSON.stringify(verdict, null, 2));
  } else {
    const out = verdict.kind === "runner_error"
      ? `[ci-ai-review] ERROR — ${verdict.reason}`
      : `[ci-ai-review] ${verdict.status.toUpperCase()} — ${verdict.blockers.length} blocker(s), ${verdict.warnings.length} warning(s), downgraded=${verdict.meta.downgradedCount} (model=${verdict.meta.model}, chunks=${verdict.meta.reviewedChunkCount}/${verdict.meta.chunkCount})`;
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
