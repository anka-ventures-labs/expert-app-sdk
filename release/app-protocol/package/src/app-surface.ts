import { z } from "zod";
import { appGlyphIssue } from "./app-glyphs.js";
import { AppRouteIdSchema } from "./app-launch-wire.js";
import { AppStarterChipSchema, AppStarterChipsSchema, BotApiChipIdSchema } from "./bot-api-chips.js";
import { utf16Max } from "./utf16.js";

/**
 * Absolute app-local path: no scheme, no host, no query, no fragment, no dot
 * segments, and no percent-escapes at all. Escapes are refused rather than
 * decoded so `%2e%2e`, `%2f`, `%5c`, `%3f`, and `%23` can never smuggle a
 * traversal, separator, query, or fragment past the literal checks.
 */
export const AppLocalPathSchema = z.string().min(1).check(utf16Max(512))
  .regex(/^\/(?:[A-Za-z0-9._~!$&'()*+,;=:@-]+(?:\/[A-Za-z0-9._~!$&'()*+,;=:@-]+)*\/?)?$/u)
  .refine((value) => !value.split("/").some((segment) => segment === "." || segment === ".."), "dot segments are forbidden")
  .refine((value) => {
    const resolved = new URL(value, "https://sentinel.invalid");
    return resolved.origin === "https://sentinel.invalid" && resolved.pathname === value && resolved.search === "" && resolved.hash === "";
  }, "path must survive URL resolution unchanged");

export const AppIconNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u);
export const AppRoutePlacementSchema = z.enum(["menu", "composer"]);
export const AppRouteSessionSchema = z.enum(["required", "none"]);

/** Minimal structural route descriptor consumed by `appPanelSchemaForRoutes` and `appManageSchemaForRoutes`. */
export interface AppRouteDescriptor {
  readonly id: string;
  readonly placements: readonly ("menu" | "composer")[];
  readonly session: "required" | "none";
}

/**
 * Mirror of the iOS client's commerce classifier (`LinkPolicy.commerceRouteIDs`
 * and `LinkPolicy.isCommerceRoute`). Shared across the public contract and the
 * platform registration validator so both enforce one deny-list.
 */
export const IOS_COMMERCE_ROUTE_IDS: ReadonlySet<string> = new Set([
  "top-up", "topup", "purchase", "purchases", "buy", "pricing", "plans", "upgrade",
  "checkout", "billing", "payment", "payments", "subscribe", "subscription", "wallet",
]);

/**
 * Whether a route id, or one URL path segment, is commerce to the iOS client:
 * compared lowercased with `_` read as `-` (`top_up` and `TOP_UP` are `top-up`).
 */
export function isIosCommerceRoute(idOrSegment: string): boolean {
  return IOS_COMMERCE_ROUTE_IDS.has(idOrSegment.toLowerCase().replaceAll("_", "-"));
}

/** A path with any iOS-commerce segment, as `LinkPolicy.isCommercePath` splits it. */
export function hasIosCommerceSegment(path: string): boolean {
  return path.split("/").some(segment => segment !== "" && isIosCommerceRoute(segment));
}

/**
 * The iOS decoder's `singleLine` refuses Unicode general category Cc:
 * U+0000-U+001F and U+007F-U+009F. The shared chip label schema refuses C0 and
 * DEL, so reviewed chip labels also refuse the C1 block here.
 */
const noC1Control = (value: string) => !/[\u0080-\u009f]/u.test(value);

export const AppSurfaceRouteItemSchema = z.object({
  id: AppRouteIdSchema,
  label_vi: z.string().min(1).max(120),
  label_en: z.string().min(1).max(120),
  icon: AppIconNameSchema,
  path: AppLocalPathSchema,
  /**
   * The commerce-free variant iOS projects in place of this item for reviewed
   * readers. Label, icon and placement come from this item. Optional with no
   * parser default, so existing approved digests stay exact.
   */
  ios_route: z.object({
    id: AppRouteIdSchema,
    path: AppLocalPathSchema,
  }).strict().optional(),
}).strict();

export type AppSurfaceRouteItem = z.infer<typeof AppSurfaceRouteItemSchema>;

/** Same single-line, length-bounded copy the Bot API chip label requires, and no C1 controls. */
export const AppChipLabelsSchema = z.record(
  BotApiChipIdSchema,
  AppStarterChipSchema.shape.label.refine(
    label => noC1Control(label.vi) && noC1Control(label.en),
    "chip labels must not contain control characters",
  ),
).refine(value => Object.keys(value).length <= 32, "at most 32 chip labels");

export const AppSurfaceManageDeclarationSchema = z.object({
  account_route_id: AppRouteIdSchema.optional(),
  settings_route_id: AppRouteIdSchema.optional(),
}).strict().refine(
  value => value.account_route_id !== undefined || value.settings_route_id !== undefined,
  "manage must declare at least one route",
);

/**
 * Public, app-proposed surface fields (deliberately excluding `web_origin`, which
 * is platform-owned and operator-reviewed).
 */
export const AppSurfaceDeclarationShape = {
  panel_menu: z.array(AppSurfaceRouteItemSchema).max(32),
  composer_actions: z.array(AppSurfaceRouteItemSchema).max(32),
  chat_chips: z.boolean().optional(),
  ios_non_commerce_route_ids: z.array(AppRouteIdSchema).max(32).optional(),
  starter_chips: AppStarterChipsSchema.optional(),
  chip_labels: AppChipLabelsSchema.optional(),
  chip_label_instance_routes: z.record(BotApiChipIdSchema, AppRouteIdSchema).optional(),
  manage: AppSurfaceManageDeclarationSchema.optional(),
} as const;

const AppSurfaceDeclarationBaseSchema = z.object(AppSurfaceDeclarationShape).strict();
export type AppSurfaceDeclaration = z.infer<typeof AppSurfaceDeclarationBaseSchema>;

function validateIosRouteVariants(
  surface: { panel_menu: AppSurfaceRouteItem[]; composer_actions: AppSurfaceRouteItem[] },
  ctx: z.RefinementCtx,
  pathPrefix: readonly (string | number)[],
): Map<string, { parentId: string; path: string }> {
  const parentIds = new Set([...surface.panel_menu, ...surface.composer_actions].map(item => item.id));
  const variants = new Map<string, { parentId: string; path: string }>();
  const variantByParent = new Map<string, AppSurfaceRouteItem["ios_route"] | null>();
  for (const [placement, items] of [["panel_menu", surface.panel_menu], ["composer_actions", surface.composer_actions]] as const) {
    items.forEach((item, index) => {
      const path = [...pathPrefix, placement, index, "ios_route"];
      const variant = item.ios_route ?? null;
      if (variantByParent.has(item.id)) {
        const other = variantByParent.get(item.id) ?? null;
        if (other?.id !== variant?.id || other?.path !== variant?.path) {
          ctx.addIssue({ code: "custom", path, message: "a route declared in menu and composer must declare the same ios_route" });
        }
        return;
      }
      variantByParent.set(item.id, variant);
      if (!variant) return;
      if (parentIds.has(variant.id) || variants.has(variant.id)) {
        ctx.addIssue({ code: "custom", path: [...path, "id"], message: "ios_route id must be unique across surface route ids" });
      }
      variants.set(variant.id, { parentId: item.id, path: variant.path });
    });
  }
  return variants;
}

/** Lowercased (iOS compares lowercased paths) and without an insignificant trailing slash. */
function reviewedPathKey(path: string): string {
  const lower = path.toLowerCase();
  return lower.length > 1 && lower.endsWith("/") ? lower.slice(0, -1) : lower;
}

/** Equal, or one is a segment-prefix of the other; the root collides with everything. */
function pathsOverlap(a: string, b: string): boolean {
  return a === b || a === "/" || b === "/" || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function validateIosReviewedRoutes(
  surface: { panel_menu: AppSurfaceRouteItem[]; composer_actions: AppSurfaceRouteItem[]; ios_non_commerce_route_ids?: string[] | undefined },
  variants: ReadonlyMap<string, { parentId: string; path: string }>,
  ctx: z.RefinementCtx,
  pathPrefix: readonly (string | number)[],
): void {
  const listed = new Set(surface.ios_non_commerce_route_ids ?? []);
  const parents = new Map<string, AppSurfaceRouteItem>();
  for (const item of [...surface.panel_menu, ...surface.composer_actions]) if (!parents.has(item.id)) parents.set(item.id, item);
  const reviewed = new Map<string, string>();
  const unreviewed = new Map<string, string>();
  for (const [id, item] of parents) {
    if (listed.has(id) && !item.ios_route) reviewed.set(id, item.path);
    else unreviewed.set(id, item.path);
    if (listed.has(id) && item.ios_route) {
      ctx.addIssue({
        code: "custom",
        path: [...pathPrefix, "ios_non_commerce_route_ids"],
        message: `${id} is replaced by its ios_route on iOS and cannot itself be reviewed`,
      });
    }
  }
  for (const [id, variant] of variants) if (listed.has(id)) reviewed.set(id, variant.path);
  for (const [id, path] of reviewed) {
    if (isIosCommerceRoute(id) || hasIosCommerceSegment(path)) {
      ctx.addIssue({
        code: "custom",
        path: [...pathPrefix, "ios_non_commerce_route_ids"],
        message: `reviewed route ${id} must not be an iOS commerce route by id or path`,
      });
    }
    for (const [otherId, otherPath] of unreviewed) {
      if (pathsOverlap(reviewedPathKey(path), reviewedPathKey(otherPath))) {
        ctx.addIssue({
          code: "custom",
          path: [...pathPrefix, "ios_non_commerce_route_ids"],
          message: `reviewed route ${id} (${path}) and unreviewed route ${otherId} (${otherPath}) must not share or nest paths`,
        });
      }
    }
  }
}

/**
 * Shared cross-field surface validation used by both `AppSurfaceDeclarationSchema`
 * (pathPrefix = `[]`) and the platform's `AppRegistrationSchema` (pathPrefix = `["surface"]`).
 */
export function validateAppSurfaceDeclaration(
  surface: AppSurfaceDeclaration,
  ctx: z.RefinementCtx,
  pathPrefix: readonly (string | number)[] = [],
): void {
  const parentRouteIds = new Set([
    ...surface.panel_menu.map(item => item.id),
    ...surface.composer_actions.map(item => item.id),
  ]);
  const variants = validateIosRouteVariants(surface, ctx, pathPrefix);
  const surfaceRouteIds = new Set([...parentRouteIds, ...variants.keys()]);
  for (const [labelId, routeId] of Object.entries(surface.chip_label_instance_routes ?? {})) {
    if (!Object.hasOwn(surface.chip_labels ?? {}, labelId) || !surfaceRouteIds.has(routeId)) {
      ctx.addIssue({
        code: "custom",
        path: [...pathPrefix, "chip_label_instance_routes", labelId],
        message: "instance labels require a declared chip label and route",
      });
    }
  }
  const iosListed = new Set(surface.ios_non_commerce_route_ids ?? []);
  for (const [variantId, { parentId }] of variants) {
    if (!iosListed.has(variantId)) {
      ctx.addIssue({
        code: "custom",
        path: [...pathPrefix, "ios_non_commerce_route_ids"],
        message: `ios_route ${variantId} of ${parentId} must be listed in ios_non_commerce_route_ids`,
      });
    }
  }
  if (surface.ios_non_commerce_route_ids) {
    if (new Set(surface.ios_non_commerce_route_ids).size !== surface.ios_non_commerce_route_ids.length) {
      ctx.addIssue({
        code: "custom",
        path: [...pathPrefix, "ios_non_commerce_route_ids"],
        message: "ios_non_commerce_route_ids must be unique",
      });
    }
    surface.ios_non_commerce_route_ids.forEach((routeId, index) => {
      if (!surfaceRouteIds.has(routeId)) {
        ctx.addIssue({
          code: "custom",
          path: [...pathPrefix, "ios_non_commerce_route_ids", index],
          message: "ios_non_commerce_route_ids must reference declared surface routes",
        });
      }
    });
    validateIosReviewedRoutes(surface, variants, ctx, pathPrefix);
  }
  if (surface.starter_chips) {
    const iosReviewed = new Set(surface.ios_non_commerce_route_ids ?? []);
    surface.starter_chips.forEach((chip, index) => {
      if (chip.action.kind === "route") {
        if (!surfaceRouteIds.has(chip.action.route_id)) {
          ctx.addIssue({
            code: "custom",
            path: [...pathPrefix, "starter_chips", index, "action", "route_id"],
            message: "starter chip route_id must be declared on the surface",
          });
        } else if (!iosReviewed.has(chip.action.route_id)) {
          ctx.addIssue({
            code: "custom",
            path: [...pathPrefix, "starter_chips", index, "action", "route_id"],
            message: "starter chip route_id must be reviewed in surface.ios_non_commerce_route_ids",
          });
        }
      }
    });
  }
  if (surface.manage) {
    const panelMenuIds = new Set(surface.panel_menu.map(item => item.id));
    const { account_route_id, settings_route_id } = surface.manage;
    if (account_route_id !== undefined && settings_route_id !== undefined && account_route_id === settings_route_id) {
      ctx.addIssue({
        code: "custom",
        path: [...pathPrefix, "manage", "settings_route_id"],
        message: "surface.manage route ids must differ",
      });
    }
    for (const [role, routeId] of [
      ["account_route_id", account_route_id],
      ["settings_route_id", settings_route_id],
    ] as const) {
      if (routeId === undefined) continue;
      if (!panelMenuIds.has(routeId)) {
        ctx.addIssue({
          code: "custom",
          path: [...pathPrefix, "manage", role],
          message: "surface.manage route must reference a panel_menu route",
        });
      }
      if (isIosCommerceRoute(routeId)) {
        ctx.addIssue({
          code: "custom",
          path: [...pathPrefix, "manage", role],
          message: "surface.manage route must not be an iOS commerce route",
        });
      }
    }
  }
}

export const AppSurfaceDeclarationSchema = AppSurfaceDeclarationBaseSchema.superRefine((surface, ctx) => {
  validateAppSurfaceDeclaration(surface, ctx, []);
});

export interface AppSurfaceGlyphIssue {
  readonly path: string;
  readonly name: string;
  readonly issue: "unknown_glyph" | "app_review_excluded";
}

/**
 * Pure `atum.bot-api/1.5` glyph declaration check: every route icon and starter
 * chip icon must resolve in the shared glyph vocabulary and must not be
 * App-Review-excluded.
 */
export function appSurfaceGlyphIssues(surface: AppSurfaceDeclaration): AppSurfaceGlyphIssue[] {
  const declared: Array<[string, string]> = [
    ...surface.panel_menu.map(item => [`surface.panel_menu.${item.id}.icon`, item.icon] as [string, string]),
    ...surface.composer_actions.map(item => [`surface.composer_actions.${item.id}.icon`, item.icon] as [string, string]),
    ...(surface.starter_chips ?? []).flatMap(chip =>
      chip.icon ? [[`surface.starter_chips.${chip.id}.icon`, chip.icon] as [string, string]] : []),
  ];
  return declared.flatMap(([path, name]) => {
    const issue = appGlyphIssue(name);
    return issue ? [{ path, name, issue }] : [];
  });
}

/**
 * Project a declared surface into its desktop or iOS-reviewed route descriptors
 * for validating `AppPanelSchema` and `AppManageSchema`.
 */
export function projectAppSurfaceRoutes(
  surface: AppSurfaceDeclaration,
  options: { reviewed?: boolean; sessionRouteIds?: readonly string[] } = {},
): AppRouteDescriptor[] {
  const sessionSet = new Set(options.sessionRouteIds ?? []);
  const reviewedSet = new Set(surface.ios_non_commerce_route_ids ?? []);
  const byId = new Map<string, { placements: ("menu" | "composer")[]; session: "required" | "none" }>();
  const add = (placement: "menu" | "composer", items: readonly AppSurfaceRouteItem[]) => {
    for (const item of items) {
      const id = options.reviewed && item.ios_route ? item.ios_route.id : item.id;
      if (options.reviewed && !reviewedSet.has(id)) continue;
      const existing = byId.get(id);
      if (existing) {
        if (!existing.placements.includes(placement)) existing.placements.push(placement);
      } else {
        byId.set(id, { placements: [placement], session: sessionSet.has(id) ? "required" : "none" });
      }
    }
  };
  add("menu", surface.panel_menu);
  add("composer", surface.composer_actions);
  return [...byId.entries()].map(([id, value]) => ({ id, ...value }));
}
