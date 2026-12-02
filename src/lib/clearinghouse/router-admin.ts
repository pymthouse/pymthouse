/**
 * The router's admin routes for the tenants it serves (builder-core D89, proposed) on the
 * work engine: `GET /v1/served-tenants`, `PUT /v1/served-tenants/{tenant_id}`, and
 * `POST /v1/served-tenants/{tenant_id}/actors/{actor_id}/allocation`, which allots an
 * actor of that tenant and keeps the allocation's key in the router's secret store.
 *
 * PymtHouse registers each owner's tenant here, with that tenant's admin key, so the
 * router can pay for the owner's users. The key goes to the router and is kept
 * nowhere in PymtHouse. Unconfigured (no ROUTER_ADMIN_URL), there is no router to
 * register with: an owner's tenant is still made, and registered once it is set.
 */
import type { M4Failure, M4Result } from "@/lib/clearinghouse/m4-client";

export type ServedTenant = { tenantId: string; home: boolean };

export type RouterAdminPort = {
  served(): Promise<M4Result<ServedTenant[]>>;
  register(tenantId: string, key: string): Promise<M4Result>;
  /**
   * Allot the actor a $0 allocation from the tenant's grant. A repeat of `ref` answers
   * the same allocation, so a lost answer is recovered by asking again.
   */
  allot(tenantId: string, actorId: string, label: string, ref: string): Promise<M4Result<{ allocationId: string }>>;
};

const REQUEST_TIMEOUT_MS = 10_000;

function config(): { origin: string; token: string } | null {
  const url = process.env.ROUTER_ADMIN_URL?.trim();
  const token = process.env.ROUTER_ADMIN_TOKEN?.trim();
  if (!url || !token) return null;
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error("ROUTER_ADMIN_URL must be an http(s) origin without credentials");
  }
  return { origin: parsed.origin, token };
}

async function call(method: "GET" | "PUT" | "POST", path: string, body?: object): Promise<Response | M4Failure> {
  const conf = config();
  if (!conf) return { kind: "transient", detail: "ROUTER_ADMIN_URL and ROUTER_ADMIN_TOKEN are not configured" };
  try {
    const response = await fetch(conf.origin + path, {
      method,
      headers: { authorization: `Bearer ${conf.token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.ok) return response;
    // The router's answer never echoes a key; its status alone says what kind of failure.
    const detail = `router answered HTTP ${response.status}`;
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      return { kind: "transient", detail };
    }
    return { kind: "permanent", status: response.status, detail };
  } catch (err) {
    return { kind: "transient", detail: `router request failed: ${err instanceof Error ? err.name : "error"}` };
  }
}

export function routerAdminConfigured(): boolean {
  return config() !== null;
}

export const routerAdmin: RouterAdminPort = {
  async served() {
    const result = await call("GET", "/v1/served-tenants");
    if (!(result instanceof Response)) return result;
    try {
      const rows = (await result.json()) as { tenant_id?: unknown; home?: unknown }[];
      return {
        kind: "applied",
        value: rows
          .filter((r) => typeof r.tenant_id === "string")
          .map((r) => ({ tenantId: r.tenant_id as string, home: r.home === true })),
      };
    } catch {
      return { kind: "transient", detail: "router's served-tenant list was unreadable" };
    }
  },
  async register(tenantId, key) {
    const result = await call("PUT", `/v1/served-tenants/${encodeURIComponent(tenantId)}`, { key });
    if (!(result instanceof Response)) return result;
    return { kind: "applied", value: undefined };
  },
  async allot(tenantId, actorId, label, ref) {
    const path = `/v1/served-tenants/${encodeURIComponent(tenantId)}/actors/${encodeURIComponent(actorId)}/allocation`;
    const result = await call("POST", path, {
      amount: { amount: "0", currency: "USD" },
      label,
      operation_ref: ref,
    });
    if (!(result instanceof Response)) return result;
    try {
      const body = (await result.json()) as { allocation_id?: unknown; tenant_id?: unknown; actor_id?: unknown };
      if (typeof body.allocation_id !== "string" || !body.allocation_id) {
        return { kind: "transient", detail: "router's allotment answer had no allocation_id" };
      }
      if (body.tenant_id !== tenantId || body.actor_id !== actorId) {
        return { kind: "permanent", status: result.status, detail: "router allotted a different tenant or actor" };
      }
      return { kind: "applied", value: { allocationId: body.allocation_id } };
    } catch {
      return { kind: "transient", detail: "router's allotment answer was unreadable" };
    }
  },
};
