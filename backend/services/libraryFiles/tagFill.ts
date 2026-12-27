import {
  isMissingAudioTagValue,
  readAudioTagsForPlanning,
  UnsupportedTagFormatError,
} from "../audioTags.ts";
import { isSameLibraryName } from "../libraryMediaStore.ts";
import { listenbrainzLookupRecording } from "../apiClients/listenbrainz.ts";
import {
  getAlbumByMbid,
  getArtistByMbid,
  getCachedArtistByMbid,
  getRecordingReleases,
  getReleaseByMbid,
  getReleaseByTrackMbid,
  isCreditedArtist,
  isMetadataNotFoundError,
  resolveAlbumByArtistAndTitle,
  searchTracks,
} from "../providers/metadataProvider.ts";
import { selectAlbumRelease } from "../providers/metadataRanking.ts";
import type {
  NormalizedAlbum,
  NormalizedRelease,
  NormalizedTrack,
} from "../providers/metadataMappers.ts";
import { compareSongs, isSameSongAtPlace } from "../trackMatching/songIdentity.ts";
import { MAX_DURATION_GAP_MS } from "../../../lib/trackMatching.ts";
import { isPlaceholderArtist, normalizeCatalogGenres } from "../genrePolicy.ts";
import { getStoredCatalogGenres, recordCatalogGenres } from "../libraryCatalogGenres.ts";

interface TagFillAlbum {
  releaseGroupMbid: string | null;
  releaseMbid: string | null;
  title: string;
  year: string | number | null;
}

interface TagFillArtist {
  name: string | null | undefined;
  mbid: string | null | undefined;
}

interface TagFillFile {
  title: string;
  trackNumber: number | null;
  discNumber: number | null;
  durationMs: number | null;
}

const FIELD_LABELS: [string, string[]][] = [
  [
    "MusicBrainz IDs",
    ["artistMbid", "albumArtistMbid", "releaseGroupMbid", "releaseMbid", "recordingMbid"],
  ],
  ["Title", ["title"]],
  ["Artist", ["artist"]],
  ["Album artist", ["albumArtist"]],
  ["Album", ["album"]],
  ["Year", ["year"]],
  ["Track", ["trackNumber"]],
  ["Disc", ["discNumber"]],
  ["Genre", ["genres"]],
];

const yearOf = (value: unknown) => Number(String(value || "").match(/^\d{4}/)?.[0]) || 0;
const isEmpty = (value: unknown) => (Array.isArray(value) ? value.length === 0 : !value);

// Only an album the provider does not have is no match. Any other failure
// reaches planTagFill, which says the provider could not be reached.
const albumOrNone = (mbid: string) =>
  getAlbumByMbid(mbid, { withFallbackReleases: true }).catch((error) => {
    if (isMetadataNotFoundError(error)) return null;
    throw error;
  });

const matchesAlbumArtist = (found: NormalizedAlbum | null, artist: TagFillArtist) => {
  const artists = Array.isArray(found?.artists) ? found.artists : [];
  if (artist.mbid) {
    return found?.artistId === artist.mbid || artists.some((entry) => entry.id === artist.mbid);
  }
  return artists.some((entry) => isSameLibraryName(entry.name, artist.name));
};

type RecordingPlacement = NonNullable<
  Awaited<ReturnType<typeof getRecordingReleases>>
>["placements"][number];

function filterPlacementsByHints(
  initial: RecordingPlacement[],
  options: {
    albumTitle: string | null;
    releaseTrackMbid: string | null | undefined;
    explicitTrackNumber: number | null;
    explicitDiscNumber: number | null;
  },
) {
  let candidates = initial;
  let matchedTitle = false;
  if (options.albumTitle) {
    const withTitles = candidates.filter(
      (entry) => Boolean(entry.releaseGroupTitle) || Boolean(entry.releaseTitle),
    );
    if (withTitles.length) {
      candidates = withTitles.filter(
        (entry) =>
          (entry.releaseGroupTitle &&
            isSameLibraryName(entry.releaseGroupTitle, options.albumTitle)) ||
          (entry.releaseTitle && isSameLibraryName(entry.releaseTitle, options.albumTitle)),
      );
      matchedTitle = candidates.length > 0;
    }
  }
  if (options.releaseTrackMbid) {
    candidates = candidates.filter((entry) =>
      entry.tracks.some((track) => normalizeMbid(track.id) === options.releaseTrackMbid),
    );
  }
  if (options.explicitTrackNumber || options.explicitDiscNumber) {
    const withTracks = candidates.filter((entry) => entry.tracks.length > 0);
    if (withTracks.length) {
      candidates = withTracks.filter((entry) =>
        entry.tracks.some(
          (track) =>
            (!options.explicitTrackNumber || track.trackNumber === options.explicitTrackNumber) &&
            (!options.explicitDiscNumber || track.discNumber === options.explicitDiscNumber),
        ),
      );
    }
  }
  return { candidates, matchedTitle };
}

function narrowPlacementsByFilename(
  candidates: RecordingPlacement[],
  filenameTrackNumber: number | null,
  filenameDiscNumber: number | null,
) {
  if (candidates.length <= 1 || (!filenameTrackNumber && !filenameDiscNumber)) return candidates;
  const narrowed = candidates.filter((entry) =>
    entry.tracks.some(
      (track) =>
        (!filenameTrackNumber || track.trackNumber === filenameTrackNumber) &&
        (!filenameDiscNumber || track.discNumber === filenameDiscNumber),
    ),
  );
  return narrowed.length ? narrowed : candidates;
}

function narrowRecordingCandidatesToSingleGroup(
  initialCandidates: RecordingPlacement[],
  targetYear: number | null,
  filenameTrackNumber: number | null,
  filenameDiscNumber: number | null,
) {
  let candidates = initialCandidates;
  const uniqueGroups = () => [...new Set(candidates.map((entry) => entry.releaseGroupMbid))];
  let groups = uniqueGroups();
  if (groups.length > 1 && targetYear) {
    candidates = candidates.filter(
      (entry) =>
        yearOf(entry.releaseDate) === targetYear || yearOf(entry.firstReleaseDate) === targetYear,
    );
    groups = uniqueGroups();
  }
  if (groups.length > 1) {
    candidates = narrowPlacementsByFilename(candidates, filenameTrackNumber, filenameDiscNumber);
    groups = uniqueGroups();
  }
  const [releaseGroupMbid] = groups;
  if (groups.length !== 1 || !releaseGroupMbid) return null;
  if (targetYear && candidates.length > 1) {
    const byReleaseYear = candidates.filter((entry) => yearOf(entry.releaseDate) === targetYear);
    if (byReleaseYear.length) candidates = byReleaseYear;
  }
  candidates = narrowPlacementsByFilename(candidates, filenameTrackNumber, filenameDiscNumber);
  return {
    releaseGroupMbid,
    releaseMbids: [...new Set(candidates.map((entry) => entry.releaseMbid))],
  };
}

function resolveFilenameHints(
  file: TagFillFile,
  explicitTrackNumber: number | null,
  explicitDiscNumber: number | null,
) {
  const filenameDiscNumber =
    !explicitDiscNumber && file.discNumber !== null && file.discNumber > 1 ? file.discNumber : null;
  const filenameTrackNumber = !explicitTrackNumber ? file.trackNumber : null;
  return { filenameTrackNumber, filenameDiscNumber };
}

async function resolveReleaseGroupFromRecording(
  recordingMbid: string,
  file: TagFillFile,
  {
    albumTitle = null,
    year,
    releaseTrackMbid,
    explicitTrackNumber = null,
    explicitDiscNumber = null,
  }: {
    albumTitle?: string | null;
    year: string | number | null;
    releaseTrackMbid?: string | null;
    explicitTrackNumber?: number | null;
    explicitDiscNumber?: number | null;
  },
) {
  const result = await getRecordingReleases(recordingMbid);
  if (!result || !result.complete || !result.placements.length) return null;
  const official = result.placements.filter((entry) => entry.status === "Official");
  const filtered = filterPlacementsByHints(official.length ? official : result.placements, {
    albumTitle,
    releaseTrackMbid,
    explicitTrackNumber,
    explicitDiscNumber,
  });
  const { filenameTrackNumber, filenameDiscNumber } = resolveFilenameHints(
    file,
    explicitTrackNumber,
    explicitDiscNumber,
  );
  const narrowed = narrowRecordingCandidatesToSingleGroup(
    filtered.candidates,
    yearOf(year),
    filenameTrackNumber,
    filenameDiscNumber,
  );
  return narrowed ? { ...narrowed, matchedTitle: filtered.matchedTitle } : null;
}

type ResolvedMusicBrainzAlbum = {
  album: NormalizedAlbum;
  recordingMbid?: string | null;
  releaseMbid?: string | null;
  eligibleReleaseMbids?: string[] | null;
};

const normalizeMbid = (value: string | null | undefined) => {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();
  return normalized || null;
};

async function ensureReleaseInAlbum(
  found: NormalizedAlbum,
  releaseMbid: string | null | undefined,
  { force = false }: { force?: boolean } = {},
): Promise<NormalizedAlbum> {
  const targetId = normalizeMbid(releaseMbid);
  if (!targetId) return found;
  const existing = found.releases.find((release) => normalizeMbid(release.id) === targetId);
  if (existing && !force && existing.tracks.length > 0) {
    return found;
  }
  const fetched = await getReleaseByMbid(targetId);
  if (
    !fetched ||
    (fetched.releaseGroupMbid &&
      normalizeMbid(fetched.releaseGroupMbid) !== normalizeMbid(found.id))
  ) {
    return found;
  }
  const releases = existing
    ? found.releases.map((release) =>
        normalizeMbid(release.id) === targetId ? fetched.release : release,
      )
    : [...found.releases, fetched.release];
  return { ...found, releases };
}

async function resolveAlbumByReleaseMbid(
  releaseMbid: string,
): Promise<ResolvedMusicBrainzAlbum | null> {
  const byRelease = await getReleaseByMbid(releaseMbid);
  if (!byRelease?.releaseGroupMbid) return null;
  const found = await albumOrNone(byRelease.releaseGroupMbid);
  if (!found?.id) return null;
  const withRelease = found.releases.some((release) => release.id === byRelease.release.id)
    ? found
    : { ...found, releases: [...found.releases, byRelease.release] };
  return { album: withRelease, releaseMbid: byRelease.release.id };
}

async function resolveAlbumByReleaseTrackMbid(
  releaseTrackMbid: string,
  albumReleaseMbid: string | null | undefined,
): Promise<ResolvedMusicBrainzAlbum | null> {
  const byTrack = await getReleaseByTrackMbid(releaseTrackMbid);
  if (!byTrack) return null;
  const targetReleaseMbid = albumReleaseMbid || byTrack.releaseMbid || null;
  for (const mbid of [byTrack.releaseGroupMbid, byTrack.releaseMbid].filter(
    (value): value is string => Boolean(value),
  )) {
    const found = await albumOrNone(mbid);
    if (found?.id) {
      return {
        album: await ensureReleaseInAlbum(found, targetReleaseMbid),
        releaseMbid: byTrack.releaseMbid,
      };
    }
  }
  return null;
}

async function resolveAlbumByDirectMbids(
  album: TagFillAlbum,
  releaseTrackMbid: string | null,
): Promise<ResolvedMusicBrainzAlbum | null> {
  const mbids = [album.releaseGroupMbid, album.releaseMbid].filter((mbid): mbid is string =>
    Boolean(mbid),
  );
  for (const mbid of new Set(mbids)) {
    const found = await albumOrNone(mbid);
    if (found?.id) return { album: await ensureReleaseInAlbum(found, album.releaseMbid) };
  }
  if (album.releaseMbid) {
    const byRelease = await resolveAlbumByReleaseMbid(album.releaseMbid);
    if (byRelease) return byRelease;
  }
  return releaseTrackMbid
    ? resolveAlbumByReleaseTrackMbid(releaseTrackMbid, album.releaseMbid)
    : null;
}

async function resolveAlbumFromRecordingMbid(
  recordingMbid: string,
  album: TagFillAlbum,
  artist: TagFillArtist,
  file: TagFillFile,
  albumTitle: string,
  artistName: string,
  options: {
    releaseTrackMbid: string | null;
    explicitTrackNumber: number | null;
    explicitDiscNumber: number | null;
  },
): Promise<ResolvedMusicBrainzAlbum | null> {
  const resolvedGroup = await resolveReleaseGroupFromRecording(recordingMbid, file, {
    albumTitle: albumTitle || null,
    year: album.year,
    ...options,
  });
  if (!resolvedGroup) return null;
  const found = await albumOrNone(resolvedGroup.releaseGroupMbid);
  if (!found?.id) return null;
  const titleMismatch =
    albumTitle &&
    !resolvedGroup.matchedTitle &&
    !isSameLibraryName(found.title, albumTitle) &&
    !found.releases.some((release) => isSameLibraryName(release.title, albumTitle));
  if (titleMismatch) return null;
  if (
    (artistName || artist.mbid) &&
    !matchesAlbumArtist(found, { name: artistName, mbid: artist.mbid })
  ) {
    return null;
  }
  return {
    album: found,
    recordingMbid,
    eligibleReleaseMbids: resolvedGroup.releaseMbids,
  };
}

function trackSearchHitMatches(
  hit: Awaited<ReturnType<typeof searchTracks>>[number],
  file: TagFillFile,
  artist: TagFillArtist,
  artistName: string,
) {
  if (!hit.recordingId || !hit.albumId || !isSameLibraryName(hit.title, file.title)) return false;
  const artistOk =
    (artist.mbid && hit.artistId === artist.mbid) ||
    (Boolean(artistName) &&
      isCreditedArtist(hit.artistName, { id: artist.mbid, name: artistName }));
  if (!artistOk) return false;
  if (
    file.durationMs &&
    hit.durationMs &&
    Math.abs(file.durationMs - hit.durationMs) > MAX_DURATION_GAP_MS
  ) {
    return false;
  }
  return true;
}

async function resolveAlbumFromTrackSearch(
  album: TagFillAlbum,
  artist: TagFillArtist,
  file: TagFillFile,
  artistName: string,
  options: {
    releaseTrackMbid: string | null;
    explicitTrackNumber: number | null;
    explicitDiscNumber: number | null;
  },
): Promise<ResolvedMusicBrainzAlbum | null> {
  const hits = (await searchTracks(file.title, { artistName })).filter((hit) =>
    trackSearchHitMatches(hit, file, artist, artistName),
  );
  const recordingIds = [...new Set(hits.map((hit) => hit.recordingId).filter(Boolean))];
  const [resolvedRecordingMbid] = recordingIds;
  if (recordingIds.length !== 1 || !resolvedRecordingMbid) return null;
  const resolvedGroup = await resolveReleaseGroupFromRecording(resolvedRecordingMbid, file, {
    year: album.year,
    ...options,
  });
  if (!resolvedGroup) return null;
  const found = await albumOrNone(resolvedGroup.releaseGroupMbid);
  if (!found || !matchesAlbumArtist(found, { name: artistName, mbid: artist.mbid })) return null;
  return {
    album: found,
    recordingMbid: resolvedRecordingMbid,
    eligibleReleaseMbids: resolvedGroup.releaseMbids,
  };
}

async function resolveAlbumByArtistAndTitleLookup(
  albumTitle: string,
  artistName: string,
  artistMbid: string | null | undefined,
  year: string | number | null,
): Promise<ResolvedMusicBrainzAlbum | null> {
  const releaseGroup = await resolveAlbumByArtistAndTitle({
    artistName,
    artistMbid: artistMbid || "",
    albumTitle,
    releaseYear: yearOf(year) || null,
  });
  if (!releaseGroup) return null;
  const found = await albumOrNone(releaseGroup);
  return found && matchesAlbumArtist(found, { name: artistName, mbid: artistMbid })
    ? { album: found }
    : null;
}

type ResolveAlbumOptions = {
  recordingMbid?: string | null;
  releaseTrackMbid?: string | null;
  explicitTrackNumber?: number | null;
  explicitDiscNumber?: number | null;
  allowTrackLookup?: boolean;
};

const knownTagValue = (value: string | null | undefined, unknownLabel: string) =>
  value && value !== unknownLabel ? value : "";

async function resolveAlbumByHints(
  album: TagFillAlbum,
  artist: TagFillArtist,
  file: TagFillFile,
  options: ResolveAlbumOptions,
  hintOptions: {
    releaseTrackMbid: string | null;
    explicitTrackNumber: number | null;
    explicitDiscNumber: number | null;
  },
): Promise<ResolvedMusicBrainzAlbum | null> {
  const albumTitle = knownTagValue(album.title, "Unknown Album");
  const artistName = knownTagValue(artist.name, "Unknown Artist");
  const hasArtist = Boolean(artistName || artist.mbid);
  if (albumTitle && hasArtist) {
    return resolveAlbumByArtistAndTitleLookup(albumTitle, artistName, artist.mbid, album.year);
  }
  if (options.recordingMbid && (!albumTitle || !hasArtist)) {
    return resolveAlbumFromRecordingMbid(
      options.recordingMbid,
      album,
      artist,
      file,
      albumTitle,
      artistName,
      hintOptions,
    );
  }
  if (!albumTitle && options.allowTrackLookup && hasArtist && file.title) {
    return resolveAlbumFromTrackSearch(album, artist, file, artistName, hintOptions);
  }
  return null;
}

async function resolveMusicBrainzAlbum(
  album: TagFillAlbum,
  artist: TagFillArtist,
  file: TagFillFile,
  options: ResolveAlbumOptions = {},
): Promise<ResolvedMusicBrainzAlbum | null> {
  const hintOptions = {
    releaseTrackMbid: options.releaseTrackMbid ?? null,
    explicitTrackNumber: options.explicitTrackNumber ?? null,
    explicitDiscNumber: options.explicitDiscNumber ?? null,
  };
  const byDirect = await resolveAlbumByDirectMbids(album, hintOptions.releaseTrackMbid);
  return byDirect ?? resolveAlbumByHints(album, artist, file, options, hintOptions);
}

const atFilePosition = (file: TagFillFile) => (entry: NormalizedTrack) =>
  entry.trackNumber === file.trackNumber &&
  (!file.discNumber || (entry.mediumNumber || 1) === file.discNumber);

const atPosition =
  (trackNumber: number | null, discNumber: number | null) => (entry: NormalizedTrack) =>
    (!trackNumber || entry.trackNumber === trackNumber) &&
    (!discNumber || (entry.mediumNumber || 1) === discNumber);

function resolveReleaseMatchScope(
  mbAlbum: NormalizedAlbum,
  normalizedReleaseMbid: string | null,
  explicitReleaseMbid: boolean,
  eligibleReleaseMbids: string[] | null | undefined,
) {
  const allowedReleases = eligibleReleaseMbids?.length
    ? new Set(
        eligibleReleaseMbids
          .map((id) => normalizeMbid(id))
          .filter((id): id is string => Boolean(id)),
      )
    : null;
  const albumReleases = allowedReleases
    ? mbAlbum.releases.filter((release) => {
        const id = normalizeMbid(release.id);
        return Boolean(id && allowedReleases.has(id));
      })
    : mbAlbum.releases;
  const own = normalizedReleaseMbid
    ? albumReleases.find((release) => normalizeMbid(release.id) === normalizedReleaseMbid)
    : undefined;
  if (explicitReleaseMbid) return own ? [own] : [];
  const chosen = own || (allowedReleases ? albumReleases[0] || null : selectAlbumRelease(mbAlbum));
  return [...(chosen ? [chosen] : []), ...albumReleases.filter((release) => release !== chosen)];
}

function matchByReleaseTrackId(
  releaseScope: NormalizedRelease[],
  normalizedReleaseTrackMbid: string,
  matchesRecording: (entry: NormalizedTrack) => boolean,
  hasSoftPosition: boolean,
  softPositionFilter: (entry: NormalizedTrack) => boolean,
) {
  for (const release of releaseScope) {
    let tracks = release.tracks.filter(
      (entry: NormalizedTrack) => normalizeMbid(entry.id) === normalizedReleaseTrackMbid,
    );
    if (tracks.length > 1) tracks = hasSoftPosition ? tracks.filter(softPositionFilter) : [];
    const [first] = tracks;
    if (tracks.length === 1 && first) {
      return matchesRecording(first) ? { release, track: first } : null;
    }
    if (tracks.length > 1) return null;
  }
  return null;
}

function matchByRecordingId(
  releaseScope: NormalizedRelease[],
  matchesRecording: (entry: NormalizedTrack) => boolean,
  options: {
    hasFilenameHint: boolean;
    hasExplicitPosition: boolean;
    explicitPositionFilter: (entry: NormalizedTrack) => boolean;
    hasSoftPosition: boolean;
    softPositionFilter: (entry: NormalizedTrack) => boolean;
  },
) {
  if (options.hasFilenameHint) {
    for (const release of releaseScope) {
      const tracks = release.tracks.filter(
        (entry: NormalizedTrack) => matchesRecording(entry) && options.softPositionFilter(entry),
      );
      const [first] = tracks;
      if (tracks.length === 1 && first) return { release, track: first };
    }
  }
  for (const release of releaseScope) {
    let tracks = release.tracks.filter((entry: NormalizedTrack) => matchesRecording(entry));
    if (options.hasExplicitPosition) tracks = tracks.filter(options.explicitPositionFilter);
    if (tracks.length > 1) {
      tracks = options.hasSoftPosition ? tracks.filter(options.softPositionFilter) : [];
    }
    const [first] = tracks;
    if (tracks.length === 1 && first) return { release, track: first };
    if (tracks.length > 1) return null;
  }
  return null;
}

function matchByTitleAndPosition(
  releaseScope: NormalizedRelease[],
  file: TagFillFile,
  softDiscNumber: number | null,
) {
  for (const release of releaseScope) {
    let candidates = release.tracks.filter((entry: NormalizedTrack) =>
      isSameLibraryName(entry.title, file.title),
    );
    if (file.trackNumber) {
      const placed = release.tracks.filter(atFilePosition(file));
      candidates = candidates.filter((entry) => placed.includes(entry));
      if (!candidates.length) {
        candidates = placed.filter((entry) => compareSongs(entry, file) === "same");
      }
    } else if (softDiscNumber) {
      candidates = candidates.filter((entry) => (entry.mediumNumber || 1) === softDiscNumber);
    }
    if (candidates.length > 1) return null;
    const [track] = candidates;
    if (!track) continue;
    const lengthsAgree =
      !file.durationMs ||
      !track.durationMs ||
      Math.abs(file.durationMs - track.durationMs) <= MAX_DURATION_GAP_MS;
    if (lengthsAgree) return { release, track };
  }
  return null;
}

type MatchTrackOptions = {
  recordingMbid?: string | null;
  releaseMbid?: string | null;
  explicitReleaseMbid?: boolean;
  releaseTrackMbid?: string | null;
  explicitTrackNumber?: number | null;
  explicitDiscNumber?: number | null;
  eligibleReleaseMbids?: string[] | null;
};

function createRecordingMatcher(normalizedRecordingMbid: string | null) {
  return (entry: NormalizedTrack) =>
    !normalizedRecordingMbid ||
    normalizeMbid(entry.recordingId) === normalizedRecordingMbid ||
    entry.oldRecordingIds.some((oldId) => normalizeMbid(oldId) === normalizedRecordingMbid);
}

function resolveSoftDiscNumber(file: TagFillFile, explicitDiscNumber: number | null) {
  if (explicitDiscNumber !== null) return explicitDiscNumber;
  return file.discNumber !== null && file.discNumber > 1 ? file.discNumber : null;
}

function resolveMatchPositionHints(file: TagFillFile, options: MatchTrackOptions) {
  const explicitTrackNumber = options.explicitTrackNumber ?? null;
  const explicitDiscNumber = options.explicitDiscNumber ?? null;
  const softDiscNumber = resolveSoftDiscNumber(file, explicitDiscNumber);
  const softTrackNumber = explicitTrackNumber ?? file.trackNumber ?? null;
  return {
    explicitTrackNumber,
    explicitDiscNumber,
    softDiscNumber,
    hasSoftPosition: Boolean(softTrackNumber || softDiscNumber),
    softPositionFilter: atPosition(softTrackNumber, softDiscNumber),
    hasExplicitPosition: Boolean(explicitTrackNumber || explicitDiscNumber),
    explicitPositionFilter: atPosition(explicitTrackNumber, explicitDiscNumber),
    hasFilenameHint:
      Boolean(!explicitTrackNumber && file.trackNumber) ||
      Boolean(!explicitDiscNumber && softDiscNumber),
  };
}

function matchMusicBrainzTrack(
  mbAlbum: NormalizedAlbum,
  file: TagFillFile,
  options: MatchTrackOptions,
) {
  const normalizedRecordingMbid = normalizeMbid(options.recordingMbid);
  const normalizedReleaseTrackMbid = normalizeMbid(options.releaseTrackMbid);
  const releaseScope = resolveReleaseMatchScope(
    mbAlbum,
    normalizeMbid(options.releaseMbid),
    options.explicitReleaseMbid ?? false,
    options.eligibleReleaseMbids,
  );
  const matchesRecording = createRecordingMatcher(normalizedRecordingMbid);
  const hints = resolveMatchPositionHints(file, options);
  if (normalizedReleaseTrackMbid) {
    return matchByReleaseTrackId(
      releaseScope,
      normalizedReleaseTrackMbid,
      matchesRecording,
      hints.hasSoftPosition,
      hints.softPositionFilter,
    );
  }
  if (normalizedRecordingMbid) {
    return matchByRecordingId(releaseScope, matchesRecording, hints);
  }
  return matchByTitleAndPosition(releaseScope, file, hints.softDiscNumber);
}

function fallbackArtistMbidForAlbum(
  mbAlbum: NormalizedAlbum,
  track?: NormalizedTrack | null,
): string | null {
  const artists: NormalizedAlbum["artists"] = Array.isArray(mbAlbum.artists) ? mbAlbum.artists : [];
  const albumArtist = artists.find((entry) => entry.id === mbAlbum.artistId) || artists[0] || null;
  const candidate = isPlaceholderArtist(albumArtist?.name, mbAlbum.artistId)
    ? track?.artistId
    : mbAlbum.artistId || albumArtist?.id;
  if (!candidate || isPlaceholderArtist(null, candidate)) return null;
  return candidate;
}

export async function resolveCatalogGenresForAlbum(
  mbAlbum: NormalizedAlbum,
  track?: NormalizedTrack | null,
  { fetchArtist = false }: { fetchArtist?: boolean } = {},
): Promise<string[]> {
  recordCatalogGenres("album", mbAlbum.id, mbAlbum.genres);
  const albumGenres = normalizeCatalogGenres(mbAlbum.genres);
  if (albumGenres.length) return albumGenres;

  const fallbackArtistMbid = fallbackArtistMbidForAlbum(mbAlbum, track);
  if (!fallbackArtistMbid) return [];

  const stored = getStoredCatalogGenres("artist", fallbackArtistMbid);
  if (stored) return stored.genres;

  const cached = await getCachedArtistByMbid(fallbackArtistMbid).catch(() => null);
  if (cached) {
    recordCatalogGenres("artist", fallbackArtistMbid, cached.genres);
    return normalizeCatalogGenres(cached.genres);
  }
  if (!fetchArtist) return [];
  try {
    const fetched = await getArtistByMbid(fallbackArtistMbid, {
      allowMusicBrainzFallback: false,
    });
    recordCatalogGenres("artist", fallbackArtistMbid, fetched.genres);
    return normalizeCatalogGenres(fetched.genres);
  } catch {
    return [];
  }
}

export function musicBrainzTags(
  mbAlbum: NormalizedAlbum,
  { release, track }: { release: NormalizedRelease; track: NormalizedTrack },
  fallbackGenres?: readonly string[],
) {
  const artists: NormalizedAlbum["artists"] = Array.isArray(mbAlbum.artists) ? mbAlbum.artists : [];
  const albumArtist = artists.find((entry) => entry.id === mbAlbum.artistId) || artists[0] || null;
  const trackArtist = artists.find((entry) => entry.id === track.artistId);
  const albumGenres = normalizeCatalogGenres(mbAlbum.genres);
  const genres = albumGenres.length ? albumGenres : normalizeCatalogGenres(fallbackGenres);
  return {
    title: track.title,
    artist: track.artistId ? trackArtist?.name : albumArtist?.name,
    albumArtist: albumArtist?.name,
    album: mbAlbum.title,
    year: yearOf(mbAlbum.releaseDate),
    trackNumber: track.trackNumber || 0,
    discNumber: track.mediumNumber || 1,
    genres,
    artistMbid: track.artistId || mbAlbum.artistId,
    albumArtistMbid: mbAlbum.artistId,
    releaseGroupMbid: mbAlbum.id,
    releaseMbid: release.id,
    recordingMbid: track.recordingId,
  };
}

function describeTagFields(tags: Record<string, unknown> = {}) {
  return FIELD_LABELS.filter(([, fields]) => fields.some((field) => field in tags)).map(
    ([label]) => label,
  );
}

const TAG_IT_YOURSELF =
  "To fix it, tag the file with MusicBrainz Picard and run a full scan. See how [here](https://docs.aurral.org/using/library/#tag-a-file-yourself).";

type RetryTrackMatchResult =
  | {
      ok: true;
      album: ResolvedMusicBrainzAlbum["album"];
      match: ReturnType<typeof matchMusicBrainzTrack>;
    }
  | { ok: false; reason: string };

async function retryTrackMatch(
  initialAlbum: ResolvedMusicBrainzAlbum["album"],
  file: TagFillFile,
  matchOptions: Parameters<typeof matchMusicBrainzTrack>[2],
  wantedReleaseMbid: string | null,
  releaseTrackMbid: string | null,
  eligibleReleaseMbids: string[] | null,
): Promise<RetryTrackMatchResult> {
  let album = initialAlbum;
  try {
    if (wantedReleaseMbid) {
      album = await ensureReleaseInAlbum(album, wantedReleaseMbid, { force: true });
      return { ok: true, album, match: matchMusicBrainzTrack(album, file, matchOptions) };
    }
    if (releaseTrackMbid) {
      const byTrack = await getReleaseByTrackMbid(releaseTrackMbid);
      if (
        byTrack?.releaseMbid &&
        (!byTrack.releaseGroupMbid ||
          normalizeMbid(byTrack.releaseGroupMbid) === normalizeMbid(album.id))
      ) {
        album = await ensureReleaseInAlbum(album, byTrack.releaseMbid, { force: true });
        return { ok: true, album, match: matchMusicBrainzTrack(album, file, matchOptions) };
      }
      return { ok: true, album, match: null };
    }
    if (eligibleReleaseMbids?.length) {
      for (const candidateId of eligibleReleaseMbids.slice(0, 3)) {
        album = await ensureReleaseInAlbum(album, candidateId, { force: true });
        const match = matchMusicBrainzTrack(album, file, matchOptions);
        if (match) return { ok: true, album, match };
      }
    }
    return { ok: true, album, match: null };
  } catch {
    return { ok: false, reason: "Metadata provider unavailable. Tags unchanged." };
  }
}

type CurrentTagsForPlanning = Awaited<ReturnType<typeof readAudioTagsForPlanning>> &
  Record<string, unknown>;

async function readPlanningTagsOrReason(
  filePath: string,
  requireWritable: boolean,
  probeWritable: boolean,
): Promise<{ ok: true; current: CurrentTagsForPlanning } | { ok: false; reason: string }> {
  try {
    const current: CurrentTagsForPlanning = await readAudioTagsForPlanning(filePath, {
      probeWritable,
    });
    if (requireWritable && current.unsupportedReason) {
      return { ok: false, reason: current.unsupportedReason };
    }
    return { ok: true, current };
  } catch (error) {
    if (error instanceof UnsupportedTagFormatError) {
      return { ok: false, reason: `${error.message}, so its tags stay as they are.` };
    }
    return { ok: false, reason: "Aurral could not read this file's tags." };
  }
}

function buildTrackLookupKeyPart(params: {
  releaseTrackMbid: string;
  recordingMbid: string;
  file: TagFillFile;
  explicitTrackNumber: number | null;
  explicitDiscNumber: number | null;
  allowTrackLookup: boolean;
}) {
  return JSON.stringify([
    params.releaseTrackMbid,
    params.recordingMbid,
    params.file.title,
    params.explicitTrackNumber ?? "",
    params.file.trackNumber ?? "",
    params.explicitDiscNumber ?? "",
    params.file.discNumber ?? "",
    params.file.durationMs ?? "",
    params.allowTrackLookup ? "1" : "0",
  ]);
}

function buildTagFillCacheKey(params: {
  releaseGroupMbid: string;
  releaseMbid: string;
  releaseTrackMbid: string;
  recordingMbid: string;
  normalizedArtist: TagFillArtist;
  albumTitle: string;
  year: string | number | null;
  file: TagFillFile;
  explicitTrackNumber: number | null;
  explicitDiscNumber: number | null;
  allowTrackLookup: boolean;
}) {
  const noAlbumMbids = !params.releaseGroupMbid && !params.releaseMbid;
  const hasArtist = Boolean(params.normalizedArtist.name || params.normalizedArtist.mbid);
  const needsTrackLookup = noAlbumMbids && (!params.albumTitle || !hasArtist);
  const trackLookupKey = needsTrackLookup
    ? buildTrackLookupKeyPart({
        releaseTrackMbid: params.releaseTrackMbid,
        recordingMbid: params.recordingMbid,
        file: params.file,
        explicitTrackNumber: params.explicitTrackNumber,
        explicitDiscNumber: params.explicitDiscNumber,
        allowTrackLookup: params.allowTrackLookup,
      })
    : "";
  return JSON.stringify([
    params.releaseGroupMbid,
    params.releaseMbid,
    noAlbumMbids ? params.releaseTrackMbid : "",
    params.normalizedArtist.mbid || params.normalizedArtist.name || "",
    params.albumTitle,
    trackLookupKey,
    yearOf(params.year),
  ]);
}

function buildTagFillLookupInputs(
  current: CurrentTagsForPlanning,
  album: TagFillAlbum,
  artist: TagFillArtist,
  file: TagFillFile,
  allowTrackLookup: boolean,
) {
  const currentReleaseMbid = normalizeMbid(current.releaseMbid);
  const currentReleaseTrackMbid = normalizeMbid(current.releaseTrackMbid);
  const currentRecordingMbid = normalizeMbid(current.recordingMbid);
  const releaseGroupMbid =
    normalizeMbid(current.releaseGroupMbid) || normalizeMbid(album.releaseGroupMbid) || "";
  const releaseMbid = currentReleaseMbid || normalizeMbid(album.releaseMbid) || "";
  const releaseTrackMbid = currentReleaseTrackMbid || "";
  const recordingMbid = currentRecordingMbid || "";
  const normalizedArtist: TagFillArtist = {
    name: knownTagValue(artist.name, "Unknown Artist"),
    mbid: normalizeMbid(artist.mbid),
  };
  const explicitTrackNumber = current.trackNumber > 0 ? current.trackNumber : null;
  const explicitDiscNumber = current.discNumber > 0 ? current.discNumber : null;
  const albumTitle = knownTagValue(album.title, "Unknown Album");
  const key = buildTagFillCacheKey({
    releaseGroupMbid,
    releaseMbid,
    releaseTrackMbid,
    recordingMbid,
    normalizedArtist,
    albumTitle,
    year: album.year,
    file,
    explicitTrackNumber,
    explicitDiscNumber,
    allowTrackLookup,
  });
  return {
    key,
    currentReleaseMbid,
    currentReleaseTrackMbid,
    currentRecordingMbid,
    releaseGroupMbid,
    releaseMbid,
    releaseTrackMbid,
    recordingMbid,
    normalizedArtist,
    explicitTrackNumber,
    explicitDiscNumber,
    albumTitle,
    embeddedTitle: current.title.trim(),
  };
}

function buildTagFillResponse(
  current: CurrentTagsForPlanning,
  hydratedAlbum: NormalizedAlbum,
  match: NonNullable<ReturnType<typeof matchMusicBrainzTrack>>,
  fallbackGenres: readonly string[] = [],
) {
  const tags = Object.fromEntries(
    Object.entries(musicBrainzTags(hydratedAlbum, match, fallbackGenres)).filter(
      ([field, value]) => !isEmpty(value) && isMissingAudioTagValue(field, current[field]),
    ),
  );
  const hasTags = Object.keys(tags).length > 0;
  if (current.unsupportedReason) {
    return hasTags
      ? {
          tags,
          fields: describeTagFields(tags),
          writable: false,
          reason: current.unsupportedReason,
        }
      : { writable: false, reason: current.unsupportedReason };
  }
  return hasTags ? { tags, fields: describeTagFields(tags), writable: true } : {};
}

async function resolveAlbumWithCache(
  albums: Map<string, Promise<ResolvedMusicBrainzAlbum | null>>,
  album: TagFillAlbum,
  file: TagFillFile,
  inputs: ReturnType<typeof buildTagFillLookupInputs>,
  allowTrackLookup: boolean,
) {
  try {
    if (!albums.has(inputs.key)) {
      albums.set(
        inputs.key,
        resolveMusicBrainzAlbum(
          {
            ...album,
            title: inputs.albumTitle,
            releaseGroupMbid: inputs.releaseGroupMbid || null,
            releaseMbid: inputs.releaseMbid || null,
          },
          inputs.normalizedArtist,
          file,
          {
            recordingMbid: inputs.recordingMbid || null,
            releaseTrackMbid: inputs.releaseTrackMbid || null,
            explicitTrackNumber: inputs.explicitTrackNumber,
            explicitDiscNumber: inputs.explicitDiscNumber,
            allowTrackLookup,
          },
        ),
      );
    }
    return { ok: true as const, resolved: await albums.get(inputs.key) };
  } catch {
    albums.delete(inputs.key);
    return { ok: false as const, reason: "Metadata provider unavailable. Tags unchanged." };
  }
}

async function resolveTrackMatchWithRetry(
  resolved: ResolvedMusicBrainzAlbum,
  file: TagFillFile,
  inputs: ReturnType<typeof buildTagFillLookupInputs>,
) {
  const wantedReleaseMbid =
    inputs.currentReleaseMbid || normalizeMbid(resolved.releaseMbid) || null;
  const normalizedEligibleReleaseMbids = resolved.eligibleReleaseMbids?.length
    ? resolved.eligibleReleaseMbids
        .map((id) => normalizeMbid(id))
        .filter((id): id is string => Boolean(id))
    : null;
  const matchOptions = {
    recordingMbid: inputs.currentRecordingMbid || normalizeMbid(resolved.recordingMbid) || null,
    releaseMbid: wantedReleaseMbid,
    explicitReleaseMbid: Boolean(inputs.currentReleaseMbid),
    releaseTrackMbid: inputs.currentReleaseTrackMbid || null,
    explicitTrackNumber: inputs.explicitTrackNumber,
    explicitDiscNumber: inputs.explicitDiscNumber,
    eligibleReleaseMbids: normalizedEligibleReleaseMbids,
  };
  const initialMatch = matchMusicBrainzTrack(resolved.album, file, matchOptions);
  if (initialMatch) return { ok: true as const, album: resolved.album, match: initialMatch };
  return retryTrackMatch(
    resolved.album,
    file,
    matchOptions,
    wantedReleaseMbid,
    inputs.releaseTrackMbid,
    normalizedEligibleReleaseMbids,
  );
}

export type TagFillPlan = {
  tags?: Record<string, string | number | string[] | null | undefined>;
  fields?: string[];
  writable?: boolean;
  reason?: string;
  unmatched?: boolean;
};

async function resolveAlbumByRecordingFallback(
  album: TagFillAlbum,
  file: TagFillFile,
  inputs: ReturnType<typeof buildTagFillLookupInputs>,
): Promise<ResolvedMusicBrainzAlbum | null> {
  const artistName = inputs.normalizedArtist.name;
  if (!artistName || !file.title || inputs.recordingMbid) return null;
  const mapped = await listenbrainzLookupRecording({
    artistName,
    recordingName: file.title,
    releaseName: inputs.albumTitle || null,
  });
  if (!mapped?.recordingMbid) return null;
  return resolveAlbumFromRecordingMbid(
    mapped.recordingMbid,
    album,
    inputs.normalizedArtist,
    file,
    inputs.albumTitle,
    artistName,
    {
      releaseTrackMbid: inputs.releaseTrackMbid || null,
      explicitTrackNumber: inputs.explicitTrackNumber,
      explicitDiscNumber: inputs.explicitDiscNumber,
    },
  );
}

// Which of a file's empty tags MusicBrainz can fill in. Tags the file already
// has are never planned, and a file without a confident match gets none.
export type IsrcFillHint = {
  recordingMbid?: string | null;
  albumMbid?: string | null;
};

const GENERIC_TRACK_TITLE =
  /^(?:(?:track|audio\s*track|song)\s*[-_#]?\s*\d+|\d+|unknown(?:\s+title)?)$/i;

function isValidIsrcTrackMatch(
  track: NormalizedTrack,
  file: TagFillFile,
  embeddedTitle: string,
): boolean {
  // The ISRC already names the recording, so an unsure title does not contradict it.
  const title = GENERIC_TRACK_TITLE.test(embeddedTitle) ? null : embeddedTitle;
  return isSameSongAtPlace(track, { title: title || track.title, durationMs: file.durationMs });
}

function candidateMatchesAlbumTitle(candidate: NormalizedAlbum, albumTitle: string): boolean {
  if (!albumTitle) return true;
  if (isSameLibraryName(candidate.title, albumTitle)) return true;
  return candidate.releases.some(
    (release) => Boolean(release.title) && isSameLibraryName(release.title, albumTitle),
  );
}

function trackMatchesRecordingArtist(
  track: NormalizedTrack,
  recordingMbid: string,
  normalizedArtist: { name?: string | null; mbid?: string | null },
) {
  const sameRecording =
    normalizeMbid(track.recordingId) === recordingMbid ||
    track.oldRecordingIds.some((oldId) => normalizeMbid(oldId) === recordingMbid);
  if (!sameRecording) return false;
  if (normalizedArtist.mbid && track.artistId === normalizedArtist.mbid) return true;
  return Boolean(
    normalizedArtist.name &&
    track.credits?.some((credit) => isSameLibraryName(credit.name, normalizedArtist.name || "")),
  );
}

function candidateMatchesIsrcArtist(
  candidate: NormalizedAlbum,
  recordingMbid: string,
  normalizedArtist: TagFillArtist,
): boolean {
  if (!normalizedArtist.name && !normalizedArtist.mbid) return true;
  if (matchesAlbumArtist(candidate, normalizedArtist)) return true;
  return candidate.releases.some((release) =>
    release.tracks.some((track) =>
      trackMatchesRecordingArtist(track, recordingMbid, normalizedArtist),
    ),
  );
}

async function resolveHintedAlbumCandidate(
  hintedAlbumMbid: string | null,
  recordingMbid: string,
  file: TagFillFile,
  inputs: ReturnType<typeof buildTagFillLookupInputs>,
): Promise<ResolvedMusicBrainzAlbum | null> {
  if (!hintedAlbumMbid) return null;
  const candidate = await albumOrNone(hintedAlbumMbid).catch(() => null);
  if (!candidate || !candidateMatchesAlbumTitle(candidate, inputs.albumTitle)) return null;
  if (!candidateMatchesIsrcArtist(candidate, recordingMbid, inputs.normalizedArtist)) return null;
  const verifiedMatch = matchMusicBrainzTrack(candidate, file, {
    recordingMbid,
    explicitTrackNumber: inputs.explicitTrackNumber,
    explicitDiscNumber: inputs.explicitDiscNumber,
  });
  return verifiedMatch && isValidIsrcTrackMatch(verifiedMatch.track, file, inputs.embeddedTitle)
    ? { album: candidate, recordingMbid }
    : null;
}

function validateIsrcResolvedAlbum(
  resolved: ResolvedMusicBrainzAlbum | null,
  recordingMbid: string,
  file: TagFillFile,
  inputs: ReturnType<typeof buildTagFillLookupInputs>,
) {
  if (!resolved) return null;
  const verified = matchMusicBrainzTrack(resolved.album, file, {
    recordingMbid,
    releaseMbid: normalizeMbid(resolved.releaseMbid) || null,
    explicitTrackNumber: inputs.explicitTrackNumber,
    explicitDiscNumber: inputs.explicitDiscNumber,
    eligibleReleaseMbids: resolved.eligibleReleaseMbids ?? null,
  });
  return verified && isValidIsrcTrackMatch(verified.track, file, inputs.embeddedTitle)
    ? resolved
    : null;
}

async function resolveAlbumFromIsrcHint(
  hint: IsrcFillHint | null | undefined,
  album: TagFillAlbum,
  file: TagFillFile,
  inputs: ReturnType<typeof buildTagFillLookupInputs>,
): Promise<ResolvedMusicBrainzAlbum | null> {
  const hasExplicitMbid =
    inputs.releaseGroupMbid ||
    inputs.releaseMbid ||
    inputs.releaseTrackMbid ||
    inputs.recordingMbid;
  const recordingMbid = hasExplicitMbid ? null : normalizeMbid(hint?.recordingMbid);
  if (!recordingMbid) return null;
  const byRecording = await resolveAlbumFromRecordingMbid(
    recordingMbid,
    album,
    inputs.normalizedArtist,
    file,
    inputs.albumTitle,
    inputs.normalizedArtist.name || "",
    {
      releaseTrackMbid: null,
      explicitTrackNumber: inputs.explicitTrackNumber,
      explicitDiscNumber: inputs.explicitDiscNumber,
    },
  ).catch(() => null);
  return (
    validateIsrcResolvedAlbum(byRecording, recordingMbid, file, inputs) ??
    resolveHintedAlbumCandidate(normalizeMbid(hint?.albumMbid), recordingMbid, file, inputs)
  );
}

async function resolveTrackMatchWithIsrcHint(
  resolved: ResolvedMusicBrainzAlbum,
  file: TagFillFile,
  inputs: ReturnType<typeof buildTagFillLookupInputs>,
  isrcHint: IsrcFillHint | null | undefined,
) {
  const hasEmbeddedEvidence = Boolean(
    inputs.currentReleaseMbid || inputs.currentReleaseTrackMbid || inputs.currentRecordingMbid,
  );
  const hintedRecordingMbid =
    !hasEmbeddedEvidence && !resolved.recordingMbid ? normalizeMbid(isrcHint?.recordingMbid) : null;
  if (hintedRecordingMbid) {
    const hintedMatch = matchMusicBrainzTrack(resolved.album, file, {
      recordingMbid: hintedRecordingMbid,
      releaseMbid: normalizeMbid(resolved.releaseMbid) || null,
      explicitReleaseMbid: false,
      releaseTrackMbid: null,
      explicitTrackNumber: inputs.explicitTrackNumber,
      explicitDiscNumber: inputs.explicitDiscNumber,
      eligibleReleaseMbids: resolved.eligibleReleaseMbids ?? null,
    });
    if (hintedMatch && isValidIsrcTrackMatch(hintedMatch.track, file, inputs.embeddedTitle)) {
      return { ok: true as const, album: resolved.album, match: hintedMatch };
    }
  }
  return resolveTrackMatchWithRetry(resolved, file, inputs);
}

async function resolveTagFillAlbum(
  albums: Map<string, Promise<ResolvedMusicBrainzAlbum | null>>,
  album: TagFillAlbum,
  file: TagFillFile,
  inputs: ReturnType<typeof buildTagFillLookupInputs>,
  allowTrackLookup: boolean,
  isrcHint: IsrcFillHint | null | undefined,
) {
  const albumResult = await resolveAlbumWithCache(albums, album, file, inputs, allowTrackLookup);
  if (!albumResult.ok) return albumResult;
  const resolved =
    albumResult.resolved ??
    (await resolveAlbumFromIsrcHint(isrcHint, album, file, inputs)) ??
    (await resolveAlbumByRecordingFallback(album, file, inputs).catch(() => null));
  return { ok: true as const, resolved };
}

export async function planTagFill(
  {
    filePath,
    album,
    artist,
    file,
    isrcHint = null,
    allowTrackLookup = false,
    requireWritable = true,
    probeWritable = requireWritable,
  }: {
    filePath: string;
    album: TagFillAlbum;
    artist: TagFillArtist;
    file: TagFillFile;
    isrcHint?: IsrcFillHint | null;
    allowTrackLookup?: boolean;
    requireWritable?: boolean;
    probeWritable?: boolean;
  },
  albums: Map<string, Promise<ResolvedMusicBrainzAlbum | null>> = new Map(),
): Promise<TagFillPlan> {
  const loaded = await readPlanningTagsOrReason(filePath, requireWritable, probeWritable);
  if (!loaded.ok) return { reason: loaded.reason };
  const inputs = buildTagFillLookupInputs(loaded.current, album, artist, file, allowTrackLookup);
  const albumResult = await resolveTagFillAlbum(
    albums,
    album,
    file,
    inputs,
    allowTrackLookup,
    isrcHint,
  );
  if (!albumResult.ok) return { reason: albumResult.reason };
  if (!albumResult.resolved) {
    return {
      reason: `No confident album match in MusicBrainz. Tags unchanged. ${TAG_IT_YOURSELF}`,
      unmatched: true,
    };
  }
  const matched = await resolveTrackMatchWithIsrcHint(albumResult.resolved, file, inputs, isrcHint);
  if (!matched.ok) return { reason: matched.reason };
  if (!matched.match) {
    return {
      reason: `No confident track match in MusicBrainz. Tags unchanged. ${TAG_IT_YOURSELF}`,
      unmatched: true,
    };
  }
  const fallbackGenres = await resolveCatalogGenresForAlbum(matched.album, matched.match.track);
  return buildTagFillResponse(loaded.current, matched.album, matched.match, fallbackGenres);
}
