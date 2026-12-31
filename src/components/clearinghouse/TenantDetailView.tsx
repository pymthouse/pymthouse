import ClearinghouseGrantStrip from "@/components/ClearinghouseGrantStrip";
import Pager from "@/components/clearinghouse/Pager";
import { SECTION_TITLE } from "@/components/clearinghouse/table-styles";
import TenantPayersTable from "@/components/clearinghouse/TenantPayersTable";
import TenantPaymentsTable from "@/components/clearinghouse/TenantPaymentsTable";
import type { OwnerGrantRead } from "@/lib/balance/owner-grant-view";
import { tenantDetailHref } from "@/lib/clearinghouse/management/links";
import { planeOf } from "@/lib/clearinghouse/management/plane";
import type { TenantDetail, TenantDetailQuery } from "@/lib/clearinghouse/management/tenant-detail";

type TenantDetailViewProps = Readonly<{
  detail: TenantDetail;
  /** Who is reading: an operator also sees what explains a payment that is not applied. */
  audience: "operator" | "owner";
  /** The page's own path, without its paging parameters. */
  path: string;
  query: TenantDetailQuery;
}>;

/**
 * One plane of one app at the clearinghouse (docs/design-management-ui.md §4): the grant, the payers and
 * the payments. The operator's tenant page and the grant owner's page are this, so both read alike.
 */
export default function TenantDetailView({ detail, audience, path, query }: TenantDetailViewProps) {
  const { tenant, grant, payers, payments } = detail;
  const grantRead: OwnerGrantRead = {
    app: { id: tenant.appId, name: tenant.appName },
    plane: planeOf(tenant.livemode),
    ...(grant.kind === "ok" ? { kind: "ok", grant: grant.grant } : { kind: "unavailable" }),
  };
  return (
    <div className="flex flex-col gap-8">
      <ClearinghouseGrantStrip read={grantRead} audience={audience} />

      <section>
        <h2 className={SECTION_TITLE}>Payers and allocations</h2>
        <TenantPayersTable payers={payers.items} />
        <Pager
          page={payers.page}
          pageSize={payers.pageSize}
          total={payers.total}
          noun="payer"
          hrefFor={(page) => tenantDetailHref(path, { ...query, payersPage: page })}
        />
      </section>

      <section>
        <h2 className={SECTION_TITLE}>Payments</h2>
        <p className="mb-3 text-[12px] text-zinc-500">
          Payments captured for this plane, newest first. A refund made in Stripe is not shown here.
        </p>
        <TenantPaymentsTable
          payments={payments.items}
          livemode={tenant.livemode}
          operatorDetail={audience === "operator"}
        />
        <Pager
          page={payments.page}
          pageSize={payments.pageSize}
          total={payments.total}
          noun="payment"
          hrefFor={(page) => tenantDetailHref(path, { ...query, paymentsPage: page })}
        />
      </section>
    </div>
  );
}
