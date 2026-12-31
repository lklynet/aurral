import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseFile } from "../musicMetadata.ts";
import { resolveAurralDataDir } from "../../config/data-dir.ts";
import { resolveDownloadRoot } from "../downloadPaths.ts";
import {
  buildTrackFileName,
  commitDownloadedFile,
  joinUnderRoot,
  writeAudioMetadata,
} from "../downloadUtils.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import {
  isPipelinePayloadActive,
  withPipelineCommitLock,
} from "../downloadJobs/downloadCancellation.ts";
import { finalizePipelineJobSuccess } from "../pipelineHelpers.ts";
import type { PipelinePayload } from "../downloadPipeline.ts";
import { getShareDownload } from "./downloadStore.ts";
import { assertPublicShareUrl, loadRemoteShare } from "./remote.ts";
import { UnsupportedTagFormatError } from "../audioTags.ts";

export const REMOTE_AUDIO_FORMATS = new Set([
  "flac",
  "mp3",
  "mp4",
  "m4a",
  "ogg",
  "oga",
  "opus",
  "wav",
  "aac",
  "aiff",
  "aif",
  "wma",
  "webm",
  "ape",
  "wv",
]);

type RemoteTransferMessages = {
  cancelled: string;
  tooLarge: string;
  incomplete: string;
  unreadable: string;
};

async function streamBodyToStaging(
  response: Response,
  expectedBytes: number | null,
  stagingPath: string,
  payload: PipelinePayload,
  messages: RemoteTransferMessages,
) {
  if (!response.body) throw new Error(messages.incomplete);
  let bytes = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (!isPipelinePayloadActive(payload)) return done(new Error(messages.cancelled));
      if (bytes > 2 * 1024 ** 3) return done(new Error(messages.tooLarge));
      done(null, chunk);
    },
  });
  await pipeline(Readable.from(response.body), limit, createWriteStream(stagingPath));
  if (!bytes || (expectedBytes !== null && bytes !== expectedBytes)) {
    throw new Error(messages.incomplete);
  }
}

export async function stageAndCommitRemoteAudio({
  payload,
  job,
  response,
  format,
  stagingSubdir,
  expectedBytes,
  messages,
  includeAlbumArtist = false,
  beforeFinalize,
}: {
  payload: PipelinePayload;
  job: NonNullable<ReturnType<typeof downloadTracker.getJob>>;
  response: Response;
  format: string;
  stagingSubdir: string;
  expectedBytes: number | null;
  messages: RemoteTransferMessages;
  includeAlbumArtist?: boolean;
  beforeFinalize?: () => void;
}) {
  const directory = path.join(resolveAurralDataDir(), stagingSubdir, job.id);
  const stagingPath = path.join(directory, `track.${format}`);
  try {
    await fs.mkdir(directory, { recursive: true });
    await streamBodyToStaging(response, expectedBytes, stagingPath, payload, messages);
    const metadata = await parseFile(stagingPath);
    if (!metadata.format.codec || !metadata.format.duration) {
      throw new Error(messages.unreadable);
    }
    const result = await withPipelineCommitLock(payload, async () => {
      try {
        await writeAudioMetadata(
          stagingPath,
          includeAlbumArtist
            ? { ...job, albumArtist: metadata.common.albumArtist || undefined }
            : job,
        );
      } catch (error) {
        if (!(error instanceof UnsupportedTagFormatError)) throw error;
      }
      const finalDirectory = joinUnderRoot(resolveDownloadRoot(), payload.destination || "");
      const finalPath = await commitDownloadedFile(
        stagingPath,
        path.join(finalDirectory, buildTrackFileName(job, `.${format}`)),
        { job },
      );
      beforeFinalize?.();
      return finalizePipelineJobSuccess({ downloadTracker, job, committedFinalPath: finalPath });
    });
    return result.cancelled ? null : result.result;
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function resolveRemoteShareFile(shareUrl: string, trackPath: string) {
  const remote = await loadRemoteShare(shareUrl);
  const file = remote.files?.tracks.find((track) => track.path === trackPath);
  if (!remote.files || !file) {
    throw new Error(
      "The sender's file is unavailable or downloads are no longer allowed. Retry when the share is online.",
    );
  }
  const format = file.format || "";
  if (!REMOTE_AUDIO_FORMATS.has(format)) {
    throw new Error("The shared file has an unsupported audio format.");
  }
  return { base: remote.files.base, file, format };
}

export async function processShareDownload(payload: PipelinePayload) {
  const job = downloadTracker.getJob(payload.jobId);
  const share = getShareDownload(payload.jobId);
  if (!job || !share || !isPipelinePayloadActive(payload)) return null;
  const { base, file, format } = await resolveRemoteShareFile(share.share_url, share.track_path);
  downloadTracker.setDownloading(job.id);
  await assertPublicShareUrl(base);
  const response = await fetch(`${base}/${share.track_path}/download`, {
    redirect: "manual",
    signal: AbortSignal.timeout(15 * 60 * 1000),
  });
  if (!response.ok || !response.body) {
    throw new Error("The shared file could not be downloaded. Retry when the share is online.");
  }
  return stageAndCommitRemoteAudio({
    payload,
    job,
    response,
    format,
    stagingSubdir: "share-downloads",
    expectedBytes: file.size,
    messages: {
      cancelled: "The shared file transfer was cancelled.",
      tooLarge: "The shared file exceeds the 2 GB import limit.",
      incomplete: "The shared file transfer was incomplete. Retry the download.",
      unreadable: "The shared file is not a readable audio file.",
    },
  });
}
