"use client";

import { useEffect, useState } from "react";

type NavigatorWithVirtualKeyboard = Navigator & {
  virtualKeyboard?: {
    overlaysContent: boolean;
  };
};

const DEFAULT_KEYBOARD_THRESHOLD_PX = 120;

export function computeChatViewportHeight(
  layoutHeight: number,
  visualHeight: number,
): number {
  const safeLayoutHeight = Math.max(0, layoutHeight);
  const safeVisualHeight = Math.max(0, visualHeight);
  return Math.round(Math.min(safeLayoutHeight, safeVisualHeight));
}

export function computeKeyboardOpen(input: {
  readonly layoutHeight: number;
  readonly visualHeight: number;
  readonly visualOffsetTop: number;
  readonly largestViewportHeight: number;
  readonly textInputFocused: boolean;
  readonly thresholdPx?: number | undefined;
}): boolean {
  const threshold = input.thresholdPx ?? DEFAULT_KEYBOARD_THRESHOLD_PX;
  const keyboardInset = Math.max(
    0,
    Math.round(input.layoutHeight - input.visualHeight - input.visualOffsetTop),
  );
  return (
    keyboardInset > threshold ||
    (input.textInputFocused &&
      input.largestViewportHeight - input.visualHeight > threshold)
  );
}

export interface UseMobileChatViewportOptions {
  /** CSS custom property prefix (defaults to `"--expert-chat"` -> `--expert-chat-vvh`, `--expert-chat-vvtop`). */
  readonly cssVarPrefix?: string | undefined;
  /** Class toggled on `document.documentElement` while keyboard is open (defaults to `"expert-chat-keyboard-open"`). */
  readonly openClassName?: string | undefined;
  /** Minimum viewport shrinkage in pixels treated as an open soft keyboard (defaults to `120`). */
  readonly thresholdPx?: number | undefined;
}

/**
 * Handle iOS Safari / mobile `visualViewport` keyboard resize cleanly while
 * falling back to CSS `100dvh` whenever the virtual keyboard is dismissed.
 */
export function useMobileChatViewport(
  enabled = true,
  options: UseMobileChatViewportOptions = {},
): { readonly keyboardOpen: boolean } {
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const cssVarPrefix = options.cssVarPrefix ?? "--expert-chat";
  const openClassName = options.openClassName ?? "expert-chat-keyboard-open";
  const thresholdPx = options.thresholdPx ?? DEFAULT_KEYBOARD_THRESHOLD_PX;

  useEffect(() => {
    if (!enabled || typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const root = document.documentElement;
    const viewport = window.visualViewport;
    const navigatorWithKeyboard = navigator as NavigatorWithVirtualKeyboard;
    const previousOverlaysContent =
      navigatorWithKeyboard.virtualKeyboard?.overlaysContent;
    const heightVar = `${cssVarPrefix}-vvh`;
    const topVar = `${cssVarPrefix}-vvtop`;
    let frame = 0;
    let largestViewportHeight = 0;

    if (navigatorWithKeyboard.virtualKeyboard) {
      navigatorWithKeyboard.virtualKeyboard.overlaysContent = false;
    }

    const syncViewport = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const visualHeight = viewport?.height ?? window.innerHeight;
        const visualOffsetTop = viewport ? Math.max(0, viewport.offsetTop) : 0;
        const height = computeChatViewportHeight(window.innerHeight, visualHeight);
        largestViewportHeight = Math.max(largestViewportHeight, visualHeight);
        const activeElement = document.activeElement;
        const textInputFocused =
          activeElement instanceof HTMLInputElement ||
          activeElement instanceof HTMLTextAreaElement;
        const isKeyboardOpen = computeKeyboardOpen({
          layoutHeight: window.innerHeight,
          visualHeight,
          visualOffsetTop,
          largestViewportHeight,
          textInputFocused,
          thresholdPx,
        });

        if (!textInputFocused && !isKeyboardOpen) {
          largestViewportHeight = visualHeight;
        }

        // Pin to visualViewport only while keyboard is open; otherwise hand
        // control back to CSS 100dvh so iOS Safari never leaves dead space.
        if (isKeyboardOpen) {
          root.style.setProperty(heightVar, `${height}px`);
          root.style.setProperty(topVar, `${Math.round(visualOffsetTop)}px`);
        } else {
          root.style.removeProperty(heightVar);
          root.style.removeProperty(topVar);
        }
        root.classList.toggle(openClassName, isKeyboardOpen);
        if (isKeyboardOpen && window.scrollY !== 0) window.scrollTo(0, 0);
        setKeyboardOpen(isKeyboardOpen);
      });
    };

    const handleOrientationChange = () => {
      largestViewportHeight = 0;
      syncViewport();
    };

    syncViewport();
    viewport?.addEventListener("resize", syncViewport);
    viewport?.addEventListener("scroll", syncViewport);
    window.addEventListener("resize", syncViewport);
    window.addEventListener("orientationchange", handleOrientationChange);
    document.addEventListener("focusin", syncViewport);
    document.addEventListener("focusout", syncViewport);

    return () => {
      cancelAnimationFrame(frame);
      viewport?.removeEventListener("resize", syncViewport);
      viewport?.removeEventListener("scroll", syncViewport);
      window.removeEventListener("resize", syncViewport);
      window.removeEventListener("orientationchange", handleOrientationChange);
      document.removeEventListener("focusin", syncViewport);
      document.removeEventListener("focusout", syncViewport);
      root.style.removeProperty(heightVar);
      root.style.removeProperty(topVar);
      root.classList.remove(openClassName);
      if (
        navigatorWithKeyboard.virtualKeyboard &&
        previousOverlaysContent !== undefined
      ) {
        navigatorWithKeyboard.virtualKeyboard.overlaysContent =
          previousOverlaysContent;
      }
    };
  }, [enabled, cssVarPrefix, openClassName, thresholdPx]);

  return { keyboardOpen: enabled ? keyboardOpen : false };
}

let lockCount = 0;
let lockedScrollX = 0;
let lockedScrollY = 0;

export interface LockBodyScrollOptions {
  readonly scrollX?: number | undefined;
  readonly scrollY?: number | undefined;
  /** Class added to `document.documentElement` while locked (defaults to `"expert-scroll-locked"`). */
  readonly lockClassName?: string | undefined;
  /** CSS custom property prefix (defaults to `"--expert-scroll-lock"`). */
  readonly cssVarPrefix?: string | undefined;
}

function applyLockPosition(
  scrollX: number,
  scrollY: number,
  cssVarPrefix: string,
): void {
  const root = document.documentElement;
  lockedScrollX = scrollX;
  lockedScrollY = scrollY;
  root.style.setProperty(`${cssVarPrefix}-left`, `-${scrollX}px`);
  root.style.setProperty(`${cssVarPrefix}-top`, `-${scrollY}px`);
}

/**
 * Lock background scrolling behind a mobile drawer or sheet, including iOS Safari.
 * Reference-counted: nested locks only restore scroll once the last lock releases.
 * Returns an idempotent cleanup function. Safe no-op in SSR.
 */
export function lockBodyScroll(options: LockBodyScrollOptions = {}): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => undefined;
  }

  const root = document.documentElement;
  const lockClassName = options.lockClassName ?? "expert-scroll-locked";
  const cssVarPrefix = options.cssVarPrefix ?? "--expert-scroll-lock";

  if (lockCount === 0) {
    applyLockPosition(
      options.scrollX ?? window.scrollX,
      options.scrollY ?? window.scrollY,
      cssVarPrefix,
    );
    root.classList.add(lockClassName);
  } else if (options.scrollX !== undefined || options.scrollY !== undefined) {
    applyLockPosition(
      options.scrollX ?? lockedScrollX,
      options.scrollY ?? lockedScrollY,
      cssVarPrefix,
    );
  }
  lockCount += 1;

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    lockCount = Math.max(0, lockCount - 1);
    if (lockCount > 0) return;
    root.classList.remove(lockClassName);
    root.style.removeProperty(`${cssVarPrefix}-left`);
    root.style.removeProperty(`${cssVarPrefix}-top`);
    window.scrollTo(lockedScrollX, lockedScrollY);
  };
}
