/**
 * The payers of one tenant and what each holds (docs/design-management-ui.md §4.1).
 *
 * The list is PymtHouse's own payment routes, paged. The clearinghouse is asked only for the balances of
 * the rows on the page, each under a deadline, so a page costs at most its size in reads and a slow
 * balance is shown as unavailable, never as $0.
 */
import { and, asc, eq, sql } from "drizzle-orm";

import { db } from "@/db/index";
import { clearinghousePaymentRoutes } from "@/db/schema";
import { m4Client, type M4AllocationRead } from "@/lib/clearinghouse/m4-client";
import { within, type ClearinghouseReadDeps } from "@/lib/clearinghouse/management/tenant-grant";

/** A payer's route on one plane of one app, as recorded when it was allotted. */
export type PayerRoute = {
  payerId: string;
  /** The tenant the route was written for. */
  tenantId: string;
  actorId: string | null;
  allocationId: string | null;
  createdAt: Date;
};

export type PayerBalance =
  /** An owner wallet: it funds the grant and holds no allocation. */
  | { kind: "none" }
  | { kind: "unavailable" }
  /** The allocation is known but the payment provider's amounts could not be read. */
  | { kind: "unknown"; status: string }
  | {
      kind: "ok";
      status: string;
      /** Null where the provider gave no amount: unknown, never zero. */
      grantedUsdMicros: string | null;
      spentUsdMicros: string | null;
      /** Can be negative: an allocation can be overdrawn. */
      availableUsdMicros: string | null;
    };

export type TenantPayer = PayerRoute & {
  balance: PayerBalance;
  /** The route names a tenant the plane is no longer bound to (a rebind): its money is in that tenant. */
  inFormerTenant: boolean;
};

export const PAYER_LIST_DEFAULT_PAGE_SIZE = 25;
export const PAYER_LIST_MAX_PAGE_SIZE = 50;

export type PayerPage = { page: number; pageSize: number };
export type TenantPayerList = { items: TenantPayer[]; total: number } & PayerPage;

export type TenantPayerDeps = ClearinghouseReadDeps<"getActor"> & {
  routes: (appId: string, livemode: boolean, page: PayerPage) => Promise<{ items: PayerRoute[]; total: number }>;
};

export const defaultTenantPayerDeps: TenantPayerDeps = {
  routes: async (appId, livemode, page) => {
    const onPlane = and(eq(clearinghousePaymentRoutes.appId, appId), eq(clearinghousePaymentRoutes.livemode, livemode));
    const [items, [counted]] = await Promise.all([
      db
        .select({
          payerId: clearinghousePaymentRoutes.payerId,
          tenantId: clearinghousePaymentRoutes.tenantId,
          actorId: clearinghousePaymentRoutes.actorId,
          allocationId: clearinghousePaymentRoutes.allocationId,
          createdAt: clearinghousePaymentRoutes.createdAt,
        })
        .from(clearinghousePaymentRoutes)
        .where(onPlane)
        // The primary key's order: stable across pages.
        .orderBy(asc(clearinghousePaymentRoutes.payerId))
        .limit(page.pageSize)
        .offset((page.page - 1) * page.pageSize),
      db.select({ total: sql<number>`count(*)::int` }).from(clearinghousePaymentRoutes).where(onPlane),
    ]);
    return { items, total: counted?.total ?? 0 };
  },
  m4: m4Client,
  deadlineMs: 4_000,
};

function micros(value: bigint | null): string | null {
  return value === null ? null : value.toString();
}

function balanceOf(read: M4AllocationRead): PayerBalance {
  if (!read.allowance) return { kind: "unknown", status: read.status };
  return {
    kind: "ok",
    status: read.allowance.status,
    grantedUsdMicros: micros(read.allowance.grantedUsdMicros),
    spentUsdMicros: micros(read.allowance.spentUsdMicros),
    availableUsdMicros: micros(read.allowance.availableUsdMicros),
  };
}

async function readBalance(route: PayerRoute, deps: TenantPayerDeps): Promise<PayerBalance> {
  if (!route.actorId) return { kind: "none" };
  // Asked of the tenant the route names: after a rebind that is where the allocation still is.
  const read = await within(deps.m4.getActor(route.tenantId, route.actorId), deps.deadlineMs);
  if (read.kind !== "applied") {
    console.warn("tenant-payers: allocation read failed", read.detail);
    return { kind: "unavailable" };
  }
  return balanceOf(read.value);
}

/** One page of the plane's payers with their balances, read together. */
export async function listTenantPayers(
  tenant: { appId: string; livemode: boolean; tenantId: string },
  page: PayerPage,
  deps: TenantPayerDeps = defaultTenantPayerDeps,
): Promise<TenantPayerList> {
  const { items, total } = await deps.routes(tenant.appId, tenant.livemode, page);
  const payers = await Promise.all(
    items.map(async (route) => ({
      ...route,
      balance: await readBalance(route, deps),
      inFormerTenant: route.tenantId !== tenant.tenantId,
    })),
  );
  return { items: payers, total, ...page };
}
