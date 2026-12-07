import test from "node:test";
import assert from "node:assert/strict";

import { __setBalanceAuthorityForTests } from "@/lib/clearinghouse/authority";
import { __setWalletMoveStartedForTests } from "@/lib/clearinghouse/wallet-move-state";
import { __setTryAutoTopUpIfEnabledForTests } from "@/lib/stripe/auto-topup";

import {
  enforceMintAllowanceGate,
  isM2mOwnerSignJobRequest,
  isMintUserSignerTokenRequest,
  mintAllowanceGateDecision,
  mintSignerJwtForExternalUser,
  MintUserSignerTokenError,
  refuseMovedSigning,
  refuseMovedWallet,
} from "./mint-user-signer-token";

function params(entries: Record<string, string>): URLSearchParams {
  return new URLSearchParams(entries);
}

test("isMintUserSignerTokenRequest matches sign:mint_user_token client_credentials", () => {
  assert.equal(
    isMintUserSignerTokenRequest(
      params({
        grant_type: "client_credentials",
        scope: "sign:mint_user_token",
      }),
    ),
    true,
  );
});

test("isM2mOwnerSignJobRequest matches sign:job without external_user_id", () => {
  assert.equal(
    isM2mOwnerSignJobRequest(
      params({
        grant_type: "client_credentials",
        scope: "sign:job",
      }),
    ),
    true,
  );
});

test("isM2mOwnerSignJobRequest rejects when external_user_id is present", () => {
  assert.equal(
    isM2mOwnerSignJobRequest(
      params({
        grant_type: "client_credentials",
        scope: "sign:job",
        external_user_id: "user-123",
      }),
    ),
    false,
  );
});

test("isM2mOwnerSignJobRequest rejects sign:mint_user_token path", () => {
  assert.equal(
    isM2mOwnerSignJobRequest(
      params({
        grant_type: "client_credentials",
        scope: "sign:mint_user_token sign:job",
      }),
    ),
    false,
  );
  assert.equal(
    isMintUserSignerTokenRequest(
      params({
        grant_type: "client_credentials",
        scope: "sign:mint_user_token sign:job",
      }),
    ),
    true,
  );
});

test("isM2mOwnerSignJobRequest rejects admin-only scopes", () => {
  assert.equal(
    isM2mOwnerSignJobRequest(
      params({
        grant_type: "client_credentials",
        scope: "users:write",
      }),
    ),
    false,
  );
});

test("mintAllowanceGateDecision bypasses when hosted billing is disabled", () => {
  assert.equal(
    mintAllowanceGateDecision(null, false),
    null,
  );
  assert.equal(
    mintAllowanceGateDecision(
      {
        hasAccess: false,
        balanceUsdMicros: "0",
        consumedUsdMicros: "0",
        lifetimeGrantedUsdMicros: "0",
      },
      false,
    ),
    null,
  );
});

test("mintAllowanceGateDecision rejects unconfirmed allowance when hosted billing is enabled", () => {
  assert.deepEqual(mintAllowanceGateDecision(null, true), {
    code: "billing_unavailable",
    message: "Billing allowance could not be confirmed",
    reason: "billing_unavailable",
  });
});

test("mintAllowanceGateDecision rejects exhausted allowance when hosted billing is enabled", () => {
  assert.deepEqual(
    mintAllowanceGateDecision(
      {
        hasAccess: false,
        balanceUsdMicros: "0",
        consumedUsdMicros: "5000000",
        lifetimeGrantedUsdMicros: "5000000",
      },
      true,
    ),
    {
      code: "trial_credits_exhausted",
      message: "Payment method required",
      reason: "no_payment_method",
    },
  );
});

test("mintAllowanceGateDecision allows positive Konnect credit balance", () => {
  assert.equal(
    mintAllowanceGateDecision(
      {
        hasAccess: true,
        balanceUsdMicros: "44780000",
        consumedUsdMicros: "5220000",
        lifetimeGrantedUsdMicros: "50000000",
      },
      true,
    ),
    null,
  );
});

test("mintAllowanceGateDecision allows 1-micro and 34-micro remainders", () => {
  assert.equal(
    mintAllowanceGateDecision(
      {
        hasAccess: true,
        balanceUsdMicros: "1",
        consumedUsdMicros: "4999999",
        lifetimeGrantedUsdMicros: "5000000",
      },
      true,
    ),
    null,
  );
  assert.equal(
    mintAllowanceGateDecision(
      {
        hasAccess: false, // stale flag must not override positive micros
        balanceUsdMicros: "34",
        consumedUsdMicros: "4999966",
        lifetimeGrantedUsdMicros: "5000000",
      },
      true,
    ),
    null,
  );
});

test("mintAllowanceGateDecision rejects zero micros even when hasAccess is stale true", () => {
  assert.deepEqual(
    mintAllowanceGateDecision(
      {
        hasAccess: true,
        balanceUsdMicros: "0",
        consumedUsdMicros: "5000000",
        lifetimeGrantedUsdMicros: "5000000",
      },
      true,
    ),
    {
      code: "trial_credits_exhausted",
      message: "Payment method required",
      reason: "no_payment_method",
    },
  );
});

test("mintAllowanceGateDecision allows zero spendable when overage invoicing is enabled", () => {
  assert.equal(
    mintAllowanceGateDecision(
      {
        hasAccess: false,
        balanceUsdMicros: "0",
        consumedUsdMicros: "5000000",
        lifetimeGrantedUsdMicros: "5000000",
      },
      true,
      { allowsOverageInvoicing: true },
    ),
    null,
  );
});
test("enforceMintAllowanceGate throws billing_unavailable when allowance is null in test env", () => {
  const previousUrl = process.env.OPENMETER_URL;
  const previousLive = process.env.OPENMETER_TEST_LIVE;
  process.env.OPENMETER_URL = "https://us.api.konghq.com/v3/openmeter";
  process.env.OPENMETER_TEST_LIVE = "1";
  try {
    assert.throws(
      () => enforceMintAllowanceGate(null),
      (err: unknown) =>
        err instanceof MintUserSignerTokenError &&
        err.code === "billing_unavailable" &&
        err.status === 402,
    );
  } finally {
    if (previousUrl === undefined) {
      delete process.env.OPENMETER_URL;
    } else {
      process.env.OPENMETER_URL = previousUrl;
    }
    if (previousLive === undefined) {
      delete process.env.OPENMETER_TEST_LIVE;
    } else {
      process.env.OPENMETER_TEST_LIVE = previousLive;
    }
  }
});

function withHostedOpenMeter(t: test.TestContext) {
  const prev = {
    url: process.env.OPENMETER_URL,
    key: process.env.OPENMETER_API_KEY,
    live: process.env.OPENMETER_TEST_LIVE,
  };
  t.after(() => {
    for (const [name, value] of [
      ["OPENMETER_URL", prev.url],
      ["OPENMETER_API_KEY", prev.key],
      ["OPENMETER_TEST_LIVE", prev.live],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    __setBalanceAuthorityForTests(null);
    __setTryAutoTopUpIfEnabledForTests(null);
  });
  process.env.OPENMETER_URL = "https://us.api.konghq.com/v3/openmeter";
  process.env.OPENMETER_API_KEY = "om_test_key";
  process.env.OPENMETER_TEST_LIVE = "1";
}

test("refuseMovedSigning refuses an M4 app with a pointer to the worker", async (t) => {
  withHostedOpenMeter(t);
  __setBalanceAuthorityForTests(async () => "m4");
  await assert.rejects(
    refuseMovedSigning("app_m4"),
    (err: unknown) =>
      err instanceof MintUserSignerTokenError &&
      err.status === 409 &&
      err.code === "signing_moved" &&
      err.reason === "signing_moved" &&
      /router token/.test(err.message),
  );
});

test("refuseMovedSigning lets an OpenMeter app through", async (t) => {
  withHostedOpenMeter(t);
  __setBalanceAuthorityForTests(async () => "openmeter");
  await refuseMovedSigning("app_om");
});

test("refuseMovedSigning fails closed with 503 when the authority cannot be read", async (t) => {
  withHostedOpenMeter(t);
  __setBalanceAuthorityForTests(async () => {
    throw new Error("db down");
  });
  await assert.rejects(
    refuseMovedSigning("app_m4"),
    (err: unknown) => err instanceof MintUserSignerTokenError && err.status === 503,
  );
});

test("mintSignerJwtForExternalUser refuses an M4 app before anything is provisioned", async (t) => {
  withHostedOpenMeter(t);
  __setBalanceAuthorityForTests(async () => "m4");
  let topUpCalls = 0;
  __setTryAutoTopUpIfEnabledForTests(async () => {
    topUpCalls += 1;
    return { status: "charged", paymentIntentId: "pi_never", grantedUsdMicros: "10000000" };
  });
  await assert.rejects(
    mintSignerJwtForExternalUser({ publicClientId: "app_m4", developerAppId: "dev_m4", externalUserId: "user_1" }),
    (err: unknown) => err instanceof MintUserSignerTokenError && err.code === "signing_moved",
  );
  assert.equal(topUpCalls, 0);
});


test("refuseMovedWallet refuses any token an owner wallet that started moving would pay for", async (t) => {
  t.after(() => __setWalletMoveStartedForTests(null));
  __setWalletMoveStartedForTests(async (payerId) => payerId === "owner_moving");
  await assert.rejects(
    refuseMovedWallet({ payerKind: "platform_user", payerPlatformUserId: "owner_moving" }),
    (err: unknown) => err instanceof MintUserSignerTokenError && err.status === 409 && err.code === "signing_moved",
  );
  await refuseMovedWallet({ payerKind: "platform_user", payerPlatformUserId: "owner_staying" });
  await refuseMovedWallet({ payerKind: "end_user", payerPlatformUserId: undefined });
});

test("refuseMovedWallet fails closed when the wallet state cannot be read", async (t) => {
  t.after(() => __setWalletMoveStartedForTests(null));
  __setWalletMoveStartedForTests(async () => {
    throw new Error("db down");
  });
  await assert.rejects(
    refuseMovedWallet({ payerKind: "platform_user", payerPlatformUserId: "owner_1" }),
    (err: unknown) => err instanceof MintUserSignerTokenError && err.status === 503,
  );
});
