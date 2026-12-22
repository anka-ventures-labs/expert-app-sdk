// @vitest-environment jsdom
import { readFile } from "node:fs/promises";
import { act, StrictMode } from "react";
import { renderToString } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAtumPanelContext, type AtumPanelEntity } from "../src/index.js";
import { mount, type Mounted } from "./support/mount.js";

const SETTLE_MS = 120;
const HELLO = { profile: "atum.panel/1", type: "hello" };
const report = (id: string): AtumPanelEntity => ({ kind: "report", id });

function Page({ entity }: { readonly entity: AtumPanelEntity | null | undefined }) {
  useAtumPanelContext(entity);
  return <p>page</p>;
}

let posted: unknown[];
let nonce: string;
let mounted: Mounted | undefined;
let run = 0;

const message = (path: string, entity?: AtumPanelEntity) => ({
  profile: "atum.panel/1",
  type: "context",
  nonce,
  context: { path, ...(entity ? { entity } : {}) },
});
const take = () => posted.splice(0);
const wait = (milliseconds: number) => act(async () => vi.advanceTimersByTime(milliseconds));
const show = async (entity: AtumPanelEntity | null) => {
  mounted = await mount(<Page entity={entity} />);
  return mounted;
};
/** Mount and finish the handshake, as an Atum panel would. */
const connect = async (entity: AtumPanelEntity | null) => {
  const view = await show(entity);
  await wait(SETTLE_MS);
  await wait(1_000);
  take();
  return view;
};

// One clock for the whole file, because the publisher lives as long as the window.
beforeAll(() => {
  vi.useFakeTimers();
});
afterAll(() => {
  vi.useRealTimers();
});
beforeEach(() => {
  // The publisher keeps one state per window: say goodbye to the last test's page.
  window.dispatchEvent(new Event("pagehide"));
  vi.advanceTimersByTime(10_000);
  posted = [];
  run += 1;
  nonce = `test-context-nonce-${run}`;
  window.history.replaceState(null, "", "/bao-cao/1");
  vi.spyOn(window, "postMessage").mockImplementation(((data: unknown, targetOrigin: string) => {
    expect(targetOrigin).toBe(window.location.origin);
    posted.push(data);
    if ((data as { type?: string }).type === "hello") {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { profile: "atum.panel/1", type: "context-ready", nonce },
          origin: window.location.origin,
          source: window,
        }),
      );
    }
  }) as typeof window.postMessage);
});
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  vi.restoreAllMocks();
});

describe("useAtumPanelContext", () => {
  it("renders on the server without touching anything", () => {
    expect(renderToString(<Page entity={report("1")} />)).toBe("<p>page</p>");
    expect(posted).toEqual([]);
  });

  it("shares the open item once the page has settled, and only once", async () => {
    const view = await show(report("1"));
    await wait(SETTLE_MS - 1);
    expect(take()).toEqual([]);
    await wait(1);
    expect(take()).toEqual([HELLO, message("/bao-cao/1", report("1"))]);
    // A new object for the same item is not a change.
    await view.render(<Page entity={report("1")} />);
    await wait(5_000);
    expect(take()).toEqual([]);
  });

  it("clears at once when the item changes, then shares the new one", async () => {
    const view = await connect(report("1"));
    await view.render(<Page entity={report("2")} />);
    expect(take()).toEqual([message("/bao-cao/1")]);
    await wait(SETTLE_MS);
    expect(take()).toEqual([message("/bao-cao/1", report("2"))]);
  });

  it("shares only the last item of a fast run", async () => {
    const view = await connect(report("1"));
    for (const id of ["2", "3", "4"]) {
      await view.render(<Page entity={report(id)} />);
      await wait(50);
    }
    await wait(1_000);
    expect(take()).toEqual([message("/bao-cao/1"), message("/bao-cao/1", report("4"))]);
  });

  it("clears when the item closes and when the page unmounts", async () => {
    const view = await connect(report("1"));
    await view.render(<Page entity={null} />);
    expect(take()).toEqual([message("/bao-cao/1")]);
    await view.render(<Page entity={report("1")} />);
    await wait(1_000);
    take();
    await view.unmount();
    mounted = undefined;
    expect(take()).toEqual([message("/bao-cao/1")]);
    await wait(5_000);
    expect(take()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shares nothing when it unmounts before settling", async () => {
    const view = await show(report("1"));
    await view.unmount();
    mounted = undefined;
    await wait(5_000);
    expect(take()).toEqual([]);
  });

  it("follows A to B to A without ever pairing an item with another address", async () => {
    const view = await connect(report("1"));
    const go = async (id: string) => {
      window.history.pushState(null, "", `/bao-cao/${id}`);
      await view.render(<Page entity={report(id)} />);
      await wait(1_000);
    };
    await go("2");
    await go("1");
    const sent = take() as { context: { path: string; entity?: AtumPanelEntity } }[];
    expect(sent.filter(({ context }) => context.entity)).toEqual([
      message("/bao-cao/2", report("2")),
      message("/bao-cao/1", report("1")),
    ]);
  });

  it("does not share an item whose address changed before it settled", async () => {
    await connect(null);
    const view = mounted;
    await view?.render(<Page entity={report("1")} />);
    take();
    window.history.pushState(null, "", "/khac");
    await wait(5_000);
    expect(take()).toEqual([]);
  });

  it("cancels a pending selection across same-path history changes", async () => {
    await show(report("1"));
    window.dispatchEvent(new Event("popstate"));
    await wait(1_000);
    expect(take()).toEqual([]);
  });

  it("shares the same item again when only the address changed", async () => {
    const view = await connect(report("1"));
    window.history.pushState(null, "", "/bao-cao/1/chi-tiet");
    await view.render(<Page entity={report("1")} />);
    await wait(1_000);
    expect(take()).toEqual([message("/bao-cao/1/chi-tiet"), message("/bao-cao/1/chi-tiet", report("1"))]);
  });

  it("shares again after the browser restores the page from its cache", async () => {
    await connect(report("1"));
    window.dispatchEvent(new Event("pagehide"));
    expect(take()).toEqual([message("/bao-cao/1")]);
    nonce = `${nonce}-restored`;
    const restored = (persisted: boolean) =>
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
    restored(false);
    expect(take()).toEqual([]);
    restored(true);
    expect(take()).toEqual([HELLO, message("/bao-cao/1", report("1"))]);
  });

  it("works in Strict Mode, where effects run twice", async () => {
    mounted = await mount(
      <StrictMode>
        <Page entity={report("1")} />
      </StrictMode>,
    );
    await wait(1_000);
    expect(take()).toEqual([HELLO, message("/bao-cao/1", report("1"))]);
  });
});

describe("the shipped publisher", () => {
  it("is byte for byte the one in expert-atum", async () => {
    // Vite rewrites import.meta.url in a DOM test, so start from the repository root.
    const [source, copy] = await Promise.all([
      readFile("packages/atum/src/panel-context.ts"),
      readFile("packages/react/src/panel-context.ts"),
    ]);
    expect(copy.equals(source)).toBe(true);
  });
});
