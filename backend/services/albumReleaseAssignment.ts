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
  const readable = [];
  const seen = new Set();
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
        evidence: downloadedFileEvidence(resolved, parsed, { album: manifest.title }),
      });
    } catch {
      // An unreadable file cannot be imported.
    }
  }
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
  const allWantedMatched =
    wanted.size > 0 &&
    [...wanted.keys()].every((trackIndex) => verdict.fileForTrack[trackIndex] != null);
  const albumConfirmed =
    verdict.assignment.pairs.length >= Math.min(2, manifest.tracks.length) ||
    [...wanted.keys()].every((trackIndex) => {
      const fileIndex = verdict.fileForTrack[trackIndex];
      const file = fileIndex != null ? files[fileIndex] : null;
      const track = manifest.tracks[trackIndex];
      const expectedIds = new Set(
        [track?.recordingMbid, ...(track?.recordingMbidAliases ?? [])].filter(Boolean),
      );
      if (expectedIds.size === 0) return false;
      return Boolean(
        (file?.recordingMbid && expectedIds.has(file.recordingMbid)) ||
        (file?.isrcRecordingMbid && expectedIds.has(file.isrcRecordingMbid)),
      );
    });
  if (!verified && unreadableCount) return failedRelease("The album contains unreadable audio");
  if (
    !verified &&
    verdict.kind !== "exact" &&
    !(verdict.reason === "missing-tracks" && allWantedMatched && albumConfirmed)
  ) {
    return failedRelease(verdict.reason);
  }
  const accepted = [];
  const rejected = [];
  for (const pair of verdict.assignment.pairs) {
    const job = jobs.find((entry) => entry.id === wanted.get(pair.trackIndex));
    if (!job) continue;
    const entry = readable[pair.fileIndex];
    const track = manifest.tracks[pair.trackIndex];
    if (!entry || !track) continue;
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
  return { accepted, rejected, unreadableCount };
}
