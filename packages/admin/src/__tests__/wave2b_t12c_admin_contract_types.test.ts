import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const ADMIN_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADMIN_TYPES_PATH = path.join(ADMIN_SRC_DIR, "adminTypes.d.ts");
const ADMIN_TSCONFIG = path.join(ROOT, "packages/admin/tsconfig.json");
const TSC_BIN = path.join(ROOT, "node_modules/typescript/bin/tsc");
const LEXER_PATH = path.join(ROOT, "scripts/audit/js-lexer.mjs");

type JsLexerModule = {
  lexJsTs: (src: string) => { codeNoComments: string };
};

function runAdminTsc(): { status: number | null; output: string } {
  const res = spawnSync(process.execPath, [TSC_BIN, "-p", ADMIN_TSCONFIG, "--noEmit", "--pretty", "false"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return { status: res.status, output: `${res.stdout ?? ""}\n${res.stderr ?? ""}` };
}

test("T12c.1 (B-4.2): adminTypes.d.ts derives AdminOverview and AdminSettings from CloudActionOutput contracts instead of all-optional hand-copied interfaces", async () => {
  const { lexJsTs } = (await import(pathToFileURL(LEXER_PATH).href)) as JsLexerModule;
  const rawSrc = fs.readFileSync(ADMIN_TYPES_PATH, "utf8");
  const { codeNoComments } = lexJsTs(rawSrc);

  assert.match(
    codeNoComments,
    /CloudActionOutput\s*<\s*["']admin\.overview["']\s*>/,
    'adminTypes.d.ts must derive AdminOverview from CloudActionOutput<"admin.overview">',
  );
  assert.match(
    codeNoComments,
    /CloudActionOutput\s*<\s*["']admin\.getSettingsSnapshot["']\s*>/,
    'adminTypes.d.ts must derive AdminSettings from CloudActionOutput<"admin.getSettingsSnapshot">',
  );
  assert.equal(
    /export\s+interface\s+AdminOverview\s*\{\s*envStage\?:/.test(codeNoComments),
    false,
    "AdminOverview must not remain an all-optional hand-copied interface",
  );
  assert.equal(
    /export\s+interface\s+AdminSettings\s*\{\s*doudian\?:/.test(codeNoComments),
    false,
    "AdminSettings must not remain an all-optional hand-copied interface",
  );
});

test("T12c.2 (B-4.2): tsc -p packages/admin/tsconfig.json passes clean admin source and rejects missing or renamed required contract fields on AdminOverview and AdminSettings", () => {
  const cleanRun = runAdminTsc();
  assert.equal(cleanRun.status, 0, `Expected clean packages/admin tsc check to pass, got:\n${cleanRun.output}`);

  const probeJsPath = path.join(ADMIN_SRC_DIR, `__t12c_admin_contract_probe_${process.pid}.js`);
  try {
    fs.writeFileSync(
      probeJsPath,
      [
        '/** @type {import("./adminTypes.d.ts").AdminOverview} */',
        "export const brokenOverviewMissingRequired = { d1SlotsUsed: 0 };",
        "",
      ].join("\n"),
      "utf8",
    );
    const missingOverviewRun = runAdminTsc();
    assert.notEqual(
      missingOverviewRun.status,
      0,
      "Assigning an object missing required CloudActionOutput<'admin.overview'> fields to AdminOverview must fail packages/admin tsc",
    );

    fs.writeFileSync(
      probeJsPath,
      [
        '/** @type {import("./adminTypes.d.ts").AdminSettings} */',
        'export const brokenSettingsMissingRequired = { doudian: { driver: "ego_cdp", shipPolicy: "single", presaleCoolMin: 120, spotCoolMin: 30 } };',
        "",
      ].join("\n"),
      "utf8",
    );
    const missingSettingsRun = runAdminTsc();
    assert.notEqual(
      missingSettingsRun.status,
      0,
      "Assigning an object missing required CloudActionOutput<'admin.getSettingsSnapshot'> sections to AdminSettings must fail packages/admin tsc",
    );

    fs.writeFileSync(
      probeJsPath,
      [
        '/** @type {import("./adminTypes.d.ts").AdminSettings["doudian"]} */',
        'export const brokenSettingsRenamedField = { driver: "ego_cdp", shipPolicyRenamed: "single", presaleCoolMin: 120, spotCoolMin: 30 };',
        "",
      ].join("\n"),
      "utf8",
    );
    const renamedSettingsFieldRun = runAdminTsc();
    assert.notEqual(
      renamedSettingsFieldRun.status,
      0,
      "Assigning a renamed required field (shipPolicyRenamed) to AdminSettings['doudian'] must fail packages/admin tsc",
    );
  } finally {
    fs.rmSync(probeJsPath, { force: true });
  }
});
