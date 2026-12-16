import { useCallback, useState } from "react";
import type { BillingSettingsPatch } from "./billing-settings-form";
import {
  disconnectStripe,
  fetchStripeStatus,
  saveBillingSettings,
} from "./requests";
import { createSerialQueue } from "./serial-queue";
import type { StripeStatus } from "./types";

export type SaveSettings = (patch: BillingSettingsPatch) => Promise<StripeStatus>;

/** The app's payment status, and every request that can change it, in order. */
export function useStripeStatus(appId: string) {
  const [enqueue] = useState(createSerialQueue);
  const [status, setStatus] = useState<StripeStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      enqueue(async () => {
        setLoadError(null);
        try {
          setStatus(await fetchStripeStatus(appId));
        } catch (err) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      }),
    [appId, enqueue],
  );

  const save: SaveSettings = useCallback(
    (patch) =>
      enqueue(async () => {
        const next = await saveBillingSettings(appId, patch);
        setStatus(next);
        return next;
      }),
    [appId, enqueue],
  );

  const disconnect = useCallback(async () => {
    await enqueue(() => disconnectStripe(appId));
    await load();
  }, [appId, enqueue, load]);

  return { status, loadError, load, save, disconnect };
}
