import { inspectAtumInputs, readSafeAtumFile } from "../inputs.js";
import { NEEDS_PROTOCOL_020_REASON, type ResolvedProtocolInfo } from "../protocol.js";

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
  readonly placements: readonly string[];
}

export interface ParsedSurfaceDecl {
  readonly declared_origin: string;
  readonly routes: readonly ParsedRouteDecl[];
}

export interface ParsedLaunchDecl {
  readonly profile: string;
  readonly path: string;
  readonly session_route_ids: readonly string[];
}

export interface ParsedManageDecl {
  readonly accountRouteId: string;
  readonly settingsRouteId: string;
}

export interface StaticChecksOutput {
  readonly checks: readonly CheckResult[];
  readonly surface: ParsedSurfaceDecl | null;
  readonly launch: ParsedLaunchDecl | null;
  readonly manage: ParsedManageDecl | null;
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

function checkS1(
  surfaceRaw: unknown,
  protocol: ResolvedProtocolInfo,
): { result: CheckResult; routes: ParsedRouteDecl[] | null } {
  if (!surfaceRaw || typeof surfaceRaw !== "object" || Array.isArray(surfaceRaw)) {
    return {
      result: { id: "S1", level: "L1", status: "fail", summary: "atum/surface.json must be a JSON object." },
      routes: null,
    };
  }
  const obj = surfaceRaw as Record<string, unknown>;
  if (!Array.isArray(obj.routes) || obj.routes.length === 0) {
    return {
      result: { id: "S1", level: "L1", status: "fail", summary: "atum/surface.json must declare a non-empty routes array." },
      routes: null,
    };
  }

  const errors: string[] = [];
  const seenIds = new Set<string>();
  const parsedRoutes: ParsedRouteDecl[] = [];

  for (let i = 0; i < obj.routes.length; i += 1) {
    const raw = obj.routes[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`routes[${i}] must be an object`);
      continue;
    }
    const route = raw as Record<string, unknown>;
    const idCheck = protocol.api.AppRouteIdSchema.safeParse(route.id);
    if (!idCheck.success) {
      errors.push(`routes[${i}].id ${JSON.stringify(route.id)} failed AppRouteIdSchema`);
    } else if (seenIds.has(idCheck.data)) {
      errors.push(`Duplicate route id ${JSON.stringify(idCheck.data)}`);
    } else {
      seenIds.add(idCheck.data);
    }

    if (typeof route.path !== "string" || !route.path.startsWith("/")) {
      errors.push(`routes[${i}].path must start with "/"`);
    }

    if (typeof route.icon !== "string" || route.icon.trim() === "") {
      errors.push(`routes[${i}].icon is required`);
    } else {
      const glyphIssue = protocol.api.appGlyphIssue(route.icon);
      if (glyphIssue !== null) {
        errors.push(`routes[${i}].icon ${JSON.stringify(route.icon)} rejected: ${glyphIssue}`);
      }
    }

    if (idCheck.success && typeof route.path === "string" && typeof route.icon === "string") {
      parsedRoutes.push({
        id: idCheck.data,
        path: route.path,
        icon: route.icon,
        requires_session: route.requires_session === true,
        ios_reviewed: route.ios_reviewed === true,
        placements: Array.isArray(route.placements)
          ? route.placements.filter((p): p is string => typeof p === "string")
          : [],
      });
    }
  }

  if (Array.isArray(obj.composer_actions)) {
    for (let i = 0; i < obj.composer_actions.length; i += 1) {
      const action = obj.composer_actions[i] as Record<string, unknown> | null;
      if (!action || typeof action !== "object") {
        errors.push(`composer_actions[${i}] must be an object`);
        continue;
      }
      if (typeof action.route_id !== "string" || !seenIds.has(action.route_id)) {
        errors.push(`composer_actions[${i}].route_id ${JSON.stringify(action.route_id)} is not a declared route`);
      }
      if (typeof action.icon === "string") {
        const glyphIssue = protocol.api.appGlyphIssue(action.icon);
        if (glyphIssue !== null) {
          errors.push(`composer_actions[${i}].icon ${JSON.stringify(action.icon)} rejected: ${glyphIssue}`);
        }
      }
    }
  }

  if (Array.isArray(obj.starter_chips)) {
    if (obj.starter_chips.length > 4) {
      errors.push(`starter_chips has ${obj.starter_chips.length} entries; at most 4 are allowed`);
    }
    for (let i = 0; i < obj.starter_chips.length; i += 1) {
      const chip = obj.starter_chips[i] as Record<string, unknown> | null;
      if (chip && typeof chip === "object" && typeof chip.icon === "string") {
        const glyphIssue = protocol.api.appGlyphIssue(chip.icon);
        if (glyphIssue !== null) {
          errors.push(`starter_chips[${i}].icon ${JSON.stringify(chip.icon)} rejected: ${glyphIssue}`);
        }
      }
    }
  }

  if (errors.length > 0) {
    return {
      result: {
        id: "S1",
        level: "L1",
        status: "fail",
        summary: `Route/glyph validation failed (${errors.length} issue(s)).`,
        details: { errors },
      },
      routes: parsedRoutes.length > 0 ? parsedRoutes : null,
    };
  }

  return {
    result: {
      id: "S1",
      level: "L1",
      status: "pass",
      summary: `Validated ${parsedRoutes.length} unique route id(s) and curated glyphs via AppRouteIdSchema and appGlyphIssue.`,
      details: { route_ids: parsedRoutes.map((r) => r.id) },
    },
    routes: parsedRoutes,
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
      result: {
        id: "S2",
        level: "L1",
        status: "fail",
        summary: "atum/surface.json is missing declared_origin.",
      },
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
      result: {
        id: "S2",
        level: "L1",
        status: "fail",
        summary: "Configured ATUM_APP_ORIGIN is missing.",
      },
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

function checkS7(
  appDir: string,
  routes: readonly ParsedRouteDecl[] | null,
): { result: CheckResult; launch: ParsedLaunchDecl | null } {
  const loaded = readJsonFile(appDir, "launch.json");
  if (!loaded.ok) {
    return {
      result: { id: "S7", level: "L1", status: "fail", summary: loaded.error },
      launch: null,
    };
  }
  const raw = loaded.value;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      result: { id: "S7", level: "L1", status: "fail", summary: "atum/launch.json must be a JSON object." },
      launch: null,
    };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  if (obj.profile !== "atum.app-launch/1" && obj.profile !== "atum.app-launch/2") {
    errors.push(`Unsupported launch profile ${JSON.stringify(obj.profile)}`);
  }
  if (typeof obj.path !== "string" || !obj.path.startsWith("/")) {
    errors.push(`launch.json path must start with "/"`);
  }
  if (!Array.isArray(obj.session_route_ids) || !obj.session_route_ids.every((v) => typeof v === "string")) {
    errors.push("launch.json session_route_ids must be an array of route id strings");
  }

  const sessionRouteIds = Array.isArray(obj.session_route_ids)
    ? obj.session_route_ids.filter((v): v is string => typeof v === "string")
    : [];

  if (new Set(sessionRouteIds).size !== sessionRouteIds.length) {
    errors.push("launch.json session_route_ids contains duplicates");
  }

  if (routes) {
    const routeIds = new Set(routes.map((r) => r.id));
    for (const id of sessionRouteIds) {
      if (!routeIds.has(id)) {
        errors.push(`launch.json session_route_ids references unknown route ${JSON.stringify(id)}`);
      }
    }
    const listedSet = new Set(sessionRouteIds);
    for (const route of routes) {
      if (route.requires_session && !listedSet.has(route.id)) {
        errors.push(`Session-required route ${JSON.stringify(route.id)} is missing from launch.json session_route_ids`);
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
      result: {
        id: "S7",
        level: "L1",
        status: "fail",
        summary: `launch.json validation failed (${errors.length} issue(s)).`,
        details: { errors },
      },
      launch: parsed,
    };
  }

  return {
    result: {
      id: "S7",
      level: "L1",
      status: "pass",
      summary: `launch.json (${parsed!.profile}, ${parsed!.path}) covers all ${sessionRouteIds.length} session-required route(s).`,
      details: { profile: parsed!.profile, path: parsed!.path, session_route_ids: sessionRouteIds },
    },
    launch: parsed,
  };
}

function checkS8(appDir: string, routes: readonly ParsedRouteDecl[] | null): CheckResult {
  const loaded = readSafeAtumFile(appDir, "inventory.md");
  if (!loaded.ok) {
    return { id: "S8", level: "L1", status: "fail", summary: loaded.error };
  }
  const content = loaded.content;
  const lines = content.split(/\r?\n/u);

  const tableRows = lines
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|") && line.endsWith("|"))
    .filter((line) => !/^\|[\s|:-]+\|$/u.test(line));

  const missingRoutes: string[] = [];
  if (!routes || routes.length === 0) {
    return {
      id: "S8",
      level: "L1",
      status: "fail",
      summary: "Cannot verify inventory.md because surface.json routes failed to parse.",
    };
  }

  for (const route of routes) {
    const found = tableRows.some((row) => {
      const cells = row
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim().replace(/^`|`$/gu, ""));
      return cells.includes(route.id);
    });
    if (!found) {
      missingRoutes.push(route.id);
    }
  }

  // Require an explicit "held back" / "omitted" section with at least one documented entry.
  const heldBackHeadingIndex = lines.findIndex((line) =>
    /^#{1,6}\s+.*(?:held\s*back|omitted)/iu.test(line.trim()),
  );
  let hasHeldBackEntry = false;
  if (heldBackHeadingIndex >= 0) {
    for (let i = heldBackHeadingIndex + 1; i < lines.length; i += 1) {
      const trimmed = (lines[i] ?? "").trim();
      if (/^#{1,6}\s+/u.test(trimmed)) break;
      if (trimmed === "" || /^\|[\s|:-]+\|$/u.test(trimmed)) continue;
      if (/^\|\s*destination\b/iu.test(trimmed)) continue;
      if (trimmed.startsWith("|") || trimmed.startsWith("-") || trimmed.startsWith("*") || trimmed.length >= 12) {
        hasHeldBackEntry = true;
        break;
      }
    }
  }

  const errors: string[] = [];
  if (missingRoutes.length > 0) {
    errors.push(`Routes missing from inventory.md table: ${missingRoutes.join(", ")}`);
  }
  if (!hasHeldBackEntry) {
    errors.push('inventory.md must include a "Held back" / "Omitted" section listing held-back destinations and reasons');
  }

  if (errors.length > 0) {
    return {
      id: "S8",
      level: "L1",
      status: "fail",
      summary: `inventory.md validation failed (${errors.length} issue(s)).`,
      details: { errors },
    };
  }

  return {
    id: "S8",
    level: "L1",
    status: "pass",
    summary: `inventory.md lists all ${routes.length} declared route(s) and documents held-back destinations.`,
  };
}

function parseManageDecl(appDir: string): ParsedManageDecl | null {
  const loaded = readJsonFile(appDir, "manage.json");
  if (!loaded.ok || !loaded.value || typeof loaded.value !== "object") return null;
  const roles = (loaded.value as { roles?: Record<string, { route_id?: unknown }> }).roles;
  if (!roles || typeof roles !== "object") return null;
  const accountRouteId = typeof roles.account?.route_id === "string" ? roles.account.route_id : "account";
  const settingsRouteId = typeof roles.settings?.route_id === "string" ? roles.settings.route_id : "settings";
  return { accountRouteId, settingsRouteId };
}

function unavailableCheck(id: string, description: string): CheckResult {
  return {
    id,
    level: "L2",
    status: "unavailable",
    summary: `${NEEDS_PROTOCOL_020_REASON} (${description})`,
  };
}

export function runStaticChecks(options: {
  readonly appDir: string;
  readonly configuredOrigin: string | undefined;
  readonly protocol: ResolvedProtocolInfo;
}): StaticChecksOutput {
  const inputScan = inspectAtumInputs(options.appDir);
  const surfaceLoaded = readJsonFile(options.appDir, "surface.json");
  const surfaceRaw = surfaceLoaded.ok ? surfaceLoaded.value : null;

  const s1 = surfaceLoaded.ok
    ? checkS1(surfaceRaw, options.protocol)
    : {
        result: { id: "S1", level: "L1", status: "fail", summary: surfaceLoaded.error } as CheckResult,
        routes: null,
      };
  const s2 = checkS2(surfaceRaw, options.configuredOrigin, options.protocol);
  const s7 = checkS7(options.appDir, s1.routes);
  const s8 = checkS8(options.appDir, s1.routes);
  const manage = parseManageDecl(options.appDir);

  const checks: CheckResult[] = [];
  if (inputScan.violations.length > 0) {
    checks.push({
      id: "S.inputs",
      level: "L1",
      status: "fail",
      summary: `Input tree validation failed (${inputScan.violations.length} unsupported symlink or non-regular file(s) under atum/).`,
      details: { violations: inputScan.violations },
    });
  }

  checks.push(
    s1.result,
    s2.result,
    unavailableCheck("S3", "full surface schema, variants, iOS-reviewed set and commerce checks"),
    unavailableCheck("S4", "about schema and frozen public-URL vectors"),
    unavailableCheck("S5", "manage role projection and v2 launch alignment"),
    unavailableCheck("S6", "look pack schema, SVG allow-list sanitization and token contrast"),
    {
      id: "S6.rendered_contrast",
      level: "L2",
      status: "platform_side",
      summary: "Rendered worst-pixel contrast check is evaluated on the platform side.",
    },
    s7.result,
    s8,
    unavailableCheck("S9", "panel projection against desktop and reviewed route sets"),
    unavailableCheck("S10", "strict AppSubmissionSchema validation and operator-only key rejection"),
  );

  const surface: ParsedSurfaceDecl | null =
    s1.routes && s2.declaredOrigin
      ? { declared_origin: s2.declaredOrigin, routes: s1.routes }
      : null;

  return {
    checks,
    surface,
    launch: s7.launch,
    manage,
  };
}
