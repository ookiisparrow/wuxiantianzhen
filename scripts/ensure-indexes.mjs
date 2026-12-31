#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ALL_COLLECTION_NAMES, CLOUD_INDEX_SPEC } from "@wxtz/shared";

export { CLOUD_INDEX_SPEC };
export const CLOUDBASE_MAX_CUSTOM_INDEXES_PER_COLLECTION = 19;

export function validateIndexSpec(specMap = CLOUD_INDEX_SPEC) {
  const expected = new Set(Array.from(ALL_COLLECTION_NAMES, String));
  const declared = Object.keys(specMap);
  const missing = [...expected].filter((c) => !(c in specMap));
  const unknown = declared.filter((c) => !expected.has(c));
  if (missing.length || unknown.length) throw new Error(`Index spec mismatch: missing=[${missing.join(",")}] unknown=[${unknown.join(",")}]`);

  let totalIndexes = 0;
  for (const [col, indexes] of Object.entries(specMap)) {
    if (indexes.length > CLOUDBASE_MAX_CUSTOM_INDEXES_PER_COLLECTION) {
      throw new Error(`Collection ${col} declares ${indexes.length} custom indexes (max ${CLOUDBASE_MAX_CUSTOM_INDEXES_PER_COLLECTION}; CloudBase limit is 20 including _id_)`);
    }
    const seen = new Set();
    const seenTuples = new Map();
    for (const spec of indexes) {
      if (!spec.name || seen.has(spec.name)) throw new Error(`Duplicate or empty index name in ${col}: ${spec.name}`);
      seen.add(spec.name);
      if (!Array.isArray(spec.keys) || spec.keys.length === 0) throw new Error(`Index ${col}.${spec.name} has empty keys`);
      for (const k of spec.keys) {
        if (!k.field || (k.direction !== 1 && k.direction !== -1)) throw new Error(`Invalid key in ${col}.${spec.name}: ${JSON.stringify(k)}`);
      }
      const tupleKey = spec.keys.map((k) => `${k.field}:${k.direction}`).join(",");
      const prevName = seenTuples.get(tupleKey);
      if (prevName !== undefined) {
        throw new Error(`Duplicate index key tuple (${tupleKey}) in ${col}: ${prevName} vs ${spec.name} (IndexOptionsConflict)`);
      }
      seenTuples.set(tupleKey, spec.name);
      totalIndexes++;
    }
  }
  return { ok: true, collectionCount: declared.length, totalIndexes };
}

const NOT_EXIST_RE = /not exist|does not exist|not found|ResourceNotFound|TableNotFound/i;
const isTableExistsErr = (out) => !NOT_EXIST_RE.test(out) && /already exists?|resource\s+exist|ResourceInUse|TableExist|TableAlreadyExist/i.test(out);
const isIndexExistsErr = (out) =>
  !NOT_EXIST_RE.test(out) && !/duplicate key|E11000|\b23505\b|unique constraint|IndexOptionsConflict/i.test(out)
  && /already exists?|resource\s+exist|IndexExist|IndexAlreadyExist/i.test(out);

export function applyIndexesToCloudBase(opts) {
  const envId = String(opts.envId || "").trim();
  if (!envId) throw new Error("Missing --env-id <envId>");
  const tcbBin = opts.tcbBin || process.env.WXTZ_TCB_BIN || "tcb";
  const summary = validateIndexSpec();
  let createdTables = 0, existingTables = 0, createdIndexes = 0, existingIndexes = 0;
  const degradedSparseUniqueIndexes = [];

  const callTcb = (action, body) => {
    try {
      return { ok: true, out: execFileSync(tcbBin, ["api", "tcb", action, "--api-version", "2018-06-08", "--body", JSON.stringify(body)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (err) {
      return { ok: false, out: `${err?.stdout ?? ""}\n${err?.stderr ?? ""}\n${err?.message ?? ""}` };
    }
  };

  // Retained at default true for schema-intent parity with buildIndexPlan(); on CloudBase UpdateTable
  // below, sparse+unique is always sent as MgoIsUnique:false until Sparse:true is supported.
  const includeSparseUnique = opts.includeSparseUnique !== false;
  for (const [tableName, indexes] of Object.entries(CLOUD_INDEX_SPEC)) {
    const cr = callTcb("CreateTable", { EnvId: envId, TableName: tableName });
    if (cr.ok) createdTables++;
    else if (isTableExistsErr(cr.out)) existingTables++;
    else throw new Error(`CreateTable(${tableName}) failed: ${cr.out}`);

    for (const spec of indexes) {
      const isSparseUnique = Boolean(spec.unique && spec.sparse);
      // CloudBase UpdateTable (MgoKeySchema) has no Sparse option; sending MgoIsUnique:true
      // on nullable sparse fields causes IndexOptionsConflict or E11000 duplicate-null collisions.
      // App-layer uniqueness status (BP12-C3): users.weaverNo & weaverAccounts.userId are enforced;
      // cross-entity guards for payments.wxTransactionId & users.{buyer,weaver}Openid are tracked in #228.
      const isUnique = Boolean(spec.unique && !spec.sparse);
      if (isSparseUnique) degradedSparseUniqueIndexes.push(`${tableName}.${spec.name}`);
      const ir = callTcb("UpdateTable", {
        EnvId: envId, TableName: tableName,
        CreateIndexes: [{ IndexName: spec.name, MgoKeySchema: { MgoIsUnique: isUnique, MgoIndexKeys: spec.keys.map((k) => ({ Name: k.field, Direction: String(k.direction) })) } }],
      });
      if (ir.ok) createdIndexes++;
      else if (isIndexExistsErr(ir.out)) existingIndexes++;
      else throw new Error(`UpdateTable(${tableName}.${spec.name}) failed: ${ir.out}`);
    }
  }
  if (degradedSparseUniqueIndexes.length) {
    const reason = includeSparseUnique
      ? "CloudBase UpdateTable lacks Sparse:true (auto-degraded to avoid IndexOptionsConflict/E11000; includeSparseUnique only controls dry-run plan)"
      : "--no-sparse-unique";
    console.warn(`[ensure-indexes] WARN: sparse+unique degraded to non-unique (${reason}): ${degradedSparseUniqueIndexes.join(", ")}.`);
  }
  return { ok: true, envId, collectionCount: summary.collectionCount, totalIndexes: summary.totalIndexes, createdTables, existingTables, createdIndexes, existingIndexes, degradedSparseUniqueIndexes };
}

// buildIndexPlan reports declared CLOUD_INDEX_SPEC intent (assuming Sparse:true support);
// applyIndexesToCloudBase always downgrades sparse+unique to MgoIsUnique:false on UpdateTable.
export function buildIndexPlan(specMap = CLOUD_INDEX_SPEC, opts = {}) {
  const includeSparseUnique = opts.includeSparseUnique !== false;
  const summary = validateIndexSpec(specMap);
  const tables = Object.entries(specMap).map(([tableName, indexes]) => ({
    tableName,
    indexes: indexes.map((spec) => ({
      name: spec.name,
      unique: Boolean(spec.unique && (!spec.sparse || includeSparseUnique)),
      sparse: Boolean(spec.sparse),
      keys: spec.keys.map((k) => ({ field: k.field, direction: k.direction })),
    })),
  }));
  return {
    ok: true,
    dryRun: true,
    collectionCount: summary.collectionCount,
    totalIndexes: summary.totalIndexes,
    includeSparseUnique,
    tables,
  };
}

function isCliEntrypoint() {
  if (!process.argv[1]) return false;
  const argPath = path.resolve(process.argv[1]);
  const modPath = fileURLToPath(import.meta.url);
  if (argPath === modPath) return true;
  try {
    return fs.realpathSync(argPath) === fs.realpathSync(modPath);
  } catch {
    return false;
  }
}
if (isCliEntrypoint() || process.argv.includes("--check")) {
  let cli;
  try {
    cli = parseArgs({
      args: process.argv.slice(2),
      options: {
        check: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        apply: { type: "boolean", default: false },
        "no-sparse-unique": { type: "boolean", default: false },
        "env-id": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (err) {
    console.error(`[ensure-indexes] Invalid CLI arguments: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const includeSparseUnique = !cli.values["no-sparse-unique"];
  if (cli.values["dry-run"]) {
    console.log(JSON.stringify(buildIndexPlan(CLOUD_INDEX_SPEC, { includeSparseUnique }), null, 2));
  } else if (cli.values.apply) {
    const envId = cli.values["env-id"] || process.env.WXTZ_TCB_ENV_ID || "";
    console.log(JSON.stringify(applyIndexesToCloudBase({ envId, includeSparseUnique }), null, 2));
  } else if (cli.values.check || isCliEntrypoint()) {
    const summary = validateIndexSpec();
    console.log(`[check:indexes] OK — ${summary.collectionCount} collections, ${summary.totalIndexes} indexes verified.`);
  }
}
