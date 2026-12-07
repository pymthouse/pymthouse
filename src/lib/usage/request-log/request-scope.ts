/** Whose requests a request log shows, as its caller is authorized, and what a source returns for one. */
import type { UsageRequestRow } from "@/lib/usage/request-log/request-row";

export type RequestLogScope =
  /**
   * A signed-in developer's log. `managedClientIds` are apps they own or administer, read for every
   * payer; `memberClientIds` are apps where they are only a user, read for their own identities alone.
   */
  | {
      kind: "developer";
      userId: string;
      managedClientIds: readonly string[];
      memberClientIds: readonly string[];
      /** Only these payers (external_user_id); every payer the scope allows when null. */
      externalUserIds: readonly string[] | null;
    }
  /** An admin's platform-wide log: these apps, or every app when null. */
  | { kind: "admin"; clientIds: readonly string[] | null; externalUserIds: readonly string[] | null }
  /** One payer on one app: the end-user API, or an app owner's identity page. */
  | { kind: "end_user"; clientId: string; externalUserId: string };

/** Both ends are ISO times, inclusive. */
export type RequestLogRange = { from: string; to: string };

export type RequestRowsRead = {
  /** Every request in the range the scope allows, in no particular order. */
  rows: UsageRequestRow[];
  /** Whether the source's events can be read at all. */
  configured: boolean;
  /**
   * False when the source stopped short: a payer's events past what one log reads, or a payer whose
   * events could not be listed. Events are read newest first, so what is missing is the oldest.
   */
  complete: boolean;
};
