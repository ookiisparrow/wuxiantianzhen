import assert from "node:assert/strict";
import test from "node:test";
import { buildExportTriggerScriptSnippet } from "../ego/exportCenterDriver.ts";

void test("RC7-a: 导出中心轮询未命中目标 taskId 时不得静默回退下载 list[0] 的历史旧文件", async () => {
  const calledUrls: string[] = [];
  const fakeWindow = {
    __vc_is_render__: false,
    setInterval,
    clearInterval,
    setTimeout: (fn: () => void) => setTimeout(fn, 1),
    clearTimeout,
    fetch: async (url: string) => {
      calledUrls.push(String(url));
      if (url.includes("ExportSettlementList")) {
        const body = { code: 0, data: { taskId: "new_bill_task_999" } };
        const jsonText = JSON.stringify(body);
        return {
          status: 200,
          redirected: false,
          url,
          headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? "application/json" : null) },
          text: async () => jsonText,
          json: async () => body,
          arrayBuffer: async () => new TextEncoder().encode(jsonText).buffer,
        };
      }
      if (url.includes("ListExportSettlementTask")) {
        const body = {
          code: 0,
          data: {
            list: [
              {
                taskId: "old_unrelated_task_111",
                status: 60,
                downloadUrl: "https://fxg.jinritemai.com/old_last_month_bills.xlsx",
                fileName: "old_last_month_bills.xlsx",
              },
            ],
          },
        };
        const jsonText = JSON.stringify(body);
        return {
          status: 200,
          redirected: false,
          url,
          headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? "application/json" : null) },
          text: async () => jsonText,
          json: async () => body,
          arrayBuffer: async () => new TextEncoder().encode(jsonText).buffer,
        };
      }
      const fakeXlsx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
      return {
        status: 200,
        redirected: false,
        url,
        headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? "application/octet-stream" : null) },
        text: async () => "",
        json: async () => ({}),
        arrayBuffer: async () => fakeXlsx.buffer,
      };
    },
  };

  const snippet = buildExportTriggerScriptSnippet({
    reportKind: "shipping_bills",
    startSec: 1_760_000_000,
    endSec: 1_760_100_000,
    saveDir: "/tmp",
    maxPollTries: 1,
    pollDelayMs: 0,
  });

  const runner = new Function(
    "window",
    "document",
    "location",
    "localStorage",
    "setTimeout",
    "AbortController",
    "btoa",
    "TextDecoder",
    `return ${snippet};`,
  ) as (...args: unknown[]) => Promise<{ ok: boolean; status: string; taskId?: string; fileName?: string }>;

  const result = await runner(
    fakeWindow,
    { querySelectorAll: () => [], body: { innerText: "" } },
    { href: "https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping", origin: "https://fxg.jinritemai.com" },
    { getItem: () => null },
    (fn: () => void) => setTimeout(fn, 1),
    AbortController,
    (s: string) => Buffer.from(s, "binary").toString("base64"),
    TextDecoder,
  );

  assert.notEqual(
    result.status,
    "downloaded",
    "目标 taskId (new_bill_task_999) 未出现在导出列表时，不得回退下载 list[0] 的历史旧文件",
  );
  assert.equal(
    calledUrls.some((u) => u.includes("old_last_month_bills.xlsx")),
    false,
    "不得请求无关旧任务的下载链接",
  );
});
