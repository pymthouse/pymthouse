/**
 * The plane a management view is on (docs/design-management-ui.md §4.3). It is part of the URL, so a
 * table never mixes sandbox and live rows and a link names exactly what it shows. No server imports.
 */
export const PLANES = ["live", "sandbox"] as const;
export type Plane = (typeof PLANES)[number];

export const PLANE_LABEL: Record<Plane, string> = { live: "Live", sandbox: "Sandbox" };

/** The plane a URL segment names, or null for anything else. */
export function parsePlane(segment: string | null | undefined): Plane | null {
  return PLANES.find((plane) => plane === segment) ?? null;
}

export function planeOf(livemode: boolean): Plane {
  return livemode ? "live" : "sandbox";
}

export function isLivemode(plane: Plane): boolean {
  return plane === "live";
}
