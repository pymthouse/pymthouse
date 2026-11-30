import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { verifyPaymentWebhook } from "../../../docs/examples/verify-payment-webhook.mjs";
import { parseEventPage } from "./events";
import { MAX_ATTEMPTS, retryDelaySeconds } from "./delivery";
import { parseWebhookUrl, postPaymentWebhook, signNotification, subscriptionSecret } from "./webhook";

test("tenant receiver verifies exact raw bytes and rejects stale, altered and foreign signatures", () => {
  const root = randomBytes(32);
  const nonce = randomUUID();
  const secret = subscriptionSecret(root, "app-a", nonce);
  const raw = Buffer.from('{ "memo": "café" }');
  const timestamp = 1800000000;
  const header = signNotification(secret, raw.toString(), timestamp);
  assert.ok(verifyPaymentWebhook(raw, header, secret, timestamp));
  assert.ok(!verifyPaymentWebhook(Buffer.from(JSON.stringify(JSON.parse(raw.toString()))), header, secret, timestamp));
  assert.ok(!verifyPaymentWebhook(raw, header, secret, timestamp + 301));
  assert.ok(!verifyPaymentWebhook(raw, header, subscriptionSecret(root, "app-b", nonce), timestamp));
  assert.ok(!verifyPaymentWebhook(raw, "invalid", secret, timestamp));
});

test("retry schedule is bounded and doubles after each of five failures", () => {
  assert.deepEqual(Array.from({ length: MAX_ATTEMPTS - 1 }, (_, i) => retryDelaySeconds(i + 1)),
    [30, 60, 120, 240, 480]);
});

test("cursors are signed-int64-safe exclusive decimal positions and page sizes are bounded", () => {
  assert.deepEqual(parseEventPage(new URLSearchParams()), { after: 0n, limit: 50 });
  for (const input of ["after=-1", "after=01", "after=1e2", "after=9223372036854775808", "limit=0", "limit=101"]) {
    assert.equal(parseEventPage(new URLSearchParams(input)), null);
  }
});

test("delivery validates HTTPS and rejects local destinations before opening a socket", async () => {
  assert.equal(parseWebhookUrl("http://example.com/"), null);
  assert.equal(parseWebhookUrl("https://user@example.com/hook"), null);
  await assert.rejects(postPaymentWebhook("https://127.0.0.1/receive", "{}", "unused"));
});
