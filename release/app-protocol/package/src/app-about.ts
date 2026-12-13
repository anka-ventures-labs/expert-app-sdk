import { z } from "zod";
import { utf16Max } from "./utf16.js";

/**
 * Isolated public `about` and canonical public-URL contract, split cleanly from
 * the private catalog module (`app-catalog.ts`) with zero manifest, official-account,
 * or roster dependencies.
 *
 * Intersection of the platform HTTPS rule and iOS `validLegalURL`:
 * - 1..2048 printable ASCII characters (no whitespace or control characters);
 * - lowercase `https` scheme, lowercase canonical DNS host (<= 253 chars, final
 *   label non-numeric and not WHATWG `0x` hex-IPv4 so IPv4 literals are refused
 *   while valid alphanumeric labels such as `9legal` are accepted), optional
 *   non-default port `1..65535` excluding `443`;
 * - no credentials, no query, no fragment;
 * - WHATWG parser-canonical (`new URL(value).href === value`, so root carries `/`
 *   and dot-segments including `%2e`/`%2E` forms are refused);
 * - path restricted to RFC 3986 unreserved, `/`, `%XX` and sub-delimiters so
 *   Foundation `URL(string:)` never re-encodes it.
 *
 * Shared verbatim with `spec/app-catalog/v1.2/contract.json#types.app_public_url.pattern`.
 * Cross-language vectors live in `vectors/public-urls.json`.
 */
export const APP_PUBLIC_URL_PATTERN_SOURCE =
  "https://(?=[a-z0-9.-]{1,253}(?::|/))(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)*(?!0x[0-9a-f]*(?::|/))(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::(?!443(?=/))(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?(?!/(?:[^/]*/)*(?:\\.|%2[eE]){1,2}(?:/|$))/(?:[A-Za-z0-9._~!$&'()*+,;=-]|%[0-9A-Fa-f]{2}|/)*";

export const APP_PUBLIC_URL_PATTERN = new RegExp(`^(?:${APP_PUBLIC_URL_PATTERN_SOURCE})$`, "u");

const APP_PUBLIC_URL_PATH_PATTERN = /^\/(?:[A-Za-z0-9._~!$&'()*+,;=-]|%[0-9A-Fa-f]{2}|\/)*$/u;

export function isAppPublicUrl(value: string): boolean {
  if (value.length < 1 || value.length > 2_048) return false;
  if (!/^[\x21-\x7e]+$/u.test(value)) return false;
  if (value.includes("?") || value.includes("#")) return false;
  if (!APP_PUBLIC_URL_PATTERN.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.hostname.length === 0 || url.hostname.length > 253) return false;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return false;
  if (url.href !== value) return false;
  return APP_PUBLIC_URL_PATH_PATTERN.test(url.pathname);
}

export const AppPublicUrlSchema = z.string()
  .min(1)
  .check(utf16Max(2_048))
  .refine(isAppPublicUrl, "must be a canonical public HTTPS URL");

export const AppAboutSchema = z.object({
  developer_name: z.string().trim().min(1).check(utf16Max(120)).optional(),
  website_url: AppPublicUrlSchema.optional(),
  privacy_url: AppPublicUrlSchema.optional(),
  terms_url: AppPublicUrlSchema.optional(),
  support_url: AppPublicUrlSchema.optional(),
}).strict().refine(
  value => Object.values(value).some(item => item !== undefined),
  "about must declare at least one field",
);
export type AppAbout = z.infer<typeof AppAboutSchema>;
