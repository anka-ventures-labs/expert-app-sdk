"use client";

import type { CSSProperties } from "react";

export type InlineActionChipKind =
  | "upload"
  | "navigate"
  | "offer"
  | "lookup"
  | "consent";

export interface InlineActionChipItem {
  readonly id: string;
  readonly kind: InlineActionChipKind;
  readonly label: string;
  readonly subtitle?: string;
  readonly href?: string;
  readonly tone?: "primary" | "secondary" | "accent";
  readonly payload?: Readonly<Record<string, string>>;
}

export interface ExpertInlineActionsProps {
  readonly actions: readonly InlineActionChipItem[];
  readonly onAction: (action: InlineActionChipItem) => void;
  readonly className?: string;
}

const wrapStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 8,
  marginTop: 10,
};

/**
 * Seamless in-bubble action chips rendered directly inside an assistant reply
 * (e.g., upload missing document immediately, open MST lookup, view matched deliverable,
 * or jump straight to a screen in the app).
 */
export function ExpertInlineActions({
  actions,
  onAction,
  className,
}: ExpertInlineActionsProps) {
  if (!actions || actions.length === 0) return null;

  return (
    <div className={className} style={wrapStyle} role="group" aria-label="Suggested actions">
      {actions.map((action) => {
        const isPrimary = action.tone === "primary";
        const isAccent = action.tone === "accent";
        return (
          <button
            key={action.id}
            type="button"
            data-action-kind={action.kind}
            onClick={() => onAction(action)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "7px 12px",
              borderRadius: 999,
              fontSize: 12.5,
              fontWeight: 600,
              lineHeight: 1.25,
              cursor: "pointer",
              border: isPrimary
                ? "1px solid transparent"
                : "1px solid var(--expert-action-border, rgba(255, 255, 255, 0.22))",
              background: isPrimary
                ? "var(--expert-action-primary-bg, #F6C445)"
                : isAccent
                  ? "var(--expert-action-accent-bg, rgba(246, 196, 69, 0.16))"
                  : "var(--expert-action-bg, rgba(255, 255, 255, 0.1))",
              color: isPrimary
                ? "var(--expert-action-primary-fg, #1B2952)"
                : "var(--expert-action-fg, inherit)",
            }}
          >
            <span>{action.label}</span>
            {action.subtitle ? (
              <span style={{ opacity: 0.78, fontWeight: 500 }}>· {action.subtitle}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
