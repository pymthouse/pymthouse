import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db/index";
import {
  appAllowedDomains,
  appBillingOracleConfig,
  developerApps,
  oidcClients,
} from "@/db/schema";
import { eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import {
  demotePublicClientWhenM2mSiblingExists,
  ensureConfidentialWebClient,
  ensureM2mBackendClient,
  loadConfidentialWebOidcClientSummary,
  loadM2mOidcClientSummary,
  removeConfidentialWebClient,
  removeM2mBackendClient,
  syncBackendM2mAllowedScopesFromPublicApp,
  updateClientConfig,
} from "@/lib/oidc/clients";
import { resetProvider } from "@/lib/oidc/provider";
import { DEFAULT_OIDC_SCOPES, OIDC_SCOPES } from "@/lib/oidc/scopes";
import {
  canEditProviderApp,
  getAuthorizedProviderApp,
  getProviderApp,
  appEditForbiddenResponse,
} from "@/lib/provider-apps";
import { syncPublicClientGrantTypes } from "@/lib/oidc/grants";
import {
  syncConfidentialWebGrantTypes,
  validateConfidentialWebShape,
} from "@/lib/oidc/confidential-web";
import { AppHasUnsettledPrepaidPayments } from "@/lib/clearinghouse/app-deletion";
import { deleteDeveloperAppAndRelatedData } from "@/lib/delete-developer-app";
import { billingPatternFromAllowedScopesString } from "@/lib/allowed-scopes";
import { authenticateAppClient } from "@/lib/auth";
import { resolveAppActivation } from "@/lib/activation/app-activation";
import {
  listAvailableFiatOracleProviders,
  resolveBillingOracleProviderKey,
} from "@/lib/prices/fiat-oracle-registry";

const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: clientId } = await params;
  const clientAuth = await authenticateAppClient(request);
  if (clientAuth?.appId === clientId) {
    const app = await getProviderApp(clientId);
    if (!app) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    let allowedScopes = DEFAULT_OIDC_SCOPES;
    if (app.oidcClientId) {
      const clientRows = await db
        .select({ allowedScopes: oidcClients.allowedScopes })
        .from(oidcClients)
        .where(eq(oidcClients.id, app.oidcClientId))
        .limit(1);
      allowedScopes = clientRows[0]?.allowedScopes ?? DEFAULT_OIDC_SCOPES;
    }
    const publicClientId = clientAuth.appId;
    return NextResponse.json({
      clientId: publicClientId,
      name: app.name,
      status: app.status,
      billingPattern: billingPatternFromAllowedScopesString(allowedScopes),
      allowedScopes,
      links: {
        manifest: `/api/v1/apps/${encodeURIComponent(publicClientId)}/manifest`,
      },
    });
  }

  const auth = await getAuthorizedProviderApp(clientId);
  if (!auth) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const { app } = auth;

  let clientInfo = null;
  let m2mOidcClient: {
    clientId: string;
    hasSecret: boolean;
  } | null = null;
  if (app.oidcClientId) {
    const clientRowsGet = await db
      .select()
      .from(oidcClients)
      .where(eq(oidcClients.id, app.oidcClientId))
      .limit(1);
    const client = clientRowsGet[0];

    if (client) {
      clientInfo = {
        clientId: client.clientId,
        redirectUris: JSON.parse(client.redirectUris) as string[],
        allowedScopes: client.allowedScopes,
        grantTypes: client.grantTypes,
        tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
        // Public app_ row must never report a secret when a confidential sibling exists.
        hasSecret: app.m2mOidcClientId || app.webOidcClientId
          ? false
          : client.tokenEndpointAuthMethod !== "none" &&
            !!client.clientSecretHash,
        postLogoutRedirectUris: client.postLogoutRedirectUris
          ? (JSON.parse(client.postLogoutRedirectUris) as string[])
          : [],
        initiateLoginUri: client.initiateLoginUri,
        deviceThirdPartyInitiateLogin: client.deviceThirdPartyInitiateLogin === 1,
        logoUri: client.logoUri,
        policyUri: client.policyUri,
        tosUri: client.tosUri,
        clientUri: client.clientUri,
      };
    }
  }

  if (app.m2mOidcClientId) {
    const m2mRows = await db
      .select()
      .from(oidcClients)
      .where(eq(oidcClients.id, app.m2mOidcClientId))
      .limit(1);
    const m2m = m2mRows[0];
    if (m2m) {
      m2mOidcClient = {
        clientId: m2m.clientId,
        hasSecret: !!m2m.clientSecretHash,
      };
    }
  }

  const webOidcClient = await loadConfidentialWebOidcClientSummary(app.id);

  const domains = await db
    .select()
    .from(appAllowedDomains)
    .where(eq(appAllowedDomains.appId, app.id));
  const pricingRows = await db
    .select()
    .from(appBillingOracleConfig)
    .where(eq(appBillingOracleConfig.clientId, app.id))
    .limit(1)
    .catch(() => []);
  const pricing = pricingRows[0] ?? null;

  const canonicalClientId = clientInfo?.clientId ?? clientId;
  const { oidcClientId: _oidcClientId, ...appWithoutOidcClientId } = app;
  const billingPattern = clientInfo
    ? billingPatternFromAllowedScopesString(
        clientInfo.allowedScopes ?? DEFAULT_OIDC_SCOPES,
      )
    : "app_level";

  let activation = null;
  try {
    // Soft budget so a slow OpenMeter spendable lookup cannot stall the
    // dashboard detail response. Failures stay null (activation is advisory here).
    activation = await Promise.race([
      resolveAppActivation(app.id),
      new Promise<never>((_, reject) => {
        setTimeout(
          () => reject(new Error("resolveAppActivation timed out")),
          2_500,
        );
      }),
    ]);
  } catch (err) {
    console.warn(
      "apps/[id] GET: activation lookup failed",
      err instanceof Error ? err.message : String(err),
    );
    activation = null;
  }

  return NextResponse.json({
    ...appWithoutOidcClientId,
    billingPattern,
    id: canonicalClientId,
    clientId: canonicalClientId,
    canEdit: await canEditProviderApp(auth),
    canDeleteApp: auth.app.ownerId === auth.userId,
    canManageBilling: auth.app.ownerId === auth.userId || auth.role === "admin",
    activation,
    oidcClient: clientInfo
      ? {
          ...clientInfo,
          allowedScopes: clientInfo.allowedScopes ?? DEFAULT_OIDC_SCOPES,
        }
      : null,
    m2mOidcClient,
    webOidcClient,
    domains,
    usagePricing: {
      billingDisplayCurrency: pricing?.billingDisplayCurrency ?? "USD",
      billingOracleProviderKey: pricing?.billingOracleProviderKey ?? "global_eth_usd",
      billingOracleProviderConfig: pricing?.billingOracleProviderConfig ?? null,
      availableOracleProviders: listAvailableFiatOracleProviders(),
    },
  });
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: clientId } = await params;
  const auth = await getAuthorizedProviderApp(clientId);
  if (!auth) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  if (!(await canEditProviderApp(auth))) {
    return appEditForbiddenResponse();
  }

  const { app } = auth;
  const body = await request.json();

  const now = new Date().toISOString();

  const appUpdates: Record<string, unknown> = { updatedAt: now };
  const appFields = [
    "name",
    "description",
    "developerName",
    "websiteUrl",
  ] as const;

  for (const field of appFields) {
    if (body[field] !== undefined) {
      appUpdates[field] = body[field];
    }
  }

  await db.update(developerApps).set(appUpdates).where(eq(developerApps.id, app.id));

  if (
    body.billingDisplayCurrency !== undefined ||
    body.billingOracleProviderKey !== undefined ||
    body.billingOracleProviderConfig !== undefined
  ) {
    const existingPricingRows = await db
      .select()
      .from(appBillingOracleConfig)
      .where(eq(appBillingOracleConfig.clientId, app.id))
      .limit(1)
      .catch(() => []);
    const existingPricing = existingPricingRows[0] ?? null;
    const nextCurrency =
      body.billingDisplayCurrency !== undefined
        ? String(body.billingDisplayCurrency || "USD").toUpperCase()
        : (existingPricing?.billingDisplayCurrency ?? "USD");
    if (nextCurrency !== "USD") {
      return NextResponse.json(
        { error: "billingDisplayCurrency must be USD" },
        { status: 400 },
      );
    }
    const nextProvider = resolveBillingOracleProviderKey(
      body.billingOracleProviderKey !== undefined
        ? String(body.billingOracleProviderKey)
        : (existingPricing?.billingOracleProviderKey ?? "global_eth_usd"),
    ).key;
    let nextConfig: Record<string, unknown> | null =
      existingPricing?.billingOracleProviderConfig ?? null;
    if (body.billingOracleProviderConfig !== undefined) {
      if (
        body.billingOracleProviderConfig &&
        typeof body.billingOracleProviderConfig === "object"
      ) {
        nextConfig = body.billingOracleProviderConfig as Record<string, unknown>;
      } else {
        nextConfig = null;
      }
    }
    if (existingPricing) {
      await db
        .update(appBillingOracleConfig)
        .set({
          billingDisplayCurrency: nextCurrency,
          billingOracleProviderKey: nextProvider,
          billingOracleProviderConfig: nextConfig,
          updatedAt: now,
        })
        .where(eq(appBillingOracleConfig.id, existingPricing.id));
    } else {
      await db.insert(appBillingOracleConfig).values({
        id: uuidv4(),
        clientId: app.id,
        billingDisplayCurrency: nextCurrency,
        billingOracleProviderKey: nextProvider,
        billingOracleProviderConfig: nextConfig,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  // Provider apps are self-service in the MVP, so OIDC config updates apply immediately.
  if (app.oidcClientId) {
    const clientRowsPut = await db
      .select()
      .from(oidcClients)
      .where(eq(oidcClients.id, app.oidcClientId))
      .limit(1);
    const client = clientRowsPut[0];

    if (client) {
      const clientUpdates: Parameters<typeof updateClientConfig>[1] = {};
      if (body.name) clientUpdates.displayName = body.name;
      // Public app_ never stores redirect URIs (authorization_code is on web_).
      clientUpdates.redirectUris = [];
      if (body.tokenEndpointAuthMethod)
        clientUpdates.tokenEndpointAuthMethod = body.tokenEndpointAuthMethod;
      if (body.allowedScopes) {
        const validScopeValues = new Set(OIDC_SCOPES.map((s) => s.value));
        const filtered = String(body.allowedScopes)
          .split(/[,\s]+/)
          .filter((s) => s && validScopeValues.has(s))
          .join(" ");
        clientUpdates.allowedScopes = filtered || DEFAULT_OIDC_SCOPES;
      }
      if (body.grantTypes) clientUpdates.grantTypes = body.grantTypes;

      const baseGrants =
        clientUpdates.grantTypes ?? client.grantTypes.split(",").filter(Boolean);
      clientUpdates.grantTypes = syncPublicClientGrantTypes(
        baseGrants,
        [],
        client.clientId,
      );

      const nextGrantTypes = clientUpdates.grantTypes;
      const nextInitiateLoginUri = client.initiateLoginUri?.trim();
      const nextDeviceThirdPartyInitiateLogin = client.deviceThirdPartyInitiateLogin === 1;
      if (
        nextDeviceThirdPartyInitiateLogin &&
        nextInitiateLoginUri &&
        nextGrantTypes.includes(DEVICE_CODE_GRANT)
      ) {
        const allowedScopes = (
          clientUpdates.allowedScopes ?? client.allowedScopes
        )
          .split(/[,\s]+/)
          .filter(Boolean);
        if (!allowedScopes.includes("users:token")) {
          clientUpdates.allowedScopes = [...allowedScopes, "users:token"].join(" ");
        }
      }

      if (Object.keys(clientUpdates).length > 0) {
        await updateClientConfig(client.clientId, clientUpdates);
        resetProvider();
      }

      if (await demotePublicClientWhenM2mSiblingExists(app.id)) {
        resetProvider();
      }
    }
  }

  if (body.backendDeviceHelper === false) {
    if (await removeM2mBackendClient(app.id)) {
      resetProvider();
    }
  } else if (body.backendDeviceHelper === true) {
    await ensureM2mBackendClient({
      appInternalId: app.id,
      appDisplayName:
        typeof body.name === "string" && body.name.trim()
          ? body.name.trim()
          : app.name,
    });
    if (await demotePublicClientWhenM2mSiblingExists(app.id)) {
      resetProvider();
    }
  }

  if (body.confidentialWebHelper === false) {
    if (await removeConfidentialWebClient(app.id)) {
      resetProvider();
    }
  } else if (body.confidentialWebHelper === true) {
    const webRedirects = Array.isArray(body.confidentialWebRedirectUris)
      ? body.confidentialWebRedirectUris
          .filter((u: unknown): u is string => typeof u === "string" && u.trim().length > 0)
          .map((u: string) => u.trim())
      : undefined;
    await ensureConfidentialWebClient({
      appInternalId: app.id,
      appDisplayName:
        typeof body.name === "string" && body.name.trim()
          ? body.name.trim()
          : app.name,
      redirectUris: webRedirects,
    });
    if (await demotePublicClientWhenM2mSiblingExists(app.id)) {
      resetProvider();
    }
  }

  // Update confidential web sibling redirect URIs independently of the toggle.
  if (
    Array.isArray(body.confidentialWebRedirectUris) &&
    body.confidentialWebHelper !== false
  ) {
    const webSummary = await loadConfidentialWebOidcClientSummary(app.id);
    if (webSummary) {
      const webRedirects = body.confidentialWebRedirectUris
        .filter((u: unknown): u is string => typeof u === "string" && u.trim().length > 0)
        .map((u: string) => u.trim());
      const grantTypes = syncConfidentialWebGrantTypes(
        ["refresh_token"],
        webRedirects,
      );
      const shapeError = validateConfidentialWebShape({
        tokenEndpointAuthMethod: "client_secret_post",
        redirectUris: webRedirects,
        grantTypes,
      });
      if (shapeError && webRedirects.length === 0 && grantTypes.includes("authorization_code")) {
        return NextResponse.json(shapeError, { status: 400 });
      }
      // Allow empty redirects while configuring; auth_code is stripped until a URI is added.
      await updateClientConfig(webSummary.clientId, {
        redirectUris: webRedirects,
        grantTypes,
      });
      resetProvider();
    }
  }

  if (await syncBackendM2mAllowedScopesFromPublicApp(app.id)) {
    resetProvider();
  }

  const m2mAfter = await loadM2mOidcClientSummary(app.id);
  const webAfter = await loadConfidentialWebOidcClientSummary(app.id);

  return NextResponse.json({
    success: true,
    m2mOidcClient: m2mAfter,
    webOidcClient: webAfter,
  });
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: clientId } = await params;
  const auth = await getAuthorizedProviderApp(clientId);
  if (!auth) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  if (auth.app.ownerId !== auth.userId) {
    return NextResponse.json(
      { error: "Only the app owner can delete this app." },
      { status: 403 },
    );
  }

  try {
    await deleteDeveloperAppAndRelatedData(auth.app.id, auth.app.oidcClientId ?? null);
  } catch (err) {
    if (err instanceof AppHasUnsettledPrepaidPayments) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 409 });
    }
    throw err;
  }

  return new NextResponse(null, { status: 204 });
}
