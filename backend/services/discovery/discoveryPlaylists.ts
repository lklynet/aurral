import * as v from "valibot";
import { db } from "../../config/db-sqlite.ts";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";
import { cachedArtistGuess } from "../artistMatch.ts";
import { listOf } from "../../db/helpers/storedSchemas.ts";
import { getTopPlayedArtists } from "../playEventService.ts";
import {
  getAlbumTracksByAlbumMbid,
  getArtistByMbid,
  hasArtistName,
  isMetadataNotFoundError,
  searchArtists,
} from "../providers/metadataProvider.ts";
import { buildImageProxyUrl } from "../imageProxyService.ts";
import { releaseGroupCoverImageUrl } from "../releaseGroupCoverService.ts";
import { resolveLibraryTracks } from "../libraryTrackLookup.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import {
  fetchFreshReleases,
  getFreshReleasesByArtists,
  refreshFreshReleases,
} from "./freshReleases.ts";
import { interleaveLists, mapWithConcurrency } from "./helpers.ts";
import { seededRandom } from "./mixes.ts";
import { isChartPick } from "./recommendationPipeline.ts";
import { getUserDiscovery } from "./userDiscovery.ts";
import { playlistTaste } from "./playlistTaste.ts";
import { artistProbeKeys, matchesArtistKeys } from "../../../lib/artistMatch.ts";
import { titleMatchText } from "../trackMatching/nativeMatcher.ts";
import type { DiscoveryPlaylistsRow } from "../../db/rows.ts";
import type { NormalizedArtist, RelatedTrack } from "../providers/metadataMappers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const PLAYLIST_SIZE = 30;
const NEW_TO_YOU_POOL = PLAYLIST_SIZE * 4;
const MIN_TRACKS = 10;
const CONCURRENCY = 3;
const NEW_TO_YOU_PICKS = 5;
const REPEAT_ARTIST_PENALTY = 4;
const DEEP_CUT_ARTISTS = 10;
const DEEP_CUT_SKIP = 5;
const DEEP_CUTS_PER_ARTIST = 3;
const DEEP_CUT_TOP_TRACKS = 20;
const MIN_LEAD_TRACK_MS = 60_000;
const RELEASES_PER_ARTIST = 2;
const RELEASE_FADE_DAYS = 14;
const LEAD_SINGLE_DAYS = 90;

const catalogTrackSchema = v.object({
  artistName: v.string(),
  trackName: v.string(),
  albumName: v.nullable(v.string()),
  durationMs: v.nullable(v.number()),
  preview_url: v.nullable(v.string()),
  artworkUrl: v.nullable(v.string()),
  deezerAlbumId: v.nullable(v.string()),
  artistMbid: v.optional(v.nullable(v.string())),
  albumMbid: v.optional(v.nullable(v.string())),
  trackMbid: v.optional(v.nullable(v.string())),
});

export type CatalogTrack = v.InferOutput<typeof catalogTrackSchema>;

export function toCatalogTrack(track: RelatedTrack): CatalogTrack {
  return {
    artistName: track.artistName,
    artistMbid: track.artistId,
    trackName: track.title,
    trackMbid: track.recordingId,
    albumMbid: track.albumId,
    albumName: track.albumTitle,
    durationMs: track.durationMs,
    artworkUrl: buildImageProxyUrl(track.cover),
    preview_url: deezerPreviewSearchPath(track.artistName, track.title, track.durationMs),
    deezerAlbumId: null,
  };
}

const tracksSchema = listOf(catalogTrackSchema);

const PLAYLISTS = [
  {
    id: "new-to-you",
    name: "New to You",
    description: "Top songs from artists you might like",
  },
  {
    id: "new-releases",
    name: "New Releases",
    description: "Fresh songs from artists in your Library",
  },
  {
    id: "deep-cuts",
    name: "Deep Cuts",
    description: "Lesser known songs from artists you play most",
  },
] as const;

type FreshRelease = ReturnType<typeof getFreshReleasesByArtists>[number];
type Taste = ReturnType<typeof playlistTaste>;
type PlaylistId = (typeof PLAYLISTS)[number]["id"];

const isPresent = <T>(value: T | null): value is T => value !== null;

const libraryArtistMbidStmt = db.prepare<[string], { mbid: string }>(
  "SELECT mbid FROM library_artists WHERE LOWER(name) = LOWER(?) AND mbid IS NOT NULL AND mbid != '' LIMIT 1",
);

async function resolveArtistMbid(artist: { name: string; mbid?: string | null }) {
  const direct = String(artist.mbid || "").trim();
  if (direct) return direct;
  const fromLibrary = libraryArtistMbidStmt.get(artist.name)?.mbid.trim();
  if (fromLibrary) return fromLibrary;
  const cached = cachedArtistGuess(artist.name);
  if (cached) return cached;
  const { items } = await searchArtists(artist.name, { limit: 10, throwOnFailure: true });
  return items.find((item) => item.id && hasArtistName(artist.name, item))?.id ?? null;
}

async function topTracks(artist: { name: string; mbid?: string | null }, limit: number) {
  const mbid = await resolveArtistMbid(artist);
  if (!mbid) return [];
  const metadata = await getArtistByMbid(mbid).catch((error: unknown) => {
    if (isMetadataNotFoundError(error)) return null;
    throw error;
  });
  return metadata ? artistCatalogTracks(metadata, limit, artist.name) : [];
}

export function artistCatalogTracks(metadata: NormalizedArtist, limit: number, fallbackName = "") {
  const albumsById = new Map(metadata.albums.map((album) => [album.id, album]));
  const artistName = metadata.name || fallbackName;
  return metadata.topTracks.slice(0, limit).flatMap((track): CatalogTrack[] => {
    const trackName = track.title.trim();
    if (!trackName) return [];
    const album = track.albumId ? albumsById.get(track.albumId) : undefined;
    return [
      {
        artistName,
        trackName,
        albumName: album?.title || null,
        durationMs: track.durationMs ?? null,
        preview_url: deezerPreviewSearchPath(artistName, trackName, track.durationMs),
        artworkUrl:
          buildImageProxyUrl(album?.cover) ||
          (track.albumId ? releaseGroupCoverImageUrl(track.albumId) : null),
        deezerAlbumId: null,
        artistMbid: metadata.id,
        albumMbid: track.albumId || null,
        trackMbid: track.recordingId || null,
      },
    ];
  });
}

async function forEachArtist<T>(artists: T[], work: (artist: T) => Promise<CatalogTrack[]>) {
  let failure: unknown = null;
  let answered = 0;
  const results = await mapWithConcurrency(artists, CONCURRENCY, (artist) =>
    work(artist).then(
      (tracks) => {
        answered += 1;
        return tracks;
      },
      (error: unknown) => {
        failure = error;
        return [];
      },
    ),
  );
  if (artists.length && !answered) throw failure;
  return results;
}

const withoutOwned = (tracks: CatalogTrack[]) => {
  const owned = resolveLibraryTracks(tracks);
  return tracks.filter((_, index) => !owned[index]);
};

const songIdentity = (track: Pick<CatalogTrack, "artistName" | "trackName" | "trackMbid">) =>
  track.trackMbid?.trim().toLowerCase() ||
  `${track.artistName.trim().toLowerCase()}\0${track.trackName.trim().toLowerCase()}`;

function previousKeys(tracks: readonly CatalogTrack[]) {
  const artists = new Set<string>();
  const songs = new Set<string>();
  for (const track of tracks) {
    if (track.artistMbid?.trim()) artists.add(track.artistMbid.trim().toLowerCase());
    if (track.artistName.trim()) artists.add(track.artistName.trim().toLowerCase());
    songs.add(songIdentity(track));
  }
  return { artists, songs };
}

async function newToYou(
  userId: number,
  random: () => number,
  previous: readonly CatalogTrack[] = [],
) {
  const { body, personalized } = getUserDiscovery(userId, 0);
  if (!personalized) return [];
  const eligible = body.recommendations
    .filter((artist) => !isChartPick(artist))
    .slice(0, NEW_TO_YOU_POOL);
  if (eligible.length < MIN_TRACKS) return [];
  const prev = previousKeys(previous);
  const recommendations =
    eligible.length <= PLAYLIST_SIZE
      ? eligible
      : eligible
          .map((artist, rank) => {
            const seen =
              (artist.mbid && prev.artists.has(artist.mbid.trim().toLowerCase())) ||
              prev.artists.has(artist.name.trim().toLowerCase());
            let score = -Math.log(Math.max(random(), Number.EPSILON)) * (1 + rank / 20);
            if (seen) score *= REPEAT_ARTIST_PENALTY;
            return { artist, score };
          })
          .sort((left, right) => left.score - right.score)
          .slice(0, PLAYLIST_SIZE)
          .map(({ artist }) => artist);
  const picks = await forEachArtist(recommendations, async (artist) => {
    const tracks = await topTracks(
      { name: artist.name, mbid: artist.mbid || null },
      NEW_TO_YOU_PICKS,
    );
    if (!tracks.length) return [];
    const fresh = tracks.filter((track) => !prev.songs.has(songIdentity(track)));
    const pool = fresh.length ? fresh : tracks;
    // People go back to an artist's biggest song most, so it leads more often than not.
    return pool.slice(Math.floor(random() ** 3 * pool.length)).slice(0, 1);
  });
  return picks.flat();
}

type ReleaseTrack = Awaited<ReturnType<typeof getAlbumTracksByAlbumMbid>>[number];

function leadTrack(tracks: ReleaseTrack[], albumName: string, singles: ReadonlySet<string>) {
  const songs = tracks.filter((track) => track.title.trim());
  const full = songs.filter((track) => (track.durationMs ?? 0) >= MIN_LEAD_TRACK_MS);
  const title = (track: ReleaseTrack) => titleMatchText(track.title);
  const album = titleMatchText(albumName);
  return (
    full.find((track) => singles.has(title(track))) ??
    full.find((track) => track.popular) ??
    full.find((track) => title(track) === album) ??
    full[0] ??
    songs[0]
  );
}

// A favorite's two-week-old album outranks today's release by someone never played.
function rankReleases(releases: FreshRelease[], taste: Taste, now: number) {
  const perArtist = new Map<string, number>();
  return releases
    .map((release) => {
      const weights = artistProbeKeys({ mbid: release.artistMbid, name: release.artistName }).map(
        (key) => taste.artistWeights.get(key) ?? 0,
      );
      const age = (now - Date.parse(release.releaseDate)) / DAY_MS;
      return { release, score: 2 * Math.log1p(Math.max(0, ...weights)) - age / RELEASE_FADE_DAYS };
    })
    .sort((left, right) => right.score - left.score)
    .map(({ release }) => {
      const nth = perArtist.get(release.artistMbid) ?? 0;
      perArtist.set(release.artistMbid, nth + 1);
      return { release, spare: nth >= RELEASES_PER_ARTIST };
    })
    .sort((left, right) => Number(left.spare) - Number(right.spare))
    .map(({ release }) => release);
}

async function newReleases(userId: number, now: number) {
  const mbids = db
    .prepare<[], { mbid: string }>(
      "SELECT DISTINCT mbid FROM library_artists WHERE mbid IS NOT NULL AND mbid != ''",
    )
    .all()
    .map((row) => row.mbid);
  if (!mbids.length) return [];
  await refreshFreshReleases();
  const releases = getFreshReleasesByArtists(mbids);
  const today = new Date(now).toISOString().slice(0, 10);
  const taste = playlistTaste(userId, now);
  const out = releases.filter(
    (release) =>
      release.releaseDate <= today &&
      !matchesArtistKeys({ mbid: release.artistMbid, name: release.artistName }, taste.blocked),
  );
  const recent = rankReleases(out, taste, now).slice(0, PLAYLIST_SIZE);
  // Singles often come out weeks before the album they lead.
  const singles = (await fetchFreshReleases(LEAD_SINGLE_DAYS).catch(() => [])).filter(
    (release) => release.type === "Single",
  );
  const picks = await mapWithConcurrency(recent, CONCURRENCY, async (release) => {
    const albumMbid = release.releaseGroupMbid.trim();
    if (!albumMbid) return null;
    const tracks = await getAlbumTracksByAlbumMbid(albumMbid).catch(() => []);
    const ownSingles = singles.filter((single) => single.artistMbids.includes(release.artistMbid));
    const pick = leadTrack(
      tracks,
      release.albumName,
      new Set(ownSingles.map((single) => titleMatchText(single.title))),
    );
    if (!pick) return null;
    const trackName = pick.title.trim();
    return {
      artistName: release.artistName,
      trackName,
      albumName: release.albumName,
      durationMs: pick.durationMs ?? null,
      preview_url: deezerPreviewSearchPath(release.artistName, trackName, pick.durationMs),
      artworkUrl: releaseGroupCoverImageUrl(albumMbid),
      deezerAlbumId: null,
      artistMbid: release.artistMbid || null,
      albumMbid,
      trackMbid: pick.recordingId || null,
    };
  });
  const found = picks.filter(isPresent);
  if (recent.length && !found.length) throw new Error("No new release tracks could be loaded");
  // A single and its album often lead with the same song.
  const songs = new Map(
    found.map((track) => [`${track.artistMbid}\0${titleMatchText(track.trackName)}`, track]),
  );
  return [...songs.values()];
}

async function deepCuts(
  userId: number,
  random: () => number,
  previous: readonly CatalogTrack[] = [],
) {
  const artists = getTopPlayedArtists(userId, { limit: DEEP_CUT_ARTISTS });
  const prev = previousKeys(previous);
  const perArtist = await forEachArtist(artists, async (artist) => {
    const cuts = withoutOwned(
      (await topTracks({ name: artist.artistName, mbid: artist.mbid }, DEEP_CUT_TOP_TRACKS)).slice(
        DEEP_CUT_SKIP,
      ),
    );
    return cuts
      .map((track) => ({ track, seen: prev.songs.has(songIdentity(track)) ? 1 : 0, key: random() }))
      .sort((left, right) => left.seen - right.seen || left.key - right.key)
      .slice(0, DEEP_CUTS_PER_ARTIST)
      .map(({ track }) => track);
  });
  return interleaveLists(...perArtist);
}

const deleteStmt = db.prepare<[number, string]>(
  "DELETE FROM discovery_playlists WHERE user_id = ? AND id = ?",
);
const insertStmt = db.prepare<[number, string, string, string, string, number]>(`
  INSERT INTO discovery_playlists (user_id, id, name, description, tracks_json, built_at)
  VALUES (?, ?, ?, ?, ?, ?)
`);
const selectStmt = db.prepare<[number], DiscoveryPlaylistsRow>(
  "SELECT * FROM discovery_playlists WHERE user_id = ?",
);

const readTracks = (json: string) => {
  try {
    const parsed = v.safeParse(tracksSchema, JSON.parse(json));
    return parsed.success ? parsed.output : [];
  } catch {
    return [];
  }
};

const replacePlaylists = db.transaction(
  (userId: number, built: { id: PlaylistId; tracks: CatalogTrack[] | null }[], now: number) => {
    for (const { id, tracks } of built) {
      const playlist = PLAYLISTS.find((entry) => entry.id === id);
      if (!playlist || !tracks) continue;
      deleteStmt.run(userId, id);
      if (tracks.length < MIN_TRACKS) continue;
      insertStmt.run(
        userId,
        id,
        playlist.name,
        playlist.description,
        JSON.stringify(tracks.slice(0, PLAYLIST_SIZE)),
        now,
      );
    }
  },
);

export async function buildDiscoveryPlaylists(userId: number, now = Date.now()) {
  const day = Math.floor(now / DAY_MS);
  const random = (id: PlaylistId) => seededRandom(`${userId}:${day}:${id}`);
  const existing = new Map(
    selectStmt.all(userId).map((row) => [row.id, readTracks(row.tracks_json)]),
  );
  const settle = (id: PlaylistId, work: Promise<CatalogTrack[]>) =>
    work.then(
      (tracks): { id: PlaylistId; tracks: CatalogTrack[] | null } => ({ id, tracks }),
      (error: unknown) => {
        logger.info("discovery", "Discovery playlist was not rebuilt", {
          userId,
          playlist: id,
          reason: safeLogDiagnostic(error),
        });
        return { id, tracks: null };
      },
    );
  const built = [
    await settle("new-to-you", newToYou(userId, random("new-to-you"), existing.get("new-to-you"))),
    await settle("new-releases", newReleases(userId, now)),
    await settle("deep-cuts", deepCuts(userId, random("deep-cuts"), existing.get("deep-cuts"))),
  ];
  replacePlaylists(userId, built, now);
}

export function getDiscoveryPlaylists(userId: number) {
  const rows = new Map(selectStmt.all(userId).map((row) => [row.id, row]));
  return PLAYLISTS.flatMap((playlist) => {
    const row = rows.get(playlist.id);
    return row
      ? [
          {
            id: row.id,
            name: row.name,
            description: row.description,
            builtAt: row.built_at,
            tracks: readTracks(row.tracks_json),
          },
        ]
      : [];
  });
}

export function getDiscoveryPlaylist(userId: number, id: string) {
  return getDiscoveryPlaylists(userId).find((playlist) => playlist.id === id) ?? null;
}
