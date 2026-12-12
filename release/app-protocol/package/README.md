# Atum App Protocol

`@atum-platform/app-protocol` is the public contract between Atum and an app
that talks to it through the Atum Bot API. It holds the wire schemas, a set of
behavioural vectors recorded from Atum's own handlers, and a frozen table of
rejection reasons. It contains no client; the Expert App SDK builds its client
on this package.

## Install

Use Node.js 20.9 or later with ESM or CommonJS. The only dependency is Zod.
Before the first registry release, install the reviewed archive locally.

```sh
npm install ./atum-platform-app-protocol-0.1.0.tgz
```

After publication, use `npm install @atum-platform/app-protocol`.

## What it contains

- **Bot API wire (`atum.bot-api/1.1` to `1.5`).** Request and response schemas
  for all 14 methods (`BotApiMethodRequestSchemas`, `BotApiMethodResponseSchemas`),
  the webhook `Update` (message, photo, chip dismiss), the error envelope
  (`BotApiErrorSchema`), the idempotency key, buttons and cards, chat chips,
  capabilities, the start parameter and the shared glyph vocabulary.
- **Launch and link shapes** that the panel methods carry (`redeemLaunch`,
  `getLinkAttempt`, `completeLink`, `authorizeLaunch`). Verifying a signed launch
  envelope is not part of this release.
- **Rejection reasons.** `classifyBotApiRejection(error_code, description)` maps
  every 4xx description Atum returns to a closed reason, and says whether the
  refusal is definite.
- **Behavioural vectors** in `vectors/bot-api-wire-1.json`: request and response
  pairs produced by running Atum's Bot API handlers, for every method and every
  rejection reason. Use them to build a mock platform or contract tests.

## Validate a request and act on a refusal

```ts
import {
  BotApiErrorSchema,
  BotApiMethodRequestSchemas,
  classifyBotApiRejection,
} from "@atum-platform/app-protocol";

const body = BotApiMethodRequestSchemas.sendMessage.parse({
  chat_id: 101,
  text: "<b>Ready</b>",
  parse_mode: "HTML",
});

// Pass the HTTP status and decoded body from the same sendMessage response.
function permitsPlainTextFallback(status: number, payload: unknown): boolean {
  const error = BotApiErrorSchema.safeParse(payload);
  if (status !== 400 || !error.success || error.data.error_code !== status) return false;
  const rejection = classifyBotApiRejection(status, error.data.description);
  return rejection?.definite === true && rejection.reason === "parse_entities";
}
```

After a definite formatting refusal, save the plain-text variant and its own
idempotency key before sending it. Treat transport failures, 5xx responses,
unrecognized errors and conflicting status fields as unknown outcomes.
Atum retains send keys for 24 hours. Within that window, reuse the original
payload and key for a retry after a lost response. After that window, reconcile
delivery before sending again. A 429 during authentication can precede replay
lookup, so it leaves any previous uncertain send unresolved. The same applies
to a repeated link completion that returns `invalid panel operation`. Check
the binding before attempting another change.
On an idempotency conflict, reconcile the stored operation before taking
further action. The original message may already have been delivered.

## Compatibility

Each wire profile is frozen; changes arrive as additive profiles. The rejection
table is versioned (`BOT_API_REJECTION_TABLE_VERSION`). Atum's tests fail when a
handler's description is missing from the table or a vector's response changes,
so a wording change cannot silently disable an app's fallback.

The exported names are fixed by an allow-list test; platform internals are not
published.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
