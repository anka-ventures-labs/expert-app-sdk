# `@anka-ventures/expert-atum-devkit`

Development-only CLI (`atum-app`) and plain `node:http` starter template for
Atum ecosystem apps with `@atum-platform/app-protocol@0.4.0`, `atum.app-submission/2`
(plus backwards-compatible `/1`), two-phase attestation, and developer intake commands.

## Commands

| Command | Purpose |
| --- | --- |
| `atum-app init [dir] --bootstrap-dir <dir> [--profile account-linking\|chat-only] [--submission-version 2\|1]` | Scaffold a new plain `node:http` Atum app (`/2` by default, enforcing lowercase alphanumeric `/2` slugs), verify and vendor the three pre-npm bootstrap archives into `vendor/atum/`, write `vendor/atum/OWNED.json`, and generate `package-lock.json`. |
| `atum-app verify [--url <base>]` | Run full L2 static (`S1`–`S10`, `S11` `platform_side`) and runtime (`H1`–`H8`, plus `H9` for an app that subscribes to `chip_refresh`) conformance checks via DNS/TLS/bounds-guarded HTTP against a dual-transport loopback mock Atum platform and write strict `atum/conformance-report.json`. |
| `atum-app verify --attest-local --bundle <dir> [--trusted-protocol <path>] [--out <file>]` | Phase (a) local attestation: recomputes `bundle_id`, `submission_digest`, and every file hash in a vetted `/2` bundle without needing a git checkout, unpacks `source.tar`, and runs full local conformance on loopback. |
| `atum-app verify --live-probe --bundle <dir> --url <https-origin> [--trusted-protocol <path>] [--out <file>]` | Phase (b) credential-free live probes through guarded HTTPS fetch checking health `revision` and `declarations_sha256` parity before & after, surface routes, authorize redirect origin, and unauthorized lifecycle/webhook rejections. |
| `atum-app handoff [--out <dir>]` | Version-aware handoff: for `/2`, hashes the icon + look assets, writes uncompressed `source.tar` from `git archive`, and emits strict `atum.app-submission-bundle/2` `MANIFEST.json` with `bundle_id`. Existing `/1` projects continue emitting `atum.app-submission-bundle/1`. |
| `atum-app submit [--bundle <dir>] [--resume] [--predecessor-version <uuid>] [--supersedes-submission <uuid>] [--endpoint <url>] [--json]` | Submit a vetted `/2` bundle to the Atum developer intake API using `ATUM_DEVELOPER_TOKEN`, uploading only files not yet stored (`expected` or `missing`) and completing the bundle. |
| `atum-app verify-domain <submission-id> [--reissue] [--endpoint <url>] [--json]` | Issue or verify a domain-proof challenge for a submitted bundle. |
| `atum-app status [submission-id] [--endpoint <url>] [--json]` | Show developer submission status or list submissions. |
| `atum-app doctor [--use-registry]` | Verify app-local package resolution and `vendor/atum/OWNED.json` integrity, or switch vendored archives to npm registry specs safely after verification in a temporary directory. |

For both attestation phases use the operator's **installed release archive** as
`--trusted-protocol`, outside the submitted bundle. Pass `--expected-bundle-id`
and `--expected-submission-digest` from intake and the accepted origin via
`--origin` (local) or `--url` (live). For the starter, prepare dependencies
from the archived lockfile with `npm ci --ignore-scripts`, then pass their
`--node-modules <dir>` to the isolated, network-disabled local run. The devkit
rejects embedded `node_modules` and checks the runner's installed protocol tree.

`submit --resume` finds an open submission by bundle ID. Keep the original
handoff directory: even a regenerated report or manifest can change frozen
upload bytes. A resume never creates a fresh submission.

## Submission icons

The starter includes a 512×512 PNG. For `/2`, `verify` (S10) and `handoff` check
square, single-frame PNG, JPEG and WebP images of at least 256×256 pixels, or
square SVGs sanitized by the app protocol. Keep Sharp's platform-specific
optional dependencies installed. The devkit uses Sharp to check the rendered
dimensions and 131,072-byte PNG budget locally. Handoff preserves the original
source bytes.

## Light + dark Look Packs

Paired light + dark Look Packs (`accent.dark`, `chat.background.dark`,
`chat.tokens_dark`, `panel.background.dark`, `panel.chrome.dark`,
`panel.page_base.dark`) are **optional but encouraged** so integrated apps match
Atum shell's light and dark themes cleanly. `chat.tokens_dark` falls back to
`chat.tokens` on older clients or when omitted. For the Desktop panel Connect
button, ensure `#FFFFFF` on `accent.dark >= 4.5:1` and `accent.dark` against the
dark panel worst-pixel background `>= 3:1`. The starter template ships with a
passing paired light + dark Look Pack in `atum/look/submission.json`.

## Pre-npm bootstrap

Before `@atum-platform/app-protocol`, `@anka-ventures/expert-atum`, and
`@anka-ventures/expert-atum-devkit` are published to npm, build the three-archive
bootstrap bundle once inside `expert-app-sdk`:

```sh
node scripts/build-devkit-bootstrap.mjs --out /tmp/atum-bootstrap --local-pack
# or, with an exact CI release archive verified against release/app-protocol/reference.json:
node scripts/build-devkit-bootstrap.mjs --out /tmp/atum-bootstrap --protocol-archive /path/to/atum-platform-app-protocol-0.4.0.tgz
```

Then, in any clean directory outside the SDK checkout:

```sh
npm install --ignore-scripts /tmp/atum-bootstrap/anka-ventures-expert-atum-devkit-0.5.0.tgz
npx atum-app init ./myatumapp --bootstrap-dir /tmp/atum-bootstrap
cd myatumapp
npm ci --ignore-scripts
npm run atum:verify
npm test
git init && git add . && git commit -m "initial"
npm run atum:verify
npm run atum:handoff
```

## Private texts in tests

`startMockAtumPlatform` can act as the person in the chat. `mock.sendText(chatId,
text, { panelContext })` posts a private message to the registered webhook, with
an optional side-panel context that is sent exactly as given.
`mock.pressReply(chatId, "Xác nhận")` presses a reply button of an earlier bot
message. Set `panelContextAvailable: true` to list `panel_context` in
`getCapabilities`.

## Scope limit

`atum/conformance-report.json` is developer feedback and a submission attachment
only. It proves the app's side of each executed check and never substitutes for
platform projection checks or `app_versions.conformance_evidence_digest`.
