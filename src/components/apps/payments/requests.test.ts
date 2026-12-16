import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import {
  continueStripeSetup,
  fetchInvoicePage,
  redirectToStripeUrl,
  saveBillingSettings,
} from "./requests";

/** Capture navigations; node has no `location` of its own. */
function captureNavigation(t: TestContext): string[] {
  const visited: string[] = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { assign: (url: string) => visited.push(url) },
  });
  t.after(() => {
    if (original) {
      Object.defineProperty(globalThis, "location", original);
    } else {
      Reflect.deleteProperty(globalThis, "location");
    }
  });
  return visited;
}

test("Stripe redirects keep the path and query of a Stripe URL", (t) => {
  const visited = captureNavigation(t);
  redirectToStripeUrl("https://connect.stripe.com/setup/e/acct_1?x=1#top");
  assert.deepEqual(visited, ["https://connect.stripe.com/setup/e/acct_1?x=1#top"]);
});

test("Stripe redirects refuse anything that is not Stripe over https", (t) => {
  const visited = captureNavigation(t);
  for (const url of [
    "not a url",
    "http://connect.stripe.com/setup",
    "https://evil.example/setup",
    "https://connect.stripe.com.evil.example/setup",
    "https://evilstripe.com/setup",
  ]) {
    assert.throws(() => redirectToStripeUrl(url), /Stripe URL/, url);
  }
  assert.deepEqual(visited, []);
});

function answerWith(t: TestContext, status: number, body: unknown): RequestInit[] {
  const sent: RequestInit[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    sent.push(init ?? {});
    return new Response(JSON.stringify(body), { status });
  });
  return sent;
}

test("saving sends only the fields given", async (t) => {
  const sent = answerWith(t, 200, { status: "connected" });
  await saveBillingSettings("app_1", { progressiveBilling: false });
  assert.equal(sent[0]?.method, "PATCH");
  assert.deepEqual(JSON.parse(String(sent[0]?.body)), { progressiveBilling: false });
});

test("a refused save names the missing invoice details", async (t) => {
  answerWith(t, 400, { error: "Not ready.", supplierGaps: ["tax_id"] });
  await assert.rejects(
    saveBillingSettings("app_1", { billingMode: "merchant" }),
    /need these details first: tax id\./,
  );
});

test("error codes from Stripe setup become sentences", async (t) => {
  const visited = captureNavigation(t);
  answerWith(t, 400, { error: "oauth_failed" });
  await assert.rejects(continueStripeSetup("app_1"), /Stripe connection failed/);
  assert.deepEqual(visited, []);
});

test("server faults do not show internals", async (t) => {
  answerWith(t, 503, { error: "OpenMeter is not configured (set OPENMETER_URL)" });
  await assert.rejects(
    fetchInvoicePage("app_1", 1),
    /^Error: Could not load invoices\.$/,
  );
});
