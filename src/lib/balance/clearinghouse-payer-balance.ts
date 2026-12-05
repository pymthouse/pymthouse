/**
 * A payer's balance at the clearinghouse: the allocation of actor `eu_{end_users.id}` in the app
 * owner's tenant for the app's Stripe plane, read without allotting anything. A payer with no tenant,
 * no end user or no allocation yet has paid nothing: a real zero. A clearinghouse that cannot be read,
 * or that cannot read its payment provider, is `unavailable`: the balance is unknown, never zero.
 */
import type { AppBalanceBinding } from "@/lib/clearinghouse/authority";
import { tenantForPlane } from "@/lib/clearinghouse/authority";
import { endUserActorId } from "@/lib/clearinghouse/actors";
import type { M4Port } from "@/lib/clearinghouse/m4-client";
import type { ClearinghouseBalance, PayerBalanceRead } from "@/lib/balance/payer-balance";

export type ClearinghousePayerBalanceDeps = {
  livemode: (appId: string) => Promise<boolean | null>;
  endUser: (appId: string, externalUserId: string) => Promise<{ id: string } | null>;
  m4: Pick<M4Port, "getActor">;
  now: () => Date;
};

export async function readClearinghousePayerBalance<View>(
  binding: AppBalanceBinding,
  externalUserId: string,
  deps: ClearinghousePayerBalanceDeps,
): Promise<PayerBalanceRead<View>> {
  const asOf = deps.now();
  const nothingPaid: ClearinghouseBalance = {
    source: "clearinghouse",
    asOf,
    allocationId: null,
    status: null,
    availableUsdMicros: 0n,
    grantedUsdMicros: 0n,
    spentUsdMicros: 0n,
  };
  const livemode = await deps.livemode(binding.appId);
  const tenantId = livemode === null ? null : tenantForPlane(binding, livemode);
  const endUser = tenantId ? await deps.endUser(binding.appId, externalUserId) : null;
  if (!tenantId || !endUser) {
    return { kind: "ok", balance: nothingPaid };
  }

  const read = await deps.m4.getActor(tenantId, endUserActorId(endUser.id));
  if (read.kind === "permanent" && read.status === 404) {
    return { kind: "ok", balance: nothingPaid };
  }
  if (read.kind !== "applied") {
    return { kind: "unavailable", detail: read.detail };
  }
  const { allowance } = read.value;
  if (!allowance || allowance.availableUsdMicros === null) {
    return { kind: "unavailable", detail: "the clearinghouse could not read the payment provider" };
  }
  return {
    kind: "ok",
    balance: {
      source: "clearinghouse",
      asOf,
      allocationId: read.value.allocationId,
      status: allowance.status,
      availableUsdMicros: allowance.availableUsdMicros,
      grantedUsdMicros: allowance.grantedUsdMicros,
      spentUsdMicros: allowance.spentUsdMicros,
    },
  };
}
