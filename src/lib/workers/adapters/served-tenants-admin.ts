/**
 * A worker's admin routes for the tenants it serves (builder-core D89, proposed):
 * `GET /v1/served-tenants`, `PUT /v1/served-tenants/{tenant_id}`, and
 * `POST /v1/served-tenants/{tenant_id}/actors/{actor_id}/allocation`, which allots an
 * actor of that tenant and keeps the allocation's key in the worker's secret store.
 *
 * PymtHouse registers each app's tenant here, with that tenant's admin key, so the
 * worker can pay for the owner's users. The key goes to the worker and is kept
 * nowhere in PymtHouse.
 */
import { isRetryableConflict, type M4Failure } from "@/lib/clearinghouse/m4-client";
import type { WorkerAdminPort } from "@/lib/workers/types";

/**
 * Where a worker serves its engine's routes, and the admin key PymtHouse calls it with. `base` is an
 * origin, with a path when the engine's routes sit under one (`https://worker.example/v2`), and has
 * no trailing slash or credentials.
 */
export type ServedTenantsAdminConfig = { base: string; token: string };

const REQUEST_TIMEOUT_MS = 10_000;

/** The `code` of a builder-core error answer, if it has one. */
async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { code?: unknown };
    return typeof body.code === "string" ? body.code : undefined;
  } catch {
    return undefined;
  }
}

async function call(
  conf: ServedTenantsAdminConfig,
  method: "GET" | "PUT" | "POST",
  path: string,
  body?: object,
): Promise<Response | M4Failure> {
  try {
    const response = await fetch(conf.base + path, {
      method,
      headers: { authorization: `Bearer ${conf.token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.ok) return response;
    // Only the status and the error's code are read: the rest of an answer is never echoed.
    const detail = `worker answered HTTP ${response.status}`;
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      return { kind: "transient", detail };
    }
    if (response.status === 409) {
      const code = await errorCode(response);
      if (isRetryableConflict(code, response.headers)) return { kind: "transient", detail };
      return { kind: "conflict", detail: code ? `${detail} (${code})` : detail };
    }
    return { kind: "permanent", status: response.status, detail };
  } catch (err) {
    return { kind: "transient", detail: `worker request failed: ${err instanceof Error ? err.name : "error"}` };
  }
}

/** The admin port of the worker at `conf.base`. */
export function servedTenantsAdmin(conf: ServedTenantsAdminConfig): WorkerAdminPort {
  return {
    async served() {
      const result = await call(conf, "GET", "/v1/served-tenants");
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
        return { kind: "transient", detail: "worker's served-tenant list was unreadable" };
      }
    },
    async register(tenantId, key) {
      const result = await call(conf, "PUT", `/v1/served-tenants/${encodeURIComponent(tenantId)}`, { key });
      if (!(result instanceof Response)) return result;
      return { kind: "applied", value: undefined };
    },
    async allot(tenantId, actorId, label, ref) {
      const path = `/v1/served-tenants/${encodeURIComponent(tenantId)}/actors/${encodeURIComponent(actorId)}/allocation`;
      const result = await call(conf, "POST", path, {
        amount: { amount: "0", currency: "USD" },
        label,
        operation_ref: ref,
      });
      if (!(result instanceof Response)) return result;
      try {
        const body = (await result.json()) as { allocation_id?: unknown; tenant_id?: unknown; actor_id?: unknown };
        if (typeof body.allocation_id !== "string" || !body.allocation_id) {
          return { kind: "transient", detail: "worker's allotment answer had no allocation_id" };
        }
        if (body.tenant_id !== tenantId || body.actor_id !== actorId) {
          return { kind: "permanent", status: result.status, detail: "worker allotted a different tenant or actor" };
        }
        return { kind: "applied", value: { allocationId: body.allocation_id } };
      } catch {
        return { kind: "transient", detail: "worker's allotment answer was unreadable" };
      }
    },
  };
}
