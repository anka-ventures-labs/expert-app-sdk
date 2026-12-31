/**
 * Runtime server-only guard.
 * Browser bundlers resolve the `"browser"` export condition to `browser-guard.ts`,
 * which throws immediately and excludes all private-key and OIDC code.
 */
export function assertServerOnly(): void {
  const isNode =
    typeof process !== "undefined" &&
    typeof process.versions === "object" &&
    process.versions !== null &&
    typeof process.versions.node === "string" &&
    process.versions.node.length > 0;

  const hasBrowserDom =
    typeof globalThis !== "undefined" &&
    typeof (globalThis as { window?: unknown }).window !== "undefined" &&
    typeof (globalThis as { document?: unknown }).document !== "undefined";

  if (!isNode || hasBrowserDom) {
    throw new Error(
      "@anka-ventures/expert-atum-id is server-only and must never be imported in browser environments.",
    );
  }
}
