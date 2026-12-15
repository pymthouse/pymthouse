import assert from "node:assert/strict";
import test from "node:test";

import { receiptAdvance } from "@/lib/events/command";
import { CommandPublishError, settlementIngressPublisher } from "@/lib/events/publish";

const command = receiptAdvance({ livemode: false, stripeAccountId: "platform", paymentIntentId: "pi_1" });

function withIngress<T>(url: string | undefined, secret: string | undefined, run: () => Promise<T>): Promise<T> {
  const previous = { url: process.env.SETTLEMENT_COMMAND_URL, secret: process.env.SETTLEMENT_COMMAND_SECRET };
  const set = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  set("SETTLEMENT_COMMAND_URL", url);
  set("SETTLEMENT_COMMAND_SECRET", secret);
  return run().finally(() => {
    set("SETTLEMENT_COMMAND_URL", previous.url);
    set("SETTLEMENT_COMMAND_SECRET", previous.secret);
  });
}

test("each command is posted to the settlement producer with its bearer secret", async () => {
  const posts: { url: string; init: RequestInit }[] = [];
  const publish = settlementIngressPublisher(async (url, init) => {
    posts.push({ url: String(url), init: init ?? {} });
    return new Response("{}", { status: 200 });
  });
  await withIngress("https://settlement.test/requests/pymthouse", "s3cret", () => publish([command]));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "https://settlement.test/requests/pymthouse");
  assert.equal(new Headers(posts[0].init.headers).get("authorization"), "Bearer s3cret");
  assert.deepEqual(JSON.parse(String(posts[0].init.body)), command);
});

test("nothing to publish needs no configuration", async () => {
  await withIngress(undefined, undefined, () => settlementIngressPublisher(async () => assert.fail("no post"))([]));
});

test("a refusal, a network failure or missing configuration throws", async () => {
  const refused = settlementIngressPublisher(async () => new Response("", { status: 503 }));
  await withIngress("https://settlement.test", "s", () => assert.rejects(refused([command]), CommandPublishError));
  const down = settlementIngressPublisher(async () => {
    throw new TypeError("fetch failed");
  });
  await withIngress("https://settlement.test", "s", () => assert.rejects(down([command]), /fetch failed/));
  await withIngress(undefined, "s", () => assert.rejects(refused([command]), /SETTLEMENT_COMMAND_URL/));
});
