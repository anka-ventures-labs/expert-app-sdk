# Contributing

Open an issue for a bug or API proposal. Include a minimal reproduction,
package version and Node.js version. For a behavior change, describe the use
case and how it fits the [package boundaries](docs/app-platform-architecture.md).

Use Node.js 22.12 or newer to work on the source. From the repository root, run
the checks before submitting a pull request.

```bash
npm ci
npm run build
npm run typecheck
npm test
npm run verify:release
git diff --check
```

Changes to `release/app-protocol` also need its isolated check, run with
Node.js 24.21.0. See [releasing the app protocol](docs/releasing-app-protocol.md).

```bash
(cd release/app-protocol/package && npm ci --ignore-scripts)
node release/app-protocol/verify.mjs
```

Use synthetic fixtures. Keep customer data, credentials, proprietary prompts,
application assets and production logs out of issues and patches. Include
changes to public behavior, verification results and any upgrade impact in the
pull request. Contributions are licensed under [Apache-2.0](LICENSE).

Report vulnerabilities through the [security policy](SECURITY.md).

