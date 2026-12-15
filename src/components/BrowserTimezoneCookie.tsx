"use client";

import { useEffect } from "react";

/**
 * Writes the browser's IANA timezone to a cookie so server-rendered usage views
 * (dashboard API, identity pages) can bucket days in the viewer's timezone.
 *
 * Rendered before `children` in `Providers` so the effect runs ahead of the
 * dashboard's first fetch. The login page uses the same providers, so new
 * sign-ins already have the cookie.
 */
export const BROWSER_TIMEZONE_COOKIE = "pmth_browser_tz";

const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

function setBrowserTimezoneCookie(): void {
  if (typeof document === "undefined") return;
  if (document.cookie.includes(`${BROWSER_TIMEZONE_COOKIE}=`)) return;
  try {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!timeZone) return;
    document.cookie = `${BROWSER_TIMEZONE_COOKIE}=${encodeURIComponent(timeZone)}; Path=/; SameSite=Lax; Max-Age=${ONE_YEAR_SECONDS}`;
  } catch {
    // Intl unavailable or resolvedOptions threw — leave the cookie unset; the
    // server falls back to UTC.
  }
}

export function BrowserTimezoneCookie() {
  useEffect(() => {
    setBrowserTimezoneCookie();
  }, []);
  return null;
}