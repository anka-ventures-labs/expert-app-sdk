import { describe, expect, it, vi } from "vitest";

import {
  TELEGRAM_TEXT_LIMIT,
  deliverTelegramReply,
  planTelegramDelivery,
  splitTelegramText,
  type TelegramSavedAssistantReply,
  type TelegramTransport,
} from "../src/index.js";

const reference = {
  replyToMessageId: 42,
  messageThreadId: 7,
} as const;

function savedReply(
  parts: TelegramSavedAssistantReply["parts"],
): TelegramSavedAssistantReply {
  return {
    replyId: "reply-synthetic",
    inputIdentity: "turn-synthetic-v1",
    parts,
  };
}

describe("Telegram delivery", () => {
  it("uses the 4096-character boundary without corrupting Unicode", () => {
    const exact = "x".repeat(TELEGRAM_TEXT_LIMIT);
    expect(splitTelegramText(exact)).toEqual([exact]);

    const text = `${"x".repeat(TELEGRAM_TEXT_LIMIT - 1)}🙂y`;
    const chunks = splitTelegramText(text);
    expect(chunks).toHaveLength(2);
    expect(chunks.map((chunk) => chunk.length)).toEqual([
      TELEGRAM_TEXT_LIMIT - 1,
      3,
    ]);
    expect(chunks.join("")).toBe(text);
  });

  it("plans text, photo, and link payloads in order with reference parity", () => {
    const longText = `${"a".repeat(TELEGRAM_TEXT_LIMIT)}b`;
    const plan = planTelegramDelivery({
      reply: savedReply([
        { kind: "text", text: longText, disableLinkPreview: true },
        {
          kind: "photo",
          url: "https://example.invalid/image.png",
          caption: "Synthetic caption 🌙",
        },
        {
          kind: "link",
          text: "Open the saved result",
          buttonLabel: "Open",
          url: "https://example.invalid/result",
        },
      ]),
      recipient: -100123,
      reference,
    });

    expect(plan.parts.map((part) => part.payload.kind)).toEqual([
      "text",
      "text",
      "photo",
      "link",
    ]);
    expect(plan.parts.every((part) => part.recipient === -100123)).toBe(true);
    expect(plan.parts.every((part) => part.reference.replyToMessageId === 42)).toBe(
      true,
    );
    expect(
      plan.parts
        .slice(0, 2)
        .map((part) => part.payload.kind === "text" ? part.payload.text : "")
        .join(""),
    ).toBe(longText);
  });

  it("invokes the transport once per accepted part and retains receipt IDs", async () => {
    const transport = vi.fn<TelegramTransport>(async (part) => ({
      kind: "accepted",
      receiptId: `telegram-${part.partIndex}`,
    }));
    const reply = savedReply([
      { kind: "text", text: "First" },
      { kind: "photo", url: "https://example.invalid/second.png" },
      {
        kind: "link",
        text: "Third",
        buttonLabel: "Open",
        url: "https://example.invalid/third",
      },
    ]);

    const report = await deliverTelegramReply({
      reply,
      recipient: "chat-synthetic",
      reference,
      transport,
    });

    expect(report).toMatchObject({
      replyId: "reply-synthetic",
      inputIdentity: "turn-synthetic-v1",
      outcome: "accepted",
      remaining: [],
    });
    expect(report.receipts).toEqual([
      {
        partId: "reply-synthetic:telegram:0",
        partIndex: 0,
        outcome: "accepted",
        receiptId: "telegram-0",
      },
      {
        partId: "reply-synthetic:telegram:1",
        partIndex: 1,
        outcome: "accepted",
        receiptId: "telegram-1",
      },
      {
        partId: "reply-synthetic:telegram:2",
        partIndex: 2,
        outcome: "accepted",
        receiptId: "telegram-2",
      },
    ]);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("retains the accepted prefix and untouched suffix after confirmed failure", async () => {
    const transport = vi.fn<TelegramTransport>(async (part) =>
      part.partIndex === 0
        ? { kind: "accepted", receiptId: "accepted-prefix" }
        : {
            kind: "retryable",
            confirmedNoSend: true,
            reason: "rate_limited",
          });

    const report = await deliverTelegramReply({
      reply: savedReply([
        { kind: "text", text: "First" },
        { kind: "text", text: "Second" },
        { kind: "photo", url: "https://example.invalid/third.png" },
      ]),
      recipient: "chat-synthetic",
      reference,
      transport,
    });

    expect(report.outcome).toBe("retryable");
    expect(report.receipts.map((receipt) => receipt.outcome)).toEqual([
      "accepted",
      "retryable",
    ]);
    expect(report.acceptedPartIds).toEqual(["reply-synthetic:telegram:0"]);
    expect(report.remaining.map((part) => part.payload.kind)).toEqual(["photo"]);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("returns a refused receipt only with confirmed no-send evidence", async () => {
    const report = await deliverTelegramReply({
      reply: savedReply([{ kind: "text", text: "One part" }]),
      recipient: "chat-synthetic",
      reference,
      transport: async () => ({
        kind: "refused",
        confirmedNoSend: true,
        reason: "chat_not_found",
      }),
    });

    expect(report.outcome).toBe("refused");
    expect(report.receipts[0]).toMatchObject({
      outcome: "refused",
      reason: "chat_not_found",
    });
  });

  it.each([
    ["thrown", async () => { throw new Error("ambiguous"); }, "transport_threw"],
    [
      "ambiguous",
      async () => ({ kind: "retryable", reason: "missing proof" }) as never,
      "ambiguous_transport_result",
    ],
    [
      "receipt-less accepted",
      async () => ({ kind: "accepted", receiptId: "" }) as const,
      "ambiguous_transport_result",
    ],
    [
      "malformed accepted receipt",
      async () => ({ kind: "accepted", receiptId: Number.NaN }) as const,
      "ambiguous_transport_result",
    ],
    [
      "explicit unknown",
      async () => ({ kind: "unknown", reason: "connection_lost" }) as const,
      "connection_lost",
    ],
  ])("holds a %s result without another send", async (_name, transport, reason) => {
    const send = vi.fn(transport);
    const report = await deliverTelegramReply({
      reply: savedReply([
        { kind: "text", text: "First" },
        { kind: "text", text: "Never attempted" },
      ]),
      recipient: "chat-synthetic",
      reference,
      transport: send,
    });

    expect(report.outcome).toBe("unknown");
    expect(report.receipts).toEqual([
      {
        partId: "reply-synthetic:telegram:0",
        partIndex: 0,
        outcome: "unknown",
        reason,
      },
    ]);
    expect(report.remaining).toHaveLength(1);
    expect(report.acceptedPartIds).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("replays the same input identity into an identical transport payload", () => {
    const input = {
      reply: savedReply([
        { kind: "text", text: "Stable payload" },
        {
          kind: "link",
          text: "Stable link",
          buttonLabel: "Open",
          url: "https://example.invalid/stable",
        },
      ]),
      recipient: "chat-synthetic",
      reference,
    } as const;

    const first = planTelegramDelivery(input);
    const replay = planTelegramDelivery(input);
    expect(replay).toEqual(first);
    expect(replay.deliveryId).toBe(first.deliveryId);
    expect(replay.parts.every((part) => part.inputIdentity === input.reply.inputIdentity))
      .toBe(true);
  });

  it("resumes only after an exact accepted prefix without renumbering parts", async () => {
    const input = {
      reply: savedReply([
        { kind: "text", text: "First" },
        { kind: "text", text: "Second" },
        { kind: "photo", url: "https://example.invalid/third.png" },
      ]),
      recipient: "chat-synthetic",
      reference,
    } as const;
    const plan = planTelegramDelivery(input);
    const transport = vi.fn<TelegramTransport>(async (part) => ({
      kind: "accepted",
      receiptId: `resumed-${part.partIndex}`,
    }));

    const report = await deliverTelegramReply({
      ...input,
      acceptedPrefix: {
        deliveryId: plan.deliveryId,
        partIds: plan.parts.slice(0, 2).map((part) => part.partId),
      },
      transport,
    });

    expect(transport).toHaveBeenCalledOnce();
    expect(transport.mock.calls[0]?.[0]).toMatchObject({
      deliveryId: plan.deliveryId,
      partId: "reply-synthetic:telegram:2",
      partIndex: 2,
    });
    expect(report).toMatchObject({
      deliveryId: plan.deliveryId,
      outcome: "accepted",
      acceptedPartIds: plan.parts.map((part) => part.partId),
      remaining: [],
    });
    expect(report.receipts).toEqual([
      {
        partId: "reply-synthetic:telegram:2",
        partIndex: 2,
        outcome: "accepted",
        receiptId: "resumed-2",
      },
    ]);
  });

  it("rejects prefix reuse when reply, input, recipient, or reference changes", async () => {
    const original = {
      reply: savedReply([
        { kind: "text", text: "First" },
        { kind: "text", text: "Second" },
      ]),
      recipient: "chat-synthetic",
      reference,
    } as const;
    const plan = planTelegramDelivery(original);
    const acceptedPrefix = {
      deliveryId: plan.deliveryId,
      partIds: [plan.parts[0]?.partId ?? ""],
    } as const;
    const changedInputs = [
      { ...original, reply: savedReply([{ kind: "text", text: "Changed" }]) },
      {
        ...original,
        reply: { ...original.reply, inputIdentity: "turn-synthetic-v2" },
      },
      { ...original, recipient: "another-chat" },
      { ...original, reference: { ...reference, messageThreadId: 8 } },
    ];

    for (const changed of changedInputs) {
      const transport = vi.fn<TelegramTransport>();
      await expect(deliverTelegramReply({
        ...changed,
        acceptedPrefix,
        transport,
      })).rejects.toThrow("acceptedPrefix must match the exact current delivery plan");
      expect(transport).not.toHaveBeenCalled();
    }
  });

  it("rejects a non-prefix acceptance list without sending", async () => {
    const input = {
      reply: savedReply([
        { kind: "text", text: "First" },
        { kind: "text", text: "Second" },
      ]),
      recipient: "chat-synthetic",
      reference,
    } as const;
    const plan = planTelegramDelivery(input);
    const transport = vi.fn<TelegramTransport>();

    await expect(deliverTelegramReply({
      ...input,
      acceptedPrefix: {
        deliveryId: plan.deliveryId,
        partIds: [plan.parts[1]?.partId ?? ""],
      },
      transport,
    })).rejects.toThrow("acceptedPrefix partIds must be an exact ordered prefix");
    expect(transport).not.toHaveBeenCalled();
  });

  it("binds delivery identity across fan-out recipients and references", () => {
    const reply = savedReply([{ kind: "text", text: "Stable" }]);
    const first = planTelegramDelivery({
      reply,
      recipient: "chat-one",
      reference,
    });
    const anotherRecipient = planTelegramDelivery({
      reply,
      recipient: "chat-two",
      reference,
    });
    const anotherReference = planTelegramDelivery({
      reply,
      recipient: "chat-one",
      reference: { ...reference, replyToMessageId: 43 },
    });

    expect(new Set([
      first.deliveryId,
      anotherRecipient.deliveryId,
      anotherReference.deliveryId,
    ]).size).toBe(3);
  });
});
