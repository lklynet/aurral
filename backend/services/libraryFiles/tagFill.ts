import {
  isMissingAudioTagValue,
  readAudioTagsForPlanning,
  UnsupportedTagFormatError,
} from "../audioTags.ts";
import { isSameLibraryName } from "../libraryMediaStore.ts";
import {
  getAlbumByMbid,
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

const LENGTH_TOLERANCE_MS = 15000;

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
  let candidates = official.length ? official : result.placements;
  let matchedTitle = false;
  if (albumTitle) {
    const withTitles = candidates.filter(
      (entry) => Boolean(entry.releaseGroupTitle) || Boolean(entry.releaseTitle),
    );
    if (withTitles.length) {
      candidates = withTitles.filter(
        (entry) =>
          (entry.releaseGroupTitle && isSameLibraryName(entry.releaseGroupTitle, albumTitle)) ||
          (entry.releaseTitle && isSameLibraryName(entry.releaseTitle, albumTitle)),
      );
      matchedTitle = candidates.length > 0;
    }
  }
  if (releaseTrackMbid) {
    candidates = candidates.filter((entry) =>
      entry.tracks.some((track) => normalizeMbid(track.id) === releaseTrackMbid),
    );
  }
  if (explicitTrackNumber || explicitDiscNumber) {
    const withTracks = candidates.filter((entry) => entry.tracks.length > 0);
    if (withTracks.length) {
      candidates = withTracks.filter((entry) =>
        entry.tracks.some(
          (track) =>
            (!explicitTrackNumber || track.trackNumber === explicitTrackNumber) &&
            (!explicitDiscNumber || track.discNumber === explicitDiscNumber),
        ),
      );
    }
  }
  const uniqueGroups = () => [...new Set(candidates.map((entry) => entry.releaseGroupMbid))];
  const targetYear = yearOf(year);
  let groups = uniqueGroups();
  if (groups.length > 1 && targetYear) {
    candidates = candidates.filter(
      (entry) =>
        yearOf(entry.releaseDate) === targetYear || yearOf(entry.firstReleaseDate) === targetYear,
    );
    groups = uniqueGroups();
  }
  const filenameDiscNumber =
    !explicitDiscNumber && file.discNumber !== null && file.discNumber > 1 ? file.discNumber : null;
  const filenameTrackNumber = !explicitTrackNumber ? file.trackNumber : null;
  const narrowByFilename = () => {
    if (candidates.length <= 1 || (!filenameTrackNumber && !filenameDiscNumber)) return;
    const narrowed = candidates.filter((entry) =>
      entry.tracks.some(
        (track) =>
          (!filenameTrackNumber || track.trackNumber === filenameTrackNumber) &&
          (!filenameDiscNumber || track.discNumber === filenameDiscNumber),
      ),
    );
    if (narrowed.length) candidates = narrowed;
  };
  if (groups.length > 1) {
    narrowByFilename();
    groups = uniqueGroups();
  }
  if (groups.length !== 1) return null;
  if (targetYear && candidates.length > 1) {
    const byReleaseYear = candidates.filter((entry) => yearOf(entry.releaseDate) === targetYear);
    if (byReleaseYear.length) candidates = byReleaseYear;
  }
  narrowByFilename();
  return {
    releaseGroupMbid: groups[0]!,
    releaseMbids: [...new Set(candidates.map((entry) => entry.releaseMbid))],
    matchedTitle,
  };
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

async function resolveMusicBrainzAlbum(
  album: TagFillAlbum,
  artist: TagFillArtist,
  file: TagFillFile,
  {
    recordingMbid = null,
    releaseTrackMbid = null,
    explicitTrackNumber = null,
    explicitDiscNumber = null,
    allowTrackLookup = false,
  }: {
    recordingMbid?: string | null;
    releaseTrackMbid?: string | null;
    explicitTrackNumber?: number | null;
    explicitDiscNumber?: number | null;
    allowTrackLookup?: boolean;
  } = {},
): Promise<ResolvedMusicBrainzAlbum | null> {
  const mbids = [album.releaseGroupMbid, album.releaseMbid].filter((mbid): mbid is string =>
    Boolean(mbid),
  );
  for (const mbid of new Set(mbids)) {
    const found = await albumOrNone(mbid);
    if (found?.id) {
      return { album: await ensureReleaseInAlbum(found, album.releaseMbid) };
    }
  }
  if (album.releaseMbid) {
    const byRelease = await getReleaseByMbid(album.releaseMbid);
    if (byRelease?.releaseGroupMbid) {
      const found = await albumOrNone(byRelease.releaseGroupMbid);
      if (found?.id) {
        const withRelease = found.releases.some((release) => release.id === byRelease.release.id)
          ? found
          : { ...found, releases: [...found.releases, byRelease.release] };
        return { album: withRelease, releaseMbid: byRelease.release.id };
      }
    }
  }
  if (releaseTrackMbid) {
    const byTrack = await getReleaseByTrackMbid(releaseTrackMbid);
    const targetReleaseMbid = album.releaseMbid || byTrack?.releaseMbid || null;
    for (const mbid of [byTrack?.releaseGroupMbid, byTrack?.releaseMbid].filter(
      (value): value is string => Boolean(value),
    )) {
      const found = await albumOrNone(mbid);
      if (found?.id) {
        return {
          album: await ensureReleaseInAlbum(found, targetReleaseMbid),
          releaseMbid: byTrack?.releaseMbid ?? null,
        };
      }
    }
  }
  const albumTitle = album.title && album.title !== "Unknown Album" ? album.title : "";
  const artistName = artist.name && artist.name !== "Unknown Artist" ? artist.name : "";
  if (albumTitle && (artistName || artist.mbid)) {
    const releaseGroup = await resolveAlbumByArtistAndTitle({
      artistName,
      artistMbid: artist.mbid || "",
      albumTitle,
      releaseYear: yearOf(album.year) || null,
    });
    if (!releaseGroup) return null;
    const found = await albumOrNone(releaseGroup);
    return found && matchesAlbumArtist(found, { name: artistName, mbid: artist.mbid })
      ? { album: found }
      : null;
  }
  if (recordingMbid && (!albumTitle || (!artistName && !artist.mbid))) {
    const resolvedGroup = await resolveReleaseGroupFromRecording(recordingMbid, file, {
      albumTitle: albumTitle || null,
      year: album.year,
      releaseTrackMbid,
      explicitTrackNumber,
      explicitDiscNumber,
    });
    if (!resolvedGroup) return null;
    const found = await albumOrNone(resolvedGroup.releaseGroupMbid);
    if (!found?.id) return null;
    if (
      albumTitle &&
      !resolvedGroup.matchedTitle &&
      !isSameLibraryName(found.title, albumTitle) &&
      !found.releases.some((release) => isSameLibraryName(release.title, albumTitle))
    ) {
      return null;
    }
    if (artistName || artist.mbid) {
      return matchesAlbumArtist(found, { name: artistName, mbid: artist.mbid })
        ? {
            album: found,
            recordingMbid,
            eligibleReleaseMbids: resolvedGroup.releaseMbids,
          }
        : null;
    }
    return {
      album: found,
      recordingMbid,
      eligibleReleaseMbids: resolvedGroup.releaseMbids,
    };
  }
  if (!albumTitle && allowTrackLookup && (artistName || artist.mbid) && file.title) {
    const hits = (await searchTracks(file.title, { artistName })).filter((hit) => {
      if (!hit.recordingId || !hit.albumId || !isSameLibraryName(hit.title, file.title)) {
        return false;
      }
      const artistOk =
        (artist.mbid && hit.artistId === artist.mbid) ||
        (Boolean(artistName) &&
          isCreditedArtist(hit.artistName, { id: artist.mbid, name: artistName }));
      if (!artistOk) return false;
      if (
        file.durationMs &&
        hit.durationMs &&
        Math.abs(file.durationMs - hit.durationMs) > LENGTH_TOLERANCE_MS
      ) {
        return false;
      }
      return true;
    });
    const recordingIds = [...new Set(hits.map((hit) => hit.recordingId).filter(Boolean))];
    if (recordingIds.length !== 1) return null;
    const resolvedRecordingMbid = recordingIds[0]!;
    const resolvedGroup = await resolveReleaseGroupFromRecording(resolvedRecordingMbid, file, {
      year: album.year,
      releaseTrackMbid,
      explicitTrackNumber,
      explicitDiscNumber,
    });
    if (!resolvedGroup) return null;
    const found = await albumOrNone(resolvedGroup.releaseGroupMbid);
    return found && matchesAlbumArtist(found, { name: artistName, mbid: artist.mbid })
      ? {
          album: found,
          recordingMbid: resolvedRecordingMbid,
          eligibleReleaseMbids: resolvedGroup.releaseMbids,
        }
      : null;
  }
  return null;
}

const atFilePosition = (file: TagFillFile) => (entry: NormalizedTrack) =>
  entry.trackNumber === file.trackNumber &&
  (!file.discNumber || (entry.mediumNumber || 1) === file.discNumber);

const atPosition =
  (trackNumber: number | null, discNumber: number | null) => (entry: NormalizedTrack) =>
    (!trackNumber || entry.trackNumber === trackNumber) &&
    (!discNumber || (entry.mediumNumber || 1) === discNumber);

function matchMusicBrainzTrack(
  mbAlbum: NormalizedAlbum,
  file: TagFillFile,
  {
    recordingMbid,
    releaseMbid,
    explicitReleaseMbid = false,
    releaseTrackMbid,
    explicitTrackNumber = null,
    explicitDiscNumber = null,
    eligibleReleaseMbids,
  }: {
    recordingMbid?: string | null;
    releaseMbid?: string | null;
    explicitReleaseMbid?: boolean;
    releaseTrackMbid?: string | null;
    explicitTrackNumber?: number | null;
    explicitDiscNumber?: number | null;
    eligibleReleaseMbids?: string[] | null;
  },
) {
  const normalizedRecordingMbid = normalizeMbid(recordingMbid);
  const normalizedReleaseMbid = normalizeMbid(releaseMbid);
  const normalizedReleaseTrackMbid = normalizeMbid(releaseTrackMbid);
  const allowedReleases = eligibleReleaseMbids?.length
    ? new Set(
        eligibleReleaseMbids
          .map((id) => normalizeMbid(id))
          .filter((id): id is string => Boolean(id)),
      )
    : null;
  const albumReleases = allowedReleases
    ? (mbAlbum.releases || []).filter((release) => {
        const id = normalizeMbid(release.id);
        return Boolean(id && allowedReleases.has(id));
      })
    : mbAlbum.releases || [];
  const own =
    normalizedReleaseMbid &&
    albumReleases.find((release) => normalizeMbid(release.id) === normalizedReleaseMbid);
  const chosen = own || (allowedReleases ? albumReleases[0] || null : selectAlbumRelease(mbAlbum));
  const releases = [
    ...(chosen ? [chosen] : []),
    ...albumReleases.filter((release) => release !== chosen),
  ];
  const matchesRecording = (entry: NormalizedTrack) =>
    !normalizedRecordingMbid ||
    normalizeMbid(entry.recordingId) === normalizedRecordingMbid ||
    Boolean(
      entry.oldRecordingIds?.some((oldId) => normalizeMbid(oldId) === normalizedRecordingMbid),
    );
  const softDiscNumber =
    explicitDiscNumber ??
    (file.discNumber !== null && file.discNumber > 1 ? file.discNumber : null);
  const softTrackNumber = explicitTrackNumber ?? file.trackNumber ?? null;
  const explicitPositionFilter = atPosition(explicitTrackNumber, explicitDiscNumber);
  const hasExplicitPosition = Boolean(explicitTrackNumber || explicitDiscNumber);
  const softPositionFilter = atPosition(softTrackNumber, softDiscNumber);
  const hasSoftPosition = Boolean(softTrackNumber || softDiscNumber);
  const releaseScope = explicitReleaseMbid ? (own ? [own] : []) : releases;
  if (normalizedReleaseTrackMbid) {
    for (const release of releaseScope) {
      let tracks = (release.tracks || []).filter(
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
  if (normalizedRecordingMbid) {
    const hasFilenameHint =
      Boolean(!explicitTrackNumber && file.trackNumber) ||
      Boolean(!explicitDiscNumber && softDiscNumber);
    if (hasFilenameHint) {
      for (const release of releaseScope) {
        const tracks = (release.tracks || []).filter(
          (entry: NormalizedTrack) => matchesRecording(entry) && softPositionFilter(entry),
        );
        const [first] = tracks;
        if (tracks.length === 1 && first) return { release, track: first };
      }
    }
    for (const release of releaseScope) {
      let tracks = (release.tracks || []).filter((entry: NormalizedTrack) =>
        matchesRecording(entry),
      );
      if (hasExplicitPosition) tracks = tracks.filter(explicitPositionFilter);
      if (tracks.length > 1) tracks = hasSoftPosition ? tracks.filter(softPositionFilter) : [];
      const [first] = tracks;
      if (tracks.length === 1 && first) return { release, track: first };
      if (tracks.length > 1) return null;
    }
    return null;
  }
  for (const release of releaseScope) {
    let candidates = (release.tracks || []).filter((entry: NormalizedTrack) =>
      isSameLibraryName(entry.title, file.title),
    );
    if (file.trackNumber) candidates = candidates.filter(atFilePosition(file));
    else if (softDiscNumber) {
      candidates = candidates.filter((entry) => (entry.mediumNumber || 1) === softDiscNumber);
    }
    if (candidates.length > 1) return null;
    const [track] = candidates;
    if (!track) continue;
    const lengthsAgree =
      !file.durationMs ||
      !track.durationMs ||
      Math.abs(file.durationMs - track.durationMs) <= LENGTH_TOLERANCE_MS;
    if (lengthsAgree) return { release, track };
  }
  return null;
}

export function musicBrainzTags(
  mbAlbum: NormalizedAlbum,
  { release, track }: { release: NormalizedRelease; track: NormalizedTrack },
) {
  const artists: NormalizedAlbum["artists"] = Array.isArray(mbAlbum.artists) ? mbAlbum.artists : [];
  const albumArtist = artists.find((entry) => entry.id === mbAlbum.artistId) || artists[0] || null;
  const trackArtist = artists.find((entry) => entry.id === track.artistId);
  return {
    title: track.title,
    artist: track.artistId ? trackArtist?.name : albumArtist?.name,
    albumArtist: albumArtist?.name,
    album: mbAlbum.title,
    year: yearOf(mbAlbum.releaseDate),
    trackNumber: track.trackNumber || 0,
    discNumber: track.mediumNumber || 1,
    genres: (mbAlbum.genres || []).slice(0, 5),
    artistMbid: track.artistId || mbAlbum.artistId,
    albumArtistMbid: mbAlbum.artistId,
    releaseGroupMbid: mbAlbum.id,
    releaseMbid: release.id,
    recordingMbid: track.recordingId,
  };
}

export function describeTagFields(tags: Record<string, unknown> = {}) {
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

// Which of a file's empty tags MusicBrainz can fill in. Tags the file already
// has are never planned, and a file without a confident match gets none.
export async function planTagFill(
  {
    filePath,
    album,
    artist,
    file,
    allowTrackLookup = false,
    requireWritable = true,
    probeWritable = requireWritable,
  }: {
    filePath: string;
    album: TagFillAlbum;
    artist: TagFillArtist;
    file: TagFillFile;
    allowTrackLookup?: boolean;
    requireWritable?: boolean;
    probeWritable?: boolean;
  },
  albums: Map<string, Promise<ResolvedMusicBrainzAlbum | null>> = new Map(),
) {
  let current: Awaited<ReturnType<typeof readAudioTagsForPlanning>> & Record<string, unknown>;
  try {
    current = await readAudioTagsForPlanning(filePath, { probeWritable });
  } catch (error) {
    if (error instanceof UnsupportedTagFormatError) {
      return { reason: `${error.message}, so its tags stay as they are.` };
    }
    return { reason: "Aurral could not read this file's tags." };
  }
  if (requireWritable && current.unsupportedReason) {
    return { reason: current.unsupportedReason };
  }
  const currentReleaseGroupMbid = normalizeMbid(current.releaseGroupMbid);
  const currentReleaseMbid = normalizeMbid(current.releaseMbid);
  const currentReleaseTrackMbid = normalizeMbid(current.releaseTrackMbid);
  const currentRecordingMbid = normalizeMbid(current.recordingMbid);
  const releaseGroupMbid = currentReleaseGroupMbid || normalizeMbid(album.releaseGroupMbid) || "";
  const releaseMbid = currentReleaseMbid || normalizeMbid(album.releaseMbid) || "";
  const releaseTrackMbid = currentReleaseTrackMbid || "";
  const recordingMbid = currentRecordingMbid || "";
  const artistName = artist.name && artist.name !== "Unknown Artist" ? artist.name : "";
  const normalizedArtist: TagFillArtist = {
    name: artistName,
    mbid: normalizeMbid(artist.mbid),
  };
  const explicitTrackNumber = current.trackNumber > 0 ? current.trackNumber : null;
  const explicitDiscNumber = current.discNumber > 0 ? current.discNumber : null;
  const albumTitle = album.title && album.title !== "Unknown Album" ? album.title : "";
  const needsTrackLookup =
    !releaseGroupMbid && !releaseMbid && (!albumTitle || (!artistName && !normalizedArtist.mbid));
  const trackLookupKey = needsTrackLookup
    ? JSON.stringify([
        releaseTrackMbid,
        recordingMbid,
        file.title,
        explicitTrackNumber ?? "",
        file.trackNumber ?? "",
        explicitDiscNumber ?? "",
        file.discNumber ?? "",
        file.durationMs ?? "",
        allowTrackLookup ? "1" : "0",
      ])
    : "";
  const key = JSON.stringify([
    releaseGroupMbid,
    releaseMbid,
    !releaseGroupMbid && !releaseMbid ? releaseTrackMbid : "",
    normalizedArtist.mbid || artistName || "",
    albumTitle,
    trackLookupKey,
    yearOf(album.year),
  ]);
  let resolved: ResolvedMusicBrainzAlbum | null | undefined;
  try {
    if (!albums.has(key)) {
      albums.set(
        key,
        resolveMusicBrainzAlbum(
          {
            ...album,
            title: albumTitle,
            releaseGroupMbid: releaseGroupMbid || null,
            releaseMbid: releaseMbid || null,
          },
          normalizedArtist,
          file,
          {
            recordingMbid: recordingMbid || null,
            releaseTrackMbid: releaseTrackMbid || null,
            explicitTrackNumber,
            explicitDiscNumber,
            allowTrackLookup,
          },
        ),
      );
    }
    resolved = await albums.get(key);
  } catch {
    albums.delete(key);
    return { reason: "Metadata provider unavailable. Tags unchanged." };
  }
  if (!resolved)
    return {
      reason: `No confident album match in MusicBrainz. Tags unchanged. ${TAG_IT_YOURSELF}`,
      unmatched: true,
    };
  let hydratedAlbum = resolved.album;
  const wantedReleaseMbid = currentReleaseMbid || normalizeMbid(resolved.releaseMbid) || null;
  const normalizedEligibleReleaseMbids = resolved.eligibleReleaseMbids?.length
    ? resolved.eligibleReleaseMbids
        .map((id) => normalizeMbid(id))
        .filter((id): id is string => Boolean(id))
    : null;
  const matchOptions = {
    recordingMbid: currentRecordingMbid || normalizeMbid(resolved.recordingMbid) || null,
    releaseMbid: wantedReleaseMbid,
    explicitReleaseMbid: Boolean(currentReleaseMbid),
    releaseTrackMbid: currentReleaseTrackMbid || null,
    explicitTrackNumber,
    explicitDiscNumber,
    eligibleReleaseMbids: normalizedEligibleReleaseMbids,
  };
  let match = matchMusicBrainzTrack(hydratedAlbum, file, matchOptions);
  if (!match) {
    const retried = await retryTrackMatch(
      hydratedAlbum,
      file,
      matchOptions,
      wantedReleaseMbid,
      releaseTrackMbid,
      normalizedEligibleReleaseMbids,
    );
    if (!retried.ok) return { reason: retried.reason };
    hydratedAlbum = retried.album;
    match = retried.match;
  }
  if (!match)
    return {
      reason: `No confident track match in MusicBrainz. Tags unchanged. ${TAG_IT_YOURSELF}`,
      unmatched: true,
    };
  const tags = Object.fromEntries(
    Object.entries(musicBrainzTags(hydratedAlbum, match)).filter(
      ([field, value]) => !isEmpty(value) && isMissingAudioTagValue(field, current[field]),
    ),
  );
  if (current.unsupportedReason) {
    return Object.keys(tags).length
      ? {
          tags,
          fields: describeTagFields(tags),
          writable: false,
          reason: current.unsupportedReason,
        }
      : { writable: false, reason: current.unsupportedReason };
  }
  return Object.keys(tags).length ? { tags, fields: describeTagFields(tags), writable: true } : {};
}
