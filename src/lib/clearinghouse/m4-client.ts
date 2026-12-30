/**
 * The only HTTP port to the M4 clearinghouse.
 *
 * Every call runs as the clearinghouse admin (`M4_ADMIN_TOKEN`) against the
 * private listener (`M4_PRIVATE_URL`), through the named-tenant routes under
 * `/v1/clearinghouse/tenants/{tenant_id}` and the wallet report at `/v1/clearinghouse/wallet`
 * (livepeer_builder/http/clearinghouse.py).
 *
 * Results are classified, never thrown, so the saga decides what to persist:
 * - applied:   2xx with the expected answer
 * - conflict:  409 other than "still running" (the ref holds a different command)
 * - permanent: other 4xx, or a 2xx naming a different allocation
 * - transient: 5xx, 408, 429, a 409 that asks to come back, network, timeout,
 *              or missing local configuration (an operator fixes it, the
 *              receipt replays)
 */

import { microsToUsdDecimal, moneyUsdMicros } from "@/lib/clearinghouse/money";

export type M4Failure =
  | { kind: "conflict"; detail: string }
  | { kind: "permanent"; status: number; detail: string }
  | { kind: "transient"; detail: string };
export type M4Result<T = undefined> = { kind: "applied"; value: T } | M4Failure;

export type M4Allocation = {
  tenantId: string;
  actorId: string;
  allocationId: string;
  status: string;
  currency: string;
};

/**
 * An allocation's amounts as the payment provider reports them when it is read (builder-core
 * `Allowance`, #168). `available` can be negative: the cap can overshoot, funds are not reserved.
 * Each amount is null when the provider did not give it; null means unknown, never zero.
 */
export type M4Allowance = {
  status: string;
  grantedUsdMicros: bigint | null;
  spentUsdMicros: bigint | null;
  availableUsdMicros: bigint | null;
};

/** An actor's allocation read back: the record, and its allowance, null when the provider could not be read. */
export type M4AllocationRead = M4Allocation & { allowance: M4Allowance | null };

/**
 * A tenant's grant (builder-core `TenantGrant`): its total, what is not yet allotted to an actor, what its
 * allocations spent, and what they still hold.
 */
export type M4Grant = {
  tenantId: string;
  status: string;
  totalUsdMicros: bigint;
  unallocatedUsdMicros: bigint;
  spentUsdMicros: bigint;
  allocatedUnspentUsdMicros: bigint;
};

/** An amount as the clearinghouse states it: a decimal string in its own currency, never converted here. */
export type M4Money = { amount: string; currency: string };

/**
 * The clearinghouse wallet as an admin watches it (builder-core `WalletReport`): the TicketBroker deposit
 * and reserve the payment provider has confirmed, the total of unspent grants per currency, and whether
 * the signer answers. Amounts stay as given: ETH to the wei, grants in their own currency.
 */
export type M4WalletReport = {
  /** Empty when the provider follows no escrow account (its on-chain listener is off): not followed, never zero. */
  escrow: Array<{
    chainId: string;
    contractAddress: string;
    sender: string;
    deposit: M4Money;
    reserve: M4Money;
    /** -1: the provider's first snapshot, from before the chain's first block. */
    confirmedThroughBlock: number;
  }>;
  unspentGrants: Array<{ unspent: M4Money; grants: number }>;
  signer: { ready: boolean; reason: string | null };
};

/** A tenant onboarded for an owner; its first admin key, when this call was the first. */
export type M4OnboardedTenant = { tenantId: string; adminKey: string | null };

export type M4Port = {
  fundGrant(tenantId: string, amountUsdMicros: bigint, ref: string): Promise<M4Result>;
  fundAllocation(
    tenantId: string,
    actorId: string,
    expectedAllocationId: string,
    amountUsdMicros: bigint,
    ref: string,
  ): Promise<M4Result<M4Allocation>>;
  getActor(tenantId: string, actorId: string): Promise<M4Result<M4AllocationRead>>;
  getGrant(tenantId: string): Promise<M4Result<M4Grant>>;
  getWalletReport(): Promise<M4Result<M4WalletReport>>;
  onboardTenant(name: string, ref: string): Promise<M4Result<M4OnboardedTenant>>;
  issueTenantAdminKey(tenantId: string, ref: string): Promise<M4Result<string>>;
};

const REQUEST_TIMEOUT_MS = 10_000;
const DETAIL_MAX = 300;
const TENANTS = "/v1/clearinghouse/tenants/";
/** M4 409 codes that mean "the command holding this ref is still running". */
const RETRYABLE_CONFLICT_CODES = new Set(["operation_in_progress", "job_not_finished"]);

/**
 * Whether a builder-core 409 means "repeat it shortly" (its operation is still running) rather than a
 * definite conflict. Shared by every builder-core client: the M4 clearinghouse and the worker.
 */
export function isRetryableConflict(code: string | undefined, headers: Headers): boolean {
  return Boolean(code && RETRYABLE_CONFLICT_CODES.has(code)) || headers.has("retry-after");
}

class ConfigError extends Error {}

function privateOrigin(): string {
  let url: URL;
  try {
    url = new URL(process.env.M4_PRIVATE_URL?.trim() || "");
  } catch {
    throw new ConfigError("M4_PRIVATE_URL is not configured");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new ConfigError("M4_PRIVATE_URL must be a bare http(s) origin");
  }
  return url.origin;
}

function adminToken(): string {
  const token = process.env.M4_ADMIN_TOKEN?.trim();
  if (!token) {
    throw new ConfigError("M4_ADMIN_TOKEN is not configured");
  }
  return token;
}

/** One path segment, as M4's PathId/GrantTenantId accept it. */
function segment(id: string): string | null {
  if (
    !id ||
    id.length > 200 ||
    id.trim() !== id ||
    id === "." ||
    id === ".." ||
    /[/\\?#%\p{Cc}]/u.test(id)
  ) {
    return null;
  }
  return encodeURIComponent(id);
}

/** A top-up amount as M4 takes it: dollars with six places, never negative. */
export function formatUsdMicros(micros: bigint): string {
  if (micros < 0n) {
    throw new RangeError("amount must not be negative");
  }
  return microsToUsdDecimal(micros);
}

async function readDetail(response: Response): Promise<{ detail: string; code?: string }> {
  const text = (await response.text().catch(() => "")).slice(0, 2_000);
  try {
    const body = JSON.parse(text) as { error?: unknown; code?: unknown };
    return {
      detail: `HTTP ${response.status}: ${typeof body.error === "string" ? body.error : text}`.slice(0, DETAIL_MAX),
      code: typeof body.code === "string" ? body.code : undefined,
    };
  } catch {
    return { detail: `HTTP ${response.status}: ${text}`.slice(0, DETAIL_MAX) };
  }
}

async function classifyFailure(response: Response): Promise<M4Failure> {
  const { detail, code } = await readDetail(response);
  const status = response.status;
  if (status === 409) {
    if (isRetryableConflict(code, response.headers)) {
      return { kind: "transient", detail };
    }
    return { kind: "conflict", detail };
  }
  if (status === 408 || status === 429 || status >= 500) {
    return { kind: "transient", detail };
  }
  return { kind: "permanent", status, detail };
}

async function send(
  method: "GET" | "POST",
  path: string,
  body?: object,
): Promise<Response | M4Failure> {
  let url: string;
  let token: string;
  try {
    url = privateOrigin() + path;
    token = adminToken();
  } catch (err) {
    return { kind: "transient", detail: err instanceof Error ? err.message : String(err) };
  }
  try {
    const response = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      return classifyFailure(response);
    }
    return response;
  } catch (err) {
    return {
      kind: "transient",
      detail: `M4 request failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, DETAIL_MAX),
    };
  }
}

function parseAllocation(value: unknown): M4Allocation | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const v = value as Record<string, unknown>;
  const fields = ["tenant_id", "actor_id", "allocation_id", "status", "currency"] as const;
  if (!fields.every((f) => typeof v[f] === "string")) {
    return null;
  }
  return {
    tenantId: v.tenant_id as string,
    actorId: v.actor_id as string,
    allocationId: v.allocation_id as string,
    status: v.status as string,
    currency: v.currency as string,
  };
}

/**
 * Amounts are rounded once, so a balance is never shown higher than it is: what is available is
 * floored, what was granted or spent is rounded half up. A malformed allowance is unknown, not an
 * unreadable allocation: the record is still the allocation.
 */
function parseAllowance(value: unknown): M4Allowance | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.status !== "string") return null;
  return {
    status: v.status,
    grantedUsdMicros: moneyUsdMicros(v.granted, "half_up"),
    spentUsdMicros: moneyUsdMicros(v.spent, "half_up"),
    availableUsdMicros: moneyUsdMicros(v.available, "floor"),
  };
}

function parseGrant(value: unknown): M4Grant | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.tenant_id !== "string" || typeof v.status !== "string") return null;
  const total = moneyUsdMicros(v.total, "half_up");
  const unallocated = moneyUsdMicros(v.unallocated, "floor");
  const spent = moneyUsdMicros(v.spent, "half_up");
  const allocatedUnspent = moneyUsdMicros(v.allocated_unspent, "floor");
  if (total === null || unallocated === null || spent === null || allocatedUnspent === null) return null;
  return {
    tenantId: v.tenant_id,
    status: v.status,
    totalUsdMicros: total,
    unallocatedUsdMicros: unallocated,
    spentUsdMicros: spent,
    allocatedUnspentUsdMicros: allocatedUnspent,
  };
}

async function jsonAnswer(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function allocationAnswer(response: Response): Promise<M4Allocation | null> {
  return parseAllocation(await jsonAnswer(response));
}

function invalidId(): M4Failure {
  return { kind: "permanent", status: 400, detail: "identifier is not one M4 path segment" };
}

function topUpBody(amountUsdMicros: bigint, ref: string) {
  return { amount: { amount: formatUsdMicros(amountUsdMicros), currency: "USD" }, operation_ref: ref };
}

/** POST /v1/clearinghouse/tenants/{t}/grant/top-up (204). */
export async function fundGrant(
  tenantId: string,
  amountUsdMicros: bigint,
  ref: string,
): Promise<M4Result> {
  const t = segment(tenantId);
  if (!t) return invalidId();
  const result = await send("POST", `${TENANTS}${t}/grant/top-up`, topUpBody(amountUsdMicros, ref));
  if (!(result instanceof Response)) return result;
  return { kind: "applied", value: undefined };
}

/**
 * POST /v1/clearinghouse/tenants/{t}/actors/{a}/allocation/top-up with
 * `expected_allocation_id` (requires an M4 that accepts it; a base M4 answers
 * 422, which lands the receipt in needs_operator after the grant leg).
 */
export async function fundAllocation(
  tenantId: string,
  actorId: string,
  expectedAllocationId: string,
  amountUsdMicros: bigint,
  ref: string,
): Promise<M4Result<M4Allocation>> {
  const t = segment(tenantId);
  const a = segment(actorId);
  if (!t || !a) return invalidId();
  const result = await send("POST", `${TENANTS}${t}/actors/${a}/allocation/top-up`, {
    ...topUpBody(amountUsdMicros, ref),
    expected_allocation_id: expectedAllocationId,
  });
  if (!(result instanceof Response)) return result;
  const allocation = await allocationAnswer(result);
  if (!allocation) {
    // M4 may have applied the top-up; the replay with the same ref reads it back.
    return { kind: "transient", detail: "M4 allocation top-up answer was unreadable" };
  }
  if (
    allocation.tenantId !== tenantId ||
    allocation.actorId !== actorId ||
    allocation.allocationId !== expectedAllocationId
  ) {
    return {
      kind: "permanent",
      status: result.status,
      detail: "M4 confirmed a top-up of a different allocation",
    };
  }
  return { kind: "applied", value: allocation };
}

/** GET /v1/clearinghouse/tenants/{t}/actors/{a}/allocation: the record and its allowance. */
export async function getActor(
  tenantId: string,
  actorId: string,
): Promise<M4Result<M4AllocationRead>> {
  const t = segment(tenantId);
  const a = segment(actorId);
  if (!t || !a) return invalidId();
  const result = await send("GET", `${TENANTS}${t}/actors/${a}/allocation`);
  if (!(result instanceof Response)) return result;
  const body = await jsonAnswer(result);
  const allocation = parseAllocation(body);
  if (!allocation) {
    return { kind: "transient", detail: "M4 allocation answer was unreadable" };
  }
  const allowance = parseAllowance((body as { allowance?: unknown }).allowance);
  return { kind: "applied", value: { ...allocation, allowance } };
}

/** GET /v1/clearinghouse/tenants/{t}/grant. */
export async function getGrant(tenantId: string): Promise<M4Result<M4Grant>> {
  const t = segment(tenantId);
  if (!t) return invalidId();
  const result = await send("GET", `${TENANTS}${t}/grant`);
  if (!(result instanceof Response)) return result;
  const grant = parseGrant(await jsonAnswer(result));
  if (!grant) {
    return { kind: "transient", detail: "M4 grant answer was unreadable" };
  }
  return { kind: "applied", value: grant };
}

function parseMoney(value: unknown): M4Money | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.amount !== "string" || typeof v.currency !== "string") return null;
  return { amount: v.amount, currency: v.currency };
}

function parseEscrowAccount(value: unknown): M4WalletReport["escrow"][number] | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const deposit = parseMoney(v.deposit);
  const reserve = parseMoney(v.reserve);
  if (
    typeof v.chain_id !== "string" ||
    typeof v.contract_address !== "string" ||
    typeof v.sender !== "string" ||
    typeof v.confirmed_through_block !== "number" ||
    !deposit ||
    !reserve
  ) {
    return null;
  }
  return {
    chainId: v.chain_id,
    contractAddress: v.contract_address,
    sender: v.sender,
    deposit,
    reserve,
    confirmedThroughBlock: v.confirmed_through_block,
  };
}

function parseUnspentGrants(value: unknown): M4WalletReport["unspentGrants"][number] | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const unspent = parseMoney(v.unspent);
  if (!unspent || typeof v.grants !== "number") return null;
  return { unspent, grants: v.grants };
}

/** Every item parsed, or null when the list or any item is unreadable: a report is shown whole or not at all. */
function parseEach<T>(value: unknown, parse: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.map(parse);
  return items.every((item): item is T => item !== null) ? items : null;
}

function parseWalletReport(value: unknown): M4WalletReport | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const escrow = parseEach(v.escrow, parseEscrowAccount);
  const unspentGrants = parseEach(v.unspent_grants, parseUnspentGrants);
  const signer = v.signer as Record<string, unknown> | null | undefined;
  if (!escrow || !unspentGrants || !signer || typeof signer.ready !== "boolean") return null;
  return {
    escrow,
    unspentGrants,
    signer: { ready: signer.ready, reason: typeof signer.reason === "string" ? signer.reason : null },
  };
}

/**
 * GET /v1/clearinghouse/wallet. The route exists only when the payment provider reports the escrow, so a
 * clearinghouse without it answers 404: a permanent failure, which a caller shows as "no report".
 */
export async function getWalletReport(): Promise<M4Result<M4WalletReport>> {
  const result = await send("GET", "/v1/clearinghouse/wallet");
  if (!(result instanceof Response)) return result;
  const report = parseWalletReport(await jsonAnswer(result));
  if (!report) {
    return { kind: "transient", detail: "M4 wallet report was unreadable" };
  }
  return { kind: "applied", value: report };
}

/**
 * POST /v1/clearinghouse/tenants: onboard a tenant with a $0 grant. The answer holds
 * the tenant's first admin key only the first time; a repeat of `ref` answers the
 * same tenant with `adminKey: null`.
 */
export async function onboardTenant(name: string, ref: string): Promise<M4Result<M4OnboardedTenant>> {
  const result = await send("POST", TENANTS.slice(0, -1), {
    name,
    amount: { amount: "0", currency: "USD" },
    admin_actor_id: "pymthouse",
    operation_ref: ref,
  });
  if (!(result instanceof Response)) return result;
  try {
    const body = (await result.json()) as { tenant_id?: unknown; admin_key?: { token?: unknown } | null };
    if (typeof body.tenant_id !== "string" || !body.tenant_id) {
      return { kind: "transient", detail: "M4 onboarding answer had no tenant_id" };
    }
    const token = body.admin_key?.token;
    return { kind: "applied", value: { tenantId: body.tenant_id, adminKey: typeof token === "string" ? token : null } };
  } catch {
    return { kind: "transient", detail: "M4 onboarding answer was unreadable" };
  }
}

/**
 * POST /v1/clearinghouse/tenants/{t}/keys: another tenant admin key, for a tenant
 * whose first key was lost. Each `ref` issues one key; its token is in this answer only.
 */
export async function issueTenantAdminKey(tenantId: string, ref: string): Promise<M4Result<string>> {
  const t = segment(tenantId);
  if (!t) return invalidId();
  const result = await send("POST", `${TENANTS}${t}/keys`, {
    kind: "tenant_admin",
    actor_id: "pymthouse",
    label: "router",
    operation_ref: ref,
  });
  if (!(result instanceof Response)) return result;
  try {
    const body = (await result.json()) as { token?: unknown };
    if (typeof body.token !== "string" || !body.token) {
      return { kind: "permanent", status: result.status, detail: "M4 answered a key issue without its token (a replayed reference)" };
    }
    return { kind: "applied", value: body.token };
  } catch {
    return { kind: "transient", detail: "M4 key answer was unreadable" };
  }
}

export const m4Client: M4Port = {
  fundGrant,
  fundAllocation,
  getActor,
  getGrant,
  getWalletReport,
  onboardTenant,
  issueTenantAdminKey,
};
