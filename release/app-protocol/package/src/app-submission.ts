import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { z } from "zod";
import { AppAboutSchema } from "./app-about.js";
import {
  APP_LAUNCH_PROFILE,
  APP_LAUNCH_V2_PROFILE,
  AppRouteIdSchema,
  isCanonicalAppLaunchOrigin,
} from "./app-launch-wire.js";
import { AppManageSchema } from "./app-manage.js";
import { AppPanelSchema, appPanelSchemaForRoutes } from "./app-panel.js";
import {
  AppLocalPathSchema,
  AppSurfaceDeclarationSchema,
  appSurfaceGlyphIssues,
  isIosCommerceRoute,
  projectAppSurfaceRoutes,
} from "./app-surface.js";
import {
  LOOK_PACK_LIMITS,
  LookPackSubmissionSchema,
  lookPackCanonicalJson,
  type LookPackSubmission,
} from "./look-pack.js";
import { utf16Max } from "./utf16.js";

export const APP_SUBMISSION_PROFILE = "atum.app-submission/1" as const;
export const APP_CONFORMANCE_REPORT_PROFILE = "atum.app-conformance-report/1" as const;

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const semverSchema = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u);
const utcMillisSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
  .refine((value) => {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
  }, "must be a valid UTC millisecond timestamp");

const declaredOriginSchema = z.string()
  .refine((value) => isCanonicalAppLaunchOrigin(value) && !value.endsWith("/"), "declared_origin must be a canonical HTTPS origin without trailing slash");

const safeRelativePathSchema = z.string().min(1).check(utf16Max(255)).refine((value) => {
  if (value.startsWith("/") || value.includes("\\") || /[\x00-\x1f\x7f]/u.test(value)) return false;
  const segments = value.split("/");
  return segments.every(segment => segment.length > 0 && segment !== "." && segment !== "..");
}, "must be a safe relative POSIX path");

const lookAssetFileSchema = z.string().trim().min(1).check(utf16Max(255)).regex(/^[^/\\\x00-\x1f\x7f]+$/u);

/**
 * App-proposed launch declaration (`profile`, `path`, `session_route_ids` only).
 * Platform-owned fields (`audience`, `embed`, `enabled`, `app_version_id`) are
 * strictly rejected.
 */
export const AppSubmissionLaunchSchema = z.object({
  profile: z.enum([APP_LAUNCH_PROFILE, APP_LAUNCH_V2_PROFILE]),
  path: AppLocalPathSchema,
  session_route_ids: z.array(AppRouteIdSchema).max(64),
}).strict().superRefine((launch, ctx) => {
  if (new Set(launch.session_route_ids).size !== launch.session_route_ids.length) {
    ctx.addIssue({ code: "custom", path: ["session_route_ids"], message: "session_route_ids must be unique" });
  }
});

export const AppSubmissionLookAssetSchema = z.object({
  file: lookAssetFileSchema,
  sha256: sha256HexSchema,
  bytes: z.number().int().positive(),
}).strict();

function collectLookSubmissionFiles(pack: LookPackSubmission): string[] {
  const layers = [
    ...(pack.chat?.background?.light.layers ?? []),
    ...(pack.chat?.background?.dark?.layers ?? []),
    ...(pack.start_card?.band?.layers ?? []),
    ...(pack.panel?.background?.light.layers ?? []),
    ...(pack.panel?.background?.dark?.layers ?? []),
    ...(pack.panel?.chrome?.light.layers ?? []),
    ...(pack.panel?.chrome?.dark?.layers ?? []),
  ];
  return [...new Set(layers.flatMap(layer => "file" in layer.asset ? [layer.asset.file] : []))];
}

export const AppSubmissionLookSchema = z.object({
  submission: LookPackSubmissionSchema,
  assets: z.array(AppSubmissionLookAssetSchema).max(LOOK_PACK_LIMITS.assets),
}).strict().superRefine((look, ctx) => {
  const seen = new Set<string>();
  look.assets.forEach((asset, index) => {
    if (seen.has(asset.file)) {
      ctx.addIssue({ code: "custom", path: ["assets", index, "file"], message: "duplicate look asset file" });
    }
    seen.add(asset.file);
  });
  for (const referenced of collectLookSubmissionFiles(look.submission)) {
    if (!seen.has(referenced)) {
      ctx.addIssue({ code: "custom", path: ["assets"], message: `missing hash entry for look asset ${referenced}` });
    }
  }
});

/**
 * Frozen strict app-proposed submission schema (`atum.app-submission/1`).
 *
 * Strict at every level: every platform-owned key (`appId`, `web_origin`,
 * launch `audience`, `embed`, `connection`, return URIs, lifecycle endpoints,
 * network origins, action capabilities, `verification`, launch policy,
 * eligibility, cohort, roster, `specialist`, `agentSources`, `intake_profile`,
 * transport mode, memory categories, version ids, digests, evidence digests,
 * approval states) fails the parse.
 *
 * `declared_origin` is compare-only against the platform-reviewed `web_origin`
 * and is never adopted as authority.
 */
export const AppSubmissionSchema = z.object({
  profile: z.literal(APP_SUBMISSION_PROFILE),
  declared_origin: declaredOriginSchema,
  surface: AppSurfaceDeclarationSchema,
  about: AppAboutSchema.optional(),
  manage: AppManageSchema.optional(),
  launch: AppSubmissionLaunchSchema.optional(),
  panel: AppPanelSchema.optional(),
  look: AppSubmissionLookSchema.optional(),
}).strict().superRefine((submission, ctx) => {
  const { surface, launch, manage, panel } = submission;
  for (const issue of appSurfaceGlyphIssues(surface)) {
    ctx.addIssue({
      code: "custom",
      path: ["surface"],
      message: `${issue.path} "${issue.name}" is ${issue.issue === "unknown_glyph"
        ? "not in the shared glyph vocabulary" : "excluded from the iOS binary for App Review"}`,
    });
  }

  const allItems = [...surface.panel_menu, ...surface.composer_actions];
  const parentVariant = new Map<string, string>();
  const declaredIds = new Set<string>();
  for (const item of allItems) {
    declaredIds.add(item.id);
    if (item.ios_route) {
      declaredIds.add(item.ios_route.id);
      parentVariant.set(item.id, item.ios_route.id);
    }
  }

  if (launch) {
    launch.session_route_ids.forEach((routeId, index) => {
      if (!declaredIds.has(routeId)) {
        ctx.addIssue({
          code: "custom",
          path: ["launch", "session_route_ids", index],
          message: `launch session route ${routeId} is not declared on the surface`,
        });
      }
    });
  }

  if (manage && surface.manage) {
    if (manage.account_route_id !== surface.manage.account_route_id
      || manage.settings_route_id !== surface.manage.settings_route_id) {
      ctx.addIssue({
        code: "custom",
        path: ["manage"],
        message: "top-level manage must agree with surface.manage when both are present",
      });
    }
  }

  const effectiveManage = manage ?? surface.manage;
  if (effectiveManage) {
    const panelMenuIds = new Set(surface.panel_menu.map(item => item.id));
    const sessionIds = new Set(launch?.session_route_ids ?? []);
    for (const [role, routeId] of [
      ["account_route_id", effectiveManage.account_route_id],
      ["settings_route_id", effectiveManage.settings_route_id],
    ] as const) {
      if (routeId === undefined) continue;
      const rolePath = manage ? ["manage", role] : ["surface", "manage", role];
      if (!panelMenuIds.has(routeId)) {
        ctx.addIssue({ code: "custom", path: rolePath, message: "manage route must reference a panel_menu route" });
      }
      if (isIosCommerceRoute(routeId)) {
        ctx.addIssue({ code: "custom", path: rolePath, message: "manage route must not be an iOS commerce route" });
      }
      if (launch) {
        if (!sessionIds.has(routeId)) {
          ctx.addIssue({ code: "custom", path: rolePath, message: "manage route must be listed in launch.session_route_ids" });
        }
        const variantId = parentVariant.get(routeId);
        if (launch.profile === APP_LAUNCH_V2_PROFILE && variantId !== undefined && !sessionIds.has(variantId)) {
          ctx.addIssue({
            code: "custom",
            path: rolePath,
            message: `v2 launch must include manage route iOS variant ${variantId} in launch.session_route_ids`,
          });
        }
      }
    }
  }

  if (panel) {
    const desktopRoutes = projectAppSurfaceRoutes(surface, {
      reviewed: false,
      ...(launch ? { sessionRouteIds: launch.session_route_ids } : {}),
    });
    const desktopCheck = appPanelSchemaForRoutes(desktopRoutes).safeParse(panel);
    if (!desktopCheck.success) {
      for (const issue of desktopCheck.error.issues) {
        ctx.addIssue({ code: "custom", path: ["panel", ...issue.path], message: issue.message });
      }
    }
    if (surface.ios_non_commerce_route_ids) {
      const reviewedRoutes = projectAppSurfaceRoutes(surface, {
        reviewed: true,
        ...(launch ? { sessionRouteIds: launch.session_route_ids } : {}),
      });
      const reviewedCheck = appPanelSchemaForRoutes(reviewedRoutes).safeParse(panel);
      if (!reviewedCheck.success) {
        for (const issue of reviewedCheck.error.issues) {
          ctx.addIssue({
            code: "custom",
            path: ["panel", ...issue.path],
            message: `reviewed projection: ${issue.message}`,
          });
        }
      }
    }
  }
});

export type AppSubmission = z.infer<typeof AppSubmissionSchema>;
export type AppSubmissionLaunch = z.infer<typeof AppSubmissionLaunchSchema>;
export type AppSubmissionLook = z.infer<typeof AppSubmissionLookSchema>;

/** Canonical SHA-256 digest of a validated `atum.app-submission/1` document. */
export function appSubmissionDigest(submission: AppSubmission): string {
  const parsed = AppSubmissionSchema.parse(submission);
  return bytesToHex(sha256(new TextEncoder().encode(lookPackCanonicalJson(parsed))));
}

export const AppSubmissionFileHashSchema = z.object({
  path: safeRelativePathSchema,
  sha256: sha256HexSchema,
  bytes: z.number().int().nonnegative(),
}).strict();

export const AppConformanceCheckStatusSchema = z.enum(["pass", "fail", "unavailable", "platform_side"]);

export const AppConformanceCheckResultSchema = z.object({
  id: z.string().regex(/^[SH][1-9][0-9]?$/u),
  status: AppConformanceCheckStatusSchema,
  detail: z.string().min(1).check(utf16Max(512)).optional(),
}).strict();

/**
 * Developer feedback and handoff attachment (`atum.app-conformance-report/1`).
 * Bound to the exact SHA-256 of every submission file, asset, and vector file
 * plus the app repository revision and installed package versions.
 *
 * Never carries `conformance_evidence_digest`: the app's own report is a claim,
 * not platform conformance evidence.
 */
export const AppConformanceReportSchema = z.object({
  profile: z.literal(APP_CONFORMANCE_REPORT_PROFILE),
  generated_at: utcMillisSchema,
  level: z.enum(["L1", "L2"]),
  partial: z.boolean(),
  app_revision: z.object({
    commit: z.string().regex(/^[0-9a-f]{7,64}$/u),
    clean: z.boolean(),
  }).strict(),
  devkit: z.object({
    name: z.string().min(1).check(utf16Max(128)),
    version: semverSchema,
  }).strict(),
  protocol: z.object({
    name: z.literal("@atum-platform/app-protocol"),
    version: semverSchema,
    mode: z.enum(["release", "local-pack", "registry"]),
    integrity: z.string().min(1).check(utf16Max(256)),
    tar_sha256: sha256HexSchema.optional(),
  }).strict(),
  submission_digest: sha256HexSchema,
  files: z.array(AppSubmissionFileHashSchema).min(1).max(128),
  vectors: z.array(AppSubmissionFileHashSchema).min(1).max(64),
  checks: z.array(AppConformanceCheckResultSchema).min(1).max(64),
}).strict().superRefine((report, ctx) => {
  const uniqueCheck = (entries: readonly { path?: string; id?: string }[], field: "files" | "vectors" | "checks", key: "path" | "id") => {
    const seen = new Set<string>();
    entries.forEach((entry, index) => {
      const value = entry[key]!;
      if (seen.has(value)) {
        ctx.addIssue({ code: "custom", path: [field, index, key], message: `duplicate ${field} ${key}: ${value}` });
      }
      seen.add(value);
    });
  };
  uniqueCheck(report.files, "files", "path");
  uniqueCheck(report.vectors, "vectors", "path");
  uniqueCheck(report.checks, "checks", "id");
});

export type AppSubmissionFileHash = z.infer<typeof AppSubmissionFileHashSchema>;
export type AppConformanceCheckStatus = z.infer<typeof AppConformanceCheckStatusSchema>;
export type AppConformanceCheckResult = z.infer<typeof AppConformanceCheckResultSchema>;
export type AppConformanceReport = z.infer<typeof AppConformanceReportSchema>;
