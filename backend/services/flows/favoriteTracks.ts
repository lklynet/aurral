import fs from "node:fs/promises";
import { db } from "../../config/db-sqlite.ts";
import type {
  LibraryAlbumsRow,
  LibraryAlbumTracksRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
  PlayEventsRow,
} from "../../db/rows.ts";
import { isFlowsPath } from "../downloadPaths.ts";
import { albumMediaCondition } from "../libraryQuery/core.ts";
import { resolvePlays, trackPlays } from "../discovery/mixes.ts";
import { songKey } from "../trackMatching/nativeMatcher.ts";
import { drawTracks, selectFromRanked, selectionCaps, type MixCandidate } from "../radio.ts";
import { getYear } from "../providers/metadataRanking.ts";

const QUALIFYING_PLAYS = 3;
const RESOLVE_CHUNK = 500;

type FavoriteRow = {
  trackId: LibraryTracksRow["id"];
  trackName: LibraryTracksRow["title"];
  trackMbid: LibraryTracksRow["mbid"];
  artistName: LibraryTracksRow["artist_name"];
  artistMbid: LibraryTracksRow["artist_mbid"];
  albumId: LibraryAlbumsRow["id"];
  albumName: LibraryAlbumsRow["title"];
  albumMbid: LibraryAlbumsRow["release_group_mbid"];
  releaseMbid: LibraryAlbumsRow["mbid"];
  releaseDate: LibraryAlbumsRow["release_date"];
  trackNumber: LibraryAlbumTracksRow["track_number"];
  discNumber: LibraryAlbumTracksRow["disc_number"];
  path: LibraryMediaFilesRow["path"];
  source: LibraryMediaFilesRow["source"];
  durationMs: LibraryMediaFilesRow["duration_ms"];
};

type FavoriteCandidate = Omit<FavoriteRow, "artistName" | "releaseDate" | "source"> & {
  artistId: number;
  artistName: string;
  songKey: string;
  readOnly: boolean;
  favorited: boolean;
  plays: number;
  releaseYear: string | null;
};

const favoritedIdsStmt = db.prepare<[number], Pick<LibraryTracksRow, "id">>(`
  SELECT track.id FROM subsonic_stars AS star
  JOIN library_tracks AS track ON track.identity_key = star.entity_key
  WHERE star.user_id = ? AND star.entity_kind = 'song'
`);

const favoriteRowsStmt = db.prepare<[string], FavoriteRow>(`
  SELECT track.id AS trackId, track.title AS trackName, track.mbid AS trackMbid,
    COALESCE(track.artist_name, artist.name) AS artistName,
    COALESCE(
      track.artist_mbid,
      CASE WHEN track.artist_name IS NULL OR track.artist_name = artist.name THEN artist.mbid END
    ) AS artistMbid,
    album.id AS albumId, album.title AS albumName, album.release_group_mbid AS albumMbid,
    album.mbid AS releaseMbid, album.release_date AS releaseDate,
    link.track_number AS trackNumber, link.disc_number AS discNumber,
    media.path, media.source, media.duration_ms AS durationMs
  FROM json_each(?) AS wanted
  JOIN library_tracks AS track ON track.id = wanted.value
  JOIN library_media_files AS media ON media.track_id = track.id
  JOIN library_album_tracks AS link
    ON link.track_id = track.id AND ${albumMediaCondition("media", "link")}
  JOIN library_albums AS album ON album.id = link.album_id
  JOIN library_artists AS artist ON artist.id = album.artist_id
  WHERE media.available = 1 AND media.source IN ('aurral', 'readonly')
  ORDER BY track.id, (media.source = 'aurral') DESC, media.path, album.id
`);

const recentPlaysStmt = db.prepare<
  [number, number],
  Pick<PlayEventsRow, "artist" | "title"> & { trackId: PlayEventsRow["track_id"] }
>(
  `SELECT track_id AS trackId, artist, title FROM play_events WHERE user_id = ? AND played_at >= ?`,
);

export const favoriteSongKey = (artistName: string, trackName: string) =>
  `${artistName.trim().toLowerCase()}\0${songKey(trackName)}`;

// resolvePlays keeps one play group per track id, so groups of one track under other titles merge first.
function playCounts(userId: number, now: number) {
  const byTrack = new Map<unknown, ReturnType<typeof trackPlays>[number]>();
  for (const play of trackPlays(userId, now)) {
    const key = play.trackId || play;
    const seen = byTrack.get(key);
    byTrack.set(key, seen ? { ...seen, total: seen.total + play.total } : play);
  }
  const counts = new Map<number, number>();
  const plays = [...byTrack.values()];
  for (let start = 0; start < plays.length; start += RESOLVE_CHUNK) {
    for (const [play, trackId] of resolvePlays(plays.slice(start, start + RESOLVE_CHUNK))) {
      counts.set(trackId, (counts.get(trackId) ?? 0) + play.total);
    }
  }
  return counts;
}

function toCandidate(
  { artistName, releaseDate, source, ...row }: FavoriteRow,
  artistId: number,
  favorited: boolean,
  plays: number,
): FavoriteCandidate {
  const name = artistName?.trim() ?? "";
  return {
    ...row,
    artistId,
    artistName: name,
    songKey: favoriteSongKey(name, row.trackName),
    readOnly: source === "readonly",
    favorited,
    plays,
    releaseYear: getYear(releaseDate),
  };
}

function candidatesFrom(
  rows: FavoriteRow[],
  favorited: ReadonlySet<number>,
  plays: ReadonlyMap<number, number>,
  keep: (copy: FavoriteCandidate) => boolean,
) {
  const artistIds = new Map<string, number>();
  const usable = rows.filter((row) => row.artistName?.trim() && !isFlowsPath(row.path));
  return [...Map.groupBy(usable, (row) => row.trackId).values()].flatMap((trackRows) => {
    const copies = trackRows.map((row) =>
      toCandidate(row, 0, favorited.has(row.trackId), plays.get(row.trackId) ?? 0),
    );
    const copy = copies.find(keep) ?? copies[0];
    if (!copy) return [];
    const artistKey = copy.artistName.toLowerCase();
    const artistId = artistIds.get(artistKey) ?? artistIds.size + 1;
    artistIds.set(artistKey, artistId);
    return [{ ...copy, artistId }];
  });
}

const preferredCopy = (left: FavoriteCandidate, right: FavoriteCandidate) =>
  Number(right.favorited) - Number(left.favorited) || left.trackId - right.trackId;

function onePerSong(copies: FavoriteCandidate[], keep: (copy: FavoriteCandidate) => boolean) {
  return [...Map.groupBy(copies, (copy) => copy.songKey).values()].flatMap((song) => {
    const plays = song.reduce((total, copy) => total + copy.plays, 0);
    const favorited = song.some((copy) => copy.favorited);
    const [kept] = song.filter(keep).sort(preferredCopy);
    return kept && (favorited || plays >= QUALIFYING_PLAYS) ? [{ ...kept, plays, favorited }] : [];
  });
}

export function loadFavoriteCandidates(
  userId: number,
  now: number,
  keep: (copy: FavoriteCandidate) => boolean,
) {
  const favorited = new Set(favoritedIdsStmt.all(userId).map((row) => row.id));
  const plays = playCounts(userId, now);
  const ids = [...new Set([...favorited, ...plays.keys()])];
  if (!ids.length) return [];
  const rows = favoriteRowsStmt.all(JSON.stringify(ids));
  return onePerSong(candidatesFrom(rows, favorited, plays, keep), keep);
}

export function recentlyHeard(userId: number, since: number) {
  const trackIds = new Set<string>();
  const songKeys = new Set<string>();
  for (const play of recentPlaysStmt.all(userId, since)) {
    trackIds.add(play.trackId);
    songKeys.add(favoriteSongKey(play.artist, play.title));
  }
  return { trackIds, songKeys };
}

const weightOf = (candidate: FavoriteCandidate) =>
  Math.log1p(candidate.plays) + (candidate.favorited ? Math.log1p(QUALIFYING_PLAYS) : 0);

export function rankFavorites(
  candidates: FavoriteCandidate[],
  {
    heard,
    lastRunSongKeys,
    random,
  }: {
    heard: ReturnType<typeof recentlyHeard>;
    lastRunSongKeys: ReadonlySet<string>;
    random: () => number;
  },
) {
  const stale = (candidate: FavoriteCandidate) =>
    heard.trackIds.has(String(candidate.trackId)) ||
    heard.songKeys.has(candidate.songKey) ||
    lastRunSongKeys.has(candidate.songKey);
  const draw = (tier: FavoriteCandidate[]) =>
    drawTracks({ candidates: tier, weightOf, random }).map((entry) => entry.candidate);
  return [
    ...draw(candidates.filter((candidate) => !stale(candidate))),
    ...draw(candidates.filter(stale)),
  ];
}

type Walkable = MixCandidate & { path: string; artistName: string };

async function keepCheckedArtists<T extends Walkable>(
  batch: T[],
  verdicts: Map<string, boolean>,
  artistLimit: number,
  keepArtists: (artistNames: string[]) => Promise<ReadonlySet<string>>,
) {
  const fresh = [
    ...new Map(
      batch
        .filter((candidate) => !verdicts.has(candidate.artistName.toLowerCase()))
        .map((candidate) => [candidate.artistName.toLowerCase(), candidate.artistName]),
    ).values(),
  ].slice(0, Math.max(0, artistLimit - verdicts.size));
  if (fresh.length) {
    const kept = await keepArtists(fresh);
    for (const name of fresh) verdicts.set(name.toLowerCase(), kept.has(name));
  }
  return batch.filter((candidate) => verdicts.get(candidate.artistName.toLowerCase()) === true);
}

function underCaps<T extends Walkable>(batch: T[], picks: T[], count: number) {
  const { artistCap, albumCap } = selectionCaps(count);
  const artists = Map.groupBy(picks, (pick) => pick.artistId);
  const albums = Map.groupBy(picks, (pick) => pick.albumId);
  return batch.filter(
    (candidate) =>
      (artists.get(candidate.artistId)?.length ?? 0) < artistCap &&
      (albums.get(candidate.albumId)?.length ?? 0) < albumCap,
  );
}

export async function pickFavorites<T extends Walkable>(
  ranked: readonly T[],
  count: number,
  {
    batchSize,
    artistLimit,
    stat = fs.stat,
    keepArtists,
  }: {
    batchSize: number;
    artistLimit: number;
    stat?: (path: string) => Promise<unknown>;
    keepArtists?: (artistNames: string[]) => Promise<ReadonlySet<string>>;
  },
) {
  const verdicts = new Map<string, boolean>();
  const kept: T[] = [];
  let picks: T[] = [];
  for (let start = 0; start < ranked.length; start += batchSize) {
    const batch = underCaps(ranked.slice(start, start + batchSize), picks, count);
    const present = (
      await Promise.all(
        batch.map((candidate) =>
          stat(candidate.path).then(
            () => candidate,
            () => null,
          ),
        ),
      )
    ).filter((candidate) => candidate !== null);
    kept.push(
      ...(keepArtists
        ? await keepCheckedArtists(present, verdicts, artistLimit, keepArtists)
        : present),
    );
    picks = selectFromRanked(kept, count);
    if (picks.length >= count) break;
    if (keepArtists && verdicts.size >= artistLimit) break;
  }
  return picks;
}

export function interleaveFavorites<T>(favorites: readonly T[], others: readonly T[]) {
  const spread = (tracks: readonly T[], rank: number) =>
    tracks.map((track, index) => ({ track, at: (index + 0.5) / tracks.length, rank }));
  return [...spread(favorites, 0), ...spread(others, 1)]
    .sort((left, right) => left.at - right.at || left.rank - right.rank)
    .map((entry) => entry.track);
}
