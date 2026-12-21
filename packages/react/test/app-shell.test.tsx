import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ExpertAppShell,
  ExpertAvatarButton,
  ExpertSidebar,
  type ExpertSidebarSection,
} from "../src/index.js";

const noop = () => undefined;

const sampleSections: readonly ExpertSidebarSection[] = [
  {
    id: "primary",
    label: "Primary",
    items: [
      {
        id: "chat",
        label: "Chat",
        description: "Continuous thread",
        icon: <span>C</span>,
        active: true,
        onSelect: noop,
      },
      {
        id: "library",
        label: "Library",
        description: "Saved reference",
        icon: <span>L</span>,
        onSelect: noop,
      },
    ],
  },
  {
    id: "features",
    label: "Features",
    items: [
      {
        id: "reports",
        label: "Reports",
        description: "Generated briefs",
        badge: "Beta",
        icon: <span>R</span>,
        onSelect: noop,
      },
    ],
  },
  {
    id: "empty-staff",
    label: "Internal",
    items: [],
  },
];

describe("ExpertSidebar", () => {
  it("renders header brand, top-right avatar, non-empty sections in order, and footer CTAs", () => {
    const html = renderToStaticMarkup(
      <ExpertSidebar
        variant="rail"
        label="Specialist navigation"
        brand={{ mark: <span>S</span>, name: "Specialist", badge: "Beta" }}
        account={{ initial: "a", label: "Account", onSelect: noop }}
        collapse={{ label: "Collapse rail", icon: <span>&lt;</span>, onSelect: noop }}
        sections={sampleSections}
        primaryAction={{ label: "Top up", detail: "12 left", onSelect: noop }}
        secondaryAction={{ label: "Connect", onSelect: noop }}
        utility={<button type="button">Theme</button>}
        attribution={{ label: "Specialist · Platform", href: "https://example.com" }}
      />,
    );

    expect(html).toContain('data-variant="rail"');
    expect(html).toContain('aria-label="Specialist navigation"');
    expect(html).toContain('aria-label="Account"');
    expect(html).toContain(">A<");
    expect(html).toContain('aria-label="Collapse rail"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("Primary");
    expect(html).toContain("Features");
    expect(html.indexOf("Primary")).toBeLessThan(html.indexOf("Features"));
    // Empty sections are omitted automatically (e.g. staff-only sections for non-staff users)
    expect(html).not.toContain("Internal");
    expect(html).toContain("Top up");
    expect(html).toContain("12 left");
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it("refuses non-HTTPS attribution URLs and hides collapse button in drawer variant", () => {
    const html = renderToStaticMarkup(
      <ExpertSidebar
        variant="drawer"
        label="Navigation"
        brand={{ mark: <span>S</span>, name: "Specialist" }}
        collapse={{ label: "Collapse rail", icon: <span>&lt;</span>, onSelect: noop }}
        sections={sampleSections}
        attribution={{ label: "Untrusted", href: "javascript:alert(1)" }}
        dismissLabel="Close menu"
      />,
    );

    expect(html).toContain('data-variant="drawer"');
    expect(html).not.toContain("Collapse rail");
    expect(html).not.toContain("javascript:");
    expect(html).toContain("<span>Untrusted</span>");
    expect(html).toContain("Close menu");
  });

  it("normalizes empty avatar initial to a fallback glyph", () => {
    const html = renderToStaticMarkup(
      <ExpertAvatarButton initial="   " label="Profile" onSelect={noop} />,
    );
    expect(html).toContain('aria-label="Profile"');
    expect(html).toContain(">·<");
  });
});

describe("ExpertAppShell", () => {
  it("renders the desktop rail, main canvas, topbar controls, and overlays", () => {
    const html = renderToStaticMarkup(
      <ExpertAppShell
        className="host-theme"
        collapsed={false}
        onCollapsedChange={noop}
        renderSidebar={({ variant }) => <div data-rendered-variant={variant}>Sidebar</div>}
        topBar={{
          menuIcon: <span>=</span>,
          brand: <span>Host</span>,
          trailing: <span>Av</span>,
        }}
        labels={{
          openMenu: "Open menu",
          expandSidebar: "Expand sidebar",
          drawer: "Navigation drawer",
        }}
        overlays={<div data-overlay="sheet" />}
      >
        <div data-canvas="thread">Conversation</div>
      </ExpertAppShell>,
    );

    expect(html).toContain('class="ex-shell host-theme"');
    expect(html).toContain('data-sidebar="open"');
    expect(html).toContain('data-drawer="closed"');
    expect(html).toContain('data-rendered-variant="rail"');
    expect(html).toContain('aria-label="Expand sidebar"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('data-canvas="thread"');
    expect(html).toContain('data-overlay="sheet"');
  });

  it("reflects collapsed rail state in data attributes and aria-expanded", () => {
    const html = renderToStaticMarkup(
      <ExpertAppShell
        collapsed={true}
        onCollapsedChange={noop}
        renderSidebar={() => <div>Sidebar</div>}
        topBar={{ menuIcon: <span>=</span> }}
        labels={{
          openMenu: "Open menu",
          expandSidebar: "Expand sidebar",
          drawer: "Navigation drawer",
        }}
      >
        <div>Conversation</div>
      </ExpertAppShell>,
    );

    expect(html).toContain('data-sidebar="closed"');
    expect(html).toContain('aria-expanded="false"');
  });
});
