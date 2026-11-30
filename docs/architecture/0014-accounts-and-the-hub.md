# Accounts and the hub

Status: Accepted

## Problem

Community features, like public playlists, friends, and what a friend is playing, need somewhere shared that every server can reach, including servers behind NAT with no address of their own. aurral.org already stores anonymous shares in D1 through Pages Functions, but it has no idea of a person, and its endpoints are untyped JavaScript with schemas created on first use.

## Decision

aurral.org gets accounts and a hub: a TypeScript Hono app on Cloudflare Workers in `hub/`. Servers push small JSON payloads to it and read their friends' back. No server ever connects to another.

- **The hub is part of aurral.org.** A Worker route serves `aurral.org/v1/*`, and Worker routes win over the Pages project on the same hostname, so `AURRAL_SHARE_ORIGIN` stays the one origin a fork sets. Every link stores the origin it was made with, and changing the variable never sends a token to a different hub.
- **One database.** The hub binds the same D1 database as the Pages Functions, because linking authenticates a server with the instance secret in `instances`. Its migrations in `hub/migrations` own the schema from now on.
- **A versioned API.** Routes live under `/v1` and only change additively, because released servers and forks call the hub deployed from `main`. Aurral calls it like any outside service, with a timeout, and validates every response with Valibot, per [0007](./0007-validating-integration-data.md). It never imports from `hub/`, which the release image leaves out.
- **Accounts.** better-auth on D1 with email magic links (sent via Cloudflare Email Service) plus Discord and GitHub sign-in. Its user, account, and session models are the hub's `accounts`, `identities`, and `sessions` tables, so "account" always means the aurral.org account. OAuth accounts get a made-up `<provider>-<id>@users.aurral.org` email that no one receives so OAuth sign-ins never store a real email or merge across providers, and magic-link sign-in rejects `users.aurral.org`. Email magic-link tokens are hashed in `verifications` and verified through a confirmation POST so email scanners cannot consume single-use links on prefetch. Every hub table keys on the account's immutable ID. Handles are for display and lookup only, and a deleted account's handle stays held for 90 days.
- **Account pages.** The hub serves its own sign-in, handle, and account pages at `aurral.org/account*` as plain forms with no client script, behind an origin check and a strict CSP.
- **Friends.** A `friends` row means one account asked another. A friendship is the two rows, so a single row is a pending request, and removing either side deletes both. Aurral sends, accepts, and removes friends by handle through the link, so friends live in the app and aurral.org has no friends page.
- **Linking.** A server user links to an account with a short code. The server makes a random link token, then starts the request with its instance secret, the token, and the local username. Aurral has no server name, so the username is all aurral.org shows. The hub stores the token's hash beside a code that lives ten minutes, and the user approves at `aurral.org/link`. Approval is one conditional update, so a code links one account once. The server learns the result by asking `GET /v1/link` with its token, which it does anyway to show the handle. One account can link users on many servers, each with its own token.
- **What a link token can do.** Publish for that link, add and remove the account's friends, share what the user plays, and read what friends share. It can't rename the handle, delete the account, or touch other links. Those happen only on aurral.org.
- **The trust runs one way.** Linking gives aurral.org no access to the server. The server's admin can act as every linked account through its tokens, so "friends only" means your friends and the admins of their servers. The approval page and the privacy policy say so.
- **Every way in has a way out.** Unlinking on either side revokes the token. On the server, the local token goes at once and a maintenance task tells the hub with the token's hash, retrying while the hub is down. Deleting an account revokes every link and removes everything it published. Deleting a local user revokes its link the same way. The admin switch in **Settings > Users** stops new links, adding friends, reading friends, sharing what users play, and new public playlists. Everything that takes something back keeps working, as do updates to what is already public and browsing other people's playlists.
- **Publications own their copy.** A public playlist is a row in `publications` holding its own details-only manifest, with no files and no share link behind it, and it cascades from its link. So unlinking, deleting the account, or deleting the local user removes every copy aurral.org holds in one delete. The author's server pushes changes from the daily share refresh, only when the manifest's hash changed. Copies other people save sync from `GET /v1/playlists/:id` as provider `aurral-community`, and a `404 not_public` stops their sync and keeps their tracks. Each publication is keyed by its link and the server's playlist ID, so publishing again updates the same row. A maintainer delists by setting `delisted`: the playlist leaves the shelf, its copies stop syncing, unpublishing keeps the row, and publishing it again is refused. Relinking starts a new link, so a delist doesn't carry over.
- **Broken is an answer, not an error.** Aurral marks a link broken only when the hub answers 401 with `link_revoked`. Any other failure keeps what the server knew.

## What aurral.org stores

- Accounts: for GitHub or Discord, the provider's account ID only (never tokens, name, email, or avatar); for email magic-link sign-in, the email address used to sign in; plus the handle, sessions (no IP address or user agent), and the account's links. Sign-in asks GitHub for `read:user` and Discord for `identify` only.
- Anything a user publishes: public playlists, now playing, and top plays as one 30-day snapshot per link that replaces the last one daily. The snapshot holds the top artists, albums, and tracks with their MusicBrainz IDs, plus totals and plays per hour of day. It also carries up to 100 top tracks, names in rank order with no play counts, for Blends.
- Friendships.

It never stores a listening history, a Library, or files, and it keeps no history of now playing, in logs either. Now playing is one entry per link that expires after the track's duration. A server reads its friends' listening with the friend list, for mutual friends only: the newest unexpired now playing, and the top plays of every link updated in the last 7 days, summed by name. Totals and hours sum across links, except the artist count, which takes the largest. Blend tracks come from their own endpoint, so the friend list stays small.

Each server builds its own Blends with friends. It mixes its user's local plays with the friend's ranked tracks and keeps only tracks in its own Library, so the two friends see different Blends. aurral.org never computes or stores a Blend. A server stores each friend's tracks until the next daily refresh, and drops them once either side stops sharing or the friendship ends. Aurral finds art for them in the Library, then on Deezer by name, and never asks MusicBrainz about another person's music. Aurral is not a scrobble provider for aurral.org: scrobble providers get every play queued for delivery, which is the full history.

## Traps

- Until the share endpoints move into the hub, the Pages Functions in `web/functions` still create `instances` and `shares` on demand, and the first migration creates the same tables with `IF NOT EXISTS`. Change both together. `.tests/hub/migrations.test.ts` fails when they differ.
- Instance IDs are self-issued, so anything counted per instance can be forged with a loop. Count linked accounts instead.
- A restored backup gives two servers the same instance and link tokens, and both keep working as the same link until one relinks.
- better-auth stores provider tokens and profile fields unless told not to. `hub/src/auth.ts` maps every profile to the made-up email, nulls the tokens in database hooks, and disables the routes that link providers or edit the user. `.tests/hub/accounts.test.ts` checks the stored rows after sign-in.
- better-auth's D1 adapter has no transactions, so a sign-up can stop after creating the account and before its identity. The next sign-in reattaches to it through the made-up email, which better-auth treats as verified.
- `hub/src` imports `D1Database` from `@cloudflare/workers-types/index.ts` instead of the ambient types. The ambient ones clash with the DOM and Node types in the root typecheck, which also checks the hub.

## Alternatives

- **Clerk.** Hosted and quick, but another vendor holding every identity, billed per user, for a project that is open at the core.
- **Federation between servers.** No central service, but every server would need a public address, which most don't have.
- **Extending the Pages Functions.** Already deployed, but untyped JavaScript with no migrations and no tests, and accounts would make it the most sensitive code the project runs.
