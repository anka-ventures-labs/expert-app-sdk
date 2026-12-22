"use client";

import { useId, type ReactNode } from "react";

/*
 * ExpertSidebar: the shared left rail for single-conversation specialist apps.
 *
 *   header   brand mark + wordmark (+ optional badge) ........ account avatar
 *   nav      labelled sections of rows: icon tile, label, one-line description
 *   footer   primary CTA, secondary CTA beside a utility slot, attribution
 *
 * Domain-agnostic by contract: every word, icon, route and action arrives
 * through props. Styling hooks are the `ex-` classes; the host app supplies
 * the visual theme.
 */

export interface ExpertSidebarItem {
  id: string;
  label: string;
  /** One short line under the label. */
  description?: string;
  icon: ReactNode;
  active?: boolean;
  badge?: string;
  /** Hidden automatically when `commerceFree` is true. */
  commerce?: boolean;
  onSelect(): void;
}

export interface ExpertSidebarSection {
  id: string;
  label: string;
  /** Hidden automatically when `commerceFree` is true. */
  commerce?: boolean;
  items: readonly ExpertSidebarItem[];
}

export interface ExpertSidebarAction {
  label: string;
  /** A quiet trailing figure, such as a remaining balance. */
  detail?: string;
  icon?: ReactNode;
  /** Hidden automatically when `commerceFree` is true. */
  commerce?: boolean;
  onSelect(): void;
}

export interface ExpertSidebarBrand {
  mark: ReactNode;
  name: string;
  /** Tooltip for the lockup. */
  title?: string;
  /** A subtle environment badge (demo, dev). Leave empty in production. */
  badge?: string;
}

export interface ExpertSidebarAccount {
  /** The single character drawn in the avatar circle. */
  initial: string;
  label: string;
  onSelect(): void;
}

export interface ExpertSidebarProps {
  /** `rail` is the fixed desktop column; `drawer` is the phone slide-over. */
  variant: "rail" | "drawer";
  /** When true (embedded host surface), renders nothing. */
  embedded?: boolean;
  /** When true, omits items, sections, and actions tagged `commerce: true`. */
  commerceFree?: boolean;
  /** Accessible name of the navigation landmark. */
  label: string;
  brand: ExpertSidebarBrand;
  account?: ExpertSidebarAccount | null;
  /** Folds the desktop rail away. Only drawn in the rail variant. */
  collapse?: { label: string; icon: ReactNode; onSelect(): void } | null;
  sections: readonly ExpertSidebarSection[];
  primaryAction?: ExpertSidebarAction | null;
  secondaryAction?: ExpertSidebarAction | null;
  /** Compact control placed beside the secondary action (e.g. a theme toggle). */
  utility?: ReactNode;
  /** Small centred footer link. Only https addresses become links. */
  attribution?: { label: string; href: string } | null;
  /** Called after any selection, so a drawer can close itself first. */
  onNavigate?: () => void;
  /** Screen-reader close control for the drawer variant. */
  dismissLabel?: string;
}

const safeHref = (href: string) => (/^https:\/\/[^\s/@]+(\/|$)/i.test(href) ? href : null);

export function ExpertAvatarButton({
  initial,
  label,
  onSelect,
  className = "",
}: ExpertSidebarAccount & { className?: string }) {
  return (
    <button
      type="button"
      className={`ex-avatar${className ? ` ${className}` : ""}`}
      aria-label={label}
      title={label}
      onClick={onSelect}
    >
      <span aria-hidden="true">{initial.trim().charAt(0).toUpperCase() || "·"}</span>
    </button>
  );
}

function ActionButton({
  action,
  tone,
  onNavigate,
}: {
  action: ExpertSidebarAction;
  tone: "primary" | "soft";
  onNavigate?: (() => void) | undefined;
}) {
  return (
    <button
      type="button"
      className={`ex-cta ex-cta-${tone}`}
      onClick={() => {
        onNavigate?.();
        action.onSelect();
      }}
    >
      {action.icon ? <span className="ex-cta-icon">{action.icon}</span> : null}
      <span className="ex-cta-label">{action.label}</span>
      {action.detail ? <small className="ex-cta-detail">{action.detail}</small> : null}
    </button>
  );
}

export function ExpertSidebar({
  variant,
  embedded = false,
  commerceFree = false,
  label,
  brand,
  account,
  collapse,
  sections,
  primaryAction,
  secondaryAction,
  utility,
  attribution,
  onNavigate,
  dismissLabel,
}: ExpertSidebarProps) {
  const select = (run: () => void) => () => {
    onNavigate?.();
    run();
  };
  const href = attribution ? safeHref(attribution.href) : null;
  const ids = useId();

  if (embedded) return null;

  const visibleSections = sections
    .filter((section) => !(commerceFree && section.commerce))
    .map((section) => ({
      ...section,
      items: commerceFree
        ? section.items.filter((item) => !item.commerce)
        : section.items,
    }))
    .filter((section) => section.items.length > 0);
  const visiblePrimary =
    primaryAction && !(commerceFree && primaryAction.commerce)
      ? primaryAction
      : null;
  const visibleSecondary =
    secondaryAction && !(commerceFree && secondaryAction.commerce)
      ? secondaryAction
      : null;

  return (
    <div
      className="ex-sidebar"
      data-variant={variant}
      data-commerce-free={commerceFree ? "true" : undefined}
    >
      <header className="ex-sidebar-head">
        <p className="ex-brand" title={brand.title}>
          <span className="ex-brand-mark">{brand.mark}</span>
          <span className="ex-brand-name">{brand.name}</span>
          {brand.badge ? <small className="ex-brand-badge">{brand.badge}</small> : null}
        </p>
        <span className="ex-sidebar-head-tools">
          {variant === "rail" && collapse ? (
            <button
              type="button"
              className="ex-collapse"
              aria-label={collapse.label}
              title={collapse.label}
              onClick={collapse.onSelect}
            >
              {collapse.icon}
            </button>
          ) : null}
          {account ? <ExpertAvatarButton {...account} onSelect={select(account.onSelect)} /> : null}
        </span>
      </header>

      <nav className="ex-sidebar-nav" aria-label={label}>
        {visibleSections.map((section) => (
            <section key={section.id} className="ex-section" aria-labelledby={`${ids}-${section.id}`}>
              <h2 id={`${ids}-${section.id}`} className="ex-section-label">
                {section.label}
              </h2>
              <ul>
                {section.items.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="ex-nav-row"
                      data-item={item.id}
                      aria-current={item.active ? "page" : undefined}
                      onClick={select(item.onSelect)}
                    >
                      <span className="ex-nav-icon">{item.icon}</span>
                      <span className="ex-nav-text">
                        <b>
                          {item.label}
                          {item.badge ? <small className="ex-nav-badge">{item.badge}</small> : null}
                        </b>
                        {item.description ? <small>{item.description}</small> : null}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
      </nav>

      <footer className="ex-sidebar-foot">
        {visiblePrimary ? <ActionButton action={visiblePrimary} tone="primary" onNavigate={onNavigate} /> : null}
        {visibleSecondary || utility ? (
          <div className="ex-cta-row">
            {visibleSecondary ? <ActionButton action={visibleSecondary} tone="soft" onNavigate={onNavigate} /> : null}
            {utility}
          </div>
        ) : null}
        {attribution ? (
          <p className="ex-attribution">
            {href ? (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {attribution.label}
              </a>
            ) : (
              <span>{attribution.label}</span>
            )}
          </p>
        ) : null}
        {variant === "drawer" && dismissLabel ? (
          <button type="button" className="ex-dismiss" onClick={() => onNavigate?.()}>
            {dismissLabel}
          </button>
        ) : null}
      </footer>
    </div>
  );
}
