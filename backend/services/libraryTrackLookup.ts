import { db } from "../config/db-sqlite.ts";
import { selectCanonicalFile } from "./canonicalFileSelector.ts";
import { albumMediaCondition } from "./libraryQuery/core.ts";
import { getCustomArtworkMap } from "./customArtworkService.ts";
import {
  getLibraryForTrackMatches,
  type LibraryAlbum,
  type LibraryArtist,
  type LibraryTrack,
} from "./libraryQueryService.ts";
import {
  normalizePlaylistTrack,
  tracksShareMembership,
  type PlaylistTrackInput,
} from "./playlists/playlistTracks.ts";
import {
  albumTrackArtist,
  artistMbidsFromTag,
  artistNames,
  isVariousArtistsCredit,
} from "../../lib/artistCredit.ts";
import { compareRecording, parseListingTitle } from "./trackMatching/nativeMatcher.ts";
import { coreAlbumTitle, isDifferentSeriesInstallment } from "./trackMatching/titleText.ts";

export type StarredAt = Map<string, string>;
export type Rating = { userRating?: number; averageRating: number };
export type Viewer = { starredAt?: StarredAt | null; ratings?: Map<string, Rating> | null };
export type LibraryInput = Viewer & {
  artists: LibraryArtist[];
  albums: LibraryAlbum[];
  tracks: LibraryTrack[];
};
export type IndexedLibrary = ReturnType<typeof indexFocusedLibrary>;

export const firstFile = (
  track: LibraryTrack | null | undefined,
  albumId: number | null = null,
  managed = false,
) => selectCanonicalFile(track?.files, albumId, managed);

export const year = (value: string | null | undefined) => {
  const match = /^(\d{4})/.exec(String(value || ""));
  return match ? Number(match[1]) : null;
};

export const findAlbumForTrack = (
  library: IndexedLibrary,
  track: LibraryTrack | null | undefined,
) => {
  const albumId = track?.albums?.[0]?.albumId;
  return (albumId === undefined ? undefined : library.albumsById.get(albumId)) || null;
};

export const findArtistForAlbum = (
  library: IndexedLibrary,
  album: LibraryAlbum | null | undefined,
) => (album ? library.artistsById.get(album.artistId) : undefined) || null;

export type LibraryArtistRef = {
  id: number;
  identityKey: string;
  name: string;
  mbid: string | null;
  openable: boolean;
};

const readField = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

const EXPLICIT_CREDIT_JOINER_SOURCE = "\\s*(?:;|\\s+(?:feat\\.?|ft\\.?|featuring|with)\\s+)\\s*";
const ALL_CREDIT_JOINER_SOURCE =
  "\\s*(?:,|;|\\s+&\\s+|\\s+and\\s+|\\s+(?:feat\\.?|ft\\.?|featuring|with|x|×)\\s+)\\s*";
const EXPLICIT_CREDIT_JOINER = new RegExp(EXPLICIT_CREDIT_JOINER_SOURCE, "iu");
const ALL_CREDIT_JOINER = new RegExp(ALL_CREDIT_JOINER_SOURCE, "iu");
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const protectKnownArtistNames = (value: string, knownNames: readonly string[]) => {
  const uniqueKnown = [...new Set(knownNames.map((name) => name.trim()).filter(Boolean))].sort(
    (left, right) => right.length - left.length,
  );
  const placeholders: string[] = [];
  let text = value;
  for (const name of uniqueKnown) {
    const pattern = new RegExp(
      `(^|${ALL_CREDIT_JOINER_SOURCE})(${escapeRegExp(name)})(?=$|${ALL_CREDIT_JOINER_SOURCE})`,
      "giu",
    );
    text = text.replace(pattern, (_match, prefix: string, matched: string) => {
      const token = `\uE000${placeholders.length}\uE001`;
      placeholders.push(matched);
      return `${prefix}${token}`;
    });
  }
  const restore = (segment: string) =>
    segment.replace(/\uE000(\d+)\uE001/gu, (_, index: string) => placeholders[Number(index)] ?? "");
  return { text, restore };
};

export const splitCreditNameForMbidCount = (
  artistName: string | null | undefined,
  count: number,
  knownNames: readonly string[] = [],
) => {
  const value = String(artistName ?? "").trim();
  if (!value || count < 2) return [];
  const { text, restore } = protectKnownArtistNames(value, knownNames);
  for (const pattern of [EXPLICIT_CREDIT_JOINER, ALL_CREDIT_JOINER]) {
    const parts = text
      .split(pattern)
      .map((part) => restore(part).trim())
      .filter((part) => Boolean(part) && !isVariousArtistsCredit(part));
    if (parts.length === count) return parts;
  }
  return [];
};

export const trackCreditedArtistNames = (track: Pick<LibraryTrack, "metadata">) => {
  const tags = readField(track.metadata, "tags");
  for (const raw of [readField(tags, "artists"), readField(tags, "artist")]) {
    const names = artistNames(raw).filter((name) => !isVariousArtistsCredit(name));
    if (names.length > 1) return names;
  }
  const rawCredits = readField(track.metadata, "credits");
  if (Array.isArray(rawCredits)) {
    const names = artistNames(
      rawCredits.map((entry) => (typeof entry === "string" ? entry : readField(entry, "name"))),
    ).filter((name) => !isVariousArtistsCredit(name));
    if (names.length > 1) return names;
  }
  return [];
};

export const asciiLower = (value: string) => value.replace(/[A-Z]/gu, (ch) => ch.toLowerCase());

export const albumTagCredits = (album: Pick<LibraryAlbum, "metadata"> | null | undefined) => {
  const tags = readField(album?.metadata, "tags");
  const mbids = artistMbidsFromTag(readField(tags, "mbAlbumArtistId"));
  if (mbids.length < 2) return { names: [] as string[], mbids: [] as string[] };
  for (const raw of [readField(tags, "albumArtists"), readField(tags, "albumArtist")]) {
    const names = artistNames(raw).filter((name) => !isVariousArtistsCredit(name));
    if (names.length === mbids.length) return { names, mbids };
  }
  return { names: [] as string[], mbids: [] as string[] };
};

const trackArtistMbids = (track: Pick<LibraryTrack, "artistMbid" | "artistMbids">) =>
  track.artistMbids?.length ? track.artistMbids : track.artistMbid ? [track.artistMbid] : [];

const isMultiArtistTrack = (track: Pick<LibraryTrack, "artistMbid" | "artistMbids" | "metadata">) =>
  trackCreditedArtistNames(track).length > 1 || trackArtistMbids(track).length > 1;

const openableArtistSql = `EXISTS (
  SELECT 1
  FROM library_albums AS album
  JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
  JOIN library_media_files AS media
    ON media.track_id = album_track.track_id
    AND ${albumMediaCondition("media", "album_track")}
  WHERE album.artist_id = artist.id AND media.available = 1
) OR (
  artist.mbid IS NOT NULL AND EXISTS (
    SELECT 1
    FROM library_album_credits AS credit
    JOIN library_album_tracks AS album_track ON album_track.album_id = credit.album_id
    JOIN library_media_files AS media
      ON media.track_id = album_track.track_id
      AND ${albumMediaCondition("media", "album_track")}
    WHERE credit.artist_mbid = artist.mbid AND media.available = 1
  )
)`;

const artistIdentitiesByIdsStmt = db.prepare<[string], { id: number; identity_key: string }>(
  "SELECT id, identity_key FROM library_artists WHERE id IN (SELECT value FROM json_each(?))",
);

const artistsByMbidsStmt = db.prepare<
  [string],
  { id: number; identity_key: string; name: string; mbid: string | null; openable: number }
>(
  `SELECT artist.id, artist.identity_key, artist.name, artist.mbid, (${openableArtistSql}) AS openable
   FROM library_artists AS artist
   WHERE artist.mbid IN (SELECT value FROM json_each(?))
   ORDER BY artist.id`,
);

const artistsByNamesStmt = db.prepare<
  [string],
  { id: number; identity_key: string; name: string; mbid: string | null }
>(
  `SELECT DISTINCT artist.id, artist.identity_key, artist.name, artist.mbid
   FROM json_each(?) AS wanted
   JOIN library_artists AS artist ON artist.name = wanted.value COLLATE NOCASE
   WHERE ${openableArtistSql}
   ORDER BY artist.id`,
);

const creditedAlbumArtistMbidsStmt = db.prepare<[string], { artist_mbid: string }>(
  `SELECT DISTINCT credit.artist_mbid
   FROM library_album_credits AS credit
   WHERE credit.artist_mbid IN (SELECT value FROM json_each(?))
     AND EXISTS (
       SELECT 1
       FROM library_album_tracks AS album_track
       JOIN library_media_files AS media
         ON media.track_id = album_track.track_id
         AND ${albumMediaCondition("media", "album_track")}
       WHERE album_track.album_id = credit.album_id AND media.available = 1
     )`,
);

export const indexFocusedLibrary = (library: LibraryInput, viewer: Viewer = library) => {
  const artistIdentityById = new Map<number, string>();
  const artistByMbid = new Map<string, LibraryArtistRef>();
  const artistByName = new Map<string, LibraryArtistRef>();
  const albumsById = new Map(library.albums.map((album) => [album.id, album]));
  const creditedAlbumArtistMbids = new Set<string>(
    library.albums.flatMap((album) => (album.available ? (album.creditedArtistMbids ?? []) : [])),
  );
  const rememberArtist = (artist: LibraryArtistRef) => {
    artistIdentityById.set(artist.id, artist.identityKey);
    if (artist.mbid) {
      const existingByMbid = artistByMbid.get(artist.mbid);
      if (!existingByMbid || (!existingByMbid.openable && artist.openable)) {
        artistByMbid.set(artist.mbid, artist);
      }
    }
    if (!artist.openable) return;
    const nameKey = asciiLower(artist.name);
    const existing = artistByName.get(nameKey);
    if (!existing || artist.id < existing.id) artistByName.set(nameKey, artist);
  };
  for (const artist of library.artists) {
    rememberArtist({
      id: artist.id,
      identityKey: artist.identityKey,
      name: artist.name,
      mbid: artist.mbid,
      openable: artist.available,
    });
  }

  const missingPerformerIds = [
    ...new Set(
      library.tracks
        .map((track) => track.libraryArtistId)
        .filter((id): id is number => id != null && !artistIdentityById.has(id)),
    ),
  ];
  if (missingPerformerIds.length) {
    for (const row of artistIdentitiesByIdsStmt.all(JSON.stringify(missingPerformerIds))) {
      artistIdentityById.set(row.id, row.identity_key);
    }
  }

  const multiArtistTracks = library.tracks.filter(isMultiArtistTrack);
  if (multiArtistTracks.length) {
    const missingArtistMbids = [
      ...new Set(
        multiArtistTracks.flatMap((track) => {
          const trackMbids = trackArtistMbids(track);
          const creditNames = trackCreditedArtistNames(track);
          const albumMbids =
            creditNames.length > 1 && trackMbids.length < creditNames.length
              ? track.albums.flatMap(({ albumId }) => {
                  const album = albumsById.get(albumId);
                  return [...albumTagCredits(album).mbids, ...(album?.creditedArtistMbids ?? [])];
                })
              : [];
          return [...trackMbids, ...albumMbids].filter((mbid) => !artistByMbid.has(mbid));
        }),
      ),
    ];
    if (missingArtistMbids.length) {
      for (const row of artistsByMbidsStmt.all(JSON.stringify(missingArtistMbids))) {
        rememberArtist({
          id: row.id,
          identityKey: row.identity_key,
          name: row.name,
          mbid: row.mbid,
          openable: Boolean(row.openable),
        });
      }
      const uncreditedMissingMbids = missingArtistMbids.filter(
        (mbid) => !artistByMbid.get(mbid)?.openable && !creditedAlbumArtistMbids.has(mbid),
      );
      if (uncreditedMissingMbids.length) {
        for (const row of creditedAlbumArtistMbidsStmt.all(
          JSON.stringify(uncreditedMissingMbids),
        )) {
          creditedAlbumArtistMbids.add(row.artist_mbid);
        }
      }
    }

    const missingCreditNames = [
      ...new Set(
        multiArtistTracks.flatMap((track) => {
          const structured = trackCreditedArtistNames(track);
          const mbids = trackArtistMbids(track);
          const knownNames = mbids
            .map((mbid) => artistByMbid.get(mbid)?.name)
            .filter((name): name is string => Boolean(name));
          const names =
            structured.length > 1
              ? structured
              : mbids.length > 1 && mbids.some((mbid) => !artistByMbid.has(mbid))
                ? splitCreditNameForMbidCount(track.artistName, mbids.length, knownNames)
                : [];
          return names.filter((name) => !artistByName.has(asciiLower(name)));
        }),
      ),
    ];
    if (missingCreditNames.length) {
      for (const row of artistsByNamesStmt.all(JSON.stringify(missingCreditNames))) {
        rememberArtist({
          id: row.id,
          identityKey: row.identity_key,
          name: row.name,
          mbid: row.mbid,
          openable: true,
        });
      }
    }
  }

  return {
    ...library,
    starredAt: viewer.starredAt,
    ratings: viewer.ratings,
    customAlbumArtwork: getCustomArtworkMap(
      "album",
      library.albums.map((album) => album.id),
    ),
    customTrackArtwork: getCustomArtworkMap(
      "track",
      library.tracks.map((track) => track.id),
    ),
    artistsById: new Map(library.artists.map((artist) => [artist.id, artist])),
    artistIdentityById,
    artistByMbid,
    artistByName,
    creditedAlbumArtistMbids,
    albumsById,
    tracksById: new Map(library.tracks.map((track) => [track.id, track])),
    artistsByIdentity: new Map(library.artists.map((artist) => [artist.identityKey, artist])),
    albumsByIdentity: new Map(library.albums.map((album) => [album.identityKey, album])),
    tracksByIdentity: new Map(library.tracks.map((track) => [track.identityKey, track])),
  };
};

const isSameTrack = (
  left: PlaylistTrackInput | null | undefined,
  right: PlaylistTrackInput | null | undefined,
) => tracksShareMembership(left, right);

export const trackFromLibrary = (
  library: IndexedLibrary,
  track: LibraryTrack | null | undefined,
  album: LibraryAlbum | null = findAlbumForTrack(library, track),
) => {
  const owner = findArtistForAlbum(library, album);
  return normalizePlaylistTrack({
    artistName: albumTrackArtist(owner?.name, owner?.mbid, track?.artistName),
    trackName: track?.title,
    albumName: album?.title,
    artistMbid:
      track?.artistMbid || (isVariousArtistsCredit(owner?.name, owner?.mbid) ? null : owner?.mbid),
    albumMbid: album?.releaseGroupMbid || album?.mbid,
    trackMbid: track?.mbid,
    releaseYear: year(album?.releaseDate),
    durationMs: firstFile(track, album?.id, album?.managed)?.durationMs,
    trackNumber: track?.albums.find((entry) => entry.albumId === album?.id)?.trackNumber,
  });
};

const matchesLibraryTrack = (
  track: PlaylistTrackInput,
  library: IndexedLibrary,
  entry: LibraryTrack,
  album: LibraryAlbum | null = findAlbumForTrack(library, entry),
) => {
  const libraryTrack = trackFromLibrary(library, entry, album);
  if (!libraryTrack) return false;
  return (
    isSameTrack(track, libraryTrack) ||
    (Boolean(entry.artistName) &&
      isSameTrack(track, { ...libraryTrack, artistName: entry.artistName }))
  );
};

// A playlist track saves its metadata when added, but the file it links to may be retagged since.
const libraryTagsByPathStmt = db.prepare<
  [string],
  {
    path: string;
    title: string;
    track_artist: string | null;
    track_artist_mbid: string | null;
    track_artist_mbids_json: string | null;
    album_title: string;
    album_artist: string;
    album_artist_mbid: string | null;
  }
>(`
  SELECT media.path, track.title, track.artist_name AS track_artist,
         track.artist_mbid AS track_artist_mbid,
         track.artist_mbids_json AS track_artist_mbids_json,
         album.title AS album_title,
         artist.name AS album_artist, artist.mbid AS album_artist_mbid
  FROM json_each(?) AS wanted
  CROSS JOIN library_media_files AS media
  JOIN library_tracks AS track ON track.id = media.track_id
  JOIN library_album_tracks AS album_track
    ON album_track.track_id = track.id
    AND ${albumMediaCondition("media", "album_track")}
  JOIN library_albums AS album ON album.id = album_track.album_id
  JOIN library_artists AS artist ON artist.id = album.artist_id
  WHERE media.source IN ('aurral', 'readonly') AND media.path = wanted.value
    AND media.available = 1
  ORDER BY media.album_id IS NULL, album.id
`);

function parseStoredArtistMbids(raw: string | null) {
  if (!raw) return undefined;
  try {
    const parsed = artistMbidsFromTag(JSON.parse(raw));
    return parsed.length ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function libraryTagsByPath(paths: (string | null | undefined)[]) {
  const wanted = [...new Set(paths.filter((value): value is string => Boolean(value)))];
  const tags = new Map<
    string,
    {
      trackName: string;
      artistName: string;
      albumName: string;
      artistMbid?: string | null;
      artistMbids?: string[];
    }
  >();
  if (!wanted.length) return tags;
  for (const row of libraryTagsByPathStmt.all(JSON.stringify(wanted))) {
    if (tags.has(row.path)) continue;
    const trackArtist = row.track_artist?.trim() || "";
    const creditedToAlbumArtist =
      !trackArtist || trackArtist.toLowerCase() === row.album_artist.toLowerCase();
    const artistMbids = parseStoredArtistMbids(row.track_artist_mbids_json);
    const artistMbid =
      row.track_artist_mbid ??
      (isVariousArtistsCredit(row.album_artist, row.album_artist_mbid)
        ? null
        : creditedToAlbumArtist && row.album_artist_mbid
          ? row.album_artist_mbid
          : undefined);
    tags.set(row.path, {
      trackName: row.title,
      artistName: trackArtist || row.album_artist,
      albumName: row.album_title,
      ...(artistMbid !== undefined && { artistMbid }),
      ...(artistMbids?.length && { artistMbids }),
    });
  }
  return tags;
}

const normalizedAlbum = (value: string | null | undefined) => {
  const raw = String(value || "").trim();
  return raw
    ? coreAlbumTitle(raw)
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
    : "";
};

const albumMatchRank = (
  album: LibraryAlbum | null,
  track: NonNullable<ReturnType<typeof normalizePlaylistTrack>>,
) => {
  if (!album) return 0;
  const albumMbids = [album.releaseGroupMbid, album.mbid].filter(Boolean);
  if (track.albumMbid) {
    if (albumMbids.some((mbid) => mbid === track.albumMbid)) return 2;
    if (albumMbids.length > 0) return 0;
  }
  const wantedAlbum = normalizedAlbum(track.albumName);
  if (wantedAlbum && normalizedAlbum(album.title) === wantedAlbum) return 1;
  return 0;
};

const albumsConflict = (
  album: LibraryAlbum | null,
  track: NonNullable<ReturnType<typeof normalizePlaylistTrack>>,
) => {
  if (!album) return false;
  if (albumMatchRank(album, track) > 0) return false;
  const albumMbids = [album.releaseGroupMbid, album.mbid].filter(Boolean);
  if (track.albumMbid && albumMbids.length > 0) return true;
  const wantedAlbum = normalizedAlbum(track.albumName);
  const candidateAlbum = normalizedAlbum(album.title);
  return Boolean(wantedAlbum && candidateAlbum && wantedAlbum !== candidateAlbum);
};

// Resolve playlist track descriptors to available library tracks. All descriptors of a batch are
// looked up in one library query (by file path, recording MBID and title), then matched in memory
// with the same rule the playlist code uses, so a 1000-entry playlist costs a couple of statements.
// A descriptor's own file wins even when its tags changed since it was saved.
export function resolveLibraryTracks(
  descriptors: ((PlaylistTrackInput & { filePath?: string | null }) | null | undefined)[],
) {
  const items = (Array.isArray(descriptors) ? descriptors : []).map((entry) =>
    normalizePlaylistTrack(entry),
  );
  const present = items.filter((track): track is NonNullable<typeof track> => Boolean(track));
  if (!present.length) return items.map(() => null);
  const library = indexFocusedLibrary(
    getLibraryForTrackMatches({
      source: "all",
      availableOnly: true,
      mbids: present.map((track) => track.trackMbid),
      titles: present.map((track) => track.trackName),
      paths: descriptors.map((entry, index) => (items[index] ? entry?.filePath : null)),
    }),
  );
  const byTitle = new Map<string, LibraryTrack[]>();
  const byMbid = new Map<string, LibraryTrack[]>();
  const byPath = new Map<string, LibraryTrack>();
  for (const track of library.tracks) {
    const title = String(track.title || "")
      .trim()
      .toLowerCase();
    if (!byTitle.has(title)) byTitle.set(title, []);
    byTitle.get(title)!.push(track);
    if (track.mbid) {
      const mbidKey = track.mbid.toLowerCase();
      if (!byMbid.has(mbidKey)) byMbid.set(mbidKey, []);
      byMbid.get(mbidKey)!.push(track);
    }
    for (const file of track.files ?? []) {
      if (
        file.available &&
        file.path &&
        file.source !== "flow" &&
        file.source !== "friend" &&
        !byPath.has(file.path)
      )
        byPath.set(file.path, track);
    }
  }
  const pickBestPlacement = <T extends { album: LibraryAlbum | null }>(
    placements: T[],
    track: NonNullable<ReturnType<typeof normalizePlaylistTrack>>,
  ) => {
    let best: T | null = null;
    let bestRank = -1;
    for (const placement of placements) {
      const rank = albumMatchRank(placement.album, track);
      if (rank > bestRank) {
        best = placement;
        bestRank = rank;
      }
    }
    return best;
  };
  const resolveByPath = (entry: LibraryTrack, filePath: string) => {
    const file = (entry.files ?? []).find(
      (candidate) =>
        candidate.available &&
        candidate.path === filePath &&
        candidate.source !== "flow" &&
        candidate.source !== "friend",
    );
    if (!file) return null;
    const album =
      (file.albumId != null ? library.albumsById.get(file.albumId) : null) ??
      findAlbumForTrack(library, entry);
    return { entry, album, file };
  };
  const playablePlacements = (entry: LibraryTrack) => {
    const placements: {
      entry: LibraryTrack;
      album: LibraryAlbum | null;
      file: NonNullable<ReturnType<typeof firstFile>>;
    }[] = [];
    const seenAlbumIds = new Set<number>();
    for (const link of entry.albums ?? []) {
      if (seenAlbumIds.has(link.albumId)) continue;
      seenAlbumIds.add(link.albumId);
      const album = library.albumsById.get(link.albumId) ?? null;
      const file = firstFile(entry, album?.id ?? null, album?.managed ?? false);
      if (file?.available && file.path) placements.push({ entry, album, file });
    }
    if (placements.length === 0) {
      const album = findAlbumForTrack(library, entry);
      const file = firstFile(entry, album?.id ?? null, album?.managed ?? false);
      if (file?.available && file.path) placements.push({ entry, album, file });
    }
    return placements;
  };
  return items.map((track, index) => {
    if (!track) return null;
    const filePath = descriptors[index]?.filePath;
    const byFile = filePath ? byPath.get(filePath) : null;
    const direct = byFile && filePath ? resolveByPath(byFile, filePath) : null;
    if (direct) {
      return {
        file: direct.file,
        library,
        track: direct.entry,
        albumName: direct.album?.title,
      };
    }
    // A shared recording MBID identifies the track even when the titles differ (remaster, typo).
    const idPlacements = (
      track.trackMbid ? byMbid.get(track.trackMbid.toLowerCase()) || [] : []
    ).flatMap(playablePlacements);
    if (idPlacements.length > 0) {
      const chosen = pickBestPlacement(idPlacements, track)!;
      return {
        file: chosen.file,
        library,
        track: chosen.entry,
        albumName: chosen.album?.title,
      };
    }
    const candidates = byTitle.get(track.trackName.toLowerCase()) || [];
    const matchingPlacements = candidates.flatMap((entry) =>
      playablePlacements(entry).filter(
        ({ album }) =>
          matchesLibraryTrack(track, library, entry, album) &&
          !(
            track.trackMbid &&
            entry.mbid &&
            track.trackMbid.toLowerCase() !== entry.mbid.toLowerCase()
          ) &&
          !albumsConflict(album, track),
      ),
    );
    const chosen = pickBestPlacement(matchingPlacements, track);
    if (!chosen) return null;
    return {
      file: chosen.file,
      library,
      track: chosen.entry,
      albumName: chosen.album?.title,
    };
  });
}

type Recording = NonNullable<ReturnType<typeof normalizePlaylistTrack>> & {
  secondaryTypes?: string[];
  fileNameTitle?: string | null;
  path?: string;
};

const fitsRecording = (requested: Recording, offered: Recording) => {
  const { contradictions, evidence } = compareRecording(
    {
      title: requested.trackName,
      artists: requested.artistName,
      albumName: requested.albumName,
      durationMs: requested.durationMs,
      secondaryTypes: requested.secondaryTypes,
    },
    {
      title: offered.trackName,
      artists: offered.artistName,
      album: [offered.albumName, ...(offered.secondaryTypes ?? [])],
      durationMs: offered.durationMs,
      fileNameTitle: offered.fileNameTitle,
      path: offered.path,
    },
  );
  return contradictions.length === 0 && evidence.includes("artist");
};

export function findLibraryCopies(track: PlaylistTrackInput & { artistAliases?: string[] | null }) {
  const wanted = normalizePlaylistTrack(track);
  if (!wanted) return [];
  const wantedArtistName =
    isVariousArtistsCredit(wanted.artistName, wanted.artistMbid) && track.artistAliases?.length
      ? track.artistAliases.find((alias) => alias && !isVariousArtistsCredit(alias)) ||
        wanted.artistName
      : wanted.artistName;
  const wantedForMatch =
    wantedArtistName === wanted.artistName ? wanted : { ...wanted, artistName: wantedArtistName };
  // Together the two conditions scan every album track. Apart, each uses its index.
  const libraries = [{ mbids: [wanted.trackMbid] }, { titles: [wanted.trackName] }].map((keys) =>
    getLibraryForTrackMatches({ source: "all", availableOnly: true, ...keys }),
  );
  const byId = <T extends { id: number }>(entities: T[]) =>
    new Map(entities.map((entity) => [entity.id, entity]));
  const artists = byId(libraries.flatMap((library) => library.artists));
  const albums = byId(libraries.flatMap((library) => library.albums));
  const tracks = byId(libraries.flatMap((library) => library.tracks));
  return [...tracks.values()]
    .flatMap((entry) =>
      entry.files.flatMap((file) => {
        const place = entry.albums.find(
          ({ albumId }) => file.albumId == null || albumId === file.albumId,
        );
        const album = place && albums.get(place.albumId);
        const owner = album && artists.get(album.artistId);
        if (!owner || !file.available || file.source === "flow" || file.source === "friend")
          return [];
        const copy = normalizePlaylistTrack({
          artistName: entry.artistName || owner.name,
          trackName: entry.title,
          albumName: album.title,
          trackMbid: entry.mbid,
          durationMs: file.durationMs,
        });
        if (!copy) return [];
        const sameRecording = Boolean(wanted.trackMbid) && copy.trackMbid === wanted.trackMbid;
        const albumMbids = [album.releaseGroupMbid, album.mbid].filter(Boolean);
        const albumMbidConflicts =
          Boolean(wanted.albumMbid) &&
          albumMbids.length > 0 &&
          !albumMbids.includes(wanted.albumMbid!);
        const sameAlbumTitle =
          !wanted.albumName || normalizedAlbum(wanted.albumName) === normalizedAlbum(album.title);
        if (
          !sameRecording &&
          ((albumMbidConflicts && sameAlbumTitle) ||
            isDifferentSeriesInstallment(wanted.albumName, copy.albumName))
        ) {
          return [];
        }
        const names = [copy.artistName, albumTrackArtist(owner.name, owner.mbid, copy.artistName)];
        const offered = {
          ...copy,
          secondaryTypes: album.metadata?.secondaryTypes ?? [],
          fileNameTitle: parseListingTitle(file.path, { album: album.title }).title,
          path: file.path,
        };
        const matches =
          sameRecording ||
          (names.some((artistName) =>
            tracksShareMembership(wantedForMatch, { ...copy, artistName }),
          ) &&
            fitsRecording(wantedForMatch, offered) &&
            fitsRecording(offered, wantedForMatch));
        if (!matches) return [];
        const lengthGap =
          wanted.durationMs && copy.durationMs
            ? Math.abs(wanted.durationMs - copy.durationMs)
            : Infinity;
        const albumRank = albumMatchRank(album, wanted);
        return [{ file, album, place, sameRecording, albumRank, lengthGap }];
      }),
    )
    .sort(
      (left, right) =>
        Number(right.sameRecording) - Number(left.sameRecording) ||
        right.albumRank - left.albumRank ||
        Number(left.lengthGap > right.lengthGap) - Number(left.lengthGap < right.lengthGap) ||
        Number(left.file.source !== "aurral") - Number(right.file.source !== "aurral"),
    );
}
