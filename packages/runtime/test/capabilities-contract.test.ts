import { describe, expect, it } from "vitest";
import {
  createAppActionExecutor,
  createMemoryPendingActionStore,
  renderAppCapabilitiesPrompt,
  toActionMessagePart,
  toInlineActionChips,
  toOpenAiTools,
  type AppChannel,
  type AppLocale,
} from "../src/actions.js";
import { createServerTruthGuard, guardOptionsFromCapabilities } from "../src/server-truth.js";
import { ORIGIN, REPORT_ID, handlers, registry, turn } from "./support/registry.js";

const CHANNELS: AppChannel[] = ["web", "atum_bot", "atum_panel", "telegram", "zalo"];
const LOCALES: AppLocale[] = ["vi", "en"];
const INPUTS: Record<string, unknown> = {
  lookup_company: { tax_number: "0100000000" },
  save_note: { text: "a" },
  record_figure: { value: 1 },
  buy_plan: { sku: "basic" },
  allow_memory: {},
};

const matrix = CHANNELS.flatMap((channel) =>
  LOCALES.flatMap((locale) =>
    [false, true].flatMap((commerceFree) =>
      [false, true].map((shared) => ({ channel, locale, commerceFree, shared })),
    ),
  ),
);

describe("one view, every projection", () => {
  it.each(matrix)("$channel $locale commerceFree=$commerceFree shared=$shared", async (options) => {
    const h = handlers();
    const capabilities = registry(h);
    const executor = createAppActionExecutor({ capabilities, origin: ORIGIN, pendingStore: createMemoryPendingActionStore() });
    const { view, tools } = executor.forTurn(turn(options));
    const prompt = renderAppCapabilitiesPrompt(view);
    const toolNames = new Set(tools.map((tool) => tool.name));
    const actionIds = new Set(view.actions.map((action) => action.id));
    const screenIds = new Set(view.screens.map((screen) => screen.id));

    // The prompt names exactly the visible actions and screens.
    for (const action of capabilities.actions) {
      expect(prompt.includes(`\`${action.id}\``), action.id).toBe(actionIds.has(action.id));
    }
    for (const screen of capabilities.routes) {
      expect(prompt.includes(`id \`${screen.id}\``), screen.id).toBe(screenIds.has(screen.id));
    }
    // The tools are the visible actions plus navigation, and nothing in a shared room.
    expect(toolNames).toEqual(new Set(options.shared ? [] : [...actionIds, "open_app_screen"]));
    const navigation = tools.find((tool) => tool.name === "open_app_screen")?.inputSchema.properties.screen;
    expect(new Set(navigation?.type === "string" ? navigation.enum : [])).toEqual(options.shared ? new Set() : screenIds);

    // Dispatch agrees, and every link stays on a visible screen of the canonical origin.
    for (const [name, input] of Object.entries(INPUTS)) {
      const session = executor.forTurn(turn(options));
      const result = await session.execute(name, input);
      expect(result.status === "not_available", name).toBe(!toolNames.has(name));
      const chips = session.chips();
      for (const chip of chips) {
        expect(actionIds.has(chip.actionId)).toBe(true);
        if (chip.link) {
          expect(screenIds.has(chip.link.screenId)).toBe(true);
          expect(chip.link.url.startsWith(`${ORIGIN}/`)).toBe(true);
        }
        if (options.commerceFree) expect(chip.commerce).toBe(false);
      }
      if (options.shared) expect(chips).toEqual([]);
    }
    if (options.commerceFree) {
      const session = executor.forTurn(turn(options));
      await session.execute("open_app_screen", { screen: "offers" });
      const everything = JSON.stringify([
        options.shared ? [] : prompt, toOpenAiTools(tools), session.receipts, toInlineActionChips(session.chips()), toActionMessagePart(session.receipts),
      ]);
      expect(everything).not.toMatch(/buy_plan|goi-dich-vu|99\.000|offers/);
    }
  });

  it("guards claims about actions that are hidden on this surface", async () => {
    const guard = createServerTruthGuard(guardOptionsFromCapabilities(registry()));
    const result = await guard.guard({ text: "Mình đã mua gói cho bạn.", receipts: [] });
    expect(result).toMatchObject({ text: "", actionClaimStripped: true, reasons: ["unreceipted_action_claim:buy_plan"] });
  });

  it("carries a real turn from tool call to a checked reply", async () => {
    const capabilities = registry();
    const executor = createAppActionExecutor({ capabilities, origin: ORIGIN, pendingStore: createMemoryPendingActionStore() });
    const guard = createServerTruthGuard(guardOptionsFromCapabilities(capabilities));
    const at = turn({ locale: "vi" });
    const session = executor.forTurn(at);
    await session.execute("record_figure", { value: 1 });
    await session.execute("open_app_screen", { screen: "report", report: REPORT_ID });
    const text = "Tôi đã ghi nhận số liệu. Đã xong! Bạn bấm nút xác nhận bên dưới để ghi nhận nhé.";
    expect((await guard.guard({ text, receipts: session.receipts })).text).toBe("Bạn bấm nút xác nhận bên dưới để ghi nhận nhé.");
    const receipt = await executor.confirm({ ...at, ref: { id: session.receipts[0]?.confirmation?.confirmationId as string } });
    expect((await guard.guard({ text: "Tôi đã ghi nhận số liệu.", receipts: [receipt as { actionId: string; status: string }] })).stripped).toBe(false);
  });
});
