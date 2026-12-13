# `@anka-ventures/expert-atum-devkit`

Development-only CLI (`atum-app`) and plain `node:http` starter template for
Atum ecosystem apps with full Level 2 conformance (`@atum-platform/app-protocol@0.2.0`).

## Commands

| Command | Purpose |
| --- | --- |
| `atum-app init [dir] --bootstrap-dir <dir>` | Scaffold a new plain `node:http` Atum app, verify and vendor the three pre-npm bootstrap archives into `vendor/atum/`, write `vendor/atum/OWNED.json`, and generate `package-lock.json`. |
| `atum-app verify [--url <base>]` | Run full L2 static (`S1`–`S10`, `S11` `platform_side`) and runtime (`H1`–`H8`) conformance checks against a dual-transport loopback mock Atum platform (v1 + v2 Bot API) and write strict `atum/conformance-report.json`. |
| `atum-app verify --attest --url <url> --deployed-revision <rev> --runner <id> [--trusted-protocol <path>] [--out <file>]` | Emit independent `atum.app-conformance-evidence/1` from an operator-controlled runner against a live deployed target, verifying its live revision, correlated mock interactions, clean git tree, trusted external protocol install, and full L2 pass set. |
| `atum-app handoff [--out <dir>]` | Recompute every submission input hash, asset hash, vector hash, git revision/cleanliness, devkit version, and protocol version/integrity against `atum/conformance-report.json`; refuse on any mismatch or dirty tree; emit `atum/submission/` for `app-promote plan --submission`. |
| `atum-app doctor [--use-registry]` | Verify app-local package resolution and `vendor/atum/OWNED.json` integrity, or switch vendored archives to npm registry specs safely after verification in a temporary directory. |

## Pre-npm bootstrap

Before `@atum-platform/app-protocol`, `@anka-ventures/expert-atum`, and
`@anka-ventures/expert-atum-devkit` are published to npm, build the three-archive
bootstrap bundle once inside `expert-app-sdk`:

```sh
node scripts/build-devkit-bootstrap.mjs --out /tmp/atum-bootstrap --local-pack
# or, with an exact CI release archive verified against release/app-protocol/reference.json:
node scripts/build-devkit-bootstrap.mjs --out /tmp/atum-bootstrap --protocol-archive /path/to/atum-platform-app-protocol-0.2.0.tgz
```

Then, in any clean directory outside the SDK checkout:

```sh
npm install --ignore-scripts /tmp/atum-bootstrap/anka-ventures-expert-atum-devkit-0.2.0.tgz
npx atum-app init ./my-app --bootstrap-dir /tmp/atum-bootstrap
cd my-app
npm ci --ignore-scripts
npm run atum:verify
npm test
git init && git add . && git commit -m "initial"
npm run atum:verify
npm run atum:handoff
```

## Scope limit

`atum/conformance-report.json` is developer feedback and a submission attachment
only. It proves the app's side of each executed check and never substitutes for
platform projection checks or `app_versions.conformance_evidence_digest`.
