import assert from "node:assert/strict";
import { test } from "node:test";

import { firstFound } from "./first-found";

const down = () => Promise.reject(new Error("down"));

test("firstFound does not wait for a stalled answer, or fail for a failed one", async () => {
  const stalled = new Promise<null>(() => undefined);
  assert.equal(
    await firstFound([stalled, down(), Promise.resolve(null), Promise.resolve("a")]),
    "a",
  );
});

test("firstFound gives null only when every answer is null", async () => {
  assert.equal(await firstFound([]), null);
  assert.equal(await firstFound([Promise.resolve(null)]), null);
  await assert.rejects(firstFound([Promise.resolve(null), down()]), /down/);
  const failed = await firstFound([Promise.reject(undefined)]).then(
    () => false,
    () => true,
  );
  assert.equal(failed, true);
});
