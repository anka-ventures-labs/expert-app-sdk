import { APP_PANEL_GLYPHS } from "./app-panel-glyphs.js";

/**
 * The one glyph vocabulary for every app-declared surface (owner, 2026-12-11).
 *
 * The canonical names are the curated Phosphor set `APP_PANEL_GLYPHS`. Route
 * icons in approved registrations predate it and use legacy (Tabler-style)
 * names such as `hearts`, `book-2` and `clock-search`; the Desktop and iOS
 * renderers have each carried the same alias table to project them
 * (atum-app `apps/desktop/src/lib/atum-app-surface-icons.ts` `APP_SURFACE_ALIASES`,
 * atum-mobile-client `ios/App/Chat/Views/AppPanelPages.swift` `AppPanelGlyph.aliases`).
 * This is that table, promoted to the platform contract: reviewed, versioned,
 * platform-level, and never per app. A new legacy name needs a new version of
 * this table (and `spec/bot-api/v1.5/glyph-vocabulary.json`), not an app branch.
 */
export const APP_GLYPH_VOCABULARY_VERSION = "atum.app-glyphs/1" as const;

export type AppGlyph = (typeof APP_PANEL_GLYPHS)[number];

/** Legacy registration name -> curated Phosphor name. A curated name always passes through unchanged. */
export const APP_GLYPH_ALIASES: Readonly<Record<string, AppGlyph>> = Object.freeze({
  app: "app-window",
  book: "book",
  calendar: "calendar-blank",
  camera: "image",
  chat: "chat-circle",
  checklist: "list-checks",
  file: "file-text",
  folder: "folder-simple",
  home: "house",
  library: "folder-simple",
  profile: "user",
  search: "magnifying-glass",
  settings: "gear",
  shop: "package",
  sparkles: "sparkle",
  starmap: "graph",
  tool: "wrench",
  wallet: "credit-card",
  message: "chat-circle",
  "book-2": "book-open-text",
  hearts: "heart",
  "clock-search": "clock",
  coin: "coins",
  report: "chart-line-up",
});

/**
 * Curated glyphs the iOS binary leaves out for App Review
 * (atum-mobile-client `ios/Vendor/AtumKitIcons/phosphor-map.json` `exclude`).
 * iOS renders an excluded glyph as `app-window`, so a new declaration must not
 * use one and the Shell never fills one into a chip.
 */
export const APP_GLYPH_APP_REVIEW_EXCLUDED: readonly AppGlyph[] = Object.freeze(["gift"]);

const curated: ReadonlySet<string> = new Set(APP_PANEL_GLYPHS);
const excluded: ReadonlySet<string> = new Set(APP_GLYPH_APP_REVIEW_EXCLUDED);

/**
 * Resolves a declared glyph name to its curated name exactly as the clients do
 * (curated name, then alias), or `null` where a client would fall back to
 * `app-window`. Matching is case-insensitive and trims whitespace, as on iOS.
 */
export function resolveAppGlyph(name: string): AppGlyph | null {
  const normalized = name.trim().toLowerCase();
  if (curated.has(normalized)) return normalized as AppGlyph;
  return Object.hasOwn(APP_GLYPH_ALIASES, normalized) ? APP_GLYPH_ALIASES[normalized]! : null;
}

/**
 * Why a newly declared glyph is not acceptable, or `null` when it is: it must
 * resolve in the shared vocabulary and must not be App-Review-excluded.
 */
export function appGlyphIssue(name: string): "unknown_glyph" | "app_review_excluded" | null {
  const resolved = resolveAppGlyph(name);
  if (!resolved) return "unknown_glyph";
  return excluded.has(resolved) ? "app_review_excluded" : null;
}

/** The glyph a chip may inherit from a declaration: resolved and not App-Review-excluded, else `null`. */
export function chipFillGlyph(name: string): AppGlyph | null {
  const resolved = resolveAppGlyph(name);
  return resolved && !excluded.has(resolved) ? resolved : null;
}
