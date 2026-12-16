import type { Dispatch, SetStateAction } from "react";
import { parseThresholdMicros } from "./billing-settings-form";
import type { BusySetters, StripeStatus } from "./types";

/** Only allow redirect to Stripe-hosted Connect / Account Link URLs. */
export function redirectToStripeConnectUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid Connect URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Invalid Connect URL");
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "connect.stripe.com" && !host.endsWith(".stripe.com")) {
    throw new Error("Connect URL must be a Stripe host");
  }
  // Rebuild from validated host + URL-parser path/query (no open redirect).
  globalThis.location.assign(
    `https://${host}${parsed.pathname}${parsed.search}${parsed.hash}`,
  );
}

export async function postConnectRedirect(
  url: string,
  init: RequestInit,
  setters: BusySetters,
  failLabel: string,
): Promise<void> {
  setters.setBusy(true);
  setters.setError(null);
  try {
    const res = await fetch(url, init);
    const body = await res.json();
    if (!res.ok || !body.url) {
      throw new Error(body.error || failLabel);
    }
    redirectToStripeConnectUrl(body.url);
  } catch (err) {
    setters.setError(err instanceof Error ? err.message : String(err));
    setters.setBusy(false);
  }
}

export async function requestDisconnectStripe(
  appId: string,
  stripeLivemode: boolean,
  setters: BusySetters,
  reload: () => Promise<void>,
): Promise<void> {
  const plane = stripeLivemode ? "Live" : "Sandbox";
  if (
    !globalThis.confirm(
      `Disconnect the ${plane} Stripe account from this app?\n\n` +
        `This discards ${plane} onboarding — reconnecting means completing it again. ` +
        `To test on the other plane instead, use the Stripe platform switch, which keeps both.`,
    )
  ) {
    return;
  }
  setters.setBusy(true);
  setters.setError(null);
  try {
    const res = await fetch(`/api/v1/apps/${appId}/billing/stripe`, {
      method: "DELETE",
    });
    if (!res.ok) {
      const body = await res.json();
      throw new Error(body.error || "Disconnect failed");
    }
    await reload();
  } catch (err) {
    setters.setError(err instanceof Error ? err.message : String(err));
  } finally {
    setters.setBusy(false);
  }
}

export async function requestSaveBillingSettings(input: {
  appId: string;
  progressiveBilling: boolean;
  thresholdDisplay: string;
  billingMode: "owner_rollup" | "merchant";
  setters: BusySetters & {
    setSettingsSaved: (v: string | null) => void;
    setStatus: Dispatch<SetStateAction<StripeStatus | null>>;
  };
}): Promise<void> {
  const { setters } = input;
  setters.setBusy(true);
  setters.setError(null);
  setters.setSettingsSaved(null);
  try {
    const softNegativeUsdMicros = parseThresholdMicros(input.thresholdDisplay);
    const payload: Record<string, unknown> = {
      progressiveBilling: input.progressiveBilling,
      softNegativeUsdMicros,
      billingMode: input.billingMode,
    };
    const res = await fetch(`/api/v1/apps/${input.appId}/billing/stripe`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await res.json();
    if (!res.ok) {
      const gaps =
        Array.isArray(body.supplierGaps) && body.supplierGaps.length > 0
          ? ` Missing: ${body.supplierGaps.join(", ")}.`
          : "";
      throw new Error(`${body.error || "Failed to save billing settings"}${gaps}`);
    }
    setters.setStatus((prev) => (prev ? { ...prev, ...body } : body));
    setters.setSettingsSaved("Saved");
  } catch (err) {
    setters.setError(err instanceof Error ? err.message : String(err));
  } finally {
    setters.setBusy(false);
  }
}

export async function requestSetStripeLivemode(input: {
  appId: string;
  stripeLivemode: boolean;
  setters: BusySetters & {
    setStatus: Dispatch<SetStateAction<StripeStatus | null>>;
  };
}): Promise<void> {
  const { setters } = input;
  setters.setBusy(true);
  setters.setError(null);
  try {
    const res = await fetch(`/api/v1/apps/${input.appId}/billing/stripe`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stripeLivemode: input.stripeLivemode }),
    });
    const body = await res.json();
    if (!res.ok) {
      throw new Error(body.error || "Failed to switch Stripe platform");
    }
    setters.setStatus((prev) => (prev ? { ...prev, ...body } : body));
  } catch (err) {
    setters.setError(err instanceof Error ? err.message : String(err));
  } finally {
    setters.setBusy(false);
  }
}
