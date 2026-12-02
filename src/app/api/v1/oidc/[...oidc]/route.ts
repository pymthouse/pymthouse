/**
 * Catch-all route that delegates all standard OIDC endpoints to node-oidc-provider.
 *
 * Handles: /api/v1/oidc/auth, /api/v1/oidc/token, /api/v1/oidc/userinfo,
 * /api/v1/oidc/jwks, /api/v1/oidc/device/auth, .well-known/openid-configuration, etc.
 *
 * A token request PymtHouse answers itself is answered first (token-intercepts.ts);
 * everything else goes through the provider bridge (provider-bridge.ts).
 */

import { NextRequest, NextResponse } from "next/server";

import { answerWithProvider } from "./provider-bridge";
import { interceptTokenRequest } from "./token-intercepts";
import { postedForm, providerPath, withRequiredResource } from "./utils";

async function handleOIDC(request: NextRequest): Promise<NextResponse> {
  const url = new URL(request.url);
  const path = providerPath(url.pathname);
  const received = request.body ? Buffer.from(await request.arrayBuffer()) : null;
  const form = postedForm(request, received);
  const intercepted = form && path === "/token" ? await interceptTokenRequest(request, form) : null;
  return (
    intercepted ??
    answerWithProvider(request, { path, search: url.search, body: withRequiredResource(path, form, received) })
  );
}

export const GET = handleOIDC;
export const POST = handleOIDC;
export const PUT = handleOIDC;
export const DELETE = handleOIDC;
export const OPTIONS = handleOIDC;
