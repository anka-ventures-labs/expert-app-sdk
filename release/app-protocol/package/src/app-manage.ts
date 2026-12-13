import { z } from "zod";
import { AppRouteIdSchema } from "./app-launch-wire.js";
import type { AppRouteDescriptor } from "./app-surface.js";

export const APP_MANAGE_PROFILE = "atum.app-manage/1" as const;
export const APP_MANAGE_NEGOTIATION_HEADER = "Atum-App-Manage-Profile" as const;

export const AppManageSchema = z.object({
  profile: z.literal(APP_MANAGE_PROFILE),
  account_route_id: AppRouteIdSchema.optional(),
  settings_route_id: AppRouteIdSchema.optional(),
}).strict().superRefine((manage, context) => {
  if (manage.account_route_id === undefined && manage.settings_route_id === undefined) {
    context.addIssue({ code: "custom", message: "at least one management route is required" });
  }
  if (manage.account_route_id !== undefined && manage.account_route_id === manage.settings_route_id) {
    context.addIssue({ code: "custom", path: ["settings_route_id"], message: "management routes must differ" });
  }
});

export type AppManage = z.infer<typeof AppManageSchema>;

/** Producer validation against the same version-bound routes the platform emits. */
export function appManageSchemaForRoutes(routes: readonly AppRouteDescriptor[], openRouteId?: string | null) {
  return AppManageSchema.superRefine((manage, context) => {
    for (const [field, routeId] of [
      ["account_route_id", manage.account_route_id],
      ["settings_route_id", manage.settings_route_id],
    ] as const) {
      if (routeId === undefined) continue;
      const route = routes.find(candidate => candidate.id === routeId && candidate.placements.includes("menu"));
      if (!route) {
        context.addIssue({ code: "custom", path: [field], message: "management role requires a menu route" });
        continue;
      }
      if (route.session !== "required") {
        context.addIssue({ code: "custom", path: [field], message: "management role requires a session-required route" });
      }
      if (openRouteId !== undefined && openRouteId !== null && routeId === openRouteId) {
        context.addIssue({ code: "custom", path: [field], message: "management role cannot be the chat open route" });
      }
    }
  });
}
