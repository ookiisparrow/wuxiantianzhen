import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_TEST_SHOP_SLOT,
  DOUDIAN_ORIGIN,
  loadDoudianShopProfilesFromEnv,
  normalizeDoudianPlatformShopId,
  normalizeDoudianShopSlot,
  parseDoudianShopRole,
} from "@wxtz/shared";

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
  const d1Id = normalizeDoudianPlatformShopId(env.WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1 ?? env.WXTZ_DOUDIAN_PLATFORM_SHOP_ID);
  if (d1Id) prodIds.set("D1", d1Id);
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

function summarizePlan(plan) {
  const { childEnv: _omitEnv, ...safe } = plan;
  return safe;
}

function runFleverCli() {
  let plan;
  try {
    plan = resolveFleverSandboxPlan({ argv: process.argv.slice(2), env: process.env, repoRoot: REPO_ROOT });
  } catch (err) {
    console.error(`[dev:flever] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runFleverCli();
}
