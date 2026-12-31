export const dynamic = "force-dynamic";

import { notFound, redirect } from "next/navigation";

import { ownerTenantPath } from "@/lib/clearinghouse/management/links";
import { defaultPlane } from "@/lib/clearinghouse/management/tenant-detail";
import { getAuthorizedProviderApp } from "@/lib/provider-apps";

/** Opens the app's clearinghouse view on the plane it bills on: the plane is always in the URL. */
export default async function AppClearinghouseIndexPage({
  params,
}: Readonly<{
  params: Promise<{ id: string }>;
}>) {
  const { id } = await params;
  const auth = await getAuthorizedProviderApp(id);
  if (!auth) notFound();
  redirect(ownerTenantPath(id, await defaultPlane(auth.app.id)));
}
