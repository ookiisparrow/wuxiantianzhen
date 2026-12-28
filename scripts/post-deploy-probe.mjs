#!/usr/bin/env node
/**
 * Deterministic read-only post-deploy probe (zero production DB writes, <= 25s hard budget).
 *
 * Stages:
 *   - fn:   GET /wxtz-api/health, POST buyer.listCatalog, POST admin.systemHealthCheck
 *           (asserts ledgerReconcile & cloudCrons are explicitly "green" or "yellow")
 *   - edge: GET /admin/release.json (asserts gitSha matches expected) and
 *           GET <wsUrl>/health (+ /api/workstation/status when runtimeMode is not on /health,
 *           asserts runtimeMode === "prod")
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { isMainModule } from "./verify-receipt.mjs";

export const DEFAULT_PROBE_TIMEOUT_MS = 25_000;
export const DEFAULT_PROD_ENV_ID = "cloud1-d8g0zdtwsc86f0ed8";
export const DEFAULT_PROD_API_URL = "https://cloud1-d8g0zdtwsc86f0ed8.service.tcloudbase.com/wxtz-api";
export const DEFAULT_PROD_ADMIN_URL = "https://cloud1-d8g0zdtwsc86f0ed8-1557746601.tcloudbaseapp.com/admin";
export const DEFAULT_WORKSTATION_URL = "http://127.0.0.1:3881";

const VALID_PHASES = new Set(["fn", "edge", "all"]);

function trimSlash(url) {
  return String(url ?? "").trim().replace(/\/+$/, "");
}

function normalizeSha(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(s) ? s : "";
}

function shaMatches(actualRaw, expectedRaw) {
  const actual = normalizeSha(actualRaw);
  const expected = normalizeSha(expectedRaw);
  if (!actual || !expected) return false;
  if (actual === expected) return true;
  const len = Math.min(actual.length, expected.length);
  return len >= 7 && actual.slice(0, len) === expected.slice(0, len);
}

function readLocalWorkstationState(env = process.env) {
  const home = env.WXTZ_WORKSTATION_HOME || path.join(os.homedir(), ".wxtz-workstation");
  for (const name of ["workstation-state.json", "config.json"]) {
    const fp = path.join(home, name);
    try {
      if (!fs.existsSync(fp)) continue;
      const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    } catch {}
  }
  return null;
}

function resolveProbeTokens({ adminToken, wsToken, env = process.env, envId = DEFAULT_PROD_ENV_ID, apiUrl = "", wsUrl = "", readLocalState = true }) {
  let resolvedAdminToken = String(adminToken ?? env.WXTZ_ADMIN_TOKEN ?? "").trim();
  let resolvedWsToken = String(wsToken ?? env.WXTZ_WORKSTATION_TOKEN ?? "").trim();
  const normEnvId = String(envId ?? DEFAULT_PROD_ENV_ID).trim() || DEFAULT_PROD_ENV_ID;
  const normApiUrl = trimSlash(apiUrl);
  const normWsUrl = trimSlash(wsUrl);
  const isProdApiHost = !normApiUrl || normApiUrl === DEFAULT_PROD_API_URL;
  const isProdWsHost = !normWsUrl || normWsUrl === DEFAULT_WORKSTATION_URL;
  const allowLocalFallback = readLocalState && normEnvId === DEFAULT_PROD_ENV_ID && isProdApiHost && isProdWsHost;
  if (allowLocalFallback && (!resolvedAdminToken || !resolvedWsToken)) {
    const st = readLocalWorkstationState(env);
    if (!resolvedAdminToken) {
      const candidate = st?.prodProfile?.cloudAdminToken ?? st?.config?.prodProfile?.cloudAdminToken;
      if (typeof candidate === "string" && candidate.trim()) resolvedAdminToken = candidate.trim();
    }
    if (!resolvedWsToken) {
      const candidate = st?.workstationToken ?? st?.config?.workstationToken;
      if (typeof candidate === "string" && candidate.trim()) resolvedWsToken = candidate.trim();
    }
  }
  return { adminToken: resolvedAdminToken, wsToken: resolvedWsToken };
}

function remainingTimeoutMs(deadlineMs) {
  const left = Math.floor(deadlineMs - Date.now());
  if (left <= 0) return 0;
  return Math.min(left, 8_000);
}

async function fetchJsonChecked(fetchFn, url, init, deadlineMs) {
  const timeoutMs = remainingTimeoutMs(deadlineMs);
  if (timeoutMs <= 0) {
    return { ok: false, status: 0, json: null, error: "probe_deadline_exceeded" };
  }
  try {
    const res = await fetchFn(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, json, error: res.ok ? null : `HTTP ${res.status}` };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      json: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function buildApiEndpoints(rawApiUrl) {
  const base = trimSlash(rawApiUrl);
  if (base.endsWith("/wxtz-api")) {
    return { healthUrl: `${base}/health`, rpcUrl: base };
  }
  return { healthUrl: `${base}/wxtz-api/health`, rpcUrl: `${base}/wxtz-api` };
}

export async function runPostDeployProbe(opts = {}) {
  const startedAtMs = Date.now();
  const phase = String(opts.phase ?? "all");
  if (!VALID_PHASES.has(phase)) {
    return {
      ok: false,
      phase,
      durationMs: 0,
      dbWrites: 0,
      checks: [],
      error: `非法 phase "${phase}"，仅支持 fn|edge|all`,
    };
  }
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const rawTimeout = Number(opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  const budgetMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.min(Math.floor(rawTimeout), DEFAULT_PROBE_TIMEOUT_MS)
    : DEFAULT_PROBE_TIMEOUT_MS;
  const deadlineMs = startedAtMs + budgetMs;

  const envId = String(opts.envId ?? env.WXTZ_TCB_ENV_ID ?? DEFAULT_PROD_ENV_ID).trim() || DEFAULT_PROD_ENV_ID;
  const explicitApiUrl = trimSlash(opts.apiUrl ?? env.WXTZ_CLOUD_ENDPOINT_URL ?? "");
  const explicitAdminUrl = trimSlash(opts.adminUrl ?? env.WXTZ_ADMIN_PUBLIC_URL ?? "");
  const explicitWsUrl = trimSlash(opts.wsUrl ?? env.WXTZ_WORKSTATION_URL ?? "");
  const isCustomEnv = envId !== DEFAULT_PROD_ENV_ID;
  const apiUrl = explicitApiUrl || (isCustomEnv ? `https://${envId}.service.tcloudbase.com/wxtz-api` : DEFAULT_PROD_API_URL);
  const adminUrl = explicitAdminUrl || (isCustomEnv ? "" : DEFAULT_PROD_ADMIN_URL);
  const wsUrl = explicitWsUrl || DEFAULT_WORKSTATION_URL;
  const expectedGitSha = normalizeSha(opts.expectedGitSha ?? "");
  const checkHosting = opts.checkHosting !== false;
  const checkWorkstation = opts.checkWorkstation !== false;
  const { adminToken, wsToken } = resolveProbeTokens({
    adminToken: opts.adminToken,
    wsToken: opts.wsToken,
    env,
    envId,
    apiUrl: explicitApiUrl,
    wsUrl: explicitWsUrl,
    readLocalState: opts.readLocalState !== false,
  });

  const checks = [];
  const fail = (name, error, extra = {}) => {
    checks.push({ name, ok: false, error, ...extra });
    return {
      ok: false,
      phase,
      durationMs: Date.now() - startedAtMs,
      dbWrites: 0,
      checks,
      failedCheck: name,
      error: `${name}: ${error}`,
    };
  };

  if (phase === "fn" || phase === "all") {
    const { healthUrl, rpcUrl } = buildApiEndpoints(apiUrl);
    const healthRes = await fetchJsonChecked(fetchFn, healthUrl, { method: "GET" }, deadlineMs);
    if (!healthRes.ok || healthRes.json?.ok !== true) {
      return fail("fn_health", healthRes.error ?? "health response missing ok:true", { status: healthRes.status });
    }
    checks.push({ name: "fn_health", ok: true, status: healthRes.status });

    const catRes = await fetchJsonChecked(
      fetchFn,
      rpcUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ action: "buyer.listCatalog", app: "mp-buyer", payload: {} }),
      },
      deadlineMs,
    );
    if (!catRes.ok || catRes.json?.ok !== true) {
      return fail("buyer_list_catalog", catRes.error ?? (catRes.json?.message || "catalog probe missing ok:true"), { status: catRes.status });
    }
    checks.push({ name: "buyer_list_catalog", ok: true, status: catRes.status });

    if (!adminToken) {
      return fail("admin_system_health", "缺少只读管理凭证 WXTZ_ADMIN_TOKEN（Fail-Closed）");
    }
    const hcRes = await fetchJsonChecked(
      fetchFn,
      rpcUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ action: "admin.systemHealthCheck", adminToken, payload: {} }),
      },
      deadlineMs,
    );
    if (!hcRes.ok || hcRes.json?.ok !== true) {
      return fail("admin_system_health", hcRes.error ?? (hcRes.json?.message || "systemHealthCheck failed"), { status: hcRes.status });
    }
    const hcChecks = hcRes.json?.data?.checks;
    if (!hcChecks || typeof hcChecks !== "object") {
      return fail("admin_system_health", "systemHealthCheck 缺少 checks 对象", { status: hcRes.status });
    }
    const ledgerStatus = String(hcChecks.ledgerReconcile?.status ?? "missing");
    const cronsStatus = String(hcChecks.cloudCrons?.status ?? "missing");
    const isOkHealthStatus = (s) => s === "green" || s === "yellow";
    if (!isOkHealthStatus(ledgerStatus)) {
      return fail("admin_system_health", `ledgerReconcile 状态异常为 ${ledgerStatus}（${hcChecks.ledgerReconcile?.summary ?? "账本对账异常或缺失"}）`, { ledgerStatus, cronsStatus });
    }
    if (!isOkHealthStatus(cronsStatus)) {
      return fail("admin_system_health", `cloudCrons 状态异常为 ${cronsStatus}（${hcChecks.cloudCrons?.summary ?? "定时任务异常或缺失"}）`, { ledgerStatus, cronsStatus });
    }
    checks.push({ name: "admin_system_health", ok: true, status: hcRes.status, ledgerStatus, cronsStatus });
  }

  if (phase === "edge" || phase === "all") {
    if (checkHosting) {
      if (!adminUrl) {
        return fail("hosting_release_sha", `非默认 envId (${envId}) 必须显式指定 --admin-url`);
      }
      if (!expectedGitSha) {
        return fail("hosting_release_sha", "缺少 expectedGitSha（无法核验 /admin/release.json 一致性）");
      }
      const relUrl = `${adminUrl}/release.json?probeTs=${Date.now()}`;
      const relRes = await fetchJsonChecked(
        fetchFn,
        relUrl,
        { method: "GET", headers: { "Cache-Control": "no-cache" } },
        deadlineMs,
      );
      if (!relRes.ok || !relRes.json || typeof relRes.json !== "object") {
        return fail("hosting_release_sha", relRes.error ?? "release.json 非合法 JSON", { status: relRes.status });
      }
      const actualSha = String(relRes.json.gitSha ?? "");
      if (!shaMatches(actualSha, expectedGitSha)) {
        return fail("hosting_release_sha", `release.json gitSha 不匹配（预期 ${expectedGitSha.slice(0, 7)}，实际 ${actualSha.slice(0, 7) || "空"}）`, { actualSha, expectedGitSha });
      }
      checks.push({ name: "hosting_release_sha", ok: true, status: relRes.status, actualSha });
    }

    if (checkWorkstation) {
      const wsHealthRes = await fetchJsonChecked(fetchFn, `${wsUrl}/health`, { method: "GET" }, deadlineMs);
      if (!wsHealthRes.ok || wsHealthRes.json?.ok !== true) {
        return fail("workstation_health", wsHealthRes.error ?? "workstation /health missing ok:true", { status: wsHealthRes.status });
      }
      const healthRuntimeMode = typeof wsHealthRes.json?.runtimeMode === "string" ? wsHealthRes.json.runtimeMode.trim() : "";
      if (healthRuntimeMode) {
        if (healthRuntimeMode !== "prod") {
          return fail("workstation_health", `workstation runtimeMode 非 prod（实际 ${healthRuntimeMode}）`, { runtimeMode: healthRuntimeMode });
        }
        checks.push({ name: "workstation_health", ok: true, status: wsHealthRes.status, runtimeMode: healthRuntimeMode });
      } else {
        if (!wsToken) {
          return fail("workstation_health", "工作站 /health 为最小响应且缺少 WXTZ_WORKSTATION_TOKEN，无法核验 runtimeMode === prod");
        }
        const stRes = await fetchJsonChecked(
          fetchFn,
          `${wsUrl}/api/workstation/status`,
          { method: "GET", headers: { "X-Workstation-Token": wsToken } },
          deadlineMs,
        );
        if (!stRes.ok || stRes.json?.ok !== true) {
          return fail("workstation_health", stRes.error ?? "workstation /api/workstation/status 失败", { status: stRes.status });
        }
        const runtimeMode = String(stRes.json?.data?.runtimeMode ?? stRes.json?.runtimeMode ?? "").trim();
        if (runtimeMode !== "prod") {
          return fail("workstation_health", `workstation runtimeMode 非 prod（实际 ${runtimeMode || "空"}）`, { runtimeMode });
        }
        checks.push({ name: "workstation_health", ok: true, status: stRes.status, runtimeMode });
      }
    }
  }

  return {
    ok: true,
    phase,
    durationMs: Date.now() - startedAtMs,
    dbWrites: 0,
    checks,
  };
}

export function parseProbeCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      phase: { type: "string", default: "all" },
      "env-id": { type: "string" },
      "api-url": { type: "string" },
      "admin-url": { type: "string" },
      "ws-url": { type: "string" },
      "expected-sha": { type: "string" },
      "timeout-ms": { type: "string" },
      "skip-hosting": { type: "boolean", default: false },
      "skip-workstation": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const phase = String(values.phase ?? "all");
  if (!VALID_PHASES.has(phase)) {
    throw new Error(`非法 --phase "${phase}"，仅支持 fn|edge|all`);
  }
  const timeoutMs = values["timeout-ms"] !== undefined ? Number(values["timeout-ms"]) : DEFAULT_PROBE_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`非法 --timeout-ms "${values["timeout-ms"]}"`);
  }
  return {
    phase,
    envId: values["env-id"]?.trim() || DEFAULT_PROD_ENV_ID,
    apiUrl: values["api-url"]?.trim() || undefined,
    adminUrl: values["admin-url"]?.trim() || undefined,
    wsUrl: values["ws-url"]?.trim() || undefined,
    expectedGitSha: values["expected-sha"]?.trim() || undefined,
    timeoutMs,
    checkHosting: !values["skip-hosting"],
    checkWorkstation: !values["skip-workstation"],
    help: Boolean(values.help),
  };
}

async function main() {
  let parsed;
  try {
    parsed = parseProbeCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[probe:post-deploy] FAILED — ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (parsed.help) {
    console.log("Usage: node scripts/post-deploy-probe.mjs [--phase <fn|edge|all>] [--api-url <url>] [--admin-url <url>] [--ws-url <url>] [--expected-sha <sha>] [--timeout-ms <ms>] [--skip-hosting] [--skip-workstation]");
    process.exit(0);
  }
  const res = await runPostDeployProbe(parsed);
  if (res.ok) {
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  }
  console.error(`[probe:post-deploy] FAILED at ${res.failedCheck ?? res.phase} — ${res.error}`);
  console.error(JSON.stringify(res, null, 2));
  process.exit(1);
}

if (isMainModule(import.meta.url)) {
  await main();
}
