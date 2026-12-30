# Hosted Aurral

Status: Accepted

## Problem

People want to reach their server from any browser without remembering its address, and some use more than one server. Today every server serves its own copy of the app at its own address, and a browser tab knows only that one.

## Decision

The Aurral web app also runs at `music.aurral.org` as a client that calls servers' APIs directly. aurral.org serves static files and never carries a server's traffic.

- **The hosted app is only a client.** `vite build --mode hosted` builds the normal frontend with a small loader as its entry. It keeps its servers in localStorage and sets the API base per page load, never through `VITE_API_URL`.
- **The server owns sign-in.** A signed-in user opens `https://music.aurral.org/pair#<code>.<address>` from Settings, or types a code from Settings. Browsers never send a fragment, so aurral.org never sees the code. The client shows the address and asks before it calls anything, then trades the code for an ordinary session. Codes are random, single use, bound to the session that issued it, and expire after ten minutes. A paired session never counts as recently authenticated.
- **Cross-origin calls authenticate with a Bearer token.** CORS allows `AURRAL_APP_ORIGIN` on `/api` and nothing else beyond `CORS_ORIGIN`. A cross-site request never takes a no-auth path: not onboarding, not a server with sign-in off, not the local network bypass, not proxy-auth headers. Media and the websocket carry the session token in the URL, as the server's own UI already does.
- **One build, gated on the API contract.** `music.aurral.org` serves the latest stable release build, and Aurral Desktop serves its own bundled build. Both check the server's `api.version` from `/api/health/bootstrap` (plus the `desktopApp` or `androidApp` feature for the installed apps' CORS) instead of matching build version strings. Any server on the same API version connects, including older stables, nightlies, and source builds.
- **Graceful skew handling.** Features added within an API version advertise a flag in `api.features`, and the client checks `hasFeature()` before calling them. When the connected server is behind the client (older version or missing feature flags), the app connects anyway and shows a dismissible notice explaining that some features need a server update.
- **One server per page load.** Switching servers reloads. localStorage keys that hold a server's data are prefixed with the server's address, so two servers' user 1 never share a queue or a cache.
- **Bytes never touch aurral.org.** Audio, artwork, and API responses go between the browser and the server.

## Later: Connect

Pairing works for any server that already has an HTTPS address. Connect, an optional paid relay described in [0016](./0016-aurral-connect.md), gives servers a stable `*.aurral.dev` hostname and zero-config sign-in from `music.aurral.org`, desktop, and mobile.

## Traps

- **New routes on the same API version must degrade cleanly.** A newer hosted or Desktop build can talk to an older server on the same `api.version`. Gate new client queries and controls on `api.features`, or handle missing routes without breaking existing pages.
- **Keep `aurral.servers` backwards-compatible.** `music.aurral.org` and Desktop read saved servers from `localStorage`. Changing its shape must remain readable across updates.
- An HTTPS page can't call a plain HTTP address, so the hosted app can't reach a server by its LAN address. Native apps can.
- A forward-auth proxy's redirect or 401 carries no CORS headers, so the client can only say it couldn't reach the server.
- Flows that return to the server's own address (OIDC and Google linking, Spotify import, setting a password on an SSO account) hand off to the same page on the server instead of running in the hosted app.
- Every field the hosted app relies on is part of the [app API contract](../src/content/docs/api/app-contract.mdx).

## Alternatives

- **Proxy through aurral.org.** The project would carry users' music and pay for every request.
- **Exact historical builds per server version.** Previously published every release and nightly under `/r/<version>/` from R2 and rejected any server whose version wasn't archived. That locked out expired nightlies, source builds, forks, and mismatched Desktop installs. One build gated on `api.version` + `api.features` keeps clients working across skew and removes the multi-build deploy archive.
- **Short-lived media tickets.** Keeps tokens out of URLs, but adds a mint call before every stream and artwork batch, and the server's own UI already puts tokens in media URLs.
