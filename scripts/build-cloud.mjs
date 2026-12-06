#!/usr/bin/env node
/**
 * Builds the standalone deployable CloudBase function artifact (`dist/cloud/wxtz-api/`).
 * Uses Node v22 native `module.stripTypeScriptTypes` (zero offline npm dependencies required)
 * to emit self-contained standard JavaScript modules + CJS `exports.main` / `exports.doctor` entrypoint,
 * and verifies bundle size (< 1.5 MB) and child-process cold start (< 150 ms).
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "dist/cloud/wxtz-api");

function walkSourceTs(srcRoot) {
  const files = [];
  function walk(cur) {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.name === "__tests__" || ent.name.startsWith(".")) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(".ts")) files.push(full);
    }
  }
  walk(srcRoot);
  return files;
}

function rewriteImports(jsCode, depthFromOutRoot) {
  const sharedPrefix = depthFromOutRoot === 0 ? "./shared/index.mjs" : `${"../".repeat(depthFromOutRoot)}shared/index.mjs`;
  return jsCode
    // Remove pure whitespace lines emitted by stripTypeScriptTypes (~10% smaller bundle)
    .replace(/^[ \t]+$/gm, "")
    .replace(/(from\s+["'])@wxtz\/shared(["'])/g, `$1${sharedPrefix}$2`)
    .replace(/(import\s*\(\s*["'])@wxtz\/shared(["']\s*\))/g, `$1${sharedPrefix}$2`)
    .replace(/(from\s+["'](?:\.\.?\/[^"']+))\.ts(["'])/g, "$1.mjs$2")
    .replace(/(^\s*import\s+["'](?:\.\.?\/[^"']+))\.ts(["'])/gm, "$1.mjs$2")
    .replace(/(import\s*\(\s*["'](?:\.\.?\/[^"']+))\.ts(["']\s*\))/g, "$1.mjs$2");
}

function compileTree(srcDir, outSubdir) {
  const tsFiles = walkSourceTs(srcDir);
  for (const absTs of tsFiles) {
    const rel = path.relative(srcDir, absTs);
    const outRel = rel.replace(/\.ts$/, ".mjs");
    const dest = path.join(OUT_DIR, outSubdir, outRel);
    const relFromOutRoot = path.relative(OUT_DIR, path.dirname(dest));
    const depth = relFromOutRoot === "" ? 0 : relFromOutRoot.split(path.sep).length;

    const tsSource = fs.readFileSync(absTs, "utf8");
    const stripped = stripTypeScriptTypes(tsSource, { mode: "strip" });
    const rewritten = rewriteImports(stripped, depth);

    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, rewritten, "utf8");
  }
}

function computeDirBytes(dir) {
  let total = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) total += computeDirBytes(full);
    else if (ent.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

export function buildCloudArtifact() {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  compileTree(path.join(ROOT, "packages/shared/src"), "shared");
  compileTree(path.join(ROOT, "packages/cloud/src"), "cloud");

  // ESM entry wrapper with built-in `doctor` self-check & lazy SDK loader (`wx-server-sdk` or `@cloudbase/node-sdk`)
  const entryMjs = `import { ALL_COLLECTION_NAMES } from "./shared/index.mjs";
import { InMemoryDb, createCloudMainHandler, createMockExternalPorts, dispatchCloudAction } from "./cloud/index.mjs";

let cachedHandlerPromise = null;

export async function doctor() {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const probe = await dispatchCloudAction(
    { db, ports, app: "mp-buyer", openid: "oid_doctor", adminJwtSecret: "wxtz-doctor-ephemeral-secret-2026" },
    "buyer.listCatalog",
    {},
  );
  return {
    ok: probe.ok === true,
    collections: ALL_COLLECTION_NAMES.length,
    catalogOk: probe.ok,
  };
}

async function createTcbCloudAdapter() {
  const mod = await import("@cloudbase/node-sdk");
  const tcb = mod.default ?? mod;
  let app = null;
  const resolvedEnv = process.env.WXTZ_TCB_ENV_ID || process.env.TCB_ENV || process.env.SCF_NAMESPACE || tcb.SYMBOL_CURRENT_ENV;
  return {
    DYNAMIC_CURRENT_ENV: resolvedEnv,
    init(opts) {
      const env = opts?.env || resolvedEnv;
      const accessKey = String(process.env.WXTZ_CLOUDBASE_APIKEY || process.env.CLOUDBASE_APIKEY || "").trim() || undefined;
      app = tcb.init({ env, ...(accessKey ? { accessKey } : {}) });
    },
    database() {
      return app.database();
    },
    getWXContext() {
      return {};
    },
    async getTempFileURL(opts) {
      if (typeof app?.getTempFileURL === "function") {
        return app.getTempFileURL(opts);
      }
      return { fileList: [] };
    },
  };
}

function getOrInitHandler() {
  if (!cachedHandlerPromise) {
    cachedHandlerPromise = (async () => {
      const useTcbSdk = String(process.env.WXTZ_CLOUD_SDK || "").trim().toLowerCase() === "tcb";
      if (useTcbSdk) {
        const tcbAdapter = await createTcbCloudAdapter();
        return createCloudMainHandler({ wxCloud: tcbAdapter, sdkFlavor: "tcb" });
      }
      const mod = await import("wx-server-sdk");
      const wxCloud = mod.default ?? mod;
      return createCloudMainHandler({ wxCloud, sdkFlavor: "wx" });
    })().catch((err) => {
      cachedHandlerPromise = null;
      throw err;
    });
  }
  return cachedHandlerPromise;
}

export async function main(event = {}, _context = {}) {
  if (event?.action === "__doctor") {
    return { ok: true, data: await doctor() };
  }
  const handler = await getOrInitHandler();
  return handler(event);
}
`;
  fs.writeFileSync(path.join(OUT_DIR, "entry.mjs"), entryMjs, "utf8");

  // Standard CommonJS `index.js` entrypoint required by Tencent CloudBase Node.js runtime
  const indexJs = `"use strict";
let entryPromise = null;
function loadEntry() {
  if (!entryPromise) {
    entryPromise = import("./entry.mjs").catch((err) => {
      entryPromise = null;
      throw err;
    });
  }
  return entryPromise;
}
exports.doctor = async function doctor() {
  const m = await loadEntry();
  return m.doctor();
};
exports.main = async function main(event, context) {
  const m = await loadEntry();
  return m.main(event, context);
};
`;
  fs.writeFileSync(path.join(OUT_DIR, "index.js"), indexJs, "utf8");

  const pkgJson = {
    name: "wxtz-api",
    version: "0.1.0",
    private: true,
    main: "index.js",
    engines: { node: ">=18.0.0" },
    dependencies: {
      "@cloudbase/node-sdk": "^4.2.1",
      "wx-server-sdk": "~2.6.3",
    },
  };
  fs.writeFileSync(path.join(OUT_DIR, "package.json"), JSON.stringify(pkgJson, null, 2) + "\n", "utf8");

  const totalBytes = computeDirBytes(OUT_DIR);
  const maxBytes = Math.floor(1.5 * 1024 * 1024);
  if (totalBytes > maxBytes) {
    throw new Error(`Cloud bundle size ${totalBytes} bytes exceeds 1.5 MB limit (${maxBytes} bytes)`);
  }

  // Child-process cold-start verification against built CJS entrypoint
  const coldProbe = execFileSync(
    process.execPath,
    [
      "-e",
      `const t0 = performance.now(); const fn = require(${JSON.stringify(path.join(OUT_DIR, "index.js"))}); fn.main({ action: "__doctor" }).then((res) => { const coldMs = Number((performance.now() - t0).toFixed(2)); if (!res.ok || !res.data.ok) process.exit(1); console.log(JSON.stringify({ ok: true, coldMs, data: res.data })); }).catch((err) => { console.error(err); process.exit(1); });`,
    ],
    { encoding: "utf8" },
  );
  const probeResult = JSON.parse(coldProbe.trim());
  if (probeResult.coldMs > 150) {
    throw new Error(`Cloud bundle cold start ${probeResult.coldMs}ms exceeds 150ms budget`);
  }

  return {
    ok: true,
    outDir: OUT_DIR,
    totalBytes,
    totalKb: Number((totalBytes / 1024).toFixed(2)),
    coldStartMs: probeResult.coldMs,
    collections: probeResult.data.collections,
  };
}

const isCli =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const res = buildCloudArtifact();
  console.log(JSON.stringify(res, null, 2));
}
