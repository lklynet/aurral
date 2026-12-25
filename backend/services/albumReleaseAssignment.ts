import path from "node:path";
import fs from "node:fs/promises";
import { availableParallelism } from "node:os";
import type { IAudioMetadata } from "music-metadata";
import { mapWithConcurrency } from "./discovery/helpers.ts";
import { parseFile } from "./musicMetadata.ts";
import {
  downloadedFileEvidence,
  validateDownloadedTrackFile,
} from "./trackMatching/postDownloadValidator.ts";
import { resolveListingFileIsrcs } from "./trackMatching/isrcRecording.ts";
import { mapRequest, trackRequestFor, type ReleaseManifest } from "./releaseManifest.ts";
import { judgeRelease } from "./trackMatching/releaseJudge.ts";

type ManifestJob = Parameters<typeof mapRequest>[1][number];
type AlbumJob = ManifestJob & { upgradeForJobId?: string | null };
type ResolvedAlbumFile = Awaited<ReturnType<typeof resolveListingFileIsrcs>>[number];
type AssignedPair = { trackIndex: number; fileIndex: number };

const ALBUM_PARSE_CONCURRENCY = 4;
const albumValidationConcurrency = () => Math.min(4, Math.max(1, availableParallelism()));

async function parseReadableAlbumFiles(
  filePaths: string[] | null | undefined,
  manifestTitle: string,
  source: string,
  parseAudio: typeof parseFile,
) {
  const uniquePaths: string[] = [];
  const seen = new Set<string>();
  for (const filePath of filePaths || []) {
    const resolved = path.resolve(String(filePath || ""));
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    uniquePaths.push(resolved);
  }
  const results = await mapWithConcurrency(
    uniquePaths,
    ALBUM_PARSE_CONCURRENCY,
    async (resolved) => {
      const stat = await fs.stat(resolved).catch(() => null);
      if (!stat?.isFile()) return null;
      try {
        const parsed = await parseAudio(resolved, { duration: true });
        return {
          filePath: resolved,
          parsed,
          evidence: downloadedFileEvidence(resolved, parsed, { album: manifestTitle, source }),
        };
      } catch {
        return null;
      }
    },
  );
  return results.filter(
    (
      entry,
    ): entry is {
      filePath: string;
      parsed: IAudioMetadata;
      evidence: ReturnType<typeof downloadedFileEvidence>;
    } => entry !== null,
  );
}

function trackMatchesRecordingEvidence(
  track: ReleaseManifest["tracks"][number] | undefined,
  file: Awaited<ReturnType<typeof resolveListingFileIsrcs>>[number] | null,
) {
  const expectedIds = new Set(
    [track?.recordingMbid, ...(track?.recordingMbidAliases ?? [])].filter(Boolean),
  );
  if (expectedIds.size === 0 || !file) return false;
  return Boolean(
    (file.recordingMbid && expectedIds.has(file.recordingMbid)) ||
    (file.isrcRecordingMbid && expectedIds.has(file.isrcRecordingMbid)),
  );
}

function isAlbumReleaseConfirmed(
  manifest: ReleaseManifest,
  verdict: ReturnType<typeof judgeRelease>,
  wanted: Map<number, string>,
  files: Awaited<ReturnType<typeof resolveListingFileIsrcs>>,
  manualSelection: boolean,
) {
  if (wanted.size === 0) return false;
  const allWantedMatched = [...wanted.keys()].every(
    (trackIndex) => verdict.fileForTrack[trackIndex] != null,
  );
  // A download the user picked may lack requested tracks, such as an edition
  // without the bonus tracks. Automatic grabs need every requested track so
  // they never mix editions.
  if (!allWantedMatched && !manualSelection) return false;
  if (verdict.assignment.pairs.length >= Math.min(2, manifest.tracks.length)) return true;
  return [...wanted.keys()].every((trackIndex) => {
    const fileIndex = verdict.fileForTrack[trackIndex];
    const file = fileIndex != null ? (files[fileIndex] ?? null) : null;
    return trackMatchesRecordingEvidence(manifest.tracks[trackIndex], file);
  });
}

function trackMatchesIsrc(
  track: ReleaseManifest["tracks"][number] | undefined,
  file: ResolvedAlbumFile | null,
) {
  const resolved = file?.isrcRecordingMbid;
  if (!resolved || !track) return false;
  const expectedIds = new Set([track.recordingMbid, ...track.recordingMbidAliases].filter(Boolean));
  return expectedIds.has(resolved);
}

function buildDirectTidarrIsrcPairs(
  manifest: ReleaseManifest,
  files: ResolvedAlbumFile[],
): AssignedPair[] {
  const pairs: AssignedPair[] = [];
  const usedFiles = new Set<number>();
  for (const [trackIndex, track] of manifest.tracks.entries()) {
    const fileIndex = files.findIndex(
      (file, index) => !usedFiles.has(index) && trackMatchesIsrc(track, file),
    );
    if (fileIndex < 0) continue;
    usedFiles.add(fileIndex);
    pairs.push({ trackIndex, fileIndex });
  }
  return pairs;
}

function mergeDirectAndJudgedPairs(
  directPairs: AssignedPair[],
  judgedPairs: AssignedPair[],
): AssignedPair[] {
  const matchedTracks = new Set(directPairs.map((pair) => pair.trackIndex));
  const usedFiles = new Set(directPairs.map((pair) => pair.fileIndex));
  const merged = [...directPairs];
  for (const pair of judgedPairs) {
    if (matchedTracks.has(pair.trackIndex) || usedFiles.has(pair.fileIndex)) continue;
    matchedTracks.add(pair.trackIndex);
    usedFiles.add(pair.fileIndex);
    merged.push(pair);
  }
  return merged;
}

function hasAllWantedTracks(wanted: Map<number, string>, matchedTracks: Set<number>) {
  return wanted.size > 0 && [...wanted.keys()].every((trackIndex) => matchedTracks.has(trackIndex));
}

function isHybridIsrcAlbumConfirmed(
  directPairs: AssignedPair[],
  wanted: Map<number, string>,
  matchedTracks: Set<number>,
  manualSelection: boolean,
) {
  if (directPairs.length === 0) return false;
  if (hasAllWantedTracks(wanted, matchedTracks)) return true;
  return manualSelection && [...wanted.keys()].some((trackIndex) => matchedTracks.has(trackIndex));
}

function selectAlbumPairs({
  manifest,
  files,
  wanted,
  source,
  verified,
  manualSelection,
}: {
  manifest: ReleaseManifest;
  files: ResolvedAlbumFile[];
  wanted: Map<number, string>;
  source: string;
  verified: boolean;
  manualSelection: boolean;
}): { pairs: AssignedPair[]; rejectionReason: string | null } {
  const directPairs = source === "tidarr" ? buildDirectTidarrIsrcPairs(manifest, files) : [];
  const directTracks = new Set(directPairs.map((pair) => pair.trackIndex));
  if (hasAllWantedTracks(wanted, directTracks)) {
    return { pairs: directPairs, rejectionReason: null };
  }
  const verdict = judgeRelease(manifest, { files });
  const pairs =
    directPairs.length > 0
      ? mergeDirectAndJudgedPairs(directPairs, verdict.assignment.pairs)
      : verdict.assignment.pairs;
  const matchedTracks = new Set(pairs.map((pair) => pair.trackIndex));
  const hybridConfirmed = isHybridIsrcAlbumConfirmed(
    directPairs,
    wanted,
    matchedTracks,
    manualSelection,
  );
  const partialExact =
    verdict.reason === "missing-tracks" &&
    isAlbumReleaseConfirmed(manifest, verdict, wanted, files, manualSelection);
  if (!verified && verdict.kind !== "exact" && !partialExact && !hybridConfirmed) {
    return { pairs: [], rejectionReason: verdict.reason };
  }
  return { pairs, rejectionReason: null };
}

async function validateAssignedAlbumPairs({
  jobs,
  wanted,
  pairs,
  readable,
  files,
  manifest,
  source,
  parseAudio,
}: {
  jobs: AlbumJob[];
  wanted: Map<number, string>;
  pairs: AssignedPair[];
  readable: Awaited<ReturnType<typeof parseReadableAlbumFiles>>;
  files: Awaited<ReturnType<typeof resolveListingFileIsrcs>>;
  manifest: ReleaseManifest;
  source: string;
  parseAudio: typeof parseFile;
}) {
  const outcomes = await mapWithConcurrency(pairs, albumValidationConcurrency(), async (pair) => {
    const job = jobs.find((entry) => entry.id === wanted.get(pair.trackIndex));
    const entry = readable[pair.fileIndex];
    const track = manifest.tracks[pair.trackIndex];
    if (!job || !entry || !track) return null;
    const validation = await validateDownloadedTrackFile({
      request: {
        ...trackRequestFor(job, manifest, pair.trackIndex),
        upgradeForJobId: job.upgradeForJobId,
      },
      filePath: entry.filePath,
      source,
      options: {
        parseFile: parseAudio,
        parsed: entry.parsed,
        strict: true,
        release: manifest,
        albumImport: true,
        isrcRecordingMbid: files[pair.fileIndex]?.isrcRecordingMbid ?? null,
      },
    });
    return { job, entry, track, validation };
  });
  const accepted = [];
  const rejected = [];
  for (const outcome of outcomes) {
    if (!outcome) continue;
    if (outcome.validation.valid) {
      accepted.push({
        jobId: outcome.job.id,
        filePath: outcome.entry.filePath,
        trackNumber: outcome.track.trackNumber,
        discNumber: outcome.track.discNumber,
        validation: outcome.validation,
      });
    } else {
      rejected.push({ jobId: outcome.job.id, reason: outcome.validation.reason || "no match" });
    }
  }
  return { accepted, rejected };
}

export async function assignDownloadedAlbumFiles({
  jobs,
  filePaths,
  source,
  manifest,
  verified = false,
  manualSelection = false,
  parseAudio = parseFile,
}: {
  jobs: AlbumJob[];
  filePaths?: string[] | null;
  source: string;
  manifest: ReleaseManifest;
  verified?: boolean;
  manualSelection?: boolean;
  parseAudio?: typeof parseFile;
}) {
  const readable = await parseReadableAlbumFiles(filePaths, manifest.title, source, parseAudio);
  const unreadableCount = (filePaths || []).length - readable.length;
  const failedRelease = (reason: string) => ({
    accepted: [],
    rejected: jobs.map((job) => ({ jobId: job.id, reason })),
    unreadableCount,
  });
  const files = await resolveListingFileIsrcs(
    readable.map((entry) => entry.evidence),
    manifest,
  );
  const { wanted } = mapRequest(manifest, jobs);
  if (!verified && unreadableCount) return failedRelease("The album contains unreadable audio");
  const { pairs, rejectionReason } = selectAlbumPairs({
    manifest,
    files,
    wanted,
    source,
    verified,
    manualSelection,
  });
  if (rejectionReason) return failedRelease(rejectionReason);
  const { accepted, rejected } = await validateAssignedAlbumPairs({
    jobs,
    wanted,
    pairs,
    readable,
    files,
    manifest,
    source,
    parseAudio,
  });
  return { accepted, rejected, unreadableCount };
}
