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
import tty from "node:tty";
import { isMainModule, resolveGitToplevel } from "../verify-receipt.mjs";

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_WRAPPERS = new Set(["env", "command", "builtin", "nohup", "time", "sudo", "exec"]);
const SUDO_LONG_VALUE_FLAGS = new Set([
  "--user",
  "--group",
  "--close-from",
  "--chdir",
  "--chroot",
  "--command-timeout",
  "--host",
  "--prompt",
  "--role",
  "--type",
  "--other-user",
  "--auth-type",
  "--class",
]);
const SUDO_SHORT_VALUE_CHARS = new Set(["a", "C", "c", "D", "g", "h", "p", "R", "r", "T", "t", "U", "u"]);

function sudoFlagTakesNextToken(flag) {
  if (flag.startsWith("--")) {
    return !flag.includes("=") && SUDO_LONG_VALUE_FLAGS.has(flag);
  }
  for (let j = 1; j < flag.length; j += 1) {
    if (SUDO_SHORT_VALUE_CHARS.has(flag[j])) {
      return j === flag.length - 1;
    }
  }
  return false;
}
const CONFIG_READ_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--list",
  "-l",
  "--show-origin",
  "--show-scope",
]);
const CONFIG_WRITE_FLAGS = new Set([
  "--unset",
  "--unset-all",
  "--replace-all",
  "--add",
  "--edit",
  "-e",
  "--rename-section",
  "--remove-section",
]);
const CONFIG_VALUE_FLAGS = new Set(["-f", "--file", "--blob", "--type", "--default"]);
const PUSH_VALUE_FLAGS = new Set(["--repo", "--receive-pack", "--exec", "--upload-pack", "-o", "--push-option"]);
const TCB_VALUE_FLAGS = new Set([
  "-e",
  "--envId",
  "--env-id",
  "--config-file",
  "--mode",
  "--region",
  "--proxy",
  "--secretId",
  "--secretKey",
  "--token",
]);
const TCB_DEPLOY_GROUPS = new Set(["fn", "hosting", "framework"]);
const GH_GLOBAL_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname"]);
const NPX_VALUE_FLAGS = new Set(["-p", "--package", "-c", "--call"]);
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
    const { idx } = consumeWrapperPrefix(seg);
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

function isProtectedBranchRef(rawRef) {
  const ref = rawRef.replace(/^\+/, "").replace(/^refs\/heads\//, "");
  return ref === "main" || ref === "master";
}

function isDangerousGitConfigCount(rawValue) {
  const trimmed = String(rawValue ?? "").trim();
  if (trimmed === "" || trimmed === "0") return false;
  if (!/^\d+$/.test(trimmed)) return true;
  return Number(trimmed) > 0;
}

function inspectEnvOverrides(envMap) {
  let overridesHooksPath = false;
  let hasDangerousConfigCount = false;
  let hasGlobalOrSystemConfigRedirect = false;

  for (const [key, value] of envMap.entries()) {
    const upper = key.toUpperCase();
    if (upper === "GIT_CONFIG_PARAMETERS") {
      if (/core\.hookspath/i.test(value)) overridesHooksPath = true;
    } else if (/^GIT_CONFIG_KEY_/i.test(key)) {
      if (/^core\.hookspath$/i.test(value.trim())) overridesHooksPath = true;
    } else if (upper === "GIT_CONFIG_COUNT") {
      if (isDangerousGitConfigCount(value)) hasDangerousConfigCount = true;
    } else if (upper === "GIT_CONFIG_GLOBAL" || upper === "GIT_CONFIG_SYSTEM") {
      hasGlobalOrSystemConfigRedirect = true;
    }
  }

  return { overridesHooksPath, hasDangerousConfigCount, hasGlobalOrSystemConfigRedirect };
}

function consumeWrapperPrefix(tokens) {
  const envMap = new Map();
  const unsetKeys = new Set();
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (ENV_ASSIGN_RE.test(tok)) {
      const eq = tok.indexOf("=");
      const key = tok.slice(0, eq);
      envMap.set(key, tok.slice(eq + 1));
      unsetKeys.delete(key);
      idx += 1;
      continue;
    }
    if (isRedirectionToken(tok)) {
      idx += /^(\d*>>?|\d*<)$/.test(tok) ? 2 : 1;
      continue;
    }
    const base = path.basename(tok).toLowerCase();
    if (base === "with-node.sh") {
      idx += 1;
      continue;
    }
    if (SHELL_WRAPPERS.has(base)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        const flag = tokens[idx];
        if (base === "exec" && flag === "-a" && idx + 1 < tokens.length) {
          idx += 2;
          continue;
        }
        if (base === "env" && (flag === "-u" || flag === "--unset") && idx + 1 < tokens.length) {
          unsetKeys.add(tokens[idx + 1]);
          envMap.delete(tokens[idx + 1]);
          idx += 2;
          continue;
        }
        if (base === "env" && flag.startsWith("--unset=")) {
          const unsetKey = flag.slice("--unset=".length);
          unsetKeys.add(unsetKey);
          envMap.delete(unsetKey);
          idx += 1;
          continue;
        }
        if (base === "env" && (flag === "-C" || flag === "--chdir") && idx + 1 < tokens.length) {
          idx += 2;
          continue;
        }
        if (flag === "--") {
          idx += 1;
          break;
        }
        if (base === "sudo") {
          idx += sudoFlagTakesNextToken(flag) && idx + 1 < tokens.length ? 2 : 1;
          continue;
        }
        idx += 1;
      }
      continue;
    }
    break;
  }
  return { envMap, unsetKeys, idx };
}

function parseGitSegment(tokens, inheritedEnv = new Map()) {
  const { envMap: localEnv, unsetKeys, idx: startIdx } = consumeWrapperPrefix(tokens);
  const envMap = new Map(inheritedEnv);
  for (const key of unsetKeys) envMap.delete(key);
  for (const [key, value] of localEnv.entries()) envMap.set(key, value);

  let idx = startIdx;
  if (idx >= tokens.length) return null;
  if (path.basename(tokens[idx]).toLowerCase() !== "git") {
    return null;
  }
  idx += 1;

  const gitCArgs = [];
  let gitDirArg = envMap.get("GIT_DIR") ?? null;
  let workTreeArg = envMap.get("GIT_WORK_TREE") ?? null;
  const envFlags = inspectEnvOverrides(envMap);
  let overridesHooksPath = envFlags.overridesHooksPath;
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
    if (tok === "--config-env" && idx + 1 < tokens.length) {
      if (/^core\.hookspath=/i.test(tokens[idx + 1])) overridesHooksPath = true;
      idx += 2;
      continue;
    }
    if (tok.startsWith("--config-env=")) {
      if (/^core\.hookspath=/i.test(tok.slice("--config-env=".length))) overridesHooksPath = true;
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
  let isReadOnlyPush = false;
  let isHardReset = false;
  let hasForcePush = false;
  let hasForceWithLease = false;
  let forceWithLeaseTarget = null;
  let hasPlusRefspec = false;
  let hasAllOrMirrorPush = false;
  let pushRefspecs = [];
  if (subcommand === "commit") {
    for (let i = 0; i < subArgs.length; i += 1) {
      const arg = subArgs[i];
      if (arg === "--") break;
      if (arg === "--help" || arg === "-h") {
        isReadOnlyPush = true;
        continue;
      }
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
    const positionals = [];
    let afterDoubleDash = false;
    for (let i = 0; i < subArgs.length; i += 1) {
      const arg = subArgs[i];
      if (!afterDoubleDash && arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (afterDoubleDash) {
        positionals.push(arg);
        continue;
      }
      if (arg === "--help" || arg === "-h") {
        isReadOnlyPush = true;
        continue;
      }
      if (arg === "--no-verify") {
        hasNoVerify = true;
        continue;
      }
      if (arg === "--force") {
        hasForcePush = true;
        continue;
      }
      if (arg === "--force-with-lease") {
        hasForceWithLease = true;
        continue;
      }
      if (arg.startsWith("--force-with-lease=")) {
        hasForceWithLease = true;
        const spec = arg.slice("--force-with-lease=".length);
        const colonIdx = spec.indexOf(":");
        forceWithLeaseTarget = colonIdx >= 0 ? spec.slice(0, colonIdx) : spec;
        continue;
      }
      if (arg === "--all" || arg === "--mirror") {
        hasAllOrMirrorPush = true;
        continue;
      }
      if (PUSH_VALUE_FLAGS.has(arg)) {
        i += 1;
        continue;
      }
      if (
        arg.startsWith("--repo=") ||
        arg.startsWith("--receive-pack=") ||
        arg.startsWith("--exec=") ||
        arg.startsWith("--upload-pack=") ||
        arg.startsWith("--push-option=")
      ) {
        continue;
      }
      if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
        const flags = arg.slice(1);
        for (let j = 0; j < flags.length; j += 1) {
          const ch = flags[j];
          if (ch === "h") isReadOnlyPush = true;
          if (ch === "f") hasForcePush = true;
          if (ch === "o") {
            if (j === flags.length - 1) i += 1;
            break;
          }
        }
        continue;
      }
      if (!arg.startsWith("-")) {
        positionals.push(arg);
      }
    }
    pushRefspecs = positionals.slice(1);
    hasPlusRefspec = pushRefspecs.some((spec) => spec.startsWith("+"));
  } else if (subcommand === "reset") {
    for (const arg of subArgs) {
      if (arg === "--") break;
      if (arg === "--hard") {
        isHardReset = true;
        break;
      }
    }
  } else if (subcommand === "config") {
    let hasReadFlag = false;
    let hasWriteFlag = false;
    let afterDoubleDash = false;
    const positionals = [];
    for (let i = 0; i < subArgs.length; i += 1) {
      const arg = subArgs[i];
      if (!afterDoubleDash && arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash) {
        if (CONFIG_WRITE_FLAGS.has(arg)) {
          hasWriteFlag = true;
          continue;
        }
        if (CONFIG_READ_FLAGS.has(arg)) {
          hasReadFlag = true;
          continue;
        }
        if (CONFIG_VALUE_FLAGS.has(arg)) {
          i += 1;
          continue;
        }
        if (
          arg.startsWith("--file=") ||
          arg.startsWith("--blob=") ||
          arg.startsWith("--type=") ||
          arg.startsWith("--default=")
        ) {
          continue;
        }
        if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
          const flags = arg.slice(1);
          for (let j = 0; j < flags.length; j += 1) {
            const ch = flags[j];
            if (ch === "e") hasWriteFlag = true;
            if (ch === "l") hasReadFlag = true;
            if (ch === "f") {
              if (j === flags.length - 1) i += 1;
              break;
            }
          }
          continue;
        }
      }
      positionals.push(arg);
    }
    const hooksIdx = positionals.findIndex((p) => /^core\.hookspath$/i.test(p));
    if (hooksIdx >= 0) {
      const hasValueAfterHooksPath = hooksIdx < positionals.length - 1;
      if (hasWriteFlag || !hasReadFlag || hasValueAfterHooksPath) {
        overridesHooksPath = true;
      }
    }
  }

  return {
    subcommand,
    gitCArgs,
    gitDirArg,
    workTreeArg,
    overridesHooksPath,
    hasDangerousConfigCount: envFlags.hasDangerousConfigCount,
    hasGlobalOrSystemConfigRedirect: envFlags.hasGlobalOrSystemConfigRedirect,
    hasNoVerify,
    isReadOnlyCommit,
    isReadOnlyPush,
    isHardReset,
    hasForcePush,
    hasForceWithLease,
    forceWithLeaseTarget,
    hasPlusRefspec,
    hasAllOrMirrorPush,
    pushRefspecs,
  };
}

function parseBareTcbDeploySegment(tokens) {
  let { idx } = consumeWrapperPrefix(tokens);
  if (idx >= tokens.length) return null;

  let cmdTok = tokens[idx];
  let cmdBase = path.basename(cmdTok).toLowerCase();
  if (cmdBase === "npx") {
    idx += 1;
    while (idx < tokens.length && tokens[idx].startsWith("-")) {
      const flag = tokens[idx];
      if (flag === "--") {
        idx += 1;
        break;
      }
      if (NPX_VALUE_FLAGS.has(flag) && idx + 1 < tokens.length) {
        idx += 2;
        continue;
      }
      idx += 1;
    }
    if (idx >= tokens.length) return null;
    cmdTok = tokens[idx];
    cmdBase = path.basename(cmdTok).toLowerCase();
  }

  const lowerRaw = cmdTok.toLowerCase();
  const isTcbCli =
    cmdBase === "tcb" ||
    cmdBase === "cloudbase" ||
    lowerRaw === "@cloudbase/cli" ||
    lowerRaw.startsWith("@cloudbase/cli@");
  if (!isTcbCli) return null;

  const positionals = [];
  for (let i = idx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === "--") {
      positionals.push(...tokens.slice(i + 1));
      break;
    }
    if (TCB_VALUE_FLAGS.has(tok) && i + 1 < tokens.length) {
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) continue;
    positionals.push(tok.toLowerCase());
  }

  if (positionals.length >= 2 && TCB_DEPLOY_GROUPS.has(positionals[0]) && positionals[1] === "deploy") {
    return `${positionals[0]} deploy`;
  }
  return null;
}

function parseBareGhPrMergeSegment(tokens) {
  let { idx } = consumeWrapperPrefix(tokens);
  if (idx >= tokens.length) return null;
  if (path.basename(tokens[idx]).toLowerCase() !== "gh") return null;

  let repoArg = null;
  const positionals = [];
  let hasAdmin = false;
  let hasHelp = false;
  let afterDoubleDash = false;
  for (let i = idx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash) {
      if (tok === "--help" || tok === "-h") {
        hasHelp = true;
        continue;
      }
      if (tok === "--admin" || tok.startsWith("--admin=")) {
        hasAdmin = true;
        continue;
      }
      if (GH_GLOBAL_VALUE_FLAGS.has(tok) && i + 1 < tokens.length) {
        if (tok === "-R" || tok === "--repo") repoArg = tokens[i + 1];
        i += 1;
        continue;
      }
      if (tok.startsWith("--repo=")) {
        repoArg = tok.slice("--repo=".length);
        continue;
      }
      if (tok.startsWith("-R") && tok.length > 2) {
        repoArg = tok.slice(2);
        continue;
      }
      if (tok.startsWith("--hostname=")) {
        continue;
      }
      if (tok.startsWith("-")) continue;
    }
    positionals.push(tok.toLowerCase());
  }

  if (!hasHelp && positionals[0] === "pr" && positionals[1] === "merge") {
    return { kind: "pr_merge", hasAdmin, repoArg };
  }
  return null;
}

const GH_API_VALUE_FLAGS = new Set([
  "-H",
  "--header",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--cache",
  "--preview",
  "--hostname",
]);

function parseGhApiPrMergeSegment(tokens) {
  let { idx } = consumeWrapperPrefix(tokens);
  if (idx >= tokens.length) return null;
  if (path.basename(tokens[idx]).toLowerCase() !== "gh") return null;

  const rest = tokens.slice(idx + 1);
  let apiIdx = -1;
  let repoArg = null;
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (GH_GLOBAL_VALUE_FLAGS.has(tok) && i + 1 < rest.length) {
      if (tok === "-R" || tok === "--repo") repoArg = rest[i + 1];
      i += 1;
      continue;
    }
    if (tok.startsWith("--repo=")) {
      repoArg = tok.slice("--repo=".length);
      continue;
    }
    if (tok.startsWith("-R") && tok.length > 2) {
      repoArg = tok.slice(2);
      continue;
    }
    if (tok.startsWith("-")) continue;
    if (tok.toLowerCase() === "api") {
      apiIdx = i;
    }
    break;
  }
  if (apiIdx < 0) return null;

  let method = null;
  let hasWriteBody = false;
  let hasGraphqlMergeMutation = false;
  let hasExternalGraphqlBody = false;
  const positionals = [];
  for (let i = apiIdx + 1; i < rest.length; i += 1) {
    const tok = rest[i];
    if (tok === "--") {
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if ((tok === "-X" || tok === "--method") && i + 1 < rest.length) {
      method = rest[i + 1].toUpperCase();
      i += 1;
      continue;
    }
    if (tok.startsWith("--method=")) {
      method = tok.slice("--method=".length).toUpperCase();
      continue;
    }
    if (tok.startsWith("-X") && tok.length > 2) {
      method = tok.slice(2).toUpperCase();
      continue;
    }
    if ((tok === "-f" || tok === "-F" || tok === "--raw-field" || tok === "--field" || tok === "--input") && i + 1 < rest.length) {
      const val = rest[i + 1];
      hasWriteBody = true;
      if (tok === "--input" || ((tok === "-F" || tok === "--field") && (val.startsWith("@") || val.includes("=@")))) {
        hasExternalGraphqlBody = true;
      }
      if (/\b(?:mergePullRequest|enablePullRequestAutoMerge|mergeBranch)\b/i.test(val)) {
        hasGraphqlMergeMutation = true;
      }
      i += 1;
      continue;
    }
    if (tok.startsWith("--raw-field=") || tok.startsWith("--field=") || tok.startsWith("--input=")) {
      hasWriteBody = true;
      if (tok.startsWith("--input=") || (tok.startsWith("--field=") && tok.includes("=@"))) {
        hasExternalGraphqlBody = true;
      }
      if (/\b(?:mergePullRequest|enablePullRequestAutoMerge|mergeBranch)\b/i.test(tok)) {
        hasGraphqlMergeMutation = true;
      }
      continue;
    }
    if (GH_API_VALUE_FLAGS.has(tok) && i + 1 < rest.length) {
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) continue;
    positionals.push(tok);
    if (/\b(?:mergePullRequest|enablePullRequestAutoMerge|mergeBranch)\b/i.test(tok)) {
      hasGraphqlMergeMutation = true;
    }
  }

  const endpoint = positionals[0] ?? "";
  if (endpoint.toLowerCase() === "graphql" && (hasGraphqlMergeMutation || hasExternalGraphqlBody)) {
    return { kind: "api_merge", hasAdmin: false, repoArg };
  }
  const restMergeMatch = /(?:^|\/)(?:repos\/([^/]+\/[^/]+)\/)?pulls\/\d+\/merge(?:$|\?)/i.exec(endpoint);
  if (restMergeMatch && (method === "PUT" || (method === null && hasWriteBody))) {
    return { kind: "api_merge", hasAdmin: false, repoArg: repoArg ?? restMergeMatch[1] ?? null };
  }
  return null;
}

function getCurrentBranchName(repoRoot) {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return "";
  }
}

function pushTargetsProtectedBranch(parsed, repoRoot) {
  if (parsed.hasAllOrMirrorPush) return true;
  if (parsed.forceWithLeaseTarget && isProtectedBranchRef(parsed.forceWithLeaseTarget)) return true;

  if (parsed.pushRefspecs.length === 0) {
    const cur = getCurrentBranchName(repoRoot);
    return !cur || cur === "HEAD" || isProtectedBranchRef(cur);
  }

  for (const spec of parsed.pushRefspecs) {
    const colonIdx = spec.indexOf(":");
    const dst = colonIdx >= 0 ? spec.slice(colonIdx + 1) : spec;
    if (!dst || dst === "HEAD") {
      const cur = getCurrentBranchName(repoRoot);
      if (!cur || cur === "HEAD" || isProtectedBranchRef(cur)) return true;
      continue;
    }
    if (isProtectedBranchRef(dst)) return true;
  }
  return false;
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

const SYMLINK_MUTATION_CMDS = new Set(["ln", "rm", "unlink", "mv"]);

function parseBareWorkstationSymlinkMutation(tokens) {
  let { idx } = consumeWrapperPrefix(tokens);
  if (idx >= tokens.length) return null;
  const cmdBase = path.basename(tokens[idx]).toLowerCase();
  if (!SYMLINK_MUTATION_CMDS.has(cmdBase)) return null;
  for (let i = idx + 1; i < tokens.length; i += 1) {
    const norm = path.posix.normalize(tokens[i].replace(/\\/g, "/")).replace(/\/+$/, "");
    if (/(?:^|\/)\.wxtz-workstation\/current$/.test(norm)) {
      return cmdBase;
    }
  }
  return null;
}

export function inspectCommandForHookBypass(commandLine, fallbackCwd = process.cwd()) {
  if (typeof commandLine !== "string" || commandLine.trim().length === 0) {
    return { decision: "allow" };
  }

  const segments = expandNestedShellSegments(splitCommandSegments(commandLine));
  let trackedCwd = path.resolve(fallbackCwd);
  const trackedEnv = new Map();
  const shellVars = new Map();

  for (const seg of segments) {
    if (seg[0] === "cd" && seg[1] && !seg[1].startsWith("-")) {
      trackedCwd = path.resolve(trackedCwd, seg[1]);
      continue;
    }
    if (seg[0] === "export") {
      for (const tok of seg.slice(1)) {
        if (tok.startsWith("-")) continue;
        if (ENV_ASSIGN_RE.test(tok)) {
          const eq = tok.indexOf("=");
          const key = tok.slice(0, eq);
          const val = tok.slice(eq + 1);
          trackedEnv.set(key, val);
          shellVars.set(key, val);
        } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tok)) {
          trackedEnv.set(tok, shellVars.get(tok) ?? "");
        }
      }
      continue;
    }
    if (seg[0] === "unset") {
      for (const tok of seg.slice(1)) {
        if (tok.startsWith("-")) continue;
        trackedEnv.delete(tok);
        shellVars.delete(tok);
      }
      continue;
    }
    if (seg.every((tok) => ENV_ASSIGN_RE.test(tok))) {
      for (const tok of seg) {
        const eq = tok.indexOf("=");
        shellVars.set(tok.slice(0, eq), tok.slice(eq + 1));
      }
      continue;
    }

    const tcbDeploy = parseBareTcbDeploySegment(seg);
    if (tcbDeploy) {
      const cwdRepo = resolveGitToplevel(trackedCwd);
      if (cwdRepo && fs.existsSync(path.join(cwdRepo, "scripts/verify-receipt.mjs"))) {
        return {
          decision: "deny",
          reason: `禁止直接执行裸 \`tcb ${tcbDeploy}\`，请统一通过 \`npm run release:deploy\` 或 \`npm run release:rollback\` 联锁流程执行部署或回滚。`,
        };
      }
      continue;
    }

    const wsSymlinkCmd = parseBareWorkstationSymlinkMutation(seg);
    if (wsSymlinkCmd) {
      const cwdRepo = resolveGitToplevel(trackedCwd);
      if (cwdRepo && fs.existsSync(path.join(cwdRepo, "scripts/verify-receipt.mjs"))) {
        return {
          decision: "deny",
          reason: `禁止直接执行 \`${wsSymlinkCmd}\` 修改 \`~/.wxtz-workstation/current\` 软链，请统一通过 \`npm run daemon:deploy-release\` 或 \`npm run release:rollback\` 在空闲且无未决 WAL 时原子切链。`,
        };
      }
      continue;
    }

    const ghMerge = parseBareGhPrMergeSegment(seg) ?? parseGhApiPrMergeSegment(seg);
    if (ghMerge) {
      const cwdRepo = resolveGitToplevel(trackedCwd);
      const inGuardedRepo = Boolean(cwdRepo && fs.existsSync(path.join(cwdRepo, "scripts/verify-receipt.mjs")));
      const targetsThisRepo =
        typeof ghMerge.repoArg === "string" &&
        /(?:^|[/:])wuxiantianzhen(?:\.git)?\/?$/i.test(ghMerge.repoArg.trim());
      if (inGuardedRepo || targetsThisRepo) {
        if (ghMerge.hasAdmin) {
          return {
            decision: "deny",
            reason: "禁止使用 `gh pr merge --admin`（及任何裸 `gh pr merge`）绕过分支保护、双第三方大模型审查或必填 CI，请统一通过 `./scripts/with-node.sh npm run pr:merge -- <pr>` 联锁合入。",
          };
        }
        if (ghMerge.kind === "api_merge") {
          return {
            decision: "deny",
            reason: "禁止通过 `gh api` 直接调用 PR merge 接口绕过双第三方大模型审查门禁，请统一通过 `./scripts/with-node.sh npm run pr:merge -- <pr>` 联锁合入。",
          };
        }
        return {
          decision: "deny",
          reason: "禁止直接执行裸 `gh pr merge`，请统一通过 `./scripts/with-node.sh npm run pr:merge -- <pr>` 校验双第三方大模型（Claude + DeepSeek）过审与远端 CI 全绿后合入。",
        };
      }
      continue;
    }

    const parsed = parseGitSegment(seg, trackedEnv);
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

    if (parsed.isHardReset) {
      return {
        decision: "deny",
        reason: "禁止在受保护仓库中执行 `git reset --hard`，请先确认或使用非破坏性恢复方式。",
      };
    }

    if ((parsed.subcommand === "commit" && !parsed.isReadOnlyCommit) || parsed.subcommand === "push") {
      if (parsed.hasDangerousConfigCount) {
        return {
          decision: "deny",
          reason: `禁止在 \`git ${parsed.subcommand}\` 中通过 \`GIT_CONFIG_COUNT\` 注入或篡改 Git 配置。`,
        };
      }
      if (parsed.hasGlobalOrSystemConfigRedirect) {
        return {
          decision: "deny",
          reason: `禁止在 \`git ${parsed.subcommand}\` 中通过 \`GIT_CONFIG_GLOBAL\` / \`GIT_CONFIG_SYSTEM\` 重定向 Git 配置。`,
        };
      }
      if (parsed.hasNoVerify) {
        return {
          decision: "deny",
          reason: `禁止使用 \`--no-verify\` / \`-n\` 跳过 \`git ${parsed.subcommand}\` 门禁，请先运行 \`npm run verify\`。`,
        };
      }
      if (parsed.subcommand === "push" && !parsed.isReadOnlyPush) {
        if (parsed.hasForcePush || parsed.hasPlusRefspec) {
          return {
            decision: "deny",
            reason: "禁止执行 `git push --force` / `-f` / `+refspec` 强推（非受保护分支请使用 `--force-with-lease`）。",
          };
        }
        if (pushTargetsProtectedBranch(parsed, repoRoot)) {
          return {
            decision: "deny",
            reason: "禁止直接向 `main` / `master`（或目标分支不明确的推送）执行 `git push`，请推送特性分支并走 PR 过 CI 合入。",
          };
        }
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

async function readStdinText() {
  if (tty.isatty(0)) return "";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let decision = { decision: "allow" };
  try {
    const raw = (await readStdinText()).trim();
    if (raw.length > 0) {
      const payload = JSON.parse(raw);
      const result = handleHookPayload(payload);
      decision =
        result.decision === "deny"
          ? { decision: "deny", reason: String(result.reason ?? "Blocked by pre-commit-verify-guard") }
          : { decision: "allow" };
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    decision = {
      decision: "deny",
      reason: `pre-commit-verify-guard 解析或执行异常（fail-closed）: ${detail}`,
    };
  }
  process.stdout.write(`${JSON.stringify(decision)}\n`);
  process.exit(0);
}

if (isMainModule(import.meta.url)) {
  void main();
}
