import assert from "node:assert/strict";
import test from "node:test";

import { InvalidCommand, parseCommand, receiptAdvance } from "@/lib/events/command";

const key = { livemode: true, stripeAccountId: "acct_1", paymentIntentId: "pi_1" };

test("a receipt command keys one lane per payment and round-trips", () => {
  const command = receiptAdvance({ ...key, extra: "dropped" } as typeof key);
  assert.equal(command.key, "receipt:live:acct_1:pi_1");
  assert.deepEqual(command.subject, key);
  assert.deepEqual(parseCommand(JSON.stringify(command)), command);
  assert.notEqual(receiptAdvance(key).id, command.id, "each command has its own id");
});

test("the settlement producer's envelope limits hold for the longest receipt key", () => {
  const command = receiptAdvance({ livemode: false, stripeAccountId: `acct_${"x".repeat(60)}`, paymentIntentId: `pi_${"y".repeat(60)}` });
  for (const field of [command.id, command.type, command.key]) assert.ok(field.length <= 256);
});

test("an unreadable command is refused", () => {
  const valid = receiptAdvance(key);
  const bad = [
    "not json",
    "[]",
    JSON.stringify({ ...valid, type: "app_move.advance" }),
    JSON.stringify({ ...valid, id: "" }),
    JSON.stringify({ ...valid, subject: { ...key, livemode: "true" } }),
    JSON.stringify({ ...valid, subject: { ...key, paymentIntentId: 7 } }),
    JSON.stringify({ id: "x", type: "receipt.advance", key: "k" }),
  ];
  for (const body of bad) assert.throws(() => parseCommand(body), InvalidCommand, body);
});
