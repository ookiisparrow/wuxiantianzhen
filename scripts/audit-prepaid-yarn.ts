#!/usr/bin/env node
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COLLECTIONS,
  LEDGER_ACCOUNT_CODES,
  type CollectionName,
  type LedgerEntryDoc,
  type OrderPackageDoc,
  type RefundDoc,
  type StyleDoc,
  type SystemConfigDoc,
  type WeaverAccountDoc,
} from "@wxtz/shared";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DB_FILE = path.join(REPO_ROOT, ".local-dev", "db.json");

export const PREPAID_YARN_KEY_PREFIX = "yarn_prepaid_";
export const PREPAID_BAL_PREFIX = "yarn_prepaid_bal:";
export const PREPAID_USED_PREFIX = "yarn_prepaid_used:";
export const PREPAID_RET_PREFIX = "yarn_prepaid_ret:";

export const PREPAID_YARN_ACCOUNTING_SPEC = Object.freeze({
  accountCode: "LIAB_YARN_PREPAID_RETURN",
  accountNature: "contra_liability",
  normalSide: "debit",
  balanceFormula: "prepaidYarnBalanceFen = sum(debitFen) - sum(creditFen) >= 0",
  netYarnLiabilityFormula: "LIAB_YARN_POOL(credit - debit) - LIAB_YARN_PREPAID_RETURN(debit - credit)",
  entries: Object.freeze({
    initialAccrualOnShip: Object.freeze({
      debit: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
      credit: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL,
      subAccountTarget: "credit:weaverId",
    }),
    inTransitReturnToWeaverStock: Object.freeze({
      debit: "LIAB_YARN_PREPAID_RETURN",
      credit: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
      subAccountTarget: "debit:weaverId",
      amountRule: "min(priorLedgerYarnFen + priorUsedFen, restockableYarnCapFen)",
      preservesYarnPoolAndPayable: true,
    }),
    readyStockReuseOffset: Object.freeze({
      debit: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
      credit: "LIAB_YARN_PREPAID_RETURN",
      subAccountTarget: "credit:weaverId",
      amountRule: "usedFen = min(yarnPoolAccrualFen, prepaidYarnBalanceFen)",
      netExcessEntry: "if yarnPoolAccrualFen > usedFen: Dr EXP_MATERIAL_COST / Cr LIAB_YARN_POOL(weaverId)",
    }),
    openingMigrationIfNonEmpty: Object.freeze({
      debit: "LIAB_YARN_PREPAID_RETURN",
      credit: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
      subAccountTarget: "debit:weaverId",
      rule: "post once per weaver for verified non-zero opening balance; migrate used/ret as idempotency index only without re-affecting balance",
    }),
  }),
  docs08SignConflictResolution:
    "docs/08 L137 previously stated credit-minus-debit; resolved to contra-liability debit-minus-credit so in-transit return reclassifies EXP_MATERIAL_COST without double-counting material expense or deducting LIAB_YARN_POOL.",
  docs05F4Boundary:
    "LIAB_YARN_PREPAID_RETURN covers only in-transit intercept return to weaver ready-stock and ready-stock reuse offset, keeping LIAB_YARN_POOL non-negative. docs/05 F-4 covers quality_defect refunds clawing back LIAB_YARN_POOL into negative balance (allowNegativeYarnFloorFen); quality_defect remains unchanged until F-4 is decided.",
});

export interface RawConfigDoc {
  _id: string;
  value?: Record<string, unknown>;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface PrepaidYarnAuditInput {
  configDocs: readonly RawConfigDoc[];
  ledgerEntries: readonly LedgerEntryDoc[];
  orderPackages: readonly OrderPackageDoc[];
  styles?: readonly StyleDoc[];
  weaverAccounts?: readonly WeaverAccountDoc[];
  refunds?: readonly RefundDoc[];
}

export interface ReadOnlyPrepaidYarnDb {
  find<T extends { _id: string }>(col: CollectionName, pred: (doc: T) => boolean): Promise<T[]>;
}

export interface AuditPrepaidYarnOptions {
  maskSalt?: string;
  sourceLabel?: string;
  generatedAtIso?: string;
}

export type PrepaidKeyKind = "bal" | "used" | "ret" | "unknown";

export interface DuplicateFinding {
  kind: "duplicate_config_id" | "duplicate_logical_key" | "duplicate_weaver_account";
  keyKind: PrepaidKeyKind | "weaver_account";
  keyMask: string;
  entityMask: string;
  occurrences: number;
  detail: string;
}

export interface NegativeFinding {
  keyKind: "bal" | "used" | "ret";
  keyMask: string;
  entityMask: string;
  rawValue: number;
  detail: string;
}

export interface MalformedFinding {
  kind: "unknown_prefix" | "empty_key_suffix" | "invalid_amount" | "key_payload_mismatch" | "top_level_value_conflict";
  keyKind: PrepaidKeyKind;
  keyMask: string;
  detail: string;
}

export interface OrphanFinding {
  kind:
    | "used_missing_package"
    | "ret_missing_package"
    | "used_weaver_mismatch"
    | "ret_weaver_mismatch"
    | "used_on_non_reuse_package"
    | "ret_without_prior_accrual"
    | "bal_without_history"
    | "history_without_bal"
    | "missing_weaver_id";
  keyKind: "bal" | "used" | "ret";
  keyMask: string;
  entityMask: string;
  weaverMask?: string;
  amountFen: number;
  detail: string;
}

export interface DiscrepancyFinding {
  kind:
    | "weaver_balance_drift"
    | "over_consumed_prepaid"
    | "package_accrual_offset_mismatch"
    | "return_exceeds_cap"
    | "return_amount_mismatch"
    | "ambiguous_split_parent";
  weaverMask?: string;
  packageMask?: string;
  sourcePackageMask?: string;
  actualFen: number;
  expectedFen: number;
  diffFen: number;
  detail: string;
}

export interface WeaverPrepaidReconciliation {
  weaverMask: string;
  hasBalDoc: boolean;
  actualBalanceFen: number;
  retCount: number;
  totalRetFen: number;
  usedCount: number;
  totalUsedFen: number;
  expectedBalanceFen: number;
  driftFen: number;
  zeroBalanceWithHistory: boolean;
  ledgerYarnPoolBalanceFen: number;
  accountSnapshotYarnPoolFen: number | null;
}

export interface PackagePrepaidReconciliation {
  packageMask: string;
  sourcePackageMask: string;
  weaverMask: string | null;
  packageExists: boolean;
  packageStatus: string | null;
  isReadyStockReuse: boolean | null;
  isSplitChild: boolean;
  totalYarnAccrualFen: number | null;
  restockableYarnCapFen: number | null;
  accrueYarnLedgerFen: number;
  otherYarnLedgerFen: number;
  usedFen: number;
  retFen: number;
  effectivePriorYarnFen: number;
  hasInTransitInterceptRefund: boolean;
}

export interface PrepaidYarnAuditReport {
  readonlyMode: true;
  writesPerformed: 0;
  sourceLabel: string;
  generatedAtIso: string;
  accountingSpec: typeof PREPAID_YARN_ACCOUNTING_SPEC;
  inventory: {
    balKeyCount: number;
    usedKeyCount: number;
    retKeyCount: number;
    unknownPrepaidKeyCount: number;
    totalLegacyKeyCount: number;
    totalActualBalanceFen: number;
    totalExpectedBalanceFen: number;
    totalUsedFen: number;
    totalRetFen: number;
    totalBalanceDriftFen: number;
    reconciledWeaverCount: number;
    reconciledPackageCount: number;
    splitReturnPackageCount: number;
  };
  emptyTableCutover: {
    allLegacyKeysZero: boolean;
    totalLegacyKeyCount: number;
    totalActualBalanceFen: number;
    hasZeroBalanceWithHistory: boolean;
    inFlightReusePackageCount: number;
    inFlightInterceptPackageCount: number;
    totalAnomalyCount: number;
    eligibleForOneStepCutover: boolean;
    recommendation: "one_step_empty_table_cutover" | "four_step_hot_migration" | "blocked_resolve_anomalies_first";
    reasons: string[];
  };
  anomalies: {
    duplicates: DuplicateFinding[];
    negatives: NegativeFinding[];
    malformed: MalformedFinding[];
    orphans: OrphanFinding[];
    discrepancies: DiscrepancyFinding[];
  };
  weavers: WeaverPrepaidReconciliation[];
  packages: PackagePrepaidReconciliation[];
}

interface ParsedBalRecord {
  docId: string;
  weaverId: string;
  balanceFen: number | null;
  validAmount: boolean;
}

interface ParsedUsedRecord {
  docId: string;
  packageId: string;
  weaverId: string;
  usedFen: number | null;
  validAmount: boolean;
}

interface ParsedRetRecord {
  docId: string;
  packageId: string;
  weaverId: string;
  amountFen: number | null;
  validAmount: boolean;
}

const IN_FLIGHT_REUSE_STATUSES: ReadonlySet<string> = new Set([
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

const SHIPPED_OR_LATER_STATUSES: ReadonlySet<string> = new Set([
  "shipped",
  "signed",
  "settled_ready",
  "settled",
  "cancelled_made",
  "returned",
  "quality_refunded",
  "lost_compensated",
]);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function makeMasker(salt: string) {
  const cache = new Map<string, string>();
  return (prefix: "W" | "P" | "K", raw: string): string => {
    const cacheKey = `${prefix}:${raw}`;
    const hit = cache.get(cacheKey);
    if (hit) return hit;
    const digest = crypto.createHash("sha256").update(`${salt}:${cacheKey}`, "utf8").digest("hex").slice(0, 10);
    const masked = `${prefix}#${digest}`;
    cache.set(cacheKey, masked);
    return masked;
  };
}

function readFieldWithConflictCheck(
  doc: RawConfigDoc,
  field: string,
): { value: unknown; hasConflict: boolean } {
  const nested = isPlainRecord(doc.value) ? doc.value : undefined;
  const hasNested = Boolean(nested && Object.prototype.hasOwnProperty.call(nested, field) && nested[field] !== undefined);
  const hasTop = Object.prototype.hasOwnProperty.call(doc, field) && doc[field] !== undefined;
  if (hasNested && hasTop && nested![field] !== doc[field]) {
    return { value: nested![field], hasConflict: true };
  }
  return { value: hasNested ? nested![field] : doc[field], hasConflict: false };
}

function parseNonNegativeIntField(
  raw: unknown,
  keyKind: "bal" | "used" | "ret",
  keyMask: string,
  entityMask: string,
  fieldLabel: string,
  negatives: NegativeFinding[],
  malformed: MalformedFinding[],
): { amountFen: number | null; valid: boolean } {
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isSafeInteger(raw)) {
    malformed.push({
      kind: "invalid_amount",
      keyKind,
      keyMask,
      detail: `${fieldLabel} must be a safe integer (got ${typeof raw})`,
    });
    return { amountFen: null, valid: false };
  }
  if (raw < 0) {
    negatives.push({
      keyKind,
      keyMask,
      entityMask,
      rawValue: raw,
      detail: `${fieldLabel} is negative (${raw} fen)`,
    });
    return { amountFen: raw, valid: false };
  }
  return { amountFen: raw, valid: true };
}

function isRestockableItemForAudit(
  item: OrderPackageDoc["itemsSnapshot"][number],
  styleMap: ReadonlyMap<string, StyleDoc>,
): boolean {
  if (styleMap.size > 0) {
    const style = styleMap.get(item.skuCode);
    if (!style || style.riskClass === "trial") return false;
  }
  if (item.customSpec?.text && item.customSpec.text.trim().length > 0) return false;
  if (/-CUST$/i.test(String(item.skuCode || "").trim())) return false;
  return true;
}

function sumPkgTotalYarnFen(pkg: OrderPackageDoc): number {
  let total = 0;
  for (const item of pkg.itemsSnapshot ?? []) {
    total += (item.yarnPoolAccrualFen as number) * item.qty;
  }
  return total;
}

function sumPkgRestockableYarnCapFen(pkg: OrderPackageDoc, styleMap: ReadonlyMap<string, StyleDoc>): number {
  let total = 0;
  for (const item of pkg.itemsSnapshot ?? []) {
    if (!isRestockableItemForAudit(item, styleMap)) continue;
    total += (item.yarnPoolAccrualFen as number) * item.qty;
  }
  return total;
}

function extractPkgIdFromAccrueYarnEntry(entry: LedgerEntryDoc): string | null {
  if (entry._id.startsWith("accrue_yarn:")) return entry._id.slice("accrue_yarn:".length);
  if (entry.eventType === "yarn_accrue_ship" && entry.bizId) return entry.bizId;
  return null;
}

function resolveSplitParentPackage(
  retPkg: OrderPackageDoc,
  allPackages: readonly OrderPackageDoc[],
  accrueYarnByPkg: ReadonlyMap<string, number>,
  usedFenByPkg: ReadonlyMap<string, number>,
): { kind: "unique"; parent: OrderPackageDoc } | { kind: "ambiguous"; count: number } | { kind: "none" } {
  const candidates = allPackages.filter((cand) => {
    if (cand._id === retPkg._id) return false;
    if (!retPkg.assignedWeaverId || cand.assignedWeaverId !== retPkg.assignedWeaverId) return false;
    if (cand.channel !== retPkg.channel) return false;
    const priorTotal = (accrueYarnByPkg.get(cand._id) ?? 0) + (usedFenByPkg.get(cand._id) ?? 0);
    if (priorTotal <= 0) return false;
    if (retPkg.shippedAt !== undefined && cand.shippedAt !== retPkg.shippedAt) return false;
    if (retPkg.doudianShopId && cand.doudianShopId && cand.doudianShopId !== retPkg.doudianShopId) return false;
    if (retPkg.mergeKey && cand.mergeKey && cand.mergeKey !== retPkg.mergeKey) return false;
    if (retPkg.buyerProvince && cand.buyerProvince && cand.buyerProvince !== retPkg.buyerProvince) return false;
    if (retPkg.buyerCity && cand.buyerCity && cand.buyerCity !== retPkg.buyerCity) return false;
    if (retPkg.dispatchableAt !== undefined && cand.dispatchableAt !== undefined && cand.dispatchableAt !== retPkg.dispatchableAt) return false;
    return true;
  });
  if (candidates.length === 0) return { kind: "none" };
  if (candidates.length === 1) return { kind: "unique", parent: candidates[0]! };
  const narrowed = candidates.filter((cand) => {
    const priorTotal = (accrueYarnByPkg.get(cand._id) ?? 0) + (usedFenByPkg.get(cand._id) ?? 0);
    return priorTotal > sumPkgTotalYarnFen(cand);
  });
  if (narrowed.length === 1) return { kind: "unique", parent: narrowed[0]! };
  return { kind: "ambiguous", count: narrowed.length > 0 ? narrowed.length : candidates.length };
}

export function auditPrepaidYarnSnapshot(
  input: PrepaidYarnAuditInput,
  opts: AuditPrepaidYarnOptions = {},
): PrepaidYarnAuditReport {
  const salt = opts.maskSalt ?? crypto.randomBytes(16).toString("hex");
  const mask = makeMasker(salt);
  const duplicates: DuplicateFinding[] = [];
  const negatives: NegativeFinding[] = [];
  const malformed: MalformedFinding[] = [];
  const orphans: OrphanFinding[] = [];
  const discrepancies: DiscrepancyFinding[] = [];

  const styleMap = new Map<string, StyleDoc>();
  for (const s of input.styles ?? []) styleMap.set(s._id, s);

  const pkgById = new Map<string, OrderPackageDoc>();
  for (const p of input.orderPackages) pkgById.set(p._id, p);

  const accountByWeaver = new Map<string, WeaverAccountDoc>();
  const accountCountByWeaver = new Map<string, number>();
  for (const acc of input.weaverAccounts ?? []) {
    accountCountByWeaver.set(acc.userId, (accountCountByWeaver.get(acc.userId) ?? 0) + 1);
    if (!accountByWeaver.has(acc.userId)) accountByWeaver.set(acc.userId, acc);
  }
  for (const [weaverId, count] of accountCountByWeaver.entries()) {
    if (count > 1) {
      duplicates.push({
        kind: "duplicate_weaver_account",
        keyKind: "weaver_account",
        keyMask: mask("W", weaverId),
        entityMask: mask("W", weaverId),
        occurrences: count,
        detail: `weaver has ${count} WeaverAccountDoc records`,
      });
    }
  }

  const interceptRefundPkgIds = new Set<string>();
  for (const r of input.refunds ?? []) {
    if (r.trigger === "in_transit_intercept" && r.weaverCraftPolicy === "keep_as_stock") {
      interceptRefundPkgIds.add(r.packageId);
    }
  }

  const ledgerYarnByWeaver = new Map<string, number>();
  const accrueYarnByPkg = new Map<string, number>();
  const otherYarnLedgerByPkg = new Map<string, number>();
  for (const entry of input.ledgerEntries) {
    const accruePkgId = extractPkgIdFromAccrueYarnEntry(entry);
    for (const line of entry.lines ?? []) {
      if (line.accountCode !== LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL) continue;
      const net = (line.creditFen as number) - (line.debitFen as number);
      if (line.subAccountId) {
        ledgerYarnByWeaver.set(line.subAccountId, (ledgerYarnByWeaver.get(line.subAccountId) ?? 0) + net);
      }
      if (accruePkgId) {
        accrueYarnByPkg.set(accruePkgId, (accrueYarnByPkg.get(accruePkgId) ?? 0) + net);
      } else if (entry.bizId && (entry.eventType === "pkg_accrue" || entry.eventType === "return_advance")) {
        otherYarnLedgerByPkg.set(entry.bizId, (otherYarnLedgerByPkg.get(entry.bizId) ?? 0) + net);
      }
    }
  }

  const prepaidDocs = input.configDocs.filter((d) => typeof d?._id === "string" && d._id.startsWith(PREPAID_YARN_KEY_PREFIX));
  const idCount = new Map<string, number>();
  for (const doc of prepaidDocs) idCount.set(doc._id, (idCount.get(doc._id) ?? 0) + 1);

  const seenIds = new Set<string>();
  const balRecords: ParsedBalRecord[] = [];
  const usedRecords: ParsedUsedRecord[] = [];
  const retRecords: ParsedRetRecord[] = [];
  let unknownPrepaidKeyCount = 0;

  const balLogicalCounts = new Map<string, number>();
  const usedLogicalCounts = new Map<string, number>();
  const retLogicalCounts = new Map<string, number>();

  for (const doc of prepaidDocs) {
    const docId = doc._id;
    const keyMask = mask("K", docId);
    const kind: PrepaidKeyKind = docId.startsWith(PREPAID_BAL_PREFIX)
      ? "bal"
      : docId.startsWith(PREPAID_USED_PREFIX)
        ? "used"
        : docId.startsWith(PREPAID_RET_PREFIX)
          ? "ret"
          : "unknown";
    if (seenIds.has(docId)) continue;
    seenIds.add(docId);
    const dupCount = idCount.get(docId) ?? 1;
    if (dupCount > 1) {
      duplicates.push({
        kind: "duplicate_config_id",
        keyKind: kind,
        keyMask,
        entityMask: keyMask,
        occurrences: dupCount,
        detail: `config document _id appeared ${dupCount} times in input`,
      });
    }

    if (kind === "unknown") {
      unknownPrepaidKeyCount += 1;
      malformed.push({
        kind: "unknown_prefix",
        keyKind: "unknown",
        keyMask,
        detail: "config key starts with yarn_prepaid_ but is not bal/used/ret",
      });
      continue;
    }

    const prefix = kind === "bal" ? PREPAID_BAL_PREFIX : kind === "used" ? PREPAID_USED_PREFIX : PREPAID_RET_PREFIX;
    const suffix = docId.slice(prefix.length);
    const trimmedSuffix = suffix.trim();
    if (!trimmedSuffix) {
      malformed.push({
        kind: "empty_key_suffix",
        keyKind: kind,
        keyMask,
        detail: `config key missing entity suffix after ${prefix}`,
      });
      continue;
    }

    if (kind === "bal") {
      const weaverField = readFieldWithConflictCheck(doc, "weaverId");
      const balField = readFieldWithConflictCheck(doc, "balanceFen");
      if (weaverField.hasConflict || balField.hasConflict) {
        malformed.push({ kind: "top_level_value_conflict", keyKind: "bal", keyMask, detail: "top-level and value fields disagree" });
      }
      const payloadWeaver = typeof weaverField.value === "string" ? weaverField.value.trim() : "";
      if (payloadWeaver && payloadWeaver !== trimmedSuffix) {
        malformed.push({ kind: "key_payload_mismatch", keyKind: "bal", keyMask, detail: "value.weaverId disagrees with key suffix" });
      }
      const parsed = parseNonNegativeIntField(balField.value, "bal", keyMask, mask("W", trimmedSuffix), "balanceFen", negatives, malformed);
      balLogicalCounts.set(trimmedSuffix, (balLogicalCounts.get(trimmedSuffix) ?? 0) + 1);
      balRecords.push({ docId, weaverId: trimmedSuffix, balanceFen: parsed.amountFen, validAmount: parsed.valid });
    } else if (kind === "used") {
      const pkgField = readFieldWithConflictCheck(doc, "packageId");
      const weaverField = readFieldWithConflictCheck(doc, "weaverId");
      const usedField = readFieldWithConflictCheck(doc, "usedFen");
      if (pkgField.hasConflict || weaverField.hasConflict || usedField.hasConflict) {
        malformed.push({ kind: "top_level_value_conflict", keyKind: "used", keyMask, detail: "top-level and value fields disagree" });
      }
      const payloadPkg = typeof pkgField.value === "string" ? pkgField.value.trim() : "";
      if (payloadPkg && payloadPkg !== trimmedSuffix) {
        malformed.push({ kind: "key_payload_mismatch", keyKind: "used", keyMask, detail: "value.packageId disagrees with key suffix" });
      }
      const pkg = pkgById.get(trimmedSuffix);
      const payloadWeaver = typeof weaverField.value === "string" ? weaverField.value.trim() : "";
      const weaverId = payloadWeaver || pkg?.assignedWeaverId || "";
      const parsed = parseNonNegativeIntField(usedField.value, "used", keyMask, mask("P", trimmedSuffix), "usedFen", negatives, malformed);
      usedLogicalCounts.set(trimmedSuffix, (usedLogicalCounts.get(trimmedSuffix) ?? 0) + 1);
      usedRecords.push({ docId, packageId: trimmedSuffix, weaverId, usedFen: parsed.amountFen, validAmount: parsed.valid });
    } else {
      const pkgField = readFieldWithConflictCheck(doc, "packageId");
      const weaverField = readFieldWithConflictCheck(doc, "weaverId");
      const amountField = readFieldWithConflictCheck(doc, "amountFen");
      if (pkgField.hasConflict || weaverField.hasConflict || amountField.hasConflict) {
        malformed.push({ kind: "top_level_value_conflict", keyKind: "ret", keyMask, detail: "top-level and value fields disagree" });
      }
      const payloadPkg = typeof pkgField.value === "string" ? pkgField.value.trim() : "";
      if (payloadPkg && payloadPkg !== trimmedSuffix) {
        malformed.push({ kind: "key_payload_mismatch", keyKind: "ret", keyMask, detail: "value.packageId disagrees with key suffix" });
      }
      const pkg = pkgById.get(trimmedSuffix);
      const payloadWeaver = typeof weaverField.value === "string" ? weaverField.value.trim() : "";
      const weaverId = payloadWeaver || pkg?.assignedWeaverId || "";
      const parsed = parseNonNegativeIntField(amountField.value, "ret", keyMask, mask("P", trimmedSuffix), "amountFen", negatives, malformed);
      retLogicalCounts.set(trimmedSuffix, (retLogicalCounts.get(trimmedSuffix) ?? 0) + 1);
      retRecords.push({ docId, packageId: trimmedSuffix, weaverId, amountFen: parsed.amountFen, validAmount: parsed.valid });
    }
  }

  for (const [id, count] of balLogicalCounts.entries()) {
    if (count > 1) duplicates.push({ kind: "duplicate_logical_key", keyKind: "bal", keyMask: mask("K", `${PREPAID_BAL_PREFIX}${id}`), entityMask: mask("W", id), occurrences: count, detail: `multiple bal keys normalize to same weaver (${count})` });
  }
  for (const [id, count] of usedLogicalCounts.entries()) {
    if (count > 1) duplicates.push({ kind: "duplicate_logical_key", keyKind: "used", keyMask: mask("K", `${PREPAID_USED_PREFIX}${id}`), entityMask: mask("P", id), occurrences: count, detail: `multiple used keys normalize to same package (${count})` });
  }
  for (const [id, count] of retLogicalCounts.entries()) {
    if (count > 1) duplicates.push({ kind: "duplicate_logical_key", keyKind: "ret", keyMask: mask("K", `${PREPAID_RET_PREFIX}${id}`), entityMask: mask("P", id), occurrences: count, detail: `multiple ret keys normalize to same package (${count})` });
  }

  const usedByPkg = new Map<string, ParsedUsedRecord>();
  const usedFenByPkg = new Map<string, number>();
  for (const u of usedRecords) {
    if (!usedByPkg.has(u.packageId)) usedByPkg.set(u.packageId, u);
    if (u.validAmount && u.usedFen !== null) usedFenByPkg.set(u.packageId, (usedFenByPkg.get(u.packageId) ?? 0) + u.usedFen);
  }

  const retByPkg = new Map<string, ParsedRetRecord>();
  for (const r of retRecords) {
    if (!retByPkg.has(r.packageId)) retByPkg.set(r.packageId, r);
  }

  const balByWeaver = new Map<string, ParsedBalRecord>();
  for (const b of balRecords) {
    if (!balByWeaver.has(b.weaverId)) balByWeaver.set(b.weaverId, b);
  }

  const retSourceByPkg = new Map<string, { sourcePkgId: string; isSplitChild: boolean }>();
  const retGroupSumBySourcePkg = new Map<string, { totalRetFen: number; retPkgIds: string[] }>();
  let splitReturnPackageCount = 0;

  for (const r of retRecords) {
    const keyMask = mask("K", r.docId);
    const pkgMask = mask("P", r.packageId);
    const pkg = pkgById.get(r.packageId);
    const amt = r.validAmount && r.amountFen !== null ? r.amountFen : 0;
    if (!r.weaverId) {
      orphans.push({ kind: "missing_weaver_id", keyKind: "ret", keyMask, entityMask: pkgMask, amountFen: amt, detail: "ret key missing weaverId and package has no assignedWeaverId" });
    }
    if (!pkg) {
      orphans.push({ kind: "ret_missing_package", keyKind: "ret", keyMask, entityMask: pkgMask, ...(r.weaverId ? { weaverMask: mask("W", r.weaverId) } : {}), amountFen: amt, detail: "ret key references missing OrderPackageDoc" });
      continue;
    }
    if (pkg.assignedWeaverId && r.weaverId && pkg.assignedWeaverId !== r.weaverId) {
      orphans.push({ kind: "ret_weaver_mismatch", keyKind: "ret", keyMask, entityMask: pkgMask, weaverMask: mask("W", r.weaverId), amountFen: amt, detail: "ret key weaverId disagrees with package.assignedWeaverId" });
    }

    const directPrior = (accrueYarnByPkg.get(pkg._id) ?? 0) + (usedFenByPkg.get(pkg._id) ?? 0);
    let sourcePkgId = pkg._id;
    let isSplitChild = false;
    let hasResolvedSource = directPrior > 0;

    if (!hasResolvedSource && pkg.status === "cancelled_made") {
      const splitLookup = resolveSplitParentPackage(pkg, input.orderPackages, accrueYarnByPkg, usedFenByPkg);
      if (splitLookup.kind === "unique") {
        sourcePkgId = splitLookup.parent._id;
        isSplitChild = true;
        hasResolvedSource = true;
        splitReturnPackageCount += 1;
      } else if (splitLookup.kind === "ambiguous") {
        discrepancies.push({
          kind: "ambiguous_split_parent",
          weaverMask: r.weaverId ? mask("W", r.weaverId) : undefined,
          packageMask: pkgMask,
          actualFen: amt,
          expectedFen: 0,
          diffFen: amt,
          detail: `split return package matches ${splitLookup.count} parent packages with prior yarn accrual`,
        });
      }
    }

    retSourceByPkg.set(pkg._id, { sourcePkgId, isSplitChild });
    if (!hasResolvedSource) {
      orphans.push({
        kind: "ret_without_prior_accrual",
        keyKind: "ret",
        keyMask,
        entityMask: pkgMask,
        ...(r.weaverId ? { weaverMask: mask("W", r.weaverId) } : {}),
        amountFen: amt,
        detail: "ret key has neither direct accrue_yarn/used nor a unique split parent with prior yarn",
      });
    } else if (r.validAmount && r.amountFen !== null) {
      const restockCap = sumPkgRestockableYarnCapFen(pkg, styleMap);
      const sourcePrior = (accrueYarnByPkg.get(sourcePkgId) ?? 0) + (usedFenByPkg.get(sourcePkgId) ?? 0);
      const expectedSingleCap = Math.min(sourcePrior, restockCap);
      if (r.amountFen > restockCap) {
        discrepancies.push({
          kind: "return_exceeds_cap",
          weaverMask: r.weaverId ? mask("W", r.weaverId) : undefined,
          packageMask: pkgMask,
          sourcePackageMask: mask("P", sourcePkgId),
          actualFen: r.amountFen,
          expectedFen: restockCap,
          diffFen: r.amountFen - restockCap,
          detail: "ret amountFen exceeds restockable item yarnPoolAccrualFen cap",
        });
      } else if (r.amountFen !== expectedSingleCap) {
        discrepancies.push({
          kind: r.amountFen > expectedSingleCap ? "return_exceeds_cap" : "return_amount_mismatch",
          weaverMask: r.weaverId ? mask("W", r.weaverId) : undefined,
          packageMask: pkgMask,
          sourcePackageMask: mask("P", sourcePkgId),
          actualFen: r.amountFen,
          expectedFen: expectedSingleCap,
          diffFen: r.amountFen - expectedSingleCap,
          detail: "ret amountFen differs from min(priorLedgerYarn + priorUsed, restockableYarnCap)",
        });
      }
      const grp = retGroupSumBySourcePkg.get(sourcePkgId) ?? { totalRetFen: 0, retPkgIds: [] };
      grp.totalRetFen += r.amountFen;
      grp.retPkgIds.push(pkg._id);
      retGroupSumBySourcePkg.set(sourcePkgId, grp);
    }
  }

  const splitChildrenYarnByParent = new Map<string, number>();
  for (const [childPkgId, info] of retSourceByPkg.entries()) {
    if (!info.isSplitChild) continue;
    const childPkg = pkgById.get(childPkgId);
    if (!childPkg) continue;
    splitChildrenYarnByParent.set(
      info.sourcePkgId,
      (splitChildrenYarnByParent.get(info.sourcePkgId) ?? 0) + sumPkgTotalYarnFen(childPkg),
    );
  }

  for (const u of usedRecords) {
    const keyMask = mask("K", u.docId);
    const pkgMask = mask("P", u.packageId);
    const pkg = pkgById.get(u.packageId);
    const amt = u.validAmount && u.usedFen !== null ? u.usedFen : 0;
    if (!u.weaverId) {
      orphans.push({ kind: "missing_weaver_id", keyKind: "used", keyMask, entityMask: pkgMask, amountFen: amt, detail: "used key missing weaverId and package has no assignedWeaverId" });
    }
    if (!pkg) {
      orphans.push({ kind: "used_missing_package", keyKind: "used", keyMask, entityMask: pkgMask, ...(u.weaverId ? { weaverMask: mask("W", u.weaverId) } : {}), amountFen: amt, detail: "used key references missing OrderPackageDoc" });
      continue;
    }
    if (pkg.assignedWeaverId && u.weaverId && pkg.assignedWeaverId !== u.weaverId) {
      orphans.push({ kind: "used_weaver_mismatch", keyKind: "used", keyMask, entityMask: pkgMask, weaverMask: mask("W", u.weaverId), amountFen: amt, detail: "used key weaverId disagrees with package.assignedWeaverId" });
    }
    if (!pkg.isReadyStockReuse) {
      orphans.push({ kind: "used_on_non_reuse_package", keyKind: "used", keyMask, entityMask: pkgMask, ...(u.weaverId ? { weaverMask: mask("W", u.weaverId) } : {}), amountFen: amt, detail: "used key exists on package with isReadyStockReuse !== true" });
    }
    if (u.validAmount && u.usedFen !== null) {
      const pkgOriginalTotalYarn = sumPkgTotalYarnFen(pkg) + (splitChildrenYarnByParent.get(pkg._id) ?? 0);
      const ledgerYarn = (accrueYarnByPkg.get(pkg._id) ?? 0) + (otherYarnLedgerByPkg.get(pkg._id) ?? 0);
      if (u.usedFen > pkgOriginalTotalYarn) {
        discrepancies.push({
          kind: "package_accrual_offset_mismatch",
          weaverMask: u.weaverId ? mask("W", u.weaverId) : undefined,
          packageMask: pkgMask,
          actualFen: u.usedFen,
          expectedFen: pkgOriginalTotalYarn,
          diffFen: u.usedFen - pkgOriginalTotalYarn,
          detail: "usedFen exceeds package yarnPoolAccrualFen total",
        });
      } else if (SHIPPED_OR_LATER_STATUSES.has(pkg.status) && u.usedFen + ledgerYarn !== pkgOriginalTotalYarn) {
        discrepancies.push({
          kind: "package_accrual_offset_mismatch",
          weaverMask: u.weaverId ? mask("W", u.weaverId) : undefined,
          packageMask: pkgMask,
          actualFen: u.usedFen + ledgerYarn,
          expectedFen: pkgOriginalTotalYarn,
          diffFen: u.usedFen + ledgerYarn - pkgOriginalTotalYarn,
          detail: "usedFen + accrued ledger yarn does not equal package yarnPoolAccrualFen total",
        });
      }
    }
  }

  for (const [sourcePkgId, grp] of retGroupSumBySourcePkg.entries()) {
    const sourcePrior = (accrueYarnByPkg.get(sourcePkgId) ?? 0) + (usedFenByPkg.get(sourcePkgId) ?? 0);
    if (grp.totalRetFen > sourcePrior) {
      const srcPkg = pkgById.get(sourcePkgId);
      discrepancies.push({
        kind: "return_exceeds_cap",
        weaverMask: srcPkg?.assignedWeaverId ? mask("W", srcPkg.assignedWeaverId) : undefined,
        packageMask: mask("P", sourcePkgId),
        sourcePackageMask: mask("P", sourcePkgId),
        actualFen: grp.totalRetFen,
        expectedFen: sourcePrior,
        diffFen: grp.totalRetFen - sourcePrior,
        detail: `sum of ret across source package and ${grp.retPkgIds.length} target package(s) exceeds source prior yarn`,
      });
    }
  }

  const allPrepaidWeaverIds = new Set<string>();
  for (const b of balRecords) allPrepaidWeaverIds.add(b.weaverId);
  for (const u of usedRecords) if (u.weaverId) allPrepaidWeaverIds.add(u.weaverId);
  for (const r of retRecords) if (r.weaverId) allPrepaidWeaverIds.add(r.weaverId);

  const retAggByWeaver = new Map<string, { count: number; totalFen: number }>();
  for (const r of retRecords) {
    if (!r.weaverId) continue;
    const agg = retAggByWeaver.get(r.weaverId) ?? { count: 0, totalFen: 0 };
    agg.count += 1;
    if (r.validAmount && r.amountFen !== null) agg.totalFen += r.amountFen;
    retAggByWeaver.set(r.weaverId, agg);
  }

  const usedAggByWeaver = new Map<string, { count: number; totalFen: number }>();
  for (const u of usedRecords) {
    if (!u.weaverId) continue;
    const agg = usedAggByWeaver.get(u.weaverId) ?? { count: 0, totalFen: 0 };
    agg.count += 1;
    if (u.validAmount && u.usedFen !== null) agg.totalFen += u.usedFen;
    usedAggByWeaver.set(u.weaverId, agg);
  }

  const weavers: WeaverPrepaidReconciliation[] = [];
  let totalActualBalanceFen = 0;
  let totalExpectedBalanceFen = 0;
  let totalUsedFen = 0;
  let totalRetFen = 0;
  let totalBalanceDriftFen = 0;

  for (const weaverId of [...allPrepaidWeaverIds].sort()) {
    const weaverMask = mask("W", weaverId);
    const balRec = balByWeaver.get(weaverId);
    const retAgg = retAggByWeaver.get(weaverId) ?? { count: 0, totalFen: 0 };
    const usedAgg = usedAggByWeaver.get(weaverId) ?? { count: 0, totalFen: 0 };
    const actualBal = balRec && balRec.balanceFen !== null ? balRec.balanceFen : 0;
    const expectedBal = retAgg.totalFen - usedAgg.totalFen;
    const driftFen = actualBal - expectedBal;

    if (balRec && retAgg.count === 0 && usedAgg.count === 0) {
      orphans.push({
        kind: "bal_without_history",
        keyKind: "bal",
        keyMask: mask("K", balRec.docId),
        entityMask: weaverMask,
        weaverMask,
        amountFen: actualBal,
        detail: "yarn_prepaid_bal exists with zero ret and zero used records",
      });
    }
    if (!balRec && (retAgg.count > 0 || usedAgg.count > 0)) {
      orphans.push({
        kind: "history_without_bal",
        keyKind: "bal",
        keyMask: mask("K", `${PREPAID_BAL_PREFIX}${weaverId}`),
        entityMask: weaverMask,
        weaverMask,
        amountFen: expectedBal,
        detail: "weaver has ret/used history but yarn_prepaid_bal document is missing",
      });
    }
    if (expectedBal < 0) {
      discrepancies.push({
        kind: "over_consumed_prepaid",
        weaverMask,
        actualFen: usedAgg.totalFen,
        expectedFen: retAgg.totalFen,
        diffFen: expectedBal,
        detail: "total yarn_prepaid_used exceeds total yarn_prepaid_ret for weaver",
      });
    }
    if (driftFen !== 0) {
      discrepancies.push({
        kind: "weaver_balance_drift",
        weaverMask,
        actualFen: actualBal,
        expectedFen: expectedBal,
        diffFen: driftFen,
        detail: "yarn_prepaid_bal differs from sum(yarn_prepaid_ret) - sum(yarn_prepaid_used)",
      });
    }

    totalActualBalanceFen += actualBal;
    totalExpectedBalanceFen += expectedBal;
    totalUsedFen += usedAgg.totalFen;
    totalRetFen += retAgg.totalFen;
    totalBalanceDriftFen += Math.abs(driftFen);

    const accDoc = accountByWeaver.get(weaverId);
    weavers.push({
      weaverMask,
      hasBalDoc: Boolean(balRec),
      actualBalanceFen: actualBal,
      retCount: retAgg.count,
      totalRetFen: retAgg.totalFen,
      usedCount: usedAgg.count,
      totalUsedFen: usedAgg.totalFen,
      expectedBalanceFen: expectedBal,
      driftFen,
      zeroBalanceWithHistory: actualBal === 0 && (retAgg.count > 0 || usedAgg.count > 0),
      ledgerYarnPoolBalanceFen: ledgerYarnByWeaver.get(weaverId) ?? 0,
      accountSnapshotYarnPoolFen: accDoc ? (accDoc.yarnPoolBalanceFen as number) : null,
    });
  }

  const auditedPkgIds = new Set<string>();
  for (const u of usedRecords) auditedPkgIds.add(u.packageId);
  for (const r of retRecords) {
    auditedPkgIds.add(r.packageId);
    const src = retSourceByPkg.get(r.packageId);
    if (src) auditedPkgIds.add(src.sourcePkgId);
  }

  const packages: PackagePrepaidReconciliation[] = [];
  for (const pkgId of [...auditedPkgIds].sort()) {
    const pkg = pkgById.get(pkgId);
    const uRec = usedByPkg.get(pkgId);
    const rRec = retByPkg.get(pkgId);
    const srcInfo = retSourceByPkg.get(pkgId);
    const sourcePkgId = srcInfo?.sourcePkgId ?? pkgId;
    const weaverId = pkg?.assignedWeaverId ?? uRec?.weaverId ?? rRec?.weaverId ?? "";
    const accrueYarnFen = accrueYarnByPkg.get(pkgId) ?? 0;
    const otherYarnFen = otherYarnLedgerByPkg.get(pkgId) ?? 0;
    const usedFen = usedFenByPkg.get(pkgId) ?? 0;
    const retFen = rRec && rRec.validAmount && rRec.amountFen !== null ? rRec.amountFen : 0;
    const effectivePriorYarnFen = (accrueYarnByPkg.get(sourcePkgId) ?? 0) + (usedFenByPkg.get(sourcePkgId) ?? 0);

    packages.push({
      packageMask: mask("P", pkgId),
      sourcePackageMask: mask("P", sourcePkgId),
      weaverMask: weaverId ? mask("W", weaverId) : null,
      packageExists: Boolean(pkg),
      packageStatus: pkg?.status ?? null,
      isReadyStockReuse: pkg ? pkg.isReadyStockReuse : null,
      isSplitChild: Boolean(srcInfo?.isSplitChild),
      totalYarnAccrualFen: pkg ? sumPkgTotalYarnFen(pkg) : null,
      restockableYarnCapFen: pkg ? sumPkgRestockableYarnCapFen(pkg, styleMap) : null,
      accrueYarnLedgerFen: accrueYarnFen,
      otherYarnLedgerFen: otherYarnFen,
      usedFen,
      retFen,
      effectivePriorYarnFen,
      hasInTransitInterceptRefund: interceptRefundPkgIds.has(pkgId),
    });
  }

  let inFlightReusePackageCount = 0;
  let inFlightInterceptPackageCount = 0;
  for (const pkg of input.orderPackages) {
    if (pkg.isReadyStockReuse && IN_FLIGHT_REUSE_STATUSES.has(pkg.status)) inFlightReusePackageCount += 1;
    if (pkg.aftersaleState === "in_transit_intercept") inFlightInterceptPackageCount += 1;
  }

  const totalLegacyKeyCount = balRecords.length + usedRecords.length + retRecords.length + unknownPrepaidKeyCount;
  const totalAnomalyCount =
    duplicates.length + negatives.length + malformed.length + orphans.length + discrepancies.length;
  const allLegacyKeysZero = totalLegacyKeyCount === 0;
  const hasZeroBalanceWithHistory = totalActualBalanceFen === 0 && totalLegacyKeyCount > 0;
  const eligibleForOneStepCutover = allLegacyKeysZero && totalAnomalyCount === 0;

  const reasons: string[] = [];
  let recommendation: PrepaidYarnAuditReport["emptyTableCutover"]["recommendation"];
  if (totalAnomalyCount > 0) {
    recommendation = "blocked_resolve_anomalies_first";
    reasons.push(`Detected ${totalAnomalyCount} anomalies (duplicates=${duplicates.length}, negatives=${negatives.length}, malformed=${malformed.length}, orphans=${orphans.length}, discrepancies=${discrepancies.length}).`);
  } else if (allLegacyKeysZero) {
    recommendation = "one_step_empty_table_cutover";
    reasons.push("All three legacy config key families (yarn_prepaid_bal/used/ret) have zero documents.");
    if (inFlightReusePackageCount > 0 || inFlightInterceptPackageCount > 0) {
      reasons.push(`Note: ${inFlightReusePackageCount} in-flight reuse package(s) and ${inFlightInterceptPackageCount} in-transit intercept package(s) exist; pause writes and re-verify zero legacy keys immediately before cutover window.`);
    }
  } else {
    recommendation = "four_step_hot_migration";
    if (hasZeroBalanceWithHistory) {
      reasons.push(`All balances sum to 0 fen, but ${totalLegacyKeyCount} historical legacy key(s) still exist (used=${usedRecords.length}, ret=${retRecords.length}, bal=${balRecords.length}); do not skip migration without preserving idempotency/return history.`);
    } else {
      reasons.push(`Non-zero legacy prepaid yarn inventory detected (keys=${totalLegacyKeyCount}, totalActualBalanceFen=${totalActualBalanceFen}); follow 02b -> 02c -> 02d migration.`);
    }
  }

  return {
    readonlyMode: true,
    writesPerformed: 0,
    sourceLabel: opts.sourceLabel ?? "in_memory_snapshot",
    generatedAtIso: opts.generatedAtIso ?? new Date().toISOString(),
    accountingSpec: PREPAID_YARN_ACCOUNTING_SPEC,
    inventory: {
      balKeyCount: balRecords.length,
      usedKeyCount: usedRecords.length,
      retKeyCount: retRecords.length,
      unknownPrepaidKeyCount,
      totalLegacyKeyCount,
      totalActualBalanceFen,
      totalExpectedBalanceFen,
      totalUsedFen,
      totalRetFen,
      totalBalanceDriftFen,
      reconciledWeaverCount: weavers.length,
      reconciledPackageCount: packages.length,
      splitReturnPackageCount,
    },
    emptyTableCutover: {
      allLegacyKeysZero,
      totalLegacyKeyCount,
      totalActualBalanceFen,
      hasZeroBalanceWithHistory,
      inFlightReusePackageCount,
      inFlightInterceptPackageCount,
      totalAnomalyCount,
      eligibleForOneStepCutover,
      recommendation,
      reasons,
    },
    anomalies: { duplicates, negatives, malformed, orphans, discrepancies },
    weavers,
    packages,
  };
}

export async function collectPrepaidYarnSnapshotFromReadOnlyDb(
  db: ReadOnlyPrepaidYarnDb,
): Promise<PrepaidYarnAuditInput> {
  const [configDocs, ledgerEntries, orderPackages, styles, weaverAccounts, refunds] = await Promise.all([
    db.find<SystemConfigDoc>(COLLECTIONS.CONFIG, (d) => typeof d._id === "string" && d._id.startsWith(PREPAID_YARN_KEY_PREFIX)),
    db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true),
    db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true),
    db.find<StyleDoc>(COLLECTIONS.STYLES, () => true),
    db.find<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, () => true),
    db.find<RefundDoc>(COLLECTIONS.REFUNDS, () => true),
  ]);
  return { configDocs, ledgerEntries, orderPackages, styles, weaverAccounts, refunds };
}

function parseCollectionArray<T>(raw: unknown): T[] {
  return Array.isArray(raw) ? (raw as T[]) : [];
}

export function loadPrepaidYarnSnapshotFromDbJson(dbFilePath: string): PrepaidYarnAuditInput {
  if (!fs.existsSync(dbFilePath)) {
    throw new Error(`DB snapshot file not found: ${dbFilePath}`);
  }
  const parsed: unknown = JSON.parse(fs.readFileSync(dbFilePath, "utf8"));
  if (!isPlainRecord(parsed)) {
    throw new Error(`Invalid DB snapshot JSON root in ${dbFilePath}`);
  }
  const cols = isPlainRecord(parsed.collections) ? parsed.collections : parsed;
  return {
    configDocs: parseCollectionArray<RawConfigDoc>(cols[COLLECTIONS.CONFIG]),
    ledgerEntries: parseCollectionArray<LedgerEntryDoc>(cols[COLLECTIONS.LEDGER_ENTRIES]),
    orderPackages: parseCollectionArray<OrderPackageDoc>(cols[COLLECTIONS.ORDER_PACKAGES]),
    styles: parseCollectionArray<StyleDoc>(cols[COLLECTIONS.STYLES]),
    weaverAccounts: parseCollectionArray<WeaverAccountDoc>(cols[COLLECTIONS.WEAVER_ACCOUNTS]),
    refunds: parseCollectionArray<RefundDoc>(cols[COLLECTIONS.REFUNDS]),
  };
}

function readExportCollectionFile<T>(exportDir: string, colName: string): T[] {
  for (const ext of [".json", ".jsonl"]) {
    const filePath = path.join(exportDir, `${colName}${ext}`);
    if (!fs.existsSync(filePath)) continue;
    const rawText = fs.readFileSync(filePath, "utf8").trim();
    if (!rawText) return [];
    if (ext === ".json") {
      let parsed: unknown = null;
      let parsedWholeJson = false;
      try {
        parsed = JSON.parse(rawText);
        parsedWholeJson = true;
      } catch (err: unknown) {
        if (!(err instanceof SyntaxError)) throw err;
      }
      if (parsedWholeJson) {
        if (Array.isArray(parsed)) return parsed as T[];
        if (isPlainRecord(parsed) && Array.isArray(parsed.data)) return parsed.data as T[];
        if (isPlainRecord(parsed)) return [parsed as T];
      }
    }
    const rows: T[] = [];
    for (const line of rawText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      rows.push(JSON.parse(trimmed) as T);
    }
    return rows;
  }
  return [];
}

export function loadPrepaidYarnSnapshotFromExportDir(exportDir: string): PrepaidYarnAuditInput {
  if (!fs.existsSync(exportDir) || !fs.statSync(exportDir).isDirectory()) {
    throw new Error(`Export directory not found: ${exportDir}`);
  }
  return {
    configDocs: readExportCollectionFile<RawConfigDoc>(exportDir, COLLECTIONS.CONFIG),
    ledgerEntries: readExportCollectionFile<LedgerEntryDoc>(exportDir, COLLECTIONS.LEDGER_ENTRIES),
    orderPackages: readExportCollectionFile<OrderPackageDoc>(exportDir, COLLECTIONS.ORDER_PACKAGES),
    styles: readExportCollectionFile<StyleDoc>(exportDir, COLLECTIONS.STYLES),
    weaverAccounts: readExportCollectionFile<WeaverAccountDoc>(exportDir, COLLECTIONS.WEAVER_ACCOUNTS),
    refunds: readExportCollectionFile<RefundDoc>(exportDir, COLLECTIONS.REFUNDS),
  };
}

export interface TcbMgoQueryCommand {
  TableName: string;
  CommandType: "QUERY";
  Command: string;
}

const ALLOWED_FIND_KEYS: ReadonlySet<string> = new Set(["find", "filter", "sort", "skip", "limit", "projection"]);

export function assertReadOnlyTcbCommands(commands: readonly TcbMgoQueryCommand[]): void {
  if (commands.length === 0) throw new Error("Empty TCB command batch");
  for (const cmd of commands) {
    if (cmd.CommandType !== "QUERY") {
      throw new Error(`Read-only audit refused non-QUERY TCB CommandType: ${String(cmd.CommandType)}`);
    }
    const parsed: unknown = JSON.parse(cmd.Command);
    if (!isPlainRecord(parsed) || typeof parsed.find !== "string" || !parsed.find) {
      throw new Error("Read-only audit requires find query payload");
    }
    for (const key of Object.keys(parsed)) {
      if (!ALLOWED_FIND_KEYS.has(key)) {
        throw new Error(`Read-only audit refused disallowed TCB query key: ${key}`);
      }
    }
  }
}

function extractDocsFromTcbOutput(rawOut: string): Array<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(rawOut);
  if (isPlainRecord(parsed)) {
    if ("Error" in parsed || "error" in parsed) {
      throw new Error(`Read-only TCB query returned error envelope: ${rawOut.slice(0, 200)}`);
    }
    if (isPlainRecord(parsed.Response) && "Error" in parsed.Response) {
      throw new Error(`Read-only TCB query returned Response.Error envelope: ${rawOut.slice(0, 200)}`);
    }
  }
  const scan = (node: unknown): Array<Record<string, unknown>> | null => {
    if (Array.isArray(node)) {
      if (node.length === 0) return [];
      if (node.every((x) => isPlainRecord(x) && typeof x._id === "string")) {
        return node as Array<Record<string, unknown>>;
      }
      if (node.every((x) => typeof x === "string")) {
        const docs: Array<Record<string, unknown>> = [];
        for (const s of node) {
          const obj: unknown = JSON.parse(s);
          if (!isPlainRecord(obj)) return null;
          docs.push(obj);
        }
        return docs;
      }
      for (const item of node) {
        const hit = scan(item);
        if (hit !== null) return hit;
      }
      return null;
    }
    if (isPlainRecord(node)) {
      for (const field of ["Data", "data", "Documents", "documents", "Result", "result", "Results", "results", "Response"]) {
        if (Object.prototype.hasOwnProperty.call(node, field)) {
          const val = node[field];
          if (typeof val === "string") {
            const inner: unknown = JSON.parse(val);
            const hit = scan(inner);
            if (hit !== null) return hit;
          } else {
            const hit = scan(val);
            if (hit !== null) return hit;
          }
        }
      }
    }
    return null;
  };
  const docs = scan(parsed);
  if (docs === null) {
    throw new Error(`Unrecognized read-only TCB output shape; refusing to treat as empty collection: ${rawOut.slice(0, 200)}`);
  }
  return docs;
}

export function loadPrepaidYarnSnapshotFromTcb(opts: {
  envId: string;
  tcbBin?: string;
  pageSize?: number;
  maxPagesPerCollection?: number;
  execQuery?: (args: readonly string[]) => string;
}): PrepaidYarnAuditInput {
  const envId = opts.envId.trim();
  if (!envId) throw new Error("Missing --tcb-env-id <envId>");
  const tcbBin = opts.tcbBin || process.env.WXTZ_TCB_BIN || "tcb";
  const pageSize = opts.pageSize ?? 100;
  const maxPages = opts.maxPagesPerCollection ?? 500;
  const execQuery =
    opts.execQuery ??
    ((args: readonly string[]) =>
      execFileSync(tcbBin, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));

  const queryCollection = <T>(tableName: string, filter: Record<string, unknown> = {}): T[] => {
    const out: T[] = [];
    for (let page = 0; page < maxPages; page += 1) {
      const commandPayload: TcbMgoQueryCommand[] = [
        {
          TableName: tableName,
          CommandType: "QUERY",
          Command: JSON.stringify({
            find: tableName,
            filter,
            sort: { _id: 1 },
            skip: page * pageSize,
            limit: pageSize,
          }),
        },
      ];
      assertReadOnlyTcbCommands(commandPayload);
      const rawOut = execQuery([
        "db",
        "nosql",
        "execute",
        "-e",
        envId,
        "--json",
        "--command",
        JSON.stringify(commandPayload),
      ]);
      const batch = extractDocsFromTcbOutput(rawOut) as T[];
      out.push(...batch);
      if (batch.length < pageSize) return out;
    }
    throw new Error(
      `Read-only TCB query for "${tableName}" hit maxPages=${maxPages} (pageSize=${pageSize}); refusing to report truncated inventory`,
    );
  };

  return {
    configDocs: queryCollection<RawConfigDoc>(COLLECTIONS.CONFIG, {
      _id: { $gte: PREPAID_YARN_KEY_PREFIX, $lt: "yarn_prepaid`" },
    }),
    ledgerEntries: queryCollection<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES),
    orderPackages: queryCollection<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES),
    styles: queryCollection<StyleDoc>(COLLECTIONS.STYLES),
    weaverAccounts: queryCollection<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS),
    refunds: queryCollection<RefundDoc>(COLLECTIONS.REFUNDS),
  };
}

export function formatPrepaidYarnAuditMarkdown(report: PrepaidYarnAuditReport): string {
  const lines: string[] = [
    "# Prepaid Yarn Read-Only Inventory & Reconciliation Report (PR-02a)",
    "",
    `- Source: \`${report.sourceLabel}\``,
    `- Mode: read-only (\`writesPerformed=${report.writesPerformed}\`)`,
    `- Generated: \`${report.generatedAtIso}\``,
    "",
    "## 3.2 Empty-Table Cutover Verdict",
    `- \`allLegacyKeysZero\`: \`${report.emptyTableCutover.allLegacyKeysZero}\` (bal=${report.inventory.balKeyCount}, used=${report.inventory.usedKeyCount}, ret=${report.inventory.retKeyCount}, unknown=${report.inventory.unknownPrepaidKeyCount})`,
    `- \`totalActualBalanceFen\`: \`${report.inventory.totalActualBalanceFen}\` (expected=\`${report.inventory.totalExpectedBalanceFen}\`, drift=\`${report.inventory.totalBalanceDriftFen}\`)`,
    `- \`hasZeroBalanceWithHistory\`: \`${report.emptyTableCutover.hasZeroBalanceWithHistory}\``,
    `- \`eligibleForOneStepCutover\`: \`${report.emptyTableCutover.eligibleForOneStepCutover}\` -> \`${report.emptyTableCutover.recommendation}\``,
    `- In-flight reuse packages: \`${report.emptyTableCutover.inFlightReusePackageCount}\`, in-transit intercept packages: \`${report.emptyTableCutover.inFlightInterceptPackageCount}\``,
    ...report.emptyTableCutover.reasons.map((r) => `- Reason: ${r}`),
    "",
    "## Accounting Spec (`LIAB_YARN_PREPAID_RETURN` vs `docs/05 F-4`)",
    `- Nature: \`${report.accountingSpec.accountNature}\` (normal side: \`${report.accountingSpec.normalSide}\`)`,
    `- Balance formula: \`${report.accountingSpec.balanceFormula}\``,
    `- Return entry: Dr \`${report.accountingSpec.entries.inTransitReturnToWeaverStock.debit}\` / Cr \`${report.accountingSpec.entries.inTransitReturnToWeaverStock.credit}\``,
    `- Reuse offset entry: Dr \`${report.accountingSpec.entries.readyStockReuseOffset.debit}\` / Cr \`${report.accountingSpec.entries.readyStockReuseOffset.credit}\``,
    `- docs/08 sign note: ${report.accountingSpec.docs08SignConflictResolution}`,
    `- docs/05 F-4 boundary: ${report.accountingSpec.docs05F4Boundary}`,
    "",
    "## Anomalies (Desensitized)",
    `- Duplicates: \`${report.anomalies.duplicates.length}\``,
    `- Negatives: \`${report.anomalies.negatives.length}\``,
    `- Malformed: \`${report.anomalies.malformed.length}\``,
    `- Orphans: \`${report.anomalies.orphans.length}\``,
    `- Discrepancies: \`${report.anomalies.discrepancies.length}\``,
  ];
  return lines.join("\n");
}

interface ParsedCliArgs {
  dbFile?: string;
  exportDir?: string;
  tcbEnvId?: string;
  format: "json" | "markdown";
  salt?: string;
  failOnAnomaly: boolean;
  help: boolean;
}

export function parseAuditCliArgs(argv: readonly string[]): ParsedCliArgs {
  const out: ParsedCliArgs = { format: "json", failOnAnomaly: false, help: false };
  const requireValue = (flag: string, nextIdx: number): string => {
    const val = argv[nextIdx];
    if (val === undefined || val.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--markdown") out.format = "markdown";
    else if (a === "--fail-on-anomaly") out.failOnAnomaly = true;
    else if (a === "--db-file") out.dbFile = requireValue(a, ++i);
    else if (a === "--export-dir") out.exportDir = requireValue(a, ++i);
    else if (a === "--tcb-env-id") out.tcbEnvId = requireValue(a, ++i);
    else if (a === "--salt") out.salt = requireValue(a, ++i);
    else if (a === "--format") {
      const val = requireValue(a, ++i);
      if (val !== "json" && val !== "markdown") throw new Error(`Invalid --format: ${String(val)}`);
      out.format = val;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  const sourceCount = Number(Boolean(out.dbFile)) + Number(Boolean(out.exportDir)) + Number(Boolean(out.tcbEnvId));
  if (sourceCount > 1) {
    throw new Error("Specify at most one source flag: --db-file, --export-dir, or --tcb-env-id");
  }
  return out;
}

function main(): void {
  const args = parseAuditCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      [
        "Usage: node scripts/audit-prepaid-yarn.ts [--db-file <path> | --export-dir <dir> | --tcb-env-id <envId>] [--format json|markdown] [--salt <hex>] [--fail-on-anomaly]",
        "Strictly read-only (zero DB/file writes). Defaults to --db-file .local-dev/db.json.",
      ].join("\n"),
    );
    return;
  }

  let input: PrepaidYarnAuditInput;
  let sourceLabel: string;
  if (args.exportDir) {
    input = loadPrepaidYarnSnapshotFromExportDir(args.exportDir);
    sourceLabel = `export_dir:${path.basename(args.exportDir)}`;
  } else if (args.tcbEnvId) {
    input = loadPrepaidYarnSnapshotFromTcb({ envId: args.tcbEnvId });
    sourceLabel = `tcb_readonly:${args.tcbEnvId}`;
  } else {
    const dbFile = args.dbFile ?? DEFAULT_DB_FILE;
    input = loadPrepaidYarnSnapshotFromDbJson(dbFile);
    sourceLabel = `db_json:${path.basename(dbFile)}`;
  }

  const report = auditPrepaidYarnSnapshot(input, {
    maskSalt: args.salt,
    sourceLabel,
  });

  console.log(args.format === "markdown" ? formatPrepaidYarnAuditMarkdown(report) : JSON.stringify(report, null, 2));
  if (args.failOnAnomaly && report.emptyTableCutover.totalAnomalyCount > 0) {
    process.exitCode = 2;
  }
}

const isEntrypoint = Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main();
}
