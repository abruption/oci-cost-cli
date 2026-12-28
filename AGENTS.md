# AGENTS.md

## Development

- Follow [CONTRIBUTING.md](CONTRIBUTING.md) and [README.md](README.md). Branch from `master`; use Conventional Commits and the Release Please workflow.
- Use a supported patched Node.js line (22, 24 or 26 per package.json). Run `npm ci`, `npm run lint`, `npm run check` and `npm test`. Follow CONTRIBUTING for native macOS checks at the exact candidate SHA.
- Keep publishing, OCI mutations, credential configuration, Telegram sends and cron changes within explicitly authorized scope; use mock responses in tests.

## Code Review Rules

- Preserve profile, tenancy, region and month boundaries; handle time windows and pagination consistently. Keep usage and cost distinct, currencies separate, and missing cost/currency distinct from zero.
- Preserve the documented Free Tier and aggregation semantics, including raw response access and the machine-readable output/exit contract.
- Keep credentials, PEM files, OCI signing material and Telegram tokens out of logs, command arguments in scheduled jobs, fixtures and packages. Preserve authoritative credential-store selection and restrictive permissions.
- Preserve dry-run behavior and explicit --apply requirements where documented; verify idempotent scheduling and error paths.

Verify the latest PR HEAD's required checks and applicable reviews before merging.
