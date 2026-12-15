import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { users } from "@/db/schema";
import { normalizeTimeZone } from "@/lib/billing-utils";
import { authOptions } from "@/lib/next-auth-options";

/**
 * PATCH /api/v1/me/account — the signed-in viewer's account preferences.
 *
 * Body `{ timezone: string | null }`: a canonical IANA name (validated through
 * `normalizeTimeZone`, which rejects offsets and unknown zones) saves the
 * override; `null` clears it so usage views fall back to the browser's
 * timezone. Missing or invalid values are a 400.
 */
export async function PATCH(request: Request) {
  const session = await getServerSession(authOptions);
  const sessionUser = session?.user as Record<string, unknown> | undefined;
  const userId = typeof sessionUser?.id === "string" ? sessionUser.id : undefined;
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (typeof body !== "object" || body === null || !("timezone" in body)) {
    return NextResponse.json(
      { error: "timezone is required (IANA name or null)" },
      { status: 400 },
    );
  }

  const raw = (body as { timezone: unknown }).timezone;
  let timezone: string | null;
  if (raw === null) {
    timezone = null;
  } else if (typeof raw === "string") {
    const normalized = normalizeTimeZone(raw);
    if (!normalized) {
      return NextResponse.json(
        { error: "timezone must be a valid IANA timezone name" },
        { status: 400 },
      );
    }
    timezone = normalized;
  } else {
    return NextResponse.json(
      { error: "timezone must be a valid IANA timezone name or null" },
      { status: 400 },
    );
  }

  await db.update(users).set({ timezone }).where(eq(users.id, userId));
  return NextResponse.json({ timezone });
}