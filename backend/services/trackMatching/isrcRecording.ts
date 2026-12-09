// ISRC identity for downloaded files.
//
// Some download sources tag files with the recording's ISRC while carrying
// no MusicBrainz recording ID. The catalogue maps such an ISRC to its
// recording, the same mapping playlist imports already trust, so a tagged
// file can pair with the release track holding that recording even when its
// title, artist credit, or track number reads differently. Duration still
// has to fit the release's window.
//
// Resolution only ever adds identity: an unknown ISRC, a failed lookup, or an
// ambiguous one leaves the file matching by title and length, exactly as
// before.

import { lookupIds } from "../providers/metadataProvider.ts";
import { isrcKey } from "../importLists/catalogueIds.ts";
import { logger } from "../logger.ts";
import { readRecordingMbid } from "./nativeMatcher.ts";

type IsrcListingFile = {
  isrc?: string | null;
  recordingMbid?: string | null;
  isrcRecordingMbid?: string | null;
};

type IsrcManifestTrack = {
  recordingMbid?: unknown;
  recordingMbidAliases?: unknown;
};

export type ResolvedIsrcFile<File extends IsrcListingFile> = File & {
  isrcRecordingMbid: string | null;
};

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function trackRecordingIds(track: IsrcManifestTrack) {
  return [track.recordingMbid, ...stringList(track.recordingMbidAliases)]
    .map(readRecordingMbid)
    .filter((id): id is string => id !== null);
}

async function resolveKeys(keys: string[]): Promise<Map<string, { trackMbid: string | null }>> {
  try {
    return await lookupIds(keys);
  } catch (error: unknown) {
    logger.info(
      "track-matching",
      "Downloaded files keep matching by title without ISRC recordings",
      {
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return new Map<string, { trackMbid: string | null }>();
  }
}

function countReleaseRecordings<Track extends IsrcManifestTrack>(
  tracks: Track[] | null | undefined,
) {
  const counts = new Map<string, number>();
  for (const track of tracks ?? []) {
    for (const id of new Set(trackRecordingIds(track))) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return counts;
}

function groupPendingFilesByIsrc<File extends IsrcListingFile>(files: ResolvedIsrcFile<File>[]) {
  const pending = new Map<string, ResolvedIsrcFile<File>[]>();
  for (const file of files) {
    if (file.recordingMbid) continue;
    const key = isrcKey(file.isrc);
    if (!key) continue;
    const group = pending.get(key) ?? [];
    group.push(file);
    pending.set(key, group);
  }
  return pending;
}

// Resolves every file's ISRC against the release, stamping the recording only
// when all three conditions hold: the catalogue maps the ISRC to a recording,
// that recording appears once on the pinned release, and no other file of the
// folder resolves to it. A file that already carries a recording ID needs no
// lookup, and anything unresolved, off-release, repeated, or claimed twice
// keeps matching by title and length.
export async function resolveListingFileIsrcs<
  File extends IsrcListingFile,
  Track extends IsrcManifestTrack,
>(
  files: File[],
  manifest: { tracks?: Track[] | null } | null | undefined,
): Promise<ResolvedIsrcFile<File>[]> {
  const resolved = files.map((file) => ({ ...file, isrcRecordingMbid: null as string | null }));
  const releaseRecordings = countReleaseRecordings(manifest?.tracks);
  if (!releaseRecordings.size) return resolved;
  const pending = groupPendingFilesByIsrc(resolved);
  const keys = [...pending.keys()];
  if (!keys.length) return resolved;
  const found = await resolveKeys(keys);
  const byRecording = new Map<string, ResolvedIsrcFile<File>[]>();
  for (const [key, group] of pending) {
    const recording = readRecordingMbid(found.get(key)?.trackMbid);
    if (!recording || releaseRecordings.get(recording) !== 1) continue;
    const claimed = byRecording.get(recording) ?? [];
    claimed.push(...group);
    byRecording.set(recording, claimed);
  }
  for (const [recording, group] of byRecording) {
    const [only] = group;
    if (group.length === 1 && only) only.isrcRecordingMbid = recording;
  }
  return resolved;
}
