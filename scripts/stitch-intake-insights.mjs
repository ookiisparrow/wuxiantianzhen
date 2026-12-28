#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeTerritoryPath } from "./check-stitch-territory.mjs";
import { isMainModule, resolveGitToplevel } from "./verify-receipt.mjs";

const FORMAL_SCRIPT_RE = /^check-([a-z0-9-]+)\.mjs$/;

export function loadFormalModelFileMap(rootDir) {
  const formalDir = path.join(rootDir, "scripts/formal");
  const modelFiles = new Map();
  if (!fs.existsSync(formalDir)) return modelFiles;
  for (const name of fs.readdirSync(formalDir).sort()) {
    const m = FORMAL_SCRIPT_RE.exec(name);
    if (!m) continue;
    const slug = m[1];
    const src = fs.readFileSync(path.join(formalDir, name), "utf8");
    const files = new Set();
    for (const blockMatch of src.matchAll(/(?:COVERED_FILES|TIER1_ALLOWED_SUPPORT_IMPORTS)\s*=[\s\S]*?\[([\s\S]*?)\]/g)) {
      for (const strMatch of blockMatch[1].matchAll(/"([^"]+)"/g)) {
        const norm = normalizeTerritoryPath(strMatch[1]);
        if (norm) files.add(norm);
      }
    }
    for (const tier2Match of src.matchAll(/file\s*:\s*"([^"]+)"/g)) {
      const norm = normalizeTerritoryPath(tier2Match[1]);
      if (norm) files.add(norm);
    }
    if (src.includes("TRANSITIVE_COVERED_PREFIXES")) {
      files.add("packages/cloud/src/");
      files.add("packages/shared/src/");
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
        if (pattern.endsWith("/") ? rel.startsWith(pattern) : rel === pattern) {
          matched.add(slug);
          break;
        }
      }
    }
  }
  return [...matched].sort();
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

export function buildBlueprintCardsFromInsights(rootDir, insights = [], opts = {}) {
  const modelMap = opts.modelFilesMap ?? loadFormalModelFileMap(rootDir);
  const hasIncompleteModelMap = [...modelMap.values()].some((covered) => !(covered instanceof Set) || covered.size === 0);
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
    cards.push({
      id,
      title: String(item.title ?? id).trim(),
      branch: `${isEntropy ? "refactor" : "fix"}/${id}`,
      mode: "optional",
      status: "todo",
      dependsOn: [],
      touchPaths,
      localTests: [],
      formalModels,
      allowNetGrowth: !isEntropy,
      requiresHumanGate: formalModels.length > 0 || hasIncompleteModelMap,
      goal: String(item.summary ?? item.title ?? "").trim(),
      sourceInsightId: String(item.id ?? ""),
      category,
    });
  }
  return cards;
}

function parseArgs(argv) {
  const opts = { input: null, stdin: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--input" && argv[i + 1]) opts.input = argv[++i];
    else if (a === "--stdin") opts.stdin = true;
    else if (a === "-h" || a === "--help") {
      console.log("Usage: npm run stitch:intake-insights -- --input <insights.json> | --stdin");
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
  const cards = buildBlueprintCardsFromInsights(rootDir, insights);
  console.log(JSON.stringify({ schemaVersion: 1, cards }, null, 2));
}

if (isMainModule(import.meta.url) && process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
