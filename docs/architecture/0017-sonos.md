# Sonos

Status: Accepted

## Problem

Sonos plays music from a service that speaks SMAPI, Sonos's SOAP API. Bonob bridges Sonos to a Subsonic server, which adds a second process and a second set of credentials in front of Aurral.

## Decision

Aurral speaks SMAPI itself, at `/sonos`, over the same library services the Subsonic API reads. It never calls its own `/rest` API.

- **One link per Sonos household.** Sonos starts with `getAppLink`, sends the person to `/sonos/login` in a browser, then polls `getDeviceAuthToken` until they sign in. The sign-in uses the Aurral username and password and mints a random token. Aurral stores only its SHA-256 in `sonos_links`, so a database leak plays nothing. The token never expires; unlinking deletes the row and the next request fails with `Client.LoginUnauthorized`. Link codes live in memory for ten minutes, so a restart only cancels links in progress.
- **Sonos plays a stream URL, so the token travels as a header.** `getMediaURI` returns `/sonos/stream/:id` plus an `Authorization: Bearer` header for Sonos to send. Artwork can't carry headers, so its URLs are signed for one user and one item with the settings key.
- **Native formats play as they are.** MP3, FLAC, M4A, AAC, OGG, and WAV stream raw with range support. Everything else is transcoded to MP3.
- **Browse and search read the Subsonic ids.** Container ids like `artists` and `newest` are Sonos-only. Everything else is a Subsonic id, so playlists, flows, and shared playlists need no extra mapping.
- **Registration is a convenience, not a dependency.** On S1, `POST /api/sonos/register` posts the service to a speaker's `/customsd` page, the same form a person would fill in. Nothing else in Aurral talks to Sonos.

## Traps

- Sonos S2 only accepts public HTTPS service URLs on port 443. Aurral must be reachable from the speakers over a name they can resolve. URLs come from the request's `Host` and `X-Forwarded-Proto`, so a proxy must pass both.
- The `total` for the Albums and Recently added lists is the number of items seen so far, because the Subsonic album query has no count. Sonos asks for more until a page comes back short.
- Element order in a SMAPI response follows the Sonos WSDL, not the object we build. `toXml` keeps insertion order, so reorder fields only against the WSDL.
- "OAuth" in the Sonos developer portal means the browser link flow above. Sonos documents choosing it even for services that only implement browser sign-in, so Aurral has no OAuth authorize or token endpoints.
- Sonos S2 registers a private service through a sandbox integration in the developer portal, deployed to one Sonos ID. Registering through a speaker's `/customsd` page only works on S1, so `POST /api/sonos/register` is S1-only.
- Sonos deprecated SMAPI play reporting. S2 posts finished plays to the portal's Reporting Endpoint, `/sonos/report/timePlayed`, with the household's token in `Authorization`. Aurral still answers `reportPlaySeconds` for S1.
