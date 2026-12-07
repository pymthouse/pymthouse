import { NextResponse } from "next/server";

import type { M4BalanceAppError } from "@/lib/clearinghouse/authority";

/** 409 for an OpenMeter money-in path an app on the M4 clearinghouse no longer takes, in the refusal's words. */
export function m4BalanceAppErrorProblem(err: M4BalanceAppError): NextResponse {
  return NextResponse.json(
    { status: 409, code: err.code, error: err.message },
    { status: 409, headers: { "Content-Type": "application/problem+json" } },
  );
}

/**
 * 409 for a legacy OpenMeter credit grant aimed at an app whose prepaid
 * balance lives in the M4 clearinghouse (`balance_authority = m4`).
 */
export function m4BalanceAppProblem(clientId: string): NextResponse {
  return NextResponse.json(
    {
      type: "https://pymthouse.com/problems/m4-balance-authority",
      title: "Credit the M4 clearinghouse",
      status: 409,
      code: "m4_balance_authority",
      clientId,
      error:
        "This app keeps its prepaid balance in the M4 clearinghouse; an OpenMeter grant would not be spendable. Fund its M4 grant instead.",
    },
    {
      status: 409,
      headers: { "Content-Type": "application/problem+json" },
    },
  );
}
