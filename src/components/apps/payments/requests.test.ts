import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { redirectToStripeConnectUrl } from "./requests";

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

test("onboarding redirects keep the path and query of a Stripe URL", (t) => {
  const visited = captureNavigation(t);
  redirectToStripeConnectUrl("https://connect.stripe.com/setup/e/acct_1?x=1#top");
  assert.deepEqual(visited, ["https://connect.stripe.com/setup/e/acct_1?x=1#top"]);
});

test("onboarding redirects refuse anything that is not Stripe over https", (t) => {
  const visited = captureNavigation(t);
  for (const url of [
    "not a url",
    "http://connect.stripe.com/setup",
    "https://evil.example/setup",
    "https://connect.stripe.com.evil.example/setup",
    "https://evilstripe.com/setup",
  ]) {
    assert.throws(() => redirectToStripeConnectUrl(url), /Connect URL/, url);
  }
  assert.deepEqual(visited, []);
});
