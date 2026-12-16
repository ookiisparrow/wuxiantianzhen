import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { buildExportTriggerScriptSnippet } from "../ego/exportCenterDriver.ts";
import { buildFrontierInstallAndDrainSnippet } from "../ego/frontierListener.ts";
import { DOM_HELPERS_JS } from "../ego/inPageSnippets.ts";
import { buildForensicsDrainAndScreenshotSnippet } from "../ego/riskForensics.ts";
import { buildInPageRiskFetchSnippet, isStealthSessionStateEnabled, STEALTH_PAGE_STATE_SYMBOL_KEY } from "../ego/riskGuard.ts";
import { SHARED_DOUDIAN_RULES_JS } from "../ego/sharedRulesSnippet.ts";

function makePageVm(opts?: { legacyStorageRaw?: string }) {
  const storageData: Record<string, string> = {};
  if (opts?.legacyStorageRaw) storageData.__wxtz_rate_limiter_v1 = opts.legacyStorageRaw;
  let setItemCalls = 0;
  let removeItemCalls = 0;
  const fakeStorage = {
    getItem: (k: string) => storageData[k] ?? null,
    setItem: (k: string, v: string) => { setItemCalls++; storageData[k] = v; },
    removeItem: (k: string) => { removeItemCalls++; delete storageData[k]; },
  };
  const win: Record<PropertyKey, unknown> = {
    location: { href: "https://fxg.jinritemai.com/ffa/morder/order/list", origin: "https://fxg.jinritemai.com", protocol: "https:" },
    setInterval, clearInterval, setTimeout, clearTimeout,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    fetch: async () => new Response(JSON.stringify({ code: 0, data: { ok: true } }), { status: 200, headers: { "content-type": "application/json" } }),
  };
  const ctx = vm.createContext({
    window: win,
    globalThis: win,
    document: { readyState: "complete", querySelectorAll: () => [], querySelector: () => null, body: { innerText: "" } },
    location: win.location,
    localStorage: fakeStorage,
    HTMLElement: class {},
    getComputedStyle: win.getComputedStyle,
    Headers, AbortController, TextDecoder, URL, URLSearchParams, btoa, atob, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  return { win, ctx, storageData, getSetItemCalls: () => setItemCalls, getRemoveItemCalls: () => removeItemCalls };
}

test("Wave 2-A: default stealth mode leaves zero wxtz keys on window/globalThis and purges legacy localStorage without writing", async () => {
  const prevEnv = process.env.WXTZ_STEALTH_SESSION_STATE;
  delete process.env.WXTZ_STEALTH_SESSION_STATE;
  try {
    assert.equal(isStealthSessionStateEnabled(), true);
    const now = Date.now();
    const { win, ctx, storageData, getSetItemCalls, getRemoveItemCalls } = makePageVm({
      legacyStorageRaw: JSON.stringify({ timestamps: [now - 500], heavyTimestamps: [] }),
    });
    const snippet = buildInPageRiskFetchSnippet({ maxPer10s: 10, maxPer60s: 30, initialTimestamps: [now - 200] });
    const res = await vm.runInContext(`(async () => {
      ${SHARED_DOUDIAN_RULES_JS}
      ${snippet}
      const r = await safeFetchJson("/api/order/tabcnt");
      const fr = ${buildFrontierInstallAndDrainSnippet()};
      return { ok: r.ok, matched: globalThis[Symbol.for("app.rules.v1")].matchKnownCarrierCode("申通快递"), frInstalled: fr.installed };
    })()`, ctx) as { ok: boolean; matched: string; frInstalled: boolean };

    assert.equal(res.ok, true);
    assert.equal(res.matched, "shentong");
    assert.equal(res.frInstalled, false);

    // Clear interval created by frontier hook so Node test exits cleanly
    const symHook = (win[Symbol.for(STEALTH_PAGE_STATE_SYMBOL_KEY)] as { frontierHook?: { timerId?: ReturnType<typeof setInterval> } })?.frontierHook;
    if (symHook?.timerId) clearInterval(symHook.timerId);

    // Zero string keys or symbols containing "wxtz" on window/globalThis
    const allNames = [...Object.keys(win), ...Object.getOwnPropertyNames(win)];
    assert.deepEqual(allNames.filter((k) => /wxtz/i.test(k)), []);
    const allSyms = Object.getOwnPropertySymbols(win).map((s) => String(s));
    assert.deepEqual(allSyms.filter((s) => /wxtz/i.test(s)), []);

    // Stealth symbol store is non-enumerable and preserved merged timestamps + delta + flight log
    const sym = Symbol.for(STEALTH_PAGE_STATE_SYMBOL_KEY);
    const desc = Object.getOwnPropertyDescriptor(win, sym);
    assert.equal(desc?.enumerable, false);
    const st = win[sym] as { rateLimiter: { timestamps: number[] }; rateLimiterDelta: { timestamps: number[] }; flightLog: unknown[] };
    assert.equal(st.rateLimiter.timestamps.length, 3); // legacy -500 + seed -200 + live fetch
    assert.equal(st.rateLimiterDelta.timestamps.length, 1);
    assert.equal(st.flightLog.length, 1);

    // Legacy localStorage key purged once, and zero setItem writes ever performed
    assert.equal(getSetItemCalls(), 0);
    assert.equal(getRemoveItemCalls(), 1);
    assert.equal("__wxtz_rate_limiter_v1" in storageData, false);
  } finally {
    if (prevEnv === undefined) delete process.env.WXTZ_STEALTH_SESSION_STATE;
    else process.env.WXTZ_STEALTH_SESSION_STATE = prevEnv;
  }
});

test("Wave 2-A: WXTZ_STEALTH_SESSION_STATE=0 rollback switch cleanly restores legacy window.__wxtz* and localStorage", async () => {
  const prevEnv = process.env.WXTZ_STEALTH_SESSION_STATE;
  process.env.WXTZ_STEALTH_SESSION_STATE = "0";
  try {
    assert.equal(isStealthSessionStateEnabled(), false);
    const { win, ctx, storageData, getSetItemCalls } = makePageVm();
    const snippet = buildInPageRiskFetchSnippet({ maxPer10s: 10, maxPer60s: 30 });
    await vm.runInContext(`(async () => {
      ${snippet}
      await safeFetchJson("/api/order/tabcnt");
    })()`, ctx);

    assert.ok(win.__wxtzRateLimiter && typeof win.__wxtzRateLimiter === "object");
    assert.ok(Array.isArray(win.__wxtzFlightLog) && win.__wxtzFlightLog.length === 1);
    assert.equal(getSetItemCalls(), 1);
    assert.equal(typeof storageData.__wxtz_rate_limiter_v1, "string");
  } finally {
    if (prevEnv === undefined) delete process.env.WXTZ_STEALTH_SESSION_STATE;
    else process.env.WXTZ_STEALTH_SESSION_STATE = prevEnv;
  }
});

function walkWorkstationProdTs(dir: string): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["__tests__", "__repro__", "node_modules", "dist"].includes(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkWorkstationProdTs(full));
    else if (ent.isFile() && ent.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

test("Wave 2-A architecture guard: zero /wxtz/i tokens appear in any default-stealth in-page snippet or page.evaluate/addInitScript body", async () => {
  const prevEnv = process.env.WXTZ_STEALTH_SESSION_STATE;
  delete process.env.WXTZ_STEALTH_SESSION_STATE;
  try {
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
    const { lexJsTs, extractBalancedAligned } = (await import(
      pathToFileURL(path.join(rootDir, "scripts/audit/js-lexer.mjs")).href,
    )) as {
      lexJsTs: (src: string) => {
        codeNoComments: string;
        codeOnly: string;
        templateBodies: Array<{ startLine: number; raw: string }>;
      };
      extractBalancedAligned: (
        codeOnly: string,
        rawAligned: string,
        openIdx: number,
        openCh: string,
        closeCh: string,
      ) => { bodyCodeOnly: string; bodyRaw: string; endIdx: number } | null;
    };

    const snippets: Array<[string, string]> = [
      ["SHARED_DOUDIAN_RULES_JS", SHARED_DOUDIAN_RULES_JS],
      ["DOM_HELPERS_JS", DOM_HELPERS_JS],
      ["buildInPageRiskFetchSnippet", buildInPageRiskFetchSnippet({ maxPer10s: 10, maxPer60s: 30 })],
      ["buildFrontierInstallAndDrainSnippet", buildFrontierInstallAndDrainSnippet()],
      ["buildExportTriggerScriptSnippet", buildExportTriggerScriptSnippet({ reportKind: "orders", startSec: 1700000000, endSec: 1700003600, saveDir: "/tmp" })],
      ["buildForensicsDrainAndScreenshotSnippet", buildForensicsDrainAndScreenshotSnippet("/tmp", "false")],
    ];
    const violations: string[] = [];
    for (const [label, body] of snippets) {
      const m = body.match(/[^\s"'`()[\]{};,:]*wxtz[^\s"'`()[\]{};,:]*/gi);
      if (m) {
        violations.push(`${label}: leaked wxtz token(s) in default-stealth in-page JS (${[...new Set(m)].slice(0, 6).join(", ")}) — store page state under STEALTH_PAGE_STATE_SYMBOL_KEY (${STEALTH_PAGE_STATE_SYMBOL_KEY}) in packages/workstation/src/ego/riskGuard.ts`);
      }
    }

    const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const LEGACY_STEALTH_ROLLBACK_FILES = new Set(["ego/riskGuard.ts", "ego/frontierListener.ts"]);
    for (const abs of walkWorkstationProdTs(path.join(srcRoot, "ego"))) {
      const rel = path.relative(srcRoot, abs).replace(/\\/g, "/");
      if (LEGACY_STEALTH_ROLLBACK_FILES.has(rel)) continue;
      const lex = lexJsTs(fs.readFileSync(abs, "utf8"));
      // Scan ALL template-literal in-page JS bodies inside ego/*.ts for ANY /wxtz/i token (not just __wxtz)
      for (const tpl of lex.templateBodies) {
        const leak = tpl.raw.match(/[^\s"'`()[\]{};,:]*wxtz[^\s"'`()[\]{};,:]*/gi);
        if (leak) {
          violations.push(`${rel}:${tpl.startLine}: ego sidecar template leaks /wxtz/i token(s) (${[...new Set(leak)].slice(0, 6).join(", ")}) — store page state under STEALTH_PAGE_STATE_SYMBOL_KEY in packages/workstation/src/ego/riskGuard.ts`);
        }
      }
    }
    for (const abs of walkWorkstationProdTs(srcRoot)) {
      const rel = path.relative(srcRoot, abs).replace(/\\/g, "/");
      const lex = lexJsTs(fs.readFileSync(abs, "utf8"));
      const re = /\bpage\.(?:evaluate|evaluateHandle|addInitScript)\s*\(/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(lex.codeOnly)) !== null) {
        const bal = extractBalancedAligned(lex.codeOnly, lex.codeNoComments, match.index + match[0].length - 1, "(", ")");
        const body = bal?.bodyRaw ?? "";
        const leak = body.match(/(?:window|globalThis|self)\.__wxtz\w*|["'`][^"'`]*wxtz[^"'`]*["'`]/gi);
        if (leak) {
          violations.push(`${rel}: browser injection call references ${[...new Set(leak)].join(", ")} — resolve stealth vs legacy outside page.evaluate/addInitScript using STEALTH_PAGE_STATE_SYMBOL_KEY in packages/workstation/src/ego/riskGuard.ts`);
        }
      }
    }

    assert.deepEqual(violations, [], violations.join("\n"));
  } finally {
    if (prevEnv === undefined) delete process.env.WXTZ_STEALTH_SESSION_STATE;
    else process.env.WXTZ_STEALTH_SESSION_STATE = prevEnv;
  }
});
