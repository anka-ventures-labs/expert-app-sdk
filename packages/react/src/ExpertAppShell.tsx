"use client";

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

/*
 * ExpertAppShell: shared application frame for a single long-running conversation.
 *
 *  - desktop (>= desktopQuery): a fixed left rail beside the main canvas. No
 *    top bar steals height; when the rail is folded away a single reopen
 *    button floats in the corner.
 *  - phone: a slim floating top bar (menu, brand, trailing slot) and the same
 *    sidebar as a rounded modal drawer over a scrim. The drawer uses a native
 *    modal <dialog>: focus is trapped, Escape and the scrim close it, and focus
 *    returns to whatever opened it.
 *
 * Domain-agnostic by contract: copy, icons and the sidebar itself arrive
 * through props.
 */

export interface ExpertAppShellSidebarContext {
  variant: "rail" | "drawer";
  /** Closes the drawer. A no-op for the rail. */
  dismiss(): void;
}

export interface ExpertAppShellLabels {
  /** Phone: opens the drawer. */
  openMenu: string;
  /** Desktop: unfolds the collapsed rail. */
  expandSidebar: string;
  /** Accessible name of the drawer dialog. */
  drawer: string;
}

export interface ExpertAppShellProps {
  /** Extra classes on the root, where the host app attaches its theme. */
  className?: string;
  /** When true (e.g. inside an Atum panel), hides sidebar rail, topbar menu, and drawer chrome. */
  embedded?: boolean;
  /** Marks the surface as commerce-free (sets `data-commerce-free="true"`). */
  commerceFree?: boolean;
  /** Optional compact bar rendered above children when `embedded` is true. */
  embeddedHeader?: ReactNode;
  collapsed: boolean;
  onCollapsedChange(next: boolean): void;
  renderSidebar(context: ExpertAppShellSidebarContext): ReactNode;
  topBar: {
    menuIcon: ReactNode;
    /** Centred lockup, phone only. */
    brand?: ReactNode;
    /** Right-hand slot, phone only (an avatar, usually). */
    trailing?: ReactNode;
  };
  labels: ExpertAppShellLabels;
  /** Where the rail replaces the drawer. Keep in step with the host CSS. */
  desktopQuery?: string;
  /** The main canvas: one conversation. */
  children: ReactNode;
  /** Sheets that float over everything (they bring their own modality). */
  overlays?: ReactNode;
}

const DEFAULT_DESKTOP = "(min-width: 1024px)";

function useMedia(query: string) {
  return useSyncExternalStore(
    (callback) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", callback);
      return () => media.removeEventListener("change", callback);
    },
    () => window.matchMedia(query).matches,
    () => true,
  );
}

function ExpertDrawer({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const node = dialog.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (node && !node.open) {
      node.showModal();
      // The panel, not its first control: a tap must not paint a focus ring.
      node.focus();
    }
    return () => {
      node?.close();
      // Synchronous on purpose: a sheet opened from the drawer in the same
      // commit takes focus right after this and must keep it.
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      className="ex-drawer"
      tabIndex={-1}
      aria-label={label}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      onClose={(event) => {
        if (event.target === event.currentTarget && !event.currentTarget.open) onClose();
      }}
      onMouseDown={(event) => {
        // The scrim is the dialog's ::backdrop, which reports the dialog itself.
        // Preventing default stops the browser from dropping focus to <body>
        // right before cleanup restores focus to the opener.
        if (event.target === event.currentTarget) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      {children}
    </dialog>
  );
}

export function ExpertAppShell({
  className = "",
  embedded = false,
  commerceFree = false,
  embeddedHeader,
  collapsed,
  onCollapsedChange,
  renderSidebar,
  topBar,
  labels,
  desktopQuery = DEFAULT_DESKTOP,
  children,
  overlays,
}: ExpertAppShellProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const desktop = useMedia(desktopQuery);
  const drawerShown = !embedded && drawerOpen && !desktop;

  // Growing past the breakpoint or entering embedded mode closes any open drawer.
  useEffect(() => {
    if ((!desktop && !embedded) || !drawerOpen) return;
    const timer = window.setTimeout(() => setDrawerOpen(false), 0);
    return () => window.clearTimeout(timer);
  }, [desktop, embedded, drawerOpen]);

  const dismiss = () => setDrawerOpen(false);
  const menu = () => (desktop ? onCollapsedChange(false) : setDrawerOpen(true));

  return (
    <div
      className={`ex-shell${className ? ` ${className}` : ""}`}
      data-sidebar={embedded ? "hidden" : collapsed ? "closed" : "open"}
      data-drawer={drawerShown ? "open" : "closed"}
      data-embedded={embedded ? "true" : undefined}
      data-commerce-free={commerceFree ? "true" : undefined}
    >
      {!embedded && desktop ? (
        <aside className="ex-rail">{renderSidebar({ variant: "rail", dismiss: () => undefined })}</aside>
      ) : null}
      <main className="ex-main">
        {embedded ? (
          embeddedHeader ?? null
        ) : (
          <header className="ex-topbar">
            <button
              type="button"
              className="ex-menu-btn"
              onClick={menu}
              aria-label={desktop ? labels.expandSidebar : labels.openMenu}
              aria-expanded={desktop ? !collapsed : drawerShown}
            >
              {topBar.menuIcon}
            </button>
            <div className="ex-topbar-brand">{topBar.brand}</div>
            <div className="ex-topbar-trailing">{topBar.trailing}</div>
          </header>
        )}
        {children}
      </main>
      {drawerShown ? (
        <ExpertDrawer label={labels.drawer} onClose={dismiss}>
          {renderSidebar({ variant: "drawer", dismiss })}
        </ExpertDrawer>
      ) : null}
      {overlays}
    </div>
  );
}
