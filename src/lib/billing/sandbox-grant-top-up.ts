/**
 * An owner funds their app's sandbox grant (docs/adr-app-tenants.md, "Money"): sandbox users' test payments
 * then move those funds into their allocations. Paid on the platform key: live in production, so the payment
 * funds the other plane's grant (`sandbox_grant_funding`); a test payment where test payments may fund grants
 * (staging) funds it directly.
 */
import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { oidcClients } from "@/db/schema";
import { loadAppBalanceBinding } from "@/lib/clearinghouse/authority";
import { createOwnerTopUpCheckoutSession, type TopUpCheckoutResult } from "@/lib/stripe/topup-checkout";

export class SandboxGrantTopUpError extends Error {
  constructor(
    readonly code: "not_owner" | "not_on_clearinghouse",
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type SandboxGrantTopUpDeps = {
  isM4: (appId: string) => Promise<boolean>;
  publicClientId: (oidcClientId: string) => Promise<string | null>;
  checkout: typeof createOwnerTopUpCheckoutSession;
};

const defaultDeps: SandboxGrantTopUpDeps = {
  isM4: async (appId) => (await loadAppBalanceBinding(appId))?.authority === "m4",
  publicClientId: async (oidcClientId) => {
    const [row] = await db
      .select({ clientId: oidcClients.clientId })
      .from(oidcClients)
      .where(eq(oidcClients.id, oidcClientId))
      .limit(1);
    return row?.clientId ?? null;
  },
  checkout: createOwnerTopUpCheckoutSession,
};

export async function createSandboxGrantTopUp(
  input: {
    app: { id: string; ownerId: string; oidcClientId: string | null };
    userId: string;
    amountUsdMicros: bigint;
    successUrl?: string;
    cancelUrl?: string;
    idempotencyKey?: string;
  },
  deps: SandboxGrantTopUpDeps = defaultDeps,
): Promise<TopUpCheckoutResult> {
  if (input.app.ownerId !== input.userId) {
    throw new SandboxGrantTopUpError("not_owner", 403, "Only the app's owner funds its sandbox grant");
  }
  const publicClientId = input.app.oidcClientId ? await deps.publicClientId(input.app.oidcClientId) : null;
  if (!publicClientId || !(await deps.isM4(input.app.id))) {
    throw new SandboxGrantTopUpError("not_on_clearinghouse", 409, "The app's balances are not on the clearinghouse yet");
  }
  return deps.checkout({
    ownerUserId: input.userId,
    publicClientId,
    amountUsdMicros: input.amountUsdMicros,
    successUrl: input.successUrl,
    cancelUrl: input.cancelUrl,
    idempotencyKey: input.idempotencyKey,
    fundsSandbox: true,
  });
}
