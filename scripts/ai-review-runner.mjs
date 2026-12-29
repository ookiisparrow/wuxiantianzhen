import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { applyAiReviewGate, validateGateFinding } from "./ai-review-gate.mjs";

export const VALID_REVIEW_RUNNERS = Object.freeze(["auto", "agy", "claude"]);
const VALID_RUNNER_SET = new Set(VALID_REVIEW_RUNNERS);

const CLAUDE_VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const AGY_CLAUDE_MODEL_MAP = new Map([
  ["claude-sonnet-5-5", "sonnet"],
  ["claude-opus-5-5", "opus"],
]);
const ALLOWED_CLAUDE_CLI_MODEL_RE = /^(?:claude-[a-z0-9._-]+|sonnet|opus|haiku|fable)$/i;
const GENUINE_CLAUDE_REPORTED_MODEL_RE = /^(?:claude-[a-z0-9._-]+|sonnet|opus)$/i;
const CLAUDE_AUTH_ERROR_RE =
  /not logged in|please run.*login|authentication_error|oauth|setup-token|expired.*token|invalid api key|\bhttp 401\b|\bstatus(?:\s+code)?\s*[:=]?\s*401\b|unauthorized/i;

export function makeRunnerError(reason, stderr = "") {
  return {
    kind: "runner_error",
    ok: false,
    exitCode: 2,
    reason,
    stderr: String(stderr ?? ""),
  };
}

export function parseRunnerMode(raw) {
  const cleaned = String(raw ?? "").trim().toLowerCase();
  if (!cleaned) return "auto";
  if (!VALID_RUNNER_SET.has(cleaned)) {
    throw new Error(`Invalid --runner value: ${String(raw)} (expected auto, agy, or claude)`);
  }
  return cleaned;
}

export function parseDurationMs(raw, fallbackMs = 180_000) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  const text = String(raw ?? "").trim().toLowerCase();
  if (!text) return fallbackMs;
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/.exec(text);
  if (!match) return fallbackMs;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return fallbackMs;
  const unit = match[2];
  const multiplier = unit === "ms" ? 1 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 1_000;
  return Math.max(1_000, Math.round(value * multiplier));
}

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch (_err) {
    return false;
  }
}

const WIN32_SHELL_SHIM_RE = /\.(?:cmd|bat)$/i;

export function isExecutableCommand(binPath, env = process.env, platform = process.platform) {
  const raw = String(binPath ?? "").trim();
  if (!raw) return false;
  if (platform === "win32" && WIN32_SHELL_SHIM_RE.test(raw)) {
    return false;
  }
  if (raw.includes("/") || raw.includes("\\")) {
    return isExecutableFile(raw);
  }
  const pathVar = String(platform === "win32" ? (env?.PATH ?? env?.Path ?? "") : (env?.PATH ?? ""));
  const delimiter = platform === "win32" ? ";" : ":";
  const dirs = pathVar.split(delimiter).filter(Boolean);
  const exts = platform === "win32" ? ["", ".exe"] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      if (isExecutableFile(path.join(dir, `${raw}${ext}`))) {
        return true;
      }
    }
  }
  return false;
}

export function resolveActiveRunner({
  runner = "auto",
  agyBin = "agy",
  claudeBin = "claude",
  explicitAgyBin = false,
  explicitClaudeBin = false,
  env = process.env,
  commandExists = isExecutableCommand,
} = {}) {
  const mode = parseRunnerMode(runner);
  if (mode === "agy") return { runner: "agy", bin: agyBin };
  if (mode === "claude") return { runner: "claude", bin: claudeBin };

  if (explicitAgyBin && !explicitClaudeBin) return { runner: "agy", bin: agyBin };
  if (explicitClaudeBin && !explicitAgyBin) return { runner: "claude", bin: claudeBin };

  if (commandExists(agyBin, env)) {
    return { runner: "agy", bin: agyBin };
  }
  if (commandExists(claudeBin, env)) {
    return { runner: "claude", bin: claudeBin };
  }
  return {
    runner: "none",
    bin: null,
    reason: `No supported AI review runner found (tried "${agyBin}" and "${claudeBin}"). Install @anthropic-ai/claude-code (with CLAUDE_CODE_OAUTH_TOKEN from \`claude setup-token\`) or agy CLI.`,
  };
}

export function mapModelForClaudeCli(modelArg) {
  if (modelArg === null || modelArg === undefined) {
    return { ok: true, model: null };
  }
  const trimmed = String(modelArg).trim();
  if (!trimmed || trimmed.toLowerCase() === "default" || trimmed.toLowerCase() === "auto") {
    return { ok: true, model: null };
  }
  const lower = trimmed.toLowerCase();
  if (AGY_CLAUDE_MODEL_MAP.has(lower)) {
    return { ok: true, model: AGY_CLAUDE_MODEL_MAP.get(lower) };
  }
  if (!ALLOWED_CLAUDE_CLI_MODEL_RE.test(trimmed)) {
    return {
      ok: false,
      model: null,
      reason: `invalid model selection: Claude CLI runner only supports Anthropic Claude models (got "${trimmed}")`,
    };
  }
  return { ok: true, model: trimmed };
}

export function buildClaudeChildEnv(env = process.env) {
  const childEnv = { ...env };
  const allowApiKey = String(env?.AI_REVIEW_CLAUDE_ALLOW_API_KEY ?? "").trim() === "1";
  if (!allowApiKey) {
    delete childEnv.ANTHROPIC_API_KEY;
    delete childEnv.ANTHROPIC_AUTH_TOKEN;
    delete childEnv.ANTHROPIC_BASE_URL;
  }
  return childEnv;
}

export function buildClaudeCliArgs({ schemaText, modelArg = null, effort = null } = {}) {
  const mapped = mapModelForClaudeCli(modelArg);
  if (!mapped.ok) {
    return { ok: false, args: [], reason: mapped.reason, mappedModel: null };
  }
  const args = [
    "-p",
    "--safe-mode",
    "--disable-slash-commands",
    "--tools",
    "",
    "--no-session-persistence",
    "--permission-mode",
    "dontAsk",
    "--output-format",
    "json",
    "--json-schema",
    schemaText,
  ];
  if (mapped.model) {
    args.push("--model", mapped.model);
  }
  const cleanEffort = String(effort ?? "").trim().toLowerCase();
  if (cleanEffort && CLAUDE_VALID_EFFORTS.has(cleanEffort)) {
    args.push("--effort", cleanEffort);
  }
  return { ok: true, args, reason: null, mappedModel: mapped.model };
}

function extractEnvelopeError(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed.startsWith("{")) return "";
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed?.error === "string" && parsed.error.trim()) return parsed.error.trim();
    if (parsed?.is_error === true && typeof parsed?.result === "string" && parsed.result.trim()) {
      return parsed.result.trim();
    }
    return "";
  } catch (_err) {
    return "";
  }
}

function mergeErrorText(stderr, envelopeError) {
  const base = String(stderr ?? "").trim();
  const extra = String(envelopeError ?? "").trim();
  if (!extra) return String(stderr ?? "");
  if (!base) return extra;
  return base.includes(extra) ? String(stderr ?? "") : `${base}\n${extra}`;
}

function extractUsageTokens(entry) {
  if (!entry || typeof entry !== "object") return 0;
  const fields = ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"];
  let total = 0;
  for (const key of fields) {
    const num = Number(entry[key] ?? 0);
    if (Number.isFinite(num) && num > 0) total += num;
  }
  return total;
}

export function extractClaudeModelFromEnvelope(envelope) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return null;
  if (envelope.modelUsage && typeof envelope.modelUsage === "object" && !Array.isArray(envelope.modelUsage)) {
    const entries = Object.entries(envelope.modelUsage).filter(([name]) => typeof name === "string" && name.trim().length > 0);
    if (entries.length > 0) {
      const nonZero = entries.filter(([, stats]) => extractUsageTokens(stats) > 0);
      const chosen = nonZero.length > 0 ? nonZero : entries;
      const names = [...new Set(chosen.map(([name]) => name.trim()))];
      if (names.length > 0) return names.join("+");
    }
  }
  if (typeof envelope.model === "string" && envelope.model.trim().length > 0) {
    return envelope.model.trim();
  }
  return null;
}

function finalizeReviewedPayload(payload, { stderr, durationSeconds, usage, model, modelAuthoritative = false }) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return makeRunnerError("structured_output must be an object", stderr);
  }
  if (typeof payload.summary !== "string") {
    return makeRunnerError("structured_output.summary must be a string", stderr);
  }
  if (!Array.isArray(payload.findings)) {
    return makeRunnerError("structured_output.findings must be an array", stderr);
  }

  const validatedFindings = [];
  for (let i = 0; i < payload.findings.length; i += 1) {
    const check = validateGateFinding(payload.findings[i], i);
    if (!check.ok) {
      return makeRunnerError(`Invalid structured_output schema: ${check.error}`, stderr);
    }
    validatedFindings.push(check.finding);
  }

  const gated = applyAiReviewGate(validatedFindings);
  return {
    kind: "reviewed",
    ok: gated.ok,
    exitCode: gated.exitCode,
    status: gated.status,
    summary: payload.summary,
    findings: gated.findings,
    blockers: gated.blockers,
    warnings: gated.warnings,
    meta: {
      durationSeconds,
      usage,
      model,
      ...(modelAuthoritative ? { modelAuthoritative: true } : {}),
      downgradedCount: gated.downgradedCount,
    },
  };
}

export function evaluateAgyReviewOutput(raw) {
  const exitCode = Number(raw?.exitCode ?? 1);
  const stdout = String(raw?.stdout ?? "");
  const stderr = String(raw?.stderr ?? "");

  if (exitCode !== 0) {
    return makeRunnerError(`agy exited with non-zero status ${exitCode}`, mergeErrorText(stderr, extractEnvelopeError(stdout)));
  }

  const trimmed = stdout.trim();
  if (!trimmed) {
    return makeRunnerError("agy produced empty stdout", stderr);
  }

  let envelope;
  try {
    envelope = JSON.parse(trimmed);
  } catch (err) {
    return makeRunnerError(`Failed to parse agy JSON envelope: ${String(err)}`, stderr);
  }

  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    return makeRunnerError("agy JSON envelope must be an object", stderr);
  }
  if (envelope.status !== "SUCCESS") {
    return makeRunnerError(
      `agy envelope status was not SUCCESS (got ${String(envelope.status)})`,
      mergeErrorText(stderr, typeof envelope.error === "string" ? envelope.error : ""),
    );
  }

  let payload = envelope.structured_output;
  if (payload === undefined || payload === null) {
    if (typeof envelope.response === "string" && envelope.response.trim().length > 0) {
      try {
        payload = JSON.parse(envelope.response.trim());
      } catch (err) {
        return makeRunnerError(`Missing structured_output and failed to parse response JSON: ${String(err)}`, stderr);
      }
    } else {
      return makeRunnerError("Missing structured_output in agy envelope", stderr);
    }
  }

  return finalizeReviewedPayload(payload, {
    stderr,
    durationSeconds:
      typeof envelope.duration_seconds === "number" && Number.isFinite(envelope.duration_seconds)
        ? envelope.duration_seconds
        : null,
    usage: envelope.usage ?? null,
    model: typeof envelope.model === "string" && envelope.model.trim().length > 0 ? envelope.model.trim() : null,
  });
}

export function evaluateClaudeReviewOutput(raw) {
  const exitCode = Number(raw?.exitCode ?? 1);
  const stdout = String(raw?.stdout ?? "");
  const stderr = String(raw?.stderr ?? "");

  if (raw?.timedOut) {
    return makeRunnerError(`claude timed out after ${String(raw.timeoutLabel ?? "timeout")}`, stderr);
  }

  if (exitCode !== 0) {
    const mergedErr = mergeErrorText(stderr, extractEnvelopeError(stdout));
    const authHint = CLAUDE_AUTH_ERROR_RE.test(mergedErr)
      ? " (Claude subscription OAuth missing/expired — run `claude setup-token` on a browser device and set CLAUDE_CODE_OAUTH_TOKEN)"
      : "";
    return makeRunnerError(`claude exited with non-zero status ${exitCode}${authHint}`, mergedErr);
  }

  const trimmed = stdout.trim();
  if (!trimmed) {
    return makeRunnerError("claude produced empty stdout", stderr);
  }

  let envelope;
  try {
    envelope = JSON.parse(trimmed);
  } catch (err) {
    return makeRunnerError(`Failed to parse claude JSON envelope: ${String(err)}`, stderr);
  }

  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    return makeRunnerError("claude JSON envelope must be an object", stderr);
  }
  if (envelope.is_error === true) {
    const detail = mergeErrorText(stderr, typeof envelope.result === "string" ? envelope.result : typeof envelope.error === "string" ? envelope.error : "");
    const authHint = CLAUDE_AUTH_ERROR_RE.test(detail)
      ? " (Claude subscription OAuth missing/expired — set CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`)"
      : "";
    return makeRunnerError(`claude returned is_error=true${authHint}`, detail);
  }
  if (typeof envelope.subtype === "string" && envelope.subtype !== "success") {
    const detail = mergeErrorText(stderr, typeof envelope.result === "string" ? envelope.result : "");
    return makeRunnerError(`claude envelope subtype was not success (got ${envelope.subtype})`, detail);
  }

  let payload = envelope.structured_output;
  if (payload === undefined || payload === null) {
    if (typeof envelope.result === "string" && envelope.result.trim().length > 0) {
      try {
        payload = JSON.parse(envelope.result.trim());
      } catch (err) {
        return makeRunnerError(`Missing structured_output and failed to parse claude result JSON: ${String(err)}`, stderr);
      }
    } else {
      return makeRunnerError("Missing structured_output in claude envelope", stderr);
    }
  }

  const reportedModel = extractClaudeModelFromEnvelope(envelope);
  if (reportedModel !== null) {
    const tokens = reportedModel
      .split("+")
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0 || !tokens.every((t) => GENUINE_CLAUDE_REPORTED_MODEL_RE.test(t))) {
      return makeRunnerError(
        `claude runner reported non-Claude model "${reportedModel}" (fail-closed)`,
        stderr,
      );
    }
  }

  const durationSeconds =
    typeof envelope.duration_ms === "number" && Number.isFinite(envelope.duration_ms)
      ? envelope.duration_ms / 1000
      : typeof envelope.duration_seconds === "number" && Number.isFinite(envelope.duration_seconds)
        ? envelope.duration_seconds
        : null;

  return finalizeReviewedPayload(payload, {
    stderr,
    durationSeconds,
    usage: envelope.usage ?? envelope.modelUsage ?? null,
    model: reportedModel,
    modelAuthoritative: reportedModel !== null,
  });
}

export function invokeAgyReviewChunk({
  agyBin,
  rootDir,
  absSchemaPath,
  timeout,
  modelArg,
  effort,
  prompt,
}) {
  const agyArgs = [
    "--sandbox",
    "--disable-slash-commands",
    "--output-format",
    "json",
    "--json-schema",
    absSchemaPath,
    "--print-timeout",
    timeout,
  ];
  if (modelArg) agyArgs.push("--model", modelArg);
  if (effort) agyArgs.push("--effort", effort);
  agyArgs.push("-p", prompt);

  const proc = spawnSync(agyBin, agyArgs, {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

  return proc.error
    ? makeRunnerError(`Failed to spawn ${agyBin}: ${proc.error.message}`, "")
    : evaluateAgyReviewOutput({
        exitCode: proc.status ?? 1,
        stdout: proc.stdout ?? "",
        stderr: proc.stderr ?? "",
      });
}

export function invokeClaudeReviewChunk({
  claudeBin,
  rootDir,
  absSchemaPath,
  timeout,
  modelArg,
  effort,
  prompt,
  env = process.env,
}) {
  let schemaText;
  try {
    const raw = fs.readFileSync(absSchemaPath, "utf8");
    schemaText = JSON.stringify(JSON.parse(raw));
  } catch (err) {
    return makeRunnerError(`Failed to read AI review JSON schema at ${absSchemaPath}: ${String(err)}`, "");
  }

  const built = buildClaudeCliArgs({ schemaText, modelArg, effort });
  if (!built.ok) {
    return makeRunnerError(built.reason, "");
  }

  const timeoutMs = parseDurationMs(timeout);
  const proc = spawnSync(claudeBin, built.args, {
    cwd: rootDir,
    env: buildClaudeChildEnv(env),
    input: prompt,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });

  if (proc.error) {
    if (proc.error.code === "ETIMEDOUT") {
      return evaluateClaudeReviewOutput({
        timedOut: true,
        timeoutLabel: timeout,
        stderr: proc.stderr ?? "",
      });
    }
    return makeRunnerError(`Failed to spawn ${claudeBin}: ${proc.error.message}`, "");
  }

  return evaluateClaudeReviewOutput({
    exitCode: proc.status ?? 1,
    stdout: proc.stdout ?? "",
    stderr: proc.stderr ?? "",
  });
}
