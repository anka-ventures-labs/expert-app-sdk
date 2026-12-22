export interface AppRouteDefinition {
  readonly id: string;
  readonly path: string;
  readonly label: string;
  readonly description: string;
  readonly whenToSuggest: string;
  readonly commerceOnly?: boolean;
}

export interface AppNavigationMap {
  readonly appName: string;
  readonly routes: readonly AppRouteDefinition[];
  readonly supportPolicy?: string;
}

export type InlineActionKind =
  | "upload"
  | "navigate"
  | "offer"
  | "lookup"
  | "consent";

export interface InlineActionChip {
  readonly id: string;
  readonly kind: InlineActionKind;
  readonly label: string;
  readonly subtitle?: string;
  readonly href?: string;
  readonly tone?: "primary" | "secondary" | "accent";
  /** Optional host-defined metadata (e.g. `{ sourceKind: "bank_statement", sku: "risk_audit" }`). */
  readonly payload?: Readonly<Record<string, string>>;
}

export function defineAppNavigationMap(map: AppNavigationMap): AppNavigationMap {
  return Object.freeze({
    ...map,
    routes: Object.freeze(map.routes.map((r) => Object.freeze({ ...r }))),
  });
}

/**
 * Generates a byte-stable app self-guidance prompt block so the assistant knows
 * EVERY real screen, route, and action inside its own application (and never
 * hallucinates dead links, non-existent buttons, or retired widgets).
 */
export function renderAppNavigationPrompt(
  map: AppNavigationMap,
  options: { readonly commerceFree?: boolean } = {},
): string {
  const visibleRoutes = map.routes.filter(
    (r) => !(options.commerceFree && r.commerceOnly),
  );
  const lines = [
    `## ${map.appName} — Verified App Navigation Map`,
    "Only reference real screens and controls listed below. Never invent URLs, hidden settings, or external hotlines.",
    ...visibleRoutes.map(
      (r) => `- **${r.label}** (\`${r.path}\`): ${r.description} — Use when: ${r.whenToSuggest}`,
    ),
  ];
  if (map.supportPolicy) {
    lines.push(`- Support policy: ${map.supportPolicy}`);
  }
  return lines.join("\n");
}
