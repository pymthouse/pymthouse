export const dynamic = "force-dynamic";

import Link from "next/link";
import { notFound } from "next/navigation";

import PlaneToggle from "@/components/clearinghouse/PlaneToggle";
import { BADGE } from "@/components/clearinghouse/table-styles";
import TenantDetailView from "@/components/clearinghouse/TenantDetailView";
import WalletCoveragePanel from "@/components/clearinghouse/WalletCoveragePanel";
import DashboardLayout from "@/components/DashboardLayout";
import { ADMIN_TENANTS_PATH, adminTenantPath } from "@/lib/clearinghouse/management/links";
import { parsePlane } from "@/lib/clearinghouse/management/plane";
import {
  parseTenantDetailQuery,
  readAppPlanes,
  readTenantDetail,
  type TenantDetailParams,
} from "@/lib/clearinghouse/management/tenant-detail";
import { readWalletCoverage } from "@/lib/clearinghouse/management/wallet-coverage";

/** What the app bills on, in words, for the tenant detail header. */
function billingPlaneLabel(isActivePlane: boolean | null): string {
  if (isActivePlane === null) return "No billing configuration";
  if (isActivePlane) return "This plane";
  return "The other plane";
}

/** The operator's page for one plane of one app (the admin layout guards it). */
export default async function AdminTenantPage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ appId: string; plane: string }>;
  searchParams: Promise<TenantDetailParams>;
}>) {
  const { appId, plane: planeSegment } = await params;
  const plane = parsePlane(planeSegment);
  if (!plane) notFound();
  const { available, tenant } = await readAppPlanes(appId, plane);
  if (!tenant) notFound();

  const query = parseTenantDetailQuery(await searchParams);
  // The wallet is the clearinghouse's, not a tenant's: it is shown beside the platform's own tenant only.
  const [detail, coverage] = await Promise.all([
    readTenantDetail(tenant, query),
    tenant.isPlatformDefault ? readWalletCoverage() : null,
  ]);

  return (
    <DashboardLayout>
      <nav className="mb-3 text-sm text-zinc-500" aria-label="Breadcrumb">
        <Link href={ADMIN_TENANTS_PATH} className="transition-colors hover:text-zinc-300">
          Clearinghouse tenants
        </Link>
        <span className="mx-1.5 text-zinc-600" aria-hidden>
          /
        </span>
        <span className="font-medium text-zinc-200" aria-current="page">
          {tenant.appName}
        </span>
      </nav>

      <div className="mb-6 flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-bold text-zinc-100">{tenant.appName}</h1>
        {tenant.isPlatformDefault ? <span className={`${BADGE} text-zinc-400`}>Platform default</span> : null}
        <PlaneToggle current={plane} available={available} hrefFor={(other) => adminTenantPath(appId, other)} />
      </div>

      <dl className="mb-6 grid grid-cols-1 gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-[12px] text-zinc-500">Owner</dt>
          <dd className="text-zinc-300">{tenant.ownerEmail ?? tenant.ownerId}</dd>
        </div>
        <div>
          <dt className="text-[12px] text-zinc-500">Tenant</dt>
          <dd className="font-mono text-[12px] text-zinc-300">{tenant.tenantId}</dd>
        </div>
        <div>
          <dt className="text-[12px] text-zinc-500">Worker</dt>
          <dd className="text-zinc-300">{tenant.routerRegisteredAt ? "Registered" : "Not registered"}</dd>
        </div>
        <div>
          <dt className="text-[12px] text-zinc-500">App bills on</dt>
          <dd className="text-zinc-300">
            {billingPlaneLabel(tenant.isActivePlane)}
          </dd>
        </div>
      </dl>

      <div className="flex flex-col gap-8">
        <TenantDetailView detail={detail} audience="operator" path={adminTenantPath(appId, plane)} query={query} />
        {coverage ? <WalletCoveragePanel coverage={coverage} /> : null}
      </div>
    </DashboardLayout>
  );
}
