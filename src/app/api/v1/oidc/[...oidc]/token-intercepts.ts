/**
 * Token requests PymtHouse answers itself, before node-oidc-provider sees them: router
 * tokens (by the M2M client or by an app user's API key), programmatic refresh-token rotation, the signer token mints, and RFC 8693 token
 * exchange. Each is recognised from the request's form, parsed once by the route, in this
 * order; anything else (and a refresh token this layer does not know) goes on to the provider.
 */
import { after, NextRequest, NextResponse } from "next/server";

import { createCorrelationId } from "@/lib/audit";
import {
  AppScopedSignerTokenExchangeError,
  handleIssuerApiKeySignerTokenExchange,
  isApiKeySubjectTokenType,
  looksLikeAppApiKeySubjectToken,
  SUBJECT_ACCESS_TOKEN_TYPE,
} from "@/lib/oidc/app-scoped-signer-token-exchange";
import {
  handleDeviceApprovalTokenExchange,
  isDeviceApprovalTokenExchangeRequest,
} from "@/lib/oidc/device-token-exchange";
import { handleGatewayTokenExchange, isGatewayTokenExchangeRequest } from "@/lib/oidc/gateway-token-exchange";
import {
  handleM2mOwnerSignJob,
  handleMintUserSignerToken,
  isM2mOwnerSignJobRequest,
  isMintUserSignerTokenRequest,
  MintUserSignerTokenError,
} from "@/lib/oidc/mint-user-signer-token";
import { rotateProgrammaticRefreshToken } from "@/lib/oidc/programmatic-tokens";
import { assertSignJobNotMixedWithAdmin, SignJobScopeExclusivityError } from "@/lib/oidc/scopes";
import { handleSignerJwtTokenExchange, isSignerJwtTokenExchangeRequest } from "@/lib/oidc/signer-jwt-token-exchange";
import { handleTokenExchange, isTokenExchangeGrant, TokenExchangeError } from "@/lib/oidc/token-exchange";
import { moveAppUserBalanceOnUse } from "@/lib/clearinghouse/app-user-balance-migration";
import { grantStarterCreditOnUse } from "@/lib/clearinghouse/starter-credit";
import {
  defaultRouterTokenDeps,
  handleRouterTokenRequest,
  RouterTokenError,
  routerTokenRequest,
  type RouterTokenRequest,
} from "@/lib/oidc/mint-router-token";
import { clientCredentialsFromTokenRequest } from "@/lib/oidc/token-request-client-credentials";

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" } as const;

/** The signer-JWT exchange is deprecated in favour of the app-scoped token route. */
const SIGNER_JWT_DEPRECATION = {
  ...NO_STORE,
  Deprecation: "true",
  Link: '</api/v1/apps/{clientId}/oidc/token>; rel="successor-version"',
  Sunset: "2026-10-01",
} as const;

type TokenForm = {
  params: URLSearchParams;
  grantType: string;
  clientId: string;
  clientSecret: string;
};

function noStore(result: unknown, headers: Record<string, string> = NO_STORE): NextResponse {
  return NextResponse.json(result, { headers });
}

function requestedScopesFromParams(params: URLSearchParams): string[] {
  return (params.get("scope") || "")
    .split(/[\s,]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
}

function mintSignerTokenErrorResponse(err: unknown): NextResponse | null {
  if (err instanceof MintUserSignerTokenError) {
    return NextResponse.json(
      {
        error: err.code,
        error_description: err.message,
        // Additive: `error` keeps its OAuth meaning, `reason` narrows a billing
        // rejection to the same code GET billing/state reports.
        ...(err.reason ? { reason: err.reason } : {}),
      },
      { status: err.status },
    );
  }
  if (err instanceof SignJobScopeExclusivityError) {
    return NextResponse.json({ error: err.code, error_description: err.message }, { status: 400 });
  }
  return null;
}

/** A signer token mint, with the mints' shared error answers. */
async function signerMint(form: TokenForm, label: string, mint: () => Promise<unknown>): Promise<NextResponse> {
  try {
    assertSignJobNotMixedWithAdmin(requestedScopesFromParams(form.params));
    return noStore(await mint());
  } catch (err) {
    const response = mintSignerTokenErrorResponse(err);
    if (response) return response;
    console.error(`[OIDC] ${label} error:`, err);
    return NextResponse.json(
      { error: "server_error", error_description: "Internal error during token mint" },
      { status: 500 },
    );
  }
}

/** A router token (mint-router-token.ts), or its refusal. */
async function routerTokenResponse(request: RouterTokenRequest): Promise<NextResponse> {
  try {
    return noStore(
      await handleRouterTokenRequest(request, {
        ...defaultRouterTokenDeps,
        // After the response: a builder's first paid use earns their starter credit, and a user of a moved
        // app has their OpenMeter balance carried into their allocation. Neither throws.
        onPaidBy: (payer) => after(() => Promise.all([grantStarterCreditOnUse(payer), moveAppUserBalanceOnUse(payer)])),
      }),
    );
  } catch (err) {
    if (err instanceof RouterTokenError) {
      const headers: Record<string, string> = { ...NO_STORE };
      if (err.status === 401) headers["WWW-Authenticate"] = 'Basic realm="token"';
      return NextResponse.json({ error: err.code, error_description: err.message }, { status: err.status, headers });
    }
    console.error("[OIDC] router token error:", err);
    return NextResponse.json(
      { error: "server_error", error_description: "Internal error during router token mint" },
      { status: 500 },
    );
  }
}

/** A programmatic refresh token rotated here, or null for the provider's own. */
async function refreshResponse(form: TokenForm): Promise<NextResponse | null> {
  const refreshed = await rotateProgrammaticRefreshToken({
    refreshToken: form.params.get("refresh_token") || "",
    clientId: form.clientId,
    clientSecret: form.clientSecret,
  });
  return refreshed ? noStore(refreshed) : null;
}

/** The RFC 8693 exchange the subject token's type and resource select. */
async function exchangeResult(form: TokenForm): Promise<NextResponse> {
  const { params, grantType, clientId, clientSecret } = form;
  const subjectToken = params.get("subject_token") || "";
  const subjectTokenType = params.get("subject_token_type") || "";
  const resource = params.get("resource");
  const audience = params.getAll("audience");

  if (isDeviceApprovalTokenExchangeRequest({ grantType, subjectTokenType, resource })) {
    return noStore(
      await handleDeviceApprovalTokenExchange({
        clientId,
        clientSecret,
        subjectToken,
        subjectTokenType,
        resource,
        requestedTokenType: params.get("requested_token_type"),
        audience,
      }),
    );
  }

  // API key → SignerSession (same envelope as app-scoped). Prefer the
  // canonical RFC 8693 private type; keep legacy access_token + key-shape.
  const isLegacyApiKeyExchange =
    subjectTokenType.trim() === SUBJECT_ACCESS_TOKEN_TYPE && looksLikeAppApiKeySubjectToken(subjectToken);
  if (isApiKeySubjectTokenType(subjectTokenType) || isLegacyApiKeyExchange) {
    return noStore(
      await handleIssuerApiKeySignerTokenExchange({
        clientId,
        clientSecret,
        grantType,
        subjectToken,
        subjectTokenType,
        requestedTokenType: params.get("requested_token_type") || "",
        resource: resource || "",
        audiences: audience,
        discovery_url: params.get("discovery_url") || undefined,
        caps: params.getAll("caps"),
        correlationId: createCorrelationId(),
      }),
    );
  }

  if (isSignerJwtTokenExchangeRequest({ grantType, subjectTokenType, resource, audience })) {
    return noStore(
      await handleSignerJwtTokenExchange({ clientId, clientSecret, subjectToken, subjectTokenType, resource, audience }),
      SIGNER_JWT_DEPRECATION,
    );
  }

  if (isGatewayTokenExchangeRequest({ grantType, clientId, subjectTokenType, resource, audience })) {
    return noStore(
      await handleGatewayTokenExchange({
        clientId,
        clientSecret,
        subjectToken,
        subjectTokenType,
        resource,
        requestedTokenType: params.get("requested_token_type"),
        audience,
      }),
    );
  }

  return noStore(
    await handleTokenExchange({
      clientId,
      clientSecret,
      subjectToken,
      subjectTokenType,
      scope: params.get("scope") || undefined,
      resource: resource || undefined,
    }),
  );
}

function exchangeErrorResponse(err: unknown): NextResponse {
  if (err instanceof AppScopedSignerTokenExchangeError) {
    console.warn("[OIDC] api-key token exchange rejected", { code: err.code, detail: err.message });
    const headers: Record<string, string> = { ...NO_STORE };
    if (err.status === 401 && err.code === "invalid_client") {
      headers["WWW-Authenticate"] = 'Basic realm="token"';
    }
    return NextResponse.json({ error: err.code, error_description: err.message }, { status: err.status, headers });
  }
  if (err instanceof TokenExchangeError) {
    console.warn("[OIDC] token exchange rejected", { code: err.code, detail: err.message });
    return NextResponse.json({ error: err.code, error_description: err.publicDescription }, { status: 400 });
  }
  console.error("[OIDC] token exchange error:", err);
  return NextResponse.json(
    { error: "server_error", error_description: "Internal error during token exchange" },
    { status: 500 },
  );
}

/**
 * The answer to a form-encoded token request PymtHouse handles itself, or null for the
 * provider. `params` is the request's form.
 */
export async function interceptTokenRequest(
  request: NextRequest,
  params: URLSearchParams,
): Promise<NextResponse | null> {
  const grantType = params.get("grant_type") || "";
  const client = clientCredentialsFromTokenRequest(request, params);
  const form: TokenForm = { params, grantType, ...client };

  const router = routerTokenRequest(params, client);
  if (router) {
    return routerTokenResponse(router);
  }
  if (grantType === "refresh_token") {
    const refreshed = await refreshResponse(form);
    if (refreshed) return refreshed;
  }
  if (isMintUserSignerTokenRequest(params)) {
    return signerMint(form, "mint user signer token", () =>
      handleMintUserSignerToken({
        clientId: form.clientId,
        clientSecret: form.clientSecret,
        externalUserId: params.get("external_user_id") || "",
        scope: params.get("scope"),
      }),
    );
  }
  if (isM2mOwnerSignJobRequest(params)) {
    return signerMint(form, "M2M owner sign:job mint", () =>
      handleM2mOwnerSignJob({ clientId: form.clientId, clientSecret: form.clientSecret }),
    );
  }
  if (isTokenExchangeGrant(grantType)) {
    return exchangeResult(form).catch(exchangeErrorResponse);
  }
  return null;
}
