# Aurral

Aurral helps people replace Spotify with a self-hosted app that finds, downloads and plays music. Read [Product scope](docs/src/content/docs/scope.mdx) before proposing, building or triaging features. Prefer one good default. Core must work with every integration disconnected. Specialized integrations belong in plugins.

Fix the cause at the boundary. If the fix needs a larger refactor, pitch it first. Keep scratch work in `.scratch/`. Comment only to explain workarounds or hidden invariants.

## Protect real installs

- Never start a server against, write to or copy a live data dir. Copies carry working credentials. Never point `AURRAL_DATA_DIR` or `AURRAL_DB_PATH` at one.
- Use [Eden](.agents/skills/test-in-eden/SKILL.md) for a seeded Library or outside services. Check `pnpm eden status` first. For onboarding, use `pnpm run dev` with an empty `backend/data`. It calls live services.
- Start servers with `setsid`. Stop only a PID or process group you captured at launch, or a port owner after verifying its working directory. Never kill by name or pattern.
- Use `metadataProvider.ts` and `musicbrainzHttp.ts` for metadata. Never prefetch, loop over the Library or clear caches to test. Background work scales with changes. Warm pages make zero metadata calls.

## Before changing behavior

- Check the relevant [architecture decisions](docs/architecture/) before changing a boundary, stored name or public contract. Append migrations. Never edit shipped ones. Static playlists reference Library files. Deleting a playlist keeps finished files by default.
- Keep routes thin. Share logic with workers through services. Type SQLite queries with `backend/db/rows.ts` and regenerate it with `pnpm run db:types` after schema changes.
- Check other entry points, permissions, background jobs, plugins and Subsonic. Preserve the [app API](docs/src/content/docs/api/app-contract.mdx) for existing clients. Add a flag in `API_FEATURES` and gate new queries with `hasFeature()`.
- Read the [design system](docs/src/content/docs/development/ui-design-system.mdx) before UI work. Keep actions reversible. Use `StatePanel` for empty and error states and `ModalBackdrop` for dialogs.
- For every new page or endpoint that reads the Library or calls out, add a scenario in `.tests/perf/scenarios.ts`. Fix regressions. Run `pnpm run perf:baseline` only for intended changes and explain the delta in the PR. Leave `perf-accepted` to maintainers.

## Verification

- Reproduce logic bugs with a failing test first. Extend the closest case at the lowest layer that fails. Cover backend changes with focused tests. Use real SQLite via `.tests/helpers/backendTestHarness.ts`. Await events or use `fakeClock.ts` instead of sleeps.
- Before pushing, run `pnpm run check` and `pnpm test`. Add `pnpm run test:integration` for integration behavior, `pnpm run build` for frontend build changes and `pnpm run docs:build` for docs. Run `pnpm eden test` for downloads, integrations, plugins or sign-in.
- Verify visible changes in a real browser, at desktop and mobile widths for layout changes. Capture before and after for visual fixes and a short video for motion. Keep PR evidence out of git.

## Oracles

Maintainers approve laws. Never weaken or skip them. For oracle work, read the relevant `SKILL.md` under `node_modules/@tanstack/oracles/skills/`. Use `oracles-explore` for discovery, `oracles-design` before editing an oracle or its owned code, `oracles-review` for review and `oracles-evaluate-review` before acting on findings. Probe first, reproduce failures in the oracle, then fix production. Typecheck edited oracles. Run them only through the gap check (`pnpm run test:oracles`) and investigate every gap.

## Pull requests

Open a PR only when asked. Rebase on the latest `main`, use a conventional title and open it ready for review. Describe the problem and fix. End with `Created with <model> in <harness>.` Start comments posted on the developer's behalf with this note.

```md
> [!NOTE]
> 🤖 **<model> responding on behalf of <developer>**
```
