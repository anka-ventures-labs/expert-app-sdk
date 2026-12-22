"use client";

import { useEffect, useRef } from "react";
import {
  clearAtumPanelContext,
  publishAtumPanelContext,
  type AtumPanelEntity,
} from "./panel-context.js";

export type { AtumPanelEntity } from "./panel-context.js";

const SETTLE_MS = 120;

/**
 * Tell the Atum side panel which item this page has open, so the bot can
 * understand "how about this?". Pass null while nothing is open.
 *
 * It clears at once when the item changes or the component unmounts, and shares
 * the new item once the page has settled. Outside a top-level Atum panel it
 * does nothing. Use it once per page: the panel holds one item.
 */
export function useAtumPanelContext(entity: AtumPanelEntity | null | undefined): void {
  const shared = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Runs on every commit, because the address can change while the item stays.
  // Only a commit proves that the item still belongs to the current address.
  useEffect(() => {
    const path = window.location.pathname;
    const item = entity
      ? {
          kind: entity.kind,
          id: entity.id,
          ...(entity.label === undefined ? {} : { label: entity.label }),
        }
      : null;
    const key = JSON.stringify([path, item]);
    if (shared.current === key) return;
    if (shared.current !== null) clearAtumPanelContext();
    shared.current = key;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (window.location.pathname === path) publishAtumPanelContext({ entity: item });
    }, SETTLE_MS);
  });

  useEffect(() => {
    // The browser brought the page back from its cache, so nothing re-rendered.
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && shared.current !== null) {
        const [path, item] = JSON.parse(shared.current) as [string, AtumPanelEntity | null];
        if (window.location.pathname === path) publishAtumPanelContext({ entity: item });
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("pageshow", onPageShow);
      clearTimeout(timer.current);
      shared.current = null;
      clearAtumPanelContext();
    };
  }, []);
}
