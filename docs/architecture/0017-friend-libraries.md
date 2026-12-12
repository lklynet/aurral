# Friend libraries

Status: Accepted

## Problem

Friends running Aurral want to listen to each other's music without exporting playlists, copying files manually, or setting up reverse proxies and accounts on each other's servers. Most home servers sit behind NAT, Aurral's Library is server-wide, and `aurral.org` does not store libraries or relay free-tier audio.

## Decision

Let an admin offer their server's Library to mutual `aurral.org` friends and let the recipient's admin accept it as a read-only friend library.

- **Server-wide, admin-managed.** Offering, accepting, and removing friend libraries live in **Settings > Library** beside Read-only folders and require an admin. Connected friend tracks appear in the shared server Library for every user on that server, keeping Library queries, FTS search, and Subsonic free of per-user visibility filters.
- **Send-and-accept, one-way per share.** Only an admin can offer their server's Library to a mutual friend. The offer stays pending (`accepted_at IS NULL`) until an admin on the receiving server accepts or declines it in **Settings > Library**. Each direction is independent, so a friend with a small or empty Library can still accept yours.
- **Hub brokers consent, address, and short-lived tokens only.** `hub/` stores `library_shares` (`grantor_link_id`, `grantee_account_id`, `accepted_at`) and resolves the sharing server's live `instances.tunnel_url`. It never stores catalogs or files. When a consuming server syncs or streams, the Hub checks mutual friendship and acceptance and mints a 10-minute Ed25519 JWT (`typ: "aurral-friend-library"`) signed with the Connect signing key (`/v1/connect/keys`).
- **Reuse the share listener and tunnel.** The isolated share listener (`backend/services/shareLinks/shareListener.ts`) and tunnel (`backend/services/shareLinks/tunnel.ts`) stay active while at least one listen link or accepted friend share exists. Servers without Connect use a `cloudflared` quick tunnel; Connect servers reuse `https://<slug>.aurral.dev` and cap outgoing friend shares at 5.
- **Scoped peer endpoints, no transitive export.** Three endpoints under `/share/library/*` (manifest, stream, artwork) verify the Hub Ed25519 token locally against cached JWKS and confirm the grantee's account is still in local `friend_library_grants`, so revoking stops access immediately. Manifests export only local `source IN ('aurral', 'readonly')` tracks and never re-export `friend` rows, preventing sharing loops.
- **Separate media source (`friend`), not `readonly`.** Synced tracks index into `library_media_files` with `source = 'friend'`, synthetic path `friend://<grantId>/<remoteAlbumId>/<remoteTrackId>`, and nullable `friend_library_id` (`ON DELETE CASCADE` to `connected_friend_libraries`). Local files always win in `canonicalFileSelector.ts` (`aurral` > `readonly` > `friend`). Sync imports already-matched metadata and artwork from the friend's server without calling AurralBrainz or MusicBrainz.
- **Bundled Share (stream + copy track/album).** Sharing covers streaming (browser and Subsonic `/rest/stream`) and copying individual tracks or albums into the recipient's own Library via the download queue (`friend_library_downloads`). Copying re-checks the grant per track so revoking cuts off queued copies immediately, and once copied locally the `aurral` file wins and avoids repeat streaming. Friend tracks stay excluded from Subsonic `download`, listen links, M3U files, `fileReuse`, quality upgrades, `sizeOnDisk`, and local file analysis.
- **Hide when offline.** When a friend's server is unreachable, the periodic sync marks it offline and sets `available = 0` on its `library_media_files` rows so they disappear cleanly from Library, search, shuffle, and Subsonic without deleting rows or churning IDs. Returning online restores `available = 1` and applies any manifest diff.
- **Every way in has a way out.** Unfriending, unlinking, deleting an account, revoking on the sharing side, or removing on the consuming side deletes the grant and cleans up orphaned Library rows.

## Traps

- **Quick-tunnel URL rotation.** `cloudflared` quick tunnels rotate hostnames on restart. On `401`, `502`, `503`, or fetch failure, the consuming server clears its cached peer token, asks the Hub for the latest `tunnelUrl` + token once, and retries.
- **Never reuse `source = 'readonly'`.** Local read-only folders are real paths on disk passed to `fs`, `ffmpeg`, `parseFile`, M3U writers, and ZIP streams. Keeping friend files as `source = 'friend'` keeps disk-only code paths safe.
- **Perf baselines.** Filtering by friend uses `friend_library_id` with a partial index (`WHERE friend_library_id IS NOT NULL`), and `friendLibraryIds` is omitted from responses when empty so servers with no connected friends keep identical query counts and payload sizes.
