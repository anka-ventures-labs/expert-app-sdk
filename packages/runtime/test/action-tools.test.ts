import { describe, expect, it } from "vitest";
import {
  EXPERT_ACTION_PART_KIND,
  createAppActionExecutor,
  createMemoryPendingActionStore,
  toActionMessagePart,
  toInlineActionChips,
  toOpenAiTools,
} from "../src/actions.js";
import { ORIGIN, REPORT_ID, registry, turn } from "./support/registry.js";

const executor = () =>
  createAppActionExecutor({ capabilities: registry(), origin: ORIGIN, pendingStore: createMemoryPendingActionStore() });

describe("tool definitions", () => {
  it("keeps shared navigation schemas immutable across turns and provider projections", () => {
    const app = executor();
    const nav = toOpenAiTools(app.forTurn(turn()).tools).at(-1)!.function.parameters;
    const tab = nav.properties.tab!;
    if (tab.type !== "string") throw new Error("Expected tab enum");
    for (const part of [nav, nav.required, nav.properties, tab, tab.enum]) expect(Object.isFrozen(part)).toBe(true);
    expect(app.forTurn(turn()).tools.at(-1)!.inputSchema.properties.tab).toMatchObject({ enum: ["summary", "detail"] });
  });

  it("maps to the OpenAI function shape and generates the navigation tool", () => {
    const tools = toOpenAiTools(executor().forTurn(turn()).tools);
    expect(tools.map((tool) => tool.function.name)).toEqual([
      "lookup_company", "save_note", "record_figure", "buy_plan", "allow_memory", "open_app_screen",
    ]);
    const navigation = tools.at(-1)?.function.parameters;
    expect(navigation?.required).toEqual(["screen"]);
    expect(Object.keys(navigation?.properties ?? {})).toEqual(["screen", "report", "tab", "symbol"]);
    expect(navigation?.properties.tab).toMatchObject({ enum: ["summary", "detail"] });
    expect(tools.find((tool) => tool.function.name === "record_figure")?.function.description).toMatch(/never say it is done/);
  });

  it("offers no confirm tool", () => {
    const names = executor().forTurn(turn()).tools.map((tool) => tool.name);
    expect(names.filter((name) => /confirm|cancel/.test(name))).toEqual([]);
  });
});

describe("web projections", () => {
  it("turns links into inline chips and leaves confirmation to the card", async () => {
    const session = executor().forTurn(turn());
    await session.execute("open_app_screen", { screen: "report", report: REPORT_ID });
    await session.execute("buy_plan", { sku: "basic" });
    await session.execute("record_figure", { value: 1 });
    expect(session.chips().map((chip) => chip.kind)).toEqual(["navigate", "handoff", "confirm", "cancel"]);
    expect(toInlineActionChips(session.chips())).toEqual([
      expect.objectContaining({ kind: "navigate", href: `/bao-cao/${REPORT_ID}` }),
      expect.objectContaining({ kind: "offer", href: "/goi-dich-vu" }),
    ]);
  });

  it("builds an allowlisted host part without data, keys or a bot code", async () => {
    const session = executor().forTurn(turn({ channel: "atum_bot" }));
    await session.execute("lookup_company", { tax_number: "0100000000" });
    await session.execute("record_figure", { value: 1 });
    const code = session.receipts[1]?.confirmation?.code;
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{16}$/);
    const part = toActionMessagePart(session.receipts);
    expect(part).toMatchObject({ type: "host", kind: EXPERT_ACTION_PART_KIND });
    const text = JSON.stringify(part);
    expect(text).not.toContain(code as string);
    expect(text).not.toMatch(/idempotencyKey|"data"|act_/);
    expect(part?.payload.receipts[1]?.confirmation?.lines).toEqual(["New value: 1"]);
    expect(toActionMessagePart([])).toBeNull();
  });
});
