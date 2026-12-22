# `@anka-ventures/expert-react`

Private, headless React presentation for the Expert App SDK. It renders a
themeable and accessible chat transcript while the host application retains
authentication, persistence, history, policy, branding and model execution.

```tsx
const controller = createExpertChatController({
  send: ({ text }) => appTurnService.start(text),
});

<ExpertChat
  controller={controller}
  labels={{ title: "Ask a specialist", send: "Send" }}
/>;
```

`send` returns the same structural execution shape exposed by the core runtime:
a best-effort text-delta subscription and a definitive `completed` promise.
Disconnect state never cancels an owned execution. Failed replies can be retried
with a new request identity and an explicit `retryOf` reference.

## Rich content and safety

Stored messages may contain text, links, images and simple cards. The default
renderer permits relative links and HTTP(S) URLs only; it never renders raw HTML.
Applications can replace part rendering, but then own equivalent URL and content
sanitization. Theme through `className`, `style`, or the documented
`--expert-chat-*` CSS custom properties.

Live completion may return ordered rich parts, including opaque `host` parts
for product report, purchase or tool state. The default renderer deliberately
does not interpret those values; `renderMessagePart` is the app-owned authority.
Attachment-only user turns use the same part contract. Runtime errors reach the
diagnostic callback but never become default user-facing copy.

The shell anchors initial history at the bottom, follows streaming and resized
content only while the reader remains near the bottom, and preserves manual
upward scroll. It tracks `visualViewport`, uses `100dvh` as a fallback and keeps
the composer above safe-area insets. Enter submits, Shift+Enter inserts a
newline, and IME composition is never submitted. `focusPolicy` lets a host choose
immediate, after-settle or manual focus for its desktop/mobile behavior.

This package does not fetch history, store messages, authorize users, display a
purchase flow or own retry policy beyond the local failed-reply interaction.
Applications must retain UI journey tests for their branded integration.

## App action cards and panel context

`ExpertActionConfirmCard` shows what the server proposed and sends the user's
decision once, however often they click. A lost answer is shown as unknown, never
as success or failure. `ExpertActionReceipt` (also exported as
`ExpertActionReceiptCard`) shows a finished action with its same-origin link.
Render both from the `expert.action` host part through `renderMessagePart`.
`useActionConfirmation` has the same behavior without markup. Theme them with the
`--expert-action-*` CSS custom properties.

`useAtumPanelContext(entity)` tells Atum's side panel which item the page has
open. It does nothing on the server or outside Atum.

See [App capabilities and actions](https://github.com/anka-ventures-labs/expert-app-sdk/blob/main/docs/app-capabilities.md).

## Shared single-conversation shell (`ExpertAppShell` & `ExpertSidebar`)

Specialist apps in the ecosystem share a single continuous conversation rather
than a multi-thread switcher. `ExpertAppShell` and `ExpertSidebar` provide the
shared responsive chrome (fixed desktop left rail + native modal `<dialog>`
mobile drawer with focus management, top-right account avatar, ordered
labelled sections with automatic omission of empty staff-only sections, and
footer CTA slots) while keeping all copy, icons, routes and styling
(`ex-*` class hooks) owned by the host application.

```tsx
<ExpertAppShell
  collapsed={collapsed}
  onCollapsedChange={setCollapsed}
  renderSidebar={({ variant, dismiss }) => (
    <ExpertSidebar
      variant={variant}
      label="Navigation"
      brand={{ mark: <Logo />, name: "Specialist" }}
      account={{ initial: "M", label: "Account", onSelect: openAccount }}
      sections={sections}
      primaryAction={{ label: "Top up", onSelect: openCredits }}
      onNavigate={dismiss}
    />
  )}
  topBar={{ menuIcon: <MenuIcon /> }}
  labels={{
    openMenu: "Open menu",
    expandSidebar: "Expand sidebar",
    drawer: "Navigation",
  }}
>
  <ExpertChat controller={controller} />
</ExpertAppShell>
```
