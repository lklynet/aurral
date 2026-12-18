# Browse playlists are track lists

Status: Accepted

## Problem

Streaming apps make most of their listening happen through playlists. Aurral's own playlists were flows, and a flow sends every track through the download pipeline. That is too slow and heavy to give every user a dozen fresh playlists a day.

## Decision

A browse playlist is a list of tracks Aurral shows and plays. Nothing downloads until the user saves it.

- **Providers.** Every browse playlist has a provider from `lib/browsePlaylists.ts`: `deezer` for editor playlists, `mix` for mixes, and `discovery` for Made for you. The detail page, the routes under `/api/discover/playlists/:provider/:id`, search results, and query keys all take the provider and id. A new source is a new provider, not a new page.
- **Mixes are computed, never stored.** `services/discovery/mixes.ts` builds them from `play_events` and the Library, using randomness seeded by user, day, and mix id. The only network call is the similar-artist lookup for radio mixes, which radio caps at 2.5 seconds per artist. If it fails, the mix still builds from the Library. The random picks stay the same all day, so a mix only changes within a day when new plays change its inputs. The 30 minute cache only saves work. A Blend is the one mix built from two people: it is on by default, neither person may have turned it off, it is seeded by the pair instead of the viewer so both see the same tracks, and consent is read on every request so turning it off hides the Blend at once. Made for you lists only the 3 people the viewer shares the most recent artists with, so Blend builds stay bounded as a server grows, but a `blend-<userId>` id resolves to that pair on its own, so a saved Blend keeps syncing when the ranking shifts. A `listens-<userId>` mix, someone's most played tracks, is never listed and is reached from their profile. It and the Blend share one consent check, `visiblePeople`, which also decides who appears in Friends, so the two can't drift apart.
- **Made for you is stored.** Each full personal refresh queues a separate job to build playlists in `discovery_playlists`. Track lookups can be slow, so they run independently of other listeners' artist recommendations. Small updates from recent plays leave the playlists alone. A playlist whose lookups all fail keeps its previous row.
- **Covers are drawn, not picked.** Mixes and Made for you use the playlist cover templates with the lead artist's photo, one template per kind (`services/discovery/browseCovers.ts`). The cover URL carries a hash of the title, template, and artist, and the file is cached on disk under that hash, so a cover only redraws when one of them changes. Without a photo the template draws the title on color.
- **Play in playlist order.** Use the Library file for an `owned` track. For other tracks the native player requests a full preview from the server, which checks for a newly available local file and then tries yt-dlp. The existing Deezer clip is the fallback for a failed start or older server. Full previews follow normal listening history rules. Clips never count. Previewing creates no download job or Library entry, and the player never receives the upstream audio URL.
- **Saving is one import path.** Saving any browse playlist creates a synced import: `BROWSE_IMPORT_PROVIDERS` in `lib/browsePlaylists.ts` maps each provider to its import source, and the browse id is the external id. Each sync reads the source's latest version, the same as any other import, so a saved mix or Made for you playlist follows its rebuilds.
- **Only saved copies leave the app.** Browse playlists are per-user and change daily, so Subsonic and other clients see a mix or Made for you playlist only once the user saves it.

## Traps

- Mix ids like `daily-1` and `artist-<id>` name a slot, not a fixed set of tracks. A link to one opens today's version, and a saved copy syncs to whatever fills the slot. Slots empty and refill, so these import lists are `rotating`: while a slot is empty, sync keeps the saved tracks and records no error.
