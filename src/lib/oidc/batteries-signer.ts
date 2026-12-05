import {
  authenticateWebhookCaller,
  bearerToken,
} from "@pymthouse/clearinghouse-identity-webhook/protocol";

export function usesBatteriesSigner(): boolean {
  const authority = process.env.SIGNER_BALANCE_AUTHORITY?.trim() || "openmeter";
  if (authority !== "openmeter" && authority !== "batteries") {
    throw new Error("Unknown SIGNER_BALANCE_AUTHORITY");
  }
  return authority === "batteries";
}

function reply(body: Record<string, unknown>, httpStatus = 200): Response {
  return Response.json(body, { status: httpStatus, headers: { "cache-control": "no-store" } });
}

function unavailable(): Response {
  return reply({ status: 503, code: "billing_unavailable", reason: "Batteries authorization unavailable" });
}

/** Only the actor's allocation key and payment state belong in the Batteries request. */
export async function authorizeWithBatteries(request: Request): Promise<Response> {
  const webhookSecret = process.env.WEBHOOK_SECRET?.trim();
  if (!webhookSecret) return unavailable();
  if (!authenticateWebhookCaller(request, webhookSecret)) {
    return reply({ status: 401, reason: "unauthorized webhook caller" }, 401);
  }
  const origin = process.env.BATTERIES_WEBHOOK_ORIGIN?.trim();
  const token = process.env.BATTERIES_WEBHOOK_TOKEN?.trim();
  if (!origin || !token) return unavailable();

  let payload;
  try {
    payload = await request.json();
  } catch {
    return reply({ status: 400, reason: "invalid request json" }, 400);
  }
  if (!payload?.state || typeof payload.state !== "object" || Array.isArray(payload.state)) {
    return reply({ status: 400, reason: "payment state required" }, 400);
  }
  const authorizations = Object.entries(payload.headers ?? {})
    .filter(([name]) => name.toLowerCase() === "authorization");
  const header = authorizations.length === 1 ? authorizations[0][1] : null;
  const value = Array.isArray(header) && header.length === 1 ? header[0] : header;
  const actorKey = typeof value === "string" ? bearerToken(value) : "";
  if (!actorKey.startsWith("lpg_")) {
    return reply({ status: 401, reason: "actor allocation key required" });
  }

  try {
    const endpoint = new URL("/v1/signer/authorize", origin);
    const result = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", "Livepeer-Clearinghouse-Token": token },
      body: JSON.stringify({ headers: { Authorization: [`Bearer ${actorKey}`] }, state: payload.state }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    // Batteries uses HTTP 400 for malformed signer state, and body.status for a ledger decision.
    if (result.status === 400) return reply({ status: 400, reason: "invalid payment state" }, 400);
    if (result.status !== 200) return unavailable();
    const decision = await result.json();
    if (decision?.status === 200 && typeof decision.auth_id === "string" && decision.auth_id &&
        Number.isSafeInteger(decision.expiry) && decision.expiry >= 0) {
      // Accounting matches this session id. Zero expiry requests a check on the next payment.
      return reply({ status: 200, auth_id: decision.auth_id, expiry: decision.expiry });
    }
    if (decision?.status === 402) {
      return reply({ status: 483, code: "insufficient_balance", reason: "Insufficient allocation balance" });
    }
    if ([400, 401, 403].includes(decision?.status)) {
      return reply({ status: decision.status, reason: "Batteries rejected authorization" });
    }
    return unavailable();
  } catch {
    // Never substitute an entitlement, cached approval or local account identity.
    return unavailable();
  }
}
