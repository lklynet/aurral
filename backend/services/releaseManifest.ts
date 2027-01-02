import type {
  NormalizedAlbum,
  NormalizedArtist,
  NormalizedRelease,
  NormalizedTrack,
} from "./providers/metadataMappers.ts";
import { listsEveryTrack, median, pressingLengths } from "./providers/metadataRanking.ts";
import { buildResolvedJobTrack, type DownloadTrackFields } from "./downloadUtils.ts";
import { normalizeMatchText, exactTitleText } from "./trackMatching/nativeMatcher.ts";
import { isSameSongAtPlace } from "./trackMatching/songIdentity.ts";
import { extractVariants, sameMixCredit } from "./trackMatching/semanticPolicy.ts";
import { isVariousArtistsCredit } from "../../lib/artistCredit.ts";

type ManifestArtistInput = Partial<NormalizedArtist> & { artistname?: string };

type ManifestTrackInput = Partial<NormalizedTrack> & {
  discNumber?: number;
  recordingMbid?: string;
  recordingMbidAliases?: string[];
  artistMbid?: string;
  artistName?: string;
};

type ManifestReleaseInput = Partial<Omit<NormalizedRelease, "tracks">> & {
  tracks?: ManifestTrackInput[];
  releaseMbid?: string;
  releaseGroupMbid?: string;
  albumName?: string;
  artistName?: string;
};

type ManifestGroupInput = Partial<Omit<NormalizedAlbum, "artists" | "releases">> & {
  artists?: ManifestArtistInput[];
  releases?: ManifestReleaseInput[];
  artistName?: string;
};

type ManifestJobInput = DownloadTrackFields & {
  id?: string;
  recordingMbid?: string | null;
};

type ManifestJob = ManifestJobInput & { id: string };

const VERSION_KEYS = [
  "live",
  "concert",
  "acoustic",
  "instrumental",
  "karaoke",
  "demo",
  "cover",
  "remix",
  "sped_up",
  "slowed",
  "nightcore",
  "eight_d",
] as const;

const id = (value: unknown) =>
  String(value || "")
    .trim()
    .toLowerCase();
const text = (value: unknown) => String(value ?? "").trim();
const positive = (value: unknown) =>
  Number.isFinite(Number(value)) && Number(value) > 0 ? Math.round(Number(value)) : null;
const unique = (values: unknown[]) => [...new Set(values.map(text).filter(Boolean))];

// "Song" and "Song (Live)" score as the same title, so a title only names a
// release track when both carry the same versions.
export function sameVersion(left: string | null | undefined, right: string | null | undefined) {
  const a = extractVariants(left);
  const b = extractVariants(right);
  return (
    VERSION_KEYS.every((key) => Boolean(a[key]) === Boolean(b[key])) &&
    a.mixVariant === b.mixVariant &&
    sameMixCredit(a.mixCredit, b.mixCredit)
  );
}

function groupArtists(group: ManifestGroupInput) {
  const artists = (Array.isArray(group.artists) ? group.artists : [])
    .map((artist) => ({
      id: id(artist.id),
      name: text(artist.name || artist.artistname),
      aliases: unique(artist.aliases || []),
    }))
    .filter((artist) => artist.name);
  const lead = id(group.artistId);
  return artists.toSorted((left, right) => Number(right.id === lead) - Number(left.id === lead));
}

function parseTrack(track: ManifestTrackInput, index: number) {
  return {
    index,
    title: text(track.title),
    nativeTitle: text(track.nativeTitle),
    trackNumber: positive(track.trackPosition ?? track.trackNumber),
    discNumber: positive(track.mediumNumber ?? track.discNumber) || 1,
    durationMs: positive(track.durationMs),
    recordingMbid: text(track.recordingId || track.recordingMbid) || null,
    recordingMbidAliases: unique(track.oldRecordingIds || track.recordingMbidAliases || []),
    artistId: id(track.artistId || track.artistMbid),
    artistName: text(track.artistName),
  };
}

type ParsedTrack = ReturnType<typeof parseTrack>;

function inRunningOrder(tracks: ParsedTrack[]) {
  return tracks.toSorted(
    (left, right) =>
      left.discNumber - right.discNumber || (left.trackNumber ?? 0) - (right.trackNumber ?? 0),
  );
}

// A tracklist proves it is whole when every disc runs 1..n.
function isWhole(tracks: ParsedTrack[]) {
  const discs = new Map<number, number[]>();
  for (const track of tracks) {
    if (!track.trackNumber) return false;
    discs.set(track.discNumber, [...(discs.get(track.discNumber) || []), track.trackNumber]);
  }
  return [...discs.values()].every((numbers) =>
    numbers.toSorted((left, right) => left - right).every((number, index) => number === index + 1),
  );
}

function collectTrackRecordingAliases(
  track: NonNullable<ManifestReleaseInput["tracks"]>[number],
  collected: Map<string, Set<string>>,
) {
  const key = id(track.recordingId || track.recordingMbid);
  const raw = track.oldRecordingIds || track.recordingMbidAliases;
  if (!key || !raw?.length) return;
  let set = collected.get(key);
  if (!set) {
    set = new Set<string>();
    collected.set(key, set);
  }
  for (const alias of raw) {
    const cleaned = text(alias);
    if (cleaned) set.add(cleaned);
  }
}

// MusicBrainz keeps the IDs of recordings merged into another, and files
// tagged before the merge still carry them, whichever release listed them.
function recordingAliases(group: ManifestGroupInput) {
  const collected = new Map<string, Set<string>>();
  for (const release of group.releases || []) {
    for (const track of release.tracks || []) {
      collectTrackRecordingAliases(track, collected);
    }
  }
  return new Map([...collected].map(([key, set]) => [key, [...set]]));
}

// A release's tracks in running order, with the recording IDs merged into
// each, or null unless the tracklist is complete and ordered.
function tracklist(
  release: ManifestReleaseInput | null | undefined,
  aliases: Map<string, string[]>,
) {
  const listed = Array.isArray(release?.tracks) ? release.tracks : [];
  if (!text(release?.id || release?.releaseMbid) || !listsEveryTrack(release)) return null;
  const parsed = inRunningOrder(listed.map(parseTrack));
  if (parsed.some((track) => !track.title) || !isWhole(parsed)) return null;
  return parsed.map((track) => {
    const shared = aliases.get(id(track.recordingMbid));
    return {
      ...track,
      recordingMbidAliases: shared
        ? unique([...track.recordingMbidAliases, ...shared])
        : track.recordingMbidAliases,
    };
  });
}

// The releases of a group that hold the job's track, placed as a manifest
// places it. Lengths play no part, so they are not read.
export function releasesHolding<Release extends ManifestReleaseInput>(
  group: Omit<ManifestGroupInput, "releases"> & { releases?: Release[] },
  job: ManifestJobInput,
) {
  const aliases = recordingAliases(group);
  return (group.releases || []).filter((release) => {
    const tracks = tracklist(release, aliases);
    return tracks && manifestIndexFor({ tracks }, job) != null;
  });
}

function buildManifestArtistContext(group: ManifestGroupInput, release: ManifestReleaseInput) {
  const artists = groupArtists(group);
  const artistNames = artists.length
    ? artists.map((artist) => artist.name)
    : unique([release.artistName, group.artistName]);
  const compilation =
    artistNames.some((name) => isVariousArtistsCredit(name)) ||
    artists.some((artist) => isVariousArtistsCredit(artist.name, artist.id));
  const albumArtists = artists.filter((artist) => !isVariousArtistsCredit(artist.name, artist.id));
  const lead = id(group.artistId) || albumArtists[0]?.id || "";
  const byId = new Map(artists.map((artist) => [artist.id, artist] as const));
  const fallbackArtists = albumArtists
    .map((artist) => artist.name)
    .concat(artists.length ? [] : artistNames)
    .filter(Boolean);
  const fallbackAliases = unique(albumArtists.flatMap((artist) => artist.aliases));
  const creditFor = (track: { artistName: string; artistId: string }) => {
    if (track.artistName && !isVariousArtistsCredit(track.artistName)) {
      return {
        artists: [track.artistName],
        artistAliases: byId.get(track.artistId)?.aliases || [],
      };
    }
    const credited = track.artistId && byId.get(track.artistId);
    if (credited && !isVariousArtistsCredit(credited.name, credited.id)) {
      return {
        artists: [credited.name],
        artistAliases: credited.aliases,
      };
    }
    // An unknown credit, or a compilation's, would be contradicted by the
    // album artist, so the track names no artist.
    if (compilation || (track.artistId && track.artistId !== lead)) {
      return { artists: [], artistAliases: [] };
    }
    return { artists: fallbackArtists, artistAliases: fallbackAliases };
  };
  return { artistNames, compilation, creditFor };
}

const isOfficialRelease = (release: { status?: unknown } | null | undefined) =>
  text(release?.status).toLowerCase() === "official";

const isPseudoRelease = (release: { status?: unknown } | null | undefined) =>
  text(release?.status).toLowerCase() === "pseudo-release";

// Peers name files in either language, so a release also answers to the
// original titles, and a pseudo-release to the titles it translates.
function titleAliases(
  group: ManifestGroupInput,
  release: ManifestReleaseInput,
  manifestTitle: string,
) {
  const titleKey = normalizeMatchText(manifestTitle);
  const pseudo = officialPseudoTitles(group, release);
  return {
    albumAliases: unique([release.nativeTitle, group.nativeTitle, ...pseudo.albumTitles]).filter(
      (title) => normalizeMatchText(title) !== titleKey,
    ),
    trackTitlesByRecording: pseudo.trackTitlesByRecording,
  };
}

function officialPseudoTitles(group: ManifestGroupInput, release: ManifestReleaseInput) {
  if (!isPseudoRelease(release)) {
    return {
      albumTitles: [] as string[],
      trackTitlesByRecording: new Map<string, string[]>(),
    };
  }
  const officialReleases = (group.releases || []).filter(isOfficialRelease);
  const albumTitles = [group.title, ...officialReleases.map((entry) => entry.title)];
  const trackTitlesByRecording = new Map<string, string[]>();
  for (const official of officialReleases) {
    for (const track of official.tracks || []) {
      const trackTitle = text(track.title);
      if (!trackTitle) continue;
      const ids = unique([
        track.recordingId,
        track.recordingMbid,
        ...(track.oldRecordingIds || []),
        ...(track.recordingMbidAliases || []),
      ]).map(id);
      for (const recording of ids) {
        const list = trackTitlesByRecording.get(recording) || [];
        if (!list.includes(trackTitle)) list.push(trackTitle);
        trackTitlesByRecording.set(recording, list);
      }
    }
  }
  return { albumTitles, trackTitlesByRecording };
}

// The boundary parser for the exact edition a download must deliver. It takes
// a metadata album and one of its releases, or a release record that uses
// Aurral's own track field names, and refuses any tracklist that is not
// complete and ordered.
export function toReleaseManifest(
  group: ManifestGroupInput,
  release: ManifestReleaseInput | null | undefined,
) {
  if (!release) return null;
  const releaseMbid = text(release.id || release.releaseMbid);
  const aliases = recordingAliases(group);
  const listed = tracklist(release, aliases);
  if (!listed) return null;
  // A release keeps the lengths it lists, since a rip of it matches those.
  // A length it lacks is the median of its pressings' lengths.
  const lengths = pressingLengths(group.releases || [], release, aliases);
  const tracks = listed.map((track, index) => ({
    ...track,
    durationMs: track.durationMs ?? median(lengths[index] ?? []),
  }));
  const otherLengths = lengths.map((found, index) => [
    ...new Set(found.filter((length) => length !== tracks[index]?.durationMs)),
  ]);
  const { artistNames, compilation, creditFor } = buildManifestArtistContext(group, release);
  const groupTitle = text(group.title);
  const manifestTitle = text(release.title || release.albumName || groupTitle);
  const { albumAliases, trackTitlesByRecording } = titleAliases(group, release, manifestTitle);
  return {
    releaseMbid,
    releaseGroupMbid: text(group.id || release.releaseGroupMbid) || null,
    title: manifestTitle,
    ...(groupTitle && { groupTitle }),
    ...(albumAliases.length && { albumAliases }),
    artistNames,
    compilation,
    secondaryTypes: unique(group.secondaryTypes || []),
    tracks: tracks.map((track, index) => {
      const trackKey = normalizeMatchText(track.title);
      const otherTitles = unique([
        track.nativeTitle,
        ...[track.recordingMbid, ...track.recordingMbidAliases]
          .map(id)
          .flatMap((recording) => trackTitlesByRecording.get(recording) || []),
      ]).filter((alias) => normalizeMatchText(alias) !== trackKey);
      return {
        title: track.title,
        ...(otherTitles.length && { titleAliases: otherTitles }),
        ...creditFor(track),
        durationMs: track.durationMs,
        pressingDurationsMs: otherLengths[index],
        trackNumber: track.trackNumber,
        discNumber: track.discNumber,
        recordingMbid: track.recordingMbid,
        recordingMbidAliases: track.recordingMbidAliases,
      };
    }),
  };
}

export type ReleaseManifest = NonNullable<ReturnType<typeof toReleaseManifest>>;
export type ReleaseManifestTrack = ReleaseManifest["tracks"][number];

type PlacedTrack = Pick<
  ReleaseManifestTrack,
  "title" | "trackNumber" | "discNumber" | "recordingMbid" | "recordingMbidAliases"
>;

type PlaceableManifest = { tracks: PlacedTrack[] };

function recordingIds(track: PlacedTrack) {
  return [track.recordingMbid, ...track.recordingMbidAliases].map(id).filter(Boolean);
}

function jobRecordings(job: ManifestJobInput) {
  return [job.trackMbid, job.recordingMbid, ...(job.recordingMbidAliases || [])]
    .map(id)
    .filter(Boolean);
}

function positionScore(job: ManifestJobInput, track: PlacedTrack) {
  const trackNumber = positive(job.trackNumber);
  if (!trackNumber) return 0;
  return (
    (track.trackNumber === trackNumber ? 2 : 0) +
    ((track.discNumber || 1) === (positive(job.discNumber) || 1) ? 1 : 0)
  );
}

// A known recording that the track does not list is another recording, even
// when the title and place agree.
function contradicts(job: ManifestJobInput, track: PlacedTrack) {
  const wanted = jobRecordings(job);
  const listed = recordingIds(track);
  return wanted.length > 0 && listed.length > 0 && !wanted.some((entry) => listed.includes(entry));
}

function pick(manifest: PlaceableManifest, job: ManifestJobInput, taken: Set<number>) {
  const open = manifest.tracks
    .map((track, index) => ({ track, index }))
    .filter(({ index }) => !taken.has(index));
  const wanted = jobRecordings(job);
  const byRecording = wanted.length
    ? open.filter(({ track }) => recordingIds(track).some((entry) => wanted.includes(entry)))
    : [];
  if (byRecording.length) {
    return byRecording.reduce((best, entry) =>
      positionScore(job, entry.track) > positionScore(job, best.track) ? entry : best,
    ).index;
  }
  const title = text(job.trackName);
  const compatible = open.filter(({ track }) => !contradicts(job, track));
  const trackNumber = positive(job.trackNumber);
  const placed = trackNumber
    ? compatible.find(
        ({ track }) => positionScore(job, track) === 3 && isSameSongAtPlace(track, { title }),
      )
    : null;
  if (placed) return placed.index;
  const key = exactTitleText(title);
  const named = manifest.tracks.filter((track) => exactTitleText(track.title) === key);
  if (key && named.length === 1) {
    const entry = compatible.find(({ track }) => track === named[0]);
    if (entry) return entry.index;
  }
  return null;
}

// Places each job on one manifest track: by recording ID or a merged-away ID,
// with the job's place choosing between copies of one recording; then by its
// disc, number, and title; then by a title the manifest lists once.
export function mapRequest(manifest: PlaceableManifest | null | undefined, jobs: ManifestJob[]) {
  const wanted = new Map<number, string>();
  const offManifest: string[] = [];
  const list = Array.isArray(jobs) ? jobs : [];
  if (!manifest?.tracks.length) {
    return {
      wanted,
      offManifest: list.map((job) => job.id),
    };
  }
  const specificity = (job: ManifestJobInput) =>
    (jobRecordings(job).length ? 2 : 0) + (positive(job.trackNumber) ? 1 : 0);
  const ordered = list.toSorted((left, right) => specificity(right) - specificity(left));
  for (const job of ordered) {
    const index = pick(manifest, job, new Set(wanted.keys()));
    if (index == null) offManifest.push(job.id);
    else wanted.set(index, job.id);
  }
  return {
    wanted: new Map([...wanted].sort(([left], [right]) => left - right)),
    offManifest,
  };
}

export function manifestIndexFor(
  manifest: PlaceableManifest | null | undefined,
  job: ManifestJobInput,
) {
  const { wanted } = mapRequest(manifest, [
    {
      ...job,
      id: job.id ?? "request",
    },
  ]);
  return [...wanted.keys()][0] ?? null;
}

export function sameRecordingPressingDurations(job: ManifestJobInput, manifest: ReleaseManifest) {
  if (
    !job.releaseMbid ||
    id(job.releaseMbid) !== id(manifest.releaseMbid) ||
    id(job.albumMbid) !== id(manifest.releaseGroupMbid)
  )
    return [];
  const index = manifestIndexFor(manifest, job);
  const track = index == null ? null : manifest.tracks[index];
  if (!track || !jobRecordings(job).some((recording) => recordingIds(track).includes(recording)))
    return [];
  return [track.durationMs, ...(track.pressingDurationsMs ?? [])].filter(
    (duration): duration is number => duration != null && duration !== job.durationMs,
  );
}

// The validation request for one job at its place on the edition: the
// position, length, and recording come from the manifest, and the album's
// tracklist is the whole edition rather than the tracks still wanted.
export function trackRequestFor(
  job: ManifestJobInput,
  manifest: ReleaseManifest,
  index: number | null = manifestIndexFor(manifest, job),
) {
  const track = index == null ? null : manifest.tracks[index];
  if (!track) return null;
  const base = buildResolvedJobTrack(job);
  const requested = jobRecordings(job);
  return {
    ...base,
    albumMbid: manifest.releaseGroupMbid || base.albumMbid,
    releaseMbid: manifest.releaseMbid,
    trackMbid: track.recordingMbid || base.trackMbid || null,
    recordingMbidAliases: unique([...track.recordingMbidAliases, ...requested]).filter(
      (entry) => id(entry) !== id(track.recordingMbid),
    ),
    durationMs: track.durationMs ?? base.durationMs ?? null,
    pressingDurationsMs: track.pressingDurationsMs || [],
    trackNumber: track.trackNumber,
    discNumber: track.discNumber,
    titleAliases: track.titleAliases || [],
    albumAliases: manifest.albumAliases || [],
    albumTrackCount: manifest.tracks.length,
    albumTrackTitles: manifest.tracks.map((entry) => entry.title),
    secondaryTypes: manifest.secondaryTypes,
    artistAliases: unique([...base.artistAliases, ...track.artists, ...track.artistAliases]).filter(
      (name) =>
        !isVariousArtistsCredit(name) &&
        normalizeMatchText(name) !== normalizeMatchText(base.artistName),
    ),
  };
}

// The track as the attempt's release lists it, or as the job describes it.
export function attemptTrackRequest(
  job: ManifestJobInput,
  release: ReleaseManifest | null | undefined,
  payloadTrack: DownloadTrackFields = {},
) {
  return (release && trackRequestFor(job, release)) || buildResolvedJobTrack(job, payloadTrack);
}
