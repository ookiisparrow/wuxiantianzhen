import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertRawSupplierYarnCsvMatchesAddress, validateP1YarnClaimArtifacts } from "../../acceptance/p1YarnClaimValidators.ts";
import { evaluateAllScenarios, recordRunFromDirectory } from "../../acceptance/receipt.ts";
import { makeSolidPng, sha256Hex } from "../../acceptance/redaction.ts";
import { getScenarioEvidenceContract } from "../../acceptance/stepContracts.ts";
import { computeWatchedTreeState } from "../../acceptance/treeHash.ts";
import { VALIDATOR_HASH_FILES } from "../../acceptance/types.ts";

test("P1-05 raw supplier CSV pre-redaction guard rejects middle-4 phone digit mutation and masking (#364)", () => {
  const exportBatchId = "YARN_2026W53_20270101";
  const claimId = "claim_usr_clm_2026W53";
  const rawPhone = "13819001002";
  const addrDoc = {
    _id: "addr_p105_902",
    ownerUserId: "usr_clm",
    contactName: "林婉织",
    contactPhone: rawPhone,
    province: "浙江省",
    city: "杭州市",
    district: "拱墅区",
    detail: "湖墅南路 902 号",
  };
  const mkRawBuf = (phone) =>
    Buffer.from(
      "\uFEFF" + [
        "批次号,申领单号,收件人,手机号,省份,城市,区县,详细地址,供应商标准编码,数量,备注",
        `${exportBatchId},${claimId},林婉织,${phone},浙江省,杭州市,拱墅区,湖墅南路 902 号,JZH-4P-001,2,无限天真代发·ZJ26902`,
        `${exportBatchId},${claimId},林婉织,${phone},浙江省,杭州市,拱墅区,湖墅南路 902 号,JZH-4P-002,1,无限天真代发·ZJ26902`,
      ].join("\r\n"),
      "utf8",
    );
  const validBuf = mkRawBuf(rawPhone);
  assertRawSupplierYarnCsvMatchesAddress({
    exportCsvBuf: validBuf,
    redownloadCsvBuf: Buffer.from(validBuf),
    exportBatchId,
    claimId,
    addrDoc,
    weaverNo: "ZJ26902",
    expectedRawPhone: rawPhone,
  });
  const wrongMid4 = mkRawBuf("13800001002");
  assert.throws(
    () =>
      assertRawSupplierYarnCsvMatchesAddress({
        exportCsvBuf: wrongMid4,
        redownloadCsvBuf: Buffer.from(wrongMid4),
        exportBatchId,
        claimId,
        addrDoc,
        weaverNo: "ZJ26902",
        expectedRawPhone: rawPhone,
      }),
    /raw phone mismatch/,
  );
  const maskedBoth = mkRawBuf("138****1002");
  assert.throws(
    () =>
      assertRawSupplierYarnCsvMatchesAddress({
        exportCsvBuf: maskedBoth,
        redownloadCsvBuf: Buffer.from(maskedBoth),
        exportBatchId,
        claimId,
        addrDoc,
        weaverNo: "ZJ26902",
        expectedRawPhone: rawPhone,
      }),
    /unmasked 11-digit mobile/,
  );
  const noBomRaw = validBuf.subarray(3);
  assert.throws(
    () =>
      assertRawSupplierYarnCsvMatchesAddress({
        exportCsvBuf: noBomRaw,
        redownloadCsvBuf: Buffer.from(noBomRaw),
        exportBatchId,
        claimId,
        addrDoc,
        weaverNo: "ZJ26902",
        expectedRawPhone: rawPhone,
      }),
    /UTF-8 BOM/,
  );
  const doubleBomRaw = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), validBuf]);
  assert.throws(
    () =>
      assertRawSupplierYarnCsvMatchesAddress({
        exportCsvBuf: doubleBomRaw,
        redownloadCsvBuf: Buffer.from(doubleBomRaw),
        exportBatchId,
        claimId,
        addrDoc,
        weaverNo: "ZJ26902",
        expectedRawPhone: rawPhone,
      }),
    /UTF-8 BOM/,
  );
});

test("P1-05-yarn-claim dedicated validator accepts valid 3-order bundle and rejects >=60 domain mutations", async () => {
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-accept-p105-"));
  try {
    const runId = "p105-syn-01";
    const gitHead = "cabc7cf3";
    const extCtrl = "6926125087248621581";
    const extA = "6926125087248621582";
    const extB = "6926125087248621583";
    const batchId = "batch_20270115";
    const weekKey = "2026W53";
    const nextWeekKey = "2027W01";
    const claimId = `claim_usr_clm_${weekKey}`;
    const exportBatchId = `YARN_${weekKey}_20270101`;
    const sendAddrId = "addr_p105_902";
    const baseMs = Date.UTC(2027, 0, 1, 2, 0, 0);
    const pickup1Ms = baseMs + 20_000;
    const pickup2Ms = baseMs + 60_000;
    const claimMs = pickup2Ms + 10_000;
    const exportMs = claimMs + 60_000;
    const receivedMs = exportMs + 3_600_000;
    const signMs = receivedMs + 3_600_000;
    const reconcileMs = signMs + 360_000;
    const d7Ms = signMs + 7 * 86_400_000 + 15_000;
    const batchCreatedAt = baseMs + 14 * 86_400_000;
    const reconciledAt = batchCreatedAt + 60_000;
    const batchPaidAt = reconciledAt + 60_000;

    const specs = [
      { key: "control", ext: extCtrl, ord: "ord_c", pkg: "pkg_c", w: "usr_c", rev: "rev_c", bag: "BAG-C1", trk: "YD501", f: "cloud://u/cf.png", s: "cloud://u/cs.png", h1: "h_cf", h2: "h_cs" },
      { key: "claimBatchA", ext: extA, ord: "ord_a", pkg: "pkg_a", w: "usr_clm", rev: "rev_a", bag: "BAG-A1", trk: "YD502", f: "cloud://u/af.png", s: "cloud://u/as.png", h1: "h_af", h2: "h_as" },
      { key: "claimBatchB", ext: extB, ord: "ord_b", pkg: "pkg_b", w: "usr_clm", rev: "rev_b", bag: "BAG-B1", trk: "YD503", f: "cloud://u/bf.png", s: "cloud://u/bs.png", h1: "h_bf", h2: "h_bs" },
    ];

    const claimItems = [
      { yarnCode: "YARN-WHITE-01", supplierSkuCode: "JZH-4P-001", qty: 2, unitWeightG: 50, unitCostFen: 400 },
      { yarnCode: "YARN-PINK-02", supplierSkuCode: "JZH-4P-002", qty: 1, unitWeightG: 50, unitCostFen: 420 },
    ];

    const makeYarnOut = () => ({
      _id: `yarn_out:${claimId}`,
      eventType: "yarn_out",
      bizId: claimId,
      payeeId: "usr_clm",
      createdAt: claimMs,
      lines: [
        { accountCode: "LIAB_YARN_POOL", debitFen: 1530, creditFen: 0, subAccountId: "usr_clm" },
        { accountCode: "LIAB_SUPPLIER_PAYABLE", debitFen: 0, creditFen: 1470 },
        { accountCode: "EXP_MATERIAL_COST", debitFen: 0, creditFen: 60 },
      ],
    });

    const makeBaseClaim = (status, version, extra = {}) => ({
      _id: claimId,
      weaverId: "usr_clm",
      weekKey,
      sendAddrId,
      items: structuredClone(claimItems),
      totalQty: 3,
      materialsCostFen: 1220,
      shippingFeeFen: 250,
      poolDebitFen: 1530,
      status,
      version,
      createdAt: claimMs,
      ...extra,
    });

    const baseAccSeed = { _id: "acc_usr_w_live_01", userId: "usr_w_live_01", payableBalanceFen: 6000, yarnPoolBalanceFen: 0, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: baseMs };
    const seedAccrue = {
      _id: "accrue:pkg_seed",
      eventType: "pkg_accrue",
      bizId: "pkg_seed",
      createdAt: baseMs,
      lines: [
        { accountCode: "EXP_CRAFT_COST", debitFen: 6000, creditFen: 0 },
        { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 6000, subAccountId: "usr_w_live_01" },
      ],
    };
    const ctrlYarn = { _id: "accrue_yarn:pkg_c", eventType: "yarn_accrue_ship", bizId: "pkg_c", payeeId: "usr_c", createdAt: pickup1Ms, lines: [{ accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: "usr_c" }] };
    const ctrlShip = { _id: "ship_fee:pkg_c", eventType: "ship_fee", bizId: "pkg_c", createdAt: baseMs + 1000, lines: [{ accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 }, { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 }] };
    const aYarn = { _id: "accrue_yarn:pkg_a", eventType: "yarn_accrue_ship", bizId: "pkg_a", payeeId: "usr_clm", createdAt: pickup1Ms, lines: [{ accountCode: "EXP_MATERIAL_COST", debitFen: 1200, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 1200, subAccountId: "usr_clm" }] };
    const aShip = { _id: "ship_fee:pkg_a", eventType: "ship_fee", bizId: "pkg_a", createdAt: baseMs + 1100, lines: [{ accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 }, { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 }] };
    const bYarn = { _id: "accrue_yarn:pkg_b", eventType: "yarn_accrue_ship", bizId: "pkg_b", payeeId: "usr_clm", createdAt: pickup2Ms, lines: [{ accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: "usr_clm" }] };
    const bShip = { _id: "ship_fee:pkg_b", eventType: "ship_fee", bizId: "pkg_b", createdAt: baseMs + 1200, lines: [{ accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 }, { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 }] };
    const ctrlAccrue = { _id: "accrue:pkg_c", eventType: "pkg_accrue", bizId: "pkg_c", payeeId: "usr_c", createdAt: d7Ms, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_c" }] };
    const aAccrue = { _id: "accrue:pkg_a", eventType: "pkg_accrue", bizId: "pkg_a", payeeId: "usr_clm", createdAt: d7Ms, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 8400, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 8400, subAccountId: "usr_clm" }] };
    const bAccrue = { _id: "accrue:pkg_b", eventType: "pkg_accrue", bizId: "pkg_b", payeeId: "usr_clm", createdAt: d7Ms, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_clm" }] };
    const ctrlPay = { _id: `payout:${batchId}:usr_c`, eventType: "payout", bizId: batchId, settlementBatchId: batchId, payeeId: "usr_c", createdAt: batchPaidAt, lines: [{ accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 2800, creditFen: 0, subAccountId: "usr_c" }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 2800 }] };
    const clmPay = { _id: `payout:${batchId}:usr_clm`, eventType: "payout", bizId: batchId, settlementBatchId: batchId, payeeId: "usr_clm", createdAt: batchPaidAt, lines: [{ accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 11200, creditFen: 0, subAccountId: "usr_clm" }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 11200 }] };

    const makeBaseDoctor = () => ({
      runId,
      gitHead,
      strictAuth: true,
      allowedOrderIds: [extCtrl, extA, extB],
    });

    const makeBaseOrders = (status = "paid") => [
      { _id: "ord_c", externalOrderId: extCtrl, qty: 1, totalPaidFen: 5800, status },
      { _id: "ord_a", externalOrderId: extA, qty: 3, totalPaidFen: 17400, status },
      { _id: "ord_b", externalOrderId: extB, qty: 1, totalPaidFen: 5800, status },
    ];
    const makeBaseExtIndex = () =>
      specs.map((s) => ({
        _id: `douyin_online:${s.ext}`,
        orderId: s.ord,
        packageId: s.pkg,
      }));
    const makeBaseOffers = () =>
      specs.map((s) => ({ _id: `off_${s.pkg}`, packageId: s.pkg, attemptNo: 1, weaverId: s.w, status: "accepted" }));
    const makeBaseStickers = (includeB) =>
      specs
        .filter((s) => includeB || s.key !== "claimBatchB")
        .map((s) => ({ _id: `bs_${s.bag}`, code: s.bag, weaverId: s.w, status: "bound", boundPackageId: s.pkg }));
    const makeBasePkg = (s, extra = {}) => ({
      _id: s.pkg,
      orderIds: [s.ord],
      externalOrderIds: [s.ext],
      itemsSnapshot: [{ skuCode: "TZ-SASA-01", qty: s.key === "claimBatchA" ? 3 : 1 }],
      assignedWeaverId: s.w,
      ...extra,
    });
    const makeBaseShip = (s, status, extra = {}) => ({
      _id: `ship_${s.pkg}`,
      packageId: s.pkg,
      trackingNo: s.trk,
      status,
      labelVerifiedAt: baseMs + 900,
      pickedUpAt: s.key === "claimBatchB" ? pickup2Ms : pickup1Ms,
      shippingCostFen: 350,
      ...extra,
    });

    const makeBaseStep05 = () => ({
      runId,
      gitHead,
      collections: {
        config: [],
        orders: makeBaseOrders(),
        orderPackages: [
          makeBasePkg(specs[0], { status: "shipped" }),
          makeBasePkg(specs[1], { status: "shipped" }),
          makeBasePkg(specs[2], { status: "making" }),
        ],
        externalOrderIndex: makeBaseExtIndex(),
        dispatchOffers: makeBaseOffers(),
        bagStickers: makeBaseStickers(false),
        shipments: [
          makeBaseShip(specs[0], "in_transit"),
          makeBaseShip(specs[1], "in_transit"),
        ],
        users: [{ _id: "usr_clm", weaverNo: "ZJ26902", savedYarnDraft: { "YARN-WHITE-01": 2 } }],
        weaverAccounts: [
          baseAccSeed,
          { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 0, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: pickup1Ms },
          { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 0, yarnPoolBalanceFen: 1200, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: pickup1Ms },
        ],
        yarnClaims: [],
        ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip],
      },
    });

    const makeBaseStep06 = () => ({
      runId,
      gitHead,
      collections: {
        config: [],
        orders: makeBaseOrders(),
        orderPackages: specs.map((s) => makeBasePkg(s, { status: "shipped" })),
        externalOrderIndex: makeBaseExtIndex(),
        dispatchOffers: makeBaseOffers(),
        bagStickers: makeBaseStickers(true),
        shipments: specs.map((s) => makeBaseShip(s, "in_transit")),
        users: [{ _id: "usr_clm", weaverNo: "ZJ26902", savedYarnDraft: {} }],
        weaverAccounts: [
          baseAccSeed,
          { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 0, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: pickup1Ms },
          { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 0, yarnPoolBalanceFen: 70, depositFen: 0, prepaidYarnBalanceFen: 0, version: 2, updatedAt: claimMs },
        ],
        yarnClaims: [makeBaseClaim("confirmed", 1)],
        ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, makeYarnOut()],
      },
    });

    const makeManifestDoc = (override = {}) => ({
      _id: `yarnExport_${exportBatchId}`,
      kind: "yarn_export_manifest",
      exportBatchId,
      weekKey,
      claimIds: [claimId],
      skippedMissingAddressClaimIds: [],
      createdAt: exportMs,
      value: { exportBatchId, weekKey, claimIds: [claimId], skippedMissingAddressClaimIds: [], createdAt: exportMs, ...override },
      ...override,
    });

    const makeBaseAddr = () => ({
      _id: sendAddrId, ownerUserId: "usr_clm", type: "weaver_send", contactName: "林婉织", contactPhone: "138****1002",
      province: "浙江省", city: "杭州市", district: "拱墅区", detail: "湖墅南路 902 号",
    });

    const makeBaseStep07 = () => ({
      runId,
      gitHead,
      collections: {
        config: [makeManifestDoc()],
        orders: makeBaseOrders(),
        orderPackages: specs.map((s) => makeBasePkg(s, { status: "shipped" })),
        externalOrderIndex: makeBaseExtIndex(),
        dispatchOffers: makeBaseOffers(),
        bagStickers: makeBaseStickers(true),
        shipments: specs.map((s) => makeBaseShip(s, "in_transit")),
        users: [{ _id: "usr_clm", weaverNo: "ZJ26902", savedYarnDraft: {} }],
        addresses: [makeBaseAddr()],
        weaverAccounts: [
          baseAccSeed,
          { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 0, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: pickup1Ms },
          { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 0, yarnPoolBalanceFen: 70, depositFen: 0, prepaidYarnBalanceFen: 0, version: 2, updatedAt: claimMs },
        ],
        yarnClaims: [makeBaseClaim("dispatched", 2, { exportBatchId })],
        ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, makeYarnOut()],
        auditLog: [
          { _id: "a_exp", action: "exportSupplierYarnCsv", targetId: exportBatchId, summary: "导出江浙沪主供应商线材单 1 笔并标为 dispatched", createdAt: exportMs },
          { _id: "a_red", action: "redownloadSupplierYarnCsv", targetId: exportBatchId, summary: `重新下载线材供应商批次 ${exportBatchId} CSV（1 笔）`, createdAt: exportMs + 1000 },
          { _id: "a_exp_0", action: "exportSupplierYarnCsv", targetId: `${exportBatchId}_2`, summary: "导出江浙沪主供应商线材单 0 笔并标为 dispatched", createdAt: exportMs + 2000 },
        ],
      },
    });

    const makeBaseStep08 = () => ({
      runId,
      gitHead,
      collections: {
        config: [makeManifestDoc()],
        orders: makeBaseOrders(),
        orderPackages: specs.map((s) => makeBasePkg(s, { status: "shipped" })),
        externalOrderIndex: makeBaseExtIndex(),
        dispatchOffers: makeBaseOffers(),
        bagStickers: makeBaseStickers(true),
        shipments: specs.map((s) => makeBaseShip(s, "in_transit")),
        weaverAccounts: [
          baseAccSeed,
          { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 0, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: pickup1Ms },
          { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 0, yarnPoolBalanceFen: 70, depositFen: 0, prepaidYarnBalanceFen: 0, version: 2, updatedAt: claimMs },
        ],
        yarnClaims: [makeBaseClaim("received", 3, { exportBatchId, receivedConfirmedAt: receivedMs })],
        ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, makeYarnOut()],
        auditLog: [...makeBaseStep07().collections.auditLog],
      },
    });

    const makeBaseStep09 = () => ({
      runId,
      gitHead,
      collections: {
        config: [makeManifestDoc()],
        orders: makeBaseOrders(),
        orderPackages: specs.map((s) => makeBasePkg(s, { status: "shipped" })),
        externalOrderIndex: makeBaseExtIndex(),
        dispatchOffers: makeBaseOffers(),
        bagStickers: makeBaseStickers(true),
        shipments: specs.map((s) => makeBaseShip(s, "in_transit")),
        weaverAccounts: makeBaseStep08().collections.weaverAccounts,
        yarnClaims: makeBaseStep08().collections.yarnClaims,
        ledgerEntries: makeBaseStep08().collections.ledgerEntries,
        auditLog: [
          ...makeBaseStep07().collections.auditLog,
          { _id: "aud_0", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 0 单", createdAt: receivedMs + 1000 },
        ],
      },
    });

    const makeBaseStep10 = () => ({
      runId,
      gitHead,
      collections: {
        config: [makeManifestDoc()],
        orders: makeBaseOrders("fulfilled"),
        orderPackages: specs.map((s) => makeBasePkg(s, { status: "settled_ready", signedAt: signMs, settleEligibleAt: signMs + 7 * 86_400_000 })),
        externalOrderIndex: makeBaseExtIndex(),
        dispatchOffers: makeBaseOffers(),
        bagStickers: makeBaseStickers(true),
        shipments: specs.map((s) => makeBaseShip(s, "signed")),
        weaverAccounts: [
          baseAccSeed,
          { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 2800, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 2, updatedAt: d7Ms },
          { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 11200, yarnPoolBalanceFen: 70, depositFen: 0, prepaidYarnBalanceFen: 0, version: 3, updatedAt: d7Ms },
        ],
        yarnClaims: [makeBaseClaim("received", 3, { exportBatchId, receivedConfirmedAt: receivedMs })],
        ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, makeYarnOut(), ctrlAccrue, aAccrue, bAccrue],
        auditLog: [
          ...makeBaseStep09().collections.auditLog,
          { _id: "aud_1", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 3 单", createdAt: reconcileMs },
          { _id: "aud_f4_1", action: "upsertYarn", targetId: "PACK-F4-PROBE", summary: "维护线材/辅料目录 PACK-F4-PROBE", createdAt: d7Ms + 15_000 },
        ],
      },
    });

    const makeBaseFinal = () => ({
      runId,
      gitHead,
      collections: {
        config: [makeManifestDoc()],
        orders: [
          { _id: "ord_c", externalOrderId: extCtrl, qty: 1, totalPaidFen: 5800, status: "fulfilled" },
          { _id: "ord_a", externalOrderId: extA, qty: 3, totalPaidFen: 17400, status: "fulfilled" },
          { _id: "ord_b", externalOrderId: extB, qty: 1, totalPaidFen: 5800, status: "fulfilled" },
        ],
        orderPackages: [
          { _id: "pkg_seed", status: "settled_ready", assignedWeaverId: "usr_w_live_01" },
          ...specs.map((s) => ({
            _id: s.pkg,
            orderIds: [s.ord],
            externalOrderIds: [s.ext],
            itemsSnapshot: [{ skuCode: "TZ-SASA-01", qty: s.key === "claimBatchA" ? 3 : 1 }],
            status: "settled",
            assignedWeaverId: s.w,
            signedAt: signMs,
            settleEligibleAt: signMs + 7 * 86_400_000,
            settledBatchId: batchId,
          })),
        ],
        externalOrderIndex: specs.map((s) => ({
          _id: `douyin_online:${s.ext}`,
          orderId: s.ord,
          packageId: s.pkg,
        })),
        shipments: specs.map((s) => ({
          _id: `ship_${s.pkg}`,
          packageId: s.pkg,
          trackingNo: s.trk,
          status: "signed",
          labelVerifiedAt: baseMs + 900,
          pickedUpAt: s.key === "claimBatchB" ? pickup2Ms : pickup1Ms,
          shippingCostFen: 350,
        })),
        bagStickers: specs.map((s) => ({ _id: `bs_${s.bag}`, code: s.bag, weaverId: s.w, status: "bound", boundPackageId: s.pkg })),
        photoReviews: specs.map((s) => ({ _id: s.rev, targetId: s.pkg, status: "approved", finalDecisionBy: "revacc_rev_01", photoSlots: { frontOnScaleCard: s.f, sidePlumpness: s.s }, imageHashes: [s.h1, s.h2] })),
        reviewDecisions: specs.map((s) => ({ _id: `dec_${s.rev}`, reviewId: s.rev, reviewerId: "revacc_rev_01", verdict: "pass" })),
        dispatchOffers: specs.map((s) => ({ _id: `off_${s.pkg}`, packageId: s.pkg, attemptNo: 1, weaverId: s.w, status: "accepted" })),
        users: [
          { _id: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", bankCardLast4: "8821" },
          { _id: "usr_c", weaverNo: "ZJ26901", realName: "陈清织", bankCardLast4: "7761" },
          { _id: "usr_clm", weaverNo: "ZJ26902", realName: "林婉织", bankCardLast4: "7762", savedYarnDraft: {} },
        ],
        addresses: [makeBaseAddr()],
        weaverAccounts: [
          baseAccSeed,
          { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 0, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 3, updatedAt: batchPaidAt },
          { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 0, yarnPoolBalanceFen: 70, depositFen: 0, prepaidYarnBalanceFen: 0, version: 4, updatedAt: batchPaidAt },
        ],
        yarnClaims: [makeBaseClaim("received", 3, { exportBatchId, receivedConfirmedAt: receivedMs })],
        settlementBatches: [{
          _id: batchId, status: "paid", createdAt: batchCreatedAt, paidAt: batchPaidAt, totalAmountFen: 20000,
          items: [
            { weaverId: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", amountFen: 6000, packageIds: ["pkg_seed"], status: "failed" },
            { weaverId: "usr_c", weaverNo: "ZJ26901", realName: "陈清织", amountFen: 2800, packageIds: ["pkg_c"], status: "paid", paidAt: batchPaidAt },
            { weaverId: "usr_clm", weaverNo: "ZJ26902", realName: "林婉织", amountFen: 11200, packageIds: ["pkg_a", "pkg_b"], status: "paid", paidAt: batchPaidAt },
          ],
        }],
        ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, makeYarnOut(), ctrlAccrue, aAccrue, bAccrue, ctrlPay, clmPay],
        auditLog: [
          ...makeBaseStep07().collections.auditLog,
          { _id: "aud_0", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 0 单", createdAt: receivedMs + 1000 },
          { _id: "aud_1", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 3 单", createdAt: reconcileMs },
        ],
      },
    });

    const makeBaseSupCsv = () => "\uFEFF" + [
      "批次号,申领单号,收件人,手机号,省份,城市,区县,详细地址,供应商标准编码,数量,备注",
      `${exportBatchId},${claimId},林婉织,138****1002,浙江省,杭州市,拱墅区,湖墅南路 902 号,JZH-4P-001,2,无限天真代发·ZJ26902`,
      `${exportBatchId},${claimId},林婉织,138****1002,浙江省,杭州市,拱墅区,湖墅南路 902 号,JZH-4P-002,1,无限天真代发·ZJ26902`,
    ].join("\r\n");

    const makeBaseF4 = () => ({
      policyAssumption: "F-4:allowNegativeYarnFloorFen=0(pending-final-decision)",
      sourceRef: "packages/cloud/src/kit/ledger.ts:133",
      wClaimPoolBeforeClawbackFen: 70,
      controls: {
        preThresholdClaim3Rejected: "INSUFFICIENT_YARN_POOL",
        preThresholdDraft3Rejected: "INSUFFICIENT_YARN_POOL",
        belowMinQtyClaim2Rejected: "YARN_CLAIM_MIN_QTY",
        atThresholdClaim4Rejected: "INSUFFICIENT_YARN_POOL",
        sameWeekDuplicateClaimRejected: "DUPLICATE_IDEMPOTENCY_KEY",
        secondSupplierExportClaimCountZero: 0,
        cancelDispatchedClaimRejected: "INVALID_STATE_TRANSITION",
        duplicateConfirmReceivedRejected: "FORBIDDEN",
        postClaimNextWeekSkeinOverdrawRejected: "INSUFFICIENT_YARN_POOL",
        postClaimNextWeekPackOverdebitLedgerDefaultRejected: "INSUFFICIENT_YARN_POOL",
        qualityRefundYarnClawback400ToNeg330Rejected: "INSUFFICIENT_YARN_POOL",
        qualityRefundYarnClawback71ToNeg1Rejected: "INSUFFICIENT_YARN_POOL",
        invalidPositiveFloorOptionRejected: "VALIDATION_ERROR",
      },
    });

    const makeBaseBankCsv = () => "\uFEFF" + [
      "收款户名,收款银行账号,金额(元),备注(附订单台账批次)",
      `林织巧,621483******8821,60.00,WV-JZH-001-202701上·无限天真委托加工费·${batchId}·共1包`,
      `陈清织,621483******7761,28.00,ZJ26901-202701上·无限天真委托加工费·${batchId}·共1包`,
      `林婉织,621483******7762,112.00,ZJ26902-202701上·无限天真委托加工费·${batchId}·共2包`,
    ].join("\n") + "\n";

    const makeBaseBankReceipt = () => ({
      batchId,
      exportedTotalFen: 20000,
      batchCreatedAtUtcMs: batchCreatedAt,
      reconciledAtUtcMs: reconciledAt,
      receipts: [
        { weaverId: "usr_w_live_01", payeeName: "林织巧", cardNoOrMask: "621483******8821", amountFen: 6000, status: "RETURNED", returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET" },
        { weaverId: "usr_c", payeeName: "陈清织", cardNoOrMask: "621483******7761", amountFen: 2800, status: "SUCCESS", bankTxnNo: "CMB2027011401" },
        { weaverId: "usr_clm", payeeName: "林婉织", cardNoOrMask: "621483******7762", amountFen: 11200, status: "SUCCESS", bankTxnNo: "CMB2027011402" },
      ],
    });

    const makeBaseChaos = () => ({
      submittedOnlinePosts: specs.map((s, i) => ({ ts: baseMs + 800 + i * 10, carrierCode: "yunda", orderIds: [s.ext], trackingNos: [s.trk] })),
      cancelledTrackingNos: [],
      auditLog: specs.map((s) => ({ pathname: "/api/order/create_online_send_track_nos_and_deliver_goods", note: `booked=${s.trk}` })),
    });

    const makeBaseSummary = () => ({
      ok: true,
      runId,
      gitHead,
      externalOrderId: extCtrl,
      allowedOrderIds: [extCtrl, extA, extB],
      chain: { orderId: "ord_c", packageId: "pkg_c", settlementBatchId: batchId, returnedPayeeWeaverId: "usr_w_live_01", returnedPayeeRetainedFen: 6000 },
      branches: {
        control: { externalOrderId: extCtrl, orderId: "ord_c", packageId: "pkg_c", fulfillWeaverId: "usr_c", reviewId: "rev_c", bagCode: "BAG-C1", trackingNo: "YD501", qty: 1 },
        claimBatchA: { externalOrderId: extA, orderId: "ord_a", packageId: "pkg_a", fulfillWeaverId: "usr_clm", reviewId: "rev_a", bagCode: "BAG-A1", trackingNo: "YD502", qty: 3 },
        claimBatchB: { externalOrderId: extB, orderId: "ord_b", packageId: "pkg_b", fulfillWeaverId: "usr_clm", reviewId: "rev_b", bagCode: "BAG-B1", trackingNo: "YD503", qty: 1 },
      },
      yarnClaim: { claimId, weekKey, nextWeekKey, exportBatchId, sendAddrId, fulfillWeaverId: "usr_clm" },
      clockChecks: { clockSamplingDeltaMs: 75, externalSignMs: signMs, reconcileNowMs: reconcileMs },
      previewAudit: { spy: { isMocked: false, callCount: 2, successCount: 2, failCount: 0, calls: [{ current: "http://127.0.0.1/f.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }, { current: "http://127.0.0.1/s.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }] } },
      modalAudit: { isMocked: false, callCount: 2, confirmCount: 2, cancelCount: 0, titles: ["退出审核", "退出审核"] },
      dailyReconcile: { ok: true, failedCount: 0, mismatchCount: 0, settledReadyCount: 0, reconciledWeavers: 3, mismatches: [] },
      consoleProbesVerified: ["[P105_PROBE_1]", "[P105_PROBE_2]"],
    });

    const writeFixture = (mut = {}) => {
      const doctor = makeBaseDoctor(); if (mut.doctor) mut.doctor(doctor);
      const s05 = makeBaseStep05(); if (mut.s05) mut.s05(s05);
      const s06 = makeBaseStep06(); if (mut.s06) mut.s06(s06);
      const s07 = makeBaseStep07(); if (mut.s07) mut.s07(s07);
      const s08 = makeBaseStep08(); if (mut.s08) mut.s08(s08);
      const s09 = makeBaseStep09(); if (mut.s09) mut.s09(s09);
      const s10 = makeBaseStep10(); if (mut.s10) mut.s10(s10);
      const fin = makeBaseFinal(); if (mut.db) mut.db(fin);
      const chaos = makeBaseChaos(); if (mut.chaos) mut.chaos(chaos);
      const f4 = makeBaseF4(); if (mut.f4) mut.f4(f4);
      const bank = makeBaseBankReceipt(); if (mut.bank) mut.bank(bank);
      fs.writeFileSync(path.join(tmpRun, "00-doctor.json"), JSON.stringify(doctor), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step05-pre-threshold-2skeins.json"), JSON.stringify(s05), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step06-yarn-claimed-confirmed.json"), JSON.stringify(s06), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step07-supplier-batch-dispatched.json"), JSON.stringify(s07), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step08-yarn-received.json"), JSON.stringify(s08), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step09-unsign-control.json"), JSON.stringify(s09), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step10-d7-accrued.json"), JSON.stringify(s10), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-final.json"), JSON.stringify(fin), "utf8");
      fs.writeFileSync(path.join(tmpRun, "supplier-yarn-batch-redacted.csv"), mut.supCsv ? mut.supCsv(makeBaseSupCsv()) : makeBaseSupCsv(), "utf8");
      fs.writeFileSync(path.join(tmpRun, "f4-negative-yarn-controls.json"), JSON.stringify(f4), "utf8");
      fs.writeFileSync(path.join(tmpRun, "twin-chaos-state-final.json"), JSON.stringify(chaos), "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-payout-redacted.csv"), mut.csv ? mut.csv(makeBaseBankCsv()) : makeBaseBankCsv(), "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-receipt-controls.json"), JSON.stringify({
        negativeControls: {
          missingReceiptRow: "rejected: ok",
          amountMismatch: "rejected: ok",
          wrongTargetCardSameLast4: "rejected: ok",
          wrongReturnedCardSameLast4: "rejected: ok",
          sameDayOtherBatchInMemo: "rejected: ok",
        },
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-return-receipt-redacted.json"), JSON.stringify(bank), "utf8");
      fs.writeFileSync(path.join(tmpRun, "mp-console.log"), "[P105_PROBE_1]\n[P105_PROBE_2]\n", "utf8");
      fs.writeFileSync(path.join(tmpRun, "08a-step03-reviewer-card.jpg"), Buffer.concat([makeSolidPng(20, 20, [10, 20, 30]), Buffer.alloc(600, 1)]));
      fs.writeFileSync(path.join(tmpRun, "08b-step03-preview-front.jpg"), Buffer.concat([makeSolidPng(22, 22, [40, 50, 60]), Buffer.alloc(600, 2)]));
      fs.writeFileSync(path.join(tmpRun, "08c-step03-preview-side.jpg"), Buffer.concat([makeSolidPng(24, 24, [70, 80, 90]), Buffer.alloc(600, 3)]));
      const inTransitShotPath = path.join(tmpRun, "16b-step08-mp-in-transit.jpg");
      const receivedShotPath = path.join(tmpRun, "16c-step08-mp-received.jpg");
      fs.writeFileSync(inTransitShotPath, Buffer.concat([makeSolidPng(26, 26, [100, 110, 120]), Buffer.alloc(600, 4)]));
      fs.writeFileSync(receivedShotPath, Buffer.concat([makeSolidPng(28, 28, [130, 140, 150]), Buffer.alloc(600, 5)]));
      if (mut.files) mut.files(tmpRun);
    };

    writeFixture();
    const okRes = await validateP1YarnClaimArtifacts({ runDir: tmpRun, summary: makeBaseSummary() });
    assert.deepEqual(
      {
        orderPaidFen: okRes.financialSummary.orderPaidFen,
        yarnAccrualFen: okRes.financialSummary.yarnAccrualFen,
        freightNetFen: okRes.financialSummary.freightNetFen,
        craftFeeFen: okRes.financialSummary.craftFeeFen,
        settledPaidFen: okRes.financialSummary.settledPaidFen,
        returnedRetainedFen: okRes.financialSummary.returnedRetainedFen,
      },
      { orderPaidFen: 29000, yarnAccrualFen: 2000, freightNetFen: 1050, craftFeeFen: 14000, settledPaidFen: 14000, returnedRetainedFen: 6000 },
    );
    assert.equal(okRes.financialSummary.ledgerTotalDebitFen, okRes.financialSummary.ledgerTotalCreditFen);

    const mutations = [
      ["F-4 negative yarnPoolBalanceFen -330 in final", { db: (d) => { d.collections.weaverAccounts[2].yarnPoolBalanceFen = -330; } }, /F-4 violation negative/],
      ["F-4 negative yarnPoolBalanceFen -1 in step08", { s08: (s) => { s.collections.weaverAccounts[2].yarnPoolBalanceFen = -1; } }, /F-4 violation negative/],
      ["F-4 config override allowNegativeYarnFloorFen=-400", { db: (d) => { d.collections.config.push({ _id: "yarnPolicy", value: { allowNegativeYarnFloorFen: -400 } }); } }, /F-4 config override/],
      ["F-4 mid-history LIAB_YARN_POOL dip negative", { s06: (s) => { s.collections.ledgerEntries.find((e) => e._id === `yarn_out:${claimId}`).createdAt = baseMs + 100; } }, /dipped negative/],
      ["F-4 step08 inflated pool 470 allows 400 clawback", { s08: (s) => { s.collections.weaverAccounts[2].yarnPoolBalanceFen = 470; s.collections.ledgerEntries.push({ _id: "accrue_yarn:extra", eventType: "yarn_accrue_ship", bizId: "extra", createdAt: receivedMs, lines: [{ accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: "usr_clm" }] }); } }, /receive confirm must not double-debit yarn pool/],
      ["double yarn_out :v2 entry in final", { db: (d) => { d.collections.ledgerEntries.push({ ...makeYarnOut(), _id: `yarn_out:${claimId}:v2` }); } }, /dipped negative/],
      ["unexpected yarn_refund entry in final", { db: (d) => { d.collections.ledgerEntries.push({ _id: `yarn_refund:${claimId}`, eventType: "yarn_refund", bizId: claimId, payeeId: "usr_clm", createdAt: exportMs, lines: [{ accountCode: "LIAB_SUPPLIER_PAYABLE", debitFen: 1470, creditFen: 0 }, { accountCode: "EXP_MATERIAL_COST", debitFen: 60, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 1530, subAccountId: "usr_clm" }] }); } }, /expected exactly 1 non-seed yarn entry/],
      ["forged claim fields in step07", { s07: (s) => { s.collections.yarnClaims[0].poolDebitFen = 0; } }, /step07: poolDebitFen must be 1530/],
      ["deleted yarnClaims in step10", { s10: (s) => { s.collections.yarnClaims = []; } }, /step10: expected exactly 1 yarnClaim with exportBatchId/],
      ["string receivedConfirmedAt in step08", { s08: (s) => { s.collections.yarnClaims[0].receivedConfirmedAt = String(receivedMs); } }, /receivedConfirmedAt must be numeric integer/],
      ["nonsense nextWeekKey in summary", { sum: (s) => { s.yarnClaim.nextWeekKey = "NOT_A_WEEK"; } }, /Invalid yarnClaim\.nextWeekKey format/],
      ["deleted manifest in step08", { s08: (s) => { s.collections.config = []; } }, /step08: expected exactly 1 yarn_export_manifest/],
      ["duplicate manifest in step07", { s07: (s) => { s.collections.config.push({ ...makeManifestDoc(), _id: `yarnExport_${exportBatchId}_2` }); } }, /step07: expected exactly 1 yarn_export_manifest/],
      ["manifest top-level contradicts value", { s07: (s) => { s.collections.config[0].claimIds = ["claim_other"]; } }, /contradicts value\.claimIds/],
      ["extra yarnClaim sharing exportBatchId", { s07: (s) => { s.collections.yarnClaims.push({ ...makeBaseClaim("dispatched", 2, { exportBatchId }), _id: "claim_usr_c_2026W53", weaverId: "usr_c" }); } }, /step07: expected 1 non-seed yarnClaim/],
      ["extra yarn_out omitting payeeId in step05", { s05: (s) => { s.collections.ledgerEntries.push({ _id: "yarn_out:sneaky", eventType: "yarn_out", bizId: "sneaky", createdAt: pickup1Ms, lines: [{ accountCode: "LIAB_YARN_POOL", debitFen: 1200, creditFen: 0, subAccountId: "usr_clm" }, { accountCode: "LIAB_SUPPLIER_PAYABLE", debitFen: 0, creditFen: 1200 }] }); } }, /account drifts|expected 0 non-seed yarn_out/],
      ["supplier audit 11 claims false match", { s07: (s) => { s.collections.auditLog[0].summary = "导出 11 笔"; } }, /first exportSupplierYarnCsv audit must match/],
      ["supplier CSV missing BOM", { supCsv: (c) => c.replace(/^\uFEFF+/, "") }, /missing leading UTF-8 BOM/],
      ["supplier CSV double BOM", { supCsv: (c) => `\uFEFF${c}` }, /double UTF-8 BOM/],
      ["bank CSV missing BOM", { csv: (c) => c.replace(/^\uFEFF+/, "") }, /missing leading UTF-8 BOM/],
      ["bank CSV double BOM", { csv: (c) => `\uFEFF${c}` }, /double UTF-8 BOM/],
      ["supplier CSV masked phone mismatch addrDoc", { supCsv: (c) => c.replace("138****1002", "139****9999") }, /phone mismatch against address doc/],
      ["deleted address in final", { db: (d) => { d.collections.addresses = []; } }, /sendAddrId missing or mutated/],
      ["double yarn_out+refund laundering in step08", { s08: (s) => { s.collections.ledgerEntries.push({ _id: "yo2", eventType: "yarn_out", bizId: "x", createdAt: receivedMs, lines: [{ accountCode: "LIAB_YARN_POOL", debitFen: 70, creditFen: 0, subAccountId: "usr_clm" }, { accountCode: "LIAB_SUPPLIER_PAYABLE", debitFen: 0, creditFen: 70 }] }, { _id: "yr2", eventType: "yarn_refund", bizId: "x", createdAt: receivedMs + 1, lines: [{ accountCode: "LIAB_SUPPLIER_PAYABLE", debitFen: 70, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 70, subAccountId: "usr_clm" }] }); } }, /step08: expected exactly 1 non-seed yarn entry/],
      ["quality_refund entry in step08", { s08: (s) => { s.collections.ledgerEntries.push({ _id: "qr_1", eventType: "quality_refund", bizId: "pkg_b", createdAt: receivedMs, lines: [{ accountCode: "EXP_LOSS_COMP", debitFen: 100, creditFen: 0 }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 100 }] }); } }, /unexpected quality_refund entry/],
      ["intermediate snapshot ledger drift in step06", { s06: (s) => { s.collections.weaverAccounts[0] = { ...s.collections.weaverAccounts[0], payableBalanceFen: 999999 }; } }, /step06: account drifts/],
      ["non-numeric createdAt in step06", { s06: (s) => { const idx = s.collections.ledgerEntries.findIndex((e) => e._id === "accrue_yarn:pkg_b"); s.collections.ledgerEntries[idx] = { ...s.collections.ledgerEntries[idx], createdAt: "not-a-number" }; } }, /missing numeric createdAt/],
      ["null yarnPoolBalanceFen in step05", { s05: (s) => { s.collections.weaverAccounts[0] = { ...s.collections.weaverAccounts[0], yarnPoolBalanceFen: null }; } }, /F-4 violation negative or invalid/],
      ["step09 missing zero-sign audit", { s09: (s) => { s.collections.auditLog = []; } }, /step09: missing independent zero-sign audit entry/],
      ["backdated zero-sign audit createdAt=1", { s09: (s) => { s.collections.auditLog[3].createdAt = 1; } }, /step09: missing independent zero-sign audit entry/],
      ["f4 metadata wrong wClaimPoolBeforeClawbackFen", { f4: (f) => { f.wClaimPoolBeforeClawbackFen = -330; } }, /wClaimPoolBeforeClawbackFen must be 70/],
      ["nested F-4 config override", { s08: (s) => { s.collections.config.push({ _id: "yarn", value: { policy: { allowNegativeYarnFloorFen: -400 } } }); } }, /F-4 config override detected/],
      ["step05 claimB premature pickedUpAt", { s05: (s) => { s.collections.shipments = [{ _id: "ship_pkg_b", packageId: "pkg_b", pickedUpAt: pickup2Ms }]; } }, /must not have pickedUpAt yet/],
      ["wrong poolDebitFen 1470 on claim", { s06: (s) => { s.collections.yarnClaims[0].poolDebitFen = 1470; } }, /poolDebitFen must be 1530/],
      ["wrong yarn_out supplier payable 1469", { s06: (s) => { const y = s.collections.ledgerEntries.find((e) => e._id === `yarn_out:${claimId}`); y.lines[1].creditFen = 1469; y.lines[2].creditFen = 61; } }, /ledger lines mismatch on yarn_out/],
      ["craft fee reduced by yarn claim in step10", { s10: (s) => { s.collections.weaverAccounts[2].payableBalanceFen = 9670; } }, /step10: account drifts/],
      ["step05 claimBatchB prematurely awaiting_seal", { s05: (s) => { s.collections.orderPackages[2].status = "awaiting_seal"; } }, /claimBatchB must stay making/],
      ["modalAudit callCount 1 < 2", { sum: (s) => { s.modalAudit = { isMocked: false, callCount: 1, confirmCount: 1, cancelCount: 0, titles: ["退出审核"] }; } }, /Expected 2 real wx\.showModal call\(s\), got 1/],
      ["step05 premature yarn accrual on claimB", { s05: (s) => { s.collections.ledgerEntries.push(bYarn); } }, /step05: account drifts/],
      ["step05 wrong savedYarnDraft", { s05: (s) => { s.collections.users[0].savedYarnDraft = { "YARN-WHITE-01": 1 }; } }, /savedYarnDraft mismatch/],
      ["step05 premature yarnClaim", { s05: (s) => { s.collections.yarnClaims.push(makeBaseClaim("confirmed", 1)); } }, /expected 0 non-seed yarnClaims/],
      ["step06 savedYarnDraft not cleared", { s06: (s) => { s.collections.users[0].savedYarnDraft = { "YARN-WHITE-01": 2 }; } }, /savedYarnDraft mismatch/],
      ["step06 claim created before pickup", { s06: (s) => { s.collections.yarnClaims[0].createdAt = pickup2Ms - 1; } }, /createdAt must be >= claimBatchB pickedUpAt/],
      ["step06 wrong claim item qty", { s06: (s) => { s.collections.yarnClaims[0].items[0].qty = 3; s.collections.yarnClaims[0].items[1].qty = 0; } }, /yarnClaim\.items mismatch/],
      ["step07 claim stuck in confirmed", { s07: (s) => { s.collections.yarnClaims[0].status = "confirmed"; } }, /status must be dispatched/],
      ["step07 exportBatchId mismatch manifest", { s07: (s) => { s.collections.config[0].value.exportBatchId = "YARN_WRONG"; } }, /manifest exportBatchId mismatch/],
      ["step07 missing export manifest", { s07: (s) => { s.collections.config = []; } }, /step07: expected exactly 1 yarn_export_manifest/],
      ["step07 non-empty skippedMissingAddressClaimIds", { s07: (s) => { s.collections.config[0].value.skippedMissingAddressClaimIds = [claimId]; } }, /skippedMissingAddressClaimIds must be empty/],
      ["step07 export timestamp <= claim timestamp", { s07: (s) => { s.collections.config[0].value.createdAt = claimMs; } }, /manifest\.createdAt must be > claim\.createdAt/],
      ["step07 missing exportSupplierYarnCsv audit", { s07: (s) => { s.collections.auditLog = s.collections.auditLog.filter((a) => a.action !== "exportSupplierYarnCsv"); } }, /expected exactly 2 exportSupplierYarnCsv audits/],
      ["step07 missing redownloadSupplierYarnCsv audit", { s07: (s) => { s.collections.auditLog = s.collections.auditLog.filter((a) => a.action !== "redownloadSupplierYarnCsv"); } }, /expected exactly 1 redownloadSupplierYarnCsv audit/],
      ["supplier CSV wrong header", { supCsv: (c) => c.replace("供应商标准编码", "错误列") }, /unexpected header/],
      ["supplier CSV wrong SKU JZH-4P-009", { supCsv: (c) => c.replace("JZH-4P-002", "JZH-4P-009") }, /supplierSkuCode mismatch/],
      ["supplier CSV wrong qty 2->1", { supCsv: (c) => c.replace(",2,无限天真代发", ",1,无限天真代发") }, /qty mismatch/],
      ["supplier CSV unmasked phone", { supCsv: (c) => c.replace("138****1002", "13819001002") }, /phone must be redacted/],
      ["supplier CSV wrong weaver remark", { supCsv: (c) => c.replace("ZJ26902", "ZJ26901") }, /memo mismatch/],
      ["supplier CSV wrong address detail", { supCsv: (c) => c.replace("湖墅南路 902 号", "伪造地址 1 号") }, /detail mismatch/],
      ["supplier CSV missing row", { supCsv: (c) => c.split("\r\n").slice(0, 2).join("\r\n") }, /expected header \+ 2 rows/],
      ["step08 claim stuck in dispatched", { s08: (s) => { s.collections.yarnClaims[0].status = "dispatched"; } }, /status must be received/],
      ["step08 receivedConfirmedAt <= exportMs", { s08: (s) => { s.collections.yarnClaims[0].receivedConfirmedAt = exportMs; } }, /receivedConfirmedAt must be numeric integer > manifest\.createdAt/],
      ["step08 double-debited yarnPoolBalanceFen 0", { s08: (s) => { s.collections.weaverAccounts[2].yarnPoolBalanceFen = 0; } }, /step08: account drifts/],
      ["final yarn_out mutated across snapshots", { db: (d) => { d.collections.ledgerEntries.find((e) => e._id === `yarn_out:${claimId}`).createdAt = exportMs + 99; } }, /yarn_out entry mutated across snapshots/],
      ["final yarnClaim mutated after step08", { db: (d) => { d.collections.yarnClaims[0].version = 4; } }, /yarnClaim mutated after step08/],
      ["receivedConfirmedAt after batch.paidAt", { s08: (s) => { s.collections.yarnClaims[0].receivedConfirmedAt = batchPaidAt + 1000; }, db: (d) => { d.collections.yarnClaims[0].receivedConfirmedAt = batchPaidAt + 1000; } }, /timestamp >= step08 receivedConfirmedAt/],
      ["step09 zero-sign control broken", { s09: (s) => { s.collections.orderPackages[0].status = "signed"; } }, /must stay shipped/],
      ["missing zero-sign audit before positive sign", { db: (d) => { d.collections.auditLog = d.collections.auditLog.filter((a) => a._id !== "aud_0"); } }, /Missing independent Step 9 zero-sign control strictly after receivedConfirmedAt/],
      ["f4 control missing qualityRefundYarnClawback400ToNeg330Rejected", { f4: (f) => { delete f.controls.qualityRefundYarnClawback400ToNeg330Rejected; } }, /missing "qualityRefundYarnClawback400ToNeg330Rejected"/],
      ["f4 control wrong code", { f4: (f) => { f.controls.preThresholdClaim3Rejected = "OK"; } }, /preThresholdClaim3Rejected/],
      ["f4 control secondSupplierExportClaimCountZero=1", { f4: (f) => { f.controls.secondSupplierExportClaimCountZero = 1; } }, /secondSupplierExportClaimCountZero/],
      ["reviewDecision verdict mutated to reject", { db: (d) => { d.collections.reviewDecisions[1].verdict = "reject"; } }, /verdict must be pass\/exquisite/],
      ["duplicate imageHash across branches", { db: (d) => { d.collections.photoReviews[2].imageHashes[0] = "h_af"; } }, /duplicate imageHash across packages/],
      ["missing finalDecisionBy on review", { db: (d) => { delete d.collections.photoReviews[0].finalDecisionBy; } }, /finalDecisionBy must be revacc_rev_01/],
      ["mocked wx.previewImage", { sum: (s) => { s.previewAudit.spy.isMocked = true; } }, /wx\.previewImage/],
      ["mocked wx.showModal", { sum: (s) => { s.modalAudit.isMocked = true; } }, /wx\.showModal/],
      ["twin extra online booking", { chaos: (c) => { c.submittedOnlinePosts.push({ ts: baseMs + 999, carrierCode: "yunda", orderIds: ["6999999999999999999"], trackingNos: ["YD999"] }); } }, /expected exactly 3 submittedOnlinePosts/],
      ["twin non-empty cancelledTrackingNos", { chaos: (c) => { c.cancelledTrackingNos = ["YD502"]; } }, /expected 0 cancelledTrackingNos/],
      ["bank CSV memo 共1包 instead of 共2包 for wClaim", { csv: (c) => c.replace("ZJ26902-202701上·无限天真委托加工费·batch_20270115·共2包", "ZJ26902-202701上·无限天真委托加工费·batch_20270115·共1包") }, /package count mismatch/],
      ["bank receipt paid wClaim mutated to RETURNED", { bank: (b) => { b.receipts[2].status = "RETURNED"; b.receipts[2].returnReason = "账户异常"; } }, /BANK_RECEIPT_STATUS_MISMATCH/],
      ["zeroed freight on claimBatchA", { db: (d) => { d.collections.shipments[1].shippingCostFen = 0; } }, /FREIGHT_DELTA/],
      ["swapped control and claimBatchB orderIds/externalOrderIds (#364)", { db: (d) => { const pc = d.collections.orderPackages.find((p) => p._id === "pkg_c"); const pb = d.collections.orderPackages.find((p) => p._id === "pkg_b"); [pc.orderIds, pb.orderIds] = [pb.orderIds, pc.orderIds]; [pc.externalOrderIds, pb.externalOrderIds] = [pb.externalOrderIds, pc.externalOrderIds]; } }, /expected 1 unique package/],
      ["swapped summary.branches orderId between control and claimBatchB (#364)", { sum: (s) => { [s.branches.control.orderId, s.branches.claimBatchB.orderId] = [s.branches.claimBatchB.orderId, s.branches.control.orderId]; s.chain.orderId = s.branches.control.orderId; } }, /expected 1 unique order/],
      ["claimBatchB accrue_yarn 1 day before pickedUpAt (#364)", {
        s06: (s) => { s.collections.ledgerEntries = s.collections.ledgerEntries.map((e) => (e._id === "accrue_yarn:pkg_b" ? { ...e, createdAt: pickup2Ms - 86_400_000 } : e)); },
        s07: (s) => { s.collections.ledgerEntries = s.collections.ledgerEntries.map((e) => (e._id === "accrue_yarn:pkg_b" ? { ...e, createdAt: pickup2Ms - 86_400_000 } : e)); },
        s08: (s) => { s.collections.ledgerEntries = s.collections.ledgerEntries.map((e) => (e._id === "accrue_yarn:pkg_b" ? { ...e, createdAt: pickup2Ms - 86_400_000 } : e)); },
        s09: (s) => { s.collections.ledgerEntries = s.collections.ledgerEntries.map((e) => (e._id === "accrue_yarn:pkg_b" ? { ...e, createdAt: pickup2Ms - 86_400_000 } : e)); },
        s10: (s) => { s.collections.ledgerEntries = s.collections.ledgerEntries.map((e) => (e._id === "accrue_yarn:pkg_b" ? { ...e, createdAt: pickup2Ms - 86_400_000 } : e)); },
        db: (d) => { d.collections.ledgerEntries = d.collections.ledgerEntries.map((e) => (e._id === "accrue_yarn:pkg_b" ? { ...e, createdAt: pickup2Ms - 86_400_000 } : e)); },
      }, /precedes shipment pickedUpAt/],
      ["claimBatchB craft accrue 1 day before settleEligibleAt (#364)", {
        s10: (s) => { s.collections.ledgerEntries = s.collections.ledgerEntries.map((e) => (e._id === "accrue:pkg_b" ? { ...e, createdAt: signMs + 6 * 86_400_000 } : e)); },
        db: (d) => { d.collections.ledgerEntries = d.collections.ledgerEntries.map((e) => (e._id === "accrue:pkg_b" ? { ...e, createdAt: signMs + 6 * 86_400_000 } : e)); },
      }, /precedes settleEligibleAt/],
      ["returned seed package deleted from final orderPackages (#364)", { db: (d) => { d.collections.orderPackages = d.collections.orderPackages.filter((p) => p._id !== "pkg_seed"); } }, /Returned seed package pkg_seed missing/],
      ["returned seed package reassigned to control weaver and settled (#364)", { db: (d) => { const sp = d.collections.orderPackages.find((p) => p._id === "pkg_seed"); sp.assignedWeaverId = "usr_c"; sp.status = "settled"; sp.settledBatchId = batchId; } }, /Returned seed package pkg_seed assignedWeaverId mismatch/],
      ["repeat exportSupplierYarnCsv audit mutated from 0 to 1 claim (#364)", { s07: (s) => { s.collections.auditLog[2].summary = "导出江浙沪主供应商线材单 1 笔并标为 dispatched"; }, db: (d) => { d.collections.auditLog[2].summary = "导出江浙沪主供应商线材单 1 笔并标为 dispatched"; } }, /repeat exportSupplierYarnCsv audit must record 0 claims/],
      ["nextWeekKey mutated backwards to 2026W52 (#364)", { sum: (s) => { s.yarnClaim.nextWeekKey = "2026W52"; } }, /nextWeekKey.*must match Step 10 D\+7 probe CST week/],
      ["step06 snapshot mixed from another runId (#364)", { s06: (s) => { s.runId = "other-run-99"; } }, /step06: snapshot runId mismatch/],
      ["00-doctor.json strictAuth mutated to false (#364)", { doctor: (d) => { d.strictAuth = false; } }, /00-doctor\.json: strictAuth must be true/],
      ["repeat exportSupplierYarnCsv targetId from wrong week YARN_2026W52_20270101 (#371)", {
        s07: (s) => { s.collections.auditLog[2].targetId = "YARN_2026W52_20270101"; },
        s08: (s) => { s.collections.auditLog[2].targetId = "YARN_2026W52_20270101"; },
        s09: (s) => { s.collections.auditLog[2].targetId = "YARN_2026W52_20270101"; },
        s10: (s) => { s.collections.auditLog[2].targetId = "YARN_2026W52_20270101"; },
        db: (d) => { d.collections.auditLog[2].targetId = "YARN_2026W52_20270101"; },
      }, /must belong to claim week 2026W53/],
      ["repeat exportSupplierYarnCsv targetId wrong date (#371)", {
        s07: (s) => { s.collections.auditLog[2].targetId = "YARN_2026W53_20261231_2"; },
        db: (d) => { d.collections.auditLog[2].targetId = "YARN_2026W53_20261231_2"; },
      }, /must match createdAt CST date/],
      ["repeat exportSupplierYarnCsv targetId collides with first exportBatchId (#371)", {
        s07: (s) => { s.collections.auditLog[2].targetId = exportBatchId; },
        db: (d) => { d.collections.auditLog[2].targetId = exportBatchId; },
      }, /must not collide with/],
      ["repeat exportSupplierYarnCsv precedes redownload timestamp (#371)", {
        s07: (s) => { s.collections.auditLog[2].createdAt = exportMs + 500; },
        db: (d) => { d.collections.auditLog[2].createdAt = exportMs + 500; },
      }, /supplier audit timestamp order invalid/],
      ["repeat exportSupplierYarnCsv targetId mutated only in step08 (#371)", {
        s08: (s) => { s.collections.auditLog[2].targetId = "YARN_2026W52_20270101"; },
      }, /step08: repeat exportSupplierYarnCsv targetId/],
      ["swapped control and claimBatchB orderIds/externalOrderIds only in step06 (#371)", {
        s06: (s) => {
          const pc = s.collections.orderPackages.find((p) => p._id === "pkg_c");
          const pb = s.collections.orderPackages.find((p) => p._id === "pkg_b");
          [pc.orderIds, pb.orderIds] = [pb.orderIds, pc.orderIds];
          [pc.externalOrderIds, pb.externalOrderIds] = [pb.externalOrderIds, pc.externalOrderIds];
        },
      }, /step06:control: expected 1 unique package/],
      ["swapped assignedWeaverId only in step05 (#371)", {
        s05: (s) => {
          const pc = s.collections.orderPackages.find((p) => p._id === "pkg_c");
          pc.assignedWeaverId = "usr_clm";
        },
      }, /step05:control: package\.assignedWeaverId mismatch/],
      ["swapped externalOrderIndex only in step08 (#371)", {
        s08: (s) => {
          const idx = s.collections.externalOrderIndex.find((x) => x._id === `douyin_online:${extCtrl}`);
          idx.packageId = "pkg_b";
        },
      }, /step08:control: externalOrderIndex\.packageId mismatch/],
      ["step08 in-transit and received screenshots identical bytes (#371)", {
        files: (dir) => {
          const dup = fs.readFileSync(path.join(dir, "16b-step08-mp-in-transit.jpg"));
          fs.writeFileSync(path.join(dir, "16c-step08-mp-received.jpg"), dup);
        },
      }, /Step 8 in-transit and received screenshots must be distinct images/],
      ["step08 in-transit screenshot deleted (#371)", {
        files: (dir) => {
          fs.rmSync(path.join(dir, "16b-step08-mp-in-transit.jpg"));
        },
      }, /Missing required P1-05 artifact: 16b-step08-mp-in-transit\.jpg/],
    ];

    assert(mutations.length >= 60, `Expected >=60 mutations, got ${mutations.length}`);
    for (const [label, mut, pattern] of mutations) {
      writeFixture(mut);
      const sum = makeBaseSummary();
      if (mut.sum) mut.sum(sum);
      await assert.rejects(() => validateP1YarnClaimArtifacts({ runDir: tmpRun, summary: sum }), pattern, `Expected mutation "${label}" to fail`);
    }
  } finally {
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test("P1-05 Sunday-claim / Monday-sign cross-week timeline accepts 2027W02 and rejects forged 2027W01 (#371)", async () => {
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-accept-p105-xweek-"));
  try {
    const runId = "p105-xweek-01";
    const gitHead = "92e8e7fd";
    const extCtrl = "6926125087248621601";
    const extA = "6926125087248621602";
    const extB = "6926125087248621603";
    const weekKey = "2026W53";
    const nextWeekKey = "2027W02";
    const claimId = `claim_usr_clm_${weekKey}`;
    const exportBatchId = `YARN_${weekKey}_20270103`;
    const batchId = "batch_20270117";
    const sendAddrId = "addr_p105_902";

    const claimMs = Date.UTC(2027, 0, 3, 15, 1, 35);
    const pickup2Ms = claimMs - 10_000;
    const pickup1Ms = pickup2Ms - 40_000;
    const baseMs = pickup1Ms - 20_000;
    const exportMs = claimMs + 60_000;
    const receivedMs = exportMs + 1_800_000;
    const signMs = Date.UTC(2027, 0, 3, 16, 0, 12);
    const reconcileMs = signMs + 360_000;
    const d7Ms = signMs + 7 * 86_400_000 + 15_000;
    const probeMs = d7Ms + 15_000;
    const batchCreatedAt = Date.UTC(2027, 0, 17, 2, 0, 0);
    const reconciledAt = batchCreatedAt + 60_000;
    const batchPaidAt = reconciledAt + 60_000;

    const specs = [
      { key: "control", ext: extCtrl, ord: "ord_c", pkg: "pkg_c", w: "usr_c", rev: "rev_c", bag: "BAG-C1", trk: "YD601", f: "cloud://u/cf.png", s: "cloud://u/cs.png", h1: "hx_cf", h2: "hx_cs" },
      { key: "claimBatchA", ext: extA, ord: "ord_a", pkg: "pkg_a", w: "usr_clm", rev: "rev_a", bag: "BAG-A1", trk: "YD602", f: "cloud://u/af.png", s: "cloud://u/as.png", h1: "hx_af", h2: "hx_as" },
      { key: "claimBatchB", ext: extB, ord: "ord_b", pkg: "pkg_b", w: "usr_clm", rev: "rev_b", bag: "BAG-B1", trk: "YD603", f: "cloud://u/bf.png", s: "cloud://u/bs.png", h1: "hx_bf", h2: "hx_bs" },
    ];
    const claimItems = [
      { yarnCode: "YARN-WHITE-01", supplierSkuCode: "JZH-4P-001", qty: 2, unitWeightG: 50, unitCostFen: 400 },
      { yarnCode: "YARN-PINK-02", supplierSkuCode: "JZH-4P-002", qty: 1, unitWeightG: 50, unitCostFen: 420 },
    ];
    const baseAccSeed = { _id: "acc_usr_w_live_01", userId: "usr_w_live_01", payableBalanceFen: 6000, yarnPoolBalanceFen: 0, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: baseMs };
    const seedAccrue = { _id: "accrue:pkg_seed", eventType: "pkg_accrue", bizId: "pkg_seed", createdAt: baseMs, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 6000, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 6000, subAccountId: "usr_w_live_01" }] };
    const ctrlYarn = { _id: "accrue_yarn:pkg_c", eventType: "yarn_accrue_ship", bizId: "pkg_c", payeeId: "usr_c", createdAt: pickup1Ms, lines: [{ accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: "usr_c" }] };
    const ctrlShip = { _id: "ship_fee:pkg_c", eventType: "ship_fee", bizId: "pkg_c", createdAt: baseMs + 1000, lines: [{ accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 }, { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 }] };
    const aYarn = { _id: "accrue_yarn:pkg_a", eventType: "yarn_accrue_ship", bizId: "pkg_a", payeeId: "usr_clm", createdAt: pickup1Ms, lines: [{ accountCode: "EXP_MATERIAL_COST", debitFen: 1200, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 1200, subAccountId: "usr_clm" }] };
    const aShip = { _id: "ship_fee:pkg_a", eventType: "ship_fee", bizId: "pkg_a", createdAt: baseMs + 1100, lines: [{ accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 }, { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 }] };
    const bYarn = { _id: "accrue_yarn:pkg_b", eventType: "yarn_accrue_ship", bizId: "pkg_b", payeeId: "usr_clm", createdAt: pickup2Ms, lines: [{ accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: "usr_clm" }] };
    const bShip = { _id: "ship_fee:pkg_b", eventType: "ship_fee", bizId: "pkg_b", createdAt: baseMs + 1200, lines: [{ accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 }, { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 }] };
    const yarnOut = { _id: `yarn_out:${claimId}`, eventType: "yarn_out", bizId: claimId, payeeId: "usr_clm", createdAt: claimMs, lines: [{ accountCode: "LIAB_YARN_POOL", debitFen: 1530, creditFen: 0, subAccountId: "usr_clm" }, { accountCode: "LIAB_SUPPLIER_PAYABLE", debitFen: 0, creditFen: 1470 }, { accountCode: "EXP_MATERIAL_COST", debitFen: 0, creditFen: 60 }] };
    const ctrlAccrue = { _id: "accrue:pkg_c", eventType: "pkg_accrue", bizId: "pkg_c", payeeId: "usr_c", createdAt: d7Ms, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_c" }] };
    const aAccrue = { _id: "accrue:pkg_a", eventType: "pkg_accrue", bizId: "pkg_a", payeeId: "usr_clm", createdAt: d7Ms, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 8400, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 8400, subAccountId: "usr_clm" }] };
    const bAccrue = { _id: "accrue:pkg_b", eventType: "pkg_accrue", bizId: "pkg_b", payeeId: "usr_clm", createdAt: d7Ms, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_clm" }] };
    const ctrlPay = { _id: `payout:${batchId}:usr_c`, eventType: "payout", bizId: batchId, settlementBatchId: batchId, payeeId: "usr_c", createdAt: batchPaidAt, lines: [{ accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 2800, creditFen: 0, subAccountId: "usr_c" }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 2800 }] };
    const clmPay = { _id: `payout:${batchId}:usr_clm`, eventType: "payout", bizId: batchId, settlementBatchId: batchId, payeeId: "usr_clm", createdAt: batchPaidAt, lines: [{ accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 11200, creditFen: 0, subAccountId: "usr_clm" }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 11200 }] };

    const mkClaim = (status, version, extra = {}) => ({
      _id: claimId, weaverId: "usr_clm", weekKey, sendAddrId, items: structuredClone(claimItems),
      totalQty: 3, materialsCostFen: 1220, shippingFeeFen: 250, poolDebitFen: 1530, status, version, createdAt: claimMs, ...extra,
    });
    const manifestDoc = {
      _id: `yarnExport_${exportBatchId}`, kind: "yarn_export_manifest", exportBatchId, weekKey, claimIds: [claimId],
      skippedMissingAddressClaimIds: [], createdAt: exportMs,
      value: { exportBatchId, weekKey, claimIds: [claimId], skippedMissingAddressClaimIds: [], createdAt: exportMs },
    };
    const addrDoc = { _id: sendAddrId, ownerUserId: "usr_clm", type: "weaver_send", contactName: "林婉织", contactPhone: "138****1002", province: "浙江省", city: "杭州市", district: "拱墅区", detail: "湖墅南路 902 号" };
    const orders = (status = "paid") => [
      { _id: "ord_c", externalOrderId: extCtrl, qty: 1, totalPaidFen: 5800, status },
      { _id: "ord_a", externalOrderId: extA, qty: 3, totalPaidFen: 17400, status },
      { _id: "ord_b", externalOrderId: extB, qty: 1, totalPaidFen: 5800, status },
    ];
    const extIdx = specs.map((s) => ({ _id: `douyin_online:${s.ext}`, orderId: s.ord, packageId: s.pkg }));
    const offers = specs.map((s) => ({ _id: `off_${s.pkg}`, packageId: s.pkg, attemptNo: 1, weaverId: s.w, status: "accepted" }));
    const stickers = (incB) => specs.filter((s) => incB || s.key !== "claimBatchB").map((s) => ({ _id: `bs_${s.bag}`, code: s.bag, weaverId: s.w, status: "bound", boundPackageId: s.pkg }));
    const mkPkg = (s, extra = {}) => ({ _id: s.pkg, orderIds: [s.ord], externalOrderIds: [s.ext], itemsSnapshot: [{ skuCode: "TZ-SASA-01", qty: s.key === "claimBatchA" ? 3 : 1 }], assignedWeaverId: s.w, ...extra });
    const mkShip = (s, status) => ({ _id: `ship_${s.pkg}`, packageId: s.pkg, trackingNo: s.trk, status, labelVerifiedAt: baseMs + 900, pickedUpAt: s.key === "claimBatchB" ? pickup2Ms : pickup1Ms, shippingCostFen: 350 });
    const supAudits = [
      { _id: "a_exp", action: "exportSupplierYarnCsv", targetId: exportBatchId, summary: "导出江浙沪主供应商线材单 1 笔并标为 dispatched", createdAt: exportMs },
      { _id: "a_red", action: "redownloadSupplierYarnCsv", targetId: exportBatchId, summary: `重新下载线材供应商批次 ${exportBatchId} CSV（1 笔）`, createdAt: exportMs + 1000 },
      { _id: "a_exp_0", action: "exportSupplierYarnCsv", targetId: `${exportBatchId}_2`, summary: "导出江浙沪主供应商线材单 0 笔并标为 dispatched", createdAt: exportMs + 2000 },
    ];
    const wAccAfterClaim = [
      baseAccSeed,
      { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 0, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: pickup1Ms },
      { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 0, yarnPoolBalanceFen: 70, depositFen: 0, prepaidYarnBalanceFen: 0, version: 2, updatedAt: claimMs },
    ];

    const writeCrossWeekFixture = (opts = {}) => {
      const accrueTs = opts.accrueTs ?? d7Ms;
      const ca = { ...ctrlAccrue, createdAt: accrueTs };
      const aa = { ...aAccrue, createdAt: accrueTs };
      const ba = { ...bAccrue, createdAt: accrueTs };
      fs.writeFileSync(path.join(tmpRun, "00-doctor.json"), JSON.stringify({ runId, gitHead, strictAuth: true, allowedOrderIds: [extCtrl, extA, extB] }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step05-pre-threshold-2skeins.json"), JSON.stringify({
        runId, gitHead, collections: {
          config: [], orders: orders(), orderPackages: [mkPkg(specs[0], { status: "shipped" }), mkPkg(specs[1], { status: "shipped" }), mkPkg(specs[2], { status: "making" })],
          externalOrderIndex: extIdx, dispatchOffers: offers, bagStickers: stickers(false), shipments: [mkShip(specs[0], "in_transit"), mkShip(specs[1], "in_transit")],
          users: [{ _id: "usr_clm", weaverNo: "ZJ26902", savedYarnDraft: { "YARN-WHITE-01": 2 } }],
          weaverAccounts: [baseAccSeed, { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 0, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: pickup1Ms }, { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 0, yarnPoolBalanceFen: 1200, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: pickup1Ms }],
          yarnClaims: [], ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip],
        },
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step06-yarn-claimed-confirmed.json"), JSON.stringify({
        runId, gitHead, collections: {
          config: [], orders: orders(), orderPackages: specs.map((s) => mkPkg(s, { status: "shipped" })), externalOrderIndex: extIdx, dispatchOffers: offers,
          bagStickers: stickers(true), shipments: specs.map((s) => mkShip(s, "in_transit")), users: [{ _id: "usr_clm", weaverNo: "ZJ26902", savedYarnDraft: {} }],
          weaverAccounts: wAccAfterClaim, yarnClaims: [mkClaim("confirmed", 1)], ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, yarnOut],
        },
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step07-supplier-batch-dispatched.json"), JSON.stringify({
        runId, gitHead, collections: {
          config: [manifestDoc], orders: orders(), orderPackages: specs.map((s) => mkPkg(s, { status: "shipped" })), externalOrderIndex: extIdx, dispatchOffers: offers,
          bagStickers: stickers(true), shipments: specs.map((s) => mkShip(s, "in_transit")), users: [{ _id: "usr_clm", weaverNo: "ZJ26902", savedYarnDraft: {} }], addresses: [addrDoc],
          weaverAccounts: wAccAfterClaim, yarnClaims: [mkClaim("dispatched", 2, { exportBatchId })], ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, yarnOut], auditLog: supAudits,
        },
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step08-yarn-received.json"), JSON.stringify({
        runId, gitHead, collections: {
          config: [manifestDoc], orders: orders(), orderPackages: specs.map((s) => mkPkg(s, { status: "shipped" })), externalOrderIndex: extIdx, dispatchOffers: offers,
          bagStickers: stickers(true), shipments: specs.map((s) => mkShip(s, "in_transit")), weaverAccounts: wAccAfterClaim,
          yarnClaims: [mkClaim("received", 3, { exportBatchId, receivedConfirmedAt: receivedMs })], ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, yarnOut], auditLog: supAudits,
        },
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step09-unsign-control.json"), JSON.stringify({
        runId, gitHead, collections: {
          config: [manifestDoc], orders: orders(), orderPackages: specs.map((s) => mkPkg(s, { status: "shipped" })), externalOrderIndex: extIdx, dispatchOffers: offers,
          bagStickers: stickers(true), shipments: specs.map((s) => mkShip(s, "in_transit")), weaverAccounts: wAccAfterClaim,
          yarnClaims: [mkClaim("received", 3, { exportBatchId, receivedConfirmedAt: receivedMs })], ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, yarnOut],
          auditLog: [...supAudits, { _id: "aud_0", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 0 单", createdAt: receivedMs + 1000 }],
        },
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step10-d7-accrued.json"), JSON.stringify({
        runId, gitHead, collections: {
          config: [manifestDoc], orders: orders("fulfilled"), orderPackages: specs.map((s) => mkPkg(s, { status: "settled_ready", signedAt: signMs, settleEligibleAt: signMs + 7 * 86_400_000 })),
          externalOrderIndex: extIdx, dispatchOffers: offers, bagStickers: stickers(true), shipments: specs.map((s) => mkShip(s, "signed")),
          weaverAccounts: [baseAccSeed, { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 2800, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 2, updatedAt: accrueTs }, { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 11200, yarnPoolBalanceFen: 70, depositFen: 0, prepaidYarnBalanceFen: 0, version: 3, updatedAt: accrueTs }],
          yarnClaims: [mkClaim("received", 3, { exportBatchId, receivedConfirmedAt: receivedMs })],
          ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, yarnOut, ca, aa, ba],
          auditLog: [...supAudits, { _id: "aud_0", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 0 单", createdAt: receivedMs + 1000 }, { _id: "aud_1", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 3 单", createdAt: reconcileMs }, { _id: "aud_f4_1", action: "upsertYarn", targetId: "PACK-F4-PROBE", summary: "维护线材/辅料目录 PACK-F4-PROBE", createdAt: accrueTs + 15_000 }],
        },
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-final.json"), JSON.stringify({
        runId, gitHead, collections: {
          config: [manifestDoc], orders: orders("fulfilled"),
          orderPackages: [{ _id: "pkg_seed", status: "settled_ready", assignedWeaverId: "usr_w_live_01" }, ...specs.map((s) => mkPkg(s, { status: "settled", signedAt: signMs, settleEligibleAt: signMs + 7 * 86_400_000, settledBatchId: batchId }))],
          externalOrderIndex: extIdx, shipments: specs.map((s) => mkShip(s, "signed")), bagStickers: stickers(true),
          photoReviews: specs.map((s) => ({ _id: s.rev, targetId: s.pkg, status: "approved", finalDecisionBy: "revacc_rev_01", photoSlots: { frontOnScaleCard: s.f, sidePlumpness: s.s }, imageHashes: [s.h1, s.h2] })),
          reviewDecisions: specs.map((s) => ({ _id: `dec_${s.rev}`, reviewId: s.rev, reviewerId: "revacc_rev_01", verdict: "pass" })),
          dispatchOffers: offers,
          users: [{ _id: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", bankCardLast4: "8821" }, { _id: "usr_c", weaverNo: "ZJ26901", realName: "陈清织", bankCardLast4: "7761" }, { _id: "usr_clm", weaverNo: "ZJ26902", realName: "林婉织", bankCardLast4: "7762", savedYarnDraft: {} }],
          addresses: [addrDoc],
          weaverAccounts: [baseAccSeed, { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 0, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 3, updatedAt: batchPaidAt }, { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 0, yarnPoolBalanceFen: 70, depositFen: 0, prepaidYarnBalanceFen: 0, version: 4, updatedAt: batchPaidAt }],
          yarnClaims: [mkClaim("received", 3, { exportBatchId, receivedConfirmedAt: receivedMs })],
          settlementBatches: [{ _id: batchId, status: "paid", createdAt: batchCreatedAt, paidAt: batchPaidAt, totalAmountFen: 20000, items: [{ weaverId: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", amountFen: 6000, packageIds: ["pkg_seed"], status: "failed" }, { weaverId: "usr_c", weaverNo: "ZJ26901", realName: "陈清织", amountFen: 2800, packageIds: ["pkg_c"], status: "paid", paidAt: batchPaidAt }, { weaverId: "usr_clm", weaverNo: "ZJ26902", realName: "林婉织", amountFen: 11200, packageIds: ["pkg_a", "pkg_b"], status: "paid", paidAt: batchPaidAt }] }],
          ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, yarnOut, ca, aa, ba, ctrlPay, clmPay],
          auditLog: [...supAudits, { _id: "aud_0", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 0 单", createdAt: receivedMs + 1000 }, { _id: "aud_1", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 3 单", createdAt: reconcileMs }],
        },
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "supplier-yarn-batch-redacted.csv"), "\uFEFF" + [
        "批次号,申领单号,收件人,手机号,省份,城市,区县,详细地址,供应商标准编码,数量,备注",
        `${exportBatchId},${claimId},林婉织,138****1002,浙江省,杭州市,拱墅区,湖墅南路 902 号,JZH-4P-001,2,无限天真代发·ZJ26902`,
        `${exportBatchId},${claimId},林婉织,138****1002,浙江省,杭州市,拱墅区,湖墅南路 902 号,JZH-4P-002,1,无限天真代发·ZJ26902`,
      ].join("\r\n"), "utf8");
      const f4Obj = {
        policyAssumption: "F-4:allowNegativeYarnFloorFen=0(pending-final-decision)",
        sourceRef: "packages/cloud/src/kit/ledger.ts:133",
        ...(opts.includeProbeAt ? { probeAtUtcMs: opts.f4ProbeAt ?? probeMs } : {}),
        wClaimPoolBeforeClawbackFen: 70,
        controls: {
          preThresholdClaim3Rejected: "INSUFFICIENT_YARN_POOL",
          preThresholdDraft3Rejected: "INSUFFICIENT_YARN_POOL",
          belowMinQtyClaim2Rejected: "YARN_CLAIM_MIN_QTY",
          atThresholdClaim4Rejected: "INSUFFICIENT_YARN_POOL",
          sameWeekDuplicateClaimRejected: "DUPLICATE_IDEMPOTENCY_KEY",
          secondSupplierExportClaimCountZero: 0,
          cancelDispatchedClaimRejected: "INVALID_STATE_TRANSITION",
          duplicateConfirmReceivedRejected: "FORBIDDEN",
          postClaimNextWeekSkeinOverdrawRejected: "INSUFFICIENT_YARN_POOL",
          postClaimNextWeekPackOverdebitLedgerDefaultRejected: "INSUFFICIENT_YARN_POOL",
          qualityRefundYarnClawback400ToNeg330Rejected: "INSUFFICIENT_YARN_POOL",
          qualityRefundYarnClawback71ToNeg1Rejected: "INSUFFICIENT_YARN_POOL",
          invalidPositiveFloorOptionRejected: "VALIDATION_ERROR",
        },
      };
      fs.writeFileSync(path.join(tmpRun, "f4-negative-yarn-controls.json"), JSON.stringify(f4Obj), "utf8");
      fs.writeFileSync(path.join(tmpRun, "twin-chaos-state-final.json"), JSON.stringify({
        submittedOnlinePosts: specs.map((s, i) => ({ ts: baseMs + 800 + i * 10, carrierCode: "yunda", orderIds: [s.ext], trackingNos: [s.trk] })),
        cancelledTrackingNos: [],
        auditLog: specs.map((s) => ({ pathname: "/api/order/create_online_send_track_nos_and_deliver_goods", note: `booked=${s.trk}` })),
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-payout-redacted.csv"), "\uFEFF" + [
        "收款户名,收款银行账号,金额(元),备注(附订单台账批次)",
        `林织巧,621483******8821,60.00,WV-JZH-001-202701下·无限天真委托加工费·${batchId}·共1包`,
        `陈清织,621483******7761,28.00,ZJ26901-202701下·无限天真委托加工费·${batchId}·共1包`,
        `林婉织,621483******7762,112.00,ZJ26902-202701下·无限天真委托加工费·${batchId}·共2包`,
      ].join("\n") + "\n", "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-receipt-controls.json"), JSON.stringify({
        negativeControls: { missingReceiptRow: "rejected: ok", amountMismatch: "rejected: ok", wrongTargetCardSameLast4: "rejected: ok", wrongReturnedCardSameLast4: "rejected: ok", sameDayOtherBatchInMemo: "rejected: ok" },
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-return-receipt-redacted.json"), JSON.stringify({
        batchId, exportedTotalFen: 20000, batchCreatedAtUtcMs: batchCreatedAt, reconciledAtUtcMs: reconciledAt,
        receipts: [
          { weaverId: "usr_w_live_01", payeeName: "林织巧", cardNoOrMask: "621483******8821", amountFen: 6000, status: "RETURNED", returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET" },
          { weaverId: "usr_c", payeeName: "陈清织", cardNoOrMask: "621483******7761", amountFen: 2800, status: "SUCCESS", bankTxnNo: "CMB2027011701" },
          { weaverId: "usr_clm", payeeName: "林婉织", cardNoOrMask: "621483******7762", amountFen: 11200, status: "SUCCESS", bankTxnNo: "CMB2027011702" },
        ],
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "mp-console.log"), "[P105_XW_1]\n[P105_XW_2]\n", "utf8");
      fs.writeFileSync(path.join(tmpRun, "08a-step03-reviewer-card.jpg"), Buffer.concat([makeSolidPng(20, 20, [11, 21, 31]), Buffer.alloc(600, 1)]));
      fs.writeFileSync(path.join(tmpRun, "08b-step03-preview-front.jpg"), Buffer.concat([makeSolidPng(22, 22, [41, 51, 61]), Buffer.alloc(600, 2)]));
      fs.writeFileSync(path.join(tmpRun, "08c-step03-preview-side.jpg"), Buffer.concat([makeSolidPng(24, 24, [71, 81, 91]), Buffer.alloc(600, 3)]));
      fs.writeFileSync(path.join(tmpRun, "16b-step08-mp-in-transit.jpg"), Buffer.concat([makeSolidPng(26, 26, [101, 111, 121]), Buffer.alloc(600, 4)]));
      fs.writeFileSync(path.join(tmpRun, "16c-step08-mp-received.jpg"), Buffer.concat([makeSolidPng(28, 28, [131, 141, 151]), Buffer.alloc(600, 5)]));
    };

    const mkSummary = (opts = {}) => ({
      ok: true,
      runId,
      gitHead,
      externalOrderId: extCtrl,
      allowedOrderIds: [extCtrl, extA, extB],
      chain: { orderId: "ord_c", packageId: "pkg_c", settlementBatchId: batchId, returnedPayeeWeaverId: "usr_w_live_01", returnedPayeeRetainedFen: 6000 },
      branches: {
        control: { externalOrderId: extCtrl, orderId: "ord_c", packageId: "pkg_c", fulfillWeaverId: "usr_c", reviewId: "rev_c", bagCode: "BAG-C1", trackingNo: "YD601", qty: 1 },
        claimBatchA: { externalOrderId: extA, orderId: "ord_a", packageId: "pkg_a", fulfillWeaverId: "usr_clm", reviewId: "rev_a", bagCode: "BAG-A1", trackingNo: "YD602", qty: 3 },
        claimBatchB: { externalOrderId: extB, orderId: "ord_b", packageId: "pkg_b", fulfillWeaverId: "usr_clm", reviewId: "rev_b", bagCode: "BAG-B1", trackingNo: "YD603", qty: 1 },
      },
      yarnClaim: {
        claimId,
        weekKey,
        nextWeekKey: opts.nextWeekKey ?? nextWeekKey,
        ...(opts.includeProbeAt ? { step10ProbeAtMs: opts.summaryProbeAt ?? probeMs } : {}),
        exportBatchId,
        sendAddrId,
        fulfillWeaverId: "usr_clm",
      },
      clockChecks: { clockSamplingDeltaMs: 75, externalSignMs: signMs, reconcileNowMs: reconcileMs },
      previewAudit: { spy: { isMocked: false, callCount: 2, successCount: 2, failCount: 0, calls: [{ current: "http://127.0.0.1/f.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }, { current: "http://127.0.0.1/s.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }] } },
      modalAudit: { isMocked: false, callCount: 2, confirmCount: 2, cancelCount: 0, titles: ["退出审核", "退出审核"] },
      dailyReconcile: { ok: true, failedCount: 0, mismatchCount: 0, settledReadyCount: 0, reconciledWeavers: 3, mismatches: [] },
      consoleProbesVerified: ["[P105_XW_1]", "[P105_XW_2]"],
    });

    writeCrossWeekFixture({ includeProbeAt: true });
    const passWithProbe = await validateP1YarnClaimArtifacts({ runDir: tmpRun, summary: mkSummary({ includeProbeAt: true }) });
    assert.equal(passWithProbe.financialSummary.orderPaidFen, 29000);

    writeCrossWeekFixture({ includeProbeAt: false });
    const passLegacy = await validateP1YarnClaimArtifacts({ runDir: tmpRun, summary: mkSummary({ includeProbeAt: false }) });
    assert.equal(passLegacy.financialSummary.orderPaidFen, 29000);

    await assert.rejects(
      () => validateP1YarnClaimArtifacts({ runDir: tmpRun, summary: mkSummary({ includeProbeAt: false, nextWeekKey: "2027W01" }) }),
      /nextWeekKey \(2027W01\) must match Step 10 D\+7 probe CST week \(2027W02\)/,
    );

    const forgedSundayProbeMs = Date.UTC(2027, 0, 10, 15, 59, 0);
    writeCrossWeekFixture({ includeProbeAt: true, f4ProbeAt: forgedSundayProbeMs });
    await assert.rejects(
      () => validateP1YarnClaimArtifacts({ runDir: tmpRun, summary: mkSummary({ includeProbeAt: true, summaryProbeAt: forgedSundayProbeMs, nextWeekKey: "2027W01" }) }),
      /step10ProbeAtMs.*precedes settleEligibleAt/,
    );

    writeCrossWeekFixture({ includeProbeAt: false, accrueTs: signMs + 7 * 86_400_000 + 400_000 });
    await assert.rejects(
      () => validateP1YarnClaimArtifacts({ runDir: tmpRun, summary: mkSummary({ includeProbeAt: false }) }),
      /exceeds settleEligibleAt \+ 300000ms/,
    );
  } finally {
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test("P1-05 recordRunFromDirectory rejects stripping step 8 screenshots together with their references (#371)", async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-accept-p105-repo-"));
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-accept-p105-bundle-"));
  const git = (args) => execFileSync("git", args, { cwd: tmpRepo, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
  try {
    git(["init", "-q"]);
    git(["config", "user.email", "test@wxtz.local"]);
    git(["config", "user.name", "wxtz-test"]);
    for (const rel of [
      "packages/shared/src/index.ts",
      "packages/cloud/src/index.ts",
      "packages/workstation/src/index.ts",
      "packages/admin/src/index.js",
      "packages/mp-weaver/app.ts",
      ...VALIDATOR_HASH_FILES,
    ]) {
      const abs = path.join(tmpRepo, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `export const v = 1;\n`, "utf8");
    }
    git(["add", "."]);
    git(["commit", "-q", "-m", "chore: seed"]);
    const liveTree = computeWatchedTreeState(tmpRepo);

    const contract = getScenarioEvidenceContract("P1-05-yarn-claim");
    assert(contract);
    const runId = "p105-e2e-strip-01";
    const extCtrl = "6926125087248621701";
    const extA = "6926125087248621702";
    const extB = "6926125087248621703";
    const weekKey = "2026W53";
    const nextWeekKey = "2027W01";
    const claimId = `claim_usr_clm_${weekKey}`;
    const exportBatchId = `YARN_${weekKey}_20270101`;
    const batchId = "batch_20270115";
    const sendAddrId = "addr_p105_902";
    const baseMs = Date.UTC(2027, 0, 1, 2, 0, 0);
    const pickup1Ms = baseMs + 20_000;
    const pickup2Ms = baseMs + 60_000;
    const claimMs = pickup2Ms + 10_000;
    const exportMs = claimMs + 60_000;
    const receivedMs = exportMs + 3_600_000;
    const signMs = receivedMs + 3_600_000;
    const reconcileMs = signMs + 360_000;
    const d7Ms = signMs + 7 * 86_400_000 + 15_000;
    const batchCreatedAt = baseMs + 14 * 86_400_000;
    const reconciledAt = batchCreatedAt + 60_000;
    const batchPaidAt = reconciledAt + 60_000;

    const specs = [
      { key: "control", ext: extCtrl, ord: "ord_c", pkg: "pkg_c", w: "usr_c", rev: "rev_c", bag: "BAG-C1", trk: "YD701", f: "cloud://u/cf.png", s: "cloud://u/cs.png", h1: "hs_cf", h2: "hs_cs" },
      { key: "claimBatchA", ext: extA, ord: "ord_a", pkg: "pkg_a", w: "usr_clm", rev: "rev_a", bag: "BAG-A1", trk: "YD702", f: "cloud://u/af.png", s: "cloud://u/as.png", h1: "hs_af", h2: "hs_as" },
      { key: "claimBatchB", ext: extB, ord: "ord_b", pkg: "pkg_b", w: "usr_clm", rev: "rev_b", bag: "BAG-B1", trk: "YD703", f: "cloud://u/bf.png", s: "cloud://u/bs.png", h1: "hs_bf", h2: "hs_bs" },
    ];
    const claimItems = [
      { yarnCode: "YARN-WHITE-01", supplierSkuCode: "JZH-4P-001", qty: 2, unitWeightG: 50, unitCostFen: 400 },
      { yarnCode: "YARN-PINK-02", supplierSkuCode: "JZH-4P-002", qty: 1, unitWeightG: 50, unitCostFen: 420 },
    ];
    const baseAccSeed = { _id: "acc_usr_w_live_01", userId: "usr_w_live_01", payableBalanceFen: 6000, yarnPoolBalanceFen: 0, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: baseMs };
    const seedAccrue = { _id: "accrue:pkg_seed", eventType: "pkg_accrue", bizId: "pkg_seed", createdAt: baseMs, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 6000, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 6000, subAccountId: "usr_w_live_01" }] };
    const ctrlYarn = { _id: "accrue_yarn:pkg_c", eventType: "yarn_accrue_ship", bizId: "pkg_c", payeeId: "usr_c", createdAt: pickup1Ms, lines: [{ accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: "usr_c" }] };
    const ctrlShip = { _id: "ship_fee:pkg_c", eventType: "ship_fee", bizId: "pkg_c", createdAt: baseMs + 1000, lines: [{ accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 }, { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 }] };
    const aYarn = { _id: "accrue_yarn:pkg_a", eventType: "yarn_accrue_ship", bizId: "pkg_a", payeeId: "usr_clm", createdAt: pickup1Ms, lines: [{ accountCode: "EXP_MATERIAL_COST", debitFen: 1200, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 1200, subAccountId: "usr_clm" }] };
    const aShip = { _id: "ship_fee:pkg_a", eventType: "ship_fee", bizId: "pkg_a", createdAt: baseMs + 1100, lines: [{ accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 }, { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 }] };
    const bYarn = { _id: "accrue_yarn:pkg_b", eventType: "yarn_accrue_ship", bizId: "pkg_b", payeeId: "usr_clm", createdAt: pickup2Ms, lines: [{ accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: "usr_clm" }] };
    const bShip = { _id: "ship_fee:pkg_b", eventType: "ship_fee", bizId: "pkg_b", createdAt: baseMs + 1200, lines: [{ accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 }, { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 }] };
    const yarnOut = { _id: `yarn_out:${claimId}`, eventType: "yarn_out", bizId: claimId, payeeId: "usr_clm", createdAt: claimMs, lines: [{ accountCode: "LIAB_YARN_POOL", debitFen: 1530, creditFen: 0, subAccountId: "usr_clm" }, { accountCode: "LIAB_SUPPLIER_PAYABLE", debitFen: 0, creditFen: 1470 }, { accountCode: "EXP_MATERIAL_COST", debitFen: 0, creditFen: 60 }] };
    const ctrlAccrue = { _id: "accrue:pkg_c", eventType: "pkg_accrue", bizId: "pkg_c", payeeId: "usr_c", createdAt: d7Ms, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_c" }] };
    const aAccrue = { _id: "accrue:pkg_a", eventType: "pkg_accrue", bizId: "pkg_a", payeeId: "usr_clm", createdAt: d7Ms, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 8400, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 8400, subAccountId: "usr_clm" }] };
    const bAccrue = { _id: "accrue:pkg_b", eventType: "pkg_accrue", bizId: "pkg_b", payeeId: "usr_clm", createdAt: d7Ms, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: "usr_clm" }] };
    const ctrlPay = { _id: `payout:${batchId}:usr_c`, eventType: "payout", bizId: batchId, settlementBatchId: batchId, payeeId: "usr_c", createdAt: batchPaidAt, lines: [{ accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 2800, creditFen: 0, subAccountId: "usr_c" }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 2800 }] };
    const clmPay = { _id: `payout:${batchId}:usr_clm`, eventType: "payout", bizId: batchId, settlementBatchId: batchId, payeeId: "usr_clm", createdAt: batchPaidAt, lines: [{ accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 11200, creditFen: 0, subAccountId: "usr_clm" }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 11200 }] };
    const mkClaim = (status, version, extra = {}) => ({ _id: claimId, weaverId: "usr_clm", weekKey, sendAddrId, items: structuredClone(claimItems), totalQty: 3, materialsCostFen: 1220, shippingFeeFen: 250, poolDebitFen: 1530, status, version, createdAt: claimMs, ...extra });
    const manifestDoc = { _id: `yarnExport_${exportBatchId}`, kind: "yarn_export_manifest", exportBatchId, weekKey, claimIds: [claimId], skippedMissingAddressClaimIds: [], createdAt: exportMs, value: { exportBatchId, weekKey, claimIds: [claimId], skippedMissingAddressClaimIds: [], createdAt: exportMs } };
    const addrDoc = { _id: sendAddrId, ownerUserId: "usr_clm", type: "weaver_send", contactName: "林婉织", contactPhone: "138****1002", province: "浙江省", city: "杭州市", district: "拱墅区", detail: "湖墅南路 902 号" };
    const orders = (status = "paid") => [{ _id: "ord_c", externalOrderId: extCtrl, qty: 1, totalPaidFen: 5800, status }, { _id: "ord_a", externalOrderId: extA, qty: 3, totalPaidFen: 17400, status }, { _id: "ord_b", externalOrderId: extB, qty: 1, totalPaidFen: 5800, status }];
    const extIdx = specs.map((s) => ({ _id: `douyin_online:${s.ext}`, orderId: s.ord, packageId: s.pkg }));
    const offers = specs.map((s) => ({ _id: `off_${s.pkg}`, packageId: s.pkg, attemptNo: 1, weaverId: s.w, status: "accepted" }));
    const stickers = (incB) => specs.filter((s) => incB || s.key !== "claimBatchB").map((s) => ({ _id: `bs_${s.bag}`, code: s.bag, weaverId: s.w, status: "bound", boundPackageId: s.pkg }));
    const mkPkg = (s, extra = {}) => ({ _id: s.pkg, orderIds: [s.ord], externalOrderIds: [s.ext], itemsSnapshot: [{ skuCode: "TZ-SASA-01", qty: s.key === "claimBatchA" ? 3 : 1 }], assignedWeaverId: s.w, ...extra });
    const mkShip = (s, status) => ({ _id: `ship_${s.pkg}`, packageId: s.pkg, trackingNo: s.trk, status, labelVerifiedAt: baseMs + 900, pickedUpAt: s.key === "claimBatchB" ? pickup2Ms : pickup1Ms, shippingCostFen: 350 });
    const supAudits = [
      { _id: "a_exp", action: "exportSupplierYarnCsv", targetId: exportBatchId, summary: "导出江浙沪主供应商线材单 1 笔并标为 dispatched", createdAt: exportMs },
      { _id: "a_red", action: "redownloadSupplierYarnCsv", targetId: exportBatchId, summary: `重新下载线材供应商批次 ${exportBatchId} CSV（1 笔）`, createdAt: exportMs + 1000 },
      { _id: "a_exp_0", action: "exportSupplierYarnCsv", targetId: `${exportBatchId}_2`, summary: "导出江浙沪主供应商线材单 0 笔并标为 dispatched", createdAt: exportMs + 2000 },
    ];
    const wAccAfterClaim = [
      baseAccSeed,
      { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 0, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: pickup1Ms },
      { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 0, yarnPoolBalanceFen: 70, depositFen: 0, prepaidYarnBalanceFen: 0, version: 2, updatedAt: claimMs },
    ];

    fs.writeFileSync(path.join(tmpRun, "00-doctor.json"), JSON.stringify({ runId, gitHead: liveTree.gitHead, strictAuth: true, allowedOrderIds: [extCtrl, extA, extB] }), "utf8");
    fs.writeFileSync(path.join(tmpRun, "cloud.log"), "ok\n", "utf8");
    fs.writeFileSync(path.join(tmpRun, "twin.log"), "ok\n", "utf8");
    fs.writeFileSync(path.join(tmpRun, "workstation.log"), "ok\n", "utf8");
    fs.writeFileSync(path.join(tmpRun, "webhook-alerts.json"), JSON.stringify({ count: 0, received: [] }), "utf8");
    fs.writeFileSync(path.join(tmpRun, "db-snapshot-step05-pre-threshold-2skeins.json"), JSON.stringify({
      runId, gitHead: liveTree.gitHead, collections: {
        config: [], orders: orders(), orderPackages: [mkPkg(specs[0], { status: "shipped" }), mkPkg(specs[1], { status: "shipped" }), mkPkg(specs[2], { status: "making" })],
        externalOrderIndex: extIdx, dispatchOffers: offers, bagStickers: stickers(false), shipments: [mkShip(specs[0], "in_transit"), mkShip(specs[1], "in_transit")],
        users: [{ _id: "usr_clm", weaverNo: "ZJ26902", savedYarnDraft: { "YARN-WHITE-01": 2 } }],
        weaverAccounts: [baseAccSeed, { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 0, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: pickup1Ms }, { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 0, yarnPoolBalanceFen: 1200, depositFen: 0, prepaidYarnBalanceFen: 0, version: 1, updatedAt: pickup1Ms }],
        yarnClaims: [], ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip],
      },
    }), "utf8");
    fs.writeFileSync(path.join(tmpRun, "db-snapshot-step06-yarn-claimed-confirmed.json"), JSON.stringify({
      runId, gitHead: liveTree.gitHead, collections: {
        config: [], orders: orders(), orderPackages: specs.map((s) => mkPkg(s, { status: "shipped" })), externalOrderIndex: extIdx, dispatchOffers: offers,
        bagStickers: stickers(true), shipments: specs.map((s) => mkShip(s, "in_transit")), users: [{ _id: "usr_clm", weaverNo: "ZJ26902", savedYarnDraft: {} }],
        weaverAccounts: wAccAfterClaim, yarnClaims: [mkClaim("confirmed", 1)], ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, yarnOut],
      },
    }), "utf8");
    fs.writeFileSync(path.join(tmpRun, "db-snapshot-step07-supplier-batch-dispatched.json"), JSON.stringify({
      runId, gitHead: liveTree.gitHead, collections: {
        config: [manifestDoc], orders: orders(), orderPackages: specs.map((s) => mkPkg(s, { status: "shipped" })), externalOrderIndex: extIdx, dispatchOffers: offers,
        bagStickers: stickers(true), shipments: specs.map((s) => mkShip(s, "in_transit")), users: [{ _id: "usr_clm", weaverNo: "ZJ26902", savedYarnDraft: {} }], addresses: [addrDoc],
        weaverAccounts: wAccAfterClaim, yarnClaims: [mkClaim("dispatched", 2, { exportBatchId })], ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, yarnOut], auditLog: supAudits,
      },
    }), "utf8");
    fs.writeFileSync(path.join(tmpRun, "db-snapshot-step08-yarn-received.json"), JSON.stringify({
      runId, gitHead: liveTree.gitHead, collections: {
        config: [manifestDoc], orders: orders(), orderPackages: specs.map((s) => mkPkg(s, { status: "shipped" })), externalOrderIndex: extIdx, dispatchOffers: offers,
        bagStickers: stickers(true), shipments: specs.map((s) => mkShip(s, "in_transit")), weaverAccounts: wAccAfterClaim,
        yarnClaims: [mkClaim("received", 3, { exportBatchId, receivedConfirmedAt: receivedMs })], ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, yarnOut], auditLog: supAudits,
      },
    }), "utf8");
    fs.writeFileSync(path.join(tmpRun, "db-snapshot-step09-unsign-control.json"), JSON.stringify({
      runId, gitHead: liveTree.gitHead, collections: {
        config: [manifestDoc], orders: orders(), orderPackages: specs.map((s) => mkPkg(s, { status: "shipped" })), externalOrderIndex: extIdx, dispatchOffers: offers,
        bagStickers: stickers(true), shipments: specs.map((s) => mkShip(s, "in_transit")), weaverAccounts: wAccAfterClaim,
        yarnClaims: [mkClaim("received", 3, { exportBatchId, receivedConfirmedAt: receivedMs })], ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, yarnOut],
        auditLog: [...supAudits, { _id: "aud_0", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 0 单", createdAt: receivedMs + 1000 }],
      },
    }), "utf8");
    fs.writeFileSync(path.join(tmpRun, "db-snapshot-step10-d7-accrued.json"), JSON.stringify({
      runId, gitHead: liveTree.gitHead, collections: {
        config: [manifestDoc], orders: orders("fulfilled"), orderPackages: specs.map((s) => mkPkg(s, { status: "settled_ready", signedAt: signMs, settleEligibleAt: signMs + 7 * 86_400_000 })),
        externalOrderIndex: extIdx, dispatchOffers: offers, bagStickers: stickers(true), shipments: specs.map((s) => mkShip(s, "signed")),
        weaverAccounts: [baseAccSeed, { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 2800, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 2, updatedAt: d7Ms }, { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 11200, yarnPoolBalanceFen: 70, depositFen: 0, prepaidYarnBalanceFen: 0, version: 3, updatedAt: d7Ms }],
        yarnClaims: [mkClaim("received", 3, { exportBatchId, receivedConfirmedAt: receivedMs })],
        ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, yarnOut, ctrlAccrue, aAccrue, bAccrue],
        auditLog: [...supAudits, { _id: "aud_0", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 0 单", createdAt: receivedMs + 1000 }, { _id: "aud_1", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 3 单", createdAt: reconcileMs }],
      },
    }), "utf8");
    fs.writeFileSync(path.join(tmpRun, "db-snapshot-final.json"), JSON.stringify({
      runId, gitHead: liveTree.gitHead, collections: {
        config: [manifestDoc], orders: orders("fulfilled"),
        orderPackages: [{ _id: "pkg_seed", status: "settled_ready", assignedWeaverId: "usr_w_live_01" }, ...specs.map((s) => mkPkg(s, { status: "settled", signedAt: signMs, settleEligibleAt: signMs + 7 * 86_400_000, settledBatchId: batchId }))],
        externalOrderIndex: extIdx, shipments: specs.map((s) => mkShip(s, "signed")), bagStickers: stickers(true),
        photoReviews: specs.map((s) => ({ _id: s.rev, targetId: s.pkg, status: "approved", finalDecisionBy: "revacc_rev_01", photoSlots: { frontOnScaleCard: s.f, sidePlumpness: s.s }, imageHashes: [s.h1, s.h2] })),
        reviewDecisions: specs.map((s) => ({ _id: `dec_${s.rev}`, reviewId: s.rev, reviewerId: "revacc_rev_01", verdict: "pass" })),
        dispatchOffers: offers,
        users: [{ _id: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", bankCardLast4: "8821" }, { _id: "usr_c", weaverNo: "ZJ26901", realName: "陈清织", bankCardLast4: "7761" }, { _id: "usr_clm", weaverNo: "ZJ26902", realName: "林婉织", bankCardLast4: "7762", savedYarnDraft: {} }],
        addresses: [addrDoc],
        weaverAccounts: [baseAccSeed, { _id: "acc_usr_c", userId: "usr_c", payableBalanceFen: 0, yarnPoolBalanceFen: 400, depositFen: 0, prepaidYarnBalanceFen: 0, version: 3, updatedAt: batchPaidAt }, { _id: "acc_usr_clm", userId: "usr_clm", payableBalanceFen: 0, yarnPoolBalanceFen: 70, depositFen: 0, prepaidYarnBalanceFen: 0, version: 4, updatedAt: batchPaidAt }],
        yarnClaims: [mkClaim("received", 3, { exportBatchId, receivedConfirmedAt: receivedMs })],
        settlementBatches: [{ _id: batchId, status: "paid", createdAt: batchCreatedAt, paidAt: batchPaidAt, totalAmountFen: 20000, items: [{ weaverId: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", amountFen: 6000, packageIds: ["pkg_seed"], status: "failed" }, { weaverId: "usr_c", weaverNo: "ZJ26901", realName: "陈清织", amountFen: 2800, packageIds: ["pkg_c"], status: "paid", paidAt: batchPaidAt }, { weaverId: "usr_clm", weaverNo: "ZJ26902", realName: "林婉织", amountFen: 11200, packageIds: ["pkg_a", "pkg_b"], status: "paid", paidAt: batchPaidAt }] }],
        ledgerEntries: [seedAccrue, ctrlYarn, ctrlShip, aYarn, aShip, bYarn, bShip, yarnOut, ctrlAccrue, aAccrue, bAccrue, ctrlPay, clmPay],
        auditLog: [...supAudits, { _id: "aud_0", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 0 单", createdAt: receivedMs + 1000 }, { _id: "aud_1", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 3 单", createdAt: reconcileMs }],
      },
    }), "utf8");
    fs.writeFileSync(path.join(tmpRun, "supplier-yarn-batch-redacted.csv"), "\uFEFF" + [
      "批次号,申领单号,收件人,手机号,省份,城市,区县,详细地址,供应商标准编码,数量,备注",
      `${exportBatchId},${claimId},林婉织,138****1002,浙江省,杭州市,拱墅区,湖墅南路 902 号,JZH-4P-001,2,无限天真代发·ZJ26902`,
      `${exportBatchId},${claimId},林婉织,138****1002,浙江省,杭州市,拱墅区,湖墅南路 902 号,JZH-4P-002,1,无限天真代发·ZJ26902`,
    ].join("\r\n"), "utf8");
    fs.writeFileSync(path.join(tmpRun, "f4-negative-yarn-controls.json"), JSON.stringify({
      policyAssumption: "F-4:allowNegativeYarnFloorFen=0(pending-final-decision)",
      sourceRef: "packages/cloud/src/kit/ledger.ts:133",
      wClaimPoolBeforeClawbackFen: 70,
      controls: {
        preThresholdClaim3Rejected: "INSUFFICIENT_YARN_POOL", preThresholdDraft3Rejected: "INSUFFICIENT_YARN_POOL",
        belowMinQtyClaim2Rejected: "YARN_CLAIM_MIN_QTY", atThresholdClaim4Rejected: "INSUFFICIENT_YARN_POOL",
        sameWeekDuplicateClaimRejected: "DUPLICATE_IDEMPOTENCY_KEY", secondSupplierExportClaimCountZero: 0,
        cancelDispatchedClaimRejected: "INVALID_STATE_TRANSITION", duplicateConfirmReceivedRejected: "FORBIDDEN",
        postClaimNextWeekSkeinOverdrawRejected: "INSUFFICIENT_YARN_POOL", postClaimNextWeekPackOverdebitLedgerDefaultRejected: "INSUFFICIENT_YARN_POOL",
        qualityRefundYarnClawback400ToNeg330Rejected: "INSUFFICIENT_YARN_POOL", qualityRefundYarnClawback71ToNeg1Rejected: "INSUFFICIENT_YARN_POOL",
        invalidPositiveFloorOptionRejected: "VALIDATION_ERROR",
      },
    }), "utf8");
    fs.writeFileSync(path.join(tmpRun, "twin-chaos-state-final.json"), JSON.stringify({
      submittedOnlinePosts: specs.map((s, i) => ({ ts: baseMs + 800 + i * 10, carrierCode: "yunda", orderIds: [s.ext], trackingNos: [s.trk] })),
      cancelledTrackingNos: [],
      auditLog: specs.map((s) => ({ pathname: "/api/order/create_online_send_track_nos_and_deliver_goods", note: `booked=${s.trk}` })),
    }), "utf8");
    fs.writeFileSync(path.join(tmpRun, "bank-payout-redacted.csv"), "\uFEFF" + [
      "收款户名,收款银行账号,金额(元),备注(附订单台账批次)",
      `林织巧,621483******8821,60.00,WV-JZH-001-202701上·无限天真委托加工费·${batchId}·共1包`,
      `陈清织,621483******7761,28.00,ZJ26901-202701上·无限天真委托加工费·${batchId}·共1包`,
      `林婉织,621483******7762,112.00,ZJ26902-202701上·无限天真委托加工费·${batchId}·共2包`,
    ].join("\n") + "\n", "utf8");
    fs.writeFileSync(path.join(tmpRun, "bank-receipt-controls.json"), JSON.stringify({
      negativeControls: { missingReceiptRow: "rejected: ok", amountMismatch: "rejected: ok", wrongTargetCardSameLast4: "rejected: ok", wrongReturnedCardSameLast4: "rejected: ok", sameDayOtherBatchInMemo: "rejected: ok" },
    }), "utf8");
    fs.writeFileSync(path.join(tmpRun, "bank-return-receipt-redacted.json"), JSON.stringify({
      batchId, exportedTotalFen: 20000, batchCreatedAtUtcMs: batchCreatedAt, reconciledAtUtcMs: reconciledAt,
      receipts: [
        { weaverId: "usr_w_live_01", payeeName: "林织巧", cardNoOrMask: "621483******8821", amountFen: 6000, status: "RETURNED", returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET" },
        { weaverId: "usr_c", payeeName: "陈清织", cardNoOrMask: "621483******7761", amountFen: 2800, status: "SUCCESS", bankTxnNo: "CMB2027011501" },
        { weaverId: "usr_clm", payeeName: "林婉织", cardNoOrMask: "621483******7762", amountFen: 11200, status: "SUCCESS", bankTxnNo: "CMB2027011502" },
      ],
    }), "utf8");
    fs.writeFileSync(path.join(tmpRun, "mp-console.log"), "[P105_S_1]\n[P105_S_2]\n", "utf8");

    const allRequiredImages = [...new Set([
      ...contract.requiredStepEvidence.flat(),
      ...contract.requiredBundleFiles,
    ])].filter((f) => /\.(?:png|jpg|jpeg)$/i.test(f));
    allRequiredImages.forEach((imgName, idx) => {
      fs.writeFileSync(
        path.join(tmpRun, imgName),
        Buffer.concat([makeSolidPng(20 + (idx % 12), 20 + (idx % 9), [(idx * 23) % 250, (idx * 47) % 250, (idx * 71) % 250]), Buffer.alloc(600, (idx % 200) + 1)]),
      );
    });

    const writeSummary = (mutator) => {
      const steps = contract.requiredStepEvidence.map((reqFiles, idx) => ({
        step: `${idx + 1}　步骤${idx + 1}`,
        verdict: "通过",
        evidence: reqFiles.join(", "),
      }));
      const screenshots = [...allRequiredImages];
      const files = fs.readdirSync(tmpRun).filter((f) => f !== "summary.json").sort();
      const evidenceHashes = Object.fromEntries(files.map((f) => [f, sha256Hex(fs.readFileSync(path.join(tmpRun, f)))]));
      const summary = {
        ok: true,
        gitHead: liveTree.gitHead,
        shortCommit: liveTree.shortCommit,
        watchedTreeHash: liveTree.watchedTreeHash,
        watchedWorktreeClean: true,
        packageTreeHashes: liveTree.packageTreeHashes,
        runId,
        externalOrderId: extCtrl,
        allowedOrderIds: [extCtrl, extA, extB],
        chain: { orderId: "ord_c", packageId: "pkg_c", settlementBatchId: batchId, returnedPayeeWeaverId: "usr_w_live_01", returnedPayeeRetainedFen: 6000 },
        branches: {
          control: { externalOrderId: extCtrl, orderId: "ord_c", packageId: "pkg_c", fulfillWeaverId: "usr_c", reviewId: "rev_c", bagCode: "BAG-C1", trackingNo: "YD701", qty: 1 },
          claimBatchA: { externalOrderId: extA, orderId: "ord_a", packageId: "pkg_a", fulfillWeaverId: "usr_clm", reviewId: "rev_a", bagCode: "BAG-A1", trackingNo: "YD702", qty: 3 },
          claimBatchB: { externalOrderId: extB, orderId: "ord_b", packageId: "pkg_b", fulfillWeaverId: "usr_clm", reviewId: "rev_b", bagCode: "BAG-B1", trackingNo: "YD703", qty: 1 },
        },
        yarnClaim: { claimId, weekKey, nextWeekKey, exportBatchId, sendAddrId, fulfillWeaverId: "usr_clm" },
        clockChecks: { clockSamplingDeltaMs: 75, externalSignMs: signMs, reconcileNowMs: reconcileMs },
        previewAudit: { spy: { isMocked: false, callCount: 2, successCount: 2, failCount: 0, calls: [{ current: "http://127.0.0.1/f.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }, { current: "http://127.0.0.1/s.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }] } },
        modalAudit: { isMocked: false, callCount: 2, confirmCount: 2, cancelCount: 0, titles: ["退出审核", "退出审核"] },
        dailyReconcile: { ok: true, failedCount: 0, mismatchCount: 0, settledReadyCount: 0, reconciledWeavers: 3, mismatches: [] },
        consoleProbesVerified: ["[P105_S_1]", "[P105_S_2]"],
        screenshots,
        evidenceHashes,
        steps,
      };
      if (mutator) mutator(summary);
      fs.writeFileSync(path.join(tmpRun, "summary.json"), JSON.stringify(summary, null, 2), "utf8");
    };

    writeSummary();
    const okRec = await recordRunFromDirectory({ repoRoot: tmpRepo, scenarioId: "P1-05-yarn-claim", runDir: tmpRun, commitMilestone: true });
    assert.equal(okRec.receipt.outcome, "passed");
    const evalOk = evaluateAllScenarios(tmpRepo).scenarios.find((s) => s.scenarioId === "P1-05-yarn-claim");
    assert.equal(evalOk?.status, "verified");

    fs.rmSync(path.join(tmpRun, "16b-step08-mp-in-transit.jpg"));
    fs.rmSync(path.join(tmpRun, "16c-step08-mp-received.jpg"));
    writeSummary((sum) => {
      sum.screenshots = sum.screenshots.filter((s) => s !== "16b-step08-mp-in-transit.jpg" && s !== "16c-step08-mp-received.jpg");
      sum.steps[7].evidence = "db-snapshot-step08-yarn-received.json";
    });
    await assert.rejects(
      () => recordRunFromDirectory({ repoRoot: tmpRepo, scenarioId: "P1-05-yarn-claim", runDir: tmpRun, commitMilestone: true }),
      /missing required evidence file "16b-step08-mp-in-transit\.jpg"/,
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});
