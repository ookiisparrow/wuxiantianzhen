import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  asAddressId,
  asBagStickerId,
  asOrderId,
  asPackageId,
  asPhotoReviewId,
  asRefundId,
  asTicketId,
  asUserId,
  resolveRefundFulfillmentCard,
  type AddressDoc,
  type BagStickerDoc,
  type ExternalOrderIndexDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PhotoReviewDoc,
  type RecruitFunnelDoc,
  type RefundDoc,
  type ReviewDecisionDoc,
  type ReviewerAccountDoc,
  type ShipmentDoc,
  type TicketDoc,
  type UserDoc,
} from "@wxtz/shared";
import {
  bagStickerId,
  buildDoudianDispatchQueue,
  classifyExternalOrderIndex,
  commitDouyinImport,
  completeReturnStationResale,
  confirmPackageSigned,
  createMpBuyerOrder,
  dispatchPoolTick,
  externalOrderIndexId,
  getBlindReviewCardForReviewer,
  handleKuaidi100Webhook,
  handleWxPaySuccessWebhook,
  importDouyinLogisticsCsv,
  ledgerKeyReturnResaleBalance,
  listPendingReviewsForReviewer,
  listTickets,
  lookupDoudianOrderFulfillmentCard,
  passPortfolioAndUnlockExamSample,
  previewDouyinImport,
  rebindFulfillmentExternalOrderIndexTx,
  recordDouyinReturnAtStation,
  recruitFunnelId,
  reviewDecisionId,
  sealAndSubmitShipment,
  shipmentId,
  submitFinishedWork,
  submitFunnelEntryStep1,
  submitFunnelTrialPhotos,
  submitReviewerDecision,
  upsertReviewerAccount,
  weaverResolveEarlyRefundChoice,
  type DbAdapter,
} from "../index.ts";
import { confirmPendingAftersaleRefundWorkflow } from "../services/adminConsoleService.ts";
import {
  T0,
  createHarness,
  mkAddr,
  mkDyRow,
  mkFunnel,
  mkPkg,
  mkStyle,
  mkRefundRow,
  mkShipment,
  mkSticker,
  mkStock,
  mkWeaver,
  onboardWeaver,
  patchDoc,
  putMany,
  seedCatalog,
} from "./_helpers.ts";

test("#1 [P0] Double-blind privacy allowlist isolation on weaver.dashboard and weaver.myTickets", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });
  const w = await onboardWeaver(h, {
    openid: "oid_w_pr07_p1",
    phone: "13600007701",
    weaverNo: "ZJ26701",
    province: "浙江省",
    city: "杭州市",
    realName: "林芳",
    pool: "live",
    markSynced: true,
  });

  const secretExtId = "DY_PRIV_998877";
  const secretBuyerNote = "我是买家林小姐，微信号wx_secret_buyer99，手机13987654321请发顺丰";
  const secretAftersaleNote = "买家来电13987654321要求改寄地址";
  const secretRiskTag = "高危备注_PR07";

  const imp1 = await commitDouyinImport(h.db, {
    orderRows: [
      mkDyRow(secretExtId, {
        province: "浙江省",
        city: "杭州市",
        maskedName: "王*红",
        maskedPhone: "135****4455",
      }),
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0,
    nowUtcMs: T0 + 1000,
  });
  assert.equal(imp1.createdPackages, 1);

  const idx = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", secretExtId));
  assert.ok(idx);
  const pkgId = idx!.packageId;

  // Dispatch and accept so the weaver owns this package in "making" state.
  await dispatchPoolTick(h.db, { nowUtcMs: T0 + 2000 });
  await h.weaver("oid_w_pr07_p1", "weaver.respondOffer", { packageId: pkgId, decision: "accept" }, T0 + 3000);

  // Second CSV import updates address + buyerNote + doudianRiskTags while making -> triggers tkt_dy_updhold_* + pendingRiskHoldReason
  await commitDouyinImport(h.db, {
    orderRows: [
      mkDyRow(secretExtId, {
        province: "江苏省",
        city: "苏州市",
        maskedName: "王*红",
        maskedPhone: "135****4455",
        buyerNote: secretBuyerNote,
        doudianRiskTags: [secretRiskTag],
      }),
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0,
    nowUtcMs: T0 + 4000,
  });

  // Also attach aftersaleNote & buyerAntiSelfTokens on the package doc to verify full allowlist stripping.
  await patchDoc<OrderPackageDoc>(h.db, COLLECTIONS.ORDER_PACKAGES, pkgId, (cur) => ({
    ...cur,
    aftersaleState: "pending_review",
    aftersaleNote: secretAftersaleNote,
    aftersaleOrderIds: [secretExtId],
    pendingAftersaleOrderIds: [secretExtId],
    orderAftersaleMap: { [secretExtId]: "pending_review" },
    buyerAntiSelfTokens: ["as1_test_secret_token_xyz"],
  }));

  // Weaver submits their own feedback ticket (should still be visible in weaver.myTickets).
  await h.weaver("oid_w_pr07_p1", "weaver.submitTicket", {
    type: "yarn_issue",
    content: "奶白线少了一团",
  }, T0 + 5000);

  // Verify the risk-hold alert ticket is strictly owned by admin with role "admin".
  const updTicket = await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_dy_updhold_${secretExtId}`));
  assert.ok(updTicket, "expected tkt_dy_updhold_* ticket to be created");
  assert.equal(updTicket!.userId, "admin");
  assert.equal(updTicket!.role, "admin");

  // Verify weaver.dashboard and weaver.myTickets leak ZERO buyer PII or sensitive fields.
  const dash = await h.weaver("oid_w_pr07_p1", "weaver.dashboard", {}, T0 + 6000);
  const myTickets = await h.weaver("oid_w_pr07_p1", "weaver.myTickets", {}, T0 + 6000);

  const dashJson = JSON.stringify(dash);
  const ticketsJson = JSON.stringify(myTickets);

  for (const forbidden of [
    secretExtId,
    secretBuyerNote,
    "wx_secret_buyer99",
    "13987654321",
    secretAftersaleNote,
    secretRiskTag,
    "as1_test_secret_token_xyz",
    "buyerNote",
    "aftersaleNote",
    "pendingRiskHoldReason",
    "externalOrderIds",
    "doudianRiskTags",
    "buyerAntiSelfTokens",
    "aftersaleOrderIds",
    "confirmedRefundOrderIds",
    "pendingAftersaleOrderIds",
    "orderAftersaleMap",
    "mergeKey",
    "buyerUserId",
  ]) {
    assert.equal(dashJson.includes(forbidden), false, `weaver.dashboard leaked forbidden token/key: ${forbidden}`);
    assert.equal(ticketsJson.includes(forbidden), false, `weaver.myTickets leaked forbidden token/key: ${forbidden}`);
  }

  // Positive assertions: allowlisted fields remain intact for weaver UI.
  const pkgView = dash.packages.find((p: { _id: string }) => p._id === pkgId);
  assert.ok(pkgView, "weaver.dashboard should still include the weaver's package");
  assert.equal(pkgView.channel, "douyin_online");
  assert.equal(pkgView.status, "making");
  assert.equal(pkgView.buyerProvince, "江苏省");
  assert.equal(pkgView.buyerCity, "苏州市");
  assert.ok(Array.isArray(pkgView.itemsSnapshot) && pkgView.itemsSnapshot.length === 1);

  assert.equal(myTickets.length, 1, "weaver.myTickets should only return weaver's own tickets");
  assert.equal(myTickets[0].content, "奶白线少了一团");
  assert.equal(w.userId.startsWith("usr_"), true);
});

test("#27 [P0] Handwritten emergency bag code normalizes to EMG-<shortCode>-<cleanCode> and enforces uniqueness", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });
  const w1 = await onboardWeaver(h, {
    openid: "oid_w_pr07_emg1",
    phone: "13600007727",
    weaverNo: "ZJ26727",
    province: "浙江省",
    city: "杭州市",
    realName: "周阿姨",
    pool: "live",
    markSynced: true,
  });
  const w2 = await onboardWeaver(h, {
    openid: "oid_w_pr07_emg2",
    phone: "13600007728",
    weaverNo: "ZJ26728",
    province: "浙江省",
    city: "宁波市",
    realName: "吴阿姨",
    pool: "live",
    markSynced: true,
  });

  // Starter kit is still in transit ("shipped"), so weaver has no physical pre-printed BAG-001 sticker.
  await putMany(h.db, [
    [COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(w1.userId, { stage: "approved", starterKitStatus: "shipped", starterKitTrackingNo: "ZT_KIT_727" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_emg_1", { channel: "douyin_online", poolTarget: "live", assignedWeaverId: w1.userId, status: "awaiting_seal" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_emg_2", { channel: "douyin_online", poolTarget: "live", assignedWeaverId: w1.userId, status: "awaiting_seal" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_emg_3", { channel: "douyin_online", poolTarget: "live", assignedWeaverId: w1.userId, status: "awaiting_seal" })],
    [COLLECTIONS.BAG_STICKERS, mkSticker("OTHER-W2-001", w2.userId)],
  ]);

  // Handwritten BAG-001 -> normalized to EMG-ZJ26727-BAG-001 and package moves to ready_to_ship
  const seal1 = await h.weaver("oid_w_pr07_emg1", "weaver.sealAndSubmit", {
    packageId: "pkg_emg_1",
    bagStickerCode: "BAG-001",
    sealedPhotoFileId: "cloud://seal_emg_1.jpg",
  }, T0 + 1000);
  assert.equal(seal1.status, "ready_to_ship");

  const pkg1 = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_emg_1"));
  assert.equal(pkg1?.status, "ready_to_ship");
  assert.equal(pkg1?.bagQrCode, "EMG-ZJ26727-BAG-001");

  const emgStk = await h.db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId("EMG-ZJ26727-BAG-001"));
  assert.ok(emgStk, "emergency bag sticker record must be persisted");
  assert.equal(emgStk?.status, "bound");
  assert.equal(emgStk?.weaverId, w1.userId);
  assert.equal(emgStk?.boundPackageId, "pkg_emg_1");
  assert.equal(emgStk?.batchId, "EMERGENCY_HANDWRITTEN");

  // Reusing the same handwritten BAG-001 on a second package must collide and fail cleanly
  const dupErr = await h.weaverErr("oid_w_pr07_emg1", "weaver.sealAndSubmit", {
    packageId: "pkg_emg_2",
    bagStickerCode: "BAG-001",
    sealedPhotoFileId: "cloud://seal_emg_2.jpg",
  }, T0 + 2000);
  assert.notEqual(dupErr.ok, true);

  // Using another weaver's pre-printed sticker must still be rejected with 403 FORBIDDEN
  const hijackErr = await h.weaverErr("oid_w_pr07_emg1", "weaver.sealAndSubmit", {
    packageId: "pkg_emg_2",
    bagStickerCode: "OTHER-W2-001",
    sealedPhotoFileId: "cloud://seal_emg_hijack.jpg",
  }, T0 + 2500);
  assert.equal(hijackErr.code, ERROR_CODES.FORBIDDEN);

  // Invalid characters in handwritten bag code must fail validation
  const badFmtErr = await h.weaverErr("oid_w_pr07_emg1", "weaver.sealAndSubmit", {
    packageId: "pkg_emg_2",
    bagStickerCode: "BAG / 002 !!",
    sealedPhotoFileId: "cloud://seal_emg_bad.jpg",
  }, T0 + 2800);
  assert.equal(badFmtErr.code, ERROR_CODES.VALIDATION_ERROR);

  // Distinct handwritten code BAG-002 succeeds on pkg_emg_2
  const seal2 = await h.weaver("oid_w_pr07_emg1", "weaver.sealAndSubmit", {
    packageId: "pkg_emg_2",
    bagStickerCode: "BAG-002",
    sealedPhotoFileId: "cloud://seal_emg_2.jpg",
  }, T0 + 3000);
  assert.equal(seal2.status, "ready_to_ship");
  const pkg2 = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_emg_2"));
  assert.equal(pkg2?.bagQrCode, "EMG-ZJ26727-BAG-002");

  // Already-prefixed EMG-... code still works directly without double-prefixing
  const seal3 = await sealAndSubmitShipment(h.db, {
    packageId: "pkg_emg_3",
    weaverId: w1.userId,
    bagStickerCode: "EMG-ZJ26727-003",
    sealedPhotoFileId: "cloud://seal_emg_3.jpg",
    nowUtcMs: T0 + 4000,
  });
  assert.equal(seal3.status, "ready_to_ship");
  const pkg3 = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_emg_3"));
  assert.equal(pkg3?.bagQrCode, "EMG-ZJ26727-003");
  assert.ok(await h.db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, asBagStickerId(bagStickerId("EMG-ZJ26727-003"))));
});

test("#28 [P0] Cross-channel anti-self-buy / anti-relative-buy blocks MP and Douyin self/relative orders in dispatchPoolTick", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });

  // Weaver A is in Zhejiang Hangzhou with higher creditScore (would normally win same_province!).
  const wA = mkWeaver("usr_w_anti_a", {
    weaverNo: "ZJ26801",
    phone: "13800001234",
    realName: "张桂芬",
    regionCode: "jzh",
    cityQuotaKey: "浙江省-杭州市",
    pool: "live",
    doudianAddrSyncState: "synced",
    creditScore: 120,
    defaultSendAddrId: "addr_w_anti_a",
  });
  // Weaver B is in Guangdong Shenzhen (national fallback).
  const wB = mkWeaver("usr_w_anti_b", {
    weaverNo: "GD26802",
    phone: "13799998888",
    realName: "陈丽",
    regionCode: "south_central",
    cityQuotaKey: "广东省-深圳市",
    pool: "live",
    doudianAddrSyncState: "synced",
    creditScore: 100,
    defaultSendAddrId: "addr_w_anti_b",
  });
  // Relative buyer account (different userId, different phone, different name, SAME street/door address as Weaver A)
  const relBuyer: UserDoc = {
    ...mkWeaver("usr_b_rel_addr", { roles: ["buyer"], funnelStage: "none", acceptingOrders: false }),
    phone: "13911119999",
    realName: "李小明",
  };
  // Relative buyer account #2 (different address, SAME phone as Weaver A)
  const relPhoneBuyer: UserDoc = {
    ...mkWeaver("usr_b_rel_phone", { roles: ["buyer"], funnelStage: "none", acceptingOrders: false }),
    phone: "13922228888",
    realName: "赵强",
  };

  await putMany(h.db, [
    [COLLECTIONS.USERS, wA],
    [COLLECTIONS.USERS, wB],
    [COLLECTIONS.USERS, relBuyer],
    [COLLECTIONS.USERS, relPhoneBuyer],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_w_anti_a", wA._id, "weaver_send", {
      contactName: "张桂芬", contactPhone: "13800001234", province: "浙江省", city: "杭州市", district: "余杭区", detail: "文一西路188号3幢201室",
    })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_w_anti_b", wB._id, "weaver_send", {
      contactName: "陈丽", contactPhone: "13799998888", province: "广东省", city: "深圳市", district: "南山区", detail: "科技园路99号",
    })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_b_rel_addr", relBuyer._id, "buyer_recv", {
      contactName: "李小明", contactPhone: "13911119999", province: "浙江省", city: "杭州市", district: "余杭区", detail: "文一西路 188 号 3 栋 201 室",
    })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_b_rel_phone", relPhoneBuyer._id, "buyer_recv", {
      contactName: "赵强", contactPhone: "13800001234", province: "浙江省", city: "杭州市", district: "西湖区", detail: "龙井路66号",
    })],
  ]);

  // 1) MP relative-order (same address, different userId & phone)
  const ordRelAddr = await createMpBuyerOrder(h.db, {
    buyerUserId: relBuyer._id, productId: "prod_mto_01", receiverAddrId: "addr_b_rel_addr", mchId: "MCH_01", nowUtcMs: T0 + 100,
  });
  const paidRelAddr = await handleWxPaySuccessWebhook(h.db, { orderId: ordRelAddr.order._id, wxTransactionId: "wx_rel_addr", nowUtcMs: T0 + 200 });
  const pkgRelAddr = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(paidRelAddr.packageId));
  assert.ok((pkgRelAddr?.buyerAntiSelfTokens?.length ?? 0) > 0, "MP checkout must populate buyerAntiSelfTokens");
  assert.equal(JSON.stringify(pkgRelAddr?.buyerAntiSelfTokens).includes("13911119999"), false, "tokens must be hashed, never raw phone");
  assert.equal(JSON.stringify(pkgRelAddr?.buyerAntiSelfTokens).includes("文一西路"), false, "tokens must be hashed, never raw address");

  // 2) MP relative-order (same contactPhone as Weaver A, different address)
  const ordRelPhone = await createMpBuyerOrder(h.db, {
    buyerUserId: relPhoneBuyer._id, productId: "prod_mto_01", receiverAddrId: "addr_b_rel_phone", mchId: "MCH_01", nowUtcMs: T0 + 300,
  });
  const paidRelPhone = await handleWxPaySuccessWebhook(h.db, { orderId: ordRelPhone.order._id, wxTransactionId: "wx_rel_phone", nowUtcMs: T0 + 400 });

  // 3) Douyin self/relative-order (same province + city + surname + masked phone as Weaver A)
  await commitDouyinImport(h.db, {
    orderRows: [
      mkDyRow("DY_SELF_A1", { province: "浙江省", city: "杭州市", maskedName: "张**", maskedPhone: "138****1234" }),
      // 4) Unrelated buyer in same province/city (positive control -> MUST still go to Weaver A!)
      mkDyRow("DY_NORMAL_HZ", { province: "浙江省", city: "杭州市", maskedName: "王**", maskedPhone: "135****4321" }),
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0,
    nowUtcMs: T0 + 500,
  });
  const dySelfIdx = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_SELF_A1"));
  const dyNormalIdx = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_NORMAL_HZ"));
  assert.ok(dySelfIdx && dyNormalIdx);
  const pkgDySelfPre = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, dySelfIdx!.packageId);
  assert.ok((pkgDySelfPre?.buyerAntiSelfTokens?.length ?? 0) > 0, "Douyin CSV import must populate buyerAntiSelfTokens");
  assert.equal(JSON.stringify(pkgDySelfPre?.buyerAntiSelfTokens).includes("1234"), false, "Douyin anti-self tokens must be hashed");

  // Run dispatchPoolTick -> all 3 self/relative orders MUST skip Weaver A and assign to Weaver B!
  await dispatchPoolTick(h.db, { nowUtcMs: T0 + 1000, maxSimultaneousOffersPerWeaver: 5 });

  const afterRelAddr = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(paidRelAddr.packageId));
  const afterRelPhone = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(paidRelPhone.packageId));
  const afterDySelf = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, dySelfIdx!.packageId);
  const afterDyNormal = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, dyNormalIdx!.packageId);

  assert.equal(afterRelAddr?.assignedWeaverId, wB._id, "MP same-address relative order must skip Weaver A and dispatch to Weaver B");
  assert.equal(afterRelPhone?.assignedWeaverId, wB._id, "MP same-phone relative order must skip Weaver A and dispatch to Weaver B");
  assert.equal(afterDySelf?.assignedWeaverId, wB._id, "Douyin self/relative order must skip Weaver A and dispatch to Weaver B");
  assert.equal(afterDyNormal?.assignedWeaverId, wA._id, "Unrelated same-province buyer must still match Weaver A");

  // 5) Ready-stock anti-self exclusion: relative buyer cannot reserve Weaver A's ready stock
  await putMany(h.db, [[COLLECTIONS.WEAVER_STOCK, mkStock(wA._id, "TZ-SASA-01", { availableQty: 1 })]]);
  await assert.rejects(
    () => createMpBuyerOrder(h.db, {
      buyerUserId: relBuyer._id, productId: "prod_rs_01", receiverAddrId: "addr_b_rel_addr", mchId: "MCH_01", nowUtcMs: T0 + 1500,
    }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.INSUFFICIENT_STOCK,
    "relative buyer must not reserve related weaver's ready stock",
  );
});

test("#43 [P1] Return-station resale dedups resaleOrderId in EXTERNAL_ORDER_INDEX both before and after CSV import", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });
  const w = mkWeaver("usr_w_resale_1", { weaverNo: "ZJ26901", pool: "live", doudianAddrSyncState: "synced" });

  // Case 43A: completeReturnStationResale("DY_999") FIRST, then CSV import("DY_999") creates 0 duplicate packages.
  await putMany(h.db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ret_a", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_ret_a"], externalOrderIds: ["DY_ORIG_A"],
      assignedWeaverId: w._id, status: "shipped", shippedAt: T0,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_ret_a", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "ZT_RET_A" })],
  ]);
  await confirmPackageSigned(h.db, { packageId: "pkg_ret_a", signedAtMs: T0 + DAY_MS, now: T0 + DAY_MS });
  const retA = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_ret_a", adminUserId: "usr_admin", nowUtcMs: T0 + 2 * DAY_MS });
  // Original returned order ID must be rejected as its own resaleOrderId
  await assert.rejects(
    () => completeReturnStationResale(h.db, {
      refundId: retA.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_ORIG_A", resalePriceFen: 5800, nowUtcMs: T0 + 2 * DAY_MS + 1000,
    }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.VALIDATION_ERROR,
  );
  const resoldA = await completeReturnStationResale(h.db, {
    refundId: retA.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_999", resalePriceFen: 5800, nowUtcMs: T0 + 3 * DAY_MS,
  });
  assert.equal(resoldA.refund.returnStationStatus, "resold");

  const idx999 = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_999"));
  assert.ok(idx999, "completeReturnStationResale must register resaleOrderId in EXTERNAL_ORDER_INDEX");
  assert.equal(idx999?.packageId, "pkg_ret_a");

  const prev999 = await previewDouyinImport(h.db, { orderRows: [mkDyRow("DY_999")], confirmZeroRefundsToday: true });
  assert.equal(prev999.newOrderCount, 0, "preview must recognize DY_999 as already fulfilled by return station");

  const imp999 = await commitDouyinImport(h.db, {
    orderRows: [mkDyRow("DY_999")], confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 4 * DAY_MS, nowUtcMs: T0 + 4 * DAY_MS,
  });
  assert.equal(imp999.createdPackages, 0, "CSV import of DY_999 must create 0 duplicate packages");
  const allPkgs999 = await h.db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("DY_999"));
  assert.equal(allPkgs999.length, 0);

  // Case 43B: CSV pre-imports "DY_998" into confirming/waiting_dispatch BEFORE completeReturnStationResale("DY_998").
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ret_b", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_ret_b"], externalOrderIds: ["DY_ORIG_B"],
      assignedWeaverId: w._id, status: "shipped", shippedAt: T0,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_ret_b", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "ZT_RET_B" })],
  ]);
  await confirmPackageSigned(h.db, { packageId: "pkg_ret_b", signedAtMs: T0 + DAY_MS, now: T0 + DAY_MS });
  const retB = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_ret_b", adminUserId: "usr_admin", nowUtcMs: T0 + 2 * DAY_MS });

  const preImp998 = await commitDouyinImport(h.db, {
    orderRows: [mkDyRow("DY_998")], confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 5 * DAY_MS, nowUtcMs: T0 + 2 * DAY_MS + HOUR_MS,
  });
  assert.equal(preImp998.createdPackages, 1);
  const preIdx998 = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_998"));
  assert.ok(preIdx998);
  const dupPkgId = preIdx998!.packageId;

  // Now admin completes return-station resale for DY_998 -> duplicate unstarted package must be atomically closed!
  await completeReturnStationResale(h.db, {
    refundId: retB.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_998", resalePriceFen: 5800, nowUtcMs: T0 + 3 * DAY_MS,
  });

  const closedDupPkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, dupPkgId);
  assert.equal(closedDupPkg?.status, "cancelled_full", "pre-imported duplicate unstarted package for DY_998 must be atomically closed");
  const idx998After = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_998"));
  assert.equal(idx998After?.packageId, "pkg_ret_b");
  assert.equal(idx998After?.returnStationResale, true);

  // Subsequent re-import of DY_998 still creates 0 new packages
  const reImp998 = await commitDouyinImport(h.db, {
    orderRows: [mkDyRow("DY_998")], confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 5 * DAY_MS, nowUtcMs: T0 + 4 * DAY_MS,
  });
  assert.equal(reImp998.createdPackages, 0);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_ret_b")))?.status, "returned");
  assert.ok(await h.db.get(COLLECTIONS.ORDERS, asOrderId("ord_ret_b")));

  // Case 43C: Merged 2-order confirming package detaches resaleOrderId cleanly; active making package & duplicate resaleOrderId fail closed
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ret_c", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_ret_c"], externalOrderIds: ["DY_ORIG_C"],
      assignedWeaverId: w._id, status: "shipped", shippedAt: T0,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_ret_c", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "ZT_RET_C" })],
  ]);
  await confirmPackageSigned(h.db, { packageId: "pkg_ret_c", signedAtMs: T0 + DAY_MS, now: T0 + DAY_MS });
  const retC = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_ret_c", adminUserId: "usr_admin", nowUtcMs: T0 + 2 * DAY_MS });

  // Reusing DY_999 (already claimed by retA) must fail with DUPLICATE_IDEMPOTENCY_KEY
  await assert.rejects(
    () => completeReturnStationResale(h.db, {
      refundId: retC.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_999", nowUtcMs: T0 + 3 * DAY_MS,
    }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
  );

  // Merged 2-order package containing DY_997_1 and DY_997_2 under same parent
  await commitDouyinImport(h.db, {
    orderRows: [
      mkDyRow("DY_997_1", { parentExternalOrderId: "DY_P997" }),
      mkDyRow("DY_997_2", { parentExternalOrderId: "DY_P997" }),
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + 5 * DAY_MS,
    nowUtcMs: T0 + 2 * DAY_MS + HOUR_MS,
  });
  const mergedIdx = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_997_1"));
  assert.ok(mergedIdx);
  await completeReturnStationResale(h.db, {
    refundId: retC.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_997_1", nowUtcMs: T0 + 3 * DAY_MS + 1000,
  });
  const survivingMerged = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, mergedIdx!.packageId);
  assert.deepEqual(survivingMerged?.externalOrderIds, ["DY_997_2"], "merged package must detach resold order while preserving sibling");

  await putMany(h.db, [
    [COLLECTIONS.STYLES, mkStyle("TZ-PAPA-01", { name: "天真宝宝·小帕帕" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ret_d", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_ret_d"], externalOrderIds: ["DY_ORIG_D"],
      assignedWeaverId: w._id, status: "shipped", shippedAt: T0,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_ret_d", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "ZT_RET_D" })],
  ]);
  await confirmPackageSigned(h.db, { packageId: "pkg_ret_d", signedAtMs: T0 + DAY_MS, now: T0 + DAY_MS });
  const retD = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_ret_d", adminUserId: "usr_admin", nowUtcMs: T0 + 2 * DAY_MS });

  const imp358 = await commitDouyinImport(h.db, {
    orderRows: [
      mkDyRow("DY_WRONG_SKU", { skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****8801" }),
      mkDyRow("DY_WRONG_QTY", { skuCode: "TZ-SASA-01", qty: 2, paidFen: 11600, maskedPhone: "138****8802" }),
      mkDyRow("DY_M_PAPA", { parentExternalOrderId: "DY_PM_358", skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****8803" }),
      mkDyRow("DY_M_SASA2", { parentExternalOrderId: "DY_PM_358", skuCode: "TZ-SASA-01", qty: 2, paidFen: 11600, maskedPhone: "138****8803" }),
      mkDyRow("DY_M_SASA1", { parentExternalOrderId: "DY_PM_358", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, maskedPhone: "138****8803" }),
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + 5 * DAY_MS,
    nowUtcMs: T0 + 2 * DAY_MS + HOUR_MS,
  });
  assert.equal(imp358.createdPackages, 3);

  for (const badId of ["DY_WRONG_SKU", "DY_WRONG_QTY", "DY_M_PAPA", "DY_M_SASA2"] as const) {
    const idxBefore = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", badId));
    assert.ok(idxBefore, `expected pre-imported index for ${badId}`);
    await assert.rejects(
      () => completeReturnStationResale(h.db, {
        refundId: retD.refund._id, adminUserId: "usr_admin", resaleOrderId: badId, nowUtcMs: T0 + 3 * DAY_MS,
      }),
      (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.VALIDATION_ERROR,
    );
    const idxAfter = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", badId));
    assert.equal(idxAfter?.indexPurpose, "fulfillment");
    assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, idxBefore.orderId))?.status, "paid");
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idxBefore.packageId))?.status, "confirming");
    assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, retD.refund._id))?.returnStationStatus, "received_at_station");
    assert.equal(await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyReturnResaleBalance("pkg_ret_d")), null);
  }

  const merged358Idx = (await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_M_SASA1")))!;
  await completeReturnStationResale(h.db, {
    refundId: retD.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_M_SASA1", nowUtcMs: T0 + 3 * DAY_MS + 2000,
  });
  const mergedAfter358 = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, merged358Idx.packageId);
  assert.equal(mergedAfter358?.status, "confirming");
  assert.deepEqual(mergedAfter358?.externalOrderIds, ["DY_M_PAPA", "DY_M_SASA2"]);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, merged358Idx.orderId))?.status, "fulfilled");
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, retD.refund._id))?.returnStationStatus, "resold");
  assert.ok(await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyReturnResaleBalance("pkg_ret_d")));
});

test("#43 [P1] importDouyinLogisticsCsv and refund/closed-refund CSV ignore returnStationResale indices on cancelled_made packages", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });
  const w = mkWeaver("usr_w_resale_log", { weaverNo: "ZJ26902", pool: "live", doudianAddrSyncState: "synced" });

  await putMany(h.db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_canc_int_1", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_canc_int_1"], externalOrderIds: ["DY_ORIG_CANC_1"],
      assignedWeaverId: w._id, status: "cancelled_made", aftersaleState: "in_transit_intercept", shippedAt: T0,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_canc_int_1", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "SF_OLD_INTERCEPT" })],
  ]);

  const ret = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_canc_int_1", adminUserId: "usr_admin", nowUtcMs: T0 + DAY_MS });
  await completeReturnStationResale(h.db, {
    refundId: ret.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_RESALE_AFTER_CANC", resalePriceFen: 5800, nowUtcMs: T0 + 2 * DAY_MS,
  });

  // 1) Logistics CSV for resaleOrderId MUST NOT resurrect cancelled shipment, mutate aftersaleState, or leak ticket to weaver
  const logRes = await importDouyinLogisticsCsv(h.db, {
    rows: [{ externalOrderId: "DY_RESALE_AFTER_CANC", trackingNo: "SF_RESALE_NEW_999", pickedUpAtMs: T0 + 3 * DAY_MS }],
    nowUtcMs: T0 + 3 * DAY_MS,
  });
  assert.deepEqual(logRes.notFoundIds, [], "returnStationResale order should be skipped cleanly, not reported as notFound");
  assert.equal(logRes.pickupScheduledUpdated, 0);
  assert.equal(logRes.shippedUpdated, 0);
  assert.equal(logRes.signedUpdated, 0);

  const pkgAfterLog = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_canc_int_1"));
  const shipAfterLog = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_canc_int_1"));
  assert.equal(pkgAfterLog?.status, "cancelled_made");
  assert.equal(pkgAfterLog?.aftersaleState, "resolved");
  assert.equal(shipAfterLog?.status, "cancelled");
  assert.equal(shipAfterLog?.trackingNo, "SF_OLD_INTERCEPT");
  assert.equal(await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_cancelled_live_track_pkg_canc_int_1_SF_RESALE_NEW_999")), null);
  const myTickets = await h.weaver(w.weaverOpenid!, "weaver.myTickets", {}, T0 + 3 * DAY_MS + 1000);
  assert.equal(JSON.stringify(myTickets).includes("SF_RESALE_NEW_999"), false, "resale trackingNo must never leak into weaver.myTickets");

  // 2) Refund and closed-refund CSV rows on resaleOrderId MUST NOT touch original weaver's closed package
  const refCsv = await commitDouyinImport(h.db, {
    orderRows: [],
    refundRows: [mkRefundRow("DY_RESALE_AFTER_CANC", { stage: "pending_review", reason: "重售买家申请退款" })],
    closedRefundExternalIds: ["DY_RESALE_AFTER_CANC"],
    dispatchableAtMs: T0 + 4 * DAY_MS,
    nowUtcMs: T0 + 4 * DAY_MS,
  });
  assert.equal(refCsv.cancelledPreMake, 0);
  assert.equal(refCsv.cancelledInMake, 0);
  assert.equal(refCsv.pendingReviewHeld, 0);
  assert.equal(refCsv.autoUnfrozenCount, 0);
  assert.deepEqual(refCsv.needsAdminRefundExternalIds, []);
  const pkgAfterRef = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_canc_int_1"));
  assert.equal(pkgAfterRef?.aftersaleState, "resolved");
});

test("PR-11a: blind review cards redact identity across all 4 QC scenes, block bound/caller self-review, and fail closed on in-tx reviewer disable/rebind TOCTOU", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });
  const wTarget = mkWeaver("usr_w_pr11a_blind", {
    weaverNo: "ZJ26911",
    realName: "隐名织女甲",
    phone: "13611119911",
    weaverOpenid: "oid_secret_weaver_911",
    pool: "live",
    doudianAddrSyncState: "synced",
  });
  const wFunnel = mkWeaver("usr_f_pr11a_blind", {
    roles: ["buyer"],
    funnelStage: "apply_entry",
    acceptingOrders: false,
    realName: "隐名新人乙",
    phone: "13622229922",
    weaverOpenid: "oid_secret_funnel_922",
  });
  const pkgShip = mkPkg("pkg_pr11a_ship", {
    assignedWeaverId: wTarget._id,
    status: "making",
    queueSeq: 1,
    reviewMode: "required",
  });
  const pkgKept = mkPkg("pkg_pr11a_kept", {
    assignedWeaverId: wTarget._id,
    status: "making",
    queueSeq: 2,
    earlyRefundPendingAt: T0,
    aftersaleState: "pending_review",
    reviewMode: "required",
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, wTarget],
    [COLLECTIONS.USERS, wFunnel],
    [COLLECTIONS.ORDER_PACKAGES, pkgShip],
    [COLLECTIONS.ORDER_PACKAGES, pkgKept],
  ]);

  // Create reviews across all 4 QC scenes: shipment, kept-stock, funnel_portfolio, funnel_trial
  const shipSub = await submitFinishedWork(h.db, {
    packageId: pkgShip._id,
    weaverId: wTarget._id,
    photoSlots: { frontOnScaleCard: "cloud://p11a_s_f.jpg", sidePlumpness: "cloud://p11a_s_s.jpg" },
    imageHashes: ["h_p11a_s1", "h_p11a_s2"],
    nowUtcMs: T0 + 100,
  });
  await weaverResolveEarlyRefundChoice(h.db, { packageId: pkgKept._id, weaverId: wTarget._id, choice: "keep_as_stock", nowUtcMs: T0 + 200 });
  const keptSub = await submitFinishedWork(h.db, {
    packageId: pkgKept._id,
    weaverId: wTarget._id,
    photoSlots: { frontOnScaleCard: "cloud://p11a_k_f.jpg", sidePlumpness: "cloud://p11a_k_s.jpg" },
    imageHashes: ["h_p11a_k1", "h_p11a_k2"],
    nowUtcMs: T0 + 300,
  });
  await submitFunnelEntryStep1(h.db, {
    userId: wFunnel._id,
    province: "浙江省",
    city: "杭州市",
    activeRecruitRegions: ["jzh"],
    quizCorrectCount: 8,
    portfolioPhotoFileIds: ["cloud://pf1.jpg", "cloud://pf2.jpg", "cloud://pf3.jpg"],
    nowUtcMs: T0 + 400,
  });
  const fAfterEntry = (await h.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(wFunnel._id)))!;
  const portRevId = fAfterEntry.portfolioReviewId!;
  // Inject exifMeta on shipment review to verify blind card strips it
  await patchDoc<PhotoReviewDoc>(h.db, COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(shipSub.reviewId!), {
    exifMeta: { cameraOwner: "SECRET_EXIF_GPS_120E" },
  });

  const indRev = await upsertReviewerAccount(h.db, { username: "rev_pr11a_ind", displayName: "独立审员", password: "Password123!", nowUtcMs: T0 });
  const boundRev = await upsertReviewerAccount(h.db, { username: "rev_pr11a_self", displayName: "自审绑定号", password: "Password123!", boundUserId: wTarget._id, nowUtcMs: T0 });

  // 1) Blind queue & card strip weaver identity/EXIF and redact funnel targetId
  const pending = await listPendingReviewsForReviewer(h.db, { reviewerId: indRev._id, nowUtcMs: T0 + 500 });
  assert.equal(pending.pendingReviews.length, 3);
  const pendingJson = JSON.stringify(pending.pendingReviews);
  for (const secret of [wTarget._id, wFunnel._id, "隐名织女甲", "13611119911", "oid_secret_weaver_911", "SECRET_EXIF_GPS_120E", "weaverId", "exifMeta", "finalDecisionBy"]) {
    assert.equal(pendingJson.includes(secret), false, `listPending leaked: ${secret}`);
  }
  const shipCard = await getBlindReviewCardForReviewer(h.db, { reviewId: shipSub.reviewId!, reviewerId: indRev._id });
  const portCard = await getBlindReviewCardForReviewer(h.db, { reviewId: portRevId, reviewerId: indRev._id });
  assert.equal("weaverId" in shipCard, false);
  assert.equal("exifMeta" in shipCard, false);
  assert.equal("finalDecisionBy" in shipCard, false);
  assert.equal(portCard.targetId, "funnel_redacted", "funnel_portfolio targetId must be redacted");
  assert.equal(JSON.stringify(portCard).includes(wFunnel._id), false, "funnel_portfolio card must not leak applicant userId");

  // Approve portfolio -> unlock & submit funnel_trial -> verify funnel_trial targetId redaction too
  await submitReviewerDecision(h.db, { reviewId: portRevId, reviewerId: indRev._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 600 });
  await passPortfolioAndUnlockExamSample(h.db, { userId: wFunnel._id, requireApprovedPortfolio: true, nowUtcMs: T0 + 700 });
  const trialSub = await submitFunnelTrialPhotos(h.db, { userId: wFunnel._id, frontPhotoFileId: "cloud://tr_f.jpg", sidePhotoFileId: "cloud://tr_s.jpg", nowUtcMs: T0 + 800 });
  const trialCard = await getBlindReviewCardForReviewer(h.db, { reviewId: trialSub.reviewId, reviewerId: indRev._id });
  assert.equal(trialCard.targetId, "funnel_redacted", "funnel_trial targetId must be redacted");
  assert.equal(JSON.stringify(trialCard).includes(wFunnel._id), false);

  // 2) Anti-self-review blocks both boundUserId and callerWeaverUserId on shipment & kept-stock
  const selfPending = await listPendingReviewsForReviewer(h.db, { reviewerId: boundRev._id, nowUtcMs: T0 + 900 });
  assert.equal(selfPending.pendingReviews.some((r) => r._id === shipSub.reviewId || r._id === keptSub.reviewId), false);
  for (const revId of [shipSub.reviewId!, keptSub.reviewId!]) {
    await assert.rejects(
      () => submitReviewerDecision(h.db, { reviewId: revId, reviewerId: boundRev._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 1000 }),
      (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () => submitReviewerDecision(h.db, { reviewId: revId, reviewerId: indRev._id, callerWeaverUserId: wTarget._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 1000 }),
      (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.FORBIDDEN,
    );
  }

  // 3) In-tx TOCTOU protection: if reviewer is concurrently rebound to target weaver between pre-tx read and tx commit, tx rolls back completely
  let mutated = false;
  const racyDb = Object.create(h.db) as typeof h.db;
  racyDb.transaction = async <T>(fn: Parameters<typeof h.db.transaction<T>>[0]) => {
    if (!mutated) {
      mutated = true;
      await upsertReviewerAccount(h.db, { username: "rev_pr11a_ind", displayName: "独立审员", boundUserId: wTarget._id, nowUtcMs: T0 + 1100 });
    }
    return h.db.transaction(fn);
  };
  const statsBefore = (await h.db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, indRev._id))!;
  await assert.rejects(
    () => submitReviewerDecision(racyDb, { reviewId: shipSub.reviewId!, reviewerId: indRev._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 1200 }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.FORBIDDEN,
  );
  assert.equal((await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(shipSub.reviewId!)))?.status, "pending", "TOCTOU abort must roll back review status");
  assert.equal(await h.db.get<ReviewDecisionDoc>(COLLECTIONS.REVIEW_DECISIONS, reviewDecisionId(shipSub.reviewId!, indRev._id)), null, "TOCTOU abort must roll back decision insert");
  assert.equal((await h.db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, indRev._id))?.totalCount, statsBefore.totalCount, "TOCTOU abort must preserve reviewer stats");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgShip._id))?.status, "photo_review", "TOCTOU abort must leave package in photo_review");
});

function dbRunningBeforeFirstTx<TDb extends { transaction: DbAdapter["transaction"] }>(
  baseDb: TDb,
  beforeFirstTx: () => Promise<void>,
): { db: TDb; ran: () => boolean } {
  let triggered = false;
  const wrapped = Object.create(baseDb) as TDb;
  wrapped.transaction = (async <T>(fn: Parameters<DbAdapter["transaction"]>[0]) => {
    if (!triggered) {
      triggered = true;
      await beforeFirstTx();
    }
    return baseDb.transaction(fn) as Promise<T>;
  }) as TDb["transaction"];
  return { db: wrapped, ran: () => triggered };
}

test("PR-12b.1: classifyExternalOrderIndex distinguishes explicit, legacy, and conflicting/incomplete ambiguous records", () => {
  const validFulfillment: ExternalOrderIndexDoc = {
    _id: externalOrderIndexId("douyin_online", "DY_CLS_OK"), orderId: asOrderId("ord_1"), packageId: asPackageId("pkg_1"), createdAt: T0,
  };
  assert.equal(classifyExternalOrderIndex(validFulfillment).kind, "fulfillment");
  assert.equal(classifyExternalOrderIndex({ ...validFulfillment, indexPurpose: "fulfillment" }).kind, "fulfillment");
  assert.equal(classifyExternalOrderIndex({ ...validFulfillment, returnStationResale: true, resaleRefundId: asRefundId("ref_1") }).kind, "resale_dedup");
  assert.equal(classifyExternalOrderIndex({ ...validFulfillment, indexPurpose: "resale_dedup", returnStationResale: true, resaleRefundId: asRefundId("ref_1") }).kind, "resale_dedup");

  const ambiguousSamples: ExternalOrderIndexDoc[] = [
    { ...validFulfillment, returnStationResale: true },
    { ...validFulfillment, resaleRefundId: asRefundId("ref_orphan") },
    { ...validFulfillment, indexPurpose: "fulfillment", returnStationResale: true },
    { ...validFulfillment, indexPurpose: "fulfillment", resaleRefundId: asRefundId("ref_conflict") },
    { ...validFulfillment, indexPurpose: "resale_dedup", returnStationResale: false, resaleRefundId: asRefundId("ref_conflict2") },
    { ...validFulfillment, indexPurpose: "resale_dedup", returnStationResale: true },
    { ...validFulfillment, orderId: "   " as ExternalOrderIndexDoc["orderId"] },
    { ...validFulfillment, packageId: "" as ExternalOrderIndexDoc["packageId"] },
    { ...validFulfillment, returnStationResale: "true" as unknown as boolean },
    { ...validFulfillment, _id: "douyin_online:" as ExternalOrderIndexDoc["_id"] },
    { ...validFulfillment, indexPurpose: "unknown_mode" as ExternalOrderIndexDoc["indexPurpose"] },
  ];
  for (const sample of ambiguousSamples) {
    const res = classifyExternalOrderIndex(sample);
    assert.equal(res.kind, "ambiguous", `expected ambiguous for ${JSON.stringify(sample)}`);
    assert.ok(res.reason.length > 0);
  }
});

test("PR-12b.2: resale_dedup isolates lookup/refund/unfreeze/parent routing and rejects parent-order resale shadowing", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });
  const w = mkWeaver("usr_w_pr12b", { weaverNo: "ZJ26912", pool: "live", doudianAddrSyncState: "synced" });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ret_12b", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_ret_12b"], externalOrderIds: ["DY_ORIG_12B"],
      assignedWeaverId: w._id, status: "shipped", shippedAt: T0,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_ret_12b", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "ZT_12B_ORIG" })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: externalOrderIndexId("douyin_online", "DY_ORIG_12B"), orderId: asOrderId("ord_ret_12b"), packageId: asPackageId("pkg_ret_12b"),
      parentExternalOrderId: "DY_ORIG_PARENT_12B", indexPurpose: "fulfillment", createdAt: T0,
    }],
  ]);
  await confirmPackageSigned(h.db, { packageId: "pkg_ret_12b", signedAtMs: T0 + DAY_MS, now: T0 + DAY_MS });
  const ret12b = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_ret_12b", adminUserId: "usr_admin", nowUtcMs: T0 + 2 * DAY_MS });

  await assert.rejects(
    () => completeReturnStationResale(h.db, { refundId: ret12b.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_ORIG_PARENT_12B", nowUtcMs: T0 + 2 * DAY_MS + 500 }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.VALIDATION_ERROR,
  );

  await commitDouyinImport(h.db, {
    orderRows: [
      mkDyRow("DY_12B_P1_1", { parentExternalOrderId: "DY_12B_P1" }),
      mkDyRow("DY_12B_P1_2", { parentExternalOrderId: "DY_12B_P1" }),
    ],
    confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 5 * DAY_MS, nowUtcMs: T0 + 2 * DAY_MS + 1000,
  });
  const importedIdx1 = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_12B_P1_1"));
  assert.equal(importedIdx1?.indexPurpose, "fulfillment", "normal CSV import must stamp indexPurpose=fulfillment");

  await assert.rejects(
    () => completeReturnStationResale(h.db, { refundId: ret12b.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_12B_P1", nowUtcMs: T0 + 2 * DAY_MS + 2000 }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  await completeReturnStationResale(h.db, {
    refundId: ret12b.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_12B_P1_1", resalePriceFen: 5800, nowUtcMs: T0 + 3 * DAY_MS,
  });
  const resaleIdx = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_12B_P1_1"));
  assert.equal(resaleIdx?.indexPurpose, "resale_dedup");
  assert.equal(resaleIdx?.returnStationResale, true);
  assert.equal(resaleIdx?.parentExternalOrderId, undefined, "resale_dedup record must strip parentExternalOrderId");

  const cardResale = await lookupDoudianOrderFulfillmentCard(h.db, { externalOrderId: "DY_12B_P1_1" });
  const cardSibling = await lookupDoudianOrderFulfillmentCard(h.db, { externalOrderId: "DY_12B_P1_2" });
  const cardParent = await lookupDoudianOrderFulfillmentCard(h.db, { externalOrderId: "DY_12B_P1" });
  assert.equal(cardResale.found, false, "resale_dedup order must not resolve to old returned package");
  assert.equal(cardResale.resaleDedup, true);
  assert.equal(cardResale.packageId, undefined);
  assert.equal(cardSibling.found, true);
  assert.equal(cardSibling.packageId, importedIdx1!.packageId);
  assert.equal(cardParent.found, true);
  assert.equal(cardParent.matchedExternalOrderId, "DY_12B_P1_2");

  const cardMap = new Map([["DY_12B_P1_1", cardResale], ["DY_12B_P1", cardParent]]);
  assert.equal(resolveRefundFulfillmentCard(cardMap, "DY_12B_P1_1", "DY_12B_P1")?.found, false, "resale_dedup child card must not fall back to parent sibling");

  const synthUnmatched = await commitDouyinImport(h.db, {
    orderRows: [],
    refundRows: [mkRefundRow("DY_REAL_SKU_UNMATCHED", { parentExternalOrderId: "DY_12B_P1", stage: "confirmed" })],
    dispatchableAtMs: T0 + 4 * DAY_MS, nowUtcMs: T0 + 3 * DAY_MS + 1000,
  });
  assert.equal(synthUnmatched.cancelledPreMake, 0, "single unmatched child refund on synthetic parent with resold sibling must freeze, never auto-cancel surviving slot");
  assert.equal(synthUnmatched.pendingReviewHeld, 1);

  const unfreezeWithResaleSibling = await commitDouyinImport(h.db, {
    orderRows: [],
    refundRows: [mkRefundRow("DY_12B_P1_1", { parentExternalOrderId: "DY_12B_P1", stage: "confirmed" })],
    closedRefundEntries: [{ externalOrderId: "DY_12B_P1_2", parentExternalOrderId: "DY_12B_P1" }],
    dispatchableAtMs: T0 + 4 * DAY_MS, nowUtcMs: T0 + 4 * DAY_MS,
  });
  assert.equal(unfreezeWithResaleSibling.autoUnfrozenCount, 1, "resale sibling refund row must not block healthy sibling unfreeze");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, importedIdx1!.packageId))?.aftersaleState, undefined);

  await assert.rejects(
    () => h.db.transaction((tx) => rebindFulfillmentExternalOrderIndexTx(tx, { externalOrderId: "DY_12B_P1_1", packageId: importedIdx1!.packageId })),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.CAS_CONFLICT,
  );
});

test("PR-12b.3: ambiguous legacy records stay isolated, auditable, unmasked by legacy resale siblings, and fail closed on resale/return/split", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });
  const w = mkWeaver("usr_w_pr12b_amb", { weaverNo: "ZJ26913", pool: "live", doudianAddrSyncState: "synced" });
  const ambigPkg = mkPkg("pkg_ambig_12b", {
    channel: "douyin_online", poolTarget: "live", orderIds: ["ord_ambig_12b"], externalOrderIds: ["DY_AMBIG_12B"],
    assignedWeaverId: w._id, status: "ready_to_ship",
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, ambigPkg],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_ambig_12b", { fulfillMode: "douyin_online", status: "ready_to_ship" })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: externalOrderIndexId("douyin_online", "DY_AMBIG_12B"), orderId: asOrderId("ord_ambig_12b"), packageId: asPackageId("pkg_ambig_12b"),
      parentExternalOrderId: "DY_MIX_PARENT_12B", returnStationResale: true, createdAt: T0,
    }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: externalOrderIndexId("douyin_online", "DY_LEG_RES_MIX"), orderId: asOrderId("ord_ambig_12b"), packageId: asPackageId("pkg_ambig_12b"),
      parentExternalOrderId: "DY_MIX_PARENT_12B", returnStationResale: true, resaleRefundId: asRefundId("ref_leg_mix"), createdAt: T0,
    }],
  ]);

  const ambigCard = await lookupDoudianOrderFulfillmentCard(h.db, { externalOrderId: "DY_AMBIG_12B" });
  assert.equal(ambigCard.found, false);
  assert.equal(ambigCard.packageId, undefined);
  assert.ok(ambigCard.ambiguousIndexReason?.includes("resaleRefundId"));
  const mixedParentCard = await lookupDoudianOrderFulfillmentCard(h.db, { externalOrderId: "DY_MIX_PARENT_12B" });
  assert.equal(mixedParentCard.found, false);
  assert.ok(mixedParentCard.ambiguousIndexReason?.includes("resaleRefundId"), "legacy resale sibling must not mask ambiguous sibling on parent lookup");
  assert.equal(await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_ambig_ext_idx_DY_AMBIG_12B")), null, "read-only lookup must not write tickets");

  const queue = await buildDoudianDispatchQueue(h.db, { nowUtcMs: T0 + 4 * DAY_MS });
  assert.ok(queue.some((g) => g.packages.some((p) => p.packageId === "pkg_ambig_12b")));

  const ambigPrev = await previewDouyinImport(h.db, { orderRows: [mkDyRow("DY_AMBIG_12B", { trackingNo: "SF_AMBIG_NOOP" })], confirmZeroRefundsToday: true });
  assert.equal(ambigPrev.newOrderCount, 0);
  assert.equal(ambigPrev.logisticsUpdatesCount, 0);
  assert.ok(ambigPrev.skippedOrderErrors?.some((e) => e.externalOrderId === "DY_AMBIG_12B" && e.reason.includes("隔离")));

  const ambigLog = await importDouyinLogisticsCsv(h.db, {
    rows: [
      { externalOrderId: "DY_AMBIG_12B", trackingNo: "SF_AMBIG_BLOCKED", pickedUpAtMs: T0 + 4 * DAY_MS },
      { externalOrderId: "DY_MIX_PARENT_12B", trackingNo: "SF_MIX_BLOCKED", pickedUpAtMs: T0 + 4 * DAY_MS },
    ],
    nowUtcMs: T0 + 4 * DAY_MS,
  });
  assert.deepEqual(ambigLog.notFoundIds, ["DY_AMBIG_12B", "DY_MIX_PARENT_12B"]);
  assert.equal(ambigLog.shippedUpdated, 0);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_ambig_12b")))?.status, "ready_to_ship");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_ambig_12b")))?.trackingNo, undefined);
  assert.ok(await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_ambig_ext_idx_DY_AMBIG_12B")), "ambiguous index must emit inspectable critical alert ticket");

  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ret_ambig_src", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_ret_ambig_src"], externalOrderIds: ["DY_ORIG_AMBIG_SRC"],
      assignedWeaverId: w._id, status: "shipped", shippedAt: T0,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_ret_ambig_src", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "ZT_AMBIG_SRC" })],
  ]);
  await confirmPackageSigned(h.db, { packageId: "pkg_ret_ambig_src", signedAtMs: T0 + DAY_MS, now: T0 + DAY_MS });
  const retAmbigSrc = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_ret_ambig_src", adminUserId: "usr_admin", nowUtcMs: T0 + 2 * DAY_MS });
  await assert.rejects(
    () => completeReturnStationResale(h.db, { refundId: retAmbigSrc.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_AMBIG_12B", nowUtcMs: T0 + 5 * DAY_MS }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_multi_ambig", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_m_1", "ord_m_2"], externalOrderIds: ["DY_M_1", "DY_M_2"],
      aftersaleOrderIds: ["DY_AMBIG_12B"], assignedWeaverId: w._id, status: "signed", shippedAt: T0, signedAt: T0 + DAY_MS,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_multi_ambig", { fulfillMode: "douyin_online", status: "signed", trackingNo: "ZT_MULTI_AMBIG" })],
  ]);
  await assert.rejects(
    () => recordDouyinReturnAtStation(h.db, { packageId: "pkg_multi_ambig", adminUserId: "usr_admin", nowUtcMs: T0 + 5 * DAY_MS }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  await assert.rejects(
    () => confirmPendingAftersaleRefundWorkflow(h.db, {
      packageId: "pkg_ambig_12b", confirmedExternalOrderIds: ["DY_AMBIG_12B"], resolvedRealRefundIds: ["DY_REAL_AMBIG_12B"],
      now: T0 + 5 * DAY_MS, commitRefunds: async () => { throw new Error("must not call commitRefunds"); },
    }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
});

test("PR-12b.4: concurrent resale blocks refund, logistics, order-row metadata, and fresh-import TOCTOU races", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });
  const w = mkWeaver("usr_w_pr12b_conc", { weaverNo: "ZJ26914", pool: "live", doudianAddrSyncState: "synced" });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ret_c1", { channel: "douyin_online", poolTarget: "live", orderIds: ["ord_ret_c1"], externalOrderIds: ["DY_ORIG_C1"], assignedWeaverId: w._id, status: "shipped", shippedAt: T0 })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_ret_c1", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "ZT_C1" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ret_c2", { channel: "douyin_online", poolTarget: "live", orderIds: ["ord_ret_c2"], externalOrderIds: ["DY_ORIG_C2"], assignedWeaverId: w._id, status: "shipped", shippedAt: T0 })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_ret_c2", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "ZT_C2" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ret_c3", { channel: "douyin_online", poolTarget: "live", orderIds: ["ord_ret_c3"], externalOrderIds: ["DY_ORIG_C3"], assignedWeaverId: w._id, status: "shipped", shippedAt: T0 })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_ret_c3", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "ZT_C3" })],
  ]);
  for (const pid of ["pkg_ret_c1", "pkg_ret_c2", "pkg_ret_c3"]) await confirmPackageSigned(h.db, { packageId: pid, signedAtMs: T0 + DAY_MS, now: T0 + DAY_MS });
  const ret1 = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_ret_c1", adminUserId: "usr_admin", nowUtcMs: T0 + 2 * DAY_MS });
  const ret2 = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_ret_c2", adminUserId: "usr_admin", nowUtcMs: T0 + 2 * DAY_MS });
  const ret3 = await recordDouyinReturnAtStation(h.db, { packageId: "pkg_ret_c3", adminUserId: "usr_admin", nowUtcMs: T0 + 2 * DAY_MS });

  await commitDouyinImport(h.db, {
    orderRows: [mkDyRow("DY_RACE_REF"), mkDyRow("DY_RACE_LOG")],
    confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 6 * DAY_MS, nowUtcMs: T0 + 4 * DAY_MS,
  });
  const dupLogIdx = (await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_RACE_LOG")))!;
  await commitDouyinImport(h.db, {
    orderRows: [], refundRows: [mkRefundRow("DY_RACE_LOG", { stage: "confirmed" })],
    dispatchableAtMs: T0 + 6 * DAY_MS, nowUtcMs: T0 + 4 * DAY_MS + 100,
  });
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, dupLogIdx.packageId))?.status, "cancelled_full");

  const refRace = dbRunningBeforeFirstTx(h.db, async () => {
    await completeReturnStationResale(h.db, { refundId: ret1.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_RACE_REF", resalePriceFen: 5800, nowUtcMs: T0 + 5 * DAY_MS });
  });
  const refRes = await commitDouyinImport(refRace.db, {
    orderRows: [], refundRows: [mkRefundRow("DY_RACE_REF", { stage: "confirmed" })],
    dispatchableAtMs: T0 + 6 * DAY_MS, nowUtcMs: T0 + 5 * DAY_MS + 100,
  });
  assert.equal(refRace.ran(), true);
  assert.equal(refRes.cancelledPreMake, 0);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_ret_c1")))?.aftersaleState, "resolved");

  const logRace = dbRunningBeforeFirstTx(h.db, async () => {
    await completeReturnStationResale(h.db, { refundId: ret2.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_RACE_LOG", resalePriceFen: 5800, nowUtcMs: T0 + 5 * DAY_MS + 200 });
  });
  await importDouyinLogisticsCsv(logRace.db, {
    rows: [{ externalOrderId: "DY_RACE_LOG", trackingNo: "SF_RACE_BLOCKED", pickedUpAtMs: T0 + 5 * DAY_MS + 300 }],
    nowUtcMs: T0 + 5 * DAY_MS + 300,
  });
  assert.equal(logRace.ran(), true);
  assert.equal(await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(dupLogIdx.packageId)), null, "concurrent resale must prevent logisticsSync from resurrecting cancelled shipment");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, dupLogIdx.packageId))?.aftersaleState, "resolved");

  const freshRace = dbRunningBeforeFirstTx(h.db, async () => {
    await completeReturnStationResale(h.db, { refundId: ret3.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_CONC_FRESH_12B", resalePriceFen: 5800, nowUtcMs: T0 + 5 * DAY_MS + 500 });
  });
  const concImpRes = await commitDouyinImport(freshRace.db, {
    orderRows: [mkDyRow("DY_CONC_FRESH_12B")], confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 6 * DAY_MS, nowUtcMs: T0 + 5 * DAY_MS + 600,
  });
  assert.equal(freshRace.ran(), true);
  assert.equal(concImpRes.createdPackages, 0, "concurrent CSV import must skip once resale claims the dedup key");
  assert.equal((await lookupDoudianOrderFulfillmentCard(h.db, { externalOrderId: "DY_CONC_FRESH_12B" })).found, false);
});

test("PR-08b: pre-printed bag sticker duplicate claim & cross-owner address overwrite rejected, and sample webhook never mutates formal bag/shipment state", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });
  const w1 = await onboardWeaver(h, {
    openid: "oid_w_pr08b_1", phone: "13600008811", weaverNo: "ZJ26881",
    province: "浙江省", city: "杭州市", realName: "陈阿姨", pool: "live", markSynced: true,
  });
  const w2 = await onboardWeaver(h, {
    openid: "oid_w_pr08b_2", phone: "13600008812", weaverNo: "ZJ26882",
    province: "浙江省", city: "宁波市", realName: "赵阿姨", pool: "live", markSynced: true,
  });
  const w1Addr = (await h.db.findWhere<AddressDoc>(COLLECTIONS.ADDRESSES, { ownerUserId: w1.userId, type: "weaver_send" }))[0]!;
  assert.ok(w1Addr);

  const addrHijack = await h.weaverErr("oid_w_pr08b_2", "weaver.saveAddress", {
    addressId: w1Addr._id, contactName: "越权篡改", contactPhone: "13600008812",
    province: "浙江省", city: "宁波市", district: "鄞州区", detail: "企图修改他人默认地址99号", isDefault: true,
  }, T0 + 100);
  assert.equal(addrHijack.code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.db.get<AddressDoc>(COLLECTIONS.ADDRESSES, w1Addr._id))?.ownerUserId, w1.userId);

  await putMany(h.db, [
    [COLLECTIONS.BAG_STICKERS, mkSticker("PRE-W1-001", w1.userId)],
    [COLLECTIONS.BAG_STICKERS, mkSticker("PRE-W1-RACE", w1.userId)],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_bag_dup_1", { channel: "douyin_online", poolTarget: "live", assignedWeaverId: w1.userId, status: "awaiting_seal" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_bag_dup_2", { channel: "douyin_online", poolTarget: "live", assignedWeaverId: w1.userId, status: "awaiting_seal" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_bag_race_1", { channel: "douyin_online", poolTarget: "live", assignedWeaverId: w1.userId, status: "awaiting_seal" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_bag_race_2", { channel: "douyin_online", poolTarget: "live", assignedWeaverId: w1.userId, status: "awaiting_seal" })],
  ]);
  const s1 = await sealAndSubmitShipment(h.db, {
    packageId: "pkg_bag_dup_1", weaverId: w1.userId, bagStickerCode: "PRE-W1-001", sealedPhotoFileId: "cloud://s1.jpg", nowUtcMs: T0 + 200,
  });
  assert.equal(s1.status, "ready_to_ship");
  await assert.rejects(
    () => sealAndSubmitShipment(h.db, {
      packageId: "pkg_bag_dup_2", weaverId: w1.userId, bagStickerCode: "PRE-W1-001", sealedPhotoFileId: "cloud://s2.jpg", nowUtcMs: T0 + 300,
    }),
    (e: unknown) => (e as { code?: string })?.code === ERROR_CODES.FORBIDDEN,
    "re-claiming an already bound pre-printed bag sticker must be rejected with FORBIDDEN",
  );
  assert.equal((await h.db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, asBagStickerId(bagStickerId("PRE-W1-001"))))?.boundPackageId, "pkg_bag_dup_1");

  const raceResults = await Promise.allSettled([
    sealAndSubmitShipment(h.db, { packageId: "pkg_bag_race_1", weaverId: w1.userId, bagStickerCode: "PRE-W1-RACE", sealedPhotoFileId: "cloud://r1.jpg", nowUtcMs: T0 + 400 }),
    sealAndSubmitShipment(h.db, { packageId: "pkg_bag_race_2", weaverId: w1.userId, bagStickerCode: "PRE-W1-RACE", sealedPhotoFileId: "cloud://r2.jpg", nowUtcMs: T0 + 400 }),
  ]);
  assert.equal(raceResults.filter((r) => r.status === "fulfilled").length, 1, "concurrent pre-printed sticker claim must allow exactly 1 winner");
  assert.equal(raceResults.filter((r) => r.status === "rejected").length, 1);

  const candUid = asUserId("usr_pr08b_cand");
  await putMany(h.db, [
    [COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(candUid, { stage: "sample_inspect", sampleShippingMode: "auto_pickup", samplePickupTaskId: "KD_SMP_ISO_1", samplePickupOrderId: "KD_SMP_ORD_1" })],
  ]);
  const smpRes = await handleKuaidi100Webhook(h.db, {
    thirdOrderId: `${recruitFunnelId(candUid)}_sample`, taskId: "KD_SMP_ISO_1", orderId: "KD_SMP_ORD_1", state: "signed", trackingNo: "YT_ISO_1", nowUtcMs: T0 + 500,
  });
  assert.equal(smpRes.scene, "funnel_sample");
  assert.equal(smpRes.handled, true);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_bag_dup_1")))?.status, "ready_to_ship");
  assert.equal((await h.db.get<AddressDoc>(COLLECTIONS.ADDRESSES, asAddressId(w1Addr._id)))?.ownerUserId, w1.userId);
  assert.equal(w2.userId.startsWith("usr_"), true);
});

test("BP11-05 (#103): listTickets, weaver.myTickets, and buyer.myTickets exclude internal alertSeverity ops tickets while admin.listTickets retains them", async () => {
  const h = createHarness({ now: T0 });
  const w = await onboardWeaver(h, {
    openid: "oid_w_bp1105_tkt",
    phone: "13600001031",
    weaverNo: "ZJ26103",
    province: "浙江省",
    city: "杭州市",
    realName: "周织女",
    pool: "live",
    markSynced: true,
  });
  const buyerId = (await h.buyer("oid_b_bp1105_tkt", "auth.login", { phone: "13900001032" }, T0 + 100)).user._id as string;

  const wOwn = await h.weaver<{ _id: string }>("oid_w_bp1105_tkt", "weaver.submitTicket", {
    type: "yarn_issue",
    content: "线团颜色核对",
  }, T0 + 200);
  const bOwn = await h.buyer<{ _id: string }>("oid_b_bp1105_tkt", "buyer.submitTicket", {
    type: "after_sale",
    content: "包装盒压扁反馈",
  }, T0 + 300);

  await putMany(h.db, [
    [COLLECTIONS.TICKETS, {
      _id: asTicketId("tkt_alert_w_crit_103"),
      userId: w.userId,
      role: "weaver",
      type: "order_issue",
      relatedId: "funnel_103",
      content: "内部告警：kuaidi100TaskId=kd_task_secret_103w 取消失败",
      photoFileIds: [],
      status: "open",
      alertSeverity: "critical",
      version: 1,
      createdAt: T0 + 9000,
      updatedAt: T0 + 9000,
    } as TicketDoc],
    [COLLECTIONS.TICKETS, {
      _id: asTicketId("tkt_alert_w_warn_103"),
      userId: w.userId,
      role: "weaver",
      type: "order_issue",
      relatedId: "pkg_103",
      content: "内部告警：kuaidi100TaskId=kd_task_secret_103wr 已关闭",
      photoFileIds: [],
      status: "resolved",
      alertSeverity: "warn",
      version: 2,
      createdAt: T0 + 8000,
      updatedAt: T0 + 8000,
    } as TicketDoc],
    [COLLECTIONS.TICKETS, {
      _id: asTicketId("tkt_alert_b_crit_103"),
      userId: asUserId(buyerId),
      role: "buyer",
      type: "order_issue",
      relatedId: "pkg_103b",
      content: "内部告警：kuaidi100TaskId=kd_task_secret_103b 回传失败",
      photoFileIds: [],
      status: "open",
      alertSeverity: "critical",
      version: 1,
      createdAt: T0 + 9500,
      updatedAt: T0 + 9500,
    } as TicketDoc],
  ]);

  // Filtering must run before limit so newer internal alert tickets never starve user tickets.
  const wList = await h.weaver<Array<{ _id: string; content: string }>>("oid_w_bp1105_tkt", "weaver.myTickets", { limit: 1 }, T0 + 10_000);
  const bList = await h.buyer<Array<{ _id: string; content: string }>>("oid_b_bp1105_tkt", "buyer.myTickets", { limit: 1 }, T0 + 10_000);
  assert.deepEqual(wList.map((t) => t._id), [wOwn._id]);
  assert.deepEqual(bList.map((t) => t._id), [bOwn._id]);
  for (const leaked of ["kd_task_secret_103w", "kd_task_secret_103wr", "kd_task_secret_103b", "kuaidi100TaskId"]) {
    assert.equal(JSON.stringify(wList).includes(leaked), false, `weaver.myTickets leaked ${leaked}`);
    assert.equal(JSON.stringify(bList).includes(leaked), false, `buyer.myTickets leaked ${leaked}`);
  }

  // Explicit status branch in listTickets must exclude alertSeverity tickets too.
  assert.deepEqual(
    (await listTickets(h.db, { userId: w.userId, role: "weaver", status: "open" })).map((t) => t._id),
    [wOwn._id],
  );
  assert.deepEqual(
    (await listTickets(h.db, { userId: buyerId, role: "buyer", status: "open" })).map((t) => t._id),
    [bOwn._id],
  );
  assert.deepEqual(
    await listTickets(h.db, { userId: w.userId, role: "weaver", status: "resolved" }),
    [],
  );

  // Admin unfiltered queries must continue returning internal ops alert tickets.
  const adminAllIds = (await h.admin<Array<{ _id: string }>>("admin.listTickets", {}, T0 + 10_000)).map((t) => t._id);
  const adminOpenIds = (await h.admin<Array<{ _id: string }>>("admin.listTickets", { status: "open" }, T0 + 10_000)).map((t) => t._id);
  for (const id of ["tkt_alert_w_crit_103", "tkt_alert_w_warn_103", "tkt_alert_b_crit_103", wOwn._id, bOwn._id]) {
    assert.equal(adminAllIds.includes(id), true, `admin.listTickets({}) missing ${id}`);
  }
  for (const id of ["tkt_alert_w_crit_103", "tkt_alert_b_crit_103", wOwn._id, bOwn._id]) {
    assert.equal(adminOpenIds.includes(id), true, `admin.listTickets({ status: "open" }) missing ${id}`);
  }
});
