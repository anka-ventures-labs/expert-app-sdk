// @vitest-environment jsdom
import {
  EXPERT_ACTION_PART_KIND as RUNTIME_PART_KIND,
  type ActionExecutionReceipt,
} from "@anka-ventures/expert-runtime/actions";
import { act, StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  EXPERT_ACTION_PART_KIND,
  ExpertActionConfirmCard,
  ExpertActionReceipt,
  ExpertActionReceiptCard,
  type ActionConfirmationResult,
  type ActionConfirmationSubmit,
  type ExpertActionConfirmCardProps,
  type ExpertActionReceiptProps,
} from "../src/index.js";
import { mount, type Mounted } from "./support/mount.js";

const NOW = Date.parse("2026-01-05T03:00:00.000Z");
const confirmation = {
  confirmationId: "AAAAAAAAAAAAAAAAAAAAAA",
  expiresAt: new Date(NOW + 60_000).toISOString(),
  title: "Hủy lịch hẹn",
  lines: ["Bác sĩ An, thứ Ba 09:00"],
  cost: "0 đ",
  confirmLabel: "Xác nhận",
  cancelLabel: "Giữ lại",
};
const executed: ActionConfirmationResult = {
  status: "executed",
  summary: "Đã hủy lịch hẹn.",
  link: { label: "Xem lịch", path: "/lich" },
};

/** A submit whose answer the test decides. */
function deferred() {
  const calls: {
    readonly args: Parameters<ActionConfirmationSubmit>;
    resolve(result: ActionConfirmationResult): void;
    reject(error: Error): void;
  }[] = [];
  const submit: ActionConfirmationSubmit = (...args) =>
    new Promise((resolve, reject) => {
      calls.push({ args, resolve, reject });
    });
  return { calls, submit };
}

let mounted: Mounted | undefined;
const show = async (props: Partial<ExpertActionConfirmCardProps> & Pick<ExpertActionConfirmCardProps, "submit">) => {
  mounted = await mount(<ExpertActionConfirmCard confirmation={confirmation} {...props} />);
  return mounted;
};
const card = () => mounted?.container.querySelector<HTMLElement>("[data-action-state]");
const state = () => card()?.dataset.actionState;
const button = (decision: "confirm" | "cancel") => {
  const found = card()?.querySelector<HTMLButtonElement>(`[data-action-decision="${decision}"]`);
  if (!found) throw new Error(`No ${decision} button`);
  return found;
};
const click = (element: HTMLElement) => act(async () => element.click());
const settle = (action: () => void) => act(async () => action());

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("ExpertActionConfirmCard", () => {
  it("shows the server's proposal and sends nothing by itself", async () => {
    const { calls, submit } = deferred();
    await show({ submit });
    expect(state()).toBe("idle");
    for (const text of ["Hủy lịch hẹn", "Bác sĩ An, thứ Ba 09:00", "0 đ", "Xác nhận", "Giữ lại", "1:00"]) {
      expect(card()?.textContent).toContain(text);
    }
    await act(async () => vi.advanceTimersByTime(5_000));
    expect(card()?.textContent).toContain("0:55");
    expect(calls).toHaveLength(0);
  });

  it("submits a confirm, then shows the server's result and verified link", async () => {
    const { calls, submit } = deferred();
    await show({ submit });
    await click(button("confirm"));
    expect(state()).toBe("submitting");
    expect(card()?.getAttribute("aria-busy")).toBe("true");
    expect(button("confirm").disabled && button("cancel").disabled).toBe(true);
    expect(calls.map(({ args }) => args)).toEqual([[confirmation.confirmationId, "confirm"]]);

    await settle(() => calls[0]?.resolve(executed));
    expect(state()).toBe("executed");
    expect(card()?.textContent).toContain("Đã hủy lịch hẹn.");
    expect(card()?.querySelector("a")?.getAttribute("href")).toBe("/lich");
    expect(card()?.querySelector("button")).toBeNull();
  });

  it("submits a cancel", async () => {
    const { calls, submit } = deferred();
    await show({ submit });
    await click(button("cancel"));
    await settle(() => calls[0]?.resolve({ status: "cancelled", summary: "Đã giữ lại lịch hẹn." }));
    expect(calls[0]?.args[1]).toBe("cancel");
    expect(state()).toBe("cancelled");
  });

  it("sends one request for a double click, and for confirm then cancel in the same tick", async () => {
    const { calls, submit } = deferred();
    await show({ submit });
    const [confirm, cancel] = [button("confirm"), button("cancel")];
    await act(async () => {
      confirm.click();
      confirm.click();
      cancel.click();
    });
    expect(calls.map(({ args }) => args[1])).toEqual(["confirm"]);
  });

  it("calls a lost or unreadable answer unknown, and offers no retry", async () => {
    const throws: ActionConfirmationSubmit = () => {
      throw new Error("sync");
    };
    const answers: ActionConfirmationSubmit[] = [
      () => Promise.reject(new Error("network")),
      throws,
      () => Promise.resolve(undefined as unknown as ActionConfirmationResult),
      () => Promise.resolve({ status: "teapot", summary: "" }),
    ];
    for (const submit of answers) {
      await show({ submit });
      await click(button("confirm"));
      expect(state()).toBe("uncertain");
      expect(card()?.textContent).toContain("could not confirm the result");
      expect(card()?.querySelector("button")).toBeNull();
      await mounted?.unmount();
    }
    mounted = undefined;
  });

  it.each(["expired", "refused", "stale", "failed", "uncertain"] as const)("shows a %s result as final", async (status) => {
    await show({ submit: () => Promise.resolve({ status, summary: "" }), labels: { [status]: `label ${status}` } });
    await click(button("confirm"));
    expect(state()).toBe(status);
    expect(card()?.querySelector("button")).toBeNull();
  });

  it("does not send while offline, and can be tried again", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { calls, submit } = deferred();
    await show({ submit });
    await click(button("confirm"));
    expect(state()).toBe("offline");
    expect(calls).toHaveLength(0);
    online.mockReturnValue(true);
    await click(button("confirm"));
    expect(calls).toHaveLength(1);
    // The transport may also report that nothing left the device.
    await settle(() => calls[0]?.resolve({ status: "offline", summary: "" }));
    expect(state()).toBe("offline");
    await click(button("confirm"));
    expect(calls).toHaveLength(2);
  });

  it("expires on its own, and never sends after the deadline", async () => {
    const { calls, submit } = deferred();
    await show({ submit });
    const late = button("confirm");
    // The clock moved while timers slept, as after a laptop wakes.
    vi.setSystemTime(NOW + 60_001);
    await click(late);
    expect(state()).toBe("expired");
    expect(calls).toHaveLength(0);
    await mounted?.unmount();

    vi.setSystemTime(NOW);
    await show({ submit });
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(state()).toBe("expired");
    expect(card()?.querySelector("button")).toBeNull();
  });

  it("keeps the server's answer when the deadline passes during the request", async () => {
    const { calls, submit } = deferred();
    await show({ submit });
    await click(button("confirm"));
    await act(async () => vi.advanceTimersByTime(120_000));
    expect(state()).toBe("submitting");
    await settle(() => calls[0]?.resolve(executed));
    expect(state()).toBe("executed");
  });

  it("shows an old or unreadable deadline as expired after a reload", async () => {
    const { calls, submit } = deferred();
    for (const expiresAt of [new Date(NOW - 1).toISOString(), "soon"]) {
      await show({ submit, confirmation: { ...confirmation, expiresAt } });
      expect(state()).toBe("expired");
      await mounted?.unmount();
    }
    mounted = undefined;
    expect(calls).toHaveLength(0);
  });

  it("ignores an answer that arrives after it is gone", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { calls, submit } = deferred();
    await show({ submit });
    await click(button("confirm"));
    await mounted?.unmount();
    mounted = undefined;
    await settle(() => calls[0]?.resolve(executed));
    expect(error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts over for a new confirmation and drops the old one's late answer", async () => {
    const { calls, submit } = deferred();
    const view = await show({ submit });
    await click(button("confirm"));
    const next = { ...confirmation, confirmationId: "BBBBBBBBBBBBBBBBBBBBBB", title: "Đổi lịch hẹn" };
    await view.render(<ExpertActionConfirmCard confirmation={next} submit={submit} />);
    expect(state()).toBe("idle");
    await settle(() => calls[0]?.resolve(executed));
    expect(state()).toBe("idle");
    await click(button("confirm"));
    expect(calls[1]?.args[0]).toBe(next.confirmationId);
  });

  it("works in Strict Mode", async () => {
    const { calls, submit } = deferred();
    mounted = await mount(
      <StrictMode>
        <ExpertActionConfirmCard confirmation={confirmation} submit={submit} />
      </StrictMode>,
    );
    await click(button("confirm"));
    await settle(() => calls[0]?.resolve(executed));
    expect(calls).toHaveLength(1);
    expect(state()).toBe("executed");
  });

  it("server-renders and hydrates without a mismatch", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const element = <ExpertActionConfirmCard confirmation={confirmation} submit={deferred().submit} />;
    const html = renderToString(element);
    expect(html).toContain('data-action-state="idle"');
    // The time left depends on the clock, so the server must not write it.
    expect(html).not.toContain("1:00");
    const container = document.body.appendChild(document.createElement("div"));
    container.innerHTML = html;
    const recovered = vi.fn();
    const root = await act(async () => hydrateRoot(container, element, { onRecoverableError: recovered }));
    expect(container.textContent).toContain("1:00");
    expect(recovered).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    container.remove();
  });
});

describe("ExpertActionReceipt", () => {
  it("is exported under both names and shows text as text", async () => {
    expect(ExpertActionReceiptCard).toBe(ExpertActionReceipt);
    const html = renderToString(<ExpertActionReceipt status="executed" summary="<b>Đã lưu.</b>" />);
    expect(html).toContain("&lt;b&gt;Đã lưu.&lt;/b&gt;");
    expect(html).toContain('data-action-state="executed"');
  });

  it("links only to this origin", () => {
    const link = (path: string) =>
      renderToString(<ExpertActionReceipt status="executed" summary="x" link={{ label: "Mở", path }} />).includes("<a");
    for (const path of ["/", "/lich", "/lich?id=1#top"]) expect(link(path), path).toBe(true);
    for (const path of ["", "lich", "//evil.example.test", "/\\evil.example.test", "https://evil.example.test", "javascript:alert(1)", "/\t/x"]) {
      expect(link(path), path).toBe(false);
    }
  });

  it("hands a plain click to the host's router and leaves a modified one to the browser", async () => {
    const onNavigate = vi.fn();
    mounted = await mount(
      <ExpertActionReceipt status="executed" summary="x" link={{ label: "Mở", path: "/lich" }} onNavigate={onNavigate} />,
    );
    const anchor = mounted.container.querySelector("a");
    const press = (init: MouseEventInit) => {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
      // jsdom cannot navigate; stop it after React has decided.
      window.addEventListener("click", (last) => { prevented = last.defaultPrevented; last.preventDefault(); }, { once: true });
      let prevented = false;
      anchor?.dispatchEvent(event);
      return prevented;
    };
    expect(press({ metaKey: true })).toBe(false);
    expect(onNavigate).not.toHaveBeenCalled();
    expect(press({})).toBe(true);
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/lich");
  });
});

describe("the runtime's own values", () => {
  it("fit the cards and the host message part", () => {
    expect(RUNTIME_PART_KIND).toBe(EXPERT_ACTION_PART_KIND);
    expectTypeOf<NonNullable<ActionExecutionReceipt["confirmation"]>>().toExtend<
      ExpertActionConfirmCardProps["confirmation"]
    >();
    expectTypeOf<ActionExecutionReceipt>().toExtend<ExpertActionReceiptProps>();
  });
});
