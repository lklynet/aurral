# Metadata pipeline (AurralBrainz / `data.aurral.org`)

Status: Accepted

## Problem

Aurral depended on a hosted BrainzMash relay for every artist page, album page, and search, plus per-album hydration loops, ListenBrainz popularity calls, and Deezer lookups to assemble one artist view. A busy relay slowed down every install, and per-page fan-out multiplied load on shared infrastructure.

## Decision

**AurralBrainz** serves static v1 JSON files built daily from open MetaBrainz data (MusicBrainz, ListenBrainz, and Cover Art Archive, enriched with Wikimedia Commons, Fanart.tv, and TheAudioDB artwork) at `https://data.aurral.org/v1`, cached at Cloudflare's edge and locally in each install's SQLite database:

- `v1/artist/<mbid>`: artist profile, hydrated albums (with release dates, covers, track counts, ratings, and listener counts), appears-on list (up to 100), top tracks (up to 20), and similar artists (up to 30, scored from ListenBrainz listening data, each with its genres).
- `v1/album/<mbid>`: release group details, releases, tracks, non-trivial per-track credits, and a popular flag on up to three of its most-listened tracks.
- `v1/genre/<slug>` and `v1/genres`: top artists per genre (up to 200) and the genre index.
- `v1/charts/<country>/songs` and `v1/charts/<country>/albums` supply the same Apple Music most-played rankings to the hosted player and self-hosted servers. AurralBrainz fetches each chart on demand, caches it for an hour and keeps the last good result for up to a day if a refresh fails. Optional song durations come from one batched iTunes lookup. Each install still records its own chart history.
- `v1/taste-map`: a position for every artist with at least 50 ListenBrainz listeners, near the artists the same people play. It places the 60,000 most-listened songs the same way. One file of about 35 MB compressed, rebuilt monthly.
- `v1/name-lookup?albums=&artists=`: which of up to 100 MBIDs a request have an original name beside the English one. It answers `404` until every document carries its original names.
- `v1/fresh-releases`: every album, EP, and single first released in the last 90 days or the next 90, with its artists. One file, rebuilt daily.
- `v1/ids?keys=`: MusicBrainz IDs for up to 100 keys a request, served by the search Worker from a D1 table of MusicBrainz's own ISRCs and Deezer links. `isrc:<code>` answers a recording, its album, and its artist. `deezer-album:<id>` answers an album and its artist. `deezer-artist:<id>` answers an artist. Each IP gets 60 uncached lookups a minute, counted apart from search.
- `v1/recording/<mbid>/videos`: YouTube video IDs for a recording, from MusicBrainz links and from ListenBrainz listens that several people made of the same video. Installs check the title, artist and length against the video itself before they use one, keep their own matches, and never send matches back.
- `v1/recording/<mbid>/similar`: up to 30 songs people play alongside a recording. Playlist recommendations and the new songs in radio use it.
- `v1/search`, `v1/search/artist`, `v1/search/album`, and `v1/search/track`: served by a Cloudflare Worker over D1 FTS5 indexes built from the same MusicBrainz + ListenBrainz dataset, ranked by exact/prefix match and listener counts, cached at Cloudflare's edge for an hour. Album and track search take an `artist` filter.

When an artist or album MBID is not yet in the daily build (`404`), Aurral falls back directly to MusicBrainz (`musicbrainzHttp.ts`) and caches the fallback for an hour so the install picks up the static file after the next daily publish. The daily build fills missing art using exact MusicBrainz links to Deezer artists and albums or Apple albums. Album art prefers links from the canonical release. Conflicting IDs from the same provider leave the artwork unresolved. AurralBrainz publishes image URLs in the same catalog fields as Wikimedia artist photos and Cover Art Archive covers. Aurral reads the published artist photos without making runtime Deezer artist-photo lookups. Deezer stays an optional fallback for lazy track previews, playlists, and missing top tracks or related artists when an artist file lacks them.

## Request rules

- Routine entity reads hit static files on R2 and never run a Worker.
- `data.aurral.org` requires the `Aurral/<version>` User-Agent and enforces per-IP rate limits at the Cloudflare edge.
- Installs cache entity responses in SQLite, coalesce in-flight requests, and fetch only what the user is looking at.
- Background work fetches for what changed, never in proportion to Library size.
- Search is the only path with a hard limit: the Worker allows each IP 60 uncached searches a minute. A search sent while serving a request goes straight out and fails at once on a `429`. Every other search, such as one from a scan, an import, or a download, takes a turn every two seconds across all processes and waits out `Retry-After`. That leaves half the limit for people typing.
- A search answer holds the top 50. Aurral asks for all 50 once and pages locally, so each query is one Worker request and one edge cache key.
- An album search AurralBrainz answers with nothing falls back to MusicBrainz, and that answer is kept for a day. Full search pages can also merge cached MusicBrainz recording and release-group searches alongside AurralBrainz results (`musicbrainzSearchFallback`) so low-listener remixes, edits, and soundtracks stay reachable without expanding the AurralBrainz index.
- A song the catalogue puts on a single, or on no album, goes to the one album with music in the Library that lists its recording. Search results and playlist downloads follow this (`ownedAlbum.ts`), from local data only. Search results carry no release type, so there a release nobody has opened yet counts as a single when it is named after the song, even if it's an EP. With two such albums the catalogue's choice stands, and a song requested from an album page stays on that album.
- A Spotify or Deezer playlist import asks `v1/ids` for its tracks' ISRCs and keeps the recording, album, and artist IDs. The album an ISRC answers is the recording's best-known one, not always the one the playlist names, so a single or a compilation track lands on the album it came from. A download drops every ID of a track whose album ID and album name disagree, unless the album lists the track's recording under the track's title. Then it keeps the IDs and takes the album's own title, because searches, folders, and tags follow the name. A Deezer album resolves by its Deezer ID before any name search.
- With an artist MBID in hand, an album is matched against that artist's file before any search. The file is static, cached for a week, and answers for every album by that artist.
- A file is fresh for a week and usable for 30 more days while it refreshes. A refresh no request is waiting on goes out one per second, so a job that reads every monitored artist does not send a burst.
- Monitoring and the release calendar learn about new releases from `v1/fresh-releases`. An install keeps it for an hour and never serves a stale copy, so a release that leaves the file leaves the calendar. Monitoring refreshes only the artists whose cached file lacks a release the feed names. The weekly refresh stays as the backstop, because the file is keyed by release date and misses older releases added to MusicBrainz later.
- Personal recommendations add up the positions of the artists someone plays and rank every other artist by how close they are. This runs on the install, so listening never leaves it. The map is kept in `taste-map.json` in the data folder, checked weekly with its ETag, and held in memory only while something uses it. A metadata server without the map, or listening the map mostly doesn't know, falls back to similar artists.
- **Based on your recent listening** ranks the same map from the last artists someone played. Their whole history is large enough that a day of listening barely moves the main list, so the two are kept apart instead of tuning one to do both.
- Picks never wait for ListenBrainz or Koito. The weekly refresh saves what a linked account says someone played, and new plays in Aurral update the picks from that copy. An account is asked outside the weekly refresh only until it has answered once. When it's down, the last copy stands.
- Flows and New to You use the same file to choose the song by an artist that suits someone best. The artists they play are enough to go on, so no song plays are needed. Without songs on the map, an artist's biggest song leads.
- An artist, album or song has one name. That is the English one when MusicBrainz has it, and then the original comes along as `nativeName` or `nativeTitle`. Every release of an album uses the album's names, so the pressing someone owns doesn't change what it's called. Library rows store the English name and keep the original in `metadata_json`. Search, scans, matching and downloads accept either one. Music a Library had before original names is looked up once in batches, and only albums that have one are fetched.
- The fallback to similar artists reads a candidate's genres from the similar list that named it. A list from before genres shipped has none, and the candidate's own file answers instead.
- The perf baseline (`.tests/perf/baseline.json`) counts outbound calls per scenario. Warm page loads make zero metadata calls.
- The base URL stays configurable (`METADATA_BASE_URL` or Settings → Metadata) so forks and self-hosters can serve their own files.
