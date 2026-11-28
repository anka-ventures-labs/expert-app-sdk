import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { shouldSubmitComposerKey } from "../src/ExpertChat.js";

const source = readFileSync(
  new URL("../src/ExpertChat.tsx", import.meta.url),
  "utf8",
);

describe("chat shell interaction boundaries", () => {
  it("retains mobile viewport and safe-area behavior", () => {
    expect(source).toContain("100dvh");
    expect(source).toContain("visualViewport");
    expect(source).toContain("safe-area-inset-bottom");
    expect(source).toContain("ResizeObserver");
  });

  it("submits Enter while retaining Shift+Enter and both IME guards", () => {
    const key = (overrides: Partial<Parameters<typeof shouldSubmitComposerKey>[0]> = {}) =>
      shouldSubmitComposerKey({
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        keyCode: 13,
        ...overrides,
      });

    expect(key()).toBe(true);
    expect(key({ key: "a" })).toBe(false);
    expect(key({ shiftKey: true })).toBe(false);
    expect(key({ isComposing: true })).toBe(false);
    expect(key({ keyCode: 229 })).toBe(false);
    expect(source).toContain("event.nativeEvent.keyCode");
    expect(source).toContain("requestSubmit()");
  });

  it("re-anchors only when a local user submission is accepted", () => {
    const submitStart = source.indexOf("const submit =");
    const keydownStart = source.indexOf("const onComposerKeyDown =");
    const submitSource = source.slice(submitStart, keydownStart);

    expect(submitSource).toContain("if (text.length === 0 || busy) return;");
    expect(submitSource).toContain("followRef.current = true;");
    expect(source.match(/followRef\.current = true;/gu)).toHaveLength(1);
  });
});
