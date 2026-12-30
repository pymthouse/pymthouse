/**
 * What a clean-up of network agents would change: which agents would be disabled, which keys revoked, and how
 * much credit removed. Reads only, and offers no way to apply the plan (scripts/audit-network-agents.ts).
 */
import { and, asc, eq, sql } from "drizzle-orm";

import { db } from "@/db/index";
import { apiKeys, appUsers, developerApps } from "@/db/schema";

/** An agent's credit in USD micros. */
export type AgentBilling = {
  planKeys: string[];
  includedUsdMicros: bigint;
  prepaidUsdMicros: bigint;
};

/** Reads one agent's credit without creating anything; null when it has no billing customer. */
export type ReadAgentBilling = (externalUserId: string) => Promise<AgentBilling | null>;

export type AgentAuditRow = {
  externalUserId: string;
  createdAt: string;
  status: string;
  activeKeys: number;
  /** Registered in the requested window, so its account and keys would be disabled. */
  inWindow: boolean;
  /** `none`: no billing customer. `unknown`: could not be read, which is not the same as no credit. */
  billing: AgentBilling | "none" | "unknown";
};

export type AgentAudit = {
  /**
   * Agents pay from the clearinghouse, so the OpenMeter credit in `rows` is not what they can spend and the
   * credit totals do not say what they hold.
   */
  creditInClearinghouse: boolean;
  rows: AgentAuditRow[];
  totals: {
    agents: number;
    agentsToDisable: number;
    keysToRevoke: number;
    agentsWithCredit: number;
    includedUsdMicros: bigint;
    prepaidUsdMicros: bigint;
    billingUnknown: number;
  };
};

/** Registration window: `from` is included, `to` is not. */
export type AuditWindow = { from: Date; to: Date };

const AGENT_ID_PATTERN = "^agent:[0-9a-f]{32}$";

async function loadAgents() {
  return db.transaction(
    (tx) =>
      tx
        .select({
          externalUserId: appUsers.externalUserId,
          createdAt: appUsers.createdAt,
          status: appUsers.status,
          activeKeys: sql<number>`count(${apiKeys.id}) filter (where ${apiKeys.status} = 'active')`.mapWith(Number),
        })
        .from(appUsers)
        .innerJoin(developerApps, eq(developerApps.id, appUsers.clientId))
        .leftJoin(apiKeys, eq(apiKeys.appUserId, appUsers.id))
        .where(and(eq(developerApps.isPlatformDefault, 1), sql`${appUsers.externalUserId} ~ ${AGENT_ID_PATTERN}`))
        .groupBy(appUsers.id)
        .orderBy(asc(appUsers.createdAt), asc(appUsers.externalUserId)),
    { accessMode: "read only" },
  );
}

/** Whether the platform default app, which agents belong to, has moved to the clearinghouse. */
async function defaultAppOnClearinghouse(): Promise<boolean> {
  const [app] = await db
    .select({ authority: developerApps.balanceAuthority })
    .from(developerApps)
    .where(eq(developerApps.isPlatformDefault, 1))
    .limit(1);
  return app?.authority === "m4";
}

async function billingOf(externalUserId: string, read: ReadAgentBilling): Promise<AgentAuditRow["billing"]> {
  try {
    return (await read(externalUserId)) ?? "none";
  } catch {
    return "unknown";
  }
}

export async function auditNetworkAgents(input: {
  /** Agents to disable. Without one, no agent is marked, and only credit is reported. */
  window: AuditWindow | null;
  readBilling: ReadAgentBilling;
}): Promise<AgentAudit> {
  const { window } = input;
  const rows: AgentAuditRow[] = [];
  for (const agent of await loadAgents()) {
    const created = Date.parse(agent.createdAt);
    rows.push({
      ...agent,
      inWindow: window !== null && created >= window.from.getTime() && created < window.to.getTime(),
      billing: await billingOf(agent.externalUserId, input.readBilling),
    });
  }

  const totals: AgentAudit["totals"] = {
    agents: rows.length,
    agentsToDisable: 0,
    keysToRevoke: 0,
    agentsWithCredit: 0,
    includedUsdMicros: 0n,
    prepaidUsdMicros: 0n,
    billingUnknown: 0,
  };
  for (const row of rows) {
    if (row.inWindow) {
      if (row.status === "active") totals.agentsToDisable += 1;
      totals.keysToRevoke += row.activeKeys;
    }
    if (row.billing === "unknown") totals.billingUnknown += 1;
    if (typeof row.billing === "string") continue;
    totals.includedUsdMicros += row.billing.includedUsdMicros;
    totals.prepaidUsdMicros += row.billing.prepaidUsdMicros;
    if (row.billing.includedUsdMicros + row.billing.prepaidUsdMicros > 0n) totals.agentsWithCredit += 1;
  }
  return { creditInClearinghouse: await defaultAppOnClearinghouse(), rows, totals };
}

/** Parses `--registered-from` / `--registered-to` (ISO dates, UTC). Both or neither. */
export function parseAuditWindow(from: string | undefined, to: string | undefined): AuditWindow | null {
  if (from === undefined && to === undefined) return null;
  const parsed = { from: new Date(from ?? ""), to: new Date(to ?? "") };
  if (Number.isNaN(parsed.from.getTime()) || Number.isNaN(parsed.to.getTime())) {
    throw new TypeError("--registered-from and --registered-to must both be ISO dates");
  }
  if (parsed.from >= parsed.to) throw new Error("--registered-from must be before --registered-to");
  return parsed;
}

/** A fetch that refuses every request that could change something. */
export function readOnlyFetch(inner: typeof fetch): typeof fetch {
  return async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      throw new Error(`Refused ${method}: this audit only reads`);
    }
    return inner(input, init);
  };
}
