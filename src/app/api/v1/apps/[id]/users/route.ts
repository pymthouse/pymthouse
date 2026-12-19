import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { authenticateAppClient, authenticateRequestOutcome, hasScope } from "@/lib/auth";
import { db } from "@/db/index";
import { appUsers } from "@/db/schema";
import {
  canEditProviderApp,
  getProviderApp,
  getAuthorizedProviderApp,
  appEditForbiddenResponse,
} from "@/lib/provider-apps";
import { createCorrelationId, writeAuditLog } from "@/lib/audit";
import { runActivationGate } from "@/lib/activation/app-activation";
import { activationErrorResponse } from "@/lib/activation/problem";
import { parseAppUserStatus, type AppUserStatus } from "@/lib/billing/app-user-status";
import { provisionAppUserBilling } from "@/lib/billing/provision-app-user";
import { bearerCredentialFailure, jsonUnauthorized, type GuardResult } from "@/lib/api-guards";
import { sanitizeForLog } from "@/lib/sanitize-for-log";

type UsersAccess = {
  app: NonNullable<Awaited<ReturnType<typeof getProviderApp>>>;
  actorUserId: string | null;
  clientId: string;
};

/**
 * Who may read or change an app's users: its dashboard owners, a bearer
 * credential for the app with the scope, or the app's own client credentials.
 * A bearer credential that cannot be verified is a 503, never a 401.
 */
async function canAccessUsers(
  request: NextRequest,
  clientId: string,
  requiredScope: string,
): Promise<GuardResult<UsersAccess>> {
  const app = await getProviderApp(clientId);
  if (!app) {
    return jsonUnauthorized();
  }

  const providerAuth = await getAuthorizedProviderApp(clientId);
  if (providerAuth) {
    return {
      ok: true,
      context: { app: providerAuth.app, actorUserId: providerAuth.userId, clientId: providerAuth.app.id },
    };
  }

  const outcome = await authenticateRequestOutcome(request);
  if (outcome?.status === "unavailable") {
    return bearerCredentialFailure(outcome);
  }
  if (outcome?.status === "valid") {
    const bearer = outcome.auth;
    if (bearer.appId === clientId && hasScope(bearer.scopes, requiredScope)) {
      return { ok: true, context: { app, actorUserId: bearer.userId, clientId: app.id } };
    }
  }

  const clientAuth = await authenticateAppClient(request);
  if (clientAuth?.appId === clientId) {
    const required = requiredScope === "users:read" ? "users:read" : "users:write";
    const allowed = hasScope(clientAuth.scopes, required);
    if (allowed) {
      return { ok: true, context: { app, actorUserId: null, clientId: app.id } };
    }
  }

  return jsonUnauthorized();
}

async function getAppUserStatus(
  appId: string,
  externalUserId: string,
): Promise<string | null> {
  const rows = await db
    .select({ status: appUsers.status })
    .from(appUsers)
    .where(
      and(
        eq(appUsers.clientId, appId),
        eq(appUsers.externalUserId, externalUserId),
      ),
    )
    .limit(1);
  return rows[0]?.status ?? null;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: clientId } = await params;
  const guard = await canAccessUsers(request, clientId, "users:read");
  if (!guard.ok) {
    return guard.response;
  }
  const access = guard.context;

  const users = await db.select().from(appUsers).where(eq(appUsers.clientId, access.app.id));
  return NextResponse.json({
    users: users.map((user) => ({
      ...user,
      clientId,
    })),
  });
}

function parseUpsertUserBody(body: Record<string, unknown>): {
  ok: true;
  externalUserId: string;
  hasEmail: boolean;
  hasStatus: boolean;
  email: string | null;
  status: AppUserStatus;
} | { ok: false; response: NextResponse } {
  const externalUserId =
    typeof body.externalUserId === "string" ? body.externalUserId.trim() : "";
  if (!externalUserId) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "externalUserId is required" },
        { status: 400 },
      ),
    };
  }
  const hasEmail = typeof body.email === "string";
  const hasStatus = "status" in body && body.status !== undefined;
  let status: AppUserStatus = "active";
  if (hasStatus) {
    const parsedStatus = parseAppUserStatus(body.status);
    if (!parsedStatus.ok) {
      return {
        ok: false,
        response: NextResponse.json({ error: parsedStatus.error }, { status: 400 }),
      };
    }
    status = parsedStatus.status;
  }
  return {
    ok: true,
    externalUserId,
    hasEmail,
    hasStatus,
    email: hasEmail ? (body.email as string).trim() : null,
    status,
  };
}

async function upsertAppUserRow(input: {
  appId: string;
  externalUserId: string;
  email: string | null;
  status: AppUserStatus;
  hasEmail: boolean;
  hasStatus: boolean;
}) {
  const newUser = {
    id: uuidv4(),
    clientId: input.appId,
    externalUserId: input.externalUserId,
    email: input.email,
    status: input.status,
    role: "user" as const,
    createdAt: new Date().toISOString(),
  };
  const updateSet: { email?: string | null; status?: AppUserStatus; role: "user" } = {
    role: "user",
  };
  if (input.hasEmail) updateSet.email = input.email;
  if (input.hasStatus) updateSet.status = input.status;

  const upserted = await db
    .insert(appUsers)
    .values(newUser)
    .onConflictDoUpdate({
      target: [appUsers.clientId, appUsers.externalUserId],
      set: updateSet,
    })
    .returning();
  const row = upserted[0] ?? newUser;
  return { row, isNew: row.id === newUser.id };
}

async function provisionAfterUpsert(
  appId: string,
  externalUserId: string,
): Promise<NextResponse | null> {
  try {
    await provisionAppUserBilling({ clientId: appId, externalUserId });
    return null;
  } catch (err) {
    const problem = activationErrorResponse(err);
    if (problem) return problem;
    console.error(
      "provisionAppUserBilling failed on user upsert:",
      sanitizeForLog(err instanceof Error ? err.message : err),
    );
    return null;
  }
}

/** Parses an optional `status` field from a mutation body. */
function parseOptionalStatus(
  body: Record<string, unknown>,
): { ok: true; status?: AppUserStatus } | { ok: false; response: NextResponse } {
  if (!("status" in body) || body.status === undefined) {
    return { ok: true };
  }
  const parsedStatus = parseAppUserStatus(body.status);
  if (!parsedStatus.ok) {
    return { ok: false, response: NextResponse.json({ error: parsedStatus.error }, { status: 400 }) };
  }
  return { ok: true, status: parsedStatus.status };
}

async function runProvisionGate(
  appId: string,
  externalUserId: string,
  activating?: boolean,
): Promise<NextResponse | null> {
  try {
    await runActivationGate("provision", appId, {
      externalUserId,
      activating,
    });
    return null;
  } catch (err) {
    const problem = activationErrorResponse(err);
    if (problem) return problem;
    throw err;
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: clientId } = await params;
  const providerAuth = await getAuthorizedProviderApp(clientId);
  if (providerAuth && !(await canEditProviderApp(providerAuth))) {
    return appEditForbiddenResponse();
  }

  const guard = await canAccessUsers(request, clientId, "users:write");
  if (!guard.ok) {
    return guard.response;
  }
  const access = guard.context;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = parseUpsertUserBody(body);
  if (!parsed.ok) {
    return parsed.response;
  }

  const previousStatus = await getAppUserStatus(
    access.app.id,
    parsed.externalUserId,
  );
  const nextStatus: AppUserStatus = parsed.hasStatus
    ? parsed.status
    : previousStatus === "inactive"
      ? "inactive"
      : "active";
  // New rows and inactive→active transitions consume a cap slot.
  const activating =
    nextStatus === "active" && previousStatus !== "active";

  if (activating) {
    const gateProblem = await runProvisionGate(
      access.app.id,
      parsed.externalUserId,
      previousStatus != null,
    );
    if (gateProblem) {
      return gateProblem;
    }
  }

  const { row, isNew } = await upsertAppUserRow({
    appId: access.app.id,
    externalUserId: parsed.externalUserId,
    email: parsed.email,
    status: nextStatus,
    hasEmail: parsed.hasEmail,
    // Persist the resolved next status so create defaults to active and
    // reactivate paths write explicitly without requiring a status field.
    hasStatus: parsed.hasStatus || activating || previousStatus == null,
  });

  const provisionProblem = await provisionAfterUpsert(
    access.app.id,
    parsed.externalUserId,
  );
  if (provisionProblem) {
    return provisionProblem;
  }

  await writeAuditLog({
    clientId: access.app.id,
    actorUserId: access.actorUserId,
    action: "app_user_upserted",
    status: "success",
    metadata: { externalUserId: parsed.externalUserId },
  });

  return NextResponse.json(
    {
      ...row,
      clientId,
    },
    { status: isNew ? 201 : 200 },
  );
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: clientId } = await params;
  const providerAuthPut = await getAuthorizedProviderApp(clientId);
  if (providerAuthPut && !(await canEditProviderApp(providerAuthPut))) {
    return appEditForbiddenResponse();
  }

  const guard = await canAccessUsers(request, clientId, "users:write");
  if (!guard.ok) {
    return guard.response;
  }
  const access = guard.context;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const externalUserId =
    typeof body.externalUserId === "string" ? body.externalUserId.trim() : "";
  if (!externalUserId) {
    return NextResponse.json({ error: "externalUserId is required" }, { status: 400 });
  }

  const existingPutRows = await db
    .select()
    .from(appUsers)
    .where(
      and(
        eq(appUsers.clientId, access.app.id),
        eq(appUsers.externalUserId, externalUserId),
      ),
    )
    .limit(1);
  const existing = existingPutRows[0];

  if (!existing) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  let nextStatus = existing.status;
  const parsedStatus = parseOptionalStatus(body);
  if (!parsedStatus.ok) {
    return parsedStatus.response;
  }
  if (parsedStatus.status !== undefined) {
    nextStatus = parsedStatus.status;
  }

  if (nextStatus === "active" && existing.status !== "active") {
    const gateProblem = await runProvisionGate(
      access.app.id,
      externalUserId,
      true,
    );
    if (gateProblem) {
      return gateProblem;
    }
  }

  await db
    .update(appUsers)
    .set({
      email: typeof body.email === "string" ? body.email.trim() : existing.email,
      status: nextStatus,
      role: "user",
    })
    .where(eq(appUsers.id, existing.id));

  await writeAuditLog({
    clientId: access.app.id,
    actorUserId: access.actorUserId,
    action: "app_user_updated",
    status: "success",
    metadata: { externalUserId },
  });

  return NextResponse.json({ success: true });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: clientId } = await params;
  const providerAuthDel = await getAuthorizedProviderApp(clientId);
  if (providerAuthDel && !(await canEditProviderApp(providerAuthDel))) {
    return appEditForbiddenResponse();
  }

  const guard = await canAccessUsers(request, clientId, "users:write");
  if (!guard.ok) {
    return guard.response;
  }
  const access = guard.context;

  const { searchParams } = new URL(request.url);
  const externalUserId = searchParams.get("externalUserId");
  if (!externalUserId) {
    return NextResponse.json({ error: "externalUserId is required" }, { status: 400 });
  }

  const existingDelRows = await db
    .select()
    .from(appUsers)
    .where(
      and(
        eq(appUsers.clientId, access.app.id),
        eq(appUsers.externalUserId, externalUserId),
      ),
    )
    .limit(1);
  const existing = existingDelRows[0];

  if (!existing) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  await db.update(appUsers).set({ status: "inactive" }).where(eq(appUsers.id, existing.id));

  const correlationId = createCorrelationId();
  await writeAuditLog({
    clientId: access.app.id,
    actorUserId: access.actorUserId,
    action: "app_user_deactivated",
    status: "success",
    correlationId,
    metadata: { externalUserId },
  });

  return NextResponse.json({
    success: true,
    status: "inactive",
    correlation_id: correlationId,
  });
}
