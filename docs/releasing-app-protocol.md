# Releasing the Atum app protocol

`@atum-platform/app-protocol` is the public Bot API wire contract. It holds
schemas, behavioural vectors and rejection reasons. It is published from this
repository so that npm provenance points at public source. The source comes
from the Atum platform repository, and its archive was reviewed before export.
This repository keeps that source unchanged, isolated from the SDK workspaces.

| Path | Purpose |
| --- | --- |
| `release/app-protocol/package/` | Package source with its own `package-lock.json`. It is not an npm workspace |
| `release/tsconfig.base.json` | Compiler base the package's `tsconfig` files extend |
| `release/app-protocol/reference.json` | Reviewed contract: archive digests, every packed file, the manifest, source digests, the test count and the release digests |
| `release/app-protocol/verify.mjs` | Builds, tests, packs, compares and smoke-tests |
| `release/app-protocol/publish.mjs` | Publishes the verified archive from the workflow |
| `.github/workflows/release-app-protocol.yml` | Manual release from `main` with GitHub OIDC |

## What is checked

`verify.mjs` fails unless all of these hold:

- Every source, test and vector file matches the reviewed source byte for byte,
  and no other file is present.
- `package.json` equals the reviewed packed manifest except for
  `repository`. That field is added because npm trusted publishing requires
  `repository.url` to match the publishing GitHub repository exactly. In CI it
  must name `GITHUB_REPOSITORY`.
- All 454 tests pass, counted in the isolated run inside
  `release/app-protocol/package`. The build and typecheck use the reviewed direct
  versions: Zod 4.6.6, `@noble/hashes` 1.8.0, TypeScript 5.9.3, Vitest 4.0.3
  and `@types/node` 24.10.0. The transitive versions match the reviewed build.
- The archive from `npm pack` holds exactly the reviewed files. Every file
  except `package.json` is byte-identical to the reviewed archive, and the
  manifest differs only by `repository`. No `test/`, `scripts/` or `src/` path
  is packed: test fixtures stay in this repository and are never published.
- `reference.json` names the platform commit the source was exported from in
  `sourceCommit`.
- The archive digest matches `release.sha256`, and the uncompressed tar digest
  matches `release.tarSha256`.
- A new consumer outside the repository installs the archive and gets
  Zod 4.6.6 and `@noble/hashes` 1.8.0 from the npm registry. It checks the
  shipped vectors (including `bot-api-wire-1.json`, `app-launch-v1.json`,
  `app-launch-v2-exchange.json`, `lifecycle-v2.json`, `public-urls.json`,
  `app-manage-v1.json`, `app-panel-v1.json`, `look-pack-v1.json`,
  `manifest-submission-v2.json`, `app-submission-v2.json`, and
  `app-intake-v1.json`) plus `chat.tokens_dark` through ESM and CommonJS, and
  typechecks with `nodenext` (ESM and CommonJS) and `bundler` resolution.

The reviewed and release digests for 0.4.0 (current), exported from platform
commit `cfcb6f962b7a0768f29d87cc1d4d572a7f2626dd`:

| Archive | SHA-256 |
| --- | --- |
| Reviewed archive | `9158ed7921252cbcece853c03e451633b7b7d529648a9c7a8e39fd3eb505e3a7` |
| Release archive (`npm pack`, official Node.js 24.21.0) | `4e97a67408cb919f05f34c4ff49f3414f5fa2e3643852acc963738ef1548c5c4` |
| Release tar stream (uncompressed) | `c8a0b3298d47e2190f53d9f5c0a79937b30804d4f38f7fac08029ecf89126d1f` |

The 0.4.0 release integrity is
`sha512-uLlXHsc4/Z3W9NN0tPvz9/Iw1AIm85PDRwPWTBBHlxHdASpYrrIdAATxyTzNx4M2uIiXlkPCIcoSrJFV7IG2hA==`.

0.4.0 adds the Bot API 1.6 `chip_refresh` update and the `reportBinding`
method. Its pinned wire fixtures live in
`release/app-protocol/package/test/fixtures/bot-api-v1.6/`. The exported tests
read them from there, `reference.json` hashes each one, and none is packed.
`vectors/manifest.json` keeps `package_version` `0.3.0` because no shipped
vector changed.

Historical reviewed and release digests for 0.3.0:

| Archive | SHA-256 |
| --- | --- |
| Reviewed archive | `78dd1081d37cd8fd425e5c2359bb9753d87469210a32fe30075658c97e6609af` |
| Release archive (`npm pack`, official Node.js 24.21.0) | `bfe7cf7431426b2c7689e00cc7556cf795a3e5ab039e5fef2cc8cb27671eb2b4` |
| Release tar stream (uncompressed) | `872943023e827fdb85cc85765c0721e346d13cfa5a521e8e24a4a68e8bde4eb2` |

The 0.3.0 release integrity is
`sha512-Fh4chV9aShu9su8qzw8EpUgF8W6Jtf1lcslJR91M7Ev5w+tgCXXSmuB3KIs6uHKbyTH7IyYUrdvzCzJ9k73Niw==`.

Historical reviewed and release digests for 0.2.0:

| Archive | SHA-256 |
| --- | --- |
| Reviewed archive | `8c70806dc5b4d89b317f800b75c2a7137458dd7db89c1569c8b65d65d862ace8` |
| Release archive (`npm pack`, official Node.js 24.21.0) | `4aafed5bdf388b1b5394d156b1c3ada008734ac18aff3c54b7229af1f7c228f1` |
| Release tar stream (uncompressed) | `1a0efaef59d1cfde50cde78fa60a88d1985feec8776cda089a61d34b8df6f9ac` |

The 0.2.0 release integrity is
`sha512-ZkheBGtygIUpZIEo3BgeNTvBQCKwVhgia7aImBUFiJW7v+m5WbS0lOjDVnM0g8/QaSl3GN7Y4ZhXyHJTm7AJHw==`.

Historical reviewed and release digests for 0.1.0:

| Archive | SHA-256 |
| --- | --- |
| Reviewed archive | `05b975396a0fa8093b337231801e022fe83d16a554321cc986b5d3545ef03676` |
| Release archive (`npm pack`, Node.js 24.21.0) | `2d9067aa6a70742c7617e814a57ca1d0348fbf07ba6f4836707cb684f0e4937f` |
| Release tar stream (uncompressed) | `aec1786eb25bbd57a200d8edf16a7ab2d155385fdf4c88f3330d81280f21e864` |

The 0.1.0 release integrity is
`sha512-rCRBhQ7vG4uWNGby4IQjzhJGFnP2UGqlTuCaCYYQzpSLyCARvt+lF4yGJRhwKo57YjReXEEP3RRuiaWfEeQWtQ==`.
The tar stream is the same with other npm versions. The gzip bytes depend on
the zlib bundled with Node.js, so reproduce the archive digest with
official Node.js 24.21.0, which bundles npm 11.19.0.

## Verify locally

```sh
cd release/app-protocol/package
npm ci --ignore-scripts
cd ../../..
node release/app-protocol/verify.mjs --out "$(mktemp -d)"
```

If you have the reviewed archive, check that `reference.json` was derived from
it with `node release/app-protocol/verify.mjs --check-reviewed-archive FILE.tgz`.

CI runs the same check in the `verify / app-protocol release` job. The
existing SDK job and `npm run verify` are unchanged.

`npm audit` reports advisories in Vitest 4.0.3 and Vite. These affect their
dev servers and UI, which these runs do not start. Both are test-only tools and
not part of the published package. The workflow audits runtime dependencies
with `npm audit --omit=dev`. Upgrade the test tools in the protocol source and
in a new reviewed version, not here.

## First publication (one time)

npm can only configure a trusted publisher for a package that already exists.
This name does not exist yet. A maintainer creates it without publishing the
release contents. Then the workflow publishes 0.1.0 with GitHub OIDC and
provenance. Nobody publishes 0.1.0 from a workstation and nobody creates an
npm token.

1. **Review and merge.** Merge the change into `main`. Then check that the
   `verify / app-protocol release` job passed for that exact commit.
2. **Create the GitHub environment.** In the repository settings, create an
   environment named `npm-app-protocol`. Set **Deployment branches** to
   **Selected branches** with only `main`. Add the release owner as a required
   reviewer. Add no secrets or variables.
3. **Create the package name.** This is the npm-documented staged-publishing
   path. When you stage a package that does not exist yet, npm creates a
   public `0.0.0-stage` placeholder. The staged contents stay private until
   approved. Use npm 11.19.0 or later with 2FA on your account and publish
   rights in the `@atum-platform` scope. Work in an interactive terminal in a
   new empty directory.

   ```sh
   printf '%s\n' '{"name":"@atum-platform/app-protocol","version":"0.0.1-bootstrap.0","description":"Name reservation, not a release","license":"Apache-2.0"}' > package.json
   npm login --registry=https://registry.npmjs.org
   npm stage publish --access public --tag bootstrap
   npm stage list @atum-platform/app-protocol
   npm view @atum-platform/app-protocol versions
   ```

   Record the stage ID for `0.0.1-bootstrap.0`. **Leave it pending** during
   trust setup, publication and verification. Removing the only stage can
   remove the package record. Never approve this placeholder. If resuming,
   reuse the pending stage after verifying its identity with `npm stage view`.
   If 0.1.0 already exists, verify its integrity and provenance in step 6
   before proceeding to cleanup.
4. **Trust the workflow.** Do this within two days of step 5. An unused
   configuration expires.

   ```sh
   npm trust github @atum-platform/app-protocol \
     --repo anka-ventures-labs/expert-app-sdk \
     --file release-app-protocol.yml \
     --env npm-app-protocol \
     --allow-publish
   npm trust list @atum-platform/app-protocol
   ```

   You can enter the same values in the package's **Settings → Trusted
   publishing** on npmjs.com. Select direct publishing (`npm publish`) as the
   allowed action. New configurations default to `npm stage publish` only.
5. **Publish.** Run the workflow from `main` with the reviewed values. Then
   approve the `npm-app-protocol` deployment after `verify` passes.

   ```sh
   gh workflow run release-app-protocol.yml --repo anka-ventures-labs/expert-app-sdk --ref main \
     -f version=0.1.0 \
     -f sha256=2d9067aa6a70742c7617e814a57ca1d0348fbf07ba6f4836707cb684f0e4937f
   ```

6. **Confirm.** Check that
   `npm view @atum-platform/app-protocol@0.1.0 dist.integrity` prints the
   release integrity above. Check that the npm package page shows provenance
   from this repository and workflow. In a fresh project, run
   `npm install @atum-platform/app-protocol@0.1.0` and then
   `npm audit signatures`.
7. **Clean up the staging record.** Only after step 6 succeeds, confirm
   that the recorded ID still names this package's `0.0.1-bootstrap.0`.
   If it has already expired, skip the rejection. If the release is still
   pending or verification failed, leave the stage in place.

   ```sh
   npm stage list @atum-platform/app-protocol
   npm stage view STAGE_ID
   npm stage reject STAGE_ID
   npm view @atum-platform/app-protocol@0.1.0 dist.integrity
   npm trust list @atum-platform/app-protocol
   ```

   Substitute the recorded ID for `STAGE_ID`. Check the release integrity
   and the trusted workflow again.
8. **Lock it down.** In the package's **Settings → Publishing access**, select
   **Require two-factor authentication and disallow tokens**. Optionally, run
   `npm deprecate @atum-platform/app-protocol@0.0.0-stage "Placeholder. Use 0.1.0 or later."`.

## Later releases and recovery

The workflow accepts only a manual dispatch on `main`. Both inputs must equal
`reference.json`. Only the `publish` job, in the `npm-app-protocol`
environment, gets `id-token: write`. Publishing uses the artifact that
`verify` produced in the same run, after checking its SHA-256 again. If
`publish` fails, use **Re-run failed jobs** within the seven-day artifact
retention. The publisher skips a version that the registry already holds with
identical integrity. It stops if the registry holds different bytes. Published
versions are immutable.

For a new version:

1. Export the newly reviewed package source unchanged into
   `release/app-protocol/package/`. Keep the manifest equal to the reviewed
   packed manifest plus `repository`, and regenerate the lockfile.
   One test file is kept as this repository's portable variant and is not
   overwritten: `test/look-pack-dark-tokens.test.ts` uses an inline synthetic
   pack, because the platform's copy reads a fixture from the platform's
   `spec/` tree, which does not exist here. The platform's `scripts/` directory
   is not exported.
2. Run `node release/app-protocol/verify.mjs --record-reviewed-archive FILE.tgz
   --source-commit SHA` against the newly reviewed archive, where `SHA` is the
   40-character platform commit the source came from.
3. Set `tests` to the count from `npm test` run inside
   `release/app-protocol/package`, not from the platform workspace run. Run
   `verify.mjs` with Node.js 24.21.0 and record the printed `release.sha256`
   and `release.tarSha256`.

Review that change like any other release change.

See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/),
[`npm stage`](https://docs.npmjs.com/cli/v11/commands/npm-stage/) and
[`npm trust`](https://docs.npmjs.com/cli/v11/commands/npm-trust/).
