import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";

test("Wave 1 regression: csvHotFolder skips 0-byte and freshly-written (< minFileStabilityMs) files safely", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-hotfolder-w1-"));
  try {
    fs.writeFileSync(path.join(dir, "empty_inflight.csv"), "");
    const freshPath = path.join(dir, "fresh_orders.csv");
    fs.writeFileSync(freshPath, "子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\n");
    const mtime = fs.statSync(freshPath).mtimeMs;

    const res1 = await scanAndIngestCsvHotFolder({
      hotFolderDir: dir,
      minFileStabilityMs: 1500,
      nowFn: () => mtime + 200,
    });
    assert.equal(res1.errors.length, 0);
    assert.equal(res1.ingestedFiles.length, 0);
    assert.ok(res1.warnings.some((w) => w.includes("0 字节")));
    assert.ok(res1.warnings.some((w) => w.includes("暂缓本轮扫描")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
