# Contributing

## Development

Use Node.js 22.13 or newer and pnpm 11.25.0. Install the locked dependencies
with `pnpm install --frozen-lockfile`.

Before submitting a change, run:

```sh
pnpm test
pnpm typecheck
pnpm lint
pnpm build
pnpm audit --audit-level=low
```

Keep game-state transitions deterministic and validated on the server. Avoid
returning stored player identifiers or unrevealed answers to other players.
Changes to D1 schemas require a reviewed migration and must not be tested
against a live database.

## Pull Requests

Describe behavior changes and security impact, include focused regression
tests, and verify GitHub Actions. Do not include credentials, production
database snapshots, or generated runtime state.
