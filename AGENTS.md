# Expert App SDK contributor guidance

Read [CONTRIBUTING.md](CONTRIBUTING.md) for verification commands and
[architecture](docs/app-platform-architecture.md) for package boundaries.

For every new or updated Atum integration, first follow
[Discover the app’s pages and actions](docs/atum-app-integration.md#discover-the-apps-pages-and-actions).
Trace the app’s real pages and buttons, record what belongs in Atum and why,
and test the resulting menu, composer actions and chat controls. Include the
inventory and any omitted or blocked destinations in the handoff.

- Keep packages independently installable. The core runtime must install and
  import without Atum. Keep protocol integration in the Atum adapter.
- Applications own authentication, authorization, identity, consent, context,
  policies, storage, tools, payments and transport credentials.
- Preserve replay of saved replies and durable checkpoints. An uncertain
  outcome requires reconciliation before another side effect is attempted.
- Use synthetic fixtures. Keep credentials, customer data, private prompts and
  operational logs out of the repository.
- `release/app-protocol` holds the reviewed `@atum-platform/app-protocol`
  source outside the npm workspaces. Do not edit it except to export a newly
  reviewed version, and keep `reference.json` in step.
- Document behavior and compatibility changes alongside the code. Follow the
  [release instructions](docs/releasing.md) for npm publication.
