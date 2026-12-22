import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { inspectAtumInputs, readSafeAtumFile } from "../inputs.js";
import { diagnoseLookPackSvgDiff } from "../look-svg.js";
import {
  NEEDS_PROTOCOL_020_REASON,
  type ProtocolRouteDescriptor,
  type ResolvedProtocolInfo,
} from "../protocol.js";
import { assembleAppSubmission, detectProjectSubmissionVersion, type AssembledSubmissionResult } from "../submission.js";

export type CheckStatus = "pass" | "fail" | "unavailable" | "platform_side";

export interface CheckResult {
  readonly id: string;
  readonly level: "L1" | "L2";
  readonly status: CheckStatus;
  readonly summary: string;
  readonly details?: unknown;
}

export interface ParsedRouteDecl {
  readonly id: string;
  readonly path: string;
  readonly icon: string;
  readonly requires_session: boolean;
  readonly ios_reviewed: boolean;
  readonly is_ios_reader_variant: boolean;
  readonly placements: readonly string[];
}

export interface ParsedSurfaceDecl {
  readonly declared_origin: string;
  readonly routes: readonly ParsedRouteDecl[];
  readonly rawSurfaceWithoutOrigin: Record<string, unknown>;
}

export interface ParsedLaunchDecl {
  readonly profile: string;
  readonly path: string;
  readonly session_route_ids: readonly string[];
}

export interface ParsedManageDecl {
  readonly accountRouteId: string | null;
  readonly settingsRouteId: string | null;
}

export interface ParsedInventoryRoute {
  readonly id: string;
  readonly path: string | null;
  readonly accountState: string | null;
  readonly placement: string | null;
  readonly requiresSession: boolean;
  readonly isExplicitSessionDisposition: boolean;
}

export interface StaticChecksOutput {
  readonly checks: readonly CheckResult[];
  readonly submissionVersion: 1 | 2;
  readonly endpointProfile: "account_linking" | "chat_only";
  readonly declaredOrigin: string | null;
  readonly lifecyclePath: string | null;
  readonly authorizePath: string | null;
  readonly returnPaths: readonly string[];
  readonly surface: ParsedSurfaceDecl | null;
  readonly launch: ParsedLaunchDecl | null;
  readonly manage: ParsedManageDecl | null;
  readonly inventoryRoutes: readonly ParsedInventoryRoute[];
  readonly assembledSubmission: AssembledSubmissionResult | null;
}

function readJsonFile(
  appDir: string,
  relInsideAtum: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const safe = readSafeAtumFile(appDir, relInsideAtum);
  if (!safe.ok) {
    return { ok: false, error: safe.error };
  }
  try {
    return { ok: true, value: JSON.parse(safe.content) };
  } catch (error) {
    return {
      ok: false,
      error: `Invalid JSON in atum/${relInsideAtum}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function formatZodError(error: { issues?: readonly { path: readonly (string | number)[]; message: string }[]; toString(): string }): string[] {
  if (error.issues && error.issues.length > 0) {
    return error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
  }
  return [error.toString()];
}

function extractRoutesFromSurface(
  surfaceRaw: Record<string, unknown>,
  sessionRouteIds: ReadonlySet<string>,
): { routes: ParsedRouteDecl[]; errors: string[]; glyphInputs: { path: string; icon: string }[] } {
  const errors: string[] = [];
  const glyphInputs: { path: string; icon: string }[] = [];
  const byId = new Map<string, ParsedRouteDecl>();
  const reviewedSet = new Set(
    Array.isArray(surfaceRaw.ios_non_commerce_route_ids)
      ? surfaceRaw.ios_non_commerce_route_ids.filter((v): v is string => typeof v === "string")
      : [],
  );

  const panelMenu = Array.isArray(surfaceRaw.panel_menu) ? surfaceRaw.panel_menu : null;
  const composerActions = Array.isArray(surfaceRaw.composer_actions) ? surfaceRaw.composer_actions : null;

  if (!panelMenu || !composerActions) {
    errors.push("atum/surface.json must declare panel_menu and composer_actions arrays");
    return { routes: [], errors, glyphInputs };
  }

  for (const [placement, list] of [
    ["panel_menu", panelMenu],
    ["composer_actions", composerActions],
  ] as const) {
    const seenInPlacement = new Set<string>();
    list.forEach((raw, idx) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        errors.push(`${placement}[${idx}] must be an object`);
        return;
      }
      const item = raw as Record<string, unknown>;
      const id = typeof item.id === "string" ? item.id : "";
      const path = typeof item.path === "string" ? item.path : "";
      const icon = typeof item.icon === "string" ? item.icon : "";
      if (id) {
        if (seenInPlacement.has(id)) {
          errors.push(`Duplicate route id ${JSON.stringify(id)} in ${placement}`);
        }
        seenInPlacement.add(id);
      }
      if (icon) {
        glyphInputs.push({ path: `${placement}[${idx}].icon`, icon });
      } else {
        errors.push(`${placement}[${idx}].icon is required`);
      }
      if (!path.startsWith("/")) {
        errors.push(`${placement}[${idx}].path must start with "/"`);
      }

      if (id && path.startsWith("/") && icon) {
        const existing = byId.get(id);
        if (existing) {
          if (!existing.placements.includes(placement)) {
            byId.set(id, { ...existing, placements: [...existing.placements, placement] });
          }
        } else {
          byId.set(id, {
            id,
            path,
            icon,
            requires_session: sessionRouteIds.has(id),
            ios_reviewed: reviewedSet.has(id) && !item.ios_route,
            is_ios_reader_variant: false,
            placements: [placement],
          });
        }
      }

      if (item.ios_route && typeof item.ios_route === "object" && !Array.isArray(item.ios_route)) {
        const variant = item.ios_route as Record<string, unknown>;
        const vId = typeof variant.id === "string" ? variant.id : "";
        const vPath = typeof variant.path === "string" ? variant.path : "";
        if (vId && vPath.startsWith("/") && !byId.has(vId)) {
          byId.set(vId, {
            id: vId,
            path: vPath,
            icon,
            requires_session: sessionRouteIds.has(vId),
            ios_reviewed: reviewedSet.has(vId),
            is_ios_reader_variant: true,
            placements: [],
          });
        }
      }
    });
  }

  if (Array.isArray(surfaceRaw.starter_chips)) {
    surfaceRaw.starter_chips.forEach((chip, idx) => {
      if (chip && typeof chip === "object" && typeof (chip as Record<string, unknown>).icon === "string") {
        glyphInputs.push({
          path: `starter_chips[${idx}].icon`,
          icon: (chip as Record<string, unknown>).icon as string,
        });
      }
    });
  }

  return { routes: [...byId.values()], errors, glyphInputs };
}

function checkS1(
  surfaceRaw: unknown,
  sessionRouteIds: ReadonlySet<string>,
  inputViolations: readonly { path: string; detail: string }[],
  protocol: ResolvedProtocolInfo,
): { result: CheckResult; routes: ParsedRouteDecl[] | null } {
  const errors: string[] = [];
  for (const v of inputViolations) {
    errors.push(v.detail);
  }
  if (!surfaceRaw || typeof surfaceRaw !== "object" || Array.isArray(surfaceRaw)) {
    errors.push("atum/surface.json must be a JSON object.");
    return {
      result: { id: "S1", level: "L1", status: "fail", summary: errors[0]!, details: { errors } },
      routes: null,
    };
  }

  const obj = surfaceRaw as Record<string, unknown>;
  const extracted = extractRoutesFromSurface(obj, sessionRouteIds);
  errors.push(...extracted.errors);

  for (const route of extracted.routes) {
    const idCheck = protocol.api.AppRouteIdSchema.safeParse(route.id);
    if (!idCheck.success) {
      errors.push(`Route id ${JSON.stringify(route.id)} failed AppRouteIdSchema`);
    }
  }
  for (const g of extracted.glyphInputs) {
    const issue = protocol.api.appGlyphIssue(g.icon);
    if (issue !== null) {
      errors.push(`${g.path} ${JSON.stringify(g.icon)} rejected: ${issue}`);
    }
  }

  if (errors.length > 0) {
    return {
      result: {
        id: "S1",
        level: "L1",
        status: "fail",
        summary: `Route/glyph/input validation failed (${errors.length} issue(s)).`,
        details: { errors },
      },
      routes: extracted.routes.length > 0 ? extracted.routes : null,
    };
  }

  return {
    result: {
      id: "S1",
      level: "L1",
      status: "pass",
      summary: `Validated ${extracted.routes.length} unique route id(s) and curated glyphs.`,
      details: { route_ids: extracted.routes.map((r) => r.id) },
    },
    routes: extracted.routes,
  };
}

function checkS2(
  surfaceRaw: unknown,
  configuredOrigin: string | undefined,
  protocol: ResolvedProtocolInfo,
): { result: CheckResult; declaredOrigin: string | null } {
  const obj =
    surfaceRaw && typeof surfaceRaw === "object" && !Array.isArray(surfaceRaw)
      ? (surfaceRaw as Record<string, unknown>)
      : null;
  const declaredOrigin = typeof obj?.declared_origin === "string" ? obj.declared_origin : null;

  if (!declaredOrigin) {
    return {
      result: { id: "S2", level: "L1", status: "fail", summary: "atum/surface.json is missing declared_origin." },
      declaredOrigin: null,
    };
  }
  if (!protocol.api.isCanonicalAppLaunchOrigin(declaredOrigin) || declaredOrigin.endsWith("/")) {
    return {
      result: {
        id: "S2",
        level: "L1",
        status: "fail",
        summary: `declared_origin ${JSON.stringify(declaredOrigin)} is not a canonical HTTPS origin without trailing slash.`,
      },
      declaredOrigin,
    };
  }
  if (!configuredOrigin) {
    return {
      result: { id: "S2", level: "L1", status: "fail", summary: "Configured ATUM_APP_ORIGIN is missing." },
      declaredOrigin,
    };
  }
  if (!protocol.api.isCanonicalAppLaunchOrigin(configuredOrigin) || configuredOrigin.endsWith("/")) {
    return {
      result: {
        id: "S2",
        level: "L1",
        status: "fail",
        summary: `Configured ATUM_APP_ORIGIN ${JSON.stringify(configuredOrigin)} is not a canonical HTTPS origin.`,
      },
      declaredOrigin,
    };
  }
  if (configuredOrigin !== declaredOrigin) {
    return {
      result: {
        id: "S2",
        level: "L1",
        status: "fail",
        summary: `Configured ATUM_APP_ORIGIN (${configuredOrigin}) does not match declared_origin (${declaredOrigin}).`,
      },
      declaredOrigin,
    };
  }

  return {
    result: {
      id: "S2",
      level: "L1",
      status: "pass",
      summary: `Configured origin matches canonical declared_origin (${declaredOrigin}).`,
      details: { declared_origin: declaredOrigin },
    },
    declaredOrigin,
  };
}

function checkS3(surfaceWithoutOrigin: Record<string, unknown> | null, protocol: ResolvedProtocolInfo): CheckResult {
  if (!protocol.supportsL2 || !protocol.api.AppSurfaceDeclarationSchema || !protocol.api.appSurfaceGlyphIssues) {
    return { id: "S3", level: "L2", status: "unavailable", summary: `${NEEDS_PROTOCOL_020_REASON} (surface schema)` };
  }
  if (!surfaceWithoutOrigin) {
    return { id: "S3", level: "L2", status: "fail", summary: "Cannot validate surface.json because it could not be loaded." };
  }
  const parsed = protocol.api.AppSurfaceDeclarationSchema.safeParse(surfaceWithoutOrigin);
  if (!parsed.success) {
    const errors = formatZodError(parsed.error);
    return {
      id: "S3",
      level: "L2",
      status: "fail",
      summary: `Surface schema validation failed (${errors.length} issue(s)): ${errors[0]}`,
      details: { errors },
    };
  }
  const glyphIssues = protocol.api.appSurfaceGlyphIssues(parsed.data);
  if (glyphIssues.length > 0) {
    return {
      id: "S3",
      level: "L2",
      status: "fail",
      summary: `Surface glyph check failed (${glyphIssues.length} issue(s)).`,
      details: { glyphIssues },
    };
  }
  return {
    id: "S3",
    level: "L2",
    status: "pass",
    summary: "Surface passes AppSurfaceDeclarationSchema (variants, iOS-reviewed set, commerce, path disjointness, starter chips).",
  };
}

function checkS4(appDir: string, protocol: ResolvedProtocolInfo): CheckResult {
  if (!protocol.supportsL2 || !protocol.api.AppAboutSchema || !protocol.api.AppPublicUrlSchema) {
    return { id: "S4", level: "L2", status: "unavailable", summary: `${NEEDS_PROTOCOL_020_REASON} (about + public URLs)` };
  }
  const loaded = readJsonFile(appDir, "about.json");
  if (!loaded.ok) {
    return { id: "S4", level: "L2", status: "fail", summary: loaded.error };
  }
  const parsed = protocol.api.AppAboutSchema.safeParse(loaded.value);
  if (!parsed.success) {
    const errors = formatZodError(parsed.error);
    return {
      id: "S4",
      level: "L2",
      status: "fail",
      summary: `about.json failed AppAboutSchema: ${errors[0]}`,
      details: { errors },
    };
  }

  // Replay frozen public-urls.json vectors from installed @atum-platform/app-protocol
  const publicUrlVector = protocol.vectorsByName["public-urls.json"]?.data as
    | { accept?: string[]; reject?: { value: string }[] }
    | undefined;
  if (!publicUrlVector || !Array.isArray(publicUrlVector.accept) || !Array.isArray(publicUrlVector.reject)) {
    return { id: "S4", level: "L2", status: "fail", summary: "Missing frozen vectors/public-urls.json in installed protocol package." };
  }
  for (const url of publicUrlVector.accept) {
    if (!protocol.api.AppPublicUrlSchema.safeParse(url).success) {
      return { id: "S4", level: "L2", status: "fail", summary: `Frozen public-urls.json accept vector failed: ${url}` };
    }
  }
  for (const entry of publicUrlVector.reject) {
    if (protocol.api.AppPublicUrlSchema.safeParse(entry.value).success) {
      return { id: "S4", level: "L2", status: "fail", summary: `Frozen public-urls.json reject vector was accepted: ${entry.value}` };
    }
  }

  return {
    id: "S4",
    level: "L2",
    status: "pass",
    summary: `about.json passed AppAboutSchema and replayed ${publicUrlVector.accept.length + publicUrlVector.reject.length} frozen public-URL vectors.`,
  };
}

export type BotTransportMode = "bot_api" | "legacy_turn" | "none";

function checkS5(
  appDir: string,
  surfaceWithoutOrigin: Record<string, unknown> | null,
  launch: ParsedLaunchDecl | null,
  openRouteId: string | null,
  transportMode: BotTransportMode | null,
  protocol: ResolvedProtocolInfo,
): { result: CheckResult; manage: ParsedManageDecl | null } {
  if (
    !protocol.supportsL2 ||
    !protocol.api.AppManageSchema ||
    !protocol.api.appManageSchemaForRoutes ||
    !protocol.api.projectAppSurfaceRoutes ||
    !protocol.api.isIosCommerceRoute
  ) {
    return {
      result: { id: "S5", level: "L2", status: "unavailable", summary: `${NEEDS_PROTOCOL_020_REASON} (manage roles)` },
      manage: null,
    };
  }

  const loaded = readJsonFile(appDir, "manage.json");
  if (!loaded.ok) {
    return { result: { id: "S5", level: "L2", status: "fail", summary: loaded.error }, manage: null };
  }
  const baseParsed = protocol.api.AppManageSchema.safeParse(loaded.value);
  if (!baseParsed.success) {
    const errors = formatZodError(baseParsed.error);
    return {
      result: { id: "S5", level: "L2", status: "fail", summary: `manage.json failed AppManageSchema: ${errors[0]}`, details: { errors } },
      manage: null,
    };
  }
  const manageData = baseParsed.data as { account_route_id?: string; settings_route_id?: string };
  const parsedManage: ParsedManageDecl = {
    accountRouteId: manageData.account_route_id ?? null,
    settingsRouteId: manageData.settings_route_id ?? null,
  };

  if (!surfaceWithoutOrigin || !launch) {
    return {
      result: { id: "S5", level: "L2", status: "fail", summary: "Cannot validate manage.json against surface/launch because surface or launch failed." },
      manage: parsedManage,
    };
  }

  const surfaceCheck = protocol.api.AppSurfaceDeclarationSchema?.safeParse(surfaceWithoutOrigin);
  if (!surfaceCheck || !surfaceCheck.success) {
    return {
      result: { id: "S5", level: "L2", status: "fail", summary: "Cannot project routes for manage.json because surface.json failed schema." },
      manage: parsedManage,
    };
  }

  const errors: string[] = [];
  const desktopRoutes = protocol.api.projectAppSurfaceRoutes(surfaceCheck.data, {
    reviewed: false,
    sessionRouteIds: launch.session_route_ids,
  });
  const desktopCheck = protocol.api.appManageSchemaForRoutes(desktopRoutes, openRouteId).safeParse(loaded.value);
  if (!desktopCheck.success) {
    errors.push(...formatZodError(desktopCheck.error).map((m) => `desktop: ${m}`));
  }

  const surfaceObj = surfaceCheck.data as {
    panel_menu: { id: string; ios_route?: { id: string } }[];
    ios_non_commerce_route_ids?: string[];
  };
  let checkedReviewedProjection = false;
  if (surfaceObj.ios_non_commerce_route_ids) {
    checkedReviewedProjection = true;
    const reviewedRoutes = protocol.api.projectAppSurfaceRoutes(surfaceCheck.data, {
      reviewed: true,
      sessionRouteIds: launch.session_route_ids,
    });
    const reviewedCheck = protocol.api.appManageSchemaForRoutes(reviewedRoutes, openRouteId).safeParse(loaded.value);
    if (!reviewedCheck.success) {
      errors.push(...formatZodError(reviewedCheck.error).map((m) => `reviewed: ${m}`));
    }
  }

  const variantByParent = new Map<string, string>();
  for (const item of surfaceObj.panel_menu) {
    if (item.ios_route) variantByParent.set(item.id, item.ios_route.id);
  }
  const sessionSet = new Set(launch.session_route_ids);
  const hasAnyManageRole = Boolean(manageData.account_route_id || manageData.settings_route_id);

  // Plan §3.5 / §4.3 S5: For a Bot API app, manage roles REQUIRE atum.app-launch/2.
  if (transportMode === "bot_api" && hasAnyManageRole && launch.profile !== "atum.app-launch/2") {
    errors.push(
      `Bot API transport with manage roles requires launch profile atum.app-launch/2 (found ${launch.profile})`,
    );
  }

  for (const [role, routeId] of [
    ["account_route_id", manageData.account_route_id],
    ["settings_route_id", manageData.settings_route_id],
  ] as const) {
    if (!routeId) continue;
    if (protocol.api.isIosCommerceRoute(routeId)) {
      errors.push(`${role} (${routeId}) must not be an iOS commerce route`);
    }
    if (!sessionSet.has(routeId)) {
      errors.push(`${role} (${routeId}) must be listed in launch.session_route_ids`);
    }
    const variantId = variantByParent.get(routeId);
    if ((launch.profile === "atum.app-launch/2" || transportMode === "bot_api") && variantId && !sessionSet.has(variantId)) {
      errors.push(`v2 launch must include ${role} iOS variant ${variantId} in launch.session_route_ids`);
    }
  }

  // Replay frozen app-manage-v1.json vectors
  const manageVec = protocol.vectorsByName["app-manage-v1.json"]?.data as
    | { open_route_id: string; routes: ProtocolRouteDescriptor[]; cases: { name: string; schema_valid: boolean; routes_valid: boolean; value: unknown }[] }
    | undefined;
  if (!manageVec || !Array.isArray(manageVec.cases)) {
    errors.push("Missing frozen vectors/app-manage-v1.json");
  } else {
    for (const c of manageVec.cases) {
      if (protocol.api.AppManageSchema.safeParse(c.value).success !== c.schema_valid) {
        errors.push(`Frozen manage vector schema mismatch: ${c.name}`);
      }
      if (protocol.api.appManageSchemaForRoutes(manageVec.routes, manageVec.open_route_id).safeParse(c.value).success !== c.routes_valid) {
        errors.push(`Frozen manage vector routes mismatch: ${c.name}`);
      }
    }
  }

  if (errors.length > 0) {
    return {
      result: { id: "S5", level: "L2", status: "fail", summary: `manage.json validation failed: ${errors[0]}`, details: { errors } },
      manage: parsedManage,
    };
  }

  const operatorNotes: string[] = [];
  if (!openRouteId) operatorNotes.push("open_route operator-dependent");
  if (!transportMode) operatorNotes.push("transport operator-dependent");
  const noteSuffix = operatorNotes.length > 0 ? ` [${operatorNotes.join("; ")}]` : "";

  return {
    result: {
      id: "S5",
      level: "L2",
      status: "pass",
      summary: `manage.json roles verified against desktop${checkedReviewedProjection ? " & reviewed" : ""} routes, launch (${launch.profile}${transportMode ? `, transport=${transportMode}` : ""}), and ${manageVec!.cases.length} frozen vectors${noteSuffix}.`,
      details: {
        open_route_id: openRouteId,
        transport_mode: transportMode,
        checked_reviewed_projection: checkedReviewedProjection,
        operator_dependent: operatorNotes,
      },
    },
    manage: parsedManage,
  };
}

function checkS6(
  appDir: string,
  assembled: AssembledSubmissionResult | null,
  protocol: ResolvedProtocolInfo,
): CheckResult {
  if (!protocol.supportsL2 || !protocol.api.validateLookPackSubmission || !protocol.api.sanitizeLookPackSvg) {
    return { id: "S6", level: "L2", status: "unavailable", summary: `${NEEDS_PROTOCOL_020_REASON} (look pack)` };
  }

  const errors: string[] = [];

  // Always replay frozen unsafe SVG vectors from look-pack-v1.json (even if optional look pack is omitted).
  const lookVec = protocol.vectorsByName["look-pack-v1.json"]?.data as
    | { svg_unsafe_cases?: { cases?: { name: string; svg: string }[] } }
    | undefined;
  const unsafeCases = lookVec?.svg_unsafe_cases?.cases ?? [];
  if (unsafeCases.length === 0) {
    errors.push("Missing frozen vectors/look-pack-v1.json unsafe SVG cases");
  } else {
    for (const c of unsafeCases) {
      if (protocol.api.sanitizeLookPackSvg(c.svg).success) {
        errors.push(`Frozen unsafe SVG vector was accepted: ${c.name}`);
      }
    }
  }

  const lookSubPath = join(resolve(appDir), "atum", "look", "submission.json");
  if (!existsSync(lookSubPath)) {
    if (errors.length > 0) {
      return {
        id: "S6",
        level: "L2",
        status: "fail",
        summary: `Look pack vector check failed: ${errors[0]}`,
        details: { errors },
      };
    }
    return {
      id: "S6",
      level: "L2",
      status: "pass",
      summary: `No optional look pack declared; replayed ${unsafeCases.length} frozen unsafe SVG vectors.`,
    };
  }

  const loaded = readJsonFile(appDir, "look/submission.json");
  if (!loaded.ok) {
    return { id: "S6", level: "L2", status: "fail", summary: loaded.error };
  }

  const assetsMap: Record<string, { bytes: Uint8Array }> = {};
  for (const asset of assembled?.lookAssets ?? []) {
    assetsMap[asset.file] = { bytes: asset.rawBytes };
    if (asset.file.toLowerCase().endsWith(".svg")) {
      const sanitized = protocol.api.sanitizeLookPackSvg(asset.rawBytes);
      if (!sanitized.success) {
        errors.push(`SVG ${asset.file} rejected by sanitizeLookPackSvg: ${sanitized.detail}`);
      } else if (!Buffer.from(sanitized.bytes).equals(asset.rawBytes)) {
        const diff = diagnoseLookPackSvgDiff(asset.rawBytes, sanitized.bytes);
        errors.push(
          `SVG ${asset.file} is not canonically sanitized (${diff}). Run \`atum-app look sanitize\` to rewrite it canonically.`,
        );
      }
    }
  }

  const validation = protocol.api.validateLookPackSubmission(loaded.value, { assets: assetsMap });
  if (!validation.success) {
    for (const problem of validation.problems) {
      // Rendered worst-pixel sampling requires platform Sharp rasterizer -> reported in S11 as platform_side.
      if (
        problem.reason === "contrast_ground" &&
        problem.detail === "a rendered worst-pixel sample is required"
      ) {
        continue;
      }
      errors.push(`${problem.reason} at ${problem.path || "(root)"}: ${problem.detail ?? "failed"}`);
    }
  }

  if (errors.length > 0) {
    return {
      id: "S6",
      level: "L2",
      status: "fail",
      summary: `Look pack validation failed (${errors.length} issue(s)): ${errors[0]}`,
      details: { errors },
    };
  }

  return {
    id: "S6",
    level: "L2",
    status: "pass",
    summary: `Look pack passed validateLookPackSubmission, idempotent sanitizeLookPackSvg, token contrast >= 4.5:1, and ${unsafeCases.length} unsafe SVG vectors (rendered worst-pixel is platform_side in S11).`,
  };
}

function checkS7(
  appDir: string,
  routes: readonly ParsedRouteDecl[] | null,
  inventoryRoutes: readonly ParsedInventoryRoute[],
  protocol: ResolvedProtocolInfo,
): { result: CheckResult; launch: ParsedLaunchDecl | null } {
  const loaded = readJsonFile(appDir, "launch.json");
  if (!loaded.ok) {
    return { result: { id: "S7", level: "L1", status: "fail", summary: loaded.error }, launch: null };
  }
  const raw = loaded.value;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { result: { id: "S7", level: "L1", status: "fail", summary: "atum/launch.json must be a JSON object." }, launch: null };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  if (protocol.supportsL2 && protocol.api.AppSubmissionLaunchSchema) {
    const schemaCheck = protocol.api.AppSubmissionLaunchSchema.safeParse(raw);
    if (!schemaCheck.success) {
      errors.push(...formatZodError(schemaCheck.error));
    }
  } else {
    if (obj.profile !== "atum.app-launch/1" && obj.profile !== "atum.app-launch/2") {
      errors.push(`Unsupported launch profile ${JSON.stringify(obj.profile)}`);
    }
    if (typeof obj.path !== "string" || !obj.path.startsWith("/")) {
      errors.push('launch.json path must start with "/"');
    }
  }

  const sessionRouteIds = Array.isArray(obj.session_route_ids)
    ? obj.session_route_ids.filter((v): v is string => typeof v === "string")
    : [];
  if (new Set(sessionRouteIds).size !== sessionRouteIds.length) {
    errors.push("launch.json session_route_ids contains duplicates");
  }
  if (sessionRouteIds.length === 0) {
    errors.push("launch.json session_route_ids must list at least one session-required route");
  }

  if (routes) {
    const declaredIds = new Set(routes.map((r) => r.id));
    for (const id of sessionRouteIds) {
      if (!declaredIds.has(id)) {
        errors.push(`launch.json session_route_ids references undeclared route ${JSON.stringify(id)}`);
      }
    }
    const sessionSet = new Set(sessionRouteIds);
    for (const invRoute of inventoryRoutes) {
      if (!invRoute.isExplicitSessionDisposition) {
        errors.push(
          `inventory.md route ${JSON.stringify(invRoute.id)} has unrecognized account/session disposition ${JSON.stringify(invRoute.accountState ?? "")}; specify an explicit session-required or public/guest disposition`,
        );
        continue;
      }
      if (!invRoute.requiresSession) continue;
      if (!declaredIds.has(invRoute.id)) {
        errors.push(
          `inventory.md marks route ${JSON.stringify(invRoute.id)} as session-protected (${invRoute.accountState ?? "session required"}), but surface.json omits it`,
        );
      }
      if (!sessionSet.has(invRoute.id)) {
        errors.push(
          `inventory.md marks route ${JSON.stringify(invRoute.id)} as session-protected (${invRoute.accountState ?? "session required"}), but launch.json session_route_ids omits it`,
        );
      }
    }
  } else {
    errors.push("Cannot verify launch.json against surface.json because surface routes failed to parse");
  }

  const parsed: ParsedLaunchDecl | null =
    typeof obj.profile === "string" && typeof obj.path === "string"
      ? { profile: obj.profile, path: obj.path, session_route_ids: sessionRouteIds }
      : null;

  if (errors.length > 0) {
    return {
      result: { id: "S7", level: "L1", status: "fail", summary: `launch.json validation failed: ${errors[0]}`, details: { errors } },
      launch: parsed,
    };
  }

  return {
    result: {
      id: "S7",
      level: "L1",
      status: "pass",
      summary: `Static consistency: launch.json (${parsed!.profile}, ${parsed!.path}) aligns with surface.json and inventory.md across ${sessionRouteIds.length} declared session route(s) (H1/H3 test those declared routes at runtime; undeclared server routes are not automatically discovered).`,
      details: {
        profile: parsed!.profile,
        path: parsed!.path,
        session_route_ids: sessionRouteIds,
        inventory_session_route_ids: inventoryRoutes.filter((r) => r.requiresSession).map((r) => r.id),
      },
    },
    launch: parsed,
  };
}

interface ParsedMarkdownTable {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

function splitMarkdownRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith("|") && trimmed.endsWith("|")
    ? trimmed.slice(1, -1)
    : trimmed;
  return inner.split("|").map((cell) => cell.trim());
}

function parseMarkdownTables(lines: readonly string[]): ParsedMarkdownTable[] {
  const tables: ParsedMarkdownTable[] = [];
  for (let i = 0; i < lines.length - 1; i += 1) {
    const headerLine = (lines[i] ?? "").trim();
    const sepLine = (lines[i + 1] ?? "").trim();
    if (
      !headerLine.startsWith("|") ||
      !headerLine.endsWith("|") ||
      !/^\|(?:\s*:?-{3,}:?\s*\|)+$/u.test(sepLine)
    ) {
      continue;
    }
    const headers = splitMarkdownRow(headerLine).map((h) => h.toLowerCase());
    const sepCols = splitMarkdownRow(sepLine);
    if (headers.length === 0 || sepCols.length !== headers.length) continue;

    const rows: string[][] = [];
    let j = i + 2;
    while (j < lines.length) {
      const rowLine = (lines[j] ?? "").trim();
      if (!rowLine.startsWith("|") || !rowLine.endsWith("|")) break;
      if (/^\|(?:\s*:?-{3,}:?\s*\|)+$/u.test(rowLine)) break;
      const cells = splitMarkdownRow(rowLine);
      if (cells.length >= headers.length) {
        rows.push(cells);
      }
      j += 1;
    }
    tables.push({ headers, rows });
    i = j - 1;
  }
  return tables;
}

function stripBackticks(value: string): string {
  return value.trim().replace(/^`+|`+$/gu, "").trim();
}

function classifyInventoryAccountState(rawAccountState: string | null): {
  readonly requiresSession: boolean;
  readonly isExplicitSessionDisposition: boolean;
} {
  if (!rawAccountState) {
    return { requiresSession: false, isExplicitSessionDisposition: false };
  }
  const norm = stripBackticks(rawAccountState).toLowerCase().replace(/\s+/gu, " ").trim();
  if (!norm || norm === "-" || norm === "—") {
    return { requiresSession: false, isExplicitSessionDisposition: false };
  }
  const primary = norm.replace(/\([^)]*\)/gu, "").trim();
  if (
    /^(?:guest(?:\s*(?:or|\/)\s*linked)?|public|none|no\s+session|unauthenticated|anonymous|optional(?:\s+session)?|open)$/u.test(
      primary,
    )
  ) {
    return { requiresSession: false, isExplicitSessionDisposition: true };
  }
  if (
    /\b(?:linked\s+session|requires?\s*[- ]?session|session\s*[- ]?required|session\s*[- ]?protected|login\s*[- ]?required|sign\s*[- ]?in\s*[- ]?required|auth(?:entication)?\s*[- ]?required|account\s*[- ]?required|logged\s*[- ]?in|signed\s*[- ]?in|authenticated(?:\s+session)?|protected|linked\s+only|linked\s+account)\b/u.test(
      primary,
    ) ||
    /\b(?:linked\s+session|requires?\s*[- ]?session|session\s*[- ]?required|session\s*[- ]?protected|login\s*[- ]?required|sign\s*[- ]?in\s*[- ]?required|auth(?:entication)?\s*[- ]?required)\b/u.test(
      norm,
    )
  ) {
    return { requiresSession: true, isExplicitSessionDisposition: true };
  }
  return { requiresSession: false, isExplicitSessionDisposition: false };
}

export function parseInventoryRoutes(appDir: string): ParsedInventoryRoute[] {
  const loaded = readSafeAtumFile(appDir, "inventory.md");
  if (!loaded.ok) return [];
  const lines = loaded.content.split(/\r?\n/u);
  const tables = parseMarkdownTables(lines);
  const routeTable = tables.find((t) => {
    const hasRouteCol = t.headers.some((h) => /^route(?:\s+id)?$/u.test(h));
    const hasDispositionCol = t.headers.some((h) =>
      /(?:placement|disposition|required\s+account\s+state)/u.test(h),
    );
    return hasRouteCol && hasDispositionCol;
  });
  if (!routeTable) return [];

  const routeIdCol = routeTable.headers.findIndex((h) => /^route(?:\s+id)?$/u.test(h));
  const pathCol = routeTable.headers.findIndex((h) => /^path$/u.test(h));
  const dispositionCol = routeTable.headers.findIndex((h) =>
    /(?:atum\s+placement|placement|disposition)/u.test(h),
  );
  const accountStateCol = routeTable.headers.findIndex((h) =>
    /(?:required\s+account\s+state|account\s+state|session(?:\s+requirement)?|auth(?:entication)?|protection)/u.test(
      h,
    ),
  );

  const parsed: ParsedInventoryRoute[] = [];
  for (const row of routeTable.rows) {
    const id = stripBackticks(row[routeIdCol] ?? "");
    if (!id) continue;
    const rawPath = pathCol >= 0 ? stripBackticks(row[pathCol] ?? "") : "";
    const rawPlacement = dispositionCol >= 0 ? stripBackticks(row[dispositionCol] ?? "") : "";
    const rawAccountState = accountStateCol >= 0 ? stripBackticks(row[accountStateCol] ?? "") : "";
    const classification = classifyInventoryAccountState(rawAccountState || null);
    parsed.push({
      id,
      path: rawPath || null,
      accountState: rawAccountState || null,
      placement: rawPlacement || null,
      requiresSession: classification.requiresSession,
      isExplicitSessionDisposition: classification.isExplicitSessionDisposition,
    });
  }
  return parsed;
}

function checkS8(appDir: string, routes: readonly ParsedRouteDecl[] | null): CheckResult {
  const loaded = readSafeAtumFile(appDir, "inventory.md");
  if (!loaded.ok) {
    return { id: "S8", level: "L1", status: "fail", summary: loaded.error };
  }
  const lines = loaded.content.split(/\r?\n/u);

  if (!routes || routes.length === 0) {
    return { id: "S8", level: "L1", status: "fail", summary: "Cannot verify inventory.md because surface.json routes failed to parse." };
  }

  const tables = parseMarkdownTables(lines);
  // Find the declared-routes table with an explicit Route ID column and a placement/disposition column.
  const routeTable = tables.find((t) => {
    const hasRouteCol = t.headers.some((h) => /^route(?:\s+id)?$/u.test(h));
    const hasDispositionCol = t.headers.some((h) =>
      /(?:placement|disposition|required\s+account\s+state)/u.test(h),
    );
    return hasRouteCol && hasDispositionCol;
  });

  const errors: string[] = [];
  if (!routeTable) {
    errors.push(
      'inventory.md must contain a Markdown table with a "Route ID" column and an "Atum placement" / "Disposition" column',
    );
  } else {
    const routeIdCol = routeTable.headers.findIndex((h) => /^route(?:\s+id)?$/u.test(h));
    const dispositionCol = routeTable.headers.findIndex((h) =>
      /(?:atum\s+placement|placement|disposition)/u.test(h),
    );
    const pathCol = routeTable.headers.findIndex((h) => /^path$/u.test(h));

    const rowByRouteId = new Map<string, readonly string[]>();
    for (const row of routeTable.rows) {
      const idCell = stripBackticks(row[routeIdCol] ?? "");
      if (idCell) {
        rowByRouteId.set(idCell, row);
      }
    }

    const missingRoutes: string[] = [];
    for (const route of routes) {
      const row = rowByRouteId.get(route.id);
      if (!row) {
        missingRoutes.push(route.id);
        continue;
      }
      if (dispositionCol >= 0) {
        const disp = stripBackticks(row[dispositionCol] ?? "");
        if (!disp || disp === "-" || disp === "—") {
          errors.push(`inventory.md row for route ${JSON.stringify(route.id)} has empty placement/disposition column`);
        }
      }
      if (pathCol >= 0) {
        const listedPath = stripBackticks(row[pathCol] ?? "");
        if (listedPath && listedPath !== route.path) {
          errors.push(
            `inventory.md row for route ${JSON.stringify(route.id)} lists path ${JSON.stringify(listedPath)} instead of declared ${JSON.stringify(route.path)}`,
          );
        }
      }
    }
    if (missingRoutes.length > 0) {
      errors.push(`Routes missing from inventory.md Route ID column: ${missingRoutes.join(", ")}`);
    }
  }

  const heldBackHeadingIndex = lines.findIndex((line) =>
    /^#{1,6}\s+.*(?:held\s*back|omitted)/iu.test(line.trim()),
  );
  let hasHeldBackEntry = false;
  if (heldBackHeadingIndex >= 0) {
    const sectionLines: string[] = [];
    for (let i = heldBackHeadingIndex + 1; i < lines.length; i += 1) {
      const trimmed = (lines[i] ?? "").trim();
      if (/^#{1,6}\s+/u.test(trimmed)) break;
      sectionLines.push(lines[i] ?? "");
    }
    const heldBackTables = parseMarkdownTables(sectionLines);
    for (const table of heldBackTables) {
      if (table.headers.length >= 2) {
        for (const row of table.rows) {
          const dest = stripBackticks(row[0] ?? "");
          const reason = stripBackticks(row[1] ?? "");
          if (dest.length > 0 && reason.length >= 6) {
            hasHeldBackEntry = true;
            break;
          }
        }
      }
      if (hasHeldBackEntry) break;
    }
    if (!hasHeldBackEntry) {
      for (const line of sectionLines) {
        const trimmed = line.trim();
        if (/^[-*]\s+\S+.*:\s*\S+/u.test(trimmed) || /^[-*]\s+\S{3,}\s+—\s+\S+/u.test(trimmed)) {
          hasHeldBackEntry = true;
          break;
        }
      }
    }
  }

  if (!hasHeldBackEntry) {
    errors.push(
      'inventory.md must include a "Held back" / "Omitted" section listing held-back destinations and their reasons',
    );
  }

  if (errors.length > 0) {
    return { id: "S8", level: "L1", status: "fail", summary: `inventory.md validation failed: ${errors[0]}`, details: { errors } };
  }
  return {
    id: "S8",
    level: "L1",
    status: "pass",
    summary: `inventory.md table maps all ${routes.length} declared route(s) to dispositions/paths and documents held-back destinations.`,
  };
}

function checkS9(
  appDir: string,
  surfaceWithoutOrigin: Record<string, unknown> | null,
  launch: ParsedLaunchDecl | null,
  openRouteId: string | null,
  protocol: ResolvedProtocolInfo,
): CheckResult {
  if (!protocol.supportsL2 || !protocol.api.AppPanelSchema || !protocol.api.appPanelSchemaForRoutes || !protocol.api.projectAppSurfaceRoutes) {
    return { id: "S9", level: "L2", status: "unavailable", summary: `${NEEDS_PROTOCOL_020_REASON} (panel projection)` };
  }

  const panelPath = join(resolve(appDir), "atum", "panel.json");
  const errors: string[] = [];

  // Always replay frozen app-panel-v1.json vectors
  const panelVec = protocol.vectorsByName["app-panel-v1.json"]?.data as
    | { open_route_id: string; routes: ProtocolRouteDescriptor[]; cases: { name: string; schema_valid: boolean; routes_valid: boolean; value: unknown }[] }
    | undefined;
  if (!panelVec || !Array.isArray(panelVec.cases)) {
    errors.push("Missing frozen vectors/app-panel-v1.json");
  } else {
    for (const c of panelVec.cases) {
      if (protocol.api.AppPanelSchema.safeParse(c.value).success !== c.schema_valid) {
        errors.push(`Frozen panel vector schema mismatch: ${c.name}`);
      }
      if (protocol.api.appPanelSchemaForRoutes(panelVec.routes, panelVec.open_route_id).safeParse(c.value).success !== c.routes_valid) {
        errors.push(`Frozen panel vector routes mismatch: ${c.name}`);
      }
    }
  }

  if (!existsSync(panelPath)) {
    if (errors.length > 0) {
      return { id: "S9", level: "L2", status: "fail", summary: errors[0]!, details: { errors } };
    }
    return { id: "S9", level: "L2", status: "pass", summary: "Optional panel.json absent; frozen panel vectors replayed." };
  }

  const loaded = readJsonFile(appDir, "panel.json");
  if (!loaded.ok) {
    return { id: "S9", level: "L2", status: "fail", summary: loaded.error };
  }

  const surfaceCheck = surfaceWithoutOrigin
    ? protocol.api.AppSurfaceDeclarationSchema?.safeParse(surfaceWithoutOrigin)
    : null;
  if (!surfaceCheck || !surfaceCheck.success) {
    return { id: "S9", level: "L2", status: "fail", summary: "Cannot validate panel.json because surface.json failed schema." };
  }

  const desktopRoutes = protocol.api.projectAppSurfaceRoutes(surfaceCheck.data, {
    reviewed: false,
    ...(launch ? { sessionRouteIds: launch.session_route_ids } : {}),
  });
  const desktopRes = protocol.api.appPanelSchemaForRoutes(desktopRoutes, openRouteId).safeParse(loaded.value);
  if (!desktopRes.success) {
    errors.push(...formatZodError(desktopRes.error).map((m) => `desktop: ${m}`));
  }

  const surfaceObj = surfaceCheck.data as { ios_non_commerce_route_ids?: string[] };
  if (surfaceObj.ios_non_commerce_route_ids) {
    const reviewedRoutes = protocol.api.projectAppSurfaceRoutes(surfaceCheck.data, {
      reviewed: true,
      ...(launch ? { sessionRouteIds: launch.session_route_ids } : {}),
    });
    const reviewedRes = protocol.api.appPanelSchemaForRoutes(reviewedRoutes, openRouteId).safeParse(loaded.value);
    if (!reviewedRes.success) {
      errors.push(...formatZodError(reviewedRes.error).map((m) => `reviewed: ${m}`));
    }
  }

  if (errors.length > 0) {
    return { id: "S9", level: "L2", status: "fail", summary: `panel.json projection failed: ${errors[0]}`, details: { errors } };
  }

  const openNote = openRouteId
    ? ` (open_route=${openRouteId})`
    : " [open_route operator-dependent; pass --open-route to enforce exclusion]";

  return {
    id: "S9",
    level: "L2",
    status: "pass",
    summary: `panel.json validated against both desktop and iOS-reviewed projections and ${panelVec!.cases.length} frozen vectors${openNote}.`,
    details: { open_route_id: openRouteId },
  };
}

function checkS10(
  assembled: AssembledSubmissionResult | null,
  inputViolations: readonly { path: string; detail: string }[],
  protocol: ResolvedProtocolInfo,
): CheckResult {
  const isV2 = assembled?.submissionVersion === 2;
  if (!protocol.supportsL2 || !protocol.api.AppSubmissionSchema) {
    return { id: "S10", level: "L2", status: "unavailable", summary: `${NEEDS_PROTOCOL_020_REASON} (AppSubmissionSchema)` };
  }
  if (isV2 && (!protocol.supportsV2Submission || !protocol.api.AppSubmissionV2Schema)) {
    return { id: "S10", level: "L2", status: "unavailable", summary: "needs app-protocol >= 0.3.0 (AppSubmissionV2Schema)" };
  }
  if (inputViolations.length > 0) {
    return {
      id: "S10",
      level: "L2",
      status: "fail",
      summary: `Input tree contains forbidden symlink or non-regular file(s): ${inputViolations[0]!.detail}`,
      details: { violations: inputViolations },
    };
  }
  if (!assembled || !assembled.ok || !assembled.submissionDigest) {
    const errors = assembled?.errors ?? ["Failed to assemble submission"];
    return {
      id: "S10",
      level: "L2",
      status: "fail",
      summary: `Strict ${isV2 ? "AppSubmissionV2Schema" : "AppSubmissionSchema"} validation failed: ${errors[0]}`,
      details: { errors },
    };
  }
  return {
    id: "S10",
    level: "L2",
    status: "pass",
    summary: `Assembled ${isV2 ? "atum.app-submission/2" : "atum.app-submission/1"} passes strict ${isV2 ? "AppSubmissionV2Schema" : "AppSubmissionSchema"} (digest ${assembled.submissionDigest.slice(0, 12)}…).`,
    details: {
      submission_digest: assembled.submissionDigest,
      submission_version: assembled.submissionVersion,
      endpoint_profile: assembled.endpointProfile,
    },
  };
}

function checkS2OriginOnly(
  declaredOrigin: string | null,
  configuredOrigin: string | undefined,
  protocol: ResolvedProtocolInfo,
): { result: CheckResult; declaredOrigin: string | null } {
  return checkS2(declaredOrigin ? { declared_origin: declaredOrigin } : null, configuredOrigin, protocol);
}

function checkS4LegalUrls(
  legalRaw: unknown,
  protocol: ResolvedProtocolInfo,
): CheckResult {
  if (!protocol.supportsL2 || !protocol.api.AppPublicUrlSchema) {
    return { id: "S4", level: "L2", status: "unavailable", summary: `${NEEDS_PROTOCOL_020_REASON} (about + public URLs)` };
  }
  const legalObj = legalRaw && typeof legalRaw === "object" && !Array.isArray(legalRaw)
    ? (legalRaw as Record<string, unknown>)
    : null;
  if (!legalObj) {
    return { id: "S4", level: "L2", status: "fail", summary: "atum/app.json is missing legal URLs (terms_url, privacy_url)." };
  }
  for (const field of ["terms_url", "privacy_url"] as const) {
    const parsed = protocol.api.AppPublicUrlSchema.safeParse(legalObj[field]);
    if (!parsed.success) {
      return { id: "S4", level: "L2", status: "fail", summary: `atum/app.json legal.${field} failed AppPublicUrlSchema.` };
    }
  }
  if (legalObj.support_url !== undefined) {
    const parsed = protocol.api.AppPublicUrlSchema.safeParse(legalObj.support_url);
    if (!parsed.success) {
      return { id: "S4", level: "L2", status: "fail", summary: "atum/app.json legal.support_url failed AppPublicUrlSchema." };
    }
  }
  const publicUrlVector = protocol.vectorsByName["public-urls.json"]?.data as
    | { accept?: string[]; reject?: { value: string }[] }
    | undefined;
  if (!publicUrlVector || !Array.isArray(publicUrlVector.accept) || !Array.isArray(publicUrlVector.reject)) {
    return { id: "S4", level: "L2", status: "fail", summary: "Missing frozen vectors/public-urls.json in installed protocol package." };
  }
  for (const url of publicUrlVector.accept) {
    if (!protocol.api.AppPublicUrlSchema.safeParse(url).success) {
      return { id: "S4", level: "L2", status: "fail", summary: `Frozen public-urls.json accept vector failed: ${url}` };
    }
  }
  for (const entry of publicUrlVector.reject) {
    if (protocol.api.AppPublicUrlSchema.safeParse(entry.value).success) {
      return { id: "S4", level: "L2", status: "fail", summary: `Frozen public-urls.json reject vector was accepted: ${entry.value}` };
    }
  }
  return {
    id: "S4",
    level: "L2",
    status: "pass",
    summary: `atum/app.json legal URLs passed AppPublicUrlSchema and replayed ${publicUrlVector.accept.length + publicUrlVector.reject.length} frozen public-URL vectors.`,
  };
}

export function runStaticChecks(options: {
  readonly appDir: string;
  readonly configuredOrigin: string | undefined;
  readonly openRouteId?: string | null | undefined;
  readonly transportMode?: BotTransportMode | null | undefined;
  readonly appRevision?: string | null | undefined;
  readonly protocol: ResolvedProtocolInfo;
}): StaticChecksOutput {
  const inputScan = inspectAtumInputs(options.appDir);
  const submissionVersion = detectProjectSubmissionVersion(options.appDir);
  const assembled = options.protocol.supportsL2
    ? assembleAppSubmission(options.appDir, options.protocol, { appRevision: options.appRevision })
    : null;
  const endpointProfile: "account_linking" | "chat_only" =
    assembled?.endpointProfile ?? "account_linking";

  const surfacePath = join(resolve(options.appDir), "atum", "surface.json");
  const hasSurfaceFile = existsSync(surfacePath);
  const isChatOnlyWithoutSurface = submissionVersion === 2 && endpointProfile === "chat_only" && !hasSurfaceFile;

  const openRouteId = options.openRouteId?.trim() || null;
  const transportMode = options.transportMode ?? null;
  const inventoryRoutes = parseInventoryRoutes(options.appDir);

  if (isChatOnlyWithoutSurface) {
    const appLoaded = readJsonFile(options.appDir, "app.json");
    const appObj =
      appLoaded.ok && appLoaded.value && typeof appLoaded.value === "object" && !Array.isArray(appLoaded.value)
        ? (appLoaded.value as Record<string, unknown>)
        : null;
    const declaredOriginFromApp = typeof appObj?.declared_origin === "string" ? appObj.declared_origin : null;

    const s1Result: CheckResult =
      inputScan.violations.length > 0
        ? {
            id: "S1",
            level: "L1",
            status: "fail",
            summary: inputScan.violations[0]!.detail,
            details: { violations: inputScan.violations },
          }
        : {
            id: "S1",
            level: "L1",
            status: "pass",
            summary: "Chat-only profile (surface=null); input tree contains only regular files.",
          };

    const s2 = checkS2OriginOnly(declaredOriginFromApp, options.configuredOrigin, options.protocol);
    const s3: CheckResult = {
      id: "S3",
      level: "L2",
      status: "pass",
      summary: "Chat-only profile declares surface: null (no embedded panel surface).",
    };
    const s4 = existsSync(join(resolve(options.appDir), "atum", "about.json"))
      ? checkS4(options.appDir, options.protocol)
      : checkS4LegalUrls(appObj?.legal, options.protocol);
    const s5Result: CheckResult = {
      id: "S5",
      level: "L2",
      status: "pass",
      summary: "Chat-only profile has no manage surface.",
    };
    const s6 = checkS6(options.appDir, assembled, options.protocol);
    const s7Result: CheckResult = {
      id: "S7",
      level: "L1",
      status: "pass",
      summary: "Chat-only profile declares launch_path: null and no session routes.",
    };
    const chatOnlyRoute: ParsedRouteDecl[] = [
      {
        id: "chat",
        path: "/chat",
        icon: "chat-circle",
        requires_session: false,
        ios_reviewed: true,
        is_ios_reader_variant: false,
        placements: [],
      },
    ];
    const s8 = checkS8(options.appDir, chatOnlyRoute);
    const s9 = checkS9(options.appDir, null, null, openRouteId, options.protocol);
    const s10 = checkS10(assembled, inputScan.violations, options.protocol);
    const s11: CheckResult = {
      id: "S11",
      level: "L2",
      status: "platform_side",
      summary: "Rendered worst-pixel contrast check (S6) is evaluated on the platform side.",
    };

    return {
      checks: [s1Result, s2.result, s3, s4, s5Result, s6, s7Result, s8, s9, s10, s11],
      submissionVersion,
      endpointProfile,
      declaredOrigin: s2.declaredOrigin,
      lifecyclePath: null,
      authorizePath: null,
      returnPaths: [],
      surface: null,
      launch: null,
      manage: null,
      inventoryRoutes,
      assembledSubmission: assembled,
    };
  }

  const surfaceLoaded = readJsonFile(options.appDir, "surface.json");
  const surfaceRaw = surfaceLoaded.ok ? surfaceLoaded.value : null;

  const launchLoaded = readJsonFile(options.appDir, "launch.json");
  const rawSessionIds =
    launchLoaded.ok &&
    launchLoaded.value &&
    typeof launchLoaded.value === "object" &&
    Array.isArray((launchLoaded.value as { session_route_ids?: unknown }).session_route_ids)
      ? ((launchLoaded.value as { session_route_ids: unknown[] }).session_route_ids.filter(
          (v): v is string => typeof v === "string",
        ))
      : [];
  const sessionRouteSet = new Set(rawSessionIds);

  const s1 = surfaceLoaded.ok
    ? checkS1(surfaceRaw, sessionRouteSet, inputScan.violations, options.protocol)
    : {
        result: { id: "S1", level: "L1", status: "fail", summary: surfaceLoaded.error } as CheckResult,
        routes: null,
      };
  const s2 = checkS2(surfaceRaw, options.configuredOrigin, options.protocol);

  let surfaceWithoutOrigin: Record<string, unknown> | null = null;
  if (surfaceRaw && typeof surfaceRaw === "object" && !Array.isArray(surfaceRaw)) {
    const copy = { ...(surfaceRaw as Record<string, unknown>) };
    delete copy.declared_origin;
    surfaceWithoutOrigin = copy;
  }

  const s7 = checkS7(options.appDir, s1.routes, inventoryRoutes, options.protocol);
  const s3 = checkS3(surfaceWithoutOrigin, options.protocol);
  const s4 = checkS4(options.appDir, options.protocol);
  const s5 = checkS5(options.appDir, surfaceWithoutOrigin, s7.launch, openRouteId, transportMode, options.protocol);
  const s6 = checkS6(options.appDir, assembled, options.protocol);
  const s8 = checkS8(options.appDir, s1.routes);
  const s9 = checkS9(options.appDir, surfaceWithoutOrigin, s7.launch, openRouteId, options.protocol);
  const s10 = checkS10(assembled, inputScan.violations, options.protocol);
  const s11: CheckResult = {
    id: "S11",
    level: "L2",
    status: "platform_side",
    summary: "Rendered worst-pixel contrast check (S6) is evaluated on the platform side.",
  };

  const checks: CheckResult[] = [s1.result, s2.result, s3, s4, s5.result, s6, s7.result, s8, s9, s10, s11];

  const surface: ParsedSurfaceDecl | null =
    s1.routes && s2.declaredOrigin && surfaceWithoutOrigin
      ? {
          declared_origin: s2.declaredOrigin,
          routes: s1.routes,
          rawSurfaceWithoutOrigin: surfaceWithoutOrigin,
        }
      : null;

  return {
    checks,
    submissionVersion,
    endpointProfile,
    declaredOrigin: s2.declaredOrigin ?? assembled?.declaredOrigin ?? null,
    lifecyclePath: assembled?.endpoints?.lifecycle_path ?? "/atum/lifecycle",
    authorizePath: assembled?.endpoints?.authorize_path ?? "/atum/connect",
    returnPaths: assembled?.endpoints?.return_paths ?? ["/atum/callback"],
    surface,
    launch: s7.launch,
    manage: s5.manage,
    inventoryRoutes,
    assembledSubmission: assembled,
  };
}
