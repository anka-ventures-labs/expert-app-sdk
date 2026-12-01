# `@anka-ventures/expert-zalo`

> **Deprecated.** This package gets no further releases. The SDK is aimed at apps
> built for the Atum ecosystem, which reach people through Atum rather than
> Zalo. Version 0.1.0 stays installable as is.

Plans and executes bounded Zalo delivery for an already-saved assistant reply.
It contains no Zalo SDK, bridge client, credential, network call, recipient
lookup, database, generation, retry, compensation or inbound authentication.

```ts
import { deliverZaloReply } from "@anka-ventures/expert-zalo";

const report = await deliverZaloReply({
  reply: {
    replyId: savedReply.id,
    inputIdentity: savedReply.turnId,
    parts: [
      { kind: "text", text: savedReply.text },
      { kind: "link", label: "Open result", url: savedReply.url },
    ],
  },
  threadId: zaloThreadId,
  reference: { threadType: "user", replyToMessageId },
  transport: part => hostZaloTransport.send(part),
});
```

Text is split at Zalo's 2,000-character bound without removing whitespace or
breaking surrogate pairs. Images and captions retain order. Links remain a
bounded plain-text label plus HTTPS URL instead of adopting Telegram button or
parse-mode behavior. Every planned part carries the exact caller-owned thread
and reply reference.

The adapter calls the injected transport once for each attempted part and only
advances after an accepted receipt. `retryable` and `refused` require explicit
`confirmedNoSend`; thrown, malformed, receipt-less accepted and ambiguous
results become `unknown`. Any non-acceptance stops delivery and returns ordered
receipts plus the untouched suffix in `remaining`. The adapter never retries,
regenerates, compensates, resolves a recipient or attempts another part after
uncertainty. Hosts reconcile using the saved `replyId`, `inputIdentity`, stable
`partId` and accepted transport `receiptId`.

Every plan also carries a deterministic `deliveryId` bound to the saved reply
content, input identity, thread recipient and reply reference. To resume a
partial delivery, pass an `acceptedPrefix` containing that exact `deliveryId`
and an exact ordered prefix of planned `partId`s. The adapter skips only that
prefix, preserves the original indexes and IDs for later parts, and returns the
complete accepted prefix in `acceptedPartIds`. A changed reply, input identity,
recipient or reference rejects the proof before transport is called. The host
must supply the prefix only from durable accepted receipts.

Only plain text, HTTPS images and plain HTTPS links are supported. Stickers,
rich cards, credentials, bridge signing, live APIs and delivery policy remain
host concerns.
