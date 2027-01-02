import {
  deezerGetAlbumTracks,
  getDeezerAlbumsForArtist,
  getDeezerArtist,
  normalizeTitle,
} from "../apiClients/index.ts";
import * as musicData from "../musicDataSource/index.ts";
import { getUserDiscovery } from "../discovery/userDiscovery.ts";
import { userOps } from "../../db/helpers/index.ts";
import { asAppError } from "../../../lib/errors.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { FLOW_SOURCES, splitFlowTotal, type FlowMix, type FlowSource } from "../../../lib/flows.ts";
import { logger } from "../logger.ts";
import type { FlowConfig } from "../playlists/flowPlaylistConfig.ts";
import { getBlockedArtistKeys } from "../discovery/feedback.ts";
import { getBlockedTagKeys, hasBlockedTag, withoutBlockedTags } from "../discovery/blockedTags.ts";
import {
  artistMatchKeys,
  buildArtistMatchKeySet,
  artistProbeKeys,
  isSameArtist,
  matchesArtistKeys,
  type ArtistMatchFields,
} from "../../../lib/artistMatch.ts";
import { getYear } from "../providers/metadataRanking.ts";
import { buildLibraryReadModel } from "../libraryReadModel.ts";
import {
  getLibraryForArtistReferences,
  iterateLibraryArtistProjection,
} from "../libraryQueryService.ts";
import { getRecentListeningArtists } from "./flowTemplates.ts";
import BoundedMap from "../boundedMap.ts";
import type { NormalizedTrack } from "../providers/metadataMappers.ts";
import type { getRecentMissingReleases } from "../discovery/recentReleases.ts";
import { shuffle } from "../../../lib/shuffle.ts";
import { getAlbumTracksByAlbumMbid, getArtistByMbid } from "../providers/metadataProvider.ts";
import { leadTrack } from "../discovery/leadTrack.ts";
import { ON_REPEAT_MS } from "../discovery/mixes.ts";
import { getSongFit, rankSongs } from "../discovery/songPicks.ts";
import { getListeningWeights } from "../discovery/tasteProfile.ts";
import type { SongFit } from "../../../lib/tasteMap.ts";
import { songKey } from "../trackMatching/nativeMatcher.ts";
import {
  favoriteSongKey,
  interleaveFavorites,
  loadFavoriteCandidates,
  pickFavorites,
  rankFavorites,
  recentlyHeard,
} from "./favoriteTracks.ts";

type ArtistTopTrack = {
  name: string;
  albumName: string | null;
  albumMbid?: string | null;
  mbid: string | null;
  durationMs: number | null;
  popularity: number;
};

type DeepDiveRange = { start: number; end: number };

type ArtistTagsCacheEntry = { value: string[]; expiresAt: number };

type ArtistTopTracksCacheEntry =
  | { trackList: ArtistTopTrack[]; expiresAt: number; promise?: undefined }
  | { promise: Promise<ArtistTopTrack[]>; trackList?: undefined; expiresAt?: undefined };

type Ownership = { ownedTitles: Set<string>; ownedAlbums: Set<string> };

type OwnershipCacheEntry = { data: Ownership; expiresAt: number };

type ArtistKeySetCacheEntry =
  | { set: Set<string>; expiresAt: number; promise?: undefined }
  | { promise: Promise<Set<string>>; set?: undefined; expiresAt?: undefined };

export const flowRunSpec = ({
  id,
  ownerUserId,
  deepDive,
  recentListening,
  size,
  tags,
  excludeTags,
  relatedArtists,
  yearFrom,
  yearTo,
  mix,
}: FlowConfig) => ({
  id,
  ownerUserId,
  deepDive,
  recentListening,
  size,
  tags,
  excludeTags,
  relatedArtists,
  yearFrom,
  yearTo,
  mix,
});

export type FlowRunSpec = Partial<Omit<ReturnType<typeof flowRunSpec>, "mix">> & {
  mix?: Partial<FlowMix>;
};

type TrackEntryInput = {
  artistName: string;
  trackName: string;
  albumName?: string | null;
  artistMbid?: string | number | null;
  albumMbid?: string | null;
  trackMbid?: string | null;
  releaseYear?: string | null;
  durationMs?: number | null;
  artistAliases?: string[];
  reason?: string | null;
  releaseMbid?: string | null;
  trackNumber?: number | null;
  discNumber?: number | null;
};

type TrackPick = Omit<TrackEntryInput, "artistName" | "reason">;

export type LibraryFileLink = { path: string; readOnly: boolean };

type FlowTrackEntry = NonNullable<ReturnType<FlowTrackSource["_buildTrackEntry"]>> & {
  libraryFile?: LibraryFileLink;
};

type FlowFilters = {
  tags: Map<string, string>;
  excludeTags: ReadonlySet<string>;
  yearFrom: number | null;
  yearTo: number | null;
};

type RecentRelease = Pick<
  Awaited<ReturnType<typeof getRecentMissingReleases>>[number],
  "artistName" | "artistMbid" | "releaseDate" | "albumName" | "releaseGroupMbid"
>;

type YearRelease = {
  albumMbid: string | null;
  deezerId: number | null;
  title: string;
  year: number;
  listeners: number | null;
  type: string | null;
  secondaryTypes: string[];
};

type YearFallbackCandidate = {
  pick: TrackPick;
  priority: "top" | "popular" | "fallback";
};

type HarvestArtist = ArtistMatchFields & { tags?: string[] | null; reason?: string };

type HarvestOptions = {
  filters: FlowFilters;
  excludeArtistKeys: ReadonlySet<string>;
  blockedTags?: ReadonlySet<string>;
  maxArtists?: number;
  pick: (artist: HarvestArtist, name: string) => Promise<TrackPick | null>;
};

/** What decides the song by an artist: what someone just heard, and how well each suits them. */
type SongTaste = { heardSongKeys: ReadonlySet<string>; songFit: SongFit | null };

type SourceContext = {
  ownerUserId: number | null;
  deepDive: boolean;
  filters: FlowFilters;
  excludeArtistKeys: ReadonlySet<string>;
  blockedTags: ReadonlySet<string>;
  lastRunArtistKeys: ReadonlySet<string>;
  lastRunSongKeys: ReadonlySet<string>;
  songTaste: SongTaste;
  libraryArtistKeys: ReadonlySet<string>;
};

type AlbumTrackRow = Partial<
  NormalizedTrack &
    ArtistTopTrack & {
      releaseMbid: string | null;
      trackName: string;
      recordingMbid: string;
    }
>;

const HARVEST_BATCH = 24;
const LIBRARY_ARTIST_LIMIT = 45;
const FILTERED_ARTIST_LIMIT = 300;
const FILTERED_CHART_LIMIT = 500;
const ARTIST_TOP_TRACKS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const LIBRARY_OWNERSHIP_CACHE_TTL_MS = 10 * 60 * 1000;
const LIBRARY_ARTIST_KEYS_CACHE_TTL_MS = 10 * 60 * 1000;
const PROVIDER_CACHE_MAX = 1000;

const NO_FILTERS: FlowFilters = {
  tags: new Map(),
  excludeTags: new Set(),
  yearFrom: null,
  yearTo: null,
};

const NO_SONG_TASTE: SongTaste = { heardSongKeys: new Set(), songFit: null };

const DEFAULT_CONTEXT: SourceContext = {
  ownerUserId: null,
  deepDive: false,
  filters: NO_FILTERS,
  excludeArtistKeys: new Set(),
  libraryArtistKeys: new Set<string>(),
  blockedTags: new Set(),
  lastRunArtistKeys: new Set(),
  lastRunSongKeys: new Set(),
  songTaste: NO_SONG_TASTE,
};

const tagKey = (tag: unknown) =>
  String(tag ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");

const dedupeNames = (values: readonly unknown[] | null | undefined) => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values ?? []) {
    const name = String(value ?? "").trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out;
};

// Reciprocal-rank weighting rewards agreement across lists while keeping early ranks valuable.
const FOCUS_RANK_DAMPING = 10;

const TOP_RECOMMENDATIONS = 30;
const TASTE_BOOST = 10;
const CHART_RANK_DAMPING = 30;

/** A random order in which an item with twice the weight tends to come up twice as early. */
const drawByWeight = <T>(items: readonly T[], weightOf: (item: T, index: number) => number) =>
  items
    .map((item, index) => ({
      item,
      order: -Math.log(1 - Math.random()) / weightOf(item, index),
    }))
    .sort((left, right) => left.order - right.order)
    .map(({ item }) => item);

type Recommendation = ReturnType<FlowTrackSource["_getRecommendations"]>[number];

const ownTags = ({ candidateTagsHydrated, tagSource, tags }: Recommendation) =>
  candidateTagsHydrated === true && tagSource !== "inherited" ? tags : null;

/** Favors the artists someone is recommended, the best of them most. Others keep their score. */
function tasteBoost(recommendations: readonly Recommendation[]) {
  const boosts = new Map<string, number>();
  for (const [place, artist] of recommendations.entries()) {
    const boost = 1 + TASTE_BOOST / (1 + place / TOP_RECOMMENDATIONS);
    for (const key of artistMatchKeys(artist)) boosts.set(key, boosts.get(key) ?? boost);
  }
  return (artist: ArtistMatchFields) =>
    Math.max(1, ...artistProbeKeys(artist).map((key) => boosts.get(key) ?? 1));
}

const lastRunLast = <T extends ArtistMatchFields>(artists: T[], keys: ReadonlySet<string>) => [
  ...artists.filter((artist) => !matchesArtistKeys(artist, keys)),
  ...artists.filter((artist) => matchesArtistKeys(artist, keys)),
];

export type LastRunTrack = ArtistMatchFields & { trackName?: string | null };

const lastRunSongKeys = (tracks: readonly LastRunTrack[]) =>
  new Set(
    tracks.flatMap(({ artistName, trackName }) =>
      artistName && trackName ? [favoriteSongKey(artistName, trackName)] : [],
    ),
  );

const notFavoriteSong = (favorites: readonly FlowTrackEntry[]) => {
  const songs = favorites.map((favorite) => ({ favorite, title: songKey(favorite.trackName) }));
  return (candidate: FlowTrackEntry) => {
    const title = songKey(candidate.trackName);
    return !songs.some((song) => song.title === title && isSameArtist(song.favorite, candidate));
  };
};

const artistMbidOf = (artist: ArtistMatchFields) =>
  [artist.artistMbid, artist.mbid, artist.foreignArtistId, artist.id]
    .map((value) => String(value ?? "").trim())
    .find((value) => UUID_REGEX.test(value)) || null;

export class FlowTrackSource {
  declare artistTopTagsCache: BoundedMap<string, ArtistTagsCacheEntry>;
  declare artistTopTracksCache: BoundedMap<string, ArtistTopTracksCacheEntry>;
  declare libraryOwnershipCache: BoundedMap<string, OwnershipCacheEntry>;
  declare libraryArtistKeysCache: ArtistKeySetCacheEntry | null;

  constructor() {
    this.artistTopTagsCache = new BoundedMap(PROVIDER_CACHE_MAX);
    this.artistTopTracksCache = new BoundedMap(PROVIDER_CACHE_MAX);
    this.libraryOwnershipCache = new BoundedMap(PROVIDER_CACHE_MAX);
    this.libraryArtistKeysCache = null;
  }

  _deepDiveRanges(deepDive: boolean) {
    return deepDive
      ? [
          { start: 9, end: 24 },
          { start: 0, end: 9 },
          { start: 0, end: Number.MAX_SAFE_INTEGER },
        ]
      : [
          { start: 0, end: 9 },
          { start: 0, end: Number.MAX_SAFE_INTEGER },
        ];
  }

  _hasYears(filters: FlowFilters) {
    return filters.yearFrom != null || filters.yearTo != null;
  }

  _isFiltered(filters: FlowFilters) {
    return filters.tags.size > 0 || filters.excludeTags.size > 0 || this._hasYears(filters);
  }

  _matchesYearRange(
    releaseYear: string | number | null | undefined,
    yearFrom: number | null | undefined,
    yearTo: number | null | undefined,
  ) {
    if (yearFrom == null && yearTo == null) return true;
    const year = Number(getYear(releaseYear == null ? null : String(releaseYear)));
    if (!Number.isFinite(year) || year <= 0) return false;
    if (yearFrom != null && year < yearFrom) return false;
    if (yearTo != null && year > yearTo) return false;
    return true;
  }

  _harvestLimitFor(count: number) {
    return Math.min(72, Math.max(Number(count || 0) * 3, 16));
  }

  async _getArtistTopTrackList(
    artistName: string,
    artistMbid: string | null = null,
  ): Promise<ArtistTopTrack[]> {
    const name = String(artistName || "").trim();
    const mbid = artistMbid && UUID_REGEX.test(artistMbid) ? artistMbid : null;
    const cacheKey = mbid || this._artistKey(name);
    if (!cacheKey) return [];
    const cached = this.artistTopTracksCache.get(cacheKey);
    if (cached?.trackList && cached.expiresAt > Date.now()) return cached.trackList;
    if (cached?.promise) return cached.promise;
    return this._loadArtistTopTrackList(cacheKey, name, mbid);
  }

  /** An artist's top tracks in the order to try them, with and without the ones just heard. */
  async _getRankedTopTracks(
    artistName: string,
    artistMbid: string | null,
    deepDive: boolean,
    { heardSongKeys, songFit }: SongTaste,
  ) {
    const biggestFirst = await this._getArtistTopTrackList(artistName, artistMbid);
    const all = deepDive ? biggestFirst : rankSongs(biggestFirst, (track) => track.mbid, songFit);
    const fresh = all.filter(
      (track) => !heardSongKeys.has(favoriteSongKey(artistName, track.name)),
    );
    return { all, fresh: fresh.length > 0 ? fresh : all };
  }

  async _loadArtistTopTrackList(
    cacheKey: string,
    name: string,
    mbid: string | null,
  ): Promise<ArtistTopTrack[]> {
    const promise = musicData
      .getArtistTopTracks({ name, mbid }, { limit: 25 })
      .then((trackList) => {
        this.artistTopTracksCache.set(cacheKey, {
          trackList,
          expiresAt: Date.now() + ARTIST_TOP_TRACKS_CACHE_TTL_MS,
        });
        return trackList;
      });
    this.artistTopTracksCache.set(cacheKey, { promise });
    try {
      return await promise;
    } catch {
      this.artistTopTracksCache.delete(cacheKey);
      return [];
    }
  }

  _artistKey(value: unknown) {
    return String(value || "")
      .trim()
      .toLowerCase();
  }

  _releaseTitleKey(value: unknown) {
    return String(value || "")
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[’‘`]/g, "'")
      .replace(/&/g, " and ")
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  _releaseKey(title: unknown) {
    return normalizeTitle(title) || this._releaseTitleKey(title);
  }

  _buildFeedbackExcludeKeys(ownerUserId: number | null | undefined) {
    if (ownerUserId == null) return [];
    return [...getBlockedArtistKeys(String(ownerUserId))];
  }

  _getRecommendations(ownerUserId: number | null) {
    return getUserDiscovery(ownerUserId ?? this._firstActiveAdminId(), 0).body.recommendations;
  }

  _firstActiveAdminId() {
    const adminIds = userOps
      .getAllUsers()
      .filter((user) => user.role === "admin" && user.status === "active")
      .map((user) => user.id);
    return adminIds.length > 0 ? Math.min(...adminIds) : null;
  }

  _trimOrNull(value: unknown) {
    return String(value || "").trim() || null;
  }

  _normalizeDurationMs(value: number | null | undefined) {
    if (value == null) return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? Math.max(0, Math.round(numeric)) : null;
  }

  _buildTrackEntry(input: TrackEntryInput) {
    const safeArtist = this._trimOrNull(input.artistName);
    const safeTrack = this._trimOrNull(input.trackName);
    if (!safeArtist || !safeTrack) return null;
    const releaseMbid = input.releaseMbid ?? null;
    const artistAliases = Array.isArray(input.artistAliases)
      ? input.artistAliases.map((entry) => String(entry || "").trim()).filter(Boolean)
      : [];
    return {
      artistName: safeArtist,
      trackName: safeTrack,
      albumName: this._trimOrNull(input.albumName),
      artistMbid: this._trimOrNull(input.artistMbid),
      albumMbid: this._trimOrNull(input.albumMbid),
      trackMbid: this._trimOrNull(input.trackMbid),
      releaseYear: this._trimOrNull(input.releaseYear),
      durationMs: this._normalizeDurationMs(input.durationMs),
      artistAliases,
      reason: this._trimOrNull(input.reason) || "Flow selection",
      ...(releaseMbid && {
        releaseMbid,
        trackNumber: input.trackNumber ?? null,
        discNumber: input.discNumber ?? null,
      }),
    };
  }

  async _getLibraryArtistKeySet(): Promise<Set<string>> {
    const now = Date.now();
    if (this.libraryArtistKeysCache?.set && this.libraryArtistKeysCache.expiresAt > now) {
      return this.libraryArtistKeysCache.set;
    }
    if (this.libraryArtistKeysCache?.promise) {
      return this.libraryArtistKeysCache.promise;
    }
    const promise = (async () =>
      buildArtistMatchKeySet([...iterateLibraryArtistProjection({ pageSize: 100 })]))();
    this.libraryArtistKeysCache = { promise };
    try {
      const set = await promise;
      this.libraryArtistKeysCache = {
        set,
        expiresAt: Date.now() + LIBRARY_ARTIST_KEYS_CACHE_TTL_MS,
      };
      return set;
    } catch (error) {
      this.libraryArtistKeysCache = null;
      throw error;
    }
  }

  async _getTagArtists(tag: string, limit: number) {
    if (!tag || limit <= 0) return [];
    const { artists } = await musicData.getTagArtists(tag, { limit });
    return artists;
  }

  async _getSimilarArtists(artistKey: string, limit = 25) {
    if (!artistKey || limit <= 0) return [];
    return musicData.getSimilarArtists(
      this._isMbid(artistKey) ? { mbid: artistKey } : { name: artistKey },
      { limit },
    );
  }

  _isMbid(value: string) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  }

  _sliceRange<T>(trackList: T[], start: number, end: number) {
    if (!Array.isArray(trackList) || trackList.length === 0) return [];
    if (start >= trackList.length) return [];
    const safeStart = Math.max(0, start);
    const safeEnd = Math.min(trackList.length - 1, end);
    if (safeEnd < safeStart) return [];
    return trackList.slice(safeStart, safeEnd + 1);
  }

  _pickTrackFrom(trackList: ArtistTopTrack[], { start }: DeepDiveRange) {
    // The ranking already put the best one first. Deeper cuts are all as good as each other.
    return trackList[start === 0 ? 0 : Math.floor(Math.random() * trackList.length)] ?? null;
  }

  _pickTrackFromRanges(
    trackList: ArtistTopTrack[],
    ranges: DeepDiveRange[],
    keep: (track: ArtistTopTrack) => boolean = () => true,
  ) {
    for (const range of ranges) {
      const candidates = this._sliceRange(trackList, range.start, range.end).filter(
        (track) => String(track.name || "").trim().length > 0 && keep(track),
      );
      const withAlbum = candidates.filter((track) => track.albumName);
      const pick = this._pickTrackFrom(withAlbum.length > 0 ? withAlbum : candidates, range);
      if (pick) return pick;
    }
    return null;
  }

  _pickTrackFromRangesWithOwnedAlbums(
    trackList: ArtistTopTrack[],
    ownedTitles: Set<string>,
    ownedAlbums: Set<string>,
    ranges: DeepDiveRange[],
  ) {
    for (const range of ranges) {
      const candidates = this._sliceRange(trackList, range.start, range.end).filter((track) => {
        const name = String(track.name || "")
          .trim()
          .toLowerCase();
        const album = String(track.albumName || "")
          .trim()
          .toLowerCase();
        return name && !ownedTitles.has(name) && album && !ownedAlbums.has(album);
      });
      const pick = this._pickTrackFrom(candidates, range);
      if (pick) return { pick, albumName: String(pick.albumName).trim() };
    }
    return null;
  }

  async _getArtistTopTagLists(artists: ArtistMatchFields[]) {
    const now = Date.now();
    const keys = artists.map(
      (artist) => String(artist.artistMbid || "").trim() || this._artistKey(artist.name),
    );
    const missing = artists
      .map((artist, index) => ({ key: keys[index] ?? "", artist }))
      .filter(({ key }) => key && !((this.artistTopTagsCache.get(key)?.expiresAt ?? 0) > now));
    if (missing.length > 0) {
      const lists: { name: string }[][] = await musicData.getArtistTagLists(
        missing.map(({ artist }) => ({ mbid: artist.artistMbid, name: artist.name })),
      );
      missing.forEach(({ key }, position) => {
        const tags = [
          ...new Map(
            (lists[position] ?? []).map((tag) => [this._artistKey(tag.name), tag.name] as const),
          ).values(),
        ];
        this.artistTopTagsCache.set(key, {
          value: tags.slice(0, 12),
          expiresAt: now + ARTIST_TOP_TRACKS_CACHE_TTL_MS,
        });
      });
    }
    return keys.map((key) => this.artistTopTagsCache.get(key)?.value || []);
  }

  _matchedTag(tags: readonly string[] | null | undefined, filters: FlowFilters) {
    for (const tag of tags ?? []) {
      const match = filters.tags.get(tagKey(tag));
      if (match) return match;
    }
    return null;
  }

  async _keepByTags<T extends { artist: HarvestArtist; name: string }>(
    entries: T[],
    filters: FlowFilters,
    blockedTags: ReadonlySet<string> | undefined,
  ) {
    const blocked = blockedTags ?? new Set<string>();
    if (
      entries.length === 0 ||
      (filters.tags.size === 0 && filters.excludeTags.size === 0 && blocked.size === 0)
    ) {
      return entries;
    }
    const missing = entries.filter((entry) => !entry.artist.tags?.length);
    const fetched = missing.length
      ? await this._getArtistTopTagLists(
          missing.map((entry) => ({ name: entry.name, artistMbid: artistMbidOf(entry.artist) })),
        )
      : [];
    const fetchedTags = new Map(missing.map((entry, index) => [entry, fetched[index]]));
    return entries.filter((entry) => {
      const tags = entry.artist.tags?.length ? entry.artist.tags : fetchedTags.get(entry) || [];
      if (hasBlockedTag(tags, blocked)) return false;
      if (tags.some((tag) => filters.excludeTags.has(tagKey(tag)))) return false;
      return filters.tags.size === 0 || this._matchedTag(tags, filters) !== null;
    });
  }

  async _collectYearReleases(artistName: string, artistMbid: string | null) {
    const earliest = new Map<string, YearRelease>();
    const addRelease = (candidate: YearRelease) => {
      if (!Number.isFinite(candidate.year) || candidate.year <= 0 || !candidate.title) return;
      const key = candidate.albumMbid || this._releaseKey(candidate.title);
      const known = earliest.get(key);
      if (!known || candidate.year < known.year) earliest.set(key, candidate);
    };
    if (artistMbid) {
      const metadataArtist = await getArtistByMbid(artistMbid).catch(() => null);
      for (const album of metadataArtist?.albums ?? []) {
        addRelease({
          albumMbid: album.id,
          deezerId: null,
          title: album.title,
          year: Number(getYear(album.firstReleaseDate)),
          listeners: album.listeners,
          type: album.type,
          secondaryTypes: album.secondaryTypes,
        });
      }
    }
    if (earliest.size === 0) {
      const artist = await getDeezerArtist(artistName);
      for (const album of artist ? await getDeezerAlbumsForArtist(artist) : []) {
        addRelease({
          albumMbid: null,
          deezerId: album.id,
          title: album.title,
          year: Number(album["first-release-date"]),
          listeners: null,
          type: null,
          secondaryTypes: [],
        });
      }
    }
    return [...earliest.values()];
  }

  async _releasesInYears(
    artistName: string,
    filters: FlowFilters,
    owned: Ownership | null,
    artistMbid: string | null = null,
  ) {
    const releases = await this._collectYearReleases(artistName, artistMbid);
    return releases.filter(
      (release) =>
        this._matchesYearRange(release.year, filters.yearFrom, filters.yearTo) &&
        !owned?.ownedAlbums.has(release.title.toLowerCase()),
    );
  }

  _selectMetadataYearTrack(
    albumTracks: Awaited<ReturnType<FlowTrackSource["_getMetadataAlbumTrackList"]>>,
    topKeys: ReadonlySet<string>,
    topMbids: ReadonlySet<string>,
    deepDive: boolean,
  ): {
    priority: YearFallbackCandidate["priority"];
    track: Awaited<ReturnType<FlowTrackSource["_getMetadataAlbumTrackList"]>>[number] | undefined;
  } {
    if (deepDive) return { priority: "fallback", track: shuffle(albumTracks)[0] };
    const known = albumTracks.filter(
      (track) =>
        topKeys.has(this._releaseKey(track.title)) ||
        Boolean(track.recordingId && topMbids.has(track.recordingId)),
    );
    if (known.length > 0) return { priority: "top", track: shuffle(known)[0] };
    const popular = albumTracks.filter((track) => track.popular);
    if (popular.length > 0) return { priority: "popular", track: shuffle(popular)[0] };
    return { priority: "fallback", track: shuffle(albumTracks)[0] };
  }

  async _pickFallbackTrackFromYearRelease(
    release: YearRelease,
    isOwned: (title: string) => boolean,
    topTracks: ArtistTopTrack[],
    deepDive: boolean,
  ): Promise<YearFallbackCandidate | null> {
    const topKeys = new Set(topTracks.map((track) => this._releaseKey(track.name)));
    const topMbids = new Set(
      topTracks.map((track) => String(track.mbid || "").trim()).filter(Boolean),
    );
    if (release.albumMbid) {
      const albumTracks = (
        await this._getMetadataAlbumTrackList(release.albumMbid).catch(() => [])
      ).filter((track) => track.title && !isOwned(track.title));
      const { priority, track } = this._selectMetadataYearTrack(
        albumTracks,
        topKeys,
        topMbids,
        deepDive,
      );
      if (!track) return null;
      return {
        priority,
        pick: {
          trackName: track.title,
          albumName: release.title,
          albumMbid: release.albumMbid,
          trackMbid: track.recordingId || null,
          durationMs: track.durationMs ?? null,
          releaseYear: String(release.year),
        },
      };
    }
    if (release.deezerId == null) return null;
    const albumTracks = (await deezerGetAlbumTracks(release.deezerId).catch(() => [])).filter(
      (track) => !isOwned(track.trackName),
    );
    const known = deepDive
      ? []
      : albumTracks.filter((track) => topKeys.has(this._releaseKey(track.trackName)));
    let track: (typeof albumTracks)[number] | undefined;
    if (deepDive) track = shuffle(albumTracks)[0];
    else if (known.length > 0) track = shuffle(known)[0];
    else track = [...albumTracks].sort((left, right) => right.rank - left.rank)[0];
    if (!track) return null;
    return {
      priority: known.length > 0 ? "top" : "fallback",
      pick: {
        trackName: track.trackName,
        albumName: release.title,
        durationMs: track.duration_ms,
        releaseYear: String(release.year),
      },
    };
  }

  _orderYearFallbackReleases(releases: YearRelease[], deepDive: boolean) {
    if (deepDive) return shuffle(releases);
    const isLiveOrCompilation = (release: YearRelease) =>
      [release.type, ...release.secondaryTypes]
        .map((type) =>
          String(type || "")
            .trim()
            .toLowerCase(),
        )
        .some((type) => type === "live" || type === "compilation");
    return [...releases].sort((left, right) => {
      const quality = Number(isLiveOrCompilation(left)) - Number(isLiveOrCompilation(right));
      return quality || (right.listeners ?? 0) - (left.listeners ?? 0);
    });
  }

  _selectBestYearFallback(
    fallbackPicks: readonly (YearFallbackCandidate | null)[],
    deepDive: boolean,
  ) {
    const available = fallbackPicks.filter(
      (candidate): candidate is YearFallbackCandidate => candidate !== null,
    );
    if (deepDive) return available[0]?.pick ?? null;
    const known = available.find((candidate) => candidate.priority === "top");
    if (known) return known.pick;
    const popular = available.find((candidate) => candidate.priority === "popular");
    if (popular) return popular.pick;
    return available[0]?.pick ?? null;
  }

  async _pickTrackInYears(
    artistName: string,
    filters: FlowFilters,
    deepDive: boolean,
    owned: Ownership | null = null,
    artistMbid: string | null = null,
    songTaste: SongTaste = NO_SONG_TASTE,
  ): Promise<TrackPick | null> {
    const releases = await this._releasesInYears(artistName, filters, owned, artistMbid);
    if (releases.length === 0) return null;
    const byTitle = new Map(releases.map((release) => [this._releaseKey(release.title), release]));
    const byMbid = new Map(releases.map((release) => [release.albumMbid, release]));
    const releaseFor = (track: ArtistTopTrack) =>
      track.albumMbid
        ? byMbid.get(track.albumMbid)
        : byTitle.get(this._releaseKey(track.albumName));
    const isOwned = (title: string) => owned?.ownedTitles.has(title.trim().toLowerCase()) === true;
    const { fresh: topTracks } = await this._getRankedTopTracks(
      artistName,
      artistMbid,
      deepDive,
      songTaste,
    );
    const hit = this._pickTrackFromRanges(
      topTracks,
      this._deepDiveRanges(deepDive),
      (track) => Boolean(releaseFor(track)) && !isOwned(track.name),
    );
    const hitRelease = hit && releaseFor(hit);
    if (hit && hitRelease) {
      return {
        trackName: hit.name,
        albumName: hitRelease.title,
        albumMbid: hit.albumMbid,
        trackMbid: hit.mbid,
        durationMs: hit.durationMs,
        releaseYear: String(hitRelease.year),
      };
    }
    const orderedReleases = this._orderYearFallbackReleases(releases, deepDive);
    const fallbackPicks = await Promise.all(
      orderedReleases
        .slice(0, 3)
        .map((release) =>
          this._pickFallbackTrackFromYearRelease(release, isOwned, topTracks, deepDive),
        ),
    );
    return this._selectBestYearFallback(fallbackPicks, deepDive);
  }

  async _pickTrack(
    name: string,
    filters: FlowFilters,
    deepDive: boolean,
    owned: Ownership | null = null,
    artistMbid: string | null = null,
    songTaste: SongTaste = NO_SONG_TASTE,
  ): Promise<TrackPick | null> {
    if (this._hasYears(filters))
      return this._pickTrackInYears(name, filters, deepDive, owned, artistMbid, songTaste);
    const ranges = this._deepDiveRanges(deepDive);
    const { all, fresh } = await this._getRankedTopTracks(name, artistMbid, deepDive, songTaste);
    return this._pickTopTrack(fresh, ranges, owned) ?? this._pickTopTrack(all, ranges, owned);
  }

  _pickTopTrack(
    trackList: ArtistTopTrack[],
    ranges: DeepDiveRange[],
    owned: Ownership | null,
  ): TrackPick | null {
    const pick = owned
      ? this._pickTrackFromRangesWithOwnedAlbums(
          trackList,
          owned.ownedTitles,
          owned.ownedAlbums,
          ranges,
        )?.pick
      : this._pickTrackFromRanges(trackList, ranges);
    return pick
      ? {
          trackName: pick.name,
          albumName: pick.albumName,
          albumMbid: pick.albumMbid,
          trackMbid: pick.mbid,
          durationMs: pick.durationMs,
        }
      : null;
  }

  _takeHarvestBatch(
    artists: HarvestArtist[],
    cursor: number,
    end: number,
    seenArtistKeys: Set<string>,
    excludeArtistKeys: ReadonlySet<string>,
  ) {
    const batch: { artist: HarvestArtist; name: string }[] = [];
    let nextCursor = cursor;
    while (batch.length < HARVEST_BATCH && nextCursor < end) {
      const artist = artists[nextCursor];
      nextCursor += 1;
      if (!artist) continue;
      const name = String(artist.name || artist.artistName || "").trim();
      if (!this._artistKey(name) || matchesArtistKeys(artist, seenArtistKeys)) continue;
      if (matchesArtistKeys(artist, excludeArtistKeys)) continue;
      artistMatchKeys(artist).forEach((key) => seenArtistKeys.add(key));
      batch.push({ artist, name });
    }
    return { batch, nextCursor };
  }

  async _harvestArtists(artists: HarvestArtist[], limit: number, options: HarvestOptions) {
    const { filters, excludeArtistKeys, blockedTags, pick } = options;
    const end = Math.min(artists.length, options.maxArtists ?? artists.length);
    const tracks: FlowTrackEntry[] = [];
    const seenArtistKeys = new Set<string>();
    let cursor = 0;
    while (tracks.length < limit && cursor < end) {
      const { batch, nextCursor } = this._takeHarvestBatch(
        artists,
        cursor,
        end,
        seenArtistKeys,
        excludeArtistKeys,
      );
      cursor = nextCursor;
      const eligible = await this._keepByTags(batch, filters, blockedTags);
      const candidates = eligible.map(({ artist, name }) => ({
        artist,
        name,
        pending: Promise.resolve()
          .then(() => pick(artist, name))
          .catch(() => null),
      }));
      // Consume in ranked order, so only lookups needed to fill the plan can delay it.
      for (const { artist, name, pending } of candidates) {
        const picked = await pending;
        if (!picked) continue;
        const entry = this._buildTrackEntry({
          artistMbid: artistMbidOf(artist),
          ...picked,
          artistName: name,
          reason: artist.reason,
        });
        if (entry) tracks.push(entry);
        if (tracks.length >= limit) break;
      }
    }
    return tracks;
  }

  _selectFromCandidates(candidates: FlowTrackEntry[], count: number, usedArtistKeys: Set<string>) {
    const picked = [];
    for (const candidate of candidates) {
      if (picked.length >= count) break;
      const artistKeys = artistMatchKeys(candidate);
      if (artistKeys.length === 0 || matchesArtistKeys(candidate, usedArtistKeys)) continue;
      artistKeys.forEach((key) => usedArtistKeys.add(key));
      picked.push(candidate);
    }
    return picked;
  }

  _assembleFlowPlan({
    candidateMap,
    excludeArtistKeys,
    lastRunArtistKeys = new Set(),
    targetSize,
    sourceTargets,
  }: {
    candidateMap: Record<FlowSource, FlowTrackEntry[]>;
    excludeArtistKeys: ReadonlySet<string>;
    lastRunArtistKeys?: ReadonlySet<string>;
    targetSize: number;
    sourceTargets: Record<FlowSource, number>;
  }) {
    const orderedSources: FlowSource[] = ["newReleases", "focus", "mix", "discover", "trending"];
    const favorites = candidateMap.favorites.slice(
      0,
      Math.min(sourceTargets.favorites, targetSize),
    );
    const differentSong = notFavoriteSong(favorites);
    const pool = (source: FlowSource) => candidateMap[source].filter(differentSong);
    const otherSize = targetSize - favorites.length;
    const usedArtistKeys = new Set(excludeArtistKeys);
    const primaryTracks = orderedSources.flatMap((source) =>
      this._selectFromCandidates(pool(source), sourceTargets[source], usedArtistKeys),
    );
    if (primaryTracks.length < otherSize) {
      primaryTracks.push(
        ...this._selectFromCandidates(
          lastRunLast(orderedSources.flatMap(pool), lastRunArtistKeys),
          otherSize - primaryTracks.length,
          usedArtistKeys,
        ),
      );
    }
    return { primaryTracks: interleaveFavorites(favorites, primaryTracks.slice(0, otherSize)) };
  }

  _buildFilters(flow: FlowRunSpec, blockedTags: ReadonlySet<string>): FlowFilters {
    const requested = dedupeNames(flow.tags);
    const allowed = withoutBlockedTags(requested, blockedTags);
    const tags = new Map<string, string>();
    for (const tag of allowed.length > 0 ? allowed : requested) {
      const key = tagKey(tag);
      if (key && !tags.has(key)) tags.set(key, tag);
    }
    return {
      tags,
      excludeTags: new Set((flow.excludeTags ?? []).map(tagKey).filter(Boolean)),
      yearFrom: flow.yearFrom ?? null,
      yearTo: flow.yearTo ?? null,
    };
  }

  async buildFlowRunPlan(flow: FlowRunSpec, lastRunArtists: readonly LastRunTrack[] = []) {
    const requestedSize = Number(flow.size || 0);
    const targetSize =
      Number.isFinite(requestedSize) && requestedSize > 0 ? Math.round(requestedSize) : 30;
    const sourceTargets = splitFlowTotal(
      flow.mix || { discover: 34, mix: 33, trending: 33 },
      targetSize,
    );
    if (!sourceTargets) return { primaryTracks: [] };
    const ownerUserId = flow.ownerUserId ?? null;
    const blockedTags = getBlockedTagKeys(ownerUserId);
    const excludeArtistKeys = new Set(this._buildFeedbackExcludeKeys(ownerUserId));
    const libraryArtistKeys = await this._getLibraryArtistKeySet().catch(() => new Set<string>());
    const outsideLibrary = new Set([...excludeArtistKeys, ...libraryArtistKeys]);
    const songsFromLastRun = lastRunSongKeys(lastRunArtists);
    const userId = ownerUserId ?? this._firstActiveAdminId();
    const heard = userId == null ? [] : recentlyHeard(userId, Date.now() - ON_REPEAT_MS).songKeys;
    const base = {
      ownerUserId,
      deepDive: flow.deepDive === true,
      filters: this._buildFilters(flow, blockedTags),
      blockedTags,
      lastRunArtistKeys: buildArtistMatchKeySet(
        lastRunArtists.map(({ artistName, artistMbid, artistAliases }) => ({
          artistName,
          artistMbid,
          artistAliases,
        })),
      ),
      lastRunSongKeys: songsFromLastRun,
      songTaste: {
        heardSongKeys: new Set([...songsFromLastRun, ...heard]),
        songFit: userId == null ? null : await getSongFit(userId),
      },
    };
    const sources: Record<FlowSource, (limit: number) => Promise<FlowTrackEntry[]>> = {
      discover: (limit) =>
        this.getDiscoverTracks(limit, { ...base, excludeArtistKeys: outsideLibrary }),
      mix: (limit) => this.getMixTracks(limit, { ...base, excludeArtistKeys }),
      trending: (limit) =>
        this.getTrendingTracks(limit, { ...base, excludeArtistKeys: outsideLibrary }),
      focus: (limit) =>
        this.getFocusTracks(limit, flow, {
          ...base,
          excludeArtistKeys,
          libraryArtistKeys,
        }),
      newReleases: (limit) => this.getNewReleaseTracks(limit, { ...base, excludeArtistKeys }),
      favorites: (limit) => this.getFavoriteTracks(limit, base),
    };
    const harvested = await Promise.all(
      FLOW_SOURCES.map(async (source) => {
        if (sourceTargets[source] <= 0) return [];
        try {
          return await sources[source](
            source === "favorites"
              ? sourceTargets.favorites
              : Math.max(targetSize, this._harvestLimitFor(sourceTargets[source])),
          );
        } catch (error) {
          logger.warn(
            "flows",
            `Skipped the ${source} source for flow ${flow.id || "preview"}: ${asAppError(error)?.message}`,
          );
          return [];
        }
      }),
    );
    const candidateMap: Record<FlowSource, FlowTrackEntry[]> = {
      discover: [],
      mix: [],
      trending: [],
      focus: [],
      newReleases: [],
      favorites: [],
    };
    FLOW_SOURCES.forEach((source, index) => {
      candidateMap[source] = harvested[index] ?? [];
    });
    return this._assembleFlowPlan({
      candidateMap,
      excludeArtistKeys,
      lastRunArtistKeys: base.lastRunArtistKeys,
      targetSize,
      sourceTargets,
    });
  }

  async getFavoriteTracks(
    limit: number,
    context: Partial<SourceContext> = {},
    {
      random = Math.random,
      stat,
    }: { random?: () => number; stat?: (path: string) => Promise<unknown> } = {},
  ) {
    const { ownerUserId, filters, lastRunSongKeys } = { ...DEFAULT_CONTEXT, ...context };
    const userId = ownerUserId ?? this._firstActiveAdminId();
    if (userId == null || limit <= 0) return [];
    const blocked = getBlockedArtistKeys(String(userId));
    const now = Date.now();
    const candidates = loadFavoriteCandidates(
      userId,
      now,
      (copy) =>
        !matchesArtistKeys(copy, blocked) &&
        this._matchesYearRange(copy.releaseYear, filters.yearFrom, filters.yearTo),
    );
    const ranked = rankFavorites(candidates, {
      heard: recentlyHeard(userId, now - ON_REPEAT_MS),
      lastRunSongKeys,
      random,
    });
    const mbids = new Map<string, string>();
    for (const { artistName, artistMbid } of ranked) {
      if (artistMbid && !mbids.has(artistName)) mbids.set(artistName, artistMbid);
    }
    const keepArtists =
      filters.tags.size > 0 || filters.excludeTags.size > 0
        ? async (names: string[]) => {
            const entries = names.map((name) => ({
              name,
              artist: { name, artistMbid: mbids.get(name) ?? null },
            }));
            const kept = await this._keepByTags(entries, filters, undefined);
            return new Set(kept.map((entry) => entry.name));
          }
        : undefined;
    const picks = await pickFavorites(ranked, limit, {
      batchSize: HARVEST_BATCH,
      artistLimit: FILTERED_ARTIST_LIMIT,
      stat,
      keepArtists,
    });
    return picks.flatMap((pick) => {
      const reason = pick.favorited ? "One of your favorites" : "One you play often";
      const entry = this._buildTrackEntry({ ...pick, reason });
      return entry ? [{ ...entry, libraryFile: { path: pick.path, readOnly: pick.readOnly } }] : [];
    });
  }

  async getDiscoverTracks(limit: number, context: Partial<SourceContext> = {}) {
    const {
      ownerUserId,
      deepDive,
      filters,
      excludeArtistKeys,
      blockedTags,
      lastRunArtistKeys,
      songTaste,
    } = { ...DEFAULT_CONTEXT, ...context };
    const recommendations = this._getRecommendations(ownerUserId);
    if (recommendations.length === 0) {
      throw new Error("No discovery recommendations available. Update discovery cache first.");
    }
    const artists = recommendations.map((recommendation) => {
      const seed =
        recommendation.supportingSeeds?.find((entry) => entry.artistName)?.artistName ||
        recommendation.sourceArtists?.[0];
      return {
        ...recommendation,
        tags: ownTags(recommendation),
        reason: seed ? `Similar to ${seed}` : "Recommended for you",
      };
    });
    return this._harvestArtists(
      lastRunLast(
        drawByWeight(artists, (_artist, place) => (1 + place / TOP_RECOMMENDATIONS) ** -3),
        lastRunArtistKeys,
      ),
      limit,
      {
        filters,
        excludeArtistKeys,
        blockedTags,
        pick: (artist, name) =>
          this._pickTrack(name, filters, deepDive, null, artistMbidOf(artist), songTaste),
      },
    );
  }

  async _getTrendingChart(limit: number) {
    const { getChartTracks } = await import("../discovery/trendingCharts.ts");
    return getChartTracks(limit);
  }

  async getTrendingTracks(limit: number, context: Partial<SourceContext> = {}) {
    const { ownerUserId, filters, excludeArtistKeys, blockedTags } = {
      ...DEFAULT_CONTEXT,
      ...context,
    };
    const chart = await this._getTrendingChart(
      this._isFiltered(filters) ? FILTERED_CHART_LIMIT : Math.max(limit * 3, 50),
    );
    const chartTracks = new Map<string, (typeof chart)[number]>();
    for (const track of chart) {
      if (!chartTracks.has(track.artistName)) chartTracks.set(track.artistName, track);
    }
    const boostOf = tasteBoost(this._getRecommendations(ownerUserId));
    const artists = [...chartTracks.keys()]
      .map((name, place) => ({
        artist: { name, reason: "Trending this week" },
        score: boostOf({ name }) / (CHART_RANK_DAMPING + place),
      }))
      .sort((left, right) => right.score - left.score)
      .map(({ artist }) => artist);
    return this._harvestArtists(artists, limit, {
      filters,
      excludeArtistKeys,
      blockedTags,
      pick: async (_artist, name) => {
        const track = chartTracks.get(name);
        if (!track) return null;
        const { trackName, albumName, durationMs } = track;
        if (!this._hasYears(filters)) return { trackName, albumName, durationMs };
        const release = albumName
          ? (await this._releasesInYears(name, filters, null)).find(
              (entry) => normalizeTitle(entry.title) === normalizeTitle(albumName),
            )
          : null;
        return release
          ? {
              trackName,
              durationMs,
              albumName: release.title,
              releaseYear: String(release.year),
            }
          : null;
      },
    });
  }

  async _getLibraryOwnership(artistId: ArtistMatchFields["id"]): Promise<Ownership> {
    const key = String(artistId ?? "");
    if (!key) {
      return { ownedTitles: new Set(), ownedAlbums: new Set() };
    }
    const cached = this.libraryOwnershipCache.get(key);
    if (cached?.data && cached.expiresAt > Date.now()) {
      return cached.data;
    }
    const { albums, tracks } = buildLibraryReadModel(
      getLibraryForArtistReferences({
        source: "all",
        availableOnly: false,
        references: [artistId],
      }),
    );
    const titles = (values: string[]) =>
      new Set(values.map((value) => value.trim().toLowerCase()).filter(Boolean));
    const data = {
      ownedTitles: titles(
        tracks
          .filter((track) => track.available)
          .map((track) => String(track.trackName || track.title || "")),
      ),
      ownedAlbums: titles(
        albums
          .filter((album) => album.available)
          .map((album) => String(album.albumName || album.title || "")),
      ),
    };
    this.libraryOwnershipCache.set(key, {
      data,
      expiresAt: Date.now() + LIBRARY_OWNERSHIP_CACHE_TTL_MS,
    });
    return data;
  }

  _getLibraryArtists(): ArtistMatchFields[] {
    return [...iterateLibraryArtistProjection({ pageSize: 100 })];
  }

  /** Leans to the artists someone plays, while the rest of the Library still gets a turn. */
  _drawByListening(artists: ArtistMatchFields[], ownerUserId: number | null) {
    const userId = ownerUserId ?? this._firstActiveAdminId();
    if (userId == null) return shuffle(artists);
    const weights = getListeningWeights(userId, getUserDiscovery(userId, 1).body.basedOn);
    return drawByWeight(
      artists,
      (artist) =>
        (1 + Math.max(0, ...artistProbeKeys(artist).map((key) => weights.get(key) ?? 0))) ** 2,
    );
  }

  async getMixTracks(limit: number, context: Partial<SourceContext> = {}) {
    const { ownerUserId, deepDive, filters, excludeArtistKeys, lastRunArtistKeys, songTaste } = {
      ...DEFAULT_CONTEXT,
      ...context,
    };
    const artists = this._getLibraryArtists();
    if (artists.length === 0) {
      throw new Error("No artists in library. Add artists to enable Mix.");
    }
    return this._harvestArtists(
      lastRunLast(this._drawByListening(artists, ownerUserId), lastRunArtistKeys).map((artist) => ({
        ...artist,
        reason: "In your Library",
      })),
      limit,
      {
        filters,
        excludeArtistKeys,
        maxArtists: Math.max(
          limit * 2,
          this._isFiltered(filters) ? FILTERED_ARTIST_LIMIT : LIBRARY_ARTIST_LIMIT,
        ),
        pick: async (artist, name) =>
          this._pickTrack(
            name,
            filters,
            deepDive,
            await this._getLibraryOwnership(artist.id),
            artistMbidOf(artist),
            songTaste,
          ),
      },
    );
  }

  async _buildFocusArtistPool(
    seeds: string[],
    limit: number,
    filters: FlowFilters,
    recommendations: Recommendation[] = [],
  ) {
    const perGroup = Math.min(150, Math.max(limit * 6, 60));
    const groups = await Promise.all([
      ...seeds.map(async (seed) => ({
        reason: `Similar to ${seed}`,
        artists: await this._getSimilarArtists(seed, perGroup).catch(() => []),
      })),
      ...[...filters.tags.values()].map(async (tag) => ({
        reason: `Tagged ${tag}`,
        artists: await this._getTagArtists(tag, perGroup).catch(() => []),
      })),
      ...[...filters.tags.values()].map((tag) => ({
        reason: `Tagged ${tag}`,
        artists: recommendations
          .filter((artist) => ownTags(artist)?.some((own) => tagKey(own) === tagKey(tag)))
          .map(({ name, id }) => ({ name, mbid: id })),
      })),
    ]);
    const boostOf = tasteBoost(recommendations);
    const ranked: { artist: HarvestArtist; score: number; groups: Set<number> }[] = [];
    const byKey = new Map<string, (typeof ranked)[number]>();
    const deepest = Math.max(0, ...groups.map((group) => group.artists.length));
    for (let rank = 0; rank < deepest; rank += 1) {
      for (const [groupIndex, { reason, artists }] of groups.entries()) {
        const candidate = artists[rank];
        if (!candidate) continue;
        const name = candidate.name.trim();
        if (!name) continue;
        const artist = {
          name,
          artistMbid: candidate.mbid?.trim() || null,
          reason,
        };
        let entry = artistProbeKeys(artist)
          .map((key) => byKey.get(key))
          .find((match) => match !== undefined);
        if (!entry) {
          entry = { artist, score: 0, groups: new Set() };
          ranked.push(entry);
          for (const key of artistMatchKeys(artist)) {
            byKey.set(key, byKey.get(key) ?? entry);
          }
        }
        if (entry.groups.has(groupIndex)) continue;
        entry.groups.add(groupIndex);
        entry.score += 1 / (FOCUS_RANK_DAMPING + rank);
      }
    }
    return ranked
      .map(({ artist, score }) => ({ artist, score: score * boostOf(artist) }))
      .sort((left, right) => right.score - left.score)
      .map(({ artist }) => artist);
  }

  async getFocusTracks(limit: number, flow: FlowRunSpec, context: Partial<SourceContext> = {}) {
    const {
      ownerUserId,
      deepDive,
      filters,
      excludeArtistKeys,
      libraryArtistKeys,
      blockedTags,
      lastRunArtistKeys,
      songTaste,
    } = { ...DEFAULT_CONTEXT, ...context };
    const seeds = dedupeNames([
      ...(flow.relatedArtists ?? []),
      ...(flow.recentListening && ownerUserId != null
        ? getRecentListeningArtists(ownerUserId)
        : []),
    ]);
    if (limit <= 0 || (filters.tags.size === 0 && seeds.length === 0)) return [];
    const pool = await this._buildFocusArtistPool(
      seeds,
      limit,
      filters,
      this._getRecommendations(ownerUserId),
    );
    const typed = dedupeNames(flow.relatedArtists ?? []).filter((seed) => !this._isMbid(seed));
    const library = typed.length > 0 ? this._getLibraryArtists() : [];
    const added = typed.map((seed) => {
      const keys = buildArtistMatchKeySet([{ artistName: seed }]);
      const owned = library.find((artist) => matchesArtistKeys(artist, keys));
      return {
        ...owned,
        name: owned?.name ?? owned?.artistName ?? seed,
        reason: "Artist you added",
      };
    });
    const candidates = [
      ...shuffle(added),
      ...pool.filter((artist) => !matchesArtistKeys(artist, libraryArtistKeys)),
    ];
    return this._harvestArtists(lastRunLast(candidates, lastRunArtistKeys), limit, {
      filters,
      excludeArtistKeys,
      blockedTags,
      pick: async (artist, name) =>
        this._pickTrack(
          name,
          filters,
          deepDive,
          artist.id != null ? await this._getLibraryOwnership(artist.id) : null,
          artistMbidOf(artist),
          songTaste,
        ),
    });
  }

  _firstDefined(...values: unknown[]) {
    for (const value of values) {
      if (value != null && value !== "") return value;
    }
    return undefined;
  }

  _normalizeAlbumTrackRow(entry: AlbumTrackRow) {
    const trackName = this._trimOrNull(
      this._firstDefined(entry.name, entry.title, entry.trackName),
    );
    if (!trackName) return null;
    return {
      trackName,
      trackMbid: this._trimOrNull(
        this._firstDefined(entry.recordingId, entry.recordingMbid, entry.mbid, entry.id),
      ),
      durationMs: this._normalizeDurationMs(entry.durationMs),
      releaseMbid: entry.releaseMbid || null,
      trackNumber: entry.trackPosition ?? null,
      discNumber: entry.mediumNumber ?? null,
    };
  }

  async _getMetadataAlbumTrackList(albumMbid: string) {
    const safeAlbumMbid = String(albumMbid || "").trim();
    if (!safeAlbumMbid) return [];
    return getAlbumTracksByAlbumMbid(safeAlbumMbid);
  }

  async _findTrackInArtistTopTracks(artistName: string, albumTitle: string) {
    try {
      const trackList = await this._getArtistTopTrackList(artistName);
      const albumKey = this._releaseTitleKey(albumTitle);
      const albumMatch = trackList.find(
        (entry) => entry.albumName && this._releaseTitleKey(entry.albumName) === albumKey,
      );
      return albumMatch ? this._normalizeAlbumTrackRow(albumMatch) : null;
    } catch {
      return null;
    }
  }

  async _pickTrackFromRelease({
    artistName,
    albumTitle,
    albumMbid = null,
    releaseYear = null,
  }: {
    artistName: string;
    albumTitle: string;
    albumMbid?: string | null;
    releaseYear?: string | null;
  }): Promise<TrackPick | null> {
    const normalizedArtist = this._trimOrNull(artistName);
    const normalizedAlbum = this._trimOrNull(albumTitle);
    if (!normalizedArtist || !normalizedAlbum) return null;

    let pick = null;
    if (albumMbid) {
      pick = await this._getMetadataAlbumTrackList(albumMbid)
        .then((tracks) => {
          const lead = leadTrack(tracks, normalizedAlbum);
          return lead ? this._normalizeAlbumTrackRow(lead) : null;
        })
        .catch(() => null);
    }
    if (!pick) {
      pick = await this._findTrackInArtistTopTracks(normalizedArtist, normalizedAlbum);
    }
    if (!pick) return null;
    return {
      trackName: pick.trackName,
      albumName: normalizedAlbum,
      albumMbid,
      trackMbid: pick.trackMbid,
      durationMs: pick.durationMs,
      releaseMbid: pick.releaseMbid,
      trackNumber: pick.trackNumber,
      discNumber: pick.discNumber,
      releaseYear,
    };
  }

  async _getRecentReleases(limit: number): Promise<RecentRelease[]> {
    const { getRecentMissingReleases } = await import("../discovery/recentReleases.ts");
    return getRecentMissingReleases(limit);
  }

  async getNewReleaseTracks(limit: number, context: Partial<SourceContext> = {}) {
    const { filters, excludeArtistKeys } = { ...DEFAULT_CONTEXT, ...context };
    if (limit <= 0) return [];
    const albums = await this._getRecentReleases(
      this._isFiltered(filters) ? FILTERED_ARTIST_LIMIT : limit,
    );
    const releaseArtistKey = (artist: HarvestArtist) =>
      artistMbidOf(artist) ?? `name:${this._artistKey(String(artist.name ?? ""))}`;
    const releaseArtists = albums.map((album) => ({
      album,
      artist: {
        name: album.artistName,
        artistMbid: album.artistMbid || null,
        reason: "New release",
      },
    }));
    const albumsByArtist = Map.groupBy(releaseArtists, ({ artist }) => releaseArtistKey(artist));
    return this._harvestArtists(
      [...albumsByArtist.values()].flatMap(([entry]) => (entry ? [entry.artist] : [])),
      limit,
      {
        filters,
        excludeArtistKeys,
        pick: async (artist) => {
          for (const { album } of albumsByArtist.get(releaseArtistKey(artist)) ?? []) {
            const releaseYear = String(album.releaseDate || "").slice(0, 4) || null;
            if (!this._matchesYearRange(releaseYear, filters.yearFrom, filters.yearTo)) continue;
            const pick = await this._pickTrackFromRelease({
              artistName: album.artistName,
              albumTitle: album.albumName,
              albumMbid: album.releaseGroupMbid || null,
              releaseYear,
            });
            if (pick) return pick;
          }
          return null;
        },
      },
    );
  }
}

export const flowTrackSource = new FlowTrackSource();
