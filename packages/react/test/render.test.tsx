import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ExpertChat,
  createExpertChatController,
  shouldFollowTranscript,
  type ChatMessage,
} from "../src/index.js";

function controllerWith(messages: readonly ChatMessage[]) {
  return createExpertChatController({
    initialMessages: messages,
    send: () => {
      throw new Error("not used");
    },
  });
}

describe("ExpertChat", () => {
  it("renders an accessible transcript, composer and branded labels", () => {
    const html = renderToStaticMarkup(
      <ExpertChat
        controller={controllerWith([])}
        emptyState={<p>Ask your first question.</p>}
        labels={{
          title: "Ask a specialist",
          transcript: "Expert transcript",
          composer: "Your question",
          send: "Ask",
        }}
      />,
    );

    expect(html).toContain('aria-label="Ask a specialist"');
    expect(html).toContain('role="log"');
    expect(html).toContain('aria-label="Expert transcript"');
    expect(html).toContain("Ask your first question.");
    expect(html).toContain("Your question");
    expect(html).toContain(">Ask<");
  });

  it("renders rich parts without raw HTML or unsafe URLs", () => {
    const html = renderToStaticMarkup(
      <ExpertChat
        controller={controllerWith([
          {
            id: "assistant-1",
            requestId: "request-1",
            role: "assistant",
            state: "complete",
            parts: [
              { type: "text", text: "<script>alert(1)</script>" },
              {
                type: "link",
                href: "https://example.com/report",
                label: "Open report",
              },
              {
                type: "link",
                href: "javascript:alert(1)",
                label: "Unsafe link",
              },
              {
                type: "link",
                href: "//external.example/report",
                label: "Protocol-relative link",
              },
              {
                type: "link",
                href: "/\\evil.example/report",
                label: "Backslash link",
              },
              {
                type: "link",
                href: "/unsafe\u0000path",
                label: "Control link",
              },
              {
                type: "link",
                href: "readings/2?view=full#details",
                label: "Relative report",
              },
              {
                type: "link",
                href: "?view=summary",
                label: "Query state",
              },
              {
                type: "link",
                href: "#details",
                label: "Section details",
              },
              {
                type: "link",
                href: "https://example.com/reports/a%2Fb",
                label: "Encoded external path",
              },
              {
                type: "image",
                src: "https://example.com/card.png",
                alt: "Reading card",
              },
              {
                type: "image",
                src: "/%2f%2fevil.example/card.png",
                alt: "Encoded authority image",
              },
              {
                type: "card",
                title: "Full reading",
                body: "Ready to view",
                href: "/readings/1",
                actionLabel: "View",
              },
              {
                type: "card",
                title: "Unsafe card",
                href: "/%5cevil.example/report",
                actionLabel: "Unsafe action",
              },
            ],
          },
        ])}
      />,
    );

    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("//external.example");
    expect(html).not.toContain('href="/\\evil.example/report"');
    expect(html).not.toContain("unsafe\u0000path");
    expect(html).not.toContain("Encoded authority image");
    expect(html).not.toContain('href="/%5cevil.example/report"');
    expect(html).toContain(
      'href="https://example.com/report" rel="noreferrer noopener" target="_blank"',
    );
    expect(html).toContain('href="readings/2?view=full#details"');
    expect(html).toContain('href="?view=summary"');
    expect(html).toContain('href="#details"');
    expect(html).toContain(
      'href="https://example.com/reports/a%2Fb" rel="noreferrer noopener" target="_blank"',
    );
    expect(html).toContain('alt="Reading card"');
    expect(html).toContain('href="/readings/1"');
    expect(html).not.toContain('href="/readings/1" rel=');
  });

  it("passes opaque host parts to the host renderer in order", () => {
    const html = renderToStaticMarkup(
      <ExpertChat
        controller={controllerWith([
          {
            id: "assistant-1",
            requestId: "request-1",
            role: "assistant",
            state: "complete",
            parts: [
              { type: "text", text: "Your report is ready." },
              {
                type: "host",
                kind: "purchase-report",
                payload: { reportId: "report-1" },
              },
            ],
          },
        ])}
        renderMessagePart={(part) =>
          part.type === "host" ? (
            <button data-host-kind={part.kind}>Open report</button>
          ) : part.type === "text" ? (
            <span>{part.text}</span>
          ) : null
        }
      />,
    );

    expect(html.indexOf("Your report is ready.")).toBeLessThan(
      html.indexOf("Open report"),
    );
    expect(html).toContain('data-host-kind="purchase-report"');
  });

  it("exposes failed and disconnected recovery affordances", () => {
    const controller = controllerWith([
      {
        id: "assistant-1",
        requestId: "request-1",
        role: "assistant",
        state: "failed",
        parts: [{ type: "text", text: "partial" }],
        error: "Connection ended",
      },
    ]);
    controller.setConnection("disconnected");
    const html = renderToStaticMarkup(
      <ExpertChat controller={controller} onReconnect={() => undefined} />,
    );

    expect(html).toContain('data-connection="disconnected"');
    expect(html).toContain("Reconnect");
    expect(html).toContain('role="alert"');
    expect(html).toContain("Try again");
  });
});

describe("shouldFollowTranscript", () => {
  it("follows readers near the bottom and preserves manual upward scroll", () => {
    expect(
      shouldFollowTranscript({ scrollHeight: 1_000, scrollTop: 620, clientHeight: 300 }),
    ).toBe(true);
    expect(
      shouldFollowTranscript({ scrollHeight: 1_000, scrollTop: 300, clientHeight: 300 }),
    ).toBe(false);
  });
});
