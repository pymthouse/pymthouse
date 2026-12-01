/**
 * Record which M4 grant funds an end user's prepaid balance on that payer's
 * OpenMeter customer (`eu_…` live / `sbx_eu_…` sandbox), as `m4_grant_id`.
 * Settlement reads it to route invoice grants. Best-effort: registration of a
 * clearinghouse route never fails because OpenMeter is unavailable.
 */
import { getHostedAdminClient, isHostedAdminClientAvailable } from "@/lib/openmeter/admin-client";
import {
  appUserRetailCustomerKey,
  resolveOpenMeterBillingIdentity,
} from "@/lib/openmeter/billing-identity";
import { ensureCustomerMetadata, findOpenMeterCustomerByKey } from "@/lib/openmeter/customers";
import { sanitizeForLog } from "@/lib/sanitize-for-log";

export const M4_GRANT_METADATA_KEY = "m4_grant_id";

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
    const client = getHostedAdminClient();
    const customer = await findOpenMeterCustomerByKey(client, appUserRetailCustomerKey(identity));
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
