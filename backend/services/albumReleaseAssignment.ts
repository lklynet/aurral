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
) {
  const allWantedMatched =
    wanted.size > 0 &&
    [...wanted.keys()].every((trackIndex) => verdict.fileForTrack[trackIndex] != null);
  if (!allWantedMatched) return false;
  if (verdict.assignment.pairs.length >= Math.min(2, manifest.tracks.length)) return true;
  return [...wanted.keys()].every((trackIndex) => {
    const fileIndex = verdict.fileForTrack[trackIndex];
    const file = fileIndex != null ? (files[fileIndex] ?? null) : null;
    return trackMatchesRecordingEvidence(manifest.tracks[trackIndex], file);
  });
}

// Why the downloaded files do not confirm the release, or null when they do.
function releaseDoubt(
  manifest: ReleaseManifest,
  verdict: ReturnType<typeof judgeRelease>,
  wanted: Map<number, string>,
  files: Awaited<ReturnType<typeof resolveListingFileIsrcs>>,
  unreadableCount: number,
) {
  if (unreadableCount) return "The album contains unreadable audio";
  if (verdict.kind === "exact") return null;
  const partialExact =
    verdict.reason === "missing-tracks" &&
    isAlbumReleaseConfirmed(manifest, verdict, wanted, files);
  return partialExact ? null : verdict.reason;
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
  pickedJobId,
}: {
  jobs: AlbumJob[];
  wanted: Map<number, string>;
  pairs: ReturnType<typeof judgeRelease>["assignment"]["pairs"];
  readable: Awaited<ReturnType<typeof parseReadableAlbumFiles>>;
  files: Awaited<ReturnType<typeof resolveListingFileIsrcs>>;
  manifest: ReleaseManifest;
  source: string;
  parseAudio: typeof parseFile;
  pickedJobId: string | null;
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
        manualSelection: job.id === pickedJobId,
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
  pickedJobId = null,
  parseAudio = parseFile,
}: {
  jobs: AlbumJob[];
  filePaths?: string[] | null;
  source: string;
  manifest: ReleaseManifest;
  verified?: boolean;
  pickedJobId?: string | null;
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
  const verdict = judgeRelease(manifest, { files });
  const { wanted } = mapRequest(manifest, jobs);
  const doubt = verified ? null : releaseDoubt(manifest, verdict, wanted, files, unreadableCount);
  if (doubt && !pickedJobId) return failedRelease(doubt);
  // Files that do not confirm the release still give the track picked by
  // hand its file, as a pick of one track would, and nothing else.
  const pairs = doubt
    ? verdict.assignment.pairs.filter((pair) => wanted.get(pair.trackIndex) === pickedJobId)
    : verdict.assignment.pairs;
  const { accepted, rejected } = await validateAssignedAlbumPairs({
    jobs,
    wanted,
    pairs,
    readable,
    files,
    manifest,
    source,
    parseAudio,
    pickedJobId,
  });
  const unconfirmed = doubt
    ? jobs.filter((job) => job.id !== pickedJobId).map((job) => ({ jobId: job.id, reason: doubt }))
    : [];
  return { accepted, rejected: [...rejected, ...unconfirmed], unreadableCount };
}
