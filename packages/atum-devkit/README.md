# `@anka-ventures/expert-atum-devkit`

Development-only CLI (`atum-app`) and plain `node:http` starter template for
Atum ecosystem apps.

> **S1 status — partial: static checks, webhook and unauthenticated behaviour only.**
>
> Until `@atum-platform/app-protocol >= 0.2.0` ships in Slice S2, the starter
> template's protected handlers (launch redemption, lifecycle callbacks, and
> session-required pages) stay **closed** and return fixed refusals. `atum-app verify`
> executes Level 1 checks (`S1`, `S2`, `S7`, `S8`, `H2` missing/malformed code,
> `H3` refusal, `H5` off-origin links, `H6` Bot API webhook against a loopback
> mock, and `H7` guest view) and reports every Level 2 check requiring verified
> sessions or 0.2.0 schemas as `unavailable: needs app-protocol >= 0.2.0`.
> `atum-app handoff` is **blocked** in S1 and never emits a submission bundle.

## Commands

| Command | Purpose |
| --- | --- |
| `atum-app init [dir] --bootstrap-dir <dir>` | Scaffold a new plain `node:http` Atum app, verify and vendor the three pre-npm bootstrap archives into `vendor/atum/`, write `vendor/atum/OWNED.json`, and generate `package-lock.json`. |
| `atum-app verify [--url <base>]` | Run conformance checks against the app (starting it locally or attaching to `--url`) with a loopback mock Atum Bot API and write `atum/conformance-report.json`. |
| `atum-app handoff` | Blocked in S1 (`needs app-protocol >= 0.2.0`). In S2, validates inputs and writes `atum/submission/`. |
| `atum-app doctor [--use-registry]` | Verify app-local package resolution and `vendor/atum/OWNED.json` integrity, or switch vendored archives to npm registry specs safely after verification in a temporary directory. |

## Pre-npm bootstrap

Before `@atum-platform/app-protocol`, `@anka-ventures/expert-atum`, and
`@anka-ventures/expert-atum-devkit` are published to npm, build the three-archive
bootstrap bundle once inside `expert-app-sdk`:

```sh
node scripts/build-devkit-bootstrap.mjs --out /tmp/atum-bootstrap --local-pack
# or, with an exact CI release archive verified against release/app-protocol/reference.json:
node scripts/build-devkit-bootstrap.mjs --out /tmp/atum-bootstrap --protocol-archive /path/to/atum-platform-app-protocol-0.1.0.tgz
```

Then, in any clean directory outside the SDK checkout:

```sh
npm install --ignore-scripts /tmp/atum-bootstrap/anka-ventures-expert-atum-devkit-0.1.0.tgz
npx atum-app init ./my-app --bootstrap-dir /tmp/atum-bootstrap
cd my-app
npm ci --ignore-scripts
npm run atum:verify
```

## Scope limit

`atum/conformance-report.json` is developer feedback and a submission attachment
only. It proves the app's side of each executed check and never substitutes for
platform projection checks or `app_versions.conformance_evidence_digest`.
