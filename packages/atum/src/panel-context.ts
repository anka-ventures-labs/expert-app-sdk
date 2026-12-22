/**
 * Browser side of the Atum side panel's `atum.panel/1` context exchange: tells
 * the Atum app which item of this page the user is looking at, so the bot can
 * understand "how about this?".
 *
 * Pure browser code: no import, no Node built-in and no effect on load. The
 * React package ships an exact copy of this file, made by
 * scripts/build-panel-context.mjs. Edit it here only.
 *
 * Everything sent is a hint from the user's own device. It never proves who the
 * user is or what they may do.
 */

export interface AtumPanelEntity {
  /** `^[a-z][a-z0-9_]{0,31}$`, e.g. "report" or "ticker". */
  readonly kind: string;
  /** Opaque id, `^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`. The server must still check who owns it. */
  readonly id: string;
  /** 1 to 48 characters shown to the user. No markup, link or token-like text. */
  readonly label?: string;
}

const PROFILE = "atum.panel/1";
const MAX_BYTES = 512;
/** At most four updates a second. Clearing is never delayed. */
const MIN_INTERVAL_MS = 250;
const HELLO_INTERVAL_MS = 1_000;

const PATH = /^\/(?:[A-Za-z0-9._~-]{1,64}(?:\/[A-Za-z0-9._~-]{1,64}){0,7})?$/u;
const ENTITY_KIND = /^[a-z][a-z0-9_]{0,31}$/u;
const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;
const LABEL_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029<>]|:\/\/|[A-Za-z0-9_-]{32}/u;
const CONTEXT_NONCE = /^[A-Za-z0-9_-]{16,128}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Pathname only: no query, fragment, percent-encoding or dot segment. */
export function isAtumPanelPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 160 &&
    PATH.test(value) &&
    !value.split("/").some((segment) => segment === "." || segment === "..")
  );
}

/** A clean copy of a valid entity, or null. An unknown key makes it invalid. */
export function parseAtumPanelEntity(value: unknown): AtumPanelEntity | null {
  if (!isRecord(value) || !Object.hasOwn(value, "kind") || !Object.hasOwn(value, "id")) return null;
  const { kind, id, label } = value;
  if (Reflect.ownKeys(value).some((key) => key !== "kind" && key !== "id" && key !== "label")) return null;
  if (typeof kind !== "string" || !ENTITY_KIND.test(kind)) return null;
  if (typeof id !== "string" || !ENTITY_ID.test(id)) return null;
  if (!("label" in value)) return { kind, id };
  if (typeof label !== "string" || label.length > 96) return null;
  const length = [...label].length;
  return length >= 1 && length <= 48 && label.normalize("NFC") === label && !LABEL_FORBIDDEN.test(label)
    ? { kind, id, label }
    : null;
}

/** Whether a value fits the wire's size limit as compact UTF-8 JSON. */
export function fitsAtumPanelContext(value: unknown): boolean {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength <= MAX_BYTES;
}

interface Focus {
  /** The page this focus belongs to. It is never sent for any other path. */
  readonly path: string;
  readonly entity?: AtumPanelEntity;
}

/** Times come from `performance.now()`: a corrected wall clock must not stall updates. */
interface Publisher {
  readonly view: Window;
  /** Issued by the host for this document and navigation. Not a credential. */
  nonce: string | null;
  /** What the page wants shown, or null. Kept so a new handshake can repeat it. */
  focus: Focus | null;
  /** The JSON last sent under the current nonce, or null when nothing is. */
  sent: string | null;
  sentAt: number;
  helloAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

let current: Publisher | undefined;

/** Only a top-level page with a real origin. An iframe host does not exist yet. */
function hostWindow(): Window | null {
  if (typeof window === "undefined") return null;
  try {
    return window.top === window && window.location.origin !== "null" ? window : null;
  } catch {
    return null;
  }
}

function post(publisher: Publisher, message: object): void {
  publisher.view.postMessage(message, publisher.view.location.origin);
}

function envelope(nonce: string, focus: Focus) {
  return {
    profile: PROFILE,
    type: "context",
    nonce,
    context: { path: focus.path, ...(focus.entity ? { entity: focus.entity } : {}) },
  };
}

function cancelTimer(publisher: Publisher): void {
  if (publisher.timer !== undefined) clearTimeout(publisher.timer);
  publisher.timer = undefined;
}

/** Tell the host now that nothing is open, if it was told that something is. */
function sendClear(publisher: Publisher): void {
  cancelTimer(publisher);
  const { nonce, sent } = publisher;
  publisher.sent = null;
  const path = publisher.view.location.pathname;
  if (nonce !== null && sent !== null && isAtumPanelPath(path)) post(publisher, envelope(nonce, { path }));
}

/** Drop a focus whose page is no longer the committed one. */
function dropStaleFocus(publisher: Publisher): void {
  if (publisher.focus && publisher.focus.path !== publisher.view.location.pathname) {
    publisher.focus = null;
    sendClear(publisher);
  }
}

/** Send the wanted focus if allowed right now. True only when it was posted. */
function flush(publisher: Publisher): boolean {
  dropStaleFocus(publisher);
  const { focus, nonce } = publisher;
  if (!focus || nonce === null) return false;
  const message = envelope(nonce, focus);
  const text = JSON.stringify(message);
  if (!fitsAtumPanelContext(message)) {
    publisher.focus = null;
    sendClear(publisher);
    return false;
  }
  const wait = publisher.sentAt + MIN_INTERVAL_MS - performance.now();
  if (wait > 0) {
    if (text === publisher.sent) return false;
    // The old item must not stay in focus while the new one waits.
    sendClear(publisher);
    publisher.timer = setTimeout(() => {
      publisher.timer = undefined;
      flush(publisher);
    }, wait);
    return false;
  }
  cancelTimer(publisher);
  post(publisher, message);
  publisher.sent = text;
  publisher.sentAt = performance.now();
  return true;
}

function publisherFor(view: Window): Publisher {
  if (current?.view === view) return current;
  const publisher: Publisher = {
    view,
    nonce: null,
    focus: null,
    sent: null,
    sentAt: -Infinity,
    helloAt: -Infinity,
    timer: undefined,
  };
  current = publisher;
  // One set of listeners per page, installed before the first hello.
  view.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.source !== view || event.origin !== view.location.origin) return;
    const body = event.data;
    if (!isRecord(body) || body.profile !== PROFILE || body.type !== "context-ready") return;
    if (Object.keys(body).length !== 3 || typeof body.nonce !== "string" || !CONTEXT_NONCE.test(body.nonce)) return;
    if (body.nonce !== publisher.nonce) {
      // A new generation: the host has already forgotten what it was told before.
      publisher.nonce = body.nonce;
      publisher.sent = null;
      publisher.sentAt = -Infinity;
      cancelTimer(publisher);
    }
    if (publisher.sent === null) flush(publisher);
  });
  // A new entry can keep exactly the same pathname (query, hash or history).
  // Never replay a previous selection into the next document generation.
  const onNavigation = () => {
    publisher.focus = null;
    sendClear(publisher);
    publisher.nonce = null;
    publisher.helloAt = -Infinity;
  };
  view.addEventListener("popstate", onNavigation);
  // Also sees pushState. Chromium, which every Atum desktop host is, has it.
  (view as Window & { navigation?: EventTarget }).navigation?.addEventListener("currententrychange", onNavigation);
  view.addEventListener("pagehide", onNavigation);
  return publisher;
}

/**
 * Share what this page has open. Omit `entity`, or pass null, for the page alone.
 *
 * True only if it was posted now. False means it is waiting for the host or the
 * rate limit, or that nothing will be sent: no Atum panel, server rendering, a
 * frame, an unshareable path or an invalid entity.
 */
export function publishAtumPanelContext(focus: { entity?: AtumPanelEntity | null }): boolean {
  const view = hostWindow();
  if (!view) return false;
  const publisher = publisherFor(view);
  const path = view.location.pathname;
  const entity = focus.entity == null ? undefined : parseAtumPanelEntity(focus.entity);
  if (!isAtumPanelPath(path) || entity === null) {
    clearAtumPanelContext();
    return false;
  }
  publisher.focus = { path, ...(entity ? { entity } : {}) };
  if (publisher.nonce === null && performance.now() - publisher.helloAt >= HELLO_INTERVAL_MS) {
    publisher.helloAt = performance.now();
    post(publisher, { profile: PROFILE, type: "hello" });
  }
  return flush(publisher);
}

/** Forget what was shared, now, and cancel anything still waiting. */
export function clearAtumPanelContext(): void {
  const view = hostWindow();
  if (!view || current?.view !== view) return;
  current.focus = null;
  sendClear(current);
}
