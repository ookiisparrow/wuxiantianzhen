import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import * as browserSessionMod from "../browserSession.ts";
import { BrowserSession } from "../browserSession.ts";
import { evalInPage } from "../ego/in-page/pageCommon.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import * as archGuardsMod from "./architecture-guards.test.ts";
import { createFakeEgoBin, makeDraftSpec, withTempDir } from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INPAGE_DIR = path.join(SRC_DIR, "ego/in-page");
const INPAGE_TSCONFIG = path.join(ROOT, "packages/workstation/tsconfig.inpage.json");
const TSC_BIN = path.join(ROOT, "node_modules/typescript/bin/tsc");
const LEXER_PATH = path.join(ROOT, "scripts/audit/js-lexer.mjs");
const EXCLUDE_DIRS = new Set(["__tests__", "__repro__", "node_modules", "dist"]);

type JsLexerModule = {
  lexJsTs: (src: string) => {
    codeNoComments: string;
    codeOnly: string;
    templateBodies: Array<{ startLine: number; raw: string }>;
  };
};

type VirtualSourceFile = {
  readonly rel: string;
  readonly raw: string;
};

type GuardScannerFn = (files: readonly VirtualSourceFile[]) => Promise<string[]> | string[];

async function loadLexer(): Promise<JsLexerModule> {
  return (await import(pathToFileURL(LEXER_PATH).href)) as JsLexerModule;
}

function walkProdTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkProdTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

function loadRealWorkstationProdSources(): VirtualSourceFile[] {
  return walkProdTsFiles(SRC_DIR).map((abs) => ({
    rel: path.relative(SRC_DIR, abs).replace(/\\/g, "/"),
    raw: fs.readFileSync(abs, "utf8"),
  }));
}

function resolveGuardScanners(): {
  scanTransport: GuardScannerFn;
  scanSessionCtors: GuardScannerFn;
} {
  const sessionRec = browserSessionMod as Record<string, unknown>;
  const archRec = archGuardsMod as Record<string, unknown>;
  const rawTransport = sessionRec.scanEgoBrowserTransportLockViolations ?? archRec.scanEgoBrowserTransportLockViolations;
  const rawCtors = sessionRec.scanBrowserSessionCtorViolations ?? archRec.scanBrowserSessionCtorViolations;
  assert.equal(typeof rawTransport, "function", "Expected scanEgoBrowserTransportLockViolations export");
  assert.equal(typeof rawCtors, "function", "Expected scanBrowserSessionCtorViolations export");
  return {
    scanTransport: rawTransport as GuardScannerFn,
    scanSessionCtors: rawCtors as GuardScannerFn,
  };
}

test("T15c.1 (FB-03a): pageCommon.evalInPage rejects arbitrary JS argExpr containing ';', '(', or ')' with TypeError while allowing valid identifier and JSON arg expressions", () => {
  const probeFn = (arg: unknown) => Boolean(arg);

  const validIdentifierOut = evalInPage(probeFn, "selectorArg");
  assert.match(validIdentifierOut, /^page\.evaluate\(/);
  assert.match(validIdentifierOut, /,\s*selectorArg\)$/);

  const validJsonStringOut = evalInPage(probeFn, JSON.stringify("#order_id"));
  assert.match(validJsonStringOut, /^page\.evaluate\(/);
  assert.match(validJsonStringOut, /"#order_id"\)$/);

  const validJsonObjectOut = evalInPage(probeFn, JSON.stringify({ sel: "#order_id", limit: 10, ok: true }));
  assert.match(validJsonObjectOut, /^page\.evaluate\(/);
  assert.match(validJsonObjectOut, /"sel":"#order_id"/);

  const rcePayloads = [
    '0); process.getBuiltinModule("node:fs"); void (0',
    '0); globalThis.__rce = process.getBuiltinModule("node:fs"); void (0',
    "1; globalThis.__smuggled = true",
    "process.exit(1)",
    "(() => 1)()",
  ];
  for (const smuggledArgExpr of rcePayloads) {
    assert.throws(
      () => evalInPage(probeFn, smuggledArgExpr),
      (err: unknown) => err instanceof TypeError,
      `evalInPage must reject arbitrary JS argExpr with TypeError: ${smuggledArgExpr}`,
    );
  }
});

test("T15c.2 (FB-03b): directPagination.ts defines browser callbacks as real DOM-typed TS functions checked by tsconfig.inpage.json instead of raw JS template strings", async () => {
  const { lexJsTs } = await loadLexer();
  const directPaginationPath = path.join(INPAGE_DIR, "directPagination.ts");
  const rawSrc = fs.readFileSync(directPaginationPath, "utf8");
  const { codeOnly, templateBodies } = lexJsTs(rawSrc);

  assert.ok(
    /\blocation\.(?:href|origin)\b/.test(codeOnly),
    "directPagination.ts must define browser callbacks as real TypeScript code referencing DOM location.href/origin outside template literals",
  );

  for (const tpl of templateBodies) {
    assert.equal(
      /\basync\s+function\s+runDirectPagination\b|\bconst\s+parseMeta\s*=|\bconst\s+parseOnlinePostOrders\s*=/.test(
        tpl.raw,
      ),
      false,
      `directPagination.ts:${tpl.startLine}: in-page functions must not be hidden inside raw JS template literals`,
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t15c-inpage-"));
  try {
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(tmpDir, "node_modules"), "dir");
    const tmpInpageDir = path.join(tmpDir, "in-page");
    fs.mkdirSync(tmpInpageDir, { recursive: true });
    for (const f of fs.readdirSync(INPAGE_DIR)) {
      if (f.endsWith(".ts")) {
        fs.copyFileSync(path.join(INPAGE_DIR, f), path.join(tmpInpageDir, f));
      }
    }
    const tmpDirectPath = path.join(tmpInpageDir, "directPagination.ts");
    const mutated = rawSrc.replace(
      /\blocation\.href\b/,
      "nonExistentDirectPaginationDomSymbol.crash()",
    );
    assert.notEqual(mutated, rawSrc, "Expected location.href in directPagination.ts");
    fs.writeFileSync(tmpDirectPath, mutated, "utf8");

    const tmpTsconfig = path.join(tmpDir, "tsconfig.inpage.json");
    fs.writeFileSync(
      tmpTsconfig,
      JSON.stringify(
        {
          extends: INPAGE_TSCONFIG,
          include: [path.join(tmpInpageDir, "*.ts")],
        },
        null,
        2,
      ),
      "utf8",
    );
    const tscRes = spawnSync(process.execPath, [TSC_BIN, "-p", tmpTsconfig, "--noEmit", "--pretty", "false"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const out = `${tscRes.stdout ?? ""}\n${tscRes.stderr ?? ""}`;
    assert.notEqual(
      tscRes.status,
      0,
      "tsconfig.inpage.json must typecheck browser callbacks inside directPagination.ts and fail on unknown DOM symbols",
    );
    assert.match(out, /nonExistentDirectPaginationDomSymbol/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T15c.3 (FB-04 runtime): createEgoCliTransport() without opts.browserSession rejects a rogue second BrowserSession token while realSession.runExclusive holds the lock (no TOFU hijack or DoS)", async () => {
  await withTempDir("wxtz-t15c-tofu-", async (dir) => {
    const markerPath = path.join(dir, "ego-invoked.txt");
    const fakeEgoBin = createFakeEgoBin(
      dir,
      "fake-ego",
      `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "invoked", "utf8"); process.stderr.write("FAKE_EGO_REACHED\\n"); process.exit(1);\n`,
    );
    const realSession = new BrowserSession();
    const rogueSession = Reflect.construct(BrowserSession, []) as BrowserSession;
    const transport = createEgoCliTransport({
      doudianOrigin: "http://127.0.0.1:3905",
      egoBinPath: fakeEgoBin,
      persistentSession: false,
    });
    const locators = loadEffectiveLocators();

    await realSession.runExclusive("legit_locked_op", async (realToken) => {
      await assert.rejects(
        async () => {
          await rogueSession.runExclusive("rogue_tofu_hijack", async (rogueToken) => {
            await transport.executeCloneListing({
              cloneUrl: "http://127.0.0.1:3905/ffa/g/create",
              spec: makeDraftSpec("TZ-FB04-ROGUE"),
              locators: locators.writers.productClone,
              lockToken: rogueToken,
            });
          });
        },
        /BROWSER_SESSION_SPLIT_OWNER|BROWSER_BUSY|BROWSER_LOCK_REQUIRED/,
        "Rogue second BrowserSession must be rejected while realSession.runExclusive holds the lock",
      );
      assert.equal(
        fs.existsSync(markerPath),
        false,
        "Rogue second BrowserSession must never reach underlying ego-browser binary while realSession holds the lock",
      );

      await assert.rejects(
        () =>
          transport.executeCloneListing({
            cloneUrl: "http://127.0.0.1:3905/ffa/g/create",
            spec: makeDraftSpec("TZ-FB04-REAL"),
            locators: locators.writers.productClone,
            lockToken: realToken,
          }),
        (err: unknown) => {
          const msg = String(err);
          assert.doesNotMatch(
            msg,
            /BROWSER_SESSION_SPLIT_OWNER/,
            `Legitimate realSession must not be locked out by TOFU split-owner DoS, got: ${msg}`,
          );
          return /FAKE_EGO_REACHED/.test(msg);
        },
        "Legitimate realSession lockToken must pass lock guard and reach transport execution",
      );
      assert.equal(fs.existsSync(markerPath), true, "Legitimate realSession call must reach fakeEgoBin");
    });
  });
});

test("T15c.4 (FB-04 static): scanEgoBrowserTransportLockViolations catches extends, quoted methods, and call-signature properties; scanBrowserSessionCtorViolations catches dynamic import and indexed box ctors", async () => {
  const { scanTransport, scanSessionCtors } = resolveGuardScanners();
  const realFiles = loadRealWorkstationProdSources();

  const extendsViolations = await scanTransport([
    ...realFiles,
    {
      rel: "ego/smuggledExtends.ts",
      raw: [
        "interface UncheckedWriteBase { smuggledBaseWrite(url: string): Promise<void>; }",
        "export interface EgoBrowserTransport extends UncheckedWriteBase {}",
      ].join("\n"),
    },
  ]);
  assert.ok(
    extendsViolations.length > 0,
    `scanEgoBrowserTransportLockViolations must catch EgoBrowserTransport extends UncheckedWriteBase, got: [${extendsViolations.join("; ")}]`,
  );

  const quotedViolations = await scanTransport([
    ...realFiles,
    {
      rel: "ego/smuggledQuoted.ts",
      raw: 'export interface EgoBrowserTransport { "smuggledQuotedWrite"?(url: string): Promise<void>; }\n',
    },
  ]);
  assert.ok(
    quotedViolations.some((v) => v.includes("smuggledQuotedWrite")),
    `scanEgoBrowserTransportLockViolations must catch quoted method "smuggledQuotedWrite", got: [${quotedViolations.join("; ")}]`,
  );

  const callSigViolations = await scanTransport([
    ...realFiles,
    {
      rel: "ego/smuggledCallSig.ts",
      raw: "export interface EgoBrowserTransport { smuggledCallSigWrite?: { (url: string): Promise<void> }; }\n",
    },
  ]);
  assert.ok(
    callSigViolations.some((v) => v.includes("smuggledCallSigWrite")),
    `scanEgoBrowserTransportLockViolations must catch call-signature property smuggledCallSigWrite, got: [${callSigViolations.join("; ")}]`,
  );

  const dynImportCtorViolations = await scanSessionCtors([
    ...realFiles,
    {
      rel: "writers/rogueDynImportCtor.ts",
      raw: 'export async function makeRogue() { return new (await import("../browserSession.ts")).BrowserSession(); }\n',
    },
  ]);
  assert.ok(
    dynImportCtorViolations.some((v) => v.includes("writers/rogueDynImportCtor.ts")),
    `scanBrowserSessionCtorViolations must catch new (await import("../browserSession.ts")).BrowserSession(), got: [${dynImportCtorViolations.join("; ")}]`,
  );

  const boxCtorViolations = await scanSessionCtors([
    ...realFiles,
    {
      rel: "ego/rogueBoxCtor.ts",
      raw: 'import { BrowserSession } from "../browserSession.ts";\nconst box = [BrowserSession] as const;\nexport const rogue = new box[0]();\n',
    },
  ]);
  assert.ok(
    boxCtorViolations.some((v) => v.includes("ego/rogueBoxCtor.ts")),
    `scanBrowserSessionCtorViolations must catch new box[0](), got: [${boxCtorViolations.join("; ")}]`,
  );
});
