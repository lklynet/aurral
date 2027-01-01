import * as v from "valibot";
import type { NormalizedAlbum } from "../../lib/metadataMappers.ts";
import { db } from "../config/db-sqlite.ts";
import { syncLibraryRollups } from "../config/library-rollups.ts";
import { getJSONSetting, setJSONSetting } from "../db/helpers/rawSettings.ts";
import type { LibraryAlbumsRow, LibraryArtistsRow, LibraryTracksRow } from "../db/rows.ts";
import { PLACEHOLDER_ARTIST_MBIDS } from "./genrePolicy.ts";
import { readRawLibraryMetadata } from "./libraryMetadata.ts";
import {
  syncLibrarySearchAlbum,
  syncLibrarySearchArtist,
  syncLibrarySearchTrack,
} from "./librarySearchIndex.ts";
import {
  indexScanResolvedArtist,
  invalidateLibraryCache,
  isSameLibraryName,
  now,
} from "./libraryStore/core.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import {
  getAlbumByMbid,
  isMetadataNotFoundError,
  lookupCatalogNames,
} from "./providers/metadataProvider.ts";
import { websocketService } from "./websocketService.ts";

type Translation = { name: string; nativeName: string };
type CatalogArtist = { id: string; name: string; nativeName?: string; sortName?: string };
type Titled = { title: string; nativeTitle?: string };

const translation = (entry: Titled | undefined): Translation[] =>
  entry?.nativeTitle && entry.title ? [{ name: entry.title, nativeName: entry.nativeTitle }] : [];

const withNativeName = (key: "nativeName" | "nativeTitle") =>
  `json_set(CASE WHEN json_valid(metadata_json) AND json_type(metadata_json) = 'object'
     THEN metadata_json ELSE '{}' END, '$.${key}', ?)`;

const artistsByMbidStmt = db.prepare<
  [string],
  Pick<LibraryArtistsRow, "id" | "mbid" | "name" | "sort_name" | "metadata_json">
>(
  "SELECT id, mbid, name, sort_name, metadata_json FROM library_artists WHERE mbid IS NOT NULL AND lower(mbid) = ?",
);
const nameArtistStmt = db.prepare<
  [string, string | null, string, number, number],
  LibraryArtistsRow
>(
  `UPDATE library_artists SET name = ?, sort_name = ?,
     metadata_json = ${withNativeName("nativeName")}, updated_at = ?
   WHERE id = ?
   RETURNING *`,
);
const creditAlbumsStmt = db.prepare<[string, number, string]>(
  "UPDATE library_albums SET album_artist = ? WHERE artist_id = ? AND album_artist = ?",
);
const creditTracksStmt = db.prepare<[string, string, string, number]>(
  `UPDATE library_tracks SET artist_name = ?
   WHERE artist_name = ? AND (
     (artist_mbid IS NOT NULL AND lower(artist_mbid) = ?) OR
     (artist_mbid IS NULL AND id IN (
       SELECT link.track_id FROM library_album_tracks AS link
       JOIN library_albums AS album ON album.id = link.album_id
       WHERE album.artist_id = ?
     ))
   )`,
);

const albumsByReleaseGroupStmt = db.prepare<
  [string],
  Pick<LibraryAlbumsRow, "id" | "title" | "metadata_json">
>(
  `SELECT id, title, metadata_json FROM library_albums
   WHERE release_group_mbid IS NOT NULL AND lower(release_group_mbid) = ?`,
);
const nameAlbumStmt = db.prepare<[string, string, number, number]>(
  `UPDATE library_albums SET title = ?, metadata_json = ${withNativeName("nativeTitle")},
     updated_at = ?
   WHERE id = ?`,
);
const albumTracksStmt = db.prepare<
  [number],
  Pick<LibraryTracksRow, "id" | "mbid" | "title" | "metadata_json">
>(
  `SELECT DISTINCT track.id, track.mbid, track.title, track.metadata_json
   FROM library_album_tracks AS link
   JOIN library_tracks AS track ON track.id = link.track_id
   WHERE link.album_id = ? AND track.mbid IS NOT NULL`,
);
const nameTrackStmt = db.prepare<[string, string, number, number]>(
  `UPDATE library_tracks SET title = ?, metadata_json = ${withNativeName("nativeTitle")},
     updated_at = ?
   WHERE id = ?`,
);

// A row keeps the name it has unless that is the original name, which the
// English one then replaces.
function rename(current: string, { name, nativeName }: Translation) {
  return isSameLibraryName(current, nativeName) ? name : current;
}

function nameArtist({ id, name, nativeName, sortName }: CatalogArtist) {
  if (!nativeName || !name) return false;
  let changed = false;
  for (const artist of artistsByMbidStmt.all(id.toLowerCase())) {
    const nextName = rename(artist.name, { name, nativeName });
    if (
      nextName === artist.name &&
      readRawLibraryMetadata(artist.metadata_json).nativeName === nativeName
    ) {
      continue;
    }
    const renamed = nextName !== artist.name;
    const named = nameArtistStmt.get(
      nextName,
      renamed ? sortName || name : artist.sort_name,
      nativeName,
      now(),
      artist.id,
    );
    if (renamed) {
      creditAlbumsStmt.run(nextName, artist.id, artist.name);
      creditTracksStmt.run(nextName, artist.name, id.toLowerCase(), artist.id);
    }
    if (named) indexScanResolvedArtist(named);
    syncLibrarySearchArtist(artist.id);
    changed = true;
  }
  return changed;
}

function listedRelease(metadata: Record<string, unknown>, group: NormalizedAlbum) {
  const trackList = v.safeParse(v.looseObject({ release: v.string() }), metadata.trackList);
  const id = trackList.success ? trackList.output.release : metadata.requestedRelease;
  return group.releases.find((release) => release.id === id);
}

function nameAlbumTracks(albumId: number, songs: Map<string, Translation>) {
  let changed = false;
  for (const track of albumTracksStmt.all(albumId)) {
    const names = songs.get(String(track.mbid).toLowerCase());
    if (!names) continue;
    const title = rename(track.title, names);
    if (
      title === track.title &&
      readRawLibraryMetadata(track.metadata_json).nativeTitle === names.nativeName
    ) {
      continue;
    }
    nameTrackStmt.run(title, names.nativeName, now(), track.id);
    syncLibrarySearchTrack(track.id);
    changed = true;
  }
  return changed;
}

function songTranslations(releases: NormalizedAlbum["releases"]) {
  const songs = new Map<string, Translation>();
  for (const track of releases.flatMap((release) => release.tracks)) {
    const [names] = translation(track);
    for (const id of names ? [track.recordingId, ...track.oldRecordingIds] : []) {
      const key = id.toLowerCase();
      if (names && !songs.has(key)) songs.set(key, names);
    }
  }
  return songs;
}

function nameAlbum(releaseGroupMbid: string, group: NormalizedAlbum) {
  let changed = false;
  for (const album of albumsByReleaseGroupStmt.all(releaseGroupMbid.toLowerCase())) {
    const metadata = readRawLibraryMetadata(album.metadata_json);
    const listed = listedRelease(metadata, group);
    const names = [...translation(listed), ...translation(group)];
    const matching =
      names.find(({ nativeName }) => isSameLibraryName(album.title, nativeName)) ?? names[0];
    const title = matching ? rename(album.title, matching) : album.title;
    if (matching && (title !== album.title || metadata.nativeTitle !== matching.nativeName)) {
      nameAlbumStmt.run(title, matching.nativeName, now(), album.id);
      syncLibrarySearchAlbum(album.id);
      for (const track of albumTracksStmt.all(album.id)) syncLibrarySearchTrack(track.id);
      changed = true;
    }
    const releases = listed ? [listed, ...group.releases] : group.releases;
    if (nameAlbumTracks(album.id, songTranslations(releases))) changed = true;
  }
  return changed;
}

function saveNames(write: () => boolean) {
  const changed = db.transaction(() => {
    const named = write();
    if (named) syncLibraryRollups(db);
    return named;
  })();
  if (changed) invalidateLibraryCache();
  return changed;
}

export const recordArtistNames = (artists: readonly CatalogArtist[]) =>
  saveNames(() => artists.map(nameArtist).includes(true));

export const recordAlbumNames = (releaseGroupMbid: string, group: NormalizedAlbum) =>
  saveNames(() =>
    [...group.artists.map(nameArtist), nameAlbum(releaseGroupMbid, group)].includes(true),
  );

// Music added from now on takes its names from the metadata it is listed
// with. This pass names the music a Library had before that, once.
const SYNC_KEY = "libraryCatalogNames";
const BATCH_SIZE = 100;
const progressSchema = v.object({
  albums: v.optional(v.string(), ""),
  artists: v.optional(v.string(), ""),
  done: v.optional(v.boolean(), false),
});

const nextAlbumsStmt = db
  .prepare<[string, number], string>(
    `SELECT DISTINCT lower(release_group_mbid) AS mbid FROM library_albums
     WHERE release_group_mbid IS NOT NULL AND lower(release_group_mbid) > ?
     ORDER BY mbid LIMIT ?`,
  )
  .pluck();
const nextArtistsStmt = db
  .prepare<[string, number], string>(
    `SELECT DISTINCT lower(mbid) AS mbid FROM library_artists
     WHERE mbid IS NOT NULL AND lower(mbid) > ?
     ORDER BY mbid LIMIT ?`,
  )
  .pluck();

const readProgress = () =>
  getJSONSetting(SYNC_KEY, progressSchema) ?? { albums: "", artists: "", done: false };

async function nameTranslatedAlbums(albums: readonly string[], signal?: AbortSignal) {
  let changed = false;
  for (const mbid of albums) {
    signal?.throwIfAborted();
    try {
      const group = await getAlbumByMbid(mbid, { signal, forceRefresh: true });
      if (recordAlbumNames(mbid, group)) changed = true;
    } catch (error) {
      if (!isMetadataNotFoundError(error)) throw error;
    }
  }
  return changed;
}

async function nameNextBatch(
  progress: ReturnType<typeof readProgress>,
  signal: AbortSignal | undefined,
) {
  const albums = nextAlbumsStmt.all(progress.albums, BATCH_SIZE);
  const artists = albums.length ? [] : nextArtistsStmt.all(progress.artists, BATCH_SIZE);
  if (!albums.length && !artists.length) return { ...progress, done: true };
  const found = await lookupCatalogNames(
    { albums, artists: artists.filter((mbid) => !PLACEHOLDER_ARTIST_MBIDS.has(mbid)) },
    { signal },
  );
  const albumsChanged = await nameTranslatedAlbums(found.albums, signal);
  if (recordArtistNames(found.artists) || albumsChanged) {
    websocketService.broadcast("library", { type: "library_names_updated" });
  }
  return {
    albums: albums.at(-1) ?? progress.albums,
    artists: artists.at(-1) ?? progress.artists,
    done: false,
  };
}

export async function syncLibraryCatalogNames({ signal }: { signal?: AbortSignal } = {}) {
  const progress = readProgress();
  if (progress.done) return { remaining: false };
  try {
    const next = await nameNextBatch(progress, signal);
    setJSONSetting(SYNC_KEY, next);
    return { remaining: !next.done };
  } catch (error) {
    signal?.throwIfAborted();
    if (!isMetadataNotFoundError(error)) {
      logger.info("library", "Paused adding original names; metadata provider unavailable", {
        reason: safeLogDiagnostic(error),
      });
    }
    return { remaining: false };
  }
}

export async function scheduleLibraryNameSync({ delayMs = 2000 } = {}) {
  if (readProgress().done || !nextAlbumsStmt.get("", 1)) return false;
  const { enqueueSystemTask } = await import("./jobs/systemTasks.ts");
  enqueueSystemTask(
    { kind: "library-name-sync" },
    { dedupeKey: "library-name-sync", delayMs, priority: -5 },
  );
  return true;
}
