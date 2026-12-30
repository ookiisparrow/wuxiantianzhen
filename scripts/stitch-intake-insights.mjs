#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs as parseNodeArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { normalizeTerritoryPath } from "./check-stitch-territory.mjs";
import { isMainModule, resolveGitToplevel } from "./verify-receipt.mjs";

const PLANNER_SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "blueprint/planner.py");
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

export function loadFormalModelFileMap(rootDir) {
  const stdout = execFileSync(
    "python3",
    [PLANNER_SCRIPT_PATH, "--dump-formal-coverage", "--json", "--repo-root", path.resolve(rootDir)],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("planner.py --dump-formal-coverage --json returned non-object JSON");
  }
  const modelFiles = new Map();
  for (const [slug, files] of Object.entries(parsed)) {
    if (!Array.isArray(files) || files.some((item) => typeof item !== "string")) {
      throw new Error(`planner.py --dump-formal-coverage --json returned invalid file list for ${slug}`);
    }
    const normalized = new Set();
    for (const raw of files) {
      const norm = normalizeTerritoryPath(raw);
      if (norm) normalized.add(norm);
    }
    modelFiles.set(slug, normalized);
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
        : DEFAULT_BRAKES.maxCardsPerRun,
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
  const { values } = parseNodeArgs({
    args: argv,
    options: {
      input: { type: "string" },
      "blueprint-id": { type: "string", default: DEFAULT_BLUEPRINT_ID },
      "doc-path": { type: "string", default: DEFAULT_DOC_PATH },
      stdin: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) {
    console.log("Usage: npm run stitch:intake-insights -- --input <insights.json> | --stdin [--blueprint-id <id>] [--doc-path <rel>]");
    process.exit(0);
  }
  return { input: values.input ?? null, stdin: values.stdin, blueprintId: values["blueprint-id"], docPath: values["doc-path"] };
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
