"use client";

import { useState, type CSSProperties } from "react";

export interface VisualGuideField {
  readonly boxCode?: string;
  readonly label: string;
  readonly value: string;
  readonly highlight?: boolean;
  readonly calloutNumber?: number;
  readonly copyable?: boolean;
}

export interface VisualGuideStep {
  readonly id: string;
  readonly stepNumber: number;
  readonly title: string;
  readonly caption: string;
  readonly appBarTitle: string;
  readonly screenFrame: "phone" | "desktop";
  readonly breadcrumb?: string;
  readonly highlightedButton?: {
    readonly label: string;
    readonly calloutNumber: number;
    readonly note?: string;
  };
  readonly fields?: readonly VisualGuideField[];
}

export interface VisualWalkthroughSpec {
  readonly id: string;
  readonly portalName: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly disclaimer?: string;
  readonly steps: readonly VisualGuideStep[];
}

export interface ExpertVisualWalkthroughProps {
  readonly spec: VisualWalkthroughSpec;
  readonly onCopy?: (value: string, label: string) => void;
  readonly className?: string;
}

const wrapStyle: CSSProperties = {
  marginTop: 12,
  borderRadius: 16,
  border: "1px solid var(--expert-guide-border, rgba(16, 33, 61, 0.16))",
  background: "var(--expert-guide-surface, #FAF7F0)",
  color: "var(--expert-guide-fg, #1B2952)",
  overflow: "hidden",
};
const headerStyle: CSSProperties = {
  padding: "10px 14px",
  background: "var(--expert-guide-header-bg, #26386B)",
  color: "#FFFFFF",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
};
const eyebrowStyle: CSSProperties = { fontSize: 11, fontWeight: 700, letterSpacing: "0.04em", color: "#F6C445", textTransform: "uppercase" };
const stepBadgeStyle: CSSProperties = { fontSize: 11.5, fontWeight: 600, padding: "3px 8px", borderRadius: 999, background: "rgba(255,255,255,0.16)", whiteSpace: "nowrap", flexShrink: 0 };
const stripStyle: CSSProperties = { display: "flex", gap: 6, padding: "8px 12px", overflowX: "auto", borderBottom: "1px solid rgba(27, 41, 82, 0.1)", background: "#FFFFFF" };
const stepPillBase: CSSProperties = { borderRadius: 999, padding: "4px 10px", fontSize: 12, fontWeight: 600, whiteSpace: "nowrap", cursor: "pointer" };
const stepPillActive: CSSProperties = { ...stepPillBase, border: "1px solid #26386B", background: "#26386B", color: "#FFFFFF" };
const stepPillIdle: CSSProperties = { ...stepPillBase, border: "1px solid rgba(27, 41, 82, 0.16)", background: "#FAF7F0", color: "#1B2952" };
const phoneFrameStyle: CSSProperties = { margin: "0 auto", maxWidth: 340, borderRadius: 20, border: "2px solid #1B2952", background: "#FFFFFF", overflow: "hidden", boxShadow: "0 6px 18px rgba(27, 41, 82, 0.1)" };
const desktopFrameStyle: CSSProperties = { ...phoneFrameStyle, maxWidth: "100%", borderRadius: 12 };
const appBarBase: CSSProperties = { padding: "8px 12px", color: "#FFFFFF", fontSize: 12, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "space-between" };
const phoneBarStyle: CSSProperties = { ...appBarBase, background: "#B91C1C" };
const desktopBarStyle: CSSProperties = { ...appBarBase, background: "#1E3A5F" };
const crumbStyle: CSSProperties = { fontSize: 11.5, color: "#475569", background: "#F8FAFC", padding: "5px 8px", borderRadius: 6, border: "1px solid #E2E8F0" };
const calloutBoxStyle: CSSProperties = { border: "2.5px solid #DC2626", borderRadius: 10, padding: "9px 12px", background: "#FEF2F2", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, boxShadow: "0 0 0 3px rgba(220, 38, 38, 0.14)" };
const calloutNumLg: CSSProperties = { width: 22, height: 22, borderRadius: "50%", background: "#DC2626", color: "#FFFFFF", fontSize: 12, fontWeight: 800, display: "inline-grid", placeItems: "center", flexShrink: 0 };
const calloutNumSm: CSSProperties = { width: 18, height: 18, borderRadius: "50%", background: "#DC2626", color: "#FFFFFF", fontSize: 10.5, fontWeight: 800, display: "inline-grid", placeItems: "center" };
const fieldBaseStyle: CSSProperties = { border: "1px solid #CBD5E1", borderRadius: 9, padding: "7px 10px", background: "#F8FAFC" };
const fieldHighlightStyle: CSSProperties = { border: "2px solid #DC2626", borderRadius: 9, padding: "7px 10px", background: "#FFFBEB", boxShadow: "0 0 0 2px rgba(220, 38, 38, 0.12)" };
const fieldHeaderStyle: CSSProperties = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, fontSize: 11.5, color: "#475569" };
const boxCodeStyle: CSSProperties = { background: "#E2E8F0", padding: "1px 5px", borderRadius: 4, fontWeight: 700, color: "#1B2952" };
const copyBtnBase: CSSProperties = { border: "1px solid #CBD5E1", borderRadius: 6, fontSize: 11, fontWeight: 600, padding: "2px 7px", cursor: "pointer", whiteSpace: "nowrap" };
const copyBtnIdle: CSSProperties = { ...copyBtnBase, background: "#FFFFFF", color: "#1B2952" };
const copyBtnDone: CSSProperties = { ...copyBtnBase, background: "#16A34A", color: "#FFFFFF" };
const fieldValueStyle: CSSProperties = { marginTop: 4, fontSize: 14, fontWeight: 700, color: "#0F172A", fontVariantNumeric: "tabular-nums" };
const navRowStyle: CSSProperties = { marginTop: 10, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 };
const prevBtnBase: CSSProperties = { borderRadius: 999, padding: "5px 12px", fontSize: 12, fontWeight: 600, border: "1px solid rgba(27, 41, 82, 0.2)", background: "#FFFFFF", color: "#1B2952" };
const nextBtnBase: CSSProperties = { borderRadius: 999, padding: "5px 12px", fontSize: 12, fontWeight: 700, border: "none", background: "#F6C445", color: "#1B2952" };

/**
 * Interactive annotated external-app screen mockup walkthrough rendered inside chat
 * (e.g. eTax Mobile, HTKK, Shopee Seller Centre, TikTok Shop) with bold red callout
 * rectangles, numbered step badges, pre-filled user values, and 1-tap copy buttons.
 */
export function ExpertVisualWalkthrough({ spec, onCopy, className }: ExpertVisualWalkthroughProps) {
  const [stepIndex, setStepIndex] = useState(0);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  if (!spec.steps || spec.steps.length === 0) return null;
  const active = spec.steps[Math.min(stepIndex, spec.steps.length - 1)]!;
  const isPhone = active.screenFrame === "phone";
  const atStart = stepIndex === 0;
  const atEnd = stepIndex >= spec.steps.length - 1;

  async function handleCopy(key: string, value: string, label: string) {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      }
    } catch {
      /* host fallback via onCopy */
    }
    setCopiedKey(key);
    onCopy?.(value, label);
    if (typeof window !== "undefined") {
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    }
  }

  return (
    <div className={className} style={wrapStyle} role="region" aria-label={spec.title}>
      <div style={headerStyle}>
        <div style={{ minWidth: 0 }}>
          <div style={eyebrowStyle}>{spec.portalName} · Hướng dẫn trực quan</div>
          <div style={{ fontSize: 13.5, fontWeight: 700, marginTop: 1 }}>{spec.title}</div>
        </div>
        <span style={stepBadgeStyle}>
          Bước {active.stepNumber}/{spec.steps.length}
        </span>
      </div>

      {spec.steps.length > 1 ? (
        <div style={stripStyle}>
          {spec.steps.map((s, idx) => (
            <button key={s.id} type="button" onClick={() => setStepIndex(idx)} style={idx === stepIndex ? stepPillActive : stepPillIdle}>
              {s.stepNumber}. {s.title}
            </button>
          ))}
        </div>
      ) : null}

      <div style={{ padding: 12 }}>
        <div style={isPhone ? phoneFrameStyle : desktopFrameStyle}>
          <div style={isPhone ? phoneBarStyle : desktopBarStyle}>
            <span>{active.appBarTitle}</span>
            <span style={{ opacity: 0.78, fontSize: 10.5 }}>{isPhone ? "App" : "Web / Phần mềm"}</span>
          </div>

          <div style={{ padding: 12, display: "grid", gap: 10 }}>
            {active.breadcrumb ? <div style={crumbStyle}>{active.breadcrumb}</div> : null}

            {active.highlightedButton ? (
              <div style={{ position: "relative", paddingTop: 6 }}>
                <div style={calloutBoxStyle}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={calloutNumLg}>{active.highlightedButton.calloutNumber}</span>
                    <span style={{ fontWeight: 700, fontSize: 13, color: "#991B1B" }}>{active.highlightedButton.label}</span>
                  </div>
                  <span style={{ fontSize: 11, fontWeight: 700, color: "#DC2626", whiteSpace: "nowrap" }}>← Bấm vào đây</span>
                </div>
                {active.highlightedButton.note ? (
                  <div style={{ fontSize: 11.5, color: "#64748B", marginTop: 4 }}>{active.highlightedButton.note}</div>
                ) : null}
              </div>
            ) : null}

            {active.fields && active.fields.length > 0 ? (
              <div style={{ display: "grid", gap: 8 }}>
                {active.fields.map((f, fIdx) => {
                  const key = `${active.id}:${fIdx}`;
                  const isCopied = copiedKey === key;
                  return (
                    <div key={key} style={f.highlight ? fieldHighlightStyle : fieldBaseStyle}>
                      <div style={fieldHeaderStyle}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                          {f.calloutNumber ? <span style={calloutNumSm}>{f.calloutNumber}</span> : null}
                          {f.boxCode ? <code style={boxCodeStyle}>{f.boxCode}</code> : null}
                          <span>{f.label}</span>
                        </span>
                        {f.copyable !== false ? (
                          <button type="button" onClick={() => void handleCopy(key, f.value, f.label)} style={isCopied ? copyBtnDone : copyBtnIdle}>
                            {isCopied ? "Đã chép ✓" : "Chép"}
                          </button>
                        ) : null}
                      </div>
                      <div style={fieldValueStyle}>{f.value}</div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>

        <p style={{ margin: "10px 2px 0", fontSize: 12.5, lineHeight: 1.45, color: "#334155" }}>
          <strong>Thao tác:</strong> {active.caption}
        </p>

        {spec.steps.length > 1 ? (
          <div style={navRowStyle}>
            <button
              type="button"
              disabled={atStart}
              onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
              style={{ ...prevBtnBase, opacity: atStart ? 0.45 : 1, cursor: atStart ? "default" : "pointer" }}
            >
              ← Bước trước
            </button>
            <button
              type="button"
              disabled={atEnd}
              onClick={() => setStepIndex((i) => Math.min(spec.steps.length - 1, i + 1))}
              style={{ ...nextBtnBase, opacity: atEnd ? 0.45 : 1, cursor: atEnd ? "default" : "pointer" }}
            >
              Bước tiếp theo →
            </button>
          </div>
        ) : null}

        <div style={{ marginTop: 8, fontSize: 11, color: "#64748B" }}>
          {spec.disclaimer ?? "Mô phỏng màn hình hướng dẫn thao tác — vị trí nút có thể thay đổi nhẹ theo phiên bản ứng dụng."}
        </div>
      </div>
    </div>
  );
}
