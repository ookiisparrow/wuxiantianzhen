import assert from "node:assert/strict";
import test from "node:test";
import {
  COLLECTIONS, DAY_MS, ERROR_CODES, LEDGER_ACCOUNT_CODES, MINUTE_MS, PACKAGE_STATUS_GROUPS, ZERO_FEN,
  asFen, asLedgerEntryId, asNotificationId, asPackageId, asSettlementBatchId, asTicketId, asUserId, formatCstWeekKey,
  type LedgerEntryDoc, type OrderPackageDoc, type SettlementBatchDoc, type ShipmentDoc, type SystemConfigDoc, type TicketDoc,
  type WeaverAccountDoc, type YarnClaimDoc,
} from "@wxtz/shared";
import {
  ALERT_OUTBOX_SCENE,
  DLQ_SCENE,
  alertOutboxDocId,
  cancelWeeklyYarnClaim,
  confirmSettlementBatchPaid,
  confirmYarnClaimReceived,
  createSettlementBatchAndExportBankCsv,
  encryptBankCard,
  encryptBankCardV2,
  exportSupplierCsvAndMarkDispatched,
  listOpenDeadLetters,
  paymentId,
  postLedgerEntry,
  reconcileAllWeaverAccounts,
  recordDeadLetter,
  redownloadBankPayoutCsv,
  redownloadSupplierYarnCsv,
  sendOperatorAlert,
  shipmentId,
  submitWeeklyYarnClaim,
  sweepSettleEligiblePackages,
  sweepStaleStates,
  voidSettlementBatch,
  weaverAccountId,
} from "../index.ts";
import { syncWeChatShippingInfoBestEffort } from "../services/fulfillment/sharedHelpers.ts";
import {
  TEST_BANK_KEY, createHarness, mkAddr, mkOrder, mkPayment, mkPkg, mkShipment, mkSnap, mkWeaver,
  onboardWeaver, putMany, seedCatalog,
} from "./_helpers.ts";

// 2026-12-20 12:00 CST (UTC+8) -> 202612下
const T_DEC_SECOND_HALF = Date.UTC(2026, 11, 20, 4, 0, 0);
// 2026-12-10 12:00 CST (UTC+8) -> 202612上
const T_DEC_FIRST_HALF = Date.UTC(2026, 11, 10, 4, 0, 0);

test("#44 [P1] exportBankPayoutCsv fails closed on wrong WXTZ_BANK_CRYPTO_KEY or corrupt ciphertext without creating empty paid batch, and reports decryptFailedWeavers", async () => {
  const h = createHarness({ now: T_DEC_SECOND_HALF });
  const c1 = encryptBankCardV2("6222021111222233331", TEST_BANK_KEY, "k1");
  const c2 = encryptBankCard("6222021111222233332", TEST_BANK_KEY);
  await putMany(h.db, [
    [COLLECTIONS.USERS, mkWeaver("usr_p11_w1", { realName: "林桂兰", bankName: "招商银行", bankCardEncrypted: c1.encrypted, bankCardLast4: c1.last4, weaverNo: "ZJ26101" })],
    [COLLECTIONS.USERS, mkWeaver("usr_p11_w2", { realName: "周秀英", bankName: "工商银行", bankCardEncrypted: c2.encrypted, bankCardLast4: c2.last4, weaverNo: "ZJ26102" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p11_1", { assignedWeaverId: "usr_p11_w1", status: "settled_ready", reviewMode: "skip" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_p11_1", { status: "signed", pickedUpAt: T_DEC_SECOND_HALF - 2 * DAY_MS, updatedAt: T_DEC_SECOND_HALF - DAY_MS })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p11_2", { assignedWeaverId: "usr_p11_w2", status: "settled_ready", reviewMode: "skip" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_p11_2", { status: "signed", pickedUpAt: T_DEC_SECOND_HALF - 2 * DAY_MS, updatedAt: T_DEC_SECOND_HALF - DAY_MS })],
  ]);
  for (const [wid, pid, amt] of [["usr_p11_w1", "pkg_p11_1", 2800], ["usr_p11_w2", "pkg_p11_2", 3200]] as const) {
    await postLedgerEntry(h.db, {
      _id: asLedgerEntryId(`accrue:${pid}`), eventType: "pkg_accrue", bizId: pid, memo: "accrue", createdAt: T_DEC_SECOND_HALF - DAY_MS,
      lines: [
        { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(amt), creditFen: ZERO_FEN },
        { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: wid, debitFen: ZERO_FEN, creditFen: asFen(amt) },
      ],
    });
  }

  // Case 1: Wrong WXTZ_BANK_CRYPTO_KEY fails ALL payable weavers -> MUST throw & write ZERO batches (no empty paid batch!)
  const wrongKey = "wrong-bank-crypto-secret-key-2026-min32";
  const wrongKeyErr = await h.adminErr("admin.exportBankPayoutCsv", {}, { bankCryptoSecret: wrongKey });
  assert.equal(wrongKeyErr.code, ERROR_CODES.FORBIDDEN);
  const details1 = wrongKeyErr.details as { decryptFailedWeavers?: Array<{ weaverId: string; reason: string }> } | undefined;
  assert.ok(Array.isArray(details1?.decryptFailedWeavers), "error details must expose decryptFailedWeavers");
  assert.equal(details1!.decryptFailedWeavers!.length, 2);
  assert.deepEqual(
    details1!.decryptFailedWeavers!.map((x) => x.weaverId).sort(),
    ["usr_p11_w1", "usr_p11_w2"],
  );
  const batchesAfterWrongKey = await h.db.find<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, () => true);
  assert.equal(batchesAfterWrongKey.length, 0, "wrong key must NOT write any empty payeeCount=0 paid batch");

  // Case 2: Even 1 corrupt weaver among valid weavers MUST fail closed (no partial batch silently skipping the corrupt weaver)
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_p11_corrupt", {
    realName: "孙三", bankCardEncrypted: "enc:v1:corrupted:bad:cipher", bankCardLast4: "9999", weaverNo: "ZJ26103",
  }));
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p11_corrupt", { assignedWeaverId: "usr_p11_corrupt", status: "settled_ready", reviewMode: "skip" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_p11_corrupt", { status: "signed", pickedUpAt: T_DEC_SECOND_HALF - 2 * DAY_MS, updatedAt: T_DEC_SECOND_HALF - DAY_MS })],
  ]);
  await postLedgerEntry(h.db, {
    _id: asLedgerEntryId("accrue:pkg_p11_corrupt"), eventType: "pkg_accrue", bizId: "pkg_p11_corrupt", memo: "accrue", createdAt: T_DEC_SECOND_HALF - DAY_MS,
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(2500), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: "usr_p11_corrupt", debitFen: ZERO_FEN, creditFen: asFen(2500) },
    ],
  });
  await assert.rejects(
    () => createSettlementBatchAndExportBankCsv(h.db, T_DEC_SECOND_HALF, TEST_BANK_KEY),
    (err: { code?: string; details?: { decryptFailedWeavers?: Array<{ weaverId: string }> } }) =>
      err?.code === ERROR_CODES.FORBIDDEN
      && Array.isArray(err.details?.decryptFailedWeavers)
      && err.details.decryptFailedWeavers.length === 1
      && err.details.decryptFailedWeavers[0]?.weaverId === "usr_p11_corrupt",
  );
  assert.equal((await h.db.find<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, () => true)).length, 0);
});

test("#44 [P1] exportBankPayoutCsv memo starts with ${weaverShortCode}-${periodLabel} and accurately counts return-station 2-stage packages", async () => {
  const h = createHarness({ now: T_DEC_SECOND_HALF });
  const c1 = encryptBankCardV2("6222021111222233331", TEST_BANK_KEY, "k1");
  await putMany(h.db, [
    [COLLECTIONS.USERS, mkWeaver("usr_p11_memo", {
      realName: "林桂兰", bankName: "招商银行", bankCardEncrypted: c1.encrypted, bankCardLast4: c1.last4, weaverNo: "ZJ26101", pool: "live", funnelStage: "approved",
    })],
    // 1 normal settled_ready package (2800 fen)
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p11_norm", {
      assignedWeaverId: "usr_p11_memo", status: "settled_ready", reviewMode: "skip",
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_p11_norm", { status: "signed", pickedUpAt: T_DEC_SECOND_HALF - 10 * DAY_MS, updatedAt: T_DEC_SECOND_HALF - 8 * DAY_MS })],
    // 1 douyin signed package that will enter return-station 2-stage compensation (2800 fen -> 50% advance 1400 fen)
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p11_ret", {
      channel: "douyin_online", poolTarget: "live", externalOrderIds: ["DY_P11_RET_01"],
      assignedWeaverId: "usr_p11_memo", status: "signed", reviewMode: "skip",
      itemsSnapshot: [mkSnap({ craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(500) })],
      shippedAt: T_DEC_SECOND_HALF - 3 * DAY_MS, signedAt: T_DEC_SECOND_HALF - 2 * DAY_MS, settleEligibleAt: T_DEC_SECOND_HALF + 5 * DAY_MS,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_p11_ret", { fulfillMode: "douyin_online", status: "signed", pickedUpAt: T_DEC_SECOND_HALF - 3 * DAY_MS, updatedAt: T_DEC_SECOND_HALF - 2 * DAY_MS })],
  ]);
  await postLedgerEntry(h.db, {
    _id: asLedgerEntryId("accrue:pkg_p11_norm"), eventType: "pkg_accrue", bizId: "pkg_p11_norm", memo: "accrue", createdAt: T_DEC_SECOND_HALF - DAY_MS,
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(2800), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: "usr_p11_memo", debitFen: ZERO_FEN, creditFen: asFen(2800) },
    ],
  });

  // Stage 1 return at station -> +1400 fen
  const stg1 = await h.admin<{ refund: { _id: string }; advanceFen: number }>("admin.recordDouyinReturnAtStation", {
    packageId: "pkg_p11_ret", advanceRatioBp: 5000, reason: "退回杭州退货站",
  }, T_DEC_SECOND_HALF - 10_000);
  assert.equal(stg1.advanceFen, 1400);

  // Export on Dec 20 CST -> periodLabel = 202612下, pkgCount = 2 (pkg_p11_norm + pkg_p11_ret), total = 4200 fen
  const exp1 = await h.admin<{ batchId: string; payeeCount: number; totalAmountFen: number; csvContent: string }>(
    "admin.exportBankPayoutCsv", {}, T_DEC_SECOND_HALF,
  );
  assert.equal(exp1.payeeCount, 1);
  assert.equal(exp1.totalAmountFen, 4200);
  const dataRow1 = exp1.csvContent.replace(/^\uFEFF/, "").split(/\r?\n/)[1] ?? "";
  const cols1 = dataRow1.split(",");
  assert.ok(cols1[3]?.startsWith("ZJ26101-202612下"), `memo must start with ZJ26101-202612下, got: ${cols1[3]}`);
  assert.ok(cols1[3]?.includes("共2包"), `memo must count both settled_ready and return-station package (共2包), got: ${cols1[3]}`);

  // Redownload must produce identical CSV
  const redown1 = await h.admin<{ csvContent: string }>("admin.redownloadBankPayoutCsv", { batchId: exp1.batchId }, T_DEC_SECOND_HALF + 100);
  assert.equal(redown1.csvContent, exp1.csvContent);

  // Confirm batch 1 paid, then complete stage 2 resale balance (+1400 fen) and export on Jan 10 (上)
  await h.admin("admin.confirmBankPayoutPaid", { batchId: exp1.batchId }, T_DEC_SECOND_HALF + 1000);
  await h.admin("admin.completeReturnStationResale", {
    refundId: stg1.refund._id, resaleOrderId: "DY_P11_RESALE_01", resalePriceFen: 5800,
  }, T_DEC_SECOND_HALF + 2000);

  const T_JAN_FIRST_HALF = Date.UTC(2027, 0, 10, 4, 0, 0); // 2027-01-10 12:00 CST -> 202701上
  const exp2 = await h.admin<{ batchId: string; payeeCount: number; totalAmountFen: number; csvContent: string }>(
    "admin.exportBankPayoutCsv", {}, T_JAN_FIRST_HALF,
  );
  assert.equal(exp2.payeeCount, 1);
  assert.equal(exp2.totalAmountFen, 1400);
  const cols2 = (exp2.csvContent.replace(/^\uFEFF/, "").split(/\r?\n/)[1] ?? "").split(",");
  assert.ok(cols2[3]?.startsWith("ZJ26101-202701上"), `memo must start with ZJ26101-202701上, got: ${cols2[3]}`);
  assert.ok(cols2[3]?.includes("共1包"), `stage-2 payout memo must count the return-station package (共1包), got: ${cols2[3]}`);

  // First-half Dec check as well
  const hHalf = createHarness({ now: T_DEC_FIRST_HALF });
  await putMany(hHalf.db, [
    [COLLECTIONS.USERS, mkWeaver("usr_p11_h1", { realName: "陈芳", bankCardEncrypted: c1.encrypted, bankCardLast4: c1.last4, weaverNo: "ZJ26109" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p11_h1", { assignedWeaverId: "usr_p11_h1", status: "settled_ready", reviewMode: "skip" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_p11_h1", { status: "signed", pickedUpAt: T_DEC_FIRST_HALF - 2 * DAY_MS, updatedAt: T_DEC_FIRST_HALF - DAY_MS })],
  ]);
  await postLedgerEntry(hHalf.db, {
    _id: asLedgerEntryId("accrue:pkg_p11_h1"), eventType: "pkg_accrue", bizId: "pkg_p11_h1", memo: "accrue", createdAt: T_DEC_FIRST_HALF - DAY_MS,
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(2800), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: "usr_p11_h1", debitFen: ZERO_FEN, creditFen: asFen(2800) },
    ],
  });
  const expHalf = await hHalf.admin<{ csvContent: string }>("admin.exportBankPayoutCsv", {}, T_DEC_FIRST_HALF);
  const colsHalf = (expHalf.csvContent.replace(/^\uFEFF/, "").split(/\r?\n/)[1] ?? "").split(",");
  assert.ok(colsHalf[3]?.startsWith("ZJ26109-202612上"), `Dec 10 CST memo must start with ZJ26109-202612上, got: ${colsHalf[3]}`);
});

test("#45 [P1] admin.resolveDeadLetter executes real upload_shipping_info replay, fails closed on error, and survives cron.fiveMinuteWatchdog", async () => {
  const h = createHarness({ now: T_DEC_SECOND_HALF });
  await putMany(h.db, [
    [COLLECTIONS.USERS, mkWeaver("usr_p11_ship_w", { weaverNo: "ZJ26201", pool: "mp" })],
    [COLLECTIONS.USERS, mkWeaver("usr_p11_ship_b", { buyerOpenid: "oid_b_p11_ship", roles: ["buyer"], funnelStage: "none", acceptingOrders: false })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_p11_recv", "usr_p11_ship_b", "buyer_recv")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_p11_send", "usr_p11_ship_w", "weaver_send")],
    [COLLECTIONS.ORDERS, mkOrder("ord_p11_ship", { channel: "mp_wechat", buyerUserId: "usr_p11_ship_b", status: "paid", receiverAddrId: "addr_p11_recv" })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_p11_ship", { status: "paid", wxTransactionId: "wx_tx_p11_ship_01" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p11_ship", {
      channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_p11_ship"], buyerUserId: "usr_p11_ship_b",
      assignedWeaverId: "usr_p11_ship_w", status: "shipped", shippedAt: T_DEC_SECOND_HALF - 3 * DAY_MS,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_p11_ship", {
      fulfillMode: "kuaidi100_pickup", status: "in_transit", trackingNo: "ZT778899001122", carrierCode: "zhongtong",
      senderAddrId: "addr_p11_send", receiverAddrId: "addr_p11_recv", pickedUpAt: T_DEC_SECOND_HALF - 3 * DAY_MS,
    })],
  ]);

  let shouldFailUpload = true;
  let uploadCalls = 0;
  assert.ok(h.ports.shipping, "test harness must provide shipping port");
  h.ports.shipping.uploadMiniProgramShippingInfo = async () => {
    uploadCalls++;
    if (shouldFailUpload) throw new Error("WX_SHIPPING_503_DOWNSTREAM");
    return { uploaded: true, alreadyUploaded: false };
  };

  // Exhaust 5 retries so sharedHelpers records a real upload_shipping_info DLQ
  const pkg = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_p11_ship")))!;
  for (let i = 0; i < 5; i++) {
    const curShip = (await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_p11_ship")))!;
    await syncWeChatShippingInfoBestEffort(h.db, { pkg, ship: curShip, shippingPort: h.ports.shipping, nowUtcMs: T_DEC_SECOND_HALF + i * 1000 });
  }
  const openBefore = await listOpenDeadLetters(h.db, 20);
  const shipDlq = openBefore.find((d) => d.service === "wechat_shipping" && d.operation === "upload_shipping_info" && d.targetId === "pkg_p11_ship");
  assert.ok(shipDlq, "exhausted WeChat shipping upload must create open DLQ");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_p11_ship")))?.wxShippingSyncStatus, "skipped");

  // 1) Replay fails when upstream is still down -> MUST fail closed & keep DLQ open!
  const failRes = await h.adminErr("admin.resolveDeadLetter", { id: shipDlq.id, note: "retry while down" }, T_DEC_SECOND_HALF + 10_000);
  assert.equal(failRes.code, ERROR_CODES.EXTERNAL_GATEWAY_ERROR);
  assert.equal((await listOpenDeadLetters(h.db, 20)).some((d) => d.id === shipDlq.id), true, "failed replay must NOT silently resolve DLQ");

  // 2) Upstream recovers -> admin.resolveDeadLetter replays upload, sets wxShippingSyncStatus='uploaded', resolves DLQ
  shouldFailUpload = false;
  const callsBeforeOk = uploadCalls;
  const okRes = await h.admin<{ status: string; resolutionNote?: string }>(
    "admin.resolveDeadLetter", { id: shipDlq.id, note: "retry after recovery" }, T_DEC_SECOND_HALF + 20_000,
  );
  assert.equal(okRes.status, "resolved");
  assert.ok(uploadCalls > callsBeforeOk, "resolveDeadLetter must actually invoke shippingPort.uploadMiniProgramShippingInfo");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_p11_ship")))?.wxShippingSyncStatus, "uploaded");
  assert.equal((await listOpenDeadLetters(h.db, 20)).length, 0);

  // 3) Running cron.fiveMinuteWatchdog immediately after must NOT resurrect the resolved DLQ
  await h.cron("cron.fiveMinuteWatchdog", {}, T_DEC_SECOND_HALF + 5 * MINUTE_MS);
  assert.equal((await listOpenDeadLetters(h.db, 20)).length, 0, "watchdog must not resurrect resolved upload_shipping_info DLQ");
});

test("#45 [P1] admin.resolveDeadLetter cleans/replays alertOutbox (config + notification) and survives cron.fiveMinuteWatchdog without resurrecting", async () => {
  const h = createHarness({ now: T_DEC_SECOND_HALF });
  const prevFetch = globalThis.fetch;
  const prevSimOnly = process.env.WXTZ_SIM_ONLY;
  process.env.WXTZ_SIM_ONLY = "0";

  let webhookStatus = 500;
  let webhookHits = 0;
  globalThis.fetch = (async () => {
    webhookHits++;
    return new Response(JSON.stringify({ errcode: webhookStatus === 200 ? 0 : 500, errmsg: webhookStatus === 200 ? "ok" : "boom" }), {
      status: webhookStatus,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    // Configure an active webhook URL (loopback allowed in non-prod)
    await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
      _id: "alertWebhook",
      value: { enabled: true, url: "http://127.0.0.1:19999/webhook/alert" },
      updatedAt: T_DEC_SECOND_HALF,
    });

    // Trigger both config-backed alertOutbox AND notification-backed alertOutbox failure -> DLQs
    const cfgOutboxKey = "dailyReconcileWebhook_20261220";
    const rCfg = await sendOperatorAlert({
      db: h.db, nowUtcMs: T_DEC_SECOND_HALF, dedupKey: cfgOutboxKey, outboxConfigKey: cfgOutboxKey, persistOutbox: true,
      payload: { kind: "daily_reconcile_mismatch", severity: "critical", title: "对账异常", message: "test mismatch", ts: T_DEC_SECOND_HALF },
    });
    assert.equal(rCfg.sent, false);
    assert.ok(rCfg.dlqId);

    const notifDedup = "analyticsSnapshotFail_20261220";
    const rNotif = await sendOperatorAlert({
      db: h.db, nowUtcMs: T_DEC_SECOND_HALF, dedupKey: notifDedup, persistOutbox: true,
      payload: { kind: "analytics_snapshot_failed", severity: "warn", title: "快照失败", message: "test snap fail", ts: T_DEC_SECOND_HALF },
    });
    assert.equal(rNotif.sent, false);
    assert.ok(rNotif.dlqId);

    // 1) Active webhook still failing (500) -> resolveDeadLetter MUST fail closed!
    const failCfg = await h.adminErr("admin.resolveDeadLetter", { id: rCfg.dlqId, note: "try replay" }, T_DEC_SECOND_HALF + 1000);
    assert.equal(failCfg.code, ERROR_CODES.EXTERNAL_GATEWAY_ERROR);
    assert.equal((await listOpenDeadLetters(h.db, 20)).some((d) => d.id === rCfg.dlqId), true);

    // 2) Active webhook recovers (200) -> resolveDeadLetter re-delivers config outbox & clears pending=false, sent=true
    webhookStatus = 200;
    const hitsBefore = webhookHits;
    const okCfg = await h.admin<{ status: string }>("admin.resolveDeadLetter", { id: rCfg.dlqId, note: "replay ok" }, T_DEC_SECOND_HALF + 2000);
    assert.equal(okCfg.status, "resolved");
    assert.ok(webhookHits > hitsBefore, "resolveDeadLetter must re-deliver active alertOutbox webhook");
    const notifCfgAfter = await h.db.get(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(cfgOutboxKey));
    assert.equal(notifCfgAfter?.status, "sent");
    assert.equal(notifCfgAfter?.payload?.pending, false);
    assert.equal(notifCfgAfter?.payload?.sent, true);
    assert.equal(await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, cfgOutboxKey), null, "new outbox writes must not create CONFIG docs");

    // 3) Disable webhook channel (no active webhook) -> resolveDeadLetter clears pending notification outbox so watchdog won't resurrect it!
    await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
      _id: "alertWebhook",
      value: { enabled: false, url: "" },
      updatedAt: T_DEC_SECOND_HALF + 3000,
    });
    const okNotif = await h.admin<{ status: string }>("admin.resolveDeadLetter", { id: rNotif.dlqId, note: "dismiss outbox" }, T_DEC_SECOND_HALF + 4000);
    assert.equal(okNotif.status, "resolved");
    const notifOutboxAfter = await h.db.get(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(notifDedup));
    assert.equal(notifOutboxAfter?.status, "sent", "notification outbox must be cleared out of queued status");
    assert.equal((await listOpenDeadLetters(h.db, 20)).length, 0);

    // 4) Run cron.fiveMinuteWatchdog after backoff window (even with webhook re-enabled & broken!) -> ZERO resurrection!
    webhookStatus = 500;
    await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
      _id: "alertWebhook",
      value: { enabled: true, url: "http://127.0.0.1:19999/webhook/alert" },
      updatedAt: T_DEC_SECOND_HALF + 5000,
    });
    await h.cron("cron.fiveMinuteWatchdog", {}, T_DEC_SECOND_HALF + 10 * MINUTE_MS);
    const openAfterWatchdog = await listOpenDeadLetters(h.db, 20);
    assert.equal(openAfterWatchdog.length, 0, `resolved alertOutbox DLQs must not resurrect after watchdog: ${JSON.stringify(openAfterWatchdog)}`);
    assert.equal((await h.db.find(COLLECTIONS.NOTIFICATIONS, (n) => n.scene === ALERT_OUTBOX_SCENE && n.status === "queued")).length, 0);
    assert.equal((await h.db.find(COLLECTIONS.NOTIFICATIONS, (n) => n.scene === DLQ_SCENE && n.status === "queued")).length, 0);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSimOnly === undefined) delete process.env.WXTZ_SIM_ONLY;
    else process.env.WXTZ_SIM_ONLY = prevSimOnly;
  }
});

test("#47 [P2] weaver.dashboard includes lost_compensated and compensated returned packages in WEAVER_INCOME_HISTORY, monthEarnedFen, and incomeEntries", async () => {
  assert.ok(PACKAGE_STATUS_GROUPS.WEAVER_INCOME_HISTORY.includes("lost_compensated"));
  assert.ok(PACKAGE_STATUS_GROUPS.WEAVER_INCOME_HISTORY.includes("returned"));

  const h = createHarness({ now: T_DEC_SECOND_HALF });
  await seedCatalog(h.db, { now: T_DEC_SECOND_HALF, products: true });
  const { userId: wId } = await onboardWeaver(h, {
    openid: "oid_w_p11_inc", phone: "13800114701", weaverNo: "ZJ26571", pool: "live", markSynced: true, setBankCard: true,
  });

  await putMany(h.db, [
    // Package 1: shipped -> will be lost_compensated (2800 fen)
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p11_loss", {
      channel: "douyin_online", poolTarget: "live", externalOrderIds: ["DY_P11_LOSS_1"],
      assignedWeaverId: wId, status: "shipped", reviewMode: "skip",
      itemsSnapshot: [mkSnap({ craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(500) })],
      shippedAt: T_DEC_SECOND_HALF - 3 * DAY_MS, updatedAt: T_DEC_SECOND_HALF - 3 * DAY_MS,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_p11_loss", { fulfillMode: "douyin_online", status: "in_transit", pickedUpAt: T_DEC_SECOND_HALF - 3 * DAY_MS })],
    // Package 2: signed -> will be return-station compensated (stage 1 = 1400 fen, stage 2 = 1400 fen)
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p11_ret_inc", {
      channel: "douyin_online", poolTarget: "live", externalOrderIds: ["DY_P11_RET_INC_1"],
      assignedWeaverId: wId, status: "signed", reviewMode: "skip",
      itemsSnapshot: [mkSnap({ craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(500) })],
      shippedAt: T_DEC_SECOND_HALF - 3 * DAY_MS, signedAt: T_DEC_SECOND_HALF - 2 * DAY_MS, settleEligibleAt: T_DEC_SECOND_HALF + 5 * DAY_MS,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_p11_ret_inc", { fulfillMode: "douyin_online", status: "signed", pickedUpAt: T_DEC_SECOND_HALF - 3 * DAY_MS })],
    // Package 3: uncompensated returned package (no ret_adv/ret_bal ledger) -> must NOT inflate income!
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p11_ret_uncomp", {
      channel: "douyin_online", poolTarget: "live", externalOrderIds: ["DY_P11_RET_UNCOMP_1"],
      assignedWeaverId: wId, status: "returned", reviewMode: "skip",
      itemsSnapshot: [mkSnap({ craftFeeFen: asFen(2800) })],
      updatedAt: T_DEC_SECOND_HALF - DAY_MS,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_p11_ret_uncomp", { fulfillMode: "douyin_online", status: "signed", pickedUpAt: T_DEC_SECOND_HALF - 4 * DAY_MS })],
  ]);

  await h.admin("admin.recordPackageLogisticsLoss", { packageId: "pkg_p11_loss", reason: "中转丢件" }, T_DEC_SECOND_HALF - 10_000);
  const stg1 = await h.admin<{ refund: { _id: string } }>("admin.recordDouyinReturnAtStation", {
    packageId: "pkg_p11_ret_inc", advanceRatioBp: 5000, reason: "退回平台站点",
  }, T_DEC_SECOND_HALF - 5000);

  // Stage 1: payableBalanceFen = 2800 (lost_compensated) + 1400 (return advance) = 4200
  const dash1 = await h.weaver<{
    account: { payableBalanceFen: number; monthEarnedFen: number };
    incomeEntries: Array<{ packageId: string; status: string; craftFeeFen: number }>;
  }>("oid_w_p11_inc", "weaver.dashboard", {}, T_DEC_SECOND_HALF);

  assert.equal(dash1.account.payableBalanceFen, 4200);
  assert.equal(dash1.account.monthEarnedFen, 4200, "monthEarnedFen must match payableBalanceFen for lost_compensated + stage-1 returned");
  assert.equal(dash1.incomeEntries.length, 2, "incomeEntries must include lost_compensated + compensated returned and exclude uncompensated returned");
  assert.deepEqual(
    dash1.incomeEntries.map((e) => [e.packageId, e.status, e.craftFeeFen]).sort(),
    [
      ["pkg_p11_loss", "lost_compensated", 2800],
      ["pkg_p11_ret_inc", "returned", 1400],
    ],
  );

  // Stage 2: complete resale balance (+1400) -> payableBalanceFen = 5600
  await h.admin("admin.completeReturnStationResale", {
    refundId: stg1.refund._id, resaleOrderId: "DY_P11_RESALE_INC_1", resalePriceFen: 5800,
  }, T_DEC_SECOND_HALF + 1000);

  const dash2 = await h.weaver<{
    account: { payableBalanceFen: number; monthEarnedFen: number };
    incomeEntries: Array<{ packageId: string; status: string; craftFeeFen: number }>;
  }>("oid_w_p11_inc", "weaver.dashboard", {}, T_DEC_SECOND_HALF + 2000);

  assert.equal(dash2.account.payableBalanceFen, 5600);
  assert.equal(dash2.account.monthEarnedFen, 5600, "monthEarnedFen must reflect full 2-stage return settlement + lost_compensated");
  const retEntry2 = dash2.incomeEntries.find((e) => e.packageId === "pkg_p11_ret_inc");
  assert.equal(retEntry2?.craftFeeFen, 2800);
});

test("#48 [P2] sweepStaleStates flags lost_compensated packages unsettled > 16 days with idempotent stale_lost_compensated ticket", async () => {
  const h = createHarness({ now: T_DEC_SECOND_HALF });
  const w = mkWeaver("usr_p11_sw", { weaverNo: "ZJ26581", pool: "live" });
  const pkgStale = mkPkg("pkg_p11_lost_stale", {
    assignedWeaverId: w._id, channel: "douyin_online", status: "lost_compensated",
    updatedAt: T_DEC_SECOND_HALF - 17 * DAY_MS,
  });
  const pkgFresh = mkPkg("pkg_p11_lost_fresh", {
    assignedWeaverId: w._id, channel: "douyin_online", status: "lost_compensated",
    updatedAt: T_DEC_SECOND_HALF - 10 * DAY_MS,
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, pkgStale],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgStale._id, { status: "lost_or_damaged", pickedUpAt: T_DEC_SECOND_HALF - 20 * DAY_MS })],
    [COLLECTIONS.ORDER_PACKAGES, pkgFresh],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgFresh._id, { status: "lost_or_damaged", pickedUpAt: T_DEC_SECOND_HALF - 12 * DAY_MS })],
  ]);

  const sw1 = await sweepStaleStates(h.db, T_DEC_SECOND_HALF);
  assert.equal(sw1.staleLostCompensatedAlerted, 1, "must alert lost_compensated package unsettled > 16 days");
  const tktStale = await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_watch_stale_lost_compensated_${pkgStale._id}`));
  assert.ok(tktStale, "must create idempotent stale_lost_compensated patrol ticket");
  assert.equal(tktStale.status, "open");
  assert.equal(tktStale.relatedId, pkgStale._id);
  assert.match(tktStale.content, /stale_lost_compensated|lost_compensated/);

  const tktFresh = await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_watch_stale_lost_compensated_${pkgFresh._id}`));
  assert.equal(tktFresh, null, "fresh lost_compensated package (10d <= 16d) must NOT trigger alert");

  // Idempotency: immediate re-sweep must not duplicate or re-alert
  const sw2 = await sweepStaleStates(h.db, T_DEC_SECOND_HALF + MINUTE_MS);
  assert.equal(sw2.staleLostCompensatedAlerted, 0, "immediate re-sweep must be idempotent");
});

test("PR-09b: 7d cooling & 14d half-month boundary, 5m confirm lease takeover without stale-holder release, duplicate confirm, partial bounce re-settlement, and void", async () => {
  const T_DEC_15_NOON = Date.UTC(2026, 11, 15, 4, 0, 0); // 2026-12-15 12:00 CST -> 202612上
  const T_DEC_16_NOON = Date.UTC(2026, 11, 16, 4, 0, 0); // 2026-12-16 12:00 CST -> 202612下
  const h = createHarness({ now: T_DEC_15_NOON });
  const c1 = encryptBankCardV2("6222021111222233441", TEST_BANK_KEY, "k1");
  const c2 = encryptBankCardV2("6222021111222233442", TEST_BANK_KEY, "k1");
  const signedAt = T_DEC_15_NOON - 7 * DAY_MS;

  await putMany(h.db, [
    [COLLECTIONS.USERS, mkWeaver("usr_09b_w1", { realName: "林梅", bankName: "招行", bankCardEncrypted: c1.encrypted, bankCardLast4: c1.last4, weaverNo: "ZJ26901" })],
    [COLLECTIONS.USERS, mkWeaver("usr_09b_w2", { realName: "陈兰", bankName: "工行", bankCardEncrypted: c2.encrypted, bankCardLast4: c2.last4, weaverNo: "ZJ26902" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_09b_w1", {
      assignedWeaverId: "usr_09b_w1", status: "signed", reviewMode: "skip",
      itemsSnapshot: [mkSnap({ craftFeeFen: asFen(2800), yarnPoolAccrualFen: ZERO_FEN })],
      shippedAt: signedAt - DAY_MS, signedAt, settleEligibleAt: T_DEC_15_NOON,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_09b_w1", { status: "signed", pickedUpAt: signedAt - DAY_MS, updatedAt: signedAt })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_09b_w2", {
      assignedWeaverId: "usr_09b_w2", status: "signed", reviewMode: "skip",
      itemsSnapshot: [mkSnap({ craftFeeFen: asFen(3200), yarnPoolAccrualFen: ZERO_FEN })],
      shippedAt: signedAt - DAY_MS, signedAt, settleEligibleAt: T_DEC_15_NOON,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_09b_w2", { status: "signed", pickedUpAt: signedAt - DAY_MS, updatedAt: signedAt })],
  ]);

  // 1) Exact 7-day cooling boundary: 1ms before settleEligibleAt must NOT settle; exact timestamp settles both
  const beforeCool = await sweepSettleEligiblePackages(h.db, T_DEC_15_NOON - 1);
  assert.equal(beforeCool.settledReadyCount, 0);
  const atCool = await sweepSettleEligiblePackages(h.db, T_DEC_15_NOON);
  assert.equal(atCool.settledReadyCount, 2);

  // 2) 15th CST -> 202612上; full void releases settlementBatchLock & blocks confirm/redownload; void is idempotent
  const b1 = await createSettlementBatchAndExportBankCsv(h.db, T_DEC_15_NOON, TEST_BANK_KEY);
  assert.equal(b1.payeeCount, 2);
  assert.equal(b1.totalAmountFen, asFen(6000));
  assert.ok(b1.csvContent.includes("202612上"), "Dec 15 CST must use 上 half-month label");
  await assert.rejects(() => createSettlementBatchAndExportBankCsv(h.db, T_DEC_15_NOON + 1000, TEST_BANK_KEY), (e: any) => e?.code === ERROR_CODES.CAS_CONFLICT);

  const voided1 = await voidSettlementBatch(h.db, { batchId: b1.batchId, reason: "核对银行模板重导", now: T_DEC_15_NOON + 2000 });
  assert.equal(voided1.status, "voided");
  assert.equal((await voidSettlementBatch(h.db, { batchId: b1.batchId, reason: "重复作废幂等", now: T_DEC_15_NOON + 3000 })).status, "voided");
  assert.equal((await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "settlementBatchLock"))?.activeBatchId, undefined);
  await assert.rejects(() => redownloadBankPayoutCsv(h.db, { batchId: b1.batchId, bankCryptoSecret: TEST_BANK_KEY }), (e: any) => e?.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  await assert.rejects(() => confirmSettlementBatchPaid(h.db, b1.batchId, T_DEC_15_NOON + 4000), (e: any) => e?.code === ERROR_CODES.INVALID_STATE_TRANSITION);

  // 3) 16th CST -> 202612下; redownload matches export amount & CSV byte-for-byte
  const b2 = await createSettlementBatchAndExportBankCsv(h.db, T_DEC_16_NOON, TEST_BANK_KEY);
  assert.equal(b2.totalAmountFen, asFen(6000));
  assert.ok(b2.csvContent.includes("202612下"), "Dec 16 CST must use 下 half-month label");
  const rd2 = await redownloadBankPayoutCsv(h.db, { batchId: b2.batchId, bankCryptoSecret: TEST_BANK_KEY });
  assert.equal(rd2.totalAmountFen, b2.totalAmountFen);
  assert.equal(rd2.csvContent, b2.csvContent);

  // 4) 5-minute confirm lease takeover & stale holder catch-block must NOT clear new holder's active lease
  const origTx = h.db.transaction.bind(h.db);
  let workerATxCount = 0;
  let takeoverLeaseOwner: string | undefined;
  let resumeWorkerA!: () => void;
  const workerAPaused = new Promise<void>((r) => { resumeWorkerA = r; });
  let workerAClaimed!: () => void;
  const waitWorkerAClaimed = new Promise<void>((r) => { workerAClaimed = r; });

  h.db.transaction = async (fn) => {
    workerATxCount++;
    if (workerATxCount >= 2) {
      workerAClaimed();
      await workerAPaused;
    }
    return origTx(fn);
  };
  const workerAPromise = confirmSettlementBatchPaid(h.db, b2.batchId, T_DEC_16_NOON + 1000);
  await waitWorkerAClaimed;
  // Restore real transaction for worker B and concurrent probes
  h.db.transaction = origTx;

  // Before 5 min expiry (4m59.999s): concurrent confirm and void MUST both be rejected
  await assert.rejects(
    () => confirmSettlementBatchPaid(h.db, b2.batchId, T_DEC_16_NOON + 1000 + 5 * MINUTE_MS - 1),
    (e: any) => e?.code === ERROR_CODES.CAS_CONFLICT,
  );
  await assert.rejects(
    () => voidSettlementBatch(h.db, { batchId: b2.batchId, reason: "租约期内禁作废", now: T_DEC_16_NOON + 1000 + 5 * MINUTE_MS - 1 }),
    (e: any) => e?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  // At exact 5 min expiry: worker B claims lease (with w2 bounced), pauses before Phase 2/3 while stale worker A wakes & fails
  let workerBTxCount = 0;
  let resumeWorkerB!: () => void;
  const workerBPaused = new Promise<void>((r) => { resumeWorkerB = r; });
  let workerBClaimed!: () => void;
  const waitWorkerBClaimed = new Promise<void>((r) => { workerBClaimed = r; });
  h.db.transaction = async (fn) => {
    workerBTxCount++;
    if (workerBTxCount >= 2) {
      const snap = await h.db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, b2.batchId);
      takeoverLeaseOwner = snap?.confirmLeaseOwner;
      workerBClaimed();
      await workerBPaused;
    }
    return origTx(fn);
  };
  const workerBPromise = confirmSettlementBatchPaid(h.db, b2.batchId, T_DEC_16_NOON + 1000 + 5 * MINUTE_MS, {
    failedWeaverIds: [asUserId("usr_09b_w2")],
    failReasons: { usr_09b_w2: "开户行信息有误退票" },
  });
  await waitWorkerBClaimed;
  h.db.transaction = origTx;

  // Wake stale worker A -> MUST fail with CAS_CONFLICT and MUST NOT clear worker B's active lease!
  resumeWorkerA();
  await assert.rejects(() => workerAPromise, (e: any) => e?.code === ERROR_CODES.CAS_CONFLICT);
  const midBatch = await h.db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, b2.batchId);
  assert.equal(midBatch?.status, "confirming");
  assert.ok(takeoverLeaseOwner);
  assert.equal(midBatch?.confirmLeaseOwner, takeoverLeaseOwner, "stale holder catch block must never release new holder's lease");

  // Resume worker B -> finishes Phase 2 & 3 (w1 paid, w2 failed)
  resumeWorkerB();
  const resB = await workerBPromise;
  assert.deepEqual(resB, { paidPayees: 1, failedPayees: 1, settledPackages: 1 });

  // 5) Duplicate confirm on paid batch is strict no-op; w2 obligation preserved for next batch
  const dupConfirm = await confirmSettlementBatchPaid(h.db, b2.batchId, T_DEC_16_NOON + 10 * MINUTE_MS);
  assert.deepEqual(dupConfirm, { paidPayees: 0, failedPayees: 0, settledPackages: 0 });
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_09b_w1")))?.payableBalanceFen, ZERO_FEN);
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_09b_w2")))?.payableBalanceFen, asFen(3200));
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_09b_w2")))?.status, "settled_ready");

  // 6) Next batch re-settles bounced weaver w2 cleanly with 0 ledger drift
  const b3 = await createSettlementBatchAndExportBankCsv(h.db, T_DEC_16_NOON + 15 * MINUTE_MS, TEST_BANK_KEY);
  assert.equal(b3.payeeCount, 1);
  assert.equal(b3.totalAmountFen, asFen(3200));
  const res3 = await confirmSettlementBatchPaid(h.db, b3.batchId, T_DEC_16_NOON + 16 * MINUTE_MS);
  assert.deepEqual(res3, { paidPayees: 1, failedPayees: 0, settledPackages: 1 });
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_09b_w2")))?.payableBalanceFen, ZERO_FEN);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_09b_w2")))?.status, "settled");
  assert.equal((await reconcileAllWeaverAccounts(h.db)).ok, true);
});

test("PR-09b: weekly yarn claim retry/cancel/reopen idempotency never double-debits and export/redownload stays consistent", async () => {
  const h = createHarness({ now: T_DEC_SECOND_HALF });
  await seedCatalog(h.db, { now: T_DEC_SECOND_HALF, products: false });
  const { userId: wId } = await onboardWeaver(h, {
    openid: "oid_w_09b_yarn", phone: "13800110902", weaverNo: "ZJ26909", pool: "live", markSynced: true,
  });
  const addr = (await h.db.findWhere(COLLECTIONS.ADDRESSES, { ownerUserId: wId, type: "weaver_send" }))[0]!;
  await postLedgerEntry(h.db, {
    _id: asLedgerEntryId("yarn_accrue_ship:pkg_09b_seed"),
    eventType: "yarn_accrue_ship",
    bizId: "pkg_09b_seed",
    payeeId: wId,
    memo: "seed yarn pool",
    createdAt: T_DEC_SECOND_HALF - DAY_MS,
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: asFen(5000), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: wId, debitFen: ZERO_FEN, creditFen: asFen(5000) },
    ],
  });

  // 1) Submit claim & duplicate retry -> exactly 1 debit (3 * 510 = 1530 fen)
  const claim1 = await submitWeeklyYarnClaim(h.db, {
    weaverId: wId, sendAddrId: addr._id, items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }],
    shippingFeeFen: asFen(250), skeinRedeemUnitFen: asFen(510), nowUtcMs: T_DEC_SECOND_HALF,
  });
  assert.equal(claim1.poolDebitFen, asFen(1530));
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wId)))?.yarnPoolBalanceFen, asFen(3470));

  await assert.rejects(
    () => submitWeeklyYarnClaim(h.db, {
      weaverId: wId, sendAddrId: addr._id, items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }],
      shippingFeeFen: asFen(250), skeinRedeemUnitFen: asFen(510), nowUtcMs: T_DEC_SECOND_HALF + 100,
    }),
    (e: any) => e?.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
  );
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wId)))?.yarnPoolBalanceFen, asFen(3470));

  // 2) Cancel restores full balance; repeat cancel rejected without double refund
  await cancelWeeklyYarnClaim(h.db, { claimId: claim1._id, weaverId: wId, nowUtcMs: T_DEC_SECOND_HALF + 200 });
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wId)))?.yarnPoolBalanceFen, asFen(5000));
  await assert.rejects(
    () => cancelWeeklyYarnClaim(h.db, { claimId: claim1._id, weaverId: wId, nowUtcMs: T_DEC_SECOND_HALF + 300 }),
    (e: any) => e?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wId)))?.yarnPoolBalanceFen, asFen(5000));

  // 3) Concurrent reopen after cancel -> only 1 succeeds, balance debited once (4 * 510 = 2040 fen)
  const reopenRace = await Promise.allSettled([
    submitWeeklyYarnClaim(h.db, {
      weaverId: wId, sendAddrId: addr._id, items: [{ yarnCode: "YARN-WHITE-01", qty: 4 }],
      shippingFeeFen: asFen(250), skeinRedeemUnitFen: asFen(510), nowUtcMs: T_DEC_SECOND_HALF + 400,
    }),
    submitWeeklyYarnClaim(h.db, {
      weaverId: wId, sendAddrId: addr._id, items: [{ yarnCode: "YARN-WHITE-01", qty: 4 }],
      shippingFeeFen: asFen(250), skeinRedeemUnitFen: asFen(510), nowUtcMs: T_DEC_SECOND_HALF + 400,
    }),
  ]);
  const okReopens = reopenRace.filter((r): r is PromiseFulfilledResult<YarnClaimDoc> => r.status === "fulfilled");
  assert.equal(okReopens.length, 1);
  assert.equal(okReopens[0]!.value.version, 3);
  assert.equal(okReopens[0]!.value.poolDebitFen, asFen(2040));
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wId)))?.yarnPoolBalanceFen, asFen(2960));

  // 4) Export & redownload by batchId and weekKey (before & after received) stay byte-identical and preserve claim amounts
  const weekKey = formatCstWeekKey(T_DEC_SECOND_HALF + 400);
  const exp = await exportSupplierCsvAndMarkDispatched(h.db, { weekKey, nowUtcMs: T_DEC_SECOND_HALF + 500 });
  assert.equal(exp.exportedClaimCount, 1);
  const claimDispatched = (await h.db.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, claim1._id))!;
  await assert.rejects(
    () => cancelWeeklyYarnClaim(h.db, { claimId: claim1._id, weaverId: wId, nowUtcMs: T_DEC_SECOND_HALF + 600 }),
    (e: any) => e?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  const rdByBatch = await redownloadSupplierYarnCsv(h.db, exp.exportBatchId);
  const rdByWeek = await redownloadSupplierYarnCsv(h.db, weekKey);
  assert.equal(rdByBatch.csvContent, exp.csvContent);
  assert.equal(rdByBatch.exportedClaimCount, exp.exportedClaimCount);
  assert.equal(rdByWeek.csvContent, exp.csvContent);

  await confirmYarnClaimReceived(h.db, { claimId: claim1._id, weaverId: wId, nowUtcMs: T_DEC_SECOND_HALF + 700 });
  const rdAfterRecv = await redownloadSupplierYarnCsv(h.db, exp.exportBatchId);
  assert.equal(rdAfterRecv.csvContent, exp.csvContent);
  const claimReceived = (await h.db.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, claim1._id))!;
  assert.deepEqual(
    [claimReceived.materialsCostFen, claimReceived.shippingFeeFen, claimReceived.poolDebitFen, claimReceived.totalQty],
    [claimDispatched.materialsCostFen, claimDispatched.shippingFeeFen, claimDispatched.poolDebitFen, claimDispatched.totalQty],
  );
  const yarnOutEntries = await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.eventType === "yarn_out" && e.bizId === claim1._id);
  assert.equal(yarnOutEntries.length, 2, "initial v1 + reopened v3 only (no extra retry debits)");
  assert.equal((await reconcileAllWeaverAccounts(h.db)).ok, true);
});
