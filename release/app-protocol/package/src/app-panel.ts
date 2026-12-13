import { z } from "zod";
import { AppRouteIdSchema } from "./app-launch-wire.js";
import { APP_PANEL_GLYPHS } from "./app-panel-glyphs.js";
import type { AppRouteDescriptor } from "./app-surface.js";

export const APP_PANEL_PROFILE = "atum.app-panel/1" as const;
export const APP_PANEL_NEGOTIATION_HEADER = "Atum-App-Panel-Profile" as const;

const tag = z.string().min(1).refine(value => [...value].length <= 10
  && !/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(value),
"tag requires 1–10 scalars without emoji");

export const AppPanelSchema = z.object({
  profile: z.literal(APP_PANEL_PROFILE),
  default_page: AppRouteIdSchema.optional(),
  pages: z.array(z.object({
    route_id: AppRouteIdSchema,
    glyph: z.enum(APP_PANEL_GLYPHS),
    tag: z.object({ vi: tag, en: tag }).strict().optional(),
  }).strict()).min(1).max(12),
}).strict().superRefine((panel, context) => {
  const ids = panel.pages.map(page => page.route_id);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: "custom", path: ["pages"], message: "duplicate page" });
  }
  if (panel.default_page !== undefined && !ids.includes(panel.default_page)) {
    context.addIssue({ code: "custom", path: ["default_page"], message: "default must be a page" });
  }
});

export type AppPanel = z.infer<typeof AppPanelSchema>;

/** Producer validation against the same version-bound routes the platform emits. */
export function appPanelSchemaForRoutes(routes: readonly AppRouteDescriptor[], openRouteId?: string | null) {
  return AppPanelSchema.superRefine((panel, context) => {
    for (const [index, page] of panel.pages.entries()) {
      if (!routes.some(route => route.id === page.route_id && route.placements.includes("menu"))) {
        context.addIssue({ code: "custom", path: ["pages", index, "route_id"], message: "page requires a menu route" });
      }
    }
    if (panel.default_page !== undefined && panel.default_page === openRouteId) {
      context.addIssue({ code: "custom", path: ["default_page"], message: "default cannot be the chat open route" });
    }
  });
}
