import { describe, expect, it } from "vitest";
import type { z } from "zod";

import {
  LookPackChatTokensSchema,
  LookPackPublishedSchema,
  LookPackSubmissionSchema,
  decodeLookPack,
  lookPackCanonicalJson,
  lookPackDigest,
  lookPackDigestPreimage,
  validateLookPackSubmission,
  type LookPackPublished,
} from "../src/index.js";

type ChatTokens = z.infer<typeof LookPackChatTokensSchema>;
const lightTokens: ChatTokens = {
  colors: { foreground: "#151515", background: "#F7F6F2", owner_bubble: "#F0F1F5", app_bubble: "#FFFFFF",
    bubble_foreground: "#151515", border: "#DDDFE7" },
  radii: { owner_bubble: "xl-tail-end", app_bubble: "xl-tail-start", composer: "pill" },
  fonts: { ui: "be-vietnam-pro", body: "literata" },
  composer: { fill: "#FFFFFF", ink: "#151515", action: "#0E1D60", action_ink: "#FFFFFF" },
};

const darkTokens: ChatTokens = {
  colors: { foreground: "#F2F2F2", background: "#121318", owner_bubble: "#2A2D36", app_bubble: "#1E2028",
    bubble_foreground: "#F2F2F2", border: "#30333C" },
  radii: { owner_bubble: "xl-tail-end", app_bubble: "xl-tail-start", composer: "pill" },
  fonts: { ui: "be-vietnam-pro", body: "literata" },
  composer: { fill: "#1E2028", ink: "#F2F2F2", action: "#8AB4F8", action_ink: "#0B0C10" },
};

const submission = (chat: Record<string, unknown>) => ({
  profile: "atum.look-pack/1", name: { vi: "Tối", en: "Dusk" }, accent: null,
  chat: { background: null, ...chat }, start_card: null, regions: {},
});

function publish(chat: LookPackPublished["chat"]): LookPackPublished {
  const withoutDigest = {
    profile: "atum.look-pack/1" as const, pack_id: "13800000-0000-4000-8000-0000000000d1", version: 1,
    publisher: { kind: "atum" as const }, name: { vi: "Tối", en: "Dusk" }, accent: null, chat,
    start_card: null, regions: {}, derived: {},
  };
  return LookPackPublishedSchema.parse({ ...withoutDigest, digest: lookPackDigest(withoutDigest) });
}

// Synthetic pre-existing published pack (light background + tokens, no tokens_dark).
const preexistingPublishedWithoutDark = (() => {
  const withoutDigest = {
    profile: "atum.look-pack/1" as const,
    pack_id: "18f735cb-b7d1-4d55-9a27-350522573426",
    version: 1,
    publisher: { kind: "app" as const, app_id: "00000000-0000-4000-8000-000000000002" },
    name: { vi: "Mẫu", en: "Sample" },
    accent: { light: "#D8612F", dark: null },
    chat: {
      background: {
        light: { tone: "dark" as const, base: "#0E1D60", layers: [] },
        dark: null,
      },
      tokens: lightTokens,
    },
    start_card: null,
    regions: {},
    derived: {
      light: {
        worst: "#0E1D60",
        ink: "#FFFFFFFF",
        ink_soft: "#FFFFFFF2",
        ink_muted: "#FFFFFFE6",
        ink_faint: "#FFFFFFB3",
        line: "#FFFFFFA6",
        scrim: "#0E1D60",
      },
    },
  };
  return LookPackPublishedSchema.parse({ ...withoutDigest, digest: lookPackDigest(withoutDigest) });
})();

describe("look-pack/1 optional chat.tokens_dark", () => {
  it("validates, publishes, digests, and decodes a dark token set beside tokens", () => {
    const result = validateLookPackSubmission(submission({ tokens: lightTokens, tokens_dark: darkTokens }));
    if (!result.success) throw new Error(JSON.stringify(result.problems));
    expect(result.data.chat?.tokens_dark).toEqual(darkTokens);

    const published = publish({ background: null, tokens: lightTokens, tokens_dark: darkTokens });
    expect(lookPackDigestPreimage(published)).toContain('"tokens_dark":');
    const lightOnly = publish({ background: null, tokens: lightTokens });
    expect(published.digest).not.toBe(lightOnly.digest);
    const recoloured = structuredClone(published);
    recoloured.chat!.tokens_dark!.colors.border = "#404040";
    expect(lookPackDigest(recoloured)).not.toBe(published.digest);

    const decoded = decodeLookPack(JSON.parse(JSON.stringify(published)));
    expect(decoded?.chat?.tokens_dark).toEqual(darkTokens);
    expect(decoded?.chat?.tokens).toEqual(lightTokens);
    expect(lookPackDigest(decoded!)).toBe(published.digest);
  });

  it("refuses a dark token set below WCAG AA under chat.tokens_dark paths", () => {
    const failing = structuredClone(darkTokens);
    failing.colors.foreground = "#3A3B40";
    failing.composer!.action_ink = "#7AA4E8";
    const result = validateLookPackSubmission(submission({ tokens: lightTokens, tokens_dark: failing }));
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.problems.map(problem => [problem.reason, problem.path])).toEqual([
      ["contrast_tokens", "chat.tokens_dark.colors.foreground"],
      ["contrast_tokens", "chat.tokens_dark.composer.action_ink"],
    ]);
    expect(result.problems.every(problem => typeof problem.measured_ratio === "number" && problem.measured_ratio < 4.5)).toBe(true);
  });

  it("keeps light-set paths unchanged when only chat.tokens fails", () => {
    const failing = structuredClone(lightTokens);
    failing.colors.foreground = "#C8C8C8";
    const result = validateLookPackSubmission(submission({ tokens: failing, tokens_dark: darkTokens }));
    expect(result).toMatchObject({ success: false, problems: [{ reason: "contrast_tokens", path: "chat.tokens.colors.foreground" }] });
  });

  it("treats omitted and null tokens_dark as the pre-existing look byte for byte", () => {
    for (const tokensDark of [undefined, null]) {
      const chat = tokensDark === undefined ? { tokens: lightTokens } : { tokens: lightTokens, tokens_dark: tokensDark };
      expect(validateLookPackSubmission(submission(chat)).success).toBe(true);
    }
    const moon = structuredClone(preexistingPublishedWithoutDark);
    const parsed = LookPackPublishedSchema.parse(moon);
    expect(Object.hasOwn(parsed.chat!, "tokens_dark")).toBe(false);
    expect(lookPackDigest(parsed)).toBe(moon.digest);
    const decoded = decodeLookPack({ ...moon, chat: { ...moon.chat, tokens_dark: null } });
    expect(decoded && Object.hasOwn(decoded.chat!, "tokens_dark")).toBe(false);
    expect(lookPackCanonicalJson(decoded)).toBe(lookPackCanonicalJson(decodeLookPack(moon)));
    expect(lookPackDigest(decoded!)).toBe(moon.digest);
  });

  it("keeps a published pack's digest stable across explicit null, schema parsing and decoding", () => {
    for (const tokens of [lightTokens, null]) {
      const original = publish({ background: null, tokens });
      const explicitNull = { ...original, chat: { ...original.chat!, tokens_dark: null } };
      expect(lookPackDigest(explicitNull)).toBe(original.digest);
      const parsed = LookPackPublishedSchema.parse(explicitNull);
      expect(parsed).toStrictEqual(original);
      expect(lookPackCanonicalJson(parsed)).toBe(lookPackCanonicalJson(original));
      expect(lookPackDigest(decodeLookPack(parsed)!)).toBe(parsed.digest);
      expect(Object.hasOwn(explicitNull.chat, "tokens_dark")).toBe(true);
    }
  });

  it("drops only a malformed tokens_dark while keeping chat.background and chat.tokens", () => {
    const moon = structuredClone(preexistingPublishedWithoutDark);
    const expected = decodeLookPack(moon);
    for (const malformed of [
      "dark", 42, [], {}, { ...darkTokens, colors: { ...darkTokens.colors, foreground: "white" } },
      { ...darkTokens, fonts: { ui: "comic-sans", body: "literata" } }, { ...darkTokens, composer: "none" },
    ]) {
      const decoded = decodeLookPack({ ...moon, chat: { ...moon.chat, tokens_dark: malformed } });
      expect(decoded).not.toBeNull();
      expect(Object.hasOwn(decoded!.chat!, "tokens_dark")).toBe(false);
      expect(decoded!.chat!.background).toEqual(expected!.chat!.background);
      expect(decoded!.chat!.tokens).toEqual(expected!.chat!.tokens);
    }
    const extra = decodeLookPack({ ...moon, chat: { ...moon.chat,
      tokens_dark: { ...darkTokens, colors: { ...darkTokens.colors, future: "#000000" } } } });
    expect(extra?.chat?.tokens_dark).toEqual(darkTokens);
  });

  it("refuses tokens_dark without chat.tokens because it overrides, never replaces, the light set", () => {
    const result = validateLookPackSubmission(submission({ tokens: null, tokens_dark: darkTokens }));
    expect(result).toEqual({ success: false, problems: [{ reason: "schema_invalid", path: "chat.tokens_dark",
      detail: "dark chat tokens require chat.tokens" }] });
    expect(LookPackSubmissionSchema.safeParse(submission({ tokens: null, tokens_dark: darkTokens })).success).toBe(true);
    expect(() => publish({ background: null, tokens: null, tokens_dark: darkTokens }))
      .toThrow(/dark chat tokens require chat.tokens/u);
    expect(validateLookPackSubmission(submission({ tokens: null, tokens_dark: null })).success).toBe(true);
  });

  it("keeps the closed key set inside each token object", () => {
    const widened = { ...darkTokens, colors: { ...darkTokens.colors, link: "#8AB4F8" } };
    expect(validateLookPackSubmission(submission({ tokens: lightTokens, tokens_dark: widened }))).toMatchObject({
      success: false, problems: [{ reason: "schema_invalid", path: "chat.tokens_dark.colors" }] });
  });
});
