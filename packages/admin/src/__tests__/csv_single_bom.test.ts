import assert from "node:assert/strict";
import test from "node:test";
import { FAKE_ADMIN_JWT, createMockDom, jsonResp } from "./_domHarness.ts";

const [coreMod, inboxMod] = await Promise.all([
  "../f3b3Core.js",
  "../controllers/inboxAndSettingsController.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const { STATE, downloadTextFile } = coreMod;
const {
  executeInboxSecondary,
  handleExportBankPayout,
  handleExportYarnCsv,
  handleRedownloadYarnCsv,
} = inboxMod;

const UTF8_BOM = [0xef, 0xbb, 0xbf];

async function assertSingleBomCsv(blob: Blob, expectedTextAfterBom: string, label: string) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual(Array.from(bytes.slice(0, 3)), UTF8_BOM, `${label}: missing leading UTF-8 BOM`);
  assert.notDeepEqual(Array.from(bytes.slice(3, 6)), UTF8_BOM, `${label}: emitted double UTF-8 BOM`);
  const decoded = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.slice(3));
  assert.equal(decoded, expectedTextAfterBom, `${label}: decoded CSV text mismatch`);
  return bytes;
}

test("downloadTextFile emits exactly one UTF-8 BOM for plain, single-BOM, and double-BOM CSV inputs", async () => {
  const captured: Array<{ filename: string; blob: Blob }> = [];
  const dom = createMockDom();
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  const prevSetTimeout = globalThis.setTimeout;
  const origCreateEl = (globalThis.document as Document).createElement;

  (globalThis.document as any).createElement = () => ({
    href: "",
    download: "",
    click() {
      const last = captured[captured.length - 1];
      if (last) last.filename = this.download;
    },
  });
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    captured.push({ filename: "", blob: obj as Blob });
    return `blob:test-${captured.length}`;
  };
  URL.revokeObjectURL = () => {};
  (globalThis as any).setTimeout = () => 0;

  try {
    const body = "批次号,数量\r\nYARN_2026W48,3\r\n";
    downloadTextFile("plain.csv", body);
    downloadTextFile("single.csv", `\uFEFF${body}`);
    downloadTextFile("double.csv", `\uFEFF\uFEFF${body}`);

    assert.equal(captured.length, 3);
    await assertSingleBomCsv(captured[0]!.blob, body, "plain");
    await assertSingleBomCsv(captured[1]!.blob, body, "single-BOM");
    await assertSingleBomCsv(captured[2]!.blob, body, "double-BOM");
  } finally {
    (globalThis.document as any).createElement = origCreateEl;
    URL.createObjectURL = prevCreate;
    URL.revokeObjectURL = prevRevoke;
    globalThis.setTimeout = prevSetTimeout;
    dom.restore();
  }
});

test("yarn export/redownload and bank payout export/redownload emit single UTF-8 BOM with byte parity", async () => {
  const captured: Array<{ filename: string; blob: Blob }> = [];
  const dom = createMockDom(["yarnWeekKey", "toast", "toastText", "appRoot"]);
  dom.els.get("yarnWeekKey").value = "2026W48";
  (globalThis.document as any).querySelectorAll = () => [];

  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  const prevSetTimeout = globalThis.setTimeout;
  const prevFetch = globalThis.fetch;
  const prevToken = STATE.adminToken;
  const prevEndpointUrl = STATE.endpointUrl;
  const prevWeekKey = STATE.yarnWeekKey;

  (globalThis.document as any).createElement = () => ({
    href: "",
    download: "",
    click() {
      const last = captured[captured.length - 1];
      if (last) last.filename = this.download;
    },
  });
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    captured.push({ filename: "", blob: obj as Blob });
    return `blob:csv-${captured.length}`;
  };
  URL.revokeObjectURL = () => {};
  (globalThis as any).setTimeout = () => 0;

  const yarnBody = "批次号,申领单号\r\nYARN_2026W48,claim_01\r\n";
  const bankBody = "收款户名,收款银行账号,金额(元),备注\r\n林织巧,6214830012348821,28.00,batch_01\r\n";

  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body || "{}"));
    if (req.action === "admin.exportSupplierYarnCsv") {
      return jsonResp({ ok: true, data: { exportBatchId: "YARN_2026W48", exportedClaimCount: 1, csvContent: `\uFEFF${yarnBody}` } });
    }
    if (req.action === "admin.redownloadSupplierYarnCsv") {
      return jsonResp({ ok: true, data: { exportBatchId: "YARN_2026W48", csvContent: `\uFEFF${yarnBody}` } });
    }
    if (req.action === "admin.exportBankPayoutCsv") {
      return jsonResp({ ok: true, data: { batchId: "batch_01", payeeCount: 1, totalAmountFen: 2800, csvContent: `\uFEFF${bankBody}` } });
    }
    if (req.action === "admin.redownloadBankPayoutCsv") {
      return jsonResp({ ok: true, data: { batchId: "batch_01", csvContent: `\uFEFF${bankBody}` } });
    }
    if (req.action === "admin.overview") {
      return jsonResp({ ok: true, data: {} });
    }
    throw new Error(`Unexpected action: ${String(req.action)}`);
  }) as typeof fetch;

  STATE.adminToken = FAKE_ADMIN_JWT;
  STATE.endpointUrl = "http://127.0.0.1:1/wxtz-api";
  STATE.yarnWeekKey = "2026W48";

  try {
    await handleExportYarnCsv();
    await handleRedownloadYarnCsv();
    await handleExportBankPayout();
    await executeInboxSecondary({ id: "t_pay_1", kind: "payout", batchId: "batch_01", raw: {} });

    assert.equal(captured.length, 4);
    const yarnExp = await assertSingleBomCsv(captured[0]!.blob, yarnBody, "yarn-export");
    const yarnRed = await assertSingleBomCsv(captured[1]!.blob, yarnBody, "yarn-redownload");
    const bankExp = await assertSingleBomCsv(captured[2]!.blob, bankBody, "bank-export");
    const bankRed = await assertSingleBomCsv(captured[3]!.blob, bankBody, "bank-redownload");

    assert.deepEqual(yarnExp, yarnRed, "supplier yarn export and redownload bytes must match");
    assert.deepEqual(bankExp, bankRed, "bank payout export and redownload bytes must match");
  } finally {
    STATE.adminToken = prevToken;
    STATE.endpointUrl = prevEndpointUrl;
    STATE.yarnWeekKey = prevWeekKey;
    globalThis.fetch = prevFetch;
    URL.createObjectURL = prevCreate;
    URL.revokeObjectURL = prevRevoke;
    globalThis.setTimeout = prevSetTimeout;
    dom.restore();
  }
});
