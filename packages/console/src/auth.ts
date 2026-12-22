import type {
  ConsoleCapability,
  ConsoleError,
  ConsoleRole,
  StaffPrincipal,
} from "./types.js";

const ROLE_CAPABILITIES: Readonly<Record<ConsoleRole, readonly ConsoleCapability[]>> = {
  owner: [
    "console:overview",
    "pnl:view",
    "users:view",
    "purchases:view",
    "attention:view",
    "referrals:view",
    "analytics:view",
  ],
  operator: [
    "console:overview",
    "pnl:view",
    "users:view",
    "purchases:view",
    "attention:view",
    "referrals:view",
    "analytics:view",
  ],
  analyst: [
    "console:overview",
    "pnl:view",
    "purchases:view",
    "referrals:view",
    "analytics:view",
  ],
  support: [
    "console:overview",
    "users:view",
    "purchases:view",
    "attention:view",
  ],
};

export function hasConsoleCapability(
  staff: StaffPrincipal | null | undefined,
  capability: ConsoleCapability,
): boolean {
  if (!staff) return false;
  if (ROLE_CAPABILITIES[staff.role]?.includes(capability)) return true;
  return Boolean(staff.extraCapabilities?.includes(capability));
}

export type ConsoleAuthDecision =
  | { readonly ok: true; readonly staff: StaffPrincipal }
  | { readonly ok: false; readonly status: 401 | 403; readonly body: ConsoleError };

export function authorizeConsoleRequest(
  staff: StaffPrincipal | null | undefined,
  capability: ConsoleCapability,
  traceId: string,
): ConsoleAuthDecision {
  if (!staff) {
    return {
      ok: false,
      status: 401,
      body: {
        error: "Staff session required.",
        code: "unauthorized",
        traceId,
      },
    };
  }
  if (!hasConsoleCapability(staff, capability)) {
    return {
      ok: false,
      status: 403,
      body: {
        error: `Missing required capability: ${capability}`,
        code: "forbidden",
        traceId,
      },
    };
  }
  return { ok: true, staff };
}
