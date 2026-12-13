import { describe, expect, it } from "vitest";
import {
  APP_CONFORMANCE_REPORT_PROFILE,
  APP_SUBMISSION_PROFILE,
  AppConformanceReportSchema,
  AppSubmissionSchema,
  appSubmissionDigest,
  type AppSubmission,
} from "../src/index.js";

function validSubmission(): AppSubmission {
  return {
    profile: APP_SUBMISSION_PROFILE,
    declared_origin: "https://starter.atum-app.example",
    surface: {
      panel_menu: [
        { id: "chat", label_vi: "Trò chuyện", label_en: "Chat", icon: "chat-circle", path: "/chat" },
        {
          id: "library", label_vi: "Thư viện", label_en: "Library", icon: "book-open-text", path: "/library",
          ios_route: { id: "library-reader", path: "/reader/library" },
        },
        { id: "account", label_vi: "Tài khoản", label_en: "Account", icon: "user-circle", path: "/account" },
        { id: "settings", label_vi: "Cài đặt", label_en: "Settings", icon: "gear", path: "/settings" },
      ],
      composer_actions: [
        {
          id: "library", label_vi: "Thư viện", label_en: "Library", icon: "book-open-text", path: "/library",
          ios_route: { id: "library-reader", path: "/reader/library" },
        },
      ],
      chat_chips: true,
      ios_non_commerce_route_ids: ["chat", "library-reader", "account", "settings"],
      starter_chips: [
        { id: "open_library", label: { vi: "Mở thư viện", en: "Open library" }, icon: "book-open-text", action: { kind: "route", route_id: "library-reader" } },
      ],
      manage: { account_route_id: "account", settings_route_id: "settings" },
    },
    about: {
      developer_name: "Starter Studio",
      website_url: "https://starter.atum-app.example/",
    },
    manage: {
      profile: "atum.app-manage/1",
      account_route_id: "account",
      settings_route_id: "settings",
    },
    launch: {
      profile: "atum.app-launch/2",
      path: "/atum/launch",
      session_route_ids: ["chat", "library", "library-reader", "account", "settings"],
    },
    panel: {
      profile: "atum.app-panel/1",
      default_page: "account",
      pages: [
        { route_id: "account", glyph: "user-circle" },
        { route_id: "settings", glyph: "gear" },
      ],
    },
  };
}

describe("AppSubmissionSchema (strict at every level)", () => {
  it("accepts a valid submission with and without optional panel, and produces a stable canonical digest", () => {
    const base = validSubmission();
    const parsed = AppSubmissionSchema.parse(base);
    expect(appSubmissionDigest(parsed)).toMatch(/^[0-9a-f]{64}$/u);
    const reordered = Object.fromEntries(Object.entries(base).reverse()) as AppSubmission;
    expect(appSubmissionDigest(reordered)).toBe(appSubmissionDigest(base));

    const withoutPanel = structuredClone(base);
    delete withoutPanel.panel;
    expect(AppSubmissionSchema.safeParse(withoutPanel).success).toBe(true);
  });

  const operatorOnlyTopLevelKeys: ReadonlyArray<[string, unknown]> = [
    ["appId", "00000000-0000-4000-8000-000000000002"],
    ["web_origin", "https://starter.atum-app.example"],
    ["audience", "https://starter.atum-app.example"],
    ["embed", { profile: "atum.panel/1", chrome: "host" }],
    ["connection", { authorizeUrl: "https://starter.atum-app.example/connect" }],
    ["authorizeUrl", "https://starter.atum-app.example/connect"],
    ["return_uris", ["https://starter.atum-app.example/callback"]],
    ["lifecycle", { delivery_url: "https://starter.atum-app.example/lifecycle" }],
    ["network_origins", [{ origin: "https://api.starter.atum-app.example", kinds: ["connect"] }]],
    ["action_capabilities", []],
    ["verification", "verified"],
    ["verification_tier", "official"],
    ["launch_policy", "public"],
    ["eligibility", true],
    ["cohort", "beta"],
    ["cohort_gated", true],
    ["roster", { default: true }],
    ["roster_state", "available"],
    ["specialist", { id: "starter" }],
    ["agentSources", []],
    ["intake_profile", "atum.intake/1"],
    ["transport_mode", "bot_api"],
    ["memory_categories", ["fact"]],
    ["app_version_id", "11111111-1111-4111-8111-111111111111"],
    ["manifest_digest", "a".repeat(64)],
    ["conformance_evidence_digest", "b".repeat(64)],
    ["evidence_digest", "c".repeat(64)],
    ["approval_state", "active"],
    ["approvals", []],
    ["presentation", { roster_default: true }],
  ];

  it.each(operatorOnlyTopLevelKeys)("rejects operator-only top-level key %s", (key, value) => {
    expect(AppSubmissionSchema.safeParse({ ...validSubmission(), [key]: value }).success).toBe(false);
  });

  it("rejects web_origin on surface and audience/embed on launch", () => {
    const withWebOrigin = validSubmission();
    (withWebOrigin.surface as Record<string, unknown>).web_origin = "https://starter.atum-app.example";
    expect(AppSubmissionSchema.safeParse(withWebOrigin).success).toBe(false);

    const withAudience = validSubmission();
    (withAudience.launch as Record<string, unknown>).audience = "https://starter.atum-app.example";
    expect(AppSubmissionSchema.safeParse(withAudience).success).toBe(false);

    const withEmbed = validSubmission();
    (withEmbed.launch as Record<string, unknown>).embed = { profile: "atum.panel/1", chrome: "host" };
    expect(AppSubmissionSchema.safeParse(withEmbed).success).toBe(false);
  });

  it("refuses trailing-slash or non-canonical declared_origin", () => {
    for (const badOrigin of [
      "https://starter.atum-app.example/",
      "http://starter.atum-app.example",
      "https://127.0.0.1",
      "https://Starter.atum-app.example",
      "https://starter.atum-app.example/path",
    ]) {
      expect(AppSubmissionSchema.safeParse({ ...validSubmission(), declared_origin: badOrigin }).success, badOrigin).toBe(false);
    }
  });

  it("refuses a panel that passes desktop but fails the iOS-reviewed projection", () => {
    const bad = validSubmission();
    bad.panel = {
      profile: "atum.app-panel/1",
      default_page: "library",
      pages: [{ route_id: "library", glyph: "book-open-text" }],
    };
    // `library` is replaced by `library-reader` on reviewed projection, so panel fails reviewed check.
    expect(AppSubmissionSchema.safeParse(bad).success).toBe(false);
  });

  it("refuses App-Review-excluded or unknown glyphs in surface routes", () => {
    const excluded = validSubmission();
    excluded.surface.panel_menu[0]!.icon = "gift";
    expect(AppSubmissionSchema.safeParse(excluded).success).toBe(false);

    const unknown = validSubmission();
    unknown.surface.panel_menu[0]!.icon = "not-a-real-glyph";
    expect(AppSubmissionSchema.safeParse(unknown).success).toBe(false);
  });

  it("requires v2 manage route iOS variants to appear in launch.session_route_ids", () => {
    const missingVariant = validSubmission();
    missingVariant.surface.panel_menu[2]!.ios_route = { id: "account-reader", path: "/reader/account" };
    missingVariant.surface.ios_non_commerce_route_ids = ["chat", "library-reader", "account-reader", "settings"];
    missingVariant.panel = { profile: "atum.app-panel/1", pages: [{ route_id: "settings", glyph: "gear" }] };
    // Missing "account-reader" from launch.session_route_ids:
    expect(AppSubmissionSchema.safeParse(missingVariant).success).toBe(false);
    missingVariant.launch!.session_route_ids.push("account-reader");
    expect(AppSubmissionSchema.safeParse(missingVariant).success).toBe(true);
  });
});

describe("AppConformanceReportSchema", () => {
  const validReport = () => ({
    profile: APP_CONFORMANCE_REPORT_PROFILE,
    generated_at: "2026-12-13T00:00:00.000Z",
    level: "L2" as const,
    partial: false,
    app_revision: { commit: "1347ffaca", clean: true },
    devkit: { name: "@anka-ventures/expert-atum-devkit", version: "0.2.0" },
    protocol: {
      name: "@atum-platform/app-protocol" as const,
      version: "0.2.0",
      mode: "local-pack" as const,
      integrity: "sha512-example",
    },
    submission_digest: "a".repeat(64),
    files: [{ path: "submission.json", sha256: "b".repeat(64), bytes: 1024 }],
    vectors: [{ path: "vectors/app-launch-v1.json", sha256: "c".repeat(64), bytes: 7974 }],
    checks: [{ id: "S1", status: "pass" as const }, { id: "S6", status: "platform_side" as const }],
  });

  it("accepts a valid report and rejects conformance_evidence_digest or path traversal", () => {
    expect(AppConformanceReportSchema.safeParse(validReport()).success).toBe(true);
    expect(AppConformanceReportSchema.safeParse({ ...validReport(), conformance_evidence_digest: "d".repeat(64) }).success).toBe(false);
    expect(AppConformanceReportSchema.safeParse({
      ...validReport(),
      files: [{ path: "../escape.json", sha256: "b".repeat(64), bytes: 10 }],
    }).success).toBe(false);
  });
});
