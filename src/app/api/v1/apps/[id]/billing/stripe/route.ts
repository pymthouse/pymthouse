import { NextRequest, NextResponse } from "next/server";

import {
  platformControlledFieldsError,
  platformControlledFieldsInBody,
} from "@/lib/billing/platform-controlled-fields";
import {
  canManageMerchantBilling,
  getAuthorizedProviderApp,
  merchantBillingForbiddenResponse,
} from "@/lib/provider-apps";
import {
  getAppBillingConfig,
  updateAppBillingProfileSettings,
} from "@/lib/openmeter/billing-profiles";
import {
  parseInvoiceLeadUsdMicrosInput,
  parseProgressiveBillingInput,
  parseSoftNegativeUsdMicrosInput,
} from "@/lib/openmeter/billing-profile-settings";
import {
  disconnectStripeConnect,
  getStripeConnectStatus,
} from "@/lib/openmeter/stripe-app-install";
import { getAppOpenMeterConfigRow } from "@/lib/openmeter/client-factory";
import { resetBillingIdentityCache } from "@/lib/openmeter/billing-identity";
import {
  getAppMerchantAccount,
  isMerchantAccountReady,
  type MerchantAccount,
} from "@/lib/merchant-profiles/account";
import { MerchantConflictError } from "@/lib/merchant-profiles/app-link";
import { getAppOwnerId } from "@/lib/merchant-profiles/owner-profiles";
import {
  type BillingChoice,
  findTaxIdMerchant,
  type MerchantRef,
  saveBillingChoice,
} from "@/lib/merchant-profiles/profile-updates";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import type {
  MerchantConnectPlaneSwitch,
} from "@/lib/merchant-profiles/plane-switch";

type BillingPatchFields = {
  progressiveBilling?: boolean;
  invoiceLeadUsdMicros?: string | null;
  softNegativeUsdMicros?: string | null;
  applicationFeeBps?: number;
  billingMode?: "owner_rollup" | "merchant";
  endUserCap?: number;
  supplierTaxId?: string | null;
  /**
   * Active Merchant Connect plane (live vs sandbox). Switching parks the
   * plane being left and restores the target — see switchMerchantConnectPlane.
   * Must not be sent in the same PATCH as billingMode.
   */
  stripeLivemode?: boolean;
};

type ParseResult =
  | { ok: true; fields: BillingPatchFields }
  | { ok: false; response: NextResponse };

async function requireHostedBillingApp(clientId: string) {
  const auth = await getAuthorizedProviderApp(clientId);
  if (!auth) {
    return null;
  }
  const omConfig = await getAppOpenMeterConfigRow(auth.app.id);
  const mode = omConfig?.mode || "pymthouse_hosted";
  if (mode !== "pymthouse_hosted") {
    return {
      auth,
      error: NextResponse.json(
        { error: "Billing connect requires pymthouse_hosted OpenMeter mode" },
        { status: 400 },
      ),
    };
  }
  return { auth, error: null as NextResponse | null };
}

function parseIntegerField(
  value: unknown,
  label: string,
  min: number,
  max: number,
): { ok: true; value: number } | { ok: false; response: NextResponse } {
  let n: number;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string") {
    n = Number.parseInt(value, 10);
  } else {
    return {
      ok: false,
      response: NextResponse.json(
        { error: `${label} must be an integer from ${min} to ${max}` },
        { status: 400 },
      ),
    };
  }
  if (!Number.isInteger(n) || n < min || n > max) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: `${label} must be an integer from ${min} to ${max}` },
        { status: 400 },
      ),
    };
  }
  return { ok: true, value: n };
}

async function refreshSupplierFromStripe(
  ownerId: string,
  account: MerchantAccount,
): Promise<void> {
  try {
    const { syncSupplierFromStripe } = await import(
      "@/lib/openmeter/supplier-sync"
    );
    await syncSupplierFromStripe(ownerId, account);
  } catch (err) {
    console.warn(
      "supplier sync before merchant mode switch failed",
      sanitizeForLog(err instanceof Error ? err.message : String(err)),
    );
  }
}

async function rejectIfSupplierIncomplete(
  config: Awaited<ReturnType<typeof getAppBillingConfig>>,
  fields: BillingPatchFields,
): Promise<NextResponse | null> {
  const { supplierGaps, supplierIsComplete } = await import(
    "@/lib/openmeter/billing-supplier"
  );
  const pendingTaxId =
    fields.supplierTaxId !== undefined
      ? fields.supplierTaxId
      : config?.supplierTaxId;
  const supplierInput = {
    country: config?.supplierCountry,
    name: config?.supplierName,
    taxId: pendingTaxId,
    taxIdOnFileAtStripe: config?.supplierTaxIdOnFileAtStripe,
  };
  if (supplierIsComplete(supplierInput)) {
    return null;
  }
  return NextResponse.json(
    {
      error:
        "Switching to merchant mode requires a complete invoice supplier (country and legal name from Connect; tax id on file at Stripe where required). Finish Connect onboarding and retry.",
      supplierGaps: supplierGaps(supplierInput),
    },
    { status: 400 },
  );
}

function merchantNotReadyResponse(): NextResponse {
  return NextResponse.json(
    {
      error:
        "Switching to merchant mode requires a ready Stripe Connected Account (charges enabled and details submitted)",
    },
    { status: 400 },
  );
}

/** The refusal when the app cannot switch to merchant mode now, or null. */
async function rejectIfMerchantModeNotReady(
  appId: string,
  fields: BillingPatchFields,
  taxIdMerchant: MerchantRef | null,
): Promise<NextResponse | null> {
  const account = await getAppMerchantAccount(appId);
  if (!isMerchantAccountReady(account)) {
    return merchantNotReadyResponse();
  }
  // Self-heal: Connect may be ready before webhook/status synced supplier
  // country/name into Neon. Refresh from Stripe before gating.
  await refreshSupplierFromStripe(await getAppOwnerId(appId), account);
  // Meanwhile the app can have switched plane or disconnected, and the refresh
  // takes in what older code knew about the account.
  const current = await getAppMerchantAccount(appId);
  if (current?.accountId !== (taxIdMerchant ?? account).accountId) {
    return NextResponse.json(
      { error: "The app's Stripe account changed meanwhile. Try again." },
      { status: 409 },
    );
  }
  if (!isMerchantAccountReady(current)) {
    return merchantNotReadyResponse();
  }
  return rejectIfSupplierIncomplete(await getAppBillingConfig(appId), fields);
}

function applyBillingModeField(
  value: unknown,
  fields: BillingPatchFields,
): ParseResult | null {
  if (value === undefined) {
    return null;
  }
  if (value !== "owner_rollup" && value !== "merchant") {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'billingMode must be "owner_rollup" or "merchant"' },
        { status: 400 },
      ),
    };
  }
  fields.billingMode = value;
  return null;
}

function applyIntegerPatchField(
  value: unknown,
  label: string,
  min: number,
  max: number,
  assign: (n: number) => void,
): ParseResult | null {
  if (value === undefined) {
    return null;
  }
  const parsed = parseIntegerField(value, label, min, max);
  if (!parsed.ok) return parsed;
  assign(parsed.value);
  return null;
}

function hasBillingPatchFields(body: Record<string, unknown>): boolean {
  return (
    body.progressiveBilling !== undefined ||
    body.invoiceLeadUsdMicros !== undefined ||
    body.softNegativeUsdMicros !== undefined ||
    body.applicationFeeBps !== undefined ||
    body.billingMode !== undefined ||
    body.endUserCap !== undefined ||
    body.supplierTaxId !== undefined ||
    body.stripeLivemode !== undefined
  );
}

function applyStripeLivemodeField(
  value: unknown,
  fields: BillingPatchFields,
): ParseResult | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "boolean") {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "stripeLivemode must be a boolean" },
        { status: 400 },
      ),
    };
  }
  fields.stripeLivemode = value;
  return null;
}

function applySupplierTaxIdField(
  value: unknown,
  fields: BillingPatchFields,
): ParseResult | null {
  if (value === undefined) {
    return null;
  }
  if (value !== null && typeof value !== "string") {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "supplierTaxId must be a string or null" },
        { status: 400 },
      ),
    };
  }
  fields.supplierTaxId =
    typeof value === "string" ? value.trim() || null : null;
  return null;
}

function applyProgressiveBillingField(
  value: unknown,
  fields: BillingPatchFields,
): ParseResult | null {
  if (value === undefined) {
    return null;
  }
  const parsed = parseProgressiveBillingInput(value);
  if (!parsed.ok) {
    return {
      ok: false,
      response: NextResponse.json({ error: parsed.error }, { status: 400 }),
    };
  }
  fields.progressiveBilling = parsed.value;
  return null;
}

function applyInvoiceLeadField(
  value: unknown,
  fields: BillingPatchFields,
): ParseResult | null {
  if (value === undefined) {
    return null;
  }
  const parsed = parseInvoiceLeadUsdMicrosInput(value);
  if (!parsed.ok) {
    return {
      ok: false,
      response: NextResponse.json({ error: parsed.error }, { status: 400 }),
    };
  }
  fields.invoiceLeadUsdMicros = parsed.value;
  return null;
}

function applySoftNegativeField(
  value: unknown,
  fields: BillingPatchFields,
): ParseResult | null {
  if (value === undefined) {
    return null;
  }
  const parsed = parseSoftNegativeUsdMicrosInput(value);
  if (!parsed.ok) {
    return {
      ok: false,
      response: NextResponse.json({ error: parsed.error }, { status: 400 }),
    };
  }
  fields.softNegativeUsdMicros = parsed.value;
  return null;
}

function parseBillingPatchBody(body: Record<string, unknown>): ParseResult {
  if (!hasBillingPatchFields(body)) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error:
            "Provide progressiveBilling, invoiceLeadUsdMicros, softNegativeUsdMicros, applicationFeeBps, billingMode, endUserCap, supplierTaxId, and/or stripeLivemode to update",
        },
        { status: 400 },
      ),
    };
  }

  // Merchant readiness is judged against the active plane. Combining a plane
  // switch with billingMode in one body would either gate on the wrong plane
  // or partially apply (switch succeeds, merchant mode then 400s). Require
  // separate requests — Payments already does.
  if (body.billingMode !== undefined && body.stripeLivemode !== undefined) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error:
            "Cannot change billingMode and stripeLivemode in the same request. Switch the Stripe plane first, then set billingMode.",
        },
        { status: 400 },
      ),
    };
  }

  // OpenMeter takes the one at once, and the other can still be refused after
  // that: together they could be half applied.
  if (body.supplierTaxId !== undefined && body.progressiveBilling !== undefined) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error:
            "Cannot change supplierTaxId and progressiveBilling in the same request. Send them separately.",
        },
        { status: 400 },
      ),
    };
  }

  const fields: BillingPatchFields = {};

  const taxErr = applySupplierTaxIdField(body.supplierTaxId, fields);
  if (taxErr) return taxErr;

  const progressiveErr = applyProgressiveBillingField(
    body.progressiveBilling,
    fields,
  );
  if (progressiveErr) return progressiveErr;

  const leadErr = applyInvoiceLeadField(body.invoiceLeadUsdMicros, fields);
  if (leadErr) return leadErr;

  const softNegErr = applySoftNegativeField(body.softNegativeUsdMicros, fields);
  if (softNegErr) return softNegErr;

  const feeErr = applyIntegerPatchField(
    body.applicationFeeBps,
    "applicationFeeBps",
    0,
    10_000,
    (n) => {
      fields.applicationFeeBps = n;
    },
  );
  if (feeErr) return feeErr;

  const modeErr = applyBillingModeField(body.billingMode, fields);
  if (modeErr) return modeErr;

  const capErr = applyIntegerPatchField(
    body.endUserCap,
    "endUserCap",
    1,
    1_000_000,
    (n) => {
      fields.endUserCap = n;
    },
  );
  if (capErr) return capErr;

  const livemodeErr = applyStripeLivemodeField(body.stripeLivemode, fields);
  if (livemodeErr) return livemodeErr;

  return { ok: true, fields };
}

function openMeterPatchHttpStatus(message: string): number {
  if (message.includes("not configured")) return 400;
  if (message.includes("Cannot reach OpenMeter")) return 503;
  return 502;
}

/** 403 when a non-admin PATCH tries to set platform-controlled fields. */
function rejectPlatformControlledForNonAdmin(
  role: string | undefined,
  body: Record<string, unknown>,
): NextResponse | null {
  if (role === "admin") return null;
  const attempted = platformControlledFieldsInBody(body);
  if (attempted.length === 0) return null;
  return NextResponse.json(
    { error: platformControlledFieldsError(attempted) },
    { status: 403 },
  );
}

/**
 * Move the app to the requested Stripe plane, parking the plane it leaves so
 * its Connected Account survives the round trip. No-ops when the app is
 * already on that plane (including after Connect linked an acct_ on the same
 * plane while this PATCH was in flight).
 */
async function persistStripeLivemodePatch(
  appId: string,
  stripeLivemode: boolean,
): Promise<MerchantConnectPlaneSwitch> {
  const { switchMerchantConnectPlane } = await import(
    "@/lib/merchant-profiles/plane-switch"
  );
  return switchMerchantConnectPlane({
    clientId: appId,
    livemode: stripeLivemode,
  });
}

/** Whether the app can take the change now, before anything is changed. */
async function checkBillingPatch(
  { id: appId, ownerId }: { id: string; ownerId: string },
  fields: BillingPatchFields,
): Promise<{
  rejected: NextResponse | null;
  taxIdMerchant: MerchantRef | null;
}> {
  // Each plane's merchant has its own tax id: it is for the plane the app moves
  // to. The tax id is saved on this one, whatever the app is moved to meanwhile.
  const taxIdMerchant =
    fields.supplierTaxId === undefined
      ? null
      : await findTaxIdMerchant(appId, ownerId, fields.stripeLivemode);
  const rejected =
    fields.billingMode === "merchant"
      ? await rejectIfMerchantModeNotReady(appId, fields, taxIdMerchant)
      : null;
  return { rejected, taxIdMerchant };
}

async function persistBillingPatch(
  app: { id: string; ownerId: string },
  fields: BillingPatchFields,
  taxIdMerchant: MerchantRef | null,
): Promise<{
  updated: Record<string, unknown>;
  planeSwitch: MerchantConnectPlaneSwitch | null;
}> {
  const {
    progressiveBilling,
    invoiceLeadUsdMicros,
    softNegativeUsdMicros,
    applicationFeeBps,
    billingMode,
    endUserCap,
    supplierTaxId,
    stripeLivemode,
  } = fields;
  // Persist OpenMeter profile settings before Neon billingMode/endUserCap so
  // a failed OM write cannot leave the app on a new revenue plane.
  const updated =
    progressiveBilling !== undefined ||
    invoiceLeadUsdMicros !== undefined ||
    softNegativeUsdMicros !== undefined ||
    applicationFeeBps !== undefined
      ? await updateAppBillingProfileSettings({
          clientId: app.id,
          progressiveBilling,
          invoiceLeadUsdMicros,
          softNegativeUsdMicros,
          applicationFeeBps,
        })
      : {};

  const choice: BillingChoice = {
    ...(billingMode === undefined ? {} : { billingMode }),
    ...(endUserCap === undefined ? {} : { endUserCap }),
  };
  const sharedProfileId =
    process.env.OPENMETER_MERCHANT_BILLING_PROFILE_ID?.trim();
  if (billingMode === "merchant" && sharedProfileId) {
    choice.openmeterMerchantBillingProfileId = sharedProfileId;
  }
  const tax =
    taxIdMerchant && supplierTaxId !== undefined
      ? { merchant: taxIdMerchant, taxId: supplierTaxId }
      : undefined;
  const changedMerchant =
    tax || Object.keys(choice).length > 0
      ? await saveBillingChoice(app, choice, tax)
      : null;

  const planeSwitch =
    stripeLivemode === undefined
      ? null
      : await persistStripeLivemodePatch(app.id, stripeLivemode);

  // Last: the app can change owner while OpenMeter answers.
  if (changedMerchant) {
    const { pushChangedSupplier } = await import(
      "@/lib/openmeter/supplier-sync"
    );
    await pushChangedSupplier(changedMerchant);
  }
  return { updated, planeSwitch };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: clientId } = await params;
  const access = await requireHostedBillingApp(clientId);
  if (!access) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (access.error) {
    return access.error;
  }

  const status = await getStripeConnectStatus(access.auth.app.id);
  return NextResponse.json({
    clientId: access.auth.app.id,
    ...status,
    // Drives whether the Payments tab offers the platform-controlled fields as
    // editable inputs or as read-only, platform-attributed values.
    isPlatformAdmin: access.auth.role === "admin",
  });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: clientId } = await params;
  const access = await requireHostedBillingApp(clientId);
  if (!access) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (access.error) {
    return access.error;
  }
  if (!(await canManageMerchantBilling(access.auth))) {
    return merchantBillingForbiddenResponse();
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  // canManageMerchantBilling admits the app owner, which is correct for
  // revenue-rail settings but not for the platform's own controls.
  const platformReject = rejectPlatformControlledForNonAdmin(
    access.auth.role,
    body,
  );
  if (platformReject) {
    return platformReject;
  }

  const parsed = parseBillingPatchBody(body);
  if (!parsed.ok) {
    return parsed.response;
  }

  const { fields } = parsed;
  try {
    const { rejected, taxIdMerchant } = await checkBillingPatch(
      access.auth.app,
      fields,
    );
    if (rejected) {
      return rejected;
    }
    const { updated, planeSwitch } = await persistBillingPatch(
      access.auth.app,
      fields,
      taxIdMerchant,
    );
    // Drop cached (clientId, externalUserId) → identity rows so the next mint
    // / debt / webhook resolve sees the new billingMode or stripeLivemode
    // immediately (merchant payers are eu_ vs sbx_eu_). JWT TTL still bounds
    // already-issued sessions (mint-forward).
    if (
      fields.billingMode !== undefined ||
      fields.stripeLivemode !== undefined
    ) {
      resetBillingIdentityCache();
    }
    const status = await getStripeConnectStatus(access.auth.app.id);
    // Mode switches are mint-forward: identity/provision caches (default 300s)
    // plus live signer JWT TTL bound when new sessions pick up the new rail.
    // Already-ingested CloudEvents stay on the customer they were billed to.
    // Cache is busted above; effectiveAt remains a client hint for JWT expiry.
    const modeSwitch =
      fields.billingMode === undefined
        ? {}
        : {
            billingModeEffectiveAt: new Date(
              Date.now() + 5 * 60 * 1000,
            ).toISOString(),
          };
    return NextResponse.json({
      clientId: access.auth.app.id,
      ...status,
      ...updated,
      ...modeSwitch,
      ...(planeSwitch ? { stripeLivemodeSwitch: planeSwitch } : {}),
    });
  } catch (err) {
    if (err instanceof MerchantConflictError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: message },
      { status: openMeterPatchHttpStatus(message) },
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: clientId } = await params;
  const access = await requireHostedBillingApp(clientId);
  if (!access) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (access.error) {
    return access.error;
  }
  if (!(await canManageMerchantBilling(access.auth))) {
    return merchantBillingForbiddenResponse();
  }

  await disconnectStripeConnect(access.auth.app.id);
  return NextResponse.json({ success: true });
}
