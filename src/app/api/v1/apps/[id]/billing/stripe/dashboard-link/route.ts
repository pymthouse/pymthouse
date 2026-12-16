import { NextRequest, NextResponse } from "next/server";

import { getAppMerchantAccount } from "@/lib/merchant-profiles/account";
import {
  canManageMerchantBilling,
  getAuthorizedProviderApp,
  merchantBillingForbiddenResponse,
} from "@/lib/provider-apps";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import { createConnectedAccountDashboardUrl } from "@/lib/stripe/connect-accounts";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: clientId } = await params;
  const auth = await getAuthorizedProviderApp(clientId, request);
  if (!auth) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (!(await canManageMerchantBilling(auth))) {
    return merchantBillingForbiddenResponse();
  }

  const account = await getAppMerchantAccount(auth.app.id);
  if (!account) {
    return NextResponse.json(
      { error: "This app has no Stripe account yet" },
      { status: 409 },
    );
  }

  try {
    const url = await createConnectedAccountDashboardUrl(
      account.accountId,
      account.livemode,
    );
    return NextResponse.json({ url });
  } catch (err) {
    console.error(
      "[stripe-dashboard-link] failed:",
      sanitizeForLog(err instanceof Error ? err.message : String(err)),
    );
    return NextResponse.json(
      { error: "Could not open Stripe. Try again." },
      { status: 502 },
    );
  }
}
