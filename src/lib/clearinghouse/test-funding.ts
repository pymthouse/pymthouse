/**
 * Whether a Stripe test-mode payment may fund a grant (docs/adr-app-tenants.md, "Money").
 *
 * Sandbox usage is paid by the app's owner with real money: a sandbox user's test payment only moves the
 * owner's funds from the app's sandbox grant into their allocation. Staging has no live Stripe, so it sets
 * CLEARINGHOUSE_TEST_PAYMENTS_FUND_GRANTS=1 to let test payments fund grants. It is never on in production,
 * whatever the variable says.
 */
export function testPaymentsFundGrants(env: Record<string, string | undefined> = process.env): boolean {
  if (env.VERCEL_ENV === "production") return false;
  return env.CLEARINGHOUSE_TEST_PAYMENTS_FUND_GRANTS?.trim() === "1";
}
