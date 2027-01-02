import { isSymbolTitle } from "../providers/metadataRanking.ts";
import { guessArtistMbid } from "../artistMatch.ts";
import { findTrackReleaseGroup } from "../apiClients/crossProvider.ts";
import { searchDeezerTracks } from "../apiClients/deezer.ts";
import { normalizeMatchText, titleKey, titleSimilarity } from "../trackMatching/nativeMatcher.ts";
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
type ReleaseContext = Awaited<ReturnType<typeof readReleaseContext>>;

type RankableRelease = Awaited<ReturnType<typeof listArtistAlbums>>[number];

type MatchableTrack = {
  title?: string | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  recordingId?: string | null;
};

const MATCHER_OPTIONS = { extended: true };

const idOf = (value: unknown) =>
  String(value || "")
    .trim()
    .toLowerCase();
const trimToNull = (value: string | null | undefined) => String(value || "").trim() || null;

// Answers a lookup once per key, also while it is still running, and keeps the
// answers worth keeping.
function rememberLookup<Value>(keep: (value: Value) => boolean = () => true) {
  const cache = createCache<Value | Promise<Value>>(15 * 60, 500);
  return async (key: string, look: () => Promise<Value>) => {
    const known = cache.get(key);
    if (known !== undefined) return known;
    const pending = look();
    cache.set(key, pending);
    const value = await pending;
    if (keep(value)) cache.set(key, value);
    else cache.delete(key);
    return value;
  };
}

const UNREACHABLE = Symbol("metadata unreachable");
const UNKNOWN_ALBUM = Symbol("unknown album");
type ReleaseGroup = { id: string; title: string; releaseYear: ReturnType<typeof getYear> };

const rememberAliases = rememberLookup<string[]>();
const rememberReleaseGroup = rememberLookup<ReleaseGroup | typeof UNREACHABLE | null>(
  (group) => group !== UNREACHABLE,
);
const rememberReleaseContext = rememberLookup<ReleaseContext | typeof UNKNOWN_ALBUM | null>(
  (context) => context !== null,
);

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
  const targetYear = getYear(expectedYear);
  const scoreOf = ({ title, firstReleaseDate }: T) =>
    scoreTextMatchBase(title || "", expectedTitle, MATCHER_OPTIONS) +
    scoreCandidateYear(targetYear, firstReleaseDate || null);
  return candidates
    .map((candidate) => ({ candidate, score: scoreOf(candidate) }))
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

// A source can name one of an album's editions instead of the album ("Walt Disney Records
// The Legacy Collection: Pocahontas" for the Legacy Collection edition of the Pocahontas
// soundtrack), sometimes with the label in front.
function namesEdition(sourceTitle: string | null | undefined, editionTitle: string) {
  if (!sourceTitle) return false;
  if (matchesAlbumTitle(editionTitle, sourceTitle)) return true;
  const edition = normalizeMatchText(editionTitle);
  return edition.split(" ").length >= 3 && normalizeMatchText(sourceTitle).endsWith(edition);
}

export async function fetchArtistAliases(artistMbid: string | null | undefined) {
  const key = String(artistMbid || "").trim();
  if (!key || isVariousArtistsCredit(null, key)) return [];
  return rememberAliases(key, async () => {
    const artist = await getArtistByMbid(key).catch(() => null);
    return [...new Set(normalizeStringList(artist?.aliases))].slice(0, 8);
  });
}

// A release group is a track's when one of its releases lists the track. One
// the provider has no tracklist for, as for many singles, is the track's when
// it has the track's title. Null means metadata could not be read.
async function holdsTrack(albumMbid: string, track: DownloadTrackFields) {
  const context = await fetchReleaseContext(albumMbid);
  if (!context) return null;
  if (context === UNKNOWN_ALBUM) return false;
  if (!context.identityTracks.length) {
    return scoreTextMatchBase(context.albumName, track.trackName, MATCHER_OPTIONS) >= 85;
  }
  return Boolean(
    matchTrackByTitle(context.identityTracks, track.trackName, track.trackNumber, track.discNumber),
  );
}

// A guessed release group must list the track, so a search that finds an
// album of the same name, such as another of an artist's self-titled albums,
// is not the track's. A track that names no album, as Last.fm stations often
// send, takes the album its song is on.
async function findReleaseGroup(track: DownloadTrackFields, albumTitle: string) {
  const artistName = String(track.artistName || "").trim();
  const artistMbid = String(track.artistMbid || "").trim();
  const metadata = { unreachable: false };
  // Null, for a release that cannot be read, also stops a song search.
  const holds = async (albumMbid: string) => {
    const held = await holdsTrack(albumMbid, track);
    metadata.unreachable ||= held === null;
    return held;
  };
  const attempt = (lookup: Promise<ReleaseGroup | null>) =>
    lookup.catch((error: unknown) => {
      metadata.unreachable ||= !isMetadataNotFoundError(error);
      return null;
    });
  const bySong = async () => {
    const trackName = String(track.trackName || "").trim();
    const id = await findTrackReleaseGroup(
      { artistMbid, artistName, trackName, albumName: "" },
      { accept: holds },
    );
    if (!id || !(await holds(id))) return null;
    const album = await knownReleaseContext(id);
    return { id, title: album?.albumName ?? "", releaseYear: album?.releaseYear ?? null };
  };
  const byTitle = async () => {
    const id = await resolveAlbumByArtistAndTitle({
      artistName,
      artistMbid,
      albumTitle,
      releaseYear: track.releaseYear,
      holds: async (albumMbid) => (await holds(albumMbid)) === true,
    });
    if (!id) return null;
    const album = await getAlbumByMbid(id).catch(() => null);
    const title = trimToNull(album?.title) ?? albumTitle;
    return { id: String(id), title, releaseYear: getYear(album?.releaseDate) };
  };
  const byDiscography = async () => {
    const albums = artistMbid ? await listArtistAlbums(artistMbid) : [];
    const named = albums.filter(({ id, title }) => id && matchesAlbumTitle(title, albumTitle));
    for (const { id, title, firstReleaseDate } of rankCandidates(
      named,
      albumTitle,
      track.releaseYear,
    )) {
      if (await holds(id))
        return {
          id: String(id),
          title: trimToNull(title) ?? albumTitle,
          releaseYear: getYear(firstReleaseDate),
        };
    }
    return null;
  };
  const found = albumTitle
    ? ((await attempt(byTitle())) ?? (await attempt(byDiscography())))
    : await bySong();
  return found ?? (metadata.unreachable ? UNREACHABLE : null);
}

async function resolveReleaseGroup(track: DownloadTrackFields) {
  const [artistName, artistMbid, albumTitle] = [
    track.artistName,
    track.artistMbid,
    track.albumName,
  ].map((value) => String(value || "").trim());
  if (!albumTitle && !artistMbid) return null;
  return rememberReleaseGroup(
    JSON.stringify([artistName, artistMbid, albumTitle, track.trackName]),
    () => findReleaseGroup(track, albumTitle ?? ""),
  );
}

function finiteNumberOrNull(value: unknown) {
  return value != null && Number.isFinite(Number(value)) ? Number(value) : null;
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
  const [best] = (tracks ?? [])
    .filter((track) => sameVersion(track.title, safeTrackName))
    .map((track) => ({
      ...track,
      _score: scoreTextMatchBase(track.title, safeTrackName, MATCHER_OPTIONS),
    }))
    .sort(
      (left, right) =>
        right._score - left._score ||
        (expectedTrackNumber > 0 ? positionMatch(right) - positionMatch(left) : 0),
    );
  return best && best._score >= 82 ? best : null;
}

const matchRequested = (tracks: ReleaseContextTrack[] | undefined, track: DownloadTrackFields) =>
  matchTrackByTitle(tracks, track.trackName, track.trackNumber, track.discNumber);

// A recording ID names a track only on a release that also gives it the
// track's title, on any edition and under an ID MusicBrainz has since merged.
function matchRecording(releaseContext: ReleaseContext | null, track: DownloadTrackFields) {
  const recording = idOf(track.trackMbid);
  if (!recording) return null;
  const isRecording = (id: unknown) => idOf(id) === recording;
  return matchRequested(
    releaseContext?.identityTracks.filter((entry) =>
      [entry.recordingId, ...entry.recordingAliases].some(isRecording),
    ),
    track,
  );
}

function findCreditedReleaseArtist(base: ResolvedTrack, { artists }: ReleaseContext) {
  const known = artists.filter(({ id }) => id);
  return (
    known.find(({ id }) => idOf(id) === idOf(base.artistMbid)) ??
    known.find((artist) => isCreditedArtist(base.artistName, artist))
  );
}

const NO_RELEASE: ReleaseContext = {
  albumName: null,
  artists: [],
  ownRelease: false,
  releaseYear: null,
  albumTrackCount: null,
  albumTrackTitles: [],
  tracks: [],
  identityTracks: [],
  releaseIds: [],
  editionTitles: [],
};

// The track on this release, under its stored recording or release-track ID or
// else its title, and the recording ID that names. A stored ID the release does
// not confirm is dropped, not carried into recording-ID validation.
function matchOnRelease(
  base: ResolvedTrack,
  release: ReleaseContext,
  verifiedRecording: string | null,
) {
  const stored = idOf(base.trackMbid);
  const underId = release.identityTracks.filter(({ id }) => stored && idOf(id) === stored);
  const byId = matchRecording(release, base) ?? matchRequested(underId, base);
  const byTitle =
    matchRequested(release.tracks, base) ?? matchRequested(release.identityTracks, base);
  const confirmed = stored ? byId : byTitle;
  // An album without a tracklist cannot contradict a recording ID another
  // album that lists the song verified.
  const verified = release.identityTracks.length > 0 ? null : verifiedRecording;
  return { track: byId ?? byTitle, trackMbid: confirmed?.recordingId || verified };
}

function applyReleaseContext(
  base: ResolvedTrack,
  release: ReleaseContext,
  verifiedRecording: string | null = null,
) {
  base.artistMbid = findCreditedReleaseArtist(base, release)?.id ?? base.artistMbid;
  base.releaseYear ||= release.releaseYear;
  const { track, trackMbid } = matchOnRelease(base, release, verifiedRecording);
  base.trackMbid = trackMbid;
  base.recordingMbidAliases = mergedRecordingIds(release, base.trackMbid);
  base.albumTrackCount = track?.releaseTrackCount ?? release.albumTrackCount;
  base.albumTrackTitles = track?.releaseTrackTitles ?? release.albumTrackTitles;
  if (track) {
    base.trackNumber = finiteNumberOrNull(track.trackNumber);
    base.discNumber = base.trackNumber ? track.discNumber : null;
  }
  return track;
}

// Files tagged before MusicBrainz merged a recording carry the old ID, on
// whichever release of the group listed it.
function mergedRecordingIds(release: ReleaseContext, recordingMbid: string | null) {
  const current = idOf(recordingMbid);
  const merged = release.identityTracks
    .filter(({ recordingId }) => current && idOf(recordingId) === current)
    .flatMap(({ recordingAliases }) => recordingAliases.map(idOf));
  return [...new Set(merged)].filter((id) => id && id !== current);
}

function mapReleaseContextTracks(
  release: Pick<NormalizedRelease, "tracks" | "id"> | null | undefined,
) {
  const source = Array.isArray(release?.tracks) ? release.tracks : [];
  const releaseTrackTitles = source.map((track) => track.title).filter(Boolean);
  return source.map((track) => ({
    releaseId: release?.id,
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

async function readReleaseContext(albumMbid: string) {
  const album = await getAlbumByMbid(albumMbid, { withFallbackReleases: "required" });
  const artists = album.artists.toSorted(
    (left, right) => Number(right.id === album.artistId) - Number(left.id === album.artistId),
  );
  const picked = selectAlbumRelease(album);
  const releases = picked ? album.releases : [];
  const tracks = mapReleaseContextTracks(picked);
  return {
    albumName: trimToNull(album.title),
    artists,
    ownRelease: isOwnRelease(album, artists),
    releaseYear: getYear(picked?.releaseDate) || getYear(album.releaseDate),
    albumTrackCount: tracks.length || null,
    albumTrackTitles: tracks.map(({ title }) => title),
    tracks,
    identityTracks: releases.flatMap(mapReleaseContextTracks),
    releaseIds: releases.map(({ id }) => id),
    editionTitles: releases.map(({ title }) => trimToNull(title)).filter((title) => title !== null),
  };
}

async function fetchReleaseContext(albumMbid: string | null | undefined) {
  const key = String(albumMbid || "").trim();
  if (!key) return null;
  return rememberReleaseContext(key, () =>
    readReleaseContext(key).catch((error: unknown) =>
      isMetadataNotFoundError(error) ? UNKNOWN_ALBUM : null,
    ),
  );
}

async function knownReleaseContext(albumMbid: string | null | undefined) {
  const release = await fetchReleaseContext(albumMbid);
  return release === UNKNOWN_ALBUM ? null : release;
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

function readPerformer(track: DownloadTrackFields, release: ReleaseContext) {
  const listed = matchRecording(release, track);
  const credit = listed?.credits?.[0];
  const artistId = listed?.artistId || credit?.mbid;
  const artist = release.artists.find((entry) => entry.id === artistId);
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
  const { names, artistId } = readPerformer(track, releaseContext);
  const various = releaseContext.artists
    .filter((entry) => isVariousArtistsCredit(entry.name, entry.id))
    .flatMap((entry) => entry.aliases);
  const kept = stored.filter((name) => !various.includes(name));
  return names.length && !isVariousArtistsCredit(names[0], artistId)
    ? [...new Set([...names, ...kept])]
    : kept;
}

export async function readCreditedAliases(track: DownloadTrackFields) {
  return creditedAliases(track, await knownReleaseContext(track.albumMbid));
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

type NamedTrack = { artistName: string; trackName: string; artistAliases?: string[] };

// A wrong length rejects the right file, so a Deezer track counts only when
// artist, title, numbers, and version all agree.
function sameDeezerTracks(candidates: DeezerTrack[], track: NamedTrack) {
  const names = [track.artistName, ...(track.artistAliases || [])].filter(
    (name) => !isVariousArtistsCredit(name),
  );
  return candidates.filter(
    (candidate) =>
      Number.isFinite(candidate.duration) &&
      Number(candidate.duration) > 0 &&
      names.some((name) => isCreditedArtist(name, { name: candidate.artist?.name })) &&
      sameVersion(candidate.title, track.trackName) &&
      titleSimilarity(track.trackName, candidate.title) >= 0.9 &&
      titleNumbers(candidate.title) === titleNumbers(track.trackName),
  );
}

export function pickDeezerTrackLength(candidates: DeezerTrack[], track: NamedTrack): number | null {
  const [match] = sameDeezerTracks(candidates, track);
  return match ? Math.round(Number(match.duration) * 1000) : null;
}

/** Whether Deezer has the artist's recording at this length. */
export const isDeezerRecording = (track: NamedTrack & { durationMs: number }) =>
  searchDeezerTracks(`${track.artistName} ${track.trackName}`)
    .then((candidates) =>
      sameDeezerTracks(candidates, track).some(
        ({ duration }) => Math.abs(Number(duration) * 1000 - track.durationMs) <= 2_000,
      ),
    )
    .catch(() => false);

const deezerTrackLength = (track: ResolvedTrack) =>
  searchDeezerTracks(`${trackSearchArtist(track)} ${track.trackName}`.trim())
    .then((candidates) => pickDeezerTrackLength(candidates, track))
    .catch(() => null);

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
    artistAliases: normalizeStringList(track.artistAliases),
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

// On a Various Artists album, the singer is credited on the song, not the album.
function isArtistCreditedOnTrack(base: ResolvedTrack, releaseContext: ReleaseContext) {
  const track =
    matchRecording(releaseContext, base) ??
    matchTrackByTitle(
      releaseContext.identityTracks.length ? releaseContext.identityTracks : releaseContext.tracks,
      base.trackName,
      base.trackNumber,
      base.discNumber,
    );
  if (!track) return false;
  const targetMbid = base.artistMbid?.toLowerCase();
  if (targetMbid && String(track.artistId || "").toLowerCase() === targetMbid) return true;
  return (track.credits ?? []).some(
    (credit) =>
      (targetMbid && String(credit.mbid || "").toLowerCase() === targetMbid) ||
      isCreditedArtist(base.artistName, { name: credit.name }),
  );
}

function catalogueRecordingCredit(base: ResolvedTrack, album: ReleaseContext, recording: string) {
  const matches = new Map<string, { title: string; artist: NormalizedAlbum["artists"][number] }>();
  const requested = titleKey(base.trackName);
  for (const track of album.identityTracks) {
    if (
      ![track.recordingId, ...track.recordingAliases].some((id) => id?.toLowerCase() === recording)
    )
      continue;
    const creditId = track.credits?.[0]?.mbid || track.artistId;
    const artist = album.artists.find((artist) => artist.id === creditId);
    if (!artist || isVariousArtistsCredit(artist.name, artist.id)) continue;
    if (
      sameVersion(base.trackName, track.title) &&
      [track.title, `${artist.name} ${track.title}`].some((title) => titleKey(title) === requested)
    ) {
      matches.set(`${artist.id}\0${titleKey(track.title)}`, { title: track.title, artist });
    }
  }
  return matches.size === 1 ? matches.values().next().value : null;
}

function correctUncreditedCatalogueTrack(
  base: ResolvedTrack,
  album: ReleaseContext,
): ResolvedTrack {
  const recording = base.trackMbid?.toLowerCase();
  if (!recording || isArtistCreditedOnRelease(base, album) || isArtistCreditedOnTrack(base, album))
    return base;
  const match = catalogueRecordingCredit(base, album, recording);
  if (!match) return base;
  return {
    ...base,
    artistName: match.artist.name,
    artistMbid: match.artist.id,
    artistAliases: match.artist.aliases,
    trackName: match.title,
  };
}

// A provider can replace a symbol with the recording's spoken name.
// Never infer that name from the position or duration alone.
function followRecordingTitle(base: ResolvedTrack, album: ReleaseContext) {
  if (
    !base.trackMbid ||
    !isSymbolTitle(base.trackName) ||
    !base.artistMbid ||
    !album.artists.some((artist) => artist.id === base.artistMbid) ||
    !matchesAlbumTitle(album.albumName, base.albumName)
  )
    return base;
  const names = new Set(
    album.identityTracks
      .filter(
        (entry) =>
          !base.durationMs ||
          !entry.durationMs ||
          Math.abs(base.durationMs - entry.durationMs) <= 2000,
      )
      .filter(
        (entry) =>
          entry.recordingId === base.trackMbid &&
          (!base.releaseMbid || entry.releaseId === base.releaseMbid) &&
          (!base.trackNumber || entry.trackNumber === base.trackNumber) &&
          (!base.discNumber || (entry.discNumber ?? 1) === base.discNumber) &&
          /\p{L}/u.test(entry.title) &&
          sameVersion(base.trackName, entry.title),
      )
      .map((entry) => entry.title),
  );
  const [name] = names;
  return names.size === 1 && name ? { ...base, trackName: name } : base;
}

// An album that lists the track's recording is its album under any name, so a
// source that names another edition or a single keeps the IDs it was matched
// to. A release that is not the artist's own, such as a compilation or a
// Various Artists album, only carries the recording, so it gives way to the
// album the source names. The recording it verified still names the song.
function compareAlbum(base: ResolvedTrack, release: ReleaseContext) {
  const renamed =
    !matchesAlbumTitle(release.albumName, base.albumName) &&
    !release.editionTitles.some((title) => namesEdition(base.albumName, title));
  const credited =
    isArtistCreditedOnRelease(base, release) || isArtistCreditedOnTrack(base, release);
  const recording = credited && matchRecording(release, base) ? base.trackMbid : null;
  const givesWay = renamed && !(release.ownRelease && recording);
  return { renamed, credited, givesWay, recording: givesWay ? recording : null };
}

// Drops the album ID the track came with when it is not the track's album.
async function verifyExistingAlbumMbid(base: ResolvedTrack) {
  const none = { unreachable: false, releaseContext: null, recording: null };
  if (!base.albumMbid) return none;
  const release = await fetchReleaseContext(base.albumMbid);
  if (!release) return { ...none, unreachable: true };
  if (release === UNKNOWN_ALBUM) {
    clearAlbumIdentity(base);
    return none;
  }
  const creditedTrack = correctUncreditedCatalogueTrack(
    followRecordingTitle(base, release),
    release,
  );
  const { renamed, credited, givesWay, recording } = compareAlbum(creditedTrack, release);
  if (givesWay || !credited || !(await holdsTrack(base.albumMbid, creditedTrack))) {
    clearAlbumIdentity(base);
    base.trackMbid = recording;
    return { ...none, recording };
  }
  if (creditedTrack !== base) Object.assign(base, creditedTrack);
  if (renamed) {
    // Searches, folders, and tags follow the album name, so it is the
    // name of the album the IDs give.
    base.albumName = release.albumName;
    base.releaseYear = release.releaseYear;
  }
  return { ...none, releaseContext: release };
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
  if (releaseTrack || !releaseContext) return;
  const pin = idOf(base.releaseMbid);
  if (!releaseContext.releaseIds.some((id) => idOf(id) === pin)) base.releaseMbid = null;
}

// Fills in the track from its album and returns the length the album gives it.
async function applyAlbum(
  base: ResolvedTrack,
  releaseContext: ReleaseContext | null,
  verifiedRecording: string | null,
) {
  if (base.albumMbid) {
    const guessedRecording = !base.trackMbid;
    const listed = applyReleaseContext(base, releaseContext ?? NO_RELEASE, verifiedRecording);
    const releaseTrack = await applyReleaseManifest(base, { guessedRecording });
    clearUnlistedReleasePin(base, releaseContext, releaseTrack);
    return releaseTrack?.durationMs || listed?.durationMs || null;
  }
  // A tracklist the job brought from the Library still describes its album.
  if (!base.albumTrackTitles?.length) {
    base.albumTrackCount = null;
    base.albumTrackTitles = [];
    base.trackNumber = null;
    base.discNumber = null;
  }
  return null;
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
  } else {
    base.releaseMbid = null;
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
  const releaseContext = verified.releaseContext ?? (await knownReleaseContext(base.albumMbid));
  base.durationMs = pickResolvedDurationMs({
    playlistDurationMs: base.durationMs,
    matchedTrackDurationMs: await applyAlbum(base, releaseContext, verified.recording),
  });
  await hydrateArtistAliases(base, releaseContext);
  if (!base.durationMs) base.durationMs = await deezerTrackLength(base);
  return namesAlbum && unreachable ? { ...base, metadataUnreachable: true } : base;
}
