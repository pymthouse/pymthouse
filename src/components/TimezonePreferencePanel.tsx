"use client";

import { useEffect, useMemo, useState } from "react";

/**
 * Timezone preference panel on the Account page.
 *
 * The first option is "Browser default" (saves null); the rest are UTC and the
 * IANA zones grouped by region. The saved value is always included, even if the
 * browser's list lacks that name. Saves through PATCH /api/v1/me/account.
 */
export function TimezonePreferencePanel({
  savedTimeZone,
}: Readonly<{
  /** Canonical IANA name saved on the user row, or null for "browser default". */
  savedTimeZone: string | null;
}>) {
  const browserTimeZone = useMemo(() => {
    if (typeof Intl === "undefined") return null;
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
    } catch {
      return null;
    }
  }, []);

  const [selected, setSelected] = useState<string>(savedTimeZone ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);

  // Keep the selection in sync when the server renders a new saved value.
  useEffect(() => {
    setSelected(savedTimeZone ?? "");
  }, [savedTimeZone]);

  const zones = useMemo(() => {
    const list =
      typeof Intl !== "undefined" && typeof Intl.supportedValuesOf === "function"
        ? Intl.supportedValuesOf("timeZone")
        : [];
    const withUtc = list.includes("UTC") ? list : ["UTC", ...list];
    const byRegion = new Map<string, string[]>();
    for (const zone of withUtc) {
      const slash = zone.indexOf("/");
      const region = slash === -1 ? "Etc" : zone.slice(0, slash);
      const bucket = byRegion.get(region) ?? [];
      bucket.push(zone);
      byRegion.set(region, bucket);
    }
    return [...byRegion.entries()]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([region, zonesInRegion]) => ({
        region,
        zones: zonesInRegion.toSorted((a, b) => a.localeCompare(b)),
      }));
  }, []);

  const options = useMemo(() => {
    const saved = savedTimeZone?.trim();
    const known = new Set<string>();
    for (const group of zones) {
      for (const zone of group.zones) known.add(zone);
    }
    // Always offer the saved value, even if the browser's ICU list lacks it.
    if (saved && !known.has(saved)) {
      const slash = saved.indexOf("/");
      const region = slash === -1 ? "Etc" : saved.slice(0, slash);
      const existing = zones.find((g) => g.region === region);
      if (existing) {
        existing.zones = [...existing.zones, saved].sort((a, b) => a.localeCompare(b));
      } else {
        zones.push({ region, zones: [saved] });
        zones.sort((a, b) => a.region.localeCompare(b.region));
      }
    }
    return zones;
  }, [zones, savedTimeZone]);

  const browserLabel = browserTimeZone
    ? `Browser default (${browserTimeZone})`
    : "Browser default";

  async function save(next: string) {
    setBusy(true);
    setError(null);
    setSavedMessage(null);
    try {
      const response = await fetch("/api/v1/me/account", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timezone: next === "" ? null : next }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Save failed (${response.status})`);
      }
      setSavedMessage("Saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-md border border-zinc-800 bg-zinc-900/40 px-4 py-3.5">
      <h2 className="text-sm font-medium text-zinc-100">Timezone</h2>
      <p className="mt-1 text-sm text-zinc-500">
        Usage days roll over at midnight in this timezone. Billing cycles stay UTC.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <select
          value={selected}
          disabled={busy}
          onChange={(event) => {
            const next = event.target.value;
            setSelected(next);
            void save(next);
          }}
          className="h-[30px] rounded-lg border border-zinc-700 bg-zinc-900 px-2 text-xs text-zinc-200 focus:border-emerald-500/60 focus:outline-none disabled:opacity-60"
        >
          <option value="">{browserLabel}</option>
          {options.map((group) => (
            <optgroup key={group.region} label={group.region}>
              {group.zones.map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        {savedMessage ? <span className="text-xs text-emerald-400">{savedMessage}</span> : null}
        {error ? <span className="text-xs text-red-400">{error}</span> : null}
      </div>
    </section>
  );
}