# Releasing the Expert App SDK

The nine npm packages share a version. `expert-telegram` and `expert-zalo` are
deprecated (marked on npm with `npm deprecate`); drop them from the release set
before the next version. The repository root and the three
examples are private workspaces.

## Verify the release

Use the workflow's Node.js 24.21.0, which bundles npm 11.19.0. Trusted
publishing requires npm 11.5.1 or newer. Update the nine package versions, SDK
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
For `0.1.0`, an authorized maintainer of the `@anka-ventures` npm scope publishes
from the reviewed release checkout using their own npm login and two-factor
authentication. First, publish the Atum protocol peer and regenerate and commit
the SDK lockfile against the public registry. Check that GitHub CI passed for
the release commit.

Run these commands from the release checkout in an interactive terminal. The
verifier exports the same nine tarballs it checked and their `SHA256SUMS` file.
Keep that directory for the entire release, including any retry.

```sh
node scripts/check-release-tag.mjs v0.1.0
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

## Atum contract dependencies

`@anka-ventures/expert-atum` and `@anka-ventures/expert-memory` peer on the
public `@atum-platform/specialist-protocol`. `@anka-ventures/expert-atum` also
peers on `@atum-platform/app-protocol`, the Bot API wire contract. Both are
Apache-2.0 and published from the Atum platform repository. Publish them first.

To build, typecheck and test the SDK against unpublished contract archives,
install them into the workspace. This replaces the registry copies in
`node_modules` only and checks that every installed file matches its archive.
`npm ci` restores the registry copies.

```sh
export EXPERT_SDK_PROTOCOL_SPEC=file:/path/to/atum-platform-specialist-protocol-x.y.z.tgz
export EXPERT_SDK_APP_PROTOCOL_SPEC=file:/path/to/atum-platform-app-protocol-x.y.z.tgz
npm run contracts:install
npm run build && npm run typecheck && npm test
npm run verify:release
```

`verify:release` reads the same two variables and installs the archives in
its packed consumer. It confirms the installed files match each archive, then
replays the app-protocol vectors through the packed Bot API client. Without the
variables, both contracts come from the registry.

### Before the first release that includes app-protocol

`package.json` lists `@atum-platform/app-protocol@0.1.0` as a development
dependency. Until that version is on npm, the lockfile has no entry for it and
`npm ci` fails with a registry 404. Use `npm run contracts:install` with the
reviewed archives. Do not commit a lockfile entry written from a local archive.
After the contract is published:

1. Check that the registry tarball is the reviewed archive. `npm view
   @atum-platform/app-protocol@0.1.0 dist.integrity` must equal the archive's
   `sha512-` digest (`openssl dgst -sha512 -binary <archive> | base64`).
2. Run `npm install --package-lock-only --ignore-scripts` at the repository
   root. Confirm the lockfile changes only the root development dependencies,
   the adapter's peer list and a new `node_modules/@atum-platform/app-protocol`
   entry resolved from `registry.npmjs.org` with that integrity.
3. Run `npm ci --ignore-scripts && npm run verify`, then commit the lockfile.
