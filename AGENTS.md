# Aurral

All-in-one self-hosted music app: Spotify replacement for average users, not Navidrome, Lidarr, or Picard.

## Scope & taste

- Native first: every feature works with zero integrations connected. Pick one good default over a setting; niche integrations belong in plugins.
- Fix bugs at the root or boundary, never with bandaids (fallback reads, healing glue, caches around slow queries).
- Keep routes thin (Hono handlers in `backend/routes/`, logic in `backend/services/`). Type SQLite queries with row types from `backend/db/rows.ts`.
- No comments unless explaining a workaround or non-obvious invariant. Put scratch files in `.scratch/`.
- Never open a PR unless asked. Use Conventional Commit titles, end PR descriptions with `Created with <model> in <harness>.`, and note when an agent writes a GitHub comment on a developer's behalf.

## Operational safety

- Never kill processes by name/pattern (`pkill -f`, `pgrep | kill`). Kill only a captured PID or process group.
- Never start a server against, write to, or copy a live Aurral data dir. Use Eden (`pnpm eden dev`).
- Never prefetch or loop metadata calls over a Library; warm page loads make zero metadata calls. Fix perf regressions instead of refreshing `.tests/perf/baseline.json`.

## Domain invariants (not enforced by lint)

- **App API contract** (`lib/apiContract.ts`): versioned for hosted/desktop/mobile clients. Add a capability flag in `API_FEATURES` instead of changing fields existing apps read; gate new client queries on `hasFeature()`.
- **Migrations** (`backend/config/migrations.ts`): append-only. Never edit, reorder, or remove shipped migrations.
- **Legacy external names** (do not rename): `canonicalJobId` on static playlist tracks, `shared`/`shared-song` Subsonic IDs, `downloadFolderPath` setting key, `aurral_history` table.
- **Static playlists**: references to Library tracks (`library_track_id` and/or `canonical_job_id` -> `download_jobs.final_path` -> `library_media_files.path`). Deleting a playlist keeps finished files by default.
- **UI conventions beyond lint**:
  - Empty and error states use `StatePanel` (`components/StatePanel.tsx`); errors use `role="alert"`, a title starting with `"Couldn't load"`, and `onRetry`.
  - Modals render via `ModalBackdrop` (`components/ModalBackdrop.tsx`) so they portal into `document.body` above artwork washes.
  - Keep every state reversible (active filters/searches stay visible so the user can clear them). Derive UI state in render instead of syncing with `useEffect`.

## Commands & testing

- `pnpm run check` (format, lint, UI lint, `db:types --check`, knip, typecheck)
- `pnpm test` / `pnpm exec vp test run <files>` / `pnpm run build` / `pnpm run docs:build`
- `pnpm eden dev` / `pnpm eden test` (see `docs/src/content/docs/development/eden.mdx`)
- `pnpm run test:oracles` when editing code owned by `.tests/**/*.oracle.ts`
- Tests use real SQLite via `.tests/helpers/backendTestHarness.ts` and `signedInAs` from `.tests/helpers/honoApp.ts`. Extend existing test files before adding new ones. Never wait on wall-clock sleeps (`fakeClock.ts` instead).
