import { createHash } from "node:crypto";
import { db } from "../../config/db-sqlite.ts";
import { syncLibraryRollups } from "../../config/library-rollups.ts";
import { syncAlbumGenreIndex } from "../../config/library-genre-index.ts";
import { artistMbidsFromTag, isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { inOtherScript, isSilenceTrack, isUnknownTitle } from "../trackMatching/titleText.ts";
import { MATCH_POLICY } from "../trackMatching/nativeMatcher.ts";
import { isSameSongAtPlace } from "../trackMatching/songIdentity.ts";
import { syncLibrarySearchAlbum } from "../librarySearchIndex.ts";
import { albumIsMonitored } from "../albumOwnership.ts";
import type {
  LibraryAlbumsRow,
  LibraryAlbumTracksRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
} from "../../db/rows.ts";
import type {
  NormalizedAlbum,
  NormalizedRelease,
  NormalizedTrack,
} from "../providers/metadataMappers.ts";
import {
  buildFallbackIdentityKey,
  buildIdentityKey,
  invalidateLibraryCache,
  isSameSong,
  libraryNameKey,
  normalizeText,
  now,
  resolveManualIdentityKey,
  songKey,
} from "./core.ts";
import {
  albumTracksStmt,
  linkLibraryAlbumTrack,
  listedIsrc,
  matchLibraryAlbumTrack,
  rekeyLibraryAlbum,
  syncLibrarySearchAlbumAndTracks,
  unlinkFilelessAlbumTrack,
  upsertLibraryTrack,
  type LibraryAlbumTrack,
} from "./entities.ts";

// A song an album's track list names stays on the album without files.
export const TRACK_IS_LISTED = `(json_valid(album.metadata_json) AND EXISTS (
  SELECT 1 FROM json_each(album.metadata_json, '$.trackList.recordings') WHERE value = track.mbid
))`;

const EDITION_LOCKED_CONDITION = `(json_valid(album.metadata_json)
  AND (COALESCE(json_extract(album.metadata_json, '$.trackListComplete'), 0) = 1
    OR json_extract(album.metadata_json, '$.requestedRelease') IS NOT NULL))`;

const releaseTaggedAlbumStmt = db.prepare<[number], { 1: number }>(
  `SELECT 1 FROM library_album_tracks AS link
   JOIN library_media_files AS media ON media.track_id = link.track_id
     AND (media.album_id = link.album_id OR media.album_id IS NULL)
   WHERE link.album_id = ? AND media.available = 1 AND media.release_tagged = 1
   LIMIT 1`,
);
const filelessAlbumTracksStmt = db
  .prepare<[number], number>(
    `SELECT link.track_id FROM library_album_tracks AS link
     WHERE link.album_id = ? AND NOT EXISTS (
       SELECT 1 FROM library_media_files AS media
       WHERE media.track_id = link.track_id AND (media.album_id = link.album_id OR media.album_id IS NULL)
     )`,
  )
  .pluck();

// The rules an album's track list was chosen by. An album listed by older
// rules lists again from the metadata already cached, so a change to them
// never asks the metadata provider about the whole Library.
export const LIBRARY_TRACK_LIST_RULE = 3;

// Albums with a MusicBrainz release group whose track list Aurral has not
// stored, or stored for other files or before they were retagged, with their
// artist and the songs of their files. A requested album already has the
// track list it was requested with. An album already listed by the current
// rules is looked at again only after its files or song links change, which
// the database records in library_albums_changed. A mark is cleared only if it
// is the one read here, so a change made in between by another process stays.
export function getLibraryAlbumsToList() {
  const changed = new Map(
    db
      .prepare<[], { albumId: number; version: number }>(
        "SELECT album_id AS albumId, version FROM library_albums_changed",
      )
      .all()
      .map(({ albumId, version }) => [albumId, version]),
  );
  const albums = db
    .prepare<
      [],
      Pick<LibraryAlbumsRow, "id" | "mbid"> & {
        releaseGroupMbid: string;
        artistMbid: string | null;
        listedFor: string | null;
        listedRule: number | null;
      }
    >(
      `SELECT album.id, album.mbid, album.release_group_mbid AS releaseGroupMbid, artist.mbid AS artistMbid,
       CASE WHEN json_valid(album.metadata_json) THEN json_extract(album.metadata_json, '$.trackList.for') END AS listedFor,
       CASE WHEN json_valid(album.metadata_json) THEN json_extract(album.metadata_json, '$.trackList.rule') END AS listedRule
     FROM library_albums AS album
     LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
     WHERE album.release_group_mbid IS NOT NULL
       AND NOT ${EDITION_LOCKED_CONDITION}
     ORDER BY album.id`,
    )
    .iterate();
  const albumFiles = db.prepare<
    [number],
    Pick<LibraryTracksRow, "mbid" | "title" | "metadata_json"> &
      Pick<LibraryMediaFilesRow, "path"> & { mtimeMs: number | null }
  >(
    `SELECT DISTINCT track.mbid, track.title, track.metadata_json, media.path, media.mtime_ms AS mtimeMs
     FROM library_album_tracks AS link
     JOIN library_tracks AS track ON track.id = link.track_id
     JOIN library_media_files AS media ON media.track_id = track.id
       AND (media.album_id = link.album_id OR media.album_id IS NULL)
     WHERE link.album_id = ?
     ORDER BY media.path`,
  );
  const pending = [];
  const current: [number, number][] = [];
  for (const { listedFor, listedRule, ...album } of albums) {
    if (listedFor !== null && listedRule === LIBRARY_TRACK_LIST_RULE && !changed.has(album.id)) {
      continue;
    }
    const songs = albumFiles.all(album.id);
    const basis = createHash("sha1")
      .update(JSON.stringify(songs.map((file) => [file.path, file.mtimeMs])))
      .digest("hex");
    const filesChanged = listedFor !== basis;
    const mark = changed.get(album.id);
    if (mark !== undefined && !filesChanged && listedRule === LIBRARY_TRACK_LIST_RULE) {
      current.push([album.id, mark]);
    }
    if (filesChanged || listedRule !== LIBRARY_TRACK_LIST_RULE) {
      pending.push({
        ...album,
        basis,
        filesChanged,
        files: songs.map(({ mbid, title, metadata_json }) => ({
          mbid,
          title,
          releaseTrackMbid: trackReleaseTrackMbidFromMetadata(metadata_json),
        })),
      });
    }
  }
  if (current.length > 0) {
    db.transaction(() => {
      const clear = db.prepare<[number, number]>(
        "DELETE FROM library_albums_changed WHERE album_id = ? AND version = ?",
      );
      for (const [albumId, version] of current) clear.run(albumId, version);
    })();
  }
  return pending;
}

// A lookup that found nothing waits until the album's artist, title, or songs
// change, or a full scan asks again.
export function getUntaggedLibraryAlbums({ retry = false }: { retry?: boolean } = {}) {
  const albums = db
    .prepare<
      [],
      Pick<LibraryAlbumsRow, "id" | "title"> & {
        releaseDate: string | null;
        artistName: string;
        artistMbid: string;
        lookedUpFor: string | null;
      }
    >(
      `SELECT album.id, album.title, album.release_date AS releaseDate,
       artist.name AS artistName, artist.mbid AS artistMbid,
       CASE WHEN json_valid(album.metadata_json) THEN json_extract(album.metadata_json, '$.releaseGroupLookup') END AS lookedUpFor
     FROM library_albums AS album
     JOIN library_artists AS artist ON artist.id = album.artist_id
     WHERE album.mbid IS NULL AND album.release_group_mbid IS NULL AND artist.mbid IS NOT NULL
       AND (NOT json_valid(album.metadata_json)
         OR json_extract(album.metadata_json, '$.releaseGroupSource') IS NOT 'manual')
     ORDER BY album.id`,
    )
    .all();
  const albumSongs = db.prepare<[number], Pick<LibraryTracksRow, "mbid" | "title">>(
    `SELECT DISTINCT track.mbid, track.title
     FROM library_album_tracks AS link
     JOIN library_tracks AS track ON track.id = link.track_id
     JOIN library_media_files AS media ON media.track_id = track.id
       AND media.album_id = link.album_id AND media.available = 1
     WHERE link.album_id = ?
     ORDER BY track.title, track.mbid`,
  );
  return albums.flatMap(({ lookedUpFor, ...album }) => {
    const files = albumSongs.all(album.id);
    const basis = createHash("sha1")
      .update(JSON.stringify([album.artistMbid, album.title, files]))
      .digest("hex");
    return files.length && (retry || lookedUpFor !== basis) ? [{ ...album, files, basis }] : [];
  });
}

export type UntaggedLibraryAlbum = ReturnType<typeof getUntaggedLibraryAlbums>[number];

const albumFileTagsStmt = db.prepare<[number], Pick<LibraryTracksRow, "metadata_json">>(
  `SELECT track.metadata_json FROM library_album_tracks AS link
   JOIN library_tracks AS track ON track.id = link.track_id
   WHERE link.album_id = ? AND EXISTS (
     SELECT 1 FROM library_media_files AS media
     WHERE media.track_id = track.id AND media.album_id = link.album_id AND media.available = 1
   )`,
);

export const getLibraryAlbumIsrcs = (albumId: number) =>
  albumFileTagsStmt.all(albumId).flatMap((track) => listedIsrc(track) ?? []);

export function noteLibraryAlbumLookup(albumId: number, basis: string) {
  db.prepare<[string, number]>(
    `UPDATE library_albums
     SET metadata_json = json_set(
       CASE WHEN NOT json_valid(metadata_json) THEN '{}' WHEN json_type(metadata_json) = 'object' THEN metadata_json ELSE '{}' END,
       '$.releaseGroupLookup', ?)
     WHERE id = ?`,
  ).run(basis, albumId);
}

// The album becomes the release group's, as if its files were tagged, and
// joins the Library's album of that release group when there is one.
export function assignLibraryAlbumReleaseGroup(albumId: number, releaseGroupMbid: string) {
  const key = buildIdentityKey("release-group", releaseGroupMbid);
  if (!key) return null;
  const id = db.transaction(() => {
    const kept = rekeyLibraryAlbum(albumId, key);
    if (kept != null) {
      db.prepare<[string, number]>(
        "UPDATE library_albums SET release_group_mbid = ? WHERE id = ? AND release_group_mbid IS NULL",
      ).run(releaseGroupMbid, kept);
      const updated = db
        .prepare<[number], LibraryAlbumsRow>("SELECT * FROM library_albums WHERE id = ?")
        .get(kept);
      if (updated) syncAlbumGenreIndex(db, updated);
      syncLibraryRollups(db);
    }
    return kept;
  })();
  if (id != null) invalidateLibraryCache();
  return id;
}

// A release group picked by hand stays the album's: the matcher leaves it,
// and scans keep the album's untagged files on it. Files tagged with a
// release keep theirs, so only retagging changes them.
export function setLibraryAlbumReleaseGroup(albumId: number, releaseGroupMbid: string | null) {
  const result = db.transaction(() => {
    const album = db
      .prepare<[number], LibraryAlbumsRow & { artist_key: string }>(
        `SELECT album.*, artist.identity_key AS artist_key FROM library_albums AS album
         JOIN library_artists AS artist ON artist.id = album.artist_id WHERE album.id = ?`,
      )
      .get(albumId);
    if (!album) return { error: "not_found" } as const;
    if (releaseTaggedAlbumStmt.get(album.id)) return { error: "tagged" } as const;
    const fallbackKey = buildFallbackIdentityKey("album", album.artist_key, album.title);
    const key = resolveManualIdentityKey(
      "library_albums",
      album.id,
      releaseGroupMbid,
      "release-group",
      fallbackKey,
    );
    if (album.release_group_mbid !== releaseGroupMbid) {
      for (const trackId of filelessAlbumTracksStmt.all(album.id)) {
        unlinkFilelessAlbumTrack(album.id, trackId);
      }
      db.prepare<[number]>(
        `UPDATE library_albums
         SET metadata_json = json_remove(metadata_json, '$.trackListComplete', '$.requestedRelease', '$.edition')
         WHERE id = ? AND json_valid(metadata_json) AND json_type(metadata_json) = 'object'`,
      ).run(album.id);
    }
    const kept = rekeyLibraryAlbum(album.id, key);
    if (kept == null) return { error: "not_found" } as const;
    db.prepare<[string | null, string | null, number, number]>(
      `UPDATE library_albums
       SET mbid = CASE WHEN release_group_mbid IS ? THEN mbid END,
         release_group_mbid = ?,
         metadata_json = json_remove(
           json_set(
             CASE WHEN NOT json_valid(metadata_json) THEN '{}' WHEN json_type(metadata_json) = 'object' THEN metadata_json ELSE '{}' END,
             '$.releaseGroupSource', 'manual'),
           '$.trackList', '$.releaseGroupLookup', '$.id', '$.foreignAlbumId'),
         updated_at = ?
       WHERE id = ?`,
    ).run(releaseGroupMbid, releaseGroupMbid, now(), kept);
    const keptAlbum = db
      .prepare<[number], LibraryAlbumsRow>("SELECT * FROM library_albums WHERE id = ?")
      .get(kept);
    if (!keptAlbum) return { error: "not_found" } as const;
    syncAlbumGenreIndex(db, keptAlbum);
    syncLibraryRollups(db);
    return { album: keptAlbum, merged: kept !== album.id };
  })();
  if (result.album) {
    syncLibrarySearchAlbum(result.album.id);
    invalidateLibraryCache();
  }
  return result;
}

export function findHandMatchedLibraryAlbum(albumId: number) {
  return db
    .prepare<[number], LibraryAlbumsRow>(
      `SELECT * FROM library_albums
       WHERE id = ? AND json_valid(metadata_json)
         AND json_extract(metadata_json, '$.releaseGroupSource') = 'manual'`,
    )
    .get(albumId);
}

type ReleaseTrack = Partial<
  Pick<
    NormalizedTrack,
    | "id"
    | "recordingId"
    | "oldRecordingIds"
    | "title"
    | "nativeTitle"
    | "artistId"
    | "credits"
    | "durationMs"
    | "mediumNumber"
    | "trackPosition"
    | "trackNumber"
  >
>;

const GUEST_CLAUSE =
  /(?:[([]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^)\]]+)[)\]]|\s(?:feat\.?|ft\.?|featuring)\s+((?:(?!\s+[-–—](?:\s|$)|[([]).)+))/giu;

export function creditNames(
  credits:
    | ReleaseTrack["credits"]
    | readonly (string | { name?: string | null })[]
    | null
    | undefined,
) {
  if (!Array.isArray(credits)) return [];
  const names: string[] = [];
  for (const credit of credits) {
    const name = normalizeText(typeof credit === "string" ? credit : credit.name);
    if (name && !isVariousArtistsCredit(name)) names.push(name);
  }
  return names;
}

function splitPerformerNames(source: string) {
  return source
    .split(
      /\s*(?:[,;]|&|\/|\band\b|\bfeaturing\b|\bfeat(?:\.|\b)|\bft(?:\.|\b)|\bwith\b|\bx\b|×)\s*/iu,
    )
    .map((part) => libraryNameKey(part).replace(/^the(?=\S)/u, ""))
    .filter((part) => Boolean(part) && !isVariousArtistsCredit(part));
}

function performerCredits(
  artistName: string | null | undefined,
  title: string | null | undefined,
  credits?: ReleaseTrack["credits"] | readonly (string | { name?: string | null })[] | null,
) {
  const leadSources: string[] = [];
  if (artistName && !isVariousArtistsCredit(artistName)) leadSources.push(artistName);
  leadSources.push(...creditNames(credits));
  const leadNames = [...new Set(leadSources.flatMap(splitPerformerNames))];
  const titleGuests: string[] = [];
  for (const match of String(title || "").matchAll(GUEST_CLAUSE)) {
    const guests = (match[1] ?? match[2] ?? "").trim();
    if (guests) titleGuests.push(...splitPerformerNames(guests));
  }
  const all = [...new Set([...leadNames, ...titleGuests])];
  const primary = all[0] ?? null;
  const guests = all.filter((name) => name !== primary);
  return { primary, guests, all };
}

export function trackDurationMsFromMetadata(metadataJson: string | null | undefined) {
  if (!metadataJson) return null;
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (!isRecord(parsed)) return null;
    const ms = Number(parsed.durationMs);
    if (Number.isFinite(ms) && ms > 0) return ms;
    const sec = Number(parsed.duration);
    if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
  } catch {}
  return null;
}

export function trackCreditsFromMetadata(metadataJson: string | null | undefined) {
  if (!metadataJson) return [];
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (!isRecord(parsed) || !Array.isArray(parsed.credits)) return [];
    return creditNames(
      parsed.credits.filter(
        (entry): entry is string | { name?: string | null } =>
          typeof entry === "string" || isRecord(entry),
      ),
    );
  } catch {}
  return [];
}

function trackReleaseTrackMbidFromMetadata(metadataJson: string | null | undefined) {
  if (!metadataJson) return null;
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (!isRecord(parsed) || !isRecord(parsed.tags)) return null;
    const raw: unknown = parsed.tags.mbReleaseTrackId;
    const first: unknown = Array.isArray(raw) ? raw[0] : raw;
    const id = typeof first === "string" ? first.trim().toLowerCase() : "";
    return id || null;
  } catch {}
  return null;
}

const releaseTrackTitles = (track: Pick<ReleaseTrack, "title" | "nativeTitle">) => [
  ...new Set([normalizeText(track.title), normalizeText(track.nativeTitle)].filter(Boolean)),
];

function parseMetadataObject(metadataJson: string | null | undefined): Record<string, unknown> {
  if (!metadataJson) return {};
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    return isRecord(parsed) ? { ...parsed } : {};
  } catch {
    return {};
  }
}

function mergeListedTrackMetadata(
  trackId: number,
  existingMetadataJson: string | null | undefined,
  {
    durationMs,
    credits,
    nativeTitle,
  }: { durationMs: number | null; credits: readonly string[]; nativeTitle?: string | null },
) {
  const current = parseMetadataObject(existingMetadataJson);
  let changed = false;
  if (durationMs && durationMs > 0 && current.durationMs !== durationMs) {
    current.durationMs = durationMs;
    changed = true;
  }
  if (credits.length > 0) {
    const existingCredits = trackCreditsFromMetadata(existingMetadataJson);
    if (
      existingCredits.length !== credits.length ||
      existingCredits.some((name, index) => name !== credits[index])
    ) {
      current.credits = [...credits];
      changed = true;
    }
  }
  if (nativeTitle && current.nativeTitle !== nativeTitle) {
    current.nativeTitle = nativeTitle;
    changed = true;
  }
  if (!changed) return false;
  db.prepare<[string, number, number]>(
    "UPDATE library_tracks SET metadata_json = ?, updated_at = ? WHERE id = ?",
  ).run(JSON.stringify(current), now(), trackId);
  return true;
}

function hasDurationConflict(
  leftMs: number | null | undefined,
  rightMs: number | null | undefined,
) {
  return (
    leftMs != null &&
    rightMs != null &&
    leftMs > 0 &&
    rightMs > 0 &&
    Math.abs(leftMs - rightMs) > MATCH_POLICY.maxDurationGapMs
  );
}

function matchesPerformer(
  name: string,
  ownPrimary: string | null,
  otherAll: readonly string[],
  otherPrimary: string | null,
) {
  return otherAll.some(
    (other) =>
      name === other ||
      (name === ownPrimary && other === otherPrimary && inOtherScript(name, other)),
  );
}

export function recordingPerformanceConflicts(
  left: {
    artistName?: string | null;
    credits?: ReleaseTrack["credits"] | readonly string[] | null;
    title?: string | null;
    durationMs?: number | null;
  },
  right: {
    artistName?: string | null;
    credits?: ReleaseTrack["credits"] | readonly string[] | null;
    title?: string | null;
    durationMs?: number | null;
  },
) {
  if (hasDurationConflict(left.durationMs, right.durationMs)) return true;
  const leftCredits = performerCredits(left.artistName, left.title, left.credits);
  const rightCredits = performerCredits(right.artistName, right.title, right.credits);
  if (!leftCredits.all.length || !rightCredits.all.length) return false;
  if (leftCredits.guests.length > 0 && rightCredits.guests.length > 0) {
    const leftGuestsInRight = leftCredits.guests.every((name) => rightCredits.all.includes(name));
    const rightGuestsInLeft = rightCredits.guests.every((name) => leftCredits.all.includes(name));
    if (!leftGuestsInRight && !rightGuestsInLeft) return true;
  }
  const leftInRight = leftCredits.all.every((name) =>
    matchesPerformer(name, leftCredits.primary, rightCredits.all, rightCredits.primary),
  );
  const rightInLeft = rightCredits.all.every((name) =>
    matchesPerformer(name, rightCredits.primary, leftCredits.all, leftCredits.primary),
  );
  return !leftInRight && !rightInLeft;
}

type AlbumRelease = Partial<Pick<NormalizedRelease, "id" | "title" | "tracks">>;

type ReleaseGroup = Partial<Pick<NormalizedAlbum, "artistId" | "artists" | "releases">>;

type LibraryAlbumFile = Pick<LibraryTracksRow, "mbid" | "title"> & {
  releaseTrackMbid?: string | null;
};

// A release's track stands for its recording and the ones MusicBrainz merged
// into it.
export const releaseRecordings = (track: ReleaseTrack) =>
  [track.recordingId || track.id, ...(track.oldRecordingIds || [])]
    .map(normalizeText)
    .filter(Boolean);

// A release group is an album's when it holds one of the album's files: by
// recording or title when it is the album artist's, and by recording and
// title when it is another artist's. A wrong guess tags files with a group
// that holds none of them, or with another artist's group and recordings of
// its other songs. An album without files lists the group it was asked for.
export function isLibraryAlbumReleaseGroup(
  { artistMbid = null, files = [] }: { artistMbid?: string | null; files?: LibraryAlbumFile[] },
  group: ReleaseGroup,
) {
  if (!files.length) return true;
  const own =
    !artistMbid ||
    [group.artistId, ...(group.artists || []).map((artist) => artist.id)].includes(artistMbid);
  const tracks = (group.releases || []).flatMap((release) => release.tracks);
  const holds = (file: LibraryAlbumFile, track: ReleaseTrack) => {
    const releaseTrackId = normalizeText(track.id).toLowerCase();
    const matchedByReleaseTrack = Boolean(
      file.releaseTrackMbid && releaseTrackId && file.releaseTrackMbid === releaseTrackId,
    );
    const recorded =
      matchedByReleaseTrack || Boolean(file.mbid && releaseRecordings(track).includes(file.mbid));
    if (own ? recorded : !recorded) return recorded;
    return releaseTrackTitles(track).some(
      (title) =>
        isSameSong(title, file.title) || isSameSongAtPlace({ title }, { title: file.title }),
    );
  };
  return files.some((file) => tracks.some((track) => holds(file, track)));
}

function compareRankTuples(left: readonly number[], right: readonly number[]) {
  for (let index = 0; index < left.length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// An album lists the edition its files come from: the standard one, unless
// another holds a file the standard does not. Then it is the one with the
// fewest missing tracks and files it leaves out, by recording and then by
// title, then the standard tracklist, then the release they are tagged with,
// then the standard pressing, then the shortest. So one bonus track from a
// deluxe edition leaves the rest of a standard album standard.
export function chooseLibraryAlbumRelease(
  { mbid = null, files = [] }: { mbid?: string | null; files?: LibraryAlbumFile[] },
  releases: AlbumRelease[] = [],
  standard: AlbumRelease | null = null,
) {
  const fileSongs = files.map((file) => songKey(file.title));
  const order = (release: AlbumRelease | null) =>
    release?.tracks?.map((track) => track.recordingId || songKey(track.title)).join("\n");
  const standardOrder = order(standard);
  const standardId = standard?.id ?? null;
  const listed = releases.flatMap((release) => {
    const tracks = release.tracks;
    if (!tracks?.length) return [];
    const recordings = new Set(tracks.flatMap(releaseRecordings));
    const releaseTrackIds = new Set(
      tracks.map((track) => normalizeText(track.id).toLowerCase()).filter(Boolean),
    );
    const songs = new Set(tracks.flatMap(releaseTrackTitles).map(songKey).filter(Boolean));
    const holds = files.map(
      (file, index) =>
        (file.releaseTrackMbid ? releaseTrackIds.has(file.releaseTrackMbid) : false) ||
        (file.mbid ? recordings.has(file.mbid) : songs.has(fileSongs[index] ?? "")),
    );
    const closeness = (held: number) => 2 * held - tracks.length;
    const rank = [
      closeness(holds.filter(Boolean).length),
      closeness(fileSongs.filter((song) => song && songs.has(song)).length),
      Number(order(release) === standardOrder),
      Number(release.id === mbid),
      Number(Boolean(standardId) && release.id === standardId),
      -tracks.length,
    ];
    return [{ release, holds, rank }];
  });
  const standardHolds = listed.find(({ release }) => release.id === standardId)?.holds;
  const candidates = standardHolds
    ? listed.filter(
        ({ release, holds }) =>
          release.id === standardId || holds.some((held, index) => held && !standardHolds[index]),
      )
    : listed;
  const best = candidates.reduce<(typeof listed)[number] | null>((current, candidate) => {
    if (!current) return candidate;
    return compareRankTuples(candidate.rank, current.rank) > 0 ? candidate : current;
  }, null);
  return best?.release || standard;
}

type PlannedReleaseTrack = {
  mbid: string;
  mbids: string[];
  releaseTrackId: string | null;
  title: string;
  alternateTitles: string[];
  titles: string[];
  discNumber: number;
  trackNumber: number;
  artistName: string | null;
  artistMbids: string[];
  credits: string[];
  durationMs: number | null;
};

const trackArtistTagInput = (track: ReleaseTrack) =>
  track.credits?.length ? track.credits.map((entry) => entry.mbid) : (track.artistId ?? null);

function normalizeReleaseTrack(
  track: ReleaseTrack,
  artistNameFor: (track: ReleaseTrack) => string | null,
): PlannedReleaseTrack | null {
  const mbid = normalizeText(track.recordingId || track.id);
  const title = normalizeText(track.title);
  if (!mbid || !title) return null;
  const titles = releaseTrackTitles(track);
  const rawDuration = Number(track.durationMs);
  return {
    mbid,
    mbids: releaseRecordings(track),
    releaseTrackId: normalizeText(track.id).toLowerCase() || null,
    title,
    alternateTitles: titles.slice(1),
    titles,
    discNumber: Number(track.mediumNumber) || 1,
    trackNumber: Number(track.trackPosition || track.trackNumber) || 0,
    artistName: artistNameFor(track),
    artistMbids: artistMbidsFromTag(trackArtistTagInput(track)),
    credits: creditNames(track.credits),
    durationMs: rawDuration > 0 ? rawDuration : null,
  };
}

function readPreviousTrackList(metadataJson: string | null) {
  if (!metadataJson) return null;
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (!isRecord(parsed) || !isRecord(parsed.trackList)) return null;
    return {
      release: typeof parsed.trackList.release === "string" ? parsed.trackList.release : null,
      rule: typeof parsed.trackList.rule === "number" ? parsed.trackList.rule : null,
    };
  } catch {
    return null;
  }
}

const isTrackAtPlace = (track: PlannedReleaseTrack) => (entry: LibraryAlbumTrack) =>
  entry.disc_number === track.discNumber && entry.track_number === track.trackNumber;

const isTrackRecorded =
  (track: { mbids: readonly (string | null)[] }) => (entry: LibraryAlbumTrack) =>
    track.mbids.includes(entry.mbid);

const isTrackReleaseTrack =
  (track: Pick<PlannedReleaseTrack, "releaseTrackId">) => (entry: LibraryAlbumTrack) =>
    Boolean(
      track.releaseTrackId &&
      trackReleaseTrackMbidFromMetadata(entry.metadata_json) === track.releaseTrackId,
    );

const isTrackIdentityMatch = (track: PlannedReleaseTrack) => (entry: LibraryAlbumTrack) =>
  isTrackRecorded(track)(entry) || isTrackReleaseTrack(track)(entry);

function isCompatibleTrackFile(
  track: PlannedReleaseTrack,
  entry: LibraryAlbumTrack,
  listedRow: LibraryAlbumTrack | undefined,
) {
  const listedCredits =
    track.credits.length > 0 ? track.credits : trackCreditsFromMetadata(listedRow?.metadata_json);
  const listedDurationMs =
    track.durationMs ?? trackDurationMsFromMetadata(listedRow?.metadata_json);
  const listedArtistName =
    track.artistName ||
    (listedRow?.artist_name && !isVariousArtistsCredit(listedRow.artist_name)
      ? listedRow.artist_name
      : null);
  return !recordingPerformanceConflicts(
    {
      artistName: entry.artist_name,
      credits: trackCreditsFromMetadata(entry.metadata_json),
      title: entry.title,
      durationMs: entry.file_duration_ms ?? trackDurationMsFromMetadata(entry.metadata_json),
    },
    {
      artistName: listedArtistName,
      credits: listedCredits,
      title: track.title,
      durationMs: listedDurationMs,
    },
  );
}

function matchReleaseTrackPlaces(
  tracks: PlannedReleaseTrack[],
  existingTracks: LibraryAlbumTrack[],
  isLegacyListing: boolean,
) {
  const unused = [...existingTracks];
  const take = (entry: LibraryAlbumTrack | null | undefined) =>
    entry && unused.splice(unused.indexOf(entry), 1)[0];
  const places: (LibraryAlbumTrack | null | undefined)[] = tracks.map(() => null);
  const fill = (find: (track: PlannedReleaseTrack) => LibraryAlbumTrack | null | undefined) => {
    for (const [index, track] of tracks.entries()) places[index] ||= take(find(track));
  };
  const listedRowFor = (track: PlannedReleaseTrack) =>
    unused.find((entry) => !entry.has_files && isTrackRecorded(track)(entry));
  const legacyTrackMissingEvidence = (track: PlannedReleaseTrack) => {
    if (!isLegacyListing) return false;
    const listedRow = listedRowFor(track);
    if (!listedRow) return false;
    return (track.durationMs ?? trackDurationMsFromMetadata(listedRow.metadata_json)) == null;
  };
  const deferredLegacyEvidence = tracks.some(legacyTrackMissingEvidence);
  const files = () => unused.filter((entry) => entry.has_files);
  const songCounts = new Map<string, number>();
  for (const track of tracks) {
    for (const key of new Set(track.titles.map(songKey).filter(Boolean))) {
      songCounts.set(key, (songCounts.get(key) ?? 0) + 1);
    }
  }

  fill((track) =>
    files().find((entry) => isTrackIdentityMatch(track)(entry) && isTrackAtPlace(track)(entry)),
  );
  fill((track) => files().find(isTrackIdentityMatch(track)));
  fill((track) =>
    legacyTrackMissingEvidence(track)
      ? null
      : matchLibraryAlbumTrack(
          files().filter(
            (entry) => entry.mbid && isCompatibleTrackFile(track, entry, listedRowFor(track)),
          ),
          track,
        ),
  );
  fill((track) => {
    if (legacyTrackMissingEvidence(track)) return null;
    const uniqueKeys = new Set(
      track.titles.map(songKey).filter((key) => key && songCounts.get(key) === 1),
    );
    if (!uniqueKeys.size) return null;
    const named = files().filter(
      (entry) =>
        entry.mbid &&
        uniqueKeys.has(songKey(entry.title)) &&
        isCompatibleTrackFile(track, entry, listedRowFor(track)),
    );
    return named.length === 1 ? named[0] : null;
  });
  fill((track) =>
    unused.find((entry) => isTrackRecorded(track)(entry) && isTrackAtPlace(track)(entry)),
  );
  fill((track) => unused.find(isTrackRecorded(track)));
  return { places, deferredLegacyEvidence };
}

type TrackPositionMove = {
  trackId: number;
  oldDisc: number;
  oldTrack: number;
  discNumber: number;
  trackNumber: number;
};

function shouldRetitlePlacedTrack(
  track: PlannedReleaseTrack,
  have: LibraryAlbumTrack,
  sameRecording: boolean,
  adopt: boolean,
) {
  if (adopt && sameRecording && !isUnknownTitle(track.title)) return track.title !== have.title;
  return !have.has_files && isUnknownTitle(have.title);
}

function syncPlacedTrackRow(
  album: LibraryAlbumsRow,
  track: PlannedReleaseTrack,
  have: LibraryAlbumTrack,
  sameRecording: boolean,
  adopt: boolean,
) {
  if (!have.identity_key) return false;
  const shouldRetitle = shouldRetitlePlacedTrack(track, have, sameRecording, adopt);
  const shouldCreditArtist = !have.artist_mbid && track.artistMbids.length > 0 && sameRecording;
  if (!shouldRetitle && !shouldCreditArtist) return false;
  const fallbackArtist = have.artist_name ? null : album.album_artist;
  upsertLibraryTrack({
    identityKey: have.identity_key,
    title: shouldRetitle ? track.title : have.title,
    artistName: shouldRetitle ? track.artistName || fallbackArtist : null,
    artistMbids: track.artistMbids.length ? track.artistMbids : null,
    syncSearch: false,
  });
  return true;
}

function reconcileExistingPlacedTrack(
  album: LibraryAlbumsRow,
  track: PlannedReleaseTrack,
  have: LibraryAlbumTrack,
  adopt: boolean,
  moves: TrackPositionMove[],
) {
  const sameRecording = isTrackIdentityMatch(track)(have);
  let updated = syncPlacedTrackRow(album, track, have, sameRecording, adopt);
  if (sameRecording && (track.durationMs || track.credits.length > 0 || track.alternateTitles[0])) {
    mergeListedTrackMetadata(have.id, have.metadata_json, {
      durationMs: track.durationMs,
      credits: track.credits,
      nativeTitle: track.alternateTitles[0] ?? null,
    });
  }
  if (adopt && (have.disc_number !== track.discNumber || have.track_number !== track.trackNumber)) {
    moves.push({
      trackId: have.id,
      oldDisc: have.disc_number,
      oldTrack: have.track_number,
      discNumber: track.discNumber,
      trackNumber: track.trackNumber,
    });
    updated = true;
  }
  return updated;
}

function upsertMissingListedTrack(
  album: LibraryAlbumsRow,
  track: PlannedReleaseTrack,
  monitored: boolean,
) {
  const key = buildIdentityKey("recording", track.mbid);
  const existing = db
    .prepare<[string | null], LibraryTracksRow>(
      "SELECT * FROM library_tracks WHERE identity_key = ?",
    )
    .get(key);
  const listedMetadata = {
    ...(track.durationMs && { durationMs: track.durationMs }),
    ...(track.credits.length > 0 && { credits: track.credits }),
    ...(track.alternateTitles[0] && { nativeTitle: track.alternateTitles[0] }),
  };
  if (existing) {
    if (track.durationMs || track.credits.length > 0 || track.alternateTitles[0]) {
      mergeListedTrackMetadata(existing.id, existing.metadata_json, {
        durationMs: track.durationMs,
        credits: track.credits,
        nativeTitle: track.alternateTitles[0] ?? null,
      });
    }
    return existing;
  }
  return upsertLibraryTrack({
    identityKey: key,
    mbid: track.mbid,
    title: track.title,
    artistName: track.artistName || album.album_artist,
    artistMbids: track.artistMbids.length ? track.artistMbids : null,
    monitored,
    ...(Object.keys(listedMetadata).length > 0 && { metadata: listedMetadata }),
  });
}

function applyAlbumTrackMoves(albumId: number, moves: TrackPositionMove[]) {
  if (moves.length === 0) return;
  const readLink = db.prepare<
    [number, number, number, number],
    Pick<LibraryAlbumTracksRow, "monitored" | "saved">
  >(
    `SELECT monitored, saved FROM library_album_tracks
       WHERE album_id = ? AND track_id = ? AND disc_number = ? AND track_number = ?`,
  );
  const removePos = db.prepare<[number, number, number, number]>(
    `DELETE FROM library_album_tracks
     WHERE album_id = ? AND track_id = ? AND disc_number = ? AND track_number = ?`,
  );
  const insertPos = db.prepare<[number, number, number, number, number, number, number]>(
    `INSERT OR IGNORE INTO library_album_tracks
     (album_id, track_id, disc_number, track_number, monitored, saved, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const timestamp = now();
  const preserved = moves.map((move) => ({
    move,
    link: readLink.get(albumId, move.trackId, move.oldDisc, move.oldTrack),
  }));
  for (const { move } of preserved) {
    removePos.run(albumId, move.trackId, move.oldDisc, move.oldTrack);
  }
  for (const { move, link } of preserved) {
    insertPos.run(
      albumId,
      move.trackId,
      move.discNumber,
      move.trackNumber,
      link?.monitored ?? 1,
      link?.saved ?? 0,
      timestamp,
    );
  }
}

function applyPlannedTrackList(
  album: LibraryAlbumsRow,
  tracks: PlannedReleaseTrack[],
  places: (LibraryAlbumTrack | null | undefined)[],
  adopt: boolean,
  monitored: boolean,
) {
  const recordings: string[] = [];
  const moves: TrackPositionMove[] = [];
  const inserts: { trackId: number; discNumber: number; trackNumber: number }[] = [];
  let tracksUpdated = false;
  for (const [index, track] of tracks.entries()) {
    const have = places[index];
    if (have || isSilenceTrack(track.title)) {
      if (have && reconcileExistingPlacedTrack(album, track, have, adopt, moves)) {
        tracksUpdated = true;
      }
      recordings.push(have?.mbid || track.mbid);
      continue;
    }
    const row = upsertMissingListedTrack(album, track, monitored);
    inserts.push({ trackId: row.id, discNumber: track.discNumber, trackNumber: track.trackNumber });
    recordings.push(track.mbid);
  }
  applyAlbumTrackMoves(album.id, moves);
  for (const entry of inserts) {
    linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: entry.trackId,
      discNumber: entry.discNumber,
      trackNumber: entry.trackNumber,
      monitored,
    });
  }
  return { recordings, tracksUpdated };
}

function saveAlbumTrackListMetadata(
  album: LibraryAlbumsRow,
  release: AlbumRelease | null,
  basis: string | null,
  rule: number,
  recordings: string[],
) {
  const title = album.identity_key.startsWith("release-group:")
    ? normalizeText(release?.title)
    : "";
  db.prepare<[string, string | null, number, number]>(
    `UPDATE library_albums
     SET metadata_json = json_set(
         CASE WHEN NOT json_valid(metadata_json) THEN '{}' WHEN json_type(metadata_json) = 'object' THEN metadata_json ELSE '{}' END,
         '$.trackList', json(?)),
       title = COALESCE(?, title),
       updated_at = ?
     WHERE id = ?`,
  ).run(
    JSON.stringify({ release: release?.id || null, for: basis, rule, recordings }),
    title || null,
    now(),
    album.id,
  );
  return Boolean(title) && title !== album.title;
}

// An album lists every place on its release. Each track it lists stands for
// one place, a file before a song listed earlier without one: the recording,
// or one MusicBrainz merged into it, at the same place, then elsewhere, then a
// tagged file by title and position, then the only tagged file left with the
// title of a song the release lists once. The rest are added as missing, and
// an untagged copy then folds into its track. Missing tracks download only
// once someone asks for them. A "[silence]" place is never missing, and an
// "[unknown]" track without a file takes the title the release lists now.
export function storeLibraryAlbumTrackList(
  albumId: number,
  {
    release,
    basis = null,
    artistNameFor = () => null,
    adopt = false,
  }: {
    release: AlbumRelease | null;
    basis?: string | null;
    artistNameFor?: (track: ReleaseTrack) => string | null;
    adopt?: boolean;
  },
) {
  const tracks = (Array.isArray(release?.tracks) ? release.tracks : []).flatMap((track) => {
    const normalized = normalizeReleaseTrack(track, artistNameFor);
    return normalized ? [normalized] : [];
  });
  const stored = db.transaction(() => {
    const album = db
      .prepare<[number], LibraryAlbumsRow & { monitored: number; edition_locked: number }>(
        `SELECT album.*, ${albumIsMonitored("album")} AS monitored, ${EDITION_LOCKED_CONDITION} AS edition_locked
         FROM library_albums AS album
         WHERE album.id = ?`,
      )
      .get(albumId);
    if (!album || (!adopt && album.edition_locked)) return false;
    const previousTrackList = readPreviousTrackList(album.metadata_json);
    const isLegacyListing =
      Boolean(previousTrackList?.release) &&
      (previousTrackList?.rule ?? 0) < LIBRARY_TRACK_LIST_RULE;
    const { places, deferredLegacyEvidence } = matchReleaseTrackPlaces(
      tracks,
      albumTracksStmt.all(album.id),
      isLegacyListing,
    );
    const { recordings, tracksUpdated } = applyPlannedTrackList(
      album,
      tracks,
      places,
      adopt,
      Boolean(album.monitored),
    );
    const rule = deferredLegacyEvidence ? (previousTrackList?.rule ?? 2) : LIBRARY_TRACK_LIST_RULE;
    const albumRetitled = saveAlbumTrackListMetadata(album, release, basis, rule, recordings);
    syncLibraryRollups(db);
    return { retitled: albumRetitled || tracksUpdated, albumId: album.id };
  })();
  if (stored && stored.retitled) syncLibrarySearchAlbumAndTracks(stored.albumId);
  if (stored) invalidateLibraryCache();
  return Boolean(stored);
}

// An edition someone chose stays the album's whatever its files are: the
// album lists that release, and a track only another edition listed leaves
// it unless it has a file.
export function chooseLibraryAlbumEdition(
  albumId: number,
  release: AlbumRelease & { id: string },
  edition: string,
  artistNameFor?: (track: ReleaseTrack) => string | null,
) {
  const chosen = db.transaction(() => {
    if (!storeLibraryAlbumTrackList(albumId, { release, artistNameFor, adopt: true })) return false;
    db.prepare<[string, string, number, number]>(
      `UPDATE library_albums
       SET metadata_json = json_set(metadata_json, '$.requestedRelease', ?, '$.edition', ?),
         updated_at = ?
       WHERE id = ?`,
    ).run(release.id, edition, now(), albumId);
    const unlisted = db
      .prepare<[number], { trackId: number }>(
        `SELECT link.track_id AS trackId
         FROM library_album_tracks AS link
         JOIN library_albums AS album ON album.id = link.album_id
         JOIN library_tracks AS track ON track.id = link.track_id
         WHERE link.album_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM library_media_files AS media
             WHERE media.track_id = link.track_id AND (media.album_id = link.album_id OR media.album_id IS NULL)
           )
           AND NOT ${TRACK_IS_LISTED}`,
      )
      .all(albumId);
    for (const { trackId } of unlisted) unlinkFilelessAlbumTrack(albumId, trackId);
    syncLibraryRollups(db);
    return true;
  })();
  if (chosen) invalidateLibraryCache();
  return chosen;
}
