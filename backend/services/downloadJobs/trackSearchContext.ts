import { guessArtistMbid } from "../artistMatch.ts";
import { findTrackReleaseGroup } from "../apiClients/crossProvider.ts";
import { searchDeezerTracks } from "../apiClients/deezer.ts";
import { normalizeMatchText, titleSimilarity } from "../trackMatching/nativeMatcher.ts";
import { withoutFeaturedArtists, withoutRemasterLabel } from "../trackMatching/titleText.ts";
import {
  getAlbumByMbid,
  getArtistByMbid,
  isCreditedArtist,
  isMetadataNotFoundError,
  listArtistAlbums,
  resolveAlbumByArtistAndTitle,
} from "../providers/metadataProvider.ts";
import {
  getYear,
  pickResolvedDurationMs,
  releaseGroupRank,
  scoreTextMatch as scoreTextMatchBase,
  selectAlbumRelease,
} from "../providers/metadataRanking.ts";
import createCache from "../apiClients/simpleCache.ts";
import { sameVersion, trackRequestFor } from "../releaseManifest.ts";
import { resolveReleaseManifest } from "../releaseResolver.ts";
import { type DownloadTrackFields, normalizeStringList } from "../downloadUtils.ts";
import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { trackSearchArtist } from "./trackSearchQueries.ts";
import type { NormalizedAlbum, NormalizedRelease } from "../providers/metadataMappers.ts";

type ResolvedTrack = DownloadTrackFields & {
  artistName: string;
  trackName: string;
  titleAliases?: string[];
  albumName: string | null;
  albumAliases?: string[];
  artistMbid: string | null;
  albumMbid: string | null;
  trackMbid: string | null;
  releaseMbid: string | null;
  recordingMbidAliases: string[];
  releaseYear: string | null;
  durationMs: number | null;
  artistAliases: string[];
  metadataUnreachable?: boolean;
};

type ReleaseContextTrack = ReturnType<typeof mapReleaseContextTracks>[number];
type ReleaseContextMatch = ReturnType<typeof matchTrackByTitle<ReleaseContextTrack>>;
type ReleaseContext = {
  albumName: string | null;
  artists: NormalizedAlbum["artists"];
  ownRelease: boolean;
  releaseYear: string | null;
  albumTrackCount: number | null;
  albumTrackTitles: string[];
  tracks: ReleaseContextTrack[];
  identityTracks?: ReleaseContextTrack[];
  releaseIds: string[];
  unknown?: undefined;
};
type UnknownAlbum = { unknown: true } & {
  [Key in Exclude<keyof ReleaseContext, "unknown">]?: undefined;
};

type RankableRelease = Awaited<ReturnType<typeof listArtistAlbums>>[number];

type MatchableTrack = {
  title?: string | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  recordingId?: string | null;
};

const CONTEXT_CACHE_TTL_SECONDS = 15 * 60;
const MAX_CACHE_ENTRIES = 500;
type Lookup<T> = T | Promise<T>;
type ReleaseGroupSearch =
  | { id: string; title: string; releaseYear: ReturnType<typeof getYear> }
  | typeof UNREACHABLE
  | null;
type ReleaseContextLookup = ReleaseContext | UnknownAlbum | null;
const artistAliasCache = createCache<Lookup<string[]>>(
  CONTEXT_CACHE_TTL_SECONDS,
  MAX_CACHE_ENTRIES,
);
const releaseGroupSearchCache = createCache<Lookup<ReleaseGroupSearch>>(
  CONTEXT_CACHE_TTL_SECONDS,
  MAX_CACHE_ENTRIES,
);
const releaseContextCache = createCache<Lookup<ReleaseContextLookup>>(
  CONTEXT_CACHE_TTL_SECONDS,
  MAX_CACHE_ENTRIES,
);
const MATCHER_OPTIONS = { extended: true };

function scoreCandidateYear(targetYear: string | null, candidateDate: string | null) {
  const candidateYear = getYear(candidateDate);
  if (!targetYear || !candidateYear) return 0;
  return candidateYear === targetYear ? 10 : -5;
}

function rankCandidates<T extends RankableRelease>(
  candidates: T[],
  expectedTitle: string,
  expectedYear: string | number | null = null,
) {
  const list = Array.isArray(candidates) ? candidates : [];
  const targetYear = getYear(expectedYear);
  return [...list]
    .map((candidate) => {
      const title = candidate.title || "";
      const titleScore = scoreTextMatchBase(title, expectedTitle, MATCHER_OPTIONS);
      const yearScore = scoreCandidateYear(targetYear, candidate.firstReleaseDate || null);
      return {
        candidate,
        score: titleScore + yearScore,
      };
    })
    .sort((left, right) => right.score - left.score)
    .map(({ candidate }) => candidate);
}

function matchesAlbumTitle(
  actualTitle: string | null | undefined,
  expectedTitle: string | null | undefined,
) {
  return (
    !actualTitle ||
    !expectedTitle ||
    scoreTextMatchBase(actualTitle, expectedTitle, MATCHER_OPTIONS) >= 85
  );
}

export async function fetchArtistAliases(artistMbid: string | null | undefined) {
  const key = String(artistMbid || "").trim();
  if (!key || isVariousArtistsCredit(null, key)) return [];
  const cachedAliases = artistAliasCache.get(key);
  if (cachedAliases !== undefined) return cachedAliases;
  const promise = (async () => {
    try {
      const artist = await getArtistByMbid(key);
      const aliases = Array.isArray(artist.aliases)
        ? artist.aliases.map((entry) => String(entry || "").trim()).filter(Boolean)
        : [];
      return [...new Set(aliases)].slice(0, 8);
    } catch {
      return [];
    }
  })();
  artistAliasCache.set(key, promise);
  const aliases = await promise;
  artistAliasCache.set(key, aliases);
  return aliases;
}

// A release group is a track's when one of its releases lists the track. One
// the provider has no tracklist for, as for many singles, is the track's when
// it has the track's title. Null means metadata could not be read.
async function holdsTrack(albumMbid: string, track: DownloadTrackFields) {
  const context = await fetchReleaseContext(albumMbid);
  if (!context) return null;
  if (context.unknown) return false;
  if (!context.identityTracks?.length) {
    return scoreTextMatchBase(context.albumName, track.trackName, MATCHER_OPTIONS) >= 85;
  }
  return Boolean(
    matchTrackByTitle(context.identityTracks, track.trackName, track.trackNumber, track.discNumber),
  );
}

const UNREACHABLE = Symbol("metadata unreachable");

async function lookupAlbumByArtistAndTitle(
  safeArtist: string,
  safeMbid: string,
  safeAlbum: string,
  releaseYear: DownloadTrackFields["releaseYear"],
  holds: (albumMbid: string) => Promise<boolean>,
  noteFailure: (error: unknown) => void,
) {
  try {
    const resolvedId = await resolveAlbumByArtistAndTitle({
      artistName: safeArtist,
      artistMbid: safeMbid,
      albumTitle: safeAlbum,
      releaseYear,
      holds,
    });
    if (!resolvedId) return null;
    const album = await getAlbumByMbid(resolvedId).catch(() => null);
    return {
      id: String(resolvedId),
      title: String(album?.title || safeAlbum).trim() || safeAlbum,
      releaseYear: getYear(album?.releaseDate),
    };
  } catch (error) {
    noteFailure(error);
    return null;
  }
}

async function lookupAlbumFromArtistList(
  safeMbid: string,
  safeAlbum: string,
  releaseYear: DownloadTrackFields["releaseYear"],
  holds: (albumMbid: string) => Promise<boolean>,
  noteFailure: (error: unknown) => void,
) {
  try {
    const albums = safeMbid ? await listArtistAlbums(safeMbid) : [];
    const candidates = albums.filter(
      (album) => album.id && matchesAlbumTitle(album.title, safeAlbum),
    );
    for (const best of rankCandidates(candidates, safeAlbum, releaseYear)) {
      if (!(await holds(best.id))) continue;
      return {
        id: String(best.id),
        title: String(best.title || safeAlbum).trim() || safeAlbum,
        releaseYear: getYear(best.firstReleaseDate),
      };
    }
  } catch (error) {
    noteFailure(error);
  }
  return null;
}

// A guessed release group must list the track, so a search that finds an
// album of the same name, such as another of an artist's self-titled albums,
// is not the track's. A search metadata could not answer is not remembered.
// A track that names no album, as Last.fm stations often send, takes the
// album its song is on, and a song search that fails finds no album.
async function resolveReleaseGroup(track: DownloadTrackFields): Promise<ReleaseGroupSearch> {
  const safeAlbum = String(track.albumName || "").trim();
  const safeArtist = String(track.artistName || "").trim();
  const safeMbid = String(track.artistMbid || "").trim();
  if (!safeAlbum && !safeMbid) return null;
  const cacheKey = JSON.stringify([safeArtist, safeMbid, safeAlbum, track.trackName]);
  const cachedReleaseGroup = releaseGroupSearchCache.get(cacheKey);
  if (cachedReleaseGroup !== undefined) return cachedReleaseGroup;
  const state = { unreachable: false };
  const holds = async (albumMbid: string) => {
    const held = await holdsTrack(albumMbid, track);
    if (held === null) state.unreachable = true;
    return held === true;
  };
  const noteFailure = (error: unknown) => {
    if (!isMetadataNotFoundError(error)) state.unreachable = true;
  };
  const songReleaseGroup = async () => {
    const id = await findTrackReleaseGroup(
      {
        artistMbid: safeMbid,
        artistName: safeArtist,
        trackName: String(track.trackName || "").trim(),
        albumName: "",
      },
      {
        // A release that does not list the song gives way to the next one, and
        // a release that cannot be read stops the search.
        accept: async (albumMbid) => {
          const held = await holdsTrack(albumMbid, track);
          if (held === null) {
            state.unreachable = true;
            return null;
          }
          return held;
        },
      },
    );
    if (!id || !(await holds(id))) {
      return state.unreachable ? UNREACHABLE : null;
    }
    const album = await fetchReleaseContext(id);
    return {
      id,
      title: album?.albumName ?? "",
      releaseYear: album?.releaseYear ?? null,
    };
  };
  const promise = (async () => {
    if (!safeAlbum) return songReleaseGroup();
    const direct = await lookupAlbumByArtistAndTitle(
      safeArtist,
      safeMbid,
      safeAlbum,
      track.releaseYear,
      holds,
      noteFailure,
    );
    if (direct) return direct;
    const fromList = await lookupAlbumFromArtistList(
      safeMbid,
      safeAlbum,
      track.releaseYear,
      holds,
      noteFailure,
    );
    if (fromList) return fromList;
    return state.unreachable ? UNREACHABLE : null;
  })();
  releaseGroupSearchCache.set(cacheKey, promise);
  const resolved = await promise;
  if (resolved === UNREACHABLE) releaseGroupSearchCache.delete(cacheKey);
  else releaseGroupSearchCache.set(cacheKey, resolved);
  return resolved;
}

type RawReleaseData =
  | {
      media?: {
        tracks?: {
          title?: string;
          name?: string;
          position?: number;
          length?: number;
          recording?: { id?: string; title?: string; length?: number };
        }[];
      }[];
    }
  | null
  | undefined;

function finiteNumberOrNull(value: unknown) {
  return value != null && Number.isFinite(Number(value)) ? Number(value) : null;
}

function toFlattenedReleaseTrack(
  track: NonNullable<NonNullable<NonNullable<RawReleaseData>["media"]>[number]["tracks"]>[number],
) {
  const recording = track.recording || null;
  const trackTitle = String(recording?.title || track.title || track.name || "").trim();
  if (!trackTitle) return null;
  return {
    title: trackTitle,
    trackNumber: finiteNumberOrNull(track.position),
    durationMs: finiteNumberOrNull(track.length) ?? finiteNumberOrNull(recording?.length),
    recordingId: recording?.id ? String(recording.id) : null,
  };
}

function _flattenReleaseTracks(releaseData: RawReleaseData) {
  const media = Array.isArray(releaseData?.media) ? releaseData.media : [];
  const tracks = [];
  for (const medium of media) {
    const mediumTracks = Array.isArray(medium.tracks) ? medium.tracks : [];
    for (const track of mediumTracks) {
      const flattened = toFlattenedReleaseTrack(track);
      if (flattened) tracks.push(flattened);
    }
  }
  return tracks;
}

export function matchTrackByTitle<T extends MatchableTrack>(
  tracks: T[] | null | undefined,
  trackName: string | null | undefined,
  trackNumber: number | null = null,
  discNumber: number | null = null,
) {
  const safeTrackName = String(trackName || "").trim();
  if (!safeTrackName) return null;
  const expectedTrackNumber = Number(trackNumber);
  const expectedDiscNumber = Number(discNumber) > 0 ? Number(discNumber) : 1;
  const positionMatch = (track: T) =>
    (Number(track.trackNumber) === expectedTrackNumber ? 2 : 0) +
    (Number(track.discNumber || 1) === expectedDiscNumber ? 1 : 0);
  const best =
    [...(Array.isArray(tracks) ? tracks : [])]
      .filter((track) => sameVersion(track.title, safeTrackName))
      .map((track) => ({
        ...track,
        _score: scoreTextMatchBase(track.title, safeTrackName, MATCHER_OPTIONS),
      }))
      .sort((left, right) => {
        const scoreDifference = right._score - left._score;
        if (scoreDifference !== 0) return scoreDifference;
        if (!Number.isFinite(expectedTrackNumber) || expectedTrackNumber <= 0) return 0;
        return positionMatch(right) - positionMatch(left);
      })[0] || null;
  if (!best || best._score < 82) return null;
  return best;
}

// A recording ID names a track only on a release that also gives it the
// track's title, on any edition and under an ID MusicBrainz has since merged.
function matchRecording(releaseContext: ReleaseContext | null, track: DownloadTrackFields) {
  const recording = String(track.trackMbid || "")
    .trim()
    .toLowerCase();
  if (!recording) return null;
  return matchTrackByTitle(
    releaseContext?.identityTracks?.filter((entry) =>
      [entry.recordingId, ...entry.recordingAliases].some(
        (id) =>
          String(id || "")
            .trim()
            .toLowerCase() === recording,
      ),
    ),
    track.trackName,
    track.trackNumber,
    track.discNumber,
  );
}

function findCreditedReleaseArtist(base: ResolvedTrack, releaseContext: ReleaseContext | null) {
  if (!releaseContext) return null;
  const existingArtistMbid = String(base.artistMbid || "")
    .trim()
    .toLowerCase();
  return (
    releaseContext.artists.find(
      (artist) => artist.id && String(artist.id).trim().toLowerCase() === existingArtistMbid,
    ) ??
    releaseContext.artists.find(
      (artist) => artist.id && isCreditedArtist(base.artistName, artist),
    ) ??
    null
  );
}

function findIdentityMatchedReleaseTrack(
  base: ResolvedTrack,
  releaseContext: ReleaseContext | null,
  existingTrackMbid: string,
) {
  if (!existingTrackMbid) return null;
  const byRecording = matchRecording(releaseContext, base);
  if (byRecording) return byRecording;
  return matchTrackByTitle(
    releaseContext?.identityTracks?.filter(
      (track) =>
        String(track.id || "")
          .trim()
          .toLowerCase() === existingTrackMbid,
    ),
    base.trackName,
    base.trackNumber,
    base.discNumber,
  );
}

function resolveReleaseTrackTitles(
  matchedTrack: ReleaseContextMatch,
  releaseContext: ReleaseContext | null,
) {
  if (Array.isArray(matchedTrack?.releaseTrackTitles)) {
    return matchedTrack.releaseTrackTitles;
  }
  if (Array.isArray(releaseContext?.albumTrackTitles)) {
    return releaseContext.albumTrackTitles;
  }
  return [];
}

function resolveVerifiedTrackMbid(
  existingTrackMbid: string,
  identityMatchedTrack: ReleaseContextMatch,
  titleMatchedTrack: ReleaseContextMatch,
  releaseContext: ReleaseContext | null,
  verifiedRecording: string | null,
) {
  if (identityMatchedTrack?.recordingId) {
    // Preserve a recording already present on any edition, or translate a
    // stored release-track ID through the exact edition that contains it.
    return identityMatchedTrack.recordingId;
  }
  if (!existingTrackMbid && titleMatchedTrack?.recordingId) {
    return titleMatchedTrack.recordingId;
  }
  // An album without a tracklist cannot contradict a recording ID another
  // album that lists the song verified.
  if (verifiedRecording && !releaseContext?.identityTracks?.length) return verifiedRecording;
  // Do not carry an unverified legacy ID into recording-ID validation.
  return null;
}

function findTitleMatchedReleaseTrack(base: ResolvedTrack, releaseContext: ReleaseContext | null) {
  return [releaseContext?.tracks, releaseContext?.identityTracks].reduce<ReleaseContextMatch>(
    (found, tracks) =>
      found || matchTrackByTitle(tracks, base.trackName, base.trackNumber, base.discNumber),
    null,
  );
}

function applyMatchedTrackPosition(base: ResolvedTrack, matchedTrack: ReleaseContextMatch) {
  if (!matchedTrack) return;
  base.trackNumber = finiteNumberOrNull(matchedTrack.trackNumber);
  base.discNumber = base.trackNumber ? matchedTrack.discNumber || null : null;
}

function applyReleaseContext(
  base: ResolvedTrack,
  releaseContext: ReleaseContext | null,
  verifiedRecording: string | null = null,
) {
  const creditedArtist = findCreditedReleaseArtist(base, releaseContext);
  if (creditedArtist) base.artistMbid = creditedArtist.id;
  if (releaseContext?.releaseYear && !base.releaseYear) {
    base.releaseYear = releaseContext.releaseYear;
  }
  const titleMatchedTrack = findTitleMatchedReleaseTrack(base, releaseContext);
  const existingTrackMbid = String(base.trackMbid || "")
    .trim()
    .toLowerCase();
  const identityMatchedTrack = findIdentityMatchedReleaseTrack(
    base,
    releaseContext,
    existingTrackMbid,
  );
  const matchedTrack = identityMatchedTrack || titleMatchedTrack;
  base.trackMbid = resolveVerifiedTrackMbid(
    existingTrackMbid,
    identityMatchedTrack,
    titleMatchedTrack,
    releaseContext,
    verifiedRecording,
  );
  base.recordingMbidAliases = mergedRecordingIds(releaseContext, base.trackMbid);
  applyMatchedTrackPosition(base, matchedTrack);
  base.albumTrackCount = matchedTrack?.releaseTrackCount ?? releaseContext?.albumTrackCount ?? null;
  base.albumTrackTitles = resolveReleaseTrackTitles(matchedTrack, releaseContext);
  return matchedTrack;
}

// Files tagged before MusicBrainz merged a recording carry the old ID, on
// whichever release of the group listed it.
function mergedRecordingIds(releaseContext: ReleaseContext | null, recordingMbid: string | null) {
  const current = String(recordingMbid || "")
    .trim()
    .toLowerCase();
  if (!current) return [];
  const merged = (releaseContext?.identityTracks || [])
    .filter(
      (track) =>
        String(track.recordingId || "")
          .trim()
          .toLowerCase() === current,
    )
    .flatMap((track) => track.recordingAliases);
  return [
    ...new Set(
      merged
        .map((entry) =>
          String(entry || "")
            .trim()
            .toLowerCase(),
        )
        .filter((entry) => entry && entry !== current),
    ),
  ];
}

function mapReleaseContextTracks(release: Pick<NormalizedRelease, "tracks"> | null | undefined) {
  const source = Array.isArray(release?.tracks) ? release.tracks : [];
  const releaseTrackTitles = source.map((track) => track.title).filter(Boolean);
  return source.map((track) => ({
    id: track.id || null,
    title: track.title,
    trackNumber: track.trackPosition || track.trackNumber || null,
    discNumber: track.mediumNumber || null,
    durationMs: track.durationMs || null,
    recordingId: track.recordingId || null,
    recordingAliases: track.oldRecordingIds,
    artistId: track.artistId,
    credits: track.credits,
    releaseTrackCount: source.length || null,
    releaseTrackTitles,
  }));
}

const UNKNOWN_ALBUM = Object.freeze({ unknown: true });

function isVariousArtistsAlbum(album: NormalizedAlbum, artists: NormalizedAlbum["artists"]) {
  const albumArtist = artists.find((artist) => artist.id === album.artistId) ?? artists[0];
  return isVariousArtistsCredit(albumArtist?.name, album.artistId || albumArtist?.id || null);
}

// The artist's own Album, EP or Single, as releaseGroupRank ranks it, not a
// compilation, live or Various Artists release that only carries the song.
function isOwnRelease(album: NormalizedAlbum, artists: NormalizedAlbum["artists"]) {
  return (
    releaseGroupRank({ type: album.type, secondaryTypes: album.secondaryTypes }) === 0 &&
    !isVariousArtistsAlbum(album, artists)
  );
}

async function fetchReleaseContext(
  albumMbid: string | null | undefined,
): Promise<ReleaseContextLookup> {
  const key = String(albumMbid || "").trim();
  if (!key) return null;
  const cachedContext = releaseContextCache.get(key);
  if (cachedContext !== undefined) return cachedContext;
  const promise = (async () => {
    try {
      const album = await getAlbumByMbid(key, {
        withFallbackReleases: "required",
      });
      const artists = (Array.isArray(album.artists) ? album.artists : []).toSorted(
        (left, right) => Number(right.id === album.artistId) - Number(left.id === album.artistId),
      );
      const ownRelease = isOwnRelease(album, artists);
      const pickedRelease = selectAlbumRelease(album);
      if (!pickedRelease) {
        return {
          albumName: String(album.title || "").trim() || null,
          artists,
          ownRelease,
          releaseYear: getYear(album.releaseDate),
          albumTrackCount: null,
          albumTrackTitles: [],
          tracks: [],
          releaseIds: [],
        };
      }
      const tracks = mapReleaseContextTracks(pickedRelease);
      const identityTracks = (Array.isArray(album.releases) ? album.releases : []).flatMap(
        mapReleaseContextTracks,
      );
      return {
        albumName: String(album.title || "").trim() || null,
        artists,
        ownRelease,
        releaseYear: getYear(pickedRelease.releaseDate) || getYear(album.releaseDate),
        albumTrackCount: tracks.length > 0 ? tracks.length : null,
        albumTrackTitles: tracks.map((track) => track.title),
        tracks,
        identityTracks,
        releaseIds: album.releases.map((release) => release.id),
      };
    } catch (error) {
      return isMetadataNotFoundError(error) ? UNKNOWN_ALBUM : null;
    }
  })();
  releaseContextCache.set(key, promise);
  const resolved = await promise;
  if (resolved) releaseContextCache.set(key, resolved);
  else releaseContextCache.delete(key);
  return resolved;
}

// The edition the job asks for decides its place, length, and the album's
// whole tracklist, so they all describe one release.
async function applyReleaseManifest(
  base: ResolvedTrack,
  { guessedRecording = false }: { guessedRecording?: boolean } = {},
) {
  // A recording matched only by title may come from another edition, and
  // would keep the job off the edition it asks for.
  const job = guessedRecording ? { ...base, trackMbid: null, recordingMbidAliases: [] } : base;
  const manifest = await resolveReleaseManifest(job);
  if (!manifest) return null;
  const request = trackRequestFor(job, manifest);
  if (!request) return null;
  base.releaseMbid = manifest.releaseMbid;
  base.trackMbid = request.trackMbid;
  base.recordingMbidAliases = request.recordingMbidAliases;
  base.trackNumber = request.trackNumber;
  base.discNumber = request.discNumber;
  base.albumTrackCount = request.albumTrackCount;
  base.albumTrackTitles = request.albumTrackTitles;
  base.titleAliases = request.titleAliases;
  base.albumAliases = request.albumAliases;
  return request;
}

function collectVariousArtistAliases(releaseContext: ReleaseContext) {
  return releaseContext.artists
    .filter((entry) => isVariousArtistsCredit(entry.name, entry.id))
    .flatMap((entry) => entry.aliases);
}

function extractPerformerAliasNames(track: DownloadTrackFields, releaseContext: ReleaseContext) {
  const listed = matchRecording(releaseContext, track);
  const credit = listed?.credits?.[0];
  const artistId = listed?.artistId || credit?.mbid;
  const artist = releaseContext.artists.find((entry) => entry.id === artistId);
  const names = [credit?.name, artist?.name, ...(artist?.aliases ?? [])].filter(
    (name): name is string => name !== undefined,
  );
  return { names, artistId };
}

// Older jobs stored Various Artists' own aliases, such as "(Karaoke) Various
// Artists", which name no performer.
function creditedAliases(
  track: DownloadTrackFields,
  releaseContext: ReleaseContext | null,
): string[] {
  const stored = normalizeStringList(track.artistAliases);
  if (!releaseContext || !isVariousArtistsCredit(track.artistName, track.artistMbid)) return stored;
  const { names, artistId } = extractPerformerAliasNames(track, releaseContext);
  const various = collectVariousArtistAliases(releaseContext);
  const kept = stored.filter((name) => !various.includes(name));
  return names.length && !isVariousArtistsCredit(names[0], artistId)
    ? [...new Set([...names, ...kept])]
    : kept;
}

export async function readCreditedAliases(track: DownloadTrackFields) {
  const context = await fetchReleaseContext(track.albumMbid);
  return creditedAliases(track, context?.unknown ? null : context);
}

// A complete release identity can skip release discovery. Its
// recording ID is still checked against the cached metadata tracklist so
// jobs created before that rule can be repaired safely.
function hasReleaseIdentity(track: ResolvedTrack) {
  return (
    Boolean(track.trackMbid && track.albumMbid) &&
    (track.durationMs ?? 0) > 0 &&
    Number(track.trackNumber) > 0 &&
    Array.isArray(track.albumTrackTitles) &&
    track.albumTrackTitles.length > 0
  );
}

type DeezerTrack = Awaited<ReturnType<typeof searchDeezerTracks>>[number];

const titleNumbers = (title: string) => {
  const groups: string[] = [];
  const base = title.replace(/\s*[[(]([^\])]*)[\])]/gu, (_, inner: string) => {
    const kept = withoutFeaturedArtists(` ${inner}`);
    if (kept && withoutRemasterLabel(`_ (${kept})`) !== "_") {
      groups.push(kept);
    }
    return " ";
  });
  const segments = base
    .split(/\s+(?:-|–|—)\s+/u)
    .map((segment) => withoutFeaturedArtists(` ${segment}`))
    .filter((segment, index) => index === 0 || withoutRemasterLabel(`_ - ${segment}`) !== "_");
  const text = normalizeMatchText([...segments, ...groups].join(" "));
  return (text.match(/\p{N}+|\b(?:ii|iii|iv|v|vi|vii|viii|ix|x)\b/gu) || []).sort().join(" ");
};

// A wrong length rejects the right file, so a Deezer length counts only when
// artist, title, numbers, and version all agree.
export function pickDeezerTrackLength(
  candidates: DeezerTrack[],
  track: { artistName: string; trackName: string; artistAliases?: string[] },
): number | null {
  const names = [track.artistName, ...(track.artistAliases || [])].filter(
    (name) => !isVariousArtistsCredit(name),
  );
  const match = candidates.find(
    (candidate) =>
      Number.isFinite(candidate.duration) &&
      Number(candidate.duration) > 0 &&
      names.some((name) => isCreditedArtist(name, { name: candidate.artist?.name })) &&
      sameVersion(candidate.title, track.trackName) &&
      titleSimilarity(track.trackName, candidate.title) >= 0.9 &&
      titleNumbers(candidate.title) === titleNumbers(track.trackName),
  );
  return match ? Math.round(Number(match.duration) * 1000) : null;
}

async function deezerTrackLength(track: ResolvedTrack) {
  try {
    const candidates = await searchDeezerTracks(
      `${trackSearchArtist(track)} ${track.trackName}`.trim(),
    );
    return pickDeezerTrackLength(candidates, track);
  } catch {
    return null;
  }
}

const trimToNull = (value: string | null | undefined) => String(value || "").trim() || null;

function buildInitialResolvedTrack(track: DownloadTrackFields): ResolvedTrack {
  const durationMs = finiteNumberOrNull(track.durationMs);
  return {
    ...track,
    artistName: String(track.artistName || "").trim(),
    trackName: String(track.trackName || "").trim(),
    albumName: trimToNull(track.albumName),
    artistMbid: trimToNull(track.artistMbid),
    albumMbid: trimToNull(track.albumMbid),
    trackMbid: trimToNull(track.trackMbid),
    releaseMbid: trimToNull(track.releaseMbid),
    recordingMbidAliases: [],
    releaseYear: getYear(track.releaseYear) || null,
    durationMs: durationMs != null ? Math.max(0, Math.round(durationMs)) : null,
    artistAliases: Array.isArray(track.artistAliases)
      ? track.artistAliases.map((entry) => String(entry || "").trim()).filter(Boolean)
      : [],
    titleAliases: [],
    albumAliases: [],
  };
}

function isArtistCreditedOnRelease(base: ResolvedTrack, album: ReleaseContext) {
  const targetMbid = base.artistMbid?.toLowerCase();
  return album.artists.some(
    (artist) =>
      (targetMbid && String(artist.id || "").toLowerCase() === targetMbid) ||
      isCreditedArtist(base.artistName, artist),
  );
}

function namesAnotherAlbum(releaseContext: ReleaseContext, base: ResolvedTrack) {
  return Boolean(
    releaseContext.albumName &&
    base.albumName &&
    !matchesAlbumTitle(releaseContext.albumName, base.albumName),
  );
}

// An album that lists the track's recording is the track's album under any
// name, so a source that names another edition or a single keeps the IDs it
// was matched to. A release that is not the artist's own, such as a
// compilation or a Various Artists album, only carries the recording, so it
// gives way to the album the source names. The recording it verified still
// names the song.
function droppedAlbumIdentity(base: ResolvedTrack, releaseContext: ReleaseContext) {
  const renamed = namesAnotherAlbum(releaseContext, base);
  const recording = matchRecording(releaseContext, base);
  const drop = renamed && (!releaseContext.ownRelease || !recording);
  return {
    renamed,
    drop,
    recording: drop && recording ? base.trackMbid : null,
  };
}

async function verifyExistingAlbumMbid(base: ResolvedTrack) {
  if (!base.albumMbid) {
    return { unreachable: false as const, releaseContext: null, recording: null };
  }
  const releaseContext = await fetchReleaseContext(base.albumMbid);
  if (!releaseContext) {
    return { unreachable: true as const, releaseContext: null, recording: null };
  }
  if (releaseContext.unknown) {
    clearAlbumIdentity(base);
    return { unreachable: false as const, releaseContext: null, recording: null };
  }
  const album = droppedAlbumIdentity(base, releaseContext);
  const credited = isArtistCreditedOnRelease(base, releaseContext);
  if (album.drop || !credited || !(await holdsTrack(base.albumMbid, base))) {
    const recording = credited ? album.recording : null;
    clearAlbumIdentity(base);
    base.trackMbid = recording;
    return { unreachable: false as const, releaseContext: null, recording };
  }
  if (album.renamed) {
    // Searches, folders, and tags follow the album name, so it is the
    // name of the album the IDs give.
    base.albumName = releaseContext.albumName;
    base.releaseYear = releaseContext.releaseYear;
  }
  return { unreachable: false as const, releaseContext, recording: null };
}

function clearAlbumIdentity(base: ResolvedTrack) {
  base.albumMbid = null;
  base.releaseMbid = null;
  base.trackMbid = null;
  base.albumTrackTitles = [];
}

async function hydrateArtistAliases(base: ResolvedTrack, releaseContext: ReleaseContext | null) {
  base.artistAliases = creditedAliases(base, releaseContext);
  if (base.artistAliases.length === 0) {
    base.artistAliases = await fetchArtistAliases(base.artistMbid);
  }
}

function clearUnlistedReleasePin(
  base: ResolvedTrack,
  releaseContext: ReleaseContext | null,
  releaseTrack: Awaited<ReturnType<typeof applyReleaseManifest>>,
) {
  if (releaseTrack || !releaseContext?.releaseIds) return;
  const pin = String(base.releaseMbid || "").toLowerCase();
  if (!releaseContext.releaseIds.some((id) => String(id).toLowerCase() === pin)) {
    base.releaseMbid = null;
  }
}

async function fetchKnownReleaseContext(
  albumMbid: string,
  initialReleaseContext: ReleaseContext | null,
) {
  if (initialReleaseContext) return initialReleaseContext;
  const fetched = await fetchReleaseContext(albumMbid);
  return fetched && !fetched.unknown ? fetched : null;
}

async function applyDiscoveredReleaseDetails(
  base: ResolvedTrack,
  initialReleaseContext: ReleaseContext | null,
  unreachable: boolean,
  verifiedRecording: string | null = null,
) {
  let releaseContext = initialReleaseContext;
  let matchedTrackDurationMs: number | null = null;
  if (base.albumMbid) {
    releaseContext = await fetchKnownReleaseContext(base.albumMbid, initialReleaseContext);
    const guessedRecording = !base.trackMbid;
    const matchedTrack = applyReleaseContext(base, releaseContext, verifiedRecording);
    const releaseTrack = await applyReleaseManifest(base, {
      guessedRecording,
    });
    clearUnlistedReleasePin(base, releaseContext, releaseTrack);
    matchedTrackDurationMs = releaseTrack?.durationMs || matchedTrack?.durationMs || null;
  } else if (!unreachable) {
    base.releaseMbid = null;
  }
  if (!base.albumMbid && !base.albumTrackTitles?.length) {
    // A tracklist the job brought from the Library still describes its album.
    base.albumTrackCount = null;
    base.albumTrackTitles = [];
    base.trackNumber = null;
    base.discNumber = null;
  }
  return { releaseContext, matchedTrackDurationMs };
}

async function resolveMissingAlbumGroup(base: ResolvedTrack) {
  if (!base.artistMbid) {
    base.artistMbid = await guessArtistMbid(base.artistName, {
      album: base.albumName,
    });
  }
  if (base.albumMbid) return false;
  const releaseGroup = await resolveReleaseGroup(base);
  if (releaseGroup === UNREACHABLE) return true;
  if (releaseGroup) {
    base.albumMbid = releaseGroup.id;
    base.albumName ||= releaseGroup.title || null;
    base.releaseYear ||= releaseGroup.releaseYear;
  }
  return false;
}

async function finalizeKnownReleaseIdentity(base: ResolvedTrack, releaseContext: ReleaseContext) {
  const matchedTrack = applyReleaseContext(base, releaseContext);
  const releaseTrack = await applyReleaseManifest(base);
  const durationMs = releaseTrack?.durationMs || matchedTrack?.durationMs;
  if (durationMs) base.durationMs = durationMs;
  await hydrateArtistAliases(base, releaseContext);
  return base;
}

// `metadataUnreachable` says the album named by the track could not be read
// because metadata was unreachable, so the result is not the album's.
export async function resolveTrackSearchContext(
  track: DownloadTrackFields,
): Promise<ResolvedTrack> {
  const base = buildInitialResolvedTrack(track);
  if (!base.artistName || !base.trackName) return base;
  const namesAlbum = Boolean(base.albumMbid || base.albumName || base.releaseMbid);
  const verified = await verifyExistingAlbumMbid(base);
  if (verified.unreachable) {
    return { ...base, trackMbid: null, metadataUnreachable: true };
  }
  if (hasReleaseIdentity(base) && verified.releaseContext) {
    return finalizeKnownReleaseIdentity(base, verified.releaseContext);
  }
  const unreachable = await resolveMissingAlbumGroup(base);
  const applied = await applyDiscoveredReleaseDetails(
    base,
    verified.releaseContext,
    unreachable,
    verified.recording,
  );
  base.durationMs = pickResolvedDurationMs({
    playlistDurationMs: base.durationMs,
    matchedTrackDurationMs: applied.matchedTrackDurationMs,
  });
  await hydrateArtistAliases(base, applied.releaseContext);
  if (!base.durationMs) base.durationMs = await deezerTrackLength(base);
  return namesAlbum && unreachable ? { ...base, metadataUnreachable: true } : base;
}
