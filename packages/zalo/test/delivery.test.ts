import { describe, expect, it, vi } from "vitest";

import {
  ZALO_TEXT_LIMIT,
  deliverZaloReply,
  planZaloDelivery,
  splitZaloText,
  type ZaloSavedAssistantReply,
  type ZaloTransport,
} from "../src/index.js";

const reference = {
  threadType: "user",
  replyToMessageId: "message-42",
} as const;

function savedReply(
  parts: ZaloSavedAssistantReply["parts"],
): ZaloSavedAssistantReply {
  return {
    replyId: "reply-synthetic",
    inputIdentity: "turn-synthetic-v1",
    parts,
  };
}

describe("Zalo delivery", () => {
  it("uses the 2000-character boundary without corrupting Unicode", () => {
    const exact = "x".repeat(ZALO_TEXT_LIMIT);
    expect(splitZaloText(exact)).toEqual([exact]);

    const text = `${"x".repeat(ZALO_TEXT_LIMIT - 1)}🌕y`;
    const chunks = splitZaloText(text);
    expect(chunks).toHaveLength(2);
    expect(chunks.map((chunk) => chunk.length)).toEqual([
      ZALO_TEXT_LIMIT - 1,
      3,
    ]);
    expect(chunks.join("")).toBe(text);
  });

  it("plans bounded plain text, image, and plain-link payloads in order", () => {
    const longText = `${"a".repeat(ZALO_TEXT_LIMIT)}b`;
    const plan = planZaloDelivery({
      reply: savedReply([
        { kind: "text", text: longText },
        {
          kind: "image",
          url: "https://example.invalid/image.png",
          caption: "Synthetic caption 🌙",
        },
        {
          kind: "link",
          label: "Open the saved result",
          url: "https://example.invalid/result",
        },
      ]),
      threadId: "thread-synthetic",
      reference,
    });

    expect(plan.parts.map((part) => part.payload.kind)).toEqual([
      "text",
      "text",
      "image",
      "link",
    ]);
    expect(plan.parts.every((part) => part.threadId === "thread-synthetic")).toBe(
      true,
    );
    expect(plan.parts.every((part) => part.reference.replyToMessageId === "message-42"))
      .toBe(true);
    expect(plan.parts.at(-1)?.payload).toEqual({
      kind: "link",
      text: "Open the saved result\nhttps://example.invalid/result",
      url: "https://example.invalid/result",
    });
  });

  it("invokes the transport once per accepted part and retains receipt IDs", async () => {
    const transport = vi.fn<ZaloTransport>(async (part) => ({
      kind: "accepted",
      receiptId: `zalo-${part.partIndex}`,
    }));
    const reply = savedReply([
      { kind: "text", text: "First" },
      { kind: "image", url: "https://example.invalid/second.png" },
      {
        kind: "link",
        label: "Third",
        url: "https://example.invalid/third",
      },
    ]);

    const report = await deliverZaloReply({
      reply,
      threadId: "thread-synthetic",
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
        partId: "reply-synthetic:zalo:0",
        partIndex: 0,
        outcome: "accepted",
        receiptId: "zalo-0",
      },
      {
        partId: "reply-synthetic:zalo:1",
        partIndex: 1,
        outcome: "accepted",
        receiptId: "zalo-1",
      },
      {
        partId: "reply-synthetic:zalo:2",
        partIndex: 2,
        outcome: "accepted",
        receiptId: "zalo-2",
      },
    ]);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("retains the accepted prefix and untouched suffix after refusal", async () => {
    const transport = vi.fn<ZaloTransport>(async (part) =>
      part.partIndex === 0
        ? { kind: "accepted", receiptId: "accepted-prefix" }
        : {
            kind: "refused",
            confirmedNoSend: true,
            reason: "recipient_blocked",
          });

    const report = await deliverZaloReply({
      reply: savedReply([
        { kind: "text", text: "First" },
        { kind: "text", text: "Second" },
        { kind: "image", url: "https://example.invalid/third.png" },
      ]),
      threadId: "thread-synthetic",
      reference,
      transport,
    });

    expect(report.outcome).toBe("refused");
    expect(report.receipts.map((receipt) => receipt.outcome)).toEqual([
      "accepted",
      "refused",
    ]);
    expect(report.acceptedPartIds).toEqual(["reply-synthetic:zalo:0"]);
    expect(report.remaining.map((part) => part.payload.kind)).toEqual(["image"]);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("returns retryable only with confirmed no-send evidence", async () => {
    const report = await deliverZaloReply({
      reply: savedReply([{ kind: "text", text: "One part" }]),
      threadId: "thread-synthetic",
      reference,
      transport: async () => ({
        kind: "retryable",
        confirmedNoSend: true,
        reason: "rate_limited",
      }),
    });

    expect(report.outcome).toBe("retryable");
    expect(report.receipts[0]).toMatchObject({
      outcome: "retryable",
      reason: "rate_limited",
    });
  });

  it.each([
    ["thrown", async () => { throw new Error("ambiguous"); }, "transport_threw"],
    [
      "ambiguous",
      async () => ({ kind: "refused", reason: "missing proof" }) as never,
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
    const report = await deliverZaloReply({
      reply: savedReply([
        { kind: "text", text: "First" },
        { kind: "text", text: "Never attempted" },
      ]),
      threadId: "thread-synthetic",
      reference,
      transport: send,
    });

    expect(report.outcome).toBe("unknown");
    expect(report.receipts).toEqual([
      {
        partId: "reply-synthetic:zalo:0",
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
          label: "Stable link",
          url: "https://example.invalid/stable",
        },
      ]),
      threadId: "thread-synthetic",
      reference,
    } as const;

    const first = planZaloDelivery(input);
    const replay = planZaloDelivery(input);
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
        { kind: "image", url: "https://example.invalid/third.png" },
      ]),
      threadId: "thread-synthetic",
      reference,
    } as const;
    const plan = planZaloDelivery(input);
    const transport = vi.fn<ZaloTransport>(async (part) => ({
      kind: "accepted",
      receiptId: `resumed-${part.partIndex}`,
    }));

    const report = await deliverZaloReply({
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
      partId: "reply-synthetic:zalo:2",
      partIndex: 2,
    });
    expect(report).toMatchObject({
      deliveryId: plan.deliveryId,
      outcome: "accepted",
      acceptedPartIds: plan.parts.map((part) => part.partId),
      remaining: [],
    });
  });

  it("rejects prefix reuse when reply, input, recipient, or reference changes", async () => {
    const original = {
      reply: savedReply([
        { kind: "text", text: "First" },
        { kind: "text", text: "Second" },
      ]),
      threadId: "thread-synthetic",
      reference,
    } as const;
    const plan = planZaloDelivery(original);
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
      { ...original, threadId: "another-thread" },
      {
        ...original,
        reference: { ...reference, replyToMessageId: "message-43" },
      },
    ];

    for (const changed of changedInputs) {
      const transport = vi.fn<ZaloTransport>();
      await expect(deliverZaloReply({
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
      threadId: "thread-synthetic",
      reference,
    } as const;
    const plan = planZaloDelivery(input);
    const transport = vi.fn<ZaloTransport>();

    await expect(deliverZaloReply({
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
    const first = planZaloDelivery({
      reply,
      threadId: "thread-one",
      reference,
    });
    const anotherRecipient = planZaloDelivery({
      reply,
      threadId: "thread-two",
      reference,
    });
    const anotherReference = planZaloDelivery({
      reply,
      threadId: "thread-one",
      reference: { ...reference, threadType: "group" },
    });

    expect(new Set([
      first.deliveryId,
      anotherRecipient.deliveryId,
      anotherReference.deliveryId,
    ]).size).toBe(3);
  });
});
