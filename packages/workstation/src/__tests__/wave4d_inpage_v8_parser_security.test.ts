import assert from "node:assert/strict";
import test from "node:test";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { BrowserSession } from "../browserSession.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { buildExportTriggerScriptSnippet } from "../ego/exportCenterDriver.ts";
import { buildFrontierInstallAndDrainSnippet } from "../ego/frontierListener.ts";
import {
  evalCheckPageRiskDom,
  evalInPageWithPreamble,
  evalSnippetResult,
} from "../ego/in-page/pageCommon.ts";
import { DOM_HELPERS_JS } from "../ego/inPageSnippets.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import { createFakeEgoBin, withTempDir } from "./_helpers.ts";

test("T18.1 (R3B-01): evalInPageWithPreamble and evalSnippetResult enforce V8 grammar validation against regex/division desync RCE and exotic breakouts while preserving real production snippets", () => {
  const okDomRisk = evalCheckPageRiskDom(DOM_HELPERS_JS);
  assert.match(okDomRisk, /^page\.evaluate\(/);

  const okFrontier = evalSnippetResult(buildFrontierInstallAndDrainSnippet());
  assert.match(okFrontier, /^page\.evaluate\(/);

  const okExportTrigger = evalSnippetResult(
    buildExportTriggerScriptSnippet({
      reportKind: "orders",
      startSec: 1,
      endSec: 2,
      saveDir: "/tmp",
    }),
  );
  assert.match(okExportTrigger, /^page\.evaluate\(/);

  Reflect.deleteProperty(globalThis, "__r3PreambleRce");
  Reflect.deleteProperty(globalThis, "__r3SnippetRce");
  Reflect.deleteProperty(globalThis, "__x");

  assert.throws(
    () =>
      evalInPageWithPreamble(
        'if (1) {} /"/; }); (globalThis.__r3PreambleRce = 1); void (() => { if (1) {} /"/+1',
        () => {
          return 1;
        },
      ),
    (err: unknown) => err instanceof TypeError,
    "evalInPageWithPreamble must reject block-close regex/division desync breakout with TypeError",
  );
  assert.equal(
    Reflect.get(globalThis, "__r3PreambleRce"),
    undefined,
    "evalInPageWithPreamble grammar validation must never execute injected code",
  );

  assert.throws(
    () =>
      evalSnippetResult(
        "((of) => of / 1)(1)); }); (globalThis.__r3SnippetRce = 1); void (() => { const __snippetResult = (((of) => of / 1)(1)",
      ),
    (err: unknown) => err instanceof TypeError,
    "evalSnippetResult must reject contextual-of regex/division desync breakout with TypeError",
  );
  assert.equal(
    Reflect.get(globalThis, "__r3SnippetRce"),
    undefined,
    "evalSnippetResult grammar validation must never execute injected code",
  );

  const exoticPreambleBreakouts = [
    "}+async function() {",
    "} else {",
    "/* unclosed",
  ];
  for (const badPreamble of exoticPreambleBreakouts) {
    assert.throws(
      () =>
        evalInPageWithPreamble(badPreamble, () => {
          return 1;
        }),
      (err: unknown) => err instanceof TypeError,
      `evalInPageWithPreamble must reject exotic breakout [${badPreamble}] with TypeError`,
    );
  }

  const exoticSnippetBreakouts = [
    "1, 2",
    "() => {}, (globalThis.__x = 1)",
    "1); (2",
    "1]; [2",
    "1; 2",
  ];
  for (const badSnippet of exoticSnippetBreakouts) {
    assert.throws(
      () => evalSnippetResult(badSnippet),
      (err: unknown) => err instanceof TypeError,
      `evalSnippetResult must reject exotic breakout [${badSnippet}] with TypeError`,
    );
  }
  assert.equal(Reflect.get(globalThis, "__x"), undefined);
});

test("T18.2 (R3B-03): DoudianEgoCdpDriver({ transport }) binds transport unconditionally to this.browserSession across microtask turns when opts.browserSession is omitted", async () => {
  await withTempDir("wxtz-t18-r3b03-", async (dir) => {
    const fakeBin = createFakeEgoBin(
      dir,
      "fake-ego",
      'process.stderr.write("FAKE_EGO_REACHED\\n"); process.exit(1);\n',
    );
    const transport = createEgoCliTransport({
      egoBinPath: fakeBin,
      doudianOrigin: "http://127.0.0.1:3905",
      persistentSession: false,
    });
    await Promise.resolve();
    const driver = new DoudianEgoCdpDriver({ transport });

    const locators = loadEffectiveLocators();
    const rogueSession = new BrowserSession();
    await assert.rejects(
      async () => {
        await rogueSession.runExclusive("r3b03_idle_hijack", async (rogueTok) => {
          await transport.executeStockDrawerUpdate({
            skuCode: "TZ-R3B03",
            targetStock: 2,
            locators: locators.writers.stockDrawer,
            lockToken: rogueTok,
          });
        });
      },
      /BROWSER_SESSION_SPLIT_OWNER/,
      "Rogue BrowserSession during idle window must fail with BROWSER_SESSION_SPLIT_OWNER even when DoudianEgoCdpDriver omitted opts.browserSession",
    );

    await assert.rejects(
      async () => {
        await driver.getBrowserSession().runExclusive("r3b03_legit_op", async (realTok) => {
          await transport.executeStockDrawerUpdate({
            skuCode: "TZ-R3B03",
            targetStock: 2,
            locators: locators.writers.stockDrawer,
            lockToken: realTok,
          });
        });
      },
      (err: unknown) => {
        const msg = String(err);
        assert.doesNotMatch(
          msg,
          /BROWSER_SESSION_SPLIT_OWNER/,
          "driver.getBrowserSession() must remain bound and not locked out",
        );
        return /FAKE_EGO_REACHED/.test(msg);
      },
    );
  });
});
