#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isMainModule, resolveGitToplevel } from "./verify-receipt.mjs";

const CONFIG_REL_PATH = "scripts/stitch-territory.json";
const TEST_FILE_RE = /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const COMMIT_TYPE_RE = /^([a-z]+)(?:\([^)]*\))?!?\s*:/i;

const FORBIDDEN_ADDITION_RULES = Object.freeze([
  { rule: "forbidden-swallow-suppression", test: (line) => line.includes("@wxtz-allow-swallow") },
  { rule: "forbidden-lint-suppression", test: (line) => line.includes("oxlint-disable") || line.includes("eslint-disable") },
  { rule: "forbidden-ts-suppression", test: (line) => line.includes("@ts-ignore") || line.includes("@ts-expect-error") },
  { rule: "forbidden-as-any", test: (line) => /\bas\s+any\b/.test(line) },
  { rule: "forbidden-test-skip", test: (line) => /\b(?:test|it|describe|suite)\s*\.\s*(?:skip|only|todo)\b/.test(line) },
  { rule: "forbidden-formal-sync-pin", test: (line) => /\bSYNC_COMMIT\b|\bSYNC_COVERED_SHA256\b/.test(line) },
]);

export function loadStitchTerritoryConfig(rootDir) {
  const cfgPath = path.join(rootDir, CONFIG_REL_PATH);
  const raw = fs.readFileSync(cfgPath, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || parsed.schemaVersion !== 1) {
    throw new Error(`Invalid ${CONFIG_REL_PATH}: expected schemaVersion 1`);
  }
  return parsed;
}

export function normalizeTerritoryPath(rawPath) {
  if (typeof rawPath !== "string") return "";
  const cleaned = rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/\/{2,}/g, "/");
  if (!cleaned) return "";
  const parts = cleaned.split("/");
  if (parts.some((p) => p === ".." || p === ".git" || p === "")) return "";
  return cleaned;
}

export function classifyPrActorAndBranch({ authorLogin, headRef, config }) {
  const loginNorm = String(authorLogin ?? "").trim().toLowerCase();
  const branch = String(headRef ?? "").trim();
  const botLogins = Array.isArray(config?.stitchBotLogins) ? config.stitchBotLogins : [];
  const prefix = String(config?.stitchBranchPrefix ?? "stitch/");
  const preserved = Array.isArray(config?.preservedStitchBranches) ? config.preservedStitchBranches : [];

  const isStitchAuthor = botLogins.some((s) => String(s).toLowerCase() === loginNorm);
  const isStitchBranch = branch.startsWith(prefix);
  const isPreservedBranch = preserved.includes(branch);

  if (!isStitchAuthor && !isStitchBranch) {
    return { mode: "non-stitch", isStitch: false, ok: true, reason: null };
  }
  if (isPreservedBranch) {
    return {
      mode: "preserved-branch",
      isStitch: isStitchAuthor,
      ok: false,
      reason: `${branch} 仅用于静态截图资源，禁止作为 PR 分支`,
    };
  }
  if (isStitchAuthor && !isStitchBranch) {
    return {
      mode: "identity-mismatch",
      isStitch: true,
      ok: false,
      reason: `Stitch Bot PR 必须使用 ${prefix}* 分支前缀（实得 ${branch || "(empty)"}）`,
    };
  }
  if (!isStitchAuthor && isStitchBranch) {
    return {
      mode: "identity-mismatch",
      isStitch: false,
      ok: false,
      reason: `非 Stitch 账号 (${authorLogin || "(empty)"}) 禁止使用 ${prefix}* 分支提 PR`,
    };
  }
  return { mode: "stitch", isStitch: true, ok: true, reason: null };
}

function matchesDirPrefix(rel, prefix) {
  const norm = String(prefix ?? "").replace(/\/+$/, "");
  return Boolean(norm) && (rel === norm || rel.startsWith(`${norm}/`));
}

export function isTerritorySAllowedPath(rawPath, config) {
  const rel = normalizeTerritoryPath(rawPath);
  if (!rel) return false;
  const deniedExact = Array.isArray(config?.deniedExactPaths) ? config.deniedExactPaths : [];
  const deniedPrefixes = Array.isArray(config?.deniedPrefixes) ? config.deniedPrefixes : [];
  if (deniedExact.includes(rel) || deniedPrefixes.some((p) => matchesDirPrefix(rel, p))) {
    return false;
  }
  const allowedExact = Array.isArray(config?.allowedExactPaths) ? config.allowedExactPaths : [];
  const allowedPrefixes = Array.isArray(config?.allowedPrefixes) ? config.allowedPrefixes : [];
  return allowedExact.includes(rel) || allowedPrefixes.some((p) => matchesDirPrefix(rel, p));
}

export function isTerritoryTestFile(rawPath, config) {
  const rel = normalizeTerritoryPath(rawPath);
  if (!rel) return false;
  const testPrefixes = Array.isArray(config?.testDirPrefixes) ? config.testDirPrefixes : [];
  return testPrefixes.some((p) => matchesDirPrefix(rel, p)) || TEST_FILE_RE.test(rel);
}

export function scanForbiddenStitchLines(rawText) {
  const hits = [];
  if (!rawText || typeof rawText !== "string") return hits;
  for (const line of rawText.split(/\r?\n/)) {
    for (const entry of FORBIDDEN_ADDITION_RULES) {
      if (entry.test(line)) {
        hits.push({ rule: entry.rule, detail: line.trim().slice(0, 120) });
      }
    }
  }
  return hits;
}

export function scanForbiddenStitchPatchAdditions(patchText) {
  const hits = [];
  if (!patchText || typeof patchText !== "string") return hits;
  for (const line of patchText.split(/\r?\n/)) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const added = line.slice(1);
    for (const entry of FORBIDDEN_ADDITION_RULES) {
      if (entry.test(added)) {
        hits.push({ rule: entry.rule, detail: added.trim().slice(0, 120) });
      }
    }
  }
  return hits;
}

const SYMLINK_PATCH_MODE_RE = /(?:^|\r?\n)(?:new file|deleted file|old|new) mode 120000\b|(?:^|\r?\n)index [0-9a-f]+\.\.[0-9a-f]+ 120000\b/;
const FULL_OR_SHORT_HEX_SHA_RE = /^[0-9a-f]{7,64}$/i;

function readGitTreeEntryAtCommit(rootDir, headSha, relPath) {
  if (!rootDir || !headSha || !relPath || !FULL_OR_SHORT_HEX_SHA_RE.test(String(headSha))) {
    return { found: false };
  }
  const lsProc = spawnSync(
    "git",
    ["-c", "core.quotepath=false", "ls-tree", "-z", String(headSha), "--", `:(literal)${relPath}`],
    {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (lsProc.status !== 0) return { found: false };
  const rawOut = String(lsProc.stdout ?? "");
  const nulIdx = rawOut.indexOf("\0");
  const firstEntry = nulIdx >= 0 ? rawOut.slice(0, nulIdx) : rawOut.trim();
  const m = /^([0-7]{6})\s+(blob|tree|commit)\s+([0-9a-f]+)\t([\s\S]+)$/.exec(firstEntry);
  if (!m || m[4] !== relPath) return { found: false };
  const [, mode, objType, blobSha] = m;
  if (mode === "120000") {
    return { found: true, mode, objType, isSymlink: true };
  }
  if (objType !== "blob") {
    return { found: false };
  }
  const catProc = spawnSync("git", ["cat-file", "blob", blobSha], {
    cwd: rootDir,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (catProc.status !== 0 || !Buffer.isBuffer(catProc.stdout)) {
    return { found: false };
  }
  const buf = catProc.stdout;
  return {
    found: true,
    mode,
    objType,
    isSymlink: false,
    isBinary: buf.subarray(0, Math.min(buf.length, 8192)).includes(0),
    text: buf.toString("utf8"),
    byteLength: buf.length,
  };
}

export function parseConventionalCommitType(title) {
  const m = COMMIT_TYPE_RE.exec(String(title ?? "").trim());
  return m ? m[1].toLowerCase() : null;
}

export function evaluateStitchTerritoryDiff({
  rootDir,
  headSha = "",
  title = "",
  authorLogin = "",
  headRef = "",
  files = [],
  changedFilesCount,
  config,
}) {
  const cfg = config ?? loadStitchTerritoryConfig(rootDir);
  const actorRes = classifyPrActorAndBranch({ authorLogin, headRef, config: cfg });
  if (actorRes.mode === "non-stitch") {
    return {
      ok: true,
      isStitch: false,
      mode: "non-stitch",
      violations: [],
      netProdLines: 0,
      commitType: parseConventionalCommitType(title),
      summary: "非 Stitch PR，跳过 Stitch 领地限制",
    };
  }
  if (!actorRes.ok) {
    return {
      ok: false,
      isStitch: actorRes.isStitch,
      mode: actorRes.mode,
      violations: [{ path: "(pr-identity)", rule: actorRes.mode, detail: actorRes.reason }],
      netProdLines: 0,
      commitType: parseConventionalCommitType(title),
      summary: actorRes.reason,
    };
  }

  const violations = [];
  const pushViolation = (filePath, rule, detail) => {
    violations.push({ path: filePath, rule, detail });
  };

  if (!Array.isArray(files) || files.length === 0) {
    pushViolation("(pr-files)", "empty-file-list", "PR 变更文件列表为空，按 fail-closed 拒绝");
    return {
      ok: false,
      isStitch: true,
      mode: "stitch",
      violations,
      netProdLines: 0,
      commitType: parseConventionalCommitType(title),
      summary: "PR 变更文件列表为空，按 fail-closed 拒绝",
    };
  }
  if (Number.isInteger(changedFilesCount) && changedFilesCount > files.length) {
    pushViolation(
      "(pr-files)",
      "truncated-file-list",
      `PR 变更文件数 (${changedFilesCount}) 大于已获取列表 (${files.length})`,
    );
  }

  const budgets = cfg.budgets ?? {};
  const maxFiles = Number(budgets.maxChangedFiles ?? 8);
  const maxNetDefault = Number(budgets.maxNetProdLinesDefault ?? 40);
  const maxNetEntropy = Number(budgets.maxNetProdLinesEntropyTypes ?? 0);
  const entropyTypes = Array.isArray(budgets.entropyCommitTypes) ? budgets.entropyCommitTypes : ["refactor", "chore"];

  if (files.length > maxFiles) {
    pushViolation("(pr-budget)", "max-changed-files", `变更文件数 ${files.length} 超过上限 ${maxFiles}`);
  }

  let netProdLines = 0;
  for (const entry of files) {
    const filename = normalizeTerritoryPath(entry?.filename);
    const prevFilename = entry?.previous_filename ? normalizeTerritoryPath(entry.previous_filename) : "";
    const statusRaw = String(entry?.status ?? "").trim();
    const statusLower = statusRaw.toLowerCase();

    if (!filename || !isTerritorySAllowedPath(entry?.filename, cfg)) {
      pushViolation(String(entry?.filename ?? "(empty)"), "outside-territory-s", "不在 Territory S 允许白名单内");
    }
    if (entry?.previous_filename && (!prevFilename || !isTerritorySAllowedPath(entry.previous_filename, cfg))) {
      pushViolation(
        String(entry.previous_filename),
        "outside-territory-s",
        "重命名源路径不在 Territory S 允许白名单内",
      );
    }

    const isTest =
      isTerritoryTestFile(entry?.filename, cfg) ||
      Boolean(entry?.previous_filename && isTerritoryTestFile(entry.previous_filename, cfg));
    if (isTest && statusLower !== "added" && statusLower !== "a") {
      pushViolation(
        filename || String(entry?.filename ?? "(unknown)"),
        "existing-test-immutable",
        `基线已有测试文件禁改/禁删/禁重命名（status=${statusRaw || "unknown"}），仅允许新增测试文件`,
      );
    }

    const displayPath = filename || String(entry?.filename ?? "(unknown)");
    const isRemoved = statusLower === "removed" || statusLower === "deleted" || statusLower === "d";
    const entryMode = String(entry?.mode ?? entry?.newMode ?? "").trim();
    const entryOldMode = String(entry?.oldMode ?? "").trim();
    const patchStr = typeof entry?.patch === "string" ? entry.patch : "";
    let isSymlink =
      entryMode === "120000" ||
      entryOldMode === "120000" ||
      SYMLINK_PATCH_MODE_RE.test(patchStr);
    let treeEntry = null;
    if (!isSymlink && !isRemoved && !patchStr && rootDir && headSha && filename) {
      treeEntry = readGitTreeEntryAtCommit(rootDir, headSha, filename);
      if (treeEntry.found && treeEntry.isSymlink) {
        isSymlink = true;
      }
    } else if (!isSymlink && !isRemoved && rootDir && headSha && filename && !entryMode) {
      const probe = readGitTreeEntryAtCommit(rootDir, headSha, filename);
      if (probe.found && probe.isSymlink) {
        isSymlink = true;
      }
    }

    if (isSymlink) {
      pushViolation(displayPath, "symlink-disallowed", "禁止在 Territory S 提交或修改 Git 软链接（mode 120000）");
    }

    const isBinaryStat = entry?.additions === null || entry?.deletions === null;
    if (patchStr.length > 0) {
      const patchHits = scanForbiddenStitchPatchAdditions(patchStr);
      for (const hit of patchHits) {
        pushViolation(displayPath, hit.rule, hit.detail);
      }
    } else if (!isRemoved && !isSymlink && !isBinaryStat) {
      const hasZeroAddedOrDeletedLines =
        entry?.additions === 0 &&
        entry?.deletions === 0 &&
        statusLower !== "added" &&
        statusLower !== "a";
      if (!hasZeroAddedOrDeletedLines) {
        const blobInfo =
          treeEntry ?? (rootDir && headSha && filename ? readGitTreeEntryAtCommit(rootDir, headSha, filename) : { found: false });
        if (blobInfo.found && !blobInfo.isSymlink) {
          if (blobInfo.isBinary) {
            pushViolation(displayPath, "binary-file-disallowed", "禁止提交二进制文件");
          } else {
            for (const hit of scanForbiddenStitchLines(blobInfo.text)) {
              pushViolation(displayPath, hit.rule, hit.detail);
            }
          }
        } else {
          const explicitZeroEmpty = entry?.size === 0 && Number(entry?.additions) === 0 && Number(entry?.deletions) === 0;
          if (!explicitZeroEmpty) {
            pushViolation(
              displayPath,
              "missing-patch-fail-closed",
              "缺少 entry.patch 且无法从本地 Git blob 回退扫描禁用标记，按 fail-closed 拒绝",
            );
          }
        }
      }
    }

    if (!isTest) {
      if (isBinaryStat) {
        pushViolation(displayPath, "binary-file-disallowed", "禁止提交二进制文件");
      } else {
        netProdLines += (Number(entry?.additions) || 0) - (Number(entry?.deletions) || 0);
      }
    }
  }

  const commitType = parseConventionalCommitType(title);
  if (commitType && entropyTypes.includes(commitType)) {
    if (netProdLines > maxNetEntropy) {
      pushViolation(
        "(pr-budget)",
        "entropy-net-growth",
        `${commitType} 类 PR 要求生产代码净增 <= ${maxNetEntropy} 行（实得 ${netProdLines >= 0 ? "+" : ""}${netProdLines}）`,
      );
    }
  } else if (netProdLines > maxNetDefault) {
    pushViolation(
      "(pr-budget)",
      "net-lines-budget",
      `生产代码净增 ${netProdLines >= 0 ? "+" : ""}${netProdLines} 行超过上限 +${maxNetDefault}`,
    );
  }

  const ok = violations.length === 0;
  const summary = ok
    ? `Territory S 校验通过（${files.length} 个文件，生产净变化 ${netProdLines >= 0 ? "+" : ""}${netProdLines} 行）`
    : violations
        .slice(0, 5)
        .map((v) => `${v.path} [${v.rule}]`)
        .join("、") + (violations.length > 5 ? ` 等共 ${violations.length} 处违规` : "");

  return { ok, isStitch: true, mode: "stitch", violations, netProdLines, commitType, summary };
}

function runGit(rootDir, args) {
  return execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function parseUnifiedPatchesByFile(diffText) {
  const patches = new Map();
  let curFile = null;
  let curLines = [];
  const flush = () => {
    if (curFile) patches.set(curFile, curLines.join("\n"));
    curFile = null;
    curLines = [];
  };
  for (const line of String(diffText ?? "").split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      flush();
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      curFile = m ? m[2] : null;
      continue;
    }
    if (!curFile) continue;
    if (line.startsWith("rename to ")) {
      curFile = line.slice("rename to ".length).trim();
    }
    curLines.push(line);
  }
  flush();
  return patches;
}

export function buildFilesFromGitRange(rootDir, baseRef, headRef) {
  const range = `${baseRef}...${headRef}`;
  const rawDiff = runGit(rootDir, ["-c", "core.quotepath=false", "diff", "--raw", "-M", "-z", range]);
  const numstatRaw = runGit(rootDir, ["-c", "core.quotepath=false", "diff", "--numstat", "-M", "-z", range]);
  const patchRaw = runGit(rootDir, ["-c", "core.quotepath=false", "diff", "-M", "-U0", range]);

  const statByFile = new Map();
  const numTokens = numstatRaw.split("\0");
  for (let i = 0; i < numTokens.length; i += 1) {
    const tok = numTokens[i];
    if (!tok) continue;
    const firstTab = tok.indexOf("\t");
    if (firstTab < 0) continue;
    const secondTab = tok.indexOf("\t", firstTab + 1);
    if (secondTab < 0) continue;
    const addRaw = tok.slice(0, firstTab);
    const delRaw = tok.slice(firstTab + 1, secondTab);
    const rest = tok.slice(secondTab + 1);
    let targetPath = rest;
    if (rest === "") {
      i += 1;
      i += 1;
      targetPath = numTokens[i] ?? "";
    }
    if (!targetPath) continue;
    statByFile.set(targetPath, {
      additions: addRaw === "-" ? null : Number.parseInt(addRaw, 10) || 0,
      deletions: delRaw === "-" ? null : Number.parseInt(delRaw, 10) || 0,
    });
  }

  const patchesByFile = parseUnifiedPatchesByFile(patchRaw);
  const files = [];
  const rawTokens = rawDiff.split("\0");
  const statusMap = { A: "added", M: "modified", D: "removed", R: "renamed", C: "copied", T: "typechange" };
  for (let i = 0; i < rawTokens.length; i += 1) {
    const metaTok = rawTokens[i];
    if (!metaTok || !metaTok.startsWith(":")) continue;
    const m = /^:(?:[0-7]{6}\s+)+([0-7]{6})\s+(?:[0-9a-f]+\s+)+([A-Z][A-Z0-9]*)$/.exec(metaTok);
    if (!m) {
      throw new Error(`Unrecognized git diff --raw metadata entry: ${metaTok}`);
    }
    const oldModeMatch = /^:([0-7]{6})\s+/.exec(metaTok);
    const oldMode = oldModeMatch ? oldModeMatch[1] : "";
    const [, mode, statusFull] = m;
    const code = statusFull[0];
    const isRenameOrCopy = code === "R" || code === "C";
    const previous_filename = isRenameOrCopy ? (rawTokens[++i] ?? "") : undefined;
    const filename = rawTokens[++i] ?? "";
    if (!filename) continue;
    if (!statByFile.has(filename)) {
      throw new Error(`Missing git numstat entry for ${filename}`);
    }
    const stat = statByFile.get(filename);
    const keyCandidates = previous_filename ? [filename, `${previous_filename} => ${filename}`] : [filename];
    let patch = "";
    for (const key of keyCandidates) {
      if (patchesByFile.has(key)) {
        patch = patchesByFile.get(key);
        break;
      }
    }
    files.push({
      filename,
      ...(previous_filename ? { previous_filename } : {}),
      status: statusMap[code] ?? code,
      mode,
      oldMode,
      additions: stat.additions,
      deletions: stat.deletions,
      patch,
    });
  }
  return files;
}

function parseCliArgs(argv) {
  const opts = { author: null, headRef: null, title: null, base: null, head: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--author" && argv[i + 1] !== undefined) opts.author = argv[++i];
    else if (a === "--head-ref" && argv[i + 1] !== undefined) opts.headRef = argv[++i];
    else if (a === "--title" && argv[i + 1] !== undefined) opts.title = argv[++i];
    else if (a === "--base" && argv[i + 1] !== undefined) opts.base = argv[++i];
    else if (a === "--head" && argv[i + 1] !== undefined) opts.head = argv[++i];
    else if (a === "--json") opts.json = true;
    else throw new Error(`Unknown CLI argument: ${a}`);
  }
  return opts;
}

function main() {
  const rootDir = resolveGitToplevel(process.cwd()) ?? process.cwd();
  const config = loadStitchTerritoryConfig(rootDir);
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[stitch-territory] ERROR — ${String(err)}`);
    process.exit(2);
  }

  let authorLogin = opts.author;
  let headRef = opts.headRef;
  let title = opts.title ?? "";
  let baseSha = opts.base;
  let headSha = opts.head;

  const eventPath = process.env.GITHUB_EVENT_PATH;
  if ((!authorLogin || !headRef) && eventPath && fs.existsSync(eventPath)) {
    try {
      const payload = JSON.parse(fs.readFileSync(eventPath, "utf8"));
      const pr = payload?.pull_request;
      if (pr) {
        authorLogin = authorLogin ?? pr?.user?.login ?? "";
        headRef = headRef ?? pr?.head?.ref ?? "";
        title = title || pr?.title || "";
        baseSha = baseSha ?? pr?.base?.sha ?? "";
        headSha = headSha ?? pr?.head?.sha ?? "";
      }
    } catch (err) {
      console.error(`[stitch-territory] ERROR — failed to parse GITHUB_EVENT_PATH: ${String(err)}`);
      process.exit(1);
    }
  }

  const actorRes = classifyPrActorAndBranch({ authorLogin: authorLogin ?? "", headRef: headRef ?? "", config });
  if (actorRes.mode === "non-stitch") {
    if (opts.json) console.log(JSON.stringify({ ok: true, isStitch: false, mode: "non-stitch" }));
    else console.log("[stitch-territory] PASS — 非 Stitch PR，跳过领地硬墙");
    process.exit(0);
  }
  if (!actorRes.ok) {
    if (opts.json) console.log(JSON.stringify({ ok: false, isStitch: actorRes.isStitch, mode: actorRes.mode, reason: actorRes.reason }));
    else console.error(`[stitch-territory] BLOCKED — ${actorRes.reason}`);
    process.exit(1);
  }

  if (!baseSha || !headSha) {
    console.error("[stitch-territory] BLOCKED — 缺少 base/head SHA，无法校验 Stitch PR 变更范围");
    process.exit(1);
  }

  let files;
  try {
    files = buildFilesFromGitRange(rootDir, baseSha, headSha);
  } catch (err) {
    console.error(`[stitch-territory] BLOCKED — git diff 失败：${String(err)}`);
    process.exit(1);
  }

  const res = evaluateStitchTerritoryDiff({
    rootDir,
    headSha,
    title,
    authorLogin: authorLogin ?? "",
    headRef: headRef ?? "",
    files,
    config,
  });
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.ok) {
    console.log(`[stitch-territory] PASS — ${res.summary}`);
  } else {
    console.error(`[stitch-territory] BLOCKED — ${res.summary}`);
    for (const v of res.violations) {
      console.error(`  - ${v.path} [${v.rule}]: ${v.detail}`);
    }
  }
  process.exit(res.ok ? 0 : 1);
}

if (isMainModule(import.meta.url)) {
  main();
}
