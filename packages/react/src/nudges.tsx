"use client";

import type { CSSProperties } from "react";

export type ExpertNudgeKind =
  | "deliverable_resume"
  | "memory_consent"
  | "alerts_consent"
  | "readiness_gap"
  | "custom";

export interface DeliverableResumeSignal {
  readonly id: string;
  readonly title: string;
  readonly status: "held" | "generating" | "ready" | "failed";
  readonly detail?: string;
  readonly actionLabel?: string;
  readonly href?: string;
}

export interface ExpertNudgeSignals {
  readonly userTurns: number;
  readonly memoryConsentGranted: boolean;
  readonly alertsConsentGranted?: boolean;
  readonly alertsSupported?: boolean;
  readonly requiredDone?: number;
  readonly requiredTotal?: number;
  readonly deliverableResume?: DeliverableResumeSignal | null;
  readonly dismissedIds?: ReadonlySet<string> | readonly string[];
}

export interface ExpertNudgeLabels {
  readonly memoryChipLabel?: string;
  readonly memoryChipAction?: string;
  readonly alertsChipLabel?: string;
  readonly alertsChipAction?: string;
  readonly readinessChipLabel?: (done: number, total: number) => string;
  readonly readinessChipAction?: string;
  readonly dismissLabel?: string;
  readonly deliverableActionLabel?: (status: DeliverableResumeSignal["status"]) => string;
}

export interface ExpertNudgeItem {
  readonly id: string;
  readonly kind: ExpertNudgeKind;
  readonly slot: "banner" | "chip";
  readonly tone: "info" | "accent" | "warning" | "success";
  readonly label: string;
  readonly detail?: string;
  readonly actionLabel: string;
  readonly href?: string;
  readonly deliverableId?: string;
}

const DEFAULT_LABELS: Required<ExpertNudgeLabels> = {
  memoryChipLabel: "Cho phép ghi nhớ dài hạn để trợ lý nhớ bối cảnh giữa các phiên",
  memoryChipAction: "Bật ghi nhớ",
  alertsChipLabel: "Nhận nhắc hạn quan trọng cho hồ sơ của bạn",
  alertsChipAction: "Bật nhắc hạn",
  readinessChipLabel: (done, total) => `Hồ sơ đạt ${done}/${total} chứng từ bắt buộc`,
  readinessChipAction: "Bổ sung",
  dismissLabel: "Ẩn gợi ý",
  deliverableActionLabel: (status) => {
    if (status === "ready") return "Mở hồ sơ";
    if (status === "held") return "Bổ sung & tiếp tục";
    if (status === "failed") return "Kiểm tra";
    return "Xem tiến độ";
  },
};

function toDismissedSet(
  input?: ReadonlySet<string> | readonly string[],
): Set<string> {
  if (!input) return new Set();
  return input instanceof Set ? new Set(input) : new Set(input);
}

/**
 * Pure priority selector for contextual chat nudges.
 * Enforces non-overlapping display: at most 1 top banner (`deliverable_resume`)
 * and at most 2 compact chips (`memory_consent`, `alerts_consent`, `readiness_gap`).
 */
export function selectActiveNudges(
  signals: ExpertNudgeSignals,
  labels: ExpertNudgeLabels = {},
  maxChips: number = 2,
): readonly ExpertNudgeItem[] {
  const L = { ...DEFAULT_LABELS, ...labels };
  const dismissed = toDismissedSet(signals.dismissedIds);
  const items: ExpertNudgeItem[] = [];

  if (signals.deliverableResume) {
    const d = signals.deliverableResume;
    const id = `deliverable_resume:${d.id}:${d.status}`;
    if (!dismissed.has(id)) {
      items.push({
        id,
        kind: "deliverable_resume",
        slot: "banner",
        tone:
          d.status === "ready"
            ? "success"
            : d.status === "failed" || d.status === "held"
              ? "warning"
              : "info",
        label: d.title,
        ...(d.detail !== undefined ? { detail: d.detail } : {}),
        actionLabel: d.actionLabel ?? L.deliverableActionLabel(d.status),
        ...(d.href !== undefined ? { href: d.href } : {}),
        deliverableId: d.id,
      });
    }
  }

  const chips: ExpertNudgeItem[] = [];

  if (
    !signals.memoryConsentGranted &&
    signals.userTurns >= 1 &&
    !dismissed.has("memory_consent")
  ) {
    chips.push({
      id: "memory_consent",
      kind: "memory_consent",
      slot: "chip",
      tone: "accent",
      label: L.memoryChipLabel,
      actionLabel: L.memoryChipAction,
    });
  }

  if (
    typeof signals.requiredTotal === "number" &&
    signals.requiredTotal > 0 &&
    typeof signals.requiredDone === "number" &&
    signals.requiredDone < signals.requiredTotal &&
    !dismissed.has("readiness_gap")
  ) {
    chips.push({
      id: "readiness_gap",
      kind: "readiness_gap",
      slot: "chip",
      tone: "warning",
      label: L.readinessChipLabel(signals.requiredDone, signals.requiredTotal),
      actionLabel: L.readinessChipAction,
    });
  }

  if (
    signals.alertsSupported &&
    signals.alertsConsentGranted === false &&
    signals.userTurns >= 2 &&
    !dismissed.has("alerts_consent")
  ) {
    chips.push({
      id: "alerts_consent",
      kind: "alerts_consent",
      slot: "chip",
      tone: "info",
      label: L.alertsChipLabel,
      actionLabel: L.alertsChipAction,
    });
  }

  return [...items, ...chips.slice(0, Math.max(0, maxChips))];
}

export interface ExpertNudgeBarProps {
  readonly items: readonly ExpertNudgeItem[];
  readonly busyId?: string | null;
  readonly dismissLabel?: string;
  readonly className?: string;
  readonly onAction: (item: ExpertNudgeItem) => void;
  readonly onDismiss?: (id: string) => void;
}

const barStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 8,
};

const chipsWrapStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 6,
};

export function ExpertNudgeBar({
  items,
  busyId = null,
  dismissLabel = DEFAULT_LABELS.dismissLabel,
  className,
  onAction,
  onDismiss,
}: ExpertNudgeBarProps) {
  if (items.length === 0) return null;

  const banners = items.filter((item) => item.slot === "banner");
  const chips = items.filter((item) => item.slot === "chip");

  return (
    <div
      className={className}
      style={barStyle}
      role="region"
      aria-label="Contextual suggestions"
    >
      {banners.map((banner) => {
        const busy = busyId === banner.id;
        return (
          <div
            key={banner.id}
            data-nudge-kind={banner.kind}
            data-nudge-tone={banner.tone}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              padding: "10px 12px",
              borderRadius: 14,
              border: "1px solid var(--expert-nudge-border, rgba(16, 33, 61, 0.14))",
              background: "var(--expert-nudge-bg, rgba(255, 255, 255, 0.92))",
              color: "var(--expert-nudge-fg, #10213D)",
              fontSize: 13,
            }}
          >
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontWeight: 600, lineHeight: 1.3 }}>{banner.label}</div>
              {banner.detail ? (
                <div
                  style={{
                    fontSize: 12,
                    opacity: 0.78,
                    marginTop: 2,
                    lineHeight: 1.35,
                  }}
                >
                  {banner.detail}
                </div>
              ) : null}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                disabled={busy}
                onClick={() => onAction(banner)}
                style={{
                  border: "none",
                  borderRadius: 999,
                  padding: "6px 12px",
                  fontSize: 12.5,
                  fontWeight: 600,
                  cursor: busy ? "wait" : "pointer",
                  whiteSpace: "nowrap",
                  background: "var(--expert-nudge-cta-bg, #10213D)",
                  color: "var(--expert-nudge-cta-fg, #FFFFFF)",
                }}
              >
                {busy ? "…" : banner.actionLabel}
              </button>
              {onDismiss ? (
                <button
                  type="button"
                  aria-label={dismissLabel}
                  onClick={() => onDismiss(banner.id)}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "inherit",
                    opacity: 0.6,
                    cursor: "pointer",
                    fontSize: 15,
                    lineHeight: 1,
                    padding: "4px 6px",
                  }}
                >
                  ×
                </button>
              ) : null}
            </div>
          </div>
        );
      })}

      {chips.length > 0 ? (
        <div style={chipsWrapStyle}>
          {chips.map((chip) => {
            const busy = busyId === chip.id;
            return (
              <div
                key={chip.id}
                data-nudge-kind={chip.kind}
                data-nudge-tone={chip.tone}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "6px 10px 6px 12px",
                  borderRadius: 999,
                  border: "1px solid var(--expert-chip-border, rgba(16, 33, 61, 0.16))",
                  background: "var(--expert-chip-bg, rgba(255, 255, 255, 0.9))",
                  color: "var(--expert-chip-fg, #10213D)",
                  fontSize: 12.5,
                  maxWidth: "100%",
                }}
              >
                <span
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {chip.label}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onAction(chip)}
                  style={{
                    border: "none",
                    borderRadius: 999,
                    padding: "4px 10px",
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: busy ? "wait" : "pointer",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                    background: "var(--expert-chip-cta-bg, #F2B705)",
                    color: "var(--expert-chip-cta-fg, #10213D)",
                  }}
                >
                  {busy ? "…" : chip.actionLabel}
                </button>
                {onDismiss ? (
                  <button
                    type="button"
                    aria-label={dismissLabel}
                    onClick={() => onDismiss(chip.id)}
                    style={{
                      border: "none",
                      background: "transparent",
                      color: "inherit",
                      opacity: 0.55,
                      cursor: "pointer",
                      fontSize: 14,
                      lineHeight: 1,
                      padding: "0 2px",
                      flexShrink: 0,
                    }}
                  >
                    ×
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
