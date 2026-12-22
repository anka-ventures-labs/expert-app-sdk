# Releasing the Expert App SDK

The v0.3.0 SDK tag covers nine packages. Runtime, commerce, console, workflows,
React, consent and memory use 0.3.0. The Atum adapter and development-only
devkit use 0.5.0. The tag checker, verified archive export and publisher use
the same list in [release-packages.mjs](../scripts/release-packages.mjs).
Telegram and Zalo remain in compatibility tests only. The repository root
and the three examples are private workspaces.

## Verify the release

Use the workflow's Node.js 24.21.0, which bundles npm 11.19.0. Trusted
publishing requires npm 11.5.1 or newer. Update the release package versions, SDK
dependency ranges, lockfile and changelog together. The Atum adapter and memory package's
protocol peer must resolve from the public npm registry. The release workflow
requires a public repository and an empty tracked `vendor/` tree.

```sh
npm ci --ignore-scripts
npm run verify
```

`verify` builds, typechecks, tests and verifies the packed artifacts. The
artifact check enforces the file allowlist and license metadata, verifies the
repository license and package notice copies, and installs the archives in
fresh consumer projects. Check that the GitHub CI run passed for the release commit.

## First publish

Trusted publishing is configured per package after the package exists on npm.
For a new package, an authorized maintainer of the `@anka-ventures` npm scope publishes
from the reviewed release checkout using their own npm login and two-factor
authentication. First, publish the Atum protocol peer and regenerate and commit
the SDK lockfile against the public registry. Check that GitHub CI passed for
the release commit.

Run these commands from the release checkout in an interactive terminal. The
verifier exports the nine release tarballs it checked and their `SHA256SUMS` file.
Keep that directory for the entire release, including any retry.

```sh
node scripts/check-release-tag.mjs v0.3.0
npm ci --ignore-scripts
release_dir="$(mktemp -d)/tarballs"
EXPERT_SDK_RELEASE_DIR="$release_dir" npm run verify
node scripts/publish-tarballs.mjs "$release_dir" --dry-run
npm login --registry=https://registry.npmjs.org
node scripts/publish-tarballs.mjs "$release_dir"
```

Follow npm's interactive 2FA prompts. To supply an explicit code in Bash,
read it with `read -rs npm_otp`, add `--otp "$npm_otp"` to the publisher
command, and run `unset npm_otp` afterward. If interrupted, rerun the publisher
against the retained directory. It checks the registry and resumes with the
missing packages, starting with `runtime` if needed.

Configure trusted publishing for all nine packages after bootstrapping. If
recording a tag for the manually published version, disable the release workflow
before pushing that tag and re-enable it afterward. Use the next version for
the first OIDC release.

## Configure trusted publishing

In GitHub, create the `npm-release` environment and restrict deployment to
release tags. Restrict creation of those tags to maintainers.

For each package on npmjs.com, open **Settings → Trusted publishing** and add a
GitHub Actions publisher with these values.

| Setting | Value |
| --- | --- |
| Owner | `anka-ventures-labs` |
| Repository | `expert-app-sdk` |
| Workflow filename | `release.yml` |
| Environment | `npm-release` |
| Allowed action | Direct publishing (`npm publish`) |

Configure the connection within two days of its first intended use. Once
trusted publishing works, require two-factor authentication and disallow
publishing tokens in the package settings. Enable GitHub private vulnerability
reporting for the public repository.

## Publish a tagged release

Push a `vMAJOR.MINOR.PATCH` tag pointing to the verified release commit. The
`Release to npm` workflow validates the tag against all package versions. The
`verify` job runs the release checks and uploads the verified tarballs and
`SHA256SUMS` for seven days. The `publish` job downloads that artifact from
the same run, validates every checksum, and publishes in dependency order with
GitHub OIDC and provenance. Only `publish` receives OIDC permission.

If publication stops partway through, select **Re-run failed jobs** while the
artifact is available. The publisher checks every exact `name@version` before
publishing. It skips a version only when the registry's SHA-512 integrity
matches the verified archive, or when the SHA-1 shasum matches and SHA-512
integrity is absent. If both fields are present, both must match.
For recovery beyond the retention window, keep a copy of the original verified
artifact. Published versions are immutable. Use a new patch release if the
published bytes need a correction.

See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) and
[npm provenance](https://docs.npmjs.com/generating-provenance-statements/).

## Atum app protocol

`@atum-platform/app-protocol` has its own isolated source, lockfile,
verification and manually dispatched workflow. It is not part of this
release set. See [Releasing the Atum app protocol](releasing-app-protocol.md).

## Atum specialist protocol dependency

`@anka-ventures/expert-atum` and `@anka-ventures/expert-memory` peer on the public `@atum-platform/specialist-protocol`
(Apache-2.0, published from the Atum platform repository). Publish that package
first. To verify releases against an unpublished build, run
`EXPERT_SDK_PROTOCOL_SPEC=file:/path/to/atum-specialist-protocol-x.y.z.tgz npm run verify:release`.
