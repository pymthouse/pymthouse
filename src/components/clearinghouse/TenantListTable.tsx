import Link from "next/link";

import { formatUtcDay } from "@/components/clearinghouse/format";
import {
  BADGE,
  BODY_ROW,
  EMPTY,
  HEAD_ROW,
  TABLE,
  TABLE_FRAME,
  TD,
  TD_ID,
  TH,
} from "@/components/clearinghouse/table-styles";
import { adminTenantPath } from "@/lib/clearinghouse/management/links";
import { PLANE_LABEL, planeOf } from "@/lib/clearinghouse/management/plane";
import type { ManagedTenant } from "@/lib/clearinghouse/management/tenants";

type TenantListTableProps = Readonly<{ tenants: readonly ManagedTenant[] }>;

/** The operator's list: one row for each plane of each app. It shows no balance, so it costs no clearinghouse call. */
export default function TenantListTable({ tenants }: TenantListTableProps) {
  if (tenants.length === 0) {
    return <p className={EMPTY}>No tenant matches.</p>;
  }
  return (
    <div className={TABLE_FRAME}>
      <table className={TABLE}>
        <thead>
          <tr className={HEAD_ROW}>
            <th className={TH}>App</th>
            <th className={TH}>Owner</th>
            <th className={TH}>Plane</th>
            <th className={TH}>Tenant</th>
            <th className={TH}>Worker</th>
            <th className={TH}>Balance authority</th>
          </tr>
        </thead>
        <tbody>
          {tenants.map((tenant) => {
            const plane = planeOf(tenant.livemode);
            return (
              <tr key={`${tenant.appId}:${plane}`} className={BODY_ROW}>
                <td className={TD}>
                  <Link href={adminTenantPath(tenant.appId, plane)} className="text-zinc-100 hover:underline">
                    {tenant.appName}
                  </Link>
                  {tenant.isPlatformDefault ? <span className={`${BADGE} ml-2 text-zinc-400`}>Platform default</span> : null}
                </td>
                <td className={TD}>{tenant.ownerEmail ?? tenant.ownerId}</td>
                <td className={TD}>
                  <span className={`${BADGE} text-zinc-300`}>{PLANE_LABEL[plane]}</span>
                  {tenant.isActivePlane ? <span className="ml-2 text-[12px] text-zinc-500">bills here</span> : null}
                </td>
                <td className={TD_ID}>{tenant.tenantId}</td>
                <td className={`${TD} whitespace-nowrap`}>
                  {tenant.routerRegisteredAt ? `Registered ${formatUtcDay(tenant.routerRegisteredAt)}` : "Not registered"}
                </td>
                <td className={TD_ID}>{tenant.balanceAuthority}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
