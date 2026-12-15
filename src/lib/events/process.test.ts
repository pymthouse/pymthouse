import assert from "node:assert/strict";
import test from "node:test";

import { receiptAdvance } from "@/lib/events/command";
import {
  ATTEMPT_HEADER,
  DELAY_TOPICS,
  delayTopicFor,
  DLQ_TOPIC,
  DUE_AT_HEADER,
  ERROR_HEADER,
  MAX_ATTEMPTS,
  retryDelayMs,
} from "@/lib/events/delivery";
import type { CommandOutcome } from "@/lib/events/handlers";
import { processMessage, type ProcessDeps } from "@/lib/events/process";

const NOW = new Date("2026-12-07T12:00:00Z");
const command = receiptAdvance({ livemode: true, stripeAccountId: "acct_1", paymentIntentId: "pi_1" });
const value = JSON.stringify(command);

function deps(handle: ProcessDeps["handle"]) {
  const warnings: string[] = [];
  return { warnings, deps: { now: () => NOW, handle, warn: (message: string) => warnings.push(message) } satisfies ProcessDeps };
}

const answer = (outcome: CommandOutcome) => async () => outcome;

test("the delay topic is the longest that does not overshoot the wait", () => {
  assert.equal(delayTopicFor(0).delayMs, 60_000);
  assert.equal(delayTopicFor(14 * 60_000).delayMs, 60_000);
  assert.equal(delayTopicFor(15 * 60_000).delayMs, 15 * 60_000);
  assert.equal(delayTopicFor(6 * 60 * 60_000).delayMs, 60 * 60_000);
  // Every retry wait is exactly one topic's delay, so a retry is never late by a hop.
  for (let failures = 1; failures < MAX_ATTEMPTS; failures += 1) {
    assert.ok(DELAY_TOPICS.some(({ delayMs }) => delayMs === retryDelayMs(failures)));
  }
});

test("a message not yet due is left where it is", async () => {
  const { deps: d } = deps(() => assert.fail("not handled"));
  const at = new Date(NOW.getTime() + 30_000);
  assert.deepEqual(await processMessage({ key: command.key, value, headers: { [DUE_AT_HEADER]: at.toISOString() } }, d), {
    kind: "not_due",
    at,
  });
});

test("a done command is acknowledged with nothing to publish", async () => {
  const { deps: d } = deps(answer({ status: "done" }));
  assert.deepEqual(await processMessage({ key: command.key, value, headers: {} }, d), { kind: "ack", publish: [] });
});

test("a command that must wait is re-published to the delay topic, due after that topic's delay", async () => {
  const at = new Date(NOW.getTime() + 2 * 60 * 60_000);
  const { deps: d } = deps(answer({ status: "later", at }));
  const step = await processMessage({ key: command.key, value, headers: { [ATTEMPT_HEADER]: "2" } }, d);
  assert.deepEqual(step, {
    kind: "ack",
    publish: [
      {
        topic: "pymthouse.commands.delay.1h.v1",
        key: command.key,
        value,
        headers: { [DUE_AT_HEADER]: new Date(NOW.getTime() + 60 * 60_000).toISOString(), [ATTEMPT_HEADER]: "2" },
      },
    ],
  });
});

test("a failing handler is retried through the delay topics, then dead-lettered", async () => {
  const { deps: d, warnings } = deps(async () => {
    throw new Error("database down");
  });
  const first = await processMessage({ key: command.key, value, headers: {} }, d);
  assert.equal(first.kind === "ack" && first.publish[0].topic, "pymthouse.commands.delay.1m.v1");
  assert.equal(first.kind === "ack" && first.publish[0].headers[ATTEMPT_HEADER], "1");

  const last = await processMessage({ key: command.key, value, headers: { [ATTEMPT_HEADER]: String(MAX_ATTEMPTS - 1) } }, d);
  assert.equal(last.kind === "ack" && last.publish[0].topic, DLQ_TOPIC);
  assert.match(last.kind === "ack" ? last.publish[0].headers[ERROR_HEADER] : "", /database down/);
  assert.equal(warnings.at(-1), "command dead-lettered: its handler kept failing");
});

test("an unreadable command goes straight to the DLQ", async () => {
  const { deps: d } = deps(() => assert.fail("not handled"));
  const step = await processMessage({ key: "k", value: "{}", headers: {} }, d);
  assert.equal(step.kind === "ack" && step.publish[0].topic, DLQ_TOPIC);
});
