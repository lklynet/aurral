import {
  groupSoulseekSearchResults,
  type SoulseekFolder,
  type SoulseekSearchItem,
} from "./downloadJobs/trackSearchQueries.ts";
import {
  getFileExtension,
  getPathParts,
  splitSceneArtistTitle,
} from "./trackMatching/candidateNormalizer.ts";
import {
  MATCH_POLICY,
  normalizeMatchText,
  parseListingTitle,
} from "./trackMatching/nativeMatcher.ts";
import { getAdvertisedQualityRank, isAdvertisedQualityEligible } from "./qualityProfileModel.ts";
import {
  manifestIndexFor,
  mapRequest,
  type ReleaseManifest,
  type ReleaseManifestTrack,
} from "./releaseManifest.ts";
import { judgeRelease, releaseHolds } from "./trackMatching/releaseJudge.ts";
import {
  coreAlbumTitle,
  discFolderNumber,
  inOtherScript,
  labelSpells,
} from "./trackMatching/titleText.ts";

const AUDIO_EXTENSIONS = new Set([
  ".flac",
  ".mp3",
  ".m4a",
  ".ogg",
  ".wav",
  ".aac",
  ".opus",
  ".alac",
  ".ape",
  ".wma",
]);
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
type SoulseekAudioFolder = ReturnType<typeof groupSoulseekSearchResults>[number];
type FolderOption = {
  group: SoulseekAudioFolder;
  files: (SoulseekSearchItem & { jobId: AlbumJob["id"] })[];
  fit: number;
  qualityRank: number;
};

function requestedArtistNames(manifest: ReleaseManifest) {
  return [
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
}

function folderLabels(folder: SoulseekFolder) {
  return String(folder.directoryPath || "")
    .split(/[\\/]/)
    .map(normalizeMatchText);
}

function folderArtist(folder: SoulseekFolder, names: string[]) {
  const labels = folderLabels(folder);
  return (
    names.find((name) => {
      const key = normalizeMatchText(name);
      return key && labels.some((label) => ` ${label} `.includes(` ${key} `));
    }) || null
  );
}

const albumLabel = (folder: SoulseekFolder) =>
  String(folder.directoryPath || "")
    .split(/[\\/]/)
    .at(-1);

// Only a folder named for the album, spaced or not ("LP 4" for "LP4"), goes
// to the judge, unless the name cannot be compared: a title with no letters,
// such as "÷", or a folder named in another script.
function folderMayHoldAlbum(folder: SoulseekFolder, manifest: ReleaseManifest) {
  const albumName = normalizeMatchText(coreAlbumTitle(manifest.title));
  return (
    !albumName ||
    inOtherScript(albumLabel(folder), manifest.title) ||
    folderLabels(folder).some((label) => labelSpells(label, albumName))
  );
}

function groupAlbumDiscFolders(groups: SoulseekAudioFolder[], manifest: ReleaseManifest) {
  const albums = new Map<string, SoulseekAudioFolder>();
  for (const group of groups) {
    const parts = String(group.directoryPath || "").split("/");
    const discDirectory = discFolderNumber(parts.at(-1), { album: manifest.title }) != null;
    const directoryPath =
      discDirectory && parts.length > 1 ? parts.slice(0, -1).join("/") : group.directoryPath;
    const key = `${group.user}\0${directoryPath}`;
    const album: SoulseekAudioFolder = albums.get(key) || {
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

function splitSoulseekTitleArtist(rawTitle: string, names: string[], isCompilation: boolean) {
  const scene = splitSceneArtistTitle(rawTitle, names);
  if (scene) return scene;
  let title = rawTitle;
  let artist: string | null = null;
  for (const name of names) {
    const prefix = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+[-–—]\\s+`, "iu");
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

// A folder that names the requested artist vouches for the artist of files
// whose names carry only a title.
function soulseekFile(
  item: SoulseekSearchItem,
  names: string[],
  artistFromFolder: string | null,
  manifest: ReleaseManifest,
) {
  const parsed = parseListingTitle(item.file, { album: manifest.title });
  const { title, artist } = splitSoulseekTitleArtist(
    parsed.title || "",
    names,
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
    filename: getPathParts(item.file).at(-1),
    raw: item,
  };
}

function buildSoulseekReleaseFolders(
  results: SoulseekSearchItem[] | null | undefined,
  manifest: ReleaseManifest | null,
) {
  if (!manifest?.tracks.length) return [];
  const names = requestedArtistNames(manifest);
  return groupAlbumDiscFolders(
    groupSoulseekSearchResults(results, {
      isAudioFile: (filePath) => AUDIO_EXTENSIONS.has(getFileExtension(filePath)),
    }),
    manifest,
  ).flatMap((group) => {
    if (!folderMayHoldAlbum(group, manifest)) return [];
    const artist = manifest.compilation ? null : folderArtist(group, names);
    const files = group.files
      .filter((item) => AUDIO_EXTENSIONS.has(getFileExtension(item.file)))
      .map((item) => soulseekFile(item, names, artist, manifest));
    const unnamed = !manifest.compilation && !artist && !files.some((file) => file.artists.length);
    if (unnamed && !names.every((name) => inOtherScript(name, group.directoryPath))) return [];
    return [{ group, listing: { artistLabel: artist, albumLabel: albumLabel(group), files } }];
  });
}

// The files of every folder that holds the job's place on the pinned release,
// whole or missing only other tracks, keyed by user and path.
export function soulseekReleaseCopies(
  results: SoulseekSearchItem[] | null | undefined,
  manifest: ReleaseManifest | null,
  job: AlbumJob,
) {
  if (!manifest) return new Set();
  const index = manifestIndexFor(manifest, job);
  if (index == null) return new Set();
  return new Set(
    buildSoulseekReleaseFolders(results, manifest)
      .filter(({ listing }) => releaseHolds(manifest, listing, index))
      .flatMap(({ group, listing }) => listing.files.map((file) => `${group.user}\0${file.path}`)),
  );
}

function peerOrder(option: FolderOption) {
  const raw: Partial<SoulseekSearchItem> = option.files[0] || {};
  return {
    freeSlot: Number(raw.slots) > 0 ? 0 : 1,
    queueLength: Number(raw.queueLength) || 0,
    speed: Number(raw.speed) || 0,
  };
}

function compareFolderOptions(left: FolderOption, right: FolderOption) {
  const leftPeer = peerOrder(left);
  const rightPeer = peerOrder(right);
  return (
    left.qualityRank - right.qualityRank ||
    right.fit - left.fit ||
    leftPeer.freeSlot - rightPeer.freeSlot ||
    leftPeer.queueLength - rightPeer.queueLength ||
    rightPeer.speed - leftPeer.speed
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
}: {
  group: SoulseekAudioFolder;
  listing: ReturnType<typeof buildSoulseekReleaseFolders>[number]["listing"];
  manifest: ReleaseManifest;
  wanted: Map<number, string>;
  profile: unknown;
  currentTiers: ReadonlyMap<string, string | null | undefined> | null;
}): FolderOption | null {
  if (listing.files.length < manifest.tracks.length) return null;
  const assessment = judgeRelease(manifest, listing);
  if (assessment.kind !== "exact") return null;
  const files: FolderOption["files"] = [];
  for (const [trackIndex, jobId] of wanted) {
    const copies = (assessment.copiesForTrack[trackIndex] ?? [])
      .flatMap((index: number) => listing.files[index]?.raw ?? [])
      .filter((item) => isSoulseekFolderItemAllowed(item, jobId, profile, currentTiers));
    copies.sort((left, right) =>
      profile
        ? getAdvertisedQualityRank(left.file, left.bitrate ?? left.bitRate, {
            profile,
            advertised: left,
          }) -
          getAdvertisedQualityRank(right.file, right.bitrate ?? right.bitRate, {
            profile,
            advertised: right,
          })
        : 0,
    );
    const [best] = copies;
    if (!best) return null;
    files.push({ ...best, jobId });
  }
  return {
    group,
    files,
    fit: assessment.fit,
    qualityRank: profile
      ? Math.max(
          ...files.map((file) =>
            getAdvertisedQualityRank(file.file, file.bitrate ?? file.bitRate, {
              profile,
              advertised: file,
            }),
          ),
        )
      : 0,
  };
}

function pickDistinctSoulseekCandidates(options: FolderOption[]) {
  const seenFolders = new Set<string>();
  const seenUsers = new Set<string>();
  const candidates: FolderOption[] = [];
  for (const option of options) {
    const group = option.group;
    const folderKey = `${group.user}\0${group.directoryPath}`;
    if (seenFolders.has(folderKey) || seenUsers.has(group.user)) continue;
    seenFolders.add(folderKey);
    seenUsers.add(group.user);
    candidates.push(option);
    if (candidates.length >= MAX_FOLDER_CANDIDATES) break;
  }
  return candidates;
}

export function selectSoulseekAlbumFolder(
  results: SoulseekSearchItem[] | null | undefined,
  jobs: AlbumJob[] | null | undefined,
  options: {
    manifest?: ReleaseManifest | null;
    profile?: unknown;
    currentTiers?: ReadonlyMap<string, string | null | undefined> | null;
  } = {},
) {
  const manifest = options.manifest;
  if (!Array.isArray(jobs) || !jobs.length || !manifest?.tracks.length) {
    return { decision: "skip", selected: null, candidates: [] };
  }
  const { wanted, offManifest } = mapRequest(manifest, jobs);
  if (!wanted.size || offManifest.length) {
    return { decision: "skip", selected: null, candidates: [] };
  }
  const profile = options.profile ?? null;
  const currentTiers = options.currentTiers ?? null;
  const rankedOptions = buildSoulseekReleaseFolders(results, manifest)
    .map(({ group, listing }) =>
      buildSoulseekFolderOption({ group, listing, manifest, wanted, profile, currentTiers }),
    )
    .filter((option): option is FolderOption => option !== null)
    .sort(compareFolderOptions);
  const candidates = pickDistinctSoulseekCandidates(rankedOptions);
  return {
    decision: candidates.length > 0 ? "selectable" : "skip",
    selected: candidates[0] || null,
    candidates,
    policyVersion: MATCH_POLICY.version,
  };
}
