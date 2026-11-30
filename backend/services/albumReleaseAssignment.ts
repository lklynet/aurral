import path from "node:path";
import fs from "node:fs/promises";
import { parseFile } from "./musicMetadata.ts";
import {
  downloadedFileEvidence,
  validateDownloadedTrackFile,
} from "./trackMatching/postDownloadValidator.ts";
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
  const verdict = judgeRelease(manifest, { files: readable.map((entry) => entry.evidence) });
  if (!verified && unreadableCount) return failedRelease("The album contains unreadable audio");
  // A listing that pairs every requested track but misses a few (a pressing
  // with different track names) still proves those tracks, though only when
  // the overwhelming majority matched — a lone paired file proves nothing.
  // Unpaired jobs stay with the grab to try the next source.
  const missingCount = verdict.kind === "rejected" ? verdict.missing.length : 0;
  const substantiallyComplete =
    verdict.kind === "rejected" &&
    verdict.reason === "missing-tracks" &&
    verdict.assignment.pairs.length >= 3 &&
    verdict.assignment.pairs.length >= 3 * missingCount;
  if (!verified && verdict.kind !== "exact" && !substantiallyComplete)
    return failedRelease(verdict.reason);
  const { wanted } = mapRequest(manifest, jobs);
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
      options: { parseFile: parseAudio, strict: true, release: manifest, albumImport: true },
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
