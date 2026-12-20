import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  CloudActionOutput,
  CloudCallArgs,
  SharedCloudActionName,
} from "@wxtz/shared";
import type { CallAdminFn } from "../adminTypes.d.ts";
import { html, isSafeHtml, renderSafeHtml, setHtml } from "../safeHtml.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const ADMIN_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADMIN_TYPES_PATH = path.join(ADMIN_SRC_DIR, "adminTypes.d.ts");
const UI_FEEDBACK_PATH = path.join(ADMIN_SRC_DIR, "controllers/uiFeedback.js");
const ADMIN_TSCONFIG = path.join(ROOT, "packages/admin/tsconfig.json");
const TSC_BIN = path.join(ROOT, "node_modules/typescript/bin/tsc");
const LEXER_PATH = path.join(ROOT, "scripts/audit/js-lexer.mjs");

type JsLexerModule = {
  lexJsTs: (src: string) => { codeNoComments: string };
};

type WorkstationInvokeFn = <A extends SharedCloudActionName>(
  action: A,
  ...args: CloudCallArgs<A>
) => Promise<CloudActionOutput<A>>;

function _compileTimeUnionActionRequiredPayloadProof(
  flag: boolean,
  callAdminFn: CallAdminFn,
  wsClient: { invoke: WorkstationInvokeFn },
): void {
  const act = flag ? "admin.confirmPackageSigned" : "admin.overview";
  // @ts-expect-error FB-07: union action containing required-payload branch must not collapse CallAdminFn payload to optional
  void callAdminFn(act);
  // @ts-expect-error FB-07: union action containing required-payload branch must not collapse WorkstationCloudClient.invoke payload to optional
  void wsClient.invoke(act);
}
void _compileTimeUnionActionRequiredPayloadProof;

test("T15d.1 (FB-01 runtime): SafeHtml leaks zero own symbols and zero own enumerable keys, and forged { raw } objects fail isSafeHtml, renderSafeHtml, and setHtml", () => {
  const sample = html`<b>${"safe"}</b>`;
  assert.deepEqual(
    Object.getOwnPropertySymbols(sample),
    [],
    "SafeHtml must not expose a brand symbol via Object.getOwnPropertySymbols(html``)",
  );
  assert.deepEqual(
    Object.keys(sample),
    [],
    "SafeHtml must not expose own enumerable keys via Object.keys(html``)",
  );
  assert.equal(isSafeHtml(sample), true);
  assert.equal(renderSafeHtml(sample), "<b>safe</b>");

  const sinkOk = { innerHTML: "" };
  setHtml(sinkOk, sample);
  assert.equal(sinkOk.innerHTML, "<b>safe</b>");

  const forgedPlain: unknown = Object.freeze({
    raw: "<img src=x onerror=1>",
    toString() {
      return "<img src=x onerror=1>";
    },
  });
  const forgedProto: unknown = Object.freeze(Object.create(Object.getPrototypeOf(sample)));
  for (const candidate of [forgedPlain, forgedProto, "<img onerror=1>", null, undefined]) {
    assert.equal(isSafeHtml(candidate), false, "Forged object must fail isSafeHtml");
    assert.throws(
      () => Reflect.apply(renderSafeHtml, undefined, [candidate]),
      (err: unknown) => err instanceof TypeError,
      "Forged object must fail renderSafeHtml with TypeError",
    );
    const sinkBad = { innerHTML: "UNCHANGED" };
    assert.throws(
      () => Reflect.apply(setHtml, undefined, [sinkBad, candidate]),
      (err: unknown) => err instanceof TypeError,
      "Forged object must fail setHtml with TypeError",
    );
    assert.equal(sinkBad.innerHTML, "UNCHANGED");
  }
});

test("T15d.2 (FB-07a): adminTypes.d.ts derives SystemHealthReport, StudioAssets, RecruitAdminState, and AnalyticsSummary from CloudActionOutput<...>", async () => {
  const { lexJsTs } = (await import(pathToFileURL(LEXER_PATH).href)) as JsLexerModule;
  const rawSrc = fs.readFileSync(ADMIN_TYPES_PATH, "utf8");
  const { codeNoComments } = lexJsTs(rawSrc);

  const requiredDerivations: ReadonlyArray<readonly [string, RegExp]> = [
    ["SystemHealthReport", /SystemHealthReport\s*=\s*[\s\S]{0,120}?CloudActionOutput\s*<\s*["']admin\.systemHealthCheck["']\s*>/],
    ["StudioAssets", /StudioAssets\s*=\s*[\s\S]{0,120}?CloudActionOutput\s*<\s*["']admin\.listCatalogStudioAssets["']\s*>/],
    ["RecruitAdminState", /RecruitAdminState\s*=\s*[\s\S]{0,120}?CloudActionOutput\s*<\s*["']admin\.getRecruitAdminState["']\s*>/],
    ["AnalyticsSummary", /AnalyticsSummary\s*=\s*[\s\S]{0,120}?CloudActionOutput\s*<\s*["']admin\.getAnalyticsSummary["']\s*>/],
  ];

  for (const [typeName, pattern] of requiredDerivations) {
    assert.match(
      codeNoComments,
      pattern,
      `adminTypes.d.ts must derive ${typeName} from CloudActionOutput<...> instead of a hand-copied interface`,
    );
  }
});

test("T15d.3 (FB-07b): packages/admin tsc rejects saveSettingsPatch with unknown/renamed doudian.shipPolicyRenamed and union callAdmin without payload", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t15d-admin-tsc-"));
  try {
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(tmpDir, "node_modules"), "dir");
    const probeJsPath = path.join(tmpDir, "probe_settings_patch.js");
    const tmpTsconfigPath = path.join(tmpDir, "tsconfig.json");

    fs.writeFileSync(
      probeJsPath,
      [
        `import { saveSettingsPatch } from ${JSON.stringify(UI_FEEDBACK_PATH)};`,
        'void saveSettingsPatch("broken", { doudian: { shipPolicyRenamed: 999 } }, "log", "toast");',
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      tmpTsconfigPath,
      JSON.stringify(
        {
          extends: ADMIN_TSCONFIG,
          include: [
            path.join(ADMIN_SRC_DIR, "**/*.js"),
            path.join(ADMIN_SRC_DIR, "**/*.d.ts"),
            probeJsPath,
          ],
          exclude: [path.join(ADMIN_SRC_DIR, "sharedDoudianRules.js"), path.join(ADMIN_SRC_DIR, "sharedDoudianCsvParse.js")],
        },
        null,
        2,
      ),
      "utf8",
    );

    const res = spawnSync(process.execPath, [TSC_BIN, "-p", tmpTsconfigPath, "--noEmit", "--pretty", "false"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    assert.notEqual(
      res.status,
      0,
      `saveSettingsPatch("broken", { doudian: { shipPolicyRenamed: 999 } }, "log", "toast") must fail packages/admin tsc, got exit 0`,
    );
    assert.match(out, /shipPolicyRenamed/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
