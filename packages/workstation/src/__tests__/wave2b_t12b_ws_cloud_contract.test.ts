import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { WorkstationCloudClient } from "../drivers/egoCdpDriver.ts";
import { createTypedMockCloudClient } from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const CDP_TYPES_PATH = path.join(ROOT, "packages/workstation/src/drivers/cdpDriverTypes.ts");
const LEXER_PATH = path.join(ROOT, "scripts/audit/js-lexer.mjs");

type JsLexerModule = {
  lexJsTs: (src: string) => { codeNoComments: string };
};

function verifyWorkstationCloudClientNegativeTypes(client: WorkstationCloudClient): void {
  // @ts-expect-error unknown cloud action name must fail tsc
  void client.invoke("admin.nonExistentAction", {});

  const dynamicAction: string = "admin.overview";
  // @ts-expect-error dynamic string action variable must fail tsc
  void client.invoke(dynamicAction, {});

  // @ts-expect-error omitting required payload for action with required keys must fail tsc
  void client.invoke("admin.holdPackage");

  // @ts-expect-error missing required payload key (packageId) must fail tsc
  void client.invoke("admin.holdPackage", {});

  // @ts-expect-error wrong payload field type must fail tsc
  void client.invoke("admin.holdPackage", { packageId: 12345 });

  // @ts-expect-error assigning invoke output to mismatched return type must fail tsc
  const _badOut: Promise<{ completelyWrongReturnField: number }> = client.invoke("admin.overview", {});
  void _badOut;
}

void verifyWorkstationCloudClientNegativeTypes;

test("T12b.1 (B-4.2): WorkstationCloudClient.invoke enforces CloudCallArgs<A> and CloudActionOutput<A> with zero untyped payload/return escape hatches", async () => {
  const { lexJsTs } = (await import(pathToFileURL(LEXER_PATH).href)) as JsLexerModule;
  const rawSrc = fs.readFileSync(CDP_TYPES_PATH, "utf8");
  const { codeNoComments } = lexJsTs(rawSrc);

  const ifaceMatch = codeNoComments.match(/export\s+interface\s+WorkstationCloudClient\s*\{([\s\S]*?)\}/);
  assert.ok(ifaceMatch, "Could not find export interface WorkstationCloudClient in cdpDriverTypes.ts");
  const body = ifaceMatch[1] ?? "";

  assert.equal(
    /Record\s*<\s*string\s*,\s*unknown\s*>/.test(body),
    false,
    "WorkstationCloudClient.invoke must not accept untyped Record<string, unknown> payload",
  );
  assert.equal(
    /string\s+extends\s+A\s*\?\s*unknown/.test(body),
    false,
    "WorkstationCloudClient.invoke must not keep dynamic string action escape hatch",
  );
  assert.equal(
    /invoke\s*<\s*T\s*=/.test(body),
    false,
    "WorkstationCloudClient.invoke must derive return type from CloudActionOutput<A>, not caller-chosen <T = unknown>",
  );
});

test("T12b.2 (B-4.2): cast-free createTypedMockCloudClient satisfies WorkstationCloudClient at compile time and runtime", async () => {
  const client: WorkstationCloudClient = createTypedMockCloudClient({
    "system.health": () => ({
      ok: true,
      service: "wxtz-api",
      envStage: "local",
      collections: 30,
    }),
    "admin.setAlertWebhook": (payload) => ({
      enabled: Boolean(payload?.enabled),
      hasUrl: Boolean(payload?.url),
      maskedUrl: payload?.url ? "https://***" : "",
      source: payload?.url ? "db" : "none",
    }),
    "admin.getConfig": (payload) => ({
      _id: payload.key,
      kind: payload.key,
      value: { ok: true },
      updatedAt: 1_765_000_000_000,
    }),
  });

  const healthNoArg = await client.invoke("system.health");
  assert.equal(healthNoArg.ok, true);
  assert.equal(healthNoArg.collections, 30);

  const healthEmptyArg = await client.invoke("system.health", {});
  assert.equal(healthEmptyArg.service, "wxtz-api");

  const webhookRes = await client.invoke("admin.setAlertWebhook", {
    url: "https://hooks.example.test/alert",
    enabled: true,
  });
  assert.equal(webhookRes.enabled, true);
  assert.equal(webhookRes.hasUrl, true);
  assert.equal(webhookRes.source, "db");

  const cfgRes = await client.invoke("admin.getConfig", { key: "dispatch" });
  assert.equal(cfgRes?._id, "dispatch");
});
