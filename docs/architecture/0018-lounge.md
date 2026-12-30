# Aurral Lounge

Status: Accepted

## Problem

Users want to listen to music together in sync with household members and friends outside their home network, letting guests search and add tracks to a shared queue without requiring every listener to pay for a streaming subscription or hold an account on the host's server. Audio still must stream directly from the host's server so `aurral.org` never relays media bytes or adds hosted database churn per session.

## Decision

Add **Aurral Lounge**, an ephemeral, host-driven synced listening room built directly on Aurral's Queue panel, WebSockets, and existing share tunnel infrastructure.

- **In-memory lifecycle, zero schema churn.** Active Lounges live in memory inside `backend/services/loungeService.ts` (one active Lounge per host). Ending a Lounge, disabling the host account, or restarting the server tears down the room and revokes all guest tokens immediately.
- **Native first for same-server users.** Authenticated users on the same server receive live Lounge presence and state over the existing `/ws` channel (`lounge`) and `/api/lounge/*` routes. Active Lounges surface in the Friends panel so server users join with one click without an access code.
- **Queue-native UI, music first.** Starting a Lounge upgrades the existing Queue tab in place with a compact live header (listener count, rotating 4-digit access code, Copy link, Queue open/locked toggle, End/Leave, and listener chips with host kick controls) and muted attribution on guest-queued rows. No chat or reactions.
- **Public guest links without new D1 tables.** External links use `aurral.org/l/<instanceId>/<token>`, reusing the existing `instances` lookup in `SHARE_DB` and the isolated share listener (`backend/services/shareLinks/shareListener.ts`) backed by `cloudflared` quick tunnels or Aurral Connect (`*.aurral.dev`). The share listener stays active while any Lounge is live and stops 30 minutes after the last link, friend share, and Lounge end.
- **Rotating 4-digit code gate.** Before entering the code, `GET /share/lounge/:token` exposes only `{ active, hostName, listenerCount, guestQueueEnabled }` so an unauthenticated visitor cannot see what is playing, search the Library, or stream audio. `POST /share/lounge/:token/join` validates the 4-digit code in constant time with per-IP rate limiting (5 failures per 5 minutes) and mints a room-scoped opaque `guestToken`.
- **SSE for guest state, strict stream scoping.** Guests receive live room snapshots over `GET /share/lounge/:token/events` (SSE works across both `cloudflared` and Connect listeners without extra WebSocket upgrade plumbing) and sync playback via server clock-offset measurement plus gentle `playbackRate` nudges (80–450ms drift) and seeks above 450ms. Guests can only stream or fetch lyrics for tracks currently playing or present in the Lounge queue. Guest search, browse (`/albums`, `/artists`, `/artists/:artistId/albums`, `/albums/:albumId`), artwork (`localOnly: true`), and streaming only ever resolve local canonical files (`source IN ('aurral', 'readonly')`) with zero outbound metadata or friend-server calls, and all browse/search endpoints close with `403` when `guestQueueEnabled` is false.
- **Same-server listener queue routing.** Authenticated same-server listeners browse the full Aurral app normally; while `role === "listener"`, `LoungeProvider` swaps `AudioQueueContext` / `AudioQueueActionsContext` queue actions to route **Add to Lounge** from any album, artist, track, or playlist menu straight into the active Lounge (with batch enqueue up to the guest limit).
- **Zero idle overhead.** When no Lounge is active, `LoungeProvider` makes no eager HTTP requests on page load (relying on `/ws` broadcasts and refreshing on demand when opening Friends), keeping perf baselines unchanged.

## Traps

- **Share listener HTTP methods.** Non-lounge `/share/*` routes remain strictly `GET, HEAD`. Only `/share/lounge/*` allows `POST` (for guest join, leave, and queueing) and `Content-Type` in CORS preflight headers.
- **Preserving guest queue attribution.** Guest-queued tracks receive `lg_`-prefixed `entryId` values and preserve them inside the host's `AudioQueue` (`withEntryIds`), so reordering, skipping, or syncing host state back to the server never drops `addedBy` or duplicates entries.
- **Hosted page vs. self-hosted server versions.** `aurral.org/l/...` is deployed once for all self-hosted versions. Hosts advertise `browse: true` in `GET /share/lounge/:token` and room snapshots, and `/search` keeps the `results` array alongside `artists` and `albums` so the hosted guest page falls back cleanly to track-only search against older hosts.
