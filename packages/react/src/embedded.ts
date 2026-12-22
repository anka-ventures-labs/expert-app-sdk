export const DEFAULT_EMBEDDED_SURFACES = Object.freeze([
  "atum_panel",
  "atum_reader",
  "embedded",
] as const);

export const DEFAULT_EMBEDDED_COOKIE_NAMES = Object.freeze([
  "atum_embedded",
  "expert_embedded",
] as const);

export interface DetectEmbeddedSurfaceOptions {
  /** Explicit URL query string (e.g. `"?embedded=1"`). Defaults to `window.location.search` in browsers. */
  readonly search?: string | null | undefined;
  /** Explicit cookie header string. Defaults to `document.cookie` in browsers. */
  readonly cookie?: string | null | undefined;
  /** Server-known session surface (e.g. `"atum_panel"`, `"atum_reader"`, `"web"`). */
  readonly surface?: string | null | undefined;
  /** Query parameter name checked for `"1"` or `"true"`. Defaults to `"embedded"`. */
  readonly queryParam?: string | undefined;
  /** Cookie names checked for `"1"` or `"true"`. Merged with defaults unless `replaceDefaultCookies` is true. */
  readonly cookieNames?: readonly string[] | undefined;
  readonly replaceDefaultCookies?: boolean | undefined;
  /** Surface identifiers considered embedded. Defaults to `DEFAULT_EMBEDDED_SURFACES`. */
  readonly embeddedSurfaces?: readonly string[] | undefined;
}

function isTruthyFlag(value: string | null | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

function readCookie(cookieHeader: string, names: ReadonlySet<string>): boolean {
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!names.has(name)) continue;
    const rawValue = part.slice(eq + 1).trim();
    if (isTruthyFlag(rawValue)) return true;
  }
  return false;
}

/**
 * Detect whether the current UI is rendering inside an embedded host panel
 * (e.g. Atum side panel / reader) using session surface, query string, or cookies.
 * Safe in SSR when explicit `surface`, `search`, or `cookie` values are passed.
 */
export function detectEmbeddedSurface(
  options: DetectEmbeddedSurfaceOptions = {},
): boolean {
  const surfaces = new Set(options.embeddedSurfaces ?? DEFAULT_EMBEDDED_SURFACES);
  if (options.surface && surfaces.has(options.surface.trim())) {
    return true;
  }

  const queryParam = options.queryParam ?? "embedded";
  const search =
    options.search !== undefined
      ? (options.search ?? "")
      : typeof window !== "undefined"
        ? window.location.search
        : "";
  if (search) {
    try {
      const params = new URLSearchParams(search);
      if (isTruthyFlag(params.get(queryParam))) {
        return true;
      }
    } catch {
      // Malformed query string falls through to cookie check.
    }
  }

  const cookieNames = new Set(
    options.replaceDefaultCookies
      ? (options.cookieNames ?? [])
      : [...DEFAULT_EMBEDDED_COOKIE_NAMES, ...(options.cookieNames ?? [])],
  );
  if (cookieNames.size === 0) return false;

  const cookieHeader =
    options.cookie !== undefined
      ? (options.cookie ?? "")
      : typeof document !== "undefined"
        ? document.cookie
        : "";

  return cookieHeader ? readCookie(cookieHeader, cookieNames) : false;
}
