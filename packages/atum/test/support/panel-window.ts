/**
 * A window with only what the panel publisher uses. A real one cannot be used
 * here: jsdom leaves `source` and `origin` empty on posted messages, and those
 * are exactly what the publisher must check.
 */
export const ORIGIN = "https://app.example.test";

export class PanelWindow extends EventTarget {
  readonly location: { origin: string; pathname: string };
  readonly navigation = new EventTarget();
  readonly posted: { readonly message: unknown; readonly targetOrigin: string }[] = [];
  top: unknown = this;

  constructor(pathname = "/", origin = ORIGIN) {
    super();
    this.location = { origin, pathname };
  }

  postMessage(message: unknown, targetOrigin: string): void {
    // A real window clones too, so later changes must not reach the host.
    this.posted.push({ message: structuredClone(message), targetOrigin });
  }

  /** Deliver a message as the browser would. */
  receive(data: unknown, from: { source?: unknown; origin?: string } = {}): void {
    const event = new Event("message");
    Object.defineProperties(event, {
      data: { value: data },
      origin: { value: from.origin ?? this.location.origin },
      source: { value: "source" in from ? from.source : this },
    });
    this.dispatchEvent(event);
  }

  /** The Atum preload's answer to `hello`. */
  ready(nonce: string): void {
    this.receive({ profile: "atum.panel/1", type: "context-ready", nonce });
  }

  /** history.pushState, or a back/forward step inside the page. */
  navigate(pathname: string, kind: "push" | "pop" = "push"): void {
    this.location.pathname = pathname;
    if (kind === "pop") this.dispatchEvent(new Event("popstate"));
    this.navigation.dispatchEvent(new Event("currententrychange"));
  }

  /** Everything posted since the last call. */
  take(): unknown[] {
    return this.posted.splice(0).map(({ message }) => message);
  }
}

export const HELLO = { profile: "atum.panel/1", type: "hello" };

export function contextMessage(nonce: string, path: string, entity?: object): object {
  return {
    profile: "atum.panel/1",
    type: "context",
    nonce,
    context: { path, ...(entity ? { entity } : {}) },
  };
}
