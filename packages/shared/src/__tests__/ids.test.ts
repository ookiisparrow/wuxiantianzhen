import test from "node:test";
import assert from "node:assert/strict";
import {
  ALL_COLLECTION_NAMES,
  AppError,
  ERROR_CODES,
  asAddressId,
  asAuditLogId,
  asBagStickerId,
  asDispatchOfferId,
  asExternalOrderIndexId,
  asLedgerAccountId,
  asLedgerEntryId,
  asNotificationId,
  asOrderId,
  asPackageId,
  asPatternId,
  asPatternModuleId,
  asPaymentId,
  asPhotoReviewId,
  asProductId,
  asRecruitFunnelId,
  asRefundId,
  asReviewDecisionId,
  asReviewerAccountId,
  asSettlementBatchId,
  asShipmentId,
  asSkuCode,
  asStyleEnrollmentId,
  asTicketId,
  asTrackingNo,
  asUserId,
  asWeaverAccountId,
  asWeaverStockId,
  asYarnClaimId,
  asYarnCode,
  parseEntityId,
  type AcceptEntityId,
  type CollectionIdBrandMap,
  type CollectionName,
  type EntityId,
  type ExtractEntityBrand,
  type OrderId,
  type PackageId,
  type UserId,
} from "../index.ts";

type _AssertAllCollectionsBranded =
  CollectionName extends keyof CollectionIdBrandMap
    ? keyof CollectionIdBrandMap extends CollectionName
      ? true
      : never
    : never;
const _allCollectionsBranded: _AssertAllCollectionsBranded = true;
void _allCollectionsBranded;

function _compileTimeBrandChecks(pkgId: PackageId, ordId: OrderId, userId: UserId, raw: string) {
  const acceptOrder: AcceptEntityId<"OrderId"> = ordId;
  // @ts-expect-error raw string must not satisfy AcceptEntityId<"OrderId"> without boundary parser
  const acceptRawOrder: AcceptEntityId<"OrderId"> = raw;
  const acceptConfig: AcceptEntityId<CollectionIdBrandMap["config"]> = pkgId;
  const extracted: ExtractEntityBrand<UserId> = "UserId";
  const neverBrand: ExtractEntityBrand<string> = undefined as never;

  // @ts-expect-error PackageId must not satisfy AcceptEntityId<"OrderId">
  const _bad1: AcceptEntityId<"OrderId"> = pkgId;
  // @ts-expect-error UserId must not satisfy EntityId<"OrderId">
  const _bad2: OrderId = userId;
  // @ts-expect-error raw string must not satisfy branded EntityId<"OrderId"> without parser
  const _bad3: OrderId = raw;

  void [acceptOrder, acceptRawOrder, acceptConfig, extracted, neverBrand, _bad1, _bad2, _bad3];
}
void _compileTimeBrandChecks;

test("parseEntityId and all domain boundary parsers accept valid IDs including colons and trim whitespace", () => {
  assert.equal(parseEntityId<"CustomId">("  custom:id_1-ok  "), "custom:id_1-ok");
  assert.equal(asUserId("usr_1"), "usr_1");
  assert.equal(asAddressId("addr_1"), "addr_1");
  assert.equal(asRecruitFunnelId("funnel_usr_1"), "funnel_usr_1");
  assert.equal(asReviewerAccountId("revacc_alice"), "revacc_alice");
  assert.equal(asSkuCode("TZ-SASA-01"), "TZ-SASA-01");
  assert.equal(asProductId("prod_1"), "prod_1");
  assert.equal(asPatternId("pat_1"), "pat_1");
  assert.equal(asPatternModuleId("mod_1"), "mod_1");
  assert.equal(asWeaverStockId("stock_usr_1_TZ-SASA-01"), "stock_usr_1_TZ-SASA-01");
  assert.equal(asOrderId("ord_1"), "ord_1");
  assert.equal(asPackageId("pkg_1"), "pkg_1");
  assert.equal(asExternalOrderIndexId("douyin_online:123456"), "douyin_online:123456");
  assert.equal(asDispatchOfferId("offer_pkg_1_1"), "offer_pkg_1_1");
  assert.equal(asPhotoReviewId("rev_1"), "rev_1");
  assert.equal(asReviewDecisionId("dec_rev_1_revacc_alice"), "dec_rev_1_revacc_alice");
  assert.equal(asShipmentId("ship_pkg_1"), "ship_pkg_1");
  assert.equal(asPaymentId("pay_ord_1"), "pay_ord_1");
  assert.equal(asRefundId("ref_ord_1_1"), "ref_ord_1_1");
  assert.equal(asTicketId("tkt_1"), "tkt_1");
  assert.equal(asYarnCode("YARN-WHITE-01"), "YARN-WHITE-01");
  assert.equal(asYarnClaimId("claim_usr_1_2026W48"), "claim_usr_1_2026W48");
  assert.equal(asBagStickerId("stk_BAG001"), "stk_BAG001");
  assert.equal(asLedgerAccountId("ASSET_BANK_CASH"), "ASSET_BANK_CASH");
  assert.equal(asLedgerEntryId("pay:ord_1"), "pay:ord_1");
  assert.equal(asWeaverAccountId("acc_usr_1"), "acc_usr_1");
  assert.equal(asStyleEnrollmentId("enroll_TZ-HARD-01_usr_1"), "enroll_TZ-HARD-01_usr_1");
  assert.equal(asSettlementBatchId("batch_20261125"), "batch_20261125");
  assert.equal(asNotificationId("ntf_1"), "ntf_1");
  assert.equal(asAuditLogId("aud_1"), "aud_1");
  assert.equal(asTrackingNo("SF1234567890"), "SF1234567890");
  assert.equal(ALL_COLLECTION_NAMES.length, 30);
});

test("parseEntityId rejects empty, overlength, non-string, and unsafe characters with VALIDATION_ERROR", () => {
  const badValues: unknown[] = [
    "",
    "   ",
    "\t\n",
    "bad id",
    "../etc/passwd",
    "a/b",
    "a\\b",
    "a?x=1",
    "a#frag",
    "a%20b",
    "a\x00b",
    "x".repeat(257),
    123,
    null,
    undefined,
  ];
  for (const bad of badValues) {
    assert.throws(
      () => parseEntityId<"OrderId">(bad as string, "orderId"),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
      `Expected VALIDATION_ERROR for ${JSON.stringify(bad)}`,
    );
  }
});
