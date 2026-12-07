/**
 * Find a Konnect customer by its exact key, read-only: it creates nothing, and never answers "no such
 * customer" for a page it did not see. Readers that must leave no trace in the Konnect org staging and
 * production share use it (the owner wallet reader, an app's move to the clearinghouse).
 */
import { getHostedAdminClient } from "@/lib/openmeter/admin-client";

const CUSTOMER_PAGE_SIZE = 100;
const CUSTOMER_PAGE_LIMIT = 20;

/**
 * Konnect's `key` filter is a case-insensitive partial match, and an owner's compound keys contain their id,
 * so every page is searched for the exact key. Never "no customer" on a page it did not see.
 */
export async function findKonnectCustomerId(customerKey: string): Promise<string | null> {
  const client = getHostedAdminClient();
  for (let page = 1; page <= CUSTOMER_PAGE_LIMIT; page++) {
    const listed = await client.customers.list({ key: customerKey, page, pageSize: CUSTOMER_PAGE_SIZE });
    const items = listed?.items ?? [];
    const exact = items.find((item) => item.key === customerKey);
    if (exact) return exact.id;
    if (items.length < CUSTOMER_PAGE_SIZE) return null;
  }
  throw new Error(`More than ${CUSTOMER_PAGE_LIMIT * CUSTOMER_PAGE_SIZE} customers match ${customerKey}`);
}
