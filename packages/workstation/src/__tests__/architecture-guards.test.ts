import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { BrowserSession, type BrowserLockToken } from "../browserSession.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import { SHARED_DOUDIAN_RULES_JS } from "../ego/sharedRulesSnippet.ts";
import { DOUDIAN_PICKED_UP_ROW_RE } from "../rules/doudianRiskRules.ts";
import { DEFAULT_PRIMARY_CARRIER } from "../rules/shipDefaults.ts";
import { TASK_POLICIES, type WorkstationTaskKind } from "../taskQueue.ts";
import { runDispatchWaveWriter } from "../writers/dispatchWriter.ts";
import { runProductCloneWriter } from "../writers/productCloneWriter.ts";
import { runStockDrawerSyncWriter } from "../writers/stockDrawerWriter.ts";
import { makeDispatchGroup, makeDraftSpec, makeGoodSnap, makeTransport, withTestBrowserLock } from "./_helpers.ts";

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXCLUDE_DIRS = new Set(["__tests__", "__repro__", "node_modules", "dist"]);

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

void test("Workstation architecture guard: in-page PICKED_UP_RE stays identical to single-source DOUDIAN_PICKED_UP_ROW_RE across all workstation files", () => {
  const matches: Array<{ rel: string; source: string }> = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    const src = fs.readFileSync(abs, "utf8");
    for (const m of src.matchAll(/const PICKED_UP_RE\s*=\s*(\/[^/\n]+\/);/g)) {
      if (m[1]) matches.push({ rel, source: m[1].slice(1, -1) });
    }
  }
  assert.ok(matches.length >= 1, "Expected at least one literal in-page PICKED_UP_RE in packages/workstation/src");
  for (const hit of matches) {
    assert.equal(
      hit.source,
      DOUDIAN_PICKED_UP_ROW_RE.source,
      `${hit.rel}: in-page PICKED_UP_RE drifted from rules/doudianRiskRules.ts DOUDIAN_PICKED_UP_ROW_RE`,
    );
  }
});

void test("Workstation architecture guard: SHARED_DOUDIAN_RULES_JS embeds content-hash __version check", () => {
  assert.match(SHARED_DOUDIAN_RULES_JS, /const _rv = "[0-9a-f]{12}";/);
  assert.match(SHARED_DOUDIAN_RULES_JS, /globalThis\[_rk\]\.__version === _rv/);
  assert.match(SHARED_DOUDIAN_RULES_JS, /__version:\s*_rv/);
});

void test("Workstation architecture guard: TASK_POLICIES covers every WorkstationTaskKind and locks create_product non-retryable", () => {
  const expectedKinds: readonly WorkstationTaskKind[] = [
    "sync_orders",
    "sync_stock",
    "dispatch",
    "reconcile",
    "address_sync",
    "create_product",
  ];
  assert.deepEqual(Object.keys(TASK_POLICIES).sort(), [...expectedKinds].sort());
  assert.equal(TASK_POLICIES.create_product.retryable, false);
  assert.equal(TASK_POLICIES.create_product.defaultMaxAttempts, 1);
  assert.equal(TASK_POLICIES.create_product.onCrash, "dead_letter");
  assert.equal(TASK_POLICIES.dispatch.onCrash, "reconcile_first");
  assert.ok((TASK_POLICIES.dispatch.confirmationTtlMs ?? 0) > 0);
});

void test("Workstation architecture guard: no file under ego/ ever falls back to tasks[0]/arr[0]/list[0]/task_list[0] in export status pollers", () => {
  const egoDir = path.join(SRC_DIR, "ego");
  const violations: string[] = [];
  for (const abs of walkProdTsFiles(egoDir)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    const src = fs.readFileSync(abs, "utf8");
    if (/RESUME_TASK_ID\s*\?\s*null\s*:\s*(?:tasks|arr|list)\[0\]/.test(src)) violations.push(`${rel}: RESUME_TASK_ID fallback to [0]`);
    if (/taskId\s*\?\s*\([^)]+\|\|\s*null\)\s*:\s*\(list\[0\]/.test(src)) violations.push(`${rel}: taskId fallback to list[0]`);
    if (/\.find\([^)]+\)\s*\|\|\s*(?:tasks|arr|list)\[0\]/.test(src)) violations.push(`${rel}: .find(...) || [0] fallback`);
    if (/task_list[^;\n]*\[0\]/.test(src)) violations.push(`${rel}: task_list[0] fallback`);
    if (src.includes("/order/torder/exportHistory?")) violations.push(`${rel}: forbidden /order/torder/exportHistory fallback`);
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: default carrier literal is centralized in rules/shipDefaults.ts", () => {
  assert.equal(DEFAULT_PRIMARY_CARRIER, "韵达快递");
  const violations: string[] = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    if (rel === "rules/shipDefaults.ts") continue;
    const src = fs.readFileSync(abs, "utf8");
    if (src.includes(`"${DEFAULT_PRIMARY_CARRIER}"`)) {
      violations.push(`${rel}: use DEFAULT_PRIMARY_CARRIER from rules/shipDefaults.ts instead of literal "${DEFAULT_PRIMARY_CARRIER}"`);
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: server.ts task executor enforces exhaustive never check on task.kind", () => {
  const serverSrc = fs.readFileSync(path.join(SRC_DIR, "server.ts"), "utf8");
  assert.match(serverSrc, /switch\s*\(\s*task\.kind\s*\)/);
  assert.match(serverSrc, /const\s+_exhaustive:\s*never\s*=\s*task\.kind/);
});

type WorkstationRatchetModule = {
  checkRatchet: (opts?: { packages?: readonly string[]; checkR6?: boolean }) => {
    ok: boolean;
    violations: string[];
  };
};

async function loadWorkstationRatchet(): Promise<WorkstationRatchetModule> {
  const rootDir = path.resolve(SRC_DIR, "../../..");
  const url = pathToFileURL(path.join(rootDir, "scripts/audit/ratchet.mjs")).href;
  return (await import(url)) as WorkstationRatchetModule;
}

void test("Workstation ratchet guard: swallowed-error count stays <= scripts/audit/ratchet-baseline.json", async () => {
  const { checkRatchet } = await loadWorkstationRatchet();
  const res = checkRatchet({ packages: ["workstation"], checkR6: false });
  const swallowedViolations = res.violations.filter((v) => v.startsWith("swallowedErrors."));
  assert.deepEqual(swallowedViolations, [], swallowedViolations.join("\n"));
});

void test("Workstation ratchet guard: watched file line counts and 1200-line ceiling stay <= scripts/audit/ratchet-baseline.json", async () => {
  const { checkRatchet } = await loadWorkstationRatchet();
  const res = checkRatchet({ packages: ["workstation"], checkR6: false });
  const lineViolations = res.violations.filter(
    (v) => v.startsWith("watchedFileLines[") || v.startsWith("maxFileLines[") || v.startsWith("fileLineAllowlist["),
  );
  assert.deepEqual(lineViolations, [], lineViolations.join("\n"));
});

void test("Workstation architecture guard: writers/*.ts and engine/*.ts never define local AUTH/CAPTCHA regexes and delegate to rules/doudianRiskRules.ts", () => {
  const violations: string[] = [];
  for (const sub of ["writers", "engine"]) {
    const dir = path.join(SRC_DIR, sub);
    if (!fs.existsSync(dir)) continue;
    for (const abs of walkProdTsFiles(dir)) {
      const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
      const src = fs.readFileSync(abs, "utf8");
      const localRiskRegex = src.match(/\/[^/\n]*(?:AUTH_EXPIRED|CAPTCHA_REQUIRED|verify_center|bdturing|登录已失效)[^/\n]*\/[gimsuy]*/g);
      if (localRiskRegex) {
        violations.push(
          `${rel}: found duplicated risk/auth regex literal (${localRiskRegex[0].slice(0, 60)}); import formatDoudianRiskError / rethrowIfDoudianRiskError from rules/doudianRiskRules.ts instead`,
        );
      }
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

function extractBalancedBraces(src: string, openBraceIdx: number): string {
  let depth = 0;
  for (let i = openBraceIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return src.slice(openBraceIdx + 1, i);
    }
  }
  return src.slice(openBraceIdx + 1);
}

void test("Workstation architecture guard: EVERY mutating method on EgoBrowserTransport (wherever declared) requires non-optional BrowserLockToken and enforces assertBrowserLockToken", () => {
  const allProdFiles = walkProdTsFiles(SRC_DIR);
  const allSources = allProdFiles.map((abs) => ({
    rel: path.relative(SRC_DIR, abs).replace(/\\/g, "/"),
    src: fs.readFileSync(abs, "utf8"),
  }));

  let ifaceBody = "";
  let ifaceFile = "";
  for (const f of allSources) {
    const m = f.src.match(/export\s+interface\s+EgoBrowserTransport\s*\{/);
    if (m && m.index !== undefined) {
      ifaceFile = f.rel;
      ifaceBody = extractBalancedBraces(f.src, m.index + m[0].length - 1);
      break;
    }
  }
  assert.ok(ifaceBody, "Could not locate export interface EgoBrowserTransport anywhere in packages/workstation/src");

  // Extract top-level method signatures from EgoBrowserTransport interface body
  const mutatingNameRe = /^(?:execute|cancel|delete|trigger|write|submit|create|update)[A-Z]\w*$/;
  const mutatingMethods: Array<{ name: string; paramsBlock: string }> = [];
  let braceDepth = 0;
  let i = 0;
  while (i < ifaceBody.length) {
    const ch = ifaceBody[i];
    if (ch === "{") { braceDepth++; i++; continue; }
    if (ch === "}") { braceDepth--; i++; continue; }
    if (braceDepth === 0) {
      const rest = ifaceBody.slice(i);
      const m = rest.match(/^\s*([A-Za-z_]\w*)\??\s*\(/);
      if (m && m[1]) {
        const name = m[1];
        const openParen = i + m[0].length - 1;
        let pDepth = 0;
        let closeParen = openParen;
        for (let j = openParen; j < ifaceBody.length; j++) {
          if (ifaceBody[j] === "(") pDepth++;
          else if (ifaceBody[j] === ")") {
            pDepth--;
            if (pDepth === 0) { closeParen = j; break; }
          }
        }
        const paramsBlock = ifaceBody.slice(openParen + 1, closeParen);
        if (mutatingNameRe.test(name)) {
          mutatingMethods.push({ name, paramsBlock });
        }
        i = closeParen + 1;
        continue;
      }
    }
    i++;
  }

  assert.ok(mutatingMethods.length >= 7, `Expected >=7 mutating methods on EgoBrowserTransport (${ifaceFile}), found ${mutatingMethods.map((m) => m.name).join(", ")}`);
  const combinedProdSrc = allSources.map((s) => s.src).join("\n");
  const violations: string[] = [];
  for (const method of mutatingMethods) {
    if (/\blockToken\s*\?:/.test(method.paramsBlock)) {
      violations.push(`${ifaceFile}: ${method.name} declares optional 'lockToken?:' — BrowserLockToken MUST be required`);
    } else if (!/\blockToken\s*:\s*BrowserLockToken\b/.test(method.paramsBlock)) {
      violations.push(`${ifaceFile}: ${method.name} is missing required 'lockToken: BrowserLockToken' parameter`);
    }
    const assertRe = new RegExp(`assertBrowserLockToken\\s*\\(\\s*[^,]+,\\s*["']${method.name}["']\\s*\\)`);
    if (!assertRe.test(combinedProdSrc)) {
      violations.push(`packages/workstation/src: implementation of ${method.name} must call assertBrowserLockToken(lockToken, "${method.name}")`);
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: BrowserSession has single-owner wiring in server.ts and rejects split sessions at runtime", async () => {
  const serverSrc = fs.readFileSync(path.join(SRC_DIR, "server.ts"), "utf8");
  assert.match(serverSrc, /new\s+BrowserSession\s*\(/, "server.ts must construct one shared BrowserSession");
  assert.match(serverSrc, /new\s+DoudianEgoCdpDriver\s*\(\{[\s\S]{0,600}\bbrowserSession\b/, "server.ts must pass shared browserSession into DoudianEgoCdpDriver");
  assert.match(serverSrc, /new\s+WorkstationAutopilotEngine\s*\(\{[\s\S]{0,600}\bbrowserSession\b/, "server.ts must pass shared browserSession into WorkstationAutopilotEngine");

  // Runtime behavior proof: engine inherits egoDriver's single BrowserSession and blocks concurrent driver/engine access
  const sharedDriver = new DoudianEgoCdpDriver({ transport: makeTransport() });
  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: sharedDriver });
  const engine = new WorkstationAutopilotEngine({ adapter, egoDriver: sharedDriver, deferAutostart: true });
  try {
    await sharedDriver.getBrowserSession().runExclusive("driver_op", async () => {
      assert.equal(engine.isRunning(), true, "engine.isRunning() must observe active lock held by egoDriver's shared BrowserSession");
      await assert.rejects(
        () => engine.triggerExportAndIngest("orders"),
        /工作站正忙|BROWSER_BUSY|正在执行/,
        "concurrent engine browser op must fail while egoDriver holds the shared BrowserSession lock",
      );
    });
  } finally {
    await engine.dispose();
  }

  // Runtime behavior proof: explicitly passing a distinct BrowserSession throws BROWSER_SESSION_SPLIT_OWNER
  const otherSession = new BrowserSession();
  assert.throws(
    () => new WorkstationAutopilotEngine({ adapter, egoDriver: sharedDriver, browserSession: otherSession, deferAutostart: true }),
    /BROWSER_SESSION_SPLIT_OWNER/,
  );
});

void test("Workstation behavior guard: unified doudianRiskRules catches biz_code_400013 across all 3 writers and rejects forged BrowserLockToken", async () => {
  const locators = loadEffectiveLocators();
  const forgedToken = { opName: "forged", acquiredAt: Date.now() } as unknown as BrowserLockToken;
  const cliTransport = createEgoCliTransport({ doudianOrigin: "http://127.0.0.1:3905" });

  await assert.rejects(
    () => cliTransport.executeCloneListing({ cloneUrl: "http://127.0.0.1:3905/ffa/g/create", spec: makeDraftSpec("TZ-LOCK-01"), locators: locators.writers.productClone, lockToken: forgedToken }),
    /BROWSER_LOCK_REQUIRED/,
  );
  await assert.rejects(
    () => cliTransport.executeAddressModalPrefill({
      input: { alias: "D1-ZJ26001-林姨", contactPhone: "13800001111", province: "浙江省", city: "杭州市", district: "西湖区", detail: "测试路1号", smartFillLine: "D1-ZJ26001-林姨 13800001111 浙江省杭州市西湖区测试路1号" },
      locators: locators.writers.addressModal,
      lockToken: forgedToken,
    }),
    /BROWSER_LOCK_REQUIRED/,
  );
  await assert.rejects(
    () => cliTransport.triggerExportReport!({
      reportKind: "orders",
      startSec: 1700000000,
      endSec: 1700003600,
      saveDir: "/tmp",
      lockToken: forgedToken,
    }),
    /BROWSER_LOCK_REQUIRED/,
  );

  // Past drift proof: biz_code_400013 previously missed CAPTCHA_REQUIRED in productCloneWriter, stockDrawerWriter, and dispatchWriter
  await assert.rejects(
    () => withTestBrowserLock((lockToken) => runProductCloneWriter(makeDraftSpec("TZ-RISK-400013"), {
      locators,
      lockToken,
      transport: makeTransport({
        async executeCloneListing() {
          return { ok: false, mode: "SaveDraft", readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] }, checkPassed: false, checkMessages: [], error: "biz_code_400013" };
        },
      }),
    })),
    /CAPTCHA_REQUIRED: biz_code_400013/,
  );
  await assert.rejects(
    () => withTestBrowserLock((lockToken) => runStockDrawerSyncWriter([{ skuCode: "TZ-RISK-400013", targetStock: 5, currentShelfStock: 1 }], {
      locators,
      lockToken,
      currentProducts: [],
      transport: makeTransport({
        async executeStockDrawerUpdate({ skuCode }) {
          return { ok: false, skuCode, error: "biz_code_400013" };
        },
      }),
    })),
    /CAPTCHA_REQUIRED: biz_code_400013/,
  );
  await assert.rejects(
    () => withTestBrowserLock((lockToken) => runDispatchWaveWriter({
      locators,
      lockToken,
      groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26001", orderIds: ["6963000000000010001"] })],
      liveRefundedOrderIds: [],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      transport: makeTransport({
        async executeOnlinePostGroup() {
          return { ok: false, firstSnapshot: makeGoodSnap(["6963000000000010001"], "ZJ26001"), submitted: false, capturedTrackingNos: [], steps: [], error: "biz_code_400013" };
        },
      }),
    }, { mode: "full_auto" })),
    /CAPTCHA_REQUIRED: biz_code_400013/,
  );
});

void test("Workstation ratchet guard: R6 class bans stay <= scripts/audit/ratchet-baseline.json", async () => {
  const { checkRatchet } = await loadWorkstationRatchet();
  const res = checkRatchet({ packages: ["workstation"], checkR6: true });
  const r6Violations = res.violations.filter((v) => v.startsWith("r6ClassBans."));
  assert.deepEqual(r6Violations, [], r6Violations.join("\n"));
});
