#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { normalizeTerritoryPath } from "./check-stitch-territory.mjs";
import { isMainModule, resolveGitToplevel } from "./verify-receipt.mjs";

const FORMAL_SCRIPT_RE = /^check-([a-z0-9-]+)\.mjs$/;
const BLUEPRINT_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const DEFAULT_BLUEPRINT_ID = "stitch-insights-intake";
const DEFAULT_DOC_PATH = "docs/blueprints/README.md";
const FALLBACK_LOCAL_TEST = "packages/cloud/src/__tests__/architecture-guards.test.ts";

const DEFAULT_BRAKES = Object.freeze({
  minCloudBundleHeadroomKiB: 15,
  maxConsecutiveNetLineGrowth: 2,
  maxAttemptsPerCard: 2,
  maxCardsPerRun: 5,
  maxWallSeconds: 14400,
  maxTotalTokens: 150000000,
});

const PACKAGE_DEFAULT_TESTS = Object.freeze([
  ["packages/admin", "packages/admin/src/__tests__/adminAndClients.test.ts"],
  ["packages/cloud", "packages/cloud/src/__tests__/architecture-guards.test.ts"],
  ["packages/workstation", "packages/workstation/src/__tests__/architecture-guards.test.ts"],
  ["packages/shared", "packages/shared/src/__tests__/business_clock_guard.test.ts"],
  ["packages/mp-weaver", "packages/mp-weaver/__tests__/utils.test.ts"],
  ["packages/mp-buyer", "packages/mp-buyer/__tests__/utils.test.ts"],
  ["scripts/blueprint", "scripts/blueprint/test_planner.py"],
  ["scripts/lint", "scripts/lint/__tests__/wxtz-oxlint-plugin.test.mjs"],
  ["scripts", "scripts/audit/__tests__/stitch_territory_hard_wall.test.mjs"],
]);

function normalizePathParts(rawPath) {
  const norm = normalizeTerritoryPath(rawPath);
  return norm ? norm.split("/").filter(Boolean) : [];
}

function pathMatchesPrefix(filePath, prefixPath) {
  const fileParts = normalizePathParts(filePath);
  const prefixParts = normalizePathParts(prefixPath);
  if (fileParts.length === 0 || prefixParts.length === 0 || fileParts.length < prefixParts.length) {
    return false;
  }
  for (let i = 0; i < prefixParts.length; i += 1) {
    if (fileParts[i] !== prefixParts[i]) return false;
  }
  return true;
}

function stripJsCommentsRough(src) {
  return String(src ?? "").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, " ");
}

function resolveLocalJsTsModule(rootDir, fromAbs, spec) {
  let base;
  if (spec === "@wxtz/shared") {
    base = path.join(rootDir, "packages/shared/src/index.ts");
  } else if (spec.startsWith("@wxtz/shared/")) {
    base = path.join(rootDir, "packages/shared/src", spec.slice("@wxtz/shared/".length));
  } else {
    base = path.resolve(path.dirname(fromAbs), spec);
  }
  const candidates = [base];
  if (/\.[cm]?js$/.test(base)) {
    candidates.push(
      base.replace(/\.js$/, ".ts"),
      base.replace(/\.js$/, ".tsx"),
      base.replace(/\.mjs$/, ".mts"),
      base.replace(/\.cjs$/, ".cts"),
    );
  }
  candidates.push(
    `${base}.ts`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.mts"),
    path.join(base, "index.js"),
  );
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
  }
  return null;
}

export function loadFormalModelFileMap(rootDir) {
  const formalDir = path.join(rootDir, "scripts/formal");
  const modelFiles = new Map();
  if (!fs.existsSync(formalDir)) return modelFiles;
  const resolvedRoot = path.resolve(rootDir);
  for (const name of fs.readdirSync(formalDir).sort()) {
    const m = FORMAL_SCRIPT_RE.exec(name);
    if (!m) continue;
    const slug = m[1];
    const src = fs.readFileSync(path.join(formalDir, name), "utf8");
    const files = new Set();
    const rootCodeFiles = [];

    for (const blockMatch of src.matchAll(/\bCOVERED_FILES\s*=[\s\S]*?\[([\s\S]*?)\]/g)) {
      for (const strMatch of blockMatch[1].matchAll(/["']([^"']+)["']/g)) {
        const norm = normalizeTerritoryPath(strMatch[1]);
        if (norm) {
          files.add(norm);
          rootCodeFiles.push(norm);
        }
      }
    }
    for (const blockMatch of src.matchAll(/\bTIER1_ALLOWED_SUPPORT_IMPORTS\s*=[\s\S]*?\[([\s\S]*?)\]/g)) {
      for (const strMatch of blockMatch[1].matchAll(/["']([^"']+)["']/g)) {
        const norm = normalizeTerritoryPath(strMatch[1]);
        if (norm) files.add(norm);
      }
    }
    for (const tier2Match of src.matchAll(/(?:file\s*:\s*|tier2Shell\(\s*)["']([^"']+)["']/g)) {
      const norm = normalizeTerritoryPath(tier2Match[1]);
      if (norm) files.add(norm);
    }

    const transBlockMatch = /TRANSITIVE_COVERED_PREFIXES\s*=\s*Object\.freeze\(\[([\s\S]*?)\]\)/.exec(src);
    if (transBlockMatch) {
      const prefixes = [...transBlockMatch[1].matchAll(/["']([^"']+)["']/g)]
        .map((hit) => hit[1].trim().replace(/\\/g, "/"))
        .filter(Boolean);
      const hubBlockMatch = /UNRELATED_HUB_IMPORTS\s*=\s*new\s+Set\(\[([\s\S]*?)\]\)/.exec(src);
      const unrelated = new Set(
        hubBlockMatch
          ? [...hubBlockMatch[1].matchAll(/["']([^"']+)["']/g)]
              .map((hit) => normalizeTerritoryPath(hit[1]))
              .filter(Boolean)
          : [],
      );
      const mutantsDir = path.join(rootDir, "formal", slug, "mutants");
      if (fs.existsSync(mutantsDir) && fs.statSync(mutantsDir).isDirectory()) {
        for (const mf of fs.readdirSync(mutantsDir).sort()) {
          if (mf.endsWith(".cfg") || mf.endsWith(".tla")) {
            files.add(`formal/${slug}/mutants/${mf}`);
          }
        }
      }
      const queue = [...rootCodeFiles];
      while (queue.length > 0 && prefixes.length > 0) {
        const rel = queue.shift();
        if (!rel || !/\.(?:[cm]?[tj]s|[tj]sx)$/.test(rel)) continue;
        const absFile = path.join(rootDir, rel);
        if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) continue;
        const cleaned = stripJsCommentsRough(fs.readFileSync(absFile, "utf8"));
        for (const impMatch of cleaned.matchAll(/(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)["']([^"']+)["']/g)) {
          const spec = impMatch[1];
          if (
            !spec.startsWith("./")
            && !spec.startsWith("../")
            && spec !== "@wxtz/shared"
            && !spec.startsWith("@wxtz/shared/")
          ) {
            continue;
          }
          const resolved = resolveLocalJsTsModule(rootDir, absFile, spec);
          if (!resolved) continue;
          const relFromRoot = path.relative(resolvedRoot, path.resolve(resolved)).replace(/\\/g, "/");
          const targetRel = normalizeTerritoryPath(relFromRoot);
          if (
            !targetRel
            || files.has(targetRel)
            || targetRel.includes("/__tests__/")
            || targetRel.includes("/__repro__/")
            || unrelated.has(targetRel)
          ) {
            continue;
          }
          if (prefixes.some((prefix) => targetRel.startsWith(prefix))) {
            files.add(targetRel);
            queue.push(targetRel);
          }
        }
      }
    } else if (/TRANSITIVE_COVERED_PREFIXES[\s\S]*?packages\/shared\/src\//.test(src)) {
      files.add("packages/shared/src/index.ts");
    }

    modelFiles.set(slug, files);
  }
  return modelFiles;
}

export function inferFormalModelsForFiles(files, modelFilesMap) {
  const matched = new Set();
  for (const raw of files) {
    const rel = normalizeTerritoryPath(raw);
    if (!rel) continue;
    for (const [slug, covered] of modelFilesMap.entries()) {
      for (const pattern of covered) {
        if (pathMatchesPrefix(pattern, rel) || pathMatchesPrefix(rel, pattern)) {
          matched.add(slug);
          break;
        }
      }
    }
  }
  return [...matched].sort();
}

function resolveDefaultLocalTests(rootDir, touchPaths, explicitTests) {
  if (Array.isArray(explicitTests)) {
    const normalizedExplicit = [...new Set(explicitTests.map(normalizeTerritoryPath).filter(Boolean))];
    if (normalizedExplicit.length > 0) return normalizedExplicit;
  }
  const candidates = [];
  for (const tp of touchPaths) {
    let matchedCand = null;
    for (const [prefix, defaultTest] of PACKAGE_DEFAULT_TESTS) {
      if (pathMatchesPrefix(tp, prefix) || pathMatchesPrefix(prefix, tp)) {
        matchedCand = defaultTest;
        break;
      }
    }
    candidates.push(matchedCand ?? FALLBACK_LOCAL_TEST);
  }
  const uniqueCandidates = [...new Set(candidates)];
  const existing = uniqueCandidates.filter((rel) => {
    const abs = path.join(rootDir, rel);
    return fs.existsSync(abs) && fs.statSync(abs).isFile();
  });
  if (existing.length > 0) return existing;
  const fallbackAbs = path.join(rootDir, FALLBACK_LOCAL_TEST);
  if (fs.existsSync(fallbackAbs) && fs.statSync(fallbackAbs).isFile()) {
    return [FALLBACK_LOCAL_TEST];
  }
  return uniqueCandidates.length > 0 ? uniqueCandidates : [FALLBACK_LOCAL_TEST];
}

function slugifyId(raw, idx) {
  const cleaned = String(raw ?? `insight-${idx + 1}`)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return `stitch-${cleaned || `insight-${idx + 1}`}`;
}

function uniqueCardId(baseId, usedIds) {
  if (!usedIds.has(baseId)) {
    usedIds.add(baseId);
    return baseId;
  }
  let suffix = 2;
  while (usedIds.has(`${baseId}-${suffix}`)) suffix += 1;
  const candidate = `${baseId}-${suffix}`;
  usedIds.add(candidate);
  return candidate;
}

function sanitizeBlueprintId(raw) {
  const cleaned = String(raw ?? DEFAULT_BLUEPRINT_ID)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return BLUEPRINT_ID_RE.test(cleaned) ? cleaned : DEFAULT_BLUEPRINT_ID;
}

export function buildBlueprintCardsFromInsights(rootDir, insights = [], opts = {}) {
  const modelMap = opts.modelFilesMap ?? loadFormalModelFileMap(rootDir);
  const hasIncompleteModelMap = [...modelMap.values()].some((covered) => !(covered instanceof Set) || covered.size === 0);
  const docPath = normalizeTerritoryPath(opts.docPath) || DEFAULT_DOC_PATH;
  const usedIds = new Set();
  const cards = [];
  for (let i = 0; i < insights.length; i += 1) {
    const item = insights[i];
    if (!item || typeof item !== "object") continue;
    const touchPaths = [...new Set((Array.isArray(item.files) ? item.files : []).map(normalizeTerritoryPath).filter(Boolean))];
    if (touchPaths.length === 0) continue;
    const category = String(item.category ?? "entropy").trim().toLowerCase() || "entropy";
    const isEntropy = category.includes("entropy") || category.includes("cleanup") || category.includes("dead") || category.includes("slim");
    const formalModels = inferFormalModelsForFiles(touchPaths, modelMap);
    const idSource =
      item.id !== null && item.id !== undefined && String(item.id).trim() !== "" ? item.id : item.title;
    const id = uniqueCardId(slugifyId(idSource, i), usedIds);
    const title = String(item.title ?? id).trim() || id;
    const goal = String(item.summary ?? item.goal ?? title).trim() || title;
    const specRef = String(item.specRef ?? "").trim() || `${docPath} (${id})`;
    const acceptanceSummary = String(item.acceptanceSummary ?? "").trim() || goal;
    const localTests = resolveDefaultLocalTests(rootDir, touchPaths, item.localTests);
    cards.push({
      id,
      title,
      branch: `${isEntropy ? "refactor" : "fix"}/${id}`,
      mode: "optional",
      status: "todo",
      profile: isEntropy ? "light" : "standard",
      dependsOn: [],
      touchPaths,
      localTests,
      formalModels,
      allowNetGrowth: !isEntropy,
      requiresHumanGate: formalModels.length > 0 || hasIncompleteModelMap,
      specRef,
      acceptanceSummary,
      goal,
      sourceInsightId: String(item.id ?? ""),
      category,
    });
  }
  return cards;
}

export function buildBlueprintManifestFromInsights(rootDir, insights = [], opts = {}) {
  const docPath = normalizeTerritoryPath(opts.docPath) || DEFAULT_DOC_PATH;
  const blueprintId = sanitizeBlueprintId(opts.blueprintId);
  const mergeMode = opts.mergeMode === "local" || opts.mergeMode === "cloud" ? opts.mergeMode : "auto";
  const rawCards = buildBlueprintCardsFromInsights(rootDir, insights, { ...opts, docPath });
  const rawBrakes = opts.brakes && typeof opts.brakes === "object" ? opts.brakes : {};
  const brakes = {
    minCloudBundleHeadroomKiB:
      typeof rawBrakes.minCloudBundleHeadroomKiB === "number" && rawBrakes.minCloudBundleHeadroomKiB >= 0
        ? rawBrakes.minCloudBundleHeadroomKiB
        : DEFAULT_BRAKES.minCloudBundleHeadroomKiB,
    maxConsecutiveNetLineGrowth:
      Number.isInteger(rawBrakes.maxConsecutiveNetLineGrowth) && rawBrakes.maxConsecutiveNetLineGrowth >= 1
        ? rawBrakes.maxConsecutiveNetLineGrowth
        : DEFAULT_BRAKES.maxConsecutiveNetLineGrowth,
    maxAttemptsPerCard:
      Number.isInteger(rawBrakes.maxAttemptsPerCard) && rawBrakes.maxAttemptsPerCard >= 1
        ? rawBrakes.maxAttemptsPerCard
        : DEFAULT_BRAKES.maxAttemptsPerCard,
    maxCardsPerRun:
      Number.isInteger(rawBrakes.maxCardsPerRun) && rawBrakes.maxCardsPerRun >= 1
        ? rawBrakes.maxCardsPerRun
        : Math.max(DEFAULT_BRAKES.maxCardsPerRun, rawCards.length || 1),
    maxWallSeconds:
      Number.isInteger(rawBrakes.maxWallSeconds) && rawBrakes.maxWallSeconds >= 60
        ? rawBrakes.maxWallSeconds
        : DEFAULT_BRAKES.maxWallSeconds,
    maxTotalTokens:
      Number.isInteger(rawBrakes.maxTotalTokens) && rawBrakes.maxTotalTokens >= 10000
        ? rawBrakes.maxTotalTokens
        : DEFAULT_BRAKES.maxTotalTokens,
  };
  const cards = rawCards.map((c) => {
    const noteParts = [];
    if (c.category) noteParts.push(`category=${c.category}`);
    if (c.sourceInsightId) noteParts.push(`sourceInsightId=${c.sourceInsightId}`);
    if (c.goal && c.goal !== c.acceptanceSummary) noteParts.push(`goal=${c.goal}`);
    const schemaCard = {
      id: c.id,
      title: c.title,
      mode: c.mode,
      status: c.status,
      profile: c.profile,
      allowNetGrowth: c.allowNetGrowth,
      dependsOn: c.dependsOn,
      touchPaths: c.touchPaths,
      formalModels: c.formalModels,
      localTests: c.localTests,
      branch: c.branch,
      requiresHumanGate: c.requiresHumanGate,
      specRef: c.specRef,
      acceptanceSummary: c.acceptanceSummary,
    };
    if (noteParts.length > 0) {
      schemaCard.note = noteParts.join("; ");
    }
    return schemaCard;
  });
  return {
    schemaVersion: 1,
    blueprintId,
    docPath,
    mergeMode,
    brakes,
    cards,
  };
}

function parseArgs(argv) {
  const opts = { input: null, stdin: false, blueprintId: DEFAULT_BLUEPRINT_ID, docPath: DEFAULT_DOC_PATH };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--input" && argv[i + 1]) opts.input = argv[++i];
    else if (a === "--blueprint-id" && argv[i + 1]) opts.blueprintId = argv[++i];
    else if (a === "--doc-path" && argv[i + 1]) opts.docPath = argv[++i];
    else if (a === "--stdin") opts.stdin = true;
    else if (a === "-h" || a === "--help") {
      console.log(
        "Usage: npm run stitch:intake-insights -- --input <insights.json> | --stdin [--blueprint-id <id>] [--doc-path <rel>]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI argument: ${a}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rootDir = resolveGitToplevel(process.cwd()) ?? process.cwd();
  let raw = "";
  if (opts.stdin) {
    raw = fs.readFileSync(0, "utf8");
  } else if (opts.input) {
    raw = fs.readFileSync(path.resolve(opts.input), "utf8");
  } else {
    throw new Error("Pass --input <file.json> or --stdin");
  }
  const parsed = JSON.parse(raw);
  const insights = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.insights) ? parsed.insights : [];
  const manifest = buildBlueprintManifestFromInsights(rootDir, insights, {
    blueprintId: opts.blueprintId,
    docPath: opts.docPath,
  });
  console.log(JSON.stringify(manifest, null, 2));
}

if (isMainModule(import.meta.url)) {
  main();
}
