import path from "node:path";
import fs from "node:fs/promises";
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

async function parseReadableAlbumFiles(
  filePaths: string[] | null | undefined,
  manifestTitle: string,
  source: string,
  parseAudio: typeof parseFile,
) {
  const readable: { filePath: string; evidence: ReturnType<typeof downloadedFileEvidence> }[] = [];
  const seen = new Set<string>();
  for (const filePath of filePaths || []) {
    const resolved = path.resolve(String(filePath || ""));
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const stat = await fs.stat(resolved).catch(() => null);
    if (!stat?.isFile()) continue;
    try {
      const parsed = await parseAudio(resolved, { duration: true });
      readable.push({
        filePath: resolved,
        evidence: downloadedFileEvidence(resolved, parsed, { album: manifestTitle, source }),
      });
    } catch {
      // An unreadable file cannot be imported.
    }
  }
  return readable;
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
  const accepted = [];
  const rejected = [];
  for (const pair of pairs) {
    const job = jobs.find((entry) => entry.id === wanted.get(pair.trackIndex));
    const entry = readable[pair.fileIndex];
    const track = manifest.tracks[pair.trackIndex];
    if (!job || !entry || !track) continue;
    const validation = await validateDownloadedTrackFile({
      request: {
        ...trackRequestFor(job, manifest, pair.trackIndex),
        upgradeForJobId: job.upgradeForJobId,
      },
      filePath: entry.filePath,
      source,
      options: {
        parseFile: parseAudio,
        strict: true,
        release: manifest,
        albumImport: true,
        isrcRecordingMbid: files[pair.fileIndex]?.isrcRecordingMbid ?? null,
      },
    });
    if (validation.valid) {
      accepted.push({
        jobId: job.id,
        filePath: entry.filePath,
        trackNumber: track.trackNumber,
        discNumber: track.discNumber,
        validation,
      });
    } else {
      rejected.push({ jobId: job.id, reason: validation.reason || "no match" });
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
