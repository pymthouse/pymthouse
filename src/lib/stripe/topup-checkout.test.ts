import assert from "node:assert/strict";
import test from "node:test";

import {
  assertTopUpAmount,
  createOwnerTopUpCheckoutSession,
  createPlatformTopUpCheckout,
  parseTopUpAmountUsd,
  parseTopUpCheckoutSessionCompleted,
  platformStripeKey,
  resolveTopUpReturnUrl,
  topUpGrantIdempotencyKey,
  TOP_UP_MAX_USD_MICROS,
  TOP_UP_MIN_USD_MICROS,
} from "@/lib/stripe/topup-checkout";

test("parseTopUpAmountUsd converts dollar input to USD micros", () => {
  assert.deepEqual(parseTopUpAmountUsd("25"), { ok: true, amountUsdMicros: 25_000_000n });
  assert.deepEqual(parseTopUpAmountUsd("25.00"), { ok: true, amountUsdMicros: 25_000_000n });
  assert.deepEqual(parseTopUpAmountUsd("1.5"), { ok: true, amountUsdMicros: 1_500_000n });
  assert.deepEqual(parseTopUpAmountUsd(100), { ok: true, amountUsdMicros: 100_000_000n });
});

test("parseTopUpAmountUsd enforces the $1–$10,000 window", () => {
  assert.deepEqual(parseTopUpAmountUsd("1"), { ok: true, amountUsdMicros: TOP_UP_MIN_USD_MICROS });
  assert.deepEqual(parseTopUpAmountUsd("10000"), {
    ok: true,
    amountUsdMicros: TOP_UP_MAX_USD_MICROS,
  });
  assert.equal(parseTopUpAmountUsd("0.99").ok, false);
  assert.equal(parseTopUpAmountUsd("10000.01").ok, false);
});

test("parseTopUpAmountUsd rejects malformed input", () => {
  for (const bad of ["", "abc", "-5", "1.234", "$25", "25,000", null, undefined, {}]) {
    assert.equal(parseTopUpAmountUsd(bad).ok, false, `expected rejection for ${JSON.stringify(bad)}`);
  }
  assert.equal(parseTopUpAmountUsd(Number.POSITIVE_INFINITY).ok, false);
});

test("topUpGrantIdempotencyKey is stable per Checkout session", () => {
  assert.equal(topUpGrantIdempotencyKey("cs_test_123"), "topup:cs_test_123");
  assert.equal(topUpGrantIdempotencyKey(" cs_test_123 "), "topup:cs_test_123");
  // Idempotent charge on retry: the same session always maps to the same key.
  assert.equal(
    topUpGrantIdempotencyKey("cs_test_123"),
    topUpGrantIdempotencyKey("cs_test_123"),
  );
});

test("resolveTopUpReturnUrl allows https and localhost, falls back otherwise", () => {
  const fallback = "https://pymthouse.example/billing";
  assert.equal(
    resolveTopUpReturnUrl("https://dash.partner.example/wallet", fallback),
    "https://dash.partner.example/wallet",
  );
  assert.equal(
    resolveTopUpReturnUrl("http://localhost:3001/billing", fallback),
    "http://localhost:3001/billing",
  );
  assert.equal(resolveTopUpReturnUrl("http://evil.example/x", fallback), fallback);
  assert.equal(resolveTopUpReturnUrl("javascript:alert(1)", fallback), fallback);
  assert.equal(resolveTopUpReturnUrl("not a url", fallback), fallback);
  assert.equal(resolveTopUpReturnUrl(undefined, fallback), fallback);
});

function topUpEventBody(overrides: {
  session?: Record<string, unknown>;
  metadata?: Record<string, unknown> | null;
  type?: string;
}): string {
  const metadata =
    overrides.metadata === null
      ? undefined
      : {
          pymthouse_topup: "1",
          owner_user_id: "user_1",
          client_id: "app_pub_1",
          amount_usd_micros: "25000000",
          ...overrides.metadata,
        };
  return JSON.stringify({
    type: overrides.type ?? "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_abc",
        mode: "payment",
        payment_status: "paid",
        amount_total: 2500,
        currency: "usd",
        metadata,
        ...overrides.session,
      },
    },
  });
}

test("parseTopUpCheckoutSessionCompleted extracts a paid top-up", () => {
  assert.deepEqual(parseTopUpCheckoutSessionCompleted(topUpEventBody({})), {
    sessionId: "cs_test_abc",
    ownerUserId: "user_1",
    clientId: "app_pub_1",
    amountUsdMicros: 25_000_000n,
  });
});

test("parseTopUpCheckoutSessionCompleted settles async_payment_succeeded", () => {
  assert.deepEqual(
    parseTopUpCheckoutSessionCompleted(
      topUpEventBody({ type: "checkout.session.async_payment_succeeded" }),
    ),
    {
      sessionId: "cs_test_abc",
      ownerUserId: "user_1",
      clientId: "app_pub_1",
      amountUsdMicros: 25_000_000n,
    },
  );
});

test("parseTopUpCheckoutSessionCompleted ignores non-top-up sessions", () => {
  // Setup-mode Checkout (payment-method save) must never credit.
  assert.equal(
    parseTopUpCheckoutSessionCompleted(
      topUpEventBody({ session: { mode: "setup", payment_status: "no_payment_required" } }),
    ),
    null,
  );
  // Unpaid async payment methods settle later via checkout.session.async_payment_succeeded.
  assert.equal(
    parseTopUpCheckoutSessionCompleted(
      topUpEventBody({ session: { payment_status: "unpaid" } }),
    ),
    null,
  );
  // Foreign metadata (not created by the wallet route).
  assert.equal(parseTopUpCheckoutSessionCompleted(topUpEventBody({ metadata: null })), null);
  // Wrong event type.
  assert.equal(
    parseTopUpCheckoutSessionCompleted(topUpEventBody({ type: "checkout.session.expired" })),
    null,
  );
  // Malformed JSON.
  assert.equal(parseTopUpCheckoutSessionCompleted("{nope"), null);
});

test("parseTopUpCheckoutSessionCompleted refuses amount mismatches", () => {
  // Metadata says $25 but Stripe charged $99 — refuse to credit either number.
  assert.equal(
    parseTopUpCheckoutSessionCompleted(
      topUpEventBody({ session: { amount_total: 9900 } }),
    ),
    null,
  );
  // Missing / non-integer amount_total.
  assert.equal(
    parseTopUpCheckoutSessionCompleted(topUpEventBody({ session: { amount_total: null } })),
    null,
  );
  assert.equal(
    parseTopUpCheckoutSessionCompleted(topUpEventBody({ session: { amount_total: 25.5 } })),
    null,
  );
});

test("parseTopUpCheckoutSessionCompleted requires owner or external identity with client", () => {
  assert.equal(
    parseTopUpCheckoutSessionCompleted(topUpEventBody({ metadata: { owner_user_id: "" } })),
    null,
  );
  assert.equal(
    parseTopUpCheckoutSessionCompleted(topUpEventBody({ metadata: { client_id: "" } })),
    null,
  );
  // Both owner and external is ambiguous — refuse.
  assert.equal(
    parseTopUpCheckoutSessionCompleted(
      topUpEventBody({
        metadata: {
          owner_user_id: "user_1",
          external_user_id: "eu_1",
        },
      }),
    ),
    null,
  );
});

test("parseTopUpCheckoutSessionCompleted extracts a merchant end-user top-up", () => {
  assert.deepEqual(
    parseTopUpCheckoutSessionCompleted(
      topUpEventBody({
        metadata: {
          owner_user_id: undefined,
          external_user_id: "eu_merchant_1",
        },
      }),
    ),
    {
      sessionId: "cs_test_abc",
      externalUserId: "eu_merchant_1",
      clientId: "app_pub_1",
      amountUsdMicros: 25_000_000n,
    },
  );
});

test("parseTopUpCheckoutSessionCompleted requires usd currency", () => {
  assert.equal(
    parseTopUpCheckoutSessionCompleted(topUpEventBody({ session: { currency: "eur" } })),
    null,
  );
  assert.equal(
    parseTopUpCheckoutSessionCompleted(topUpEventBody({ session: { currency: null } })),
    null,
  );
});

function stubStripe(t: { after: (fn: () => void) => void }, respond: () => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return respond();
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

const CHECKOUT_INPUT = {
  apiKey: "sk_test_x",
  amountUsdMicros: 25_000_000n,
  metadata: { client_id: "app_default", external_user_id: "builder_1" },
  successUrl: "https://pymthouse.test/billing?topup=succeeded",
  cancelUrl: "https://pymthouse.test/billing",
  idempotencyKey: "pymthouse-builder-topup:builder_1:k1",
};

test("a platform top-up Checkout carries its metadata on the session and the PaymentIntent", async (t) => {
  const calls = stubStripe(t, () => Response.json({ id: " cs_1 ", url: "https://checkout.stripe.test/s" }));
  const result = await createPlatformTopUpCheckout({ ...CHECKOUT_INPUT, stripeCustomerId: "cus_1" });
  assert.deepEqual(result, { checkoutUrl: "https://checkout.stripe.test/s", sessionId: "cs_1", amountUsdMicros: "25000000" });
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, "https://api.stripe.com/v1/checkout/sessions");
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer sk_test_x");
  assert.equal(headers["Idempotency-Key"], "pymthouse-builder-topup:builder_1:k1");
  const body = new URLSearchParams(String(call.init.body));
  assert.equal(body.get("mode"), "payment");
  assert.equal(body.get("line_items[0][price_data][unit_amount]"), "2500");
  assert.equal(body.get("customer"), "cus_1");
  for (const scope of ["metadata", "payment_intent_data[metadata]"]) {
    assert.equal(body.get(`${scope}[pymthouse_topup]`), "1");
    assert.equal(body.get(`${scope}[amount_usd_micros]`), "25000000");
    assert.equal(body.get(`${scope}[external_user_id]`), "builder_1");
  }
});

test("a platform top-up Checkout fails closed when Stripe refuses or sends no URL", async (t) => {
  let answer = new Response("declined", { status: 402 });
  stubStripe(t, () => answer);
  await assert.rejects(createPlatformTopUpCheckout(CHECKOUT_INPUT), /STRIPE_CHECKOUT_CREATE_FAILED/);
  answer = Response.json({ id: "cs_2" });
  await assert.rejects(createPlatformTopUpCheckout(CHECKOUT_INPUT), /URL unavailable/);
});

test("assertTopUpAmount refuses amounts out of range or not in whole cents", () => {
  assertTopUpAmount(TOP_UP_MIN_USD_MICROS);
  assert.throws(() => assertTopUpAmount(TOP_UP_MIN_USD_MICROS - 1n), /out of range/);
  assert.throws(() => assertTopUpAmount(TOP_UP_MAX_USD_MICROS + 10_000n), /out of range/);
  assert.throws(() => assertTopUpAmount(1_000_001n), /whole-cent/);
});

function withStripeKey(t: { after: (fn: () => void) => void }, key: string | undefined) {
  const saved = { secret: process.env.STRIPE_SECRET_KEY, api: process.env.STRIPE_API_KEY };
  process.env.STRIPE_SECRET_KEY = key ?? "";
  delete process.env.STRIPE_API_KEY;
  t.after(() => {
    for (const [name, value] of [["STRIPE_SECRET_KEY", saved.secret], ["STRIPE_API_KEY", saved.api]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

test("the platform Stripe key's mode is its plane", (t) => {
  withStripeKey(t, "sk_test_abc");
  assert.deepEqual(platformStripeKey(), { apiKey: "sk_test_abc", livemode: false });
  process.env.STRIPE_SECRET_KEY = "sk_live_abc";
  assert.deepEqual(platformStripeKey(), { apiKey: "sk_live_abc", livemode: true });
  process.env.STRIPE_SECRET_KEY = "";
  assert.equal(platformStripeKey(), null);
});

test("an owner top-up is refused before Stripe is asked without ids, a whole-cent amount or a platform key", async (t) => {
  const calls = stubStripe(t, () => Response.json({}));
  withStripeKey(t, undefined);
  const input = { ownerUserId: "owner_1", publicClientId: "app_1", amountUsdMicros: 25_000_000n };
  await assert.rejects(createOwnerTopUpCheckoutSession({ ...input, ownerUserId: " " }), /are required/);
  await assert.rejects(createOwnerTopUpCheckoutSession({ ...input, amountUsdMicros: 25_000_001n }), /whole-cent/);
  await assert.rejects(createOwnerTopUpCheckoutSession(input), /STRIPE_SECRET_KEY not configured/);
  assert.equal(calls.length, 0);
});
