# Relay

Relay is an Android app that keeps every notification you choose, sorts them, and lets you decide what
is allowed to interrupt you. It runs entirely on the phone: no account and no server.

Start with [product direction](docs/product/direction.md). The app does not meet it yet, and that page
lists what is left.

## Status

In development. The app still signs in to and reads from a hosted backend. That backend (`apps/api`,
`apps/pipeline`, `supabase`) is paused and is being removed from the app's path.

## Repository

| Path                 | Responsibility                                                           |
| -------------------- | ------------------------------------------------------------------------ |
| `apps/mobile`        | Expo Android-first client and native capability shell                    |
| `apps/api`           | Next.js authentication and ingestion boundary on Cloudflare OpenNext     |
| `apps/pipeline`      | Cloudflare Queue, Durable Object, Workflow, and provider dispatch        |
| `apps/web`           | Static marketing landing page built with Vite and React                  |
| `packages/contracts` | Runtime-validated shared wire contracts                                  |
| `packages/domain`    | Pure filter and deduplication logic                                      |
| `packages/crypto`    | WebCrypto envelope encryption primitives                                 |
| `supabase`           | PostgreSQL migrations, RLS, auth, and local development                  |
| `docs`               | Linked product, architecture, security, integration, and decision memory |

## Prerequisites

- Node.js 22.23.2
- pnpm 11.23.0
- Docker for local Supabase
- Android Studio for the custom Expo development build

The host currently lacks Corepack. Run pnpm through `npx pnpm@11.23.0` until pnpm is installed.

## Start Locally

Configure an untracked `.env` from `.env.example` before starting Supabase. Replace application key
placeholders with local stack output. Never commit a credential or real source payload.

```bash
npx pnpm@11.23.0 install
npx pnpm@11.23.0 supabase:start
npx pnpm@11.23.0 --filter @relay/pipeline dev
npx pnpm@11.23.0 --filter @relay/api dev
npx pnpm@11.23.0 --filter @relay/mobile start
npx pnpm@11.23.0 --filter @relay/web dev
```

## Verify

```bash
npx pnpm@11.23.0 format:check
npx pnpm@11.23.0 lint
npx pnpm@11.23.0 typecheck
npx pnpm@11.23.0 test
npx pnpm@11.23.0 build
npx pnpm@11.23.0 e2e:local
```

`e2e:local` resets local Supabase and uses only the deterministic synthetic fixture under `fixtures/`.
It creates no remote resources and requires Docker.
`e2e:local --device` also follows a synthetic notification across the device boundary; see
[the local harness](docs/architecture/data-flow.md#device-boundary).

Read [project memory](docs/memory/index.md), [contribution workflow](CONTRIBUTING.md), and
[security model](docs/security/privacy.md) before implementation work. Hosted database provisioning
and recovery procedures live in [Supabase operations](docs/operations/supabase.md).

## License

GNU Affero General Public License v3.0 or later. See `LICENSE`.
