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
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scanJsTsModuleSpecifiers } from "./audit/js-lexer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT_DIR = path.join(ROOT, "dist/cloud/wxtz-api");
const BLACKLISTED_ARTIFACT_RE = /(?:inMemoryDb|worldInvariants|mockPorts|csvParsers|worktreePorts|workstation)/i;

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

    const blacklistedFiles = mjsFiles
      .map((f) => path.relative(absOutDir, f).replace(/\\/g, "/"))
      .filter((rel) => BLACKLISTED_ARTIFACT_RE.test(rel));
    if (blacklistedFiles.length > 0) {
      throw new Error(`Cloud artifact contains blacklisted non-production module(s):\n  - ${blacklistedFiles.join("\n  - ")}`);
    }

    const importStart = performance.now();
    const importFailures = [];
    const missingDynamicTargets = [];
    for (const file of mjsFiles) {
      const src = fs.readFileSync(file, "utf8");
      const { specifiers } = scanJsTsModuleSpecifiers(src);
      for (const s of specifiers) {
        if (s.kind !== "dynamic") continue;
        const spec = s.cleanSpec;
        if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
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
  let cli;
  try {
    cli = parseArgs({
      args: process.argv.slice(2),
      options: {
        dir: { type: "string" },
        "max-cold-ms": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (err) {
    console.error(`[smoke:cloud] Invalid CLI arguments: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const targetDir = cli.values.dir ?? DEFAULT_OUT_DIR;
  const maxColdStartMs = cli.values["max-cold-ms"] !== undefined ? Number(cli.values["max-cold-ms"]) : 500;
  smokeCloudArtifact(targetDir, { maxColdStartMs })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(`[smoke:cloud] FAILED — ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
