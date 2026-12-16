import assert from "node:assert/strict";
import test from "node:test";

import { createSerialQueue } from "./serial-queue";

test("a slow task finishes before the next one starts", async () => {
  const enqueue = createSerialQueue();
  const log: string[] = [];
  const gate = Promise.withResolvers<void>();
  const slow = enqueue(async () => {
    log.push("slow starts");
    await gate.promise;
    log.push("slow ends");
  });
  const fast = enqueue(async () => {
    log.push("fast");
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(log, ["slow starts"]);
  gate.resolve();
  await Promise.all([slow, fast]);
  assert.deepEqual(log, ["slow starts", "slow ends", "fast"]);
});

test("a failure reaches its caller and does not block the next task", async () => {
  const enqueue = createSerialQueue();
  const failed = enqueue(async () => {
    throw new Error("refused");
  });
  const next = enqueue(async () => "saved");
  await assert.rejects(failed, /refused/);
  assert.equal(await next, "saved");
});
