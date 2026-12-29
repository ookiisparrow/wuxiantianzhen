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
import { COLLECTIONS, type OrderPackageDoc, type OrderPackageStatus } from "@wxtz/shared";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DB_FILE = path.join(REPO_ROOT, ".local-dev", "db.json");

export const PREPAID_YARN_KEY_PREFIX = "yarn_prepaid_";

export const IN_FLIGHT_REUSE_STATUSES: ReadonlySet<OrderPackageStatus> = new Set<OrderPackageStatus>([
  "confirming",
  "waiting_dispatch",
  "offered",
  "making",
  "photo_review",
  "awaiting_seal",
  "ready_to_ship",
  "manual_hold",
  "shipped",
]);

const ALLOWED_FIND_KEYS: ReadonlySet<string> = new Set(["find", "filter", "sort", "skip", "limit", "projection"]);

export interface PrepaidYarnPrecheckInput {
  configDocs: readonly { _id?: unknown }[];
  orderPackages: readonly Pick<Partial<OrderPackageDoc>, "isReadyStockReuse" | "status" | "aftersaleState">[];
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

export interface ParsedPrecheckCliArgs {
  dbFile?: string;
  tcbEnvId?: string;
  failOnAnomaly: boolean;
  help: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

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
    const parsed = JSON.parse(String(cmd.Command ?? "{}")) as unknown;
    if (!isPlainRecord(parsed) || typeof parsed.find !== "string" || !parsed.find.trim()) {
      throw new Error("TCB read-only command must contain a non-empty find collection name");
    }
    for (const key of Object.keys(parsed)) {
      if (!ALLOWED_FIND_KEYS.has(key)) {
        throw new Error(`Refusing disallowed key in read-only TCB query: ${key}`);
      }
    }
  }
}

function decodeDocArrayStrict(arr: readonly unknown[], rawBytes: number): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < arr.length; i += 1) {
    let item: unknown = arr[i];
    if (typeof item === "string") {
      try {
        item = JSON.parse(item);
      } catch {
        throw new Error(`TCB document[${i}] is non-JSON string (bytes=${rawBytes})`);
      }
    }
    if (!isPlainRecord(item) || typeof item._id !== "string" || !item._id) {
      throw new Error(`TCB document[${i}] is missing required string _id (bytes=${rawBytes})`);
    }
    out.push(item);
  }
  return out;
}

export function extractDocsFromTcbOutput(rawOut: string): Record<string, unknown>[] {
  const trimmed = rawOut.trim();
  const rawBytes = Buffer.byteLength(trimmed, "utf8");
  if (!trimmed) {
    throw new Error(`Empty TCB output (bytes=${rawBytes})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`Unrecognized non-JSON TCB output (bytes=${rawBytes})`);
  }
  const hasErrorEnvelope = (node: unknown): string | null => {
    if (!isPlainRecord(node)) return null;
    for (const k of ["Error", "error"]) {
      if (node[k]) return k;
    }
    if (isPlainRecord(node.Response) && node.Response.Error) return "Response.Error";
    return null;
  };
  const errKey = hasErrorEnvelope(parsed);
  if (errKey) {
    throw new Error(`TCB returned error envelope (${errKey}, bytes=${rawBytes})`);
  }

  const visited = new Set<unknown>();
  const scan = (node: unknown): unknown[] | null => {
    if (Array.isArray(node)) return node;
    if (!isPlainRecord(node) || visited.has(node)) return null;
    visited.add(node);
    const nestedErr = hasErrorEnvelope(node);
    if (nestedErr) throw new Error(`TCB returned error envelope (${nestedErr}, bytes=${rawBytes})`);
    for (const key of ["data", "Data", "documents", "Documents", "list", "List", "items", "Items", "result", "Result"]) {
      if (!(key in node)) continue;
      const val = node[key];
      if (Array.isArray(val)) return val;
      if (typeof val === "string") {
        const s = val.trim();
        if (s.startsWith("[") || s.startsWith("{")) {
          try {
            const nested = scan(JSON.parse(s));
            if (nested !== null) return nested;
          } catch (err) {
            if (err instanceof Error && err.message.startsWith("TCB returned error envelope")) throw err;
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
  if (found !== null) return decodeDocArrayStrict(found, rawBytes);
  const topKeys = isPlainRecord(parsed) ? Object.keys(parsed).slice(0, 8) : [];
  throw new Error(`Unrecognized TCB JSON structure (topKeys=[${topKeys.join(",")}], bytes=${rawBytes})`);
}

export function evaluatePrepaidYarnZeroInventory(
  input: PrepaidYarnPrecheckInput,
  sourceLabel = "memory",
): PrepaidYarnPrecheckReport {
  const legacyKeyCount = input.configDocs.filter(
    (d) => typeof d?._id === "string" && d._id.startsWith(PREPAID_YARN_KEY_PREFIX),
  ).length;
  const inFlightReusePackageCount = input.orderPackages.filter(
    (p) => p?.isReadyStockReuse === true && typeof p.status === "string" && IN_FLIGHT_REUSE_STATUSES.has(p.status as OrderPackageStatus),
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
  const parsed = JSON.parse(fs.readFileSync(dbFilePath, "utf8")) as unknown;
  if (!isPlainRecord(parsed)) {
    throw new Error(`Invalid db.json root in ${dbFilePath}: expected JSON object`);
  }
  const cols = isPlainRecord(parsed.collections) ? parsed.collections : parsed;
  const rawConfig = cols[COLLECTIONS.CONFIG];
  if (!Array.isArray(rawConfig)) {
    throw new Error(`Invalid db.json in ${dbFilePath}: missing required "${COLLECTIONS.CONFIG}" array`);
  }
  const rawPackages = cols[COLLECTIONS.ORDER_PACKAGES];
  if (rawPackages !== undefined && !Array.isArray(rawPackages)) {
    throw new Error(`Invalid db.json in ${dbFilePath}: "${COLLECTIONS.ORDER_PACKAGES}" must be an array`);
  }
  return {
    configDocs: rawConfig as Record<string, unknown>[],
    orderPackages: (rawPackages ?? []) as Pick<Partial<OrderPackageDoc>, "isReadyStockReuse" | "status" | "aftersaleState">[],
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
      const batch = extractDocsFromTcbOutput(raw);
      out.push(...batch);
      if (batch.length < pageSize) return out;
    }
    throw new Error(`Scoped read-only TCB query for "${tableName}" hit maxPages=${maxPages}`);
  };

  return {
    configDocs: queryScoped(COLLECTIONS.CONFIG, { _id: { $gte: PREPAID_YARN_KEY_PREFIX, $lt: "yarn_prepaid`" } }),
    orderPackages: queryScoped(COLLECTIONS.ORDER_PACKAGES, {
      $or: [
        { isReadyStockReuse: true, status: { $in: [...IN_FLIGHT_REUSE_STATUSES] } },
        { aftersaleState: "in_transit_intercept" },
      ],
    }) as Pick<Partial<OrderPackageDoc>, "isReadyStockReuse" | "status" | "aftersaleState">[],
  };
}

export function parsePrecheckCliArgs(argv: readonly string[]): ParsedPrecheckCliArgs {
  const out: ParsedPrecheckCliArgs = { failOnAnomaly: false, help: false };
  const requireValue = (flag: string, nextIdx: number): string => {
    const val = argv[nextIdx];
    if (val === undefined || val.startsWith("-")) throw new Error(`Missing value for ${flag}`);
    return val;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--fail-on-anomaly") out.failOnAnomaly = true;
    else if (a === "--db-file") out.dbFile = requireValue(a, ++i);
    else if (a === "--tcb-env-id") out.tcbEnvId = requireValue(a, ++i);
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (out.dbFile && out.tcbEnvId) {
    throw new Error("Specify at most one source flag: --db-file or --tcb-env-id");
  }
  return out;
}

function main(): void {
  const args = parsePrecheckCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node scripts/audit-prepaid-yarn.ts [--db-file <path> | --tcb-env-id <envId>] [--fail-on-anomaly]");
    return;
  }
  const input = args.tcbEnvId
    ? loadPrepaidYarnPrecheckFromTcb({ envId: args.tcbEnvId })
    : loadPrepaidYarnPrecheckFromDbJson(args.dbFile ?? DEFAULT_DB_FILE);
  const report = evaluatePrepaidYarnZeroInventory(
    input,
    args.tcbEnvId ? `tcb_readonly:${args.tcbEnvId}` : `db_json:${path.basename(args.dbFile ?? DEFAULT_DB_FILE)}`,
  );
  console.log(JSON.stringify(report, null, 2));
  if (args.failOnAnomaly && !report.eligibleForReleaseCutover) {
    process.exitCode = 2;
  }
}

const isEntrypoint = Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main();
}
