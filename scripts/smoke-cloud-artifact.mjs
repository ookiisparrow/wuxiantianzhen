#!/usr/bin/env node
/**
 * Runtime compatibility smoke check for the compiled `dist/cloud/wxtz-api`
 * CloudBase artifact. Designed to run under Node 20.19 (matching
 * `cloudbaserc.prod.json` runtime `Nodejs20.19`) with zero Node 22-only APIs.
 *
 * Verifies:
 *  1. Required entrypoint files exist (`index.js`, `entry.mjs`, `package.json`)
 *  2. Every compiled `.mjs` module loads cleanly via ESM `import()` (catches
 *     broken relative import rewrites and top-level runtime incompatibilities)
 *  3. CJS `index.js` boots and answers `{ action: "__doctor" }` cleanly
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decodeJsStringLiteral, tokenizeJsTs } from "./audit/js-lexer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT_DIR = path.join(ROOT, "dist/cloud/wxtz-api");

function stripSpecifierQueryHash(spec) {
  return spec.replace(/[?#][\s\S]*$/, "");
}

function findMatchingDelim(tokens, openIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== "punct") continue;
    if (tok.value === openVal) depth += 1;
    else if (tok.value === closeVal) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function unwrapParenTokens(tokens, startIdx, endIdx) {
  let s = startIdx;
  let e = endIdx;
  while (
    e - s >= 2 &&
    tokens[s]?.type === "punct" &&
    tokens[s].value === "(" &&
    findMatchingDelim(tokens, s, "(", ")") === e - 1
  ) {
    s += 1;
    e -= 1;
  }
  return { startIdx: s, endIdx: e };
}

function collectDynamicRelativeSpecifiers(src) {
  const { tokens } = tokenizeJsTs(src);
  const specs = [];
  const containerKinds = [];
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    if (tok.type === "punct") {
      if (tok.value === "(") containerKinds.push("paren");
      else if (tok.value === ")") { if (containerKinds[containerKinds.length - 1] === "paren") containerKinds.pop(); }
      else if (tok.value === "[") containerKinds.push("bracket");
      else if (tok.value === "]") { if (containerKinds[containerKinds.length - 1] === "bracket") containerKinds.pop(); }
      else if (tok.value === "{") containerKinds.push(tok.braceKind ?? "block");
      else if (tok.value === "}") {
        if (containerKinds.length > 0 && containerKinds[containerKinds.length - 1] !== "paren" && containerKinds[containerKinds.length - 1] !== "bracket") {
          containerKinds.pop();
        }
      }
      continue;
    }
    if (tok.type !== "ident" || tok.isPropertyAccess || tok.value !== "import") continue;
    if (tokens[t + 1]?.type !== "punct" || tokens[t + 1].value !== "(") continue;
    const closeIdx = findMatchingDelim(tokens, t + 1, "(", ")");
    if (closeIdx < 0) continue;
    let nestedParen = 0;
    let nestedBrace = 0;
    let nestedBracket = 0;
    let commaIdx = -1;
    for (let k = t + 2; k < closeIdx; k += 1) {
      const inner = tokens[k];
      if (inner.type !== "punct") continue;
      if (inner.value === "(") nestedParen += 1;
      else if (inner.value === ")") nestedParen -= 1;
      else if (inner.value === "{") nestedBrace += 1;
      else if (inner.value === "}") nestedBrace -= 1;
      else if (inner.value === "[") nestedBracket += 1;
      else if (inner.value === "]") nestedBracket -= 1;
      else if (inner.value === "," && nestedParen === 0 && nestedBrace === 0 && nestedBracket === 0) {
        commaIdx = k;
        break;
      }
    }
    const firstArgEnd = commaIdx >= 0 ? commaIdx : closeIdx;
    const { startIdx, endIdx } = unwrapParenTokens(tokens, t + 2, firstArgEnd);
    const firstTok = endIdx > startIdx ? tokens[startIdx] : null;
    const enclosing = containerKinds[containerKinds.length - 1] ?? null;
    if (
      (enclosing === "object" || enclosing === "class") &&
      tokens[closeIdx + 1]?.type === "punct" &&
      tokens[closeIdx + 1].value === "{" &&
      firstTok?.type !== "string" &&
      firstTok?.type !== "template" &&
      firstTok?.type !== "template_head"
    ) {
      continue;
    }
    if (endIdx - startIdx !== 1 || !firstTok || (firstTok.type !== "string" && firstTok.type !== "template")) continue;
    const cooked = decodeJsStringLiteral(firstTok.value);
    if (!cooked) continue;
    const spec = stripSpecifierQueryHash(cooked);
    if (spec.startsWith("./") || spec.startsWith("../")) specs.push(spec);
  }
  return specs;
}

function collectMjsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collectMjsFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith(".mjs")) out.push(full);
  }
  return out.sort();
}

export async function smokeCloudArtifact(outDir = DEFAULT_OUT_DIR, opts = {}) {
  const maxColdStartMs = Number(opts.maxColdStartMs ?? 500);
  const absOutDir = path.resolve(outDir);

  for (const requiredFile of ["index.js", "entry.mjs", "package.json"]) {
    const abs = path.join(absOutDir, requiredFile);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required cloud artifact file: ${abs} (run npm run build:cloud first)`);
    }
  }

  const prevNodeEnv = process.env.NODE_ENV;
  if (prevNodeEnv === "production" || !prevNodeEnv) {
    process.env.NODE_ENV = "test";
  }

  try {
    const mjsFiles = collectMjsFiles(absOutDir);
    if (mjsFiles.length === 0) {
      throw new Error(`No .mjs files found under ${absOutDir}`);
    }

    const importStart = performance.now();
    const importFailures = [];
    const missingDynamicTargets = [];
    for (const file of mjsFiles) {
      const src = fs.readFileSync(file, "utf8");
      for (const spec of collectDynamicRelativeSpecifiers(src)) {
        const target = path.resolve(path.dirname(file), spec);
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          const rel = path.relative(absOutDir, file).replace(/\\/g, "/");
          missingDynamicTargets.push(`${rel} -> ${spec}`);
        }
      }
      try {
        await import(pathToFileURL(file).href);
      } catch (err) {
        const rel = path.relative(absOutDir, file).replace(/\\/g, "/");
        const msg = err instanceof Error ? err.message : String(err);
        importFailures.push(`${rel}: ${msg}`);
      }
    }
    const importMs = Number((performance.now() - importStart).toFixed(2));
    if (missingDynamicTargets.length > 0) {
      throw new Error(`Cloud artifact dynamic import target missing on ${missingDynamicTargets.length} reference(s):\n  - ${missingDynamicTargets.join("\n  - ")}`);
    }
    if (importFailures.length > 0) {
      throw new Error(`Cloud artifact ESM import smoke failed on ${importFailures.length} file(s) under ${process.version}:\n  - ${importFailures.join("\n  - ")}`);
    }

    const require = createRequire(import.meta.url);
    const entryPath = path.join(absOutDir, "index.js");
    delete require.cache[entryPath];

    const coldStart = performance.now();
    const fn = require(entryPath);
    if (typeof fn?.main !== "function") {
      throw new Error(`Cloud artifact ${entryPath} does not export main()`);
    }
    const doctorResp = await fn.main({ action: "__doctor" });
    const coldStartMs = Number((performance.now() - coldStart).toFixed(2));

    if (!doctorResp?.ok || !doctorResp?.data?.ok) {
      throw new Error(`Cloud artifact __doctor probe failed: ${JSON.stringify(doctorResp)}`);
    }
    if (coldStartMs > maxColdStartMs) {
      throw new Error(`Cloud artifact cold start ${coldStartMs}ms exceeded ${maxColdStartMs}ms smoke budget`);
    }

    return {
      ok: true,
      nodeVersion: process.version,
      outDir: absOutDir,
      mjsCount: mjsFiles.length,
      importMs,
      coldStartMs,
      collections: doctorResp.data.collections ?? null,
    };
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
}

const isCli = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const args = process.argv.slice(2);
  let targetDir = DEFAULT_OUT_DIR;
  let maxColdStartMs = 500;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--dir" && args[i + 1]) targetDir = args[i + 1];
    if (args[i]?.startsWith("--dir=")) targetDir = args[i].slice("--dir=".length);
    if (args[i] === "--max-cold-ms" && args[i + 1]) maxColdStartMs = Number(args[i + 1]);
  }
  smokeCloudArtifact(targetDir, { maxColdStartMs })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(`[smoke:cloud] FAILED — ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
