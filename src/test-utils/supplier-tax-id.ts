import { getAppOwnerId } from "@/lib/merchant-profiles/owner-profiles";
import {
  findTaxIdMerchant,
  saveBillingChoice,
} from "@/lib/merchant-profiles/profile-updates";
import { pushChangedSupplier } from "@/lib/openmeter/supplier-sync";

/** Save a tax id for the app's merchant on that plane, as the billing PATCH does. */
export async function setAppSupplierTaxId(input: {
  clientId: string;
  taxId: string | null;
  /** The app's active plane when omitted. */
  livemode?: boolean;
}): Promise<void> {
  const ownerId = await getAppOwnerId(input.clientId);
  const merchant = await findTaxIdMerchant(
    input.clientId,
    ownerId,
    input.livemode,
  );
  const changed = await saveBillingChoice({ id: input.clientId, ownerId }, {}, {
    merchant,
    taxId: input.taxId,
  });
  if (changed) {
    await pushChangedSupplier(changed);
  }
}
