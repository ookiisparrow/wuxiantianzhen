#!/usr/bin/env node
/**
 * Thin Antigravity PreToolUse guard complementing `.githooks/pre-commit` and `.githooks/pre-push`.
 *
 * The actual staged-tree / push-tree verification happens inside Git's own hooks
 * (zero shell-syntax bypasses, zero TOCTOU, zero partial-staging gaps).
 * This hook only prevents bypassing those Git hooks (`--no-verify`, `-n`,
 * `core.hooksPath` overrides) and ensures `core.hooksPath=.githooks` is active
 * before any commit or push targeting a guarded repository.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isMainModule, resolveGitToplevel } from "../verify-receipt.mjs";

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_WRAPPERS = new Set(["env", "command", "builtin", "nohup", "time", "sudo"]);
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--exec-path",
  "--config-env",
]);
const COMMIT_VALUE_FLAGS = new Set([
  "-m",
  "--message",
  "-F",
  "--file",
  "-C",
  "--reuse-message",
  "-c",
  "--reedit-message",
  "--author",
  "--date",
  "--cleanup",
  "--fixup",
  "--squash",
  "-t",
  "--template",
  "--pathspec-from-file",
]);
const READONLY_COMMIT_FLAGS = new Set(["--help", "-h", "--dry-run", "--short", "--porcelain"]);

function stripHeredocs(commandLine) {
  const lines = commandLine.split(/\r?\n/);
  const out = [];
  let activeDelimiter = null;
  let stripTabs = false;

  for (const line of lines) {
    if (activeDelimiter !== null) {
      const candidate = stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === activeDelimiter) {
        activeDelimiter = null;
        stripTabs = false;
      }
      continue;
    }

    out.push(line);
    const match = line.match(/<<(-?)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_.-]+))/);
    if (match) {
      stripTabs = match[1] === "-";
      activeDelimiter = match[2] ?? match[3] ?? match[4] ?? null;
    }
  }

  return out.join("\n");
}

function splitCommandSegments(commandLine) {
  const cleaned = stripHeredocs(commandLine);
  const segments = [];
  let currentSegment = [];
  let currentToken = "";
  let inToken = false;
  let quote = null;

  const pushToken = () => {
    if (inToken) {
      currentSegment.push(currentToken);
      currentToken = "";
      inToken = false;
    }
  };

  const pushSegment = () => {
    pushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        currentToken += ch;
        inToken = true;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < cleaned.length) {
        const next = cleaned[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
          if (next !== "\n") currentToken += next;
          i += 1;
        } else {
          currentToken += ch;
        }
        inToken = true;
      } else {
        currentToken += ch;
        inToken = true;
      }
      continue;
    }

    if (ch === "#" && !inToken) {
      while (i < cleaned.length && cleaned[i] !== "\n") i += 1;
      pushSegment();
      continue;
    }

    if (ch === "\\" && i + 1 < cleaned.length) {
      const next = cleaned[i + 1];
      if (next !== "\n") {
        currentToken += next;
        inToken = true;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if ((ch === "&" && cleaned[i + 1] === "&") || (ch === "|" && cleaned[i + 1] === "|")) {
      pushSegment();
      i += 1;
      continue;
    }

    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      pushSegment();
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\r") {
      pushToken();
      continue;
    }

    currentToken += ch;
    inToken = true;
  }

  pushSegment();
  return segments;
}

function expandNestedShellSegments(segments, depth = 0) {
  if (depth >= 2) return segments;
  const expanded = [];
  for (const seg of segments) {
    expanded.push(seg);
    let idx = 0;
    while (idx < seg.length && ENV_ASSIGN_RE.test(seg[idx])) idx += 1;
    while (idx < seg.length && SHELL_WRAPPERS.has(path.basename(seg[idx]).toLowerCase())) {
      idx += 1;
      while (idx < seg.length && (seg[idx].startsWith("-") || ENV_ASSIGN_RE.test(seg[idx]))) idx += 1;
    }
    const exe = seg[idx] ? path.basename(seg[idx]).toLowerCase() : "";
    if (exe === "sh" || exe === "bash" || exe === "zsh") {
      for (let i = idx + 1; i < seg.length - 1; i += 1) {
        if (seg[i] === "-c" || /^-[a-z]*c[a-z]*$/.test(seg[i])) {
          const inner = expandNestedShellSegments(splitCommandSegments(seg[i + 1]), depth + 1);
          expanded.push(...inner);
          break;
        }
      }
    }
  }
  return expanded;
}

function isRedirectionToken(tok) {
  return /^(?:\d*>>?|\d*<&|\d*>&|\d*<)/.test(tok);
}

function parseGitSegment(tokens) {
  const envMap = new Map();
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (ENV_ASSIGN_RE.test(tok)) {
      const eq = tok.indexOf("=");
      envMap.set(tok.slice(0, eq), tok.slice(eq + 1));
      idx += 1;
      continue;
    }
    if (isRedirectionToken(tok)) {
      idx += /^(\d*>>?|\d*<)$/.test(tok) ? 2 : 1;
      continue;
    }
    const base = path.basename(tok).toLowerCase();
    if (SHELL_WRAPPERS.has(base)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith("-")) idx += 1;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) return null;
  if (path.basename(tokens[idx]).toLowerCase() !== "git") {
    return null;
  }
  idx += 1;

  const gitCArgs = [];
  let gitDirArg = envMap.get("GIT_DIR") ?? null;
  let workTreeArg = envMap.get("GIT_WORK_TREE") ?? null;
  let overridesHooksPath = false;
  const aliases = new Map();

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok.startsWith("-")) break;
    if (tok === "-C" && idx + 1 < tokens.length) {
      gitCArgs.push(tokens[idx + 1]);
      idx += 2;
      continue;
    }
    if (tok.startsWith("-C") && tok.length > 2) {
      gitCArgs.push(tok.slice(2));
      idx += 1;
      continue;
    }
    if (tok === "-c" && idx + 1 < tokens.length) {
      const kv = tokens[idx + 1];
      if (/^core\.hookspath=/i.test(kv)) overridesHooksPath = true;
      const aliasMatch = kv.match(/^alias\.([^=]+)=(.+)$/i);
      if (aliasMatch) aliases.set(aliasMatch[1].toLowerCase(), aliasMatch[2].trim().split(/\s+/)[0].toLowerCase());
      idx += 2;
      continue;
    }
    if (tok.startsWith("-c") && tok.length > 2) {
      const kv = tok.slice(2);
      if (/^core\.hookspath=/i.test(kv)) overridesHooksPath = true;
      const aliasMatch = kv.match(/^alias\.([^=]+)=(.+)$/i);
      if (aliasMatch) aliases.set(aliasMatch[1].toLowerCase(), aliasMatch[2].trim().split(/\s+/)[0].toLowerCase());
      idx += 1;
      continue;
    }
    if (tok === "--git-dir" && idx + 1 < tokens.length) {
      gitDirArg = tokens[idx + 1];
      idx += 2;
      continue;
    }
    if (tok.startsWith("--git-dir=")) {
      gitDirArg = tok.slice("--git-dir=".length);
      idx += 1;
      continue;
    }
    if (tok === "--work-tree" && idx + 1 < tokens.length) {
      workTreeArg = tokens[idx + 1];
      idx += 2;
      continue;
    }
    if (tok.startsWith("--work-tree=")) {
      workTreeArg = tok.slice("--work-tree=".length);
      idx += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
      idx += 2;
      continue;
    }
    idx += 1;
  }

  const rawSub = (tokens[idx] ?? "").toLowerCase();
  const subcommand = aliases.get(rawSub) ?? rawSub;
  const subArgs = tokens.slice(idx + 1);

  let hasNoVerify = false;
  let isReadOnlyCommit = false;
  if (subcommand === "commit") {
    for (let i = 0; i < subArgs.length; i += 1) {
      const arg = subArgs[i];
      if (arg === "--") break;
      if (arg === "--no-verify") {
        hasNoVerify = true;
        continue;
      }
      if (COMMIT_VALUE_FLAGS.has(arg)) {
        i += 1;
        continue;
      }
      if (READONLY_COMMIT_FLAGS.has(arg)) {
        isReadOnlyCommit = true;
        continue;
      }
      if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
        const flags = arg.slice(1);
        for (let j = 0; j < flags.length; j += 1) {
          const ch = flags[j];
          if (ch === "n") hasNoVerify = true;
          if (ch === "h") isReadOnlyCommit = true;
          if ("mFCct".includes(ch)) {
            if (j === flags.length - 1) i += 1;
            break;
          }
        }
      }
    }
  } else if (subcommand === "push") {
    for (const arg of subArgs) {
      if (arg === "--") break;
      if (arg === "--no-verify") hasNoVerify = true;
    }
  } else if (subcommand === "config") {
    for (const arg of subArgs) {
      if (/^core\.hookspath$/i.test(arg)) overridesHooksPath = true;
    }
  }

  return {
    subcommand,
    gitCArgs,
    gitDirArg,
    workTreeArg,
    overridesHooksPath,
    hasNoVerify,
    isReadOnlyCommit,
  };
}

function getConfiguredHooksPath(repoRoot) {
  try {
    return execFileSync("git", ["config", "--get", "core.hooksPath"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return "";
  }
}

function resolveTargetRepo(parsed, currentCwd) {
  let targetDir = currentCwd;
  for (const dir of parsed.gitCArgs) {
    targetDir = path.resolve(targetDir, dir);
  }
  if (parsed.workTreeArg) {
    targetDir = path.resolve(targetDir, parsed.workTreeArg);
  } else if (parsed.gitDirArg) {
    const resolvedGitDir = path.resolve(targetDir, parsed.gitDirArg);
    targetDir = path.basename(resolvedGitDir) === ".git" ? path.dirname(resolvedGitDir) : resolvedGitDir;
  }
  return resolveGitToplevel(targetDir);
}

export function inspectCommandForHookBypass(commandLine, fallbackCwd = process.cwd()) {
  if (typeof commandLine !== "string" || commandLine.trim().length === 0) {
    return { decision: "allow" };
  }

  const segments = expandNestedShellSegments(splitCommandSegments(commandLine));
  let trackedCwd = path.resolve(fallbackCwd);

  for (const seg of segments) {
    if (seg[0] === "cd" && seg[1] && !seg[1].startsWith("-")) {
      trackedCwd = path.resolve(trackedCwd, seg[1]);
      continue;
    }

    const parsed = parseGitSegment(seg);
    if (!parsed) continue;

    const repoRoot = resolveTargetRepo(parsed, trackedCwd);
    if (!repoRoot || !fs.existsSync(path.join(repoRoot, "scripts/verify-receipt.mjs"))) {
      continue;
    }

    if (parsed.overridesHooksPath) {
      return {
        decision: "deny",
        reason: "禁止通过 `core.hooksPath` 篡改或绕过仓库内置的 `.githooks` 门禁。",
      };
    }

    if ((parsed.subcommand === "commit" && !parsed.isReadOnlyCommit) || parsed.subcommand === "push") {
      if (parsed.hasNoVerify) {
        return {
          decision: "deny",
          reason: `禁止使用 \`--no-verify\` / \`-n\` 跳过 \`git ${parsed.subcommand}\` 门禁，请先运行 \`npm run verify\`。`,
        };
      }
      const hooksPath = getConfiguredHooksPath(repoRoot);
      if (hooksPath !== ".githooks") {
        return {
          decision: "deny",
          reason: `当前仓库未启用 .githooks（core.hooksPath=${hooksPath || "(unset)"}），请先运行 \`npm run hooks:install\` 后再执行 \`git ${parsed.subcommand}\`。`,
        };
      }
    }
  }

  return { decision: "allow" };
}

export function handleHookPayload(payload) {
  if (!payload || typeof payload !== "object") {
    return { decision: "allow" };
  }
  const toolCall = payload.toolCall;
  if (!toolCall || typeof toolCall !== "object" || toolCall.name !== "run_command") {
    return { decision: "allow" };
  }
  const args = toolCall.args;
  const commandLine = args && typeof args === "object" ? args.CommandLine : undefined;
  if (typeof commandLine !== "string") {
    return { decision: "allow" };
  }

  const fallbackCwd =
    typeof payload.cwd === "string" && payload.cwd.trim().length > 0
      ? payload.cwd
      : Array.isArray(payload.workspacePaths) &&
          typeof payload.workspacePaths[0] === "string" &&
          payload.workspacePaths[0].trim().length > 0
        ? payload.workspacePaths[0]
        : process.cwd();

  return inspectCommandForHookBypass(commandLine, fallbackCwd);
}

function readStdinSync() {
  if (process.stdin.isTTY) return "";
  return fs.readFileSync(0, "utf8");
}

function main() {
  const raw = readStdinSync().trim();
  let decision = { decision: "allow" };
  if (raw.length > 0) {
    try {
      const payload = JSON.parse(raw);
      const result = handleHookPayload(payload);
      decision =
        result.decision === "deny"
          ? { decision: "deny", reason: String(result.reason ?? "Blocked by pre-commit-verify-guard") }
          : { decision: "allow" };
    } catch {
      decision = { decision: "allow" };
    }
  }
  process.stdout.write(`${JSON.stringify(decision)}\n`);
  process.exit(0);
}

if (isMainModule(import.meta.url)) {
  main();
}
