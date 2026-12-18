import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  LEDGER_ACCOUNT_CODES,
  ORDER_PACKAGE_STATUS_SPEC,
  PACKAGE_STATUS_GROUPS,
  ZERO_FEN,
  asFen,
  type CollectionName,
  type LedgerEntryDoc,
  type OrderPackageDoc,
  type SystemConfigDoc,
  type UserDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  findFirst,
  findWhereChunked,
  type AlertTicketDoc,
  type AuditLogDoc,
  type CollectionDocMap,
  type DbAdapter,
  type TxDbAdapter,
} from "../index.ts";
import { T0, mkPkg, mkWeaver } from "./_helpers.ts";

// Exhaustive 30-collection compile-time proof for CollectionDocMap
type _AssertAllCollectionsMapped = CollectionName extends keyof CollectionDocMap
  ? keyof CollectionDocMap extends CollectionName
    ? true
    : never
  : never;
const _allCollectionsMapped: _AssertAllCollectionsMapped = true;
void _allCollectionsMapped;

/**
 * Compile-time negative and positive type proofs verified by `npm run typecheck`.
 * Not executed at runtime; every `@ts-expect-error` MUST fail tsc if a guard regresses.
 */
async function _compileTimeNegativeProofs(
  db: DbAdapter,
  tx: TxDbAdapter,
  user: UserDoc,
  entry: LedgerEntryDoc,
  audit: AuditLogDoc,
): Promise<void> {
  // 1. Wrong doc/collection pair must fail
  // @ts-expect-error UserDoc does not belong to COLLECTIONS.ORDERS
  await db.get<UserDoc>(COLLECTIONS.ORDERS, "ord_1");
  // @ts-expect-error UserDoc (domain interface) must be rejected on COLLECTIONS.CONFIG
  await db.get<UserDoc>(COLLECTIONS.CONFIG, "cfg_1");
  // @ts-expect-error Omitted <T> put rejects domain UserDoc on COLLECTIONS.CONFIG
  await db.put(COLLECTIONS.CONFIG, user);
  // @ts-expect-error Omitted <T> insert rejects UserDoc on COLLECTIONS.ORDERS
  await db.insert(COLLECTIONS.ORDERS, user);

  // 2. Transaction range queries must fail on TxDbAdapter
  // @ts-expect-error TxDbAdapter omits findWhere
  await tx.findWhere(COLLECTIONS.USERS, { phone: "13800000000" });
  // @ts-expect-error TxDbAdapter omits find
  await tx.find(COLLECTIONS.USERS, () => true);

  // 3. Append-only collections (LEDGER_ENTRIES, AUDIT_LOG) reject put / atomicUpdate / remove
  // @ts-expect-error LEDGER_ENTRIES is append-only (put forbidden)
  await db.put(COLLECTIONS.LEDGER_ENTRIES, entry);
  // @ts-expect-error LEDGER_ENTRIES is append-only (atomicUpdate forbidden)
  await db.atomicUpdate(COLLECTIONS.LEDGER_ENTRIES, "id", () => true, (d) => d);
  // @ts-expect-error LEDGER_ENTRIES is append-only (remove forbidden)
  await db.remove(COLLECTIONS.LEDGER_ENTRIES, "id");
  // @ts-expect-error AUDIT_LOG is append-only (put forbidden)
  await db.put(COLLECTIONS.AUDIT_LOG, audit);
  // @ts-expect-error AUDIT_LOG is append-only (remove forbidden)
  await db.remove(COLLECTIONS.AUDIT_LOG, "id");

  // 4. Unindexed findWhere / findFirst / findWhereChunked fields must fail
  // @ts-expect-error bogusUnindexedField is not in IndexedFieldFor<"users">
  await db.findWhere(COLLECTIONS.USERS, { bogusUnindexedField: "x" });
  // @ts-expect-error bogusUnindexedField is not in IndexedFieldFor<"users"> even with explicit <UserDoc>
  await db.findWhere<UserDoc>(COLLECTIONS.USERS, { bogusUnindexedField: "x" });
  // @ts-expect-error bogusField is not indexed on orders
  await findFirst(db, COLLECTIONS.ORDERS, { bogusField: "x" });
  // @ts-expect-error bogusField is not indexed on orders
  await findWhereChunked(db, COLLECTIONS.ORDERS, "bogusField", ["x"]);

  // Positive proofs: valid subtypes, config lock docs, append-only insert, and TxDbAdapter literal
  const _isTx: true = tx.isTransaction;
  const _alert: AlertTicketDoc | null = await db.get<AlertTicketDoc>(COLLECTIONS.TICKETS, "tkt_1");
  const _cfg: SystemConfigDoc | null = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "dispatch");
  const _lock: { _id: string; activeBatchId?: string } | null = await db.get<{ _id: string; activeBatchId?: string }>(COLLECTIONS.CONFIG, "settlementLock");
  await db.insert(COLLECTIONS.LEDGER_ENTRIES, entry);
  await db.insert(COLLECTIONS.AUDIT_LOG, audit);
  void [_isTx, _alert, _cfg, _lock];
}
void _compileTimeNegativeProofs;

test("PACKAGE_STATUS_GROUPS has frozen non-empty valid status arrays covering all workflow queries", () => {
  const validStates = new Set<string>(Object.keys(ORDER_PACKAGE_STATUS_SPEC));
  const entries = Object.entries(PACKAGE_STATUS_GROUPS);
  assert.ok(entries.length >= 13, `Expected at least 13 status groups, got ${entries.length}`);
  assert.equal(Object.isFrozen(PACKAGE_STATUS_GROUPS), true);
  for (const [name, statuses] of entries) {
    assert.ok(Array.isArray(statuses) && statuses.length > 0, `PACKAGE_STATUS_GROUPS.${name} must be non-empty`);
    assert.equal(Object.isFrozen(statuses), true, `PACKAGE_STATUS_GROUPS.${name} must be frozen`);
    const seen = new Set<string>();
    for (const st of statuses) {
      assert.ok(validStates.has(st), `Invalid OrderPackageStatus "${st}" in PACKAGE_STATUS_GROUPS.${name}`);
      assert.equal(seen.has(st), false, `Duplicate status "${st}" in PACKAGE_STATUS_GROUPS.${name}`);
      seen.add(st);
    }
  }
});

test("Typed DbAdapter infers doc types when <T> is omitted and executes transactions safely", async () => {
  const db: DbAdapter = new InMemoryDb();
  const weaver = mkWeaver("usr_typed_1", { phone: "13955550001" });
  await db.insert(COLLECTIONS.USERS, weaver);

  const fetchedUser = await db.get(COLLECTIONS.USERS, "usr_typed_1");
  assert.equal(fetchedUser?.phone, "13955550001");

  const pkg: OrderPackageDoc = mkPkg("pkg_typed_1", { assignedWeaverId: "usr_typed_1", status: "making" });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, pkg);

  const activePkgs = await db.findWhere(COLLECTIONS.ORDER_PACKAGES, {
    assignedWeaverId: "usr_typed_1",
    status: { $in: PACKAGE_STATUS_GROUPS.WEAVER_PRE_SHIP_ACTIVE },
  });
  assert.equal(activePkgs.length, 1);
  assert.equal(activePkgs[0]?.assignedWeaverId, "usr_typed_1");

  const entry: LedgerEntryDoc = {
    _id: "adj:typed_guard_1",
    eventType: "adjustment",
    bizId: "pkg_typed_1",
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(100), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: "usr_typed_1", debitFen: ZERO_FEN, creditFen: asFen(100) },
    ],
    memo: "typed guard test",
    createdAt: T0,
  };
  const txInserted = await db.transaction(async (tx) => {
    const insideUser = await tx.get(COLLECTIONS.USERS, "usr_typed_1");
    assert.equal(tx.isTransaction, true);
    assert.equal(insideUser?.phone, "13955550001");
    return tx.insert(COLLECTIONS.LEDGER_ENTRIES, entry);
  });
  assert.equal(txInserted.inserted, true);
  const storedEntry = await db.get(COLLECTIONS.LEDGER_ENTRIES, "adj:typed_guard_1");
  assert.equal(storedEntry?.bizId, "pkg_typed_1");
});
