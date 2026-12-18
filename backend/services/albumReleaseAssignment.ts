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

// A release may lack a requested track, such as a bonus disc only the CD
// edition has, when strict pairs still cover all but one track in ten and
// every downloaded file pairs. A file left over could be another version of
// the lacking track or a song of another album.
const TRACKS_PER_UNPAIRED_TRACK = 10;

function coversTracklist(manifest: ReleaseManifest, verdict: ReturnType<typeof judgeRelease>) {
  const unpaired = manifest.tracks.length - verdict.assignment.pairs.length;
  return (
    unpaired * TRACKS_PER_UNPAIRED_TRACK <= manifest.tracks.length &&
    verdict.assignment.unassignedFileIndexes.length === 0
  );
}

function isAlbumReleaseConfirmed(
  manifest: ReleaseManifest,
  verdict: ReturnType<typeof judgeRelease>,
  wanted: Map<number, string>,
  files: Awaited<ReturnType<typeof resolveListingFileIsrcs>>,
) {
  if (wanted.size === 0) return false;
  const allWantedMatched = [...wanted.keys()].every(
    (trackIndex) => verdict.fileForTrack[trackIndex] != null,
  );
  if (!allWantedMatched && !coversTracklist(manifest, verdict)) return false;
  if (verdict.assignment.pairs.length >= Math.min(2, manifest.tracks.length)) return true;
  return [...wanted.keys()].every((trackIndex) => {
    const fileIndex = verdict.fileForTrack[trackIndex];
    const file = fileIndex != null ? (files[fileIndex] ?? null) : null;
    return trackMatchesRecordingEvidence(manifest.tracks[trackIndex], file);
  });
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
  pairs: ReturnType<typeof judgeRelease>["assignment"]["pairs"];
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
  parseAudio = parseFile,
}: {
  jobs: AlbumJob[];
  filePaths?: string[] | null;
  source: string;
  manifest: ReleaseManifest;
  verified?: boolean;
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
  if (!verified && unreadableCount) return failedRelease("The album contains unreadable audio");
  const partialExact =
    verdict.reason === "missing-tracks" &&
    isAlbumReleaseConfirmed(manifest, verdict, wanted, files);
  if (!verified && verdict.kind !== "exact" && !partialExact) {
    return failedRelease(verdict.reason);
  }
  const { accepted, rejected } = await validateAssignedAlbumPairs({
    jobs,
    wanted,
    pairs: verdict.assignment.pairs,
    readable,
    files,
    manifest,
    source,
    parseAudio,
  });
  return { accepted, rejected, unreadableCount };
}
