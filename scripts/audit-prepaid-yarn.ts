#!/usr/bin/env node
/**
 * Read-only pre-release zero-inventory verifier for legacy `yarn_prepaid_*` CONFIG keys.
 *
 * PR-02c (#53) completed the empty-table one-step cutover to `LIAB_YARN_PREPAID_RETURN`
 * and removed all runtime reads/writes of `CONFIG` `yarn_prepaid_*` keys. This slim tool
 * remains solely for the pre-deploy zero-inventory recheck before cutting a prod release.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COLLECTIONS } from "@wxtz/shared";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DB_FILE = path.join(REPO_ROOT, ".local-dev", "db.json");

export const PREPAID_YARN_KEY_PREFIX = "yarn_prepaid_";

export interface PrepaidYarnPrecheckInput {
  configDocs: readonly { _id?: unknown }[];
  orderPackages: readonly { sourceType?: unknown; status?: unknown; aftersaleState?: unknown }[];
}

export interface PrepaidYarnPrecheckReport {
  sourceLabel: string;
  writesPerformed: 0;
  allLegacyKeysZero: boolean;
  legacyKeyCount: number;
  inFlightReusePackageCount: number;
  inFlightInterceptPackageCount: number;
  eligibleForReleaseCutover: boolean;
}

export interface TcbReadOnlyQueryCommand {
  TableName: string;
  CommandType: "QUERY";
  Command: string;
}

const IN_FLIGHT_STATUSES = new Set(["awaiting_dispatch", "dispatched", "pickup_scheduled", "shipped", "making"]);

export function assertReadOnlyTcbCommands(
  commands: readonly { TableName?: unknown; CommandType?: unknown; Command?: unknown }[],
): void {
  if (!Array.isArray(commands) || commands.length === 0) {
    throw new Error("TCB read-only query command list must be non-empty");
  }
  for (const cmd of commands) {
    if (cmd.CommandType !== "QUERY") {
      throw new Error(`Refusing non-QUERY TCB command: ${String(cmd.CommandType)}`);
    }
    const parsed = JSON.parse(String(cmd.Command ?? "{}")) as Record<string, unknown>;
    if (typeof parsed.find !== "string" || !parsed.find) {
      throw new Error("TCB read-only command must contain a find collection name");
    }
    for (const forbidden of ["insert", "update", "delete", "findAndModify", "drop"]) {
      if (forbidden in parsed) throw new Error(`Refusing write operator in read-only query: ${forbidden}`);
    }
  }
}

export function extractDocsFromTcbOutput(rawOut: string): unknown[] {
  const trimmed = rawOut.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`Unrecognized non-JSON TCB output (bytes=${Buffer.byteLength(trimmed, "utf8")})`);
  }
  const visited = new Set<unknown>();
  const scan = (node: unknown): unknown[] | null => {
    if (Array.isArray(node)) return node;
    if (!node || typeof node !== "object" || visited.has(node)) return null;
    visited.add(node);
    const obj = node as Record<string, unknown>;
    for (const key of ["data", "Data", "documents", "Documents", "list", "List", "items", "Items", "result", "Result"]) {
      if (!(key in obj)) continue;
      const val = obj[key];
      if (Array.isArray(val)) return val;
      if (typeof val === "string") {
        const s = val.trim();
        if (s.startsWith("[") || s.startsWith("{")) {
          try {
            const nested = scan(JSON.parse(s));
            if (nested !== null) return nested;
          } catch {
            continue;
          }
        }
        continue;
      }
      const nested = scan(val);
      if (nested !== null) return nested;
    }
    return null;
  };
  const found = scan(parsed);
  if (found !== null) return found;
  const topKeys = parsed && typeof parsed === "object" ? Object.keys(parsed as Record<string, unknown>).slice(0, 8) : [];
  throw new Error(`Unrecognized TCB JSON structure (topKeys=[${topKeys.join(",")}], bytes=${Buffer.byteLength(trimmed, "utf8")})`);
}

export function evaluatePrepaidYarnZeroInventory(
  input: PrepaidYarnPrecheckInput,
  sourceLabel = "memory",
): PrepaidYarnPrecheckReport {
  const legacyKeyCount = input.configDocs.filter(
    (d) => typeof d?._id === "string" && d._id.startsWith(PREPAID_YARN_KEY_PREFIX),
  ).length;
  const inFlightReusePackageCount = input.orderPackages.filter(
    (p) => p?.sourceType === "ready_stock" && typeof p.status === "string" && IN_FLIGHT_STATUSES.has(p.status),
  ).length;
  const inFlightInterceptPackageCount = input.orderPackages.filter(
    (p) => p?.aftersaleState === "in_transit_intercept",
  ).length;
  const allLegacyKeysZero = legacyKeyCount === 0;
  return {
    sourceLabel,
    writesPerformed: 0,
    allLegacyKeysZero,
    legacyKeyCount,
    inFlightReusePackageCount,
    inFlightInterceptPackageCount,
    eligibleForReleaseCutover: allLegacyKeysZero && inFlightReusePackageCount === 0 && inFlightInterceptPackageCount === 0,
  };
}

export function loadPrepaidYarnPrecheckFromDbJson(dbFilePath: string): PrepaidYarnPrecheckInput {
  const parsed = JSON.parse(fs.readFileSync(dbFilePath, "utf8")) as Record<string, unknown>;
  const col = (name: string) => (Array.isArray(parsed[name]) ? (parsed[name] as Record<string, unknown>[]) : []);
  return {
    configDocs: col(COLLECTIONS.CONFIG),
    orderPackages: col(COLLECTIONS.ORDER_PACKAGES),
  };
}

export function loadPrepaidYarnPrecheckFromTcb(opts: {
  envId: string;
  tcbBin?: string;
  pageSize?: number;
  maxPages?: number;
  execQuery?: (args: readonly string[]) => string;
}): PrepaidYarnPrecheckInput {
  const envId = opts.envId.trim();
  if (!envId) throw new Error("Missing --tcb-env-id <envId>");
  const tcbBin = opts.tcbBin || process.env.WXTZ_TCB_BIN || "tcb";
  const pageSize = opts.pageSize ?? 100;
  const maxPages = opts.maxPages ?? 50;
  const execQuery =
    opts.execQuery ??
    ((args: readonly string[]) => execFileSync(tcbBin, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));

  const queryScoped = (tableName: string, filter: Record<string, unknown>) => {
    const out: Record<string, unknown>[] = [];
    for (let page = 0; page < maxPages; page += 1) {
      const commands: TcbReadOnlyQueryCommand[] = [
        {
          TableName: tableName,
          CommandType: "QUERY",
          Command: JSON.stringify({ find: tableName, filter, sort: { _id: 1 }, skip: page * pageSize, limit: pageSize }),
        },
      ];
      assertReadOnlyTcbCommands(commands);
      const raw = execQuery(["db", "nosql", "execute", "-e", envId, "--json", "--command", JSON.stringify(commands)]);
      const batch = extractDocsFromTcbOutput(raw) as Record<string, unknown>[];
      out.push(...batch);
      if (batch.length < pageSize) return out;
    }
    throw new Error(`Scoped read-only TCB query for "${tableName}" hit maxPages=${maxPages}`);
  };

  return {
    configDocs: queryScoped(COLLECTIONS.CONFIG, { _id: { $gte: PREPAID_YARN_KEY_PREFIX, $lt: "yarn_prepaid`" } }),
    orderPackages: queryScoped(COLLECTIONS.ORDER_PACKAGES, {
      $or: [{ sourceType: "ready_stock" }, { aftersaleState: "in_transit_intercept" }],
    }),
  };
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("Usage: node scripts/audit-prepaid-yarn.ts [--db-file <path> | --tcb-env-id <envId>] [--fail-on-anomaly]");
    return;
  }
  const failOnAnomaly = argv.includes("--fail-on-anomaly");
  const getVal = (flag: string) => {
    const idx = argv.indexOf(flag);
    if (idx === -1) return undefined;
    const val = argv[idx + 1];
    if (!val || val.startsWith("-")) throw new Error(`Missing value for ${flag}`);
    return val;
  };
  const dbFile = getVal("--db-file");
  const tcbEnvId = getVal("--tcb-env-id");
  if (dbFile && tcbEnvId) throw new Error("Specify at most one of --db-file or --tcb-env-id");

  const input = tcbEnvId
    ? loadPrepaidYarnPrecheckFromTcb({ envId: tcbEnvId })
    : loadPrepaidYarnPrecheckFromDbJson(dbFile ?? DEFAULT_DB_FILE);
  const report = evaluatePrepaidYarnZeroInventory(
    input,
    tcbEnvId ? `tcb_readonly:${tcbEnvId}` : `db_json:${path.basename(dbFile ?? DEFAULT_DB_FILE)}`,
  );
  console.log(JSON.stringify(report, null, 2));
  if (failOnAnomaly && !report.eligibleForReleaseCutover) {
    process.exitCode = 2;
  }
}

const isEntrypoint = Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main();
}
