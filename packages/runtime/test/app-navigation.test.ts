import { describe, expect, it } from "vitest";
import { defineAppNavigationMap, renderAppNavigationPrompt } from "../src/index.js";

describe("App navigation self-guidance", () => {
  it("filters commerceOnly routes on commerce-free surfaces", () => {
    const map = defineAppNavigationMap({
      appName: "Nobitax",
      routes: [
        {
          id: "vault",
          path: "/kho-ho-so",
          label: "Kho hồ sơ",
          description: "Lưu chứng từ và báo cáo",
          whenToSuggest: "User asks where to find saved documents",
        },
        {
          id: "offers",
          path: "/goi-ho-so",
          label: "Gói dịch vụ",
          description: "Mua báo cáo chuyên sâu",
          whenToSuggest: "User asks about paid packages",
          commerceOnly: true,
        },
      ],
    });

    const webPrompt = renderAppNavigationPrompt(map, { commerceFree: false });
    expect(webPrompt).toContain("/kho-ho-so");
    expect(webPrompt).toContain("/goi-ho-so");

    const botPrompt = renderAppNavigationPrompt(map, { commerceFree: true });
    expect(botPrompt).toContain("/kho-ho-so");
    expect(botPrompt).not.toContain("/goi-ho-so");
  });
});
