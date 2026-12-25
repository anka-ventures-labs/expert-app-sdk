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
const DOT_SEGMENT = /(?:^|\/)\.\.?(?:\/|$)/;
const ENTITY_KIND = /^[a-z][a-z0-9_]{0,31}$/u;
const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;
const ASCII_LABEL = /^[\x20-\x7e]{1,48}$/;
const ASCII_LABEL_FORBIDDEN = /[<>]|:\/\/|[A-Za-z0-9_-]{32}/;
const LABEL_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029<>]|:\/\/|[A-Za-z0-9_-]{32}/u;
const CONTEXT_NONCE = /^[A-Za-z0-9_-]{16,128}$/u;
const NON_ASCII = /[^\x00-\x7f]/;
const UTF8_ENCODER = new TextEncoder();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fitsUtf8 = (text: string): boolean =>
  text.length <= MAX_BYTES && (!NON_ASCII.test(text) || UTF8_ENCODER.encode(text).byteLength <= MAX_BYTES);

/** Pathname only: no query, fragment, percent-encoding or dot segment. */
export function isAtumPanelPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 160 && PATH.test(value) && !DOT_SEGMENT.test(value);
}

/** A clean copy of a valid entity, or null. An unknown key makes it invalid. */
export function parseAtumPanelEntity(value: unknown): AtumPanelEntity | null {
  if (!isRecord(value) || !Object.hasOwn(value, "kind") || !Object.hasOwn(value, "id")) return null;
  for (const key of Reflect.ownKeys(value)) if (key !== "kind" && key !== "id" && key !== "label") return null;
  const { kind, id, label } = value;
  if (typeof kind !== "string" || !ENTITY_KIND.test(kind) || typeof id !== "string" || !ENTITY_ID.test(id)) return null;
  if (!("label" in value)) return { kind, id };
  if (typeof label !== "string" || label.length === 0 || label.length > 96) return null;
  if (ASCII_LABEL.test(label)) return ASCII_LABEL_FORBIDDEN.test(label) ? null : { kind, id, label };
  let codePoints = label.length;
  for (let i = 0; i < label.length; i += 1) {
    const u = label.charCodeAt(i);
    if (u >= 0xd800 && u <= 0xdbff && label.charCodeAt(i + 1) >= 0xdc00 && label.charCodeAt(i + 1) <= 0xdfff) {
      codePoints -= 1;
      i += 1;
    }
  }
  return codePoints >= 1 && codePoints <= 48 && label.normalize("NFC") === label && !LABEL_FORBIDDEN.test(label)
    ? { kind, id, label }
    : null;
}

/** Whether a value fits the wire's size limit as compact UTF-8 JSON. */
export function fitsAtumPanelContext(value: unknown): boolean {
  return fitsUtf8(JSON.stringify(value));
}

interface Focus {
  readonly path: string;
  readonly entity?: AtumPanelEntity;
}

/** Times come from `performance.now()`: a corrected wall clock must not stall updates. */
interface Publisher {
  readonly view: Window;
  nonce: string | null;
  focus: Focus | null;
  sent: string | null;
  sentAt: number;
  helloAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

let current: Publisher | undefined;

function hostWindow(): Window | null {
  if (typeof window === "undefined") return null;
  try { return window.top === window && window.location.origin !== "null" ? window : null; } catch { return null; }
}

const post = (publisher: Publisher, message: object): void =>
  publisher.view.postMessage(message, publisher.view.location.origin);

const envelope = (nonce: string, focus: Focus) => ({
  profile: PROFILE,
  type: "context",
  nonce,
  context: { path: focus.path, ...(focus.entity ? { entity: focus.entity } : {}) },
});

function cancelTimer(publisher: Publisher): void {
  if (publisher.timer !== undefined) clearTimeout(publisher.timer);
  publisher.timer = undefined;
}

function sendClear(publisher: Publisher): void {
  cancelTimer(publisher);
  const { nonce, sent } = publisher;
  publisher.sent = null;
  const path = publisher.view.location.pathname;
  if (nonce !== null && sent !== null && isAtumPanelPath(path)) post(publisher, envelope(nonce, { path }));
}

function flush(publisher: Publisher): boolean {
  if (publisher.focus && publisher.focus.path !== publisher.view.location.pathname) {
    publisher.focus = null;
    sendClear(publisher);
  }
  const { focus, nonce } = publisher;
  if (!focus || nonce === null) return false;
  const message = envelope(nonce, focus);
  const text = JSON.stringify(message);
  if (!fitsUtf8(text)) {
    publisher.focus = null;
    sendClear(publisher);
    return false;
  }
  const wait = publisher.sentAt + MIN_INTERVAL_MS - performance.now();
  if (wait > 0) {
    if (text === publisher.sent) return false;
    sendClear(publisher);
    publisher.timer = setTimeout(() => { publisher.timer = undefined; flush(publisher); }, wait);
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
  const publisher: Publisher = { view, nonce: null, focus: null, sent: null, sentAt: -Infinity, helloAt: -Infinity, timer: undefined };
  current = publisher;
  view.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.source !== view || event.origin !== view.location.origin) return;
    const body = event.data;
    if (!isRecord(body) || body.profile !== PROFILE || body.type !== "context-ready") return;
    if (Object.keys(body).length !== 3 || typeof body.nonce !== "string" || !CONTEXT_NONCE.test(body.nonce)) return;
    if (body.nonce !== publisher.nonce) {
      publisher.nonce = body.nonce;
      publisher.sent = null;
      publisher.sentAt = -Infinity;
      cancelTimer(publisher);
    }
    if (publisher.sent === null) flush(publisher);
  });
  const onNavigation = () => {
    publisher.focus = null;
    sendClear(publisher);
    publisher.nonce = null;
    publisher.helloAt = -Infinity;
  };
  view.addEventListener("popstate", onNavigation);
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
