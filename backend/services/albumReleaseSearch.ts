import {
  compareSoulseekPeers,
  groupSoulseekSearchResults,
  isSoulseekAudioFile,
  type SoulseekFolder,
  type SoulseekSearchItem,
} from "./downloadJobs/trackSearchQueries.ts";
import { getFileName, splitSceneArtistTitle } from "./trackMatching/candidateNormalizer.ts";
import {
  MATCH_POLICY,
  normalizeMatchText,
  parseListingTitle,
} from "./trackMatching/nativeMatcher.ts";
import {
  getAdvertisedQualityRank,
  isAdvertisedQualityEligible,
  normalizeQualityProfile,
} from "./qualityProfileModel.ts";
import {
  manifestIndexFor,
  mapRequest,
  type ReleaseManifest,
  type ReleaseManifestTrack,
} from "./releaseManifest.ts";
import { judgeRelease, judgeReleaseExact, releaseHolds } from "./trackMatching/releaseJudge.ts";
import {
  coreAlbumTitle,
  discFolderNumber,
  inOtherScript,
  labelSpells,
} from "./trackMatching/titleText.ts";

const MAX_FOLDER_CANDIDATES = 3;

type AlbumJob = {
  id: string;
  trackName?: string | null;
  trackMbid?: string | null;
  recordingMbid?: string | null;
  recordingMbidAliases?: string[] | null;
  trackNumber?: number | null;
  discNumber?: number | null;
};
type FolderOption = {
  group: SoulseekFolder;
  files: (SoulseekSearchItem & { jobId: AlbumJob["id"] })[];
  fit: number;
  qualityRank: number;
  queuePenalty: number;
};

type PreparedManifestSearch = {
  albumName: string;
  names: string[];
  artistMatchers: { name: string; key: string; prefix: RegExp }[];
};

const preparedManifestSearches = new WeakMap<ReleaseManifest, PreparedManifestSearch>();

function prepareManifestSearch(manifest: ReleaseManifest): PreparedManifestSearch {
  let prepared = preparedManifestSearches.get(manifest);
  if (!prepared) {
    const names = [
      ...new Set(
        [
          ...manifest.artistNames,
          ...manifest.tracks.flatMap((track: ReleaseManifestTrack) => [
            ...track.artists,
            ...track.artistAliases,
          ]),
        ]
          .map((name) => String(name || "").trim())
          .filter(Boolean),
      ),
    ];
    prepared = {
      albumName: normalizeMatchText(coreAlbumTitle(manifest.title)),
      names,
      artistMatchers: names.map((name) => ({
        name,
        key: normalizeMatchText(name),
        prefix: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+[-–—]\\s+`, "iu"),
      })),
    };
    preparedManifestSearches.set(manifest, prepared);
  }
  return prepared;
}

function folderLabels(folder: SoulseekFolder) {
  return String(folder.directoryPath || "")
    .split(/[\\/]/)
    .map(normalizeMatchText);
}

function folderArtist(labels: string[], matchers: PreparedManifestSearch["artistMatchers"]) {
  for (const { name, key } of matchers) {
    if (key && labels.some((label) => ` ${label} `.includes(` ${key} `))) return name;
  }
  return null;
}

const albumLabel = (folder: SoulseekFolder) =>
  String(folder.directoryPath || "")
    .split(/[\\/]/)
    .at(-1);

// Only a folder named for the album, spaced or not ("LP 4" for "LP4"), goes
// to the judge, unless the name cannot be compared: a title with no letters,
// such as "÷", or a folder named in another script.
function folderMayHoldAlbum(
  folder: SoulseekFolder,
  labels: string[],
  manifest: ReleaseManifest,
  albumName: string,
) {
  return (
    !albumName ||
    inOtherScript(albumLabel(folder), manifest.title) ||
    labels.some((label) => labelSpells(label, albumName))
  );
}

function groupAlbumDiscFolders(groups: SoulseekFolder[], manifest: ReleaseManifest) {
  const albums = new Map<string, SoulseekFolder>();
  for (const group of groups) {
    const parts = String(group.directoryPath || "").split("/");
    const discDirectory = discFolderNumber(parts.at(-1), { album: manifest.title }) != null;
    const directoryPath =
      discDirectory && parts.length > 1 ? parts.slice(0, -1).join("/") : group.directoryPath;
    const key = `${group.user}\0${directoryPath}`;
    const album: SoulseekFolder = albums.get(key) || {
      ...group,
      directoryPath,
      files: [],
      audioFiles: [],
    };
    album.files.push(...group.files);
    album.audioFiles.push(...group.audioFiles);
    albums.set(key, album);
  }
  return [...albums.values()];
}

function splitSoulseekTitleArtist(
  rawTitle: string,
  prepared: PreparedManifestSearch,
  isCompilation: boolean,
) {
  const scene = splitSceneArtistTitle(rawTitle, prepared.names);
  if (scene) return scene;
  let title = rawTitle;
  let artist: string | null = null;
  for (const { name, prefix } of prepared.artistMatchers) {
    if (prefix.test(title)) {
      title = title.replace(prefix, "");
      artist = name;
      break;
    }
  }
  if (isCompilation && !artist) {
    const credited = /^(.+?)\s+[-–—]\s+(.+)$/u.exec(title);
    if (credited) {
      artist = credited[1] ?? null;
      title = credited[2] ?? title;
    }
  }
  return { title, artist };
}

function parseUnderscoreListingPrefix(rawTitle: string, manifest: ReleaseManifest) {
  const match = /^(?:(\d{1,2})-)?(\d{1,3})_(.+)$/u.exec(rawTitle);
  if (!match) return null;
  const fullKey = normalizeMatchText(rawTitle);
  if (manifest.tracks.some((track) => normalizeMatchText(track.title) === fullKey)) {
    return { title: rawTitle, trackNumber: null, discNumber: null };
  }
  const trackNumber = Number(match[2]);
  const discNumber = match[1] ? Number(match[1]) : null;
  if (!Number.isFinite(trackNumber)) return null;
  return { title: (match[3] ?? "").trim(), trackNumber, discNumber };
}

function parseFolderListingTitle(file: string | null | undefined, manifest: ReleaseManifest) {
  const parsed = parseListingTitle(file, { album: manifest.title });
  const base = getFileName(file)
    .replace(/\.[^.]+$/u, "")
    .trim();
  const underscore = base ? parseUnderscoreListingPrefix(base, manifest) : null;
  if (!underscore) return parsed;
  return {
    title: underscore.title,
    trackNumber: underscore.trackNumber,
    discNumber: underscore.discNumber ?? parsed.discNumber,
  };
}

// A folder that names the requested artist vouches for the artist of files
// whose names carry only a title.
function soulseekFile(
  item: SoulseekSearchItem,
  prepared: PreparedManifestSearch,
  artistFromFolder: string | null,
  manifest: ReleaseManifest,
) {
  const parsed = parseFolderListingTitle(item.file, manifest);
  const { title, artist } = splitSoulseekTitleArtist(
    parsed.title || "",
    prepared,
    manifest.compilation,
  );
  const seconds = Number(item.length);
  return {
    title,
    artists: [artist || artistFromFolder].filter(Boolean),
    durationMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null,
    sizeBytes: Number(item.size) || null,
    trackNumber: parsed.trackNumber,
    discNumber: parsed.discNumber || null,
    path: item.file,
    filename: getFileName(item.file),
    raw: item,
  };
}

function buildSoulseekReleaseFolders(
  results: SoulseekSearchItem[] | null | undefined,
  manifest: ReleaseManifest | null,
  candidateKeys?: ReadonlySet<string> | null,
) {
  if (!manifest?.tracks.length) return [];
  const prepared = prepareManifestSearch(manifest);
  return groupAlbumDiscFolders(groupSoulseekSearchResults(results), manifest).flatMap((group) => {
    if (
      candidateKeys &&
      !group.files.some((item) => candidateKeys.has(`${group.user}\0${item.file}`))
    ) {
      return [];
    }
    const labels = folderLabels(group);
    if (!folderMayHoldAlbum(group, labels, manifest, prepared.albumName)) return [];
    const artist = manifest.compilation ? null : folderArtist(labels, prepared.artistMatchers);
    const files = group.files
      .filter((item) => isSoulseekAudioFile(item.file))
      .map((item) => soulseekFile(item, prepared, artist, manifest));
    const unnamed = !manifest.compilation && !artist && !files.some((file) => file.artists.length);
    if (unnamed && !prepared.names.every((name) => inOtherScript(name, group.directoryPath))) {
      return [];
    }
    return [{ group, listing: { artistLabel: artist, albumLabel: albumLabel(group), files } }];
  });
}

// The files of every folder that holds the job's place on the pinned release,
// whole or missing only other tracks, keyed by user and path.
export function soulseekReleaseCopies(
  results: SoulseekSearchItem[] | null | undefined,
  manifest: ReleaseManifest | null,
  job: AlbumJob,
  candidateKeys?: ReadonlySet<string> | null,
) {
  if (!manifest) return new Set<string>();
  const index = manifestIndexFor(manifest, job);
  if (index == null) return new Set<string>();
  return new Set(
    buildSoulseekReleaseFolders(results, manifest, candidateKeys)
      .filter(({ listing }) => releaseHolds(manifest, listing, index))
      .flatMap(({ group, listing }) => listing.files.map((file) => `${group.user}\0${file.path}`)),
  );
}

function compareFolderOptions(left: FolderOption, right: FolderOption) {
  return (
    left.qualityRank - right.qualityRank ||
    right.fit - left.fit ||
    left.queuePenalty - right.queuePenalty ||
    compareSoulseekPeers(left.files[0] ?? {}, right.files[0] ?? {})
  );
}

function isSoulseekFolderItemAllowed(
  item: SoulseekSearchItem,
  jobId: string,
  profile: unknown,
  currentTiers: ReadonlyMap<string, string | null | undefined> | null,
) {
  if (item.locked === true || item.isLocked === true) return false;
  if (!profile) return true;
  return isAdvertisedQualityEligible(item.file, item.bitrate ?? item.bitRate, {
    profile,
    currentTier: currentTiers?.get(jobId) ?? null,
    upgrade: currentTiers !== null,
    advertised: item,
  });
}

function buildSoulseekFolderOption({
  group,
  listing,
  manifest,
  wanted,
  profile,
  currentTiers,
  getUserQueuePenalty,
}: {
  group: SoulseekFolder;
  listing: ReturnType<typeof buildSoulseekReleaseFolders>[number]["listing"];
  manifest: ReleaseManifest;
  wanted: Map<number, string>;
  profile: ReturnType<typeof normalizeQualityProfile> | null;
  currentTiers: ReadonlyMap<string, string | null | undefined> | null;
  getUserQueuePenalty?: ((user: string | null | undefined) => number) | null;
}): FolderOption | null {
  if (listing.files.length < manifest.tracks.length) return null;
  const assessment = judgeReleaseExact(manifest, listing, MATCH_POLICY);
  if (!assessment) return null;
  const files: FolderOption["files"] = [];
  let qualityRank = 0;
  for (const [trackIndex, jobId] of wanted) {
    const copies = (assessment.copiesForTrack[trackIndex] ?? [])
      .flatMap((index: number) => listing.files[index]?.raw ?? [])
      .filter((item) => isSoulseekFolderItemAllowed(item, jobId, profile, currentTiers))
      .map((item) => ({
        item,
        rank: profile
          ? getAdvertisedQualityRank(item.file, item.bitrate ?? item.bitRate, {
              profile,
              advertised: item,
            })
          : 0,
      }));
    if (copies.length > 1) copies.sort((left, right) => left.rank - right.rank);
    const [best] = copies;
    if (!best) return null;
    if (best.rank > qualityRank) qualityRank = best.rank;
    files.push({ ...best.item, jobId });
  }
  return {
    group,
    files,
    fit: assessment.fit,
    qualityRank,
    queuePenalty: Number(getUserQueuePenalty?.(group.user) || 0),
  };
}

function pickDistinctSoulseekCandidates(options: FolderOption[]) {
  const seenUsers = new Set<string>();
  const candidates: FolderOption[] = [];
  for (const option of options) {
    if (seenUsers.has(option.group.user)) continue;
    seenUsers.add(option.group.user);
    candidates.push(option);
    if (candidates.length >= MAX_FOLDER_CANDIDATES) break;
  }
  return candidates;
}

function rankSoulseekAlbumCandidates(
  results: SoulseekSearchItem[] | null | undefined,
  manifest: ReleaseManifest,
  wanted: Map<number, string>,
  options: {
    profile?: unknown;
    currentTiers?: ReadonlyMap<string, string | null | undefined> | null;
    getUserQueuePenalty?: ((user: string | null | undefined) => number) | null;
  },
) {
  const optionArgs = {
    manifest,
    wanted,
    profile: options.profile ? normalizeQualityProfile(options.profile) : null,
    currentTiers: options.currentTiers ?? null,
    getUserQueuePenalty: options.getUserQueuePenalty ?? null,
  };
  const rankedOptions = buildSoulseekReleaseFolders(results, manifest)
    .map(({ group, listing }) => buildSoulseekFolderOption({ group, listing, ...optionArgs }))
    .filter((option): option is FolderOption => option !== null)
    .sort(compareFolderOptions);
  return pickDistinctSoulseekCandidates(rankedOptions);
}

export function selectSoulseekAlbumFolder(
  results: SoulseekSearchItem[] | null | undefined,
  jobs: AlbumJob[] | null | undefined,
  options: {
    manifest?: ReleaseManifest | null;
    profile?: unknown;
    currentTiers?: ReadonlyMap<string, string | null | undefined> | null;
    getUserQueuePenalty?: ((user: string | null | undefined) => number) | null;
  } = {},
) {
  const manifest = options.manifest;
  const skipped = { decision: "skip" as const, selected: null, candidates: [] as FolderOption[] };
  if (!Array.isArray(jobs) || !jobs.length || !manifest?.tracks.length) return skipped;
  const { wanted, offManifest } = mapRequest(manifest, jobs);
  if (!wanted.size || offManifest.length) return skipped;
  const candidates = rankSoulseekAlbumCandidates(results, manifest, wanted, options);
  return {
    decision: candidates.length > 0 ? "selectable" : "skip",
    selected: candidates[0] || null,
    candidates,
    policyVersion: MATCH_POLICY.version,
  };
}

function pickFolderTrackFiles(
  listing: ReturnType<typeof buildSoulseekReleaseFolders>[number]["listing"],
  copiesForTrack: number[][],
  wanted: Map<number, string>,
  profile: ReturnType<typeof normalizeQualityProfile> | null,
) {
  const files: FolderOption["files"] = [];
  for (const [trackIndex, jobId] of wanted) {
    const copies = (copiesForTrack[trackIndex] ?? [])
      .flatMap((index) => listing.files[index]?.raw ?? [])
      .filter((item) => isSoulseekFolderItemAllowed(item, jobId, profile, null))
      .map((item) => ({
        item,
        rank: profile
          ? getAdvertisedQualityRank(item.file, item.bitrate ?? item.bitRate, {
              profile,
              advertised: item,
            })
          : 0,
      }));
    if (copies.length > 1) copies.sort((left, right) => left.rank - right.rank);
    if (copies[0]) files.push({ ...copies[0].item, jobId });
  }
  return files;
}

function matchPartialFolderListing(
  manifest: ReleaseManifest,
  listing: ReturnType<typeof buildSoulseekReleaseFolders>[number]["listing"],
  wanted: Map<number, string>,
  profile: ReturnType<typeof normalizeQualityProfile> | null,
) {
  const verdict = judgeRelease(manifest, listing, MATCH_POLICY);
  if (verdict.kind !== "exact" && verdict.reason !== "missing-tracks") return null;
  if (verdict.assignment.pairs.length < Math.min(2, manifest.tracks.length)) return null;
  const files = pickFolderTrackFiles(listing, verdict.copiesForTrack, wanted, profile);
  return files.length > 0 ? { files } : null;
}

export function selectPartialAlbumFolder(
  results: SoulseekSearchItem[] | null | undefined,
  jobs: AlbumJob[] | null | undefined,
  options: { manifest?: ReleaseManifest | null; profile?: unknown } = {},
) {
  const manifest = options.manifest;
  if (!Array.isArray(jobs) || !jobs.length || !manifest?.tracks.length) return null;
  const { wanted } = mapRequest(manifest, jobs);
  if (!wanted.size) return null;
  const profile = options.profile ? normalizeQualityProfile(options.profile) : null;
  for (const { listing } of buildSoulseekReleaseFolders(results, manifest)) {
    const matched = matchPartialFolderListing(manifest, listing, wanted, profile);
    if (matched) return matched;
  }
  return null;
}
