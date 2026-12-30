export const dynamic = "force-dynamic";

import Pager from "@/components/clearinghouse/Pager";
import TenantListTable from "@/components/clearinghouse/TenantListTable";
import DashboardLayout from "@/components/DashboardLayout";
import { ADMIN_TENANTS_PATH, adminTenantListPath } from "@/lib/clearinghouse/management/links";
import { firstParam } from "@/lib/clearinghouse/management/paging";
import { listManagedTenants, parseTenantListQuery } from "@/lib/clearinghouse/management/tenants";

/** The operator's home for the clearinghouse: every tenant, one row per plane of each app (the admin layout guards it). */
export default async function AdminTenantsPage({
  searchParams,
}: Readonly<{
  searchParams: Promise<{ q?: string | string[]; page?: string | string[] }>;
}>) {
  const params = await searchParams;
  const query = parseTenantListQuery({ q: firstParam(params.q), page: firstParam(params.page) });
  const list = await listManagedTenants(query);

  return (
    <DashboardLayout>
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-zinc-100">Clearinghouse tenants</h1>
        <p className="mt-1 text-sm text-zinc-500">
          One tenant for each plane of each app. Balances are read on a tenant&apos;s own page.
        </p>
      </div>

      <form action={ADMIN_TENANTS_PATH} method="get" role="search" className="mb-4 flex gap-2">
        <input
          type="search"
          name="q"
          defaultValue={query.q}
          placeholder="App name, owner email, app id or tenant id"
          aria-label="Search tenants"
          className="w-full max-w-md rounded border border-white/[0.08] bg-black/20 px-3 py-1.5 text-sm text-zinc-100 placeholder:text-zinc-600"
        />
        <button
          type="submit"
          className="rounded border border-white/[0.08] px-3 py-1.5 text-sm text-zinc-300 transition-colors hover:bg-white/[0.04]"
        >
          Search
        </button>
      </form>

      <TenantListTable tenants={list.items} />
      <Pager
        page={list.page}
        pageSize={list.pageSize}
        total={list.total}
        noun="tenant"
        hrefFor={(page) => adminTenantListPath({ q: query.q, page })}
      />
    </DashboardLayout>
  );
}
