import { describe, expect, it } from "vitest";
import {
  defineAppNavigationMap,
  renderAppCapabilitiesPrompt,
  renderAppNavigationPrompt,
  resolveCapabilityView,
  type CapabilityViewOptions,
} from "../src/index.js";
import { registry } from "./support/registry.js";

const render = (options: CapabilityViewOptions = {}) =>
  renderAppCapabilitiesPrompt(resolveCapabilityView(registry(), options));

describe("renderAppCapabilitiesPrompt", () => {
  it.each<[string, CapabilityViewOptions]>([
    ["vi web", {}],
    ["en web", { locale: "en" }],
    ["vi bot, commerce-free", { channel: "atum_bot", commerceFree: true }],
    ["en bot, commerce-free", { channel: "atum_bot", commerceFree: true, locale: "en" }],
    ["vi shared", { shared: true }],
  ])("is pinned for %s", (_name, options) => {
    expect(render(options)).toMatchSnapshot();
    expect(render(options)).toBe(render(options));
  });

  it("omits empty sections and every action rule in a shared room", () => {
    const shared = render({ shared: true });
    expect(shared).toContain("### Màn hình");
    expect(shared).not.toMatch(/Thao tác|open_app_screen|lookup_company/);
    expect(render({ commerceFree: true })).not.toMatch(/buy_plan|goi-dich-vu|99\.000/);
  });

  it("leaves the v0.2 navigation prompt byte-identical", () => {
    const capabilities = registry();
    const map = defineAppNavigationMap({
      appName: capabilities.appName,
      routes: capabilities.routes,
      ...(capabilities.supportPolicy === undefined ? {} : { supportPolicy: capabilities.supportPolicy }),
    });
    for (const commerceFree of [true, false]) {
      expect(renderAppNavigationPrompt(capabilities, { commerceFree })).toBe(renderAppNavigationPrompt(map, { commerceFree }));
    }
  });
});
