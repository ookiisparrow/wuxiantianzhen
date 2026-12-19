import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evalInPage } from "../ego/in-page/pageCommon.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const INPAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../ego/in-page");
const INPAGE_TSCONFIG = path.join(ROOT, "packages/workstation/tsconfig.inpage.json");
const TSC_BIN = path.join(ROOT, "node_modules/typescript/bin/tsc");
const LEXER_PATH = path.join(ROOT, "scripts/audit/js-lexer.mjs");

type JsLexerModule = {
  lexJsTs: (src: string) => {
    codeNoComments: string;
    codeOnly: string;
    templateBodies: Array<{ startLine: number; raw: string }>;
  };
};

async function loadLexer(): Promise<JsLexerModule> {
  return (await import(pathToFileURL(LEXER_PATH).href)) as JsLexerModule;
}

function runInpageTsc(): { status: number | null; output: string } {
  const res = spawnSync(process.execPath, [TSC_BIN, "-p", INPAGE_TSCONFIG, "--noEmit", "--pretty", "false"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return { status: res.status, output: `${res.stdout ?? ""}\n${res.stderr ?? ""}` };
}

test("T11b.1 (RT-09): pageCommon.evalInPage serializes real Function values and rejects raw string code smuggling", () => {
  const callEvalInPage = evalInPage as unknown as (fn: unknown, argExpr?: string) => string;

  const serializedNoArg = callEvalInPage(() => location.href);
  assert.match(serializedNoArg, /^page\.evaluate\(/);
  assert.match(serializedNoArg, /location\.href/);

  const serializedWithArg = callEvalInPage((sel: string) => Boolean(document.querySelector(sel)), JSON.stringify("#order_id"));
  assert.match(serializedWithArg, /^page\.evaluate\(/);
  assert.match(serializedWithArg, /"#order_id"/);

  for (const smuggled of [
    "; await import('node:fs');",
    "() => 1",
    "() => location.href",
    123,
    null,
    undefined,
  ]) {
    assert.throws(
      () => callEvalInPage(smuggled),
      /function|evalInPage/i,
      `evalInPage must reject non-Function argument: ${String(smuggled)}`,
    );
  }
});

test("T11b.2 (B-2.3 + B-2.4): in-page DOM modules define browser callbacks as real TypeScript functions checked by tsconfig.inpage.json, not raw JS template strings", async () => {
  const { lexJsTs } = await loadLexer();
  const targetFiles = [
    "pageCommon.ts",
    "dispatchDom.ts",
    "listingAndAddressDom.ts",
    "onlinePostDom.ts",
    "passiveCaptureDom.ts",
  ] as const;

  for (const fileName of targetFiles) {
    const absPath = path.join(INPAGE_DIR, fileName);
    const rawSrc = fs.readFileSync(absPath, "utf8");
    const { codeNoComments, codeOnly, templateBodies } = lexJsTs(rawSrc);

    assert.equal(
      /\bevalInPage\s*\(\s*["'`]/.test(codeNoComments),
      false,
      `${fileName}: must not pass string or template literal directly to evalInPage(...)`,
    );

    assert.ok(
      /\b(?:document|location)\./.test(codeOnly),
      `${fileName}: expected real TypeScript browser DOM expressions (document.* / location.*) outside string/template literals`,
    );

    if (fileName !== "pageCommon.ts") {
      for (const tpl of templateBodies) {
        assert.equal(
          /\bdocument\.querySelector/.test(tpl.raw),
          false,
          `${fileName}:${tpl.startLine}: DOM querySelector code must not be hidden inside an untyped template literal`,
        );
      }
    }
  }
});

test("T11b.3 (B-2.4): tsconfig.inpage.json passes clean in-page tree and fails closed on unknown browser symbols or Node process.env inside in-page functions", () => {
  const cleanRun = runInpageTsc();
  assert.equal(cleanRun.status, 0, `Expected clean tsconfig.inpage.json check to pass, got:\n${cleanRun.output}`);

  const probeFile = path.join(INPAGE_DIR, `__t11b_inpage_neg_probe_${process.pid}.ts`);
  try {
    fs.writeFileSync(
      probeFile,
      "export function probeUnknownBrowserGlobal(): unknown {\n  return nonExistentSymbol.crash();\n}\n",
      "utf8",
    );
    const badSymbolRun = runInpageTsc();
    assert.notEqual(
      badSymbolRun.status,
      0,
      "tsconfig.inpage.json must fail when a browser function references nonExistentSymbol.crash()",
    );
    assert.match(badSymbolRun.output, /nonExistentSymbol/);

    fs.writeFileSync(
      probeFile,
      "export function probeNodeProcessLeak(): unknown {\n  return process.env.SECRET_KEY;\n}\n",
      "utf8",
    );
    const nodeProcessRun = runInpageTsc();
    assert.notEqual(
      nodeProcessRun.status,
      0,
      "tsconfig.inpage.json must fail when an in-page browser function references Node process.env",
    );
    assert.match(nodeProcessRun.output, /\bprocess\b/);
  } finally {
    fs.rmSync(probeFile, { force: true });
  }
});

test("T11b.4: dispatchDom.ts contains 0 hardcoded /_\\d+$/ regexes and uses app.rules.v1 stripSyntheticOrderSlot", () => {
  const dispatchDomSrc = fs.readFileSync(path.join(INPAGE_DIR, "dispatchDom.ts"), "utf8");
  assert.equal(
    /\/_\\+d\+\$\//.test(dispatchDomSrc),
    false,
    "dispatchDom.ts must contain 0 hardcoded /_\\d+$/ regexes",
  );
  assert.match(
    dispatchDomSrc,
    /\bstripSyntheticOrderSlot\b/,
    "dispatchDom.ts must use stripSyntheticOrderSlot from app.rules.v1",
  );
});
