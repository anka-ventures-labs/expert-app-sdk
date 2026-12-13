import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { readSafeAtumFile } from "./inputs.js";
import type { ResolvedProtocolInfo } from "./protocol.js";

export interface AssembledLookAsset {
  readonly file: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly rawBytes: Buffer;
}

export interface AssembledSubmissionResult {
  readonly ok: boolean;
  readonly submission: Record<string, unknown> | null;
  readonly submissionDigest: string | null;
  readonly declaredOrigin: string | null;
  readonly lookAssets: readonly AssembledLookAsset[];
  readonly errors: readonly string[];
}

function readOptionalJson(
  appDir: string,
  relInsideAtum: string,
): { present: false } | { present: true; ok: true; value: unknown } | { present: true; ok: false; error: string } {
  const fullPath = join(resolve(appDir), "atum", ...relInsideAtum.split("/"));
  if (!existsSync(fullPath)) {
    return { present: false };
  }
  const safe = readSafeAtumFile(appDir, relInsideAtum);
  if (!safe.ok) {
    return { present: true, ok: false, error: safe.error };
  }
  try {
    return { present: true, ok: true, value: JSON.parse(safe.content) };
  } catch (error) {
    return {
      present: true,
      ok: false,
      error: `Invalid JSON in atum/${relInsideAtum}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function collectReferencedLookAssetFiles(lookSubmission: unknown): string[] {
  if (!lookSubmission || typeof lookSubmission !== "object" || Array.isArray(lookSubmission)) {
    return [];
  }
  const pack = lookSubmission as {
    chat?: { background?: { light?: { layers?: unknown[] }; dark?: { layers?: unknown[] } } };
    start_card?: { band?: { layers?: unknown[] } };
    panel?: {
      background?: { light?: { layers?: unknown[] }; dark?: { layers?: unknown[] } };
      chrome?: { light?: { layers?: unknown[] }; dark?: { layers?: unknown[] } };
    };
  };
  const layers = [
    ...(pack.chat?.background?.light?.layers ?? []),
    ...(pack.chat?.background?.dark?.layers ?? []),
    ...(pack.start_card?.band?.layers ?? []),
    ...(pack.panel?.background?.light?.layers ?? []),
    ...(pack.panel?.background?.dark?.layers ?? []),
    ...(pack.panel?.chrome?.light?.layers ?? []),
    ...(pack.panel?.chrome?.dark?.layers ?? []),
  ];
  const files = new Set<string>();
  for (const layer of layers) {
    const asset = (layer as { asset?: { file?: unknown } })?.asset;
    if (asset && typeof asset.file === "string") {
      files.add(asset.file);
    }
  }
  return [...files].sort();
}

/**
 * Assembles the app's `atum/*.json` declarations and look assets into the single
 * strict `atum.app-submission/1` contract validated by `@atum-platform/app-protocol`.
 */
export function assembleAppSubmission(
  appDir: string,
  protocol: ResolvedProtocolInfo,
): AssembledSubmissionResult {
  const errors: string[] = [];
  const lookAssets: AssembledLookAsset[] = [];

  const surfaceFile = readSafeAtumFile(appDir, "surface.json");
  if (!surfaceFile.ok) {
    return {
      ok: false,
      submission: null,
      submissionDigest: null,
      declaredOrigin: null,
      lookAssets: [],
      errors: [surfaceFile.error],
    };
  }

  let surfaceRaw: unknown;
  try {
    surfaceRaw = JSON.parse(surfaceFile.content);
  } catch (error) {
    return {
      ok: false,
      submission: null,
      submissionDigest: null,
      declaredOrigin: null,
      lookAssets: [],
      errors: [`Invalid JSON in atum/surface.json: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!surfaceRaw || typeof surfaceRaw !== "object" || Array.isArray(surfaceRaw)) {
    return {
      ok: false,
      submission: null,
      submissionDigest: null,
      declaredOrigin: null,
      lookAssets: [],
      errors: ["atum/surface.json must be a JSON object"],
    };
  }

  const surfaceObj = { ...(surfaceRaw as Record<string, unknown>) };
  const declaredOrigin = typeof surfaceObj.declared_origin === "string" ? surfaceObj.declared_origin : null;
  // Extract ONLY declared_origin to top-level; every other key (including any illegal
  // operator-only key like web_origin or appId) stays on `surface` and fails strict schema parsing!
  delete surfaceObj.declared_origin;

  const candidate: Record<string, unknown> = {
    profile: protocol.api.APP_SUBMISSION_PROFILE ?? "atum.app-submission/1",
    declared_origin: declaredOrigin,
    surface: surfaceObj,
  };

  for (const [key, rel] of [
    ["about", "about.json"],
    ["manage", "manage.json"],
    ["launch", "launch.json"],
    ["panel", "panel.json"],
  ] as const) {
    const loaded = readOptionalJson(appDir, rel);
    if (loaded.present) {
      if (!loaded.ok) {
        errors.push(loaded.error);
      } else {
        candidate[key] = loaded.value;
      }
    }
  }

  const lookLoaded = readOptionalJson(appDir, "look/submission.json");
  if (lookLoaded.present) {
    if (!lookLoaded.ok) {
      errors.push(lookLoaded.error);
    } else {
      const referencedFiles = collectReferencedLookAssetFiles(lookLoaded.value);
      const assetMeta: { file: string; sha256: string; bytes: number }[] = [];
      for (const file of referencedFiles) {
        if (file.includes("/") || file.includes("\\") || file === "." || file === "..") {
          errors.push(`Invalid look asset filename: ${file}`);
          continue;
        }
        const safeAsset = readSafeAtumFile(appDir, `look/${file}`);
        if (!safeAsset.ok) {
          errors.push(safeAsset.error);
          continue;
        }
        lookAssets.push({
          file,
          sha256: safeAsset.sha256,
          bytes: safeAsset.bytes.byteLength,
          rawBytes: safeAsset.bytes,
        });
        assetMeta.push({
          file,
          sha256: safeAsset.sha256,
          bytes: safeAsset.bytes.byteLength,
        });
      }
      candidate.look = {
        submission: lookLoaded.value,
        assets: assetMeta,
      };
    }
  }

  if (errors.length > 0 || !protocol.supportsL2 || !protocol.api.AppSubmissionSchema || !protocol.api.appSubmissionDigest) {
    return {
      ok: false,
      submission: null,
      submissionDigest: null,
      declaredOrigin,
      lookAssets,
      errors: errors.length > 0 ? errors : ["AppSubmissionSchema requires @atum-platform/app-protocol >= 0.2.0"],
    };
  }

  const parsed = protocol.api.AppSubmissionSchema.safeParse(candidate);
  if (!parsed.success) {
    const issues = parsed.error.issues ?? [];
    const issueMessages =
      issues.length > 0
        ? issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        : [String(parsed.error)];
    return {
      ok: false,
      submission: null,
      submissionDigest: null,
      declaredOrigin,
      lookAssets,
      errors: issueMessages,
    };
  }

  const submission = parsed.data as Record<string, unknown>;
  const submissionDigest = protocol.api.appSubmissionDigest(submission);

  return {
    ok: true,
    submission,
    submissionDigest,
    declaredOrigin,
    lookAssets,
    errors: [],
  };
}
