import { z } from "zod";

// Internal, not exported from the package root. Same helpers as the private
// protocol's `utf16-string-bounds.ts`: keep Zod's native length descriptors for
// getters, JSON Schema and error formatting, and override only the runtime check
// so lengths count UTF-16 code units.
export function utf16Min(minimum: number) {
  const check = z.minLength(minimum);
  check._zod.check = ({ value, issues }) => {
    if (typeof value === "string" && value.length < minimum) {
      issues.push({ code: "too_small", origin: "string", minimum, inclusive: true, input: value, inst: check, continue: true });
    }
  };
  return check;
}

export function utf16Max(maximum: number) {
  const check = z.maxLength(maximum);
  check._zod.check = ({ value, issues }) => {
    if (typeof value === "string" && value.length > maximum) {
      issues.push({ code: "too_big", origin: "string", maximum, inclusive: true, input: value, inst: check, continue: true });
    }
  };
  return check;
}
