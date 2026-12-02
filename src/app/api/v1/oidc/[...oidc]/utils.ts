import { normalizeProviderPath, PROVIDER_ENDPOINT_PATHS } from "@/lib/oidc/routes";
import { getIssuer, OIDC_MOUNT_PATH, getPublicOrigin } from "@/lib/oidc/issuer-urls";

export function deriveExternalOriginFromHeaders(headers: Headers): string {
  const publicFallback = getPublicOrigin();
  const xfHostRaw = headers.get("x-forwarded-host");
  if (!xfHostRaw) return publicFallback;

  const xfProtoRaw = headers.get("x-forwarded-proto");
  const host = xfHostRaw.split(",")[0]?.trim();
  const protoCandidate = xfProtoRaw?.split(",")[0]?.trim().toLowerCase();
  const proto =
    protoCandidate === "http" || protoCandidate === "https"
      ? protoCandidate
      : new URL(publicFallback).protocol.replace(":", "");

  if (!host) return publicFallback;
  return `${proto}://${host}`;
}

/**
 * Origins allowed for OIDC redirects alongside registered client redirect URIs.
 * Includes the public issuer origin plus hosts from `getTrustedLoginHosts()`; custom login
 * hostnames come only from `getVerifiedCustomLoginDomainHosts()` (enabled + DNS-verified),
 * never unverified custom domains.
 */
export async function getTrustedOidcOrigins(): Promise<Set<string>> {
  const publicOrigin = getPublicOrigin();
  const { getTrustedLoginHosts } = await import("@/lib/oidc/custom-domains");
  const trustedHosts = await getTrustedLoginHosts();

  const origins = new Set<string>();
  origins.add(new URL(publicOrigin).origin);

  for (const host of trustedHosts) {
    if (host.includes("localhost") || host.startsWith("127.")) {
      origins.add(`http://${host}`);
    } else {
      origins.add(`https://${host}`);
    }
  }

  return origins;
}

export function resolveRedirectLocation(
  location: string,
  origin: string,
  allowedOrigins?: Set<string>,
): URL {
  if (/^https?:\/\//i.test(location)) {
    const redirectUrl = new URL(location);
    if (allowedOrigins && !allowedOrigins.has(redirectUrl.origin)) {
      throw new Error(`[OIDC] Redirect to unregistered origin blocked: ${redirectUrl.origin}`);
    }
    return redirectUrl;
  }

  if (
    location.startsWith("/") &&
    !location.startsWith(OIDC_MOUNT_PATH) &&
    Object.values(PROVIDER_ENDPOINT_PATHS).some((path) => location.startsWith(path))
  ) {
    return new URL(`${OIDC_MOUNT_PATH}${location}`, origin);
  }

  return new URL(location, origin);
}

const RESOURCE_REQUIRED_GRANTS = new Set([
  "urn:ietf:params:oauth:grant-type:device_code",
  "authorization_code",
  "refresh_token",
]);

const DEBUG_OIDC_LOGS = process.env.OIDC_DEBUG_LOGS === "1";

/** The path relative to the provider's mount point, with legacy aliases resolved. */
export function providerPath(pathname: string): string {
  const relative = pathname.startsWith(OIDC_MOUNT_PATH) ? pathname.slice(OIDC_MOUNT_PATH.length) || "/" : pathname;
  const normalized = normalizeProviderPath(relative);
  if (DEBUG_OIDC_LOGS && normalized !== relative) {
    console.info("[OIDC] route alias", { from: relative, to: normalized });
  }
  return normalized;
}

/** The form of a non-empty form-encoded POST, or null. */
export function postedForm(request: Request, body: Buffer | null): URLSearchParams | null {
  const contentType = request.headers.get("content-type") || "";
  if (request.method !== "POST" || !contentType.includes("application/x-www-form-urlencoded")) return null;
  if (!body || body.length === 0) return null;
  return new URLSearchParams(body.toString("utf-8"));
}

/**
 * RFC 8707 strict mode: a token-issuing request names a resource, so access tokens are always
 * audience-bound JWTs. The body with the issuer added as the resource when it names none.
 */
export function withRequiredResource(path: string, form: URLSearchParams | null, body: Buffer | null): Buffer | null {
  if (!form || (path !== "/device/auth" && path !== "/token")) return body;
  const grantType = form.get("grant_type");
  const needsResource = path === "/device/auth" || (grantType !== null && RESOURCE_REQUIRED_GRANTS.has(grantType));
  if (!needsResource || form.has("resource")) return body;
  const withResource = new URLSearchParams(form);
  withResource.set("resource", getIssuer());
  return Buffer.from(withResource.toString(), "utf-8");
}
