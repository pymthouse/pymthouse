import { findTaxIdMerchant } from "@/lib/merchant-profiles/profile-updates";
import { setSupplierTaxId } from "@/lib/openmeter/supplier-sync";

/** Save a tax id for the app's merchant on that plane, as the billing PATCH does. */
export async function setAppSupplierTaxId(input: {
  clientId: string;
  taxId: string | null;
  /** The app's active plane when omitted. */
  livemode?: boolean;
}): Promise<void> {
  const merchant = await findTaxIdMerchant(input.clientId, input.livemode);
  await setSupplierTaxId(merchant, input.taxId);
}
