/**
 * TicketBroker funding on the livepeer/node signer.
 *
 * SIGNER_FUNDING_URL is the signer origin (no /__signer_cli prefix). The
 * webhook falls back to SIGNER_CLI_URL when that origin is the new signer.
 * SIGNER_FUNDING_TOKEN is the bearer the signer requires on these routes.
 */

import { getSignerCliUrl, type SenderInfo } from "@/lib/signer-cli";

export type { SenderInfo };

function fundingBaseUrl(): string {
  const dedicated = process.env.SIGNER_FUNDING_URL?.trim();
  const raw = (dedicated || getSignerCliUrl()).replace(/\/$/, "");
  return raw.replace(/\/__signer_cli$/, "");
}

function fundingToken(): string {
  const token = process.env.SIGNER_FUNDING_TOKEN?.trim();
  if (!token) {
    throw new Error("SIGNER_FUNDING_TOKEN is not set");
  }
  return token;
}

async function fundingFetch(
  path: string,
  options?: { method?: "GET" | "POST"; body?: string; timeoutMs?: number },
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${fundingToken()}`,
  };
  if (options?.body) {
    headers["Content-Type"] = "application/json";
  }
  const method = options?.method ?? "GET";
  const res = await fetch(`${fundingBaseUrl()}${path}`, {
    method,
    headers,
    body: options?.body,
    signal: AbortSignal.timeout(options?.timeoutMs ?? 15_000),
    cache: "no-store",
  });
  if (!res.ok) {
    const detail = (await res.text()).trim();
    const detailSuffix = detail ? ` — ${detail}` : "";
    throw new Error(
      `signer ${method} ${path} failed: ${res.status}${detailSuffix}`,
    );
  }
  return res;
}

export async function getEthAddr(): Promise<string | null> {
  try {
    const res = await fundingFetch("/account");
    const body = (await res.json()) as { address?: string };
    const address = body.address?.trim() ?? "";
    if (/^0x[a-fA-F0-9]{40}$/.test(address)) {
      return address;
    }
    return null;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith("SIGNER_FUNDING_TOKEN")
    ) {
      throw error;
    }
    return null;
  }
}

export async function getSenderInfo(): Promise<SenderInfo | null> {
  try {
    const res = await fundingFetch("/ticketbroker");
    const body = (await res.json()) as {
      depositWei?: string;
      reserveWei?: string;
      withdrawRound?: string;
    };
    return {
      deposit: body.depositWei ?? "0",
      withdrawRound: body.withdrawRound ?? "0",
      reserve: {
        fundsRemaining: body.reserveWei ?? "0",
        claimedInCurrentRound: "0",
      },
    };
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith("SIGNER_FUNDING_TOKEN")
    ) {
      throw error;
    }
    return null;
  }
}

/** POST /ticketbroker/fund — blocks until the node reports a successful receipt. */
export async function fundDepositAndReserve(
  depositWei: string,
  reserveWei: string,
): Promise<void> {
  await fundingFetch("/ticketbroker/fund", {
    method: "POST",
    body: JSON.stringify({ depositWei, reserveWei }),
    timeoutMs: 180_000,
  });
}
