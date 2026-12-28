# Contributing

All implementation starts from a GitHub issue with accepted scope and dependencies.

## Branch Flow

1. Confirm blocking issues are closed.
2. Branch from `dev` using `issue-<number>-short-name`.
3. Implement only issue acceptance criteria.
4. Update tests and linked memory documents when behavior or decisions change.
5. Open a pull request into `dev` and link it with `Closes #<number>`.
6. Complete privacy, migration, and provider-idempotency checks in the PR template.
7. Merge releases from `dev` to `main` through a dedicated release PR.

Direct pushes to `dev` and `main` are prohibited after repository bootstrap.

## Quality Gates

Run `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build`. Never weaken
a gate to make a change pass. Add a narrowly documented exception only when a platform tool cannot
participate in the shared gate. `pnpm test` includes the Android module's JUnit/Robolectric tests,
so it needs JDK 17, Android SDK platform 36 and NDK 27.1.12297006 (about 2 GB installed; CI
installs them); `pnpm test:js` runs only the JavaScript and Node tests, and `pnpm test:android` runs
only the Android tests.

Pull-request CI runs formatting, lint, type checks, and unit tests, including the Android tests in
the Quality job. Database CI runs for API, Pipeline, contract, crypto, domain, observability,
fixture, script, or Supabase changes. It runs the server local E2E (`pnpm e2e:local`) on those PRs
and main pushes, plus manual dispatch, instead of limiting it to dispatch: the path filter keeps it
off unrelated PRs, the workflow already starts Supabase, and the 20-minute job timeout covers the
reset and local API/Wrangler stages. The device-boundary E2E (`pnpm e2e:local --device`) stays
manual and off CI because it needs the mobile workspace and adds a long device stage; run it by hand
before releases or high-risk mobile changes, together with full builds through workflow dispatch.

## Sensitive Data

Fixtures must be synthetic. Logs must not contain message bodies, SMS content, access tokens,
provider credentials, OpenAI keys, or raw authorization headers. Any PR touching ingestion,
encryption, AI disclosure, notification dismissal, or provider actions requires security review.

## Optional Graphify

Generated `graphify-out/` content is disposable and must never be committed. Keep credentials, raw
messages, and real payloads out of the corpus and query text. Graphify is an optional local discovery
aid, not a CI check, release gate, or source of truth. Provider or extraction failure must not block a
change that passes canonical tests and documentation checks.

When a local graph already exists, it can be queried before reading the repository broadly:

```bash
graphify query "How does ingestion reach durable storage?"
graphify path "API" "Supabase"
graphify explain "TenantCoordinator"
```

Local generation may use `graphify` and `scripts/validate-graphify.py` on a best-effort basis. Never
load a provider key into repository files or logs. Query-result logging remains disabled for Relay;
do not enable it for source content.
