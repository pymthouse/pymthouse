import { NextResponse } from "next/server";

import {
  restoreAppUserBillingProfileAfterPaymentMethodAttached,
  restoreAppUserBillingProfileForCheckoutSession,
} from "@/lib/openmeter/app-user-payment-method";
import { grantAllowanceUsdMicros } from "@/lib/openmeter/grant-allowance";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import { getProviderAppByClientId } from "@/lib/provider-apps";
import { InvalidPayment, fundVerifiedPrepaid } from "@/lib/stripe/m4-payment";
import { parseM4Prepaid } from "@/lib/stripe/m4-prepaid-event";
import {
  appActiveLivemodeMatchesWebhookPlane,
  appLivemodeMatchesWebhookPlane,
  applyConnectedAccountWebhookUpdate,
  findAppUserStripeCustomerByStripeId,
  resolveMerchantConnectAccountPlane,
} from "@/lib/stripe/merchant-connect";
import {
  merchantActiveConnectedAccountMatches,
  merchantTopUpAccountMatches,
  normalizeStripeCurrency,
  resolveAppBillingCurrency,
  topUpClientOwnedByOwner,
} from "@/lib/stripe/topup-ownership";
import {
  legacyAutoTopUpGrantIdempotencyKey,
  isLegacyAutoTopUpPaymentIntentMetadata,
} from "@/lib/stripe/legacy-auto-topup";
import {
  parseTopUpCheckoutSessionCompleted,
  topUpGrantIdempotencyKey,
} from "@/lib/stripe/topup-checkout";
import {
  parseStripeAttachedPaymentMethodId,
  parseStripeCompletedCheckoutSessionId,
  parseStripeAccountUpdated,
  parseStripePaymentMethodAttached,
  parseStripePaymentMethodAttachedCustomer,
  verifyStripeWebhookSignature,
  type StripePaymentMethodAttachedPayload,
  type StripeWebhookSecret,
  type StripeWebhookSecretKind,
} from "@/lib/stripe/webhook";

const TAG = "[stripe-webhook]";

function logHandlerError(context: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  console.error(TAG, `${context} failed:`, sanitizeForLog(message));
}

/** Which configured endpoint secret signed this delivery, if any. */
function verifyWebhookSecretKind(input: {
  secrets: StripeWebhookSecret[];
  rawBody: string;
  signatureHeader: string | null;
}): StripeWebhookSecretKind | null {
  for (const entry of input.secrets) {
    if (
      verifyStripeWebhookSignature({
        rawBody: input.rawBody,
        signatureHeader: input.signatureHeader,
        secret: entry.secret,
      })
    ) {
      return entry.kind;
    }
  }
  return null;
}

async function ignoredIfWebhookLivemodeMismatch(
  clientId: string,
  livemode: boolean,
  context: string,
): Promise<Response | null> {
  let livemodeMatches: boolean;
  try {
    livemodeMatches = await appLivemodeMatchesWebhookPlane(clientId, livemode);
  } catch (err) {
    logHandlerError(`${context} livemode match`, err);
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }
  if (!livemodeMatches) {
    console.warn(
      TAG,
      `${context} ignored: livemode mismatch`,
      sanitizeForLog(clientId),
    );
    return NextResponse.json({
      received: true,
      ignored: "livemode_mismatch",
      clientId,
    });
  }
  return null;
}

function stripeEventAccount(rawBody: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const account = (parsed as { account?: unknown }).account;
  return typeof account === "string" && account.trim() ? account.trim() : null;
}

/**
 * Metadata alone is not a restore authority. Prefer a server-issued Checkout
 * session mapping; otherwise require the emitting Connect `account` to match
 * the target app's *active* Connected Account. Webhook livemode must match
 * the active stripeLivemode. A parked plane is not a restore target: its
 * `pm_` belongs to the parked Connect customer.
 */
async function restoreFromMetadataTarget(
  restoreTarget: StripePaymentMethodAttachedPayload,
  account: string | null,
  livemode: boolean,
): Promise<Response> {
  if (restoreTarget.checkoutSessionId) {
    const result = await restoreAppUserBillingProfileForCheckoutSession(
      restoreTarget.checkoutSessionId,
      restoreTarget.paymentMethodId,
      livemode,
    );
    if (result.ignored) {
      return NextResponse.json({
        received: true,
        ignored: result.ignored,
        ...(result.clientId ? { clientId: result.clientId } : {}),
      });
    }
    return NextResponse.json({ received: true, restored: result.restored });
  }

  if (!account) {
    // Platform event without a Checkout session id: do not trust metadata alone.
    return NextResponse.json({
      received: true,
      ignored: "metadata_requires_checkout_or_connect",
    });
  }

  let matches: boolean;
  try {
    matches = await merchantActiveConnectedAccountMatches(
      restoreTarget.clientId,
      account,
    );
  } catch (err) {
    logHandlerError("payment method restore account match", err);
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }
  if (!matches) {
    console.warn(
      TAG,
      "payment method restore ignored: account mismatch",
      sanitizeForLog(restoreTarget.clientId),
      sanitizeForLog(account),
    );
    return NextResponse.json({
      received: true,
      ignored: "connect_account_mismatch",
    });
  }

  let livemodeMatches: boolean;
  try {
    livemodeMatches = await appActiveLivemodeMatchesWebhookPlane(
      restoreTarget.clientId,
      livemode,
    );
  } catch (err) {
    logHandlerError("payment method restore livemode match", err);
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }
  if (!livemodeMatches) {
    console.warn(
      TAG,
      "payment method restore ignored: livemode mismatch",
      sanitizeForLog(restoreTarget.clientId),
    );
    return NextResponse.json({
      received: true,
      ignored: "livemode_mismatch",
      clientId: restoreTarget.clientId,
    });
  }

  await restoreAppUserBillingProfileAfterPaymentMethodAttached({
    clientId: restoreTarget.clientId,
    externalUserId: restoreTarget.externalUserId,
    paymentMethodId: restoreTarget.paymentMethodId,
  });
  return NextResponse.json({
    received: true,
    restored: true,
    clientId: restoreTarget.clientId,
  });
}

async function restoreFromStripeCustomer(
  byCustomer: { stripeCustomerId: string; paymentMethodId: string | null },
  account: string | null,
  livemode: boolean,
): Promise<Response | null> {
  const row = await findAppUserStripeCustomerByStripeId(
    byCustomer.stripeCustomerId,
  );
  if (!row?.clientId || !row.externalUserId) {
    return null;
  }
  if (account) {
    const rowAccount = row.stripeConnectedAccountId?.trim() || "";
    if (!rowAccount || rowAccount !== account) {
      console.warn(
        TAG,
        "payment method restore ignored: customer account mismatch",
        sanitizeForLog(row.clientId),
        sanitizeForLog(account),
      );
      return NextResponse.json({
        received: true,
        ignored: "connect_account_mismatch",
      });
    }
  }

  let livemodeMatches: boolean;
  try {
    livemodeMatches = await appActiveLivemodeMatchesWebhookPlane(
      row.clientId,
      livemode,
    );
  } catch (err) {
    logHandlerError("payment method restore livemode match", err);
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }
  if (!livemodeMatches) {
    console.warn(
      TAG,
      "payment method restore ignored: livemode mismatch",
      sanitizeForLog(row.clientId),
    );
    return NextResponse.json({
      received: true,
      ignored: "livemode_mismatch",
      clientId: row.clientId,
    });
  }

  await restoreAppUserBillingProfileAfterPaymentMethodAttached({
    clientId: row.clientId,
    externalUserId: row.externalUserId,
    paymentMethodId: byCustomer.paymentMethodId,
  });
  return NextResponse.json({
    received: true,
    restored: true,
    clientId: row.clientId,
  });
}

async function handlePaymentMethodRestore(
  rawBody: string,
  livemode: boolean,
): Promise<Response | null> {
  const account = stripeEventAccount(rawBody);
  const restoreTarget = parseStripePaymentMethodAttached(rawBody);
  if (restoreTarget) {
    // When metadata has a Checkout session, or Connect account, handle here.
    // Without either, fall through to customer / completed-session reverse lookup.
    if (restoreTarget.checkoutSessionId || account) {
      return restoreFromMetadataTarget(restoreTarget, account, livemode);
    }
  }

  const byCustomer = parseStripePaymentMethodAttachedCustomer(rawBody);
  if (byCustomer) {
    const restored = await restoreFromStripeCustomer(
      byCustomer,
      account,
      livemode,
    );
    if (restored) {
      return restored;
    }
  }

  const checkoutSessionId = parseStripeCompletedCheckoutSessionId(rawBody);
  if (!checkoutSessionId) {
    return null;
  }
  const result = await restoreAppUserBillingProfileForCheckoutSession(
    checkoutSessionId,
    parseStripeAttachedPaymentMethodId(rawBody),
    livemode,
  );
  if (result.ignored) {
    return NextResponse.json({
      received: true,
      ignored: result.ignored,
      ...(result.clientId ? { clientId: result.clientId } : {}),
    });
  }
  return NextResponse.json({ received: true, restored: result.restored });
}

async function handleAccountUpdated(
  rawBody: string,
  livemode: boolean,
): Promise<Response> {
  const account = parseStripeAccountUpdated(rawBody);
  if (!account) {
    return NextResponse.json({ received: true, ignored: "malformed_account" });
  }
  try {
    const result = await applyConnectedAccountWebhookUpdate({
      ...account,
      expectedLivemode: livemode,
    });
    return NextResponse.json({
      received: true,
      updated: result.updated,
      clientId: result.clientId ?? null,
      ...(result.ignored ? { ignored: result.ignored } : {}),
    });
  } catch (err) {
    logHandlerError("account.updated", err);
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }
}

async function settleOwnerTopUp(input: {
  rawBody: string;
  secretKind: StripeWebhookSecretKind;
  sessionId: string;
  clientId: string;
  ownerUserId: string;
  amountUsdMicros: bigint;
  livemode: boolean;
}): Promise<Response> {
  if (!input.livemode) {
    return NextResponse.json({
      received: true,
      ignored: "sandbox_owner_grant",
    });
  }
  if (input.secretKind !== "platform") {
    return NextResponse.json({
      received: true,
      ignored: "topup_requires_platform_secret",
    });
  }
  if (stripeEventAccount(input.rawBody)) {
    return NextResponse.json({
      received: true,
      ignored: "connect_account_event",
    });
  }

  let owned: boolean;
  try {
    owned = await topUpClientOwnedByOwner(input.clientId, input.ownerUserId);
  } catch (err) {
    logHandlerError("top-up ownership", err);
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }
  if (!owned) {
    console.warn(
      TAG,
      "top-up ignored: clientId not owned by ownerUserId",
      sanitizeForLog(input.clientId),
      sanitizeForLog(input.ownerUserId),
    );
    return NextResponse.json({
      received: true,
      ignored: "client_not_owned_by_owner",
    });
  }

  try {
    // The Checkout session id is the grant idempotency key — a Stripe retry
    // or duplicate delivery 409s inside Konnect and credits exactly once.
    await grantAllowanceUsdMicros({
      clientId: input.clientId,
      externalUserId: `owner:${input.ownerUserId}`,
      amountUsdMicros: input.amountUsdMicros,
      source: "topup",
      idempotencyKey: topUpGrantIdempotencyKey(input.sessionId),
    });
    return NextResponse.json({
      received: true,
      credited: true,
      sessionId: input.sessionId,
    });
  } catch (err) {
    logHandlerError("top-up settle", err);
    // 500 → Stripe retries; the idempotency key makes the retry safe.
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }
}

async function settleMerchantTopUp(input: {
  rawBody: string;
  sessionId: string;
  clientId: string;
  externalUserId: string;
  amountUsdMicros: bigint;
  livemode: boolean;
}): Promise<Response> {
  const account = stripeEventAccount(input.rawBody);
  if (!account) {
    return NextResponse.json({
      received: true,
      ignored: "merchant_topup_missing_account",
    });
  }

  let matches: boolean;
  try {
    matches = await merchantTopUpAccountMatches(input.clientId, account);
  } catch (err) {
    logHandlerError("merchant top-up account match", err);
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }
  if (!matches) {
    console.warn(
      TAG,
      "merchant top-up ignored: account mismatch",
      sanitizeForLog(input.clientId),
      sanitizeForLog(account),
    );
    return NextResponse.json({
      received: true,
      ignored: "connect_account_mismatch",
    });
  }

  const livemodeMismatch = await ignoredIfWebhookLivemodeMismatch(
    input.clientId,
    input.livemode,
    "merchant top-up",
  );
  if (livemodeMismatch) {
    return livemodeMismatch;
  }

  try {
    await grantAllowanceUsdMicros({
      clientId: input.clientId,
      externalUserId: input.externalUserId,
      amountUsdMicros: input.amountUsdMicros,
      source: "topup",
      idempotencyKey: topUpGrantIdempotencyKey(input.sessionId),
      // Credit the payment plane's wallet (eu_ / sbx_eu_), not the active plane
      // after a Live↔Sandbox switch.
      stripeLivemode: input.livemode,
      // Pin merchant eu_/sbx_eu_ even if billingMode already flipped to
      // owner_rollup (Connect acct_ can still match while identity would
      // otherwise re-resolve onto the owner wallet).
      billingMode: "merchant",
    });
    return NextResponse.json({
      received: true,
      credited: true,
      sessionId: input.sessionId,
    });
  } catch (err) {
    logHandlerError("merchant top-up settle", err);
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }
}

async function authorizeLegacyAutoTopUpTenancy(input: {
  rawBody: string;
  secretKind: StripeWebhookSecretKind;
  clientId: string;
  externalUserId: string;
  livemode: boolean;
}): Promise<Response | null> {
  // Same tenancy binding as sibling top-up handlers:
  // - Connect events: account must match the target app's Connected Account
  // - Platform events (no account): platform secret + owner subject must own client_id
  const account = stripeEventAccount(input.rawBody);
  if (account) {
    let matches: boolean;
    try {
      matches = await merchantTopUpAccountMatches(input.clientId, account);
    } catch (err) {
      logHandlerError("auto-topup account match", err);
      return NextResponse.json({ error: "handler_failed" }, { status: 500 });
    }
    if (!matches) {
      console.warn(
        TAG,
        "auto-topup ignored: account mismatch",
        sanitizeForLog(input.clientId),
        sanitizeForLog(account),
      );
      return NextResponse.json({
        received: true,
        ignored: "connect_account_mismatch",
      });
    }
    return ignoredIfWebhookLivemodeMismatch(
      input.clientId,
      input.livemode,
      "auto-topup",
    );
  }

  if (!input.livemode) {
    return NextResponse.json({
      received: true,
      ignored: "sandbox_owner_grant",
    });
  }

  if (input.secretKind !== "platform") {
    return NextResponse.json({
      received: true,
      ignored: "auto_topup_requires_platform_secret",
    });
  }
  const ownerPrefix = "owner:";
  if (!input.externalUserId.startsWith(ownerPrefix)) {
    return NextResponse.json({
      received: true,
      ignored: "auto_topup_platform_requires_owner_subject",
    });
  }
  const ownerUserId = input.externalUserId.slice(ownerPrefix.length).trim();
  if (!ownerUserId) {
    return NextResponse.json({
      received: true,
      ignored: "auto_topup_incomplete_metadata",
    });
  }
  let owned: boolean;
  try {
    owned = await topUpClientOwnedByOwner(input.clientId, ownerUserId);
  } catch (err) {
    logHandlerError("auto-topup ownership", err);
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }
  if (!owned) {
    console.warn(
      TAG,
      "auto-topup ignored: clientId not owned by ownerUserId",
      sanitizeForLog(input.clientId),
      sanitizeForLog(ownerUserId),
    );
    return NextResponse.json({
      received: true,
      ignored: "client_not_owned_by_owner",
    });
  }
  return null;
}

async function handleLegacyAutoTopUpPaymentIntentSucceeded(
  rawBody: string,
  secretKind: StripeWebhookSecretKind,
  livemode: boolean,
): Promise<Response> {
  // DRAIN + ACTIVE: off-session auto-top-up PaymentIntents grant prepaid
  // credits. Sync grant uses the same idempotency key; webhook retries are safe.
  let parsed: {
    data?: {
      object?: {
        id?: string;
        amount?: number;
        currency?: string;
        status?: string;
        metadata?: Record<string, unknown>;
      };
    };
  };
  try {
    parsed = JSON.parse(rawBody) as typeof parsed;
  } catch {
    return NextResponse.json({ received: true, ignored: "malformed" });
  }
  const pi = parsed.data?.object;
  const paymentIntentId = pi?.id?.trim();
  const metadata = pi?.metadata;
  if (
    !paymentIntentId ||
    !isLegacyAutoTopUpPaymentIntentMetadata(metadata) ||
    String(pi?.status ?? "") !== "succeeded"
  ) {
    return NextResponse.json({
      received: true,
      ignored: "not_auto_topup",
    });
  }
  const clientId =
    typeof metadata?.client_id === "string" ? metadata.client_id.trim() : "";
  const externalUserId =
    typeof metadata?.external_user_id === "string"
      ? metadata.external_user_id.trim()
      : "";
  const amountCents =
    typeof pi?.amount === "number" && Number.isFinite(pi.amount)
      ? Math.trunc(pi.amount)
      : 0;
  if (!clientId || !externalUserId || amountCents <= 0) {
    return NextResponse.json({
      received: true,
      ignored: "auto_topup_incomplete_metadata",
    });
  }

  // Amount → USD micros assumes the app settlement currency (2-decimal). Match
  // `app_billing_config.default_currency` — same source used when creating the PI.
  const piCurrency = normalizeStripeCurrency(pi?.currency);
  let expectedCurrency: string;
  try {
    expectedCurrency = await resolveAppBillingCurrency(clientId);
  } catch (err) {
    logHandlerError("auto-topup currency resolve", err);
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }
  if (!piCurrency || piCurrency !== expectedCurrency) {
    console.warn(
      TAG,
      "auto-topup ignored: currency mismatch",
      sanitizeForLog(clientId),
      sanitizeForLog(piCurrency),
      sanitizeForLog(expectedCurrency),
    );
    return NextResponse.json({
      received: true,
      ignored: "auto_topup_currency_mismatch",
    });
  }

  const denied = await authorizeLegacyAutoTopUpTenancy({
    rawBody,
    secretKind,
    clientId,
    externalUserId,
    livemode,
  });
  if (denied) {
    return denied;
  }

  const amountUsdMicros = BigInt(amountCents) * 10_000n;
  try {
    // Idempotent with the sync grant path (same key).
    await grantAllowanceUsdMicros({
      clientId,
      externalUserId,
      amountUsdMicros,
      source: "topup",
      idempotencyKey: legacyAutoTopUpGrantIdempotencyKey(paymentIntentId),
      // Credit the payment plane's wallet after a Live↔Sandbox switch.
      stripeLivemode: livemode,
      // Same pin as merchant Checkout settle — Connect auto-topup charged the
      // end-user wallet even if billingMode flipped before this delivery.
      billingMode: "merchant",
    });
    return NextResponse.json({
      received: true,
      credited: true,
      paymentIntentId,
    });
  } catch (err) {
    logHandlerError("auto-topup settle", err);
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }
}

async function handleCheckoutSessionCompleted(
  rawBody: string,
  secretKind: StripeWebhookSecretKind,
  livemode: boolean,
): Promise<Response> {
  const topUp = parseTopUpCheckoutSessionCompleted(rawBody);
  if (topUp) {
    if (topUp.externalUserId) {
      // Merchant Connect end-user top-up — accept Connect-signed or
      // platform-signed events that carry the Connected Account id.
      return settleMerchantTopUp({
        rawBody,
        sessionId: topUp.sessionId,
        clientId: topUp.clientId,
        externalUserId: topUp.externalUserId,
        amountUsdMicros: topUp.amountUsdMicros,
        livemode,
      });
    }
    if (topUp.ownerUserId) {
      return settleOwnerTopUp({
        rawBody,
        secretKind,
        sessionId: topUp.sessionId,
        clientId: topUp.clientId,
        ownerUserId: topUp.ownerUserId,
        amountUsdMicros: topUp.amountUsdMicros,
        livemode,
      });
    }
  }

  // Setup-mode / subscribe checkouts restore the app-user billing profile.
  try {
    const restored = await handlePaymentMethodRestore(rawBody, livemode);
    if (restored) {
      return restored;
    }
  } catch (err) {
    logHandlerError("payment method restore", err);
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }

  // Setup-mode sessions, unpaid async payments, foreign metadata.
  return NextResponse.json({ received: true, ignored: "not_a_topup" });
}

function eventTypeFromRawBody(rawBody: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody) as unknown;
  } catch {
    return null;
  }
  const rawType =
    parsed && typeof parsed === "object" && "type" in parsed
      ? (parsed as { type?: unknown }).type
      : undefined;
  return typeof rawType === "string" ? rawType : "";
}

/**
 * Stripe webhook for Connect account lifecycle (KYC / readiness), app-user
 * payment-method restore, platform prepaid top-up settlement, and merchant
 * Connect end-user top-up settlement. Configure in Dashboard → Developers →
 * Webhooks:
 *   POST {PUBLIC_ORIGIN}/webhooks/stripe
 *
 * Sandbox (test) Connect events use a separate endpoint:
 *   POST {PUBLIC_ORIGIN}/webhooks/stripe/sandbox
 *
 * Subscribe at least to:
 *   account.updated                          (Connect endpoint)
 *   checkout.session.completed               (platform + Connect — top-ups / PM)
 *   checkout.session.async_payment_succeeded (platform + Connect — delayed)
 *   setup_intent.succeeded                   (Connect — app-user payment methods)
 *   payment_method.attached                  (Connect — belt-and-suspenders PM default)
 *   payment_intent.succeeded                 (platform + Connect — auto top-up settle)
 *
 * PaymentIntent / charge / dispute events for Custom Invoicing settlement are
 * handled by pymthouse/settlement (Kafka producer), not this route.
 *
 * Owner top-up grants require the live webhook plane, the platform webhook
 * secret, and a platform (non-Connect) event. Sandbox ingress never credits
 * the owner's live prepaid wallet. Merchant end-user top-ups and Connect
 * auto top-ups grant when the webhook plane is the active stripeLivemode or
 * a parked Connect plane, and the Connect `account` matches that plane.
 * Grants pass the webhook livemode so sandbox credits land on
 * `sbx_eu_{end_users.id}`, not production `eu_{id}`.
 * `account.updated` is bound to the webhook plane's livemode so sandbox
 * ingress cannot flip live Connect flags.
 * Platform auto top-ups require the platform secret plus `owner:{userId}`
 * ownership of `client_id`. Auto-topup settlement also requires PI currency
 * to match `app_billing_config.default_currency`. Payment-method restore
 * matches only the active Connected Account and active stripeLivemode (or a
 * server-issued Checkout session mapping). A parked-plane `pm_` is ignored
 * so it is not promoted onto the active Connect customer.
 */
export async function handleStripeWebhookPost(
  request: Request,
  resolveSecrets: () => StripeWebhookSecret[],
  livemode = true,
): Promise<Response> {
  let secrets: StripeWebhookSecret[];
  try {
    secrets = resolveSecrets();
  } catch (err) {
    logHandlerError("configuration", err);
    return NextResponse.json({ error: "webhook_misconfigured" }, { status: 503 });
  }

  const rawBody = await request.text();
  const signatureHeader = request.headers.get("stripe-signature");
  const secretKind = verifyWebhookSecretKind({
    secrets,
    rawBody,
    signatureHeader,
  });
  if (!secretKind) {
    console.warn(TAG, "signature rejected");
    return NextResponse.json({ error: "invalid_signature" }, { status: 401 });
  }

  const type = eventTypeFromRawBody(rawBody);
  if (type === null) {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  try {
    const prepaid = parseM4Prepaid(rawBody, livemode);
    if (prepaid) {
      const { payment, owner } = prepaid;
      const account = stripeEventAccount(rawBody);
      if (owner) {
        if (account) throw new InvalidPayment("A connected account cannot credit an owner wallet");
        const denied = await authorizeLegacyAutoTopUpTenancy({
          rawBody, secretKind, clientId: payment.clientId, externalUserId: payment.endUserId, livemode,
        });
        if (denied) return denied;
      } else {
        if (!account || secretKind !== "connect") throw new InvalidPayment("A Connect-signed payment is required");
        // Stripe metadata carries the public OIDC client. Connect registrations belong to developer_apps.id.
        const app = await getProviderAppByClientId(payment.clientId);
        const plane = app && await resolveMerchantConnectAccountPlane(app.id, account);
        if (!plane || plane.livemode !== livemode) throw new InvalidPayment("Payment account or Stripe plane mismatch");
      }
      await fundVerifiedPrepaid(payment);
      return NextResponse.json({ received: true, credited: true, paymentIntentId: payment.sourcePaymentId });
    }
  } catch (err) {
    if (err instanceof InvalidPayment) return NextResponse.json({ error: "invalid_prepaid_payment" }, { status: 400 });
    logHandlerError("clearinghouse prepaid payment", err);
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }
  if (type === "account.updated") {
    return handleAccountUpdated(rawBody, livemode);
  }
  if (
    type === "checkout.session.completed" ||
    type === "checkout.session.async_payment_succeeded"
  ) {
    return handleCheckoutSessionCompleted(rawBody, secretKind, livemode);
  }
  if (type === "payment_intent.succeeded") {
    return handleLegacyAutoTopUpPaymentIntentSucceeded(
      rawBody,
      secretKind,
      livemode,
    );
  }
  if (type === "setup_intent.succeeded" || type === "payment_method.attached") {
    try {
      const restored = await handlePaymentMethodRestore(rawBody, livemode);
      if (restored) {
        return restored;
      }
    } catch (err) {
      logHandlerError("payment method restore", err);
      return NextResponse.json({ error: "handler_failed" }, { status: 500 });
    }
  }
  return NextResponse.json({ received: true, ignored: type || "unknown" });
}
