import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { developerApps, users } from "@/db/schema";
import {
  fundedOwnerBlocksReassign,
  ownerHasPrepaidCredits,
} from "@/lib/account-deletion";
import { loadAppBalanceBinding } from "@/lib/clearinghouse/authority";
import { handAppProfilesToOwner } from "@/lib/merchant-profiles/profiles";
import { getOwnerPrepaidCreditBalance } from "@/lib/openmeter/credit-allowance-summary";
import { isPlatformDefaultAppRow } from "@/lib/platform-default-app";
import {
  ensureProviderAdminMembership,
  getProviderApp,
  removeProviderAdminMembership,
} from "@/lib/provider-apps";

export type ReassignAppOwnerResult =
  | { ok: true; ownerId: string }
  | { ok: false; status: 400 | 404; error: string };

export async function reassignAppOwner(input: {
  appId: string;
  newOwnerUserId: string;
}): Promise<ReassignAppOwnerResult> {
  const newOwnerUserId = input.newOwnerUserId.trim();
  if (!newOwnerUserId) {
    return { ok: false, status: 400, error: "newOwnerUserId is required" };
  }

  const app = await getProviderApp(input.appId);
  if (!app) {
    return { ok: false, status: 404, error: "App not found" };
  }
  if (isPlatformDefaultAppRow(app)) {
    return {
      ok: false,
      status: 400,
      error: "The platform default app cannot be reassigned.",
    };
  }

  const ownerRows = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, newOwnerUserId))
    .limit(1);
  if (!ownerRows[0]) {
    return { ok: false, status: 404, error: "User not found" };
  }

  if (app.ownerId === newOwnerUserId) {
    return { ok: true, ownerId: newOwnerUserId };
  }

  // An M4 app's tenant stays with the app (docs/adr-app-tenants.md), but handing its operation
  // to another owner (their worker, their own allocation and wallet route) is not built yet.
  if ((await loadAppBalanceBinding(app.id))?.authority === "m4") {
    return {
      ok: false,
      status: 400,
      error:
        "The app's balance is on the M4 clearinghouse. Handing its tenant to another owner is not supported yet.",
    };
  }

  const balance = await getOwnerPrepaidCreditBalance(app.ownerId).catch(() => null);
  if (fundedOwnerBlocksReassign(ownerHasPrepaidCredits(balance))) {
    return {
      ok: false,
      status: 400,
      error:
        "Current owner has prepaid credits. Reassigning owner would strand those credits. Remap login onto the owning row instead.",
    };
  }

  const previousOwnerId = app.ownerId;
  const moved = await db.transaction(async (tx) => {
    if (!(await handAppProfilesToOwner(tx, app.id, newOwnerUserId))) {
      return false;
    }
    await tx
      .update(developerApps)
      .set({
        ownerId: newOwnerUserId,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(developerApps.id, app.id));
    return true;
  });
  if (!moved) {
    return {
      ok: false,
      status: 400,
      error:
        "This app shares its Stripe account with the owner's other apps. Disconnect Stripe from this app first.",
    };
  }
  await removeProviderAdminMembership(previousOwnerId, app.id);
  await ensureProviderAdminMembership(newOwnerUserId, app.id);
  return { ok: true, ownerId: newOwnerUserId };
}
