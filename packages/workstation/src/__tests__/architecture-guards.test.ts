import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  toOutboundDoudianOrderId,
  type DoudianOutboundOrderId,
  type DoudianRealSkuOrderId,
  type DoudianShopOrderId,
  type DoudianSyntheticSlotId,
} from "@wxtz/shared";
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

function walkProdTsFiles(dir: string, exts: readonly string[] = [".ts"]): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkProdTsFiles(full, exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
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

type LexerModule = {
  lexJsTs: (src: string) => {
    codeNoComments: string;
    codeOnly: string;
    comments: Array<{ line: number; text: string; kind: string }>;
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

async function loadJsLexer(): Promise<LexerModule> {
  const rootDir = path.resolve(SRC_DIR, "../../..");
  return (await import(pathToFileURL(path.join(rootDir, "scripts/audit/js-lexer.mjs")).href)) as LexerModule;
}

void test("Workstation architecture guard: zero duplicated risk/auth regexes across workstation (incl. openApiDriver/selfCheck/ego) and 3-layer parity with @wxtz/shared riskTokens", async () => {
  const { lexJsTs } = await loadJsLexer();
  const {
    DOUDIAN_CAPTCHA_BIZ_CODE,
    DOUDIAN_RATE_LIMIT_BIZ_CODE,
    DOUDIAN_WEB_AUTH_BIZ_CODES,
    classifyWorkstationFault,
  } = await import("@wxtz/shared");
  const { classifyDoudianApiRisk } = await import("../ego/riskGuard.ts");
  const { formatDoudianRiskError } = await import("../rules/doudianRiskRules.ts");

  const STRICT_RISK_LITERAL_RE =
    /\/[^/\n]*(?:AUTH_EXPIRED|CAPTCHA_REQUIRED|verify_?center|bdturing|biz_code_40001[23]|登录已失效|登录失效|secsdk-captcha)[^/\n]*\/[gimsuy]*/g;
  const BROAD_RISK_LITERAL_RE =
    /\/[^/\n]*(?:AUTH_EXPIRED|CAPTCHA_REQUIRED|verify_?center|bdturing|biz_code_40001[23]|登录已失效|登录失效|secsdk-captcha|安全验证|滑块)[^/\n]*\/[gimsuy]*/g;
  const STRICT_RISK_TOKEN_RE =
    /(?:AUTH_EXPIRED|CAPTCHA_REQUIRED|verify_?center|bdturing|biz_code_40001[23]|登录已失效|登录失效|secsdk-captcha)/;
  const BROAD_RISK_TOKEN_RE =
    /(?:AUTH_EXPIRED|CAPTCHA_REQUIRED|verify_?center|bdturing|biz_code_40001[23]|登录已失效|登录失效|secsdk-captcha|安全验证|滑块)/;

  const isBroadScope = (rel: string) =>
    rel.startsWith("writers/")
    || rel.startsWith("engine/")
    || rel.startsWith("drivers/")
    || rel === "selfCheck.ts"
    || rel === "ego/riskGuard.ts"
    || rel === "ego/exportCenterDriver.ts"
    || rel === "ego/inPageSnippets.ts";

  const scanRiskRegexDup = (rel: string, rawSrc: string): string[] => {
    const out: string[] = [];
    const literalRe = isBroadScope(rel) ? BROAD_RISK_LITERAL_RE : STRICT_RISK_LITERAL_RE;
    const tokenRe = isBroadScope(rel) ? BROAD_RISK_TOKEN_RE : STRICT_RISK_TOKEN_RE;
    const checkCode = (code: string, suffix = "") => {
      const lit = code.match(literalRe);
      if (lit) {
        out.push(
          `${rel}${suffix}: duplicated risk/auth regex literal (${lit[0].slice(0, 60)}); import single-source rules from @wxtz/shared (doudian/riskTokens.ts) or rules/doudianRiskRules.ts`,
        );
      }
      for (const m of code.matchAll(/\bnew\s+RegExp\s*\(\s*([^)]+)\)/g)) {
        if (tokenRe.test(m[1] ?? "")) {
          out.push(
            `${rel}${suffix}: duplicated risk/auth new RegExp(${(m[1] ?? "").slice(0, 60)}); delegate to @wxtz/shared riskTokens or rules/doudianRiskRules.ts`,
          );
        }
      }
    };
    const lex = lexJsTs(rawSrc);
    checkCode(lex.codeNoComments);
    for (const tpl of lex.templateBodies) {
      checkCode(lexJsTs(tpl.raw).codeNoComments, `:${tpl.startLine}`);
    }
    return out;
  };

  // RED proofs on real past mistakes across openApiDriver, selfCheck, ego/riskGuard, and egoDriver
  assert.ok(scanRiskRegexDup("drivers/openApiDriver.ts", `const isCaptcha = /captcha|verify|bdturing|滑动|安全验证|风控/i.test(snippet);`).length >= 1);
  assert.ok(scanRiskRegexDup("selfCheck.ts", `const isRisk = /AUTH_EXPIRED|CAPTCHA_REQUIRED|滑块|安全验证|登录已失效/i.test(msg);`).length >= 1);
  assert.ok(scanRiskRegexDup("ego/riskGuard.ts", "const s = `if (/verifycenter|verify_center|bdturing|安全验证|滑块|captcha/i.test(head)) {}`;").length >= 1);
  assert.ok(scanRiskRegexDup("egoDriver.ts", "const s = `if (/登录已失效|登录失效|登录已过期|重新扫码登录/.test(t)) {}`;").length >= 1);

  // 3-layer parity proof: riskGuard -> doudianRiskRules -> faultClassifier stay aligned on all canonical codes & tokens
  for (const authCode of [...DOUDIAN_WEB_AUTH_BIZ_CODES, "600010901"]) {
    const apiRisk = classifyDoudianApiRisk({ status: 200, body: { sub_code: authCode } });
    assert.equal(apiRisk.kind, "auth_expired", `riskGuard missed auth code ${authCode}`);
    assert.match(formatDoudianRiskError(apiRisk.reason) ?? "", /^AUTH_EXPIRED:/, `doudianRiskRules missed ${apiRisk.reason}`);
    assert.equal(classifyWorkstationFault(apiRisk.reason).code, "DOUDIAN_AUTH_EXPIRED", `faultClassifier missed ${apiRisk.reason}`);
  }
  const capRisk = classifyDoudianApiRisk({ status: 200, body: { status_code: DOUDIAN_CAPTCHA_BIZ_CODE } });
  assert.equal(capRisk.kind, "captcha");
  assert.match(formatDoudianRiskError(capRisk.reason) ?? "", /^CAPTCHA_REQUIRED:/);
  assert.equal(classifyWorkstationFault(capRisk.reason).code, "DOUDIAN_RISK_CHALLENGE");

  const rateRisk = classifyDoudianApiRisk({ status: 200, body: { st: DOUDIAN_RATE_LIMIT_BIZ_CODE } });
  assert.equal(rateRisk.kind, "captcha");
  assert.match(formatDoudianRiskError(rateRisk.reason) ?? "", /^CAPTCHA_REQUIRED:/);
  assert.equal(classifyWorkstationFault(rateRisk.reason).code, "DOUDIAN_RATE_LIMITED");

  for (const verifyToken of ["verifycenter", "verify_center", "decision_PRE_VERIFY_POST"]) {
    assert.match(formatDoudianRiskError(verifyToken) ?? "", /^CAPTCHA_REQUIRED:/, `doudianRiskRules missed ${verifyToken}`);
    assert.equal(classifyWorkstationFault(verifyToken).code, "DOUDIAN_RISK_CHALLENGE", `faultClassifier missed ${verifyToken}`);
  }

  // Live codebase scan across ALL workstation production files (zero legacy exemptions)
  const violations: string[] = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    if (rel === "rules/doudianRiskRules.ts") continue;
    violations.push(...scanRiskRegexDup(rel, fs.readFileSync(abs, "utf8")));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: EVERY non-readonly method on EgoBrowserTransport (incl. merged interfaces & arrow props) requires non-optional BrowserLockToken and enforces assertBrowserLockToken", async () => {
  const { lexJsTs, extractBalancedAligned } = await loadJsLexer();
  const READONLY_OR_LIFECYCLE_METHODS = new Set([
    "capturePassiveJson",
    "runDeltaProbe",
    "captureMultiplexedSweep",
    "queryAftersalesByOrderIds",
    "fetchProductSkuPreview",
    "drainFrontierEvents",
    "probeOnlinePostDom",
    "recoverBrowserNetwork",
    "close",
  ]);

  const allProdFiles = walkProdTsFiles(SRC_DIR);
  const allSources = allProdFiles.map((abs) => {
    const raw = fs.readFileSync(abs, "utf8");
    const lex = lexJsTs(raw);
    return { rel: path.relative(SRC_DIR, abs).replace(/\\/g, "/"), raw, codeNoComments: lex.codeNoComments, codeOnly: lex.codeOnly };
  });

  // Collect ALL export interface EgoBrowserTransport declarations (handles declaration merging across blocks/files)
  const ifaceBlocks: Array<{ rel: string; bodyCodeOnly: string; bodyRaw: string }> = [];
  for (const f of allSources) {
    const ifaceRe = /\bexport\s+interface\s+EgoBrowserTransport\b[^{]*\{/g;
    let m: RegExpExecArray | null;
    while ((m = ifaceRe.exec(f.codeOnly)) !== null) {
      const openBrace = m.index + m[0].length - 1;
      const bal = extractBalancedAligned(f.codeOnly, f.codeNoComments, openBrace, "{", "}");
      if (bal) ifaceBlocks.push({ rel: f.rel, bodyCodeOnly: bal.bodyCodeOnly, bodyRaw: bal.bodyRaw });
    }
  }
  assert.ok(ifaceBlocks.length >= 1, "Could not locate export interface EgoBrowserTransport anywhere in packages/workstation/src");

  const mutatingMethods: Array<{ rel: string; name: string; paramsBlock: string }> = [];
  for (const block of ifaceBlocks) {
    let braceDepth = 0;
    let i = 0;
    const c = block.bodyCodeOnly;
    const r = block.bodyRaw;
    while (i < c.length) {
      const ch = c[i];
      if (ch === "{") { braceDepth++; i++; continue; }
      if (ch === "}") { braceDepth--; i++; continue; }
      if (braceDepth === 0) {
        const rest = c.slice(i);
        // Match BOTH method signature `name?(params)` AND arrow property `name?: (params) => ...`
        const m = rest.match(/^\s*(?:readonly\s+)?([A-Za-z_]\w*)\??\s*(?::\s*)?\(/);
        if (m && m[1]) {
          const name = m[1];
          const openParen = i + m[0].length - 1;
          const pBal = extractBalancedAligned(c, r, openParen, "(", ")");
          if (pBal) {
            if (!READONLY_OR_LIFECYCLE_METHODS.has(name)) {
              mutatingMethods.push({ rel: block.rel, name, paramsBlock: pBal.bodyRaw });
            }
            i = pBal.endIdx + 1;
            continue;
          }
        }
      }
      i++;
    }
  }

  assert.ok(mutatingMethods.length >= 7, `Expected >=7 mutating methods on EgoBrowserTransport, found ${mutatingMethods.map((m) => m.name).join(", ")}`);
  // Strip comments before checking assertBrowserLockToken so `// assertBrowserLockToken(...)` cannot spoof the check
  const combinedCodeNoComments = allSources.map((s) => s.codeNoComments).join("\n");
  const violations: string[] = [];
  for (const method of mutatingMethods) {
    if (/\blockToken\s*\?:/.test(method.paramsBlock)) {
      violations.push(`${method.rel}: ${method.name} declares optional 'lockToken?:' — BrowserLockToken MUST be required`);
    } else if (/\blockToken\s*:\s*(?:BrowserLockToken\s*\|\s*(?:undefined|null)|(?:undefined|null)\s*\|\s*BrowserLockToken)/.test(method.paramsBlock)) {
      violations.push(`${method.rel}: ${method.name} declares nullable/optional union 'lockToken: BrowserLockToken | undefined' — BrowserLockToken MUST be required`);
    } else if (!/\blockToken\s*:\s*BrowserLockToken\b/.test(method.paramsBlock)) {
      violations.push(`${method.rel}: ${method.name} is missing required 'lockToken: BrowserLockToken' parameter (if read-only, add to READONLY_OR_LIFECYCLE_METHODS)`);
    }
    const assertRe = new RegExp(`assertBrowserLockToken\\s*\\(\\s*[^,]+,\\s*["']${method.name}["']\\s*\\)`);
    if (!assertRe.test(combinedCodeNoComments)) {
      violations.push(`packages/workstation/src: implementation of ${method.name} must call assertBrowserLockToken(lockToken, "${method.name}")`);
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: BrowserSession has single-owner wiring, forbids rogue instantiations, and rejects cross-session tokens at runtime", async () => {
  const { lexJsTs } = await loadJsLexer();
  const ALLOWED_SESSION_CTORS = new Set([
    "browserSession.ts",
    "autopilotEngine.ts",
    "drivers/egoCdpDriver.ts",
    "server.ts",
  ]);
  const ctorViolations: string[] = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    const { codeNoComments } = lexJsTs(fs.readFileSync(abs, "utf8"));
    const matches = codeNoComments.match(/\bnew\s+BrowserSession\s*\(/g) ?? [];
    if (matches.length > 0 && !ALLOWED_SESSION_CTORS.has(rel)) {
      ctorViolations.push(`${rel}: forbidden new BrowserSession() outside composition root (share the single session owned by server.ts/engine)`);
    }
    if (rel === "server.ts" && matches.length !== 1) {
      ctorViolations.push(`server.ts: expected exactly 1 new BrowserSession(), found ${matches.length}`);
    }
  }
  assert.deepEqual(ctorViolations, [], ctorViolations.join("\n"));

  const serverSrc = fs.readFileSync(path.join(SRC_DIR, "server.ts"), "utf8");
  assert.match(serverSrc, /new\s+DoudianEgoCdpDriver\s*\(\{[\s\S]{0,600}\bbrowserSession\b/, "server.ts must pass shared browserSession into DoudianEgoCdpDriver");
  assert.match(serverSrc, /new\s+WorkstationAutopilotEngine\s*\(\{[\s\S]{0,600}\bbrowserSession\b/, "server.ts must pass shared browserSession into WorkstationAutopilotEngine");

  // Runtime behavior proof: engine inherits egoDriver's single BrowserSession, blocks concurrent access, AND rejects tokens minted by a rogue BrowserSession
  const sharedDriver = new DoudianEgoCdpDriver({
    transport: makeTransport({
      async triggerExportReport({ reportKind }) {
        return { ok: true, reportKind, status: "queued" };
      },
    }),
  });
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
      // Interrogate Finding 5 proof: token from a rogue BrowserSession must be rejected with BROWSER_SESSION_SPLIT_OWNER
      await new BrowserSession().runExclusive("rogue_sidecar", async (rogueToken) => {
        await assert.rejects(
          () => sharedDriver.triggerExportReport({
            reportKind: "orders",
            startSec: 1700000000,
            endSec: 1700003600,
            saveDir: "/tmp",
            lockToken: rogueToken,
          }),
          /BROWSER_SESSION_SPLIT_OWNER/,
          "egoDriver.triggerExportReport must reject a lockToken minted by a different BrowserSession",
        );
        await assert.rejects(
          () => sharedDriver.cancelScheduledPickup({
            externalOrderId: toOutboundDoudianOrderId("ORD_ROGUE"),
            trackingNo: "YT_ROGUE",
            lockToken: rogueToken,
          }),
          /BROWSER_SESSION_SPLIT_OWNER/,
          "egoDriver.cancelScheduledPickup must reject a lockToken minted by a different BrowserSession",
        );
      });
    });
  } finally {
    engine.dispose();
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

void test("Workstation architecture guard: Doudian biz-code extraction uses single-source @wxtz/shared bizCode helpers everywhere", async () => {
  const { lexJsTs } = await loadJsLexer();
  const {
    DOUDIAN_BIZ_CODE_FIELDS,
    DOUDIAN_BIZ_CODE_JS_SNIPPET,
    findFirstNonZeroDoudianBizCode,
  } = await import("@wxtz/shared");

  const HAND_ROLLED_BIZ_CODE_RE =
    /\[\s*(?:[\w$?.]+\.(?:code|st|err_no|errno|status_code|sub_code)\s*,\s*){2,}[\w$?.]+\.(?:code|st|err_no|errno|status_code|sub_code)\s*\]|\b[\w$?.]+\.(?:code|st|err_no|errno|status_code|sub_code)\s*\?\?\s*[\w$?.]+\.(?:code|st|err_no|errno|status_code|sub_code)\s*\?\?\s*[\w$?.]+\.(?:code|st|err_no|errno|status_code|sub_code)/;

  const scanBizCodeDup = (rel: string, rawSrc: string): string[] => {
    const out: string[] = [];
    const lex = lexJsTs(rawSrc);
    const hitOuter = lex.codeNoComments.match(HAND_ROLLED_BIZ_CODE_RE);
    if (hitOuter) {
      out.push(`${rel}: hand-rolled Doudian biz-code list (${hitOuter[0].slice(0, 80)}); use findFirstNonZeroDoudianBizCode / extractDoudianBizCodeEntries / DOUDIAN_BIZ_CODE_JS_SNIPPET from "@wxtz/shared"`);
    }
    for (const tpl of lex.templateBodies) {
      const inner = lexJsTs(tpl.raw).codeNoComments;
      const hitInner = inner.match(HAND_ROLLED_BIZ_CODE_RE);
      if (hitInner) {
        out.push(`${rel}:${tpl.startLine}: hand-rolled in-page Doudian biz-code list (${hitInner[0].slice(0, 80)}); use firstNonZeroDoudianBizCode / extractDoudianBizCodes from DOUDIAN_BIZ_CODE_JS_SNIPPET`);
      }
    }
    return out;
  };

  // RED proofs on real past mistakes from pre-014fa68 ariaHealer.ts and ego/riskGuard.ts
  assert.ok(
    scanBizCodeDup("ariaHealer.ts", `for (const rc of [body.code, body.errno, body.err_no, body.status_code]) { void rc; }`).length >= 1,
    "Must catch hand-rolled [body.code, body.errno, body.err_no, body.status_code] array that dropped st/sub_code",
  );
  assert.ok(
    scanBizCodeDup("ego/riskGuard.ts", "export const s = `const rc = r.body.code ?? r.body.st ?? r.body.err_no ?? r.body.errno;`;").length >= 1,
    "Must catch hand-rolled in-page nullish chain that dropped status_code/sub_code",
  );

  // Behavior parity: Node & in-page snippet both detect non-zero across every canonical field
  const inPageFn = new Function(`${DOUDIAN_BIZ_CODE_JS_SNIPPET}\nreturn firstNonZeroDoudianBizCode;`)() as (body: unknown) => string | undefined;
  for (const field of DOUDIAN_BIZ_CODE_FIELDS) {
    assert.equal(findFirstNonZeroDoudianBizCode({ [field]: 400012 }), "400012", `Node helper missed field ${field}`);
    assert.equal(inPageFn({ [field]: 400012 }), "400012", `In-page snippet missed field ${field}`);
  }

  // Live codebase check across workstation + shared (excluding single-source bizCode.ts)
  const violations: string[] = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    violations.push(...scanBizCodeDup(`packages/workstation/src/${rel}`, fs.readFileSync(abs, "utf8")));
  }
  const sharedDir = path.resolve(SRC_DIR, "../../shared/src");
  for (const abs of walkProdTsFiles(sharedDir)) {
    const rel = path.relative(sharedDir, abs).replace(/\\/g, "/");
    if (rel === "doudian/bizCode.ts") continue;
    violations.push(...scanBizCodeDup(`packages/shared/src/${rel}`, fs.readFileSync(abs, "utf8")));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: Doudian /ffa/ page URLs come from single-source @wxtz/shared DOUDIAN_PAGE_URLS and stay synced with doudian-locators.json", async () => {
  const { lexJsTs } = await loadJsLexer();
  const { DOUDIAN_PAGE_URLS } = await import("@wxtz/shared");

  const HARDCODED_FFA_URL_RE = /https:\/\/fxg\.jinritemai\.com\/ffa\/[^\s"'`)]+/g;
  const scanHardcodedFfaUrls = (rel: string, rawSrc: string): string[] => {
    const { codeNoComments } = lexJsTs(rawSrc);
    const hits = codeNoComments.match(HARDCODED_FFA_URL_RE) ?? [];
    return hits.map(
      (u) => `${rel}: hardcoded Doudian page URL "${u}" — import DOUDIAN_PAGE_URLS from "@wxtz/shared" instead`,
    );
  };

  // RED proofs on real pre-014fa68 drifted URLs in exportCenterDriver.ts & egoDriver.ts
  assert.ok(
    scanHardcodedFfaUrls("ego/exportCenterDriver.ts", `export const U = { aftersales: "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list" };`).length === 1,
    "Must catch stale hardcoded aftersales URL",
  );
  assert.ok(
    scanHardcodedFfaUrls("ego/exportCenterDriver.ts", `export const U = { parcels: "https://fxg.jinritemai.com/ffa/morder/logistics/parcelcenter" };`).length === 1,
    "Must catch stale hardcoded parcelcenter URL",
  );
  assert.ok(
    scanHardcodedFfaUrls("ego/frontierListener.ts", "const s = `await page.goto(\"https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up\");`;").length === 1,
    "Must catch hardcoded /ffa/ URL inside template literal",
  );

  // Parity proof against doudian-locators.json
  const locators = loadEffectiveLocators();
  assert.equal(locators.passiveJsonEndpoints.goodsList?.pageUrl, DOUDIAN_PAGE_URLS.goodsList);
  assert.equal(locators.passiveJsonEndpoints.orderList?.pageUrl, DOUDIAN_PAGE_URLS.orderList);
  assert.equal(locators.passiveJsonEndpoints.aftersaleList?.pageUrl, DOUDIAN_PAGE_URLS.aftersaleList);
  assert.equal(locators.passiveJsonEndpoints.parcelCenter?.pageUrl, DOUDIAN_PAGE_URLS.parcelCenter);
  assert.equal(locators.passiveJsonEndpoints.addressList?.pageUrl, DOUDIAN_PAGE_URLS.addressList);
  assert.equal(locators.passiveJsonEndpoints.shippingBill?.pageUrl, DOUDIAN_PAGE_URLS.shippingBill);
  assert.ok(
    String(locators.writers.productClone.cloneUrlTemplate ?? "").startsWith(`${DOUDIAN_PAGE_URLS.goodsCreate}?`),
    "doudian-locators.json productClone.cloneUrlTemplate drifted from DOUDIAN_PAGE_URLS.goodsCreate",
  );
  assert.equal(locators.writers.productClone.xlsxToolsUrl, DOUDIAN_PAGE_URLS.goodsTools);
  assert.equal(locators.writers.stockDrawer.goodsListUrl, DOUDIAN_PAGE_URLS.goodsList);
  assert.equal(locators.writers.stockDrawer.xlsxStockUrl, DOUDIAN_PAGE_URLS.stockManageList);
  assert.equal(locators.writers.onlinePost.pageUrl, DOUDIAN_PAGE_URLS.onlinePost);
  assert.equal(locators.writers.addressModal.pageUrl, DOUDIAN_PAGE_URLS.addressList);

  // Live codebase check across workstation + shared (excluding single-source urls.ts)
  const violations: string[] = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    violations.push(...scanHardcodedFfaUrls(`packages/workstation/src/${rel}`, fs.readFileSync(abs, "utf8")));
  }
  const sharedDir = path.resolve(SRC_DIR, "../../shared/src");
  for (const abs of walkProdTsFiles(sharedDir)) {
    const rel = path.relative(sharedDir, abs).replace(/\\/g, "/");
    if (rel === "doudian/urls.ts") continue;
    violations.push(...scanHardcodedFfaUrls(`packages/shared/src/${rel}`, fs.readFileSync(abs, "utf8")));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: synthetic child order ID suffix logic lives solely in @wxtz/shared orderIdentity.ts", async () => {
  const { lexJsTs } = await loadJsLexer();
  const { hasSyntheticChildSuffix, stripSyntheticChildSuffix } = await import("@wxtz/shared");

  const INLINE_SUFFIX_RE = /\/_\\d\+\$\//;
  const LOCAL_STRIP_DEF_RE = /\b(?:function\s+(?:strip|has)SyntheticChildSuffix|const\s+(?:strip|has)SyntheticChildSuffix\s*=)/;

  const scanSyntheticChildDup = (rel: string, rawSrc: string): string[] => {
    const out: string[] = [];
    const { codeNoComments } = lexJsTs(rawSrc);
    if (LOCAL_STRIP_DEF_RE.test(codeNoComments)) {
      out.push(`${rel}: duplicate local stripSyntheticChildSuffix definition — import stripSyntheticChildSuffix from "@wxtz/shared"`);
    }
    if (INLINE_SUFFIX_RE.test(codeNoComments)) {
      out.push(`${rel}: inline /_\\d+$/ regex — use hasSyntheticChildSuffix / stripSyntheticChildSuffix from "@wxtz/shared" (doudian/orderIdentity.ts)`);
    }
    return out;
  };

  // RED proofs on real past duplicates across dispatchWalReconciler, egoCdpDriver, selfCheck, and admin
  assert.ok(scanSyntheticChildDup("drivers/dispatchWalReconciler.ts", `function stripSyntheticChildSuffix(id: string) { return id.replace(/_\\d+$/, ""); }`).length >= 2);
  assert.ok(scanSyntheticChildDup("drivers/egoCdpDriver.ts", `const stripSyntheticChildSuffix = (oid: string): string => oid.replace(/_\\d+$/, "");`).length >= 2);
  assert.ok(scanSyntheticChildDup("selfCheck.ts", `const stripped = clean.replace(/_\\d+$/, "");`).length === 1);
  assert.ok(scanSyntheticChildDup("routes/admin.ts", `pkg.externalOrderIds.some((id) => /_\\d+$/.test(id));`).length === 1);
  assert.ok(scanSyntheticChildDup("packages/admin/src/douyinCsvParse.js", `const stripSyntheticChildSuffix = (id) => id.replace(/_\\d+$/, "");`).length >= 2);

  // Behavior sanity
  assert.equal(hasSyntheticChildSuffix("6948500000000000300_2"), true);
  assert.equal(hasSyntheticChildSuffix("6948500000000000300"), false);
  assert.equal(stripSyntheticChildSuffix(" 6948500000000000300_2 "), "6948500000000000300");

  // Live codebase check across shared, cloud, workstation, and admin (excluding single-source orderIdentity.ts and generated sharedDoudianRules.js)
  const rootDir = path.resolve(SRC_DIR, "../../..");
  const scanSpecs: Array<{ dir: string; exts: readonly string[] }> = [
    { dir: path.join(rootDir, "packages/shared/src"), exts: [".ts"] },
    { dir: path.join(rootDir, "packages/cloud/src"), exts: [".ts"] },
    { dir: path.join(rootDir, "packages/workstation/src"), exts: [".ts"] },
    { dir: path.join(rootDir, "packages/admin/src"), exts: [".js"] },
  ];
  const violations: string[] = [];
  for (const { dir, exts } of scanSpecs) {
    for (const abs of walkProdTsFiles(dir, exts)) {
      const rel = path.relative(rootDir, abs).replace(/\\/g, "/");
      if (rel === "packages/shared/src/doudian/orderIdentity.ts" || rel === "packages/admin/src/sharedDoudianRules.js") continue;
      violations.push(...scanSyntheticChildDup(rel, fs.readFileSync(abs, "utf8")));
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: canonical Doudian API endpoints come from single-source @wxtz/shared DOUDIAN_API_ENDPOINTS", async () => {
  const { lexJsTs } = await loadJsLexer();
  const { DOUDIAN_API_ENDPOINTS } = await import("@wxtz/shared");

  // Endpoints fully centralized across all workstation source files (zero exemptions)
  const STRICT_ENDPOINTS = [
    DOUDIAN_API_ENDPOINTS.productList,
    DOUDIAN_API_ENDPOINTS.productCheckReqComplete,
    DOUDIAN_API_ENDPOINTS.orderSearchList,
    DOUDIAN_API_ENDPOINTS.orderTabCount,
    DOUDIAN_API_ENDPOINTS.orderExport,
    DOUDIAN_API_ENDPOINTS.orderPackageConfig,
    DOUDIAN_API_ENDPOINTS.onlineSendExpressInfo,
    DOUDIAN_API_ENDPOINTS.onlineSendCheck,
    DOUDIAN_API_ENDPOINTS.onlineSendTrackingMatch,
    DOUDIAN_API_ENDPOINTS.onlineSendCreateAndDeliver,
    DOUDIAN_API_ENDPOINTS.onlineSendCancelTrackNos,
    DOUDIAN_API_ENDPOINTS.onlineSendSearchPackageList,
    DOUDIAN_API_ENDPOINTS.aftersaleList,
    DOUDIAN_API_ENDPOINTS.aftersaleCounts,
    DOUDIAN_API_ENDPOINTS.parcelPackageList,
    DOUDIAN_API_ENDPOINTS.parcelFastTagInfo,
    DOUDIAN_API_ENDPOINTS.parcelExceptionAggr,
    DOUDIAN_API_ENDPOINTS.addressAfterSaleList,
    DOUDIAN_API_ENDPOINTS.addressPreCheck,
    DOUDIAN_API_ENDPOINTS.settlementQueryList,
  ];
  const ALL_ENDPOINTS = Object.values(DOUDIAN_API_ENDPOINTS);

  const scanEndpointLiterals = (rel: string, rawSrc: string, endpoints: readonly string[]): string[] => {
    const out: string[] = [];
    const { codeNoComments } = lexJsTs(rawSrc);
    for (const ep of endpoints) {
      if (codeNoComments.includes(ep)) {
        out.push(`${rel}: hardcoded Doudian API endpoint "${ep}" — import DOUDIAN_API_ENDPOINTS from "@wxtz/shared" instead`);
      }
    }
    return out;
  };

  // RED proofs on past duplicated literals in drivers and in-page snippets
  assert.ok(
    scanEndpointLiterals("drivers/egoCdpDriver.ts", `assertMatchedJson(cap, "/shopuser/power/getPackageList", "a", "b", "c");`, STRICT_ENDPOINTS).length === 1,
    "Must catch hardcoded /shopuser/power/getPackageList literal",
  );
  assert.ok(
    scanEndpointLiterals("egoDriver.ts", "const js = `await safeFetchJson(\"/api/order/searchlist?page=0\");`;", STRICT_ENDPOINTS).length === 1,
    "Must catch hardcoded /api/order/searchlist inside template literal",
  );
  assert.ok(
    scanEndpointLiterals("ego/riskForensics.ts", `heavyPathPrefixes: ["/product/tproduct/previewOnline", "/product/tproduct/create"]`, ALL_ENDPOINTS).length === 2,
    "Must catch hardcoded productPreviewOnline/productCreate literals in ego/riskForensics.ts",
  );

  const violations: string[] = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    violations.push(...scanEndpointLiterals(`packages/workstation/src/${rel}`, fs.readFileSync(abs, "utf8"), ALL_ENDPOINTS));
  }
  const sharedDir = path.resolve(SRC_DIR, "../../shared/src");
  for (const abs of walkProdTsFiles(sharedDir)) {
    const rel = path.relative(sharedDir, abs).replace(/\\/g, "/");
    if (rel === "doudian/endpoints.ts") continue;
    violations.push(...scanEndpointLiterals(`packages/shared/src/${rel}`, fs.readFileSync(abs, "utf8"), ALL_ENDPOINTS));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: DoudianOutboundOrderId blocks DoudianSyntheticSlotId at compile time and normalizes outbound IDs at runtime", async () => {
  const {
    formatOutboundDoudianOrderIds,
    parseDoudianExternalOrderId,
    toOutboundDoudianOrderId,
  } = await import("@wxtz/shared");

  // Compile-time type proof: synthetic slot ID MUST NOT be assignable to DoudianOutboundOrderId
  const parsedSynth = parseDoudianExternalOrderId("6948500000000000300_2", "6948500000000000300");
  assert.equal(parsedSynth.kind, "synthetic_slot");
  const synthId: DoudianSyntheticSlotId = parsedSynth.rawId;
  // @ts-expect-error DoudianSyntheticSlotId cannot be assigned directly to DoudianOutboundOrderId
  const _rejectedSyntheticOutbound: DoudianOutboundOrderId = synthId;
  void _rejectedSyntheticOutbound;

  // Valid branded assignments compile cleanly
  const validShop: DoudianOutboundOrderId = parsedSynth.parentId as DoudianShopOrderId;
  const parsedReal = parseDoudianExternalOrderId("6948500000000000399", "6948500000000000300");
  assert.equal(parsedReal.kind, "real_child");
  const validReal: DoudianOutboundOrderId = parsedReal.rawId as DoudianRealSkuOrderId;
  assert.equal(validShop, "6948500000000000300");
  assert.equal(validReal, "6948500000000000399");

  // Runtime boundary normalization proofs
  assert.equal(toOutboundDoudianOrderId("6948500000000000300_2"), "6948500000000000300");
  assert.equal(toOutboundDoudianOrderId("6948500000000000300_2", "6948500000000000300"), "6948500000000000300");
  assert.equal(toOutboundDoudianOrderId("6948500000000000399", "6948500000000000300"), "6948500000000000399");
  assert.equal(toOutboundDoudianOrderId("6948500000000000300", "6948500000000000300"), "6948500000000000300");
  assert.equal(toOutboundDoudianOrderId("6948500000000000400"), "6948500000000000400");
  assert.throws(() => toOutboundDoudianOrderId(""), /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/);
  assert.throws(() => toOutboundDoudianOrderId("   "), /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/);

  assert.deepEqual(
    formatOutboundDoudianOrderIds([
      " 6948500000000000300_1 ",
      "6948500000000000300_2",
      "6948500000000000300",
      "6948500000000000399",
      "",
      "   ",
    ]),
    ["6948500000000000300", "6948500000000000399"],
  );

  const guardSession = new BrowserSession();
  const guardTransport = createEgoCliTransport({ egoBinPath: process.execPath, persistentSession: false });
  const guardDriver = new DoudianEgoCdpDriver({ transport: guardTransport, browserSession: guardSession });
  const onlineLocators = loadEffectiveLocators().writers.onlinePost;
  await guardSession.runExclusive("guard_b16", async (lockToken) => {
    await assert.rejects(
      () => guardTransport.queryAftersalesByOrderIds!([synthId as unknown as DoudianOutboundOrderId]),
      /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/,
    );
    await assert.rejects(
      () => guardTransport.cancelOnlinePostPickup!({
        externalOrderId: synthId as unknown as DoudianOutboundOrderId,
        locators: onlineLocators,
        lockToken,
      }),
      /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/,
    );
    await assert.rejects(
      () => guardDriver.cancelScheduledPickup({
        externalOrderId: "6951234567890_1" as unknown as DoudianOutboundOrderId,
        lockToken,
      }),
      /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/,
    );
    await assert.rejects(
      () => guardTransport.executeOnlinePostGroup({
        input: {
          weaverId: "usr_w1",
          weaverNo: "ZJ26108",
          doudianAddressAlias: "D1-ZJ26108",
          targetOrderIds: ["6951234567890_1" as unknown as DoudianOutboundOrderId],
          primaryCarrier: DEFAULT_PRIMARY_CARRIER,
          fallbackCarrier: "中通快递",
          maxFreightFen: 600,
          knownRefundedOrderIds: [],
          mode: "assist_fill",
        },
        locators: onlineLocators,
        lockToken,
      }),
      /INVALID_DOUDIAN_OUTBOUND_ORDER_ID/,
    );
  });
});
