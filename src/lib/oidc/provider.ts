/**
 * node-oidc-provider configuration.
 *
 * Replaces the 7 custom OIDC route files with a single certified provider.
 */

import { Provider, errors as oidcErrors, interactionPolicy } from "oidc-provider";
import type { Configuration, ClientMetadata, KoaContextWithOIDC } from "oidc-provider";
import { browserSignInCheck, endBrowserSignIn } from "@/lib/oidc/browser-sign-in";
import { consentPromptNeeded } from "@/lib/oidc/consent-prompt";
import {
  oidcInteractionPath,
  redirectUrisForOidcClient,
} from "@/lib/oidc/customer-service-id";
import { loadExistingGrant } from "@/lib/oidc/load-existing-grant";
import { OIDC_ID_TOKEN_TTL_SECONDS, resolveOidcProviderTtls } from "@/lib/oidc/ttl";
import { PostgresOidcAdapter } from "./adapter";
import { findAccount } from "./account";
import { getBuilderApiResource, getIssuer, getResourceDiscoveryMetadata } from "./issuer-urls";
import { hashClientSecret } from "./clients";
import { toProviderScopeMetadata } from "./scopes";
import { parseGrantTypes } from "./grants";
import { getTrustedLoginHosts, normalizeDomain } from "./custom-domains";
import { getTrustedSigningJwks, getTrustedSigningKeyIds } from "./jwks";
import { initiateLoginUriAcceptedByOidcProvider } from "./third-party-initiate-login";
import { db } from "@/db/index";
import { oidcClients, appAllowedDomains, developerApps } from "@/db/schema";
import { eq, or } from "drizzle-orm";
import { timingSafeEqual } from "node:crypto";

/**
 * Grants that depend on a registered redirect_uri (RFC 6749 §3.1.2). All other
 * grants — notably the Device Authorization Grant (RFC 8628) and Client
 * Credentials — never use a redirect_uri.
 */
const REDIRECT_DEPENDENT_GRANTS = new Set(["authorization_code", "implicit"]);

/**
 * Load clients from the `oidc_clients` table and convert to the
 * node-oidc-provider ClientMetadata format.
 */
async function loadClients(): Promise<ClientMetadata[]> {
  const rows = await db.select().from(oidcClients);

  return rows.map((row) => {
    const redirectUris = redirectUrisForOidcClient(
      row.clientId,
      JSON.parse(row.redirectUris) as string[],
    )
      // Expand wildcard patterns into common localhost ports.
      // node-oidc-provider requires exact redirect URI matching per spec.
      .flatMap((uri) => {
        if (!uri.includes("*")) return [uri];
        // Expand localhost:* to common dev ports
        const expanded: string[] = [];
        const commonPorts = [
          "3000", "3001", "3002", "3003", "3004", "3005",
          "4000", "4001", "4200", "5000", "5173", "5174",
          "8000", "8080", "8081", "8888", "9000",
        ];
        for (const port of commonPorts) {
          expanded.push(uri.replace(/:\*/, `:${port}`).replaceAll("*", ""));
        }
        return expanded;
      });

    const grantTypes = parseGrantTypes(row.grantTypes);

    // Device Authorization (RFC 8628) and Client Credentials never use a
    // redirect_uri, but node-oidc-provider rejects a client that advertises the
    // `code` response type without one — which would make a device-flow-only
    // client fail client authentication at BOTH the device and token endpoints.
    // A client with no redirect_uri cannot complete a redirect-based flow
    // anyway, so drop only the redirect-dependent grants for the provider rather
    // than registering a fake redirect_uri. Adding a redirect_uri later
    // transparently re-enables Authorization Code login for the same client.
    const hasRedirectUris = redirectUris.length > 0;
    const providerGrantTypes = hasRedirectUris
      ? grantTypes
      : grantTypes.filter((grant) => !REDIRECT_DEPENDENT_GRANTS.has(grant));

    const meta: ClientMetadata = {
      client_id: row.clientId,
      client_name: row.displayName,
      redirect_uris: redirectUris,
      grant_types: providerGrantTypes,
      token_endpoint_auth_method: row.tokenEndpointAuthMethod as "none" | "client_secret_post" | "client_secret_basic",
      scope: toProviderScopeMetadata(row.allowedScopes, row.clientId),
    };
    meta.response_types = providerGrantTypes.includes("authorization_code") ? ["code"] : [];

    if (row.clientSecretHash) {
      meta.client_secret = row.clientSecretHash;
      meta.client_secret_expires_at = 0;
    }

    // White-label client metadata
    if (row.postLogoutRedirectUris) {
      try {
        const parsed = JSON.parse(row.postLogoutRedirectUris) as string[];
        if (parsed.length > 0) meta.post_logout_redirect_uris = parsed;
      } catch { /* malformed JSON, skip */ }
    }
    if (
      row.initiateLoginUri &&
      initiateLoginUriAcceptedByOidcProvider(row.initiateLoginUri)
    ) {
      meta.initiate_login_uri = row.initiateLoginUri;
    }
    if (row.logoUri) meta.logo_uri = row.logoUri;
    if (row.policyUri) meta.policy_uri = row.policyUri;
    if (row.tosUri) meta.tos_uri = row.tosUri;
    if (row.clientUri) meta.client_uri = row.clientUri;

    return meta;
  });
}

function patchHashedClientSecretComparison(provider: Provider): void {
  const clientPrototype = (
    provider.Client as unknown as {
      prototype?: {
        compareClientSecret?: (actual: string) => Promise<boolean> | boolean;
        __pmthHashedSecretPatchApplied?: boolean;
      };
    }
  ).prototype;

  if (!clientPrototype?.compareClientSecret) {
    return;
  }

  if (clientPrototype.__pmthHashedSecretPatchApplied) {
    return;
  }

  const originalCompare = clientPrototype.compareClientSecret;
  clientPrototype.compareClientSecret = async function patchedCompare(actual: string) {
    const storedSecret = (this as { clientSecret?: string }).clientSecret;
    if (typeof storedSecret === "string" && /^[a-f0-9]{64}$/i.test(storedSecret)) {
      const actualHash = hashClientSecret(actual ?? "");
      const stored = Buffer.from(storedSecret);
      const provided = Buffer.from(actualHash);
      if (stored.length !== provided.length) {
        return false;
      }
      return timingSafeEqual(stored, provided);
    }
    return originalCompare.call(this, actual);
  };

  clientPrototype.__pmthHashedSecretPatchApplied = true;
}

/**
 * Build the interaction policy: sign-in prompts that follow the browser's PymtHouse sign-in, and
 * consent prompts for new scopes.
 */
function buildInteractionPolicy() {
  const basePolicy = interactionPolicy.base();

  basePolicy.get("login")?.checks.add(browserSignInCheck());

  const consent = basePolicy.find((p) => p.name === "consent");
  if (consent) {
    const { Check } = interactionPolicy;
    consent.checks.clear();
    consent.checks.add(
      new Check(
        "native_client_prompt",
        "consent required for third-party clients",
        async (ctx) => {
          const oidc = ctx.oidc;
          const clientId = oidc.client?.clientId;
          const needed = await consentPromptNeeded({
            requestedScopes: oidc.requestParamScopes,
            resultConsentGrantId: oidc.result?.consent?.grantId,
            sessionGrantId: clientId
              ? oidc.session?.grantIdFor(clientId)
              : undefined,
            findGrant: async (grantId) =>
              oidc.provider.Grant.find(grantId),
          });
          return needed ? Check.REQUEST_PROMPT : Check.NO_NEED_TO_PROMPT;
        },
        (ctx) => ({ scopes: ctx.oidc.requestParamScopes }),
      ),
    );
  }

  return basePolicy;
}

let _provider: Provider | null = null;
let _providerPromise: Promise<Provider> | null = null;
/** Kids the cached provider was built with, and when that was last checked against the database. */
let _providerKeyIds: string | null = null;
let _providerKeyIdsCheckedAt = 0;
/**
 * How often a warm instance checks whether the trusted signing keys changed. A
 * rotation or revocation reaches every instance within this time, without a
 * redeploy.
 */
const SIGNING_KEY_CHECK_INTERVAL_MS = 60_000;
let _cleanupInterval: ReturnType<typeof setInterval> | null = null;

// TTL-cached CORS snapshot (refreshes every 60s)
let _corsCache: {
  trustedHosts: string[];
  clientOrigins: Map<string, Set<string>>;
} | null = null;
let _corsCacheExpiry = 0;
const CORS_CACHE_TTL_MS = 60_000;

async function getCorsSnapshot() {
  const now = Date.now();
  if (_corsCache && now < _corsCacheExpiry) return _corsCache;
  _corsCache = await buildCorsSnapshot();
  _corsCacheExpiry = now + CORS_CACHE_TTL_MS;
  return _corsCache;
}

async function buildCorsSnapshot(): Promise<{
  trustedHosts: string[];
  clientOrigins: Map<string, Set<string>>;
}> {
  // One join instead of a per-client fan-out. This snapshot is awaited during
  // provider construction, so a 1+2N query walk stalled every cold start.
  const [trustedHosts, rows] = await Promise.all([
    getTrustedLoginHosts(),
    db
      .select({
        clientId: oidcClients.clientId,
        domain: appAllowedDomains.domain,
      })
      .from(oidcClients)
      .innerJoin(
        developerApps,
        or(
          eq(developerApps.oidcClientId, oidcClients.id),
          eq(developerApps.m2mOidcClientId, oidcClients.id),
          eq(developerApps.webOidcClientId, oidcClients.id),
        ),
      )
      .innerJoin(
        appAllowedDomains,
        eq(appAllowedDomains.appId, developerApps.id),
      ),
  ]);

  const clientOrigins = new Map<string, Set<string>>();
  for (const row of rows) {
    let origins = clientOrigins.get(row.clientId);
    if (!origins) {
      origins = new Set<string>();
      clientOrigins.set(row.clientId, origins);
    }
    origins.add(row.domain);
  }

  return { trustedHosts, clientOrigins };
}

/**
 * The token-endpoint answer for an RFC 8707 `resource` parameter: the issuer
 * and the Builder/payments API's resource identifier are known; anything else
 * is `invalid_target`. A token minted for the resource names it as `aud` and
 * is the only kind the Builder/billing/end-user surfaces accept once the
 * migration window closes (docs/adr-resource-server.md). Exported for tests.
 */
export async function resolveResourceServerInfo(
  resourceIndicator: string,
  accessTokenTTL: number,
): Promise<{
  scope: string;
  audience: string;
  accessTokenFormat: "jwt";
  accessTokenTTL: number;
  jwt: { sign: { alg: "RS256" } };
}> {
  const issuer = getIssuer();
  const builderResource = getBuilderApiResource();
  const known = resourceIndicator === issuer || resourceIndicator === builderResource;
  if (!known) {
    throw new oidcErrors.InvalidTarget(`Unknown resource indicator: ${resourceIndicator}`);
  }
  return {
    scope: "openid email profile sign:job users:read users:write users:token device:approve admin",
    audience: resourceIndicator,
    accessTokenFormat: "jwt",
    accessTokenTTL,
    jwt: {
      sign: { alg: "RS256" as const },
    },
  };
}

/**
 * Single-flight wrapper. Concurrent requests arriving on a cold instance used to
 * each build their own provider, multiplying the init queries.
 */
export async function getProvider(): Promise<Provider> {
  if (_provider && !(await signingKeysChanged())) return _provider;
  _providerPromise ??= buildProvider().finally(() => {
    _providerPromise = null;
  });
  return _providerPromise;
}

/**
 * True (and the cached provider dropped) when the trusted signing keys differ
 * from those the provider was built with. Checked at most once a minute.
 */
async function signingKeysChanged(): Promise<boolean> {
  const now = Date.now();
  if (now - _providerKeyIdsCheckedAt < SIGNING_KEY_CHECK_INTERVAL_MS) return false;
  _providerKeyIdsCheckedAt = now;
  const current = (await getTrustedSigningKeyIds()).join(",");
  if (current === _providerKeyIds) return false;
  resetProvider();
  return true;
}

async function buildProvider(): Promise<Provider> {
  const issuer = getIssuer();
  const [jwks, clients] = await Promise.all([getTrustedSigningJwks(), loadClients()]);
  const oidcTtls = resolveOidcProviderTtls();

  const configuration: Configuration = {
    adapter: PostgresOidcAdapter,

    clients,

    findAccount,

    jwks: jwks as Configuration["jwks"],

    // Allow CORS from redirect URI origins, whitelisted domains, custom login domains, plus the issuer origin.
    clientBasedCORS: (_ctx, origin, client) => {
      const issuerOrigin = new URL(issuer).origin;
      if (origin === issuerOrigin) {
        return true;
      }

      // Use cached snapshot (refreshed in background via TTL)
      const corsSnapshot = _corsCache;

      try {
        const originUrl = new URL(origin);
        const originHost = normalizeDomain(originUrl.host);
        if (
          corsSnapshot?.trustedHosts.some(
            (h) => normalizeDomain(h) === originHost,
          )
        ) {
          return true;
        }
      } catch {
        /* invalid origin */
      }

      const uris = client.redirectUris ?? [];
      const matchesRedirectUri = uris.some((uri) => {
        try {
          return new URL(uri).origin === origin;
        } catch {
          return false;
        }
      });
      if (matchesRedirectUri) return true;

      const allowed = corsSnapshot?.clientOrigins.get(client.clientId);
      if (allowed?.has(origin)) return true;

      // Trigger async refresh so next request picks up changes
      void getCorsSnapshot();

      return false;
    },

    scopes: [
      "openid",
      "email",
      "profile",
      "sign:job",
      "users:read",
      "users:write",
      "users:token",
      "device:approve",
      "admin",
    ],

    claims: {
      openid: ["sub"],
      email: ["email", "email_verified"],
      profile: ["name"],
      "sign:job": ["sub"],
      "users:read": ["sub"],
      "users:write": ["sub"],
      "users:token": ["sub"],
      "device:approve": ["sub"],
      admin: ["sub"],
    },

    // Only support code flow
    responseTypes: ["code"],

    // Support these auth methods
    clientAuthMethods: ["none", "client_secret_post", "client_secret_basic"],

    // PKCE required for public clients
    pkce: {
      required: (_ctx, client) => client.tokenEndpointAuthMethod === "none",
    },

    // Rotate refresh tokens on use
    rotateRefreshToken: true,

    // Always issue refresh tokens when refresh_token grant is allowed
    issueRefreshToken: async (_ctx, client, code) => {
      if (!client.grantTypeAllowed("refresh_token")) return false;
      return true;
    },

    // Merged into the provider's own discovery document, so integrators using
    // issuer discovery find the Builder/payments resource (RFC 8707).
    discovery: getResourceDiscoveryMetadata(),

    features: {
      devInteractions: { enabled: false },
      clientCredentials: { enabled: true },
      deviceFlow: {
        enabled: true,
        charset: "base-20",
        mask: "****-****",
        // Redirect the provider's built-in device pages to our custom React UI.
        // Without these overrides, visiting `/api/v1/oidc/device/<code>` renders
        // the provider's default HTML which fails (devInteractions is off).
        userCodeInputSource: async (ctx, _form, _out, _err) => {
          const u = new URL(`${issuer.replace(/\/api\/v1\/oidc$/, "")}/oidc/device`);
          const cid = ctx.oidc?.client?.clientId;
          if (cid) u.searchParams.set("client_id", cid);
          u.searchParams.set("iss", getIssuer());
          ctx.redirect(u.toString());
        },
        userCodeConfirmSource: async (ctx, _form, client, _deviceInfo, userCode) => {
          const u = new URL(`${issuer.replace(/\/api\/v1\/oidc$/, "")}/oidc/device`);
          u.searchParams.set("user_code", userCode);
          const cid = client?.clientId ?? ctx.oidc?.client?.clientId;
          if (cid) u.searchParams.set("client_id", cid);
          u.searchParams.set("iss", getIssuer());
          ctx.redirect(u.toString());
        },
        successSource: async (ctx) => {
          ctx.body = `<!DOCTYPE html><html><head><title>Device Authorized</title></head>`
            + `<body><h1>Device Authorized</h1><p>You can close this window and return to your device.</p></body></html>`;
        },
      },
      rpInitiatedLogout: { enabled: true },
      userinfo: { enabled: true },
      revocation: { enabled: true },
      introspection: { enabled: true },
      resourceIndicators: {
        enabled: true,
        defaultResource: async (_ctx, _client, oneOf) => {
          // RFC 8707 strict mode: require an explicit resource parameter.
          // When the grant already has a single resource bound, allow it through;
          // otherwise return the issuer so the provider can validate it.
          if (typeof oneOf === "string") return oneOf;
          if (Array.isArray(oneOf) && oneOf.length === 1) return oneOf[0];
          return issuer;
        },
        getResourceServerInfo: async (_ctx, resourceIndicator, _client) =>
          resolveResourceServerInfo(resourceIndicator, oidcTtls.accessToken),
        useGrantedResource: async () => true,
      },
    },

    // Access default 1h; refresh/grant/session share OIDC_REFRESH_TOKEN_TTL_SECONDS
    // (default 90d). Programmatic mint and signer JWTs do not use these values.
    ttl: {
      AccessToken: oidcTtls.accessToken,
      AuthorizationCode: 600,     // 10 minutes
      DeviceCode: 600,            // 10 minutes
      IdToken: OIDC_ID_TOKEN_TTL_SECONDS,
      RefreshToken: oidcTtls.refreshToken,
      Interaction: 1800,          // 30 minutes — gives users time to complete login without timing out
      Session: oidcTtls.session,
      Grant: oidcTtls.grant,
    },

    // Interaction URL — redirect to our custom consent/login pages
    interactions: {
      policy: buildInteractionPolicy(),
      url: async (_ctx: KoaContextWithOIDC, interaction) => {
        const clientId = interaction.params?.client_id;
        return oidcInteractionPath(
          interaction.uid,
          typeof clientId === "string" ? clientId : null,
        );
      },
    },

    // Cookie signing keys and path
    cookies: {
      keys: (() => {
        const secret = process.env.NEXTAUTH_SECRET;
        if (!secret && process.env.NODE_ENV === "production") {
          throw new Error(
            "NEXTAUTH_SECRET must be set in production. " +
            "Generate one with: openssl rand -base64 32",
          );
        }
        return [secret ?? "dev-secret-change-me"];
      })(),
      // Use path=/ so _interaction cookie is sent for /oidc/interaction, /api/v1/oidc/interaction,
      // and consent POSTs. The default (path=destination) would restrict the cookie to the
      // interaction URL only, breaking client-side POSTs to the API route.
      short: {
        httpOnly: true,
        sameSite: "lax" as const,
        path: "/",
      },
      long: {
        httpOnly: true,
        sameSite: "lax" as const,
        path: "/",
      },
    },

    // Conformant id_token claims (only include sub by default, rest via userinfo)
    // Set to false to include claims in id_token directly (matching current behavior)
    conformIdTokenClaims: false,

    // RS256 only
    enabledJWA: {
      idTokenSigningAlgValues: ["RS256"],
    },

    loadExistingGrant,
  };

  _provider = new Provider(issuer, configuration);
  _providerKeyIds = jwks.keys.map((key) => key.kid).join(",");
  _providerKeyIdsCheckedAt = Date.now();
  patchHashedClientSecretComparison(_provider);
  _provider.on("server_error", (ctx, err) => {
    const clientId = (ctx as { oidc?: { client?: { clientId?: string } } })
      .oidc?.client?.clientId;
    console.error("[OIDC] server_error", {
      path: (ctx as { path?: string }).path,
      clientId,
      err,
    });
  });

  _provider.use(endBrowserSignIn);

  // Trust the proxy (Next.js + reverse proxy)
  _provider.proxy = true;

  // Seed the CORS cache
  await getCorsSnapshot();

  // Run periodic cleanup of expired adapter rows (deduplicated)
  if (_cleanupInterval) clearInterval(_cleanupInterval);
  _cleanupInterval = setInterval(() => {
    PostgresOidcAdapter.cleanup().catch((err) =>
      console.error("Oidc cleanup failed", err),
    );
  }, 10 * 60 * 1000);

  return _provider;
}

/**
 * Reset the cached provider instance, forcing re-initialization on the next
 * call to getProvider(). Call this after updating client metadata (e.g. from
 * the app settings API) so the provider picks up the changes.
 */
export function resetProvider(): void {
  if (_cleanupInterval) {
    clearInterval(_cleanupInterval);
    _cleanupInterval = null;
  }
  _corsCache = null;
  _corsCacheExpiry = 0;
  _provider = null;
  _providerPromise = null;
  _providerKeyIds = null;
}
