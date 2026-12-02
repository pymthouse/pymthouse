/**
 * Record which M4 grant funds an end user's prepaid balance on that payer's
 * OpenMeter customer (`eu_…` live / `sbx_eu_…` sandbox), as `m4_grant_id`.
 * Settlement reads it to route invoice grants. Best-effort: registration of a
 * clearinghouse route never fails because OpenMeter is unavailable.
 *
 * Only an end user's own, per-plane customer is stamped. A payer that resolves
 * to a platform user (the app owner's bare id, or anyone on the platform-default
 * app) bills the owner's shared wallet, which serves both planes and every app:
 * stamping it would let one app's sandbox route redirect the owner's invoices.
 */
import { getHostedAdminClient, isHostedAdminClientAvailable } from "@/lib/openmeter/admin-client";
import {
  appUserRetailCustomerKey,
  resolveOpenMeterBillingIdentity,
  type ResolvedBillingIdentity,
} from "@/lib/openmeter/billing-identity";
import { isEndUserCustomerKey } from "@/lib/openmeter/customer-key";
import { ensureCustomerMetadata, findOpenMeterCustomerByKey } from "@/lib/openmeter/customers";
import { sanitizeForLog } from "@/lib/sanitize-for-log";

export const M4_GRANT_METADATA_KEY = "m4_grant_id";

/** The OpenMeter customer that carries this payer's grant binding, or null when there is none to stamp. */
export function grantBindingCustomerKey(identity: ResolvedBillingIdentity): string | null {
  const key = appUserRetailCustomerKey(identity);
  return isEndUserCustomerKey(key) ? key : null;
}

export async function stampM4GrantOnPayerCustomer(input: {
  publicClientId: string;
  externalUserId: string;
  livemode: boolean;
  grantId: string;
}): Promise<"stamped" | "skipped"> {
  if (!isHostedAdminClientAvailable()) return "skipped";
  try {
    const identity = await resolveOpenMeterBillingIdentity({
      clientId: input.publicClientId,
      externalUserId: input.externalUserId,
      stripeLivemode: input.livemode,
      billingMode: "merchant",
    });
    const key = grantBindingCustomerKey(identity);
    if (!key) return "skipped";
    const client = getHostedAdminClient();
    const customer = await findOpenMeterCustomerByKey(client, key);
    if (!customer?.id) return "skipped";
    await ensureCustomerMetadata(client, customer.id, { [M4_GRANT_METADATA_KEY]: input.grantId });
    return "stamped";
  } catch (err) {
    console.warn(
      "[m4-grant-metadata] could not stamp OpenMeter customer",
      sanitizeForLog(input.publicClientId),
      sanitizeForLog(err instanceof Error ? err.message : String(err)),
    );
    return "skipped";
  }
}
