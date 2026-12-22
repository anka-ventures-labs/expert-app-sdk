import { vi } from "vitest";
import {
  createMemoryPendingActionStore,
  defineAppCapabilities,
  type ActionAuditEvent,
  type ActionOutcome,
  type ActionTurn,
  type AppCapabilities,
} from "../../src/actions.js";

/** A made-up tax helper. Nothing here is a real person, price or record. */
export interface Host {
  version: number;
  readonly writes: { readonly key: string; readonly value: unknown }[];
}

export const ORIGIN = "https://app.example.test";
export const REPORT_ID = "3f2b6c1e-7a54-4d0e-9a51-0c2f6d1b8e77";

export function handlers() {
  return {
    lookup: vi.fn(async (): Promise<ActionOutcome> => ({
      status: "ok",
      summary: { vi: "Tìm thấy 1 kết quả.", en: "Found 1 result." },
      data: { name: "Công ty Mẫu", active: true },
    })),
    save: vi.fn(async (input: unknown, context: { idempotencyKey: string; host: Host }): Promise<ActionOutcome> => {
      context.host.writes.push({ key: context.idempotencyKey, value: input });
      return { status: "ok", summary: { vi: "Đã lưu ghi chú.", en: "Note saved." } };
    }),
    prepare: vi.fn(async (input: { readonly [key: string]: unknown }, context: { host: Host; locale: string }) => ({
      summary: {
        title: { vi: "Ghi nhận số liệu", en: "Record a figure" },
        lines: [{ vi: `Giá trị mới: ${String(input.value)}`, en: `New value: ${String(input.value)}` }],
      },
      fingerprint: `v${context.host.version}`,
    })),
    record: vi.fn(async (
      input: unknown,
      context: { idempotencyKey: string; host: Host; expectedFingerprint: string },
    ): Promise<ActionOutcome> => {
      if (context.expectedFingerprint !== `v${context.host.version}`) {
        return { status: "refused", reason: { vi: "Số liệu đã thay đổi.", en: "The figure changed." } };
      }
      context.host.writes.push({ key: context.idempotencyKey, value: input });
      return { status: "ok", summary: { vi: "Đã ghi nhận số liệu.", en: "Figure recorded." } };
    }),
  };
}

export function registry(h = handlers()): AppCapabilities<Host> {
  return defineAppCapabilities<Host>({
    appName: "Sổ Mẫu",
    supportPolicy: "Liên hệ trong mục Trợ giúp.",
    routes: [
      {
        id: "vault",
        path: "/kho-ho-so",
        label: "Kho hồ sơ",
        description: "Tài liệu đã tải lên",
        whenToSuggest: "người dùng hỏi tài liệu ở đâu",
        howTo: ["Mở Kho hồ sơ.", "Chọn tài liệu."],
        guideId: "vault-tour",
        atumRouteId: "vault",
        localized: {
          en: {
            label: "Vault",
            description: "Uploaded documents",
            whenToSuggest: "the user asks where a document is",
            howTo: ["Open the Vault.", "Pick a document."],
          },
        },
      },
      {
        id: "report",
        path: "/bao-cao/:report",
        label: "Báo cáo",
        description: "Một báo cáo",
        whenToSuggest: "người dùng hỏi về một báo cáo",
        params: { report: "uuid" },
        query: { tab: ["summary", "detail"] },
      },
      {
        id: "chart",
        path: "/thi-truong",
        fragment: "stock=:symbol",
        label: "Biểu đồ",
        description: "Biểu đồ một mã",
        whenToSuggest: "người dùng hỏi về một mã",
        params: { symbol: "ticker" },
        channels: ["web", "atum_bot"],
      },
      {
        id: "offers",
        path: "/goi-dich-vu",
        label: "Gói dịch vụ",
        description: "Các gói trả phí 99.000₫",
        whenToSuggest: "người dùng hỏi về gói trả phí",
        commerceOnly: true,
      },
      {
        id: "privacy",
        path: "/quyen-rieng-tu",
        label: "Quyền riêng tư",
        description: "Quản lý đồng ý",
        whenToSuggest: "người dùng muốn đổi đồng ý",
      },
    ],
    actions: [
      {
        id: "lookup_company",
        label: { vi: "Tra cứu doanh nghiệp", en: "Look up a company" },
        description: "Looks up public company details.",
        whenToUse: "The user gives a tax number.",
        effect: "read",
        policy: "execute_now",
        input: {
          type: "object",
          properties: { tax_number: { type: "string", minLength: 3, maxLength: 14 } },
          required: ["tax_number"],
          additionalProperties: false,
        },
        handler: h.lookup,
      },
      {
        id: "save_note",
        label: { vi: "Lưu ghi chú", en: "Save a note" },
        description: "Saves a private note.",
        whenToUse: "The user asks to save a note.",
        effect: "create",
        policy: "execute_now",
        screen: "vault",
        input: {
          type: "object",
          properties: { text: { type: "string", minLength: 1, maxLength: 200 } },
          required: ["text"],
          additionalProperties: false,
        },
        claimPatterns: [/lưu (?:lại )?(?:một )?ghi chú/iu, /saved? (?:the|your|a) note/iu, /note (?:has been )?saved/iu],
        handler: h.save,
      },
      {
        id: "record_figure",
        label: { vi: "Ghi nhận số liệu", en: "Record a figure" },
        description: "Records a figure the user declares.",
        whenToUse: "The user states a figure and asks to record it.",
        effect: "update",
        policy: "confirm_first",
        screen: "vault",
        input: {
          type: "object",
          properties: { value: { type: "integer", minimum: 0, maximum: 1_000_000_000 } },
          required: ["value"],
          additionalProperties: false,
        },
        claimPatterns: [/ghi nhận/iu, /\brecord(?:ed)?\b/iu],
        prepare: h.prepare,
        handler: h.record,
      },
      {
        id: "buy_plan",
        label: { vi: "Mua gói", en: "Buy a plan" },
        description: "Opens the plan page.",
        whenToUse: "The user wants to buy a plan.",
        effect: "payment",
        policy: "handoff_only",
        commerce: true,
        input: {
          type: "object",
          properties: { sku: { type: "string", enum: ["basic", "plus"] } },
          additionalProperties: false,
        },
        claimPatterns: [/mua gói/iu, /bought/iu],
        handoff: {
          screen: "offers",
          reason: { vi: "Bạn cần tự hoàn tất việc mua.", en: "You need to complete the purchase yourself." },
        },
      },
      {
        id: "allow_memory",
        label: { vi: "Bật ghi nhớ", en: "Turn on memory" },
        description: "Opens the consent page.",
        whenToUse: "The user wants to turn memory on.",
        effect: "opt_in",
        policy: "handoff_only",
        input: { type: "object", properties: {}, additionalProperties: false },
        claimPatterns: [/bật ghi nhớ/iu, /turned on memory/iu],
        handoff: {
          screen: "privacy",
          reason: { vi: "Chỉ bạn mới có thể đồng ý.", en: "Only you can give consent." },
        },
      },
    ],
  });
}

let turnNumber = 0;

export function turn(overrides: Partial<ActionTurn<Host>> = {}): ActionTurn<Host> {
  turnNumber += 1;
  return {
    commerceFree: false,
    channel: "web",
    locale: "en",
    shared: false,
    bindingRevision: "binding-1",
    authorize: () => true,
    scope: { kind: "ordinary-private", appId: "app-1", accountId: "account-1", conversationId: "conversation-1" },
    turnId: `turn-${turnNumber}`,
    host: { version: 1, writes: [] },
    ...overrides,
  };
}

export function clock(start = "2026-01-01T00:00:00.000Z") {
  let time = Date.parse(start);
  return { now: () => new Date(time), advance: (seconds: number) => { time += seconds * 1_000; } };
}

export function auditLog() {
  const events: ActionAuditEvent[] = [];
  return { events, onEvent: (event: ActionAuditEvent) => { events.push(event); } };
}

export { createMemoryPendingActionStore };
