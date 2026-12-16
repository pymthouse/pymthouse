import { useCallback, useState } from "react";
import type { BillingSettingsPatch } from "./billing-settings-form";
import {
  continueStripeSetup,
  disconnectStripe,
  fetchStripeStatus,
  saveBillingSettings,
  startStripeSetup,
} from "./requests";
import { createSerialQueue } from "./serial-queue";
import type { StripeStatus } from "./types";

export type StripeSetupActions = Pick<
  ReturnType<typeof useStripeStatus>,
  "startSetup" | "continueSetup"
>;

export type SaveSettings = (patch: BillingSettingsPatch) => Promise<StripeStatus>;

/** The app's payment status, and every request that can change it, in order. */
export function useStripeStatus(appId: string) {
  const [queue] = useState(createSerialQueue);
  const [pending, setPending] = useState(0);
  const [status, setStatus] = useState<StripeStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const enqueue = useCallback(
    async <T>(task: () => Promise<T>): Promise<T> => {
      setPending((count) => count + 1);
      try {
        return await queue(task);
      } finally {
        setPending((count) => count - 1);
      }
    },
    [queue],
  );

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
        try {
          const next = await saveBillingSettings(appId, patch);
          setStatus(next);
          return next;
        } catch (err) {
          // Saving can refresh details from Stripe before refusing, such as a
          // tax id that turns out to be missing. Show them so it can be fixed.
          await fetchStripeStatus(appId).then(setStatus, () => undefined);
          throw err;
        }
      }),
    [appId, enqueue],
  );

  const disconnect = useCallback(async () => {
    await enqueue(() => disconnectStripe(appId));
    await load();
  }, [appId, enqueue, load]);

  // Setup stores the new account and its mode, so it must not overlap a switch.
  const startSetup = useCallback(
    (stripeLivemode: boolean) =>
      enqueue(() => startStripeSetup(appId, stripeLivemode)),
    [appId, enqueue],
  );
  const continueSetup = useCallback(
    () => enqueue(() => continueStripeSetup(appId)),
    [appId, enqueue],
  );

  return {
    status,
    loadError,
    /** A request is running, so `status` may be about to change. */
    changing: pending > 0,
    load,
    save,
    disconnect,
    startSetup,
    continueSetup,
  };
}
