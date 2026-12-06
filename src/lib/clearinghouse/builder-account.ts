/**
 * A builder's own account (docs/adr-app-tenants.md): their allocation as a user of the
 * platform default app, in that app's tenant. An app owner's own usage, from any of their
 * apps, is paid from it, so an owner has one balance however many apps they own. The users of
 * a developer's app are that app's alone, with allocations in its own tenant.
 */
import { getPlatformDefaultApp } from "@/lib/platform-default-app";

/** The app whose users are builders, each with their own account. */
export type BuilderAccountApp = { developerAppId: string; publicClientId: string };

/** The platform default app, or null when there is none. */
export async function builderAccountApp(): Promise<BuilderAccountApp | null> {
  const found = await getPlatformDefaultApp();
  return found ? { developerAppId: found.app.id, publicClientId: found.clientId } : null;
}
