/**
 * The bridge between a Next.js request and node-oidc-provider, a Koa app that expects
 * Node's HTTP pair: the request becomes an IncomingMessage at the provider's mount path,
 * and what the provider writes to a ServerResponse becomes a NextResponse.
 *
 * On the way back, redirects are confined to allowed origins and keep their cookies, a
 * device authorization answer points at PymtHouse's own verification UI, and every answer
 * gets the security headers for its host.
 */
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";

import { NextRequest, NextResponse } from "next/server";

import { getInitiateLoginUriForDeviceFlow, getRegisteredRedirectOrigins } from "@/lib/oidc/clients";
import { isVerifiedCustomDomain } from "@/lib/oidc/custom-domains";
import { getIssuer, OIDC_MOUNT_PATH } from "@/lib/oidc/issuer-urls";
import { getProvider } from "@/lib/oidc/provider";
import { getSecureHeaders } from "@/lib/oidc/security";
import { deviceAuthVerificationUris } from "@/lib/oidc/third-party-initiate-login";

import { deriveExternalOriginFromHeaders, getTrustedOidcOrigins, resolveRedirectLocation } from "./utils";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** A request on its way to the provider, and what its answer is checked and rewritten against. */
type BridgeContext = {
  /** The provider-relative path, after aliasing, and the query. */
  path: string;
  search: string;
  /** The form or other body the provider is sent. */
  body: Buffer | null;
  /** The public origin, from forwarded headers (fallback to NEXTAUTH_URL). */
  externalOrigin: string;
};

/** The request as node-oidc-provider expects it, addressed to the external origin. */
function toProviderRequest(request: NextRequest, target: BridgeContext): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = request.method;
  req.url = target.path + target.search;
  // OIDC context uses req.baseUrl to derive mountPath for urlFor() (returnTo, etc.).
  // Without this, mountPath is '' and resume URLs become /auth/:uid instead of /api/v1/oidc/auth/:uid.
  (req as IncomingMessage & { baseUrl?: string }).baseUrl = OIDC_MOUNT_PATH;

  request.headers.forEach((value, key) => {
    req.headers[key.toLowerCase()] = value;
  });
  // Behind a reverse proxy request.url is often the internal URL (e.g. http://localhost:3001/...),
  // which must never leak into provider redirects.
  const externalUrl = new URL(target.externalOrigin);
  req.headers.host = externalUrl.host;
  req.headers["x-forwarded-proto"] = externalUrl.protocol.replace(":", "");
  req.headers["x-forwarded-host"] = externalUrl.host;

  if (target.body && target.body.length > 0) {
    req.headers["content-length"] = String(target.body.length);
    req.push(target.body);
  }
  req.push(null); // Signal end of stream
  return req;
}

function responseHeaders(raw: ReturnType<ServerResponse["getHeaders"]>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, String(v));
    } else {
      headers.set(key, String(value));
    }
  }
  return headers;
}

function setAll(headers: Headers, values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) headers.set(key, value);
}

/** A redirect confined to allowed origins, keeping the `_interaction` cookie; null if not one. */
async function redirectResponse(
  statusCode: number,
  headers: Headers,
  setCookie: ReturnType<ServerResponse["getHeader"]>,
  ctx: BridgeContext,
): Promise<NextResponse | null> {
  const location = headers.get("location");
  if (!REDIRECT_STATUSES.has(statusCode) || !location) return null;
  const [registered, trusted] = await Promise.all([getRegisteredRedirectOrigins(), getTrustedOidcOrigins()]);
  const allowedOrigins = new Set([new URL(ctx.externalOrigin).origin, ...registered, ...trusted]);
  const redirect = NextResponse.redirect(
    resolveRedirectLocation(location, ctx.externalOrigin, allowedOrigins),
    statusCode as 301 | 302 | 303 | 307 | 308,
  );
  if (setCookie) {
    for (const cookie of Array.isArray(setCookie) ? setCookie : [String(setCookie)]) {
      redirect.headers.append("Set-Cookie", cookie);
    }
  }
  setAll(redirect.headers, getSecureHeaders(false));
  return redirect;
}

function deviceClientId(body: Buffer | null): string | null {
  if (!body || body.length === 0) return null;
  try {
    return new URLSearchParams(body.toString("utf-8")).get("client_id");
  } catch {
    return null;
  }
}

/**
 * A device authorization answer with its verification URIs pointed at PymtHouse's own UI
 * instead of the provider's built-in form; any other body as it is.
 */
async function deviceAuthBody(answer: Buffer | null, headers: Headers, ctx: BridgeContext): Promise<Buffer | null> {
  const isJson = (headers.get("content-type") || "").includes("application/json");
  if (!answer || !isJson || ctx.path !== "/device/auth") return answer;
  try {
    const json = JSON.parse(answer.toString("utf-8"));
    if (!json.verification_uri) return answer;
    const clientId = deviceClientId(ctx.body);
    const initiateLoginUri = clientId ? await getInitiateLoginUriForDeviceFlow(clientId) : null;
    Object.assign(
      json,
      deviceAuthVerificationUris({
        userCode: typeof json.user_code === "string" ? json.user_code : null,
        clientId,
        issuer: getIssuer(),
        externalOrigin: ctx.externalOrigin,
        initiateLoginUri,
      }),
    );
    const rewritten = Buffer.from(JSON.stringify(json), "utf-8");
    headers.set("content-length", String(rewritten.length));
    return rewritten;
  } catch {
    return answer; // non-JSON body, pass through
  }
}

/** What the provider wrote, as a NextResponse. */
async function toNextResponse(
  res: ServerResponse,
  answer: Buffer,
  req: IncomingMessage,
  ctx: BridgeContext,
): Promise<NextResponse> {
  const statusCode = res.statusCode || 200;
  const headers = responseHeaders(res.getHeaders());
  const redirect = await redirectResponse(statusCode, headers, res.getHeader("set-cookie"), ctx);
  if (redirect) return redirect;

  const body = await deviceAuthBody(answer.length > 0 ? answer : null, headers, ctx);
  const requestHost = req.headers["x-forwarded-host"] || req.headers.host || "";
  const host = Array.isArray(requestHost) ? requestHost[0] : requestHost;
  setAll(headers, getSecureHeaders(await isVerifiedCustomDomain(host)));
  return new NextResponse(body ? new Uint8Array(body) : null, { status: statusCode, headers });
}

function asBuffer(chunk: unknown): Buffer {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string | Uint8Array);
}

/**
 * Answer the request with node-oidc-provider: `path` is provider-relative, and `body` is what
 * the provider reads (the request's own body has been read already).
 */
export async function answerWithProvider(
  request: NextRequest,
  target: { path: string; search: string; body: Buffer | null },
): Promise<NextResponse> {
  const provider = await getProvider();
  const ctx: BridgeContext = { ...target, externalOrigin: deriveExternalOriginFromHeaders(request.headers) };
  const req = toProviderRequest(request, ctx);
  const res = new ServerResponse(req);
  const chunks: Buffer[] = [];
  // Node's write and end are overloaded; the originals take the arguments as they came.
  const originalWrite = res.write.bind(res) as (...args: unknown[]) => boolean;
  const originalEnd = res.end.bind(res) as (...args: unknown[]) => ServerResponse;

  res.write = function (chunk: unknown, ...args: unknown[]) {
    if (chunk) chunks.push(asBuffer(chunk));
    return originalWrite(chunk, ...args);
  } as typeof res.write;

  return new Promise<NextResponse>((resolve) => {
    res.end = async function (chunk?: unknown, ...args: unknown[]) {
      if (chunk) chunks.push(asBuffer(chunk));
      try {
        resolve(await toNextResponse(res, Buffer.concat(chunks), req, ctx));
      } catch (err) {
        console.error("[OIDC] provider response conversion failed:", err);
        resolve(serverError());
      }
      return originalEnd(chunk, ...args);
    } as unknown as typeof res.end;

    const callback = provider.callback();
    void Promise.resolve()
      .then(() => callback(req, res))
      .catch((err: unknown) => {
        console.error("[OIDC] provider callback failed:", err);
        resolve(serverError());
      });
  });
}

function serverError(): NextResponse {
  return NextResponse.json({ error: "server_error", error_description: "Internal error" }, { status: 500 });
}
