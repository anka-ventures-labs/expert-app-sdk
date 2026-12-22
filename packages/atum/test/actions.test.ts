import type { AppActionChip } from "@anka-ventures/expert-runtime/actions";
import { describe, expect, expectTypeOf, it } from "vitest";
import * as actions from "../src/actions.js";
import * as botApi from "../src/bot-api.js";
import {
  readAtumActionReply,
  toAtumChatChips,
  toAtumReplyMarkup,
  type AtumActionChipInput,
} from "../src/actions.js";

const CODE = "0123456789ABCDEF";
const OTHER_CODE = "GHJKMNPQRSTVWXYZ";
const open = { commerceFree: false };
const chip = (values: Partial<AtumActionChipInput>): AtumActionChipInput => ({
  id: "nav.reports",
  kind: "navigate",
  label: "Mở báo cáo",
  link: { url: "https://app.example.test/reports" },
  commerce: false,
  ...values,
});
const decision = (kind: "confirm" | "cancel", code = CODE): AtumActionChipInput => ({
  id: `${kind}.${code}`,
  kind,
  label: "Đặt lịch",
  code,
  commerce: false,
});

describe("Atum action emitters", () => {
  it("accept the runtime's chips and are part of the bot API entry point", () => {
    expectTypeOf<AppActionChip>().toExtend<AtumActionChipInput>();
    for (const [name, value] of Object.entries(actions)) {
      expect((botApi as Record<string, unknown>)[name], name).toBe(value);
    }
  });

  it("maps links to one button per row, with the route when Atum knows it", () => {
    expect(
      toAtumReplyMarkup(
        [
          chip({}),
          chip({
            id: "nav.market",
            label: "Thị trường",
            link: { url: "https://app.example.test/market", atumRouteId: "market" },
          }),
          chip({ id: "do.settings", kind: "handoff", label: "Mở cài đặt" }),
        ],
        open,
      ),
    ).toEqual({
      inline_keyboard: [
        [{ text: "Mở báo cáo", url: "https://app.example.test/reports" }],
        [{ text: "Thị trường", url: "https://app.example.test/market", atum_route: { route_id: "market" } }],
        [{ text: "Mở cài đặt", url: "https://app.example.test/reports" }],
      ],
    });
  });

  it("puts confirm and cancel on one row, each replying with its phrase and code", () => {
    expect(toAtumReplyMarkup([decision("confirm"), decision("cancel")], open)).toEqual({
      inline_keyboard: [
        [
          { text: "Xác nhận", atum_reply: { text: `Xác nhận ${CODE}` } },
          { text: "Hủy", atum_reply: { text: `Hủy ${CODE}` } },
        ],
      ],
    });
    const phrases = { confirm: "Confirm", cancel: "Cancel" };
    const markup = toAtumReplyMarkup([decision("confirm"), decision("cancel")], { ...open, phrases });
    for (const button of markup?.inline_keyboard.flat() ?? []) {
      expect(readAtumActionReply(button.atum_reply?.text ?? "", phrases)?.code).toBe(CODE);
    }
  });

  it("keeps two confirmations apart", () => {
    const markup = toAtumReplyMarkup(
      [decision("confirm"), decision("cancel"), decision("confirm", OTHER_CODE), decision("cancel", OTHER_CODE)],
      open,
    );
    expect(markup?.inline_keyboard.map((row) => row.length)).toEqual([2, 2]);
  });

  it("returns nothing for no chips and refuses more rows than Atum shows", () => {
    expect(toAtumReplyMarkup([], open)).toBeUndefined();
    const many = Array.from({ length: 9 }, (_, index) => chip({ id: `n${index}` }));
    expect(toAtumReplyMarkup(many.slice(1), open)?.inline_keyboard).toHaveLength(8);
    expect(() => toAtumReplyMarkup(many, open)).toThrow(TypeError);
  });

  it("refuses a commerce chip on a commerce-free surface instead of hiding it", () => {
    const paid = [chip({}), chip({ id: "do.upgrade", kind: "handoff", commerce: true })];
    expect(() => toAtumReplyMarkup(paid, { commerceFree: true })).toThrow(TypeError);
    expect(() => toAtumChatChips(paid, { commerceFree: true })).toThrow(TypeError);
    expect(toAtumReplyMarkup(paid, open)?.inline_keyboard).toHaveLength(2);
    expect(toAtumChatChips(paid, open)).toHaveLength(2);
  });

  it("refuses a chip without its verified link or code", () => {
    const { link: _, ...unlinked } = chip({});
    for (const bad of [unlinked, chip({ link: { url: "http://app.example.test/" } }), chip({ link: { url: "javascript:alert(1)" } })]) {
      expect(() => toAtumReplyMarkup([bad], open)).toThrow(TypeError);
      expect(() => toAtumChatChips([bad], open)).toThrow(TypeError);
    }
    const { code: _code, ...uncoded } = decision("confirm");
    for (const bad of [uncoded, decision("confirm", "short"), decision("confirm", "0123456789ABCDEU")]) {
      expect(() => toAtumReplyMarkup([bad], open)).toThrow(TypeError);
    }
  });

  it("shortens long text to the wire limits without cutting a character", () => {
    const label = "🙂".repeat(60);
    const button = toAtumReplyMarkup([chip({ label })], open)?.inline_keyboard[0]?.[0];
    const composer = toAtumChatChips([chip({ label })], open)[0];
    for (const [text, limit] of [[button?.text ?? "", 64], [composer?.text ?? "", 40]] as const) {
      expect(text.length).toBeLessThanOrEqual(limit);
      expect(text).toMatch(/^(?:🙂)+…$/u);
    }
  });
});

describe("toAtumChatChips", () => {
  it("maps link chips with tone, language and expiry", () => {
    expect(
      toAtumChatChips(
        [
          chip({ tone: "primary", link: { url: "https://app.example.test/market", atumRouteId: "market" } }),
          chip({ id: "do.settings", kind: "handoff", label: "Mở cài đặt", tone: "secondary" }),
        ],
        { ...open, lang: "vi", expiresAt: 1_790_000_000 },
      ),
    ).toEqual([
      {
        id: "nav.reports",
        text: "Mở báo cáo",
        url: "https://app.example.test/market",
        atum_route: { route_id: "market" },
        lang: "vi",
        expires_at: 1_790_000_000,
        tone: "accent",
      },
      {
        id: "do.settings",
        text: "Mở cài đặt",
        url: "https://app.example.test/reports",
        lang: "vi",
        expires_at: 1_790_000_000,
        tone: "neutral",
      },
    ]);
  });

  it("never carries a confirmation, repeats an id, or shows more than four", () => {
    const chips = toAtumChatChips(
      [
        decision("confirm"),
        decision("cancel"),
        ...["a", "b", "a", "c", "d", "e"].map((id) => chip({ id })),
      ],
      open,
    );
    expect(chips.map(({ id }) => id)).toEqual(["a", "b", "c", "d"]);
    expect(JSON.stringify(chips)).not.toContain(CODE);
    expect(() => toAtumChatChips([chip({ id: "not valid" })], open)).toThrow(TypeError);
  });
});

describe("readAtumActionReply", () => {
  it("accepts the exact phrase and code, with or without marks and in any case", () => {
    for (const text of [
      `Xác nhận ${CODE}`,
      `Xác nhận ${CODE}`.normalize("NFD"),
      `xac nhan ${CODE.toLowerCase()}`,
      `  XÁC  NHẬN   ${CODE}\n`,
      `Xác nhận\u00a0${CODE}`,
    ]) {
      expect(readAtumActionReply(text), text).toEqual({ decision: "confirm", code: CODE });
    }
    for (const text of [`Hủy ${CODE}`, `huy ${CODE}`, `Huỷ ${CODE}`]) {
      expect(readAtumActionReply(text), text).toEqual({ decision: "cancel", code: CODE });
    }
  });

  it("never interprets a cancellation as confirmation after folding accents", () => {
    const phrases = { confirm: "Huy", cancel: "Hủy" };
    expect(readAtumActionReply(`Hủy ${CODE}`, phrases)).toBeNull();
    expect(() => toAtumReplyMarkup([decision("cancel")], { ...open, phrases })).toThrow();
  });

  it("refuses anything around, inside or instead of them", () => {
    for (const text of [
      "", "Xác nhận", CODE, "ok", `ok ${CODE}`,
      `Tôi xác nhận ${CODE}`, `Xác nhận ${CODE} nhé`, `Xác nhận: ${CODE}`, `"Xác nhận ${CODE}"`, `> Xác nhận ${CODE}`,
      `không xác nhận ${CODE}`, `Xác nhận ${CODE} Hủy ${CODE}`, `Hủy Xác nhận ${CODE}`,
      `Xác nhận${CODE}`, `Xác nhận\n${CODE}`,
      `Xác nhận ${CODE.slice(1)}`, `Xác nhận ${CODE}0`, `Xác nhận ${CODE.slice(1)}O`, `Xác nhận ${CODE.slice(1)}U`,
      `Confirm ${CODE}`, `Xác nhận ${" ".repeat(300)}${CODE}`,
    ]) {
      expect(readAtumActionReply(text), text).toBeNull();
    }
    expect(readAtumActionReply(undefined as unknown as string)).toBeNull();
  });
});
