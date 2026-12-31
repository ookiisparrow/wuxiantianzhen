import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_TEST_SHOP_SLOT,
  DOUDIAN_ORIGIN,
  collectEdgePackRegexEntries,
  createDriftBreakerState,
  isVerifiedTestShopTarget,
  loadDoudianShopProfilesFromEnv,
  normalizeDoudianPlatformShopId,
  normalizeDoudianShopSlot,
  parseDoudianShopRole,
  parseDriftBreakerState,
  validateDoudianEdgePack,
} from "@wxtz/shared";
import safeRegex from "safe-regex2";
import {
  DEFAULT_DRIFT_SNAPSHOT_DIR,
  getBaseEdgePackPath,
  loadValidatedEdgePack,
  readDriftBreakerState,
  resolveDriftBreakerPath,
  writeDriftBreakerState,
} from "../packages/workstation/src/edgePackLoader.ts";
import { sanitizeAriaSnapshot } from "../packages/workstation/src/ariaHealer.ts";
import { READ_PAGE_SHOP_ID_EVAL } from "../packages/workstation/src/ego/riskForensics.ts";
import { writeFileAtomic0600 } from "../packages/workstation/src/fsUtils.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_FLEVER_DEV_PORT = 3890;
export const DEFAULT_FLEVER_WORKSTATION_PORT = 3891;
export const DEFAULT_FLEVER_SANDBOX_REL = path.join(".local-dev", "flever-sandbox");
const RESERVED_DAILY_PORTS = new Set([3880, 3881]);
const NUMERIC_SHOP_ID_RE = /^[1-9]\d{0,31}$/;

function parseFlagArgs(argv) {
  const flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a || !a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq >= 0) {
      flags.set(a.slice(2, eq), a.slice(eq + 1));
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(a.slice(2), next);
      i++;
    } else {
      flags.set(a.slice(2), "true");
    }
  }
  return flags;
}

function parsePort(raw, fallback, label) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 1024 || n > 65535) {
    throw new Error(`${label} 非法（须为 1024–65535 的整数，当前值：${String(raw)}）`);
  }
  return n;
}

function resolveCanonical(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function resolveFleverSandboxPlan(opts = {}) {
  const env = opts.env ?? process.env;
  const repoRoot = path.resolve(opts.repoRoot ?? REPO_ROOT);
  const flags = parseFlagArgs(opts.argv ?? []);

  const rawTestShopId = String(env.WXTZ_DOUDIAN_TEST_SHOP_ID ?? "").trim();
  if (!rawTestShopId) {
    throw new Error(
      [
        "缺少必填环境变量 WXTZ_DOUDIAN_TEST_SHOP_ID（测试备店真实抖店数字 shop_id），已中止启动。",
        "请在 .env.local 或启动命令中配置合法数字店铺 ID，例如：",
        "  WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1=<正式主店数字ID>",
        "  WXTZ_DOUDIAN_TEST_SHOP_ID=<flever备店数字ID>",
        "  WXTZ_DOUDIAN_TEST_SHOP_SLOT=FLEVER",
      ].join("\n"),
    );
  }
  if (!NUMERIC_SHOP_ID_RE.test(rawTestShopId)) {
    throw new Error(
      `WXTZ_DOUDIAN_TEST_SHOP_ID 必须为合法正整数数字（当前值：${rawTestShopId}），请核对抖店后台 shop_id 后重试。`,
    );
  }

  const rawTestSlot = String(env.WXTZ_DOUDIAN_TEST_SHOP_SLOT ?? "").trim();
  const testShopSlot = rawTestSlot ? normalizeDoudianShopSlot(rawTestSlot) : DEFAULT_TEST_SHOP_SLOT;
  if (testShopSlot === "D1" || testShopSlot === "D2") {
    throw new Error(
      `WXTZ_DOUDIAN_TEST_SHOP_SLOT 不允许使用正式店铺槽位 ${testShopSlot}，请改用独立测试备店槽位（默认 ${DEFAULT_TEST_SHOP_SLOT}）。`,
    );
  }

  const profiles = loadDoudianShopProfilesFromEnv(env);
  const prodIds = new Map();
  const d1Id = normalizeDoudianPlatformShopId(env.WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1);
  if (d1Id) prodIds.set("D1", d1Id);
  const legacyD1Id = normalizeDoudianPlatformShopId(env.WXTZ_DOUDIAN_PLATFORM_SHOP_ID);
  if (legacyD1Id && !prodIds.has("D1")) prodIds.set("D1", legacyD1Id);
  else if (legacyD1Id && legacyD1Id !== d1Id) prodIds.set("D1_LEGACY", legacyD1Id);
  const d2Id = normalizeDoudianPlatformShopId(env.WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D2);
  if (d2Id) prodIds.set("D2", d2Id);
  for (const [slot, profile] of Object.entries(profiles)) {
    if (!profile) continue;
    const role = parseDoudianShopRole(profile.role) ?? "prod_shop";
    const pid = normalizeDoudianPlatformShopId(profile.platformShopId);
    if (role === "prod_shop" && pid) prodIds.set(slot, pid);
  }

  for (const [prodSlot, prodPid] of prodIds.entries()) {
    if (prodPid === rawTestShopId) {
      throw new Error(
        `安全红线拦截：WXTZ_DOUDIAN_TEST_SHOP_ID=${rawTestShopId} 与正式店铺 ${prodSlot}（WXTZ_DOUDIAN_PLATFORM_SHOP_ID_${prodSlot}）发生碰撞，严禁把正式店当作备店实测，已立即退出。`,
      );
    }
  }
  if (profiles[testShopSlot] && (parseDoudianShopRole(profiles[testShopSlot].role) ?? "prod_shop") === "prod_shop") {
    throw new Error(`安全红线拦截：店铺槽位 ${testShopSlot} 已登记为正式店铺（prod_shop），禁止用于备店实测。`);
  }

  const devPort = parsePort(
    flags.get("dev-port") ?? env.WXTZ_FLEVER_DEV_PORT,
    DEFAULT_FLEVER_DEV_PORT,
    "WXTZ_FLEVER_DEV_PORT",
  );
  const workstationPort = parsePort(
    flags.get("ws-port") ?? env.WXTZ_FLEVER_WORKSTATION_PORT,
    DEFAULT_FLEVER_WORKSTATION_PORT,
    "WXTZ_FLEVER_WORKSTATION_PORT",
  );
  if (RESERVED_DAILY_PORTS.has(devPort) || RESERVED_DAILY_PORTS.has(workstationPort)) {
    throw new Error(
      `安全隔离拦截：flever 备店实测严禁占用日常端口 3880 / 3881（当前 devPort=${devPort}, workstationPort=${workstationPort}）。`,
    );
  }
  if (devPort === workstationPort) {
    throw new Error(`端口冲突：dev-server 端口（${devPort}）与工作站端口（${workstationPort}）不能相同。`);
  }

  const rawSandboxDir = String(flags.get("sandbox-dir") ?? env.WXTZ_FLEVER_SANDBOX_DIR ?? "").trim();
  const sandboxDir = rawSandboxDir ? path.resolve(repoRoot, rawSandboxDir) : path.join(repoRoot, DEFAULT_FLEVER_SANDBOX_REL);
  const canonSandbox = resolveCanonical(sandboxDir);
  const forbiddenTreeRoots = [
    resolveCanonical(path.join(os.homedir(), ".wxtz-workstation")),
    resolveCanonical(path.join(os.homedir(), ".wuxiantianzhen")),
  ];
  const forbiddenExactDirs = [
    resolveCanonical(path.join(repoRoot, ".local-dev")),
    resolveCanonical(repoRoot),
  ];
  if (
    forbiddenTreeRoots.some((d) => canonSandbox === d || canonSandbox.startsWith(`${d}${path.sep}`)) ||
    forbiddenExactDirs.some((d) => canonSandbox === d)
  ) {
    throw new Error(`安全隔离拦截：flever 沙箱目录不可指向日常数据目录或仓库根目录（${sandboxDir}）。`);
  }

  const dataDir = path.join(sandboxDir, "dev-data");
  const statePath = path.join(sandboxDir, "workstation-state.json");
  const queuePath = path.join(sandboxDir, "workstation-state.json.queue.json");
  const dispatchWalPath = path.join(sandboxDir, "workstation-state.json.dispatch-wal.json");
  const overridePath = path.join(sandboxDir, "locators.override.json");
  const hotFolderDir = path.join(sandboxDir, "csv-hotfolder");
  const egoSpaceName = String(env.WXTZ_FLEVER_EGO_SPACE_NAME ?? "").trim() || "wxtz-doudian-flever-sandbox";
  const workstationToken =
    String(env.WXTZ_FLEVER_WORKSTATION_TOKEN ?? "").trim() ||
    `flever_${crypto.createHash("sha256").update(`${canonSandbox}:${rawTestShopId}`).digest("hex").slice(0, 32)}`;
  const cloudApiUrl = `http://127.0.0.1:${devPort}/wxtz-api`;
  const templateProductId = normalizeDoudianPlatformShopId(env.WXTZ_DOUDIAN_TEST_TEMPLATE_PRODUCT_ID) ?? profiles[testShopSlot]?.templateProductId;
  const leafCategoryId = normalizeDoudianPlatformShopId(env.WXTZ_DOUDIAN_TEST_LEAF_CATEGORY_ID) ?? profiles[testShopSlot]?.leafCategoryId;

  const childEnv = {
    ...env,
    WXTZ_ENV_STAGE: "local",
    WXTZ_SIM_ONLY: "0",
    WXTZ_DEV_PORT: String(devPort),
    WXTZ_WORKSTATION_PORT: String(workstationPort),
    WXTZ_DEV_DATA_DIR: dataDir,
    WXTZ_CLOUD_API_URL: cloudApiUrl,
    WXTZ_WORKSTATION_TOKEN: workstationToken,
    WXTZ_STATE_PATH: statePath,
    WXTZ_QUEUE_PATH: queuePath,
    WXTZ_DISPATCH_WAL_PATH: dispatchWalPath,
    WXTZ_OVERRIDE_PATH: overridePath,
    WXTZ_HOT_FOLDER_DIR: hotFolderDir,
    WXTZ_EGO_SPACE_NAME: egoSpaceName,
    WXTZ_DOUDIAN_ORIGIN: DOUDIAN_ORIGIN,
    WXTZ_DOUDIAN_SHOP_ID: testShopSlot,
    WXTZ_DOUDIAN_TEST_SHOP_SLOT: testShopSlot,
    WXTZ_DOUDIAN_TEST_SHOP_ID: rawTestShopId,
  };

  return {
    ok: true,
    dryRun: flags.get("dry-run") === "true",
    canaryPack: flags.get("canary-pack") === "true",
    writeBreaker: flags.get("write-breaker") === "true",
    json: flags.get("json") === "true",
    reset: flags.get("reset") === "true",
    runtimeMode: "test_shop",
    devPort,
    workstationPort,
    cloudApiUrl,
    adminUrl: `http://127.0.0.1:${devPort}/`,
    workstationUrl: `http://127.0.0.1:${workstationPort}`,
    doudianOrigin: DOUDIAN_ORIGIN,
    testShopSlot,
    testShopId: rawTestShopId,
    ...(templateProductId ? { templateProductId } : {}),
    ...(leafCategoryId ? { leafCategoryId } : {}),
    sandboxDir,
    dataDir,
    statePath,
    queuePath,
    dispatchWalPath,
    overridePath,
    hotFolderDir,
    egoSpaceName,
    childEnv,
  };
}

export function validateLocalEdgePackWithSafeRegex(basePath = getBaseEdgePackPath()) {
  const raw = JSON.parse(fs.readFileSync(basePath, "utf8"));
  const res = validateDoudianEdgePack(raw, {
    isSafeRegex: (pattern) => safeRegex(pattern),
    allowLoopbackUrls: true,
  });
  if (!res.ok) return { ok: false, errors: res.errors, regexEntries: [] };
  const regexEntries = collectEdgePackRegexEntries(res.pack);
  const unsafe = regexEntries.filter((e) => !safeRegex(e.pattern));
  if (unsafe.length > 0) {
    return {
      ok: false,
      errors: unsafe.map((u) => `${u.path}: safe-regex2 rejected pattern "${u.pattern}"`),
      regexEntries,
    };
  }
  return { ok: true, pack: res.pack, regexCount: regexEntries.length, regexEntries };
}

export function buildCanaryEgoScript(opts) {
  const { spaceName, origin, pack, templateProductId, leafCategoryId, expectedTestShopId = "", prodShopIds = [] } = opts;
  const clonePath = String(pack.writers.productClone.cloneUrlTemplate || "")
    .replace("{templateProductId}", templateProductId || pack.goldenTemplate.templateProductId)
    .replace("{leafCategoryId}", leafCategoryId || pack.goldenTemplate.leafCategoryId);
  const cfg = {
    spaceName,
    origin,
    expectedTestShopId,
    prodShopIds,
    goodsListUrl: `${origin}/ffa/g/list`,
    onlinePostUrl: `${origin}/ffa/morder/logistics/online-post`,
    addressListUrl: `${origin}/ffa/morder/logistics/address-list`,
    cloneUrl: clonePath.startsWith("http") ? clonePath : `${origin}${clonePath}`,
    presaleRules: pack.presaleRules,
    writers: {
      productClone: pack.writers.productClone,
      stockDrawer: pack.writers.stockDrawer,
      onlinePost: pack.writers.onlinePost,
      addressModal: pack.writers.addressModal,
    },
  };
  return `(async () => {
const CFG = ${JSON.stringify(cfg)};
const existingSpaces = await listTaskSpaces();
const found = existingSpaces.find((s) => s.name === CFG.spaceName);
const task = !found ? await taskSpace(CFG.spaceName)
  : found.ownership === "user" ? await claimTaskSpace(found.id)
  : found.ownership === "agentDelegatedToUser" ? await takeOverTaskSpace(found.id)
  : await taskSpace(found.id);
const pages = await task.pages();
const page = pages[0] ?? (await task.adopt((await task.tabs())[0].page));

const checkRisk = async () => await page.evaluate(() => {
  const href = String(location.href || "");
  const isVerifyUrl = /verifycenter|bdturing/i.test(href);
  const isAuthUrl = !isVerifyUrl && /\\/login|passport\\.jinritemai/i.test(href);
  const hasVc = window.__vc_is_render__ === true || Boolean(document.querySelector("#captcha_container, .captcha_verify_container, iframe[src*='verifycenter'], iframe[src*='bdturing']"));
  const txt = String(document.body?.innerText || "").slice(0, 1500);
  return {
    href,
    authRedirected: isAuthUrl || /扫码登录|账号登录|手机号登录/.test(txt),
    captchaDetected: isVerifyUrl || hasVc || /请完成滑块|安全验证|人机验证/.test(txt),
  };
});

const snapAria = async () => {
  try { return String(await page.snapshot()).slice(0, 8000); } catch { return ""; }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pollCheck = async (fn, isReady, timeoutMs = 12000) => {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!isReady(last) && Date.now() < deadline) {
    await sleep(500);
    last = await fn();
  }
  return last;
};

await page.goto(CFG.goodsListUrl, { timeout: 35000 });
await sleep(1200);
const risk0 = await checkRisk();
if (risk0.authRedirected || risk0.captchaDetected) {
  console.log(JSON.stringify({
    status: "paused_human_verify",
    verifyType: risk0.authRedirected ? "auth_expired" : "captcha",
    reason: risk0.authRedirected ? "flever 登录态已过期，请人工扫码登录" : "flever 触发滑块/安全验证，已被动停机零点击",
  }));
  return;
}

const observedShopId = await pollCheck(
  async () => String(await ${READ_PAGE_SHOP_ID_EVAL}).trim(),
  (id) => Boolean(id),
  8000,
);
if (
  !observedShopId
  || (CFG.expectedTestShopId && observedShopId !== CFG.expectedTestShopId)
  || (Array.isArray(CFG.prodShopIds) && CFG.prodShopIds.includes(observedShopId))
) {
  console.log(JSON.stringify({
    status: "shop_mismatch",
    observedShopId,
    reason: !observedShopId ? "未能从页面提取 shop_id，按 Fail-Closed 中止后续导航" : "实测 shop_id 与测试备店不匹配或命中正式店，立即中止后续导航",
  }));
  return;
}
const driftedModules = [];
const pushDrift = (module, reason, failedChecks) => driftedModules.push({ module, reason, failedChecks });

const goodsCheck = await pollCheck(
  () => page.evaluate((sel) => ({ hasSearch: Boolean(document.querySelector(sel.searchInput)) }), CFG.writers.stockDrawer),
  (r) => r.hasSearch,
);
if (!goodsCheck.hasSearch) {
  pushDrift("stockDrawer", "商品列表搜索框定位器失效", [CFG.writers.stockDrawer.searchInput]);
}

await page.goto(CFG.onlinePostUrl, { timeout: 35000 });
await sleep(1200);
const risk1 = await checkRisk();
if (risk1.authRedirected || risk1.captchaDetected) {
  console.log(JSON.stringify({
    status: "paused_human_verify",
    verifyType: risk1.authRedirected ? "auth_expired" : "captcha",
    reason: risk1.authRedirected ? "在线寄件页登录态失效" : "在线寄件页触发安全验证，已被动停机零点击",
    observedShopId,
  }));
  return;
}
const opCheck = await pollCheck(
  () => page.evaluate((sel) => ({
    hasOrderInput: Boolean(document.querySelector(sel.orderIdInput) || document.querySelector(sel.orderSearchTextarea)),
    hasAftersale: Boolean(document.querySelector(sel.aftersaleStatusInput)),
  }), CFG.writers.onlinePost),
  (r) => r.hasOrderInput && r.hasAftersale,
);
const opMiss = [];
if (!opCheck.hasOrderInput) opMiss.push(CFG.writers.onlinePost.orderIdInput);
if (!opCheck.hasAftersale) opMiss.push(CFG.writers.onlinePost.aftersaleStatusInput);
if (opMiss.length > 0) pushDrift("onlinePost", "在线寄件页核心定位器失效", opMiss);

await page.goto(CFG.cloneUrl, { timeout: 35000 });
await sleep(1500);
const risk2 = await checkRisk();
if (risk2.authRedirected || risk2.captchaDetected) {
  console.log(JSON.stringify({
    status: "paused_human_verify",
    verifyType: risk2.authRedirected ? "auth_expired" : "captcha",
    reason: risk2.authRedirected ? "建品母版页登录态失效" : "建品母版页触发安全验证，已被动停机零点击",
    observedShopId,
  }));
  return;
}
const cloneCheck = await pollCheck(
  () => page.evaluate(({ sel, pr }) => {
    const hasTitle = Boolean(document.querySelector(sel.titleInput));
    const mixedRe = new RegExp(pr.mixedExcludeRegex);
    const preRe = new RegExp(pr.presaleLabelRegex);
    const labels = [...document.querySelectorAll("label, [role='radio'], [class*='radio-wrapper']")]
      .map((el) => String(el.textContent || "").replace(/\\s+/g, "").trim())
      .filter((t) => t && !mixedRe.test(t));
    const hasPresaleRadio = labels.some((t) => preRe.test(t));
    return { hasTitle, hasPresaleRadio };
  }, { sel: CFG.writers.productClone, pr: CFG.presaleRules }),
  (r) => r.hasTitle && r.hasPresaleRadio,
  15000,
);
if (!cloneCheck.hasTitle) pushDrift("productClone", "建品标题输入框定位器失效", [CFG.writers.productClone.titleInput]);
if (!cloneCheck.hasPresaleRadio) pushDrift("presaleRules", "预售单选框文案/结构漂移", [CFG.presaleRules.presaleLabelRegex]);

await page.goto(CFG.addressListUrl, { timeout: 35000 });
await sleep(1200);
const risk3 = await checkRisk();
if (risk3.authRedirected || risk3.captchaDetected) {
  console.log(JSON.stringify({
    status: "paused_human_verify",
    verifyType: risk3.authRedirected ? "auth_expired" : "captcha",
    reason: risk3.authRedirected ? "地址库页登录态失效" : "地址库页触发安全验证，已被动停机零点击",
    observedShopId,
  }));
  return;
}
const addrCheck = await pollCheck(
  () => page.evaluate((btnText) => {
    const hasNewBtn = [...document.querySelectorAll("button, a, span")].some((el) => String(el.textContent || "").trim().includes(btnText));
    return { hasNewBtn };
  }, CFG.writers.addressModal.newAddressButtonText),
  (r) => r.hasNewBtn,
);
if (!addrCheck.hasNewBtn) pushDrift("addressModal", "地址库新建地址入口定位器失效", [CFG.writers.addressModal.newAddressButtonText]);

const ariaSnapshot = driftedModules.length > 0 ? await snapAria() : "";
console.log(JSON.stringify({
  status: driftedModules.length > 0 ? "drift_detected" : "ok",
  observedShopId,
  driftedModules,
  ariaSnapshot,
}));
})();
`;
}

export async function runDefaultEgoCanaryProbe(opts) {
  const egoBin = process.env.EGO_BROWSER_BIN?.trim() || path.join(os.homedir(), ".local", "bin", "ego-browser");
  const script = buildCanaryEgoScript(opts);
  const rawOut = execFileSync(egoBin, ["nodejs"], {
    input: script,
    encoding: "utf8",
    timeout: 120_000,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = String(rawOut ?? "").trim().split(/\r?\n/).filter(Boolean);
  const lastJson = [...lines].reverse().find((l) => l.trim().startsWith("{"));
  if (!lastJson) throw new Error(`ego-browser 未返回结构化 JSON（输出尾行：${lines.slice(-1)[0] ?? ""}）`);
  return JSON.parse(lastJson);
}

const DRIFT_BREAKER_SLOTS_SCHEMA_VERSION = 1;
const FORBIDDEN_SLOT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function resolveDriftBreakerSlotsPath(breakerPath) {
  return `${resolveDriftBreakerPath(breakerPath)}.slots.json`;
}

function hashDriftModules(modules) {
  const sorted = Object.keys(modules ?? {})
    .sort()
    .map((k) => [k, modules[k]]);
  return crypto.createHash("sha256").update(JSON.stringify(sorted)).digest("hex").slice(0, 16);
}

function hasUnsafeObjKey(obj) {
  for (const key of FORBIDDEN_SLOT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) return true;
  }
  return false;
}

function readTrustedBreakerModulesBySlot(slotsPath, existing) {
  if (!existing?.active || existing.source === "manual") return {};
  const existingSlot = existing.shopSlot.trim().toUpperCase();
  const fallback = { [existingSlot]: { ...existing.modules } };
  if (!fs.existsSync(slotsPath)) return fallback;
  try {
    const raw = JSON.parse(fs.readFileSync(slotsPath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || hasUnsafeObjKey(raw)) return fallback;
    if (raw.schemaVersion !== DRIFT_BREAKER_SLOTS_SCHEMA_VERSION) return fallback;
    if (raw.ownerShopSlot !== existingSlot || raw.ownerUpdatedAt !== existing.updatedAt) return fallback;
    if (raw.ownerModulesHash !== hashDriftModules(existing.modules)) return fallback;
    if (!raw.bySlot || typeof raw.bySlot !== "object" || Array.isArray(raw.bySlot) || hasUnsafeObjKey(raw.bySlot)) return fallback;
    const restored = {};
    for (const [rawSlot, rawMods] of Object.entries(raw.bySlot)) {
      const slot = rawSlot.trim().toUpperCase();
      if (!slot || FORBIDDEN_SLOT_KEYS.has(slot.toLowerCase())) continue;
      if (!rawMods || typeof rawMods !== "object" || Array.isArray(rawMods) || hasUnsafeObjKey(rawMods)) continue;
      const validated = parseDriftBreakerState({
        schemaVersion: existing.schemaVersion,
        active: Object.keys(rawMods).length > 0,
        updatedAt: existing.updatedAt,
        source: existing.source,
        shopSlot: slot,
        modules: rawMods,
      });
      if (validated && validated.active) restored[slot] = validated.modules;
    }
    return Object.keys(restored).length > 0 ? restored : fallback;
  } catch (err) {
    console.warn("[dev:flever] read drift breaker slot sidecar failed, falling back to existing breaker:", err instanceof Error ? err.message : String(err));
    return fallback;
  }
}

export async function runCanaryPackCheck(opts = {}) {
  const env = opts.env ?? process.env;
  const plan = opts.plan ?? resolveFleverSandboxPlan({ env, repoRoot: opts.repoRoot ?? REPO_ROOT, argv: opts.argv ?? [] });
  if (!plan || plan.ok === false || !plan.testShopSlot || !plan.testShopId) {
    return {
      ok: false,
      status: "invalid_plan",
      errors: Array.isArray(plan?.errors) ? plan.errors : ["备店测试计划无效（缺少 testShopSlot / testShopId）"],
    };
  }
  const basePath = opts.basePath ?? getBaseEdgePackPath();
  const packCheck = validateLocalEdgePackWithSafeRegex(basePath);
  if (!packCheck.ok) {
    return {
      ok: false,
      status: "invalid_pack",
      testShopSlot: plan.testShopSlot,
      testShopId: plan.testShopId,
      errors: packCheck.errors,
    };
  }
  const effectivePack = loadValidatedEdgePack({
    basePath,
    overridePath: opts.overridePath ?? plan.overridePath,
    isSafeRegex: (p) => safeRegex(p),
  });
  const profiles = loadDoudianShopProfilesFromEnv(env);
  const extraProdShopIds = [
    env.WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1,
    env.WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D2,
    env.WXTZ_DOUDIAN_PLATFORM_SHOP_ID,
  ]
    .map((v) => normalizeDoudianPlatformShopId(v))
    .filter(Boolean);

  // Offline dry-run validates schema + safe-regex2 + target lock plan without launching browser.
  if (opts.dryRun ?? plan.dryRun) {
    const planLockOk = isVerifiedTestShopTarget({
      logicalShopId: plan.testShopSlot,
      observedShopId: plan.testShopId,
      profiles,
      extraProdShopIds,
    });
    if (!planLockOk) {
      return {
        ok: false,
        status: "shop_mismatch",
        testShopSlot: plan.testShopSlot,
        testShopId: plan.testShopId,
        errors: [`isVerifiedTestShopTarget 拒绝目标槽位 ${plan.testShopSlot} (shop_id=${plan.testShopId})`],
      };
    }
    return {
      ok: true,
      status: "ok",
      mode: "dry_run",
      version: effectivePack.version,
      schemaVersion: effectivePack.schemaVersion,
      regexCount: packCheck.regexCount,
      testShopSlot: plan.testShopSlot,
      testShopId: plan.testShopId,
    };
  }

  const probeRunner = opts.probeRunner ?? runDefaultEgoCanaryProbe;
  const rawProbe = await probeRunner({
    spaceName: plan.egoSpaceName,
    origin: opts.origin ?? plan.doudianOrigin,
    pack: effectivePack,
    templateProductId: plan.templateProductId,
    leafCategoryId: plan.leafCategoryId,
    expectedTestShopId: plan.testShopId,
    prodShopIds: extraProdShopIds,
  });

  if (rawProbe.status === "paused_human_verify") {
    return {
      ok: false,
      status: "paused_human_verify",
      verifyType: rawProbe.verifyType ?? "captcha",
      reason: rawProbe.reason ?? "flever 触发登录过期或安全验证，已被动停机零点击",
      testShopSlot: plan.testShopSlot,
      testShopId: plan.testShopId,
      ...(rawProbe.observedShopId ? { observedShopId: rawProbe.observedShopId } : {}),
    };
  }

  const observedShopId = String(rawProbe.observedShopId ?? "").trim();
  if (
    !observedShopId
    || !isVerifiedTestShopTarget({
      logicalShopId: plan.testShopSlot,
      observedShopId,
      profiles,
      extraProdShopIds,
    })
  ) {
    return {
      ok: false,
      status: "shop_mismatch",
      reason: !observedShopId
        ? `未获取实测 shop_id，按 Fail-Closed 拒绝放行或清理断路器（槽位 ${plan.testShopSlot} 绑定 ${plan.testShopId}）`
        : `实测 shop_id=${observedShopId} 未通过 isVerifiedTestShopTarget 硬锁（槽位 ${plan.testShopSlot} 绑定 ${plan.testShopId}）`,
      testShopSlot: plan.testShopSlot,
      testShopId: plan.testShopId,
      ...(observedShopId ? { observedShopId } : {}),
    };
  }

  const driftedModules = Array.isArray(rawProbe.driftedModules) ? rawProbe.driftedModules : [];
  if (driftedModules.length > 0) {
    let breakerPath;
    let savedBreaker = null;
    if (opts.writeBreaker ?? plan.writeBreaker) {
      const existing = readDriftBreakerState(opts.breakerPath);
      const isManualActive = Boolean(existing?.active && existing.source === "manual");
      const currentSlot = plan.testShopSlot.trim().toUpperCase();
      const nextBreaker = createDriftBreakerState({
        source: isManualActive ? "manual" : (opts.breakerSource ?? "canary_pack"),
        shopSlot: isManualActive ? existing.shopSlot : currentSlot,
        driftedModules,
      });
      const slotsPath = resolveDriftBreakerSlotsPath(opts.breakerPath);
      let nextBySlot = null;
      if (isManualActive) {
        nextBreaker.modules = { ...nextBreaker.modules, ...existing.modules };
        nextBreaker.active = Object.keys(nextBreaker.modules).length > 0;
      } else {
        const bySlot = readTrustedBreakerModulesBySlot(slotsPath, existing);
        bySlot[currentSlot] = { ...nextBreaker.modules };
        const mergedModules = {};
        for (const [slot, mods] of Object.entries(bySlot)) {
          if (slot === currentSlot) continue;
          Object.assign(mergedModules, mods);
        }
        Object.assign(mergedModules, bySlot[currentSlot]);
        nextBreaker.modules = mergedModules;
        nextBreaker.active = Object.keys(mergedModules).length > 0;
        nextBySlot = bySlot;
      }
      breakerPath = writeDriftBreakerState(nextBreaker, opts.breakerPath);
      savedBreaker = nextBreaker;
      if (nextBySlot) {
        const validatedWritten = parseDriftBreakerState(nextBreaker);
        if (validatedWritten) {
          try {
            writeFileAtomic0600(
              slotsPath,
              JSON.stringify(
                {
                  schemaVersion: DRIFT_BREAKER_SLOTS_SCHEMA_VERSION,
                  ownerShopSlot: validatedWritten.shopSlot,
                  ownerUpdatedAt: validatedWritten.updatedAt,
                  ownerModulesHash: hashDriftModules(validatedWritten.modules),
                  bySlot: nextBySlot,
                },
                null,
                2,
              ),
              { throwOnError: true },
            );
          } catch (err) {
            console.warn("[dev:flever] persist drift breaker slot sidecar failed (breaker already written):", err instanceof Error ? err.message : String(err));
          }
        }
      }
    }
    let ariaSnapshotPath;
    if (rawProbe.ariaSnapshot) {
      try {
        const snapDir = opts.snapshotDir ?? DEFAULT_DRIFT_SNAPSHOT_DIR;
        const sanitized = sanitizeAriaSnapshot(rawProbe.ariaSnapshot);
        ariaSnapshotPath = path.join(snapDir, `drift_${Date.now()}.aria.txt`);
        writeFileAtomic0600(ariaSnapshotPath, sanitized, { throwOnError: true });
        if (savedBreaker && breakerPath) {
          savedBreaker.lastAriaSnapshotPath = ariaSnapshotPath;
          writeDriftBreakerState(savedBreaker, opts.breakerPath);
        }
      } catch (err) {
        console.warn("[dev:flever] persist redacted ARIA snapshot failed (breaker already written):", err instanceof Error ? err.message : String(err));
        ariaSnapshotPath = undefined;
      }
    }
    return {
      ok: false,
      status: "drift_detected",
      testShopSlot: plan.testShopSlot,
      testShopId: plan.testShopId,
      observedShopId,
      driftedModules,
      ...(ariaSnapshotPath ? { ariaSnapshotPath } : {}),
      ...(breakerPath ? { breakerPath } : {}),
    };
  }

  if (rawProbe.status !== "ok") {
    return {
      ok: false,
      status: "probe_error",
      reason: rawProbe.reason ?? `探针返回非健康状态 "${String(rawProbe.status)}"，按 Fail-Closed 中止`,
      testShopSlot: plan.testShopSlot,
      testShopId: plan.testShopId,
      observedShopId,
    };
  }

  return {
    ok: true,
    status: "ok",
    mode: "live",
    version: effectivePack.version,
    schemaVersion: effectivePack.schemaVersion,
    regexCount: packCheck.regexCount,
    testShopSlot: plan.testShopSlot,
    testShopId: plan.testShopId,
    ...(observedShopId ? { observedShopId } : {}),
  };
}

function summarizePlan(plan) {
  const { childEnv: _omitEnv, ...safe } = plan;
  return safe;
}

async function runFleverCli() {
  let plan;
  try {
    plan = resolveFleverSandboxPlan({ argv: process.argv.slice(2), env: process.env, repoRoot: REPO_ROOT });
  } catch (err) {
    console.error(`[dev:flever] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  if (plan.canaryPack) {
    try {
      const res = await runCanaryPackCheck({ plan });
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.ok ? 0 : res.status === "paused_human_verify" ? 2 : 3);
    } catch (err) {
      console.error(`[dev:flever --canary-pack] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }

  if (plan.dryRun) {
    console.log(JSON.stringify(summarizePlan(plan), null, 2));
    process.exit(0);
  }

  fs.mkdirSync(plan.sandboxDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(plan.dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(plan.hotFolderDir, { recursive: true, mode: 0o700 });

  console.log(
    [
      `[dev:flever] 启动备店实测隔离沙箱（runtimeMode=test_shop）`,
      `  备店槽位: ${plan.testShopSlot} (shop_id=${plan.testShopId})`,
      `  本机后端: ${plan.cloudApiUrl} (管理台 ${plan.adminUrl})`,
      `  本机助手: ${plan.workstationUrl} (ego space=${plan.egoSpaceName})`,
      `  隔离目录: ${plan.sandboxDir}`,
    ].join("\n"),
  );

  const devArgs = [
    path.join(REPO_ROOT, "scripts", "dev-server.ts"),
    "--port", String(plan.devPort),
    "--data-dir", plan.dataDir,
    "--run-id", "flever-sandbox",
    ...(plan.reset ? ["--reset"] : []),
  ];
  const wsArgs = [path.join(REPO_ROOT, "packages", "workstation", "src", "server.ts")];

  const devChild = spawn(process.execPath, devArgs, { cwd: REPO_ROOT, env: plan.childEnv, stdio: "inherit" });
  const wsChild = spawn(process.execPath, wsArgs, { cwd: REPO_ROOT, env: plan.childEnv, stdio: "inherit" });
  const children = [devChild, wsChild];
  let shuttingDown = false;

  const shutdown = (code, reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (reason) console.error(`[dev:flever] ${reason}`);
    for (const c of children) {
      if (c.exitCode === null && c.signalCode === null) {
        try {
          c.kill("SIGTERM");
        } catch (err) {
          console.warn(`[dev:flever] SIGTERM 子进程失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    const timer = setTimeout(() => {
      for (const c of children) {
        if (c.exitCode === null && c.signalCode === null) {
          try {
            c.kill("SIGKILL");
          } catch (err) {
            console.warn(`[dev:flever] SIGKILL 子进程失败：${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      process.exit(code);
    }, 3000);
    timer.unref?.();
    void Promise.all(
      children.map((c) => (c.exitCode !== null || c.signalCode !== null ? Promise.resolve() : new Promise((r) => c.once("exit", r)))),
    ).then(() => {
      clearTimeout(timer);
      process.exit(code);
    });
  };

  const onChildExit = (name, code, sig) => {
    if (shuttingDown) return;
    const isGracefulStop = sig === "SIGINT" || sig === "SIGTERM";
    const exitCode = isGracefulStop ? 0 : (sig ? 1 : (code ?? 0));
    const reason = exitCode === 0
      ? undefined
      : `${name} 异常退出（code=${code ?? "-"} sig=${sig ?? "-"}），联动停止另一进程`;
    shutdown(exitCode, reason);
  };

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  devChild.on("error", (err) => shutdown(1, `dev-server 启动失败：${err instanceof Error ? err.message : String(err)}`));
  wsChild.on("error", (err) => shutdown(1, `workstation 启动失败：${err instanceof Error ? err.message : String(err)}`));
  devChild.on("exit", (code, sig) => onChildExit("dev-server", code, sig));
  wsChild.on("exit", (code, sig) => onChildExit("workstation", code, sig));
}

if (process.argv[1] && resolveCanonical(process.argv[1]) === resolveCanonical(fileURLToPath(import.meta.url))) {
  void runFleverCli();
}
