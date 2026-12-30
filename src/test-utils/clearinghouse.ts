/**
 * In-memory doubles for the prepaid credit saga: a ReceiptStore with the same
 * conditional-update semantics as the Postgres one, and a scripted M4 port
 * that records every call and enforces M4's ref ledger (same ref + same body
 * replays; same ref + different body conflicts).
 */
import type {
  M4Allocation,
  M4AllocationRead,
  M4Allowance,
  M4Failure,
  M4Grant,
  M4OnboardedTenant,
  M4Port,
  M4Result,
  M4WalletReport,
} from "@/lib/clearinghouse/m4-client";
import {
  ACTIVE_RECEIPT_STATES,
  type PrepaidPayment,
  type PrepaidReceipt,
  type ReceiptKey,
  type ReceiptStore,
} from "@/lib/clearinghouse/receipts";
import type { CreditDeps } from "@/lib/clearinghouse/prepaid-credit";

function keyOf(key: ReceiptKey): string {
  return `${key.livemode}|${key.stripeAccountId}|${key.paymentIntentId}`;
}

export function memoryReceiptStore(): ReceiptStore & { rows: Map<string, PrepaidReceipt> } {
  const rows = new Map<string, PrepaidReceipt>();
  const copy = (r: PrepaidReceipt | undefined) => (r ? { ...r } : null);
  const leaseFree = (r: PrepaidReceipt, now: Date) => !r.leaseExpiresAt || r.leaseExpiresAt < now;
  return {
    rows,
    async get(key) {
      return copy(rows.get(keyOf(key)));
    },
    async open(payment, initial) {
      const k = keyOf(payment);
      if (!rows.has(k)) {
        rows.set(k, {
          ...payment,
          state: initial.state,
          attempts: 0,
          lastError: initial.lastError,
          nextAttemptAt: initial.nextAttemptAt,
          leaseExpiresAt: null,
          grantAppliedAt: null,
          completedAt: null,
          createdAt: initial.now,
          updatedAt: initial.now,
        });
      }
      return copy(rows.get(k))!;
    },
    async claim(key, now, leaseUntil) {
      const row = rows.get(keyOf(key));
      if (!row || !ACTIVE_RECEIPT_STATES.includes(row.state) || !leaseFree(row, now)) return null;
      Object.assign(row, { leaseExpiresAt: leaseUntil, updatedAt: now });
      return copy(row);
    },
    async transition(key, expected, patch, now) {
      const row = rows.get(keyOf(key));
      if (row?.state !== expected.state) return null;
      if ((row.leaseExpiresAt?.getTime() ?? null) !== (expected.leaseExpiresAt?.getTime() ?? null)) return null;
      Object.assign(row, patch, { updatedAt: now });
      return copy(row);
    },
    async leaseDue(now, leaseUntil, limit) {
      const due = [...rows.values()]
        .filter(
          (r) => ACTIVE_RECEIPT_STATES.includes(r.state) && r.nextAttemptAt && r.nextAttemptAt <= now && leaseFree(r, now),
        )
        .slice(0, limit);
      for (const r of due) Object.assign(r, { leaseExpiresAt: leaseUntil, updatedAt: now });
      return due.map((r) => ({ ...r }));
    },
  };
}

export type M4Call = {
  op:
    | "fundGrant"
    | "fundAllocation"
    | "getActor"
    | "getGrant"
    | "getWalletReport"
    | "onboardTenant"
    | "issueTenantAdminKey";
  tenantId: string;
  ref?: string;
  body?: string;
};
type Scripted<T> = M4Result<T> | (() => M4Result<T> | Promise<M4Result<T>>);

/**
 * Fake M4. Script failures per op with `next`; defaults succeed. `getActor` answers `actor` with
 * `allowance` (null, unknown, until set); `getGrant` answers `grant`, or an unreadable grant until set;
 * `getWalletReport` answers a clearinghouse with no wallet route (404) until scripted.
 */
export function fakeM4(actor: M4Allocation, options: { allowance?: M4Allowance | null; grant?: M4Grant } = {}) {
  const calls: M4Call[] = [];
  const ledger = new Map<string, string>();
  const applied: string[] = [];
  const queue: Record<M4Call["op"], Scripted<unknown>[]> = {
    fundGrant: [],
    fundAllocation: [],
    getActor: [],
    getGrant: [],
    getWalletReport: [],
    onboardTenant: [],
    issueTenantAdminKey: [],
  };
  let delayMs = 0;

  async function run<T>(op: M4Call["op"], fallback: () => M4Result<T>): Promise<M4Result<T>> {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const scripted = queue[op].shift() as Scripted<T> | undefined;
    if (scripted) return typeof scripted === "function" ? scripted() : scripted;
    return fallback();
  }

  /**
   * M4 scopes an operation ref to the admin caller, not to the command: the
   * same ref sent as a different command or body conflicts.
   */
  function ledgerWrite(op: string, ref: string, body: string): M4Failure | null {
    const command = `${op}|${body}`;
    const held = ledger.get(ref);
    if (held !== undefined && held !== command) return { kind: "conflict", detail: "operation_conflict" };
    if (held === undefined) {
      ledger.set(ref, command);
      applied.push(`${op}|${ref}`);
    }
    return null;
  }

  const port: M4Port = {
    fundGrant(tenantId, amount, ref) {
      const body = JSON.stringify({ tenantId, amount: amount.toString() });
      calls.push({ op: "fundGrant", tenantId, ref, body });
      return run("fundGrant", () => ledgerWrite("grant", ref, body) ?? { kind: "applied", value: undefined });
    },
    fundAllocation(tenantId, actorId, allocationId, amount, ref) {
      const body = JSON.stringify({ tenantId, actorId, allocationId, amount: amount.toString() });
      calls.push({ op: "fundAllocation", tenantId, ref, body });
      return run("fundAllocation", () => {
        const refused = ledgerWrite("alloc", ref, body);
        return refused ?? { kind: "applied", value: actor };
      });
    },
    getActor(tenantId) {
      calls.push({ op: "getActor", tenantId });
      return run<M4AllocationRead>("getActor", () => ({
        kind: "applied",
        value: { ...actor, allowance: options.allowance ?? null },
      }));
    },
    getGrant(tenantId) {
      calls.push({ op: "getGrant", tenantId });
      return run<M4Grant>("getGrant", () =>
        options.grant
          ? { kind: "applied", value: options.grant }
          : { kind: "transient", detail: "M4 grant answer was unreadable" },
      );
    },
    getWalletReport() {
      calls.push({ op: "getWalletReport", tenantId: "" });
      return run<M4WalletReport>("getWalletReport", () => ({ kind: "permanent", status: 404, detail: "HTTP 404: Not Found" }));
    },
    onboardTenant(name, ref) {
      calls.push({ op: "onboardTenant", tenantId: "", ref, body: name });
      return run<M4OnboardedTenant>("onboardTenant", () => {
        const refused = ledgerWrite("tenant", ref, name);
        return refused ?? { kind: "applied", value: { tenantId: `tenant_of_${ref}`, adminKey: `lpk_first_${ref}` } };
      });
    },
    issueTenantAdminKey(tenantId, ref) {
      calls.push({ op: "issueTenantAdminKey", tenantId, ref });
      return run<string>("issueTenantAdminKey", () => {
        const refused = ledgerWrite("key", ref, tenantId);
        return refused ?? { kind: "applied", value: `lpk_issued_${ref}` };
      });
    },
  };

  return {
    port,
    calls,
    /** Distinct money movements M4 applied (op|ref). */
    applied,
    next<T>(op: M4Call["op"], result: Scripted<T>) {
      queue[op].push(result as Scripted<unknown>);
    },
    setDelay(ms: number) {
      delayMs = ms;
    },
  };
}

/**
 * `tenancyHold` defaults to the plane still bound to the pinned tenant, and test payments fund grants
 * (staging's setting) unless `testPaymentsFundGrants` is false.
 */
export function creditDeps(
  store: ReceiptStore,
  m4: M4Port,
  clock: { now: Date },
  tenancyHold: CreditDeps["tenancyHold"] = async () => null,
  testPaymentsFundGrants = true,
): CreditDeps {
  return { store, m4, now: () => new Date(clock.now), tenancyHold, testPaymentsFundGrants: () => testPaymentsFundGrants };
}

export const ACTOR: M4Allocation = {
  tenantId: "tenant_1",
  actorId: "actor_1",
  allocationId: "alloc_1",
  status: "active",
  currency: "USD",
};

export function endUserPayment(overrides: Partial<PrepaidPayment> = {}): PrepaidPayment {
  return {
    livemode: false,
    stripeAccountId: "acct_merchant",
    paymentIntentId: "pi_123",
    appId: "dev_app_1",
    clientId: "app_public",
    payerId: "user_1",
    purpose: "end_user_prepaid",
    tenantId: ACTOR.tenantId,
    actorId: ACTOR.actorId,
    allocationId: ACTOR.allocationId,
    amountUsdMicros: 20_000_000n,
    ...overrides,
  };
}

export function ownerPayment(overrides: Partial<PrepaidPayment> = {}): PrepaidPayment {
  return endUserPayment({
    stripeAccountId: "platform",
    payerId: "owner:user_owner",
    purpose: "developer_grant_funding",
    actorId: null,
    allocationId: null,
    ...overrides,
  });
}

export { receiptKey } from "@/lib/clearinghouse/receipts";
