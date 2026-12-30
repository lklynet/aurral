import { browsePlaylistSource, playlistSourceIdentity } from "../../lib/browsePlaylists.ts";
import { playlistTasteKey } from "../../lib/tasteProfile.ts";
import { getStarsChangedStmt, touchStars } from "./starChanges.ts";
import { forwardFavoriteFeedback } from "./favoriteFeedback.ts";
import * as v from "valibot";
import { lenientCount, lenientText } from "./integrationData.ts";
import { audioContentType } from "./audioFileStream.ts";
import {
  directLibraryPlaylistTracks,
  playlistJobEntries,
  staticPlaylistJobs,
  staticPlaylistTrackSummaries,
} from "./playlists/playlistJobs.ts";
import { randomUUID } from "node:crypto";
import { playlistAccessFor } from "./downloadJobs/jobAccess.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import { dbOps, userOps } from "../db/helpers/index.ts";
import { db } from "../config/db-sqlite.ts";
import {
  getAlbumStats,
  getLibraryAlbumSummariesByIds,
  getLibraryAlbumSummariesByIdentityKeys,
  getLibraryAlbumSummaryPage,
  getLibraryArtistPage,
  getLibraryFavoriteTargetKeys,
  getLibraryGenres,
  getLibrary,
  getLibraryForAlbumIds,
  getLibraryForAlbumReferences,
  getLibraryForArtistReferences,
  getLibraryForTrackIds,
  getLibraryForTrackMatches,
  getLibrarySearchPage,
  getLibraryTopTracks,
  getLibraryIndexLastModified,
  getLibraryTrack,
  getLibraryTrackPage,
  type LibraryAlbumSummary,
} from "./libraryQueryService.ts";
import { fetchReleaseGroupCoverUrl } from "./releaseGroupCoverService.ts";
import { getLibraryArtwork } from "./libraryArtwork.ts";
import { buildImageProxyUrl, warmPublicImageUrl } from "./imageProxyService.ts";
import { downloadTracker } from "./downloadJobs/downloadTracker.ts";
import { isFlowsPath } from "./downloadPaths.ts";
import type { DownloadJob } from "./downloadJobs/downloadTracker.ts";
import type { StaticPlaylist, StaticPlaylistUpdates } from "./playlists/flowPlaylistConfig.ts";
import type { PlaylistTrack, PlaylistTrackInput } from "./playlists/playlistTracks.ts";
import { flowPlaylistConfig, isSyncedStaticPlaylist } from "./playlists/flowPlaylistConfig.ts";
import { listPlaylistMembers } from "./playlists/playlistMembers.ts";
import { normalizePlaylistTrack } from "./playlists/playlistTracks.ts";
import { playlistManager } from "./playlists/playlistManager.ts";
import { getPlaylistArtworkRevisions, getPlaylistArtworkState } from "./playlistArtworkState.ts";
import { hasPermission } from "./auth.ts";
import {
  albumTagCredits,
  asciiLower,
  findArtistForAlbum,
  firstFile,
  indexFocusedLibrary,
  resolveLibraryTracks,
  splitCreditNameForMbidCount,
  trackCreditedArtistNames,
  trackFromLibrary,
  year,
  type IndexedLibrary,
  type Rating,
  type TrackPlayStats,
  type Viewer,
} from "./libraryTrackLookup.ts";
import { readLibraryMetadata } from "./libraryMetadata.ts";
import type {
  LibraryAlbum,
  LibraryArtist,
  LibraryFavorites,
  LibraryTrack,
  LibraryTrackFile,
} from "./libraryQueryService.ts";
import type {
  AudioLoudnessRow,
  LibraryAlbumsRow,
  LibraryArtistsRow,
  LibraryTracksRow,
  PlayEventsRow,
  SubsonicRatingsRow,
  SubsonicStarsRow,
  UsersRow,
} from "../db/rows.ts";
import { libraryNameKey, subsonicId as idFor } from "./libraryMediaStore.ts";
import {
  resolveEffectiveAlbumGenres,
  resolveEffectiveTrackGenres,
} from "./libraryQuery/effectiveGenres.ts";
import { buildRadio, type RadioSeed } from "./radio.ts";
import { withLock } from "./jobs/queue.ts";
import { discSubtitle, discTitles } from "../../lib/discTitles.ts";
import { withPlaylistMutationLock } from "./downloadJobs/downloadLocks.ts";
import { processPlaylistOperation } from "./playlists/playlistOperations.ts";
import {
  discardLibraryJobs,
  keepSongsInLibrary,
  linkTracksToLibrary,
  releaseLibraryJobs,
} from "./playlists/playlistLibrary.ts";
import type { QueueEntry } from "./queueEntry.ts";
import { getCachedAlbumByMbid, getCachedArtistByMbid } from "./providers/metadataProvider.ts";
import { getManagementMaps } from "./libraryManagementStore.ts";
import {
  getCustomArtwork,
  getCustomArtworkMap,
  getCustomArtworkRevision,
  getLibraryCustomArtworkMaps,
} from "./customArtworkService.ts";

const LIBRARY_IMAGE_PROFILE = "library";

type SubsonicUser = RequestUser | null | undefined;
type PlaylistViewer = Pick<RequestUser, "id" | "role"> | null | undefined;
type PlaylistOwner = { id: string; tracks?: PlaylistTrack[] };
type StarRow = Pick<SubsonicStarsRow, "entity_kind" | "entity_key" | "created_at">;
type StarKey = Pick<StarRow, "entity_kind" | "entity_key">;
const PARSED_KINDS = [
  "artist",
  "album",
  "song",
  "flow",
  "flow-song",
  "shared",
  "shared-song",
  "art-album",
  "art-track",
  "art-playlist",
  "art-playlist-track",
] as const;
type ParsedKind = (typeof PARSED_KINDS)[number];
type ParsedId = { [K in ParsedKind]: { kind: K; key: string; albumId?: number } }[ParsedKind];
type StarredResult = { artist: SubsonicArtist[]; album: SubsonicAlbum[]; song: SubsonicSong[] };
type SubsonicQuery = {
  musicFolderId?: string;
  genre?: string;
  fromYear?: string;
  toYear?: string;
  size?: string;
  type?: string;
  offset?: string;
  count?: string;
  artistCount?: string;
  artistOffset?: string;
  albumCount?: string;
  albumOffset?: string;
  songCount?: string;
  songOffset?: string;
};
type ProtocolArtist = { id: string; name: string; musicBrainzId: string };
type SubsonicGenreFields = { genre?: string; genres?: { name: string }[] };
type SubsonicRatingFields = { userRating?: number; averageRating?: number };
type SubsonicReplayGain = {
  trackGain?: number;
  albumGain?: number;
  trackPeak?: number;
  albumPeak?: number;
};
type SubsonicSong = {
  id: string;
  parent?: string;
  isDir: boolean;
  isVideo: boolean;
  title: string | null;
  album: string;
  artist: string;
  albumId?: string;
  artistId: string;
  albumArtists: ProtocolArtist[];
  artists: ProtocolArtist[];
  contentType: string;
  created: string;
  track: number;
  discNumber: number;
  coverArt?: string;
  duration: number;
  size: number;
  suffix: string;
  path: string;
  type: string;
  starred?: string;
  playCount?: number;
  played?: string;
  replayGain: SubsonicReplayGain;
  musicBrainzId: string;
  mediaType: string;
  bitRate?: number;
  year?: number;
} & SubsonicGenreFields &
  SubsonicRatingFields;
type LibrarySong = SubsonicSong & { title: string };
type SubsonicAlbum = {
  id: string;
  name: string;
  artist: string;
  artistId: string;
  artists: ProtocolArtist[];
  created: string;
  coverArt: string;
  songCount: number;
  duration: number;
  starred?: string;
  musicBrainzId: string;
  year?: number;
  releaseTypes?: string[];
} & SubsonicGenreFields &
  SubsonicRatingFields;
type SubsonicArtist = {
  id: string;
  name: string;
  sortName?: string;
  coverArt: string;
  albumCount: number;
  starred?: string;
  musicBrainzId: string;
  roles: string[];
} & SubsonicRatingFields;
type SubsonicPlaylist = {
  id: string;
  name: string;
  owner: string;
  coverArt: string;
  songCount: number;
  duration: number;
  public: boolean;
  created: string;
  changed: string;
  comment?: string;
  allowedUser?: string[];
};

const parseId = (value: unknown): ParsedId | null => {
  const match =
    /^(artist|album|song|album-song|flow|flow-song|shared|shared-song|art-album|art-track|art-playlist|art-playlist-track):(.+)$/.exec(
      String(value || ""),
    );
  const [, kind, key] = match ?? [];
  if (!kind || !key) return null;
  try {
    const decoded = decodeURIComponent(key);
    if (kind !== "album-song") {
      const parsedKind = PARSED_KINDS.find((candidate) => candidate === kind);
      return parsedKind ? { kind: parsedKind, key: decoded } : null;
    }
    const [, albumId, trackKey] = /^(\d+):(.+)$/.exec(decoded) ?? [];
    return albumId && trackKey ? { kind: "song", key: trackKey, albumId: Number(albumId) } : null;
  } catch {
    return null;
  }
};

const seconds = (durationMs: number | null | undefined) => {
  const value = Number(durationMs);
  return Number.isFinite(value) && value > 0 ? Math.round(value / 1000) : 0;
};

const bitRateKbps = (
  quality:
    | (NonNullable<LibraryTrackFile["quality"]> & { audioBitRate?: unknown })
    | null
    | undefined,
) => {
  const kbps = Number.parseInt(String(quality?.audioBitRate), 10);
  if (kbps > 0) return kbps;
  const bitsPerSecond = Number(quality?.bitrate);
  return bitsPerSecond > 0 ? Math.round(bitsPerSecond / 1000) : null;
};

const isoDate = (epochMs: number | null | undefined) =>
  new Date(Number(epochMs) || Date.now()).toISOString();

const normalizeLimit = (value: string | undefined, fallback = 20) => {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? Math.min(Math.max(parsed, 0), 500) : fallback;
};

const normalizeOffset = (value: string | undefined) => {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? Math.max(parsed, 0) : 0;
};

const includesAurralMusicFolder = (options: SubsonicQuery = {}) => {
  const musicFolderId = String(options.musicFolderId || "").trim();
  return !musicFolderId || musicFolderId === "1";
};

const tagValues = (value: unknown) =>
  (Array.isArray(value) ? value : [value])
    .flatMap((entry) => String(entry || "").split(";"))
    .map((entry) => entry.trim())
    .filter(Boolean);

const readField = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

// Clients match the lowercase names Picard writes to RELEASETYPE, so types
// from MusicBrainz are lowercased too.
const albumReleaseTypes = ({ metadata }: Pick<LibraryAlbum, "metadata">) => {
  const primary = metadata?.albumType || metadata?.releaseType;
  const types = primary
    ? [primary, readField(metadata, "secondaryTypes")]
    : [
        readField(readField(metadata, "tags"), "releaseType") ??
          readField(readField(metadata, "tags"), "releasetype"),
      ];
  return [...new Set(types.flatMap(tagValues).map((type) => type.toLowerCase()))];
};

const visibleFlows = (user: SubsonicUser) =>
  user && hasPermission(user, "accessFlows")
    ? flowPlaylistConfig.getListedFlows(user).filter((flow) => flow.enabled)
    : [];

const protocolArtist = (artist: LibraryArtist | null | undefined, fallback = "Unknown Artist") => ({
  id: idFor("artist", artist?.identityKey || `name:artist:${fallback.toLocaleLowerCase()}`),
  name: artist?.name || fallback,
  musicBrainzId: artist?.mbid || "",
});

const albumTracks = (library: IndexedLibrary, album: LibraryAlbum) =>
  album.trackIds
    .map((trackId) => library.tracksById.get(trackId))
    .filter((track): track is NonNullable<typeof track> => Boolean(track));

const artistAlbums = (library: IndexedLibrary, artist: LibraryArtist) => {
  const owned = artist.albumIds
    .map((albumId) => library.albumsById.get(albumId))
    .filter((album): album is NonNullable<typeof album> => Boolean(album));
  const { mbid } = artist;
  const shared = mbid
    ? library.albums.filter(
        (album) => album.artistId !== artist.id && album.creditedArtistMbids?.includes(mbid),
      )
    : [];
  return [...owned, ...shared];
};

const customArtworkId = (
  kind: string,
  id: string | number,
  updatedAt: number | string | null | undefined,
  context: Record<string, string> = {},
) =>
  idFor(
    `art-${kind}`,
    JSON.stringify({ id: String(id), updatedAt: Number(updatedAt), ...context }),
  );

const coverArtForAlbum = (library: IndexedLibrary, album: LibraryAlbum) => {
  const updatedAt = library.customAlbumArtwork.get(String(album.id));
  return updatedAt
    ? customArtworkId("album", album.id, updatedAt)
    : idFor("album", album.identityKey);
};

const coverArtForTrack = (
  library: IndexedLibrary,
  track: LibraryTrack,
  album: LibraryAlbum | null | undefined,
) => {
  const updatedAt = library.customTrackArtwork.get(String(track.id));
  if (updatedAt) return customArtworkId("track", track.id, updatedAt);
  return album ? coverArtForAlbum(library, album) : undefined;
};

const ratingFields = (library: Viewer, key: string) => {
  const rating = library.ratings?.get(key);
  return (
    rating && {
      ...(rating.userRating && { userRating: rating.userRating }),
      averageRating: rating.averageRating,
    }
  );
};

// Clients cache songs by id, so a recording's playable copy on the lowest album id keeps the plain
// song id and the others name their album. Album ids are never reused, so newer albums do not take it.
const copyAlbums = (library: IndexedLibrary, track: LibraryTrack | null | undefined) => {
  const albums = (track?.albums ?? [])
    .flatMap(({ albumId }) => library.albumsById.get(albumId) ?? [])
    .sort((left, right) => left.id - right.id);
  if (albums.length < 2) return albums;
  const playable = albums.filter((album) => firstFile(track, album.id)?.available);
  return playable.length ? playable : albums;
};

const findCopyAlbum = (
  library: IndexedLibrary,
  track: LibraryTrack | null | undefined,
  albumId?: number,
) => {
  const albums = copyAlbums(library, track);
  return albums.find((album) => album.id === albumId) ?? albums[0] ?? null;
};

const playlistCopyAlbum = (
  { library, track }: { library: IndexedLibrary; track: LibraryTrack },
  { albumMbid, albumName }: PlaylistTrackInput,
) => {
  const albums = copyAlbums(library, track);
  return (
    albums.find(
      (album) =>
        albumMbid && [album.releaseGroupMbid, album.mbid].some((mbid) => mbid === albumMbid),
    ) ??
    albums.find((album) => album.title === albumName) ??
    albums[0] ??
    null
  );
};

const resolveCreditedArtistByName = (
  library: IndexedLibrary,
  name: string,
  mbid: string | null,
): ProtocolArtist | null => {
  const byName = library.artistByName.get(asciiLower(name));
  if (!byName?.openable) return null;
  if (mbid && byName.mbid && byName.mbid !== mbid) return null;
  return {
    id: idFor("artist", byName.identityKey),
    name,
    musicBrainzId: mbid || byName.mbid || "",
  };
};

const resolveCreditedArtist = (
  library: IndexedLibrary,
  name: string,
  mbid: string | null,
  allowNameLookup = true,
): ProtocolArtist => {
  if (mbid) {
    const byMbid = library.artistByMbid.get(mbid);
    if (byMbid?.openable) {
      return { id: idFor("artist", byMbid.identityKey), name, musicBrainzId: mbid };
    }
    if (library.creditedAlbumArtistMbids.has(mbid)) {
      return { id: idFor("artist", `mbid:${mbid}`), name, musicBrainzId: mbid };
    }
  }
  const byName = allowNameLookup ? resolveCreditedArtistByName(library, name, mbid) : null;
  if (byName) return byName;
  return {
    id: idFor("artist", mbid ? `mbid:${mbid}` : `name:artist:${name.toLocaleLowerCase()}`),
    name,
    musicBrainzId: mbid || "",
  };
};

const dedupeProtocolArtists = (entries: ProtocolArtist[]) => {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
};

const findCreditNameIndexForMbid = (
  creditNames: readonly string[],
  matchedMbidByIndex: ReadonlyMap<number, string>,
  mbid: string,
  knownName: string | undefined,
  albumMbids: ReadonlyMap<string, string> | null,
) => {
  if (knownName) {
    return creditNames.findIndex(
      (name, index) => !matchedMbidByIndex.has(index) && asciiLower(name) === asciiLower(knownName),
    );
  }
  if (!albumMbids) return -1;
  return creditNames.findIndex(
    (name, index) => !matchedMbidByIndex.has(index) && albumMbids.get(asciiLower(name)) === mbid,
  );
};

const matchCreditNamesWithMbids = (
  library: IndexedLibrary,
  creditNames: readonly string[],
  mbids: readonly string[],
  albumMbids: ReadonlyMap<string, string> | null = null,
) => {
  const matchedMbidByIndex = new Map<number, string>();
  const usedMbids = new Set<string>();
  let inOrder = true;
  for (const [mbidIndex, mbid] of mbids.entries()) {
    const known = library.artistByMbid.get(mbid);
    const matchedIndex = findCreditNameIndexForMbid(
      creditNames,
      matchedMbidByIndex,
      mbid,
      known?.name,
      albumMbids,
    );
    if (matchedIndex === -1) continue;
    matchedMbidByIndex.set(matchedIndex, mbid);
    usedMbids.add(mbid);
    if (matchedIndex !== mbidIndex) inOrder = false;
  }
  const unmatchedIndices = creditNames
    .map((_, index) => index)
    .filter((index) => !matchedMbidByIndex.has(index));
  const remainingMbids = mbids.filter((mbid) => !usedMbids.has(mbid));
  if (
    unmatchedIndices.length === remainingMbids.length &&
    (unmatchedIndices.length === 1 || (inOrder && unmatchedIndices.length > 0))
  ) {
    for (const [offset, index] of unmatchedIndices.entries()) {
      const mbid = remainingMbids[offset];
      if (!mbid) continue;
      matchedMbidByIndex.set(index, mbid);
      usedMbids.add(mbid);
    }
  }
  return { matchedMbidByIndex, usedMbids };
};

const albumCreditMbidByName = (library: IndexedLibrary, album: LibraryAlbum | null) => {
  const byName = new Map<string, string>();
  const tagCredits = albumTagCredits(album);
  if (tagCredits.names.length === tagCredits.mbids.length) {
    for (const [index, name] of tagCredits.names.entries()) {
      const key = asciiLower(name);
      const mbid = tagCredits.mbids[index];
      if (mbid && !byName.has(key)) byName.set(key, mbid);
    }
  }
  for (const mbid of album?.creditedArtistMbids ?? []) {
    const known = library.artistByMbid.get(mbid);
    if (known) {
      const key = asciiLower(known.name);
      if (!byName.has(key)) byName.set(key, mbid);
    }
  }
  return byName;
};

const resolveMultiTrackArtistsFromNames = (
  library: IndexedLibrary,
  creditNames: readonly string[],
  mbids: readonly string[],
  album: LibraryAlbum | null,
): ProtocolArtist[] => {
  const albumMbids = album ? albumCreditMbidByName(library, album) : null;
  const { matchedMbidByIndex: matched, usedMbids } = matchCreditNamesWithMbids(
    library,
    creditNames,
    mbids,
    albumMbids,
  );
  if (matched.size < creditNames.length && albumMbids && usedMbids.size === mbids.length) {
    for (const [index, name] of creditNames.entries()) {
      if (matched.has(index)) continue;
      const fromAlbum = albumMbids.get(asciiLower(name));
      if (fromAlbum) matched.set(index, fromAlbum);
    }
  }
  const allTrackMbidsAccountedFor = usedMbids.size === mbids.length;
  return dedupeProtocolArtists(
    creditNames.map((name, index) =>
      resolveCreditedArtist(library, name, matched.get(index) ?? null, allTrackMbidsAccountedFor),
    ),
  );
};

const resolveMultiTrackArtistsFromMbids = (
  library: IndexedLibrary,
  track: LibraryTrack,
  mbids: readonly string[],
  album: LibraryAlbum | null,
): ProtocolArtist[] => {
  const resolvedByMbid = mbids.map((mbid) => library.artistByMbid.get(mbid));
  if (resolvedByMbid.every((entry): entry is NonNullable<typeof entry> => Boolean(entry))) {
    return dedupeProtocolArtists(
      resolvedByMbid.map((entry, index) =>
        resolveCreditedArtist(library, entry.name, mbids[index] ?? entry.mbid ?? null),
      ),
    );
  }
  const knownNames = resolvedByMbid
    .map((entry) => entry?.name)
    .filter((name): name is string => Boolean(name));
  const splitNames = splitCreditNameForMbidCount(track.artistName, mbids.length, knownNames);
  if (splitNames.length !== mbids.length) return [];
  const albumMbids = album ? albumCreditMbidByName(library, album) : null;
  const { matchedMbidByIndex: matched } = matchCreditNamesWithMbids(
    library,
    splitNames,
    mbids,
    albumMbids,
  );
  return dedupeProtocolArtists(
    splitNames.map((name, index) =>
      resolveCreditedArtist(library, name, matched.get(index) ?? null),
    ),
  );
};

const resolveTrackArtistMbids = (track: LibraryTrack): readonly string[] => {
  if (track.artistMbids?.length) return track.artistMbids;
  return track.artistMbid ? [track.artistMbid] : [];
};

const resolveMultiTrackArtists = (
  library: IndexedLibrary,
  track: LibraryTrack,
  album: LibraryAlbum | null = null,
): ProtocolArtist[] => {
  const mbids = resolveTrackArtistMbids(track);
  const creditNames = trackCreditedArtistNames(track);
  if (creditNames.length > 1) {
    return resolveMultiTrackArtistsFromNames(library, creditNames, mbids, album);
  }
  if (mbids.length > 1) return resolveMultiTrackArtistsFromMbids(library, track, mbids, album);
  return [];
};

const resolvePerformerIdentityKey = (
  library: IndexedLibrary,
  track: LibraryTrack,
  artist: LibraryArtist | null | undefined,
  trackArtistName: string,
) => {
  const performerIdentity =
    track.libraryArtistId != null ? library.artistIdentityById.get(track.libraryArtistId) : null;
  if (performerIdentity) return performerIdentity;
  if (!track.artistMbid) return null;
  return track.artistMbid === artist?.mbid
    ? artist.identityKey
    : `name:artist:${trackArtistName.toLocaleLowerCase()}`;
};

const resolvePrimaryTrackArtist = (
  library: IndexedLibrary,
  track: LibraryTrack,
  artist: LibraryArtist | null | undefined,
  artistValue: ProtocolArtist,
): ProtocolArtist => {
  const trackArtistName = track.artistName?.trim();
  if (!trackArtistName || trackArtistName === artistValue.name) {
    return track.artistMbid && !artistValue.musicBrainzId
      ? { ...artistValue, musicBrainzId: track.artistMbid }
      : artistValue;
  }
  const identityKey = resolvePerformerIdentityKey(library, track, artist, trackArtistName);
  if (!identityKey) return protocolArtist(null, trackArtistName);
  return {
    id: idFor("artist", identityKey),
    name: trackArtistName,
    musicBrainzId: track.artistMbid || "",
  };
};

const songProtocolId = (library: IndexedLibrary, track: LibraryTrack, album: LibraryAlbum | null) =>
  album && album.id !== findCopyAlbum(library, track)?.id
    ? idFor("album-song", `${album.id}:${track.identityKey}`)
    : idFor("song", track.identityKey);

const songOptionalMetadata = (
  song: LibrarySong,
  file: ReturnType<typeof firstFile>,
  album: LibraryAlbum | null,
  genres: string[],
) => {
  const bitRate = bitRateKbps(file?.quality);
  if (bitRate) song.bitRate = bitRate;
  const releaseYear = year(album?.releaseDate);
  if (releaseYear != null) song.year = releaseYear;
  if (genres.length) {
    song.genre = genres[0];
    song.genres = genres.map((name) => ({ name }));
  }
  return song;
};

const songFileMetrics = (file: ReturnType<typeof firstFile>) => {
  const format = String(file?.format || "mp3").toLowerCase();
  return {
    format,
    contentType: audioContentType(format),
    duration: seconds(file?.durationMs),
    size: Number(file?.size || 0),
  };
};

const songPosition = (track: LibraryTrack, album: LibraryAlbum | null) => {
  const relation = album ? track.albums.find((entry) => entry.albumId === album.id) : undefined;
  return {
    track: Number(relation?.trackNumber) || 0,
    discNumber: Number(relation?.discNumber) || 1,
  };
};

const REPLAYGAIN_REFERENCE_LUFS = -18;
const GAIN_DB_PATTERN = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:\s*dB)?\s*$/i;
const PEAK_RATIO_PATTERN = /^\s*([+]?(?:\d+(?:\.\d*)?|\.\d+))\s*$/;

const normalizeZero = (value: number) => (Object.is(value, -0) ? 0 : value);

const lufsToReplayGainDb = (lufs: number) =>
  normalizeZero(Math.round((REPLAYGAIN_REFERENCE_LUFS - lufs) * 100) / 100);

function readReplayGainDb(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return normalizeZero(value);
  if (typeof value === "object" && value !== null) {
    const dB = readField(value, "dB");
    if (typeof dB === "number" && Number.isFinite(dB)) return normalizeZero(dB);
  }
  if (typeof value === "string") {
    const match = GAIN_DB_PATTERN.exec(value);
    const parsed = match ? Number(match[1]) : Number.NaN;
    if (Number.isFinite(parsed)) return normalizeZero(parsed);
  }
  return undefined;
}

function readReplayGainRatioDb(value: unknown): number | undefined {
  const ratio = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(ratio) || ratio <= 0) return undefined;
  return normalizeZero(Math.round(10 * Math.log10(ratio) * 100) / 100);
}

const finiteNonNegative = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? normalizeZero(value)
    : undefined;

function readReplayGainPeak(value: unknown): number | undefined {
  const direct = finiteNonNegative(value);
  if (direct !== undefined) return direct;
  if (typeof value === "object" && value !== null) {
    return finiteNonNegative(readField(value, "ratio"));
  }
  if (typeof value === "string") {
    const match = PEAK_RATIO_PATTERN.exec(value);
    return match ? finiteNonNegative(Number(match[1])) : undefined;
  }
  return undefined;
}

const firstDefined = <T>(values: readonly (T | undefined)[]) =>
  values.find((entry): entry is T => entry !== undefined);

function resolveReplayGainTrackGain(tags: unknown, lufs?: number | null) {
  const tagged = firstDefined([
    readReplayGainDb(readField(tags, "replayGainTrackGain")),
    readReplayGainDb(readField(tags, "replaygain_track_gain")),
    readReplayGainRatioDb(readField(tags, "replayGainTrackGainRatio")),
    readReplayGainRatioDb(readField(tags, "replaygain_track_gain_ratio")),
  ]);
  if (tagged !== undefined) return tagged;
  return typeof lufs === "number" && Number.isFinite(lufs) ? lufsToReplayGainDb(lufs) : undefined;
}

function replayGainForTrack(
  metadata: Record<string, unknown> | null | undefined,
  lufs?: number | null,
): SubsonicReplayGain {
  const tags = readField(metadata, "tags");
  const trackGain = resolveReplayGainTrackGain(tags, lufs);
  const albumGain = firstDefined([
    readReplayGainDb(readField(tags, "replayGainAlbumGain")),
    readReplayGainDb(readField(tags, "replaygain_album_gain")),
  ]);
  const trackPeak = firstDefined([
    readReplayGainPeak(readField(tags, "replayGainTrackPeak")),
    readReplayGainPeak(readField(tags, "replaygain_track_peak")),
    readReplayGainPeak(readField(tags, "replayGainTrackPeakRatio")),
    readReplayGainPeak(readField(tags, "replaygain_track_peak_ratio")),
  ]);
  const albumPeak = firstDefined([
    readReplayGainPeak(readField(tags, "replayGainAlbumPeak")),
    readReplayGainPeak(readField(tags, "replaygain_album_peak")),
  ]);
  const result: SubsonicReplayGain = {};
  if (trackGain !== undefined) result.trackGain = trackGain;
  if (albumGain !== undefined) result.albumGain = albumGain;
  if (trackPeak !== undefined) result.trackPeak = trackPeak;
  if (albumPeak !== undefined) result.albumPeak = albumPeak;
  return result;
}

type PlayEventStatRow = Pick<
  PlayEventsRow,
  "id" | "track_id" | "track_mbid" | "title" | "artist" | "played_at"
>;

type PlayStatTarget = {
  key: string;
  trackIds: string[];
  trackMbid: string | null;
  title: string;
  artists: string[];
};

const trackPlayEventsStmt = db.prepare<
  [number, string, number, string, number, string],
  PlayEventStatRow
>(`
  SELECT id, track_id, track_mbid, title, artist, played_at
  FROM play_events
  WHERE user_id = ? AND track_id IN (SELECT value FROM json_each(?))
  UNION ALL
  SELECT id, track_id, track_mbid, title, artist, played_at
  FROM play_events
  WHERE user_id = ? AND track_mbid IS NOT NULL AND track_mbid IN (SELECT value FROM json_each(?))
  UNION ALL
  SELECT id, track_id, track_mbid, title, artist, played_at
  FROM play_events
  WHERE user_id = ? AND title COLLATE NOCASE IN (SELECT value FROM json_each(?))
`);

const audioLoudnessByPathsStmt = db.prepare<[string], Pick<AudioLoudnessRow, "path" | "lufs">>(
  "SELECT path, lufs FROM audio_loudness WHERE path IN (SELECT value FROM json_each(?))",
);

const loudnessMapForPaths = (paths: readonly (string | null | undefined)[]) => {
  const unique = [...new Set(paths.filter((entry): entry is string => Boolean(entry)))];
  if (!unique.length) return new Map<string, number>();
  return new Map(
    audioLoudnessByPathsStmt.all(JSON.stringify(unique)).map((row) => [row.path, row.lufs]),
  );
};

const playTitleArtistKey = (title: string, artist: string) =>
  `${title.trim().toLocaleLowerCase()}\u0000${artist.trim().toLocaleLowerCase()}`;

function pushIndexedPlay(map: Map<string, PlayEventStatRow[]>, key: string, row: PlayEventStatRow) {
  const bucket = map.get(key);
  if (bucket) bucket.push(row);
  else map.set(key, [row]);
}

type PlayEventIndex = {
  byTrackId: Map<string, PlayEventStatRow[]>;
  byMbid: Map<string, PlayEventStatRow[]>;
  byTitleArtist: Map<string, PlayEventStatRow[]>;
};

function indexPlayEventRows(rows: readonly PlayEventStatRow[]): PlayEventIndex {
  const byTrackId = new Map<string, PlayEventStatRow[]>();
  const byMbid = new Map<string, PlayEventStatRow[]>();
  const byTitleArtist = new Map<string, PlayEventStatRow[]>();
  for (const row of rows) {
    if (row.track_id) pushIndexedPlay(byTrackId, row.track_id, row);
    if (row.track_mbid) pushIndexedPlay(byMbid, row.track_mbid.toLowerCase(), row);
    if (row.title && row.artist) {
      pushIndexedPlay(byTitleArtist, playTitleArtistKey(row.title, row.artist), row);
    }
  }
  return { byTrackId, byMbid, byTitleArtist };
}

function summarizeTargetPlays(
  target: PlayStatTarget,
  index: PlayEventIndex,
): TrackPlayStats | null {
  const matched = new Map<number, number>();
  const addRows = (list: PlayEventStatRow[] | undefined) => {
    for (const row of list ?? []) matched.set(row.id, row.played_at);
  };
  for (const trackId of target.trackIds) addRows(index.byTrackId.get(trackId));
  if (target.trackMbid) addRows(index.byMbid.get(target.trackMbid.toLowerCase()));
  if (target.title) {
    for (const artist of target.artists) {
      if (artist) addRows(index.byTitleArtist.get(playTitleArtistKey(target.title, artist)));
    }
  }
  if (!matched.size) return null;
  let playedAt = 0;
  for (const value of matched.values()) if (value > playedAt) playedAt = value;
  return { playCount: matched.size, playedAt };
}

function loadPlayStatsForTargets(
  userId: number | null | undefined,
  targets: readonly PlayStatTarget[],
) {
  const stats = new Map<string, TrackPlayStats>();
  if (!userId || userId <= 0 || !targets.length) return stats;
  const trackIds = [...new Set(targets.flatMap((target) => target.trackIds).filter(Boolean))];
  const mbids = [
    ...new Set(
      targets.map((target) => target.trackMbid).filter((mbid): mbid is string => Boolean(mbid)),
    ),
  ];
  const titles = [...new Set(targets.map((target) => target.title.trim()).filter(Boolean))];
  if (!trackIds.length && !mbids.length && !titles.length) return stats;
  const rows = trackPlayEventsStmt.all(
    userId,
    JSON.stringify(trackIds),
    userId,
    JSON.stringify(mbids),
    userId,
    JSON.stringify(titles),
  );
  if (!rows.length) return stats;
  const index = indexPlayEventRows(rows);
  for (const target of targets) {
    const summary = summarizeTargetPlays(target, index);
    if (summary) stats.set(target.key, summary);
  }
  return stats;
}

function libraryTrackPlayTarget(library: IndexedLibrary, track: LibraryTrack): PlayStatTarget {
  const artists = new Set<string>();
  if (track.artistName?.trim()) artists.add(track.artistName.trim());
  for (const { albumId } of track.albums) {
    const album = library.albumsById.get(albumId);
    if (!album) continue;
    if (album.albumArtist?.trim()) artists.add(album.albumArtist.trim());
    const albumArtist = findArtistForAlbum(library, album);
    if (albumArtist?.name.trim()) artists.add(albumArtist.name.trim());
  }
  return {
    key: track.identityKey,
    trackIds: [idFor("song", track.identityKey)],
    trackMbid: track.mbid,
    title: track.title,
    artists: [...artists],
  };
}

function playlistJobPlayTarget(
  playlist: PlaylistOwner,
  kind: string,
  job: DownloadJob,
): PlayStatTarget {
  const songKind = kind === "flow" ? "flow-song" : "shared-song";
  const id = playlistSongId(songKind, playlist.id, job);
  const legacyId = idFor(songKind, `${playlist.id}:${job.id}`);
  return {
    key: id,
    trackIds: legacyId === id ? [id] : [id, legacyId],
    trackMbid: job.trackMbid || null,
    title: job.trackName || "",
    artists: job.artistName ? [job.artistName] : [],
  };
}

function playStatsForLibrary(library: IndexedLibrary) {
  if (library.playStats !== undefined) return library.playStats;
  const loaded = library.userId
    ? loadPlayStatsForTargets(
        library.userId,
        library.tracks.map((track) => libraryTrackPlayTarget(library, track)),
      )
    : null;
  library.playStats = loaded;
  return loaded;
}

const playStatFields = (stats: TrackPlayStats | undefined) =>
  stats && stats.playCount > 0
    ? { playCount: stats.playCount, played: isoDate(stats.playedAt) }
    : {};

const songArtistFields = (
  library: IndexedLibrary,
  track: LibraryTrack,
  album: LibraryAlbum | null,
  artist: LibraryArtist | null,
) => {
  const artistValue = protocolArtist(artist, track.artistName || "Unknown Artist");
  const trackArtistValue = resolvePrimaryTrackArtist(library, track, artist, artistValue);
  const multiArtists = resolveMultiTrackArtists(library, track, album);
  return {
    artist: trackArtistValue.name,
    artistId: artistValue.id,
    albumArtists: [artistValue],
    artists: multiArtists.length > 0 ? multiArtists : [trackArtistValue],
  };
};

const toSong = (
  library: IndexedLibrary,
  track: LibraryTrack,
  album: LibraryAlbum | null = findCopyAlbum(library, track),
): LibrarySong => {
  const id = songProtocolId(library, track, album);
  const artist = findArtistForAlbum(library, album);
  const file = firstFile(track, album?.id, album?.managed);
  const genres = resolveEffectiveTrackGenres(album?.id, artist?.id, track.id, library.directGenres);
  const { format, contentType, duration, size } = songFileMetrics(file);
  const albumId = album ? idFor("album", album.identityKey) : undefined;
  const starKey = `song:${track.identityKey}`;
  const song: LibrarySong = {
    id,
    parent: albumId,
    isDir: false,
    isVideo: false,
    title: track.title,
    album: album ? album.title : "Unknown Album",
    albumId,
    ...songArtistFields(library, track, album, artist),
    contentType,
    created: isoDate(track.createdAt),
    ...songPosition(track, album),
    coverArt: coverArtForTrack(library, track, album),
    duration,
    size,
    suffix: format,
    path: id,
    type: "music",
    starred: library.starredAt?.get(starKey),
    ...ratingFields(library, starKey),
    ...playStatFields(playStatsForLibrary(library)?.get(track.identityKey)),
    replayGain: replayGainForTrack(track.metadata, file?.lufs),
    musicBrainzId: track.mbid || "",
    mediaType: "song",
  };
  return songOptionalMetadata(song, file, album, genres);
};

const albumData = (library: IndexedLibrary, album: LibraryAlbum) => {
  const artist = findArtistForAlbum(library, album);
  const tracks = albumTracks(library, album);
  const artistValue = protocolArtist(artist, album.albumArtist || "Unknown Artist");
  const genres = resolveEffectiveAlbumGenres(
    album.id,
    artist?.id,
    tracks.map((track) => track.id),
    library.directGenres,
  );
  const value: SubsonicAlbum = {
    id: idFor("album", album.identityKey),
    name: album.title,
    artist: artistValue.name,
    artistId: artistValue.id,
    artists: [artistValue],
    created: isoDate(album.createdAt),
    coverArt: coverArtForAlbum(library, album),
    songCount: tracks.length,
    duration: tracks.reduce(
      (total, track) => total + seconds(firstFile(track, album.id, album.managed)?.durationMs),
      0,
    ),
    starred: library.starredAt?.get(`album:${album.identityKey}`),
    ...ratingFields(library, `album:${album.identityKey}`),
    // OpenSubsonic wants the release MBID here; Lidarr-indexed albums only know the
    // release-group id, so they report an empty value rather than a wrong one.
    musicBrainzId: album.mbid || "",
  };
  const releaseYear = year(album.releaseDate);
  if (releaseYear != null) value.year = releaseYear;
  if (genres.length) {
    value.genre = genres[0];
    value.genres = genres.map((name) => ({ name }));
  }
  const types = albumReleaseTypes(album);
  if (types.length) value.releaseTypes = types;
  return {
    tracks,
    value,
  };
};

const toAlbumSummary = (library: IndexedLibrary, album: LibraryAlbum) =>
  albumData(library, album).value;

const toSubsonicAlbumSummaries = (
  summaries: LibraryAlbumSummary[],
  viewer: Viewer,
  preloadedAlbumArtwork?: Map<string, number>,
) => {
  if (!summaries.length) return [];
  const customAlbumArtwork =
    preloadedAlbumArtwork ??
    getCustomArtworkMap(
      "album",
      summaries.map((album) => String(album.id)),
    );
  return summaries.map((album) => {
    const artistValue = {
      id: idFor("artist", album.artist.identityKey),
      name: album.artist.name,
      musicBrainzId: album.artist.mbid || "",
    };
    const genres = album.genres;
    const updatedAt = customAlbumArtwork.get(String(album.id));
    const value: SubsonicAlbum = {
      id: idFor("album", album.identityKey),
      name: album.title,
      artist: artistValue.name,
      artistId: artistValue.id,
      artists: [artistValue],
      created: isoDate(album.createdAt),
      coverArt: updatedAt
        ? customArtworkId("album", album.id, updatedAt)
        : idFor("album", album.identityKey),
      songCount: album.songCount,
      duration: album.durationSec,
      starred: viewer.starredAt?.get(`album:${album.identityKey}`),
      ...ratingFields(viewer, `album:${album.identityKey}`),
      musicBrainzId: album.mbid || "",
    };
    const releaseYear = year(album.releaseDate);
    if (releaseYear != null) value.year = releaseYear;
    if (genres.length) {
      value.genre = genres[0];
      value.genres = genres.map((name) => ({ name }));
    }
    const types = albumReleaseTypes({ metadata: album.metadata });
    if (types.length) value.releaseTypes = types;
    return value;
  });
};

const toAlbum = (library: IndexedLibrary, album: LibraryAlbum) => {
  const { tracks, value } = albumData(library, album);
  const song = tracks.map((track) => toSong(library, track, album));
  const titles = discTitles(
    song.map(({ discNumber }, index) => ({
      disc: discNumber,
      title: discSubtitle(tracks[index]?.metadata),
    })),
  );
  return {
    ...value,
    ...(titles.size && { discTitles: [...titles].map(([disc, title]) => ({ disc, title })) }),
    song,
  };
};

const toArtistSummary = (
  artist: LibraryArtist & { albumCount?: number },
  library: Viewer = {},
): SubsonicArtist => ({
  id: idFor("artist", artist.identityKey),
  name: artist.name,
  ...(artist.sortName && { sortName: artist.sortName }),
  coverArt: idFor("artist", artist.identityKey),
  albumCount: artist.albumCount ?? artist.albumIds.length,
  starred: library.starredAt?.get(`artist:${artist.identityKey}`),
  ...ratingFields(library, `artist:${artist.identityKey}`),
  musicBrainzId: artist.mbid || "",
  roles: ["albumartist"],
});

const toArtist = (library: IndexedLibrary, artist: LibraryArtist) => {
  const albums = artistAlbums(library, artist);
  return {
    ...toArtistSummary({ ...artist, albumCount: albums.length }, library),
    album: albums.map((album) => toAlbumSummary(library, album)),
  };
};

export const toChildAlbum = ({ name, songCount, releaseTypes, ...album }: SubsonicAlbum) => ({
  ...album,
  parent: album.artistId,
  isDir: true,
  isVideo: false,
  title: name,
  album: name,
  mediaType: "album",
});

export const toIndexArtist = ({
  id,
  name,
  starred,
  userRating,
  averageRating,
}: SubsonicArtist) => ({ id, name, starred, userRating, averageRating });

function findLibraryEntry(
  library: IndexedLibrary,
  parsed: { kind: "artist"; key: string },
): LibraryArtist | null;
function findLibraryEntry(
  library: IndexedLibrary,
  parsed: { kind: "album"; key: string },
): LibraryAlbum | null;
function findLibraryEntry(
  library: IndexedLibrary,
  parsed: { kind: "song"; key: string },
): LibraryTrack | null;
function findLibraryEntry(
  library: IndexedLibrary,
  parsed: ParsedId | null,
): LibraryArtist | LibraryAlbum | LibraryTrack | null;
function findLibraryEntry(library: IndexedLibrary, parsed: ParsedId | null) {
  if (!parsed) return null;
  if (parsed.kind === "artist") {
    return library.artistsByIdentity.get(parsed.key) || null;
  }
  if (parsed.kind === "album") {
    return library.albumsByIdentity.get(parsed.key) || null;
  }
  if (parsed.kind === "song") {
    return library.tracksByIdentity.get(parsed.key) || null;
  }
  return null;
}

function playlistFromId(user: PlaylistViewer, value: unknown) {
  const parsed = parseId(value);
  if (!parsed || !["flow", "shared"].includes(parsed.kind)) return null;
  if (parsed.kind === "flow") return flowPlaylistConfig.getFlowForUser(user, parsed.key);
  return flowPlaylistConfig.getStaticPlaylistForUser(user, parsed.key);
}

const jobAudioFormat = (finalPath: string | null | undefined) =>
  String(finalPath || "")
    .split(".")
    .pop()
    ?.toLowerCase() || "mp3";

const playlistSongCoverArt = (
  customCoverArt: string | null,
  albumMbid: string | null | undefined,
) => {
  if (customCoverArt) return customCoverArt;
  const trimmed = String(albumMbid || "").trim();
  return trimmed ? idFor("album", `release-group:${trimmed}`) : undefined;
};

// A flow replaces its download jobs on every run, so an id keyed on the job would
// stop resolving the next morning. Key a flow song on the song the flow picked.
// A static playlist keeps its entries, so there its job id still stands.
const flowSongIdentity = (job: DownloadJob) => {
  const recording = String(job.trackMbid || "")
    .trim()
    .toLocaleLowerCase();
  if (recording) return `recording:${recording}`;
  const name = (value: unknown) =>
    String(value || "")
      .trim()
      .toLocaleLowerCase()
      .replace(/\s+/g, " ");
  return `title:${name(job.artistName)}|${name(job.trackName)}`;
};

const playlistSongKey = (songKind: string, playlistId: string, job: DownloadJob) =>
  `${playlistId}:${songKind === "flow-song" ? flowSongIdentity(job) : job.id}`;

const playlistSongId = (songKind: string, playlistId: string, job: DownloadJob) =>
  idFor(songKind, playlistSongKey(songKind, playlistId, job));

const unmatchedPlaylistPlayStats = (
  playlist: PlaylistOwner,
  kind: string,
  job: DownloadJob,
  viewer: Viewer,
  id: string,
) => {
  if (viewer.playStats !== undefined) return viewer.playStats?.get(id);
  if (!viewer.userId) return undefined;
  return loadPlayStatsForTargets(viewer.userId, [playlistJobPlayTarget(playlist, kind, job)]).get(
    id,
  );
};

const unmatchedPlaylistStarredAt = (
  playlist: PlaylistOwner,
  songKind: string,
  job: DownloadJob,
  viewer: Viewer,
) =>
  viewer.starredAt?.get(`${songKind}:${playlistSongKey(songKind, playlist.id, job)}`) ??
  viewer.starredAt?.get(`${songKind}:${playlist.id}:${job.id}`);

function buildUnmatchedPlaylistSong(
  playlist: PlaylistOwner,
  kind: string,
  job: DownloadJob,
  viewer: Viewer,
  customCoverArt: string | null,
  lufs: number | null = null,
): SubsonicSong {
  const artist = protocolArtist(null, job.artistName || "Unknown Artist");
  const format = jobAudioFormat(job.finalPath);
  const songKind = kind === "flow" ? "flow-song" : "shared-song";
  const id = playlistSongId(songKind, playlist.id, job);
  const song: SubsonicSong = {
    id,
    isDir: false,
    isVideo: false,
    title: job.trackName,
    album: job.albumName || "Unknown Album",
    artist: artist.name,
    artistId: artist.id,
    albumArtists: [artist],
    artists: [artist],
    coverArt: playlistSongCoverArt(customCoverArt, job.albumMbid),
    contentType: audioContentType(format),
    created: isoDate(job.createdAt),
    // Stars on unmatched playlist songs stay keyed by the playlist song, not a library track.
    // A star written before flow song ids named the song still sits under the job id.
    starred: unmatchedPlaylistStarredAt(playlist, songKind, job, viewer),
    ...playStatFields(unmatchedPlaylistPlayStats(playlist, kind, job, viewer, id)),
    replayGain: replayGainForTrack(null, lufs),
    track: job.trackNumber || 0,
    discNumber: job.discNumber || 1,
    duration: seconds(job.durationMs),
    size: 0,
    suffix: format,
    path: id,
    type: "music",
    musicBrainzId: job.trackMbid || "",
    mediaType: "song",
  };
  if (job.qualityBitrateKbps && job.qualityBitrateKbps > 0) song.bitRate = job.qualityBitrateKbps;
  return song;
}

function toPlaylistSong(
  playlist: PlaylistOwner,
  kind: string,
  job: DownloadJob,
  viewer: Viewer = {},
  owned = findAvailableLibraryTrack(trackFromJob(job)),
  customArtworkUpdatedAt: number | null = null,
  listed: PlaylistTrackInput = job,
  unmatchedLufs: number | null = null,
) {
  const customCoverArt = customArtworkUpdatedAt
    ? customArtworkId("playlist-track", job.id, customArtworkUpdatedAt, {
        playlistKind: kind,
        playlistId: playlist.id,
      })
    : null;
  if (owned) {
    // A Library song ID only identifies an album track, which may have other cuts.
    const id = listed.matchedFileId ? playlistSongId("shared-song", playlist.id, job) : null;
    return {
      ...toSong(
        {
          ...owned.library,
          userId: viewer.userId,
          starredAt: viewer.starredAt,
          ratings: viewer.ratings,
          playStats: viewer.playStats,
        },
        id
          ? {
              ...owned.track,
              files: owned.track.files.filter((file) => file.path === job.finalPath),
            }
          : owned.track,
        playlistCopyAlbum(owned, listed),
      ),
      ...(id && { id, path: id }),
      ...(customCoverArt && { coverArt: customCoverArt }),
    };
  }
  return buildUnmatchedPlaylistSong(playlist, kind, job, viewer, customCoverArt, unmatchedLufs);
}

const playlistJobs = (playlist: PlaylistOwner | null | undefined) =>
  playlistJobEntries(playlist).map(({ job }) => job);

function playlistOwnsJob(
  playlist: PlaylistOwner | null | undefined,
  job: DownloadJob | null | undefined,
) {
  if (!playlist || !job) return false;
  if (String(job.playlistType || "") === String(playlist.id || "")) return true;
  return (playlist.tracks || []).some(
    (track) =>
      track.canonicalJobId === job.id ||
      (Boolean(track.matchedFileId) && track.membershipId === job.id),
  );
}

const matchedPlaylistTrack = (playlist: PlaylistOwner, key: string) =>
  playlist.tracks?.find((track) => track.matchedFileId && track.membershipId === key);

// A flow song id names the song, not the job that downloaded it, so look through
// the flow's current jobs as well. Ids a client still holds from before are the
// job id, and resolve directly for as long as that job exists.
function jobForPlaylistSongKey(playlist: PlaylistOwner, songKind: string, key: string) {
  const direct = downloadTracker.getJob(key);
  if (direct) return direct;
  if (songKind === "shared-song") {
    const track = matchedPlaylistTrack(playlist, key);
    return track
      ? (playlistJobEntries({ id: playlist.id, tracks: [track] })[0]?.job ?? null)
      : null;
  }
  return playlistJobs(playlist).find((job) => flowSongIdentity(job) === key) ?? null;
}

function playlistJobFromId(user: SubsonicUser, value: string) {
  const parsed = parseId(value);
  if (!parsed || !["flow-song", "shared-song"].includes(parsed.kind)) return null;
  const separator = parsed.key.indexOf(":");
  if (separator < 1) return null;
  const kind = parsed.kind === "flow-song" ? "flow" : "shared";
  const playlist = playlistFromId(user, idFor(kind, parsed.key.slice(0, separator)));
  if (!playlist) return null;
  const job = jobForPlaylistSongKey(playlist, parsed.kind, parsed.key.slice(separator + 1));
  return job && playlistOwnsJob(playlist, job) && job.status === "done"
    ? { kind, playlist, job }
    : null;
}

const isPlayableJob = (job: DownloadJob) => job.status === "done";

const playlistCoverArt = (kind: string, playlistId: string, revision: number | undefined) =>
  revision
    ? customArtworkId("playlist", playlistId, revision, { playlistKind: kind })
    : idFor(kind, playlistId);
const getArtworkChangedStmt = db.prepare<[], { changed_at: number | null }>(
  "SELECT MAX(updated_at) AS changed_at FROM custom_artwork WHERE entity_kind IN ('album', 'track')",
);
const latestArtworkChange = (artwork: Map<string, number>) => Math.max(0, ...artwork.values());
const epochMs = (value: number | string | null | undefined) => {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : Date.now();
};

// Stars and ratings are per-user library state, so changing one has to move the timestamp too or
// clients keep the values they cached before it.
export function getLibraryLastModified(user: SubsonicUser) {
  const stars = user?.id ? Number(getStarsChangedStmt.get(user.id)?.changed_at) || 0 : 0;
  const artwork = Number(getArtworkChangedStmt.get()?.changed_at) || 0;
  const artworkRevision = Math.max(
    getCustomArtworkRevision("album"),
    getCustomArtworkRevision("track"),
  );
  return Math.max(getLibraryIndexLastModified() ?? 0, stars, artwork, artworkRevision);
}

export function listArtists(user: SubsonicUser) {
  const library = viewerForKind(user, "artist");
  return getLibraryArtistPage({ source: "all", availableOnly: true }).artists.map((artist) =>
    toArtistSummary(artist, library),
  );
}

const artistRowByIdStmt = db.prepare<
  [number],
  Pick<LibraryArtistsRow, "id" | "identity_key" | "mbid" | "name" | "sort_name" | "metadata_json">
>(
  "SELECT id, identity_key, mbid, name, sort_name, metadata_json FROM library_artists WHERE id = ?",
);

const artistRowByIdentityStmt = db.prepare<
  [string],
  Pick<LibraryArtistsRow, "id" | "identity_key" | "mbid" | "name" | "sort_name" | "metadata_json">
>(
  "SELECT id, identity_key, mbid, name, sort_name, metadata_json FROM library_artists WHERE identity_key = ?",
);

const albumIdsByCreditedArtistMbidStmt = db.prepare<[string], { album_id: number }>(
  "SELECT album_id FROM library_album_credits WHERE artist_mbid = ?",
);

const sharedOnlyArtist = (
  library: IndexedLibrary,
  parsed: ParsedId,
  namedId?: number,
): LibraryArtist | undefined => {
  const row =
    namedId != null ? artistRowByIdStmt.get(namedId) : artistRowByIdentityStmt.get(parsed.key);
  if (!row?.mbid) return undefined;
  const artist: LibraryArtist = {
    id: row.id,
    identityKey: row.identity_key,
    mbid: row.mbid,
    name: row.name,
    sortName: row.sort_name,
    metadata: readLibraryMetadata(row.metadata_json),
    monitored: false,
    albumIds: [],
    sources: [],
    available: true,
  };
  return artistAlbums(library, artist).length > 0 ? artist : undefined;
};

const findCreditedArtistName = (library: IndexedLibrary, mbid: string): string | undefined => {
  for (const track of library.tracks) {
    const trackAlbum =
      track.albums
        .map(({ albumId }) => library.albumsById.get(albumId))
        .find((entry) => entry?.creditedArtistMbids?.includes(mbid)) ?? null;
    const matched = resolveMultiTrackArtists(library, track, trackAlbum).find(
      (entry) => entry.musicBrainzId === mbid,
    );
    if (matched?.name) return matched.name;
  }
  for (const album of library.albums) {
    const tagCredits = albumTagCredits(album);
    const index = tagCredits.mbids.indexOf(mbid);
    if (index !== -1 && tagCredits.names[index]) return tagCredits.names[index];
  }
  return undefined;
};

const creditedOnlyArtist = (mbid: string, viewer: Viewer) => {
  const albumIds = albumIdsByCreditedArtistMbidStmt.all(mbid).map((row) => row.album_id);
  if (!albumIds.length) return null;
  const library = indexFocusedLibrary(
    getLibraryForAlbumIds({ source: "all", availableOnly: true, ids: albumIds }),
    viewer,
  );
  if (!library.albums.length) return null;
  const name = findCreditedArtistName(library, mbid);
  const artist: LibraryArtist = {
    id: -1,
    identityKey: `mbid:${mbid}`,
    mbid,
    name: name || library.albums[0]?.albumArtist || "Unknown Artist",
    sortName: null,
    metadata: null,
    monitored: false,
    albumIds: [],
    sources: [],
    available: true,
  };
  return artistAlbums(library, artist).length > 0 ? toArtist(library, artist) : null;
};

const artistByNameStmt = db.prepare<[string], Pick<LibraryArtistsRow, "id" | "identity_key">>(
  "SELECT id, identity_key FROM library_artists WHERE name = ? COLLATE NOCASE ORDER BY id LIMIT 1",
);

function resolveArtistInFocusedLibrary(
  library: IndexedLibrary,
  parsed: { kind: "artist"; key: string },
  namedId: number | undefined,
) {
  return (
    findLibraryEntry(library, parsed) ||
    (namedId !== undefined ? library.artistsById.get(namedId) : undefined) ||
    (library.albums.length > 0 ? sharedOnlyArtist(library, parsed, namedId) : undefined)
  );
}

// Flow songs can name an artist before any of their music is in the Library.
function flowOnlyArtist(key: string, user?: SubsonicUser) {
  if (!key.startsWith("name:artist:")) return null;
  const id = idFor("artist", key);
  for (const flow of visibleFlows(user)) {
    for (const job of playlistJobs(flow)) {
      if (!isPlayableJob(job)) continue;
      const candidate = protocolArtist(null, job.artistName || "Unknown Artist");
      if (candidate.id === id) {
        return { ...candidate, coverArt: id, roles: ["artist"], albumCount: 0, album: [] };
      }
    }
  }
  return null;
}

export function getArtist(value: string, user?: SubsonicUser) {
  const parsed = parseId(value);
  if (parsed?.kind !== "artist") return null;
  const named = parsed.key.startsWith("name:artist:")
    ? artistByNameStmt.get(parsed.key.slice("name:artist:".length))
    : undefined;
  const rawLibrary = getLibraryForArtistReferences({
    source: "all",
    availableOnly: true,
    references: named ? [parsed.key, String(named.id)] : [parsed.key],
    includeSharedAlbums: true,
  });
  const extraTargets: [string, string][] = [["artist", parsed.key]];
  if (named && named.identity_key !== parsed.key) extraTargets.push(["artist", named.identity_key]);
  const viewer = viewerForLibrary(user, rawLibrary, { extraTargets });
  const library = indexFocusedLibrary(rawLibrary, viewer);
  const artist = resolveArtistInFocusedLibrary(library, parsed, named?.id);
  if (artist?.identityKey) return toArtist(library, artist);
  if (library.albums.length === 0 && parsed.key.startsWith("mbid:")) {
    return creditedOnlyArtist(parsed.key.slice("mbid:".length), viewerFor(user));
  }
  return flowOnlyArtist(parsed.key, user);
}

export function getAlbum(value: string, user?: SubsonicUser) {
  const parsed = parseId(value);
  if (parsed?.kind !== "album") return null;
  const rawLibrary = getLibraryForAlbumReferences({
    source: "all",
    availableOnly: true,
    references: [parsed.key],
    includeOtherCopies: true,
  });
  const library = indexFocusedLibrary(rawLibrary, viewerForLibrary(user, rawLibrary));
  const album = findLibraryEntry(library, parsed);
  return album?.identityKey ? toAlbum(library, album) : null;
}

const singlePathLoudness = (filePath: string | null | undefined) =>
  filePath ? (loudnessMapForPaths([filePath]).get(filePath) ?? null) : null;

const playlistEntryTasteKey = (
  playlist: NonNullable<ReturnType<typeof playlistJobFromId>>["playlist"],
  kind: string,
) =>
  playlistTasteKey(
    kind === "flow"
      ? { type: "flow", id: playlist.id }
      : playlistSourceIdentity(
          ("importSource" in playlist && browsePlaylistSource(playlist.importSource)) || playlist,
        ),
  );

function resolvePlaylistSongEntry(
  playlistEntry: NonNullable<ReturnType<typeof playlistJobFromId>>,
  user: SubsonicUser | undefined,
) {
  const { playlist, kind, job } = playlistEntry;
  const owned = findAvailableLibraryTrack(trackFromJob(job));
  const customArtwork = getCustomArtworkMap("playlist-track", [job.id]);
  const songKind = kind === "flow" ? "flow-song" : "shared-song";
  const targets: [string, string][] = [
    [songKind, playlistSongKey(songKind, playlist.id, job)],
    [songKind, `${playlist.id}:${job.id}`],
  ];
  if (owned) targets.push(["song", owned.track.identityKey]);
  const song = toPlaylistSong(
    playlist,
    kind,
    job,
    viewerForTargets(user, targets, Boolean(owned)),
    owned,
    customArtwork.get(String(job.id)) || null,
    matchedPlaylistTrack(playlist, job.id) ?? job,
    owned ? null : singlePathLoudness(job.finalPath),
  );
  return {
    song,
    playlistKey: playlistEntryTasteKey(playlist, kind),
    trackId: owned ? idFor("song", owned.track.identityKey) : song.id,
    entry: owned ? { trackId: owned.track.id } : { jobId: job.id },
    albumMbid: owned ? playlistCopyAlbum(owned, job)?.releaseGroupMbid : job.albumMbid,
    artistMbid: owned ? song.artists[0]?.musicBrainzId : job.artistMbid,
  };
}

export function resolveSong(value: string, user?: SubsonicUser) {
  const playlistEntry = playlistJobFromId(user, value);
  if (playlistEntry) return resolvePlaylistSongEntry(playlistEntry, user);

  const parsed = parseId(value);
  if (parsed?.kind !== "song") return null;
  const rawLibrary = getLibraryTrack({
    trackId: parsed.key,
    source: "all",
    availableOnly: true,
  });
  const library = indexFocusedLibrary(rawLibrary, viewerForLibrary(user, rawLibrary));
  const track = findLibraryEntry(library, parsed);
  if (!track?.identityKey) return null;
  const album = findCopyAlbum(library, track, parsed.albumId);
  const song = toSong(library, track, album);
  return {
    song,
    trackId: idFor("song", track.identityKey),
    entry: { trackId: track.id },
    albumMbid: album?.releaseGroupMbid,
    artistMbid: song.artists[0]?.musicBrainzId,
  };
}

export function getSong(value: string, user?: SubsonicUser) {
  return resolveSong(value, user)?.song ?? null;
}

const radioSeedFor = (parsed: ParsedId | null, artistOnly: boolean): RadioSeed | null => {
  if (parsed?.kind === "artist") {
    return parsed.key.startsWith("name:artist:")
      ? { artists: [{ name: parsed.key.slice("name:artist:".length) }] }
      : { artists: [{ id: parsed.key }] };
  }
  if (artistOnly) return null;
  if (parsed?.kind === "song") return { trackIds: [parsed.key] };
  if (parsed?.kind === "album") return { albumIds: [parsed.key] };
  return null;
};

export async function getSimilarSongs(
  value: string,
  { count, artistOnly = false }: { count?: string; artistOnly?: boolean },
  user: SubsonicUser,
) {
  const seed = radioSeedFor(parseId(value), artistOnly);
  if (!seed) return [];
  const userId = user && user.id > 0 ? user.id : null;
  const trackIds = await buildRadio({
    userId,
    user: user ?? undefined,
    seed,
    limit: normalizeLimit(count, 50),
  });
  const rawLibrary = getLibraryForTrackIds({ ids: trackIds, source: "all", availableOnly: true });
  const library = indexFocusedLibrary(rawLibrary, viewerForLibrary(user, rawLibrary));
  return trackIds.flatMap((trackId) => {
    const track = library.tracksById.get(trackId);
    return track ? [toSong(library, track)] : [];
  });
}

export function findUniqueLibrarySong(artist: string, title: string, user?: SubsonicUser) {
  if (!String(artist).trim() || !String(title).trim()) return null;
  const rawLibrary = getLibraryForTrackMatches({
    source: "all",
    availableOnly: true,
    titles: [String(title).trim()],
  });
  const library = indexFocusedLibrary(rawLibrary, viewerForLibrary(user, rawLibrary));
  const songs = library.tracks
    .map((track) => toSong(library, track))
    .filter(
      (song) =>
        song.artist.toLocaleLowerCase() === String(artist).trim().toLocaleLowerCase() &&
        song.title.toLocaleLowerCase() === String(title).trim().toLocaleLowerCase(),
    );
  return songs.length === 1 ? songs[0] : null;
}

export function getMusicDirectory(value: string, user?: SubsonicUser) {
  if (value === "root" || value === "1") {
    const rootId = value === "1" ? "1" : "root";
    return {
      id: rootId,
      name: "Aurral",
      child: listArtists(user).map((artist) => ({
        id: artist.id,
        parent: rootId,
        isDir: true,
        title: artist.name,
        artist: artist.name,
      })),
    };
  }
  const parsed = parseId(value);
  if (parsed?.kind === "artist") {
    const artist = getArtist(value, user);
    return artist
      ? { id: artist.id, name: artist.name, child: artist.album.map(toChildAlbum) }
      : null;
  }
  if (parsed?.kind === "album") {
    const album = getAlbum(value, user);
    return album ? { id: album.id, name: album.name, child: album.song } : null;
  }
  return null;
}

const pageSongs = (
  page: ReturnType<typeof getLibraryTrackPage>,
  library: IndexedLibrary,
): LibrarySong[] =>
  page.songs
    ? page.songs.flatMap(({ id, albumId }) => {
        const track = library.tracksById.get(id);
        return track ? [toSong(library, track, findCopyAlbum(library, track, albumId))] : [];
      })
    : library.tracks.map((track) => toSong(library, track));

export function searchLibrary(
  query: string,
  options: SubsonicQuery = {},
  user: RequestUser | null = null,
) {
  if (!includesAurralMusicFolder(options)) return { artist: [], album: [], song: [] };
  const needle = String(query || "")
    .trim()
    .toLocaleLowerCase();
  const result = getLibrarySearchPage({
    source: "all",
    availableOnly: true,
    query: needle,
    artistLimit: normalizeLimit(options.artistCount),
    artistOffset: normalizeOffset(options.artistOffset),
    albumLimit: normalizeLimit(options.albumCount),
    albumOffset: normalizeOffset(options.albumOffset),
    songLimit: normalizeLimit(options.songCount),
    songOffset: normalizeOffset(options.songOffset),
    songsPerAlbum: !needle,
  });
  const viewer = viewerForTargets(
    user,
    [
      ...result.artists.map((artist): [string, string] => ["artist", artist.identityKey]),
      ...result.albums.albums.map((album): [string, string] => ["album", album.identityKey]),
      ...result.tracks.tracks.map((track): [string, string] => ["song", track.identityKey]),
    ],
    result.tracks.tracks.length > 0,
  );
  const artistLibrary = indexFocusedLibrary(
    { artists: result.artists, albums: [], tracks: [] },
    viewer,
  );
  const albumLibrary = indexFocusedLibrary(result.albums, viewer);
  const trackLibrary = indexFocusedLibrary(result.tracks, viewer);
  return {
    artist: artistLibrary.artists.map((artist) => toArtistSummary(artist, artistLibrary)),
    album: albumLibrary.albums.map((album) => toAlbumSummary(albumLibrary, album)),
    song: needle
      ? trackLibrary.tracks.map((track) => toSong(trackLibrary, track))
      : pageSongs(result.tracks, trackLibrary),
  };
}

export function getRandomSongs(options: SubsonicQuery = {}, user: RequestUser | null = null) {
  if (!includesAurralMusicFolder(options)) return [];
  const page = getLibraryTrackPage({
    source: "all",
    availableOnly: true,
    genre: options.genre,
    fromYear: options.fromYear,
    toYear: options.toYear,
    limit: normalizeLimit(options.size, 10),
    random: true,
  });
  return pageSongs(page, indexFocusedLibrary(page, viewerForLibrary(user, page)));
}

export function getAlbumList(options: SubsonicQuery = {}, user: RequestUser | null = null) {
  if (!includesAurralMusicFolder(options)) return [];
  const type = String(options.type || "alphabeticalByName");
  const offset = normalizeOffset(options.offset);
  const limit = normalizeLimit(options.size);
  if (type === "starred") {
    return getStarred(user).album.slice(offset, offset + limit);
  }
  if (type === "frequent" || type === "recent")
    return getPlayedAlbums(type, user, { offset, limit });
  // Aurral does not currently store per-user ratings. Returning no albums is
  // accurate; falling through would falsely label an alphabetical list as rated.
  if (type === "highest") return [];
  const summaries = getLibraryAlbumSummaryPage({
    source: "all",
    availableOnly: true,
    type,
    genre: options.genre,
    fromYear: options.fromYear,
    toYear: options.toYear,
    offset,
    limit,
  });
  return toSubsonicAlbumSummaries(
    summaries,
    viewerForTargets(
      user,
      summaries.map((album) => ["album", album.identityKey]),
    ),
  );
}

export function getSongsByGenre(
  genre: string,
  options: SubsonicQuery = {},
  user: RequestUser | null = null,
) {
  if (!includesAurralMusicFolder(options)) return [];
  const target = String(genre || "")
    .trim()
    .toLocaleLowerCase();
  if (!target) return [];
  const page = getLibraryTrackPage({
    source: "all",
    availableOnly: true,
    genre: target,
    offset: normalizeOffset(options.offset),
    limit: normalizeLimit(options.count),
    perAlbum: true,
  });
  return pageSongs(page, indexFocusedLibrary(page, viewerForLibrary(user, page)));
}

export function getGenres() {
  return getLibraryGenres({ source: "all", availableOnly: true });
}

const getStarsStmt = db.prepare<[number], StarRow>(
  "SELECT entity_kind, entity_key, created_at FROM subsonic_stars WHERE user_id = ? ORDER BY created_at DESC, entity_kind, entity_key",
);
const preparePlayedAlbumsStmt = (orderBy: string) =>
  db.prepare<[number, number, number], Pick<LibraryAlbumsRow, "id">>(`
  SELECT album.id
  FROM play_album_stats AS played
  JOIN library_albums AS album
    ON album.identity_key = played.album_key
  WHERE played.user_id = ?
    AND EXISTS (
      SELECT 1
      FROM library_album_tracks AS album_track
      JOIN library_media_files AS media
        ON media.track_id = album_track.track_id
        AND (media.album_id = album_track.album_id OR media.album_id IS NULL)
      WHERE album_track.album_id = album.id
        AND media.available = 1
    )
  GROUP BY album.id
  ORDER BY ${orderBy},
    album.title COLLATE NOCASE,
    album.id
  LIMIT ? OFFSET ?
`);
const playedAlbumsStmts = {
  frequent: preparePlayedAlbumsStmt("SUM(played.play_count) DESC, MAX(played.last_played_at) DESC"),
  recent: preparePlayedAlbumsStmt("MAX(played.last_played_at) DESC"),
};
const addStarStmt = db.prepare(
  "INSERT OR IGNORE INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (?, ?, ?, ?)",
);
const removeStarStmt = db.prepare(
  "DELETE FROM subsonic_stars WHERE user_id = ? AND entity_kind = ? AND entity_key = ?",
);
function getPlayedAlbums(
  type: "frequent" | "recent",
  user: SubsonicUser,
  { offset, limit }: { offset: number; limit: number },
) {
  if (!user?.id || limit === 0) return [];
  const albumIds = playedAlbumsStmts[type].all(user.id, limit, offset).map((row) => row.id);
  if (!albumIds.length) return [];
  const summaries = getLibraryAlbumSummariesByIds({
    source: "all",
    availableOnly: true,
    ids: albumIds,
  });
  return toSubsonicAlbumSummaries(
    summaries,
    viewerForTargets(
      user,
      summaries.map((album) => ["album", album.identityKey]),
    ),
  );
}

const trackFromJob = (job: DownloadJob | null | undefined) => {
  if (!job) return null;
  const track = normalizePlaylistTrack({
    artistName: job.artistName,
    trackName: job.trackName,
    albumName: job.albumName,
    artistMbid: job.artistMbid,
    albumMbid: job.albumMbid,
    releaseMbid: job.releaseMbid,
    trackMbid: job.trackMbid,
    releaseYear: job.releaseYear,
    durationMs: job.durationMs,
    trackNumber: job.trackNumber,
    discNumber: job.discNumber,
    artistAliases: job.artistAliases,
  });
  return (
    track && {
      ...track,
      filePath: job.finalPath,
      albumTrackCount: job.albumTrackCount,
      albumTrackTitles: job.albumTrackTitles,
    }
  );
};

const resolvePlaylistSong = (
  user: PlaylistViewer,
  value: string,
  findPlaylist = playlistFromId,
) => {
  const parsed = parseId(value);
  if (!parsed || !["flow-song", "shared-song"].includes(parsed.kind)) return null;
  const separator = parsed.key.indexOf(":");
  if (separator < 1) return null;
  const kind = parsed.kind === "flow-song" ? "flow" : "shared";
  const playlist = findPlaylist(user, idFor(kind, parsed.key.slice(0, separator)));
  if (!playlist) return null;
  const key = parsed.key.slice(separator + 1);
  const job = jobForPlaylistSongKey(playlist, parsed.kind, key);
  if (!playlistOwnsJob(playlist, job) && job?.playlistType !== "library") return null;
  const track = trackFromJob(job);
  if (!track) return null;
  const matched = matchedPlaylistTrack(playlist, key);
  if (matched) {
    track.libraryTrackId = matched.libraryTrackId;
    track.libraryAlbumId = matched.libraryAlbumId;
    track.sourceVideoId = matched.sourceVideoId;
    track.sourceIsVideo = matched.sourceIsVideo;
    track.matchedFileId = matched.matchedFileId;
  }
  return { kind, playlist, job, track };
};

const libraryTrackIdsByKeysStmt = db
  .prepare<[string], number>(
    "SELECT id FROM library_tracks WHERE identity_key IN (SELECT value FROM json_each(?))",
  )
  .pluck();

const resolveSubsonicTracks = (user: SubsonicUser, values: readonly string[]) => {
  const results: ReturnType<typeof resolveSubsonicTrack>[] = Array.from(
    { length: values.length },
    () => null,
  );
  const songRequests: { index: number; parsed: { kind: "song"; key: string; albumId?: number } }[] =
    [];
  for (const [index, value] of values.entries()) {
    const playlistSong = resolvePlaylistSong(user, value);
    if (playlistSong) {
      results[index] = playlistSong;
      continue;
    }
    const parsed = parseId(value);
    if (parsed?.kind === "song") {
      songRequests.push({ index, parsed });
    }
  }
  if (!songRequests.length) return results;
  const keys = [...new Set(songRequests.map(({ parsed }) => parsed.key))];
  const ids = libraryTrackIdsByKeysStmt.all(JSON.stringify(keys));
  if (!ids.length) return results;
  const library = indexFocusedLibrary(
    getLibraryForTrackIds({ ids, source: "all", availableOnly: false }),
  );
  for (const { index, parsed } of songRequests) {
    const track = findLibraryEntry(library, parsed);
    const normalized = trackFromLibrary(
      library,
      track,
      findCopyAlbum(library, track, parsed.albumId),
    );
    results[index] = normalized ? { kind: "song", track: normalized, libraryTrack: track } : null;
  }
  return results;
};

const resolveSubsonicTrack = (user: SubsonicUser, value: string) => {
  const playlistSong = resolvePlaylistSong(user, value);
  if (playlistSong) return playlistSong;
  const parsed = parseId(value);
  if (parsed?.kind !== "song") return null;
  const library = indexFocusedLibrary(
    getLibraryTrack({
      trackId: parsed.key,
      source: "all",
      availableOnly: false,
    }),
  );
  const track = findLibraryEntry(library, parsed);
  const normalized = trackFromLibrary(
    library,
    track,
    findCopyAlbum(library, track, parsed.albumId),
  );
  return normalized ? { kind: "song", track: normalized, libraryTrack: track } : null;
};

const playlistSongKind = (playlistId: string) =>
  flowPlaylistConfig.getFlow(playlistId) ? "flow-song" : "shared-song";

export function playlistTrackFavoriteIds(playlistId: string, jobs: DownloadJob[]) {
  const kind = playlistSongKind(playlistId);
  const owned = resolveLibraryTracks(jobs.map(trackFromJob));
  return jobs.map((job, index) => {
    const libraryTrack = owned[index]?.track;
    return libraryTrack
      ? idFor("song", libraryTrack.identityKey)
      : playlistSongId(kind, playlistId, job);
  });
}

const copyPlaylistSongStarsStmt = db.prepare<[string, string, string]>(
  `INSERT OR IGNORE INTO subsonic_stars (user_id, entity_kind, entity_key, created_at)
   SELECT user_id, 'song', ?, created_at FROM subsonic_stars WHERE entity_kind = ? AND entity_key = ?`,
);
const deletePlaylistSongStarsStmt = db.prepare<[string, string]>(
  "DELETE FROM subsonic_stars WHERE entity_kind = ? AND entity_key = ?",
);

export function keepPlaylistStarsInLibrary(playlistId: string) {
  const kind = playlistSongKind(playlistId);
  const playlist = flowPlaylistConfig.getStaticPlaylist(playlistId);
  const jobs = playlist
    ? staticPlaylistJobs(playlist)
    : downloadTracker.getByPlaylistId(playlistId);
  const owned = resolveLibraryTracks(jobs.map(trackFromJob));
  db.transaction(() => {
    jobs.forEach((job, index) => {
      const identityKey = owned[index]?.track.identityKey;
      if (!identityKey) return;
      // A star written before flow song ids named the song still sits under the job id.
      for (const key of [playlistSongKey(kind, playlistId, job), `${playlistId}:${job.id}`]) {
        copyPlaylistSongStarsStmt.run(identityKey, kind, key);
        deletePlaylistSongStarsStmt.run(kind, key);
      }
    });
  })();
}

const songStarStmt = db.prepare<[string], { 1: number }>(
  "SELECT 1 FROM subsonic_stars WHERE entity_kind = 'song' AND entity_key = ? LIMIT 1",
);

// A favorited song may have its only file in a flow folder that a reset deletes.
export async function keepStarredFlowSongs(flowId: string) {
  if (!flowPlaylistConfig.getFlow(flowId)) return;
  const jobs = downloadTracker
    .getByPlaylistId(flowId)
    .filter((job) => job.status === "done" && job.finalPath && isFlowsPath(job.finalPath));
  const tracks = jobs.map(trackFromJob);
  const found = resolveLibraryTracks(tracks);
  for (const [index, job] of jobs.entries()) {
    const track = tracks[index];
    const finalPath = job.finalPath;
    const song = found[index]?.track;
    if (!track || !finalPath || !song || !songStarStmt.get(song.identityKey)) continue;
    // Already kept: the Library has its own copy, or already claims this file.
    const claimed = downloadTracker
      .getDoneByFinalPath(finalPath)
      .some((other) => other.playlistType === "library");
    // Only this song's own files count: a title match on another album is a different song.
    const owned = song.files.some(
      (file) => file.available && file.source !== "flow" && file.source !== "friend",
    );
    if (owned || claimed) continue;
    // The reset moves a file that a Library job claims out of the flow folder.
    const id = downloadTracker.addJob(track, "library", {
      saved: true,
      cause: { kind: "request", playlistId: null },
    });
    if (!id || !downloadTracker.setDone(id, finalPath, job.albumName)) {
      throw new Error("Could not keep a favorite song");
    }
  }
}

const findAvailableLibraryTrack = (track: ReturnType<typeof trackFromJob>) =>
  resolveLibraryTracks([track])[0];

// Map playlist-song star rows to their library song row when the entry is a library track.
const libraryStarRows = <T extends StarKey>(
  user: PlaylistViewer | ((row: T) => PlaylistViewer),
  rows: T[],
) => {
  // Favorite counts can include multiple viewers with different access to the same playlist.
  const playlists = new Map<string, ReturnType<typeof playlistFromId>>();
  const findPlaylist: typeof playlistFromId = (viewer, id) => {
    const key = `${viewer?.id}:${viewer?.role}:${id}`;
    if (!playlists.has(key)) playlists.set(key, playlistFromId(viewer, id));
    return playlists.get(key) ?? null;
  };
  const playlistSongs = rows.map((row) =>
    ["flow-song", "shared-song"].includes(row.entity_kind)
      ? resolvePlaylistSong(
          typeof user === "function" ? user(row) : user,
          idFor(row.entity_kind, row.entity_key),
          findPlaylist,
        )
      : null,
  );
  const resolved = resolveLibraryTracks(playlistSongs.map((song) => song?.track || null));
  return rows.map((row, index) => {
    const libraryTrack = resolved[index]?.track;
    return libraryTrack
      ? { ...row, entity_kind: "song", entity_key: libraryTrack.identityKey }
      : row;
  });
};

const refreshSubsonicPlaylist = (playlistId: string) => {
  playlistManager.requestPlaylistSync([playlistId]);
  playlistManager.scheduleScanLibrary();
};

const normalizeStaticPlaylistId = (value: unknown) => {
  const parsed = parseId(value);
  return parsed?.kind === "shared" ? parsed.key : String(value || "").trim();
};

const replaceSubsonicPlaylistTracks = async (
  user: SubsonicUser,
  playlist: StaticPlaylist,
  tracks: PlaylistTrackInput[],
  updates: StaticPlaylistUpdates = {},
) => {
  if (!flowPlaylistConfig.canUserAccessStaticPlaylist(user, playlist)) return null;
  const linked = await linkTracksToLibrary(
    tracks.map(normalizePlaylistTrack).filter((track) => track !== null),
    { startedByPlaylist: playlist.id, download: hasPermission(user, "addAlbum"), requester: user },
  );
  let removedJobIds: (string | undefined)[] = [];
  const updated = await withPlaylistMutationLock(playlist.id, () => {
    const current = flowPlaylistConfig.getStaticPlaylist(playlist.id);
    if (!current) return null;
    const kept = new Set(linked.tracks.map((track) => track.canonicalJobId));
    removedJobIds = current.tracks
      .map((track) => track.canonicalJobId)
      .filter((jobId) => !kept.has(jobId));
    return linked.commit(() =>
      flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
        ...updates,
        tracks: linked.tracks,
        actorUserId: user?.id ?? null,
      }),
    );
  }).catch(async (error: unknown) => {
    await discardLibraryJobs(linked.createdJobIds);
    throw error;
  });
  if (!updated) {
    await discardLibraryJobs(linked.createdJobIds);
    return null;
  }
  await releaseLibraryJobs(playlist.id, removedJobIds);
  refreshSubsonicPlaylist(playlist.id);
  return updated;
};

export async function createSubsonicPlaylist(
  user: SubsonicUser,
  { name, songIds = [] }: { name?: string; songIds?: string[] } = {},
) {
  if (!user || !hasPermission(user, "accessPlaylists")) return null;
  const safeName = String(name || "").trim();
  if (!safeName) return null;
  const resolved = resolveSubsonicTracks(user, songIds);
  const tracks = resolved.flatMap((entry) => (entry ? [entry.track] : []));
  if (tracks.length !== resolved.length) return null;
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    id: randomUUID(),
    name: safeName,
    ownerUserId: user.id,
    tracks: [],
  });
  try {
    const updated = await replaceSubsonicPlaylistTracks(user, playlist, tracks);
    if (!updated) flowPlaylistConfig.deleteStaticPlaylist(playlist.id);
    return updated;
  } catch (error) {
    flowPlaylistConfig.deleteStaticPlaylist(playlist.id);
    throw error;
  }
}

const playlistEditError = (code: string, message: string) =>
  Object.assign(new Error(message), { code });

const allowedUsers = (playlist: Pick<StaticPlaylist, "memberUserIds">) =>
  listPlaylistMembers(playlist).map((member) => member.username);

const ownerOnlyEdit = () =>
  playlistEditError("SUBSONIC_PLAYLIST_READ_ONLY", "Only the playlist owner can change this");

const subsonicEditChangesMetadata = (
  playlist: StaticPlaylist,
  name: string | undefined,
  comment: string | undefined,
) =>
  (name !== undefined && String(name || "").trim() !== playlist.name) ||
  (comment !== undefined && (String(comment || "").trim() || null) !== playlist.description);

const subsonicEditChangesTracks = (options: {
  songIds?: string[];
  songIdsToAdd?: string[];
  songIndexesToRemove?: (string | number)[];
}) =>
  options.songIds !== undefined ||
  Boolean(options.songIdsToAdd?.length) ||
  Boolean(options.songIndexesToRemove?.length);

function validateSubsonicPlaylistEdit(
  user: SubsonicUser,
  playlist: StaticPlaylist,
  options: {
    name?: string;
    comment?: string;
    songIds?: string[];
    songIdsToAdd?: string[];
    songIndexesToRemove?: (string | number)[];
  },
) {
  if (
    subsonicEditChangesMetadata(playlist, options.name, options.comment) &&
    !flowPlaylistConfig.canUserManageStaticPlaylist(user, playlist)
  ) {
    throw ownerOnlyEdit();
  }
  if (subsonicEditChangesTracks(options) && isSyncedStaticPlaylist(playlist)) {
    throw playlistEditError("SUBSONIC_PLAYLIST_READ_ONLY", "Synced playlists are read-only");
  }
  if (options.songIds !== undefined && playlist.memberUserIds) {
    throw playlistEditError(
      "SUBSONIC_PLAYLIST_READ_ONLY",
      "Add or remove songs on a playlist with collaborators",
    );
  }
}

function selectRemovedPlaylistEntries(
  visibleEntries: ReturnType<typeof playlistJobEntries>,
  songIds: string[] | undefined,
  songIndexesToRemove: (string | number)[],
) {
  if (songIds !== undefined) return visibleEntries;
  return [...new Set(songIndexesToRemove)].map((index) => {
    const entry =
      typeof index === "number" && Number.isInteger(index) ? visibleEntries[index] : null;
    if (!entry) {
      throw playlistEditError(
        "SUBSONIC_PLAYLIST_ENTRY_NOT_FOUND",
        `Playlist has no song at index ${index}`,
      );
    }
    return entry;
  });
}

function buildStaticPlaylistMetadataUpdates(
  name: string | undefined,
  comment: string | undefined,
): StaticPlaylistUpdates {
  const updates: StaticPlaylistUpdates = {};
  if (name !== undefined) updates.name = String(name || "").trim();
  if (comment !== undefined) updates.description = String(comment || "").trim() || null;
  return updates;
}

export async function updateSubsonicPlaylist(
  user: SubsonicUser,
  {
    playlistId,
    name,
    comment,
    songIds,
    songIdsToAdd = [],
    songIndexesToRemove = [],
  }: {
    playlistId?: string;
    name?: string;
    comment?: string;
    songIds?: string[];
    songIdsToAdd?: string[];
    songIndexesToRemove?: (string | number)[];
  } = {},
) {
  return withLock("playlist-operation", async () => {
    if (parseId(playlistId)?.kind === "flow" && playlistFromId(user, playlistId)) {
      throw playlistEditError("SUBSONIC_PLAYLIST_READ_ONLY", "Flows are read-only");
    }
    const playlist = flowPlaylistConfig.getStaticPlaylistForUser(
      user,
      normalizeStaticPlaylistId(playlistId),
    );
    if (!playlist || !hasPermission(user, "accessPlaylists")) return null;
    validateSubsonicPlaylistEdit(user, playlist, {
      name,
      comment,
      songIds,
      songIdsToAdd,
      songIndexesToRemove,
    });
    const visibleEntries = playlistJobEntries(playlist).filter(({ job }) => isPlayableJob(job));
    const removedEntries = selectRemovedPlaylistEntries(
      visibleEntries,
      songIds,
      songIndexesToRemove,
    );
    const resolvedAdds = resolveSubsonicTracks(user, songIds ?? songIdsToAdd);
    if (!resolvedAdds.every((entry) => entry !== null)) return null;
    const removedIndexes = new Set(removedEntries.map(({ trackIndex }) => trackIndex));
    const keptTracks =
      songIds !== undefined ? [] : playlist.tracks.filter((_, index) => !removedIndexes.has(index));
    const nextTracks = [...keptTracks, ...resolvedAdds.map((entry) => entry.track)];
    return replaceSubsonicPlaylistTracks(
      user,
      playlist,
      nextTracks,
      buildStaticPlaylistMetadataUpdates(name, comment),
    );
  });
}

export async function deleteSubsonicPlaylist(user: SubsonicUser, playlistId: string) {
  const playlist = flowPlaylistConfig.getStaticPlaylistForUser(
    user,
    normalizeStaticPlaylistId(playlistId),
  );
  if (!playlist || !hasPermission(user, "accessPlaylists")) return false;
  if (!flowPlaylistConfig.canUserManageStaticPlaylist(user, playlist)) throw ownerOnlyEdit();
  return processPlaylistOperation({
    kind: "static-playlist-delete",
    playlistId: playlist.id,
  });
}

const starTarget = (value: unknown) => {
  const parsed = parseId(value);
  return parsed && ["artist", "album", "song", "flow-song", "shared-song"].includes(parsed.kind)
    ? parsed
    : null;
};

export function star(user: SubsonicUser, value: string) {
  return starMany(user, [value]);
}

function resolveStarTargets(user: SubsonicUser, values: string[], skipLibraryValidation: boolean) {
  const starTargets = values.map(starTarget);
  const parsed = starTargets.flatMap((target) => (target ? [target] : []));
  if (!starTargets.length || parsed.length !== starTargets.length || !user?.id) return null;
  const playlistSongs = parsed.map((target, index) => {
    if (!["flow-song", "shared-song"].includes(target.kind)) return null;
    const song = resolvePlaylistSong(user, idFor(target.kind, target.key));
    // A file-specific playlist ID can disappear while the Library song stays starred.
    if (!song?.track.matchedFileId || !song.track.libraryTrackId) return song;
    const row = libraryTrackKey.get(song.track.libraryTrackId);
    if (row) parsed[index] = { kind: "song", key: row.identity_key };
    return null;
  });
  const libraryTargets = parsed
    .filter((target) => ["artist", "album", "song"].includes(target.kind))
    .map((target) => idFor(target.kind, target.key));
  const libraryTargetKeys = skipLibraryValidation
    ? null
    : getLibraryFavoriteTargetKeys(libraryTargets);
  if (libraryTargetKeys && libraryTargets.some((target) => !libraryTargetKeys.has(target))) {
    return null;
  }
  const missingPlaylistSong = parsed.some(
    (target, index) => ["flow-song", "shared-song"].includes(target.kind) && !playlistSongs[index],
  );
  if (missingPlaylistSong) return null;
  return { parsed, playlistSongs, userId: user.id };
}

export async function starMany(
  user: SubsonicUser,
  values: string[],
  { skipLibraryValidation = false }: { skipLibraryValidation?: boolean } = {},
) {
  const resolved = resolveStarTargets(user, values, skipLibraryValidation);
  if (!resolved) return false;
  const { parsed, playlistSongs, userId } = resolved;
  const linked = await linkTracksToLibrary(
    playlistSongs.flatMap((song) => (song ? [song.track] : [])),
    { startedByPlaylist: null, download: hasPermission(user, "addAlbum"), requester: user },
  );
  if (linked.tracks.some((track) => !track.canonicalJobId && !track.libraryTrackId)) {
    await discardLibraryJobs(linked.createdJobIds);
    return false;
  }
  const canonicalTargets = libraryStarRows(
    user,
    parsed.map((target) => ({ entity_kind: target.kind, entity_key: target.key })),
  );
  const addedSongs = new Set<string>();
  try {
    linked.commit(() => {
      keepSongsInLibrary(parsed.flatMap((target) => (target.kind === "song" ? [target.key] : [])));
      let changed = false;
      for (const [index, target] of parsed.entries()) {
        if (addStarStmt.run(userId, target.kind, target.key, Date.now()).changes > 0) {
          changed = true;
          const canonical = canonicalTargets[index];
          if (canonical?.entity_kind === "song") addedSongs.add(canonical.entity_key);
        }
      }
      if (changed) touchStars(userId);
    });
  } catch (error) {
    await discardLibraryJobs(linked.createdJobIds);
    throw error;
  }
  if (addedSongs.size) void forwardFavoriteFeedback(userId, [...addedSongs], 1);
  return true;
}

export function unstar(user: SubsonicUser, value: string) {
  return unstarMany(user, [value]);
}

export function unstarMany(user: SubsonicUser, values: string[]) {
  const starTargets = values.map(starTarget);
  const parsed = starTargets.flatMap((target) => (target ? [target] : []));
  if (!starTargets.length || parsed.length !== starTargets.length || !user?.id) return false;
  const targetRows = parsed.map((target) => ({ entity_kind: target.kind, entity_key: target.key }));
  const targetKeys = new Set(
    [...targetRows, ...libraryStarRows(user, targetRows)].map(
      (entry) => `${entry.entity_kind}:${entry.entity_key}`,
    ),
  );
  const rows = starredRows(user);
  const libraryRows = libraryStarRows(user, rows);
  const clearedSongs = new Set<string>();
  const removed: { id: string; starredAt: number }[] = [];
  const removeStars = db.transaction(() => {
    rows.forEach((row, index) => {
      const libraryRow = libraryRows[index];
      if (
        (targetKeys.has(`${row.entity_kind}:${row.entity_key}`) ||
          (libraryRow !== undefined &&
            targetKeys.has(`${libraryRow.entity_kind}:${libraryRow.entity_key}`))) &&
        removeStarStmt.run(user.id, row.entity_kind, row.entity_key).changes > 0
      ) {
        const canonical = libraryRows[index] ?? row;
        if (canonical.entity_kind === "song") clearedSongs.add(canonical.entity_key);
        removed.push({
          id: idFor(row.entity_kind, row.entity_key),
          starredAt: Number(row.created_at) || Date.now(),
        });
      }
    });
    if (removed.length) touchStars(user.id);
  });
  removeStars();
  if (clearedSongs.size) void forwardFavoriteFeedback(user.id, [...clearedSongs], 0);
  return removed;
}

const upsertRatingStmt = db.prepare<[number, string, string, number, number]>(
  `INSERT INTO subsonic_ratings (user_id, entity_kind, entity_key, rating, updated_at)
   VALUES (?, ?, ?, ?, ?)
   ON CONFLICT(user_id, entity_kind, entity_key)
   DO UPDATE SET rating = excluded.rating, updated_at = excluded.updated_at`,
);
const deleteRatingStmt = db.prepare<[number, string, string]>(
  "DELETE FROM subsonic_ratings WHERE user_id = ? AND entity_kind = ? AND entity_key = ?",
);

export function setRating(user: SubsonicUser, value: string, rating: number) {
  const target = starTarget(value);
  if (!target || !user?.id) return false;
  const [row] = libraryStarRows(user, [{ entity_kind: target.kind, entity_key: target.key }]);
  if (!row || !["artist", "album", "song"].includes(row.entity_kind)) return false;
  const id = idFor(row.entity_kind, row.entity_key);
  if (!getLibraryFavoriteTargetKeys([id]).has(id)) return false;
  db.transaction(() => {
    const changes = rating
      ? upsertRatingStmt.run(user.id, row.entity_kind, row.entity_key, rating, Date.now()).changes
      : deleteRatingStmt.run(user.id, row.entity_kind, row.entity_key).changes;
    if (changes) touchStars(user.id);
  })();
  return true;
}

const starEntriesSchema = v.fallback(
  v.array(
    v.fallback(
      v.looseObject({ id: v.optional(v.unknown()), starredAt: v.optional(v.unknown()) }),
      {},
    ),
  ),
  [],
);

export function restoreStars(user: SubsonicUser, entries: unknown) {
  const parsed = v.parse(starEntriesSchema, entries).map((entry) => ({
    target: starTarget(entry.id),
    starredAt: Number(entry.starredAt),
  }));
  const restorable = parsed.flatMap(({ target, starredAt }) =>
    target && Number.isSafeInteger(starredAt) && starredAt > 0 ? [{ target, starredAt }] : [],
  );
  if (!parsed.length || !user?.id || restorable.length !== parsed.length) {
    return false;
  }
  const canonicalTargets = libraryStarRows(
    user,
    restorable.map(({ target }) => ({ entity_kind: target.kind, entity_key: target.key })),
  );
  const restoredSongs = new Set<string>();
  const addStars = db.transaction(() => {
    let changed = false;
    for (const [index, { target, starredAt }] of restorable.entries()) {
      if (addStarStmt.run(user.id, target.kind, target.key, starredAt).changes > 0) {
        changed = true;
        const canonical = canonicalTargets[index];
        if (canonical?.entity_kind === "song") restoredSongs.add(canonical.entity_key);
      }
    }
    if (changed) touchStars(user.id);
  });
  addStars();
  if (restoredSongs.size) void forwardFavoriteFeedback(user.id, [...restoredSongs], 1);
  return true;
}

export type ImportedFavorite = { mbid: string; starredAt: number } & (
  | { kind: "artist"; artist: string }
  | { kind: "album"; album: string; artist: string }
  | { kind: "song"; title: string; artist: string; album: string; durationMs: number | undefined }
);

const favoriteArtistsStmt = db.prepare<
  [],
  Pick<LibraryArtistsRow, "identity_key" | "mbid" | "name">
>("SELECT identity_key, mbid, name FROM library_artists ORDER BY id");
const favoriteAlbumsStmt = db.prepare<
  [],
  Pick<
    LibraryAlbumsRow,
    "identity_key" | "mbid" | "release_group_mbid" | "title" | "album_artist"
  > & {
    artist_name: string;
  }
>(
  `SELECT album.identity_key, album.mbid, album.release_group_mbid, album.title, album.album_artist,
     artist.name AS artist_name
   FROM library_albums AS album
   JOIN library_artists AS artist ON artist.id = album.artist_id
   ORDER BY album.id`,
);

const nameKey = (...names: (string | null | undefined)[]) => {
  const keys = names.map(libraryNameKey);
  return keys.every(Boolean) ? keys.join("\u0000") : null;
};

const indexByKeys = <T extends { identity_key: string }>(
  rows: T[],
  keys: (row: T) => (string | null | undefined)[],
) => {
  const index = new Map<string, string>();
  for (const row of rows) {
    for (const key of keys(row)) if (key && !index.has(key)) index.set(key, row.identity_key);
  }
  return index;
};

// Favorites from another server become this user's own stars, matched by MusicBrainz ID and
// then by name. Anything not in the library is skipped and counted.
export function importFavorites(userId: number, favorites: ImportedFavorite[]) {
  const artists = favorites.some((favorite) => favorite.kind === "artist")
    ? indexByKeys(favoriteArtistsStmt.all(), (row) => [row.mbid, nameKey(row.name)])
    : new Map<string, string>();
  const albums = favorites.some((favorite) => favorite.kind === "album")
    ? indexByKeys(favoriteAlbumsStmt.all(), (row) => [
        row.mbid,
        row.release_group_mbid,
        nameKey(row.artist_name, row.title),
        nameKey(row.album_artist, row.title),
      ])
    : new Map<string, string>();
  const songs = favorites.filter((favorite) => favorite.kind === "song");
  const songKeys = new Map(
    resolveLibraryTracks(songs).map((match, index) => [songs[index], match?.track.identityKey]),
  );
  const matches = favorites.flatMap((favorite) => {
    let key: string | undefined;
    if (favorite.kind === "artist") {
      key = artists.get(favorite.mbid) || artists.get(nameKey(favorite.artist) ?? "");
    } else if (favorite.kind === "album") {
      key = albums.get(favorite.mbid) || albums.get(nameKey(favorite.artist, favorite.album) ?? "");
    } else {
      key = songKeys.get(favorite);
    }
    return key ? [{ kind: favorite.kind, key, starredAt: favorite.starredAt }] : [];
  });
  const addStars = db.transaction(() => {
    let added = 0;
    for (const { kind, key, starredAt } of matches) {
      added += addStarStmt.run(userId, kind, key, starredAt).changes;
    }
    if (added) touchStars(userId);
    return added;
  });
  return { added: addStars(), missing: favorites.length - matches.length };
}

const starredRows = (user: SubsonicUser): StarRow[] => (user?.id ? getStarsStmt.all(user.id) : []);

const starredAtFromRows = (rows: StarRow[]) => {
  const starredAt = new Map<string, string>();
  for (const row of rows.toReversed()) {
    const key = `${row.entity_kind}:${row.entity_key}`;
    if (!starredAt.has(key)) {
      starredAt.set(key, new Date(Number(row.created_at) || Date.now()).toISOString());
    }
  }
  return starredAt;
};

// Star timestamps keyed by protocol id, with playlist-song stars resolved to their library track.
const starredAtFor = (user: SubsonicUser) =>
  starredAtFromRows(libraryStarRows(user, starredRows(user)));

const ratingsStmt = db.prepare<
  [number],
  Pick<SubsonicRatingsRow, "entity_kind" | "entity_key"> & {
    average: number;
    user_rating: number | null;
  }
>(
  `SELECT entity_kind, entity_key, AVG(rating) AS average,
     MAX(CASE WHEN user_id = ? THEN rating END) AS user_rating
   FROM subsonic_ratings
   GROUP BY entity_kind, entity_key`,
);

const hasRatingsStmt = db.prepare<[], { found: number }>(
  "SELECT 1 AS found FROM subsonic_ratings LIMIT 1",
);

const ratingsFor = (user: SubsonicUser) => {
  if (!hasRatingsStmt.get()?.found) return new Map<string, Rating>();
  return new Map(
    ratingsStmt.all(user?.id ?? 0).map((row): [string, Rating] => [
      `${row.entity_kind}:${row.entity_key}`,
      {
        ...(row.user_rating && { userRating: row.user_rating }),
        averageRating: Math.round(row.average * 100) / 100,
      },
    ]),
  );
};

const kindStarsStmt = db.prepare<[number, string], StarRow>(
  "SELECT entity_kind, entity_key, created_at FROM subsonic_stars WHERE user_id = ? AND entity_kind = ? ORDER BY created_at DESC, entity_key",
);

const multiKindStarsStmt = db.prepare<
  [number, string, number, string, number, string, number, number],
  StarRow
>(`
  SELECT entity_kind, entity_key, created_at FROM subsonic_stars
  WHERE user_id = ? AND entity_kind = 'artist' AND entity_key IN (SELECT value FROM json_each(?))
  UNION ALL
  SELECT entity_kind, entity_key, created_at FROM subsonic_stars
  WHERE user_id = ? AND entity_kind = 'album' AND entity_key IN (SELECT value FROM json_each(?))
  UNION ALL
  SELECT entity_kind, entity_key, created_at FROM subsonic_stars
  WHERE user_id = ? AND entity_kind = 'song' AND entity_key IN (SELECT value FROM json_each(?))
  UNION ALL
  SELECT entity_kind, entity_key, created_at FROM subsonic_stars
  WHERE user_id = ? AND ? AND entity_kind IN ('flow-song', 'shared-song')
`);

const kindStarsInStmt = db.prepare<[number, string, string], StarRow>(
  `SELECT entity_kind, entity_key, created_at FROM subsonic_stars
   WHERE user_id = ? AND entity_kind = ? AND entity_key IN (SELECT value FROM json_each(?))`,
);

const viewerFor = (user: SubsonicUser): Viewer => ({
  userId: user?.id ?? null,
  starredAt: starredAtFor(user),
  ratings: ratingsFor(user),
});

const viewerForKind = (user: SubsonicUser, kind: string): Viewer => ({
  userId: user?.id ?? null,
  starredAt: user?.id ? starredAtFromRows(kindStarsStmt.all(user.id, kind)) : new Map(),
  ratings: ratingsFor(user),
});

function partitionStarTargets(
  targets: readonly [string, string][],
  includePlaylistSongStars: boolean,
) {
  const artists: string[] = [];
  const albums: string[] = [];
  const songs: string[] = [];
  const other = new Map<string, string[]>();
  for (const [kind, key] of targets) {
    if (kind === "artist") artists.push(key);
    else if (kind === "album") albums.push(key);
    else if (kind === "song") songs.push(key);
    else if (!includePlaylistSongStars || (kind !== "flow-song" && kind !== "shared-song")) {
      const list = other.get(kind);
      if (list) list.push(key);
      else other.set(kind, [key]);
    }
  }
  return { artists, albums, songs, other };
}

const compareStarRows = (a: StarRow, b: StarRow) =>
  b.created_at - a.created_at ||
  a.entity_kind.localeCompare(b.entity_kind) ||
  a.entity_key.localeCompare(b.entity_key);

function queryTargetStars(
  userId: number,
  targets: readonly [string, string][],
  includePlaylistSongStars: boolean,
) {
  const { artists, albums, songs, other } = partitionStarTargets(targets, includePlaylistSongStars);
  const rows = multiKindStarsStmt.all(
    userId,
    artists.length ? JSON.stringify(artists) : "[]",
    userId,
    albums.length ? JSON.stringify(albums) : "[]",
    userId,
    songs.length ? JSON.stringify(songs) : "[]",
    userId,
    includePlaylistSongStars ? 1 : 0,
  );
  for (const [kind, keys] of other) {
    rows.push(...kindStarsInStmt.all(userId, kind, JSON.stringify(keys)));
  }
  if (rows.length > 1) rows.sort(compareStarRows);
  return rows;
}

const viewerForTargets = (
  user: SubsonicUser,
  targets: readonly [string, string][],
  includePlaylistSongStars = false,
): Viewer => {
  if (!user?.id || !targets.length) {
    return { userId: user?.id ?? null, starredAt: new Map(), ratings: ratingsFor(user) };
  }
  const rows = queryTargetStars(user.id, targets, includePlaylistSongStars);
  return {
    userId: user.id,
    starredAt: starredAtFromRows(includePlaylistSongStars ? libraryStarRows(user, rows) : rows),
    ratings: ratingsFor(user),
  };
};

const viewerForLibrary = (
  user: SubsonicUser,
  library: {
    artists: readonly { identityKey: string }[];
    albums: readonly { identityKey: string }[];
    tracks: readonly { identityKey: string }[];
  },
  { extraTargets = [] }: { extraTargets?: readonly [string, string][] } = {},
): Viewer =>
  viewerForTargets(
    user,
    [
      ...extraTargets,
      ...library.artists.map((artist): [string, string] => ["artist", artist.identityKey]),
      ...library.albums.map((album): [string, string] => ["album", album.identityKey]),
      ...library.tracks.map((track): [string, string] => ["song", track.identityKey]),
    ],
    library.tracks.length > 0,
  );

export function getLibraryStars(user: SubsonicUser) {
  const keys = new Set<string>();
  const favorites: LibraryFavorites = { artist: new Map(), album: new Map(), song: new Map() };
  for (const row of libraryStarRows(user, starredRows(user)).toReversed()) {
    keys.add(`${row.entity_kind}:${row.entity_key}`);
    const kind = row.entity_kind;
    if (kind !== "artist" && kind !== "album" && kind !== "song") continue;
    if (!favorites[kind].has(row.entity_key)) favorites[kind].set(row.entity_key, row.created_at);
  }
  return { keys, favorites };
}

type PageEntities = readonly { identityKey: string }[];

const entityKeysJson = (entities: PageEntities | undefined) =>
  entities?.length ? JSON.stringify(entities.map(({ identityKey }) => identityKey)) : "[]";

function addPlaylistTrackStars(
  user: SubsonicUser,
  playlistStars: StarKey[],
  tracks: PageEntities,
  result: Set<string>,
) {
  const wantedTracks = new Set(tracks.map(({ identityKey }) => identityKey));
  for (const row of libraryStarRows(user, playlistStars)) {
    if (row.entity_kind === "song" && wantedTracks.has(row.entity_key)) {
      result.add(`song:${row.entity_key}`);
    }
  }
}

export function getLibraryPageStars(
  user: SubsonicUser,
  page: { artists: PageEntities; albums: PageEntities; tracks?: PageEntities },
) {
  if (!user?.id) return user ? new Set<string>() : null;
  const result = new Set<string>();
  const playlistStars: StarKey[] = [];
  for (const row of multiKindStarsStmt.all(
    user.id,
    entityKeysJson(page.artists),
    user.id,
    entityKeysJson(page.albums),
    user.id,
    entityKeysJson(page.tracks),
    user.id,
    page.tracks?.length ? 1 : 0,
  )) {
    if (row.entity_kind === "flow-song" || row.entity_kind === "shared-song") {
      playlistStars.push(row);
    } else {
      result.add(`${row.entity_kind}:${row.entity_key}`);
    }
  }
  // Older playlist stars can resolve to a Library song even when their keys differ.
  if (playlistStars.length && page.tracks?.length) {
    addPlaylistTrackStars(user, playlistStars, page.tracks, result);
  }
  return result;
}

const favoriteTrackKeys = db.prepare<
  [number, string],
  Pick<LibraryTracksRow, "id" | "identity_key"> & { starred: number }
>(`
  SELECT t.id, t.identity_key, s.user_id IS NOT NULL AS starred
  FROM library_tracks t
  LEFT JOIN subsonic_stars s ON s.user_id = ? AND s.entity_kind = 'song' AND s.entity_key = t.identity_key
  WHERE t.id IN (SELECT value FROM json_each(?))
`);

const playlistSongStars = db.prepare<[number], StarKey>(
  "SELECT entity_kind, entity_key FROM subsonic_stars WHERE user_id=? AND entity_kind IN ('flow-song', 'shared-song')",
);

const trackStars = db.prepare<[string], Pick<UsersRow, "id" | "role"> & StarKey>(`
  SELECT u.id, u.role, s.entity_kind, s.entity_key
  FROM users u CROSS JOIN subsonic_stars s ON s.user_id = u.id
  WHERE s.entity_kind = 'song' AND s.entity_key = ?
  UNION ALL
  SELECT u.id, u.role, s.entity_kind, s.entity_key
  FROM users u CROSS JOIN subsonic_stars s ON s.user_id = u.id
  WHERE s.entity_kind IN ('flow-song', 'shared-song')
`);

export function getTrackFavoriteCounts(identityKey: string, userId: number) {
  const stars = libraryStarRows((row) => row, trackStars.all(identityKey));
  const users = new Set(
    stars
      .filter((star) => star.entity_kind === "song" && star.entity_key === identityKey)
      .map((star) => star.id),
  );
  const favoritedByMe = users.delete(userId);
  return { favoritedByMe, otherFavorites: users.size };
}

export function getTrackFavorites(user: RequestUser, ids: number[]) {
  const playlistStars = libraryStarRows(user, playlistSongStars.all(user.id));
  const songs = new Set(
    playlistStars.filter((row) => row.entity_kind === "song").map((row) => row.entity_key),
  );
  return Object.fromEntries(
    favoriteTrackKeys
      .all(user.id, JSON.stringify(ids))
      .map(({ id, identity_key, starred }) => [
        id,
        { id: idFor("song", identity_key), active: !!starred || songs.has(identity_key) },
      ]),
  );
}

const starredArtistsByKeysStmt = db.prepare<
  [string],
  Pick<LibraryArtistsRow, "id" | "identity_key" | "mbid" | "name" | "sort_name"> & {
    album_count: number;
  }
>(`
  SELECT artist.id, artist.identity_key, artist.mbid, artist.name, artist.sort_name,
         COUNT(DISTINCT album.id) AS album_count
  FROM library_artists AS artist
  JOIN library_albums AS album ON album.artist_id = artist.id
  WHERE artist.identity_key IN (SELECT value FROM json_each(?))
    AND EXISTS (
      SELECT 1
      FROM library_album_tracks AS album_track
      JOIN library_media_files AS media
        ON media.track_id = album_track.track_id
        AND (media.album_id = album_track.album_id OR media.album_id IS NULL)
      WHERE album_track.album_id = album.id AND media.available = 1
    )
  GROUP BY artist.id
`);

const appendStarredPlaylistSong = (
  starred: StarredResult,
  viewer: Viewer,
  parsed: { kind: string; key: string },
  user: SubsonicUser,
) => {
  const separator = parsed.key.indexOf(":");
  if (separator <= 0) return;
  const kind = parsed.kind === "flow-song" ? "flow" : "shared";
  const playlist = playlistFromId(user, idFor(kind, parsed.key.slice(0, separator)));
  if (!playlist) return;
  const job = jobForPlaylistSongKey(playlist, parsed.kind, parsed.key.slice(separator + 1));
  if (!job || !playlistOwnsJob(playlist, job)) return;
  const updatedAt = getCustomArtworkMap("playlist-track", [job.id]).get(String(job.id));
  const lufs = job.finalPath
    ? (loudnessMapForPaths([job.finalPath]).get(job.finalPath) ?? null)
    : null;
  starred.song.push(
    toPlaylistSong(playlist, kind, job, viewer, null, updatedAt || null, job, lufs),
  );
};

const buildStarred = (library: IndexedLibrary, rows: StarRow[], user: SubsonicUser) => {
  const starred: StarredResult = { artist: [], album: [], song: [] };
  for (const row of rows) {
    const parsed = { kind: row.entity_kind, key: row.entity_key };
    if (parsed.kind === "flow-song" || parsed.kind === "shared-song") {
      appendStarredPlaylistSong(starred, library, parsed, user);
      continue;
    }
    if (parsed.kind === "artist") {
      const artist = findLibraryEntry(library, { kind: parsed.kind, key: parsed.key });
      if (artist) starred.artist.push(toArtistSummary(artist, library));
    } else if (parsed.kind === "album") {
      const album = findLibraryEntry(library, { kind: parsed.kind, key: parsed.key });
      if (album) starred.album.push(toAlbumSummary(library, album));
    } else if (parsed.kind === "song") {
      const track = findLibraryEntry(library, { kind: parsed.kind, key: parsed.key });
      if (track) {
        starred.song.push(
          ...copyAlbums(library, track).map((album) => toSong(library, track, album)),
        );
      }
    }
  }
  return starred;
};

function dedupeStarRows(user: SubsonicUser) {
  const stored = starredRows(user);
  const resolved = libraryStarRows(user, stored);
  const seen = new Set<string>();
  const rows = resolved
    .toReversed()
    .filter((row) => {
      const key = `${row.entity_kind}:${row.entity_key}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .toReversed();
  return { stored, resolved, rows };
}

export function getStarredWithLibrary(
  user: SubsonicUser,
  { availableOnly = false }: { availableOnly?: boolean } = {},
) {
  const { stored, resolved, rows } = dedupeStarRows(user);
  const songIds = [
    ...new Set(
      [...stored, ...resolved]
        .filter((row) => ["song", "flow-song", "shared-song"].includes(row.entity_kind))
        .map((row) => idFor(row.entity_kind, row.entity_key)),
    ),
  ];
  const libraryRows = rows.filter((row) => ["artist", "album", "song"].includes(row.entity_kind));
  const library = getLibrary({
    availableOnly,
    favoriteKeys: libraryRows.map((row) => ({ kind: row.entity_kind, key: row.entity_key })),
  });
  return {
    starred: buildStarred(
      indexFocusedLibrary(library, {
        userId: user?.id ?? null,
        starredAt: starredAtFromRows(rows),
        ratings: ratingsFor(user),
      }),
      rows,
      user,
    ),
    songIds,
    library,
  };
}

function loadStarredArtistsMap(artistKeys: string[], viewer: Viewer) {
  const byKey = new Map<string, SubsonicArtist>();
  if (!artistKeys.length) return byKey;
  for (const row of starredArtistsByKeysStmt.all(JSON.stringify(artistKeys))) {
    const starKey = `artist:${row.identity_key}`;
    byKey.set(row.identity_key, {
      id: idFor("artist", row.identity_key),
      name: row.name,
      ...(row.sort_name && { sortName: row.sort_name }),
      coverArt: idFor("artist", row.identity_key),
      albumCount: Number(row.album_count || 0),
      starred: viewer.starredAt?.get(starKey),
      ...ratingFields(viewer, starKey),
      musicBrainzId: row.mbid || "",
      roles: ["albumartist"],
    });
  }
  return byKey;
}

function partitionStarredRows(rows: readonly StarRow[]) {
  const artistKeys: string[] = [];
  const albumKeys: string[] = [];
  const songTargets: { kind: string; key: string }[] = [];
  for (const row of rows) {
    if (row.entity_kind === "artist") artistKeys.push(row.entity_key);
    else if (row.entity_kind === "album") albumKeys.push(row.entity_key);
    else if (row.entity_kind === "song") songTargets.push({ kind: "song", key: row.entity_key });
  }
  return { artistKeys, albumKeys, songTargets };
}

function loadStarredEntities(rows: readonly StarRow[], viewer: Viewer) {
  const { artistKeys, albumKeys, songTargets } = partitionStarredRows(rows);
  const artistByKey = loadStarredArtistsMap(artistKeys, viewer);
  const management = albumKeys.length || songTargets.length ? getManagementMaps() : undefined;
  const rawSongLibrary = songTargets.length
    ? getLibrary({ availableOnly: true, favoriteKeys: songTargets, management })
    : null;
  const albumSummaries = albumKeys.length
    ? getLibraryAlbumSummariesByIdentityKeys({
        availableOnly: true,
        identityKeys: albumKeys,
        albumManagement: management?.album,
      })
    : [];
  const customArtwork = getLibraryCustomArtworkMaps(
    [
      ...albumSummaries.map((album) => album.id),
      ...(rawSongLibrary?.albums.map((album) => album.id) ?? []),
    ],
    rawSongLibrary?.tracks.map((track) => track.id) ?? [],
  );
  const albumById = new Map(
    toSubsonicAlbumSummaries(albumSummaries, viewer, customArtwork.albums).map((album) => [
      album.id,
      album,
    ]),
  );
  const songLibrary = rawSongLibrary
    ? indexFocusedLibrary(rawSongLibrary, viewer, customArtwork)
    : null;
  return { artistByKey, albumById, songLibrary };
}

function appendStarredRow(
  starred: StarredResult,
  row: StarRow,
  entities: ReturnType<typeof loadStarredEntities>,
  viewer: Viewer,
  user: SubsonicUser,
) {
  if (row.entity_kind === "flow-song" || row.entity_kind === "shared-song") {
    appendStarredPlaylistSong(
      starred,
      viewer,
      { kind: row.entity_kind, key: row.entity_key },
      user,
    );
  } else if (row.entity_kind === "artist") {
    const artist = entities.artistByKey.get(row.entity_key);
    if (artist) starred.artist.push(artist);
  } else if (row.entity_kind === "album") {
    const album = entities.albumById.get(idFor("album", row.entity_key));
    if (album) starred.album.push(album);
  } else if (row.entity_kind === "song" && entities.songLibrary) {
    const { songLibrary } = entities;
    const track = findLibraryEntry(songLibrary, { kind: "song", key: row.entity_key });
    if (track) {
      starred.song.push(
        ...copyAlbums(songLibrary, track).map((album) => toSong(songLibrary, track, album)),
      );
    }
  }
}

export function getStarred(user: SubsonicUser): StarredResult {
  const { rows } = dedupeStarRows(user);
  const viewer: Viewer = {
    userId: user?.id ?? null,
    starredAt: starredAtFromRows(rows),
    ratings: ratingsFor(user),
  };
  const entities = loadStarredEntities(rows, viewer);
  const starred: StarredResult = { artist: [], album: [], song: [] };
  for (const row of rows) appendStarredRow(starred, row, entities, viewer, user);
  return starred;
}

export function getLibraryFavorites(user: SubsonicUser) {
  const { starred, songIds, library } = getStarredWithLibrary(user);
  const ids = (entries: { id: string }[]) => entries.map((entry) => entry.id);
  const favorite = new Set([...ids(starred.artist), ...ids(starred.album), ...ids(starred.song)]);
  const tracks = library.tracks.filter((track) => favorite.has(idFor("song", track.identityKey)));
  const trackAlbumIds = new Set(tracks.flatMap((track) => track.albums.map((ref) => ref.albumId)));
  const keptAlbums = library.albums.filter(
    (album) => trackAlbumIds.has(album.id) || favorite.has(idFor("album", album.identityKey)),
  );
  const stats = getAlbumStats(
    keptAlbums.map((album) => album.id),
    null,
  );
  const albums = keptAlbums.map((album) => ({
    ...album,
    trackCount: stats.get(String(album.id))?.trackCount ?? album.trackIds.length,
    availableTrackCount: stats.get(String(album.id))?.availableTrackCount ?? 0,
  }));
  const albumArtistIds = new Set(albums.map((album) => album.artistId));
  const artists = library.artists.filter(
    (artist) => albumArtistIds.has(artist.id) || favorite.has(idFor("artist", artist.identityKey)),
  );
  return {
    artistIds: ids(starred.artist),
    albumIds: ids(starred.album),
    songIds,
    playlistSongs: starred.song.filter((song) => /^(flow|shared)-song:/.test(song.id)),
    library: { artists, albums, tracks },
  };
}

export async function getArtistInfo(value: string) {
  const artist = getArtist(value);
  if (!artist) return null;
  const metadata = artist.musicBrainzId ? await getCachedArtistByMbid(artist.musicBrainzId) : null;
  return {
    id: artist.id,
    ...(metadata?.overview && { biography: metadata.overview }),
    ...(artist.musicBrainzId && { musicBrainzId: artist.musicBrainzId }),
    lastFmUrl: `https://www.last.fm/music/${encodeURIComponent(artist.name)}`,
    similarArtist: [],
  };
}

const albumInfoByIdentityStmt = db.prepare<
  [string],
  Pick<
    LibraryAlbumsRow,
    "id" | "identity_key" | "mbid" | "release_group_mbid" | "title" | "album_artist"
  > & { artist_name: string }
>(`
  SELECT album.id, album.identity_key, album.mbid, album.release_group_mbid, album.title,
         album.album_artist, artist.name AS artist_name
  FROM library_albums AS album
  JOIN library_artists AS artist ON artist.id = album.artist_id
  WHERE album.identity_key = ?
    AND EXISTS (
      SELECT 1
      FROM library_album_tracks AS album_track
      JOIN library_media_files AS media
        ON media.track_id = album_track.track_id
        AND (media.album_id = album_track.album_id OR media.album_id IS NULL)
      WHERE album_track.album_id = album.id AND media.available = 1
    )
  LIMIT 1
`);

type AlbumInfoTarget = {
  mbid: string | null;
  releaseGroupMbid: string | null;
  title: string;
  artistName: string;
  coverArt: string;
};

function resolveAlbumInfoByAlbumKey(key: string): AlbumInfoTarget | null {
  const row = albumInfoByIdentityStmt.get(key);
  if (!row) return null;
  const updatedAt = getCustomArtworkMap("album", [String(row.id)]).get(String(row.id));
  return {
    mbid: row.mbid,
    releaseGroupMbid: row.release_group_mbid,
    title: row.title,
    artistName: row.artist_name || row.album_artist || "",
    coverArt: updatedAt
      ? customArtworkId("album", row.id, updatedAt)
      : idFor("album", row.identity_key),
  };
}

function resolveAlbumInfoBySong(
  parsed: Extract<ParsedId, { kind: "song" }>,
): AlbumInfoTarget | null {
  const library = indexFocusedLibrary(
    getLibraryTrack({ trackId: parsed.key, source: "all", availableOnly: true }),
  );
  const album = findCopyAlbum(library, findLibraryEntry(library, parsed), parsed.albumId);
  if (!album?.identityKey) return null;
  const artist = findArtistForAlbum(library, album);
  return {
    mbid: album.mbid,
    releaseGroupMbid: album.releaseGroupMbid,
    title: album.title,
    artistName: artist?.name || album.albumArtist || "",
    coverArt: coverArtForAlbum(library, album),
  };
}

export async function getAlbumInfo(value: string) {
  const parsed = parseId(value);
  let target: AlbumInfoTarget | null = null;
  if (parsed?.kind === "album") target = resolveAlbumInfoByAlbumKey(parsed.key);
  else if (parsed?.kind === "song") target = resolveAlbumInfoBySong(parsed);
  if (!target) return null;
  const metadata = target.releaseGroupMbid
    ? await getCachedAlbumByMbid(target.releaseGroupMbid)
    : null;
  return {
    coverArt: target.coverArt,
    ...(metadata?.overview && { notes: metadata.overview }),
    ...(target.mbid && { musicBrainzId: target.mbid }),
    ...(target.artistName && {
      lastFmUrl: `https://www.last.fm/music/${encodeURIComponent(target.artistName)}/${encodeURIComponent(target.title)}`,
    }),
  };
}

export function getTopSongs(
  artist: string,
  options: SubsonicQuery = {},
  user: RequestUser | null = null,
) {
  const target = String(artist || "").trim();
  if (!target) return [];
  const rawLibrary = getLibraryTopTracks({
    source: "all",
    availableOnly: true,
    artist: target,
    limit: normalizeLimit(options.count),
    userId: user?.id ?? null,
  });
  const library = indexFocusedLibrary(rawLibrary, viewerForLibrary(user, rawLibrary));
  return library.tracks.map((track) => toSong(library, track));
}

function ownerUsernameLookup(ownerIds: (number | null | undefined)[]) {
  const names = userOps.getUsernamesByIds(ownerIds.map(Number));
  return (rawId: number | null | undefined) => names.get(Number(rawId)) || "";
}

export function getSubsonicPlaylists(user: SubsonicUser) {
  const artworkRevision = getCustomArtworkRevision("playlist-track");
  const coverRevisions = getPlaylistArtworkRevisions();
  const userFlows = visibleFlows(user);
  const userStatic = flowPlaylistConfig.getListedStaticPlaylists(user);
  const ownerOf = ownerUsernameLookup([
    ...userFlows.map((flow) => flow.ownerUserId),
    ...userStatic.map((playlist) => playlist.ownerUserId),
  ]);
  const flowJobsById = downloadTracker.getDoneJobDurationsByPlaylistTypes(
    userFlows.map((flow) => flow.id),
  );
  const staticJobsById = staticPlaylistTrackSummaries(userStatic);
  const flowJobs = userFlows.map((flow) => flowJobsById.get(flow.id) ?? []);
  const staticJobs = userStatic.map((playlist) => staticJobsById.get(playlist.id) ?? []);
  const allJobIds = [...flowJobs, ...staticJobs].flatMap((jobs) => jobs.map((job) => job.id));
  const customArtwork = getCustomArtworkMap("playlist-track", allJobIds);
  const latestChangedFor = (jobs: { id: string }[]) => {
    let latest = 0;
    for (const job of jobs) {
      const changed = customArtwork.get(String(job.id)) || 0;
      if (changed > latest) latest = changed;
    }
    return latest;
  };
  const flows = userFlows.map((flow, index) => {
    const jobs = flowJobs[index] ?? [];
    const artworkChangedAt = latestChangedFor(jobs);
    const playlist: SubsonicPlaylist = {
      id: idFor("flow", flow.id),
      name: flow.name,
      owner: ownerOf(flow.ownerUserId),
      coverArt: playlistCoverArt("flow", flow.id, coverRevisions.get(flow.id)),
      songCount: jobs.length,
      duration: jobs.reduce((total, job) => total + seconds(job.durationMs), 0),
      public: false,
      created: new Date(flow.createdAt || Date.now()).toISOString(),
      changed: new Date(
        Math.max(
          epochMs(flow.lastRunAt || flow.createdAt),
          artworkChangedAt,
          artworkRevision,
          coverRevisions.get(flow.id) || 0,
        ),
      ).toISOString(),
    };
    if (flow.description) playlist.comment = flow.description;
    return playlist;
  });
  const staticPlaylists = userStatic.map((playlist, index) => {
    const jobs = staticJobs[index] ?? [];
    const artworkChangedAt = latestChangedFor(jobs);
    const value: SubsonicPlaylist = {
      id: idFor("shared", playlist.id),
      name: playlist.name,
      owner: ownerOf(playlist.ownerUserId),
      ...(playlist.memberUserIds && { allowedUser: allowedUsers(playlist) }),
      coverArt: playlistCoverArt("shared", playlist.id, coverRevisions.get(playlist.id)),
      songCount: jobs.length,
      duration: jobs.reduce((total, job) => total + seconds(job.durationMs), 0),
      public: false,
      created: new Date(playlist.createdAt || Date.now()).toISOString(),
      changed: new Date(
        Math.max(
          playlist.updatedAt,
          artworkChangedAt,
          artworkRevision,
          coverRevisions.get(playlist.id) || 0,
        ),
      ).toISOString(),
    };
    if (playlist.description) value.comment = playlist.description;
    return value;
  });
  return [...flows, ...staticPlaylists];
}

type ResolvedSubsonicPlaylist = NonNullable<ReturnType<typeof playlistFromId>>;

function playlistLastChangedAt(playlist: ResolvedSubsonicPlaylist, kind: "flow" | "shared") {
  if (kind === "flow" && "lastRunAt" in playlist && playlist.lastRunAt) return playlist.lastRunAt;
  if ("updatedAt" in playlist && playlist.updatedAt) return playlist.updatedAt;
  return playlist.createdAt;
}

function playlistAllowedUserField(playlist: ResolvedSubsonicPlaylist) {
  return "memberUserIds" in playlist && playlist.memberUserIds
    ? { allowedUser: allowedUsers(playlist) }
    : {};
}

export function getSubsonicPlaylist(value: string, user: SubsonicUser) {
  const parsed = parseId(value);
  const kind = parsed?.kind === "shared" ? "shared" : "flow";
  const playlist = playlistFromId(user, value);
  if (!playlist || (kind === "flow" && !flowPlaylistConfig.isEnabled(playlist.id))) return null;
  const entries = playlistJobEntries(playlist).filter(({ job }) => isPlayableJob(job));
  const jobs = entries.map(({ job }) => job);
  const owned = resolveLibraryTracks(jobs.map((job) => trackFromJob(job)));
  const starTargets: [string, string][] = jobs.map((job, index) => {
    const match = owned[index];
    return match
      ? ["song", match.track.identityKey]
      : [kind === "flow" ? "flow-song" : "shared-song", `${playlist.id}:${job.id}`];
  });
  const viewer = viewerForTargets(user, starTargets, true);
  const playTargets: PlayStatTarget[] = jobs.map((job, index) => {
    const match = owned[index];
    return match
      ? libraryTrackPlayTarget(match.library, match.track)
      : playlistJobPlayTarget(playlist, kind, job);
  });
  const playlistViewer: Viewer = {
    ...viewer,
    playStats: loadPlayStatsForTargets(viewer.userId, playTargets),
  };
  const unmatchedLoudness = loudnessMapForPaths(
    jobs.flatMap((job, index) => (owned[index] ? [] : [job.finalPath])),
  );
  const customArtwork = getCustomArtworkMap(
    "playlist-track",
    jobs.map((job) => job.id),
  );
  const artworkChangedAt = latestArtworkChange(customArtwork);
  const coverRevision = getPlaylistArtworkState(playlist.id)?.revision;
  return {
    id: idFor(kind, playlist.id),
    name: playlist.name,
    ...(playlist.description && { comment: playlist.description }),
    owner: userOps.getUserById(playlist.ownerUserId)?.username || "",
    ...playlistAllowedUserField(playlist),
    coverArt: playlistCoverArt(kind, playlist.id, coverRevision),
    songCount: jobs.length,
    duration: jobs.reduce((total, job) => total + seconds(job.durationMs), 0),
    public: false,
    created: new Date(playlist.createdAt || Date.now()).toISOString(),
    changed: new Date(
      Math.max(
        epochMs(playlistLastChangedAt(playlist, kind)),
        artworkChangedAt,
        getCustomArtworkRevision("playlist-track"),
        coverRevision || 0,
      ),
    ).toISOString(),
    entry: entries.map(({ job, trackIndex }, index) =>
      toPlaylistSong(
        playlist,
        kind,
        job,
        playlistViewer,
        owned[index],
        customArtwork.get(String(job.id)) || null,
        "tracks" in playlist ? playlist.tracks[trackIndex] : undefined,
        job.finalPath ? (unmatchedLoudness.get(job.finalPath) ?? null) : null,
      ),
    ),
  };
}

export function resolveStreamPath(value: string, user: SubsonicUser) {
  const playlistEntry = playlistJobFromId(user, value);
  if (playlistEntry) {
    return playlistEntry.job.finalPath;
  }

  const parsed = parseId(value);
  if (parsed?.kind !== "song") return null;
  const library = indexFocusedLibrary(
    getLibraryTrack({
      trackId: parsed.key,
      source: "all",
      availableOnly: true,
    }),
  );
  const track = findLibraryEntry(library, parsed);
  const album = findCopyAlbum(library, track, parsed.albumId);
  const file = firstFile(track, album?.id, album?.managed);
  return file?.available && file.path ? file.path : null;
}

const libraryTrackKey = db.prepare<[number], Pick<LibraryTracksRow, "identity_key">>(
  "SELECT identity_key FROM library_tracks WHERE id = ?",
);
const libraryTrackByKey = db.prepare<[string], Pick<LibraryTracksRow, "id">>(
  "SELECT id FROM library_tracks WHERE identity_key = ?",
);

function playlistSongIdsFor(user: SubsonicUser) {
  const listedIn = new Map<string, string>();
  for (const playlist of flowPlaylistConfig.getStaticPlaylistsForUser(user)) {
    for (const track of playlist.tracks) {
      if (track.canonicalJobId && !listedIn.has(track.canonicalJobId)) {
        listedIn.set(track.canonicalJobId, playlist.id);
      }
    }
  }
  return (job: DownloadJob) => {
    const owner = job.playlistType;
    if (owner && flowPlaylistConfig.getFlowForUser(user, owner)) {
      return idFor("flow-song", `${owner}:${job.id}`);
    }
    const shared =
      (owner && flowPlaylistConfig.getStaticPlaylistForUser(user, owner)?.id) ||
      listedIn.get(job.id);
    return shared ? idFor("shared-song", `${shared}:${job.id}`) : null;
  };
}

export function songIdsForQueueEntries(user: SubsonicUser, entries: (QueueEntry | null)[]) {
  const ids = entries.flatMap((entry) => (entry && "jobId" in entry ? [entry.jobId] : []));
  const jobs = downloadTracker.getJobs(ids);
  const playableJob = (entry: QueueEntry | null) => {
    const job = entry && "jobId" in entry ? jobs.get(entry.jobId) : undefined;
    return job && isPlayableJob(job) ? job : null;
  };
  const owned = resolveLibraryTracks(entries.map((entry) => trackFromJob(playableJob(entry))));
  const playlistSongId = playlistSongIdsFor(user);
  const direct = directLibraryPlaylistTracks(ids.filter((id) => !jobs.has(id)));
  const access = playlistAccessFor(user ?? undefined);
  return entries.map((entry, index) => {
    if (!entry) return null;
    if ("trackId" in entry) {
      const row = libraryTrackKey.get(entry.trackId);
      return row ? idFor("song", row.identity_key) : null;
    }
    const member = direct.get(entry.jobId);
    if (member?.matched_file_id && member.path && access.canAccessStatic(member.playlist_id)) {
      return idFor("shared-song", `${member.playlist_id}:${entry.jobId}`);
    }
    const job = playableJob(entry);
    if (!job) return null;
    const identityKey = owned[index]?.track.identityKey;
    return identityKey ? idFor("song", identityKey) : playlistSongId(job);
  });
}

export function queueEntryForSong(user: SubsonicUser, value: string) {
  const playlistEntry = playlistJobFromId(user, value);
  if (playlistEntry) return { job: playlistEntry.job };
  const parsed = parseId(value);
  const row = parsed?.kind === "song" ? libraryTrackByKey.get(parsed.key) : undefined;
  return row ? { trackId: row.id } : null;
}

const storedImageUrl = (key: string) => dbOps.getImage(key)?.imageUrl || null;

const replaceStoredImage = (key: string, expected: string | null, imageUrl: string) => {
  if (storedImageUrl(key) === expected) dbOps.setImage(key, imageUrl);
};

const cachedArtworkUrl = async (key: string) => {
  const stored = storedImageUrl(key);
  if (!stored || stored === "NOT_FOUND") return null;
  const artwork = await warmPublicImageUrl(stored, LIBRARY_IMAGE_PROFILE);
  if (artwork && artwork !== stored) replaceStoredImage(key, stored, artwork);
  return artwork || buildImageProxyUrl(stored);
};

const customArtworkTargetSchema = v.fallback(
  v.looseObject({
    id: lenientCount,
    updatedAt: lenientCount,
    playlistKind: lenientText,
    playlistId: lenientText,
  }),
  {},
);

const customArtworkTarget = (parsed: ParsedId | null) => {
  if (!parsed?.kind.startsWith("art-")) return null;
  try {
    const value = v.parse(customArtworkTargetSchema, JSON.parse(parsed.key));
    const id = String(value.id || "").trim();
    const updatedAt = Number(value.updatedAt);
    return id && Number.isFinite(updatedAt)
      ? {
          id,
          updatedAt,
          playlistKind: value.playlistKind ?? "",
          playlistId: value.playlistId ?? "",
        }
      : null;
  } catch {
    return null;
  }
};

export function resolveCustomArtwork(value: string, user: SubsonicUser) {
  const parsed = parseId(value);
  const target = customArtworkTarget(parsed);
  if (!parsed || !target) return null;

  let kind;
  if (parsed.kind === "art-album") kind = "album";
  if (parsed.kind === "art-track") kind = "track";
  if (parsed.kind === "art-playlist-track") {
    if (!["flow", "shared"].includes(target.playlistKind)) return null;
    const playlist = playlistFromId(user, idFor(target.playlistKind, target.playlistId));
    const job = downloadTracker.getJob(target.id);
    if (!playlist || !playlistOwnsJob(playlist, job)) return null;
    kind = "playlist-track";
  }
  if (!kind) return null;

  const artwork = getCustomArtwork(kind, target.id);
  return artwork && Number(artwork.updatedAt) === target.updatedAt ? artwork : null;
}

export async function resolveArtworkUrl(value: string) {
  const parsed = parseId(value);
  if (parsed?.kind !== "album" || !parsed.key.startsWith("release-group:")) return null;
  const releaseGroupMbid = parsed.key.slice("release-group:".length);
  const cacheKey = `rg:${releaseGroupMbid}`;
  const cached = await cachedArtworkUrl(cacheKey);
  if (cached) return cached;
  const result = await fetchReleaseGroupCoverUrl(releaseGroupMbid);
  if (!result.imageUrl) return null;
  const artwork = await warmPublicImageUrl(result.imageUrl, LIBRARY_IMAGE_PROFILE);
  if (artwork) dbOps.setImage(cacheKey, artwork);
  return artwork;
}

export async function resolveLibraryArtwork(value: string, requestedWidth = 0) {
  const parsed = parseId(value);
  if (!parsed) return null;
  if (parsed.kind === "artist") {
    const library = indexFocusedLibrary(
      getLibraryForArtistReferences({
        source: "all",
        availableOnly: false,
        references: [parsed.key],
      }),
    );
    const artist = findLibraryEntry(library, parsed);
    return artist ? getLibraryArtwork("artist", String(artist.id), requestedWidth) : null;
  }
  if (parsed.kind !== "album" && parsed.kind !== "song") return null;
  const library = indexFocusedLibrary(
    parsed.kind === "album"
      ? getLibraryForAlbumReferences({
          source: "all",
          availableOnly: false,
          references: [parsed.key],
        })
      : getLibraryTrack({ trackId: parsed.key, source: "all", availableOnly: false }),
  );
  const album =
    parsed.kind === "album"
      ? findLibraryEntry(library, parsed)
      : findCopyAlbum(library, findLibraryEntry(library, parsed), parsed.albumId);
  return album ? getLibraryArtwork("album", String(album.id), requestedWidth) : null;
}

export async function resolvePlaylistArtwork(value: string, user: SubsonicUser) {
  const parsed = parseId(value);
  const target = parsed?.kind === "art-playlist" ? customArtworkTarget(parsed) : null;
  const playlist = target
    ? playlistFromId(user, idFor(target.playlistKind, target.id))
    : playlistFromId(user, value);
  if (!playlist) return null;
  const artwork = await playlistManager.resolveArtworkFile(playlist.id);
  return artwork && { ...artwork, versioned: Boolean(target) };
}

export { idFor, parseId };
