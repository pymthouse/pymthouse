import { useCallback, useEffect, useState } from "react";

/** Returned by an action that sends the browser elsewhere, so its button stays off. */
export const LEAVING_PAGE = "leaving-page";

type CardAction = () => Promise<void | typeof LEAVING_PAGE>;

/** Busy and error state for one card, so a failure shows where it happened. */
export function useCardAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Coming back with the browser's Back button can restore this page as it was
  // left, with the button still off.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setBusy(false);
    };
    globalThis.addEventListener("pageshow", onPageShow);
    return () => globalThis.removeEventListener("pageshow", onPageShow);
  }, []);

  /** Runs the action; answers whether it succeeded. */
  const run = useCallback(async (action: CardAction): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const outcome = await action();
      if (outcome !== LEAVING_PAGE) setBusy(false);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
      return false;
    }
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return { busy, error, run, clearError };
}
