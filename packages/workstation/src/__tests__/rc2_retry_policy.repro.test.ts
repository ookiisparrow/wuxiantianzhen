import assert from "node:assert/strict";
import test from "node:test";
import { WorkstationTaskQueue } from "../taskQueue.ts";

void test("RC2-a: create_product 遇瞬时超时不得自动重试以免重复建品", async () => {
  let execCalls = 0;
  let now = 1_764_200_000_000;

  const queue = new WorkstationTaskQueue({
    queuePath: null,
    retryBackoffMs: [10, 20, 30],
    nowFn: () => now,
    executor: async () => {
      execCalls++;
      throw new Error("CDP_EVAL_TIMEOUT: clone page timed out after submit click");
    },
  });

  try {
    queue.enqueue({
      kind: "create_product",
      idempotencyKey: "create_product:TZ-RC2A-01",
      payload: { skuCode: "TZ-RC2A-01" },
    });

    await queue.drain();
    // 推进时钟模拟自动重试到期
    now += 60_000;
    await queue.drain();

    const snap = queue.getSnapshot();
    const task = snap.tasks[0];
    assert.ok(task, "应存在建品任务记录");
    assert.equal(execCalls, 1, "不可幂等的 create_product 失败后不得自动二次执行，避免重复建品");
    assert.equal(task.status, "dead_letter", "create_product 失败后应直接进入 dead_letter 等待人工核对");
  } finally {
    queue.dispose();
  }
});
