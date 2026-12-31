export const dynamic = "force-dynamic";

import { notFound } from "next/navigation";

import AppSectionBreadcrumb from "@/components/apps/AppSectionBreadcrumb";
import PlaneToggle from "@/components/clearinghouse/PlaneToggle";
import { EMPTY } from "@/components/clearinghouse/table-styles";
import TenantDetailView from "@/components/clearinghouse/TenantDetailView";
import { ownerTenantPath } from "@/lib/clearinghouse/management/links";
import { parsePlane, PLANE_LABEL } from "@/lib/clearinghouse/management/plane";
import {
  parseTenantDetailQuery,
  readAppPlanes,
  readTenantDetail,
  type TenantDetailParams,
} from "@/lib/clearinghouse/management/tenant-detail";
import { getAuthorizedProviderApp } from "@/lib/provider-apps";

/**
 * What the clearinghouse holds for one plane of an app, for the app's owner, its provider admins and
 * platform admins (docs/design-management-ui.md §4.2). Read-only; the apps layout supplies the chrome.
 */
export default async function AppClearinghousePage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ id: string; plane: string }>;
  searchParams: Promise<TenantDetailParams>;
}>) {
  const { id, plane: planeSegment } = await params;
  const plane = parsePlane(planeSegment);
  if (!plane) notFound();
  const auth = await getAuthorizedProviderApp(id);
  if (!auth) notFound();

  // The tenant is found from the app the session may see, never from an id in the request.
  const { available, tenant } = await readAppPlanes(auth.app.id, plane);
  const query = parseTenantDetailQuery(await searchParams);
  const detail = tenant ? await readTenantDetail(tenant, query) : null;

  return (
    <div>
      <AppSectionBreadcrumb appId={id} appName={auth.app.name} section="Clearinghouse" />
      <div className="mb-6 flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-bold text-zinc-100">Clearinghouse</h1>
        <PlaneToggle current={plane} available={available} hrefFor={(other) => ownerTenantPath(id, other)} />
      </div>
      {detail ? (
        <TenantDetailView detail={detail} audience="owner" path={ownerTenantPath(id, plane)} query={query} />
      ) : (
        <p className={EMPTY}>
          {available.length === 0
            ? "This app has no balance at the clearinghouse yet."
            : `This app has no balance on the ${PLANE_LABEL[plane].toLowerCase()} plane yet.`}
        </p>
      )}
    </div>
  );
}
