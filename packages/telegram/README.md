# `@anka-ventures/expert-telegram`

> **Deprecated.** This package gets no further releases. The SDK is aimed at apps
> built for the Atum ecosystem, which reach people through Atum rather than
> Telegram. Version 0.1.0 stays installable as is.

Plans and executes bounded Telegram delivery for an already-saved assistant
reply. It contains no bot SDK, token, network client, recipient lookup,
persistence, generation, retry, compensation or inbound webhook behavior.

```ts
import { deliverTelegramReply } from "@anka-ventures/expert-telegram";

const report = await deliverTelegramReply({
  reply: {
    replyId: savedReply.id,
    inputIdentity: savedReply.turnId,
    parts: [
      { kind: "text", text: savedReply.text },
      {
        kind: "link",
        text: "Your saved result is ready.",
        buttonLabel: "Open",
        url: savedReply.url,
      },
    ],
  },
  recipient: telegramChatId,
  reference: { replyToMessageId, messageThreadId },
  transport: part => hostTelegramTransport.send(part),
});
```

Text is split at Telegram's 4,096-character bound without removing whitespace
or breaking surrogate pairs. Photo captions use the 1,024-character bound.
Text, photos and URL-button messages retain source order and the caller's reply
and topic references. The adapter calls the injected transport once for each
attempted part and only advances after an accepted receipt.

Every plan also carries a deterministic `deliveryId` bound to the saved reply
content, input identity, recipient and reply/topic reference. To resume a
partial delivery, pass an `acceptedPrefix` containing that exact `deliveryId`
and an exact ordered prefix of planned `partId`s. The adapter skips only that
prefix, preserves the original indexes and IDs for later parts, and returns the
complete accepted prefix in `acceptedPartIds`. A changed reply, input identity,
recipient or reference rejects the proof before transport is called. The host
must supply the prefix only from durable accepted receipts.

`retryable` and `refused` require the transport to assert `confirmedNoSend`.
Thrown, malformed, receipt-less accepted and explicitly ambiguous results are
`unknown`. On any non-acceptance the adapter stops, returns ordered receipts for
the attempted prefix and returns the untouched planned suffix in `remaining`.
It never regenerates, retries, compensates, looks up another recipient or sends
another part after uncertainty. The host owns durable reconciliation and may
use `deliveryId`, deterministic `partId` and accepted `receiptId` to compare a
replay with its saved delivery state.

Only plain text, HTTPS photos and HTTPS URL buttons are supported. Parse modes,
albums, files, reactions, credentials and live API calls remain host concerns.
