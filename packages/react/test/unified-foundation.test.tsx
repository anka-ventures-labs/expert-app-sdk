import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  ExpertAppShell,
  ExpertChat,
  ExpertSidebar,
  computeChatViewportHeight,
  computeKeyboardOpen,
  createExpertChatController,
  detectEmbeddedSurface,
  lockBodyScroll,
  useMobileChatViewport,
  type ChatExecutionEvent,
  type ChatMessagePart,
} from "../src/index.js";

const noop = () => undefined;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("embedded & commerceFree shell/sidebar + surface detection", () => {
  it("hides sidebar rail and topbar chrome when ExpertAppShell is embedded", () => {
    const html = renderToStaticMarkup(
      <ExpertAppShell
        embedded
        commerceFree
        embeddedHeader={<div data-compact-bar="true">Entity</div>}
        collapsed={false}
        onCollapsedChange={noop}
        renderSidebar={() => <div data-should-not-render="true">Sidebar</div>}
        topBar={{ menuIcon: <span>=</span>, brand: <span>App</span> }}
        labels={{
          openMenu: "Open menu",
          expandSidebar: "Expand",
          drawer: "Drawer",
        }}
      >
        <div data-main-content="true">Panel Body</div>
      </ExpertAppShell>,
    );

    expect(html).toContain('data-embedded="true"');
    expect(html).toContain('data-commerce-free="true"');
    expect(html).toContain('data-sidebar="hidden"');
    expect(html).not.toContain("data-should-not-render");
    expect(html).not.toContain("ex-topbar");
    expect(html).toContain('data-compact-bar="true"');
    expect(html).toContain("Panel Body");
  });

  it("hides ExpertSidebar when embedded and filters commerce sections/items/CTAs when commerceFree", () => {
    const embeddedHtml = renderToStaticMarkup(
      <ExpertSidebar
        variant="rail"
        embedded
        label="Nav"
        brand={{ mark: <span>A</span>, name: "App" }}
        sections={[]}
      />,
    );
    expect(embeddedHtml).toBe("");

    const commerceFreeHtml = renderToStaticMarkup(
      <ExpertSidebar
        variant="rail"
        commerceFree
        label="Nav"
        brand={{ mark: <span>A</span>, name: "App" }}
        sections={[
          {
            id: "main",
            label: "Main",
            items: [
              { id: "chat", label: "Chat", icon: <span>C</span>, onSelect: noop },
              {
                id: "billing-item",
                label: "Upgrade Plan",
                icon: <span>$</span>,
                commerce: true,
                onSelect: noop,
              },
            ],
          },
          {
            id: "store",
            label: "Store",
            commerce: true,
            items: [
              { id: "packs", label: "Packs", icon: <span>P</span>, onSelect: noop },
            ],
          },
        ]}
        primaryAction={{ label: "Top up", commerce: true, onSelect: noop }}
        secondaryAction={{ label: "Help", onSelect: noop }}
      />,
    );

    expect(commerceFreeHtml).toContain('data-commerce-free="true"');
    expect(commerceFreeHtml).toContain("Chat");
    expect(commerceFreeHtml).toContain("Help");
    expect(commerceFreeHtml).not.toContain("Upgrade Plan");
    expect(commerceFreeHtml).not.toContain("Store");
    expect(commerceFreeHtml).not.toContain("Top up");
  });

  it("detects embedded surface from session surface, query string, or cookies", () => {
    expect(detectEmbeddedSurface({ surface: "atum_panel" })).toBe(true);
    expect(detectEmbeddedSurface({ surface: "atum_reader" })).toBe(true);
    expect(detectEmbeddedSurface({ surface: "web", search: "?embedded=1" })).toBe(true);
    expect(
      detectEmbeddedSurface({
        surface: "web",
        search: "",
        cookie: "foo=1; nobitax_atum_embedded=1",
        cookieNames: ["nobitax_atum_embedded"],
      }),
    ).toBe(true);
    expect(
      detectEmbeddedSurface({
        surface: "web",
        search: "?tab=chat",
        cookie: "other=1",
      }),
    ).toBe(false);
  });
});

describe("mobile viewport & body scroll lock helpers", () => {
  it("computes keyboard state, viewport height, and SSR-safe hook/lock", () => {
    expect(computeChatViewportHeight(844, 520)).toBe(520);
    expect(
      computeKeyboardOpen({
        layoutHeight: 844,
        visualHeight: 520,
        visualOffsetTop: 0,
        largestViewportHeight: 844,
        textInputFocused: true,
      }),
    ).toBe(true);
    expect(
      computeKeyboardOpen({
        layoutHeight: 844,
        visualHeight: 810,
        visualOffsetTop: 0,
        largestViewportHeight: 844,
        textInputFocused: false,
      }),
    ).toBe(false);

    // SSR no-op lock
    const release = lockBodyScroll();
    expect(() => release()).not.toThrow();

    // SSR hook renders cleanly with keyboardOpen=false
    function Probe() {
      const { keyboardOpen } = useMobileChatViewport(true);
      return <div data-kb={String(keyboardOpen)} />;
    }
    expect(renderToStaticMarkup(<Probe />)).toContain('data-kb="false"');
  });
});

describe("createExpertChatController status progress & completionOnly mode", () => {
  it("withholds incremental text-deltas in completionOnly mode while updating live status pills", async () => {
    const completion = deferred<{ text?: string; parts?: readonly ChatMessagePart[] }>();
    const listeners = new Set<(event: ChatExecutionEvent) => void>();
    const emit = (event: ChatExecutionEvent) => {
      for (const listener of listeners) listener(event);
    };

    const controller = createExpertChatController({
      completionOnly: true,
      createRequestId: () => "req-1",
      send: () => ({
        completed: completion.promise,
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      }),
    });

    const pending = controller.submit("Check my tax filing");

    // Emit live status progress -> reflected immediately in snapshot and ExpertChat SSR
    emit({
      type: "status",
      stage: "Verifying documents…",
      pills: [
        { id: "vault", label: "Vault scanned", tone: "done" },
        { id: "rules", label: "Evaluating rules", tone: "active" },
      ],
    });
    expect(controller.getSnapshot().statusStage).toBe("Verifying documents…");
    expect(controller.getSnapshot().statusPills).toHaveLength(2);

    const renderedWhilePending = renderToStaticMarkup(
      <ExpertChat controller={controller} />,
    );
    expect(renderedWhilePending).toContain('data-status-progress=""');
    expect(renderedWhilePending).toContain("Verifying documents…");
    expect(renderedWhilePending).toContain("Vault scanned");

    // Emit text-delta in completionOnly mode -> MUST NOT leak into message parts yet
    emit({ type: "text-delta", delta: "unverified draft" });
    expect(controller.getSnapshot().messages[1]?.parts).toEqual([
      { type: "text", text: "" },
    ]);

    completion.resolve({ text: "Verified final response." });
    await pending;

    expect(controller.getSnapshot().statusStage).toBeNull();
    expect(controller.getSnapshot().statusPills).toEqual([]);
    expect(controller.getSnapshot().messages[1]).toMatchObject({
      state: "complete",
      parts: [{ type: "text", text: "Verified final response." }],
    });
  });

  it("allows omitting subscribe() completely when completionOnly is true", async () => {
    const send = vi.fn(() => ({
      completed: Promise.resolve({ text: "Single-shot response" }),
    }));
    const controller = createExpertChatController({
      completionOnly: true,
      createRequestId: () => "req-1",
      send,
    });

    await controller.submit("hello");
    expect(controller.getSnapshot().messages[1]).toMatchObject({
      state: "complete",
      parts: [{ type: "text", text: "Single-shot response" }],
    });
  });
});
