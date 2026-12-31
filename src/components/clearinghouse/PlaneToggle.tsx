import Link from "next/link";

import { PLANE_LABEL, PLANES, type Plane } from "@/lib/clearinghouse/management/plane";

type PlaneToggleProps = Readonly<{
  current: Plane;
  /** The planes the app has a tenant on; the other is shown but cannot be opened. */
  available: readonly Plane[];
  hrefFor: (plane: Plane) => string;
}>;

const BASE = "px-3 py-1 font-mono text-[11px] uppercase tracking-wide";

/** Changes the plane the view is on, never the app's own plane (docs/design-management-ui.md §4.3). */
export default function PlaneToggle({ current, available, hrefFor }: PlaneToggleProps) {
  return (
    <nav aria-label="Plane" className="inline-flex overflow-hidden rounded border border-white/[0.08]">
      {PLANES.map((plane) => {
        if (plane === current) {
          return (
            <span key={plane} aria-current="page" className={`${BASE} bg-white/[0.08] text-zinc-100`}>
              {PLANE_LABEL[plane]}
            </span>
          );
        }
        if (!available.includes(plane)) {
          return (
            <span key={plane} title="The app has no tenant on this plane" className={`${BASE} text-zinc-600`}>
              {PLANE_LABEL[plane]}
            </span>
          );
        }
        return (
          <Link key={plane} href={hrefFor(plane)} className={`${BASE} text-zinc-400 transition-colors hover:text-zinc-200`}>
            {PLANE_LABEL[plane]}
          </Link>
        );
      })}
    </nav>
  );
}
